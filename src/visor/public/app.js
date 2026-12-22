const SVG_NS = 'http://www.w3.org/2000/svg';
const NODE_W = 204;
const NODE_H = 74;

const state = {
  snapshot: null,
  config: null,
  selectedTaskId: null,
  selectedPieceId: 'gateway_local',
  selectedEdgeId: null,
  sse: null,
  graphDom: null,
  seenEdgeSeq: new Map(),
  activeParticles: 0,
  clockTimer: null,
  stageDom: null,
  thoughtTaskKey: null,
  selectSig: '',
  parallelDom: new Map(),
};

const STAGE_LABELS_ES = {
  arrived: 'LLEGÓ',
  thinking: 'PENSANDO',
  stalled: 'TRABADO',
  passed: 'PASÓ',
  hallucinated: 'ALUCINÓ',
  failed: 'FALLÓ',
};

const STATUS_LABELS_ES = {
  idle: 'en espera',
  running: 'en vivo',
  completed: 'completada',
  error: 'con error',
  stopped: 'detenida',
};

function labelStage(stage) {
  return STAGE_LABELS_ES[String(stage || '').toLowerCase()] || String(stage || '').toUpperCase();
}

function labelStatus(st) {
  return STATUS_LABELS_ES[String(st || '').toLowerCase()] || String(st || '');
}

const els = {
  runSubtitle: document.getElementById('run-subtitle'),
  launchTasks: document.getElementById('launch-tasks'),
  launchModel: document.getElementById('launch-model'),
  launchBtn: document.getElementById('launch-btn'),
  stopBtn: document.getElementById('stop-btn'),
  livePill: document.getElementById('live-pill'),
  svg: document.getElementById('harness-svg'),
  liveErrorBanner: document.getElementById('live-error-banner'),
  edgeBanner: document.getElementById('edge-banner'),
  liveTaskSelect: document.getElementById('live-task-select'),
  taskFourStages: document.getElementById('task-four-stages'),
  metricsGrid: document.getElementById('metrics-grid'),
  leaksPanel: document.getElementById('leaks-panel'),
  decisionsPanel: document.getElementById('decisions-panel'),
  inspectorTitle: document.getElementById('inspector-title'),
  inspectorBody: document.getElementById('inspector-body'),
  timelineTitle: document.getElementById('timeline-title'),
  timelineList: document.getElementById('timeline-list'),
  liveClock: document.getElementById('live-clock'),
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
  sseConnBadge: document.getElementById('sse-conn-badge'),
  activeEngineLabel: document.getElementById('active-engine-label'),
  colabLiveSummary: document.getElementById('colab-live-summary'),
  kaggleLiveSummary: document.getElementById('kaggle-live-summary'),
  bancaLiveSummary: document.getElementById('banca-live-summary'),
  panelRunBancaBtn: document.getElementById('panel-run-banca-btn'),
  panelRunParallelBtn: document.getElementById('panel-run-parallel-btn'),
  panelUseAgyBtn: document.getElementById('panel-use-agy-btn'),
  parallelBoard: document.getElementById('parallel-board'),
  launchFeedback: document.getElementById('launch-feedback'),
};

function createSvgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, String(v));
  }
  return node;
}

function fmtNum(n) {
  return Number(n || 0).toLocaleString('en-US');
}

function fmtUsd(n) {
  return `$${Number(n || 0).toFixed(4)}`;
}

function clip(text, max = 26) {
  const s = String(text || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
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
      return {
        d: `M ${fromNode.x - hw} ${fromNode.y - 12} C 245 310, 175 240, ${toNode.x + 25} ${toNode.y + hh}`,
        lx: 205,
        ly: 185,
      };
    case 'e_emp_gov':
      return { d: `M ${fromNode.x - 16} ${fromNode.y + hh} L ${toNode.x - 16} ${toNode.y - hh}`, lx: 416, ly: 212 };
    case 'e_gw_gov':
      return { d: `M ${fromNode.x - hw + 18} ${fromNode.y + hh} L ${toNode.x + hw - 18} ${toNode.y - hh}`, lx: 580, ly: 175 };
    case 'e_gw_pool':
      return { d: `M ${fromNode.x - 18} ${fromNode.y + hh} L ${toNode.x - 18} ${toNode.y - hh}`, lx: 745, ly: 218 };
    case 'e_pool_429':
      return {
        d: `M ${fromNode.x + 36} ${fromNode.y - hh} C ${fromNode.x + 115} 255, ${toNode.x + 115} 170, ${toNode.x + 36} ${toNode.y + hh}`,
        lx: 888,
        ly: 212,
      };
    case 'e_bridge_mem':
      return { d: `M ${fromNode.x + 10} ${fromNode.y + hh} L ${toNode.x + 10} ${toNode.y - hh}`, lx: 1108, ly: 212 };
    case 'e_emp_mem':
      return {
        d: `M ${fromNode.x + hw - 12} ${fromNode.y + hh} C 640 272, 920 272, ${toNode.x - hw + 18} ${toNode.y - hh}`,
        lx: 938,
        ly: 268,
      };
    case 'e_gov_budget':
      return { d: `M ${fromNode.x} ${fromNode.y + hh} L ${toNode.x} ${toNode.y - hh}`, lx: 440, ly: 458 };
    case 'e_budget_sub':
      return { d: `M ${fromNode.x - hw} ${fromNode.y} L ${toNode.x + hw} ${toNode.y}`, lx: 282, ly: 560 };
    case 'e_gov_ep1':
      return { d: `M ${fromNode.x + hw - 18} ${fromNode.y + hh} L ${toNode.x - hw + 18} ${toNode.y - hh}`, lx: 605, ly: 472 };
    case 'e_ep1_loop':
      return {
        d: `M ${fromNode.x - 10} ${fromNode.y - hh} C 645 450, 615 245, ${toNode.x + 56} ${toNode.y + hh}`,
        lx: 608,
        ly: 408,
      };
    default: {
      const mx = (fromNode.x + toNode.x) / 2;
      const my = (fromNode.y + toNode.y) / 2;
      return { d: `M ${fromNode.x} ${fromNode.y} L ${toNode.x} ${toNode.y}`, lx: mx, ly: my };
    }
  }
}

function pieceColors(p, isSelected) {
  const hasFailOrLeak = p.status === 'leak' || p.status === 'fail' || p.leaks_count > 0 || p.failures_count > 0;
  const isStalled = p.status === 'stalled';
  if (hasFailOrLeak) {
    return { stroke: '#fb4b5e', fill: '#28101c', dot: '#fb4b5e', met: '#fb4b5e' };
  }
  if (isStalled) {
    return { stroke: '#f59e0b', fill: '#291d0e', dot: '#f59e0b', met: '#f59e0b' };
  }
  if (p.status === 'active') {
    return { stroke: '#a3e635', fill: '#1d2618', dot: '#a3e635', met: '#a3e635' };
  }
  if (isSelected) {
    return { stroke: '#a3e635', fill: '#231942', dot: p.status === 'ok' ? '#a3e635' : '#a78bfa', met: '#a3e635' };
  }
  if (p.status === 'ok') {
    return { stroke: '#7c3aed', fill: '#17112b', dot: '#a3e635', met: '#a3e635' };
  }
  return { stroke: '#3a3154', fill: '#130e22', dot: '#6c6285', met: '#7f7694' };
}

function packetColors(kind) {
  if (kind === 'leak' || kind === 'error') return { fill: '#fb4b5e', stroke: '#ffe4e8' };
  if (kind === 'tool') return { fill: '#a78bfa', stroke: '#f5f1e6' };
  if (kind === 'ok') return { fill: '#a3e635', stroke: '#f7fee7' };
  return { fill: '#a3e635', stroke: '#f5f1e6' };
}

function buildGraphSkeleton(snap) {
  const svg = els.svg;
  svg.replaceChildren();

  const defs = createSvgEl('defs');
  for (const m of [
    { id: 'arrow-lime', color: '#a3e635' },
    { id: 'arrow-violet', color: '#a78bfa' },
    { id: 'arrow-muted', color: '#5c5373' },
    { id: 'arrow-stall', color: '#f59e0b' },
    { id: 'arrow-leak', color: '#fb4b5e' },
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
  const staticMarkersLayer = createSvgEl('g', { id: 'static-markers-layer' });
  const packetsLayer = createSvgEl('g', { id: 'packets-layer' });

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
    const pillRect = createSvgEl('rect', { y: ly - 10, height: 18, rx: 5 });
    const pillText = createSvgEl('text', {
      x: lx,
      y: ly + 2.5,
      'text-anchor': 'middle',
      'font-size': '10',
      'font-family': 'JetBrains Mono, ui-monospace, monospace',
    });
    pillGroup.append(pillRect, pillText);
    pillGroup.addEventListener('click', onSelectEdge);
    labelsLayer.appendChild(pillGroup);

    edgeDom.set(edge.id, { visPath, hitPath, pillRect, pillText, pillGroup, lx, ly });
  }

  for (const p of snap.pieces) {
    const x = p.x - NODE_W / 2;
    const y = p.y - NODE_H / 2;
    const g = createSvgEl('g', { class: 'svg-node', tabindex: '0', role: 'button' });
    const rect = createSvgEl('rect', { x, y, width: NODE_W, height: NODE_H, rx: 9 });
    const dot = createSvgEl('circle', { cx: x + 14, cy: y + 18, r: 4.5 });
    const title = createSvgEl('text', {
      x: x + 24, y: y + 22, fill: '#f5f1e6', 'font-size': '12.5', 'font-weight': '600', 'font-family': 'Space Grotesk, system-ui, sans-serif',
    });
    title.textContent = p.name;
    const statsLine = createSvgEl('text', {
      x: x + 12, y: y + 40, fill: '#b9b1c8', 'font-size': '10', 'font-family': 'JetBrains Mono, ui-monospace, monospace',
    });
    const bottomLine = createSvgEl('text', {
      x: x + 12, y: y + 59, 'font-size': '10', 'font-family': 'JetBrains Mono, ui-monospace, monospace',
    });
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
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectPiece();
      }
    });
    nodesLayer.appendChild(g);
    nodeDom.set(p.id, { g, rect, dot, title, statsLine, bottomLine });
  }

  svg.append(edgesLayer, labelsLayer, nodesLayer, staticMarkersLayer, packetsLayer);
  state.graphDom = { edgeDom, nodeDom, staticMarkersLayer, packetsLayer };
}

function drawPacketDotAt(layer, pathEl, fraction, label, kind) {
  let len = 0;
  try { len = pathEl.getTotalLength(); } catch { return null; }
  if (!len) return null;
  const pt = pathEl.getPointAtLength(Math.max(0, Math.min(1, fraction)) * len);
  const pal = packetColors(kind);
  const g = createSvgEl('g', { class: 'flow-packet', transform: `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})` });
  const halo = createSvgEl('circle', { r: '10', fill: pal.fill, opacity: '0.28' });
  const core = createSvgEl('circle', { r: '4.6', fill: pal.fill, stroke: pal.stroke, 'stroke-width': '1.3' });
  g.append(halo, core);
  if (label) {
    const tag = createSvgEl('text', {
      x: '0',
      y: '-11',
      'text-anchor': 'middle',
      fill: '#f5f1e6',
      'font-size': '9',
      'font-family': 'JetBrains Mono, ui-monospace, monospace',
    });
    tag.textContent = clip(label, 14);
    g.appendChild(tag);
  }
  layer.appendChild(g);
  return { g, len };
}

function spawnEdgePacket(edgeId, label, kind = 'flow') {
  if (!state.graphDom || state.activeParticles >= 14) return;
  const dom = state.graphDom.edgeDom.get(edgeId);
  if (!dom) return;
  const created = drawPacketDotAt(state.graphDom.packetsLayer, dom.visPath, 0, label, kind);
  if (!created) return;

  state.activeParticles += 1;
  const startTs = performance.now();
  const durMs = 680;
  const stepFrame = (now) => {
    const t = Math.min(1, (now - startTs) / durMs);
    const eased = 1 - Math.pow(1 - t, 2);
    const pt = dom.visPath.getPointAtLength(eased * created.len);
    created.g.setAttribute('transform', `translate(${pt.x.toFixed(1)}, ${pt.y.toFixed(1)})`);
    created.g.setAttribute('opacity', t > 0.85 ? String(((1 - t) / 0.15).toFixed(2)) : '1');
    if (t < 1 && created.g.isConnected) {
      requestAnimationFrame(stepFrame);
    } else {
      created.g.remove();
      state.activeParticles = Math.max(0, state.activeParticles - 1);
    }
  };
  requestAnimationFrame(stepFrame);
}

function renderGraph(snap) {
  if (!snap) return;
  if (!state.graphDom || state.graphDom.nodeDom.size !== snap.pieces.length) {
    buildGraphSkeleton(snap);
  }
  const { edgeDom, nodeDom, staticMarkersLayer } = state.graphDom;
  const isRunActive = snap.status === 'running';
  const isStaticCapture = new URLSearchParams(window.location.search).get('static_capture') === '1';

  const activeRecentEdges = [];
  for (const edge of snap.edges) {
    const dom = edgeDom.get(edge.id);
    if (!dom) continue;

    const hasLeak = edge.leak_count > 0;
    const isStall = edge.stall_count > 0;
    const isSel = state.selectedEdgeId === edge.id;
    const stroke = hasLeak
      ? '#fb4b5e'
      : (isStall ? '#f59e0b' : (!edge.active ? '#463d5e' : (edge.kind === 'loop' ? '#a78bfa' : '#a3e635')));
    const markerId = hasLeak
      ? 'url(#arrow-leak)'
      : (isStall ? 'url(#arrow-stall)' : (!edge.active ? 'url(#arrow-muted)' : (edge.kind === 'loop' ? 'url(#arrow-violet)' : 'url(#arrow-lime)')));

    const isFlowing = Boolean(isRunActive && (edge.active || hasLeak));
    dom.visPath.setAttribute('stroke', stroke);
    dom.visPath.setAttribute('stroke-width', isSel ? '3.3' : (edge.active ? '2.3' : '1.3'));
    dom.visPath.setAttribute('stroke-dasharray', isFlowing ? '8 6' : (edge.kind === 'loop' ? '6 4' : (edge.active ? 'none' : '3 4')));
    dom.visPath.setAttribute('marker-end', markerId);
    dom.visPath.setAttribute('opacity', edge.active || hasLeak || isStall ? '0.96' : '0.45');
    dom.visPath.classList.toggle('edge-flowing', isFlowing);

    const badgeText = clip(edge.badge, 22);
    const badgeW = Math.min(168, Math.max(54, badgeText.length * 6.5 + 14));
    dom.pillRect.setAttribute('x', String(dom.lx - badgeW / 2));
    dom.pillRect.setAttribute('width', String(badgeW));
    dom.pillRect.setAttribute('fill', hasLeak ? '#31101d' : (isStall ? '#2e200b' : '#130e22'));
    dom.pillRect.setAttribute('stroke', isSel ? '#f5f1e6' : stroke);
    dom.pillRect.setAttribute('stroke-width', isSel ? '1.4' : '0.9');
    dom.pillText.setAttribute('fill', hasLeak ? '#fb4b5e' : (isStall ? '#f59e0b' : (edge.active ? '#f5f1e6' : '#7f7694')));
    dom.pillText.textContent = badgeText;

    const seq = Number(edge.packet_seq || 0);
    const prevSeq = state.seenEdgeSeq.get(edge.id) ?? 0;
    if (seq > prevSeq) {
      state.seenEdgeSeq.set(edge.id, seq);
      if (!isStaticCapture) {
        spawnEdgePacket(edge.id, edge.last_packet_label || badgeText, edge.last_packet_kind || 'flow');
      }
    }
    if (edge.active && seq > 0) {
      activeRecentEdges.push(edge);
    }
  }

  staticMarkersLayer.replaceChildren();
  if (isStaticCapture && activeRecentEdges.length > 0) {
    const sampleEdges = activeRecentEdges.slice(-3);
    sampleEdges.forEach((edge, i) => {
      const dom = edgeDom.get(edge.id);
      if (dom) drawPacketDotAt(staticMarkersLayer, dom.visPath, 0.28 + i * 0.22, edge.last_packet_label || edge.badge, edge.last_packet_kind);
    });
  }

  for (const p of snap.pieces) {
    const dom = nodeDom.get(p.id);
    if (!dom) continue;
    const isSel = state.selectedPieceId === p.id;
    const pal = pieceColors(p, isSel);
    const isPulsing = Boolean(isRunActive && p.status === 'active');

    dom.g.setAttribute('aria-label', `${p.name}: ${p.last_detail}`);
    dom.g.classList.toggle('node-active-pulse', isPulsing);
    dom.rect.setAttribute('fill', pal.fill);
    dom.rect.setAttribute('stroke', pal.stroke);
    dom.rect.setAttribute('stroke-width', isSel || p.leaks_count > 0 || p.failures_count > 0 || p.status === 'active' ? '2.2' : '1.3');
    dom.dot.setAttribute('fill', pal.dot);

    const consumo = p.tokens_total > 0 ? `${fmtNum(p.tokens_total)} tok` : (p.chars_total > 0 ? `${fmtNum(p.chars_total)}c` : `${p.ops_count} ops`);
    dom.statsLine.textContent = `fallas:${p.failures_count + p.leaks_count} · trabas:${p.stalls_count} · ${consumo}`;

    const statusMsg = p.where_it_fails.length > 0
      ? `NO PASA: ${p.where_it_fails[0]}`
      : (p.status === 'stalled' ? `TRABADO: ${p.last_detail}` : p.last_detail);
    dom.bottomLine.setAttribute('fill', pal.met);
    dom.bottomLine.textContent = clip(statusMsg, 27);
  }
}

function renderEdgeBanner(edge) {
  if (!edge) {
    els.edgeBanner.hidden = true;
    return;
  }
  els.edgeBanner.hidden = false;
  els.edgeBanner.className = `edge-banner${edge.leak_count > 0 ? ' leak' : ''}`;
  els.edgeBanner.textContent = `${edge.label} (${edge.from} → ${edge.to}): ${edge.badge} — ${edge.detail}`;
}

function taskKeyOf(t) {
  return t?.task_key || t?.task_id || '';
}

function setTextIfChanged(el, txt) { if (el && el.textContent !== txt) el.textContent = txt; }

function renderParallelBoard(snap) {
  const runs = snap.parallel_runs || [];
  if (!els.parallelBoard) return;
  if (runs.length < 2) {
    els.parallelBoard.hidden = true;
    els.parallelBoard.replaceChildren();
    state.parallelDom.clear();
    return;
  }
  els.parallelBoard.hidden = false;
  const seen = new Set();
  for (const r of runs) {
    seen.add(r.run_id);
    let d = state.parallelDom.get(r.run_id);
    if (!d) {
      const card = document.createElement('div');
      const head = document.createElement('div'); head.className = 'parallel-run-head';
      const title = document.createElement('span');
      const pill = document.createElement('span');
      head.append(title, pill);
      const meta = document.createElement('div'); meta.className = 'parallel-run-meta';
      const thought = document.createElement('div'); thought.className = 'parallel-run-thought';
      card.append(head, meta, thought);
      d = { card, title, pill, meta, thought };
      state.parallelDom.set(r.run_id, d);
      els.parallelBoard.appendChild(card);
    }
    d.card.className = `parallel-run-card ${r.status === 'running' ? 'running' : (r.status === 'error' ? 'error' : '')}`;
    setTextIfChanged(d.title, `${r.engine_label || r.model} (${r.model})`);
    d.pill.className = `status-pill ${r.status === 'running' ? 'probing' : (r.status === 'completed' ? 'connected' : (r.status === 'error' ? 'error' : 'disconnected'))}`;
    setTextIfChanged(d.pill, `${r.tasks_completed}/${r.tasks_total} · ${r.tasks_passed} PASÓ`);
    const activeTxt = r.active_task_id ? `${r.active_task_id} (${labelStage(r.active_stage || 'arrived')})` : labelStatus(r.status);
    setTextIfChanged(d.meta, `${activeTxt} · ${fmtNum((r.tokens_in || 0) + (r.tokens_out || 0))} tok · ${r.tool_calls || 0} tools · ${fmtNum(r.elapsed_ms || 0)} ms`);
    setTextIfChanged(d.thought, r.latest_thought || 'Esperando primer paso de pensamiento/tool…');
  }
  for (const [id, d] of state.parallelDom) {
    if (!seen.has(id)) { d.card.remove(); state.parallelDom.delete(id); }
  }
}

function mergeThoughtClient(prev, incoming) {
  const p = String(prev || ''); const n = String(incoming || '');
  if (!n) return p;
  if (!p || n.startsWith(p)) return n;
  if (n.trim().length >= 12 && p.includes(n.trim())) return p;
  const maxK = Math.min(p.length, n.length, 2000);
  for (let k = maxK; k >= 12; k--) if (p.endsWith(n.slice(0, k))) return p + n.slice(k);
  return p.endsWith('\n') ? p + n : `${p}\n\n${n}`;
}

function ensureStageDom() {
  if (state.stageDom) return state.stageDom;
  const makeCard = () => {
    const card = document.createElement('div');
    const title = document.createElement('div'); title.className = 'stage-card-title';
    const t1 = document.createElement('span');
    const pill = document.createElement('span'); pill.className = 'stage-pill';
    title.append(t1, pill);
    const body = document.createElement('div'); body.className = 'stage-body';
    card.append(title, body);
    return { card, t1, pill, body };
  };
  const c1 = makeCard(); const c3 = makeCard(); const c4 = makeCard();
  const c2 = makeCard();
  const stream = document.createElement('div'); stream.className = 'thought-stream';
  const thoughtText = document.createElement('div'); thoughtText.className = 'thought-item thought-continuous';
  const cursor = document.createElement('span'); cursor.className = 'stream-cursor';
  stream.appendChild(thoughtText);
  c2.card.appendChild(stream);
  c2.body.remove();
  state.stageDom = { c1, c2, c3, c4, stream, thoughtText, cursor };
  return state.stageDom;
}

function renderFourStages(snap) {
  const tasks = snap.tasks || [];
  const task = tasks.find((t) => taskKeyOf(t) === state.selectedTaskId || t.task_id === state.selectedTaskId) || tasks[tasks.length - 1] || null;

  const sig = tasks.map((t) => `${taskKeyOf(t)}:${t.stage}`).join('|');
  if (sig !== state.selectSig) {
    state.selectSig = sig;
    const opts = tasks.map((t) => {
      const opt = document.createElement('option');
      opt.value = taskKeyOf(t);
      opt.textContent = `${t.engine_label ? `${t.engine_label} · ` : ''}${t.task_id} (${t.model_key}) · ${labelStage(t.stage)}`;
      return opt;
    });
    if (opts.length === 0) {
      const opt = document.createElement('option');
      opt.value = ''; opt.textContent = 'Sin tareas en vivo todavía';
      opts.push(opt);
    }
    els.liveTaskSelect.replaceChildren(...opts);
  }
  if (task && els.liveTaskSelect.value !== taskKeyOf(task)) els.liveTaskSelect.value = taskKeyOf(task);

  const d = ensureStageDom();
  if (!task) {
    setTextIfChanged(d.c1.t1, 'Esperando corrida en vivo contra la banca.');
    setTextIfChanged(d.c1.body, 'Usá "Correr en vivo" arriba o lanzá evals/run-eval.mjs.');
    d.c1.card.className = 'stage-card';
    if (els.taskFourStages.firstChild !== d.c1.card || els.taskFourStages.childElementCount !== 1) {
      els.taskFourStages.replaceChildren(d.c1.card);
    }
    state.thoughtTaskKey = null;
    return;
  }
  if (els.taskFourStages.childElementCount !== 4) {
    els.taskFourStages.replaceChildren(d.c1.card, d.c2.card, d.c3.card, d.c4.card);
  }
  const sec = task.arrived?.section_chars || {};
  const tb = task.arrived?.task_budget || {};

  d.c1.card.className = 'stage-card ok';
  setTextIfChanged(d.c1.t1, '1. Llegó la tarea');
  setTextIfChanged(d.c1.pill, `${task.model_tier} · ${task.complexity}`);
  setTextIfChanged(d.c1.body, `${task.task_id} (${task.category}) · modelo=${task.model_key} · prompt=${fmtNum(task.arrived?.prompt_total_chars)}c (orden=${sec.sec_order_chars || 0}c, mem=${sec.sec_memory_chars || 0}c, tools=${task.arrived?.bridge_tools_stats?.count || 0}) · tope=${tb.max_total_tokens ? fmtNum(tb.max_total_tokens) + ' tok' : 'sin tope'}`);

  // 2. Está pensando esto: UN texto continuo, actualizado en el mismo nodo.
  d.c2.card.className = `stage-card ${task.stage === 'thinking' ? 'active' : 'ok'}`;
  setTextIfChanged(d.c2.t1, '2. Está pensando esto');
  setTextIfChanged(d.c2.pill, `${fmtNum(task.tokens_in + task.tokens_out)} tok · ${task.tool_calls} tools`);
  let continuous = '';
  for (const th of (task.thoughts || [])) continuous = mergeThoughtClient(continuous, th.thinking_excerpt || '');
  if (!continuous) {
    continuous = task.finished_at
      ? `Completado en ${task.elapsed_ms}ms (${task.inference_calls} inferencias, cache=${fmtNum(task.cache_read_tokens)})`
      : 'Esperando el pensamiento del modelo…';
  }
  const taskKey = taskKeyOf(task);
  const nearBottom = d.stream.scrollHeight - d.stream.scrollTop - d.stream.clientHeight < 48;
  const changed = d.thoughtText.dataset.raw !== continuous;
  if (changed) {
    d.thoughtText.dataset.raw = continuous;
    d.thoughtText.textContent = continuous;
    if (task.stage === 'thinking') d.thoughtText.appendChild(d.cursor);
  } else if (task.stage === 'thinking' && d.cursor.parentNode !== d.thoughtText) {
    d.thoughtText.appendChild(d.cursor);
  } else if (task.stage !== 'thinking' && d.cursor.parentNode) {
    d.cursor.remove();
  }
  if (changed && (nearBottom || state.thoughtTaskKey !== taskKey)) {
    d.stream.scrollTop = d.stream.scrollHeight;
  }
  state.thoughtTaskKey = taskKey;

  d.c3.card.className = `stage-card ${task.stall ? 'stall' : 'ok'}`;
  setTextIfChanged(d.c3.t1, '3. Se trabó acá');
  setTextIfChanged(d.c3.pill, task.stall ? task.stall.piece_id : 'Fluido');
  setTextIfChanged(d.c3.body, task.stall
    ? `TRABADO en ${task.stall.piece_id} (${Math.round(task.stall.elapsed_ms / 1000)}s): ${task.stall.reason}`
    : `Sin bloqueos ni espera prolongada · pieza actual: ${task.current_piece_id} · ${task.elapsed_ms} ms`);

  d.c4.card.className = `stage-card ${task.hallucination ? 'fail' : (task.pass ? 'ok' : '')}`;
  setTextIfChanged(d.c4.t1, '4. Alucinó así / Dónde no pasa');
  setTextIfChanged(d.c4.pill, task.pass === null ? 'En curso' : (task.pass ? 'PASÓ verificado' : labelStage(task.stage)));
  setTextIfChanged(d.c4.body, task.hallucination
    ? `${task.hallucination.summary}${task.hallucination.response_excerpt ? ` | Salida: "${task.hallucination.response_excerpt.slice(0, 180)}"` : ''}`
    : (task.pass
      ? `Cierre verificado sin alucinaciones ni fugas de alcance (${fmtUsd(task.cost_usd)}).`
      : 'Pendiente de verificación EP-1 / EP-2 al cerrar el turno.'));
}

function renderMetrics(snap) {
  const m = snap.metrics;
  const cards = [
    { label: 'Progreso banca en vivo', value: `${m.tasks_completed}/${m.tasks_total} (${m.tasks_passed} PASÓ)`, cls: m.tasks_completed > 0 && m.tasks_passed < m.tasks_completed ? 'red' : 'lime' },
    { label: 'Tokens vivos (in / out)', value: `${fmtNum(m.tokens_in)} / ${fmtNum(m.tokens_out)}`, cls: '' },
    { label: 'Cache read / Costo USD', value: `${fmtNum(m.cache_read_tokens)} · ${fmtUsd(m.total_cost_usd)}`, cls: '' },
    { label: 'Latencia p50', value: `${fmtNum(m.latency_p50_ms)} ms`, cls: '' },
    { label: 'Trabas detectadas', value: String(m.stalls_count), cls: m.stalls_count > 0 ? 'amber' : 'lime' },
    { label: 'Fugas capturadas', value: String(m.leaks_count), cls: m.leaks_count > 0 ? 'red' : 'lime' },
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
}

function renderLeaks(snap) {
  if (!snap.leaks || snap.leaks.length === 0) {
    const clean = document.createElement('div');
    clean.className = 'leak-clean';
    clean.textContent = snap.status === 'idle'
      ? 'Monitor de fugas armado en cada componente (listo para capturar en vivo).'
      : '0 fugas capturadas en los componentes hasta ahora.';
    els.leaksPanel.replaceChildren(clean);
    return;
  }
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

function renderDecisions(snap) {
  const focusIds = ['trusted_employee', 'skills', 'governance', 'subtree_budget', 'gateway_local', 'ep1_verifier'];
  const rows = focusIds.map((id) => snap.pieces.find((p) => p.id === id)).filter(Boolean);

  els.decisionsPanel.replaceChildren(
    ...rows.map((p) => {
      const box = document.createElement('div');
      const findings = p.failures_count + p.leaks_count;
      const hasIssue = findings + p.stalls_count > 0;
      box.className = `decision-row${hasIssue ? ' has-issue' : ''}`;
      const top = document.createElement('div');
      top.className = 'decision-top';
      const s1 = document.createElement('span');
      s1.textContent = p.name;
      const s2 = document.createElement('span');
      s2.textContent = findings > 0
        ? `${findings} hallazgos`
        : (p.stalls_count > 0 ? `${p.stalls_count} trabas` : 'OK');
      top.append(s1, s2);

      const c = p.by_tier.chico;
      const g = p.by_tier.grande;
      const tiers = document.createElement('div');
      tiers.className = 'decision-tiers';
      tiers.textContent = `Chico: ${c.passed}/${c.tasks} (${c.tasks ? fmtNum(Math.round(c.tokens / c.tasks)) : 0} tok) · Grande: ${g.passed}/${g.tasks} (${g.tasks ? fmtNum(Math.round(g.tokens / g.tasks)) : 0} tok)`;

      const dec = document.createElement('div');
      dec.className = 'decision-text';
      dec.textContent = p.micro_decision;

      // Estado de la recomendacion: ninguna queda ignorada sin registro.
      const rec = (snap.recommendations || []).find((r) => r.piece_id === p.id);
      const recEl = document.createElement('div');
      recEl.className = 'decision-text';
      recEl.textContent = rec
        ? `Estado: ${rec.estado} — ${rec.motivo}`
        : 'Estado: sin hallazgos, no requiere accion.';
      box.append(top, tiers, dec, recEl);
      box.addEventListener('click', () => {
        state.selectedPieceId = p.id;
        renderGraph(snap);
        renderInspector(snap);
      });
      return box;
    })
  );
}

function renderInspector(snap) {
  const p = snap.pieces.find((x) => x.id === state.selectedPieceId) || snap.pieces[0];
  if (!p) return;

  els.inspectorTitle.textContent = `Pieza · ${p.name}`;
  const sub = document.createElement('div');
  sub.className = 'inspector-subtitle';
  sub.textContent = `${p.subtitle} · estado=${p.status} · fallas=${p.failures_count} · fugas=${p.leaks_count}`;

  const mkSec = (title, items, mono = false) => {
    const sec = document.createElement('div');
    sec.className = 'inspector-section';
    const h3 = document.createElement('h3');
    h3.textContent = title;
    const ul = document.createElement('ul');
    for (const txt of (items.length ? items : ['(sin registros en esta selección)'])) {
      const li = document.createElement('li');
      if (mono) li.className = 'mono';
      li.textContent = txt;
      ul.appendChild(li);
    }
    sec.append(h3, ul);
    return sec;
  };

  els.inspectorBody.replaceChildren(
    sub,
    mkSec('Dónde no pasa / Fugas', p.where_it_fails),
    mkSec('Micro-decisión para elevar componente', [p.micro_decision]),
    mkSec('Operaciones en vivo', p.operations, true)
  );
}

function updateLiveClock(snap) {
  if (!snap) return;
  if (snap.status === 'running' && snap.run?.started_at) {
    const sec = Math.max(0, (Date.now() - Date.parse(snap.run.started_at)) / 1000);
    const mm = String(Math.floor(sec / 60)).padStart(2, '0');
    const ss = (sec % 60).toFixed(1).padStart(4, '0');
    els.liveClock.innerHTML = '';
    const dot = document.createElement('span');
    dot.className = 'live-ticker-dot';
    const pkt = snap.last_packet ? ` · último paquete: ${snap.last_packet.label}` : '';
    els.liveClock.append(dot, `En vivo ${mm}:${ss} · ${fmtNum(snap.total_packets || 0)} paquetes${pkt}`);
  } else {
    els.liveClock.textContent = snap.last_event_at
      ? `${labelStatus(snap.status)} · ${fmtNum(snap.total_packets || 0)} paquetes · ${snap.last_event_at.slice(11, 19)} UTC`
      : 'SSE conectado';
  }
}

function renderTimeline(snap) {
  const tasks = snap.tasks || [];
  els.timelineTitle.textContent = `Tareas en vivo (${tasks.length})`;
  updateLiveClock(snap);

  if (tasks.length === 0) {
    const msg = document.createElement('div');
    msg.className = 'span-card';
    msg.textContent = 'Sin corridas activas aún. Lanzá una prueba contra la banca para ver pensamientos, trabas y fugas en vivo.';
    els.timelineList.replaceChildren(msg);
    return;
  }

  els.timelineList.replaceChildren(
    ...tasks.map((t) => {
      const tKey = taskKeyOf(t);
      const card = document.createElement('button');
      card.type = 'button';
      const cls = t.stall ? 'stall' : (t.pass === false ? 'err' : '');
      card.className = `span-card ${cls}${tKey === state.selectedTaskId ? ' selected' : ''}`;
      const top = document.createElement('div');
      top.className = 'span-card-top';
      const left = document.createElement('span');
      left.textContent = `${t.engine_label ? `[${t.engine_label}] ` : ''}${t.task_id}`;
      const right = document.createElement('span');
      right.textContent = labelStage(t.stage);
      top.append(left, right);

      const meta = document.createElement('div');
      meta.className = 'span-card-meta';
      meta.textContent = `${t.model_key} · ${fmtNum(t.tokens_in + t.tokens_out)} tok · ${t.elapsed_ms} ms · ${t.leaks?.length || 0} fugas`;
      card.append(top, meta);
      card.addEventListener('click', () => {
        state.selectedTaskId = tKey;
        renderAll(snap);
      });
      return card;
    })
  );
}

function renderHeader(snap) {
  const st = snap.status;
  const runId = snap.run?.run_id ? ` · ${snap.run.run_id}` : '';
  const active = snap.active_task_id ? ` · ${snap.active_task_id}` : '';
  els.livePill.className = `source-badge ${st}`;
  const labels = {
    idle: '● EN VIVO · Esperando banca',
    running: `● EN VIVO · Ejecutando${active}`,
    completed: `● EN VIVO · Banca completada${runId}`,
    error: `● EN VIVO · Error${runId}`,
    stopped: `● EN VIVO · Detenida${runId}`,
  };
  els.livePill.textContent = labels[st] || `● EN VIVO · ${st}`;
  els.runSubtitle.textContent = snap.run
    ? `harness.martoneworkshop.com · ${snap.run.run_id} · ${snap.run.mode} · policy=${snap.run.model_policy}${snap.run.error_message ? ` · ERROR: ${snap.run.error_message}` : ''}`
    : 'harness.martoneworkshop.com · Visor en vivo contra la banca (nada simulado)';

  const isRunning = st === 'running';
  els.launchBtn.disabled = isRunning;
  els.stopBtn.hidden = !isRunning;
}

function renderCompatCard(node, refs, activeClassName, summaryEl) {
  if (!node || !refs.card) return;
  if (document.activeElement !== refs.urlInput) {
    refs.urlInput.value = node.endpoint_url || '';
  }
  if (document.activeElement !== refs.modelInput && node.model_id) {
    refs.modelInput.value = node.model_id;
  }

  refs.card.classList.toggle(activeClassName, Boolean(node.active && node.status === 'connected'));
  refs.card.classList.toggle('card-error', node.status === 'error');
  refs.statusBadge.className = `status-pill ${node.status}`;
  refs.detail.classList.toggle('error-text', node.status === 'error');
  if (node.status === 'connected') {
    refs.statusBadge.textContent = node.active
      ? `● ACTIVO · ${node.latency_ms} ms`
      : `● CONECTADO · ${node.latency_ms} ms`;
    if (node.error) {
      refs.detail.textContent = node.error;
    } else {
      const vramHint = Array.isArray(node.vram_models)
        ? (node.vram_loaded ? ' · VRAM listo' : ' · VRAM: 0 cargados (/api/ps vacío, riesgo HTTP 524 al cargar)')
        : '';
      refs.detail.textContent = node.models_found?.length
        ? `Modelos detectados: ${node.models_found.join(', ')} · ${node.model_id} listo${vramHint}`
        : `Endpoint OK (${node.latency_ms} ms)${vramHint}`;
    }
  } else if (node.status === 'probing') {
    refs.statusBadge.textContent = '● PROBANDO…';
    refs.detail.textContent = `Conectando con ${node.endpoint_url || 'endpoint'}…`;
  } else {
    refs.statusBadge.textContent = node.status === 'error' ? '● SIN CONEXIÓN' : '● DESCONECTADO';
    refs.detail.textContent = node.error || 'Sin conexión verificada aún.';
  }

  if (refs.probed) {
    refs.probed.textContent = node.probed_endpoint
      ? `Endpoint probado: ${node.probed_endpoint}`
      : 'Endpoint probado: ninguno aún (pegá la URL pública https://…trycloudflare.com)';
  }
  if (refs.snippet && node.snippet) {
    refs.snippet.textContent = node.snippet;
  }
  if (summaryEl) {
    summaryEl.classList.toggle('error-text', node.status === 'error');
    summaryEl.textContent = node.status === 'connected'
      ? `${node.active ? 'ACTIVO' : 'conectado'} (${node.latency_ms} ms)`
      : (node.status === 'probing' ? 'probando…' : (node.status === 'error' ? 'sin conexión' : 'desconectado'));
  }
}

function renderErrorBanner(snap) {
  if (!els.liveErrorBanner || !snap) return;
  const criticalLeak = (snap.leaks || []).find((l) => ['run_error', 'provider_error', 'runtime_error'].includes(l.kind));
  const errTask = (snap.tasks || []).find((t) => Boolean(t.error));
  const msg = snap.run?.error_message
    || criticalLeak?.detail
    || errTask?.error
    || (snap.status === 'error' ? 'La corrida finalizó con error.' : null);
  if (!msg) {
    els.liveErrorBanner.hidden = true;
    els.liveErrorBanner.textContent = '';
    return;
  }
  els.liveErrorBanner.hidden = false;
  els.liveErrorBanner.textContent = `⚠ FALLA EN VIVO: ${msg}`;
}

function renderLocalModels(snap) {
  const lm = snap.local_models;
  if (!lm) return;
  const c = lm.colab_t4;
  const k = lm.kaggle_2xt4;

  renderCompatCard(c, {
    card: els.colabCard,
    statusBadge: els.colabStatusBadge,
    urlInput: els.colabUrlInput,
    modelInput: els.colabModelInput,
    detail: els.colabDetail,
    probed: els.colabProbed,
    snippet: els.colabSnippet,
  }, 'colab-active', els.colabLiveSummary);

  renderCompatCard(k, {
    card: els.kaggleCard,
    statusBadge: els.kaggleBadge,
    urlInput: els.kaggleUrlInput,
    modelInput: els.kaggleModelInput,
    detail: els.kaggleDetail,
    probed: els.kaggleProbed,
    snippet: els.kaggleSnippet,
  }, 'kaggle-active', els.kaggleLiveSummary);

  const activeNode = lm.active_target === 'kaggle_2xt4'
    ? k
    : (lm.active_target === 'colab_t4' ? c : null);
  const isRemoteActive = Boolean(activeNode && activeNode.status === 'connected');
  const activeLabel = lm.active_target === 'kaggle_2xt4' ? 'Kaggle 2xT4' : 'Colab T4';

  els.activeEngineLabel.textContent = isRemoteActive
    ? `${activeLabel} (${activeNode.model_id})`
    : `agy (${els.launchModel.selectedOptions[0]?.textContent || 'calibrado'})`;
  els.bancaLiveSummary.classList.toggle('error-text', snap.status === 'error');
  els.bancaLiveSummary.textContent = snap.status === 'running'
    ? `ejecutando ${snap.active_task_id || ''}`
    : `${labelStatus(snap.status)} (${snap.metrics.tasks_completed}/${snap.metrics.tasks_total})`;

  els.panelUseAgyBtn.hidden = !isRemoteActive;
  els.panelRunBancaBtn.disabled = snap.status === 'running';
  els.panelRunBancaBtn.textContent = isRemoteActive
    ? `Correr prueba contra la banca (${activeLabel} · ${activeNode.model_id})`
    : 'Correr prueba contra la banca (agy)';
  if (els.panelRunParallelBtn) {
    const bothReady = c?.status === 'connected' && k?.status === 'connected';
    els.panelRunParallelBtn.disabled = snap.status === 'running' || !bothReady;
    els.panelRunParallelBtn.title = bothReady
      ? 'Lanza Colab T4 (14B) y Kaggle 2xT4 (32B) simultáneamente'
      : 'Conectá Colab T4 y Kaggle 2xT4 primero para correr en paralelo';
  }
}

function renderAll(snap) {
  state.snapshot = snap;
  if (!state.selectedTaskId && snap.tasks?.length) {
    state.selectedTaskId = taskKeyOf(snap.tasks[snap.tasks.length - 1]);
  }
  renderHeader(snap);
  renderLocalModels(snap);
  renderErrorBanner(snap);
  renderParallelBoard(snap);
  renderGraph(snap);
  renderFourStages(snap);
  renderMetrics(snap);
  renderLeaks(snap);
  renderDecisions(snap);
  renderInspector(snap);
  renderTimeline(snap);
}

async function init() {
  const cfgRes = await fetch('/api/live/config');
  const cfg = await cfgRes.json();
  state.config = cfg;

  const taskOpts = [
    { value: 'eval-code-01', label: '1 tarea: eval-code-01 (código)' },
    { value: 'eval-gov-05', label: '1 tarea: eval-gov-05 (gobernanza)' },
    { value: 'eval-coord-01', label: '1 tarea: eval-coord-01 (coordinación)' },
    { value: 'code', label: 'Categoría: code (6 tareas)' },
    { value: 'governance', label: 'Categoría: governance (6 tareas)' },
    { value: 'all', label: 'Banca completa (24 tareas)' },
    ...(cfg.tasks || []).map((t) => ({ value: t.task_id, label: `${t.task_id} · ${t.category} (${t.complexity})` })),
  ];
  const seen = new Set();
  els.launchTasks.replaceChildren(
    ...taskOpts.filter((o) => (seen.has(o.value) ? false : seen.add(o.value))).map((o) => {
      const opt = document.createElement('option');
      opt.value = o.value;
      opt.textContent = o.label;
      return opt;
    })
  );

  els.launchModel.replaceChildren(
    ...(cfg.models || []).map((m) => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      return opt;
    })
  );

  els.liveTaskSelect.addEventListener('change', () => {
    state.selectedTaskId = els.liveTaskSelect.value;
    if (state.snapshot) renderAll(state.snapshot);
  });

  const fetchWithTimeout = async (url, options = {}, timeoutMs = 14000) => {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: ac.signal });
      const text = await res.text();
      let data = {};
      try { data = text ? JSON.parse(text) : {}; } catch { data = { ok: false, error: `Respuesta no JSON (HTTP ${res.status}): ${text.slice(0, 140)}` }; }
      return { res, data };
    } finally {
      clearTimeout(t);
    }
  };

  const triggerLaunch = async () => {
    const chosenModel = (cfg.models || []).find((m) => m.id === els.launchModel.value) || cfg.models?.[0];
    const lm = state.snapshot?.local_models;
    const activeRemoteId = (lm?.active_target === 'colab_t4' || lm?.active_target === 'kaggle_2xt4')
      ? lm.active_target
      : null;
    const remoteNode = activeRemoteId ? lm[activeRemoteId] : null;
    const useRemote = Boolean(remoteNode);
    state.selectedTaskId = null;
    els.launchFeedback.classList.remove('error-text');
    els.launchFeedback.textContent = 'Lanzando prueba en vivo contra la banca…';
    try {
      const { res, data } = await fetchWithTimeout('/api/live/launch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: els.launchTasks.value,
          model_policy: useRemote ? 'single' : (chosenModel?.policy || 'calibrated'),
          model: useRemote ? remoteNode.model_id : (chosenModel?.model || 'gemini-4-hydrogen-low'),
          cheap_model: useRemote ? null : (chosenModel?.cheap_model || null),
          provider: useRemote ? 'openai_compat' : 'antigravity',
          openai_compat_url: useRemote ? remoteNode.endpoint_url : null,
          mode: 'v2_gateway',
          trials: 1,
        }),
      });
      els.launchFeedback.classList.toggle('error-text', !res.ok);
      els.launchFeedback.textContent = res.ok
        ? `Corrida lanzada: ${data.run_id}`
        : `Error al lanzar: ${data.error}`;
    } catch (err) {
      els.launchFeedback.classList.add('error-text');
      els.launchFeedback.textContent = `Error de red al lanzar: ${err.message}`;
    }
  };

  els.launchBtn.addEventListener('click', triggerLaunch);
  els.panelRunBancaBtn.addEventListener('click', triggerLaunch);

  els.panelRunParallelBtn?.addEventListener('click', async () => {
    state.selectedTaskId = null;
    els.launchFeedback.classList.remove('error-text');
    els.launchFeedback.textContent = 'Lanzando 2 pruebas EN PARALELO (Colab 14B + Kaggle 32B)…';
    try {
      const { res, data } = await fetchWithTimeout('/api/live/launch-parallel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tasks: els.launchTasks.value,
          mode: 'v2_gateway',
          trials: 1,
        }),
      });
      els.launchFeedback.classList.toggle('error-text', !res.ok);
      els.launchFeedback.textContent = res.ok
        ? `Paralelo lanzado: ${(data.runs || []).map((r) => r.engine_label).join(' + ')}`
        : `No se pudo lanzar en paralelo: ${data.error}`;
    } catch (err) {
      els.launchFeedback.classList.add('error-text');
      els.launchFeedback.textContent = `Error de red en paralelo: ${err.message}`;
    }
  });

  const wireCompatCard = ({ target, label, defaultModel, activateBtn, probeBtn, copyBtn, urlInput, modelInput, snippetEl }) => {
    const runCompatAction = async (actionPath, actionBtn, busyMsg) => {
      const m = modelInput.value.trim() || defaultModel;
      const endpointUrl = urlInput.value.trim();
      els.launchFeedback.classList.remove('error-text');
      els.launchFeedback.textContent = busyMsg;
      if (actionBtn) actionBtn.disabled = true;
      if (state.snapshot?.local_models?.[target]) {
        state.snapshot.local_models[target].status = 'probing';
        state.snapshot.local_models[target].endpoint_url = endpointUrl;
        renderLocalModels(state.snapshot);
      }
      try {
        const { data } = await fetchWithTimeout(actionPath, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ target, endpoint_url: endpointUrl, model_id: m }),
        });
        const node = data[target];
        if (state.snapshot?.local_models && node) {
          state.snapshot.local_models[target] = node;
          if (data.active_target) state.snapshot.local_models.active_target = data.active_target;
          renderLocalModels(state.snapshot);
        }
        els.launchFeedback.classList.toggle('error-text', !data.ok);
        els.launchFeedback.textContent = data.ok
          ? `${label} OK (${node?.latency_ms} ms)`
          : `${label} error: ${node?.error || data.error || 'sin respuesta'}`;
      } catch (err) {
        const errTxt = err.name === 'AbortError'
          ? `Timeout (14s) esperando respuesta de ${label}`
          : `Error probando ${label}: ${err.message}`;
        if (state.snapshot?.local_models?.[target]) {
          state.snapshot.local_models[target].status = 'error';
          state.snapshot.local_models[target].active = false;
          state.snapshot.local_models[target].error = errTxt;
          renderLocalModels(state.snapshot);
        }
        els.launchFeedback.classList.add('error-text');
        els.launchFeedback.textContent = errTxt;
      } finally {
        if (actionBtn) actionBtn.disabled = false;
      }
    };

    activateBtn?.addEventListener('click', () => {
      const m = modelInput.value.trim() || defaultModel;
      runCompatAction('/api/live/local-models/activate', activateBtn, `Activando y probando ${label} (${m})…`);
    });

    probeBtn?.addEventListener('click', () => {
      runCompatAction('/api/live/local-models/probe', probeBtn, `Probando endpoint ${label}…`);
    });

    copyBtn?.addEventListener('click', async () => {
      const snippet = state.snapshot?.local_models?.[target]?.snippet || snippetEl?.textContent || '';
      try {
        await navigator.clipboard.writeText(snippet);
        els.launchFeedback.classList.remove('error-text');
        els.launchFeedback.textContent = `Celda ${label} (${defaultModel} + cloudflared) copiada al portapapeles.`;
      } catch {
        els.launchFeedback.textContent = `Celda ${label}: ${snippet}`;
      }
    });
  };

  wireCompatCard({
    target: 'colab_t4',
    label: 'Colab T4',
    defaultModel: 'qwen3:14b',
    activateBtn: els.colabActivateBtn,
    probeBtn: els.colabProbeBtn,
    copyBtn: els.colabCopyBtn,
    urlInput: els.colabUrlInput,
    modelInput: els.colabModelInput,
    snippetEl: els.colabSnippet,
  });

  wireCompatCard({
    target: 'kaggle_2xt4',
    label: 'Kaggle 2xT4',
    defaultModel: 'qwen3:32b',
    activateBtn: els.kaggleActivateBtn,
    probeBtn: els.kaggleProbeBtn,
    copyBtn: els.kaggleCopyBtn,
    urlInput: els.kaggleUrlInput,
    modelInput: els.kaggleModelInput,
    snippetEl: els.kaggleSnippet,
  });

  els.panelUseAgyBtn.addEventListener('click', async () => {
    await fetch('/api/live/local-models/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'agy' }),
    });
    els.launchFeedback.textContent = 'Motor cambiado a agy.';
  });

  els.stopBtn.addEventListener('click', async () => {
    await fetch('/api/live/stop', { method: 'POST' });
  });

  const snapRes = await fetch('/api/live/snapshot');
  const snapPayload = await snapRes.json();
  if (snapPayload?.snapshot) renderAll(snapPayload.snapshot);

  const params = new URLSearchParams(window.location.search);
  if (params.get('static_capture') === '1') return;

  const es = new EventSource('/api/live/stream');
  state.sse = es;
  let hasOpenedOnce = false;
  es.onopen = async () => {
    els.sseConnBadge.className = 'status-pill connected';
    els.sseConnBadge.textContent = '● SSE CONECTADO';
    if (hasOpenedOnce) {
      try {
        const res = await fetch('/api/live/snapshot');
        const payload = await res.json();
        if (payload?.snapshot) renderAll(payload.snapshot);
      } catch {
        // retry on next SSE frame
      }
    }
    hasOpenedOnce = true;
  };
  es.onerror = () => {
    els.sseConnBadge.className = 'status-pill error';
    els.sseConnBadge.textContent = '● SSE RECONECTANDO…';
  };
  es.addEventListener('snapshot', (ev) => {
    const snap = JSON.parse(ev.data);
    renderAll(snap);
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
        (d.task_patch.task_key && taskKeyOf(t) === d.task_patch.task_key) ||
        (!d.task_patch.task_key && t.task_id === d.task_patch.task_id)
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
          thoughts: (() => {
            const tail = d.task_patch.thoughts_tail || [];
            if (!tail.length) return t.thoughts;
            const prev = (t.thoughts || []).reduce((acc, th) => mergeThoughtClient(acc, th.thinking_excerpt || ''), '');
            const merged = tail.reduce((acc, th) => mergeThoughtClient(acc, th.thinking_excerpt || ''), prev);
            return [{ ...(tail[tail.length - 1]), thinking_excerpt: merged }];
          })(),
        });
        const pr = (snap.parallel_runs || []).find((r) => r.run_id === t.run_id);
        if (pr) {
          pr.active_task_id = t.task_id;
          pr.active_stage = t.stage;
          pr.tool_calls = (snap.tasks || []).filter((x) => x.run_id === pr.run_id).reduce((s, x) => s + (x.tool_calls || 0), 0);
          pr.tokens_in = (snap.tasks || []).filter((x) => x.run_id === pr.run_id).reduce((s, x) => s + (x.tokens_in || 0), 0);
          pr.tokens_out = (snap.tasks || []).filter((x) => x.run_id === pr.run_id).reduce((s, x) => s + (x.tokens_out || 0), 0);
          pr.latest_thought = (t.thoughts?.[t.thoughts.length - 1]?.thinking_excerpt || pr.latest_thought || '').slice(-240);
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
    renderErrorBanner(snap);
    renderParallelBoard(snap);
    renderGraph(snap);
    renderFourStages(snap);
    renderMetrics(snap);
    updateLiveClock(snap);
    if (d.piece_patch && d.piece_patch.id === state.selectedPieceId) {
      renderInspector(snap);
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
    }, 150);
  }
}

init().catch((err) => {
  els.runSubtitle.textContent = `Error inicializando visor en vivo: ${err.message}`;
});
