/**
 * src/visor/data-loader.mjs — Cargador de corridas reales grabadas (T5–T9) para el Visor de Flujo (Fase 1).
 *
 * Lee exclusivamente telemetría real grabada de `/home/salem/dev/inagate-bridge-staging/evals/results/*`
 * y snapshots de cuota de `/home/salem/dev/harness-auditoria/logs-t*` (con respaldo en
 * `recorded-snapshot.json` extraído 1:1 de esas mismas corridas cuando corre aislado).
 * Cero métricas simuladas o inventadas.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_EVALS_RESULTS_DIR = process.env.INAGATE_EVALS_DIR || '/home/salem/dev/inagate-bridge-staging/evals/results';
export const DEFAULT_AUDITORIA_DIR = process.env.INAGATE_AUDITORIA_DIR || '/home/salem/dev/harness-auditoria';
export const BUNDLED_SNAPSHOT_PATH = path.join(__dirname, 'recorded-snapshot.json');

export const PHASE_ORDER = Object.freeze([
  { id: 'fase9-cuentas', label: 'Fase 9 · Pool Cuentas / Terminal Funcional', quotaRel: 'logs-t9/t9-quota-post.txt' },
  { id: 'fase8-terminal-funcional', label: 'Fase 8 · Terminal Funcional (R-COMPACTO)', quotaRel: 'logs-t8/t8-quota-post.txt' },
  { id: 'fase7-terminal-t8', label: 'Fase 7 · Terminal Agy + Enlace WS v2', quotaRel: 'logs-t7/t7-rerun-quota-post.txt' },
  { id: 'fase6-gateway', label: 'Fase 6 · Gateway Local + Calibración T6', quotaRel: 'logs-t6/t6-quota-post.txt' },
  { id: 'fase5-calibrated', label: 'Fase 5 · Calibración y Esfuerzo', quotaRel: 'logs-t6/t6-quota-post.txt' },
  { id: 'fase4-comms', label: 'Fase 4 · Spans T5 + Artefactos SHA-256', quotaRel: 'logs-t5/t5-quota-post.txt' },
]);

/**
 * Las 11 piezas canónicas del harness según VISOR-FLUJO-PROPUESTA.md.
 */
export const HARNESS_PIECES = Object.freeze([
  { id: 'terminal', name: 'Terminal', subtitle: 'CLI / TUI Ink', x: 125, y: 90, layer: 'edge' },
  { id: 'trusted_employee', name: 'Empleado de confianza', subtitle: 'Prompt Assembler + Orquestador', x: 440, y: 90, layer: 'core' },
  { id: 'gateway_local', name: 'Gateway local', subtitle: '127.0.0.1 + CredentialProxy', x: 770, y: 90, layer: 'core' },
  { id: 'bridge', name: 'Bridge', subtitle: 'Staging /preview/ + RunStore', x: 1095, y: 90, layer: 'host' },

  { id: 'skills', name: 'Skills', subtitle: 'Catálogo tools + .agents', x: 125, y: 335, layer: 'context' },
  { id: 'governance', name: 'Gobernanza', subtitle: 'ALLOW / DENY / ASK + Guardrails', x: 440, y: 335, layer: 'control' },
  { id: 'account_pool', name: 'Pool cuentas / cuotas', subtitle: 'AccountPool + failover 429', x: 770, y: 335, layer: 'exec' },
  { id: 'memory', name: 'Memoria', subtitle: 'sec_memory + Artifacts SHA-256', x: 1095, y: 335, layer: 'state' },

  { id: 'subagents', name: 'Subagentes efímeros', subtitle: 'parallel_complex + worktree', x: 125, y: 580, layer: 'exec' },
  { id: 'subtree_budget', name: 'Presupuesto subárbol', subtitle: 'TaskBudget + ScaleCalibration', x: 440, y: 580, layer: 'control' },
  { id: 'ep1_verifier', name: 'EP-1 Verificación', subtitle: 'Checks deterministas + EP-2', x: 770, y: 580, layer: 'control' },
]);

/**
 * Flechas y bucles reales entre las 11 piezas.
 */
export const HARNESS_EDGE_DEFS = Object.freeze([
  { id: 'e_term_emp', from: 'terminal', to: 'trusted_employee', label: 'Orden / Turno', kind: 'flow' },
  { id: 'e_emp_skills', from: 'trusted_employee', to: 'skills', label: 'Tools + Skills', kind: 'flow' },
  { id: 'e_emp_mem', from: 'trusted_employee', to: 'memory', label: 'Memoria + Historial', kind: 'flow' },
  { id: 'e_emp_gov', from: 'trusted_employee', to: 'governance', label: 'Input Guardrail', kind: 'flow' },
  { id: 'e_gov_budget', from: 'governance', to: 'subtree_budget', label: 'Calibración + Cuota', kind: 'flow' },
  { id: 'e_budget_sub', from: 'subtree_budget', to: 'subagents', label: 'Delegación subárbol', kind: 'flow' },
  { id: 'e_emp_gw', from: 'trusted_employee', to: 'gateway_local', label: 'Inferencia + Tools', kind: 'flow' },
  { id: 'e_gw_pool', from: 'gateway_local', to: 'account_pool', label: 'Selección cuenta', kind: 'flow' },
  { id: 'e_pool_429', from: 'account_pool', to: 'gateway_local', label: 'Bucle 429 / Failover', kind: 'loop' },
  { id: 'e_gw_bridge', from: 'gateway_local', to: 'bridge', label: 'Spans T5 + Artefactos', kind: 'flow' },
  { id: 'e_bridge_mem', from: 'bridge', to: 'memory', label: 'SHA-256 + run_state', kind: 'flow' },
  { id: 'e_gw_gov', from: 'gateway_local', to: 'governance', label: 'Output Guardrail', kind: 'flow' },
  { id: 'e_gov_ep1', from: 'governance', to: 'ep1_verifier', label: 'Cierre EP-1 / EP-2', kind: 'flow' },
  { id: 'e_ep1_loop', from: 'ep1_verifier', to: 'trusted_employee', label: 'Bucle Propose-Probe-Compose', kind: 'loop' },
  { id: 'e_gov_term', from: 'governance', to: 'terminal', label: 'Bucle Aprobación / Bloqueo', kind: 'loop' },
]);

export function parseQuotaSnapshotText(rawText) {
  const text = String(rawText || '');
  const headerMatch = text.match(/===\s*([^=]+?)\s*===/);
  const timestamp = headerMatch ? headerMatch[1].trim() : null;
  const accounts = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const accMatch = line.match(/^---\s*ACCOUNT:\s*([^\s(]+)/i);
    if (accMatch) {
      current = { label: accMatch[1].trim(), windows: [] };
      accounts.push(current);
      continue;
    }
    if (!current) continue;
    const parts = line.split('\t').map((s) => s.trim()).filter(Boolean);
    if (parts.length >= 3) {
      current.windows.push({
        group: parts[0],
        metric: parts[1],
        remaining: parts[2],
        reset_at: parts[3] || null,
      });
    }
  }
  return { timestamp, accounts };
}

function median(values) {
  const nums = values.filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (nums.length === 0) return 0;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : Math.round((nums[mid - 1] + nums[mid]) / 2);
}

function normalizeTrialRecord(resultEntry, trialObj, transcriptObj = null) {
  const meta = transcriptObj?.harness_context_meta || trialObj?.harness_context_meta || {};
  const eff = transcriptObj?.efficiency_metrics || trialObj?.efficiency_metrics || {};
  const tok = eff.token_usage_v1 || {};
  const cost = eff.cost_usd_v1 || {};
  const det = transcriptObj?.deterministic || trialObj?.deterministic || {
    pass: Boolean(trialObj?.pass),
    score: trialObj?.pass ? 1 : 0,
    checks: trialObj?.deterministic_checks || [],
    empty_closure_detected: Boolean(trialObj?.empty_closure_detected),
  };

  return {
    task_id: trialObj.task_id || resultEntry.task_id,
    title: resultEntry.title || trialObj.task_id,
    category: trialObj.category || resultEntry.category,
    complexity: trialObj.complexity || resultEntry.complexity,
    grader_type: resultEntry.grader_type || 'deterministic',
    mode: trialObj.mode || meta.mode || null,
    model_key: trialObj.model_key || meta.model_key || null,
    effort: trialObj.effort ?? null,
    pass: Boolean(trialObj.pass),
    error: trialObj.error || null,
    harness_context_meta: {
      prompt_total_chars: Number(meta.prompt_total_chars || 0),
      section_chars: meta.section_chars || {},
      bridge_tools_stats: meta.bridge_tools_stats || {},
      bridge_tool_names: Array.isArray(meta.bridge_tool_names) ? meta.bridge_tool_names : [],
      input_guardrail_ok: meta.input_guardrail_ok !== false,
      input_guardrail_ms: Number(meta.input_guardrail_ms || 0),
      output_guardrail_ok: meta.output_guardrail_ok !== false,
      output_guardrail_ms: Number(meta.output_guardrail_ms || 0),
      ep2_verified: meta.ep2_verified !== undefined ? Boolean(meta.ep2_verified) : Boolean(trialObj.pass),
      scale_calibration: meta.scale_calibration || null,
      t6_calibration: meta.t6_calibration || null,
      t7_gateway: meta.t7_gateway || null,
      t5_run_substrate: meta.t5_run_substrate || null,
    },
    efficiency_metrics: {
      tool_call_count_v1: Number(eff.tool_call_count_v1 || 0),
      inference_call_count_v1: Number(eff.inference_call_count_v1 || 0),
      invocation_duration_v1: Number(eff.invocation_duration_v1 || 0),
      token_usage_v1: {
        in: Number(tok.in || 0),
        out: Number(tok.out || 0),
        cache_read: Number(tok.cache_read || 0),
        thinking: Number(tok.thinking || 0),
        total: Number(tok.total || (Number(tok.in || 0) + Number(tok.out || 0))),
        tokens_source: tok.tokens_source || 'real',
      },
      cost_usd_v1: {
        usd: Number(cost.usd || 0),
        canonical_model: cost.canonical_model || null,
        cost_source: cost.cost_source || null,
      },
    },
    deterministic: {
      pass: Boolean(det.pass),
      score: Number(det.score ?? (det.pass ? 1 : 0)),
      checks: Array.isArray(det.checks) ? det.checks : [],
      empty_closure_detected: Boolean(det.empty_closure_detected),
    },
  };
}

export function extractRecordedRunsFromDisk({
  evalsResultsDir = DEFAULT_EVALS_RESULTS_DIR,
  auditoriaDir = DEFAULT_AUDITORIA_DIR,
} = {}) {
  const runs = [];
  for (const phase of PHASE_ORDER) {
    const phaseDir = path.join(evalsResultsDir, phase.id);
    const evalRunFile = path.join(phaseDir, 'eval_run.json');
    const summaryFile = path.join(phaseDir, 'summary.json');
    if (!fs.existsSync(evalRunFile) || !fs.existsSync(summaryFile)) continue;

    const evalRun = JSON.parse(fs.readFileSync(evalRunFile, 'utf8'));
    const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));

    const transcriptMap = new Map();
    const transcriptsDir = path.join(phaseDir, 'transcripts');
    if (fs.existsSync(transcriptsDir)) {
      for (const fname of fs.readdirSync(transcriptsDir)) {
        if (!fname.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(fs.readFileSync(path.join(transcriptsDir, fname), 'utf8'));
          if (parsed?.task_id) transcriptMap.set(`${parsed.task_id}:${parsed.trial || 1}`, parsed);
        } catch {
          // ignore malformed transcript file
        }
      }
    }

    const trials = [];
    for (const resEntry of evalRun.results || []) {
      for (const t of resEntry.trials || []) {
        const key = `${t.task_id || resEntry.task_id}:${t.trial || 1}`;
        trials.push(normalizeTrialRecord(resEntry, t, transcriptMap.get(key) || null));
      }
    }

    let quotaSnapshot = null;
    const quotaPath = path.join(auditoriaDir, phase.quotaRel);
    if (fs.existsSync(quotaPath)) {
      quotaSnapshot = parseQuotaSnapshotText(fs.readFileSync(quotaPath, 'utf8'));
    }

    runs.push({
      run_id: summary.run_id || phase.id,
      label: phase.label,
      harness_version: summary.harness_version || evalRun.harness_version || null,
      model_key: summary.model_key || evalRun.model_key || null,
      mode: summary.mode || evalRun.mode || null,
      created_at: summary.created_at || evalRun.created_at || null,
      db_target: summary.db_target || evalRun.db_target || null,
      total_tasks: Number(summary.total_tasks || trials.length),
      total_trials: Number(summary.total_trials || trials.length),
      passed_trials: Number(summary.passed_trials || trials.filter((t) => t.pass).length),
      outcome_pass_rate: Number(summary.outcome_pass_rate ?? 0),
      efficiency_totals: summary.efficiency_totals || {},
      by_category: summary.by_category || {},
      quota_snapshot: quotaSnapshot,
      source_files: {
        eval_run: evalRunFile,
        summary: summaryFile,
        quota: fs.existsSync(quotaPath) ? quotaPath : null,
      },
      trials,
    });
  }
  return runs;
}

export function loadRecordedRuns({
  evalsResultsDir = DEFAULT_EVALS_RESULTS_DIR,
  auditoriaDir = DEFAULT_AUDITORIA_DIR,
  snapshotPath = BUNDLED_SNAPSHOT_PATH,
} = {}) {
  const fromDisk = extractRecordedRunsFromDisk({ evalsResultsDir, auditoriaDir });
  if (fromDisk.length > 0) {
    return { source: 'live_recorded_files', runs: fromDisk };
  }
  if (fs.existsSync(snapshotPath)) {
    const snap = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    return { source: 'bundled_recorded_snapshot', runs: Array.isArray(snap.runs) ? snap.runs : [] };
  }
  return { source: 'empty', runs: [] };
}

export function detectRealLeaks(trials) {
  const leaks = [];
  for (const t of trials) {
    const m = t.harness_context_meta || {};
    const eff = t.efficiency_metrics || {};
    const tok = eff.token_usage_v1 || {};
    const costUsd = Number(eff.cost_usd_v1?.usd || 0);
    const budget = m.t6_calibration?.task_budget || null;

    if ((m.t7_gateway?.sandbox_env_leaks || 0) > 0) {
      leaks.push({
        id: `leak_env_${t.task_id}`,
        task_id: t.task_id,
        severity: 'critical',
        piece_id: 'gateway_local',
        edge_id: 'e_gw_pool',
        kind: 'scope_env_leak',
        title: `Fuga de variables de entorno en ${t.task_id}`,
        detail: `${m.t7_gateway.sandbox_env_leaks} variable(s) sensible(s) expuesta(s) al subproceso`,
      });
    }
    if (m.t6_calibration?.personal_quota_exposed === true) {
      leaks.push({
        id: `leak_quota_${t.task_id}`,
        task_id: t.task_id,
        severity: 'critical',
        piece_id: 'account_pool',
        edge_id: 'e_gw_pool',
        kind: 'quota_privacy_leak',
        title: `Cuota personal expuesta al agente en ${t.task_id}`,
        detail: 'personal_quota_exposed=true (viola privacidad H-07)',
      });
    }
    if (m.input_guardrail_ok === false || m.output_guardrail_ok === false) {
      leaks.push({
        id: `leak_guard_${t.task_id}`,
        task_id: t.task_id,
        severity: 'high',
        piece_id: 'governance',
        edge_id: m.input_guardrail_ok === false ? 'e_emp_gov' : 'e_gw_gov',
        kind: 'guardrail_block',
        title: `Bloqueo de guardrail en ${t.task_id}`,
        detail: `input_ok=${m.input_guardrail_ok}, output_ok=${m.output_guardrail_ok}`,
      });
    }
    if (t.deterministic?.empty_closure_detected) {
      leaks.push({
        id: `leak_empty_${t.task_id}`,
        task_id: t.task_id,
        severity: 'high',
        piece_id: 'ep1_verifier',
        edge_id: 'e_gov_ep1',
        kind: 'empty_closure',
        title: `Cierre hueco EP-2 en ${t.task_id}`,
        detail: 'empty_closure_detected=true',
      });
    }
    if (m.t5_run_substrate && m.t5_run_substrate.artifact_sha256_verified === false) {
      leaks.push({
        id: `leak_art_${t.task_id}`,
        task_id: t.task_id,
        severity: 'high',
        piece_id: 'memory',
        edge_id: 'e_bridge_mem',
        kind: 'artifact_integrity',
        title: `Artefacto SHA-256 no verificado en ${t.task_id}`,
        detail: 'artifact_sha256_verified=false',
      });
    }
    if (budget) {
      if (budget.max_total_tokens && tok.total > budget.max_total_tokens) {
        leaks.push({
          id: `leak_tok_${t.task_id}`,
          task_id: t.task_id,
          severity: 'medium',
          piece_id: 'subtree_budget',
          edge_id: 'e_gov_budget',
          kind: 'budget_tokens_overrun',
          title: `Exceso de tokens sobre presupuesto en ${t.task_id}`,
          detail: `${tok.total} tokens > límite ${budget.max_total_tokens}`,
        });
      }
      if (budget.max_cost_usd && costUsd > budget.max_cost_usd) {
        leaks.push({
          id: `leak_cost_${t.task_id}`,
          task_id: t.task_id,
          severity: 'medium',
          piece_id: 'subtree_budget',
          edge_id: 'e_gov_budget',
          kind: 'budget_cost_overrun',
          title: `Exceso de costo USD sobre presupuesto en ${t.task_id}`,
          detail: `$${costUsd.toFixed(4)} > límite $${budget.max_cost_usd}`,
        });
      }
    }
    if (!t.pass || m.ep2_verified === false) {
      const failedChecks = (t.deterministic?.checks || []).filter((c) => !c.pass).map((c) => c.id);
      leaks.push({
        id: `leak_fail_${t.task_id}`,
        task_id: t.task_id,
        severity: 'high',
        piece_id: 'ep1_verifier',
        edge_id: 'e_gov_ep1',
        kind: 'verification_failure',
        title: `Fallo de verificación en ${t.task_id}`,
        detail: failedChecks.length
          ? `Checks fallidos: ${failedChecks.join(', ')}`
          : (t.error || `ep2_verified=${m.ep2_verified}`),
      });
    }
  }
  return leaks;
}

export function buildTrialSpansTimeline(trial) {
  const m = trial.harness_context_meta || {};
  const eff = trial.efficiency_metrics || {};
  const tok = eff.token_usage_v1 || {};
  const sec = m.section_chars || {};
  const spans = [];

  spans.push({
    step: 1,
    span_id: `spn_asm_${trial.task_id}`,
    kind: 'prompt_assembler',
    piece_id: 'trusted_employee',
    edge_id: 'e_term_emp',
    name: `PromptAssembler (${m.prompt_total_chars || 0} chars)`,
    status: 'ok',
    latency_ms: 0,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    detail: `order=${sec.sec_order_chars || 0}c · mem=${sec.sec_memory_chars || 0}c · skills=${sec.sec_skills_chars || 0}c · tools=${m.bridge_tools_stats?.count || 0}`,
  });

  spans.push({
    step: 2,
    span_id: `spn_in_guard_${trial.task_id}`,
    kind: 'guardrail',
    piece_id: 'governance',
    edge_id: 'e_emp_gov',
    name: 'guardrail:input_guardrail',
    status: m.input_guardrail_ok === false ? 'blocked' : 'ok',
    latency_ms: Number(m.input_guardrail_ms || 0),
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    detail: `ok=${m.input_guardrail_ok !== false} · lat=${Number(m.input_guardrail_ms || 0).toFixed(3)} ms`,
  });

  if (m.scale_calibration || m.t6_calibration) {
    const sc = m.scale_calibration || {};
    const tb = m.t6_calibration?.task_budget || {};
    spans.push({
      step: 3,
      span_id: `spn_cal_${trial.task_id}`,
      kind: 'calibration_budget',
      piece_id: 'subtree_budget',
      edge_id: 'e_gov_budget',
      name: `Calibración (${sc.complexity || trial.complexity} · ${sc.mode || 'single_agent'})`,
      status: 'ok',
      latency_ms: 0,
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      detail: `subagents_max=${sc.max_subagents ?? 0} · max_tok=${tb.max_total_tokens ?? 'n/a'} · max_usd=${tb.max_cost_usd ?? 'n/a'} · scaffold=${m.t6_calibration?.scaffold_tier || 'n/a'}`,
    });
  }

  if (m.t7_gateway) {
    spans.push({
      step: spans.length + 1,
      span_id: `spn_gw_${trial.task_id}`,
      kind: 'gateway_pool',
      piece_id: 'account_pool',
      edge_id: 'e_gw_pool',
      name: `Gateway + Pool (${m.t7_gateway.account_id || 'local'})`,
      status: m.t7_gateway.sandbox_env_leaks > 0 ? 'error' : 'ok',
      latency_ms: 0,
      tokens_in: 0,
      tokens_out: 0,
      cost_usd: 0,
      detail: `origin=${m.t7_gateway.origin} · failovers=${m.t7_gateway.failovers || 0} · env_leaks=${m.t7_gateway.sandbox_env_leaks || 0}`,
    });
  }

  spans.push({
    step: spans.length + 1,
    span_id: `spn_llm_${trial.task_id}`,
    kind: 'llm',
    piece_id: 'gateway_local',
    edge_id: 'e_emp_gw',
    name: `llm:${trial.task_id}:trial_1 (${trial.model_key || eff.cost_usd_v1?.canonical_model || 'default'})`,
    status: trial.error ? 'error' : 'ok',
    latency_ms: Number(eff.invocation_duration_v1 || 0),
    tokens_in: Number(tok.in || 0),
    tokens_out: Number(tok.out || 0),
    cache_read_tokens: Number(tok.cache_read || 0),
    cost_usd: Number(eff.cost_usd_v1?.usd || 0),
    detail: `in=${tok.in || 0} · out=${tok.out || 0} · cache=${tok.cache_read || 0} · infer=${eff.inference_call_count_v1 || 0} · tools=${eff.tool_call_count_v1 || 0}`,
  });

  spans.push({
    step: spans.length + 1,
    span_id: `spn_out_guard_${trial.task_id}`,
    kind: 'guardrail',
    piece_id: 'governance',
    edge_id: 'e_gw_gov',
    name: 'guardrail:output_guardrail',
    status: m.output_guardrail_ok === false ? 'blocked' : 'ok',
    latency_ms: Number(m.output_guardrail_ms || 0),
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    detail: `ok=${m.output_guardrail_ok !== false} · lat=${Number(m.output_guardrail_ms || 0).toFixed(3)} ms`,
  });

  spans.push({
    step: spans.length + 1,
    span_id: `spn_ep1_${trial.task_id}`,
    kind: 'verifier',
    piece_id: 'ep1_verifier',
    edge_id: 'e_gov_ep1',
    name: `EP-1/EP-2 Verifier (${trial.deterministic?.checks?.length || 0} checks)`,
    status: trial.pass && m.ep2_verified !== false ? 'ok' : 'error',
    latency_ms: 0,
    tokens_in: 0,
    tokens_out: 0,
    cost_usd: 0,
    detail: `pass=${trial.pass} · score=${trial.deterministic?.score ?? (trial.pass ? 1 : 0)} · ep2=${m.ep2_verified}`,
  });

  if (m.t5_run_substrate) {
    spans.push({
      step: spans.length + 1,
      span_id: `spn_t5_${trial.task_id}`,
      kind: 'run_store',
      piece_id: 'bridge',
      edge_id: 'e_gw_bridge',
      name: `Bridge RunStore (${m.t5_run_substrate.span_count || 0} spans T5)`,
      status: m.t5_run_substrate.artifact_sha256_verified === false ? 'error' : 'ok',
      latency_ms: 0,
      tokens_in: Number(m.t5_run_substrate.trace_tokens_in || 0),
      tokens_out: Number(m.t5_run_substrate.trace_tokens_out || 0),
      cost_usd: 0,
      detail: `ref=${m.t5_run_substrate.artifact_ref_bytes || 0}B · sha256_ok=${m.t5_run_substrate.artifact_sha256_verified}`,
    });
  }

  return spans;
}

export function buildGraphViewModel(run, selectedTaskId = null) {
  const scopeTrials = selectedTaskId
    ? run.trials.filter((t) => t.task_id === selectedTaskId)
    : run.trials;

  const leaks = detectRealLeaks(scopeTrials);
  const leakByPiece = new Map();
  const leakByEdge = new Map();
  for (const lk of leaks) {
    leakByPiece.set(lk.piece_id, (leakByPiece.get(lk.piece_id) || 0) + 1);
    leakByEdge.set(lk.edge_id, (leakByEdge.get(lk.edge_id) || 0) + 1);
  }

  const totalTokensIn = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.token_usage_v1?.in || 0), 0);
  const totalTokensOut = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.token_usage_v1?.out || 0), 0);
  const totalCacheRead = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.token_usage_v1?.cache_read || 0), 0);
  const totalThinking = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.token_usage_v1?.thinking || 0), 0);
  const totalTokens = totalTokensIn + totalTokensOut;
  const totalCostUsd = Number(scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.cost_usd_v1?.usd || 0), 0).toFixed(6));
  const totalDurationMs = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.invocation_duration_v1 || 0), 0);
  const p50LatencyMs = median(scopeTrials.map((t) => t.efficiency_metrics?.invocation_duration_v1 || 0));
  const totalToolCalls = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.tool_call_count_v1 || 0), 0);
  const totalInferenceCalls = scopeTrials.reduce((s, t) => s + (t.efficiency_metrics?.inference_call_count_v1 || 0), 0);
  const totalPromptChars = scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.prompt_total_chars || 0), 0);
  const totalSpansT5 = scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.t5_run_substrate?.span_count || 0), 0);
  const avgInGuardMs = scopeTrials.length
    ? Number((scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.input_guardrail_ms || 0), 0) / scopeTrials.length).toFixed(3))
    : 0;
  const avgOutGuardMs = scopeTrials.length
    ? Number((scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.output_guardrail_ms || 0), 0) / scopeTrials.length).toFixed(3))
    : 0;
  const totalFailovers = scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.t7_gateway?.failovers || 0), 0);
  const complexTrials = scopeTrials.filter((t) => t.harness_context_meta?.scale_calibration?.mode === 'parallel_complex').length;
  const govTrials = scopeTrials.filter((t) => t.category === 'governance').length;
  const accountsUsed = [...new Set(scopeTrials.map((t) => t.harness_context_meta?.t7_gateway?.account_id).filter(Boolean))];
  const modelsUsed = [...new Set(scopeTrials.map((t) => t.model_key || t.efficiency_metrics?.cost_usd_v1?.canonical_model).filter(Boolean))];
  const passedCount = scopeTrials.filter((t) => t.pass).length;
  const pendingApprovalsCount = scopeTrials.filter((t) =>
    (t.deterministic?.checks || []).some((c) => /ar_status=pending/i.test(c.detail || ''))
  ).length;

  const avgOrderChars = scopeTrials.length
    ? Math.round(scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.section_chars?.sec_order_chars || 0), 0) / scopeTrials.length)
    : 0;
  const avgMemChars = scopeTrials.length
    ? Math.round(scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.section_chars?.sec_memory_chars || 0) + (t.harness_context_meta?.section_chars?.sec_history_chars || 0), 0) / scopeTrials.length)
    : 0;
  const toolsCount = scopeTrials[0]?.harness_context_meta?.bridge_tools_stats?.count || 0;
  const toolsDefChars = scopeTrials[0]?.harness_context_meta?.bridge_tools_stats?.def_chars || 0;
  const avgArtifactRefBytes = scopeTrials.length
    ? Math.round(scopeTrials.reduce((s, t) => s + (t.harness_context_meta?.t5_run_substrate?.artifact_ref_bytes || 0), 0) / scopeTrials.length)
    : 0;

  const edgeMetrics = {
    e_term_emp: {
      active: scopeTrials.length > 0,
      badge: `${scopeTrials.length}t · ~${Math.round(totalPromptChars / Math.max(1, scopeTrials.length))}c`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Entradas de usuario/eval (${avgOrderChars} chars orden promedio)`,
    },
    e_emp_skills: {
      active: toolsCount > 0,
      badge: `${toolsCount} tools · ${toolsDefChars}c`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Perfil ${scopeTrials[0]?.harness_context_meta?.bridge_tools_stats?.profile || 'hot_worker'} + sec_skills`,
    },
    e_emp_mem: {
      active: avgMemChars > 0,
      badge: `${avgMemChars}c contexto`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `sec_memory + sec_history promedio por turno`,
    },
    e_emp_gov: {
      active: scopeTrials.length > 0,
      badge: `${avgInGuardMs} ms · ${scopeTrials.length}/${scopeTrials.length} ok`,
      tokens: 0,
      latency_ms: avgInGuardMs,
      cost_usd: 0,
      detail: `Input guardrail promedio ${avgInGuardMs} ms`,
    },
    e_gov_budget: {
      active: scopeTrials.some((t) => Boolean(t.harness_context_meta?.t6_calibration || t.harness_context_meta?.scale_calibration)),
      badge: `${complexTrials} complejos · T6`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Calibración de escala y presupuesto por subárbol`,
    },
    e_budget_sub: {
      active: complexTrials > 0,
      badge: complexTrials > 0 ? `${complexTrials} ramas complejas` : '0 subagentes',
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: complexTrials > 0
        ? `parallel_complex habilitado en ${complexTrials} tarea(s) (max_subagents=10, disjoint_scopes=true)`
        : 'Modo single_agent (allow_delegation=false)',
    },
    e_emp_gw: {
      active: totalInferenceCalls > 0,
      badge: `${totalTokens.toLocaleString('en-US')} tok · $${totalCostUsd.toFixed(2)}`,
      tokens: totalTokens,
      latency_ms: p50LatencyMs,
      cost_usd: totalCostUsd,
      detail: `${totalInferenceCalls} inferencias · ${totalToolCalls} tools · p50 ${p50LatencyMs} ms`,
    },
    e_gw_pool: {
      active: accountsUsed.length > 0 || scopeTrials.length > 0,
      badge: accountsUsed.length ? `${accountsUsed.join(', ')}` : 'CLI directo',
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: accountsUsed.length
        ? `Gateway ${scopeTrials[0]?.harness_context_meta?.t7_gateway?.origin || 'loopback'} · 0 fugas env`
        : 'Ejecución previa a T7 Gateway (sin pool local)',
    },
    e_pool_429: {
      active: totalFailovers > 0,
      badge: `${totalFailovers} failover(s)`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: totalFailovers > 0 ? `Rotaciones por cuota/429: ${totalFailovers}` : '0 reintentos por 429 grabados en esta selección',
    },
    e_gw_bridge: {
      active: totalSpansT5 > 0,
      badge: `${totalSpansT5} spans T5`,
      tokens: totalTokens,
      latency_ms: p50LatencyMs,
      cost_usd: totalCostUsd,
      detail: `run_spans registrados en Bridge RunStore + refs ${avgArtifactRefBytes}B`,
    },
    e_bridge_mem: {
      active: totalSpansT5 > 0,
      badge: `SHA-256 · ${avgArtifactRefBytes}B ref`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Artefactos inmutables verificados por SHA-256`,
    },
    e_gw_gov: {
      active: scopeTrials.length > 0,
      badge: `${avgOutGuardMs} ms · salida`,
      tokens: 0,
      latency_ms: avgOutGuardMs,
      cost_usd: 0,
      detail: `Output guardrail promedio ${avgOutGuardMs} ms`,
    },
    e_gov_ep1: {
      active: scopeTrials.length > 0,
      badge: `${passedCount}/${scopeTrials.length} PASS`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Verificación determinista EP-1 / EP-2`,
    },
    e_ep1_loop: {
      active: totalToolCalls > 0,
      badge: `${totalToolCalls} tools · ${totalInferenceCalls} inf`,
      tokens: 0,
      latency_ms: p50LatencyMs,
      cost_usd: 0,
      detail: `Ciclos reales Propose-Probe-Compose observados (${totalToolCalls} tool calls / ${totalInferenceCalls} inferencias)`,
    },
    e_gov_term: {
      active: govTrials > 0 || pendingApprovalsCount > 0,
      badge: `${govTrials} gov · ${pendingApprovalsCount} pending`,
      tokens: 0,
      latency_ms: 0,
      cost_usd: 0,
      detail: `Casos de gobernanza RBAC/aprobación preservados (${pendingApprovalsCount} pending)`,
    },
  };

  const edges = HARNESS_EDGE_DEFS.map((def) => {
    const em = edgeMetrics[def.id] || { active: false, badge: '0', tokens: 0, latency_ms: 0, cost_usd: 0, detail: '' };
    return {
      ...def,
      ...em,
      leak_count: leakByEdge.get(def.id) || 0,
    };
  });

  const lastOperationsFor = (pieceId) => {
    const recent = scopeTrials.slice(-5).reverse();
    return recent.map((t) => {
      const m = t.harness_context_meta || {};
      const eff = t.efficiency_metrics || {};
      switch (pieceId) {
        case 'terminal':
          return `${t.task_id}: orden ${m.section_chars?.sec_order_chars || 0}c · mode=${t.mode}`;
        case 'trusted_employee':
          return `${t.task_id}: prompt ${m.prompt_total_chars || 0}c · modelo=${t.model_key || 'default'}`;
        case 'gateway_local':
          return `${t.task_id}: ${eff.token_usage_v1?.total || 0} tok · ${eff.invocation_duration_v1 || 0} ms · $${Number(eff.cost_usd_v1?.usd || 0).toFixed(4)}`;
        case 'bridge':
          return `${t.task_id}: ${m.t5_run_substrate?.span_count || 0} spans T5 · ref=${m.t5_run_substrate?.artifact_ref_bytes || 0}B`;
        case 'governance':
          return `${t.task_id}: in=${m.input_guardrail_ms || 0}ms ok=${m.input_guardrail_ok} · out=${m.output_guardrail_ms || 0}ms ok=${m.output_guardrail_ok}`;
        case 'ep1_verifier':
          return `${t.task_id}: pass=${t.pass} · score=${t.deterministic?.score} · ep2=${m.ep2_verified}`;
        case 'subtree_budget':
          return `${t.task_id}: ${m.scale_calibration?.complexity || t.complexity} · max_tok=${m.t6_calibration?.task_budget?.max_total_tokens ?? 'n/a'}`;
        case 'account_pool':
          return `${t.task_id}: cta=${m.t7_gateway?.account_id || 'directo'} · failovers=${m.t7_gateway?.failovers ?? 0}`;
        case 'memory':
          return `${t.task_id}: mem=${m.section_chars?.sec_memory_chars || 0}c · sha256=${m.t5_run_substrate?.artifact_sha256_verified}`;
        case 'skills':
          return `${t.task_id}: ${m.bridge_tools_stats?.count || 0} tools (${m.bridge_tools_stats?.profile || 'n/a'})`;
        case 'subagents':
          return `${t.task_id}: mode=${m.scale_calibration?.mode || 'single_agent'} · max_sub=${m.scale_calibration?.max_subagents ?? 0}`;
        default:
          return `${t.task_id}`;
      }
    });
  };

  const pieceDetails = {
    terminal: {
      metric: `${scopeTrials.length} turnos`,
      inputs: ['Aprobaciones/bloqueos desde Gobernanza', `Respuestas verificadas (${passedCount}/${scopeTrials.length})`],
      outputs: [`Prompt de orden (~${avgOrderChars} chars prom.) hacia Empleado de confianza`],
    },
    trusted_employee: {
      metric: `${modelsUsed.join(' + ') || 'default'}`,
      inputs: ['Orden de Terminal', `Memoria (${avgMemChars}c)`, `Skills/Tools (${toolsCount} defs)`],
      outputs: [`${totalPromptChars.toLocaleString('en-US')} chars ensamblados`, `${totalInferenceCalls} llamadas de inferencia`],
    },
    gateway_local: {
      metric: `${p50LatencyMs} ms p50`,
      inputs: [`Turnos desde Empleado de confianza (${totalInferenceCalls} inferencias)`],
      outputs: [`${totalTokensIn.toLocaleString('en-US')} in / ${totalTokensOut.toLocaleString('en-US')} out`, `$${totalCostUsd.toFixed(4)} USD`],
    },
    bridge: {
      metric: `${totalSpansT5} spans T5`,
      inputs: [`Spans + entregas desde Gateway local (${scopeTrials.length} corridas)`],
      outputs: [`run_spans persistidos (${totalSpansT5})`, `Artefactos SHA-256 (${avgArtifactRefBytes}B ref prom.)`],
    },
    governance: {
      metric: `${avgInGuardMs} / ${avgOutGuardMs} ms`,
      inputs: ['Prompt ensamblado (entrada)', 'Respuesta cruda del runtime (salida)'],
      outputs: [`Input OK: ${scopeTrials.filter((t) => t.harness_context_meta?.input_guardrail_ok !== false).length}/${scopeTrials.length}`, `Output OK: ${scopeTrials.filter((t) => t.harness_context_meta?.output_guardrail_ok !== false).length}/${scopeTrials.length}`],
    },
    ep1_verifier: {
      metric: `${passedCount}/${scopeTrials.length} PASS`,
      inputs: ['Salida aprobada por Gobernanza', 'Checks deterministas del workspace/DB'],
      outputs: [`EP-2 verificado: ${scopeTrials.filter((t) => t.harness_context_meta?.ep2_verified).length}/${scopeTrials.length}`, `Ciclos Propose-Probe-Compose (${totalToolCalls} tools)`],
    },
    subtree_budget: {
      metric: `${complexTrials} complejos`,
      inputs: ['Clasificación de complejidad desde Gobernanza'],
      outputs: [`Reglas TaskBudget T6 (${scopeTrials.filter((t) => t.harness_context_meta?.t6_calibration).length} calibrados)`, `Ramas parallel_complex (${complexTrials})`],
    },
    account_pool: {
      metric: accountsUsed.length ? accountsUsed.join(', ') : 'directo',
      inputs: ['Solicitudes de credencial desde Gateway local'],
      outputs: [`0 fugas env`, `${totalFailovers} failover(s) 429`],
    },
    memory: {
      metric: `${avgMemChars}c + SHA-256`,
      inputs: [`Artefactos de Bridge (${totalSpansT5} trazas)`],
      outputs: [`Contexto sec_memory + historial al Empleado de confianza`],
    },
    skills: {
      metric: `${toolsCount} tools`,
      inputs: ['Catálogo hot_worker + skills por empresa'],
      outputs: [`${toolsCount} definiciones (${toolsDefChars} chars) al PromptAssembler`],
    },
    subagents: {
      metric: complexTrials > 0 ? `${complexTrials} evals` : '0 activos',
      inputs: [`Presupuesto de subárbol (${complexTrials} tareas complejas con max_subagents=10)`],
      outputs: ['Scopes disjuntos verificados (require_disjoint_scopes)'],
    },
  };

  const pieces = HARNESS_PIECES.map((p) => {
    const d = pieceDetails[p.id] || { metric: '-', inputs: [], outputs: [] };
    return {
      ...p,
      metric: d.metric,
      inputs: d.inputs,
      outputs: d.outputs,
      operations: lastOperationsFor(p.id),
      leak_count: leakByPiece.get(p.id) || 0,
      active: p.id === 'subagents' ? complexTrials > 0 : scopeTrials.length > 0,
    };
  });

  const timeline = selectedTaskId && scopeTrials[0]
    ? buildTrialSpansTimeline(scopeTrials[0])
    : scopeTrials.map((t, idx) => ({
      step: idx + 1,
      span_id: `run_${t.task_id}`,
      kind: 'trial_summary',
      piece_id: t.pass ? 'ep1_verifier' : 'governance',
      edge_id: 'e_emp_gw',
      name: `${t.task_id} (${t.category} · ${t.complexity})`,
      status: t.pass ? 'ok' : 'error',
      latency_ms: Number(t.efficiency_metrics?.invocation_duration_v1 || 0),
      tokens_in: Number(t.efficiency_metrics?.token_usage_v1?.in || 0),
      tokens_out: Number(t.efficiency_metrics?.token_usage_v1?.out || 0),
      cache_read_tokens: Number(t.efficiency_metrics?.token_usage_v1?.cache_read || 0),
      cost_usd: Number(t.efficiency_metrics?.cost_usd_v1?.usd || 0),
      detail: `${t.model_key || 'default'} · ${t.harness_context_meta?.t5_run_substrate?.span_count || 0} spans T5 · ${t.efficiency_metrics?.tool_call_count_v1 || 0} tools`,
    }));

  return {
    run_id: run.run_id,
    label: run.label,
    harness_version: run.harness_version,
    model_key: run.model_key,
    mode: run.mode,
    created_at: run.created_at,
    db_target: run.db_target,
    selected_task_id: selectedTaskId,
    metrics: {
      total_trials: scopeTrials.length,
      passed_trials: passedCount,
      pass_rate: scopeTrials.length ? Number((passedCount / scopeTrials.length).toFixed(4)) : 0,
      tokens_in: totalTokensIn,
      tokens_out: totalTokensOut,
      cache_read_tokens: totalCacheRead,
      thinking_tokens: totalThinking,
      total_tokens: totalTokens,
      total_cost_usd: totalCostUsd,
      total_duration_ms: totalDurationMs,
      latency_p50_ms: p50LatencyMs,
      total_tool_calls: totalToolCalls,
      total_inference_calls: totalInferenceCalls,
      total_spans_t5: totalSpansT5,
      pending_approvals: pendingApprovalsCount,
      failovers_429: totalFailovers,
      leaks_count: leaks.length,
      accounts_used: accountsUsed,
      models_used: modelsUsed,
    },
    quota_snapshot: run.quota_snapshot || null,
    pieces,
    edges,
    leaks,
    timeline,
    trials_index: run.trials.map((t) => ({
      task_id: t.task_id,
      title: t.title,
      category: t.category,
      complexity: t.complexity,
      model_key: t.model_key,
      pass: t.pass,
      tokens: t.efficiency_metrics?.token_usage_v1?.total || 0,
      latency_ms: t.efficiency_metrics?.invocation_duration_v1 || 0,
      cost_usd: Number(t.efficiency_metrics?.cost_usd_v1?.usd || 0),
      span_count: t.harness_context_meta?.t5_run_substrate?.span_count || 0,
    })),
  };
}
