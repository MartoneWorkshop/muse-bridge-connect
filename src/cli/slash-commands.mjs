/**
 * src/cli/slash-commands.mjs — Catálogo y motor de comandos `/` de la Terminal estilo `agy` (T8 Rediseñada).
 *
 * Cubre 100% de `CATEGORIZACION-TERMINAL-T8.md` (Categorías A, B, C, D y fusión de redundancias E):
 *   - Chat único con el empleado de confianza de la empresa activa (fusiona Chat + ScopeConversation).
 *   - `/company` switch estilo `/model` + `/company default` (empresa predeterminada fijable).
 *   - `/model` cambia el modelo del empleado de confianza.
 *   - `/empleados` agrupado por departamento (cambia modelo por empleado, designa confianza, crea).
 *   - `/mascota` vía prioritaria para crear empresa con empleado de confianza.
 *   - `/aprobar` bandeja individual unificada (fusiona AdminApprovals + ActionRequests).
 *   - `/tareas`, `/informes`, `/skills`, `/bugs`, `/bug`, `/canal`, `/memo`, `/pins`, `/buscar`,
 *     `/cuenta`, `/reconectar`, `/admin`, `/pausa`, `/estado`, `/actividad`, `/cuotas`, `/uso`, `/logs`, `/help`.
 */

import { classifyBangInput, BangShellRunner } from './bang-shell.mjs';
import { PermissionEngine } from './permissions.mjs';
import { ClientMessageQueue } from './queue-steer.mjs';
import { listWorkspaceFiles, saveWorkspaceCompanyMemory } from '../workspace/tree.mjs';
import { formatAccountsCompactReport } from '../gateway/agy-profiles.mjs';
import {
  CLOSED_PURPOSES,
  MultiModelOrchestrator,
  formatHandoffLine,
  inferProviderFromModelKey,
  isMuseModelKey,
} from '../gateway/orchestrator.mjs';
import { formatPresenceLabelEs, formatTurnClocksLine, PROVISIONAL_AGY_LABEL } from '../muse/waiter.mjs';

export const SLASH_COMMAND_CATALOG = Object.freeze([
  // Huecos de primera clase + Mascota
  { name: 'company', cat: 'A/C', shortcut: 'co', usage: '/company [nombre|id | nueva <nombre> [empleado] | default|pin [nombre|id]]', desc: 'Cambiar, crear empresa nueva o fijar predeterminada' },
  { name: 'model', cat: 'A/C', shortcut: 'mod', usage: '/model [modelo [effort] | <modelo> <prompt>]', desc: 'Cambiar modelo del empleado de confianza o correr 1 turno' },
  { name: 'empleados', cat: 'C', shortcut: 'emp', usage: '/empleados [modelo <emp> <modelo> | confianza <emp> | nuevo <nombre>]', desc: 'Ver empleados por departamento, cambiar modelo o designar confianza' },
  { name: 'delegar', cat: 'A/C', shortcut: 'del', requiresArg: true, usage: '/delegar <empleado> [implement|review|explore|search] <objetivo>', desc: 'Pasar la bola a otro empleado vía dispatchHandoff gobernado' },
  { name: 'mascota', cat: 'A', shortcut: '★', usage: '/mascota [empresa "<nombre>" ["empleado"] | help]', desc: 'Mascota Guía (crear empresa y empleado de confianza)' },
  { name: 'muse', cat: 'A/C', shortcut: 'mus', usage: '/muse [invitar "<nombre>" | confirmar <id> <huella> | estado | revocar <id>]', desc: 'Agente Muse personal de confianza (invitación, huellas, relojes)' },

  // Trabajo diario sobre árbol de trabajo (T9)
  { name: 'diff', cat: 'A', shortcut: 'dif', usage: '/diff [turno | git | <archivo>]', desc: 'Ver diffs del turno actual o working tree sin commitear' },
  { name: 'plan', cat: 'A', shortcut: 'S+Tab', usage: '/plan [mensaje | off]', desc: 'Menú guiado y modo planificación solo-lectura' },
  { name: 'context', cat: 'D', shortcut: 'ctx', usage: '/context', desc: 'Desglose de contexto cargado (AGENTS.md, skills, tools, historial)' },
  { name: 'resume', cat: 'A', shortcut: 'res', usage: '/resume [checkpoint_id]', desc: 'Reanudar conversación o checkpoint guardado' },
  { name: 'rewind', cat: 'A', shortcut: 'rwd', usage: '/rewind [pasos]', desc: 'Rebobinar conversación al checkpoint previo' },
  { name: 'btw', cat: 'A', shortcut: 'btw', requiresArg: true, usage: '/btw <pregunta>', desc: 'Pregunta lateral efímera sin ensuciar el hilo principal' },

  // Categoría A — Chat, canales y búsqueda
  { name: 'canal', cat: 'A', shortcut: '#', usage: '/canal [lista | nuevo <nombre> | <canal>]', desc: 'Cambiar o crear canal en la empresa activa' },
  { name: 'buscar', cat: 'A', shortcut: '^K', requiresArg: true, usage: '/buscar <consulta>', desc: 'Búsqueda global (atajo Ctrl+K)' },

  // Categoría B — Bandejas y Tienda de Skills
  { name: 'aprobar', cat: 'B', shortcut: '^G', usage: '/aprobar [lista | ver <id> | ok <id> | no <id>]', desc: 'Bandeja individual unificada de aprobaciones (Web↔Terminal)' },
  { name: 'tareas', cat: 'B', shortcut: '^S', usage: '/tareas [activas | todas | detener <id>]', desc: 'Bandeja real de tareas (Bridge + local) y kill-switch' },
  { name: 'skills', cat: 'B/C', shortcut: 'sk', usage: '/skills [buscar <q> | instalar <slug> [scope] | import <ruta> | reload]', desc: 'Skills locales (.agents/.inagate) + Tienda + import validado G1–G6' },
  { name: 'find-skills', cat: 'B', shortcut: 'pkg', usage: '/find-skills [buscar <q> | ver <slug> | instalar <slug> [project|user|company]]', desc: 'Tienda de skills: buscar, ver SKILL.md e instalar por alcance' },

  // Categoría C — Cuenta, administración y emergencia
  { name: 'cuentas', cat: 'C', shortcut: 'acc', usage: '/cuentas [conectar | refrescar | activar | modo auto|pedir | quitar | limpiar]', desc: 'Cambio manual asistido y pool de cuentas (cuota, switch auto/pedir OK)' },
  { name: 'cuenta', cat: 'C', shortcut: 'me', usage: '/cuenta [sesiones | revocar <id> | cerrar-otras]', desc: 'Ver usuario actual, rol, sesiones activas y pool de cuentas' },
  { name: 'estado', cat: 'C', shortcut: 'st', usage: '/estado', desc: 'Estado vivo real: Bridge, empresa, presencia Muse, cuentas y sesiones' },
  { name: 'reconectar', cat: 'C', shortcut: 'ws', usage: '/reconectar', desc: 'Reconectar enlace WebSocket v2 al Bridge' },
  { name: 'admin', cat: 'C', shortcut: 'adm', usage: '/admin [usuarios|proyectos|sesiones|permisos|auditoria]', desc: 'Panel real de administración (solo rol admin)' },
  { name: 'pausa', cat: 'C', shortcut: '⏸', usage: '/pausa [on|off]', desc: 'Pausa global de emergencia (poller_governance Web↔Terminal)' },

  // Categoría D — Lectura de uso y logs bajo demanda
  { name: 'uso', cat: 'D', shortcut: '$', usage: '/uso (alias /usage)', desc: 'Telemetría de consumo: suscripciones ($0 API) vs API por uso' },
  { name: 'logs', cat: 'D', shortcut: '^O', requiresArg: true, usage: '/logs <run_id>', desc: 'Tail de logs bajo demanda desde OutputRing local' },
  { name: 'limpiar', cat: 'D', shortcut: '⌫', usage: '/limpiar (alias /clear)', desc: 'Limpiar historial visible de la pantalla' },
  { name: 'salir', cat: 'D', shortcut: '^C', usage: '/salir', desc: 'Cerrar esta sesión de terminal limpiamente' },
  { name: 'help', cat: 'D', shortcut: '?', usage: '/help', desc: 'Mostrar todos los comandos disponibles por categoría A–D' },
]);

const SLASH_ALIASES = Object.freeze({
  usage: 'uso',
  exit: 'salir',
  quit: 'salir',
  clear: 'limpiar',
  relevo: 'delegar',
});

/**
 * Parsea una entrada `/comando`. Regla Omnigent `_repl.py:4351`: si el primer token contiene
 * un segundo `/` (ej. `/home/salem/app.js`), es una ruta de archivo, NO un comando `/`.
 */
export function parseSlashInput(rawInput) {
  const trimmed = String(rawInput || '').trim();
  if (!trimmed.startsWith('/')) {
    return { isCommand: false, text: trimmed };
  }
  const firstSpace = trimmed.search(/\s/);
  const firstToken = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  if (firstToken.length <= 1 || firstToken.slice(1).includes('/')) {
    return { isCommand: false, text: trimmed };
  }
  const tokens = trimmed.slice(1).match(/(?:[^\s"]+|"[^"]*")+/g) || [];
  const cleaned = tokens.map((t) => (t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1) : t));
  const rawCmd = String(cleaned[0] || '').toLowerCase();
  const cmd = SLASH_ALIASES[rawCmd] || rawCmd;
  const args = cleaned.slice(1);
  return { isCommand: true, command: cmd, rawCommand: rawCmd, args, raw: trimmed };
}

/**
 * Autocompletado `/` en 3 niveles (patrón Omnigent `_repl.py:8972-8999`):
 *   1) prefix match  2) substring en nombre  3) display label (nunca descripción).
 */
export function rankSlashCompletions(rawText, { skills = [], limit = 50 } = {}) {
  const s = String(rawText || '');
  if (!s.startsWith('/') || /\s/.test(s) || s.slice(1).includes('/')) return [];
  const q = s.slice(1).toLowerCase();
  const entries = [
    ...SLASH_COMMAND_CATALOG.map((c) => ({ name: `/${c.name}`, label: c.name, desc: c.desc, shortcut: c.shortcut || c.cat || '', kind: 'command', requiresArg: Boolean(c.requiresArg) })),
    ...skills
      .filter((sk) => sk && sk.user_invocable !== false)
      .map((sk) => ({ name: `/${sk.name}`, label: sk.name, desc: sk.description || 'skill local', shortcut: 'sk', kind: 'skill', requiresArg: false })),
  ];
  const prefix = [];
  const substr = [];
  const label = [];
  for (const e of entries) {
    const body = e.name.slice(1).toLowerCase();
    if (!q || body.startsWith(q)) prefix.push(e);
    else if (body.includes(q)) substr.push(e);
    else if (e.label.toLowerCase().includes(q)) label.push(e);
  }
  return [...prefix, ...substr, ...label].slice(0, limit);
}

/**
 * Autocompletado `@` para empleados de la empresa activa y archivos del árbol de trabajo.
 */
export function rankAtCompletions(rawText, { employees = [], projectRoot = null, limit = 50 } = {}) {
  const match = String(rawText || '').match(/(?:^|\s)@([^\s]*)$/);
  if (!match) return [];
  const q = match[1].toLowerCase();
  const items = [];
  for (const emp of employees) {
    const name = String(emp.name || emp.id || '');
    if (!q || name.toLowerCase().includes(q)) {
      items.push({ kind: 'employee', token: `@${name.split(/\s+/)[0]}`, label: `${name} (${emp.model_key || 'default'})` });
    }
  }
  if (projectRoot) {
    for (const rel of listWorkspaceFiles(projectRoot, { query: q, limit })) {
      items.push({ kind: 'file', token: `@${rel}`, label: rel });
    }
  }
  return items.slice(0, limit);
}

/**
 * Gestor de estado de la sesión de Terminal estilo `agy`:
 * mantiene empresa activa, empresa predeterminada, empleado de confianza (o fallback sin delegación),
 * empleados por departamento, catálogo de modelos y delega operaciones a la API del Bridge o handlers locales.
 */
export class TerminalSessionController {
  constructor({
    workspace = null,
    workspaceContext = null,
    gateway = null,
    bridgeClient = null,
    apiClient = null,
    permissionEngine = null,
    messageQueue = null,
    bangShell = null,
    turnChanges = null,
    skillManager = null,
    orchestrator = null,
    inagateHome = null,
  } = {}) {
    this.gateway = gateway;
    this.bridgeClient = bridgeClient;
    this.apiClient = apiClient;
    this.workspaceContext = workspaceContext || null;
    this.inagateHome = inagateHome;
    this.permissionEngine = permissionEngine || new PermissionEngine();
    this.messageQueue = messageQueue || new ClientMessageQueue();
    this.bangShell = bangShell || new BangShellRunner({ cwd: workspaceContext?.cwd || process.cwd() });
    this.turnChanges = turnChanges || null;
    this.skillManager = skillManager || null;
    this.orchestrator = orchestrator || null;
    this.state = this._normalizeWorkspace(workspace || {});
    this.activeChannel = 'general';
    this.pins = [];
    this.messages = [];
    this.checkpoints = [];
    this.activity = [];
    this.bugs = [];
    this.reports = [];
    this.skills = [];
    this.planDraft = null;
    this.museMaxWaitSec = 20; // espera máxima por respuesta del agente Muse antes del vocero provisional
  }

  getAllEmployeesFlat() {
    const out = [];
    for (const dept of this.state.employees_by_department || []) {
      for (const emp of dept.employees || []) {
        out.push({ ...emp, department_name: dept.department_name });
      }
    }
    return out;
  }

  recordCheckpoint(label = '') {
    const cp = {
      id: `cp_${this.checkpoints.length + 1}`,
      label: label || `turno-${this.checkpoints.length + 1}`,
      messageCount: this.messages.length,
      companyId: this.state.active_company?.id || null,
      ts: new Date().toISOString(),
    };
    this.checkpoints.push(cp);
    return cp;
  }

  _normalizeWorkspace(ws) {
    const authRequired = Boolean(ws?.auth_required);
    const companies = authRequired ? [] : (Array.isArray(ws.companies) ? ws.companies : []);
    const activeCompany = authRequired ? null : (ws.active_company || companies.find((c) => c.is_default) || companies[0] || null);
    const trustedEmployee = authRequired ? null : (ws.trusted_employee || null);
    const fallbackMode = authRequired ? false : !trustedEmployee;
    const rawModels = authRequired ? [] : (Array.isArray(ws.catalog_models) ? ws.catalog_models : []);
    const seenModels = new Set();
    const dedupedModels = [];
    for (const m of rawModels) {
      const key = String(m?.model_key || '').trim();
      if (!key || seenModels.has(key)) continue;
      seenModels.add(key);
      dedupedModels.push(m);
    }
    return {
      user: ws.user || { id: 'local', name: 'Usuario', role: 'user', default_company_id: null },
      auth_required: authRequired,
      companies,
      active_company: activeCompany,
      trusted_employee: trustedEmployee,
      muse_binding: authRequired ? null : (ws.muse_binding || null),
      fallback_mode: fallbackMode,
      delegation_allowed: !authRequired && !fallbackMode,
      fallback_notice: (!authRequired && fallbackMode)
        ? 'Sin empleado de confianza en esta empresa: operando en modo directo sin delegación. Ejecutá /mascota para crear uno o /empleados confianza <nombre>.'
        : null,
      employees_by_department: authRequired ? [] : (Array.isArray(ws.employees_by_department) ? ws.employees_by_department : []),
      catalog_models: dedupedModels,
      pending_approvals: authRequired ? [] : (Array.isArray(ws.pending_approvals) ? ws.pending_approvals : []),
    };
  }

  updateWorkspace(nextWs) {
    this.state = this._normalizeWorkspace(nextWs);
    return this.state;
  }

  findEmployee(query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return null;
    for (const dept of this.state.employees_by_department) {
      for (const emp of dept.employees || []) {
        if (emp.id.toLowerCase() === q || emp.name.toLowerCase() === q || emp.name.toLowerCase().includes(q)) {
          return { ...emp, department_name: dept.department_name };
        }
      }
    }
    return null;
  }

  _buildEmployeePrompt({ employee, history = [], userText, runtimeCtx = null, planMode = false }) {
    const coName = this.state.active_company?.name || 'INAGATE';
    const lines = [
      `Sos ${employee?.name || 'Asistente'}, empleado de confianza de la empresa "${coName}" en INAGATE.`,
    ];
    if (employee?.role_title) lines.push(`Rol: ${employee.role_title}`);
    if (employee?.summary) lines.push(`Resumen: ${employee.summary}`);
    if (employee?.base_context) lines.push(`Contexto base: ${String(employee.base_context).slice(0, 1500)}`);
    if (employee?.doctrine) lines.push(`Doctrina: ${String(employee.doctrine).slice(0, 1000)}`);
    if (runtimeCtx) lines.push(runtimeCtx);
    const agentsText = this.workspaceContext?.instructions?.combined_text;
    if (agentsText) lines.push(`Instrucciones del repo (AGENTS.md):\n${String(agentsText).slice(0, 2500)}`);
    if (planMode) {
      lines.push('MODO PLAN (SOLO LECTURA): No propongas ni ejecutes escrituras ni comandos destructivos. Respondé con análisis y plan claro paso a paso en español.');
    }
    lines.push('Respondé en español, de forma directa, útil y concisa.');
    const recent = (Array.isArray(history) && history.length > 0 ? history : this.messages).slice(-8);
    if (recent.length > 0) {
      lines.push('--- Historial reciente ---');
      for (const m of recent) {
        const who = m.sender_type === 'employee' || m.role === 'assistant' ? (employee?.name || 'Empleado') : 'Usuario';
        const body = String(m.content || m.body || m.text || '').slice(0, 800);
        if (body) lines.push(`${who}: ${body}`);
      }
      lines.push('--- Mensaje actual ---');
    }
    lines.push(`Usuario: ${userText}`);
    return lines.join('\n');
  }

  _pickExecutionProvider(modelKey) {
    const preferred = inferProviderFromModelKey(modelKey);
    const ownerId = this.state.user?.id && this.state.user.id !== 'local' ? this.state.user.id : 'local';
    const pool = this.gateway?.accountPool;
    if (!pool) {
      // Cliente adjunto o gateway sin pool local en memoria: delegar al gateway
      const snapAccounts = this.gateway?.getStateSnapshot?.()?.accounts || [];
      if (this.gateway?.isAttachedClient) {
        if (snapAccounts.length === 0) return { provider: null, reason: 'no_accounts' };
        const hasPref = snapAccounts.some((a) => a.provider === preferred);
        return { provider: hasPref ? preferred : snapAccounts[0].provider, ownerId };
      }
      return { provider: null, reason: 'no_accounts' };
    }
    const allAccounts = pool.getSnapshot();
    if (allAccounts.length === 0) return { provider: null, reason: 'no_accounts' };
    const prefEligible = pool.getEligibleAccounts({ ownerId, provider: preferred });
    if (prefEligible.length > 0) return { provider: preferred, ownerId };
    // Fallback por ownerId='local' si el pool se guardó bajo local
    const prefLocal = pool.getEligibleAccounts({ ownerId: 'local', provider: preferred });
    if (prefLocal.length > 0) return { provider: preferred, ownerId: 'local' };
    // Subscription-First: preferir antigravity si hay cuenta viva, luego cualquier proveedor conectado
    const order = ['antigravity', ...new Set(allAccounts.map((a) => a.provider))];
    for (const p of order) {
      if (pool.getEligibleAccounts({ ownerId, provider: p }).length > 0) return { provider: p, ownerId };
      if (pool.getEligibleAccounts({ ownerId: 'local', provider: p }).length > 0) return { provider: p, ownerId: 'local' };
    }
    return { provider: null, reason: 'all_accounts_exhausted' };
  }

  async _executeEmployeeReply({ employee, modelKey, prompt, taskPrefix = 'chat' }) {
    if (!this.gateway?.executeThroughPool) {
      return { ok: false, reason: 'no_gateway', text: 'Gateway local no disponible para ejecutar la respuesta. Revisá `inagate doctor`.' };
    }
    const picked = this._pickExecutionProvider(modelKey);
    if (!picked.provider) {
      if (picked.reason === 'all_accounts_exhausted') {
        return {
          ok: false,
          reason: 'all_accounts_exhausted',
          text: 'Todas tus cuentas conectadas están sin cuota o en cooldown. Abrí /cuentas para revisar renovación o conectar otra cuenta.',
        };
      }
      return {
        ok: false,
        reason: 'no_accounts',
        text: 'No hay ninguna cuenta de modelo conectada todavía para que el empleado responda. Ejecutá /cuentas para conectar una cuenta (por ej. agy) y volvé a escribir.',
      };
    }
    try {
      const taskId = `${taskPrefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`;
      // `muse-*` no existe en agy: si el proveedor elegido no es Muse, no se pasa `--model` (agy usa su default)
      const execModel = (isMuseModelKey(modelKey) && picked.provider !== 'muse') ? undefined : (modelKey || undefined);
      const res = await this.gateway.executeThroughPool({
        taskId,
        ownerId: picked.ownerId || 'local',
        provider: picked.provider,
        model: execModel,
        effort: employee?.default_effort || undefined,
        prompt,
        cwd: this.workspaceContext?.project_root || process.cwd(),
      });
      const text = String(res?.text || '').trim();
      if (!text) {
        return { ok: false, reason: 'empty_reply', text: `El proveedor (${picked.provider}) devolvió una respuesta vacía. Revisá /cuentas o /logs ${taskId}.` };
      }
      return { ok: true, provider: picked.provider, text };
    } catch (err) {
      return { ok: false, reason: 'exec_error', text: `No se pudo generar la respuesta (${picked.provider}): ${err?.message || String(err)}. Revisá /cuentas.` };
    }
  }

  _ensureOrchestrator() {
    if (this.orchestrator) return this.orchestrator;
    if (!this.gateway) return null;
    const ownerId = this.state.user?.id && this.state.user.id !== 'local' ? this.state.user.id : 'local';
    this.orchestrator = new MultiModelOrchestrator({
      gateway: this.gateway,
      bridgeClient: this.bridgeClient,
      apiClient: this.apiClient,
      ownerId,
    });
    return this.orchestrator;
  }

  /**
   * Camino vivo de Terminal para `MultiModelOrchestrator.dispatchHandoff`:
   * invocado por `/delegar` (`/relevo`) y por `@<empleado> <mensaje>` cuando hay
   * Empleado de Confianza habilitado. Registra el pase de bola, actualiza estado
   * en vivo del subagente y ejecuta sobre el pool/gateway real sin volcar transcripts.
   */
  async _dispatchEmployeeHandoff({
    targetEmp,
    purpose = 'implement',
    objective,
    modelOverride = null,
    ephemeralBtw = false,
  } = {}) {
    if (!this.state.delegation_allowed) {
      return {
        ok: false,
        kind: 'delegation_blocked',
        code: 'DELEGATION_POLICY_BLOCKED',
        text: this.state.fallback_notice || 'Delegación bloqueada: la empresa no tiene Empleado de Confianza asignado.',
      };
    }
    const cleanPurpose = CLOSED_PURPOSES.includes(purpose) ? purpose : 'implement';
    if (this.permissionEngine.isPlanMode() && cleanPurpose === 'implement') {
      return {
        ok: false,
        kind: 'delegation_blocked',
        code: 'PLAN_MODE_READ_ONLY',
        text: 'Modo Plan (solo lectura): /delegar con propósito `implement` está bloqueado. Usá `review`, `explore` o `search`, o salí de /plan.',
      };
    }
    const orch = this._ensureOrchestrator();
    if (!orch) {
      return {
        ok: false,
        kind: 'error',
        code: 'ADAPTER_NOT_FOUND',
        text: 'Gateway/Orchestrator no disponible para despachar handoff. Revisá `inagate doctor`.',
      };
    }
    const targetModel = modelOverride || targetEmp.model_key || 'default';
    const picked = this._pickExecutionProvider(targetModel);
    if (!picked.provider) {
      const msg = picked.reason === 'all_accounts_exhausted'
        ? 'Todas tus cuentas conectadas están sin cuota o en cooldown. Abrí /cuentas para revisar renovación.'
        : 'No hay ninguna cuenta de modelo conectada para despachar el relevo. Ejecutá /cuentas para conectar una cuenta.';
      return { ok: false, kind: 'error', code: picked.reason || 'no_accounts', text: msg };
    }
    const trusted = this.state.trusted_employee;
    const handoff = orch.buildTypedHandoff({
      fromEmployee: trusted?.name || 'confianza',
      fromModel: trusted?.model_key || 'default',
      toEmployee: targetEmp.name,
      toModel: targetModel,
      title: String(objective || '').slice(0, 60),
      purpose: cleanPurpose,
    });
    const runtimeCtx = this.workspaceContext?.runtime_context_line || null;
    const prompt = this._buildEmployeePrompt({
      employee: targetEmp,
      history: [],
      userText: objective,
      runtimeCtx,
      planMode: this.permissionEngine.isPlanMode() || cleanPurpose === 'review',
    });
    try {
      const dispatched = await orch.dispatchHandoff({
        handoff,
        prompt,
        cwd: this.workspaceContext?.project_root || process.cwd(),
        depth: 1,
        delegationAllowed: this.state.delegation_allowed,
        providerOverride: picked.provider,
        ownerIdOverride: picked.ownerId || 'local',
        effort: targetEmp?.default_effort || undefined,
      });
      const replyText = String(dispatched?.result?.text || '').trim();
      if (!replyText) {
        return {
          ok: false,
          kind: 'handoff_empty_reply',
          handoff,
          line: dispatched.line,
          text: `El relevo hacia ${targetEmp.name} (${picked.provider}) devolvió una respuesta vacía.`,
        };
      }
      const handoffMsg = {
        id: `msg_${Date.now()}_hoff`,
        sender: 'Orquestador',
        role: 'system',
        channel: this.activeChannel,
        handoff,
        text: dispatched.line || formatHandoffLine(handoff),
        ts: new Date().toISOString(),
      };
      const reply = {
        id: `msg_${Date.now()}_del`,
        sender: `${targetEmp.name} (relevo:${cleanPurpose})`,
        employee_id: targetEmp.id,
        model_key: targetModel,
        role: 'assistant',
        channel: this.activeChannel,
        delegation_allowed: true,
        handoff_id: handoff.id,
        text: replyText,
        ts: new Date().toISOString(),
      };
      if (!ephemeralBtw) {
        this.messages.push(handoffMsg);
        this.messages.push(reply);
      }
      return {
        ok: true,
        kind: 'handoff_dispatched',
        handoff,
        line: dispatched.line || formatHandoffLine(handoff),
        employee: targetEmp,
        provider: picked.provider,
        message: reply,
        text: replyText,
        usage: dispatched?.result?.usage || null,
      };
    } catch (err) {
      return {
        ok: false,
        kind: 'handoff_error',
        code: err?.code || 'HANDOFF_FAILED',
        handoff,
        text: `Error en relevo hacia ${targetEmp.name}: ${err?.message || String(err)}`,
      };
    }
  }

  /**
   * Envío de chat libre al empleado de confianza (o fallback claro sin delegación si no existe).
   * Registra turnos en `scope_conversations` (`POST /api/terminal/chat`) y ejecuta respuesta REAL
   * localmente vía `gateway.executeThroughPool(...)` (Subscription-First).
   */
  async handleChatMessage(text, { modelOverride = null, ephemeralBtw = false, onStatusUpdate = null } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, kind: 'empty', text: '' };

    // Plegar salidas previas de `!<cmd>` en el contexto del turno (patrón Omnigent `_repl.py:4390`)
    const promptWithBang = ephemeralBtw ? clean : this.bangShell.consumePendingForPrompt(clean);
    const runtimeCtx = this.workspaceContext?.runtime_context_line || null;

    // Soporte `@<empleado> <mensaje>` sin salir del chat del de confianza:
    // si hay delegación habilitada + gateway/orchestrator vivo, enruta vía `dispatchHandoff`.
    const atEmpMatch = clean.match(/^@([a-zA-Z0-9_.\-]+)\s+(.+)$/);
    if (atEmpMatch) {
      const targetEmp = this.findEmployee(atEmpMatch[1]);
      if (targetEmp) {
        const directBody = atEmpMatch[2].trim();
        const directMsg = {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          sender: 'Tú',
          role: 'user',
          channel: this.activeChannel,
          text: clean,
          ts: new Date().toISOString(),
        };
        if (!ephemeralBtw) this.messages.push(directMsg);
        if (this.state.delegation_allowed && (this.orchestrator || this.gateway?.executeThroughPool)) {
          const hoffRes = await this._dispatchEmployeeHandoff({
            targetEmp,
            purpose: this.permissionEngine.isPlanMode() ? 'explore' : 'implement',
            objective: directBody,
            modelOverride,
            ephemeralBtw,
          });
          return {
            ...hoffRes,
            kind: 'direct_employee_reply',
            employee: targetEmp,
          };
        }
        const prompt = this._buildEmployeePrompt({
          employee: targetEmp,
          history: [],
          userText: directBody,
          runtimeCtx,
          planMode: this.permissionEngine.isPlanMode(),
        });
        const execRes = await this._executeEmployeeReply({
          employee: targetEmp,
          modelKey: modelOverride || targetEmp.model_key,
          prompt,
          taskPrefix: 'direct',
        });
        const reply = {
          id: `msg_${Date.now()}_dir`,
          sender: `${targetEmp.name} (directo)`,
          employee_id: targetEmp.id,
          model_key: modelOverride || targetEmp.model_key,
          role: execRes.ok ? 'assistant' : 'system',
          channel: this.activeChannel,
          delegation_allowed: false,
          text: execRes.text,
          ts: new Date().toISOString(),
        };
        if (!ephemeralBtw) this.messages.push(reply);
        return { ok: execRes.ok, kind: 'direct_employee_reply', employee: targetEmp, message: reply, text: reply.text };
      }
    }

    const userMsg = {
      id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      sender: 'Tú',
      role: 'user',
      channel: this.activeChannel,
      text: clean,
      ts: new Date().toISOString(),
    };
    if (!ephemeralBtw) {
      this.recordCheckpoint(clean.slice(0, 40));
      this.messages.push(userMsg);
    }

    if (this.state.fallback_mode || !this.state.trusted_employee) {
      const reply = {
        id: `msg_${Date.now()}_fb`,
        sender: 'INAGATE (Fallback sin delegación)',
        role: 'system',
        channel: this.activeChannel,
        fallback: true,
        delegation_allowed: false,
        text: `${this.state.fallback_notice}\nRecibido en modo directo (sin delegar a subagentes): "${clean.slice(0, 120)}"`,
        ts: new Date().toISOString(),
      };
      if (!ephemeralBtw) this.messages.push(reply);
      return { ok: true, kind: 'chat_fallback', delegation_allowed: false, message: reply };
    }

    const trusted = this.state.trusted_employee;
    const effectiveModel = modelOverride || trusted.model_key;
    const companyId = this.state.active_company?.id;
    let replyText = null;
    let conversationId = null;
    let persona = trusted;
    let history = [];
    let execOk = true;
    let execReason = null;

    if (this.apiClient?.sendTerminalChat && companyId && !ephemeralBtw) {
      try {
        const apiRes = await this.apiClient.sendTerminalChat({
          companyId,
          employeeId: trusted.id,
          senderType: 'human',
          content: promptWithBang,
          metadata: {
            channel: this.activeChannel,
            model_key: effectiveModel,
            source: 'terminal_t10',
            runtime_context: runtimeCtx,
            workspace_root: this.workspaceContext?.project_root || null,
          },
        });
        conversationId = apiRes?.conversation_id || null;
        if (apiRes?.employee) persona = { ...trusted, ...apiRes.employee };
        if (Array.isArray(apiRes?.history)) history = apiRes.history;
        if (apiRes?.reply || apiRes?.text) replyText = apiRes.reply || apiRes.text;
      } catch (err) {
        // No bloquear ejecución local si staging todavía está reconectando
        this.activity.push({ type: 'chat_sync_warn', text: err?.message || String(err), ts: new Date().toISOString() });
      }
    } else if (this.apiClient?.sendChatTurn && companyId) {
      const apiRes = await this.apiClient.sendChatTurn({
        companyId,
        employeeId: trusted.id,
        modelKey: effectiveModel,
        channel: this.activeChannel,
        text: promptWithBang,
        runtimeContext: runtimeCtx,
        workspaceRoot: this.workspaceContext?.project_root || null,
      });
      replyText = apiRes?.reply || apiRes?.text || null;
    }

    let responderKind = null;
    let isProvisionalReply = false;

    if (!replyText && isMuseModelKey(effectiveModel)) {
      // Modelo `muse-*`: lo responde el agente Muse personal vinculado (turno por MCP remoto), jamás agy local sin rotular.
      const museRes = await this._routeToMuseAgent(promptWithBang, { companyId, onStatusUpdate });
      replyText = museRes.text;
      execOk = museRes.ok;
      execReason = museRes.reason || null;
      responderKind = museRes.responder_kind || null;
      isProvisionalReply = responderKind === 'agy_provisional';
    }

    if (!replyText) {
      const fullPrompt = this._buildEmployeePrompt({
        employee: persona,
        history,
        userText: promptWithBang,
        runtimeCtx,
        planMode: this.permissionEngine.isPlanMode(),
      });
      const execRes = await this._executeEmployeeReply({
        employee: persona,
        modelKey: effectiveModel,
        prompt: fullPrompt,
        taskPrefix: ephemeralBtw ? 'btw' : 'chat',
      });
      replyText = execRes.text;
      execOk = execRes.ok;
      execReason = execRes.reason || null;
    }

    if (execOk && this.apiClient?.sendTerminalChat && companyId && !ephemeralBtw && replyText) {
      await this.apiClient.sendTerminalChat({
        companyId,
        employeeId: trusted.id,
        senderType: 'employee',
        content: replyText,
        metadata: {
          channel: this.activeChannel,
          model_key: effectiveModel,
          conversation_id: conversationId,
          source: 'terminal_t10',
        },
      }).catch(() => {});
    }

    const senderDisplay = isProvisionalReply
      ? PROVISIONAL_AGY_LABEL
      : (responderKind === 'muse_agent'
        ? `${trusted.name} (Muse real)`
        : (ephemeralBtw ? `${trusted.name} (btw)` : trusted.name));
    const reply = {
      id: `msg_${Date.now()}_emp`,
      sender: senderDisplay,
      employee_id: trusted.id,
      model_key: effectiveModel,
      role: execOk ? 'assistant' : 'system',
      fallback: !execOk,
      provisional: isProvisionalReply,
      responder_kind: responderKind,
      reason: execReason,
      channel: this.activeChannel,
      delegation_allowed: execOk && !isProvisionalReply && !this.permissionEngine.isPlanMode(),
      text: replyText,
      ts: new Date().toISOString(),
    };
    if (!ephemeralBtw) this.messages.push(reply);
    return {
      ok: execOk,
      kind: ephemeralBtw ? 'btw_reply' : 'chat_reply',
      reason: execReason,
      conversation_id: conversationId,
      delegation_allowed: reply.delegation_allowed,
      message: reply,
      text: reply.text,
    };
  }

  async _handleCuentas(args = []) {
    if (!this.gateway) return { ok: false, kind: 'error', text: 'Gateway local no disponible.' };
    const sub = String(args[0] || '').toLowerCase();
    const ownerId = this.state.user?.id && this.state.user.id !== 'local' ? this.state.user.id : 'local';
    const renderReport = async (refresh) => {
      const report = await this.gateway.getAccountsQuota({ refresh });
      return { report, text: formatAccountsCompactReport(report) };
    };

    if (sub === 'modo' || sub === 'switch' || sub === 'policy') {
      if (!args[1]) {
        const cur = this.gateway.getStateSnapshot().failover_policy || 'auto';
        return { ok: true, kind: 'accounts_policy', failover_policy: cur, text: `Switch ante cuota agotada: ${cur === 'ask' ? 'pedir OK (avisa y confirma)' : 'auto (silencioso)'}. Cambiar: /cuentas modo auto|pedir` };
      }
      const next = await this.gateway.setFailoverPolicy(args[1]);
      return { ok: true, kind: 'accounts_policy', failover_policy: next, text: next === 'ask' ? '✓ Switch de cuenta: PEDIR OK. Al agotarse la cuota te aviso y espero tu aprobación (Ctrl+G).' : '✓ Switch de cuenta: AUTO silencioso. Rota a la siguiente cuenta sin interrumpir.' };
    }

    if (sub === 'conectar' || sub === 'agregar' || sub === 'add') {
      const target = args[1];
      if (!target) return { ok: false, kind: 'error', text: 'Uso: /cuentas conectar <perfil|ruta|auto> [etiqueta]' };
      const res = await this.gateway.connectAccount(
        target.toLowerCase() === 'auto'
          ? { auto: true, ownerId }
          : { profileHome: target, label: args[2] || null, ownerId }
      );
      const list = Array.isArray(res.connected) ? res.connected : [res];
      const names = list.map((r) => r.account?.label).filter(Boolean).join(', ');
      const { text } = await renderReport(true);
      const skipped = Array.isArray(res.skipped) && res.skipped.length
        ? `\n  omitidos: ${res.skipped.map((s) => `${s.label} (${s.reason})`).join(' · ')}`
        : '';
      return { ok: true, kind: 'accounts_connected', text: `✓ Conectada(s) al pool: ${names || '—'}${skipped}\n${text}` };
    }

    if (sub === 'activar' || sub === 'usar' || sub === 'switch-a') {
      if (!args[1]) return { ok: false, kind: 'error', text: 'Uso: /cuentas activar <cuenta|etiqueta>' };
      const acc = await this.gateway.setActiveAccount(args[1], { ownerId });
      return { ok: true, kind: 'account_activated', text: `★ Cuenta activa → ${acc.label || args[1]}` };
    }

    if (sub === 'quitar' || sub === 'remover') {
      if (!args[1]) return { ok: false, kind: 'error', text: 'Uso: /cuentas quitar <cuenta>' };
      const removed = await this.gateway.removeAccount(args[1]);
      return { ok: removed, kind: 'account_removed', text: removed ? `Cuenta '${args[1]}' quitada del pool (no borra el perfil agy).` : `Cuenta '${args[1]}' no encontrada.` };
    }

    if (sub === 'limpiar') {
      const n = await this.gateway.clearAccountCooldown(args[1] || null);
      return { ok: true, kind: 'accounts_cleared', text: `Cooldown limpiado en ${n} cuenta(s).` };
    }

    const { report, text } = await renderReport(sub === 'refrescar' || sub === 'refresh');
    if (sub === 'refrescar' || sub === 'refresh') {
      return { ok: true, kind: 'accounts_report', report, text };
    }
    const accounts = Array.isArray(report?.accounts) ? report.accounts : [];
    const curPolicy = report?.failover_policy || this.gateway.getStateSnapshot().failover_policy || 'auto';
    const nextPolicy = curPolicy === 'ask' ? 'auto' : 'pedir';
    const guidedFooter = 'Cambio manual asistido (cuotas solo visibles para vos): Paso 1 conectar · Paso 2 revisar cuota · Paso 3 elegir cuenta activa (/cuentas activar) o modo pedir OK.';
    const menuItems = [
      { id: 'connect_auto', label: 'Paso 1 · Conectar cuentas automáticamente', meta: 'detecta perfiles agy en este equipo' },
      { id: 'connect_manual', label: 'Paso 1b · Conectar perfil por nombre o ruta…', meta: '/cuentas conectar <perfil>' },
      { id: 'refresh', label: 'Paso 2 · Refrescar mis cuotas en vivo', meta: `${accounts.length} conectada(s)` },
      ...(accounts.length > 0 ? [
        { id: 'activate', label: 'Paso 3 · Cambiar cuenta activa (manual asistido)…', meta: 'elegir cuál usar ahora' },
        { id: 'remove', label: 'Quitar cuenta del pool…', meta: 'no borra el perfil local' },
      ] : []),
      { id: 'toggle_policy', label: `Switch al agotarse: cambiar a "${nextPolicy}"`, meta: `actual: ${curPolicy === 'ask' ? 'pedir OK (asistido)' : 'auto'}` },
      { id: 'clear_cooldown', label: 'Limpiar cooldowns', meta: 'reintentar cuentas pausadas' },
    ];
    return {
      ok: true,
      kind: 'accounts_report',
      report,
      text: `${text}\n${guidedFooter}`,
      picker: 'cuentas_menu',
      pickerTitle: `Cuentas · ${accounts.length} conectada(s) · modo: ${curPolicy === 'ask' ? 'pedir OK' : 'auto'}`,
      items: menuItems,
      accounts,
    };
  }

  async _handleMuse(args = []) {
    const sub = String(args[0] || '').toLowerCase();
    const companyId = this.state.active_company?.id || null;

    if (!sub) {
      return {
        ok: true,
        kind: 'muse_menu',
        picker: 'muse_menu',
        pickerTitle: 'Agente Muse de Confianza',
        items: [
          { id: 'invite', label: 'Paso 1 · Invitar a mi agente Muse', meta: 'genera el comando para su VM' },
          { id: 'confirm', label: 'Paso 3 · Confirmar la huella de mi agente…', meta: '/muse confirmar <id> <huella>' },
          { id: 'status', label: 'Ver en qué paso está cada agente', meta: 'dormido / despierto / trabajando' },
          { id: 'revoke', label: 'Revocar acceso (corta al instante)…', meta: '/muse revocar <id>' },
          { id: 'explain', label: '¿Cómo funciona? (sin tokens)', meta: 'sin Muse Code, sin API paga' },
        ],
        text: [
          'Agente Muse de Confianza — 3 pasos, sin tokens que copiar:',
          '  1) Acá: /muse invitar "Mi Muse"  → te doy un comando para la VM de tu agente.',
          '  2) En la VM del agente: ejecuta ese comando; el agente genera su propia clave y te muestra su huella.',
          '  3) Acá: /muse confirmar <id> <huella>  → si la huella coincide, queda ACTIVO.',
        ].join('\n'),
      };
    }

    if (sub === 'invitar' || sub === 'invite') {
      if (!companyId) return { ok: false, kind: 'error', text: 'Seleccioná primero una empresa con /company.' };
      if (!this.apiClient?.createMuseInvite) return { ok: false, kind: 'error', text: 'API de Bridge no disponible para invitar agente Muse.' };
      const label = args.slice(1).join(' ').trim() || 'Mi Agente Muse';
      const out = await this.apiClient.createMuseInvite({ companyId, agentLabel: label });
      const bridgeUrl = this.apiClient.bridgeUrl || 'https://bridge.martoneworkshop.com';
      return {
        ok: true,
        kind: 'muse_invite_created',
        binding: out.binding,
        invite_code: out.invite_code,
        terminal_fingerprint: out.terminal_fingerprint,
        text: [
          `✓ Paso 1/3 listo — invitación para "${label}" (vence: ${out.expires_at}).`,
          '',
          'Paso 2/3 — en la VM de tu agente Muse ejecutá (una sola vez):',
          `  inagate muse-agent accept --code ${out.invite_code} --bridge-url ${bridgeUrl} --label "${label}"`,
          `  (el código se muestra UNA sola vez; el servidor solo guarda su hash)`,
          '',
          'El agente genera su propia clave y te muestra SU huella. No hay tokens que copiar.',
          `Huella de esta terminal: ${out.terminal_fingerprint}  (el agente debe poder verla en su accept)`,
          '',
          `Paso 3/3 — cuando tengas la huella del agente, acá: /muse confirmar ${out.binding.id} <HUELLA_DEL_AGENTE>`,
        ].join('\n'),
      };
    }

    if (sub === 'confirmar' || sub === 'confirm') {
      const bindingId = args[1];
      const fp = args[2];
      if (!bindingId || !fp) return { ok: false, kind: 'error', text: 'Uso: /muse confirmar <binding_id> <HUELLA_DEL_AGENTE>  (la huella la muestra tu agente al aceptar)' };
      if (!this.apiClient?.confirmMuseBinding) return { ok: false, kind: 'error', text: 'API de Bridge no disponible.' };
      const out = await this.apiClient.confirmMuseBinding(bindingId, fp);
      const agentSide = out.token_delivery === 'agent_side' || !out.agent_token;
      return {
        ok: true,
        kind: 'muse_binding_confirmed',
        binding: out.binding,
        token_delivery: out.token_delivery || (agentSide ? 'agent_side' : 'owner_once'),
        text: [
          `✓ Paso 3/3 — Doble confirmación OK. Agente "${out.binding.agent_label}" ACTIVO.`,
          `  Huella terminal: ${out.binding.terminal_fingerprint}  ↔  huella agente: ${out.binding.agent_fingerprint}`,
          agentSide
            ? '  La clave del agente quedó en su VM: vos no manejás ni ves ningún token. Revocar la corta al instante.'
            : `  (Modo heredado) Token para la VM, se muestra UNA vez: ${out.agent_token}`,
          '  Ya podés hablarle: tus mensajes le llegan por el MCP remoto y te responde sincronizado.',
        ].join('\n'),
      };
    }

    if (sub === 'revocar' || sub === 'revoke') {
      const bindingId = args[1];
      if (!bindingId) return { ok: false, kind: 'error', text: 'Uso: /muse revocar <binding_id>' };
      if (!this.apiClient?.revokeMuseBinding) return { ok: false, kind: 'error', text: 'API de Bridge no disponible.' };
      const out = await this.apiClient.revokeMuseBinding(bindingId, args.slice(2).join(' ').trim() || 'revoked_from_terminal');
      return {
        ok: true,
        kind: 'muse_binding_revoked',
        binding: out.binding,
        token_killed: out.token_killed,
        text: `✓ Binding ${bindingId} REVOCADO: token eliminado al instante y turnos pendientes vencidos.`,
      };
    }

    if (sub === 'estado' || sub === 'status') {
      if (!this.apiClient?.listMuseBindings) return { ok: false, kind: 'error', text: 'API de Bridge no disponible.' };
      const res = await this.apiClient.listMuseBindings({ companyId });
      const list = Array.isArray(res?.bindings) ? res.bindings : [];
      if (list.length === 0) {
        return { ok: true, kind: 'muse_status', bindings: [], text: 'Sin agentes Muse vinculados en esta empresa. Usá /muse invitar "<Nombre>".' };
      }
      const presEs = { sleeping: 'dormido', awake: 'despierto', working: 'trabajando', degraded: 'degradado' };
      const nextStep = (b) => {
        if (b.status === 'pending') return 'siguiente: en la VM del agente `inagate muse-agent accept --code <invitación>`';
        if (b.status === 'awaiting_confirm') return `siguiente: /muse confirmar ${b.id} <huella que muestra tu agente>`;
        if (b.status === 'active') {
          const basePres = `listo · presencia ${presEs[b.presence_state] || b.presence_state}`;
          const stickyTag = b.sticky_active ? ' · ventana pegajosa activa' : '';
          return `${basePres}${stickyTag} (asíncrono)`;
        }
        return b.status === 'revoked' ? 'revocado (token cortado)' : `estado ${b.status}`;
      };
      const activeOne = list.find((b) => b.status === 'active') || null;
      if (activeOne) this.state.muse_binding = activeOne;
      const lines = list.map((b) => `• [${b.id}] ${b.agent_label} — ${nextStep(b)}${b.status === 'active' ? ` · huellas ${b.terminal_fingerprint}↔${b.agent_fingerprint}` : ''}`);
      return { ok: true, kind: 'muse_status', bindings: list, text: lines.join('\n') };
    }

    if (sub === 'turno' || sub === 'turn') {
      const turnId = args[1];
      if (!turnId || !this.apiClient?.getMuseTurn) return { ok: false, kind: 'error', text: 'Uso: /muse turno <turn_id>' };
      const res = await this.apiClient.getMuseTurn(turnId);
      const t = res?.turn;
      return {
        ok: true,
        kind: 'muse_turn_status',
        turn: t,
        text: `${formatTurnClocksLine(t)}${t?.reply_content ? `\n${t.reply_content}` : ''}`,
      };
    }

    return { ok: false, kind: 'error', text: 'Uso: /muse [invitar "<nombre>" | confirmar <id> <huella> | estado | turno <id> | revocar <id>]' };
  }

  /**
   * Ruteo de modelos `muse-*`: busca el binding ACTIVO de la empresa y envía el turno al agente Muse.
   * Sin binding activo devuelve un mensaje claro (no ejecuta nada local).
   */
  async _routeToMuseAgent(text, { companyId = null, onStatusUpdate = null } = {}) {
    if (!this.apiClient?.listMuseBindings) {
      return { ok: false, reason: 'muse_api_unavailable', text: 'Este empleado usa un modelo Muse, que responde por tu agente Muse personal, y no hay conexión con el Bridge para consultarlo. Reconectá con /reconectar o cambiá de modelo con /model.' };
    }
    let bindings = [];
    try {
      const res = await this.apiClient.listMuseBindings({ companyId });
      bindings = Array.isArray(res?.bindings) ? res.bindings : [];
    } catch (err) {
      return { ok: false, reason: 'muse_list_failed', text: `No pude consultar tu agente Muse (${err?.message || err}). Probá de nuevo o cambiá de modelo con /model.` };
    }
    const binding = bindings.find((b) => b.status === 'active' && (!companyId || !b.company_id || b.company_id === companyId));
    if (!binding) {
      return {
        ok: false,
        reason: 'muse_no_binding',
        text: 'Este empleado usa un modelo Muse y todavía no tenés un agente Muse ACTIVO en esta empresa. Vinculalo con /muse invitar "<nombre>" (3 pasos guiados) o elegí otro modelo con /model.',
      };
    }
    this.state.muse_binding = binding;
    const res = await this.sendMuseTurnWithFallback(text, { binding, maxWaitSec: this.museMaxWaitSec, onStatusUpdate });
    return {
      ok: res.ok,
      responder_kind: res.responder_kind || null,
      reason: res.ok ? null : res.responder_kind,
      text: res.text,
    };
  }

  /**
   * Envía un turno al agente Muse de confianza cuando está activo en la empresa;
   * muestra los 3 relojes en vivo, nunca promete sincronía, evita spinner infinito y
   * cae a vocero provisional `agy` rotulado SOLO si Muse está dormido o no responde.
   */
  async sendMuseTurnWithFallback(text, { binding, maxWaitSec = this.museMaxWaitSec, pollIntervalMs = 250, onStatusUpdate = null } = {}) {
    const companyId = this.state.active_company?.id || binding.company_id;
    const waitSec = Math.max(1, Number(maxWaitSec) || this.museMaxWaitSec);
    const enq = await this.apiClient.enqueueMuseTurn({
      bindingId: binding.id,
      companyId,
      content: text,
      maxWaitSec: Math.max(5, waitSec),
    });
    let turn = enq.turn;
    const emitProgress = (t) => {
      if (typeof onStatusUpdate === 'function' && t) {
        const presNote = enq.binding_presence === 'sleeping' ? ' · Muse dormido (despertando…)' : ' · asíncrono';
        onStatusUpdate(`${binding.agent_label}: ${formatTurnClocksLine(t)}${presNote}`);
      }
    };
    emitProgress(turn);
    const deadline = Date.now() + (waitSec * 1000);
    while (turn && !['replied', 'closed', 'expired'].includes(turn.status) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, pollIntervalMs));
      const polled = await this.apiClient.getMuseTurn(turn.id);
      turn = polled?.turn || turn;
      emitProgress(turn);
    }
    if (turn && turn.reply_content) {
      const fencingNote = turn.fencing_token ? ` · fencing #${turn.fencing_token}` : '';
      return {
        ok: true,
        responder_kind: turn.responder_kind || 'muse_agent',
        turn,
        clocks_line: formatTurnClocksLine(turn),
        text: `${formatTurnClocksLine(turn)}${fencingNote}\n${turn.reply_content}`,
      };
    }
    // Muse dormido o sin respuesta dentro del presupuesto: vocero provisional `agy` rotulado
    if (this.gateway?.executeThroughPool) {
      const fallbackExec = await this._executeEmployeeReply({
        employee: { name: binding.agent_label, default_effort: 'low' },
        modelKey: this.state.trusted_employee?.model_key || null,
        prompt: `${PROVISIONAL_AGY_LABEL} Respondé brevemente en español mientras el agente Muse personal despierta:\n${text}`,
        taskPrefix: 'muse_prov',
      });
      if (fallbackExec.ok) {
        let savedTurn = turn;
        if (turn?.id && this.apiClient?.recordProvisionalAgyReply) {
          const prov = await this.apiClient.recordProvisionalAgyReply(turn.id, {
            content: fallbackExec.text,
            reason: enq.binding_presence === 'sleeping' ? 'muse_sleeping' : 'muse_timeout',
          }).catch(() => null);
          if (prov?.turn) savedTurn = prov.turn;
        }
        return {
          ok: true,
          responder_kind: 'agy_provisional',
          provisional_label: PROVISIONAL_AGY_LABEL,
          turn: savedTurn,
          clocks_line: formatTurnClocksLine(savedTurn),
          text: `${PROVISIONAL_AGY_LABEL} ${formatTurnClocksLine(savedTurn)}\n${fallbackExec.text}`,
        };
      }
    }
    return {
      ok: false,
      responder_kind: 'muse_pending',
      turn,
      clocks_line: formatTurnClocksLine(turn),
      text: `${formatTurnClocksLine(turn)}\nEl agente Muse está dormido o no respondió dentro del límite (sin spinner infinito). Consultá luego con /muse turno ${turn?.id || '-'}.`,
    };
  }

  async _handleFindSkills(args = []) {
    const sub = String(args[0] || '').toLowerCase();
    const companyId = this.state.active_company?.id || null;

    if (sub === 'ver' && args[1]) {
      const slug = args[1];
      if (!this.apiClient?.getStoreSkillDetail) {
        return { ok: false, kind: 'error', text: 'Conectá al Bridge para ver detalles de la tienda de skills.' };
      }
      const detailRes = await this.apiClient.getStoreSkillDetail(slug);
      const skill = detailRes?.skill || detailRes || { slug, name: slug };
      let skillMd = '';
      if (this.apiClient?.getStoreSkillFiles) {
        try {
          const filesRes = await this.apiClient.getStoreSkillFiles(slug, skill.latest_version || skill.version || null);
          const files = filesRes?.files || filesRes?.entries || [];
          const mdFile = Array.isArray(files)
            ? files.find((f) => String(f.path || f.name || '').toUpperCase().endsWith('SKILL.MD'))
            : null;
          skillMd = String(mdFile?.content || filesRes?.skill_md || '');
        } catch {
          skillMd = '';
        }
      }
      const ver = skill.latest_version || skill.version || 'latest';
      const coLabel = this.state.active_company?.name || 'empresa activa';
      return {
        ok: true,
        kind: 'store_detail',
        picker: 'store_detail',
        pickerTitle: `Skill: ${skill.name || slug} (${ver})`,
        skill,
        skillMd,
        items: [
          { id: `install:project:${slug}`, label: 'Instalar en proyecto (solo este repo)', meta: `.agents/skills/${slug}` },
          { id: `install:user:${slug}`, label: 'Instalar en usuario (todos tus repos)', meta: `~/.inagate/skills/${slug}` },
          ...(companyId ? [{ id: `install:company:${slug}`, label: `Instalar en empresa (equipo ${coLabel})`, meta: 'compartida en el Bridge' }] : []),
          { id: `view_md:${slug}`, label: 'Ver SKILL.md', meta: skillMd ? `${skillMd.length} chars` : 'sin vista previa' },
          { id: 'back_search', label: 'Volver a la tienda', meta: '/find-skills' },
        ],
        text: `${skill.name || slug} v${ver} — ${skill.description || 'Sin descripción'}\nAlcances: proyecto = solo este repo · usuario = todos tus proyectos · empresa = compartida en el Bridge.\nElegí alcance de instalación (↑/↓ Enter):`,
      };
    }

    if (sub === 'instalar' && args[1]) {
      const slug = args[1];
      const rawScope = String(args[2] || '').toLowerCase();
      const scope = ['project', 'user', 'company'].includes(rawScope)
        ? rawScope
        : (this.workspaceContext?.is_git_repo ? 'project' : 'user');
      if (!this.skillManager) {
        return { ok: false, kind: 'error', text: 'SkillManager local no inicializado.' };
      }
      if (!this.apiClient?.downloadStoreSkillArchive) {
        return { ok: false, kind: 'error', text: 'Cliente del Bridge no disponible para descargar skills de la tienda.' };
      }
      const dl = await this.apiClient.downloadStoreSkillArchive(slug);
      const installed = await this.skillManager.installStoreArchive(dl.buffer, {
        expectedSha256: dl.sha256 || null,
        slug,
        scope,
        apiClient: this.apiClient,
        companyId,
      });
      return {
        ok: true,
        kind: 'skill_installed',
        slug,
        version: dl.version || null,
        ...installed,
        text: `✓ Skill '${installed.name}' instalada en ${installed.destination} (alcance: ${installed.scope}).`,
      };
    }

    // Búsqueda / listado interactivo
    const q = (sub === 'buscar' || sub === 'search') ? args.slice(1).join(' ').trim() : args.join(' ').trim();
    if (!this.apiClient?.searchStoreSkills) {
      return { ok: false, kind: 'error', text: 'Conectá al Bridge para buscar en la tienda de skills.' };
    }
    const res = await this.apiClient.searchStoreSkills({ q });
    const rows = Array.isArray(res?.skills) ? res.skills : (Array.isArray(res?.items) ? res.items : (Array.isArray(res) ? res : []));
    if (rows.length === 0) {
      return { ok: true, kind: 'store_empty', skills: [], text: q ? `Sin skills en la tienda para "${q}".` : 'La tienda de skills aún no tiene paquetes publicados.' };
    }
    return {
      ok: true,
      kind: 'store_list',
      picker: 'store_list',
      pickerTitle: q ? `Tienda de skills · "${q}" (${rows.length})` : `Tienda de skills (${rows.length})`,
      skills: rows,
      items: rows.map((s) => {
        const slug = s.slug || s.name;
        const ver = s.latest_version || s.version || '';
        return {
          id: slug,
          label: `${s.name || slug}${ver ? ` v${ver}` : ''}`,
          meta: String(s.description || '').slice(0, 60),
        };
      }),
      text: `Tienda de skills (${rows.length}) — elegí una para ver e instalar:`,
    };
  }

  async _handleAdmin(args = []) {
    if (this.state.user.role !== 'admin') {
      return { ok: false, kind: 'forbidden', text: 'Acceso denegado: /admin requiere rol admin.' };
    }
    const sub = String(args[0] || '').toLowerCase();
    if (!sub) {
      return {
        ok: true,
        kind: 'open_picker',
        picker: 'admin_menu',
        items: [
          { id: 'usuarios', label: 'Usuarios pendientes de aprobación', meta: 'aprobar / rechazar' },
          { id: 'proyectos', label: 'Proyectos en el Bridge', meta: 'listado global' },
          { id: 'sesiones', label: 'Sesiones activas', meta: 'dispositivos conectados' },
          { id: 'permisos', label: 'Matriz de permisos', meta: 'roles y accesos' },
          { id: 'auditoria', label: 'Auditoría de la empresa activa', meta: this.state.active_company?.name || '-' },
        ],
        text: 'Panel Admin — elegí sección (↑/↓ Enter):',
      };
    }

    if (sub === 'aprobar' && args[1]) {
      if (!this.apiClient?.decideAdminPendingUser) return { ok: false, kind: 'error', text: 'API admin no disponible.' };
      await this.apiClient.decideAdminPendingUser(args[1], true);
      return { ok: true, kind: 'admin_user_decided', decision: 'approve', user_id: args[1], text: `✓ Usuario ${args[1]} aprobado.` };
    }
    if (sub === 'rechazar' && args[1]) {
      if (!this.apiClient?.decideAdminPendingUser) return { ok: false, kind: 'error', text: 'API admin no disponible.' };
      await this.apiClient.decideAdminPendingUser(args[1], false);
      return { ok: true, kind: 'admin_user_decided', decision: 'reject', user_id: args[1], text: `✕ Usuario ${args[1]} rechazado.` };
    }

    if (sub === 'usuarios') {
      if (!this.apiClient?.getAdminPendingUsers) return { ok: true, kind: 'admin_view', section: 'usuarios', text: 'Panel admin [usuarios] (sin cliente Bridge conectado).' };
      const res = await this.apiClient.getAdminPendingUsers();
      const users = Array.isArray(res?.users) ? res.users : (Array.isArray(res?.pending) ? res.pending : []);
      if (users.length === 0) return { ok: true, kind: 'admin_view', section: 'usuarios', users, text: 'Admin · Usuarios pendientes: 0.' };
      return {
        ok: true,
        kind: 'admin_view',
        section: 'usuarios',
        picker: 'admin_users',
        pickerTitle: `Usuarios pendientes (${users.length})`,
        users,
        items: users.flatMap((u) => {
          const uid = u.id || u.user_id;
          const label = u.name || u.email || uid;
          return [
            { id: `approve:${uid}`, label: `✓ Aprobar: ${label}`, meta: u.email || uid },
            { id: `reject:${uid}`, label: `✕ Rechazar: ${label}`, meta: u.email || uid },
          ];
        }),
        text: `Usuarios pendientes (${users.length}):\n${users.map((u) => `• ${u.id}: ${u.name || u.email || '-'}`).join('\n')}`,
      };
    }

    if (sub === 'proyectos') {
      if (!this.apiClient?.getAdminProjects) return { ok: true, kind: 'admin_view', section: 'proyectos', text: 'Panel admin [proyectos] (sin cliente Bridge).' };
      const res = await this.apiClient.getAdminProjects();
      const list = Array.isArray(res?.projects) ? res.projects : (Array.isArray(res) ? res : []);
      return {
        ok: true,
        kind: 'admin_view',
        section: 'proyectos',
        projects: list,
        text: list.length ? `Proyectos (${list.length}):\n${list.map((p) => `• ${p.name || p.id} (${p.status || 'activo'})`).join('\n')}` : 'Admin · Sin proyectos registrados.',
      };
    }

    if (sub === 'sesiones') {
      if (!this.apiClient?.getAdminSessions) return { ok: true, kind: 'admin_view', section: 'sesiones', text: 'Panel admin [sesiones] (sin cliente Bridge).' };
      const res = await this.apiClient.getAdminSessions();
      const list = Array.isArray(res?.sessions) ? res.sessions : (Array.isArray(res) ? res : []);
      return {
        ok: true,
        kind: 'admin_view',
        section: 'sesiones',
        sessions: list,
        text: list.length ? `Sesiones (${list.length}):\n${list.map((s) => `• ${s.agent_id || s.user_id || s.id} · ${s.device_label || s.platform || 'web'} (${s.status || 'ok'})`).join('\n')}` : 'Admin · Sin sesiones activas.',
      };
    }

    if (sub === 'permisos') {
      if (!this.apiClient?.getAdminPermissionsMatrix) return { ok: true, kind: 'admin_view', section: 'permisos', text: 'Panel admin [permisos] (sin cliente Bridge).' };
      const res = await this.apiClient.getAdminPermissionsMatrix();
      const entries = Object.entries(res?.matrix || res?.roles || res || {});
      return {
        ok: true,
        kind: 'admin_view',
        section: 'permisos',
        data: res,
        text: entries.length ? `Matriz de permisos (${entries.length}):\n${entries.map(([k, v]) => `• ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join('\n')}` : 'Admin · Matriz de permisos vacía.',
      };
    }

    if (sub === 'auditoria') {
      const cid = this.state.active_company?.id;
      if (!this.apiClient?.getCompanyAudit || !cid) return { ok: true, kind: 'admin_view', section: 'auditoria', text: 'Panel admin [auditoria] (sin empresa activa o cliente Bridge).' };
      const res = await this.apiClient.getCompanyAudit(cid);
      const events = Array.isArray(res?.events) ? res.events : (Array.isArray(res?.audit) ? res.audit : (Array.isArray(res) ? res : []));
      return {
        ok: true,
        kind: 'admin_view',
        section: 'auditoria',
        events,
        text: events.length ? `Auditoría (${events.length}):\n${events.map((e) => `• [${e.created_at || e.ts || '-'}] ${e.action || e.event_type || e.type || 'ev'}: ${e.summary || e.actor || ''}`).join('\n')}` : `Auditoría de ${this.state.active_company?.name || cid}: sin eventos.`,
      };
    }

    return { ok: false, kind: 'error', text: 'Sección inválida. Usá: /admin <usuarios|proyectos|sesiones|permisos|auditoria>' };
  }

  /**
   * Ejecuta `!<cmd>`, comando `/` o mensaje libre del usuario.
   */
  async executeInput(rawInput, { onStatusUpdate = null } = {}) {
    if (this.state.auth_required) {
      const parsedAuth = parseSlashInput(rawInput);
      if (parsedAuth.isCommand && parsedAuth.command === 'salir') {
        return { ok: true, kind: 'exit_requested', text: 'Cerrando sesión de terminal limpiamente…' };
      }
      return {
        ok: false,
        kind: 'auth_required',
        text: 'Sin sesión activa. Completá el login primero antes de usar empresas u opciones.',
      };
    }

    // 1. Shell passthrough `!<cmd>` vs escape `!!`
    const bang = classifyBangInput(rawInput);
    if (bang.kind === 'escaped_chat') {
      return this.handleChatMessage(bang.text, { onStatusUpdate });
    }
    if (bang.kind === 'bang') {
      const perm = this.permissionEngine.evaluate({
        phase: 'shell',
        actionKind: 'shell_write',
        toolName: 'bang_shell',
        workspaceRoots: this.workspaceContext?.writable_roots || [process.cwd()],
      });
      if (perm.verdict === 'DENY') {
        return { ok: false, kind: 'permission_denied', code: perm.code, text: `⛔ ${perm.reason}` };
      }
      const res = await this.bangShell.run(bang.command, { cwd: this.workspaceContext?.cwd || process.cwd() });
      return {
        ok: res.ok,
        kind: 'bang_result',
        bang: res,
        text: `! ${res.command} (exit=${res.exitCode}, ${res.elapsedMs}ms)\n${res.display}`,
      };
    }

    const parsed = parseSlashInput(rawInput);
    if (!parsed.isCommand) {
      return this.handleChatMessage(parsed.text, { onStatusUpdate });
    }

    const { command, args } = parsed;
    switch (command) {
      case 'help':
      case '?': {
        const lines = [
          'Comandos disponibles (escribí / y usá ↑/↓ + Tab/Enter):',
          ...SLASH_COMMAND_CATALOG.map((c) => `  [${c.cat}] ${c.usage} — ${c.desc}`),
          'Atajos: ↑/↓ navegar · Tab/Enter autocompletar · Shift+Tab modo · Ctrl+G aprobar · Ctrl+K buscar · Ctrl+S subagentes · Ctrl+O logs',
        ];
        return { ok: true, kind: 'help', lines, text: lines.join('\n') };
      }

      case 'limpiar':
        return { ok: true, kind: 'clear_stream', text: 'Pantalla limpiada.' };

      case 'company': {
        if (args.length === 0) {
          return {
            ok: true,
            kind: 'open_picker',
            picker: 'company',
            items: [
              ...this.state.companies.map((c) => ({
                id: c.id,
                label: `${c.name}${c.is_default ? ' ★' : ''}${c.id === this.state.active_company?.id ? ' (activa)' : ''}`,
                meta: c.trusted_employee_name ? `Confianza: ${c.trusted_employee_name}` : 'Sin empleado de confianza',
              })),
              {
                id: '__create_company__',
                label: '+ Crear empresa nueva…',
                meta: '/company nueva "<Nombre>"',
                action: 'create_company',
              },
            ],
            text: 'Seleccioná empresa o creá una nueva (↑/↓ Enter):',
          };
        }
        const subCo = args[0].toLowerCase();
        if (subCo === '__create_company__') {
          return {
            ok: true,
            kind: 'prefill_composer',
            prefill: '/company nueva "',
            text: 'Escribí el nombre de la nueva empresa: /company nueva "<Nombre>" [empleado] [modelo]',
          };
        }
        if (subCo === 'nueva' || subCo === 'crear' || subCo === 'new' || subCo === 'create') {
          const companyName = args[1] ? String(args[1]).trim() : '';
          if (!companyName) {
            return {
              ok: true,
              kind: 'prefill_composer',
              prefill: '/company nueva "',
              text: 'Indicá el nombre: /company nueva "<Nombre>" ["EmpleadoConfianza"] [modelo]',
            };
          }
          const empName = args[2] || 'Asistente de Confianza';
          const modelKey = args[3] || this.state.catalog_models[0]?.model_key || null;
          let created = {
            company: { id: `co_${Date.now()}`, name: companyName, is_default: true },
            trusted_employee: { id: `emp_${Date.now()}`, name: empName, model_key: modelKey, is_trusted: true },
          };
          if (this.apiClient?.createCompany) {
            created = await this.apiClient.createCompany({ name: companyName, trustedEmployeeName: empName, modelKey });
          } else if (this.apiClient?.mascotaOnboard) {
            created = await this.apiClient.mascotaOnboard({ companyName, trustedEmployeeName: empName, modelKey });
          }
          this.bangShell.clearPending();
          this.permissionEngine.clearSessionApprovals();
          if (this.apiClient?.loadBootstrap) {
            const refreshed = await this.apiClient.loadBootstrap(created.company.id);
            this.updateWorkspace(refreshed);
          } else if (this.apiClient?.bootstrap) {
            const refreshed = await this.apiClient.bootstrap({ companyId: created.company.id, cwdHash: this.workspaceContext?.cwd_hash });
            this.updateWorkspace(refreshed);
          } else {
            this.state.companies.push({
              id: created.company.id,
              name: created.company.name,
              is_default: Boolean(created.company.is_default),
              trusted_employee_id: created.trusted_employee.id,
              trusted_employee_name: created.trusted_employee.name,
              trusted_employee_model: created.trusted_employee.model_key,
            });
            this.state.active_company = created.company;
            this.state.trusted_employee = created.trusted_employee;
            this.state.muse_binding = null;
            this.state.fallback_mode = false;
            this.state.delegation_allowed = true;
            this.state.fallback_notice = null;
          }
          if (this.workspaceContext?.project_root) {
            saveWorkspaceCompanyMemory(this.workspaceContext.project_root, created.company.id, this.inagateHome || undefined);
          }
          return {
            ok: true,
            kind: 'company_created',
            ...created,
            text: `✓ Empresa creada y activa: ${created.company.name} · Confianza: ${created.trusted_employee.name} ★`,
          };
        }
        if (subCo === 'default' || subCo === 'pin') {
          const targetArg = args.slice(1).join(' ').trim();
          const target = targetArg
            ? this.state.companies.find((c) => c.id === targetArg || c.name.toLowerCase() === targetArg.toLowerCase())
            : this.state.active_company;
          if (!target) return { ok: false, kind: 'error', text: `Empresa '${targetArg}' no encontrada.` };
          if (this.apiClient?.setDefaultCompany) {
            await this.apiClient.setDefaultCompany(target.id);
          }
          this.state.user.default_company_id = target.id;
          for (const c of this.state.companies) c.is_default = c.id === target.id;
          if (this.state.active_company) this.state.active_company.is_default = this.state.active_company.id === target.id;
          if (this.workspaceContext?.project_root) {
            saveWorkspaceCompanyMemory(this.workspaceContext.project_root, target.id, this.inagateHome || undefined);
          }
          return { ok: true, kind: 'default_company_set', company_id: target.id, text: `Empresa predeterminada fijada: ${target.name} ★` };
        }
        const query = args.join(' ').trim().toLowerCase();
        const found = this.state.companies.find((c) => c.id.toLowerCase() === query || c.name.toLowerCase() === query || c.name.toLowerCase().includes(query));
        if (!found) return { ok: false, kind: 'error', text: `Empresa '${args.join(' ')}' no encontrada.` };
        // Purgar salidas `!`, caché de aprobaciones y binding Muse previo al cambiar de empresa (D-04, aislamiento)
        this.bangShell.clearPending();
        this.permissionEngine.clearSessionApprovals();
        this.state.muse_binding = null;
        if (this.workspaceContext?.project_root) {
          saveWorkspaceCompanyMemory(this.workspaceContext.project_root, found.id, this.inagateHome || undefined);
        }
        if (this.apiClient?.loadBootstrap) {
          const refreshed = await this.apiClient.loadBootstrap(found.id);
          this.updateWorkspace(refreshed);
        } else if (this.apiClient?.bootstrap) {
          const refreshed = await this.apiClient.bootstrap({ companyId: found.id, cwdHash: this.workspaceContext?.cwd_hash });
          this.updateWorkspace(refreshed);
        } else {
          this.state.active_company = found;
          this.state.trusted_employee = found.trusted_employee_id
            ? {
              id: found.trusted_employee_id,
              name: found.trusted_employee_name || found.trusted_employee_id,
              model_key: found.trusted_employee_model || null,
            }
            : null;
          this.state.fallback_mode = !this.state.trusted_employee;
          this.state.delegation_allowed = !this.state.fallback_mode;
          this.state.fallback_notice = this.state.fallback_mode
            ? 'Sin empleado de confianza en esta empresa: operando en modo directo sin delegación. Ejecutá /mascota para crear uno o /empleados confianza <nombre>.'
            : null;
        }
        return {
          ok: true,
          kind: 'company_switched',
          company: this.state.active_company,
          fallback_mode: this.state.fallback_mode,
          text: this.state.fallback_mode
            ? `Empresa activa: ${found.name}. ⚠ ${this.state.fallback_notice}`
            : `Empresa activa: ${found.name} · Empleado de confianza: ${this.state.trusted_employee.name} (${this.state.trusted_employee.model_key || 'default'})`,
        };
      }

      case 'model': {
        if (!this.state.trusted_employee) {
          return {
            ok: false,
            kind: 'fallback_blocked',
            text: 'No hay empleado de confianza activo en esta empresa. Usá /mascota para crear uno o /empleados modelo <empleado> <modelo>.',
          };
        }
        if (args.length === 0) {
          return {
            ok: true,
            kind: 'open_picker',
            picker: 'model',
            targetEmployee: this.state.trusted_employee,
            items: this.state.catalog_models.map((m) => ({
              id: m.model_key,
              label: `${m.model_key}${m.model_key === this.state.trusted_employee.model_key ? ' (actual)' : ''}`,
              meta: m.scaffold_tier || 'guided',
            })),
            text: `Elegí modelo para ${this.state.trusted_employee.name}:`,
          };
        }
        const modelKey = args[0];
        const maybeEffort = args[1] ? String(args[1]).toLowerCase() : null;
        const validEfforts = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);
        // Soporte `/model <modelo> <prompt>` (override 1 turno estilo agy)
        if (args.length >= 2 && !validEfforts.has(maybeEffort)) {
          const oneShotPrompt = args.slice(1).join(' ');
          return this.handleChatMessage(oneShotPrompt, { modelOverride: modelKey });
        }
        const effort = maybeEffort && validEfforts.has(maybeEffort) ? maybeEffort : undefined;
        if (this.apiClient?.setEmployeeModel) {
          await this.apiClient.setEmployeeModel(
            this.state.active_company?.id,
            this.state.trusted_employee.id,
            modelKey,
            effort
          );
        }
        this.state.trusted_employee.model_key = modelKey;
        if (effort) this.state.trusted_employee.default_effort = effort;
        // Sincronizar también en lista por departamento
        for (const d of this.state.employees_by_department) {
          for (const emp of d.employees || []) {
            if (emp.id === this.state.trusted_employee.id) {
              emp.model_key = modelKey;
              if (effort) emp.default_effort = effort;
            }
          }
        }
        return {
          ok: true,
          kind: 'trusted_model_updated',
          employee: this.state.trusted_employee,
          text: `Modelo de ${this.state.trusted_employee.name} actualizado a ${modelKey}${effort ? ` (effort=${effort})` : ''}.`,
        };
      }

      case 'empleados': {
        const sub = String(args[0] || '').toLowerCase();
        if (!sub) {
          const lines = [];
          const pickerItems = [];
          for (const dept of this.state.employees_by_department) {
            lines.push(`▸ ${dept.department_name}`);
            for (const emp of dept.employees || []) {
              const star = emp.is_trusted ? ' ★confianza' : '';
              lines.push(`   • ${emp.name} (${emp.id})${star} — modelo: ${emp.model_key || 'default'}`);
              pickerItems.push({
                id: emp.id,
                label: `[${dept.department_name}] ${emp.name}${star}`,
                meta: emp.model_key || 'default',
              });
            }
          }
          return {
            ok: true,
            kind: 'employees_by_department',
            picker: 'employees',
            items: pickerItems,
            departments: this.state.employees_by_department,
            text: lines.length ? lines.join('\n') : 'Sin empleados en la empresa activa. Usá /mascota para crear tu empleado de confianza.',
          };
        }
        if (sub === 'modelo' && args.length >= 3) {
          const emp = this.findEmployee(args[1]);
          if (!emp) return { ok: false, kind: 'error', text: `Empleado '${args[1]}' no encontrado.` };
          const modelKey = args[2];
          const effort = args[3] || undefined;
          if (this.apiClient?.setEmployeeModel) {
            await this.apiClient.setEmployeeModel(
              this.state.active_company?.id,
              emp.id,
              modelKey,
              effort
            );
          }
          for (const d of this.state.employees_by_department) {
            for (const row of d.employees || []) {
              if (row.id === emp.id) {
                row.model_key = modelKey;
                if (effort) row.default_effort = effort;
              }
            }
          }
          if (this.state.trusted_employee?.id === emp.id) {
            this.state.trusted_employee.model_key = modelKey;
          }
          return { ok: true, kind: 'employee_model_updated', employee_id: emp.id, model_key: modelKey, text: `Modelo de ${emp.name} → ${modelKey}` };
        }
        if (sub === 'confianza' && args[1]) {
          const emp = this.findEmployee(args.slice(1).join(' '));
          if (!emp) return { ok: false, kind: 'error', text: `Empleado '${args.slice(1).join(' ')}' no encontrado.` };
          if (this.apiClient?.setTrustedEmployee) {
            await this.apiClient.setTrustedEmployee(
              this.state.active_company?.id,
              emp.id
            );
          }
          this.state.trusted_employee = { ...emp, is_trusted: true };
          this.state.fallback_mode = false;
          this.state.delegation_allowed = true;
          this.state.fallback_notice = null;
          for (const d of this.state.employees_by_department) {
            for (const row of d.employees || []) row.is_trusted = row.id === emp.id;
          }
          return { ok: true, kind: 'trusted_employee_set', employee: this.state.trusted_employee, text: `Empleado de confianza fijado: ${emp.name} ★` };
        }
        if (sub === 'nuevo') {
          const name = args[1] || 'Nuevo Empleado';
          const role = args.slice(2).join(' ') || 'Especialista';
          if (this.apiClient?.createEmployee) {
            const created = await this.apiClient.createEmployee({ companyId: this.state.active_company?.id, name, role });
            return { ok: true, kind: 'employee_created', employee: created, text: `Empleado creado: ${name} (${role}). Tip: usá /mascota como vía prioritaria.` };
          }
          return { ok: true, kind: 'employee_created', text: `Empleado '${name}' (${role}) solicitado. Tip: /mascota crea empresa + empleado de confianza con prioridad.` };
        }
        const looked = this.findEmployee(args.join(' '));
        if (!looked) return { ok: false, kind: 'error', text: `Empleado '${args.join(' ')}' no encontrado.` };
        return {
          ok: true,
          kind: 'employee_detail',
          employee: looked,
          text: `${looked.name} (${looked.id}) · Depto: ${looked.department_name} · Rol: ${looked.role_title || '-'} · Modelo: ${looked.model_key || 'default'}${looked.is_trusted ? ' ★confianza' : ''}`,
        };
      }

      case 'mascota': {
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'empresa' && args[1]) {
          const companyName = args[1];
          const empName = args[2] || 'Asistente de Confianza';
          const modelKey = args[3] || this.state.catalog_models[0]?.model_key || null;
          let created = {
            company: { id: `co_${Date.now()}`, name: companyName, is_default: true },
            trusted_employee: { id: `emp_${Date.now()}`, name: empName, model_key: modelKey, is_trusted: true },
          };
          if (this.apiClient?.mascotaOnboard) {
            created = await this.apiClient.mascotaOnboard({
              companyName,
              trustedEmployeeName: empName,
              modelKey,
            });
          }
          this.state.companies.push({
            id: created.company.id,
            name: created.company.name,
            is_default: true,
            trusted_employee_id: created.trusted_employee.id,
            trusted_employee_name: created.trusted_employee.name,
            trusted_employee_model: created.trusted_employee.model_key,
          });
          this.state.active_company = created.company;
          this.state.trusted_employee = created.trusted_employee;
          this.state.fallback_mode = false;
          this.state.delegation_allowed = true;
          this.state.fallback_notice = null;
          return {
            ok: true,
            kind: 'mascota_company_created',
            ...created,
            text: `Mascota creó '${created.company.name}' con empleado de confianza prioritario '${created.trusted_employee.name}' ★.`,
          };
        }
        if (sub === 'help' || sub === 'ayuda') {
          return {
            ok: true,
            kind: 'mascota_prompt',
            text: 'Mascota Guía INAGATE · Usá `/mascota empresa "<Nombre>" "<EmpleadoConfianza>" [modelo]` para crear empresa priorizando el empleado de confianza.',
          };
        }
        return {
          ok: true,
          kind: 'open_picker',
          picker: 'mascota',
          items: [
            { id: 'create', label: '+ Crear empresa nueva con empleado de confianza', meta: '/mascota empresa "<Nombre>" "<Empleado>"' },
            { id: 'set_trusted', label: 'Designar empleado de confianza en empresa actual', meta: '/empleados' },
            { id: 'help', label: 'Ver ejemplos de uso de /mascota', meta: 'ayuda rápida' },
          ],
          text: 'Mascota Guía INAGATE — elegí acción (↑/↓ Enter):',
        };
      }

      case 'aprobar': {
        const sub = String(args[0] || 'lista').toLowerCase();
        const nowMs = Date.now();
        const isNotExpired = (a) => !a?.expires_at || Date.parse(a.expires_at) > nowMs;
        let pending = (this.gateway ? this.gateway.getStateSnapshot().pending_approvals : this.state.pending_approvals)
          .filter(isNotExpired);
        if (this.apiClient?.listUnifiedApprovals && (sub === 'lista' || !sub || sub === 'ver')) {
          try {
            const remote = await this.apiClient.listUnifiedApprovals();
            if (remote?.ok && Array.isArray(remote.approvals)) {
              const fresh = remote.approvals.filter(isNotExpired);
              this.state.pending_approvals = fresh;
              const seen = new Set(fresh.map((a) => a.id));
              pending = [...fresh, ...pending.filter((a) => a?.id && !seen.has(a.id))];
            }
          } catch { /* fallback a caché local */ }
        }
        if (sub === 'lista' || !sub) {
          if (pending.length === 0) return { ok: true, kind: 'approvals_empty', items: [], text: 'Sin aprobaciones pendientes vigentes.' };
          const lines = pending.map((a, idx) => `${idx + 1}. [${a.id}] (${a.risk}) ${a.employee}: ${a.summary}`);
          return { ok: true, kind: 'open_picker', picker: 'approvals', items: pending, text: `Bandeja individual (/aprobar ok|no <id>):\n${lines.join('\n')}` };
        }
        if (sub === 'ver' && args[1]) {
          const item = pending.find((a) => a.id === args[1]);
          if (!item) return { ok: false, kind: 'error', text: `Aprobación '${args[1]}' no encontrada o ya venció.` };
          return {
            ok: true,
            kind: 'approval_detail',
            approval: item,
            text: `[${item.id}] Empleado: ${item.employee} | Acción: ${item.action} | Riesgo: ${item.risk} | Resumen: ${item.summary}`,
          };
        }
        if ((sub === 'ok' || sub === 'no' || sub === 'aprobar' || sub === 'rechazar') && args[1]) {
          const decision = (sub === 'ok' || sub === 'aprobar') ? 'approve' : 'deny';
          const targetId = args[1];
          if (targetId.startsWith('user:') && this.apiClient?.decideAdminPendingUser) {
            await this.apiClient.decideAdminPendingUser(targetId.slice('user:'.length), decision === 'approve');
          } else if (this.apiClient?.decideApproval) {
            await this.apiClient.decideApproval(targetId, decision, { channel: 'terminal' });
          }
          const decided = this.gateway
            ? this.gateway.decideApproval(targetId, decision, { actor: 'terminal_cmd' })
            : { id: targetId, status: decision === 'approve' ? 'approved' : 'denied', channel: 'terminal' };
          this.state.pending_approvals = this.state.pending_approvals.filter((a) => a.id !== targetId);
          return { ok: true, kind: 'approval_decided', approval: decided, channel: 'terminal', text: `Aprobación ${targetId} → ${decision === 'approve' ? 'APROBADA' : 'RECHAZADA'} (canal: terminal)` };
        }
        return { ok: false, kind: 'error', text: 'Uso: /aprobar [lista | ver <id> | ok <id> | no <id>]' };
      }

      case 'tareas': {
        const sub = String(args[0] || 'activas').toLowerCase();
        if (sub === 'detener' && args[1]) {
          const taskId = args[1];
          if (this.bridgeClient?.sendKillTask) this.bridgeClient.sendKillTask(taskId, 'cancelled by the user');
          if (this.gateway?.killTask) await this.gateway.killTask(taskId, 'cancelled by the user');
          return { ok: true, kind: 'task_cancelled', task_id: taskId, text: `Kill-switch enviado para tarea ${taskId} (SIGTERM).` };
        }
        const localTasks = this.gateway ? this.gateway.getStateSnapshot().tasks : [];
        let remoteTasks = [];
        if (this.apiClient?.listTasks) {
          try {
            const res = await this.apiClient.listTasks({
              companyId: this.state.active_company?.id || null,
              status: sub === 'todas' ? null : 'active',
            });
            remoteTasks = Array.isArray(res?.tasks) ? res.tasks : (Array.isArray(res) ? res : []);
          } catch {
            remoteTasks = [];
          }
        }
        const seenIds = new Set();
        const merged = [];
        for (const t of [...localTasks, ...remoteTasks]) {
          if (!t?.id || seenIds.has(t.id)) continue;
          seenIds.add(t.id);
          merged.push(t);
        }
        const filtered = sub === 'todas'
          ? merged
          : merged.filter((t) => ['running', 'pending', 'in_progress', 'queued', 'active'].includes(String(t.status || '').toLowerCase()));
        return {
          ok: true,
          kind: 'tasks_list',
          tasks: filtered,
          text: filtered.length ? filtered.map((t) => `[${t.id}] ${t.status} · ${t.title || t.summary || '-'}`).join('\n') : 'Sin tareas en bandeja.',
        };
      }

      case 'pausa': {
        const arg = String(args[0] || '').toLowerCase();
        const current = Boolean(this.gateway?.globalPaused);
        if (!arg) {
          return {
            ok: true,
            kind: 'pausa_menu',
            picker: 'pausa_menu',
            pickerTitle: `Pausa global (${current ? 'ACTIVA · despacho detenido' : 'inactiva · operando normal'})`,
            paused: current,
            items: [
              current
                ? { id: 'off', label: 'Reanudar operación (quitar pausa)', meta: 'vuelve a despachar tareas en Web y Terminal' }
                : { id: 'on', label: 'Activar pausa global de emergencia', meta: 'frena tareas nuevas y agentes ya' },
              { id: 'explain', label: '¿Qué pausa exactamente?', meta: 'qué frena y qué NO borra' },
            ],
            text: current
              ? 'Pausa global ACTIVA: no se despachan tareas nuevas ni ejecuciones en Web/Terminal. Tus datos y chats siguen intactos. Reanudá con /pausa off.'
              : 'Pausa global (inactiva): frena de inmediato el despacho de tareas nuevas y agentes en Web y Terminal sin borrar datos ni cerrar sesión.',
          };
        }
        const next = arg === 'on' ? true : (arg === 'off' ? false : !current);
        if (this.gateway?.setGlobalPaused) this.gateway.setGlobalPaused(next);
        if (this.bridgeClient?.sendPause) this.bridgeClient.sendPause(next);
        return {
          ok: true,
          kind: 'gateway_paused',
          paused: next,
          text: next
            ? 'Pausa global ACTIVADA (Web y Terminal): no se despachan tareas nuevas. Tus datos siguen intactos. Reanudá con /pausa off.'
            : 'Pausa global DESACTIVADA: se reanuda el despacho normal en Web y Terminal.',
        };
      }

      case 'canal': {
        const sub = String(args[0] || 'lista').toLowerCase();
        if (sub === 'lista') return { ok: true, kind: 'channels_list', active: this.activeChannel, text: `Canal activo: #${this.activeChannel}` };
        if (sub === 'nuevo' && args[1]) {
          this.activeChannel = args[1].replace(/^#/, '');
          return { ok: true, kind: 'channel_created', channel: this.activeChannel, text: `Canal #${this.activeChannel} creado y activo.` };
        }
        this.activeChannel = sub.replace(/^#/, '');
        return { ok: true, kind: 'channel_switched', channel: this.activeChannel, text: `Cambiado a canal #${this.activeChannel}.` };
      }

      case 'buscar': {
        const q = args.join(' ').trim().toLowerCase();
        if (!q) return { ok: false, kind: 'error', text: 'Uso: /buscar <consulta>' };
        const hits = this.messages.filter((m) => m.text.toLowerCase().includes(q));
        return { ok: true, kind: 'search_results', query: q, hits, text: `${hits.length} coincidencia(s) para "${q}".` };
      }

      case 'find-skills': {
        try {
          return await this._handleFindSkills(args);
        } catch (err) {
          return { ok: false, kind: 'error', text: `✗ /find-skills: ${err?.message || String(err)}` };
        }
      }

      case 'skills': {
        const sub = String(args[0] || 'lista').toLowerCase();
        if (sub === 'reload') {
          const catalog = this.skillManager ? this.skillManager.reload() : this.skills;
          return { ok: true, kind: 'skills_reloaded', skills: catalog, text: `Skills recargados (${catalog.length} disponibles).` };
        }
        if (sub === 'import' && args[1]) {
          if (!this.skillManager) {
            return { ok: false, kind: 'error', text: 'SkillManager local no inicializado.' };
          }
          const defaultScope = this.workspaceContext?.is_git_repo ? 'project' : 'user';
          const proposal = this.skillManager.stageImport(args[1], { defaultScope });
          const sk = proposal.skill;
          const summary = `Importar skill '${sk.name}' (${sk.files.length} archivos, ${sk.scripts.length} scripts, destino default=${defaultScope})`;
          if (this.gateway?.enqueueApproval) {
            this.gateway.enqueueApproval({
              id: proposal.id,
              employee: 'SkillImport(G6)',
              action: 'skill_import_write',
              summary,
              risk: sk.scripts.length > 0 || sk.permissions_requested.length > 0 ? 'high' : 'medium',
              policyName: 'skill_import_g6',
              phase: 'skill_import',
              scopeRoot: this.workspaceContext?.project_root || process.cwd(),
            });
          }
          return {
            ok: true,
            kind: 'skill_import_staged',
            requires_approval: true,
            proposal,
            text: `G1–G5 OK · ${summary}\nDescripción: ${sk.description}\nPermisos: ${sk.permissions_requested.join(', ') || 'solo markdown'}\nAlcances: project = solo este repo (.inagate/skills) · user = todos tus repos (~/.inagate/skills) · company = equipo en el Bridge.\nConfirmá con /skills aprobar ${proposal.id} [project|user|company]`,
          };
        }
        if (sub === 'aprobar' && args[1]) {
          if (!this.skillManager) return { ok: false, kind: 'error', text: 'SkillManager no inicializado.' };
          const scope = args[2] || (this.workspaceContext?.is_git_repo ? 'project' : 'user');
          const committed = await this.skillManager.commitApprovedImport(args[1], {
            scope,
            apiClient: this.apiClient,
            companyId: this.state.active_company?.id || null,
          });
          if (this.gateway?.decideApproval) {
            this.gateway.decideApproval(args[1], 'approve', { actor: 'terminal_skill_g6' });
          }
          return { ok: true, kind: 'skill_imported', ...committed, text: `Skill '${committed.name}' adoptada en ${committed.destination} (${committed.scope}).` };
        }
        if (sub === 'instalar' && args[1]) {
          try {
            return await this._handleFindSkills(['instalar', args[1], args[2] || '']);
          } catch (err) {
            return { ok: false, kind: 'error', text: `✗ /skills instalar: ${err?.message || String(err)}` };
          }
        }
        if (sub === 'buscar' && this.apiClient?.searchStoreSkills && args[1]) {
          try {
            return await this._handleFindSkills(['buscar', ...args.slice(1)]);
          } catch (err) {
            return { ok: false, kind: 'error', text: `✗ /skills buscar: ${err?.message || String(err)}` };
          }
        }
        const catalog = this.skillManager ? this.skillManager.listCatalog() : this.skills;
        const q = sub === 'buscar' ? args.slice(1).join(' ').toLowerCase() : '';
        const filtered = q ? catalog.filter((s) => s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q)) : catalog;
        const lines = filtered.map((s) => `• /${s.name} [${s.source}] — ${s.description}`);
        const scopesHint = 'Alcances: proyecto = solo este repo (.agents/skills) · usuario = todos tus repos (~/.inagate/skills) · empresa = compartida con el equipo (Bridge).';
        const actionsHint = 'Tienda: /find-skills · Instalar: /skills instalar <slug> [project|user|company] · Importar local: /skills import <ruta>';
        return {
          ok: true,
          kind: 'skills_list',
          query: q,
          skills: filtered,
          text: lines.length
            ? `${lines.join('\n')}\n${scopesHint}\n${actionsHint}`
            : `Catálogo de skills (${filtered.length}).\n${scopesHint}\n${actionsHint}`,
        };
      }

      case 'diff': {
        const sub = String(args[0] || 'turno').toLowerCase();
        if (!this.turnChanges) {
          return { ok: true, kind: 'diff_empty', files: [], text: 'Sin grabador de cambios activo para este árbol.' };
        }
        if (sub === 'git') {
          const wt = this.turnChanges.getWorkingTreeSummary();
          const lines = wt.files.map((f) => `M ${f.display} (+${f.added} -${f.removed})`);
          return { ok: true, kind: 'diff_git', files: wt.files, text: lines.length ? lines.join('\n') : 'Working tree limpio (sin cambios sin commitear).' };
        }
        if (sub !== 'turno') {
          const fd = this.turnChanges.getTurnFileDiff(args.join(' '));
          if (!fd) return { ok: false, kind: 'error', text: `Sin diff en el turno para '${args.join(' ')}'.` };
          return { ok: true, kind: 'diff_file', diff: fd, text: [fd.header, ...fd.lines.map((l) => l.text)].join('\n') };
        }
        const sum = this.turnChanges.getTurnSummary();
        if (!sum.files.length) return { ok: true, kind: 'diff_empty', files: [], text: 'Sin cambios registrados en el último turno.' };
        return {
          ok: true,
          kind: 'open_picker',
          picker: 'diff',
          items: sum.files.map((f) => ({ id: f.path, label: `${f.display}`, meta: `+${f.added} -${f.removed}` })),
          files: sum.files,
          text: `Cambios del turno (${sum.total}):\n${sum.files.map((f) => `✎ ${f.display} (+${f.added} -${f.removed})`).join('\n')}`,
        };
      }

      case 'plan': {
        const arg = args.join(' ').trim();
        if (arg.toLowerCase() === 'off') {
          const mode = this.permissionEngine.exitPlanMode();
          return { ok: true, kind: 'plan_mode_off', approval_mode: mode, text: `Modo Plan desactivado → volviste a '${mode}' (se permiten ediciones según permisos).` };
        }
        if (arg.toLowerCase() === 'on') {
          this.permissionEngine.enterPlanMode();
          return {
            ok: true,
            kind: 'plan_mode_on',
            approval_mode: 'plan',
            text: 'Modo Plan ACTIVO (solo lectura: el empleado analiza y arma un plan paso a paso sin editar archivos ni correr comandos). Salí con /plan off.',
          };
        }
        if (arg) {
          this.permissionEngine.enterPlanMode();
          const chatRes = await this.handleChatMessage(arg);
          return { ...chatRes, kind: 'plan_mode_turn', approval_mode: 'plan' };
        }
        const active = this.permissionEngine.isPlanMode();
        return {
          ok: true,
          kind: 'plan_menu',
          picker: 'plan_menu',
          pickerTitle: `Modo Plan (${active ? 'ACTIVO · solo lectura' : 'inactivo'})`,
          items: [
            active
              ? { id: 'off', label: 'Salir del modo Plan', meta: 'volver a editar archivos' }
              : { id: 'on', label: 'Activar modo Plan (solo lectura)', meta: 'analizar antes de cambiar nada' },
            { id: 'ask', label: 'Hacer una consulta en modo Plan…', meta: 'escribe /plan <tu pregunta>' },
            { id: 'explain', label: '¿Qué hace el modo Plan?', meta: 'explicación simple' },
          ],
          text: active
            ? 'Modo Plan ACTIVO: solo lectura. El empleado arma el plan sin tocar archivos ni correr comandos.'
            : 'Modo Plan (solo lectura): bloquea ediciones y shell para pensar el paso a paso antes de ejecutar.',
        };
      }

      case 'context': {
        const instrChars = this.workspaceContext?.instructions?.total_chars || 0;
        const instrFiles = (this.workspaceContext?.instructions?.files || []).map((f) => f.rel);
        const skills = this.skillManager ? this.skillManager.listCatalog({ includeDisabledModel: false }) : [];
        const skillsChars = skills.reduce((acc, s) => acc + s.name.length + (s.description || '').length, 0);
        const histChars = this.messages.reduce((acc, m) => acc + String(m.text || '').length, 0);
        const estTokens = (c) => Math.ceil(c / 4);
        const breakdown = {
          workspace_root: this.workspaceContext?.project_root || process.cwd(),
          git_branch: this.workspaceContext?.git_branch || null,
          instructions_files: instrFiles,
          instructions_chars: instrChars,
          skills_count: skills.length,
          skills_chars: skillsChars,
          history_messages: this.messages.length,
          history_chars: histChars,
          est_total_tokens: estTokens(instrChars + skillsChars + histChars),
        };
        return {
          ok: true,
          kind: 'context_breakdown',
          breakdown,
          text: `Contexto · árbol=${breakdown.workspace_root}${breakdown.git_branch ? ` [${breakdown.git_branch}]` : ''} · AGENTS=${instrChars}c (${instrFiles.join(', ') || 'ninguno'}) · skills=${skills.length} (${skillsChars}c) · chat=${this.messages.length} msgs (~${breakdown.est_total_tokens} tok)`,
        };
      }

      case 'resume': {
        if (args[0]) {
          const cp = this.checkpoints.find((c) => c.id === args[0]);
          if (!cp) return { ok: false, kind: 'error', text: `Checkpoint '${args[0]}' no encontrado.` };
          return { ok: true, kind: 'session_resumed', checkpoint: cp, text: `Sesión enfocada en ${cp.id} (${cp.label}).` };
        }
        return {
          ok: true,
          kind: 'open_picker',
          picker: 'resume',
          items: [...this.checkpoints].reverse().map((c) => ({ id: c.id, label: c.label, meta: `${c.messageCount} msgs` })),
          text: this.checkpoints.length ? `Checkpoints de sesión (${this.checkpoints.length}):` : 'Sin checkpoints guardados aún.',
        };
      }

      case 'rewind': {
        const steps = Math.max(1, Number(args[0]) || 1);
        if (this.checkpoints.length === 0) return { ok: false, kind: 'error', text: 'Sin checkpoints para rebobinar.' };
        const idx = Math.max(0, this.checkpoints.length - steps);
        const cp = this.checkpoints[idx];
        this.messages.splice(cp.messageCount);
        this.checkpoints.splice(idx);
        return { ok: true, kind: 'session_rewound', checkpoint: cp, text: `Rebobinado a ${cp.id} (${this.messages.length} msgs restantes).` };
      }

      case 'btw': {
        const q = args.join(' ').trim();
        if (!q) return { ok: false, kind: 'error', text: 'Uso: /btw <pregunta lateral>' };
        return this.handleChatMessage(q, { ephemeralBtw: true });
      }

      case 'delegar': {
        if (args.length < 2) {
          return {
            ok: false,
            kind: 'error',
            text: `Uso: /delegar <empleado> [${CLOSED_PURPOSES.join('|')}] <objetivo>`,
          };
        }
        const empQuery = String(args[0] || '').replace(/^@/, '');
        const targetEmp = this.findEmployee(empQuery);
        if (!targetEmp) {
          return { ok: false, kind: 'error', text: `Empleado '${empQuery}' no encontrado en la empresa activa.` };
        }
        const maybePurpose = String(args[1] || '').toLowerCase();
        const hasExplicitPurpose = CLOSED_PURPOSES.includes(maybePurpose);
        const purpose = hasExplicitPurpose ? maybePurpose : (this.permissionEngine.isPlanMode() ? 'explore' : 'implement');
        const objective = (hasExplicitPurpose ? args.slice(2) : args.slice(1)).join(' ').trim();
        if (!objective) {
          return {
            ok: false,
            kind: 'error',
            text: `Falta objetivo. Uso: /delegar ${targetEmp.name} [${CLOSED_PURPOSES.join('|')}] <objetivo>`,
          };
        }
        return this._dispatchEmployeeHandoff({ targetEmp, purpose, objective });
      }

      case 'salir':
        return { ok: true, kind: 'exit_requested', text: 'Cerrando sesión de terminal limpiamente…' };

      case 'cuentas': {
        try {
          return await this._handleCuentas(args);
        } catch (err) {
          return { ok: false, kind: 'error', text: `✗ /cuentas: ${err?.message || String(err)}` };
        }
      }

      case 'muse': {
        try {
          return await this._handleMuse(args);
        } catch (err) {
          return { ok: false, kind: 'error', text: `✗ /muse: ${err?.message || String(err)}` };
        }
      }

      case 'cuenta': {
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'sesiones' && this.apiClient?.listMySessions) {
          const res = await this.apiClient.listMySessions();
          const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
          if (sessions.length === 0) {
            return { ok: true, kind: 'sessions_list', sessions: [], text: 'Sin sesiones activas registradas (vencidas se eliminan solas).' };
          }
          const lines = sessions.map(
            (s, i) => `${i + 1}. [${s.session_kind === 'terminal' ? 'terminal' : 'web'}] ${s.device_label || s.user_agent || s.family_id} · family=${s.family_id}`
          );
          return {
            ok: true,
            kind: 'sessions_list',
            sessions,
            text: `Sesiones activas (${sessions.length}; vencidas eliminadas solas):\n${lines.join('\n')}\nRevocar una: /cuenta revocar <family_id> · Cerrar otras: /cuenta cerrar-otras`,
          };
        }
        if (sub === 'revocar' && args[1] && this.apiClient?.revokeMySession) {
          const fam = String(args[1]).trim();
          await this.apiClient.revokeMySession(fam);
          return { ok: true, kind: 'session_revoked', family_id: fam, text: `Sesión ${fam} cerrada y revocada.` };
        }
        if (sub === 'cerrar-otras' && this.apiClient?.revokeOtherSessions) {
          const res = await this.apiClient.revokeOtherSessions({});
          return { ok: true, kind: 'sessions_revoked', revoked_count: res?.revoked_count || 0, text: `Sesiones adicionales cerradas: ${res?.revoked_count || 0}.` };
        }
        const accounts = this.gateway?.accountPool ? this.gateway.accountPool.getSnapshot() : [];
        return {
          ok: true,
          kind: 'account_info',
          user: this.state.user,
          accounts,
          text: `Usuario: ${this.state.user.name} (${this.state.user.role}) · Cuentas en pool: ${accounts.length} · Ver sesiones activas: /cuenta sesiones`,
        };
      }

      case 'estado': {
        const snap = this.gateway ? this.gateway.getStateSnapshot() : {};
        const conn = snap.connection || {};
        const accounts = this.gateway?.accountPool ? this.gateway.accountPool.getSnapshot() : (snap.accounts || []);
        const activeAcc = accounts.find((a) => a.is_active) || accounts[0] || null;
        const company = this.state.active_company;
        const trusted = this.state.trusted_employee;

        // Consultar presencia real de Muse si hay Bridge conectado
        let museBinding = this.state.muse_binding || null;
        if (this.apiClient?.listMuseBindings && company?.id) {
          try {
            const mb = await this.apiClient.listMuseBindings({ companyId: company.id });
            const list = Array.isArray(mb?.bindings) ? mb.bindings : [];
            museBinding = list.find((b) => b.status === 'active') || list[0] || museBinding;
            if (museBinding?.status === 'active') this.state.muse_binding = museBinding;
          } catch { /* mantener caché */ }
        }
        let sessionsCount = null;
        if (this.apiClient?.listMySessions) {
          try {
            const sr = await this.apiClient.listMySessions();
            if (Array.isArray(sr?.sessions)) sessionsCount = sr.sessions.length;
          } catch { /* non-fatal */ }
        }
        const pendingApprovals = (snap.pending_approvals || []).filter(
          (a) => !a?.expires_at || Date.parse(a.expires_at) > Date.now()
        );
        const activeSubs = (snap.subagents || []).filter((s) => ['working', 'running', 'waiting_approval'].includes(s.status));
        const museLine = museBinding
          ? `${museBinding.agent_label} [${museBinding.id}] · ${museBinding.presence_label_es || formatPresenceLabelEs(museBinding.presence_state, { stickyActive: museBinding.sticky_active, status: museBinding.status })}${museBinding.last_heartbeat_at ? ` · último pulso ${museBinding.last_heartbeat_at}` : ''}`
          : (trusted && isMuseModelKey(trusted.model_key) ? 'sin binding Muse activo (/muse invitar)' : 'no aplica (modelo no-Muse)');

        const lines = [
          `Estado INAGATE (${this.state.user?.name || 'usuario'} · rol ${this.state.user?.role || 'user'}):`,
          `  • Empresa activa : ${company ? `${company.name}${company.is_default ? ' ★' : ''} (${company.id})` : 'ninguna (/company)'}`,
          `  • Confianza      : ${trusted ? `${trusted.name} · modelo=${trusted.model_key || 'default'} · delegación=sí` : 'sin empleado de confianza (fallback sin delegación)'}`,
          `  • Agente Muse    : ${museLine}`,
          `  • Enlace Bridge  : ${conn.status || 'local'} · pausa global=${snap.paused ? 'ACTIVA' : 'inactiva'} · modo=${this.permissionEngine.approvalMode}`,
          `  • Pool cuentas   : ${accounts.length} conectada(s)${activeAcc ? ` · activa=${activeAcc.provider}:${activeAcc.label}` : ''} · switch=${snap.failover_policy || 'auto'}`,
          `  • Trabajo vivo   : ${activeSubs.length} subagente(s) · ${pendingApprovals.length} aprobación(es) vigente(s)${sessionsCount !== null ? ` · ${sessionsCount} sesión(es) activa(s)` : ''}`,
        ];
        return {
          ok: true,
          kind: 'status_live',
          status: {
            company,
            trusted_employee: trusted,
            muse_binding: museBinding,
            connection_status: conn.status || 'local',
            paused: Boolean(snap.paused),
            approval_mode: this.permissionEngine.approvalMode,
            accounts_count: accounts.length,
            active_subagents: activeSubs.length,
            pending_approvals: pendingApprovals.length,
            active_sessions: sessionsCount,
          },
          text: lines.join('\n'),
        };
      }

      case 'reconectar': {
        if (this.bridgeClient?.connect) await this.bridgeClient.connect();
        return { ok: true, kind: 'reconnected', text: 'Reconexión WS v2 solicitada.' };
      }

      case 'admin': {
        try {
          return await this._handleAdmin(args);
        } catch (err) {
          return { ok: false, kind: 'error', text: `✗ /admin: ${err?.message || String(err)}` };
        }
      }

      case 'uso': {
        const accounts = this.gateway?.accountPool ? this.gateway.accountPool.getSnapshot() : [];
        const totalApi = accounts.reduce((s, a) => s + Number(a.api_cost_usd || 0), 0);
        const totalEquiv = accounts.reduce((s, a) => s + Number(a.equiv_cost_usd || 0), 0);
        const lines = accounts.map(
          (a) => `• ${a.provider}:${a.label} [${a.billing_mode || 'subscription'}] → ${a.health_status} (req=${a.request_count}, failovers=${a.failover_count}, api=$${Number(a.api_cost_usd || 0).toFixed(4)})`
        );
        const header = `Costo API real: $${totalApi.toFixed(4)} (ref equiv: $${totalEquiv.toFixed(4)})`;
        return {
          ok: true,
          kind: command,
          accounts,
          api_cost_usd: Number(totalApi.toFixed(6)),
          equiv_cost_usd: Number(totalEquiv.toFixed(6)),
          text: lines.length ? `${header}\n${lines.join('\n')}` : `${header} · Sin cuentas cargadas aún.`,
        };
      }

      case 'logs': {
        const runId = args[0];
        if (!runId) return { ok: false, kind: 'error', text: 'Uso: /logs <run_id>' };
        const tail = this.gateway?.readLogTail ? this.gateway.readLogTail(runId, { fromOffset: 0 }) : { chunks: [], total: 0 };
        const body = (tail.chunks || []).map((c) => c.text).join('');
        return { ok: true, kind: 'log_tail', run_id: runId, tail, text: body || `(sin logs locales para ${runId})` };
      }

      default:
        return { ok: false, kind: 'unknown_command', text: `Comando desconocido: /${command}. Usá /help.` };
    }
  }
}
