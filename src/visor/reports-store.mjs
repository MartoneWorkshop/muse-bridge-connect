/**
 * src/visor/reports-store.mjs — Almacén seguro de informes persistentes del Harness INAGATE.
 *
 * Lee en vivo `evals/results/*` (REPORT.md, summary.json, eval_run.json y transcripts/*.json),
 * protege informes base de referencia (`baseline-v0`, `fase*`), aplica sanitización R-02 y
 * permite borrado manual controlado sin purgas automáticas.
 */

import fs from 'node:fs';
import path from 'node:path';
import { redactMotherPromptMarkers } from '../adapters/base.mjs';
import { DEFAULT_EVALS_RESULTS_DIR } from './data-loader.mjs';

const SAFE_ID_RE = /^[a-zA-Z0-9._-]+$/;
const PROTECTED_FASE_RE = /^fase\d/i;

export function isValidRunId(runId) {
  if (typeof runId !== 'string') return false;
  if (!runId || runId === '.' || runId === '..' || runId.length > 160) return false;
  return SAFE_ID_RE.test(runId);
}

export function isProtectedReport(runId) {
  const s = String(runId || '').trim();
  return s === 'baseline-v0' || PROTECTED_FASE_RE.test(s);
}

function sanitizeR02(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactMotherPromptMarkers(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeR02(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeR02(v, depth + 1);
    }
    return out;
  }
  return value;
}

function isSafeChildInside(realDir, targetPath, { expectDir = false } = {}) {
  try {
    const lstat = fs.lstatSync(targetPath);
    if (lstat.isSymbolicLink()) return false;
    if (expectDir ? !lstat.isDirectory() : !lstat.isFile()) return false;
    const realTarget = fs.realpathSync(targetPath);
    const rel = path.relative(realDir, realTarget);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  } catch {
    return false;
  }
}

function readJsonSafe(realDir, filePath) {
  try {
    if (!isSafeChildInside(realDir, filePath, { expectDir: false })) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveReportDir(resultsDir, runId) {
  if (!isValidRunId(runId)) {
    return { ok: false, status: 400, error: 'invalid_run_id' };
  }
  const rootDir = resultsDir || DEFAULT_EVALS_RESULTS_DIR;
  if (!fs.existsSync(rootDir)) {
    return { ok: false, status: 404, error: 'results_dir_not_found' };
  }
  const realRoot = fs.realpathSync(rootDir);
  const candidate = path.resolve(realRoot, runId);
  if (path.dirname(candidate) !== realRoot) {
    return { ok: false, status: 400, error: 'path_traversal_denied' };
  }
  let lstat;
  try {
    lstat = fs.lstatSync(candidate);
  } catch {
    return { ok: false, status: 404, error: 'not_found' };
  }
  if (lstat.isSymbolicLink()) {
    return { ok: false, status: 400, error: 'symlink_not_allowed' };
  }
  if (!lstat.isDirectory()) {
    return { ok: false, status: 404, error: 'not_found' };
  }
  const realTarget = fs.realpathSync(candidate);
  if (path.dirname(realTarget) !== realRoot) {
    return { ok: false, status: 400, error: 'path_traversal_denied' };
  }
  return { ok: true, dir: realTarget, realRoot };
}

function buildFallbackMarkdownFromSummary(meta, summary) {
  const lines = [
    `# Evaluation Harness Report — \`${meta.run_id}\``,
    '',
    `- **Harness version:** \`${meta.harness_version || 'n/a'}\``,
    `- **Model:** \`${meta.model_key || 'n/a'}\``,
    `- **Mode:** \`${meta.mode || 'n/a'}\``,
    `- **Estado:** ${meta.run_status}`,
    `- **Fecha:** ${meta.created_at}`,
    '',
    '## Resultados Globales',
    '',
    `- **Tareas:** ${meta.total_tasks}${meta.planned_tasks ? ` / ${meta.planned_tasks}` : ''} | **Trials:** ${meta.total_trials} (${meta.passed_trials} aprobados)`,
    `- **Outcome Pass Rate:** ${(Number(meta.outcome_pass_rate || 0) * 100).toFixed(1)}%`,
    `- **Tokens totales:** ${meta.total_tokens}`,
    `- **Duración total:** ${(Number(meta.total_duration_ms || 0) / 1000).toFixed(1)}s`,
  ];
  if (Array.isArray(summary?.tasks) && summary.tasks.length > 0) {
    lines.push('', '## Por Tarea', '', '| task_id | Categoría | Complejidad | Trials | Pass | pass@1 |', '| --- | --- | --- | ---: | ---: | ---: |');
    for (const t of summary.tasks) {
      lines.push(`| ${t.task_id} | ${t.category || '-'} | ${t.complexity || '-'} | ${t.trials ?? 1} | ${t.passed ?? 0} | ${(Number(t.pass_at_1 || 0) * 100).toFixed(1)}% |`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function readEp1ReportsSafe(dir) {
  const ep1Dir = path.join(dir, 'ep1');
  if (!isSafeChildInside(dir, ep1Dir, { expectDir: true })) return [];
  const fnames = fs.readdirSync(ep1Dir).filter((f) => f.endsWith('.json')).sort();
  const out = [];
  for (const fname of fnames) {
    const fpath = path.join(ep1Dir, fname);
    const parsed = readJsonSafe(dir, fpath);
    if (parsed && parsed.task_id) {
      out.push(sanitizeR02(parsed));
    }
  }
  return out;
}

function countEp1ReportsSafe(dir) {
  const ep1Dir = path.join(dir, 'ep1');
  if (!isSafeChildInside(dir, ep1Dir, { expectDir: true })) return 0;
  try {
    return fs.readdirSync(ep1Dir).filter((f) => f.endsWith('.json') && isSafeChildInside(dir, path.join(ep1Dir, f))).length;
  } catch {
    return 0;
  }
}

function extractReportMeta(dir, runId, activeRunIds = new Set()) {
  const summaryPath = path.join(dir, 'summary.json');
  const evalRunPath = path.join(dir, 'eval_run.json');
  const reportMdPath = path.join(dir, 'REPORT.md');
  const transcriptsDir = path.join(dir, 'transcripts');

  const hasSummary = isSafeChildInside(dir, summaryPath);
  const hasEvalRun = isSafeChildInside(dir, evalRunPath);
  const hasReportMd = isSafeChildInside(dir, reportMdPath);
  if (!hasSummary && !hasEvalRun && !hasReportMd) return null;

  const summary = hasSummary ? readJsonSafe(dir, summaryPath) : null;
  const evalRun = (!summary && hasEvalRun) ? readJsonSafe(dir, evalRunPath) : null;
  const src = summary || evalRun?.summary || evalRun || {};
  const dirStat = fs.statSync(dir);
  const createdAt = src.created_at || dirStat.mtime.toISOString();
  const isRunning = activeRunIds instanceof Set ? activeRunIds.has(runId) : false;

  const totalTasks = Number(src.total_tasks ?? (Array.isArray(src.tasks) ? src.tasks.length : (Array.isArray(evalRun?.results) ? evalRun.results.length : 0)));
  const totalTrials = Number(src.total_trials ?? totalTasks);
  const rawPassRate = typeof src.outcome_pass_rate === 'number' ? src.outcome_pass_rate : null;
  const passedTrials = src.passed_trials !== undefined && src.passed_trials !== null
    ? Number(src.passed_trials)
    : (rawPassRate !== null && totalTrials > 0 ? Math.round(rawPassRate * totalTrials) : 0);
  const passRate = rawPassRate !== null
    ? rawPassRate
    : (totalTrials > 0 ? Number((passedTrials / totalTrials).toFixed(4)) : 0);
  const eff = src.efficiency_totals || {};
  const plannedTasks = Number(src.planned_tasks || 0) || null;
  let runStatus = src.run_status || (isRunning ? 'running' : 'completed');
  if (isRunning && runStatus !== 'pending_resumable') runStatus = 'running';
  else if (!isRunning && runStatus === 'running') runStatus = 'partial';

  const pauseReason = src.pause_reason || src.circuit_breaker || evalRun?.pause_reason || evalRun?.circuit_breaker || null;
  const continuity = src.continuity || evalRun?.continuity || null;
  const resumedFrom = src.resumed_from || evalRun?.resumed_from || null;
  const ep1ReportsCount = countEp1ReportsSafe(dir);
  const resumable = Boolean(
    !isRunning
    && hasEvalRun
    && ['pending_resumable', 'aborted_circuit_breaker', 'stopped', 'partial', 'incomplete'].includes(runStatus)
  );

  return {
    run_id: runId,
    created_at: createdAt,
    model_key: src.model_key || src.effective_config?.model || null,
    mode: src.mode || null,
    harness_version: src.harness_version || null,
    db_target: src.db_target || null,
    run_status: runStatus,
    pause_reason: pauseReason ? redactMotherPromptMarkers(String(pauseReason)) : null,
    continuity: continuity ? sanitizeR02(continuity) : null,
    resumed_from: resumedFrom,
    resumable,
    planned_tasks: plannedTasks,
    total_tasks: totalTasks,
    total_trials: totalTrials,
    passed_trials: passedTrials,
    outcome_pass_rate: passRate,
    total_tokens: Number(eff.total_tokens || 0),
    total_duration_ms: Number(eff.total_duration_ms || 0),
    avg_duration_ms: Number(eff.avg_duration_ms || 0),
    total_tool_calls: Number(eff.total_tool_calls || 0),
    total_inference_calls: Number(eff.total_inference_calls || 0),
    total_cost_usd: eff.total_cost_usd ?? null,
    has_report_md: hasReportMd,
    has_summary: hasSummary,
    has_transcripts: isSafeChildInside(dir, transcriptsDir, { expectDir: true }),
    ep1_reports_count: ep1ReportsCount,
    protected: isProtectedReport(runId),
    is_running: isRunning,
  };
}

export function listReports({ resultsDir = DEFAULT_EVALS_RESULTS_DIR, activeRunIds = new Set() } = {}) {
  if (!resultsDir || !fs.existsSync(resultsDir)) return [];
  const realRoot = fs.realpathSync(resultsDir);
  const entries = fs.readdirSync(realRoot, { withFileTypes: true });
  const out = [];
  for (const ent of entries) {
    if (!isValidRunId(ent.name)) continue;
    if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
    const full = path.join(realRoot, ent.name);
    let realTarget;
    try {
      realTarget = fs.realpathSync(full);
    } catch {
      continue;
    }
    if (path.dirname(realTarget) !== realRoot) continue;
    const meta = extractReportMeta(realTarget, ent.name, activeRunIds);
    if (meta) out.push(meta);
  }
  return out.sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
}

function collectFilesFromTranscripts(dir) {
  const transcriptsDir = path.join(dir, 'transcripts');
  const filesSummary = [];
  const filesByTask = new Map();
  if (!isSafeChildInside(dir, transcriptsDir, { expectDir: true })) {
    return { filesSummary, filesByTask };
  }
  const fnames = fs.readdirSync(transcriptsDir).filter((f) => f.endsWith('.json')).sort();
  for (const fname of fnames) {
    const fpath = path.join(transcriptsDir, fname);
    const tr = readJsonSafe(dir, fpath);
    if (!tr?.task_id) continue;
    const taskId = tr.task_id;
    const listForTask = [];
    if (Array.isArray(tr.file_changes) && tr.file_changes.length > 0) {
      for (const fc of tr.file_changes) {
        const safeFc = sanitizeR02({
          task_id: taskId,
          rel_path: fc.rel_path,
          action: fc.action || 'edited',
          binary: Boolean(fc.binary),
          bytes: Number(fc.bytes || 0),
          lines_added: Number(fc.lines_added || 0),
          lines_removed: Number(fc.lines_removed || 0),
          truncated: Boolean(fc.truncated),
          diff: fc.diff ?? null,
          content: fc.content ?? null,
          source: fc.source || 'transcript',
        });
        filesSummary.push(safeFc);
        listForTask.push(safeFc.rel_path);
      }
    } else if (tr.failure_trace?.workspace_diff) {
      const wd = tr.failure_trace.workspace_diff;
      const touched = [
        ...(Array.isArray(wd.touched_files) ? wd.touched_files : []),
        ...(Array.isArray(wd.modified_files) ? wd.modified_files : []),
        ...(Array.isArray(wd.untracked_files) ? wd.untracked_files : []),
      ];
      for (const rel of [...new Set(touched.filter(Boolean))]) {
        listForTask.push(rel);
      }
    }
    if (listForTask.length > 0) {
      filesByTask.set(taskId, [...new Set([...(filesByTask.get(taskId) || []), ...listForTask])]);
    }
  }
  return { filesSummary, filesByTask };
}

export function getReportDetail(runId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR, activeRunIds = new Set() } = {}) {
  const resolved = resolveReportDir(resultsDir, runId);
  if (!resolved.ok) return resolved;
  const dir = resolved.dir;
  const meta = extractReportMeta(dir, runId, activeRunIds);
  if (!meta) return { ok: false, status: 404, error: 'not_found' };

  const summary = readJsonSafe(dir, path.join(dir, 'summary.json'));
  const evalRun = readJsonSafe(dir, path.join(dir, 'eval_run.json'));
  const reportMdPath = path.join(dir, 'REPORT.md');
  const rawMd = isSafeChildInside(dir, reportMdPath)
    ? fs.readFileSync(reportMdPath, 'utf8')
    : buildFallbackMarkdownFromSummary(meta, summary);
  const safeReportMd = redactMotherPromptMarkers(rawMd);

  const { filesSummary, filesByTask } = collectFilesFromTranscripts(dir);
  const ep1Reports = readEp1ReportsSafe(dir);
  const ep1ByTask = new Map(ep1Reports.map((ep) => [ep.task_id, ep]));

  const evalResultsByTask = new Map();
  for (const r of (evalRun?.results || [])) {
    if (r?.task_id) evalResultsByTask.set(r.task_id, r);
  }

  const baseTasks = Array.isArray(summary?.tasks) && summary.tasks.length > 0
    ? summary.tasks
    : (evalRun?.results || []).map((r) => ({
      task_id: r.task_id,
      category: r.category,
      complexity: r.complexity,
      trials: (r.trials || []).length,
      passed: (r.trials || []).filter((t) => t.pass).length,
      pass_at_1: (r.trials || []).some((t) => t.pass) ? 1 : 0,
      pass_pow_k: (r.trials || []).every((t) => t.pass) ? 1 : 0,
    }));

  const tasks = baseTasks.map((t) => {
    const er = evalResultsByTask.get(t.task_id);
    const firstTrial = er?.trials?.[0] || null;
    const checks = firstTrial?.deterministic?.checks || [];
    const eff = firstTrial?.efficiency_metrics || {};
    const tok = eff.token_usage_v1 || {};
    const ep1 = ep1ByTask.get(t.task_id) || firstTrial?.ep1_report || null;
    return sanitizeR02({
      task_id: t.task_id,
      title: er?.title || t.task_id,
      category: t.category || er?.category || 'code',
      complexity: t.complexity || er?.complexity || 'simple',
      trials: Number(t.trials ?? 1),
      passed: Number(t.passed ?? (firstTrial?.pass ? 1 : 0)),
      pass: Number(t.passed ?? (firstTrial?.pass ? 1 : 0)) > 0,
      pass_at_1: Number(t.pass_at_1 ?? 0),
      total_duration_ms: Number(t.total_duration_ms ?? eff.invocation_duration_v1 ?? 0),
      max_duration_ms: Number(t.max_duration_ms ?? eff.invocation_duration_v1 ?? 0),
      exceeded_task_timeout: Boolean(t.exceeded_task_timeout),
      tokens_total: Number(tok.total || (Number(tok.in || 0) + Number(tok.out || 0))),
      tool_calls: Number(eff.tool_call_count_v1 || 0),
      model_key: firstTrial?.model_key || meta.model_key || null,
      error: firstTrial?.error || null,
      failed_checks: checks.filter((c) => !c.pass).map((c) => ({ id: c.id, detail: c.detail || '' })),
      checks_count: checks.length,
      touched_files: filesByTask.get(t.task_id) || [],
      ep1_verdict: ep1?.verdict || null,
      false_verification_blocked: Boolean(ep1?.verification?.false_verification_blocked || ep1?.false_verification_blocked),
      leaks_count: Number(ep1?.governance?.leaks_count ?? ep1?.leaks_count ?? 0),
    });
  });

  return {
    ok: true,
    status: 200,
    report: {
      meta,
      report_md: safeReportMd,
      summary: sanitizeR02(summary || evalRun?.summary || null),
      tasks,
      files_summary: filesSummary,
      ep1_reports: ep1Reports,
    },
  };
}

export function listReportEp1(runId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR } = {}) {
  const resolved = resolveReportDir(resultsDir, runId);
  if (!resolved.ok) return resolved;
  const ep1Reports = readEp1ReportsSafe(resolved.dir);
  return {
    ok: true,
    status: 200,
    run_id: runId,
    count: ep1Reports.length,
    ep1_reports: ep1Reports,
  };
}

export function getReportEp1Task(runId, taskId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR } = {}) {
  if (!isValidRunId(taskId)) {
    return { ok: false, status: 400, error: 'invalid_task_id' };
  }
  const resolved = resolveReportDir(resultsDir, runId);
  if (!resolved.ok) return resolved;
  const ep1Dir = path.join(resolved.dir, 'ep1');
  if (!isSafeChildInside(resolved.dir, ep1Dir, { expectDir: true })) {
    return { ok: false, status: 404, error: 'ep1_not_found' };
  }
  const jsonPath = path.join(ep1Dir, `${taskId}.json`);
  const mdPath = path.join(ep1Dir, `${taskId}.md`);
  if (!fs.existsSync(jsonPath)) {
    return { ok: false, status: 404, error: 'ep1_not_found' };
  }
  if (!isSafeChildInside(resolved.dir, jsonPath)) {
    return { ok: false, status: 400, error: 'symlink_not_allowed' };
  }
  const parsed = readJsonSafe(resolved.dir, jsonPath);
  if (!parsed) {
    return { ok: false, status: 500, error: 'invalid_ep1_json' };
  }
  let markdown = null;
  if (isSafeChildInside(resolved.dir, mdPath)) {
    markdown = redactMotherPromptMarkers(fs.readFileSync(mdPath, 'utf8'));
  }
  return {
    ok: true,
    status: 200,
    run_id: runId,
    task_id: taskId,
    ep1: sanitizeR02(parsed),
    markdown,
  };
}

export function getReportTaskTranscript(runId, taskId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR } = {}) {
  if (!isValidRunId(taskId)) {
    return { ok: false, status: 400, error: 'invalid_task_id' };
  }
  const resolved = resolveReportDir(resultsDir, runId);
  if (!resolved.ok) return resolved;
  const transcriptsDir = path.join(resolved.dir, 'transcripts');
  if (!isSafeChildInside(resolved.dir, transcriptsDir, { expectDir: true })) {
    return { ok: false, status: 404, error: 'transcript_not_found' };
  }
  const candidates = fs.readdirSync(transcriptsDir)
    .filter((f) => f.endsWith('.json') && (f === `${taskId}.json` || f.startsWith(`${taskId}-`)))
    .sort();
  if (candidates.length === 0) {
    return { ok: false, status: 404, error: 'transcript_not_found' };
  }
  const filePath = path.join(transcriptsDir, candidates[0]);
  if (!isSafeChildInside(resolved.dir, filePath)) {
    return { ok: false, status: 400, error: 'symlink_not_allowed' };
  }
  const parsed = readJsonSafe(resolved.dir, filePath);
  if (!parsed) {
    return { ok: false, status: 500, error: 'invalid_transcript_json' };
  }
  return {
    ok: true,
    status: 200,
    transcript: sanitizeR02({
      task_id: parsed.task_id || taskId,
      mode: parsed.mode || null,
      trial: parsed.trial ?? 1,
      pass: Boolean(parsed.pass),
      model_key: parsed.model_key || null,
      task_prompt: parsed.task_prompt || '',
      response_text: parsed.response_text || '',
      error: parsed.error || null,
      error_detail: parsed.error_detail || null,
      failure_trace: parsed.failure_trace || null,
      deterministic: parsed.deterministic || null,
      efficiency_metrics: parsed.efficiency_metrics || null,
      harness_context_meta: parsed.harness_context_meta || null,
      file_changes: Array.isArray(parsed.file_changes) ? parsed.file_changes : null,
      workspace_diff: parsed.workspace_diff || parsed.failure_trace?.workspace_diff || null,
    }),
  };
}

export function getReportRawMarkdown(runId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR } = {}) {
  const detail = getReportDetail(runId, { resultsDir });
  if (!detail.ok) return detail;
  return {
    ok: true,
    status: 200,
    filename: `${runId}-REPORT.md`,
    markdown: detail.report.report_md,
  };
}

export function deleteReport(runId, { resultsDir = DEFAULT_EVALS_RESULTS_DIR, activeRunIds = new Set() } = {}) {
  const resolved = resolveReportDir(resultsDir, runId);
  if (!resolved.ok) return resolved;
  if (isProtectedReport(runId)) {
    return { ok: false, status: 403, error: 'protected_base_report' };
  }
  if (activeRunIds instanceof Set && activeRunIds.has(runId)) {
    return { ok: false, status: 409, error: 'report_run_in_progress' };
  }
  fs.rmSync(resolved.dir, { recursive: true, force: false });
  return { ok: true, status: 200, deleted: runId };
}
