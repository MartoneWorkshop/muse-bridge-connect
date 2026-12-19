/**
 * src/cli/doctor.mjs — Diagnóstico `inagate doctor` + `--json` acotado (Paso 076).
 *
 * Patrón adaptado de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-headless: contrato estricto stdout (JSON/NDJSON acotado 8 KiB/campo,
 *     32 KiB/evento) vs stderr (diagnósticos humanos prefijados `inagate:`) y exit codes 0/1.
 * Implementado bajo gobernanza INAGATE.
 */

import { CredentialStore } from '../credentials/store.mjs';
import { BRIDGE_CREDENTIAL_KEY } from '../auth/device-flow.mjs';
import { DEFAULT_BRIDGE_URL, normalizeBridgeUrl } from '../bridge-client/url.mjs';
import { assertSafeLoopbackBind, isWildcardHost } from '../gateway/net-guard.mjs';
import { getGatewayStatus } from '../gateway/lifecycle.mjs';
import { AdapterRegistry } from '../adapters/registry.mjs';
import { AntigravityAdapter } from '../adapters/antigravity.mjs';
import { AnthropicAdapter } from '../adapters/anthropic.mjs';
import { OpenAIAdapter } from '../adapters/openai.mjs';
import { GeminiApiAdapter } from '../adapters/gemini-api.mjs';
import { GenericOpenAICompatAdapter } from '../adapters/openai-compat.mjs';

export const MAX_STRING_BYTES = 8 * 1024;
export const MAX_EVENT_BYTES = 32 * 1024;

export function boundString(str, maxBytes = MAX_STRING_BYTES) {
  const s = String(str ?? '');
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let cut = s.slice(0, Math.floor(maxBytes / 2));
  while (Buffer.byteLength(cut, 'utf8') > maxBytes - 16) {
    cut = cut.slice(0, Math.floor(cut.length * 0.9));
  }
  return `${cut}…[truncated]`;
}

export function serializeBoundedEvent(eventObj) {
  const safe = {};
  for (const [k, v] of Object.entries(eventObj || {})) {
    safe[k] = typeof v === 'string' ? boundString(v) : v;
  }
  let raw = JSON.stringify(safe);
  if (Buffer.byteLength(raw, 'utf8') > MAX_EVENT_BYTES) {
    raw = JSON.stringify({
      type: safe.type || 'event',
      truncated: true,
      summary: boundString(raw, MAX_EVENT_BYTES - 128),
    });
  }
  return raw;
}

export function createDefaultRegistry({ credentialStore, fetchFn = globalThis.fetch } = {}) {
  const reg = new AdapterRegistry();
  reg.register(new AntigravityAdapter());
  reg.register(new AnthropicAdapter({ credentialStore, fetchFn }));
  reg.register(new OpenAIAdapter({ credentialStore, fetchFn }));
  reg.register(new GeminiApiAdapter({ credentialStore, fetchFn }));
  reg.register(new GenericOpenAICompatAdapter({ credentialStore, fetchFn }));
  return reg;
}

export async function runDoctor({
  credentialStore = new CredentialStore(),
  stateFile = undefined,
  bridgeUrl = undefined,
  skipNetwork = false,
  fetchFn = globalThis.fetch,
  accountPool = null,
} = {}) {
  const checks = [];
  const addCheck = (id, status, detail, critical = false) => {
    checks.push({ id, status, critical, detail });
  };

  // 1. Node >= 18
  const major = Number(process.versions.node.split('.')[0]);
  addCheck('node_version', major >= 18 ? 'pass' : 'fail', `Node ${process.version} (requerido >=18)`, true);

  // 2. Permisos 0600 del almacén de credenciales (fail-closed)
  try {
    const perms = credentialStore.verifyPermissions();
    addCheck('credentials_permissions', 'pass', perms.fileExists ? `0600 OK (${perms.filename})` : `Sin archivo aún (${perms.filename})`, true);
  } catch (err) {
    addCheck('credentials_permissions', 'fail', err.message, true);
  }

  // 3. Guardia loopback
  try {
    const safeHost = assertSafeLoopbackBind('127.0.0.1');
    const wildcardBlocked = isWildcardHost('0.0.0.0') && isWildcardHost('::');
    addCheck('loopback_guard', wildcardBlocked ? 'pass' : 'fail', `Loopback ${safeHost} activo; wildcards bloqueados`, true);
  } catch (err) {
    addCheck('loopback_guard', 'fail', err.message, true);
  }

  // 4. Sesión Device Flow emparejada (enmascarada)
  try {
    const desc = credentialStore.describe(BRIDGE_CREDENTIAL_KEY);
    if (desc) {
      addCheck('device_session', 'pass', `Emparejado (${desc.label}, fp=${desc.fingerprint})`, false);
    } else {
      addCheck('device_session', 'warn', 'Sin sesión emparejada (ejecutá `inagate login`)', false);
    }
  } catch (err) {
    addCheck('device_session', 'fail', err.message, true);
  }

  // 5. Estado del Gateway Local
  try {
    const gwStatus = await getGatewayStatus({ stateFile, fetchFn });
    addCheck(
      'gateway_lifecycle',
      'pass',
      gwStatus.running ? `Activo en ${gwStatus.state?.origin || 'local'} (pid ${gwStatus.state?.pid})` : 'Detenido (bajo demanda, 0 procesos huérfanos)',
      false
    );
  } catch (err) {
    addCheck('gateway_lifecycle', 'warn', err.message, false);
  }

  // 6. Proveedores / CLIs locales
  const registry = createDefaultRegistry({ credentialStore, fetchFn });
  const detected = await registry.detectAll();
  const availableProviders = detected.filter((d) => d.available).map((d) => `${d.provider}[${(d.modes || []).join('+')}]`);
  addCheck(
    'providers_detected',
    availableProviders.length > 0 ? 'pass' : 'warn',
    availableProviders.length > 0 ? `Disponibles: ${availableProviders.join(', ')}` : 'Ningún CLI/API configurado aún',
    false
  );

  // 7. Conectividad opcional al Bridge
  let storedBridgeUrl = null;
  try {
    storedBridgeUrl = credentialStore.resolve(BRIDGE_CREDENTIAL_KEY)?.bridge_url || null;
  } catch {
    storedBridgeUrl = null;
  }
  const effectiveBridgeUrl = normalizeBridgeUrl(bridgeUrl || process.env.BRIDGE_URL || storedBridgeUrl || DEFAULT_BRIDGE_URL);
  if (!skipNetwork && effectiveBridgeUrl) {
    const url = `${effectiveBridgeUrl}/health`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const res = await fetchFn(url, { signal: controller.signal });
      addCheck('bridge_connectivity', res.ok ? 'pass' : 'warn', `${url} → HTTP ${res.status}`, false);
    } catch (err) {
      addCheck('bridge_connectivity', 'warn', `${url} inaccesible: ${err.message}`, false);
    } finally {
      clearTimeout(timer);
    }
  } else {
    addCheck('bridge_connectivity', 'skip', 'Omitido (--skip-network)', false);
  }

  // 8. Pool de cuentas
  if (accountPool) {
    const snap = accountPool.getSnapshot();
    const healthy = snap.filter((a) => a.health_status === 'healthy').length;
    addCheck('account_pool', healthy > 0 || snap.length === 0 ? 'pass' : 'warn', `${healthy}/${snap.length} cuentas saludables`, false);
  }

  const criticalFailures = checks.filter((c) => c.critical && c.status === 'fail');
  const ok = criticalFailures.length === 0;

  return {
    ok,
    timestamp: new Date().toISOString(),
    checks,
    providers: detected,
    exitCode: ok ? 0 : 1,
  };
}

export function formatDoctorPlain(report) {
  const lines = [`INAGATE Doctor — ${report.ok ? 'OK' : 'FAIL'} (${report.timestamp})`];
  for (const c of report.checks) {
    const badge = c.status === 'pass' ? '[PASS]' : (c.status === 'fail' ? '[FAIL]' : (c.status === 'warn' ? '[WARN]' : '[SKIP]'));
    lines.push(`  ${badge} ${c.id}: ${c.detail}`);
  }
  return lines.join('\n');
}
