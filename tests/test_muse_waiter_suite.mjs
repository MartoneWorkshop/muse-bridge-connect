#!/usr/bin/env node
/**
 * tests/test_muse_waiter_suite.mjs — Pruebas de Waiter long-poll, Supervisor con backoff,
 * Watchdog, `/muse` UX y fallback provisional `agy` rotulado (con 3 relojes).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { TerminalSessionController } from '../src/cli/slash-commands.mjs';
import {
  MuseWaiter,
  MuseSupervisor,
  MuseWatchdog,
  buildWatchdogScheduleSpec,
  clampLeaseSec,
  formatTurnClocksLine,
  PROVISIONAL_AGY_LABEL,
  acceptInviteAsAgent,
  fetchInviteStatusAsAgent,
  generateMuseAgentToken,
  loadMuseAgentCredentials,
} from '../src/muse/waiter.mjs';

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

await test('MW-1: MuseWaiter reclama con lease 20-30s y envía fencing_token exacto en working/delegation/reply/close', async () => {
  assert.equal(clampLeaseSec(5), 20);
  assert.equal(clampLeaseSec(99), 30);
  const calls = [];
  let pulled = false;
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    calls.push({ url, auth: init.headers.Authorization, body });
    if (url.endsWith('/agent/pull') && !pulled) {
      pulled = true;
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, turn: { id: 'mturn_1', fencing_token: 7, prompt_content: 'Hola Muse' } }) };
    }
    return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }) };
  };
  const waiter = new MuseWaiter({
    bridgeUrl: 'https://bridge.example',
    agentToken: 'mtok_secret',
    leaseSec: 12,
    fetchImpl: fakeFetch,
    onTurn: async (turn, h) => {
      await h.markWorking();
      await h.proposeDelegation([{ employee: 'cora', summary: 'datos' }]);
      await h.reply('Respuesta real de Muse.');
      await h.close('done');
    },
  });
  const t = await waiter.pullOnce();
  assert.equal(t.id, 'mturn_1');
  assert.equal(calls[0].body.lease_sec, 20);
  assert.equal(calls[0].auth, 'Bearer mtok_secret');
  assert.ok(calls.slice(1).every((c) => c.body.fencing_token === 7 && c.body.turn_id === 'mturn_1'));
});

await test('MW-2: MuseSupervisor aplica backoff exponencial y se detiene ante 401 revocado', async () => {
  let attempt = 0;
  const backoffs = [];
  const waiter = {
    lastPollAt: 0,
    turnsHandled: 0,
    async pullOnce() {
      attempt++;
      if (attempt <= 2) throw new Error('network flake');
      const err = new Error('Token de agente Muse revocado');
      err.status = 401;
      err.code = 'DEVICE_REVOKED';
      throw err;
    },
  };
  const sup = new MuseSupervisor({
    waiter,
    baseBackoffMs: 20,
    maxBackoffMs: 100,
    jitterRatio: 0,
    sleepFn: async (ms) => { backoffs.push(ms); },
  });
  await sup.start();
  assert.deepEqual(backoffs, [20, 40]);
  assert.equal(sup.revoked, true);
  assert.equal(sup.getHealth().running, false);
});

await test('MW-3: MuseWatchdog reinicia supervisor stale y genera specs systemd/Windows', async () => {
  let now = 100_000;
  let restarted = 0;
  const fakeSup = {
    getHealth: () => ({ running: true, revoked: false, last_healthy_at: 10_000 }),
    restart: () => { restarted++; },
  };
  const wd = new MuseWatchdog({ supervisor: fakeSup, stallThresholdMs: 60_000, nowFn: () => now });
  const r = await wd.runCheck();
  assert.equal(r.action, 'restarted');
  assert.equal(restarted, 1);

  const linuxSpec = buildWatchdogScheduleSpec({ platform: 'linux' });
  assert.equal(linuxSpec.kind, 'systemd-user-timer');
  const winSpec = buildWatchdogScheduleSpec({ platform: 'win32' });
  assert.equal(winSpec.kind, 'schtasks');
});

await test('MW-4: /muse UX guiada + 3 relojes + vocero provisional agy rotulado cuando Muse duerme', async () => {
  const gw = new LocalGatewayServer({
    host: '127.0.0.1',
    port: 0,
    accountPool: new AccountPool({ accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'u1', label: 'salem_w', priority: 10 }] }),
    notifications: new NotificationManager({ level: 'silent' }),
  });
  gw.executeThroughPool = async () => ({ text: 'Resumen preliminar desde agy.' });
  let savedProv = null;
  const apiMock = {
    async createMuseInvite() {
      return { binding: { id: 'mtb_1' }, invite_code: 'minv_abc', terminal_fingerprint: 'ABCD-1234', expires_at: '2026-12-20T05:00:00Z' };
    },
    async confirmMuseBinding(id, fp) {
      return { binding: { id, agent_label: 'Mi Muse', terminal_fingerprint: 'ABCD-1234', agent_fingerprint: fp, status: 'active' }, agent_token: null, token_delivery: 'agent_side' };
    },
    async listMuseBindings() {
      return { bindings: [{ id: 'mtb_1', agent_label: 'Mi Muse', status: 'active', presence_state: 'sleeping', terminal_fingerprint: 'ABCD-1234', agent_fingerprint: 'EFGH-5678' }] };
    },
    async revokeMuseBinding(id) {
      return { binding: { id, status: 'revoked' }, token_killed: true };
    },
    async enqueueMuseTurn() {
      return {
        binding_presence: 'sleeping',
        turn: { id: 'mturn_9', status: 'queued', clocks: { queue_ms: 1200, agent_ms: 0, total_ms: 1200 } },
      };
    },
    async getMuseTurn() {
      return { turn: { id: 'mturn_9', status: 'queued', clocks: { queue_ms: 2500, agent_ms: 0, total_ms: 2500 } } };
    },
    async recordProvisionalAgyReply(id, payload) {
      savedProv = { id, ...payload };
      return {
        turn: {
          id,
          status: 'replied',
          responder_kind: 'agy_provisional',
          provisional_label: PROVISIONAL_AGY_LABEL,
          clocks: { queue_ms: 5100, agent_ms: 400, total_ms: 5500 },
        },
      };
    },
  };
  const ctrl = new TerminalSessionController({
    workspace: { user: { id: 'u1', name: 'Martone', role: 'admin' }, active_company: { id: 'co_1', name: 'Bridge' }, trusted_employee: { id: 'e1', name: 'Salem', model_key: 'gemini-4-carbon-low' } },
    gateway: gw,
    apiClient: apiMock,
  });

  assert.equal((await ctrl.executeInput('/muse')).picker, 'muse_menu');
  const inv = await ctrl.executeInput('/muse invitar Mi Muse');
  assert.match(inv.text, /ABCD-1234/);
  assert.match(inv.text, /inagate muse-agent accept --code minv_abc/);
  assert.match(inv.text, /Paso 3\/3/);
  const conf = await ctrl.executeInput('/muse confirmar mtb_1 EFGH-5678');
  assert.match(conf.text, /ACTIVO/);
  assert.equal(/mtok_/.test(conf.text), false, 'el humano NO debe ver ningún token');
  assert.equal(conf.token_delivery, 'agent_side');
  assert.match((await ctrl.executeInput('/muse estado')).text, /listo · presencia dormido/);
  assert.equal((await ctrl.executeInput('/muse revocar mtb_1')).token_killed, true);

  const line = formatTurnClocksLine({ status: 'working', clocks: { queue_ms: 1200, agent_ms: 3400, total_ms: 4600 } });
  assert.match(line, /trabajando.*cola=1\.2s.*agente=3\.4s.*total=4\.6s/);

  const fb = await ctrl.sendMuseTurnWithFallback('¿Cómo venimos?', { binding: { id: 'mtb_1', company_id: 'co_1', agent_label: 'Mi Muse' }, maxWaitSec: 5, pollIntervalMs: 500 });
  assert.equal(fb.ok, true);
  assert.equal(fb.responder_kind, 'agy_provisional');
  assert.ok(fb.text.includes(PROVISIONAL_AGY_LABEL));
  assert.equal(savedProv.reason, 'muse_sleeping');
});

await test('MW-5: el AGENTE acepta con su propio token+huella, lo guarda 0600 en su VM y consulta su estado sin que el humano vea tokens', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-muse-agent-'));
  const credFile = path.join(tmp, 'muse-agent.json');
  const seen = [];
  let confirmed = false;
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body || '{}');
    seen.push({ url, body });
    if (url.endsWith('/invites/accept')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, binding: { id: 'mtb_77' }, terminal_fingerprint: 'TERM-7777' }) };
    }
    if (url.endsWith('/invites/status')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true, status: confirmed ? 'active' : 'awaiting_confirm', active: confirmed }) };
    }
    return { ok: false, status: 404, text: async () => '{}' };
  };
  try {
    const tok = generateMuseAgentToken();
    assert.match(tok, /^mtok_[A-Za-z0-9_-]{40,200}$/, 'formato aceptado por el servidor');
    const res = await acceptInviteAsAgent({ bridgeUrl: 'https://bridge.example/', inviteCode: 'minv_code', agentLabel: 'Mi Muse', credentialsFile: credFile, fetchImpl: fakeFetch });
    const sent = seen[0].body;
    assert.equal(sent.invite_code, 'minv_code');
    assert.match(sent.agent_fingerprint, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    assert.match(sent.agent_token, /^mtok_/);
    assert.equal(res.binding_id, 'mtb_77');
    assert.equal(res.terminal_fingerprint, 'TERM-7777');
    assert.equal(fs.statSync(credFile).mode & 0o777, 0o600);
    assert.equal(loadMuseAgentCredentials(credFile).agent_token, sent.agent_token);

    const before = await fetchInviteStatusAsAgent({ credentialsFile: credFile, fetchImpl: fakeFetch });
    assert.equal(before.status, 'awaiting_confirm');
    confirmed = true;
    const after = await fetchInviteStatusAsAgent({ credentialsFile: credFile, fetchImpl: fakeFetch });
    assert.equal(after.active, true);
    assert.equal(after.agent_fingerprint, sent.agent_fingerprint);
    await assert.rejects(() => fetchInviteStatusAsAgent({ credentialsFile: path.join(tmp, 'no-existe.json'), fetchImpl: fakeFetch }), /muse-agent accept/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE MUSE WAITER/UX: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
