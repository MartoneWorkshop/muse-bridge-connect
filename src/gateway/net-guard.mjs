/**
 * src/gateway/net-guard.mjs — Guardia de enlace loopback estricto y validación de origin (Pasos 065, 074).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-host-webserver: isLoopbackHost, isWildcardHost, normalizeBindAddress
 *     (clasificación por valor IP parseado incluyendo formas IPv4-mapped ::ffff:127.0.0.1 y ::0.0.0.1).
 *   - @deepseek-ai/dsh-deepseek-auth: validación estricta de `origin` y rechazo de credenciales en URL.
 * Implementado bajo gobernanza INAGATE.
 */

import net from 'node:net';
import { GatewayError, ERROR_CODES } from '../errors.mjs';

function stripZoneAndBrackets(raw) {
  let s = String(raw || '').trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const pct = s.indexOf('%');
  if (pct !== -1) s = s.slice(0, pct);
  return s;
}

function parseIpv4Bytes(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const out = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    if (!/^\d{1,3}$/.test(parts[i])) return null;
    const n = Number(parts[i]);
    if (n < 0 || n > 255) return null;
    out[i] = n;
  }
  return out;
}

function parseIpv6Bytes(rawIp) {
  let ip = rawIp;
  // Convertir cola dotted-quad IPv4 en los 2 últimos hextetos (p. ej. ::ffff:127.0.0.1 o ::0.0.0.1)
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4 = parseIpv4Bytes(ip.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = halves.length === 2
    ? [...left, ...new Array(missing).fill('0'), ...right]
    : left;
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/i.test(groups[i])) return null;
    const val = parseInt(groups[i], 16);
    bytes[i * 2] = (val >> 8) & 0xff;
    bytes[i * 2 + 1] = val & 0xff;
  }
  return bytes;
}

function isIpv4Mapped(bytes16) {
  for (let i = 0; i < 10; i++) if (bytes16[i] !== 0) return false;
  return bytes16[10] === 0xff && bytes16[11] === 0xff;
}

export function isWildcardHost(host) {
  const s = stripZoneAndBrackets(host);
  if (!s || s === '*' || s === '0.0.0.0' || s === '::') return true;
  if (net.isIPv4(s)) {
    const b = parseIpv4Bytes(s);
    return Boolean(b && b[0] === 0 && b[1] === 0 && b[2] === 0 && b[3] === 0);
  }
  if (net.isIPv6(s)) {
    const b = parseIpv6Bytes(s);
    if (!b) return false;
    if (b.every((x) => x === 0)) return true;
    if (isIpv4Mapped(b) && b[12] === 0 && b[13] === 0 && b[14] === 0 && b[15] === 0) return true;
  }
  return false;
}

export function isLoopbackHost(host) {
  const s = stripZoneAndBrackets(host);
  if (s === 'localhost') return true;
  if (net.isIPv4(s)) {
    const b = parseIpv4Bytes(s);
    return Boolean(b && b[0] === 127);
  }
  if (net.isIPv6(s)) {
    const b = parseIpv6Bytes(s);
    if (!b) return false;
    // ::1 (incluye ::0.0.0.1)
    let isV6Loopback = b[15] === 1;
    for (let i = 0; i < 15; i++) if (b[i] !== 0) isV6Loopback = false;
    if (isV6Loopback) return true;
    // ::ffff:127.0.0.0/104
    if (isIpv4Mapped(b) && b[12] === 127) return true;
  }
  return false;
}

export function normalizeBindAddress(host) {
  const s = stripZoneAndBrackets(host || '127.0.0.1');
  if (s === 'localhost') return '127.0.0.1';
  if (net.isIPv4(s)) return s;
  if (net.isIPv6(s)) {
    const b = parseIpv6Bytes(s);
    if (b && isIpv4Mapped(b)) {
      return `${b[12]}.${b[13]}.${b[14]}.${b[15]}`;
    }
    let isV6Loopback = b && b[15] === 1;
    if (b) {
      for (let i = 0; i < 15; i++) if (b[i] !== 0) isV6Loopback = false;
    }
    if (isV6Loopback) return '::1';
    return s;
  }
  return s;
}

export function bindUrlHost(host) {
  const normalized = normalizeBindAddress(host);
  return normalized.includes(':') ? `[${normalized}]` : normalized;
}

/**
 * Exige enlace estrictamente loopback (127.0.0.0/8, ::1 o localhost).
 * Rechaza cualquier wildcard (0.0.0.0, ::, ::ffff:0.0.0.0) o dirección no loopback al cargar.
 */
export function assertSafeLoopbackBind(host = '127.0.0.1') {
  if (isWildcardHost(host)) {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_WILDCARD_BIND_REJECTED,
      `Bind wildcard '${host}' prohibido: el Gateway Local solo puede escuchar en loopback (127.0.0.1 / ::1).`,
      { status: 400, detail: { host } }
    );
  }
  if (!isLoopbackHost(host)) {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_NON_LOOPBACK_REJECTED,
      `Dirección no-loopback '${host}' rechazada: use 127.0.0.1, ::1 o socket UNIX.`,
      { status: 400, detail: { host } }
    );
  }
  return normalizeBindAddress(host);
}

/**
 * Valida que la URL destino no porte credenciales embebidas y coincida exactamente con el origin permitido.
 */
export function assertOriginMatches(targetUrl, allowedOrigins = []) {
  let parsed;
  try {
    parsed = new URL(String(targetUrl));
  } catch (err) {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_ORIGIN_MISMATCH,
      `URL destino inválida.`,
      { status: 400, cause: err }
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_EMBEDDED_CREDENTIALS_URL,
      'URL destino rechazada: prohibido embeber credenciales (user:pass@host).',
      { status: 400 }
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_ORIGIN_MISMATCH,
      `Protocolo no permitido: ${parsed.protocol}`,
      { status: 400 }
    );
  }
  const allowedSet = new Set(
    (Array.isArray(allowedOrigins) ? allowedOrigins : [allowedOrigins])
      .filter(Boolean)
      .map((item) => new URL(String(item)).origin)
  );
  if (allowedSet.size > 0 && !allowedSet.has(parsed.origin)) {
    throw new GatewayError(
      ERROR_CODES.GATEWAY_ORIGIN_MISMATCH,
      `Origin destino '${parsed.origin}' fuera de la lista autorizada.`,
      { status: 403, detail: { origin: parsed.origin } }
    );
  }
  return parsed;
}
