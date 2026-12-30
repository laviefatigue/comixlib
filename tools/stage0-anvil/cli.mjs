#!/usr/bin/env node
// Stage 0 Anvil Runtime — single zero-dependency entrypoint.
//
//   node cli.mjs queue init         --series-dir <dir> --out-dir <outDir> --chapters ch115,ch116
//   node cli.mjs queue drop         --out-dir <outDir> [--series-dir <dir>] [--list <file.txt|file.json>] [<url-or-path> ...]
//   node cli.mjs queue run          --out-dir <outDir> [--series-dir <dir>] [--max-retries 3] [--retry-delay-ms 500] [--concurrency 2] [--download-cmd <tpl>] [--timeout-ms 30000] [--min-dim 150] [--max-height 3600] [--chunk-size 24] [--dry-run] [--json]
//   node cli.mjs queue retry-failed --out-dir <outDir> [--chapters ch115,ch116] [--json]
//   node cli.mjs queue status       --out-dir <outDir> [--json]
//   node cli.mjs queue mark         --out-dir <outDir> --chapter <ch> --state INDEXED_PARTIAL|INDEXED_COMPLETE [--reason ...]
//   node cli.mjs slice-gate         --series-dir <dir> --out-dir <outDir> --chapter <ch> [--min-dim 150] [--max-height 4200] [--chunk-size 24]
//   node cli.mjs merge-validate     --out-dir <outDir> --chapter <ch> --entities <canonical_entities.json> [--continuity <continuity_rules.json>]
//   node cli.mjs wiki-build         --out-dir <outDir> --entities <canonical_entities.json> --chapters ch115,ch116 [--allow-partial]
//
// Exit codes: 0 ok · 1 domain failure (validation failed / wiki refused / batch item failed) · 2 usage or operational error.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { parseDropInputs, runQueue } from './lib/ingest.mjs';
import { runSliceGate } from './lib/slice-gate.mjs';
import { runMergeValidate } from './lib/validate-ledger.mjs';
import { runWikiBuild } from './lib/wiki-build.mjs';
import {
  runChapterReview,
  runPanelObserved,
  runPanelSliced,
  runPanelWikilinked,
} from './lib/adapter-events.mjs';
import { runEntityDupHarvest } from './lib/dup-harvest.mjs';
import {
  LOCKED_STATES,
  QueueError,
  S,
  dropChapters,
  getChapter,
  initQueue,
  loadQueue,
  queuePath,
  retryFailedChapters,
  setChapterState,
  withQueueLock,
} from './lib/queue.mjs';

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
    this.exitCode = 2;
  }
}

const BOOLEAN_FLAGS = new Set(['json', 'dry-run', 'allow-partial', 'help', 'slice', 'no-rembg', 'allow-non-agnostic', 'force', 'skip-watermark-scan']);

function pushFlag(flags, key, value) {
  if (key === 'list') {
    if (!flags.list) flags.list = [];
    if (Array.isArray(flags.list)) flags.list.push(value);
    else flags.list = [flags.list, value];
    return;
  }
  flags[key] = value;
}

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (endOfFlags) {
      positional.push(a);
      continue;
    }
    if (a === '--') {
      endOfFlags = true;
      continue;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        pushFlag(flags, a.slice(2, eq), a.slice(eq + 1));
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else {
          const next = argv[i + 1];
          if (next !== undefined && !next.startsWith('--')) {
            pushFlag(flags, key, next);
            i += 1;
          } else {
            flags[key] = true;
          }
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function needFlag(flags, name) {
  const v = flags[name];
  if (typeof v !== 'string' || !v.trim()) throw new UsageError(`missing required flag --${name}`);
  return v;
}

function numFlag(flags, name, dflt) {
  const v = flags[name];
  if (v === undefined || v === true) return dflt; // bare flag falls back to the default
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new UsageError(`--${name} must be a positive integer, got "${v}"`);
  return n;
}

function nonNegIntFlag(flags, name, dflt) {
  const v = flags[name];
  if (v === undefined || v === true) return dflt;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new UsageError(`--${name} must be a non-negative integer, got "${v}"`);
  return n;
}

function chaptersFlag(flags, name = 'chapters') {
  const list = String(flags[name] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new UsageError(`--${name} must list at least one chapter, e.g. --${name} ch115,ch116`);
  return list;
}

function printUsage() {
  console.log(`stage0-anvil — Stage 0 Anvil Runtime

Commands:
  queue init         --series-dir <dir> --out-dir <outDir> --chapters ch115,ch116
  queue drop         --out-dir <outDir> [--series-dir <dir>] [--list <file.txt|file.json>] [<url-or-path> ...]
  queue run          --out-dir <outDir> [--series-dir <dir>] [--max-retries 3] [--retry-delay-ms 500]
                     [--concurrency 2] [--download-cmd <template>] [--timeout-ms 30000]
                     [--min-dim 150] [--max-height 3600] [--chunk-size 24] [--dry-run] [--json]
  queue retry-failed --out-dir <outDir> [--chapters ch115,ch116] [--json]
  queue status       --out-dir <outDir> [--json]
  queue mark         --out-dir <outDir> --chapter <ch> --state INDEXED_PARTIAL|INDEXED_COMPLETE [--reason <text>]
  slice-gate         --series-dir <dir> --out-dir <outDir> --chapter <ch>
                     [--min-dim 150] [--max-height 4200] [--chunk-size 24]
  merge-validate     --out-dir <outDir> --chapter <ch> --entities <canonical_entities.json>
                     [--continuity <continuity_rules.json>]
  wiki-build         --out-dir <outDir> --entities <canonical_entities.json>
                     --chapters ch115,ch116 [--allow-partial]

Comix Source Adapter (Event-Driven Pass 0-4):
  panel.sliced       --chapter-dir <dir> [--series <name>] [--chapter <ch>] [--hards-dir <dir>] [--source-dir <dir>]
                     [--slice] [--max-height 4200] [--min-edge 150] [--skip-watermark-scan] [--python <exe>] [--json]
  panel.observed     --chapter-dir <dir> (--observations <file|dir> | --bootstrap-from-ledger <ledger.json>)
                     [--series <name>] [--chapter <ch>] [--registry <entity_resolution_registry.json>]
                     [--allow-non-agnostic] [--json]
  panel.wikilinked   --chapter-dir <dir> [--series <name>] [--chapter <ch>] [--registry <entity_resolution_registry.json>]
                     [--ledger <ledger.json>] [--window 5] [--json]
  chapter.review     --chapter-dir <dir> [--series <name>] [--chapter <ch>] [--json]
  entity.dup_harvest --chapter-dir <dir> --entity <Entity_Id> [--unit-id <slug>] [--kind prop|sprite|image|plate]
                     [--title <title>] [--series <name>] [--chapter <ch>] [--out-world <dir>] [--extra-crops <dir>]
                     [--max-drift 18] [--min-fg-frac 0.08] [--max-aspect 3.4] [--min-confidence 0.80]
                     [--verify-dup <path/to/dup.mjs>] [--no-rembg] [--force] [--python <exe>] [--json]

Exit codes: 0 ok · 1 domain failure · 2 usage/operational error.`);
}

async function cmdQueue(sub, flags, extraPositional) {
  if (sub === 'init') {
    const seriesDir = needFlag(flags, 'series-dir');
    const outDir = needFlag(flags, 'out-dir');
    const chapters = chaptersFlag(flags);
    const q = await initQueue({ seriesDir, outDir, chapters });
    console.log(`queue initialized: ${queuePath(outDir)}`);
    for (const [ch, st] of Object.entries(q.chapters)) console.log(`  ${ch.padEnd(10)} ${st.state}`);
    return 0;
  }
  if (sub === 'drop') {
    const outDir = needFlag(flags, 'out-dir');
    const seriesDir = typeof flags['series-dir'] === 'string' ? flags['series-dir'] : null;
    const listPaths = Array.isArray(flags.list)
      ? flags.list.filter((v) => typeof v === 'string' && v.trim())
      : (typeof flags.list === 'string' && flags.list.trim() ? [flags.list] : []);
    if (flags.list === true) throw new UsageError('--list requires a file path');
    const explicitChapter = typeof flags.chapter === 'string' ? flags.chapter : null;
    if (!listPaths.length && !extraPositional.length) {
      throw new UsageError('queue drop needs --list <file> and/or one or more <url-or-path> arguments');
    }
    const { items, batchDupes } = await parseDropInputs({
      listPaths,
      positionals: extraPositional,
      explicitChapter,
    });
    if (!items.length) {
      throw new UsageError('queue drop found 0 valid entries in provided inputs');
    }
    const res = await dropChapters(outDir, { seriesDir, items });
    if (flags.json) {
      console.log(JSON.stringify({
        out_dir: outDir,
        added: res.added,
        skipped_existing: res.skippedExisting,
        skipped_locked: res.skippedLocked,
        batch_dupes: batchDupes,
      }, null, 2));
      return 0;
    }
    console.log(`queue drop: ${res.added.length} added, ${res.skippedExisting.length} existing skipped, ${res.skippedLocked.length} locked skipped${batchDupes.length ? `, ${batchDupes.length} batch duplicate(s) ignored` : ''}`);
    for (const a of res.added) console.log(`  + ${a.chapter.padEnd(12)} [${a.kind}] ${a.input}`);
    for (const s of res.skippedExisting) console.log(`  = ${s.chapter.padEnd(12)} (already ${s.state})`);
    for (const s of res.skippedLocked) console.log(`  ! ${s.chapter.padEnd(12)} (locked ${s.state} — untouched)`);
    return 0;
  }
  if (sub === 'run') {
    const outDir = needFlag(flags, 'out-dir');
    const seriesDir = typeof flags['series-dir'] === 'string' ? flags['series-dir'] : null;
    const maxRetries = nonNegIntFlag(flags, 'max-retries', 3);
    const retryDelayMs = nonNegIntFlag(flags, 'retry-delay-ms', 500);
    const concurrency = numFlag(flags, 'concurrency', 2);
    const downloadCmd = typeof flags['download-cmd'] === 'string' ? flags['download-cmd'] : null;
    if (flags['download-cmd'] === true) throw new UsageError('--download-cmd requires a command template string');
    const timeoutMs = numFlag(flags, 'timeout-ms', 30000);
    const minDim = numFlag(flags, 'min-dim', 150);
    const maxHeight = numFlag(flags, 'max-height', 3600);
    const chunkSize = numFlag(flags, 'chunk-size', 24);
    const dryRun = flags['dry-run'] === true;

    const summary = await runQueue({
      outDir,
      seriesDir,
      maxRetries,
      retryDelayMs,
      concurrency,
      downloadCmd,
      timeoutMs,
      minDim,
      maxHeight,
      chunkSize,
      dryRun,
    });

    if (flags.json) {
      console.log(JSON.stringify(summary, null, 2));
      return summary.failed > 0 ? 1 : 0;
    }

    if (summary.dry_run) {
      console.log(`queue run (dry-run): ${summary.runnable.length} runnable, ${summary.skipped.length} skipped`);
      for (const item of summary.runnable) {
        console.log(`  -> ${item.chapter.padEnd(12)} [${item.state}] ${item.kind}: ${item.input}`);
      }
      return 0;
    }

    if (summary.processed === 0) {
      console.log(`queue run: nothing to run (${summary.skipped.length} item(s) already gated/locked/failed)`);
      return 0;
    }

    for (const r of summary.results) {
      if (r.ok) {
        console.log(`  [${r.chapter}] ${r.state}: ${r.downloaded_pages} page(s)${r.cached_pages ? ` (${r.cached_pages} cached)` : ''}, ${r.gated_count} gated, ${r.plan_count} plan(s)`);
      } else {
        console.error(`  [${r.chapter}] ${r.state}: ${r.error?.code ?? 'ERROR'} — ${r.error?.message}`);
      }
    }
    if (summary.failed > 0) {
      console.error(`queue run: ${summary.succeeded}/${summary.processed} succeeded, ${summary.failed} failed — run: node cli.mjs queue retry-failed --out-dir ${outDir}`);
      return 1;
    }
    console.log(`queue run: ${summary.succeeded}/${summary.processed} succeeded`);
    return 0;
  }
  if (sub === 'retry-failed') {
    const outDir = needFlag(flags, 'out-dir');
    const chapters = typeof flags.chapters === 'string' ? chaptersFlag(flags) : null;
    const res = await retryFailedChapters(outDir, { chapters });
    if (flags.json) {
      console.log(JSON.stringify({ out_dir: outDir, reset: res.reset, skipped: res.skipped }, null, 2));
      return 0;
    }
    console.log(`queue retry-failed: ${res.reset.length} reset to QUEUED, ${res.skipped.length} untouched`);
    for (const r of res.reset) console.log(`  ~ ${r.chapter.padEnd(12)} ${r.from} -> ${r.to}`);
    return 0;
  }
  if (sub === 'status') {
    const outDir = needFlag(flags, 'out-dir');
    const q = await loadQueue(outDir);
    if (flags.json) {
      console.log(JSON.stringify(q, null, 2));
      return 0;
    }
    console.log(`stage0 queue — ${outDir} (series: ${q.series_dir ?? '?'})`);
    for (const [ch, st] of Object.entries(q.chapters)) {
      const fails = st.failure_reasons?.length ?? 0;
      const srcTag = st.source?.kind ? ` [${st.source.kind}]` : '';
      const errMsg = st.source?.last_error?.message ? ` — ${st.source.last_error.message}` : '';
      console.log(`  ${ch.padEnd(10)} ${st.state}${srcTag}${fails ? `  (${fails} recorded failure reason(s))` : ''}${errMsg}`);
    }
    return 0;
  }
  if (sub === 'mark') {
    const outDir = needFlag(flags, 'out-dir');
    const chapter = needFlag(flags, 'chapter');
    const state = needFlag(flags, 'state');
    if (![S.INDEXED_PARTIAL, S.INDEXED_COMPLETE].includes(state)) {
      throw new UsageError('--state must be INDEXED_PARTIAL or INDEXED_COMPLETE');
    }
    if (flags.reason === true) {
      throw new UsageError('--reason requires a text value');
    }
    const reason = typeof flags.reason === 'string' && flags.reason.trim() ? flags.reason : 'indexer progress mark';
    await setChapterState(outDir, chapter, state, { reason });
    console.log(`${chapter} -> ${state}`);
    return 0;
  }
  throw new UsageError('queue subcommands: init | drop | run | retry-failed | status | mark');
}

async function cmdSliceGate(flags) {
  const seriesDir = needFlag(flags, 'series-dir');
  const outDir = needFlag(flags, 'out-dir');
  const chapter = needFlag(flags, 'chapter');
  const minDim = numFlag(flags, 'min-dim', 150);
  const maxHeight = numFlag(flags, 'max-height', 4200);
  const chunkSize = numFlag(flags, 'chunk-size', 24);

  const { result } = await withQueueLock(outDir, async (lock) => {
    const queue = await loadQueue(outDir);
    const st = getChapter(queue, chapter);
    if (LOCKED_STATES.has(st.state)) {
      throw new QueueError(`chapter ${chapter} is ${st.state}; refusing to re-slice a locked chapter (its ledger would be invalidated)`);
    }

    const gated = await runSliceGate({ seriesDir, outDir, chapter, minDim, maxHeight, chunkSize });
    // Re-check lock & state before removing prior verdict artifacts (eliminates TOCTOU).
    const liveQueue = await loadQueue(outDir);
    const liveSt = getChapter(liveQueue, chapter);
    if (LOCKED_STATES.has(liveSt.state)) {
      throw new QueueError(`chapter ${chapter} is ${liveSt.state}; refusing to clear locked chapter verdicts`);
    }
    await fsp.rm(path.join(outDir, 'chapters', chapter, 'validation_report.json'), { force: true });
    await fsp.rm(path.join(outDir, 'chapters', chapter, 'chapter_verified_ledger.json'), { force: true });
    await setChapterState(outDir, chapter, S.SLICE_GATED, {
      reason: `slice gate ok: ${gated.result.gated_count} gated, ${gated.result.dropped_count} dropped, ${gated.result.split_source_count} split source(s), ${gated.result.plan_count} plan(s)`,
      lock,
    });
    return gated;
  });
  console.log(
    `[${chapter}] slice gate ok: ${result.gated_count} gated event(s) (${result.split_source_count} mega-strip(s) split), ${result.dropped_count} fragment(s) dropped, ${result.plan_count} chunk plan(s) — state SLICE_GATED`,
  );
  if (result.unresolved_source_ids?.length) {
    console.log(`[${chapter}] WARNING: ordering references missing PNG(s): ${result.unresolved_source_ids.join(', ')}`);
  }
  return 0;
}

async function cmdMergeValidate(flags) {
  const outDir = needFlag(flags, 'out-dir');
  const chapter = needFlag(flags, 'chapter');
  const entitiesPath = needFlag(flags, 'entities');
  const continuityPath = typeof flags.continuity === 'string' ? flags.continuity : null;

  const res = await runMergeValidate({ outDir, chapter, entitiesPath, continuityPath });
  if (!res.passed) {
    console.error(`merge-validate FAILED for ${chapter} — ${res.report.hardErrors.length} hard error(s); chapter marked VALIDATION_FAILED (never silently locked)`);
    for (const r of res.report.failureReasons) console.error(`  - ${r}`);
    console.error(`report: ${res.reportPath}`);
    return 1;
  }
  console.log(`merge-validate PASS for ${chapter}: ${res.report.stats.events} events, ${res.report.stats.utterances} utterance(s), 0 hard errors -> VERIFIED_LOCKED`);
  console.log(`ledger: ${res.ledgerPath}`);
  return 0;
}

async function cmdWikiBuild(flags) {
  const outDir = needFlag(flags, 'out-dir');
  const entitiesPath = needFlag(flags, 'entities');
  const chapters = chaptersFlag(flags);
  const allowPartial = flags['allow-partial'] === true;

  const res = await runWikiBuild({ outDir, entitiesPath, chapters, allowPartial });
  console.log(`wiki published: ${res.wikiDir}`);
  console.log(`  included chapters: ${res.included.join(', ') || 'none'}`);
  if (res.excluded.length) {
    console.log(`  UNVERIFIED_EXCLUDED: ${res.excluded.map((e) => `${e.chapter} (${e.queue_state})`).join(', ')}`);
  }
  console.log(`  pages: ${res.subjects} entity page(s), ${res.included.length + res.excluded.length} chapter page(s); STORY_GUIDE beats: ${res.storyGuide.beat_count}`);
  return 0;
}

function floatFlag(flags, name, dflt) {
  const v = flags[name];
  if (v === undefined || v === true) return dflt;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw new UsageError(`--${name} must be a non-negative number, got "${v}"`);
  return n;
}

function rejectUnknownFlags(flags, allowed) {
  for (const k of Object.keys(flags)) {
    if (!allowed.has(k)) {
      throw new UsageError(`unknown flag --${k}`);
    }
  }
}

async function cmdPanelSliced(flags) {
  rejectUnknownFlags(flags, new Set(['chapter-dir', 'series', 'chapter', 'hards-dir', 'source-dir', 'slice', 'max-height', 'min-edge', 'skip-watermark-scan', 'python', 'json']));
  const chapterDir = needFlag(flags, 'chapter-dir');
  const res = await runPanelSliced({
    chapterDir,
    series: typeof flags.series === 'string' ? flags.series : undefined,
    chapter: typeof flags.chapter === 'string' ? flags.chapter : undefined,
    hardsDir: typeof flags['hards-dir'] === 'string' ? flags['hards-dir'] : undefined,
    sourceDir: typeof flags['source-dir'] === 'string' ? flags['source-dir'] : undefined,
    slice: flags.slice === true,
    skipWatermarkScan: flags['skip-watermark-scan'] === true,
    maxHeight: numFlag(flags, 'max-height', 4200),
    minEdge: numFlag(flags, 'min-edge', 150),
    python: typeof flags.python === 'string' ? flags.python : undefined,
  });
  if (flags.json) {
    console.log(JSON.stringify({ ok: res.ok, manifest: res.manifestPath, events: res.eventsPath, counts: res.counts }, null, 2));
    return 0;
  }
  console.log(`panel.sliced ok: ${res.counts.total} panels (${res.counts.pass} PASS, ${res.counts.warn} WARN, ${res.counts.visual_watermarks ?? 0} visual watermarks) -> ${res.manifestPath}`);
  return 0;
}

async function cmdPanelObserved(flags) {
  rejectUnknownFlags(flags, new Set(['chapter-dir', 'series', 'chapter', 'observations', 'bootstrap-from-ledger', 'registry', 'allow-non-agnostic', 'json']));
  const chapterDir = needFlag(flags, 'chapter-dir');
  const res = await runPanelObserved({
    chapterDir,
    series: typeof flags.series === 'string' ? flags.series : undefined,
    chapter: typeof flags.chapter === 'string' ? flags.chapter : undefined,
    observationsPath: typeof flags.observations === 'string' ? flags.observations : undefined,
    bootstrapFromLedger: typeof flags['bootstrap-from-ledger'] === 'string' ? flags['bootstrap-from-ledger'] : undefined,
    registryPath: typeof flags.registry === 'string' ? flags.registry : undefined,
    strictAgnostic: flags['allow-non-agnostic'] !== true,
  });
  if (flags.json) {
    console.log(JSON.stringify(res, null, 2));
    return res.ok ? 0 : 1;
  }
  if (!res.ok) {
    console.error(`panel.observed FAILED: ${res.counts.failures} validation violation(s) — report: ${res.reportPath}`);
    for (const f of (res.failures || []).slice(0, 10)) {
      console.error(`  - [${f.event_id}] ${f.code} (${f.field}): ${f.message}`);
    }
    return 1;
  }
  console.log(`panel.observed ok: ${res.counts.validated_panels}/${res.counts.sliced_panels} panels passed strict closed POV/scale enum validation -> ${res.manifestPath}`);
  return 0;
}

async function cmdPanelWikilinked(flags) {
  rejectUnknownFlags(flags, new Set(['chapter-dir', 'series', 'chapter', 'registry', 'ledger', 'window', 'json']));
  const chapterDir = needFlag(flags, 'chapter-dir');
  const res = await runPanelWikilinked({
    chapterDir,
    series: typeof flags.series === 'string' ? flags.series : undefined,
    chapter: typeof flags.chapter === 'string' ? flags.chapter : undefined,
    registryPath: typeof flags.registry === 'string' ? flags.registry : undefined,
    ledgerPath: typeof flags.ledger === 'string' ? flags.ledger : undefined,
    windowSize: numFlag(flags, 'window', 5),
  });
  if (flags.json) {
    console.log(JSON.stringify({ ok: res.ok, manifest: res.manifestPath, panelsDir: res.panelsDir, counts: res.counts }, null, 2));
    return 0;
  }
  console.log(`panel.wikilinked ok: ${res.counts.panels} EVT_XXXX.md pages written to ${res.panelsDir} (${res.counts.resolved_appearances} resolved, ${res.counts.unresolved_appearances} unresolved)`);
  return 0;
}

async function cmdChapterReview(flags) {
  rejectUnknownFlags(flags, new Set(['chapter-dir', 'series', 'chapter', 'json']));
  const chapterDir = needFlag(flags, 'chapter-dir');
  const res = await runChapterReview({
    chapterDir,
    series: typeof flags.series === 'string' ? flags.series : undefined,
    chapter: typeof flags.chapter === 'string' ? flags.chapter : undefined,
  });
  const ok = res.verdict === 'READY_FOR_HARVEST';
  if (flags.json) {
    console.log(JSON.stringify({ ok, verdict: res.verdict, jsonPath: res.jsonPath, mdPath: res.mdPath, d7: res.packet.d7_panel_contract, reviewFlags: res.packet.review_flags, harvestCandidates: res.packet.harvest_candidates }, null, 2));
    return ok ? 0 : 1;
  }
  console.log(`chapter.review ${ok ? 'ok' : 'NEEDS_REVIEW'}: verdict=${res.verdict} (${res.packet.d7_panel_contract.wikilinked_panels} panels, ${res.packet.d8_entity_bank.length} entities, ${res.packet.harvest_candidates.length} harvest-ready, ${res.packet.review_flags.visual_watermark_banners.length} visual watermarks) -> ${res.mdPath}`);
  return ok ? 0 : 1;
}

async function cmdEntityDupHarvest(flags) {
  rejectUnknownFlags(flags, new Set(['chapter-dir', 'entity', 'unit-id', 'kind', 'title', 'series', 'chapter', 'out-world', 'extra-crops', 'max-drift', 'min-fg-frac', 'max-aspect', 'min-confidence', 'verify-dup', 'no-rembg', 'force', 'python', 'json']));
  const chapterDir = needFlag(flags, 'chapter-dir');
  const entity = needFlag(flags, 'entity');
  const res = await runEntityDupHarvest({
    chapterDir,
    entity,
    unitId: typeof flags['unit-id'] === 'string' ? flags['unit-id'] : undefined,
    kind: typeof flags.kind === 'string' ? flags.kind : undefined,
    title: typeof flags.title === 'string' ? flags.title : undefined,
    series: typeof flags.series === 'string' ? flags.series : undefined,
    chapter: typeof flags.chapter === 'string' ? flags.chapter : undefined,
    outWorld: typeof flags['out-world'] === 'string' ? flags['out-world'] : undefined,
    extraCropsDir: typeof flags['extra-crops'] === 'string' ? flags['extra-crops'] : undefined,
    maxDriftDe00: floatFlag(flags, 'max-drift', 18.0),
    minFgFrac: floatFlag(flags, 'min-fg-frac', 0.08),
    maxAspectRatio: floatFlag(flags, 'max-aspect', 3.4),
    minConfidence: floatFlag(flags, 'min-confidence', 0.80),
    verifyDupScript: typeof flags['verify-dup'] === 'string' ? flags['verify-dup'] : undefined,
    noRembg: flags['no-rembg'] === true,
    force: flags.force === true,
    python: typeof flags.python === 'string' ? flags.python : undefined,
  });
  if (flags.json) {
    console.log(JSON.stringify({
      ok: res.ok,
      worldDir: res.worldDir,
      unitDir: res.unitDir,
      totals: res.totals,
      denseBuckets: res.denseBuckets,
      missingBuckets: res.missingBuckets,
      protectedFeatures: res.protectedFeatures,
      dupCheckOk: res.dupCheck ? res.dupCheck.ok : null,
    }, null, 2));
    return 0;
  }
  console.log(`entity.dup_harvest ok: ${res.unitDir} (${res.totals.in_bucket} in-bucket, ${res.totals.outliers} outliers; dense=[${res.denseBuckets.join(', ')}]; missing=[${res.missingBuckets.join(', ')}])`);
  if (res.dupCheck) {
    console.log(`  dup.mjs check: ${res.dupCheck.ok ? 'PASS' : 'FAIL'} (failures=${res.dupCheck.counts?.failures ?? 0}, warnings=${res.dupCheck.counts?.warnings ?? 0})`);
  }
  return 0;
}

async function main(argv) {
  const { positional, flags } = parseArgv(argv);
  const [cmd, sub, ...rest] = positional;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h' || flags.help === true) {
    printUsage();
    return cmd ? 0 : 2;
  }
  switch (cmd) {
    case 'queue': return cmdQueue(sub, flags, rest);
    case 'slice-gate': return cmdSliceGate(flags);
    case 'merge-validate': return cmdMergeValidate(flags);
    case 'wiki-build': return cmdWikiBuild(flags);
    case 'panel.sliced':
    case 'panel-sliced':
      return cmdPanelSliced(flags);
    case 'panel.observed':
    case 'panel-observed':
      return cmdPanelObserved(flags);
    case 'panel.wikilinked':
    case 'panel-wikilinked':
      return cmdPanelWikilinked(flags);
    case 'chapter.review':
    case 'chapter-review':
      return cmdChapterReview(flags);
    case 'entity.dup_harvest':
    case 'entity-dup-harvest':
      return cmdEntityDupHarvest(flags);
    default: throw new UsageError(`unknown command "${cmd}" (try: node cli.mjs help)`);
  }
}

const exitCode = await main(process.argv.slice(2)).catch((err) => {
  console.error(`${err.name ?? 'Error'}: ${err.message}`);
  return err.exitCode ?? 2;
});
process.exit(exitCode);
