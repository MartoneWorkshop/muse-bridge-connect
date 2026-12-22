/**
 * src/gateway/agy-profiles.mjs — Descubrimiento, conexión y lectura local de cuota `agy usage` para `/cuentas` (T9.1).
 *
 * Reglas de privacidad y seguridad (H-07 / R-COMPACTO):
 *   - Los porcentajes y fechas de renovación son EXCLUSIVOS de la vista local del humano dueño (`/cuentas`).
 *   - JAMÁS se inyectan en `AccountPool.getSnapshot()`, prompts de agentes, WS compartido ni artefactos de eval.
 *   - Ejecuta `agy usage` sin shell (`execFile` / `runManagedSubprocess`) bajo `scrubbedParentEnv` con `HOME=<profileHome>`.
 *   - Deduplica symlinks mediante `fs.realpathSync` para evitar cuentas duplicadas (ej. `agy_salem -> salem_worker`).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { scrubbedParentEnv } from './credential-proxy.mjs';
import { resolveExecutableOnPath, runManagedSubprocess } from '../adapters/base.mjs';

const DEFAULT_QUOTA_CACHE_TTL_MS = 30_000;

function expandHome(inputPath, homeDir = os.homedir()) {
  const s = String(inputPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/')) return path.join(homeDir, s.slice(2));
  return path.resolve(s);
}

function sanitizeIdPart(raw) {
  return String(raw || 'perfil')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40) || 'perfil';
}

function shortGroupName(group) {
  const g = String(group || '').toLowerCase();
  if (g.includes('gemini')) return 'Gem';
  if (g.includes('claude') || g.includes('gpt')) return 'Cl/GPT';
  return String(group || 'Modelos').slice(0, 10);
}

function shortWindowName(win) {
  const w = String(win || '').toLowerCase();
  if (w.includes('week')) return '7d';
  if (w.includes('five hour') || w.includes('5h') || w.includes('5 hour')) return '5h';
  if (w.includes('day') || w.includes('24h')) return '24h';
  return String(win || 'win').slice(0, 8);
}

/**
 * Parsea la salida TSV oficial de `agy usage`:
 *   Gemini Models\tWeekly Limit Remaining\t32%\t2026-12-22T04:19:10Z
 *   Gemini Models\tFive Hour Limit Remaining\t90%\t2026-12-19T18:20:14Z
 *   Claude and GPT models\tWeekly Limit Remaining\t100%\t
 *   Claude and GPT models\tFive Hour Limit Remaining\t100%\t
 */
export function parseAgyUsageOutput(rawStdout, { nowMs = Date.now() } = {}) {
  const lines = String(rawStdout || '').split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  const buckets = [];

  for (const line of lines) {
    let cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) {
      // Fallback tolerante si alguna versión separa por 2+ espacios
      cols = line.split(/\s{2,}/).map((c) => c.trim());
    }
    if (cols.length < 3) continue;
    const pctMatch = cols[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;

    const group = cols[0];
    const windowName = cols[1];
    const remainingPct = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
    const resetRaw = (cols[3] || '').trim();
    const resetsAt = resetRaw && Number.isFinite(Date.parse(resetRaw)) ? new Date(Date.parse(resetRaw)).toISOString() : null;

    buckets.push({
      group,
      window: windowName,
      short_group: shortGroupName(group),
      short_window: shortWindowName(windowName),
      remaining_pct: remainingPct,
      resets_at: resetsAt,
    });
  }

  const findBucket = (grp, win) => buckets.find((b) => b.short_group === grp && b.short_window === win) || null;
  const gem7d = findBucket('Gem', '7d');
  const gem5h = findBucket('Gem', '5h');
  const cg7d = findBucket('Cl/GPT', '7d');
  const cg5h = findBucket('Cl/GPT', '5h');

  const resetTimes = buckets
    .map((b) => (b.resets_at ? Date.parse(b.resets_at) : null))
    .filter((t) => Number.isFinite(t))
    .sort((a, b) => a - b);

  const exhaustedBuckets = buckets.filter((b) => b.remaining_pct <= 0);

  return {
    ok: buckets.length > 0,
    buckets,
    gemini_weekly_pct: gem7d ? gem7d.remaining_pct : null,
    gemini_weekly_reset: gem7d ? gem7d.resets_at : null,
    gemini_5h_pct: gem5h ? gem5h.remaining_pct : null,
    gemini_5h_reset: gem5h ? gem5h.resets_at : null,
    claude_gpt_weekly_pct: cg7d ? cg7d.remaining_pct : null,
    claude_gpt_weekly_reset: cg7d ? cg7d.resets_at : null,
    claude_gpt_5h_pct: cg5h ? cg5h.remaining_pct : null,
    claude_gpt_5h_reset: cg5h ? cg5h.resets_at : null,
    exhausted: exhaustedBuckets.length > 0,
    exhausted_groups: exhaustedBuckets.map((b) => `${b.short_group} ${b.short_window}`),
    earliest_reset: resetTimes.length > 0 ? new Date(resetTimes[0]).toISOString() : null,
    probed_at: new Date(nowMs).toISOString(),
  };
}

/**
 * Consulta cuota real de un perfil `agy` ejecutando `agy usage` con `HOME=<profileHome>` y entorno saneado.
 */
export async function probeAgyProfileQuota({
  profileHome,
  bin = process.env.AGY_BIN || 'agy',
  timeoutMs = 15_000,
  runCmdFn = null,
  nowFn = () => Date.now(),
} = {}) {
  const resolvedHome = expandHome(profileHome);
  if (!resolvedHome || !fs.existsSync(resolvedHome)) {
    return {
      ok: false,
      profile_home: resolvedHome || null,
      buckets: [],
      error: `Directorio de perfil inexistente: ${profileHome}`,
      probed_at: new Date(nowFn()).toISOString(),
    };
  }

  try {
    let outcome;
    if (typeof runCmdFn === 'function') {
      outcome = await runCmdFn({ bin, args: ['usage'], profileHome: resolvedHome, timeoutMs });
    } else {
      const binPath = resolveExecutableOnPath(bin) || bin;
      const env = scrubbedParentEnv(process.env, { HOME: resolvedHome });
      outcome = await runManagedSubprocess({
        bin: binPath,
        args: ['usage'],
        cwd: resolvedHome,
        env,
        timeoutMs,
      });
    }

    if (!outcome || Number(outcome.exitCode) !== 0) {
      const detail = String(outcome?.stderr || outcome?.stdout || `agy usage exit ${outcome?.exitCode}`).trim().slice(0, 200);
      return {
        ok: false,
        profile_home: resolvedHome,
        buckets: [],
        auth_required: /login|auth|sign in|signed in|not signed|unauthenticated|credential/i.test(detail),
        error: detail || 'No se pudo consultar cuota agy',
        probed_at: new Date(nowFn()).toISOString(),
      };
    }

    const parsed = parseAgyUsageOutput(outcome.stdout, { nowMs: nowFn() });
    return {
      ...parsed,
      profile_home: resolvedHome,
      error: parsed.ok ? null : 'Salida de `agy usage` sin métricas reconocibles',
    };
  } catch (err) {
    return {
      ok: false,
      profile_home: resolvedHome,
      buckets: [],
      error: String(err?.message || err).slice(0, 200),
      probed_at: new Date(nowFn()).toISOString(),
    };
  }
}

function hasAgyProfileState(dirPath) {
  try {
    if (!fs.statSync(dirPath).isDirectory()) return false;
    return (
      fs.existsSync(path.join(dirPath, '.gemini')) ||
      fs.existsSync(path.join(dirPath, '.config', 'agy'))
    );
  } catch {
    return false;
  }
}

/**
 * Descubre perfiles `agy` locales en `$HOME` y `~/.gemini-profiles/*` sin duplicar symlinks.
 */
export function discoverLocalAgyProfiles({ homeDir = os.homedir(), extraDirs = [] } = {}) {
  const candidates = [];
  const seenRealPaths = new Set();

  const tryAdd = (dirPath, suggestedLabel, isDefaultHome = false) => {
    const resolved = expandHome(dirPath, homeDir);
    if (!resolved || !hasAgyProfileState(resolved)) return;
    let realPath;
    try {
      realPath = fs.realpathSync(resolved);
    } catch {
      return;
    }
    if (seenRealPaths.has(realPath)) return;
    seenRealPaths.add(realPath);

    const baseLabel = suggestedLabel || (isDefaultHome ? path.basename(resolved) || 'default' : path.basename(realPath));
    const id = `agy_${sanitizeIdPart(baseLabel)}`;
    candidates.push({
      id,
      label: baseLabel,
      profileHome: realPath,
      requestedPath: resolved,
      isDefaultHome,
      provider: 'antigravity',
    });
  };

  // 1. Perfiles dedicados en ~/.gemini-profiles/* (preferidos por nombre explícito)
  const profilesRoot = path.join(homeDir, '.gemini-profiles');
  if (fs.existsSync(profilesRoot)) {
    try {
      const entries = fs.readdirSync(profilesRoot, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      // Priorizar directorios reales antes que symlinks para conservar nombre canónico
      const dirsFirst = [
        ...entries.filter((e) => e.isDirectory()),
        ...entries.filter((e) => e.isSymbolicLink()),
      ];
      for (const entry of dirsFirst) {
        tryAdd(path.join(profilesRoot, entry.name), entry.name, false);
      }
    } catch {
      // Sin permiso o no es directorio
    }
  }

  // 2. HOME principal del usuario (si tiene .gemini)
  tryAdd(homeDir, path.basename(homeDir) === 'salem' ? 'principal' : path.basename(homeDir), true);

  // 3. Rutas extra provistas explícitamente
  for (const extra of extraDirs) {
    tryAdd(extra, path.basename(expandHome(extra, homeDir)), false);
  }

  return candidates;
}

/**
 * Resuelve un especificador humano (`salem_worker`, `default`, `~/...`, `/ruta/...`) a un directorio `profileHome` válido.
 */
export function resolveProfileHomeSpecifier(specifier, { homeDir = os.homedir() } = {}) {
  const raw = String(specifier || '').trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === 'default' || lower === 'home' || lower === 'principal' || raw === '~') {
    return homeDir;
  }
  if (raw.startsWith('/') || raw.startsWith('~/') || raw.startsWith('./') || raw.startsWith('../')) {
    return expandHome(raw, homeDir);
  }
  const underProfiles = path.join(homeDir, '.gemini-profiles', raw);
  if (fs.existsSync(underProfiles)) {
    try {
      return fs.realpathSync(underProfiles);
    } catch {
      return underProfiles;
    }
  }
  // Buscar coincidencia parcial en perfiles descubiertos
  const discovered = discoverLocalAgyProfiles({ homeDir });
  const match = discovered.find(
    (p) => p.label.toLowerCase() === lower || p.id.toLowerCase() === lower || p.label.toLowerCase().includes(lower)
  );
  if (match) return match.profileHome;
  return expandHome(raw, homeDir);
}

/**
 * Conecta un perfil `agy` al `AccountPool` existente (persistencia `0600`, verificación de cuota y sync metadata Bridge).
 */
export async function connectAgyProfileToPool({
  accountPool,
  profileHome,
  label = null,
  ownerId = 'local',
  priority = null,
  billingMode = 'subscription',
  makeActive = false,
  verifyQuota = true,
  bin = process.env.AGY_BIN || 'agy',
  runCmdFn = null,
  apiClient = null,
  homeDir = os.homedir(),
} = {}) {
  if (!accountPool) {
    throw new GatewayError(ERROR_CODES.GATEWAY_NOT_RUNNING, 'AccountPool no disponible.', { status: 503 });
  }
  const resolved = resolveProfileHomeSpecifier(profileHome, { homeDir });
  if (!resolved || !fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    throw new GatewayError(
      ERROR_CODES.AGY_PROFILE_INVALID,
      `Perfil agy inválido o inexistente: '${profileHome}'. Indicá un nombre de ~/.gemini-profiles/ o una ruta de carpeta.`,
      { status: 400 }
    );
  }
  let realHome = resolved;
  try {
    realHome = fs.realpathSync(resolved);
  } catch {
    realHome = resolved;
  }

  const finalLabel = String(label || (realHome === homeDir ? 'principal' : path.basename(realHome))).trim();
  const id = `agy_${sanitizeIdPart(finalLabel)}`;
  const existingCount = accountPool.listAccountsRaw({ ownerId, provider: 'antigravity' }).length;
  const finalPriority = Number.isFinite(Number(priority)) ? Number(priority) : (existingCount + 1) * 10;

  let quota = null;
  if (verifyQuota) {
    quota = await probeAgyProfileQuota({ profileHome: realHome, bin, runCmdFn });
  }

  const healthStatus = quota && quota.auth_required
    ? 'auth_error'
    : (quota && quota.ok && quota.exhausted ? 'quota_exhausted' : 'healthy');

  const account = accountPool.addAccount({
    id,
    provider: 'antigravity',
    ownerId,
    label: finalLabel,
    profileHome: realHome,
    priority: finalPriority,
    billingMode,
    mode: 'cli',
    healthStatus,
  }, { persist: true, makeActive: Boolean(makeActive || existingCount === 0) });

  // Sync metadata-only opcional al Bridge (0 secretos, 0 porcentajes)
  let bridgeSynced = false;
  if (apiClient?.registerProviderAccount) {
    try {
      await apiClient.registerProviderAccount({
        provider: 'antigravity',
        accountLabel: finalLabel,
        sessionRef: `local-profile:${sanitizeIdPart(finalLabel)}`,
      });
      bridgeSynced = true;
    } catch {
      bridgeSynced = false;
    }
  }

  return {
    ok: true,
    account: {
      id: account.id,
      label: account.label,
      provider: account.provider,
      owner_id: account.ownerId,
      priority: account.priority,
      billing_mode: account.billingMode,
      is_active: accountPool.isAccountActive(account.id),
      health_status: account.healthStatus,
      profile_home: account.profileHome,
    },
    quota,
    bridge_synced: bridgeSynced,
  };
}

/**
 * Huella de identidad de una cuenta a partir de su cuota (buckets + fechas de renovación).
 * Dos perfiles apuntando a la misma cuenta (p. ej. `$HOME` y `~/.gemini-profiles/<x>`) devuelven huella idéntica.
 */
export function quotaFingerprint(quota) {
  if (!quota || !quota.ok || !Array.isArray(quota.buckets) || quota.buckets.length === 0) return null;
  return quota.buckets
    .map((b) => `${b.short_group}|${b.short_window}|${b.remaining_pct}|${b.resets_at || ''}`)
    .sort()
    .join(';');
}

/**
 * Conecta en bloque los perfiles `agy` locales: sondea en paralelo, OMITE perfiles sin sesión válida
 * y perfiles duplicados (misma huella de cuota). Devuelve conectados + omitidos con motivo.
 */
export async function autoConnectAgyProfiles({
  accountPool,
  ownerId = 'local',
  billingMode = 'subscription',
  bin = process.env.AGY_BIN || 'agy',
  runCmdFn = null,
  apiClient = null,
  homeDir = os.homedir(),
  timeoutMs = 15_000,
} = {}) {
  const discovered = discoverLocalAgyProfiles({ homeDir });
  const probes = await Promise.all(
    discovered.map(async (prof) => ({
      prof,
      quota: await probeAgyProfileQuota({ profileHome: prof.profileHome, bin, runCmdFn, timeoutMs }),
    }))
  );

  const connected = [];
  const skipped = [];
  const seen = new Map();
  for (const { prof, quota } of probes) {
    const already = accountPool.listAccountsRaw({ ownerId, provider: 'antigravity' })
      .find((a) => a.profileHome && (() => { try { return fs.realpathSync(a.profileHome) === prof.profileHome; } catch { return false; } })());
    if (already) {
      skipped.push({ label: prof.label, reason: 'ya conectada' });
      continue;
    }
    if (!quota.ok) {
      skipped.push({ label: prof.label, reason: quota.auth_required ? 'sin sesión (agy login)' : 'sin cuota legible' });
      continue;
    }
    const fp = quotaFingerprint(quota);
    if (fp && seen.has(fp)) {
      skipped.push({ label: prof.label, reason: `misma cuenta que ${seen.get(fp)}` });
      continue;
    }
    if (fp) seen.set(fp, prof.label);
    const res = await connectAgyProfileToPool({
      accountPool,
      profileHome: prof.profileHome,
      label: prof.label,
      ownerId,
      billingMode,
      verifyQuota: false,
      apiClient,
      homeDir,
    });
    res.quota = quota;
    const exhausted = quota.exhausted;
    if (exhausted) {
      accountPool.markCooldown(res.account.id, {
        code: ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED,
        retryAfterMs: Math.max(60_000, (quota.earliest_reset ? Date.parse(quota.earliest_reset) : Date.now() + 15 * 60_000) - Date.now()),
        errorMessage: `cuota agotada al conectar (${quota.exhausted_groups.join(', ')})`,
      });
      res.account.health_status = 'quota_exhausted';
    }
    connected.push(res);
  }
  return { connected, skipped };
}

/**
 * Reporte de cuotas EXCLUSIVO para el dueño local (`/cuentas`): combina AccountPool + sonda real `agy usage`.
 */
export async function buildOwnerQuotaReport({
  accountPool,
  ownerId = null,
  provider = null,
  bin = process.env.AGY_BIN || 'agy',
  runCmdFn = null,
  forceRefresh = false,
  cache = null,
  cacheTtlMs = DEFAULT_QUOTA_CACHE_TTL_MS,
  nowFn = () => Date.now(),
  homeDir = os.homedir(),
} = {}) {
  const accounts = accountPool ? accountPool.listAccountsRaw({ ownerId, provider }) : [];
  const now = nowFn();

  const quotas = await Promise.all(accounts.map(async (acc) => {
    if (acc.provider !== 'antigravity' || !acc.profileHome) return null;
    const cached = cache && !forceRefresh ? cache.get(acc.profileHome) : null;
    if (cached && (now - cached.ts) < cacheTtlMs) return cached.value;
    const value = await probeAgyProfileQuota({ profileHome: acc.profileHome, bin, runCmdFn, nowFn });
    if (cache) cache.set(acc.profileHome, { ts: now, value });
    return value;
  }));

  const entries = accounts.map((acc, i) => {
    const quota = quotas[i];
    const inCooldown = Boolean(acc.cooldownUntil && now < acc.cooldownUntil);
    return {
      id: acc.id,
      label: acc.label,
      provider: acc.provider,
      owner_id: acc.ownerId,
      priority: acc.priority,
      billing_mode: acc.billingMode,
      is_active: accountPool.isAccountActive(acc.id),
      health_status: inCooldown ? acc.healthStatus : (acc.healthStatus === 'auth_error' ? 'auth_error' : 'healthy'),
      cooldown_remaining_ms: inCooldown ? Math.max(0, acc.cooldownUntil - now) : 0,
      cooldown_until: inCooldown ? new Date(acc.cooldownUntil).toISOString() : null,
      profile_home: acc.profileHome || null,
      request_count: acc.requestCount,
      failover_count: acc.failoverCount,
      api_cost_usd: acc.apiCostUsd,
      equiv_cost_usd: acc.equivCostUsd,
      quota,
    };
  });

  const connectedRealPaths = new Set(
    accounts
      .map((a) => {
        if (!a.profileHome) return null;
        try { return fs.realpathSync(a.profileHome); } catch { return a.profileHome; }
      })
      .filter(Boolean)
  );
  const discovered = discoverLocalAgyProfiles({ homeDir }).map((p) => ({
    ...p,
    connected: connectedRealPaths.has(p.profileHome),
  }));

  return {
    ok: true,
    failover_policy: accountPool ? accountPool.getFailoverPolicy() : 'auto',
    accounts: entries,
    discovered_profiles: discovered,
    probed_at: new Date(now).toISOString(),
  };
}

/**
 * Formatea una fecha ISO de renovación de forma ultracompacta (`22/12 01:19 · en 2d 14h` o `hoy 15:20 · en 4h`).
 */
export function formatResetCompact(isoString, nowMs = Date.now()) {
  if (!isoString) return 'sin fecha';
  const ts = Date.parse(isoString);
  if (!Number.isFinite(ts)) return 'sin fecha';
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  const nowDate = new Date(nowMs);
  const sameDay =
    d.getFullYear() === nowDate.getFullYear() &&
    d.getMonth() === nowDate.getMonth() &&
    d.getDate() === nowDate.getDate();
  const datePart = sameDay
    ? `${pad(d.getHours())}:${pad(d.getMinutes())}`
    : `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;

  const diffMin = Math.max(0, Math.round((ts - nowMs) / 60_000));
  let rel;
  if (diffMin < 60) rel = `${diffMin}m`;
  else if (diffMin < 24 * 60) {
    const h = Math.floor(diffMin / 60);
    const m = diffMin % 60;
    rel = m > 0 ? `${h}h${m}m` : `${h}h`;
  } else {
    const days = Math.floor(diffMin / (24 * 60));
    const h = Math.floor((diffMin % (24 * 60)) / 60);
    rel = h > 0 ? `${days}d${h}h` : `${days}d`;
  }
  return `${datePart} (${rel})`;
}

/**
 * Render `R-COMPACTO` de `/cuentas`: 1 línea cabecera + 1 línea densa por cuenta (0 bordes/cajas).
 */
export function formatAccountsCompactReport(report, { nowMs = Date.now() } = {}) {
  const accounts = report?.accounts || [];
  const policy = report?.failover_policy || 'auto';
  const policyText = policy === 'ask' ? 'pedir OK (avisa y confirma)' : 'auto (silencioso)';
  const header = `Cuentas (${accounts.length}) · switch cuota agotada: ${policyText} · /cuentas modo auto|pedir · /cuentas conectar [perfil|auto]`;

  if (accounts.length === 0) {
    const disc = report?.discovered_profiles || [];
    if (disc.length === 0) {
      return `${header}\nSin cuentas conectadas en el pool. Ejecutá /cuentas conectar <ruta_perfil> [etiqueta].`;
    }
    const found = disc.map((p) => `  ○ ${p.label} (${p.profileHome})`).join('\n');
    return `${header}\nSin cuentas conectadas. Perfiles agy detectados localmente:\n${found}\nUsá /cuentas conectar auto (o /cuentas conectar <nombre>) para sumarlos al pool.`;
  }

  const lines = [header];
  for (const a of accounts) {
    const star = a.is_active ? '★' : ' ';
    const bill = a.billing_mode === 'api' ? `api $${Number(a.api_cost_usd || 0).toFixed(2)}` : (a.billing_mode === 'local' ? 'local $0' : 'sub $0');
    let stateTag = a.is_active ? '●activa' : '○lista';
    if (a.health_status === 'auth_error') stateTag = '✗auth';
    else if (a.health_status === 'quota_exhausted') stateTag = '⚠agotada';
    else if (a.health_status === 'cooldown' || a.cooldown_remaining_ms > 0) {
      const remSec = Math.ceil((a.cooldown_remaining_ms || 0) / 1000);
      stateTag = `⏸cooldown ${remSec}s`;
    }

    let quotaPart = '';
    if (a.quota) {
      if (a.quota.ok) {
        const parts = [];
        if (a.quota.gemini_weekly_pct !== null) {
          const r7 = a.quota.gemini_weekly_reset ? ` ren ${formatResetCompact(a.quota.gemini_weekly_reset, nowMs)}` : '';
          parts.push(`Gem 7d:${a.quota.gemini_weekly_pct}%${r7}`);
        }
        if (a.quota.gemini_5h_pct !== null) {
          const r5 = a.quota.gemini_5h_reset ? ` ren ${formatResetCompact(a.quota.gemini_5h_reset, nowMs)}` : '';
          parts.push(`5h:${a.quota.gemini_5h_pct}%${r5}`);
        }
        if (a.quota.claude_gpt_weekly_pct !== null) {
          const rc = a.quota.claude_gpt_weekly_reset ? ` ren ${formatResetCompact(a.quota.claude_gpt_weekly_reset, nowMs)}` : '';
          parts.push(`Cl/GPT:${a.quota.claude_gpt_weekly_pct}%${rc}`);
        }
        if (a.quota.exhausted && stateTag === '○lista') stateTag = '⚠cuota 0%';
        quotaPart = parts.length ? ` · ${parts.join(' · ')}` : '';
      } else {
        quotaPart = ` · cuota n/d (${a.quota.auth_required ? 'ejecutá agy login' : a.quota.error || 'sin respuesta'})`;
      }
    } else if (a.cooldown_until) {
      quotaPart = ` · reintenta ${formatResetCompact(a.cooldown_until, nowMs)}`;
    }

    lines.push(`${star} ${a.provider}:${a.label} [${bill}] · ${stateTag}${quotaPart}`);
  }

  const unconnected = (report?.discovered_profiles || []).filter((p) => !p.connected);
  if (unconnected.length > 0) {
    lines.push(`  +${unconnected.length} perfil(es) agy locales sin conectar: ${unconnected.map((p) => p.label).join(', ')} (/cuentas conectar <nombre|auto>)`);
  }
  return lines.join('\n');
}
