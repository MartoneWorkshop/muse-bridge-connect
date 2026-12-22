/**
 * src/visor/diff-utils.mjs — Utilidades puras de diff unificado, detección binaria,
 * acotamiento de payload y redacción R-02 para visibilidad de código en vivo.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { redactMotherPromptMarkers } from '../adapters/base.mjs';

export const MAX_LIVE_FILE_CONTENT_CHARS = 65536;
export const MAX_LIVE_FILE_DIFF_CHARS = 32768;

const BINARY_EXTENSIONS = Object.freeze(new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svgz',
  '.pdf', '.zip', '.gz', '.tar', '.tgz', '.7z', '.rar',
  '.wasm', '.bin', '.exe', '.dll', '.so', '.dylib', '.node',
  '.mp3', '.mp4', '.wav', '.ogg', '.webm', '.woff', '.woff2', '.ttf', '.otf',
  '.sqlite', '.db',
]));

const LCS_MAX_LINES = 1500;

export function isBinaryBuffer(buf, relPath = '') {
  if (relPath) {
    const ext = path.extname(String(relPath)).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) return true;
  }
  if (!buf || !Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 1024);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function splitLines(text) {
  if (text === null || text === undefined || text === '') return [];
  const norm = String(text).replace(/\r\n/g, '\n');
  const lines = norm.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function computeLineOps(aLines, bLines) {
  const n = aLines.length;
  const m = bLines.length;

  // Trim common prefix & suffix first to minimize LCS matrix even for large files.
  let prefix = 0;
  const minLen = Math.min(n, m);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < (minLen - prefix)
    && aLines[n - 1 - suffix] === bLines[m - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = aLines.slice(prefix, n - suffix);
  const bMid = bLines.slice(prefix, m - suffix);
  const ops = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ type: 'eq', oldLine: i + 1, newLine: i + 1, text: aLines[i] });
  }

  const aLen = aMid.length;
  const bLen = bMid.length;
  if (aLen === 0) {
    for (let j = 0; j < bLen; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  } else if (bLen === 0) {
    for (let i = 0; i < aLen; i++) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
  } else if (aLen <= LCS_MAX_LINES && bLen <= LCS_MAX_LINES && (aLen * bLen) <= 1_500_000) {
    const cols = bLen + 1;
    const dp = new Uint32Array((aLen + 1) * cols);
    for (let i = aLen - 1; i >= 0; i--) {
      const row = i * cols;
      const nextRow = (i + 1) * cols;
      for (let j = bLen - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < aLen && j < bLen) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: 'eq', oldLine: prefix + i + 1, newLine: prefix + j + 1, text: aMid[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
        i++;
      } else {
        ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
        j++;
      }
    }
    while (i < aLen) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
      i++;
    }
    while (j < bLen) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
      j++;
    }
  } else {
    // Fallback acotado cuando el bloque cambiado supera LCS_MAX_LINES
    for (let i = 0; i < aLen; i++) {
      ops.push({ type: 'del', oldLine: prefix + i + 1, newLine: null, text: aMid[i] });
    }
    for (let j = 0; j < bLen; j++) {
      ops.push({ type: 'add', oldLine: null, newLine: prefix + j + 1, text: bMid[j] });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const ai = n - suffix + s;
    const bi = m - suffix + s;
    ops.push({ type: 'eq', oldLine: ai + 1, newLine: bi + 1, text: aLines[ai] });
  }
  return ops;
}

export function buildUnifiedDiff(prevText, nextText, relPath = 'file', { contextLines = 3 } = {}) {
  const aLines = splitLines(prevText);
  const bLines = splitLines(nextText);
  const ops = computeLineOps(aLines, bLines);

  let linesAdded = 0;
  let linesRemoved = 0;
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].type === 'add') {
      linesAdded++;
      changeIndices.push(idx);
    } else if (ops[idx].type === 'del') {
      linesRemoved++;
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    return { diff: '', lines_added: 0, lines_removed: 0, truncated: false };
  }

  const ctx = Math.max(0, Number(contextLines ?? 3));
  const ranges = [];
  for (const idx of changeIndices) {
    const start = Math.max(0, idx - ctx);
    const end = Math.min(ops.length - 1, idx + ctx);
    if (ranges.length > 0 && start <= ranges[ranges.length - 1].end + 1) {
      ranges[ranges.length - 1].end = Math.max(ranges[ranges.length - 1].end, end);
    } else {
      ranges.push({ start, end });
    }
  }

  const cleanPath = String(relPath || 'file').replace(/\\/g, '/');
  const out = [
    `--- ${prevText === null ? '/dev/null' : `a/${cleanPath}`}`,
    `+++ ${nextText === null ? '/dev/null' : `b/${cleanPath}`}`,
  ];

  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1);
    const oldCount = slice.filter((o) => o.type !== 'add').length;
    const newCount = slice.filter((o) => o.type !== 'del').length;
    const firstOld = slice.find((o) => o.oldLine !== null)?.oldLine ?? (oldCount === 0 ? 0 : 1);
    const firstNew = slice.find((o) => o.newLine !== null)?.newLine ?? (newCount === 0 ? 0 : 1);
    out.push(`@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`);
    for (const op of slice) {
      const prefix = op.type === 'add' ? '+' : (op.type === 'del' ? '-' : ' ');
      out.push(`${prefix}${op.text}`);
    }
  }

  let diff = redactMotherPromptMarkers(out.join('\n'));
  let truncated = false;
  if (diff.length > MAX_LIVE_FILE_DIFF_CHARS) {
    diff = `${diff.slice(0, MAX_LIVE_FILE_DIFF_CHARS)}\n...[diff truncado a ${MAX_LIVE_FILE_DIFF_CHARS} chars]`;
    truncated = true;
  }

  return { diff, lines_added: linesAdded, lines_removed: linesRemoved, truncated };
}

export function buildFileChangeRecord({
  relPath,
  prevBuffer = null,
  nextBuffer = null,
  action = 'edited',
  source = 'local_tool',
} = {}) {
  const cleanPath = String(relPath || '').replace(/\\/g, '/');
  const effectiveAction = action || (nextBuffer === null ? 'deleted' : (prevBuffer === null ? 'created' : 'edited'));
  const bytes = Buffer.isBuffer(nextBuffer) ? nextBuffer.length : 0;
  const sha256 = effectiveAction === 'deleted' || !Buffer.isBuffer(nextBuffer)
    ? 'deleted'
    : crypto.createHash('sha256').update(nextBuffer).digest('hex');

  const binary = isBinaryBuffer(nextBuffer, cleanPath) || isBinaryBuffer(prevBuffer, cleanPath);
  if (binary) {
    return {
      rel_path: cleanPath,
      action: effectiveAction,
      binary: true,
      bytes,
      sha256,
      content: null,
      diff: null,
      lines_added: 0,
      lines_removed: 0,
      truncated: false,
      source,
      ts: new Date().toISOString(),
    };
  }

  const prevText = Buffer.isBuffer(prevBuffer) ? prevBuffer.toString('utf8') : null;
  const nextRawText = Buffer.isBuffer(nextBuffer) ? nextBuffer.toString('utf8') : null;
  const redactedNext = nextRawText === null ? null : redactMotherPromptMarkers(nextRawText);
  const redactedPrev = prevText === null ? null : redactMotherPromptMarkers(prevText);

  let content = redactedNext;
  let contentTruncated = false;
  if (content !== null && content.length > MAX_LIVE_FILE_CONTENT_CHARS) {
    content = `${content.slice(0, MAX_LIVE_FILE_CONTENT_CHARS)}\n...[contenido truncado a ${MAX_LIVE_FILE_CONTENT_CHARS} chars]`;
    contentTruncated = true;
  }

  const diffRes = buildUnifiedDiff(redactedPrev, redactedNext, cleanPath);
  return {
    rel_path: cleanPath,
    action: effectiveAction,
    binary: false,
    bytes,
    sha256,
    content,
    diff: diffRes.diff,
    lines_added: diffRes.lines_added,
    lines_removed: diffRes.lines_removed,
    truncated: contentTruncated || diffRes.truncated,
    source,
    ts: new Date().toISOString(),
  };
}
