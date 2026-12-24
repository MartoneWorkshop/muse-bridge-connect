#!/usr/bin/env node
/**
 * tests/test_t4_connect_isolation_anchor_suite.mjs
 *
 * Compuerta T4 (Connect) — Verifica:
 *  - T4C-1: AccountPool aísla estrictamente dueños (ownerId A vs B), oculta saldos/cuotas ajenas
 *           y jamás rota ni expone cuentas de otro humano.
 *  - T4C-2: Visor expone anclas externas congeladas (`terminal-bench-v1`, 6 tareas, SHA-256)
 *           en GET /api/live/config y reenvía `--anchor terminal-bench-v1` al lanzar vía POST /api/live/launch.
 *  - T4C-3: TerminalSessionController aísla contexto entre empresas (Empresa A vs Empresa B)
 *           sin arrastrar empleado de confianza ni binding Muse de una empresa a otra.
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { AccountPool } from '../src/gateway/account-pool.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { TerminalSessionController } from '../src/cli/slash-commands.mjs';
import { LiveVisorHub, listAvailableAnchors } from '../src/visor/live-hub.mjs';
import { createVisorApp } from '../src/visor/server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STAGING_DIR = process.env.INAGATE_STAGING_ROOT || path.resolve(__dirname, '../../inagate-bridge-staging');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t4-connect-'));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`[PASS] ${name}\n`);
  } catch (err) {
    failed += 1;
    process.stdout.write(`[FAIL] ${name}: ${err?.stack || err}\n`);
  }
}

function listenApp(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

try {
  // =========================================================================
  // T4C-1: AccountPool aislamiento estricto de cuotas por dueño
  // =========================================================================
  await test('T4C-1: AccountPool aísla cuentas por ownerId y nunca expone cuotas ni rota hacia otro dueño', async () => {
    const pool = new AccountPool({
      stateFile: path.join(tmpRoot, 'pool-multi-owner.json'),
      accounts: [
        {
          id: 'acc_a_1',
          provider: 'antigravity',
          ownerId: 'human_alpha',
          label: 'alpha_primary',
          priority: 10,
          isActive: true,
          quota: { gemini_5h_pct: 88, gemini_weekly_pct: 74, remaining_pct: 88 },
        },
        {
          id: 'acc_b_1',
          provider: 'antigravity',
          ownerId: 'human_beta',
          label: 'beta_secret_pool',
          priority: 5,
          isActive: true,
          quota: { gemini_5h_pct: 99, gemini_weekly_pct: 95, remaining_pct: 99 },
        },
      ],
    });

    // Snapshot público jamás filtra porcentajes ni saldos de cuota
    const pubSnap = pool.getSnapshot({ ownerId: 'human_alpha' });
    assert.equal(pubSnap.length, 1);
    assert.equal(pubSnap[0].id, 'acc_a_1');
    assert.equal(pubSnap.some((a) => a.ownerId === 'human_beta' || a.label === 'beta_secret_pool'), false);
    const snapJson = JSON.stringify(pubSnap);
    assert.equal(snapJson.includes('99'), false, 'No debe exponer cuota de human_beta');
    assert.equal(snapJson.includes('88'), false, 'Snapshot compartido no debe exponer porcentajes');

    // Al agotar acc_a_1 de human_alpha, selección JAMÁS cae en acc_b_1 de human_beta
    pool.markCooldown('acc_a_1', { code: 'RATE_LIMIT', retryAfterMs: 60000, errorMessage: '429 quota' });
    const nextForAlpha = pool.selectAccount({ ownerId: 'human_alpha', provider: 'antigravity' });
    assert.equal(nextForAlpha, null, 'Fail-closed: no puede rotar hacia cuenta de otro dueño');

    // human_beta conserva intacta su cuenta activa
    const betaActive = pool.getActiveAccount({ ownerId: 'human_beta', provider: 'antigravity' });
    assert.equal(betaActive?.id, 'acc_b_1');
  });

  // =========================================================================
  // T4C-2: Visor expone anclas congeladas y lanza --anchor terminal-bench-v1
  // =========================================================================
  await test('T4C-2: Visor lista ancla terminal-bench-v1 en /api/live/config y reenvía --anchor en /api/live/launch', async () => {
    const anchors = listAvailableAnchors(STAGING_DIR);
    const tb = anchors.find((a) => a.anchor_id === 'terminal-bench-v1');
    assert.ok(tb, `Se esperaba ancla terminal-bench-v1 en ${STAGING_DIR}/evals/anchors`);
    assert.equal(tb.task_count, 6);
    assert.match(tb.bundle_sha256, /^[0-9a-f]{64}$/);

    const hub = new LiveVisorHub({ stagingDir: STAGING_DIR });
    const app = createVisorApp({ hub });
    const srv = await listenApp(app);
    try {
      const cfgRes = await fetch(`${srv.origin}/api/live/config`);
      assert.equal(cfgRes.status, 200);
      const cfgJson = await cfgRes.json();
      assert.ok(Array.isArray(cfgJson.anchors));
      const cfgTb = cfgJson.anchors.find((a) => a.anchor_id === 'terminal-bench-v1');
      assert.ok(cfgTb, '/api/live/config debe incluir terminal-bench-v1');
      assert.equal(cfgTb.task_count, 6);

      // Verificar que launchBancaRun reenvía --anchor terminal-bench-v1 y calcula tasks_total=6
      const spawned = [];
      const fakeSpawn = (bin, args, opts) => {
        spawned.push({ bin, args, opts });
        const child = new EventEmitter();
        child.pid = 99901;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        setTimeout(() => child.emit('close', 0, null), 20);
        return child;
      };
      const launched = hub.launchBancaRun({
        visorOrigin: srv.origin,
        engine: 'agy_chico',
        tasksSelector: 'all',
        anchorId: 'terminal-bench-v1',
        spawnFn: fakeSpawn,
      });
      assert.equal(launched.ok, true);
      assert.equal(spawned.length, 1);
      const args = spawned[0].args;
      const idx = args.indexOf('--anchor');
      assert.ok(idx >= 0 && args[idx + 1] === 'terminal-bench-v1', `Debe pasar --anchor terminal-bench-v1; got=${args.join(' ')}`);
      assert.equal(hub.state.run?.tasks_total, 6, 'tasks_total del visor debe reflejar las 6 tareas del ancla');
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      await srv.close();
    }
  });

  // =========================================================================
  // T4C-3: TerminalSessionController aislamiento multiempresa
  // =========================================================================
  await test('T4C-3: cambiar empresa activa en TerminalSessionController aísla empleado de confianza y binding Muse', async () => {
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const bindingsByCompany = {
      co_alpha: [{
        id: 'mtb_alpha',
        company_id: 'co_alpha',
        agent_label: 'SalemAlpha',
        status: 'active',
        presence_state: 'awake',
        sticky_active: true,
        presence_label_es: 'Muse despierto · ventana pegajosa activa (asíncrono)',
      }],
      co_beta: [],
    };
    const ctrl = new TerminalSessionController({
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_alpha' },
        companies: [
          { id: 'co_alpha', name: 'Alpha Corp', is_default: true, trusted_employee_id: 'emp_a', trusted_employee_name: 'SalemAlpha', trusted_employee_model: 'muse-spark' },
          { id: 'co_beta', name: 'Beta Labs', is_default: false, trusted_employee_id: 'emp_b', trusted_employee_name: 'AdaBeta', trusted_employee_model: 'gemini-4-carbon-low' },
        ],
        active_company: { id: 'co_alpha', name: 'Alpha Corp', is_default: true },
        trusted_employee: { id: 'emp_a', name: 'SalemAlpha', model_key: 'muse-spark' },
        muse_binding: bindingsByCompany.co_alpha[0],
      },
      gateway: gw,
      apiClient: {
        async listMuseBindings({ companyId } = {}) {
          return { bindings: bindingsByCompany[companyId] || [] };
        },
        async listMySessions() { return { sessions: [] }; },
      },
    });

    const stAlpha = await ctrl.executeInput('/estado');
    assert.match(stAlpha.text, /Alpha Corp/);
    assert.match(stAlpha.text, /SalemAlpha/);
    assert.match(stAlpha.text, /ventana pegajosa activa/);

    const sw = await ctrl.executeInput('/company Beta Labs');
    assert.equal(sw.ok, true);
    const stBeta = await ctrl.executeInput('/estado');
    assert.match(stBeta.text, /Beta Labs/);
    assert.match(stBeta.text, /AdaBeta/);
    assert.equal(stBeta.text.includes('SalemAlpha'), false, 'No debe filtrar empleado de Alpha Corp en Beta Labs');
    assert.equal(stBeta.text.includes('ventana pegajosa activa'), false, 'No debe filtrar estado Muse de Alpha Corp en Beta Labs');
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n=== SUITE T4 CONNECT ISOLATION & ANCHOR: PASS=${passed} FAIL=${failed} ===\n`);
process.exit(failed > 0 ? 1 : 0);
