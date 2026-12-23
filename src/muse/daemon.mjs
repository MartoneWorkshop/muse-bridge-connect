/**
 * src/muse/daemon.mjs — Daemon detector persistente + Centinela despertador + Ventana pegajosa (~90s)
 * + Claim con lease/fencing para Agente Muse de Confianza (Salem ↔ INAGATE).
 *
 * Garantías:
 *   - Long-poll continuo (`/api/muse-trusted/agent/pull`) supervisado con backoff exponencial (1s→30s)
 *     y corte inmediato ante token 401 revocado.
 *   - Presencia rotulada honesta (`awake` / `working` / `sleeping`), jamás promete sincronía.
 *   - Centinela bloqueante (`runMuseCentinela`) que despierta al Muse en cuanto aparece `signal.json`.
 *   - Ventana pegajosa de ~90s tras despertar o responder para encadenar turnos sin rearmar frío.
 *   - Renovación de lease con `fencing_token` exacto mientras el agente trabaja (0 splits / 0 zombis).
 *   - Dos modos reales de atención:
 *       * `signal`: despierta centinela y espera respuesta en `outbox/<turn_id>.json` o vía CLI/MCP `reply`.
 *       * `exec`: ejecuta un comando local dedicado con entorno limpio (0 secretos heredados) y responde con fencing.
 */

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from '../credentials/store.mjs';
import {
  MuseSupervisor,
  MuseWaiter,
  MuseWatchdog,
  clampLeaseSec,
  defaultMuseAgentFile,
  formatPresenceLabelEs,
  loadMuseAgentCredentials,
} from './waiter.mjs';

export const DEFAULT_STICKY_WINDOW_SEC = 90;

export function defaultMuseSignalDir(home = process.env.INAGATE_HOME || path.join(os.homedir(), '.inagate')) {
  return path.join(home, 'muse-centinela');
}

export function readDaemonHealth(signalDir = defaultMuseSignalDir()) {
  try {
    const file = path.join(signalDir, 'daemon-health.json');
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function scrubExecEnv(baseEnv = process.env) {
  const safe = {};
  const allow = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'SHELL', 'TMPDIR', 'TERM', 'TZ', 'NODE_ENV']);
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (allow.has(k) && v !== undefined) safe[k] = v;
  }
  return safe;
}

function runExecHandlerCommand(execCmd, payload, { timeoutMs = 60_000, cwd = process.cwd() } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('/bin/sh', ['-lc', execCmd], {
      cwd,
      env: {
        ...scrubExecEnv(process.env),
        MUSE_TURN_ID: String(payload.turn_id || ''),
        MUSE_FENCING_TOKEN: String(payload.fencing_token || ''),
        MUSE_COMPANY_ID: String(payload.company_id || ''),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      finish(new Error(`Comando handler Muse excedió timeout (${timeoutMs}ms).`));
    }, Math.max(1000, timeoutMs));
    timer.unref?.();

    child.stdout.on('data', (c) => outChunks.push(c));
    child.stderr.on('data', (c) => errChunks.push(c));
    child.on('error', (e) => finish(e));
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        finish(new Error(`Handler Muse falló (exit=${code}): ${stderr.slice(0, 240) || stdout.slice(0, 240)}`));
        return;
      }
      if (!stdout) {
        finish(new Error('Handler Muse devolvió salida vacía.'));
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        if (parsed && typeof parsed === 'object' && typeof parsed.reply_content === 'string') {
          finish(null, parsed);
          return;
        }
      } catch { /* plain text reply */ }
      finish(null, { reply_content: stdout, close: true });
    });
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
      child.stdin.end();
    } catch { /* ignore */ }
  });
}

export class MuseDetectorDaemon {
  constructor({
    bridgeUrl = null,
    agentToken = null,
    bindingId = null,
    credentialsFile = defaultMuseAgentFile(),
    signalDir = defaultMuseSignalDir(),
    leaseOwner = `muse-daemon:${os.hostname()}`,
    leaseSec = 25,
    waitMs = 20_000,
    stickyWindowSec = DEFAULT_STICKY_WINDOW_SEC,
    mode = 'signal', // 'signal' | 'exec'
    execCmd = null,
    onTurnHandler = null, // async (turn, helpers, ctx) => ({ reply_content, proposed_delegations?, close? }) | string | null
    fetchImpl = globalThis.fetch,
    heartbeatIntervalMs = 15_000,
    watchdogIntervalMs = 30_000,
    outboxPollMs = 150,
    baseBackoffMs = 1000,
    maxBackoffMs = 30_000,
  } = {}) {
    const stored = (!bridgeUrl || !agentToken) ? loadMuseAgentCredentials(credentialsFile) : null;
    this.bridgeUrl = String(bridgeUrl || stored?.bridge_url || '').replace(/\/+$/, '');
    this.agentToken = String(agentToken || stored?.agent_token || '');
    this.bindingId = bindingId || stored?.binding_id || null;
    this.credentialsFile = credentialsFile;
    if (!this.bridgeUrl || !this.agentToken) {
      throw new Error(`Faltan credenciales del agente Muse (${credentialsFile}). Ejecutá: inagate muse-agent accept --code <invitacion>`);
    }

    this.signalDir = path.resolve(signalDir);
    this.inboxDir = path.join(this.signalDir, 'inbox');
    this.outboxDir = path.join(this.signalDir, 'outbox');
    this.signalFile = path.join(this.signalDir, 'signal.json');
    this.healthFile = path.join(this.signalDir, 'daemon-health.json');

    this.leaseOwner = String(leaseOwner || `muse-daemon:${os.hostname()}`);
    this.leaseSec = clampLeaseSec(leaseSec);
    this.stickyWindowSec = Math.max(10, Math.min(300, Math.round(Number(stickyWindowSec) || DEFAULT_STICKY_WINDOW_SEC)));
    this.mode = mode === 'exec' ? 'exec' : 'signal';
    this.execCmd = execCmd || null;
    this.onTurnHandler = typeof onTurnHandler === 'function' ? onTurnHandler : null;
    this.fetchImpl = fetchImpl;
    this.heartbeatIntervalMs = Math.max(1000, Number(heartbeatIntervalMs) || 15_000);
    this.watchdogIntervalMs = Math.max(2000, Number(watchdogIntervalMs) || 30_000);
    this.outboxPollMs = Math.max(30, Number(outboxPollMs) || 150);

    this.events = new EventEmitter();
    this.presenceState = 'sleeping';
    this.stickyUntilMs = 0;
    this.lastWakeAt = null;
    this.lastReplyAt = null;
    this.startedAt = null;
    this.activeTurns = new Map();
    this._hbTimer = null;
    this._wdTimer = null;
    this._stopped = false;

    this.waiter = new MuseWaiter({
      bridgeUrl: this.bridgeUrl,
      agentToken: this.agentToken,
      leaseOwner: this.leaseOwner,
      leaseSec: this.leaseSec,
      waitMs,
      fetchImpl: this.fetchImpl,
      onTurn: (turn, helpers) => this._handleClaimedTurn(turn, helpers),
    });
    this.supervisor = new MuseSupervisor({
      waiter: this.waiter,
      baseBackoffMs,
      maxBackoffMs,
    });
    this.watchdog = new MuseWatchdog({
      supervisor: this.supervisor,
      stallThresholdMs: Math.max(waitMs + 25_000, 50_000),
    });

    this.supervisor.events.on('revoked', (err) => {
      this.presenceState = 'revoked';
      this.stickyUntilMs = 0;
      this._persistHealth({ last_error: err?.message || 'token_revoked' });
      this.events.emit('revoked', err);
    });
    this.supervisor.events.on('backoff', (info) => {
      this._persistHealth({ last_error: info.error, backoff_ms: info.backoffMs });
      this.events.emit('backoff', info);
    });
  }

  isStickyActive(nowMs = Date.now()) {
    return this.stickyUntilMs > nowMs && this.presenceState !== 'revoked';
  }

  stickyRemainingSec(nowMs = Date.now()) {
    if (!this.isStickyActive(nowMs)) return 0;
    return Math.max(0, Math.ceil((this.stickyUntilMs - nowMs) / 1000));
  }

  _extendStickyWindow(nowMs = Date.now()) {
    this.stickyUntilMs = nowMs + (this.stickyWindowSec * 1000);
    return new Date(this.stickyUntilMs).toISOString();
  }

  _ensureSignalDirs() {
    fs.mkdirSync(this.inboxDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this.outboxDir, { recursive: true, mode: 0o700 });
  }

  _writeSignalFile() {
    this._ensureSignalDirs();
    const pendingTurns = Array.from(this.activeTurns.values());
    const payload = {
      version: 1,
      binding_id: this.bindingId,
      presence_state: this.presenceState,
      presence_label_es: formatPresenceLabelEs(this.presenceState, { stickyActive: this.isStickyActive() }),
      sync_promised: false,
      sticky_active: this.isStickyActive(),
      sticky_until: this.stickyUntilMs > 0 ? new Date(this.stickyUntilMs).toISOString() : null,
      updated_at: new Date().toISOString(),
      pending_turns: pendingTurns,
    };
    writeFileAtomic(this.signalFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  }

  _persistHealth(extra = {}) {
    try {
      this._ensureSignalDirs();
      const snap = {
        ...this.getHealth(),
        ...extra,
        updated_at: new Date().toISOString(),
      };
      writeFileAtomic(this.healthFile, `${JSON.stringify(snap, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    } catch { /* non-fatal */ }
  }

  getHealth() {
    const sup = this.supervisor.getHealth();
    const stickyActive = this.isStickyActive();
    return {
      pid: process.pid,
      binding_id: this.bindingId,
      bridge_url: this.bridgeUrl,
      mode: this.mode,
      presence_state: this.presenceState,
      presence_label_es: formatPresenceLabelEs(this.presenceState, { stickyActive, status: sup.revoked ? 'revoked' : 'active' }),
      sync_promised: false,
      sticky_active: stickyActive,
      sticky_remaining_sec: this.stickyRemainingSec(),
      sticky_until: this.stickyUntilMs > 0 ? new Date(this.stickyUntilMs).toISOString() : null,
      started_at: this.startedAt,
      last_wake_at: this.lastWakeAt,
      last_reply_at: this.lastReplyAt,
      active_turns_count: this.activeTurns.size,
      supervisor: sup,
      watchdog_checks: this.watchdog.checks,
      watchdog_restarts: this.watchdog.triggeredRestarts,
    };
  }

  async _sendHeartbeatSafe(detail = null) {
    if (this._stopped || this.supervisor.revoked) return;
    try {
      await this.waiter.sendHeartbeat({
        presenceState: this.activeTurns.size > 0 ? 'working' : 'awake',
        stickySec: this.stickyRemainingSec(),
        detail: detail || `pid=${process.pid} mode=${this.mode}`,
      });
      this._persistHealth();
    } catch { /* supervisor handles connection errors */ }
  }

  async _waitForOutboxReply(turnId, { timeoutMs, fencingToken, renewFn }) {
    const outboxFile = path.join(this.outboxDir, `${turnId}.json`);
    const deadline = Date.now() + Math.max(1000, timeoutMs);
    let lastRenewAt = Date.now();
    const renewEveryMs = Math.max(2000, Math.floor(this.leaseSec * 450));

    while (!this._stopped && Date.now() < deadline) {
      if (fs.existsSync(outboxFile)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(outboxFile, 'utf8'));
          fs.rmSync(outboxFile, { force: true });
          return { source: 'outbox', data: parsed };
        } catch {
          // archivo aún escribiéndose; reintentar siguiente tick
        }
      }
      if (Date.now() - lastRenewAt >= renewEveryMs) {
        lastRenewAt = Date.now();
        try {
          await renewFn();
        } catch (err) {
          if (err?.status === 409) {
            // El agente respondió o cerró el turno directamente vía CLI/MCP con su fencing_token
            return { source: 'handled_externally', fencing_token: fencingToken };
          }
        }
      }
      await new Promise((r) => {
        const t = setTimeout(r, this.outboxPollMs);
        t.unref?.();
      });
    }
    return { source: 'timeout' };
  }

  async _handleClaimedTurn(turn, helpers) {
    const nowIso = new Date().toISOString();
    const wasSticky = this.isStickyActive();
    const stickyUntilIso = this._extendStickyWindow();
    this.presenceState = 'working';
    this.lastWakeAt = nowIso;

    const envelope = {
      turn_id: turn.id,
      binding_id: turn.binding_id || this.bindingId,
      company_id: turn.company_id || null,
      fencing_token: helpers.fencingToken,
      lease_expires_at: turn.lease_expires_at || null,
      max_wait_sec: Number(turn.max_wait_sec || 90),
      prompt_content: turn.prompt_content || '',
      metadata: turn.metadata || {},
      sticky_active: wasSticky,
      sticky_until: stickyUntilIso,
      received_at: nowIso,
    };

    this._ensureSignalDirs();
    const inboxFile = path.join(this.inboxDir, `${turn.id}.json`);
    writeFileAtomic(inboxFile, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    this.activeTurns.set(turn.id, envelope);
    this._writeSignalFile();
    this._persistHealth();
    this.events.emit('turn_claimed', envelope);

    // Renovar lease en modo working inmediatamente
    try {
      await helpers.markWorking();
    } catch (err) {
      this.activeTurns.delete(turn.id);
      this._writeSignalFile();
      if (err?.status === 409) return;
      throw err;
    }

    const turnTimeoutMs = Math.max(5_000, Math.min(300_000, (Number(turn.max_wait_sec) || 90) * 1000));
    const renewEveryMs = Math.max(2000, Math.floor(this.leaseSec * 450));
    let leaseRenewTimer = null;

    try {
      let result = null;
      if (this.onTurnHandler) {
        leaseRenewTimer = setInterval(() => {
          helpers.markWorking().catch(() => {});
        }, renewEveryMs);
        leaseRenewTimer.unref?.();
        const out = await this.onTurnHandler(turn, helpers, {
          envelope,
          stickyActive: wasSticky,
          signalDir: this.signalDir,
        });
        if (typeof out === 'string' && out.trim()) {
          result = { reply_content: out.trim(), close: true };
        } else if (out && typeof out === 'object' && out.reply_content) {
          result = out;
        }
      } else if (this.mode === 'exec' && this.execCmd) {
        leaseRenewTimer = setInterval(() => {
          helpers.markWorking().catch(() => {});
        }, renewEveryMs);
        leaseRenewTimer.unref?.();
        result = await runExecHandlerCommand(this.execCmd, envelope, { timeoutMs: turnTimeoutMs });
      } else {
        // Modo signal/centinela: espera respuesta en outbox/<turn_id>.json o vía `inagate muse-agent reply`
        const waited = await this._waitForOutboxReply(turn.id, {
          timeoutMs: turnTimeoutMs,
          fencingToken: helpers.fencingToken,
          renewFn: () => helpers.markWorking(),
        });
        if (waited.source === 'outbox' && waited.data) {
          result = waited.data;
        } else if (waited.source === 'handled_externally') {
          this.lastReplyAt = new Date().toISOString();
          this._extendStickyWindow();
          this.events.emit('turn_handled_externally', { turn_id: turn.id, fencing_token: helpers.fencingToken });
        }
      }

      if (result && typeof result.reply_content === 'string' && result.reply_content.trim()) {
        if (Array.isArray(result.proposed_delegations) && result.proposed_delegations.length > 0) {
          await helpers.proposeDelegation(result.proposed_delegations);
        }
        await helpers.reply(result.reply_content.trim());
        if (result.close !== false) {
          await helpers.close(result.close_reason || 'completed');
        }
        this.lastReplyAt = new Date().toISOString();
        this._extendStickyWindow();
        this.events.emit('turn_replied', {
          turn_id: turn.id,
          fencing_token: helpers.fencingToken,
          sticky_until: new Date(this.stickyUntilMs).toISOString(),
        });
      }
    } finally {
      if (leaseRenewTimer) clearInterval(leaseRenewTimer);
      this.activeTurns.delete(turn.id);
      try { fs.rmSync(inboxFile, { force: true }); } catch { /* ignore */ }
      this.presenceState = this.supervisor.revoked ? 'revoked' : 'awake';
      this._writeSignalFile();
      await this._sendHeartbeatSafe(`turn_done:${turn.id}`);
    }
  }

  async start() {
    this._stopped = false;
    this.startedAt = new Date().toISOString();
    this.presenceState = 'awake';
    this._ensureSignalDirs();
    this._writeSignalFile();
    await this._sendHeartbeatSafe('daemon_started');

    this._hbTimer = setInterval(() => {
      this._sendHeartbeatSafe().catch(() => {});
    }, this.heartbeatIntervalMs);
    this._hbTimer.unref?.();

    this._wdTimer = setInterval(() => {
      this.watchdog.runCheck().then(() => this._persistHealth()).catch(() => {});
    }, this.watchdogIntervalMs);
    this._wdTimer.unref?.();

    this.events.emit('started', this.getHealth());
    return this.supervisor.start();
  }

  async stop() {
    this._stopped = true;
    if (this._hbTimer) { clearInterval(this._hbTimer); this._hbTimer = null; }
    if (this._wdTimer) { clearInterval(this._wdTimer); this._wdTimer = null; }
    await this.supervisor.stop();
    if (this.presenceState !== 'revoked') this.presenceState = 'sleeping';
    this._persistHealth({ stopped_at: new Date().toISOString() });
    this.events.emit('stopped', this.getHealth());
  }
}

/**
 * Centinela bloqueante despertador (patrón Salem verificado en `sala-centinela/centinela.py`):
 * vigila `signal.json` y termina inmediatamente (exit 0) en cuanto llega un turno nuevo no visto.
 * Su terminación despierta al Muse con los turnos y `fencing_token` exactos.
 */
export async function runMuseCentinela({
  signalDir = defaultMuseSignalDir(),
  timeoutSec = 3600,
  pollMs = 200,
  stateFile = null,
  signal = null,
} = {}) {
  const dir = path.resolve(signalDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const sigFile = path.join(dir, 'signal.json');
  const stFile = stateFile || path.join(dir, 'centinela-state.json');

  const seen = new Set();
  try {
    if (fs.existsSync(stFile)) {
      const parsed = JSON.parse(fs.readFileSync(stFile, 'utf8'));
      for (const k of parsed?.seen || []) seen.add(String(k));
    }
  } catch { /* start clean */ }

  const checkNew = () => {
    if (!fs.existsSync(sigFile)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(sigFile, 'utf8'));
      const turns = Array.isArray(data?.pending_turns) ? data.pending_turns : [];
      const fresh = [];
      for (const t of turns) {
        const key = `${t.turn_id}:${t.fencing_token}`;
        if (!seen.has(key)) {
          fresh.push(t);
        }
      }
      if (fresh.length > 0) {
        for (const t of fresh) seen.add(`${t.turn_id}:${t.fencing_token}`);
        const trimmed = Array.from(seen).slice(-500);
        writeFileAtomic(stFile, `${JSON.stringify({ seen: trimmed, updated_at: new Date().toISOString() }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
        return fresh;
      }
    } catch { /* transient write */ }
    return [];
  };

  const immediate = checkNew();
  if (immediate.length > 0) {
    return { woke: true, timeout: false, turns: immediate, sticky_window_sec: DEFAULT_STICKY_WINDOW_SEC };
  }

  const deadline = Date.now() + (Math.max(1, Number(timeoutSec) || 3600) * 1000);
  const stepMs = Math.max(40, Number(pollMs) || 200);

  return new Promise((resolve) => {
    let settled = false;
    let watcher = null;
    let pollTimer = null;
    let deadlineTimer = null;

    const done = (result) => {
      if (settled) return;
      settled = true;
      if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
      if (pollTimer) clearInterval(pollTimer);
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(result);
    };

    const onAbort = () => done({ woke: false, timeout: false, aborted: true, turns: [] });
    const scan = () => {
      const fresh = checkNew();
      if (fresh.length > 0) {
        done({ woke: true, timeout: false, turns: fresh, sticky_window_sec: DEFAULT_STICKY_WINDOW_SEC });
      }
    };

    try {
      watcher = fs.watch(dir, () => scan());
    } catch { /* poll fallback handles it */ }

    pollTimer = setInterval(scan, stepMs);
    pollTimer.unref?.();

    const remaining = Math.max(50, deadline - Date.now());
    deadlineTimer = setTimeout(() => {
      done({ woke: false, timeout: true, turns: [] });
    }, remaining);
    deadlineTimer.unref?.();

    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/**
 * Envía una respuesta real del agente Muse usando sus credenciales 0600 y el `fencing_token` exacto.
 */
export async function submitMuseTurnReply({
  credentialsFile = defaultMuseAgentFile(),
  bridgeUrl = null,
  agentToken = null,
  turnId,
  fencingToken,
  content,
  proposedDelegations = null,
  close = true,
  closeReason = 'completed',
  fetchImpl = globalThis.fetch,
} = {}) {
  const creds = (!bridgeUrl || !agentToken) ? loadMuseAgentCredentials(credentialsFile) : null;
  const base = String(bridgeUrl || creds?.bridge_url || '').replace(/\/+$/, '');
  const tok = String(agentToken || creds?.agent_token || '');
  if (!base || !tok) {
    throw new Error(`No hay credenciales de agente Muse en ${credentialsFile}.`);
  }
  if (!turnId || !Number.isFinite(Number(fencingToken)) || !String(content || '').trim()) {
    throw new Error('turnId, fencingToken y content son requeridos.');
  }
  const fTok = Number(fencingToken);
  const post = async (route, body) => {
    const res = await fetchImpl(`${base}${route}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${tok}`,
      },
      body: JSON.stringify(body),
    });
    const txt = await res.text();
    let json = {};
    try { json = txt ? JSON.parse(txt) : {}; } catch { json = { raw: txt }; }
    if (!res.ok) {
      const err = new Error(json.error || `HTTP ${res.status} en ${route}`);
      err.status = res.status;
      err.code = json.code || 'MUSE_REPLY_ERROR';
      throw err;
    }
    return json;
  };

  if (Array.isArray(proposedDelegations) && proposedDelegations.length > 0) {
    await post('/api/muse-trusted/agent/propose-delegation', {
      turn_id: turnId,
      fencing_token: fTok,
      proposals: proposedDelegations,
    });
  }
  const replied = await post('/api/muse-trusted/agent/reply', {
    turn_id: turnId,
    fencing_token: fTok,
    content: String(content).trim(),
  });
  let closed = null;
  if (close) {
    closed = await post('/api/muse-trusted/agent/close', {
      turn_id: turnId,
      fencing_token: fTok,
      reason: closeReason,
    });
  }
  return {
    ok: true,
    turn: closed?.turn || replied?.turn || null,
    sticky_window_sec: replied?.sticky_window_sec || DEFAULT_STICKY_WINDOW_SEC,
  };
}

export function buildMuseDaemonSystemdUnit({
  nodeBin = process.execPath,
  inagateEntry,
  credentialsFile = defaultMuseAgentFile(),
  signalDir = defaultMuseSignalDir(),
  mode = 'signal',
  execCmd = null,
  stickySec = DEFAULT_STICKY_WINDOW_SEC,
  serviceName = 'inagate-muse-daemon.service',
} = {}) {
  const args = [
    `"${nodeBin}"`,
    `"${inagateEntry}"`,
    'muse-agent',
    'daemon',
    '--creds', `"${credentialsFile}"`,
    '--signal-dir', `"${signalDir}"`,
    '--sticky-sec', String(stickySec),
    '--mode', mode === 'exec' ? 'exec' : 'signal',
  ];
  if (mode === 'exec' && execCmd) {
    args.push('--exec-cmd', `"${String(execCmd).replace(/"/g, '\\"')}"`);
  }
  const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
  const filePath = path.join(unitDir, serviceName);
  const content = [
    '[Unit]',
    'Description=INAGATE Muse Trusted Agent Daemon (long-poll, centinela, sticky window 90s, fencing)',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${args.join(' ')}`,
    'Restart=always',
    'RestartSec=3',
    'KillMode=process',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
  return { serviceName, filePath, content };
}
