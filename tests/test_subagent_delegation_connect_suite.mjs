#!/usr/bin/env node
/**
 * tests/test_subagent_delegation_connect_suite.mjs
 *
 * Pruebas fail + pass en inagate-bridge-connect para:
 *  - Parte C: exposición de tools de delegación SOLO para category='delegation' y depth=0,
 *    confinamiento estricto por writeScopes (WRITE_SCOPE_VIOLATION) y C15 fail-closed en openai-compat.
 *  - Parte E: cableado vivo de MultiModelOrchestrator.dispatchHandoff en /delegar (/relevo) y @<empleado>.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { ERROR_CODES } from '../src/errors.mjs';
import {
  DELEGATION_TOOL_NAMES,
  executeLocalTool,
  selectWorkspaceTools,
} from '../src/adapters/local-tools.mjs';
import { GenericOpenAICompatAdapter } from '../src/adapters/openai-compat.mjs';
import { AdapterRegistry } from '../src/adapters/registry.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { MultiModelOrchestrator, inferProviderFromModelKey } from '../src/gateway/orchestrator.mjs';
import { TerminalSessionController, SLASH_COMMAND_CATALOG, parseSlashInput } from '../src/cli/slash-commands.mjs';

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    process.stdout.write(`[PASS] ${name}\n`);
  } catch (err) {
    failed += 1;
    failures.push({ name, error: err?.stack || String(err) });
    process.stdout.write(`[FAIL] ${name}: ${err?.message || err}\n`);
  }
}

function startLoopbackCompatServer(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      await handler(req, res, body);
    });
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}/v1`,
        close: () => new Promise((r) => srv.close(r)),
      });
    });
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-connect-del-'));

try {
  // 1. Parte C: poda/exposición de tools de delegación SOLO en category='delegation' depth=0
  await test('DEL-C-TOOLS: solo category=delegation depth=0 expone tools de delegación; code/research/governance/coordination/depth>0 tienen 0', () => {
    for (const cat of ['code', 'research', 'governance', 'coordination', null, 'desconocida']) {
      const names = selectWorkspaceTools(cat).map((t) => t.function.name);
      for (const delName of DELEGATION_TOOL_NAMES) {
        assert.equal(names.includes(delName), false, `Categoría ${String(cat)} no debe exponer ${delName}`);
      }
    }
    const delRoot = selectWorkspaceTools('delegation', { delegationDepth: 0 }).map((t) => t.function.name);
    for (const delName of DELEGATION_TOOL_NAMES) {
      assert.equal(delRoot.includes(delName), true, `Categoría delegation depth=0 debe exponer ${delName}`);
    }
    assert.equal(delRoot.length, 9);

    const delChild = selectWorkspaceTools('delegation', { delegationDepth: 1 }).map((t) => t.function.name);
    for (const delName of DELEGATION_TOOL_NAMES) {
      assert.equal(delChild.includes(delName), false, `Hijo depth=1 no debe recibir ${delName}`);
    }
    assert.equal(delChild.length, 6);
  });

  // 2. Parte C: confinamiento estricto por writeScopes
  await test('DEL-C-SCOPES: writeScopes rechaza escritura fuera de alcance (WRITE_SCOPE_VIOLATION) y permite dentro de alcance', () => {
    const ws = path.join(tmpRoot, 'ws-scopes');
    fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'a.js'), 'export const a = 1;\n');
    fs.writeFileSync(path.join(ws, 'src', 'b.js'), 'export const b = 1;\n');

    const deniedEdit = executeLocalTool('edit_file', { path: 'src/b.js', old_text: 'b = 1', new_text: 'b = 2' }, {
      cwd: ws,
      writeScopes: ['src/a.js'],
    });
    assert.equal(deniedEdit.ok, false);
    assert.equal(deniedEdit.code, ERROR_CODES.WRITE_SCOPE_VIOLATION);

    const deniedWrite = executeLocalTool('write_file', { path: 'src/c.js', content: 'export const c = 1;\n' }, {
      cwd: ws,
      writeScopes: ['src/a.js'],
    });
    assert.equal(deniedWrite.ok, false);
    assert.equal(deniedWrite.code, ERROR_CODES.WRITE_SCOPE_VIOLATION);

    const allowedEdit = executeLocalTool('edit_file', { path: 'src/a.js', old_text: 'a = 1', new_text: 'a = 2' }, {
      cwd: ws,
      writeScopes: ['src/a.js'],
    });
    assert.equal(allowedEdit.ok, true);
    assert.ok(fs.readFileSync(path.join(ws, 'src', 'a.js'), 'utf8').includes('a = 2'));
  });

  // 3. Parte C + C15: openai-compat bloquea delegación sin delegationHandler y acumula métricas + aviso de pausa cuando sí hay handler
  await test('DEL-C-ADAPTER: openai-compat falla cerrado sin delegationHandler (C15) y propaga pausa de subárbol con handler real', async () => {
    const ws = path.join(tmpRoot, 'ws-adapter');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'README.md'), '# test\n');

    let turnNo = 0;
    const seenToolMessages = [];
    const seenUserNotices = [];
    const srv = await startLoopbackCompatServer(async (req, res, body) => {
      turnNo += 1;
      const msgs = body?.messages || [];
      for (const m of msgs) {
        if (m.role === 'tool') seenToolMessages.push(m.content);
        if (m.role === 'user' && String(m.content || '').includes('PRESUPUESTO DE SUBÁRBOL PAUSADO')) {
          seenUserNotices.push(m.content);
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (turnNo === 1) {
        res.end(JSON.stringify({
          model: 'mock-14b',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: `call_${turnNo}`,
                type: 'function',
                function: {
                  name: 'delegate_as_tool',
                  arguments: JSON.stringify({ target_specialist: 'auditor', objective: 'Revisar README.md' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }));
        return;
      }
      res.end(JSON.stringify({
        model: 'mock-14b',
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'Cierre honesto tras recibir respuesta de delegación con trazabilidad completa.' },
        }],
        usage: { prompt_tokens: 180, completion_tokens: 50 },
      }));
    });

    try {
      const adapter = new GenericOpenAICompatAdapter({ baseUrl: srv.url });

      // Caso FAIL (C15): sin delegationHandler
      turnNo = 0;
      const eventsNoHandler = [];
      for await (const ev of adapter.execute({
        model: 'mock-14b',
        prompt: 'Delegá revisión de README.md',
        cwd: ws,
        taskCategory: 'delegation',
        maxVerificationRetries: 0,
        stream: false,
      })) {
        eventsNoHandler.push(ev);
      }
      assert.ok(seenToolMessages.some((m) => m.includes('DELEGATION_EXECUTOR_MISSING')), 'Sin handler debe devolver DELEGATION_EXECUTOR_MISSING');

      // Caso PASS: con delegationHandler devolviendo tokens reales + subtree_paused=true
      turnNo = 0;
      const eventsWithHandler = [];
      for await (const ev of adapter.execute({
        model: 'mock-14b',
        prompt: 'Delegá revisión de README.md',
        cwd: ws,
        taskCategory: 'delegation',
        maxVerificationRetries: 0,
        stream: false,
        delegationHandler: async () => ({
          ok: true,
          status: 'ok',
          output: 'Subagente completado',
          tokens_in: 900,
          tokens_out: 700,
          model_executed: true,
          subtree_paused: true,
        }),
      })) {
        eventsWithHandler.push(ev);
      }
      const fin = eventsWithHandler.find((e) => e.type === 'finish');
      const finJson = JSON.parse(fin.rawStdout);
      assert.equal(finJson.delegation.calls, 1);
      assert.equal(finJson.delegation.real_child_executions, 1);
      assert.equal(finJson.delegation.child_tokens_in, 900);
      assert.equal(finJson.delegation.child_tokens_out, 700);
      assert.equal(finJson.delegation.subtree_paused, true);
      assert.ok(seenUserNotices.length >= 1, 'Debe inyectar aviso [PRESUPUESTO DE SUBÁRBOL PAUSADO] al padre');
    } finally {
      await srv.close();
    }
  });

  // 4. Parte E: cableado vivo de dispatchHandoff en /delegar (/relevo) y @<empleado>
  await test('DEL-E-TERMINAL: /delegar, /relevo y @<empleado> invocan orchestrator.dispatchHandoff en vivo y respetan gobernanza', async () => {
    assert.ok(SLASH_COMMAND_CATALOG.some((c) => c.name === 'delegar'), 'Catálogo debe incluir /delegar');
    assert.equal(parseSlashInput('/relevo Cora review revisar auth').command, 'delegar');
    assert.equal(inferProviderFromModelKey('qwen3:14b'), 'openai_compat');

    const srv = await startLoopbackCompatServer(async (req, res, body) => {
      const promptText = String(body?.messages?.[body.messages.length - 1]?.content || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: body?.model || 'qwen3:14b',
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: `Relevo ejecutado por modelo real sobre: ${promptText.slice(0, 60)}` },
        }],
        usage: { prompt_tokens: 210, completion_tokens: 45 },
      }));
    });

    const pool = new AccountPool({
      accounts: [
        { id: 'acc_compat', provider: 'openai_compat', ownerId: 'martone', label: 'local-qwen', billingMode: 'subscription', priority: 10, baseUrl: srv.url },
      ],
    });
    const registry = new AdapterRegistry().register(new GenericOpenAICompatAdapter({ baseUrl: srv.url }));
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: pool,
      adapterRegistry: registry,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    await gw.start();
    const orch = new MultiModelOrchestrator({ gateway: gw, ownerId: 'martone' });

    try {
      const workspaceWithTrust = {
        user: { id: 'martone', name: 'Martone', role: 'admin' },
        companies: [{ id: 'co_1', name: 'ACME', is_default: true, trusted_employee_id: 'emp_lia' }],
        active_company: { id: 'co_1', name: 'ACME', is_default: true, trusted_employee_id: 'emp_lia' },
        trusted_employee: { id: 'emp_lia', name: 'Lia', model_key: 'qwen3:14b' },
        employees_by_department: [{
          department_name: 'Ingeniería',
          employees: [
            { id: 'emp_lia', name: 'Lia', model_key: 'qwen3:14b', is_trusted: true },
            { id: 'emp_cora', name: 'Cora', model_key: 'qwen3:14b', role_title: 'Auditora Seguridad' },
          ],
        }],
        catalog_models: [{ model_key: 'qwen3:14b' }],
      };

      const ctrl = new TerminalSessionController({
        gateway: gw,
        orchestrator: orch,
        workspace: workspaceWithTrust,
      });

      // FAIL 1: modo Plan bloquea /delegar implement
      ctrl.permissionEngine.enterPlanMode();
      const blockedPlan = await ctrl.executeInput('/delegar Cora implement modificar src/auth.js');
      assert.equal(blockedPlan.ok, false);
      assert.equal(blockedPlan.code, ERROR_CODES.PLAN_MODE_READ_ONLY);

      // PASS 1: modo Plan permite /delegar review -> llama a dispatchHandoff real
      const okReview = await ctrl.executeInput('/delegar Cora review auditar flujo de autenticación');
      assert.equal(okReview.ok, true, `Esperado ok=true, recibido: ${JSON.stringify(okReview)}`);
      assert.equal(okReview.kind, 'handoff_dispatched');
      assert.ok(okReview.line.includes('⇄ Relevo: Lia(local) → Cora(local) [review:'));
      assert.ok(okReview.text.includes('Relevo ejecutado por modelo real'));
      assert.equal(gw.getStateSnapshot().handoffs.length, 1);
      assert.equal(gw.getStateSnapshot().subagents.find((s) => s.name === 'Cora')?.status, 'done');

      // PASS 2: `@Cora <mensaje>` con delegación habilitada también pasa por dispatchHandoff
      ctrl.permissionEngine.exitPlanMode();
      const okAt = await ctrl.handleChatMessage('@Cora revisar migraciones pendientes');
      assert.equal(okAt.ok, true);
      assert.equal(okAt.kind, 'direct_employee_reply');
      assert.ok(okAt.handoff && okAt.handoff.to_employee === 'Cora');
      assert.equal(gw.getStateSnapshot().handoffs.length, 2);

      // FAIL 2: empresa sin Empleado de Confianza (fallback_mode) bloquea /delegar con DELEGATION_POLICY_BLOCKED
      const ctrlFallback = new TerminalSessionController({
        gateway: gw,
        orchestrator: orch,
        workspace: {
          ...workspaceWithTrust,
          trusted_employee: null,
        },
      });
      const blockedNoTrust = await ctrlFallback.executeInput('/delegar Cora explore revisar repo');
      assert.equal(blockedNoTrust.ok, false);
      assert.equal(blockedNoTrust.code, ERROR_CODES.DELEGATION_POLICY_BLOCKED);
    } finally {
      await gw.stop();
      await srv.close();
    }
  });

  // 5. Ajuste 3 — C11 determinístico en Node v20 y Node v26 (ESM .js sin package.json, CJS .js y .mjs)
  await test('C11-CROSS-NODE: edit_file/write_file revierte ESM roto en .js sin package.json, CJS roto y .mjs roto; permite válidos', () => {
    const ws = path.join(tmpRoot, 'ws-c11-cross');
    fs.mkdirSync(ws, { recursive: true });

    // ESM en archivo .js sin package.json (el caso que Node v20 dejaba pasar con exit=0)
    const esmBase = 'export function append(log, x) {\n  log.push(x);\n  return x;\n}\n';
    fs.writeFileSync(path.join(ws, 'audit.js'), esmBase, 'utf8');
    const esmFail = executeLocalTool('edit_file', {
      path: 'audit.js',
      old_text: 'export function append(log, x) {',
      new_text: 'export function append(log, x) { log.push(x); return x; }\nexport function extra() { return 1; }',
    }, { cwd: ws });
    assert.equal(esmFail.ok, false, `ESM .js roto debe fallar bajo ${process.version}`);
    assert.equal(esmFail.code, ERROR_CODES.SYNTAX_ERROR_ROLLED_BACK);
    assert.equal(esmFail.rolled_back, true);
    assert.equal(fs.readFileSync(path.join(ws, 'audit.js'), 'utf8'), esmBase);

    // ESM válido en .js sin package.json
    const esmOk = executeLocalTool('edit_file', {
      path: 'audit.js',
      old_text: 'return x;',
      new_text: 'return x ?? null;',
    }, { cwd: ws });
    assert.equal(esmOk.ok, true);
    assert.equal(esmOk.syntax_checked, true);

    // CJS roto con llave huérfana
    const cjsBase = 'function sum(a, b) {\n  return a + b;\n}\nmodule.exports = { sum };\n';
    fs.writeFileSync(path.join(ws, 'cjs.js'), cjsBase, 'utf8');
    const cjsFail = executeLocalTool('write_file', {
      path: 'cjs.js',
      content: 'function sum(a, b) { return a + b; }\n}\nmodule.exports = { sum };\n',
    }, { cwd: ws });
    assert.equal(cjsFail.ok, false);
    assert.equal(cjsFail.code, ERROR_CODES.SYNTAX_ERROR_ROLLED_BACK);
    assert.equal(fs.readFileSync(path.join(ws, 'cjs.js'), 'utf8'), cjsBase);

    // .mjs roto
    const mjsFail = executeLocalTool('write_file', {
      path: 'broken.mjs',
      content: 'export const x = (\n',
    }, { cwd: ws });
    assert.equal(mjsFail.ok, false);
    assert.equal(mjsFail.code, ERROR_CODES.SYNTAX_ERROR_ROLLED_BACK);
    assert.equal(fs.existsSync(path.join(ws, 'broken.mjs')), false);
  });

  // 6. Compuerta C21 (connect): checkpoint por frontera de turno + reanudación mid-task en turno k+1
  await test('C21-ADAPTER-MIDTASK-RESUME: onTurnCommitted guarda turno 1 cerrado, descarta turno 2 roto (530) y reanuda directo en turno 2 preservando workspace y reloj activo', async () => {
    const ws = path.join(tmpRoot, 'ws-c21-resume');
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, 'target.js'), 'export const val = 1;\n', 'utf8');

    let serverCalls = 0;
    let failTurn2 = true;
    const seenRolesPerCall = [];
    const srv = await startLoopbackCompatServer(async (req, res, body) => {
      serverCalls += 1;
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      seenRolesPerCall.push(msgs.map((m) => m.role));
      // Primera llamada: turno 1 ejecuta edit_file
      if (serverCalls === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          model: 'mock-14b',
          choices: [{
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'call_turn1_edit',
                type: 'function',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({ path: 'target.js', old_text: 'val = 1', new_text: 'val = 42' }),
                },
              }],
            },
          }],
          usage: { prompt_tokens: 150, completion_tokens: 30 },
        }));
        return;
      }
      // Segunda llamada (turno 2 primer intento): muere con HTTP 530 mid-task
      if (failTurn2) {
        failTurn2 = false;
        res.writeHead(530, { 'Content-Type': 'text/plain' });
        res.end('error code: 1033');
        return;
      }
      // Tercera llamada (reanudación directa en turno 2): recibe historial del turno 1 y cierra
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'mock-14b',
        choices: [{
          finish_reason: 'stop',
          message: { role: 'assistant', content: 'target.js actualizado a val = 42 tras reanudación mid-task en turno 2.' },
        }],
        usage: { prompt_tokens: 210, completion_tokens: 25 },
      }));
    });

    try {
      const adapter = new GenericOpenAICompatAdapter({ baseUrl: srv.url });
      const committedSnapshots = [];

      // Intento 1: turno 1 cierra y persiste checkpoint; turno 2 cae con HTTP 530
      let caughtErr = null;
      try {
        for await (const _ev of adapter.execute({
          model: 'mock-14b',
          prompt: 'Actualizá val a 42 en target.js',
          cwd: ws,
          taskCategory: 'code',
          maxVerificationRetries: 0,
          stream: false,
          onTurnCommitted: async (snap) => {
            committedSnapshots.push(snap);
          },
        })) {
          // consume
        }
      } catch (err) {
        caughtErr = err;
      }
      assert.ok(caughtErr, 'Turno 2 debe lanzar error ante HTTP 530');
      assert.equal(committedSnapshots.length, 1, 'Solo turno 1 cerrado debe disparar onTurnCommitted (turno 2 parcial descartado)');
      const cp1 = committedSnapshots[0];
      assert.equal(cp1.turn, 1);
      assert.equal(cp1.totalUsage.input_tokens, 150);
      assert.equal(cp1.totalUsage.output_tokens, 30);
      assert.ok(fs.readFileSync(path.join(ws, 'target.js'), 'utf8').includes('val = 42'), 'Cambio de turno 1 debe persistir en workspace');

      // Intento 2 (reanudación mid-task): arranca en turno 2 con mensajes, usage y reloj activo previos
      const resumedEvents = [];
      for await (const ev of adapter.execute({
        model: 'mock-14b',
        prompt: 'Actualizá val a 42 en target.js',
        cwd: ws,
        taskCategory: 'code',
        maxVerificationRetries: 0,
        stream: false,
        initialMessages: cp1.messages,
        initialTurn: cp1.turn + 1,
        priorUsage: cp1.totalUsage,
        priorToolHistory: cp1.toolHistory,
        priorActiveElapsedMs: cp1.activeElapsedMs,
        onTurnCommitted: async (snap) => {
          committedSnapshots.push(snap);
        },
      })) {
        resumedEvents.push(ev);
      }
      const fin = resumedEvents.find((e) => e.type === 'finish');
      assert.ok(fin, 'Reanudación en turno 2 debe emitir finish');
      const finJson = JSON.parse(fin.rawStdout);
      assert.equal(finJson.resumed_from_turn, 2, 'Debe reportar resumed_from_turn=2');
      assert.equal(finJson.usage.input_tokens, 150 + 210, 'Tokens de entrada acumulados exactamente sin doble débito');
      assert.equal(finJson.usage.output_tokens, 30 + 25, 'Tokens de salida acumulados exactamente sin doble débito');
      assert.equal(finJson.tool_calls, 1, 'Turno 1 edit_file NO debe re-ejecutarse al reanudar');
      assert.equal(committedSnapshots.length, 2, 'Turno 2 cerrado debe persistir segundo checkpoint');
      assert.equal(committedSnapshots[1].turn, 2);
      assert.ok(seenRolesPerCall[2].includes('tool'), 'Llamada reanudada debe conservar resultado de tool del turno 1');
    } finally {
      await srv.close();
    }
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE SUBAGENT DELEGATION CONNECT: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
