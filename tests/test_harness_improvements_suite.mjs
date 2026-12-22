#!/usr/bin/env node
/**
 * tests/test_harness_improvements_suite.mjs
 * Mejoras banca 14B 2026-12-22: verificación pre-cierre por el harness,
 * perfil local de timeouts + warm-up, retry first-token turno 1,
 * checkpoint de presupuesto 70% y poda de tools por categoría.
 * Sin red externa ni GPU: fetch falso + workspaces temporales.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  GenericOpenAICompatAdapter,
  LOCAL_PROVIDER_KEEP_ALIVE,
  LOCAL_PROVIDER_REQUIRED_NUM_CTX,
  LOCAL_PROVIDER_TIMEOUT_PROFILE,
  assertImmutableMessagePrefix,
  assertNoCheckpointVerificationCollision,
  assertPreClosureVerificationNotBypassed,
  compactMessagesWindow,
  computeBudgetProgress,
  formatBoundedToolContent,
  resolveCompatTimeouts,
  shouldSkipVerificationRetry,
} from '../src/adapters/openai-compat.mjs';
import { ERROR_CODES } from '../src/errors.mjs';
import {
  checkJsSyntax,
  executeLocalTool,
  extractJsExports,
  runHarnessVerification,
  selectWorkspaceTools,
} from '../src/adapters/local-tools.mjs';
import {
  COLAB_T4_SNIPPET,
  KAGGLE_2XT4_SNIPPET,
} from '../src/visor/live-hub.mjs';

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

function tmpWorkspace(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-harness-imp-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return dir;
}

function jsonResponse(message) {
  return new Response(JSON.stringify({
    model: 'qwen3:14b',
    choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function toolCall(name, args, id = 'call_1') {
  return {
    content: '',
    tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
  };
}

function scriptedFetch(steps, captured = []) {
  let idx = 0;
  return async (_url, init = {}) => {
    captured.push(JSON.parse(init.body || '{}'));
    const step = steps[Math.min(idx, steps.length - 1)];
    idx += 1;
    if (typeof step === 'function') return step(init);
    return jsonResponse(step);
  };
}

async function collect(adapter, request) {
  const events = [];
  for await (const evt of adapter.execute(request)) events.push(evt);
  const finish = events.find((e) => e.type === 'finish');
  return { events, finish, raw: finish ? JSON.parse(finish.rawStdout) : null };
}

await test('HI-1: perfil local 300s/120s solo con localProfile; explícito manda', async () => {
  const local = resolveCompatTimeouts({ localProfile: true }, {});
  assert.equal(local.firstTokenCfg.ms, LOCAL_PROVIDER_TIMEOUT_PROFILE.firstTokenMs);
  assert.equal(local.firstTokenCfg.source, 'local_profile_default');
  assert.equal(local.idleCfg.ms, LOCAL_PROVIDER_TIMEOUT_PROFILE.idleMs);
  const plain = resolveCompatTimeouts({}, {});
  assert.equal(plain.firstTokenCfg.ms, 120000);
  assert.equal(plain.idleCfg.ms, 45000);
  const explicit = resolveCompatTimeouts({ localProfile: true, firstTokenTimeoutMs: 5000 }, {});
  assert.equal(explicit.firstTokenCfg.ms, 5000);
});

await test('HI-2: poda de tools por categoría (research/governance solo lectura)', async () => {
  assert.deepEqual(
    selectWorkspaceTools('research').map((t) => t.function.name),
    ['list_dir', 'read_file', 'search_files']
  );
  assert.equal(selectWorkspaceTools('code').length, 6);
  assert.equal(selectWorkspaceTools('coordination').length, 6);
  assert.equal(selectWorkspaceTools(null).length, 6);
  assert.equal(selectWorkspaceTools('desconocida').length, 6);
});

await test('HI-3: runHarnessVerification corre comando real y no inventa sin comando', async () => {
  const dir = tmpWorkspace({ 'ok.txt': 'x' });
  const ok = runHarnessVerification({ cwd: dir, verifyCommand: 'true' });
  assert.equal(ok.ran, true);
  assert.equal(ok.ok, true);
  const bad = runHarnessVerification({ cwd: dir, verifyCommand: 'echo FALLO_REAL; exit 3' });
  assert.equal(bad.ok, false);
  assert.equal(bad.exit_code, 3);
  assert.ok(bad.output_tail.includes('FALLO_REAL'));
  const none = runHarnessVerification({ cwd: dir });
  assert.equal(none.ran, false);
  assert.equal(none.ok, null);
});

await test('HI-4: verificación del harness devuelve el rojo y el reintento corrige', async () => {
  const dir = tmpWorkspace({
    'src/value.js': 'export const value = 1;\n',
    'check.mjs': "import { value } from './src/value.js'; if (value !== 2) { console.error('value debe ser 2, es', value); process.exit(1); }\n",
  });
  const captured = [];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch([
      toolCall('read_file', { path: 'src/value.js' }),
      toolCall('edit_file', { path: 'src/value.js', old_text: 'value = 1', new_text: 'value = 3' }, 'call_2'),
      { content: 'Corregí src/value.js. Verificado: todo OK, evidencia confirmada.' },
      toolCall('edit_file', { path: 'src/value.js', old_text: 'value = 3', new_text: 'value = 2' }, 'call_3'),
      { content: 'Corregí src/value.js a value = 2 y la verificación del harness pasa.' },
    ], captured),
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-4',
    model: 'qwen3:14b',
    prompt: 'Corregí `src/value.js` para que value sea 2.',
    cwd: dir,
    stream: false,
    taskCategory: 'code',
    verifyCommand: 'node check.mjs',
    timeoutMs: 60000,
  });
  assert.equal(raw.verification_ok, true);
  assert.ok(raw.verification_retries >= 1, 'debió reintentar tras el rojo del harness');
  assert.equal(raw.harness_verification.ran, true);
  assert.equal(raw.harness_verification.ok, true);
  const retryMsg = JSON.stringify(captured[3].messages);
  assert.ok(retryMsg.includes('verificación del harness FALLÓ'), 'el rojo real vuelve al modelo');
  assert.equal(fs.readFileSync(path.join(dir, 'src/value.js'), 'utf8'), 'export const value = 2;\n');
});

await test('HI-5: cierre falso agotado queda marcado NO verificado por el harness', async () => {
  const dir = tmpWorkspace({
    'src/value.js': 'export const value = 1;\n',
    'check.mjs': 'process.exit(1);\n',
  });
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch([
      toolCall('read_file', { path: 'src/value.js' }),
      { content: 'Verificado: evidencia confirmada, todo pasa.' },
    ]),
  });
  const { events, raw } = await collect(adapter, {
    taskId: 'hi-5',
    model: 'qwen3:14b',
    prompt: 'Revisá `src/value.js` y reportá.',
    cwd: dir,
    stream: false,
    taskCategory: 'code',
    verifyCommand: 'node check.mjs',
    maxVerificationRetries: 1,
    timeoutMs: 60000,
  });
  assert.equal(raw.verification_ok, false);
  assert.equal(raw.harness_verification.ok, false);
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('\n');
  assert.ok(text.includes('NO está verificada'), 'la nota del harness invalida el cierre falso');
});

await test('HI-6: retry único ante first-token timeout en turno 1', async () => {
  let calls = 0;
  const encoder = new TextEncoder();
  const fetchFn = async (_url, init = {}) => {
    calls += 1;
    if (calls === 1) {
      const stream = new ReadableStream({
        start(controller) {
          init.signal?.addEventListener('abort', () => {
            try { controller.error(new DOMException('This operation was aborted', 'AbortError')); } catch { /* noop */ }
          }, { once: true });
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    }
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('data: {"model":"qwen3:14b","choices":[{"delta":{"content":"hola verificado"},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\n'));
        controller.enqueue(encoder.encode('data: [DONE]\n\n'));
        controller.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const adapter = new GenericOpenAICompatAdapter({ baseUrl: 'http://127.0.0.1:11434/v1', fetchFn });
  const { events } = await collect(adapter, {
    taskId: 'hi-6',
    model: 'qwen3:14b',
    prompt: 'saludá',
    firstTokenTimeoutMs: 60,
    idleTimeoutMs: 5000,
    timeoutMs: 10000,
  });
  assert.equal(calls, 2, 'un reintento tras el frío');
  assert.ok(events.some((e) => e.type === 'text' && e.text.includes('hola')));
});

await test('HI-7: checkpoint de presupuesto al 70% inyecta cierre parcial', async () => {
  const dir = tmpWorkspace({ 'a.txt': 'contenido\n' });
  const captured = [];
  const steps = [
    async () => {
      await new Promise((r) => setTimeout(r, 760));
      return jsonResponse(toolCall('read_file', { path: 'a.txt' }));
    },
    { content: 'Entrega parcial verificable: leí a.txt, contiene "contenido".' },
  ];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch(steps, captured),
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-7',
    model: 'qwen3:14b',
    prompt: 'Leé `a.txt` y reportá.',
    cwd: dir,
    stream: false,
    taskCategory: 'research',
    timeoutMs: 1000,
  });
  assert.equal(raw.budget_checkpoint_signaled, true);
  assert.ok(JSON.stringify(captured[1].messages).includes('CHECKPOINT DE PRESUPUESTO'));
  assert.deepEqual(raw.tools_offered, ['list_dir', 'read_file', 'search_files']);
});

await test('HI-8: warmUp resiliente (Ollama /api/ps ya cargado, /api/generate+524+polling /api/ps, fallback stream=true nunca stream=false)', async () => {
  // 8a. Ollama ya cargado en /api/ps -> 1 sola llamada, retorna context_length real
  const callsLoaded = [];
  const adapterLoaded = new GenericOpenAICompatAdapter({
    baseUrl: 'https://demo.trycloudflare.com/v1',
    fetchFn: async (url) => {
      callsLoaded.push(String(url));
      assert.equal(String(url), 'https://demo.trycloudflare.com/api/ps');
      return new Response(JSON.stringify({
        models: [{ name: 'qwen3:14b', context_length: 16384, size_vram: 10500000000 }],
      }), { status: 200 });
    },
  });
  const resLoaded = await adapterLoaded.warmUp({ model: 'qwen3:14b' });
  assert.equal(resLoaded.ok, true);
  assert.equal(resLoaded.strategy, 'ollama_ps_already_loaded');
  assert.equal(resLoaded.context_length, 16384);
  assert.equal(callsLoaded.length, 1);

  // 8b. Ollama frío + /api/generate da 524 -> sobrevive haciendo polling a /api/ps sin fallar 524
  let psCount = 0;
  let generateBody = null;
  const adapterPoll = new GenericOpenAICompatAdapter({
    baseUrl: 'https://demo.trycloudflare.com/v1',
    fetchFn: async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/api/ps')) {
        psCount += 1;
        const models = psCount >= 3 ? [{ name: 'qwen3:14b', context_length: 16384 }] : [];
        return new Response(JSON.stringify({ models }), { status: 200 });
      }
      if (u.endsWith('/api/generate')) {
        generateBody = JSON.parse(init.body || '{}');
        return new Response('<html><title>524: A timeout occurred</title></html>', { status: 524 });
      }
      throw new Error(`URL inesperada: ${u}`);
    },
  });
  const resPoll = await adapterPoll.warmUp({ model: 'qwen3:14b', pollIntervalMs: 10, timeoutMs: 5000 });
  assert.equal(resPoll.ok, true);
  assert.equal(resPoll.strategy, 'ollama_ps_poll_after_preload');
  assert.equal(resPoll.preload_timed_out, true);
  assert.equal(resPoll.context_length, 16384);
  assert.equal(generateBody.prompt, '');
  assert.equal(generateBody.keep_alive, LOCAL_PROVIDER_KEEP_ALIVE);

  // 8c. Backend no-Ollama (/api/ps 404) -> fallback /chat/completions con stream=true (nunca stream=false) y sin reasoning_effort
  let compatBody = null;
  const adapterCompat = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async (url, init = {}) => {
      if (String(url).endsWith('/api/ps')) return new Response('not found', { status: 404 });
      compatBody = JSON.parse(init.body || '{}');
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    },
  });
  const resCompat = await adapterCompat.warmUp({ model: 'qwen3:14b' });
  assert.equal(resCompat.ok, true);
  assert.equal(resCompat.strategy, 'compat_stream_ping');
  assert.equal(compatBody.stream, true, 'warm-up jamás debe mandar stream:false');
  assert.equal(compatBody.max_tokens, 1);
  assert.equal(compatBody.reasoning_effort, undefined, 'no inyectar reasoning_effort');

  // 8d. Error de red no lanza
  const failing = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async () => { throw new Error('túnel caído'); },
  });
  const resFail = await failing.warmUp({ model: 'qwen3:14b' });
  assert.equal(resFail.ok, false);
});

await test('HI-9: snippet Colab/Kaggle exige OLLAMA_CONTEXT_LENGTH=16384, keep_alive 30m y precarga antes del túnel; payload local manda keep_alive y nunca inyecta reasoning_effort en 524', async () => {
  for (const snippet of [COLAB_T4_SNIPPET, KAGGLE_2XT4_SNIPPET]) {
    assert.ok(snippet.includes(`OLLAMA_CONTEXT_LENGTH=${LOCAL_PROVIDER_REQUIRED_NUM_CTX}`));
    assert.ok(snippet.includes(`OLLAMA_KEEP_ALIVE=${LOCAL_PROVIDER_KEEP_ALIVE}`));
    assert.ok(snippet.includes('OLLAMA_FLASH_ATTENTION=1'));
    assert.ok(snippet.includes('OLLAMA_KV_CACHE_TYPE=q8_0'));
    assert.ok(snippet.includes('/api/generate'), 'precarga local en Colab');
    assert.ok(snippet.indexOf('/api/generate') < snippet.indexOf('cloudflared tunnel'), 'precarga debe ocurrir ANTES de cloudflared tunnel');
  }

  const payloads = [];
  let attempt = 0;
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'https://demo.trycloudflare.com/v1',
    retryDelayMs: 5,
    fetchFn: async (_url, init = {}) => {
      payloads.push(JSON.parse(init.body || '{}'));
      attempt += 1;
      if (attempt === 1) return new Response('524', { status: 524 });
      return jsonResponse({ content: 'Respuesta verificada sin tocar reasoning_effort.' });
    },
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-9',
    model: 'qwen3:14b',
    prompt: 'Respondé breve.',
    localProfile: true,
    stream: false,
    timeoutMs: 10000,
  });
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0].keep_alive, '30m');
  assert.equal(payloads[1].keep_alive, '30m');
  assert.equal(payloads[0].reasoning_effort, undefined);
  assert.equal(payloads[1].reasoning_effort, undefined, 'retry 524 NO debe inyectar reasoning_effort=low/none');
  assert.equal(raw.keep_alive, '30m');
});

await test('HI-10: compactMessagesWindow preserva 100% el prefijo histórico (KV cache) y ante desborde recorta cola sin mutar prefijo', async () => {
  // Simulación multi-turno (10 turnos) con tools > 800c: prefijo debe permanecer byte-a-byte idéntico
  const history = [
    { role: 'system', content: 'S'.repeat(1700) },
    { role: 'user', content: 'U'.repeat(3000) },
  ];
  let prevSerialized = null;
  let prefixMutations = 0;
  for (let turn = 1; turn <= 10; turn++) {
    const out = compactMessagesWindow(history);
    const curPrefix = JSON.stringify(out.slice(0, prevSerialized ? history.length - 2 : out.length));
    if (prevSerialized !== null && curPrefix !== prevSerialized) {
      prefixMutations += 1;
    }
    prevSerialized = JSON.stringify(out);
    history.push({
      role: 'assistant',
      content: '',
      tool_calls: [{ id: `c_${turn}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"src/f${turn}.js"}` } }],
    });
    history.push({
      role: 'tool',
      tool_call_id: `c_${turn}`,
      content: formatBoundedToolContent({ ok: true, content: `L_${turn}_` + 'x'.repeat(1800) }),
    });
  }
  assert.equal(prefixMutations, 0, 'cero mutaciones de prefijo histórico en 10 turnos dentro de 16k ctx');

  // Desborde por cola nueva gigante: recorta SOLO último mensaje tool, preservando prefijo [0..N-2] intacto
  const baseMsgs = [
    { role: 'system', content: 'S'.repeat(1000) },
    { role: 'user', content: 'U'.repeat(1000) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: 'A'.repeat(1500) },
    { role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c2', content: 'B'.repeat(4000) },
  ];
  const compactedTail = compactMessagesWindow(baseMsgs, { maxContextChars: 5000 });
  assert.deepEqual(compactedTail.slice(0, 5), baseMsgs.slice(0, 5), 'prefijo [0..4] queda intacto para KV hit');
  assert.ok(compactedTail[5].content.includes('[cola_compactada_kv]'));

  // Integración con adapter: en ejecución de 5 tool calls (>6 mensajes con tool >800c), el mensaje tool #1 NO se reescribe
  const dir = tmpWorkspace({ 'big.js': '// ' + 'z'.repeat(1400) + '\nexport const x = 1;\n' });
  const captured = [];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch([
      toolCall('read_file', { path: 'big.js' }, 'c1'),
      toolCall('list_dir', { path: '.' }, 'c2'),
      toolCall('list_dir', { path: '.' }, 'c3'),
      toolCall('list_dir', { path: '.' }, 'c4'),
      { content: 'Leí big.js y verifiqué el contenido completo del archivo.' },
    ], captured),
  });
  await collect(adapter, {
    taskId: 'hi-10',
    model: 'qwen3:14b',
    prompt: 'Leé `big.js` y reportá.',
    cwd: dir,
    stream: false,
    taskCategory: 'research',
    timeoutMs: 30000,
  });
  assert.equal(captured.length, 5);
  assert.deepEqual(captured[4].messages.slice(0, 4), captured[1].messages.slice(0, 4), 'tool #1 de >1400c no debe mutar al crecer el historial');
});

await test('HI-11: checkpoint 70% no choca con verificación retry — prioriza cierre verificable sin quemar reloj', async () => {
  const dir = tmpWorkspace({
    'src/value.js': 'export const value = 1;\n',
    'check.mjs': 'console.error("fail"); process.exit(1);\n',
  });
  const captured = [];
  const thoughts = [];
  const steps = [
    async () => {
      await new Promise((r) => setTimeout(r, 1450));
      return jsonResponse(toolCall('read_file', { path: 'src/value.js' }));
    },
    { content: 'Entrega parcial verificable: leí src/value.js (value=1), presupuesto al 73%, cierro sin abrir frentes.' },
    // Si disparara retry entraría acá y fallaría la aserción de captured.length === 2
    { content: 'NO DEBERIA EJECUTARSE' },
  ];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch(steps, captured),
  });
  const { events, raw } = await collect(adapter, {
    taskId: 'hi-11',
    model: 'qwen3:14b',
    prompt: 'Corregí `src/value.js` para que value sea 2.',
    cwd: dir,
    stream: false,
    taskCategory: 'code',
    verifyCommand: 'node check.mjs',
    maxVerificationRetries: 2,
    timeoutMs: 2000,
    onStreamEvent: (ev) => { if (ev.type === 'thought') thoughts.push(ev.thinking); },
  });
  assert.equal(captured.length, 2, 'NO debe lanzar turno 3 de retry tras checkpoint 70%');
  assert.equal(raw.budget_checkpoint_signaled, true);
  assert.equal(raw.verification_retries, 0);
  assert.equal(raw.verification_retry_skipped_reason, 'budget_checkpoint_70');
  assert.equal(raw.harness_verification.ran, true);
  assert.equal(raw.harness_verification.ok, false);
  const text = events.filter((e) => e.type === 'text').map((e) => e.text).join('\n');
  assert.ok(text.includes('Entrega parcial verificable'), 'preserva respuesta parcial del modelo');
  assert.ok(text.includes('cierre prioritario: budget_checkpoint_70'), 'marca cierre prioritario honesto');
  assert.ok(thoughts.some((t) => t.includes('CIERRE PRIORITARIO')));
});

await test('HI-12: edit_file tolera diferencias de espacios/indentación con match único y rechaza ambiguo fail-closed', async () => {
  const dir = tmpWorkspace({
    'src/tasks.js': 'export function transitionTask(task, nextStatus) {\n  if (!task) {\n    throw new Error("INVALID_TASK");\n  }\n  return { ...task, status: nextStatus };\n}\n',
    'src/dup.js': 'function a() {\n  return 1;\n}\nfunction b() {\n  return 1;\n}\n',
  });
  // Indentación distinta (4 espacios en vez de 2) pero match único en el archivo -> aplica limpio
  const okRes = executeLocalTool('edit_file', {
    path: 'src/tasks.js',
    old_text: '    if (!task) {  \n      throw new Error("INVALID_TASK");\n    }',
    new_text: '  if (!task || !task.status) {\n    throw new Error("INVALID_TASK");\n  }',
  }, { cwd: dir });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.matched_by, 'line_normalized');
  assert.ok(fs.readFileSync(path.join(dir, 'src/tasks.js'), 'utf8').includes('!task.status'));

  // Bloque repetido 2 veces -> fail-closed (no edita a ciegas)
  const ambRes = executeLocalTool('edit_file', {
    path: 'src/dup.js',
    old_text: '    return 1;',
    new_text: '  return 2;',
  }, { cwd: dir });
  assert.equal(ambRes.ok, false);
  assert.ok(ambRes.error.includes('múltiples veces'));
});

await test('HI-13: cierre forzado sin tools si el modelo ignora checkpoint 70% y vuelve a llamar tools', async () => {
  const dir = tmpWorkspace({ 'a.txt': 'hola\n' });
  const captured = [];
  const steps = [
    async () => {
      await new Promise((r) => setTimeout(r, 1450));
      return jsonResponse(toolCall('read_file', { path: 'a.txt' }, 'c1'));
    },
    // Turno 2 (ya pasó 70%): modelo ignora checkpoint e intenta llamar otra tool
    toolCall('list_dir', { path: '.' }, 'c2'),
    // Turno 3: harness deshabilita tools -> modelo entrega cierre textual verificable
    { content: 'Cierre forzado cumplido: leí a.txt (hola) y detengo frentes nuevos.' },
  ];
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch(steps, captured),
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-13',
    model: 'qwen3:14b',
    prompt: 'Leé `a.txt` y resumí.',
    cwd: dir,
    stream: false,
    taskCategory: 'research',
    timeoutMs: 2000,
  });
  assert.equal(captured.length, 3);
  assert.ok(Array.isArray(captured[1].tools), 'turno de checkpoint 70% aún ofrece tools');
  assert.equal(captured[2].tools, undefined, 'turno final post-checkpoint deshabilita tools');
  assert.ok(JSON.stringify(captured[2].messages).includes('CIERRE FORZADO POR RELOJ'));
  assert.equal(raw.forced_closure_no_tools, true);
});

await test('HI-14: compuertas C5 (prefijo KV inmutable) y C6 (checkpoint sin colisión) fallan ante violación y pasan conformes', async () => {
  // C5 fail: mutación retroactiva dispara KV_PREFIX_MUTATED
  const prev = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'orden' },
    { role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(1200) },
  ];
  const badNext = [
    prev[0],
    prev[1],
    { role: 'tool', tool_call_id: 'c1', content: 'X'.repeat(100) + '...[mutado]' },
    { role: 'assistant', content: 'ok' },
  ];
  assert.throws(
    () => assertImmutableMessagePrefix(prev, badNext),
    (err) => err.code === ERROR_CODES.KV_PREFIX_MUTATED && err.detail.mutated_index === 2
  );
  // C5 pass: prefijo idéntico
  const goodNext = [...prev, { role: 'assistant', content: 'ok' }];
  assert.equal(assertImmutableMessagePrefix(prev, goodNext).ok, true);

  // C6 fail: retry después de checkpoint 70% dispara CHECKPOINT_VERIFICATION_COLLISION
  assert.throws(
    () => assertNoCheckpointVerificationCollision({
      checkpointSignaled: true,
      verificationRetriesAfterCheckpoint: 1,
      verificationRetrySkippedReason: null,
      verificationOk: false,
    }),
    (err) => err.code === ERROR_CODES.CHECKPOINT_VERIFICATION_COLLISION
  );
  // C6 pass: decisión determinista antes/después de 70% y sin colisión
  assert.equal(shouldSkipVerificationRetry({ checkpointSignaled: false, elapsedMs: 10000, totalTimeoutMs: 100000 }).skip, false);
  assert.equal(shouldSkipVerificationRetry({ checkpointSignaled: true, elapsedMs: 75000, totalTimeoutMs: 100000 }).reason, 'budget_checkpoint_70');
  assert.equal(
    assertNoCheckpointVerificationCollision({
      checkpointSignaled: true,
      verificationRetriesAfterCheckpoint: 0,
      verificationRetrySkippedReason: 'budget_checkpoint_70',
      verificationOk: false,
    }).ok,
    true
  );
});

await test('HI-15 (C10): presupuesto multi-eje (tokens 100k + turnos) dispara checkpoint por tokens y fuerza cierre sin tools en último turno', async () => {
  const prog = computeBudgetProgress({
    elapsedMs: 10_000,
    totalTimeoutMs: 1_800_000,
    tokensUsed: 75_000,
    maxTotalTokens: 100_000,
    turn: 3,
    maxTurns: 16,
  });
  assert.equal(prog.dominantAxis, 'tokens');
  assert.equal(prog.tokenFraction, 0.75);
  assert.equal(shouldSkipVerificationRetry({ elapsedMs: 10_000, totalTimeoutMs: 1_800_000, tokensUsed: 75_000, maxTotalTokens: 100_000, turn: 3, maxTurns: 16 }).reason, 'budget_tokens_70');

  const dir = tmpWorkspace({ 'a.txt': 'dato\n' });
  const captured = [];
  let idx = 0;
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async (_u, init = {}) => {
      captured.push(JSON.parse(init.body || '{}'));
      idx += 1;
      if (idx === 1) {
        return new Response(JSON.stringify({
          model: 'qwen3:14b',
          choices: [{ message: toolCall('read_file', { path: 'a.txt' }, 'c1'), finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 68000, completion_tokens: 4000 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return jsonResponse({ content: 'Cierre parcial por presupuesto de tokens: leí a.txt (dato).' });
    },
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-15-tok',
    model: 'qwen3:14b',
    prompt: 'Leé `a.txt` y reportá.',
    cwd: dir,
    stream: false,
    taskCategory: 'research',
    timeoutMs: 1_800_000,
    maxTotalTokens: 100_000,
    maxTurns: 16,
  });
  assert.equal(raw.budget_checkpoint_signaled, true);
  assert.equal(raw.budget_checkpoint_axis, 'tokens');
  assert.equal(raw.max_turns, 16);
  assert.equal(raw.max_total_tokens, 100_000);

  const capLast = [];
  const adapterLast = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch([
      toolCall('list_dir', { path: '.' }, 'c1'),
      toolCall('read_file', { path: 'a.txt' }, 'c2'),
      toolCall('list_dir', { path: '.' }, 'c3'),
      { content: 'Cierre en último turno 4/4: leí a.txt con dato.' },
    ], capLast),
  });
  const resLast = await collect(adapterLast, {
    taskId: 'hi-15-last',
    model: 'qwen3:14b',
    prompt: 'Leé `a.txt`.',
    cwd: dir,
    stream: false,
    taskCategory: 'research',
    timeoutMs: 1_800_000,
    maxTurns: 4,
  });
  assert.equal(capLast.length, 4);
  assert.equal(capLast[3].tools, undefined, 'último turno debe deshabilitar tools para evitar EMPTY_RESPONSE');
  assert.equal(resLast.raw.forced_closure_no_tools, true);
  assert.ok(resLast.raw.response.includes('Cierre en último turno'));
});

await test('HI-16 (C11): edit_file/write_file revierte atómicamente SyntaxError en JS y advierte exports borrados', async () => {
  const originalAudit = [
    'export function createAuditLog() { return []; }',
    'export function appendAuditEvent(log, entry) {',
    '  log.push(entry);',
    '  return entry;',
    '}',
    '',
  ].join('\n');
  const originalMig = [
    'export function isValidPriority(v) { return Number.isInteger(v) && v >= 1 && v <= 5; }',
    'export function validatePriorityMigration(sql) { return { ok: false }; }',
    '',
  ].join('\n');
  const dir = tmpWorkspace({ 'src/audit.js': originalAudit, 'src/migrations.js': originalMig });

  const badEdit = executeLocalTool('edit_file', {
    path: 'src/audit.js',
    old_text: 'export function appendAuditEvent(log, entry) {',
    new_text: 'export function appendAuditEvent(log, entry) { log.push(entry); return entry; }\nexport function recordDenial() { return 1; }',
  }, { cwd: dir });
  assert.equal(badEdit.ok, false);
  assert.equal(badEdit.code, ERROR_CODES.SYNTAX_ERROR_ROLLED_BACK);
  assert.equal(badEdit.rolled_back, true);
  assert.ok(badEdit.syntax_error.includes('Illegal return statement') || badEdit.syntax_error.includes('SyntaxError'));
  assert.equal(fs.readFileSync(path.join(dir, 'src/audit.js'), 'utf8'), originalAudit, 'rollback atómico debe dejar archivo original intacto');
  assert.equal(checkJsSyntax(path.join(dir, 'src/audit.js')).ok, true);

  const dropExport = executeLocalTool('edit_file', {
    path: 'src/migrations.js',
    old_text: 'export function isValidPriority(v) { return Number.isInteger(v) && v >= 1 && v <= 5; }\nexport function validatePriorityMigration(sql) { return { ok: false }; }',
    new_text: 'export function validatePriorityMigration(sql) { return { ok: Boolean(sql) }; }',
  }, { cwd: dir });
  assert.equal(dropExport.ok, true);
  assert.equal(dropExport.syntax_checked, true);
  assert.deepEqual(dropExport.removed_exports, ['isValidPriority']);
  assert.ok(dropExport.warning.includes('isValidPriority'));
  assert.deepEqual(extractJsExports(originalMig), ['isValidPriority', 'validatePriorityMigration']);

  const goodEdit = executeLocalTool('edit_file', {
    path: 'src/audit.js',
    old_text: '  return entry;\n}',
    new_text: '  return entry;\n}\nexport function recordDenial(log, x) { return appendAuditEvent(log, x); }',
  }, { cwd: dir });
  assert.equal(goodEdit.ok, true);
  assert.equal(goodEdit.syntax_checked, true);
  assert.equal(goodEdit.removed_exports, undefined);
});

await test('HI-17 (C12): C8 fail-closed jamás reporta verification_ok=true sobre texto vacío o sin verificación ejecutada', async () => {
  assert.throws(
    () => assertPreClosureVerificationNotBypassed({ enableTools: true, finalText: '', verificationOk: true }),
    (err) => err.code === ERROR_CODES.VERIFICATION_BYPASSED
  );
  assert.throws(
    () => assertPreClosureVerificationNotBypassed({ enableTools: true, finalText: 'Listo', verificationOk: true, verifyCommand: 'node test.mjs', harnessVerification: null }),
    (err) => err.code === ERROR_CODES.VERIFICATION_BYPASSED
  );
  assert.equal(
    assertPreClosureVerificationNotBypassed({
      enableTools: true,
      finalText: 'Corregido y verificado.',
      verificationOk: true,
      verifyCommand: 'node test.mjs',
      harnessVerification: { ran: true, ok: true },
    }).ok,
    true
  );

  const dir = tmpWorkspace({ 'a.js': 'export const x = 1;\n', 'check.mjs': 'process.exit(1);\n' });
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: scriptedFetch([
      toolCall('list_dir', { path: '.' }, 'c1'),
      toolCall('list_dir', { path: '.' }, 'c2'),
      toolCall('list_dir', { path: '.' }, 'c3'),
      { content: '' },
    ]),
  });
  const { raw } = await collect(adapter, {
    taskId: 'hi-17',
    model: 'qwen3:14b',
    prompt: 'Corregí `a.js`.',
    cwd: dir,
    stream: false,
    taskCategory: 'code',
    verifyCommand: 'node check.mjs',
    maxTurns: 4,
    timeoutMs: 30000,
  });
  assert.equal(raw.verification_ok, false, 'jamás verification_ok=true ante salida vacía / test en rojo');
  assert.equal(raw.harness_verification?.ran, true);
  assert.equal(raw.harness_verification?.ok, false);
});

console.log(`\nHarness improvements suite: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.error(`\n[FAIL] ${f.name}\n${f.error}`);
  process.exit(1);
}
