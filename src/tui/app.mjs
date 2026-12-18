/**
 * src/tui/app.mjs — TUI interactiva en Ink (React en terminal) para INAGATE Gateway Local (Paso 075).
 *
 * Decisión arquitectónica de Martone (2026-12-18): TUI Ink (React en terminal) con:
 *   - Panel vivo (conexión/empresa/proyecto, pool de cuentas, tareas activas, log en vivo).
 *   - Aprobaciones en 1 tecla (`[y]` aprobar / `[n]` rechazar).
 *   - Gestión de cuentas (`[a]` rotar / limpiar cooldown), emparejamiento (`[c]`),
 *     reconexión (`[r]`), diagnóstico rápido (`[d]`) y salida limpia (`[q]`).
 *   - Compatible 80×24 y terminales integradas (Antigravity, VS Code, Cursor).
 *   - Cero transpiler requerido (ESM nativo con React.createElement).
 */

import React, { useEffect, useState } from 'react';
import { Box, Text, render, useApp, useInput } from 'ink';

const h = React.createElement;

function statusColor(status) {
  switch (status) {
    case 'connected':
    case 'running':
    case 'healthy':
    case 'completed':
    case 'approved':
      return 'green';
    case 'cooldown':
    case 'pairing':
    case 'pending':
      return 'yellow';
    case 'quota_exhausted':
    case 'auth_error':
    case 'failed':
    case 'denied':
    case 'disconnected':
      return 'red';
    default:
      return 'cyan';
  }
}

function formatCooldown(ms) {
  if (!ms || ms <= 0) return 'OK';
  const sec = Math.ceil(ms / 1000);
  return sec >= 60 ? `CD ${Math.ceil(sec / 60)}m` : `CD ${sec}s`;
}

export function GatewayTuiApp({
  gateway,
  onPair = null,
  onReconnect = null,
  onDoctor = null,
  onQuit = null,
  initialBanner = null,
} = {}) {
  const { exit } = useApp();
  const [snap, setSnap] = useState(() => gateway.getStateSnapshot());
  const [notice, setNotice] = useState(initialBanner || 'Gateway listo · [y]/[n] aprobaciones · [q] salir');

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

  useInput((input, key) => {
    const ch = String(input || '').toLowerCase();
    if (ch === 'q' || (key.ctrl && ch === 'c')) {
      setNotice('Cerrando Gateway limpiamente…');
      Promise.resolve(typeof onQuit === 'function' ? onQuit() : gateway.stop()).finally(() => {
        exit();
      });
      return;
    }

    if (ch === 'y' || ch === 'n') {
      const pending = snap.pending_approvals || [];
      if (pending.length === 0) {
        setNotice('Sin aprobaciones pendientes.');
        return;
      }
      const top = pending[0];
      const decision = ch === 'y' ? 'approve' : 'deny';
      gateway.decideApproval(top.id, decision, { actor: 'tui_1key' });
      setNotice(`Aprobación ${top.id} → ${decision === 'approve' ? 'APROBADA' : 'RECHAZADA'} (1 tecla)`);
      setSnap(gateway.getStateSnapshot());
      return;
    }

    if (ch === 'a') {
      const pool = gateway.accountPool;
      if (!pool) {
        setNotice('Sin pool de cuentas configurado.');
        return;
      }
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

    if (ch === 'c') {
      if (typeof onPair === 'function') {
        setNotice('Iniciando Device Flow…');
        Promise.resolve(onPair()).then((msg) => {
          if (msg) setNotice(String(msg));
          setSnap(gateway.getStateSnapshot());
        }).catch((err) => setNotice(`Error pairing: ${err.message}`));
      } else {
        setNotice('Ejecutá `inagate login` para emparejar dispositivo vía Device Flow.');
      }
      return;
    }

    if (ch === 'r') {
      if (typeof onReconnect === 'function') {
        setNotice('Reconectando…');
        Promise.resolve(onReconnect()).then(() => {
          setNotice('Reconexión completada.');
          setSnap(gateway.getStateSnapshot());
        }).catch((err) => setNotice(`Error reconexión: ${err.message}`));
      } else {
        gateway.setConnectionState({ status: 'connected' });
        setNotice('Estado refrescado.');
      }
      return;
    }

    if (ch === 'd') {
      if (typeof onDoctor === 'function') {
        setNotice('Ejecutando doctor…');
        Promise.resolve(onDoctor()).then((rep) => {
          setNotice(rep?.ok ? 'Doctor OK (todos los checks críticos verdes).' : 'Doctor detectó alertas — revisar logs.');
          setSnap(gateway.getStateSnapshot());
        }).catch((err) => setNotice(`Doctor error: ${err.message}`));
      } else {
        setNotice('Ejecutá `inagate doctor` para reporte completo.');
      }
    }
  });

  const conn = snap.connection || {};
  const accounts = snap.accounts || [];
  const tasks = (snap.tasks || []).slice(-5);
  const approvals = snap.pending_approvals || [];
  const logs = (snap.logs || []).slice(-5);

  return h(
    Box,
    { flexDirection: 'column', width: '100%' },
    // 1. Header / Conexión
    h(
      Box,
      { borderStyle: 'round', borderColor: 'cyan', paddingX: 1, justifyContent: 'space-between' },
      h(
        Text,
        { bold: true, color: 'cyan' },
        `INAGATE GATEWAY v2 · ${conn.company || 'INAGATE'}/${conn.project || 'default'}`
      ),
      h(
        Text,
        { color: statusColor(conn.status || snap.status) },
        `● ${(conn.status || snap.status || 'stopped').toUpperCase()} · ${snap.origin || 'offline'}`
      )
    ),

    // 2. Panel Central (Cuentas a la izquierda, Tareas + Aprobaciones 1 tecla a la derecha)
    h(
      Box,
      { flexDirection: 'row', width: '100%' },
      // Panel Cuentas
      h(
        Box,
        { flexDirection: 'column', width: '48%', borderStyle: 'single', borderColor: 'blue', paddingX: 1 },
        h(Text, { bold: true, color: 'blue' }, `Cuentas (${accounts.length})`),
        accounts.length === 0
          ? h(Text, { dimColor: true }, 'Sin cuentas registradas')
          : accounts.slice(0, 6).map((acc) =>
            h(
              Box,
              { key: acc.id, justifyContent: 'space-between' },
              h(Text, null, `${acc.provider}:${acc.label}`),
              h(
                Text,
                { color: statusColor(acc.health_status) },
                `${acc.health_status === 'healthy' ? 'OK' : formatCooldown(acc.cooldown_remaining_ms)} (${acc.request_count}/${acc.failover_count})`
              )
            )
          )
      ),

      // Panel Tareas y Aprobaciones
      h(
        Box,
        { flexDirection: 'column', width: '52%', borderStyle: 'single', borderColor: approvals.length > 0 ? 'yellow' : 'green', paddingX: 1 },
        h(Text, { bold: true, color: approvals.length > 0 ? 'yellow' : 'green' },
          approvals.length > 0 ? `Aprobaciones Pendientes (${approvals.length}) — [y]/[n]` : `Tareas Activas (${tasks.length})`
        ),
        approvals.length > 0
          ? h(
            Box,
            { flexDirection: 'column', marginBottom: 0 },
            approvals.slice(0, 2).map((apr) =>
              h(
                Box,
                { key: apr.id, flexDirection: 'column' },
                h(Text, { color: 'yellow', wrap: 'truncate-end' }, `▶ [${apr.id}] ${apr.employee}: ${apr.summary}`),
                h(Text, { color: 'yellow', bold: true }, '  [y] Aprobar · [n] Rechazar')
              )
            )
          )
          : null,
        tasks.length === 0
          ? h(Text, { dimColor: true }, 'Sin tareas en ejecución')
          : tasks.map((tsk) =>
            h(
              Box,
              { key: tsk.id, justifyContent: 'space-between' },
              h(Text, null, `${tsk.id}: ${String(tsk.title || '').slice(0, 26)}`),
              h(Text, { color: statusColor(tsk.status) }, tsk.status)
            )
          )
      )
    ),

    // 3. Log en vivo
    h(
      Box,
      { flexDirection: 'column', borderStyle: 'single', borderColor: 'gray', paddingX: 1 },
      h(Text, { bold: true, color: 'gray' }, 'Eventos / Log en vivo'),
      logs.length === 0
        ? h(Text, { dimColor: true }, 'Esperando eventos…')
        : logs.map((entry) =>
          h(
            Text,
            { key: entry.id, color: entry.level === 'error' ? 'red' : (entry.level === 'warn' ? 'yellow' : 'white') },
            `${entry.ts.slice(11, 19)} [${entry.level}] ${entry.message.slice(0, 68)}`
          )
        )
    ),

    // 4. Barra de atajos + aviso vivo (2 líneas compactas seguras para 80x24)
    h(
      Box,
      { flexDirection: 'column', paddingX: 1 },
      h(Text, { color: 'cyan', wrap: 'truncate-end' }, notice),
      h(Text, { dimColor: true, wrap: 'truncate-end' }, '[y/n] Aprobar · [a] Cuentas · [c] Pair · [r] Recon · [d] Doc · [q] Salir')
    )
  );
}

export function launchInkTui({ gateway, onPair, onReconnect, onDoctor, onQuit } = {}) {
  const instance = render(
    h(GatewayTuiApp, { gateway, onPair, onReconnect, onDoctor, onQuit })
  );
  return instance;
}
