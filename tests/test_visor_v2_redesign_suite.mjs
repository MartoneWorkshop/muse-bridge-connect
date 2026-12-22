#!/usr/bin/env node
/**
 * tests/test_visor_v2_redesign_suite.mjs — Compuerta TDD del Visor Harness v2
 * (diff-utils, reports-store, fases de proceso + file.changed SSE, launcher 24/30m,
 * API /api/reports*, módulos frontend seguros y contrato HTML/CSS Enfoque A).
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import * as openaiCompatMod from '../src/adapters/openai-compat.mjs';
const { GenericOpenAICompatAdapter } = openaiCompatMod;
import {
  HARNESS_LIMITS,
  LiveVisorHub,
  PROCESS_PHASES,
} from '../src/visor/live-hub.mjs';
import { startVisorServer } from '../src/visor/server.mjs';
import {
  parseInlineTokens,
  parseMarkdownAst,
} from '../src/visor/public/markdown-safe.js';
import {
  parseUnifiedDiffLines,
} from '../src/visor/public/code-viewer.js';
import {
  MAX_LIVE_FILE_CONTENT_CHARS,
  MAX_LIVE_FILE_DIFF_CHARS,
  buildFileChangeRecord,
  buildUnifiedDiff,
  isBinaryBuffer,
} from '../src/visor/diff-utils.mjs';
import {
  deleteReport,
  getReportDetail,
  getReportRawMarkdown,
  getReportTaskTranscript,
  isProtectedReport,
  isValidRunId,
  listReports,
} from '../src/visor/reports-store.mjs';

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

await test('V2-1: diff-utils — diff unificado, detección binaria, truncado 64KB/32KB y redacción R-02', () => {
  assert.equal(MAX_LIVE_FILE_CONTENT_CHARS, 65536);
  assert.equal(MAX_LIVE_FILE_DIFF_CHARS, 32768);

  const rec = buildFileChangeRecord({
    relPath: 'src/pricing.js',
    prevBuffer: Buffer.from('const a = 1;\nconst b = 2;\n', 'utf8'),
    nextBuffer: Buffer.from('const a = 1;\nconst b = 3;\nconst c = 4;\n', 'utf8'),
    action: 'edited',
    source: 'local_tool',
  });
  assert.equal(rec.rel_path, 'src/pricing.js');
  assert.equal(rec.action, 'edited');
  assert.equal(rec.binary, false);
  assert.equal(rec.lines_added, 2);
  assert.equal(rec.lines_removed, 1);
  assert.ok(rec.diff.includes('-const b = 2;'));
  assert.ok(rec.diff.includes('+const b = 3;'));
  assert.ok(rec.diff.includes('+const c = 4;'));
  assert.equal(rec.truncated, false);
  assert.ok(typeof rec.sha256 === 'string' && rec.sha256.length === 64);

  // Archivo binario (NUL byte + extensión)
  assert.equal(isBinaryBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]), 'assets/logo.png'), true);
  const binRec = buildFileChangeRecord({
    relPath: 'assets/logo.png',
    prevBuffer: null,
    nextBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
    action: 'created',
    source: 'workdir_watcher',
  });
  assert.equal(binRec.binary, true);
  assert.equal(binRec.content, null);
  assert.equal(binRec.diff, null);
  assert.equal(binRec.bytes, 6);

  // Archivo borrado
  const delRec = buildFileChangeRecord({
    relPath: 'src/old.js',
    prevBuffer: Buffer.from('export const x = 1;\n', 'utf8'),
    nextBuffer: null,
    action: 'deleted',
    source: 'workdir_watcher',
  });
  assert.equal(delRec.action, 'deleted');
  assert.equal(delRec.sha256, 'deleted');
  assert.equal(delRec.lines_removed, 1);
  assert.ok(delRec.diff.includes('-export const x = 1;'));

  // Redacción R-02 + truncado > 64KB
  const r02Text = 'BLOQUE DE PLATAFORMA EP-1 secreto standing_instructions Bearer tok_super_secret\n';
  const r02Rec = buildFileChangeRecord({
    relPath: 'leak.txt',
    prevBuffer: null,
    nextBuffer: Buffer.from(r02Text, 'utf8'),
    action: 'created',
    source: 'local_tool',
  });
  assert.ok(!r02Rec.content.includes('BLOQUE DE PLATAFORMA EP-1'));
  assert.ok(!r02Rec.content.includes('standing_instructions'));
  assert.ok(!r02Rec.content.includes('tok_super_secret'));
  assert.ok(!r02Rec.diff.includes('BLOQUE DE PLATAFORMA EP-1'));

  const big = `${'x'.repeat(70000)}\nBLOQUE DE PLATAFORMA EP-1`;
  const bigRec = buildFileChangeRecord({
    relPath: 'big.txt',
    prevBuffer: null,
    nextBuffer: Buffer.from(big, 'utf8'),
    action: 'created',
    source: 'local_tool',
  });
  assert.equal(bigRec.truncated, true);
  assert.ok(bigRec.content.length <= MAX_LIVE_FILE_CONTENT_CHARS + 64);
  assert.ok(bigRec.diff.length <= MAX_LIVE_FILE_DIFF_CHARS + 64);
  assert.ok(!bigRec.content.includes('BLOQUE DE PLATAFORMA EP-1'));

  // Fallback limpio para archivos > 1500 líneas
  const prevLarge = Array.from({ length: 1600 }, (_, i) => `line ${i}`).join('\n');
  const nextLarge = Array.from({ length: 1600 }, (_, i) => (i === 5 ? 'MODIFIED 5' : `line ${i}`)).join('\n');
  const largeDiff = buildUnifiedDiff(prevLarge, nextLarge, 'huge.js');
  assert.ok(largeDiff.diff.includes('MODIFIED 5'));
  assert.ok(largeDiff.diff.length <= MAX_LIVE_FILE_DIFF_CHARS + 64);
});

await test('V2-2: GenericOpenAICompatAdapter emite file_changed con diff y contenido en edit_file y write_file', async () => {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-v2-compat-'));
  try {
    fs.mkdirSync(path.join(workdir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workdir, 'src/math.mjs'), 'export const add = (a, b) => a - b;\n', 'utf8');
    let turn = 0;
    const adapter = new GenericOpenAICompatAdapter({
      baseUrl: 'https://mock-v2.trycloudflare.com/v1',
      fetchFn: async () => {
        turn += 1;
        if (turn === 1) {
          return new Response(JSON.stringify({
            model: 'qwen3:14b',
            choices: [{
              message: {
                content: '',
                tool_calls: [{
                  id: 'tc_read',
                  type: 'function',
                  function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/math.mjs' }) },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 40, completion_tokens: 10 },
          }), { status: 200 });
        }
        if (turn === 2) {
          return new Response(JSON.stringify({
            model: 'qwen3:14b',
            choices: [{
              message: {
                content: '',
                tool_calls: [
                  {
                    id: 'tc_edit',
                    type: 'function',
                    function: {
                      name: 'edit_file',
                      arguments: JSON.stringify({
                        path: 'src/math.mjs',
                        old_text: 'export const add = (a, b) => a - b;',
                        new_text: 'export const add = (a, b) => a + b;',
                      }),
                    },
                  },
                  {
                    id: 'tc_write',
                    type: 'function',
                    function: {
                      name: 'write_file',
                      arguments: JSON.stringify({
                        path: 'src/new.mjs',
                        content: 'export const mul = (a, b) => a * b;\n',
                      }),
                    },
                  },
                ],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 60, completion_tokens: 20 },
          }), { status: 200 });
        }
        if (turn === 3) {
          return new Response(JSON.stringify({
            model: 'qwen3:14b',
            choices: [{
              message: {
                content: '',
                tool_calls: [{
                  id: 'tc_run',
                  type: 'function',
                  function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "process.exit(0)"' }) },
                }],
              },
              finish_reason: 'tool_calls',
            }],
            usage: { prompt_tokens: 70, completion_tokens: 10 },
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          model: 'qwen3:14b',
          choices: [{ message: { content: 'Corregí `src/math.mjs` y creé `src/new.mjs` con exit_code=0.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 80, completion_tokens: 15 },
        }), { status: 200 });
      },
    });

    const streamEvents = [];
    for await (const _ev of adapter.execute({
      model: 'qwen3:14b',
      cwd: workdir,
      prompt: 'Corregí `src/math.mjs` y creá `src/new.mjs`.',
      onStreamEvent: (s) => streamEvents.push(s),
    })) {
      // consume
    }

    const fileEvents = streamEvents.filter((e) => e.type === 'file_changed');
    assert.equal(fileEvents.length, 2, 'debe emitir file_changed para edit_file y write_file');
    const editEv = fileEvents.find((e) => e.rel_path === 'src/math.mjs');
    assert.ok(editEv);
    assert.equal(editEv.action, 'edited');
    assert.equal(editEv.source, 'local_tool');
    assert.ok(editEv.diff.includes('+export const add = (a, b) => a + b;'));
    assert.ok(editEv.diff.includes('-export const add = (a, b) => a - b;'));

    const writeEv = fileEvents.find((e) => e.rel_path === 'src/new.mjs');
    assert.ok(writeEv);
    assert.equal(writeEv.action, 'created');
    assert.equal(writeEv.content, 'export const mul = (a, b) => a * b;\n');
  } finally {
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

function createMockReportsFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-v2-reports-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-v2-outside-'));
  fs.writeFileSync(path.join(outside, 'keep.txt'), 'NO BORRAR', 'utf8');

  const writeRun = (runId, { createdAt, model = 'qwen3:14b', passed = 1, total = 1, runStatus = 'completed', withFileChanges = false, r02Leak = false } = {}) => {
    const dir = path.join(root, runId);
    fs.mkdirSync(path.join(dir, 'transcripts'), { recursive: true });
    const summary = {
      run_id: runId,
      harness_version: 'harness-v2',
      model_key: model,
      mode: 'v2_gateway',
      db_target: 'bridge_staging',
      created_at: createdAt,
      run_status: runStatus,
      planned_tasks: 24,
      total_tasks: total,
      total_trials: total,
      passed_trials: passed,
      outcome_pass_rate: total ? passed / total : 0,
      efficiency_totals: { total_tokens: 12000, total_duration_ms: 45000, avg_duration_ms: 45000, total_tool_calls: 4, total_inference_calls: 3, total_cost_usd: null },
      by_category: { code: { tasks: total, trials: total, passed_trials: passed, outcome_pass_rate: total ? passed / total : 0 } },
      tasks: [{ task_id: 'eval-code-01', category: 'code', complexity: 'simple', trials: 1, passed, pass_at_1: passed, pass_pow_k: passed, total_duration_ms: 45000, max_duration_ms: 45000, exceeded_task_timeout: false }],
    };
    const evalRun = {
      ...summary,
      results: [{
        task_id: 'eval-code-01',
        title: 'Pricing fix',
        category: 'code',
        complexity: 'simple',
        trials: [{
          task_id: 'eval-code-01',
          trial: 1,
          pass: passed > 0,
          model_key: model,
          error: passed > 0 ? null : 'FAIL_CHECK',
          deterministic: { pass: passed > 0, checks: [{ id: 'unit_tests_pass', pass: passed > 0, detail: 'ok' }] },
          efficiency_metrics: { invocation_duration_v1: 45000, tool_call_count_v1: 4, inference_call_count_v1: 3, token_usage_v1: { in: 10000, out: 2000, total: 12000 } },
        }],
      }],
    };
    const md = `# Evaluation Harness Report — \`${runId}\`\n\n- **Model:** \`${model}\`\n${r02Leak ? 'BLOQUE DE PLATAFORMA EP-1 leak\n' : ''}`;
    fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'eval_run.json'), JSON.stringify(evalRun, null, 2), 'utf8');
    fs.writeFileSync(path.join(dir, 'REPORT.md'), md, 'utf8');
    const transcript = {
      task_id: 'eval-code-01',
      mode: 'v2_gateway',
      trial: 1,
      pass: passed > 0,
      model_key: model,
      task_prompt: 'Corregí `src/pricing.js`.',
      response_text: r02Leak ? 'Listo standing_instructions' : 'Corregido y verificado.',
      deterministic: { pass: passed > 0, checks: [{ id: 'unit_tests_pass', pass: passed > 0, detail: 'exit=0' }] },
      ...(withFileChanges ? {
        file_changes: [{
          rel_path: 'src/pricing.js',
          action: 'edited',
          binary: false,
          bytes: 42,
          lines_added: 2,
          lines_removed: 1,
          truncated: false,
          diff: '--- a/src/pricing.js\n+++ b/src/pricing.js\n@@ -1,1 +1,2 @@\n-old\n+new\n+line2',
          content: 'new\nline2\n',
        }],
      } : {}),
    };
    fs.writeFileSync(path.join(dir, 'transcripts', 'eval-code-01-v2_gateway-t1.json'), JSON.stringify(transcript, null, 2), 'utf8');
  };

  writeRun('baseline-v0', { createdAt: '2026-12-10T10:00:00.000Z', model: 'carbon' });
  writeRun('fase9-cuentas', { createdAt: '2026-12-19T12:00:00.000Z', model: 'calibrated' });
  writeRun('live-100', { createdAt: '2026-12-22T12:00:00.000Z', model: 'qwen3:14b', withFileChanges: true, r02Leak: true });
  writeRun('live-active', { createdAt: '2026-12-22T14:00:00.000Z', model: 'qwen3:32b', runStatus: 'running', passed: 0 });
  fs.symlinkSync(outside, path.join(root, 'bad-symlink'));
  return { root, outside };
}

await test('V2-3: reports-store lista corridas ordenadas, marca protected/is_running, lee detalle, raw y transcript con R-02', () => {
  const { root, outside } = createMockReportsFixture();
  try {
    assert.equal(isValidRunId('live-100'), true);
    assert.equal(isValidRunId('../escape'), false);
    assert.equal(isValidRunId('..'), false);
    assert.equal(isProtectedReport('baseline-v0'), true);
    assert.equal(isProtectedReport('fase9-cuentas'), true);
    assert.equal(isProtectedReport('live-100'), false);

    const active = new Set(['live-active']);
    const list = listReports({ resultsDir: root, activeRunIds: active });
    assert.equal(list.length, 4, 'symlink apuntando afuera no debe listarse como informe válido');
    assert.equal(list[0].run_id, 'live-active');
    assert.equal(list[1].run_id, 'live-100');
    assert.equal(list.find((r) => r.run_id === 'baseline-v0').protected, true);
    assert.equal(list.find((r) => r.run_id === 'fase9-cuentas').protected, true);
    assert.equal(list.find((r) => r.run_id === 'live-100').protected, false);
    assert.equal(list.find((r) => r.run_id === 'live-active').is_running, true);

    const detail = getReportDetail('live-100', { resultsDir: root, activeRunIds: active });
    assert.equal(detail.ok, true);
    assert.ok(!detail.report.report_md.includes('BLOQUE DE PLATAFORMA EP-1'));
    assert.equal(detail.report.tasks.length, 1);
    assert.equal(detail.report.files_summary.length, 1);
    assert.equal(detail.report.files_summary[0].rel_path, 'src/pricing.js');

    const tr = getReportTaskTranscript('live-100', 'eval-code-01', { resultsDir: root });
    assert.equal(tr.ok, true);
    assert.ok(!tr.transcript.response_text.includes('standing_instructions'));
    assert.equal(tr.transcript.file_changes.length, 1);

    const raw = getReportRawMarkdown('live-100', { resultsDir: root });
    assert.equal(raw.ok, true);
    assert.equal(raw.filename, 'live-100-REPORT.md');
    assert.ok(!raw.markdown.includes('BLOQUE DE PLATAFORMA EP-1'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

await test('V2-4: deleteReport bloquea traversal (400), symlinks (400), protegidas (403) y activas (409), y borra live-100 (200)', () => {
  const { root, outside } = createMockReportsFixture();
  try {
    const active = new Set(['live-active']);
    assert.equal(deleteReport('../escape', { resultsDir: root, activeRunIds: active }).status, 400);
    assert.equal(deleteReport('bad-symlink', { resultsDir: root, activeRunIds: active }).status, 400);
    assert.equal(fs.existsSync(path.join(outside, 'keep.txt')), true, 'symlink target externo jamás debe tocarse');
    assert.equal(deleteReport('baseline-v0', { resultsDir: root, activeRunIds: active }).status, 403);
    assert.equal(deleteReport('fase9-cuentas', { resultsDir: root, activeRunIds: active }).status, 403);
    assert.equal(deleteReport('live-active', { resultsDir: root, activeRunIds: active }).status, 409);

    const delOk = deleteReport('live-100', { resultsDir: root, activeRunIds: active });
    assert.equal(delOk.ok, true);
    assert.equal(delOk.status, 200);
    assert.equal(delOk.deleted, 'live-100');
    assert.equal(fs.existsSync(path.join(root, 'live-100')), false);
    assert.equal(deleteReport('live-100', { resultsDir: root, activeRunIds: active }).status, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

await test('V2-5: LiveVisorHub rastrea 6 fases, steps, file.changed y emite SSE file_changed sin inflar event: delta (<3072B)', () => {
  assert.equal(HARNESS_LIMITS.task_timeout_ms, 1_800_000);
  assert.equal(HARNESS_LIMITS.task_budget_max_tokens, 100_000);
  assert.equal(HARNESS_LIMITS.tasks_in_full_bank, 24);
  assert.deepEqual(PROCESS_PHASES, ['warmup', 'prompt', 'thinking', 'editing', 'verifying', 'closed']);

  const hub = new LiveVisorHub({ localModelsFile: path.join(os.tmpdir(), `v2-5-${Date.now()}.json`) });
  const sseChunks = [];
  const fakeSseRes = { write(chunk) { sseChunks.push(String(chunk)); }, end() {} };
  hub.addSseClient(fakeSseRes);

  hub.ingestEvent({ type: 'run.started', run_id: 'v2-run-5', model: 'qwen3:14b', tasks_total: 24 });
  hub.ingestEvent({ type: 'run.warmup', run_id: 'v2-run-5', warmup: { ok: true, strategy: 'ollama_ps_already_loaded', context_length: 16384, elapsed_ms: 42 } });
  hub.ingestEvent({ type: 'task.arrived', run_id: 'v2-run-5', task_id: 'eval-code-01', category: 'code', complexity: 'simple', model_key: 'qwen3:14b', prompt_total_chars: 2800 });
  hub.ingestEvent({ type: 'llm.thought', run_id: 'v2-run-5', task_id: 'eval-code-01', step_index: 1, thinking: 'Revisando pricing.js...', tokens_in: 500, tokens_out: 40 });
  hub.ingestEvent({
    type: 'file.changed',
    run_id: 'v2-run-5',
    task_id: 'eval-code-01',
    rel_path: 'src/pricing.js',
    action: 'edited',
    binary: false,
    bytes: 4096,
    sha256: 'abc123',
    content: 'export const x = 1;\n'.repeat(200),
    diff: '--- a/src/pricing.js\n+++ b/src/pricing.js\n@@ -1,1 +1,1 @@\n-old\n+new',
    lines_added: 1,
    lines_removed: 1,
    truncated: false,
    source: 'local_tool',
  });
  hub.ingestEvent({
    type: 'component.event',
    run_id: 'v2-run-5',
    task_id: 'eval-code-01',
    piece_id: 'ep1_verifier',
    edge_id: 'e_gov_ep1',
    name: 'run_command(node --test)',
    status: 'ok',
    detail: 'run_command -> node --test (exit=0)',
  });

  // Un llm.thought posterior debe seguir emitiendo event: delta liviano (<3072B) sin el archivo de 4KB
  sseChunks.length = 0;
  hub.ingestEvent({ type: 'llm.thought', run_id: 'v2-run-5', task_id: 'eval-code-01', step_index: 2, text_delta: 'Tests OK.', tokens_in: 600, tokens_out: 60 });
  const deltaFrame = sseChunks.find((c) => c.includes('event: delta'));
  assert.ok(deltaFrame, 'llm.thought debe emitir event: delta');
  assert.ok(Buffer.byteLength(deltaFrame, 'utf8') < 3072, `delta excedió 3072B (${Buffer.byteLength(deltaFrame, 'utf8')}B)`);
  assert.ok(!deltaFrame.includes('export const x = 1;'));

  // Emitir segundo file.changed y verificar SSE dedicado event: file_changed
  sseChunks.length = 0;
  hub.ingestEvent({
    type: 'file.changed',
    run_id: 'v2-run-5',
    task_id: 'eval-code-01',
    rel_path: 'src/pricing.js',
    action: 'edited',
    binary: false,
    bytes: 120,
    sha256: 'def456',
    content: 'export const x = 2;\n',
    diff: '@@ -1,1 +1,1 @@\n-export const x = 1;\n+export const x = 2;',
    lines_added: 1,
    lines_removed: 1,
    truncated: false,
    source: 'local_tool',
  });
  const fileFrame = sseChunks.find((c) => c.includes('event: file_changed'));
  assert.ok(fileFrame, 'file.changed debe emitir frame SSE dedicado event: file_changed');
  assert.ok(fileFrame.includes('src/pricing.js'));

  hub.ingestEvent({
    type: 'task.completed',
    run_id: 'v2-run-5',
    task_id: 'eval-code-01',
    pass: true,
    ep2_verified: true,
    deterministic: { pass: true, checks: [{ id: 'unit_tests_pass', pass: true }] },
    efficiency_metrics: { invocation_duration_v1: 5000, tool_call_count_v1: 3, inference_call_count_v1: 2, token_usage_v1: { in: 600, out: 60 } },
  });

  const snap = hub.getSnapshot();
  const task = snap.tasks[0];
  assert.equal(task.process_phase, 'closed');
  assert.equal(task.phase_states.warmup.status, 'done');
  assert.equal(task.phase_states.prompt.status, 'done');
  assert.equal(task.phase_states.thinking.status, 'done');
  assert.equal(task.phase_states.editing.status, 'done');
  assert.equal(task.phase_states.verifying.status, 'done');
  assert.equal(task.phase_states.closed.status, 'done');
  assert.equal(task.files.length, 1);
  assert.equal(task.files[0].rel_path, 'src/pricing.js');
  assert.equal(task.files[0].revisions, 2);
  assert.ok(task.steps.length >= 2);

  sseChunks.length = 0;
  hub.ingestEvent({ type: 'run.finished', run_id: 'v2-run-5', status: 'completed' });
  assert.ok(sseChunks.some((c) => c.includes('event: reports_updated')), 'run.finished debe notificar reports_updated');
  hub.removeSseClient(fakeSseRes);
});

await test('V2-6: Launcher unificado usa tasks=all por defecto, omite --timeout-ms 300000 y soporta engine unificado', async () => {
  const tmpFile = path.join(os.tmpdir(), `v2-6-${Date.now()}.json`);
  try {
    const hub = new LiveVisorHub({
      localModelsFile: tmpFile,
      fetchFn: async () => new Response(JSON.stringify({ data: [{ id: 'qwen3:14b' }] }), { status: 200 }),
    });
    await hub.activateLocalModel({ target: 'colab_t4', endpointUrl: 'https://mock-colab-v26.trycloudflare.com/v1', modelId: 'qwen3:14b' });

    const spawned = [];
    const fakeSpawn = (_bin, args) => {
      const child = new EventEmitter();
      child.pid = 77777;
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      spawned.push({ args, child });
      return child;
    };

    const launched = hub.launchBancaRun({ visorOrigin: 'http://127.0.0.1:3010', engine: 'colab_t4', spawnFn: fakeSpawn });
    assert.equal(launched.ok, true);
    const args = spawned[0].args;
    const tasksIdx = args.indexOf('--tasks');
    assert.ok(tasksIdx >= 0 && args[tasksIdx + 1] === 'all', 'default debe lanzar tanda completa all (24 tareas)');
    assert.equal(args.includes('--timeout-ms'), false, 'no debe inyectar --timeout-ms 300000 pisando techo de 30m');
    assert.equal(hub.getActiveRunIds().has(launched.run_id), true);

    spawned[0].child.emit('close', 0);
    assert.equal(hub.getActiveRunIds().size, 0);

    // Probar engine agy_chico sin desconectar colab_t4
    const agyLaunched = hub.launchBancaRun({ visorOrigin: 'http://127.0.0.1:3010', engine: 'agy_chico', spawnFn: fakeSpawn });
    const agyArgs = spawned[1].args;
    assert.equal(agyArgs[agyArgs.indexOf('--provider') + 1], 'antigravity');
    assert.equal(agyArgs[agyArgs.indexOf('--model') + 1], 'gemini-4-carbon-low');
    assert.equal(agyArgs[agyArgs.indexOf('--tasks') + 1], 'all');
    spawned[1].child.emit('close', 0);
  } finally {
    try { fs.unlinkSync(tmpFile); } catch {}
  }
});

await test('V2-7: run.aborted registra error visible y stopBancaRun da ventana de gracia antes de SIGKILL', async () => {
  const hub = new LiveVisorHub({ localModelsFile: path.join(os.tmpdir(), `v2-7-${Date.now()}.json`) });
  hub.ingestEvent({ type: 'run.started', run_id: 'v2-abort', model: 'qwen3:14b', tasks_total: 24 });
  hub.ingestEvent({ type: 'run.aborted', run_id: 'v2-abort', reason: 'Context gate: 4096 < 16384' });
  const snap = hub.getSnapshot();
  assert.ok(snap.run.error_message.includes('16384'));
  assert.ok(snap.leaks.some((l) => l.kind === 'run_aborted'));

  // Probar stopBancaRun gracia: envía SIGTERM y NO SIGKILL inmediato
  const signals = [];
  const fakeChild = new EventEmitter();
  fakeChild.pid = null; // fuerza child.kill para test seguro sin tocar process group del test
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = (sig) => { signals.push(sig); };

  hub.resetState();
  hub.launchBancaRun({ visorOrigin: 'http://127.0.0.1:3010', engine: 'agy_calibrated', spawnFn: () => fakeChild });
  const stopRes = hub.stopBancaRun({ graceMs: 60 });
  assert.equal(stopRes.ok, true);
  assert.deepEqual(signals, ['SIGTERM'], 'debe enviar solo SIGTERM inicialmente');
  // Si el proceso cierra limpiamente dentro de la gracia, jamás debe recibir SIGKILL
  fakeChild.emit('close', 0);
  await new Promise((r) => setTimeout(r, 90));
  assert.deepEqual(signals, ['SIGTERM'], 'si cerró tras SIGTERM no debe mandar SIGKILL');
});

await test('V2-8: Servidor HTTP expone /api/reports*, /api/live/config v2 y DELETE emite reports_updated por SSE', async () => {
  const { root, outside } = createMockReportsFixture();
  const hub = new LiveVisorHub({ localModelsFile: path.join(root, 'local-models.json') });
  const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub, loadOptions: { evalsResultsDir: root } });
  try {
    const cfg = await (await fetch(`${srv.origin}/api/live/config`)).json();
    assert.equal(cfg.default_tasks, 'all');
    assert.equal(cfg.harness_limits.task_timeout_ms, 1_800_000);
    assert.equal(cfg.harness_limits.task_budget_max_tokens, 100_000);
    assert.ok(Array.isArray(cfg.engines) && cfg.engines.length >= 6);

    const listRes = await fetch(`${srv.origin}/api/reports`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.reports.length, 4);
    assert.equal(listJson.reports.find((r) => r.run_id === 'baseline-v0').protected, true);

    const detRes = await fetch(`${srv.origin}/api/reports/live-100`);
    assert.equal(detRes.status, 200);
    const detJson = await detRes.json();
    assert.equal(detJson.ok, true);
    assert.equal(detJson.report.meta.run_id, 'live-100');
    assert.equal(detJson.report.files_summary.length, 1);

    const trRes = await fetch(`${srv.origin}/api/reports/live-100/tasks/eval-code-01`);
    assert.equal(trRes.status, 200);
    const trJson = await trRes.json();
    assert.equal(trJson.ok, true);
    assert.equal(trJson.transcript.file_changes.length, 1);

    const rawRes = await fetch(`${srv.origin}/api/reports/live-100/raw`);
    assert.equal(rawRes.status, 200);
    assert.ok((rawRes.headers.get('content-type') || '').includes('text/markdown'));
    const rawMd = await rawRes.text();
    assert.ok(rawMd.includes('live-100'));

    assert.equal((await fetch(`${srv.origin}/api/reports/baseline-v0`, { method: 'DELETE' })).status, 403);
    assert.equal((await fetch(`${srv.origin}/api/reports/..%2Fetc`, { method: 'DELETE' })).status, 400);

    // Conectar SSE y verificar que DELETE emite reports_updated
    const ac = new AbortController();
    const sseRes = await fetch(`${srv.origin}/api/live/stream`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // snapshot inicial

    const delRes = await fetch(`${srv.origin}/api/reports/live-100`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delJson = await delRes.json();
    assert.equal(delJson.deleted, 'live-100');

    const nextChunk = await reader.read();
    const sseText = decoder.decode(nextChunk.value || new Uint8Array());
    assert.ok(sseText.includes('event: reports_updated'), `esperaba reports_updated en SSE, recibido: ${sseText.slice(0, 120)}`);
    ac.abort();
  } finally {
    await srv.stop();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

await test('V2-9: markdown-safe parsea REPORT.md (headings, listas, tablas GFM, code blocks) y neutraliza XSS/javascript:', () => {
  const md = [
    '# Evaluation Harness Report — `live-100`',
    '',
    '- **Pass Rate:** `62.5%`',
    '- **Estado:** Detenida',
    '',
    '| task_id | Pass |',
    '| --- | ---: |',
    '| <script>alert(1)</script> | 100.0% |',
    '',
    '```js',
    'const x = "<img src=x onerror=alert(1)>";',
    '```',
  ].join('\n');
  const ast = parseMarkdownAst(md);
  assert.equal(ast[0].type, 'heading');
  assert.equal(ast[0].level, 1);
  assert.equal(ast[1].type, 'list');
  assert.equal(ast[1].items.length, 2);
  assert.equal(ast[2].type, 'table');
  assert.deepEqual(ast[2].align, ['left', 'right']);
  assert.equal(ast[2].rows[0][0], '<script>alert(1)</script>');
  assert.equal(ast[3].type, 'code_block');
  assert.ok(ast[3].code.includes('onerror=alert(1)'));

  const inline = parseInlineTokens('ver **bold** `code` [mal](javascript:alert(1)) [data](data:text/html,1) y [ok](https://example.com/a)');
  assert.ok(inline.some((t) => t.type === 'strong' && t.text === 'bold'));
  assert.ok(inline.some((t) => t.type === 'code' && t.text === 'code'));
  assert.ok(!inline.some((t) => t.type === 'link' && /^(javascript|data):/i.test(String(t.href || ''))));
  assert.ok(inline.some((t) => t.type === 'link' && t.href === 'https://example.com/a'));
});

await test('V2-10: code-viewer parseUnifiedDiffLines enumera líneas vieja/nueva y preserva contexto/hunks', () => {
  const diff = [
    '--- a/src/pricing.js',
    '+++ b/src/pricing.js',
    '@@ -10,3 +10,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    ' const d = 5;',
  ].join('\n');
  const lines = parseUnifiedDiffLines(diff);
  assert.equal(lines.filter((l) => l.kind === 'meta').length, 2);
  assert.equal(lines.filter((l) => l.kind === 'hunk').length, 1);
  assert.deepEqual(lines.filter((l) => l.kind === 'del').map((l) => l.oldLine), [11]);
  assert.deepEqual(lines.filter((l) => l.kind === 'add').map((l) => l.newLine), [11, 12]);
  const lastCtx = lines.filter((l) => l.kind === 'ctx').pop();
  assert.equal(lastCtx.oldLine, 12);
  assert.equal(lastCtx.newLine, 13);
});

await test('V2-11: HTML/CSS Enfoque A elimina cuadros grandes, usa <dialog> + tabs + stepper + visor código y sirve todos los módulos JS', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-v2-ui-'));
  const hub = new LiveVisorHub({ localModelsFile: path.join(tmpDir, 'local.json') });
  const srv = await startVisorServer({ host: '127.0.0.1', port: 0, hub, loadOptions: { evalsResultsDir: tmpDir } });
  try {
    const html = await (await fetch(`${srv.origin}/`)).text();
    assert.equal(html.includes('class="local-models-bar"'), false, 'los 3 cuadros grandes permanentes deben desaparecer');
    assert.ok(html.includes('<dialog id="connections-dialog"'), 'debe existir <dialog id="connections-dialog">');
    assert.ok(html.includes('<dialog id="delete-report-dialog"'), 'debe existir <dialog id="delete-report-dialog">');
    assert.ok(html.includes('role="tablist"'), 'debe existir navegación por tabs');
    assert.ok(html.includes('id="tab-live"') && html.includes('id="tab-reports"'));
    assert.ok(html.includes('id="engine-select"'), 'debe existir selector unificado engine-select');
    assert.ok(html.includes('id="process-stepper"'), 'debe existir stepper de proceso');
    assert.ok(html.includes('id="live-code-viewer"'), 'debe existir visor de código en vivo');
    assert.ok(html.includes('id="graph-toggle-btn"') || html.includes('<details'));
    // Contratos VL-3 preservados
    for (const reqStr of ['harness.martoneworkshop.com', 'Colab T4', 'Qwen3 14B', 'Kaggle 2xT4', 'Qwen3 32B', 'Activar Kaggle 2xT4', 'Correr prueba contra la banca', 'Estado en vivo de la conexión']) {
      assert.ok(html.includes(reqStr), `HTML debe preservar '${reqStr}'`);
    }

    const css = await (await fetch(`${srv.origin}/styles.css`)).text();
    assert.ok(css.includes('dialog:modal'));
    assert.ok(css.includes('overscroll-behavior: contain'));
    assert.ok(css.includes('dialog::backdrop'));
    assert.ok(css.includes('prefers-reduced-motion'));
    assert.ok(css.includes(':focus-visible'));

    for (const jsFile of ['app.js', 'markdown-safe.js', 'code-viewer.js', 'reports-view.js']) {
      const r = await fetch(`${srv.origin}/${jsFile}`);
      assert.equal(r.status, 200, `/${jsFile} debe responder 200`);
      assert.ok((r.headers.get('content-type') || '').includes('javascript'));
    }
  } finally {
    await srv.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('V2-12 (review fixes): R-02/topes en hub file.changed, step_seq monótono >120, log SSE liviano, stop=stopping, symlink interno y grafo visible por defecto', async () => {
  // #4 R-02 y topes 64KB/32KB en frontera de LiveVisorHub + #5 step_seq monótono >120 + piece_id en steps
  const hub = new LiveVisorHub({ localModelsFile: path.join(os.tmpdir(), `v2-12-${Date.now()}.json`) });
  const sseChunks = [];
  const fakeSse = { write(c) { sseChunks.push(String(c)); }, end() {} };
  hub.addSseClient(fakeSse);
  hub.ingestEvent({ type: 'run.started', run_id: 'v2-12', model: 'qwen3:14b', tasks_total: 24 });
  hub.ingestEvent({ type: 'task.arrived', run_id: 'v2-12', task_id: 'eval-code-01', model_key: 'qwen3:14b', prompt_total_chars: 1200 });

  hub.ingestEvent({
    type: 'file.changed',
    run_id: 'v2-12',
    task_id: 'eval-code-01',
    rel_path: 'src/big.js',
    action: 'edited',
    content: `BLOQUE DE PLATAFORMA EP-1 ${'a'.repeat(70000)}`,
    diff: `standing_instructions ${'b'.repeat(40000)}`,
    lines_added: 10,
    lines_removed: 2,
  });
  const fRec = hub.getSnapshot().tasks[0].files[0];
  assert.ok(!fRec.content.includes('BLOQUE DE PLATAFORMA EP-1'), 'hub debe redactar R-02 en content');
  assert.ok(!fRec.diff.includes('standing_instructions'), 'hub debe redactar R-02 en diff');
  assert.ok(fRec.content.length <= MAX_LIVE_FILE_CONTENT_CHARS + 64, 'hub debe acotar content a 64KB');
  assert.ok(fRec.diff.length <= MAX_LIVE_FILE_DIFF_CHARS + 64, 'hub debe acotar diff a 32KB');
  assert.equal(fRec.truncated, true);

  // Tope 20 archivos en task.filesMap
  for (let i = 0; i < 25; i++) {
    hub.ingestEvent({ type: 'file.changed', run_id: 'v2-12', task_id: 'eval-code-01', rel_path: `src/f${i}.js`, action: 'created', content: `// ${i}`, diff: `+${i}` });
  }
  assert.ok(hub.getSnapshot().tasks[0].files.length <= 20, 'filesMap debe acotarse a máx 20 archivos');

  // >125 pasos -> seq monótono sin colisión en 121 y piece_id presente
  for (let i = 0; i < 125; i++) {
    hub.ingestEvent({ type: 'component.event', run_id: 'v2-12', task_id: 'eval-code-01', piece_id: 'skills', edge_id: 'e_emp_skills', name: `read_file(${i})`, status: 'ok', detail: `step ${i}` });
  }
  const steps = hub.getSnapshot().tasks[0].steps;
  assert.equal(steps.length, 120);
  assert.ok(steps[steps.length - 1].seq > steps[steps.length - 2].seq, 'seq debe ser estrictamente monótono tras 120 pasos');
  assert.equal(steps[steps.length - 1].piece_id, 'skills', 'step debe conservar piece_id del componente golpeado');

  // #3 pushLog emite event: log liviano (no event: snapshot) + #7 stopBancaRun pasa a status='stopping' hasta close
  const fakeChild = new EventEmitter();
  fakeChild.pid = null;
  fakeChild.stdout = new PassThrough();
  fakeChild.stderr = new PassThrough();
  fakeChild.kill = () => {};
  hub.resetState();
  hub.launchBancaRun({ visorOrigin: 'http://127.0.0.1:3010', engine: 'agy_calibrated', spawnFn: () => fakeChild });
  sseChunks.length = 0;
  fakeChild.stdout.write('linea de log de prueba\n');
  assert.ok(sseChunks.some((c) => c.includes('event: log')), 'pushLog debe emitir event: log liviano');
  assert.ok(!sseChunks.some((c) => c.includes('event: snapshot')), 'pushLog NO debe emitir snapshot completo');

  hub.stopBancaRun({ graceMs: 120 });
  assert.equal(hub.getSnapshot().status, 'stopping', 'durante ventana de gracia status debe ser stopping');
  fakeChild.emit('close', 0);
  assert.equal(hub.getSnapshot().status, 'stopped', 'al cerrar el proceso pasa a stopped');
  hub.removeSseClient(fakeSse);

  // #8 isValidRunId rechaza espacios y symlink interno en REPORT.md no se lee
  assert.equal(isValidRunId(' live-100 '), false, 'isValidRunId no debe aceptar espacios');
  const symRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-sym-in-'));
  const secretFile = path.join(os.tmpdir(), `secret-r02-${Date.now()}.txt`);
  fs.writeFileSync(secretFile, 'SECRETO_EXTERNO_NO_LEER', 'utf8');
  try {
    const runDir = path.join(symRoot, 'live-sym');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'summary.json'), JSON.stringify({ run_id: 'live-sym', total_tasks: 1, total_trials: 1, passed_trials: 1, outcome_pass_rate: 1 }), 'utf8');
    fs.symlinkSync(secretFile, path.join(runDir, 'REPORT.md'));
    const det = getReportDetail('live-sym', { resultsDir: symRoot });
    assert.equal(det.ok, true);
    assert.ok(!det.report.report_md.includes('SECRETO_EXTERNO_NO_LEER'), 'symlink interno en REPORT.md jamás debe leerse');
  } finally {
    fs.rmSync(symRoot, { recursive: true, force: true });
    try { fs.unlinkSync(secretFile); } catch {}
  }

  // UI fixes: [hidden] no pisado en styles.css, grafo 11 piezas visible por defecto y selectSig: null
  const html = fs.readFileSync(new URL('../src/visor/public/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../src/visor/public/styles.css', import.meta.url), 'utf8');
  const appJs = fs.readFileSync(new URL('../src/visor/public/app.js', import.meta.url), 'utf8');
  assert.ok(css.includes('[hidden]') && css.includes('display: none !important'), 'CSS debe respetar atributo [hidden] sobre display:inline-flex');
  assert.ok(html.includes('id="graph-collapsible" class="graph-collapsible" aria-label='), 'grafo de 11 piezas debe mostrarse visible por defecto');
  assert.ok(appJs.includes('selectSig: null'), 'selectSig inicial debe ser null para poblar opción vacía en el primer render');
});

await test('V2-13 (live code streaming + legacy file_changed + retry preview): stream en vivo mientras escribe, compat file_changed y auto-crea tarea tras reinicio', async () => {
  // 1. Extractor incremental de campos JSON parciales (maneja escapes \n, \", \\ antes de cerrar comilla)
  assert.equal(typeof openaiCompatMod.extractPartialJsonStringField, 'function', 'debe exportar extractPartialJsonStringField');
  const partial1 = '{"path":"src/rbac.js","content":"export const x = \\"hola\\";\\nconst y = 1';
  assert.equal(openaiCompatMod.extractPartialJsonStringField(partial1, 'path'), 'src/rbac.js');
  assert.equal(openaiCompatMod.extractPartialJsonStringField(partial1, 'content'), 'export const x = "hola";\nconst y = 1');

  // 2. LiveVisorHub acepta tanto type='file.changed' como legacy type='file_changed' (incluso sin task.arrived previo)
  const hub = new LiveVisorHub({ localModelsFile: path.join(os.tmpdir(), `v2-13-${Date.now()}.json`) });
  const sseChunks = [];
  const fakeSse = { write: (c) => sseChunks.push(String(c)), end: () => {} };
  hub.addSseClient(fakeSse);
  sseChunks.length = 0;

  // Evento legacy file_changed llegado tras reinicio de visor sin task.arrived previo
  hub.ingestEvent({
    type: 'file_changed',
    run_id: 'eval-live-legacy',
    task_id: 'eval-code-06',
    rel_path: 'src/rbac.js',
    action: 'writing',
    content: 'export function canEdit() {\n  return true;\n',
    diff: '',
    bytes: 42,
    source: 'live_stream',
  });
  let snap = hub.getSnapshot();
  assert.equal(snap.tasks.length, 1, 'debe auto-crear la tarea si llegó file_changed tras reinicio del visor');
  assert.equal(snap.tasks[0].files.length, 1, 'legacy type=file_changed debe poblar task.files');
  assert.equal(snap.tasks[0].files[0].action, 'writing');
  assert.ok(sseChunks.some((c) => c.includes('event: file_changed')), 'debe emitir SSE file_changed');

  // Múltiples chunks 'writing' no deben spammear steps
  for (let i = 0; i < 6; i++) {
    hub.ingestEvent({
      type: 'file.changed',
      run_id: 'eval-live-legacy',
      task_id: 'eval-code-06',
      rel_path: 'src/rbac.js',
      action: 'writing',
      content: `export function canEdit() { return ${i}; }\n`,
      bytes: 45,
      source: 'live_stream',
    });
  }
  const writingSteps = hub.getSnapshot().tasks[0].steps.filter((s) => s.kind === 'file');
  assert.ok(writingSteps.length <= 1, `streaming writing no debe spammear steps (actual=${writingSteps.length})`);

  // Luego llega el edit real en disco y reemplaza el draft con diff real
  hub.ingestEvent({
    type: 'file.changed',
    run_id: 'eval-live-legacy',
    task_id: 'eval-code-06',
    rel_path: 'src/rbac.js',
    action: 'edited',
    content: 'export function canEdit() { return true; }\n',
    diff: '--- a/src/rbac.js\n+++ b/src/rbac.js\n@@ -1 +1 @@\n-false\n+true',
    lines_added: 1,
    lines_removed: 1,
    bytes: 43,
    source: 'local_tool',
  });
  snap = hub.getSnapshot();
  assert.equal(snap.tasks[0].files[0].action, 'edited');
  assert.equal(snap.tasks[0].files[0].error || null, null);
  hub.removeSseClient(fakeSse);

  // 3. GenericOpenAICompatAdapter en modo SSE streamea action='writing' mientras escribe write_file y action='retry' cuando edit_file falla
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-v2-13-'));
  fs.writeFileSync(path.join(tmpDir, 'existing.js'), 'export const v = 1;\n', 'utf8');
  let turn = 0;
  const enc = new TextEncoder();
  const makeSseResponse = (chunks) => {
    const stream = new ReadableStream({
      async start(ctrl) {
        for (const c of chunks) {
          ctrl.enqueue(enc.encode(`data: ${JSON.stringify(c)}\n\n`));
          await new Promise((r) => setTimeout(r, 15));
        }
        ctrl.enqueue(enc.encode('data: [DONE]\n\n'));
        ctrl.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };

  const mockFetch = async () => {
    turn += 1;
    if (turn === 1) {
      // Streaming chunk-by-chunk de write_file
      return makeSseResponse([
        { model: 'qwen3:14b', choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'write_file', arguments: '{"path":"live.js","con' } }] } }] },
        { model: 'qwen3:14b', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'tent":"export const a = 1;\\n' } }] } }] },
        { model: 'qwen3:14b', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'export const b = 2;\\n"}' } }] }, finish_reason: 'tool_calls' }] },
      ]);
    }
    if (turn === 2) {
      // edit_file con old_text inexistente -> debe emitir preview action='retry' con error
      return makeSseResponse([
        { model: 'qwen3:14b', choices: [{ delta: { tool_calls: [{ index: 0, id: 'tc2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'existing.js', old_text: 'NO_EXISTE', new_text: 'export const v = 2;' }) } }] }, finish_reason: 'tool_calls' }] },
      ]);
    }
    return makeSseResponse([
      { model: 'qwen3:14b', choices: [{ delta: { content: 'Listo live.js creado.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 10 } },
    ]);
  };

  try {
    const adapter = new GenericOpenAICompatAdapter({ baseUrl: 'http://127.0.0.1:11434/v1', fetchFn: mockFetch });
    const streamEvts = [];
    for await (const _e of adapter.execute({
      taskId: 'v2-13-live',
      model: 'qwen3:14b',
      prompt: 'Creá live.js y editá existing.js.',
      cwd: tmpDir,
      stream: true,
      liveCodeThrottleMs: 1,
      onStreamEvent: (sev) => streamEvts.push(sev),
    })) { /* consume */ }

    const writingEvts = streamEvts.filter((e) => e.type === 'file_changed' && e.action === 'writing' && e.rel_path === 'live.js');
    assert.ok(writingEvts.length >= 1, 'debe emitir file_changed action=writing durante el stream SSE de write_file');
    assert.ok(writingEvts.some((e) => String(e.content || '').includes('export const a = 1;')), 'el borrador en vivo debe contener el código ya streameado');

    const createdEvt = streamEvts.find((e) => e.type === 'file_changed' && e.action === 'created' && e.rel_path === 'live.js');
    assert.ok(createdEvt, 'tras ejecutar write_file debe emitir action=created real');

    const retryEvt = streamEvts.find((e) => e.type === 'file_changed' && e.action === 'retry' && e.rel_path === 'existing.js');
    assert.ok(retryEvt, 'edit_file fallido debe emitir preview action=retry para no dejar el visor en blanco');
    assert.ok(Boolean(retryEvt.error), 'retry debe incluir el motivo del error');
    assert.ok(String(retryEvt.diff || '').includes('+export const v = 2;'), 'retry debe mostrar el diff que intentó aplicar');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

process.stdout.write(`\nTOTAL SUITE VISOR V2: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
