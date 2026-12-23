/**
 * src/auth/device-flow.mjs — Cliente CLI OAuth 2.0 Device Authorization Flow (RFC 8628, Paso 067).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-llm-pi-ai/src/login.ts: vocabulario neutral `{ url, code, message }` + AbortSignal.
 *   - @deepseek-ai/dsh-host-device-hub: estado pending y revocación por dispositivo.
 * Regla INAGATE: CERO tokens o device_code en query strings de URLs.
 */

import os from 'node:os';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { buildBridgeUrlCandidates, normalizeBridgeUrl } from '../bridge-client/url.mjs';

export const BRIDGE_CREDENTIAL_KEY = 'inagate/bridge-session';

function assertNoTokenInUrl(rawUrl) {
  const parsed = new URL(String(rawUrl));
  for (const key of parsed.searchParams.keys()) {
    if (/token|code|secret|key|pass/i.test(key)) {
      throw new GatewayError(
        ERROR_CODES.DEVICE_URL_TOKEN_FORBIDDEN,
        `URL de verificación inválida: parámetro sensible '${key}' prohibido en query string.`,
        { status: 400 }
      );
    }
  }
  return parsed.toString();
}

function abortableSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new GatewayError(ERROR_CODES.DEVICE_FLOW_ABORTED, 'Device Flow abortado.', { status: 499 }));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new GatewayError(ERROR_CODES.DEVICE_FLOW_ABORTED, 'Device Flow abortado.', { status: 499 }));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function startDeviceLogin({
  bridgeUrl,
  deviceLabel = os.hostname(),
  scope = 'gateway',
  fetchFn = globalThis.fetch,
  signal = undefined,
} = {}) {
  const candidates = buildBridgeUrlCandidates(bridgeUrl);
  const triedEndpoints = [];
  let lastError = null;

  for (let i = 0; i < candidates.length; i++) {
    const base = candidates[i];
    const endpoint = `${base}/api/auth/device/start`;
    triedEndpoints.push(endpoint);
    const res = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'inagate-bridge-connect',
        device_label: deviceLabel,
        hostname: os.hostname(),
        platform: `${process.platform}-${process.arch}`,
        scope,
      }),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok) {
      const safeVerificationUri = assertNoTokenInUrl(data.verification_uri);
      return {
        device_code: data.device_code,
        user_code: data.user_code,
        verification_uri: safeVerificationUri,
        expires_in: Number(data.expires_in) || 600,
        interval: Math.max(1, Number(data.interval) || 2),
        bridge_url: base,
      };
    }
    lastError = {
      status: res.status || 500,
      error: data.error || null,
    };
    if (res.status === 404 && i < candidates.length - 1) {
      continue;
    }
    break;
  }

  const msg = lastError?.status === 404
    ? `Error iniciando Device Flow (HTTP 404) en ${triedEndpoints.join(' ni ')}. Verificá --bridge-url (para staging/preview usá /preview).`
    : (lastError?.error || `Error iniciando Device Flow (HTTP ${lastError?.status || 500}).`);
  throw new GatewayError(
    ERROR_CODES.DEVICE_FLOW_FAILED,
    msg,
    { status: lastError?.status || 500, detail: { tried: triedEndpoints } }
  );
}

export async function pollDeviceLoginOnce({
  bridgeUrl,
  deviceCode,
  fetchFn = globalThis.fetch,
  signal = undefined,
} = {}) {
  const base = normalizeBridgeUrl(bridgeUrl);
  const res = await fetchFn(`${base}/api/auth/device/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_code: deviceCode }),
    signal,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 200 && data.ok && data.access_token) {
    return { status: 'approved', data };
  }
  if (data.status === 'pending' || data.error === 'authorization_pending' || res.status === 202) {
    return { status: 'pending', interval: Number(data.interval) || null };
  }
  if (data.status === 'expired' || data.error === 'expired_token' || res.status === 410) {
    throw new GatewayError(ERROR_CODES.DEVICE_FLOW_EXPIRED, 'El código de emparejamiento expiró.', { status: 410 });
  }
  if (data.status === 'denied' || data.error === 'access_denied' || res.status === 403) {
    throw new GatewayError(ERROR_CODES.DEVICE_FLOW_DENIED, 'Emparejamiento denegado por el usuario.', { status: 403 });
  }
  throw new GatewayError(
    ERROR_CODES.DEVICE_FLOW_FAILED,
    data.error || `Error en polling de Device Flow (HTTP ${res.status}).`,
    { status: res.status || 500 }
  );
}

/**
 * Ejecuta el flujo completo Device Flow: solicita código corto, notifica `{ url, code, message }`,
 * hace polling hasta aprobación y persiste los tokens en CredentialStore (0600).
 */
export async function runDeviceLoginFlow({
  bridgeUrl,
  credentialStore,
  deviceLabel = os.hostname(),
  onPrompt = null,
  pollIntervalMs = null,
  maxWaitMs = 10 * 60_000,
  fetchFn = globalThis.fetch,
  signal = undefined,
} = {}) {
  const started = await startDeviceLogin({ bridgeUrl, deviceLabel, fetchFn, signal });
  if (typeof onPrompt === 'function') {
    onPrompt({
      message: 'Abrí la URL (o el área web Aprobaciones → Vincular Terminal) e ingresá este código para aprobar en 1 clic:',
      url: started.verification_uri,
      code: started.user_code,
      expires_in: started.expires_in,
    });
  }

  const resolvedBridgeUrl = started.bridge_url || normalizeBridgeUrl(bridgeUrl);
  const deadline = Date.now() + Math.min(maxWaitMs, started.expires_in * 1000);
  const stepMs = Number(pollIntervalMs) > 0 ? Number(pollIntervalMs) : started.interval * 1000;

  while (Date.now() < deadline) {
    const poll = await pollDeviceLoginOnce({
      bridgeUrl: resolvedBridgeUrl,
      deviceCode: started.device_code,
      fetchFn,
      signal,
    });
    if (poll.status === 'approved') {
      const payload = poll.data;
      const saved = credentialStore
        ? credentialStore.set(BRIDGE_CREDENTIAL_KEY, {
          kind: 'bridge-device-session',
          provider: 'inagate-bridge',
          bridge_url: resolvedBridgeUrl,
          device_id: payload.device_id,
          device_label: payload.device_label || deviceLabel,
          owner_id: payload.agent?.id || null,
          access_token: payload.access_token,
          refresh_token: payload.refresh_token,
          expires_at: new Date(Date.now() + (Number(payload.expires_in) || 3600) * 1000).toISOString(),
        })
        : null;
      return {
        ok: true,
        bridge_url: resolvedBridgeUrl,
        device_id: payload.device_id,
        agent: payload.agent,
        credential: saved,
      };
    }
    await abortableSleep(stepMs, signal);
  }

  throw new GatewayError(ERROR_CODES.DEVICE_FLOW_EXPIRED, 'Tiempo máximo de espera del Device Flow agotado.', { status: 410 });
}

export function isStoredDeviceSessionExpired(session, nowMs = Date.now(), skewMs = 30_000) {
  if (!session || !session.expires_at) return false;
  const exp = Date.parse(session.expires_at);
  if (!Number.isFinite(exp)) return false;
  return exp <= nowMs + skewMs;
}

/**
 * Intenta renovar silenciosamente una sesión Device Flow expirada usando su refresh_token.
 * Si el refresh_token expiró o fue revocado (401/403), elimina automáticamente la credencial
 * local vencida para que el CLI pida login limpio sin spam ni opciones obsoletas.
 */
export async function refreshDeviceSession({
  bridgeUrl,
  refreshToken,
  credentialStore = null,
  currentSession = null,
  fetchFn = globalThis.fetch,
} = {}) {
  if (!bridgeUrl || !refreshToken) {
    if (credentialStore) {
      try { credentialStore.delete(BRIDGE_CREDENTIAL_KEY); } catch { /* ignore */ }
    }
    return { ok: false, expired: true };
  }
  const base = normalizeBridgeUrl(bridgeUrl);
  try {
    const res = await fetchFn(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ refresh_token: refreshToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data.ok && data.access_token) {
      const updated = {
        ...(currentSession && typeof currentSession === 'object' ? currentSession : {}),
        kind: 'bridge-device-session',
        provider: 'inagate-bridge',
        bridge_url: base,
        access_token: data.access_token,
        refresh_token: data.refresh_token || refreshToken,
        expires_at: new Date(Date.now() + (Number(data.expires_in) || 3600) * 1000).toISOString(),
      };
      if (credentialStore) {
        credentialStore.set(BRIDGE_CREDENTIAL_KEY, updated);
      }
      return { ok: true, session: updated };
    }
    if (res.status === 401 || res.status === 403) {
      if (credentialStore) {
        try { credentialStore.delete(BRIDGE_CREDENTIAL_KEY); } catch { /* ignore */ }
      }
      return { ok: false, expired: true, error: data.error || `HTTP ${res.status}` };
    }
    return { ok: false, expired: false, error: data.error || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, expired: false, error: err?.message || String(err) };
  }
}

export async function revokePairedDevice({
  bridgeUrl,
  accessToken,
  deviceId,
  credentialStore = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const base = normalizeBridgeUrl(bridgeUrl);
  const res = await fetchFn(`${base}/api/auth/device/revoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ device_id: deviceId }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) {
    throw new GatewayError(
      ERROR_CODES.DEVICE_FLOW_FAILED,
      data.error || `Error revocando dispositivo (HTTP ${res.status}).`,
      { status: res.status || 500 }
    );
  }
  if (credentialStore) {
    credentialStore.delete(BRIDGE_CREDENTIAL_KEY);
  }
  return data.device;
}
