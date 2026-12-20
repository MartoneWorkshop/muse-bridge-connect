#!/usr/bin/env node
/**
 * tests/test_t8_terminal_redesign_suite.mjs — Suite T8 Rediseñada en inagate-bridge-connect:
 *   - OutputRing (5.000 líneas stdout, corte UTF-8 seguro, tail no-consumidor + spill en disco).
 *   - NotificationManager (`action_only`: 0 falsas alertas en corridas normales, alerta <1s en aprobación/bloqueo).
 *   - Protocolo WS v2 cliente (0 tokens en URL, auth primer mensaje, ready, ack, deduplicación, 4002/4001).
 *   - Comandos `/` completos (Categorización A–E: /company, /company default, /model, /empleados, /mascota,
 *     /aprobar, /tareas detener, /informes, /skills, /bugs, /bug, /canal, /memo, /pins, /buscar, /admin RBAC,
 *     /pausa, /estado, /actividad, /cuotas, /uso, /logs, /help) + fallback claro sin empleado de confianza.
 *   - TUI Ink rediseñada estilo `agy` (chat único, trabajo en vivo con indicador por subagente sin logs,
 *     selector interactivo /company y /model, interrupción de aprobación 1 tecla [y]/[n], fallback banner).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { OutputRing, RunOutputStore, utf8Tail } from '../src/gateway/output-ring.mjs';
import { NotificationManager, buildDesktopNotifyArgs } from '../src/gateway/notifications.mjs';
import { assertNoTokenInWsUrl, buildCleanWsUrl } from '../src/bridge-client/protocol.mjs';
import { SLASH_COMMAND_CATALOG, TerminalSessionController, parseSlashInput } from '../src/cli/slash-commands.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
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

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t8-connect-'));

try {
  // 1. OutputRing + 5.000 líneas stdout + UTF-8 seguro
  await test('081: OutputRing procesa 5.000 líneas stdout en memoria/spill sin corrupción UTF-8 y con tail bajo demanda', () => {
    const t = utf8Tail('áéíóú🚀hola', 6);
    assert.ok(Buffer.byteLength(t.text, 'utf8') <= 6);
    assert.equal(t.text.includes('\uFFFD'), false, 'utf8Tail partió un codepoint UTF-8');

    const store = new RunOutputStore({ spillDir: path.join(tmpDir, 'spills') });
    for (let i = 1; i <= 5000; i++) {
      store.append('run_5k', `[line ${i}] progreso operativo áéíóú número ${i}\n`);
    }
    const ring = store.getOrCreate('run_5k');
    assert.ok(ring.retainedBytes <= 256 * 1024, 'Ring en memoria excedió 256 KiB');
    assert.ok(ring.total > 200_000);

    // Lectura desde byte 0 servida desde spill local (lossy=false, sin perder inicio)
    const firstChunk = store.readTail('run_5k', { fromOffset: 0, maxBytes: 1024 });
    assert.equal(firstChunk.lossy, false);
    assert.ok(firstChunk.chunks[0].text.startsWith('[line 1]'));

    // Lectura no-consumidora de tail final
    const endChunk = store.readTail('run_5k', { fromOffset: ring.total - 512, maxBytes: 1024 });
    assert.ok(endChunk.chunks.map((c) => c.text).join('').includes('[line 5000]'));
    store.settle('run_5k');
    assert.ok(ring.retainedBytes <= 16 * 1024);
  });

  // 2. NotificationManager action_only (0 falsas alertas)
  await test('082: NotificationManager action_only genera 0 falsas alertas en corridas normales y alerta en aprobación/bloqueo', () => {
    const spawned = [];
    const bells = [];
    const nm = new NotificationManager({
      level: 'action_only',
      platform: 'linux',
      spawnFn: (bin, args) => { spawned.push({ bin, args }); return { on: () => {}, unref: () => {} }; },
      bellWriter: (ch) => bells.push(ch),
    });

    // Eventos rutinarios -> 0 alertas
    assert.equal(nm.notify({ id: 'hb1', eventType: 'run.heartbeat', message: 'ok' }).delivered, false);
    assert.equal(nm.notify({ id: 'ms1', eventType: 'run.milestone', message: 'step 2' }).delivered, false);
    assert.equal(spawned.length, 0);
    assert.equal(bells.length, 0);

    // Aprobación pendiente -> alerta instantánea + deduplicación
    const r1 = nm.notify({ id: 'apr_9', eventType: 'approval.requested', title: 'INAGATE', message: 'Push a main', shortcut: '[y]/[n]' });
    assert.equal(r1.delivered, true);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].bin, 'notify-send');
    assert.equal(bells.length, 1);

    // Mismo ID -> deduplicado
    assert.equal(nm.notify({ id: 'apr_9', eventType: 'approval.requested', message: 'dup' }).reason, 'duplicate');
    assert.equal(spawned.length, 1);

    // Nivel silent -> 0 alertas
    nm.setLevel('silent');
    assert.equal(nm.notify({ id: 'apr_10', eventType: 'approval.requested', message: 'muted' }).delivered, false);
    assert.equal(buildDesktopNotifyArgs('darwin', 'T', 'B').bin, 'osascript');
  });

  // 3. Protocolo WS v2 URL limpia
  await test('079: buildCleanWsUrl nunca incluye token en query y assertNoTokenInWsUrl bloquea ?token=', () => {
    const clean = buildCleanWsUrl('https://bridge.martoneworkshop.com/bridge');
    assert.equal(clean, 'wss://bridge.martoneworkshop.com/bridge/ws');
    assert.equal(assertNoTokenInWsUrl(clean), clean);
    assert.throws(() => assertNoTokenInWsUrl('wss://bridge.martoneworkshop.com/ws?token=secret'));
  });

  // 4. Comandos `/` Categorización A–E + Huecos 1–3 + Fallback sin delegación
  await test('T8-Slash: catálogo A–E completo (/company, /model, /empleados, /mascota, /aprobar, /admin RBAC, fallback sin delegación)', async () => {
    assert.ok(SLASH_COMMAND_CATALOG.length >= 22);
    assert.deepEqual(parseSlashInput('/empleados modelo salem gemini-4-carbon-low').args, ['modelo', 'salem', 'gemini-4-carbon-low']);

    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: new AccountPool({
        accounts: [{ id: 'acc_t8', provider: 'antigravity', ownerId: 'martone', label: 'salem_t8', priority: 10 }],
      }),
      notifications: new NotificationManager({ level: 'silent' }),
    });
    gw.executeThroughPool = async ({ prompt }) => ({ text: `Respuesta real de Salem sobre: ${prompt.slice(-40)}` });
    const ctrl = new TerminalSessionController({
      gateway: gw,
      workspace: {
        user: { id: 'martone', name: 'Martone', role: 'user', default_company_id: 'co_1' },
        companies: [
          { id: 'co_1', name: 'Inagate HQ', is_default: true, trusted_employee_id: 'emp_salem', trusted_employee_name: 'Salem', trusted_employee_model: 'gemini-4-carbon-low' },
          { id: 'co_2', name: 'Lab Sin Confianza', is_default: false, trusted_employee_id: null, trusted_employee_name: null },
        ],
        active_company: { id: 'co_1', name: 'Inagate HQ', is_default: true, trusted_employee_id: 'emp_salem' },
        trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'gemini-4-carbon-low', default_effort: 'low' },
        employees_by_department: [
          {
            department_id: 'dept_eng',
            department_name: 'Ingeniería',
            employees: [
              { id: 'emp_salem', name: 'Salem', role_title: 'Lead', model_key: 'gemini-4-carbon-low', is_trusted: true },
              { id: 'emp_cora', name: 'Cora', role_title: 'QA', model_key: 'gemini-4-hydrogen-low', is_trusted: false },
            ],
          },
        ],
        catalog_models: [
          { model_key: 'gemini-4-carbon-low', scaffold_tier: 'minimal' },
          { model_key: 'gemini-4-hydrogen-low', scaffold_tier: 'guided' },
        ],
      },
    });

    // Chat normal delegable con empleado de confianza
    const chatOk = await ctrl.executeInput('Revisá el estado del sprint');
    assert.equal(chatOk.ok, true);
    assert.equal(chatOk.delegation_allowed, true);
    assert.equal(chatOk.message.sender, 'Salem');

    // /model abre picker y cambia modelo del empleado de confianza
    const pickModel = await ctrl.executeInput('/model');
    assert.equal(pickModel.kind, 'open_picker');
    assert.equal(pickModel.picker, 'model');
    const setMod = await ctrl.executeInput('/model gemini-4-hydrogen-low low');
    assert.equal(setMod.ok, true);
    assert.equal(ctrl.state.trusted_employee.model_key, 'gemini-4-hydrogen-low');

    // /empleados agrupado por departamento + cambio de modelo individual
    const empList = await ctrl.executeInput('/empleados');
    assert.equal(empList.kind, 'employees_by_department');
    assert.ok(empList.text.includes('Ingeniería'));
    const empMod = await ctrl.executeInput('/empleados modelo Cora gemini-4-carbon-low');
    assert.equal(empMod.ok, true);
    assert.equal(ctrl.findEmployee('Cora').model_key, 'gemini-4-carbon-low');

    // /company switch a empresa SIN empleado de confianza -> fallback claro sin delegación
    const sw = await ctrl.executeInput('/company Lab Sin Confianza');
    assert.equal(sw.ok, true);
    assert.equal(sw.fallback_mode, true);
    assert.equal(ctrl.state.delegation_allowed, false);
    const fbChat = await ctrl.executeInput('Creá una tarea delegada');
    assert.equal(fbChat.kind, 'chat_fallback');
    assert.equal(fbChat.delegation_allowed, false);
    assert.ok(fbChat.message.text.includes('/mascota'));

    // /model bloqueado limpiamente sin empleado de confianza
    const blockedModel = await ctrl.executeInput('/model gemini-4-carbon-low');
    assert.equal(blockedModel.ok, false);
    assert.equal(blockedModel.kind, 'fallback_blocked');

    // /mascota crea empresa priorizando empleado de confianza
    const mRes = await ctrl.executeInput('/mascota empresa "Nueva Studio" "Lia" gemini-4-carbon-low');
    assert.equal(mRes.ok, true);
    assert.equal(ctrl.state.fallback_mode, false);
    assert.equal(ctrl.state.trusted_employee.name, 'Lia');

    // /company default fija empresa predeterminada
    const defRes = await ctrl.executeInput('/company default Inagate HQ');
    assert.equal(defRes.ok, true);
    assert.equal(ctrl.state.user.default_company_id, 'co_1');

    // /aprobar bandeja individual
    gw.enqueueApproval({ id: 'apr_t8_1', employee: 'Lia', action: 'deploy', summary: 'Deploy preview' });
    const aprList = await ctrl.executeInput('/aprobar');
    assert.equal(aprList.kind, 'open_picker');
    const aprOk = await ctrl.executeInput('/aprobar ok apr_t8_1');
    assert.equal(aprOk.ok, true);
    assert.equal(aprOk.channel, 'terminal');
    assert.equal(gw.getStateSnapshot().pending_approvals.length, 0);

    // /admin bloqueado para rol user, permitido para admin
    const admDeny = await ctrl.executeInput('/admin usuarios');
    assert.equal(admDeny.ok, false);
    ctrl.state.user.role = 'admin';
    const admOk = await ctrl.executeInput('/admin auditoria');
    assert.equal(admOk.ok, true);

    // Categorías A-D reales tras poda (sin comandos de adorno)
    assert.equal((await ctrl.executeInput('/canal nuevo dev')).ok, true);
    assert.equal((await ctrl.executeInput('/buscar sprint')).ok, true);
    assert.equal((await ctrl.executeInput('/pausa on')).paused, true);
    assert.equal((await ctrl.executeInput('/uso')).ok, true);
    assert.equal((await ctrl.executeInput('/help')).ok, true);
    assert.equal((await ctrl.executeInput('/estado')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/cuotas')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/memo cierre semanal')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/pins')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/informes')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/bugs')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/bug falla')).kind, 'unknown_command');
    assert.equal((await ctrl.executeInput('/actividad')).kind, 'unknown_command');
  });

  // 5. TUI Ink rediseñada estilo `agy` (trabajo en vivo sin logs + pickers + interrupción)
  await test('T8-Ink: TUI agy muestra empresa★/confianza/modelo, trabajo en vivo sin logs, selector /company e interrupción [y]', async () => {
    const pool = new AccountPool({
      accounts: [{ id: 'acc1', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', priority: 10 }],
    });
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: pool,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    await gw.start();
    gw.setConnectionState({ status: 'connected' });
    gw.updateSubagentStatus({ id: 'sub_1', name: 'Cora (QA)', status: 'running', step: 'Corriendo suite unitaria' });
    gw.appendRunOutput('run_secret_log', 'RAW_LOG_LINE_MUST_NOT_DUMP_IN_CHAT_OR_LIVE_STRIP\n');
    gw.enqueueApproval({ id: 'apr_live', employee: 'Salem', action: 'git_push', summary: 'Push staging T8' });

    const workspace = {
      user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_1' },
      companies: [
        { id: 'co_1', name: 'Inagate', is_default: true, trusted_employee_id: 'emp_salem', trusted_employee_name: 'Salem', trusted_employee_model: 'gemini-4-carbon-low' },
        { id: 'co_2', name: 'Noctis', is_default: false, trusted_employee_id: null },
      ],
      active_company: { id: 'co_1', name: 'Inagate', is_default: true, trusted_employee_id: 'emp_salem' },
      trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'gemini-4-carbon-low' },
      catalog_models: [{ model_key: 'gemini-4-carbon-low' }, { model_key: 'gemini-4-hydrogen-low' }],
    };

    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(GatewayTuiApp, { gateway: gw, workspace })
    );
    await new Promise((r) => setTimeout(r, 60));
    const frame = lastFrame();
    assert.ok(frame.includes('Inagate★'), 'Falta empresa predeterminada ★');
    assert.ok(frame.includes('Salem (gemini-4-carbon-low)'), 'Falta empleado de confianza + modelo');
    assert.ok(frame.includes('Trabajo en vivo'), 'Falta sección aparte trabajo en vivo');
    assert.ok(frame.includes('Cora (QA)'), 'Falta indicador por subagente');
    assert.equal(frame.includes('RAW_LOG_LINE_MUST_NOT_DUMP'), false, 'No debe volcar logs crudos en el panel');
    assert.ok(frame.includes('apr_live'), 'Falta tarjeta de interrupción de aprobación');

    // Aprobar con 1 tecla [y]
    stdin.write('y');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(gw.getStateSnapshot().pending_approvals.length, 0);

    // Abrir selector interactivo /company con Enter
    stdin.write('/company');
    await new Promise((r) => setTimeout(r, 30));
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 60));
    assert.ok(lastFrame().includes('Noctis'), 'Selector /company no mostró segunda empresa');

    await gw.stop();
    unmount();
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T8 CONNECT REDESIGN: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
