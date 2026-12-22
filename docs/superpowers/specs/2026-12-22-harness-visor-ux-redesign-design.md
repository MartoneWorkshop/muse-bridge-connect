# Diseño UX/UI y Arquitectura — Visor del Harness INAGATE v2

**Fecha:** 2026-12-22
**Estado:** Aprobado por Martone (2026-12-22; Enfoque A + 1A/2A/3A)
**Repositorios involucrados:**
- `/home/salem/dev/inagate-bridge-connect` (visor HTTP/SSE, SPA `src/visor/*`, adaptador `src/adapters/openai-compat.mjs`, tests `tests/test_visor_fase1_suite.mjs`)
- `/home/salem/dev/inagate-bridge-staging` (runner `evals/run-eval.mjs`, carpeta persistente `evals/results/*`, tests de evals)

---

## 1. Intención y Por Qué

Hoy `harness.martoneworkshop.com` (servido por `inagate-visor.service` en `127.0.0.1:3010`) duplica controles entre la barra superior y tres cuadros grandes fijos (Colab T4, Kaggle 2xT4 con celdas abiertas y Estado), permite lanzar tareas aisladas en lugar de tandas completas, oculta qué fase exacta atraviesa cada proceso, no muestra el código que el agente está escribiendo en vivo en el workspace y no expone ni permite leer/gestionar los informes históricos generados en `evals/results/*`. Además, el launcher del visor aún pasa `--timeout-ms 300000` (5 min), contradiciendo el techo actual de 30 min por tarea (`74830f1`) y presupuesto de 100k tokens (`8d73ab9`).

El objetivo es transformar el visor en una **consola limpia, unificada y observable** construida sobre las mejoras recientes del harness, donde en una sola página se puedan:
1. Elegir motor/modelo y lanzar siempre **tandas completas (24 tareas)** desde una barra única sin cuadros grandes.
2. Seguir en vivo en qué fase exacta está cada tarea y **ver el código escrito/editado en los archivos en tiempo real** (tanto en modelos locales Colab/Kaggle como en `agy`).
3. Consultar, leer directamente en la página y eliminar manualmente los **informes persistentes** de cada corrida.

---

## 2. Objetivos, No-Objetivos y Anti-Objetivos

### Objetivos
- **Control unificado arriba (1 fila):** selector único de motor/modelo (`agy` calibrado/chico/grande, Colab T4 14B, Kaggle 2xT4 32B, Paralelo 14B+32B), botón único para correr tanda completa de 24 tareas, botón Detener, estado SSE y botón **Conexiones** que abre un `<dialog>` modal compacto para URLs/probe/VRAM/celdas de Colab y Kaggle.
- **Tandas completas por defecto en UI:** toda corrida lanzada desde la interfaz corre la banca completa (`tasks: 'all'`, 24 tareas) respetando techo de 30 min por tarea y presupuesto 100k tokens.
- **Visibilidad precisa del proceso en vivo:** barra de progreso `N/24` + stepper explícito de 6 fases por tarea (`Warmup → Prompt → Pensando/Tools → Editando código → Tests/EP-1 → Cierre`) + bitácora de tools/comandos con duración y resultado.
- **Código escrito en vivo (todos los motores):** panel dedicado tipo mini-IDE mostrando archivos creados/editados/borrados en tiempo real, con pestañas por archivo y vista conmutable `Diff` (líneas `+`/`-` con números de línea) y `Archivo` (contenido completo actual), cubriendo `openai-compat` (Colab/Kaggle) y `agy` (watcher del `workdir`).
- **Informes persistentes integrados:** pestaña `Informes` leyendo dinámicamente todo `evals/results/*`, con lector directo en la página (`REPORT.md` renderizado en DOM seguro, tabla filtrable de las 24 tareas con checks/transcripts y diffs guardados) y borrado manual con confirmación explícita. Ningún informe se purga automáticamente.
- **Preservación de capacidades del harness:** grafo de 11 piezas SVG disponible colapsable en 1 clic, modo paralelo 14B+32B, fugas capturadas, micro-decisiones con estado (`implementada | pendiente | no_aplica`), R-02 (cero filtración de prompt madre), y compatibilidad con la suite `VL-1..VL-14`.

### No-Objetivos
- Edición manual de código desde el navegador (el visor de código es de solo lectura en vivo).
- Romper el formato base de archivos que `evals/run-eval.mjs` escribe en `evals/results/<run_id>/` (`REPORT.md`, `summary.json`, `eval_run.json`, `transcripts/*.json`): toda extensión (`file_changes`, estado `partial`/`stopped`) será estrictamente aditiva y retrocompatible.
- Agregar dependencias frontend externas, bundlers (Vite/Webpack) o CDNs — la SPA sigue siendo HTML/CSS/JS nativo bajo CSP estricta `default-src 'self'`.
- Autenticación multi-usuario nueva en el visor (sigue detrás de loopback + Cloudflare Tunnel).

### Anti-Objetivos (qué haría fallar el rediseño aunque funcione)
- Mantener los cuadros grandes de Colab/Kaggle/snippets visibles en la pantalla principal.
- Perder contenido de pensamiento o congelar el navegador al emitir diffs grandes por SSE.
- Usar `innerHTML` sin sanitizar para renderizar `REPORT.md` o código generado por modelos (riesgo XSS).
- Borrar archivos fuera de `evals/results/<run_id>` o permitir borrar una corrida mientras está ejecutándose.
- Romper el contrato de `event: delta` (< 3 KB) o los endpoints existentes `/api/live/*`, `/install.sh`, `/releases/*`.

---

## 3. Restricciones Técnicas

1. **CSP estricta actual** ([server.mjs](file:///home/salem/dev/inagate-bridge-connect/src/visor/server.mjs#L33)): `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'self'`. Todo renderizado (Markdown, diff, modales, tabs) se implementa en vanilla ESM + CSS local.
2. **Privacidad R-02:** cualquier payload emitido en `file.changed` o servido por `/api/reports/*` debe pasar por redacción de marcadores del prompt madre (`redactMotherPromptMarkers`) y nunca exponer secretos ni rutas fuera de `workdir`/`evals/results`.
3. **Alineación con harness actual:**
   - Techo fijo por tarea: `30 min` (`1_800_000 ms`, commit `74830f1`). `_spawnBancaProcess` en `live-hub.mjs` debe dejar de inyectar `--timeout-ms 300000`.
   - Presupuesto por tarea: `100_000` tokens (`8d73ab9`).
   - `run.warmup` y `run.aborted` emitidos por `evals/run-eval.mjs` deben ser ingeridos por `LiveVisorHub`.
4. **Compatibilidad con tests existentes:** `tests/test_visor_fase1_suite.mjs` (VL-1..VL-14) debe seguir pasando íntegramente. En particular:
   - `event: delta` de `llm.thought`/`component.event` se mantiene `< 3072` bytes.
   - El HTML servido en `/` conserva el texto/controles esperados por VL-3 (ubicados dentro del header unificado y del `<dialog id="connections-dialog">`, cerrado por defecto).
   - `POST /api/live/launch` mantiene soporte para parámetros anteriores (`tasks`, `model_policy`, `model`, `cheap_model`, `provider`, `openai_compat_url`, `parallel`), cambiando el default de `tasks` de `'eval-code-01'` a `'all'` cuando no se envía explícitamente.
5. **Dos repositorios coordinados:** el visor (`inagate-bridge-connect`) y el runner (`inagate-bridge-staging`) se actualizan juntos; `inagate-visor.service` se reinicia solo tras verificar tests en ambos repos.

---

## 4. Enfoques Evaluados y Elección

| Enfoque | Resumen | Trade-offs | Decisión |
| --- | --- | --- | --- |
| **A. Consola por Pestañas (`En vivo` \| `Informes`) + Split Proceso/Código** | Barra única arriba + modal `<dialog>` Conexiones; 2 tabs principales (`En vivo` y `Informes`). En vivo: banda progreso 24 + stepper 6 fases + grafo 11 piezas colapsable + split 50/50 `Actividad/Pensamiento \| Código en vivo`. Informes: master-detail ancho completo con lector de `REPORT.md` + tareas + borrado manual. | **Pros:** máximo ancho útil para diff/código en vivo y lectura de informes; elimina cuadros grandes y scroll excesivo; responsive limpio.<br>**Contras:** grafo SVG queda colapsable (1 clic) en vez de ocupar siempre la mitad superior. | **Elegido (Martone)** |
| **B. Dashboard Único + Drawer de Informes** | Grafo de 11 piezas siempre abierto arriba; 3 columnas abajo (`Pensamiento \| Código \| Métricas`); informes en drawer lateral. | **Pros:** grafo siempre visible.<br>**Contras:** código en vivo comprimido en 1/3 del ancho; informes largos incómodos en drawer. | Descartado |
| **C. Workbench IDE con Sidebar Fijo** | Sidebar izquierdo persistente (240px) con `En vivo` + lista de informes; área principal cambia al seleccionar. | **Pros:** cambio en 1 clic.<br>**Contras:** sacrifica 240px horizontales en pantallas medianas/móviles y compite con el visor de código. | Descartado |

---

## 5. Diseño Detallado

### 5.1 Arquitectura UX/UI (Enfoque A)

#### A. Barra Superior Unificada (`<header class="topbar">`)
Una sola fila compacta (envuelve ordenadamente en móvil):
- **Izquierda (Identidad):** logo INAGATE + título `Visor del harness` + subtítulo contextual (`harness.martoneworkshop.com` + `run_id`/estado).
- **Centro/Derecha (Control único de ejecución):**
  - Selector unificado `<select id="engine-select">` con opciones claras:
    - `agy:calibrated` — `agy · Calibrado (carbon + hydrogen)`
    - `agy:chico` — `agy · Chico (gemini-4-carbon-low)`
    - `agy:grande` — `agy · Grande (gemini-4-hydrogen-low)`
    - `colab_t4` — `Colab T4 · <model_id>` (muestra estado conectado/desconectado)
    - `kaggle_2xt4` — `Kaggle 2xT4 · <model_id>` (muestra estado conectado/desconectado)
    - `parallel_14b_32b` — `Paralelo · Colab 14B + Kaggle 32B`
  - Botón primario `Correr prueba contra la banca (24)` (siempre dispara tanda completa `tasks: 'all'`; si elige Colab/Kaggle/Paralelo desconectado, abre el modal de Conexiones con aviso claro en vez de fallar en silencio).
  - Botón `Detener` (visible solo mientras `status === 'running'`).
  - Botón `Conexiones` con puntos de estado verde/rojo inline para Colab y Kaggle (abre `<dialog id="connections-dialog">`).
  - Pill de estado `● SSE` + estado en vivo.

#### B. Modal Compacto de Conexiones (`<dialog id="connections-dialog" closedby="any">`)
Reemplaza los 3 cuadros grandes permanentes de la pantalla actual:
- Usa `<dialog>` nativo abierto con `showModal()` (foco atrapado, `Esc`, `::backdrop` con `overflow: hidden; overscroll-behavior: contain` y `dialog:modal { overscroll-behavior: contain }` según *Modern Web Guidance*; fallback `pointerdown`/`pointerup` fuera del rectángulo para navegadores sin `closedBy`).
- Encabezado `Estado en vivo de la conexión` + botón cerrar visible (`×`).
- Dos bloques compactos lado a lado (apilados en móvil): **Colab T4 · Qwen3 14B** y **Kaggle 2xT4 · Qwen3 32B**:
  - Inputs de URL del túnel y nombre del modelo.
  - Botones `Activar Colab T4` / `Activar Kaggle 2xT4`, `Probar conexión`, `Copiar celda`.
  - Línea de latencia + estado VRAM (`/api/ps`) + último endpoint probado / error exacto.
  - `<details>` plegado por defecto con los 3 pasos y la celda one-liner completa (nunca ocupa espacio hasta que el usuario necesite copiarla o leerla).
- Pie compacto con resumen del motor activo y botón `Volver a agy` cuando haya un remoto activo.

#### C. Navegación Primaria por Pestañas (`En vivo` | `Informes`)
- `<div class="view-tabs" role="tablist" aria-label="Vistas del visor">` con dos botones `<button type="button" role="tab">`:
  - `En vivo` (con punto pulsante cuando hay corrida activa).
  - `Informes` (con contador dinámico del total persistido en disco, ej. `Informes (29)`).
- Indicador visual con subrayado `border-block-end: 2px solid var(--signal-lime)` sobre `::after` vinculado a `[aria-selected="true"]` (nunca solo color). Soporte de teclado (`ArrowLeft`, `ArrowRight`, `Home`, `End`).
- Paneles `<section role="tabpanel">` con atributo `hidden` en HTML para el inactivo desde el primer render.

#### D. Pestaña 1 — `En vivo`
1. **Banda de Progreso de Tanda + Stepper de Proceso (siempre visible arriba):**
   - Línea superior: barra de progreso `N/24` (completadas, pasadas, fallidas), reloj de corrida total y de la tarea actual vs techo `30:00`, tokens tarea actual vs tope `100k`, y botón/chip `Grafo 11 piezas` (despliega/colapsa el SVG completo).
   - **Stepper de 6 fases de la tarea en foco:**
     1. `Warmup` (precarga VRAM / gate `ctx=16384` o omitido en `agy`)
     2. `Prompt` (ensamblado de prompt + poda de tools por categoría + guardrail entrada)
     3. `Pensando` (razonamiento LLM + lectura/búsqueda en workspace)
     4. `Editando` (`edit_file` / `write_file` / cambios detectados en `workdir`)
     5. `Verificando` (`run_command` tests + verificación pre-cierre harness + EP-1/EP-2)
     6. `Cierre` (guardrail salida + resultado PASS/FAIL + guardado de informe)
     Cada fase muestra estado (`pending`, `active`, `done`, `stalled`, `error`) y subtítulo corto con la acción viva exacta (ej. `edit_file · src/pricing.js` o `npm test · exit=0`).
   - **Cola compacta de 24 tareas:** fila horizontal scrolleable (o grilla compacta filtrable por categoría) con 24 chips `eval-code-01..eval-coord-06` coloreados por estado (`pending`, `running`, `passed`, `failed`, `stalled`). Hacer clic en cualquier tarea cambia el foco de los paneles inferiores.
   - Si corre modo **Paralelo (14B + 32B)**: muestra una tira compacta comparativa de ambos motores justo encima del split.

2. **Grafo de 11 Piezas (colapsable):**
   - Oculto por defecto para priorizar código y proceso; 1 clic en `Grafo 11 piezas` lo abre a ancho completo junto con el inspector de pieza y banner de arista seleccionada. Conserva toda la animación de paquetes y estados actuales.

3. **Split Workspace Principal (50% / 50% en desktop, apilado en `< 1080px`):**
   - **Columna izquierda — Proceso y Pensamiento:**
     - Sub-tabs internas ligeras o secciones apiladas limpias:
       - **Pensamiento en vivo:** texto continuo append-only con cursor activo y auto-scroll inteligente (solo sigue el fondo si el usuario no scrolleó arriba).
       - **Actividad del proceso (Tool Calls y Eventos):** lista cronológica inversa o ascendente de cada paso ejecutado (`read_file`, `search_files`, `edit_file`, `write_file`, `run_command`, `verify_closure`, `guardrail`) con timestamp relativo (`+00:14`), ruta/comando, duración/exit code y estado. Al hacer clic en un evento `edit_file`/`write_file`, enfoca automáticamente ese archivo en el panel derecho.
       - **Diagnóstico de cierre / Traba / Error:** banner de falla en vivo (si existe), estado de traba (`task.stall`), y resultado de checks deterministas EP-1/EP-2 al cerrar la tarea.
   - **Columna derecha — Código Escrito en Vivo:**
     - Header con lista/tabs de archivos modificados en la tarea en foco (ej. `src/pricing.js +18 -4`, badge `Editado`/`Creado`/`Borrado`) + toggle segmentado `Diff` | `Archivo` + botón `Copiar`.
     - **Modo `Diff` (por defecto cuando hay diff):** render línea a línea en tabla/grid monospace con números de línea vieja/nueva, fondo sutil verde para líneas `+`, rojo sutil para `-`, separadores de hunk `@@`, sin `innerHTML` (nodos DOM seguros).
     - **Modo `Archivo`:** contenido completo actual del archivo con columna fija de números de línea.
     - Banner discreto si el contenido/diff fue truncado por límite de tamaño (64 KB / 32 KB) o estado vacío explícito (`Sin archivos modificados todavía — esta tarea es de solo lectura o aún no escribió código`).

4. **Banda Inferior Compacta — Telemetría, Fugas y Micro-decisiones:**
   - 6 indicadores clave con `tabular-nums` (Progreso `N/24`, Tokens in/out, Cache/USD, Latencia p50, Trabas, Fugas).
   - Acordeón o tarjetas compactas lado a lado para **Fugas capturadas por componente** y **Micro-decisiones (Chicos vs Grandes)** con su estado explícito (`implementada`, `pendiente`, `no_aplica`).

#### E. Pestaña 2 — `Informes` (Persistentes con Borrado Manual)
Layout **Master-Detail** (columna lista `320px` + lector fluido a la derecha; en móvil lista colapsable arriba):
- **Panel izquierdo (Lista de corridas en `evals/results/*`):**
  - Barra de búsqueda/filtro rápido (por `run_id`, modelo o estado) + botón refrescar.
  - Cada fila muestra: `run_id`, fecha/hora local formateada, badge de modelo (`qwen3:14b`, `qwen3:32b`, `calibrated`, etc.), pass rate con color semántico (`15/24 · 62.5%`), estado (`COMPLETA`, `PARCIAL`, `EN CURSO`, `DETENIDA`), duración total (`74.1m`), tokens totales y botón de borrado (icono papelera con `aria-label="Eliminar informe <run_id>"`).
  - **Protección de corridas base (`1A`):** las carpetas `baseline-v0` y `fase*` (ej. `fase4-comms..fase9-cuentas`) muestran badge `Base protegida` y **no** tienen botón de borrado (solo lectura; backend responde `403`). Todas las corridas `live-*`, `eval-*` y corridas ad-hoc sí son borrables manualmente una vez finalizadas/detenidas.
  - Indicador `EN CURSO` cuando una corrida activa está escribiendo resultados incrementales en disco (con botón de borrado deshabilitado mientras corre; `409` en backend).
- **Panel derecho (Lector directo en página):**
  - Header de informe: título (`run_id`), metadatos (`model_key`, `mode`, `harness_version`, fecha, `db_target`, estado completo/parcial, duración total, tokens, costo), botones `Descargar REPORT.md` y `Eliminar informe` (oculto/deshabilitado si es protegida o en curso).
  - Sub-tabs del lector:
    1. **`Informe (REPORT.md)`:** renderizador Markdown propio a DOM seguro soportando encabezados (`#`, `##`, `###`), listas con `**negrita**` y `` `código` ``, tablas GFM (con alineación numérica y badges visuales en columnas Pass/Fail/Timeout), bloques de código y párrafos. Incluye toggle `Ver texto plano` para inspeccionar el `.md` crudo. Si una corrida histórica no tiene `REPORT.md` pero sí `summary.json`, genera vista equivalente a partir de `summary.json`.
    2. **`Tareas y Checks`:** tabla interactiva de todas las tareas de la corrida (filtro por categoría `code | research | governance | coordination` y `Solo fallidas`). Al hacer clic en una fila, carga bajo demanda `GET /api/reports/:runId/tasks/:taskId` mostrando: prompt de la tarea, checks deterministas (cada check con PASS/FAIL y detalle), respuesta final del agente, error/failure_trace si falló y métricas de eficiencia.
    3. **`Código / Diffs guardados` (`3A`):** muestra los diffs y archivos guardados en el campo aditivo `file_changes` de `transcripts/*.json` para corridas nuevas, reutilizando el mismo componente visor de diff de la pestaña `En vivo`. En las corridas históricas previas a esta mejora (sin `file_changes`), muestra aviso claro *"Sin diffs guardados en esta corrida histórica"* y, si `failure_trace.workspace_diff` registró nombres de archivos tocados, lista esas rutas.
- **Confirmación de borrado manual (`<dialog id="delete-report-dialog">`):**
  - Muestra `run_id`, fecha, modelo y confirmación explícita: *"Se eliminará de disco la carpeta del informe (`evals/results/<run_id>`). Esta acción no se puede deshacer."*
  - Botón `Cancelar` con `autofocus` (acción segura) y botón `Eliminar definitivamente` en rojo.
  - Al confirmar, llama `DELETE /api/reports/:runId`, actualiza lista y limpia el lector (seleccionando el informe siguiente si existe).

---

### 5.2 Sistema Visual y Tokens (`frontend-design`)

#### Paleta Base (6 valores nombrados + 2 semánticos)
- `--bg-canvas: #09080f` (fondo principal mate profundo, sin degradados pesados)
- `--bg-panel: #110f1a` (superficie de contenedores y panes)
- `--bg-elevated: #191627` (headers de panes, controles, filas seleccionadas)
- `--ink-primary: #f2efe9` (texto principal hueso cálido, contraste AAA sobre paneles)
- `--accent-iris: #8b5cf6` (selección, foco de teclado, fase pensando, loops)
- `--signal-lime: #a3e635` (ejecución viva, PASS, CTA principal, diff `+`)
- Semánticos: `--warn-amber: #f59e0b` (stalls / warnings), `--danger-rose: #f43f5e` (fallos / fugas / diff `-` / borrado).
- Bordes hairline disciplinados: `1px solid rgba(167, 139, 250, 0.16)` (sin sombras genéricas ni tarjetas idénticas).

#### Tipografía
- UI y encabezados: `'Space Grotesk', 'Inter', system-ui, sans-serif` (sentence case; sin ALL-CAPS con letter-spacing exagerado).
- Datos, código, diffs, relojes y rutas: `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace` con `font-variant-numeric: tabular-nums`.

#### Revisión Anti-Cliché (Pass 2)
- Se descarta el patrón de "grilla de cards iguales con glow y sombras": el workspace usa paneles divididos por bordes hairline tipo instrumento de laboratorio, y la atención visual se concentra en dos elementos con significado real: la **fase activa del stepper** y las **líneas `+`/`-` del código en vivo**.
- Se elimina cualquier label decorativo redundante; cada número o etiqueta cumple una función diagnóstica directa.
- `prefers-reduced-motion: reduce` desactiva pulsos y partículas SVG; `:focus-visible` usa anillo `2px solid var(--accent-iris)` con `outline-offset: 2px`.

---

### 5.3 Contrato Backend, Eventos en Vivo y Persistencia de Informes

#### A. Nuevo evento `file.changed` + captura en ambos motores
Payload enviado a `POST /api/live/event`:
```json
{
  "type": "file.changed",
  "run_id": "live-1797...",
  "task_id": "eval-code-01",
  "rel_path": "src/pricing.js",
  "action": "edited",
  "content": "export function calculateUsageCost(...) { ... }",
  "diff": "@@ -12,4 +12,9 @@\n ...",
  "lines_added": 7,
  "lines_removed": 2,
  "bytes": 1420,
  "truncated": false,
  "source": "local_tool",
  "ts": "2026-12-22T17:10:02.100Z"
}
```
Límites de seguridad y rendimiento:
- `content` acotado a `64 KB` (`65536` chars), `diff` acotado a `32 KB` (`32768` chars), `truncated: true` cuando recorta.
- Todo texto redactado con `redactMotherPromptMarkers` (R-02).
- Archivos binarios (detección por byte NUL en primeros 1024 bytes o extensión de imagen/binario) se reportan con `binary: true`, `content: null`, `diff: null` y tamaño en bytes.

**Fuente 1 — `src/adapters/openai-compat.mjs` (modelos locales Colab/Kaggle):**
- Antes de ejecutar `edit_file` / `write_file` en `executeLocalTool`, guarda snapshot del contenido previo (`prevContent` o `null` si no existía).
- Tras `result.ok === true`, lee el archivo actualizado desde `cwd` (reutilizando `resolveInsideCwd`), genera diff unificado compacto (helper puro en JS `buildUnifiedDiff(prev, next, relPath)` en `src/visor/diff-utils.mjs` o `src/adapters/local-tools.mjs` para no depender de git ni procesos extra) y dispara:
  `request.onStreamEvent({ type: 'file_changed', step_index: turn, tool_name: tName, rel_path: relPath, action: prevContent === null ? 'created' : 'edited', content, diff, lines_added, lines_removed, bytes, truncated, sha256 })`.
- `evals/run-eval.mjs` reenvía `sev.type === 'file_changed'` vía `visorEmit({ type: 'file.changed', ... })`.

**Fuente 2 — Watcher de `workdir` + persistencia aditiva de diffs (`3A`) + guardado incremental/SIGTERM (`2A`) en `evals/run-eval.mjs`:**
- **Watcher en vivo:** al comenzar `executeTrial` (cuando `activeVisorUrl` está activo, y también captura final en `finally` aunque no haya visor para guardar `file_changes` en transcript), construye un mapa baseline `{ relPath -> { mtimeMs, size, sha256, content } }` del `workdir` inicial (excluyendo `.git`, `node_modules`, `.eval-t5-artifacts`).
- Un timer liviano cada `500 ms` (`unref()`) escanea los archivos del `workdir` (máx. 200 archivos, límite de tamaño 256 KB por archivo), compara `(mtimeMs, size)` y solo hashea si cambió.
- Si detecta creación, edición o borrado cuyo `sha256` no fue ya emitido por el stream del adapter (`seenFileHashes` por `(relPath, sha256)`), calcula diff contra el baseline inicial del `workdir` (para mostrar el diff acumulado limpio de la tarea), aplica `redactMotherPromptMarkers`, y emite `visorEmit({ type: 'file.changed', source: 'workdir_watcher', ... })`.
- **Campo aditivo `file_changes` en `transcripts/*.json` (`3A`):** antes de limpiar `workdir`, realiza un barrido final contra el baseline y adjunta a `_transcript.file_changes` un arreglo acotado (máx. 20 archivos, `diff` máx. 32 KB y `content` máx. 64 KB por archivo, redactado R-02) con `{ rel_path, action, lines_added, lines_removed, bytes, truncated, binary, diff, content }`. No rompe ningún campo existente de `eval_run.json`, `summary.json` ni `REPORT.md`.
- **Persistencia incremental y flush en `SIGTERM` (`2A`):**
  - Al terminar **cada tarea** dentro del bucle de `run-eval.mjs`, persiste de forma atómica (`writeFileSync` a `.tmp` + `renameSync`) en `evals/results/<run_id>/`: el transcript nuevo en `transcripts/`, más `eval_run.json`, `summary.json` y `REPORT.md` actualizados con `run_status: 'running'`, `planned_tasks: selected.length`, `completed_tasks: results.length`.
  - Registra handler de `SIGTERM`/`SIGINT`: marca bandera `stopRequested = true`, aborta ordenadamente la tarea/bucle en curso, hace flush final atómico en `evals/results/<run_id>/` con `run_status: 'stopped'` (marcando encabezado `Estado: Detenida manualmente (N/24 tareas)` en `REPORT.md`), emite `run.finished` (`status: 'stopped'`) y cierra con cleanup limpio de `workdir` y spans T5/T6.
  - En `LiveVisorHub.stopBancaRun()`, envía `SIGTERM` al process group y otorga una ventana de gracia (`4000 ms`) para que `run-eval.mjs` complete el flush parcial antes de forzar `SIGKILL` si no salió; emite `reports_updated` al cerrar.

#### B. Evolución de `LiveVisorHub` (`src/visor/live-hub.mjs`)
1. **Ingesta de `run.warmup` y `run.aborted`:**
   - `run.warmup`: actualiza estado de fase `warmup` en `this.state.run` (resultado `ok`, `context_length`, `strategy`, `elapsed_ms`) y en la tarea/snapshot.
   - `run.aborted`: registra razón de aborto/circuit-breaker en `this.state.run.error_message`, marca fase/estado como error y emite snapshot.
2. **Estado de proceso estructurado por tarea (`process_phase` + `phase_states` + `steps` + `files`):**
   - `process_phase`: `'warmup' | 'prompt' | 'thinking' | 'editing' | 'verifying' | 'closed'`.
   - `phase_states`: objeto con estado por cada una de las 6 fases (`pending | active | done | stalled | error | skipped`) y `detail` corto actualizado automáticamente según eventos (`run.warmup`, `task.arrived`, `llm.thought`/`llm.waiting`, `component.event` de tools, `file.changed`, `task.stall`, `task.completed`).
   - `steps`: arreglo acotado (máx. 120 entradas por tarea) con historial cronológico de tools y hitos (`ts`, `elapsed_ms`, `kind`, `name`, `target`, `status`, `exit_code`, `detail`).
   - `files`: mapa/arreglo por `rel_path` con `{ rel_path, action, content, diff, lines_added, lines_removed, bytes, truncated, binary, updated_at, revisions }`.
   - **SSE dedicado `event: file_changed`**: cuando llega `file.changed`, además de actualizar el estado en memoria (incluido en `/api/live/snapshot` sin inflar `event: delta` de `llm.thought`), el hub transmite un frame SSE `event: file_changed` con el cambio exacto del archivo + actualización de `phase_states`. Así el editor en vivo se pinta al instante y `event: delta` sigue por debajo de `3 KB` (preservando VL-3).
   - Al emitir `run.finished`, el hub también difunde `event: reports_updated` para que la pestaña `Informes` recargue automáticamente la nueva corrida persistida.
3. **Alineación del launcher (`_spawnBancaProcess` y `launchBancaRun`):**
   - Eliminar el hardcode `--timeout-ms 300000` cuando se usa `openaiCompatUrl`, permitiendo heredar el techo oficial de `30 min` (`1800000 ms`) de `evals/run-eval.mjs` (solo pasar `--timeout-ms` si el caller lo solicita explícitamente).
   - Default de `tasksSelector` cambiado a `'all'` (tanda completa 24 tareas).
   - Soporte para parámetro unificado `engine` (`agy_calibrated`, `agy_chico`, `agy_grande`, `colab_t4`, `kaggle_2xt4`, `parallel_14b_32b`) en `POST /api/live/launch`, manteniendo 100% compatibilidad con el payload previo (`model_policy`, `model`, `cheap_model`, `provider`, `openai_compat_url`, `parallel`, `tasks`).
   - `/api/live/config` agrega `default_tasks: 'all'`, `harness_limits: { task_timeout_ms: 1800000, task_budget_max_tokens: 100000, tasks_in_full_bank: 24 }` y el listado `engines`.

#### C. Módulo de Informes Persistentes (`src/visor/reports-store.mjs` + rutas en `src/visor/server.mjs`)
Nuevo módulo dedicado `src/visor/reports-store.mjs` operando sobre `evalsResultsDir` (default `DEFAULT_EVALS_RESULTS_DIR = /home/salem/dev/inagate-bridge-staging/evals/results`, configurable por opción para tests aislados):

1. **`GET /api/reports`**
   - Escanea en tiempo real (sin caché obsoleta) todos los subdirectorios de `evals/results/`.
   - Regla de protección (`1A`): marca `protected: true` para `run_id === 'baseline-v0'` o `/^fase\d/i.test(run_id)` (corridas de referencia canónicas del repo); `protected: false` para corridas `live-*`, `eval-*` y cualquier otra corrida ad-hoc.
   - Por cada directorio válido (que contenga al menos uno de `summary.json`, `eval_run.json` o `REPORT.md`), devuelve metadatos normalizados:
     `run_id`, `created_at` (del JSON o `mtime` del directorio), `model_key`, `mode`, `harness_version`, `run_status` (`completed | running | stopped | partial`), `planned_tasks`, `total_tasks`, `total_trials`, `passed_trials`, `outcome_pass_rate`, `total_tokens`, `total_duration_ms`, `avg_duration_ms`, `has_report_md`, `has_summary`, `has_transcripts`, `protected`, `is_running` (true si está en `liveHub._activeChildren`).
   - Ordenado descendente por `created_at`.

2. **`GET /api/reports/:runId`**
   - Valida `runId` (solo `/^[a-zA-Z0-9._-]+$/`, verificación de contención real dentro de `evalsResultsDir`).
   - Devuelve `{ ok: true, report: { meta, report_md, summary, tasks, files_summary } }`.
   - `tasks` consolida `summary.tasks` + checks resumidos/duración/error de `eval_run.json` + lista de archivos tocados extraídos de `transcript.file_changes` (corridas nuevas) o fallback `failure_trace.workspace_diff` (históricas).
   - Redacta cualquier marcador R-02 antes de responder.

3. **`GET /api/reports/:runId/tasks/:taskId`**
   - Lee el transcript correspondiente en `evals/results/<runId>/transcripts/<taskId>-*.json` y devuelve `task_prompt`, `response_text`, `deterministic` (checks), `efficiency_metrics`, `error`, `error_detail`, `failure_trace`, `file_changes` (arreglo de diffs/archivos si existe; `null` en históricas), `workspace_diff` (fallback si existe) y `harness_context_meta` (sanitizado R-02).

4. **`GET /api/reports/:runId/raw`**
   - Sirve `REPORT.md` con `Content-Type: text/markdown; charset=utf-8` y `Content-Disposition: attachment; filename="<runId>-REPORT.md"` para descarga directa.

5. **`DELETE /api/reports/:runId`**
   - Validación estricta anti-traversal (`runId` regex + `path.resolve` + `realpathSync` padre === `realpathSync(resultsDir)` + target es directorio directo hijo).
   - Rechaza con `403 Forbidden` si `isProtectedReport(runId)` (`baseline-v0` o `fase*`, decisión `1A`).
   - Rechaza con `409 Conflict` si `runId` corresponde a una corrida en ejecución en `liveHub`.
   - Elimina recursivamente solo `evals/results/<runId>` y difunde evento SSE `reports_updated`.
   - Devuelve `200 { ok: true, deleted: runId }`. Nunca existen purgas automáticas ni TTL.

---

## 6. Decisiones tomadas por el diseñador (para tu chequeo) y decisiones dejadas al Plan

### Decisiones fijadas como propuestas nuestras
- **Límites de payload de código en vivo:** contenido acotado a `64 KB`, diff a `32 KB`, máx. `20` archivos en `file_changes` por tarea (con bandera `truncated: true` y detección de binarios), para no congelar el SSE ni inflar transcripts.
- **Polling del watcher en `run-eval.mjs`:** intervalo `500 ms` por `(mtimeMs, size)` + SHA-256 deduplicado contra eventos `openai-compat`, evitando flakiness de `fs.watch` recursivo en Linux.
- **Ventana de gracia al detener:** `stopBancaRun` da `4000 ms` tras `SIGTERM` para que `run-eval.mjs` escriba el informe parcial atómico antes de escalar a `SIGKILL`.
- **Renderizado Markdown sin dependencias:** parser DOM nativo (`document.createElement`) en `app.js` sin `innerHTML`, manteniendo CSP `default-src 'self'` sin CDNs.
- **Compatibilidad de tests `VL-1..VL-14`:** `<dialog id="connections-dialog">` y botón principal conservan textos/hooks verificados por VL-3 mientras la pantalla principal queda limpia sin los 3 cuadros grandes.

### Decisiones dejadas al Plan / Implementador
- Algoritmo interno del helper de diff unificado en JS (LCS acotado por líneas con fallback de reemplazo limpio para archivos > 1500 líneas).
- Organización exacta de módulos CSS/JS y breakpoints responsivos dentro de `src/visor/public/`.
- Estructura de los nuevos casos de prueba (`VL-15+` en `inagate-bridge-connect` y tests de watcher + guardado incremental/SIGTERM en `inagate-bridge-staging`).

---

## 7. Criterios de Aceptación y Verificación
1. `node tests/test_visor_fase1_suite.mjs` en `inagate-bridge-connect`: 100% PASS (VL-1..VL-14 existentes + nuevos tests para: launch default 24 tareas sin `--timeout-ms 300000`, evento `file.changed` + fases de proceso en `LiveVisorHub` y `openai-compat.mjs`, API `/api/reports` listar/leer/transcript/descargar/borrar + seguridad path-traversal + bloqueo 409 en corrida activa).
2. `node tests/test_eval_harness_improvements_suite.mjs` en `inagate-bridge-staging`: 100% PASS incluyendo prueba del watcher de `workdir` emitiendo `file.changed` con diff y redacción R-02.
3. Validación visual y funcional real contra el servidor `inagate-visor.service` (puerto 3010): carga limpia sin cuadros grandes, selector unificado + modal Conexiones funcional, pestaña `En vivo` con stepper + código en vivo (probado con corrida/eventos reales), pestaña `Informes` listando corridas reales de `evals/results/*`, leyendo `REPORT.md` y probando borrado manual sobre un informe de prueba temporal.
