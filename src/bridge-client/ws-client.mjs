/**
 * src/bridge-client/ws-client.mjs — Cliente WebSocket v2 del Gateway Local (Pasos 079, 080, 081, 085, 086).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-client-connection: generaciones con `{ event: 'ready' }`, backoff 50-100% jitter
 *     (500ms..10s) y descarte de sockets de generaciones anteriores.
 *   - tools/agy-runner/ws-listener.mjs: auth primer mensaje (0 tokens en URL), `4002` refresh+reconnect,
 *     `4001` revocación sin reconexión en caliente, reconciliación REST (`MISS`).
 * Implementado bajo gobernanza INAGATE.
 */

import { EventEmitter } from 'node:events';
import os from 'node:os';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  TERMINAL_TO_WEB_EVENTS,
  WEB_TO_TERMINAL_EVENTS,
  assertNoTokenInWsUrl,
  buildAuthMessage,
  buildCleanWsUrl,
} from './protocol.mjs';
import { normalizeBridgeUrl } from './url.mjs';

const BACKOFF_CAPS_MS = [500, 1000, 2000, 4000, 8000, 10000];

export class BridgeWsClient {
  constructor({
    bridgeUrl,
    getAccessToken = null,
    getToken = null,
    refreshAccessToken = null,
    reconcileRestFn = null,
    deviceId = null,
    machine = os.hostname(),
    providers = [],
    accountsCount = 0,
    wsFactory = (url) => new WebSocket(url),
    randomFn = Math.random,
  } = {}) {
    this.bridgeUrl = normalizeBridgeUrl(bridgeUrl);
    this.wsUrl = assertNoTokenInWsUrl(buildCleanWsUrl(this.bridgeUrl));
    this.getAccessToken = typeof getAccessToken === 'function' ? getAccessToken : getToken;
    this.refreshAccessToken = refreshAccessToken;
    this.reconcileRestFn = reconcileRestFn;
    this.deviceId = deviceId;
    this.machine = machine;
    this.providers = providers;
    this.accountsCount = accountsCount;
    this.wsFactory = wsFactory;
    this.randomFn = randomFn;

    this.events = new EventEmitter();
    this._socket = null;
    this._status = 'offline';
    this._stopped = false;
    this._generation = 0;
    this._retryAttempt = 0;
    this._reconnectTimer = null;
    this._lastEventId = 0;
    this._processedEventIds = new Set();
    this._generationId = null;
  }

  get status() {
    return this._status;
  }

  get lastEventId() {
    return this._lastEventId;
  }

  _setStatus(next, detail = null) {
    this._status = next;
    this.events.emit('status', { status: next, detail, ts: new Date().toISOString() });
  }

  async connect() {
    this._stopped = false;
    this._clearReconnectTimer();
    this._generation += 1;
    const myGen = this._generation;

    if (this._socket) {
      const old = this._socket;
      this._socket = null;
      try { old.removeAllListeners?.(); old.close(); } catch (err) {
        if (process.env.DEBUG_WS_V2 === '1') process.stderr.write(`ws close prev warn: ${err.message}\n`);
      }
    }

    const token = await this.getAccessToken();
    if (!token) {
      this._setStatus('offline', 'missing_token');
      return false;
    }

    this._setStatus(this._retryAttempt > 0 ? 'reconnecting' : 'connecting');
    assertNoTokenInWsUrl(this.wsUrl);
    const ws = this.wsFactory(this.wsUrl);
    this._socket = ws;

    ws.on('open', () => {
      if (myGen !== this._generation || this._stopped) {
        try { ws.close(); } catch (_) { /* stale socket */ }
        return;
      }
      const authFrame = buildAuthMessage({
        token,
        clientKind: 'gateway',
        deviceId: this.deviceId,
        machine: this.machine,
        providers: this.providers,
        accountsCount: this.accountsCount,
        lastEventId: this._lastEventId,
      });
      ws.send(JSON.stringify(authFrame));
    });

    ws.on('message', (raw) => {
      if (myGen !== this._generation || this._stopped) return;
      let msg;
      try {
        msg = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw));
      } catch (err) {
        if (process.env.DEBUG_WS_V2 === '1') process.stderr.write(`ws parse warn: ${err.message}\n`);
        return;
      }

      if (msg.event === 'ready') {
        this._retryAttempt = 0;
        this._generationId = msg.generation_id || null;
        this._setStatus('online', { generation_id: this._generationId, replayed: msg.replayed || 0 });
        this.events.emit('ready', msg);
        return;
      }

      if (msg.event === 'replay_gap') {
        this.events.emit('replay_gap', msg);
        if (typeof this.reconcileRestFn === 'function') {
          Promise.resolve(this.reconcileRestFn({ reason: 'replay_gap', lastEventId: this._lastEventId }))
            .catch((err) => this.events.emit('reconcile_error', err));
        }
        return;
      }

      if (msg.event === 'pong') {
        this.events.emit('pong', msg);
        return;
      }

      if (WEB_TO_TERMINAL_EVENTS.has(msg.event)) {
        const eid = Number(msg.event_id);
        if (Number.isInteger(eid) && eid > 0) {
          // Enviar ack explícito al servidor
          this._sendRaw({ type: 'ack', protocol_version: PROTOCOL_VERSION, event_id: eid });
          if (this._processedEventIds.has(eid)) {
            return; // Deduplicación exacta: 0 duplicados en replay/reconexión
          }
          this._processedEventIds.add(eid);
          if (this._processedEventIds.size > 2000) {
            const oldest = this._processedEventIds.values().next().value;
            this._processedEventIds.delete(oldest);
          }
          if (eid > this._lastEventId) this._lastEventId = eid;
        }
        this.events.emit('bridge_event', msg);
        this.events.emit(msg.event, msg.data || {}, msg);
      }
    });

    ws.on('close', async (code, reasonBuf) => {
      if (myGen !== this._generation) return;
      this._socket = null;
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || '');

      if (this._stopped) {
        this._setStatus('offline', 'stopped');
        return;
      }

      // 4002: token vencido -> refrescar y reconectar preservando lastEventId
      if (code === 4002) {
        this._setStatus('reconnecting', 'token_expired_4002');
        this.events.emit('token_expired', { code, reason });
        if (typeof this.refreshAccessToken === 'function') {
          try {
            const refreshed = await this.refreshAccessToken();
            if (refreshed && !this._stopped) {
              await this.connect();
              return;
            }
          } catch (err) {
            this.events.emit('refresh_failed', err);
          }
        }
        this._setStatus('revoked', 'refresh_failed');
        return;
      }

      // 4001: revocación / rol degradado -> NO reconectar en caliente
      if (code === 4001) {
        this._setStatus('revoked', reason || 'session_revoked_4001');
        this.events.emit('revoked', { code, reason });
        return;
      }

      this._setStatus('reconnecting', `close_${code}`);
      this._scheduleReconnect();
    });

    ws.on('error', (err) => {
      if (myGen !== this._generation) return;
      this.events.emit('socket_error', err);
    });

    return true;
  }

  _sendRaw(obj) {
    if (!this._socket || this._socket.readyState !== 1) return false;
    try {
      this._socket.send(JSON.stringify(obj));
      return true;
    } catch (err) {
      if (process.env.DEBUG_WS_V2 === '1') process.stderr.write(`ws sendRaw warn: ${err.message}\n`);
      return false;
    }
  }

  emitTerminalEvent(event, data = {}) {
    if (!TERMINAL_TO_WEB_EVENTS.has(event)) {
      throw new Error(`Evento Terminal→Web fuera de catálogo: ${event}`);
    }
    return this._sendRaw({
      type: 'terminal_event',
      protocol_version: PROTOCOL_VERSION,
      event,
      data,
    });
  }

  sendPause(paused) {
    return this._sendRaw({ type: 'pause_gateway', protocol_version: PROTOCOL_VERSION, paused: Boolean(paused) });
  }

  sendKillTask(taskId, reason = 'cancelled by the user') {
    return this._sendRaw({ type: 'kill_task', protocol_version: PROTOCOL_VERSION, task_id: String(taskId), reason });
  }

  _scheduleReconnect() {
    if (this._stopped || this._reconnectTimer) return;
    const cap = BACKOFF_CAPS_MS[Math.min(this._retryAttempt, BACKOFF_CAPS_MS.length - 1)];
    this._retryAttempt += 1;
    // Jitter 50%–100% (patrón DSH dsh-client-connection)
    const delayMs = Math.max(50, Math.round(cap * (0.5 + 0.5 * this.randomFn())));
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      if (!this._stopped) {
        this.connect().catch((err) => this.events.emit('socket_error', err));
      }
    }, delayMs);
    this._reconnectTimer.unref?.();
  }

  _clearReconnectTimer() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  disconnect() {
    this._stopped = true;
    this._generation += 1;
    this._clearReconnectTimer();
    if (this._socket) {
      const s = this._socket;
      this._socket = null;
      try { s.close(1000, 'gateway_stop'); } catch (err) {
        if (process.env.DEBUG_WS_V2 === '1') process.stderr.write(`ws disconnect warn: ${err.message}\n`);
      }
    }
    this._setStatus('offline', 'stopped');
  }
}
