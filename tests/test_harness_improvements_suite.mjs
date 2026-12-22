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
  LOCAL_PROVIDER_TIMEOUT_PROFILE,
  resolveCompatTimeouts,
} from '../src/adapters/openai-compat.mjs';
import {
  runHarnessVerification,
  selectWorkspaceTools,
} from '../src/adapters/local-tools.mjs';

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

await test('HI-8: warmUp pega 1 token y reporta evidencia sin lanzar', async () => {
  let body = null;
  const adapter = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async (_url, init = {}) => {
      body = JSON.parse(init.body);
      return new Response('{}', { status: 200 });
    },
  });
  const res = await adapter.warmUp({ model: 'qwen3:14b' });
  assert.equal(res.ok, true);
  assert.equal(body.max_tokens, 1);
  assert.equal(body.model, 'qwen3:14b');
  const failing = new GenericOpenAICompatAdapter({
    baseUrl: 'http://127.0.0.1:11434/v1',
    fetchFn: async () => { throw new Error('túnel caído'); },
  });
  const res2 = await failing.warmUp({ model: 'qwen3:14b' });
  assert.equal(res2.ok, false);
});

console.log(`\nHarness improvements suite: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.error(`\n[FAIL] ${f.name}\n${f.error}`);
  process.exit(1);
}
