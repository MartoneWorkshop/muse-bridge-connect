/**
 * src/adapters/trace.mjs — Contrato común de trazabilidad de inferencias y fallos (Harness INAGATE).
 *
 * Define el shape estándar `inference_trace` / `failure_trace` (schema_version "1.0")
 * y la taxonomía tipada de `abort_origin` para todos los adaptadores (`openai-compat`,
 * `antigravity`, `anthropic`, `openai`, `gemini-api`) y el camino de subproceso en `base.mjs`.
 *
 * Contrato común para cualquier adaptador:
 *   1. Toda cancelación o timeout local DEBE pasar una razón tipada por `createAbortReason(origin, ...)`
 *      a `controller.abort(reason)`. Prohibido llamar `controller.abort()` pelado.
 *   2. Al completar un turno, emitir evento `{ type: 'inference_trace', trace }` (siempre DESPUÉS de
 *      `thought` en `onStreamEvent` y ANTES de `usage`/`finish` en el AsyncIterable).
 *   3. Ante cualquier error (timeout, cancel, HTTP 4xx/5xx/524/530, red), emitir evento
 *      `{ type: 'failure_trace', trace }` vía `onStreamEvent` y lanzar `GatewayError` con
 *      `detail: { abort_origin, http_status, failure_trace }` (para aborts/timeouts locales,
 *      `code: ERROR_CODES.PROVIDER_ABORTED`).
 *   4. R-02 estricto: JAMÁS incluir `prompt` ni `system` en el trace (solo `prompt_chars`);
 *      cualquier texto parcial (`partial_text`, `partial_reasoning`, `error_message`) pasa por
 *      `redactMotherPromptMarkers()`. `provider_host` expone SOLO `host` (`hostname[:port]`),
 *      nunca credenciales, ruta ni query string.
 */

import { ERROR_CODES, GatewayError, safeErrorMessage } from '../errors.mjs';

export const INFERENCE_TRACE_SCHEMA_VERSION = '1.0';

export const ABORT_ORIGINS = Object.freeze({
  LOCAL_TOTAL_TIMEOUT: 'local_total_timeout',
  LOCAL_FIRST_TOKEN_TIMEOUT: 'local_first_token_timeout',
  LOCAL_IDLE_TIMEOUT: 'local_idle_timeout',
  CALLER_CANCEL: 'caller_cancel',
  PROVIDER_HTTP: 'provider_http',
  TUNNEL_ERROR: 'tunnel_error',
  NETWORK: 'network',
});

export const VALID_ABORT_ORIGINS = Object.freeze(new Set(Object.values(ABORT_ORIGINS)));

export const LOCAL_ABORT_ORIGINS = Object.freeze(new Set([
  ABORT_ORIGINS.LOCAL_TOTAL_TIMEOUT,
  ABORT_ORIGINS.LOCAL_FIRST_TOKEN_TIMEOUT,
  ABORT_ORIGINS.LOCAL_IDLE_TIMEOUT,
  ABORT_ORIGINS.CALLER_CANCEL,
]));

export const TRACE_PHASES = Object.freeze({
  CONNECT: 'connect',
  FIRST_TOKEN: 'first_token',
  STREAMING: 'streaming',
  TOOL: 'tool',
  VERIFICATION: 'verification',
  CLOSURE: 'closure',
});

export const DEFAULT_ADAPTER_TIMEOUTS = Object.freeze({
  TOTAL_MS: 180_000,
  FIRST_TOKEN_MS: 120_000,
  IDLE_MS: 45_000,
});

function toPositiveIntOrNull(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function toNonNegIntOrNull(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : null;
}

function toHttpStatusOrNull(val) {
  const n = toPositiveIntOrNull(val);
  return n !== null && n >= 100 && n <= 599 ? n : null;
}

const MAX_PARTIAL_TEXT_CHARS = 1200;
const MAX_PARTIAL_REASONING_CHARS = 800;
const MAX_ERROR_MESSAGE_CHARS = 400;

// Mismos marcadores R-02 que evals/schema.mjs para garantizar redacción consistente
// antes de salir del adaptador/gateway hacia runner, transcript o visor.
const R02_MOTHER_PROMPT_PATTERNS = Object.freeze([
  /BLOQUE\s+DE\s+PLATAFORMA\s+EP-1/gi,
  /FIN\s+BLOQUE\s+DE\s+PLATAFORMA\s+EP-1/gi,
  /IMPUESTO\s+POR\s+EL\s+SISTEMA\s*·\s*NO\s+EDITABLE/gi,
  /===\s*IDENTIDAD\s+DEL\s+EMPLEADO\s*===/gi,
  /===\s*IDENTIDAD\s+CORPORATIVA\s*\(/gi,
  /===\s*SKILLS\s+Y\s+CAPACIDADES\s+ACTIVAS\s*===/gi,
  /standing_instructions/gi,
]);

export function redactMotherPromptMarkers(input) {
  if (input === null || input === undefined) return input;
  if (typeof input !== 'string') return input;
  let out = input;
  for (const re of R02_MOTHER_PROMPT_PATTERNS) {
    out = out.replace(re, '[REDACTED_R02_MOTHER_PROMPT_MARKER]');
  }
  // Scrub tokens Bearer y credenciales/queries embebidas en URLs dentro de mensajes de error o texto parcial
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [REDACTED]');
  out = out.replace(/(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1[REDACTED]@');
  out = out.replace(/(https?:\/\/[^\s?#]+)\?[^\s#)"']+/gi, '$1?[REDACTED]');
  return out;
}

export function extractSafeHost(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.host || null;
  } catch {
    return null;
  }
}

function sanitizeHostInput(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const trimmed = rawHost.trim();
  if (!trimmed) return null;
  if (trimmed.includes('://')) return extractSafeHost(trimmed);
  const noAuth = trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed;
  const hostOnly = noAuth.split(/[/?#]/)[0].trim();
  return hostOnly || null;
}

export function createAbortReason(origin, {
  message = null,
  timeoutMs = null,
  timeoutSource = null,
  source = null,
  taskId = null,
} = {}) {
  const safeOrigin = VALID_ABORT_ORIGINS.has(origin) ? origin : ABORT_ORIGINS.CALLER_CANCEL;
  const err = new Error(
    redactMotherPromptMarkers(String(message || `Operación abortada (${safeOrigin}).`)).slice(0, MAX_ERROR_MESSAGE_CHARS)
  );
  err.name = 'AdapterAbortReason';
  err.abort_origin = safeOrigin;
  err.timeout_ms = toPositiveIntOrNull(timeoutMs);
  err.timeout_source = timeoutSource ? String(timeoutSource) : null;
  err.source = source ? String(source) : null;
  err.task_id = taskId ? String(taskId) : null;
  return err;
}

export function isAbortLikeError(err, signal = null) {
  if (signal?.aborted) return true;
  if (!err) return false;
  if (err.name === 'AbortError' || err.name === 'AdapterAbortReason') return true;
  if (err.code === 20 || err.code === 'ABORT_ERR' || err.code === ERROR_CODES.PROVIDER_ABORTED) return true;
  if (typeof err.abort_origin === 'string' && LOCAL_ABORT_ORIGINS.has(err.abort_origin)) return true;
  if (err.cause && isAbortLikeError(err.cause, null)) return true;
  return false;
}

export function extractAbortInfo(signal = null, err = null) {
  const candidates = [signal?.reason, err, err?.cause].filter(Boolean);
  for (const cand of candidates) {
    if (typeof cand === 'object' && typeof cand.abort_origin === 'string' && LOCAL_ABORT_ORIGINS.has(cand.abort_origin)) {
      return {
        is_abort: true,
        abort_origin: cand.abort_origin,
        timeout_ms: toPositiveIntOrNull(cand.timeout_ms),
        timeout_source: cand.timeout_source || null,
        source: cand.source || null,
        message: redactMotherPromptMarkers(safeErrorMessage(cand)).slice(0, MAX_ERROR_MESSAGE_CHARS),
      };
    }
    if (typeof cand === 'object' && cand.detail && typeof cand.detail.abort_origin === 'string' && LOCAL_ABORT_ORIGINS.has(cand.detail.abort_origin)) {
      return {
        is_abort: true,
        abort_origin: cand.detail.abort_origin,
        timeout_ms: toPositiveIntOrNull(cand.detail.timeout_ms),
        timeout_source: cand.detail.timeout_source || null,
        source: cand.detail.source || null,
        message: redactMotherPromptMarkers(safeErrorMessage(cand)).slice(0, MAX_ERROR_MESSAGE_CHARS),
      };
    }
  }

  if (isAbortLikeError(err, signal)) {
    const rawReason = signal?.reason;
    const rawMsg = rawReason instanceof Error
      ? rawReason.message
      : (typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : safeErrorMessage(err));
    return {
      is_abort: true,
      abort_origin: ABORT_ORIGINS.CALLER_CANCEL,
      timeout_ms: null,
      timeout_source: null,
      source: signal?.aborted ? 'external_signal' : 'abort_error',
      message: redactMotherPromptMarkers(String(rawMsg || 'Operación cancelada por el llamador.')).slice(0, MAX_ERROR_MESSAGE_CHARS),
    };
  }

  return {
    is_abort: false,
    abort_origin: null,
    timeout_ms: null,
    timeout_source: null,
    source: null,
    message: null,
  };
}

export function classifyHttpAbortOrigin(status, rawBody = '', host = '') {
  const st = Number(status);
  const body = String(rawBody || '');
  const h = String(host || '').toLowerCase();
  if (st === 524 || st === 530 || (st >= 520 && st <= 530)) {
    return ABORT_ORIGINS.TUNNEL_ERROR;
  }
  if ((st === 502 || st === 503 || st === 504) && (/cloudflare|trycloudflare|error code:\s*1033/i.test(body) || h.includes('trycloudflare.com'))) {
    return ABORT_ORIGINS.TUNNEL_ERROR;
  }
  return ABORT_ORIGINS.PROVIDER_HTTP;
}

function clampBoundedRedacted(str, maxChars) {
  if (!str || typeof str !== 'string') return '';
  const cleaned = redactMotherPromptMarkers(str);
  return cleaned.length > maxChars ? `${cleaned.slice(0, maxChars)}...[recortado]` : cleaned;
}

export function buildInferenceTrace({
  component = 'adapter',
  sourceFile = 'src/adapters/base.mjs',
  provider = null,
  providerHost = null,
  model = null,
  taskId = null,
  phase = TRACE_PHASES.CONNECT,
  turnIndex = 1,
  attempt = 1,
  startedAt = null,
  turnStartedAt = null,
  endedAt = null,
  elapsedMs = 0,
  turnElapsedMs = null,
  timeoutMs = null,
  timeoutSource = null,
  timeouts = null,
  streaming = false,
  ttfbMs = null,
  firstTokenMs = null,
  chunksReceived = 0,
  totalChunksReceived = null,
  lastChunkAgeMs = null,
  httpStatus = null,
  promptChars = 0,
  abortOrigin = null,
  errorCode = null,
  errorMessage = null,
  partialText = '',
  partialReasoning = '',
  toolsExecuted = [],
  inferenceTurnsStarted = null,
  inferenceTurnsCompleted = null,
  usagePartial = null,
  attemptsHistory = [],
  accountId = null,
  collectedEventsCount = null,
} = {}) {
  const rawPartialText = typeof partialText === 'string' ? partialText : '';
  const rawPartialReasoning = typeof partialReasoning === 'string' ? partialReasoning : '';

  const safeTools = Array.isArray(toolsExecuted)
    ? toolsExecuted.slice(-30).map((t) => ({
      turn_index: Number.isInteger(t?.turn_index) ? t.turn_index : null,
      name: String(t?.name || 'unknown'),
      ok: t?.ok === undefined ? null : Boolean(t.ok),
      rel_path: t?.rel_path ? redactMotherPromptMarkers(String(t.rel_path)).slice(0, 180) : null,
      exit_code: t?.exit_code !== undefined ? t.exit_code : null,
      duration_ms: toNonNegIntOrNull(t?.duration_ms),
    }))
    : [];

  const safeUsage = usagePartial && typeof usagePartial === 'object'
    ? {
      input_tokens: toNonNegIntOrNull(usagePartial.input_tokens) ?? 0,
      output_tokens: toNonNegIntOrNull(usagePartial.output_tokens) ?? 0,
      cache_read_tokens: toNonNegIntOrNull(usagePartial.cache_read_tokens) ?? 0,
      cache_write_tokens: toNonNegIntOrNull(usagePartial.cache_write_tokens) ?? 0,
      usage_reported: Boolean(usagePartial.usage_reported),
      estimated_stream_chunks: toNonNegIntOrNull(usagePartial.estimated_stream_chunks) ?? Math.max(0, Math.trunc(Number(chunksReceived || 0))),
    }
    : {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      usage_reported: false,
      estimated_stream_chunks: Math.max(0, Math.trunc(Number(chunksReceived || 0))),
    };

  const nowIso = endedAt || new Date().toISOString();
  const safeHost = sanitizeHostInput(providerHost);
  const resolvedTurnsStarted = inferenceTurnsStarted === undefined
    ? Math.max(0, Math.trunc(Number(turnIndex || 0)))
    : toNonNegIntOrNull(inferenceTurnsStarted);

  return {
    schema_version: INFERENCE_TRACE_SCHEMA_VERSION,
    component: String(component),
    source_file: String(sourceFile),
    provider: provider ? String(provider) : null,
    provider_host: safeHost,
    model: model ? String(model) : null,
    task_id: taskId ? String(taskId) : null,
    account_id: accountId ? String(accountId) : null,
    phase: String(phase || TRACE_PHASES.CONNECT),
    turn_index: Math.max(0, Math.trunc(Number(turnIndex || 0))),
    attempt: Math.max(0, Math.trunc(Number(attempt || 0))),
    started_at: startedAt || nowIso,
    turn_started_at: turnStartedAt || startedAt || nowIso,
    ended_at: nowIso,
    elapsed_ms: Math.max(0, Math.round(Number(elapsedMs || 0))),
    turn_elapsed_ms: turnElapsedMs !== null && Number.isFinite(Number(turnElapsedMs))
      ? Math.max(0, Math.round(Number(turnElapsedMs)))
      : Math.max(0, Math.round(Number(elapsedMs || 0))),
    timeout_ms: toPositiveIntOrNull(timeoutMs),
    timeout_source: timeoutSource ? String(timeoutSource) : null,
    timeouts: timeouts && typeof timeouts === 'object' ? { ...timeouts } : null,
    streaming: Boolean(streaming),
    ttfb_ms: toNonNegIntOrNull(ttfbMs),
    first_token_ms: toNonNegIntOrNull(firstTokenMs),
    chunks_received: Math.max(0, Math.trunc(Number(chunksReceived || 0))),
    total_chunks_received: toNonNegIntOrNull(totalChunksReceived) ?? Math.max(0, Math.trunc(Number(chunksReceived || 0))),
    last_chunk_age_ms: toNonNegIntOrNull(lastChunkAgeMs),
    http_status: toHttpStatusOrNull(httpStatus),
    prompt_chars: Math.max(0, Math.trunc(Number(promptChars || 0))),
    abort_origin: abortOrigin && VALID_ABORT_ORIGINS.has(abortOrigin) ? abortOrigin : null,
    error_code: errorCode ? String(errorCode) : null,
    error_message: errorMessage ? clampBoundedRedacted(String(errorMessage), MAX_ERROR_MESSAGE_CHARS) : null,
    partial_text: clampBoundedRedacted(rawPartialText, MAX_PARTIAL_TEXT_CHARS),
    partial_text_chars: rawPartialText.length,
    partial_reasoning: clampBoundedRedacted(rawPartialReasoning, MAX_PARTIAL_REASONING_CHARS),
    tools_executed: safeTools,
    inference_turns_started: resolvedTurnsStarted,
    inference_turns_completed: inferenceTurnsCompleted === undefined
      ? 0
      : toNonNegIntOrNull(inferenceTurnsCompleted),
    usage_partial: safeUsage,
    attempts_history: Array.isArray(attemptsHistory) ? attemptsHistory.slice(-20) : [],
    ...(collectedEventsCount !== null ? { collected_events_count: Math.max(0, Math.trunc(Number(collectedEventsCount || 0))) } : {}),
  };
}

export function summarizeCollectedEvents(collected = {}, { provider = null, model = null } = {}) {
  const events = Array.isArray(collected.events) ? collected.events : [];
  const toolCalls = [];
  const boundedEvents = [];
  for (const ev of events.slice(-40)) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'tool_call') {
      toolCalls.push({
        id: ev.id || null,
        name: String(ev.name || 'unknown'),
      });
      boundedEvents.push({ type: 'tool_call', id: ev.id || null, name: String(ev.name || 'unknown') });
    } else if (ev.type === 'text') {
      const txt = String(ev.text || '');
      boundedEvents.push({
        type: 'text',
        chars: txt.length,
        excerpt: clampBoundedRedacted(txt, 240),
      });
    } else if (ev.type === 'usage') {
      boundedEvents.push({ type: 'usage', usage: ev.usage || null });
    } else if (ev.type === 'inference_trace') {
      boundedEvents.push({
        type: 'inference_trace',
        turn_index: ev.trace?.turn_index ?? null,
        phase: ev.trace?.phase ?? null,
        chunks_received: ev.trace?.chunks_received ?? 0,
        elapsed_ms: ev.trace?.elapsed_ms ?? 0,
      });
    } else {
      boundedEvents.push({ type: String(ev.type || 'unknown') });
    }
  }

  const rawText = typeof collected.text === 'string' ? collected.text : '';
  return {
    provider: provider ? String(provider) : null,
    model: model ? String(model) : null,
    account_id: collected.accountId || null,
    partial_events_count: events.length,
    partial_events: boundedEvents,
    partial_text: clampBoundedRedacted(rawText, MAX_PARTIAL_TEXT_CHARS),
    partial_text_chars: rawText.length,
    tool_calls: toolCalls,
    usage_partial: collected.usage || null,
  };
}

export function wrapErrorWithTrace(err, {
  trace = null,
  collectedPartial = null,
  signal = null,
  fallbackCode = ERROR_CODES.PROVIDER_SERVER_ERROR,
  fallbackStatus = 500,
  fallbackContext = {},
} = {}) {
  const abortInfo = extractAbortInfo(signal, err);

  let gwErr;
  if (err instanceof GatewayError) {
    gwErr = err;
  } else if (abortInfo.is_abort) {
    const status = abortInfo.abort_origin === ABORT_ORIGINS.CALLER_CANCEL ? 499 : 504;
    gwErr = new GatewayError(
      ERROR_CODES.PROVIDER_ABORTED,
      abortInfo.message || 'Operación abortada.',
      {
        status,
        retryable: false,
        detail: {
          abort_origin: abortInfo.abort_origin,
          ...(abortInfo.timeout_ms ? { timeout_ms: abortInfo.timeout_ms } : {}),
          ...(abortInfo.timeout_source ? { timeout_source: abortInfo.timeout_source } : {}),
        },
        cause: err,
      }
    );
  } else {
    gwErr = new GatewayError(
      fallbackCode,
      redactMotherPromptMarkers(safeErrorMessage(err)).slice(0, MAX_ERROR_MESSAGE_CHARS),
      {
        status: fallbackStatus,
        retryable: false,
        detail: {},
        cause: err,
      }
    );
  }

  const wasAlreadyGatewayError = err instanceof GatewayError;
  const existingDetail = (gwErr.detail && typeof gwErr.detail === 'object') ? { ...gwErr.detail } : {};
  let effectiveTrace = trace || existingDetail.failure_trace || null;

  const preExistingHttpStatus = toHttpStatusOrNull(existingDetail.http_status)
    ?? (wasAlreadyGatewayError && gwErr.code !== ERROR_CODES.PROVIDER_ABORTED && gwErr.status !== 499
      ? toHttpStatusOrNull(gwErr.status)
      : null);

  if (!effectiveTrace) {
    const effectiveOrigin = existingDetail.abort_origin
      || abortInfo.abort_origin
      || (gwErr.code === ERROR_CODES.PROVIDER_ABORTED
        ? ABORT_ORIGINS.CALLER_CANCEL
        : (preExistingHttpStatus !== null
          ? classifyHttpAbortOrigin(preExistingHttpStatus, gwErr.message, fallbackContext.providerHost || '')
          : ABORT_ORIGINS.NETWORK));
    effectiveTrace = buildInferenceTrace({
      component: fallbackContext.component || 'gateway:executeThroughPool',
      sourceFile: fallbackContext.sourceFile || 'src/gateway/server.mjs',
      provider: fallbackContext.provider || collectedPartial?.provider || null,
      providerHost: fallbackContext.providerHost || null,
      model: fallbackContext.model || collectedPartial?.model || null,
      taskId: fallbackContext.taskId || null,
      accountId: collectedPartial?.account_id || null,
      phase: fallbackContext.phase || TRACE_PHASES.STREAMING,
      turnIndex: fallbackContext.turnIndex ?? 1,
      attempt: fallbackContext.attempt ?? 1,
      startedAt: fallbackContext.startedAt || null,
      elapsedMs: fallbackContext.elapsedMs ?? 0,
      timeoutMs: fallbackContext.timeoutMs ?? abortInfo.timeout_ms ?? null,
      timeoutSource: fallbackContext.timeoutSource ?? abortInfo.timeout_source ?? null,
      streaming: Boolean(fallbackContext.streaming),
      promptChars: fallbackContext.promptChars ?? 0,
      httpStatus: preExistingHttpStatus,
      abortOrigin: effectiveOrigin,
      errorCode: gwErr.code,
      errorMessage: gwErr.message,
      partialText: collectedPartial?.partial_text || '',
      toolsExecuted: (collectedPartial?.tool_calls || []).map((tc) => ({ name: tc.name, ok: null })),
      inferenceTurnsStarted: fallbackContext.inferenceTurnsStarted ?? null,
      usagePartial: collectedPartial?.usage_partial
        ? { ...collectedPartial.usage_partial, usage_reported: true }
        : { usage_reported: false },
      collectedEventsCount: collectedPartial?.partial_events_count ?? 0,
    });
  } else if (collectedPartial) {
    effectiveTrace = {
      ...effectiveTrace,
      account_id: effectiveTrace.account_id || collectedPartial.account_id || null,
      collected_events_count: collectedPartial.partial_events_count,
      ...(effectiveTrace.partial_text ? {} : (collectedPartial.partial_text ? {
        partial_text: collectedPartial.partial_text,
        partial_text_chars: collectedPartial.partial_text_chars,
      } : {})),
    };
  }

  existingDetail.failure_trace = effectiveTrace;
  if (!existingDetail.abort_origin && effectiveTrace?.abort_origin) {
    existingDetail.abort_origin = effectiveTrace.abort_origin;
  }
  if (existingDetail.http_status === undefined && effectiveTrace?.http_status !== undefined) {
    existingDetail.http_status = effectiveTrace.http_status;
  }
  if (collectedPartial) {
    existingDetail.collected_partial = collectedPartial;
  }
  gwErr.detail = existingDetail;
  return gwErr;
}
