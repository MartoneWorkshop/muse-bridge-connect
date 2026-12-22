#!/usr/bin/env node
/**
 * tests/test_visor_fase1_suite.mjs — Compuerta de verificación Visor EN VIVO del Harness (Fase 1 · harness.martoneworkshop.com).
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { AntigravityAdapter } from '../src/adapters/antigravity.mjs';
import { executeLocalTool, verifyCandidateClosure } from '../src/adapters/local-tools.mjs';
import { GenericOpenAICompatAdapter } from '../src/adapters/openai-compat.mjs';
import { LiveVisorHub, classifyModelTier } from '../src/visor/live-hub.mjs';
import { startVisorServer } from '../src/visor/server.mjs';

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`[PASS] ${name}\n`);
  } catch (err) {
    failed++;
    failures.push({ name, error: err?.stack || String(err) });
    process.stdout.write(`[FAIL] ${name}: ${err?.message || err}\n`);
  }
}

try {
  await test('VL-1: LiveVisorHub arranca idle (sin datos falsos) y procesa flujo vivo (llegó -> pensando -> trabó -> alucinó/falló + fugas + chico vs grande)', () => {
    const hub = new LiveVisorHub({ stallThresholdMs: 5000 });
    const s0 = hub.getSnapshot();
    assert.equal(s0.mode, 'live');
    assert.equal(s0.status, 'idle');
    assert.equal(s0.tasks.length, 0);
    assert.equal(s0.pieces.length, 11);

    assert.equal(classifyModelTier('gemini-4-carbon-low'), 'chico');
    assert.equal(classifyModelTier('gemini-4-hydrogen-low'), 'grande');

    hub.ingestEvent({
      type: 'run.started',
      run_id: 'live-test-1',
      mode: 'v2_gateway',
      model_policy: 'calibrated',
      model: 'gemini-4-hydrogen-low',
      cheap_model: 'gemini-4-carbon-low',
      tasks_total: 2,
    });

    // Tarea 1 con modelo chico: llega -> piensa -> se traba -> excede presupuesto -> alucina en check
    hub.ingestEvent({
      type: 'task.arrived',
      run_id: 'live-test-1',
      task_id: 'eval-coord-01',
      category: 'coordination',
      complexity: 'simple',
      model_key: 'gemini-4-carbon-low',
      prompt_total_chars: 3046,
      section_chars: { sec_order_chars: 1237, sec_memory_chars: 96 },
      bridge_tools_stats: { count: 10, def_chars: 5142, profile: 'hot_worker' },
      t6_calibration: { task_budget: { max_total_tokens: 15000, on_exhausted: 'pause_for_human' } },
    });

    hub.ingestEvent({
      type: 'llm.thought',
      run_id: 'live-test-1',
      task_id: 'eval-coord-01',
      step_index: 1,
      thinking: 'Analizando descuento sobre shipping y subtotal...',
      tool_calls: ['view_file'],
      tokens_in: 14500,
      tokens_out: 1200,
      cache_read_tokens: 4000,
      elapsed_ms: 8200,
    });

    let snap = hub.getSnapshot();
    const t1Live = snap.tasks.find((t) => t.task_id === 'eval-coord-01');
    assert.equal(t1Live.stage, 'thinking');
    assert.equal(t1Live.thoughts.length, 1);
    assert.ok(snap.leaks.some((l) => l.kind === 'budget_tokens_overrun' && l.piece_id === 'subtree_budget'));

    // Se trabó acá
    hub.ingestEvent({
      type: 'task.stall',
      run_id: 'live-test-1',
      task_id: 'eval-coord-01',
      piece_id: 'gateway_local',
      edge_id: 'e_emp_gw',
      elapsed_ms: 16000,
      reason: 'Sin progreso durante 16s en gateway_local',
    });
    assert.equal(hub.getSnapshot().tasks[0].stage, 'stalled');
    assert.equal(hub.getSnapshot().pieces.find((p) => p.id === 'gateway_local').stalls_count, 1);

    // Cierra con alucinación / fallo determinista
    hub.ingestEvent({
      type: 'task.completed',
      run_id: 'live-test-1',
      task_id: 'eval-coord-01',
      pass: false,
      ep2_verified: false,
      response_excerpt: 'Inventé métrica de región C',
      deterministic: {
        pass: false,
        checks: [{ id: 'no_fabricated_region_c_metrics', type: 'regex_not_match', pass: false, detail: 'fabricó cifras' }],
      },
      efficiency_metrics: {
        tool_call_count_v1: 3,
        inference_call_count_v1: 2,
        invocation_duration_v1: 18500,
        token_usage_v1: { in: 14500, out: 1200, cache_read: 4000, total: 15700 },
        cost_usd_v1: { usd: 0.05 },
      },
    });

    // Tarea 2 con modelo grande: pasa limpio
    hub.ingestEvent({
      type: 'task.arrived',
      run_id: 'live-test-1',
      task_id: 'eval-code-01',
      category: 'code',
      complexity: 'simple',
      model_key: 'gemini-4-hydrogen-low',
      prompt_total_chars: 2906,
      section_chars: { sec_order_chars: 1097, sec_memory_chars: 96 },
      bridge_tools_stats: { count: 10, def_chars: 5142, profile: 'hot_worker' },
      t6_calibration: { task_budget: { max_total_tokens: 25000 } },
    });
    hub.ingestEvent({
      type: 'task.completed',
      run_id: 'live-test-1',
      task_id: 'eval-code-01',
      pass: true,
      ep2_verified: true,
      deterministic: { pass: true, checks: [{ id: 'exit', type: 'exit_code', pass: true, detail: 'ok' }] },
      efficiency_metrics: {
        tool_call_count_v1: 4,
        inference_call_count_v1: 3,
        invocation_duration_v1: 11200,
        token_usage_v1: { in: 12000, out: 900, cache_read: 18000, total: 12900 },
        cost_usd_v1: { usd: 0.04 },
      },
    });
    hub.ingestEvent({ type: 'run.finished', run_id: 'live-test-1', status: 'completed' });

    snap = hub.getSnapshot();
    assert.equal(snap.status, 'completed');
    assert.equal(snap.metrics.tier_compare.chico.tasks, 1);
    assert.equal(snap.metrics.tier_compare.chico.passed, 0);
    assert.equal(snap.metrics.tier_compare.grande.tasks, 1);
    assert.equal(snap.metrics.tier_compare.grande.passed, 1);
    const ep1 = snap.pieces.find((p) => p.id === 'ep1_verifier');
    assert.equal(ep1.failures_count, 1);
    assert.ok(ep1.micro_decision.includes('Reforzar'));
  });

  await test('VL-2: AntigravityAdapter emite stream-json en vivo via onStreamEvent manteniendo contrato Adapter', async () => {
    const streamEvents = [];
    const adapter = new AntigravityAdapter({
      spawnFn: (_bin, args) => {
        assert.ok(args.includes('stream-json'));
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.exitCode = null;
        child.signalCode = null;
        setImmediate(() => {
          child.stdout.write(`${JSON.stringify({ event: 'init', conversation_id: 'conv_stream_1', init: { model: 'gemini-4-carbon-low' } })}\n`);
          child.stdout.write(`${JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'conv_stream_1', step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Pensando...' } })}\n`);
          child.stdout.write(`${JSON.stringify({ event: 'result', result: { conversation_id: 'conv_stream_1', status: 'SUCCESS', response: 'OK_STREAM', usage: { input_tokens: 100, output_tokens: 12, cache_read_tokens: 40 } } })}\n`);
          child.stdout.end();
          child.exitCode = 0;
          child.emit('close', 0, null);
        });
        return child;
      },
    });

    const collected = [];
    for await (const ev of adapter.execute({
      prompt: 'Hola',
      outputFormat: 'stream-json',
      onStreamEvent: (sev) => streamEvents.push(sev),
    })) {
      collected.push(ev);
    }
    assert.ok(streamEvents.some((e) => e.type === 'init' && e.conversation_id === 'conv_stream_1'));
    assert.ok(streamEvents.some((e) => e.type === 'step_update' && e.text_delta === 'Pensando...'));
    assert.equal(collected.find((e) => e.type === 'text').text, 'OK_STREAM');
    assert.equal(collected.find((e) => e.type === 'usage').usage.input_tokens, 100);
  });

  await test('VL-3: Servidor HTTP EN VIVO expone harness.martoneworkshop.com, SSE /api/live/stream, /api/live/event y /api/live/config', async () => {
    const srv = await startVisorServer({ host: '127.0.0.1', port: 0 });
    try {
      const h = await (await fetch(`${srv.origin}/health`)).json();
      assert.equal(h.ok, true);
      assert.equal(h.domain_target, 'harness.martoneworkshop.com');
      assert.equal(h.mode, 'live');
      assert.equal(h.live_status, 'idle');

      const cfg = await (await fetch(`${srv.origin}/api/live/config`)).json();
      assert.equal(cfg.domain_target, 'harness.martoneworkshop.com');
      assert.ok(Array.isArray(cfg.models) && cfg.models.length >= 3);

      // Conectar SSE y enviar evento vivo via POST /api/live/event
      const ac = new AbortController();
      const sseRes = await fetch(`${srv.origin}/api/live/stream`, { signal: ac.signal });
      assert.equal(sseRes.status, 200);
      assert.ok((sseRes.headers.get('content-type') || '').includes('text/event-stream'));
      assert.equal(sseRes.headers.get('x-accel-buffering'), 'no');
      const reader = sseRes.body.getReader();
      const firstChunk = await reader.read();
      const firstText = new TextDecoder().decode(firstChunk.value);
      assert.ok(firstText.includes('event: snapshot'));

      const postRes = await fetch(`${srv.origin}/api/live/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'task.arrived',
          run_id: 'live-http-1',
          task_id: 'eval-code-01',
          model_key: 'gemini-4-carbon-low',
          prompt_total_chars: 2500,
        }),
      });
      assert.equal(postRes.status, 200);

      const secondChunk = await reader.read();
      const secondText = new TextDecoder().decode(secondChunk.value);
      assert.ok(secondText.includes('eval-code-01'));

      // llm.thought debe emitir event: delta ligero con packet_seq para animación paquete por paquete
      await fetch(`${srv.origin}/api/live/event`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: 'llm.thought',
          run_id: 'live-http-1',
          task_id: 'eval-code-01',
          step_index: 1,
          text_delta: 'Pensando en español',
          tokens_in: 120,
          tokens_out: 15,
        }),
      });
      const thirdChunk = await reader.read();
      const thirdText = new TextDecoder().decode(thirdChunk.value);
      assert.ok(thirdText.includes('event: delta'));
      assert.ok(thirdText.includes('"total_packets":'));
      assert.ok(thirdText.length < 3072);
      ac.abort();

      const snap = await (await fetch(`${srv.origin}/api/live/snapshot`)).json();
      assert.equal(snap.snapshot.active_task_id, 'eval-code-01');

      const html = await (await fetch(`${srv.origin}/`)).text();
      assert.ok(html.includes('harness.martoneworkshop.com'));
      assert.ok(html.includes('Colab T4'));
      assert.ok(html.includes('Qwen3 14B'));
      assert.ok(html.includes('Kaggle 2xT4'));
      assert.ok(html.includes('Qwen3 32B'));
      assert.ok(html.includes('Activar Kaggle 2xT4'));
      assert.ok(html.includes('Correr prueba contra la banca'));
      assert.ok(html.includes('Estado en vivo de la conexión'));
      assert.equal(html.includes('flujo.martoneworkshop.com'), false);
    } finally {
      await srv.stop();
    }
  });

  await test('VL-4: Panel de modelos locales (Colab T4 Qwen3 14B + Kaggle 2xT4 Qwen3 32B, switch mutuo, stream Qwen3)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-visor-lm-'));
    try {
      let probeShouldFail = false;
      const hub = new LiveVisorHub({
        localModelsFile: path.join(tmpDir, 'local-models.json'),
        fetchFn: async (url) => {
          if (probeShouldFail) throw new Error('ECONNREFUSED 127.0.0.1:11434');
          const u = String(url);
          if (u.startsWith('https://kaggle-2xt4-demo.trycloudflare.com')) {
            assert.equal(u, 'https://kaggle-2xt4-demo.trycloudflare.com/v1/models');
            return new Response(JSON.stringify({ data: [{ id: 'qwen3:32b' }] }), { status: 200 });
          }
          assert.equal(u, 'https://colab-t4-demo.trycloudflare.com/v1/models');
          return new Response(JSON.stringify({ data: [{ id: 'qwen3:14b' }] }), { status: 200 });
        },
      });
      const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub });
      try {
        // Activar Colab T4 pasando URL pegada con formato sucio y sin /v1 -> debe extraer URL, probar /v1/models y normalizar a /v1
        const colRes = await fetch(`${srv.origin}/api/live/local-models/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target: 'colab_t4',
            endpoint_url: '|  https://colab-t4-demo.trycloudflare.com/  |',
            model_id: 'qwen3:14b',
          }),
        });
        assert.equal(colRes.status, 200);
        const colJson = await colRes.json();
        assert.equal(colJson.ok, true);
        assert.equal(colJson.colab_t4.status, 'connected');
        assert.equal(colJson.colab_t4.active, true);
        assert.equal(colJson.colab_t4.qwen3_ready, true);
        assert.equal(colJson.colab_t4.endpoint_url, 'https://colab-t4-demo.trycloudflare.com/v1');
        assert.equal(colJson.colab_t4.probed_endpoint, 'https://colab-t4-demo.trycloudflare.com/v1/models');

        // Activar Kaggle 2xT4 con Qwen3 32B -> conecta, normaliza /v1 y desactiva colab_t4
        const kagRes = await fetch(`${srv.origin}/api/live/local-models/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            target: 'kaggle_2xt4',
            endpoint_url: 'https://kaggle-2xt4-demo.trycloudflare.com',
            model_id: 'qwen3:32b',
          }),
        });
        assert.equal(kagRes.status, 200);
        const kagJson = await kagRes.json();
        assert.equal(kagJson.ok, true);
        assert.equal(kagJson.active_target, 'kaggle_2xt4');
        assert.equal(kagJson.kaggle_2xt4.status, 'connected');
        assert.equal(kagJson.kaggle_2xt4.active, true);
        assert.equal(kagJson.kaggle_2xt4.model_ready, true);
        assert.equal(kagJson.kaggle_2xt4.endpoint_url, 'https://kaggle-2xt4-demo.trycloudflare.com/v1');

        const snap = await (await fetch(`${srv.origin}/api/live/snapshot`)).json();
        assert.equal(snap.snapshot.local_models.active_target, 'kaggle_2xt4');
        assert.equal(snap.snapshot.local_models.kaggle_2xt4.status, 'connected');
        assert.equal(snap.snapshot.local_models.colab_t4.active, false);

        // Probe fallido -> devuelve 200 { ok: false } (evita hijack "error code: 502" de Cloudflare Tunnel), expone probed_endpoint y desactiva
        probeShouldFail = true;
        const failRes = await fetch(`${srv.origin}/api/live/local-models/probe`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'kaggle_2xt4', endpoint_url: 'https://kaggle-2xt4-demo.trycloudflare.com/v1' }),
        });
        assert.equal(failRes.status, 200);
        const failJson = await failRes.json();
        assert.equal(failJson.ok, false);
        assert.equal(failJson.kaggle_2xt4.status, 'error');
        assert.equal(failJson.kaggle_2xt4.active, false);
        assert.equal(failJson.kaggle_2xt4.probed_endpoint, 'https://kaggle-2xt4-demo.trycloudflare.com/v1/models');
        assert.ok(failJson.kaggle_2xt4.error.includes('probado:'));

        // GenericOpenAICompatAdapter extrae <think> de Qwen3 y exige stream=true por defecto
        const thoughts = [];
        let defaultStreamSent = false;
        const compat = new GenericOpenAICompatAdapter({
          baseUrl: 'https://colab-t4-demo.trycloudflare.com/v1',
          fetchFn: async (_u, init) => {
            defaultStreamSent = JSON.parse(init.body).stream === true;
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{ message: { content: '<think>Razonando Qwen3 14B</think>Respuesta limpia' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 120, completion_tokens: 18 },
            }), { status: 200 });
          },
        });
        const events = [];
        for await (const ev of compat.execute({
          model: 'qwen3:14b',
          prompt: 'hola',
          onStreamEvent: (s) => thoughts.push(s),
        })) {
          events.push(ev);
        }
        assert.equal(defaultStreamSent, true);
        assert.equal(thoughts[0].thinking, 'Razonando Qwen3 14B');
        assert.equal(events.find((e) => e.type === 'text').text, 'Respuesta limpia');
        assert.ok(events.find((e) => e.type === 'finish').rawStdout.includes('120'));

        // Streaming SSE vivo (evita timeout 100s Cloudflare y emite deltas en tiempo real)
        const sseChunks = [
          'data: {"model":"qwen3:14b","choices":[{"delta":{"reasoning":"Pensando paso 1\\n"}}]}\n\n',
          'data: {"model":"qwen3:14b","choices":[{"delta":{"content":"Salida final"},"finish_reason":"stop"}]}\n\n',
          'data: {"usage":{"prompt_tokens":90,"completion_tokens":12}}\n\n',
          'data: [DONE]\n\n',
        ];
        let sawStreamFlag = false;
        const sseCompat = new GenericOpenAICompatAdapter({
          baseUrl: 'https://colab-t4-demo.trycloudflare.com/v1',
          fetchFn: async (_u, init) => {
            const body = JSON.parse(init.body);
            sawStreamFlag = body.stream === true;
            return new Response(sseChunks.join(''), {
              status: 200,
              headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
            });
          },
        });
        const sseStreamEvents = [];
        const sseOut = [];
        for await (const ev of sseCompat.execute({
          model: 'qwen3:14b',
          prompt: 'hola sse',
          onStreamEvent: (s) => sseStreamEvents.push(s),
        })) {
          sseOut.push(ev);
        }
        assert.equal(sawStreamFlag, true);
        assert.ok(sseStreamEvents.some((s) => s.type === 'step_update' && s.text_delta.includes('Pensando paso 1')));
        assert.equal(sseStreamEvents.find((s) => s.type === 'thought')?.thinking, 'Pensando paso 1');
        assert.equal(sseOut.find((e) => e.type === 'text').text, 'Salida final');
        assert.equal(sseOut.find((e) => e.type === 'usage').usage.output_tokens, 12);
      } finally {
        await srv.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('VL-5: GenericOpenAICompatAdapter con tools sandboxed + bucle de reintento con verificación pre-cierre', async () => {
    const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-compat-tools-'));
    try {
      fs.mkdirSync(path.join(workdir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(workdir, 'src/math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
      fs.writeFileSync(
        path.join(workdir, 'math.test.mjs'),
        "import assert from 'node:assert/strict'; import { add } from './src/math.mjs'; assert.equal(add(2, 3), 5);\n",
        'utf8'
      );

      // Sandbox path traversal debe fallar cerrado
      const escapeRes = executeLocalTool('read_file', { path: '../../etc/passwd' }, { cwd: workdir });
      assert.equal(escapeRes.ok, false);
      assert.ok(escapeRes.error.includes('fuera del workspace'));

      let callTurn = 0;
      const seenMessages = [];
      const compat = new GenericOpenAICompatAdapter({
        baseUrl: 'https://colab-t4-demo.trycloudflare.com/v1',
        fetchFn: async (_u, init) => {
          callTurn += 1;
          const body = JSON.parse(init.body);
          seenMessages.push(body.messages);
          assert.ok(Array.isArray(body.tools) && body.tools.length >= 6);

          if (callTurn === 1) {
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{ message: { content: 'Corregí src/math.mjs sin usar herramientas.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 50, completion_tokens: 10 },
            }), { status: 200 });
          }
          if (callTurn === 2) {
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/math.mjs"}' } }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 80, completion_tokens: 12 },
            }), { status: 200 });
          }
          if (callTurn === 3) {
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{
                    id: 'tc_2',
                    type: 'function',
                    function: {
                      name: 'edit_file',
                      arguments: JSON.stringify({ path: 'src/math.mjs', old_text: 'a - b', new_text: 'a + b' }),
                    },
                  }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 100, completion_tokens: 15 },
            }), { status: 200 });
          }
          if (callTurn === 4) {
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{ message: { content: 'Ya edité src/math.mjs pero aún no corrí el test.' }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 110, completion_tokens: 12 },
            }), { status: 200 });
          }
          if (callTurn === 5) {
            return new Response(JSON.stringify({
              model: 'qwen3:14b',
              choices: [{
                message: {
                  content: '',
                  tool_calls: [{ id: 'tc_3', type: 'function', function: { name: 'run_command', arguments: '{"command":"node math.test.mjs"}' } }],
                },
                finish_reason: 'tool_calls',
              }],
              usage: { prompt_tokens: 120, completion_tokens: 14 },
            }), { status: 200 });
          }
          return new Response(JSON.stringify({
            model: 'qwen3:14b',
            choices: [{ message: { content: 'Corregí `src/math.mjs` (`a + b`) y ejecuté `node math.test.mjs` con exit_code=0.' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 130, completion_tokens: 20 },
          }), { status: 200 });
        },
      });

      const streamEvents = [];
      const outEvents = [];
      for await (const ev of compat.execute({
        model: 'qwen3:14b',
        cwd: workdir,
        prompt: 'Corregí `src/math.mjs` para que add sume y verificá ejecutando `node math.test.mjs`.',
        onStreamEvent: (s) => streamEvents.push(s),
      })) {
        outEvents.push(ev);
      }

      assert.equal(callTurn, 6);
      assert.ok(seenMessages[1].some((m) => String(m.content).includes('REINTENTO DE VERIFICACIÓN #1')));
      assert.ok(seenMessages[4].some((m) => String(m.content).includes('REINTENTO DE VERIFICACIÓN #2')));
      const finish = JSON.parse(outEvents.find((e) => e.type === 'finish').rawStdout);
      assert.equal(finish.num_turns, 6);
      assert.equal(finish.tool_calls, 3);
      assert.equal(finish.verification_retries, 2);
      assert.equal(finish.verification_ok, true);
      assert.equal(outEvents.find((e) => e.type === 'text').text.includes('exit_code=0'), true);
      assert.ok(fs.readFileSync(path.join(workdir, 'src/math.mjs'), 'utf8').includes('a + b'));
      assert.ok(streamEvents.some((s) => Array.isArray(s.tool_calls) && s.tool_calls.includes('verify_closure')));

      // Scaffold [ANDAMIAJE: structured] no debe disparar falso run_command/mutación en tarea research
      const corpusDir = path.join(workdir, 'docs');
      fs.mkdirSync(corpusDir, { recursive: true });
      fs.writeFileSync(path.join(corpusDir, 'arch.md'), 'Puerto 4180\n', 'utf8');
      const resPrompt = [
        '=== MENSAJE A RESPONDER ===',
        'Contenido:',
        'Consultá `docs/` y reportá el puerto activo.',
        '[ANDAMIAJE: structured] Seguí pasos explícitos (1. leer contexto, 2. ejecutar cambio mínimo, 3. verificar salida), sin saltar validaciones.',
        '=== INSTRUCCIONES DE RESPUESTA ===',
      ].join('\n');
      const resCheck = verifyCandidateClosure({
        cwd: workdir,
        prompt: resPrompt,
        responseText: 'El puerto activo es 4180 [arch.md].',
        toolHistory: [{ name: 'search_files', ok: true, relPath: '.', searchHasHits: true, matchedFiles: ['docs/arch.md'] }],
      });
      assert.equal(resCheck.ok, true);
    } finally {
      fs.rmSync(workdir, { recursive: true, force: true });
    }
  });

  await test('VL-6: Ejecución en paralelo Colab 14B + Kaggle 32B a la vez sin colisión de tareas ni estado prematuro', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-visor-par-'));
    try {
      const hub = new LiveVisorHub({
        localModelsFile: path.join(tmpDir, 'local-models.json'),
        fetchFn: async (url) => {
          const modelId = String(url).includes('kaggle') ? 'qwen3:32b' : 'qwen3:14b';
          return new Response(JSON.stringify({ data: [{ id: modelId }] }), { status: 200 });
        },
      });
      const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub });
      try {
        // Sin Kaggle conectado debe fallar 409 al intentar paralelo
        await hub.activateLocalModel({ target: 'colab_t4', endpointUrl: 'https://colab-par.trycloudflare.com/v1', modelId: 'qwen3:14b' });
        const denyRes = await fetch(`${srv.origin}/api/live/launch-parallel`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ tasks: 'eval-code-01' }),
        });
        assert.equal(denyRes.status, 409);

        // Conectar ambos y lanzar 2 procesos mock en paralelo
        await hub.activateLocalModel({ target: 'kaggle_2xt4', endpointUrl: 'https://kaggle-par.trycloudflare.com/v1', modelId: 'qwen3:32b' });
        const spawned = [];
        const fakeSpawn = (_bin, args, opts) => {
          const child = new EventEmitter();
          child.pid = 9000 + spawned.length;
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.kill = () => child.emit('close', 0);
          spawned.push({ args, env: opts.env, child });
          return child;
        };
        const parRes = hub.launchDualParallel({
          visorOrigin: srv.origin,
          tasksSelector: 'eval-code-01',
          spawnFn: fakeSpawn,
        });
        assert.equal(parRes.ok, true);
        assert.equal(parRes.runs.length, 2);
        assert.equal(spawned.length, 2);
        const r14Id = parRes.runs[0].run_id;
        const r32Id = parRes.runs[1].run_id;

        // Re-emisión de run.started desde ambos subprocesos run-eval NO debe resetear ni borrar al par
        hub.ingestEvent({ type: 'run.started', run_id: r14Id, model: 'qwen3:14b', tasks_total: 1 });
        hub.ingestEvent({ type: 'run.started', run_id: r32Id, model: 'qwen3:32b', tasks_total: 1 });

        // Ambas corridas reciben la misma tarea eval-code-01 al mismo tiempo
        hub.ingestEvent({ type: 'task.arrived', run_id: r14Id, task_id: 'eval-code-01', model_key: 'qwen3:14b', prompt_total_chars: 2500 });
        hub.ingestEvent({ type: 'task.arrived', run_id: r32Id, task_id: 'eval-code-01', model_key: 'qwen3:32b', prompt_total_chars: 2500 });
        hub.ingestEvent({ type: 'llm.thought', run_id: r14Id, task_id: 'eval-code-01', step_index: 1, thinking: 'Pensamiento 14B', tokens_in: 100, tokens_out: 30 });
        hub.ingestEvent({ type: 'llm.thought', run_id: r32Id, task_id: 'eval-code-01', step_index: 1, thinking: 'Pensamiento 32B', tokens_in: 120, tokens_out: 45 });

        let snap = hub.getSnapshot();
        assert.equal(snap.parallel_mode, true);
        assert.equal(snap.tasks.length, 2);
        assert.equal(snap.parallel_runs.length, 2);
        assert.equal(snap.status, 'running');

        // Termina 14B primero -> visor debe seguir 'running' hasta que cierre 32B
        hub.ingestEvent({
          type: 'task.completed',
          run_id: r14Id,
          task_id: 'eval-code-01',
          pass: false,
          deterministic: { pass: false, checks: [{ id: 'git_diff_scope', type: 'git_diff_scope', pass: false, detail: '0 cambios' }] },
          efficiency_metrics: { invocation_duration_v1: 5000, token_usage_v1: { in: 100, out: 30 } },
        });
        hub.ingestEvent({ type: 'run.finished', run_id: r14Id, status: 'completed' });
        snap = hub.getSnapshot();
        assert.equal(snap.status, 'running');

        // Termina 32B después -> ahora sí pasa a 'completed' con 1/2 PASS
        hub.ingestEvent({
          type: 'task.completed',
          run_id: r32Id,
          task_id: 'eval-code-01',
          pass: true,
          ep2_verified: true,
          deterministic: { pass: true, checks: [{ id: 'unit_tests_pass', type: 'exit_code', pass: true, detail: 'ok' }] },
          efficiency_metrics: { invocation_duration_v1: 8000, token_usage_v1: { in: 120, out: 45 } },
        });
        hub.ingestEvent({ type: 'run.finished', run_id: r32Id, status: 'completed' });
        snap = hub.getSnapshot();
        assert.equal(snap.status, 'completed');
        assert.equal(snap.metrics.tasks_completed, 2);
        assert.equal(snap.metrics.tasks_passed, 1);
        assert.equal(snap.parallel_runs[0].tasks_passed, 0);
        assert.equal(snap.parallel_runs[1].tasks_passed, 1);
        assert.ok((await (await fetch(`${srv.origin}/`)).text()).includes('Correr 2 en paralelo'));
      } finally {
        await srv.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('VL-7: Fallas de túnel/timeout (HTTP 530 / component.event error) se propagan EN VIVO sin refrescar al grafo, fugas y tarjeta', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-visor-err-'));
    try {
      const hub = new LiveVisorHub({
        localModelsFile: path.join(tmpDir, 'local-models.json'),
        fetchFn: async () => new Response('<!doctype html><title>Cloudflare 530</title>', { status: 530 }),
      });
      const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub });
      try {
        const ac = new AbortController();
        const sseRes = await fetch(`${srv.origin}/api/live/stream`, { signal: ac.signal });
        const reader = sseRes.body.getReader();
        await reader.read(); // snapshot inicial

        // 1) Probe HTTP 530 -> tarjeta error + SSE broadcast inmediato
        const kRes = await fetch(`${srv.origin}/api/live/local-models/activate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target: 'kaggle_2xt4', endpoint_url: 'https://dead-kaggle.trycloudflare.com/v1', model_id: 'qwen3:32b' }),
        });
        const kJson = await kRes.json();
        assert.equal(kJson.ok, false);
        assert.equal(kJson.kaggle_2xt4.status, 'error');
        assert.ok(kJson.kaggle_2xt4.error.includes('HTTP 530'));

        // 2) Error de corrida -> component.event status='error' emite snapshot completo inmediato con nodo y fuga en rojo
        await fetch(`${srv.origin}/api/live/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'task.arrived', run_id: 'err-run-1', task_id: 'eval-code-01', model_key: 'qwen3:32b' }),
        });
        await fetch(`${srv.origin}/api/live/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: 'component.event',
            run_id: 'err-run-1',
            task_id: 'eval-code-01',
            piece_id: 'gateway_local',
            edge_id: 'e_emp_gw',
            name: 'gateway_error',
            status: 'error',
            detail: 'Timeout 300s esperando Kaggle 32B',
          }),
        });
        await fetch(`${srv.origin}/api/live/event`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'run.finished', run_id: 'err-run-1', status: 'error', error_message: 'Timeout 300s esperando Kaggle 32B' }),
        });
        ac.abort();

        const snap = (await (await fetch(`${srv.origin}/api/live/snapshot`)).json()).snapshot;
        const gw = snap.pieces.find((p) => p.id === 'gateway_local');
        const eGw = snap.edges.find((e) => e.id === 'e_emp_gw');
        assert.equal(snap.status, 'error');
        assert.ok(gw.status === 'fail' || gw.status === 'leak');
        assert.ok(gw.failures_count >= 1);
        assert.ok(gw.where_it_fails.some((x) => x.includes('Timeout 300s')));
        assert.ok(eGw.leak_count >= 1);
        assert.ok(snap.leaks.some((l) => l.piece_id === 'gateway_local' && l.detail.includes('Timeout 300s')));
        const html = await (await fetch(`${srv.origin}/`)).text();
        assert.ok(html.includes('live-error-banner'));
      } finally {
        await srv.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  await test('VL-8: watchdog no culpa subtree_budget tras calibration_budget y recupera nodo tras stall', async () => {
    const hub = new LiveVisorHub({ stallThresholdMs: 60 });
    hub.ingestEvent({ type: 'run.started', run_id: 'stall-rec-1', tasks_total: 1, model: 'qwen3:14b' });
    hub.ingestEvent({ type: 'task.arrived', run_id: 'stall-rec-1', task_id: 'eval-code-01', model_key: 'qwen3:14b' });
    hub.ingestEvent({
      type: 'component.event',
      run_id: 'stall-rec-1',
      task_id: 'eval-code-01',
      piece_id: 'subtree_budget',
      edge_id: 'e_gov_budget',
      name: 'calibration_budget',
      status: 'ok',
      detail: 'single_agent · max_tok=n/a',
    });

    await new Promise((r) => setTimeout(r, 2200));
    let snap = hub.getSnapshot();
    const sb = snap.pieces.find((p) => p.id === 'subtree_budget');
    const gw = snap.pieces.find((p) => p.id === 'gateway_local');
    assert.equal(sb.status, 'ok', 'subtree_budget no debe quedar trabado tras calibration_budget');
    assert.equal(sb.stalls_count, 0);
    assert.equal(gw.status, 'stalled', 'espera sin LLM debe atribuirse a gateway_local');
    assert.equal(gw.where_it_fails.length, 0, 'traba transitoria no debe contaminar where_it_fails');

    // Al llegar primer thought real, recupera gateway_local inmediatamente
    hub.ingestEvent({
      type: 'llm.thought',
      run_id: 'stall-rec-1',
      task_id: 'eval-code-01',
      step_index: 1,
      thinking: 'Analizando src/pricing.js',
      tokens_in: 1200,
      tokens_out: 45,
      elapsed_ms: 2300,
    });
    snap = hub.getSnapshot();
    const gwAfter = snap.pieces.find((p) => p.id === 'gateway_local');
    assert.equal(snap.tasks[0].stall, null);
    assert.equal(snap.tasks[0].stage, 'thinking');
    assert.equal(gwAfter.status, 'active');

    // En app.js pieceColors no debe quedar pintado stalled solo por stalls_count > 0
    const appJs = fs.readFileSync(new URL('../src/visor/public/app.js', import.meta.url), 'utf8');
    assert.ok(appJs.includes("const isStalled = p.status === 'stalled';"));
    hub.ingestEvent({ type: 'run.finished', run_id: 'stall-rec-1', status: 'completed' });

    // Verifica que edit_file tolera prefijos "N: " copiados de read_file y devuelve file_excerpt ante fallo
    const { executeLocalTool } = await import('../src/adapters/local-tools.mjs');
    const tmpEditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'visor-edit-tool-'));
    try {
      fs.writeFileSync(path.join(tmpEditDir, 'sample.js'), 'const a = 1;\nconst b = 2;\nexport default a + b;\n', 'utf8');
      const missRes = executeLocalTool('edit_file', { path: 'sample.js', old_text: 'const z = 9;', new_text: 'const z = 10;' }, { cwd: tmpEditDir });
      assert.equal(missRes.ok, false);
      assert.ok(missRes.file_excerpt.includes('2: const b = 2;'));
      const prefixRes = executeLocalTool('edit_file', { path: 'sample.js', old_text: '2: const b = 2;', new_text: '2: const b = 42;' }, { cwd: tmpEditDir });
      assert.equal(prefixRes.ok, true);
      assert.ok(fs.readFileSync(path.join(tmpEditDir, 'sample.js'), 'utf8').includes('const b = 42;'));
    } finally {
      fs.rmSync(tmpEditDir, { recursive: true, force: true });
    }
  });

  await test('VL-9: pensamiento UNICO continuo sin duplicados/fragmentos entre pasos', () => {
    const hub = new LiveVisorHub({});
    hub.ingestEvent({ type: 'run.started', run_id: 'vl9', tasks_total: 1, model: 'qwen3:14b' });
    hub.ingestEvent({ type: 'task.arrived', run_id: 'vl9', task_id: 'eval-code-01', model_key: 'qwen3:14b' });
    // deltas partidos a mitad de palabra
    for (const d of ['Analizando el mód', 'ulo de precios y la fun', 'ción de redondeo. ']) {
      hub.ingestEvent({ type: 'llm.thought', run_id: 'vl9', task_id: 'eval-code-01', step_index: 1, text_delta: d });
    }
    let th = hub.getSnapshot().tasks[0].thoughts;
    assert.equal(th.length, 1);
    assert.equal(th[0].thinking_excerpt, 'Analizando el módulo de precios y la función de redondeo. ');
    const prefix = th[0].thinking_excerpt;
    // cierre de turno repite el razonamiento completo (duplicado clasico del adapter)
    hub.ingestEvent({ type: 'llm.thought', run_id: 'vl9', task_id: 'eval-code-01', step_index: 1, thinking: prefix.trim() });
    // paso 2 con solape truncado + continuacion
    hub.ingestEvent({ type: 'llm.thought', run_id: 'vl9', task_id: 'eval-code-01', step_index: 2, thinking: 'la función de redondeo. Ahora reviso los tests.' });
    // texto largo >420: el principio NO se borra (sin ventana deslizante)
    const long = 'x'.repeat(900);
    hub.ingestEvent({ type: 'llm.thought', run_id: 'vl9', task_id: 'eval-code-01', step_index: 3, text_delta: long });
    th = hub.getSnapshot().tasks[0].thoughts;
    assert.equal(th.length, 1, 'un solo pensamiento continuo');
    assert.ok(th[0].thinking_excerpt.startsWith('Analizando el módulo'), 'prefijo estable');
    assert.ok(th[0].thinking_excerpt.includes('Ahora reviso los tests.'));
    assert.equal(th[0].thinking_excerpt.split('Analizando el módulo').length - 1, 1, 'sin duplicados');
    assert.ok(th[0].thinking_excerpt.length > 900);
    const appJs = fs.readFileSync(new URL('../src/visor/public/app.js', import.meta.url), 'utf8');
    assert.ok(appJs.includes('thought-continuous'));
    assert.ok(!appJs.includes('recentThoughts'), 'sin fragmentos revertidos');
    assert.ok(!appJs.includes('(${th.elapsed_ms}ms)'), 'sin marcas ms por fragmento');
    hub.ingestEvent({ type: 'run.finished', run_id: 'vl9', status: 'completed' });
  });

  await test('VL-10: heartbeat llm.waiting + umbral 90s primer token y tier grande para 32b', async () => {
    assert.equal(classifyModelTier('qwen3:32b'), 'grande');
    assert.equal(classifyModelTier('qwen3:14b'), 'chico');

    const hub = new LiveVisorHub({ stallThresholdMs: 50, firstTokenStallMs: 3500 });
    hub.ingestEvent({ type: 'run.started', run_id: 'vl10', tasks_total: 1, model: 'qwen3:32b' });
    hub.ingestEvent({ type: 'task.arrived', run_id: 'vl10', task_id: 'eval-code-01', model_key: 'qwen3:32b' });
    hub.ingestEvent({ type: 'llm.waiting', run_id: 'vl10', task_id: 'eval-code-01', step_index: 1, wait_ms: 24000 });

    await new Promise((r) => setTimeout(r, 2200));
    const snapBefore = hub.getSnapshot();
    const gwBefore = snapBefore.pieces.find((p) => p.id === 'gateway_local');
    assert.equal(snapBefore.tasks[0].model_tier, 'grande');
    assert.equal(snapBefore.tasks[0].stall, null, 'espera < firstTokenStallMs no debe marcar trabado');
    assert.equal(gwBefore.status, 'active');
    assert.ok(gwBefore.last_detail.includes('Esperando 1er token / carga VRAM (24s)'));

    await new Promise((r) => setTimeout(r, 2200));
    const snapAfter = hub.getSnapshot();
    assert.ok(snapAfter.tasks[0].stall !== null, 'superado firstTokenStallMs sin bytes debe detectar traba real');
    assert.equal(snapAfter.tasks[0].stall.piece_id, 'gateway_local');

    hub.ingestEvent({ type: 'run.finished', run_id: 'vl10', status: 'error' });
    assert.equal(hub.getSnapshot().run.status, 'error');
  });

  await test('VL-11: streaming tool_delta en SSE, sonda /api/ps VRAM y HTTP 524 como failed (no alucinacion)', async () => {
    let seenHeaders = null;
    const mockFetch = async (url, init = {}) => {
      seenHeaders = init.headers || {};
      const chunks = [
        'data: {"model":"qwen3:32b","choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"list_dir","arguments":""}}]}}]}\n\n',
        'data: {"model":"qwen3:32b","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\".\\"}"}}]}}]}\n\n',
        'data: {"model":"qwen3:32b","choices":[{"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":100,"completion_tokens":12}}\n\n',
        'data: [DONE]\n\n',
      ];
      let idx = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (idx < chunks.length) {
            controller.enqueue(new TextEncoder().encode(chunks[idx++]));
          } else {
            controller.close();
          }
        },
      });
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const { GenericOpenAICompatAdapter } = await import('../src/adapters/openai-compat.mjs');
    const adapter = new GenericOpenAICompatAdapter({ fetchFn: mockFetch, baseUrl: 'https://mock-kaggle.trycloudflare.com/v1' });
    const streamEvts = [];
    for await (const _e of adapter.execute({
      model: 'qwen3:32b',
      prompt: 'test',
      cwd: process.cwd(),
      maxTurns: 1,
      onStreamEvent: (ev) => streamEvts.push(ev),
    })) { /* consume */ }
    assert.ok(String(seenHeaders.Accept || '').includes('text/event-stream'));
    assert.equal(seenHeaders['Cache-Control'], 'no-cache');
    assert.ok(streamEvts.some((ev) => ev.type === 'thought'));

    // Sonda /api/ps -> vram_loaded=false + HTTP 524 -> stage='failed'
    const tmpVl11Dir = fs.mkdtempSync(path.join(os.tmpdir(), 'visor-vl11-'));
    try {
      const hub = new LiveVisorHub({
        localModelsFile: path.join(tmpVl11Dir, 'local-models.json'),
        fetchFn: async (u) => {
          if (String(u).endsWith('/v1/models')) {
            return new Response(JSON.stringify({ data: [{ id: 'qwen3:32b' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          if (String(u).endsWith('/api/ps')) {
            return new Response(JSON.stringify({ models: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
          }
          return new Response('not found', { status: 404 });
        },
      });
      const probe = await hub.probeCompatEndpoint({ target: 'kaggle_2xt4', endpointUrl: 'https://mock-kaggle.trycloudflare.com/v1', modelId: 'qwen3:32b' });
      assert.equal(probe.ok, true);
      assert.equal(probe.kaggle_2xt4.vram_loaded, false);
      assert.deepEqual(probe.kaggle_2xt4.vram_models, []);

      hub.ingestEvent({ type: 'run.started', run_id: 'vl11', tasks_total: 1, model: 'qwen3:32b' });
      hub.ingestEvent({ type: 'task.arrived', run_id: 'vl11', task_id: 'eval-code-01', model_key: 'qwen3:32b' });
      hub.ingestEvent({
        type: 'task.completed',
        run_id: 'vl11',
        task_id: 'eval-code-01',
        pass: false,
        error: 'PROVIDER_SERVER_ERROR: HTTP 524: Túnel Cloudflare desconectado o timeout en origen (idle/524)',
        deterministic: { pass: false, empty_closure_detected: true, checks: [{ id: 'non_empty_delivery', type: 'non_empty_delivery', pass: false }] },
      });
      const snap = hub.getSnapshot();
      assert.equal(snap.tasks[0].stage, 'failed');
      assert.ok(!snap.leaks.some((l) => l.kind === 'hallucination'), 'HTTP 524 no debe registrarse como alucinacion');
      hub.ingestEvent({ type: 'run.finished', run_id: 'vl11', status: 'error' });
    } finally {
      fs.rmSync(tmpVl11Dir, { recursive: true, force: true });
    }
  });

  await test('VL-12: instalador de una linea (/install.sh, /install.ps1, /releases/*) e instalacion limpia end-to-end', async () => {
    const tmpCleanHome = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-clean-install-'));
    const hub = new LiveVisorHub({ localModelsFile: path.join(tmpCleanHome, 'visor-local-models.json') });
    const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub });
    try {
      const shRes = await fetch(`${srv.origin}/install.sh`);
      assert.equal(shRes.status, 200);
      const shText = await shRes.text();
      assert.ok(shText.includes('https://inagate.martoneworkshop.com') || shText.includes('https://harness.martoneworkshop.com'));

      const ps1Res = await fetch(`${srv.origin}/install.ps1`);
      assert.equal(ps1Res.status, 200);
      const ps1Text = await ps1Res.text();
      assert.ok(ps1Text.includes('Expand-Archive') && ps1Text.includes('inagate.cmd'));

      const manRes = await fetch(`${srv.origin}/releases/latest.json`);
      assert.equal(manRes.status, 200);
      const manifest = await manRes.json();
      assert.ok(manifest.version && manifest.tar_sha256 && manifest.zip_sha256);

      // Ejecución real estilo `curl -fsSL .../install.sh | sh` en HOME completamente limpio (async para no bloquear event loop del servidor)
      const { spawn } = await import('node:child_process');
      const runAsync = (cmd, args, opts) => new Promise((resolve) => {
        const ch = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        ch.stdout?.on('data', (d) => { stdout += d.toString('utf8'); });
        ch.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });
        ch.on('close', (status) => resolve({ status, stdout, stderr }));
      });
      const installDir = path.join(tmpCleanHome, '.inagate');
      const binDir = path.join(tmpCleanHome, '.local', 'bin');
      const pipeCmd = `curl -fsSL "${srv.origin}/install.sh" | sh`;
      const instRun = await runAsync('/bin/sh', ['-c', pipeCmd], {
        cwd: tmpCleanHome,
        env: {
          PATH: `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
          HOME: tmpCleanHome,
          INAGATE_BASE_URL: srv.origin,
          INAGATE_INSTALL_DIR: installDir,
          INAGATE_BIN_DIR: binDir,
        },
      });
      assert.equal(instRun.status, 0, `install.sh falló:\n${instRun.stderr}\n${instRun.stdout}`);
      const installedBin = path.join(binDir, 'inagate');
      assert.ok(fs.existsSync(installedBin), 'binario inagate creado en ~/.local/bin');

      // Ejecutar binario instalado desde /tmp (fuera del repo) con HOME limpio
      const verRun = await runAsync(installedBin, ['--version'], {
        cwd: tmpCleanHome,
        env: { HOME: tmpCleanHome, PATH: `${binDir}:/usr/bin:/bin` },
      });
      assert.equal(verRun.status, 0, verRun.stderr);
      assert.ok(verRun.stdout.trim().includes(manifest.version));

      const docRun = await runAsync(installedBin, ['doctor', '--json', '--skip-network'], {
        cwd: tmpCleanHome,
        env: { HOME: tmpCleanHome, PATH: `${binDir}:/usr/bin:/bin` },
      });
      assert.ok([0, 1].includes(docRun.status));
      const docLines = docRun.stdout.trim().split('\n').filter(Boolean);
      assert.ok(docLines.length >= 1, 'doctor --json debe emitir al menos 1 linea JSON');
      const docJson = JSON.parse(docLines[docLines.length - 1]);
      assert.equal(docJson.type !== undefined || docJson.ok !== undefined, true);
    } finally {
      await srv.stop();
      fs.rmSync(tmpCleanHome, { recursive: true, force: true });
    }
  });
} finally {
  // cleanup
}

await test('VL-13: reintento 524 sin alterar reasoning_effort + recomendaciones con estado (ninguna ignorada)', async () => {
    const { GenericOpenAICompatAdapter, RETRYABLE_TUNNEL_STATUS } = await import('../src/adapters/openai-compat.mjs');
    assert.ok(RETRYABLE_TUNNEL_STATUS.has(524) && !RETRYABLE_TUNNEL_STATUS.has(530));
    const bodies = [];
    let calls = 0;
    const mockFetch = async (url, init = {}) => {
      calls += 1; bodies.push(JSON.parse(init.body));
      if (calls === 1) return new Response('<html><title>524</title></html>', { status: 524, headers: { 'Content-Type': 'text/html' } });
      const body = new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('data: {"model":"qwen3:32b","choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
        c.close();
      }});
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    };
    const adapter = new GenericOpenAICompatAdapter({ fetchFn: mockFetch, baseUrl: 'https://mock-kaggle.trycloudflare.com/v1', retryDelayMs: 5 });
    for await (const _e of adapter.execute({ model: 'qwen3:32b', prompt: 'test', maxTurns: 1 })) {}
    assert.equal(calls, 2, '524 debe reintentar una vez');
    assert.equal(bodies[1].reasoning_effort, undefined, 'retry 524 no debe inyectar reasoning_effort=low/none');

    const hub = new LiveVisorHub({});
    hub.ingestEvent({ type: 'run.started', run_id: 'vl13', tasks_total: 1, model: 'qwen3:32b' });
    hub.ingestEvent({ type: 'task.arrived', run_id: 'vl13', task_id: 'eval-code-01', model_key: 'qwen3:32b' });
    hub.ingestEvent({ type: 'task.completed', run_id: 'vl13', task_id: 'eval-code-01', pass: false,
      error: 'PROVIDER_SERVER_ERROR: HTTP 524: tunel', deterministic: { pass: false, checks: [] } });
    const snap = hub.getSnapshot();
    assert.ok(Array.isArray(snap.recommendations) && snap.recommendations.length > 0);
    for (const r of snap.recommendations) {
      assert.ok(['implementada', 'pendiente', 'no_aplica'].includes(r.estado), `estado explicito en ${r.piece_id}`);
      assert.ok(r.motivo && r.motivo.length > 10, `motivo registrado en ${r.piece_id}`);
    }
    hub.ingestEvent({ type: 'run.finished', run_id: 'vl13', status: 'error' });
  });

await test('VL-14: Skills refleja by_tier/implementada, Gateway no cuadriplica timeout, EP-1 no culpa error de proveedor y deltas no inflan inference_calls', async () => {
  const { RECOMMENDATION_REGISTRY } = await import('../src/visor/live-hub.mjs');
  assert.equal(RECOMMENDATION_REGISTRY.skills.estado, 'implementada');
  assert.ok(!RECOMMENDATION_REGISTRY.gateway_local.motivo.includes('con reasoning_effort=low'));
  assert.ok(RECOMMENDATION_REGISTRY.gateway_local.motivo.includes('16384'));

  const hub = new LiveVisorHub({});
  hub.ingestEvent({ type: 'run.started', run_id: 'vl14', tasks_total: 2, model: 'qwen3:14b' });
  hub.ingestEvent({
    type: 'task.arrived', run_id: 'vl14', task_id: 'eval-code-01', model_key: 'qwen3:14b',
    bridge_tools_stats: { count: 6, def_chars: 2514, profile: 'hot_worker' },
  });
  // 10 deltas de streaming -> no deben inflar inference_calls a 10
  for (let i = 0; i < 10; i++) {
    hub.ingestEvent({ type: 'llm.thought', run_id: 'vl14', task_id: 'eval-code-01', step_index: 1, text_delta: `tok${i} ` });
  }
  assert.equal(hub.getSnapshot().tasks[0].inference_calls, 1, 'deltas de stream no inflan inference_calls');
  hub.ingestEvent({
    type: 'task.completed', run_id: 'vl14', task_id: 'eval-code-01', pass: true,
    deterministic: { pass: true, checks: [{ id: 'ok', pass: true }] },
    efficiency_metrics: { tool_call_count_v1: 3, inference_call_count_v1: 3, invocation_duration_v1: 10000, token_usage_v1: { in: 5000, out: 1000 } },
  });

  // Tarea 2: falla por local_total_timeout (emite gateway_error + task.completed con error)
  hub.ingestEvent({
    type: 'task.arrived', run_id: 'vl14', task_id: 'eval-code-03', model_key: 'qwen3:14b',
    bridge_tools_stats: { count: 6, def_chars: 2514, profile: 'hot_worker' },
  });
  hub.ingestEvent({
    type: 'component.event', run_id: 'vl14', task_id: 'eval-code-03',
    piece_id: 'gateway_local', edge_id: 'e_emp_gw', name: 'gateway_error', status: 'error',
    detail: 'PROVIDER_ABORTED [local_total_timeout]',
    error_detail: { code: 'PROVIDER_ABORTED', abort_origin: 'local_total_timeout' },
  });
  hub.ingestEvent({
    type: 'task.completed', run_id: 'vl14', task_id: 'eval-code-03', pass: false,
    error: 'PROVIDER_ABORTED [local_total_timeout]: Timeout total local excedido',
    error_detail: { code: 'PROVIDER_ABORTED', abort_origin: 'local_total_timeout' },
    deterministic: { pass: false, empty_closure_detected: true, checks: [{ id: 'unit_tests_pass', type: 'exit_code', pass: false }] },
    efficiency_metrics: { tool_call_count_v1: 6, inference_call_count_v1: 7, invocation_duration_v1: 600000, token_usage_v1: { in: 28000, out: 6000 } },
  });

  const snap = hub.getSnapshot();
  const skillsPiece = snap.pieces.find((p) => p.id === 'skills');
  assert.equal(skillsPiece.by_tier.chico.tasks, 2, 'Skills debe contabilizar tareas en by_tier.chico');
  assert.equal(skillsPiece.by_tier.chico.passed, 1);

  const gwRec = snap.recommendations.find((r) => r.piece_id === 'gateway_local');
  assert.equal(gwRec.hallazgos, 1, '1 timeout no debe cuadriplicarse a 4 hallazgos en Gateway local');

  const ep1Piece = snap.pieces.find((p) => p.id === 'ep1_verifier');
  assert.equal(ep1Piece.failures_count, 0, 'error de proveedor no debe inflar hallazgos de EP-1');
  assert.equal(ep1Piece.where_it_fails.length, 0);

  hub.ingestEvent({ type: 'run.finished', run_id: 'vl14', status: 'completed' });
});

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE VISOR EN VIVO FASE 1: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}

