/**
 * src/gateway/lifecycle.mjs — Ciclo de vida bajo demanda (Paso 066).
 *
 * Regla del plan: CERO autostart del SO por defecto (`systemd`/LaunchAgent solo bajo
 * comando explícito `inagate service install --opt-in`).
 * Maneja archivo de estado `0600` (`~/.inagate/gateway.state.json`), verificación de PID vivo,
 * stop determinístico dejando 0 procesos y 0 sockets huérfanos.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';
import { defaultInagateDir, writeFileAtomic, assertOwnerOnly } from '../credentials/store.mjs';

export { defaultInagateDir };
export const defaultInagateHome = defaultInagateDir;

export function defaultStateFile(inagateDir = defaultInagateDir()) {
  return path.join(inagateDir, 'gateway.state.json');
}

export function defaultIpcPath(inagateDir = defaultInagateDir()) {
  return process.platform === 'win32' ? null : path.join(inagateDir, 'gateway.sock');
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function readGatewayState(stateFile = defaultStateFile()) {
  const st = assertOwnerOnly(stateFile);
  if (!st) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch (err) {
    if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`state read warn: ${err.message}\n`);
    return null;
  }
}

export function writeGatewayState(state, stateFile = defaultStateFile()) {
  writeFileAtomic(stateFile, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 });
}

export function clearGatewayState(stateFile = defaultStateFile()) {
  try { fs.unlinkSync(stateFile); } catch (err) {
    if (err && err.code !== 'ENOENT') throw err;
  }
}

export async function getGatewayStatus({ stateFile = defaultStateFile(), fetchFn = globalThis.fetch } = {}) {
  const state = readGatewayState(stateFile);
  if (!state) {
    return { running: false, stale: false, state: null };
  }
  const alive = isPidAlive(state.pid);
  if (!alive) {
    return { running: false, stale: true, state };
  }
  if (state.origin) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const res = await fetchFn(`${state.origin}/health`, { signal: controller.signal });
        if (res.ok) {
          const health = await res.json();
          return { running: true, stale: false, state, health };
        }
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return { running: alive, stale: false, reachable: false, state, error: err.message };
    }
  }
  return { running: alive, stale: false, state };
}

export async function stopGatewayByState({
  stateFile = defaultStateFile(),
  fetchFn = globalThis.fetch,
  timeoutMs = 3000,
} = {}) {
  const state = readGatewayState(stateFile);
  if (!state) {
    return { stopped: true, alreadyStopped: true };
  }

  // 1. Intento ordenado vía endpoint local /api/shutdown con token de control
  if (state.origin && state.controlToken && isPidAlive(state.pid)) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        await fetchFn(`${state.origin}/api/shutdown`, {
          method: 'POST',
          headers: { 'X-Inagate-Control-Token': state.controlToken },
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      if (process.env.DEBUG_GATEWAY === '1') process.stderr.write(`shutdown http fallback: ${err.message}\n`);
    }
  }

  // 2. Esperar terminación real del PID y escalar a SIGTERM si sigue vivo (y no somos nosotros mismos)
  const deadline = Date.now() + timeoutMs;
  if (state.pid && state.pid !== process.pid && isPidAlive(state.pid)) {
    try { process.kill(state.pid, 'SIGTERM'); } catch (err) {
      if (err && err.code !== 'ESRCH') throw err;
    }
    while (Date.now() < deadline && isPidAlive(state.pid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    if (isPidAlive(state.pid)) {
      try { process.kill(state.pid, 'SIGKILL'); } catch (err) {
        if (err && err.code !== 'ESRCH') throw err;
      }
    }
  }

  // 3. Limpiar socket IPC y archivo de estado
  if (state.ipcPath) {
    try { fs.unlinkSync(state.ipcPath); } catch (err) {
      if (err && err.code !== 'ENOENT' && process.env.DEBUG_GATEWAY === '1') {
        process.stderr.write(`ipc cleanup warn: ${err.message}\n`);
      }
    }
  }
  clearGatewayState(stateFile);
  return { stopped: true, alreadyStopped: false, pid: state.pid };
}

/**
 * Generador explícito opt-in de servicio del SO (Paso 066).
 * Rechaza ejecución sin `optIn === true`. Nunca se invoca automáticamente al instalar o arrancar.
 */
export function buildOptInServiceSpec({
  optIn = false,
  platform = process.platform,
  nodeBin = process.execPath,
  cliScript = path.resolve(new URL('../../bin/inagate.mjs', import.meta.url).pathname),
  homeDir = os.homedir(),
} = {}) {
  if (optIn !== true) {
    throw new GatewayError(
      ERROR_CODES.UNSUPPORTED_OPTION,
      'La instalación de servicio del SO es estrictamente opt-in: pase --opt-in explícitamente.',
      { status: 400 }
    );
  }
  if (platform === 'darwin') {
    const filePath = path.join(homeDir, 'Library', 'LaunchAgents', 'com.inagate.gateway.plist');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.inagate.gateway</string>
  <key>ProgramArguments</key><array><string>${nodeBin}</string><string>${cliScript}</string><string>start</string><string>--plain</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
</dict></plist>
`;
    return { platform: 'darwin', filePath, content };
  }
  const filePath = path.join(homeDir, '.config', 'systemd', 'user', 'inagate-gateway.service');
  const content = `[Unit]
Description=INAGATE Local Gateway (opt-in)
After=network-online.target

[Service]
Type=simple
ExecStart=${nodeBin} ${cliScript} start --plain
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
`;
  return { platform: 'linux', filePath, content };
}
