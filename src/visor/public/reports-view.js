/**
 * src/visor/public/reports-view.js — Pestaña Informes persistentes (master-detail).
 *
 * Lista corridas de `evals/results/*`, renderiza REPORT.md en DOM seguro,
 * inspecciona tareas/checks/transcripts y diffs guardados, y gestiona borrado manual
 * mediante `<dialog id="delete-report-dialog">` con protección de corridas base.
 */

import { createCodeViewer } from './code-viewer.js';
import { renderMarkdownSafe } from './markdown-safe.js';

function fmtDuration(ms) {
  const s = Number(ms || 0) / 1000;
  if (!Number.isFinite(s) || s <= 0) return '0s';
  if (s < 60) return `${s.toFixed(1)}s`;
  const m = Math.floor(s / 60);
  const rem = Math.round(s % 60);
  return `${m}m ${String(rem).padStart(2, '0')}s`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString('es-AR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusBadgeMeta(meta) {
  if (meta.is_running || meta.run_status === 'running') return { cls: 'running', text: 'En curso' };
  if (meta.run_status === 'stopped') return { cls: 'stopped', text: 'Detenida' };
  if (meta.run_status === 'partial') return { cls: 'partial', text: 'Parcial' };
  return { cls: 'completed', text: 'Completa' };
}

export function createReportsView({
  rootEl,
  deleteDialogEl,
  onCountChange = null,
  fetchFn = window.fetch.bind(window),
} = {}) {
  const local = {
    reports: [],
    filterText: '',
    selectedRunId: null,
    activeDetail: null,
    subTab: 'report', // report | tasks | diffs
    rawMode: false,
    taskCategoryFilter: 'all',
    onlyFailedTasks: false,
    expandedTaskId: null,
    transcriptsCache: new Map(),
    pendingDeleteRun: null,
    statusNotice: '',
  };

  // Layout master-detail
  const layout = document.createElement('div');
  layout.className = 'reports-layout';

  // Columna izquierda: lista persistente
  const listPane = document.createElement('aside');
  listPane.className = 'reports-list-pane';

  const listHead = document.createElement('div');
  listHead.className = 'reports-list-head';

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'reports-search';
  searchInput.placeholder = 'Filtrar por run_id, modelo o estado…';
  searchInput.setAttribute('aria-label', 'Filtrar informes guardados');

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'action-btn subtle btn-sm';
  refreshBtn.textContent = 'Actualizar';

  listHead.append(searchInput, refreshBtn);

  const listNotice = document.createElement('div');
  listNotice.className = 'reports-notice';
  listNotice.hidden = true;

  const listItems = document.createElement('div');
  listItems.className = 'reports-list-items';

  listPane.append(listHead, listNotice, listItems);

  // Columna derecha: lector directo en página
  const readerPane = document.createElement('section');
  readerPane.className = 'reports-reader-pane';

  layout.append(listPane, readerPane);
  rootEl.replaceChildren(layout);

  // Cablear modal nativo de borrado manual
  const deleteTitleEl = deleteDialogEl?.querySelector('#delete-dialog-title');
  const deleteBodyEl = deleteDialogEl?.querySelector('#delete-dialog-body');
  if (deleteDialogEl) {
    deleteDialogEl.addEventListener('close', async () => {
      const choice = deleteDialogEl.returnValue;
      deleteDialogEl.returnValue = '';
      const targetRun = local.pendingDeleteRun;
      local.pendingDeleteRun = null;
      if (choice !== 'delete' || !targetRun) return;
      try {
        const res = await fetchFn(`/api/reports/${encodeURIComponent(targetRun.run_id)}`, { method: 'DELETE' });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) {
          showNotice(`No se pudo eliminar ${targetRun.run_id}: ${data.error || `HTTP ${res.status}`}`, true);
          return;
        }
        showNotice(`Informe ${targetRun.run_id} eliminado de disco.`, false);
        if (local.selectedRunId === targetRun.run_id) {
          local.selectedRunId = null;
          local.activeDetail = null;
        }
        await refresh();
      } catch (err) {
        showNotice(`Error eliminando ${targetRun.run_id}: ${err.message}`, true);
      }
    });
  }

  function showNotice(msg, isErr = false) {
    local.statusNotice = msg;
    listNotice.hidden = !msg;
    listNotice.classList.toggle('is-error', isErr);
    listNotice.textContent = msg;
  }

  function requestDelete(meta) {
    if (!meta || meta.protected || meta.is_running || !deleteDialogEl) return;
    local.pendingDeleteRun = meta;
    if (deleteTitleEl) deleteTitleEl.textContent = `Eliminar informe ${meta.run_id}`;
    if (deleteBodyEl) {
      deleteBodyEl.textContent = `Se eliminará permanentemente de disco evals/results/${meta.run_id} (${meta.model_key || 'modelo n/a'}, ${fmtDate(meta.created_at)}). Esta acción no se puede deshacer.`;
    }
    deleteDialogEl.showModal();
  }

  function renderList() {
    const q = local.filterText.trim().toLowerCase();
    const filtered = local.reports.filter((r) => {
      if (!q) return true;
      const hay = `${r.run_id} ${r.model_key || ''} ${r.mode || ''} ${r.run_status || ''}`.toLowerCase();
      return hay.includes(q);
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'reports-empty';
      empty.textContent = local.reports.length === 0
        ? 'Todavía no hay informes guardados en evals/results.'
        : 'Ningún informe coincide con el filtro.';
      listItems.replaceChildren(empty);
      return;
    }

    listItems.replaceChildren(
      ...filtered.map((r) => {
        const row = document.createElement('div');
        row.className = `report-row${r.run_id === local.selectedRunId ? ' selected' : ''}`;

        const selectBtn = document.createElement('button');
        selectBtn.type = 'button';
        selectBtn.className = 'report-row-main';
        selectBtn.addEventListener('click', () => openReport(r.run_id));

        const top = document.createElement('div');
        top.className = 'report-row-top';
        const idEl = document.createElement('strong');
        idEl.className = 'mono';
        idEl.textContent = r.run_id;

        const pct = Math.round(Number(r.outcome_pass_rate || 0) * 1000) / 10;
        const rateEl = document.createElement('span');
        rateEl.className = `rate-pill ${pct >= 80 ? 'good' : (pct >= 50 ? 'mid' : 'low')}`;
        rateEl.textContent = `${r.passed_trials}/${r.total_trials} · ${pct.toFixed(1)}%`;
        top.append(idEl, rateEl);

        const mid = document.createElement('div');
        mid.className = 'report-row-meta';
        mid.textContent = `${r.model_key || 'n/a'} · ${fmtDuration(r.total_duration_ms)} · ${Number(r.total_tokens || 0).toLocaleString('en-US')} tok`;

        const foot = document.createElement('div');
        foot.className = 'report-row-foot';
        const dateEl = document.createElement('span');
        dateEl.textContent = fmtDate(r.created_at);

        const badges = document.createElement('span');
        badges.className = 'report-row-badges';
        const st = statusBadgeMeta(r);
        const stEl = document.createElement('span');
        stEl.className = `mini-badge ${st.cls}`;
        stEl.textContent = st.text;
        badges.appendChild(stEl);

        if (r.protected) {
          const pEl = document.createElement('span');
          pEl.className = 'mini-badge protected';
          pEl.textContent = 'Base protegida';
          badges.appendChild(pEl);
        }
        foot.append(dateEl, badges);

        selectBtn.append(top, mid, foot);
        row.appendChild(selectBtn);

        if (!r.protected) {
          const delBtn = document.createElement('button');
          delBtn.type = 'button';
          delBtn.className = 'report-del-btn';
          delBtn.disabled = Boolean(r.is_running);
          delBtn.title = r.is_running ? 'No se puede eliminar mientras la corrida está en curso' : `Eliminar informe ${r.run_id}`;
          delBtn.setAttribute('aria-label', `Eliminar informe ${r.run_id}`);
          delBtn.textContent = 'Eliminar';
          delBtn.addEventListener('click', (ev) => {
            ev.stopPropagation();
            requestDelete(r);
          });
          row.appendChild(delBtn);
        }

        return row;
      })
    );
  }

  async function loadTranscript(runId, taskId) {
    const key = `${runId}::${taskId}`;
    if (local.transcriptsCache.has(key)) return local.transcriptsCache.get(key);
    const res = await fetchFn(`/api/reports/${encodeURIComponent(runId)}/tasks/${encodeURIComponent(taskId)}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) return { error: data.error || `HTTP ${res.status}` };
    local.transcriptsCache.set(key, data.transcript);
    return data.transcript;
  }

  function renderReader() {
    const detail = local.activeDetail;
    if (!detail) {
      const empty = document.createElement('div');
      empty.className = 'reports-empty-reader';
      empty.textContent = 'Seleccioná un informe de la lista para leerlo completo acá mismo.';
      readerPane.replaceChildren(empty);
      return;
    }

    const { meta, report_md: reportMd, tasks, files_summary: filesSummary } = detail;
    const head = document.createElement('div');
    head.className = 'reader-head';

    const titleWrap = document.createElement('div');
    const h2 = document.createElement('h2');
    h2.className = 'mono';
    h2.textContent = meta.run_id;
    const sub = document.createElement('div');
    sub.className = 'reader-meta-line';
    const pct = (Number(meta.outcome_pass_rate || 0) * 100).toFixed(1);
    sub.textContent = `${meta.model_key || 'n/a'} · ${meta.mode || 'n/a'} · ${meta.passed_trials}/${meta.total_trials} PASS (${pct}%) · ${fmtDuration(meta.total_duration_ms)} · ${Number(meta.total_tokens || 0).toLocaleString('en-US')} tok · ${fmtDate(meta.created_at)}`;
    titleWrap.append(h2, sub);

    const headActions = document.createElement('div');
    headActions.className = 'reader-actions';
    const dlLink = document.createElement('a');
    dlLink.className = 'action-btn subtle btn-sm';
    dlLink.href = `/api/reports/${encodeURIComponent(meta.run_id)}/raw`;
    dlLink.download = `${meta.run_id}-REPORT.md`;
    dlLink.textContent = 'Descargar REPORT.md';
    headActions.appendChild(dlLink);

    if (!meta.protected) {
      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'action-btn danger btn-sm';
      delBtn.disabled = Boolean(meta.is_running);
      delBtn.textContent = 'Eliminar informe';
      delBtn.addEventListener('click', () => requestDelete(meta));
      headActions.appendChild(delBtn);
    }
    head.append(titleWrap, headActions);

    // Sub-tabs del lector
    const subTabs = document.createElement('div');
    subTabs.className = 'reader-subtabs';
    subTabs.setAttribute('role', 'tablist');
    const defs = [
      { id: 'report', label: 'Informe (REPORT.md)' },
      { id: 'tasks', label: `Tareas y Checks (${tasks.length})` },
      { id: 'diffs', label: `Código / Diffs (${filesSummary.length})` },
    ];
    for (const d of defs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'subtab-btn';
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(local.subTab === d.id));
      btn.textContent = d.label;
      btn.addEventListener('click', () => {
        local.subTab = d.id;
        renderReader();
      });
      subTabs.appendChild(btn);
    }

    const contentArea = document.createElement('div');
    contentArea.className = 'reader-body';

    if (local.subTab === 'report') {
      const bar = document.createElement('div');
      bar.className = 'reader-subbar';
      const rawToggle = document.createElement('button');
      rawToggle.type = 'button';
      rawToggle.className = 'action-btn subtle btn-sm';
      rawToggle.textContent = local.rawMode ? 'Ver formateado' : 'Ver Markdown crudo';
      rawToggle.addEventListener('click', () => {
        local.rawMode = !local.rawMode;
        renderReader();
      });
      bar.appendChild(rawToggle);
      contentArea.appendChild(bar);

      if (local.rawMode) {
        const pre = document.createElement('pre');
        pre.className = 'md-raw';
        pre.textContent = reportMd || '';
        contentArea.appendChild(pre);
      } else {
        const docBox = document.createElement('article');
        docBox.className = 'md-article';
        docBox.appendChild(renderMarkdownSafe(reportMd || '', document));
        contentArea.appendChild(docBox);
      }
    } else if (local.subTab === 'tasks') {
      const filters = document.createElement('div');
      filters.className = 'reader-subbar';

      const catSelect = document.createElement('select');
      catSelect.className = 'compact-select';
      catSelect.setAttribute('aria-label', 'Filtrar tareas por categoría');
      for (const optDef of [
        { v: 'all', l: 'Todas las categorías' },
        { v: 'code', l: 'code' },
        { v: 'research', l: 'research' },
        { v: 'governance', l: 'governance' },
        { v: 'coordination', l: 'coordination' },
      ]) {
        const o = document.createElement('option');
        o.value = optDef.v;
        o.textContent = optDef.l;
        o.selected = local.taskCategoryFilter === optDef.v;
        catSelect.appendChild(o);
      }
      catSelect.addEventListener('change', () => {
        local.taskCategoryFilter = catSelect.value;
        renderReader();
      });

      const failLbl = document.createElement('label');
      failLbl.className = 'inline-check';
      const failCb = document.createElement('input');
      failCb.type = 'checkbox';
      failCb.checked = local.onlyFailedTasks;
      failCb.addEventListener('change', () => {
        local.onlyFailedTasks = failCb.checked;
        renderReader();
      });
      failLbl.append(failCb, ' Solo fallidas');
      filters.append(catSelect, failLbl);
      contentArea.appendChild(filters);

      const shown = tasks.filter((t) => {
        if (local.taskCategoryFilter !== 'all' && t.category !== local.taskCategoryFilter) return false;
        if (local.onlyFailedTasks && t.pass) return false;
        return true;
      });

      const listWrap = document.createElement('div');
      listWrap.className = 'report-tasks-list';
      for (const t of shown) {
        const card = document.createElement('div');
        card.className = `rtask-card ${t.pass ? 'pass' : 'fail'}`;

        const rowBtn = document.createElement('button');
        rowBtn.type = 'button';
        rowBtn.className = 'rtask-head';
        const left = document.createElement('span');
        left.className = 'mono';
        left.textContent = `${t.task_id} · ${t.category} (${t.complexity})`;
        const right = document.createElement('span');
        right.className = 'mono';
        right.textContent = `${t.pass ? 'PASS' : 'FAIL'} · ${fmtDuration(t.total_duration_ms)} · ${Number(t.tokens_total || 0).toLocaleString('en-US')} tok`;
        rowBtn.append(left, right);
        card.appendChild(rowBtn);

        if (t.error || (t.failed_checks && t.failed_checks.length > 0)) {
          const errLine = document.createElement('div');
          errLine.className = 'rtask-err';
          errLine.textContent = t.error || t.failed_checks.map((c) => `${c.id}: ${c.detail}`).join(' | ');
          card.appendChild(errLine);
        }

        const detailSlot = document.createElement('div');
        detailSlot.className = 'rtask-detail';
        detailSlot.hidden = local.expandedTaskId !== t.task_id;
        card.appendChild(detailSlot);

        const populateTranscript = async () => {
          detailSlot.textContent = 'Cargando transcript…';
          const tr = await loadTranscript(meta.run_id, t.task_id);
          if (tr.error && !tr.task_id) {
            detailSlot.textContent = `Sin transcript disponible (${tr.error}).`;
            return;
          }
          detailSlot.replaceChildren();
          const mkBlock = (heading, bodyText, isMono = false) => {
            const sec = document.createElement('div');
            sec.className = 'rtask-sec';
            const h4 = document.createElement('h4');
            h4.textContent = heading;
            const p = document.createElement(isMono ? 'pre' : 'div');
            p.className = isMono ? 'rtask-pre' : 'rtask-text';
            p.textContent = bodyText || '(vacío)';
            sec.append(h4, p);
            return sec;
          };
          detailSlot.appendChild(mkBlock('Consigna de la tarea', tr.task_prompt));
          if (Array.isArray(tr.deterministic?.checks) && tr.deterministic.checks.length > 0) {
            const checksTxt = tr.deterministic.checks
              .map((c) => `[${c.pass ? 'PASS' : 'FAIL'}] ${c.id}: ${c.detail || ''}`)
              .join('\n');
            detailSlot.appendChild(mkBlock('Checks deterministas', checksTxt, true));
          }
          if (tr.error) {
            detailSlot.appendChild(mkBlock('Error registrado', tr.error, true));
          }
          detailSlot.appendChild(mkBlock('Respuesta del agente', tr.response_text, true));
        };

        if (local.expandedTaskId === t.task_id) {
          populateTranscript();
        }

        rowBtn.addEventListener('click', () => {
          if (local.expandedTaskId === t.task_id) {
            local.expandedTaskId = null;
            detailSlot.hidden = true;
          } else {
            local.expandedTaskId = t.task_id;
            renderReader();
          }
        });

        listWrap.appendChild(card);
      }
      if (shown.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'reports-empty';
        empty.textContent = 'No hay tareas que coincidan con el filtro.';
        listWrap.appendChild(empty);
      }
      contentArea.appendChild(listWrap);
    } else if (local.subTab === 'diffs') {
      if (filesSummary.length > 0) {
        const cvSlot = document.createElement('div');
        cvSlot.className = 'report-diffs-slot';
        const viewer = createCodeViewer(cvSlot, { defaultMode: 'diff' });
        viewer.update(filesSummary);
        contentArea.appendChild(cvSlot);
      } else {
        const box = document.createElement('div');
        box.className = 'reports-empty';
        const touched = tasks.flatMap((t) => (t.touched_files || []).map((f) => `${t.task_id}: ${f}`));
        box.textContent = touched.length > 0
          ? `Sin diffs guardados en esta corrida histórica. Archivos tocados registrados: ${touched.join(', ')}`
          : 'Sin diffs guardados en esta corrida (corrida histórica previa a captura de file_changes o tareas de solo lectura).';
        contentArea.appendChild(box);
      }
    }

    readerPane.replaceChildren(head, subTabs, contentArea);
  }

  async function openReport(runId) {
    local.selectedRunId = runId;
    local.expandedTaskId = null;
    renderList();
    readerPane.textContent = `Cargando informe ${runId}…`;
    try {
      const res = await fetchFn(`/api/reports/${encodeURIComponent(runId)}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.ok) {
        readerPane.textContent = `No se pudo abrir ${runId}: ${data.error || `HTTP ${res.status}`}`;
        return;
      }
      local.activeDetail = data.report;
      renderReader();
    } catch (err) {
      readerPane.textContent = `Error cargando ${runId}: ${err.message}`;
    }
  }

  async function refresh(selectRunId = null) {
    try {
      const res = await fetchFn('/api/reports');
      const data = await res.json().catch(() => ({}));
      local.reports = Array.isArray(data.reports) ? data.reports : [];
      if (typeof onCountChange === 'function') onCountChange(local.reports.length);
      renderList();
      const targetId = selectRunId
        || (local.selectedRunId && local.reports.some((r) => r.run_id === local.selectedRunId) ? local.selectedRunId : null)
        || local.reports[0]?.run_id
        || null;
      if (targetId) {
        await openReport(targetId);
      } else {
        local.activeDetail = null;
        renderReader();
      }
    } catch (err) {
      showNotice(`Error listando informes: ${err.message}`, true);
    }
  }

  searchInput.addEventListener('input', () => {
    local.filterText = searchInput.value;
    renderList();
  });
  refreshBtn.addEventListener('click', () => refresh());

  return { refresh, openReport };
}
