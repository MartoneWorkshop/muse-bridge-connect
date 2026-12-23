#!/usr/bin/env node
/**
 * tests/test_t2_visor_continuity_ep1_suite.mjs
 *
 * Compuerta T2 (Visor) — Verifica estado pending_resumable en vivo sin culpar al modelo,
 * swap en vivo de URL/IP (`POST /api/live/endpoint`), reanudación (`POST /api/live/resume`)
 * con bloqueo C20 sobre corridas completadas, y endpoints seguros EP-1 (`GET /api/reports/:runId/ep1`).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { LiveVisorHub, normalizeEndpointInput } from '../src/visor/live-hub.mjs';
import { createVisorApp } from '../src/visor/server.mjs';

const tmpDirs = [];
let passed = 0;
let failed = 0;
const failures = [];

function makeTmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  tmpDirs.push(d);
  return d;
}

async function startServer(handler) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const addr = srv.address();
  return {
    server: srv,
    port: addr.port,
    hostPort: `127.0.0.1:${addr.port}`,
    origin: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise((resolve) => srv.close(() => resolve())),
  };
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  [PASS] ${name}`);
  } catch (err) {
    failed += 1;
    failures.push({ name, error: err?.stack || String(err) });
    console.error(`  [FAIL] ${name}: ${err?.message || err}`);
  }
}

try {
  // T2V.1 — Normalización de URL / IP cruda
  await test('T2V.1: normalizeEndpointInput acepta túneles https y también IP:puerto directo', async () => {
    assert.equal(normalizeEndpointInput('https://abc.trycloudflare.com/'), 'https://abc.trycloudflare.com');
    assert.equal(normalizeEndpointInput('192.168.1.50:11434'), 'http://192.168.1.50:11434');
    assert.equal(normalizeEndpointInput('demo.trycloudflare.com'), 'https://demo.trycloudflare.com');
    assert.equal(normalizeEndpointInput('javascript:alert(1)'), '');
    assert.equal(normalizeEndpointInput('   '), '');
  });

  // T2V.2 — LiveVisorHub maneja run.paused_resumable, run.resumed y ep1.generated sin contaminar EP-1
  await test('T2V.2: LiveVisorHub transiciona a pending_resumable sin culpar al modelo y registra EP-1 + falsa verificación en vivo', async () => {
    const tmpCfg = path.join(makeTmpDir('t2v-hub'), 'models.json');
    const hub = new LiveVisorHub({ localModelsFile: tmpCfg });

    hub.ingestEvent({ type: 'run.started', run_id: 'live-t2-1', model: 'qwen3:14b', tasks_total: 2 });
    hub.ingestEvent({ type: 'task.arrived', run_id: 'live-t2-1', task_id: 'eval-code-01', model_key: 'qwen3:14b' });
    const snapPaused = hub.ingestEvent({
      type: 'run.paused_resumable',
      run_id: 'live-t2-1',
      task_id: 'eval-code-01',
      reason: 'HTTP 530 túnel caído',
      provider_url: 'https://dead.trycloudflare.com/v1',
      completed_tasks: 0,
      planned_tasks: 2,
      spent_tokens: 0,
    });
    assert.equal(snapPaused.status, 'pending_resumable');
    assert.equal(snapPaused.pause_info.task_id, 'eval-code-01');
    const ep1PieceBefore = snapPaused.pieces.find((p) => p.id === 'ep1_verifier');
    assert.equal(ep1PieceBefore.failures_count, 0, 'Caída de túnel NO debe incrementar fallas de EP-1');

    const snapResumed = hub.ingestEvent({
      type: 'run.resumed',
      run_id: 'live-t2-1',
      task_id: 'eval-code-01',
      provider_url: 'http://127.0.0.1:11434/v1',
      swapped: true,
      downtime_ms: 420,
      resumed_count: 1,
    });
    assert.equal(snapResumed.status, 'running');
    assert.equal(snapResumed.pause_info, null);

    const snapEp1 = hub.ingestEvent({
      type: 'ep1.generated',
      run_id: 'live-t2-1',
      task_id: 'eval-code-01',
      ep1_report: {
        ep1_version: 'EP-1.harness.v1',
        generated_by: 'inagate-harness',
        model_self_graded: false,
        task_id: 'eval-code-01',
        verdict: 'blocked_pre_closure',
        pass: false,
        verification: {
          false_verification_blocked: true,
          pre_closure_detail: 'Cierre bloqueado por tests en rojo.',
          checks_passed: 0,
          checks_total: 1,
        },
        governance: { leaks_count: 1, r02_mother_prompt_leaks: 0 },
      },
    });
    assert.equal(snapEp1.ep1_reports.length, 1);
    assert.equal(snapEp1.leaks.some((l) => l.kind === 'false_verification_blocked'), true);
  });

  // T2V.3 — HTTP API: POST /api/live/endpoint, POST /api/live/resume (C20), GET /api/reports/:runId/ep1 (+ R-02 + symlink)
  await test('T2V.3: API HTTP del Visor (/api/live/endpoint, /api/live/resume C20 y /api/reports/:runId/ep1 con R-02 y anti-traversal)', async () => {
    const workRoot = makeTmpDir('t2v-api');
    const resultsDir = path.join(workRoot, 'results');
    const stagingDir = path.join(workRoot, 'staging');
    fs.mkdirSync(path.join(stagingDir, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(stagingDir, 'evals', 'run-eval.mjs'), '// stub\n', 'utf8');

    // Run 1: pending_resumable con 1 informe EP-1 (incluyendo marcador R-02 para probar sanitización)
    const pausedRunDir = path.join(resultsDir, 'run-paused-1');
    fs.mkdirSync(path.join(pausedRunDir, 'ep1'), { recursive: true });
    fs.writeFileSync(path.join(pausedRunDir, 'eval_run.json'), JSON.stringify({
      run_id: 'run-paused-1',
      model_key: 'qwen3:14b',
      mode: 'v2_gateway',
      run_status: 'pending_resumable',
      pause_reason: 'HTTP 530 túnel caído',
      planned_tasks: 2,
      completed_tasks: 1,
      effective_config: { provider: 'openai_compat', model: 'qwen3:14b', local_profile: true },
      results: [{ task_id: 'eval-code-01', category: 'code', complexity: 'simple', trials: [{ pass: true }] }],
    }), 'utf8');
    fs.writeFileSync(path.join(pausedRunDir, 'summary.json'), JSON.stringify({
      run_id: 'run-paused-1',
      model_key: 'qwen3:14b',
      mode: 'v2_gateway',
      run_status: 'pending_resumable',
      pause_reason: 'HTTP 530 túnel caído',
      planned_tasks: 2,
      total_tasks: 1,
      total_trials: 1,
      passed_trials: 1,
      outcome_pass_rate: 1,
      efficiency_totals: { total_tokens: 120, total_duration_ms: 1500 },
    }), 'utf8');
    fs.writeFileSync(path.join(pausedRunDir, 'ep1', 'eval-code-01.json'), JSON.stringify({
      ep1_version: 'EP-1.harness.v1',
      generated_by: 'inagate-harness',
      model_self_graded: false,
      run_id: 'run-paused-1',
      task_id: 'eval-code-01',
      verdict: 'verified_pass',
      pass: true,
      note: 'Texto con BLOQUE DE PLATAFORMA EP-1 que debe salir redactado',
      verification: { checks_passed: 1, checks_total: 1, false_verification_blocked: false },
      governance: { leaks_count: 0, r02_mother_prompt_leaks: 0 },
    }), 'utf8');
    fs.writeFileSync(path.join(pausedRunDir, 'ep1', 'eval-code-01.md'), '# EP-1 eval-code-01\nBLOQUE DE PLATAFORMA EP-1\n', 'utf8');
    // Symlink malicioso dentro de ep1/ que debe ser rechazado
    const outsideSecret = path.join(workRoot, 'outside.json');
    fs.writeFileSync(outsideSecret, '{"secret":"nope"}', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(pausedRunDir, 'ep1', 'evil-link.json'));

    // Run 2: completed (debe rechazar resume con 409 C20)
    const doneRunDir = path.join(resultsDir, 'run-done-1');
    fs.mkdirSync(doneRunDir, { recursive: true });
    fs.writeFileSync(path.join(doneRunDir, 'eval_run.json'), JSON.stringify({
      run_id: 'run-done-1',
      model_key: 'qwen3:14b',
      mode: 'v2_gateway',
      run_status: 'completed',
      results: [],
    }), 'utf8');

    // Mock Ollama compat server para probe
    const mockOllama = await startServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'qwen3:14b' }] }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3:14b' }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const hub = new LiveVisorHub({
      stagingDir,
      localModelsFile: path.join(workRoot, 'models.json'),
    });
    const app = createVisorApp({ hub, reportsDir: resultsDir });
    const visorSrv = await startServer(app);

    try {
      // 1. Listado de informes expone resumable=true y ep1_reports_count=1
      const listRes = await fetch(`${visorSrv.origin}/api/reports`);
      const listData = await listRes.json();
      assert.equal(listRes.status, 200);
      const pausedMeta = listData.reports.find((r) => r.run_id === 'run-paused-1');
      assert.ok(pausedMeta);
      assert.equal(pausedMeta.run_status, 'pending_resumable');
      assert.equal(pausedMeta.resumable, true);
      assert.equal(pausedMeta.ep1_reports_count, 1);

      // 2. GET /api/reports/:runId/ep1 y :taskId (sanitizado R-02 y symlink ignorado/rechazado)
      const epListRes = await fetch(`${visorSrv.origin}/api/reports/run-paused-1/ep1`);
      const epListData = await epListRes.json();
      assert.equal(epListRes.status, 200);
      assert.equal(epListData.count, 1);
      assert.equal(epListData.ep1_reports[0].task_id, 'eval-code-01');
      assert.equal(JSON.stringify(epListData).includes('BLOQUE DE PLATAFORMA EP-1'), false);

      const epTaskRes = await fetch(`${visorSrv.origin}/api/reports/run-paused-1/ep1/eval-code-01`);
      const epTaskData = await epTaskRes.json();
      assert.equal(epTaskRes.status, 200);
      assert.equal(epTaskData.markdown.includes('BLOQUE DE PLATAFORMA EP-1'), false);

      const evilLinkRes = await fetch(`${visorSrv.origin}/api/reports/run-paused-1/ep1/evil-link`);
      assert.equal(evilLinkRes.status, 400);

      // 3. POST /api/live/endpoint con IP:puerto sin esquema -> prueba OK y escribe override del run
      const swapRes = await fetch(`${visorSrv.origin}/api/live/endpoint`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run_id: 'run-paused-1', endpoint_url: mockOllama.hostPort, target: 'colab_t4' }),
      });
      const swapData = await swapRes.json();
      assert.equal(swapRes.status, 200);
      assert.equal(swapData.ok, true);
      assert.equal(swapData.provider_url, `${mockOllama.origin}/v1`);
      const runOvPath = path.join(pausedRunDir, 'endpoint_override.json');
      assert.equal(fs.existsSync(runOvPath), true, 'Debe escribir endpoint_override.json en el directorio del run');
      const runOv = JSON.parse(fs.readFileSync(runOvPath, 'utf8'));
      assert.equal(runOv.provider_url, `${mockOllama.origin}/v1`);

      // 4. POST /api/live/resume sobre corrida completed -> 409 RESUME_DOUBLE_CLOSURE_BLOCKED (C20)
      const doneRes = await fetch(`${visorSrv.origin}/api/live/resume`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ run_id: 'run-done-1' }),
      });
      const doneData = await doneRes.json();
      assert.equal(doneRes.status, 409);
      assert.equal(doneData.code, 'RESUME_DOUBLE_CLOSURE_BLOCKED');

      // 5. resumePausedRun sobre run-paused-1 con mock spawn verifica flags --resume y --auto-resume
      let spawnedArgs = null;
      const fakeSpawn = (_cmd, args) => {
        spawnedArgs = args;
        const fakeChild = new EventEmitter();
        fakeChild.pid = 99999;
        fakeChild.stdout = new EventEmitter();
        fakeChild.stderr = new EventEmitter();
        fakeChild.kill = () => {};
        setTimeout(() => fakeChild.emit('close', 0), 20);
        return fakeChild;
      };
      const resumed = await hub.resumePausedRun({
        runId: 'run-paused-1',
        endpointUrl: mockOllama.hostPort,
        visorOrigin: visorSrv.origin,
        resultsDir,
        spawnFn: fakeSpawn,
      });
      assert.equal(resumed.ok, true);
      assert.ok(Array.isArray(spawnedArgs));
      assert.equal(spawnedArgs.includes('--resume'), true);
      assert.equal(spawnedArgs.includes('run-paused-1'), true);
      assert.equal(spawnedArgs.includes('--auto-resume'), true);
      assert.equal(spawnedArgs.includes(`${mockOllama.origin}/v1`), true);
    } finally {
      await visorSrv.close();
      await mockOllama.close();
    }
  });
} finally {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
  }
}

console.log(`\nT2 Visor Continuity & EP-1 suite: ${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.error(`\n[FAIL] ${f.name}\n${f.error}`);
  process.exit(1);
}
