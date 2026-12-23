#!/usr/bin/env node
/**
 * tests/test_t1_cli_sessions_approvals_suite.mjs — Regresión T1 en inagate-bridge-connect:
 *   - Auto-renovación y auto-eliminación de credenciales vencidas (`isStoredDeviceSessionExpired`, `refreshDeviceSession`).
 *   - `/aprobar` refresca en vivo, descarta aprobaciones vencidas y enruta `user:<id>`.
 *   - `/cuenta sesiones`, `/cuenta revocar <fam>`, `/cuenta cerrar-otras`.
 *   - Tarjeta inline en `FunctionalTerminalApp` nunca muestra aprobaciones vencidas.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { CredentialStore } from '../src/credentials/store.mjs';
import {
  BRIDGE_CREDENTIAL_KEY,
  isStoredDeviceSessionExpired,
  refreshDeviceSession,
} from '../src/auth/device-flow.mjs';
import { TerminalSessionController } from '../src/cli/slash-commands.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { FunctionalTerminalApp } from '../src/tui/terminal-app.mjs';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`[PASS] ${name}\n`);
  } catch (err) {
    failed++;
    process.stdout.write(`[FAIL] ${name}: ${err?.message || err}\n`);
  }
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t1-cli-'));

try {
  await test('T1-CLI-1: refreshDeviceSession renueva token vigente y borra credencial si refresh expiró (401)', async () => {
    const store = new CredentialStore({ filename: path.join(tmpRoot, 'creds.enc') });
    const expiredSess = {
      kind: 'bridge-device-session',
      provider: 'inagate-bridge',
      bridge_url: 'https://bridge.martoneworkshop.com/preview',
      access_token: 'at_old',
      refresh_token: 'rt_good',
      expires_at: new Date(Date.now() - 120_000).toISOString(),
    };
    store.set(BRIDGE_CREDENTIAL_KEY, expiredSess);
    assert.equal(isStoredDeviceSessionExpired(expiredSess), true);

    const okRef = await refreshDeviceSession({
      bridgeUrl: expiredSess.bridge_url,
      refreshToken: expiredSess.refresh_token,
      credentialStore: store,
      currentSession: expiredSess,
      fetchFn: async () => new Response(JSON.stringify({
        ok: true,
        access_token: 'at_new',
        refresh_token: 'rt_new',
        expires_in: 3600,
      }), { status: 200 }),
    });
    assert.equal(okRef.ok, true);
    assert.equal(store.resolve(BRIDGE_CREDENTIAL_KEY).access_token, 'at_new');
    assert.equal(isStoredDeviceSessionExpired(okRef.session), false);

    // Refresh rechazado por vencido/revocado (401) -> auto-borra credencial local
    const deadRef = await refreshDeviceSession({
      bridgeUrl: expiredSess.bridge_url,
      refreshToken: 'rt_expired',
      credentialStore: store,
      fetchFn: async () => new Response(JSON.stringify({ ok: false, error: 'Refresh token expired.' }), { status: 401 }),
    });
    assert.equal(deadRef.ok, false);
    assert.equal(deadRef.expired, true);
    assert.equal(store.resolve(BRIDGE_CREDENTIAL_KEY), null);
  });

  await test('T1-CLI-2: /aprobar filtra aprobaciones vencidas y enruta user:<id> a decideAdminPendingUser', async () => {
    const calls = [];
    const ctrl = new TerminalSessionController({
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin' },
        companies: [{ id: 'co1', name: 'Empresa 1', is_default: true }],
        active_company: { id: 'co1', name: 'Empresa 1', is_default: true },
        pending_approvals: [
          { id: 'ar_old', employee: 'lia', action: 'tasks.create', risk: 'high', summary: 'Vencida', expires_at: new Date(Date.now() - 60_000).toISOString() },
        ],
      },
      apiClient: {
        listUnifiedApprovals: async () => ({
          ok: true,
          approvals: [
            { id: 'ar_expired', employee: 'lia', action: 'tasks.create', risk: 'high', summary: 'No mostrar', expires_at: new Date(Date.now() - 30_000).toISOString() },
            { id: 'ar_live', employee: 'lia', action: 'tasks.create', risk: 'high', summary: 'Vigente', expires_at: new Date(Date.now() + 600_000).toISOString() },
            { id: 'user:nuevo_u', employee: 'nuevo_u', action: 'user.approve', risk: 'medium', summary: 'Alta pendiente' },
          ],
        }),
        decideAdminPendingUser: async (uid, approve) => {
          calls.push({ kind: 'user', uid, approve });
          return { ok: true };
        },
        decideApproval: async (id, decision) => {
          calls.push({ kind: 'ar', id, decision });
          return { ok: true };
        },
      },
    });

    const listRes = await ctrl.executeInput('/aprobar lista');
    assert.equal(listRes.ok, true);
    assert.equal(listRes.items.some((i) => i.id === 'ar_expired'), false);
    assert.equal(listRes.items.some((i) => i.id === 'ar_old'), false);
    assert.equal(listRes.items.some((i) => i.id === 'ar_live'), true);

    const okUser = await ctrl.executeInput('/aprobar ok user:nuevo_u');
    assert.equal(okUser.ok, true);
    assert.deepEqual(calls[0], { kind: 'user', uid: 'nuevo_u', approve: true });
  });

  await test('T1-CLI-3: /cuenta sesiones, revocar y cerrar-otras operan sobre /api/auth/sessions/mine', async () => {
    const revCalls = [];
    const ctrl = new TerminalSessionController({
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin' },
        companies: [{ id: 'co1', name: 'Empresa 1', is_default: true }],
        active_company: { id: 'co1', name: 'Empresa 1', is_default: true },
      },
      apiClient: {
        listMySessions: async () => ({
          ok: true,
          sessions: [
            { family_id: 'fam_1', session_kind: 'terminal', device_label: 'Laptop Martone' },
          ],
        }),
        revokeMySession: async (fam) => { revCalls.push(['one', fam]); return { ok: true }; },
        revokeOtherSessions: async () => { revCalls.push(['others']); return { ok: true, revoked_count: 2 }; },
      },
    });

    const s1 = await ctrl.executeInput('/cuenta sesiones');
    assert.equal(s1.ok, true);
    assert.ok(s1.text.includes('Laptop Martone'));

    const s2 = await ctrl.executeInput('/cuenta revocar fam_1');
    assert.equal(s2.ok, true);
    assert.deepEqual(revCalls[0], ['one', 'fam_1']);

    const s3 = await ctrl.executeInput('/cuenta cerrar-otras');
    assert.equal(s3.ok, true);
    assert.equal(s3.revoked_count, 2);
  });

  await test('T1-CLI-4: FunctionalTerminalApp nunca muestra tarjeta inline para aprobaciones vencidas', async () => {
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    gw._pendingApprovals.set('ar_exp_inline', {
      id: 'ar_exp_inline',
      employee: 'salem',
      action: 'tasks.create',
      risk: 'high',
      summary: 'APROBACION_VENCIDA_NO_MOSTRAR',
      expires_at: new Date(Date.now() - 60_000).toISOString(),
    });
    const inst = renderInkTest(React.createElement(FunctionalTerminalApp, {
      gateway: gw,
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin' },
        companies: [{ id: 'co1', name: 'Empresa 1', is_default: true }],
        active_company: { id: 'co1', name: 'Empresa 1', is_default: true },
      },
      noColor: true,
    }));
    const out = inst.lastFrame() || '';
    inst.unmount();
    assert.equal(out.includes('APROBACION_VENCIDA_NO_MOSTRAR'), false);
    assert.equal(gw._pendingApprovals.has('ar_exp_inline'), false, 'LocalGatewayServer debe auto-purgar aprobaciones vencidas');
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T1 CLI: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) process.exit(1);
