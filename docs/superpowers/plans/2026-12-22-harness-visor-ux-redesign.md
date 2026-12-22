# Visor del Harness INAGATE v2 (UX/UI + Código en Vivo + Informes Persistentes) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rediseñar `harness.martoneworkshop.com` en una consola unificada por pestañas (`En vivo` | `Informes`) sin cuadros grandes, con corrida siempre en tanda completa (24 tareas, techo 30m / 100k tokens), stepper de proceso + visor de código escrito en vivo para todos los motores (`agy` + Colab/Kaggle), e informes persistentes legibles en página con borrado manual protegido.

**Architecture:** Se amplía el visor en `/home/salem/dev/inagate-bridge-connect/src/visor/` con dos módulos backend enfocados (`diff-utils.mjs` y `reports-store.mjs`), nuevos eventos SSE (`file_changed`, `reports_updated`) y API REST `/api/reports*`, más una SPA modular sin dependencias bajo CSP estricta (`markdown-safe.js`, `code-viewer.js`, `reports-view.js`, `app.js`, `index.html`, `styles.css`). En paralelo, `/home/salem/dev/inagate-bridge-staging/evals/run-eval.mjs` suma watcher de `workdir` (500 ms, SHA-256 deduplicado), campo aditivo `file_changes` en transcripts y guardado incremental atómico con flush ante `SIGTERM`.

**Tech Stack:** Node.js ESM nativo (`node:http`, `node:fs`, `node:crypto`, `node:child_process`), HTML5 (`<dialog>`, ARIA tabs), CSS moderno (`overscroll-behavior: contain`, `tabular-nums`), Vanilla JS ES Modules, `node:assert/strict` test suites.

**Spec:** `/home/salem/dev/inagate-bridge-connect/docs/superpowers/specs/2026-12-22-harness-visor-ux-redesign-design.md`

## Global Constraints

- CSP estricta sin cambios: `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'`. Cero CDNs, cero bundlers, cero `innerHTML` sin sanitizar.
- Privacidad R-02: todo texto en `file.changed`, `_transcript.file_changes` y `/api/reports/*` debe redactar marcadores del prompt madre (`redactMotherPromptMarkers`) y nunca escapar de `workdir` ni `evals/results`.
- Límites del harness actual: techo de tarea `1_800_000 ms` (30 min), presupuesto `100_000` tokens, tanda completa `tasks: 'all'` (24 tareas); eliminar `--timeout-ms 300000` en `_spawnBancaProcess`.
- Topes de payload de código: contenido `65_536` chars (`64 KB`), diff `32_768` chars (`32 KB`), máx. `20` archivos en `file_changes`, `event: delta` de `llm.thought`/`component.event` `< 3072` bytes.
- Protección de informes base (`1A`): `baseline-v0` y `/^fase\d/i` son solo lectura (`protected: true`, `DELETE` devuelve `403`); corridas activas devuelven `409`; cero purgas automáticas.
- Compatibilidad retroactiva: suite `tests/test_visor_fase1_suite.mjs` (`VL-1..VL-14`) en `inagate-bridge-connect` y `tests/test_eval_harness_improvements_suite.mjs` en `inagate-bridge-staging` deben seguir pasando 100%.

## Review Focus

1. **Archivo binario o grande (> 64 KB) en `file.changed`**: marca `binary: true` (sin texto) o trunca limpio (`truncated: true`) sin romper `event: delta` (< 3072 B) ni congelar SSE → cubierto en Task 1 y Task 3.
2. **Path traversal, symlink malicioso, corrida base protegida o corrida activa en `DELETE /api/reports/:runId`**: rechaza con `400`/`403`/`409` sin tocar disco fuera de `evals/results/<run_id>` → cubierto en Task 2 y Task 4.
3. **Señal `SIGTERM` a mitad de tanda o con 0 tareas completas en `evals/run-eval.mjs`**: realiza flush atómico sin `.tmp` huérfanos ni JSON inválido, cumple R-02 y limpia `workdir` → cubierto en Task 5.
4. **Payload XSS en `REPORT.md` o código generado (`<script>`, `<img onerror>`, `javascript:` URLs)**: `markdown-safe.js` y `code-viewer.js` construyen DOM puro con `textContent` sin ejecutar HTML ni enlaces peligrosos → cubierto en Task 6.
5. **Reconexión SSE y lanzamiento con motor remoto desconectado**: reconexión restaura `files`, `phase_states` y `steps` completos desde `/api/live/snapshot`; lanzar Colab/Kaggle/Paralelo desconectado abre `<dialog id="connections-dialog">` con mensaje claro → cubierto en Task 7.

---

## File Structure

**Repo `/home/salem/dev/inagate-bridge-connect`:**
- Create `src/visor/diff-utils.mjs` — diff unificado en JS puro, detección de binarios, truncado seguro (`64 KB` / `32 KB`), redacción R-02 y constructor `buildFileChangeRecord`.
- Create `src/visor/reports-store.mjs` — lectura dinámica de `evals/results/*`, protección `baseline-v0`/`fase*`, detalle consolidado, transcript bajo demanda y borrado seguro.
- Modify `src/adapters/openai-compat.mjs` — captura de contenido previo/posterior en `edit_file`/`write_file` y emisión `onStreamEvent({ type: 'file_changed', ... })`.
- Modify `src/visor/live-hub.mjs` — ingesta `run.warmup`/`run.aborted`/`file.changed`, stepper 6 fases (`process_phase`, `phase_states`), `steps`, `files`, SSE `file_changed` y `reports_updated`, launcher unificado (`all`, sin `--timeout-ms 300000`), `stopBancaRun` con gracia `4000 ms`.
- Modify `src/visor/server.mjs` — endpoints `/api/reports*`, `/api/live/config` ampliado, `/api/live/launch` con `engine` unificado y whitelist de archivos ES públicos.
- Create `src/visor/public/markdown-safe.js` — renderizador Markdown GFM → DOM seguro sin `innerHTML`.
- Create `src/visor/public/code-viewer.js` — componente reutilizable de visor de código y diff línea a línea.
- Create `src/visor/public/reports-view.js` — pestaña `Informes` master-detail + modal `<dialog>` de borrado manual.
- Modify `src/visor/public/index.html`, `src/visor/public/styles.css`, `src/visor/public/app.js` — rediseño UX/UI completo Enfoque A.
- Create `tests/test_visor_v2_redesign_suite.mjs` — suite dedicada de la v2 (unit + HTTP/SSE + DOM lógico) manteniendo `tests/test_visor_fase1_suite.mjs` intacta y verde.

**Repo `/home/salem/dev/inagate-bridge-staging`:**
- Modify `evals/run-eval.mjs` — watcher `workdir` (500 ms + SHA-256 deduplicado), campo aditivo `_transcript.file_changes`, persistencia incremental atómica por tarea y handler graceful `SIGTERM`/`SIGINT`.
- Modify `tests/test_eval_harness_improvements_suite.mjs` — tests del watcher `file.changed`, `_transcript.file_changes` y guardado incremental/SIGTERM.

---

### Task 1: Helper de Diff Seguro (`diff-utils.mjs`) y Emisión `file_changed` en `openai-compat.mjs`

**Files:**
- Create: `/home/salem/dev/inagate-bridge-connect/src/visor/diff-utils.mjs`
- Modify: `/home/salem/dev/inagate-bridge-connect/src/adapters/openai-compat.mjs:1405-1455`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Consumes: `redactMotherPromptMarkers` from `src/adapters/base.mjs`, `resolveInsideCwd` from `src/adapters/local-tools.mjs`.
- Produces (exported from `src/visor/diff-utils.mjs`):
  - `MAX_LIVE_FILE_CONTENT_CHARS = 65536`
  - `MAX_LIVE_FILE_DIFF_CHARS = 32768`
  - `isBinaryBuffer(buf: Buffer, relPath?: string): boolean`
  - `buildUnifiedDiff(prevText: string | null, nextText: string | null, relPath: string, { contextLines?: number }): { diff: string, lines_added: number, lines_removed: number, truncated: boolean }`
  - `buildFileChangeRecord({ relPath, prevBuffer, nextBuffer, action, source }): { rel_path, action, binary, bytes, sha256, content, diff, lines_added, lines_removed, truncated, source, ts }`

- [ ] **Step 1: Write failing tests in `tests/test_visor_v2_redesign_suite.mjs`**

Crear suite ejecutada con `node tests/test_visor_v2_redesign_suite.mjs` con tests `V2-1` y `V2-2`:
```js
// V2-1: diff-utils — diff unificado, binario, truncado 64KB/32KB y redacción R-02
const rec = buildFileChangeRecord({
  relPath: 'src/pricing.js',
  prevBuffer: Buffer.from('const a = 1;\nconst b = 2;\n', 'utf8'),
  nextBuffer: Buffer.from('const a = 1;\nconst b = 3;\nconst c = 4;\n', 'utf8'),
  action: 'edited',
  source: 'local_tool',
});
assert.equal(rec.binary, false);
assert.equal(rec.lines_added, 2);
assert.equal(rec.lines_removed, 1);
assert.ok(rec.diff.includes('-const b = 2;') && rec.diff.includes('+const b = 3;'));
assert.equal(rec.truncated, false);

// Binario por NUL byte
const binRec = buildFileChangeRecord({
  relPath: 'assets/logo.png',
  prevBuffer: null,
  nextBuffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]),
  action: 'created',
  source: 'workdir_watcher',
});
assert.equal(binRec.binary, true);
assert.equal(binRec.content, null);
assert.equal(binRec.diff, null);

// Truncado > 64KB y R-02
const big = `${'x'.repeat(70000)}\n=== PROMPT MADRE === secreto`;
const bigRec = buildFileChangeRecord({ relPath: 'big.txt', prevBuffer: null, nextBuffer: Buffer.from(big, 'utf8'), action: 'created', source: 'local_tool' });
assert.equal(bigRec.truncated, true);
assert.ok(bigRec.content.length <= 65536 + 64);
assert.ok(!bigRec.content.includes('PROMPT MADRE'));

// V2-2: GenericOpenAICompatAdapter emite onStreamEvent type='file_changed' en edit_file y write_file
// Mock fetch que ejecuta edit_file sobre src/math.mjs y write_file sobre src/new.mjs ->
// assert streamEvents contiene file_changed con rel_path='src/math.mjs', action='edited', diff con '+export const add = (a, b) => a + b;'
// y file_changed con rel_path='src/new.mjs', action='created', content exacto.
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL (`Cannot find module '../src/visor/diff-utils.mjs'`).

- [ ] **Step 3: Implement `src/visor/diff-utils.mjs`**

Implementar `isBinaryBuffer` (chequeo de byte `0x00` en los primeros `1024` bytes o extensión `.png/.jpg/.jpeg/.gif/.webp/.ico/.pdf/.zip/.gz/.tar/.wasm/.bin/.exe`), `buildUnifiedDiff` (LCS acotado hasta `1500` líneas por lado con 3 líneas de contexto y fallback a hunk de reemplazo limpio para archivos mayores), y `buildFileChangeRecord` (calcula `sha256` del buffer nuevo o `'deleted'`, aplica `redactMotherPromptMarkers` sobre contenido y diff, y trunca a `MAX_LIVE_FILE_CONTENT_CHARS` / `MAX_LIVE_FILE_DIFF_CHARS` marcando `truncated: true`).

- [ ] **Step 4: Wire `file_changed` emission into `src/adapters/openai-compat.mjs`**

En el loop de tool calls (`openai-compat.mjs:1405-1455`), antes de llamar `executeLocalTool` cuando `tName === 'edit_file' || tName === 'write_file'`, leer `prevBuffer` con `fs.readFileSync` si existe dentro de `cwd` (vía `resolveInsideCwd`). Tras `result.ok === true`, leer `nextBuffer`, armar el registro con `buildFileChangeRecord({ relPath, prevBuffer, nextBuffer, action: prevBuffer === null ? 'created' : 'edited', source: 'local_tool' })` y emitir `request.onStreamEvent({ type: 'file_changed', step_index: turn, tool_name: tName, ...record })`.

- [ ] **Step 5: Run tests to verify pass**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs && node /home/salem/dev/inagate-bridge-connect/tests/test_visor_fase1_suite.mjs`
Expected: PASS en ambas suites.

- [ ] **Step 6: Commit**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/diff-utils.mjs src/adapters/openai-compat.mjs tests/test_visor_v2_redesign_suite.mjs
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): diff-utils seguro y emisión file_changed en openai-compat"
```

---

### Task 2: Almacén Seguro de Informes Persistentes (`reports-store.mjs`)

**Files:**
- Create: `/home/salem/dev/inagate-bridge-connect/src/visor/reports-store.mjs`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Consumes: `DEFAULT_EVALS_RESULTS_DIR` from `src/visor/data-loader.mjs`, `redactMotherPromptMarkers` from `src/adapters/base.mjs`.
- Produces (exported from `src/visor/reports-store.mjs`):
  - `isValidRunId(runId: string): boolean` (solo `/^[a-zA-Z0-9._-]+$/`, nunca `.` ni `..`)
  - `isProtectedReport(runId: string): boolean` (`runId === 'baseline-v0' || /^fase\d/i.test(runId)`)
  - `listReports({ resultsDir?, activeRunIds? }): Array<ReportMeta>`
  - `getReportDetail(runId: string, { resultsDir?, activeRunIds? }): { ok, status?, error?, report? }`
  - `getReportTaskTranscript(runId: string, taskId: string, { resultsDir? }): { ok, status?, error?, transcript? }`
  - `getReportRawMarkdown(runId: string, { resultsDir? }): { ok, status?, error?, filename?, markdown? }`
  - `deleteReport(runId: string, { resultsDir?, activeRunIds? }): { ok, status, error?, deleted? }`

- [ ] **Step 1: Write failing tests (`V2-3` y `V2-4`) in `tests/test_visor_v2_redesign_suite.mjs`**

En un directorio temporal simulando `evals/results/` con `baseline-v0`, `fase9-cuentas`, `live-100` (con `REPORT.md`, `summary.json`, `eval_run.json`, `transcripts/eval-code-01-v2_gateway-t1.json` con `file_changes`), `live-active` y un symlink apuntando fuera del tmpDir:
```js
// V2-3: listReports ordena desc por created_at, marca protected en baseline-v0 y fase9-cuentas,
// is_running en live-active; getReportDetail consolida report_md + tasks + files_summary;
// getReportTaskTranscript devuelve file_changes y redacta R-02.
assert.equal(list.find((r) => r.run_id === 'baseline-v0').protected, true);
assert.equal(list.find((r) => r.run_id === 'fase9-cuentas').protected, true);
assert.equal(list.find((r) => r.run_id === 'live-100').protected, false);
assert.equal(list.find((r) => r.run_id === 'live-active').is_running, true);

// V2-4: deleteReport — 400 path traversal, 400 symlink escape, 403 protegida, 409 activa, 200 live-100 borrado real
assert.equal(deleteReport('../escape', { resultsDir: tmp }).status, 400);
assert.equal(deleteReport('bad-symlink', { resultsDir: tmp }).status, 400);
assert.equal(deleteReport('baseline-v0', { resultsDir: tmp }).status, 403);
assert.equal(deleteReport('fase9-cuentas', { resultsDir: tmp }).status, 403);
assert.equal(deleteReport('live-active', { resultsDir: tmp, activeRunIds: new Set(['live-active']) }).status, 409);
const delOk = deleteReport('live-100', { resultsDir: tmp, activeRunIds: new Set(['live-active']) });
assert.equal(delOk.status, 200);
assert.equal(fs.existsSync(path.join(tmp, 'live-100')), false);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL (`Cannot find module '../src/visor/reports-store.mjs'`).

- [ ] **Step 3: Implement `src/visor/reports-store.mjs`**

Resolver `resultsDir` con `fs.realpathSync`. En `resolveReportDir(resultsDir, runId)` verificar `isValidRunId`, `fs.lstatSync` (rechazar symlinks directos con `400`), `path.dirname(fs.realpathSync(dir)) === realRoot` y `stat.isDirectory()`. En `listReports`, leer metadatos desde `summary.json` / `eval_run.json` / `REPORT.md` (con fallback `mtime` y `run_status` `'completed' | 'running' | 'stopped' | 'partial'`). En `getReportDetail`, consolidar `tasks` y `files_summary` (desde `file_changes` de transcripts nuevos o fallback `failure_trace.workspace_diff` en históricas), aplicando `redactMotherPromptMarkers`. En `deleteReport`, respetar `403` si `isProtectedReport(runId)`, `409` si `activeRunIds.has(runId)`, y ejecutar `fs.rmSync(dir, { recursive: true, force: false })`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/reports-store.mjs tests/test_visor_v2_redesign_suite.mjs
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): reports-store persistente con lectura, transcripts y borrado seguro"
```

---

### Task 3: Evolución de `LiveVisorHub` (Fases de Proceso, `file.changed`, Launcher Unificado 24/30m, Stop con Gracia)

**Files:**
- Modify: `/home/salem/dev/inagate-bridge-connect/src/visor/live-hub.mjs`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Consumes: `buildFileChangeRecord` (optional fallback) from `src/visor/diff-utils.mjs`.
- Produces on `LiveVisorHub`:
  - `HARNESS_LIMITS = Object.freeze({ task_timeout_ms: 1_800_000, task_budget_max_tokens: 100_000, tasks_in_full_bank: 24 })`
  - `PROCESS_PHASES = Object.freeze(['warmup', 'prompt', 'thinking', 'editing', 'verifying', 'closed'])`
  - `ingestEvent` soporta `run.warmup`, `run.aborted`, `file.changed` (además de todos los existentes) y mantiene en cada `task`: `process_phase`, `phase_states`, `steps` (máx. 120), `files` (mapa serializado como array ordenado por `updated_at` desc en `getSnapshot()`).
  - `_broadcastFileChanged(task, fileRec)` emite SSE `event: file_changed` con `{ run_id, task_key, task_id, process_phase, phase_states, file: fileRec }`.
  - `notifyReportsUpdated(detail)` emite SSE `event: reports_updated`.
  - `getActiveRunIds(): Set<string>` devuelve los `run_id` actualmente corriendo en `_activeChildren`.
  - `launchBancaRun({ engine?, tasksSelector = 'all', timeoutMs = null, ... })`: acepta `engine` unificado (`agy_calibrated`, `agy_chico`, `agy_grande`, `colab_t4`, `kaggle_2xt4`, `parallel_14b_32b`), default `tasksSelector = 'all'`, NO agrega `--timeout-ms 300000` salvo que `timeoutMs` se pase explícitamente.
  - `stopBancaRun({ runId?, graceMs = 4000 })`: envía `SIGTERM` al process group y agenda `SIGKILL` solo si sigue vivo tras `graceMs`, emitiendo `reports_updated` al cerrar.

- [ ] **Step 1: Write failing tests (`V2-5`, `V2-6`, `V2-7`) in `tests/test_visor_v2_redesign_suite.mjs`**

```js
// V2-5: Fases de proceso + file.changed + SSE file_changed sin inflar delta (< 3072B)
// Ingestar run.started -> run.warmup -> task.arrived -> llm.thought -> file.changed (src/pricing.js) -> component.event(run_command) -> task.completed
// Verificar task.phase_states recorre warmup(done)->prompt(done)->thinking(done)->editing(done)->verifying(done)->closed(done)
// Verificar task.files[0].rel_path === 'src/pricing.js', task.steps.length >= 2, y que SSE emite 'event: file_changed'
// mientras un llm.thought posterior emite 'event: delta' < 3072 bytes (sin embeber file contents).

// V2-6: Launcher unificado — default tasks='all', sin --timeout-ms 300000, soporta engine='agy_chico' y 'colab_t4'
// Usar fakeSpawn en launchBancaRun({ visorOrigin, engine: 'colab_t4', spawnFn }) tras conectar colab_t4 mock:
// assert args incluye '--tasks' seguido de 'all'
// assert !args.includes('--timeout-ms')
// assert hub.getActiveRunIds().has(res.run_id)

// V2-7: run.aborted marca error visible y stopBancaRun respeta ventana de gracia (no SIGKILL inmediato)
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL en `V2-5`/`V2-6`/`V2-7`.

- [ ] **Step 3: Implement changes in `src/visor/live-hub.mjs`**

- Exportar `HARNESS_LIMITS` y `PROCESS_PHASES`.
- Inicializar `process_phase: 'prompt'`, `phase_states` (6 fases) + `steps: []` + `filesMap: new Map()` en cada tarea creada por `task.arrived` (heredando estado `warmup` de `this.state.run?.warmup` si ya ocurrió).
- Agregar transición de fases determinista (`_setPhase(task, phase, status, detail)` y `_pushStep(task, step)`):
  - `run.warmup` → marca `warmup` `done` (o `error`) en `this.state.run` y tarea activa si existe.
  - `task.arrived` → `prompt: done`, `thinking: active`.
  - `llm.waiting` / `llm.thought` → `thinking: active` (o `done` si pasó a otra fase).
  - `component.event` → agrega entrada a `task.steps`; si `name` empieza por `edit_file`/`write_file` → `editing: active`; si `run_command` o `piece_id === 'ep1_verifier'` → `verifying: active`.
  - `file.changed` → actualiza `task.filesMap.set(rel_path, record)` (incrementando `revisions`), marca `editing: active` (o `done` con detalle `${action}: ${rel_path}`), registra paso en `task.steps` y llama `_broadcastFileChanged(task, record)`.
  - `task.stall` → marca fase activa como `stalled`.
  - `task.completed` → marca fases alcanzadas `done`, `closed: pass ? 'done' : 'error'`, y limpia estado activo.
  - `run.aborted` → guarda `error_message` en `this.state.run`, registra leak `run_aborted` y emite snapshot.
  - `run.finished` → además de snapshot, llama `this.notifyReportsUpdated({ run_id, status })`.
- En `_spawnBancaProcess`: quitar el hardcode `args.push('--openai-compat-url', openaiCompatUrl, '--timeout-ms', '300000')` y dejar solo `args.push('--openai-compat-url', openaiCompatUrl)` (agregando `--timeout-ms` únicamente si `timeoutMs` numérico fue explícitamente pasado). Cambiar defaults de `tasksSelector` a `'all'` en `launchBancaRun` y `launchDualParallel`. Soportar `engine` unificado en `launchBancaRun` (si `engine === 'parallel_14b_32b'`, delegar a `launchDualParallel`; si `engine === 'colab_t4'` o `'kaggle_2xt4'`, usar ese nodo remoto; si `engine` es `agy_calibrated` / `agy_chico` / `agy_grande`, usar `antigravity` con el par de modelos correspondiente).
- En `stopBancaRun({ runId = null, graceMs = 4000 })`: enviar `SIGTERM` al process group y registrar un timer `unref()` de `graceMs` para `SIGKILL` únicamente si el proceso no cerró todavía; limpiar el timer en el evento `close` del hijo y emitir `notifyReportsUpdated`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs && node /home/salem/dev/inagate-bridge-connect/tests/test_visor_fase1_suite.mjs`
Expected: PASS 100% en ambas suites (VL-1..VL-14 + V2-1..V2-7).

- [ ] **Step 5: Commit**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/live-hub.mjs tests/test_visor_v2_redesign_suite.mjs
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): fases de proceso, file.changed SSE, launcher tanda 24 y stop con gracia"
```

---

### Task 4: Endpoints `/api/reports*`, `/api/live/config` y `/api/live/launch` en `server.mjs`

**Files:**
- Modify: `/home/salem/dev/inagate-bridge-connect/src/visor/server.mjs`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Consumes: `listReports`, `getReportDetail`, `getReportTaskTranscript`, `getReportRawMarkdown`, `deleteReport` from `src/visor/reports-store.mjs`; `HARNESS_LIMITS`, `LiveVisorHub` from `src/visor/live-hub.mjs`.
- Produces HTTP endpoints on `createVisorApp({ loadOptions, hub, getOrigin, reportsDir })`:
  - `GET /api/reports` → `200 { ok: true, reports: ReportMeta[] }`
  - `GET /api/reports/:runId` → `200 { ok: true, report }` | `400`/`404`
  - `GET /api/reports/:runId/tasks/:taskId` → `200 { ok: true, transcript }` | `400`/`404`
  - `GET /api/reports/:runId/raw` → `200 text/markdown; charset=utf-8` (attachment) | `400`/`404`
  - `DELETE /api/reports/:runId` → `200 { ok: true, deleted }` | `400`/`403`/`404`/`409` (y dispara `liveHub.notifyReportsUpdated`)
  - `GET /api/live/config` agrega `default_tasks: 'all'`, `harness_limits: HARNESS_LIMITS`, `engines: [...]`
  - `POST /api/live/launch` acepta `engine` unificado y default `tasks: 'all'`
  - Archivos estáticos permitidos en `/`: `styles.css`, `app.js`, `markdown-safe.js`, `code-viewer.js`, `reports-view.js`.

- [ ] **Step 1: Write failing HTTP/SSE integration test (`V2-8`) in `tests/test_visor_v2_redesign_suite.mjs`**

Levantar `startVisorServer({ host: '127.0.0.1', port: 0, hub, loadOptions: { evalsResultsDir: tmpReportsDir } })`:
- Verificar `GET /api/live/config` contiene `default_tasks === 'all'`, `harness_limits.task_timeout_ms === 1800000`, `harness_limits.task_budget_max_tokens === 100000`, `engines.length >= 6`.
- Verificar `GET /api/reports` lista corridas reales del `tmpReportsDir` con `protected` correcto.
- Verificar `GET /api/reports/live-100`, `GET /api/reports/live-100/tasks/eval-code-01`, `GET /api/reports/live-100/raw` (`content-type` markdown).
- Verificar `DELETE /api/reports/baseline-v0` → `403`, `DELETE /api/reports/..%2Fetc` → `400`, `DELETE /api/reports/live-100` → `200` y emite `event: reports_updated` por SSE `/api/live/stream`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL (`404` en `/api/reports` y `405` en `DELETE`).

- [ ] **Step 3: Implement endpoints and static module whitelist in `src/visor/server.mjs`**

Añadir soporte para método `DELETE` en `handleRequest`, registrar las 5 rutas `/api/reports*` usando `reportsDir = loadOptions.evalsResultsDir || DEFAULT_EVALS_RESULTS_DIR` y `activeRunIds = liveHub.getActiveRunIds()`, actualizar `/api/live/config` y `/api/live/launch` (`tasks: body.tasks || 'all'`, pasar `engine: body.engine || null`), y ampliar la lista blanca de archivos servidos desde `PUBLIC_DIR` a `['styles.css', 'app.js', 'markdown-safe.js', 'code-viewer.js', 'reports-view.js']`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs && node /home/salem/dev/inagate-bridge-connect/tests/test_visor_fase1_suite.mjs`
Expected: PASS en ambas suites.

- [ ] **Step 5: Commit**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/server.mjs tests/test_visor_v2_redesign_suite.mjs
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): API /api/reports (listar, leer, transcripts, raw, borrar) y /api/live/config v2"
```

---

### Task 5: Watcher de `workdir`, `_transcript.file_changes` (`3A`) y Guardado Incremental/SIGTERM (`2A`) en `evals/run-eval.mjs`

**Files:**
- Modify: `/home/salem/dev/inagate-bridge-staging/evals/run-eval.mjs`
- Modify: `/home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_improvements_suite.mjs`

**Interfaces:**
- Consumes: `buildFileChangeRecord` from `/home/salem/dev/inagate-bridge-connect/src/visor/diff-utils.mjs` (con fallback local seguro si `connectRoot` no existiera).
- Produces (exported from `evals/run-eval.mjs` para testabilidad directa):
  - `createWorkdirFileWatcher({ workdir, onFileChanged, pollMs = 500, maxFiles = 200, maxFileBytes = 262144 }): { start(), markSeen(relPath, sha256), scanNow(), stopAndCollectFinalChanges(): Array<FileChangeRecord> }`
  - `writeAtomicFile(filePath: string, content: string): void` (escribe `.tmp.<pid>.<rand>` y `renameSync`, limpiando `.tmp` en error)
  - `persistRunSnapshot({ outDir, artifact, summary, reportMd, newTranscripts, baselinePath }): { evalRunPath, summaryPath, reportPath, comparePath }`
  - En `executeTrial`: inicia watcher sobre `workdir`, reenvía `sev.type === 'file_changed'` a `visorEmit({ type: 'file.changed', ... })` llamando `watcher.markSeen(relPath, sha256)` para deduplicar contra el poller, y antes de `fs.rmSync(workdir)` llama `watcher.stopAndCollectFinalChanges()` adjuntando `file_changes` (máx. 20 archivos, sanitizado R-02) a `_transcript`.
  - En `runEval`: después de **cada tarea** completada, construye `artifact`/`summary`/`reportMd` con `run_status: 'running'`, `planned_tasks: selected.length`, `completed_tasks: results.length` y llama `persistRunSnapshot(...)`. Registra listeners `SIGTERM`/`SIGINT` (limpiados en `finally`) que activan `stopRequested = true` y hacen flush final con `run_status: 'stopped'` y encabezado de estado en `REPORT.md`.

- [ ] **Step 1: Write failing tests in `/home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_improvements_suite.mjs`**

Añadir 2 tests al final de la suite existente:
1. `createWorkdirFileWatcher` detecta archivo editado, creado y borrado en un `workdir` temporal, deduplica vía `markSeen(relPath, sha256)`, aplica redacción R-02 y devuelve `file_changes` acotado en `stopAndCollectFinalChanges()`.
2. `persistRunSnapshot` escribe atómicamente `eval_run.json`, `summary.json`, `REPORT.md` y `transcripts/*.json` sin dejar archivos `.tmp*`, y `renderReportMarkdown` refleja `run_status: 'stopped'` + `planned_tasks` (ej. `Estado: Detenida manualmente (1/24 tareas)`), además de que un proceso hijo `node evals/run-eval.mjs --dry-run` (o invocación con señal `SIGTERM` simulada) escribe informe parcial válido en `evals/results/<run_id>/`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_improvements_suite.mjs`
Expected: FAIL (`createWorkdirFileWatcher is not exported` / `persistRunSnapshot is not exported`).

- [ ] **Step 3: Implement watcher, `_transcript.file_changes`, atomic incremental persist and SIGTERM handler in `evals/run-eval.mjs`**

- Importar `buildFileChangeRecord` vía `import(path.join(connectRoot, 'src/visor/diff-utils.mjs'))` (lazy junto a `loadConnectGatewayModules` o helper síncrono con fallback).
- Implementar y exportar `createWorkdirFileWatcher`, `writeAtomicFile`, `persistRunSnapshot` y `renderReportMarkdown`.
- En `executeTrial`:
  - Crear `watcher = createWorkdirFileWatcher({ workdir, onFileChanged: (rec) => { if (activeVisorUrl) visorEmit({ type: 'file.changed', run_id: runId, task_id: taskSpec.task_id, ...rec }); } })` y `watcher.start()` si `activeVisorUrl`.
  - En `onStreamEvent`: manejar `sev.type === 'file_changed'` marcando `watcher.markSeen(sev.rel_path, sev.sha256)` y enviando `visorEmit({ type: 'file.changed', run_id: runId, task_id: taskSpec.task_id, ...sev })`.
  - Antes del `return` (y en `finally` de seguridad para parar el timer): recolectar `finalFileChanges = watcher.stopAndCollectFinalChanges().slice(0, 20)` y guardarlo en `_transcript.file_changes`.
- En `runEval`:
  - Actualizar `summarizeRun` y `renderReportMarkdown` para propagar opcionalmente `run_status`, `planned_tasks`, `completed_tasks` (sin romper `validateEvalRunArtifact` — revisar `evals/schema.mjs` para asegurarse que acepta campos aditivos).
  - Registrar `onStopSignal` en `process.on('SIGTERM', ...)` y `process.on('SIGINT', ...)` y removerlos en `finally`.
  - Tras cada tarea en el bucle `for (const taskSpec of selected)`: persistir de forma atómica el transcript recién terminado + `eval_run.json` + `summary.json` + `REPORT.md` con `run_status: stopRequested ? 'stopped' : 'running'`. Si `stopRequested`, salir del bucle, hacer flush final con `run_status: 'stopped'` y emitir `visorEmit({ type: 'run.finished', run_id: modeRunId, status: 'stopped', summary })` (incluso si `results.length === 0`, escribir resumen parcial `0/N` válido).

- [ ] **Step 4: Run tests in staging to verify pass**

Run: `node /home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_improvements_suite.mjs && node /home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_suite.mjs`
Expected: PASS 100% en ambas suites.

- [ ] **Step 5: Commit in staging**

```bash
git -C /home/salem/dev/inagate-bridge-staging add evals/run-eval.mjs tests/test_eval_harness_improvements_suite.mjs
git -C /home/salem/dev/inagate-bridge-staging commit -m "feat(evals): watcher de codigo en vivo, file_changes en transcripts y persistencia incremental/SIGTERM"
```

---

### Task 6: Módulos Frontend Seguros (`markdown-safe.js`, `code-viewer.js`, `reports-view.js`)

**Files:**
- Create: `/home/salem/dev/inagate-bridge-connect/src/visor/public/markdown-safe.js`
- Create: `/home/salem/dev/inagate-bridge-connect/src/visor/public/code-viewer.js`
- Create: `/home/salem/dev/inagate-bridge-connect/src/visor/public/reports-view.js`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Produces (`markdown-safe.js`):
  - `parseMarkdownAst(mdText: string): Array<MdBlock>` (puro, testeable en Node sin DOM: `heading`, `list`, `table`, `code_block`, `paragraph`)
  - `parseInlineTokens(text: string): Array<{ type: 'text' | 'strong' | 'code' | 'link', text: string, href?: string }>` (rechaza cualquier URL que no empiece por `https://` o `http://`, jamás `javascript:` ni `data:`)
  - `renderMarkdownSafe(mdText: string, doc = document): DocumentFragment` (construye solo `createElement`/`createTextNode`, cero `innerHTML`)
- Produces (`code-viewer.js`):
  - `parseUnifiedDiffLines(diffText: string): Array<{ kind: 'hunk' | 'add' | 'del' | 'ctx' | 'meta', oldLine: number | null, newLine: number | null, text: string }>` (puro, testeable en Node)
  - `createCodeViewer(containerEl, { emptyMessage, defaultMode = 'diff' }): { update(files, { focusPath? }), clear() }`
- Produces (`reports-view.js`):
  - `createReportsView({ rootEl, deleteDialogEl, onCountChange, fetchFn }): { refresh(selectRunId?), openReport(runId) }`

- [ ] **Step 1: Write failing unit tests (`V2-9` y `V2-10`) in `tests/test_visor_v2_redesign_suite.mjs`**

```js
// V2-9: markdown-safe — parsea REPORT.md real (headings, listas, tablas GFM) y neutraliza XSS
const ast = parseMarkdownAst('# Report\n\n- **Pass:** `15/24`\n\n| A | B |\n| --- | ---: |\n| <script>alert(1)</script> | 100% |\n');
assert.equal(ast[0].type, 'heading');
assert.equal(ast[1].type, 'list');
assert.equal(ast[2].type, 'table');
assert.equal(ast[2].rows[0][0], '<script>alert(1)</script>'); // queda como texto plano, nunca HTML
const inline = parseInlineTokens('ver [mal](javascript:alert(1)) y [ok](https://example.com)');
assert.ok(!inline.some((t) => t.type === 'link' && String(t.href).startsWith('javascript:')));
assert.ok(inline.some((t) => t.type === 'link' && t.href === 'https://example.com'));

// V2-10: code-viewer — parseUnifiedDiffLines enumera líneas vieja/nueva correctamente
const lines = parseUnifiedDiffLines('@@ -10,2 +10,3 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n+const c = 4;\n');
assert.deepEqual(lines.filter((l) => l.kind === 'add').map((l) => l.newLine), [11, 12]);
assert.deepEqual(lines.filter((l) => l.kind === 'del').map((l) => l.oldLine), [11]);
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL (`Cannot find module '../src/visor/public/markdown-safe.js'`).

- [ ] **Step 3: Implement `markdown-safe.js`, `code-viewer.js` and `reports-view.js`**

- `markdown-safe.js`: exportar `parseMarkdownAst`, `parseInlineTokens` y `renderMarkdownSafe`. Soportar encabezados `#..###`, listas `-`/`*`, tablas GFM con alineación (`---:` → clase `.num`), bloques ` ``` `, texto `**negrita**`, `` `code` `` y enlaces `http(s)://` con `rel="noopener noreferrer" target="_blank"`. Cero `innerHTML`.
- `code-viewer.js`: exportar `parseUnifiedDiffLines` y `createCodeViewer`. Mantener selección de archivo estable mientras llegan nuevos updates, mostrar tabs con nombre de archivo + `+N -M` + badge (`Creado`/`Editado`/`Borrado`), toggle segmentado `Diff | Archivo`, botón `Copiar`, aviso de truncado/binario, y tabla monospace con columnas `old` / `new` / código usando `textContent`.
- `reports-view.js`: implementar master-detail completo de pestaña `Informes`:
  - Carga `GET /api/reports`, actualiza contador en tab (`onCountChange`), filtro instantáneo por texto/modelo/estado.
  - Badge `Base protegida` para `protected === true` (sin botón borrar), badge `EN CURSO` para `is_running === true` (borrar deshabilitado), badge `DETENIDA` / `PARCIAL` para `run_status === 'stopped' | 'partial'`.
  - Lector con sub-tabs `Informe` (`renderMarkdownSafe` + toggle texto plano), `Tareas y Checks` (tabla filtrable + expansión lazy de `GET /api/reports/:runId/tasks/:taskId`), `Código / Diffs` (reutilizando `createCodeViewer`, con aviso explícito en corridas históricas sin `file_changes` y listado de rutas si existe `workspace_diff`).
  - Confirmación de borrado manual en `<dialog id="delete-report-dialog">` con `autofocus` en `Cancelar`, leyendo `dialog.returnValue` y reseteándolo a `''` en el listener `close`; dispara `DELETE /api/reports/:runId`.

- [ ] **Step 4: Run tests to verify pass**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/public/markdown-safe.js src/visor/public/code-viewer.js src/visor/public/reports-view.js tests/test_visor_v2_redesign_suite.mjs
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): módulos frontend seguros markdown-safe, code-viewer y reports-view"
```

---

### Task 7: Rediseño UX/UI Completo Enfoque A (`index.html`, `styles.css`, `app.js`) + Verificación End-to-End

**Files:**
- Modify: `/home/salem/dev/inagate-bridge-connect/src/visor/public/index.html`
- Modify: `/home/salem/dev/inagate-bridge-connect/src/visor/public/styles.css`
- Modify: `/home/salem/dev/inagate-bridge-connect/src/visor/public/app.js`
- Test: `/home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`

**Interfaces:**
- Consumes: `createCodeViewer` from `./code-viewer.js`, `createReportsView` from `./reports-view.js`, endpoints `/api/live/*` y `/api/reports*`, SSE events `snapshot`, `delta`, `file_changed`, `reports_updated`.
- Preserves VL-3 HTML assertions (`harness.martoneworkshop.com`, `Colab T4`, `Qwen3 14B`, `Kaggle 2xT4`, `Qwen3 32B`, `Activar Kaggle 2xT4`, `Correr prueba contra la banca`, `Estado en vivo de la conexión`, sin `flujo.martoneworkshop.com`).

- [ ] **Step 1: Write failing UI structure & contract test (`V2-11`) in `tests/test_visor_v2_redesign_suite.mjs`**

Verificar contra `GET /` y `GET /styles.css`:
- `index.html` contiene `<dialog id="connections-dialog"`, `<dialog id="delete-report-dialog"`, `role="tablist"`, tabs `En vivo` e `Informes`, selector único `engine-select`, contenedor de stepper `process-stepper`, contenedor `live-code-viewer`, grafo colapsable `<details` o toggle `graph-toggle-btn`, y **NO** contiene la vieja sección visible `class="local-models-bar"`.
- `styles.css` contiene `dialog:modal`, `overscroll-behavior: contain`, `dialog::backdrop`, `prefers-reduced-motion`, `:focus-visible`.
- Verificar que todos los módulos JS públicos (`app.js`, `markdown-safe.js`, `code-viewer.js`, `reports-view.js`) responden `200` con `application/javascript` y pasan `node --check`.

- [ ] **Step 2: Run test to verify it fails**

Run: `node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs`
Expected: FAIL en `V2-11` (aún existe `.local-models-bar`, faltan `<dialog>` y tabs).

- [ ] **Step 3: Rewrite `index.html`, `styles.css` and `app.js` following Enfoque A + Modern Web Guidance + Frontend Design**

- **`index.html`**:
  - Header único 1 fila: brand + `<select id="engine-select">` + `<button id="launch-btn">Correr prueba contra la banca (24)</button>` + `<button id="stop-btn" hidden>Detener</button>` + `<button id="connections-btn">Conexiones</button>` (con dots de estado) + pill `#live-pill` / `#sse-conn-badge`.
  - Tabs primarias `role="tablist"` (`#tab-live` con `aria-selected="true"` y `#tab-reports` con badge contador `#reports-count-badge`) + paneles `#panel-live` y `#panel-reports` (`hidden` inicial).
  - En `#panel-live`:
    1. Banda de tanda: barra de progreso `N/24`, reloj tarea vs `30:00`, tokens tarea vs `100k`, toggle `Grafo 11 piezas`.
    2. Stepper 6 fases (`#process-stepper`: Warmup → Prompt → Pensando → Editando → Verificando → Cierre) + cola compacta 24 tareas (`#task-queue-strip`) + comparador paralelo (`#parallel-board`, hidden si no hay paralelo).
    3. Grafo SVG 11 piezas dentro de contenedor colapsable `#graph-collapsible` (cerrado por defecto) con inspector de pieza + banner de arista.
    4. Split workspace 50/50: izquierda (`#thought-panel` + `#steps-log` + `#task-verdict-panel`), derecha (`#live-code-viewer` manejado por `createCodeViewer`).
    5. Banda inferior compacta: 6 métricas + Fugas + Micro-decisiones.
  - En `#panel-reports`: contenedor `#reports-root` manejado por `createReportsView`.
  - Modales nativos `<dialog id="connections-dialog" closedby="any" aria-labelledby="connections-dialog-title">` (con título `Estado en vivo de la conexión`, tarjetas compactas Colab T4 + Kaggle 2xT4, inputs URL/modelo, botones Activar/Probar/Copiar, `<details>` plegado para pasos+celda, botón Volver a agy y botón cerrar visible) y `<dialog id="delete-report-dialog" aria-labelledby="delete-dialog-title">` (con `autofocus` en Cancelar).
- **`styles.css`**:
  - Implementar la paleta base refinada de 6 hex + 2 semánticos, bordes hairline `1px`, jerarquía de radios diferenciada, `tabular-nums`, `dialog:modal { overscroll-behavior: contain; }`, `dialog::backdrop { overflow: hidden; overscroll-behavior: contain; }`, `dialog[open]` (nunca `display` incondicional en `dialog`), subrayado de tab con `border-block-end` en `[aria-selected="true"]::after`, estilos de diff (`+` verde sutil, `-` rojo sutil, números de línea fijos), estilos de tablas de informe, `:focus-visible`, `@media (prefers-reduced-motion: reduce)` y responsive `< 1080px` / `< 680px`.
- **`app.js`**:
  - Conectar selector unificado `#engine-select`: si elige `colab_t4` / `kaggle_2xt4` / `parallel_14b_32b` y el endpoint requerido no está conectado, abrir `connectionsDialog.showModal()` con feedback claro indicando conectar el túnel primero; si está listo, dispara `POST /api/live/launch` con `tasks: 'all'` y `engine`.
  - Fallback `closedby="any"` (`pointerdown` + `pointerup` fuera del rectángulo cuando `!('closedBy' in HTMLDialogElement.prototype)`).
  - Navegación por teclado en tablist (`ArrowLeft`/`ArrowRight`/`Home`/`End`) y actualización de `aria-selected` + `hidden`.
  - Conectar SSE listeners `snapshot`, `delta`, `file_changed` (actualiza `task.files` y `phase_states` in-place y refresca `codeViewer` sin re-render completo) y `reports_updated` (refresca `reportsView`).
  - Mantener `renderGraph` + `spawnEdgePacket` funcionales al expandir el grafo de 11 piezas.
  - En clic sobre un paso `edit_file`/`write_file` de `#steps-log`, enfocar el archivo correspondiente en `codeViewer`.

- [ ] **Step 4: Run full verification suites in both repos**

Run:
```bash
node --check /home/salem/dev/inagate-bridge-connect/src/visor/public/app.js && \
node --check /home/salem/dev/inagate-bridge-connect/src/visor/public/markdown-safe.js && \
node --check /home/salem/dev/inagate-bridge-connect/src/visor/public/code-viewer.js && \
node --check /home/salem/dev/inagate-bridge-connect/src/visor/public/reports-view.js && \
node /home/salem/dev/inagate-bridge-connect/tests/test_visor_fase1_suite.mjs && \
node /home/salem/dev/inagate-bridge-connect/tests/test_visor_v2_redesign_suite.mjs && \
node /home/salem/dev/inagate-bridge-staging/tests/test_eval_harness_improvements_suite.mjs
```
Expected: 0 errores de sintaxis, 100% PASS en todas las suites.

- [ ] **Step 5: Restart `inagate-visor.service` and run live smoke verification**

```bash
systemctl --user restart inagate-visor.service && \
sleep 1 && \
curl -sf http://127.0.0.1:3010/health && echo "" && \
curl -sf http://127.0.0.1:3010/api/live/config | head -c 400 && echo "" && \
curl -sf http://127.0.0.1:3010/api/reports | head -c 400 && echo ""
```
Expected: servicio activo en puerto 3010, `/health` ok, `/api/live/config` con `default_tasks: "all"` y `task_timeout_ms: 1800000`, `/api/reports` listando las corridas reales de `evals/results/*`.

- [ ] **Step 6: Commit final + push (respetando regla `GEMINI.md`)**

```bash
git -C /home/salem/dev/inagate-bridge-connect add src/visor/public/index.html src/visor/public/styles.css src/visor/public/app.js tests/test_visor_v2_redesign_suite.mjs docs/superpowers/
git -C /home/salem/dev/inagate-bridge-connect commit -m "feat(visor): rediseño UX/UI Enfoque A con código en vivo, stepper de proceso e informes persistentes"
```
(Y verificar `git status -sb` limpio en ambos repos; push si corresponde según `GEMINI.md`.)
