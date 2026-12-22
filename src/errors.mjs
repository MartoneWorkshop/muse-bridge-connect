/**
 * src/errors.mjs — Errores tipados del Gateway Local (inagate-bridge-connect v2).
 *
 * Patrón adaptado de @deepseek-ai/dsh-error:
 * MIT License — Copyright (c) 2026 DeepSeek (deepseek-ai/deepseek-harness)
 * Implementado bajo gobernanza INAGATE.
 */

export const UPPER_SNAKE_CODE_RE = /^[A-Z][A-Z0-9_]+$/;

export const ERROR_CODES = Object.freeze({
  // Gateway & Network (Pasos 065-066)
  GATEWAY_WILDCARD_BIND_REJECTED: 'GATEWAY_WILDCARD_BIND_REJECTED',
  GATEWAY_NON_LOOPBACK_REJECTED: 'GATEWAY_NON_LOOPBACK_REJECTED',
  GATEWAY_ALREADY_RUNNING: 'GATEWAY_ALREADY_RUNNING',
  GATEWAY_NOT_RUNNING: 'GATEWAY_NOT_RUNNING',
  GATEWAY_SHUTDOWN_TIMEOUT: 'GATEWAY_SHUTDOWN_TIMEOUT',
  GATEWAY_ORIGIN_MISMATCH: 'GATEWAY_ORIGIN_MISMATCH',
  GATEWAY_EMBEDDED_CREDENTIALS_URL: 'GATEWAY_EMBEDDED_CREDENTIALS_URL',
  GATEWAY_UNAUTHORIZED: 'GATEWAY_UNAUTHORIZED',

  // Device Flow (Paso 067)
  DEVICE_FLOW_FAILED: 'DEVICE_FLOW_FAILED',
  DEVICE_FLOW_EXPIRED: 'DEVICE_FLOW_EXPIRED',
  DEVICE_FLOW_DENIED: 'DEVICE_FLOW_DENIED',
  DEVICE_FLOW_ABORTED: 'DEVICE_FLOW_ABORTED',
  DEVICE_URL_TOKEN_FORBIDDEN: 'DEVICE_URL_TOKEN_FORBIDDEN',

  // Credentials & Proxy (Paso 074)
  CREDENTIAL_PERMISSIONS_UNSAFE: 'CREDENTIAL_PERMISSIONS_UNSAFE',
  CREDENTIAL_STORE_CORRUPT: 'CREDENTIAL_STORE_CORRUPT',
  CREDENTIAL_LOCK_TIMEOUT: 'CREDENTIAL_LOCK_TIMEOUT',
  CREDENTIAL_NOT_FOUND: 'CREDENTIAL_NOT_FOUND',
  TASK_TOKEN_INVALID: 'TASK_TOKEN_INVALID',
  TASK_TOKEN_EXPIRED: 'TASK_TOKEN_EXPIRED',

  // ProviderAdapter & Account Pool (Pasos 068-073)
  ADAPTER_NOT_FOUND: 'ADAPTER_NOT_FOUND',
  ADAPTER_DUPLICATE: 'ADAPTER_DUPLICATE',
  UNSUPPORTED_OPTION: 'UNSUPPORTED_OPTION',
  PROVIDER_RATE_LIMIT: 'PROVIDER_RATE_LIMIT',
  PROVIDER_QUOTA_EXHAUSTED: 'PROVIDER_QUOTA_EXHAUSTED',
  PROVIDER_AUTH_FAILED: 'PROVIDER_AUTH_FAILED',
  PROVIDER_CONTEXT_WINDOW_EXCEEDED: 'PROVIDER_CONTEXT_WINDOW_EXCEEDED',
  PROVIDER_INVALID_REQUEST: 'PROVIDER_INVALID_REQUEST',
  PROVIDER_SERVER_ERROR: 'PROVIDER_SERVER_ERROR',
  PROVIDER_ABORTED: 'PROVIDER_ABORTED',
  PROVIDER_STREAM_CONTRACT_VIOLATION: 'PROVIDER_STREAM_CONTRACT_VIOLATION',
  PROVIDER_RESPONSE_TOO_LARGE: 'PROVIDER_RESPONSE_TOO_LARGE',
  ALL_ACCOUNTS_COOLDOWN: 'ALL_ACCOUNTS_COOLDOWN',
  ACCOUNT_OWNER_MISMATCH: 'ACCOUNT_OWNER_MISMATCH',
  QUOTA_PRIVACY_VIOLATION: 'QUOTA_PRIVACY_VIOLATION',

  // Terminal Funcional (T9: árbol de trabajo, diffs, skills import, permisos, multi-modelo)
  WORKSPACE_PATH_ESCAPE: 'WORKSPACE_PATH_ESCAPE',
  WORKSPACE_INVALID_DIR: 'WORKSPACE_INVALID_DIR',
  PATCH_PARSE_ERROR: 'PATCH_PARSE_ERROR',
  PATCH_APPLY_FAILED: 'PATCH_APPLY_FAILED',
  SKILL_IMPORT_REJECTED: 'SKILL_IMPORT_REJECTED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  PLAN_MODE_READ_ONLY: 'PLAN_MODE_READ_ONLY',
  API_OVERFLOW_APPROVAL_REQUIRED: 'API_OVERFLOW_APPROVAL_REQUIRED',
  DELEGATION_POLICY_BLOCKED: 'DELEGATION_POLICY_BLOCKED',

  // /cuentas: Pool multi-cuenta interactivo y switch configurable (T9.1)
  ACCOUNT_SWITCH_APPROVAL_REQUIRED: 'ACCOUNT_SWITCH_APPROVAL_REQUIRED',
  ACCOUNT_SWITCH_DENIED: 'ACCOUNT_SWITCH_DENIED',
  AGY_PROFILE_INVALID: 'AGY_PROFILE_INVALID',

  // Compuertas de corrida (prefijo KV inmutable, checkpoint sin colisión, C10-C12)
  KV_PREFIX_MUTATED: 'KV_PREFIX_MUTATED',
  CHECKPOINT_VERIFICATION_COLLISION: 'CHECKPOINT_VERIFICATION_COLLISION',
  VERIFICATION_BYPASSED: 'VERIFICATION_BYPASSED',
  SYNTAX_ERROR_ROLLED_BACK: 'SYNTAX_ERROR_ROLLED_BACK',
});

export class GatewayError extends Error {
  constructor(code, message, { status = 400, retryable = false, retryAfterMs = null, detail = {}, cause = undefined } = {}) {
    if (typeof code !== 'string' || !UPPER_SNAKE_CODE_RE.test(code)) {
      throw new TypeError(`GatewayError requiere code en UPPER_SNAKE_CASE; recibido: ${String(code)}`);
    }
    super(String(message || code), cause !== undefined ? { cause } : undefined);
    this.name = 'GatewayError';
    this.code = code;
    this.status = Number.isInteger(status) ? status : 400;
    this.retryable = Boolean(retryable);
    this.retryAfterMs = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? Math.round(retryAfterMs) : null;
    this.detail = detail && typeof detail === 'object' ? detail : { value: detail };
  }
}

export function safeErrorMessage(error) {
  if (error instanceof Error) return error.message;
  if (error && typeof error === 'object' && typeof error.message === 'string') return error.message;
  return String(error ?? 'unknown error');
}
