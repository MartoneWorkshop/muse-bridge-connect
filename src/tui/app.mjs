/**
 * src/tui/app.mjs — Terminal rediseñada estilo `agy` en Ink (React en terminal) (T8 Rediseñada · 2026-12-18).
 *
 * Diseño aprobado por Martone:
 *   1. Chat único con el Empleado de Confianza de la empresa activa (sin duplicar Chat/Scope).
 *   2. Barra de estado compacta: empresa (★ predeterminada), empleado de confianza (o fallback claro),
 *      modelo activo, estado de conexión WS v2, cuentas y pausa global.
 *   3. Sección de trabajo en vivo aparte del chat: indicador por subagente/tarea SIN volcado de logs.
 *   4. Aprobaciones interrumpen limpiamente sobre el composer (1 tecla [y]/[n]) + bandeja `/aprobar` individual.
 *   5. Selectores interactivos estilo `agy` (`/company`, `/model`, `/empleados`, `/aprobar`) con ↑/↓ + Enter + Esc.
 *   6. Fallback claro sin delegación cuando la empresa no tiene empleado de confianza (prioriza `/mascota`).
 */

import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';
import { TerminalSessionController } from '../cli/slash-commands.mjs';
import { FunctionalTerminalApp, launchTerminalTui } from './terminal-app.mjs';

export { FunctionalTerminalApp, launchTerminalTui };

const h = React.createElement;

function statusColor(status) {
  switch (status) {
    case 'connected':
    case 'online':
    case 'running':
    case 'healthy':
    case 'completed':
    case 'approved':
      return 'green';
    case 'cooldown':
    case 'pairing':
    case 'reconnecting':
    case 'pending':
    case 'paused':
      return 'yellow';
    case 'quota_exhausted':
    case 'auth_error':
    case 'failed':
    case 'denied':
    case 'cancelled':
    case 'disconnected':
    case 'offline':
    case 'revoked':
      return 'red';
    default:
      return 'cyan';
  }
}

function subagentGlyph(status) {
  if (status === 'running') return '◐';
  if (status === 'completed') return '✓';
  if (status === 'paused' || status === 'pending') return '⏸';
  if (status === 'failed' || status === 'cancelled') return '✕';
  return '●';
}

export function GatewayTuiApp({
  gateway,
  sessionController = null,
  workspace = null,
  bridgeClient = null,
  authRequired = false,
  onPair = null,
  onReconnect = null,
  onDoctor = null,
  onQuit = null,
  initialBanner = null,
} = {}) {
  const { exit } = useApp();
  const mustAuth = Boolean(authRequired || workspace?.auth_required);
  const controller = useMemo(
    () => sessionController || new TerminalSessionController({ workspace: mustAuth ? { auth_required: true } : (workspace || {}), gateway, bridgeClient }),
    [sessionController, workspace, gateway, bridgeClient, mustAuth]
  );

  const [snap, setSnap] = useState(() => gateway.getStateSnapshot());
  const [wsState, setWsState] = useState(() => ({ ...controller.state }));
  const [messages, setMessages] = useState(() => [...controller.messages]);
  const [inputText, setInputText] = useState('');
  const [picker, setPicker] = useState(null); // { kind, title, items, cursor }
  const [notice, setNotice] = useState(
    initialBanner || 'Chat con empleado de confianza · /company · /model · /empleados · /aprobar · /help'
  );

  useEffect(() => {
    const refresh = () => setSnap(gateway.getStateSnapshot());
    gateway.events.on('event', refresh);
    gateway.events.on('log', refresh);
    const pool = gateway.accountPool;
    if (pool?.events) {
      pool.events.on('account_cooldown', refresh);
      pool.events.on('account_recovered', refresh);
      pool.events.on('account_failover', refresh);
    }
    const ticker = setInterval(refresh, 1000);
    ticker.unref?.();
    return () => {
      clearInterval(ticker);
      gateway.events.off('event', refresh);
      gateway.events.off('log', refresh);
      if (pool?.events) {
        pool.events.off('account_cooldown', refresh);
        pool.events.off('account_recovered', refresh);
        pool.events.off('account_failover', refresh);
      }
    };
  }, [gateway]);

  const submitCommandOrChat = async (rawLine) => {
    const res = await controller.executeInput(rawLine);
    setWsState({ ...controller.state });
    setMessages([...controller.messages]);
    setSnap(gateway.getStateSnapshot());
    if (res.kind === 'open_picker' || (res.picker && Array.isArray(res.items) && res.items.length > 0)) {
      setPicker({ kind: res.picker, title: res.text, items: res.items, cursor: 0 });
      setNotice(`Selector /${res.picker}: ↑/↓ navegar · Enter elegir · Esc cerrar`);
    } else if (res.text) {
      setNotice(String(res.text).split('\n')[0]);
    }
  };

  useInput((input, key) => {
    // 1. Ctrl+C siempre sale limpio
    if (key.ctrl && String(input || '').toLowerCase() === 'c') {
      setNotice('Cerrando Gateway limpiamente…');
      Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
      return;
    }

    if (mustAuth || wsState.auth_required) {
      if (!key.ctrl && !key.meta && String(input || '').toLowerCase() === 'q') {
        Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
      }
      return;
    }

    // 2. Modo selector interactivo estilo `agy` (/company, /model, /empleados, /aprobar)
    if (picker) {
      if (key.escape) {
        setPicker(null);
        setNotice('Selector cerrado.');
        return;
      }
      if (key.upArrow) {
        setPicker((p) => (p ? { ...p, cursor: (p.cursor - 1 + p.items.length) % p.items.length } : null));
        return;
      }
      if (key.downArrow) {
        setPicker((p) => (p ? { ...p, cursor: (p.cursor + 1) % p.items.length } : null));
        return;
      }
      if (key.return) {
        const chosen = picker.items[picker.cursor];
        const kind = picker.kind;
        setPicker(null);
        if (!chosen) return;
        if (kind === 'company') submitCommandOrChat(`/company ${chosen.id}`).catch(() => {});
        else if (kind === 'model') submitCommandOrChat(`/model ${chosen.id}`).catch(() => {});
        else if (kind === 'approvals') submitCommandOrChat(`/aprobar ver ${chosen.id}`).catch(() => {});
        else if (kind === 'employees') submitCommandOrChat(`/empleados ${chosen.id}`).catch(() => {});
        return;
      }
      return;
    }

    // 3. Ctrl+K → búsqueda rápida
    if (key.ctrl && String(input || '').toLowerCase() === 'k') {
      setInputText('/buscar ');
      return;
    }

    // 4. Enter → enviar comando `/` o chat
    if (key.return) {
      const line = inputText.trim();
      setInputText('');
      if (line) {
        submitCommandOrChat(line).catch((err) => setNotice(`Error: ${err.message}`));
      }
      return;
    }

    // 5. Backspace / Delete editando composer
    if (key.backspace || key.delete) {
      setInputText((prev) => prev.slice(0, -1));
      return;
    }

    // 6. Atajos de 1 tecla SOLO cuando el composer está vacío (compatibilidad T7 + aprobación instantánea)
    if (inputText.length === 0 && !key.ctrl && !key.meta) {
      const ch = String(input || '').toLowerCase();
      if (ch === 'q') {
        setNotice('Cerrando Gateway limpiamente…');
        Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => exit());
        return;
      }
      if (ch === 'y' || ch === 'n') {
        const pending = snap.pending_approvals || [];
        if (pending.length > 0) {
          const top = pending[0];
          const decision = ch === 'y' ? 'approve' : 'deny';
          gateway.decideApproval(top.id, decision, { actor: 'tui_1key' });
          setNotice(`Aprobación ${top.id} → ${decision === 'approve' ? 'APROBADA' : 'RECHAZADA'} (1 tecla)`);
          setSnap(gateway.getStateSnapshot());
          return;
        }
      }
      if (ch === 'a') {
        const pool = gateway.accountPool;
        if (pool) {
          const accounts = pool.getSnapshot();
          const cooled = accounts.find((acc) => acc.health_status === 'cooldown' || acc.health_status === 'quota_exhausted');
          if (cooled) {
            pool.clearCooldown(cooled.id);
            gateway.addLog('info', `Cuenta '${cooled.label}' restaurada manualmente a healthy.`);
            setNotice(`Cuenta '${cooled.label}' restaurada a healthy.`);
          } else {
            setNotice(`Pool activo: ${accounts.length} cuenta(s) saludables.`);
          }
          setSnap(gateway.getStateSnapshot());
          return;
        }
      }
      if (ch === 'p') {
        submitCommandOrChat('/pausa').catch(() => {});
        return;
      }
      if (ch === 'r' && typeof onReconnect === 'function') {
        Promise.resolve(onReconnect()).then(() => setNotice('Reconexión completada.')).catch((err) => setNotice(err.message));
        return;
      }
      if (ch === 'd' && typeof onDoctor === 'function') {
        Promise.resolve(onDoctor()).then((rep) => setNotice(rep?.ok ? 'Doctor OK.' : 'Doctor detectó alertas.')).catch((err) => setNotice(err.message));
        return;
      }
      if (ch === 'c' && typeof onPair === 'function') {
        Promise.resolve(onPair()).then((m) => m && setNotice(String(m))).catch((err) => setNotice(err.message));
        return;
      }
    }

    // 7. Texto normal al composer (incluye `/` para comandos)
    if (input && !key.ctrl && !key.meta) {
      setInputText((prev) => prev + input);
    }
  });

  const conn = snap.connection || {};
  const accounts = snap.accounts || [];
  const subagents = snap.subagents || [];
  const tasks = (snap.tasks || []).filter((t) => t.status === 'running').slice(-4);
  const approvals = snap.pending_approvals || [];
  const activeCompany = wsState.active_company;
  const trusted = wsState.trusted_employee;
  const companyLabel = activeCompany
    ? `${activeCompany.name}${activeCompany.is_default ? '★' : ''}`
    : `${conn.company || 'INAGATE'}/${conn.project || 'default'}`;
  const trustedLabel = trusted ? `${trusted.name} (${trusted.model_key || 'default'})` : '⚠ Sin confianza (fallback)';

  if (mustAuth || wsState.auth_required) {
    return h(
      Box,
      { flexDirection: 'column', width: '100%' },
      h(Text, { bold: true, color: 'cyan' }, 'INAGATE GATEWAY v2 · Login requerido'),
      h(Text, { color: 'yellow' }, 'Sin sesión activa. Ejecutá `inagate login` o iniciá `inagate` para conectar antes de ver empresas u opciones.'),
      h(Text, { dimColor: true }, '[q] / [Ctrl+C] Salir')
    );
  }

  return h(
    Box,
    { flexDirection: 'column', width: '100%' },

    // 1. Barra de estado compacta estilo `agy`
    h(
      Box,
      { borderStyle: 'round', borderColor: snap.paused ? 'yellow' : 'cyan', paddingX: 1, justifyContent: 'space-between' },
      h(Text, { bold: true, color: 'cyan', wrap: 'truncate-end' }, `INAGATE GATEWAY v2 · ${companyLabel} · ${trustedLabel}`),
      h(
        Text,
        { color: statusColor(snap.paused ? 'paused' : (conn.status || snap.status)) },
        `${snap.paused ? '⏸ PAUSADO' : `● ${(conn.status || snap.status || 'online').toUpperCase()}`} · Ctas:${accounts.length}`
      )
    ),

    // 2. Sección aparte de Trabajo en Vivo (indicador por subagente/tarea, SIN volcado de logs)
    h(
      Box,
      { flexDirection: 'column', borderStyle: 'single', borderColor: 'blue', paddingX: 1 },
      h(
        Box,
        { justifyContent: 'space-between' },
        h(Text, { bold: true, color: 'blue' }, `Trabajo en vivo (${subagents.length || tasks.length}) — sin logs`),
        h(
          Text,
          { dimColor: true },
          accounts.length > 0
            ? accounts.slice(0, 3).map((a) => `${a.label}:${a.health_status === 'healthy' ? 'OK' : 'CD'}`).join(' · ')
            : 'sin cuentas'
        )
      ),
      subagents.length > 0
        ? subagents.slice(0, 4).map((s) =>
          h(
            Text,
            { key: s.id, color: statusColor(s.status), wrap: 'truncate-end' },
            `${subagentGlyph(s.status)} ${s.name}: ${s.step || s.status}`
          )
        )
        : (tasks.length > 0
          ? tasks.map((t) =>
            h(Text, { key: t.id, color: statusColor(t.status), wrap: 'truncate-end' }, `◐ ${t.id}: ${t.title}`)
          )
          : h(Text, { dimColor: true }, 'Sin subagentes activos · Chat libre con empleado de confianza'))
    ),

    // 3. Chat único con Empleado de Confianza (o aviso de Fallback claro sin delegación)
    h(
      Box,
      { flexDirection: 'column', borderStyle: 'single', borderColor: wsState.fallback_mode ? 'yellow' : 'gray', paddingX: 1 },
      wsState.fallback_mode
        ? h(Text, { color: 'yellow', wrap: 'truncate-end' }, '⚠ Sin empleado de confianza (sin delegación) · Usá /mascota o /empleados confianza')
        : null,
      messages.length === 0
        ? h(Text, { dimColor: true }, trusted ? `Chat con ${trusted.name} · Escribí un mensaje o /help` : 'Escribí un mensaje o /company /model /empleados /mascota')
        : messages.slice(-4).map((m) =>
          h(
            Text,
            { key: m.id, color: m.role === 'user' ? 'cyan' : (m.fallback ? 'yellow' : 'white'), wrap: 'truncate-end' },
            `${m.sender}: ${m.text.replace(/\n/g, ' ')}`
          )
        )
    ),

    // 4. Selector interactivo estilo `agy` (/company, /model, /empleados, /aprobar)
    picker
      ? h(
        Box,
        { flexDirection: 'column', borderStyle: 'double', borderColor: 'magenta', paddingX: 1 },
        h(Text, { bold: true, color: 'magenta' }, picker.title),
        picker.items.slice(0, 6).map((it, idx) =>
          h(
            Text,
            { key: it.id || String(idx), color: idx === picker.cursor ? 'cyan' : 'white', bold: idx === picker.cursor },
            `${idx === picker.cursor ? '❯ ' : '  '}${it.label || it.summary}${it.meta ? ` (${it.meta})` : ''}`
          )
        )
      )
      : null,

    // 5. Interrupción de Aprobación en el chat (1 tecla [y]/[n] + bandeja individual /aprobar)
    approvals.length > 0
      ? h(
        Box,
        { flexDirection: 'column', borderStyle: 'single', borderColor: 'yellow', paddingX: 1 },
        h(Text, { bold: true, color: 'yellow' }, `⚡ Aprobación pendiente (${approvals.length}) — interrumpe en chat`),
        h(Text, { color: 'yellow', wrap: 'truncate-end' }, `▶ [${approvals[0].id}] ${approvals[0].employee}: ${approvals[0].summary}`),
        h(Text, { color: 'yellow', bold: true }, '  [y] Aprobar · [n] Rechazar · /aprobar bandeja')
      )
      : null,

    // 6. Composer + aviso vivo
    h(
      Box,
      { flexDirection: 'column', paddingX: 1 },
      h(Text, { color: 'green' }, `❯ ${inputText}▌`),
      h(Text, { color: 'cyan', wrap: 'truncate-end' }, notice),
      h(Text, { dimColor: true, wrap: 'truncate-end' }, '/company · /model · /empleados · /aprobar · /mascota · /pausa · [q] Salir')
    )
  );
}

export function launchInkTui(opts = {}) {
  return render(h(GatewayTuiApp, opts));
}
