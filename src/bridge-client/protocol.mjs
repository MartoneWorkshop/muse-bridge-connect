/**
 * src/bridge-client/protocol.mjs — Contrato cliente del protocolo Web↔Terminal v2 (Paso 079, T8).
 * Regla INAGATE: 0 credenciales en URLs WS (auth exclusivamente por primer mensaje JSON).
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { DEFAULT_BRIDGE_URL, normalizeBridgeUrl } from './url.mjs';

export const PROTOCOL_VERSION = 2;

export const WEB_TO_TERMINAL_EVENTS = Object.freeze(new Set([
  'task.assigned',
  'task.cancelled',
  'task.priority_changed',
  'approval.requested',
  'approval.resolved',
  'policy.updated',
  'company.updated',
  'employee.model_updated',
  'gateway.paused',
  'run.log_tail_request',
]));

export const TERMINAL_TO_WEB_EVENTS = Object.freeze(new Set([
  'gateway.presence',
  'run.heartbeat',
  'run.milestone',
  'run.subagent_status',
  'run.log_tail_chunk',
  'run.error_alert',
  'account.rotated',
  'handoff.passed',
  'workspace.changes_summary',
  'subagent.approval_forwarded',
]));

export function buildCleanWsUrl(bridgeUrl) {
  const u = new URL(normalizeBridgeUrl(bridgeUrl || DEFAULT_BRIDGE_URL));
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  const basePath = u.pathname.replace(/\/+$/, '');
  u.pathname = `${basePath}/ws`;
  u.search = '';
  u.hash = '';
  return u.toString();
}

export function assertNoTokenInWsUrl(rawUrl) {
  const parsed = new URL(String(rawUrl));
  for (const key of parsed.searchParams.keys()) {
    if (/^(token|access_token|auth|api_key|key|secret)$/i.test(key)) {
      throw new GatewayError(
        ERROR_CODES.DEVICE_URL_TOKEN_FORBIDDEN,
        `URL WebSocket rechazada: parámetro sensible '${key}' prohibido en query string.`,
        { status: 400 }
      );
    }
  }
  return parsed.toString();
}

export function buildAuthMessage({
  token,
  clientKind = 'gateway',
  deviceId = null,
  machine = null,
  providers = [],
  accountsCount = 0,
  lastEventId = null,
} = {}) {
  return {
    type: 'auth',
    protocol_version: PROTOCOL_VERSION,
    token: String(token || ''),
    client_kind: clientKind,
    ...(deviceId ? { device_id: deviceId } : {}),
    ...(machine ? { machine } : {}),
    providers: Array.isArray(providers) ? providers : [],
    accounts_count: Number(accountsCount) || 0,
    ...(lastEventId !== null && lastEventId !== undefined ? { last_event_id: Number(lastEventId) } : {}),
  };
}
