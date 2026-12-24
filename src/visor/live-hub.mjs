/**
 * src/visor/live-hub.mjs — Hub EN VIVO del Visor del Harness INAGATE (Fase 1 · harness.martoneworkshop.com).
 *
 * Recibe eventos reales en vivo desde la banca (`evals/run-eval.mjs`) y/o el Gateway Local:
 *   - Llegó la tarea (`task.arrived`)
 *   - Qué está pensando el modelo local / tools (`llm.thought`)
 *   - Dónde se trabó (`task.stall`)
 *   - Cómo alucinó / dónde falló (`task.completed` + checks deterministas)
 *   - Fugas capturadas en vivo por cada componente (`leak.captured` + detección continua)
 *   - Comparación Modelos Chicos vs Grandes por componente + decisiones micro accionables.
 */

import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HARNESS_EDGE_DEFS, HARNESS_PIECES } from './data-loader.mjs';
import { MAX_LIVE_FILE_CONTENT_CHARS, MAX_LIVE_FILE_DIFF_CHARS } from './diff-utils.mjs';
import { buildListingUrl, redactMotherPromptMarkers } from '../adapters/base.mjs';
import { defaultInagateDir, writeFileAtomic } from '../credentials/store.mjs';

export const DEFAULT_STAGING_DIR = process.env.INAGATE_STAGING_DIR || '/home/salem/dev/inagate-bridge-staging';
export const DEFAULT_RUNTIME_BIN = process.env.EVAL_RUNTIME_BIN || '/home/salem/.local/bin/agy';
export const STALL_THRESHOLD_MS = Number(process.env.INAGATE_VISOR_STALL_MS || 45_000);
export const FIRST_TOKEN_STALL_MS = Number(process.env.INAGATE_VISOR_FIRST_TOKEN_STALL_MS || 90_000);
export const DEFAULT_COLAB_T4_URL = process.env.INAGATE_COLAB_T4_URL || process.env.INAGATE_OPENAI_COMPAT_URL || '';
export const DEFAULT_KAGGLE_2XT4_URL = process.env.INAGATE_KAGGLE_2XT4_URL || '';
export const LOCAL_OLLAMA_CONTEXT_LENGTH = 16384;
export const LOCAL_OLLAMA_KEEP_ALIVE = '30m';
export const HARNESS_LIMITS = Object.freeze({
  task_timeout_ms: 1_800_000,
  task_budget_max_tokens: 100_000,
  tasks_in_full_bank: 24,
});
export const PROCESS_PHASES = Object.freeze([
  'warmup',
  'prompt',
  'thinking',
  'editing',
  'verifying',
  'closed',
]);

function createInitialPhaseStates(runWarmup = null) {
  const warmupState = runWarmup
    ? {
      status: runWarmup.skipped ? 'skipped' : (runWarmup.ok === false ? 'error' : 'done'),
      detail: runWarmup.skipped
        ? 'Omitido (motor agy)'
        : (runWarmup.ok === false
          ? String(runWarmup.error || 'Fallo warm-up')
          : `${runWarmup.strategy || 'VRAM OK'}${runWarmup.context_length ? ` · ctx=${runWarmup.context_length}` : ''}`),
    }
    : { status: 'pending', detail: 'En espera' };
  return {
    warmup: warmupState,
    prompt: { status: 'pending', detail: 'En espera' },
    thinking: { status: 'pending', detail: 'En espera' },
    editing: { status: 'pending', detail: 'Sin ediciones aún' },
    verifying: { status: 'pending', detail: 'Pendiente' },
    closed: { status: 'pending', detail: 'En curso' },
  };
}
const buildCompatSnippet = (modelId, numCtx = LOCAL_OLLAMA_CONTEXT_LENGTH, keepAlive = LOCAL_OLLAMA_KEEP_ALIVE) =>
  `!curl -fsSL https://ollama.com/install.sh | sh && curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o /usr/local/bin/cloudflared && chmod +x /usr/local/bin/cloudflared && (OLLAMA_HOST=0.0.0.0:11434 OLLAMA_ORIGINS="*" OLLAMA_CONTEXT_LENGTH=${numCtx} OLLAMA_KEEP_ALIVE=${keepAlive} OLLAMA_FLASH_ATTENTION=1 OLLAMA_KV_CACHE_TYPE=q8_0 nohup ollama serve >/tmp/ollama.log 2>&1 &) && for i in $(seq 1 15); do curl -sf http://127.0.0.1:11434/api/tags >/dev/null && break; sleep 1; done && ollama pull ${modelId} && curl -sf http://127.0.0.1:11434/api/generate -d '{"model":"${modelId}","prompt":"","keep_alive":"${keepAlive}"}' >/dev/null && curl -sf http://127.0.0.1:11434/api/ps && cloudflared tunnel --url http://127.0.0.1:11434 --http-host-header="localhost:11434"`;
export const COLAB_T4_SNIPPET = buildCompatSnippet('qwen3:14b');
export const KAGGLE_2XT4_SNIPPET = buildCompatSnippet('qwen3:32b');
// Pensamiento acumulado append-only: nunca ventana deslizante (slice(-N))
// porque eso borra el principio en vivo y parece que el texto se reescribe.
export const THOUGHT_MAX_CHARS = 20_000;

const COMPAT_TARGETS = Object.freeze({
  colab_t4: {
    label: 'Colab T4',
    name: 'Colab T4 · Qwen3 14B',
    gpu: '1× NVIDIA T4 (15 GB VRAM)',
    defaultModel: 'qwen3:14b',
    defaultUrl: () => DEFAULT_COLAB_T4_URL,
    snippet: COLAB_T4_SNIPPET,
    urlCfgKey: 'colab_t4_url',
    modelCfgKey: 'colab_t4_model',
  },
  kaggle_2xt4: {
    label: 'Kaggle 2xT4',
    name: 'Kaggle 2xT4 · Qwen3 32B',
    gpu: '2× NVIDIA T4 (30 GB VRAM · ~9.4 tok/s)',
    defaultModel: 'qwen3:32b',
    defaultUrl: () => DEFAULT_KAGGLE_2XT4_URL,
    snippet: KAGGLE_2XT4_SNIPPET,
    urlCfgKey: 'kaggle_2xt4_url',
    modelCfgKey: 'kaggle_2xt4_model',
  },
});


const SAFE_RUN_ID_RE = /^[a-zA-Z0-9._-]+$/;

export function normalizeEndpointInput(rawInput) {
  const s = String(rawInput || '').trim();
  if (!s) return '';
  const extracted = s.match(/https?:\/\/[^\s|"'<>]+/i)?.[0] || s.replace(/^[|\s]+|[|\s]+$/g, '');
  let clean = extracted.replace(/\/+$/, '');
  if (!clean) return '';
  // Permitir pegar IP o host:puerto directo (ej. 192.168.1.50:11434 o 34.12.1.2)
  if (!/^https?:\/\//i.test(clean)) {
    if (/^(\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-fA-F:]+\]|localhost|[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)(:\d{1,5})?(\/.*)?$/.test(clean)) {
      const isTunnelHost = /\.(trycloudflare\.com|ngrok-free\.app|ngrok\.io|loca\.lt)$/i.test(clean.split('/')[0]);
      clean = `${isTunnelHost ? 'https' : 'http'}://${clean}`;
    } else {
      return '';
    }
  }
  try {
    const u = new URL(clean);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return clean.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function sanitizeEp1Object(value, depth = 0) {
  if (depth > 8 || value === null || value === undefined) return value;
  if (typeof value === 'string') return redactMotherPromptMarkers(value);
  if (Array.isArray(value)) return value.map((item) => sanitizeEp1Object(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeEp1Object(v, depth + 1);
    return out;
  }
  return value;
}

export function mergeThoughtText(prev, incoming, { isDelta = false } = {}) {
  const p = String(prev || ''); const n = String(incoming || '');
  if (!n) return p;
  if (!p) return n;
  if (n.startsWith(p)) return n;                       // acumulativo completo
  if ((!isDelta && n.trim().length >= 12 || n.length > 40) && p.includes(n.trim())) return p; // duplicado ya visto
  // Solape sufijo/prefijo (fragmentos truncados que se repiten entre pasos)
  const maxK = Math.min(p.length, n.length, 2000);
  for (let k = maxK; k >= 12; k--) {
    if (p.endsWith(n.slice(0, k))) return p + n.slice(k);
  }
  if (isDelta) return p + n;
  return p.endsWith('\n') ? p + n : `${p}\n\n${n}`;
}

export function classifyModelTier(modelKey) {
  const m = String(modelKey || '').toLowerCase();
  if (!m) return 'chico';
  if (/(32b|70b|72b|120b|hydrogen|neon|opus|sonnet|\bpro\b|orchestrator|gpt-5|\bmax\b)/i.test(m)) {
    return 'grande';
  }
  if (/(carbon|flash-lite|flash_lite|\bmini\b|\bsmall\b|haiku|\bnano\b|qwen|llama|\bphi\b|gemma|1\.5b|3b|7b|8b|14b)/i.test(m)) {
    return 'chico';
  }
  return 'chico';
}

export function listAvailableAnchors(stagingDir = DEFAULT_STAGING_DIR) {
  const anchorsDir = path.join(stagingDir, 'evals', 'anchors');
  if (!fs.existsSync(anchorsDir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(anchorsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!ent.isDirectory()) continue;
    const lockPath = path.join(anchorsDir, ent.name, 'manifest.lock.json');
    if (!fs.existsSync(lockPath)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      out.push({
        anchor_id: m.anchor_id || ent.name,
        benchmark: m.benchmark || 'Terminal-Bench',
        frozen_version: m.frozen_version || '1.0.0',
        frozen_at: m.frozen_at || null,
        task_count: Number(m.task_count || 0),
        task_ids: Array.isArray(m.task_ids) ? m.task_ids : [],
        bundle_sha256: m.bundle_sha256 || null,
        description: m.description || '',
      });
    } catch {
      // ignore invalid manifest here; run-eval verifies fail-closed
    }
  }
  return out;
}

export function listAvailableBankTasks(stagingDir = DEFAULT_STAGING_DIR) {
  const tasksDir = path.join(stagingDir, 'evals', 'tasks');
  if (!fs.existsSync(tasksDir)) return [];
  const out = [];
  for (const cat of fs.readdirSync(tasksDir)) {
    const catDir = path.join(tasksDir, cat);
    if (!fs.statSync(catDir).isDirectory()) continue;
    for (const f of fs.readdirSync(catDir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const spec = JSON.parse(fs.readFileSync(path.join(catDir, f), 'utf8'));
        if (spec?.task_id) {
          out.push({
            task_id: spec.task_id,
            title: spec.title || spec.task_id,
            category: spec.category || cat,
            complexity: spec.complexity || 'simple',
          });
        }
      } catch {
        // ignore invalid json
      }
    }
  }
  return out.sort((a, b) => a.task_id.localeCompare(b.task_id));
}

function emptyPieceStats(def) {
  return {
    ...def,
    status: 'idle',
    active_task_id: null,
    failures_count: 0,
    stalls_count: 0,
    leaks_count: 0,
    tokens_total: 0,
    chars_total: 0,
    latency_ms_total: 0,
    ops_count: 0,
    last_detail: 'Esperando corrida en vivo',
    where_it_fails: [],
    inputs: [],
    outputs: [],
    operations: [],
    by_tier: {
      chico: { tasks: 0, passed: 0, failures: 0, tokens: 0, latency_ms: 0 },
      grande: { tasks: 0, passed: 0, failures: 0, tokens: 0, latency_ms: 0 },
    },
    micro_decision: null,
  };
}

function countPieceFindings(piece) {
  return Math.max(Number(piece.failures_count || 0), Number(piece.leaks_count || 0)) + Number(piece.stalls_count || 0);
}

function deriveMicroDecision(piece) {
  const fails = countPieceFindings(piece);
  const c = piece.by_tier.chico;
  const g = piece.by_tier.grande;
  const cAvgTok = c.tasks ? Math.round(c.tokens / c.tasks) : 0;
  const gAvgTok = g.tasks ? Math.round(g.tokens / g.tasks) : 0;
  const avgCharsPerOp = piece.ops_count > 0 ? Math.round(piece.chars_total / piece.ops_count) : piece.chars_total;

  if (piece.id === 'skills' && (fails > 0 || avgCharsPerOp > 6500)) {
    return 'Podar definiciones de tools por categoría/perfil para bajar tokens de entrada en modelos chicos y evitar UNKNOWN_TOOL en grandes.';
  }
  if (piece.id === 'subtree_budget' && (piece.leaks_count > 0 || fails > 0)) {
    return 'Aplicar corte duro en TaskBudget (pause_for_human) cuando tokens > max_total_tokens antes de quemar ventana en modelos grandes.';
  }
  if (piece.id === 'ep1_verifier' && fails > 0) {
    return `Reforzar verificación EP-1/EP-2 y ejemplos negativos en PromptAssembler sobre: ${piece.where_it_fails.slice(0, 2).join(', ') || 'checks deterministas'}.`;
  }
  if (piece.id === 'governance' && fails > 0) {
    return 'Endurecer guardrails y reglas explícitas de confirmación/RBAC antes de despachar al modelo.';
  }
  if (piece.id === 'gateway_local' && piece.stalls_count > 0) {
    return 'Ajustar timeout por paso / heartbeat de stream-json y detectar bucles de tool repetidos en <15s.';
  }
  if (piece.id === 'trusted_employee' && cAvgTok > 0 && gAvgTok > 0 && gAvgTok > cAvgTok * 1.4) {
    return `Modelo grande consume ${Math.round((gAvgTok / cAvgTok - 1) * 100)}% más tokens que chico: compactar sec_history/sec_instructions.`;
  }
  if (fails > 0) {
    return `Investigar ${fails} hallazgo(s) en ${piece.name}: ${piece.where_it_fails[0] || piece.last_detail}.`;
  }
  if (piece.ops_count > 0) {
    return `Componente estable en vivo (chico ${c.passed}/${c.tasks} · grande ${g.passed}/${g.tasks}).`;
  }
  return 'Sin datos en vivo aún — lanzá una corrida de la banca para medir chico vs grande.';
}


// Registro de recomendaciones (micro-decisiones): ninguna queda ignorada.
// Cada una lleva estado explicito: implementada | pendiente | no_aplica + motivo.
export const RECOMMENDATION_REGISTRY = Object.freeze({
  gateway_local: {
    estado: 'implementada',
    motivo: 'Perfil local 300s/120s, warm-up resiliente /api/ps+/api/generate (sin stream:false), gate context_length=16384, keep_alive 30m, prefijo KV inmutable, cierre prioritario/forzado 70%/85%, retry 524 sin alterar reasoning_effort y circuit-breaker 530 (2026-12-22).',
  },
  skills: {
    estado: 'implementada',
    motivo: 'Poda de tools por categoría activa (selectWorkspaceTools: 3 tools read-only en research/governance, 6 en code/coordination) y edit_file tolerante a espacios/indentación con match único (2026-12-22).',
  },
  subtree_budget: {
    estado: 'pendiente',
    motivo: 'Presupuesto 100k tokens/tarea (8d73ab9) y checkpoint 70% con cierre prioritario activos; corte duro pause_for_human queda bajo decisión de gobernanza de Martone.',
  },
  ep1_verifier: {
    estado: 'pendiente',
    motivo: 'Verificación pre-cierre determinista por el harness (runHarnessVerification + verifyCandidateClosure) implementada y timeouts de proveedor ya no contaminan EP-1; ejemplos negativos en PromptAssembler quedan pendientes de banca A/B.',
  },
  governance: {
    estado: 'no_aplica',
    motivo: 'output_guardrail se omite cuando no hay salida por error de proveedor (0 falsos hallazgos en Gobernanza); ante entrega vacía sin error de proveedor bloquea correctamente.',
  },
  trusted_employee: {
    estado: 'pendiente',
    motivo: 'context_length=16384 y prefijo KV inmutable ya activos; compactar sec_history/sec_instructions requiere medir tokens antes/después en banca.',
  },
});
export function deriveRecommendations(pieces) {
  return pieces.filter((pc) => pc.micro_decision && pc.ops_count + pc.failures_count + pc.leaks_count + pc.stalls_count > 0)
    .map((pc) => {
      const reg = RECOMMENDATION_REGISTRY[pc.id] || { estado: 'pendiente', motivo: 'Sin evaluacion registrada: queda pendiente explicita, no ignorada.' };
      return {
        piece_id: pc.id,
        piece_name: pc.name,
        recomendacion: pc.micro_decision,
        estado: reg.estado,
        motivo: reg.motivo,
        hallazgos: countPieceFindings(pc),
      };
    });
}

export class LiveVisorHub {
  constructor({
    stagingDir = DEFAULT_STAGING_DIR,
    runtimeBin = DEFAULT_RUNTIME_BIN,
    stallThresholdMs = STALL_THRESHOLD_MS,
    firstTokenStallMs = null,
    fetchFn = globalThis.fetch,
    localModelsFile = null,
  } = {}) {
    this.stagingDir = stagingDir;
    this.runtimeBin = runtimeBin;
    this.stallThresholdMs = stallThresholdMs;
    this.firstTokenStallMs = firstTokenStallMs ?? (stallThresholdMs !== STALL_THRESHOLD_MS ? stallThresholdMs : FIRST_TOKEN_STALL_MS);
    this.fetchFn = fetchFn;
    this.localModelsFile = localModelsFile || path.join(defaultInagateDir(), 'visor-local-models.json');
    this.events = new EventEmitter();
    this._sseClients = new Set();
    this._sseHeartbeat = null;
    this._activeChildren = new Map();
    this._watchdog = null;
    this.localModels = this._initLocalModelsState();
    this.resetState();
  }

  get _activeChild() {
    const first = this._activeChildren.values().next();
    return first.done ? null : first.value.child;
  }

  getActiveRunIds() {
    return new Set(this._activeChildren.keys());
  }

  _setPhase(task, phase, status, detail = null) {
    if (!task || !task.phase_states || !task.phase_states[phase]) return;
    task.phase_states[phase] = {
      status,
      detail: detail !== null ? String(detail).slice(0, 140) : task.phase_states[phase].detail,
    };
    if (status === 'active' || status === 'stalled' || phase === 'closed') {
      task.process_phase = phase;
    }
  }

  _pushStep(task, step) {
    if (!task) return;
    if (!Array.isArray(task.steps)) task.steps = [];
    task.step_seq = (task.step_seq || 0) + 1;
    task.steps.push({
      seq: task.step_seq,
      ts: new Date().toISOString(),
      elapsed_ms: Math.max(0, Date.now() - (task.started_ms || Date.now())),
      kind: step.kind || 'event',
      piece_id: step.piece_id || task.current_piece_id || null,
      name: String(step.name || 'step').slice(0, 60),
      target: step.target ? String(step.target).slice(0, 100) : null,
      status: step.status || 'ok',
      exit_code: step.exit_code ?? null,
      detail: step.detail ? String(step.detail).slice(0, 160) : '',
    });
    if (task.steps.length > 120) {
      task.steps.splice(0, task.steps.length - 120);
    }
  }

  _initLocalModelsState() {
    let saved = {};
    try {
      if (fs.existsSync(this.localModelsFile)) {
        saved = JSON.parse(fs.readFileSync(this.localModelsFile, 'utf8')) || {};
      }
    } catch {
      saved = {};
    }
    const buildNodeState = (id, meta) => {
      const savedUrl = String(saved[meta.urlCfgKey] || meta.defaultUrl() || '').trim().replace(/\/+$/, '');
      const initialUrl = savedUrl === 'http://127.0.0.1:11434/v1' && !process.env.INAGATE_COLAB_T4_URL ? '' : savedUrl;
      return {
        id,
        name: meta.name,
        gpu: meta.gpu,
        model_id: String(saved[meta.modelCfgKey] || meta.defaultModel),
        endpoint_url: initialUrl,
        probed_endpoint: null,
        status: 'disconnected', // disconnected | probing | connected | error
        active: false,
        latency_ms: null,
        models_found: [],
        qwen3_ready: false,
        model_ready: false,
        error: initialUrl
          ? `Sin verificar aún (${initialUrl})`
          : `Falta URL del túnel público de ${meta.label} (https://...trycloudflare.com). Pegala arriba o ejecutá la celda.`,
        last_checked_at: null,
        snippet: meta.snippet,
      };
    };
    return {
      active_target: 'agy', // 'colab_t4' | 'kaggle_2xt4' | 'agy'
      colab_t4: buildNodeState('colab_t4', COMPAT_TARGETS.colab_t4),
      kaggle_2xt4: buildNodeState('kaggle_2xt4', COMPAT_TARGETS.kaggle_2xt4),
    };
  }

  _saveLocalModelsConfig() {
    try {
      writeFileAtomic(
        this.localModelsFile,
        JSON.stringify({
          colab_t4_url: this.localModels.colab_t4.endpoint_url,
          colab_t4_model: this.localModels.colab_t4.model_id,
          kaggle_2xt4_url: this.localModels.kaggle_2xt4.endpoint_url,
          kaggle_2xt4_model: this.localModels.kaggle_2xt4.model_id,
        }, null, 2),
        { mode: 0o600, dirMode: 0o700 }
      );
    } catch {
      // Non-fatal persistence warning
    }
  }

  async probeColabT4(opts = {}) {
    return this.probeCompatEndpoint({ target: 'colab_t4', ...opts });
  }

  async probeCompatEndpoint({ target = 'colab_t4', endpointUrl = null, modelId = null, activateOnSuccess = false } = {}) {
    const meta = COMPAT_TARGETS[target];
    const node = this.localModels[target];
    if (!meta || !node) {
      return { ok: false, status: 400, error: `Target remoto desconocido: ${target}` };
    }
    const otherTarget = target === 'colab_t4' ? 'kaggle_2xt4' : 'colab_t4';

    if (endpointUrl !== null && endpointUrl !== undefined) {
      const rawInput = String(endpointUrl).trim();
      const clean = normalizeEndpointInput(rawInput);
      if (!rawInput) {
        node.endpoint_url = '';
        node.probed_endpoint = null;
        node.status = 'error';
        node.active = false;
        node.error = `Pegá la URL pública del túnel o IP de ${meta.label} (ej. https://xxxx.trycloudflare.com o 192.168.1.50:11434).`;
        node.last_checked_at = new Date().toISOString();
        this._broadcast('local_models', { target, status: node.status });
        return { ok: false, [target]: { ...node } };
      }
      if (!clean) {
        node.status = 'error';
        node.active = false;
        node.probed_endpoint = rawInput;
        node.error = 'URL o IP inválida: ingresá https://xxxx.trycloudflare.com o una IP[:puerto] válida.';
        node.last_checked_at = new Date().toISOString();
        this._broadcast('local_models', { target, status: node.status });
        return { ok: false, [target]: { ...node } };
      }
      node.endpoint_url = clean;
    }
    if (!node.endpoint_url) {
      node.status = 'error';
      node.active = false;
      node.probed_endpoint = null;
      node.error = `Falta URL del túnel de ${meta.label}. Corré la celda y pegá la URL https://...trycloudflare.com.`;
      node.last_checked_at = new Date().toISOString();
      this._broadcast('local_models', { target, status: node.status });
      return { ok: false, [target]: { ...node } };
    }
    if (modelId) node.model_id = String(modelId).trim();

    node.status = 'probing';
    node.error = null;
    this._broadcast('local_models', { target, status: 'probing' });

    const baseClean = node.endpoint_url.replace(/\/+$/, '');
    const rootBase = baseClean.replace(/\/(v1|api\/tags|models)$/i, '');
    const probePlan = baseClean.endsWith('/v1')
      ? [
        { probeUrl: `${baseClean}/models`, effectiveBase: baseClean, kind: 'openai' },
        { probeUrl: `${rootBase}/api/tags`, effectiveBase: `${rootBase}/v1`, kind: 'ollama' },
      ]
      : [
        { probeUrl: `${rootBase}/v1/models`, effectiveBase: `${rootBase}/v1`, kind: 'openai' },
        { probeUrl: `${rootBase}/models`, effectiveBase: baseClean, kind: 'openai' },
        { probeUrl: `${rootBase}/api/tags`, effectiveBase: `${rootBase}/v1`, kind: 'ollama' },
      ];

    const started = Date.now();
    let lastErr = null;
    let lastProbedUrl = probePlan[0].probeUrl;

    for (const step of probePlan) {
      lastProbedUrl = step.probeUrl;
      node.probed_endpoint = step.probeUrl;
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 10000);
      timer.unref?.();
      try {
        const res = await this.fetchFn(step.probeUrl, {
          method: 'GET',
          headers: { Accept: 'application/json' },
          signal: ac.signal,
        });
        const latencyMs = Math.max(1, Date.now() - started);
        if (!res.ok) {
          if (res.status === 403) {
            lastErr = `HTTP 403 en ${step.probeUrl} (Ollama bloqueó Host/CORS: agregá OLLAMA_ORIGINS="*" y --http-host-header="localhost:11434")`;
          } else if (res.status === 530) {
            lastErr = `HTTP 530 en ${step.probeUrl} — el túnel cloudflared en ${meta.label} está caído o vencido; re-ejecutá la celda para obtener nueva URL.`;
          } else {
            lastErr = `HTTP ${res.status} en ${step.probeUrl}`;
          }
          if (res.status === 404) continue;
          break;
        }
        const parsed = await res.json();
        const rows = Array.isArray(parsed.data)
          ? parsed.data
          : (Array.isArray(parsed.models) ? parsed.models : []);
        const modelsFound = rows.map((m) => String(m.id || m.name || m.model || '')).filter(Boolean);
        const wanted = String(node.model_id || '').toLowerCase();
        const modelReady = wanted
          ? modelsFound.some((m) => m.toLowerCase() === wanted || m.toLowerCase().startsWith(wanted))
          : modelsFound.some((m) => /qwen3/i.test(m));
        const qwenReady = modelsFound.some((m) => /qwen3/i.test(m));

        node.endpoint_url = step.effectiveBase;
        this._saveLocalModelsConfig();
        node.status = 'connected';
        node.latency_ms = latencyMs;
        node.models_found = modelsFound;
        node.model_ready = modelReady;
        node.qwen3_ready = qwenReady;
        node.vram_models = undefined;
        node.vram_loaded = undefined;
        try {
          const psAc = new AbortController();
          const psTimer = setTimeout(() => psAc.abort(), 2500);
          psTimer.unref?.();
          try {
            const psRes = await this.fetchFn(`${rootBase}/api/ps`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal: psAc.signal,
            });
            if (psRes.ok) {
              const psData = await psRes.json().catch(() => null);
              if (psData && Array.isArray(psData.models)) {
                const vramNames = psData.models.map((m) => String(m.name || m.model || '')).filter(Boolean);
                node.vram_models = vramNames;
                node.vram_loaded = wanted
                  ? vramNames.some((m) => m.toLowerCase() === wanted || m.toLowerCase().startsWith(wanted))
                  : vramNames.length > 0;
              }
            }
          } finally {
            clearTimeout(psTimer);
          }
        } catch {
          // non-Ollama servers won't expose /api/ps
        }
        node.error = modelReady
          ? null
          : `Conectado en ${step.probeUrl} (${modelsFound.join(', ') || '0 modelos'}), falta '${node.model_id}' (ollama pull ${node.model_id})`;
        node.last_checked_at = new Date().toISOString();
        if (activateOnSuccess) {
          node.active = true;
          if (this.localModels[otherTarget]) this.localModels[otherTarget].active = false;
          this.localModels.active_target = target;
        }
        this._broadcast('local_models', { target, status: 'connected' });
        return { ok: true, active_target: this.localModels.active_target, [target]: { ...node } };
      } catch (err) {
        const code = err?.cause?.code || err?.code || '';
        if (err?.name === 'AbortError') {
          lastErr = `Timeout (10s) probando ${step.probeUrl} — verificá si el túnel de ${meta.label} sigue activo.`;
        } else if (code === 'ECONNREFUSED' && /127\.0\.0\.1|localhost/.test(step.probeUrl)) {
          lastErr = `ECONNREFUSED en ${step.probeUrl}: nada escuchando en esta PC. ${meta.label} necesita URL pública https://...trycloudflare.com o túnel SSH hacia :11434.`;
        } else {
          lastErr = `${code ? `${code}: ` : ''}${err?.message || String(err)} (probado: ${step.probeUrl})`;
        }
        break;
      } finally {
        clearTimeout(timer);
      }
    }

    this._saveLocalModelsConfig();
    node.status = 'error';
    node.active = false;
    node.probed_endpoint = lastProbedUrl;
    if (this.localModels.active_target === target) {
      this.localModels.active_target = 'agy';
    }
    node.latency_ms = null;
    node.models_found = [];
    node.model_ready = false;
    node.qwen3_ready = false;
    node.error = lastErr || `No respondió ${lastProbedUrl}`;
    node.last_checked_at = new Date().toISOString();
    this._broadcast('local_models', { target, status: 'error' });
    return { ok: false, [target]: { ...node } };
  }

  async activateLocalModel({ target = 'colab_t4', endpointUrl = null, modelId = null } = {}) {
    if (target === 'agy') {
      this.localModels.colab_t4.active = false;
      this.localModels.kaggle_2xt4.active = false;
      this.localModels.active_target = 'agy';
      this._broadcast('local_models', { target: 'agy', status: 'active' });
      return { ok: true, active_target: 'agy' };
    }
    return this.probeCompatEndpoint({ target, endpointUrl, modelId, activateOnSuccess: true });
  }

  resetState() {
    this.state = {
      mode: 'live',
      status: 'idle', // idle | running | pending_resumable | completed | error | stopped
      parallel_mode: false,
      pause_info: null,
      run: null,
      runsById: new Map(),
      active_task_id: null,
      tasks: [],
      tasksById: new Map(),
      ep1ReportsByKey: new Map(),
      leaks: [],
      leaksSeen: new Set(),
      edges: HARNESS_EDGE_DEFS.map((e) => ({
        ...e,
        active: false,
        badge: '0',
        tokens: 0,
        latency_ms: 0,
        cost_usd: 0,
        leak_count: 0,
        stall_count: 0,
        packet_seq: 0,
        last_packet_label: null,
        last_packet_kind: 'flow',
        detail: 'Sin tráfico en vivo aún',
      })),
      pieces: HARNESS_PIECES.map(emptyPieceStats),
      quota_snapshot: null,
      process_logs: [],
      last_event_at: null,
      total_packets: 0,
      last_packet: null,
    };
  }

  _startWatchdog() {
    this._stopWatchdog();
    this._watchdog = setInterval(() => {
      if (this.state.status !== 'running') return;
      for (const task of this.state.tasks) {
        if (!task || task.finished_at) continue;
        const idleMs = Date.now() - (task.last_progress_ms || task.started_ms || Date.now());
        const effectiveThreshold = task.inference_calls === 0 ? this.firstTokenStallMs : this.stallThresholdMs;
        if (idleMs >= effectiveThreshold && !task.stall) {
          const pieceId = (task.current_piece_id && task.current_piece_id !== 'subtree_budget')
            ? task.current_piece_id
            : 'gateway_local';
          const edgeId = pieceId === 'ep1_verifier' ? 'e_gov_ep1' : 'e_emp_gw';
          this.ingestEvent({
            type: 'task.stall',
            run_id: task.run_id || this.state.run?.run_id,
            task_id: task.task_id,
            piece_id: pieceId,
            edge_id: edgeId,
            elapsed_ms: Date.now() - (task.started_ms || Date.now()),
            reason: `Sin progreso durante ${Math.round(idleMs / 1000)}s en ${pieceId}`,
          });
        }
      }
    }, 2000);
    this._watchdog.unref?.();
  }

  _findTask(evt = {}) {
    if (!evt.task_id) return null;
    if (evt.run_id) {
      const scoped = this.state.tasksById.get(`${evt.run_id}:${evt.task_id}`);
      if (scoped) return scoped;
    }
    const direct = this.state.tasksById.get(evt.task_id);
    if (direct) return direct;
    for (let i = this.state.tasks.length - 1; i >= 0; i--) {
      if (this.state.tasks[i].task_id === evt.task_id) return this.state.tasks[i];
    }
    return null;
  }

  _recoverStall(task) {
    if (!task?.stall) return false;
    const prevPieceId = task.stall.piece_id;
    task.stall = null;
    const stillStalledElsewhere = this.state.tasks.some(
      (t) => t !== task && !t.finished_at && t.stall?.piece_id === prevPieceId
    );
    if (!stillStalledElsewhere && prevPieceId) {
      const sp = this._piece(prevPieceId);
      if (sp && sp.status === 'stalled') {
        sp.status = 'ok';
        sp.last_detail = 'Recuperado (flujo activo)';
      }
    }
    return true;
  }

  _stopWatchdog() {
    if (this._watchdog) {
      clearInterval(this._watchdog);
      this._watchdog = null;
    }
  }

  _piece(id) {
    return this.state.pieces.find((p) => p.id === id) || null;
  }

  _edge(id) {
    return this.state.edges.find((e) => e.id === id) || null;
  }

  _recordLeak({ task_id = null, piece_id = 'gateway_local', edge_id = 'e_emp_gw', severity = 'high', kind, title, detail, failure_trace = null, error_detail = null }) {
    const key = `${task_id || 'run'}:${kind}:${piece_id}`;
    if (this.state.leaksSeen.has(key)) return;
    this.state.leaksSeen.add(key);
    const leak = {
      id: `lk_${this.state.leaks.length + 1}`,
      ts: new Date().toISOString(),
      task_id,
      piece_id,
      edge_id,
      severity,
      kind,
      title,
      detail,
      ...(failure_trace ? { failure_trace } : {}),
      ...(error_detail ? { error_detail } : {}),
    };
    this.state.leaks.unshift(leak);
    const p = this._piece(piece_id);
    if (p) {
      p.leaks_count += 1;
      p.status = 'leak';
      if (detail && !p.where_it_fails.includes(detail)) p.where_it_fails.push(detail);
    }
    const e = this._edge(edge_id);
    if (e) {
      e.leak_count += 1;
      e.active = true;
    }
    const t = task_id ? this.state.tasksById.get(task_id) : null;
    if (t) t.leaks.push(leak);
  }

  _pushOp(pieceId, text) {
    const p = this._piece(pieceId);
    if (!p) return;
    p.operations.unshift(text);
    if (p.operations.length > 8) p.operations.length = 8;
  }

  _updateEdge(edgeId, { active = true, badge = null, tokensDelta = 0, latencyMs = null, costDelta = 0, detail = null, packetLabel = null, packetKind = 'flow' } = {}) {
    const e = this._edge(edgeId);
    if (!e) return;
    e.active = active;
    e.tokens += Number(tokensDelta || 0);
    e.cost_usd = Number((e.cost_usd + Number(costDelta || 0)).toFixed(6));
    if (latencyMs !== null && latencyMs !== undefined) e.latency_ms = Number(latencyMs);
    if (badge !== null) e.badge = badge;
    if (detail !== null) e.detail = detail;
    e.packet_seq = (e.packet_seq || 0) + 1;
    e.last_packet_label = packetLabel || badge || e.last_packet_label || 'pkt';
    e.last_packet_kind = packetKind || 'flow';
    this.state.total_packets = (this.state.total_packets || 0) + 1;
    this.state.last_packet = {
      seq: this.state.total_packets,
      edge_id: edgeId,
      label: String(e.last_packet_label).slice(0, 22),
      kind: e.last_packet_kind,
      ts: new Date().toISOString(),
    };
  }

  ingestEvent(evt = {}) {
    const type = String(evt.type || '');
    const nowIso = new Date().toISOString();
    this.state.last_event_at = nowIso;

    if (type === 'run.started') {
      const runId = evt.run_id || `live-${Date.now()}`;
      const existingRun = this.state.runsById.get(runId);
      const preserve = Boolean(existingRun || (evt.preserve_state && this.state.run) || (this.state.parallel_mode && this.state.status === 'running'));
      if (!preserve) {
        this.resetState();
      }
      this.state.status = 'running';
      if (preserve || evt.parallel_mode) {
        this.state.parallel_mode = true;
      }
      this.state.last_event_at = nowIso;
      if (existingRun) {
        existingRun.harness_version = evt.harness_version || existingRun.harness_version;
        existingRun.status = 'running';
        this._broadcast('run.started', evt);
        return this.getSnapshot();
      }
      const runObj = {
        run_id: runId,
        harness_version: evt.harness_version || 'v2-live',
        mode: evt.mode || 'v2_gateway',
        model: evt.model || null,
        cheap_model: evt.cheap_model || null,
        model_policy: evt.model_policy || 'single',
        engine_label: evt.engine_label || (/32b/i.test(String(evt.model || '')) ? 'Kaggle 32B' : (/14b/i.test(String(evt.model || '')) ? 'Colab 14B' : 'Motor')),
        tasks_total: Number(evt.tasks_total || 0),
        tasks_completed: 0,
        tasks_passed: 0,
        status: 'running',
        started_at: nowIso,
        finished_at: null,
        active_task_id: null,
        effective_config: evt.effective_config || null,
        warmup: null,
      };
      this.state.runsById.set(runId, runObj);
      if (!this.state.run) {
        this.state.run = { ...runObj };
      } else if (preserve) {
        const allRuns = Array.from(this.state.runsById.values());
        this.state.run.tasks_total = allRuns.reduce((s, r) => s + r.tasks_total, 0);
        this.state.run.model = allRuns.map((r) => r.model).filter(Boolean).join(' vs ');
      }
      this._startWatchdog();
      this._broadcast('run.started', evt);
      return this.getSnapshot();
    }

    if (type === 'run.warmup') {
      const runId = evt.run_id || this.state.run?.run_id || null;
      const warmup = evt.warmup || null;
      const runObj = runId ? this.state.runsById.get(runId) : null;
      if (runObj) runObj.warmup = warmup;
      if (this.state.run && (!runId || this.state.run.run_id === runId)) {
        this.state.run.warmup = warmup;
      }
      const wStatus = warmup?.skipped ? 'skipped' : (warmup?.ok === false ? 'error' : 'done');
      const wDetail = warmup?.skipped
        ? 'Omitido (motor agy)'
        : (warmup?.ok === false
          ? String(warmup?.error || 'Error en warm-up')
          : `${warmup?.strategy || 'VRAM OK'}${warmup?.context_length ? ` · ctx=${warmup.context_length}` : ''}`);
      for (const t of this.state.tasks) {
        if (!runId || t.run_id === runId) {
          this._setPhase(t, 'warmup', wStatus, wDetail);
        }
      }
      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = wStatus === 'error' ? 'fail' : 'ok';
        gw.last_detail = `Warmup: ${wDetail}`;
      }
      this._broadcast('run.warmup', evt);
      return this.getSnapshot();
    }

    if (type === 'run.paused_resumable') {
      const runId = evt.run_id || this.state.run?.run_id || null;
      const reason = redactMotherPromptMarkers(String(evt.reason || 'Caída de proveedor/túnel (pausa reanudable)')).slice(0, 320);
      this.state.status = 'pending_resumable';
      this.state.pause_info = {
        run_id: runId,
        task_id: evt.task_id || null,
        reason,
        provider_url: evt.provider_url || null,
        completed_tasks: Number(evt.completed_tasks ?? this.state.run?.tasks_completed ?? 0),
        planned_tasks: Number(evt.planned_tasks ?? this.state.run?.tasks_total ?? 0),
        spent_tokens: Number(evt.spent_tokens || 0),
        max_wait_ms: Number(evt.max_wait_ms || 0),
        paused_at: nowIso,
      };
      const runObj = runId ? this.state.runsById.get(runId) : null;
      if (runObj) {
        runObj.status = 'pending_resumable';
        runObj.pause_reason = reason;
        runObj.paused_task_id = evt.task_id || null;
      }
      if (this.state.run && (!runId || this.state.run.run_id === runId)) {
        this.state.run.status = 'pending_resumable';
        this.state.run.pause_reason = reason;
      }
      const task = this._findTask(evt);
      if (task) {
        task.stage = 'paused_resumable';
        this._setPhase(task, task.process_phase || 'thinking', 'stalled', 'Pausa reanudable (caída de túnel — esperando nueva URL/IP)');
        this._pushStep(task, {
          kind: 'continuity',
          piece_id: 'gateway_local',
          name: 'run.paused_resumable',
          target: task.task_id,
          status: 'warn',
          detail: reason,
        });
      }
      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = 'stalled';
        gw.last_detail = 'Pausa reanudable: caída de túnel/proveedor (NO es fallo del modelo)';
        this._pushOp('gateway_local', `PAUSA REANUDABLE (${evt.task_id || runId}): ${reason}`);
      }
      this._updateEdge('e_emp_gw', {
        active: true,
        badge: 'PAUSA REANUDABLE',
        detail: reason,
        packetLabel: 'PAUSA',
        packetKind: 'flow',
      });
      this._broadcast('run.paused_resumable', evt);
      this.notifyReportsUpdated({ run_id: runId, status: 'pending_resumable' });
      return this.getSnapshot();
    }

    if (type === 'run.resumed') {
      const runId = evt.run_id || this.state.run?.run_id || null;
      this.state.status = 'running';
      this.state.pause_info = null;
      const runObj = runId ? this.state.runsById.get(runId) : null;
      if (runObj) {
        runObj.status = 'running';
        runObj.pause_reason = null;
        runObj.paused_task_id = null;
        runObj.resumed_count = Number(evt.resumed_count || (runObj.resumed_count || 0) + 1);
      }
      if (this.state.run && (!runId || this.state.run.run_id === runId)) {
        this.state.run.status = 'running';
        this.state.run.pause_reason = null;
      }
      const task = this._findTask(evt);
      if (task) {
        task.stage = 'thinking';
        this._recoverStall(task);
        this._setPhase(task, 'thinking', 'active', `Reanudada (${evt.swapped ? 'nueva URL' : 'mismo túnel'})`);
        this._pushStep(task, {
          kind: 'continuity',
          piece_id: 'gateway_local',
          name: 'run.resumed',
          target: evt.provider_url || task.task_id,
          status: 'ok',
          detail: `Reanudación automática tras ${Number(evt.downtime_ms || 0)}ms (swapped=${Boolean(evt.swapped)})`,
        });
      }
      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = 'active';
        gw.last_detail = `Reanudada (${evt.swapped ? 'nueva URL/IP' : 'túnel recuperado'}, ${Number(evt.downtime_ms || 0)}ms)`;
        this._pushOp('gateway_local', `REANUDADA ${evt.task_id || runId}: ${evt.provider_url || 'ok'}`);
      }
      this._updateEdge('e_emp_gw', {
        active: true,
        badge: evt.swapped ? 'URL ACTUALIZADA · OK' : 'REANUDADA · OK',
        packetLabel: 'RESUME',
        packetKind: 'ok',
      });
      this._broadcast('run.resumed', evt);
      return this.getSnapshot();
    }

    if (type === 'ep1.generated') {
      const runId = evt.run_id || this.state.run?.run_id || 'live';
      const safeEp1 = sanitizeEp1Object(evt.ep1_report || {});
      const taskId = evt.task_id || safeEp1.task_id || null;
      if (taskId) {
        this.state.ep1ReportsByKey.set(`${runId}:${taskId}`, safeEp1);
      }
      const task = this._findTask({ run_id: runId, task_id: taskId });
      if (task) {
        task.ep1_report = safeEp1;
        this._pushStep(task, {
          kind: 'closure',
          piece_id: 'ep1_verifier',
          name: 'ep1.generated',
          target: taskId,
          status: safeEp1.pass ? 'ok' : (safeEp1.verdict === 'pending_resumable' ? 'warn' : 'error'),
          detail: `EP-1 Harness: ${safeEp1.verdict} (${safeEp1.verification?.checks_passed ?? 0}/${safeEp1.verification?.checks_total ?? 0})`,
        });
      }
      const ep1Piece = this._piece('ep1_verifier');
      if (ep1Piece) {
        ep1Piece.last_detail = `EP-1 ${taskId || ''}: ${safeEp1.verdict || 'ok'} (fugas=${safeEp1.governance?.leaks_count ?? 0})`;
        if (safeEp1.verification?.false_verification_blocked) {
          ep1Piece.status = 'leak';
          ep1Piece.failures_count += 1;
          const detail = safeEp1.verification.pre_closure_detail || 'Falsa verificación bloqueada por el harness';
          if (!ep1Piece.where_it_fails.includes(detail)) ep1Piece.where_it_fails.push(detail);
          this._recordLeak({
            task_id: taskId,
            piece_id: 'ep1_verifier',
            edge_id: 'e_gov_ep1',
            severity: 'critical',
            kind: 'false_verification_blocked',
            title: `Falsa verificación bloqueada (${taskId})`,
            detail,
          });
        }
      }
      this._broadcast('ep1.generated', { run_id: runId, task_id: taskId, verdict: safeEp1.verdict || null });
      return this.getSnapshot();
    }

    if (type === 'run.aborted') {
      const runId = evt.run_id || this.state.run?.run_id || null;
      const reason = String(evt.reason || 'Corrida abortada');
      const runObj = runId ? this.state.runsById.get(runId) : null;
      if (runObj) {
        runObj.error_message = reason;
        runObj.status = 'error';
      }
      if (this.state.run) {
        this.state.run.error_message = reason;
      }
      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = 'fail';
        gw.failures_count += 1;
        gw.last_detail = `ABORTADA: ${reason}`;
        if (!gw.where_it_fails.includes(reason)) gw.where_it_fails.push(reason);
      }
      this._recordLeak({
        task_id: evt.task_id || null,
        piece_id: 'gateway_local',
        edge_id: 'e_emp_gw',
        severity: 'critical',
        kind: 'run_aborted',
        title: `Corrida abortada (${runId || 'live'})`,
        detail: reason,
      });
      this._broadcast('run.aborted', evt);
      return this.getSnapshot();
    }

    if (type === 'task.arrived') {
      const runId = evt.run_id || this.state.run?.run_id || `live-${Date.now()}`;
      if (!this.state.run) {
        this.ingestEvent({ type: 'run.started', run_id: runId, tasks_total: 1, model: evt.model_key });
      }
      const runObj = this.state.runsById.get(runId);
      if (runObj) runObj.active_task_id = evt.task_id;
      const modelTier = evt.model_tier || classifyModelTier(evt.model_key);
      const taskKey = `${runId}:${evt.task_id}`;
      const engineLabel = runObj?.engine_label || (/32b/i.test(String(evt.model_key || '')) ? 'Kaggle 32B' : (/14b/i.test(String(evt.model_key || '')) ? 'Colab 14B' : modelTier));
      const task = {
        task_key: taskKey,
        run_id: runId,
        engine_label: engineLabel,
        task_id: evt.task_id,
        title: evt.title || evt.task_id,
        category: evt.category || 'code',
        complexity: evt.complexity || 'simple',
        model_key: evt.model_key || 'default',
        model_tier: modelTier,
        effort: evt.effort || null,
        stage: 'arrived',
        current_piece_id: 'trusted_employee',
        started_at: nowIso,
        started_ms: Date.now(),
        last_progress_ms: Date.now(),
        finished_at: null,
        pass: null,
        arrived: {
          prompt_total_chars: Number(evt.prompt_total_chars || 0),
          section_chars: evt.section_chars || {},
          bridge_tools_stats: evt.bridge_tools_stats || {},
          scale_calibration: evt.scale_calibration || null,
          task_budget: evt.t6_calibration?.task_budget || evt.task_budget || null,
        },
        thoughts: [],
        thought_seq: 0,
        stall: null,
        hallucination: null,
        leaks: [],
        tokens_in: 0,
        tokens_out: 0,
        cache_read_tokens: 0,
        thinking_tokens: 0,
        cost_usd: 0,
        elapsed_ms: 0,
        tool_calls: 0,
        inference_calls: 0,
        deterministic: null,
        ep2_verified: null,
        t5_run_substrate: null,
        error: null,
        error_detail: null,
        failure_trace: null,
        process_phase: 'thinking',
        phase_states: createInitialPhaseStates(runObj?.warmup || this.state.run?.warmup || null),
        steps: [],
        filesMap: new Map(),
      };
      this._setPhase(task, 'prompt', 'done', `${evt.prompt_total_chars || 0}c · ${evt.bridge_tools_stats?.count || 0} tools`);
      this._setPhase(task, 'thinking', 'active', `Esperando ${task.model_key}`);
      this._pushStep(task, {
        kind: 'prompt',
        piece_id: 'trusted_employee',
        name: 'task.arrived',
        target: task.task_id,
        status: 'ok',
        detail: `prompt=${evt.prompt_total_chars || 0}c · modelo=${task.model_key}`,
      });
      this.state.tasks.push(task);
      this.state.tasksById.set(taskKey, task);
      if (!this.state.tasksById.has(evt.task_id)) {
        this.state.tasksById.set(evt.task_id, task);
      }
      this.state.active_task_id = evt.task_id;

      // Actualizar piezas iniciales: Terminal -> Empleado de confianza -> Skills -> Memoria
      const term = this._piece('terminal');
      if (term) {
        term.status = 'ok';
        term.ops_count += 1;
        term.chars_total += Number(evt.section_chars?.sec_order_chars || 0);
        term.last_detail = `Llegó ${task.task_id} (${task.complexity})`;
        term.outputs = [`Orden ${evt.section_chars?.sec_order_chars || 0}c → Empleado de confianza`];
      }
      this._pushOp('terminal', `Llegó ${task.task_id} (${modelTier}: ${task.model_key})`);
      this._updateEdge('e_term_emp', {
        badge: `${task.task_id} · ${evt.prompt_total_chars || 0}c`,
        detail: `Llegó ${task.task_id} (${task.category}/${task.complexity})`,
      });

      const emp = this._piece('trusted_employee');
      if (emp) {
        emp.status = 'active';
        emp.active_task_id = task.task_id;
        emp.ops_count += 1;
        emp.chars_total += Number(evt.prompt_total_chars || 0);
        emp.last_detail = `${task.task_id} (${modelTier}: ${task.model_key})`;
        emp.inputs = [`Orden (${evt.section_chars?.sec_order_chars || 0}c)`, `Tools (${evt.bridge_tools_stats?.count || 0})`, `Mem (${evt.section_chars?.sec_memory_chars || 0}c)`];
        emp.outputs = [`Prompt ${evt.prompt_total_chars || 0}c ensamblado`];
      }
      this._pushOp('trusted_employee', `${task.task_id}: prompt ${evt.prompt_total_chars || 0}c [${modelTier}]`);

      const skills = this._piece('skills');
      if (skills && evt.bridge_tools_stats) {
        skills.status = 'ok';
        skills.ops_count += 1;
        skills.chars_total += Number(evt.bridge_tools_stats.def_chars || 0);
        skills.last_detail = `${evt.bridge_tools_stats.count || 0} tools (${evt.bridge_tools_stats.def_chars || 0}c)`;
        this._updateEdge('e_emp_skills', {
          badge: `${evt.bridge_tools_stats.count || 0} tools · ${evt.bridge_tools_stats.def_chars || 0}c`,
          detail: `Perfil ${evt.bridge_tools_stats.profile || 'hot_worker'}`,
        });
      }

      const mem = this._piece('memory');
      if (mem) {
        const memChars = Number(evt.section_chars?.sec_memory_chars || 0) + Number(evt.section_chars?.sec_history_chars || 0);
        mem.status = 'ok';
        mem.ops_count += 1;
        mem.chars_total += memChars;
        mem.last_detail = `${memChars}c contexto`;
        this._updateEdge('e_emp_mem', { badge: `${memChars}c mem+hist`, detail: 'sec_memory + sec_history' });
      }

      // Detector de fuga de contexto sin poda al llegar la tarea
      if ((evt.prompt_total_chars || 0) > 6500) {
        this._recordLeak({
          task_id: task.task_id,
          piece_id: 'trusted_employee',
          edge_id: 'e_term_emp',
          severity: 'medium',
          kind: 'context_bloat',
          title: `Contexto inflado en ${task.task_id}`,
          detail: `prompt_total_chars=${evt.prompt_total_chars} > 6500c`,
        });
      }

      this._broadcast('task.arrived', { task_id: task.task_id });
      return this.getSnapshot();
    }

    if (type === 'component.event') {
      const task = this._findTask(evt);
      const p = this._piece(evt.piece_id);
      if (task) {
        task.last_progress_ms = Date.now();
        task.current_piece_id = evt.piece_id || task.current_piece_id;
        const evName = String(evt.name || '');
        const isEditTool = /^(edit_file|write_file)\b/i.test(evName);
        const isVerifyTool = /^(run_command|verify_closure)\b/i.test(evName) || evt.piece_id === 'ep1_verifier';
        if (isEditTool) {
          if (task.phase_states?.thinking?.status === 'active') {
            this._setPhase(task, 'thinking', 'done', `${task.inference_calls} inferencias`);
          }
          this._setPhase(task, 'editing', evt.status === 'error' ? 'error' : 'active', evt.detail || evName);
        } else if (isVerifyTool) {
          if (task.phase_states?.thinking?.status === 'active') {
            this._setPhase(task, 'thinking', 'done', `${task.inference_calls} inferencias`);
          }
          if (task.phase_states?.editing?.status === 'active') {
            this._setPhase(task, 'editing', 'done', `${task.filesMap?.size || 0} archivo(s)`);
          }
          this._setPhase(task, 'verifying', evt.status === 'error' ? 'error' : (evt.status === 'ok' ? 'done' : 'active'), evt.detail || evName);
        }
        this._pushStep(task, {
          kind: evt.packet_kind === 'tool' ? 'tool' : (evt.piece_id === 'governance' ? 'guardrail' : 'event'),
          piece_id: evt.piece_id || task.current_piece_id || 'gateway_local',
          name: evName || evt.piece_id || 'event',
          target: evt.badge || null,
          status: evt.status || 'ok',
          detail: evt.detail || evt.badge || '',
        });
      }
      const recoveredFromStall = this._recoverStall(task);
      if (p) {
        p.ops_count += 1;
        p.active_task_id = evt.task_id || p.active_task_id;
        p.latency_ms_total += Number(evt.latency_ms || 0);
        p.tokens_total += Number(evt.tokens_in || 0) + Number(evt.tokens_out || 0);
        p.status = evt.status === 'error' || evt.status === 'blocked' ? 'fail' : (evt.status === 'running' ? 'active' : 'ok');
        if (evt.detail) p.last_detail = evt.detail;
        if (evt.status === 'error' || evt.status === 'blocked') {
          p.failures_count += 1;
          if (evt.detail && !p.where_it_fails.includes(evt.detail)) p.where_it_fails.push(evt.detail);
          if (task) {
            if (evt.failure_trace) task.failure_trace = evt.failure_trace;
            if (evt.error_detail) task.error_detail = evt.error_detail;
          }
          this._recordLeak({
            task_id: evt.task_id || null,
            piece_id: evt.piece_id || 'gateway_local',
            edge_id: evt.edge_id || 'e_emp_gw',
            severity: 'high',
            kind: evt.status === 'blocked' ? 'governance_blocked' : 'runtime_error',
            title: evt.name ? `Falla ${evt.name} (${evt.task_id || 'run'})` : `Falla en ${evt.piece_id || 'gateway_local'}`,
            detail: evt.detail || evt.badge || evt.status,
            ...(evt.failure_trace ? { failure_trace: evt.failure_trace } : {}),
            ...(evt.error_detail ? { error_detail: evt.error_detail } : {}),
          });
        }
        this._pushOp(p.id, `${evt.task_id || 'run'}: ${evt.name || evt.detail || evt.status}`);
      }
      if (evt.edge_id) {
        this._updateEdge(evt.edge_id, {
          active: true,
          badge: evt.badge || evt.detail || evt.status,
          tokensDelta: Number(evt.tokens_in || 0) + Number(evt.tokens_out || 0),
          latencyMs: evt.latency_ms ?? null,
          costDelta: evt.cost_usd || 0,
          detail: evt.detail || null,
          packetLabel: evt.packet_label || evt.name || evt.status || 'evento',
          packetKind: evt.packet_kind || (evt.status === 'error' || evt.status === 'blocked' ? 'leak' : 'tool'),
        });
      }
      if (evt.status === 'error' || evt.status === 'blocked' || recoveredFromStall) {
        this._broadcast('component.event', evt);
      } else {
        this._broadcastDelta('component.event', {
          task,
          piece: p,
          edge: evt.edge_id ? this._edge(evt.edge_id) : null,
        });
      }
      return this.getSnapshot();
    }

    if (type === 'file.changed' || type === 'file_changed') {
      let task = this._findTask(evt);
      if (!task && evt.task_id) {
        this.ingestEvent({
          type: 'task.arrived',
          run_id: evt.run_id || this.state.run?.run_id || `live-${Date.now()}`,
          task_id: evt.task_id,
          model_key: this.state.run?.model || 'live',
        });
        task = this._findTask(evt);
      }
      const relPath = String(evt.rel_path || '').replace(/\\/g, '/').trim();
      if (!relPath) return this.getSnapshot();
      let fileRec = null;
      const incomingAction = evt.action || null;
      const isWritingDraft = incomingAction === 'writing';
      const isRetryDraft = incomingAction === 'retry';
      if (task) {
        task.last_progress_ms = Date.now();
        task.current_piece_id = 'bridge';
        this._recoverStall(task);
        if (!task.filesMap) task.filesMap = new Map();
        const prev = task.filesMap.get(relPath);
        let safeContent = evt.binary ? null : (evt.content === null || evt.content === undefined ? null : redactMotherPromptMarkers(String(evt.content)));
        let safeDiff = evt.binary ? null : (evt.diff === null || evt.diff === undefined ? '' : redactMotherPromptMarkers(String(evt.diff)));
        let wasTruncated = Boolean(evt.truncated);
        if (safeContent !== null && safeContent.length > MAX_LIVE_FILE_CONTENT_CHARS) {
          safeContent = `${safeContent.slice(0, MAX_LIVE_FILE_CONTENT_CHARS)}\n...[contenido truncado a ${MAX_LIVE_FILE_CONTENT_CHARS} chars]`;
          wasTruncated = true;
        }
        if (safeDiff !== null && safeDiff.length > MAX_LIVE_FILE_DIFF_CHARS) {
          safeDiff = `${safeDiff.slice(0, MAX_LIVE_FILE_DIFF_CHARS)}\n...[diff truncado a ${MAX_LIVE_FILE_DIFF_CHARS} chars]`;
          wasTruncated = true;
        }
        const safeErr = evt.error ? redactMotherPromptMarkers(String(evt.error)).slice(0, 260) : null;
        fileRec = {
          rel_path: relPath,
          action: incomingAction || (prev ? 'edited' : 'created'),
          binary: Boolean(evt.binary),
          bytes: Number(evt.bytes || 0),
          sha256: evt.sha256 || null,
          content: safeContent,
          diff: safeDiff,
          lines_added: Number(evt.lines_added || 0),
          lines_removed: Number(evt.lines_removed || 0),
          truncated: wasTruncated,
          source: evt.source || 'local_tool',
          error: isRetryDraft ? safeErr : null,
          updated_at: evt.ts || nowIso,
          revisions: isWritingDraft ? (prev?.revisions || 1) : ((prev?.revisions || 0) + 1),
        };
        task.filesMap.set(relPath, fileRec);
        if (task.filesMap.size > 20) {
          const oldestKey = Array.from(task.filesMap.entries())
            .sort((a, b) => Date.parse(a[1].updated_at || 0) - Date.parse(b[1].updated_at || 0))[0]?.[0];
          if (oldestKey && oldestKey !== relPath) task.filesMap.delete(oldestKey);
        }
        if (task.phase_states?.thinking?.status === 'active') {
          this._setPhase(task, 'thinking', 'done', `${task.inference_calls} inferencias`);
        }
        const phaseDetail = isWritingDraft
          ? `Escribiendo ${relPath} (${fileRec.bytes} B)…`
          : (isRetryDraft
            ? `Reintento ${relPath}: ${safeErr || 'no aplicado'}`
            : `${fileRec.action}: ${relPath} (+${fileRec.lines_added} -${fileRec.lines_removed})`);
        this._setPhase(task, 'editing', 'active', phaseDetail);
        // No spammear bitácora en cada chunk 'writing': solo registrar 1 entrada al iniciar borrador por archivo
        const alreadyLoggedWriting = isWritingDraft && prev?.action === 'writing';
        if (!alreadyLoggedWriting) {
          this._pushStep(task, {
            kind: 'file',
            piece_id: 'bridge',
            name: isWritingDraft
              ? 'escribiendo_vivo'
              : (isRetryDraft
                ? 'edit_reintento'
                : (fileRec.action === 'created' ? 'write_file' : (fileRec.action === 'deleted' ? 'delete_file' : 'edit_file'))),
            target: relPath,
            status: isRetryDraft ? 'error' : 'ok',
            detail: isWritingDraft
              ? `stream en vivo (${fileRec.bytes} B)`
              : (isRetryDraft
                ? (safeErr || 'reintento sin aplicar')
                : (fileRec.binary
                  ? `binario (${fileRec.bytes} B)`
                  : `+${fileRec.lines_added} -${fileRec.lines_removed} líneas (${fileRec.source})`)),
          });
        }
      }
      const br = this._piece('bridge');
      if (br) {
        br.status = 'active';
        if (!isWritingDraft) {
          br.ops_count += 1;
          this._pushOp('bridge', `${evt.task_id || 'run'}: ${relPath} (${isRetryDraft ? 'reintento' : `+${evt.lines_added || 0} -${evt.lines_removed || 0}`})`);
        }
        br.active_task_id = evt.task_id || br.active_task_id;
        br.last_detail = isWritingDraft ? `escribiendo: ${relPath}` : `${fileRec?.action || 'edited'}: ${relPath}`;
      }
      this._updateEdge('e_gw_bridge', {
        active: true,
        badge: isWritingDraft
          ? `escribiendo ${relPath.split('/').pop()}`
          : `${relPath.split('/').pop()} +${evt.lines_added || 0}/-${evt.lines_removed || 0}`,
        packetLabel: relPath.split('/').pop() || 'file',
        packetKind: 'tool',
      });
      if (task && fileRec) {
        this._broadcastFileChanged(task, fileRec);
      }
      return this.getSnapshot();
    }

    if (type === 'llm.waiting') {
      const task = this._findTask(evt);
      const waitSec = Math.max(1, Math.round(Number(evt.wait_ms || 0) / 1000));
      if (task) {
        task.current_piece_id = 'gateway_local';
        task.elapsed_ms = Math.max(task.elapsed_ms, Date.now() - (task.started_ms || Date.now()));
        if (task.phase_states?.thinking?.status !== 'done') {
          this._setPhase(task, 'thinking', 'active', `Esperando 1er token (${waitSec}s)`);
        }
      }
      const gw = this._piece('gateway_local');
      if (gw && gw.status !== 'stalled') {
        gw.status = 'active';
        gw.active_task_id = evt.task_id || gw.active_task_id;
        gw.last_detail = `Esperando 1er token / carga VRAM (${waitSec}s)...`;
      }
      this._updateEdge('e_emp_gw', {
        badge: `TTFB · ${waitSec}s`,
        packetLabel: `espera ${waitSec}s`,
        packetKind: 'flow',
      });
      this._broadcastDelta('llm.waiting', {
        task,
        piece: gw,
        edge: this._edge('e_emp_gw'),
      });
      return this.getSnapshot();
    }

    if (type === 'llm.thought') {
      const task = this._findTask(evt);
      let recoveredFromStall = false;
      if (task) {
        task.stage = 'thinking';
        task.current_piece_id = 'gateway_local';
        task.last_progress_ms = Date.now();
        recoveredFromStall = this._recoverStall(task);
        if (evt.tokens_in) task.tokens_in = Math.max(task.tokens_in, Number(evt.tokens_in));
        if (evt.tokens_out) task.tokens_out = Math.max(task.tokens_out, Number(evt.tokens_out));
        if (evt.cache_read_tokens) task.cache_read_tokens = Math.max(task.cache_read_tokens, Number(evt.cache_read_tokens));
        if (evt.elapsed_ms) task.elapsed_ms = Number(evt.elapsed_ms);
        if (Array.isArray(evt.tool_calls) && evt.tool_calls.length > 0) {
          task.tool_calls += evt.tool_calls.length;
        }
        const rawExcerpt = String(evt.thinking || evt.thinking_excerpt || evt.text_delta || '');
        const isDeltaOnly = !evt.thinking && !evt.thinking_excerpt && Boolean(evt.text_delta);
        if (!isDeltaOnly || task.inference_calls === 0) {
          task.inference_calls += 1;
        }
        this._setPhase(
          task,
          'thinking',
          'active',
          evt.tool_calls?.length
            ? `Tool: ${evt.tool_calls.join(', ')}`
            : `Paso #${evt.step_index ?? 1} · ${task.tokens_in + task.tokens_out} tok`
        );
        // UN solo pensamiento continuo por tarea: los pasos/turnos se fusionan
        // con deduplicación de solapes, nunca fragmentos #1/#2/#3 repetidos.
        let entry = task.thoughts[0];
        if (!entry) {
          task.thought_seq = (task.thought_seq || 0) + 1;
          entry = {
            thought_id: `${task.task_key || task.task_id}#continuo`,
            ts: nowIso,
            step_index: evt.step_index ?? 1,
            thinking_excerpt: '',
            tool_calls: [],
            tokens_in: 0, tokens_out: 0, cache_read_tokens: 0,
            elapsed_ms: 0,
          };
          task.thoughts = [entry];
        }
        if (rawExcerpt) {
          entry.thinking_excerpt = mergeThoughtText(entry.thinking_excerpt, rawExcerpt, { isDelta: isDeltaOnly })
            .slice(0, THOUGHT_MAX_CHARS);
        }
        entry.step_index = evt.step_index ?? entry.step_index;
        entry.elapsed_ms = Number(evt.elapsed_ms || (Date.now() - task.started_ms));
        if (evt.tokens_in) entry.tokens_in = Number(evt.tokens_in);
        if (evt.tokens_out) entry.tokens_out = Number(evt.tokens_out);
        if (Array.isArray(evt.tool_calls)) {
          for (const tc of evt.tool_calls) if (!entry.tool_calls.includes(tc)) entry.tool_calls.push(tc);
        }
        if (!entry.thinking_excerpt && entry.tool_calls.length === 0) task.thoughts = [];

        // Captura de fuga de presupuesto EN VIVO mientras el modelo piensa
        const budget = task.arrived?.task_budget;
        const liveTok = task.tokens_in + task.tokens_out;
        if (budget?.max_total_tokens && liveTok > budget.max_total_tokens) {
          this._recordLeak({
            task_id: task.task_id,
            piece_id: 'subtree_budget',
            edge_id: 'e_gov_budget',
            severity: 'medium',
            kind: 'budget_tokens_overrun',
            title: `Presupuesto excedido en vivo (${task.task_id})`,
            detail: `${liveTok} tok > límite ${budget.max_total_tokens} (on_exhausted=${budget.on_exhausted || 'n/a'})`,
          });
        }
      }

      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = 'active';
        gw.active_task_id = evt.task_id || null;
        gw.last_detail = evt.tool_calls?.length
          ? `Tool: ${evt.tool_calls.join(', ')}`
          : `Pensando paso #${evt.step_index ?? 1} (${Number(evt.tokens_in || 0) + Number(evt.tokens_out || 0)} tok)`;
        if (evt.thinking || evt.tool_calls?.length) {
          this._pushOp('gateway_local', `${evt.task_id}: ${gw.last_detail}`);
        }
      }
      this._updateEdge('e_emp_gw', {
        badge: `${Number(evt.tokens_in || 0) + Number(evt.tokens_out || 0)} tok · en vivo`,
        latencyMs: evt.elapsed_ms || 0,
        packetLabel: evt.tool_calls?.length ? evt.tool_calls[0] : 'pensando',
        packetKind: evt.tool_calls?.length ? 'tool' : 'flow',
      });

      if (recoveredFromStall) {
        this._broadcast('llm.thought', { task_id: evt.task_id, recovered: true });
      } else {
        this._broadcastDelta('llm.thought', {
          task,
          piece: gw,
          edge: this._edge('e_emp_gw'),
        });
      }
      return this.getSnapshot();
    }

    if (type === 'task.stall') {
      const task = this._findTask(evt);
      const pieceId = evt.piece_id || 'gateway_local';
      const edgeId = evt.edge_id || 'e_emp_gw';
      if (task) {
        task.stage = 'stalled';
        task.stall = {
          piece_id: pieceId,
          edge_id: edgeId,
          elapsed_ms: Number(evt.elapsed_ms || 0),
          reason: evt.reason || `Se trabó en ${pieceId}`,
          since_ts: nowIso,
        };
        this._setPhase(task, task.process_phase || 'thinking', 'stalled', task.stall.reason);
      }
      const p = this._piece(pieceId);
      if (p) {
        p.status = 'stalled';
        p.stalls_count += 1;
        p.last_detail = evt.reason || 'Trabado';
        this._pushOp(pieceId, `TRABADO ${evt.task_id}: ${evt.reason}`);
      }
      const e = this._edge(edgeId);
      if (e) {
        e.stall_count += 1;
        e.badge = `TRABADO (${Math.round((evt.elapsed_ms || 0) / 1000)}s)`;
      }
      this._broadcast('task.stall', evt);
      return this.getSnapshot();
    }

    if (type === 'leak.captured') {
      this._recordLeak({
        task_id: evt.task_id || null,
        piece_id: evt.piece_id || 'gateway_local',
        edge_id: evt.edge_id || 'e_emp_gw',
        severity: evt.severity || 'high',
        kind: evt.kind || 'runtime_leak',
        title: evt.title || `Fuga en ${evt.piece_id || 'harness'}`,
        detail: evt.detail || '',
      });
      this._broadcast('leak.captured', evt);
      return this.getSnapshot();
    }

    if (type === 'task.completed') {
      const task = this._findTask(evt);
      const eff = evt.efficiency_metrics || {};
      const tok = eff.token_usage_v1 || {};
      const costUsd = Number(eff.cost_usd_v1?.usd || 0);
      const durMs = Number(eff.invocation_duration_v1 || 0);
      const det = evt.deterministic || { pass: Boolean(evt.pass), checks: [] };
      const failedChecks = (det.checks || []).filter((c) => !c.pass);
      const errStr = String(evt.error || '');
      const isProviderFailure = Boolean(
        evt.failure_trace?.abort_origin ||
        evt.error_detail?.abort_origin ||
        (errStr && /(PROVIDER_|GATEWAY_|TIMEOUT|HTTP\s+5\d\d|ECONNREFUSED|ECONNRESET|AbortError)/i.test(errStr))
      );
      const isHallucinated = Boolean(
        !evt.pass && !isProviderFailure && (
          det.empty_closure_detected ||
          /UNKNOWN_TOOL|EMPTY_RESPONSE/i.test(errStr) ||
          failedChecks.some((c) => ['regex_not_match', 'citation_check', 'git_diff_scope', 'regex_match', 'file_contains'].includes(c.type))
        )
      );

      if (task) {
        task.finished_at = nowIso;
        task.pass = Boolean(evt.pass);
        task.ep2_verified = evt.ep2_verified !== undefined ? Boolean(evt.ep2_verified) : Boolean(evt.pass);
        task.deterministic = det;
        if (typeof tok.in === 'number' && Number.isFinite(tok.in)) task.tokens_in = tok.in;
        if (typeof tok.out === 'number' && Number.isFinite(tok.out)) task.tokens_out = tok.out;
        if (typeof tok.cache_read === 'number' && Number.isFinite(tok.cache_read)) task.cache_read_tokens = tok.cache_read;
        if (typeof tok.thinking === 'number' && Number.isFinite(tok.thinking)) task.thinking_tokens = tok.thinking;
        task.cost_usd = Number.isFinite(costUsd) ? costUsd : 0;
        task.elapsed_ms = durMs || task.elapsed_ms;
        if (typeof eff.tool_call_count_v1 === 'number' && Number.isFinite(eff.tool_call_count_v1)) {
          task.tool_calls = eff.tool_call_count_v1;
        }
        if (typeof eff.inference_call_count_v1 === 'number' && Number.isFinite(eff.inference_call_count_v1)) {
          task.inference_calls = eff.inference_call_count_v1;
        }
        task.t5_run_substrate = evt.t5_run_substrate || null;
        this._recoverStall(task);
        task.stage = evt.pass ? 'passed' : (isHallucinated ? 'hallucinated' : 'failed');
        task.error = evt.error || null;
        if (evt.error_detail) task.error_detail = evt.error_detail;
        if (evt.failure_trace) task.failure_trace = evt.failure_trace;
        task.response_excerpt = evt.response_excerpt || '';
        if (task.phase_states) {
          for (const ph of ['warmup', 'prompt', 'thinking', 'editing']) {
            const st = task.phase_states[ph]?.status;
            if (st === 'active' || st === 'stalled') {
              this._setPhase(task, ph, 'done');
            }
          }
          if (task.phase_states.editing?.status === 'pending' && (task.filesMap?.size || 0) === 0) {
            this._setPhase(task, 'editing', 'skipped', 'Solo lectura / sin cambios');
          }
          const verifyStatus = evt.pass ? 'done' : (isProviderFailure ? 'skipped' : 'error');
          const verifyDetail = evt.pass
            ? `PASS (${det.checks?.length || 0} checks)`
            : (isProviderFailure ? 'Sin entrega (error proveedor)' : (failedChecks.map((c) => c.id).join(', ') || 'Fallo EP-1'));
          this._setPhase(task, 'verifying', verifyStatus, verifyDetail);
          this._setPhase(task, 'closed', evt.pass ? 'done' : 'error', evt.pass ? 'Completada PASS' : (evt.error || 'Falló'));
        }
        this._pushStep(task, {
          kind: 'closure',
          piece_id: 'ep1_verifier',
          name: 'task.completed',
          target: task.task_id,
          status: evt.pass ? 'ok' : 'error',
          detail: evt.pass ? `PASS (${durMs}ms)` : (evt.error || failedChecks.map((c) => c.id).join(', ') || 'FAIL'),
        });

        if (!evt.pass) {
          task.hallucination = {
            kind: isHallucinated ? 'hallucination_or_scope_miss' : 'verification_failure',
            summary: evt.error || failedChecks.map((c) => `${c.id}: ${c.detail}`).join(' | ') || 'Fallo de verificación',
            failed_checks: failedChecks,
            response_excerpt: evt.response_excerpt || '',
          };
        }

        // Actualizar métricas por modelo chico vs grande en todas las piezas activas del turno
        const tier = task.model_tier || 'chico';
        const totalTok = task.tokens_in + task.tokens_out;
        for (const pid of ['trusted_employee', 'skills', 'memory', 'gateway_local', 'governance', 'ep1_verifier', 'subtree_budget']) {
          const p = this._piece(pid);
          if (!p) continue;
          const b = p.by_tier[tier];
          b.tasks += 1;
          if (task.pass) b.passed += 1;
          else b.failures += 1;
          b.tokens += totalTok;
          b.latency_ms += task.elapsed_ms;
        }
      }

      if (this.state.run) {
        this.state.run.tasks_completed += 1;
        if (evt.pass) this.state.run.tasks_passed += 1;
      }
      const runObj = (evt.run_id && this.state.runsById.get(evt.run_id)) || (task?.run_id && this.state.runsById.get(task.run_id)) || null;
      if (runObj) {
        runObj.tasks_completed += 1;
        if (evt.pass) runObj.tasks_passed += 1;
      }

      // Actualizar Gateway + EP-1 + Bridge + Leaks al cierre del trial (sin cuadriplicar el mismo error)
      const gwAlreadyRecordedForTask = Boolean(
        evt.task_id && this.state.leaksSeen.has(`${evt.task_id}:runtime_error:gateway_local`)
      );
      const gw = this._piece('gateway_local');
      if (gw) {
        gw.status = evt.error ? 'fail' : 'ok';
        gw.tokens_total += Number(tok.in || 0) + Number(tok.out || 0);
        gw.latency_ms_total += durMs;
        if (evt.error) {
          if (!gwAlreadyRecordedForTask) gw.failures_count += 1;
          if (!gw.where_it_fails.includes(evt.error)) gw.where_it_fails.push(evt.error);
          gw.last_detail = `ERROR: ${evt.error}`;
        } else {
          gw.last_detail = `${Number(tok.in || 0) + Number(tok.out || 0)} tok · ${durMs}ms · $${costUsd.toFixed(4)}`;
        }
      }
      this._updateEdge('e_emp_gw', {
        badge: evt.error ? `FALLA: ${String(evt.error).slice(0, 14)}` : `${Number(tok.in || 0) + Number(tok.out || 0)} tok · $${costUsd.toFixed(3)}`,
        tokensDelta: Number(tok.in || 0) + Number(tok.out || 0),
        latencyMs: durMs,
        costDelta: costUsd,
        packetLabel: evt.error ? 'FALLA' : `${evt.task_id}`,
        packetKind: evt.error ? 'leak' : (evt.pass ? 'ok' : 'flow'),
      });
      if (evt.error && !gwAlreadyRecordedForTask) {
        const eGw = this._edge('e_emp_gw');
        if (eGw) eGw.leak_count += 1;
        this._recordLeak({
          task_id: evt.task_id,
          piece_id: 'gateway_local',
          edge_id: 'e_emp_gw',
          severity: 'critical',
          kind: 'provider_error',
          title: `Error de motor/túnel en ${evt.task_id}`,
          detail: evt.error,
          ...(evt.failure_trace ? { failure_trace: evt.failure_trace } : {}),
          ...(evt.error_detail ? { error_detail: evt.error_detail } : {}),
        });
      }

      const ep1 = this._piece('ep1_verifier');
      if (ep1) {
        ep1.ops_count += 1;
        if (evt.pass) {
          ep1.status = 'ok';
          ep1.last_detail = `PASS (${det.checks?.length || 0} checks)`;
        } else if (isProviderFailure) {
          // Timeout o corte del gateway/túnel: no culpar ni inflar hallazgos en EP-1 Verificación.
          ep1.status = ep1.failures_count > 0 ? 'fail' : 'ok';
          ep1.last_detail = `Sin entrega (error de proveedor en ${evt.task_id})`;
        } else {
          ep1.status = 'fail';
          ep1.failures_count += 1;
          const reason = failedChecks.map((c) => c.id).join(', ') || evt.error || 'ep2_verified=false';
          if (!ep1.where_it_fails.includes(reason)) ep1.where_it_fails.push(reason);
          ep1.last_detail = `NO PASA: ${reason}`;
        }
        this._pushOp('ep1_verifier', `${evt.task_id}: ${ep1.last_detail}`);
      }
      this._updateEdge('e_gov_ep1', {
        badge: `${this.state.run?.tasks_passed || 0}/${this.state.run?.tasks_completed || 1} PASS`,
      });
      this._updateEdge('e_ep1_loop', {
        badge: `${eff.tool_call_count_v1 || 0} tools · ${eff.inference_call_count_v1 || 0} inf`,
      });

      // Captura automática de fugas / alucinaciones al cierre
      const budget = evt.task_budget || task?.arrived?.task_budget;
      const totalTok = Number(tok.in || 0) + Number(tok.out || 0);
      if (budget?.max_total_tokens && totalTok > budget.max_total_tokens) {
        this._recordLeak({
          task_id: evt.task_id,
          piece_id: 'subtree_budget',
          edge_id: 'e_gov_budget',
          severity: 'medium',
          kind: 'budget_tokens_overrun',
          title: `Exceso de tokens sobre presupuesto (${evt.task_id})`,
          detail: `${totalTok} tok > límite ${budget.max_total_tokens}`,
        });
      }
      if (!evt.pass && !isProviderFailure) {
        this._recordLeak({
          task_id: evt.task_id,
          piece_id: isHallucinated ? 'ep1_verifier' : 'governance',
          edge_id: 'e_gov_ep1',
          severity: 'high',
          kind: isHallucinated ? 'hallucination' : 'verification_failure',
          title: isHallucinated ? `Alucinación / desvío en ${evt.task_id}` : `Fallo de verificación en ${evt.task_id}`,
          detail: failedChecks.map((c) => `${c.id}`).join(', ') || evt.error || 'Fallo',
        });
      }
      if (evt.t7_gateway?.sandbox_env_leaks > 0) {
        this._recordLeak({
          task_id: evt.task_id,
          piece_id: 'gateway_local',
          edge_id: 'e_gw_pool',
          severity: 'critical',
          kind: 'scope_env_leak',
          title: `Fuga de env en ${evt.task_id}`,
          detail: `${evt.t7_gateway.sandbox_env_leaks} variables expuestas`,
        });
      }
      if (evt.t5_run_substrate) {
        const br = this._piece('bridge');
        if (br) {
          br.status = evt.t5_run_substrate.artifact_sha256_verified === false ? 'leak' : 'ok';
          br.ops_count += 1;
          br.last_detail = `${evt.t5_run_substrate.span_count || 0} spans T5 · ${evt.t5_run_substrate.artifact_ref_bytes || 0}B`;
          this._pushOp('bridge', `${evt.task_id}: ${br.last_detail}`);
        }
        this._updateEdge('e_gw_bridge', {
          badge: `${evt.t5_run_substrate.span_count || 0} spans T5`,
          tokensDelta: totalTok,
        });
      }

      this._broadcast('task.completed', { task_id: evt.task_id, pass: evt.pass });
      return this.getSnapshot();
    }

    if (type === 'run.finished') {
      const targetStatus = evt.status === 'pending_resumable'
        ? 'pending_resumable'
        : (evt.status === 'error' ? 'error' : (evt.status === 'stopped' ? 'stopped' : 'completed'));
      const runObj = evt.run_id ? this.state.runsById.get(evt.run_id) : null;
      if (runObj) {
        runObj.finished_at = nowIso;
        runObj.status = targetStatus;
        if (evt.error_message) runObj.error_message = evt.error_message;
        if (evt.pause_reason) runObj.pause_reason = redactMotherPromptMarkers(String(evt.pause_reason));
      } else if (targetStatus === 'stopped') {
        for (const r of this.state.runsById.values()) {
          if (!r.finished_at) {
            r.finished_at = nowIso;
            r.status = 'stopped';
          }
        }
      }

      const stillRunning = targetStatus !== 'stopped' && Array.from(this.state.runsById.values()).some((r) => !r.finished_at);
      if (stillRunning) {
        this._broadcast('run.finished', evt);
        return this.getSnapshot();
      }

      this._stopWatchdog();
      const anyError = Array.from(this.state.runsById.values()).some((r) => r.status === 'error');
      const anyPaused = Array.from(this.state.runsById.values()).some((r) => r.status === 'pending_resumable');
      this.state.status = targetStatus === 'stopped'
        ? 'stopped'
        : (targetStatus === 'pending_resumable' || anyPaused
          ? 'pending_resumable'
          : ((targetStatus === 'error' || anyError) ? 'error' : 'completed'));
      if (this.state.status === 'pending_resumable' && !this.state.pause_info) {
        this.state.pause_info = {
          run_id: evt.run_id || this.state.run?.run_id || null,
          task_id: null,
          reason: redactMotherPromptMarkers(String(evt.pause_reason || 'Corrida pausada en estado reanudable')),
          provider_url: null,
          completed_tasks: Number(evt.summary?.total_tasks ?? this.state.run?.tasks_completed ?? 0),
          planned_tasks: Number(evt.summary?.planned_tasks ?? this.state.run?.tasks_total ?? 0),
          spent_tokens: Number(evt.summary?.efficiency_totals?.total_tokens ?? 0),
          max_wait_ms: 0,
          paused_at: nowIso,
        };
      } else if (this.state.status === 'completed') {
        this.state.pause_info = null;
      }
      const errMsg = evt.error_message
        || (this.state.status === 'error' ? (this.state.process_logs.slice(-2).join(' | ') || `Corrida finalizó con error (exit=${evt.exit_code ?? '?'})`) : null);
      if (this.state.run) {
        this.state.run.finished_at = nowIso;
        this.state.run.status = this.state.status;
        if (errMsg) this.state.run.error_message = errMsg;
        if (evt.pause_reason) this.state.run.pause_reason = redactMotherPromptMarkers(String(evt.pause_reason));
      }
      if (this.state.status === 'error' && errMsg) {
        const gw = this._piece('gateway_local');
        if (gw) {
          gw.status = 'fail';
          gw.failures_count += 1;
          gw.last_detail = `ERROR: ${errMsg}`;
          if (!gw.where_it_fails.includes(errMsg)) gw.where_it_fails.push(errMsg);
        }
        const eGw = this._edge('e_emp_gw');
        if (eGw) eGw.leak_count += 1;
        this._updateEdge('e_emp_gw', {
          badge: 'ERROR CORRIDA',
          packetLabel: 'ERROR',
          packetKind: 'leak',
        });
        this._recordLeak({
          piece_id: 'gateway_local',
          edge_id: 'e_emp_gw',
          severity: 'high',
          kind: 'run_error',
          title: `Error en corrida ${evt.run_id || this.state.run?.run_id || ''}`.trim(),
          detail: errMsg,
        });
      }
      this._broadcast('run.finished', evt);
      this.notifyReportsUpdated({ run_id: evt.run_id || this.state.run?.run_id || null, status: this.state.status });
      return this.getSnapshot();
    }

    if (type === 'quota.snapshot') {
      this.state.quota_snapshot = evt.quota_snapshot || null;
      this._broadcast('quota.snapshot', {});
      return this.getSnapshot();
    }

    return this.getSnapshot();
  }

  getSnapshot() {
    const tasks = this.state.tasks;
    const totalTokensIn = tasks.reduce((s, t) => s + t.tokens_in, 0);
    const totalTokensOut = tasks.reduce((s, t) => s + t.tokens_out, 0);
    const totalCacheRead = tasks.reduce((s, t) => s + t.cache_read_tokens, 0);
    const totalCostUsd = Number(tasks.reduce((s, t) => s + t.cost_usd, 0).toFixed(6));
    const latList = tasks.map((t) => t.elapsed_ms).filter((n) => n > 0).sort((a, b) => a - b);
    const p50 = latList.length ? latList[Math.floor(latList.length / 2)] : 0;

    const tierCompare = {
      chico: { tasks: 0, passed: 0, tokens: 0, latency_ms: 0 },
      grande: { tasks: 0, passed: 0, tokens: 0, latency_ms: 0 },
    };
    for (const t of tasks) {
      if (t.finished_at) {
        const b = tierCompare[t.model_tier === 'grande' ? 'grande' : 'chico'];
        b.tasks += 1;
        if (t.pass) b.passed += 1;
        b.tokens += t.tokens_in + t.tokens_out;
        b.latency_ms += t.elapsed_ms;
      }
    }

    const pieces = this.state.pieces.map((p) => ({
      ...p,
      micro_decision: deriveMicroDecision(p),
    }));

    const parallelRuns = Array.from(this.state.runsById.values()).map((r) => {
      const rTasks = tasks.filter((t) => t.run_id === r.run_id);
      const rTokIn = rTasks.reduce((s, t) => s + t.tokens_in, 0);
      const rTokOut = rTasks.reduce((s, t) => s + t.tokens_out, 0);
      const rLat = rTasks.reduce((s, t) => s + t.elapsed_ms, 0);
      const rTools = rTasks.reduce((s, t) => s + t.tool_calls, 0);
      const activeTask = rTasks.find((t) => !t.finished_at) || rTasks[rTasks.length - 1] || null;
      const latestThought = activeTask?.thoughts?.[activeTask.thoughts.length - 1]?.thinking_excerpt || '';
      return {
        run_id: r.run_id,
        engine_label: r.engine_label,
        model: r.model,
        status: r.status,
        tasks_total: r.tasks_total,
        tasks_completed: rTasks.filter((t) => Boolean(t.finished_at)).length,
        tasks_passed: rTasks.filter((t) => t.pass === true).length,
        tokens_in: rTokIn,
        tokens_out: rTokOut,
        tool_calls: rTools,
        elapsed_ms: rLat,
        active_task_id: activeTask?.task_id || r.active_task_id || null,
        active_stage: activeTask?.stage || null,
        latest_thought: latestThought.slice(-240),
      };
    });

    return {
      mode: 'live',
      status: this.state.status,
      pause_info: this.state.pause_info ? { ...this.state.pause_info, active_process: this._activeChildren.size > 0 } : null,
      harness_limits: HARNESS_LIMITS,
      parallel_mode: Boolean(this.state.parallel_mode || parallelRuns.length > 1),
      parallel_runs: parallelRuns,
      last_event_at: this.state.last_event_at,
      total_packets: this.state.total_packets || 0,
      last_packet: this.state.last_packet || null,
      run: this.state.run,
      active_task_id: this.state.active_task_id,
      ep1_reports: Array.from(this.state.ep1ReportsByKey.values()),
      metrics: {
        tasks_total: this.state.run?.tasks_total || tasks.length,
        tasks_completed: tasks.filter((t) => Boolean(t.finished_at)).length,
        tasks_passed: tasks.filter((t) => t.pass === true).length,
        tokens_in: totalTokensIn,
        tokens_out: totalTokensOut,
        cache_read_tokens: totalCacheRead,
        total_tokens: totalTokensIn + totalTokensOut,
        total_cost_usd: totalCostUsd,
        latency_p50_ms: p50,
        leaks_count: this.state.leaks.length,
        stalls_count: tasks.filter((t) => Boolean(t.stall)).length,
        tier_compare: tierCompare,
      },
      pieces,
      edges: this.state.edges,
      leaks: this.state.leaks,
      recommendations: deriveRecommendations(pieces),
      tasks: tasks.map((t) => ({
        task_key: t.task_key || t.task_id,
        run_id: t.run_id || null,
        engine_label: t.engine_label || null,
        task_id: t.task_id,
        title: t.title,
        category: t.category,
        complexity: t.complexity,
        model_key: t.model_key,
        model_tier: t.model_tier,
        stage: t.stage,
        current_piece_id: t.current_piece_id,
        pass: t.pass,
        arrived: t.arrived,
        thoughts: t.thoughts,
        stall: t.stall,
        hallucination: t.hallucination,
        leaks: t.leaks,
        tokens_in: t.tokens_in,
        tokens_out: t.tokens_out,
        cache_read_tokens: t.cache_read_tokens,
        cost_usd: t.cost_usd,
        elapsed_ms: t.elapsed_ms,
        tool_calls: t.tool_calls,
        inference_calls: t.inference_calls,
        error: t.error || null,
        error_detail: t.error_detail || null,
        failure_trace: t.failure_trace || null,
        process_phase: t.process_phase || 'thinking',
        phase_states: t.phase_states || createInitialPhaseStates(null),
        steps: Array.isArray(t.steps) ? t.steps : [],
        files: t.filesMap
          ? Array.from(t.filesMap.values()).sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0))
          : [],
        ep1_report: t.ep1_report || null,
        started_at: t.started_at,
        finished_at: t.finished_at,
      })),
      local_models: {
        active_target: this.localModels.active_target,
        colab_t4: { ...this.localModels.colab_t4 },
        kaggle_2xt4: { ...this.localModels.kaggle_2xt4 },
      },
      quota_snapshot: this.state.quota_snapshot,
      process_logs: this.state.process_logs.slice(-30),
    };
  }

  addSseClient(res) {
    this._sseClients.add(res);
    const initPayload = `event: snapshot\ndata: ${JSON.stringify(this.getSnapshot())}\n\n`;
    res.write(initPayload);
    if (!this._sseHeartbeat) {
      this._sseHeartbeat = setInterval(() => {
        if (this._sseClients.size === 0) {
          clearInterval(this._sseHeartbeat);
          this._sseHeartbeat = null;
          return;
        }
        for (const client of Array.from(this._sseClients)) {
          try {
            client.write(': ping\n\n');
          } catch {
            this._sseClients.delete(client);
          }
        }
      }, 15000);
      this._sseHeartbeat.unref?.();
    }
  }

  removeSseClient(res) {
    this._sseClients.delete(res);
    if (this._sseClients.size === 0 && this._sseHeartbeat) {
      clearInterval(this._sseHeartbeat);
      this._sseHeartbeat = null;
    }
  }

  _broadcast(eventName, detail = {}) {
    this.events.emit('live_event', { eventName, detail });
    if (this._sseClients.size === 0) return;
    const msg = `event: snapshot\ndata: ${JSON.stringify(this.getSnapshot())}\n\n`;
    for (const res of Array.from(this._sseClients)) {
      try {
        res.write(msg);
      } catch {
        this._sseClients.delete(res);
      }
    }
  }

  _broadcastDelta(eventName, { task = null, piece = null, edge = null } = {}) {
    this.events.emit('live_event', { eventName, detail: { task_id: task?.task_id || null } });
    if (this._sseClients.size === 0) return;
    const payload = {
      event: eventName,
      ts: this.state.last_event_at,
      status: this.state.status,
      active_task_id: this.state.active_task_id,
      total_packets: this.state.total_packets || 0,
      last_packet: this.state.last_packet || null,
      leaks_count: this.state.leaks.length,
      task_patch: task ? {
        task_key: task.task_key || task.task_id,
        run_id: task.run_id || null,
        task_id: task.task_id,
        stage: task.stage,
        current_piece_id: task.current_piece_id,
        tokens_in: task.tokens_in,
        tokens_out: task.tokens_out,
        cache_read_tokens: task.cache_read_tokens,
        elapsed_ms: task.elapsed_ms,
        tool_calls: task.tool_calls,
        inference_calls: task.inference_calls,
        stall: task.stall,
        process_phase: task.process_phase || 'thinking',
        phase_states: task.phase_states || null,
        steps_tail: Array.isArray(task.steps) ? task.steps.slice(-1) : [],
        thoughts_tail: task.thoughts.slice(-1),
      } : null,
      piece_patch: piece ? { ...piece, micro_decision: deriveMicroDecision(piece) } : null,
      edge_patch: edge ? { ...edge } : null,
    };
    const msg = `event: delta\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(this._sseClients)) {
      try {
        res.write(msg);
      } catch {
        this._sseClients.delete(res);
      }
    }
  }

  _broadcastFileChanged(task, fileRec) {
    this.events.emit('live_event', { eventName: 'file.changed', detail: { task_id: task?.task_id || null, rel_path: fileRec?.rel_path || null } });
    if (this._sseClients.size === 0) return;
    const payload = {
      run_id: task?.run_id || this.state.run?.run_id || null,
      task_key: task?.task_key || task?.task_id || null,
      task_id: task?.task_id || null,
      process_phase: task?.process_phase || 'editing',
      phase_states: task?.phase_states || null,
      step: Array.isArray(task?.steps) && task.steps.length ? task.steps[task.steps.length - 1] : null,
      file: fileRec,
    };
    const msg = `event: file_changed\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(this._sseClients)) {
      try {
        res.write(msg);
      } catch {
        this._sseClients.delete(res);
      }
    }
  }

  notifyReportsUpdated(detail = {}) {
    this.events.emit('live_event', { eventName: 'reports_updated', detail });
    if (this._sseClients.size === 0) return;
    const msg = `event: reports_updated\ndata: ${JSON.stringify({ ts: new Date().toISOString(), ...detail })}\n\n`;
    for (const res of Array.from(this._sseClients)) {
      try {
        res.write(msg);
      } catch {
        this._sseClients.delete(res);
      }
    }
  }

  _broadcastLog(runId, line) {
    this.events.emit('live_event', { eventName: 'log', detail: { run_id: runId, line } });
    if (this._sseClients.size === 0) return;
    const msg = `event: log\ndata: ${JSON.stringify({ run_id: runId, line, ts: new Date().toISOString() })}\n\n`;
    for (const res of Array.from(this._sseClients)) {
      try {
        res.write(msg);
      } catch {
        this._sseClients.delete(res);
      }
    }
  }

  _spawnBancaProcess({
    evalScript,
    visorOrigin,
    runId,
    tasksSelector,
    modelPolicy,
    model,
    cheapModel,
    provider,
    openaiCompatUrl,
    mode,
    trials,
    timeoutMs = null,
    spawnFn,
    engineLabel,
    preserveState = false,
    parallelMode = false,
    resumeRunId = null,
    autoResume = null,
    anchorId = null,
  }) {
    const args = [
      evalScript,
      '--run-id', runId,
      '--mode', mode,
      '--model', model,
      '--provider', provider,
      '--trials', String(Math.max(1, Number(trials) || 1)),
      '--tasks', tasksSelector,
      '--runtime-bin', this.runtimeBin,
    ];
    if (anchorId) {
      args.push('--anchor', String(anchorId).trim());
    }
    if (resumeRunId) {
      args.push('--resume', resumeRunId);
    }
    const enableAutoResume = autoResume !== null ? Boolean(autoResume) : provider === 'openai_compat';
    if (enableAutoResume) {
      args.push('--auto-resume');
    }
    if (openaiCompatUrl) {
      args.push('--openai-compat-url', openaiCompatUrl);
    }
    if (timeoutMs !== null && timeoutMs !== undefined && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0) {
      args.push('--timeout-ms', String(Math.round(Number(timeoutMs))));
    }
    if (modelPolicy === 'calibrated' && cheapModel) {
      args.push('--model-policy', 'calibrated', '--cheap-model', cheapModel);
    }

    let tasksCount = tasksSelector === 'all' ? HARNESS_LIMITS.tasks_in_full_bank : tasksSelector.split(',').length;
    if (anchorId && tasksSelector === 'all') {
      const anchorObj = listAvailableAnchors(this.stagingDir).find((a) => a.anchor_id === anchorId);
      if (anchorObj && anchorObj.task_count > 0) tasksCount = anchorObj.task_count;
    }
    this.ingestEvent({
      type: 'run.started',
      run_id: runId,
      harness_version: 'v2-live',
      mode,
      model,
      cheap_model: modelPolicy === 'calibrated' ? cheapModel : null,
      model_policy: modelPolicy,
      engine_label: engineLabel,
      tasks_total: tasksCount,
      preserve_state: preserveState,
      parallel_mode: parallelMode,
    });

    const child = spawnFn(process.execPath, args, {
      cwd: this.stagingDir,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        PGDATABASE: 'bridge_staging',
        INAGATE_VISOR_URL: visorOrigin,
        ...(enableAutoResume ? { EVAL_AUTO_RESUME: '1' } : {}),
        ...(parallelMode ? { INAGATE_PARALLEL_RUN: '1' } : {}),
        ...(openaiCompatUrl ? { INAGATE_OPENAI_COMPAT_URL: openaiCompatUrl } : {}),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const entry = { child, model, engineLabel, killTimer: null, stopping: false };
    this._activeChildren.set(runId, entry);

    const pushLog = (line) => {
      const clean = String(line || '').trim();
      if (!clean) return;
      const formatted = `[${new Date().toISOString().slice(11, 19)}] [${engineLabel || runId}] ${clean}`;
      this.state.process_logs.push(formatted);
      if (this.state.process_logs.length > 60) this.state.process_logs.shift();
      this._broadcastLog(runId, formatted);
    };
    child.stdout?.on('data', (c) => c.toString('utf8').split('\n').forEach(pushLog));
    child.stderr?.on('data', (c) => c.toString('utf8').split('\n').forEach(pushLog));

    child.once('close', (code) => {
      if (entry.killTimer) {
        clearTimeout(entry.killTimer);
        entry.killTimer = null;
      }
      this._activeChildren.delete(runId);
      const runObj = this.state.runsById.get(runId);
      const isPausedResumable = this.state.status === 'pending_resumable' || runObj?.status === 'pending_resumable';
      if ((this.state.status === 'running' || this.state.status === 'stopping' || isPausedResumable) && (!runObj || !runObj.finished_at)) {
        const lastLogs = this.state.process_logs.slice(-3).join(' | ');
        const finalSt = entry.stopping
          ? 'stopped'
          : (isPausedResumable && code === 0
            ? 'pending_resumable'
            : (code === 0 ? 'completed' : 'error'));
        this.ingestEvent({
          type: 'run.finished',
          run_id: runId,
          status: finalSt,
          exit_code: code,
          error_message: (entry.stopping || code === 0 || finalSt === 'pending_resumable') ? null : (lastLogs || `run-eval salió con código ${code}`),
        });
      } else if (entry.stopping) {
        this.notifyReportsUpdated({ run_id: runId, status: 'stopped' });
      }
    });

    return { ok: true, run_id: runId, model, engine_label: engineLabel, pid: child.pid, resumed_from: resumeRunId || null };
  }

  async swapLiveEndpoint({
    runId = null,
    endpointUrl = null,
    target = null,
    modelId = null,
    skipProbe = false,
    resultsDir = null,
  } = {}) {
    const normalized = normalizeEndpointInput(endpointUrl);
    if (!normalized) {
      return {
        ok: false,
        status: 400,
        error: 'URL o IP inválida. Ingresá https://xxxx.trycloudflare.com o una IP[:puerto] (ej. 192.168.1.50:11434).',
      };
    }

    const activeModelStr = String(modelId || this.state.run?.model || '');
    const resolvedTarget = (target && COMPAT_TARGETS[target])
      ? target
      : (/32b/i.test(activeModelStr)
        ? 'kaggle_2xt4'
        : (/14b/i.test(activeModelStr)
          ? 'colab_t4'
          : (this.localModels.active_target === 'kaggle_2xt4' ? 'kaggle_2xt4' : 'colab_t4')));

    let effectiveUrl = normalized.endsWith('/v1') ? normalized : `${normalized}/v1`;
    let probeResult = null;
    if (!skipProbe) {
      probeResult = await this.probeCompatEndpoint({
        target: resolvedTarget,
        endpointUrl: normalized,
        modelId,
        activateOnSuccess: true,
      });
      if (!probeResult.ok) {
        return {
          ok: false,
          status: 200,
          target: resolvedTarget,
          error: probeResult[resolvedTarget]?.error || probeResult.error || `No respondió ${normalized}`,
          [resolvedTarget]: probeResult[resolvedTarget] || null,
        };
      }
      effectiveUrl = probeResult[resolvedTarget]?.endpoint_url || effectiveUrl;
    } else if (this.localModels[resolvedTarget]) {
      this.localModels[resolvedTarget].endpoint_url = effectiveUrl;
      if (modelId) this.localModels[resolvedTarget].model_id = String(modelId).trim();
      this.localModels[resolvedTarget].status = 'connected';
      this.localModels[resolvedTarget].active = true;
      this.localModels.active_target = resolvedTarget;
      this._saveLocalModelsConfig();
    }

    const effectiveRunId = runId || this.state.pause_info?.run_id || this.state.run?.run_id || null;
    const payload = {
      provider_url: effectiveUrl,
      endpoint_url: effectiveUrl,
      run_id: effectiveRunId,
      target: resolvedTarget,
      updated_by: 'visor_live_swap',
      updated_at: new Date().toISOString(),
    };
    const filesWritten = [];
    const globalOverridePath = path.join(defaultInagateDir(), 'live-endpoint-override.json');
    writeFileAtomic(globalOverridePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
    filesWritten.push(globalOverridePath);

    if (effectiveRunId && SAFE_RUN_ID_RE.test(String(effectiveRunId))) {
      const baseResultsDir = resultsDir || path.join(this.stagingDir, 'evals', 'results');
      const runDir = path.resolve(baseResultsDir, String(effectiveRunId));
      if (path.dirname(runDir) === path.resolve(baseResultsDir) && fs.existsSync(runDir)) {
        const runOverridePath = path.join(runDir, 'endpoint_override.json');
        writeFileAtomic(runOverridePath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
        filesWritten.push(runOverridePath);
      }
    }

    if (this.state.pause_info) {
      this.state.pause_info.provider_url = effectiveUrl;
    }
    this._broadcast('endpoint.swapped', {
      run_id: effectiveRunId,
      provider_url: effectiveUrl,
      target: resolvedTarget,
    });
    return {
      ok: true,
      status: 200,
      run_id: effectiveRunId,
      target: resolvedTarget,
      provider_url: effectiveUrl,
      files_written: filesWritten,
      active_process: this._activeChildren.size > 0,
      ...(probeResult?.[resolvedTarget] ? { [resolvedTarget]: probeResult[resolvedTarget] } : {}),
    };
  }

  async resumePausedRun({
    runId = null,
    endpointUrl = null,
    target = null,
    modelId = null,
    skipProbe = false,
    visorOrigin,
    resultsDir = null,
    spawnFn = spawn,
  } = {}) {
    const cleanRunId = String(runId || this.state.pause_info?.run_id || '').trim();
    if (!cleanRunId || !SAFE_RUN_ID_RE.test(cleanRunId)) {
      return { ok: false, status: 400, error: 'run_id inválido para reanudar.' };
    }
    const baseResultsDir = resultsDir || path.join(this.stagingDir, 'evals', 'results');
    const runDir = path.resolve(baseResultsDir, cleanRunId);
    if (path.dirname(runDir) !== path.resolve(baseResultsDir)) {
      return { ok: false, status: 400, error: 'path_traversal_denied' };
    }
    const evalRunPath = path.join(runDir, 'eval_run.json');
    if (!fs.existsSync(evalRunPath)) {
      return { ok: false, status: 404, error: `No existe eval_run.json para '${cleanRunId}'.` };
    }
    let prev;
    try {
      prev = JSON.parse(fs.readFileSync(evalRunPath, 'utf8'));
    } catch {
      return { ok: false, status: 400, error: `eval_run.json corrupto para '${cleanRunId}'.` };
    }
    if (prev.run_status === 'completed') {
      return {
        ok: false,
        status: 409,
        code: 'RESUME_DOUBLE_CLOSURE_BLOCKED',
        error: `Corrida '${cleanRunId}' ya está cerrada (completed). Prohibido re-cerrarla (C20).`,
      };
    }

    // Si el proceso de la corrida todavía está vivo esperando recuperación, solo inyectar URL
    if (this._activeChildren.has(cleanRunId)) {
      if (endpointUrl) {
        const swapped = await this.swapLiveEndpoint({
          runId: cleanRunId,
          endpointUrl,
          target,
          modelId,
          skipProbe,
          resultsDir: baseResultsDir,
        });
        return { ...swapped, already_watching: true };
      }
      return {
        ok: true,
        status: 200,
        run_id: cleanRunId,
        already_watching: true,
        message: 'La corrida sigue en vigilancia automática; pegá nueva URL/IP cuando el túnel vuelva.',
      };
    }

    if (this._activeChildren.size > 0) {
      return { ok: false, status: 409, error: 'Ya hay otra corrida en vivo en ejecución. Detenela primero.' };
    }

    const prevProvider = prev.effective_config?.provider || (prev.effective_config?.local_profile ? 'openai_compat' : 'antigravity');
    const prevModel = modelId || prev.effective_config?.model || prev.model_key || 'qwen3:14b';
    const prevMode = prev.mode || 'v2_gateway';
    const resolvedTarget = (target && COMPAT_TARGETS[target])
      ? target
      : (/32b/i.test(String(prevModel)) ? 'kaggle_2xt4' : 'colab_t4');

    let effectiveCompatUrl = null;
    if (prevProvider === 'openai_compat') {
      if (endpointUrl) {
        const swapped = await this.swapLiveEndpoint({
          runId: cleanRunId,
          endpointUrl,
          target: resolvedTarget,
          modelId: prevModel,
          skipProbe,
          resultsDir: baseResultsDir,
        });
        if (!swapped.ok) return swapped;
        effectiveCompatUrl = swapped.provider_url;
      } else {
        const node = this.localModels[resolvedTarget];
        if (!node?.endpoint_url) {
          return {
            ok: false,
            status: 400,
            error: `Ingresá la URL/IP actual del túnel de ${COMPAT_TARGETS[resolvedTarget].label} para reanudar '${cleanRunId}'.`,
          };
        }
        effectiveCompatUrl = node.endpoint_url;
      }
    }

    const evalScript = path.join(this.stagingDir, 'evals', 'run-eval.mjs');
    if (!fs.existsSync(evalScript)) {
      return { ok: false, status: 500, error: `Runner de banca no encontrado en ${evalScript}` };
    }

    const launched = this._spawnBancaProcess({
      evalScript,
      visorOrigin,
      runId: cleanRunId,
      resumeRunId: cleanRunId,
      tasksSelector: 'all',
      modelPolicy: prevProvider === 'openai_compat' ? 'single' : (prev.effective_config?.model_policy || 'calibrated'),
      model: prevModel,
      cheapModel: null,
      provider: prevProvider,
      openaiCompatUrl: effectiveCompatUrl,
      mode: prevMode,
      trials: 1,
      spawnFn,
      engineLabel: prevProvider === 'openai_compat' ? COMPAT_TARGETS[resolvedTarget].label : 'agy',
      autoResume: prevProvider === 'openai_compat',
    });

    return { ...launched, status: 202, provider_url: effectiveCompatUrl };
  }

  launchBancaRun({
    visorOrigin,
    engine = null,
    tasksSelector = 'all',
    modelPolicy = 'calibrated',
    model = 'gemini-4-hydrogen-low',
    cheapModel = 'gemini-4-carbon-low',
    provider = null,
    openaiCompatUrl = null,
    mode = 'v2_gateway',
    trials = 1,
    timeoutMs = null,
    anchorId = null,
    spawnFn = spawn,
  } = {}) {
    if (engine === 'parallel_14b_32b') {
      return this.launchDualParallel({ visorOrigin, tasksSelector, mode, trials, timeoutMs, anchorId, spawnFn });
    }
    if (this._activeChildren.size > 0) {
      throw new Error('Ya hay una corrida en vivo en ejecución. Detenela antes de lanzar otra.');
    }
    const evalScript = path.join(this.stagingDir, 'evals', 'run-eval.mjs');
    if (!fs.existsSync(evalScript)) {
      throw new Error(`Runner de banca no encontrado en ${evalScript}`);
    }

    let effProvider = provider;
    let effModel = model;
    let effCheap = cheapModel;
    let effPolicy = modelPolicy;
    let effCompatUrl = openaiCompatUrl;
    let explicitRemoteTarget = null;

    if (engine === 'agy_calibrated') {
      effProvider = 'antigravity';
      effPolicy = 'calibrated';
      effModel = 'gemini-4-hydrogen-low';
      effCheap = 'gemini-4-carbon-low';
    } else if (engine === 'agy_chico') {
      effProvider = 'antigravity';
      effPolicy = 'single';
      effModel = 'gemini-4-carbon-low';
      effCheap = null;
    } else if (engine === 'agy_grande') {
      effProvider = 'antigravity';
      effPolicy = 'single';
      effModel = 'gemini-4-hydrogen-low';
      effCheap = null;
    } else if (engine === 'colab_t4' || engine === 'kaggle_2xt4') {
      effProvider = 'openai_compat';
      effPolicy = 'single';
      explicitRemoteTarget = engine;
    }

    const isRemoteActive = this.localModels.active_target === 'colab_t4' || this.localModels.active_target === 'kaggle_2xt4';
    const useCompat = effProvider === 'openai_compat' || (effProvider === null && isRemoteActive);
    const remoteTargetId = explicitRemoteTarget || (this.localModels.active_target === 'kaggle_2xt4' ? 'kaggle_2xt4' : 'colab_t4');
    const remoteNode = this.localModels[remoteTargetId];
    if (useCompat && !effCompatUrl && remoteNode.status !== 'connected') {
      throw new Error(`${remoteNode.name} no está conectado. Abrí "Conexiones", pegá la URL del túnel y pulsá "Activar ${COMPAT_TARGETS[remoteTargetId].label}" primero.`);
    }

    const effectiveProvider = useCompat ? 'openai_compat' : 'antigravity';
    const effectiveModel = useCompat
      ? (explicitRemoteTarget ? remoteNode.model_id : (effModel && /qwen|llama|mistral|deepseek|gemma|phi|ollama/i.test(effModel) ? effModel : remoteNode.model_id))
      : effModel;
    const effectiveCompatUrl = useCompat ? (effCompatUrl || remoteNode.endpoint_url) : null;
    const effectivePolicy = useCompat ? 'single' : effPolicy;
    const engineLabel = useCompat ? COMPAT_TARGETS[remoteTargetId].label : 'agy';

    return this._spawnBancaProcess({
      evalScript,
      visorOrigin,
      runId: `live-${Date.now()}`,
      tasksSelector,
      modelPolicy: effectivePolicy,
      model: effectiveModel,
      cheapModel: effectivePolicy === 'calibrated' ? effCheap : null,
      provider: effectiveProvider,
      openaiCompatUrl: effectiveCompatUrl,
      mode,
      trials,
      timeoutMs,
      anchorId,
      spawnFn,
      engineLabel,
    });
  }

  launchDualParallel({
    visorOrigin,
    tasksSelector = 'all',
    mode = 'v2_gateway',
    trials = 1,
    timeoutMs = null,
    anchorId = null,
    spawnFn = spawn,
  } = {}) {
    if (this._activeChildren.size > 0) {
      throw new Error('Ya hay corridas en vivo en ejecución. Detenelas antes de lanzar en paralelo.');
    }
    const evalScript = path.join(this.stagingDir, 'evals', 'run-eval.mjs');
    if (!fs.existsSync(evalScript)) {
      throw new Error(`Runner de banca no encontrado en ${evalScript}`);
    }
    const colab = this.localModels.colab_t4;
    const kaggle = this.localModels.kaggle_2xt4;
    if (colab.status !== 'connected' || kaggle.status !== 'connected') {
      throw new Error(`Para correr en paralelo conectá ambos endpoints primero (Colab=${colab.status}, Kaggle=${kaggle.status}).`);
    }

    const baseTs = Date.now();
    const r14 = this._spawnBancaProcess({
      evalScript,
      visorOrigin,
      runId: `live-14b-${baseTs}`,
      tasksSelector,
      modelPolicy: 'single',
      model: colab.model_id || 'qwen3:14b',
      cheapModel: null,
      provider: 'openai_compat',
      openaiCompatUrl: colab.endpoint_url,
      mode,
      trials,
      timeoutMs,
      anchorId,
      spawnFn,
      engineLabel: 'Colab 14B',
      preserveState: false,
      parallelMode: true,
    });

    const r32 = this._spawnBancaProcess({
      evalScript,
      visorOrigin,
      runId: `live-32b-${baseTs}`,
      tasksSelector,
      modelPolicy: 'single',
      model: kaggle.model_id || 'qwen3:32b',
      cheapModel: null,
      provider: 'openai_compat',
      openaiCompatUrl: kaggle.endpoint_url,
      mode,
      trials,
      timeoutMs,
      anchorId,
      spawnFn,
      engineLabel: 'Kaggle 32B',
      preserveState: true,
      parallelMode: true,
    });

    return { ok: true, parallel: true, runs: [r14, r32] };
  }

  stopBancaRun({ runId = null, graceMs = 4000 } = {}) {
    if (this._activeChildren.size === 0) return { ok: true, alreadyStopped: true };
    const targets = runId
      ? (this._activeChildren.has(runId) ? [[runId, this._activeChildren.get(runId)]] : [])
      : Array.from(this._activeChildren.entries());
    const sendSignal = (child, sig) => {
      try {
        if (child && process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
        else child?.kill?.(sig);
      } catch {
        try { child?.kill?.(sig); } catch { /* ignore */ }
      }
    };
    for (const [id, entry] of targets) {
      if (!entry) continue;
      entry.stopping = true;
      const child = entry.child;
      sendSignal(child, 'SIGTERM');
      if (graceMs > 0) {
        this.state.status = 'stopping';
        const runObj = this.state.runsById.get(id);
        if (runObj) runObj.status = 'stopping';
        if (this.state.run && (!runId || this.state.run.run_id === id)) {
          this.state.run.status = 'stopping';
        }
        this._broadcast('run.stopping', { run_id: id });
        if (entry.killTimer) clearTimeout(entry.killTimer);
        entry.killTimer = setTimeout(() => {
          if (!this._activeChildren.has(id)) return;
          sendSignal(child, 'SIGKILL');
          this._activeChildren.delete(id);
          this.ingestEvent({ type: 'run.finished', run_id: id, status: 'stopped' });
        }, graceMs);
        entry.killTimer.unref?.();
      } else {
        this._activeChildren.delete(id);
        this.ingestEvent({ type: 'run.finished', run_id: id, status: 'stopped' });
      }
    }
    return { ok: true, stopped: true, status: this.state.status };
  }
}
