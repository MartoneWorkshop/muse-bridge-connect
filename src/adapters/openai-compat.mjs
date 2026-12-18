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

    const self = this;
    async function* inner() {
      const base = String(request.baseUrl || request.account?.baseUrl || self.baseUrl).replace(/\/+$/, '');
      const key = self._resolveApiKey(request);
      const url = `${base}/chat/completions`;
      const headers = { 'Content-Type': 'application/json' };
      if (key) headers.Authorization = `Bearer ${key}`;

      const payload = {
        model: request.model || 'llama3.2',
        messages: [
          ...(request.system ? [{ role: 'system', content: String(request.system) }] : []),
          { role: 'user', content: String(request.prompt || '') },
        ],
        ...(request.effort ? { reasoning_effort: request.effort } : {}),
      };

      const res = await self.fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
      }
      const data = await res.json();
      const choice = data.choices?.[0];
      const text = choice?.message?.content || '';
      for (const tc of Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []) {
        yield {
          type: 'tool_call',
          id: tc.id || null,
          name: tc.function?.name || 'unknown',
          argumentsRaw: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
        };
      }
      if (text) yield { type: 'text', text };
      const u = data.usage || {};
      yield {
        type: 'usage',
        usage: {
          input_tokens: Number(u.prompt_tokens || 0),
          output_tokens: Number(u.completion_tokens || 0),
          cache_read_tokens: Number(u.prompt_tokens_details?.cached_tokens || 0),
          cache_write_tokens: 0,
        },
      };
      yield { type: 'finish', reason: choice?.finish_reason || 'stop' };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      this._activeControllers.delete(taskId);
    }
  }
}
