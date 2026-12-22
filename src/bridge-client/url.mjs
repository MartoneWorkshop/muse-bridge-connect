/**
 * src/bridge-client/url.mjs — Normalización y resolución de URL base para INAGATE Bridge
 * (producción raíz vs preview/staging montado en `/preview` o `/bridge`).
 */

export const DEFAULT_BRIDGE_URL = 'https://bridge.martoneworkshop.com';

const KNOWN_LEAF_PATHS = new Set([
  'api',
  'app',
  'admin',
  'tasks',
  'activity',
  'store',
  'account',
  'chat',
  'device',
  'v2',
  'office',
  'mockups',
  'mockups-v2',
  'health',
  'ws',
  'mcp',
]);

function stripKnownMountSuffix(pathname) {
  const clean = String(pathname || '').replace(/\/+$/, '');
  if (!clean || clean === '/') return '';
  const parts = clean.split('/').filter(Boolean);
  if (parts.length === 0) return '';

  const first = parts[0].toLowerCase();
  if (first === 'preview' || first === 'bridge' || first === 'staging') {
    if (parts.length === 1) return `/${parts[0]}`;
    if (KNOWN_LEAF_PATHS.has(parts[1].toLowerCase())) {
      return `/${parts[0]}`;
    }
    return clean;
  }

  if (KNOWN_LEAF_PATHS.has(first)) {
    return '';
  }
  return clean;
}

/**
 * Normaliza una URL de Bridge eliminando slashes finales, query/hash y sufijos de vista/ruta
 * (`/chat`, `/device`, `/api/...`), preservando prefijos de montaje (`/preview`, `/bridge`, `/staging`).
 */
export function normalizeBridgeUrl(rawUrl = DEFAULT_BRIDGE_URL) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return DEFAULT_BRIDGE_URL;
  const withScheme = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : (/^(localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i.test(trimmed) ? `http://${trimmed}` : `https://${trimmed}`);
  const u = new URL(withScheme);
  const basePath = stripKnownMountSuffix(u.pathname);
  return `${u.origin}${basePath}`;
}

/**
 * Devuelve la lista ordenada de URLs base candidatas para probar cuando un endpoint
 * devuelve HTTP 404 (por ejemplo, `/` en producción sin T7/T8 vs `/preview` en staging).
 */
export function buildBridgeUrlCandidates(rawUrl = DEFAULT_BRIDGE_URL) {
  const normalized = normalizeBridgeUrl(rawUrl);
  const u = new URL(normalized);
  const basePath = u.pathname.replace(/\/+$/, '');
  const out = [normalized];

  const pushUnique = (candidate) => {
    if (!out.includes(candidate)) out.push(candidate);
  };

  if (!basePath) {
    pushUnique(`${u.origin}/preview`);
    pushUnique(`${u.origin}/bridge`);
  } else if (basePath === '/staging') {
    pushUnique(`${u.origin}/preview`);
    pushUnique(`${u.origin}/bridge`);
    pushUnique(u.origin);
  } else if (basePath === '/bridge') {
    pushUnique(`${u.origin}/preview`);
    pushUnique(u.origin);
  } else if (basePath === '/preview') {
    pushUnique(u.origin);
  }

  return out;
}
