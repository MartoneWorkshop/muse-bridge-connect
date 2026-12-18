/**
 * src/gateway/output-ring.mjs — Ring acotado de salida en memoria + spill en disco (Paso 081, T8).
 *
 * Patrón adaptado de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-jobs-local/src/ring.ts: OutputRing con offsets absolutos inmutables,
 *     corte UTF-8 seguro (`utf8Tail`), evicción con `gapBefore` y lectura no-consumidora `readFrom`.
 * Implementado bajo gobernanza INAGATE: 5.000 líneas de stdout -> 0 spam en PostgreSQL y tail bajo demanda.
 */

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LIVE_RETAIN_BYTES = 256 * 1024;
export const DEFAULT_SETTLED_RETAIN_BYTES = 16 * 1024;
export const DEFAULT_TAIL_CHUNK_BYTES = 64 * 1024;

export function utf8Tail(text, maxBytes) {
  const raw = Buffer.from(String(text || ''), 'utf8');
  if (raw.length <= maxBytes) return { text: raw.toString('utf8'), bytes: raw.length };
  let start = raw.length - maxBytes;
  while (start < raw.length && (raw[start] & 0xc0) === 0x80) start += 1;
  const tail = raw.subarray(start);
  return { text: tail.toString('utf8'), bytes: tail.length };
}

export class OutputRing {
  constructor({ retainBytes = DEFAULT_LIVE_RETAIN_BYTES, settledRetainBytes = DEFAULT_SETTLED_RETAIN_BYTES, spillPath = null } = {}) {
    this.retainBytes = retainBytes;
    this.settledRetainBytes = settledRetainBytes;
    this.spillPath = spillPath ? path.resolve(spillPath) : null;
    this.chunks = [];
    this.retainedBytes = 0;
    this.total = 0;
    this.earliest = 0;
    this.settled = false;
  }

  append(text, { channel = 'stdout' } = {}) {
    const str = String(text ?? '');
    if (!str.length) return false;
    const bytes = Buffer.byteLength(str, 'utf8');
    if (this.spillPath) {
      fs.mkdirSync(path.dirname(this.spillPath), { recursive: true, mode: 0o700 });
      fs.appendFileSync(this.spillPath, str, { encoding: 'utf8', mode: 0o600 });
    }
    this.chunks.push({ at: this.total, text: str, bytes, channel });
    this.total += bytes;
    this.retainedBytes += bytes;
    this.trim(this.settled ? this.settledRetainBytes : this.retainBytes);
    return true;
  }

  markSettled() {
    this.settled = true;
    this.trim(this.settledRetainBytes);
  }

  trim(cap) {
    while (this.retainedBytes > cap && this.chunks.length > 1) {
      const dropped = this.chunks.shift();
      if (!dropped) break;
      this.retainedBytes -= dropped.bytes;
    }
    const single = this.chunks.length === 1 ? this.chunks[0] : null;
    if (single && single.bytes > cap) {
      const tail = utf8Tail(single.text, cap);
      single.at += single.bytes - tail.bytes;
      single.text = tail.text;
      single.bytes = tail.bytes;
      single.gapBefore = true;
      this.retainedBytes = tail.bytes;
    }
    this.earliest = this.chunks[0]?.at ?? this.total;
  }

  /**
   * Lectura no-consumidora desde `fromOffset` (en bytes absolutos), acotada a `maxBytes`.
   * Si `fromOffset < earliest` y existe `spillPath` en disco, sirve el rango exacto desde disco (lossy=false).
   */
  readFrom(fromOffset = 0, { maxBytes = DEFAULT_TAIL_CHUNK_BYTES } = {}) {
    const start = Math.max(0, Number(fromOffset) || 0);
    if (start < this.earliest && this.spillPath && fs.existsSync(this.spillPath)) {
      const fd = fs.openSync(this.spillPath, 'r');
      try {
        const size = fs.fstatSync(fd).size;
        const toRead = Math.min(maxBytes, Math.max(0, size - start));
        const buf = Buffer.alloc(toRead);
        const bytesRead = toRead > 0 ? fs.readSync(fd, buf, 0, toRead, start) : 0;
        const slice = buf.subarray(0, bytesRead);
        return {
          chunks: bytesRead > 0 ? [{ at: start, text: slice.toString('utf8'), channel: 'stdout' }] : [],
          next: start + bytesRead,
          total: size,
          lossy: false,
          eof: start + bytesRead >= size,
        };
      } finally {
        fs.closeSync(fd);
      }
    }

    const out = [];
    let collected = 0;
    let nextOffset = start;
    for (const c of this.chunks) {
      if (c.at + c.bytes <= start) continue;
      if (collected > 0 && collected + c.bytes > maxBytes) break;
      out.push({
        at: c.at,
        text: c.text,
        channel: c.channel,
        ...(c.gapBefore ? { gapBefore: true } : {}),
      });
      collected += c.bytes;
      nextOffset = c.at + c.bytes;
    }
    return {
      chunks: out,
      next: Math.max(nextOffset, Math.min(start, this.total)),
      total: this.total,
      lossy: start < this.earliest,
      eof: nextOffset >= this.total,
    };
  }
}

export class RunOutputStore {
  constructor({ spillDir = null } = {}) {
    this.spillDir = spillDir ? path.resolve(spillDir) : null;
    this._rings = new Map();
  }

  getOrCreate(runId) {
    const id = String(runId);
    if (!this._rings.has(id)) {
      const spillPath = this.spillDir ? path.join(this.spillDir, `${id.replace(/[^a-zA-Z0-9._-]/g, '_')}.log`) : null;
      this._rings.set(id, new OutputRing({ spillPath }));
    }
    return this._rings.get(id);
  }

  append(runId, text, opts) {
    return this.getOrCreate(runId).append(text, opts);
  }

  settle(runId) {
    const ring = this._rings.get(String(runId));
    if (ring) ring.markSettled();
  }

  readTail(runId, { fromOffset = 0, maxBytes = DEFAULT_TAIL_CHUNK_BYTES } = {}) {
    const ring = this._rings.get(String(runId));
    if (!ring) {
      return { run_id: String(runId), chunks: [], next: 0, total: 0, lossy: false, eof: true };
    }
    return { run_id: String(runId), ...ring.readFrom(fromOffset, { maxBytes }) };
  }
}
