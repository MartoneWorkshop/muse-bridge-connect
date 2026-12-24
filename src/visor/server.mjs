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
import { DEFAULT_EVALS_RESULTS_DIR, buildGraphViewModel, loadRecordedRuns } from './data-loader.mjs';
import { HARNESS_LIMITS, LiveVisorHub, listAvailableAnchors, listAvailableBankTasks } from './live-hub.mjs';
import {
  deleteReport,
  getReportDetail,
  getReportEp1Task,
  getReportRawMarkdown,
  getReportTaskTranscript,
  listReportEp1,
  listReports,
} from './reports-store.mjs';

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

function safeDecodeSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export function createVisorApp({ loadOptions = {}, hub = null, getOrigin = () => 'http://127.0.0.1:3010', reportsDir = null } = {}) {
  const liveHub = hub || new LiveVisorHub();
  const effectiveReportsDir = reportsDir || loadOptions.evalsResultsDir || DEFAULT_EVALS_RESULTS_DIR;
  const dataset = loadRecordedRuns(loadOptions);
  const runsById = new Map(dataset.runs.map((r) => [r.run_id, r]));
  const availableTasks = listAvailableBankTasks(liveHub.stagingDir);
  const availableAnchors = listAvailableAnchors(liveHub.stagingDir);

  return function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;

    if (method === 'DELETE') {
      const delReportMatch = pathname.match(/^\/api\/reports\/([^/]+)$/);
      if (delReportMatch) {
        const runId = safeDecodeSegment(delReportMatch[1]);
        if (!runId) {
          sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
          return;
        }
        const out = deleteReport(runId, {
          resultsDir: effectiveReportsDir,
          activeRunIds: liveHub.getActiveRunIds(),
        });
        if (out.ok) {
          liveHub.notifyReportsUpdated({ action: 'deleted', run_id: runId });
        }
        sendJson(res, out.status || (out.ok ? 200 : 400), out);
        return;
      }
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }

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
            const tasksSelector = body.tasks || 'all';
            const launched = (body.parallel || body.engine === 'parallel_14b_32b')
              ? liveHub.launchDualParallel({
                visorOrigin: getOrigin(),
                tasksSelector,
                mode: body.mode || 'v2_gateway',
                trials: body.trials || 1,
                timeoutMs: body.timeout_ms ?? null,
              })
              : liveHub.launchBancaRun({
                visorOrigin: getOrigin(),
                engine: body.engine || null,
                tasksSelector,
                modelPolicy: body.model_policy || 'calibrated',
                model: body.model || 'gemini-4-hydrogen-low',
                cheapModel: body.cheap_model || 'gemini-4-carbon-low',
                provider: body.provider ?? null,
                openaiCompatUrl: body.openai_compat_url || null,
                mode: body.mode || 'v2_gateway',
                trials: body.trials || 1,
                timeoutMs: body.timeout_ms ?? null,
                anchorId: body.anchor || body.anchor_id || null,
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
              tasksSelector: body.tasks || 'all',
              mode: body.mode || 'v2_gateway',
              trials: body.trials || 1,
              timeoutMs: body.timeout_ms ?? null,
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
      if (pathname === '/api/live/endpoint') {
        readJsonBody(req)
          .then(async (body) => {
            const result = await liveHub.swapLiveEndpoint({
              runId: body.run_id || null,
              endpointUrl: body.endpoint_url ?? body.provider_url ?? body.url ?? null,
              target: body.target || null,
              modelId: body.model_id || null,
              skipProbe: Boolean(body.skip_probe),
              resultsDir: effectiveReportsDir,
            });
            sendJson(res, result.status || 200, result);
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err.message }));
        return;
      }
      if (pathname === '/api/live/resume') {
        readJsonBody(req)
          .then(async (body) => {
            const result = await liveHub.resumePausedRun({
              runId: body.run_id || null,
              endpointUrl: body.endpoint_url ?? body.provider_url ?? body.url ?? null,
              target: body.target || null,
              modelId: body.model_id || null,
              skipProbe: Boolean(body.skip_probe),
              visorOrigin: getOrigin(),
              resultsDir: effectiveReportsDir,
            });
            sendJson(res, result.status || 202, result);
          })
          .catch((err) => sendJson(res, err.status || 409, { ok: false, error: err.message, code: err.code || null }));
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
        default_tasks: 'all',
        harness_limits: HARNESS_LIMITS,
        tasks: availableTasks,
        anchors: availableAnchors,
        engines: [
          { id: 'agy_calibrated', label: 'agy · Calibrado (carbon + hydrogen)', kind: 'agy', model: 'gemini-4-hydrogen-low', cheap_model: 'gemini-4-carbon-low', policy: 'calibrated' },
          { id: 'agy_chico', label: 'agy · Solo chico (gemini-4-carbon-low)', kind: 'agy', model: 'gemini-4-carbon-low', cheap_model: null, policy: 'single' },
          { id: 'agy_grande', label: 'agy · Solo grande (gemini-4-hydrogen-low)', kind: 'agy', model: 'gemini-4-hydrogen-low', cheap_model: null, policy: 'single' },
          { id: 'colab_t4', label: 'Colab T4 · Qwen3 14B', kind: 'remote', target: 'colab_t4' },
          { id: 'kaggle_2xt4', label: 'Kaggle 2xT4 · Qwen3 32B', kind: 'remote', target: 'kaggle_2xt4' },
          { id: 'parallel_14b_32b', label: 'Paralelo · Colab 14B + Kaggle 32B', kind: 'parallel' },
        ],
        models: [
          { id: 'calibrated', label: 'Calibrado (chico carbon + grande hydrogen)', model: 'gemini-4-hydrogen-low', cheap_model: 'gemini-4-carbon-low', policy: 'calibrated' },
          { id: 'chico', label: 'Solo modelo chico (gemini-4-carbon-low)', model: 'gemini-4-carbon-low', cheap_model: null, policy: 'single' },
          { id: 'grande', label: 'Solo modelo grande (gemini-4-hydrogen-low)', model: 'gemini-4-hydrogen-low', cheap_model: null, policy: 'single' },
        ],
      });
      return;
    }

    if (pathname === '/api/reports') {
      const reports = listReports({
        resultsDir: effectiveReportsDir,
        activeRunIds: liveHub.getActiveRunIds(),
      });
      sendJson(res, 200, { ok: true, reports });
      return;
    }

    const reportEp1TaskMatch = pathname.match(/^\/api\/reports\/([^/]+)\/ep1\/([^/]+)$/);
    if (reportEp1TaskMatch) {
      const runId = safeDecodeSegment(reportEp1TaskMatch[1]);
      const taskId = safeDecodeSegment(reportEp1TaskMatch[2]);
      if (!runId || !taskId) {
        sendJson(res, 400, { ok: false, error: 'invalid_identifier' });
        return;
      }
      const out = getReportEp1Task(runId, taskId, { resultsDir: effectiveReportsDir });
      sendJson(res, out.status || (out.ok ? 200 : 404), out);
      return;
    }

    const reportEp1ListMatch = pathname.match(/^\/api\/reports\/([^/]+)\/ep1$/);
    if (reportEp1ListMatch) {
      const runId = safeDecodeSegment(reportEp1ListMatch[1]);
      if (!runId) {
        sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
        return;
      }
      const out = listReportEp1(runId, { resultsDir: effectiveReportsDir });
      sendJson(res, out.status || (out.ok ? 200 : 404), out);
      return;
    }

    const reportTaskMatch = pathname.match(/^\/api\/reports\/([^/]+)\/tasks\/([^/]+)$/);
    if (reportTaskMatch) {
      const runId = safeDecodeSegment(reportTaskMatch[1]);
      const taskId = safeDecodeSegment(reportTaskMatch[2]);
      if (!runId || !taskId) {
        sendJson(res, 400, { ok: false, error: 'invalid_identifier' });
        return;
      }
      const out = getReportTaskTranscript(runId, taskId, { resultsDir: effectiveReportsDir });
      sendJson(res, out.status || (out.ok ? 200 : 404), out);
      return;
    }

    const reportRawMatch = pathname.match(/^\/api\/reports\/([^/]+)\/raw$/);
    if (reportRawMatch) {
      const runId = safeDecodeSegment(reportRawMatch[1]);
      if (!runId) {
        sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
        return;
      }
      const out = getReportRawMarkdown(runId, { resultsDir: effectiveReportsDir });
      if (!out.ok) {
        sendJson(res, out.status || 404, out);
        return;
      }
      const buf = Buffer.from(out.markdown, 'utf8');
      setSecurityHeaders(res, 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
      res.writeHead(200, { 'Content-Length': buf.length });
      res.end(buf);
      return;
    }

    const reportMatch = pathname.match(/^\/api\/reports\/([^/]+)$/);
    if (reportMatch) {
      const runId = safeDecodeSegment(reportMatch[1]);
      if (!runId) {
        sendJson(res, 400, { ok: false, error: 'invalid_run_id' });
        return;
      }
      const out = getReportDetail(runId, {
        resultsDir: effectiveReportsDir,
        activeRunIds: liveHub.getActiveRunIds(),
      });
      sendJson(res, out.status || (out.ok ? 200 : 404), out);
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
    if (!safeRel.includes('..') && ['styles.css', 'app.js', 'markdown-safe.js', 'code-viewer.js', 'reports-view.js'].includes(safeRel)) {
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
