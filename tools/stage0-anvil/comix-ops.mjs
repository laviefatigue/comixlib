#!/usr/bin/env node
/**
 * comix-ops.mjs — Deterministic CLI for ComixLibrary mechanical ops & SQLite event tracking.
 *
 * Commands:
 *   verify     [--series-dir <dir>] [--chapters ch115,ch116,...]
 *   rotate     --key <item_key> --deg <0|90|180|270> [--series-dir <dir>]
 *   split      --key <item_key> --y <px> [--series-dir <dir>]
 *   merge      --sliver <item_key> --target <item_key> [--position top|bottom] [--series-dir <dir>]
 *   scrub-wm   (--key <item_key> | --chapter <ch>) [--concurrency 4] [--series-dir <dir>]
 *   quarantine --key <item_key> [--undo] [--series-dir <dir>]
 *   reset      --key <item_key> [--series-dir <dir>]
 *   run-clean  --stage <text_remove|scene_clean> --cmd "<bin {in} {out}>" [--chapter <ch>] [--concurrency 4]
 *   events     [--chapter <ch>] [--limit 40] [--series-dir <dir>]
 */

import path from 'node:path';
import { buildSeriesCatalog, reconcilePipelineStates } from './lib/story-lineup-data.mjs';
import {
  openSeriesDb,
  listEvents,
  verifyChapterIntoDb,
  verifyOrderIntoDb,
  lockChapterOrder,
  assertOrderVerified,
  clearAutoSkippedWatermarks,
  applyRotate,
  applySplit,
  applyMerge,
  applyScrubWatermark,
  applyNonStory,
  applyReset,
  runCleanStageConcurrent,
  setCleanupMark,
  bulkSetCleanupMark,
  detectBridgeSplits,
  applyMultiSplit,
  applyResetSplit,
} from './lib/series-db.mjs';

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {
    seriesDir: 'library/The_Regressed_Merc_Has_A_Plan',
    chapters: null,
    chapter: null,
    key: null,
    sliver: null,
    target: null,
    position: 'top',
    deg: null,
    y: null,
    stage: null,
    cmdTemplate: null,
    concurrency: 4,
    limit: 40,
    undo: false,
    lock: false,
    force: false,
    json: false,
    mark: null,
    note: '',
    keys: [],
    segmentsJson: null,
    splitYs: null,
  };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--series-dir' && argv[i + 1]) flags.seriesDir = argv[++i];
    else if (a === '--chapters' && argv[i + 1]) flags.chapters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--mark' && argv[i + 1]) flags.mark = argv[++i];
    else if (a === '--note' && argv[i + 1]) flags.note = argv[++i];
    else if (a === '--keys' && argv[i + 1]) flags.keys = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--segments' && argv[i + 1]) flags.segmentsJson = argv[++i];
    else if (a === '--split-ys' && argv[i + 1]) flags.splitYs = argv[++i].split(',').map((s) => Number(s.trim())).filter(Boolean);
    else if (a === '--chapter' && argv[i + 1]) flags.chapter = argv[++i];
    else if (a === '--key' && argv[i + 1]) flags.key = argv[++i];
    else if (a === '--sliver' && argv[i + 1]) flags.sliver = argv[++i];
    else if (a === '--target' && argv[i + 1]) flags.target = argv[++i];
    else if (a === '--position' && argv[i + 1]) flags.position = argv[++i];
    else if (a === '--deg' && argv[i + 1]) flags.deg = Number(argv[++i]);
    else if (a === '--y' && argv[i + 1]) flags.y = Number(argv[++i]);
    else if (a === '--stage' && argv[i + 1]) flags.stage = argv[++i];
    else if (a === '--cmd' && argv[i + 1]) flags.cmdTemplate = argv[++i];
    else if (a === '--concurrency' && argv[i + 1]) flags.concurrency = Number(argv[++i]);
    else if (a === '--limit' && argv[i + 1]) flags.limit = Number(argv[++i]);
    else if (a === '--undo') flags.undo = true;
    else if (a === '--lock') flags.lock = true;
    else if (a === '--force') flags.force = true;
    else if (a === '--json') flags.json = true;
  }
  return { cmd, flags };
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log('Usage: node tools/stage0-anvil/comix-ops.mjs <verify|verify-order|clear-auto-skip-wm|rotate|split|merge|scrub-wm|quarantine|reset|run-clean|events> [options]');
  process.exit(0);
}

const absSeries = path.resolve(flags.seriesDir);
const { db } = openSeriesDb(absSeries);

try {
  const catalog = await buildSeriesCatalog(absSeries, flags.chapters, { db });

  if (cmd === 'verify') {
    const chList = flags.chapter
      ? [flags.chapter]
      : catalog.chapters.map((c) => c.chapter);
    const results = await Promise.all(chList.map((ch) => verifyChapterIntoDb(db, absSeries, ch, 'cli')));
    if (flags.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      console.log('CHAPTER | STATUS | SRC_PAGES | SLICES | HEIGHT_COV | AREA_COV | SLIVERS | WM | ISSUES');
      for (const r of results) {
        console.log(
          `${r.chapter.padEnd(7)} | ${r.completeness_status.padEnd(6)} | ${String(r.source_page_count).padStart(9)} | ${String(r.slice_count).padStart(6)} | ${(r.height_coverage_ratio * 100).toFixed(1).padStart(9)}% | ${(r.area_coverage_ratio * 100).toFixed(1).padStart(7)}% | ${String(r.sliver_count).padStart(7)} | ${String(r.watermark_count).padStart(2)} | ${r.issues.join(', ') || 'none'}`
        );
      }
    }
  } else if (cmd === 'verify-order') {
    const chList = flags.chapter
      ? [flags.chapter]
      : catalog.chapters.map((c) => c.chapter);
    const results = [];
    for (const ch of chList) {
      let r = await verifyOrderIntoDb(db, absSeries, ch, 'cli');
      if (flags.lock) {
        const locked = lockChapterOrder(db, ch, { force: flags.force, actor: 'cli' });
        r = { ...r, order_status: locked.order_status, order_verified_at: locked.order_verified_at };
      }
      results.push(r);
    }
    if (flags.json) {
      console.log(JSON.stringify(results, null, 2));
    } else {
      console.log('CHAPTER | ORDER_STATUS   | SRC_PAGES | RIBBON | ART_SEAMS | BLOCKERS | SEAM_ANOM | WARNINGS');
      for (const r of results) {
        console.log(
          `${r.chapter.padEnd(7)} | ${String(r.order_status).padEnd(14)} | ${String(r.source_page_count).padStart(9)} | ${String(r.ribbon_panel_count).padStart(6)} | ${String(r.art_seams_checked).padStart(9)} | ${String((r.hard_blockers || []).length).padStart(8)} | ${String((r.seam_anomalies || []).length).padStart(9)} | ${(r.warnings || []).join(', ') || 'none'}`
        );
      }
    }
  } else if (cmd === 'clear-auto-skip-wm') {
    const out = await clearAutoSkippedWatermarks(db, absSeries, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'rotate') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = await applyRotate(db, absSeries, item, flags.deg, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'split') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = await applySplit(db, absSeries, item, flags.y, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'merge') {
    const sliver = catalog._allByKey.get(flags.sliver);
    const target = catalog._allByKey.get(flags.target);
    if (!sliver || !target) throw new Error('Both --sliver and --target keys must exist');
    const out = await applyMerge(db, absSeries, sliver, target, flags.position, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'scrub-wm') {
    let targets = [];
    if (flags.key) {
      const it = catalog._allByKey.get(flags.key);
      if (!it) throw new Error(`Item not found: ${flags.key}`);
      targets = [it];
    } else if (flags.chapter) {
      assertOrderVerified(db, flags.chapter, { force: flags.force });
      const ribbonHits = (catalog.ribbon_panels || []).filter((p) => p.chapter === flags.chapter && p.visual_watermarks?.length && !p.is_non_story);
      targets = ribbonHits.length > 0
        ? ribbonHits
        : catalog.panels.filter((p) => p.chapter === flags.chapter && p.visual_watermarks?.length && !p.is_non_story);
    } else {
      throw new Error('Specify --key or --chapter');
    }
    const queue = [...targets];
    const results = [];
    const workers = Math.max(1, Math.min(8, flags.concurrency));
    await Promise.all(
      Array.from({ length: Math.min(workers, queue.length) }, async () => {
        while (queue.length) {
          const it = queue.shift();
          results.push(await applyScrubWatermark(db, absSeries, it, 'cli'));
        }
      })
    );
    console.log(JSON.stringify({ ok: true, scrubbed: results.length, items: results.map((r) => r.event) }, null, 2));
  } else if (cmd === 'quarantine') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = applyNonStory(db, item, !flags.undo, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'reset') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = await applyReset(db, absSeries, item, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'run-clean') {
    const chTargets = flags.chapter ? [flags.chapter] : catalog.chapters.map((c) => c.chapter);
    for (const ch of chTargets) assertOrderVerified(db, ch, { force: flags.force });
    const sourceList = (catalog.ribbon_panels || []).length > 0 ? catalog.ribbon_panels : catalog.panels;
    const targets = sourceList.filter((p) => (!flags.chapter || p.chapter === flags.chapter) && !p.is_non_story);
    const results = await runCleanStageConcurrent(db, absSeries, targets, {
      stage: flags.stage,
      cmdTemplate: flags.cmdTemplate,
      concurrency: flags.concurrency,
      actor: 'cli',
    });
    const okCount = results.filter((r) => r.ok).length;
    console.log(JSON.stringify({ ok: okCount === results.length, stage: flags.stage, total: results.length, succeeded: okCount, results }, null, 2));
  } else if (cmd === 'mark') {
    if (!flags.key || !flags.mark) throw new Error('Specify --key and --mark');
    const out = setCleanupMark(db, flags.key, flags.mark, !flags.undo, { note: flags.note, actor: 'cli' });
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'bulk-mark') {
    if (!flags.keys.length || !flags.mark) throw new Error('Specify --keys k1,k2 and --mark');
    const out = bulkSetCleanupMark(db, flags.keys, flags.mark, !flags.undo, { note: flags.note, actor: 'cli' });
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'detect-splits') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = await detectBridgeSplits(absSeries, item, db);
    console.log(JSON.stringify({ key: item.key, ...out }, null, 2));
  } else if (cmd === 'multi-split') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    let segs = flags.segmentsJson ? JSON.parse(flags.segmentsJson) : null;
    if (!segs && flags.splitYs?.length) {
      const h = item.height_px || item.orig_height_px;
      const ys = [...new Set(flags.splitYs.filter((y) => y > 16 && y < h - 16))].sort((a, b) => a - b);
      segs = [];
      let prev = 0;
      for (const y of ys) { segs.push({ y_start: prev, y_end: y, child_role: 'art', bridge_type: 'manual_cut' }); prev = y; }
      segs.push({ y_start: prev, y_end: h, child_role: 'art', bridge_type: 'manual_cut' });
    }
    if (!segs) {
      const det = await detectBridgeSplits(absSeries, item, db);
      if (!det.needs_split) throw new Error(`No bridge splits detected on ${flags.key}`);
      segs = det.segments;
    }
    const out = await applyMultiSplit(db, absSeries, item, segs, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'reset-split') {
    const item = catalog._allByKey.get(flags.key);
    if (!item) throw new Error(`Item not found: ${flags.key}`);
    const out = await applyResetSplit(db, absSeries, item, 'cli');
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'pipeline-status') {
    console.log(JSON.stringify({
      story_panels: catalog.story_panel_count,
      scene_covered: catalog.scene_covered_count,
      cleanup_mark_counts: catalog.cleanup_mark_counts,
      by_chapter: catalog.pipeline_by_chapter,
    }, null, 2));
  } else if (cmd === 'reconcile-pipeline') {
    const out = await reconcilePipelineStates(db, absSeries, { chapters: flags.chapters, actor: 'cli' });
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'events') {
    const evs = listEvents(db, { chapter: flags.chapter, limit: flags.limit });
    console.log(JSON.stringify(evs, null, 2));
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} finally {
  db.close();
}
