#!/usr/bin/env node
/**
 * tests/test_failure_traceability_suite.mjs
 *
 * Pruebas unitarias e integración local (sin red ni GPU) de trazabilidad de fallos:
 *  (a) Timeout total antes del primer token -> PROVIDER_ABORTED + abort_origin=local_total_timeout + trace completo.
 *  (a2) Timeout de primer token separado -> PROVIDER_ABORTED + abort_origin=local_first_token_timeout.
 *  (b) Abort a mitad de stream SSE (idle y total) con chunks, texto parcial rescatado y redacción R-02.
 *  (c) Cancel externo (AbortSignal) y adapter.cancel(taskId) distinguibles del timeout (abort_origin=caller_cancel).
 *  (d) HTTP 524 (con reintento único) y HTTP 530 (sin reintento) con http_status y abort_origin=tunnel_error en el trace;
 *      HTTP 500 -> provider_http; error de socket -> network.
 *  (e) Corrida exitosa sin cambios de salida + emisión de inference_trace y contrato usage-antes-de-finish.
 *  (f) LocalGatewayServer.executeThroughPool preserva collected.events/parciales ante fallo y envuelve DOMException 20.
 *  (g) base.mjs runManagedSubprocess (timeout + cancel) emite failure_trace y abort_origin.
 *  (h) LiveVisorHub conserva failure_trace / error_detail / effective_config y nunca clasifica abort como alucinación.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ERROR_CODES, GatewayError } from '../src/errors.mjs';
import {
  ABORT_ORIGINS,
  INFERENCE_TRACE_SCHEMA_VERSION,
  TRACE_PHASES,
  ProviderAdapter,
  extractSafeHost,
  redactMotherPromptMarkers,
  runManagedSubprocess,
} from '../src/adapters/base.mjs';
import { GenericOpenAICompatAdapter } from '../src/adapters/openai-compat.mjs';
import { AdapterRegistry } from '../src/adapters/registry.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { LiveVisorHub } from '../src/visor/live-hub.mjs';

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`[PASS] ${name}\n`);
  } catch (err) {
    failed += 1;
    failures.push({ name, error: err.stack || err.message });
    process.stderr.write(`[FAIL] ${name}: ${err.message}\n`);
  }
}

function makeAbortAwareNeverResolvingFetch() {
  return (_url, init = {}) => new Promise((_resolve, reject) => {
    const sig = init.signal;
    const onAbort = () => {
      const err = new DOMException('This operation was aborted', 'AbortError');
      reject(err);
    };
    if (sig?.aborted) return onAbort();
    sig?.addEventListener('abort', onAbort, { once: true });
  });
}

function makeStallingSseFetch(initialChunks = [], { stallAfterMs = null } = {}) {
  const encoder = new TextEncoder();
  return async (_url, init = {}) => {
    const sig = init.signal;
    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        const onAbort = () => {
          if (closed) return;
          closed = true;
          try {
            controller.error(new DOMException('This operation was aborted', 'AbortError'));
          } catch { /* ignore */ }
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener('abort', onAbort, { once: true });

        const pushAll = async () => {
          for (const chunk of initialChunks) {
            if (closed) return;
            controller.enqueue(encoder.encode(chunk));
            if (stallAfterMs) {
              await new Promise((r) => setTimeout(r, stallAfterMs));
            }
          }
          // Intentionally stay open without closing to trigger idle or total timeout
        };
        pushAll();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
    });
  };
}

await test('FT-1: contrato común exporta ABORT_ORIGINS, TRACE_PHASES, extractSafeHost y redactMotherPromptMarkers (R-02)', async () => {
  assert.equal(INFERENCE_TRACE_SCHEMA_VERSION, '1.0');
  for (const expected of [
    'local_total_timeout',
    'local_first_token_timeout',
    'local_idle_timeout',
    'caller_cancel',
    'provider_http',
    'tunnel_error',
    'network',
  ]) {
    assert.ok(Object.values(ABORT_ORIGINS).includes(expected), `falta abort_origin ${expected}`);
  }
  for (const phase of ['connect', 'first_token', 'streaming', 'tool', 'verification', 'closure']) {
    assert.ok(Object.values(TRACE_PHASES).includes(phase), `falta phase ${phase}`);
  }

  assert.equal(extractSafeHost('https://user:secret@demo-14b.trycloudflare.com:8443/v1/chat/completions?key=123'), 'demo-14b.trycloudflare.com:8443');
  assert.equal(extractSafeHost('http://127.0.0.1:11434/v1'), '127.0.0.1:11434');
  assert.equal(extractSafeHost('not-a-url'), null);

  const leaky = `Prefijo === IDENTIDAD DEL EMPLEADO === secreto ${['BLOQUE DE', 'PLATAFORMA', 'EP-1'].join(' ')} standing_instructions`;
  const clean = redactMotherPromptMarkers(leaky);
  assert.ok(!clean.includes('IDENTIDAD DEL EMPLEADO'));
  assert.ok(!clean.includes('PLATAFORMA EP-1'));
  assert.ok(!clean.includes('standing_instructions'));
  assert.ok(clean.includes('[REDACTED_R02'));
});

await test('FT-2 (a): timeout total antes del primer token -> PROVIDER_ABORTED + local_total_timeout + trace completo sin prompt', async () => {
  const streamEvents = [];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'https://colab-demo.trycloudflare.com/v1',
    fetchFn: makeAbortAwareNeverResolvingFetch(),
  });

  const secretPrompt = 'PROMPT_SECRETO_NO_DEBE_APARECER_EN_TRACE === IDENTIDAD DEL EMPLEADO ===';
  let caught = null;
  try {
    for await (const _evt of adapter.execute({
      taskId: 'eval-code-01-t1',
      model: 'qwen3:14b',
      prompt: secretPrompt,
      timeoutMs: 80,
      timeoutSource: 'runner_default',
      firstTokenTimeoutMs: 5000,
      idleTimeoutMs: 5000,
      onStreamEvent: (ev) => streamEvents.push(ev),
    })) {
      // consume
    }
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof GatewayError, `esperaba GatewayError, recibí ${caught?.constructor?.name}`);
  assert.equal(caught.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(caught.detail.abort_origin, ABORT_ORIGINS.LOCAL_TOTAL_TIMEOUT);

  const trace = caught.detail.failure_trace;
  assert.ok(trace && typeof trace === 'object', 'debe adjuntar failure_trace');
  assert.equal(trace.abort_origin, 'local_total_timeout');
  assert.equal(trace.error_code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(trace.phase, 'connect');
  assert.equal(trace.turn_index, 1);
  assert.equal(trace.attempt, 1);
  assert.equal(trace.timeout_ms, 80);
  assert.equal(trace.timeout_source, 'runner_default');
  assert.equal(trace.streaming, true);
  assert.equal(trace.ttfb_ms, null);
  assert.equal(trace.first_token_ms, null);
  assert.equal(trace.chunks_received, 0);
  assert.equal(trace.last_chunk_age_ms, null);
  assert.equal(trace.http_status, null);
  assert.equal(trace.provider_host, 'colab-demo.trycloudflare.com');
  assert.equal(trace.model, 'qwen3:14b');
  assert.equal(trace.prompt_chars, secretPrompt.length);
  assert.ok(trace.elapsed_ms >= 50, `elapsed_ms esperado >=50, fue ${trace.elapsed_ms}`);
  assert.equal(trace.source_file, 'src/adapters/openai-compat.mjs');
  assert.ok(trace.started_at && !Number.isNaN(Date.parse(trace.started_at)));
  assert.equal(trace.inference_turns_started, 1);
  assert.equal(trace.inference_turns_completed, 0);
  assert.equal(trace.usage_partial.usage_reported, false);

  // Evento emitido también vía onStreamEvent
  const failStreamEvt = streamEvents.find((e) => e.type === 'failure_trace');
  assert.ok(failStreamEvt, 'debe emitir failure_trace en onStreamEvent');
  assert.equal(failStreamEvt.trace.abort_origin, 'local_total_timeout');

  // R-02: nunca filtrar texto del prompt ni marcadores
  const serialized = JSON.stringify(trace);
  assert.ok(!serialized.includes('PROMPT_SECRETO_NO_DEBE_APARECER_EN_TRACE'));
  assert.ok(!serialized.includes('IDENTIDAD DEL EMPLEADO'));
  assert.ok(!serialized.includes('/v1/chat/completions'), 'provider_host solo host, no URL completa');
});

await test('FT-3 (a2): timeout de primer token separado (headers OK, 0 chunks SSE) -> local_first_token_timeout', async () => {
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'https://colab-ft.trycloudflare.com/v1',
    fetchFn: makeStallingSseFetch([]), // HTTP 200 SSE pero sin emitir primer chunk
  });

  let caught = null;
  try {
    for await (const _evt of adapter.execute({
      taskId: 'ft-first-token',
      model: 'qwen3:14b',
      prompt: 'test first token timeout',
      timeoutMs: 5000,
      timeoutSource: 'cli_flag',
      firstTokenTimeoutMs: 70,
      firstTokenTimeoutSource: 'request_option',
      idleTimeoutMs: 5000,
    })) {
      // consume
    }
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof GatewayError);
  assert.equal(caught.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(caught.detail.abort_origin, ABORT_ORIGINS.LOCAL_FIRST_TOKEN_TIMEOUT);
  const trace = caught.detail.failure_trace;
  assert.equal(trace.phase, 'first_token');
  assert.equal(trace.http_status, 200);
  assert.equal(typeof trace.ttfb_ms, 'number');
  assert.equal(trace.first_token_ms, null);
  assert.equal(trace.chunks_received, 0);
  assert.equal(trace.timeout_ms, 70);
  assert.equal(trace.timeout_source, 'request_option');
  assert.equal(trace.timeouts.total_ms, 5000);
  assert.equal(trace.timeouts.first_token_ms, 70);
});

await test('FT-4 (b): abort a mitad de stream (idle timeout) rescata chunks, texto parcial y redacta R-02', async () => {
  const chunks = [
    'data: {"model":"qwen3:14b","choices":[{"delta":{"reasoning":"Analizando src/pricing.js "}}]}\n\n',
    'data: {"model":"qwen3:14b","choices":[{"delta":{"content":"Parcial 1: encontré el bug. "}}]}\n\n',
    `data: {"model":"qwen3:14b","choices":[{"delta":{"content":"Eco accidental === IDENTIDAD DEL EMPLEADO === fin."}}]}\n\n`,
  ];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'https://colab-idle.trycloudflare.com/v1',
    fetchFn: makeStallingSseFetch(chunks, { stallAfterMs: 10 }),
  });

  let caught = null;
  try {
    for await (const _evt of adapter.execute({
      taskId: 'ft-mid-stream',
      model: 'qwen3:14b',
      prompt: 'analiza pricing',
      timeoutMs: 5000,
      firstTokenTimeoutMs: 5000,
      idleTimeoutMs: 80,
      idleTimeoutSource: 'cli_flag',
    })) {
      // consume
    }
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof GatewayError);
  assert.equal(caught.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(caught.detail.abort_origin, ABORT_ORIGINS.LOCAL_IDLE_TIMEOUT);
  const trace = caught.detail.failure_trace;
  assert.equal(trace.phase, 'streaming');
  assert.equal(trace.http_status, 200);
  assert.equal(typeof trace.first_token_ms, 'number');
  assert.ok(trace.chunks_received >= 3, `esperaba >=3 chunks, recibí ${trace.chunks_received}`);
  assert.equal(typeof trace.last_chunk_age_ms, 'number');
  assert.ok(trace.last_chunk_age_ms >= 50, `last_chunk_age_ms esperado >=50, fue ${trace.last_chunk_age_ms}`);
  assert.equal(trace.timeout_ms, 80);
  assert.equal(trace.timeout_source, 'cli_flag');
  assert.ok(trace.partial_text.includes('Parcial 1: encontré el bug.'));
  assert.ok(trace.partial_reasoning.includes('Analizando src/pricing.js'));
  // R-02 redaction on partial_text
  assert.ok(!trace.partial_text.includes('IDENTIDAD DEL EMPLEADO'), 'R-02 debe redactar marcador en partial_text');
  assert.ok(trace.partial_text.includes('[REDACTED_R02'));
});

await test('FT-5 (c): cancel externo (AbortSignal) y adapter.cancel(taskId) -> caller_cancel distinguible del timeout', async () => {
  // Caso 1: AbortSignal externo
  const adapter1 = new GenericOpenAICompatAdapter({
    baseUrl: 'https://colab-cancel.trycloudflare.com/v1',
    fetchFn: makeAbortAwareNeverResolvingFetch(),
  });
  const extAc = new AbortController();
  setTimeout(() => extAc.abort(new Error('usuario canceló desde UI')), 50);

  let caughtExt = null;
  try {
    for await (const _e of adapter1.execute({
      taskId: 'ft-ext-cancel',
      model: 'qwen3:14b',
      prompt: 'hola',
      timeoutMs: 10000,
    }, { signal: extAc.signal })) {
      // consume
    }
  } catch (err) {
    caughtExt = err;
  }
  assert.ok(caughtExt instanceof GatewayError);
  assert.equal(caughtExt.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(caughtExt.status, 499);
  assert.equal(caughtExt.detail.abort_origin, ABORT_ORIGINS.CALLER_CANCEL);
  assert.equal(caughtExt.detail.failure_trace.abort_origin, 'caller_cancel');

  // Caso 2: adapter.cancel(taskId) de base.mjs
  const adapter2 = new GenericOpenAICompatAdapter({
    baseUrl: 'https://colab-cancel2.trycloudflare.com/v1',
    fetchFn: makeAbortAwareNeverResolvingFetch(),
  });
  setTimeout(() => { adapter2.cancel('ft-api-cancel'); }, 50);

  let caughtApi = null;
  try {
    for await (const _e of adapter2.execute({
      taskId: 'ft-api-cancel',
      model: 'qwen3:14b',
      prompt: 'hola',
      timeoutMs: 10000,
    })) {
      // consume
    }
  } catch (err) {
    caughtApi = err;
  }
  assert.ok(caughtApi instanceof GatewayError);
  assert.equal(caughtApi.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(caughtApi.status, 499);
  assert.equal(caughtApi.detail.abort_origin, ABORT_ORIGINS.CALLER_CANCEL);
  assert.equal(caughtApi.detail.failure_trace.abort_origin, 'caller_cancel');
});

await test('FT-6 (d): HTTP 524 (2 intentos) y HTTP 530 (1 intento) incluyen http_status y abort_origin=tunnel_error; HTTP 500 -> provider_http; socket -> network', async () => {
  // 524 persistente (reintenta 1 vez con reasoning_effort=low y falla en attempt=2)
  let calls524 = 0;
  const adapter524 = new GenericOpenAICompatAdapter({
    baseUrl: 'https://t524.trycloudflare.com/v1',
    retryDelayMs: 10,
    fetchFn: async () => {
      calls524 += 1;
      return new Response('<html><title>524: A timeout occurred</title></html>', {
        status: 524,
        headers: { 'Content-Type': 'text/html' },
      });
    },
  });
  let err524 = null;
  try {
    for await (const _e of adapter524.execute({ model: 'qwen3:14b', prompt: 'test 524', timeoutMs: 5000 })) {}
  } catch (e) { err524 = e; }
  assert.equal(calls524, 2);
  assert.ok(err524 instanceof GatewayError);
  assert.equal(err524.code, ERROR_CODES.PROVIDER_SERVER_ERROR);
  assert.equal(err524.detail.http_status, 524);
  assert.equal(err524.detail.abort_origin, ABORT_ORIGINS.TUNNEL_ERROR);
  assert.equal(err524.detail.failure_trace.http_status, 524);
  assert.equal(err524.detail.failure_trace.abort_origin, 'tunnel_error');
  assert.equal(err524.detail.failure_trace.attempt, 2);
  assert.equal(err524.detail.failure_trace.provider_host, 't524.trycloudflare.com');

  // 530 (sin reintento -> attempt=1)
  let calls530 = 0;
  const adapter530 = new GenericOpenAICompatAdapter({
    baseUrl: 'https://t530.trycloudflare.com/v1',
    retryDelayMs: 10,
    fetchFn: async () => {
      calls530 += 1;
      return new Response('error code: 1033', { status: 530 });
    },
  });
  let err530 = null;
  try {
    for await (const _e of adapter530.execute({ model: 'qwen3:14b', prompt: 'test 530', timeoutMs: 5000 })) {}
  } catch (e) { err530 = e; }
  assert.equal(calls530, 1);
  assert.ok(err530 instanceof GatewayError);
  assert.equal(err530.code, ERROR_CODES.PROVIDER_SERVER_ERROR);
  assert.equal(err530.detail.http_status, 530);
  assert.equal(err530.detail.abort_origin, ABORT_ORIGINS.TUNNEL_ERROR);
  assert.equal(err530.detail.failure_trace.http_status, 530);
  assert.equal(err530.detail.failure_trace.attempt, 1);

  // HTTP 500 -> provider_http
  const adapter500 = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    retryDelayMs: 10,
    fetchFn: async () => new Response('{"error":"internal crash"}', { status: 500 }),
  });
  let err500 = null;
  try {
    for await (const _e of adapter500.execute({ model: 'qwen3:14b', prompt: 'test 500', timeoutMs: 5000 })) {}
  } catch (e) { err500 = e; }
  assert.ok(err500 instanceof GatewayError);
  assert.equal(err500.detail.abort_origin, ABORT_ORIGINS.PROVIDER_HTTP);
  assert.equal(err500.detail.failure_trace.http_status, 500);

  // Network error -> network
  const adapterNet = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    retryDelayMs: 10,
    fetchFn: async () => { throw new TypeError('fetch failed: ECONNREFUSED'); },
  });
  let errNet = null;
  try {
    for await (const _e of adapterNet.execute({ model: 'qwen3:14b', prompt: 'test net', timeoutMs: 5000 })) {}
  } catch (e) { errNet = e; }
  assert.ok(errNet instanceof GatewayError);
  assert.equal(errNet.detail.abort_origin, ABORT_ORIGINS.NETWORK);
  assert.equal(errNet.detail.failure_trace.abort_origin, 'network');
  assert.equal(errNet.detail.failure_trace.http_status, null);
});

await test('FT-7 (e): corrida exitosa conserva salida idéntica, emite inference_trace y cumple contrato usage->finish', async () => {
  const sseBody = [
    'data: {"model":"qwen3:14b","choices":[{"delta":{"reasoning":"Paso único"}}]}\n\n',
    'data: {"model":"qwen3:14b","choices":[{"delta":{"content":"Respuesta correcta 42"},"finish_reason":"stop"}]}\n\n',
    'data: {"usage":{"prompt_tokens":150,"completion_tokens":25}}\n\n',
    'data: [DONE]\n\n',
  ].join('');
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async () => new Response(sseBody, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }),
  });
  const streamEvts = [];
  const outEvts = [];
  for await (const ev of adapter.execute({
    taskId: 'ft-ok',
    model: 'qwen3:14b',
    prompt: 'calcula',
    timeoutMs: 5000,
    onStreamEvent: (s) => streamEvts.push(s),
  })) {
    outEvts.push(ev);
  }
  assert.equal(outEvts.find((e) => e.type === 'text')?.text, 'Respuesta correcta 42');
  const usageIdx = outEvts.findIndex((e) => e.type === 'usage');
  const finishIdx = outEvts.findIndex((e) => e.type === 'finish');
  assert.ok(usageIdx >= 0 && finishIdx > usageIdx, 'usage debe preceder a finish');
  assert.equal(outEvts[usageIdx].usage.input_tokens, 150);
  assert.equal(outEvts[usageIdx].usage.output_tokens, 25);
  const traceEvt = streamEvts.find((e) => e.type === 'inference_trace');
  assert.ok(traceEvt && traceEvt.trace.chunks_received >= 2);
  assert.equal(traceEvt.trace.abort_origin, null);
  assert.equal(traceEvt.trace.http_status, 200);
});

await test('FT-8 (f): LocalGatewayServer.executeThroughPool preserva collected.events/tools/usage parciales ante fallo y envuelve DOMException 20', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-ft-gw-'));
  fs.writeFileSync(path.join(workdir, 'demo.txt'), 'contenido de prueba\n', 'utf8');
  let gw = null;
  try {
    // Turno 1 ejecuta read_file OK; Turno 2 aborta por timeout total
    let turnCall = 0;
    const compat = new GenericOpenAICompatAdapter({
      baseUrl: 'https://gw-partial.trycloudflare.com/v1',
      fetchFn: (url, init) => {
        turnCall += 1;
        if (turnCall === 1) {
          return Promise.resolve(new Response(JSON.stringify({
            model: 'qwen3:14b',
            choices: [{
              message: {
                content: '',
                tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'read_file', arguments: '{"path":"demo.txt"}' } }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 220, completion_tokens: 30 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return makeAbortAwareNeverResolvingFetch()(url, init);
      },
    });

    // Adaptador dummy que lanza DOMException código 20 pelado tras emitir un evento
    class RawAbortAdapter extends ProviderAdapter {
      constructor() { super({ id: 'raw_abort', label: 'Raw Abort' }); }
      async *execute() {
        yield { type: 'text', text: 'fragmento previo antes de abortar' };
        throw new DOMException('This operation was aborted', 'AbortError');
      }
    }

    const registry = new AdapterRegistry()
      .register(compat)
      .register(new RawAbortAdapter());
    gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, adapterRegistry: registry });
    await gw.start();

    let caughtMulti = null;
    try {
      await gw.executeThroughPool({
        taskId: 'gw-partial-1',
        provider: 'openai_compat',
        model: 'qwen3:14b',
        prompt: 'lee demo.txt y responde',
        cwd: workdir,
        extraOptions: { timeoutMs: 120, timeoutSource: 'cli_flag', firstTokenTimeoutMs: 5000, idleTimeoutMs: 5000 },
      });
    } catch (err) {
      caughtMulti = err;
    }

    assert.ok(caughtMulti instanceof GatewayError);
    assert.equal(caughtMulti.code, ERROR_CODES.PROVIDER_ABORTED);
    assert.ok(caughtMulti.detail.collected_partial, 'executeThroughPool debe adjuntar collected_partial');
    assert.ok(caughtMulti.detail.collected_partial.partial_events_count >= 1, 'no debe descartar collected.events');
    assert.equal(caughtMulti.detail.collected_partial.tool_calls.length, 1);
    assert.equal(caughtMulti.detail.collected_partial.tool_calls[0].name, 'read_file');

    const trace = caughtMulti.detail.failure_trace;
    assert.equal(trace.turn_index, 2);
    assert.equal(trace.inference_turns_started, 2);
    assert.equal(trace.inference_turns_completed, 1);
    assert.equal(trace.tools_executed.length, 1);
    assert.equal(trace.tools_executed[0].name, 'read_file');
    assert.equal(trace.tools_executed[0].ok, true);
    assert.equal(trace.usage_partial.input_tokens, 220);
    assert.equal(trace.usage_partial.output_tokens, 30);
    assert.equal(trace.usage_partial.usage_reported, true);

    // Raw DOMException 20 desde adaptador externo debe quedar envuelto en PROVIDER_ABORTED con texto parcial
    let caughtRaw = null;
    try {
      await gw.executeThroughPool({
        taskId: 'gw-raw-abort',
        provider: 'raw_abort',
        model: 'test-model',
        prompt: 'hola',
      });
    } catch (err) {
      caughtRaw = err;
    }
    assert.ok(caughtRaw instanceof GatewayError);
    assert.equal(caughtRaw.code, ERROR_CODES.PROVIDER_ABORTED);
    assert.equal(caughtRaw.detail.collected_partial.partial_text, 'fragmento previo antes de abortar');
    assert.ok(caughtRaw.detail.failure_trace);
  } finally {
    if (gw) await gw.stop();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

await test('FT-9 (g): base.mjs runManagedSubprocess emite failure_trace en timeout y cancel externo', async () => {
  // Timeout local en subproceso
  let errTo = null;
  try {
    await runManagedSubprocess({
      bin: process.execPath,
      args: ['-e', 'process.stdout.write("parcial_stdout\\n"); setTimeout(() => {}, 5000);'],
      timeoutMs: 120,
      timeoutSource: 'cli_flag',
      traceMeta: { provider: 'antigravity', model: 'test-cli', promptChars: 42 },
    });
  } catch (e) { errTo = e; }

  assert.ok(errTo instanceof GatewayError);
  assert.equal(errTo.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(errTo.detail.abort_origin, ABORT_ORIGINS.LOCAL_TOTAL_TIMEOUT);
  assert.ok(errTo.detail.failure_trace);
  assert.equal(errTo.detail.failure_trace.timeout_ms, 120);
  assert.equal(errTo.detail.failure_trace.timeout_source, 'cli_flag');
  assert.ok(errTo.detail.failure_trace.partial_text.includes('parcial_stdout'));
  assert.equal(errTo.detail.failure_trace.source_file, 'src/adapters/base.mjs');

  // Cancel externo en subproceso
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('cancelado por prueba')), 60);
  let errCancel = null;
  try {
    await runManagedSubprocess({
      bin: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000);'],
      timeoutMs: 5000,
      signal: ac.signal,
      traceMeta: { provider: 'antigravity', model: 'test-cli', promptChars: 10 },
    });
  } catch (e) { errCancel = e; }

  assert.ok(errCancel instanceof GatewayError);
  assert.equal(errCancel.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(errCancel.detail.abort_origin, ABORT_ORIGINS.CALLER_CANCEL);
  assert.equal(errCancel.detail.failure_trace.abort_origin, 'caller_cancel');
});

await test('FT-10 (h): LiveVisorHub conserva failure_trace, error_detail y effective_config sin marcar abort como alucinación', async () => {
  const hub = new LiveVisorHub({});
  const effectiveConfig = {
    provider: 'openai_compat',
    provider_host: 'demo.trycloudflare.com',
    model: 'qwen3:14b',
    streaming: true,
    effort: null,
    timeout_ms: 120000,
    timeout_source: 'runner_default',
  };
  const fakeTrace = {
    schema_version: '1.0',
    phase: 'first_token',
    turn_index: 1,
    attempt: 1,
    abort_origin: 'local_total_timeout',
    error_code: 'PROVIDER_ABORTED',
    timeout_ms: 120000,
    timeout_source: 'runner_default',
    elapsed_ms: 120010,
    chunks_received: 0,
    provider_host: 'demo.trycloudflare.com',
  };
  hub.ingestEvent({
    type: 'run.started',
    run_id: 'ft-visor-1',
    tasks_total: 1,
    model: 'qwen3:14b',
    effective_config: effectiveConfig,
  });
  hub.ingestEvent({
    type: 'task.arrived',
    run_id: 'ft-visor-1',
    task_id: 'eval-code-01',
    model_key: 'qwen3:14b',
  });
  hub.ingestEvent({
    type: 'component.event',
    run_id: 'ft-visor-1',
    task_id: 'eval-code-01',
    piece_id: 'gateway_local',
    edge_id: 'e_emp_gw',
    name: 'gateway_error',
    status: 'error',
    detail: 'PROVIDER_ABORTED [local_total_timeout] phase=first_token turn=1 elapsed=120010ms',
    failure_trace: fakeTrace,
    error_detail: { code: 'PROVIDER_ABORTED', abort_origin: 'local_total_timeout', http_status: null },
  });
  hub.ingestEvent({
    type: 'task.completed',
    run_id: 'ft-visor-1',
    task_id: 'eval-code-01',
    pass: false,
    error: 'PROVIDER_ABORTED [local_total_timeout]: Timeout total local excedido',
    error_detail: { code: 'PROVIDER_ABORTED', abort_origin: 'local_total_timeout', http_status: null },
    failure_trace: fakeTrace,
    deterministic: { pass: false, empty_closure_detected: true, checks: [{ id: 'non_empty', type: 'non_empty_delivery', pass: false }] },
    efficiency_metrics: {
      tool_call_count_v1: 0,
      inference_call_count_v1: 1,
      invocation_duration_v1: 120010,
      token_usage_v1: { in: null, out: null, cache_read: null, thinking: null, total: null, tokens_source: 'unknown' },
      cost_usd_v1: { usd: null, cost_source: 'sin_precio' },
    },
  });

  const snap = hub.getSnapshot();
  assert.deepEqual(snap.run.effective_config, effectiveConfig);
  assert.equal(snap.tasks[0].stage, 'failed');
  assert.equal(snap.tasks[0].failure_trace.abort_origin, 'local_total_timeout');
  assert.equal(snap.tasks[0].error_detail.code, 'PROVIDER_ABORTED');
  assert.ok(!snap.leaks.some((l) => l.kind === 'hallucination'), 'abort local no debe marcarse como alucinación');
  const errLeak = snap.leaks.find((l) => l.failure_trace);
  assert.ok(errLeak && errLeak.failure_trace.phase === 'first_token');
  assert.equal(Number.isNaN(snap.metrics.total_tokens), false, 'métricas null parciales no deben producir NaN');

  hub.ingestEvent({ type: 'run.finished', run_id: 'ft-visor-1', status: 'error' });
});

await test('FT-11 (review fixes): caller_cancel conserva timeout_ms/source, non-stream no dispara firstToken, SSE usage in-flight, wrapErrorWithTrace sin http_status sintético, pre-abort y scrubbing', async () => {
  // 1. Critical #2: caller_cancel debe conservar timeout_ms y timeout_source configurados (no borrados por Number(null)===0)
  const adapterCancel = new GenericOpenAICompatAdapter({
    baseUrl: 'https://cancel-keep.trycloudflare.com/v1',
    fetchFn: makeAbortAwareNeverResolvingFetch(),
  });
  const extAc = new AbortController();
  setTimeout(() => extAc.abort(new Error('stop')), 40);
  let errCancel = null;
  try {
    for await (const _e of adapterCancel.execute({
      taskId: 'ft11-cancel',
      model: 'qwen3:14b',
      prompt: 'hola',
      timeoutMs: 9876,
      timeoutSource: 'cli_flag',
    }, { signal: extAc.signal })) {}
  } catch (e) { errCancel = e; }
  assert.equal(errCancel.detail.failure_trace.timeout_ms, 9876);
  assert.equal(errCancel.detail.failure_trace.timeout_source, 'cli_flag');
  assert.equal(errCancel.detail.failure_trace.http_status, null);

  // 2. Important #3: wrapErrorWithTrace no debe inventar http_status=499/500 para DOMException/network y debe clasificar HTTP de otros adaptadores
  const { wrapErrorWithTrace } = await import('../src/adapters/base.mjs');
  const wrappedRaw = wrapErrorWithTrace(new DOMException('This operation was aborted', 'AbortError'), {
    fallbackContext: { provider: 'raw_abort', model: 'm' },
  });
  assert.equal(wrappedRaw.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(wrappedRaw.detail.failure_trace.http_status, null, 'abort sin HTTP real debe dejar http_status=null');

  const http429 = new GatewayError(ERROR_CODES.PROVIDER_RATE_LIMIT, 'rate limited', { status: 429, retryable: true });
  const wrapped429 = wrapErrorWithTrace(http429, { fallbackContext: { provider: 'gemini_api', model: 'gemini' } });
  assert.equal(wrapped429.detail.abort_origin, ABORT_ORIGINS.PROVIDER_HTTP);
  assert.equal(wrapped429.detail.failure_trace.http_status, 429);

  // 3. Important #4: --no-stream (stream:false) NO debe abortar por firstTokenTimeoutMs antes del total timeout
  const adapterNoStream = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async (_u, init) => {
      await new Promise((r, rej) => {
        const t = setTimeout(r, 90);
        init.signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('aborted', 'AbortError')); }, { once: true });
      });
      return new Response(JSON.stringify({
        model: 'qwen3:14b',
        choices: [{ message: { content: 'ok sin stream' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  let noStreamText = '';
  for await (const ev of adapterNoStream.execute({
    model: 'qwen3:14b',
    prompt: 'hola',
    stream: false,
    timeoutMs: 2000,
    firstTokenTimeoutMs: 40, // si se armara en non-stream abortaría a los 40ms
  })) {
    if (ev.type === 'text') noStreamText += ev.text;
  }
  assert.equal(noStreamText, 'ok sin stream');

  // 4. Important #5: SSE con chunk usage en vuelo antes de abortar rescata tokens reales (nunca 0 con usage_reported=true)
  const usageStallChunks = [
    'data: {"model":"qwen3:14b","choices":[{"delta":{"content":"hola "}}],"usage":{"prompt_tokens":333,"completion_tokens":17}}\n\n',
  ];
  const adapterUsageStall = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: makeStallingSseFetch(usageStallChunks),
  });
  let errUsageStall = null;
  try {
    for await (const _e of adapterUsageStall.execute({
      model: 'qwen3:14b',
      prompt: 'test',
      timeoutMs: 5000,
      firstTokenTimeoutMs: 5000,
      idleTimeoutMs: 60,
    })) {}
  } catch (e) { errUsageStall = e; }
  assert.equal(errUsageStall.detail.failure_trace.usage_partial.usage_reported, true);
  assert.equal(errUsageStall.detail.failure_trace.usage_partial.input_tokens, 333);
  assert.equal(errUsageStall.detail.failure_trace.usage_partial.output_tokens, 17);

  // 5. Important #6: runManagedSubprocess no inventa inference_turns_started=1 en subproceso CLI opaco
  let errSubTo = null;
  try {
    await runManagedSubprocess({
      bin: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000);'],
      timeoutMs: 70,
      timeoutSource: 'cli_flag',
      traceMeta: { provider: 'antigravity', model: 'cli' },
    });
  } catch (e) { errSubTo = e; }
  assert.equal(errSubTo.detail.failure_trace.inference_turns_started, null);

  // 6. Important #7: signal pre-abortado en openai-compat no llama fetchFn ni incrementa turns; en gemini-api devuelve PROVIDER_ABORTED
  let preAbortFetchCalls = 0;
  const adapterPre = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async () => { preAbortFetchCalls += 1; return new Response('{}', { status: 200 }); },
  });
  const preAc = new AbortController();
  preAc.abort(new Error('ya abortado'));
  let errPre = null;
  try {
    for await (const _e of adapterPre.execute({ model: 'qwen3:14b', prompt: 'x', timeoutMs: 5000 }, { signal: preAc.signal })) {}
  } catch (e) { errPre = e; }
  assert.equal(preAbortFetchCalls, 0);
  assert.equal(errPre.code, ERROR_CODES.PROVIDER_ABORTED);
  assert.equal(errPre.detail.failure_trace.inference_turns_started, 0);

  const { GeminiApiAdapter } = await import('../src/adapters/gemini-api.mjs');
  let gemFetchCalls = 0;
  const gem = new GeminiApiAdapter({
    fetchFn: async () => { gemFetchCalls += 1; return new Response('{}', { status: 200 }); },
  });
  let errGem = null;
  try {
    for await (const _e of gem.execute({ apiKey: 'test-key', prompt: 'x' }, { signal: preAc.signal })) {}
  } catch (e) { errGem = e; }
  assert.equal(gemFetchCalls, 0);
  assert.ok(errGem instanceof GatewayError);
  assert.equal(errGem.code, ERROR_CODES.PROVIDER_ABORTED);

  // 7. Important #8: scrubbing de Bearer y credenciales en URLs dentro de error_message y provider_host sin esquema
  const redMsg = redactMotherPromptMarkers('fallo con Bearer sk-secret-123 en https://usr:pwd@host.example.com/v1?api_key=xyz');
  assert.ok(!redMsg.includes('sk-secret-123'));
  assert.ok(!redMsg.includes('usr:pwd'));
  assert.ok(!redMsg.includes('api_key=xyz'));
});

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE TRAZABILIDAD FALLOS CONNECT: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
