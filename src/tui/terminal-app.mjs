/**
 * src/tui/terminal-app.mjs — Terminal Funcional INAGATE en Ink (`<Static>` + `R-COMPACTO`).
 *
 * Implementa `INVESTIGACION-TERMINAL-FUNCIONAL.md` (D-01..D-10 + requisito duro `R-COMPACTO`):
 *   - Inline + `<Static>` de Ink: scrollback nativo, selección/copia con mouse intacta, respuestas/diffs completos.
 *   - `R-COMPACTO`: 0 cajas/borders decorativos en flujo normal, chrome fijo en reposo = EXACTAMENTE 3 líneas
 *     (1 separador + 1 composer + 1 statusline densa; ≥85% del alto del viewport es conversación).
 *   - Secciones condicionales = 0 líneas cuando están vacías (subagentes 0..3 + `+N`, aprobación 0..1/tarjeta, cola 0..1).
 *   - Cero hotkeys de letras sueltas en el composer (corrige bug español `q/y/n/a/p/r/d/c`).
 *   - Atajos seguros tmux/SSH: Shift+Tab (modos permiso), Ctrl+G (aprobación), Ctrl+K (buscar),
 *     Ctrl+S (subagentes + ↓/← drill-down), Ctrl+O (overlay logs/EventTape), Esc (cerrar / cancelar fail-closed).
 *   - Soporte `NO_COLOR`, `80×24`, `Queue + Steer`, `!<cmd>`, autocompletado `/` y `@`, relevos multi-modelo `⇄`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, render, useApp, useInput, useStdout } from 'ink';
import {
  TerminalSessionController,
  rankAtCompletions,
  rankSlashCompletions,
} from '../cli/slash-commands.mjs';
import { formatHandoffLine, shortModelTag } from '../gateway/orchestrator.mjs';

const __tuiDir = path.dirname(fileURLToPath(import.meta.url));
let APP_VERSION = '2.3.1';
try {
  APP_VERSION = String(JSON.parse(fs.readFileSync(path.resolve(__tuiDir, '../../package.json'), 'utf8')).version || APP_VERSION);
} catch { /* fallback */ }

const h = React.createElement;

const MAX_LIVE_SUBAGENTS = 3; // R-COMPACTO §2.0
const MAX_PICKER_ROWS = 7; // R-COMPACTO §2.0 (≤ 6-8 filas)
const MAX_COMPLETION_ROWS = 7;

// Paleta oficial Propuesta Visual A (referencia: propuesta-a-terminal.webp)
export const PROPUESTA_A_THEME = Object.freeze({
  void: '#0f0e14',         // lienzo oscuro índigo
  surface: '#171520',      // tarjeta elevada del menú / pickers
  surfaceAlt: '#1e1a2b',   // superficie secundaria / chip
  selectedBg: '#5b21b6',   // fila seleccionada violeta vivo
  chipLimeBg: '#273614',   // fondo sutil para chip [Enter]/[1/y]
  violet: '#a78bfa',       // violeta luminoso (comandos, modelo, rama, asistente)
  violetCore: '#7c3aed',   // barra vertical asistente, mosaico y barra cuota
  violetMid: '#8b5cf6',    // relleno principal barra cuota / acento
  violetSoft: '#c4b5fd',   // atajos en fila seleccionada
  violetBorder: '#4c3f6e', // líneas finas de tarjeta
  violetRule: '#3b3256',   // separador sutil del composer
  lime: '#a3e635',         // prompt ›, checks ✓, connected ●, diff +
  limeBright: '#bef264',   // flecha ▸ seleccionada y punta barra cuota
  bone: '#f5f1e6',         // texto principal hueso
  muted: '#b9b1c8',        // descripciones y etiquetas inactivas
  dim: '#7f7694',          // timestamps, hints, barra vacía
  danger: '#f87171',       // errores y diff -
  warn: '#fbbf24',         // pausa, advertencias y cooldown
});

const T = PROPUESTA_A_THEME;

// Logo INAGATE real: convertido a pixel desde el SVG ORIGINAL (`inagate-logo-mask`, verde-app.js;
// ~/dev/harness-auditoria/logo-inagate-svg-original.txt): domo/puerta violeta con la máscara de los ojos.
// El SVG original NO trae punto lima: no se agrega ninguno. Medias celdas `▀`/`▄` (10 cols × 5 filas).
const INAGATE_PORTAL_LOGO_ROWS = Object.freeze([
  [[null, null], [null, '#4c1d95'], [null, '#6d28d9'], ['#5b21b6', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#5b21b6', '#6d28d9'], [null, '#6d28d9'], [null, '#4c1d95'], [null, null]],
  [[null, '#5b21b6'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], [null, '#5b21b6']],
  [['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#5b21b6'], ['#6d28d9', null], ['#6d28d9', null], ['#6d28d9', '#4c1d95'], ['#6d28d9', '#5b21b6'], ['#6d28d9', '#6d28d9'], ['#6d28d9', '#6d28d9']],
  [['#6d28d9', '#5b21b6'], ['#6d28d9', '#5b21b6'], ['#5b21b6', null], [null, null], [null, null], [null, null], [null, null], [null, null], ['#4c1d95', null], ['#6d28d9', '#5b21b6']],
  [[null, null], ['#5b21b6', '#4c1d95'], [null, null], ['#5b21b6', null], [null, null], [null, null], ['#5b21b6', null], [null, null], [null, null], [null, null]],
]);

function renderPortalLogoCell([top, bot], key) {
  if (top && bot) return h(Text, { key, color: top, backgroundColor: bot }, '▀');
  if (top) return h(Text, { key, color: top }, '▀');
  if (bot) return h(Text, { key, color: bot }, '▄');
  return h(Text, { key }, ' ');
}

function formatClock(isoOrDate = null) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function fitText(str, maxLen) {
  const s = String(str || '').replace(/\r?\n/g, ' ').trim();
  if (maxLen <= 0) return '';
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return s.slice(0, maxLen);
  return `${s.slice(0, maxLen - 1)}…`;
}

function padRight(str, len) {
  const s = String(str || '');
  return s.length >= len ? s.slice(0, len) : `${s}${' '.repeat(len - s.length)}`;
}

function padLeft(str, len) {
  const s = String(str || '');
  return s.length >= len ? s.slice(0, len) : `${' '.repeat(len - s.length)}${s}`;
}

function renderQuotaBarSegments(pct, width = 8) {
  const clamped = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
  const filled = Math.round((clamped / 100) * width);
  const empty = Math.max(0, width - filled);
  const vCount = filled > 1 ? filled - 1 : 0;
  const lCount = filled > 0 ? 1 : 0;
  return {
    pct: clamped,
    violetFill: '━'.repeat(vCount),
    limeTip: '━'.repeat(lCount),
    rest: '─'.repeat(empty),
  };
}

function extractLocalQuotaPct(report) {
  const accounts = Array.isArray(report?.accounts) ? report.accounts : [];
  if (accounts.length === 0) return null;
  const active = accounts.find((a) => a.is_active) || accounts[0];
  const q = active?.quota || active || {};
  const candidates = [q.gemini_5h_pct, q.gemini_weekly_pct, q.remaining_pct, q.claude_gpt_5h_pct];
  const num = candidates.find((v) => typeof v === 'number' && Number.isFinite(v));
  return num !== undefined ? Math.max(0, Math.min(100, Math.round(num))) : null;
}

function formatElapsed(startedAt, finishedAt = null) {
  if (!startedAt) return '00:00';
  const start = Date.parse(startedAt);
  const end = finishedAt ? Date.parse(finishedAt) : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return '00:00';
  const sec = Math.max(0, Math.floor((end - start) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function subagentGlyph(status) {
  if (status === 'working' || status === 'running') return '◐';
  if (status === 'waiting_approval' || status === 'pending') return '⚡';
  if (status === 'standing_by') return '○';
  if (status === 'done' || status === 'completed') return '✓';
  if (status === 'failed' || status === 'cancelled') return '✕';
  if (status === 'blocked' || status === 'paused') return '⏸';
  return '●';
}

function billingSummaryTag(accounts = []) {
  if (!Array.isArray(accounts) || accounts.length === 0) return 'sub $0';
  const hasApi = accounts.some((a) => a.billing_mode === 'api' && Number(a.api_cost_usd || 0) > 0);
  if (hasApi) {
    const sum = accounts.reduce((s, a) => s + Number(a.api_cost_usd || 0), 0);
    return `api $${sum.toFixed(2)}`;
  }
  const anyLocal = accounts.every((a) => a.billing_mode === 'local');
  return anyLocal ? 'local $0' : 'sub $0';
}

export function FunctionalTerminalApp({
  gateway,
  sessionController = null,
  workspace = null,
  workspaceContext = null,
  bridgeClient = null,
  apiClient = null,
  skillManager = null,
  turnChanges = null,
  orchestrator = null,
  onQuit = null,
  noColor = Boolean(process.env.NO_COLOR),
  initialAttachTaskId = null,
  authRequired = false,
  connectRequired = false,
  bridgeUrl = 'https://bridge.martoneworkshop.com',
  onLogin = null,
  onConnect = null,
  autoStartLogin = true,
  updateCheckPromise = null,
  initialUpdateNotice = null,
} = {}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [termCols, setTermCols] = useState(() => Math.max(40, stdout?.columns || 80));
  useEffect(() => {
    if (!stdout || typeof stdout.on !== 'function') return undefined;
    const onResize = () => setTermCols(Math.max(40, stdout.columns || 80));
    stdout.on('resize', onResize);
    return () => {
      if (typeof stdout.off === 'function') stdout.off('resize', onResize);
      else if (typeof stdout.removeListener === 'function') stdout.removeListener('resize', onResize);
    };
  }, [stdout]);
  const cols = termCols;
  // Reservar 1 columna evita deferred-wrap de ConPTY en Windows (cascada de prompts `❯` al re-renderizar)
  const safeCols = Math.max(30, cols - 1);

  const c = (color) => (noColor ? undefined : color);
  const bg = (color) => (noColor ? undefined : color);
  const initialGate = authRequired ? 'login_required' : (connectRequired ? 'connect_required' : 'none');

  const controller = useMemo(
    () => sessionController || new TerminalSessionController({
      workspace: initialGate !== 'none' ? { auth_required: true } : (workspace || {}),
      workspaceContext,
      gateway,
      bridgeClient,
      apiClient,
      skillManager,
      turnChanges,
      orchestrator,
    }),
    [sessionController, workspace, workspaceContext, gateway, bridgeClient, apiClient, skillManager, turnChanges, orchestrator, initialGate]
  );

  const formatBootHeader = (st) => {
    const co = st.active_company?.name || gateway?.companyName || 'INAGATE';
    const tr = st.trusted_employee?.name || 'sin-confianza';
    const dir = workspaceContext?.display_path || '.';
    const br = workspaceContext?.git_branch ? ` [${workspaceContext.git_branch}]` : '';
    const attachNote = initialAttachTaskId ? ` · attach:${initialAttachTaskId}` : '';
    return `◆ INAGATE v2 · ${co} · ${tr} · ${dir}${br}${attachNote} · /help`;
  };

  const [snap, setSnap] = useState(() => gateway.getStateSnapshot());
  const [wsState, setWsState] = useState(() => ({ ...controller.state }));
  const [approvalMode, setApprovalMode] = useState(() => controller.permissionEngine.approvalMode);
  const [queueItems, setQueueItems] = useState(() => controller.messageQueue.snapshot());
  const [isBusy, setIsBusy] = useState(false);
  const [liveStatusText, setLiveStatusText] = useState(null);
  const [updateNotice, setUpdateNotice] = useState(initialUpdateNotice || null);
  const [localQuotaPct, setLocalQuotaPct] = useState(null);

  useEffect(() => {
    if (!updateCheckPromise || typeof updateCheckPromise.then !== 'function') return undefined;
    let alive = true;
    updateCheckPromise
      .then((res) => {
        if (alive && res?.updateAvailable && res?.notice) {
          setUpdateNotice(String(res.notice));
        }
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [updateCheckPromise]);

  const [gateMode, setGateMode] = useState(initialGate);
  const [loginPrompt, setLoginPrompt] = useState(null);
  const [gateError, setGateError] = useState(null);
  const [activeBridgeUrl, setActiveBridgeUrl] = useState(bridgeUrl);
  const authInFlightRef = useRef(false);
  const authAbortRef = useRef(null);

  // Stream <Static> — vacío hasta autenticar/conectar si hay compuerta de login (R-COMPACTO)
  const [staticItems, setStaticItems] = useState(() => (
    initialGate !== 'none'
      ? []
      : [{
        id: 'boot_header',
        kind: 'header',
        text: formatBootHeader(controller.state),
      }]
  ));

  const completeConnection = (nextWorkspace) => {
    const normalized = controller.updateWorkspace(nextWorkspace);
    setWsState({ ...normalized });
    setSnap(gateway.getStateSnapshot());
    setStaticItems([{ id: 'boot_header', kind: 'header', text: formatBootHeader(normalized) }]);
    setGateError(null);
    setLoginPrompt(null);
    setGateMode('none');
  };

  const startLoginFlow = () => {
    if (authInFlightRef.current || typeof onLogin !== 'function') return;
    authInFlightRef.current = true;
    const ac = new AbortController();
    authAbortRef.current = ac;
    setGateMode('logging_in');
    setGateError(null);
    setLoginPrompt(null);
    Promise.resolve(onLogin({ onPrompt: (p) => setLoginPrompt(p), signal: ac.signal }))
      .then((res) => {
        if (res?.bridgeUrl) setActiveBridgeUrl(res.bridgeUrl);
        if (res?.ok && res?.workspace) {
          completeConnection(res.workspace);
        } else if (res?.connectRequired) {
          setLoginPrompt(null);
          setGateError(res.error || 'No se pudo conectar con el Bridge.');
          setGateMode('connect_required');
        } else {
          setLoginPrompt(null);
          setGateError(res?.error || 'Login incompleto.');
          setGateMode('login_required');
        }
      })
      .catch((err) => {
        setLoginPrompt(null);
        setGateError(err?.message || String(err));
        setGateMode('login_required');
      })
      .finally(() => {
        authInFlightRef.current = false;
        authAbortRef.current = null;
      });
  };

  const startConnectFlow = () => {
    if (authInFlightRef.current || typeof onConnect !== 'function') return;
    authInFlightRef.current = true;
    setGateMode('connecting');
    setGateError(null);
    Promise.resolve(onConnect())
      .then((res) => {
        if (res?.bridgeUrl) setActiveBridgeUrl(res.bridgeUrl);
        if (res?.ok && res?.workspace) {
          completeConnection(res.workspace);
        } else if (res?.authRequired) {
          setGateError(res.error || 'Sesión expirada o inválida. Iniciá sesión primero.');
          setGateMode('login_required');
        } else {
          setGateError(res?.error || 'No se pudo conectar con el Bridge.');
          setGateMode('connect_required');
        }
      })
      .catch((err) => {
        setGateError(err?.message || String(err));
        setGateMode('connect_required');
      })
      .finally(() => {
        authInFlightRef.current = false;
      });
  };

  useEffect(() => {
    if (initialGate === 'login_required' && autoStartLogin && typeof onLogin === 'function') {
      startLoginFlow();
    }
    return () => {
      authAbortRef.current?.abort();
    };
  }, []);

  const [inputText, setInputText] = useState('');
  const [compCursor, setCompCursor] = useState(0);
  const [focusMode, setFocusMode] = useState('composer'); // composer | picker | approval | subagents | subagent_view | overlay
  const updateInput = (nextVal) => {
    setInputText(nextVal);
    setCompCursor(0);
  };
  const [picker, setPicker] = useState(null); // { kind, title, items, cursor, filter }
  const [subCursor, setSubCursor] = useState(0);
  const [inspectedSubId, setInspectedSubId] = useState(null);
  const [approvalExpanded, setApprovalExpanded] = useState(false);
  const [ctrlCPending, setCtrlCPending] = useState(false);
  const [tick, setTick] = useState(0);
  const [seenHandoffIds] = useState(() => new Set());
  const busyRef = useRef(false);
  const staticSeqRef = useRef(0);

  const sanitizeTerminalText = (raw) => String(raw || '')
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');

  const pushStatic = (kind, text, extra = {}) => {
    staticSeqRef.current += 1;
    const cleanExtra = { ...extra };
    if (typeof cleanExtra.body === 'string') cleanExtra.body = sanitizeTerminalText(cleanExtra.body);
    setStaticItems((prev) => [
      ...prev,
      {
        id: `st_${Date.now()}_${staticSeqRef.current}`,
        kind,
        text: sanitizeTerminalText(text),
        ...cleanExtra,
      },
    ]);
  };

  // Suscripción a eventos del Gateway y relevos multi-modelo `⇄` (batch 16ms evita thrash en ConPTY)
  useEffect(() => {
    let flushTimer = null;
    const flushNow = () => {
      flushTimer = null;
      const next = gateway.getStateSnapshot();
      setSnap(next);
      for (const hoff of next.handoffs || []) {
        if (!seenHandoffIds.has(hoff.id)) {
          seenHandoffIds.add(hoff.id);
          pushStatic('handoff', formatHandoffLine(hoff));
        }
      }
    };
    const refresh = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(flushNow, 16);
      flushTimer.unref?.();
    };
    gateway.events.on('event', refresh);
    gateway.events.on('log', refresh);
    const pool = gateway.accountPool;
    if (pool?.events) {
      pool.events.on('account_cooldown', refresh);
      pool.events.on('account_recovered', refresh);
      pool.events.on('account_failover', refresh);
    }
    const onQueueChange = (items) => setQueueItems(items);
    controller.messageQueue.events.on('change', onQueueChange);
    return () => {
      if (flushTimer) clearTimeout(flushTimer);
      gateway.events.off('event', refresh);
      gateway.events.off('log', refresh);
      if (pool?.events) {
        pool.events.off('account_cooldown', refresh);
        pool.events.off('account_recovered', refresh);
        pool.events.off('account_failover', refresh);
      }
      controller.messageQueue.events.off('change', onQueueChange);
    };
  }, [gateway, controller, seenHandoffIds]);

  const activeSubagents = useMemo(() => {
    const all = snap.subagents || [];
    const now = Date.now();
    return all
      .filter((s) => {
        if (s.status === 'working' || s.status === 'running' || s.status === 'waiting_approval' || s.status === 'blocked') return true;
        // Mostrar recién terminados solo durante 10 s (R-COMPACTO §2.5)
        const fin = s.finished_at ? Date.parse(s.finished_at) : 0;
        return fin > 0 && (now - fin) < 10_000;
      })
      .sort((a, b) => {
        const rank = (st) => (st === 'waiting_approval' ? 0 : (st === 'working' || st === 'running' ? 1 : 2));
        return rank(a.status) - rank(b.status);
      });
  }, [snap.subagents, tick]);

  // Timer inteligente: SOLO corre cuando hay ≥1 subagente trabajando (0 repintados en reposo)
  const hasWorkingSubagent = activeSubagents.some((s) => s.status === 'working' || s.status === 'running');
  useEffect(() => {
    if (!hasWorkingSubagent) return undefined;
    const timer = setInterval(() => setTick((t) => t + 1), 1000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, [hasWorkingSubagent]);

  const completions = useMemo(() => {
    if (focusMode !== 'composer' || !inputText) return [];
    if (inputText.startsWith('/')) {
      const skills = controller.skillManager ? controller.skillManager.listCatalog() : [];
      return rankSlashCompletions(inputText, { skills, limit: 50 }).map((it) => ({
        token: it.name,
        desc: it.desc || '',
        shortcut: it.shortcut || '',
        label: `${it.name} — ${it.desc}`,
        requiresArg: Boolean(it.requiresArg),
      }));
    }
    if (/(?:^|\s)@[^\s]*$/.test(inputText)) {
      return rankAtCompletions(inputText, {
        employees: controller.getAllEmployeesFlat(),
        projectRoot: workspaceContext?.project_root || null,
        limit: 20,
      }).map((it) => ({ token: it.token, desc: it.label || '', shortcut: it.kind === 'employee' ? 'emp' : 'file', label: `${it.token} (${it.label})`, requiresArg: false }));
    }
    return [];
  }, [focusMode, inputText, controller, workspaceContext]);

  const safeCompCursor = completions.length > 0 ? Math.min(compCursor, completions.length - 1) : 0;

  const executeLine = async (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return;

    // Si está ocupado y es chat normal, encolar client-side (Queue + Steer)
    const isSlash = line.startsWith('/') && !line.split(/\s/)[0].slice(1).includes('/');
    if ((isBusy || busyRef.current) && !isSlash && !line.startsWith('!')) {
      controller.messageQueue.enqueue(line);
      return;
    }
    if (busyRef.current) return;

    pushStatic('user', `❯ ${line}`, { body: line, sender: wsState.user?.name || 'salem', ts: formatClock() });
    busyRef.current = true;
    setIsBusy(true);
    setLiveStatusText(null);
    controller.messageQueue.beginTurn();
    try {
      const res = await controller.executeInput(line, {
        onStatusUpdate: (stLine) => setLiveStatusText(String(stLine || '')),
      });
      setWsState({ ...controller.state });
      setApprovalMode(controller.permissionEngine.approvalMode);
      setSnap(gateway.getStateSnapshot());
      if (res.report) {
        const pct = extractLocalQuotaPct(res.report);
        if (pct !== null) setLocalQuotaPct(pct);
      }

      if (res.kind === 'exit_requested') {
        pushStatic('info', res.text);
        Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
        return;
      }

      if (res.kind === 'clear_stream') {
        setStaticItems([{ id: `boot_header_${Date.now()}`, kind: 'header', text: formatBootHeader(controller.state) }]);
        return;
      }

      if (res.kind === 'prefill_composer') {
        updateInput(res.prefill || '');
        if (res.text) pushStatic('info', res.text);
        return;
      }

      if (res.kind === 'open_picker' || (res.picker && Array.isArray(res.items) && res.items.length > 0)) {
        if (['cuentas_menu', 'store_detail', 'admin_users', 'plan_menu', 'pausa_menu', 'muse_menu'].includes(res.picker) && res.text) {
          pushStatic('info', res.text);
        }
        setPicker({
          kind: res.picker,
          title: res.pickerTitle || res.text.split('\n')[0],
          items: res.items,
          cursor: 0,
          filter: '',
          meta: res,
        });
        setFocusMode('picker');
        return;
      }

      if (res.message?.text) {
        pushStatic(
          res.message.provisional ? 'provisional' : (res.message.fallback ? 'warn' : 'assistant'),
          `◆ ${res.message.sender}: ${res.message.text}`,
          {
            sender: res.message.sender,
            body: res.message.text,
            provisional: Boolean(res.message.provisional),
            ts: formatClock(res.message.ts),
          }
        );
      } else if (res.text) {
        pushStatic(res.ok === false ? 'error' : 'info', res.text);
      }
    } catch (err) {
      pushStatic('error', `✗ ${err?.message || String(err)}`);
    } finally {
      controller.messageQueue.endTurn();
      busyRef.current = false;
      setIsBusy(false);
      setLiveStatusText(null);
      // Auto-flush FIFO al quedar libre
      const nextQueued = controller.messageQueue.popNextForIdle();
      if (nextQueued) {
        setTimeout(() => { executeLine(nextQueued.text).catch(() => {}); }, 0);
      }
    }
  };

  const pendingApprovals = (snap.pending_approvals || []).filter(
    (a) => !a?.expires_at || Date.parse(a.expires_at) > Date.now()
  );
  const topApproval = pendingApprovals[0] || null;

  const filteredPickerItems = useMemo(() => {
    if (!picker) return [];
    const q = String(picker.filter || '').trim().toLowerCase();
    if (!q) return picker.items;
    return picker.items.filter((it) => {
      const hay = `${it.label || ''} ${it.meta || ''} ${it.summary || ''} ${it.id || ''}`.toLowerCase();
      return hay.includes(q);
    });
  }, [picker]);

  const safePickerCursor = filteredPickerItems.length > 0
    ? Math.max(0, Math.min(picker?.cursor || 0, filteredPickerItems.length - 1))
    : 0;

  useInput((input, key) => {
    const ch = String(input || '');
    const lower = ch.toLowerCase();

    if (gateMode !== 'none') {
      if (key.ctrl && lower === 'c') {
        authAbortRef.current?.abort();
        Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
        return;
      }
      if (gateMode === 'login_required' && (key.return || lower === 'r')) {
        startLoginFlow();
        return;
      }
      if (gateMode === 'connect_required' && (key.return || lower === 'r')) {
        startConnectFlow();
        return;
      }
      if (gateMode === 'connect_required' && lower === 'l') {
        startLoginFlow();
        return;
      }
      return;
    }

    // Ctrl+C: x1 limpia composer/overlay o cancela turno; x2 cierra limpio
    if (key.ctrl && lower === 'c') {
      if (focusMode !== 'composer') {
        setFocusMode('composer');
        setPicker(null);
        return;
      }
      if (isBusy) {
        const res = controller.messageQueue.cancelTurnFailClosed({ gateway });
        pushStatic('warn', `⛔ Turno cancelado${res.cancelledApprovals.length ? ` (aprobaciones cerradas fail-closed: ${res.cancelledApprovals.join(', ')})` : ''}.`);
        setIsBusy(false);
        return;
      }
      if (inputText.length > 0) {
        updateInput('');
        setCtrlCPending(false);
        return;
      }
      if (!ctrlCPending) {
        setCtrlCPending(true);
        pushStatic('info', 'Presioná Ctrl+C otra vez o escribí /salir para cerrar.');
        return;
      }
      Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
      return;
    }
    setCtrlCPending(false);

    // Shift+Tab: ciclar modo de permiso gobernado (manual → accept-edits → plan)
    if (key.tab && key.shift) {
      const nextMode = controller.permissionEngine.cycleMode();
      setApprovalMode(nextMode);
      pushStatic('info', `Modo de permiso → ${nextMode} (sandbox: ${controller.permissionEngine.sandboxMode})`);
      return;
    }

    // Ctrl+G: saltar/enfocar aprobación pendiente (atajo seguro en tmux/SSH/macOS, I-04)
    if (key.ctrl && lower === 'g') {
      if (pendingApprovals.length > 0) {
        setFocusMode(focusMode === 'approval' ? 'composer' : 'approval');
        setApprovalExpanded(false);
      } else {
        pushStatic('info', 'Sin aprobaciones pendientes.');
      }
      return;
    }

    // Ctrl+K: búsqueda global (/buscar )
    if (key.ctrl && lower === 'k') {
      setFocusMode('composer');
      setPicker(null);
      updateInput('/buscar ');
      return;
    }

    // Ctrl+S: enfocar franja de subagentes para drill-down (↓/Enter) o detener (k)
    if (key.ctrl && lower === 's') {
      if (activeSubagents.length > 0) {
        setSubCursor(0);
        setFocusMode(focusMode === 'subagents' ? 'composer' : 'subagents');
      } else {
        pushStatic('info', 'Sin subagentes activos.');
      }
      return;
    }

    // Ctrl+O: overlay compacto de diagnóstico / logs recientes
    if (key.ctrl && lower === 'o') {
      setFocusMode(focusMode === 'overlay' ? 'composer' : 'overlay');
      return;
    }

    // --- FOCO EN TARJETA DE APROBACIÓN (aquí SÍ existen teclas 1/2/3/y/n/e) ---
    if (focusMode === 'approval') {
      if (key.escape || !topApproval) {
        setFocusMode('composer');
        return;
      }
      if (lower === 'e') {
        setApprovalExpanded((prev) => !prev);
        return;
      }
      if (lower === '1' || lower === 'y' || key.return) {
        const targetTaskId = topApproval.target_task_id || topApproval.task_id || null;
        gateway.decideApproval(topApproval.id, 'approve', { actor: 'tui_approval_card', targetTaskId });
        if (apiClient?.decideApproval) {
          apiClient.decideApproval(topApproval.id, 'approve', { channel: 'terminal', targetTaskId }).catch(() => {});
        }
        pushStatic('info', `✓ Aprobado [${topApproval.id}]${topApproval.subagent_title ? ` → hijo ${targetTaskId}` : ''}`);
        setSnap(gateway.getStateSnapshot());
        setFocusMode('composer');
        return;
      }
      if (lower === '2') {
        controller.permissionEngine.rememberSessionApproval({
          policyName: topApproval.policy_name || topApproval.action,
          phase: topApproval.phase || 'tool_call',
          scopeRoot: topApproval.scope_root || workspaceContext?.project_root || '*',
        });
        const targetTaskId = topApproval.target_task_id || topApproval.task_id || null;
        gateway.decideApproval(topApproval.id, 'approve', { actor: 'tui_session_cache', targetTaskId });
        pushStatic('info', `✓ Aprobado + recordado en sesión (${topApproval.policy_name || topApproval.action}::${topApproval.phase || 'tool_call'})`);
        setSnap(gateway.getStateSnapshot());
        setFocusMode('composer');
        return;
      }
      if (lower === '3' || lower === 'n') {
        const targetTaskId = topApproval.target_task_id || topApproval.task_id || null;
        gateway.decideApproval(topApproval.id, 'deny', { actor: 'tui_approval_card', targetTaskId });
        if (apiClient?.decideApproval) {
          apiClient.decideApproval(topApproval.id, 'deny', { channel: 'terminal', targetTaskId }).catch(() => {});
        }
        pushStatic('warn', `✕ Rechazado [${topApproval.id}]`);
        setSnap(gateway.getStateSnapshot());
        setFocusMode('composer');
        return;
      }
      return;
    }

    // --- FOCO EN PICKER INLINE CON FILTRO AL TECLEAR + ↑/↓ + PageUp/PageDown + Ctrl+N/P ---
    if (focusMode === 'picker' && picker) {
      if (key.escape) {
        setPicker(null);
        setFocusMode('composer');
        return;
      }
      const isUp = key.upArrow || (key.ctrl && lower === 'p');
      const isDown = key.downArrow || (key.ctrl && lower === 'n');
      if (isUp && filteredPickerItems.length > 0) {
        setPicker((p) => (p ? { ...p, cursor: (safePickerCursor - 1 + filteredPickerItems.length) % filteredPickerItems.length } : null));
        return;
      }
      if (isDown && filteredPickerItems.length > 0) {
        setPicker((p) => (p ? { ...p, cursor: (safePickerCursor + 1) % filteredPickerItems.length } : null));
        return;
      }
      if (key.pageUp && filteredPickerItems.length > 0) {
        setPicker((p) => (p ? { ...p, cursor: Math.max(0, safePickerCursor - MAX_PICKER_ROWS) } : null));
        return;
      }
      if (key.pageDown && filteredPickerItems.length > 0) {
        setPicker((p) => (p ? { ...p, cursor: Math.min(filteredPickerItems.length - 1, safePickerCursor + MAX_PICKER_ROWS) } : null));
        return;
      }
      if (key.return) {
        const chosen = filteredPickerItems[safePickerCursor];
        const kind = picker.kind;
        const pickerMeta = picker.meta || {};
        setPicker(null);
        setFocusMode('composer');
        if (!chosen) return;
        if (kind === 'company') {
          if (chosen.id === '__create_company__') {
            updateInput('/company nueva "');
            pushStatic('info', 'Escribí el nombre de la nueva empresa (ej: /company nueva "Mi Empresa" "Sofía") y presioná Enter.');
          } else {
            executeLine(`/company ${chosen.id}`).catch(() => {});
          }
        } else if (kind === 'mascota') {
          if (chosen.id === 'create') {
            updateInput('/mascota empresa "');
            pushStatic('info', 'Escribí: /mascota empresa "<NombreEmpresa>" "<NombreEmpleado>" y presioná Enter.');
          } else if (chosen.id === 'set_trusted') {
            executeLine('/empleados').catch(() => {});
          } else {
            executeLine('/mascota help').catch(() => {});
          }
        } else if (kind === 'cuentas_menu') {
          const accs = Array.isArray(pickerMeta.accounts) ? pickerMeta.accounts : [];
          if (chosen.id === 'connect_auto') {
            executeLine('/cuentas conectar auto').catch(() => {});
          } else if (chosen.id === 'connect_manual') {
            updateInput('/cuentas conectar ');
            pushStatic('info', 'Escribí el nombre o ruta del perfil agy (ej: /cuentas conectar mi_perfil) y presioná Enter.');
          } else if (chosen.id === 'refresh') {
            executeLine('/cuentas refrescar').catch(() => {});
          } else if (chosen.id === 'activate') {
            setPicker({
              kind: 'cuentas_select',
              title: 'Elegí la cuenta activa',
              items: accs.map((a) => ({
                id: a.label || a.id,
                label: `${a.is_active ? '★ ' : ''}${a.provider}:${a.label || a.id}`,
                meta: a.health_status || 'healthy',
              })),
              cursor: 0,
              filter: '',
            });
            setFocusMode('picker');
          } else if (chosen.id === 'remove') {
            setPicker({
              kind: 'cuentas_remove',
              title: 'Elegí la cuenta a quitar del pool',
              items: accs.map((a) => ({
                id: a.label || a.id,
                label: `${a.provider}:${a.label || a.id}`,
                meta: a.is_active ? 'activa' : (a.health_status || 'ok'),
              })),
              cursor: 0,
              filter: '',
            });
            setFocusMode('picker');
          } else if (chosen.id === 'toggle_policy') {
            const cur = pickerMeta.report?.failover_policy || 'auto';
            executeLine(`/cuentas modo ${cur === 'ask' ? 'auto' : 'pedir'}`).catch(() => {});
          } else if (chosen.id === 'clear_cooldown') {
            executeLine('/cuentas limpiar').catch(() => {});
          }
        } else if (kind === 'cuentas_select') {
          executeLine(`/cuentas activar ${chosen.id}`).catch(() => {});
        } else if (kind === 'cuentas_remove') {
          executeLine(`/cuentas quitar ${chosen.id}`).catch(() => {});
        } else if (kind === 'plan_menu') {
          if (chosen.id === 'on') executeLine('/plan on').catch(() => {});
          else if (chosen.id === 'off') executeLine('/plan off').catch(() => {});
          else if (chosen.id === 'ask') {
            updateInput('/plan ');
            pushStatic('info', 'Escribí tu pregunta después de /plan y presioná Enter.');
          } else if (chosen.id === 'explain') {
            pushStatic('info', 'Modo Plan bloquea ediciones de archivos y comandos shell para que el empleado analice y arme un plan paso a paso antes de cambiar nada. Activá con /plan on y salí con /plan off.');
          }
        } else if (kind === 'pausa_menu') {
          if (chosen.id === 'on') executeLine('/pausa on').catch(() => {});
          else if (chosen.id === 'off') executeLine('/pausa off').catch(() => {});
          else if (chosen.id === 'explain') {
            pushStatic('info', 'Pausa global detiene el despacho de tareas nuevas y agentes en Web y Terminal al instante (útil ante una corrida inesperada). No borra mensajes, archivos ni cuentas; volvés con /pausa off.');
          }
        } else if (kind === 'muse_menu') {
          if (chosen.id === 'invite') {
            updateInput('/muse invitar "');
            pushStatic('info', 'Escribí el nombre de tu agente Muse y presioná Enter (ej: /muse invitar "Mi Muse").');
          } else if (chosen.id === 'status') {
            executeLine('/muse estado').catch(() => {});
          } else if (chosen.id === 'confirm') {
            updateInput('/muse confirmar ');
            pushStatic('info', 'Escribí: /muse confirmar <binding_id> <HUELLA_DEL_AGENTE>');
          } else if (chosen.id === 'revoke') {
            updateInput('/muse revocar ');
            pushStatic('info', 'Escribí: /muse revocar <binding_id> (mata el token al instante).');
          } else if (chosen.id === 'explain') {
            pushStatic('info', 'Sin Muse Code ni API paga y sin tokens que copiar: 1) /muse invitar te da un comando para la VM de tu agente, 2) el agente genera su propia clave y muestra su huella, 3) /muse confirmar <id> <huella> lo activa (MCP remoto, lease 20–30s, fencing creciente, 3 relojes y vocero provisional agy si está dormido).');
          }
        } else if (kind === 'admin_menu') {
          executeLine(`/admin ${chosen.id}`).catch(() => {});
        } else if (kind === 'admin_users') {
          const [action, uid] = String(chosen.id || '').split(':');
          if (action === 'approve' && uid) executeLine(`/admin aprobar ${uid}`).catch(() => {});
          else if (action === 'reject' && uid) executeLine(`/admin rechazar ${uid}`).catch(() => {});
        } else if (kind === 'store_list') {
          executeLine(`/find-skills ver ${chosen.id}`).catch(() => {});
        } else if (kind === 'store_detail') {
          if (chosen.id === 'back_search') {
            executeLine('/find-skills').catch(() => {});
          } else if (String(chosen.id).startsWith('view_md:')) {
            const md = String(pickerMeta.skillMd || '').trim();
            pushStatic('info', md ? md.slice(0, 4000) : 'Esta skill no incluyó vista previa de SKILL.md.');
          } else if (String(chosen.id).startsWith('install:')) {
            const [, scope, slug] = String(chosen.id).split(':');
            executeLine(`/find-skills instalar ${slug} ${scope}`).catch(() => {});
          }
        } else if (kind === 'model') executeLine(`/model ${chosen.id}`).catch(() => {});
        else if (kind === 'approvals') setFocusMode('approval');
        else if (kind === 'employees') executeLine(`/empleados ${chosen.id}`).catch(() => {});
        else if (kind === 'diff') executeLine(`/diff ${chosen.id}`).catch(() => {});
        else if (kind === 'resume') executeLine(`/resume ${chosen.id}`).catch(() => {});
        return;
      }
      if (key.backspace || key.delete) {
        setPicker((p) => (p ? { ...p, filter: p.filter.slice(0, -1), cursor: 0 } : null));
        return;
      }
      if (ch && !key.ctrl && !key.meta) {
        setPicker((p) => (p ? { ...p, filter: p.filter + ch, cursor: 0 } : null));
      }
      return;
    }

    // --- FOCO EN FRANJA DE SUBAGENTES (↑/↓ seleccionar, Enter/↓ drill-down, k detener, Esc salir) ---
    if (focusMode === 'subagents') {
      if (key.escape || activeSubagents.length === 0) {
        setFocusMode('composer');
        return;
      }
      if (key.upArrow) {
        setSubCursor((i) => (i - 1 + activeSubagents.length) % activeSubagents.length);
        return;
      }
      if (key.downArrow) {
        setSubCursor((i) => (i + 1) % activeSubagents.length);
        return;
      }
      if (key.return) {
        const sel = activeSubagents[subCursor];
        if (sel) {
          setInspectedSubId(sel.id);
          setFocusMode('subagent_view');
        }
        return;
      }
      if (lower === 'k') {
        const sel = activeSubagents[subCursor];
        if (sel?.task_id) {
          executeLine(`/tareas detener ${sel.task_id}`).catch(() => {});
        }
        setFocusMode('composer');
        return;
      }
      return;
    }

    // --- VISTA DRILL-DOWN DE SUBAGENTE (← / Esc vuelve al chat raíz) ---
    if (focusMode === 'subagent_view' || focusMode === 'overlay') {
      if (key.escape || key.leftArrow) {
        setInspectedSubId(null);
        setFocusMode('composer');
      }
      return;
    }

    // --- MODO COMPOSER (0 hotkeys de letras sueltas — escribir español 100% libre) ---
    if (key.escape) {
      if (isBusy) {
        const res = controller.messageQueue.cancelTurnFailClosed({ gateway });
        pushStatic('warn', `⛔ Cancelado (Esc)${res.cancelledApprovals.length ? ` · aprobaciones cerradas: ${res.cancelledApprovals.length}` : ''}`);
        setIsBusy(false);
      } else if (inputText) {
        updateInput('');
      }
      return;
    }

    if ((key.downArrow || (key.ctrl && lower === 'n')) && completions.length > 0) {
      setCompCursor((safeCompCursor + 1) % completions.length);
      return;
    }

    if ((key.upArrow || (key.ctrl && lower === 'p')) && completions.length > 0) {
      setCompCursor((safeCompCursor - 1 + completions.length) % completions.length);
      return;
    }

    if (key.pageDown && completions.length > 0) {
      setCompCursor(Math.min(completions.length - 1, safeCompCursor + MAX_COMPLETION_ROWS));
      return;
    }

    if (key.pageUp && completions.length > 0) {
      setCompCursor(Math.max(0, safeCompCursor - MAX_COMPLETION_ROWS));
      return;
    }

    if (key.tab && completions.length > 0) {
      const sel = completions[safeCompCursor] || completions[0];
      if (inputText.startsWith('/')) {
        updateInput(`${sel.token} `);
      } else {
        updateInput(inputText.replace(/@[^\s]*$/, `${sel.token} `));
      }
      return;
    }

    // Flecha arriba con cola encolada y composer vacío → extrae último mensaje encolado para editar
    if (key.upArrow && inputText.length === 0 && queueItems.length > 0) {
      const pulled = controller.messageQueue.pullForEdit();
      if (pulled) updateInput(pulled.text);
      return;
    }

    if (key.return) {
      const rawTrim = inputText.trim();
      if (rawTrim.startsWith('/') && !/\s/.test(rawTrim) && !rawTrim.slice(1).includes('/') && completions.length > 0) {
        const sel = completions[safeCompCursor] || completions[0];
        const exactTyped = rawTrim.toLowerCase() === sel.token.toLowerCase();
        if (!exactTyped) {
          if (sel.requiresArg) {
            updateInput(`${sel.token} `);
          } else {
            updateInput('');
            executeLine(sel.token).catch((err) => pushStatic('error', `✗ ${err.message}`));
          }
          return;
        }
        if (sel.requiresArg) {
          updateInput(`${sel.token} `);
          return;
        }
      }
      updateInput('');
      if (rawTrim) {
        executeLine(rawTrim).catch((err) => pushStatic('error', `✗ ${err.message}`));
      }
      return;
    }

    if (key.backspace || key.delete) {
      updateInput(inputText.slice(0, -1));
      return;
    }

    if (ch && !key.ctrl && !key.meta) {
      updateInput(inputText + ch);
    }
  });

  // Datos compactos para cabecera y statusline Propuesta Visual A
  const conn = snap.connection || {};
  const accounts = snap.accounts || [];
  const activeCo = wsState.active_company;
  const trusted = wsState.trusted_employee;
  const companyLabel = activeCo ? `${activeCo.name}${activeCo.is_default ? '★' : ''}` : (conn.company || 'INAGATE');
  const trustedName = trusted?.name || 'sin-confianza';
  const trustedModel = trusted?.model_key || 'default';
  const trustedTag = trusted
    ? `${trusted.name}(${shortModelTag(trusted.model_key)}/${trusted.model_key || 'def'})`
    : '⚠sin-confianza';
  const dirLabel = workspaceContext?.display_path || '.';
  const branchName = workspaceContext?.git_branch || '';
  const branchTag = branchName ? `[${branchName}]` : '';
  const connKind = snap.paused ? 'paused' : ((conn.status || 'local') === 'connected' ? 'connected' : 'local');
  const wsStatus = snap.paused ? '▪PAUSA' : `●${connKind === 'connected' ? 'WS' : (conn.status || 'local')}`;
  const billTag = billingSummaryTag(accounts);
  const isBangInput = inputText.startsWith('!') && !inputText.startsWith('!!');
  const isSlashInput = inputText.startsWith('/') && !inputText.slice(1).includes('/');
  const ruleLine = '─'.repeat(Math.min(safeCols, 160));
  const useRichColor = !noColor && safeCols >= 72;
  const cardMarginL = !noColor && safeCols >= 72 ? 2 : 0;
  const cardWidth = Math.min(Math.max(safeCols - cardMarginL - 2, 32), 92);

  const inspectedSub = inspectedSubId ? (snap.subagents || []).find((s) => s.id === inspectedSubId) : null;

  const renderBrandHeader = (item) => {
    if (!useRichColor) {
      return h(Text, { color: c(T.violet), dimColor: noColor ? true : false, wrap: 'truncate-end' }, item.text);
    }
    const initials = String(trustedName || 'S').slice(0, 1).toUpperCase();
    const statusLabel = connKind === 'paused' ? 'pausado' : (connKind === 'connected' ? 'connected' : (conn.status || 'local'));
    const statusColor = connKind === 'paused' ? T.warn : (connKind === 'connected' ? T.lime : T.muted);
    const museB = wsState.muse_binding;
    const isMuseTrusted = Boolean(trusted && /^muse/i.test(String(trusted.model_key || '')));
    let empBadge = trusted ? '✓ confiable' : '⚠ sin-confianza';
    let empColor = trusted ? T.lime : T.warn;
    if (trusted && isMuseTrusted) {
      if (museB?.status === 'active' && museB.presence_state === 'working') {
        empBadge = '◐ Muse trabajando';
        empColor = T.violet;
      } else if (museB?.status === 'active' && museB.presence_state === 'awake') {
        empBadge = museB.sticky_active ? '✓ Muse despierto (sticky)' : '✓ Muse despierto';
        empColor = T.lime;
      } else if (museB?.status === 'active') {
        empBadge = '☾ Muse dormido (prov.)';
        empColor = T.warn;
      } else {
        empBadge = '○ Muse sin vincular';
        empColor = T.warn;
      }
    }
    const rightGap = safeCols >= 92 ? 2 : 1;
    const showModelCol = safeCols >= 106;
    const modelBudget = showModelCol ? (20 + rightGap) : 0;
    const availCols = Math.max(40, safeCols - 11 - 16 - rightGap - modelBudget - 2);
    const brandColW = Math.min(36, Math.max(22, Math.floor(availCols * 0.50)));
    const empColW = Math.min(32, Math.max(18, availCols - brandColW));
    const brandMax = Math.max(8, brandColW - 10);
    const dirMax = branchName ? Math.max(6, Math.floor((brandColW - 3) * 0.55)) : brandColW;
    const branchMax = branchName ? Math.max(4, brandColW - 3 - dirMax) : 0;
    const empIndent = empColW >= 29 ? '    ' : '  ';
    const empNameMax = Math.max(8, empColW - 4);
    const empBadgeMax = Math.max(12, empColW - empIndent.length);
    const empHintText = empColW >= 25 ? '    /company · /empleados' : fitText(`${empIndent}/company · /emp`, empColW);
    return h(
      Box,
      { flexDirection: 'column', width: safeCols },
      h(
        Box,
        { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', width: safeCols },
        h(
          Box,
          { flexDirection: 'row', alignItems: 'center', gap: 1, flexShrink: 0 },
          h(
            Box,
            { flexDirection: 'column', width: 10, flexShrink: 0 },
            INAGATE_PORTAL_LOGO_ROWS.map((row, ry) =>
              h(Text, { key: `logo_${ry}`, wrap: 'truncate-end' }, row.map((pair, cx) => renderPortalLogoCell(pair, `l_${ry}_${cx}`)))
            )
          ),
          h(
            Box,
            { flexDirection: 'column', flexShrink: 0 },
            h(Text, { wrap: 'truncate-end' }, h(Text, { color: T.bone, bold: true }, 'INAGATE'), h(Text, { color: T.dim }, ' · '), h(Text, { color: T.violet, bold: true }, fitText(companyLabel, brandMax))),
            h(Text, { color: T.dim, wrap: 'truncate-end' }, fitText('GOVERNED AI · TERMINAL', brandColW)),
            h(Text, { wrap: 'truncate-end' }, h(Text, { color: T.muted }, fitText(dirLabel, dirMax)), branchName ? h(Text, { color: T.violet }, ` ↳ ${fitText(branchName, branchMax)}`) : null)
          )
        ),
        h(
          Box,
          { flexDirection: 'row', alignItems: 'center', gap: rightGap, flexShrink: 0 },
          h(
            Box,
            { flexDirection: 'column', flexShrink: 0 },
            h(Text, { wrap: 'truncate-end' }, h(Text, { backgroundColor: T.surfaceAlt, color: T.violet, bold: true }, ` ${initials} `), h(Text, { color: T.bone, bold: true }, ` ${fitText(trustedName, empNameMax)}`)),
            h(Text, { color: empColor, wrap: 'truncate-end' }, `${empIndent}${fitText(empBadge, empBadgeMax)}`),
            h(Text, { color: T.dim, wrap: 'truncate-end' }, empHintText)
          ),
          showModelCol
            ? h(
              Box,
              { flexDirection: 'column', flexShrink: 0 },
              h(Text, { color: T.dim, wrap: 'truncate-end' }, 'model'),
              h(Text, { wrap: 'truncate-end' }, h(Text, { color: T.violet }, '● '), h(Text, { color: T.bone, bold: true }, fitText(trustedModel, 16)), h(Text, { color: T.dim }, ' ▾')),
              h(Text, { color: T.dim, wrap: 'truncate-end' }, '/model · S+Tab')
            )
            : null,
          h(
            Box,
            { flexDirection: 'column', alignItems: 'flex-end', flexShrink: 0 },
            h(Text, { wrap: 'truncate-end' }, h(Text, { color: T.dim }, `v${APP_VERSION} `), h(Text, { color: T.muted }, 'agy-style')),
            h(Text, { wrap: 'truncate-end' }, h(Text, { color: statusColor }, fitText(`● ${statusLabel}`, 16))),
            h(Text, { color: T.violet, wrap: 'truncate-end' }, '/help')
          )
        )
      ),
      h(Text, { color: T.violetRule, wrap: 'truncate-end' }, ruleLine)
    );
  };

  const renderStyledAssistantLine = (line, idx) => {
    const t = line.trimStart();
    if (/^✓/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.lime }, t));
    if (/^◐/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.violet }, t));
    if (/^◆/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.violet }, t));
    if (/^diff\s+/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetCore }, '▌  '), h(Text, { color: T.violet, bold: true }, 'diff '), h(Text, { color: T.bone }, t.slice(5)));
    if (/^\+[^+]/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.lime }, t));
    if (/^-[^-]/.test(t)) return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.danger }, t));
    return h(Text, { key: `al_${idx}`, wrap: 'wrap' }, h(Text, { color: T.violetRule }, '▌  '), h(Text, { color: T.bone }, line));
  };

  if (gateMode !== 'none') {
    return h(
      Box,
      { flexDirection: 'column', width: '100%' },
      h(
        Text,
        { color: c(T.violet), bold: true, wrap: 'truncate-end' },
        gateMode === 'connect_required' || gateMode === 'connecting'
          ? `◆ INAGATE v2 · Conexión requerida (${activeBridgeUrl})`
          : `◆ INAGATE v2 · Login requerido (${activeBridgeUrl})`
      ),
      loginPrompt
        ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { color: c(T.warn), wrap: 'wrap' }, loginPrompt.message || 'Abrí la URL e ingresá este código para conectar:'),
          h(Text, { color: c(T.violet), bold: true, wrap: 'truncate-end' }, `  URL:    ${loginPrompt.url}`),
          h(Text, { color: c(T.limeBright), bold: true, wrap: 'truncate-end' }, `  CÓDIGO: ${loginPrompt.code}`),
          h(Text, { color: c(T.dim), dimColor: noColor }, 'Esperando aprobación y conexión al Bridge… [Ctrl+C] Cancelar')
        )
        : null,
      gateMode === 'logging_in' && !loginPrompt
        ? h(Text, { color: c(T.muted), dimColor: noColor }, `Iniciando flujo de login en ${activeBridgeUrl}…`)
        : null,
      gateMode === 'connecting'
        ? h(Text, { color: c(T.muted), dimColor: noColor }, `Conectando y cargando empresas desde ${activeBridgeUrl}…`)
        : null,
      gateError
        ? h(Text, { color: c(T.danger), wrap: 'wrap' }, `✗ ${gateError}`)
        : null,
      gateMode === 'login_required'
        ? h(Text, { color: c(T.lime) }, '[Enter] Iniciar login · [Ctrl+C] Salir')
        : null,
      gateMode === 'connect_required'
        ? h(Text, { color: c(T.warn) }, '[Enter] Reintentar conexión · [l] Iniciar login · [Ctrl+C] Salir')
        : null
    );
  }

  const renderPropuestaACard = ({ headerLeft, headerRight, rows, emptyText, hasMoreAbove = 0, hasMoreBelow = 0 }) => {
    const outerW = Math.max(30, Math.min(cardWidth, safeCols - cardMarginL));
    const framed = !noColor;
    const innerW = framed ? Math.max(26, outerW - 2) : outerW;
    const maxHeaderAvail = Math.max(4, innerW - 3);
    const safeLeft = fitText(headerLeft, Math.min(headerLeft.length, Math.max(8, Math.floor(maxHeaderAvail * 0.55))));
    const safeRight = fitText(headerRight, Math.max(0, maxHeaderAvail - safeLeft.length));
    const padHeader = Math.max(1, innerW - safeLeft.length - safeRight.length - 2);
    const scrollHint = (hasMoreAbove > 0 || hasMoreBelow > 0)
      ? `${hasMoreAbove > 0 ? `▲ ${hasMoreAbove} arriba` : ''}${hasMoreAbove > 0 && hasMoreBelow > 0 ? ' · ' : ''}${hasMoreBelow > 0 ? `▼ ${hasMoreBelow} abajo` : ''}`
      : '';
    return h(
      Box,
      { flexDirection: 'column', marginLeft: cardMarginL, width: outerW },
      framed ? h(Text, { color: T.violetBorder, wrap: 'truncate-end' }, `╭${'─'.repeat(innerW)}╮`) : null,
      h(
        Text,
        { wrap: 'truncate-end' },
        framed ? h(Text, { color: T.violetBorder }, '│') : null,
        h(
          Text,
          { backgroundColor: bg(T.surface) },
          h(Text, { color: c(T.muted), bold: true }, ` ${safeLeft}`),
          h(Text, { color: c(T.dim) }, ' '.repeat(padHeader)),
          safeRight ? h(Text, { color: c(T.dim) }, `${safeRight} `) : null
        ),
        framed ? h(Text, { color: T.violetBorder }, '│') : null
      ),
      rows.length === 0
        ? h(
          Text,
          { wrap: 'truncate-end' },
          framed ? h(Text, { color: T.violetBorder }, '│') : null,
          h(Text, { backgroundColor: bg(T.surface), color: c(T.dim) }, padRight(`  ${emptyText || '(sin coincidencias)'}`, innerW)),
          framed ? h(Text, { color: T.violetBorder }, '│') : null
        )
        : rows.map((row) => {
          const sel = Boolean(row.selected);
          const rowBg = sel ? bg(T.selectedBg) : bg(T.surface);
          const prefix = sel ? '▸ ' : (row.bullet ? '• ' : '  ');
          const badgeRaw = String(row.badge || '').trim();
          const badgeColW = badgeRaw ? Math.min(badgeRaw.length, 8) : 0;
          const badgeTotal = badgeColW > 0 ? badgeColW + 1 : 0;
          const availMid = Math.max(6, innerW - 2 - 1 - badgeTotal - 1);
          const tokenColW = Math.min(row.tokenWidth || 15, Math.max(6, Math.floor(availMid * 0.5)));
          const descMax = Math.max(0, availMid - tokenColW);
          const tok = padRight(fitText(row.token, tokenColW), tokenColW);
          const desc = descMax > 0 ? padRight(fitText(row.desc || '', descMax), descMax) : '';
          const right = badgeColW > 0 ? padLeft(fitText(badgeRaw, badgeColW), badgeColW) : '';
          return h(
            Text,
            { key: row.key, wrap: 'truncate-end' },
            framed ? h(Text, { color: T.violetBorder }, '│') : null,
            h(
              Text,
              { backgroundColor: rowBg },
              h(Text, { color: sel ? c(T.limeBright) : c(row.bullet ? T.violetCore : T.dim), bold: sel }, prefix),
              h(Text, { color: sel ? c(T.bone) : c(T.violet), bold: true }, tok),
              descMax > 0 ? h(Text, { color: sel ? c(T.bone) : c(T.muted) }, ` ${desc}`) : null,
              badgeColW > 0 ? h(Text, { color: sel ? c(T.violetSoft) : c(T.dim) }, ` ${right}`) : null,
              h(Text, null, ' ')
            ),
            framed ? h(Text, { color: T.violetBorder }, '│') : null
          );
        }),
      scrollHint
        ? h(
          Text,
          { wrap: 'truncate-end' },
          framed ? h(Text, { color: T.violetBorder }, '│') : null,
          h(Text, { backgroundColor: bg(T.surface), color: c(T.dim) }, padRight(`  ${scrollHint} (↑/↓ o PgUp/PgDn)`, innerW)),
          framed ? h(Text, { color: T.violetBorder }, '│') : null
        )
        : null,
      framed ? h(Text, { color: T.violetBorder, wrap: 'truncate-end' }, `╰${'─'.repeat(innerW)}╯`) : null
    );
  };

  return h(
    Box,
    { flexDirection: 'column', width: safeCols },

    // 1. STREAM <Static> — historial completo con estética Propuesta Visual A (scrollback nativo)
    h(Static, { items: staticItems }, (item) => {
      if (item.kind === 'header') {
        return h(Box, { key: item.id, flexDirection: 'column' }, renderBrandHeader(item));
      }
      if (item.kind === 'user' && !noColor && item.body) {
        return h(
          Box,
          { key: item.id, flexDirection: 'column', marginTop: 1 },
          h(Text, { wrap: 'truncate-end' }, h(Text, { color: T.lime, bold: true }, `› ${item.sender || 'salem'}`), item.ts ? h(Text, { color: T.dim }, `  ${item.ts}`) : null),
          h(Text, { color: T.bone, wrap: 'wrap' }, `  ${item.body}`)
        );
      }
      if (item.kind === 'provisional' && !noColor && item.body) {
        const bodyLines = String(item.body).split(/\r?\n/);
        return h(
          Box,
          { key: item.id, flexDirection: 'column', marginTop: 1 },
          h(
            Text,
            { wrap: 'truncate-end' },
            h(Text, { color: T.warn }, '▌ '),
            h(Text, { color: T.warn, bold: true }, `☾ ${item.sender || '[VOCERO PROVISIONAL · agy — Muse dormido]'}`),
            item.ts ? h(Text, { color: T.dim }, `  ${item.ts}`) : null
          ),
          bodyLines.map((ln, idx) => h(Text, { key: `pl_${idx}`, wrap: 'wrap' }, h(Text, { color: T.warn }, '▌  '), h(Text, { color: T.bone }, ln)))
        );
      }
      if (item.kind === 'assistant' && !noColor && item.body) {
        const bodyLines = String(item.body).split(/\r?\n/);
        return h(
          Box,
          { key: item.id, flexDirection: 'column', marginTop: 1 },
          h(
            Text,
            { wrap: 'truncate-end' },
            h(Text, { color: T.violetCore }, '▌ '),
            h(Text, { color: T.violet }, '◆ '),
            h(Text, { color: T.violet, bold: true }, item.sender || trustedName),
            item.ts ? h(Text, { color: T.dim }, `  ${item.ts}`) : null
          ),
          bodyLines.map((ln, idx) => renderStyledAssistantLine(ln, idx))
        );
      }
      const colorMap = {
        user: c(T.lime),
        assistant: c(T.bone),
        provisional: c(T.warn),
        handoff: c(T.violet),
        warn: c(T.warn),
        error: c(T.danger),
        info: c(T.muted),
      };
      return h(
        Box,
        { key: item.id, flexDirection: 'column' },
        h(Text, {
          color: colorMap[item.kind],
          dimColor: noColor && item.kind === 'info',
          wrap: 'wrap',
        }, item.text)
      );
    }),

    // 2. ZONA VIVA CONDICIONAL (0 líneas por cada bloque vacío — R-COMPACTO)

    // 2a. Franja de subagentes activos (0 líneas si idle; máx 3 filas + `+N`, 0 logs crudos)
    activeSubagents.length > 0
      ? h(
        Box,
        { flexDirection: 'column' },
        activeSubagents.slice(0, MAX_LIVE_SUBAGENTS).map((s, idx) => {
          const focused = focusMode === 'subagents' && idx === subCursor;
          const mTag = s.model_tag ? `[${s.model_tag}]` : '';
          const wt = s.worktree ? ` · ${s.worktree}` : '';
          const el = formatElapsed(s.started_at, s.finished_at);
          return h(
            Text,
            {
              key: s.id,
              color: focused ? c(T.limeBright) : (s.status === 'waiting_approval' ? c(T.warn) : c(T.violet)),
              backgroundColor: focused ? bg(T.selectedBg) : undefined,
              bold: focused,
              wrap: 'truncate-end',
            },
            `${focused ? '▸ ' : '  '}${subagentGlyph(s.status)} ${s.name}${mTag} · ${s.step || s.status}${wt} · ${el}`
          );
        }),
        activeSubagents.length > MAX_LIVE_SUBAGENTS
          ? h(Text, { color: c(T.dim), dimColor: noColor }, `  +${activeSubagents.length - MAX_LIVE_SUBAGENTS} en curso (Ctrl+S enfocar)`)
          : null
      )
      : null,

    // 2b. Drill-down compacto de subagente (solo en focusMode === 'subagent_view')
    focusMode === 'subagent_view' && inspectedSub
      ? h(
        Box,
        { flexDirection: 'column' },
        h(
          Text,
          { color: c(T.violet), bold: true, wrap: 'truncate-end' },
          `▸ Subagente ${inspectedSub.name} [${inspectedSub.status}] · tarea=${inspectedSub.task_id || '-'} · ←/Esc volver · /logs ${inspectedSub.task_id || inspectedSub.id}`
        ),
        h(Text, { color: c(T.dim), dimColor: noColor, wrap: 'truncate-end' }, `  Paso: ${inspectedSub.step || '-'} · worktree=${inspectedSub.worktree || 'inherit'}`)
      )
      : null,

    // 2c. Overlay compacto Ctrl+O (diagnóstico / logs recientes)
    focusMode === 'overlay'
      ? h(
        Box,
        { flexDirection: 'column' },
        h(Text, { color: c(T.violet), bold: true }, `▸ Diagnóstico / Eventos recientes (${(snap.logs || []).length}) — Esc cerrar`),
        (snap.logs || []).slice(-5).map((l) =>
          h(Text, { key: l.id, color: c(T.muted), dimColor: noColor, wrap: 'truncate-end' }, `  [${l.level}] ${l.message}`)
        )
      )
      : null,

    // 2d. Aprobación pendiente (0 líneas si no hay; 1 línea alerta o tarjeta estilo Propuesta A al pulsar Ctrl+G)
    topApproval
      ? (focusMode === 'approval'
        ? h(
          Box,
          { flexDirection: 'column' },
          h(
            Text,
            { color: c(T.warn), bold: true, wrap: 'truncate-end' },
            `${!noColor ? '▌ ' : ''}⚡ [${topApproval.id}]${topApproval.subagent_title ? ` [Subagente: ${topApproval.subagent_title}]` : ''} ${topApproval.employee}: ${topApproval.summary}`
          ),
          topApproval.diff_preview
            ? (approvalExpanded ? topApproval.diff_preview.fullLines : topApproval.diff_preview.lines).slice(0, approvalExpanded ? 60 : 18).map((dl, idx) =>
              h(
                Text,
                {
                  key: `dl_${idx}`,
                  color: dl.kind === 'add' ? c(T.lime) : (dl.kind === 'del' ? c(T.danger) : (dl.kind === 'hunk' ? c(T.violet) : c(T.dim))),
                  dimColor: noColor && dl.kind === 'ctx',
                  wrap: 'truncate-end',
                },
                `${!noColor ? '▌ ' : ''}${dl.text}`
              )
            )
            : null,
          h(
            Text,
            { wrap: 'truncate-end' },
            h(Text, { backgroundColor: bg(T.chipLimeBg), color: c(T.limeBright), bold: true }, noColor ? '  [1/y] Sí' : ' [1/y] Sí '),
            h(Text, { color: c(T.dim) }, ` · [2] Sí sesión (${topApproval.policy_name || topApproval.action}) · `),
            h(Text, { color: c(T.danger) }, '[3/n] No'),
            topApproval.diff_preview?.truncated ? h(Text, { color: c(T.muted) }, ' · [e] Expandir') : null,
            h(Text, { color: c(T.dim) }, ' · Esc')
          )
        )
        : h(
          Text,
          { color: c(T.warn), wrap: 'truncate-end' },
          `⚡ Aprobación (${pendingApprovals.length})${topApproval.subagent_title ? ` [${topApproval.subagent_title}]` : ''}: ${topApproval.employee} · ${topApproval.summary} [Ctrl+G revisar]`
        ))
      : null,

    // 2e. Aviso discreto de actualización disponible (0 líneas si no hay)
    updateNotice
      ? h(Text, { color: c(T.lime), wrap: 'truncate-end' }, `↑ ${updateNotice}`)
      : null,

    // 2e2. Indicador mientras el empleado responde en vivo (0 líneas en reposo)
    isBusy
      ? h(Text, { color: c(T.violet), wrap: 'truncate-end' }, `◐ ${liveStatusText || `${trustedName} pensando…`} [Esc cancelar]`)
      : null,

    // 2f. Cola client-side editable (0 líneas si vacía)
    queueItems.length > 0
      ? h(Text, { color: c(T.violet), dimColor: noColor, wrap: 'truncate-end' }, `⏱ Cola(${queueItems.length}): "${queueItems[0].text}" [↑ editar]`)
      : null,

    // 2g. Picker inline estilo Propuesta Visual A (0 líneas si cerrado; ≤ 7 filas)
    focusMode === 'picker' && picker
      ? (() => {
        const total = filteredPickerItems.length;
        const startIdx = Math.max(0, Math.min(safePickerCursor - Math.floor(MAX_PICKER_ROWS / 2), Math.max(0, total - MAX_PICKER_ROWS)));
        const visible = filteredPickerItems.slice(startIdx, startIdx + MAX_PICKER_ROWS);
        const scrollInfo = total > MAX_PICKER_ROWS ? ` [${startIdx + 1}-${startIdx + visible.length}/${total}]` : '';
        const headerLeft = `${picker.title}${picker.filter ? ` [filtro: ${picker.filter}]` : ''}`;
        const headerRight = `↑↓ PgUp/Dn · enter elegir · esc cerrar${scrollInfo}`;
        return renderPropuestaACard({
          headerLeft: fitText(headerLeft, Math.max(16, cardWidth - headerRight.length - 4)),
          headerRight,
          emptyText: '(sin coincidencias)',
          hasMoreAbove: startIdx,
          hasMoreBelow: Math.max(0, total - (startIdx + visible.length)),
          rows: visible.map((it, idx) => {
            const realIdx = startIdx + idx;
            return {
              key: it.id || String(realIdx),
              selected: realIdx === safePickerCursor,
              bullet: realIdx === 0,
              token: it.label || it.summary,
              tokenWidth: Math.min(34, Math.max(18, Math.floor(cardWidth * 0.44))),
              desc: it.meta || '',
              badge: it.badge || '',
            };
          }),
        });
      })()
      : null,

    // 2h. Menú de comandos `/` o `@` estilo Propuesta Visual A (0 líneas si cerrado; ≤ 7 filas)
    completions.length > 0
      ? (() => {
        const total = completions.length;
        const startIdx = Math.max(0, Math.min(safeCompCursor - Math.floor(MAX_COMPLETION_ROWS / 2), Math.max(0, total - MAX_COMPLETION_ROWS)));
        const visible = completions.slice(startIdx, startIdx + MAX_COMPLETION_ROWS);
        const scrollTag = total > MAX_COMPLETION_ROWS ? ` [${startIdx + 1}-${startIdx + visible.length}/${total}]` : '';
        return renderPropuestaACard({
          headerLeft: inputText.startsWith('/') ? 'commands' : 'menciones @',
          headerRight: `↑/↓ elegir · Tab completar · Enter aceptar${scrollTag}`,
          hasMoreAbove: startIdx,
          hasMoreBelow: Math.max(0, total - (startIdx + visible.length)),
          rows: visible.map((comp, idx) => {
            const realIdx = startIdx + idx;
            return {
              key: comp.token,
              selected: realIdx === safeCompCursor,
              bullet: comp.token === '/plan' || comp.token === '/cuentas' || comp.token === '/find-skills',
              token: comp.token,
              tokenWidth: 14,
              desc: comp.desc || comp.label,
              badge: comp.shortcut || '',
            };
          }),
        });
      })()
      : null,

    // 3. CHROME FIJO EN REPOSO = EXACTAMENTE 3 LÍNEAS (R-COMPACTO §2.0)
    // Línea 1: separador sutil violeta
    h(Text, { color: c(T.violetRule), dimColor: noColor, wrap: 'truncate-end' }, ruleLine),
    // Línea 2: composer estilo Propuesta A (lima para chat/shell, violeta para `/`)
    h(
      Text,
      { wrap: 'truncate-end' },
      h(Text, { color: isBangInput ? c(T.limeBright) : (isSlashInput ? c(T.violet) : (wsState.fallback_mode ? c(T.warn) : c(T.lime))), bold: !noColor }, noColor ? '❯ ' : '› '),
      h(Text, { color: c(T.bone) }, inputText),
      h(Text, { color: isSlashInput ? c(T.bone) : c(T.limeBright) }, noColor ? '▌' : '█'),
      inputText.length === 0 && wsState.fallback_mode
        ? h(Text, { color: c(T.warn) }, ' (sin confianza: /mascota)')
        : (inputText.length === 0 && !noColor ? h(Text, { color: T.dim }, ' Escribí un mensaje o / para comandos') : null)
    ),
    // Línea 3: statusline Propuesta Visual A (empresa · carpeta · modo · cuota · estado)
    noColor
      ? h(
        Text,
        { dimColor: true, wrap: 'truncate-end' },
        `${companyLabel} · ${trustedTag} · ${dirLabel}${branchTag} · ${approvalMode} · ${wsStatus} · ${billTag}`
      )
      : (() => {
        const modeColor = approvalMode === 'plan' || approvalMode === 'accept-edits' ? T.lime : T.muted;
        const connColor = connKind === 'paused' ? T.warn : (connKind === 'connected' ? T.lime : T.muted);
        const quotaBar = localQuotaPct !== null ? renderQuotaBarSegments(localQuotaPct, 8) : null;
        return h(
          Box,
          { flexDirection: 'row', justifyContent: 'space-between', width: safeCols },
          h(
            Text,
            { wrap: 'truncate-end' },
            cols >= 104 ? h(Text, null, h(Text, { color: T.violet }, '▪'), h(Text, { color: T.lime }, '▪ '), h(Text, { color: T.bone, bold: true }, 'INAGATE'), h(Text, { color: T.violetRule }, '  ')) : null,
            h(Text, { color: T.violet, bold: true }, companyLabel),
            h(Text, { color: T.violetRule }, ' · '),
            h(Text, { color: T.muted }, dirLabel),
            branchName ? h(Text, { color: T.violet }, ` ↳ ${branchName}`) : null,
            h(Text, { color: T.violetRule }, ' · '),
            h(Text, { color: T.dim }, 'modo '),
            h(Text, { color: modeColor, bold: approvalMode !== 'manual' }, `${approvalMode}`),
            h(Text, { color: T.violetRule }, ' · '),
            quotaBar
              ? h(
                Text,
                null,
                h(Text, { color: T.dim }, 'cuota '),
                h(Text, { color: T.violetMid }, quotaBar.violetFill),
                h(Text, { color: T.limeBright }, quotaBar.limeTip),
                h(Text, { color: T.violetRule }, quotaBar.rest),
                h(Text, { color: T.bone, bold: true }, ` ${quotaBar.pct}%`),
                h(Text, { color: T.dim }, ` ${billTag}`)
              )
              : h(
                Text,
                null,
                h(Text, { color: T.dim }, 'cuota '),
                h(Text, { color: billTag.startsWith('api') ? T.warn : T.lime }, billTag)
              )
          ),
          h(Text, { color: connColor, wrap: 'truncate-end' }, ` ${wsStatus}`)
        );
      })()
  );
}

export function launchTerminalTui(props) {
  return render(h(FunctionalTerminalApp, props));
}
