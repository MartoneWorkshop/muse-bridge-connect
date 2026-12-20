/**
 * src/adapters/openai-compat.mjs — `GenericOpenAICompatAdapter` (Paso 072):
 * Ollama local, OpenRouter, vLLM, LM Studio, DeepSeek API y gateways compatibles OpenAI.
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-llm-pi-ai/src/discovery.ts: buildListingUrl preservando subrutas de prefijo
 *     + readBoundedText con tope duro de 4 MiB para evitar OOM en endpoints mal configurados.
 * Implementado bajo gobernanza INAGATE.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';
import {
  MAX_DISCOVERY_RESPONSE_BYTES,
  ProviderAdapter,
  buildListingUrl,
  classifyProviderError,
  enforceAdapterStreamContract,
  readBoundedText,
} from './base.mjs';
import {
  LOCAL_AGENT_SYSTEM_PROMPT,
  WORKSPACE_TOOL_SCHEMAS,
  executeLocalTool,
  parseFallbackXmlToolCalls,
  resolveInsideCwd,
  verifyCandidateClosure,
} from './local-tools.mjs';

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
async function consumeOpenAISseStream(res, { onChunk }) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let rawContent = '';
  let explicitReasoning = '';
  let finishReason = 'stop';
  let responseModel = null;
  let usageObj = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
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
      }, { isToolDelta: !deltaOut && sawToolDelta });
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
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

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `compat_${Date.now()}`;
    const controller = new AbortController();
    this._activeControllers.set(taskId, controller);
    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const totalTimeoutMs = request.timeoutMs ? Math.max(5000, Number(request.timeoutMs)) : 0;
    const timeoutTimer = totalTimeoutMs > 0
      ? setTimeout(() => controller.abort(), totalTimeoutMs)
      : null;
    timeoutTimer?.unref?.();

    const self = this;
    async function invokeSingleTurn({ url, headers, model, messages, effort, wantStream, withTools, stepIndex }) {
      const payload = {
        model,
        messages,
        ...(effort ? { reasoning_effort: effort } : {}),
        ...(withTools ? { tools: WORKSPACE_TOOL_SCHEMAS, tool_choice: 'auto' } : {}),
        ...(wantStream ? { stream: true, stream_options: { include_usage: true } } : {}),
      };

      const turnStartedAt = Date.now();
      let waitTimer = null;
      if (typeof request.onStreamEvent === 'function') {
        waitTimer = setInterval(() => {
          try {
            request.onStreamEvent({
              type: 'waiting',
              step_index: stepIndex,
              wait_ms: Date.now() - turnStartedAt,
            });
          } catch {
            // non-fatal progress callback error
          }
        }, 12000);
        waitTimer.unref?.();
      }

      let res;
      // Tunel Cloudflare (quick tunnel): 524 = origen sin primer byte en ~100s.
      // El streaming fluye una vez que Ollama emite; el riesgo es el think
      // previo al primer token en modelos grandes. Reintento unico con
      // reasoning_effort=low acorta ese think. 530 no se reintenta aca:
      // origen muerto, lo corta el circuit-breaker de la banca.
      for (let attempt = 0; attempt <= 1; attempt++) {
        const attemptPayload = attempt === 0 ? payload : { ...payload, reasoning_effort: 'low' };
        try {
          res = await self.fetchFn(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(attemptPayload),
            signal: controller.signal,
          });
        } catch (fetchErr) {
          if (attempt === 0 && !controller.signal.aborted) {
            await new Promise((r) => setTimeout(r, 3000));
            continue;
          }
          throw fetchErr;
        }
        if (res.ok || attempt === 1 || !RETRYABLE_TUNNEL_STATUS.has(res.status)) break;
        await res.text().catch(() => '');
        await new Promise((r) => setTimeout(r, 3000));
      }
      if (waitTimer) {
        clearInterval(waitTimer);
        waitTimer = null;
      }
      if (!res.ok) {
        const rawErr = await res.text().catch(() => '');
        throw classifyProviderError({ status: res.status, message: summarizeHttpErrorBody(res.status, rawErr), headers: res.headers });
      }

      const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase();
      let rawContent = '';
      let explicitReasoning = '';
      let toolCalls = [];
      let usageObj = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
      let finishReason = 'stop';
      let responseModel = null;

      if (contentType.includes('text/event-stream') && res.body) {
        let pendingDelta = '';
        let lastEmitAt = 0;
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
            if (meta?.isToolDelta && typeof request.onStreamEvent === 'function' && (Date.now() - lastEmitAt) >= 250) {
              request.onStreamEvent({
                type: 'step_update',
                step_index: stepIndex,
                text_delta: '',
                tool_delta: true,
                usage: uNow,
              });
              lastEmitAt = Date.now();
              return;
            }
            pendingDelta += deltaText;
            if (pendingDelta.length >= 8 || deltaText.includes('\n') || (Date.now() - lastEmitAt) >= 60) {
              flushDelta(uNow);
            }
          },
        });
        flushDelta(streamed.usageObj);
        rawContent = streamed.rawContent;
        explicitReasoning = streamed.explicitReasoning;
        toolCalls = streamed.toolCalls;
        usageObj = streamed.usageObj;
        finishReason = streamed.finishReason;
        responseModel = streamed.responseModel;
      } else {
        const data = await res.json();
        const choice = data.choices?.[0];
        rawContent = choice?.message?.content || '';
        explicitReasoning = choice?.message?.reasoning_content || choice?.message?.reasoning || '';
        toolCalls = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
        const u = data.usage || {};
        usageObj = {
          input_tokens: Number(u.prompt_tokens || 0),
          output_tokens: Number(u.completion_tokens || 0),
          cache_read_tokens: Number(u.prompt_tokens_details?.cached_tokens || 0),
          cache_write_tokens: 0,
        };
        finishReason = choice?.finish_reason || 'stop';
        responseModel = data.model || null;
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

      return {
        reasoning,
        text: finalText,
        toolCalls,
        usageObj,
        finishReason,
        responseModel,
      };
    }

    function compactMessagesWindow(msgs) {
      if (msgs.length <= 6) return msgs;
      const headCount = 2;
      const tailStart = msgs.length - 4;
      return msgs.map((m, idx) => {
        if (idx >= headCount && idx < tailStart && m.role === 'tool' && typeof m.content === 'string' && m.content.length > 800) {
          return { ...m, content: `${m.content.slice(0, 800)}...[recortado]` };
        }
        return m;
      });
    }

    async function* inner() {
      const base = String(request.baseUrl || request.account?.baseUrl || self.baseUrl).replace(/\/+$/, '');
      const key = self._resolveApiKey(request);
      const url = `${base}/chat/completions`;
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers.Authorization = `Bearer ${key}`;

      const wantStream = request.stream !== false;
      if (wantStream) {
        headers.Accept = 'text/event-stream, application/json';
        headers['Cache-Control'] = 'no-cache';
      }
      const enableTools = Boolean(request.cwd && request.enableTools !== false);
      const maxTurns = enableTools ? Math.max(4, Math.min(16, Number(request.maxTurns || 12))) : 1;
      const maxRetries = enableTools ? Math.max(0, Math.min(3, Number(request.maxVerificationRetries ?? 2))) : 0;

      const systemContent = enableTools
        ? [request.system, LOCAL_AGENT_SYSTEM_PROMPT].filter(Boolean).join('\n\n')
        : (request.system ? String(request.system) : null);

      const userPrompt = enableTools
        ? `${String(request.prompt || '')}\n\n[Recordatorio operativo: pensá (<think>) y respondé SIEMPRE en español; inspeccioná y verificá el workspace real con tus herramientas antes de responder.]`
        : String(request.prompt || '');
      const messages = [
        ...(systemContent ? [{ role: 'system', content: systemContent }] : []),
        { role: 'user', content: userPrompt },
      ];

      const totalUsage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
      const toolHistory = [];
      let executedToolCount = 0;
      let inferenceTurns = 0;
      let retriesUsed = 0;
      let lastVerification = { ok: true, issues: [] };
      let finalText = '';
      let finalFinishReason = 'stop';
      let finalModel = request.model || 'llama3.2';

      for (let turn = 1; turn <= maxTurns; turn++) {
        inferenceTurns += 1;
        const turnRes = await invokeSingleTurn({
          url,
          headers,
          model: request.model || 'llama3.2',
          messages: compactMessagesWindow(messages),
          effort: request.effort || null,
          wantStream,
          withTools: enableTools,
          stepIndex: turn,
        });

        totalUsage.input_tokens += turnRes.usageObj.input_tokens;
        totalUsage.output_tokens += turnRes.usageObj.output_tokens;
        totalUsage.cache_read_tokens += turnRes.usageObj.cache_read_tokens;
        totalUsage.cache_write_tokens += turnRes.usageObj.cache_write_tokens;
        finalFinishReason = turnRes.finishReason;
        if (turnRes.responseModel) finalModel = turnRes.responseModel;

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

        if (enableTools && turnRes.toolCalls.length > 0) {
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

            const result = executeLocalTool(tName, tArgs, {
              cwd: request.cwd,
              sandboxEnv: request.sandboxEnv,
            });
            let relPath = result.path || previewPath;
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
              content: JSON.stringify(result),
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
        lastVerification = verifyCandidateClosure({
          cwd: request.cwd,
          prompt: request.prompt,
          responseText: finalText,
          toolHistory,
        });

        if (!lastVerification.ok && retriesUsed < maxRetries && turn < maxTurns) {
          retriesUsed += 1;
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
          continue;
        }
        break;
      }

      if (finalText) yield { type: 'text', text: finalText };
      yield { type: 'usage', usage: totalUsage };
      yield {
        type: 'finish',
        reason: finalFinishReason,
        rawStdout: JSON.stringify({
          model: request.model || finalModel || null,
          response: finalText,
          num_turns: inferenceTurns,
          tool_calls: executedToolCount,
          verification_retries: retriesUsed,
          verification_ok: lastVerification.ok,
          usage: totalUsage,
        }),
      };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      signal?.removeEventListener('abort', onOuterAbort);
      this._activeControllers.delete(taskId);
    }
  }
}
