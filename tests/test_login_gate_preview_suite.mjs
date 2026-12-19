#!/usr/bin/env node
/**
 * tests/test_login_gate_preview_suite.mjs — Regresión de login obligatorio + fix HTTP 404 preview/staging:
 *   1. Normalización de URL (`normalizeBridgeUrl` / `buildBridgeUrlCandidates` / `buildCleanWsUrl`).
 *   2. Device Flow contra preview/staging: fallback automático ante HTTP 404 en raíz/`/staging` -> `/preview`,
 *      persistencia de `bridge_url` en `CredentialStore` (`BRIDGE_CREDENTIAL_KEY`), y error claro si 404 total.
 *   3. `BridgeApiClient.bootstrap()` fallback 404 -> `/preview` + detección 401 `GATEWAY_UNAUTHORIZED`.
 *   4. Compuerta de login en `TerminalSessionController`, `FunctionalTerminalApp` y `GatewayTuiApp`:
 *      sin sesión pide login primero y NO muestra empresas ni opciones hasta conectar.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { ERROR_CODES, GatewayError } from '../src/errors.mjs';
import { CredentialStore } from '../src/credentials/store.mjs';
import { BRIDGE_CREDENTIAL_KEY, runDeviceLoginFlow, startDeviceLogin } from '../src/auth/device-flow.mjs';
import { BridgeApiClient } from '../src/bridge-client/api-client.mjs';
import { buildCleanWsUrl } from '../src/bridge-client/protocol.mjs';
import { BridgeWsClient } from '../src/bridge-client/ws-client.mjs';
import { buildBridgeUrlCandidates, normalizeBridgeUrl } from '../src/bridge-client/url.mjs';
import { TerminalSessionController } from '../src/cli/slash-commands.mjs';
import { runDoctor } from '../src/cli/doctor.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { resolveWorkspaceContext } from '../src/workspace/tree.mjs';
import { FunctionalTerminalApp } from '../src/tui/terminal-app.mjs';
import { GatewayTuiApp } from '../src/tui/app.mjs';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-login-preview-'));

try {
  await test('L-1: normalizeBridgeUrl y buildBridgeUrlCandidates manejan /preview, /preview/chat, /staging y WS URL', () => {
    assert.equal(normalizeBridgeUrl('https://bridge.martoneworkshop.com/'), 'https://bridge.martoneworkshop.com');
    assert.equal(normalizeBridgeUrl('https://bridge.martoneworkshop.com/preview/'), 'https://bridge.martoneworkshop.com/preview');
    assert.equal(normalizeBridgeUrl('https://bridge.martoneworkshop.com/preview/chat'), 'https://bridge.martoneworkshop.com/preview');
    assert.equal(normalizeBridgeUrl('https://bridge.martoneworkshop.com/preview/device'), 'https://bridge.martoneworkshop.com/preview');
    assert.equal(normalizeBridgeUrl('https://bridge.martoneworkshop.com/chat'), 'https://bridge.martoneworkshop.com');
    assert.equal(buildCleanWsUrl('https://bridge.martoneworkshop.com/preview/chat'), 'wss://bridge.martoneworkshop.com/preview/ws');

    const rootCands = buildBridgeUrlCandidates('https://bridge.martoneworkshop.com');
    assert.deepEqual(rootCands, [
      'https://bridge.martoneworkshop.com',
      'https://bridge.martoneworkshop.com/preview',
      'https://bridge.martoneworkshop.com/bridge',
    ]);

    const stagingCands = buildBridgeUrlCandidates('https://bridge.martoneworkshop.com/staging');
    assert.equal(stagingCands[0], 'https://bridge.martoneworkshop.com/staging');
    assert.equal(stagingCands[1], 'https://bridge.martoneworkshop.com/preview');
  });

  await test('L-2: Device Flow resuelve HTTP 404 en raíz/staging cayendo a /preview y guarda bridge_url en CredentialStore', async () => {
    const seenUrls = [];
    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      seenUrls.push(u);
      if (u === 'https://bridge.martoneworkshop.com/api/auth/device/start' || u === 'https://bridge.martoneworkshop.com/staging/api/auth/device/start') {
        return new Response('<!doctype html><html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } });
      }
      if (u === 'https://bridge.martoneworkshop.com/preview/api/auth/device/start') {
        return new Response(JSON.stringify({
          ok: true,
          device_code: 'dvc_preview_123',
          user_code: 'PRVW-5678',
          verification_uri: 'https://bridge.martoneworkshop.com/preview/device',
          expires_in: 300,
          interval: 1,
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (u === 'https://bridge.martoneworkshop.com/preview/api/auth/device/poll') {
        const body = JSON.parse(opts.body);
        assert.equal(body.device_code, 'dvc_preview_123');
        return new Response(JSON.stringify({
          ok: true,
          status: 'approved',
          device_id: 'dev_preview_01',
          device_label: 'workstation',
          access_token: 'at_preview_secret',
          refresh_token: 'rt_preview_secret',
          expires_in: 3600,
          agent: { id: 'martone', name: 'Martone', role: 'admin' },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 404 });
    };

    const store = new CredentialStore({ filename: path.join(tmpRoot, 'preview-creds.enc') });
    const res = await runDeviceLoginFlow({
      bridgeUrl: 'https://bridge.martoneworkshop.com',
      credentialStore: store,
      pollIntervalMs: 5,
      fetchFn: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.bridge_url, 'https://bridge.martoneworkshop.com/preview');
    assert.ok(seenUrls.includes('https://bridge.martoneworkshop.com/api/auth/device/start'));
    assert.ok(seenUrls.includes('https://bridge.martoneworkshop.com/preview/api/auth/device/start'));
    assert.ok(seenUrls.includes('https://bridge.martoneworkshop.com/preview/api/auth/device/poll'));

    const stored = store.resolve(BRIDGE_CREDENTIAL_KEY);
    assert.equal(stored.bridge_url, 'https://bridge.martoneworkshop.com/preview');
    assert.equal(stored.access_token, 'at_preview_secret');

    // También desde /staging y /preview/chat
    const startedFromStaging = await startDeviceLogin({
      bridgeUrl: 'https://bridge.martoneworkshop.com/staging',
      fetchFn: mockFetch,
    });
    assert.equal(startedFromStaging.bridge_url, 'https://bridge.martoneworkshop.com/preview');

    const startedFromChat = await startDeviceLogin({
      bridgeUrl: 'https://bridge.martoneworkshop.com/preview/chat',
      fetchFn: mockFetch,
    });
    assert.equal(startedFromChat.bridge_url, 'https://bridge.martoneworkshop.com/preview');

    // Si todos devuelven 404, falla tipado DEVICE_FLOW_FAILED con status 404
    await assert.rejects(
      () => startDeviceLogin({
        bridgeUrl: 'https://bridge.martoneworkshop.com',
        fetchFn: async () => new Response('Not Found', { status: 404 }),
      }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.DEVICE_FLOW_FAILED && err.status === 404 && err.message.includes('/preview')
    );
  });

  await test('L-3: BridgeApiClient.bootstrap resuelve 404 -> /preview y propaga 401 GATEWAY_UNAUTHORIZED', async () => {
    const client = new BridgeApiClient({
      bridgeUrl: 'https://bridge.martoneworkshop.com',
      getToken: () => 'tok_ok',
      fetchFn: async (url) => {
        if (String(url).startsWith('https://bridge.martoneworkshop.com/preview/api/terminal/bootstrap')) {
          return new Response(JSON.stringify({
            ok: true,
            user: { id: 'martone', name: 'Martone', role: 'admin' },
            companies: [{ id: 'co_real', name: 'Martone Studio', is_default: true }],
            active_company: { id: 'co_real', name: 'Martone Studio', is_default: true },
          }), { status: 200 });
        }
        return new Response('404', { status: 404 });
      },
    });
    const boot = await client.bootstrap();
    assert.equal(boot.ok, true);
    assert.equal(client.bridgeUrl, 'https://bridge.martoneworkshop.com/preview');

    const client401 = new BridgeApiClient({
      bridgeUrl: 'https://bridge.martoneworkshop.com',
      getToken: () => 'tok_bad',
      fetchFn: async (url) => {
        if (String(url).startsWith('https://bridge.martoneworkshop.com/preview/api/terminal/bootstrap')) {
          return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
        }
        return new Response('404', { status: 404 });
      },
    });
    await assert.rejects(
      () => client401.bootstrap(),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.GATEWAY_UNAUTHORIZED && err.status === 401
    );
    assert.equal(client401.bridgeUrl, 'https://bridge.martoneworkshop.com/preview');
  });

  await test('L-4: runDoctor usa bridge_url de BRIDGE_CREDENTIAL_KEY y BridgeWsClient acepta getToken', async () => {
    const store = new CredentialStore({ filename: path.join(tmpRoot, 'doc-preview-creds.enc') });
    store.set(BRIDGE_CREDENTIAL_KEY, {
      kind: 'bridge-device-session',
      provider: 'inagate-bridge',
      bridge_url: 'https://bridge.martoneworkshop.com/preview',
      access_token: 'at_1234567890',
      label: 'workstation',
    });
    const seenHealth = [];
    const rep = await runDoctor({
      credentialStore: store,
      fetchFn: async (url) => {
        seenHealth.push(String(url));
        return new Response('{"ok":true}', { status: 200 });
      },
    });
    assert.equal(rep.ok, true);
    assert.ok(seenHealth.includes('https://bridge.martoneworkshop.com/preview/health'));
    const bc = rep.checks.find((c) => c.id === 'bridge_connectivity');
    assert.equal(bc?.status, 'pass');
    assert.ok(bc?.detail.includes('https://bridge.martoneworkshop.com/preview/health'));

    const wsClient = new BridgeWsClient({
      bridgeUrl: 'https://bridge.martoneworkshop.com/preview',
      getToken: () => 'tok_ws_alias',
    });
    assert.equal(await wsClient.getAccessToken(), 'tok_ws_alias');
  });

  await test('L-5: TerminalSessionController con auth_required=true bloquea empresas/opciones hasta updateWorkspace', async () => {
    const ctrl = new TerminalSessionController({
      workspace: {
        auth_required: true,
        companies: [{ id: 'fake', name: 'NO_MOSTRAR' }],
      },
    });
    assert.equal(ctrl.state.auth_required, true);
    assert.equal(ctrl.state.companies.length, 0);
    assert.equal(ctrl.state.active_company, null);

    const cRes = await ctrl.executeInput('/company');
    assert.equal(cRes.ok, false);
    assert.equal(cRes.kind, 'auth_required');

    const chatRes = await ctrl.executeInput('hola');
    assert.equal(chatRes.ok, false);
    assert.equal(chatRes.kind, 'auth_required');

    ctrl.updateWorkspace({
      user: { id: 'martone', name: 'Martone', role: 'admin' },
      companies: [{ id: 'co_real', name: 'Empresa Real', is_default: true, trusted_employee_id: 'emp_1' }],
      active_company: { id: 'co_real', name: 'Empresa Real', is_default: true, trusted_employee_id: 'emp_1' },
      trusted_employee: { id: 'emp_1', name: 'Lia', model_key: 'gemini-4-carbon-low' },
    });
    assert.equal(ctrl.state.auth_required, false);
    const unlocked = await ctrl.executeInput('/company');
    assert.equal(unlocked.kind, 'open_picker');
    assert.equal(unlocked.items[0].id, 'co_real');
  });

  await test('L-6: FunctionalTerminalApp sin sesión pide login primero, oculta empresas/opciones y desbloquea al conectar', async () => {
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    await gw.start();
    const wsCtx = resolveWorkspaceContext({ cwd: tmpRoot });

    let approveLogin;
    let loginCalls = 0;
    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(FunctionalTerminalApp, {
        gateway: gw,
        workspace: { auth_required: true },
        workspaceContext: wsCtx,
        noColor: true,
        authRequired: true,
        autoStartLogin: false,
        bridgeUrl: 'https://bridge.martoneworkshop.com/preview',
        onLogin: ({ onPrompt }) => {
          loginCalls++;
          onPrompt({
            message: 'Abrí la URL e ingresá este código:',
            url: 'https://bridge.martoneworkshop.com/preview/device',
            code: 'ABCD-2345',
          });
          return new Promise((resolve) => {
            approveLogin = resolve;
          });
        },
      })
    );
    await new Promise((r) => setTimeout(r, 40));

    const f0 = lastFrame();
    assert.ok(f0.includes('Login requerido'), 'Debe pedir login primero');
    assert.equal(f0.includes('INAGATE★'), false, 'No debe mostrar empresa falsa antes de conectar');
    assert.equal(f0.includes('sin-confianza'), false, 'No debe mostrar estado/opciones antes de conectar');
    assert.equal(f0.includes('/mascota'), false, 'No debe mostrar opciones antes de conectar');
    assert.equal(f0.includes('/help'), false, 'No debe mostrar barra de comandos antes de conectar');

    // Intentar abrir /company o /model antes de login no hace nada
    stdin.write('/company\r');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(lastFrame().includes('Seleccioná empresa'), false);

    // Pulsar Enter inicia Device Flow y muestra URL + código sin mostrar empresas aún
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(loginCalls, 1);
    const fPrompt = lastFrame();
    assert.ok(fPrompt.includes('https://bridge.martoneworkshop.com/preview/device'));
    assert.ok(fPrompt.includes('ABCD-2345'));
    assert.equal(fPrompt.includes('Empresa Real'), false);

    // Al aprobar y recibir workspace real -> muestra empresa y opciones
    approveLogin({
      ok: true,
      bridgeUrl: 'https://bridge.martoneworkshop.com/preview',
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_real' },
        companies: [{ id: 'co_real', name: 'Empresa Real', is_default: true, trusted_employee_id: 'emp_lia' }],
        active_company: { id: 'co_real', name: 'Empresa Real', is_default: true, trusted_employee_id: 'emp_lia' },
        trusted_employee: { id: 'emp_lia', name: 'Lia', model_key: 'gemini-4-carbon-low' },
        catalog_models: [{ model_key: 'gemini-4-carbon-low' }],
      },
    });
    await new Promise((r) => setTimeout(r, 60));

    const fConnected = lastFrame();
    assert.ok(fConnected.includes('Empresa Real★'), 'Tras conectar debe mostrar la empresa real');
    assert.ok(fConnected.includes('Lia'), 'Tras conectar debe mostrar empleado de confianza');
    assert.ok(fConnected.includes('/help'), 'Tras conectar debe mostrar opciones');

    // Y GatewayTuiApp con authRequired=true tampoco muestra empresas/opciones
    const monitorView = renderInkTest(
      React.createElement(GatewayTuiApp, { gateway: gw, authRequired: true })
    );
    await new Promise((r) => setTimeout(r, 40));
    const mf = monitorView.lastFrame();
    assert.ok(mf.includes('Login requerido'));
    assert.equal(mf.includes('/company'), false);

    monitorView.unmount();
    await gw.stop();
    unmount();
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE LOGIN + PREVIEW 404: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
