/**
 * src/visor/public/markdown-safe.js — Parser Markdown GFM a DOM puro sin innerHTML.
 *
 * Compatible con CSP estricta (`default-src 'self'; script-src 'self'`).
 * Todo texto entra vía `createTextNode` / `textContent`; solo se permiten enlaces `http://` o `https://`.
 */

const SAFE_URL_RE = /^https?:\/\/[^\s<>"]+$/i;

function isTableSeparator(line) {
  const t = line.trim();
  if (!t.includes('|')) return false;
  const cells = splitTableRow(t);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  return trimmed.split('|').map((c) => c.trim());
}

function parseTableAlignments(sepLine) {
  return splitTableRow(sepLine).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

export function parseInlineTokens(rawText) {
  const text = String(rawText || '');
  const tokens = [];
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let lastIdx = 0;
  let match;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIdx) {
      tokens.push({ type: 'text', text: text.slice(lastIdx, match.index) });
    }
    const seg = match[0];
    if (seg.startsWith('`') && seg.endsWith('`')) {
      tokens.push({ type: 'code', text: seg.slice(1, -1) });
    } else if (seg.startsWith('**') && seg.endsWith('**')) {
      tokens.push({ type: 'strong', text: seg.slice(2, -2) });
    } else if (seg.startsWith('[')) {
      const m = seg.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (m && SAFE_URL_RE.test(m[2].trim())) {
        tokens.push({ type: 'link', text: m[1], href: m[2].trim() });
      } else {
        // URL insegura (javascript:, data:, etc.) se neutraliza como texto plano
        tokens.push({ type: 'text', text: m ? m[1] : seg });
      }
    }
    lastIdx = match.index + seg.length;
  }

  if (lastIdx < text.length) {
    tokens.push({ type: 'text', text: text.slice(lastIdx) });
  }
  return tokens;
}

export function parseMarkdownAst(mdText) {
  const lines = String(mdText || '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Bloque de código cercado
    if (trimmed.startsWith('```')) {
      const lang = trimmed.slice(3).trim();
      const codeLines = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: 'code_block', lang, code: codeLines.join('\n') });
      continue;
    }

    // Encabezados # .. ####
    const hMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (hMatch) {
      blocks.push({ type: 'heading', level: hMatch[1].length, text: hMatch[2].trim() });
      i++;
      continue;
    }

    // Tabla GFM
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(trimmed);
      const align = parseTableAlignments(lines[i + 1]);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push({ type: 'table', headers, align, rows });
      continue;
    }

    // Lista desordenada
    if (/^[-*]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*]\s+/, ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: false, items });
      continue;
    }

    // Lista ordenada
    if (/^\d+\.\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push({ type: 'list', ordered: true, items });
      continue;
    }

    // Párrafo
    const paraLines = [];
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !lines[i].trim().startsWith('```')
      && !/^#{1,4}\s+/.test(lines[i].trim())
      && !/^[-*]\s+/.test(lines[i].trim())
      && !/^\d+\.\s+/.test(lines[i].trim())
    ) {
      if (lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) break;
      paraLines.push(lines[i].trim());
      i++;
    }
    if (paraLines.length > 0) {
      blocks.push({ type: 'paragraph', text: paraLines.join(' ') });
    }
  }

  return blocks;
}

function appendInlineNodes(parent, rawText, doc) {
  for (const tok of parseInlineTokens(rawText)) {
    if (tok.type === 'code') {
      const el = doc.createElement('code');
      el.textContent = tok.text;
      parent.appendChild(el);
    } else if (tok.type === 'strong') {
      const el = doc.createElement('strong');
      el.textContent = tok.text;
      parent.appendChild(el);
    } else if (tok.type === 'link') {
      const a = doc.createElement('a');
      a.href = tok.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = tok.text;
      parent.appendChild(a);
    } else {
      parent.appendChild(doc.createTextNode(tok.text));
    }
  }
}

export function renderMarkdownSafe(mdText, doc = document) {
  const frag = doc.createDocumentFragment();
  const blocks = parseMarkdownAst(mdText);

  for (const b of blocks) {
    if (b.type === 'heading') {
      const tag = `h${Math.min(4, Math.max(1, b.level + 1))}`;
      const h = doc.createElement(tag);
      h.className = `md-h md-h${b.level}`;
      appendInlineNodes(h, b.text, doc);
      frag.appendChild(h);
    } else if (b.type === 'paragraph') {
      const p = doc.createElement('p');
      p.className = 'md-p';
      appendInlineNodes(p, b.text, doc);
      frag.appendChild(p);
    } else if (b.type === 'list') {
      const list = doc.createElement(b.ordered ? 'ol' : 'ul');
      list.className = 'md-list';
      for (const item of b.items) {
        const li = doc.createElement('li');
        appendInlineNodes(li, item, doc);
        list.appendChild(li);
      }
      frag.appendChild(list);
    } else if (b.type === 'code_block') {
      const pre = doc.createElement('pre');
      pre.className = 'md-code';
      const code = doc.createElement('code');
      code.textContent = b.code;
      pre.appendChild(code);
      frag.appendChild(pre);
    } else if (b.type === 'table') {
      const wrap = doc.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = doc.createElement('table');
      table.className = 'md-table';
      const thead = doc.createElement('thead');
      const hr = doc.createElement('tr');
      b.headers.forEach((hd, idx) => {
        const th = doc.createElement('th');
        if (b.align[idx] === 'right') th.className = 'num';
        appendInlineNodes(th, hd, doc);
        hr.appendChild(th);
      });
      thead.appendChild(hr);
      const tbody = doc.createElement('tbody');
      for (const row of b.rows) {
        const tr = doc.createElement('tr');
        row.forEach((cell, idx) => {
          const td = doc.createElement('td');
          if (b.align[idx] === 'right') td.className = 'num';
          const lower = cell.trim().toLowerCase();
          if (lower === '100.0%' || lower === 'pass') td.classList.add('cell-pass');
          else if (lower === '0.0%' || lower === 'fail' || lower === 'sí') {
            if (b.headers[idx] && /pass|excedió/i.test(b.headers[idx])) td.classList.add('cell-fail');
          }
          appendInlineNodes(td, cell, doc);
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      }
      table.append(thead, tbody);
      wrap.appendChild(table);
      frag.appendChild(wrap);
    }
  }
  return frag;
}
