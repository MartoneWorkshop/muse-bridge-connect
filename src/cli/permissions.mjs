/**
 * src/cli/permissions.mjs — Motor determinista de permisos en 3 capas, modos Shift+Tab,
 * /plan solo-lectura estricto y caché de sesión acotada (D-04, I-03, I-07, I-08).
 *
 * Patrones adaptados:
 *   - DeepSeek Harness (MIT — Copyright (c) 2026 DeepSeek): @deepseek-ai/dsh-permission-presets
 *     (ejes ortogonales sandbox ≠ approval; `auto` jamás default persistente).
 *   - Omnigent (Apache-2.0): caché de aprobación acotada por `(policy_name, phase, scope_root)`.
 *   - INAGATE: evaluación 3 capas (Empresa/Admin → Empleado → Sesión) con máxima severidad
 *     `DENY > ASK > ALLOW` en TODAS las fases incluido `agent_start`.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { isPathWithinRoots } from '../workspace/tree.mjs';

export const APPROVAL_MODES = Object.freeze(['manual', 'accept-edits', 'plan']);
export const SANDBOX_MODES = Object.freeze(['workspace-write', 'read-only']);

const MUTATING_ACTIONS = new Set([
  'write',
  'edit',
  'apply_patch',
  'delete',
  'move',
  'shell',
  'shell_write',
  'git_push',
  'git_commit',
  'deploy',
  'employee_create_persistent',
  'skill_import_write',
]);

const EDIT_ACTIONS = new Set(['write', 'edit', 'apply_patch']);

const VERDICT_RANK = Object.freeze({ ALLOW: 1, ASK: 2, DENY: 3 });

function worstVerdict(a, b) {
  const ra = VERDICT_RANK[a] || 0;
  const rb = VERDICT_RANK[b] || 0;
  return rb > ra ? b : a;
}

export class PermissionEngine {
  constructor({
    sandboxMode = 'workspace-write',
    approvalMode = 'manual',
    companyPolicies = [],
    employeePolicies = [],
    sessionPolicies = [],
    allowAcceptEdits = true,
  } = {}) {
    this.sandboxMode = SANDBOX_MODES.includes(sandboxMode) ? sandboxMode : 'workspace-write';
    this.approvalMode = APPROVAL_MODES.includes(approvalMode) ? approvalMode : 'manual';
    this.companyPolicies = Array.isArray(companyPolicies) ? [...companyPolicies] : [];
    this.employeePolicies = Array.isArray(employeePolicies) ? [...employeePolicies] : [];
    this.sessionPolicies = Array.isArray(sessionPolicies) ? [...sessionPolicies] : [];
    this.allowAcceptEdits = Boolean(allowAcceptEdits);
    /** @type {Map<string, { policyName: string, phase: string, scopeRoot: string, grantedAt: string }>} */
    this._sessionCache = new Map();
    this._modeBeforePlan = 'manual';
  }

  _cacheKey({ policyName, phase, scopeRoot }) {
    return `${String(policyName || 'default')}::${String(phase || 'tool_call')}::${String(scopeRoot || '*')}`;
  }

  /**
   * Shift+Tab: cicla SOLO `approvalMode` permitido (`manual` → `accept-edits` → `plan`).
   * Nunca debilita `sandboxMode` (ejes estrictamente ortogonales, I-07).
   */
  cycleMode() {
    const allowed = this.allowAcceptEdits ? ['manual', 'accept-edits', 'plan'] : ['manual', 'plan'];
    const idx = allowed.indexOf(this.approvalMode);
    const next = allowed[(idx + 1) % allowed.length];
    this.setApprovalMode(next);
    return this.approvalMode;
  }

  setApprovalMode(mode) {
    const m = String(mode || '').toLowerCase();
    if (!APPROVAL_MODES.includes(m)) {
      throw new GatewayError(ERROR_CODES.PERMISSION_DENIED, `Modo de permiso inválido: '${mode}'. Permitidos: ${APPROVAL_MODES.join(', ')}.`, { status: 400 });
    }
    if (m === 'accept-edits' && !this.allowAcceptEdits) {
      throw new GatewayError(ERROR_CODES.PERMISSION_DENIED, 'La política corporativa deshabilita accept-edits.', { status: 403 });
    }
    if (m === 'plan' && this.approvalMode !== 'plan') {
      this._modeBeforePlan = this.approvalMode;
    }
    this.approvalMode = m;
    return this.approvalMode;
  }

  enterPlanMode() {
    return this.setApprovalMode('plan');
  }

  exitPlanMode(targetMode = null) {
    const next = targetMode && targetMode !== 'plan' ? targetMode : (this._modeBeforePlan || 'manual');
    this.approvalMode = APPROVAL_MODES.includes(next) && next !== 'plan' ? next : 'manual';
    return this.approvalMode;
  }

  isPlanMode() {
    return this.approvalMode === 'plan';
  }

  rememberSessionApproval({ policyName, phase = 'tool_call', scopeRoot = '*' } = {}) {
    const key = this._cacheKey({ policyName, phase, scopeRoot });
    const entry = {
      policyName: String(policyName || 'default'),
      phase: String(phase || 'tool_call'),
      scopeRoot: String(scopeRoot || '*'),
      grantedAt: new Date().toISOString(),
    };
    this._sessionCache.set(key, entry);
    return entry;
  }

  hasSessionApproval({ policyName, phase = 'tool_call', scopeRoot = '*' } = {}) {
    return this._sessionCache.has(this._cacheKey({ policyName, phase, scopeRoot }));
  }

  clearSessionApprovals() {
    this._sessionCache.clear();
  }

  /**
   * Evalúa una acción en las 3 capas (Empresa/Admin → Empleado → Sesión) + modo actual.
   * Garantía: `DENY > ASK > ALLOW` en TODAS las fases incluido `agent_start` (I-08).
   */
  evaluate({
    phase = 'tool_call',
    actionKind = 'read',
    toolName = '',
    targetPath = null,
    workspaceRoots = [],
    policyName = null,
    scopeRoot = null,
    extra = {},
  } = {}) {
    const pName = policyName || toolName || actionKind || 'default';
    const effectiveScope = scopeRoot || (Array.isArray(workspaceRoots) && workspaceRoots[0]) || '*';
    const isMutating = MUTATING_ACTIONS.has(actionKind);
    const isEdit = EDIT_ACTIONS.has(actionKind);

    // 1. Evaluar políticas explícitas en las 3 capas (Empresa/Admin -> Empleado -> Sesión)
    // Máxima severidad gana: ninguna capa inferior puede relajar un DENY corporativo (incluye agent_start).
    let combined = 'ALLOW';
    let winningReason = null;
    let winningLayer = null;
    const layers = [
      ['company_admin', this.companyPolicies],
      ['employee', this.employeePolicies],
      ['session', this.sessionPolicies],
    ];
    for (const [layerName, list] of layers) {
      for (const fn of list) {
        if (typeof fn !== 'function') continue;
        const res = fn({ phase, actionKind, toolName, targetPath, workspaceRoots, extra });
        if (!res || !res.verdict) continue;
        const v = String(res.verdict).toUpperCase();
        if (!VERDICT_RANK[v]) continue;
        if (VERDICT_RANK[v] > VERDICT_RANK[combined] || (v === 'DENY' && combined !== 'DENY')) {
          combined = worstVerdict(combined, v);
          winningReason = res.reason || `${layerName}: ${v}`;
          winningLayer = layerName;
        }
      }
    }

    if (combined === 'DENY') {
      return {
        verdict: 'DENY',
        code: ERROR_CODES.PERMISSION_DENIED,
        layer: winningLayer,
        reason: winningReason || 'Bloqueado por política determinista.',
        sandboxMode: this.sandboxMode,
        approvalMode: this.approvalMode,
      };
    }

    // 2. Modo /plan: bloqueo determinista de toda mutación o shell de escritura (I-03)
    if (this.approvalMode === 'plan' && isMutating) {
      return {
        verdict: 'DENY',
        code: ERROR_CODES.PLAN_MODE_READ_ONLY,
        layer: 'plan_mode',
        reason: `Modo /plan (solo lectura determinista): acción '${actionKind}' bloqueada hasta aprobar el plan.`,
        sandboxMode: this.sandboxMode,
        approvalMode: this.approvalMode,
      };
    }

    // 3. Eje sandbox ortogonal: read-only bloquea cualquier escritura
    if (this.sandboxMode === 'read-only' && isMutating) {
      return {
        verdict: 'DENY',
        code: ERROR_CODES.PERMISSION_DENIED,
        layer: 'sandbox',
        reason: `Sandbox read-only bloquea acción mutante '${actionKind}'.`,
        sandboxMode: this.sandboxMode,
        approvalMode: this.approvalMode,
      };
    }

    // 4. Confinamiento al árbol de trabajo para mutaciones de archivos
    const insideWorkspace = targetPath ? isPathWithinRoots(targetPath, workspaceRoots) : true;
    if (isEdit && targetPath && !insideWorkspace) {
      combined = worstVerdict(combined, 'ASK');
      winningReason = winningReason || `Edición fuera del árbol de trabajo autorizado: ${targetPath}`;
    }

    // 5. Política por modo de aprobación
    if (isMutating) {
      if (this.approvalMode === 'accept-edits' && isEdit && insideWorkspace && combined === 'ALLOW') {
        return {
          verdict: 'ALLOW',
          layer: 'accept_edits',
          reason: 'Auto-aprobado dentro del árbol en modo accept-edits.',
          sandboxMode: this.sandboxMode,
          approvalMode: this.approvalMode,
        };
      }
      combined = worstVerdict(combined, 'ASK');
      winningReason = winningReason || `Confirmación humana requerida para '${actionKind}' (${this.approvalMode}).`;
    }

    // 6. Caché de sesión acotada (D-04): SOLO aplica a ASK (jamás a DENY)
    if (combined === 'ASK' && this.hasSessionApproval({ policyName: pName, phase, scopeRoot: effectiveScope })) {
      return {
        verdict: 'ALLOW',
        layer: 'session_cache',
        reason: `Aprobado por memoria de sesión (${pName}::${phase}::${effectiveScope}).`,
        sandboxMode: this.sandboxMode,
        approvalMode: this.approvalMode,
        cached: true,
      };
    }

    return {
      verdict: combined,
      layer: winningLayer || 'mode',
      reason: winningReason || 'Permitido.',
      policyName: pName,
      phase,
      scopeRoot: effectiveScope,
      sandboxMode: this.sandboxMode,
      approvalMode: this.approvalMode,
    };
  }
}
