import { createCodeViewer } from './code-viewer.js';
import { createReportsView } from './reports-view.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_W = 204;
const NODE_H = 74;

const PHASE_DEFS = [
  { id: 'warmup', label: '1. Warmup' },
  { id: 'prompt', label: '2. Prompt' },
  { id: 'thinking', label: '3. Pensando' },
  { id: 'editing', label: '4. Editando' },
  { id: 'verifying', label: '5. Tests / EP-1' },
  { id: 'closed', label: '6. Cierre' },
];

const STAGE_LABELS_ES = {
  arrived: 'LLEGÓ',
  thinking: 'PENSANDO',
  stalled: 'TRABADO',
  paused_resumable: 'PAUSA REANUDABLE',
  passed: 'PASÓ',
  hallucinated: 'ALUCINÓ',
  failed: 'FALLÓ',
};

const STATUS_LABELS_ES = {
  idle: 'En espera',
  running: 'En vivo',
  pending_resumable: 'Pausa reanudable',
  stopping: 'Deteniendo…',
  completed: 'Completada',
  error: 'Con error',
  stopped: 'Detenida',
};

const PIECE_SHORT_LABELS = {
  terminal: 'Terminal',
  trusted_employee: 'Empleado',
  gateway_local: 'Gateway',
  bridge: 'Bridge',
  skills: 'Skills',
  governance: 'Gobernanza',
  account_pool: 'Pool ctas',
  memory: 'Memoria',
  subagents: 'Subagentes',
  subtree_budget: 'Presupuesto',
  ep1_verifier: 'EP-1',
};

const PHASE_STATUS_BADGE = {
  pending: '—',
  active: 'ACTIVO',
  done: 'OK',
  stalled: 'TRABADO',
  error: 'ERROR',
  skipped: 'OMITIDO',
};

const state = {
  snapshot: null,
  config: null,
  selectedTaskId: null,
  selectedPieceId: 'gateway_local',
  selectedEdgeId: null,
  activeView: 'live', // 'live' | 'reports'
  graphExpanded: true,
  sse: null,
  graphDom: null,
  seenEdgeSeq: new Map(),
  seenPieceOps: new Map(),
  activeParticles: 0,
  clockTimer: null,
  thoughtTaskKey: null,
  selectSig: null,
  parallelDom: new Map(),
  codeViewer: null,
  reportsView: null,
};

const els = {
  runSubtitle: document.getElementById('run-subtitle'),
  engineSelect: document.getElementById('engine-select'),
  launchBtn: document.getElementById('launch-btn'),
  stopBtn: document.getElementById('stop-btn'),
  connectionsBtn: document.getElementById('connections-btn'),
  dotColab: document.getElementById('dot-colab'),
  dotKaggle: document.getElementById('dot-kaggle'),
  livePill: document.getElementById('live-pill'),
  sseConnBadge: document.getElementById('sse-conn-badge'),
  tabLive: document.getElementById('tab-live'),
  tabLiveDot: document.getElementById('tab-live-dot'),
  tabReports: document.getElementById('tab-reports'),
  reportsCountBadge: document.getElementById('reports-count-badge'),
  panelLive: document.getElementById('panel-live'),
  panelReports: document.getElementById('panel-reports'),
  launchFeedback: document.getElementById('launch-feedback'),
  liveErrorBanner: document.getElementById('live-error-banner'),
  continuityBanner: document.getElementById('continuity-banner'),
  continuityTitle: document.getElementById('continuity-title'),
  continuityDetail: document.getElementById('continuity-detail'),
  continuitySwapForm: document.getElementById('continuity-swap-form'),
  continuityUrlInput: document.getElementById('continuity-url-input'),
  continuityUrlError: document.getElementById('continuity-url-error'),
  continuityApplyBtn: document.getElementById('continuity-apply-btn'),
  continuityFeedback: document.getElementById('continuity-feedback'),
  resumeRunDialog: document.getElementById('resume-run-dialog'),
  tandaProgressLabel: document.getElementById('tanda-progress-label'),
  tandaProgressFill: document.getElementById('tanda-progress-fill'),
  liveClock: document.getElementById('live-clock'),
  taskBudgetReadout: document.getElementById('task-budget-readout'),
  liveTaskSelect: document.getElementById('live-task-select'),
  graphToggleBtn: document.getElementById('graph-toggle-btn'),
  processStepper: document.getElementById('process-stepper'),
  parallelBoard: document.getElementById('parallel-board'),
  taskQueueStrip: document.getElementById('task-queue-strip'),
  graphCollapsible: document.getElementById('graph-collapsible'),
  svg: document.getElementById('harness-svg'),
  edgeBanner: document.getElementById('edge-banner'),
  inspectorTitle: document.getElementById('inspector-title'),
  inspectorBody: document.getElementById('inspector-body'),
  processTaskMeta: document.getElementById('process-task-meta'),
  thoughtStats: document.getElementById('thought-stats'),
  thoughtStream: document.getElementById('thought-stream'),
  thoughtContinuous: document.getElementById('thought-continuous'),
  stepsCount: document.getElementById('steps-count'),
  stepsLog: document.getElementById('steps-log'),
  taskVerdictPanel: document.getElementById('task-verdict-panel'),
  liveFilesCount: document.getElementById('live-files-count'),
  liveCodeViewer: document.getElementById('live-code-viewer'),
  metricsGrid: document.getElementById('metrics-grid'),
  leaksPanel: document.getElementById('leaks-panel'),
  decisionsPanel: document.getElementById('decisions-panel'),
  reportsRoot: document.getElementById('reports-root'),
  connectionsDialog: document.getElementById('connections-dialog'),
  deleteReportDialog: document.getElementById('delete-report-dialog'),
  activeEngineLabel: document.getElementById('active-engine-label'),
  panelRunParallelBtn: document.getElementById('panel-run-parallel-btn'),
  panelUseAgyBtn: document.getElementById('panel-use-agy-btn'),
  modalConnFeedback: document.getElementById('modal-conn-feedback'),
  colabCard: document.querySelector('.colab-card'),
  colabStatusBadge: document.getElementById('colab-status-badge'),
  colabUrlInput: document.getElementById('colab-url-input'),
  colabModelInput: document.getElementById('colab-model-input'),
  colabActivateBtn: document.getElementById('colab-activate-btn'),
  colabProbeBtn: document.getElementById('colab-probe-btn'),
  colabCopyBtn: document.getElementById('colab-copy-btn'),
  colabDetail: document.getElementById('colab-detail'),
  colabProbed: document.getElementById('colab-probed'),
  colabSnippet: document.getElementById('colab-snippet'),
  kaggleCard: document.querySelector('.kaggle-card'),
  kaggleBadge: document.getElementById('kaggle-status-badge'),
  kaggleUrlInput: document.getElementById('kaggle-url-input'),
  kaggleModelInput: document.getElementById('kaggle-model-input'),
  kaggleActivateBtn: document.getElementById('kaggle-activate-btn'),
  kaggleProbeBtn: document.getElementById('kaggle-probe-btn'),
  kaggleCopyBtn: document.getElementById('kaggle-copy-btn'),
  kaggleDetail: document.getElementById('kaggle-detail'),
  kaggleProbed: document.getElementById('kaggle-probed'),
  kaggleSnippet: document.getElementById('kaggle-snippet'),
};

const streamCursor = document.createElement('span');
streamCursor.className = 'stream-cursor';

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtUsd(n) {
  return `$${Number(n || 0).toFixed(4)}`;
}

function fmtClock(ms) {
  const sec = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const mm = String(Math.floor(sec / 60)).padStart(2, '0');
  const ss = String(sec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function clip(text, max = 26) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function labelStage(stage) {
  return STAGE_LABELS_ES[String(stage || '').toLowerCase()] || String(stage || '').toUpperCase();
}

function labelStatus(st) {
  return STATUS_LABELS_ES[String(st || '').toLowerCase()] || String(st || '');
}

function taskKeyOf(t) {
  return t?.task_key || t?.task_id || '';
}

function setTextIfChanged(el, txt) {
  if (el && el.textContent !== txt) el.textContent = txt;
}

function setFeedback(msg, isError = false) {
  if (!els.launchFeedback) return;
  els.launchFeedback.classList.toggle('error-text', isError);
  els.launchFeedback.textContent = msg;
}

function setModalFeedback(msg, isError = false) {
  if (!els.modalConnFeedback) return;
  els.modalConnFeedback.hidden = !msg;
  els.modalConnFeedback.classList.toggle('error-text', isError);
  els.modalConnFeedback.textContent = msg;
}

function mergeThoughtClient(prev, incoming) {
  const p = String(prev || '');
  const n = String(incoming || '');
  if (!n) return p;
  if (!p || n.startsWith(p)) return n;
  if (n.trim().length >= 12 && p.includes(n.trim())) return p;
  const maxK = Math.min(p.length, n.length, 2000);
  for (let k = maxK; k >= 12; k--) {
    if (p.endsWith(n.slice(0, k))) return p + n.slice(k);
  }
  return p.endsWith('\n') ? p + n : `${p}\n\n${n}`;
}

/* ---------- Light-dismiss fallback para <dialog closedby="any"> ---------- */
function installDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  for (const dialog of document.querySelectorAll('dialog[closedby="any"]')) {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
      pressedOutside = false;
    });
  }
}

/* ---------- Navegación por pestañas accesibles ---------- */
function selectMainTab(viewId) {
  state.activeView = viewId === 'reports' ? 'reports' : 'live';
  const isLive = state.activeView === 'live';
  els.tabLive.setAttribute('aria-selected', String(isLive));
  els.tabReports.setAttribute('aria-selected', String(!isLive));
  els.panelLive.hidden = !isLive;
  els.panelReports.hidden = isLive;
  if (!isLive && state.reportsView) {
    state.reportsView.refresh();
  }
}

function wireMainTabs() {
  const tabs = [els.tabLive, els.tabReports];
  els.tabLive.addEventListener('click', () => selectMainTab('live'));
  els.tabReports.addEventListener('click', () => selectMainTab('reports'));
  tabs.forEach((tab, idx) => {
    tab.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowRight' || ev.key === 'ArrowLeft') {
        ev.preventDefault();
        const nextIdx = (idx + 1) % tabs.length;
        tabs[nextIdx].focus();
        selectMainTab(nextIdx === 0 ? 'live' : 'reports');
      } else if (ev.key === 'Home') {
        ev.preventDefault();
        tabs[0].focus();
        selectMainTab('live');
      } else if (ev.key === 'End') {
        ev.preventDefault();
        tabs[tabs.length - 1].focus();
        selectMainTab('reports');
      }
    });
  });
}

/* ---------- Grafo SVG 11 piezas (colapsable) ---------- */
function createSvgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function buildEdgePath(fromNode, toNode, edge) {
  const hw = NODE_W / 2;
  const hh = NODE_H / 2;
  switch (edge.id) {
    case 'e_term_emp':
      return { d: `M ${fromNode.x + hw} ${fromNode.y - 16} Q 282 44 ${toNode.x - hw} ${toNode.y - 16}`, lx: 282, ly: 34 };
    case 'e_emp_gw':
      return { d: `M ${fromNode.x + hw} ${fromNode.y - 16} Q 605 44 ${toNode.x - hw} ${toNode.y - 16}`, lx: 605, ly: 34 };
    case 'e_gw_bridge':
      return { d: `M ${fromNode.x + hw} ${fromNode.y - 16} Q 932 44 ${toNode.x - hw} ${toNode.y - 16}`, lx: 932, ly: 34 };
    case 'e_emp_skills':
      return { d: `M ${fromNode.x - hw + 18} ${fromNode.y + hh} L ${toNode.x + hw - 28} ${toNode.y - hh}`, lx: 280, ly: 230 };
    case 'e_gov_term':
      return { d: `M ${fromNode.x - hw} ${fromNode.y - 12} C 245 310, 175 240, ${toNode.x + 25} ${toNode.y + hh}`, lx: 205, ly: 185 };
    case 'e_emp_gov':
      return { d: `M ${fromNode.x - 16} ${fromNode.y + hh} L ${toNode.x - 16} ${toNode.y - hh}`, lx: 416, ly: 212 };
    case 'e_gw_gov':
      return { d: `M ${fromNode.x - hw + 18} ${fromNode.y + hh} L ${toNode.x + hw - 18} ${toNode.y - hh}`, lx: 580, ly: 175 };
    case 'e_gw_pool':
      return { d: `M ${fromNode.x - 18} ${fromNode.y + hh} L ${toNode.x - 18} ${toNode.y - hh}`, lx: 745, ly: 218 };
    case 'e_pool_429':
      return { d: `M ${fromNode.x + 36} ${fromNode.y - hh} C ${fromNode.x + 115} 255, ${toNode.x + 115} 170, ${toNode.x + 36} ${toNode.y + hh}`, lx: 888, ly: 212 };
    case 'e_bridge_mem':
      return { d: `M ${fromNode.x + 10} ${fromNode.y + hh} L ${toNode.x + 10} ${toNode.y - hh}`, lx: 1108, ly: 212 };
    case 'e_emp_mem':
      return { d: `M ${fromNode.x + hw - 12} ${fromNode.y + hh} C 640 272, 920 272, ${toNode.x - hw + 18} ${toNode.y - hh}`, lx: 938, ly: 268 };
    case 'e_gov_budget':
      return { d: `M ${fromNode.x} ${fromNode.y + hh} L ${toNode.x} ${toNode.y - hh}`, lx: 440, ly: 458 };
    case 'e_budget_sub':
      return { d: `M ${fromNode.x - hw} ${fromNode.y} L ${toNode.x + hw} ${toNode.y}`, lx: 282, ly: 560 };
    case 'e_gov_ep1':
      return { d: `M ${fromNode.x + hw - 18} ${fromNode.y + hh} L ${toNode.x - hw + 18} ${toNode.y - hh}`, lx: 605, ly: 472 };
    case 'e_ep1_loop':
      return { d: `M ${fromNode.x - 10} ${fromNode.y - hh} C 645 450, 615 245, ${toNode.x + 56} ${toNode.y + hh}`, lx: 608, ly: 408 };
    default:
      return { d: `M ${fromNode.x} ${fromNode.y} L ${toNode.x} ${toNode.y}`, lx: (fromNode.x + toNode.x) / 2, ly: (fromNode.y + toNode.y) / 2 };
  }
}

function pieceColors(p, isSelected) {
  const hasFailOrLeak = p.status === 'leak' || p.status === 'fail' || p.leaks_count > 0 || p.failures_count > 0;
  const isStalled = p.status === 'stalled';
  if (hasFailOrLeak) return { stroke: '#f43f5e', fill: '#26111c', dot: '#f43f5e', met: '#f43f5e' };
  if (isStalled) return { stroke: '#f59e0b', fill: '#261c0f', dot: '#f59e0b', met: '#f59e0b' };
  if (p.status === 'active') return { stroke: '#a3e635', fill: '#192316', dot: '#a3e635', met: '#a3e635' };
  if (isSelected) return { stroke: '#a3e635', fill: '#211938', dot: '#a3e635', met: '#a3e635' };
  if (p.status === 'ok') return { stroke: '#8b5cf6', fill: '#151226', dot: '#a3e635', met: '#a3e635' };
  return { stroke: '#352f4c', fill: '#110f1a', dot: '#6e6586', met: '#79708d' };
}

function buildGraphSkeleton(snap) {
  const svg = els.svg;
  svg.replaceChildren();
  const defs = createSvgEl('defs');
  for (const m of [
    { id: 'arrow-lime', color: '#a3e635' },
    { id: 'arrow-violet', color: '#8b5cf6' },
    { id: 'arrow-muted', color: '#534c6b' },
    { id: 'arrow-stall', color: '#f59e0b' },
    { id: 'arrow-leak', color: '#f43f5e' },
  ]) {
    const marker = createSvgEl('marker', {
      id: m.id, viewBox: '0 0 10 10', refX: '9', refY: '5', markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse',
    });
    marker.appendChild(createSvgEl('path', { d: 'M 0 1 L 10 5 L 0 9 z', fill: m.color }));
    defs.appendChild(marker);
  }
  svg.appendChild(defs);

  const pieceMap = new Map(snap.pieces.map((p) => [p.id, p]));
  const edgesLayer = createSvgEl('g');
  const labelsLayer = createSvgEl('g');
  const nodesLayer = createSvgEl('g');
  const packetsLayer = createSvgEl('g');
  const edgeDom = new Map();
  const nodeDom = new Map();

  for (const edge of snap.edges) {
    const fromNode = pieceMap.get(edge.from);
    const toNode = pieceMap.get(edge.to);
    if (!fromNode || !toNode) continue;
    const { d, lx, ly } = buildEdgePath(fromNode, toNode, edge);
    const hitPath = createSvgEl('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': '16', class: 'svg-edge' });
    const visPath = createSvgEl('path', { d, fill: 'none', class: 'svg-edge' });
    const onSelectEdge = () => {
      const latestEdge = (state.snapshot?.edges || []).find((e) => e.id === edge.id) || edge;
      state.selectedEdgeId = edge.id;
      renderEdgeBanner(latestEdge);
      renderGraph(state.snapshot);
    };
    hitPath.addEventListener('click', onSelectEdge);
    visPath.addEventListener('click', onSelectEdge);
    edgesLayer.append(visPath, hitPath);

    const pillGroup = createSvgEl('g', { class: 'svg-edge' });
    const pillRect = createSvgEl('rect', { y: ly - 10, height: 18, rx: 4 });
    const pillText = createSvgEl('text', { x: lx, y: ly + 2.5, 'text-anchor': 'middle', 'font-size': '10', 'font-family': 'JetBrains Mono, ui-monospace, monospace' });
    pillGroup.append(pillRect, pillText);
    pillGroup.addEventListener('click', onSelectEdge);
    labelsLayer.appendChild(pillGroup);
    edgeDom.set(edge.id, { visPath, pillRect, pillText, lx, ly });
  }

  for (const p of snap.pieces) {
    const x = p.x - NODE_W / 2;
    const y = p.y - NODE_H / 2;
    const g = createSvgEl('g', { class: 'svg-node', tabindex: '0', role: 'button' });
    const rect = createSvgEl('rect', { x, y, width: NODE_W, height: NODE_H, rx: 8 });
    const dot = createSvgEl('circle', { cx: x + 14, cy: y + 18, r: 4.2 });
    const title = createSvgEl('text', { x: x + 24, y: y + 22, fill: '#f2efe9', 'font-size': '12.5', 'font-weight': '600', 'font-family': 'Space Grotesk, system-ui, sans-serif' });
    title.textContent = p.name;
    const statsLine = createSvgEl('text', { x: x + 12, y: y + 40, fill: '#aca4bd', 'font-size': '10', 'font-family': 'JetBrains Mono, ui-monospace, monospace' });
    const bottomLine = createSvgEl('text', { x: x + 12, y: y + 59, 'font-size': '10', 'font-family': 'JetBrains Mono, ui-monospace, monospace' });
    g.append(rect, dot, title, statsLine, bottomLine);

    const selectPiece = () => {
      state.selectedPieceId = p.id;
      state.selectedEdgeId = null;
      els.edgeBanner.hidden = true;
      renderGraph(state.snapshot);
      renderInspector(state.snapshot);
    };
    g.addEventListener('click', selectPiece);
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); selectPiece(); }
    });
    nodesLayer.appendChild(g);
    nodeDom.set(p.id, { g, rect, dot, statsLine, bottomLine });
  }

  svg.append(edgesLayer, labelsLayer, nodesLayer, packetsLayer);
  state.graphDom = { edgeDom, nodeDom, packetsLayer };
}

function spawnEdgePacket(edgeId, kind = 'flow') {
  if (!state.graphExpanded || !state.graphDom || state.activeParticles >= 12) return;
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;
  const dom = state.graphDom.edgeDom.get(edgeId);
  if (!dom) return;
  let len = 0;
  try { len = dom.visPath.getTotalLength(); } catch { return; }
  if (!len) return;
  const fill = kind === 'leak' ? '#f43f5e' : (kind === 'tool' ? '#8b5cf6' : '#a3e635');
  const dot = createSvgEl('circle', { r: '4.5', fill });
  state.graphDom.packetsLayer.appendChild(dot);
  state.activeParticles += 1;
  const start = performance.now();
  const step = (now) => {
    const t = Math.min(1, (now - start) / 620);
    const pt = dom.visPath.getPointAtLength(t * len);
    dot.setAttribute('cx', pt.x.toFixed(1));
    dot.setAttribute('cy', pt.y.toFixed(1));
    if (t < 1 && dot.isConnected) requestAnimationFrame(step);
    else {
      dot.remove();
      state.activeParticles = Math.max(0, state.activeParticles - 1);
    }
  };
  requestAnimationFrame(step);
}

function renderGraph(snap) {
  if (!snap || !state.graphExpanded) return;
  if (!state.graphDom || state.graphDom.nodeDom.size !== snap.pieces.length) {
    buildGraphSkeleton(snap);
  }
  const { edgeDom, nodeDom } = state.graphDom;
  const isRunActive = snap.status === 'running';

  for (const edge of snap.edges) {
    const dom = edgeDom.get(edge.id);
    if (!dom) continue;
    const hasLeak = edge.leak_count > 0;
    const isStall = edge.stall_count > 0;
    const isSel = state.selectedEdgeId === edge.id;
    const stroke = hasLeak ? '#f43f5e' : (isStall ? '#f59e0b' : (!edge.active ? '#463d5e' : (edge.kind === 'loop' ? '#8b5cf6' : '#a3e635')));
    const markerId = hasLeak ? 'url(#arrow-leak)' : (isStall ? 'url(#arrow-stall)' : (!edge.active ? 'url(#arrow-muted)' : (edge.kind === 'loop' ? 'url(#arrow-violet)' : 'url(#arrow-lime)')));
    const isFlowing = Boolean(isRunActive && (edge.active || hasLeak));

    dom.visPath.setAttribute('stroke', stroke);
    dom.visPath.setAttribute('stroke-width', isSel ? '3.1' : (edge.active ? '2.1' : '1.2'));
    dom.visPath.setAttribute('stroke-dasharray', isFlowing ? '8 6' : (edge.kind === 'loop' ? '6 4' : 'none'));
    dom.visPath.setAttribute('marker-end', markerId);
    dom.visPath.setAttribute('opacity', edge.active || hasLeak || isStall ? '0.95' : '0.42');
    dom.visPath.classList.toggle('edge-flowing', isFlowing);

    const badgeText = clip(edge.badge, 22);
    const badgeW = Math.min(168, Math.max(54, badgeText.length * 6.5 + 14));
    dom.pillRect.setAttribute('x', String(dom.lx - badgeW / 2));
    dom.pillRect.setAttribute('width', String(badgeW));
    dom.pillRect.setAttribute('fill', hasLeak ? '#2f111d' : (isStall ? '#2b1e0c' : '#110f1a'));
    dom.pillRect.setAttribute('stroke', isSel ? '#f2efe9' : stroke);
    dom.pillRect.setAttribute('stroke-width', isSel ? '1.3' : '0.9');
    dom.pillText.setAttribute('fill', hasLeak ? '#f43f5e' : (isStall ? '#f59e0b' : (edge.active ? '#f2efe9' : '#79708d')));
    dom.pillText.textContent = badgeText;

    const seq = Number(edge.packet_seq || 0);
    const prevSeq = state.seenEdgeSeq.get(edge.id) ?? 0;
    if (seq > prevSeq) {
      state.seenEdgeSeq.set(edge.id, seq);
      spawnEdgePacket(edge.id, edge.last_packet_kind || 'flow');
    }
  }

  for (const p of snap.pieces) {
    const dom = nodeDom.get(p.id);
    if (!dom) continue;
    const isSel = state.selectedPieceId === p.id;
    const pal = pieceColors(p, isSel);
    const prevOps = state.seenPieceOps.get(p.id) ?? 0;
    const curOps = Number(p.ops_count || 0);
    if (curOps > prevOps && prevOps > 0) {
      dom.g.classList.add('node-hit-pulse');
      setTimeout(() => dom.g.classList.remove('node-hit-pulse'), 520);
    }
    state.seenPieceOps.set(p.id, curOps);
    dom.rect.setAttribute('fill', pal.fill);
    dom.rect.setAttribute('stroke', pal.stroke);
    dom.rect.setAttribute('stroke-width', isSel || p.leaks_count > 0 || p.failures_count > 0 || p.status === 'active' ? '2.1' : '1.2');
    dom.dot.setAttribute('fill', pal.dot);
    const consumo = p.tokens_total > 0 ? ` · ${fmtNum(p.tokens_total)}t` : (p.chars_total > 0 ? ` · ${fmtNum(p.chars_total)}c` : '');
    dom.statsLine.textContent = `golpes:${curOps} · fallas:${p.failures_count + p.leaks_count}${consumo}`;
    const statusMsg = p.where_it_fails.length > 0 ? `NO PASA: ${p.where_it_fails[0]}` : p.last_detail;
    dom.bottomLine.setAttribute('fill', pal.met);
    dom.bottomLine.textContent = clip(statusMsg, 27);
  }
}

function renderEdgeBanner(edge) {
  if (!edge) { els.edgeBanner.hidden = true; return; }
  els.edgeBanner.hidden = false;
  els.edgeBanner.className = `edge-banner${edge.leak_count > 0 ? ' leak' : ''}`;
  els.edgeBanner.textContent = `${edge.label} (${edge.from} → ${edge.to}): ${edge.badge} — ${edge.detail}`;
}

function renderInspector(snap) {
  const p = snap.pieces.find((x) => x.id === state.selectedPieceId) || snap.pieces[0];
  if (!p) return;
  els.inspectorTitle.textContent = `Pieza · ${p.name}`;
  const sub = document.createElement('div');
  sub.className = 'inspector-subtitle';
  sub.textContent = `${p.subtitle} · estado=${p.status} · fallas=${p.failures_count} · fugas=${p.leaks_count}`;
  const mkSec = (title, items) => {
    const sec = document.createElement('div');
    sec.className = 'inspector-section';
    const h3 = document.createElement('h3');
    h3.textContent = title;
    const ul = document.createElement('ul');
    for (const txt of (items.length ? items : ['(sin registros aún)'])) {
      const li = document.createElement('li');
      li.textContent = txt;
      ul.appendChild(li);
    }
    sec.append(h3, ul);
    return sec;
  };
  els.inspectorBody.replaceChildren(
    sub,
    mkSec('Dónde no pasa / Fugas', p.where_it_fails),
    mkSec('Micro-decisión', [p.micro_decision]),
    mkSec('Operaciones recientes', p.operations)
  );
}

/* ---------- En vivo: Header, Stepper, Cola 24, Pensamiento, Bitácora, Código ---------- */
function getFocusedTask(snap) {
  const tasks = snap?.tasks || [];
  if (tasks.length === 0) return null;
  return tasks.find((t) => taskKeyOf(t) === state.selectedTaskId || t.task_id === state.selectedTaskId) || tasks[tasks.length - 1];
}

function renderHeader(snap) {
  const st = snap.status;
  const isRunning = st === 'running';
  const isPausedResumable = st === 'pending_resumable';
  const isStopping = st === 'stopping';
  els.livePill.className = `live-pill ${isStopping ? 'running' : st}`;
  els.livePill.textContent = isRunning
    ? `En vivo · ${snap.active_task_id || 'tanda 24'}`
    : (isPausedResumable
      ? `Pausa reanudable · ${snap.pause_info?.task_id || 'esperando túnel'}`
      : labelStatus(st));
  els.tabLiveDot.hidden = !(isRunning || isStopping || isPausedResumable);

  const lim = snap.harness_limits || state.config?.harness_limits || { task_timeout_ms: 1800000, task_budget_max_tokens: 100000 };
  const limMin = Math.round(lim.task_timeout_ms / 60000);
  const limTokK = Math.round(lim.task_budget_max_tokens / 1000);
  els.runSubtitle.textContent = snap.run
    ? `harness.martoneworkshop.com · ${snap.run.run_id} · ${snap.run.model || snap.run.model_policy} · ${limMin}m/${limTokK}k`
    : `harness.martoneworkshop.com · Tanda completa (24 · ${limMin}m/${limTokK}k)`;

  els.launchBtn.disabled = isRunning || isStopping || Boolean(isPausedResumable && snap.pause_info?.active_process);
  els.stopBtn.hidden = !(isRunning || Boolean(isPausedResumable && snap.pause_info?.active_process));
}

function renderContinuityBanner(snap) {
  if (!els.continuityBanner) return;
  const info = snap.pause_info || null;
  const show = snap.status === 'pending_resumable' || Boolean(info);
  els.continuityBanner.hidden = !show;
  if (!show) return;
  const progress = info?.planned_tasks ? `${info.completed_tasks || 0}/${info.planned_tasks} tareas preservadas` : 'checkpoint guardado';
  const tokStr = info?.spent_tokens ? ` · ${fmtNum(info.spent_tokens)} tok` : '';
  const modeNote = info?.active_process
    ? 'Vigilante activo esperando recuperación o nueva URL/IP.'
    : 'Proceso detenido en pausa durable: pegá la URL/IP actual para reanudar desde checkpoint.';
  els.continuityTitle.textContent = `Pausa reanudable (${info?.task_id || info?.run_id || 'corrida'}) · Caída de túnel/proveedor — NO es fallo del modelo`;
  els.continuityDetail.textContent = `${progress}${tokStr} · ${info?.reason || 'Sin respuesta del túnel'} · ${modeNote}`;
}

function renderErrorBanner(snap) {
  if (snap.status === 'pending_resumable') {
    els.liveErrorBanner.hidden = true;
    els.liveErrorBanner.textContent = '';
    return;
  }
  const criticalLeak = (snap.leaks || []).find((l) => ['run_error', 'run_aborted', 'provider_error', 'runtime_error', 'false_verification_blocked'].includes(l.kind));
  const errTask = (snap.tasks || []).find((t) => Boolean(t.error));
  const msg = snap.run?.error_message || criticalLeak?.detail || errTask?.error || (snap.status === 'error' ? 'La corrida finalizó con error.' : null);
  els.liveErrorBanner.hidden = !msg;
  els.liveErrorBanner.textContent = msg ? `Falla en vivo: ${msg}` : '';
}

function renderEngineOptions(snap) {
  const engines = state.config?.engines || [];
  if (!engines.length || !els.engineSelect) return;
  const lm = snap?.local_models;
  const colab = lm?.colab_t4;
  const kaggle = lm?.kaggle_2xt4;
  const prevVal = els.engineSelect.value;

  if (els.engineSelect.options.length !== engines.length) {
    els.engineSelect.replaceChildren(
      ...engines.map((e) => {
        const opt = document.createElement('option');
        opt.value = e.id;
        opt.textContent = e.label;
        return opt;
      })
    );
  }
  for (const opt of els.engineSelect.options) {
    if (opt.value === 'colab_t4' && colab) {
      opt.textContent = `Colab T4 · ${colab.model_id || 'qwen3:14b'} (${colab.status === 'connected' ? `listo · ${colab.latency_ms}ms` : 'sin conexión'})`;
    } else if (opt.value === 'kaggle_2xt4' && kaggle) {
      opt.textContent = `Kaggle 2xT4 · ${kaggle.model_id || 'qwen3:32b'} (${kaggle.status === 'connected' ? `listo · ${kaggle.latency_ms}ms` : 'sin conexión'})`;
    } else if (opt.value === 'parallel_14b_32b' && colab && kaggle) {
      const ready = colab.status === 'connected' && kaggle.status === 'connected';
      opt.textContent = `Paralelo · 14B + 32B (${ready ? 'ambos listos' : 'faltan túneles'})`;
    }
  }
  if (prevVal) els.engineSelect.value = prevVal;
}

function renderConnectionsDialog(snap) {
  const lm = snap?.local_models;
  if (!lm) return;
  const c = lm.colab_t4;
  const k = lm.kaggle_2xt4;

  const setDot = (dotEl, node) => {
    if (!dotEl || !node) return;
    dotEl.className = `status-dot ${node.status === 'connected' ? 'on' : (node.status === 'probing' ? 'probing' : (node.status === 'error' ? 'err' : 'off'))}`;
  };
  setDot(els.dotColab, c);
  setDot(els.dotKaggle, k);

  const renderNode = (node, refs, activeCls) => {
    if (!node || !refs.card) return;
    if (document.activeElement !== refs.urlInput) refs.urlInput.value = node.endpoint_url || '';
    if (document.activeElement !== refs.modelInput && node.model_id) refs.modelInput.value = node.model_id;
    refs.card.classList.toggle(activeCls, Boolean(node.active && node.status === 'connected'));
    refs.card.classList.toggle('card-error', node.status === 'error');
    refs.badge.className = `status-pill ${node.status}`;
    refs.detail.classList.toggle('error-text', node.status === 'error');

    if (node.status === 'connected') {
      refs.badge.textContent = node.active ? `Activo · ${node.latency_ms}ms` : `Conectado · ${node.latency_ms}ms`;
      const vram = Array.isArray(node.vram_models)
        ? (node.vram_loaded ? ' · VRAM lista' : ' · VRAM vacía (/api/ps)')
        : '';
      refs.detail.textContent = node.error || `Modelos: ${(node.models_found || []).join(', ') || node.model_id}${vram}`;
    } else if (node.status === 'probing') {
      refs.badge.textContent = 'Probando…';
      refs.detail.textContent = `Consultando ${node.endpoint_url || 'endpoint'}…`;
    } else {
      refs.badge.textContent = node.status === 'error' ? 'Sin conexión' : 'Desconectado';
      refs.detail.textContent = node.error || 'Sin conexión verificada aún.';
    }
    refs.probed.textContent = node.probed_endpoint ? `Endpoint probado: ${node.probed_endpoint}` : 'Endpoint probado: —';
    if (refs.snippet && node.snippet) refs.snippet.textContent = node.snippet;
  };

  renderNode(c, {
    card: els.colabCard, badge: els.colabStatusBadge, urlInput: els.colabUrlInput,
    modelInput: els.colabModelInput, detail: els.colabDetail, probed: els.colabProbed, snippet: els.colabSnippet,
  }, 'colab-active');

  renderNode(k, {
    card: els.kaggleCard, badge: els.kaggleBadge, urlInput: els.kaggleUrlInput,
    modelInput: els.kaggleModelInput, detail: els.kaggleDetail, probed: els.kaggleProbed, snippet: els.kaggleSnippet,
  }, 'kaggle-active');

  const activeNode = lm.active_target === 'kaggle_2xt4' ? k : (lm.active_target === 'colab_t4' ? c : null);
  const isRemote = Boolean(activeNode && activeNode.status === 'connected');
  els.activeEngineLabel.textContent = isRemote
    ? `${lm.active_target === 'kaggle_2xt4' ? 'Kaggle 2xT4' : 'Colab T4'} (${activeNode.model_id})`
    : 'agy';
  els.panelUseAgyBtn.hidden = !isRemote;
  if (els.panelRunParallelBtn) {
    const bothReady = c?.status === 'connected' && k?.status === 'connected';
    els.panelRunParallelBtn.disabled = snap.status === 'running' || !bothReady;
  }
  renderEngineOptions(snap);
}

function updateLiveClock(snap) {
  if (!snap) return;
  const task = getFocusedTask(snap);
  if (snap.status === 'running' && snap.run?.started_at) {
    const runMs = Date.now() - Date.parse(snap.run.started_at);
    const taskMs = task && !task.finished_at && task.started_at
      ? Date.now() - Date.parse(task.started_at)
      : (task?.elapsed_ms || 0);
    setTextIfChanged(els.liveClock, `Tanda ${fmtClock(runMs)} · Tarea ${fmtClock(taskMs)} / 30:00`);
  } else {
    setTextIfChanged(
      els.liveClock,
      snap.last_event_at ? `${labelStatus(snap.status)} · ${snap.last_event_at.slice(11, 19)} UTC` : 'SSE conectado'
    );
  }
}

function renderMissionStrip(snap) {
  const m = snap.metrics || {};
  const total = Math.max(1, Number(m.tasks_total || 24));
  const done = Number(m.tasks_completed || 0);
  const passed = Number(m.tasks_passed || 0);
  const pct = Math.min(100, Math.round((done / total) * 100));
  setTextIfChanged(els.tandaProgressLabel, `${done}/${m.tasks_total || 24} tareas · ${passed} PASS (${pct}%)`);
  els.tandaProgressFill.style.width = `${pct}%`;

  const task = getFocusedTask(snap);
  const limTok = snap.harness_limits?.task_budget_max_tokens || 100000;
  const curTok = task ? (task.tokens_in || 0) + (task.tokens_out || 0) : 0;
  setTextIfChanged(els.taskBudgetReadout, `${fmtNum(curTok)} / ${fmtNum(limTok)} tok · techo 30m`);
  updateLiveClock(snap);

  // Selector de tarea en foco
  const tasks = snap.tasks || [];
  const sig = tasks.map((t) => `${taskKeyOf(t)}:${t.stage}`).join('|');
  if (sig !== state.selectSig) {
    state.selectSig = sig;
    const opts = tasks.map((t) => {
      const opt = document.createElement('option');
      opt.value = taskKeyOf(t);
      opt.textContent = `${t.engine_label ? `${t.engine_label} · ` : ''}${t.task_id} · ${labelStage(t.stage)}`;
      return opt;
    });
    if (opts.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'Sin tareas activas aún';
      opts.push(opt);
    }
    els.liveTaskSelect.replaceChildren(...opts);
  }
  if (task && els.liveTaskSelect.value !== taskKeyOf(task)) {
    els.liveTaskSelect.value = taskKeyOf(task);
  }

  // Stepper de 6 fases
  const phaseStates = task?.phase_states || {};
  els.processStepper.replaceChildren(
    ...PHASE_DEFS.map((def) => {
      const ps = phaseStates[def.id] || { status: 'pending', detail: 'En espera' };
      const li = document.createElement('li');
      li.className = `phase-step ${ps.status || 'pending'}`;
      const head = document.createElement('div');
      head.className = 'phase-step-head';
      const title = document.createElement('span');
      title.textContent = def.label;
      const badge = document.createElement('span');
      badge.className = 'phase-badge';
      badge.textContent = PHASE_STATUS_BADGE[ps.status] || ps.status;
      head.append(title, badge);
      const det = document.createElement('div');
      det.className = 'phase-step-detail';
      det.title = ps.detail || '';
      det.textContent = ps.detail || '—';
      li.append(head, det);
      return li;
    })
  );

  // Cola compacta de tareas (las 24 del catálogo + estado vivo)
  const bankTasks = state.config?.tasks || [];
  const byId = new Map();
  for (const t of tasks) byId.set(t.task_id, t);
  const queueIds = bankTasks.length > 0 ? bankTasks.map((b) => b.task_id) : tasks.map((t) => t.task_id);
  els.taskQueueStrip.replaceChildren(
    ...queueIds.map((tid) => {
      const liveT = byId.get(tid);
      const btn = document.createElement('button');
      btn.type = 'button';
      const cls = !liveT
        ? 'pending'
        : (liveT.stall ? 'stalled' : (liveT.pass === true ? 'passed' : (liveT.pass === false ? 'failed' : 'running')));
      const isFocused = task && task.task_id === tid;
      btn.className = `task-chip ${cls}${isFocused ? ' selected' : ''}`;
      btn.textContent = tid.replace(/^eval-/, '');
      btn.title = liveT ? `${tid} · ${labelStage(liveT.stage)} · ${fmtNum((liveT.tokens_in || 0) + (liveT.tokens_out || 0))} tok` : `${tid} · pendiente`;
      btn.disabled = !liveT;
      btn.addEventListener('click', () => {
        if (!liveT) return;
        state.selectedTaskId = taskKeyOf(liveT);
        renderAll(state.snapshot);
      });
      return btn;
    })
  );
}

function renderParallelBoard(snap) {
  const runs = snap.parallel_runs || [];
  if (runs.length < 2) {
    els.parallelBoard.hidden = true;
    els.parallelBoard.replaceChildren();
    state.parallelDom.clear();
    return;
  }
  els.parallelBoard.hidden = false;
  els.parallelBoard.replaceChildren(
    ...runs.map((r) => {
      const card = document.createElement('div');
      card.className = `parallel-run-card ${r.status === 'running' ? 'running' : (r.status === 'error' ? 'error' : '')}`;
      const head = document.createElement('div');
      head.className = 'parallel-run-head';
      const t = document.createElement('span');
      t.textContent = `${r.engine_label || r.model} (${r.model})`;
      const p = document.createElement('span');
      p.className = 'mono';
      p.textContent = `${r.tasks_completed}/${r.tasks_total} · ${r.tasks_passed} PASS`;
      head.append(t, p);
      const meta = document.createElement('div');
      meta.className = 'parallel-run-meta';
      meta.textContent = `${r.active_task_id || labelStatus(r.status)} · ${fmtNum((r.tokens_in || 0) + (r.tokens_out || 0))} tok · ${r.tool_calls || 0} tools`;
      const th = document.createElement('div');
      th.className = 'parallel-run-thought';
      th.textContent = r.latest_thought || 'Esperando primer paso…';
      card.append(head, meta, th);
      return card;
    })
  );
}

function renderProcessAndCode(snap, { focusFilePath = null, updateCode = true } = {}) {
  const task = getFocusedTask(snap);
  if (!task) {
    setTextIfChanged(els.processTaskMeta, 'Sin corrida activa · elegí modelo y corré tanda completa (24)');
    setTextIfChanged(els.thoughtStats, '0 tok · 0 tools');
    setTextIfChanged(els.thoughtContinuous, 'Esperando corrida en vivo contra la banca (24 tareas).');
    setTextIfChanged(els.stepsCount, '0 pasos');
    els.stepsLog.replaceChildren();
    els.taskVerdictPanel.className = 'verdict-box';
    els.taskVerdictPanel.textContent = 'Diagnóstico EP-1 / Cierre disponible al iniciar una tarea.';
    setTextIfChanged(els.liveFilesCount, '0 archivos');
    state.codeViewer?.update([]);
    return;
  }

  setTextIfChanged(els.processTaskMeta, `${task.task_id} · ${task.category}/${task.complexity} · ${task.model_key}`);
  setTextIfChanged(els.thoughtStats, `${fmtNum((task.tokens_in || 0) + (task.tokens_out || 0))} tok · ${task.tool_calls || 0} tools · ${task.inference_calls || 0} inf`);

  // Pensamiento continuo append-only
  let continuous = '';
  for (const th of (task.thoughts || [])) {
    continuous = mergeThoughtClient(continuous, th.thinking_excerpt || '');
  }
  if (!continuous) {
    continuous = task.finished_at
      ? `Finalizada en ${fmtClock(task.elapsed_ms)} (${task.inference_calls} inferencias, cache=${fmtNum(task.cache_read_tokens)}).`
      : 'Esperando el pensamiento del modelo…';
  }
  const tKey = taskKeyOf(task);
  const nearBottom = els.thoughtStream.scrollHeight - els.thoughtStream.scrollTop - els.thoughtStream.clientHeight < 48;
  const changed = els.thoughtContinuous.dataset.raw !== continuous;
  if (changed) {
    els.thoughtContinuous.dataset.raw = continuous;
    els.thoughtContinuous.textContent = continuous;
    if (task.stage === 'thinking') els.thoughtContinuous.appendChild(streamCursor);
  } else if (task.stage === 'thinking' && streamCursor.parentNode !== els.thoughtContinuous) {
    els.thoughtContinuous.appendChild(streamCursor);
  } else if (task.stage !== 'thinking' && streamCursor.parentNode) {
    streamCursor.remove();
  }
  if (changed && (nearBottom || state.thoughtTaskKey !== tKey)) {
    els.thoughtStream.scrollTop = els.thoughtStream.scrollHeight;
  }
  state.thoughtTaskKey = tKey;

  // Bitácora de pasos y tools (más reciente arriba)
  const steps = Array.isArray(task.steps) ? [...task.steps].reverse() : [];
  setTextIfChanged(els.stepsCount, `${steps.length} pasos`);
  els.stepsLog.replaceChildren(
    ...steps.map((st) => {
      const isFileStep = st.kind === 'file' && Boolean(st.target);
      const row = document.createElement(isFileStep ? 'button' : 'div');
      if (isFileStep) row.type = 'button';
      row.className = `step-row${st.status === 'error' || st.status === 'blocked' ? ' err' : ''}${isFileStep ? ' file clickable' : ''}`;
      const tm = document.createElement('span');
      tm.className = 'step-time';
      tm.textContent = `+${fmtClock(st.elapsed_ms)}`;
      const pc = document.createElement('span');
      pc.className = 'step-piece';
      pc.textContent = PIECE_SHORT_LABELS[st.piece_id] || st.piece_id || 'Harness';
      const nm = document.createElement('span');
      nm.className = 'step-name';
      nm.textContent = st.name;
      const dt = document.createElement('span');
      dt.className = 'step-detail';
      dt.title = `${st.target || ''} ${st.detail || ''}`.trim();
      dt.textContent = st.target ? `${st.target} · ${st.detail}` : (st.detail || st.status);
      row.append(tm, pc, nm, dt);
      if (isFileStep) {
        row.addEventListener('click', () => {
          state.codeViewer?.update(task.files || [], { focusPath: st.target });
        });
      }
      return row;
    })
  );

  // Veredicto / Traba / Error / Informe EP-1 del harness
  if (task.ep1_report) {
    const ep = task.ep1_report;
    const isBlocked = Boolean(ep.verification?.false_verification_blocked);
    els.taskVerdictPanel.className = `verdict-box ${ep.pass ? 'pass' : (ep.verdict === 'pending_resumable' ? 'stall' : 'fail')}`;
    const summaryPrefix = isBlocked
      ? 'BLOQUEADO PRE-CIERRE (falsa verificación impedida por harness)'
      : (ep.pass ? 'EP-1 HARNESS: VERIFICADO' : `EP-1 HARNESS: ${ep.verdict}`);
    els.taskVerdictPanel.textContent = `${summaryPrefix} · ${ep.verification?.checks_passed ?? 0}/${ep.verification?.checks_total ?? 0} checks · ${fmtNum(ep.consumption?.tokens_total)} tok (${ep.consumption?.budget_pct ?? 0}%) · fugas:${ep.governance?.leaks_count ?? 0} (R-02:${ep.governance?.r02_mother_prompt_leaks ?? 0})`;
  } else if (task.stage === 'paused_resumable') {
    els.taskVerdictPanel.className = 'verdict-box stall';
    els.taskVerdictPanel.textContent = 'Pausa reanudable por caída de túnel/proveedor (NO es fallo del modelo). Pegá nueva URL/IP arriba para reanudar.';
  } else if (task.stall) {
    els.taskVerdictPanel.className = 'verdict-box stall';
    els.taskVerdictPanel.textContent = `Trabado en ${task.stall.piece_id} (${fmtClock(task.stall.elapsed_ms)}): ${task.stall.reason}`;
  } else if (task.hallucination || task.error || task.pass === false) {
    els.taskVerdictPanel.className = 'verdict-box fail';
    els.taskVerdictPanel.textContent = task.error || task.hallucination?.summary || 'La tarea no pasó verificación EP-1.';
  } else if (task.pass === true) {
    els.taskVerdictPanel.className = 'verdict-box pass';
    els.taskVerdictPanel.textContent = `PASS verificado sin fugas (${fmtClock(task.elapsed_ms)} · ${fmtUsd(task.cost_usd)}).`;
  } else {
    els.taskVerdictPanel.className = 'verdict-box';
    els.taskVerdictPanel.textContent = `En curso · fase actual: ${task.process_phase || 'thinking'} · pieza: ${task.current_piece_id || 'gateway_local'}`;
  }

  // Visor de código en vivo
  const files = Array.isArray(task.files) ? task.files : [];
  setTextIfChanged(els.liveFilesCount, `${files.length} archivo${files.length === 1 ? '' : 's'}`);
  if (updateCode) {
    state.codeViewer?.update(files, { focusPath: focusFilePath });
  }
}

function renderTelemetry(snap) {
  const m = snap.metrics || {};
  const cards = [
    { label: 'Progreso tanda', value: `${m.tasks_completed || 0}/${m.tasks_total || 24} (${m.tasks_passed || 0} PASS)`, cls: m.tasks_completed > 0 && m.tasks_passed < m.tasks_completed ? 'red' : 'lime' },
    { label: 'Tokens (in / out)', value: `${fmtNum(m.tokens_in)} / ${fmtNum(m.tokens_out)}`, cls: '' },
    { label: 'Cache / Costo USD', value: `${fmtNum(m.cache_read_tokens)} · ${fmtUsd(m.total_cost_usd)}`, cls: '' },
    { label: 'Latencia p50', value: `${fmtNum(m.latency_p50_ms)} ms`, cls: '' },
    { label: 'Trabas', value: String(m.stalls_count || 0), cls: m.stalls_count > 0 ? 'amber' : 'lime' },
    { label: 'Fugas', value: String(m.leaks_count || 0), cls: m.leaks_count > 0 ? 'red' : 'lime' },
  ];
  els.metricsGrid.replaceChildren(
    ...cards.map((c) => {
      const box = document.createElement('div');
      box.className = 'metric-cell';
      const lbl = document.createElement('span');
      lbl.className = 'metric-label';
      lbl.textContent = c.label;
      const val = document.createElement('span');
      val.className = `metric-value ${c.cls}`;
      val.textContent = c.value;
      box.append(lbl, val);
      return box;
    })
  );

  // Fugas
  if (!snap.leaks || snap.leaks.length === 0) {
    const clean = document.createElement('div');
    clean.className = 'leak-clean';
    clean.textContent = snap.status === 'idle'
      ? 'Monitor de fugas armado (listo para capturar en vivo).'
      : '0 fugas capturadas hasta ahora.';
    els.leaksPanel.replaceChildren(clean);
  } else {
    els.leaksPanel.replaceChildren(
      ...snap.leaks.map((lk) => {
        const item = document.createElement('div');
        item.className = 'leak-item';
        const strong = document.createElement('strong');
        strong.textContent = `[${lk.piece_id}] ${lk.title}`;
        const span = document.createElement('span');
        span.textContent = lk.detail;
        item.append(strong, span);
        item.addEventListener('click', () => {
          state.selectedPieceId = lk.piece_id;
          state.selectedEdgeId = lk.edge_id;
          if (lk.task_id) state.selectedTaskId = lk.task_id;
          renderAll(snap);
        });
        return item;
      })
    );
  }

  // Micro-decisiones
  const focusIds = ['trusted_employee', 'skills', 'governance', 'subtree_budget', 'gateway_local', 'ep1_verifier'];
  const rows = focusIds.map((id) => (snap.pieces || []).find((p) => p.id === id)).filter(Boolean);
  els.decisionsPanel.replaceChildren(
    ...rows.map((p) => {
      const findings = (p.failures_count || 0) + (p.leaks_count || 0);
      const box = document.createElement('div');
      box.className = `decision-row${findings + (p.stalls_count || 0) > 0 ? ' has-issue' : ''}`;
      const top = document.createElement('div');
      top.className = 'decision-top';
      const s1 = document.createElement('span');
      s1.textContent = p.name;
      const s2 = document.createElement('span');
      s2.textContent = findings > 0 ? `${findings} hallazgos` : (p.stalls_count > 0 ? `${p.stalls_count} trabas` : 'OK');
      top.append(s1, s2);
      const c = p.by_tier.chico;
      const g = p.by_tier.grande;
      const tiers = document.createElement('div');
      tiers.className = 'decision-tiers';
      tiers.textContent = `Chico: ${c.passed}/${c.tasks} · Grande: ${g.passed}/${g.tasks}`;
      const rec = (snap.recommendations || []).find((r) => r.piece_id === p.id);
      const dec = document.createElement('div');
      dec.className = 'decision-text';
      dec.textContent = rec ? `${rec.estado}: ${rec.motivo}` : p.micro_decision;
      box.append(top, tiers, dec);
      box.addEventListener('click', () => {
        state.selectedPieceId = p.id;
        if (!state.graphExpanded) toggleGraph(true);
        renderGraph(snap);
        renderInspector(snap);
      });
      return box;
    })
  );
}

function toggleGraph(forceState = null) {
  state.graphExpanded = forceState !== null ? Boolean(forceState) : !state.graphExpanded;
  els.graphCollapsible.hidden = !state.graphExpanded;
  els.graphToggleBtn.setAttribute('aria-expanded', String(state.graphExpanded));
  els.graphToggleBtn.textContent = state.graphExpanded ? 'Ocultar grafo 11 piezas' : 'Mostrar grafo 11 piezas';
  if (state.graphExpanded && state.snapshot) {
    renderGraph(state.snapshot);
    renderInspector(state.snapshot);
  }
}

function renderAll(snap) {
  state.snapshot = snap;
  if (!state.selectedTaskId && snap.tasks?.length) {
    state.selectedTaskId = taskKeyOf(snap.tasks[snap.tasks.length - 1]);
  }
  renderHeader(snap);
  renderConnectionsDialog(snap);
  renderContinuityBanner(snap);
  renderErrorBanner(snap);
  renderMissionStrip(snap);
  renderParallelBoard(snap);
  renderProcessAndCode(snap);
  renderTelemetry(snap);
  if (state.graphExpanded) {
    renderGraph(snap);
    renderInspector(snap);
  }
}

/* ---------- Red & Inicialización ---------- */
async function fetchWithTimeout(url, options = {}, timeoutMs = 14000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ac.signal });
    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, error: `HTTP ${res.status}: ${text.slice(0, 140)}` }; }
    return { res, data };
  } finally {
    clearTimeout(t);
  }
}

async function init() {
  installDialogLightDismissFallback();
  wireMainTabs();

  state.codeViewer = createCodeViewer(els.liveCodeViewer, {
    emptyMessage: 'Sin archivos modificados todavía — el código que escriba el modelo aparecerá acá en vivo (Diff y Archivo).',
    defaultMode: 'diff',
  });

  state.reportsView = createReportsView({
    rootEl: els.reportsRoot,
    deleteDialogEl: els.deleteReportDialog,
    resumeDialogEl: els.resumeRunDialog,
    onCountChange: (count) => {
      if (els.reportsCountBadge) els.reportsCountBadge.textContent = String(count);
    },
    onResumed: () => {
      selectMainTab('live');
    },
  });

  // Accesibilidad de validación tras interacción (Modern Web Guidance: accessible-error-announcement)
  if (els.continuityUrlInput && els.continuityUrlError) {
    const syncContinuityFieldAria = () => {
      const val = els.continuityUrlInput.value.trim();
      const valid = Boolean(val && /^(https?:\/\/|\d{1,3}(?:\.\d{1,3}){3}|localhost|[a-zA-Z0-9-]+\.[a-zA-Z0-9.-]+)/.test(val));
      els.continuityUrlInput.setAttribute('aria-invalid', valid ? 'false' : 'true');
      els.continuityUrlError.hidden = valid;
      if (valid) els.continuityUrlInput.removeAttribute('aria-describedby');
      else els.continuityUrlInput.setAttribute('aria-describedby', 'continuity-url-error');
      return valid;
    };
    els.continuityUrlInput.addEventListener('blur', () => {
      if (els.continuityUrlInput.value.trim()) syncContinuityFieldAria();
    });
    els.continuityUrlInput.addEventListener('input', () => {
      if (els.continuityUrlInput.getAttribute('aria-invalid') === 'true') syncContinuityFieldAria();
    });

    els.continuitySwapForm?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!syncContinuityFieldAria()) {
        els.continuityUrlInput.focus();
        return;
      }
      const endpointUrl = els.continuityUrlInput.value.trim();
      const pauseInfo = state.snapshot?.pause_info;
      const runId = pauseInfo?.run_id || state.snapshot?.run?.run_id || null;
      const endpointApi = pauseInfo?.active_process ? '/api/live/endpoint' : '/api/live/resume';
      els.continuityApplyBtn.disabled = true;
      els.continuityFeedback.classList.remove('error-text');
      els.continuityFeedback.textContent = 'Probando nuevo túnel/IP y aplicando reanudación…';
      try {
        const { res, data } = await fetchWithTimeout(endpointApi, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ run_id: runId, endpoint_url: endpointUrl }),
        });
        if (!res.ok || !data.ok) {
          const msg = data.error || `HTTP ${res.status}`;
          els.continuityFeedback.classList.add('error-text');
          els.continuityFeedback.textContent = `No se pudo aplicar: ${msg}`;
          els.continuityUrlInput.setAttribute('aria-invalid', 'true');
          els.continuityUrlError.hidden = false;
          els.continuityUrlError.textContent = msg;
          els.continuityUrlInput.setAttribute('aria-describedby', 'continuity-url-error');
        } else {
          els.continuityFeedback.classList.remove('error-text');
          els.continuityFeedback.textContent = pauseInfo?.active_process
            ? `URL/IP actualizada (${data.provider_url}); el vigilante reanudará en segundos…`
            : `Corrida ${runId} reanudada en ${data.provider_url}.`;
          els.continuityUrlInput.value = '';
        }
      } catch (err) {
        els.continuityFeedback.classList.add('error-text');
        els.continuityFeedback.textContent = `Error de red: ${err.message}`;
      } finally {
        els.continuityApplyBtn.disabled = false;
      }
    });
  }

  els.graphToggleBtn.addEventListener('click', () => toggleGraph());
  els.connectionsBtn.addEventListener('click', () => {
    setModalFeedback('');
    els.connectionsDialog.showModal();
  });

  els.liveTaskSelect.addEventListener('change', () => {
    state.selectedTaskId = els.liveTaskSelect.value;
    if (state.snapshot) renderAll(state.snapshot);
  });

  // Lanzamiento unificado: SIEMPRE tanda completa (24 tareas)
  els.launchBtn.addEventListener('click', async () => {
    const engine = els.engineSelect.value || 'agy_calibrated';
    const lm = state.snapshot?.local_models;
    if (engine === 'colab_t4' && lm?.colab_t4?.status !== 'connected') {
      setModalFeedback('Conectá Colab T4 primero (pegá la URL del túnel y pulsá Activar Colab T4).', true);
      els.connectionsDialog.showModal();
      return;
    }
    if (engine === 'kaggle_2xt4' && lm?.kaggle_2xt4?.status !== 'connected') {
      setModalFeedback('Conectá Kaggle 2xT4 primero (pegá la URL del túnel y pulsá Activar Kaggle 2xT4).', true);
      els.connectionsDialog.showModal();
      return;
    }
    if (engine === 'parallel_14b_32b' && (lm?.colab_t4?.status !== 'connected' || lm?.kaggle_2xt4?.status !== 'connected')) {
      setModalFeedback('Para correr en paralelo (14B + 32B) conectá ambos túneles primero.', true);
      els.connectionsDialog.showModal();
      return;
    }

    state.selectedTaskId = null;
    selectMainTab('live');
    setFeedback('Lanzando tanda completa (24 tareas)…');
    try {
      const { res, data } = await fetchWithTimeout('/api/live/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          engine,
          tasks: 'all',
          mode: 'v2_gateway',
          trials: 1,
        }),
      });
      if (!res.ok) {
        setFeedback(`Error al lanzar: ${data.error || `HTTP ${res.status}`}`, true);
      } else {
        const label = data.parallel ? (data.runs || []).map((r) => r.engine_label).join(' + ') : data.run_id;
        setFeedback(`Tanda completa lanzada: ${label}`);
      }
    } catch (err) {
      setFeedback(`Error de red al lanzar: ${err.message}`, true);
    }
  });

  els.stopBtn.addEventListener('click', async () => {
    setFeedback('Deteniendo corrida y guardando informe parcial…');
    try {
      await fetch('/api/live/stop', { method: 'POST' });
    } catch (err) {
      setFeedback(`Error al detener: ${err.message}`, true);
    }
  });

  // Cablear acciones Colab / Kaggle dentro del modal Conexiones
  const wireRemoteNode = ({ target, label, defaultModel, activateBtn, probeBtn, copyBtn, urlInput, modelInput, snippetEl }) => {
    const runAction = async (endpoint, btn, busyText) => {
      const modelId = modelInput.value.trim() || defaultModel;
      const endpointUrl = urlInput.value.trim();
      setModalFeedback(busyText, false);
      if (btn) btn.disabled = true;
      if (state.snapshot?.local_models?.[target]) {
        state.snapshot.local_models[target].status = 'probing';
        state.snapshot.local_models[target].endpoint_url = endpointUrl;
        renderConnectionsDialog(state.snapshot);
      }
      try {
        const { data } = await fetchWithTimeout(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, endpoint_url: endpointUrl, model_id: modelId }),
        });
        const node = data[target];
        if (state.snapshot?.local_models && node) {
          state.snapshot.local_models[target] = node;
          if (data.active_target) state.snapshot.local_models.active_target = data.active_target;
          renderConnectionsDialog(state.snapshot);
        }
        if (data.ok && endpoint.endsWith('/activate')) {
          els.engineSelect.value = target;
        }
        setModalFeedback(
          data.ok ? `${label} listo (${node?.latency_ms}ms)` : `${label}: ${node?.error || data.error || 'sin respuesta'}`,
          !data.ok
        );
      } catch (err) {
        const msg = err.name === 'AbortError' ? `Timeout (14s) probando ${label}` : `Error en ${label}: ${err.message}`;
        setModalFeedback(msg, true);
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    activateBtn?.addEventListener('click', () => runAction('/api/live/local-models/activate', activateBtn, `Activando ${label}…`));
    probeBtn?.addEventListener('click', () => runAction('/api/live/local-models/probe', probeBtn, `Probando ${label}…`));
    copyBtn?.addEventListener('click', async () => {
      const snippet = state.snapshot?.local_models?.[target]?.snippet || snippetEl?.textContent || '';
      try {
        await navigator.clipboard.writeText(snippet);
        setModalFeedback(`Celda de ${label} copiada al portapapeles.`);
      } catch {
        setModalFeedback(`No se pudo copiar automáticamente; desplegá la celda abajo.`, true);
      }
    });
  };

  wireRemoteNode({
    target: 'colab_t4', label: 'Colab T4', defaultModel: 'qwen3:14b',
    activateBtn: els.colabActivateBtn, probeBtn: els.colabProbeBtn, copyBtn: els.colabCopyBtn,
    urlInput: els.colabUrlInput, modelInput: els.colabModelInput, snippetEl: els.colabSnippet,
  });

  wireRemoteNode({
    target: 'kaggle_2xt4', label: 'Kaggle 2xT4', defaultModel: 'qwen3:32b',
    activateBtn: els.kaggleActivateBtn, probeBtn: els.kaggleProbeBtn, copyBtn: els.kaggleCopyBtn,
    urlInput: els.kaggleUrlInput, modelInput: els.kaggleModelInput, snippetEl: els.kaggleSnippet,
  });

  els.panelUseAgyBtn.addEventListener('click', async () => {
    await fetch('/api/live/local-models/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'agy' }),
    });
    els.engineSelect.value = 'agy_calibrated';
    setModalFeedback('Motor vuelto a agy (calibrado).');
  });

  els.panelRunParallelBtn?.addEventListener('click', () => {
    els.engineSelect.value = 'parallel_14b_32b';
    els.connectionsDialog.close();
    els.launchBtn.click();
  });

  // Carga inicial en paralelo
  const [cfgRes, snapRes] = await Promise.all([
    fetch('/api/live/config'),
    fetch('/api/live/snapshot'),
  ]);
  state.config = await cfgRes.json();
  const snapPayload = await snapRes.json();
  if (snapPayload?.snapshot) renderAll(snapPayload.snapshot);
  await state.reportsView.refresh().catch(() => {});

  const params = new URLSearchParams(window.location.search);
  if (params.get('static_capture') === '1') return;

  // Stream SSE
  const es = new EventSource('/api/live/stream');
  state.sse = es;
  let openedOnce = false;
  es.onopen = async () => {
    els.sseConnBadge.className = 'sse-pill connected';
    els.sseConnBadge.textContent = 'SSE';
    if (openedOnce) {
      try {
        const res = await fetch('/api/live/snapshot');
        const payload = await res.json();
        if (payload?.snapshot) renderAll(payload.snapshot);
        state.reportsView.refresh();
      } catch { /* retry next event */ }
    }
    openedOnce = true;
  };
  es.onerror = () => {
    els.sseConnBadge.className = 'sse-pill error';
    els.sseConnBadge.textContent = 'SSE…';
  };
  es.addEventListener('snapshot', (ev) => {
    renderAll(JSON.parse(ev.data));
  });
  es.addEventListener('reports_updated', () => {
    state.reportsView?.refresh();
  });
  es.addEventListener('file_changed', (ev) => {
    const snap = state.snapshot;
    if (!snap) return;
    const msg = JSON.parse(ev.data);
    const task = (snap.tasks || []).find((t) =>
      (msg.task_key && taskKeyOf(t) === msg.task_key) || t.task_id === msg.task_id
    );
    if (!task) {
      fetch('/api/live/snapshot').then((r) => r.json()).then((p) => {
        if (p?.snapshot) renderAll(p.snapshot);
      }).catch(() => {});
      return;
    }
    if (!msg.file) return;
    if (!Array.isArray(task.files)) task.files = [];
    const idx = task.files.findIndex((f) => f.rel_path === msg.file.rel_path);
    if (idx >= 0) task.files[idx] = msg.file;
    else task.files.unshift(msg.file);
    if (msg.process_phase) task.process_phase = msg.process_phase;
    if (msg.phase_states) task.phase_states = msg.phase_states;
    if (msg.step) {
      if (!Array.isArray(task.steps)) task.steps = [];
      const last = task.steps[task.steps.length - 1];
      if (!last || last.seq !== msg.step.seq) {
        task.steps.push(msg.step);
        if (task.steps.length > 120) task.steps.shift();
      }
    }
    const focused = getFocusedTask(snap);
    if (focused && taskKeyOf(focused) === taskKeyOf(task)) {
      renderMissionStrip(snap);
      renderProcessAndCode(snap, { focusFilePath: msg.file.rel_path, updateCode: true });
    }
  });
  es.addEventListener('delta', (ev) => {
    const snap = state.snapshot;
    if (!snap) return;
    const d = JSON.parse(ev.data);
    snap.last_event_at = d.ts || snap.last_event_at;
    snap.total_packets = d.total_packets ?? snap.total_packets;
    snap.last_packet = d.last_packet || snap.last_packet;
    if (d.active_task_id) snap.active_task_id = d.active_task_id;
    if (d.status) snap.status = d.status;

    if (d.task_patch) {
      const idx = (snap.tasks || []).findIndex((t) =>
        (d.task_patch.task_key && taskKeyOf(t) === d.task_patch.task_key)
        || (!d.task_patch.task_key && t.task_id === d.task_patch.task_id)
      );
      if (idx >= 0) {
        const t = snap.tasks[idx];
        Object.assign(t, {
          stage: d.task_patch.stage,
          current_piece_id: d.task_patch.current_piece_id,
          tokens_in: d.task_patch.tokens_in,
          tokens_out: d.task_patch.tokens_out,
          cache_read_tokens: d.task_patch.cache_read_tokens,
          elapsed_ms: d.task_patch.elapsed_ms,
          tool_calls: d.task_patch.tool_calls,
          inference_calls: d.task_patch.inference_calls,
          stall: d.task_patch.stall,
          ...(d.task_patch.process_phase ? { process_phase: d.task_patch.process_phase } : {}),
          ...(d.task_patch.phase_states ? { phase_states: d.task_patch.phase_states } : {}),
          thoughts: (() => {
            const tail = d.task_patch.thoughts_tail || [];
            if (!tail.length) return t.thoughts;
            const prev = (t.thoughts || []).reduce((acc, th) => mergeThoughtClient(acc, th.thinking_excerpt || ''), '');
            const merged = tail.reduce((acc, th) => mergeThoughtClient(acc, th.thinking_excerpt || ''), prev);
            return [{ ...(tail[tail.length - 1]), thinking_excerpt: merged }];
          })(),
        });
        if (Array.isArray(d.task_patch.steps_tail) && d.task_patch.steps_tail.length) {
          if (!Array.isArray(t.steps)) t.steps = [];
          const incoming = d.task_patch.steps_tail[0];
          const last = t.steps[t.steps.length - 1];
          if (!last || last.seq !== incoming.seq) {
            t.steps.push(incoming);
            if (t.steps.length > 120) t.steps.shift();
          }
        }
      }
      snap.metrics.tokens_in = snap.tasks.reduce((s, x) => s + (x.tokens_in || 0), 0);
      snap.metrics.tokens_out = snap.tasks.reduce((s, x) => s + (x.tokens_out || 0), 0);
      snap.metrics.cache_read_tokens = snap.tasks.reduce((s, x) => s + (x.cache_read_tokens || 0), 0);
    }
    if (d.piece_patch) {
      const pi = (snap.pieces || []).findIndex((p) => p.id === d.piece_patch.id);
      if (pi >= 0) snap.pieces[pi] = d.piece_patch;
    }
    if (d.edge_patch) {
      const ei = (snap.edges || []).findIndex((e) => e.id === d.edge_patch.id);
      if (ei >= 0) snap.edges[ei] = d.edge_patch;
    }

    renderHeader(snap);
    renderMissionStrip(snap);
    renderProcessAndCode(snap, { updateCode: false });
    renderTelemetry(snap);
    if (state.graphExpanded) {
      renderGraph(snap);
      if (d.piece_patch && d.piece_patch.id === state.selectedPieceId) renderInspector(snap);
    }
    if ((d.leaks_count && d.leaks_count > (snap.leaks?.length || 0)) || d.piece_patch?.status === 'fail') {
      fetch('/api/live/snapshot').then((r) => r.json()).then((p) => {
        if (p?.snapshot) renderAll(p.snapshot);
      }).catch(() => {});
    }
  });

  if (!state.clockTimer) {
    state.clockTimer = setInterval(() => {
      if (state.snapshot?.status === 'running') updateLiveClock(state.snapshot);
    }, 500);
  }
}

init().catch((err) => {
  if (els.runSubtitle) els.runSubtitle.textContent = `Error inicializando visor: ${err.message}`;
});
