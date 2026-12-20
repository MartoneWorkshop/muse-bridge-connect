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

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Static, Text, render, useApp, useInput, useStdout } from 'ink';
import {
  TerminalSessionController,
  rankAtCompletions,
  rankSlashCompletions,
} from '../cli/slash-commands.mjs';
import { formatHandoffLine, shortModelTag } from '../gateway/orchestrator.mjs';

const h = React.createElement;

const MAX_LIVE_SUBAGENTS = 3; // R-COMPACTO §2.0
const MAX_PICKER_ROWS = 7; // R-COMPACTO §2.0 (≤ 6-8 filas)
const MAX_COMPLETION_ROWS = 7;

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
  const cols = Math.max(40, stdout?.columns || 80);

  const c = (color) => (noColor ? undefined : color);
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
  const [updateNotice, setUpdateNotice] = useState(initialUpdateNotice || null);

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

  const pushStatic = (kind, text, extra = {}) => {
    setStaticItems((prev) => [
      ...prev,
      { id: `st_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, kind, text: String(text || ''), ...extra },
    ]);
  };

  // Suscripción a eventos del Gateway y relevos multi-modelo `⇄` (1 línea limpia en <Static>)
  useEffect(() => {
    const refresh = () => {
      const next = gateway.getStateSnapshot();
      setSnap(next);
      for (const hoff of next.handoffs || []) {
        if (!seenHandoffIds.has(hoff.id)) {
          seenHandoffIds.add(hoff.id);
          pushStatic('handoff', formatHandoffLine(hoff));
        }
      }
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
        label: `${it.name} — ${it.desc}`,
        requiresArg: Boolean(it.requiresArg),
      }));
    }
    if (/(?:^|\s)@[^\s]*$/.test(inputText)) {
      return rankAtCompletions(inputText, {
        employees: controller.getAllEmployeesFlat(),
        projectRoot: workspaceContext?.project_root || null,
        limit: 20,
      }).map((it) => ({ token: it.token, label: `${it.token} (${it.label})`, requiresArg: false }));
    }
    return [];
  }, [focusMode, inputText, controller, workspaceContext]);

  const safeCompCursor = completions.length > 0 ? Math.min(compCursor, completions.length - 1) : 0;

  const executeLine = async (rawLine) => {
    const line = String(rawLine || '').trim();
    if (!line) return;

    // Si está ocupado y es chat normal, encolar client-side (Queue + Steer)
    const isSlash = line.startsWith('/') && !line.split(/\s/)[0].slice(1).includes('/');
    if (isBusy && !isSlash && !line.startsWith('!')) {
      controller.messageQueue.enqueue(line);
      return;
    }

    pushStatic('user', `❯ ${line}`);
    setIsBusy(true);
    controller.messageQueue.beginTurn();
    try {
      const res = await controller.executeInput(line);
      setWsState({ ...controller.state });
      setApprovalMode(controller.permissionEngine.approvalMode);
      setSnap(gateway.getStateSnapshot());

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
        if (['cuentas_menu', 'store_detail', 'admin_users', 'plan_menu'].includes(res.picker) && res.text) {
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
        pushStatic(res.message.fallback ? 'warn' : 'assistant', `◆ ${res.message.sender}: ${res.message.text}`);
      } else if (res.text) {
        pushStatic(res.ok === false ? 'error' : 'info', res.text);
      }
    } catch (err) {
      pushStatic('error', `✗ ${err?.message || String(err)}`);
    } finally {
      controller.messageQueue.endTurn();
      setIsBusy(false);
      // Auto-flush FIFO al quedar libre
      const nextQueued = controller.messageQueue.popNextForIdle();
      if (nextQueued) {
        setTimeout(() => { executeLine(nextQueued.text).catch(() => {}); }, 0);
      }
    }
  };

  const pendingApprovals = snap.pending_approvals || [];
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

  // Datos compactos para statusline de 1 línea
  const conn = snap.connection || {};
  const accounts = snap.accounts || [];
  const activeCo = wsState.active_company;
  const trusted = wsState.trusted_employee;
  const companyLabel = activeCo ? `${activeCo.name}${activeCo.is_default ? '★' : ''}` : (conn.company || 'INAGATE');
  const trustedTag = trusted
    ? `${trusted.name}(${shortModelTag(trusted.model_key)}/${trusted.model_key || 'def'})`
    : '⚠sin-confianza';
  const dirLabel = workspaceContext?.display_path || '.';
  const branchTag = workspaceContext?.git_branch ? `[${workspaceContext.git_branch}]` : '';
  const wsStatus = snap.paused ? '⏸PAUSA' : `●${(conn.status || 'local') === 'connected' ? 'WS' : (conn.status || 'local')}`;
  const billTag = billingSummaryTag(accounts);
  const isBangInput = inputText.startsWith('!') && !inputText.startsWith('!!');
  const ruleLine = '─'.repeat(Math.min(cols, 120));

  const inspectedSub = inspectedSubId ? (snap.subagents || []).find((s) => s.id === inspectedSubId) : null;

  if (gateMode !== 'none') {
    return h(
      Box,
      { flexDirection: 'column', width: '100%' },
      h(
        Text,
        { color: c('cyan'), bold: true, wrap: 'truncate-end' },
        gateMode === 'connect_required' || gateMode === 'connecting'
          ? `◆ INAGATE v2 · Conexión requerida (${activeBridgeUrl})`
          : `◆ INAGATE v2 · Login requerido (${activeBridgeUrl})`
      ),
      loginPrompt
        ? h(
          Box,
          { flexDirection: 'column' },
          h(Text, { color: c('yellow'), wrap: 'wrap' }, loginPrompt.message || 'Abrí la URL e ingresá este código para conectar:'),
          h(Text, { color: c('cyan'), bold: true, wrap: 'truncate-end' }, `  URL:    ${loginPrompt.url}`),
          h(Text, { color: c('green'), bold: true, wrap: 'truncate-end' }, `  CÓDIGO: ${loginPrompt.code}`),
          h(Text, { dimColor: true }, 'Esperando aprobación y conexión al Bridge… [Ctrl+C] Cancelar')
        )
        : null,
      gateMode === 'logging_in' && !loginPrompt
        ? h(Text, { dimColor: true }, `Iniciando flujo de login en ${activeBridgeUrl}…`)
        : null,
      gateMode === 'connecting'
        ? h(Text, { dimColor: true }, `Conectando y cargando empresas desde ${activeBridgeUrl}…`)
        : null,
      gateError
        ? h(Text, { color: c('red'), wrap: 'wrap' }, `✗ ${gateError}`)
        : null,
      gateMode === 'login_required'
        ? h(Text, { color: c('green') }, '[Enter] Iniciar login · [Ctrl+C] Salir')
        : null,
      gateMode === 'connect_required'
        ? h(Text, { color: c('yellow') }, '[Enter] Reintentar conexión · [l] Iniciar login · [Ctrl+C] Salir')
        : null
    );
  }

  return h(
    Box,
    { flexDirection: 'column', width: '100%' },

    // 1. STREAM <Static> — historial completo sin cajas ni truncamiento (scrollback nativo)
    h(Static, { items: staticItems }, (item) => {
      const colorMap = {
        header: c('cyan'),
        user: c('cyan'),
        assistant: undefined,
        handoff: c('magenta'),
        warn: c('yellow'),
        error: c('red'),
        info: undefined,
      };
      return h(
        Box,
        { key: item.id, flexDirection: 'column' },
        h(Text, {
          color: colorMap[item.kind],
          dimColor: item.kind === 'header' || item.kind === 'info',
          wrap: item.kind === 'header' ? 'truncate-end' : 'wrap',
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
              color: focused ? c('cyan') : (s.status === 'waiting_approval' ? c('yellow') : c('blue')),
              bold: focused,
              wrap: 'truncate-end',
            },
            `${focused ? '❯ ' : ''}${subagentGlyph(s.status)} ${s.name}${mTag} · ${s.step || s.status}${wt} · ${el}`
          );
        }),
        activeSubagents.length > MAX_LIVE_SUBAGENTS
          ? h(Text, { dimColor: true }, `  +${activeSubagents.length - MAX_LIVE_SUBAGENTS} en curso (Ctrl+S enfocar)`)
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
          { color: c('cyan'), bold: true, wrap: 'truncate-end' },
          `▸ Subagente ${inspectedSub.name} [${inspectedSub.status}] · tarea=${inspectedSub.task_id || '-'} · ←/Esc volver · /logs ${inspectedSub.task_id || inspectedSub.id}`
        ),
        h(Text, { dimColor: true, wrap: 'truncate-end' }, `  Paso: ${inspectedSub.step || '-'} · worktree=${inspectedSub.worktree || 'inherit'}`)
      )
      : null,

    // 2c. Overlay compacto Ctrl+O (diagnóstico / logs recientes)
    focusMode === 'overlay'
      ? h(
        Box,
        { flexDirection: 'column' },
        h(Text, { color: c('magenta'), bold: true }, `▸ Diagnóstico / Eventos recientes (${(snap.logs || []).length}) — Esc cerrar`),
        (snap.logs || []).slice(-5).map((l) =>
          h(Text, { key: l.id, dimColor: true, wrap: 'truncate-end' }, `  [${l.level}] ${l.message}`)
        )
      )
      : null,

    // 2d. Aprobación pendiente (0 líneas si no hay; 1 línea alerta o tarjeta compacta al pulsar Ctrl+G)
    topApproval
      ? (focusMode === 'approval'
        ? h(
          Box,
          { flexDirection: 'column' },
          h(
            Text,
            { color: c('yellow'), bold: true, wrap: 'truncate-end' },
            `⚡ [${topApproval.id}]${topApproval.subagent_title ? ` [Subagente: ${topApproval.subagent_title}]` : ''} ${topApproval.employee}: ${topApproval.summary}`
          ),
          topApproval.diff_preview
            ? (approvalExpanded ? topApproval.diff_preview.fullLines : topApproval.diff_preview.lines).slice(0, approvalExpanded ? 60 : 18).map((dl, idx) =>
              h(
                Text,
                {
                  key: `dl_${idx}`,
                  color: dl.kind === 'add' ? c('green') : (dl.kind === 'del' ? c('red') : (dl.kind === 'hunk' ? c('cyan') : undefined)),
                  dimColor: dl.kind === 'ctx',
                  wrap: 'truncate-end',
                },
                dl.text
              )
            )
            : null,
          h(
            Text,
            { color: c('yellow') },
            `  [1/y] Sí · [2] Sí sesión (${topApproval.policy_name || topApproval.action}) · [3/n] No${topApproval.diff_preview?.truncated ? ' · [e] Expandir' : ''} · Esc`
          )
        )
        : h(
          Text,
          { color: c('yellow'), wrap: 'truncate-end' },
          `⚡ Aprobación (${pendingApprovals.length})${topApproval.subagent_title ? ` [${topApproval.subagent_title}]` : ''}: ${topApproval.employee} · ${topApproval.summary} [Ctrl+G revisar]`
        ))
      : null,

    // 2e. Aviso discreto de actualización disponible (0 líneas si no hay)
    updateNotice
      ? h(Text, { color: c('yellow'), wrap: 'truncate-end' }, `↑ ${updateNotice}`)
      : null,

    // 2e2. Indicador mientras el empleado responde en vivo (0 líneas en reposo)
    isBusy
      ? h(Text, { color: c('cyan'), dimColor: true, wrap: 'truncate-end' }, `⏳ ${trusted?.name || 'INAGATE'} pensando… [Esc cancelar]`)
      : null,

    // 2f. Cola client-side editable (0 líneas si vacía)
    queueItems.length > 0
      ? h(Text, { color: c('cyan'), dimColor: true, wrap: 'truncate-end' }, `⏱ Cola(${queueItems.length}): "${queueItems[0].text}" [↑ editar]`)
      : null,

    // 2g. Picker inline compacto con filtro al teclear y scroll real (0 líneas si cerrado; ≤ 7 filas)
    focusMode === 'picker' && picker
      ? (() => {
        const total = filteredPickerItems.length;
        const startIdx = Math.max(0, Math.min(safePickerCursor - Math.floor(MAX_PICKER_ROWS / 2), Math.max(0, total - MAX_PICKER_ROWS)));
        const visible = filteredPickerItems.slice(startIdx, startIdx + MAX_PICKER_ROWS);
        const scrollInfo = total > MAX_PICKER_ROWS ? ` [${startIdx + 1}-${startIdx + visible.length}/${total}]` : '';
        return h(
          Box,
          { flexDirection: 'column' },
          h(Text, { color: c('magenta'), bold: true, wrap: 'truncate-end' }, `▸ ${picker.title}${picker.filter ? ` [filtro: ${picker.filter}]` : ''}${scrollInfo} (↑/↓ PgUp/Dn Enter Esc)`),
          visible.length === 0
            ? h(Text, { dimColor: true }, '  (sin coincidencias)')
            : visible.map((it, idx) => {
              const realIdx = startIdx + idx;
              const selected = realIdx === safePickerCursor;
              return h(
                Text,
                { key: it.id || String(realIdx), color: selected ? c('cyan') : undefined, bold: selected, wrap: 'truncate-end' },
                `${selected ? '❯ ' : '  '}${it.label || it.summary}${it.meta ? ` (${it.meta})` : ''}`
              );
            })
        );
      })()
      : null,

    // 2g. Autocompletado `/` o `@` en vivo con navegación ↑/↓ + scroll + Enter/Tab estilo agy
    completions.length > 0
      ? (() => {
        const total = completions.length;
        const startIdx = Math.max(0, Math.min(safeCompCursor - Math.floor(MAX_COMPLETION_ROWS / 2), Math.max(0, total - MAX_COMPLETION_ROWS)));
        const visible = completions.slice(startIdx, startIdx + MAX_COMPLETION_ROWS);
        const scrollTag = total > MAX_COMPLETION_ROWS ? ` [${startIdx + 1}-${startIdx + visible.length}/${total}]` : '';
        return h(
          Box,
          { flexDirection: 'column' },
          visible.map((comp, idx) => {
            const realIdx = startIdx + idx;
            const selected = realIdx === safeCompCursor;
            return h(
              Text,
              { key: comp.token, color: selected ? c('cyan') : undefined, bold: selected, dimColor: !selected, wrap: 'truncate-end' },
              `${selected ? '❯ ' : '  '}${comp.label}`
            );
          }),
          h(Text, { dimColor: true, wrap: 'truncate-end' }, `  ↑/↓ elegir · Tab completar · Enter aceptar${scrollTag}`)
        );
      })()
      : null,

    // 3. CHROME FIJO EN REPOSO = EXACTAMENTE 3 LÍNEAS (R-COMPACTO §2.0)
    // Línea 1: separador sutil
    h(Text, { dimColor: true, wrap: 'truncate-end' }, ruleLine),
    // Línea 2: composer limpio (verde en modo `!<cmd>`, aviso fallback inline sin ocupar filas extra)
    h(
      Text,
      { color: isBangInput ? c('green') : (wsState.fallback_mode ? c('yellow') : c('green')), wrap: 'truncate-end' },
      `❯ ${inputText}▌${inputText.length === 0 && wsState.fallback_mode ? ' (sin confianza: /mascota)' : ''}`
    ),
    // Línea 3: statusline ultracompacta de 1 línea
    h(
      Text,
      { dimColor: true, wrap: 'truncate-end' },
      `${companyLabel} · ${trustedTag} · ${dirLabel}${branchTag} · ${approvalMode} · ${wsStatus} · ${billTag}`
    )
  );
}

export function launchTerminalTui(props) {
  return render(h(FunctionalTerminalApp, props));
}
