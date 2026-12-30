import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  LINEUP_SCHEMA,
  buildSeriesCatalog,
  createLineupHandler,
  deriveIngestionFocus,
  sanitizeLineupPayload,
} from '../lib/story-lineup-data.mjs';
import { openSeriesDb, runCleanStageConcurrent, clearAutoSkippedWatermarks } from '../lib/series-db.mjs';

const execFileAsync = promisify(execFile);

async function makePng(filePath, w, h, rgb) {
  const py = `from PIL import Image; Image.new("RGB", (${w}, ${h}), (${rgb[0]}, ${rgb[1]}, ${rgb[2]})).save(r"${filePath}", "PNG")`;
  await execFileAsync('python', ['-c', py]);
}

async function sha256(filePath) {
  return crypto.createHash('sha256').update(await fs.readFile(filePath)).digest('hex');
}

async function createTempSeriesFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'story-lineup-test-'));
  const seriesDir = path.join(root, 'Test_Series');
  for (const [ch, specs] of [
    ['ch115', [
      { id: 'EVT_0001', w: 400, h: 900, wm: false },
      { id: 'EVT_0002', w: 400, h: 800, wm: false },
      { id: 'EVT_0003', w: 400, h: 160, wm: false }, // sliver!
    ]],
    ['ch116', [
      { id: 'EVT_0001', w: 420, h: 700, wm: true },
      { id: 'EVT_0002', w: 420, h: 600, wm: false },
    ]],
  ]) {
    const chDir = path.join(seriesDir, ch);
    await fs.mkdir(path.join(chDir, '00_source_as_is'), { recursive: true });
    await fs.mkdir(path.join(chDir, '01_derived_hards'), { recursive: true });
    await fs.mkdir(path.join(chDir, '02_canon_wiki_index'), { recursive: true });

    const panels = [];
    const entries = [];
    for (let i = 0; i < specs.length; i++) {
      const s = specs[i];
      const fname = `HARD_${s.id}_${ch}_box0${i + 1}.png`;
      await makePng(path.join(chDir, '01_derived_hards', fname), s.w, s.h, [40 + i * 30, 80, 140]);
      await makePng(path.join(chDir, '00_source_as_is', `${String(i + 1).padStart(4, '0')}.png`), s.w, s.h, [40 + i * 30, 80, 140]);
      panels.push({
        event_seq: i + 1,
        event_id: s.id,
        source_event_id: `HARD_${s.id}`,
        image_file: `01_derived_hards/${fname}`,
        file_name: fname,
        width_px: s.w,
        height_px: s.h,
        aspect_ratio: +(s.h / s.w).toFixed(3),
        visual_watermarks: s.wm ? [{ label: 'visual_scanlation_banner', corner: 'bottom_left', bbox: [4, 20, 180, 40] }] : [],
        slice_verdict: 'PASS',
        warnings: [],
      });
      entries.push({
        event_seq: i + 1,
        event_id: `HARD_${s.id}`,
        source_strip_ref: `${ch}:p00${i + 1}`,
        track_a_happening: {
          status: ch === 'ch115' ? 'SIGHTED_LITERAL' : 'PENDING',
          entities_present: ch === 'ch115' ? ['Ghislain_Perdium'] : [],
          literal_action: ch === 'ch115' ? 'Warrior raises greatsword.' : 'Dialogue HARD panel (420x700)',
        },
        track_b_said: { utterances: i === 0 ? [{ verbatim_text: 'Hold!' }] : [] },
      });
    }
    await fs.writeFile(path.join(chDir, '02_canon_wiki_index', 'panel_sliced_manifest.json'), JSON.stringify({ panels }, null, 2));
    await fs.writeFile(path.join(chDir, '02_canon_wiki_index', 'chapter_two_track_ledger.json'), JSON.stringify({ entries }, null, 2));
    if (ch === 'ch115') {
      await fs.writeFile(path.join(chDir, '02_canon_wiki_index', 'panel_observed_validation.json'), JSON.stringify({ ok: true, failures: [] }));
    }
  }
  return { root, seriesDir };
}

test('SQLite-backed Story Lineup supports verify, persistent rotate, split, merge, scrub-WM, reset, and never mutates originals', async (t) => {
  const { root, seriesDir } = await createTempSeriesFixture();
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const origP1 = path.join(seriesDir, 'ch115/01_derived_hards/HARD_EVT_0001_ch115_box01.png');
  const origP1Hash = await sha256(origP1);

  let handler = createLineupHandler({ seriesDir });
  let server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  let base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Verify chapters -> honest WARN (ch115 has sliver EVT_0003, ch116 has WM on EVT_0001)
    const verRes = await fetch(base + '/api/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(verRes.status, 200);
    const verJson = await verRes.json();
    assert.equal(verJson.ok, true);
    const ch115Ver = verJson.catalog.chapters.find((c) => c.chapter === 'ch115').verification;
    assert.equal(ch115Ver.completeness_status, 'WARN');
    assert.equal(ch115Ver.sliver_count, 1);
    assert.equal(ch115Ver.height_coverage_ratio, 1.0);

    // 2. Rotate panel:ch115:EVT_0001 by +90 deg -> 400x900 becomes 900x400, original untouched!
    const rotRes = await fetch(base + '/api/ops/rotate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['panel:ch115:EVT_0001'], delta: 90 }),
    });
    const rotJson = await rotRes.json();
    assert.equal(rotJson.ok, true);
    const p1 = rotJson.catalog.panels.find((p) => p.key === 'panel:ch115:EVT_0001');
    assert.equal(p1.rotation_deg, 90);
    assert.equal(p1.width_px, 900);
    assert.equal(p1.height_px, 400);
    assert.equal(await sha256(origP1), origP1Hash, 'immutable original must NEVER be modified');

    // 3. Split panel:ch115:EVT_0002 horizontally at y=350 -> 2 derived child slices in place!
    const splRes = await fetch(base + '/api/ops/split', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'panel:ch115:EVT_0002', y: 350 }),
    });
    const splJson = await splRes.json();
    assert.equal(splJson.ok, true);
    assert.deepEqual(splJson.children, ['panel:ch115:EVT_0002_a', 'panel:ch115:EVT_0002_b']);
    const ch115Ids = splJson.catalog.panels.filter((p) => p.chapter === 'ch115').map((p) => p.id);
    assert.deepEqual(ch115Ids, ['EVT_0001', 'EVT_0002_a', 'EVT_0002_b', 'EVT_0003']);

    // 4. Scrub watermark on ch116:EVT_0001 (without skipping panel)
    const wmRes = await fetch(base + '/api/ops/scrub-wm', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['panel:ch116:EVT_0001'] }),
    });
    const wmJson = await wmRes.json();
    assert.equal(wmJson.ok, true);
    assert.equal(wmJson.count, 1);
    assert.equal(wmJson.catalog.panels.find((p) => p.key === 'panel:ch116:EVT_0001').wm_scrubbed, true);

    // 5. Merge sliver EVT_0003 into EVT_0002_b
    const mrgRes = await fetch(base + '/api/ops/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sliver_key: 'panel:ch115:EVT_0003', target_key: 'panel:ch115:EVT_0002_b', position: 'bottom' }),
    });
    const mrgJson = await mrgRes.json();
    assert.equal(mrgJson.ok, true);
    assert.equal(mrgJson.catalog.panels.some((p) => p.key === 'panel:ch115:EVT_0003'), false);

    // 6. Save lineup tags + check security path traversal block
    const putRes = await fetch(base + '/api/lineup', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        arc_title: 'Test Arc',
        items: { 'panel:ch115:EVT_0001': { kind: 'panel', chapter: 'ch115', id: 'EVT_0001', tags: ['target', 'anchor', 'bogus'] } },
      }),
    });
    assert.equal(putRes.status, 200);
    const evilRes = await fetch(base + '/img/..%2F..%2Fpackage.json');
    assert.equal(evilRes.status, 403);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
  }

  // 7. Re-open brand new server instance -> verify rotation, split, WM scrub, and lineup ALL persisted in SQLite!
  handler = createLineupHandler({ seriesDir });
  server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  try {
    const cat2 = await (await fetch(base + '/api/catalog')).json();
    const p1Reloaded = cat2.panels.find((p) => p.key === 'panel:ch115:EVT_0001');
    assert.equal(p1Reloaded.rotation_deg, 90, 'rotation must persist across server restart');
    assert.equal(p1Reloaded.width_px, 900);
    assert.equal(cat2.panels.some((p) => p.key === 'panel:ch115:EVT_0002_a'), true, 'split must persist');
    assert.equal(cat2.panels.find((p) => p.key === 'panel:ch116:EVT_0001').wm_scrubbed, true, 'wm scrub must persist');

    // Reset split child collapses back to original EVT_0002
    const rstRes = await fetch(base + '/api/ops/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys: ['panel:ch115:EVT_0002_a'] }),
    });
    const rstJson = await rstRes.json();
    assert.equal(rstJson.ok, true);
    assert.equal(rstJson.catalog.panels.some((p) => p.key === 'panel:ch115:EVT_0002'), true);

    // Events log recorded real state changes
    const evJson = await (await fetch(base + '/api/events?limit=20')).json();
    const evTypes = new Set(evJson.events.map((e) => e.event_type));
    assert.ok(evTypes.has('chapter.verified'));
    assert.ok(evTypes.has('slice.rotated'));
    assert.ok(evTypes.has('slice.split'));
    assert.ok(evTypes.has('slice.wm_scrubbed'));
    assert.ok(evTypes.has('slice.merged'));
    assert.ok(evTypes.has('slice.reset'));

    const loadedLineup = await (await fetch(base + '/api/lineup')).json();
    assert.equal(loadedLineup.schema, LINEUP_SCHEMA);
    assert.deepEqual(loadedLineup.items['panel:ch115:EVT_0001'].tags, ['target', 'anchor']);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
  }

  // 8. Concurrent CLI clean stage runner writes real files and records SQLite events
  const { db } = openSeriesDb(seriesDir);
  try {
    const cat = await buildSeriesCatalog(seriesDir, null, { db });
    const cleanResults = await runCleanStageConcurrent(db, seriesDir, cat.panels.slice(0, 2), {
      stage: 'text_remove',
      cmdTemplate: 'python -c "import shutil, sys; shutil.copyfile(sys.argv[1], sys.argv[2])" "{in}" "{out}"',
      concurrency: 2,
    });
    assert.equal(cleanResults.length, 2);
    assert.ok(cleanResults.every((r) => r.ok && r.sha256.length === 64));
  } finally {
    db.close();
  }
});

test('real series catalog loads ch115-ch118 with SQLite cleanly', async () => {
  const realDir = path.resolve('library/The_Regressed_Merc_Has_A_Plan');
  const exists = await fs.access(realDir).then(() => true).catch(() => false);
  if (!exists) return;

  const cat = await buildSeriesCatalog(realDir, ['ch115', 'ch116', 'ch117', 'ch118']);
  assert.deepEqual(cat.chapters.map((c) => c.chapter), ['ch115', 'ch116', 'ch117', 'ch118']);
  assert.equal(cat.panels.length, 387);
  const clean = sanitizeLineupPayload({ items: {} }, cat.series, cat.chapters.map((c) => c.chapter));
  const focus = deriveIngestionFocus(cat, clean);
  assert.equal(focus.totals.total_panels, 387);
  // Wave 1 invariants on real series: Ribbon carries aligned story data + exact WMs, zero auto-skip WM regressions
  assert.ok(cat.ribbon_panels.length >= 404, 'Ribbon panels must include base panels plus any bridge-split children');
  assert.ok(cat.ribbon_panels.some((p) => p.utterances && p.utterances.length > 0), 'Ribbon panels must carry aligned story utterances');
  assert.ok(cat.ribbon_panels.some((p) => p.has_watermark), 'Ribbon panels must carry scanned visual watermarks');
  assert.equal(cat.missing_ocr_bubble_count, 0, 'All 4 chapters (ch115-ch118) must have 0 unresolved missing_ocr_bubble panels');
  assert.ok(cat.bubble_only_count >= 10, 'Floating bubble_only Dialogue Beats must be preserved and tagged');
  const p70 = cat.ribbon_panels.find((p) => p.key === 'ribbon:ch115:RIBBON_P0070');
  const p71 = cat.ribbon_panels.find((p) => p.key === 'ribbon:ch115:RIBBON_P0071');
  assert.equal(p70?.panel_role, 'bubble_only');
  assert.ok(p70?.spoken_lines.some((l) => l.verbatim_text.includes('ONCE THIS WAR IS OVER') && l.speaker_name === 'Belinda'), 'P0070 must carry recovered Belinda line');
  assert.equal(p71?.panel_role, 'bubble_only');
  assert.ok(p71?.spoken_lines.some((l) => l.verbatim_text.includes('CAPTAIN OF THE SHADOW KNIGHTS') && l.speaker_name === 'Belinda'), 'P0071 must carry re-anchored Belinda line');
});

test('Wave 1: Order Gate (gaps/dupes fail-closed, lock, reorder invalidates), Ribbon kind preservation, WM flag-not-skip, and Wiki API', async () => {
  const { seriesDir } = await createTempSeriesFixture();

  // Seed a duplicate raw file & a page gap in ch115 to prove verify-order catches both fail-closed
  const ch115Src = path.join(seriesDir, 'ch115', '00_source_as_is');
  await fs.copyFile(path.join(ch115Src, '0001.png'), path.join(ch115Src, '0005.png')); // gap (0004 missing) + duplicate of 0001!

  // Seed a canonical graph_wiki/TABLE_OF_CONTENTS.md + People/Hero.md for Wiki API test
  const wikiRoot = path.join(seriesDir, 'graph_wiki');
  await fs.mkdir(path.join(wikiRoot, 'People'), { recursive: true });
  await fs.writeFile(path.join(wikiRoot, 'TABLE_OF_CONTENTS.md'), '# TOC\n- [[People/Hero|Hero]]\n', 'utf8');
  await fs.writeFile(path.join(wikiRoot, 'People', 'Hero.md'), '# Hero\nCanonical hero page.\n', 'utf8');

  // Seed a legacy "Auto-skipped watermark/banner" entry in story_lineup.json + a genuine human note
  await fs.writeFile(path.join(seriesDir, 'story_lineup.json'), JSON.stringify({
    schema: LINEUP_SCHEMA,
    series: 'Test_Series',
    chapters: ['ch115', 'ch116'],
    items: {
      'panel:ch116:EVT_0001': { kind: 'panel', chapter: 'ch116', id: 'EVT_0001', tags: ['skip'], entities: [], note: 'Auto-skipped watermark/banner' },
      'panel:ch115:EVT_0001': { kind: 'panel', chapter: 'ch115', id: 'EVT_0001', tags: ['target'], entities: [], note: 'Hero entrance' },
    },
  }, null, 2), 'utf8');

  const handler = createLineupHandler({ seriesDir });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. HTML defaults to Tall: Full and hides landing-screen clutter
    const html = await (await fetch(base + '/')).text();
    assert.ok(html.includes('<body class="uncap-tall">'), 'Landing page must default to Tall: Full');
    assert.ok(html.includes('uncapTall: true'), 'State must default uncapTall: true');
    assert.ok(html.includes("mode: 'ribbon'"), 'State must default to canonical ribbon spine');

    // 2. sanitizeLineupPayload preserves kind='ribbon'
    const san = sanitizeLineupPayload({
      items: { 'ribbon:ch115:RIBBON_P0001': { kind: 'ribbon', chapter: 'ch115', id: 'RIBBON_P0001', tags: ['anchor'] } },
    }, 'Test_Series', ['ch115']);
    assert.equal(san.items['ribbon:ch115:RIBBON_P0001'].kind, 'ribbon');

    // 3. verify-order catches BOTH PAGE_GAP and DUPLICATE_SOURCE on ch115 and refuses lock fail-closed
    const verRes = await fetch(base + '/api/order/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const verJson = await verRes.json();
    assert.equal(verJson.ok, true);
    const ch115Ord = verJson.results.find((r) => r.chapter === 'ch115');
    const ch116Ord = verJson.results.find((r) => r.chapter === 'ch116');
    assert.equal(ch115Ord.order_status, 'ORDER_WARN');
    assert.ok(ch115Ord.hard_blockers.some((b) => b.code === 'PAGE_GAP'), 'Must catch page gap');
    assert.ok(ch115Ord.hard_blockers.some((b) => b.code === 'DUPLICATE_SOURCE'), 'Must catch duplicate raw page');
    assert.equal(ch116Ord.hard_blockers.length, 0);

    const badLock = await fetch(base + '/api/order/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch115' }),
    });
    assert.equal(badLock.status, 409, 'Must refuse locking chapter with hard order blockers');

    // 4. Batch chapter WM scrub refuses before ORDER_VERIFIED, succeeds after locking ch116
    const blockedScrub = await fetch(base + '/api/ops/scrub-wm-chapter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch116', mode: 'panel' }),
    });
    assert.equal(blockedScrub.status, 409, 'Batch WM scrub must fail-closed before ORDER_VERIFIED');

    const lock116 = await fetch(base + '/api/order/lock', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch116' }),
    });
    assert.equal(lock116.status, 200);
    const lock116Json = await lock116.json();
    assert.equal(lock116Json.order_status, 'ORDER_VERIFIED');

    const okScrub = await fetch(base + '/api/ops/scrub-wm-chapter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch116', mode: 'panel' }),
    });
    const okScrubJson = await okScrub.json();
    assert.equal(okScrub.status, 200);
    assert.equal(okScrubJson.count, 1);

    // 5. Structural reorder invalidates ORDER_VERIFIED back to ORDER_WARN
    const reord = await fetch(base + '/api/ops/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch116', ordered_keys: ['panel:ch116:EVT_0002', 'panel:ch116:EVT_0001'] }),
    });
    const reordJson = await reord.json();
    assert.equal(reord.status, 200);
    const ch116After = reordJson.catalog.chapters.find((c) => c.chapter === 'ch116');
    assert.equal(ch116After.order_status, 'ORDER_WARN', 'Reorder must invalidate ORDER_VERIFIED lock');

    // 6. Clear auto-skipped watermark tags preserves genuine human tags
    // First import legacy lineup into SQLite via PUT /api/lineup, then clear
    const curLineup = await (await fetch(base + '/api/lineup')).json();
    await fetch(base + '/api/lineup', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(curLineup) });
    const clrRes = await fetch(base + '/api/ops/clear-auto-skip-wm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const clrJson = await clrRes.json();
    assert.equal(clrJson.cleared_count, 1);
    assert.equal(clrJson.lineup.items['panel:ch116:EVT_0001'], undefined, 'Auto-skipped WM skip tag must be removed');
    assert.deepEqual(clrJson.lineup.items['panel:ch115:EVT_0001'].tags, ['target'], 'Genuine human tag must be preserved');

    // 7. Canonical Wiki API serves TOC + page and blocks traversal
    const tocRes = await (await fetch(base + '/api/wiki/toc')).json();
    assert.equal(tocRes.ok, true);
    assert.ok(tocRes.markdown.includes('[[People/Hero|Hero]]'));

    const pageRes = await (await fetch(base + '/api/wiki/page?path=People/Hero')).json();
    assert.equal(pageRes.ok, true);
    assert.ok(pageRes.markdown.includes('Canonical hero page'));

    const badWiki = await fetch(base + '/api/wiki/page?path=../../package.json');
    assert.equal(badWiki.status, 403);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Seek Bar, Mechanical OCR QA Gate, SQLite single-source-of-truth, inline edit API, and truthful Wiki QA', async () => {
  const { seriesDir } = await createTempSeriesFixture();
  const { recordSpokenLine, ensureGraphSchema } = await import('../lib/story-graph.mjs');

  // Seed SQLite spoken_lines with: (1) scanlation watermark leak, (2) suspect OCR garble, (3) clean raw OCR
  const { db } = openSeriesDb(seriesDir);
  ensureGraphSchema(db);
  // Bypass recordSpokenLine's new watermark filter for a legacy-style leaked row to prove auditSpokenLines catches & quarantines it
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO spoken_lines (chapter, chapter_num, panel_key, seq_in_panel, delivery, verbatim_text, is_non_story, noise_reason, source, created_at)
    VALUES ('ch115', 115, 'panel:ch115:EVT_0001', 1, 'speech_bubble', 'ASUQASCANS.COM a', 0, '', 'ingest', ?)
  `).run(now);
  const badRow = recordSpokenLine(db, {
    chapter: 'ch115',
    panelKey: 'panel:ch115:EVT_0001',
    seqInPanel: 2,
    verbatimText: 'IF ROYAL FAMILY HAS BecoME CORRUPT?',
  });
  recordSpokenLine(db, {
    chapter: 'ch115',
    panelKey: 'panel:ch115:EVT_0002',
    seqInPanel: 1,
    verbatimText: 'HOLD THE LINE!',
  });
  db.close();

  const handler = createLineupHandler({ seriesDir });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. HTML includes Top Seek Bar (brush-select), Lightbox inline OCR quick-fix, and Actions OCR QA controls
    const html = await (await fetch(base + '/')).text();
    assert.ok(html.includes('id="seekBar"') && html.includes('id="seekTrack"'), 'Must render Top Seek Bar');
    assert.ok(html.includes('function renderSeekBar') && html.includes('seekScrubbing') && html.includes('seekActivePin'), 'Must include 1:1 precision seek bar scrub logic');
    assert.ok(html.includes('function renderLightboxDialogue'), 'Must include Lightbox inline OCR quick-fix');
    assert.ok(html.includes('id="btnRunOcrAudit"') && html.includes('id="btnOpenOcrDiffs"'), 'Must include Actions OCR QA controls');

    // 2. POST /api/ocr/audit quarantines legacy watermark leak & flags mixed-case line as suspect
    const auditRes = await (await fetch(base + '/api/ocr/audit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(auditRes.ok, true);
    assert.equal(auditRes.audit.newly_quarantined, 1);
    assert.equal(auditRes.audit.qa_summary.totals.suspect, 1);

    // 3. Catalog reads SQLite spoken_lines as single source of truth (watermark gone, suspect flagged)
    const p1 = auditRes.catalog.panels.find((p) => p.key === 'panel:ch115:EVT_0001');
    assert.equal(p1.has_ocr_suspect, true);
    assert.deepEqual(p1.utterances, ['IF ROYAL FAMILY HAS BecoME CORRUPT?'], 'Quarantined watermark must disappear from catalog utterances');

    // 4. POST /api/ocr/update-line fixes text, records diff in ocr_review_diffs, updates catalog + graph_wiki
    const updRes = await (await fetch(base + '/api/ocr/update-line', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        line_id: badRow.line_id,
        verbatim_text: 'EVEN IF SAID ROYAL FAMILY HAS BECOME CORRUPT?',
        qa_status: 'human_verified',
        actor: 'human',
      }),
    })).json();
    assert.equal(updRes.ok, true);
    const p1Fixed = updRes.catalog.panels.find((p) => p.key === 'panel:ch115:EVT_0001');
    assert.equal(p1Fixed.has_ocr_suspect, false);
    assert.deepEqual(p1Fixed.utterances, ['EVEN IF SAID ROYAL FAMILY HAS BECOME CORRUPT?']);

    // 5. POST /api/ocr/add-line adds a missed speech bubble and GET /api/ocr/diffs exposes confusion report
    const addRes = await (await fetch(base + '/api/ocr/add-line', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chapter: 'ch115',
        panel_key: 'panel:ch115:EVT_0002',
        verbatim_text: 'CHARGE FORWARD!',
        qa_status: 'human_verified',
      }),
    })).json();
    assert.equal(addRes.ok, true);

    const diffsRes = await (await fetch(base + '/api/ocr/diffs')).json();
    assert.equal(diffsRes.ok, true);
    assert.ok(diffsRes.diffs.some((d) => d.action === 'corrected' && d.verified_text.includes('EVEN IF SAID')));
    assert.ok(diffsRes.diffs.some((d) => d.action === 'added' && d.verified_text === 'CHARGE FORWARD!'));
    assert.ok(diffsRes.summary.error_tag_counts.top_line_clipped >= 1 || diffsRes.summary.error_tag_counts.missing_word >= 1);

    // 6. Truthful Wiki TOC & Lines show Agency QA status
    const tocRes = await (await fetch(base + '/api/wiki/toc')).json();
    assert.ok(tocRes.markdown.includes('OCR Agency QA'), 'TOC must display OCR Agency QA totals');
    assert.ok(tocRes.markdown.includes('2** verified'), 'TOC must reflect verified lines count');

    // 7. Sharpened classifyOcrLineQuality catches empirical confusion words, glued caps, non-ASCII, multi-digit garbles, and scanlation credits
    const { classifyOcrLineQuality } = await import('../lib/story-graph.mjs');
    assert.ok(classifyOcrLineQuality('WHAT WILL YOU PO NOW, MARQUIS?').flags.includes('ocr_confusion_word'));
    assert.ok(classifyOcrLineQuality("WHICHEVER CHOICE THEY MAKE, THEY'LL HAVE NO ch01ce BUT TO PIVIPE").flags.includes('digit_for_letter'));
    assert.ok(classifyOcrLineQuality('vvgræcovZR').flags.includes('non_ascii_garble'));
    assert.ok(classifyOcrLineQuality('THEKINGPOMREAUYIS.').flags.includes('glued_words'));
    assert.ok(classifyOcrLineQuality('YOUR MAJESTY...!').flags.length === 0, 'Clean ellipsis+bang must not false-flag');
    assert.ok(classifyOcrLineQuality('PR YUZU').noise_reason, 'PR credit must quarantine');
    assert.ok(classifyOcrLineQuality('CONTINUE READING THE NOVEL AT').noise_reason, 'Novel promo must quarantine');

    // 8. POST /api/ocr/plan exports collection-wide OCR worklist batches cleanly
    const planRes = await (await fetch(base + '/api/ocr/plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })).json();
    assert.equal(planRes.ok, true);
    assert.equal(planRes.panels_needing_vision, 0);

    // 9. Tagging is decoupled into standalone story-lineup-tagging.mjs and excluded from core ComixLib UI
    const taggingMod = await import('../lib/story-lineup-tagging.mjs');
    assert.equal(typeof taggingMod.handleTaggingRequest, 'function');
    assert.equal(typeof taggingMod.deriveIngestionFocus, 'function');
    assert.ok(!html.includes('data-tag="target"'), 'Core ComixLib dock must not include Stage-0 tagging buttons');
    assert.ok(!html.includes('id="lbStateInput"'), 'Core ComixLib lightbox must not include Stage-0 tagging inputs');
    const css = await (await fetch(base + '/assets/studio.css')).text();
    assert.ok(css.includes('overflow-y: hidden'), 'Horizontal filmstrip must lock vertical overflow');
    assert.ok(html.includes('function handleHorizontalWheel'), 'Mouse wheel must drive horizontal chapter seek');
    assert.ok(html.includes('data-filter="missing_bubble"'), 'UI must include Missing Bubble filter pill');
    assert.ok(html.includes('data-filter="bubble_only"'), 'UI must include Dialogue Beats filter pill');
    assert.ok(html.includes('lb-speaker-sel'), 'Lightbox must include inline Speaker Picker');

    // 10. POST /api/ocr/bubble-qa persists verified_empty state cleanly
    const qaRes = await (await fetch(base + '/api/ocr/bubble-qa', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panel_key: 'ribbon:ch115:RIBBON_P0001',
        chapter: 'ch115',
        panel_role: 'art',
        qa_status: 'verified_empty',
        note: 'SFX only',
      }),
    })).json();
    assert.equal(qaRes.ok, true);
    assert.equal(qaRes.result.qa_status, 'verified_empty');
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
