/**
 * src/cli/plain.mjs — Modo headless `--plain` y `--json` NDJSON (Paso 076).
 *
 * Patrón adaptado de DeepSeek Harness (MIT License — Copyright (c) 2026 DeepSeek):
 *   - @deepseek-ai/dsh-headless: stdout reservado para eventos NDJSON acotados (8 KiB/campo,
 *     32 KiB/evento) o estado limpio; stderr para diagnósticos prefijados `inagate:`.
 * Implementado bajo gobernanza INAGATE.
 */

import { serializeBoundedEvent } from './doctor.mjs';

export function attachPlainReporter({
  gateway,
  jsonMode = false,
  stdout = process.stdout,
  stderr = process.stderr,
} = {}) {
  const writeEvent = (evt) => {
    if (jsonMode) {
      stdout.write(`${serializeBoundedEvent(evt)}\n`);
    } else {
      const ts = String(evt.ts || new Date().toISOString()).slice(11, 19);
      const summary = evt.message || evt.status || evt.reason || evt.type;
      stdout.write(`[${ts}] ${evt.type}: ${summary}\n`);
    }
  };

  const onEvent = (evt) => writeEvent(evt);
  const onLog = (entry) => {
    if (entry.level === 'error' || entry.level === 'warn') {
      stderr.write(`inagate: ${entry.level}: ${entry.message}\n`);
    }
    if (jsonMode) {
      writeEvent({ type: 'log', level: entry.level, message: entry.message, ts: entry.ts });
    } else if (entry.level === 'info') {
      stdout.write(`[${entry.ts.slice(11, 19)}] ${entry.message}\n`);
    }
  };

  gateway.events.on('event', onEvent);
  gateway.events.on('log', onLog);

  return () => {
    gateway.events.off('event', onEvent);
    gateway.events.off('log', onLog);
  };
}
