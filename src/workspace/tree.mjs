/**
 * src/workspace/tree.mjs — Resolución de árbol de trabajo local, raíces --add-dir,
 * memoria (cwd → empresa), carga acotada de AGENTS.md y contexto estable para KV-cache (Slice 1).
 *
 * Patrones adaptados:
 *   - DeepSeek Harness (MIT — Copyright (c) 2026 DeepSeek): @deepseek-ai/dsh-workspace (`realpath` canon)
 *     y @deepseek-ai/dsh-working-directory-context (inyección JSON-quoted fuera del system prompt).
 *   - Google Harness² (Apache-2.0 — Copyright 2026 Google LLC): cap `always_on_max = 8000` chars.
 * Implementado bajo gobernanza INAGATE.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { writeFileAtomic } from '../credentials/store.mjs';
import { defaultInagateHome } from '../gateway/lifecycle.mjs';

export const ALWAYS_ON_MAX_CHARS = 8000;
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.cache', '__pycache__', '.agents']);

function safeGit(cwd, args) {
  try {
    const out = execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_CONFIG_COUNT: '0',
      },
    });
    return String(out || '').trim() || null;
  } catch {
    return null;
  }
}

export function canonicalizeExistingDir(dirPath) {
  const raw = String(dirPath || '').trim();
  if (!raw) {
    throw new GatewayError(ERROR_CODES.WORKSPACE_INVALID_DIR, 'Ruta de directorio vacía.', { status: 400 });
  }
  const resolved = path.resolve(raw);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    throw new GatewayError(ERROR_CODES.WORKSPACE_INVALID_DIR, `Directorio inexistente: ${resolved}`, { status: 400, cause: err });
  }
  if (!stat.isDirectory()) {
    throw new GatewayError(ERROR_CODES.WORKSPACE_INVALID_DIR, `La ruta no es un directorio: ${resolved}`, { status: 400 });
  }
  return fs.realpathSync(resolved);
}

/**
 * Verifica que `targetPath` (resolviendo symlinks sobre el ancestro más cercano existente)
 * permanece estrictamente contenido dentro de alguna de las `writableRoots`.
 */
export function isPathWithinRoots(targetPath, writableRoots = []) {
  if (!targetPath || !Array.isArray(writableRoots) || writableRoots.length === 0) return false;
  const resolved = path.resolve(String(targetPath));
  let probe = resolved;
  let suffix = [];
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    suffix.unshift(path.basename(probe));
    probe = parent;
  }
  let canonical;
  try {
    const baseReal = fs.existsSync(probe) ? fs.realpathSync(probe) : probe;
    canonical = suffix.length > 0 ? path.join(baseReal, ...suffix) : baseReal;
  } catch {
    return false;
  }
  for (const root of writableRoots) {
    let realRoot;
    try {
      realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
    } catch {
      continue;
    }
    if (canonical === realRoot || canonical.startsWith(`${realRoot}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

export function assertPathWithinRoots(targetPath, writableRoots) {
  if (!isPathWithinRoots(targetPath, writableRoots)) {
    throw new GatewayError(
      ERROR_CODES.WORKSPACE_PATH_ESCAPE,
      `Ruta fuera del árbol de trabajo autorizado: ${targetPath}`,
      { status: 403, detail: { targetPath, writableRoots } }
    );
  }
  return path.resolve(String(targetPath));
}

export function computeCwdHash(projectRoot) {
  return crypto.createHash('sha256').update(String(projectRoot || '')).digest('hex').slice(0, 16);
}

export function formatShortPath(absPath) {
  const home = os.homedir();
  if (!absPath) return '.';
  if (absPath === home) return '~';
  if (absPath.startsWith(`${home}${path.sep}`)) {
    return `~${absPath.slice(home.length)}`;
  }
  return absPath;
}

/**
 * Descubre `AGENTS.md` y `.inagate/INSTRUCTIONS.md` desde `projectRoot` hasta `cwd`,
 * aplicando el tope duro `ALWAYS_ON_MAX_CHARS = 8000` (patrón Google Harness² `codex.py:42`).
 */
export function discoverWorkspaceInstructions({ projectRoot, cwd, maxChars = ALWAYS_ON_MAX_CHARS } = {}) {
  const root = projectRoot ? path.resolve(projectRoot) : path.resolve(cwd || process.cwd());
  const leaf = cwd ? path.resolve(cwd) : root;
  const chain = [];
  let cur = leaf;
  while (true) {
    chain.unshift(cur);
    if (cur === root) break;
    const parent = path.dirname(cur);
    if (parent === cur || !cur.startsWith(root)) break;
    cur = parent;
  }

  const candidates = [];
  for (const dir of chain) {
    for (const rel of ['AGENTS.md', path.join('.inagate', 'INSTRUCTIONS.md')]) {
      const full = path.join(dir, rel);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          candidates.push({ path: full, rel: path.relative(root, full) || rel });
        }
      } catch {
        // Ignora archivos ilegibles sin romper el arranque
      }
    }
  }

  const loadedFiles = [];
  const chunks = [];
  let totalChars = 0;
  let truncated = false;

  for (const item of candidates) {
    let text;
    try {
      text = fs.readFileSync(item.path, 'utf8');
    } catch {
      continue;
    }
    const trimmed = text.trim();
    if (!trimmed) continue;
    const remaining = maxChars - totalChars;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const piece = trimmed.length > remaining ? `${trimmed.slice(0, Math.max(0, remaining - 14))}\n[...truncado]` : trimmed;
    if (trimmed.length > remaining) truncated = true;
    chunks.push(`# ${item.rel}\n${piece}`);
    totalChars += piece.length;
    loadedFiles.push({ path: item.path, rel: item.rel, chars: piece.length, original_chars: trimmed.length });
  }

  return {
    text: chunks.join('\n\n'),
    files: loadedFiles,
    total_chars: totalChars,
    max_chars: maxChars,
    truncated,
  };
}

/**
 * Línea de contexto de directorio para runtime-context del usuario (FUERA del system prompt)
 * para preservar prefijo KV-cache idéntico entre directorios (patrón DSH `dsh-working-directory-context`).
 */
export function formatWorkingDirectoryRuntimeContext(cwd, addDirs = []) {
  const lines = [`Current working directory: ${JSON.stringify(String(cwd || process.cwd()))}.`];
  if (Array.isArray(addDirs) && addDirs.length > 0) {
    lines.push(`Additional authorized directories: ${addDirs.map((d) => JSON.stringify(String(d))).join(', ')}.`);
  }
  return lines.join('\n');
}

/**
 * Memoria local `(realpath(projectRoot) → lastCompanyId)` en `~/.inagate/workspaces.json` (0600, D-03).
 */
export function workspacesMemoryPath(inagateHome = defaultInagateHome()) {
  return path.join(inagateHome, 'workspaces.json');
}

export function loadWorkspaceCompanyMemory(projectRoot, inagateHome = defaultInagateHome()) {
  const fp = workspacesMemoryPath(inagateHome);
  try {
    if (!fs.existsSync(fp)) return null;
    const raw = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object' || !raw.by_root) return null;
    return raw.by_root[String(projectRoot)] || null;
  } catch {
    return null;
  }
}

export function saveWorkspaceCompanyMemory(projectRoot, companyId, inagateHome = defaultInagateHome()) {
  if (!projectRoot || !companyId) return null;
  const fp = workspacesMemoryPath(inagateHome);
  let data = { version: 1, by_root: {} };
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.by_root && typeof parsed.by_root === 'object') {
        data = parsed;
      }
    }
  } catch {
    data = { version: 1, by_root: {} };
  }
  data.by_root[String(projectRoot)] = {
    company_id: String(companyId),
    updated_at: new Date().toISOString(),
  };
  writeFileAtomic(fp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
  return data.by_root[String(projectRoot)];
}

/**
 * Lista acotada de archivos del árbol para autocompletado `@<archivo>` (rápido, sin seguir symlinks externos).
 */
export function listWorkspaceFiles(projectRoot, { query = '', limit = 50, maxScan = 600 } = {}) {
  const root = path.resolve(projectRoot || process.cwd());
  const q = String(query || '').trim().toLowerCase();
  const out = [];
  let scanned = 0;

  function walk(dir, depth) {
    if (scanned >= maxScan || depth > 6) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (scanned >= maxScan) break;
      if (ent.name.startsWith('.') && ent.name !== '.inagate' && ent.name !== '.agents') continue;
      if (IGNORED_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else if (ent.isFile()) {
        scanned += 1;
        if (!q || rel.toLowerCase().includes(q)) {
          out.push(rel);
        }
      }
    }
  }

  walk(root, 0);
  out.sort((a, b) => {
    if (q) {
      const aBase = path.basename(a).toLowerCase().startsWith(q) ? 0 : 1;
      const bBase = path.basename(b).toLowerCase().startsWith(q) ? 0 : 1;
      if (aBase !== bBase) return aBase - bBase;
    }
    return a.localeCompare(b);
  });
  return out.slice(0, limit);
}

/**
 * Resuelve el contexto completo del árbol de trabajo al abrir `inagate`.
 */
export function resolveWorkspaceContext({
  cwd = process.cwd(),
  addDirs = [],
  inagateHome = defaultInagateHome(),
} = {}) {
  const canonicalCwd = canonicalizeExistingDir(cwd);
  const gitTop = safeGit(canonicalCwd, ['rev-parse', '--show-toplevel']);
  const projectRoot = gitTop ? fs.realpathSync(gitTop) : canonicalCwd;
  const isGitRepo = Boolean(gitTop);
  const gitBranch = isGitRepo
    ? (safeGit(projectRoot, ['rev-parse', '--abbrev-ref', 'HEAD']) || 'HEAD')
    : null;
  const gitHeadSha = isGitRepo ? safeGit(projectRoot, ['rev-parse', '--short', 'HEAD']) : null;

  const extraRoots = [];
  for (const d of (Array.isArray(addDirs) ? addDirs : [])) {
    if (!d) continue;
    const c = canonicalizeExistingDir(d);
    if (c !== projectRoot && !extraRoots.includes(c)) extraRoots.push(c);
  }

  const writableRoots = [projectRoot, ...extraRoots];
  const instructions = discoverWorkspaceInstructions({ projectRoot, cwd: canonicalCwd });
  const memory = loadWorkspaceCompanyMemory(projectRoot, inagateHome);

  return {
    cwd: canonicalCwd,
    project_root: projectRoot,
    project_name: path.basename(projectRoot) || 'workspace',
    display_path: formatShortPath(canonicalCwd),
    cwd_hash: computeCwdHash(projectRoot),
    is_git_repo: isGitRepo,
    git_branch: gitBranch,
    git_head_sha: gitHeadSha,
    add_dirs: extraRoots,
    writable_roots: writableRoots,
    instructions,
    remembered_company_id: memory?.company_id || null,
    runtime_context_line: formatWorkingDirectoryRuntimeContext(canonicalCwd, extraRoots),
  };
}
