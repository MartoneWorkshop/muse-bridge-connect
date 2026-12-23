/**
 * src/gateway/server.mjs — Gateway Local bajo demanda (Pasos 065, 066, 073, 074).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-host-webserver: bind loopback estricto, port: 0, tracking explícito de sockets
 *     para apagado determinístico sin fugas, Cache-Control: no-store.
 *   - @deepseek-ai/dsh-host-authentication-token: token de control local + revocación síncrona al cerrar.
 * Implementado bajo gobernanza INAGATE.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES, safeErrorMessage } from '../errors.mjs';
import { extractSafeHost, redactMotherPromptMarkers, summarizeCollectedEvents, wrapErrorWithTrace } from '../adapters/trace.mjs';
import { assertSafeLoopbackBind, bindUrlHost } from './net-guard.mjs';
import { RunOutputStore } from './output-ring.mjs';
import { NotificationManager } from './notifications.mjs';
import {
  buildOwnerQuotaReport,
  autoConnectAgyProfiles,
  connectAgyProfileToPool,
  discoverLocalAgyProfiles,
} from './agy-profiles.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_LOGS = 200;

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new GatewayError(ERROR_CODES.PROVIDER_RESPONSE_TOO_LARGE, `Body excede ${maxBytes} bytes.`, { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && ('__proto__' in parsed && Object.prototype.hasOwnProperty.call(parsed, '__proto__'))) {
          reject(new GatewayError(ERROR_CODES.PROVIDER_INVALID_REQUEST, 'Clave prohibida __proto__ en JSON.', { status: 400 }));
          return;
        }
        resolve(parsed);
      } catch (err) {
        reject(new GatewayError(ERROR_CODES.PROVIDER_INVALID_REQUEST, 'JSON inválido en solicitud local.', { status: 400, cause: err }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Content-Length': Buffer.byteLength(body, 'utf8'),
  });
  res.end(body);
}

function timingSafeMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class LocalGatewayServer {
  constructor({
    host = '127.0.0.1',
    port = 0,
    ipcPath = null,
    bridgeUrl = 'https://bridge.martoneworkshop.com',
    companyName = 'INAGATE',
    projectName = 'default',
    credentialStore = null,
    credentialProxy = null,
    accountPool = null,
    adapterRegistry = null,
    controlToken = null,
    outputStore = null,
    notifications = null,
    quotaProbeRunFn = null,
    homeDir = os.homedir(),
  } = {}) {
    // Validación estricta al construir: rechaza 0.0.0.0, ::, ::ffff:0.0.0.0 o IPs no loopback
    this.host = assertSafeLoopbackBind(host);
    this.requestedPort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0;
    this.ipcPath = ipcPath ? path.resolve(ipcPath) : null;
    this.bridgeUrl = String(bridgeUrl || '').replace(/\/+$/, '');
    this.companyName = companyName;
    this.projectName = projectName;
    this.credentialStore = credentialStore;
    this.credentialProxy = credentialProxy;
    this.accountPool = accountPool;
    this.adapterRegistry = adapterRegistry;
    this.controlToken = controlToken || `igctl_${crypto.randomBytes(24).toString('hex')}`;
    this.outputStore = outputStore || new RunOutputStore();
    this.notifications = notifications || new NotificationManager({ level: process.env.INAGATE_NOTIFY_LEVEL || 'action_only' });
    this.quotaProbeRunFn = typeof quotaProbeRunFn === 'function' ? quotaProbeRunFn : null;
    this.homeDir = homeDir;

    this.events = new EventEmitter();
    this._httpServer = null;
    this._ipcServer = null;
    this._sockets = new Set();
    this._startedAt = null;
    this._port = null;
    this._connectionStatus = 'disconnected';
    this._activeTasks = new Map();
    this._subagents = new Map();
    this._pendingApprovals = new Map();
    this._approvalWaiters = new Map();
    this._quotaProbeCache = new Map();
    this._attachedClients = new Map();
    this._handoffs = [];
    this._logs = [];
    this.globalPaused = false;
    this._stopped = false;

    if (this.accountPool && !this.accountPool.requestFailoverApproval) {
      this.accountPool.requestFailoverApproval = (proposal) => this.requestAccountSwitchApproval(proposal);
    }
  }

  get port() {
    return this._port;
  }

  get origin() {
    if (this._port === null) return null;
    return `http://${bindUrlHost(this.host)}:${this._port}`;
  }

  get isRunning() {
    return Boolean(this._httpServer && this._httpServer.listening && !this._stopped);
  }

  get openSocketCount() {
    return this._sockets.size;
  }

  setConnectionState({ status, bridgeUrl, companyName, projectName } = {}) {
    if (status) this._connectionStatus = status;
    if (bridgeUrl) this.bridgeUrl = String(bridgeUrl).replace(/\/+$/, '');
    if (companyName) this.companyName = companyName;
    if (projectName) this.projectName = projectName;
    this.emitEvent('gateway', {
      status: this._connectionStatus,
      bridge_url: this.bridgeUrl,
      company: this.companyName,
      project: this.projectName,
    });
  }

  addLog(level, message, meta = {}) {
    const entry = {
      id: `log_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      ts: new Date().toISOString(),
      level,
      message: String(message || '').slice(0, 500),
      meta,
    };
    this._logs.push(entry);
    if (this._logs.length > MAX_LOGS) {
      this._logs.splice(0, this._logs.length - MAX_LOGS);
    }
    this.events.emit('log', entry);
    return entry;
  }

  emitEvent(type, payload = {}) {
    const evt = { type, ts: new Date().toISOString(), ...payload };
    this.events.emit(type, evt);
    this.events.emit('event', evt);
    return evt;
  }

  enqueueApproval({
    id = null,
    taskId = null,
    targetTaskId = null,
    subagentTitle = null,
    employee = 'agent',
    action = 'high_risk_tool',
    summary = '',
    risk = 'high',
    diffPreview = null,
    policyName = null,
    phase = 'tool_call',
    scopeRoot = null,
  } = {}) {
    const approvalId = id || `apr_${crypto.randomBytes(4).toString('hex')}`;
    const item = {
      id: approvalId,
      task_id: taskId,
      target_task_id: targetTaskId || taskId || null,
      subagent_title: subagentTitle || null,
      employee,
      action,
      summary: String(summary || action).slice(0, 240),
      risk,
      diff_preview: diffPreview || null,
      policy_name: policyName || action,
      phase,
      scope_root: scopeRoot || null,
      status: 'pending',
      created_at: new Date().toISOString(),
    };
    this._pendingApprovals.set(approvalId, item);
    this.addLog('warn', `Aprobación requerida [${approvalId}]: ${item.summary}`);
    this.notifications.notify({
      id: approvalId,
      eventType: 'approval.requested',
      title: `INAGATE · Aprobación (${item.subagent_title ? `${item.subagent_title} · ` : ''}${item.employee})`,
      message: item.summary,
      shortcut: 'Ctrl+G o /aprobar',
    });
    this.emitEvent('approval_request', { approval: item });
    return item;
  }

  resolveApprovalElsewhere(approvalId, { decision = 'approved', actor = 'web' } = {}) {
    const item = this._pendingApprovals.get(approvalId);
    if (!item) return null;
    item.status = decision === 'approve' || decision === 'approved' ? 'approved' : 'denied';
    item.decided_at = new Date().toISOString();
    item.decided_by = actor;
    item.resolved_elsewhere = true;
    this._pendingApprovals.delete(approvalId);
    this._resolveApprovalWaiter(approvalId, {
      approved: item.status === 'approved',
      actor,
      decision: item.status,
    });
    this.emitEvent('approval_resolved_elsewhere', { approval: item });
    return item;
  }

  _resolveApprovalWaiter(approvalId, payload) {
    const waiter = this._approvalWaiters.get(approvalId);
    if (!waiter) return;
    this._approvalWaiters.delete(approvalId);
    if (waiter.timer) clearTimeout(waiter.timer);
    waiter.resolve(payload);
  }

  /**
   * Encola aprobación interactiva para cambio de cuenta cuando el modo de switch es `ask` (avisar y pedir OK).
   */
  requestAccountSwitchApproval(proposal = {}, { timeoutMs = 120_000 } = {}) {
    const fromLabel = proposal.fromLabel || proposal.fromAccountId || 'actual';
    const toLabel = proposal.toLabel || proposal.toAccountId || 'respaldo';
    const item = this.enqueueApproval({
      taskId: proposal.taskId || null,
      employee: 'AccountPool',
      action: 'account_switch',
      summary: `Cuota/límite agotado en ${fromLabel} (${proposal.reason || 'QUOTA'}) → ¿cambiar a ${toLabel}?`,
      risk: 'medium',
      policyName: 'account_failover_switch',
      phase: 'account_switch',
    });
    this.emitEvent('account_switch_requested', {
      approval_id: item.id,
      provider: proposal.provider || 'antigravity',
      from_label: fromLabel,
      to_label: toLabel,
      reason: proposal.reason || 'QUOTA',
    });

    return new Promise((resolve) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this._approvalWaiters.delete(item.id);
          if (this._pendingApprovals.has(item.id)) {
            this.decideApproval(item.id, 'deny', { actor: 'timeout_fail_closed', reason: 'timeout' });
          }
          resolve({ approved: false, actor: 'timeout_fail_closed' });
        }, timeoutMs)
        : null;
      timer?.unref?.();
      this._approvalWaiters.set(item.id, { resolve, timer });
    });
  }

  async getAccountsQuota({ ownerId = null, provider = null, refresh = false } = {}) {
    if (!this.accountPool) {
      return {
        ok: true,
        failover_policy: 'auto',
        accounts: [],
        discovered_profiles: discoverLocalAgyProfiles({ homeDir: this.homeDir }).map((p) => ({ ...p, connected: false })),
        probed_at: new Date().toISOString(),
      };
    }
    return buildOwnerQuotaReport({
      accountPool: this.accountPool,
      ownerId,
      provider,
      runCmdFn: this.quotaProbeRunFn,
      forceRefresh: Boolean(refresh),
      cache: this._quotaProbeCache,
      homeDir: this.homeDir,
    });
  }

  async connectAccount({
    profileHome = null,
    auto = false,
    label = null,
    ownerId = 'local',
    priority = null,
    billingMode = 'subscription',
    makeActive = false,
    verifyQuota = true,
    apiClient = null,
  } = {}) {
    if (!this.accountPool) {
      throw new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'AccountPool no configurado.', { status: 503 });
    }
    if (auto) {
      const { connected, skipped } = await autoConnectAgyProfiles({
        accountPool: this.accountPool,
        ownerId,
        billingMode,
        runCmdFn: this.quotaProbeRunFn,
        apiClient,
        homeDir: this.homeDir,
      });
      // La cuenta activa inicial es la primera con cuota disponible (no una agotada / sin sesión)
      const best = connected.find((c) => c.account.health_status === 'healthy');
      if (best) this.accountPool.setActiveAccount(best.account.id, { ownerId, provider: 'antigravity' });
      this._quotaProbeCache.clear();
      this.emitEvent('accounts_changed', { count: this.accountPool.getSnapshot().length });
      return { ok: true, connected, skipped, count: connected.length };
    }

    const res = await connectAgyProfileToPool({
      accountPool: this.accountPool,
      profileHome,
      label,
      ownerId,
      priority,
      billingMode,
      makeActive,
      verifyQuota,
      runCmdFn: this.quotaProbeRunFn,
      apiClient,
      homeDir: this.homeDir,
    });
    this._quotaProbeCache.clear();
    this.emitEvent('accounts_changed', { count: this.accountPool.getSnapshot().length });
    return res;
  }

  setActiveAccount(accountIdOrLabel, { ownerId = null, provider = null } = {}) {
    if (!this.accountPool) {
      throw new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'AccountPool no configurado.', { status: 503 });
    }
    const acc = this.accountPool.setActiveAccount(accountIdOrLabel, { ownerId, provider });
    this.addLog('info', `Cuenta activa → ${acc.provider}:${acc.label}`);
    this.emitEvent('account_switched', {
      provider: acc.provider,
      to_account_id: acc.id,
      to_label: acc.label,
      policy: this.accountPool.getFailoverPolicy(),
      manual: true,
    });
    return acc;
  }

  setFailoverPolicy(policy) {
    if (!this.accountPool) {
      throw new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'AccountPool no configurado.', { status: 503 });
    }
    const next = this.accountPool.setFailoverPolicy(policy);
    this.addLog('info', `Política de switch de cuentas → ${next}`);
    this.emitEvent('failover_policy_changed', { failover_policy: next });
    return next;
  }

  removeAccount(accountIdOrLabel) {
    if (!this.accountPool) return false;
    const found = this.accountPool.findAccount(accountIdOrLabel);
    if (!found) return false;
    const removed = this.accountPool.removeAccount(found.id);
    if (removed) {
      this._quotaProbeCache.clear();
      this.emitEvent('accounts_changed', { count: this.accountPool.getSnapshot().length });
    }
    return removed;
  }

  clearAccountCooldown(accountIdOrLabel = null) {
    if (!this.accountPool) return 0;
    if (accountIdOrLabel) {
      const found = this.accountPool.findAccount(accountIdOrLabel);
      if (!found) return 0;
      this.accountPool.clearCooldown(found.id);
      this.emitEvent('accounts_changed', { count: this.accountPool.getSnapshot().length });
      return 1;
    }
    let count = 0;
    for (const acc of this.accountPool.getSnapshot()) {
      this.accountPool.clearCooldown(acc.id);
      count++;
    }
    this.emitEvent('accounts_changed', { count: this.accountPool.getSnapshot().length });
    return count;
  }

  updateSubagentStatus({
    id,
    name,
    status = 'running',
    step = '',
    taskId = null,
    purpose = null,
    modelTag = null,
    provider = null,
    worktree = null,
    waitingApprovalId = null,
  } = {}) {
    if (!id) return null;
    const prev = this._subagents.get(String(id));
    const nowIso = new Date().toISOString();
    const isWorking = status === 'running' || status === 'working';
    const entry = {
      id: String(id),
      name: String(name || prev?.name || id),
      status: String(status),
      step: String(step || '').slice(0, 100),
      task_id: taskId || prev?.task_id || null,
      purpose: purpose || prev?.purpose || null,
      model_tag: modelTag || prev?.model_tag || null,
      provider: provider || prev?.provider || null,
      worktree: worktree || prev?.worktree || null,
      waiting_approval_id: waitingApprovalId !== undefined ? waitingApprovalId : (prev?.waiting_approval_id || null),
      started_at: prev?.started_at || nowIso,
      finished_at: isWorking ? null : (prev?.finished_at || nowIso),
      updated_at: nowIso,
    };
    this._subagents.set(entry.id, entry);
    this.emitEvent('subagent_status', { subagent: entry, subagents: Array.from(this._subagents.values()) });
    return entry;
  }

  recordHandoff(handoff = {}) {
    const entry = {
      id: handoff.id || `hoff_${crypto.randomBytes(4).toString('hex')}`,
      from_employee: String(handoff.from_employee || 'confianza'),
      from_model: String(handoff.from_model || 'default'),
      to_employee: String(handoff.to_employee || 'subagente'),
      to_model: String(handoff.to_model || 'default'),
      task_id: handoff.task_id || null,
      purpose: String(handoff.purpose || 'implement'),
      worktree_branch: handoff.worktree_branch || null,
      diff_snapshot_path: handoff.diff_snapshot_path || null,
      base_sha: handoff.base_sha || null,
      head_sha: handoff.head_sha || null,
      artifact_refs: Array.isArray(handoff.artifact_refs) ? handoff.artifact_refs : [],
      acceptance_criteria: Array.isArray(handoff.acceptance_criteria) ? handoff.acceptance_criteria : [],
      open_risks: Array.isArray(handoff.open_risks) ? handoff.open_risks : [],
      ts: new Date().toISOString(),
    };
    this._handoffs.push(entry);
    if (this._handoffs.length > 50) this._handoffs.splice(0, this._handoffs.length - 50);
    this.emitEvent('handoff_passed', { handoff: entry });
    return entry;
  }

  attachClient({ clientId, cwd = process.cwd(), attachTaskId = null, pid = process.pid } = {}) {
    const id = String(clientId || `tui_${crypto.randomBytes(4).toString('hex')}`);
    const rec = {
      client_id: id,
      cwd: String(cwd),
      attach_task_id: attachTaskId || null,
      pid: Number(pid) || process.pid,
      attached_at: new Date().toISOString(),
    };
    this._attachedClients.set(id, rec);
    this.emitEvent('client_attached', { client: rec, count: this._attachedClients.size });
    return rec;
  }

  detachClient(clientId) {
    const existed = this._attachedClients.delete(String(clientId || ''));
    if (existed) this.emitEvent('client_detached', { client_id: String(clientId), count: this._attachedClients.size });
    return existed;
  }

  appendRunOutput(runId, chunk, opts) {
    return this.outputStore.append(runId, chunk, opts);
  }

  readLogTail(runId, opts) {
    return this.outputStore.readTail(runId, opts);
  }

  setGlobalPaused(paused) {
    this.globalPaused = Boolean(paused);
    this.addLog('warn', this.globalPaused ? 'Pausa global ACTIVADA.' : 'Pausa global DESACTIVADA.');
    this.emitEvent('gateway_paused', { paused: this.globalPaused });
    return this.globalPaused;
  }

  async killTask(taskId, reason = 'cancelled by the user') {
    const id = String(taskId);
    let cancelled = false;
    if (this.adapterRegistry) {
      for (const adapter of this.adapterRegistry.list()) {
        if (await adapter.cancel(id)) cancelled = true;
      }
    }
    this.finishTask(id, { status: 'cancelled', summary: reason });
    for (const sub of this._subagents.values()) {
      if (sub.task_id === id && sub.status === 'running') {
        sub.status = 'cancelled';
        sub.step = reason;
      }
    }
    this.emitEvent('task_cancelled', { task_id: id, reason, killed_process: cancelled });
    return { task_id: id, outcome: cancelled ? 'requested' : 'already-finished', reason };
  }

  decideApproval(approvalId, decision, { actor = 'tui_user', targetTaskId = null, reason = '' } = {}) {
    const item = this._pendingApprovals.get(approvalId);
    if (!item) return null;
    const normalized = decision === 'approve' || decision === 'approved' ? 'approved' : 'denied';
    item.status = normalized;
    item.decided_at = new Date().toISOString();
    item.decided_by = actor;
    item.reason = reason || '';
    item.resolved_target_task_id = targetTaskId || item.target_task_id || item.task_id || null;
    this._pendingApprovals.delete(approvalId);
    this._resolveApprovalWaiter(approvalId, {
      approved: normalized === 'approved',
      actor,
      decision: normalized,
      reason: item.reason,
    });
    this.addLog('info', `Aprobación ${approvalId} → ${normalized} (${actor})`);
    this.emitEvent('approval_decision', { approval: item, target_task_id: item.resolved_target_task_id });
    return item;
  }

  trackTask(task) {
    const entry = {
      id: task.id || `tsk_${crypto.randomBytes(4).toString('hex')}`,
      title: String(task.title || task.text || 'Tarea').slice(0, 120),
      provider: task.provider || 'antigravity',
      account_id: task.account_id || null,
      status: task.status || 'running',
      started_at: task.started_at || new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this._activeTasks.set(entry.id, entry);
    this.emitEvent('task', { task: entry });
    return entry;
  }

  finishTask(taskId, { status = 'completed', summary = '' } = {}) {
    const existing = this._activeTasks.get(taskId);
    if (!existing) return null;
    existing.status = status;
    existing.summary = String(summary || '').slice(0, 200);
    existing.updated_at = new Date().toISOString();
    this.emitEvent('task', { task: existing });
    return existing;
  }

  getStateSnapshot() {
    const accounts = this.accountPool ? this.accountPool.getSnapshot() : [];
    return {
      ok: true,
      status: this.isRunning ? 'running' : 'stopped',
      pid: process.pid,
      origin: this.origin,
      ipc_path: this.ipcPath,
      started_at: this._startedAt,
      connection: {
        status: this._connectionStatus,
        bridge_url: this.bridgeUrl,
        company: this.companyName,
        project: this.projectName,
      },
      accounts,
      failover_policy: this.accountPool ? this.accountPool.getFailoverPolicy() : 'auto',
      tasks: Array.from(this._activeTasks.values()).slice(-20),
      subagents: Array.from(this._subagents.values()),
      pending_approvals: (() => {
        const nowMs = Date.now();
        for (const [id, item] of this._pendingApprovals.entries()) {
          if (item?.expires_at && Date.parse(item.expires_at) <= nowMs) {
            this._pendingApprovals.delete(id);
          }
        }
        return Array.from(this._pendingApprovals.values());
      })(),
      handoffs: this._handoffs.slice(-20),
      attached_clients: Array.from(this._attachedClients.values()),
      logs: this._logs.slice(-50),
      paused: this.globalPaused,
      open_sockets: this._sockets.size,
    };
  }

  _checkControlAuth(req) {
    const header = String(req.headers['x-inagate-control-token'] || '');
    const bearer = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    return timingSafeMatch(header, this.controlToken) || timingSafeMatch(bearer, this.controlToken);
  }

  _trackServerSockets(server) {
    server.on('connection', (socket) => {
      this._sockets.add(socket);
      socket.once('close', () => {
        this._sockets.delete(socket);
      });
    });
  }

  async _handleRequest(req, res) {
    const parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    try {
      if (method === 'GET' && pathname === '/health') {
        return sendJson(res, 200, {
          ok: true,
          status: 'running',
          pid: process.pid,
          origin: this.origin,
          ipc_path: this.ipcPath,
          started_at: this._startedAt,
          accounts: this.accountPool ? this.accountPool.getSnapshot().length : 0,
          active_tasks: Array.from(this._activeTasks.values()).filter((t) => t.status === 'running').length,
          pending_approvals: this._pendingApprovals.size,
        });
      }

      if (method === 'GET' && pathname === '/api/state') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        return sendJson(res, 200, this.getStateSnapshot());
      }

      if (method === 'POST' && pathname === '/api/proxy/request') {
        if (!this.credentialProxy) {
          return sendJson(res, 503, { ok: false, error: 'CredentialProxy no configurado.' });
        }
        const sessionId = String(req.headers['x-inagate-proxy-session'] || '').trim();
        const body = await readJsonBody(req);
        const upstreamRes = await this.credentialProxy.proxyOutbound({
          sessionId,
          url: body.url,
          method: body.method || 'POST',
          headers: body.headers || {},
          body: typeof body.body === 'string' ? body.body : (body.body !== undefined ? JSON.stringify(body.body) : undefined),
          headerStyle: body.header_style || 'bearer',
        });
        const upstreamText = await upstreamRes.text();
        return sendJson(res, upstreamRes.status, {
          ok: upstreamRes.ok,
          status: upstreamRes.status,
          body: upstreamText,
        });
      }

      if (method === 'POST' && pathname.startsWith('/api/approvals/') && pathname.endsWith('/decide')) {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const approvalId = decodeURIComponent(pathname.slice('/api/approvals/'.length, -'/decide'.length));
        const body = await readJsonBody(req);
        const decided = this.decideApproval(approvalId, body.decision || 'deny', {
          actor: body.actor || 'api',
          targetTaskId: body.target_task_id || null,
          reason: body.reason || '',
        });
        if (!decided) return sendJson(res, 404, { ok: false, error: `Aprobación '${approvalId}' no encontrada.` });
        return sendJson(res, 200, { ok: true, approval: decided });
      }

      if (method === 'POST' && pathname === '/api/clients/attach') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const client = this.attachClient({
          clientId: body.client_id,
          cwd: body.cwd,
          attachTaskId: body.attach_task_id,
          pid: body.pid,
        });
        return sendJson(res, 200, { ok: true, client, state: this.getStateSnapshot() });
      }

      if (method === 'POST' && pathname === '/api/clients/detach') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, detached: this.detachClient(body.client_id) });
      }

      if (method === 'GET' && pathname === '/api/clients') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        return sendJson(res, 200, { ok: true, clients: Array.from(this._attachedClients.values()) });
      }

      if (method === 'POST' && pathname === '/api/pause') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        return sendJson(res, 200, { ok: true, paused: this.setGlobalPaused(body.paused) });
      }

      if (method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/cancel')) {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const taskId = decodeURIComponent(pathname.slice('/api/tasks/'.length, -'/cancel'.length));
        const body = await readJsonBody(req);
        const resCancel = await this.killTask(taskId, body.reason || 'cancelled by the user');
        return sendJson(res, 200, { ok: true, ...resCancel });
      }

      if (method === 'GET' && pathname === '/api/accounts') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        return sendJson(res, 200, {
          ok: true,
          failover_policy: this.accountPool ? this.accountPool.getFailoverPolicy() : 'auto',
          accounts: this.accountPool ? this.accountPool.getSnapshot() : [],
        });
      }

      if (method === 'GET' && pathname === '/api/accounts/quota') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const refresh = parsedUrl.searchParams.get('refresh') === '1' || parsedUrl.searchParams.get('refresh') === 'true';
        const ownerId = parsedUrl.searchParams.get('owner_id') || null;
        const provider = parsedUrl.searchParams.get('provider') || null;
        const report = await this.getAccountsQuota({ ownerId, provider, refresh });
        return sendJson(res, 200, report);
      }

      if (method === 'POST' && pathname === '/api/accounts/connect') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const result = await this.connectAccount({
          profileHome: body.profile_home || body.profileHome || null,
          auto: Boolean(body.auto),
          label: body.label || null,
          ownerId: body.owner_id || body.ownerId || 'local',
          priority: body.priority,
          billingMode: body.billing_mode || body.billingMode || 'subscription',
          makeActive: Boolean(body.make_active || body.makeActive),
          verifyQuota: body.verify_quota !== false,
        });
        return sendJson(res, 201, result);
      }

      if (method === 'POST' && pathname === '/api/accounts/active') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const acc = this.setActiveAccount(body.account_id || body.label || '', {
          ownerId: body.owner_id || null,
          provider: body.provider || null,
        });
        return sendJson(res, 200, { ok: true, active_account: { id: acc.id, label: acc.label, provider: acc.provider } });
      }

      if (method === 'POST' && pathname === '/api/accounts/policy') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const next = this.setFailoverPolicy(body.failover_policy || body.policy || body.mode);
        return sendJson(res, 200, { ok: true, failover_policy: next });
      }

      if (method === 'POST' && pathname === '/api/accounts/clear-cooldown') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const cleared = this.clearAccountCooldown(body.account_id || null);
        return sendJson(res, 200, { ok: true, cleared });
      }

      if (method === 'DELETE' && pathname.startsWith('/api/accounts/')) {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const accId = decodeURIComponent(pathname.slice('/api/accounts/'.length));
        const removed = this.removeAccount(accId);
        return sendJson(res, removed ? 200 : 404, { ok: removed, removed, account_id: accId });
      }

      if (method === 'POST' && pathname === '/api/handoff') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        const body = await readJsonBody(req);
        const handoff = this.recordHandoff(body);
        return sendJson(res, 201, { ok: true, handoff });
      }

      if (method === 'POST' && pathname === '/api/execute') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        if (!this.adapterRegistry) {
          return sendJson(res, 503, { ok: false, error: 'AdapterRegistry no configurado.' });
        }
        const body = await readJsonBody(req);
        const result = await this.executeThroughPool(body);
        return sendJson(res, 200, { ok: true, result });
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        if (!this._checkControlAuth(req)) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized', code: ERROR_CODES.GATEWAY_UNAUTHORIZED });
        }
        sendJson(res, 200, { ok: true, status: 'stopping' });
        setImmediate(() => {
          this.stop().catch((err) => {
            this.addLog('error', `Shutdown error: ${safeErrorMessage(err)}`);
          });
        });
        return;
      }

      return sendJson(res, 404, { ok: false, error: 'Not Found' });
    } catch (err) {
      const status = err instanceof GatewayError ? err.status : 500;
      const code = err instanceof GatewayError ? err.code : 'INTERNAL_ERROR';
      const tracePayload = err instanceof GatewayError && err.detail?.failure_trace
        ? {
          abort_origin: err.detail.abort_origin || err.detail.failure_trace.abort_origin || null,
          failure_trace: err.detail.failure_trace,
        }
        : {};
      return sendJson(res, status, { ok: false, error: redactMotherPromptMarkers(safeErrorMessage(err)), code, ...tracePayload });
    }
  }

  /**
   * Ejecuta una tarea usando AccountPool + ProviderAdapter + CredentialProxy (con failover 429 <500ms).
   */
  async executeThroughPool({
    taskId = `tsk_${crypto.randomBytes(4).toString('hex')}`,
    ownerId = 'default',
    provider = 'antigravity',
    model = null,
    prompt = '',
    effort = null,
    cwd = process.cwd(),
    attributionEnv = null,
    extraOptions = {},
    signal = undefined,
  } = {}) {
    const adapter = this.adapterRegistry.get(provider);
    if (!adapter) {
      throw new GatewayError(ERROR_CODES.ADAPTER_NOT_FOUND, `Adaptador '${provider}' no registrado.`, { status: 404 });
    }

    const runner = async (account) => {
      const tracked = this.trackTask({
        id: taskId,
        title: String(prompt || '').slice(0, 80) || taskId,
        provider,
        account_id: account?.id || null,
        status: 'running',
      });

      // Emitir sesión efímera de proxy de credenciales si está configurado
      let proxySession = null;
      let sandboxEnv = null;
      if (this.credentialProxy) {
        const credKey = account?.credentialKey || `${provider}/${account?.id || 'default'}`;
        proxySession = this.credentialProxy.mintTaskSession({
          taskId,
          ownerId,
          credentialKey: credKey,
        });
        sandboxEnv = this.credentialProxy.buildSandboxEnv({
          gatewayUrl: this.origin,
          sessionId: proxySession.sessionId,
          extraEnv: {
            ...(account?.profileHome ? { HOME: account.profileHome } : {}),
            ...(attributionEnv || {}),
          },
        });
      }

      const execStartedMs = Date.now();
      const execStartedAt = new Date(execStartedMs).toISOString();
      const collected = { text: '', usage: null, finishReason: null, events: [], accountId: account?.id || null };
      try {
        for await (const evt of adapter.execute({
          taskId,
          model,
          prompt,
          effort,
          cwd,
          account,
          sandboxEnv,
          gatewayUrl: this.origin,
          proxySessionId: proxySession?.sessionId || null,
          ...extraOptions,
        }, { signal })) {
          collected.events.push(evt);
          if (evt.type === 'text' && typeof evt.text === 'string') collected.text += evt.text;
          if (evt.type === 'usage') collected.usage = evt.usage;
          if (evt.type === 'finish') collected.finishReason = evt.reason || 'completed';
        }
        this.finishTask(tracked.id, { status: 'completed', summary: collected.text.slice(0, 120) });
        return collected;
      } catch (err) {
        const collectedPartial = summarizeCollectedEvents(collected, { provider, model });
        const enrichedErr = wrapErrorWithTrace(err, {
          collectedPartial,
          signal,
          fallbackContext: {
            component: 'gateway:executeThroughPool',
            sourceFile: 'src/gateway/server.mjs',
            provider,
            providerHost: extractSafeHost(extraOptions?.baseUrl || account?.baseUrl || adapter.baseUrl || null),
            model,
            taskId,
            startedAt: execStartedAt,
            elapsedMs: Date.now() - execStartedMs,
            timeoutMs: extraOptions?.timeoutMs ?? null,
            timeoutSource: extraOptions?.timeoutSource ?? null,
            streaming: extraOptions?.stream !== false,
            promptChars: String(prompt || '').length,
          },
        });
        this.finishTask(tracked.id, { status: 'failed', summary: safeErrorMessage(enrichedErr) });
        throw enrichedErr;
      } finally {
        if (proxySession && this.credentialProxy) {
          this.credentialProxy.revokeTaskSession(proxySession.sessionId);
        }
      }
    };

    if (this.accountPool) {
      return this.accountPool.executeWithFailover({
        ownerId,
        provider,
        taskId,
        runFn: runner,
        onFailover: (info) => {
          this.addLog('warn', `Failover ${provider}: ${info.fromAccountId} → ${info.toAccountId} (${info.reason}, ${info.failoverMs}ms)`);
          this.emitEvent('account_failover', info);
        },
      });
    }
    return runner(null);
  }

  async start() {
    if (this.isRunning) return { origin: this.origin, port: this._port, ipcPath: this.ipcPath };
    this._stopped = false;

    this._httpServer = http.createServer((req, res) => {
      this._handleRequest(req, res).catch((err) => {
        sendJson(res, 500, { ok: false, error: safeErrorMessage(err) });
      });
    });
    this._trackServerSockets(this._httpServer);

    await new Promise((resolve, reject) => {
      this._httpServer.once('error', reject);
      this._httpServer.listen(this.requestedPort, this.host, () => {
        this._httpServer.removeListener('error', reject);
        resolve();
      });
    });

    const addr = this._httpServer.address();
    this._port = typeof addr === 'object' && addr ? addr.port : this.requestedPort;
    this._startedAt = new Date().toISOString();

    if (this.ipcPath && process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(this.ipcPath), { recursive: true, mode: 0o700 });
      try { fs.unlinkSync(this.ipcPath); } catch (err) {
        if (err && err.code !== 'ENOENT') throw err;
      }
      this._ipcServer = http.createServer((req, res) => {
        this._handleRequest(req, res).catch((err) => {
          sendJson(res, 500, { ok: false, error: safeErrorMessage(err) });
        });
      });
      this._trackServerSockets(this._ipcServer);
      await new Promise((resolve, reject) => {
        this._ipcServer.once('error', reject);
        this._ipcServer.listen(this.ipcPath, () => {
          this._ipcServer.removeListener('error', reject);
          resolve();
        });
      });
      fs.chmodSync(this.ipcPath, 0o600);
    }

    this.addLog('info', `Gateway iniciado en ${this.origin}${this.ipcPath ? ` (IPC ${this.ipcPath})` : ''}`);
    this.emitEvent('gateway', { status: 'running', origin: this.origin, port: this._port, ipc_path: this.ipcPath });
    return { origin: this.origin, port: this._port, ipcPath: this.ipcPath, controlToken: this.controlToken };
  }

  /**
   * Apagado determinístico: cierra todos los sockets rastreados y elimina el UNIX socket sin dejar huérfanos.
   */
  async stop({ closeTimeoutMs = 2000 } = {}) {
    if (this._stopped) return;
    this._stopped = true;
    for (const approvalId of Array.from(this._approvalWaiters.keys())) {
      this._resolveApprovalWaiter(approvalId, { approved: false, actor: 'gateway_shutdown', decision: 'denied' });
    }
    this.emitEvent('shutdown', { reason: 'requested' });

    const servers = [this._httpServer, this._ipcServer].filter(Boolean);
    for (const sock of this._sockets) {
      try { sock.end(); } catch (err) {
        if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`socket end warn: ${err.message}\n`);
      }
    }

    const forceTimer = setTimeout(() => {
      for (const sock of this._sockets) {
        try { sock.destroy(); } catch (err) {
          if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`socket destroy warn: ${err.message}\n`);
        }
      }
    }, Math.min(closeTimeoutMs, 500));
    forceTimer.unref?.();

    await Promise.all(
      servers.map((srv) => new Promise((resolve) => {
        if (typeof srv.closeAllConnections === 'function') {
          srv.closeAllConnections();
        }
        srv.close(() => resolve());
      }))
    );
    clearTimeout(forceTimer);
    for (const sock of this._sockets) {
      try { sock.destroy(); } catch (err) {
        if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`socket final destroy warn: ${err.message}\n`);
      }
    }
    this._sockets.clear();

    if (this.ipcPath) {
      try { fs.unlinkSync(this.ipcPath); } catch (err) {
        if (err && err.code !== 'ENOENT' && process.env.DEBUG_GATEWAY === '1') {
          process.stderr.write(`ipc unlink warn: ${err.message}\n`);
        }
      }
    }
    this._httpServer = null;
    this._ipcServer = null;
    this._port = null;
  }
}
