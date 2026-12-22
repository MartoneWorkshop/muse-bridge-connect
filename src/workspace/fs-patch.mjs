/**
 * src/workspace/fs-patch.mjs — Parser `apply_patch` (4 pasadas de matching) y render de diff compacto R-COMPACTO (Slice 3).
 *
 * Patrones adaptados:
 *   - DeepSeek Harness `@deepseek-ai/dsh-fs-patch` (MIT — Copyright (c) 2026 DeepSeek)
 *   - OpenAI Codex `apply-patch` (Apache-2.0 — Copyright OpenAI): 4 pasadas de matching
 *     (exacto → trim trailing → trim ambos → puntuación Unicode→ASCII).
 * Implementado bajo gobernanza INAGATE.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';

export const DEFAULT_INLINE_DIFF_MAX_LINES = 18; // Requisito duro R-COMPACTO (§2.0, §2.4)
export const MAX_DIFF_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB (patrón DSH dsh-workspace-changes)

function mapUnicodePunctuation(s) {
  return String(s)
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u2018-\u201B]/g, "'")
    .replace(/[\u201C-\u201F]/g, '"')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ');
}

function linesEqualPass(a, b, pass) {
  if (pass === 0) return a === b;
  if (pass === 1) return a.trimEnd() === b.trimEnd();
  if (pass === 2) return a.trim() === b.trim();
  return mapUnicodePunctuation(a.trim()) === mapUnicodePunctuation(b.trim());
}

function findSequence(lines, pattern, startIndex, { eof = false } = {}) {
  if (pattern.length === 0) return startIndex;
  const maxStart = lines.length - pattern.length;
  if (maxStart < 0) return -1;

  for (let pass = 0; pass < 4; pass++) {
    if (eof) {
      const idx = maxStart;
      let match = true;
      for (let j = 0; j < pattern.length; j++) {
        if (!linesEqualPass(lines[idx + j], pattern[j], pass)) {
          match = false;
          break;
        }
      }
      if (match) return idx;
      continue;
    }

    for (let i = Math.max(0, startIndex); i <= maxStart; i++) {
      let match = true;
      for (let j = 0; j < pattern.length; j++) {
        if (!linesEqualPass(lines[i + j], pattern[j], pass)) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
  }
  return -1;
}

/**
 * Parsea un parche en formato Codex `*** Begin Patch ... *** End Patch` sin tocar disco.
 */
export function parsePatch(patchText) {
  const normalized = String(patchText || '').replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  let i = 0;
  while (i < rawLines.length && rawLines[i].trim() === '') i++;
  if (i < rawLines.length && /^<<['"]?EOF['"]?$/.test(rawLines[i].trim())) i++;
  if (i >= rawLines.length || rawLines[i].trim() !== '*** Begin Patch') {
    throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Falta cabecera '*** Begin Patch' en línea ${i + 1}.`, { status: 400, detail: { lineNumber: i + 1 } });
  }
  i++;

  const operations = [];
  let closed = false;

  while (i < rawLines.length) {
    const line = rawLines[i];
    const trimmed = line.trim();
    if (trimmed === '*** End Patch') {
      closed = true;
      i++;
      break;
    }
    if (trimmed === '') {
      i++;
      continue;
    }

    if (trimmed.startsWith('*** Add File:')) {
      const filePath = trimmed.slice('*** Add File:'.length).trim();
      if (!filePath) throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Ruta vacía en Add File línea ${i + 1}.`, { status: 400 });
      i++;
      const added = [];
      while (i < rawLines.length && !rawLines[i].trim().startsWith('*** ')) {
        const l = rawLines[i];
        if (!l.startsWith('+')) {
          throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Línea de Add File debe comenzar con '+' en línea ${i + 1}.`, { status: 400 });
        }
        added.push(l.slice(1));
        i++;
      }
      operations.push({ kind: 'add', path: filePath, content: added.length > 0 ? `${added.join('\n')}\n` : '' });
      continue;
    }

    if (trimmed.startsWith('*** Delete File:')) {
      const filePath = trimmed.slice('*** Delete File:'.length).trim();
      if (!filePath) throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Ruta vacía en Delete File línea ${i + 1}.`, { status: 400 });
      operations.push({ kind: 'delete', path: filePath });
      i++;
      continue;
    }

    if (trimmed.startsWith('*** Update File:')) {
      const filePath = trimmed.slice('*** Update File:'.length).trim();
      if (!filePath) throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Ruta vacía en Update File línea ${i + 1}.`, { status: 400 });
      i++;
      let moveTo = null;
      if (i < rawLines.length && rawLines[i].trim().startsWith('*** Move to:')) {
        moveTo = rawLines[i].trim().slice('*** Move to:'.length).trim() || null;
        i++;
      }
      const hunks = [];
      let current = null;
      const flushHunk = () => {
        if (current && (current.oldLines.length > 0 || current.newLines.length > 0)) {
          hunks.push(current);
        }
        current = null;
      };

      while (i < rawLines.length) {
        const l = rawLines[i];
        const lt = l.trim();
        if (lt.startsWith('*** End of File')) {
          if (current) current.eof = true;
          i++;
          continue;
        }
        if (lt.startsWith('*** ')) break;
        if (lt.startsWith('@@')) {
          flushHunk();
          current = { anchor: lt.slice(2).trim() || null, oldLines: [], newLines: [], eof: false, lineNumber: i + 1 };
          i++;
          continue;
        }
        if (!current) {
          current = { anchor: null, oldLines: [], newLines: [], eof: false, lineNumber: i + 1 };
        }
        if (l.startsWith(' ')) {
          current.oldLines.push(l.slice(1));
          current.newLines.push(l.slice(1));
        } else if (l.startsWith('-')) {
          current.oldLines.push(l.slice(1));
        } else if (l.startsWith('+')) {
          current.newLines.push(l.slice(1));
        } else if (l === '') {
          current.oldLines.push('');
          current.newLines.push('');
        } else {
          throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Prefijo de línea inválido en hunk línea ${i + 1}: '${l.slice(0, 20)}'`, { status: 400 });
        }
        i++;
      }
      flushHunk();
      if (hunks.length === 0) {
        throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Update File '${filePath}' sin hunks.`, { status: 400 });
      }
      operations.push({ kind: 'update', path: filePath, moveTo, hunks });
      continue;
    }

    throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Directiva desconocida en línea ${i + 1}: '${trimmed}'`, { status: 400 });
  }

  if (!closed) {
    throw new GatewayError(ERROR_CODES.PATCH_PARSE_ERROR, `Falta cierre '*** End Patch'.`, { status: 400 });
  }
  return operations;
}

/**
 * Aplica hunks en memoria sobre texto sin mutar el disco (retorna `{ ok: true, after }` o `{ ok: false, failure }`).
 */
export function applyHunks(originalText, hunks) {
  const isCrlf = /\r\n/.test(String(originalText || ''));
  const normalized = String(originalText || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();

  let cursor = 0;
  const replacements = [];

  for (const hunk of hunks) {
    let searchFrom = cursor;
    if (hunk.anchor) {
      const anchorIdx = findSequence(lines, [hunk.anchor], cursor, { eof: false });
      if (anchorIdx < 0) {
        return { ok: false, failure: { stage: 'context', lineNumber: hunk.lineNumber, pattern: hunk.anchor, cursor } };
      }
      searchFrom = anchorIdx + 1;
    }

    let oldLines = hunk.oldLines;
    let newLines = hunk.newLines;
    let idx = findSequence(lines, oldLines, searchFrom, { eof: hunk.eof });
    if (idx < 0 && oldLines.length > 0 && oldLines[oldLines.length - 1] === '') {
      oldLines = oldLines.slice(0, -1);
      if (newLines.length > 0 && newLines[newLines.length - 1] === '') {
        newLines = newLines.slice(0, -1);
      }
      idx = findSequence(lines, oldLines, searchFrom, { eof: hunk.eof });
    }

    if (idx < 0) {
      return { ok: false, failure: { stage: 'oldLines', lineNumber: hunk.lineNumber, pattern: hunk.oldLines, cursor: searchFrom } };
    }

    replacements.push({ start: idx, deleteCount: oldLines.length, insert: newLines });
    cursor = idx + oldLines.length;
  }

  const out = [...lines];
  replacements.sort((a, b) => b.start - a.start);
  for (const rep of replacements) {
    out.splice(rep.start, rep.deleteCount, ...rep.insert);
  }
  const lf = out.length === 0 ? '' : `${out.join('\n')}\n`;
  return { ok: true, after: isCrlf ? lf.replace(/\n/g, '\r\n') : lf };
}

/**
 * Calcula un diff unificado compacto apto para terminal R-COMPACTO (≤ 18 líneas inline por defecto).
 * Degrada limpiamente a `binary`, `oversized` o `coarse` si supera timeout.
 */
export function renderCompactUnifiedDiff(
  beforeText,
  afterText,
  {
    filePath = 'file',
    contextLines = 2,
    maxInlineLines = DEFAULT_INLINE_DIFF_MAX_LINES,
    maxFileBytes = MAX_DIFF_FILE_BYTES,
    timeoutMs = 100,
  } = {}
) {
  const bStr = String(beforeText ?? '');
  const aStr = String(afterText ?? '');

  if (Buffer.byteLength(bStr, 'utf8') > maxFileBytes || Buffer.byteLength(aStr, 'utf8') > maxFileBytes) {
    return {
      filePath,
      header: `✎ ${filePath} (oversized > ${Math.round(maxFileBytes / 1024)} KiB)`,
      added: 0,
      removed: 0,
      oversized: true,
      binary: false,
      coarse: false,
      truncated: false,
      lines: [{ kind: 'meta', text: 'Archivo supera límite de diff inline (oversized).' }],
      fullLines: [],
    };
  }

  if (bStr.includes('\0') || aStr.includes('\0')) {
    return {
      filePath,
      header: `✎ ${filePath} (binary)`,
      added: 0,
      removed: 0,
      oversized: false,
      binary: true,
      coarse: false,
      truncated: false,
      lines: [{ kind: 'meta', text: 'Archivo binario.' }],
      fullLines: [],
    };
  }

  const aLines = bStr === '' ? [] : bStr.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  const bLines = aStr === '' ? [] : aStr.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');

  const deadline = Date.now() + timeoutMs;
  const ops = [];
  let coarse = false;

  // LCS compacto para archivos de tamaño normal; degradación segura a coarse si matriz grande o timeout
  if (aLines.length * bLines.length > 400_000) {
    coarse = true;
  } else {
    const n = aLines.length;
    const m = bLines.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      if ((i & 31) === 0 && Date.now() > deadline) {
        coarse = true;
        break;
      }
      for (let j = m - 1; j >= 0; j--) {
        if (aLines[i] === bLines[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    if (!coarse) {
      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (aLines[i] === bLines[j]) {
          ops.push({ kind: 'ctx', oldLine: i + 1, newLine: j + 1, text: aLines[i] });
          i++;
          j++;
        } else if (dp[i + 1][j] >= dp[i][j + 1]) {
          ops.push({ kind: 'del', oldLine: i + 1, newLine: null, text: aLines[i] });
          i++;
        } else {
          ops.push({ kind: 'add', oldLine: null, newLine: j + 1, text: bLines[j] });
          j++;
        }
      }
      while (i < n) {
        ops.push({ kind: 'del', oldLine: i + 1, newLine: null, text: aLines[i] });
        i++;
      }
      while (j < m) {
        ops.push({ kind: 'add', oldLine: null, newLine: j + 1, text: bLines[j] });
        j++;
      }
    }
  }

  if (coarse) {
    for (let i = 0; i < aLines.length; i++) ops.push({ kind: 'del', oldLine: i + 1, newLine: null, text: aLines[i] });
    for (let j = 0; j < bLines.length; j++) ops.push({ kind: 'add', oldLine: null, newLine: j + 1, text: bLines[j] });
  }

  let added = 0;
  let removed = 0;
  const changeIndices = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind === 'add') { added++; changeIndices.push(idx); }
    else if (ops[idx].kind === 'del') { removed++; changeIndices.push(idx); }
  }

  const fullLines = [];
  if (changeIndices.length > 0) {
    // Agrupar rangos de contexto alrededor de cada cambio
    const ranges = [];
    for (const ci of changeIndices) {
      const start = Math.max(0, ci - contextLines);
      const end = Math.min(ops.length - 1, ci + contextLines);
      if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
        ranges[ranges.length - 1][1] = Math.max(ranges[ranges.length - 1][1], end);
      } else {
        ranges.push([start, end]);
      }
    }
    for (const [start, end] of ranges) {
      const firstOld = ops.slice(start, end + 1).find((o) => o.oldLine !== null)?.oldLine || 1;
      const firstNew = ops.slice(start, end + 1).find((o) => o.newLine !== null)?.newLine || 1;
      fullLines.push({ kind: 'hunk', text: `@@ -${firstOld} +${firstNew} @@${coarse ? ' (coarse)' : ''}` });
      for (let k = start; k <= end; k++) {
        const o = ops[k];
        const ln = o.kind === 'del' ? String(o.oldLine).padStart(4, ' ') : String(o.newLine).padStart(4, ' ');
        const prefix = o.kind === 'add' ? '+' : (o.kind === 'del' ? '-' : ' ');
        fullLines.push({ kind: o.kind, lineNo: ln, text: `${ln} ${prefix} ${o.text}` });
      }
    }
  }

  const truncated = fullLines.length > maxInlineLines;
  const lines = truncated ? fullLines.slice(0, maxInlineLines) : fullLines;

  return {
    filePath,
    header: `✎ ${filePath} (+${added} -${removed})${coarse ? ' [coarse]' : ''}`,
    added,
    removed,
    oversized: false,
    binary: false,
    coarse,
    truncated,
    hiddenLines: truncated ? fullLines.length - maxInlineLines : 0,
    totalDiffLines: fullLines.length,
    lines,
    fullLines,
  };
}
