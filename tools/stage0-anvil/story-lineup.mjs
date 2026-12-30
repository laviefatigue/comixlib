#!/usr/bin/env node
/**
 * story-lineup.mjs
 *
 * Local Story Lineup server for rapid cross-chapter visual review,
 * ingestion target focusing, invariant anchor pinning, @state_k state shifts,
 * and cross-chapter animation beat sequencing.
 *
 * Usage:
 *   node tools/stage0-anvil/story-lineup.mjs
 *   node tools/stage0-anvil/story-lineup.mjs --series-dir library/The_Regressed_Merc_Has_A_Plan --chapters ch115,ch116,ch117,ch118 --port 4185
 */

import http from 'node:http';
import path from 'node:path';
import { buildSeriesCatalog, createLineupHandler } from './lib/story-lineup-data.mjs';

function parseArgs(argv) {
  const args = {
    seriesDir: 'library/The_Regressed_Merc_Has_A_Plan',
    libraryDir: null,
    chapters: null,
    host: '127.0.0.1',
    port: 4185,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if ((a === '--series-dir' || a === '--series') && argv[i + 1]) args.seriesDir = argv[++i];
    else if (a === '--library-dir' && argv[i + 1]) args.libraryDir = argv[++i];
    else if (a === '--chapters' && argv[i + 1]) args.chapters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--host' && argv[i + 1]) args.host = argv[++i];
    else if (a === '--port' && argv[i + 1]) args.port = Number(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node tools/stage0-anvil/story-lineup.mjs [--library-dir <dir>] [--series-dir <dir>] [--chapters ch115,ch116,...] [--host 127.0.0.1] [--port 4185]');
      process.exit(0);
    }
  }
  return args;
}

const opts = parseArgs(process.argv.slice(2));
const absSeries = path.resolve(opts.seriesDir);
const absLibrary = opts.libraryDir ? path.resolve(opts.libraryDir) : path.dirname(absSeries);
const catalog = await buildSeriesCatalog(absSeries, opts.chapters);
const handler = createLineupHandler({ seriesDir: absSeries, libraryDir: absLibrary, chapters: opts.chapters });
const server = http.createServer(handler);

server.listen(opts.port, opts.host, () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : opts.port;
  const url = `http://${opts.host}:${actualPort}`;
  console.log(`[story-lineup] URL: ${url}`);
  console.log(`[story-lineup] Series: ${catalog.series} (${absSeries})`);
  console.log(`[story-lineup] Chapters: ${catalog.chapters.map((c) => `${c.chapter}(${c.panel_count}p)`).join(', ')}`);
  console.log(`[story-lineup] SQLite DB: ${catalog.db_path}`);
  console.log(`[story-lineup] Lineup JSON: ${catalog.lineup_path}`);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    handler.close?.();
    server.close(() => process.exit(0));
  });
}
