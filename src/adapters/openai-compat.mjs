/**
 * src/adapters/openai-compat.mjs — `GenericOpenAICompatAdapter` (Paso 072):
 * Ollama local, OpenRouter, vLLM, LM Studio, DeepSeek API y gateways compatibles OpenAI.
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-llm-pi-ai/src/discovery.ts: buildListingUrl preservando subrutas de prefijo
 *     + readBoundedText con tope duro de 4 MiB para evitar OOM en endpoints mal configurados.
 * Implementado bajo gobernanza INAGATE.
 */

import fs from 'node:fs';
import { GatewayError, ERROR_CODES, safeErrorMessage } from '../errors.mjs';
import {
  MAX_LIVE_FILE_CONTENT_CHARS,
  MAX_LIVE_FILE_DIFF_CHARS,
  buildFileChangeRecord,
} from '../visor/diff-utils.mjs';
import {
  ABORT_ORIGINS,
  DEFAULT_ADAPTER_TIMEOUTS,
  MAX_DISCOVERY_RESPONSE_BYTES,
  ProviderAdapter,
  TRACE_PHASES,
  buildInferenceTrace,
  buildListingUrl,
  classifyHttpAbortOrigin,
  classifyProviderError,
  createAbortReason,
  enforceAdapterStreamContract,
  extractAbortInfo,
  extractSafeHost,
  readBoundedText,
  redactMotherPromptMarkers,
} from './base.mjs';
import {
  DELEGATION_TOOL_NAMES,
  LOCAL_AGENT_SYSTEM_PROMPT,
  executeLocalTool,
  parseFallbackXmlToolCalls,
  resolveInsideCwd,
  runHarnessVerification,
  selectWorkspaceTools,
  verifyCandidateClosure,
} from './local-tools.mjs';

/**
 * Extrae el valor parcial de un campo string dentro de JSON de argumentos de tool call
 * mientras aún se está streameando token por token (sin requerir JSON cerrado).
 */
export function extractPartialJsonStringField(rawArgs = '', fieldName = '') {
  if (!rawArgs || !fieldName) return null;
  const escapedKey = fieldName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`"${escapedKey}"\\s*:\\s*"`);
  const m = re.exec(String(rawArgs));
  if (!m) return null;
  let i = m.index + m[0].length;
  const s = String(rawArgs);
  let out = '';
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') return out;
    if (ch === '\\') {
      if (i + 1 >= s.length) break; // escape incompleto al final del chunk
      const nx = s[i + 1];
      if (nx === 'n') { out += '\n'; i += 2; continue; }
      if (nx === 'r') { out += '\r'; i += 2; continue; }
      if (nx === 't') { out += '\t'; i += 2; continue; }
      if (nx === '"' || nx === '\\' || nx === '/') { out += nx; i += 2; continue; }
      if (nx === 'b') { out += '\b'; i += 2; continue; }
      if (nx === 'f') { out += '\f'; i += 2; continue; }
      if (nx === 'u') {
        if (i + 6 > s.length) break; // \uXXXX incompleto al final del chunk
        const hex = s.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 6;
          continue;
        }
      }
      out += nx;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractThinkAndText(rawContent = '', explicitReasoning = '') {
  const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
  const openThinkMatch = !thinkMatch ? rawContent.match(/<think>([\s\S]*)$/i) : null;
  const tagReasoning = thinkMatch ? thinkMatch[1] : (openThinkMatch ? openThinkMatch[1] : '');
  const reasoning = String(explicitReasoning || tagReasoning || '').trim();
  const text = thinkMatch
    ? rawContent.replace(/<think>[\s\S]*?<\/think>/i, '').trim()
    : (openThinkMatch ? rawContent.replace(/<think>[\s\S]*$/i, '').trim() : rawContent);
  return { reasoning, text };
}

export const RETRYABLE_TUNNEL_STATUS = new Set([502, 503, 504, 524]);

/**
 * Perfil de proveedor LOCAL (Ollama/T4, mejora banca 14B 2026-12-22): el
 * arranque en frío y el think previo al primer token no caben en los
 * defaults pensados para APIs remotas (120s/45s).
 */
export const LOCAL_PROVIDER_TIMEOUT_PROFILE = Object.freeze({
  firstTokenMs: 300_000,
  idleMs: 120_000,
});

export const LOCAL_PROVIDER_REQUIRED_NUM_CTX = 16384;
export const LOCAL_PROVIDER_KEEP_ALIVE = '30m';
export const MAX_TOOL_MESSAGE_CHARS = 10_000;
export const DEFAULT_MAX_CONTEXT_CHARS = 44_000;

export function deriveOllamaOrigin(baseUrl) {
  const clean = String(baseUrl || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  return clean.replace(/\/v1$/i, '');
}

function matchOllamaPsModel(models, targetModel) {
  if (!Array.isArray(models) || !targetModel) return null;
  const norm = String(targetModel).trim().toLowerCase();
  const withLatest = norm.includes(':') ? norm : `${norm}:latest`;
  for (const m of models) {
    const n1 = String(m?.name || '').trim().toLowerCase();
    const n2 = String(m?.model || '').trim().toLowerCase();
    if (n1 === norm || n2 === norm || n1 === withLatest || n2 === withLatest) {
      const ctx = Number(m?.context_length);
      return {
        name: m?.name || m?.model || targetModel,
        context_length: Number.isFinite(ctx) && ctx > 0 ? Math.trunc(ctx) : null,
        size_vram: Number.isFinite(Number(m?.size_vram)) ? Number(m.size_vram) : null,
        expires_at: m?.expires_at || null,
      };
    }
  }
  return null;
}

export async function probeOllamaPs({
  baseUrl,
  model = null,
  timeoutMs = 8000,
  fetchFn = globalThis.fetch,
  headers = {},
} = {}) {
  const origin = deriveOllamaOrigin(baseUrl);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(200, Number(timeoutMs) || 8000));
  timer.unref?.();
  try {
    const res = await fetchFn(`${origin}/api/ps`, {
      method: 'GET',
      headers,
      signal: ac.signal,
    });
    if (res.status === 530) {
      await res.text().catch(() => '');
      return { isOllama: null, status: 530, tunnelDown: true, models: [], match: null, error: 'HTTP 530: túnel/origen caído' };
    }
    if (res.status === 404 || res.status === 405) {
      await res.text().catch(() => '');
      return { isOllama: false, status: res.status, tunnelDown: false, models: [], match: null };
    }
    const raw = await res.text().catch(() => '');
    if (!res.ok) {
      return { isOllama: null, status: res.status, tunnelDown: false, models: [], match: null, error: summarizeHttpErrorBody(res.status, raw) };
    }
    let parsed = null;
    try { parsed = JSON.parse(raw); } catch { parsed = null; }
    if (!parsed || !Array.isArray(parsed.models)) {
      return { isOllama: false, status: res.status, tunnelDown: false, models: [], match: null };
    }
    return {
      isOllama: true,
      status: res.status,
      tunnelDown: false,
      models: parsed.models,
      match: model ? matchOllamaPsModel(parsed.models, model) : null,
    };
  } catch (err) {
    return { isOllama: null, status: null, tunnelDown: false, models: [], match: null, error: safeErrorMessage(err) };
  } finally {
    clearTimeout(timer);
  }
}

export function formatBoundedToolContent(result, maxChars = MAX_TOOL_MESSAGE_CHARS) {
  const serialized = typeof result === 'string' ? result : JSON.stringify(result);
  if (serialized.length <= maxChars) return serialized;
  const suffix = '...[recortado_al_ingresar]';
  return `${serialized.slice(0, Math.max(0, maxChars - suffix.length))}${suffix}`;
}

/**
 * Preservación estricta del prefijo KV cache (fix P0 latencia 14B):
 *  - Nunca mutar retrospectivamente mensajes históricos `role=tool` en régimen
 *    normal: cada cambio en `msgs[0..N-2]` invalida el prefijo KV en llama.cpp
 *    y fuerza re-prefill completo (+6-8s/turno).
 *  - Si el total entra en `maxContextChars`, devuelve `msgs` intacto.
 *  - Ante desborde real, primero recorta SOLO la cola recién agregada (no cacheada)
 *    manteniendo intacto `[0..N-2]`; solo como último recurso inserta un resumen
 *    intermedio preservando siempre `headCount` (system + consigna inicial).
 */
export function compactMessagesWindow(msgs, { maxContextChars = DEFAULT_MAX_CONTEXT_CHARS, headCount = 2 } = {}) {
  if (!Array.isArray(msgs) || msgs.length === 0) return msgs;
  const measureMsg = (m) => {
    let n = typeof m?.content === 'string' ? m.content.length : 0;
    if (Array.isArray(m?.tool_calls)) {
      for (const tc of m.tool_calls) {
        n += String(tc?.function?.name || '').length + String(tc?.function?.arguments || '').length;
      }
    }
    return n;
  };
  const totalChars = msgs.reduce((sum, m) => sum + measureMsg(m), 0);
  if (totalChars <= maxContextChars) return msgs;

  const lastIdx = msgs.length - 1;
  if (lastIdx >= headCount && msgs[lastIdx]?.role === 'tool' && typeof msgs[lastIdx].content === 'string') {
    const prefixChars = totalChars - msgs[lastIdx].content.length;
    const budgetForTail = Math.max(800, maxContextChars - prefixChars);
    if (msgs[lastIdx].content.length > budgetForTail) {
      const suffix = '...[cola_compactada_kv]';
      const trimmed = `${msgs[lastIdx].content.slice(0, Math.max(0, budgetForTail - suffix.length))}${suffix}`;
      if (prefixChars + trimmed.length <= maxContextChars) {
        return msgs.slice(0, lastIdx).concat([{ ...msgs[lastIdx], content: trimmed }]);
      }
    }
  }

  const keepHead = Math.min(headCount, msgs.length);
  const keepTailCount = Math.min(4, Math.max(1, msgs.length - keepHead));
  const tailStart = msgs.length - keepTailCount;
  if (tailStart <= keepHead) return msgs;
  const dropped = msgs.slice(keepHead, tailStart);
  const droppedTools = dropped
    .filter((m) => m.role === 'assistant' && Array.isArray(m.tool_calls))
    .flatMap((m) => m.tool_calls.map((tc) => tc.function?.name).filter(Boolean));
  const summaryMsg = {
    role: 'user',
    content: `[RESUMEN DE CONTEXTO] Se compactaron ${dropped.length} mensajes intermedios para respetar el límite de contexto (tools previas: ${droppedTools.length ? [...new Set(droppedTools)].join(', ') : 'ninguna'}). Continuá desde el estado actual sin reabrir pasos completados.`,
  };
  return [
    ...msgs.slice(0, keepHead),
    summaryMsg,
    ...msgs.slice(tailStart),
  ];
}

/**
 * Compuerta C5 (prefijo inmutable para no romper KV cache):
 * verifica byte-a-byte que los mensajes históricos enviados en un turno previo
 * (`prevMessages[0..checkLen-1]`) no fueron mutados retrospectivamente en `nextMessages`.
 */
export function assertImmutableMessagePrefix(prevMessages, nextMessages, { allowTailTrim = false } = {}) {
  if (!Array.isArray(prevMessages) || prevMessages.length === 0) {
    return { ok: true, checked: 0 };
  }
  if (!Array.isArray(nextMessages) || nextMessages.length < prevMessages.length) {
    throw new GatewayError(
      ERROR_CODES.KV_PREFIX_MUTATED,
      `Prefijo KV truncado o acortado (${prevMessages.length} -> ${Array.isArray(nextMessages) ? nextMessages.length : 0}).`,
      { status: 500, detail: { prev_length: prevMessages.length, next_length: Array.isArray(nextMessages) ? nextMessages.length : 0 } }
    );
  }
  const checkLen = allowTailTrim ? Math.max(0, prevMessages.length - 1) : prevMessages.length;
  for (let i = 0; i < checkLen; i++) {
    const a = JSON.stringify(prevMessages[i]);
    const b = JSON.stringify(nextMessages[i]);
    if (a !== b) {
      throw new GatewayError(
        ERROR_CODES.KV_PREFIX_MUTATED,
        `Mutación retroactiva detectada en prefijo KV en índice ${i} (role=${prevMessages[i]?.role || 'unknown'}).`,
        { status: 500, detail: { mutated_index: i, role: prevMessages[i]?.role || null } }
      );
    }
  }
  return { ok: true, checked: checkLen };
}

/**
 * Compuerta C10 (presupuesto multi-eje en corrida: reloj ∪ tokens ∪ turnos):
 * calcula la fracción consumida más alta entre los tres ejes para que ni
 * `maxTotalTokens` (100k) ni `maxTurns` pasen inadvertidos bajo techos largos de 30 min.
 */
export function computeBudgetProgress({
  elapsedMs = 0,
  totalTimeoutMs = 0,
  tokensUsed = 0,
  maxTotalTokens = 0,
  turn = 1,
  maxTurns = 12,
} = {}) {
  const timeFraction = totalTimeoutMs > 0 ? Math.max(0, elapsedMs) / totalTimeoutMs : 0;
  const tokenFraction = maxTotalTokens > 0 ? Math.max(0, tokensUsed) / maxTotalTokens : 0;
  const turnFraction = maxTurns > 0 ? Math.max(0, turn - 1) / maxTurns : 0;
  const peakFraction = Math.max(timeFraction, tokenFraction, turnFraction);
  let dominantAxis = 'turns';
  if (tokenFraction > 0 && tokenFraction >= timeFraction && tokenFraction >= turnFraction) {
    dominantAxis = 'tokens';
  } else if (timeFraction > 0 && timeFraction >= turnFraction) {
    dominantAxis = 'clock';
  }
  return {
    timeFraction,
    tokenFraction,
    turnFraction,
    peakFraction,
    dominantAxis,
  };
}

/**
 * Compuerta C6 + C10 (checkpoint sin chocar con verificación):
 * decide determinísticamente si debe omitirse el reintento de verificación para
 * preservar entrega parcial verificable cuando el checkpoint 70% o cualquiera
 * de los ejes (reloj, tokens, turnos) están agotados.
 */
export function shouldSkipVerificationRetry({
  checkpointSignaled = false,
  elapsedMs = 0,
  totalTimeoutMs = 0,
  tokensUsed = 0,
  maxTotalTokens = 0,
  turn = 1,
  maxTurns = 12,
} = {}) {
  const progress = computeBudgetProgress({
    elapsedMs,
    totalTimeoutMs,
    tokensUsed,
    maxTotalTokens,
    turn,
    maxTurns,
  });
  const closeBudgetFraction = progress.peakFraction;
  const lowClockRemaining = totalTimeoutMs > 0
    && (totalTimeoutMs - elapsedMs) <= Math.min(60_000, totalTimeoutMs * 0.25);
  if (checkpointSignaled) {
    return { skip: true, reason: 'budget_checkpoint_70', closeBudgetFraction, lowClockRemaining, dominantAxis: progress.dominantAxis };
  }
  if (progress.tokenFraction >= 0.7) {
    return { skip: true, reason: 'budget_tokens_70', closeBudgetFraction, lowClockRemaining, dominantAxis: 'tokens' };
  }
  if (progress.timeFraction >= 0.7) {
    return { skip: true, reason: 'budget_fraction_70', closeBudgetFraction, lowClockRemaining, dominantAxis: 'clock' };
  }
  if (maxTurns > 0 && turn >= maxTurns) {
    return { skip: true, reason: 'budget_turns_exhausted', closeBudgetFraction, lowClockRemaining, dominantAxis: 'turns' };
  }
  if (lowClockRemaining) {
    return { skip: true, reason: 'low_clock_remaining', closeBudgetFraction, lowClockRemaining, dominantAxis: 'clock' };
  }
  return { skip: false, reason: null, closeBudgetFraction, lowClockRemaining, dominantAxis: progress.dominantAxis };
}

/**
 * Compuerta C12 (C8 fail-closed sin bypass por maxTurns ni EMPTY_RESPONSE):
 * rechaza cualquier resultado que reporte `verification_ok=true` habiendo salido
 * con texto vacío o sin ejecutar la verificación del harness cuando había `verifyCommand`.
 */
export function assertPreClosureVerificationNotBypassed({
  enableTools = true,
  finalText = '',
  verificationOk = false,
  harnessVerification = null,
  verifyCommand = null,
} = {}) {
  if (!enableTools) return { ok: true, skipped: true };
  if (verificationOk === true && String(finalText || '').trim().length === 0) {
    throw new GatewayError(
      ERROR_CODES.VERIFICATION_BYPASSED,
      'Bypass de verificación C8 detectado: verification_ok=true con respuesta final vacía.',
      { status: 500, detail: { reason: 'empty_final_text' } }
    );
  }
  if (verificationOk === true && verifyCommand && !(harnessVerification && harnessVerification.ran === true && harnessVerification.ok === true)) {
    throw new GatewayError(
      ERROR_CODES.VERIFICATION_BYPASSED,
      `Bypass de verificación C8 detectado: verification_ok=true sin ejecución verde de verifyCommand (${verifyCommand}).`,
      { status: 500, detail: { reason: 'missing_harness_verification', verify_command: verifyCommand } }
    );
  }
  return { ok: true };
}

/**
 * Valida que no haya existido colisión entre checkpoint 70% / reloj bajo y reintentos de verificación.
 */
export function assertNoCheckpointVerificationCollision({
  checkpointSignaled = false,
  verificationRetriesAfterCheckpoint = 0,
  verificationRetrySkippedReason = null,
  verificationOk = true,
} = {}) {
  if (checkpointSignaled && Number(verificationRetriesAfterCheckpoint) > 0) {
    throw new GatewayError(
      ERROR_CODES.CHECKPOINT_VERIFICATION_COLLISION,
      `Colisión detectada: se lanzaron ${verificationRetriesAfterCheckpoint} reintento(s) de verificación tras activar checkpoint 70%.`,
      { status: 500, detail: { checkpoint_signaled: true, retries_after_checkpoint: verificationRetriesAfterCheckpoint } }
    );
  }
  if (checkpointSignaled && !verificationOk && !verificationRetrySkippedReason) {
    throw new GatewayError(
      ERROR_CODES.CHECKPOINT_VERIFICATION_COLLISION,
      'Checkpoint 70% activo con verificación fallida sin motivo explícito de omisión de reintento.',
      { status: 500, detail: { checkpoint_signaled: true, verification_ok: false } }
    );
  }
  return { ok: true, checkpoint_signaled: Boolean(checkpointSignaled), skipped_reason: verificationRetrySkippedReason };
}

export const DEFAULT_OPENAI_COMPAT_TIMEOUTS = Object.freeze({
  totalMs: Number(process.env.INAGATE_OPENAI_COMPAT_TIMEOUT_MS || DEFAULT_ADAPTER_TIMEOUTS.TOTAL_MS),
  firstTokenMs: Number(process.env.INAGATE_FIRST_TOKEN_TIMEOUT_MS || DEFAULT_ADAPTER_TIMEOUTS.FIRST_TOKEN_MS),
  idleMs: Number(process.env.INAGATE_IDLE_TIMEOUT_MS || DEFAULT_ADAPTER_TIMEOUTS.IDLE_MS),
});

function resolveTimeoutSetting(reqVal, reqSource, ctorVal, envVal, defaultVal) {
  if (reqVal === null || reqVal === 0) {
    return { ms: 0, source: reqSource || 'request_disabled' };
  }
  if (reqVal !== undefined && Number.isFinite(Number(reqVal)) && Number(reqVal) > 0) {
    return { ms: Math.max(1, Math.round(Number(reqVal))), source: reqSource || 'request_option' };
  }
  if (ctorVal === null || ctorVal === 0) {
    return { ms: 0, source: 'adapter_disabled' };
  }
  if (ctorVal !== undefined && Number.isFinite(Number(ctorVal)) && Number(ctorVal) > 0) {
    return { ms: Math.max(1, Math.round(Number(ctorVal))), source: 'adapter_config' };
  }
  if (envVal && Number.isFinite(Number(envVal)) && Number(envVal) > 0) {
    return { ms: Math.max(1, Math.round(Number(envVal))), source: 'env' };
  }
  return { ms: defaultVal, source: 'adapter_default' };
}

export function resolveCompatTimeouts(request = {}, adapter = {}) {
  const localProfile = request.localProfile === true || request.providerProfile === 'local';
  const totalCfg = resolveTimeoutSetting(
    request.timeoutMs, request.timeoutSource, adapter.timeoutMs,
    process.env.INAGATE_OPENAI_COMPAT_TIMEOUT_MS, DEFAULT_ADAPTER_TIMEOUTS.TOTAL_MS
  );
  const firstTokenCfg = (localProfile && request.firstTokenTimeoutMs === undefined && adapter.firstTokenTimeoutMs === undefined && !process.env.INAGATE_FIRST_TOKEN_TIMEOUT_MS)
    ? { ms: LOCAL_PROVIDER_TIMEOUT_PROFILE.firstTokenMs, source: 'local_profile_default' }
    : resolveTimeoutSetting(
      request.firstTokenTimeoutMs, request.firstTokenTimeoutSource, adapter.firstTokenTimeoutMs,
      process.env.INAGATE_FIRST_TOKEN_TIMEOUT_MS, DEFAULT_ADAPTER_TIMEOUTS.FIRST_TOKEN_MS
    );
  const idleCfg = (localProfile && request.idleTimeoutMs === undefined && adapter.idleTimeoutMs === undefined && !process.env.INAGATE_IDLE_TIMEOUT_MS)
    ? { ms: LOCAL_PROVIDER_TIMEOUT_PROFILE.idleMs, source: 'local_profile_default' }
    : resolveTimeoutSetting(
      request.idleTimeoutMs, request.idleTimeoutSource, adapter.idleTimeoutMs,
      process.env.INAGATE_IDLE_TIMEOUT_MS, DEFAULT_ADAPTER_TIMEOUTS.IDLE_MS
    );
  return { totalCfg, firstTokenCfg, idleCfg, localProfile };
}

function abortableDelay(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('This operation was aborted', 'AbortError'));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason || new DOMException('This operation was aborted', 'AbortError'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function consumeOpenAISseStream(res, { onChunk, onRawChunk = null }) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let rawContent = '';
  let explicitReasoning = '';
  let finishReason = 'stop';
  let responseModel = null;
  let usageObj = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  let usageReported = false;
  let streamedTokens = 0;
  const toolCallsByIndex = new Map();

  const handlePayloadLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data:')) return;
    const payloadStr = trimmed.slice(5).trim();
    if (!payloadStr || payloadStr === '[DONE]') return;
    let chunk;
    try {
      chunk = JSON.parse(payloadStr);
    } catch {
      return;
    }
    if (chunk.model) responseModel = chunk.model;
    if (chunk.usage) {
      usageReported = true;
      usageObj = {
        input_tokens: Number(chunk.usage.prompt_tokens || 0),
        output_tokens: Number(chunk.usage.completion_tokens || 0),
        cache_read_tokens: Number(chunk.usage.prompt_tokens_details?.cached_tokens || 0),
        cache_write_tokens: 0,
      };
    }
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta || {};
    const dReason = String(delta.reasoning_content || delta.reasoning || '');
    const dText = String(delta.content || '');
    if (dReason) explicitReasoning += dReason;
    if (dText) rawContent += dText;
    let sawToolDelta = false;
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number(tc.index ?? 0);
        const cur = toolCallsByIndex.get(idx) || { id: `call_${idx + 1}`, type: 'function', function: { name: '', arguments: '' } };
        if (tc.id) cur.id = tc.id;
        if (tc.type) cur.type = tc.type;
        if (tc.function?.name) { cur.function.name += tc.function.name; sawToolDelta = true; }
        if (tc.function?.arguments) { cur.function.arguments += tc.function.arguments; sawToolDelta = true; }
        toolCallsByIndex.set(idx, cur);
      }
    }
    const deltaOut = dReason || dText;
    if (deltaOut || sawToolDelta) {
      streamedTokens += 1;
      onChunk(deltaOut, {
        ...usageObj,
        output_tokens: usageObj.output_tokens || streamedTokens,
      }, {
        isToolDelta: !deltaOut && sawToolDelta,
        sawToolDelta,
        toolCalls: sawToolDelta ? Array.from(toolCallsByIndex.values()) : null,
        dText,
        dReason,
        usageReported,
        streamedTokens,
      });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (typeof onRawChunk === 'function') onRawChunk(value);
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handlePayloadLine(line);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const line of buffer.split('\n')) handlePayloadLine(line);
  }
  return {
    rawContent,
    explicitReasoning,
    toolCalls: Array.from(toolCallsByIndex.values()),
    usageObj,
    usageReported,
    streamedTokens,
    finishReason,
    responseModel,
  };
}

function summarizeHttpErrorBody(status, rawText = '') {
  const txt = String(rawText || '').trim();
  if (status === 530 || /error code:\s*1033|cloudflare/i.test(txt) && status >= 520) {
    return `HTTP ${status}: Túnel Cloudflare desconectado o timeout en origen (${status === 530 ? '1033 origen caído' : 'idle/524'})`;
  }
  if (/^<!doctype\s+html/i.test(txt) || /^<html/i.test(txt)) {
    const title = txt.match(/<title>([^<]+)<\/title>/i)?.[1]?.trim();
    return `HTTP ${status}${title ? `: ${title}` : ' (respuesta HTML de proxy/túnel)'}`;
  }
  return txt.slice(0, 260);
}

export class GenericOpenAICompatAdapter extends ProviderAdapter {
  constructor({
    id = 'openai_compat',
    label = 'OpenAI-Compatible (Ollama / OpenRouter / vLLM / DeepSeek)',
    baseUrl = process.env.INAGATE_OPENAI_COMPAT_URL || 'http://127.0.0.1:11434/v1',
    credentialStore = null,
    fetchFn = globalThis.fetch,
    maxDiscoveryBytes = MAX_DISCOVERY_RESPONSE_BYTES,
    timeoutMs = undefined,
    firstTokenTimeoutMs = undefined,
    idleTimeoutMs = undefined,
    retryDelayMs = 3000,
  } = {}) {
    super({
      id,
      label,
      supportedModes: ['api'],
      supportedEfforts: ['low', 'medium', 'high'],
    });
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.credentialStore = credentialStore;
    this.fetchFn = fetchFn;
    this.maxDiscoveryBytes = maxDiscoveryBytes;
    this.timeoutMs = timeoutMs;
    this.firstTokenTimeoutMs = firstTokenTimeoutMs;
    this.idleTimeoutMs = idleTimeoutMs;
    this.retryDelayMs = Number.isFinite(Number(retryDelayMs)) && Number(retryDelayMs) >= 0 ? Number(retryDelayMs) : 3000;
  }

  _resolveApiKey(request = {}) {
    if (request.apiKey) return request.apiKey;
    const key = request.account?.credentialKey || `${this.id}/default`;
    const rec = this.credentialStore?.resolve(key);
    return rec?.apiKey || rec?.token || null;
  }

  async detect({ baseUrl = null, signal = undefined } = {}) {
    const target = String(baseUrl || this.baseUrl).replace(/\/+$/, '');
    try {
      const models = await this.listModels({ baseUrl: target, signal });
      return {
        provider: this.id,
        available: true,
        modes: ['api'],
        baseUrl: target,
        modelCount: models.length,
      };
    } catch (err) {
      return {
        provider: this.id,
        available: false,
        modes: [],
        baseUrl: target,
        reason: err.code || err.message,
      };
    }
  }

  async authenticate({ apiKey = '', baseUrl = null, accountId = 'default', ownerId = 'default' } = {}) {
    if (!this.credentialStore) {
      throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'credentialStore requerido.', { status: 400 });
    }
    return this.credentialStore.set(`${this.id}/${accountId}`, {
      kind: 'openai-compat',
      provider: this.id,
      owner_id: ownerId,
      baseUrl: baseUrl || this.baseUrl,
      apiKey,
    });
  }

  async listModels({ apiKey = null, baseUrl = null, signal = undefined } = {}) {
    const key = apiKey || this._resolveApiKey();
    const url = buildListingUrl(baseUrl || this.baseUrl, 'openai-completions');
    const headers = key ? { Authorization: `Bearer ${key}` } : {};
    const res = await this.fetchFn(url, { method: 'GET', headers, signal });
    if (!res.ok) {
      throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
    }
    const bodyText = await readBoundedText(res, this.maxDiscoveryBytes);
    const parsed = JSON.parse(bodyText);
    const rows = Array.isArray(parsed.data) ? parsed.data : (Array.isArray(parsed.models) ? parsed.models : []);
    return rows.map((m) => ({
      id: m.id || m.name,
      name: m.display_name || m.name || m.id,
      contextWindow: m.context_window || m.context_length || m.limit?.context || undefined,
      maxOutputTokens: m.max_output_tokens || m.top_provider?.max_completion_tokens || m.limit?.output || undefined,
      provider: this.id,
    })).filter((m) => Boolean(m.id));
  }

  /**
   * Warm-up resiliente a túnel Cloudflare (fix P0 latencia 14B):
   *  1) Verifica `/api/ps` (0.5s): si el modelo ya está en VRAM, retorna de inmediato con `context_length` real.
   *  2) Si es Ollama y no está cargado, dispara precarga nativa `POST /api/generate` (`prompt:""`, `keep_alive`)
   *     acotada bajo el corte de ~100s del quick tunnel, y si hay 524/timeout espera con polling a `/api/ps`.
   *  3) Nunca usa `stream: false` contra `/chat/completions`; si el backend no es Ollama, usa `stream: true`
   *     con `max_tokens: 1` sin tocar `reasoning_effort`.
   */
  async warmUp({
    model = null,
    baseUrl = null,
    timeoutMs = 180_000,
    keepAlive = LOCAL_PROVIDER_KEEP_ALIVE,
    pollIntervalMs = 3000,
    preloadTimeoutMs = 90_000,
    psTimeoutMs = 8000,
  } = {}) {
    const base = String(baseUrl || this.baseUrl).replace(/\/+$/, '');
    const origin = deriveOllamaOrigin(base);
    const targetModel = model || 'llama3.2';
    const started = Date.now();
    const totalBudgetMs = Math.max(1000, Number(timeoutMs) || 180_000);
    const remainingMs = () => Math.max(0, totalBudgetMs - (Date.now() - started));
    const key = this._resolveApiKey({});
    const authHeaders = key ? { Authorization: `Bearer ${key}` } : {};

    const ps1 = await probeOllamaPs({
      baseUrl: base,
      model: targetModel,
      timeoutMs: Math.min(psTimeoutMs, remainingMs() || 200),
      fetchFn: this.fetchFn,
      headers: authHeaders,
    });

    if (ps1.tunnelDown) {
      return {
        ok: false,
        status: ps1.status,
        strategy: 'ollama_ps',
        ollama_detected: null,
        already_loaded: false,
        context_length: null,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
        error: ps1.error,
      };
    }

    if (ps1.isOllama && ps1.match) {
      return {
        ok: true,
        status: 200,
        strategy: 'ollama_ps_already_loaded',
        ollama_detected: true,
        already_loaded: true,
        context_length: ps1.match.context_length,
        size_vram: ps1.match.size_vram,
        expires_at: ps1.match.expires_at,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
      };
    }

    if (ps1.isOllama) {
      let preloadStatus = null;
      let preloadTimedOut = false;
      let preloadErr = null;
      const preBudget = Math.min(preloadTimeoutMs, remainingMs());
      if (preBudget > 0) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), preBudget);
        timer.unref?.();
        try {
          const res = await this.fetchFn(`${origin}/api/generate`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders },
            body: JSON.stringify({ model: targetModel, prompt: '', keep_alive: keepAlive }),
            signal: ac.signal,
          });
          preloadStatus = res.status;
          await res.text().catch(() => '');
          if (res.status === 530) {
            return {
              ok: false,
              status: 530,
              strategy: 'ollama_native_preload',
              ollama_detected: true,
              already_loaded: false,
              context_length: null,
              keep_alive: keepAlive,
              elapsed_ms: Date.now() - started,
              model: targetModel,
              error: 'HTTP 530: origen/túnel caído durante precarga',
            };
          }
          if (res.ok) {
            const psAfter = await probeOllamaPs({
              baseUrl: base,
              model: targetModel,
              timeoutMs: Math.min(psTimeoutMs, Math.max(500, remainingMs())),
              fetchFn: this.fetchFn,
              headers: authHeaders,
            });
            return {
              ok: true,
              status: 200,
              strategy: 'ollama_native_preload',
              ollama_detected: true,
              already_loaded: false,
              context_length: psAfter.match?.context_length ?? null,
              size_vram: psAfter.match?.size_vram ?? null,
              expires_at: psAfter.match?.expires_at ?? null,
              keep_alive: keepAlive,
              elapsed_ms: Date.now() - started,
              model: targetModel,
            };
          }
          if (RETRYABLE_TUNNEL_STATUS.has(res.status)) {
            preloadTimedOut = true;
          } else {
            preloadErr = `HTTP ${res.status} en /api/generate`;
          }
        } catch (err) {
          preloadTimedOut = true;
          preloadErr = safeErrorMessage(err);
        } finally {
          clearTimeout(timer);
        }
      }

      if (preloadTimedOut) {
        const stepMs = Math.max(10, Number(pollIntervalMs) || 3000);
        while (remainingMs() > 0) {
          const psPoll = await probeOllamaPs({
            baseUrl: base,
            model: targetModel,
            timeoutMs: Math.min(psTimeoutMs, remainingMs()),
            fetchFn: this.fetchFn,
            headers: authHeaders,
          });
          if (psPoll.tunnelDown) {
            return {
              ok: false,
              status: 530,
              strategy: 'ollama_ps_poll_after_preload',
              ollama_detected: true,
              already_loaded: false,
              context_length: null,
              keep_alive: keepAlive,
              elapsed_ms: Date.now() - started,
              model: targetModel,
              error: psPoll.error,
            };
          }
          if (psPoll.isOllama && psPoll.match) {
            return {
              ok: true,
              status: 200,
              strategy: 'ollama_ps_poll_after_preload',
              ollama_detected: true,
              already_loaded: false,
              preload_timed_out: true,
              context_length: psPoll.match.context_length,
              size_vram: psPoll.match.size_vram,
              expires_at: psPoll.match.expires_at,
              keep_alive: keepAlive,
              elapsed_ms: Date.now() - started,
              model: targetModel,
            };
          }
          if (remainingMs() <= stepMs) break;
          await new Promise((r) => setTimeout(r, stepMs));
        }
      }

      return {
        ok: false,
        status: preloadStatus,
        strategy: preloadTimedOut ? 'ollama_ps_poll_timeout' : 'ollama_native_preload',
        ollama_detected: true,
        already_loaded: false,
        context_length: null,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
        error: preloadErr || 'modelo no apareció cargado en /api/ps',
      };
    }

    if (ps1.isOllama === null) {
      return {
        ok: false,
        status: ps1.status,
        strategy: 'ollama_ps',
        ollama_detected: null,
        already_loaded: false,
        context_length: null,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
        error: ps1.error || 'no se pudo consultar /api/ps',
      };
    }

    // Backend OpenAI-compat no-Ollama: stream=true (nunca stream=false) y sin alterar reasoning_effort.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(200, remainingMs() || 1000));
    timer.unref?.();
    try {
      const res = await this.fetchFn(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream, application/json',
          ...authHeaders,
        },
        body: JSON.stringify({
          model: targetModel,
          messages: [{ role: 'user', content: 'ok' }],
          max_tokens: 1,
          stream: true,
        }),
        signal: ac.signal,
      });
      if (res.ok && res.body?.getReader) {
        const reader = res.body.getReader();
        await reader.read().catch(() => {});
        await reader.cancel().catch(() => {});
      } else {
        await res.text().catch(() => '');
      }
      return {
        ok: res.ok,
        status: res.status,
        strategy: 'compat_stream_ping',
        ollama_detected: false,
        already_loaded: false,
        context_length: null,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
      };
    } catch (err) {
      return {
        ok: false,
        status: null,
        strategy: 'compat_stream_ping',
        ollama_detected: false,
        already_loaded: false,
        context_length: null,
        keep_alive: keepAlive,
        elapsed_ms: Date.now() - started,
        model: targetModel,
        error: safeErrorMessage(err),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `compat_${Date.now()}`;
    const controller = new AbortController();
    this._activeControllers.set(taskId, controller);

    const onOuterAbort = () => {
      const extInfo = extractAbortInfo(signal, null);
      controller.abort(createAbortReason(extInfo.abort_origin || ABORT_ORIGINS.CALLER_CANCEL, {
        message: extInfo.message || 'Ejecución cancelada por señal externa del llamador.',
        timeoutMs: extInfo.timeout_ms,
        timeoutSource: extInfo.timeout_source,
        source: extInfo.source || 'external_signal',
        taskId,
      }));
    };
    if (signal?.aborted) {
      onOuterAbort();
    } else {
      signal?.addEventListener('abort', onOuterAbort, { once: true });
    }

    const { totalCfg, firstTokenCfg, idleCfg, localProfile } = resolveCompatTimeouts(request, this);
    const effectiveKeepAlive = request.keepAlive !== undefined
      ? request.keepAlive
      : (localProfile ? LOCAL_PROVIDER_KEEP_ALIVE : null);
    const maxContextChars = Number.isFinite(Number(request.maxContextChars)) && Number(request.maxContextChars) > 0
      ? Number(request.maxContextChars)
      : DEFAULT_MAX_CONTEXT_CHARS;
    const wantStream = request.stream !== false;
    const timeoutsSummary = {
      total_ms: totalCfg.ms > 0 ? totalCfg.ms : null,
      total_source: totalCfg.source,
      first_token_ms: wantStream && firstTokenCfg.ms > 0 ? firstTokenCfg.ms : null,
      first_token_source: wantStream ? firstTokenCfg.source : 'not_applicable_non_stream',
      idle_ms: wantStream && idleCfg.ms > 0 ? idleCfg.ms : null,
      idle_source: wantStream ? idleCfg.source : 'not_applicable_non_stream',
    };

    const priorActiveElapsedMs = Math.max(0, Math.trunc(Number(request.priorActiveElapsedMs || 0)));
    const remainingTotalTimeoutMs = totalCfg.ms > 0
      ? Math.max(500, totalCfg.ms - priorActiveElapsedMs)
      : 0;
    const timeoutTimer = remainingTotalTimeoutMs > 0
      ? setTimeout(() => {
        controller.abort(createAbortReason(ABORT_ORIGINS.LOCAL_TOTAL_TIMEOUT, {
          message: `Timeout total local excedido (${totalCfg.ms}ms activos, previo=${priorActiveElapsedMs}ms, fuente=${totalCfg.source}).`,
          timeoutMs: totalCfg.ms,
          timeoutSource: totalCfg.source,
          source: 'total_timeout_timer',
          taskId,
        }));
      }, remainingTotalTimeoutMs)
      : null;

    const base = String(request.baseUrl || request.account?.baseUrl || this.baseUrl).replace(/\/+$/, '');
    const providerHost = extractSafeHost(base);
    const requestedModel = request.model || 'llama3.2';
    const promptChars = String(request.prompt || '').length;
    const execStartedMs = Date.now();
    const execStartedAt = new Date(execStartedMs).toISOString();

    const traceState = {
      phase: TRACE_PHASES.CONNECT,
      turnIndex: 0,
      attempt: 0,
      turnStartedMs: execStartedMs,
      turnStartedAt: execStartedAt,
      ttfbMs: null,
      firstTokenMs: null,
      chunksReceived: 0,
      totalChunksReceived: 0,
      lastChunkAt: null,
      httpStatus: null,
      partialText: '',
      partialReasoning: '',
      toolsExecuted: [],
      attemptsHistory: [],
      inferenceTurnsStarted: 0,
      inferenceTurnsCompleted: 0,
      usageReported: false,
      totalUsage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      inFlightUsage: null,
      finalModel: requestedModel,
    };

    const buildCurrentTrace = ({
      abortOrigin = null,
      errorCode = null,
      errorMessage = null,
      triggerTimeoutMs = null,
      triggerTimeoutSource = null,
    } = {}) => {
      const now = Date.now();
      let effTimeoutMs = triggerTimeoutMs;
      let effTimeoutSource = triggerTimeoutSource;
      if (effTimeoutMs === null) {
        if (abortOrigin === ABORT_ORIGINS.LOCAL_FIRST_TOKEN_TIMEOUT) {
          effTimeoutMs = timeoutsSummary.first_token_ms;
          effTimeoutSource = timeoutsSummary.first_token_source;
        } else if (abortOrigin === ABORT_ORIGINS.LOCAL_IDLE_TIMEOUT) {
          effTimeoutMs = timeoutsSummary.idle_ms;
          effTimeoutSource = timeoutsSummary.idle_source;
        } else {
          effTimeoutMs = timeoutsSummary.total_ms;
          effTimeoutSource = timeoutsSummary.total_source;
        }
      }
      return buildInferenceTrace({
        component: `adapter:${this.id}`,
        sourceFile: 'src/adapters/openai-compat.mjs',
        provider: this.id,
        providerHost,
        model: traceState.finalModel || requestedModel,
        taskId,
        accountId: request.account?.id || null,
        phase: traceState.phase,
        turnIndex: traceState.turnIndex,
        attempt: traceState.attempt,
        startedAt: execStartedAt,
        turnStartedAt: traceState.turnStartedAt,
        elapsedMs: now - execStartedMs,
        turnElapsedMs: now - traceState.turnStartedMs,
        timeoutMs: effTimeoutMs,
        timeoutSource: effTimeoutSource,
        timeouts: timeoutsSummary,
        streaming: wantStream,
        ttfbMs: traceState.ttfbMs,
        firstTokenMs: traceState.firstTokenMs,
        chunksReceived: traceState.chunksReceived,
        totalChunksReceived: traceState.totalChunksReceived,
        lastChunkAgeMs: traceState.lastChunkAt !== null ? Math.max(0, now - traceState.lastChunkAt) : null,
        httpStatus: traceState.httpStatus,
        promptChars,
        abortOrigin,
        errorCode,
        errorMessage,
        partialText: traceState.partialText,
        partialReasoning: traceState.partialReasoning,
        toolsExecuted: traceState.toolsExecuted,
        inferenceTurnsStarted: traceState.inferenceTurnsStarted,
        inferenceTurnsCompleted: traceState.inferenceTurnsCompleted,
        usagePartial: {
          input_tokens: traceState.totalUsage.input_tokens + (traceState.inFlightUsage?.input_tokens || 0),
          output_tokens: traceState.totalUsage.output_tokens + (traceState.inFlightUsage?.output_tokens || 0),
          cache_read_tokens: traceState.totalUsage.cache_read_tokens + (traceState.inFlightUsage?.cache_read_tokens || 0),
          cache_write_tokens: traceState.totalUsage.cache_write_tokens + (traceState.inFlightUsage?.cache_write_tokens || 0),
          usage_reported: Boolean(traceState.usageReported || traceState.inFlightUsage !== null),
          estimated_stream_chunks: traceState.totalChunksReceived,
        },
        attemptsHistory: traceState.attemptsHistory,
      });
    };

    const self = this;
    const offeredTools = selectWorkspaceTools(request.taskCategory || request.category, {
      delegationDepth: request.delegationDepth || 0,
      allowedTools: request.allowedTools || null,
    });
    const offeredToolNames = new Set(offeredTools.map((t) => t.function.name));
    async function invokeSingleTurn({ url, headers, model, messages, effort, withTools, stepIndex }) {
      const payload = {
        model,
        messages,
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(effectiveKeepAlive ? { keep_alive: effectiveKeepAlive } : {}),
        ...(withTools && offeredTools.length > 0 ? { tools: offeredTools, tool_choice: 'auto' } : {}),
        ...(wantStream ? { stream: true, stream_options: { include_usage: true } } : {}),
      };

      const turnStartedMs = Date.now();
      traceState.turnIndex = stepIndex;
      traceState.attempt = 0;
      traceState.turnStartedMs = turnStartedMs;
      traceState.turnStartedAt = new Date(turnStartedMs).toISOString();
      traceState.phase = TRACE_PHASES.CONNECT;
      traceState.ttfbMs = null;
      traceState.firstTokenMs = null;
      traceState.chunksReceived = 0;
      traceState.lastChunkAt = null;
      traceState.httpStatus = null;
      traceState.partialText = '';
      traceState.partialReasoning = '';
      traceState.inFlightUsage = null;

      // Controlador POR TURNO: un first-token timeout del turno 1 se puede
      // reintentar sin matar toda la ejecución; el controlador global
      // (total/cancelación) se propaga a este.
      const turnController = new AbortController();
      const onGlobalAbort = () => {
        if (!turnController.signal.aborted) turnController.abort(controller.signal.reason);
      };
      if (controller.signal.aborted) onGlobalAbort();
      else controller.signal.addEventListener('abort', onGlobalAbort, { once: true });

      let waitTimer = null;
      let firstTokenTimer = null;
      let idleTimer = null;

      const clearTurnTimers = () => {
        if (waitTimer) { clearInterval(waitTimer); waitTimer = null; }
        if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      };

      const armFirstTokenTimer = () => {
        if (firstTokenTimer) clearTimeout(firstTokenTimer);
        if (wantStream && firstTokenCfg.ms > 0) {
          firstTokenTimer = setTimeout(() => {
            if (!turnController.signal.aborted) {
              turnController.abort(createAbortReason(ABORT_ORIGINS.LOCAL_FIRST_TOKEN_TIMEOUT, {
                message: `Timeout de primer token excedido (${firstTokenCfg.ms}ms, fuente=${firstTokenCfg.source}) en turno ${stepIndex}.`,
                timeoutMs: firstTokenCfg.ms,
                timeoutSource: firstTokenCfg.source,
                source: 'first_token_timeout_timer',
                taskId,
              }));
            }
          }, firstTokenCfg.ms);
        }
      };

      const resetIdleTimer = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (idleCfg.ms > 0) {
          idleTimer = setTimeout(() => {
            if (!turnController.signal.aborted) {
              turnController.abort(createAbortReason(ABORT_ORIGINS.LOCAL_IDLE_TIMEOUT, {
                message: `Timeout de inactividad entre chunks excedido (${idleCfg.ms}ms, fuente=${idleCfg.source}) en turno ${stepIndex} tras ${traceState.chunksReceived} chunks.`,
                timeoutMs: idleCfg.ms,
                timeoutSource: idleCfg.source,
                source: 'idle_timeout_timer',
                taskId,
              }));
            }
          }, idleCfg.ms);
        }
      };

      if (typeof request.onStreamEvent === 'function') {
        waitTimer = setInterval(() => {
          try {
            request.onStreamEvent({
              type: 'waiting',
              step_index: stepIndex,
              wait_ms: Date.now() - turnStartedMs,
            });
          } catch {
            // non-fatal progress callback error
          }
        }, 12000);
        waitTimer.unref?.();
      }

      try {
        let res;
        // Tunel Cloudflare (quick tunnel): 524 = origen sin primer byte en ~100s.
        // Reintento unico con el mismo payload (sin tocar reasoning_effort: cambiarlo
        // altera criterio de banca y en Qwen3 'low' es no-op). 530 no se reintenta:
        // origen muerto, lo corta el circuit-breaker de la banca.
        for (let attemptIdx = 0; attemptIdx <= 1; attemptIdx++) {
          traceState.attempt = attemptIdx + 1;
          traceState.phase = TRACE_PHASES.CONNECT;
          traceState.httpStatus = null;
          const attemptStartMs = Date.now();
          const attemptPayload = payload;
          armFirstTokenTimer();
          try {
            res = await self.fetchFn(url, {
              method: 'POST',
              headers,
              body: JSON.stringify(attemptPayload),
              signal: turnController.signal,
            });
          } catch (fetchErr) {
            if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
            if (attemptIdx === 0 && !controller.signal.aborted) {
              traceState.attemptsHistory.push({
                turn_index: stepIndex,
                attempt: traceState.attempt,
                phase: TRACE_PHASES.CONNECT,
                elapsed_ms: Date.now() - attemptStartMs,
                http_status: null,
                ok: false,
                abort_origin: ABORT_ORIGINS.NETWORK,
              });
              await abortableDelay(self.retryDelayMs, controller.signal);
              continue;
            }
            throw fetchErr;
          }

          traceState.httpStatus = res.status;
          traceState.ttfbMs = Date.now() - turnStartedMs;

          if (res.ok || attemptIdx === 1 || !RETRYABLE_TUNNEL_STATUS.has(res.status)) break;
          if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
          const retryRaw = await res.text().catch(() => '');
          traceState.attemptsHistory.push({
            turn_index: stepIndex,
            attempt: traceState.attempt,
            phase: TRACE_PHASES.CONNECT,
            elapsed_ms: Date.now() - attemptStartMs,
            ttfb_ms: traceState.ttfbMs,
            http_status: res.status,
            ok: false,
            abort_origin: classifyHttpAbortOrigin(res.status, retryRaw, providerHost),
          });
          await abortableDelay(self.retryDelayMs, controller.signal);
        }

        if (waitTimer) {
          clearInterval(waitTimer);
          waitTimer = null;
        }
        if (!res.ok) {
          clearTurnTimers();
          const rawErr = await res.text().catch(() => '');
          const httpOrigin = classifyHttpAbortOrigin(res.status, rawErr, providerHost);
          const gwErr = classifyProviderError({
            status: res.status,
            message: summarizeHttpErrorBody(res.status, rawErr),
            headers: res.headers,
          });
          gwErr.detail = {
            ...(gwErr.detail || {}),
            http_status: res.status,
            abort_origin: httpOrigin,
          };
          throw gwErr;
        }

        const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
        let rawContent = '';
        let explicitReasoning = '';
        let toolCalls = [];
        let usageObj = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
        let usageReported = false;
        let finishReason = 'stop';
        let responseModel = null;

        traceState.phase = TRACE_PHASES.FIRST_TOKEN;

        if (contentType.includes('text/event-stream') && res.body) {
          let pendingDelta = '';
          let lastEmitAt = 0;
          let lastDraftEmitAt = 0;
          let lastDraftSig = '';
          const draftThrottleMs = Number.isFinite(Number(request.liveCodeThrottleMs))
            ? Math.max(0, Number(request.liveCodeThrottleMs))
            : 220;
          const emitLiveToolCodeDraft = (activeToolCalls, now) => {
            if (!Array.isArray(activeToolCalls) || !activeToolCalls.length || typeof request.onStreamEvent !== 'function') return;
            if ((now - lastDraftEmitAt) < draftThrottleMs) return;
            const tc = activeToolCalls[activeToolCalls.length - 1];
            const tcName = tc?.function?.name || '';
            if (tcName !== 'write_file' && tcName !== 'edit_file') return;
            const rawArgs = String(tc?.function?.arguments || '');
            const rawPath = extractPartialJsonStringField(rawArgs, 'path');
            if (!rawPath) return;
            let safeRelPath = rawPath.replace(/\\/g, '/').trim();
            if (request.cwd) {
              try { safeRelPath = resolveInsideCwd(request.cwd, safeRelPath).rel; } catch { /* keep clean */ }
            }
            const draftContent = tcName === 'write_file'
              ? extractPartialJsonStringField(rawArgs, 'content')
              : extractPartialJsonStringField(rawArgs, 'new_text');
            const oldDraft = tcName === 'edit_file'
              ? extractPartialJsonStringField(rawArgs, 'old_text')
              : null;
            const visibleText = draftContent ?? oldDraft ?? '';
            if (!visibleText) return;
            const sig = `${tcName}:${safeRelPath}:${visibleText.length}:${(oldDraft || '').length}`;
            if (sig === lastDraftSig) return;
            lastDraftSig = sig;
            lastDraftEmitAt = now;

            let safeContent = redactMotherPromptMarkers(visibleText);
            let truncated = false;
            if (safeContent.length > MAX_LIVE_FILE_CONTENT_CHARS) {
              safeContent = `${safeContent.slice(0, MAX_LIVE_FILE_CONTENT_CHARS)}\n...[contenido truncado a ${MAX_LIVE_FILE_CONTENT_CHARS} chars]`;
              truncated = true;
            }
            let draftDiff = '';
            let linesAdded = safeContent ? safeContent.split('\n').length : 0;
            let linesRemoved = 0;
            if (tcName === 'edit_file' && oldDraft && draftContent !== null) {
              const previewRec = buildFileChangeRecord({
                relPath: safeRelPath,
                prevBuffer: Buffer.from(oldDraft, 'utf8'),
                nextBuffer: Buffer.from(draftContent, 'utf8'),
                action: 'writing',
                source: 'live_stream',
              });
              draftDiff = previewRec.diff || '';
              linesAdded = previewRec.lines_added;
              linesRemoved = previewRec.lines_removed;
            }
            request.onStreamEvent({
              type: 'file_changed',
              step_index: stepIndex,
              tool_name: tcName,
              rel_path: safeRelPath,
              action: 'writing',
              binary: false,
              bytes: Buffer.byteLength(visibleText, 'utf8'),
              sha256: null,
              content: safeContent,
              diff: draftDiff.slice(0, MAX_LIVE_FILE_DIFF_CHARS),
              lines_added: linesAdded,
              lines_removed: linesRemoved,
              truncated,
              source: 'live_stream',
              ts: new Date().toISOString(),
            });
          };
          const flushDelta = (uNow = usageObj) => {
            if (!pendingDelta || typeof request.onStreamEvent !== 'function') return;
            request.onStreamEvent({
              type: 'step_update',
              step_index: stepIndex,
              text_delta: pendingDelta,
              usage: uNow,
            });
            pendingDelta = '';
            lastEmitAt = Date.now();
          };
          const streamed = await consumeOpenAISseStream(res, {
            onChunk: (deltaText, uNow, meta) => {
              const now = Date.now();
              if (traceState.firstTokenMs === null) {
                traceState.firstTokenMs = now - turnStartedMs;
                if (firstTokenTimer) { clearTimeout(firstTokenTimer); firstTokenTimer = null; }
                traceState.phase = TRACE_PHASES.STREAMING;
              }
              traceState.chunksReceived += 1;
              traceState.totalChunksReceived += 1;
              traceState.lastChunkAt = now;
              if (meta?.dText) traceState.partialText += meta.dText;
              if (meta?.dReason) traceState.partialReasoning += meta.dReason;
              if (meta?.usageReported && uNow) {
                traceState.inFlightUsage = {
                  input_tokens: Number(uNow.input_tokens || 0),
                  output_tokens: Number(uNow.output_tokens || 0),
                  cache_read_tokens: Number(uNow.cache_read_tokens || 0),
                  cache_write_tokens: Number(uNow.cache_write_tokens || 0),
                };
              }
              resetIdleTimer();

              if (meta?.sawToolDelta && meta?.toolCalls) {
                emitLiveToolCodeDraft(meta.toolCalls, now);
              }
              if (meta?.isToolDelta && typeof request.onStreamEvent === 'function' && (now - lastEmitAt) >= 250) {
                request.onStreamEvent({
                  type: 'step_update',
                  step_index: stepIndex,
                  text_delta: '',
                  tool_delta: true,
                  usage: uNow,
                });
                lastEmitAt = now;
                return;
              }
              pendingDelta += deltaText;
              if (pendingDelta.length >= 8 || deltaText.includes('\n') || (now - lastEmitAt) >= 60) {
                flushDelta(uNow);
              }
            },
          });
          clearTurnTimers();
          flushDelta(streamed.usageObj);
          rawContent = streamed.rawContent;
          explicitReasoning = streamed.explicitReasoning;
          toolCalls = streamed.toolCalls;
          usageObj = streamed.usageObj;
          usageReported = streamed.usageReported;
          finishReason = streamed.finishReason;
          responseModel = streamed.responseModel;
        } else {
          const data = await res.json();
          clearTurnTimers();
          const now = Date.now();
          if (traceState.firstTokenMs === null) traceState.firstTokenMs = now - turnStartedMs;
          traceState.chunksReceived = Math.max(traceState.chunksReceived, 1);
          traceState.totalChunksReceived += 1;
          traceState.lastChunkAt = now;
          traceState.phase = TRACE_PHASES.STREAMING;

          const choice = data.choices?.[0];
          rawContent = choice?.message?.content || '';
          explicitReasoning = choice?.message?.reasoning_content || choice?.message?.reasoning || '';
          toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
          const u = data.usage || null;
          if (u && (u.prompt_tokens != null || u.completion_tokens != null)) {
            usageReported = true;
          }
          usageObj = {
            input_tokens: Number(u?.prompt_tokens || 0),
            output_tokens: Number(u?.completion_tokens || 0),
            cache_read_tokens: Number(u?.prompt_tokens_details?.cached_tokens || 0),
            cache_write_tokens: 0,
          };
          finishReason = choice?.finish_reason || 'stop';
          responseModel = data.model || null;
          traceState.partialText = rawContent;
          traceState.partialReasoning = explicitReasoning;
        }

        const { reasoning, text: extractedText } = extractThinkAndText(rawContent, explicitReasoning);
        let finalText = extractedText;
        if (withTools && toolCalls.length === 0 && /<tool_call>/i.test(extractedText)) {
          const xmlParsed = parseFallbackXmlToolCalls(extractedText);
          if (xmlParsed.toolCalls.length > 0) {
            toolCalls = xmlParsed.toolCalls;
            finalText = xmlParsed.cleanText;
          }
        }

        traceState.attemptsHistory.push({
          turn_index: stepIndex,
          attempt: traceState.attempt,
          phase: traceState.phase,
          elapsed_ms: Date.now() - turnStartedMs,
          ttfb_ms: traceState.ttfbMs,
          first_token_ms: traceState.firstTokenMs,
          chunks_received: traceState.chunksReceived,
          http_status: traceState.httpStatus,
          ok: true,
          abort_origin: null,
        });

        return {
          reasoning,
          text: finalText,
          toolCalls,
          usageObj,
          usageReported,
          finishReason,
          responseModel,
        };
      } catch (err) {
        // El reader/fetch puede lanzar DOMException pelado: preservar la
        // razón tipada del controlador de turno (first-token/idle/total).
        const reason = turnController.signal.aborted ? turnController.signal.reason : null;
        if (reason?.abort_origin) throw reason;
        throw err;
      } finally {
        clearTurnTimers();
        controller.signal.removeEventListener('abort', onGlobalAbort);
      }
    }

    async function invokeTurnWithFirstTokenRetry(args) {
      const maxAttempts = (args.stepIndex === 1 && request.retryFirstTokenTurn1 !== false) ? 2 : 1;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await invokeSingleTurn(args);
        } catch (err) {
          const info = extractAbortInfo(null, err);
          const retryable = info.abort_origin === ABORT_ORIGINS.LOCAL_FIRST_TOKEN_TIMEOUT
            && traceState.chunksReceived === 0
            && !controller.signal.aborted;
          if (!retryable || attempt >= maxAttempts) throw err;
          traceState.attemptsHistory.push({
            turn_index: args.stepIndex,
            attempt,
            phase: TRACE_PHASES.FIRST_TOKEN,
            elapsed_ms: firstTokenCfg.ms,
            http_status: traceState.httpStatus,
            ok: false,
            abort_origin: info.abort_origin,
            retry: 'first_token_turn1',
          });
          if (typeof request.onStreamEvent === 'function') {
            request.onStreamEvent({
              type: 'thought',
              step_index: args.stepIndex,
              thinking: '[RETRY] Timeout de primer token en turno 1 (arranque en frío): reintento único.',
              tool_calls: [],
            });
          }
        }
      }
      throw new Error('invokeTurnWithFirstTokenRetry: sin intentos');
    }

    async function* inner() {
      const key = self._resolveApiKey(request);
      const url = `${base}/chat/completions`;
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers.Authorization = `Bearer ${key}`;

      if (wantStream) {
        headers.Accept = 'text/event-stream, application/json';
        headers['Cache-Control'] = 'no-cache';
      }
      const enableTools = Boolean(request.cwd && request.enableTools !== false);
      const maxTurns = enableTools ? Math.max(4, Math.min(20, Number(request.maxTurns || 12))) : 1;
      const maxTotalTokens = Number.isFinite(Number(request.maxTotalTokens)) && Number(request.maxTotalTokens) > 0
        ? Math.trunc(Number(request.maxTotalTokens))
        : 0;
      const maxRetries = enableTools ? Math.max(0, Math.min(3, Number(request.maxVerificationRetries ?? 2))) : 0;

      const systemContent = enableTools
        ? [request.system, LOCAL_AGENT_SYSTEM_PROMPT].filter(Boolean).join('\n\n')
        : (request.system ? String(request.system) : null);

      const userPrompt = enableTools
        ? `${String(request.prompt || '')}\n\n[Recordatorio operativo: pensá (<think>) y respondé SIEMPRE en español; inspeccioná y verificá el workspace real con tus herramientas antes de responder.]`
        : String(request.prompt || '');
      const hasInitialMessages = Array.isArray(request.initialMessages) && request.initialMessages.length > 0;
      const messages = hasInitialMessages
        ? request.initialMessages.map((m) => ({
          ...m,
          ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc, function: tc.function ? { ...tc.function } : tc.function })) } : {}),
        }))
        : [
          ...(systemContent ? [{ role: 'system', content: systemContent }] : []),
          { role: 'user', content: userPrompt },
        ];

      const totalUsage = traceState.totalUsage;
      if (request.priorUsage && typeof request.priorUsage === 'object') {
        totalUsage.input_tokens = Math.max(0, Math.trunc(Number(request.priorUsage.input_tokens ?? request.priorUsage.in ?? 0)));
        totalUsage.output_tokens = Math.max(0, Math.trunc(Number(request.priorUsage.output_tokens ?? request.priorUsage.out ?? 0)));
        totalUsage.cache_read_tokens = Math.max(0, Math.trunc(Number(request.priorUsage.cache_read_tokens ?? request.priorUsage.cache_read ?? 0)));
        totalUsage.cache_write_tokens = Math.max(0, Math.trunc(Number(request.priorUsage.cache_write_tokens ?? 0)));
      }
      const startTurn = Math.max(1, Math.trunc(Number(request.initialTurn || 1)));
      const toolHistory = Array.isArray(request.priorToolHistory)
        ? request.priorToolHistory.map((h) => ({ ...h }))
        : [];
      const delegationStats = {
        calls: 0,
        real_child_executions: 0,
        child_tokens_in: 0,
        child_tokens_out: 0,
        subtree_paused: false,
        events: [],
      };
      let executedToolCount = toolHistory.length;
      let inferenceTurns = Math.max(0, startTurn - 1);
      let retriesUsed = 0;
      let retriesAfterCheckpoint = 0;
      let kvPrefixMutations = 0;
      let prevSentMessages = null;
      let checkpointSignaled = false;
      let checkpointAxis = null;
      let checkpointTurnIndex = null;
      let forcedClosureNoTools = false;
      let exhaustedMaxTurns = false;
      let reachedVerification = false;
      let verificationRetrySkippedReason = null;
      let harnessVerification = null;
      // Compuerta C12: fail-closed por defecto (jamás ok=true antes de verificar cierre real).
      let lastVerification = enableTools
        ? { ok: false, issues: ['sin_verificacion_ejecutada'] }
        : { ok: true, issues: [] };
      let finalText = '';
      let finalFinishReason = 'stop';

      for (let turn = startTurn; turn <= maxTurns; turn++) {
        if (controller.signal.aborted) {
          throw controller.signal.reason || new DOMException('This operation was aborted', 'AbortError');
        }
        // Compuerta C10: presupuesto multi-eje (reloj activo congelable ∪ tokens 100k ∪ turnos)
        // para que ni tokens ni turnos pasen inadvertidos bajo techo de 30 min.
        const elapsedMs = priorActiveElapsedMs + (Date.now() - execStartedMs);
        const tokensUsedSoFar = Number(totalUsage.input_tokens || 0) + Number(totalUsage.output_tokens || 0);
        const progress = computeBudgetProgress({
          elapsedMs,
          totalTimeoutMs: totalCfg.ms,
          tokensUsed: tokensUsedSoFar,
          maxTotalTokens,
          turn,
          maxTurns,
        });
        const budgetFraction = progress.peakFraction;
        if (!checkpointSignaled && turn > 1 && budgetFraction >= 0.7) {
          checkpointSignaled = true;
          checkpointAxis = progress.dominantAxis;
          checkpointTurnIndex = turn;
          const axisDetail = checkpointAxis === 'tokens'
            ? `(${tokensUsedSoFar} de ${maxTotalTokens} tokens).`
            : (checkpointAxis === 'clock' && totalCfg.ms > 0
              ? `(${Math.round(elapsedMs / 1000)}s de ${Math.round(totalCfg.ms / 1000)}s).`
              : `(turno ${turn} de ${maxTurns}).`);
          messages.push({
            role: 'user',
            content: [
              `[CHECKPOINT DE PRESUPUESTO] Consumiste ~${Math.round(budgetFraction * 100)}% del presupuesto`,
              axisDetail,
              'No abras frentes nuevos: cerrá con lo hecho, corré la verificación disponible y entregá resultado parcial verificable si no llegás al total.',
            ].join(' '),
          });
          if (typeof request.onStreamEvent === 'function') {
            request.onStreamEvent({
              type: 'thought',
              step_index: turn,
              thinking: `[CHECKPOINT 70%:${checkpointAxis}] presupuesto consumido ~${Math.round(budgetFraction * 100)}%: cierre con entrega parcial verificable.`,
              tool_calls: [],
            });
          }
        }
        // Compuerta C10: deshabilitar tools en el último turno (turn === maxTurns) o al llegar >=85%
        // de cualquier eje / tras ignorar el checkpoint 70%, evitando salir en EMPTY_RESPONSE por continue;.
        const isFinalTurn = enableTools && turn === maxTurns;
        const shouldForceNoToolsClosure = enableTools && !forcedClosureNoTools && (
          isFinalTurn ||
          (checkpointSignaled && (
            budgetFraction >= 0.85 || (checkpointTurnIndex !== null && turn > checkpointTurnIndex)
          ))
        );
        if (shouldForceNoToolsClosure) {
          forcedClosureNoTools = true;
          const forceReason = isFinalTurn ? `último turno (${turn}/${maxTurns})` : `presupuesto ~${Math.round(budgetFraction * 100)}% (${progress.dominantAxis})`;
          const forceTag = (!isFinalTurn && progress.dominantAxis === 'clock') ? '[CIERRE FORZADO POR RELOJ]' : '[CIERRE FORZADO POR PRESUPUESTO]';
          messages.push({
            role: 'user',
            content: `${forceTag} Alcanzaste ${forceReason}: herramientas deshabilitadas para este turno final. Respondé AHORA en español con resumen concreto y evidencia verificada de lo hecho y lo pendiente.`,
          });
          if (typeof request.onStreamEvent === 'function') {
            request.onStreamEvent({
              type: 'thought',
              step_index: turn,
              thinking: `[CIERRE FORZADO] ${forceReason}: tools deshabilitadas en turno final para garantizar respuesta antes del límite.`,
              tool_calls: [],
            });
          }
        }
        inferenceTurns += 1;
        traceState.inferenceTurnsStarted = inferenceTurns;
        const compactedMessages = compactMessagesWindow(messages, { maxContextChars });
        const didWindowSummary = compactedMessages.length < messages.length;
        if (prevSentMessages && !didWindowSummary) {
          try {
            assertImmutableMessagePrefix(prevSentMessages, compactedMessages, { allowTailTrim: false });
          } catch {
            kvPrefixMutations += 1;
          }
        }
        prevSentMessages = compactedMessages.map((m) => ({
          ...m,
          ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc, function: tc.function ? { ...tc.function } : tc.function })) } : {}),
        }));
        const turnRes = await invokeTurnWithFirstTokenRetry({
          url,
          headers,
          model: requestedModel,
          messages: compactedMessages,
          effort: request.effort || null,
          withTools: enableTools && !forcedClosureNoTools,
          stepIndex: turn,
        });

        traceState.inferenceTurnsCompleted += 1;
        traceState.inFlightUsage = null;
        totalUsage.input_tokens += turnRes.usageObj.input_tokens;
        totalUsage.output_tokens += turnRes.usageObj.output_tokens;
        totalUsage.cache_read_tokens += turnRes.usageObj.cache_read_tokens;
        totalUsage.cache_write_tokens += turnRes.usageObj.cache_write_tokens;
        if (turnRes.usageReported) traceState.usageReported = true;
        finalFinishReason = turnRes.finishReason;
        if (turnRes.responseModel) traceState.finalModel = turnRes.responseModel;

        const callNames = turnRes.toolCalls.map((tc) => tc.function?.name || 'unknown');
        if (typeof request.onStreamEvent === 'function' && (turnRes.reasoning || turnRes.text || callNames.length > 0)) {
          request.onStreamEvent({
            type: 'thought',
            step_index: turn,
            thinking: turnRes.reasoning || (callNames.length ? `Ejecutando tools: ${callNames.join(', ')}` : turnRes.text.slice(0, 320)),
            tool_calls: callNames,
            tokens_in: totalUsage.input_tokens,
            tokens_out: totalUsage.output_tokens,
            cache_read_tokens: totalUsage.cache_read_tokens,
          });
        }

        const turnTrace = buildCurrentTrace();
        if (typeof request.onStreamEvent === 'function') {
          request.onStreamEvent({ type: 'inference_trace', step_index: turn, trace: turnTrace });
        }
        yield { type: 'inference_trace', trace: turnTrace };

        if (enableTools && !forcedClosureNoTools && turnRes.toolCalls.length > 0) {
          traceState.phase = TRACE_PHASES.TOOL;
          messages.push({
            role: 'assistant',
            content: turnRes.text || '',
            tool_calls: turnRes.toolCalls.map((tc, idx) => ({
              id: tc.id || `call_${turn}_${idx + 1}`,
              type: 'function',
              function: {
                name: tc.function?.name || 'unknown',
                arguments: typeof tc.function?.arguments === 'string'
                  ? tc.function.arguments
                  : JSON.stringify(tc.function?.arguments || {}),
              },
            })),
          });

          for (let idx = 0; idx < turnRes.toolCalls.length; idx++) {
            const tc = turnRes.toolCalls[idx];
            const tcId = tc.id || `call_${turn}_${idx + 1}`;
            const tName = tc.function?.name || 'unknown';
            const tArgs = typeof tc.function?.arguments === 'string'
              ? tc.function.arguments
              : JSON.stringify(tc.function?.arguments ?? {});

            yield { type: 'tool_call', id: tcId, name: tName, argumentsRaw: tArgs };
            executedToolCount += 1;

            let parsedArgs = {};
            try { parsedArgs = typeof tArgs === 'string' && tArgs.trim() ? JSON.parse(tArgs) : {}; } catch { /* ignore */ }
            let previewPath = parsedArgs.path ? String(parsedArgs.path) : null;
            if (previewPath && request.cwd) {
              try { previewPath = resolveInsideCwd(request.cwd, previewPath).rel; } catch { /* keep raw */ }
            }
            if (typeof request.onStreamEvent === 'function') {
              request.onStreamEvent({
                type: 'tool_call',
                step_index: turn,
                tool_name: tName,
                rel_path: previewPath,
                command: parsedArgs.command ? String(parsedArgs.command).slice(0, 60) : null,
                tokens_in: totalUsage.input_tokens,
                tokens_out: totalUsage.output_tokens,
              });
            }

            const isDelegationTool = DELEGATION_TOOL_NAMES.includes(tName);
            const isFileMutationTool = tName === 'edit_file' || tName === 'write_file';
            let prevFileBuf = null;
            let resolvedMutTarget = null;
            if (isFileMutationTool && request.cwd && parsedArgs.path) {
              try {
                resolvedMutTarget = resolveInsideCwd(request.cwd, String(parsedArgs.path));
                if (fs.existsSync(resolvedMutTarget.abs) && fs.statSync(resolvedMutTarget.abs).isFile()) {
                  prevFileBuf = fs.readFileSync(resolvedMutTarget.abs);
                }
              } catch {
                resolvedMutTarget = null;
                prevFileBuf = null;
              }
            }
            const toolStart = Date.now();
            let result;
            if (!offeredToolNames.has(tName)) {
              result = {
                ok: false,
                error: `Tool '${tName}' no permitida para la categoría '${request.taskCategory || request.category || 'sin_categoria'}'. Permitidas: ${[...offeredToolNames].join(', ')}.`,
              };
            } else if (isDelegationTool) {
              delegationStats.calls += 1;
              if (typeof request.delegationHandler !== 'function') {
                result = {
                  ok: false,
                  code: ERROR_CODES.DELEGATION_EXECUTOR_MISSING,
                  error: `Delegación bloqueada (fail-closed C15): falta delegationHandler/executor real para '${tName}'.`,
                };
              } else {
                try {
                  result = await request.delegationHandler(tName, parsedArgs, {
                    stepIndex: turn,
                    totalUsage: { ...totalUsage },
                    cwd: request.cwd,
                    messagesSnapshot: messages.map((m) => ({ role: m.role, content: m.content })),
                    signal: controller.signal,
                  });
                } catch (delErr) {
                  result = {
                    ok: false,
                    code: delErr?.code || ERROR_CODES.DELEGATION_POLICY_BLOCKED,
                    error: safeErrorMessage(delErr),
                  };
                }
              }
              const cIn = Math.max(0, Math.trunc(Number(result?.tokens_in ?? result?.child_tokens_in ?? 0)));
              const cOut = Math.max(0, Math.trunc(Number(result?.tokens_out ?? result?.child_tokens_out ?? 0)));
              const cReal = Number.isFinite(Number(result?.real_child_executions))
                ? Math.trunc(Number(result.real_child_executions))
                : ((result?.model_executed === true || (cIn + cOut) > 0) ? 1 : 0);
              delegationStats.child_tokens_in += cIn;
              delegationStats.child_tokens_out += cOut;
              delegationStats.real_child_executions += cReal;
              if (result?.subtree_paused === true || result?.error_code === ERROR_CODES.SUBTREE_BUDGET_EXCEEDED) {
                delegationStats.subtree_paused = true;
              }
              delegationStats.events.push({
                turn_index: turn,
                tool: tName,
                ok: Boolean(result?.ok),
                status: result?.status || (result?.ok ? 'ok' : 'error'),
                error_code: result?.error_code || result?.code || null,
                tokens_in: cIn,
                tokens_out: cOut,
                real_child_executions: cReal,
                subtree_paused: Boolean(result?.subtree_paused),
              });
            } else {
              result = executeLocalTool(tName, tArgs, {
                cwd: request.cwd,
                sandboxEnv: request.sandboxEnv,
                writeScopes: request.writeScopes || null,
              });
            }
            const toolDurationMs = Date.now() - toolStart;
            let relPath = result.path || previewPath;
            if (isFileMutationTool && result.ok && typeof request.onStreamEvent === 'function' && request.cwd && relPath) {
              try {
                const targetInfo = resolvedMutTarget || resolveInsideCwd(request.cwd, relPath);
                if (fs.existsSync(targetInfo.abs) && fs.statSync(targetInfo.abs).isFile()) {
                  const nextFileBuf = fs.readFileSync(targetInfo.abs);
                  const changeRec = buildFileChangeRecord({
                    relPath: targetInfo.rel,
                    prevBuffer: prevFileBuf,
                    nextBuffer: nextFileBuf,
                    action: prevFileBuf === null ? 'created' : 'edited',
                    source: 'local_tool',
                  });
                  request.onStreamEvent({
                    type: 'file_changed',
                    step_index: turn,
                    tool_name: tName,
                    ...changeRec,
                  });
                }
              } catch {
                // Non-fatal: live file event capture never interrupts tool execution
              }
            } else if (isFileMutationTool && !result.ok && typeof request.onStreamEvent === 'function' && relPath) {
              try {
                const candidateNext = typeof parsedArgs.content === 'string'
                  ? parsedArgs.content
                  : (typeof parsedArgs.new_text === 'string' ? parsedArgs.new_text : '');
                const candidateOld = typeof parsedArgs.old_text === 'string' ? parsedArgs.old_text : null;
                const retryRec = buildFileChangeRecord({
                  relPath,
                  prevBuffer: candidateOld !== null ? Buffer.from(candidateOld, 'utf8') : prevFileBuf,
                  nextBuffer: Buffer.from(candidateNext, 'utf8'),
                  action: 'retry',
                  source: 'local_tool_retry',
                });
                request.onStreamEvent({
                  type: 'file_changed',
                  step_index: turn,
                  tool_name: tName,
                  ...retryRec,
                  sha256: null,
                  error: redactMotherPromptMarkers(String(result.error || 'Error aplicando edición')).slice(0, 260),
                });
              } catch {
                // Non-fatal
              }
            }
            traceState.toolsExecuted.push({
              turn_index: turn,
              name: tName,
              ok: Boolean(result.ok),
              rel_path: relPath || null,
              exit_code: tName === 'run_command' ? result.exit_code : null,
              duration_ms: toolDurationMs,
            });
            if (typeof request.onStreamEvent === 'function') {
              request.onStreamEvent({
                type: 'tool_result',
                step_index: turn,
                tool_name: tName,
                rel_path: relPath,
                ok: Boolean(result.ok),
                exit_code: tName === 'run_command' ? result.exit_code : undefined,
                tokens_in: totalUsage.input_tokens,
                tokens_out: totalUsage.output_tokens,
              });
            }
            toolHistory.push({
              name: tName,
              ok: Boolean(result.ok),
              relPath,
              subtreePaused: Boolean(result?.subtree_paused || result?.error_code === ERROR_CODES.SUBTREE_BUDGET_EXCEEDED),
              searchHasHits: tName === 'search_files' && Array.isArray(result.matches) && result.matches.length > 0,
              matchedFiles: tName === 'search_files' && Array.isArray(result.matches)
                ? [...new Set(result.matches.map((m) => m.file).filter(Boolean))]
                : undefined,
              command: parsedArgs.command || null,
              cmdOk: tName === 'run_command' ? Boolean(result.ok) : undefined,
              cmdSummary: tName === 'run_command'
                ? `exit=${result.exit_code} ${(result.stderr || result.stdout || '').slice(0, 120)}`
                : undefined,
            });

            messages.push({
              role: 'tool',
              tool_call_id: tcId,
              content: formatBoundedToolContent(result),
            });
            if (isDelegationTool && (result?.subtree_paused === true || result?.error_code === ERROR_CODES.SUBTREE_BUDGET_EXCEEDED)) {
              messages.push({
                role: 'user',
                content: '[PRESUPUESTO DE SUBÁRBOL PAUSADO] El subárbol alcanzó su tope de presupuesto (SUBTREE_BUDGET_EXCEEDED). No lances nuevos subagentes; cerrá reportando honestamente el estado pausado, los tokens debitados, lo completado y lo pendiente.',
              });
            }
          }
          // Frontera atómica de turno (C21): commitear checkpoint solo después de completar las tools del turno.
          if (typeof request.onTurnCommitted === 'function') {
            await request.onTurnCommitted({
              turn,
              messages: messages.map((m) => ({
                ...m,
                ...(Array.isArray(m.tool_calls) ? { tool_calls: m.tool_calls.map((tc) => ({ ...tc, function: tc.function ? { ...tc.function } : tc.function })) } : {}),
              })),
              toolHistory: toolHistory.map((h) => ({ ...h })),
              usageDelta: { ...turnRes.usageObj },
              totalUsage: { ...totalUsage },
              activeElapsedMs: priorActiveElapsedMs + (Date.now() - execStartedMs),
              completed: false,
            });
          }
          continue;
        }

        if (!enableTools) {
          for (const tc of turnRes.toolCalls) {
            yield {
              type: 'tool_call',
              id: tc.id || null,
              name: tc.function?.name || 'unknown',
              argumentsRaw: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
            };
          }
          finalText = turnRes.text;
          break;
        }

        finalText = turnRes.text;
        reachedVerification = true;
        traceState.phase = TRACE_PHASES.VERIFICATION;
        lastVerification = verifyCandidateClosure({
          cwd: request.cwd,
          prompt: request.prompt,
          responseText: finalText,
          toolHistory,
        });
        // Verificación obligatoria pre-cierre POR EL HARNESS: corre los
        // tests él mismo (comando explícito del llamador o descubierto si
        // hubo mutación). El modelo ya no puede declarar «verificado» con
        // tests en rojo: el rojo vuelve como issue con la salida real.
        const mutated = toolHistory.some((h) => h.ok && (h.name === 'edit_file' || h.name === 'write_file'));
        const preVerifyElapsedMs = priorActiveElapsedMs + (Date.now() - execStartedMs);
        const preVerifyRemainingMs = totalCfg.ms > 0 ? Math.max(0, totalCfg.ms - preVerifyElapsedMs) : null;
        if (request.harnessVerification !== false && (request.verifyCommand || mutated) && (preVerifyRemainingMs === null || preVerifyRemainingMs >= 400)) {
          const boundedVerifyTimeoutMs = preVerifyRemainingMs !== null
            ? Math.min(request.verifyTimeoutMs || 60000, Math.max(300, preVerifyRemainingMs - 150))
            : (request.verifyTimeoutMs || 60000);
          harnessVerification = runHarnessVerification({
            cwd: request.cwd,
            verifyCommand: request.verifyCommand || null,
            sandboxEnv: request.sandboxEnv,
            timeoutMs: boundedVerifyTimeoutMs,
          });
          if (harnessVerification.ran && harnessVerification.ok) {
            // La evidencia del harness satisface el requisito de comando
            // de verificación: no exigir además que el modelo lo haya corrido.
            const remaining = lastVerification.issues.filter((iss) =>
              !/Falta ejecutar el comando de prueba/.test(iss)
              && !/último comando de verificación falló/.test(iss));
            lastVerification = { ok: remaining.length === 0, issues: remaining };
          }
          if (harnessVerification.ran && !harnessVerification.ok) {
            lastVerification = {
              ok: false,
              issues: [
                ...lastVerification.issues,
                `La verificación del harness FALLÓ: \`${harnessVerification.command}\` exit=${harnessVerification.exit_code}. Salida (cola):\n${harnessVerification.output_tail.slice(-1500)}`,
              ],
            };
          }
        }

        const postVerifyElapsedMs = priorActiveElapsedMs + (Date.now() - execStartedMs);
        const postVerifyTokens = Number(totalUsage.input_tokens || 0) + Number(totalUsage.output_tokens || 0);
        const retryDecision = shouldSkipVerificationRetry({
          checkpointSignaled,
          elapsedMs: postVerifyElapsedMs,
          totalTimeoutMs: totalCfg.ms,
          tokensUsed: postVerifyTokens,
          maxTotalTokens,
          turn,
          maxTurns,
        });

        if (!lastVerification.ok && retriesUsed < maxRetries && turn < maxTurns) {
          if (retryDecision.skip) {
            verificationRetrySkippedReason = retryDecision.reason;
            if (typeof request.onStreamEvent === 'function') {
              request.onStreamEvent({
                type: 'thought',
                step_index: turn,
                thinking: `[CIERRE PRIORITARIO] Presupuesto ≥70% o reloj bajo (${verificationRetrySkippedReason}): se omite reintento de verificación para preservar entrega parcial verificable.`,
                tool_calls: [],
                tokens_in: totalUsage.input_tokens,
                tokens_out: totalUsage.output_tokens,
                cache_read_tokens: totalUsage.cache_read_tokens,
              });
            }
            break;
          }
          retriesUsed += 1;
          if (checkpointSignaled) retriesAfterCheckpoint += 1;
          messages.push({ role: 'assistant', content: finalText });
          messages.push({
            role: 'user',
            content: [
              `REINTENTO DE VERIFICACIÓN #${retriesUsed}/${maxRetries}: tu respuesta aún NO cumple la verificación del harness:`,
              ...lastVerification.issues.map((iss) => `- ${iss}`),
              'Usá las herramientas necesarias ahora, corregí lo faltante y respondé con la evidencia verificada.',
            ].join('\n'),
          });
          if (typeof request.onStreamEvent === 'function') {
            request.onStreamEvent({
              type: 'thought',
              step_index: turn,
              thinking: `[VERIFICACIÓN RETRY #${retriesUsed}] ${lastVerification.issues.join(' | ')}`,
              tool_calls: ['verify_closure'],
              tokens_in: totalUsage.input_tokens,
              tokens_out: totalUsage.output_tokens,
              cache_read_tokens: totalUsage.cache_read_tokens,
            });
          }
          if (typeof request.onTurnCommitted === 'function') {
            await request.onTurnCommitted({
              turn,
              messages: messages.map((m) => ({ ...m })),
              toolHistory: toolHistory.map((h) => ({ ...h })),
              usageDelta: { ...turnRes.usageObj },
              totalUsage: { ...totalUsage },
              activeElapsedMs: priorActiveElapsedMs + (Date.now() - execStartedMs),
              completed: false,
            });
          }
          continue;
        }
        if (typeof request.onTurnCommitted === 'function') {
          await request.onTurnCommitted({
            turn,
            messages: [...messages.map((m) => ({ ...m })), { role: 'assistant', content: finalText }],
            toolHistory: toolHistory.map((h) => ({ ...h })),
            usageDelta: { ...turnRes.usageObj },
            totalUsage: { ...totalUsage },
            activeElapsedMs: priorActiveElapsedMs + (Date.now() - execStartedMs),
            completed: true,
          });
        }
        break;
      }

      // Compuerta C12: si el loop agotó maxTurns sin pasar por verificación (ej. tool_call en turno final),
      // correr igual la verificación del harness y marcar fail-closed (jamás verification_ok=true sobre vacío).
      if (enableTools && !reachedVerification) {
        exhaustedMaxTurns = true;
        traceState.phase = TRACE_PHASES.VERIFICATION;
        const mutated = toolHistory.some((h) => h.ok && (h.name === 'edit_file' || h.name === 'write_file'));
        const candVerif = verifyCandidateClosure({
          cwd: request.cwd,
          prompt: request.prompt,
          responseText: finalText,
          toolHistory,
        });
        const issues = [...(candVerif.issues || []), `Límite de turnos agotado (${maxTurns}) sin respuesta textual final.`];
        if (request.harnessVerification !== false && (request.verifyCommand || mutated)) {
          harnessVerification = runHarnessVerification({
            cwd: request.cwd,
            verifyCommand: request.verifyCommand || null,
            sandboxEnv: request.sandboxEnv,
            timeoutMs: request.verifyTimeoutMs || 60000,
          });
          if (harnessVerification.ran && !harnessVerification.ok) {
            issues.push(`La verificación del harness FALLÓ: \`${harnessVerification.command}\` exit=${harnessVerification.exit_code}.`);
          }
        }
        lastVerification = { ok: false, issues: [...new Set(issues)] };
      }

      traceState.phase = TRACE_PHASES.CLOSURE;
      if (!lastVerification.ok && harnessVerification?.ran && !harnessVerification.ok) {
        finalText = `${finalText}\n\n[Verificación del harness: FALLÓ \`${harnessVerification.command}\` exit=${harnessVerification.exit_code} tras ${retriesUsed} reintento(s)${verificationRetrySkippedReason ? ` (cierre prioritario: ${verificationRetrySkippedReason})` : ''}. La entrega NO está verificada.]`;
      }
      if (finalText) yield { type: 'text', text: finalText };
      yield { type: 'usage', usage: totalUsage };
      yield {
        type: 'finish',
        reason: finalFinishReason,
        rawStdout: JSON.stringify({
          model: request.model || traceState.finalModel || null,
          response: finalText,
          num_turns: inferenceTurns,
          max_turns: maxTurns,
          max_total_tokens: maxTotalTokens || null,
          tool_calls: executedToolCount,
          verification_retries: retriesUsed,
          verification_retries_after_checkpoint: retriesAfterCheckpoint,
          verification_ok: lastVerification.ok,
          verification_retry_skipped_reason: verificationRetrySkippedReason,
          kv_prefix_mutations: kvPrefixMutations,
          harness_verification: harnessVerification,
          budget_checkpoint_signaled: checkpointSignaled,
          budget_checkpoint_axis: checkpointAxis,
          forced_closure_no_tools: forcedClosureNoTools,
          exhausted_max_turns: exhaustedMaxTurns,
          keep_alive: effectiveKeepAlive,
          active_elapsed_ms: priorActiveElapsedMs + (Date.now() - execStartedMs),
          ...(startTurn > 1 ? { resumed_from_turn: startTurn } : {}),
          tools_offered: enableTools ? offeredTools.map((t) => t.function.name) : [],
          ...((delegationStats.calls > 0 || String(request.taskCategory || request.category || '').toLowerCase() === 'delegation')
            ? { delegation: delegationStats }
            : {}),
          usage: totalUsage,
        }),
      };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } catch (err) {
      const abortInfo = extractAbortInfo(controller.signal, err);
      let finalErr;
      if (abortInfo.is_abort) {
        const origin = abortInfo.abort_origin || ABORT_ORIGINS.CALLER_CANCEL;
        const status = origin === ABORT_ORIGINS.CALLER_CANCEL ? 499 : 504;
        const msg = abortInfo.message || `Operación abortada (${origin}).`;
        const trace = buildCurrentTrace({
          abortOrigin: origin,
          errorCode: ERROR_CODES.PROVIDER_ABORTED,
          errorMessage: msg,
          triggerTimeoutMs: abortInfo.timeout_ms,
          triggerTimeoutSource: abortInfo.timeout_source,
        });
        finalErr = new GatewayError(ERROR_CODES.PROVIDER_ABORTED, msg, {
          status,
          retryable: false,
          detail: {
            abort_origin: origin,
            http_status: trace.http_status,
            timeout_ms: trace.timeout_ms,
            timeout_source: trace.timeout_source,
            failure_trace: trace,
          },
          cause: err,
        });
      } else if (err instanceof GatewayError) {
        const origin = err.detail?.abort_origin
          || (traceState.httpStatus ? classifyHttpAbortOrigin(traceState.httpStatus, err.message, providerHost) : ABORT_ORIGINS.NETWORK);
        const trace = buildCurrentTrace({
          abortOrigin: origin,
          errorCode: err.code,
          errorMessage: err.message,
        });
        err.detail = {
          ...(err.detail || {}),
          abort_origin: origin,
          http_status: trace.http_status,
          failure_trace: trace,
        };
        finalErr = err;
      } else {
        const msg = redactMotherPromptMarkers(safeErrorMessage(err));
        const trace = buildCurrentTrace({
          abortOrigin: ABORT_ORIGINS.NETWORK,
          errorCode: ERROR_CODES.PROVIDER_SERVER_ERROR,
          errorMessage: msg,
        });
        finalErr = new GatewayError(ERROR_CODES.PROVIDER_SERVER_ERROR, msg, {
          status: 502,
          retryable: true,
          detail: {
            abort_origin: ABORT_ORIGINS.NETWORK,
            http_status: trace.http_status,
            failure_trace: trace,
          },
          cause: err,
        });
      }

      if (typeof request.onStreamEvent === 'function') {
        try {
          request.onStreamEvent({
            type: 'failure_trace',
            step_index: traceState.turnIndex,
            trace: finalErr.detail.failure_trace,
          });
        } catch {
          // non-fatal callback error
        }
      }
      throw finalErr;
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onOuterAbort);
      this._activeControllers.delete(taskId);
    }
  }
}
