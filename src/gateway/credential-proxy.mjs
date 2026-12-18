/**
 * src/gateway/credential-proxy.mjs — Aislamiento y proxy efímero de credenciales fuera del sandbox (Paso 074).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-subprocess: SENSITIVE_ENV_PATTERN + scrubbedParentEnv() (definición única).
 *   - @deepseek-ai/dsh-subagent-claude-code: sdkEnvironmentOverlay() con tombstones `undefined`.
 *   - @deepseek-ai/dsh-shell-env: reconstrucción explícita del overlay por ejecución.
 *   - @deepseek-ai/dsh-deepseek-auth: vinculación estricta de credenciales al `origin` destino.
 * Implementado bajo gobernanza INAGATE: `env` dentro del agente devuelve 0 API keys/tokens maestros/DB URLs.
 */

import crypto from 'node:crypto';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { assertOriginMatches } from './net-guard.mjs';

export const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN|DATABASE_URL|PGPASS|AUTH|CREDENTIAL|COOKIE|PRIVATE/i;
const SCRUBBED_PLATFORM_PREFIXES = ['INAGATE_SECRET_', 'BRIDGE_TOKEN', 'BRIDGE_DELEGATED_TOKEN', 'DSH_'];

/**
 * Base canónica del entorno de cualquier subproceso/agente hijo:
 * elimina toda variable con forma de credencial y variables privadas de plataforma,
 * preservando PATH, HOME, locale y variables de red no sensibles.
 */
export function scrubbedParentEnv(baseEnv = process.env, explicitOverlay = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (value === undefined || value === null) continue;
    const upper = key.toUpperCase();
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    if (SCRUBBED_PLATFORM_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    clean[key] = String(value);
  }
  for (const [key, value] of Object.entries(explicitOverlay || {})) {
    if (value === undefined || value === null) {
      delete clean[key];
    } else {
      clean[key] = String(value);
    }
  }
  return clean;
}

/**
 * Overlay estilo `sdkEnvironmentOverlay` con tombstones explícitos `undefined` para SDKs que mezclan
 * internamente `process.env` con las opciones recibidas.
 */
export function sdkEnvironmentOverlay(explicitEnv = {}, parentEnv = process.env) {
  const overlay = {};
  for (const key of Object.keys(parentEnv || {})) {
    const upper = key.toUpperCase();
    if (SENSITIVE_ENV_PATTERN.test(key) || SCRUBBED_PLATFORM_PREFIXES.some((p) => upper.startsWith(p))) {
      overlay[key] = undefined;
    }
  }
  for (const [key, value] of Object.entries(explicitEnv || {})) {
    overlay[key] = value === null ? undefined : value;
  }
  return overlay;
}

/**
 * Audita que un diccionario `env` de subproceso no contenga ningún secreto filtrado.
 */
export function auditSandboxEnv(envObj) {
  const leaks = [];
  for (const [key, value] of Object.entries(envObj || {})) {
    if (value === undefined || value === null || value === '') continue;
    // Permitimos explícitamente el handle opaco efímero de sesión local del proxy (sin contener llaves reales)
    if (key === 'INAGATE_PROXY_SESSION' || key === 'INAGATE_GATEWAY_URL') continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) {
      leaks.push(key);
    }
  }
  return { clean: leaks.length === 0, leaks };
}

/**
 * Proxy efímero de credenciales:
 * - Emite un session handle efímero ligado a (taskId, runId, ownerId, ttl).
 * - El agente/subproceso SOLO conoce `INAGATE_GATEWAY_URL` + `INAGATE_PROXY_SESSION` (ni API keys ni tokens maestros).
 * - El Gateway valida sesión efímera + `origin` destino + inyecta la credencial real desde CredentialStore en el tramo saliente.
 */
export class CredentialProxy {
  constructor({ credentialStore, allowedOrigins = [], fetchFn = globalThis.fetch, defaultTtlMs = 15 * 60_000 } = {}) {
    this.credentialStore = credentialStore;
    this.allowedOrigins = Array.isArray(allowedOrigins) ? allowedOrigins : [];
    this.fetchFn = fetchFn;
    this.defaultTtlMs = defaultTtlMs;
    this._sessions = new Map();
  }

  mintTaskSession({ taskId, runId = null, ownerId, credentialKey, allowedOrigins = null, ttlMs = null } = {}) {
    if (!taskId || !ownerId || !credentialKey) {
      throw new GatewayError(
        ERROR_CODES.TASK_TOKEN_INVALID,
        'mintTaskSession requiere taskId, ownerId y credentialKey.',
        { status: 400 }
      );
    }
    const sessionId = `igps_${crypto.randomBytes(24).toString('hex')}`;
    const expiresAt = Date.now() + (Number(ttlMs) > 0 ? Number(ttlMs) : this.defaultTtlMs);
    this._sessions.set(sessionId, {
      sessionId,
      taskId: String(taskId),
      runId: runId ? String(runId) : null,
      ownerId: String(ownerId),
      credentialKey: String(credentialKey),
      allowedOrigins: Array.isArray(allowedOrigins) && allowedOrigins.length > 0 ? allowedOrigins : this.allowedOrigins,
      expiresAt,
      revoked: false,
      calls: 0,
    });
    return { sessionId, expiresAt };
  }

  verifyTaskSession(sessionId) {
    if (!sessionId || typeof sessionId !== 'string') {
      throw new GatewayError(ERROR_CODES.TASK_TOKEN_INVALID, 'Sesión efímera de proxy ausente.', { status: 401 });
    }
    const entry = this._sessions.get(sessionId);
    if (!entry || entry.revoked) {
      throw new GatewayError(ERROR_CODES.TASK_TOKEN_INVALID, 'Sesión efímera de proxy inválida o revocada.', { status: 401 });
    }
    if (Date.now() >= entry.expiresAt) {
      this._sessions.delete(sessionId);
      throw new GatewayError(ERROR_CODES.TASK_TOKEN_EXPIRED, 'Sesión efímera de proxy expirada.', { status: 401 });
    }
    return entry;
  }

  revokeTaskSession(sessionId) {
    const entry = this._sessions.get(sessionId);
    if (!entry) return false;
    entry.revoked = true;
    this._sessions.delete(sessionId);
    return true;
  }

  revokeAllForTask(taskId) {
    let count = 0;
    for (const [sid, entry] of this._sessions.entries()) {
      if (entry.taskId === String(taskId)) {
        entry.revoked = true;
        this._sessions.delete(sid);
        count++;
      }
    }
    return count;
  }

  buildSandboxEnv({ gatewayUrl, sessionId, extraEnv = {}, baseEnv = process.env } = {}) {
    const clean = scrubbedParentEnv(baseEnv, {
      ...(extraEnv || {}),
      ...(gatewayUrl ? { INAGATE_GATEWAY_URL: String(gatewayUrl) } : {}),
      ...(sessionId ? { INAGATE_PROXY_SESSION: String(sessionId) } : {}),
    });
    const check = auditSandboxEnv(clean);
    if (!check.clean) {
      throw new GatewayError(
        ERROR_CODES.CREDENTIAL_PERMISSIONS_UNSAFE,
        `Env de sandbox rechazado por fugas sensibles: ${check.leaks.join(', ')}`,
        { status: 500, detail: { leaks: check.leaks } }
      );
    }
    return clean;
  }

  /**
   * Reenvía una petición saliente desde el Gateway inyectando la credencial real por operación
   * (jamás expuesta al agente). Valida `origin` estricto y rechaza credenciales embebidas en URL.
   */
  async proxyOutbound({ sessionId, url, method = 'POST', headers = {}, body = undefined, headerStyle = 'bearer', signal = undefined } = {}) {
    const session = this.verifyTaskSession(sessionId);
    const parsedUrl = assertOriginMatches(url, session.allowedOrigins);
    const cred = this.credentialStore ? this.credentialStore.resolve(session.credentialKey) : null;
    if (!cred) {
      throw new GatewayError(
        ERROR_CODES.CREDENTIAL_NOT_FOUND,
        `Credencial '${session.credentialKey}' no disponible en almacén local.`,
        { status: 401 }
      );
    }
    const secret = cred.apiKey || cred.access_token || cred.token;
    if (!secret) {
      throw new GatewayError(
        ERROR_CODES.CREDENTIAL_NOT_FOUND,
        `Registro '${session.credentialKey}' sin secreto utilizable.`,
        { status: 401 }
      );
    }

    // Copiar cabeceras eliminando cualquier intento de inyección previa de auth del sandbox
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      const lower = k.toLowerCase();
      if (lower === 'authorization' || lower === 'x-api-key' || lower === 'x-goog-api-key' || lower === 'x-inagate-proxy-session') {
        continue;
      }
      outHeaders[k] = v;
    }
    if (headerStyle === 'anthropic') {
      outHeaders['x-api-key'] = secret;
      if (!outHeaders['anthropic-version']) outHeaders['anthropic-version'] = '2023-06-01';
    } else if (headerStyle === 'gemini') {
      outHeaders['x-goog-api-key'] = secret;
    } else {
      outHeaders.Authorization = `Bearer ${secret}`;
    }

    session.calls += 1;
    return this.fetchFn(parsedUrl.toString(), {
      method,
      headers: outHeaders,
      body,
      signal,
    });
  }
}
