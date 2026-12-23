/**
 * src/muse/waiter.mjs — Waiter long-poll, Supervisor con backoff y Watchdog para VM del Agente Muse.
 *
 * Diseño base Agente Muse de Confianza (Martone, Salem, Claude — 2026-12-20):
 *   - Sin Muse Code, sin API paga.
 *   - `MuseWaiter`: long-poll a `/api/muse-trusted/agent/pull` con lease 20–30 s y fencing token creciente.
 *   - `MuseSupervisor`: reinicio automático con backoff exponencial + jitter (1s → 30s).
 *   - `MuseWatchdog`: verificación periódica + generador de tarea programada (systemd/cron/Windows).
 *   - `formatTurnClocksLine`: formatea estados en español y los 3 relojes (`cola`, `agente`, `total`).
 */

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../credentials/store.mjs';

const FINGERPRINT_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Token del agente: se genera en SU VM y jamás viaja por manos humanas (el servidor solo guarda el SHA-256). */
export function generateMuseAgentToken() {
  return `mtok_${crypto.randomBytes(32).toString('base64url')}`;
}

export function generateAgentFingerprint() {
  const bytes = crypto.randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i++) out += FINGERPRINT_ALPHABET[bytes[i] % FINGERPRINT_ALPHABET.length];
  return `${out.slice(0, 4)}-${out.slice(4, 8)}`;
}

export function defaultMuseAgentFile(home = process.env.INAGATE_HOME || path.join(os.homedir(), '.inagate')) {
  return path.join(home, 'muse-agent.json');
}

export function saveMuseAgentCredentials(creds, file = defaultMuseAgentFile()) {
  writeFileAtomic(file, `${JSON.stringify(creds, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return file;
}

export function loadMuseAgentCredentials(file = defaultMuseAgentFile()) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

async function postJson(fetchImpl, url, body, headers = {}) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...headers },
    body: JSON.stringify(body || {}),
  });
  const text = await res.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
  if (!res.ok) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.code = json.code || 'MUSE_HTTP_ERROR';
    throw err;
  }
  return json;
}

/**
 * Lado del AGENTE: acepta la invitación con su propio token + huella. El dueño solo confirma la huella
 * en su terminal (`/muse confirmar`); nadie copia ni pega tokens.
 */
export async function acceptInviteAsAgent({
  bridgeUrl,
  inviteCode,
  agentLabel = null,
  credentialsFile = defaultMuseAgentFile(),
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!bridgeUrl || !inviteCode) throw new Error('bridgeUrl e inviteCode son requeridos.');
  const base = String(bridgeUrl).replace(/\/+$/, '');
  const agentToken = generateMuseAgentToken();
  const agentFingerprint = generateAgentFingerprint();
  const out = await postJson(fetchImpl, `${base}/api/muse-trusted/invites/accept`, {
    invite_code: inviteCode,
    agent_fingerprint: agentFingerprint,
    agent_token: agentToken,
    ...(agentLabel ? { agent_label: agentLabel } : {}),
  });
  const creds = {
    bridge_url: base,
    invite_code: inviteCode,
    binding_id: out.binding?.id || null,
    agent_token: agentToken,
    agent_fingerprint: agentFingerprint,
    terminal_fingerprint: out.terminal_fingerprint || null,
    accepted_at: new Date().toISOString(),
  };
  saveMuseAgentCredentials(creds, credentialsFile);
  return { ...creds, credentials_file: credentialsFile };
}

export async function fetchInviteStatusAsAgent({ credentialsFile = defaultMuseAgentFile(), fetchImpl = globalThis.fetch } = {}) {
  const creds = loadMuseAgentCredentials(credentialsFile);
  if (!creds?.bridge_url || !creds?.invite_code || !creds?.agent_token) {
    throw new Error('No hay invitación aceptada en esta VM. Ejecutá: inagate muse-agent accept --code <codigo>');
  }
  const st = await postJson(fetchImpl, `${creds.bridge_url}/api/muse-trusted/invites/status`, {
    invite_code: creds.invite_code,
    agent_token: creds.agent_token,
  });
  return { ...st, agent_fingerprint: creds.agent_fingerprint, binding_id: creds.binding_id };
}

export const PROVISIONAL_AGY_LABEL = '[VOCERO PROVISIONAL · agy — Muse dormido]';
export const TURN_STATUS_ES = Object.freeze({
  queued: 'en cola',
  delivered: 'entregado',
  working: 'trabajando',
  replied: 'respondido',
  closed: 'cerrado',
  expired: 'vencido',
});

export function formatPresenceLabelEs(presenceState, { stickyActive = false, status = 'active' } = {}) {
  if (status === 'revoked') return 'Muse revocado (token cortado)';
  if (status === 'pending') return 'Invitación pendiente de aceptación del agente';
  if (status === 'awaiting_confirm') return 'Esperando doble confirmación de huella';
  if (status === 'expired') return 'Invitación vencida';
  if (presenceState === 'working') return 'Muse trabajando en turno (asíncrono · lease activo)';
  if (presenceState === 'awake') {
    return stickyActive
      ? 'Muse despierto · ventana pegajosa activa (asíncrono)'
      : 'Muse despierto · long-poll conectado (asíncrono)';
  }
  return 'Muse dormido · vocero provisional agy rotulado';
}

export function formatMsShort(ms) {
  const s = Math.max(0, Number(ms) || 0) / 1000;
  return s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`;
}

export function formatTurnClocksLine(turn) {
  if (!turn) return '';
  const st = TURN_STATUS_ES[turn.status] || turn.status || 'desconocido';
  const cl = turn.clocks || {};
  const q = formatMsShort(cl.queue_ms ?? 0);
  const a = formatMsShort(cl.agent_ms ?? 0);
  const t = formatMsShort(cl.total_ms ?? 0);
  const badge = turn.responder_kind === 'agy_provisional'
    ? ` ${turn.provisional_label || PROVISIONAL_AGY_LABEL}`
    : '';
  return `[${st}] cola=${q} · agente=${a} · total=${t}${badge}`;
}

export function clampLeaseSec(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 25;
  return Math.min(30, Math.max(20, Math.round(n)));
}

export class MuseWaiter {
  constructor({
    bridgeUrl,
    agentToken,
    leaseOwner = 'muse-vm-waiter',
    leaseSec = 25,
    waitMs = 20_000,
    fetchImpl = globalThis.fetch,
    onTurn = null,
  } = {}) {
    if (!bridgeUrl) throw new Error('bridgeUrl requerido para MuseWaiter.');
    if (!agentToken) throw new Error('agentToken requerido para MuseWaiter.');
    this.bridgeUrl = String(bridgeUrl).replace(/\/+$/, '');
    this.agentToken = String(agentToken);
    this.leaseOwner = String(leaseOwner || 'muse-vm-waiter');
    this.leaseSec = clampLeaseSec(leaseSec);
    this.waitMs = Math.max(0, Math.min(25_000, Number(waitMs) || 0));
    this.fetchImpl = fetchImpl;
    this.onTurn = typeof onTurn === 'function' ? onTurn : null;
    this.events = new EventEmitter();
    this.lastPollAt = 0;
    this.turnsHandled = 0;
  }

  async _post(route, body, { signal } = {}) {
    const res = await this.fetchImpl(`${this.bridgeUrl}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${this.agentToken}`,
      },
      body: JSON.stringify(body || {}),
      signal,
    });
    const text = await res.text();
    let json = {};
    try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }
    if (!res.ok) {
      const err = new Error(json.error || `HTTP ${res.status} en ${route}`);
      err.status = res.status;
      err.code = json.code || 'MUSE_HTTP_ERROR';
      throw err;
    }
    return json;
  }

  async sendHeartbeat({ presenceState = 'awake', stickySec = 0, detail = null, signal } = {}) {
    this.lastPollAt = Date.now();
    return this._post('/api/muse-trusted/agent/heartbeat', {
      lease_owner: this.leaseOwner,
      presence_state: presenceState,
      sticky_sec: Math.max(0, Math.round(Number(stickySec) || 0)),
      ...(detail ? { detail: String(detail).slice(0, 200) } : {}),
    }, { signal });
  }

  async pullOnce({ signal, stickySec = 0 } = {}) {
    this.lastPollAt = Date.now();
    const res = await this._post('/api/muse-trusted/agent/pull', {
      lease_owner: this.leaseOwner,
      lease_sec: this.leaseSec,
      wait_ms: this.waitMs,
      ...(stickySec > 0 ? { sticky_sec: Math.round(Number(stickySec)) } : {}),
    }, { signal });
    const turn = res?.turn || null;
    if (!turn) return null;

    const fencingToken = Number(turn.fencing_token);
    const helpers = {
      fencingToken,
      markWorking: () => this._post('/api/muse-trusted/agent/working', { turn_id: turn.id, fencing_token: fencingToken }, { signal }),
      reply: (content) => this._post('/api/muse-trusted/agent/reply', { turn_id: turn.id, fencing_token: fencingToken, content }, { signal }),
      proposeDelegation: (proposals) => this._post('/api/muse-trusted/agent/propose-delegation', { turn_id: turn.id, fencing_token: fencingToken, proposals }, { signal }),
      close: (reason = 'completed') => this._post('/api/muse-trusted/agent/close', { turn_id: turn.id, fencing_token: fencingToken, reason }, { signal }),
    };
    this.events.emit('turn', { turn, helpers });
    if (this.onTurn) {
      await this.onTurn(turn, helpers);
      this.turnsHandled += 1;
    }
    return turn;
  }
}

export class MuseSupervisor {
  constructor({
    waiter,
    baseBackoffMs = 1000,
    maxBackoffMs = 30_000,
    jitterRatio = 0.2,
    sleepFn = (ms, signal) => new Promise((resolve) => {
      if (signal?.aborted) return resolve();
      const t = setTimeout(resolve, ms);
      t.unref?.();
      signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
    }),
    randomFn = Math.random,
  } = {}) {
    if (!waiter) throw new Error('waiter requerido para MuseSupervisor.');
    this.waiter = waiter;
    this.baseBackoffMs = Math.max(10, Number(baseBackoffMs) || 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, Number(maxBackoffMs) || 30_000);
    this.jitterRatio = Math.max(0, Math.min(0.5, Number(jitterRatio) || 0));
    this.sleepFn = sleepFn;
    this.randomFn = randomFn;
    this.events = new EventEmitter();
    this._running = false;
    this._ac = null;
    this._loopPromise = null;
    this.consecutiveErrors = 0;
    this.currentBackoffMs = 0;
    this.lastHealthyAt = 0;
    this.lastError = null;
    this.revoked = false;
    this.restarts = 0;
  }

  computeNextBackoffMs() {
    const raw = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.max(0, this.consecutiveErrors - 1)));
    const jitter = raw * this.jitterRatio * ((this.randomFn() * 2) - 1);
    return Math.max(this.baseBackoffMs, Math.round(raw + jitter));
  }

  start() {
    if (this._running) return this._loopPromise;
    this._running = true;
    this.revoked = false;
    this._ac = new AbortController();
    const signal = this._ac.signal;
    this._loopPromise = (async () => {
      while (this._running && !signal.aborted) {
        try {
          await this.waiter.pullOnce({ signal });
          this.consecutiveErrors = 0;
          this.currentBackoffMs = 0;
          this.lastHealthyAt = Date.now();
          this.lastError = null;
        } catch (err) {
          if (signal.aborted || !this._running) break;
          // Token revocado: detener supervisor inmediatamente (no reintentar contra 401 revocado)
          if (err?.status === 401 && /revoked|revocado/i.test(`${err.code || ''} ${err.message || ''}`)) {
            this.revoked = true;
            this.lastError = err.message;
            this.events.emit('revoked', err);
            break;
          }
          this.consecutiveErrors += 1;
          this.currentBackoffMs = this.computeNextBackoffMs();
          this.lastError = String(err?.message || err);
          this.events.emit('backoff', { error: this.lastError, backoffMs: this.currentBackoffMs, consecutiveErrors: this.consecutiveErrors });
          await this.sleepFn(this.currentBackoffMs, signal);
        }
      }
      this._running = false;
    })();
    return this._loopPromise;
  }

  async stop() {
    this._running = false;
    this._ac?.abort();
    if (this._loopPromise) {
      await this._loopPromise.catch(() => {});
      this._loopPromise = null;
    }
  }

  restart() {
    this.restarts += 1;
    return this.stop().then(() => this.start());
  }

  getHealth() {
    return {
      running: this._running,
      revoked: this.revoked,
      consecutive_errors: this.consecutiveErrors,
      current_backoff_ms: this.currentBackoffMs,
      last_healthy_at: this.lastHealthyAt || null,
      last_poll_at: this.waiter.lastPollAt || null,
      turns_handled: this.waiter.turnsHandled,
      last_error: this.lastError,
      restarts: this.restarts,
    };
  }
}

export class MuseWatchdog {
  constructor({ supervisor, stallThresholdMs = 60_000, nowFn = () => Date.now() } = {}) {
    if (!supervisor) throw new Error('supervisor requerido para MuseWatchdog.');
    this.supervisor = supervisor;
    this.stallThresholdMs = Math.max(100, Number(stallThresholdMs) || 60_000);
    this.nowFn = nowFn;
    this.checks = 0;
    this.triggeredRestarts = 0;
  }

  async runCheck() {
    this.checks += 1;
    const h = this.supervisor.getHealth();
    if (h.revoked) {
      return { ok: false, action: 'stopped_revoked', health: h };
    }
    const lastSeen = h.last_healthy_at || h.last_poll_at || 0;
    const ageMs = lastSeen ? (this.nowFn() - lastSeen) : this.stallThresholdMs + 1;
    if (!h.running || ageMs > this.stallThresholdMs) {
      this.triggeredRestarts += 1;
      this.supervisor.restart();
      return { ok: true, action: 'restarted', stale_ms: ageMs, checks: this.checks, triggered_restarts: this.triggeredRestarts };
    }
    return { ok: true, action: 'healthy', stale_ms: ageMs, checks: this.checks, triggered_restarts: this.triggeredRestarts };
  }
}

export function buildWatchdogScheduleSpec({ platform = process.platform, scriptPath = '/usr/local/bin/inagate-muse-watchdog', intervalSec = 60 } = {}) {
  const sec = Math.max(30, Number(intervalSec) || 60);
  if (platform === 'win32') {
    const mins = Math.max(1, Math.round(sec / 60));
    return {
      platform: 'win32',
      kind: 'schtasks',
      command: `schtasks /Create /SC MINUTE /MO ${mins} /TN "INAGATE-Muse-Watchdog" /TR "node ${scriptPath}" /F`,
    };
  }
  return {
    platform,
    kind: 'systemd-user-timer',
    service: `[Unit]\nDescription=INAGATE Muse Trusted Waiter Watchdog\n\n[Service]\nType=oneshot\nExecStart=/usr/bin/env node ${scriptPath}\n`,
    timer: `[Unit]\nDescription=Run INAGATE Muse Watchdog every ${sec}s\n\n[Timer]\nOnBootSec=30s\nOnUnitActiveSec=${sec}s\n\n[Install]\nWantedBy=timers.target\n`,
  };
}
