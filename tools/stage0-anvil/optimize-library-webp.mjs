#!/usr/bin/env node
/**
 * ComixLibrary Lossless WebP (VP8L) Library Optimizer
 *
 * Converts legacy .png files in a series directory to bit-exact Lossless WebP (VP8L),
 * verifies RIFF/VP8L headers & dimensions before atomic swap, and updates all references in:
 *   1. SQLite comix_events.db (single transaction across all text/path columns)
 *   2. Chapter / wiki / DUP .json and .jsonl manifests
 *   3. Wiki / graph / scene .md image links
 *   4. Prunes now-redundant .anvil_cache/vp8l/ transcodes
 *
 * Usage:
 *   node tools/stage0-anvil/optimize-library-webp.mjs --series-dir library/The_Regressed_Merc_Has_A_Plan [--dry-run] [--workers 6]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseImageHeader } from './lib/webp-design-doc.mjs';

function parseArgs(argv) {
  const args = { seriesDir: '', dryRun: false, workers: Math.min(8, Math.max(2, os.cpus().length - 2)) };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--series-dir' && argv[i + 1]) args.seriesDir = argv[++i];
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--workers' && argv[i + 1]) args.workers = Math.max(1, Math.min(16, Number(argv[++i]) || 4));
  }
  if (!args.seriesDir) {
    console.error('Usage: node optimize-library-webp.mjs --series-dir <dir> [--dry-run] [--workers N]');
    process.exit(1);
  }
  return args;
}

async function walkFiles(dir, out = []) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const e of entries) {
    if (e.name === '.anvil_cache' || e.name === '.git' || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      await walkFiles(full, out);
    } else if (e.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function runPythonBatchConvert(jobs, workers) {
  const pyCode = [
    'import json, os, sys',
    'from concurrent.futures import ThreadPoolExecutor',
    'from PIL import Image',
    '',
    'jobs = json.loads(sys.stdin.read())',
    'workers = int(sys.argv[1])',
    '',
    'def convert_one(job):',
    '    src = job["src"]',
    '    dst = job["dst"]',
    '    tmp = dst + ".tmp.webp"',
    '    try:',
    '        src_size = os.path.getsize(src)',
    '        with Image.open(src) as im:',
    '            w, h = im.size',
    '            out = im if im.mode in ("RGB", "RGBA") else im.convert("RGBA" if "A" in im.getbands() else "RGB")',
    '            out.save(tmp, format="WEBP", lossless=True, quality=75, method=4)',
    '        dst_size = os.path.getsize(tmp)',
    '        return {"ok": True, "src": src, "dst": dst, "tmp": tmp, "w": w, "h": h, "src_size": src_size, "dst_size": dst_size}',
    '    except Exception as exc:',
    '        if os.path.exists(tmp):',
    '            try: os.remove(tmp)',
    '            except Exception: pass',
    '        return {"ok": False, "src": src, "dst": dst, "error": str(exc)}',
    '',
    'with ThreadPoolExecutor(max_workers=workers) as ex:',
    '    results = list(ex.map(convert_one, jobs))',
    'print(json.dumps(results))',
  ].join('\n');

  const pyExe = process.platform === 'win32' ? 'python' : 'python3';
  return await new Promise((resolve, reject) => {
    const child = spawn(pyExe, ['-c', pyCode, String(workers)], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(`Python batch convert failed (exit ${code}): ${err.trim()}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error(`Invalid JSON from Python batch convert: ${e.message}\n${err}`));
      }
    });
    child.stdin.end(JSON.stringify(jobs));
  });
}

function replaceConvertedPngRefs(text, convertedBaseSet) {
  if (!text || !text.includes('.png')) return { text, count: 0 };
  let count = 0;
  const updated = text.replace(/([A-Za-z0-9_\-\.\/\\]+)\.png\b/gi, (match) => {
    const base = path.basename(match).toLowerCase();
    if (convertedBaseSet.has(base)) {
      count++;
      return match.slice(0, -4) + '.webp';
    }
    return match;
  });
  return { text: updated, count };
}

async function main() {
  const args = parseArgs(process.argv);
  const absSeries = path.resolve(args.seriesDir);
  if (!fs.existsSync(absSeries)) {
    throw new Error(`Series dir not found: ${absSeries}`);
  }

  const allFiles = await walkFiles(absSeries);
  const pngFiles = allFiles.filter((f) => f.toLowerCase().endsWith('.png'));
  const textFiles = allFiles.filter((f) => /\.(json|jsonl|md)$/i.test(f));

  let totalPngBytes = 0;
  for (const f of pngFiles) {
    totalPngBytes += (await fsp.stat(f)).size;
  }

  if (args.dryRun) {
    console.log(JSON.stringify({
      dry_run: true,
      series_dir: absSeries,
      png_count: pngFiles.length,
      png_mb: Number((totalPngBytes / 1048576).toFixed(2)),
      text_files_to_scan: textFiles.length,
    }, null, 2));
    return;
  }

  const t0 = Date.now();
  const jobs = pngFiles.map((src) => ({
    src,
    dst: src.slice(0, -4) + '.webp',
  }));

  // Batch in chunks of 200 to keep memory and IPC tidy
  const converted = [];
  const failed = [];
  const BATCH = 200;
  for (let i = 0; i < jobs.length; i += BATCH) {
    const slice = jobs.slice(i, i + BATCH);
    const res = await runPythonBatchConvert(slice, args.workers);
    for (const r of res) {
      if (!r.ok) {
        failed.push(r);
        continue;
      }
      // Verify RIFF/VP8L lossless header & matching dimensions before atomic swap
      const fh = await fsp.open(r.tmp, 'r');
      const headBuf = Buffer.alloc(64);
      try {
        await fh.read(headBuf, 0, 64, 0);
      } finally {
        await fh.close();
      }
      const hdr = parseImageHeader(headBuf);
      if (!hdr || String(hdr.format).toLowerCase() !== 'webp' || !hdr.lossless || hdr.width !== r.w || hdr.height !== r.h) {
        await fsp.unlink(r.tmp).catch(() => {});
        failed.push({ ...r, ok: false, error: `Header verification failed: ${JSON.stringify(hdr)}` });
        continue;
      }
      await fsp.rename(r.tmp, r.dst);
      await fsp.unlink(r.src);
      converted.push(r);
    }
  }

  // Include all existing .webp files on disk (as their .png basenames) so reference sync is 100% idempotent
  const existingWebpFiles = (await walkFiles(absSeries)).filter((f) => f.toLowerCase().endsWith('.webp'));
  const convertedBaseSet = new Set([
    ...converted.map((c) => path.basename(c.src).toLowerCase()),
    ...existingWebpFiles.map((f) => (path.basename(f).slice(0, -5) + '.png').toLowerCase()),
  ]);

  // 1. Update SQLite comix_events.db in a single transaction
  const dbPath = path.join(absSeries, 'comix_events.db');
  let dbRowsUpdated = 0;
  if (fs.existsSync(dbPath) && convertedBaseSet.size > 0) {
    const db = new DatabaseSync(dbPath);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'panel_fts%'")
      .all()
      .map((r) => r.name);

    db.exec('BEGIN IMMEDIATE');
    try {
      for (const t of tables) {
        const cols = db.prepare(`PRAGMA table_info("${t}")`).all();
        const textCols = cols
          .filter((c) => !c.pk && /TEXT|CHAR|CLOB|JSON|^$/i.test(c.type || ''))
          .map((c) => c.name);
        if (!textCols.length) continue;

        for (const col of textCols) {
          const rows = db
            .prepare(`SELECT DISTINCT "${col}" AS val FROM "${t}" WHERE CAST("${col}" AS TEXT) LIKE '%.png%'`)
            .all();
          if (!rows.length) continue;
          const upd = db.prepare(`UPDATE "${t}" SET "${col}" = ? WHERE "${col}" = ?`);
          for (const row of rows) {
            if (typeof row.val !== 'string') continue;
            const { text: nextVal, count } = replaceConvertedPngRefs(row.val, convertedBaseSet);
            if (count > 0 && nextVal !== row.val) {
              const info = upd.run(nextVal, row.val);
              dbRowsUpdated += Number(info.changes || 0);
            }
          }
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      db.close();
      throw err;
    }
    db.close();
  }

  // 2. Update JSON / JSONL / MD files
  let textFilesUpdated = 0;
  let textRefsUpdated = 0;
  for (const tf of textFiles) {
    const raw = await fsp.readFile(tf, 'utf8');
    if (!raw.includes('.png') && !raw.includes('.PNG')) continue;
    const { text: next, count } = replaceConvertedPngRefs(raw, convertedBaseSet);
    if (count > 0 && next !== raw) {
      const tmp = tf + '.tmp';
      await fsp.writeFile(tmp, next, 'utf8');
      await fsp.rename(tmp, tf);
      textFilesUpdated++;
      textRefsUpdated += count;
    }
  }

  // 3. Prune obsolete .anvil_cache/vp8l/ transcodes (canonical files are now VP8L natively)
  const vp8lCacheDir = path.join(absSeries, '.anvil_cache', 'vp8l');
  let prunedCacheFiles = 0;
  let prunedCacheBytes = 0;
  if (fs.existsSync(vp8lCacheDir)) {
    const cacheEntries = await fsp.readdir(vp8lCacheDir);
    for (const name of cacheEntries) {
      const p = path.join(vp8lCacheDir, name);
      const st = await fsp.stat(p).catch(() => null);
      if (st && st.isFile()) {
        prunedCacheBytes += st.size;
        await fsp.unlink(p).catch(() => {});
        prunedCacheFiles++;
      }
    }
  }

  const totalBefore = converted.reduce((s, r) => s + r.src_size, 0);
  const totalAfter = converted.reduce((s, r) => s + r.dst_size, 0);
  const savedBytes = totalBefore - totalAfter;
  const elapsedSec = Number(((Date.now() - t0) / 1000).toFixed(2));

  console.log(JSON.stringify({
    ok: failed.length === 0,
    series_dir: absSeries,
    elapsed_sec: elapsedSec,
    converted_files: converted.length,
    failed_files: failed.length,
    failures: failed.slice(0, 10),
    before_mb: Number((totalBefore / 1048576).toFixed(2)),
    after_mb: Number((totalAfter / 1048576).toFixed(2)),
    saved_mb: Number((savedBytes / 1048576).toFixed(2)),
    reduction_pct: totalBefore > 0 ? Number(((savedBytes / totalBefore) * 100).toFixed(1)) : 0,
    db_cells_updated: dbRowsUpdated,
    text_files_updated: textFilesUpdated,
    text_refs_updated: textRefsUpdated,
    pruned_vp8l_cache_files: prunedCacheFiles,
    pruned_vp8l_cache_mb: Number((prunedCacheBytes / 1048576).toFixed(2)),
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
