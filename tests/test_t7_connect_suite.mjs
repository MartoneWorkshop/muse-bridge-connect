#!/usr/bin/env node
/**
 * tests/test_t7_connect_suite.mjs — Suite integral Tanda 7 (Pasos 065-077) para inagate-bridge-connect v2.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { ERROR_CODES, GatewayError } from '../src/errors.mjs';
import {
  assertOriginMatches,
  assertSafeLoopbackBind,
  isLoopbackHost,
  isWildcardHost,
  normalizeBindAddress,
} from '../src/gateway/net-guard.mjs';
import { CredentialStore, assertOwnerOnly } from '../src/credentials/store.mjs';
import {
  CredentialProxy,
  auditSandboxEnv,
  scrubbedParentEnv,
  sdkEnvironmentOverlay,
} from '../src/gateway/credential-proxy.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import {
  buildOptInServiceSpec,
  clearGatewayState,
  getGatewayStatus,
  stopGatewayByState,
  writeGatewayState,
} from '../src/gateway/lifecycle.mjs';
import {
  BRIDGE_CREDENTIAL_KEY,
  revokePairedDevice,
  runDeviceLoginFlow,
} from '../src/auth/device-flow.mjs';
import {
  ProviderAdapter,
  buildListingUrl,
  disposeChildProcessGroup,
  enforceAdapterStreamContract,
} from '../src/adapters/base.mjs';
import { AdapterRegistry } from '../src/adapters/registry.mjs';
import { AntigravityAdapter } from '../src/adapters/antigravity.mjs';
import { AnthropicAdapter } from '../src/adapters/anthropic.mjs';
import { OpenAIAdapter } from '../src/adapters/openai.mjs';
import { GeminiApiAdapter } from '../src/adapters/gemini-api.mjs';
import { GenericOpenAICompatAdapter } from '../src/adapters/openai-compat.mjs';
import { GatewayTuiApp } from '../src/tui/app.mjs';
import {
  MAX_EVENT_BYTES,
  MAX_STRING_BYTES,
  boundString,
  runDoctor,
  serializeBoundedEvent,
} from '../src/cli/doctor.mjs';
import { attachPlainReporter } from '../src/cli/plain.mjs';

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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t7-test-'));

try {
  // =========================================================================
  // PASO 065: NetGuard & Local Gateway loopback + UNIX IPC
  // =========================================================================
  await test('065: net-guard rechaza wildcards (0.0.0.0, ::, ::ffff:0.0.0.0) y no-loopback', () => {
    for (const bad of ['0.0.0.0', '::', '::ffff:0.0.0.0', '*', '192.168.1.50', '::127.0.0.1']) {
      assert.throws(() => assertSafeLoopbackBind(bad), (err) => err instanceof GatewayError);
    }
    assert.equal(isWildcardHost('0.0.0.0'), true);
    assert.equal(isWildcardHost('::ffff:0.0.0.0'), true);
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('::0.0.0.1'), true);
    assert.equal(isLoopbackHost('::ffff:127.0.0.1'), true);
    assert.equal(normalizeBindAddress('::ffff:127.0.0.1'), '127.0.0.1');
    assert.equal(normalizeBindAddress('::0.0.0.1'), '::1');
  });

  await test('065/066: LocalGatewayServer levanta <1s en loopback + UNIX socket 0600, auth control y apaga sin huérfanos', async () => {
    const t0 = Date.now();
    const ipcPath = path.join(tmpRoot, 'gw.sock');
    const stateFile = path.join(tmpRoot, 'gateway.state.json');
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, ipcPath });
    const started = await gw.start();
    const bootMs = Date.now() - t0;
    assert.ok(bootMs < 1000, `Arranque excedió 1s: ${bootMs}ms`);
    assert.ok(started.origin.startsWith('http://127.0.0.1:'));
    assert.equal(fs.statSync(ipcPath).mode & 0o777, 0o600);

    writeGatewayState({
      pid: process.pid,
      host: gw.host,
      port: started.port,
      origin: started.origin,
      ipcPath,
      controlToken: started.controlToken,
    }, stateFile);

    const status = await getGatewayStatus({ stateFile });
    assert.equal(status.running, true);
    assert.equal(status.health.ok, true);

    const unauth = await fetch(`${started.origin}/api/state`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers.get('cache-control'), 'no-store');

    const auth = await fetch(`${started.origin}/api/state`, {
      headers: { 'X-Inagate-Control-Token': started.controlToken },
    });
    assert.equal(auth.status, 200);
    const snap = await auth.json();
    assert.equal(snap.ok, true);

    await gw.stop();
    clearGatewayState(stateFile);
    assert.equal(gw.isRunning, false);
    assert.equal(gw.openSocketCount, 0);
    assert.equal(fs.existsSync(ipcPath), false);
    assert.equal(fs.existsSync(stateFile), false);
  });

  await test('066: cero autostart del SO por defecto; service install exige --opt-in', () => {
    assert.throws(
      () => buildOptInServiceSpec({ optIn: false }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.UNSUPPORTED_OPTION
    );
    const linuxSpec = buildOptInServiceSpec({ optIn: true, platform: 'linux', homeDir: tmpRoot });
    assert.ok(linuxSpec.filePath.endsWith('inagate-gateway.service'));
    assert.ok(linuxSpec.content.includes('--plain'));
    const macSpec = buildOptInServiceSpec({ optIn: true, platform: 'darwin', homeDir: tmpRoot });
    assert.ok(macSpec.filePath.endsWith('com.inagate.gateway.plist'));
  });

  // =========================================================================
  // PASO 074: CredentialStore 0600 fail-closed + CredentialProxy env=0 secrets
  // =========================================================================
  await test('074: CredentialStore cifra en reposo AES-256-GCM, describe() enmascara y rechaza 0644 ANTES de leer', () => {
    const storeFile = path.join(tmpRoot, 'creds.enc');
    const store = new CredentialStore({ filename: storeFile });
    const rawKey = 'sk-ant-api03-SUPERSECRETKEYVALUE99887766';
    const desc = store.set('anthropic/acc1', { kind: 'api-key', provider: 'anthropic', owner_id: 'martone', apiKey: rawKey });
    assert.equal(desc.masked.includes('SUPERSECRET'), false);
    assert.equal(typeof desc.fingerprint, 'string');
    assert.equal(fs.statSync(storeFile).mode & 0o777, 0o600);

    // El archivo en disco jamás contiene el secreto en claro
    const diskText = fs.readFileSync(storeFile, 'utf8');
    assert.equal(diskText.includes(rawKey), false);
    assert.equal(store.resolve('anthropic/acc1').apiKey, rawKey);

    // Permisos inseguros 0644 deben fallar fail-closed ANTES de leer
    fs.chmodSync(storeFile, 0o644);
    assert.throws(
      () => store.resolve('anthropic/acc1'),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.CREDENTIAL_PERMISSIONS_UNSAFE
    );
    assert.throws(
      () => assertOwnerOnly(storeFile),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.CREDENTIAL_PERMISSIONS_UNSAFE
    );
    fs.chmodSync(storeFile, 0o600);
    assert.equal(store.resolve('anthropic/acc1').apiKey, rawKey);
  });

  await test('074: Prueba real de subproceso — `env` dentro del agente devuelve 0 API keys / tokens maestros / DB URLs', () => {
    const storeFile = path.join(tmpRoot, 'proxy-creds.enc');
    const store = new CredentialStore({ filename: storeFile });
    store.set('openai/acc1', { kind: 'api-key', provider: 'openai', owner_id: 'martone', apiKey: 'sk-openai-real-secret-999' });

    const pollutedParent = {
      ...process.env,
      ANTHROPIC_API_KEY: 'sk-ant-leak-test',
      OPENAI_API_KEY: 'sk-oai-leak-test',
      GEMINI_API_KEY: 'AIza-leak-test',
      DATABASE_URL: 'postgres://bridge_app:supersecret@localhost/prod',
      PGPASSWORD: 'pg-secret-password',
      BRIDGE_TOKEN: 'bridge-master-token',
      INAGATE_SECRET_SIGNING: 'hmac-secret-value',
    };

    const proxy = new CredentialProxy({
      credentialStore: store,
      allowedOrigins: ['https://api.openai.com'],
    });
    const session = proxy.mintTaskSession({
      taskId: 'tsk_sandbox_proof',
      ownerId: 'martone',
      credentialKey: 'openai/acc1',
    });
    const sandboxEnv = proxy.buildSandboxEnv({
      gatewayUrl: 'http://127.0.0.1:41234',
      sessionId: session.sessionId,
      baseEnv: pollutedParent,
    });

    // Ejecutar subproceso real inspeccionando su propio process.env
    const childStdout = execFileSync(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
      env: sandboxEnv,
      encoding: 'utf8',
    });
    const childEnv = JSON.parse(childStdout);
    const audit = auditSandboxEnv(childEnv);
    assert.equal(audit.clean, true, `Fugas detectadas en sandbox: ${audit.leaks.join(', ')}`);
    for (const forbidden of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DATABASE_URL', 'PGPASSWORD', 'BRIDGE_TOKEN', 'INAGATE_SECRET_SIGNING']) {
      assert.equal(childEnv[forbidden], undefined, `Variable prohibida filtrada al sandbox: ${forbidden}`);
    }
    assert.equal(childEnv.INAGATE_GATEWAY_URL, 'http://127.0.0.1:41234');
    assert.equal(childEnv.INAGATE_PROXY_SESSION, session.sessionId);

    // Verificar tombstones en sdkEnvironmentOverlay
    const overlay = sdkEnvironmentOverlay({ SAFE_VAR: '1' }, pollutedParent);
    assert.equal(overlay.ANTHROPIC_API_KEY, undefined);
    assert.equal('ANTHROPIC_API_KEY' in overlay, true);
    assert.equal(overlay.SAFE_VAR, '1');
  });

  await test('074: CredentialProxy inyecta credencial real en origin autorizado y bloquea origin ajeno / user:pass@host / sesión revocada', async () => {
    const store = new CredentialStore({ filename: path.join(tmpRoot, 'proxy-outbound.enc') });
    store.set('anthropic/acc1', { kind: 'api-key', provider: 'anthropic', owner_id: 'martone', apiKey: 'sk-ant-real-xyz' });

    let capturedHeaders = null;
    const mockFetch = async (_url, opts) => {
      capturedHeaders = opts.headers;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const proxy = new CredentialProxy({
      credentialStore: store,
      allowedOrigins: ['https://api.anthropic.com'],
      fetchFn: mockFetch,
    });
    const sess = proxy.mintTaskSession({ taskId: 'tsk_1', ownerId: 'martone', credentialKey: 'anthropic/acc1' });

    const res = await proxy.proxyOutbound({
      sessionId: sess.sessionId,
      url: 'https://api.anthropic.com/v1/messages',
      headerStyle: 'anthropic',
      headers: { 'x-api-key': 'spoofed-by-agent', 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    assert.equal(capturedHeaders['x-api-key'], 'sk-ant-real-xyz');
    assert.equal(capturedHeaders['anthropic-version'], '2023-06-01');

    // Origin no permitido
    await assert.rejects(
      () => proxy.proxyOutbound({ sessionId: sess.sessionId, url: 'https://evil.example.com/steal' }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.GATEWAY_ORIGIN_MISMATCH
    );
    // Credenciales embebidas en URL
    assert.throws(
      () => assertOriginMatches('https://user:pass@api.anthropic.com/v1/messages', ['https://api.anthropic.com']),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.GATEWAY_EMBEDDED_CREDENTIALS_URL
    );
    // Revocación síncrona
    proxy.revokeTaskSession(sess.sessionId);
    await assert.rejects(
      () => proxy.proxyOutbound({ sessionId: sess.sessionId, url: 'https://api.anthropic.com/v1/messages' }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.TASK_TOKEN_INVALID
    );
  });

  // =========================================================================
  // PASO 067: Device Flow RFC 8628 (cero tokens en URL, polling, persistencia 0600, revocación)
  // =========================================================================
  await test('067: Device Flow completo sin tokens en URL + almacenamiento 0600 + revocación síncrona', async () => {
    let pollCount = 0;
    let revokedDeviceId = null;
    const mockFetch = async (url, opts = {}) => {
      const u = String(url);
      if (u.endsWith('/api/auth/device/start')) {
        return new Response(JSON.stringify({
          ok: true,
          device_code: 'dvc_mock_secret_1234567890abcdef',
          user_code: 'ABCD-2345',
          verification_uri: 'https://bridge.martoneworkshop.com/device',
          expires_in: 300,
          interval: 1,
        }), { status: 201 });
      }
      if (u.endsWith('/api/auth/device/poll')) {
        pollCount++;
        const body = JSON.parse(opts.body);
        assert.equal(body.device_code, 'dvc_mock_secret_1234567890abcdef');
        if (pollCount === 1) {
          return new Response(JSON.stringify({ ok: false, status: 'pending', error: 'authorization_pending' }), { status: 202 });
        }
        return new Response(JSON.stringify({
          ok: true,
          status: 'approved',
          device_id: 'dev_test_001',
          device_label: 'workstation',
          access_token: 'at_mock_device_token_123',
          refresh_token: 'rt_mock_device_token_456',
          expires_in: 3600,
          agent: { id: 'martone', name: 'Martone', role: 'admin' },
        }), { status: 200 });
      }
      if (u.endsWith('/api/auth/device/revoke')) {
        const body = JSON.parse(opts.body);
        revokedDeviceId = body.device_id;
        return new Response(JSON.stringify({ ok: true, device: { id: body.device_id, status: 'revoked' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const store = new CredentialStore({ filename: path.join(tmpRoot, 'device-creds.enc') });
    let promptSeen = null;
    const res = await runDeviceLoginFlow({
      bridgeUrl: 'https://bridge.martoneworkshop.com',
      credentialStore: store,
      pollIntervalMs: 10,
      fetchFn: mockFetch,
      onPrompt: (p) => { promptSeen = p; },
    });
    assert.equal(res.ok, true);
    assert.equal(res.device_id, 'dev_test_001');
    assert.equal(promptSeen.code, 'ABCD-2345');
    assert.equal(promptSeen.url, 'https://bridge.martoneworkshop.com/device');
    assert.equal(store.resolve(BRIDGE_CREDENTIAL_KEY).device_id, 'dev_test_001');

    // Revocar y verificar borrado local
    await revokePairedDevice({
      bridgeUrl: 'https://bridge.martoneworkshop.com',
      accessToken: 'at_mock_device_token_123',
      deviceId: 'dev_test_001',
      credentialStore: store,
      fetchFn: mockFetch,
    });
    assert.equal(revokedDeviceId, 'dev_test_001');
    assert.equal(store.resolve(BRIDGE_CREDENTIAL_KEY), null);

    // URL con token en query string DEBE ser rechazada
    await assert.rejects(
      () => runDeviceLoginFlow({
        bridgeUrl: 'https://bridge.martoneworkshop.com',
        fetchFn: async () => new Response(JSON.stringify({
          ok: true,
          device_code: 'dvc_123',
          user_code: 'ABCD-2345',
          verification_uri: 'https://bridge.martoneworkshop.com/device?token=leaked',
          expires_in: 60,
          interval: 1,
        }), { status: 201 }),
      }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.DEVICE_URL_TOKEN_FORBIDDEN
    );
  });

  // =========================================================================
  // PASOS 068-072: ProviderAdapter contract + 5 concrete adapters
  // =========================================================================
  await test('068: Contrato ProviderAdapter impone usage-antes-de-finish, cero eventos tras finish y UNSUPPORTED_OPTION', async () => {
    const events = [];
    async function* goodStream() {
      yield { type: 'text', text: 'hola' };
      yield { type: 'finish', reason: 'completed' }; // sin usage explícito → wrapper sintetiza usage antes de finish
    }
    for await (const e of enforceAdapterStreamContract(goodStream())) events.push(e);
    assert.deepEqual(events.map((e) => e.type), ['text', 'usage', 'finish']);

    async function* badStream() {
      yield { type: 'usage', usage: { input_tokens: 1, output_tokens: 1 } };
      yield { type: 'finish', reason: 'completed' };
      yield { type: 'text', text: 'ilegal-post-finish' };
    }
    await assert.rejects(async () => {
      for await (const _e of enforceAdapterStreamContract(badStream())) { /* consume */ }
    }, (err) => err instanceof GatewayError && err.code === ERROR_CODES.PROVIDER_STREAM_CONTRACT_VIOLATION);

    const base = new ProviderAdapter({ id: 'dummy', supportedModes: ['api'], supportedEfforts: ['low', 'high'] });
    assert.throws(
      () => base.validateOptions({ effort: 'ultra_invalid' }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.UNSUPPORTED_OPTION
    );
    const reg = new AdapterRegistry().register(base);
    assert.throws(() => reg.register(base), (err) => err instanceof GatewayError && err.code === ERROR_CODES.ADAPTER_DUPLICATE);
  });

  await test('069: AntigravityAdapter detecta agy real, ejecuta bajo sandboxEnv y parsea usage JSON', async () => {
    const adapter = new AntigravityAdapter({
      spawnFn: (_bin, _args, opts) => {
        assert.equal(opts.env.OPENAI_API_KEY, undefined);
        return spawn(process.execPath, ['-e', 'console.log(JSON.stringify({ result: "ok-agy", usage: { input_tokens: 12, output_tokens: 5 } }))'], {
          env: opts.env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      },
    });
    const det = await adapter.detect();
    assert.equal(det.provider, 'antigravity');
    const out = [];
    for await (const ev of adapter.execute({ prompt: 'ping', effort: 'low', sandboxEnv: scrubbedParentEnv(process.env) })) {
      out.push(ev);
    }
    assert.equal(out.find((e) => e.type === 'text').text, 'ok-agy');
    assert.equal(out.find((e) => e.type === 'usage').usage.input_tokens, 12);
    assert.equal(out[out.length - 1].type, 'finish');
  });

  await test('070: AnthropicAdapter funciona en modo CLI stream-json (con tombstones) y modo API /v1/messages + caching', async () => {
    const cliAdapter = new AnthropicAdapter({
      spawnFn: (_bin, _args, opts) => {
        assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
        const ndjson = [
          JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hola-claude-cli' }] } }),
          JSON.stringify({ type: 'result', usage: { input_tokens: 20, output_tokens: 7, cache_read_input_tokens: 10 } }),
        ].join('\n');
        return spawn(process.execPath, ['-e', `process.stdout.write(${JSON.stringify(ndjson)})`], { stdio: ['pipe', 'pipe', 'pipe'] });
      },
    });
    const cliEvents = [];
    for await (const ev of cliAdapter.execute({ mode: 'cli', prompt: 'hi', effort: 'medium' })) cliEvents.push(ev);
    assert.equal(cliEvents.find((e) => e.type === 'text').text, 'hola-claude-cli');
    assert.equal(cliEvents.find((e) => e.type === 'usage').usage.cache_read_tokens, 10);

    let capturedApiBody = null;
    const apiAdapter = new AnthropicAdapter({
      fetchFn: async (_url, opts) => {
        capturedApiBody = JSON.parse(opts.body);
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'hola-claude-api' }],
          usage: { input_tokens: 30, output_tokens: 9, cache_creation_input_tokens: 15 },
          stop_reason: 'end_turn',
        }), { status: 200 });
      },
    });
    const apiEvents = [];
    for await (const ev of apiAdapter.execute({ mode: 'api', apiKey: 'sk-test', system: 'sys', prompt: 'hi', effort: 'low' })) apiEvents.push(ev);
    assert.equal(capturedApiBody.system[0].cache_control.type, 'ephemeral');
    assert.equal(capturedApiBody.output_config.effort, 'low');
    assert.equal(apiEvents.find((e) => e.type === 'text').text, 'hola-claude-api');
  });

  await test('071: OpenAIAdapter funciona en CLI + API Responses y disposeChildProcessGroup limpia procesos sin huérfanos', async () => {
    // Prueba real de terminación de process group
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: process.platform !== 'win32' });
    await disposeChildProcessGroup(sleeper, { graceMs: 400 });
    assert.notEqual(sleeper.exitCode === null && sleeper.signalCode === null, true, 'Proceso hijo siguió vivo tras dispose');

    let capturedPayload = null;
    const oai = new OpenAIAdapter({
      fetchFn: async (_url, opts) => {
        capturedPayload = JSON.parse(opts.body);
        return new Response(JSON.stringify({
          output_text: 'hola-gpt5',
          usage: { input_tokens: 40, output_tokens: 11, input_tokens_details: { cached_tokens: 5 } },
          status: 'completed',
        }), { status: 200 });
      },
    });
    const events = [];
    for await (const ev of oai.execute({ mode: 'api', apiKey: 'sk-oai', model: 'gpt-5', effort: 'high', prompt: 'test' })) events.push(ev);
    assert.equal(capturedPayload.reasoning.effort, 'high');
    assert.equal(events.find((e) => e.type === 'text').text, 'hola-gpt5');
    assert.equal(events.find((e) => e.type === 'usage').usage.cache_read_tokens, 5);
  });

  await test('072: GeminiApiAdapter + GenericOpenAICompatAdapter preservan prefijo baseURL y rechazan /models > límite', async () => {
    assert.equal(buildListingUrl('https://gw.example/openai/v1', 'openai-completions'), 'https://gw.example/openai/v1/models');
    assert.equal(buildListingUrl('https://gw.example/v1', 'anthropic-messages'), 'https://gw.example/v1/models?limit=1000');

    const gem = new GeminiApiAdapter({
      fetchFn: async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'hola-gemini' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 6 },
      }), { status: 200 }),
    });
    const gEvents = [];
    for await (const ev of gem.execute({ apiKey: 'gem-key', prompt: 'hi', effort: 'low' })) gEvents.push(ev);
    assert.equal(gEvents.find((e) => e.type === 'text').text, 'hola-gemini');

    // OpenAI-compat discovery con límite acotado (rechaza respuesta > 1024 bytes en test)
    const compat = new GenericOpenAICompatAdapter({
      baseUrl: 'http://127.0.0.1:11434/custom/v1',
      maxDiscoveryBytes: 1024,
      fetchFn: async (url) => {
        assert.equal(url, 'http://127.0.0.1:11434/custom/v1/models');
        return new Response('x'.repeat(2048), { status: 200, headers: { 'content-length': '2048' } });
      },
    });
    await assert.rejects(
      () => compat.listModels(),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.PROVIDER_RESPONSE_TOO_LARGE
    );
  });

  // =========================================================================
  // PASO 073: AccountPool multi-cuenta, failover 429 <500ms, aislamiento dueño, privacidad
  // =========================================================================
  await test('073: AccountPool rota ante 429 en <500ms, sincroniza PG, aísla dueños y oculta saldos', async () => {
    const pgSyncCalls = [];
    const pool = new AccountPool({
      bridgeUrl: 'http://127.0.0.1:3002',
      getBridgeToken: () => 'bridge_tok_test',
      fetchFn: async (url, opts) => {
        pgSyncCalls.push({ url, body: JSON.parse(opts.body) });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      accounts: [
        { id: 'acc_m1', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', priority: 10 },
        { id: 'acc_m2', provider: 'antigravity', ownerId: 'martone', label: 'martoneworkshop', priority: 20 },
        { id: 'acc_other', provider: 'antigravity', ownerId: 'otro_dueño', label: 'ajena', priority: 1 },
      ],
    });

    const t0 = Date.now();
    const failovers = [];
    const result = await pool.executeWithFailover({
      ownerId: 'martone',
      provider: 'antigravity',
      taskId: 'tsk_429_test',
      onFailover: (ev) => failovers.push(ev),
      runFn: async (acc) => {
        if (acc.id === 'acc_m1') {
          throw new GatewayError(ERROR_CODES.PROVIDER_RATE_LIMIT, '429 Too Many Requests', { status: 429, retryable: true, retryAfterMs: 30_000 });
        }
        return { usedAccount: acc.id, text: 'completado-por-cuenta-2' };
      },
    });
    const totalMs = Date.now() - t0;

    assert.equal(result.usedAccount, 'acc_m2');
    assert.equal(failovers.length, 1);
    assert.equal(failovers[0].fromAccountId, 'acc_m1');
    assert.equal(failovers[0].toAccountId, 'acc_m2');
    assert.ok(failovers[0].failoverMs < 500, `Failover excedió 500ms: ${failovers[0].failoverMs}ms`);
    assert.ok(totalMs < 500, `Latencia total failover excedió 500ms: ${totalMs}ms`);

    // Esperar microtask de sync PG
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(pgSyncCalls.length, 1);
    assert.ok(pgSyncCalls[0].url.endsWith('/api/provider-accounts/acc_m1/cooldown'));

    // Aislamiento estricto por dueño: si acc_m2 también cae, JAMÁS usa acc_other de 'otro_dueño'
    pool.markCooldown('acc_m2', { code: ERROR_CODES.PROVIDER_RATE_LIMIT, retryAfterMs: 60_000 });
    await assert.rejects(
      () => pool.executeWithFailover({ ownerId: 'martone', provider: 'antigravity', runFn: async (acc) => acc.id }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.ALL_ACCOUNTS_COOLDOWN && Boolean(err.detail.earliestRetryAt)
    );

    // Privacidad: snapshot jamás contiene porcentajes ni secretos
    const snapJson = JSON.stringify(pool.getSnapshot());
    assert.equal(/%|quota_pct|remaining_pct|apiKey|access_token/i.test(snapJson), false);
  });

  // =========================================================================
  // PASO 075: TUI interactiva en Ink (React en terminal) — panel vivo + aprobaciones 1 tecla
  // =========================================================================
  await test('075: TUI Ink renderiza 4 paneles vivos, aprueba/rechaza en 1 tecla ([y]/[n]), restaura cuentas ([a]) y sale ([q])', async () => {
    const pool = new AccountPool({
      accounts: [
        { id: 'acc1', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', priority: 10 },
        { id: 'acc2', provider: 'antigravity', ownerId: 'martone', label: 'martoneworkshop', priority: 20 },
      ],
    });
    pool.markCooldown('acc2', { code: ERROR_CODES.PROVIDER_RATE_LIMIT, retryAfterMs: 45_000 });

    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      companyName: 'MartoneWorkshop',
      projectName: 'inagate-bridge',
      accountPool: pool,
    });
    await gw.start();
    gw.setConnectionState({ status: 'connected' });
    gw.trackTask({ id: 'tsk_tui_1', title: 'Auditar PR #42', provider: 'antigravity', status: 'running' });
    const apr1 = gw.enqueueApproval({ id: 'apr_01', employee: 'salem', action: 'git_push', summary: 'Push rama staging' });

    let quitCalled = false;
    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(GatewayTuiApp, {
        gateway: gw,
        onQuit: async () => { quitCalled = true; await gw.stop(); },
      })
    );

    await new Promise((r) => setTimeout(r, 60));
    const frame0 = lastFrame();
    assert.ok(frame0.includes('INAGATE GATEWAY v2'), 'Falta header INAGATE GATEWAY v2');
    assert.ok(frame0.includes('MartoneWorkshop/inagate-bridge'), 'Falta empresa/proyecto');
    assert.ok(frame0.includes('salemworkerai'), 'Falta cuenta 1');
    assert.ok(frame0.includes('martoneworkshop'), 'Falta cuenta 2');
    assert.ok(frame0.includes('apr_01'), 'Falta aprobación pendiente');
    assert.ok(frame0.includes('[y] Aprobar · [n] Rechazar'), 'Falta hint aprobación 1 tecla');

    // Aprobación 1 tecla [y]
    const decisions = [];
    gw.events.on('approval_decision', (ev) => decisions.push(ev.approval));
    stdin.write('y');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].id, apr1.id);
    assert.equal(decisions[0].status, 'approved');
    assert.ok(lastFrame().includes('APROBADA (1 tecla)'));

    // Denegación 1 tecla [n]
    const apr2 = gw.enqueueApproval({ id: 'apr_02', employee: 'cora', action: 'drop_table', summary: 'Acción destructiva' });
    await new Promise((r) => setTimeout(r, 50));
    stdin.write('n');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(decisions.length, 2);
    assert.equal(decisions[1].id, apr2.id);
    assert.equal(decisions[1].status, 'denied');

    // Restaurar cuenta en cooldown con [a]
    stdin.write('a');
    await new Promise((r) => setTimeout(r, 60));
    const acc2After = pool.getSnapshot().find((a) => a.id === 'acc2');
    assert.equal(acc2After.health_status, 'healthy');

    // Salir limpio con [q]
    stdin.write('q');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(quitCalled, true);
    assert.equal(gw.isRunning, false);
    unmount();
  });

  // =========================================================================
  // PASO 076: Doctor --json + --plain NDJSON acotado (8 KiB / 32 KiB)
  // =========================================================================
  await test('076: inagate doctor --json y --plain respetan cotas 8 KiB/32 KiB y exit codes 0/1', async () => {
    const longStr = 'A'.repeat(20_000);
    assert.ok(Buffer.byteLength(boundString(longStr), 'utf8') <= MAX_STRING_BYTES);
    const hugeEvent = serializeBoundedEvent({ type: 'log', message: 'B'.repeat(40_000), extra: 'C'.repeat(40_000) });
    assert.ok(Buffer.byteLength(hugeEvent, 'utf8') <= MAX_EVENT_BYTES);

    const credFile = path.join(tmpRoot, 'doc-creds.enc');
    const store = new CredentialStore({ filename: credFile });
    store.set('openai/test', { kind: 'api-key', provider: 'openai', apiKey: 'sk-123' });

    const okReport = await runDoctor({ credentialStore: store, skipNetwork: true });
    assert.equal(okReport.ok, true);
    assert.equal(okReport.exitCode, 0);

    // Permisos 0644 → doctor falla con exitCode 1
    fs.chmodSync(credFile, 0o644);
    const badReport = await runDoctor({ credentialStore: store, skipNetwork: true });
    assert.equal(badReport.ok, false);
    assert.equal(badReport.exitCode, 1);
    fs.chmodSync(credFile, 0o600);

    // Probar plain reporter NDJSON
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0 });
    const lines = [];
    const detach = attachPlainReporter({
      gateway: gw,
      jsonMode: true,
      stdout: { write: (s) => lines.push(s) },
      stderr: { write: () => {} },
    });
    await gw.start();
    await gw.stop();
    detach();
    assert.ok(lines.length >= 2);
    for (const ln of lines) {
      const parsed = JSON.parse(ln);
      assert.equal(typeof parsed.type, 'string');
    }
  });

  // =========================================================================
  // PASO 077: CLI bin/inagate.mjs ejecutable (--version, doctor --json, stop)
  // =========================================================================
  await test('077: CLI bin/inagate.mjs responde --version, doctor --json y start --plain --once con exit 0', () => {
    const cliPath = path.resolve(new URL('../bin/inagate.mjs', import.meta.url).pathname);
    const env = { ...process.env, INAGATE_HOME: path.join(tmpRoot, 'cli-home') };
    const expectedVer = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    const ver = execFileSync(process.execPath, [cliPath, '--version'], { env, encoding: 'utf8' }).trim();
    assert.equal(ver, expectedVer);

    const docOut = execFileSync(process.execPath, [cliPath, 'doctor', '--json', '--skip-network'], { env, encoding: 'utf8' }).trim();
    const docLines = docOut.split('\n').map((l) => JSON.parse(l));
    const finalEvt = docLines.find((e) => e.type === 'final');
    assert.equal(finalEvt.ok, true);
    assert.equal(finalEvt.exitCode, 0);

    const startOut = execFileSync(process.execPath, [cliPath, 'start', '--plain', '--json', '--no-ipc', '--once'], { env, encoding: 'utf8' }).trim();
    const startLines = startOut.split('\n').map((l) => JSON.parse(l));
    assert.ok(startLines.some((e) => e.type === 'gateway' && e.status === 'running'));
    assert.ok(startLines.some((e) => e.type === 'shutdown'));
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T7 CONNECT: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
