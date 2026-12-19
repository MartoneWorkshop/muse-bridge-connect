#!/usr/bin/env node
/**
 * tests/test_t9_cuentas_suite.mjs — Suite `/cuentas` (T9.1): conectar perfiles agy al AccountPool,
 * switch configurable (auto silencioso vs pedir OK), cuota restante/activa/renovación por cuenta.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ERROR_CODES, GatewayError } from '../src/errors.mjs';
import { AccountPool, loadPersistedAccountsConfig } from '../src/gateway/account-pool.mjs';
import {
  connectAgyProfileToPool,
  discoverLocalAgyProfiles,
  formatAccountsCompactReport,
  formatResetCompact,
  parseAgyUsageOutput,
} from '../src/gateway/agy-profiles.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AttachedGatewayClient } from '../src/gateway/ipc-client.mjs';
import { TerminalSessionController, parseSlashInput, rankSlashCompletions } from '../src/cli/slash-commands.mjs';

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

const USAGE_SALEM = [
  'Gemini Models\tWeekly Limit Remaining\t32%\t2026-12-22T04:19:10Z',
  'Gemini Models\tFive Hour Limit Remaining\t90%\t2026-12-19T18:20:14Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
].join('\n');
const USAGE_MARTONE = [
  'Gemini Models\tWeekly Limit Remaining\t0%\t2026-12-21T01:47:36Z',
  'Gemini Models\tFive Hour Limit Remaining\t78%\t2026-12-19T18:02:35Z',
  'Claude and GPT models\tWeekly Limit Remaining\t100%\t',
  'Claude and GPT models\tFive Hour Limit Remaining\t100%\t',
].join('\n');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t9-cuentas-'));
const fakeHome = path.join(tmpRoot, 'home');
const profiles = path.join(fakeHome, '.gemini-profiles');
fs.mkdirSync(path.join(profiles, 'salem_worker', '.gemini'), { recursive: true });
fs.mkdirSync(path.join(profiles, 'martoneworkshop', '.gemini'), { recursive: true });
fs.symlinkSync(path.join(profiles, 'salem_worker'), path.join(profiles, 'agy_salem'));
fs.mkdirSync(path.join(profiles, 'sin_estado'), { recursive: true });

const fakeRun = async ({ profileHome }) => {
  const real = fs.realpathSync(profileHome);
  if (real.endsWith('salem_worker')) return { exitCode: 0, stdout: USAGE_SALEM, stderr: '' };
  if (real.endsWith('martoneworkshop')) return { exitCode: 0, stdout: USAGE_MARTONE, stderr: '' };
  return { exitCode: 1, stdout: '', stderr: 'not signed in, run login' };
};

try {
  await test('C-1: parseAgyUsageOutput lee cuota restante + renovación por grupo/ventana y detecta agotada', () => {
    const p = parseAgyUsageOutput(USAGE_MARTONE, { nowMs: Date.parse('2026-12-19T12:00:00Z') });
    assert.equal(p.ok, true);
    assert.equal(p.gemini_weekly_pct, 0);
    assert.equal(p.gemini_5h_pct, 78);
    assert.equal(p.claude_gpt_weekly_pct, 100);
    assert.equal(p.gemini_weekly_reset, '2026-12-21T01:47:36.000Z');
    assert.equal(p.exhausted, true);
    assert.ok(p.exhausted_groups.includes('Gem 7d'));
    assert.equal(p.earliest_reset, '2026-12-19T18:02:35.000Z');
    assert.equal(parseAgyUsageOutput('basura sin metricas').ok, false);
    assert.match(formatResetCompact('2026-12-19T18:00:00.000Z', Date.parse('2026-12-19T12:00:00Z')), /\(6h\)$/);
  });

  await test('C-2: discoverLocalAgyProfiles encuentra perfiles agy sin duplicar symlinks ni carpetas sin estado', () => {
    const found = discoverLocalAgyProfiles({ homeDir: fakeHome });
    assert.deepEqual(found.map((f) => f.label).sort(), ['martoneworkshop', 'salem_worker']);
  });

  await test('C-3: conectar perfiles al AccountPool persiste 0600, hidrata al reiniciar y NUNCA expone % en el snapshot', async () => {
    const stateFile = path.join(tmpRoot, 'accounts.json');
    const pool = new AccountPool({ stateFile });
    const r1 = await connectAgyProfileToPool({ accountPool: pool, profileHome: 'salem_worker', ownerId: 'local', runCmdFn: fakeRun, homeDir: fakeHome });
    const r2 = await connectAgyProfileToPool({ accountPool: pool, profileHome: 'martoneworkshop', ownerId: 'local', runCmdFn: fakeRun, homeDir: fakeHome });
    assert.equal(r1.account.is_active, true, 'la primera cuenta conectada queda activa');
    assert.equal(r2.account.is_active, false);
    assert.equal(r2.account.health_status, 'quota_exhausted', 'cuenta con 0% se marca agotada al conectar');
    assert.equal(r1.quota.gemini_weekly_pct, 32);
    assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

    const reloaded = new AccountPool({ stateFile });
    assert.equal(reloaded.getSnapshot().length, 2);
    assert.equal(reloaded.getActiveAccount({ ownerId: 'local', provider: 'antigravity' }).label, 'salem_worker');
    const persisted = loadPersistedAccountsConfig(stateFile);
    assert.equal(persisted.accounts.length, 2);
    const raw = fs.readFileSync(stateFile, 'utf8');
    assert.equal(/%|remaining|apiKey|token|secret/i.test(raw), false, 'persistencia sin cuota ni secretos');
    assert.equal(/%|quota_pct|remaining_pct|apiKey|access_token/i.test(JSON.stringify(pool.getSnapshot())), false);

    await assert.rejects(
      () => connectAgyProfileToPool({ accountPool: pool, profileHome: '/no/existe/jamas', runCmdFn: fakeRun, homeDir: fakeHome }),
      (e) => e instanceof GatewayError && e.code === ERROR_CODES.AGY_PROFILE_INVALID
    );
  });

  await test('C-4: switch AUTO silencioso rota <500 ms sin pedir nada y deja la cuenta nueva como activa', async () => {
    const pool = new AccountPool({
      accounts: [
        { id: 'a1', provider: 'antigravity', ownerId: 'u', label: 'principal', priority: 10 },
        { id: 'a2', provider: 'antigravity', ownerId: 'u', label: 'respaldo', priority: 20 },
      ],
      failoverPolicy: 'auto',
      requestFailoverApproval: async () => { throw new Error('auto NO debe pedir aprobación'); },
    });
    const t0 = Date.now();
    const out = await pool.executeWithFailover({
      ownerId: 'u',
      provider: 'antigravity',
      runFn: async (acc) => {
        if (acc.id === 'a1') throw new GatewayError(ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED, 'quota', { status: 429 });
        return acc.id;
      },
    });
    assert.equal(out, 'a2');
    assert.ok(Date.now() - t0 < 500);
    assert.equal(pool.getFailoverLog()[0].policy, 'auto');
    assert.equal(pool.getFailoverLog()[0].approvedBy, 'auto_silent');
    assert.equal(pool.getActiveAccount({ ownerId: 'u', provider: 'antigravity' }).id, 'a2');
  });

  await test('C-5: switch PEDIR OK avisa, espera aprobación humana (aprobar → rota; rechazar → falla cerrado; sin canal → error tipado)', async () => {
    const mk = () => new AccountPool({
      accounts: [
        { id: 'a1', provider: 'antigravity', ownerId: 'u', label: 'principal', priority: 10 },
        { id: 'a2', provider: 'antigravity', ownerId: 'u', label: 'respaldo', priority: 20 },
      ],
      failoverPolicy: 'ask',
    });
    const run = async (acc) => {
      if (acc.id === 'a1') throw new GatewayError(ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED, 'quota', { status: 429 });
      return acc.id;
    };

    // Sin canal de aprobación → fail-closed tipado
    await assert.rejects(
      () => mk().executeWithFailover({ ownerId: 'u', provider: 'antigravity', runFn: run }),
      (e) => e.code === ERROR_CODES.ACCOUNT_SWITCH_APPROVAL_REQUIRED && e.detail.toLabel === 'respaldo'
    );

    // Con Gateway: la aprobación aparece en la bandeja (Ctrl+G) y se resuelve con OK
    const poolA = mk();
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: poolA });
    const runP = poolA.executeWithFailover({ ownerId: 'u', provider: 'antigravity', runFn: run });
    await new Promise((r) => setTimeout(r, 30));
    let pending = gw.getStateSnapshot().pending_approvals;
    assert.equal(pending.length, 1);
    assert.equal(pending[0].action, 'account_switch');
    assert.match(pending[0].summary, /principal.*respaldo/);
    gw.decideApproval(pending[0].id, 'approve', { actor: 'test_ok' });
    assert.equal(await runP, 'a2');
    assert.equal(poolA.getFailoverLog()[0].policy, 'ask');
    assert.equal(poolA.getFailoverLog()[0].approvedBy, 'test_ok');

    // Rechazo → ACCOUNT_SWITCH_DENIED, sin cambiar de cuenta
    const poolB = mk();
    const gwB = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: poolB });
    const runB = poolB.executeWithFailover({ ownerId: 'u', provider: 'antigravity', runFn: run });
    await new Promise((r) => setTimeout(r, 30));
    gwB.decideApproval(gwB.getStateSnapshot().pending_approvals[0].id, 'deny', { actor: 'test_no' });
    await assert.rejects(() => runB, (e) => e.code === ERROR_CODES.ACCOUNT_SWITCH_DENIED);
    assert.equal(poolB.getFailoverLog().length, 0);
  });

  await test('C-6: /cuentas muestra cuota restante, activa y renovación; modo pedir/auto, conectar auto, activar y quitar', async () => {
    const stateFile = path.join(tmpRoot, 'accounts-cmd.json');
    const pool = new AccountPool({ stateFile });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: pool, quotaProbeRunFn: fakeRun, homeDir: fakeHome });
    const ctl = new TerminalSessionController({ workspace: {}, gateway: gw });

    let r = await ctl.executeInput('/cuentas');
    assert.match(r.text, /Sin cuentas conectadas/);
    assert.match(r.text, /salem_worker/);

    r = await ctl.executeInput('/cuentas conectar auto');
    assert.equal(r.ok, true);
    assert.equal(pool.getSnapshot().length, 2);

    r = await ctl.executeInput('/cuentas');
    assert.equal(r.kind, 'accounts_report');
    const lines = r.text.split('\n');
    const salemLine = lines.find((l) => l.includes('salem_worker'));
    const martoneLine = lines.find((l) => l.includes('martoneworkshop'));
    assert.ok(salemLine.startsWith('★'), 'la cuenta activa lleva ★');
    assert.match(salemLine, /Gem 7d:32% ren .*\d{2}\/\d{2} .*\(.*\)/);
    assert.match(salemLine, /5h:90%/);
    assert.match(martoneLine, /agotada|cuota 0%/);
    assert.match(martoneLine, /Gem 7d:0% ren/);
    assert.match(lines[0], /auto \(silencioso\)/);
    assert.ok(lines.length <= 5, 'R-COMPACTO: 1 cabecera + 1 línea por cuenta');

    r = await ctl.executeInput('/cuentas modo pedir');
    assert.equal(r.failover_policy, 'ask');
    assert.equal(pool.getFailoverPolicy(), 'ask');
    assert.match((await ctl.executeInput('/cuentas')).text.split('\n')[0], /pedir OK/);
    r = await ctl.executeInput('/cuentas modo auto');
    assert.equal(pool.getFailoverPolicy(), 'auto');
    r = await ctl.executeInput('/cuentas modo inventado');
    assert.equal(r.ok, false);

    r = await ctl.executeInput('/cuentas activar martoneworkshop');
    assert.equal(pool.getActiveAccount({ ownerId: 'local', provider: 'antigravity' }).label, 'martoneworkshop');
    r = await ctl.executeInput('/cuentas quitar martoneworkshop');
    assert.equal(r.ok, true);
    assert.equal(pool.getSnapshot().length, 1);

    assert.equal(parseSlashInput('/cuentas modo pedir').command, 'cuentas');
    assert.ok(rankSlashCompletions('/cuen').some((c) => c.name === '/cuentas'));
    const rendered = formatAccountsCompactReport({ failover_policy: 'ask', accounts: [] });
    assert.match(rendered, /pedir OK/);
  });

  await test('C-7: /cuentas funciona igual desde una terminal adjunta vía IPC gateway.sock (multi-terminal)', async () => {
    const ipcPath = path.join(tmpRoot, 'gw.sock');
    const pool = new AccountPool({ stateFile: path.join(tmpRoot, 'accounts-ipc.json') });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, ipcPath, accountPool: pool, quotaProbeRunFn: fakeRun, homeDir: fakeHome });
    const started = await gw.start();
    const attached = new AttachedGatewayClient({ ipcPath, origin: started.origin, controlToken: started.controlToken, pollIntervalMs: 60_000 });
    await attached.attach();
    try {
      const ctl = new TerminalSessionController({ workspace: {}, gateway: attached });
      await ctl.executeInput('/cuentas conectar salem_worker');
      assert.equal(pool.getSnapshot().length, 1);
      const rep = await ctl.executeInput('/cuentas refrescar');
      assert.match(rep.text, /★ antigravity:salem_worker/);
      const pol = await ctl.executeInput('/cuentas modo pedir');
      assert.equal(pol.failover_policy, 'ask');
      assert.equal(pool.getFailoverPolicy(), 'ask');
      // Sin auth: 401
      const { ipcHttpRequest } = await import('../src/gateway/ipc-client.mjs');
      await assert.rejects(() => ipcHttpRequest({ ipcPath, pathname: '/api/accounts/quota' }), (e) => e.status === 401);
    } finally {
      await attached.detach();
      await gw.stop();
    }
  });

  await test('C-8: `/cuentas conectar auto` omite perfiles sin sesión y duplicados (misma cuota), activa la 1ª con cuota y sondea en paralelo', async () => {
    const home2 = path.join(tmpRoot, 'home2');
    const pr = path.join(home2, '.gemini-profiles');
    for (const n of ['viva', 'copia_viva', 'sin_login', 'agotada']) fs.mkdirSync(path.join(pr, n, '.gemini'), { recursive: true });
    const run = async ({ profileHome }) => {
      const base = path.basename(fs.realpathSync(profileHome));
      if (base === 'sin_login') return { exitCode: 1, stdout: '', stderr: 'Error: Please sign in to view account usage.' };
      await new Promise((r) => setTimeout(r, 120));
      if (base === 'agotada') return { exitCode: 0, stdout: USAGE_MARTONE, stderr: '' };
      return { exitCode: 0, stdout: USAGE_SALEM, stderr: '' }; // viva y copia_viva = misma cuenta
    };
    const pool = new AccountPool({ stateFile: path.join(tmpRoot, 'accounts-auto.json') });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: pool, quotaProbeRunFn: run, homeDir: home2 });
    const t0 = Date.now();
    const res = await gw.connectAccount({ auto: true, ownerId: 'local' });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 420, `sondeo en paralelo (${elapsed}ms)`);
    assert.deepEqual(res.connected.map((c) => c.account.label).sort(), ['agotada', 'copia_viva']);
    const reasons = Object.fromEntries(res.skipped.map((s) => [s.label, s.reason]));
    assert.match(reasons.sin_login, /sin sesión/);
    assert.match(reasons.viva, /misma cuenta que copia_viva/);
    assert.equal(pool.getActiveAccount({ ownerId: 'local', provider: 'antigravity' }).label, 'copia_viva');
    const snap = pool.getSnapshot().find((a) => a.label === 'agotada');
    assert.equal(snap.health_status, 'quota_exhausted');
    assert.ok(snap.cooldown_remaining_ms > 0, 'la agotada queda en cooldown hasta su renovación');
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T9.1 /CUENTAS: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
