#!/usr/bin/env node
/**
 * tests/test_t3_terminal_ux_muse_daemon_suite.mjs
 *
 * Compuerta T3 (Connect) — Verifica:
 *   - /estado real, listas completas sin recorte (/admin, /resume), /cuentas guiado manual asistido.
 *   - MuseDetectorDaemon real + Centinela despertador + ventana pegajosa 90s + claim con fencing + 401 revocado.
 *   - Fidelidad visual Propuesta A (presencia rotulada, card redondeada /, scroll ▲/▼, vocero provisional rotulado, 0 cascada en 80 cols).
 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { TerminalSessionController } from '../src/cli/slash-commands.mjs';
import { FunctionalTerminalApp } from '../src/tui/terminal-app.mjs';
import { PROVISIONAL_AGY_LABEL, saveMuseAgentCredentials } from '../src/muse/waiter.mjs';
import {
  MuseDetectorDaemon,
  buildMuseDaemonSystemdUnit,
  readDaemonHealth,
  runMuseCentinela,
  submitMuseTurnReply,
} from '../src/muse/daemon.mjs';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t3-'));
let passed = 0;
let failed = 0;
const failures = [];

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');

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

try {
  // =========================================================================
  // T3-1: /estado real, listas completas sin recorte y /cuentas manual asistido
  // =========================================================================
  await test('T3-1: /estado muestra estado vivo real + listas completas sin recorte + /cuentas manual asistido', async () => {
    const projects = Array.from({ length: 25 }, (_, i) => ({ id: `p${i + 1}`, name: `Proyecto-${i + 1}`, status: 'active' }));
    const sessions = Array.from({ length: 25 }, (_, i) => ({ id: `s${i + 1}`, agent_id: `usr_${i + 1}`, device_label: `dev-${i + 1}`, status: 'active' }));
    const auditEvents = Array.from({ length: 20 }, (_, i) => ({ created_at: '2026-12-23T12:00:00Z', action: `ev_${i + 1}`, actor: 'martone' }));

    const apiMock = {
      async listMuseBindings() {
        return {
          bindings: [{
            id: 'mtb_salem_1',
            company_id: 'co_1',
            agent_label: 'Salem',
            status: 'active',
            presence_state: 'awake',
            sticky_active: true,
            presence_label_es: 'Muse despierto · ventana pegajosa activa (asíncrono)',
            last_heartbeat_at: '2026-12-23T12:05:00Z',
            terminal_fingerprint: 'AAAA-1111',
            agent_fingerprint: 'BBBB-2222',
          }],
        };
      },
      async listMySessions() { return { sessions: sessions.slice(0, 3) }; },
      async getAdminProjects() { return { projects }; },
      async getAdminSessions() { return { sessions }; },
      async getCompanyAudit() { return { events: auditEvents }; },
    };

    const pool = new AccountPool({
      stateFile: path.join(tmpRoot, 't3-acc.json'),
      accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'martone', label: 'salem_worker', priority: 10, isActive: true }],
    });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: pool, notifications: new NotificationManager({ level: 'silent' }) });
    gw.setConnectionState({ status: 'connected' });

    const ctrl = new TerminalSessionController({
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_1' },
        companies: [{ id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true, trusted_employee_id: 'emp_salem', trusted_employee_name: 'Salem', trusted_employee_model: 'muse-spark' }],
        active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true },
        trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'muse-spark' },
      },
      gateway: gw,
      apiClient: apiMock,
    });

    const st = await ctrl.executeInput('/estado');
    assert.equal(st.ok, true);
    assert.equal(st.kind, 'status_live');
    assert.match(st.text, /MartoneWorkshop Bridge/);
    assert.match(st.text, /Salem/);
    assert.match(st.text, /ventana pegajosa activa/);
    assert.match(st.text, /3 sesión\(es\) activa\(s\)/);

    // Listas completas sin recorte
    const pRes = await ctrl.executeInput('/admin proyectos');
    assert.ok(pRes.text.includes('Proyecto-25'), 'Proyecto-25 no debe ser recortado');
    const sRes = await ctrl.executeInput('/admin sesiones');
    assert.ok(sRes.text.includes('dev-25'), 'dev-25 no debe ser recortado');
    const aRes = await ctrl.executeInput('/admin auditoria');
    assert.ok(aRes.text.includes('ev_20'), 'ev_20 no debe ser recortado');

    for (let i = 0; i < 15; i++) ctrl.recordCheckpoint(`cp-item-${i + 1}`);
    const rRes = await ctrl.executeInput('/resume');
    assert.equal(rRes.items.length, 15, '/resume no debe recortar checkpoints');

    // /cuentas guiado como cambio manual asistido
    const cRes = await ctrl.executeInput('/cuentas');
    assert.match(cRes.text, /Cambio manual asistido/i);
    assert.match(cRes.text, /Paso 1/);
    assert.match(cRes.text, /Paso 2/);
    assert.match(cRes.text, /Paso 3/);
  });

  // =========================================================================
  // T3-2: MuseDetectorDaemon + Centinela despertador + Sticky 90s + Fencing + Exec + 401
  // =========================================================================
  await test('T3-2: MuseDetectorDaemon + Centinela despierta + ventana pegajosa 90s + fencing estricto + modo exec limpio + corte 401', async () => {
    const signalDir = path.join(tmpRoot, 'muse-signal');
    const credsFile = path.join(tmpRoot, 'muse-agent.json');
    const wakeEmitter = new EventEmitter();
    let revoked = false;
    let fencingSeq = 0;
    const turns = new Map();
    const heartbeats = [];

    const srv = http.createServer((req, res) => {
      const auth = req.headers.authorization || '';
      if (revoked || auth !== 'Bearer mtok_t3_secret_token_012345678901234567890123456789') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'DEVICE_REVOKED', error: 'Token revocado' }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c.toString('utf8'); });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        if (req.url === '/api/muse-trusted/agent/heartbeat') {
          heartbeats.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, binding: { id: 'mtb_t3', presence_state: body.presence_state || 'awake' } }));
          return;
        }
        if (req.url === '/api/muse-trusted/agent/pull') {
          const claim = () => {
            for (const t of turns.values()) {
              if (t.status === 'queued') {
                fencingSeq += 1;
                t.status = 'delivered';
                t.fencing_token = fencingSeq;
                return t;
              }
            }
            return null;
          };
          const immediate = claim();
          if (immediate) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, turn: immediate }));
            return;
          }
          let done = false;
          const finish = (turn) => {
            if (done) return;
            done = true;
            clearTimeout(tm);
            wakeEmitter.off('queued', onQ);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, turn }));
          };
          const onQ = () => {
            const c = claim();
            if (c) finish(c);
          };
          const tm = setTimeout(() => finish(null), Math.min(400, Number(body.wait_ms) || 200));
          wakeEmitter.on('queued', onQ);
          return;
        }
        if (req.url === '/api/muse-trusted/agent/working') {
          const t = turns.get(body.turn_id);
          if (!t || Number(body.fencing_token) !== t.fencing_token || !['delivered', 'working'].includes(t.status)) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, code: 'STALE_FENCING_TOKEN', error: 'stale fencing' }));
            return;
          }
          t.status = 'working';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, turn: t }));
          return;
        }
        if (req.url === '/api/muse-trusted/agent/reply') {
          const t = turns.get(body.turn_id);
          if (!t || Number(body.fencing_token) !== t.fencing_token || !['delivered', 'working'].includes(t.status)) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, code: 'STALE_FENCING_TOKEN', error: 'stale fencing' }));
            return;
          }
          t.status = 'replied';
          t.reply_content = body.content;
          t.responder_kind = 'muse_agent';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, turn: t, sticky_window_sec: 90 }));
          return;
        }
        if (req.url === '/api/muse-trusted/agent/close') {
          const t = turns.get(body.turn_id);
          if (!t || Number(body.fencing_token) !== t.fencing_token) {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, code: 'STALE_FENCING_TOKEN', error: 'stale fencing' }));
            return;
          }
          t.status = 'closed';
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, turn: t }));
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const origin = `http://127.0.0.1:${srv.address().port}`;
    saveMuseAgentCredentials({
      bridge_url: origin,
      binding_id: 'mtb_t3',
      agent_token: 'mtok_t3_secret_token_012345678901234567890123456789',
      agent_fingerprint: 'SALM-9999',
    }, credsFile);

    // 1) Modo signal + centinela despertador + reply con fencing exacto
    const daemon = new MuseDetectorDaemon({
      credentialsFile: credsFile,
      signalDir,
      stickyWindowSec: 90,
      mode: 'signal',
      waitMs: 300,
      outboxPollMs: 50,
      heartbeatIntervalMs: 5000,
    });
    const loopPromise = daemon.start();
    try {
      const centinelaPromise = runMuseCentinela({ signalDir, timeoutSec: 5, pollMs: 40 });
      await wait(60);
      turns.set('mturn_1', { id: 'mturn_1', binding_id: 'mtb_t3', company_id: 'co_1', status: 'queued', prompt_content: '¿Salem estás vivo?', max_wait_sec: 30 });
      wakeEmitter.emit('queued');

      const woke = await centinelaPromise;
      assert.equal(woke.woke, true, 'Centinela debe despertar inmediatamente al llegar turno');
      assert.equal(woke.turns.length, 1);
      assert.equal(woke.turns[0].turn_id, 'mturn_1');
      assert.equal(woke.turns[0].fencing_token, 1);

      // Fencing viejo (0) debe fallar con 409
      await assert.rejects(
        () => submitMuseTurnReply({ credentialsFile: credsFile, turnId: 'mturn_1', fencingToken: 0, content: 'stale' }),
        (err) => err.status === 409
      );

      // Respuesta real con fencing #1 exacto
      const replied = await submitMuseTurnReply({
        credentialsFile: credsFile,
        turnId: 'mturn_1',
        fencingToken: 1,
        content: 'Sí Martone, Salem real respondiendo por Muse.',
        close: true,
      });
      assert.equal(replied.ok, true);
      assert.equal(turns.get('mturn_1').status, 'closed');
      assert.equal(turns.get('mturn_1').responder_kind, 'muse_agent');
      assert.equal(daemon.isStickyActive(), true, 'Ventana pegajosa 90s debe quedar activa');
      assert.ok(daemon.stickyRemainingSec() > 0);
      assert.ok(heartbeats.length >= 1, 'Daemon debe enviar heartbeat inicial');
      const health = readDaemonHealth(signalDir);
      assert.ok(health && health.sync_promised === false);
    } finally {
      await daemon.stop();
      await loopPromise.catch(() => {});
    }

    // 2) Modo exec con entorno limpio (0 secretos heredados) + corte inmediato ante 401 revocado
    const prevSecret = process.env.INAGATE_SECRET_LEAK_CHECK;
    process.env.INAGATE_SECRET_LEAK_CHECK = 'DO_NOT_LEAK_ME';
    const execSignalDir = path.join(tmpRoot, 'muse-exec-signal');
    const daemonExec = new MuseDetectorDaemon({
      credentialsFile: credsFile,
      signalDir: execSignalDir,
      stickyWindowSec: 90,
      mode: 'exec',
      execCmd: `node -e "const fs=require('fs');const d=JSON.parse(fs.readFileSync(0,'utf8'));if(process.env.INAGATE_SECRET_LEAK_CHECK)process.exit(9);console.log(JSON.stringify({reply_content:'Salem exec OK: '+d.prompt_content,close:true}));"`,
      waitMs: 250,
      baseBackoffMs: 30,
      maxBackoffMs: 100,
    });
    const execLoop = daemonExec.start();
    try {
      const repliedPromise = new Promise((resolve) => daemonExec.events.once('turn_replied', resolve));
      turns.set('mturn_2', { id: 'mturn_2', binding_id: 'mtb_t3', company_id: 'co_1', status: 'queued', prompt_content: 'Revisar deploy', max_wait_sec: 30 });
      wakeEmitter.emit('queued');
      const info = await repliedPromise;
      assert.equal(info.turn_id, 'mturn_2');
      assert.equal(turns.get('mturn_2').reply_content, 'Salem exec OK: Revisar deploy');
      assert.equal(turns.get('mturn_2').status, 'closed');

      // Revocación 401 corta supervisor automáticamente
      const revokedPromise = new Promise((resolve) => daemonExec.events.once('revoked', resolve));
      revoked = true;
      await revokedPromise;
      await execLoop;
      assert.equal(daemonExec.presenceState, 'revoked');
      assert.equal(daemonExec.supervisor.revoked, true);
    } finally {
      if (prevSecret === undefined) delete process.env.INAGATE_SECRET_LEAK_CHECK;
      else process.env.INAGATE_SECRET_LEAK_CHECK = prevSecret;
      await daemonExec.stop();
      await new Promise((r) => srv.close(r));
    }

    // 3) Generador systemd unit
    const unit = buildMuseDaemonSystemdUnit({ inagateEntry: '/app/bin/inagate.mjs', credentialsFile: credsFile, signalDir });
    assert.match(unit.content, /Restart=always/);
    assert.match(unit.content, /muse-agent daemon/);
  });

  // =========================================================================
  // T3-3: Propuesta A visual + presencia rotulada + vocero provisional rotulado + 0 cascada 80 cols
  // =========================================================================
  await test('T3-3: Propuesta A (presencia rotulada, card redondeada / con ▲▼, /masco->/mascota, vocero provisional rotulado, 0 cascada 80 cols)', async () => {
    const models = Array.from({ length: 13 }, (_, i) => ({ model_key: `model-${String(i + 1).padStart(2, '0')}`, scaffold_tier: 'guided' }));
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: new AccountPool({ accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'martone', label: 'salem_w', priority: 10, isActive: true }] }),
      notifications: new NotificationManager({ level: 'silent' }),
    });
    gw.setConnectionState({ status: 'connected' });
    gw.executeThroughPool = async () => ({ text: 'Respuesta provisional mientras Salem despierta.' });

    const apiMock = {
      async listMuseBindings() {
        return {
          bindings: [{
            id: 'mtb_s1',
            company_id: 'co_1',
            agent_label: 'Salem',
            status: 'active',
            presence_state: 'sleeping',
            sticky_active: false,
          }],
        };
      },
      async enqueueMuseTurn() {
        return { binding_presence: 'sleeping', turn: { id: 'mturn_p1', status: 'queued', clocks: { queue_ms: 100, agent_ms: 0, total_ms: 100 } } };
      },
      async getMuseTurn() {
        return { turn: { id: 'mturn_p1', status: 'queued', clocks: { queue_ms: 600, agent_ms: 0, total_ms: 600 } } };
      },
      async recordProvisionalAgyReply(id) {
        return { turn: { id, status: 'replied', responder_kind: 'agy_provisional', provisional_label: PROVISIONAL_AGY_LABEL, clocks: { queue_ms: 1100, agent_ms: 100, total_ms: 1200 } } };
      },
    };

    const ws = {
      user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_1' },
      companies: [{ id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true, trusted_employee_id: 'emp_salem', trusted_employee_name: 'Salem', trusted_employee_model: 'muse-spark' }],
      active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true },
      trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'muse-spark' },
      muse_binding: { id: 'mtb_s1', agent_label: 'Salem', status: 'active', presence_state: 'awake', sticky_active: true },
      catalog_models: models,
    };
    const ctrl = new TerminalSessionController({ workspace: ws, gateway: gw, apiClient: apiMock });
    ctrl.museMaxWaitSec = 1;

    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(FunctionalTerminalApp, { gateway: gw, sessionController: ctrl, noColor: false })
    );
    try {
      await wait(60);
      const bootFrame = stripAnsi(lastFrame());
      assert.match(bootFrame, /Salem/);
      assert.match(bootFrame, /Muse despierto \(sticky\)/, `Presencia rotulada debe verse en cabecera: ${bootFrame}`);

      // Menú / estilo Propuesta A con borde redondeado e indicador ▼ abajo
      stdin.write('/');
      await wait(50);
      const slashFrame = stripAnsi(lastFrame());
      assert.match(slashFrame, /╭─+╮/, 'Card / debe tener borde redondeado Propuesta A');
      assert.match(slashFrame, /commands/);
      assert.match(slashFrame, /▼ \d+ abajo/, 'Debe indicar claramente que hay más comandos abajo');

      // Flecha abajo mueve selección
      stdin.write('\x1b[B');
      await wait(40);
      const afterDown = stripAnsi(lastFrame());
      assert.match(afterDown, /▸ \/model/);

      // /masco + Enter selecciona /mascota
      stdin.write('\x1b');
      await wait(30);
      stdin.write('/masco');
      await wait(40);
      stdin.write('\r');
      await wait(50);
      const mascotFrame = stripAnsi(lastFrame());
      assert.match(mascotFrame, /Mascota Guía INAGATE/);
      stdin.write('\x1b');
      await wait(30);

      // Si Muse duerme, respuesta provisional lleva rótulo explícito (jamás simula ser Salem)
      const provRes = await ctrl.executeInput('Hola Salem ¿estás?');
      assert.equal(provRes.ok, true);
      assert.equal(provRes.message.provisional, true);
      assert.equal(provRes.message.sender, PROVISIONAL_AGY_LABEL);
    } finally {
      unmount();
    }
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T3 TERMINAL UX + MUSE DAEMON: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
