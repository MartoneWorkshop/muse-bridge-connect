#!/usr/bin/env node
/**
 * bin/inagate.mjs — CLI principal de INAGATE Bridge Connect v2 (Terminal Funcional T9 · D-01..D-10 + R-COMPACTO).
 *
 * Comandos:
 *   inagate [--company ID] [--add-dir DIR]... [--resume [ID]] [--bridge-url URL] [--monitor] [--plain] [--json]
 *   inagate start [mismas opciones]
 *   inagate attach <task_id> [--bridge-url URL]
 *   inagate stop
 *   inagate status [--json]
 *   inagate login [--bridge-url URL] [--label NAME]
 *   inagate doctor [--json] [--bridge-url URL] [--skip-network]
 *   inagate service install --opt-in [--dry-run]
 *   inagate --version | --help
 *
 * Contrato CLI (`CLI_CONTRACT`): stdout = datos puros; stderr = diagnósticos/avisos; respeta `NO_COLOR`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CredentialStore, writeFileAtomic } from '../src/credentials/store.mjs';
import { CredentialProxy } from '../src/gateway/credential-proxy.mjs';
import { AccountPool, defaultAccountsFile } from '../src/gateway/account-pool.mjs';
import { LocalGatewayServer } from '../src/gateway/server.mjs';
import { AttachedGatewayClient } from '../src/gateway/ipc-client.mjs';
import {
  buildOptInServiceSpec,
  clearGatewayState,
  defaultIpcPath,
  defaultStateFile,
  getGatewayStatus,
  stopGatewayByState,
  writeGatewayState,
} from '../src/gateway/lifecycle.mjs';
import {
  BRIDGE_CREDENTIAL_KEY,
  isStoredDeviceSessionExpired,
  refreshDeviceSession,
  runDeviceLoginFlow,
} from '../src/auth/device-flow.mjs';
import { BridgeApiClient } from '../src/bridge-client/api-client.mjs';
import { BridgeWsClient } from '../src/bridge-client/ws-client.mjs';
import { DEFAULT_BRIDGE_URL, normalizeBridgeUrl } from '../src/bridge-client/url.mjs';
import { resolveWorkspaceContext } from '../src/workspace/tree.mjs';
import { TurnChangeRecorder } from '../src/workspace/turn-changes.mjs';
import { SkillManager } from '../src/skills/skill-manager.mjs';
import { MultiModelOrchestrator } from '../src/gateway/orchestrator.mjs';
import { createDefaultRegistry, formatDoctorPlain, runDoctor, serializeBoundedEvent } from '../src/cli/doctor.mjs';
import { attachPlainReporter } from '../src/cli/plain.mjs';
import { launchInkTui, launchTerminalTui } from '../src/tui/app.mjs';
import { startVisorServer } from '../src/visor/server.mjs';
import { checkForUpdateBackground, runSelfUpdate } from '../src/cli/updater.mjs';
import { acceptInviteAsAgent, defaultMuseAgentFile, fetchInviteStatusAsAgent } from '../src/muse/waiter.mjs';
import {
  DEFAULT_STICKY_WINDOW_SEC,
  MuseDetectorDaemon,
  buildMuseDaemonSystemdUnit,
  defaultMuseSignalDir,
  readDaemonHealth,
  runMuseCentinela,
  submitMuseTurnReply,
} from '../src/muse/daemon.mjs';
import { ERROR_CODES, safeErrorMessage } from '../src/errors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));

function parseArgs(argv) {
  const positional = [];
  const flags = { 'add-dir': [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-v' || arg === '--version') {
      flags.version = true;
    } else if (arg === '-h' || arg === '--help') {
      flags.help = true;
    } else if (arg === '--add-dir') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags['add-dir'].push(next);
        i++;
      }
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
  process.stdout.write(
    `inagate v${pkg.version} — Terminal Funcional INAGATE (compacta estilo agy, multi-modelo, Subscription-First)\n\n` +
    `Uso:\n` +
    `  inagate [--company ID] [--add-dir DIR]... [--resume [ID]] [--bridge-url URL] [--monitor] [--plain] [--json]\n` +
    `  inagate start [--plain] [--json] [--host 127.0.0.1] [--port 0] [--bridge-url URL] [--no-ipc] [--monitor]\n` +
    `  inagate attach <task_id> [--bridge-url URL]\n` +
    `  inagate stop\n` +
    `  inagate status [--json]\n` +
    `  inagate login [--bridge-url URL] [--label NAME]\n` +
    `  inagate update [--check] [--force] [--json]\n` +
    `  inagate muse-agent accept --code <invitacion> [--label NOMBRE] [--bridge-url URL]   (en la VM del agente Muse)\n` +
    `  inagate muse-agent status [--json] [--signal-dir DIR]                               (estado binding + daemon + ventana pegajosa)\n` +
    `  inagate muse-agent daemon [--mode signal|exec] [--exec-cmd CMD] [--sticky-sec 90]   (daemon detector long-poll + fencing)\n` +
    `  inagate muse-agent centinela [--signal-dir DIR] [--timeout-sec 3600]                (despertador bloqueante ante turno nuevo)\n` +
    `  inagate muse-agent reply --turn <id> --fencing <n> --text "<resp>" [--no-close]     (responder turno con fencing exacto)\n` +
    `  inagate muse-agent install-service --opt-in [--mode signal|exec] [--dry-run]        (servicio systemd persistente)\n` +
    `  inagate doctor [--json] [--bridge-url URL] [--skip-network]\n` +
    `  inagate visor [--host 127.0.0.1] [--port 3010]\n` +
    `  inagate service install --opt-in [--dry-run]\n` +
    `  inagate --version | --help\n`
  );
}

function readStoredDeviceSession(credentialStore) {
  try {
    return credentialStore.resolve(BRIDGE_CREDENTIAL_KEY) || credentialStore.resolve('bridge/device_session') || null;
  } catch {
    return null;
  }
}

function resolveBridgeUrl(flags, deviceSession = null) {
  const raw = flags['bridge-url'] || process.env.BRIDGE_URL || deviceSession?.bridge_url || DEFAULT_BRIDGE_URL;
  return normalizeBridgeUrl(raw);
}

async function tryBootstrapWorkspace({ apiClient, workspaceContext, requestedCompanyId = null }) {
  const companyId = requestedCompanyId || workspaceContext?.remembered_company_id || null;
  try {
    const boot = await apiClient.bootstrap({ companyId, cwdHash: workspaceContext?.cwd_hash });
    if (boot && boot.ok) {
      return { ok: true, workspace: boot, bridgeUrl: apiClient.bridgeUrl };
    }
    return {
      ok: false,
      authRequired: false,
      connectRequired: true,
      bridgeUrl: apiClient.bridgeUrl,
      error: 'Respuesta inválida del Bridge al conectar.',
    };
  } catch (err) {
    const isUnauthorized = err?.status === 401 || err?.code === ERROR_CODES.GATEWAY_UNAUTHORIZED;
    return {
      ok: false,
      authRequired: isUnauthorized,
      connectRequired: !isUnauthorized,
      bridgeUrl: apiClient.bridgeUrl,
      error: safeErrorMessage(err),
    };
  }
}

async function cmdStart(flags, { bareInvocation = false } = {}) {
  const credentialStore = new CredentialStore();
  let currentSession = readStoredDeviceSession(credentialStore);
  let bridgeUrl = resolveBridgeUrl(flags, currentSession);
  const host = String(flags.host || '127.0.0.1');
  const port = flags.port !== undefined ? Number(flags.port) : 0;
  const ipcPath = flags['no-ipc'] ? null : defaultIpcPath();
  const stateFile = defaultStateFile();
  const cwd = flags.cwd ? path.resolve(String(flags.cwd)) : process.cwd();
  const workspaceContext = resolveWorkspaceContext({ cwd, addDirs: flags['add-dir'] || [] });
  const resolveToken = () => currentSession?.access_token || readStoredDeviceSession(credentialStore)?.access_token || process.env.INAGATE_TOKEN || null;
  const apiClient = new BridgeApiClient({
    bridgeUrl,
    getToken: resolveToken,
  });
  const plainMode = Boolean(flags.plain || flags.json || !process.stdout.isTTY);
  const attachTaskId = flags['attach-task'] || null;

  const prepareInteractiveWorkspace = async () => {
    if (!process.env.INAGATE_TOKEN && currentSession && isStoredDeviceSessionExpired(currentSession)) {
      if (currentSession.refresh_token) {
        const ref = await refreshDeviceSession({
          bridgeUrl: currentSession.bridge_url || apiClient.bridgeUrl,
          refreshToken: currentSession.refresh_token,
          credentialStore,
          currentSession,
        });
        if (ref.ok && ref.session) {
          currentSession = ref.session;
        } else if (ref.expired) {
          currentSession = null;
          return { ok: false, authRequired: true, connectRequired: false, bridgeUrl: apiClient.bridgeUrl, error: null };
        }
      } else {
        try { credentialStore.delete(BRIDGE_CREDENTIAL_KEY); } catch { /* ignore */ }
        currentSession = null;
        return { ok: false, authRequired: true, connectRequired: false, bridgeUrl: apiClient.bridgeUrl, error: null };
      }
    }
    const token = resolveToken();
    if (!token) {
      return { ok: false, authRequired: true, connectRequired: false, bridgeUrl: apiClient.bridgeUrl, error: null };
    }
    let boot = await tryBootstrapWorkspace({
      apiClient,
      workspaceContext,
      requestedCompanyId: flags.company || null,
    });
    if (!boot.ok && boot.authRequired && !process.env.INAGATE_TOKEN && currentSession?.refresh_token) {
      const ref = await refreshDeviceSession({
        bridgeUrl: apiClient.bridgeUrl,
        refreshToken: currentSession.refresh_token,
        credentialStore,
        currentSession,
      });
      if (ref.ok && ref.session) {
        currentSession = ref.session;
        boot = await tryBootstrapWorkspace({
          apiClient,
          workspaceContext,
          requestedCompanyId: flags.company || null,
        });
      }
    }
    if (!boot.ok && boot.authRequired && !process.env.INAGATE_TOKEN) {
      try { credentialStore.delete(BRIDGE_CREDENTIAL_KEY); } catch { /* ignore */ }
      currentSession = null;
    }
    return boot;
  };

  const makeAuthHandlers = ({ onConnected = null } = {}) => ({
    onLogin: async ({ onPrompt, signal } = {}) => {
      const res = await runDeviceLoginFlow({
        bridgeUrl: apiClient.bridgeUrl,
        credentialStore,
        deviceLabel: String(flags.label || os.hostname()),
        onPrompt,
        signal,
      });
      currentSession = readStoredDeviceSession(credentialStore);
      bridgeUrl = res.bridge_url || apiClient.bridgeUrl;
      apiClient.bridgeUrl = bridgeUrl;
      const boot = await tryBootstrapWorkspace({
        apiClient,
        workspaceContext,
        requestedCompanyId: flags.company || null,
      });
      if (boot.ok) {
        if (typeof onConnected === 'function') onConnected({ session: currentSession, bridgeUrl: boot.bridgeUrl || bridgeUrl });
        return { ok: true, workspace: boot.workspace, bridgeUrl: boot.bridgeUrl || bridgeUrl };
      }
      return {
        ok: false,
        authRequired: boot.authRequired,
        connectRequired: boot.connectRequired,
        bridgeUrl: boot.bridgeUrl || apiClient.bridgeUrl,
        error: boot.error,
      };
    },
    onConnect: async () => {
      if (!resolveToken()) {
        return { ok: false, authRequired: true, bridgeUrl: apiClient.bridgeUrl, error: 'Sin sesión activa. Iniciá sesión primero.' };
      }
      const boot = await tryBootstrapWorkspace({
        apiClient,
        workspaceContext,
        requestedCompanyId: flags.company || null,
      });
      if (boot.ok) {
        if (typeof onConnected === 'function') onConnected({ session: currentSession, bridgeUrl: boot.bridgeUrl || apiClient.bridgeUrl });
        return { ok: true, workspace: boot.workspace, bridgeUrl: boot.bridgeUrl || apiClient.bridgeUrl };
      }
      return {
        ok: false,
        authRequired: boot.authRequired,
        connectRequired: boot.connectRequired,
        bridgeUrl: boot.bridgeUrl || apiClient.bridgeUrl,
        error: boot.error,
      };
    },
  });

  // D-02: Si ya existe un Gateway Local vivo y estamos en TTY interactivo (bare `inagate` o `attach`),
  // adjuntarnos limpiamente vía IPC `gateway.sock` en vez de fallar con exit 1!
  const existing = await getGatewayStatus({ stateFile });
  if (existing.running) {
    if (!plainMode && (bareInvocation || attachTaskId || flags.attach)) {
      const attached = new AttachedGatewayClient({
        ipcPath: existing.state?.ipcPath || ipcPath,
        origin: existing.state?.origin,
        controlToken: existing.state?.controlToken || '',
        cwd: workspaceContext.cwd,
        attachTaskId,
      });
      await attached.attach();
      const bootState = await prepareInteractiveWorkspace();
      const turnChanges = new TurnChangeRecorder({ projectRoot: workspaceContext.project_root });
      const skillManager = new SkillManager({ projectRoot: workspaceContext.project_root });
      const attachedOrchestrator = new MultiModelOrchestrator({
        gateway: attached,
        apiClient,
        ownerId: currentSession?.user?.id || 'local',
      });
      const shutdownAttached = async () => {
        await attached.detach();
        turnChanges.dispose();
      };
      const tui = launchTerminalTui({
        gateway: attached,
        workspace: bootState.ok ? bootState.workspace : { auth_required: true },
        workspaceContext,
        apiClient,
        skillManager,
        turnChanges,
        orchestrator: attachedOrchestrator,
        initialAttachTaskId: attachTaskId,
        authRequired: !bootState.ok && Boolean(bootState.authRequired),
        connectRequired: !bootState.ok && Boolean(bootState.connectRequired),
        bridgeUrl: bootState.bridgeUrl || apiClient.bridgeUrl,
        ...makeAuthHandlers(),
        onQuit: shutdownAttached,
      });
      await tui.waitUntilExit();
      await shutdownAttached();
      return;
    }
    process.stderr.write(`inagate: gateway ya en ejecución en ${existing.state?.origin} (pid ${existing.state?.pid}).\n`);
    process.exitCode = 1;
    return;
  }

  const adapterRegistry = createDefaultRegistry({ credentialStore });
  const accountPool = new AccountPool({ bridgeUrl, stateFile: process.env.INAGATE_ACCOUNTS_FILE || defaultAccountsFile() });
  const credentialProxy = new CredentialProxy({ credentialStore });
  const turnChanges = new TurnChangeRecorder({ projectRoot: workspaceContext.project_root });
  const skillManager = new SkillManager({ projectRoot: workspaceContext.project_root });

  const gateway = new LocalGatewayServer({
    host,
    port,
    ipcPath,
    bridgeUrl,
    companyName: String(flags.company || process.env.INAGATE_COMPANY || 'INAGATE'),
    projectName: String(flags.project || process.env.INAGATE_PROJECT || workspaceContext.project_name || 'default'),
    credentialStore,
    credentialProxy,
    accountPool,
    adapterRegistry,
  });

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

  let bridgeClient = null;
  let failoverBound = false;
  const ensureBridgeWs = (session = currentSession, targetBridgeUrl = apiClient.bridgeUrl) => {
    const tok = session?.access_token || resolveToken();
    if (!tok || plainMode) return null;
    const normalizedTarget = normalizeBridgeUrl(targetBridgeUrl);
    if (bridgeClient) {
      if (bridgeClient.bridgeUrl !== normalizedTarget) {
        bridgeClient.disconnect();
        bridgeClient = null;
      } else {
        if (bridgeClient.status === 'offline') bridgeClient.connect().catch(() => {});
        return bridgeClient;
      }
    }
    bridgeClient = new BridgeWsClient({
      bridgeUrl: normalizedTarget,
      getAccessToken: resolveToken,
      deviceId: session?.device_id || os.hostname(),
    });
    bridgeClient.events.on('ready', () => gateway.setConnectionState({ status: 'connected' }));
    bridgeClient.events.on('disconnected', () => gateway.setConnectionState({ status: 'reconnecting' }));
    bridgeClient.events.on('approval.resolved', (d) => {
      if (d?.id) gateway.resolveApprovalElsewhere(d.id, { decision: d.decision || 'approved', actor: d.channel || 'web' });
    });
    bridgeClient.events.on('task.cancelled', (d) => {
      if (d?.task_id) gateway.killTask(d.task_id, d.reason || 'cancelled by the user').catch(() => {});
    });
    bridgeClient.events.on('gateway.paused', (d) => {
      gateway.setGlobalPaused(Boolean(d?.paused));
    });
    bridgeClient.connect().catch(() => {});

    // /cuentas → Web: avisa rotación de cuenta (solo etiquetas y motivo; JAMÁS porcentajes/saldos — H-07)
    if (!failoverBound) {
      failoverBound = true;
      accountPool.events.on('account_failover', (ev) => {
        bridgeClient?.emitTerminalEvent('account.rotated', {
          provider: ev.provider,
          from_label: ev.fromLabel,
          to_label: ev.toLabel,
          reason: ev.reason,
          policy: ev.policy,
        });
      });
    }
    return bridgeClient;
  };

  const orchestrator = new MultiModelOrchestrator({
    gateway,
    accountPool,
    adapterRegistry,
    apiClient,
    bridgeClient,
    ownerId: currentSession?.owner_id || currentSession?.agent?.id || 'local',
  });

  let cleaning = false;
  const shutdown = async () => {
    if (cleaning) return;
    cleaning = true;
    try { bridgeClient?.disconnect(); } catch { /* ignore */ }
    turnChanges.dispose();
    await gateway.stop();
    clearGatewayState(stateFile);
    if (detachPlain) detachPlain();
  };

  process.once('SIGINT', () => { shutdown().finally(() => process.exit(0)); });
  process.once('SIGTERM', () => { shutdown().finally(() => process.exit(0)); });

  if (!plainMode) {
    let bootState = await prepareInteractiveWorkspace();
    if (bootState.ok) {
      ensureBridgeWs(currentSession, bootState.bridgeUrl || bridgeUrl);
    }
    if (flags.monitor) {
      if (!bootState.ok) {
        if (bootState.authRequired) {
          process.stderr.write('Sin sesión activa en INAGATE. Iniciá sesión primero para continuar.\n');
          const authRes = await makeAuthHandlers({
            onConnected: ({ session, bridgeUrl: nextUrl }) => ensureBridgeWs(session, nextUrl),
          }).onLogin({
            onPrompt: ({ message, url, code }) => {
              process.stderr.write(`${message}\n  URL:    ${url}\n  CÓDIGO: ${code}\nEsperando aprobación...\n`);
            },
          });
          if (!authRes.ok) {
            process.stderr.write(`inagate: ${authRes.error || 'No se pudo conectar al Bridge.'}\n`);
            await shutdown();
            process.exitCode = 1;
            return;
          }
          bootState = { ok: true, workspace: authRes.workspace, bridgeUrl: authRes.bridgeUrl };
        } else {
          process.stderr.write(`inagate: ${bootState.error || 'No se pudo conectar al Bridge.'}\n`);
          await shutdown();
          process.exitCode = 1;
          return;
        }
      }
      const tui = launchInkTui({
        gateway,
        workspace: bootState.workspace,
        bridgeClient,
        onDoctor: () => runDoctor({ credentialStore, stateFile, bridgeUrl: apiClient.bridgeUrl, accountPool }),
        onQuit: shutdown,
      });
      await tui.waitUntilExit();
      await shutdown();
      return;
    }

    const updateCheckPromise = checkForUpdateBackground().catch(() => ({ updateAvailable: false, notice: null }));
    const tui = launchTerminalTui({
      gateway,
      workspace: bootState.ok ? bootState.workspace : { auth_required: true },
      workspaceContext,
      bridgeClient,
      apiClient,
      skillManager,
      turnChanges,
      orchestrator,
      initialAttachTaskId: attachTaskId,
      updateCheckPromise,
      authRequired: !bootState.ok && Boolean(bootState.authRequired),
      connectRequired: !bootState.ok && Boolean(bootState.connectRequired),
      bridgeUrl: bootState.bridgeUrl || apiClient.bridgeUrl,
      ...makeAuthHandlers({
        onConnected: ({ session, bridgeUrl: nextUrl }) => ensureBridgeWs(session, nextUrl),
      }),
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

async function cmdUpdate(flags) {
  const checkOnly = Boolean(flags.check);
  const force = Boolean(flags.force);
  const res = await runSelfUpdate({
    checkOnly,
    force,
    onProgress: (msg) => {
      if (!flags.json) process.stderr.write(`${msg}\n`);
    },
  });
  if (flags.json) {
    process.stdout.write(`${serializeBoundedEvent({ type: 'update', ...res })}\n`);
    return;
  }
  if (checkOnly) {
    if (res.updateAvailable) {
      process.stdout.write(`Actualización disponible: v${res.latestVersion} (${res.latestSha256?.slice(0, 8) || 'sin-sha'}). Actual: v${res.currentVersion}${res.currentSha256 ? ` (${res.currentSha256.slice(0, 8)})` : ''}.\nEjecutá: inagate update\n`);
    } else if (res.reason === 'no_local_sha') {
      process.stdout.write(`Versión local v${res.currentVersion} (sin manifiesto local SHA). Remota: v${res.latestVersion} (${res.latestSha256?.slice(0, 8) || 'ok'}).\nEjecutá: inagate update --force para sincronizar al último build.\n`);
    } else {
      process.stdout.write(`INAGATE ya está actualizado (v${res.currentVersion}${res.currentSha256 ? ` · ${res.currentSha256.slice(0, 8)}` : ''}).\n`);
    }
    return;
  }
  if (!res.updated) {
    process.stdout.write(`INAGATE ya está en la última versión (v${res.currentVersion}${res.currentSha256 ? ` · ${res.currentSha256.slice(0, 8)}` : ''}).\n`);
    return;
  }
  process.stdout.write(`✓ INAGATE actualizado a v${res.version} (${res.sha256.slice(0, 8)})\n  App: ${res.appDir}\n  Bin: ${res.binPath}\n`);
}

async function cmdMuseAgent(positional, flags) {
  const sub = String(positional[1] || '').toLowerCase();
  const credsFile = flags.creds ? path.resolve(String(flags.creds)) : defaultMuseAgentFile();
  const signalDir = flags['signal-dir'] ? path.resolve(String(flags['signal-dir'])) : defaultMuseSignalDir();

  if (sub === 'accept') {
    const code = String(flags.code || '').trim();
    if (!code) {
      process.stderr.write('inagate: falta --code. Uso: inagate muse-agent accept --code <invitacion> [--label NOMBRE] [--bridge-url URL]\n');
      process.exitCode = 1;
      return;
    }
    const credentialStore = new CredentialStore();
    const bridgeUrl = resolveBridgeUrl(flags, readStoredDeviceSession(credentialStore));
    const res = await acceptInviteAsAgent({
      bridgeUrl,
      inviteCode: code,
      agentLabel: flags.label ? String(flags.label) : null,
      credentialsFile: credsFile,
    });
    process.stdout.write([
      '✓ Invitación aceptada por este agente Muse.',
      `  Huella de este agente : ${res.agent_fingerprint}`,
      `  Huella de la terminal : ${res.terminal_fingerprint || '-'}`,
      '',
      'Próximo paso (lo hace tu dueño, no hay tokens que copiar):',
      `  En su terminal INAGATE: /muse confirmar ${res.binding_id || '<id>'} ${res.agent_fingerprint}`,
      'Cuando confirme, corré `inagate muse-agent daemon` (o `install-service --opt-in`) para mantener long-poll y centinela vivos.',
      `(Credenciales de esta VM guardadas con permisos 0600 en ${res.credentials_file})`,
      '',
    ].join('\n'));
    return;
  }
  if (sub === 'status') {
    const st = await fetchInviteStatusAsAgent({ credentialsFile: credsFile });
    const daemonHealth = readDaemonHealth(signalDir);
    const labels = { pending: 'pendiente', awaiting_confirm: 'esperando confirmación del dueño', active: 'ACTIVO', revoked: 'REVOCADO', expired: 'vencido', rejected: 'rechazado' };
    if (flags.json) {
      process.stdout.write(`${serializeBoundedEvent({ type: 'muse_agent_status', ...st, daemon: daemonHealth })}\n`);
    } else {
      const daemonLine = daemonHealth
        ? ` · daemon pid=${daemonHealth.pid} (${daemonHealth.presence_label_es || daemonHealth.presence_state}, sticky=${daemonHealth.sticky_remaining_sec || 0}s)`
        : ' · daemon local sin iniciar';
      process.stdout.write(`Agente Muse · binding ${st.binding_id} · estado: ${labels[st.status] || st.status} · huella: ${st.agent_fingerprint}${daemonLine}\n`);
    }
    return;
  }
  if (sub === 'daemon') {
    const daemon = new MuseDetectorDaemon({
      credentialsFile: credsFile,
      signalDir,
      stickyWindowSec: flags['sticky-sec'] ? Number(flags['sticky-sec']) : DEFAULT_STICKY_WINDOW_SEC,
      mode: flags.mode === 'exec' ? 'exec' : 'signal',
      execCmd: flags['exec-cmd'] ? String(flags['exec-cmd']) : null,
      leaseOwner: flags['lease-owner'] ? String(flags['lease-owner']) : undefined,
      leaseSec: flags['lease-sec'] ? Number(flags['lease-sec']) : 25,
      waitMs: flags['wait-ms'] ? Number(flags['wait-ms']) : 20_000,
    });
    process.stdout.write(`INAGATE Muse Daemon iniciado · binding=${daemon.bindingId || '-'} · mode=${daemon.mode} · sticky=${daemon.stickyWindowSec}s · signalDir=${daemon.signalDir}\n`);
    daemon.events.on('turn_claimed', (env) => {
      process.stderr.write(`[muse-daemon] Turno reclamado: ${env.turn_id} fencing=#${env.fencing_token} sticky=${env.sticky_active}\n`);
    });
    daemon.events.on('turn_replied', (info) => {
      process.stderr.write(`[muse-daemon] Turno respondido: ${info.turn_id} fencing=#${info.fencing_token} sticky_until=${info.sticky_until}\n`);
    });
    daemon.events.on('revoked', () => {
      process.stderr.write('[muse-daemon] Token revocado (401): deteniendo daemon.\n');
    });
    const stopClean = () => daemon.stop().finally(() => process.exit(0));
    process.once('SIGINT', stopClean);
    process.once('SIGTERM', stopClean);
    await daemon.start();
    return;
  }
  if (sub === 'centinela') {
    const timeoutSec = flags['timeout-sec'] ? Number(flags['timeout-sec']) : 3600;
    const pollMs = flags['poll-ms'] ? Number(flags['poll-ms']) : 200;
    const ac = new AbortController();
    process.once('SIGINT', () => ac.abort());
    process.once('SIGTERM', () => ac.abort());
    const out = await runMuseCentinela({ signalDir, timeoutSec, pollMs, signal: ac.signal });
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  }
  if (sub === 'reply') {
    const turnId = String(flags.turn || '').trim();
    const fencingToken = Number(flags.fencing);
    const content = String(flags.text || '').trim();
    if (!turnId || !Number.isFinite(fencingToken) || !content) {
      process.stderr.write('inagate: uso: inagate muse-agent reply --turn <turn_id> --fencing <n> --text "<respuesta>" [--no-close]\n');
      process.exitCode = 1;
      return;
    }
    const res = await submitMuseTurnReply({
      credentialsFile: credsFile,
      turnId,
      fencingToken,
      content,
      close: !flags['no-close'],
    });
    process.stdout.write(flags.json
      ? `${JSON.stringify(res)}\n`
      : `✓ Respuesta enviada a ${turnId} (fencing=#${fencingToken}, ventana pegajosa=${res.sticky_window_sec}s).\n`);
    return;
  }
  if (sub === 'install-service') {
    if (!flags['opt-in']) {
      process.stderr.write('inagate: instalar servicio persistente requiere --opt-in explícito.\n');
      process.exitCode = 1;
      return;
    }
    const spec = buildMuseDaemonSystemdUnit({
      nodeBin: process.execPath,
      inagateEntry: path.resolve(__dirname, 'inagate.mjs'),
      credentialsFile: credsFile,
      signalDir,
      mode: flags.mode === 'exec' ? 'exec' : 'signal',
      execCmd: flags['exec-cmd'] ? String(flags['exec-cmd']) : null,
      stickySec: flags['sticky-sec'] ? Number(flags['sticky-sec']) : DEFAULT_STICKY_WINDOW_SEC,
      serviceName: flags['service-name'] ? String(flags['service-name']) : 'inagate-muse-daemon.service',
    });
    if (flags['dry-run']) {
      process.stdout.write(`[DRY-RUN] Escribiría ${spec.filePath}:\n${spec.content}`);
      return;
    }
    writeFileAtomic(spec.filePath, spec.content, { mode: 0o644, dirMode: 0o755 });
    process.stdout.write(`✓ Servicio systemd instalado en ${spec.filePath}\nActivá con: systemctl --user daemon-reload && systemctl --user enable --now ${spec.serviceName}\n`);
    return;
  }
  process.stderr.write('inagate: uso: inagate muse-agent <accept|status|daemon|centinela|reply|install-service>\n');
  process.exitCode = 1;
}

async function cmdLogin(flags) {
  const credentialStore = new CredentialStore();
  const currentSession = readStoredDeviceSession(credentialStore);
  const bridgeUrl = resolveBridgeUrl(flags, currentSession);
  const result = await runDeviceLoginFlow({
    bridgeUrl,
    credentialStore,
    deviceLabel: String(flags.label || os.hostname()),
    onPrompt: ({ message, url, code }) => {
      process.stderr.write(`${message}\n  URL:    ${url}\n  CÓDIGO: ${code}\nEsperando aprobación...\n`);
    },
  });
  process.stdout.write(`Dispositivo emparejado OK: ${result.device_id} (usuario: ${result.agent?.id || 'ok'} · bridge: ${result.bridge_url})\n`);
}

async function cmdDoctor(flags) {
  const credentialStore = new CredentialStore();
  const currentSession = readStoredDeviceSession(credentialStore);
  const bridgeUrl = resolveBridgeUrl(flags, currentSession);
  const report = await runDoctor({
    credentialStore,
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

async function cmdVisor(flags) {
  const srv = await startVisorServer({
    host: String(flags.host || process.env.VISOR_HOST || '127.0.0.1'),
    port: flags.port !== undefined ? Number(flags.port) : Number(process.env.VISOR_PORT || 3010),
  });
  process.stdout.write(`INAGATE Visor EN VIVO del Harness (Fase 1 · harness.martoneworkshop.com) en ${srv.origin}\n`);
  await new Promise((resolve) => {
    const close = () => srv.stop().finally(resolve);
    process.once('SIGINT', close);
    process.once('SIGTERM', close);
  });
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  if (flags.help) {
    printHelp();
    return;
  }

  // D-02: Bare `inagate` en TTY abre directo en `process.cwd()` (o con `--plain --once`);
  // solo cae a `--help` si no es TTY y no pasó flags de arranque.
  if (positional.length === 0) {
    if (process.stdout.isTTY || flags.plain || flags.json || flags.once) {
      await cmdStart(flags, { bareInvocation: true });
      return;
    }
    printHelp();
    return;
  }

  const cmd = positional[0];
  try {
    if (cmd === 'start') await cmdStart(flags, { bareInvocation: false });
    else if (cmd === 'attach') {
      const taskId = positional[1] || '';
      process.stderr.write(`Adjuntando terminal al contexto de tarea '${taskId || 'actual'}'...\n`);
      await cmdStart({ ...flags, attach: true, 'attach-task': taskId }, { bareInvocation: true });
    }
    else if (cmd === 'stop') await cmdStop();
    else if (cmd === 'status') await cmdStatus(flags);
    else if (cmd === 'login') await cmdLogin(flags);
    else if (cmd === 'update') await cmdUpdate(flags);
    else if (cmd === 'muse-agent') await cmdMuseAgent(positional, flags);
    else if (cmd === 'doctor') await cmdDoctor(flags);
    else if (cmd === 'visor') await cmdVisor(flags);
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
