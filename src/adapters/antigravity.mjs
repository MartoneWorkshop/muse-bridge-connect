/**
 * src/adapters/antigravity.mjs — `AntigravityAdapter` (Paso 069).
 *
 * Envuelve el CLI `agy` con soporte multi-cuenta por perfil (`HOME`), atribución HMAC `INAGATE_*` (T6),
 * scrubbing de entorno (`scrubbedParentEnv`), terminación limpia por process group y cero scraper `tmux`.
 */

import {
  ProviderAdapter,
  classifyProviderError,
  enforceAdapterStreamContract,
  resolveExecutableOnPath,
  runManagedSubprocess,
} from './base.mjs';
import { scrubbedParentEnv } from '../gateway/credential-proxy.mjs';

const SUPPORTED_EFFORTS = Object.freeze(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

export function parseAgyJsonUsage(rawText) {
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let text = String(rawText || '');

  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.result === 'string') text = parsed.result;
        else if (typeof parsed.response === 'string') text = parsed.response;
        else if (typeof parsed.text === 'string') text = parsed.text;
        const u = parsed.usage || parsed.stats?.usage || {};
        inputTokens = Number(u.input_tokens ?? u.prompt_tokens ?? u.inputTokens ?? 0) || 0;
        outputTokens = Number(u.output_tokens ?? u.completion_tokens ?? u.outputTokens ?? 0) || 0;
        cacheReadTokens = Number(u.cache_read_input_tokens ?? u.cached_tokens ?? u.cacheReadTokens ?? 0) || 0;
      }
    } catch (err) {
      // Salida textual libre: se conserva sin fallar.
      if (process.env.DEBUG_ADAPTERS === '1') process.stderr.write(`agy json parse fallback: ${err.message}\n`);
    }
  }
  return { text, usage: { input_tokens: inputTokens, output_tokens: outputTokens, cache_read_tokens: cacheReadTokens, cache_write_tokens: 0 } };
}

export class AntigravityAdapter extends ProviderAdapter {
  constructor({
    bin = process.env.AGY_BIN || 'agy',
    defaultModel = null,
    spawnFn = undefined,
    timeoutMs = 180_000,
  } = {}) {
    super({
      id: 'antigravity',
      label: 'Antigravity CLI (agy)',
      supportedModes: ['cli'],
      supportedEfforts: SUPPORTED_EFFORTS,
    });
    this.bin = bin;
    this.defaultModel = defaultModel;
    this.spawnFn = spawnFn;
    this.timeoutMs = timeoutMs;
  }

  async detect() {
    const resolved = resolveExecutableOnPath(this.bin);
    return {
      provider: this.id,
      available: Boolean(resolved),
      modes: resolved ? ['cli'] : [],
      bin: resolved,
    };
  }

  async authenticate({ profileHome = null } = {}) {
    const det = await this.detect();
    return { ok: det.available, provider: this.id, mode: 'cli', profileHome };
  }

  async listModels() {
    // Sin hardcodear modelo motor único: catálogo informativo compatible con CLI agy
    return [
      { id: 'gemini-3.8-flash-high', provider: this.id, supportsEffort: true },
      { id: 'gemini-3.8-flash-low', provider: this.id, supportsEffort: true },
      { id: 'gemini-3-pro', provider: this.id, supportsEffort: true },
    ];
  }

  async *execute(request = {}, { signal = undefined } = {}) {
    this.validateOptions(request);
    const taskId = request.taskId || `agy_${Date.now()}`;
    const controller = new AbortController();
    this._activeControllers.set(taskId, controller);

    const onOuterAbort = () => controller.abort();
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    const self = this;
    async function* inner() {
      const binPath = resolveExecutableOnPath(self.bin) || self.bin;
      const args = [];
      const model = request.model || self.defaultModel;
      if (model) args.push('--model', model);
      args.push('--dangerously-skip-permissions');
      if (request.disableSlashCommands !== false) args.push('--disable-slash-commands');
      args.push('--output-format', request.outputFormat || 'json');
      if (request.effort) args.push('--effort', request.effort);
      if (request.noServer) args.push('--no-server');
      args.push('--print', String(request.prompt || ''));

      const env = request.sandboxEnv || scrubbedParentEnv(process.env, {
        ...(request.account?.profileHome ? { HOME: request.account.profileHome } : {}),
        ...(request.attributionEnv || {}),
      });

      const outcome = await runManagedSubprocess({
        bin: binPath,
        args,
        cwd: request.cwd || process.cwd(),
        env,
        timeoutMs: request.timeoutMs || self.timeoutMs,
        signal: controller.signal,
        ...(self.spawnFn ? { spawnFn: self.spawnFn } : {}),
      });

      if (outcome.exitCode !== 0) {
        throw classifyProviderError({
          status: outcome.exitCode === 429 ? 429 : null,
          message: outcome.stderr || outcome.stdout || `agy exited with code ${outcome.exitCode}`,
        });
      }

      const parsed = parseAgyJsonUsage(outcome.stdout);
      if (parsed.text) {
        yield { type: 'text', text: parsed.text };
      }
      yield { type: 'usage', usage: parsed.usage };
      yield { type: 'finish', reason: 'completed', rawStdout: outcome.stdout };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } finally {
      signal?.removeEventListener('abort', onOuterAbort);
      this._activeControllers.delete(taskId);
    }
  }
}
