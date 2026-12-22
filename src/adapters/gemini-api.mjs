/**
 * src/adapters/gemini-api.mjs — `GeminiApiAdapter` (Paso 072): Google AI Studio / Vertex REST API.
 *
 * Patrón adaptado de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-llm-pi-ai/src/discovery.ts: `x-goog-api-key` + `GET {baseURL}/models?pageSize=1000`
 *     con tope 4 MiB en dos etapas.
 * Implementado bajo gobernanza INAGATE.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';
import {
  ABORT_ORIGINS,
  ProviderAdapter,
  buildListingUrl,
  classifyProviderError,
  createAbortReason,
  enforceAdapterStreamContract,
  extractAbortInfo,
  isAbortLikeError,
  readBoundedText,
  wrapErrorWithTrace,
} from './base.mjs';

const SUPPORTED_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high']);
const EFFORT_BUDGET_MAP = Object.freeze({ none: 0, low: 1024, medium: 8192, high: 24576 });

export class GeminiApiAdapter extends ProviderAdapter {
  constructor({
    baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
    credentialStore = null,
    fetchFn = globalThis.fetch,
  } = {}) {
    super({
      id: 'gemini_api',
      label: 'Google Gemini API (AI Studio / Vertex)',
      supportedModes: ['api'],
      supportedEfforts: SUPPORTED_EFFORTS,
    });
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.credentialStore = credentialStore;
    this.fetchFn = fetchFn;
  }

  _resolveApiKey(request = {}) {
    if (request.apiKey) return request.apiKey;
    const key = request.account?.credentialKey || 'gemini_api/default';
    const rec = this.credentialStore?.resolve(key);
    return rec?.apiKey || rec?.token || null;
  }

  async detect() {
    const hasApiKey = Boolean(this._resolveApiKey());
    return {
      provider: this.id,
      available: hasApiKey,
      modes: hasApiKey ? ['api'] : [],
      hasApiKey,
    };
  }

  async authenticate({ apiKey, accountId = 'default', ownerId = 'default' } = {}) {
    if (!apiKey || !this.credentialStore) {
      throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Se requiere apiKey y credentialStore para Gemini API.', { status: 400 });
    }
    return this.credentialStore.set(`gemini_api/${accountId}`, {
      kind: 'api-key',
      provider: this.id,
      owner_id: ownerId,
      apiKey,
    });
  }

  async listModels({ apiKey = null, baseUrl = null, signal = undefined } = {}) {
    const key = apiKey || this._resolveApiKey();
    if (!key) return [];
    const url = buildListingUrl(baseUrl || this.baseUrl, 'google-generative-ai');
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { 'x-goog-api-key': key },
      signal,
    });
    if (!res.ok) {
      throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
    }
    const text = await readBoundedText(res);
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed.models) ? parsed.models : []).map((m) => ({
      id: String(m.name || '').replace(/^models\//, ''),
      name: m.displayName || m.name,
      contextWindow: m.inputTokenLimit || undefined,
      maxOutputTokens: m.outputTokenLimit || undefined,
      provider: this.id,
    }));
  }

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `gem_${Date.now()}`;
    const controller = new AbortController();
    this._activeControllers.set(taskId, controller);
    const onOuterAbort = () => {
      const info = extractAbortInfo(signal, null);
      controller.abort(createAbortReason(info.abort_origin || ABORT_ORIGINS.CALLER_CANCEL, {
        message: info.message || 'Ejecución cancelada por señal externa.',
        timeoutMs: info.timeout_ms,
        timeoutSource: info.timeout_source,
        source: info.source || 'external_signal',
        taskId,
      }));
    };
    if (signal?.aborted) onOuterAbort();
    else signal?.addEventListener('abort', onOuterAbort, { once: true });

    const self = this;
    async function* inner() {
      if (controller.signal.aborted) {
        throw controller.signal.reason || new DOMException('This operation was aborted', 'AbortError');
      }
      const apiKey = self._resolveApiKey(request);
      if (!apiKey) {
        throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Falta API key para Gemini API.', { status: 401 });
      }
      const model = String(request.model || 'gemini-2.5-flash').replace(/^models\//, '');
      const base = String(request.baseUrl || request.account?.baseUrl || self.baseUrl).replace(/\/+$/, '');
      const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
      const payload = {
        contents: [{ role: 'user', parts: [{ text: String(request.prompt || '') }] }],
      };
      if (request.system) {
        payload.systemInstruction = { parts: [{ text: String(request.system) }] };
      }
      if (request.effort) {
        payload.generationConfig = {
          thinkingConfig: { thinkingBudget: EFFORT_BUDGET_MAP[request.effort] },
        };
      }

      const res = await self.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
      }
      const data = await res.json();
      const cand = data.candidates?.[0];
      let text = '';
      for (const part of Array.isArray(cand?.content?.parts) ? cand.content.parts : []) {
        if (typeof part.text === 'string') text += part.text;
        if (part.functionCall) {
          yield {
            type: 'tool_call',
            id: part.functionCall.id || null,
            name: part.functionCall.name || 'unknown',
            argumentsRaw: JSON.stringify(part.functionCall.args ?? {}),
          };
        }
      }
      if (text) yield { type: 'text', text };
      const u = data.usageMetadata || {};
      yield {
        type: 'usage',
        usage: {
          input_tokens: Number(u.promptTokenCount || 0),
          output_tokens: Number(u.candidatesTokenCount || 0),
          cache_read_tokens: Number(u.cachedContentTokenCount || 0),
          cache_write_tokens: 0,
        },
      };
      yield { type: 'finish', reason: cand?.finishReason || 'STOP' };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } catch (err) {
      if (isAbortLikeError(err, controller.signal)) {
        throw wrapErrorWithTrace(err, {
          signal: controller.signal,
          fallbackContext: {
            component: `adapter:${this.id}`,
            sourceFile: 'src/adapters/gemini-api.mjs',
            provider: this.id,
            model: request.model || 'gemini-2.5-flash',
            taskId,
            promptChars: String(request.prompt || '').length,
          },
        });
      }
      throw err;
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      this._activeControllers.delete(taskId);
    }
  }
}
