/**
 * src/workspace/turn-changes.mjs — Captura limpia de diffs por turno sin tocar `.git/index` del usuario (Slice 3).
 *
 * Patrón adaptado de DeepSeek Harness `@deepseek-ai/dsh-workspace-changes`
 * (MIT License — Copyright (c) 2026 DeepSeek):
 *   - Snapshot git en `GIT_OBJECT_DIRECTORY` temporal + `GIT_ALTERNATE_OBJECT_DIRECTORIES` read-only + índice privado.
 *   - Los cambios sucios previos del usuario NUNCA contaminan el diff del turno.
 *   - Copias whole-file pre-mutación por SHA-1 (`maxFileBytes = 2 MiB`) para archivos ignorados o fuera de git.
 *   - Cero escrituras de texto de archivos en PostgreSQL (solo resumen compacto).
 * Implementado bajo gobernanza INAGATE.
 */

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MAX_DIFF_FILE_BYTES, renderCompactUnifiedDiff } from './fs-patch.mjs';

export class TurnChangeRecorder {
  constructor({
    projectRoot = process.cwd(),
    maxFiles = 500,
    maxFileBytes = MAX_DIFF_FILE_BYTES,
    diffTimeoutMs = 100,
  } = {}) {
    this.projectRoot = path.resolve(projectRoot);
    this.maxFiles = maxFiles;
    this.maxFileBytes = maxFileBytes;
    this.diffTimeoutMs = diffTimeoutMs;

    this._tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-turn-diff-'));
    this._objDir = path.join(this._tmpDir, 'objects');
    this._copiesDir = path.join(this._tmpDir, 'copies');
    fs.mkdirSync(this._objDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(this._copiesDir, { recursive: true, mode: 0o700 });

    this._gitDir = this._detectGitDir();
    this._isGit = Boolean(this._gitDir);
    /** @type {Map<string, object>} */
    this._turns = new Map();
    this._activeTurnId = null;
    this._lastCompletedTurnId = null;
  }

  _gitEnv(extra = {}) {
    return {
      ...process.env,
      GIT_CONFIG_COUNT: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_OPTIONAL_LOCKS: '0',
      ...extra,
    };
  }

  _detectGitDir() {
    try {
      const out = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
        cwd: this.projectRoot,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: this._gitEnv(),
      }).trim();
      return out || null;
    } catch {
      return null;
    }
  }

  _snapshotTree(indexFile) {
    if (!this._isGit) return null;
    const altObj = path.join(this._gitDir, 'objects');
    const env = this._gitEnv({
      GIT_DIR: this._gitDir,
      GIT_WORK_TREE: this.projectRoot,
      GIT_INDEX_FILE: indexFile,
      GIT_OBJECT_DIRECTORY: this._objDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: altObj,
    });
    try {
      const repoIndex = path.join(this._gitDir, 'index');
      if (fs.existsSync(repoIndex)) {
        fs.copyFileSync(repoIndex, indexFile);
      }
      // `git add --all --ignore-errors` puede devolver exit 1 si hay archivos ilegibles; aceptamos tree resultante
      try {
        execFileSync('git', ['add', '--all', '--ignore-errors'], {
          cwd: this.projectRoot,
          timeout: 3000,
          stdio: ['ignore', 'pipe', 'ignore'],
          env,
        });
      } catch {
        // Ignora archivos ilegibles, continúa a write-tree
      }
      const treeId = execFileSync('git', ['write-tree'], {
        cwd: this.projectRoot,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env,
      }).trim();
      return treeId || null;
    } catch {
      return null;
    }
  }

  _readBlobFromTree(treeId, relPath) {
    if (!this._isGit || !treeId) return '';
    const altObj = path.join(this._gitDir, 'objects');
    try {
      const buf = execFileSync('git', ['cat-file', 'blob', `${treeId}:${relPath}`], {
        cwd: this.projectRoot,
        timeout: 2000,
        maxBuffer: this.maxFileBytes + 4096,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: this._gitEnv({
          GIT_DIR: this._gitDir,
          GIT_OBJECT_DIRECTORY: this._objDir,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: altObj,
        }),
      });
      return buf.toString('utf8');
    } catch {
      return '';
    }
  }

  _storeCopy(absPath) {
    try {
      if (!fs.existsSync(absPath)) return { existed: false, oversized: false, sha1: null };
      const st = fs.statSync(absPath);
      if (!st.isFile()) return { existed: false, oversized: false, sha1: null };
      if (st.size > this.maxFileBytes) return { existed: true, oversized: true, sha1: null };
      const buf = fs.readFileSync(absPath);
      const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
      const target = path.join(this._copiesDir, sha1);
      if (!fs.existsSync(target)) fs.writeFileSync(target, buf, { mode: 0o600 });
      return { existed: true, oversized: false, sha1 };
    } catch {
      return { existed: false, oversized: false, sha1: null };
    }
  }

  _readCopy(copyRef) {
    if (!copyRef || !copyRef.existed || copyRef.oversized || !copyRef.sha1) return '';
    const fp = path.join(this._copiesDir, copyRef.sha1);
    return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : '';
  }

  beginTurn(turnId = `turn_${Date.now()}`) {
    const id = String(turnId);
    const idxStart = path.join(this._tmpDir, `idx_${id}_start`);
    const startTree = this._snapshotTree(idxStart);
    const turn = {
      id,
      startedAt: new Date().toISOString(),
      startTree,
      endTree: null,
      capturedBefore: new Map(), // absPath -> copyRef
      capturedAfter: new Map(),
      summary: null,
    };
    this._turns.set(id, turn);
    this._activeTurnId = id;
    return { turnId: id, isGit: this._isGit, hasBaselineTree: Boolean(startTree) };
  }

  /**
   * Copia el archivo original antes de su primera edición en el turno (cubre ignorados y repos sin git).
   */
  capturePreEdit(filePath, turnId = this._activeTurnId) {
    const turn = this._turns.get(turnId);
    if (!turn) return null;
    const abs = path.resolve(this.projectRoot, filePath);
    if (!turn.capturedBefore.has(abs)) {
      turn.capturedBefore.set(abs, this._storeCopy(abs));
    }
    return turn.capturedBefore.get(abs);
  }

  endTurn(turnId = this._activeTurnId) {
    const turn = this._turns.get(turnId);
    if (!turn) return { turnId, files: [], total: 0 };

    const filesMap = new Map(); // relPath -> descriptor

    if (this._isGit && turn.startTree) {
      const idxEnd = path.join(this._tmpDir, `idx_${turn.id}_end`);
      turn.endTree = this._snapshotTree(idxEnd);
      if (turn.endTree && turn.endTree !== turn.startTree) {
        const altObj = path.join(this._gitDir, 'objects');
        try {
          const numstat = execFileSync('git', ['diff-tree', '-r', '-M', '--numstat', turn.startTree, turn.endTree], {
            cwd: this.projectRoot,
            encoding: 'utf8',
            timeout: 3000,
            stdio: ['ignore', 'pipe', 'ignore'],
            env: this._gitEnv({
              GIT_DIR: this._gitDir,
              GIT_OBJECT_DIRECTORY: this._objDir,
              GIT_ALTERNATE_OBJECT_DIRECTORIES: altObj,
            }),
          });
          for (const line of numstat.split('\n')) {
            if (!line.trim()) continue;
            const parts = line.split('\t');
            if (parts.length < 3) continue;
            const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0;
            const removed = parts[1] === '-' ? 0 : Number(parts[1]) || 0;
            const rel = parts[2];
            const binary = parts[0] === '-' || parts[1] === '-';
            filesMap.set(rel, {
              path: rel,
              display: rel,
              added,
              removed,
              binary,
              source: 'git_snapshot',
            });
          }
        } catch {
          // Si falla diff-tree, seguimos con copias capturadas
        }
      }
    }

    // Completar con archivos capturados fuera de cobertura git (ignorados o sin .git)
    for (const [abs, beforeRef] of turn.capturedBefore.entries()) {
      const rel = path.relative(this.projectRoot, abs).replace(/\\/g, '/');
      if (filesMap.has(rel)) continue;
      const afterRef = this._storeCopy(abs);
      turn.capturedAfter.set(abs, afterRef);
      if (beforeRef.sha1 === afterRef.sha1 && beforeRef.existed === afterRef.existed && !beforeRef.oversized && !afterRef.oversized) {
        continue; // sin cambios netos
      }
      const beforeTxt = this._readCopy(beforeRef);
      const afterTxt = this._readCopy(afterRef);
      const diff = renderCompactUnifiedDiff(beforeTxt, afterTxt, { filePath: rel, timeoutMs: this.diffTimeoutMs });
      filesMap.set(rel, {
        path: rel,
        display: rel,
        added: diff.added,
        removed: diff.removed,
        binary: diff.binary,
        oversized: beforeRef.oversized || afterRef.oversized,
        source: 'file_copy',
        absPath: abs,
      });
    }

    const sorted = Array.from(filesMap.values()).sort((a, b) => a.display.localeCompare(b.display));
    turn.summary = {
      turn_id: turn.id,
      total: sorted.length,
      files: sorted.slice(0, this.maxFiles),
      completed_at: new Date().toISOString(),
    };
    this._lastCompletedTurnId = turn.id;
    return turn.summary;
  }

  getTurnSummary(turnId = this._lastCompletedTurnId) {
    const turn = this._turns.get(turnId);
    return turn?.summary || { turn_id: turnId || null, total: 0, files: [] };
  }

  getTurnFileDiff(relPath, { turnId = this._lastCompletedTurnId, maxInlineLines = 18 } = {}) {
    const turn = this._turns.get(turnId);
    if (!turn || !turn.summary) return null;
    const entry = turn.summary.files.find((f) => f.path === relPath || f.display === relPath);
    if (!entry) return null;
    let beforeTxt = '';
    let afterTxt = '';
    if (entry.source === 'git_snapshot') {
      beforeTxt = this._readBlobFromTree(turn.startTree, entry.path);
      afterTxt = this._readBlobFromTree(turn.endTree, entry.path);
    } else {
      beforeTxt = this._readCopy(turn.capturedBefore.get(entry.absPath));
      afterTxt = this._readCopy(turn.capturedAfter.get(entry.absPath));
    }
    return renderCompactUnifiedDiff(beforeTxt, afterTxt, {
      filePath: entry.display,
      maxInlineLines,
      maxFileBytes: this.maxFileBytes,
      timeoutMs: this.diffTimeoutMs,
    });
  }

  /**
   * Pestaña 2 de `/diff`: cambios sin commitear en working tree (`git diff HEAD`).
   */
  getWorkingTreeSummary() {
    if (!this._isGit) return { isGit: false, files: [] };
    try {
      const out = execFileSync('git', ['diff', 'HEAD', '--numstat'], {
        cwd: this.projectRoot,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: this._gitEnv(),
      });
      const files = [];
      for (const line of out.split('\n')) {
        if (!line.trim()) continue;
        const [a, d, rel] = line.split('\t');
        if (!rel) continue;
        files.push({
          path: rel,
          display: rel,
          added: a === '-' ? 0 : Number(a) || 0,
          removed: d === '-' ? 0 : Number(d) || 0,
          binary: a === '-' || d === '-',
        });
      }
      return { isGit: true, files };
    } catch {
      return { isGit: true, files: [] };
    }
  }

  dispose() {
    try {
      fs.rmSync(this._tmpDir, { recursive: true, force: true });
    } catch {
      // Limpieza best-effort
    }
    this._turns.clear();
  }
}
