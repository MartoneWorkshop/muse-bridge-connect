/**
 * src/cli/queue-steer.mjs — Cola de mensajes client-side editable con Steer vs Interrupt (Slice 2).
 *
 * Patrón adaptado de Omnigent (Apache-2.0, `docs/QUEUE_STEER_DESIGN.md`):
 *   - Cuando el Empleado de Confianza está ocupado, los mensajes entran a una cola local editable
 *     antes de enviarse (`enqueue`, `edit`, `remove`, `reorder`).
 *   - Auto-flush FIFO al pasar a idle (`popNextForIdle`).
 *   - `steerNow` inyecta inmediatamente sin cancelar el turno activo (`Steer ≠ Interrupt`).
 *   - `cancelTurnFailClosed` (Esc) cancela el turno activo y rechaza fail-closed aprobaciones colgadas.
 */

import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

export class ClientMessageQueue {
  constructor() {
    this.events = new EventEmitter();
    /** @type {Array<{ id: string, text: string, attachments: string[], createdAt: string, pinnedForEdit: boolean }>} */
    this._items = [];
    this.isBusy = false;
    this.activeAbortController = null;
  }

  get size() {
    return this._items.length;
  }

  snapshot() {
    return this._items.map((it) => ({ ...it, attachments: [...it.attachments] }));
  }

  enqueue(text, { attachments = [] } = {}) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    const item = {
      id: `q_${crypto.randomBytes(4).toString('hex')}`,
      text: clean,
      attachments: Array.isArray(attachments) ? [...attachments] : [],
      createdAt: new Date().toISOString(),
      pinnedForEdit: false,
    };
    this._items.push(item);
    this.events.emit('change', this.snapshot());
    return item;
  }

  /**
   * Extrae el último o el ítem indicado para volver al composer (edición sin auto-flush accidental).
   */
  pullForEdit(id = null) {
    if (this._items.length === 0) return null;
    const idx = id ? this._items.findIndex((it) => it.id === id) : this._items.length - 1;
    if (idx < 0) return null;
    const [removed] = this._items.splice(idx, 1);
    this.events.emit('change', this.snapshot());
    return removed;
  }

  edit(id, nextText) {
    const item = this._items.find((it) => it.id === id);
    if (!item) return null;
    item.text = String(nextText || '').trim();
    item.pinnedForEdit = false;
    this.events.emit('change', this.snapshot());
    return item;
  }

  remove(id) {
    const idx = this._items.findIndex((it) => it.id === id);
    if (idx < 0) return false;
    this._items.splice(idx, 1);
    this.events.emit('change', this.snapshot());
    return true;
  }

  reorder(fromIndex, toIndex) {
    if (fromIndex < 0 || fromIndex >= this._items.length || toIndex < 0 || toIndex >= this._items.length) {
      return false;
    }
    const [item] = this._items.splice(fromIndex, 1);
    this._items.splice(toIndex, 0, item);
    this.events.emit('change', this.snapshot());
    return true;
  }

  clear() {
    this._items.length = 0;
    this.events.emit('change', []);
  }

  /**
   * Auto-flush FIFO al quedar libre: saca la cabeza salvo que esté pineada en edición.
   */
  popNextForIdle() {
    if (this.isBusy || this._items.length === 0) return null;
    const headIdx = this._items.findIndex((it) => !it.pinnedForEdit);
    if (headIdx < 0) return null;
    const [item] = this._items.splice(headIdx, 1);
    this.events.emit('change', this.snapshot());
    return item;
  }

  /**
   * Steer inmediato: salta la cola SIN cancelar el turno activo (`Steer ≠ Interrupt`).
   */
  popForSteer(id = null) {
    if (this._items.length === 0) return null;
    const idx = id ? this._items.findIndex((it) => it.id === id) : 0;
    if (idx < 0) return null;
    const [item] = this._items.splice(idx, 1);
    this.events.emit('steer', item);
    this.events.emit('change', this.snapshot());
    return item;
  }

  beginTurn() {
    this.isBusy = true;
    this.activeAbortController = new AbortController();
    this.events.emit('busy', true);
    return this.activeAbortController.signal;
  }

  endTurn() {
    this.isBusy = false;
    this.activeAbortController = null;
    this.events.emit('busy', false);
  }

  /**
   * Interrupt real (Esc): aborta el turno activo y rechaza fail-closed cualquier aprobación pendiente del turno.
   */
  cancelTurnFailClosed({ gateway = null, turnTaskId = null, reason = 'cancelled by user (Esc)' } = {}) {
    const wasBusy = this.isBusy;
    if (this.activeAbortController && !this.activeAbortController.signal.aborted) {
      this.activeAbortController.abort(new Error(reason));
    }
    const cancelledApprovals = [];
    if (gateway && typeof gateway.getStateSnapshot === 'function') {
      const pending = gateway.getStateSnapshot().pending_approvals || [];
      for (const apr of pending) {
        if (!turnTaskId || apr.task_id === turnTaskId || apr.target_task_id === turnTaskId) {
          const decided = gateway.decideApproval(apr.id, 'deny', { actor: 'esc_fail_closed', reason });
          if (decided) cancelledApprovals.push(decided.id);
        }
      }
    }
    this.endTurn();
    this.events.emit('interrupted', { wasBusy, cancelledApprovals, reason });
    return { interrupted: wasBusy, cancelledApprovals, reason };
  }
}
