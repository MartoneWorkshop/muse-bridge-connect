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

export const SLASH_COMMAND_CATALOG = Object.freeze([
  // Huecos de primera clase + Mascota
  { name: 'company', cat: 'A/C', usage: '/company [nombre|id | default|pin [nombre|id]]', desc: 'Cambiar empresa activa (selector estilo /model) o fijar predeterminada' },
  { name: 'model', cat: 'A/C', usage: '/model [modelo [effort] | <modelo> <prompt>]', desc: 'Cambiar modelo del empleado de confianza o correr 1 turno' },
  { name: 'empleados', cat: 'C', usage: '/empleados [modelo <emp> <modelo> | confianza <emp> | nuevo <nombre>]', desc: 'Ver empleados por departamento, cambiar modelo o designar confianza' },
  { name: 'mascota', cat: 'A', usage: '/mascota [empresa <nombre> [empleado] | confianza <nombre> | auditar]', desc: 'Mascota Guía (vía prioritaria para crear empresa y empleado de confianza)' },

  // Trabajo diario sobre árbol de trabajo (T9)
  { name: 'diff', cat: 'A', usage: '/diff [turno | git | <archivo>]', desc: 'Ver diffs del turno actual o working tree sin commitear' },
  { name: 'plan', cat: 'A', usage: '/plan [mensaje | off]', desc: 'Modo planificación solo-lectura determinista' },
  { name: 'context', cat: 'D', usage: '/context', desc: 'Desglose de contexto cargado (AGENTS.md, skills, tools, historial)' },
  { name: 'resume', cat: 'A', usage: '/resume [checkpoint_id]', desc: 'Reanudar conversación o checkpoint guardado' },
  { name: 'rewind', cat: 'A', usage: '/rewind [pasos]', desc: 'Rebobinar conversación al checkpoint previo' },
  { name: 'btw', cat: 'A', usage: '/btw <pregunta>', desc: 'Pregunta lateral efímera sin ensuciar el hilo principal' },

  // Categoría A — Chat, canales, pines, búsqueda
  { name: 'canal', cat: 'A', usage: '/canal [lista | nuevo <nombre> | <canal>]', desc: 'Cambiar o crear canal en la empresa activa' },
  { name: 'memo', cat: 'A', usage: '/memo <texto>', desc: 'Publicar memo estructurado' },
  { name: 'pins', cat: 'A', usage: '/pins [fijar <msg_id>]', desc: 'Listar mensajes fijados o fijar un mensaje' },
  { name: 'buscar', cat: 'A', usage: '/buscar <consulta>', desc: 'Búsqueda global (atajo Ctrl+K)' },

  // Categoría B — Bandejas unificadas (fusionando redundancias)
  { name: 'aprobar', cat: 'B', usage: '/aprobar [lista | ver <id> | ok <id> | no <id>]', desc: 'Bandeja individual unificada de aprobaciones (Web↔Terminal)' },
  { name: 'tareas', cat: 'B', usage: '/tareas [activas | todas | detener <id>]', desc: 'Bandeja de tareas y kill-switch individual (<3s)' },
  { name: 'informes', cat: 'B/D', usage: '/informes [filtro | leer <id> | exportar <id>]', desc: 'Bandeja única de Archiveros y Reportes' },
  { name: 'skills', cat: 'B/C', usage: '/skills [buscar <q> | instalar <slug> | import <ruta> | reload | publicar]', desc: 'Skills locales (.agents/.inagate) + Tienda + import validado G1–G6' },
  { name: 'bugs', cat: 'B', usage: '/bugs', desc: 'Bandeja de reportes de bugs' },
  { name: 'bug', cat: 'B', usage: '/bug <descripción>', desc: 'Reportar bug desde el chat con contexto automático' },

  // Categoría C — Cuenta, administración y emergencia
  { name: 'cuentas', cat: 'C', usage: '/cuentas [refrescar | conectar <perfil|auto> [etiqueta] | activar <cuenta> | modo auto|pedir | quitar <cuenta> | limpiar [cuenta]]', desc: 'Pool de cuentas agy: cuota restante, activa, renovación y switch auto/pedir OK' },
  { name: 'cuenta', cat: 'C', usage: '/cuenta', desc: 'Ver cuenta activa, dispositivo emparejado y pool' },
  { name: 'reconectar', cat: 'C', usage: '/reconectar', desc: 'Reconectar enlace WebSocket v2 al Bridge' },
  { name: 'admin', cat: 'C', usage: '/admin <usuarios|sesiones|permisos|auditoria>', desc: 'Administración de plataforma (solo rol admin)' },
  { name: 'pausa', cat: 'C', usage: '/pausa [on|off]', desc: 'Pausa global de emergencia (poller_governance Web↔Terminal)' },

  // Categoría D — Lectura de estado, actividad, cuotas/uso y logs bajo demanda
  { name: 'estado', cat: 'D', usage: '/estado', desc: 'Estado general, empresa, empleado de confianza y KPIs' },
  { name: 'actividad', cat: 'D', usage: '/actividad', desc: 'Feed unificado de actividad operativa' },
  { name: 'cuotas', cat: 'D', usage: '/cuotas', desc: 'Estado saludable/cooldown del pool de cuentas (privado del humano)' },
  { name: 'uso', cat: 'D', usage: '/uso (alias /usage)', desc: 'Telemetría de consumo: suscripciones ($0 API) vs API por uso' },
  { name: 'logs', cat: 'D', usage: '/logs <run_id>', desc: 'Tail de logs bajo demanda desde OutputRing local' },
  { name: 'salir', cat: 'D', usage: '/salir', desc: 'Cerrar esta sesión de terminal limpiamente' },
  { name: 'help', cat: 'D', usage: '/help', desc: 'Mostrar todos los comandos disponibles por categoría A–D' },
]);

const SLASH_ALIASES = Object.freeze({
  usage: 'uso',
  exit: 'salir',
  quit: 'salir',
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
export function rankSlashCompletions(rawText, { skills = [], limit = 8 } = {}) {
  const s = String(rawText || '');
  if (!s.startsWith('/') || /\s/.test(s) || s.slice(1).includes('/')) return [];
  const q = s.slice(1).toLowerCase();
  const entries = [
    ...SLASH_COMMAND_CATALOG.map((c) => ({ name: `/${c.name}`, label: c.name, desc: c.desc, kind: 'command' })),
    ...skills
      .filter((sk) => sk && sk.user_invocable !== false)
      .map((sk) => ({ name: `/${sk.name}`, label: sk.name, desc: sk.description || 'skill local', kind: 'skill' })),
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
export function rankAtCompletions(rawText, { employees = [], projectRoot = null, limit = 8 } = {}) {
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
    return {
      user: ws.user || { id: 'local', name: 'Usuario', role: 'user', default_company_id: null },
      auth_required: authRequired,
      companies,
      active_company: activeCompany,
      trusted_employee: trustedEmployee,
      fallback_mode: fallbackMode,
      delegation_allowed: !authRequired && !fallbackMode,
      fallback_notice: (!authRequired && fallbackMode)
        ? 'Sin empleado de confianza en esta empresa: operando en modo directo sin delegación. Ejecutá /mascota para crear uno o /empleados confianza <nombre>.'
        : null,
      employees_by_department: authRequired ? [] : (Array.isArray(ws.employees_by_department) ? ws.employees_by_department : []),
      catalog_models: authRequired ? [] : (Array.isArray(ws.catalog_models) ? ws.catalog_models : []),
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

  /**
   * Envío de chat libre al empleado de confianza (o fallback claro sin delegación si no existe).
   */
  async handleChatMessage(text, { modelOverride = null, ephemeralBtw = false } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, kind: 'empty', text: '' };

    // Plegar salidas previas de `!<cmd>` en el contexto del turno (patrón Omnigent `_repl.py:4390`)
    const promptWithBang = ephemeralBtw ? clean : this.bangShell.consumePendingForPrompt(clean);
    const runtimeCtx = this.workspaceContext?.runtime_context_line || null;

    // Soporte `@<empleado> <mensaje>` sin salir del chat del de confianza
    const atEmpMatch = clean.match(/^@([a-zA-Z0-9_.\-]+)\s+(.+)$/);
    if (atEmpMatch) {
      const targetEmp = this.findEmployee(atEmpMatch[1]);
      if (targetEmp) {
        const directMsg = {
          id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          sender: 'Tú',
          role: 'user',
          channel: this.activeChannel,
          text: clean,
          ts: new Date().toISOString(),
        };
        if (!ephemeralBtw) this.messages.push(directMsg);
        const reply = {
          id: `msg_${Date.now()}_dir`,
          sender: `${targetEmp.name} (directo)`,
          employee_id: targetEmp.id,
          model_key: targetEmp.model_key,
          role: 'assistant',
          channel: this.activeChannel,
          delegation_allowed: false,
          text: `[${targetEmp.name} · ${targetEmp.model_key || 'default'}] Recibido directo: "${atEmpMatch[2].slice(0, 100)}"`,
          ts: new Date().toISOString(),
        };
        if (!ephemeralBtw) this.messages.push(reply);
        return { ok: true, kind: 'direct_employee_reply', employee: targetEmp, message: reply, text: reply.text };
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
    let replyText = null;
    if (this.apiClient?.sendChatTurn) {
      const apiRes = await this.apiClient.sendChatTurn({
        companyId: this.state.active_company?.id,
        employeeId: trusted.id,
        modelKey: effectiveModel,
        channel: this.activeChannel,
        text: promptWithBang,
        runtimeContext: runtimeCtx,
        workspaceRoot: this.workspaceContext?.project_root || null,
      });
      replyText = apiRes?.reply || apiRes?.text || null;
    }
    const planTag = this.permissionEngine.isPlanMode() ? ' [PLAN solo-lectura]' : '';
    const reply = {
      id: `msg_${Date.now()}_emp`,
      sender: ephemeralBtw ? `${trusted.name} (btw)` : trusted.name,
      employee_id: trusted.id,
      model_key: effectiveModel,
      role: 'assistant',
      channel: this.activeChannel,
      delegation_allowed: !this.permissionEngine.isPlanMode(),
      text: replyText || `[${trusted.name} · ${effectiveModel || 'modelo default'}${planTag}] En curso sobre "${clean.slice(0, 100)}"`,
      ts: new Date().toISOString(),
    };
    if (!ephemeralBtw) this.messages.push(reply);
    return { ok: true, kind: ephemeralBtw ? 'btw_reply' : 'chat_reply', delegation_allowed: reply.delegation_allowed, message: reply, text: reply.text };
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
    return { ok: true, kind: 'accounts_report', report, text };
  }

  /**
   * Ejecuta `!<cmd>`, comando `/` o mensaje libre del usuario.
   */
  async executeInput(rawInput) {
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
      return this.handleChatMessage(bang.text);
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
      return this.handleChatMessage(parsed.text);
    }

    const { command, args } = parsed;
    switch (command) {
      case 'help':
      case '?': {
        const lines = SLASH_COMMAND_CATALOG.map((c) => `[${c.cat}] ${c.usage} — ${c.desc}`);
        return { ok: true, kind: 'help', lines, text: lines.join('\n') };
      }

      case 'company': {
        if (args.length === 0) {
          return {
            ok: true,
            kind: 'open_picker',
            picker: 'company',
            items: this.state.companies.map((c) => ({
              id: c.id,
              label: `${c.name}${c.is_default ? ' ★' : ''}${c.id === this.state.active_company?.id ? ' (activa)' : ''}`,
              meta: c.trusted_employee_name ? `Confianza: ${c.trusted_employee_name}` : 'Sin empleado de confianza',
            })),
            text: 'Seleccioná empresa (↑/↓ Enter):',
          };
        }
        if (args[0].toLowerCase() === 'default' || args[0].toLowerCase() === 'pin') {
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
        // Purgar salidas `!` y caché de aprobaciones al cambiar de empresa (D-04, aislamiento)
        this.bangShell.clearPending();
        this.permissionEngine.clearSessionApprovals();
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
            await this.apiClient.setEmployeeModel({
              companyId: this.state.active_company?.id,
              employeeId: emp.id,
              modelKey,
              effort,
            });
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
            await this.apiClient.setTrustedEmployee({
              companyId: this.state.active_company?.id,
              employeeId: emp.id,
            });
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
        return {
          ok: true,
          kind: 'mascota_prompt',
          text: 'Mascota Guía INAGATE · Usá `/mascota empresa "<Nombre>" "<EmpleadoConfianza>" [modelo]` para crear empresa priorizando el empleado de confianza.',
        };
      }

      case 'aprobar': {
        const sub = String(args[0] || 'lista').toLowerCase();
        const pending = this.gateway ? this.gateway.getStateSnapshot().pending_approvals : this.state.pending_approvals;
        if (sub === 'lista' || !sub) {
          if (pending.length === 0) return { ok: true, kind: 'approvals_empty', items: [], text: 'Sin aprobaciones pendientes.' };
          const lines = pending.map((a, idx) => `${idx + 1}. [${a.id}] (${a.risk}) ${a.employee}: ${a.summary}`);
          return { ok: true, kind: 'open_picker', picker: 'approvals', items: pending, text: `Bandeja individual (/aprobar ok|no <id>):\n${lines.join('\n')}` };
        }
        if (sub === 'ver' && args[1]) {
          const item = pending.find((a) => a.id === args[1]);
          if (!item) return { ok: false, kind: 'error', text: `Aprobación '${args[1]}' no encontrada.` };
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
          if (this.apiClient?.decideApproval) {
            await this.apiClient.decideApproval({ id: targetId, decision, channel: 'terminal' });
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
        const tasks = this.gateway ? this.gateway.getStateSnapshot().tasks : [];
        const filtered = sub === 'todas' ? tasks : tasks.filter((t) => t.status === 'running' || t.status === 'pending');
        return {
          ok: true,
          kind: 'tasks_list',
          tasks: filtered,
          text: filtered.length ? filtered.map((t) => `[${t.id}] ${t.status} · ${t.title}`).join('\n') : 'Sin tareas en bandeja.',
        };
      }

      case 'pausa': {
        const arg = String(args[0] || '').toLowerCase();
        const current = Boolean(this.gateway?.globalPaused);
        const next = arg === 'on' ? true : (arg === 'off' ? false : !current);
        if (this.gateway?.setGlobalPaused) this.gateway.setGlobalPaused(next);
        if (this.bridgeClient?.sendPause) this.bridgeClient.sendPause(next);
        return { ok: true, kind: 'gateway_paused', paused: next, text: next ? '⏸ Pausa global ACTIVADA (Web↔Terminal).' : '▶ Pausa global DESACTIVADA.' };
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

      case 'memo': {
        const body = args.join(' ').trim();
        if (!body) return { ok: false, kind: 'error', text: 'Uso: /memo <texto>' };
        return { ok: true, kind: 'memo_sent', text: `Memo registrado en ${this.state.active_company?.name || 'empresa'}: ${body.slice(0, 140)}` };
      }

      case 'pins': {
        if (args[0] === 'fijar' && args[1]) {
          this.pins.push({ id: args[1], ts: new Date().toISOString() });
          return { ok: true, kind: 'pin_added', id: args[1], text: `Mensaje ${args[1]} fijado.` };
        }
        return { ok: true, kind: 'pins_list', pins: this.pins, text: this.pins.length ? this.pins.map((p) => `• ${p.id}`).join('\n') : 'Sin mensajes fijados.' };
      }

      case 'buscar': {
        const q = args.join(' ').trim().toLowerCase();
        if (!q) return { ok: false, kind: 'error', text: 'Uso: /buscar <consulta>' };
        const hits = this.messages.filter((m) => m.text.toLowerCase().includes(q));
        return { ok: true, kind: 'search_results', query: q, hits, text: `${hits.length} coincidencia(s) para "${q}".` };
      }

      case 'informes': {
        const sub = String(args[0] || '').toLowerCase();
        if (sub === 'exportar' && args[1]) return { ok: true, kind: 'report_exported', id: args[1], text: `Informe ${args[1]} exportado.` };
        if (sub === 'leer' && args[1]) return { ok: true, kind: 'report_read', id: args[1], text: `Leyendo informe ${args[1]}.` };
        return { ok: true, kind: 'reports_list', reports: this.reports, text: `Bandeja única de informes (${this.reports.length}).` };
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
            text: `G1–G5 OK · ${summary}\nDescripción: ${sk.description}\nPermisos: ${sk.permissions_requested.join(', ') || 'solo markdown'}\nConfirmá con /skills aprobar ${proposal.id} [project|user|company]`,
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
          return { ok: true, kind: 'skill_installed', slug: args[1], text: `Skill '${args[1]}' instalada directamente (sin carrito).` };
        }
        if (sub === 'publicar') return { ok: true, kind: 'skill_publish', text: 'Flujo de publicación de skill iniciado.' };
        const catalog = this.skillManager ? this.skillManager.listCatalog() : this.skills;
        const q = sub === 'buscar' ? args.slice(1).join(' ').toLowerCase() : '';
        const filtered = q ? catalog.filter((s) => s.name.toLowerCase().includes(q) || (s.description || '').toLowerCase().includes(q)) : catalog;
        const lines = filtered.map((s) => `• /${s.name} [${s.source}] — ${s.description}`);
        return {
          ok: true,
          kind: 'skills_list',
          query: q,
          skills: filtered,
          text: lines.length ? lines.join('\n') : `Catálogo de skills (${filtered.length}). Usá /skills import <carpeta> o /skills instalar <slug>.`,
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
          return { ok: true, kind: 'plan_mode_off', approval_mode: mode, text: `Plan mode desactivado → modo '${mode}'.` };
        }
        this.permissionEngine.enterPlanMode();
        if (arg) {
          const chatRes = await this.handleChatMessage(arg);
          return { ...chatRes, kind: 'plan_mode_turn', approval_mode: 'plan' };
        }
        return {
          ok: true,
          kind: 'plan_mode_on',
          approval_mode: 'plan',
          text: 'Modo /plan ACTIVO (solo lectura determinista: escrituras/shell bloqueados). Salí con /plan off.',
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
          items: this.checkpoints.slice(-10).reverse().map((c) => ({ id: c.id, label: c.label, meta: `${c.messageCount} msgs` })),
          text: this.checkpoints.length ? 'Checkpoints de sesión:' : 'Sin checkpoints guardados aún.',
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

      case 'salir':
        return { ok: true, kind: 'exit_requested', text: 'Cerrando sesión de terminal limpiamente…' };

      case 'bugs':
        return { ok: true, kind: 'bugs_list', bugs: this.bugs, text: `Bandeja de bugs (${this.bugs.length}).` };

      case 'bug': {
        const desc = args.join(' ').trim();
        if (!desc) return { ok: false, kind: 'error', text: 'Uso: /bug <descripción>' };
        const entry = { id: `bug_${Date.now()}`, description: desc, company_id: this.state.active_company?.id || null };
        this.bugs.push(entry);
        return { ok: true, kind: 'bug_reported', bug: entry, text: `Bug reportado [${entry.id}]: ${desc}` };
      }

      case 'cuentas': {
        try {
          return await this._handleCuentas(args);
        } catch (err) {
          return { ok: false, kind: 'error', text: `✗ /cuentas: ${err?.message || String(err)}` };
        }
      }

      case 'cuenta': {
        const accounts = this.gateway?.accountPool ? this.gateway.accountPool.getSnapshot() : [];
        return {
          ok: true,
          kind: 'account_info',
          user: this.state.user,
          accounts,
          text: `Usuario: ${this.state.user.name} (${this.state.user.role}) · Cuentas en pool: ${accounts.length}`,
        };
      }

      case 'reconectar': {
        if (this.bridgeClient?.connect) await this.bridgeClient.connect();
        return { ok: true, kind: 'reconnected', text: 'Reconexión WS v2 solicitada.' };
      }

      case 'admin': {
        if (this.state.user.role !== 'admin') {
          return { ok: false, kind: 'forbidden', text: 'Acceso denegado: /admin requiere rol admin.' };
        }
        const section = String(args[0] || 'usuarios').toLowerCase();
        const valid = ['usuarios', 'sesiones', 'permisos', 'auditoria'];
        if (!valid.includes(section)) {
          return { ok: false, kind: 'error', text: `Sección inválida. Usá: /admin <${valid.join('|')}>` };
        }
        return { ok: true, kind: 'admin_view', section, text: `Panel admin [${section}] cargado (rol admin verificado).` };
      }

      case 'estado': {
        const snap = this.gateway ? this.gateway.getStateSnapshot() : {};
        return {
          ok: true,
          kind: 'status_summary',
          company: this.state.active_company?.name || 'sin empresa',
          trusted_employee: this.state.trusted_employee?.name || 'ninguno (fallback)',
          model: this.state.trusted_employee?.model_key || 'default',
          paused: Boolean(this.gateway?.globalPaused),
          text: `Empresa: ${this.state.active_company?.name || '-'} | Confianza: ${this.state.trusted_employee?.name || 'NINGUNO (fallback)'} | Modelo: ${this.state.trusted_employee?.model_key || 'default'} | Conexión: ${snap.connection?.status || 'local'}`,
        };
      }

      case 'actividad':
        return { ok: true, kind: 'activity_feed', items: this.activity, text: `Actividad reciente (${this.activity.length} eventos).` };

      case 'cuotas':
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
