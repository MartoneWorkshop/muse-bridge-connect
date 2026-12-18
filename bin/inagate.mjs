#!/usr/bin/env node
/**
 * bin/inagate.mjs — CLI principal de INAGATE Bridge Connect v2 (Pasos 065-077).
 *
 * Comandos:
 *   inagate start [--plain] [--json] [--host 127.0.0.1] [--port 0] [--bridge-url URL] [--no-ipc]
 *   inagate stop
 *   inagate status [--json]
 *   inagate login [--bridge-url URL] [--label NAME]
 *   inagate doctor [--json] [--bridge-url URL] [--skip-network]
 *   inagate service install --opt-in [--dry-run]
 *   inagate --version | --help
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CredentialStore, writeFileAtomic } from '../src/credentials/store.mjs';
import { CredentialProxy } from '../src/gateway/credential-proxy.mjs';
import { AccountPool } from '../src/gateway/account-pool.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import {
  buildOptInServiceSpec,
  clearGatewayState,
  defaultIpcPath,
  defaultStateFile,
  getGatewayStatus,
  stopGatewayByState,
  writeGatewayState,
} from '../src/gateway/lifecycle.mjs';
import { runDeviceLoginFlow } from '../src/auth/device-flow.mjs';
import { createDefaultRegistry, formatDoctorPlain, runDoctor, serializeBoundedEvent } from '../src/cli/doctor.mjs';
import { attachPlainReporter } from '../src/cli/plain.mjs';
import { launchInkTui } from '../src/tui/app.mjs';
import { safeErrorMessage } from '../src/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printHelp() {
  process.stdout.write(`inagate v${pkg.version} — Gateway Local bajo demanda, Pool Multi-Cuenta y TUI Ink\n\n` +
    `Uso:\n` +
    `  inagate start [--plain] [--json] [--host 127.0.0.1] [--port 0] [--bridge-url URL] [--no-ipc]\n` +
    `  inagate attach <task_id> [--bridge-url URL]\n` +
    `  inagate stop\n` +
    `  inagate status [--json]\n` +
    `  inagate login [--bridge-url URL] [--label NAME]\n` +
    `  inagate doctor [--json] [--bridge-url URL] [--skip-network]\n` +
    `  inagate service install --opt-in [--dry-run]\n` +
    `  inagate --version | --help\n`);
}

async function cmdStart(flags) {
  const credentialStore = new CredentialStore();
  const bridgeUrl = String(flags['bridge-url'] || process.env.BRIDGE_URL || 'https://bridge.martoneworkshop.com');
  const host = String(flags.host || '127.0.0.1');
  const port = flags.port !== undefined ? Number(flags.port) : 0;
  const ipcPath = flags['no-ipc'] ? null : defaultIpcPath();
  const stateFile = defaultStateFile();

  const existing = await getGatewayStatus({ stateFile });
  if (existing.running) {
    process.stderr.write(`inagate: gateway ya en ejecución en ${existing.state?.origin} (pid ${existing.state?.pid}).\n`);
    process.exitCode = 1;
    return;
  }

  const adapterRegistry = createDefaultRegistry({ credentialStore });
  const accountPool = new AccountPool({ bridgeUrl });
  const credentialProxy = new CredentialProxy({ credentialStore });

  const gateway = new LocalGatewayServer({
    host,
    port,
    ipcPath,
    bridgeUrl,
    companyName: String(flags.company || process.env.INAGATE_COMPANY || 'INAGATE'),
    projectName: String(flags.project || process.env.INAGATE_PROJECT || 'default'),
    credentialStore,
    credentialProxy,
    accountPool,
    adapterRegistry,
  });

  const plainMode = Boolean(flags.plain || flags.json || !process.stdout.isTTY);
  const detachPlain = plainMode ? attachPlainReporter({ gateway, jsonMode: Boolean(flags.json) }) : null;

  const started = await gateway.start();
  writeGatewayState({
    pid: process.pid,
    host: gateway.host,
    port: started.port,
    origin: started.origin,
    ipcPath: started.ipcPath,
    controlToken: started.controlToken,
    startedAt: new Date().toISOString(),
  }, stateFile);

  let cleaning = false;
  const shutdown = async () => {
    if (cleaning) return;
    cleaning = true;
    await gateway.stop();
    clearGatewayState(stateFile);
    if (detachPlain) detachPlain();
  };

  process.once('SIGINT', () => { shutdown().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { shutdown().finally(() => process.exit(0)); });

  if (!plainMode) {
    const tui = launchInkTui({
      gateway,
      onDoctor: () => runDoctor({ credentialStore, stateFile, bridgeUrl, accountPool }),
      onQuit: shutdown,
    });
    await tui.waitUntilExit();
    await shutdown();
  } else if (flags.once) {
    await shutdown();
  }
}

async function cmdStop() {
  const res = await stopGatewayByState();
  process.stdout.write(res.alreadyStopped ? 'Gateway ya estaba detenido.\n' : `Gateway detenido (pid ${res.pid}).\n`);
}

async function cmdStatus(flags) {
  const status = await getGatewayStatus();
  if (flags.json) {
    process.stdout.write(`${serializeBoundedEvent({ type: 'status', running: status.running, stale: status.stale, origin: status.state?.origin || null, pid: status.state?.pid || null })}\n`);
  } else {
    process.stdout.write(status.running
      ? `INAGATE Gateway: RUNNING (pid=${status.state.pid}, origin=${status.state.origin})\n`
      : `INAGATE Gateway: STOPPED${status.stale ? ' (estado stale detectado)' : ''}\n`);
  }
}

async function cmdLogin(flags) {
  const bridgeUrl = String(flags['bridge-url'] || process.env.BRIDGE_URL || 'https://bridge.martoneworkshop.com');
  const credentialStore = new CredentialStore();
  const result = await runDeviceLoginFlow({
    bridgeUrl,
    credentialStore,
    deviceLabel: String(flags.label || os.hostname()),
    onPrompt: ({ message, url, code }) => {
      process.stdout.write(`${message}\n  URL:    ${url}\n  CÓDIGO: ${code}\nEsperando aprobación...\n`);
    },
  });
  process.stdout.write(`Dispositivo emparejado OK: ${result.device_id} (usuario: ${result.agent?.id || 'ok'})\n`);
}

async function cmdDoctor(flags) {
  const bridgeUrl = String(flags['bridge-url'] || process.env.BRIDGE_URL || 'https://bridge.martoneworkshop.com');
  const report = await runDoctor({
    bridgeUrl,
    skipNetwork: Boolean(flags['skip-network']),
  });
  if (flags.json) {
    for (const check of report.checks) {
      process.stdout.write(`${serializeBoundedEvent({ type: 'check', ...check })}\n`);
    }
    process.stdout.write(`${serializeBoundedEvent({ type: 'final', ok: report.ok, exitCode: report.exitCode, timestamp: report.timestamp })}\n`);
  } else {
    process.stdout.write(`${formatDoctorPlain(report)}\n`);
  }
  process.exitCode = report.exitCode;
}

async function cmdService(positional, flags) {
  if (positional[1] !== 'install') {
    process.stderr.write('inagate: uso: inagate service install --opt-in [--dry-run]\n');
    process.exitCode = 1;
    return;
  }
  const spec = buildOptInServiceSpec({ optIn: Boolean(flags['opt-in']) });
  if (flags['dry-run']) {
    process.stdout.write(`[DRY-RUN] Escribiría ${spec.filePath}:\n${spec.content}`);
    return;
  }
  writeFileAtomic(spec.filePath, spec.content, { mode: 0o600, dirMode: 0o700 });
  process.stdout.write(`Servicio opt-in instalado en ${spec.filePath}\n`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (flags.help || positional.length === 0) {
    printHelp();
    return;
  }

  const cmd = positional[0];
  try {
    if (cmd === 'start') await cmdStart(flags);
    else if (cmd === 'attach') {
      const taskId = positional[1] || '';
      process.stdout.write(`Adjuntando terminal al contexto de tarea '${taskId || 'actual'}'...\n`);
      await cmdStart({ ...flags, 'attach-task': taskId });
    }
    else if (cmd === 'stop') await cmdStop();
    else if (cmd === 'status') await cmdStatus(flags);
    else if (cmd === 'login') await cmdLogin(flags);
    else if (cmd === 'doctor') await cmdDoctor(flags);
    else if (cmd === 'service') await cmdService(positional, flags);
    else {
      const msg = `Comando desconocido: '${cmd}'`;
      if (flags.json) {
        process.stdout.write(`${serializeBoundedEvent({ type: 'error', message: msg })}\n`);
      }
      process.stderr.write(`inagate: ${msg}\n`);
      process.exitCode = 1;
    }
  } catch (err) {
    const msg = safeErrorMessage(err);
    if (flags.json) {
      process.stdout.write(`${serializeBoundedEvent({ type: 'error', code: err?.code || 'ERROR', message: msg })}\n`);
    }
    process.stderr.write(`inagate: ${err?.code ? `${err.code}: ` : ''}${msg}\n`);
    process.exitCode = 1;
  }
}

main();
