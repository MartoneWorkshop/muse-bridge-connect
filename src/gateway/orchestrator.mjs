/**
 * src/gateway/orchestrator.mjs — Orquestación Multi-Modelo Cooperativa Subscription-First ("Pasar la Bola", Slice 4).
 *
 * Implementa §2.7, §2.8, D-09 y D-10:
 *   - Distintos proveedores/modelos (Muse/Gemini, Claude, GPT/Codex) cooperan en el mismo escritorio compacto.
 *   - Preflight silencioso de disponibilidad real (`AdapterRegistry` + `AccountPool`).
 *   - Pase de bola estructurado (`handoff` tipado, 0 volcado de transcripts ajenos).
 *   - Revisión cruzada multi-vendor determinista (revisor de proveedor distinto al implementador, solo diff snapshot + contrato).
 *   - D-09 (dos niveles gobernados): spawns efímeros dentro de profundidad/presupuesto permitidos;
 *     alta persistente de empleado nuevo o cambio permanente exige aprobación `ASK`.
 *   - D-10 (Subscription-First): costo API `$0.00` por defecto en CLIs de suscripción; nunca desborda a API paga sin `ASK`.
 *   - Aprobaciones de subagentes espejadas en raíz pero ruteadas a `target_task_id` del hijo (lección Omnigent `_repl.py:1223`).
 */

import crypto from 'node:crypto';
import { GatewayError, ERROR_CODES } from '../errors.mjs';

export const CLOSED_PURPOSES = Object.freeze(['implement', 'review', 'explore', 'search']);
export const DEFAULT_MAX_DELEGATION_DEPTH = 3;

export function inferProviderFromModelKey(modelKey) {
  const m = String(modelKey || '').toLowerCase();
  if (m.includes('claude') || m.includes('sonnet') || m.includes('opus') || m.includes('haiku')) return 'anthropic';
  if (m.includes('gpt') || m.includes('codex') || m.startsWith('o1') || m.startsWith('o3') || m.startsWith('o4')) return 'openai';
  if (m.includes('gemini') || m.includes('carbon') || m.includes('hydrogen') || m.includes('neon')) return 'antigravity';
  // Modelos locales OpenAI-compatible (Ollama/vLLM/LM Studio)
  if (/(qwen|llama|mistral|deepseek|gemma|phi|ollama)/i.test(m)) return 'openai_compat';
  // Modelos `muse-*` corren en el agente Muse personal (MCP remoto), NO en agy: proveedor propio.
  if (m.includes('muse')) return 'muse';
  return 'antigravity';
}

export function isMuseModelKey(modelKey) {
  return inferProviderFromModelKey(modelKey) === 'muse';
}

export function shortModelTag(modelKey, provider = null) {
  const p = provider || inferProviderFromModelKey(modelKey);
  if (p === 'anthropic') return 'claude';
  if (p === 'openai') return 'gpt';
  if (p === 'openai_compat') return 'local';
  if (p === 'antigravity' || p === 'gemini-api' || p === 'muse') return 'muse';
  return p || 'llm';
}

export function formatHandoffLine(handoff) {
  const fromTag = shortModelTag(handoff.from_model, handoff.from_provider);
  const toTag = shortModelTag(handoff.to_model, handoff.to_provider);
  const label = handoff.title || handoff.task_id || handoff.purpose;
  return `⇄ Relevo: ${handoff.from_employee}(${fromTag}) → ${handoff.to_employee}(${toTag}) [${handoff.purpose}: ${label}]`;
}

export class MultiModelOrchestrator {
  constructor({
    gateway = null,
    accountPool = null,
    adapterRegistry = null,
    apiClient = null,
    bridgeClient = null,
    ownerId = 'local',
    maxDepth = DEFAULT_MAX_DELEGATION_DEPTH,
    defaultBillingMode = 'subscription',
  } = {}) {
    this.gateway = gateway;
    this.accountPool = accountPool || gateway?.accountPool || null;
    this.adapterRegistry = adapterRegistry || gateway?.adapterRegistry || null;
    this.apiClient = apiClient;
    this.bridgeClient = bridgeClient;
    this.ownerId = ownerId;
    this.maxDepth = maxDepth;
    this.defaultBillingMode = defaultBillingMode;
  }

  /**
   * Preflight silencioso de proveedores/cuentas disponibles (patrón Polly `polly/config.yaml:68-95`).
   */
  async preflightRoster() {
    const report = { available: {}, unavailable: [] };
    const adapters = this.adapterRegistry ? this.adapterRegistry.list() : [];
    for (const adapter of adapters) {
      let det = { available: true, provider: adapter.id };
      if (typeof adapter.detect === 'function') {
        try {
          det = await adapter.detect();
        } catch (err) {
          det = { available: false, provider: adapter.id, reason: err.message };
        }
      }
      const eligible = this.accountPool
        ? this.accountPool.getEligibleAccounts({ ownerId: this.ownerId, provider: adapter.id })
        : [];
      const ready = Boolean(det.available) && (this.accountPool ? eligible.length > 0 : true);
      report.available[adapter.id] = {
        ready,
        billing_modes: [...new Set(eligible.map((a) => a.billingMode))],
        accounts: eligible.length,
        reason: ready ? null : (det.reason || 'sin_cuentas_disponibles'),
      };
      if (!ready) {
        report.unavailable.push({ provider: adapter.id, reason: report.available[adapter.id].reason });
      }
    }
    return report;
  }

  /**
   * Selecciona un revisor de proveedor/vendor DISTINTO al implementador (revisión cruzada multi-vendor).
   */
  selectCrossVendorReviewer({ implementerProvider, employees = [] } = {}) {
    const impProv = String(implementerProvider || '').toLowerCase();
    const candidates = employees.filter((e) => {
      const prov = inferProviderFromModelKey(e.model_key);
      return prov !== impProv;
    });
    if (candidates.length === 0) return null;
    // Priorizar empleados con cuentas saludables disponibles en suscripción
    if (this.accountPool) {
      for (const c of candidates) {
        const prov = inferProviderFromModelKey(c.model_key);
        const subAccs = this.accountPool.getEligibleAccounts({
          ownerId: this.ownerId,
          provider: prov,
          billingMode: 'subscription',
        });
        if (subAccs.length > 0) return { employee: c, provider: prov, billingMode: 'subscription' };
      }
    }
    const first = candidates[0];
    return { employee: first, provider: inferProviderFromModelKey(first.model_key), billingMode: this.defaultBillingMode };
  }

  /**
   * Construye un sobre de pase de bola tipado (0 volcado de transcripts ajenos).
   */
  buildTypedHandoff({
    fromEmployee,
    fromModel,
    toEmployee,
    toModel,
    taskId = null,
    title = '',
    purpose = 'implement',
    worktreeBranch = null,
    diffSnapshotPath = null,
    baseSha = null,
    headSha = null,
    artifactRefs = [],
    acceptanceCriteria = [],
    openRisks = [],
  } = {}) {
    if (!CLOSED_PURPOSES.includes(purpose)) {
      throw new GatewayError(
        ERROR_CODES.DELEGATION_POLICY_BLOCKED,
        `Propósito '${purpose}' fuera de catálogo cerrado (${CLOSED_PURPOSES.join(', ')}).`,
        { status: 400 }
      );
    }
    // En `review`, el revisor NUNCA recibe el worktree del implementador (solo diff snapshot + contrato)
    const safeWorktree = purpose === 'review' ? null : (worktreeBranch || null);
    return {
      id: `hoff_${crypto.randomBytes(4).toString('hex')}`,
      from_employee: String(fromEmployee || 'confianza'),
      from_model: String(fromModel || 'default'),
      from_provider: inferProviderFromModelKey(fromModel),
      to_employee: String(toEmployee || 'subagente'),
      to_model: String(toModel || 'default'),
      to_provider: inferProviderFromModelKey(toModel),
      task_id: taskId || `tsk_${crypto.randomBytes(4).toString('hex')}`,
      title: String(title || `${purpose}-${Date.now().toString(36)}`).slice(0, 60),
      purpose,
      worktree_branch: safeWorktree,
      diff_snapshot_path: diffSnapshotPath || null,
      base_sha: baseSha || null,
      head_sha: headSha || null,
      artifact_refs: Array.isArray(artifactRefs) ? artifactRefs : [],
      acceptance_criteria: Array.isArray(acceptanceCriteria) ? acceptanceCriteria : [],
      open_risks: Array.isArray(openRisks) ? openRisks : [],
      ts: new Date().toISOString(),
    };
  }

  /**
   * D-09: Solicitud de alta persistente de empleado o reorganización permanente → SIEMPRE exige ASK.
   */
  requestPersistentAgentChange({ requestedBy, action = 'employee_create_persistent', summary = '', payload = {} } = {}) {
    if (!this.gateway) {
      return { ok: false, verdict: 'ASK', requires_approval: true, summary };
    }
    const approval = this.gateway.enqueueApproval({
      employee: requestedBy || 'Empleado de Confianza',
      action,
      summary: summary || `Alta/cambio persistente en organigrama (${action})`,
      risk: 'medium',
      policyName: 'd09_persistent_agent_governance',
      phase: 'agent_management',
    });
    return { ok: true, verdict: 'ASK', requires_approval: true, approval, payload };
  }

  /**
   * Despacha un tramo a un subagente/empleado bajo Subscription-First (`D-10`), depth cap (`D-09`),
   * trabajo en vivo sin logs y pase de bola registrado.
   */
  async dispatchHandoff({
    handoff,
    prompt,
    cwd = process.cwd(),
    depth = 1,
    delegationAllowed = true,
    billingMode = this.defaultBillingMode,
    allowApiOverflow = false,
    providerOverride = null,
    ownerIdOverride = null,
    effort = undefined,
    extraOptions = {},
    runOverride = null,
    signal = undefined,
  } = {}) {
    if (!delegationAllowed) {
      throw new GatewayError(
        ERROR_CODES.DELEGATION_POLICY_BLOCKED,
        'Delegación bloqueada: la empresa no tiene Empleado de Confianza asignado (fallback sin delegación).',
        { status: 403 }
      );
    }
    if (depth > this.maxDepth) {
      throw new GatewayError(
        ERROR_CODES.DELEGATION_POLICY_BLOCKED,
        `Profundidad máxima de delegación excedida (${depth} > ${this.maxDepth}).`,
        { status: 400 }
      );
    }

    const provider = providerOverride || handoff.to_provider || inferProviderFromModelKey(handoff.to_model);
    const effectiveOwnerId = ownerIdOverride || this.ownerId;
    const modelTag = shortModelTag(handoff.to_model, provider);
    const subId = `sub_${handoff.task_id}`;

    if (this.gateway && typeof this.gateway.recordHandoff === 'function') {
      this.gateway.recordHandoff(handoff);
    }
    if (this.gateway && typeof this.gateway.updateSubagentStatus === 'function') {
      this.gateway.updateSubagentStatus({
        id: subId,
        name: handoff.to_employee,
        status: 'working',
        step: `${handoff.purpose}: ${handoff.title}`,
        taskId: handoff.task_id,
        purpose: handoff.purpose,
        modelTag,
        provider,
        worktree: handoff.worktree_branch,
      });
    }
    if (this.bridgeClient?.sendTerminalEvent) {
      this.bridgeClient.sendTerminalEvent('handoff.passed', handoff);
    }

    try {
      let result;
      if (typeof runOverride === 'function') {
        result = this.accountPool
          ? await this.accountPool.executeWithFailover({
            ownerId: effectiveOwnerId,
            provider,
            taskId: handoff.task_id,
            billingMode,
            allowApiOverflow,
            runFn: (account) => runOverride({ account, handoff, prompt, cwd, signal }),
          })
          : await runOverride({ account: null, handoff, prompt, cwd, signal });
      } else if (this.gateway && typeof this.gateway.executeThroughPool === 'function') {
        const execModel = (isMuseModelKey(handoff.to_model) && provider !== 'muse')
          ? undefined
          : (handoff.to_model || undefined);
        result = await this.gateway.executeThroughPool({
          taskId: handoff.task_id,
          ownerId: effectiveOwnerId,
          provider,
          model: execModel,
          effort,
          prompt,
          cwd,
          extraOptions: {
            delegationDepth: depth,
            ...extraOptions,
          },
          signal,
        });
      } else {
        throw new GatewayError(ERROR_CODES.ADAPTER_NOT_FOUND, `Sin ejecutor/adaptador para proveedor '${provider}'.`, { status: 503 });
      }

      if (this.gateway && typeof this.gateway.updateSubagentStatus === 'function') {
        this.gateway.updateSubagentStatus({
          id: subId,
          name: handoff.to_employee,
          status: 'done',
          step: `Completado (${handoff.purpose})`,
          taskId: handoff.task_id,
          purpose: handoff.purpose,
          modelTag,
          provider,
          worktree: handoff.worktree_branch,
        });
      }
      return { ok: true, handoff, line: formatHandoffLine(handoff), result };
    } catch (err) {
      if (this.gateway && typeof this.gateway.updateSubagentStatus === 'function') {
        this.gateway.updateSubagentStatus({
          id: subId,
          name: handoff.to_employee,
          status: err?.code === ERROR_CODES.API_OVERFLOW_APPROVAL_REQUIRED ? 'waiting_approval' : 'failed',
          step: String(err?.message || 'Error').slice(0, 80),
          taskId: handoff.task_id,
          purpose: handoff.purpose,
          modelTag,
          provider,
          worktree: handoff.worktree_branch,
        });
      }
      throw err;
    }
  }

  /**
   * Espeja una aprobación solicitada por un subagente en el chat raíz, pero garantizando que
   * la resolución se postee al `target_task_id` del HIJO (lección Omnigent `_repl.py:1223`).
   */
  forwardSubagentApproval({ subagentId, subagentTitle, childTaskId, employee, action, summary, diffPreview = null, policyName = null, scopeRoot = null } = {}) {
    if (!this.gateway) return null;
    const apr = this.gateway.enqueueApproval({
      taskId: childTaskId,
      targetTaskId: childTaskId,
      subagentTitle: subagentTitle || subagentId,
      employee,
      action,
      summary,
      diffPreview,
      policyName,
      phase: 'subagent_tool_call',
      scopeRoot,
    });
    if (subagentId) {
      this.gateway.updateSubagentStatus({
        id: subagentId,
        name: employee,
        status: 'waiting_approval',
        step: `esperando aprobación: ${summary.slice(0, 48)}`,
        taskId: childTaskId,
        waitingApprovalId: apr.id,
      });
    }
    return apr;
  }
}
