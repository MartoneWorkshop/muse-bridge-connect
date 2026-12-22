/**
 * src/cli/updater.mjs — Actualizador automático y manual de INAGATE CLI (`inagate update`, estilo `agy update`).
 *
 * - Checa `https://inagate.martoneworkshop.com/releases/latest.json` (o `INAGATE_UPDATE_URL`).
 * - Caché de 24h en `~/.inagate/update-check.json` para arranque no bloqueante.
 * - Instala en carpetas versionadas `$INSTALL_DIR/versions/<ver>-<sha8>` y reescribe el shim de forma
 *   atómica (seguro en Linux/macOS y en Windows sin sobrescribir archivos en ejecución).
 * - Verifica SHA-256 estrictamente antes de activar la nueva versión.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeFileAtomic } from '../credentials/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PKG = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../package.json'), 'utf8'));

export const DEFAULT_UPDATE_BASE_URL = 'https://inagate.martoneworkshop.com';
export const DEFAULT_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;

export function resolveUpdateManifestUrl(explicitUrl = null) {
  if (explicitUrl && String(explicitUrl).trim()) return String(explicitUrl).trim();
  if (process.env.INAGATE_UPDATE_URL) return String(process.env.INAGATE_UPDATE_URL).trim();
  const base = String(process.env.INAGATE_BASE_URL || DEFAULT_UPDATE_BASE_URL).replace(/\/+$/, '');
  return `${base}/releases/latest.json`;
}

export function defaultInstallDir({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.INAGATE_INSTALL_DIR) return path.resolve(env.INAGATE_INSTALL_DIR);
  if (platform === 'win32') {
    return path.join(env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local'), 'inagate');
  }
  return path.join(homedir, '.inagate');
}

export function defaultBinDir({ installDir = defaultInstallDir(), platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.INAGATE_BIN_DIR) return path.resolve(env.INAGATE_BIN_DIR);
  if (platform === 'win32') return path.join(installDir, 'bin');
  return path.join(homedir, '.local', 'bin');
}

export function defaultUpdateCacheFile({ installDir = defaultInstallDir(), platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.INAGATE_UPDATE_CACHE_FILE) return path.resolve(env.INAGATE_UPDATE_CACHE_FILE);
  const home = platform === 'win32'
    ? path.join(homedir, '.inagate')
    : (env.INAGATE_HOME || installDir);
  return path.join(home, 'update-check.json');
}

export function readInstalledRelease(installDir = defaultInstallDir()) {
  const metaFile = path.join(installDir, 'installed-release.json');
  try {
    if (fs.existsSync(metaFile)) {
      const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          version: String(parsed.version || DEFAULT_PKG.version || '2.0.0'),
          sha256: parsed.sha256 ? String(parsed.sha256).toLowerCase() : null,
          built_at: parsed.built_at || null,
          installed_at: parsed.installed_at || null,
          app_dir: parsed.app_dir || null,
          source: 'manifest',
        };
      }
    }
  } catch {
    // Fallback al package.json actual
  }
  return {
    version: String(DEFAULT_PKG.version || '2.0.0'),
    sha256: null,
    built_at: null,
    installed_at: null,
    app_dir: path.resolve(__dirname, '../..'),
    source: 'package',
  };
}

function compareSemver(a, b) {
  const pa = String(a || '0.0.0').replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b || '0.0.0').replace(/^v/, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

export function selectPlatformArtifact(manifest, platform = process.platform) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('Manifiesto de release inválido.');
  }
  const wantZip = platform === 'win32';
  const relUrl = wantZip ? (manifest.zip_url || manifest.tar_url) : (manifest.tar_url || manifest.zip_url);
  const sha256 = wantZip ? (manifest.zip_sha256 || manifest.tar_sha256) : (manifest.tar_sha256 || manifest.zip_sha256);
  const bytes = wantZip ? (manifest.zip_bytes || manifest.tar_bytes || 0) : (manifest.tar_bytes || manifest.zip_bytes || 0);
  const format = String(relUrl || '').toLowerCase().endsWith('.zip') ? 'zip' : 'tar.gz';
  if (!relUrl || !sha256 || !manifest.version) {
    throw new Error('Manifiesto de release incompleto (falta version/url/sha256).');
  }
  return {
    format,
    relUrl: String(relUrl),
    sha256: String(sha256).toLowerCase(),
    bytes: Number(bytes) || 0,
  };
}

export function resolveArtifactUrl(relUrl, manifestUrl) {
  if (/^https?:\/\//i.test(relUrl)) return relUrl;
  const base = new URL(manifestUrl);
  return new URL(relUrl.startsWith('/') ? relUrl : `/${relUrl}`, `${base.protocol}//${base.host}`).toString();
}

export function compareReleaseStatus(installed, manifest, { platform = process.platform } = {}) {
  const artifact = selectPlatformArtifact(manifest, platform);
  const latestVersion = String(manifest.version);
  const currentVersion = String(installed?.version || DEFAULT_PKG.version || '2.0.0');
  const currentSha256 = installed?.sha256 ? String(installed.sha256).toLowerCase() : null;
  const latestSha256 = artifact.sha256;
  const builtAt = manifest.built_at || null;

  const cmp = compareSemver(currentVersion, latestVersion);
  let updateAvailable = false;
  let reason = 'up_to_date';
  if (cmp < 0) {
    updateAvailable = true;
    reason = 'newer_version';
  } else if (cmp === 0 && currentSha256 && currentSha256 !== latestSha256) {
    updateAvailable = true;
    reason = 'newer_build';
  } else if (cmp === 0 && !currentSha256 && builtAt && installed?.built_at && new Date(builtAt) > new Date(installed.built_at)) {
    updateAvailable = true;
    reason = 'newer_timestamp';
  } else if (cmp === 0 && !currentSha256 && installed?.source === 'package') {
    // Instalaciones previas sin installed-release.json no tienen sha grabado;
    // avisar solo si la versión es mayor, o reportar hint de build disponible en `--check`.
    reason = 'no_local_sha';
  }

  return {
    updateAvailable,
    reason,
    currentVersion,
    latestVersion,
    currentSha256,
    latestSha256,
    builtAt,
    artifact,
  };
}

function readCache(cacheFile) {
  try {
    if (!fs.existsSync(cacheFile)) return null;
    const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeCache(cacheFile, data) {
  try {
    writeFileAtomic(cacheFile, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  } catch {
    // Nunca fallar por no poder escribir caché
  }
}

export async function fetchReleaseManifest(manifestUrl, { timeoutMs = 4000, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch no disponible en este runtime.');
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(manifestUrl, {
      method: 'GET',
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      signal: ac.signal,
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} al consultar ${manifestUrl}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export function formatUpdateNotice(status) {
  if (!status?.updateAvailable) return null;
  const sha = status.latestSha256 ? ` (${status.latestSha256.slice(0, 8)})` : '';
  return `Nueva versión de INAGATE disponible: v${status.latestVersion}${sha}. Ejecutá: inagate update`;
}

/**
 * Checa actualizaciones de manera no bloqueante con caché de 24h.
 * Nunca lanza excepciones.
 */
export async function checkForUpdateBackground({
  manifestUrl = resolveUpdateManifestUrl(),
  installDir = defaultInstallDir(),
  cacheFile = defaultUpdateCacheFile({ installDir }),
  ttlMs = DEFAULT_UPDATE_TTL_MS,
  timeoutMs = 3000,
  force = false,
  platform = process.platform,
  fetchImpl = globalThis.fetch,
  now = Date.now,
} = {}) {
  try {
    if (process.env.INAGATE_NO_UPDATE_CHECK === '1' && !force) {
      return { checked: false, skipped: true, updateAvailable: false, notice: null };
    }
    const installed = readInstalledRelease(installDir);
    const cached = !force ? readCache(cacheFile) : null;
    if (cached && cached.checked_at && (now() - Number(cached.checked_at)) < ttlMs) {
      const sameLocal = (cached.local_sha256 || null) === (installed.sha256 || null)
        && String(cached.local_version || '') === String(installed.version || '');
      if (sameLocal) {
        const updateAvailable = Boolean(cached.update_available);
        return {
          checked: false,
          fromCache: true,
          updateAvailable,
          reason: cached.reason || (updateAvailable ? 'cached_update' : 'up_to_date'),
          currentVersion: installed.version,
          latestVersion: cached.latest_version || installed.version,
          latestSha256: cached.latest_sha256 || null,
          builtAt: cached.built_at || null,
          notice: updateAvailable ? formatUpdateNotice({
            updateAvailable: true,
            latestVersion: cached.latest_version || installed.version,
            latestSha256: cached.latest_sha256 || null,
          }) : null,
        };
      }
    }

    const manifest = await fetchReleaseManifest(manifestUrl, { timeoutMs, fetchImpl });
    const status = compareReleaseStatus(installed, manifest, { platform });
    writeCache(cacheFile, {
      checked_at: now(),
      manifest_url: manifestUrl,
      local_version: installed.version,
      local_sha256: installed.sha256,
      latest_version: status.latestVersion,
      latest_sha256: status.latestSha256,
      built_at: status.builtAt,
      update_available: status.updateAvailable,
      reason: status.reason,
    });
    return {
      checked: true,
      fromCache: false,
      ...status,
      notice: formatUpdateNotice(status),
    };
  } catch (err) {
    return {
      checked: false,
      updateAvailable: false,
      notice: null,
      error: String(err?.message || err),
    };
  }
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
}

function extractArchive(archivePath, destDir, format, platform = process.platform) {
  fs.mkdirSync(destDir, { recursive: true });
  if (format === 'zip') {
    if (platform === 'win32') {
      const esc = (p) => String(p).replace(/'/g, "''");
      const ps = spawnSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', `Expand-Archive -Path '${esc(archivePath)}' -DestinationPath '${esc(destDir)}' -Force`],
        { stdio: 'pipe', encoding: 'utf8' }
      );
      if (ps.status === 0) return;
      const tarWin = spawnSync('tar', ['-xf', archivePath, '-C', destDir], { stdio: 'pipe', encoding: 'utf8' });
      if (tarWin.status === 0) return;
      throw new Error(`No se pudo extraer zip: ${ps.stderr || tarWin.stderr || 'error desconocido'}`);
    }
    const uz = spawnSync('unzip', ['-q', '-o', archivePath, '-d', destDir], { stdio: 'pipe', encoding: 'utf8' });
    if (uz.status !== 0) {
      throw new Error(`No se pudo extraer zip con unzip: ${uz.stderr || uz.stdout}`);
    }
    return;
  }
  const tar = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'pipe', encoding: 'utf8' });
  if (tar.status !== 0) {
    throw new Error(`No se pudo extraer tar.gz: ${tar.stderr || tar.stdout}`);
  }
}

function writeShimWrappers({ binDir, nodeBin, versionDir, platform = process.platform }) {
  fs.mkdirSync(binDir, { recursive: true });
  const entryPath = path.join(versionDir, 'bin', 'inagate.mjs');
  if (platform === 'win32') {
    const cmdPath = path.join(binDir, 'inagate.cmd');
    const ps1Path = path.join(binDir, 'inagate.ps1');
    const cmdTmp = `${cmdPath}.tmp.${process.pid}`;
    const ps1Tmp = `${ps1Path}.tmp.${process.pid}`;
    fs.writeFileSync(cmdTmp, `@echo off\r\n"${nodeBin}" "${entryPath}" %*\r\n`, 'ascii');
    fs.writeFileSync(ps1Tmp, `& "${nodeBin}" "${entryPath}" @args\r\nexit $LASTEXITCODE\r\n`, 'utf8');
    fs.renameSync(cmdTmp, cmdPath);
    fs.renameSync(ps1Tmp, ps1Path);
    return cmdPath;
  }
  const wrapperPath = path.join(binDir, 'inagate');
  const tmpWrapper = `${wrapperPath}.tmp.${process.pid}`;
  const content = `#!/bin/sh\nexec "${nodeBin}" "${entryPath}" "$@"\n`;
  fs.writeFileSync(tmpWrapper, content, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(tmpWrapper, 0o755);
  fs.renameSync(tmpWrapper, wrapperPath);
  const aliasPath = path.join(binDir, 'inagate-bridge-connect');
  try {
    const tmpAlias = `${aliasPath}.tmp.${process.pid}`;
    try { fs.unlinkSync(tmpAlias); } catch { /* ignore */ }
    fs.symlinkSync(wrapperPath, tmpAlias);
    fs.renameSync(tmpAlias, aliasPath);
  } catch {
    // Symlink opcional
  }
  return wrapperPath;
}

/**
 * Ejecuta `inagate update [--check] [--force]`.
 */
export async function runSelfUpdate({
  manifestUrl = resolveUpdateManifestUrl(),
  installDir = defaultInstallDir(),
  binDir = defaultBinDir({ installDir }),
  cacheFile = defaultUpdateCacheFile({ installDir }),
  nodeBin = process.execPath,
  checkOnly = false,
  force = false,
  platform = process.platform,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
  onProgress = () => {},
} = {}) {
  const installed = readInstalledRelease(installDir);
  onProgress(`Consultando ${manifestUrl}…`);
  const manifest = await fetchReleaseManifest(manifestUrl, { timeoutMs, fetchImpl });
  const status = compareReleaseStatus(installed, manifest, { platform });

  writeCache(cacheFile, {
    checked_at: Date.now(),
    manifest_url: manifestUrl,
    local_version: installed.version,
    local_sha256: installed.sha256,
    latest_version: status.latestVersion,
    latest_sha256: status.latestSha256,
    built_at: status.builtAt,
    update_available: status.updateAvailable,
    reason: status.reason,
  });

  if (checkOnly) {
    return {
      ok: true,
      updated: false,
      checkOnly: true,
      upToDate: !status.updateAvailable,
      ...status,
      notice: formatUpdateNotice(status),
    };
  }

  if (!status.updateAvailable && !force && status.reason !== 'no_local_sha') {
    return {
      ok: true,
      updated: false,
      upToDate: true,
      ...status,
      notice: null,
    };
  }

  const downloadUrl = resolveArtifactUrl(status.artifact.relUrl, manifestUrl);
  onProgress(`Descargando INAGATE v${status.latestVersion} (${status.latestSha256.slice(0, 8)})…`);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 120_000);
  if (typeof timer.unref === 'function') timer.unref();
  let buf;
  try {
    const res = await fetchImpl(downloadUrl, { method: 'GET', signal: ac.signal });
    if (!res.ok) {
      throw new Error(`Error descargando ${downloadUrl}: HTTP ${res.status}`);
    }
    buf = Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }

  onProgress('Verificando integridad SHA-256…');
  const actualSha = sha256Buffer(buf);
  if (actualSha !== status.latestSha256) {
    throw new Error(`SHA-256 no coincide: esperado=${status.latestSha256} obtenido=${actualSha}`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-update-'));
  const archiveName = status.artifact.format === 'zip' ? 'release.zip' : 'release.tar.gz';
  const archivePath = path.join(tmpDir, archiveName);
  const versionsDir = path.join(installDir, 'versions');
  const versionTag = `${status.latestVersion}-${status.latestSha256.slice(0, 8)}`;
  const targetDir = path.join(versionsDir, versionTag);
  const stageDir = path.join(versionsDir, `.tmp-${versionTag}-${process.pid}`);

  try {
    fs.writeFileSync(archivePath, buf);
    fs.mkdirSync(versionsDir, { recursive: true });
    fs.rmSync(stageDir, { recursive: true, force: true });

    onProgress(`Extrayendo en ${targetDir}…`);
    extractArchive(archivePath, stageDir, status.artifact.format, platform);

    const entryJs = path.join(stageDir, 'bin', 'inagate.mjs');
    if (!fs.existsSync(entryJs)) {
      throw new Error('El paquete descargado no contiene bin/inagate.mjs');
    }
    try { fs.chmodSync(entryJs, 0o755); } catch { /* ignore on win32 */ }

    if (fs.existsSync(targetDir)) {
      const oldBackup = path.join(versionsDir, `.old-${versionTag}-${Date.now()}`);
      try {
        fs.renameSync(targetDir, oldBackup);
        fs.rmSync(oldBackup, { recursive: true, force: true });
      } catch {
        // Si Windows tiene algún handle abierto en esa misma build, instalar bajo tag único
        const altDir = path.join(versionsDir, `${versionTag}-${Date.now().toString(36)}`);
        fs.renameSync(stageDir, altDir);
        return finalizeUpdate({
          installDir,
          binDir,
          nodeBin,
          cacheFile,
          manifestUrl,
          installed,
          status,
          versionDir: altDir,
          platform,
        });
      }
    }

    fs.renameSync(stageDir, targetDir);
    return finalizeUpdate({
      installDir,
      binDir,
      nodeBin,
      cacheFile,
      manifestUrl,
      installed,
      status,
      versionDir: targetDir,
      platform,
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function finalizeUpdate({ installDir, binDir, nodeBin, cacheFile, manifestUrl, installed, status, versionDir, platform }) {
  const binPath = writeShimWrappers({ binDir, nodeBin, versionDir, platform });
  const installedAt = new Date().toISOString();
  const meta = {
    version: status.latestVersion,
    sha256: status.latestSha256,
    built_at: status.builtAt,
    installed_at: installedAt,
    app_dir: versionDir,
  };
  writeFileAtomic(path.join(installDir, 'installed-release.json'), `${JSON.stringify(meta, null, 2)}\n`, { mode: 0o644, dirMode: 0o755 });
  writeCache(cacheFile, {
    checked_at: Date.now(),
    manifest_url: manifestUrl,
    local_version: status.latestVersion,
    local_sha256: status.latestSha256,
    latest_version: status.latestVersion,
    latest_sha256: status.latestSha256,
    built_at: status.builtAt,
    update_available: false,
    reason: 'up_to_date',
  });
  return {
    ok: true,
    updated: true,
    upToDate: false,
    previousVersion: installed.version,
    previousSha256: installed.sha256,
    version: status.latestVersion,
    sha256: status.latestSha256,
    builtAt: status.builtAt,
    appDir: versionDir,
    binPath,
  };
}
