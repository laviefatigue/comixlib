#!/usr/bin/env node
/**
 * comix-ribbon.mjs — Standalone CLI for Subsystem 1: Seamless Full-Chapter Ribbon Slicer.
 *
 * Commands:
 *   slice           [--series-dir <dir>] [--chapter ch116 | --chapters ch115,ch116,...]
 *                   [--concurrency 4] [--min-gutter 18] [--min-panel 180]
 *                   [--gutter-std 6] [--gutter-grad 6] [--tall-callout 3600] [--json]
 *   status          [--series-dir <dir>] [--json]
 *   inspect         --chapter <ch> [--series-dir <dir>] [--json]
 *   callouts        [--chapter <ch>] [--status open|resolved|all] [--severity warn|info] [--json]
 *   resolve-callout --id <N> --resolution "<note>" [--status resolved|dismissed|open] [--actor agent|human]
 */

import path from 'node:path';
import { openSeriesDb } from './lib/series-db.mjs';
import { discoverChapters } from './lib/story-lineup-data.mjs';
import {
  ensureRibbonSchema,
  runRibbonBatchConcurrent,
  listRibbonRuns,
  listCallouts,
  resolveCallout,
  readRibbonManifest,
} from './lib/ribbon-db.mjs';

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {
    seriesDir: 'library/The_Regressed_Merc_Has_A_Plan',
    chapter: null,
    chapters: null,
    concurrency: 4,
    gutterStd: 6.0,
    gutterGrad: 6.0,
    minGutter: 18,
    minPanel: 180,
    tallCallout: 3600,
    softSeamCallout: 2200,
    status: 'open',
    severity: null,
    id: null,
    resolution: '',
    actor: 'cli',
    limit: 200,
    json: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--series-dir' && argv[i + 1]) flags.seriesDir = argv[++i];
    else if (a === '--chapter' && argv[i + 1]) flags.chapter = argv[++i];
    else if (a === '--chapters' && argv[i + 1]) flags.chapters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--concurrency' && argv[i + 1]) flags.concurrency = Number(argv[++i]);
    else if (a === '--gutter-std' && argv[i + 1]) flags.gutterStd = Number(argv[++i]);
    else if (a === '--gutter-grad' && argv[i + 1]) flags.gutterGrad = Number(argv[++i]);
    else if (a === '--min-gutter' && argv[i + 1]) flags.minGutter = Number(argv[++i]);
    else if (a === '--min-panel' && argv[i + 1]) flags.minPanel = Number(argv[++i]);
    else if (a === '--tall-callout' && argv[i + 1]) flags.tallCallout = Number(argv[++i]);
    else if (a === '--soft-seam-callout' && argv[i + 1]) flags.softSeamCallout = Number(argv[++i]);
    else if (a === '--status' && argv[i + 1]) flags.status = argv[++i];
    else if (a === '--severity' && argv[i + 1]) flags.severity = argv[++i];
    else if (a === '--id' && argv[i + 1]) flags.id = Number(argv[++i]);
    else if (a === '--resolution' && argv[i + 1]) flags.resolution = argv[++i];
    else if (a === '--actor' && argv[i + 1]) flags.actor = argv[++i];
    else if (a === '--limit' && argv[i + 1]) flags.limit = Number(argv[++i]);
    else if (a === '--json') flags.json = true;
  }
  return { cmd, flags };
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log(`comix-ribbon — Seamless Full-Chapter Vertical Ribbon Slicer

Usage:
  node tools/stage0-anvil/comix-ribbon.mjs <command> [options]

Commands:
  slice            Stitch 00_source_as_is/ into virtual continuous ribbon & cut real panel gutters
  status           Show SQLite ribbon run summary across chapters
  inspect          Compare legacy 12-page chunks vs seamless ribbon for a chapter
  callouts         List agency/human spot-check callouts (sideways spreads, soft seams, banners)
  resolve-callout  Mark a callout resolved/dismissed with provenance note
`);
  process.exit(0);
}

const absSeries = path.resolve(flags.seriesDir);
const { db } = openSeriesDb(absSeries);
ensureRibbonSchema(db);

try {
  if (cmd === 'slice') {
    const requested = flags.chapter ? [flags.chapter] : flags.chapters;
    const chList = await discoverChapters(absSeries, requested);
    if (!chList.length) throw new Error(`No chapters discovered under ${absSeries}`);

    const t0 = Date.now();
    const results = await runRibbonBatchConcurrent(db, absSeries, chList, {
      concurrency: flags.concurrency,
      gutterStd: flags.gutterStd,
      gutterGrad: flags.gutterGrad,
      minGutter: flags.minGutter,
      minPanel: flags.minPanel,
      tallCallout: flags.tallCallout,
      softSeamCallout: flags.softSeamCallout,
      actor: flags.actor,
    });
    const elapsedSec = ((Date.now() - t0) / 1000).toFixed(2);

    if (flags.json) {
      console.log(JSON.stringify({ ok: results.every((r) => r.ok), elapsed_sec: Number(elapsedSec), results }, null, 2));
    } else {
      console.log(`Seamless Ribbon Slicer completed ${results.length} chapter(s) in ${elapsedSec}s`);
      console.log('CHAPTER | WIDTH | SRC_PG | QUAR | PANELS | SEAM_BRIDGED | SLIVERS | TALL | ACCOUNTED | CALLOUTS');
      for (const r of results) {
        if (!r.ok) {
          console.log(`${r.chapter.padEnd(7)} | ERROR: ${r.error}`);
          continue;
        }
        const s = r.summary;
        console.log(
          `${r.chapter.padEnd(7)} | ${String(s.modal_width_px).padStart(5)} | ${String(s.story_page_count).padStart(6)} | ${String(s.quarantined_page_count).padStart(4)} | ${String(s.panel_count).padStart(6)} | ${String(s.seam_bridged_panel_count).padStart(12)} | ${String(s.sliver_count).padStart(7)} | ${String(s.tall_panel_count).padStart(4)} | ${(s.ribbon_accounted_ratio * 100).toFixed(1).padStart(8)}% | ${String(r.callout_count).padStart(8)}`
        );
      }
    }
  } else if (cmd === 'status') {
    const runs = listRibbonRuns(db);
    const openCallouts = listCallouts(db, { status: 'open' });
    if (flags.json) {
      console.log(JSON.stringify({ runs, open_callout_count: openCallouts.length }, null, 2));
    } else {
      if (!runs.length) {
        console.log('No ribbon runs recorded yet. Run: node tools/stage0-anvil/comix-ribbon.mjs slice');
      } else {
        console.log('CHAPTER | STATUS   | WIDTH | PANELS | SEAM_BRIDGED | SLIVERS | TALL | ACCOUNTED | RAN_AT');
        for (const r of runs) {
          console.log(
            `${r.chapter.padEnd(7)} | ${r.status.padEnd(8)} | ${String(r.modal_width_px).padStart(5)} | ${String(r.panel_count).padStart(6)} | ${String(r.seam_bridged_count).padStart(12)} | ${String(r.sliver_count).padStart(7)} | ${String(r.tall_count).padStart(4)} | ${(r.ribbon_accounted_ratio * 100).toFixed(1).padStart(8)}% | ${r.ran_at.slice(0, 19)}`
          );
        }
        console.log(`\nOpen agency callouts: ${openCallouts.length}`);
      }
    }
  } else if (cmd === 'inspect') {
    if (!flags.chapter) throw new Error('Specify --chapter <chNNN>');
    const m = await readRibbonManifest(absSeries, flags.chapter);
    if (!m) throw new Error(`No ribbon manifest found for ${flags.chapter}. Run slice first.`);
    if (flags.json) {
      console.log(JSON.stringify({ summary: m.summary, legacy_comparison: m.legacy_comparison, quarantined_pages: m.quarantined_pages, callouts: m.callouts }, null, 2));
    } else {
      console.log(`=== Ribbon Inspection: ${flags.chapter} ===`);
      console.log('Summary:', JSON.stringify(m.summary, null, 2));
      if (m.legacy_comparison) {
        console.log('\nLegacy 12-page chunks vs Seamless Ribbon:', JSON.stringify(m.legacy_comparison, null, 2));
      }
      console.log(`\nCallouts (${m.callouts.length}):`);
      for (const c of m.callouts) {
        console.log(`  [${c.severity.toUpperCase()}] ${c.callout_type} (${c.panel_id || c.source_file}): ${c.message}`);
      }
    }
  } else if (cmd === 'callouts') {
    const items = listCallouts(db, {
      chapter: flags.chapter,
      status: flags.status,
      severity: flags.severity,
      limit: flags.limit,
    });
    if (flags.json) {
      console.log(JSON.stringify(items, null, 2));
    } else {
      if (!items.length) {
        console.log(`No callouts matching status=${flags.status}.`);
      } else {
        console.log('ID  | CH    | SEV  | STATUS   | TYPE                       | PANEL        | MESSAGE');
        for (const c of items) {
          console.log(
            `${String(c.id).padStart(3)} | ${c.chapter.padEnd(5)} | ${c.severity.padEnd(4)} | ${c.status.padEnd(8)} | ${c.callout_type.padEnd(26)} | ${(c.panel_id || c.source_file || '-').padEnd(12)} | ${c.message}`
          );
        }
      }
    }
  } else if (cmd === 'resolve-callout') {
    if (!flags.id) throw new Error('Specify --id <callout_id>');
    const res = resolveCallout(db, flags.id, {
      status: flags.status === 'open' ? 'resolved' : flags.status,
      resolution: flags.resolution,
      actor: flags.actor,
    });
    console.log(JSON.stringify(res, null, 2));
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} finally {
  db.close();
}
