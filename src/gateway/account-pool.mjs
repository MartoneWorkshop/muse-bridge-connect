/**
 * src/gateway/account-pool.mjs — Pool multi-cuenta con rotación LRU/prioridad y failover 429 <500 ms (Paso 073).
 *
 * Diferenciador nativo INAGATE complementando clasificación de errores de DeepSeek Harness
 * (MIT License — Copyright (c) 2026 DeepSeek, @deepseek-ai/dsh-llm-pi-ai/src/stream.ts + dsh-deepseek-auth):
 * - Aislamiento estricto por `(ownerId, provider)` (cero cruce de cuentas entre dueños/tenants).
 * - Selección por prioridad (asc) + LRU (`lastUsedAt` asc).
 * - Failover automático `<500 ms` ante `PROVIDER_RATE_LIMIT` (429) o `PROVIDER_QUOTA_EXHAUSTED`.
 * - Sincronización asíncrona con PostgreSQL `POST /api/provider-accounts/:id/cooldown` (T6 Paso 063).
 * - Privacidad estricta (T6 Paso 055): jamás expone porcentajes o saldos de cuenta al agente.
 */

import { EventEmitter } from 'node:events';
import { GatewayError, ERROR_CODES } from '../errors.mjs';

const DEFAULT_429_COOLDOWN_MS = 60_000;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60_000;

export class AccountPool {
  constructor({
    accounts = [],
    bridgeUrl = null,
    getBridgeToken = null,
    fetchFn = globalThis.fetch,
    nowFn = () => Date.now(),
  } = {}) {
    this.bridgeUrl = bridgeUrl ? String(bridgeUrl).replace(/\/+$/, '') : null;
    this.getBridgeToken = typeof getBridgeToken === 'function' ? getBridgeToken : null;
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.events = new EventEmitter();
    this._accounts = new Map();
    this._failoverLog = [];

    for (const acc of accounts) {
      this.addAccount(acc);
    }
  }

  addAccount(account) {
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
    const normalized = {
      id: String(account.id),
      provider: String(account.provider).toLowerCase(),
      ownerId: String(account.ownerId),
      label: String(account.label || account.id),
      priority: Number.isFinite(Number(account.priority)) ? Number(account.priority) : 100,
      billingMode: ['subscription', 'api', 'local'].includes(inferredBilling) ? inferredBilling : 'subscription',
      maxConcurrent: Number.isFinite(Number(account.maxConcurrent)) && Number(account.maxConcurrent) > 0 ? Number(account.maxConcurrent) : 2,
      inFlight: 0,
      credentialKey: account.credentialKey || `${String(account.provider).toLowerCase()}/${account.id}`,
      profileHome: account.profileHome || null,
      baseUrl: account.baseUrl || null,
      mode: account.mode || null,
      healthStatus: account.healthStatus || 'healthy',
      cooldownUntil: account.cooldownUntil ? Number(account.cooldownUntil) : null,
      lastErrorCode: account.lastErrorCode || null,
      lastUsedAt: account.lastUsedAt ? Number(account.lastUsedAt) : 0,
      requestCount: 0,
      failoverCount: 0,
      apiCostUsd: 0,
      equivCostUsd: 0,
    };
    this._accounts.set(normalized.id, normalized);
    return normalized;
  }

  removeAccount(accountId) {
    return this._accounts.delete(String(accountId));
  }

  /**
   * Lista cuentas saludables elegibles estrictamente del MISMO dueño y proveedor,
   * filtrables por `billingMode` (D-10: Subscription-First, nunca desbordar silenciosamente a API paga),
   * ordenadas por prioridad (asc) y luego LRU (lastUsedAt asc).
   */
  getEligibleAccounts({ ownerId, provider, excludeIds = new Set(), billingMode = null } = {}) {
    const now = this.nowFn();
    const normProvider = String(provider || '').toLowerCase();
    const normOwner = String(ownerId || '');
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
   * Ejecuta `runFn(account)` con rotación automática y failover `<500 ms` ante 429 / QUOTA / AUTH.
   * Nunca realiza retry infinito y nunca cruza cuentas entre distintos `ownerId`.
   */
  async executeWithFailover({
    ownerId,
    provider,
    taskId = null,
    billingMode = null,
    allowApiOverflow = false,
    runFn,
    onFailover = null,
  } = {}) {
    const tried = new Set();
    let lastErr = null;
    const strictLane = billingMode || null;

    while (true) {
      const account = this.selectAccount({ ownerId, provider, excludeIds: tried, billingMode: strictLane });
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
          const failoverMs = Math.max(0, this.nowFn() - failStart);
          const failoverEvent = {
            type: 'account_failover',
            taskId,
            ownerId,
            provider,
            fromAccountId: account.id,
            toAccountId: nextCandidates[0].id,
            reason: code || 'RATE_LIMIT',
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
   * Vista segura para TUI / `/api/state` (cero secretos, cero saldos/porcentajes de cuota).
   */
  getSnapshot() {
    const now = this.nowFn();
    return Array.from(this._accounts.values()).map((acc) => {
      const inCooldown = Boolean(acc.cooldownUntil && now < acc.cooldownUntil);
      return {
        id: acc.id,
        label: acc.label,
        provider: acc.provider,
        owner_id: acc.ownerId,
        priority: acc.priority,
        billing_mode: acc.billingMode,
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
