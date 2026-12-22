#!/usr/bin/env node
/**
 * src/visor/cli.mjs — Arranque del servidor local del Visor de Flujo del Harness (Fase 1).
 */

import { startVisorServer } from './server.mjs';

function parseVisorArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) opts.port = Number(argv[++i]);
    else if (argv[i] === '--host' && argv[i + 1]) opts.host = String(argv[++i]);
  }
  return opts;
}

const args = parseVisorArgs(process.argv.slice(2));
const srv = await startVisorServer(args);
process.stdout.write(`INAGATE Visor EN VIVO del Harness (Fase 1 · harness.martoneworkshop.com) en ${srv.origin}\n`);

const shutdown = () => {
  srv.stop().finally(() => process.exit(0));
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
