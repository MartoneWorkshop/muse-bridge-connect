/**
 * src/adapters/antigravity.mjs — `AntigravityAdapter` (Paso 069).
 *
 * Envuelve el CLI `agy` con soporte multi-cuenta por perfil (`HOME`), atribución HMAC `INAGATE_*` (T6),
 * scrubbing de entorno (`scrubbedParentEnv`), terminación limpia por process group y cero scraper `tmux`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ABORT_ORIGINS,
  ProviderAdapter,
  classifyProviderError,
  createAbortReason,
  enforceAdapterStreamContract,
  extractAbortInfo,
  isAbortLikeError,
  resolveExecutableOnPath,
  runManagedSubprocess,
  wrapErrorWithTrace,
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

      const onStream = typeof request.onStreamEvent === 'function' ? request.onStreamEvent : null;
      let conversationId = null;
      let streamFinalResult = null;
      let lastTranscriptLineCount = 0;
      const seenTranscriptSteps = new Set();

      const pollTranscript = () => {
        if (!conversationId || !onStream) return;
        const homeDir = env.HOME || request.account?.profileHome || os.homedir();
        const candidates = [
          path.join(homeDir, '.gemini', 'antigravity-cli', 'brain', String(conversationId), '.system_generated', 'logs', 'transcript.jsonl'),
          path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', String(conversationId), '.system_generated', 'logs', 'transcript.jsonl'),
        ];
        const tPath = candidates.find((p) => fs.existsSync(p));
        if (!tPath) return;
        try {
          const lines = fs.readFileSync(tPath, 'utf8').split('\n').filter((l) => l.trim());
          if (lines.length <= lastTranscriptLineCount) return;
          for (let i = lastTranscriptLineCount; i < lines.length; i++) {
            let entry;
            try { entry = JSON.parse(lines[i]); } catch { continue; }
            const stepKey = `${entry.step_index ?? i}:${entry.type}`;
            if (entry.type === 'PLANNER_RESPONSE' && !seenTranscriptSteps.has(stepKey)) {
              seenTranscriptSteps.add(stepKey);
              onStream({
                type: 'thought',
                conversation_id: conversationId,
                step_index: entry.step_index ?? i,
                model: entry.model || model || null,
                thinking: typeof entry.thinking === 'string' ? entry.thinking : '',
                tool_calls: Array.isArray(entry.tool_calls) ? entry.tool_calls.map((tc) => tc.name || tc) : [],
                tokens_in: Number(entry.input_tokens || 0),
                tokens_out: Number(entry.output_tokens || 0),
                cache_read_tokens: Number(entry.cache_read_tokens || 0),
              });
            } else if (entry.type === 'GENERIC' && entry.exit_code !== undefined) {
              onStream({
                type: 'tool_result',
                conversation_id: conversationId,
                step_index: entry.step_index ?? i,
                exit_code: entry.exit_code,
                excerpt: String(entry.content || '').slice(0, 260),
              });
            }
          }
          lastTranscriptLineCount = lines.length;
        } catch {
          // Non-fatal: transcript polling skips partial writes
        }
      };

      const transcriptTimer = onStream ? setInterval(pollTranscript, 350) : null;
      transcriptTimer?.unref?.();

      let outcome;
      try {
        outcome = await runManagedSubprocess({
          bin: binPath,
          args,
          cwd: request.cwd || process.cwd(),
          env,
          timeoutMs: request.timeoutMs || self.timeoutMs,
          timeoutSource: request.timeoutSource || (request.timeoutMs ? 'request_option' : 'adapter_default'),
          traceMeta: {
            provider: self.id,
            model: model || null,
            taskId,
            promptChars: String(request.prompt || '').length,
            streaming: Boolean(request.outputFormat === 'stream-json'),
          },
          signal: controller.signal,
          ...(self.spawnFn ? { spawnFn: self.spawnFn } : {}),
          onStdoutLine: (line) => {
            if (!line.startsWith('{')) return;
            try {
              const ev = JSON.parse(line);
              if (ev.conversation_id && !conversationId) {
                conversationId = ev.conversation_id;
              }
              if (ev.event === 'init' && onStream) {
                onStream({ type: 'init', conversation_id: conversationId, init: ev.init || {} });
              } else if (ev.event === 'step_update' && ev.step_update) {
                const su = ev.step_update;
                if (su.conversation_id && !conversationId) conversationId = su.conversation_id;
                if (onStream) {
                  onStream({
                    type: 'step_update',
                    conversation_id: conversationId,
                    step_index: su.step_index,
                    state: su.state,
                    step_type: su.step_type,
                    text_delta: su.text_delta || '',
                    usage: su.usage || null,
                  });
                }
                pollTranscript();
              } else if (ev.event === 'result' && ev.result) {
                streamFinalResult = ev.result;
                if (ev.result.conversation_id) conversationId = ev.result.conversation_id;
                pollTranscript();
              }
            } catch {
              // ignore non-JSON line
            }
          },
        });
      } finally {
        if (transcriptTimer) clearInterval(transcriptTimer);
      }

      if (outcome.exitCode !== 0) {
        throw classifyProviderError({
          status: outcome.exitCode === 429 ? 429 : null,
          message: outcome.stderr || outcome.stdout || `agy exited with code ${outcome.exitCode}`,
        });
      }

      const normalizedStdout = streamFinalResult
        ? JSON.stringify(streamFinalResult)
        : outcome.stdout;
      const parsed = parseAgyJsonUsage(normalizedStdout);
      if (parsed.text) {
        yield { type: 'text', text: parsed.text };
      }
      yield { type: 'usage', usage: parsed.usage };
      yield { type: 'finish', reason: 'completed', rawStdout: normalizedStdout };
    }

    try {
      yield* enforceAdapterStreamContract(inner(), { signal: controller.signal });
    } catch (err) {
      if (isAbortLikeError(err, controller.signal)) {
        throw wrapErrorWithTrace(err, {
          signal: controller.signal,
          fallbackContext: {
            component: `adapter:${this.id}`,
            sourceFile: 'src/adapters/antigravity.mjs',
            provider: this.id,
            model: request.model || this.defaultModel || null,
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
