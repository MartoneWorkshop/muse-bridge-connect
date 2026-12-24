/**
 * src/gateway/account-pool.mjs — Pool multi-cuenta con rotación LRU/prioridad,
 * persistencia 0600, cuenta activa y switch configurable (`auto` silencioso vs `ask` pedir OK) (Paso 073 + T9.1 `/cuentas`).
 *
 * Diferenciador nativo INAGATE complementando clasificación de errores de DeepSeek Harness
 * (MIT License — Copyright (c) 2026 DeepSeek, @deepseek-ai/dsh-llm-pi-ai/src/stream.ts + dsh-deepseek-auth):
 * - Aislamiento estricto por `(ownerId, provider)` (cero cruce de cuentas entre dueños/tenants).
 * - Cuenta activa seleccionable por `(ownerId, provider)` + prioridad (asc) + LRU (`lastUsedAt` asc).
 * - Failover configurable ante `PROVIDER_RATE_LIMIT` (429) / `PROVIDER_QUOTA_EXHAUSTED` / `PROVIDER_AUTH_FAILED`:
 *     • `auto` (silencioso): rotación automática `<500 ms` sin interrumpir.
 *     • `ask` (avisar y pedir OK): detiene el switch y solicita aprobación humana explícita (fail-closed si rechaza).
 * - Persistencia atómica `0600` (`~/.inagate/accounts.json`) sin guardar secretos crudos.
 * - Sincronización asíncrona con PostgreSQL `POST /api/provider-accounts/:id/cooldown` (T6 Paso 063).
 * - Privacidad estricta (T6 Paso 055 / H-07): `getSnapshot()` JAMÁS expone porcentajes o saldos al agente.
 */

import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { assertOwnerOnly, defaultInagateDir, writeFileAtomic } from '../credentials/store.mjs';

const DEFAULT_429_COOLDOWN_MS = 60_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;

export const FAILOVER_POLICIES = Object.freeze(['auto', 'ask']);

export function normalizeFailoverPolicy(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (['auto', 'silent', 'silencioso', 'automatico', 'automático'].includes(s)) return 'auto';
  if (['ask', 'pedir', 'preguntar', 'confirm', 'confirmar', 'manual', 'avisar'].includes(s)) return 'ask';
  return null;
}

export function defaultAccountsFile(inagateDir = defaultInagateDir()) {
  return path.join(inagateDir, 'accounts.json');
}

export function loadPersistedAccountsConfig(filePath = defaultAccountsFile()) {
  const st = assertOwnerOnly(filePath);
  if (!st) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      version: Number(parsed.version) || 1,
      failover_policy: normalizeFailoverPolicy(parsed.failover_policy) || 'auto',
      active_by_provider: parsed.active_by_provider && typeof parsed.active_by_provider === 'object'
        ? { ...parsed.active_by_provider }
        : {},
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
    };
  } catch (err) {
    if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`accounts load warn: ${err.message}\n`);
    return null;
  }
}

export function savePersistedAccountsConfig(filePath = defaultAccountsFile(), data = {}) {
  const payload = {
    version: 1,
    failover_policy: normalizeFailoverPolicy(data.failover_policy) || 'auto',
    active_by_provider: data.active_by_provider && typeof data.active_by_provider === 'object'
      ? data.active_by_provider
      : {},
    accounts: Array.isArray(data.accounts) ? data.accounts : [],
    updated_at: new Date().toISOString(),
  };
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return payload;
}

function providerScopeKey(ownerId, provider) {
  return `${String(ownerId || '')}::${String(provider || '').toLowerCase()}`;
}

export class AccountPool {
  constructor({
    accounts = [],
    bridgeUrl = null,
    getBridgeToken = null,
    fetchFn = globalThis.fetch,
    nowFn = () => Date.now(),
    stateFile = null,
    failoverPolicy = null,
    activeByProvider = null,
    requestFailoverApproval = null,
  } = {}) {
    this.bridgeUrl = bridgeUrl ? String(bridgeUrl).replace(/\/+$/, '') : null;
    this.getBridgeToken = typeof getBridgeToken === 'function' ? getBridgeToken : null;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.stateFile = stateFile ? path.resolve(String(stateFile)) : null;
    this.requestFailoverApproval = typeof requestFailoverApproval === 'function' ? requestFailoverApproval : null;
    this.events = new EventEmitter();
    this._accounts = new Map();
    this._failoverLog = [];
    this._activeByProvider = new Map();
    this._failoverPolicy = 'auto';

    // Hidratar desde disco 0600 si `stateFile` existe
    if (this.stateFile) {
      const persisted = loadPersistedAccountsConfig(this.stateFile);
      if (persisted) {
        this._failoverPolicy = persisted.failover_policy || 'auto';
        for (const [k, v] of Object.entries(persisted.active_by_provider || {})) {
          if (v) this._activeByProvider.set(k, String(v));
        }
        for (const acc of persisted.accounts) {
          try {
            this.addAccount(acc, { persist: false });
          } catch {
            // Ignorar entrada inválida sin tumbar arranque
          }
        }
      }
    }

    if (failoverPolicy !== null && failoverPolicy !== undefined) {
      const norm = normalizeFailoverPolicy(failoverPolicy);
      if (norm) this._failoverPolicy = norm;
    }

    if (activeByProvider && typeof activeByProvider === 'object') {
      for (const [k, v] of Object.entries(activeByProvider)) {
        if (v) this._activeByProvider.set(k, String(v));
      }
    }

    for (const acc of accounts) {
      this.addAccount(acc, { persist: false });
    }
  }

  get failoverPolicy() {
    return this._failoverPolicy;
  }

  getFailoverPolicy() {
    return this._failoverPolicy;
  }

  setFailoverPolicy(mode, { persist = true } = {}) {
    const norm = normalizeFailoverPolicy(mode);
    if (!norm) {
      throw new GatewayError(
        ERROR_CODES.PROVIDER_INVALID_REQUEST,
        `Modo de switch inválido '${mode}'. Valores válidos: auto (silencioso) | pedir (avisar y pedir OK).`,
        { status: 400 }
      );
    }
    this._failoverPolicy = norm;
    if (persist) this._persistSafe();
    this.events.emit('failover_policy_changed', { failover_policy: norm, ts: new Date(this.nowFn()).toISOString() });
    return norm;
  }

  _persistSafe() {
    if (!this.stateFile) return;
    const serialized = Array.from(this._accounts.values()).map((acc) => ({
      id: acc.id,
      provider: acc.provider,
      ownerId: acc.ownerId,
      label: acc.label,
      priority: acc.priority,
      billingMode: acc.billingMode,
      maxConcurrent: acc.maxConcurrent,
      credentialKey: acc.credentialKey,
      profileHome: acc.profileHome,
      baseUrl: acc.baseUrl,
      mode: acc.mode,
    }));
    const activeObj = {};
    for (const [k, v] of this._activeByProvider.entries()) {
      activeObj[k] = v;
    }
    savePersistedAccountsConfig(this.stateFile, {
      failover_policy: this._failoverPolicy,
      active_by_provider: activeObj,
      accounts: serialized,
    });
  }

  addAccount(account, { persist = true, makeActive = false } = {}) {
    if (!account || !account.id || !account.provider || !account.ownerId) {
      throw new GatewayError(
        ERROR_CODES.PROVIDER_INVALID_REQUEST,
        'Cuenta del pool requiere { id, provider, ownerId }.',
        { status: 400 }
      );
    }
    const inferredBilling = account.billingMode || account.billing_mode || (
      ['antigravity', 'agy'].includes(String(account.provider).toLowerCase()) || account.mode === 'cli'
        ? 'subscription'
        : (['ollama', 'local', 'vllm'].includes(String(account.provider).toLowerCase()) ? 'local' : 'subscription')
    );
    const prev = this._accounts.get(String(account.id));
    const normalized = {
      id: String(account.id),
      provider: String(account.provider).toLowerCase(),
      ownerId: String(account.ownerId),
      label: String(account.label || account.id),
      priority: Number.isFinite(Number(account.priority)) ? Number(account.priority) : 100,
      billingMode: ['subscription', 'api', 'local'].includes(inferredBilling) ? inferredBilling : 'subscription',
      maxConcurrent: Number.isFinite(Number(account.maxConcurrent)) && Number(account.maxConcurrent) > 0 ? Number(account.maxConcurrent) : 2,
      inFlight: prev?.inFlight || 0,
      credentialKey: account.credentialKey || `${String(account.provider).toLowerCase()}/${account.id}`,
      profileHome: account.profileHome || null,
      baseUrl: account.baseUrl || null,
      mode: account.mode || null,
      healthStatus: account.healthStatus || prev?.healthStatus || 'healthy',
      cooldownUntil: account.cooldownUntil ? Number(account.cooldownUntil) : (prev?.cooldownUntil || null),
      lastErrorCode: account.lastErrorCode || prev?.lastErrorCode || null,
      lastUsedAt: account.lastUsedAt ? Number(account.lastUsedAt) : (prev?.lastUsedAt || 0),
      requestCount: prev?.requestCount || 0,
      failoverCount: prev?.failoverCount || 0,
      apiCostUsd: prev?.apiCostUsd || 0,
      equivCostUsd: prev?.equivCostUsd || 0,
    };
    this._accounts.set(normalized.id, normalized);

    const scopeKey = providerScopeKey(normalized.ownerId, normalized.provider);
    if (makeActive || !this._activeByProvider.has(scopeKey)) {
      this._activeByProvider.set(scopeKey, normalized.id);
    }
    if (persist) this._persistSafe();
    this.events.emit('account_added', {
      accountId: normalized.id,
      label: normalized.label,
      provider: normalized.provider,
      ownerId: normalized.ownerId,
    });
    return normalized;
  }

  getAccount(accountId) {
    return this._accounts.get(String(accountId)) || null;
  }

  findAccount(query, { ownerId = null, provider = null } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    for (const acc of this._accounts.values()) {
      if (ownerId && acc.ownerId !== String(ownerId)) continue;
      if (provider && acc.provider !== String(provider).toLowerCase()) continue;
      if (acc.id.toLowerCase() === q || acc.label.toLowerCase() === q) return acc;
    }
    for (const acc of this._accounts.values()) {
      if (ownerId && acc.ownerId !== String(ownerId)) continue;
      if (provider && acc.provider !== String(provider).toLowerCase()) continue;
      if (acc.label.toLowerCase().includes(q) || acc.id.toLowerCase().includes(q)) return acc;
    }
    return null;
  }

  listAccountsRaw({ ownerId = null, provider = null } = {}) {
    const out = [];
    for (const acc of this._accounts.values()) {
      if (ownerId && acc.ownerId !== String(ownerId)) continue;
      if (provider && acc.provider !== String(provider).toLowerCase()) continue;
      out.push(acc);
    }
    out.sort((a, b) => {
      const aAct = this.isAccountActive(a.id) ? 0 : 1;
      const bAct = this.isAccountActive(b.id) ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      if (a.priority !== b.priority) return a.priority - b.priority;
      return a.id.localeCompare(b.id);
    });
    return out;
  }

  isAccountActive(accountId) {
    const acc = this._accounts.get(String(accountId));
    if (!acc) return false;
    const scopeKey = providerScopeKey(acc.ownerId, acc.provider);
    const activeId = this._activeByProvider.get(scopeKey);
    if (activeId) return activeId === acc.id;
    // Fallback al de mayor prioridad si no hay pin explícito
    const same = Array.from(this._accounts.values())
      .filter((a) => a.ownerId === acc.ownerId && a.provider === acc.provider)
      .sort((a, b) => (a.priority - b.priority) || a.id.localeCompare(b.id));
    return same[0]?.id === acc.id;
  }

  getActiveAccount({ ownerId, provider } = {}) {
    const normOwner = String(ownerId || '');
    const normProvider = String(provider || '').toLowerCase();
    const scopeKey = providerScopeKey(normOwner, normProvider);
    const pinnedId = this._activeByProvider.get(scopeKey);
    if (pinnedId && this._accounts.has(pinnedId)) {
      const acc = this._accounts.get(pinnedId);
      if (acc.ownerId === normOwner && acc.provider === normProvider) return acc;
    }
    const eligible = this.getEligibleAccounts({ ownerId: normOwner, provider: normProvider });
    return eligible[0] || null;
  }

  setActiveAccount(accountIdOrLabel, { ownerId = null, provider = null, persist = true } = {}) {
    const acc = this.findAccount(accountIdOrLabel, { ownerId, provider });
    if (!acc) {
      throw new GatewayError(
        ERROR_CODES.PROVIDER_INVALID_REQUEST,
        `Cuenta '${accountIdOrLabel}' no encontrada en el pool.`,
        { status: 404 }
      );
    }
    const scopeKey = providerScopeKey(acc.ownerId, acc.provider);
    const prevId = this._activeByProvider.get(scopeKey) || null;
    this._activeByProvider.set(scopeKey, acc.id);
    if (persist) this._persistSafe();
    this.events.emit('account_activated', {
      accountId: acc.id,
      label: acc.label,
      previousAccountId: prevId,
      provider: acc.provider,
      ownerId: acc.ownerId,
      ts: new Date(this.nowFn()).toISOString(),
    });
    return acc;
  }

  removeAccount(accountId, { persist = true } = {}) {
    const acc = this._accounts.get(String(accountId));
    if (!acc) return false;
    const deleted = this._accounts.delete(acc.id);
    const scopeKey = providerScopeKey(acc.ownerId, acc.provider);
    if (this._activeByProvider.get(scopeKey) === acc.id) {
      this._activeByProvider.delete(scopeKey);
      const next = this.getEligibleAccounts({ ownerId: acc.ownerId, provider: acc.provider })[0];
      if (next) this._activeByProvider.set(scopeKey, next.id);
    }
    if (persist) this._persistSafe();
    this.events.emit('account_removed', { accountId: acc.id, provider: acc.provider });
    return deleted;
  }

  /**
   * Lista cuentas saludables elegibles estrictamente del MISMO dueño y proveedor,
   * filtrables por `billingMode` (D-10: Subscription-First, nunca desbordar silenciosamente a API paga),
   * ordenadas por cuenta activa primero, luego prioridad (asc) y luego LRU (lastUsedAt asc).
   */
  getEligibleAccounts({ ownerId, provider, excludeIds = new Set(), billingMode = null } = {}) {
    const now = this.nowFn();
    const normProvider = String(provider || '').toLowerCase();
    const normOwner = String(ownerId || '');
    const activeId = this._activeByProvider.get(providerScopeKey(normOwner, normProvider)) || null;
    const eligible = [];

    for (const acc of this._accounts.values()) {
      if (acc.ownerId !== normOwner) continue;
      if (acc.provider !== normProvider) continue;
      if (billingMode && acc.billingMode !== billingMode) continue;
      if (excludeIds.has(acc.id)) continue;
      if (acc.healthStatus === 'auth_error') continue;
      // Recuperación automática cuando vence cooldown_until
      if (acc.cooldownUntil && now >= acc.cooldownUntil) {
        acc.cooldownUntil = null;
        if (acc.healthStatus === 'cooldown' || acc.healthStatus === 'quota_exhausted') {
          acc.healthStatus = 'healthy';
        }
      }
      if (acc.cooldownUntil && now < acc.cooldownUntil) continue;
      eligible.push(acc);
    }

    eligible.sort((a, b) => {
      const aAct = activeId && a.id === activeId ? 0 : 1;
      const bAct = activeId && b.id === activeId ? 0 : 1;
      if (aAct !== bAct) return aAct - bAct;
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.lastUsedAt !== b.lastUsedAt) return a.lastUsedAt - b.lastUsedAt;
      return a.id.localeCompare(b.id);
    });
    return eligible;
  }

  selectAccount({ ownerId, provider, excludeIds = new Set(), billingMode = null } = {}) {
    const eligible = this.getEligibleAccounts({ ownerId, provider, excludeIds, billingMode });
    if (eligible.length === 0) return null;
    const picked = eligible[0];
    picked.lastUsedAt = this.nowFn();
    picked.requestCount += 1;
    return picked;
  }

  recordUsageCost(accountId, { equivCostUsd = 0 } = {}) {
    const acc = this._accounts.get(String(accountId));
    if (!acc) return null;
    const eq = Number.isFinite(Number(equivCostUsd)) ? Number(equivCostUsd) : 0;
    acc.equivCostUsd = Number((acc.equivCostUsd + eq).toFixed(6));
    // Regla D-10 / I-13: gasto API real = $0.00 en suscripción o local
    if (acc.billingMode === 'api') {
      acc.apiCostUsd = Number((acc.apiCostUsd + eq).toFixed(6));
    }
    return { billing_mode: acc.billingMode, api_cost_usd: acc.apiCostUsd, equiv_cost_usd: acc.equivCostUsd };
  }

  markCooldown(accountId, { code = 'RATE_LIMIT', retryAfterMs = null, errorMessage = '' } = {}) {
    const acc = this._accounts.get(String(accountId));
    if (!acc) return null;
    const now = this.nowFn();
    const isQuota = code === ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED || code === 'QUOTA';
    const isAuth = code === ERROR_CODES.PROVIDER_AUTH_FAILED || code === 'AUTH';
    const durationMs = isAuth
      ? null
      : (Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : (isQuota ? DEFAULT_QUOTA_COOLDOWN_MS : DEFAULT_429_COOLDOWN_MS));

    acc.lastErrorCode = code;
    acc.healthStatus = isAuth ? 'auth_error' : (isQuota ? 'quota_exhausted' : 'cooldown');
    acc.cooldownUntil = durationMs ? (now + durationMs) : null;
    acc.failoverCount += 1;

    this.events.emit('account_cooldown', {
      accountId: acc.id,
      provider: acc.provider,
      ownerId: acc.ownerId,
      healthStatus: acc.healthStatus,
      cooldownUntil: acc.cooldownUntil ? new Date(acc.cooldownUntil).toISOString() : null,
      code,
    });

    // Sincronización asíncrona con PG staging (POST /api/provider-accounts/:id/cooldown) sin bloquear failover <500ms
    if (this.bridgeUrl && this.getBridgeToken) {
      const token = this.getBridgeToken();
      if (token) {
        Promise.resolve(this.fetchFn(`${this.bridgeUrl}/api/provider-accounts/${encodeURIComponent(acc.id)}/cooldown`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            status: isAuth ? 401 : 429,
            error_message: String(errorMessage || code).slice(0, 300),
            headers: durationMs ? { 'retry-after-ms': String(durationMs) } : {},
          }),
        })).catch((syncErr) => {
          this.events.emit('sync_warning', { accountId: acc.id, error: syncErr.message });
        });
      }
    }

    return acc;
  }

  clearCooldown(accountId) {
    const acc = this._accounts.get(String(accountId));
    if (!acc) return null;
    acc.cooldownUntil = null;
    acc.lastErrorCode = null;
    acc.healthStatus = 'healthy';
    this.events.emit('account_recovered', { accountId: acc.id, provider: acc.provider });
    return acc;
  }

  /**
   * Ejecuta `runFn(account)` con rotación configurable ante 429 / QUOTA / AUTH:
   *  - `auto` (silencioso): rota `<500 ms` y actualiza cuenta activa.
   *  - `ask` (avisar y pedir OK): consulta `requestFailoverApproval`; si rechaza o no hay canal humano, falla cerrado.
   * Nunca realiza retry infinito y nunca cruza cuentas entre distintos `ownerId`.
   */
  async executeWithFailover({
    ownerId,
    provider,
    taskId = null,
    billingMode = null,
    allowApiOverflow = false,
    failoverPolicy = null,
    requestFailoverApproval = null,
    runFn,
    onFailover = null,
  } = {}) {
    const tried = new Set();
    let lastErr = null;
    const strictLane = billingMode || null;
    const effectivePolicy = normalizeFailoverPolicy(failoverPolicy) || this._failoverPolicy || 'auto';
    const approvalFn = typeof requestFailoverApproval === 'function'
      ? requestFailoverApproval
      : this.requestFailoverApproval;
    let forcedNextId = null;

    while (true) {
      let account = null;
      if (forcedNextId) {
        const candidate = this._accounts.get(forcedNextId);
        forcedNextId = null;
        if (candidate && candidate.ownerId === String(ownerId) && candidate.provider === String(provider).toLowerCase() && !tried.has(candidate.id)) {
          candidate.lastUsedAt = this.nowFn();
          candidate.requestCount += 1;
          account = candidate;
        }
      }
      if (!account) {
        account = this.selectAccount({ ownerId, provider, excludeIds: tried, billingMode: strictLane });
      }
      if (!account) {
        // Regla D-10: si se pidió `subscription` (Subscription-First) y existe cuenta `api` disponible,
        // bloquear con API_OVERFLOW_APPROVAL_REQUIRED salvo consentimiento explícito `allowApiOverflow: true`.
        if (strictLane === 'subscription') {
          const apiCandidates = this.getEligibleAccounts({ ownerId, provider, excludeIds: tried, billingMode: 'api' });
          if (apiCandidates.length > 0) {
            if (allowApiOverflow) {
              const apiAcc = this.selectAccount({ ownerId, provider, excludeIds: tried, billingMode: 'api' });
              if (apiAcc) {
                tried.add(apiAcc.id);
                return await runFn(apiAcc);
              }
            }
            throw new GatewayError(
              ERROR_CODES.API_OVERFLOW_APPROVAL_REQUIRED,
              `Suscripciones agotadas para '${provider}'; hay clave API disponible pero requiere aprobación explícita (ASK) para evitar cobro sorpresa.`,
              {
                status: 402,
                retryable: false,
                detail: {
                  ownerId,
                  provider,
                  tried: Array.from(tried),
                  available_api_accounts: apiCandidates.map((a) => a.id),
                },
              }
            );
          }
        }
        const earliestRetryAt = this._findEarliestRetryAt({ ownerId, provider });
        throw new GatewayError(
          ERROR_CODES.ALL_ACCOUNTS_COOLDOWN,
          `Sin cuentas saludables disponibles para owner='${ownerId}' provider='${provider}'.`,
          {
            status: 429,
            retryable: Boolean(earliestRetryAt),
            detail: {
              ownerId,
              provider,
              tried: Array.from(tried),
              earliestRetryAt,
              lastError: lastErr ? lastErr.code || lastErr.message : null,
            },
            cause: lastErr || undefined,
          }
        );
      }

      tried.add(account.id);
      account.inFlight += 1;
      try {
        return await runFn(account);
      } catch (err) {
        lastErr = err;
        const code = err?.code || '';
        const shouldFailover =
          code === ERROR_CODES.PROVIDER_RATE_LIMIT ||
          code === ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED ||
          code === ERROR_CODES.PROVIDER_AUTH_FAILED ||
          err?.status === 429;

        if (!shouldFailover) {
          throw err;
        }

        const failStart = this.nowFn();
        this.markCooldown(account.id, {
          code: code || ERROR_CODES.PROVIDER_RATE_LIMIT,
          retryAfterMs: err?.retryAfterMs || null,
          errorMessage: err?.message || '',
        });

        const nextCandidates = this.getEligibleAccounts({ ownerId, provider, excludeIds: tried, billingMode: strictLane });
        if (nextCandidates.length > 0) {
          let targetAcc = nextCandidates[0];
          let approvedBy = effectivePolicy === 'auto' ? 'auto_silent' : null;

          if (effectivePolicy === 'ask') {
            const proposal = {
              type: 'account_switch_requested',
              taskId,
              ownerId,
              provider,
              fromAccountId: account.id,
              fromLabel: account.label,
              toAccountId: targetAcc.id,
              toLabel: targetAcc.label,
              candidates: nextCandidates.map((c) => ({ id: c.id, label: c.label })),
              reason: code || 'QUOTA_EXHAUSTED',
              retryAfterMs: err?.retryAfterMs || null,
              ts: new Date(this.nowFn()).toISOString(),
            };
            this.events.emit('account_switch_requested', proposal);

            if (!approvalFn) {
              throw new GatewayError(
                ERROR_CODES.ACCOUNT_SWITCH_APPROVAL_REQUIRED,
                `Cuota/límite agotado en '${account.label}'. Modo switch='pedir' requiere tu OK para pasar a '${targetAcc.label}'.`,
                {
                  status: 409,
                  retryable: true,
                  detail: proposal,
                  cause: err,
                }
              );
            }

            const decision = await approvalFn(proposal);
            const approved = typeof decision === 'boolean' ? decision : Boolean(decision?.approved);
            if (!approved) {
              throw new GatewayError(
                ERROR_CODES.ACCOUNT_SWITCH_DENIED,
                `Switch de cuenta rechazado por el usuario (${account.label} → ${targetAcc.label}).`,
                {
                  status: 403,
                  retryable: false,
                  detail: { ...proposal, decision },
                  cause: err,
                }
              );
            }
            if (decision && typeof decision === 'object' && decision.targetAccountId) {
              const chosen = nextCandidates.find((c) => c.id === decision.targetAccountId);
              if (chosen) targetAcc = chosen;
            }
            approvedBy = (decision && typeof decision === 'object' && decision.actor) || 'human_approved';
          }

          forcedNextId = targetAcc.id;
          // Promover nueva cuenta como activa para que `/cuentas` refleje la cuenta en uso
          this._activeByProvider.set(providerScopeKey(ownerId, provider), targetAcc.id);
          this._persistSafe();

          const failoverMs = Math.max(0, this.nowFn() - failStart);
          const failoverEvent = {
            type: 'account_failover',
            taskId,
            ownerId,
            provider,
            fromAccountId: account.id,
            fromLabel: account.label,
            toAccountId: targetAcc.id,
            toLabel: targetAcc.label,
            reason: code || 'RATE_LIMIT',
            policy: effectivePolicy,
            approvedBy,
            failoverMs,
            retryAfterMs: err?.retryAfterMs || null,
            ts: new Date(this.nowFn()).toISOString(),
          };
          this._failoverLog.push(failoverEvent);
          this.events.emit('account_failover', failoverEvent);
          if (typeof onFailover === 'function') onFailover(failoverEvent);
        }
      } finally {
        account.inFlight = Math.max(0, account.inFlight - 1);
      }
    }
  }

  _findEarliestRetryAt({ ownerId, provider }) {
    const normProvider = String(provider || '').toLowerCase();
    const normOwner = String(ownerId || '');
    let earliest = null;
    for (const acc of this._accounts.values()) {
      if (acc.ownerId !== normOwner || acc.provider !== normProvider) continue;
      if (acc.cooldownUntil && (earliest === null || acc.cooldownUntil < earliest)) {
        earliest = acc.cooldownUntil;
      }
    }
    return earliest ? new Date(earliest).toISOString() : null;
  }

  /**
   * Vista segura para TUI / `/api/state` / WS (cero secretos, cero saldos/porcentajes de cuota — H-07).
   */
  getSnapshot({ ownerId = null } = {}) {
    const now = this.nowFn();
    const filterOwner = ownerId !== null && ownerId !== undefined ? String(ownerId).trim() : null;
    return Array.from(this._accounts.values())
      .filter((acc) => (!filterOwner || acc.ownerId === filterOwner))
      .map((acc) => {
      const inCooldown = Boolean(acc.cooldownUntil && now < acc.cooldownUntil);
      return {
        id: acc.id,
        label: acc.label,
        provider: acc.provider,
        owner_id: acc.ownerId,
        priority: acc.priority,
        billing_mode: acc.billingMode,
        is_active: this.isAccountActive(acc.id),
        profile_configured: Boolean(acc.profileHome),
        in_flight: acc.inFlight,
        api_cost_usd: acc.apiCostUsd,
        equiv_cost_usd: acc.equivCostUsd,
        health_status: inCooldown ? acc.healthStatus : (acc.healthStatus === 'auth_error' ? 'auth_error' : 'healthy'),
        cooldown_remaining_ms: inCooldown ? Math.max(0, acc.cooldownUntil - now) : 0,
        request_count: acc.requestCount,
        failover_count: acc.failoverCount,
        last_error_code: acc.lastErrorCode,
      };
    });
  }

  getFailoverLog() {
    return [...this._failoverLog];
  }
}
