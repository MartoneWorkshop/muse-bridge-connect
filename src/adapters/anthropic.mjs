/**
 * src/adapters/anthropic.mjs — `AnthropicAdapter` (Paso 070): doble modo Claude CLI + API directa.
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-subagent-claude-code/src/process.ts: sdkEnvironmentOverlay con tombstones `undefined`.
 *   - @deepseek-ai/dsh-llm-pi-ai/src/discovery.ts: `anthropic-version: 2023-06-01` + `GET {root}/v1/models?limit=1000`.
 * Implementado bajo gobernanza INAGATE (cero dependencia a @anthropic-ai/claude-agent-sdk).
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
import { scrubbedParentEnv, sdkEnvironmentOverlay } from '../gateway/credential-proxy.mjs';

const ANTHROPIC_VERSION = '2023-06-01';
const SUPPORTED_EFFORTS = Object.freeze(['low', 'medium', 'high', 'max']);

export function parseClaudeStreamJson(ndjsonText) {
  let text = '';
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  const toolCalls = [];

  for (const rawLine of String(ndjsonText || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.startsWith('{')) continue;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch (err) {
      if (process.env.DEBUG_ADAPTERS === '1') process.stderr.write(`claude stream-json skip: ${err.message}\n`);
      continue;
    }
    if (frame.type === 'assistant' && Array.isArray(frame.message?.content)) {
      for (const block of frame.message.content) {
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id || null,
            name: block.name || 'unknown',
            argumentsRaw: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
          });
        }
      }
    } else if (frame.type === 'result') {
      if (!text && typeof frame.result === 'string') text = frame.result;
      const u = frame.usage || {};
      inputTokens = Number(u.input_tokens || 0);
      outputTokens = Number(u.output_tokens || 0);
      cacheReadTokens = Number(u.cache_read_input_tokens || 0);
      cacheWriteTokens = Number(u.cache_creation_input_tokens || 0);
    }
  }
  return {
    text,
    toolCalls,
    usage: {
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
    },
  };
}

export class AnthropicAdapter extends ProviderAdapter {
  constructor({
    bin = process.env.CLAUDE_BIN || 'claude',
    baseUrl = 'https://api.anthropic.com',
    credentialStore = null,
    fetchFn = globalThis.fetch,
    spawnFn = undefined,
    timeoutMs = 180_000,
  } = {}) {
    super({
      id: 'anthropic',
      label: 'Anthropic (Claude CLI + API)',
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
    const key = request.account?.credentialKey || 'anthropic/default';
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
      throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Se requiere apiKey y credentialStore para autenticar Anthropic API.', { status: 400 });
    }
    return this.credentialStore.set(`anthropic/${accountId}`, {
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
        { id: 'claude-sonnet-4-6', provider: this.id },
        { id: 'claude-opus-4-6', provider: this.id },
        { id: 'claude-haiku-4-5', provider: this.id },
      ];
    }
    const url = buildListingUrl(baseUrl || this.baseUrl, 'anthropic-messages');
    const res = await this.fetchFn(url, {
      method: 'GET',
      headers: { 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
      signal,
    });
    if (!res.ok) {
      throw classifyProviderError({ status: res.status, message: await res.text().catch(() => ''), headers: res.headers });
    }
    const bodyText = await readBoundedText(res);
    const parsed = JSON.parse(bodyText);
    return (Array.isArray(parsed.data) ? parsed.data : []).map((m) => ({
      id: m.id,
      name: m.display_name || m.id,
      provider: this.id,
    }));
  }

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `ant_${Date.now()}`;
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
        const args = ['-p', String(request.prompt || ''), '--output-format', 'stream-json', '--verbose'];
        if (request.model) args.push('--model', request.model);
        if (request.effort) args.push('--effort', request.effort);
        const baseClean = request.sandboxEnv || scrubbedParentEnv(process.env, {
          ...(request.account?.profileHome ? { HOME: request.account.profileHome } : {}),
        });
        const tombstones = sdkEnvironmentOverlay(baseClean, process.env);
        const finalEnv = {};
        for (const [k, v] of Object.entries(tombstones)) {
          if (v !== undefined) finalEnv[k] = String(v);
        }
        const outcome = await runManagedSubprocess({
          bin: binPath,
          args,
          cwd: request.cwd || process.cwd(),
          env: finalEnv,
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
            message: outcome.stderr || outcome.stdout || `claude exited ${outcome.exitCode}`,
          });
        }
        const parsed = parseClaudeStreamJson(outcome.stdout);
        for (const tc of parsed.toolCalls) yield { type: 'tool_call', ...tc };
        if (parsed.text) yield { type: 'text', text: parsed.text };
        yield { type: 'usage', usage: parsed.usage };
        yield { type: 'finish', reason: 'completed' };
        return;
      }

      // Modo API directa POST /v1/messages con prompt caching opcional
      const apiKey = self._resolveApiKey(request);
      if (!apiKey) {
        throw new GatewayError(ERROR_CODES.PROVIDER_AUTH_FAILED, 'Falta API key para Anthropic API.', { status: 401 });
      }
      const base = String(request.baseUrl || request.account?.baseUrl || self.baseUrl).replace(/\/+$/, '');
      const url = base.endsWith('/v1') ? `${base}/messages` : `${base}/v1/messages`;
      const payload = {
        model: request.model || 'claude-sonnet-4-6',
        max_tokens: Number(request.maxTokens) || 4096,
        messages: [{ role: 'user', content: String(request.prompt || '') }],
      };
      if (request.system) {
        payload.system = [{ type: 'text', text: String(request.system), cache_control: { type: 'ephemeral' } }];
      }
      if (request.effort) {
        payload.output_config = { effort: request.effort };
      }

      const res = await self.fetchFn(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': ANTHROPIC_VERSION,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw classifyProviderError({ status: res.status, message: errText, headers: res.headers });
      }
      const data = await res.json();
      let text = '';
      for (const block of Array.isArray(data.content) ? data.content : []) {
        if (block.type === 'text' && typeof block.text === 'string') text += block.text;
        if (block.type === 'tool_use') {
          yield {
            type: 'tool_call',
            id: block.id || null,
            name: block.name || 'unknown',
            argumentsRaw: typeof block.input === 'string' ? block.input : JSON.stringify(block.input ?? {}),
          };
        }
      }
      if (text) yield { type: 'text', text };
      const u = data.usage || {};
      yield {
        type: 'usage',
        usage: {
          input_tokens: Number(u.input_tokens || 0),
          output_tokens: Number(u.output_tokens || 0),
          cache_read_tokens: Number(u.cache_read_input_tokens || 0),
          cache_write_tokens: Number(u.cache_creation_input_tokens || 0),
        },
      };
      yield { type: 'finish', reason: data.stop_reason || 'completed' };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } catch (err) {
      if (isAbortLikeError(err, controller.signal)) {
        throw wrapErrorWithTrace(err, {
          signal: controller.signal,
          fallbackContext: {
            component: `adapter:${this.id}`,
            sourceFile: 'src/adapters/anthropic.mjs',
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
