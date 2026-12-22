#!/usr/bin/env node
/**
 * scripts/build-release.mjs — Construye paquetes autocontenidos (.tar.gz y .zip)
 * con dependencias de producción pre-instaladas + manifiesto SHA-256 para
 * servir en /releases/ (instaladores de 1 línea install.sh / install.ps1).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_DIR = path.join(REPO_ROOT, 'dist', 'releases');

function runOrThrow(cmd, args, cwd) {
  const res = spawnSync(cmd, args, { cwd, stdio: 'pipe', encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} falló (exit=${res.status}):\n${res.stderr || res.stdout}`);
  }
  return res;
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function copyTreeFiltered(src, dst) {
  if (!fs.existsSync(src)) return;
  const st = fs.statSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src)) {
      if (ent === '.git' || ent === 'node_modules' || ent === 'data') {
        if (src.endsWith(`${path.sep}visor`) && ent === 'data') {
          // Visor runtime history no hace falta en la CLI instalada, pero mantener si liviano?
          // Omitimos src/visor/data para que la CLI quede limpia y compacta.
          continue;
        }
      }
      copyTreeFiltered(path.join(src, ent), path.join(dst, ent));
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if ((st.mode & 0o111) !== 0) {
      try { fs.chmodSync(dst, 0o755); } catch { /* ignore */ }
    }
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
const version = String(pkg.version || '2.0.0');

const stageParent = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-release-'));
const stageApp = path.join(stageParent, 'app');

try {
  fs.mkdirSync(stageApp, { recursive: true });
  for (const rel of ['bin', 'src', 'cli', 'executor', 'examples', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']) {
    const srcPath = path.join(REPO_ROOT, rel);
    if (fs.existsSync(srcPath)) {
      copyTreeFiltered(srcPath, path.join(stageApp, rel));
    }
  }

  // Instalar solo dependencias de producción de forma determinista
  const installArgs = fs.existsSync(path.join(stageApp, 'package-lock.json'))
    ? ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund']
    : ['install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  runOrThrow('npm', installArgs, stageApp);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const tarName = 'inagate-latest.tar.gz';
  const zipName = 'inagate-latest.zip';
  const tarPath = path.join(OUT_DIR, tarName);
  const zipPath = path.join(OUT_DIR, zipName);
  const tmpTar = `${tarPath}.tmp`;
  const tmpZip = `${zipPath}.tmp`;

  try { fs.unlinkSync(tmpTar); } catch { /* ignore */ }
  try { fs.unlinkSync(tmpZip); } catch { /* ignore */ }

  runOrThrow('tar', ['-czf', tmpTar, '-C', stageApp, '.'], stageParent);
  runOrThrow('zip', ['-qr', tmpZip, '.'], stageApp);

  fs.renameSync(tmpTar, tarPath);
  fs.renameSync(tmpZip, zipPath);

  const tarSha = sha256File(tarPath);
  const zipSha = sha256File(zipPath);
  const manifest = {
    name: pkg.name,
    version,
    built_at: new Date().toISOString(),
    tar_url: `/releases/${tarName}`,
    tar_sha256: tarSha,
    tar_bytes: fs.statSync(tarPath).size,
    zip_url: `/releases/${zipName}`,
    zip_sha256: zipSha,
    zip_bytes: fs.statSync(zipPath).size,
  };
  fs.writeFileSync(path.join(OUT_DIR, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  process.stdout.write(`Release INAGATE v${version} generado en ${OUT_DIR}:\n${JSON.stringify(manifest, null, 2)}\n`);
} finally {
  fs.rmSync(stageParent, { recursive: true, force: true });
}
