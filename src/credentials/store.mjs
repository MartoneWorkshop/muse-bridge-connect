/**
 * src/credentials/store.mjs — Almacén de credenciales fail-closed `0600` fuera del sandbox (Paso 074).
 *
 * Patrones adaptados de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-credentials-local: assertOwnerOnly (rechaza mode & 0o077 !== 0 ANTES de leer),
 *     withFileLock (lock inter-proceso), writeFileAtomic ({ mode: 0o600, dirMode: 0o700 }),
 *     DOCUMENT_VERSION estricto, describe() enmascarado y diagnósticos libres de secretos.
 *   - @deepseek-ai/dsh-credentials: resolución por operación sin caché global de secretos.
 * Implementado bajo gobernanza INAGATE con cifrado AES-256-GCM en reposo.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayError, ERROR_CODES } from '../errors.mjs';

export const DOCUMENT_VERSION = 1;
const LOCK_TIMEOUT_MS = 15_000;
const LOCK_STALE_MS = 60_000;
const KEY_LENGTH = 32;

export function defaultInagateDir() {
  return process.env.INAGATE_HOME || path.join(os.homedir(), '.inagate');
}

export function defaultCredentialsPath() {
  return process.env.INAGATE_CREDENTIALS_FILE || path.join(defaultInagateDir(), 'credentials.enc');
}

/**
 * Verifica ANTES de leer que un archivo no sea accesible por grupo u otros (mode & 0o077 !== 0).
 */
export function assertOwnerOnly(filename) {
  let st;
  try {
    st = fs.statSync(filename);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (process.platform !== 'win32') {
    const mode = st.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new GatewayError(
        ERROR_CODES.CREDENTIAL_PERMISSIONS_UNSAFE,
        `Permisos inseguros (${mode.toString(8).padStart(4, '0')}) en almacén de credenciales '${filename}'; requerido 0600.`,
        { status: 500, detail: { filename, mode: mode.toString(8).padStart(4, '0') } }
      );
    }
  }
  return st;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileLockSync(filename, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const lockPath = `${filename}.lock`;
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      try {
        const st = fs.statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch (statErr) {
        if (statErr && statErr.code === 'ENOENT') continue;
      }
      if (Date.now() >= deadline) {
        throw new GatewayError(
          ERROR_CODES.CREDENTIAL_LOCK_TIMEOUT,
          `Timeout adquiriendo lock de credenciales para '${filename}'.`,
          { status: 503 }
        );
      }
      sleepSync(50);
    }
  }
  try {
    return fn();
  } finally {
    try { fs.closeSync(fd); } catch (closeErr) {
      if (process.env.DEBUG_CREDENTIALS === '1') process.stderr.write(`lock close warn: ${closeErr.message}\n`);
    }
    try { fs.unlinkSync(lockPath); } catch (unlinkErr) {
      if (unlinkErr && unlinkErr.code !== 'ENOENT' && process.env.DEBUG_CREDENTIALS === '1') {
        process.stderr.write(`lock unlink warn: ${unlinkErr.message}\n`);
      }
    }
  }
}

export function writeFileAtomic(filename, content, { mode = 0o600, dirMode = 0o700 } = {}) {
  const dir = path.dirname(filename);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const tmp = `${filename}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { mode, encoding: 'utf8' });
    if (process.platform !== 'win32') {
      fs.chmodSync(tmp, mode);
    }
    fs.renameSync(tmp, filename);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch (cleanupErr) {
      if (cleanupErr && cleanupErr.code !== 'ENOENT' && process.env.DEBUG_CREDENTIALS === '1') {
        process.stderr.write(`atomic cleanup warn: ${cleanupErr.message}\n`);
      }
    }
    throw err;
  }
}

export function maskSecretValue(secret) {
  const str = String(secret || '');
  if (!str) return '';
  if (str.length <= 8) return `${str.slice(0, 1)}***${str.slice(-1)}`;
  return `${str.slice(0, 4)}…${str.slice(-4)}`;
}

function resolveMasterKey(keyFile) {
  if (process.env.INAGATE_MASTER_KEY) {
    return crypto.createHash('sha256').update(process.env.INAGATE_MASTER_KEY).digest();
  }
  const st = assertOwnerOnly(keyFile);
  if (st) {
    const raw = fs.readFileSync(keyFile, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === KEY_LENGTH) return buf;
    throw new GatewayError(
      ERROR_CODES.CREDENTIAL_STORE_CORRUPT,
      `Archivo de clave maestra '${keyFile}' corrupto (longitud inválida).`,
      { status: 500 }
    );
  }
  const fresh = crypto.randomBytes(KEY_LENGTH);
  writeFileAtomic(keyFile, `${fresh.toString('hex')}\n`, { mode: 0o600, dirMode: 0o700 });
  return fresh;
}

function encryptEnvelope(plaintextObj, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const aad = Buffer.from(`inagate-credentials-v${DOCUMENT_VERSION}`, 'utf8');
  cipher.setAAD(aad);
  const body = Buffer.from(JSON.stringify(plaintextObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(body), cipher.final()]);
  const tag = cipher.getAuthTag();
  return JSON.stringify({
    version: DOCUMENT_VERSION,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ciphertext.toString('base64'),
  }, null, 2) + '\n';
}

function decryptEnvelope(rawText, keyBuf, filename) {
  let envelope;
  try {
    envelope = JSON.parse(rawText);
  } catch (err) {
    // Diagnóstico libre de secretos: jamás cita el texto del archivo.
    throw new GatewayError(
      ERROR_CODES.CREDENTIAL_STORE_CORRUPT,
      `Almacén de credenciales '${filename}' no es JSON válido (contenido omitido por seguridad).`,
      { status: 500, cause: err }
    );
  }
  if (!envelope || typeof envelope !== 'object' || envelope.version !== DOCUMENT_VERSION || envelope.alg !== 'aes-256-gcm') {
    throw new GatewayError(
      ERROR_CODES.CREDENTIAL_STORE_CORRUPT,
      `Versión o formato no soportado en almacén de credenciales '${filename}' (esperado version=${DOCUMENT_VERSION}).`,
      { status: 500 }
    );
  }
  try {
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const data = Buffer.from(envelope.data, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
    decipher.setAAD(Buffer.from(`inagate-credentials-v${DOCUMENT_VERSION}`, 'utf8'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain);
    if (!parsed || typeof parsed !== 'object' || parsed.version !== DOCUMENT_VERSION || typeof parsed.records !== 'object') {
      throw new Error('invalid_payload_shape');
    }
    return parsed;
  } catch (err) {
    throw new GatewayError(
      ERROR_CODES.CREDENTIAL_STORE_CORRUPT,
      `No se pudo descifrar el almacén de credenciales '${filename}' (clave incorrecta o integridad dañada).`,
      { status: 500, cause: err }
    );
  }
}

export class CredentialStore {
  constructor({ filename = defaultCredentialsPath(), keyFile = null } = {}) {
    this.filename = path.resolve(filename);
    this.keyFile = path.resolve(keyFile || `${this.filename}.key`);
  }

  _readDocumentUnlocked() {
    const st = assertOwnerOnly(this.filename);
    if (!st) {
      return { version: DOCUMENT_VERSION, records: {} };
    }
    const keyBuf = resolveMasterKey(this.keyFile);
    const raw = fs.readFileSync(this.filename, 'utf8');
    return decryptEnvelope(raw, keyBuf, this.filename);
  }

  _writeDocumentUnlocked(doc) {
    const keyBuf = resolveMasterKey(this.keyFile);
    const serialized = encryptEnvelope({ version: DOCUMENT_VERSION, records: doc.records || {} }, keyBuf);
    writeFileAtomic(this.filename, serialized, { mode: 0o600, dirMode: 0o700 });
  }

  /**
   * Resolución por operación (cero caché entre llamadas para rotación en caliente).
   */
  resolve(key) {
    if (!key || typeof key !== 'string') return null;
    const doc = this._readDocumentUnlocked();
    return Object.prototype.hasOwnProperty.call(doc.records, key) ? doc.records[key] : null;
  }

  /**
   * Describe metadatos de una credencial SIN devolver jamás el secreto en claro.
   */
  describe(key) {
    const rec = this.resolve(key);
    if (!rec) return null;
    const secretSample = rec.apiKey || rec.access_token || rec.token || rec.secret || '';
    const fingerprint = secretSample
      ? crypto.createHash('sha256').update(String(secretSample)).digest('hex').slice(0, 12)
      : null;
    return {
      key,
      kind: rec.kind || 'unknown',
      provider: rec.provider || null,
      owner_id: rec.owner_id || null,
      label: rec.label || key,
      masked: maskSecretValue(secretSample),
      fingerprint,
      updated_at: rec.updated_at || null,
      expires_at: rec.expires_at || null,
      has_refresh_token: Boolean(rec.refresh_token),
    };
  }

  listDescriptions() {
    const doc = this._readDocumentUnlocked();
    return Object.keys(doc.records || {}).map((key) => this.describe(key)).filter(Boolean);
  }

  set(key, record) {
    if (!key || typeof key !== 'string' || key === '__proto__' || key === 'constructor' || key === 'prototype') {
      throw new GatewayError(ERROR_CODES.CREDENTIAL_NOT_FOUND, `Clave de credencial inválida: '${String(key)}'`, { status: 400 });
    }
    return withFileLockSync(this.filename, () => {
      const doc = this._readDocumentUnlocked();
      doc.records[key] = {
        ...record,
        updated_at: new Date().toISOString(),
      };
      this._writeDocumentUnlocked(doc);
      return this.describe(key);
    });
  }

  modifyRecord(key, updaterFn) {
    return withFileLockSync(this.filename, () => {
      const doc = this._readDocumentUnlocked();
      const prev = Object.prototype.hasOwnProperty.call(doc.records, key) ? doc.records[key] : null;
      const next = updaterFn(prev);
      if (next === null || next === undefined) {
        delete doc.records[key];
      } else {
        doc.records[key] = { ...next, updated_at: new Date().toISOString() };
      }
      this._writeDocumentUnlocked(doc);
      return next ? this.describe(key) : null;
    });
  }

  delete(key) {
    return withFileLockSync(this.filename, () => {
      const doc = this._readDocumentUnlocked();
      if (!Object.prototype.hasOwnProperty.call(doc.records, key)) return false;
      delete doc.records[key];
      this._writeDocumentUnlocked(doc);
      return true;
    });
  }

  verifyPermissions() {
    const fileExists = fs.existsSync(this.filename);
    const keyExists = fs.existsSync(this.keyFile);
    if (fileExists) assertOwnerOnly(this.filename);
    if (keyExists) assertOwnerOnly(this.keyFile);
    return { ok: true, filename: this.filename, fileExists, keyExists };
  }
}
