/**
 * src/visor/public/code-viewer.js — Visor reutilizable de código y diffs en vivo/guardados.
 *
 * Renderiza tabs por archivo con contadores +N/-M, toggle Diff | Archivo completo,
 * números de línea vieja/nueva y copia al portapapeles sin usar innerHTML.
 */

const ACTION_LABELS_ES = Object.freeze({
  writing: 'Escribiendo en vivo…',
  retry: 'Reintento (no aplicado)',
  created: 'Creado',
  edited: 'Editado',
  deleted: 'Borrado',
});

export function parseUnifiedDiffLines(diffText) {
  const raw = String(diffText || '').replace(/\r\n/g, '\n');
  if (!raw.trim()) return [];
  const lines = raw.split('\n');
  const out = [];
  let oldLine = null;
  let newLine = null;

  for (const line of lines) {
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      out.push({ kind: 'meta', oldLine: null, newLine: null, text: line });
      continue;
    }
    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      out.push({ kind: 'hunk', oldLine: null, newLine: null, text: line });
      continue;
    }
    if (line.startsWith('+') && oldLine !== null) {
      out.push({ kind: 'add', oldLine: null, newLine, text: line.slice(1) });
      newLine += 1;
      continue;
    }
    if (line.startsWith('-') && oldLine !== null) {
      out.push({ kind: 'del', oldLine, newLine: null, text: line.slice(1) });
      oldLine += 1;
      continue;
    }
    if (line.startsWith(' ') && oldLine !== null) {
      out.push({ kind: 'ctx', oldLine, newLine, text: line.slice(1) });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (line.startsWith('...[')) {
      out.push({ kind: 'meta', oldLine: null, newLine: null, text: line });
    }
  }
  return out;
}

function fileIdOf(f) {
  return f.key || (f.task_id ? `${f.task_id}::${f.rel_path}` : f.rel_path);
}

export function createCodeViewer(containerEl, {
  emptyMessage = 'Sin archivos escritos todavía — el código aparecerá acá en vivo cuando el modelo cree o edite archivos.',
  defaultMode = 'diff',
} = {}) {
  let currentFiles = [];
  let selectedKey = null;
  let viewMode = defaultMode === 'file' ? 'file' : 'diff';
  let copyFeedbackTimer = null;
  let lastRenderSig = null;

  const root = document.createElement('div');
  root.className = 'code-viewer';

  const toolbar = document.createElement('div');
  toolbar.className = 'cv-toolbar';

  const tabsStrip = document.createElement('div');
  tabsStrip.className = 'cv-tabs';
  tabsStrip.setAttribute('role', 'tablist');
  tabsStrip.setAttribute('aria-label', 'Archivos modificados');

  const actions = document.createElement('div');
  actions.className = 'cv-actions';

  const modeGroup = document.createElement('div');
  modeGroup.className = 'cv-segmented';

  const btnDiff = document.createElement('button');
  btnDiff.type = 'button';
  btnDiff.className = 'cv-seg-btn';
  btnDiff.textContent = 'Diff';

  const btnFile = document.createElement('button');
  btnFile.type = 'button';
  btnFile.className = 'cv-seg-btn';
  btnFile.textContent = 'Archivo';

  modeGroup.append(btnDiff, btnFile);

  const btnCopy = document.createElement('button');
  btnCopy.type = 'button';
  btnCopy.className = 'cv-copy-btn';
  btnCopy.textContent = 'Copiar';

  actions.append(modeGroup, btnCopy);
  toolbar.append(tabsStrip, actions);

  const metaBar = document.createElement('div');
  metaBar.className = 'cv-meta';
  metaBar.hidden = true;

  const body = document.createElement('div');
  body.className = 'cv-body';

  root.append(toolbar, metaBar, body);
  containerEl.replaceChildren(root);

  const computeSig = () => {
    const fSig = currentFiles
      .map((f) => `${fileIdOf(f)}:${f.revisions || 0}:${f.sha256 || ''}:${f.bytes || 0}:${f.action || ''}:${(f.content || '').length}:${(f.diff || '').length}:${f.error || ''}`)
      .join('|');
    return `${viewMode}::${selectedKey || ''}::${fSig}`;
  };

  const renderContent = (force = false) => {
    const nextSig = computeSig();
    if (!force && nextSig === lastRenderSig) return;
    lastRenderSig = nextSig;

    btnDiff.setAttribute('aria-pressed', String(viewMode === 'diff'));
    btnFile.setAttribute('aria-pressed', String(viewMode === 'file'));
    btnDiff.classList.toggle('active', viewMode === 'diff');
    btnFile.classList.toggle('active', viewMode === 'file');

    const activeFile = currentFiles.find((f) => fileIdOf(f) === selectedKey) || currentFiles[0] || null;
    if (!activeFile) {
      tabsStrip.replaceChildren();
      metaBar.hidden = true;
      btnCopy.disabled = true;
      const empty = document.createElement('div');
      empty.className = 'cv-empty';
      empty.textContent = emptyMessage;
      body.replaceChildren(empty);
      return;
    }

    selectedKey = fileIdOf(activeFile);
    btnCopy.disabled = Boolean(activeFile.binary);

    // Renderizar tabs de archivos
    tabsStrip.replaceChildren(
      ...currentFiles.map((f) => {
        const key = fileIdOf(f);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cv-tab';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(key === selectedKey));
        btn.title = f.task_id ? `${f.task_id} · ${f.rel_path}` : f.rel_path;

        const nameSpan = document.createElement('span');
        nameSpan.className = 'cv-tab-name';
        const shortPath = f.rel_path.split('/').slice(-2).join('/');
        nameSpan.textContent = f.task_id ? `${f.task_id}: ${shortPath}` : shortPath;

        const statsSpan = document.createElement('span');
        statsSpan.className = 'cv-tab-stats';
        if (f.action === 'writing') {
          const liveS = document.createElement('span');
          liveS.className = 'cv-stat-live';
          liveS.textContent = 'vivo';
          statsSpan.append(liveS);
        } else if (f.action === 'retry') {
          const retS = document.createElement('span');
          retS.className = 'cv-stat-retry';
          retS.textContent = 'reintento';
          statsSpan.append(retS);
        } else if (f.binary) {
          statsSpan.textContent = 'bin';
        } else {
          const addS = document.createElement('span');
          addS.className = 'cv-stat-add';
          addS.textContent = `+${f.lines_added || 0}`;
          const delS = document.createElement('span');
          delS.className = 'cv-stat-del';
          delS.textContent = `-${f.lines_removed || 0}`;
          statsSpan.append(addS, ' ', delS);
        }

        btn.append(nameSpan, statsSpan);
        btn.addEventListener('click', () => {
          selectedKey = key;
          renderContent();
        });
        return btn;
      })
    );

    // Barra meta del archivo
    metaBar.hidden = false;
    metaBar.className = `cv-meta${activeFile.action === 'writing' ? ' is-writing' : (activeFile.action === 'retry' ? ' is-retry' : '')}`;
    const actionLabel = ACTION_LABELS_ES[activeFile.action] || activeFile.action || 'Editado';
    const metaParts = [
      activeFile.rel_path,
      actionLabel,
      `${Number(activeFile.bytes || 0).toLocaleString('en-US')} B`,
    ];
    if (activeFile.revisions > 1) metaParts.push(`rev #${activeFile.revisions}`);
    if (activeFile.source) metaParts.push(activeFile.source);
    if (activeFile.truncated) metaParts.push('truncado');
    if (activeFile.error) metaParts.push(activeFile.error);
    metaBar.textContent = metaParts.join(' · ');

    if (activeFile.binary) {
      const binBox = document.createElement('div');
      binBox.className = 'cv-empty';
      binBox.textContent = `Archivo binario (${activeFile.rel_path} · ${activeFile.bytes || 0} bytes). Vista de texto deshabilitada.`;
      body.replaceChildren(binBox);
      return;
    }

    const useDiff = viewMode === 'diff' && Boolean(activeFile.diff && activeFile.diff.trim());
    const table = document.createElement('table');
    table.className = 'cv-code-table';
    const tbody = document.createElement('tbody');

    if (useDiff) {
      const parsed = parseUnifiedDiffLines(activeFile.diff);
      for (const ln of parsed) {
        const tr = document.createElement('tr');
        tr.className = `cv-line cv-line-${ln.kind}`;

        const tdOld = document.createElement('td');
        tdOld.className = 'cv-gutter';
        tdOld.textContent = ln.oldLine !== null ? String(ln.oldLine) : '';

        const tdNew = document.createElement('td');
        tdNew.className = 'cv-gutter';
        tdNew.textContent = ln.newLine !== null ? String(ln.newLine) : '';

        const tdSign = document.createElement('td');
        tdSign.className = 'cv-sign';
        tdSign.textContent = ln.kind === 'add' ? '+' : (ln.kind === 'del' ? '-' : (ln.kind === 'hunk' ? '@@' : ' '));

        const tdCode = document.createElement('td');
        tdCode.className = 'cv-code';
        tdCode.textContent = ln.text;

        tr.append(tdOld, tdNew, tdSign, tdCode);
        tbody.appendChild(tr);
      }
    } else {
      const content = activeFile.content ?? '';
      if (!content && activeFile.action === 'deleted') {
        const delBox = document.createElement('div');
        delBox.className = 'cv-empty';
        delBox.textContent = `Archivo eliminado (${activeFile.rel_path}). Cambiá a "Diff" para ver las líneas borradas.`;
        body.replaceChildren(delBox);
        return;
      }
      const rawLines = String(content).replace(/\r\n/g, '\n').split('\n');
      rawLines.forEach((text, idx) => {
        const tr = document.createElement('tr');
        tr.className = 'cv-line cv-line-ctx';

        const tdNum = document.createElement('td');
        tdNum.className = 'cv-gutter';
        tdNum.textContent = String(idx + 1);

        const tdCode = document.createElement('td');
        tdCode.className = 'cv-code';
        tdCode.textContent = text;

        tr.append(tdNum, tdCode);
        tbody.appendChild(tr);
      });
    }

    const wasNearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 48;
    table.appendChild(tbody);
    body.replaceChildren(table);
    if (activeFile.action === 'writing' && wasNearBottom) {
      body.scrollTop = body.scrollHeight;
    }
  };

  btnDiff.addEventListener('click', () => {
    viewMode = 'diff';
    renderContent(true);
  });
  btnFile.addEventListener('click', () => {
    viewMode = 'file';
    renderContent(true);
  });
  btnCopy.addEventListener('click', async () => {
    const activeFile = currentFiles.find((f) => fileIdOf(f) === selectedKey);
    if (!activeFile || activeFile.binary) return;
    const text = viewMode === 'diff' && activeFile.diff ? activeFile.diff : (activeFile.content || '');
    try {
      await navigator.clipboard.writeText(text);
      btnCopy.textContent = 'Copiado';
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => { btnCopy.textContent = 'Copiar'; }, 1400);
    } catch {
      btnCopy.textContent = 'Sin permiso';
      clearTimeout(copyFeedbackTimer);
      copyFeedbackTimer = setTimeout(() => { btnCopy.textContent = 'Copiar'; }, 1400);
    }
  });

  renderContent();

  return {
    update(files = [], { focusPath = null } = {}) {
      currentFiles = Array.isArray(files) ? files : [];
      if (focusPath) {
        const found = currentFiles.find((f) => f.rel_path === focusPath || fileIdOf(f) === focusPath);
        if (found) selectedKey = fileIdOf(found);
      } else if (!selectedKey || !currentFiles.some((f) => fileIdOf(f) === selectedKey)) {
        selectedKey = currentFiles.length > 0 ? fileIdOf(currentFiles[0]) : null;
      }
      renderContent();
    },
    clear() {
      currentFiles = [];
      selectedKey = null;
      lastRenderSig = null;
      renderContent(true);
    },
  };
}
