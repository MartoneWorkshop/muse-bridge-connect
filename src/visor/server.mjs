/**
 * src/visor/server.mjs — Servidor HTTP EN VIVO del Visor del Harness INAGATE (Fase 1 · harness.martoneworkshop.com).
 *
 * Sirve la SPA estática, SSE `/api/live/stream`, ingesta `/api/live/event` y launcher `/api/live/launch`
 * en loopback (`127.0.0.1:3010` por defecto), listo para montar detrás de Cloudflare Tunnel en
 * `harness.martoneworkshop.com`.
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGraphViewModel, loadRecordedRuns } from './data-loader.mjs';
import { LiveVisorHub, listAvailableBankTasks } from './live-hub.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const LOGO_PATH = path.resolve(__dirname, '../../inagate-logo.png');
const INSTALLER_DIR = path.resolve(__dirname, '../../installer');
const RELEASES_DIR = path.resolve(__dirname, '../../dist/releases');

const MIME_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.ps1': 'text/plain; charset=utf-8',
  '.gz': 'application/gzip',
  '.zip': 'application/zip',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
});

const CSP_HEADER = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'";

function setSecurityHeaders(res, contentType) {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', CSP_HEADER);
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  setSecurityHeaders(res, 'application/json; charset=utf-8');
  res.writeHead(status, { 'Content-Length': Buffer.byteLength(body, 'utf8') });
  res.end(body);
}

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath)) {
    sendJson(res, 404, { ok: false, error: 'not_found' });
    return;
  }
  const ext = path.extname(filePath).toLowerCase();
  const stat = fs.statSync(filePath);
  setSecurityHeaders(res, MIME_TYPES[ext] || 'application/octet-stream');
  res.writeHead(200, { 'Content-Length': stat.size });
  fs.createReadStream(filePath).pipe(res);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('payload_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) { resolve({}); return; }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

export function createVisorApp({ loadOptions = {}, hub = null, getOrigin = () => 'http://127.0.0.1:3010' } = {}) {
  const liveHub = hub || new LiveVisorHub();
  const dataset = loadRecordedRuns(loadOptions);
  const runsById = new Map(dataset.runs.map((r) => [r.run_id, r]));
  const availableTasks = listAvailableBankTasks(liveHub.stagingDir);

  return function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    if (method === 'POST') {
      if (pathname === '/api/live/event') {
        readJsonBody(req)
          .then((body) => {
            const snap = liveHub.ingestEvent(body);
            sendJson(res, 200, { ok: true, status: snap.status, active_task_id: snap.active_task_id });
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/launch') {
        readJsonBody(req)
          .then((body) => {
            const launched = body.parallel
              ? liveHub.launchDualParallel({
                visorOrigin: getOrigin(),
                tasksSelector: body.tasks || 'eval-code-01',
                mode: body.mode || 'v2_gateway',
                trials: body.trials || 1,
              })
              : liveHub.launchBancaRun({
                visorOrigin: getOrigin(),
                tasksSelector: body.tasks || 'eval-code-01',
                modelPolicy: body.model_policy || 'calibrated',
                model: body.model || 'gemini-4-hydrogen-low',
                cheapModel: body.cheap_model || 'gemini-4-carbon-low',
                provider: body.provider ?? null,
                openaiCompatUrl: body.openai_compat_url || null,
                mode: body.mode || 'v2_gateway',
                trials: body.trials || 1,
              });
            sendJson(res, 202, launched);
          })
          .catch((err) => sendJson(res, 409, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/launch-parallel') {
        readJsonBody(req)
          .then((body) => {
            const launched = liveHub.launchDualParallel({
              visorOrigin: getOrigin(),
              tasksSelector: body.tasks || 'eval-code-01',
              mode: body.mode || 'v2_gateway',
              trials: body.trials || 1,
            });
            sendJson(res, 202, launched);
          })
          .catch((err) => sendJson(res, 409, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/local-models/activate') {
        readJsonBody(req)
          .then(async (body) => {
            const result = await liveHub.activateLocalModel({
              target: body.target || 'colab_t4',
              endpointUrl: body.endpoint_url ?? null,
              modelId: body.model_id || null,
            });
            // Avoid HTTP 502 here so Cloudflare Tunnel does not replace diagnostic JSON with generic "error code: 502"
            sendJson(res, result.status || 200, result);
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/local-models/probe') {
        readJsonBody(req)
          .then(async (body) => {
            const result = await liveHub.probeCompatEndpoint({
              target: body.target || 'colab_t4',
              endpointUrl: body.endpoint_url ?? null,
              modelId: body.model_id || null,
              activateOnSuccess: Boolean(body.activate),
            });
            sendJson(res, 200, result);
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/stop') {
        sendJson(res, 200, liveHub.stopBancaRun());
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    if (pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'inagate-visor-harness',
        domain_target: 'harness.martoneworkshop.com',
        phase: 1,
        mode: 'live',
        live_status: liveHub.state.status,
        runtime_bin_available: fs.existsSync(liveHub.runtimeBin),
        tasks_available: availableTasks.length,
      });
      return;
    }

    if (pathname === '/api/live/config') {
      sendJson(res, 200, {
        ok: true,
        domain_target: 'harness.martoneworkshop.com',
        runtime_bin: liveHub.runtimeBin,
        runtime_available: fs.existsSync(liveHub.runtimeBin),
        staging_available: fs.existsSync(path.join(liveHub.stagingDir, 'evals', 'run-eval.mjs')),
        tasks: availableTasks,
        models: [
          { id: 'calibrated', label: 'Calibrado (chico carbon + grande hydrogen)', model: 'gemini-4-hydrogen-low', cheap_model: 'gemini-4-carbon-low', policy: 'calibrated' },
          { id: 'chico', label: 'Solo modelo chico (gemini-4-carbon-low)', model: 'gemini-4-carbon-low', cheap_model: null, policy: 'single' },
          { id: 'grande', label: 'Solo modelo grande (gemini-4-hydrogen-low)', model: 'gemini-4-hydrogen-low', cheap_model: null, policy: 'single' },
        ],
      });
      return;
    }

    if (pathname === '/api/live/snapshot') {
      sendJson(res, 200, { ok: true, snapshot: liveHub.getSnapshot() });
      return;
    }

    if (pathname === '/api/live/stream') {
      setSecurityHeaders(res, 'text/event-stream; charset=utf-8');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      req.socket?.setNoDelay?.(true);
      res.socket?.setNoDelay?.(true);
      res.writeHead(200);
      liveHub.addSseClient(res);
      req.on('close', () => liveHub.removeSseClient(res));
      return;
    }

    if (pathname === '/api/runs') {
      sendJson(res, 200, {
        ok: true,
        source: dataset.source,
        runs: dataset.runs.map((r) => ({
          run_id: r.run_id,
          label: r.label,
          metrics: buildGraphViewModel(r, null).metrics,
        })),
      });
      return;
    }

    const runMatch = pathname.match(/^\/api\/runs\/([^/]+)$/);
    if (runMatch) {
      const run = runsById.get(decodeURIComponent(runMatch[1]));
      if (!run) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return;
      }
      sendJson(res, 200, { ok: true, view: buildGraphViewModel(run, null) });
      return;
    }

    if (pathname === '/install.sh') {
      sendFile(res, path.join(INSTALLER_DIR, 'install.sh'));
      return;
    }

    if (pathname === '/install.ps1') {
      sendFile(res, path.join(INSTALLER_DIR, 'install.ps1'));
      return;
    }

    if (pathname === '/releases/latest.json') {
      sendFile(res, path.join(RELEASES_DIR, 'latest.json'));
      return;
    }

    if (pathname === '/releases/inagate-latest.tar.gz') {
      sendFile(res, path.join(RELEASES_DIR, 'inagate-latest.tar.gz'));
      return;
    }

    if (pathname === '/releases/inagate-latest.zip') {
      sendFile(res, path.join(RELEASES_DIR, 'inagate-latest.zip'));
      return;
    }

    if (pathname === '/assets/inagate-logo.png') {
      sendFile(res, LOGO_PATH);
      return;
    }

    if (pathname === '/' || pathname === '/index.html') {
      sendFile(res, path.join(PUBLIC_DIR, 'index.html'));
      return;
    }

    const safeRel = pathname.replace(/^\/+/, '');
    if (!safeRel.includes('..') && ['styles.css', 'app.js'].includes(safeRel)) {
      sendFile(res, path.join(PUBLIC_DIR, safeRel));
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  };
}

export async function startVisorServer({
  host = process.env.VISOR_HOST || '127.0.0.1',
  port = Number(process.env.VISOR_PORT || process.env.PORT || 3010),
  loadOptions = {},
  hub = null,
} = {}) {
  const liveHub = hub || new LiveVisorHub();
  let originRef = `http://${host}:${port}`;
  const handler = createVisorApp({ loadOptions, hub: liveHub, getOrigin: () => originRef });
  const server = http.createServer(handler);
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  originRef = `http://${addr.address}:${addr.port}`;
  return {
    server,
    hub: liveHub,
    host: addr.address,
    port: addr.port,
    origin: originRef,
    async stop() {
      liveHub.stopBancaRun();
      if (liveHub._sseHeartbeat) {
        clearInterval(liveHub._sseHeartbeat);
        liveHub._sseHeartbeat = null;
      }
      for (const sse of Array.from(liveHub._sseClients)) {
        try { sse.end(); } catch { /* ignore */ }
      }
      liveHub._sseClients.clear();
      for (const s of sockets) {
        try { s.destroy(); } catch { /* ignore */ }
      }
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
