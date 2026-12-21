/**
 * src/adapters/base.mjs — Contrato unificado `ProviderAdapter` y utilidades comunes (Paso 068).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - docs/cookbook/adding-an-llm-adapter.md: invariantes de stream (`usage` antes de `finish`,
 *     cero eventos tras `finish`, JSON crudo en tool args, AbortSignal, UNSUPPORTED_OPTION).
 *   - @deepseek-ai/dsh-llm-pi-ai/src/stream.ts: classifyHttpError + parseRetryAfterMs.
 *   - @deepseek-ai/dsh-llm-pi-ai/src/discovery.ts: listingUrl() preservando prefijo + tope 4 MiB.
 *   - @deepseek-ai/dsh-subagent-codex/src/run.ts: disposeChildProcessGroup con espera de quiescencia.
 * Implementado bajo gobernanza INAGATE.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import {
  ABORT_ORIGINS,
  DEFAULT_ADAPTER_TIMEOUTS,
  INFERENCE_TRACE_SCHEMA_VERSION,
  TRACE_PHASES,
  VALID_ABORT_ORIGINS,
  buildInferenceTrace,
  classifyHttpAbortOrigin,
  createAbortReason,
  extractAbortInfo,
  extractSafeHost,
  isAbortLikeError,
  redactMotherPromptMarkers,
  summarizeCollectedEvents,
  wrapErrorWithTrace,
} from './trace.mjs';

export {
  ABORT_ORIGINS,
  DEFAULT_ADAPTER_TIMEOUTS,
  INFERENCE_TRACE_SCHEMA_VERSION,
  TRACE_PHASES,
  VALID_ABORT_ORIGINS,
  buildInferenceTrace,
  classifyHttpAbortOrigin,
  createAbortReason,
  extractAbortInfo,
  extractSafeHost,
  isAbortLikeError,
  redactMotherPromptMarkers,
  summarizeCollectedEvents,
  wrapErrorWithTrace,
};

export const MAX_DISCOVERY_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_COOLDOWN_MS = 6 * 3600 * 1000;

export function parseRetryAfterMs(headers = {}) {
  if (!headers) return null;
  const getHeader = typeof headers.get === 'function'
    ? (k) => headers.get(k)
    : (k) => {
      const target = k.toLowerCase();
      for (const [hk, hv] of Object.entries(headers)) {
        if (hk.toLowerCase() === target) return String(hv ?? '');
      }
      return null;
    };

  const msRaw = getHeader('retry-after-ms');
  if (msRaw) {
    const msVal = Number.parseFloat(msRaw);
    if (Number.isFinite(msVal) && msVal > 0) return Math.min(Math.round(msVal), MAX_COOLDOWN_MS);
  }
  const raw = getHeader('retry-after');
  if (!raw) return null;
  const secs = Number.parseFloat(raw);
  const delay = Number.isNaN(secs) ? (Date.parse(raw) - Date.now()) : (secs * 1000);
  if (Number.isFinite(delay) && delay > 0) return Math.min(Math.round(delay), MAX_COOLDOWN_MS);
  return null;
}

export function classifyProviderError({ status = null, message = '', headers = null } = {}) {
  const msg = String(message || '');
  const st = status !== null && status !== undefined ? Number(status) : null;
  const retryAfterMs = parseRetryAfterMs(headers);

  if (st === 401 || st === 403 || /\b(401|403)\b|invalid[_\s-]*api[_\s-]*key|unauthorized/i.test(msg)) {
    return new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, msg || 'Autenticación de proveedor fallida.', {
      status: st || 401,
      retryable: false,
    });
  }
  if (/context[_\s-]*(?:length|window)[_\s-]*exceeded|maximum context length|prompt is too long/i.test(msg)) {
    return new GatewayError(ERROR_CODES.PROVIDER_CONTEXT_WINDOW_EXCEEDED, msg || 'Ventana de contexto excedida.', {
      status: st || 400,
      retryable: false,
    });
  }
  if (
    /\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(msg) ||
    /\b(?:quota|usage[\s_-]+limit|weekly[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached|depleted)\b/i.test(msg) ||
    /RESOURCE_EXHAUSTED/i.test(msg)
  ) {
    return new GatewayError(ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED, msg || 'Cuota de cuenta agotada.', {
      status: st || 429,
      retryable: true,
      retryAfterMs,
    });
  }
  if (st === 429 || /\b429\b|rate[\s_-]?limit|too many requests|throttl/i.test(msg)) {
    return new GatewayError(ERROR_CODES.PROVIDER_RATE_LIMIT, msg || 'Rate limit 429 del proveedor.', {
      status: 429,
      retryable: true,
      retryAfterMs,
    });
  }
  if (st === 400 || st === 413 || st === 422) {
    return new GatewayError(ERROR_CODES.PROVIDER_INVALID_REQUEST, msg || `Solicitud inválida (${st}).`, {
      status: st,
      retryable: false,
    });
  }
  return new GatewayError(ERROR_CODES.PROVIDER_SERVER_ERROR, msg || `Error del proveedor (${st ?? 'unknown'}).`, {
    status: st || 502,
    retryable: true,
    retryAfterMs,
  });
}

/**
 * Construye URL de `/models` tratando `baseURL` como prefijo sin destruir subrutas
 * (patrón DSH `llm-pi-ai/src/discovery.ts:110-116`).
 */
export function buildListingUrl(baseURL, protocol) {
  const base = String(baseURL || '').replace(/\/+$/, '');
  if (protocol === 'google-generative-ai') return `${base}/models?pageSize=1000`;
  if (protocol === 'anthropic-messages') {
    const root = base.endsWith('/v1') ? base.slice(0, -3) : base;
    return `${root}/v1/models?limit=1000`;
  }
  return `${base}/models`;
}

/**
 * Lee respuesta HTTP imponiendo tope duro en dos etapas (Content-Length + bytes leídos reales)
 * para evitar OOM frente a endpoints OpenAI-compat / Ollama mal configurados.
 */
export async function readBoundedText(response, maxBytes = MAX_DISCOVERY_RESPONSE_BYTES) {
  const declared = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new GatewayError(
      ERROR_CODES.PROVIDER_RESPONSE_TOO_LARGE,
      `Respuesta del endpoint (${declared} bytes) excede límite de ${maxBytes} bytes.`,
      { status: 502, detail: { declared, maxBytes } }
    );
  }
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new GatewayError(
        ERROR_CODES.PROVIDER_RESPONSE_TOO_LARGE,
        `Respuesta del endpoint excede límite de ${maxBytes} bytes.`,
        { status: 502, detail: { maxBytes } }
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch (cancelErr) {
        if (process.env.DEBUG_ADAPTERS === '1') process.stderr.write(`reader cancel warn: ${cancelErr.message}\n`);
      }
      throw new GatewayError(
        ERROR_CODES.PROVIDER_RESPONSE_TOO_LARGE,
        `Respuesta del endpoint excede límite real de ${maxBytes} bytes.`,
        { status: 502, detail: { total, maxBytes } }
      );
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Busca un ejecutable en PATH o ruta absoluta verificando permiso de ejecución.
 */
export function resolveExecutableOnPath(command, env = process.env) {
  if (!command || typeof command !== 'string') return null;
  if (path.isAbsolute(command)) {
    try {
      fs.accessSync(command, fs.constants.X_OK);
      return command;
    } catch (err) {
      return err ? null : null;
    }
  }
  if (command.includes('/') || command.includes('\\')) {
    return null; // Rutas relativas con separador rechazadas (patrón DSH subprocess)
  }
  const pathDirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (err) {
      if (err) continue;
    }
  }
  return null;
}

/**
 * Terminación ordenada por process group con espera real de quiescencia (patrón DSH disposeCodexChild).
 */
export async function disposeChildProcessGroup(child, { graceMs = 1500 } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => resolve());
    child.once('close', () => resolve());
  });
  const sendSignal = (sig) => {
    try {
      if (process.platform !== 'win32' && child.pid) {
        process.kill(-child.pid, sig);
      } else {
        child.kill(sig);
      }
    } catch (err) {
      try { child.kill(sig); } catch (fallbackErr) {
        if (fallbackErr && fallbackErr.code !== 'ESRCH' && process.env.DEBUG_ADAPTERS === '1') {
          process.stderr.write(`dispose signal warn: ${fallbackErr.message}\n`);
        }
      }
    }
  };

  sendSignal('SIGTERM');
  let timer;
  const race = await Promise.race([
    exitPromise.then(() => 'exited'),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), graceMs);
      timer.unref?.();
    }),
  ]);
  clearTimeout(timer);
  if (race === 'timeout' && child.exitCode === null) {
    sendSignal('SIGKILL');
    await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(resolve, 500)),
    ]);
  }
}

/**
 * Ejecuta un subproceso CLI aislado en su propio process group (`detached: true` en POSIX)
 * con soporte completo para `AbortSignal` y recolección segura de stdout/stderr.
 */
export function runManagedSubprocess({
  bin,
  args = [],
  cwd = process.cwd(),
  env = {},
  stdinText = null,
  timeoutMs = 180_000,
  timeoutSource = 'adapter_default',
  signal = undefined,
  spawnFn = spawn,
  onChild = null,
  onStdoutLine = null,
  onStderrLine = null,
  traceMeta = null,
} = {}) {
  return new Promise((resolve, reject) => {
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    let ttfbMs = null;
    let firstTokenMs = null;
    let chunksReceived = 0;
    let lastChunkAt = null;
    let stdout = '';
    let stderr = '';

    const makeSubprocessFailureTrace = ({ abortOrigin, errorCode, errorMessage, effectiveTimeoutMs = timeoutMs, effectiveTimeoutSource = timeoutSource }) => {
      const now = Date.now();
      return buildInferenceTrace({
        component: traceMeta?.component || `adapter:${traceMeta?.provider || 'subprocess'}`,
        sourceFile: 'src/adapters/base.mjs',
        provider: traceMeta?.provider || null,
        providerHost: traceMeta?.providerHost || null,
        model: traceMeta?.model || null,
        taskId: traceMeta?.taskId || null,
        phase: chunksReceived > 0 ? TRACE_PHASES.STREAMING : TRACE_PHASES.CONNECT,
        turnIndex: traceMeta?.turnIndex ?? 1,
        attempt: traceMeta?.attempt ?? 1,
        startedAt,
        turnStartedAt: startedAt,
        elapsedMs: now - startedMs,
        timeoutMs: effectiveTimeoutMs,
        timeoutSource: effectiveTimeoutSource,
        timeouts: {
          total_ms: timeoutMs,
          total_source: timeoutSource,
          first_token_ms: null,
          first_token_source: null,
          idle_ms: null,
          idle_source: null,
        },
        streaming: Boolean(traceMeta?.streaming ?? true),
        ttfbMs,
        firstTokenMs,
        chunksReceived,
        lastChunkAgeMs: lastChunkAt !== null ? Math.max(0, now - lastChunkAt) : null,
        httpStatus: null,
        promptChars: traceMeta?.promptChars ?? 0,
        abortOrigin,
        errorCode,
        errorMessage,
        partialText: stdout,
        inferenceTurnsStarted: null,
        inferenceTurnsCompleted: null,
        usagePartial: { usage_reported: false, estimated_stream_chunks: chunksReceived },
      });
    };

    if (signal?.aborted) {
      const info = extractAbortInfo(signal, null);
      const origin = info.abort_origin || ABORT_ORIGINS.CALLER_CANCEL;
      const msg = info.message || 'Ejecución abortada antes de lanzar subproceso.';
      const trace = makeSubprocessFailureTrace({
        abortOrigin: origin,
        errorCode: ERROR_CODES.PROVIDER_ABORTED,
        errorMessage: msg,
        effectiveTimeoutMs: info.timeout_ms ?? timeoutMs,
        effectiveTimeoutSource: info.timeout_source || timeoutSource,
      });
      reject(new GatewayError(ERROR_CODES.PROVIDER_ABORTED, msg, {
        status: origin === ABORT_ORIGINS.CALLER_CANCEL ? 499 : 504,
        detail: { abort_origin: origin, timeout_ms: trace.timeout_ms, timeout_source: trace.timeout_source, failure_trace: trace },
      }));
      return;
    }

    const child = spawnFn(bin, args, {
      cwd,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (typeof onChild === 'function') onChild(child);

    let settled = false;
    let aborted = false;
    let abortError = null;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      if (aborted || settled) return;
      aborted = true;
      cleanup();
      const info = extractAbortInfo(signal, null);
      const origin = info.abort_origin || ABORT_ORIGINS.CALLER_CANCEL;
      const status = origin === ABORT_ORIGINS.CALLER_CANCEL ? 499 : 504;
      const msg = info.message || `Subproceso '${bin}' abortado (${origin}).`;
      const trace = makeSubprocessFailureTrace({
        abortOrigin: origin,
        errorCode: ERROR_CODES.PROVIDER_ABORTED,
        errorMessage: msg,
        effectiveTimeoutMs: info.timeout_ms ?? timeoutMs,
        effectiveTimeoutSource: info.timeout_source || timeoutSource,
      });
      abortError = new GatewayError(ERROR_CODES.PROVIDER_ABORTED, msg, {
        status,
        detail: { abort_origin: origin, timeout_ms: trace.timeout_ms, timeout_source: trace.timeout_source, failure_trace: trace },
      });
      disposeChildProcessGroup(child).finally(() => {
        if (!settled) {
          settled = true;
          reject(abortError);
        }
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (aborted || settled) return;
      aborted = true;
      cleanup();
      const origin = ABORT_ORIGINS.LOCAL_TOTAL_TIMEOUT;
      const msg = `Timeout local (${timeoutMs}ms, fuente=${timeoutSource}) ejecutando '${bin}'.`;
      const trace = makeSubprocessFailureTrace({
        abortOrigin: origin,
        errorCode: ERROR_CODES.PROVIDER_ABORTED,
        errorMessage: msg,
        effectiveTimeoutMs: timeoutMs,
        effectiveTimeoutSource: timeoutSource,
      });
      abortError = new GatewayError(ERROR_CODES.PROVIDER_ABORTED, msg, {
        status: 504,
        retryable: true,
        detail: { abort_origin: origin, timeout_ms: timeoutMs, timeout_source: timeoutSource, failure_trace: trace },
      });
      disposeChildProcessGroup(child).finally(() => {
        if (!settled) {
          settled = true;
          reject(abortError);
        }
      });
    }, timeoutMs);
    timer.unref?.();

    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    child.stdout?.on('data', (chunk) => {
      const now = Date.now();
      if (ttfbMs === null) ttfbMs = now - startedMs;
      if (firstTokenMs === null) firstTokenMs = now - startedMs;
      chunksReceived += 1;
      lastChunkAt = now;
      const str = chunk.toString('utf8');
      stdout += str;
      if (typeof onStdoutLine === 'function') {
        stdoutLineBuf += str;
        let nl;
        while ((nl = stdoutLineBuf.indexOf('\n')) >= 0) {
          const line = stdoutLineBuf.slice(0, nl).trim();
          stdoutLineBuf = stdoutLineBuf.slice(nl + 1);
          if (line) {
            try { onStdoutLine(line); } catch { /* ignore listener errors */ }
          }
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      const now = Date.now();
      if (ttfbMs === null) ttfbMs = now - startedMs;
      const str = chunk.toString('utf8');
      stderr += str;
      if (typeof onStderrLine === 'function') {
        stderrLineBuf += str;
        let nl;
        while ((nl = stderrLineBuf.indexOf('\n')) >= 0) {
          const line = stderrLineBuf.slice(0, nl).trim();
          stderrLineBuf = stderrLineBuf.slice(nl + 1);
          if (line) {
            try { onStderrLine(line); } catch { /* ignore listener errors */ }
          }
        }
      }
    });

    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      const gwErr = classifyProviderError({ message: err.message });
      const trace = makeSubprocessFailureTrace({
        abortOrigin: ABORT_ORIGINS.NETWORK,
        errorCode: gwErr.code,
        errorMessage: gwErr.message,
      });
      gwErr.detail = { ...(gwErr.detail || {}), abort_origin: ABORT_ORIGINS.NETWORK, failure_trace: trace };
      reject(gwErr);
    });

    child.once('close', (code, sig) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (typeof onStdoutLine === 'function' && stdoutLineBuf.trim()) {
        try { onStdoutLine(stdoutLineBuf.trim()); } catch { /* ignore */ }
      }
      if (typeof onStderrLine === 'function' && stderrLineBuf.trim()) {
        try { onStderrLine(stderrLineBuf.trim()); } catch { /* ignore */ }
      }
      if (aborted) {
        if (abortError) {
          reject(abortError);
          return;
        }
        const effectiveOrigin = ABORT_ORIGINS.CALLER_CANCEL;
        const msg = `Subproceso '${bin}' cancelado (${effectiveOrigin}).`;
        const trace = makeSubprocessFailureTrace({
          abortOrigin: effectiveOrigin,
          errorCode: ERROR_CODES.PROVIDER_ABORTED,
          errorMessage: msg,
        });
        reject(new GatewayError(ERROR_CODES.PROVIDER_ABORTED, msg, {
          status: 499,
          detail: { abort_origin: effectiveOrigin, timeout_ms: trace.timeout_ms, timeout_source: trace.timeout_source, failure_trace: trace },
        }));
        return;
      }
      resolve({ exitCode: code ?? 1, signal: sig || null, stdout, stderr });
    });

    if (child.stdin) {
      if (stdinText !== null && stdinText !== undefined) {
        child.stdin.end(String(stdinText));
      } else {
        child.stdin.end();
      }
    }
  });
}

/**
 * Envuelve un AsyncIterable de ProviderAdapter imponiendo las invariantes de contrato DSH:
 *   1. `usage` debe emitirse ANTES de `finish`.
 *   2. Cero eventos permitidos después de `finish`.
 *   3. Exactamente un evento `finish` al cierre exitoso.
 */
export async function* enforceAdapterStreamContract(iterable, { signal = undefined } = {}) {
  let finished = false;
  let sawUsage = false;
  for await (const evt of iterable) {
    if (signal?.aborted) {
      const info = extractAbortInfo(signal, null);
      const origin = info.abort_origin || ABORT_ORIGINS.CALLER_CANCEL;
      throw new GatewayError(ERROR_CODES.PROVIDER_ABORTED, info.message || 'Stream abortado por señal.', {
        status: origin === ABORT_ORIGINS.CALLER_CANCEL ? 499 : 504,
        detail: {
          abort_origin: origin,
          ...(info.timeout_ms ? { timeout_ms: info.timeout_ms } : {}),
          ...(info.timeout_source ? { timeout_source: info.timeout_source } : {}),
        },
      });
    }
    if (finished) {
      throw new GatewayError(
        ERROR_CODES.PROVIDER_STREAM_CONTRACT_VIOLATION,
        `Violación de contrato de stream: evento '${evt?.type}' emitido después de 'finish'.`,
        { status: 500 }
      );
    }
    if (evt?.type === 'usage') {
      sawUsage = true;
    }
    if (evt?.type === 'finish') {
      if (!sawUsage) {
        yield {
          type: 'usage',
          usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
        };
        sawUsage = true;
      }
      finished = true;
    }
    yield evt;
  }
  if (!finished) {
    if (!sawUsage) {
      yield {
        type: 'usage',
        usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      };
    }
    yield { type: 'finish', reason: 'completed' };
  }
}

/**
 * Clase base abstracta `ProviderAdapter`.
 */
export class ProviderAdapter {
  constructor({ id, label, supportedModes = ['api'], supportedEfforts = [] } = {}) {
    if (!id) throw new TypeError('ProviderAdapter requiere id.');
    this.id = id;
    this.label = label || id;
    this.supportedModes = supportedModes;
    this.supportedEfforts = supportedEfforts;
    this._activeControllers = new Map();
  }

  validateOptions(request = {}) {
    if (request.effort && this.supportedEfforts.length > 0 && !this.supportedEfforts.includes(request.effort)) {
      throw new GatewayError(
        ERROR_CODES.UNSUPPORTED_OPTION,
        `Adaptador '${this.id}' no soporta effort='${request.effort}' (soportados: ${this.supportedEfforts.join(', ')}).`,
        { status: 400, detail: { provider: this.id, effort: request.effort, supportedEfforts: this.supportedEfforts } }
      );
    }
    if (request.mode && !this.supportedModes.includes(request.mode)) {
      throw new GatewayError(
        ERROR_CODES.UNSUPPORTED_OPTION,
        `Adaptador '${this.id}' no soporta mode='${request.mode}' (soportados: ${this.supportedModes.join(', ')}).`,
        { status: 400, detail: { provider: this.id, mode: request.mode } }
      );
    }
  }

  async detect() {
    return { provider: this.id, available: false, modes: [] };
  }

  async authenticate() {
    throw new GatewayError(ERROR_CODES.UNSUPPORTED_OPTION, `authenticate() no implementado en '${this.id}'.`, { status: 501 });
  }

  async listModels() {
    return [];
  }

  // eslint-disable-next-line require-yield
  async *execute() {
    throw new GatewayError(ERROR_CODES.UNSUPPORTED_OPTION, `execute() no implementado en '${this.id}'.`, { status: 501 });
  }

  async cancel(taskId, { reason = 'adapter.cancel' } = {}) {
    const controller = this._activeControllers.get(taskId);
    if (!controller) return false;
    controller.abort(createAbortReason(ABORT_ORIGINS.CALLER_CANCEL, {
      message: `Tarea '${taskId}' cancelada explícitamente vía ${this.id}.cancel().`,
      source: reason,
      taskId,
    }));
    this._activeControllers.delete(taskId);
    return true;
  }

  async health() {
    const det = await this.detect();
    return { ok: Boolean(det.available), provider: this.id, ...det };
  }

  getQuotaHint(account) {
    if (!account) return { status: 'unknown' };
    if (account.cooldownUntil && Date.now() < account.cooldownUntil) return { status: 'cooldown' };
    if (account.healthStatus === 'quota_exhausted') return { status: 'quota_exhausted' };
    if (account.healthStatus === 'auth_error') return { status: 'auth_error' };
    return { status: 'healthy' };
  }
}
