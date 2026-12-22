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

process.stdout.write(`\nTOTAL SUITE VISOR V2: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
