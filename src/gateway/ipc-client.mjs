/**
 * src/gateway/ipc-client.mjs — Cliente IPC multi-terminal sobre UNIX socket / loopback (D-02, Slice 1).
 *
 * Permite que múltiples instancias de `inagate` (en distintas carpetas/terminales) o `inagate attach <task_id>`
 * se adjunten al Gateway Local ya encendido compartiendo AccountPool y WS v2 sin fallar con exit 1.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { GatewayError, ERROR_CODES } from '../errors.mjs';

export function ipcHttpRequest({ ipcPath = null, origin = null, controlToken = '', method = 'GET', pathname = '/health', body = undefined, timeoutMs = 4000 } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {
      Accept: 'application/json',
      ...(controlToken ? { 'x-inagate-control-token': controlToken } : {}),
      ...(payload !== null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload, 'utf8') } : {}),
    };
    const useSocket = Boolean(ipcPath && process.platform !== 'win32' && fs.existsSync(ipcPath));
    let reqOpts;
    if (useSocket) {
      reqOpts = { socketPath: ipcPath, path: pathname, method, headers, timeout: timeoutMs };
    } else if (origin) {
      const u = new URL(pathname, origin);
      reqOpts = { hostname: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, method, headers, timeout: timeoutMs };
    } else {
      reject(new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'Sin ipcPath ni origin para conectar al Gateway local.', { status: 503 }));
      return;
    }

    const req = http.request(reqOpts, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = raw ? JSON.parse(raw) : {};
        } catch {
          json = { raw };
        }
        if ((res.statusCode || 500) >= 400) {
          reject(new GatewayError(
            json?.code || ERROR_CODES.PROVIDER_SERVER_ERROR,
            json?.error || `Gateway IPC HTTP ${res.statusCode}`,
            { status: res.statusCode || 500, detail: json }
          ));
          return;
        }
        resolve(json);
      });
    });
    req.on('timeout', () => {
      req.destroy(new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'Timeout conectando al Gateway local.', { status: 504 }));
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/**
 * Proxy liviano con la misma interfaz de lectura/control que `LocalGatewayServer`
 * para que `FunctionalTerminalApp` opere idéntico en modo propietario o adjunto multi-terminal.
 */
export class AttachedGatewayClient {
  constructor({
    ipcPath = null,
    origin = null,
    controlToken = '',
    cwd = process.cwd(),
    attachTaskId = null,
    pollIntervalMs = 1500,
  } = {}) {
    this.clientId = `tui_${crypto.randomBytes(4).toString('hex')}`;
    this.ipcPath = ipcPath;
    this.origin = origin;
    this.controlToken = controlToken;
    this.cwd = cwd;
    this.attachTaskId = attachTaskId;
    this.pollIntervalMs = pollIntervalMs;
    this.events = new EventEmitter();
    this.accountPool = null;
    this.isAttachedClient = true;
    this._snapshot = {
      ok: true,
      status: 'running',
      origin,
      ipc_path: ipcPath,
      connection: { status: 'connected', company: 'INAGATE', project: 'default' },
      accounts: [],
      tasks: [],
      subagents: [],
      pending_approvals: [],
      handoffs: [],
      logs: [],
      paused: false,
    };
    this._timer = null;
  }

  async attach() {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/clients/attach',
      body: {
        client_id: this.clientId,
        cwd: this.cwd,
        attach_task_id: this.attachTaskId,
        pid: process.pid,
      },
    });
    if (res?.state) this._snapshot = res.state;
    this.events.emit('event', { type: 'attached', client_id: this.clientId });
    this._timer = setInterval(() => {
      this.refresh().catch(() => {});
    }, this.pollIntervalMs);
    this._timer.unref?.();
    return res;
  }

  async refresh() {
    const state = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'GET',
      pathname: '/api/state',
    });
    if (state && state.ok) {
      this._snapshot = state;
      this.events.emit('event', { type: 'state_sync' });
    }
    return this._snapshot;
  }

  getStateSnapshot() {
    return this._snapshot;
  }

  async decideApproval(approvalId, decision, { actor = 'tui_attached', targetTaskId = null } = {}) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: `/api/approvals/${encodeURIComponent(approvalId)}/decide`,
      body: { decision, actor, target_task_id: targetTaskId },
    });
    await this.refresh().catch(() => {});
    return res?.approval || null;
  }

  async setGlobalPaused(paused) {
    await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/pause',
      body: { paused: Boolean(paused) },
    });
    await this.refresh().catch(() => {});
    return Boolean(paused);
  }

  async getAccountsQuota({ ownerId = null, provider = null, refresh = false } = {}) {
    const qs = new URLSearchParams();
    if (refresh) qs.set('refresh', '1');
    if (ownerId) qs.set('owner_id', ownerId);
    if (provider) qs.set('provider', provider);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'GET',
      pathname: `/api/accounts/quota${suffix}`,
      timeoutMs: 20_000,
    });
  }

  async connectAccount(payload = {}) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/accounts/connect',
      body: payload,
      timeoutMs: 20_000,
    });
    await this.refresh().catch(() => {});
    return res;
  }

  async setActiveAccount(accountIdOrLabel, { ownerId = null, provider = null } = {}) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/accounts/active',
      body: { account_id: accountIdOrLabel, owner_id: ownerId, provider },
    });
    await this.refresh().catch(() => {});
    return res?.active_account || res;
  }

  async setFailoverPolicy(policy) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/accounts/policy',
      body: { failover_policy: policy },
    });
    await this.refresh().catch(() => {});
    return res?.failover_policy || policy;
  }

  async removeAccount(accountIdOrLabel) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'DELETE',
      pathname: `/api/accounts/${encodeURIComponent(accountIdOrLabel)}`,
    });
    await this.refresh().catch(() => {});
    return Boolean(res?.removed);
  }

  async clearAccountCooldown(accountIdOrLabel = null) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/accounts/clear-cooldown',
      body: { account_id: accountIdOrLabel },
    });
    await this.refresh().catch(() => {});
    return Number(res?.cleared || 0);
  }

  async killTask(taskId, reason = 'cancelled by the user') {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: `/api/tasks/${encodeURIComponent(taskId)}/cancel`,
      body: { reason },
    });
    await this.refresh().catch(() => {});
    return res;
  }

  async executeThroughPool(payload = {}) {
    const res = await ipcHttpRequest({
      ipcPath: this.ipcPath,
      origin: this.origin,
      controlToken: this.controlToken,
      method: 'POST',
      pathname: '/api/execute',
      body: payload,
      timeoutMs: 120_000,
    });
    await this.refresh().catch(() => {});
    return res?.result ?? res;
  }

  async detach() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    try {
      await ipcHttpRequest({
        ipcPath: this.ipcPath,
        origin: this.origin,
        controlToken: this.controlToken,
        method: 'POST',
        pathname: '/api/clients/detach',
        body: { client_id: this.clientId },
      });
    } catch {
      // Gateway ya detenido: detach silencioso
    }
  }

  async stop() {
    // En modo cliente adjunto, salir de esta terminal SOLO se desadjunta sin tumbar el Gateway compartido
    await this.detach();
  }
}
