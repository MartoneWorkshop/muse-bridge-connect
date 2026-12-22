#!/usr/bin/env node
/**
 * tests/test_visor_v2_redesign_suite.mjs — Compuerta TDD del Visor Harness v2
 * (diff-utils, reports-store, fases de proceso + file.changed SSE, launcher 24/30m,
 * API /api/reports*, módulos frontend seguros y contrato HTML/CSS Enfoque A).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GenericOpenAICompatAdapter } from '../src/adapters/openai-compat.mjs';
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

process.stdout.write(`\nTOTAL SUITE VISOR V2: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
