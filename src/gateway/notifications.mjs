/**
 * src/gateway/notifications.mjs — Motor de notificaciones accionables sin modo «niñera» (Paso 082, T8).
 *
 * Patrón adaptado de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-client-ui-account-notifications: aislamiento del modelo y deduplicación por ID.
 *   - @deepseek-ai/dsh-native-command: invocación de comandos nativos por argv (sin shell).
 * Implementado bajo gobernanza INAGATE:
 *   - Niveles: `silent` | `action_only` (default) | `all`.
 *   - En `action_only`, solo alerta ante intervención humana requerida -> 0 falsas alertas en corridas normales.
 */

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';

export const NOTIFICATION_LEVELS = Object.freeze(['silent', 'action_only', 'all']);

export const ACTION_REQUIRED_EVENTS = Object.freeze(new Set([
  'approval.requested',
  'task.blocked_needs_human',
  'pool.all_accounts_exhausted',
  'task.completed_with_deliverable',
]));

export function buildDesktopNotifyArgs(platform, title, body) {
  const safeTitle = String(title || 'INAGATE').slice(0, 120);
  const safeBody = String(body || '').slice(0, 300);
  if (platform === 'linux') {
    return { bin: 'notify-send', args: ['-a', 'INAGATE', '-u', 'normal', safeTitle, safeBody] };
  }
  if (platform === 'darwin') {
    const escapedTitle = safeTitle.replace(/["\\]/g, ' ');
    const escapedBody = safeBody.replace(/["\\]/g, ' ');
    return { bin: 'osascript', args: ['-e', `display notification "${escapedBody}" with title "${escapedTitle}"`] };
  }
  if (platform === 'win32') {
    return {
      bin: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-Command', `Write-Output "${safeTitle.replace(/"/g, '')}: ${safeBody.replace(/"/g, '')}"`],
    };
  }
  return null;
}

export class NotificationManager {
  constructor({
    level = process.env.INAGATE_NOTIFY_LEVEL || 'action_only',
    bell = true,
    desktop = true,
    platform = process.platform,
    spawnFn = spawn,
    bellWriter = (ch) => { if (process.stdout.isTTY) process.stdout.write(ch); },
  } = {}) {
    this.level = NOTIFICATION_LEVELS.includes(level) ? level : 'action_only';
    this.bell = Boolean(bell);
    this.desktop = Boolean(desktop);
    this.platform = platform;
    this.spawnFn = spawnFn;
    this.bellWriter = bellWriter;
    this.events = new EventEmitter();
    this._seenIds = new Set();
    this._history = [];
  }

  setLevel(level) {
    if (NOTIFICATION_LEVELS.includes(level)) this.level = level;
  }

  shouldNotify(eventType) {
    if (this.level === 'silent') return false;
    if (this.level === 'all') return true;
    return ACTION_REQUIRED_EVENTS.has(String(eventType || ''));
  }

  notify({ id = null, eventType, title = 'INAGATE', message = '', shortcut = null } = {}) {
    if (!this.shouldNotify(eventType)) {
      return { delivered: false, reason: 'filtered_by_level' };
    }
    const dedupeKey = id ? `${eventType}:${id}` : null;
    if (dedupeKey && this._seenIds.has(dedupeKey)) {
      return { delivered: false, reason: 'duplicate' };
    }
    if (dedupeKey) {
      this._seenIds.add(dedupeKey);
      if (this._seenIds.size > 500) {
        const first = this._seenIds.values().next().value;
        this._seenIds.delete(first);
      }
    }

    const record = {
      id: id || `ntf_${Date.now()}`,
      eventType,
      title,
      message,
      shortcut,
      ts: new Date().toISOString(),
      bellSent: false,
      desktopSent: false,
    };

    if (this.bell && typeof this.bellWriter === 'function') {
      try {
        this.bellWriter('\x07');
        record.bellSent = true;
      } catch (err) {
        if (process.env.DEBUG_NOTIFICATIONS === '1') process.stderr.write(`bell warn: ${err.message}\n`);
      }
    }

    if (this.desktop) {
      const cmd = buildDesktopNotifyArgs(this.platform, title, shortcut ? `${message} (${shortcut})` : message);
      if (cmd) {
        try {
          const child = this.spawnFn(cmd.bin, cmd.args, { stdio: 'ignore', detached: true });
          child?.on?.('error', () => { /* binario de escritorio opcional en headless */ });
          child?.unref?.();
          record.desktopSent = true;
        } catch (err) {
          if (process.env.DEBUG_NOTIFICATIONS === '1') process.stderr.write(`desktop notify warn: ${err.message}\n`);
        }
      }
    }

    this._history.push(record);
    if (this._history.length > 100) this._history.shift();
    this.events.emit('notification', record);
    return { delivered: true, record };
  }

  getHistory() {
    return [...this._history];
  }
}
