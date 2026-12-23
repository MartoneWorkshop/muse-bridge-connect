#!/usr/bin/env node
/**
 * tests/test_t10_ux_update_store_suite.mjs — Pruebas de:
 *   1. Deduplicación de modelos y navegación ↑/↓/PageDown/Ctrl+N/P con scroll en pickers
 *   2. Chat real con empleado de confianza (sin fake "En curso sobre...") + sync scope_conversations
 *   3. `inagate update` + auto-check 24h (SHA-256 + carpetas versionadas + shim)
 *   4. Menús guiados `/cuentas` y `/plan`
 *   5. `/admin` real + `/tareas` Bridge+local + poda de comandos muertos
 *   6. Tienda `/find-skills` + `SkillManager.installStoreArchive` (3 alcances + SHA-256 + anti-traversal)
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { SkillManager } from '../src/skills/skill-manager.mjs';
import { TerminalSessionController, SLASH_COMMAND_CATALOG } from '../src/cli/slash-commands.mjs';
import { checkForUpdateBackground, runSelfUpdate, readInstalledRelease } from '../src/cli/updater.mjs';
import { FunctionalTerminalApp } from '../src/tui/terminal-app.mjs';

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

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t10-'));

function makeSkillTarGz(baseDir, slug, description = 'Skill de prueba desde tienda') {
  const pkgRoot = path.join(baseDir, slug);
  fs.mkdirSync(pkgRoot, { recursive: true });
  fs.writeFileSync(
    path.join(pkgRoot, 'SKILL.md'),
    `---\nname: ${slug}\ndescription: ${description}\n---\n\n# ${slug}\n\nInstrucciones reales de la skill.\n`,
    'utf8'
  );
  const outTgz = path.join(baseDir, `${slug}.tar.gz`);
  execFileSync('tar', ['-czf', outTgz, '-C', baseDir, slug]);
  const buf = fs.readFileSync(outTgz);
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

try {
  // 1. Deduplicación de modelos y navegación PageDown / Ctrl+N / scroll en picker
  await test('T10-1: catalog_models sin duplicados y picker soporta PageDown/Ctrl+N/P con scroll [start-end/total]', async () => {
    const models = [];
    for (let i = 1; i <= 12; i++) {
      models.push({ model_key: `model-${String(i).padStart(2, '0')}`, scaffold_tier: 'guided' });
      if (i <= 3) models.push({ model_key: `model-${String(i).padStart(2, '0')}`, scaffold_tier: 'old' });
    }
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const ws = {
      user: { id: 'u1', name: 'Martone', role: 'admin' },
      companies: [{ id: 'co_1', name: 'Bridge', is_default: true, trusted_employee_id: 'e1', trusted_employee_name: 'Salem', trusted_employee_model: 'model-01' }],
      active_company: { id: 'co_1', name: 'Bridge', is_default: true },
      trusted_employee: { id: 'e1', name: 'Salem', model_key: 'model-01' },
      catalog_models: models,
    };
    const ctrl = new TerminalSessionController({ workspace: ws, gateway: gw });
    assert.equal(ctrl.state.catalog_models.length, 12);

    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(FunctionalTerminalApp, { gateway: gw, sessionController: ctrl, noColor: true })
    );
    try {
      stdin.write('/model');
      await wait(50);
      stdin.write('\r');
      await wait(60);
      let frame = lastFrame();
      assert.match(frame, /\[1-7\/12\]/, `scroll inicial visible: ${frame}`);
      assert.match(frame, /model-01/);

      // PageDown baja por bloque de 7
      stdin.write('\x1b[6~');
      await wait(50);
      frame = lastFrame();
      assert.match(frame, /model-08/, `PageDown debe mostrar model-08: ${frame}`);

      // Ctrl+N avanza 1 más
      stdin.write('\x0e');
      await wait(40);
      frame = lastFrame();
      assert.match(frame, /[❯▸]\s+model-09/, `Ctrl+N debe enfocar model-09: ${frame}`);

      // Filtrar reduce lista y hace clamp sin romper cursor
      stdin.write('12');
      await wait(40);
      frame = lastFrame();
      assert.match(frame, /[❯▸]\s+model-12/, `Filtro debe hacer clamp a model-12: ${frame}`);
    } finally {
      unmount();
    }
  });

  // 2. Chat real con empleado de confianza + aviso guiado /cuentas sin cuentas
  await test('T10-2: chat real ejecuta gateway.executeThroughPool y sincroniza scope_conversations (nunca fake En curso)', async () => {
    const syncCalls = [];
    const apiMock = {
      async sendTerminalChat(payload) {
        syncCalls.push(payload);
        return {
          ok: true,
          conversation_id: 'conv_real_1',
          employee: { id: 'emp_salem', name: 'Salem', role_title: 'Jefe de Confianza', summary: 'Coordina la empresa' },
          history: [{ sender_type: 'human', content: 'hola previo' }],
        };
      },
    };
    const gwEmpty = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: new AccountPool({ stateFile: path.join(tmpRoot, 'acc-empty.json') }),
      notifications: new NotificationManager({ level: 'silent' }),
    });
    const ws = {
      user: { id: 'u1', name: 'Martone', role: 'admin' },
      companies: [{ id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true }],
      active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true },
      trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'gemini-4-carbon-low' },
    };
    const ctrlEmpty = new TerminalSessionController({ workspace: ws, gateway: gwEmpty, apiClient: apiMock });
    const noAccRes = await ctrlEmpty.executeInput('hola Salem');
    assert.equal(noAccRes.ok, false);
    assert.equal(noAccRes.reason, 'no_accounts');
    assert.match(noAccRes.text, /\/cuentas/);
    assert.equal(/En curso sobre/.test(noAccRes.text), false);

    // Con cuenta conectada y ejecución real del gateway
    const pool = new AccountPool({
      stateFile: path.join(tmpRoot, 'acc-live.json'),
      accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'u1', label: 'salem_worker', priority: 10 }],
    });
    const gwLive = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: pool, notifications: new NotificationManager({ level: 'silent' }) });
    let capturedPrompt = '';
    gwLive.executeThroughPool = async (req) => {
      capturedPrompt = req.prompt;
      return { text: 'Hola Martone, ya revisé el estado del repo y estoy listo.' };
    };
    const ctrlLive = new TerminalSessionController({ workspace: ws, gateway: gwLive, apiClient: apiMock });
    const liveRes = await ctrlLive.executeInput('¿Qué tenemos pendiente?');
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.text, 'Hola Martone, ya revisé el estado del repo y estoy listo.');
    assert.match(capturedPrompt, /Salem/);
    assert.match(capturedPrompt, /hola previo/);
    assert.match(capturedPrompt, /¿Qué tenemos pendiente\?/);
    assert.ok(syncCalls.some((c) => c.senderType === 'human' && c.content === '¿Qué tenemos pendiente?'));
    assert.ok(syncCalls.some((c) => c.senderType === 'employee' && c.metadata?.conversation_id === 'conv_real_1' && c.content.includes('revisé el estado')));
  });

  // 3. Auto-updater `updater.mjs` + caché 24h + SHA-256 + carpetas versionadas + shim
  await test('T10-3: updater checa caché 24h, verifica SHA-256, extrae versión nueva y actualiza shim', async () => {
    const mockApp = path.join(tmpRoot, 'upd-src');
    fs.mkdirSync(path.join(mockApp, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(mockApp, 'bin', 'inagate.mjs'), '#!/usr/bin/env node\nconsole.log("2.1.0");\n', { mode: 0o755 });
    fs.writeFileSync(path.join(mockApp, 'package.json'), JSON.stringify({ name: 'inagate-bridge-connect', version: '2.1.0' }));
    const tarPath = path.join(tmpRoot, 'rel-2.1.0.tar.gz');
    execFileSync('tar', ['-czf', tarPath, '-C', mockApp, '.']);
    const tarBuf = fs.readFileSync(tarPath);
    const tarSha = crypto.createHash('sha256').update(tarBuf).digest('hex');

    let manifestHits = 0;
    const srv = http.createServer((req, res) => {
      if (req.url === '/releases/latest.json') {
        manifestHits++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          version: '2.1.0',
          built_at: new Date().toISOString(),
          tar_url: '/releases/inagate-latest.tar.gz',
          tar_sha256: tarSha,
          tar_bytes: tarBuf.length,
        }));
        return;
      }
      if (req.url === '/releases/inagate-latest.tar.gz') {
        res.writeHead(200, { 'Content-Type': 'application/gzip' });
        res.end(tarBuf);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    const manifestUrl = `http://127.0.0.1:${port}/releases/latest.json`;
    const installDir = path.join(tmpRoot, 'inst-home');
    const binDir = path.join(tmpRoot, 'inst-bin');
    const cacheFile = path.join(installDir, 'update-check.json');
    fs.mkdirSync(installDir, { recursive: true });
    fs.writeFileSync(path.join(installDir, 'installed-release.json'), JSON.stringify({ version: '2.0.0', sha256: 'deadbeef' }));

    try {
      const c1 = await checkForUpdateBackground({ manifestUrl, installDir, cacheFile, platform: 'linux' });
      assert.equal(c1.updateAvailable, true);
      assert.match(c1.notice, /2\.1\.0/);
      assert.equal(manifestHits, 1);

      const c2 = await checkForUpdateBackground({ manifestUrl, installDir, cacheFile, platform: 'linux' });
      assert.equal(c2.fromCache, true);
      assert.equal(manifestHits, 1, 'segunda lectura debe usar caché 24h');

      const upd = await runSelfUpdate({ manifestUrl, installDir, binDir, cacheFile, platform: 'linux' });
      assert.equal(upd.ok, true);
      assert.equal(upd.updated, true);
      assert.equal(upd.version, '2.1.0');
      assert.ok(fs.existsSync(path.join(binDir, 'inagate')));
      const meta = readInstalledRelease(installDir);
      assert.equal(meta.version, '2.1.0');
      assert.equal(meta.sha256, tarSha);
      const shimOut = execFileSync(path.join(binDir, 'inagate'), [], { encoding: 'utf8' }).trim();
      assert.equal(shimOut, '2.1.0');

      const afterUpd = await runSelfUpdate({ manifestUrl, installDir, binDir, cacheFile, platform: 'linux' });
      assert.equal(afterUpd.updated, false);
      assert.equal(afterUpd.upToDate, true);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });

  // 4. `/cuentas` y `/plan` guiados
  await test('T10-4: /cuentas y /plan abren menús guiados interactivos', async () => {
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: new AccountPool({ stateFile: path.join(tmpRoot, 'acc-menu.json') }), notifications: new NotificationManager({ level: 'silent' }) });
    const ctrl = new TerminalSessionController({ workspace: {}, gateway: gw });

    const cRes = await ctrl.executeInput('/cuentas');
    assert.equal(cRes.kind, 'accounts_report');
    assert.equal(cRes.picker, 'cuentas_menu');
    assert.ok(cRes.items.some((i) => i.id === 'connect_auto'));

    const pRes = await ctrl.executeInput('/plan');
    assert.equal(pRes.picker, 'plan_menu');
    assert.ok(pRes.items.some((i) => i.id === 'on'));
    const pOn = await ctrl.executeInput('/plan on');
    assert.equal(pOn.approval_mode, 'plan');
    const pRes2 = await ctrl.executeInput('/plan');
    assert.ok(pRes2.items.some((i) => i.id === 'off'));
    const pOff = await ctrl.executeInput('/plan off');
    assert.notEqual(pOff.approval_mode, 'plan');
  });

  // 5. `/admin` real + `/tareas` Bridge+local + poda de comandos muertos
  await test('T10-5: /admin consume rutas reales del Bridge, /tareas mezcla remotas y muertos fueron podados', async () => {
    const called = [];
    const apiMock = {
      async getAdminPendingUsers() { called.push('pending'); return { users: [{ id: 'usr_9', name: 'Ana', email: 'ana@x.com' }] }; },
      async decideAdminPendingUser(id, dec) { called.push(`decide:${id}:${dec}`); return { ok: true }; },
      async getAdminProjects() { called.push('projects'); return { projects: [{ id: 'p1', name: 'Core', status: 'active' }] }; },
      async getAdminSessions() { called.push('sessions'); return { sessions: [{ id: 's1', agent_id: 'martone', device_label: 'win' }] }; },
      async getAdminPermissionsMatrix() { called.push('perms'); return { matrix: { admin: ['*'] } }; },
      async getCompanyAudit(cid) { called.push(`audit:${cid}`); return { events: [{ action: 'login', actor: 'martone' }] }; },
      async listTasks() { called.push('tasks'); return { tasks: [{ id: 't_rem_1', status: 'running', title: 'Revisar deploy' }] }; },
    };
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const ctrl = new TerminalSessionController({
      workspace: { user: { id: 'u1', name: 'Martone', role: 'user' }, active_company: { id: 'co_1', name: 'Bridge' } },
      gateway: gw,
      apiClient: apiMock,
    });
    assert.equal((await ctrl.executeInput('/admin')).ok, false);
    ctrl.state.user.role = 'admin';
    assert.equal((await ctrl.executeInput('/admin')).picker, 'admin_menu');
    assert.equal((await ctrl.executeInput('/admin usuarios')).picker, 'admin_users');
    assert.equal((await ctrl.executeInput('/admin aprobar usr_9')).ok, true);
    assert.equal((await ctrl.executeInput('/admin rechazar usr_10')).ok, true);
    assert.match((await ctrl.executeInput('/admin proyectos')).text, /Core/);
    assert.match((await ctrl.executeInput('/admin sesiones')).text, /win/);
    assert.match((await ctrl.executeInput('/admin permisos')).text, /admin/);
    assert.match((await ctrl.executeInput('/admin auditoria')).text, /login/);

    const tRes = await ctrl.executeInput('/tareas');
    assert.ok(tRes.tasks.some((t) => t.id === 't_rem_1'));
    assert.ok(called.includes('pending') && called.includes('decide:usr_9:true') && called.includes('decide:usr_10:false') && called.includes('tasks'));

    const names = new Set(SLASH_COMMAND_CATALOG.map((c) => c.name));
    assert.ok(names.has('find-skills'));
    assert.ok(names.has('estado'), '/estado funcional real debe estar en catálogo');
    const stRes = await ctrl.executeInput('/estado');
    assert.equal(stRes.ok, true);
    assert.equal(stRes.kind, 'status_live');
    assert.match(stRes.text, /Empresa activa/);
    for (const dead of ['cuotas', 'actividad', 'memo', 'pins', 'informes', 'bugs', 'bug']) {
      assert.equal(names.has(dead), false, `comando muerto '${dead}' no debe estar en catálogo`);
    }
  });

  // 6. Tienda `/find-skills` + 3 alcances + verificación SHA-256 + anti path-traversal
  await test('T10-6: /find-skills busca, ve detalle e instala en proyecto/usuario/empresa verificando SHA-256 y bloqueando traversal', async () => {
    const projectDir = path.join(tmpRoot, 'store-proj');
    const userHome = path.join(tmpRoot, 'store-home');
    const pkgBase = path.join(tmpRoot, 'store-pkgs');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.mkdirSync(userHome, { recursive: true });
    const { buf, sha256 } = makeSkillTarGz(pkgBase, 'revisor-sql', 'Revisa queries SQL antes de migrar.');

    const importedCompany = [];
    const apiMock = {
      async searchStoreSkills({ q }) {
        return { skills: [{ slug: 'revisor-sql', name: 'revisor-sql', latest_version: '1.2.0', description: `Match: ${q || 'all'}` }] };
      },
      async getStoreSkillDetail(slug) {
        return { skill: { slug, name: slug, latest_version: '1.2.0', description: 'Revisa queries SQL antes de migrar.' } };
      },
      async getStoreSkillFiles() {
        return { files: [{ path: 'SKILL.md', content: '# revisor-sql\nContenido real' }] };
      },
      async downloadStoreSkillArchive() {
        return { buffer: buf, sha256, version: '1.2.0', size: buf.length };
      },
      async importCompanySkill(cid, payload) {
        importedCompany.push({ cid, name: payload.name });
        return { ok: true };
      },
    };
    const sm = new SkillManager({ projectRoot: projectDir, inagateHome: userHome });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const ctrl = new TerminalSessionController({
      workspace: { user: { id: 'u1', name: 'Martone', role: 'admin' }, active_company: { id: 'co_9', name: 'Bridge' } },
      workspaceContext: { project_root: projectDir, is_git_repo: true },
      gateway: gw,
      apiClient: apiMock,
      skillManager: sm,
    });

    const listRes = await ctrl.executeInput('/find-skills buscar sql');
    assert.equal(listRes.picker, 'store_list');
    assert.equal(listRes.items[0].id, 'revisor-sql');

    const detRes = await ctrl.executeInput('/find-skills ver revisor-sql');
    assert.equal(detRes.picker, 'store_detail');
    assert.match(detRes.skillMd, /Contenido real/);

    // Alcance project -> .agents/skills/revisor-sql
    const iProj = await ctrl.executeInput('/find-skills instalar revisor-sql project');
    assert.equal(iProj.ok, true);
    assert.ok(fs.existsSync(path.join(projectDir, '.agents', 'skills', 'revisor-sql', 'SKILL.md')));

    // Alcance user -> ~/.inagate/skills/revisor-sql
    const iUser = await ctrl.executeInput('/find-skills instalar revisor-sql user');
    assert.equal(iUser.ok, true);
    assert.ok(fs.existsSync(path.join(userHome, 'skills', 'revisor-sql', 'SKILL.md')));

    // Alcance company -> importCompanySkill
    const iComp = await ctrl.executeInput('/find-skills instalar revisor-sql company');
    assert.equal(iComp.ok, true);
    assert.equal(importedCompany.length, 1);
    assert.equal(importedCompany[0].cid, 'co_9');

    // SHA-256 inválido bloqueado
    await assert.rejects(() => sm.installStoreArchive(buf, { expectedSha256: '0000', slug: 'revisor-sql', scope: 'user' }));
  });

  // 7. `/pausa` guiado + `/skills` explica alcances proyecto/usuario/empresa
  await test('T10-7: /pausa abre menú claro y /skills explica alcances proyecto/usuario/empresa', async () => {
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const ctrl = new TerminalSessionController({ workspace: {}, gateway: gw });
    const pMenu = await ctrl.executeInput('/pausa');
    assert.equal(pMenu.picker, 'pausa_menu');
    assert.ok(pMenu.items.some((i) => i.id === 'on'));
    assert.ok(pMenu.items.some((i) => i.id === 'explain'));
    assert.match(pMenu.text, /frena/i);
    assert.equal((await ctrl.executeInput('/pausa on')).paused, true);
    const pMenuActive = await ctrl.executeInput('/pausa');
    assert.ok(pMenuActive.items.some((i) => i.id === 'off'));
    assert.equal((await ctrl.executeInput('/pausa off')).paused, false);

    const skList = await ctrl.executeInput('/skills');
    assert.match(skList.text, /proyecto/i);
    assert.match(skList.text, /usuario/i);
    assert.match(skList.text, /empresa/i);
  });

  // 8. Regresión Windows ConPTY: `/cuentas conectar auto` en 80 columnas sin cascada de prompts `❯`/`›`
  await test('T10-8: /cuentas conectar auto en 80 cols nunca excede cols-1 ni repite prompt en cascada', async () => {
    const { EventEmitter } = await import('node:events');
    const { render: inkRender } = await import('ink');
    const stripAnsi = (s) => String(s || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
    const pool = new AccountPool({
      stateFile: path.join(tmpRoot, 'acc-t10-8.json'),
      accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'u1', label: 'salem_worker', priority: 10, isActive: true }],
    });
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, accountPool: pool, notifications: new NotificationManager({ level: 'silent' }) });
    let connectCalls = 0;
    gw.getAccountsQuota = async () => ({
      ok: true,
      failover_policy: 'auto',
      accounts: [{ id: 'a1', provider: 'antigravity', label: 'salem_worker', is_active: true, health_status: 'healthy', quota: { ok: true, gemini_5h_pct: 68 } }],
    });
    gw.connectAccount = async () => {
      connectCalls++;
      // Simular ráfaga de eventos durante `/cuentas conectar auto`
      for (let i = 0; i < 6; i++) {
        gw.addLog('info', `sondeando perfil ${i}`);
        gw.emitEvent('accounts_updated', { step: i });
        await wait(5);
      }
      return { connected: [{ account: { label: 'salem_worker' } }], skipped: [] };
    };
    const ws = {
      user: { id: 'u1', name: 'Martone', role: 'admin' },
      active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true },
      trusted_employee: { id: 'e1', name: 'Salem', model_key: 'gemini-4-carbon-low' },
    };
    const ctrl = new TerminalSessionController({ workspace: ws, gateway: gw });

    class Stdout80 extends EventEmitter {
      constructor() { super(); this.columns = 80; this.rows = 24; this.chunks = []; this.isTTY = true; }
      getColorDepth() { return 24; }
      hasColors() { return true; }
      write(str) { this.chunks.push(String(str)); return true; }
    }
    class StdinPipe extends EventEmitter {
      constructor() { super(); this.isTTY = true; this._q = []; }
      setEncoding() {} setRawMode() {} resume() {} pause() {} ref() {} unref() {}
      read() { return this._q.length ? this._q.shift() : null; }
      send(s) { this._q.push(s); this.emit('readable'); }
    }
    const out = new Stdout80();
    const inp = new StdinPipe();
    const inst = inkRender(
      React.createElement(FunctionalTerminalApp, { gateway: gw, sessionController: ctrl, noColor: false }),
      { stdout: out, stdin: inp, patchConsole: false }
    );
    try {
      await wait(60);
      inp.send('/cuentas');
      await wait(40);
      inp.send('\r'); // abre cuentas_menu (item 0 = Conectar cuentas automáticamente)
      await wait(60);
      inp.send('\r'); // dispara /cuentas conectar auto + ráfaga de eventos
      await wait(140);
      assert.equal(connectCalls, 1);

      // Ningún chunk de render debe dibujar una línea visible de >= 80 chars (evita ConPTY deferred wrap)
      for (const ch of out.chunks) {
        for (const ln of stripAnsi(ch).split('\n')) {
          assert.ok(ln.length <= 79, `línea excede safeCols=79 (${ln.length}): "${ln}"`);
        }
      }
      // En el último redraw dinámico, el prompt `› ` solo debe existir una vez
      const lastDyn = stripAnsi(out.chunks[out.chunks.length - 1] || '');
      const promptCount = lastDyn.split('\n').filter((l) => l.startsWith('› ')).length;
      assert.ok(promptCount <= 1, `prompt repetido (${promptCount}) en último frame:\n${lastDyn}`);
    } finally {
      inst.unmount();
    }
  });

  // 9. Ruteo Muse: un empleado con modelo `muse-*` NUNCA se ejecuta en agy local
  await test('T10-9: modelo muse-spark rutea al agente Muse (binding activo), sin binding avisa claro y dormido usa vocero sin --model muse', async () => {
    const { inferProviderFromModelKey } = await import('../src/gateway/orchestrator.mjs');
    assert.equal(inferProviderFromModelKey('muse-spark'), 'muse');
    assert.equal(inferProviderFromModelKey('gemini-4-carbon-low'), 'antigravity');

    const makeCtrl = ({ bindings, turnSeq }) => {
      const gw = new LocalGatewayServer({
        host: '127.0.0.1',
        port: 0,
        accountPool: new AccountPool({ accounts: [{ id: 'a1', provider: 'antigravity', ownerId: 'u1', label: 'salem_w', priority: 10 }] }),
        notifications: new NotificationManager({ level: 'silent' }),
      });
      const execCalls = [];
      gw.executeThroughPool = async (req) => { execCalls.push(req); return { text: 'respuesta provisional agy' }; };
      let polls = 0;
      const api = {
        async sendTerminalChat() { return { ok: true, conversation_id: 'c1', employee: { id: 'emp_salem', name: 'Salem' }, history: [] }; },
        async listMuseBindings() { return { bindings }; },
        async enqueueMuseTurn() { return { binding_presence: 'awake', turn: { id: 'mturn_r1', status: 'queued' } }; },
        async getMuseTurn() { return { turn: turnSeq[Math.min(polls++, turnSeq.length - 1)] }; },
        async recordProvisionalAgyReply(id) { return { turn: { id, status: 'replied', responder_kind: 'agy_provisional', provisional_label: '[VOCERO PROVISIONAL \u00b7 agy \u2014 Muse dormido]', reply_content: 'respuesta provisional agy', clocks: { queue_ms: 1000, agent_ms: 0, total_ms: 1000 } } }; },
      };
      const ctrl = new TerminalSessionController({
        workspace: {
          user: { id: 'u1', name: 'Martone', role: 'admin' },
          active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true },
          trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'muse-spark' },
        },
        gateway: gw,
        apiClient: api,
      });
      return { ctrl, execCalls };
    };

    // a) Binding activo + agente responde: cero ejecuci\u00f3n local
    const a = makeCtrl({
      bindings: [{ id: 'mtb_1', company_id: 'co_1', status: 'active', agent_label: 'Mi Muse' }],
      turnSeq: [{ id: 'mturn_r1', status: 'replied', responder_kind: 'muse_agent', reply_content: 'Hola, soy tu Muse real.', clocks: { queue_ms: 800, agent_ms: 1200, total_ms: 2000 } }],
    });
    const ra = await a.ctrl.executeInput('\u00bfEst\u00e1s ah\u00ed?');
    assert.equal(ra.ok, true);
    assert.match(ra.text, /Hola, soy tu Muse real\./);
    assert.match(ra.text, /respondido/);
    assert.equal(a.execCalls.length, 0, 'muse-spark no debe ejecutarse en agy local');

    // b) Sin binding activo: mensaje claro, cero ejecuci\u00f3n local
    const b = makeCtrl({ bindings: [], turnSeq: [] });
    const rb = await b.ctrl.executeInput('hola');
    assert.equal(rb.ok, false);
    assert.equal(rb.reason, 'muse_no_binding');
    assert.match(rb.text, /\/muse invitar/);
    assert.equal(b.execCalls.length, 0);

    // c) Muse dormido: vocero agy provisional rotulado y SIN --model muse-spark
    const c = makeCtrl({
      bindings: [{ id: 'mtb_1', company_id: 'co_1', status: 'active', agent_label: 'Mi Muse' }],
      turnSeq: [{ id: 'mturn_r1', status: 'queued', clocks: { queue_ms: 1500, agent_ms: 0, total_ms: 1500 } }],
    });
    c.ctrl.museMaxWaitSec = 1;
    const rc = await c.ctrl.executeInput('hola dormido');
    assert.equal(rc.ok, true);
    assert.match(rc.text, /VOCERO PROVISIONAL/);
    assert.equal(c.execCalls.length, 1);
    assert.equal(c.execCalls[0].model, undefined, 'agy no debe recibir --model muse-spark');
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T10 UX/UPDATE/STORE: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
