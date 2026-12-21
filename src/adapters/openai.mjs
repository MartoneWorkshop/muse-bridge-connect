/**
 * src/adapters/openai.mjs — `OpenAIAdapter` (Paso 071): doble modo Codex CLI + Responses/Chat API.
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-subagent-codex/src/run.ts: terminación segura por grupo de procesos +
 *     hechos de arranque seguros sin filtrar errores crudos del host.
 *   - @deepseek-ai/dsh-llm-pi-ai/src/adapter.ts: mapeo estricto de `reasoning.effort` sin clamp silencioso.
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
  resolveExecutableOnPath,
  runManagedSubprocess,
  wrapErrorWithTrace,
} from './base.mjs';
import { scrubbedParentEnv } from '../gateway/credential-proxy.mjs';

const SUPPORTED_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh']);

export class OpenAIAdapter extends ProviderAdapter {
  constructor({
    bin = process.env.CODEX_BIN || 'codex',
    baseUrl = 'https://api.openai.com/v1',
    credentialStore = null,
    fetchFn = globalThis.fetch,
    spawnFn = undefined,
    timeoutMs = 180_000,
  } = {}) {
    super({
      id: 'openai',
      label: 'OpenAI (Codex CLI + Responses/Chat API)',
      supportedModes: ['cli', 'api'],
      supportedEfforts: SUPPORTED_EFFORTS,
    });
    this.bin = bin;
    this.baseUrl = String(baseUrl).replace(/\/+$/, '');
    this.credentialStore = credentialStore;
    this.fetchFn = fetchFn;
    this.spawnFn = spawnFn;
    this.timeoutMs = timeoutMs;
  }

  _resolveApiKey(request = {}) {
    if (request.apiKey) return request.apiKey;
    const key = request.account?.credentialKey || 'openai/default';
    const rec = this.credentialStore?.resolve(key);
    return rec?.apiKey || rec?.token || null;
  }

  async detect() {
    const cliBin = resolveExecutableOnPath(this.bin);
    const hasApiKey = Boolean(this._resolveApiKey());
    const modes = [];
    if (cliBin) modes.push('cli');
    if (hasApiKey) modes.push('api');
    return {
      provider: this.id,
      available: modes.length > 0,
      modes,
      bin: cliBin,
      hasApiKey,
    };
  }

  async authenticate({ apiKey, accountId = 'default', ownerId = 'default' } = {}) {
    if (!apiKey || !this.credentialStore) {
      throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Se requiere apiKey y credentialStore para autenticar OpenAI.', { status: 400 });
    }
    return this.credentialStore.set(`openai/${accountId}`, {
      kind: 'api-key',
      provider: this.id,
      owner_id: ownerId,
      apiKey,
    });
  }

  async listModels({ apiKey = null, baseUrl = null, signal = undefined } = {}) {
    const key = apiKey || this._resolveApiKey();
    if (!key) {
      return [
        { id: 'gpt-5', provider: this.id },
        { id: 'gpt-4.1', provider: this.id },
        { id: 'o4-mini', provider: this.id },
      ];
    }
    const url = buildListingUrl(baseUrl || this.baseUrl, 'openai-responses');
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { Authorization: `Bearer ${key}` },
      signal,
    });
    if (!res.ok) {
      throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
    }
    const text = await readBoundedText(res);
    const parsed = JSON.parse(text);
    return (Array.isArray(parsed.data) ? parsed.data : []).map((m) => ({
      id: m.id,
      provider: this.id,
    }));
  }

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `oai_${Date.now()}`;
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
    const mode = request.mode || request.account?.mode || (this._resolveApiKey(request) ? 'api' : 'cli');

    async function* inner() {
      if (mode === 'cli') {
        const binPath = resolveExecutableOnPath(self.bin) || self.bin;
        const args = ['exec', '--json'];
        if (request.model) args.push('--model', request.model);
        if (request.effort) args.push('-c', `model_reasoning_effort="${request.effort}"`);
        args.push(String(request.prompt || ''));

        const env = request.sandboxEnv || scrubbedParentEnv(process.env, {
          ...(request.account?.profileHome ? { HOME: request.account.profileHome } : {}),
        });
        const outcome = await runManagedSubprocess({
          bin: binPath,
          args,
          cwd: request.cwd || process.cwd(),
          env,
          timeoutMs: request.timeoutMs || self.timeoutMs,
          timeoutSource: request.timeoutSource || (request.timeoutMs ? 'request_option' : 'adapter_default'),
          traceMeta: {
            provider: self.id,
            model: request.model || null,
            taskId,
            promptChars: String(request.prompt || '').length,
            streaming: true,
          },
          signal: controller.signal,
          ...(self.spawnFn ? { spawnFn: self.spawnFn } : {}),
        });
        if (outcome.exitCode !== 0) {
          throw classifyProviderError({
            status: outcome.exitCode === 429 ? 429 : null,
            message: outcome.stderr || outcome.stdout || `codex exited ${outcome.exitCode}`,
          });
        }
        let text = '';
        let usage = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
        for (const rawLine of outcome.stdout.split('\n')) {
          const line = rawLine.trim();
          if (!line.startsWith('{')) continue;
          try {
            const ev = JSON.parse(line);
            if (ev.type === 'item.completed' && ev.item?.text) text += ev.item.text;
            else if (typeof ev.text === 'string') text += ev.text;
            if (ev.usage) {
              usage = {
                input_tokens: Number(ev.usage.input_tokens || 0),
                output_tokens: Number(ev.usage.output_tokens || 0),
                cache_read_tokens: Number(ev.usage.cached_input_tokens || 0),
                cache_write_tokens: 0,
              };
            }
          } catch (err) {
            if (process.env.DEBUG_ADAPTERS === '1') process.stderr.write(`codex json skip: ${err.message}\n`);
          }
        }
        if (!text && outcome.stdout.trim()) text = outcome.stdout.trim();
        if (text) yield { type: 'text', text };
        yield { type: 'usage', usage };
        yield { type: 'finish', reason: 'completed' };
        return;
      }

      // Modo API directa (Responses API por defecto, o Chat Completions si apiFormat === 'chat')
      const apiKey = self._resolveApiKey(request);
      if (!apiKey) {
        throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Falta API key para OpenAI API.', { status: 401 });
      }
      const base = String(request.baseUrl || request.account?.baseUrl || self.baseUrl).replace(/\/+$/, '');
      const useChat = request.apiFormat === 'chat';
      const url = useChat ? `${base}/chat/completions` : `${base}/responses`;
      const payload = useChat
        ? {
          model: request.model || 'gpt-4.1',
          messages: [
            ...(request.system ? [{ role: 'system', content: String(request.system) }] : []),
            { role: 'user', content: String(request.prompt || '') },
          ],
          ...(request.effort ? { reasoning_effort: request.effort } : {}),
        }
        : {
          model: request.model || 'gpt-5',
          input: String(request.prompt || ''),
          ...(request.system ? { instructions: String(request.system) } : {}),
          ...(request.effort ? { reasoning: { effort: request.effort } } : {}),
        };

      const res = await self.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok) {
        throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
      }
      const data = await res.json();
      let text = '';
      if (useChat) {
        const choice = data.choices?.[0];
        text = choice?.message?.content || '';
        for (const tc of Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : []) {
          yield {
            type: 'tool_call',
            id: tc.id || null,
            name: tc.function?.name || 'unknown',
            argumentsRaw: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
          };
        }
      } else {
        text = data.output_text || '';
        if (!text && Array.isArray(data.output)) {
          for (const item of data.output) {
            for (const part of Array.isArray(item.content) ? item.content : []) {
              if (typeof part.text === 'string') text += part.text;
            }
          }
        }
      }
      if (text) yield { type: 'text', text };
      const u = data.usage || {};
      yield {
        type: 'usage',
        usage: {
          input_tokens: Number(u.input_tokens ?? u.prompt_tokens ?? 0),
          output_tokens: Number(u.output_tokens ?? u.completion_tokens ?? 0),
          cache_read_tokens: Number(u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0),
          cache_write_tokens: 0,
        },
      };
      yield { type: 'finish', reason: data.status || data.choices?.[0]?.finish_reason || 'completed' };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } catch (err) {
      if (isAbortLikeError(err, controller.signal)) {
        throw wrapErrorWithTrace(err, {
          signal: controller.signal,
          fallbackContext: {
            component: `adapter:${this.id}`,
            sourceFile: 'src/adapters/openai.mjs',
            provider: this.id,
            model: request.model || null,
            taskId,
            timeoutMs: request.timeoutMs || this.timeoutMs,
            timeoutSource: request.timeoutSource || (request.timeoutMs ? 'request_option' : 'adapter_default'),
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
