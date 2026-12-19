/**
 * src/cli/bang-shell.mjs — Shell passthrough `!<cmd>` en el árbol de trabajo (Slice 2).
 *
 * Patrón adaptado de Omnigent (Apache-2.0, `omnigent/repl/_repl.py:4342-4392,9010-9058`):
 *   - `!<cmd>` ejecuta en `cwd` bajo entorno saneado (`scrubbedParentEnv`), timeout acotado.
 *   - `!!` escapa un `!` literal hacia el chat normal.
 *   - Truncado dual: hasta `30,000` chars para display y hasta `16,000` chars plegados al próximo turno LLM.
 *   - Se purga automáticamente en `/new` o cambio de empresa para evitar fuga entre sesiones.
 */

import { spawn } from 'node:child_process';
import { scrubbedParentEnv } from '../gateway/credential-proxy.mjs';

export const BANG_TIMEOUT_MS = 120_000;
export const BANG_DISPLAY_MAX = 30_000;
export const BANG_CONTEXT_MAX = 16_000;

export function classifyBangInput(rawLine) {
  const trimmed = String(rawLine || '').trim();
  if (trimmed.startsWith('!!')) {
    return { kind: 'escaped_chat', text: trimmed.slice(1) };
  }
  if (trimmed.startsWith('!')) {
    return { kind: 'bang', command: trimmed.slice(1).trim() };
  }
  return { kind: 'normal', text: trimmed };
}

function truncateWithNotice(text, maxChars) {
  const str = String(text || '');
  if (str.length <= maxChars) return { text: str, truncated: false };
  return {
    text: `${str.slice(0, maxChars)}\n[...truncado ${str.length - maxChars} chars]`,
    truncated: true,
  };
}

export class BangShellRunner {
  constructor({ cwd = process.cwd(), timeoutMs = BANG_TIMEOUT_MS, spawnFn = spawn } = {}) {
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.spawnFn = spawnFn;
    /** @type {string[]} */
    this._pendingContextBlocks = [];
  }

  setCwd(nextCwd) {
    if (nextCwd) this.cwd = nextCwd;
  }

  clearPending() {
    this._pendingContextBlocks.length = 0;
  }

  get pendingCount() {
    return this._pendingContextBlocks.length;
  }

  /**
   * Consume y pliega las salidas `!<cmd>` acumuladas al texto que recibirá el Empleado de Confianza.
   */
  consumePendingForPrompt(userText) {
    if (this._pendingContextBlocks.length === 0) return String(userText || '');
    const joined = [...this._pendingContextBlocks, String(userText || '')].filter(Boolean).join('\n\n');
    this._pendingContextBlocks.length = 0;
    return joined;
  }

  async run(command, { cwd = this.cwd, timeoutMs = this.timeoutMs, extraEnv = {} } = {}) {
    const cmd = String(command || '').trim();
    if (!cmd) return { ok: false, exitCode: 1, display: 'Comando vacío tras `!`.', contextBlock: '' };

    const isWin = process.platform === 'win32';
    const bin = isWin ? (process.env.COMSPEC || 'cmd.exe') : (process.env.SHELL || '/bin/sh');
    const argv = isWin ? ['/c', cmd] : ['-c', cmd];
    const env = { ...scrubbedParentEnv(process.env), ...extraEnv };

    const t0 = Date.now();
    const res = await new Promise((resolve) => {
      const child = this.spawnFn(bin, argv, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }, timeoutMs);
      timer.unref?.();

      child.stdout?.on('data', (d) => {
        if (out.length < BANG_DISPLAY_MAX + 4096) out += d.toString('utf8');
      });
      child.stderr?.on('data', (d) => {
        if (err.length < BANG_DISPLAY_MAX + 4096) err += d.toString('utf8');
      });
      child.on('error', (e) => {
        clearTimeout(timer);
        resolve({ exitCode: 1, stdout: out, stderr: `${err}\n${e.message}`.trim(), timedOut });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ exitCode: Number.isInteger(code) ? code : 1, stdout: out, stderr: err, timedOut });
      });
    });

    const elapsedMs = Date.now() - t0;
    const merged = [res.stdout.trimEnd(), res.stderr.trimEnd()].filter(Boolean).join('\n');
    const disp = truncateWithNotice(merged || '(sin salida)', BANG_DISPLAY_MAX);
    const ctx = truncateWithNotice(merged || '(sin salida)', BANG_CONTEXT_MAX);
    const contextBlock = `[Shell ! ${cmd} (exit=${res.exitCode}${res.timedOut ? ', timeout' : ''})]\n${ctx.text}`;
    this._pendingContextBlocks.push(contextBlock);

    return {
      ok: res.exitCode === 0 && !res.timedOut,
      command: cmd,
      cwd,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      elapsedMs,
      display: disp.text,
      displayTruncated: disp.truncated,
      contextBlock,
    };
  }
}
