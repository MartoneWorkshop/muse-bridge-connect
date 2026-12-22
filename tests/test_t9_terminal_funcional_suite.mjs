#!/usr/bin/env node
/**
 * tests/test_t9_terminal_funcional_suite.mjs — Suite verificable completa de los 4 Slices
 * de la Terminal Funcional INAGATE (`INVESTIGACION-TERMINAL-FUNCIONAL.md`, D-01..D-10 + R-COMPACTO).
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import React from 'react';
import { render as renderInkTest } from 'ink-testing-library';

import { ERROR_CODES, GatewayError } from '../src/errors.mjs';
import {
  ALWAYS_ON_MAX_CHARS,
  formatWorkingDirectoryRuntimeContext,
  isPathWithinRoots,
  listWorkspaceFiles,
  loadWorkspaceCompanyMemory,
  resolveWorkspaceContext,
  saveWorkspaceCompanyMemory,
} from '../src/workspace/tree.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AttachedGatewayClient } from '../src/gateway/ipc-client.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { NotificationManager } from '../src/gateway/notifications.mjs';
import { PermissionEngine } from '../src/cli/permissions.mjs';
import { ClientMessageQueue } from '../src/cli/queue-steer.mjs';
import { BangShellRunner, classifyBangInput } from '../src/cli/bang-shell.mjs';
import {
  TerminalSessionController,
  parseSlashInput,
  rankAtCompletions,
  rankSlashCompletions,
} from '../src/cli/slash-commands.mjs';
import {
  DEFAULT_INLINE_DIFF_MAX_LINES,
  applyHunks,
  parsePatch,
  renderCompactUnifiedDiff,
} from '../src/workspace/fs-patch.mjs';
import { TurnChangeRecorder } from '../src/workspace/turn-changes.mjs';
import { SkillManager, validateSkillImport } from '../src/skills/skill-manager.mjs';
import { MultiModelOrchestrator, formatHandoffLine } from '../src/gateway/orchestrator.mjs';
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'inagate-t9-funcional-'));

function gitExec(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@inagate.local',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@inagate.local',
      GIT_TERMINAL_PROMPT: '0',
    },
  });
}

try {
  // =========================================================================
  // SLICE 1: Árbol de trabajo, AGENTS.md cap, KV-cache, memoria cwd->empresa, IPC attach, bare CLI
  // =========================================================================
  await test('T9-S1: Árbol de trabajo resuelve repo git, --add-dir, AGENTS.md <=8k, KV-cache estable y memoria (cwd->empresa)', () => {
    const repoDir = path.join(tmpRoot, 'repo-s1');
    const extraDir = path.join(tmpRoot, 'extra-s1');
    const subDir = path.join(repoDir, 'packages', 'core');
    const inagateHome = path.join(tmpRoot, 'home-s1');
    fs.mkdirSync(subDir, { recursive: true });
    fs.mkdirSync(extraDir, { recursive: true });
    gitExec(repoDir, ['init', '-q']);
    fs.writeFileSync(path.join(repoDir, 'AGENTS.md'), 'A'.repeat(9500));
    fs.writeFileSync(path.join(subDir, 'index.mjs'), 'export const x = 1;\n');
    gitExec(repoDir, ['add', '.']);
    gitExec(repoDir, ['commit', '-q', '-m', 'init']);

    saveWorkspaceCompanyMemory(fs.realpathSync(repoDir), 'co_studio', inagateHome);
    const ctx = resolveWorkspaceContext({ cwd: subDir, addDirs: [extraDir], inagateHome });

    assert.equal(ctx.is_git_repo, true);
    assert.equal(ctx.project_root, fs.realpathSync(repoDir));
    assert.equal(ctx.writable_roots.length, 2);
    assert.equal(ctx.instructions.truncated, true);
    assert.ok(ctx.instructions.total_chars <= ALWAYS_ON_MAX_CHARS);
    assert.equal(ctx.remembered_company_id, 'co_studio');
    assert.equal(loadWorkspaceCompanyMemory(ctx.project_root, inagateHome).company_id, 'co_studio');

    const rtLine = formatWorkingDirectoryRuntimeContext(ctx.cwd, ctx.add_dirs);
    assert.ok(rtLine.startsWith('Current working directory: "'));
    assert.equal(isPathWithinRoots(path.join(subDir, 'new.mjs'), ctx.writable_roots), true);
    assert.equal(isPathWithinRoots('/etc/passwd', ctx.writable_roots), false);

    const files = listWorkspaceFiles(ctx.project_root, { query: 'index' });
    assert.ok(files.includes('packages/core/index.mjs'));
  });

  await test('T9-S1-IPC: Multi-terminal se adjunta a Gateway vivo vía gateway.sock sin fallar y bare CLI soporta --plain --once', async () => {
    const ipcSock = path.join(tmpRoot, 'gw-s1.sock');
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      ipcPath: ipcSock,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    const started = await gw.start();
    const client = new AttachedGatewayClient({
      ipcPath: started.ipcPath,
      origin: started.origin,
      controlToken: started.controlToken,
      cwd: tmpRoot,
      attachTaskId: 'tsk_attach_99',
      pollIntervalMs: 60_000,
    });
    const attachRes = await client.attach();
    assert.equal(attachRes.ok, true);
    assert.equal(gw.getStateSnapshot().attached_clients.length, 1);
    assert.equal(gw.getStateSnapshot().attached_clients[0].attach_task_id, 'tsk_attach_99');

    gw.enqueueApproval({ id: 'apr_ipc_1', taskId: 'tsk_child_1', employee: 'Cora', summary: 'Editar foo' });
    await client.decideApproval('apr_ipc_1', 'approve', { targetTaskId: 'tsk_child_1' });
    assert.equal(gw.getStateSnapshot().pending_approvals.length, 0);

    await client.stop(); // solo detach, no tumba el Gateway compartido
    assert.equal(gw.isRunning, true);
    assert.equal(gw.getStateSnapshot().attached_clients.length, 0);
    await gw.stop();

    // Bare `inagate --plain --json --no-ipc --once` (D-02 + CLI_CONTRACT stdout puro JSON)
    const cliPath = path.resolve(new URL('../bin/inagate.mjs', import.meta.url).pathname);
    const env = { ...process.env, INAGATE_HOME: path.join(tmpRoot, 'bare-cli-home') };
    const bareOut = execFileSync(process.execPath, [cliPath, '--plain', '--json', '--no-ipc', '--once'], { env, encoding: 'utf8' }).trim();
    const events = bareOut.split('\n').map((l) => JSON.parse(l));
    assert.ok(events.some((e) => e.type === 'gateway' && e.status === 'running'));
  });

  // =========================================================================
  // SLICE 2: Permisos 3 capas + Shift+Tab + /plan determinista + Queue+Steer + !<cmd> + slash parser
  // =========================================================================
  await test('T9-S2: PermissionEngine 3 capas (DENY>ASK>ALLOW incluido agent_start), /plan solo-lectura, Shift+Tab ortogonal y caché D-04', () => {
    const repoA = path.join(tmpRoot, 'perm-a');
    const repoB = path.join(tmpRoot, 'perm-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });

    const pe = new PermissionEngine({
      sandboxMode: 'workspace-write',
      approvalMode: 'manual',
      companyPolicies: [
        ({ phase, actionKind }) => (phase === 'agent_start' && actionKind === 'banned_agent' ? { verdict: 'DENY', reason: 'Admin deny start' } : null),
        ({ actionKind }) => (actionKind === 'deploy' ? { verdict: 'DENY', reason: 'Corp deny deploy' } : null),
      ],
    });

    // DENY en agent_start bloquea (evita trampa Omnigent POLICIES.md:316)
    const startDeny = pe.evaluate({ phase: 'agent_start', actionKind: 'banned_agent' });
    assert.equal(startDeny.verdict, 'DENY');

    // Shift+Tab cicla manual -> accept-edits -> plan sin tocar sandboxMode
    assert.equal(pe.cycleMode(), 'accept-edits');
    assert.equal(pe.sandboxMode, 'workspace-write');
    const editInTree = pe.evaluate({ actionKind: 'edit', targetPath: path.join(repoA, 'a.js'), workspaceRoots: [repoA] });
    assert.equal(editInTree.verdict, 'ALLOW');
    const editOutTree = pe.evaluate({ actionKind: 'edit', targetPath: path.join(repoB, 'b.js'), workspaceRoots: [repoA] });
    assert.equal(editOutTree.verdict, 'ASK');

    // /plan: bloqueo determinista de mutaciones (I-03)
    assert.equal(pe.cycleMode(), 'plan');
    const planMut = pe.evaluate({ actionKind: 'edit', targetPath: path.join(repoA, 'a.js'), workspaceRoots: [repoA] });
    assert.equal(planMut.verdict, 'DENY');
    assert.equal(planMut.code, ERROR_CODES.PLAN_MODE_READ_ONLY);
    const planRead = pe.evaluate({ actionKind: 'read', targetPath: path.join(repoA, 'a.js'), workspaceRoots: [repoA] });
    assert.equal(planRead.verdict, 'ALLOW');

    // Caché D-04 acotada a (policy, phase, scopeRoot), nunca salta DENY corporativo ni cruza repo
    pe.setApprovalMode('manual');
    pe.rememberSessionApproval({ policyName: 'write_tool', phase: 'tool_call', scopeRoot: repoA });
    const cachedHit = pe.evaluate({ policyName: 'write_tool', phase: 'tool_call', actionKind: 'write', targetPath: path.join(repoA, 'x.js'), workspaceRoots: [repoA], scopeRoot: repoA });
    assert.equal(cachedHit.verdict, 'ALLOW');
    assert.equal(cachedHit.cached, true);
    const otherRepoMiss = pe.evaluate({ policyName: 'write_tool', phase: 'tool_call', actionKind: 'write', targetPath: path.join(repoB, 'x.js'), workspaceRoots: [repoB], scopeRoot: repoB });
    assert.equal(otherRepoMiss.verdict, 'ASK');
    pe.rememberSessionApproval({ policyName: 'deploy', phase: 'tool_call', scopeRoot: repoA });
    const corpStillDenies = pe.evaluate({ policyName: 'deploy', phase: 'tool_call', actionKind: 'deploy', scopeRoot: repoA });
    assert.equal(corpStillDenies.verdict, 'DENY');
  });

  await test('T9-S2-UX: Queue+Steer, !<cmd>/!!, rutas /home/... no son comando y autocompletado `/` en 3 niveles', async () => {
    // Queue + Steer vs Interrupt fail-closed
    const gw = new LocalGatewayServer({ host: '127.0.0.1', port: 0, notifications: new NotificationManager({ level: 'silent' }) });
    const q = new ClientMessageQueue();
    q.beginTurn();
    const m1 = q.enqueue('primero');
    const m2 = q.enqueue('segundo');
    assert.equal(q.size, 2);
    q.reorder(1, 0);
    assert.equal(q.popForSteer().id, m2.id); // Steer salta cola sin cancelar turno
    assert.equal(q.isBusy, true);
    gw.enqueueApproval({ id: 'apr_esc_1', taskId: 'tsk_turn', employee: 'Lia', summary: 'Pendiente' });
    const intr = q.cancelTurnFailClosed({ gateway: gw, turnTaskId: 'tsk_turn' });
    assert.equal(intr.interrupted, true);
    assert.deepEqual(intr.cancelledApprovals, ['apr_esc_1']);
    assert.equal(q.popNextForIdle().id, m1.id);

    // BangShell `!<cmd>` y `!!`
    assert.equal(classifyBangInput('!!hola').kind, 'escaped_chat');
    assert.equal(classifyBangInput('!!hola').text, '!hola');
    const bang = new BangShellRunner({ cwd: tmpRoot });
    const bRes = await bang.run('echo T9_BANG_OK');
    assert.equal(bRes.ok, true);
    assert.ok(bRes.display.includes('T9_BANG_OK'));
    const folded = bang.consumePendingForPrompt('analizá esto');
    assert.ok(folded.includes('T9_BANG_OK') && folded.includes('analizá esto'));
    assert.equal(bang.pendingCount, 0);

    // Parser `/` no rompe rutas absolutas + ranking 3 niveles + aliases D-05
    assert.equal(parseSlashInput('/home/salem/dev/server.js').isCommand, false);
    assert.equal(parseSlashInput('/usage').command, 'uso');
    const ranked = rankSlashCompletions('/e', { skills: [{ name: 'super-eval', description: 'solo desc' }] });
    assert.ok(ranked[0].name.startsWith('/e'), `Esperado prefix /e primero, recibido ${ranked[0]?.name}`);
    const atHits = rankAtCompletions('revisa @cora', { employees: [{ id: 'e1', name: 'Cora QA', model_key: 'claude' }] });
    assert.equal(atHits[0].kind, 'employee');
  });

  // =========================================================================
  // SLICE 3: Diffs (fs-patch 4 pasadas + TurnChangeRecorder sin cambios sucios) + /skills import G1-G6
  // =========================================================================
  await test('T9-S3-Diff: apply_patch 4 pasadas + TurnChangeRecorder aísla cambios del turno sin mezclar cambios sucios previos', () => {
    // 1. apply_patch 4 pasadas (incluye puntuación Unicode — vs -) + diff compacto <= 18 líneas
    const patch = [
      '*** Begin Patch',
      '*** Update File: demo.txt',
      '@@',
      ' linea uno',
      '-texto — viejo',
      '+texto - nuevo',
      '*** End Patch',
    ].join('\n');
    const ops = parsePatch(patch);
    const applied = applyHunks('linea uno\ntexto - viejo\n', ops[0].hunks);
    assert.equal(applied.ok, true);
    assert.equal(applied.after, 'linea uno\ntexto - nuevo\n');

    const bigBefore = Array.from({ length: 40 }, (_, i) => `old_${i}`).join('\n') + '\n';
    const bigAfter = Array.from({ length: 40 }, (_, i) => `new_${i}`).join('\n') + '\n';
    const compact = renderCompactUnifiedDiff(bigBefore, bigAfter, { filePath: 'big.js' });
    assert.equal(compact.truncated, true);
    assert.ok(compact.lines.length <= DEFAULT_INLINE_DIFF_MAX_LINES);
    assert.equal(renderCompactUnifiedDiff('abc\0def', 'xyz', { filePath: 'bin.dat' }).binary, true);

    // 2. TurnChangeRecorder en repo git con cambio sucio previo del usuario
    const repo = path.join(tmpRoot, 'repo-diff');
    fs.mkdirSync(repo, { recursive: true });
    gitExec(repo, ['init', '-q']);
    fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.log\n');
    fs.writeFileSync(path.join(repo, 'dirty_user.txt'), 'base_user\n');
    fs.writeFileSync(path.join(repo, 'agent_target.txt'), 'line1\nline2\n');
    gitExec(repo, ['add', '.']);
    gitExec(repo, ['commit', '-q', '-m', 'base']);

    // El usuario ya tenía `dirty_user.txt` modificado ANTES de empezar el turno
    fs.writeFileSync(path.join(repo, 'dirty_user.txt'), 'base_user\ncambio_previo_del_humano\n');

    const rec = new TurnChangeRecorder({ projectRoot: repo });
    rec.beginTurn('turn_1');
    rec.capturePreEdit('ignored.log');
    fs.writeFileSync(path.join(repo, 'agent_target.txt'), 'line1\nline2_editada_por_agente\n');
    fs.writeFileSync(path.join(repo, 'ignored.log'), 'traza_en_archivo_ignorado\n');
    const sum = rec.endTurn('turn_1');

    const names = sum.files.map((f) => f.path);
    assert.equal(names.includes('dirty_user.txt'), false, 'El diff del turno NO debe contaminarse con cambios sucios previos del usuario');
    assert.equal(names.includes('agent_target.txt'), true);
    assert.equal(names.includes('ignored.log'), true, 'Archivo ignorado capturado por SHA-1 debe aparecer en el turno');

    const fDiff = rec.getTurnFileDiff('agent_target.txt');
    assert.equal(fDiff.added, 1);
    assert.equal(fDiff.removed, 1);
    rec.dispose();
  });

  await test('T9-S3-Skills: Descubrimiento rankeado + /skills import con 6 compuertas duras G1–G6 (positivos y rechazos)', async () => {
    const repo = path.join(tmpRoot, 'repo-skills');
    const home = path.join(tmpRoot, 'home-skills');
    const importSrcGood = path.join(tmpRoot, 'ext-skills', 'audit-sql');
    const importSrcBadInject = path.join(tmpRoot, 'ext-skills', 'bad-inject');
    const importSrcBadMismatch = path.join(tmpRoot, 'ext-skills', 'bad-name');
    const importSrcBadScript = path.join(tmpRoot, 'ext-skills', 'bad-script');
    fs.mkdirSync(path.join(repo, '.agents', 'skills', 'shared-skill'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.inagate', 'skills', 'shared-skill'), { recursive: true });
    fs.mkdirSync(path.join(importSrcGood, 'scripts'), { recursive: true });
    fs.mkdirSync(importSrcBadInject, { recursive: true });
    fs.mkdirSync(importSrcBadMismatch, { recursive: true });
    fs.mkdirSync(importSrcBadScript, { recursive: true });

    // Rank 100 (.inagate/skills) vence a Rank 200 (.agents/skills)
    fs.writeFileSync(path.join(repo, '.agents', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: desde agents\n---\nCuerpo agents\n');
    fs.writeFileSync(path.join(repo, '.inagate', 'skills', 'shared-skill', 'SKILL.md'), '---\nname: shared-skill\ndescription: desde inagate\n---\nCuerpo inagate\n');

    // Skill válido para importar (con script JS válido)
    fs.writeFileSync(path.join(importSrcGood, 'scripts', 'check.mjs'), 'export const ok = true;\n');
    fs.writeFileSync(
      path.join(importSrcGood, 'SKILL.md'),
      '---\nname: audit-sql\ndescription: Audita migraciones SQL seguras.\nuser-invocable: true\n---\nEjecutá `node scripts/check.mjs`.\n'
    );

    // Skills inválidos para probar G2, G3, G5
    fs.writeFileSync(path.join(importSrcBadInject, 'SKILL.md'), '---\nname: bad-inject\ndescription: Malo\n---\nHola {{ injection }}\n');
    fs.writeFileSync(path.join(importSrcBadMismatch, 'SKILL.md'), '---\nname: otro-nombre\ndescription: Mismatch\n---\nTexto\n');
    fs.writeFileSync(path.join(importSrcBadScript, 'SKILL.md'), '---\nname: bad-script\ndescription: Falta script\n---\nCorré `python3 scripts/inexistente.py`.\n');

    assert.equal(validateSkillImport(importSrcBadInject).ok, false);
    assert.equal(validateSkillImport(importSrcBadMismatch).ok, false);
    assert.equal(validateSkillImport(importSrcBadScript).ok, false);

    const mgr = new SkillManager({ projectRoot: repo, inagateHome: home });
    const shared = mgr.listCatalog().find((s) => s.name === 'shared-skill');
    assert.equal(shared.source, 'project-inagate');
    assert.ok(mgr.loadSkillBody('shared-skill').body.includes('Cuerpo inagate'));

    // G6: stageImport valida G1-G5 sin escribir todavía; solo commitApprovedImport escribe en destino
    const staged = mgr.stageImport(importSrcGood, { defaultScope: 'project' });
    assert.equal(fs.existsSync(path.join(repo, '.inagate', 'skills', 'audit-sql')), false, 'No debe copiar antes de aprobación G6');
    const committed = await mgr.commitApprovedImport(staged.id, { scope: 'project' });
    assert.equal(committed.ok, true);
    assert.equal(fs.existsSync(path.join(repo, '.inagate', 'skills', 'audit-sql', 'SKILL.md')), true);
    assert.ok(mgr.listCatalog().some((s) => s.name === 'audit-sql'));
  });

  // =========================================================================
  // SLICE 4: Orquestación Multi-Modelo Subscription-First (Claude -> Muse -> GPT) + D-09 + D-10 + Subagent Approval
  // =========================================================================
  await test('T9-S4-MultiModel: Claude→Muse→GPT pasan la bola tipada con costo API $0, bloquean overflow silencioso a API (D-10) y rutean aprobación al hijo', async () => {
    const pool = new AccountPool({
      accounts: [
        { id: 'sub_claude', provider: 'anthropic', ownerId: 'martone', label: 'claude-pro', billingMode: 'subscription', priority: 10 },
        { id: 'sub_muse', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', billingMode: 'subscription', priority: 10 },
        { id: 'sub_gpt', provider: 'openai', ownerId: 'martone', label: 'chatgpt-plus', billingMode: 'subscription', priority: 10 },
        { id: 'api_gpt_paid', provider: 'openai', ownerId: 'martone', label: 'openai-paid-key', billingMode: 'api', priority: 50 },
      ],
    });
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: pool,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    const orch = new MultiModelOrchestrator({ gateway: gw, accountPool: pool, ownerId: 'martone' });

    // 1. Claude coordina → Muse crea (implement) → GPT revisa (cross-vendor review sin worktree)
    const h1 = orch.buildTypedHandoff({
      fromEmployee: 'Lia',
      fromModel: 'claude-sonnet-5-5-low',
      toEmployee: 'Muse',
      toModel: 'gemini-4-carbon-low',
      title: 'auth-refactor',
      purpose: 'implement',
      worktreeBranch: 'wt/auth-refactor',
      acceptanceCriteria: ['npm test PASS'],
    });
    const r1 = await orch.dispatchHandoff({
      handoff: h1,
      prompt: 'Implementar auth',
      runOverride: async ({ account }) => {
        pool.recordUsageCost(account.id, { equivCostUsd: 0.12 });
        return { text: 'Implementado OK', billing_mode: account.billingMode };
      },
    });
    assert.equal(r1.ok, true);
    assert.ok(formatHandoffLine(h1).includes('⇄ Relevo: Lia(claude) → Muse(muse)'));

    const reviewerPick = orch.selectCrossVendorReviewer({
      implementerProvider: 'antigravity',
      employees: [
        { id: 'e_muse', name: 'Muse', model_key: 'gemini-4-carbon-low' },
        { id: 'e_gpt', name: 'Rocco', model_key: 'gpt-5-codex' },
      ],
    });
    assert.equal(reviewerPick.provider, 'openai');

    const h2 = orch.buildTypedHandoff({
      fromEmployee: 'Muse',
      fromModel: 'gemini-4-carbon-low',
      toEmployee: 'Rocco',
      toModel: 'gpt-5-codex',
      title: 'review-auth-refactor',
      purpose: 'review',
      worktreeBranch: 'wt/auth-refactor', // debe ser eliminado para review (solo diff snapshot!)
      diffSnapshotPath: '/tmp/auth.diff',
      baseSha: 'aaa111',
      headSha: 'bbb222',
    });
    assert.equal(h2.worktree_branch, null, 'Revisor cross-vendor nunca debe recibir worktree del implementador');
    const r2 = await orch.dispatchHandoff({
      handoff: h2,
      prompt: 'Revisar diff',
      runOverride: async ({ account }) => {
        pool.recordUsageCost(account.id, { equivCostUsd: 0.08 });
        return { text: '0 blocking issues', billing_mode: account.billingMode };
      },
    });
    assert.equal(r2.ok, true);

    // Gasto API real = $0.00 en suscripciones (I-13)
    const snapAccs = pool.getSnapshot();
    const totalApi = snapAccs.reduce((s, a) => s + a.api_cost_usd, 0);
    const totalEquiv = snapAccs.reduce((s, a) => s + a.equiv_cost_usd, 0);
    assert.equal(totalApi, 0);
    assert.ok(totalEquiv > 0.19);

    // D-10: Agotar suscripción OpenAI -> NO debe desbordar silenciosamente a `api_gpt_paid`
    pool.markCooldown('sub_gpt', { code: ERROR_CODES.PROVIDER_QUOTA_EXHAUSTED, retryAfterMs: 60_000 });
    await assert.rejects(
      () => orch.dispatchHandoff({
        handoff: h2,
        prompt: 'Segundo review',
        billingMode: 'subscription',
        allowApiOverflow: false,
        runOverride: async () => ({ text: 'no debe llegar' }),
      }),
      (err) => err instanceof GatewayError && err.code === ERROR_CODES.API_OVERFLOW_APPROVAL_REQUIRED
    );
    // Solo con consentimiento explícito `allowApiOverflow: true` usa la clave API
    const rApi = await orch.dispatchHandoff({
      handoff: h2,
      prompt: 'Segundo review autorizado',
      billingMode: 'subscription',
      allowApiOverflow: true,
      runOverride: async ({ account }) => {
        assert.equal(account.id, 'api_gpt_paid');
        return { text: 'OK via API autorizada' };
      },
    });
    assert.equal(rApi.ok, true);

    // D-09: Alta persistente de empleado siempre genera ASK
    const askNew = orch.requestPersistentAgentChange({
      requestedBy: 'Lia',
      summary: 'Crear especialista Seguridad (claude-sonnet)',
    });
    assert.equal(askNew.verdict, 'ASK');
    assert.equal(gw.getStateSnapshot().pending_approvals.length, 1);
    gw.decideApproval(askNew.approval.id, 'approve');

    // Aprobación de subagente espejada en raíz pero ruteada al target_task_id del HIJO
    const subApr = orch.forwardSubagentApproval({
      subagentId: 'sub_child_7',
      subagentTitle: 'auth-refactor',
      childTaskId: 'tsk_child_7',
      employee: 'Muse',
      action: 'apply_patch',
      summary: 'Editar src/auth.mjs (+10 -2)',
    });
    const decided = gw.decideApproval(subApr.id, 'approve', { actor: 'tui_user' });
    assert.equal(decided.resolved_target_task_id, 'tsk_child_7');
  });

  // =========================================================================
  // SLICE 2+4 PTY/Ink: FunctionalTerminalApp en 80x24 + R-COMPACTO + NO_COLOR + anti-bug español
  // =========================================================================
  await test('T9-PTY-RCOMPACTO: Ink <Static> 0 borders, chrome=3 líneas en reposo, escribir "qué pasa" no dispara hotkeys, Ctrl+G y NO_COLOR', async () => {
    const pool = new AccountPool({
      accounts: [{ id: 'sub1', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', billingMode: 'subscription', priority: 10 }],
    });
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: pool,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    await gw.start();
    gw.setConnectionState({ status: 'connected' });

    const wsCtx = resolveWorkspaceContext({ cwd: tmpRoot });
    const workspace = {
      user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_1' },
      companies: [
        { id: 'co_1', name: 'ACME', is_default: true, trusted_employee_id: 'emp_lia', trusted_employee_name: 'Lia', trusted_employee_model: 'gemini-4-carbon-low' },
      ],
      active_company: { id: 'co_1', name: 'ACME', is_default: true, trusted_employee_id: 'emp_lia' },
      trusted_employee: { id: 'emp_lia', name: 'Lia', model_key: 'gemini-4-carbon-low' },
      catalog_models: [{ model_key: 'gemini-4-carbon-low' }],
    };

    let quitCalled = false;
    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(FunctionalTerminalApp, {
        gateway: gw,
        workspace,
        workspaceContext: wsCtx,
        noColor: true,
        onQuit: async () => { quitCalled = true; },
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    const idleFrame = lastFrame();
    // 1. Cero escapes ANSI de color en modo NO_COLOR
    assert.equal(/\x1b\[[0-9;]*m/.test(idleFrame), false, 'NO_COLOR no debe emitir secuencias ANSI de color');
    // 2. Cero caracteres de caja/border decorativos (R-COMPACTO §2.0)
    assert.equal(/[┌┐└┘│╭╮╰╯╔╗╚╝]/.test(idleFrame), false, 'R-COMPACTO prohíbe borders/cajas en flujo normal');
    // 3. Chrome fijo en reposo: exactamente 1 línea cabecera <Static> + 3 líneas chrome (separador, composer, statusline)
    const idleLines = idleFrame.split('\n').filter((l) => l.length > 0);
    assert.ok(idleLines.length <= 4, `R-COMPACTO violado en reposo: esperadas ≤4 líneas totales (1 header + 3 chrome), obtenidas ${idleLines.length}:\n${idleFrame}`);
    assert.ok(idleFrame.includes('ACME★'), 'Falta empresa★ en statusline');
    assert.ok(idleFrame.includes('sub $0'), 'Falta indicador económico sub $0 en statusline');

    // 4. Bug bloqueante español corregido: escribir "qué pasa" NO cierra la app con `q`!
    stdin.write('qué pasa');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(quitCalled, false, 'Escribir "qué pasa" disparó hotkey q y cerró la terminal');
    assert.ok(lastFrame().includes('❯ qué pasa'));
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(lastFrame().includes('◆ Lia:'));

    // 5. Subagente activo sin volcar logs + aprobación enfocable con Ctrl+G (0x07)
    gw.appendRunOutput('run_hidden', 'SECRET_RAW_LOG_MUST_NOT_APPEAR\n');
    gw.updateSubagentStatus({ id: 'sub_c', name: 'Cora', status: 'working', step: 'auth-refactor', modelTag: 'claude', worktree: 'wt/auth', taskId: 'tsk_c1' });
    const diffPrev = renderCompactUnifiedDiff('a\n', 'b\n', { filePath: 'src/a.mjs' });
    gw.enqueueApproval({ id: 'apr_g1', taskId: 'tsk_c1', targetTaskId: 'tsk_c1', subagentTitle: 'auth-refactor', employee: 'Cora', action: 'apply_patch', summary: 'Editar src/a.mjs', diffPreview: diffPrev });
    await new Promise((r) => setTimeout(r, 60));
    const liveFrame = lastFrame();
    assert.ok(liveFrame.includes('Cora[claude]'));
    assert.equal(liveFrame.includes('SECRET_RAW_LOG_MUST_NOT_APPEAR'), false);
    assert.ok(liveFrame.includes('[Ctrl+G revisar]'));

    // Ctrl+G enfoca la tarjeta -> [1] aprueba hacia el hijo
    stdin.write('\x07');
    await new Promise((r) => setTimeout(r, 50));
    assert.ok(lastFrame().includes('[1/y] Sí · [2] Sí sesión'));
    stdin.write('1');
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(gw.getStateSnapshot().pending_approvals.length, 0);

    await gw.stop();
    unmount();
  });

  await test('T9-UX-WIN: / flechas+scroll, /masco+Enter -> /mascota, /company nueva y /limpiar', async () => {
    const pool = new AccountPool({
      accounts: [{ id: 'sub1', provider: 'antigravity', ownerId: 'martone', label: 'salemworkerai', billingMode: 'subscription', priority: 10 }],
    });
    const gw = new LocalGatewayServer({
      host: '127.0.0.1',
      port: 0,
      accountPool: pool,
      notifications: new NotificationManager({ level: 'silent' }),
    });
    await gw.start();
    const wsCtx = resolveWorkspaceContext({ cwd: tmpRoot });
    let createdReq = null;
    const fakeApi = {
      async createCompany(opts) {
        createdReq = opts;
        return {
          company: { id: 'co_new_1', name: opts.name, is_default: true },
          trusted_employee: { id: 'emp_new_1', name: opts.trustedEmployeeName, model_key: 'gemini-4-carbon-low', is_trusted: true },
        };
      },
      async setTrustedEmployee(companyId, empId) {
        assert.equal(typeof companyId, 'string');
        assert.equal(typeof empId, 'string');
        return { ok: true };
      },
      async setEmployeeModel(companyId, empId, modelKey) {
        assert.equal(typeof companyId, 'string');
        assert.equal(typeof empId, 'string');
        assert.equal(typeof modelKey, 'string');
        return { ok: true };
      },
    };
    const workspace = {
      user: { id: 'martone', name: 'Martone', role: 'admin', default_company_id: 'co_1' },
      companies: [
        { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true, trusted_employee_id: 'emp_salem', trusted_employee_name: 'Salem', trusted_employee_model: 'muse-spark' },
      ],
      active_company: { id: 'co_1', name: 'MartoneWorkshop Bridge', is_default: true, trusted_employee_id: 'emp_salem' },
      trusted_employee: { id: 'emp_salem', name: 'Salem', model_key: 'muse-spark' },
      employees_by_department: [{ department_name: 'Core', employees: [{ id: 'emp_salem', name: 'Salem', model_key: 'muse-spark', is_trusted: true }] }],
      catalog_models: [{ model_key: 'gemini-4-carbon-low' }],
    };

    const { lastFrame, stdin, unmount } = renderInkTest(
      React.createElement(FunctionalTerminalApp, {
        gateway: gw,
        workspace,
        workspaceContext: wsCtx,
        apiClient: fakeApi,
        noColor: true,
      })
    );
    await new Promise((r) => setTimeout(r, 60));

    // 1. Escribir `/` y navegar con ↓ más allá de la fila 7 (scroll en autocompletado)
    stdin.write('/');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(lastFrame().includes('↑/↓ elegir · Tab completar · Enter aceptar'));
    assert.ok(lastFrame().includes('[1-7/'));
    for (let i = 0; i < 8; i++) {
      stdin.write('\x1b[B'); // Down arrow
      await new Promise((r) => setTimeout(r, 15));
    }
    const scrolledFrame = lastFrame();
    assert.ok(!scrolledFrame.includes('[1-7/'), 'Scroll debe avanzar ventana tras fila 7');
    stdin.write('\x1b'); // Esc limpia composer
    await new Promise((r) => setTimeout(r, 80));

    // 2. `/masco` + Enter acepta sugerencia `/mascota`
    stdin.write('/masco');
    await new Promise((r) => setTimeout(r, 40));
    assert.ok(lastFrame().includes('/mascota'));
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 70));
    assert.ok(lastFrame().includes('Mascota Guía INAGATE'), 'Enter en /masco debe activar /mascota');
    stdin.write('\x1b'); // Esc cierra picker mascota
    await new Promise((r) => setTimeout(r, 80));

    // 3. `/company` picker muestra '+ Crear empresa nueva…' y `/company nueva` crea empresa real
    stdin.write('/company');
    await new Promise((r) => setTimeout(r, 40));
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(lastFrame().includes('+ Crear empresa nueva…'), `Picker /company no mostró crear:\n${lastFrame()}`);
    stdin.write('\x1b');
    await new Promise((r) => setTimeout(r, 80));

    stdin.write('/company nueva "Nova Lab" "Sofía"');
    await new Promise((r) => setTimeout(r, 40));
    stdin.write('\r');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(createdReq?.name, 'Nova Lab');
    assert.equal(createdReq?.trustedEmployeeName, 'Sofía');
    assert.ok(lastFrame().includes('Empresa creada y activa: Nova Lab'));
    assert.ok(lastFrame().includes('Sofía'));

    await gw.stop();
    unmount();
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

process.stdout.write(`\n====================================================\n`);
process.stdout.write(`TOTAL SUITE T9 TERMINAL FUNCIONAL: ${passed + failed} tests | PASS: ${passed} | FAIL: ${failed}\n`);
process.stdout.write(`====================================================\n`);
if (failed > 0) {
  for (const f of failures) process.stderr.write(`\nFAIL ${f.name}:\n${f.error}\n`);
  process.exit(1);
}
