/**
 * src/adapters/registry.mjs — Registro modular de `ProviderAdapter` (Paso 068).
 * Implementado bajo gobernanza INAGATE.
 */

import { GatewayError, ERROR_CODES } from '../errors.mjs';

export class AdapterRegistry {
  constructor() {
    this._adapters = new Map();
  }

  register(adapter) {
    if (!adapter || !adapter.id) {
      throw new GatewayError(ERROR_CODES.ADAPTER_NOT_FOUND, 'Adaptador inválido: falta id.', { status: 400 });
    }
    const key = String(adapter.id).toLowerCase();
    if (this._adapters.has(key)) {
      throw new GatewayError(ERROR_CODES.ADAPTER_DUPLICATE, `Adaptador '${key}' ya registrado.`, { status: 409 });
    }
    this._adapters.set(key, adapter);
    return this;
  }

  get(id) {
    return this._adapters.get(String(id || '').toLowerCase()) || null;
  }

  list() {
    return Array.from(this._adapters.values());
  }

  async detectAll() {
    const entries = await Promise.all(
      this.list().map(async (adapter) => {
        try {
          return await adapter.detect();
        } catch (err) {
          return { provider: adapter.id, available: false, error: err.message };
        }
      })
    );
    return entries;
  }

  async healthAll() {
    const entries = await Promise.all(
      this.list().map(async (adapter) => {
        try {
          return await adapter.health();
        } catch (err) {
          return { ok: false, provider: adapter.id, error: err.message };
        }
      })
    );
    return entries;
  }
}
