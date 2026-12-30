// Stage 0 Anvil Runtime — end-to-end node:test suite.
// Run: node --test tools/stage0-anvil/test/stage0-anvil.test.mjs
//
// Everything runs in a temp dir with synthetic PIL-generated fixtures:
//   chA: normal panel + 90x60 junk fragment + normal panel + 900x12000 mega-strip
//        (pure-white 19px gutters at multiples of 2000 -> deterministic cut assertions)
//   chB: two normal panels (wiki chapter two)
//   chC: 900x19022 perf mega-strip
// Set STAGE0_ANVIL_KEEP_TEMP=1 to keep the temp dir for debugging.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';

import { readJsonStrict, sha256File } from '../lib/fs-util.mjs';
import { EntitiesError, loadEntities } from '../lib/entities.mjs';
import { deriveChapterId, extractHtmlImageUrls, parseDropInputs, substituteCommandArgs } from '../lib/ingest.mjs';
import {
  acquireQueueLock,
  assertTransition,
  loadQueue,
  queueLockPath,
  releaseQueueLock,
  setChapterState,
  S,
} from '../lib/queue.mjs';
import { findPython, runSliceGate, verifyGateOutputs } from '../lib/slice-gate.mjs';
import {
  ContinuityConfigError,
  buildValidationInput,
  detectOcrGarbage,
  findWatermarks,
  runContinuity,
  runMergeValidate,
  validateChapterInput,
} from '../lib/validate-ledger.mjs';
import { runWikiBuild } from '../lib/wiki-build.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_DIR = path.resolve(__dirname, '..');
const CLI = path.join(TOOL_DIR, 'cli.mjs');
const FIXTURES_PY = path.join(__dirname, 'fixtures_gen.py');

const ROOT = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-anvil-test-'));
const FIX = path.join(ROOT, 'fixtures');
const SERIES = path.join(FIX, 'series');
const OUT = path.join(ROOT, 'out');
const ENTITIES_PATH = path.join(FIX, 'canonical_entities.json');
const CONT_PATH = path.join(FIX, 'continuity_rules.json');

const ENTITIES = {
  schema: 'canonical-entities/1',
  series: 'The Regressed Merc Has A Plan',
  entities: [
    { id: 'Kaien_Balzak', type: 'character', display_name: 'Kaien Balzak', aliases: ['Balzak', 'Duke Balzak'] },
    { id: 'Ghislain_Adenido', type: 'character', display_name: 'Ghislain Adenido', aliases: ['Ghislain'] },
    { id: 'Gordon_Vane', type: 'character', display_name: 'Gordon Vane', aliases: ['Gordon'] },
    { id: 'Count_Zwalter_Perdium', type: 'character', display_name: 'Count Zwaldter Perdium', aliases: ['Zwaldter', 'Zwaldter_Perdium'] },
    { id: 'Fenris_Greatsword', type: 'weapon', display_name: 'Fenris', aliases: ['Fenris'] },
    { id: 'Balzak_Longsword', type: 'weapon', display_name: 'Balzak Longsword' },
    { id: 'Perdium_Fortress', type: 'location', display_name: 'Perdium Fortress' },
    { id: 'White_Cross_Order', type: 'faction', display_name: 'White Cross Order' },
    { id: 'Aura_Step', type: 'ability', display_name: 'Aura Step' },
    { id: 'Unidentified_Courier', type: 'unidentified', display_name: 'Unidentified Courier' },
  ],
};

const CONT_FULL = {
  schema: 'continuity-rules/1',
  rules: [
    { type: 'forbidden_state_before_event', entity_id: 'Kaien_Balzak', state_key: 'helmet', forbidden_value: 'off', trigger: { state_key: 'helmet', value: 'dropping' } },
    { type: 'forbidden_entity_in_chapter_range', entity_id: 'Gordon_Vane', range: ['GATED_EVT_0003', 'GATED_EVT_0005'], entry_requires: 'state_commit' },
  ],
};

fs.mkdirSync(FIX, { recursive: true });
fs.writeFileSync(ENTITIES_PATH, JSON.stringify(ENTITIES, null, 2));
fs.writeFileSync(CONT_PATH, JSON.stringify(CONT_FULL, null, 2));

const pyTool = await findPython(); // resolved via lib helper: python / python3 / py -3
const gen = spawnSync(pyTool.exe, [...pyTool.prefix, FIXTURES_PY, FIX], { encoding: 'utf8', windowsHide: true });
if (gen.status !== 0 || !String(gen.stdout || '').includes('fixtures-ok')) {
  throw new Error('fixture generation failed: ' + (gen.stderr || gen.stdout));
}

function runCli(args) {
  const r = spawnSync(process.execPath, [CLI].concat(args), { encoding: 'utf8', windowsHide: true });
  return { status: r.status, stdout: String(r.stdout || ''), stderr: String(r.stderr || '') };
}

const initRes = runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUT, '--chapters', 'chA,chB']);
assert.equal(initRes.status, 0, 'queue init failed: ' + initRes.stderr);
const sliceA = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUT, '--chapter', 'chA']);
assert.equal(sliceA.status, 0, 'slice-gate chA failed: ' + sliceA.stderr);
const sliceB = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUT, '--chapter', 'chB']);
assert.equal(sliceB.status, 0, 'slice-gate chB failed: ' + sliceB.stderr);

after(async () => {
  if (!process.env.STAGE0_ANVIL_KEEP_TEMP) {
    await fsp.rm(ROOT, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- helpers
function manifestIds(outDir, chapter) {
  const m = readJsonStrict(path.join(outDir, 'chapters', chapter, 'gated_manifest.json'));
  return m.gated_events.map((e) => e.gated_event_id);
}

function validChAEvents(ids) {
  assert.equal(ids.length, 5, 'chA fixture must gate exactly 5 events');
  const e1 = ids[0]; const e2 = ids[1]; const e3 = ids[2]; const e4 = ids[3]; const e5 = ids[4];
  return [
    {
      gated_event_id: e1,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Kaien Balzak tightens the straps of his travel pack at dawn and studies the fortress road below the ridge.',
        appears_in: ['Balzak', 'Fenris_Greatsword'],
        state_commits: [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'on' }],
        pov_appearances: [{ entity_id: 'Kaien_Balzak', costume_state: 'helmet_on', shot_scale: 'medium', pov_angle: 'front', action_or_expression: 'calm, scanning the road' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Kaien_Balzak', delivery: 'speech', verbatim_text: 'The road to Perdium Fortress is quiet. Too quiet.', mentioned_entities: ['Perdium_Fortress'] },
        ],
      },
    },
    {
      gated_event_id: e2,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'A hooded courier sprints through the market square clutching a sealed letter under a White Cross banner.',
        appears_in: ['Unidentified_Courier', 'White_Cross_Order'],
        state_commits: [],
        pov_appearances: [{ entity_id: 'Unidentified_Courier', costume_state: 'hooded_cloak', shot_scale: 'wide', pov_angle: 'front', action_or_expression: 'running hard, letter pressed to chest' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Narrator', delivery: 'narration', verbatim_text: 'The map folded inside the letter showed the White Cross Order mustering beyond the northern pass.', mentioned_entities: ['White_Cross_Order', 'Kaien_Balzak'] },
        ],
      },
    },
    {
      gated_event_id: e3,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Kaien Balzak rides the ridge line as storm clouds gather and he reaches up to loosen his helmet strap.',
        appears_in: ['Kaien_Balzak'],
        state_commits: [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'dropping' }],
        pov_appearances: [{ entity_id: 'Kaien_Balzak', costume_state: 'helmet_dropping', shot_scale: 'wide', pov_angle: 'front', action_or_expression: 'reining the horse, strap loose' }],
      },
      track_b_said: { status: 'SILENT_ACTION_VERIFIED', utterances: [] },
    },
    {
      gated_event_id: e4,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Kaien Balzak halts in the dueling circle and draws the Fenris greatsword as Ghislain Adenido circles him.',
        appears_in: ['Kaien_Balzak', 'Ghislain_Adenido', 'Fenris_Greatsword'],
        state_commits: [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'off' }],
        pov_appearances: [{ entity_id: 'Kaien_Balzak', costume_state: 'helmet_off', shot_scale: 'close', pov_angle: 'three_quarter', action_or_expression: 'focused duel stance' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Ghislain_Adenido', delivery: 'shout', verbatim_text: 'Draw your blade, Balzak. The White Cross Order taught you better than this!', mentioned_entities: ['Kaien_Balzak', 'White_Cross_Order'] },
        ],
      },
    },
    {
      gated_event_id: e5,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Gordon Vane crashes through the treeline with five hired blades and breaks the duel apart.',
        appears_in: ['Gordon_Vane', 'Kaien_Balzak', 'Ghislain_Adenido'],
        state_commits: [{ entity_id: 'Gordon_Vane', state_key: 'presence', state_value: 'entered' }],
        pov_appearances: [{ entity_id: 'Gordon_Vane', costume_state: 'merc_armor', shot_scale: 'wide', pov_angle: 'front', action_or_expression: 'shouting orders' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Gordon_Vane', delivery: 'shout', verbatim_text: 'Nobody touches the Duke before I do!', mentioned_entities: ['Kaien_Balzak'] },
        ],
      },
    },
  ];
}

function validChBEvents(ids) {
  assert.equal(ids.length, 2, 'chB fixture must gate exactly 2 events');
  const b1 = ids[0]; const b2 = ids[1];
  return [
    {
      gated_event_id: b1,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Ghislain Adenido cleans blood off the Fenris greatsword beside the burned watchtower at dusk.',
        appears_in: ['Ghislain_Adenido', 'Fenris_Greatsword', 'Perdium_Fortress'],
        state_commits: [],
        pov_appearances: [{ entity_id: 'Ghislain_Adenido', costume_state: 'travel_cloak', shot_scale: 'medium', pov_angle: 'side', action_or_expression: 'weary, wiping the blade' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Ghislain_Adenido', delivery: 'thought', verbatim_text: 'Zwaldter_Perdium still thinks the pass is safe. Good.', mentioned_entities: ['Zwaldter_Perdium'] },
        ],
      },
    },
    {
      gated_event_id: b2,
      track_a_happening: {
        status: 'VLM_SIGHTED_VERIFIED',
        literal_action: 'Count Zwaldter Perdium reviews the fortress muster roll under torchlight in the great hall.',
        appears_in: ['Count_Zwalter_Perdium', 'Perdium_Fortress'],
        state_commits: [],
        pov_appearances: [{ entity_id: 'Count_Zwalter_Perdium', costume_state: 'formal_attire', shot_scale: 'medium', pov_angle: 'front', action_or_expression: 'stern, reading the roll' }],
      },
      track_b_said: {
        status: 'VLM_VERBATIM_VERIFIED',
        utterances: [
          { speaker: 'Count_Zwalter_Perdium', delivery: 'speech', verbatim_text: 'Double the watch. I want the Aura Step scrolls moved tonight.', mentioned_entities: ['Aura_Step'] },
          { speaker: 'Offscreen_Voice', delivery: 'speech', verbatim_text: 'Move the scrolls before the third bell.', mentioned_entities: ['Aura_Step'] },
        ],
      },
    },
  ];
}

async function writeChunks(outDir, chapter, events, chunkSize = 2) {
  const dir = path.join(outDir, 'chapters', chapter, 'chunks_out');
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.mkdir(dir, { recursive: true });
  const n = Math.max(1, Math.ceil(events.length / chunkSize));
  const base = Math.floor(events.length / n);
  const extra = events.length % n;
  let idx = 0;
  for (let i = 0; i < n; i++) {
    const size = base + (i < extra ? 1 : 0);
    const slice = events.slice(idx, idx + size);
    idx += size;
    const name = 'chunk_' + String(i + 1).padStart(2, '0');
    await fsp.writeFile(
      path.join(dir, name + '.json'),
      JSON.stringify({ schema: 'chunk-ledger/1', chapter, chunk_id: name, events: slice }, null, 2),
    );
  }
}

async function validateExpectFail(mutate, codeSub) {
  const events = validChAEvents(manifestIds(OUT, 'chA'));
  mutate(events);
  await writeChunks(OUT, 'chA', events);
  const res = await runMergeValidate({ outDir: OUT, chapter: 'chA', entitiesPath: ENTITIES_PATH, continuityPath: CONT_PATH });
  assert.equal(res.passed, false, 'expected validation failure for ' + codeSub);
  const report = readJsonStrict(path.join(OUT, 'chapters', 'chA', 'validation_report.json'));
  assert.equal(report.passed, false);
  assert.ok(
    report.failure_reasons.some((r) => r.includes(codeSub)),
    'expected ' + codeSub + ' among reasons: ' + JSON.stringify(report.failure_reasons, null, 2),
  );
  assert.ok(!fs.existsSync(path.join(OUT, 'chapters', 'chA', 'chapter_verified_ledger.json')), 'no verified ledger after a failed validation');
  const q = await loadQueue(OUT);
  assert.equal(q.chapters.chA.state, S.VALIDATION_FAILED);
  assert.ok(q.chapters.chA.failure_reasons.length > 0, 'queue must persist exact failure reasons');
  assert.ok(q.chapters.chA.failing_events && Object.keys(q.chapters.chA.failing_events).length > 0, 'queue must persist failing events');
  return report;
}

async function pureValidate(mutate, continuity) {
  const events = validChAEvents(manifestIds(OUT, 'chA'));
  mutate(events);
  await writeChunks(OUT, 'chA', events);
  const input = await buildValidationInput({ outDir: OUT, chapter: 'chA' });
  const entities = await loadEntities(ENTITIES_PATH);
  return validateChapterInput({
    chapter: 'chA',
    manifest: input.manifest,
    chunks: input.chunks,
    entities,
    continuity: continuity === undefined ? CONT_FULL : continuity,
  });
}

function sectionOf(md, heading) {
  const lines = md.split('\n');
  const start = lines.findIndex((l) => l.trim() === heading);
  assert.ok(start >= 0, 'missing section heading: ' + heading);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) { end = i; break; }
  }
  return lines.slice(start + 1, end).join('\n');
}

function listFilesRecursive(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFilesRecursive(p));
    else out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------- slice gate
describe('slice gate: drop, split bounds, manifest integrity, chunk plans', () => {
  const chADir = path.join(OUT, 'chapters', 'chA');

  test('drops the 90x60 junk fragment with exact dims and reason', () => {
    const dropped = readJsonStrict(path.join(chADir, 'dropped_fragments.json'));
    assert.equal(dropped.dropped.length, 1);
    const d = dropped.dropped[0];
    assert.equal(d.source_hard_id, 'HARD_EVT_0002');
    assert.equal(d.width_px, 90);
    assert.equal(d.height_px, 60);
    assert.match(d.reason, /min_dim/);
  });

  test('gates 5 events in canonical order with correct source mapping', () => {
    const m = readJsonStrict(path.join(chADir, 'gated_manifest.json'));
    assert.equal(m.gated_count, 5);
    assert.deepEqual(
      m.gated_events.map((e) => e.gated_event_id),
      ['GATED_EVT_0001', 'GATED_EVT_0002', 'GATED_EVT_0003', 'GATED_EVT_0004', 'GATED_EVT_0005'],
    );
    assert.equal(m.gated_events[0].source_hard_id, 'HARD_EVT_0001');
    assert.equal(m.gated_events[0].part_index, 1);
    assert.equal(m.gated_events[0].part_total, 1);
    assert.equal(m.gated_events[1].source_hard_id, 'HARD_EVT_0003');
    for (let i = 2; i < 5; i++) {
      assert.equal(m.gated_events[i].source_hard_id, 'HARD_EVT_0004');
      assert.equal(m.gated_events[i].part_total, 3);
      assert.equal(m.gated_events[i].part_index, i - 1);
    }
  });

  test('mega-strip parts respect bounds and cut inside the pure-white gutters', () => {
    const m = readJsonStrict(path.join(chADir, 'gated_manifest.json'));
    const parts = m.gated_events.slice(2);
    let prevEnd = 0;
    for (const p of parts) {
      assert.ok(p.height_px <= 4200, 'part taller than max-height: ' + p.height_px);
      assert.ok(p.height_px >= 150, 'part smaller than min-dim: ' + p.height_px);
      assert.equal(p.y_start, prevEnd, 'parts must tile the source without gaps or overlaps');
      prevEnd = p.y_end;
    }
    assert.equal(prevEnd, 12000);
    assert.ok(parts[0].y_end >= 3990 && parts[0].y_end <= 4010, 'first cut must land in gutter 3990..4010, got ' + parts[0].y_end);
    assert.ok(parts[1].y_end >= 7990 && parts[1].y_end <= 8010, 'second cut must land in gutter 7990..8010, got ' + parts[1].y_end);
  });

  test('manifest sha256 values match emitted bytes; unsplitted gate is byte-verbatim', async () => {
    const m = readJsonStrict(path.join(chADir, 'gated_manifest.json'));
    for (const ev of m.gated_events) {
      assert.match(ev.sha256, /^[0-9a-f]{64}$/);
      assert.equal(await sha256File(path.join(OUT, ev.panel_image)), ev.sha256);
    }
    const srcSha = await sha256File(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    assert.equal(m.gated_events[0].sha256, srcSha, 'unsplitted event must be a byte-verbatim copy of the source hard');
  });

  test('chunk plans are balanced and shard events onto disjoint write paths', () => {
    const m = readJsonStrict(path.join(chADir, 'gated_manifest.json'));
    assert.equal(m.chunk_plans.length, 1, '5 events at chunk-size 24 -> one plan');
    const plan = readJsonStrict(path.join(chADir, m.chunk_plans[0]));
    assert.equal(plan.gated_events.length, 5);
    assert.equal(plan.chunk_out_path, 'chunks_out/chunk_01.json');

    const OUT2 = path.join(ROOT, 'out-chunk2');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUT2, '--chapters', 'chA']).status, 0);
    const s = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUT2, '--chapter', 'chA', '--chunk-size', '2']);
    assert.equal(s.status, 0, s.stderr);
    const m2 = readJsonStrict(path.join(OUT2, 'chapters', 'chA', 'gated_manifest.json'));
    assert.equal(m2.chunk_plans.length, 3);
    const sizes = m2.chunk_plans.map((p) => readJsonStrict(path.join(OUT2, 'chapters', 'chA', p)).gated_events.length);
    assert.deepEqual(sizes, [2, 2, 1]);
    assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1, 'plans must be balanced');
    assert.equal(fs.readdirSync(path.join(OUT2, 'chapters', 'chA', 'chunks_out')).length, 0, 'no indexer outputs before indexing');
  });

  test('wrapper independently detects tampered gate output', async () => {
    const OUTT = path.join(ROOT, 'out-tamper');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTT, '--chapters', 'chA']).status, 0);
    await runSliceGate({ seriesDir: SERIES, outDir: OUTT, chapter: 'chA' });
    const p = path.join(OUTT, 'chapters', 'chA', '01_gated_hards', 'GATED_EVT_0001.png');
    const buf = await fsp.readFile(p);
    buf[10] = (buf[10] + 7) % 256;
    await fsp.writeFile(p, buf);
    const manifest = readJsonStrict(path.join(OUTT, 'chapters', 'chA', 'gated_manifest.json'));
    await assert.rejects(
      () => verifyGateOutputs({ outDir: OUTT, chapter: 'chA', manifest, chunkSize: 24, minDim: 150, maxHeight: 4200 }),
      /sha256 mismatch/,
    );
  });

  test('split window never exceeds max_height even when a perfect gutter lies beyond it', async () => {
    const OUTD = path.join(ROOT, 'out-chD');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTD, '--chapters', 'chD']).status, 0);
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTD, chapter: 'chD' });
    assert.ok(manifest.gated_events.length >= 2);
    for (const ev of manifest.gated_events) {
      assert.ok(ev.height_px <= 4200, 'part exceeds max_height: ' + ev.height_px);
      assert.ok(ev.height_px >= 150, 'part below min_dim: ' + ev.height_px);
      assert.ok(!(ev.part_index < ev.part_total && ev.y_end > 4200 && ev.y_end < 4500),
        'a cut landed in the beyond-budget gutter at ' + ev.y_end);
    }
  });

  test('height = max_height + 10 with a tight config produces no sliver', async () => {
    const OUTE = path.join(ROOT, 'out-chE');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTE, '--chapters', 'chE']).status, 0);
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTE, chapter: 'chE', minDim: 150, maxHeight: 300 });
    assert.equal(manifest.gated_events.length, 2);
    let covered = 0;
    for (const ev of manifest.gated_events) {
      assert.ok(ev.height_px >= 150 && ev.height_px <= 300, 'tight-config part out of bounds: ' + ev.height_px);
      covered += ev.height_px;
    }
    assert.equal(covered, 310);
  });

  test('RGBA sources slice cleanly and cut inside the transparent gutter', async () => {
    const OUTF = path.join(ROOT, 'out-chF');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTF, '--chapters', 'chF']).status, 0);
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTF, chapter: 'chF', minDim: 100, maxHeight: 600 });
    assert.ok(manifest.gated_events.length >= 2);
    const part1 = manifest.gated_events[0];
    assert.ok(part1.y_end >= 495 && part1.y_end <= 525, 'RGBA cut must land in the transparent gutter 500..519, got ' + part1.y_end);
  });

  test('I;16 sources are normalized instead of blinded to a white wall', async () => {
    const OUTG = path.join(ROOT, 'out-chG');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTG, '--chapters', 'chG']).status, 0);
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTG, chapter: 'chG', minDim: 100, maxHeight: 600 });
    assert.ok(manifest.gated_events.length >= 2);
    const part1 = manifest.gated_events[0];
    assert.ok(part1.y_end >= 495 && part1.y_end <= 525, 'I;16 cut must land in the gutter 500..519, got ' + part1.y_end);
  });

  test('real-data derived_hard_events entries match via image_path, exact, .PNG and prefix', async () => {
    const OUTH = path.join(ROOT, 'out-chH');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTH, '--chapters', 'chH']).status, 0);
    const { result, manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTH, chapter: 'chH' });
    assert.equal(result.ok, true);
    assert.equal(manifest.gated_count, 4);
    assert.deepEqual(manifest.unresolved_source_ids, []);
    assert.equal(manifest.entry_match.exact, 3);
    assert.equal(manifest.entry_match.prefix, 1);
    assert.deepEqual(manifest.gated_events.map((e) => e.source_hard_id), [
      'HARD_EVT_0001_ch115_box01', 'HARD_EVT_0002', 'hard_evt_0003_box02', 'HARD_EVT_0004_extra',
    ]);
  });

  test('verifyGateOutputs enforces slice bounds and per-source tiling', async () => {
    const OUTB = path.join(ROOT, 'out-bounds');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTB, '--chapters', 'chA']).status, 0);
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTB, chapter: 'chA' });
    const mk = () => JSON.parse(JSON.stringify(manifest));
    const tall = mk();
    tall.gated_events[0].height_px = 4999;
    await assert.rejects(
      () => verifyGateOutputs({ outDir: OUTB, chapter: 'chA', manifest: tall, chunkSize: 24, minDim: 150, maxHeight: 4200 }),
      /height_px/,
    );
    const narrow = mk();
    narrow.gated_events[0].width_px = 90;
    await assert.rejects(
      () => verifyGateOutputs({ outDir: OUTB, chapter: 'chA', manifest: narrow, chunkSize: 24, minDim: 150, maxHeight: 4200 }),
      /width_px .* < min_dim/,
    );
    const gap = mk();
    gap.gated_events[3].y_start += 7;
    await assert.rejects(
      () => verifyGateOutputs({ outDir: OUTB, chapter: 'chA', manifest: gap, chunkSize: 24, minDim: 150, maxHeight: 4200 }),
      /between parts/,
    );
  });

  test('findPython falls through missing interpreters and rejects bad preferred cleanly', async () => {
    await assert.rejects(() => findPython('definitely-not-real-python-xyz'), /Preferred python/);
    const found = await findPython();
    assert.ok(found && typeof found.exe === 'string', 'default python resolution works');
  });
});

// ---------------------------------------------------------------- queue state machine
describe('queue state machine guards', () => {
  test('illegal transitions are rejected', () => {
    assert.throws(() => assertTransition(S.QUEUED, S.VERIFIED_LOCKED), /illegal transition/);
    assert.throws(() => assertTransition(S.SLICE_GATED, S.WIKI_PUBLISHED), /illegal transition/);
    assert.throws(() => assertTransition(S.QUEUED, S.VALIDATION_FAILED), /illegal transition/);
  });

  test('VERIFIED_LOCKED is unreachable without a zero-error proof', async () => {
    await assert.rejects(() => setChapterState(OUT, 'chA', S.VERIFIED_LOCKED, {}), /no validation proof/);
    await assert.rejects(
      () => setChapterState(OUT, 'chA', S.VERIFIED_LOCKED, { proof: { hard_errors: 2, ledger_path: 'x' } }),
      /must be exactly 0/,
    );
    await assert.rejects(
      () => setChapterState(OUT, 'chA', S.VERIFIED_LOCKED, { proof: { hard_errors: 0 } }),
      /ledger_path missing/,
    );
    await assert.rejects(
      () => setChapterState(OUT, 'chA', S.VERIFIED_LOCKED, { proof: { hard_errors: 0, ledger_path: 'chapters/chA/no_such_ledger.json' } }),
      /does not exist on disk/,
    );
  });

  test('queue writes are atomic: no temp files survive', async () => {
    await setChapterState(OUT, 'chA', S.INDEXED_COMPLETE, { reason: 'indexer done' });
    assert.deepEqual(fs.readdirSync(OUT).filter((f) => f.includes('.tmp-')), []);
    const q = await loadQueue(OUT);
    assert.equal(q.chapters.chA.state, S.INDEXED_COMPLETE);
    await setChapterState(OUT, 'chA', S.SLICE_GATED, { reason: 'rewind before fail-closed battery' });
  });
});

// ---------------------------------------------------------------- fail-closed battery
describe('merge-validate fail-closed battery', () => {
  test('torn/malformed chunk JSON becomes CHUNK_MALFORMED failure, not a crash', async () => {
    const events = validChAEvents(manifestIds(OUT, 'chA'));
    await writeChunks(OUT, 'chA', events);
    const dir = path.join(OUT, 'chapters', 'chA', 'chunks_out');
    await fsp.writeFile(path.join(dir, 'zz_torn.json'), '{"chapter": "chA", "events": [ { "gated_event_id":');
    const input = await buildValidationInput({ outDir: OUT, chapter: 'chA' });
    const entities = await loadEntities(ENTITIES_PATH);
    const rep = validateChapterInput({ chapter: 'chA', manifest: input.manifest, chunks: input.chunks, entities, continuity: null });
    assert.equal(rep.passed, false);
    assert.ok(rep.failureReasons.some((r) => r.includes('CHUNK_MALFORMED') && r.includes('zz_torn.json')));
    const res = await runMergeValidate({ outDir: OUT, chapter: 'chA', entitiesPath: ENTITIES_PATH, continuityPath: CONT_PATH });
    assert.equal(res.passed, false);
    assert.ok(fs.existsSync(path.join(OUT, 'chapters', 'chA', 'validation_report.json')), 'torn chunk must produce a report, never an exit-2 crash');
  });

  test('missing event coverage fails and marks VALIDATION_FAILED without bogus continuity config errors', async () => {
    const report = await validateExpectFail((events) => { events.pop(); }, 'COVERAGE_MISSING');
    assert.ok(
      !report.failure_reasons.some((r) => r.includes('CONTINUITY_CONFIG')),
      'missing chunk events must not surface as CONTINUITY_CONFIG: ' + JSON.stringify(report.failure_reasons),
    );
  });

  test('extra unknown event coverage fails', async () => {
    await validateExpectFail((events) => {
      events.push({ gated_event_id: 'GATED_EVT_9999' });
    }, 'COVERAGE_EXTRA');
  });

  test('null speaker fails closed', async () => {
    await validateExpectFail((events) => { events[0].track_b_said.utterances[0].speaker = null; }, 'SPEAKER_MISSING');
  });

  test('scanlation watermark in dialogue fails closed', async () => {
    await validateExpectFail((events) => {
      events[0].track_b_said.utterances[0].verbatim_text = 'Join Our Discord @SURASCANS.COM Asura.gg/discord for the next drop!';
    }, 'WATERMARK_TEXT');
  });

  test('watermark noted in literal_action is a once-per-event warning, even on silent panels', async () => {
    const rep = await pureValidate((events) => {
      events[2].track_a_happening.literal_action = 'Kaien rides the ridge; the scanlation crew left an Asura.gg banner in the corner.';
    });
    assert.equal(rep.passed, true, JSON.stringify(rep.failureReasons));
    assert.equal(rep.warnings.filter((x) => x.code === 'WATERMARK_IN_ACTION').length, 1);
  });

  test('duplicate appearances/mentions dedupe after alias resolution', async () => {
    const rep = await pureValidate((events) => {
      events[0].track_a_happening.appears_in = ['Balzak', 'Kaien_Balzak', 'Duke Balzak', 'Fenris_Greatsword'];
      events[0].track_b_said.utterances[0].mentioned_entities = ['Perdium_Fortress', 'Perdium_Fortress'];
    });
    assert.equal(rep.passed, true, JSON.stringify(rep.failureReasons));
    assert.deepEqual(rep.resolvedEvents[0].track_a_happening.appears_in, ['Kaien_Balzak', 'Fenris_Greatsword']);
    assert.deepEqual(rep.resolvedEvents[0].track_b_said.utterances[0].mentioned_entities, ['Perdium_Fortress']);
  });

  test('Track A OCR fallback status is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.status = 'AUTO_INDEXED_LITERAL'; });
    assert.equal(rep.passed, false);
    assert.ok(rep.failureReasons.some((r) => r.includes('TRACK_A_STATUS')));
  });

  test('boilerplate template literal_action is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.literal_action = 'Dialogue HARD panel (900x12000)'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('TRACK_A_BOILERPLATE')));
  });

  test('silent physical action boilerplate template literal_action is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.literal_action = 'Silent physical action HARD panel (1532×4850px, CONNECTED_H_SPLIT).'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('TRACK_A_BOILERPLATE')));
  });

  test('too-short literal_action is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.literal_action = 'punch'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('TRACK_A_ACTION')));
  });

  test('unknown entity id is rejected; only Unidentified_* may be unlisted', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.appears_in.push('Balzzak_Typo'); });
    assert.ok(rep.failureReasons.some((r) => r.includes('ENTITY_UNKNOWN') && r.includes('Balzzak_Typo')));
  });

  test('non-diegetic Narrator cannot appear in a panel', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.appears_in.push('Narrator'); });
    assert.ok(rep.failureReasons.some((r) => r.includes('ENTITY_NON_DIEGETIC')));
  });

  test('invalid delivery is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_b_said.utterances[0].delivery = 'yelling'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('DELIVERY_INVALID')));
  });

  test('Track B OCR_EXTRACTED is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_b_said.status = 'OCR_EXTRACTED'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('TRACK_B_STATUS') && r.includes('OCR fallback')));
  });

  test('OCR-corrupt token is rejected; genuine typo with source_typo_verified passes', async () => {
    const bad = await pureValidate((events) => { events[0].track_b_said.utterances[0].verbatim_text = 'The 5WOZP guards F0Rces march K/LL/N style.'; });
    assert.ok(bad.failureReasons.some((r) => r.includes('OCR_GARBAGE')));

    const ok = await pureValidate((events) => {
      events[0].track_b_said.utterances[0].verbatim_text = 'You WAS BEEN warned, stranger.';
      events[0].track_b_said.utterances[0].source_typo_verified = true;
    });
    assert.equal(ok.passed, true, 'source_typo_verified must excuse genuine scanlation typos: ' + JSON.stringify(ok.failureReasons));
    assert.equal(ok.hardErrors.length, 0);
  });

  test('SILENT status with utterances is rejected', async () => {
    const rep = await pureValidate((events) => { events[2].track_b_said.utterances = [{ speaker: 'Kaien_Balzak', delivery: 'speech', verbatim_text: 'I should not be talking here.' }]; });
    assert.ok(rep.failureReasons.some((r) => r.includes('SILENT_WITH_UTTERANCES')));
  });

  test('empty verbatim_text is rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_b_said.utterances[0].verbatim_text = '   '; });
    assert.ok(rep.failureReasons.some((r) => r.includes('TEXT_MISSING')));
  });

  test('unknown mentioned entity and non-diegetic mention are rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_b_said.utterances[0].mentioned_entities.push('Mermaid_Queen'); });
    assert.ok(rep.failureReasons.some((r) => r.includes('MENTION_UNKNOWN')));
    const rep2 = await pureValidate((events) => { events[0].track_b_said.utterances[0].mentioned_entities.push('Narrator'); });
    assert.ok(rep2.failureReasons.some((r) => r.includes('MENTION_NON_DIEGETIC')));
  });

  test('a weapon cannot speak (taxonomy)', async () => {
    const rep = await pureValidate((events) => { events[0].track_b_said.utterances[0].speaker = 'Fenris_Greatsword'; });
    assert.ok(rep.failureReasons.some((r) => r.includes('SPEAKER_NOT_CHARACTER')));
  });

  test('malformed state commit and POV records are rejected', async () => {
    const rep = await pureValidate((events) => { events[0].track_a_happening.state_commits = [{ entity_id: 'Kaien_Balzak', state_key: 'helmet' }]; });
    assert.ok(rep.failureReasons.some((r) => r.includes('STATE_COMMIT_INVALID')));
    const rep2 = await pureValidate((events) => {
      events[0].track_a_happening.pov_appearances = [{ entity_id: 'Kaien_Balzak', costume_state: 'helmet_on', pov_angle: 'front', action_or_expression: 'x' }];
    });
    assert.ok(rep2.failureReasons.some((r) => r.includes('POV_INVALID')));
    const rep3 = await pureValidate((events) => {
      events[0].track_a_happening.pov_appearances = [{ entity_id: 'Fenris_Greatsword', costume_state: 'steel', shot_scale: 'close', pov_angle: 'front', action_or_expression: 'glinting' }];
    });
    assert.ok(rep3.failureReasons.some((r) => r.includes('POV_ENTITY_NOT_CHARACTER')));
  });

  test('duplicate chunk_id across files and duplicated event coverage are hard errors', async () => {
    const events = validChAEvents(manifestIds(OUT, 'chA'));
    await writeChunks(OUT, 'chA', events);
    const dir = path.join(OUT, 'chapters', 'chA', 'chunks_out');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    const second = readJsonStrict(path.join(dir, files[1]));
    second.chunk_id = 'chunk_01';
    second.events.push(JSON.parse(JSON.stringify(events[0])));
    await fsp.writeFile(path.join(dir, files[1]), JSON.stringify(second));
    const input = await buildValidationInput({ outDir: OUT, chapter: 'chA' });
    const entities = await loadEntities(ENTITIES_PATH);
    const rep = validateChapterInput({ chapter: 'chA', manifest: input.manifest, chunks: input.chunks, entities, continuity: null });
    assert.ok(rep.failureReasons.some((r) => r.includes('CHUNK_ID_DUP')));
    assert.ok(rep.failureReasons.some((r) => r.includes('COVERAGE_DUPLICATE') && r.includes(ids0(events))));
    function ids0(evts) { return evts[0].gated_event_id; }
  });

  test('continuity config errors land in the report instead of crashing', async () => {
    const rep = await pureValidate(() => {}, { rules: [{ type: 'no_such_rule' }] });
    assert.equal(rep.passed, false);
    assert.ok(rep.failureReasons.some((r) => r.includes('CONTINUITY_CONFIG')));
  });

  test('clean ledger PASSES: VERIFIED_LOCKED with proof, verified ledger, stale report removed', async () => {
    await writeChunks(OUT, 'chA', validChAEvents(manifestIds(OUT, 'chA')));
    const res = await runMergeValidate({ outDir: OUT, chapter: 'chA', entitiesPath: ENTITIES_PATH, continuityPath: CONT_PATH });
    assert.equal(
      res.passed,
      true,
      'clean ledger must pass: ' + JSON.stringify(res.report ? res.report.failureReasons : [], null, 2),
    );
    const ledger = readJsonStrict(path.join(OUT, 'chapters', 'chA', 'chapter_verified_ledger.json'));
    assert.equal(ledger.hard_errors, 0);
    assert.ok(!fs.existsSync(path.join(OUT, 'chapters', 'chA', 'validation_report.json')), 'stale fail report must be removed on pass');
    const q = await loadQueue(OUT);
    assert.equal(q.chapters.chA.state, S.VERIFIED_LOCKED);
    assert.equal(q.chapters.chA.proof.hard_errors, 0);
    assert.deepEqual(q.chapters.chA.failure_reasons, [], 'failure_reasons must clear when leaving VALIDATION_FAILED');
    assert.deepEqual(q.chapters.chA.failing_events, {}, 'failing_events must clear when leaving VALIDATION_FAILED');
    // alias resolution in the canonical ledger
    assert.deepEqual(ledger.events[0].track_a_happening.appears_in, ['Kaien_Balzak', 'Fenris_Greatsword']);
    assert.equal(ledger.events[0].track_b_said.utterances[0].speaker, 'Kaien_Balzak');
  });

  test('locked chapters are immutable', async () => {
    await assert.rejects(
      () => runMergeValidate({ outDir: OUT, chapter: 'chA', entitiesPath: ENTITIES_PATH, continuityPath: CONT_PATH }),
      /immutable/,
    );
    await assert.rejects(
      () => setChapterState(OUT, 'chA', S.VALIDATION_FAILED, { failureReasons: ['x'] }),
      /illegal transition/,
    );
  });
});

// ---------------------------------------------------------------- continuity engine
describe('continuity engine (declarative rules)', () => {
  const helmetRule = { type: 'forbidden_state_before_event', entity_id: 'Kaien_Balzak', state_key: 'helmet', forbidden_value: 'off', trigger: { state_key: 'helmet', value: 'dropping' } };

  function fakeEvent(id, commits, povs, appears) {
    return {
      gated_event_id: id,
      track_a_happening: { appears_in: appears ?? [], state_commits: commits ?? [], pov_appearances: povs ?? [] },
      track_b_said: { status: 'SILENT_ACTION_VERIFIED', utterances: [] },
    };
  }

  test('helmet=off before any helmet=dropping commit is a violation', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const events = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'off' }]),
      fakeEvent('GATED_EVT_0002', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'dropping' }]),
    ];
    const v = runContinuity(events, { rules: [helmetRule] }, entities);
    assert.equal(v.length, 1);
    assert.match(v[0].detail, /helmet=off/);
    assert.equal(v[0].event_id, 'GATED_EVT_0001');
  });

  test('POV costume_state evidence (helmet_off) triggers the same rule', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const events = [
      fakeEvent('GATED_EVT_0001', [], [{ entity_id: 'Kaien_Balzak', costume_state: 'helmet_off' }]),
      fakeEvent('GATED_EVT_0002', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'dropping' }]),
    ];
    const v = runContinuity(events, { rules: [helmetRule] }, entities);
    assert.equal(v.length, 1, 'unhelmeted POV 28 panels early must be caught');
  });

  test('chapter carryover via initial_states excuses the forbidden state', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const events = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'off' }]),
      fakeEvent('GATED_EVT_0002', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'dropping' }]),
    ];
    const rules = { rules: [helmetRule], initial_states: { Kaien_Balzak: { helmet: 'off' } } };
    assert.equal(runContinuity(events, rules, entities).length, 0);
  });

  test('compliant sequence passes: dropping commit then off evidence', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const events = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'on' }]),
      fakeEvent('GATED_EVT_0002', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'dropping' }]),
      fakeEvent('GATED_EVT_0003', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'off' }]),
    ];
    assert.equal(runContinuity(events, { rules: [helmetRule] }, entities).length, 0);
  });

  test('forbidden_entity_in_chapter_range: appearance without entry commit is a violation; with entry commit it passes', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const rule = { type: 'forbidden_entity_in_chapter_range', entity_id: 'Gordon_Vane', range: ['GATED_EVT_0001', 'GATED_EVT_0003'], entry_requires: 'state_commit' };
    const noEntry = [
      fakeEvent('GATED_EVT_0001', [], [], ['Gordon_Vane']),
      fakeEvent('GATED_EVT_0002'),
      fakeEvent('GATED_EVT_0003'),
    ];
    assert.equal(runContinuity(noEntry, { rules: [rule] }, entities).length, 1);
    const withEntry = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Gordon_Vane', state_key: 'presence', state_value: 'entered' }], [], ['Gordon_Vane']),
      fakeEvent('GATED_EVT_0002'),
      fakeEvent('GATED_EVT_0003'),
    ];
    assert.equal(runContinuity(withEntry, { rules: [rule] }, entities).length, 0);
  });

  test('entry commit BEFORE the forbidden span does not authorize an in-range appearance', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const rule = { type: 'forbidden_entity_in_chapter_range', entity_id: 'Gordon_Vane', range: ['GATED_EVT_0002', 'GATED_EVT_0004'], entry_requires: 'state_commit' };
    const preRange = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Gordon_Vane', state_key: 'presence', state_value: 'entered' }]),
      fakeEvent('GATED_EVT_0002'),
      fakeEvent('GATED_EVT_0003', [], [], ['Gordon_Vane']),
      fakeEvent('GATED_EVT_0004'),
    ];
    assert.equal(runContinuity(preRange, { rules: [rule] }, entities).length, 1);
    const inRange = [
      fakeEvent('GATED_EVT_0001', [{ entity_id: 'Gordon_Vane', state_key: 'presence', state_value: 'entered' }]),
      fakeEvent('GATED_EVT_0002'),
      fakeEvent('GATED_EVT_0003', [{ entity_id: 'Gordon_Vane', state_key: 'presence', state_value: 'entered' }], [], ['Gordon_Vane']),
      fakeEvent('GATED_EVT_0004'),
    ];
    assert.equal(runContinuity(inRange, { rules: [rule] }, entities).length, 0);
  });

  test('initial_states carrying the trigger value arms the rule from panel one', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    const rule = { type: 'forbidden_state_before_event', entity_id: 'Kaien_Balzak', state_key: 'helmet', forbidden_value: 'off', trigger: { state_key: 'helmet', value: 'dropping' } };
    const events = [fakeEvent('GATED_EVT_0001', [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'off' }])];
    assert.equal(runContinuity(events, { rules: [rule] }, entities).length, 1);
    const armed = { rules: [rule], initial_states: { Kaien_Balzak: { helmet: 'dropping' } } };
    assert.equal(runContinuity(events, armed, entities).length, 0);
  });

  test('unknown entry_requires values fail loudly', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    assert.throws(
      () => runContinuity([], { rules: [{ type: 'forbidden_entity_in_chapter_range', entity_id: 'Gordon_Vane', range: ['GATED_EVT_0001', 'GATED_EVT_0001'], entry_requires: 'vibes' }] }, entities),
      ContinuityConfigError,
    );
  });

  test('misconfigured rules fail loudly with ContinuityConfigError', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    assert.throws(() => runContinuity([], { rules: [{ type: 'no_such_rule' }] }, entities), ContinuityConfigError);
    assert.throws(
      () => runContinuity([], { rules: [{ type: 'forbidden_entity_in_chapter_range', entity_id: 'Gordon_Vane', range: ['NOPE', 'ALSO_NOPE'] }] }, entities),
      ContinuityConfigError,
    );
    assert.throws(
      () => runContinuity([], { rules: [], initial_states: { Ghost_Unknown: { helmet: 'off' } } }, entities),
      ContinuityConfigError,
    );
  });
});

// ---------------------------------------------------------------- entities registry
describe('entities registry guards', () => {
  test('duplicate alias across entities fails loudly', async () => {
    const p = path.join(ROOT, 'bad-entities-alias.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 'canonical-entities/1', entities: [
      { id: 'A_Character', type: 'character', aliases: ['Stripes'] },
      { id: 'B_Character', type: 'character', aliases: ['Stripes'] },
    ] }));
    await assert.rejects(() => loadEntities(p), EntitiesError);
  });

  test('unknown entity type fails loudly', async () => {
    const p = path.join(ROOT, 'bad-entities-type.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 'canonical-entities/1', entities: [
      { id: 'Odd_Thing', type: 'spaceship' },
    ] }));
    await assert.rejects(() => loadEntities(p), EntitiesError);
  });

  test('declaring Narrator as a canonical entity fails loudly', async () => {
    const p = path.join(ROOT, 'bad-entities-narrator.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 'canonical-entities/1', entities: [
      { id: 'Narrator', type: 'non_diegetic' },
    ] }));
    await assert.rejects(() => loadEntities(p), /non-diegetic slot/);
  });

  test('aliases resolve canonically; specials and Unidentified_* pass through', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    assert.equal(entities.resolve('Balzak').id, 'Kaien_Balzak');
    assert.equal(entities.resolve('Zwaldter_Perdium').id, 'Count_Zwalter_Perdium');
    assert.equal(entities.resolve('Gordon').id, 'Gordon_Vane');
    assert.equal(entities.resolve('Unidentified_Mystery_Man').special, 'unidentified');
    assert.equal(entities.resolve('Narrator').special, 'narrator');
    assert.equal(entities.resolve('Offscreen_Voice').special, 'offscreen');
    assert.equal(entities.resolve('Who_Even_Is_This'), null);
  });

  test('unsafe entity ids are rejected (path traversal, colons, digits, spaces)', async () => {
    for (const bad of ['../pwn', 'Unidentified_../../pwn', 'Bad:Name', '9Lead', 'has space']) {
      const safe = bad.replace(/[^a-z0-9]/gi, '_');
      const p = path.join(ROOT, 'bad-id-' + safe + '.json');
      fs.writeFileSync(p, JSON.stringify({ schema: 'canonical-entities/1', entities: [{ id: bad, type: 'character' }] }));
      await assert.rejects(() => loadEntities(p), EntitiesError, 'expected rejection for id ' + bad);
    }
  });

  test('aliases cannot shadow non-diegetic slots or Unidentified_*', async () => {
    const p1 = path.join(ROOT, 'bad-alias-narrator.json');
    fs.writeFileSync(p1, JSON.stringify({ schema: 'canonical-entities/1', entities: [{ id: 'Some_Character', type: 'character', aliases: ['Narrator'] }] }));
    await assert.rejects(() => loadEntities(p1), EntitiesError);
    const p2 = path.join(ROOT, 'bad-alias-uni.json');
    fs.writeFileSync(p2, JSON.stringify({ schema: 'canonical-entities/1', entities: [{ id: 'Some_Character', type: 'character', aliases: ['Unidentified_Ghost'] }] }));
    await assert.rejects(() => loadEntities(p2), EntitiesError);
  });

  test('case-insensitive duplicate ids rejected; lookups canonicalize casing', async () => {
    const p = path.join(ROOT, 'bad-entities-case.json');
    fs.writeFileSync(p, JSON.stringify({ schema: 'canonical-entities/1', entities: [
      { id: 'Kaien_Balzak', type: 'character' },
      { id: 'kaien_balzak', type: 'character' },
    ] }));
    await assert.rejects(() => loadEntities(p), EntitiesError);
    const entities = await loadEntities(ENTITIES_PATH);
    assert.equal(entities.resolve('kaien_balzak').id, 'Kaien_Balzak');
  });

  test('unsafe unlisted Unidentified_* ids do not resolve', async () => {
    const entities = await loadEntities(ENTITIES_PATH);
    assert.equal(entities.resolve('Unidentified_../../pwn'), null);
    assert.equal(entities.resolve('Unidentified_Café'), null);
    assert.ok(entities.resolve('Unidentified_Courier'));
    assert.ok(entities.resolve('Unidentified_Guard_B'));
  });
});

// ---------------------------------------------------------------- OCR garbage detector
describe('OCR garbage detector', () => {
  test('flags corrupt tokens and passes clean text', () => {
    assert.ok(detectOcrGarbage('The 5WOZP squad charges').some((g) => g.token === '5WOZP'));
    assert.ok(detectOcrGarbage('F0Rces gather at dawn').some((g) => g.token === 'F0Rces'));
    assert.ok(detectOcrGarbage('K/LL/N them all').some((g) => g.token === 'K/LL/N'));
    assert.ok(detectOcrGarbage('A very Ødd request').length > 0);
    assert.deepEqual(detectOcrGarbage('Plan B2 costs 5 gold in the 2nd market.'), []);
  });

  test('comic ordinals/units and slash compounds are clean', () => {
    assert.deepEqual(detectOcrGarbage('The 1ST 2ND 3RD 4TH waves covered 10KM with 100HP left.'), []);
    assert.deepEqual(detectOcrGarbage('Choose: AND/OR, YES/NO, LIFE/DEATH.'), []);
    assert.deepEqual(detectOcrGarbage('The price is $100 at gate 5.'), []);
  });

  test('multi-digit embedded and glyph-glued garbage is caught', () => {
    for (const tok of ['BL00D', 'F00L', 'TR00PS', '5word', 'HELL0', 'K|LL', '$WORD', 'K/LL/N']) {
      assert.ok(detectOcrGarbage(tok).length > 0, 'expected OCR garbage flag for ' + tok);
    }
  });
});

describe('watermark detector', () => {
  test('normal English "discord" never false-positives', () => {
    assert.deepEqual(findWatermarks('The court fell into a discordant murmur.'), []);
    assert.deepEqual(findWatermarks('They argued in Discord for hours.'), []);
  });

  test('group names, promo phrases, invites and scanlation domains are caught', () => {
    assert.ok(findWatermarks('Scan by Asura Scans').some((x) => x.label === 'asura scans'));
    assert.ok(findWatermarks('Join Our Discord for early drops').some((x) => x.label === 'join our discord'));
    assert.ok(findWatermarks('typeset by Reaper Scans').length > 0);
    assert.ok(findWatermarks('chat at discord.gg/xyz').length > 0);
    assert.ok(findWatermarks('mirror at some-group.net').length > 0);
    assert.ok(findWatermarks('m7med was here').length > 0);
  });
});

// ---------------------------------------------------------------- wiki build
describe('wiki build: refusal, taxonomy, separation, story guide, POV atlas', () => {
  test('refuses to compile while a requested chapter is not VERIFIED_LOCKED', async () => {
    await assert.rejects(
      () => runWikiBuild({ outDir: OUT, entitiesPath: ENTITIES_PATH, chapters: ['chA', 'chB'] }),
      /VERIFIED_LOCKED/,
    );
  });

  test('--allow-partial visibly stamps UNVERIFIED_EXCLUDED and contributes zero data', async () => {
    const res = await runWikiBuild({ outDir: OUT, entitiesPath: ENTITIES_PATH, chapters: ['chA', 'chB'], allowPartial: true });
    assert.deepEqual(res.excluded.map((e) => e.chapter), ['chB']);
    const report = readJsonStrict(path.join(OUT, 'wiki_v2', 'build_report.json'));
    assert.equal(report.chapters_excluded[0].status, 'UNVERIFIED_EXCLUDED');
    const guide = readJsonStrict(path.join(OUT, 'wiki_v2', 'STORY_GUIDE.json'));
    assert.deepEqual(guide.chapters_included, ['chA']);
    assert.equal(guide.chapters_excluded[0].status, 'UNVERIFIED_EXCLUDED');
    const chBPage = fs.readFileSync(path.join(OUT, 'wiki_v2', 'chapters', 'chB.md'), 'utf8');
    assert.match(chBPage, /UNVERIFIED_EXCLUDED/);
  });

  test('verifying chB unblocks a full build', async () => {
    await writeChunks(OUT, 'chB', validChBEvents(manifestIds(OUT, 'chB')));
    const res = await runMergeValidate({ outDir: OUT, chapter: 'chB', entitiesPath: ENTITIES_PATH });
    assert.equal(res.passed, true, JSON.stringify(res.report ? res.report.failureReasons : []));
    const full = await runWikiBuild({ outDir: OUT, entitiesPath: ENTITIES_PATH, chapters: ['chA', 'chB'] });
    assert.deepEqual(full.included, ['chA', 'chB']);
    assert.deepEqual(full.excluded, []);
  });

  test('strict taxonomy buckets; no non-diegetic pages; zero alias/duplicate pages', () => {
    const wiki = path.join(OUT, 'wiki_v2');
    const mustExist = [
      'characters/Kaien_Balzak.md',
      'characters/Ghislain_Adenido.md',
      'characters/Gordon_Vane.md',
      'characters/Count_Zwalter_Perdium.md',
      'weapons/Fenris_Greatsword.md',
      'weapons/Balzak_Longsword.md',
      'locations/Perdium_Fortress.md',
      'factions/White_Cross_Order.md',
      'abilities/Aura_Step.md',
      'unidentified/Unidentified_Courier.md',
      'chapters/chA.md',
      'chapters/chB.md',
    ];
    for (const rel of mustExist) {
      assert.ok(fs.existsSync(path.join(wiki, rel)), 'missing page: ' + rel);
    }
    const mustNotExist = [
      'characters/Fenris_Greatsword.md',
      'characters/Perdium_Fortress.md',
      'characters/White_Cross_Order.md',
      'characters/Narrator.md',
      'weapons/Kaien_Balzak.md',
    ];
    for (const rel of mustNotExist) {
      assert.ok(!fs.existsSync(path.join(wiki, rel)), 'mis-bucketed page exists: ' + rel);
    }
    const all = listFilesRecursive(wiki).map((p) => path.basename(p));
    for (const banned of ['Narrator.md', 'Offscreen_Voice.md', 'Balzak.md', 'Duke Balzak.md', 'Gordon.md', 'Zwaldter_Perdium.md', 'Zwaldter.md', 'Fenris.md']) {
      assert.ok(!all.includes(banned), 'duplicate alias page leaked: ' + banned);
    }
  });

  test('mention-vs-speech-vs-appearance regression (ch115#0031 class) is fixed', () => {
    const page = fs.readFileSync(path.join(OUT, 'wiki_v2', 'characters', 'Kaien_Balzak.md'), 'utf8');
    const appearances = sectionOf(page, '## Visual Appearances');
    const spoken = sectionOf(page, '## Verified Verbatim Lines Spoken');
    const mentioned = sectionOf(page, '## Mentioned By Others');

    assert.match(appearances, /First Visual Appearance:\*\* chA · GATED_EVT_0001/);
    assert.match(appearances, /Latest Visual Appearance:\*\* chA · GATED_EVT_0005/);
    assert.doesNotMatch(appearances, /GATED_EVT_0002/, 'a narration mention must NOT become a visual appearance');

    assert.match(spoken, /The road to Perdium Fortress is quiet/);
    assert.doesNotMatch(spoken, /map folded inside the letter/, 'a narration line must NOT be attributed as Balzak speech');
    assert.doesNotMatch(spoken, /Narrator/);

    assert.match(mentioned, /Narrator\*\* — chA · GATED_EVT_0002/);
    assert.match(mentioned, /map folded inside the letter/);
    assert.match(mentioned, /Ghislain_Adenido\*\* — chA · GATED_EVT_0004/);
    assert.match(mentioned, /Gordon_Vane\*\* — chA · GATED_EVT_0005/);
  });

  test('alias mentions resolve to the single canonical page (no Zwaldter duplicate)', () => {
    const page = fs.readFileSync(path.join(OUT, 'wiki_v2', 'characters', 'Count_Zwalter_Perdium.md'), 'utf8');
    const mentioned = sectionOf(page, '## Mentioned By Others');
    assert.match(mentioned, /Ghislain_Adenido\*\* — chB · GATED_EVT_0001/);
    assert.match(mentioned, /Zwaldter_Perdium still thinks the pass is safe/);
  });

  test('STORY_GUIDE.json carries the ordered cross-chapter timeline with verified data', () => {
    const guide = readJsonStrict(path.join(OUT, 'wiki_v2', 'STORY_GUIDE.json'));
    assert.equal(guide.beat_count, 7);
    assert.deepEqual(guide.chapters_included, ['chA', 'chB']);
    assert.equal(guide.chapters_excluded.length, 0);

    const beat1 = guide.timeline[0];
    assert.equal(beat1.visual_action.status, 'VLM_SIGHTED_VERIFIED');
    assert.deepEqual(beat1.state_commits, [{ entity_id: 'Kaien_Balzak', state_key: 'helmet', state_value: 'on' }]);
    assert.equal(beat1.dialogue[0].speaker, 'Kaien_Balzak');

    const beat2 = guide.timeline[1];
    assert.equal(beat2.dialogue[0].speaker, 'Narrator');
    assert.ok(beat2.dialogue[0].mentioned_entities.includes('Kaien_Balzak'));
    assert.ok(!beat2.visual_action.appears_in.includes('Kaien_Balzak'));
    assert.match(beat2.panel_image, /GATED_EVT_0002/);

    assert.ok(fs.existsSync(path.join(OUT, guide.timeline[6].panel_image)), 'guide panel paths must point at real gated files');
  });

  test('POV_ATLAS_INDEX.json groups real crops by costume_state -> pov_angle -> shot_scale', () => {
    const atlas = readJsonStrict(path.join(OUT, 'wiki_v2', 'POV_ATLAS_INDEX.json'));
    const balzak = atlas.characters.Kaien_Balzak;
    const entry = balzak.costume_states.helmet_on.pov_angles.front.shot_scales.medium[0];
    assert.equal(entry.chapter, 'chA');
    assert.equal(entry.gated_event_id, 'GATED_EVT_0001');
    assert.ok(fs.existsSync(path.join(OUT, entry.panel_image)), 'POV atlas must point at real gated crops');
    assert.equal(balzak.costume_states.helmet_off.pov_angles.three_quarter.shot_scales.close.length, 1);
    assert.ok(atlas.characters.Unidentified_Courier, 'Unidentified_* POV refs are kept');
    assert.ok(atlas.characters.Gordon_Vane.costume_states.merc_armor);
  });

  test('queue advances included chapters to WIKI_PUBLISHED', async () => {
    const q = await loadQueue(OUT);
    assert.equal(q.chapters.chA.state, S.WIKI_PUBLISHED);
    assert.equal(q.chapters.chB.state, S.WIKI_PUBLISHED);
  });

  test('Offscreen_Voice is a valid speaker slot and never becomes a page', async () => {
    const ledger = readJsonStrict(path.join(OUT, 'chapters', 'chB', 'chapter_verified_ledger.json'));
    const evt2 = ledger.events[1];
    assert.ok(evt2.track_b_said.utterances.some((u) => u.speaker === 'Offscreen_Voice'), 'Offscreen_Voice line must survive validation into the ledger');
    const aura = fs.readFileSync(path.join(OUT, 'wiki_v2', 'abilities', 'Aura_Step.md'), 'utf8');
    assert.ok(
      sectionOf(aura, '## Mentioned By Others').includes('Offscreen_Voice** — chB · GATED_EVT_0002'),
      'Aura_Step mentions must attribute the Offscreen_Voice line: ' + sectionOf(aura, '## Mentioned By Others'),
    );
    const all = listFilesRecursive(path.join(OUT, 'wiki_v2')).map((p) => path.basename(p));
    assert.ok(!all.includes('Offscreen_Voice.md'), 'non-diegetic slot must never become a page');
  });

  test('duplicate --chapters args are deduped', async () => {
    const res = await runWikiBuild({ outDir: OUT, entitiesPath: ENTITIES_PATH, chapters: ['chB', 'chB'] });
    assert.deepEqual(res.included, ['chB']);
    const report = readJsonStrict(path.join(OUT, 'wiki_v2', 'build_report.json'));
    assert.deepEqual(report.chapters_requested, ['chB']);
  });
});

// ---------------------------------------------------------------- CLI end-to-end
describe('cli end-to-end: fail -> fix -> lock -> publish with correct exit codes', () => {
  const OUTC = path.join(ROOT, 'out-cli');

  test('full resume arc through the CLI', async () => {
    let r = runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTC, '--chapters', 'chA']);
    assert.equal(r.status, 0, r.stderr);

    r = runCli(['queue', 'status', '--out-dir', OUTC, '--json']);
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).chapters.chA.state, 'QUEUED');

    r = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTC, '--chapter', 'chA']);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /5 gated/);

    r = runCli(['queue', 'mark', '--out-dir', OUTC, '--chapter', 'chA', '--state', 'INDEXED_COMPLETE']);
    assert.equal(r.status, 0, r.stderr);

    const bad = validChAEvents(manifestIds(OUTC, 'chA'));
    bad.pop();
    await writeChunks(OUTC, 'chA', bad);

    r = runCli(['merge-validate', '--out-dir', OUTC, '--chapter', 'chA', '--entities', ENTITIES_PATH, '--continuity', CONT_PATH]);
    assert.equal(r.status, 1, 'merge-validate must exit 1 on failure');
    assert.match(r.stderr, /COVERAGE_MISSING/);
    assert.ok(fs.existsSync(path.join(OUTC, 'chapters', 'chA', 'validation_report.json')));

    r = runCli(['queue', 'status', '--out-dir', OUTC]);
    assert.equal(r.status, 0);
    assert.match(r.stdout, /VALIDATION_FAILED/);

    // re-slicing from VALIDATION_FAILED wipes stale indexing AND stale verdict artifacts
    r = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTC, '--chapter', 'chA']);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(OUTC, 'chapters', 'chA', 'validation_report.json')), 're-slice must clear the stale validation_report.json');

    await writeChunks(OUTC, 'chA', validChAEvents(manifestIds(OUTC, 'chA')));
    r = runCli(['merge-validate', '--out-dir', OUTC, '--chapter', 'chA', '--entities', ENTITIES_PATH, '--continuity', CONT_PATH]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(r.stdout, /VERIFIED_LOCKED/);

    r = runCli(['wiki-build', '--out-dir', OUTC, '--entities', ENTITIES_PATH, '--chapters', 'chA']);
    assert.equal(r.status, 0, r.stderr);

    r = runCli(['queue', 'status', '--out-dir', OUTC, '--json']);
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).chapters.chA.state, 'WIKI_PUBLISHED');
    assert.ok(fs.existsSync(path.join(OUTC, 'wiki_v2', 'STORY_GUIDE.json')));
    assert.ok(fs.existsSync(path.join(OUTC, 'wiki_v2', 'POV_ATLAS_INDEX.json')));
  });

  test('locked chapters refuse re-slicing; usage errors exit 2', () => {
    let r = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTC, '--chapter', 'chA']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /locked/);

    r = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTC, '--chapter', 'chA', '--chunk-size', 'abc']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /positive integer/);

    r = runCli(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTC, '--chapter', 'chA', '--chunk-size', '2.5']);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /positive integer/);

    r = runCli(['merge-validate', '--out-dir', OUTC]);
    assert.equal(r.status, 2);

    r = runCli(['no-such-command']);
    assert.equal(r.status, 2);
  });
});

// ---------------------------------------------------------------- perf
describe('perf: 900x19022 mega-strip', () => {
  test('slices in under 2 seconds with bounded, covering parts', async () => {
    const OUTP = path.join(ROOT, 'out-perf');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTP, '--chapters', 'chC']).status, 0);
    const t0 = Date.now();
    const { manifest } = await runSliceGate({ seriesDir: SERIES, outDir: OUTP, chapter: 'chC' });
    const elapsed = Date.now() - t0;
    console.log('perf: 900x19022 slice-gate took ' + elapsed + 'ms -> ' + manifest.gated_events.length + ' parts');
    assert.ok(elapsed < 2000, '900x19022 slice-gate must stay under 2s, took ' + elapsed + 'ms');
    assert.ok(manifest.gated_events.length >= 2, 'mega-strip must be split');
    let covered = 0;
    for (const ev of manifest.gated_events) {
      assert.ok(ev.height_px <= 4200, 'part exceeds max-height: ' + ev.height_px);
      assert.ok(ev.height_px >= 150, 'part below min-dim: ' + ev.height_px);
      covered += ev.height_px;
    }
    assert.equal(covered, 19022, 'parts must cover the full source height exactly');
  });
});

// ---------------------------------------------------------------- batch/link drop & resumable runner
describe('bulletproof drop-a-link & batch queue workflow', () => {
  function runCliAsync(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
    });
  }

  test('HTML parser extracts lazy/real strips and filters icons, avatars, ads, watermarks', () => {
    const html = `
      <html><body>
        <img src="/assets/favicon.ico">
        <img src="/static/site-logo.png" class="nav-logo">
        <img src="/uploads/avatar-user.jpg">
        <img src="/promo/ads-banner.png">
        <img src="/img/join-discord-watermark.png">
        <img src="/img/pixel.png" width="1" height="1">
        <img src="/img/loading-spinner.gif" data-src="/chapters/ch119/page_01.png">
        <img data-lazy-src="https://cdn.example.com/ch119/page_02.jpg?v=1&amp;t=2">
        <img src="/chapters/ch119/page_03.webp">
        <img src="/chapters/ch119/page_03.webp">
      </body></html>
    `;
    const urls = extractHtmlImageUrls(html, 'https://reader.example.com/series/ch119');
    assert.deepEqual(urls, [
      'https://reader.example.com/chapters/ch119/page_01.png',
      'https://cdn.example.com/ch119/page_02.jpg?v=1&t=2',
      'https://reader.example.com/chapters/ch119/page_03.webp',
    ]);
  });

  test('deriveChapterId is deterministic and produces valid CHAPTER_NAME_RE ids', () => {
    assert.equal(deriveChapterId('https://site.com/manga/chapter-119/'), 'ch119');
    assert.equal(deriveChapterId('https://site.com/read?ch=120'), 'ch120');
    assert.equal(deriveChapterId('https://site.com/series/ch121.5/view'), 'ch121_5');
    assert.equal(deriveChapterId('https://site.com/special-prologue'), 'chspecial-prologue');
    assert.equal(deriveChapterId(path.join(SERIES, 'chA'), 'local_dir'), 'chA');
  });

  test('queue.lock prevents overlapping runs and reclaims dead-PID & expired locks', async () => {
    const OUTL = path.join(ROOT, 'out-lock');
    const lock1 = await acquireQueueLock(OUTL);
    assert.ok(fs.existsSync(queueLockPath(OUTL)));

    // Overlapping run must be refused cleanly while live PID holds the lock.
    await assert.rejects(
      () => acquireQueueLock(OUTL),
      /queue is locked by pid/,
    );
    const cliBusy = await runCliAsync(['queue', 'drop', '--out-dir', OUTL, 'https://example.com/ch999']);
    assert.equal(cliBusy.status, 2);
    assert.match(cliBusy.stderr, /locked by pid/);

    await releaseQueueLock(OUTL, lock1);
    assert.ok(!fs.existsSync(queueLockPath(OUTL)));

    // Dead-PID stale lock must be reclaimed automatically.
    fs.writeFileSync(
      queueLockPath(OUTL),
      JSON.stringify({ pid: 99999999, started_at: new Date().toISOString(), host: os.hostname(), token: 'dead-1' }),
    );
    const lock2 = await acquireQueueLock(OUTL);
    assert.equal(lock2.pid, process.pid);
    await releaseQueueLock(OUTL, lock2);

    // Expired timestamp lock (even with live PID) must be reclaimed when older than staleMs.
    fs.writeFileSync(
      queueLockPath(OUTL),
      JSON.stringify({ pid: process.pid, started_at: new Date(Date.now() - 60_000).toISOString(), host: os.hostname(), token: 'old-1' }),
    );
    const lock3 = await acquireQueueLock(OUTL, { staleMs: 1000 });
    assert.equal(lock3.token !== 'old-1', true);
    await releaseQueueLock(OUTL, lock3);
  });

  test('mixed batch drop -> isolated run (HTML, 503-then-200, manifest, 404, local_dir) -> idempotent re-drop -> retry-failed', async () => {
    const OUTB = path.join(ROOT, 'out-batch');
    const png1 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    const png2 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0003.png'));

    // Also create a real JPEG fixture via Pillow to prove non-PNG conversion works end-to-end.
    const jpgPath = path.join(ROOT, 'batch-panel.jpg');
    const conv = spawnSync(
      pyTool.exe,
      [...pyTool.prefix, '-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "JPEG")',
       path.join(SERIES, 'chB', '01_derived_hards', 'HARD_EVT_0001.png'), jpgPath],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(conv.status, 0, conv.stderr);
    const jpg1 = fs.readFileSync(jpgPath);

    // Local dir fixture (with mixed PNG + JPG, no 01_derived_hards wrapper).
    const localSrcDir = path.join(ROOT, 'local-ch123');
    fs.mkdirSync(localSrcDir, { recursive: true });
    fs.writeFileSync(path.join(localSrcDir, '1.png'), png1);
    fs.writeFileSync(path.join(localSrcDir, '2.jpg'), jpg1);

    // State on the local HTTP server.
    let transientCalls = 0;
    let badLinkRecovered = false;
    const hitCounts = new Map();

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      hitCounts.set(urlPath, (hitCounts.get(urlPath) ?? 0) + 1);

      if (urlPath === '/series/chapter-119') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><body>
          <img src="/assets/logo.png">
          <img src="/assets/avatar-admin.jpg">
          <img data-src="/img/ch119_1.png">
          <img data-lazy-src="/img/ch119_2.jpg">
        </body></html>`);
        return;
      }
      if (urlPath === '/img/ch119_1.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png1);
        return;
      }
      if (urlPath === '/img/ch119_2.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(jpg1);
        return;
      }
      if (urlPath === '/series/chapter-120') {
        transientCalls += 1;
        if (transientCalls < 2) {
          res.writeHead(503, { 'content-type': 'text/plain' });
          res.end('Service Unavailable');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ images: ['/img/ch120_1.png'] }));
        return;
      }
      if (urlPath === '/img/ch120_1.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png2);
        return;
      }
      if (urlPath === '/series/chapter-121') {
        if (!badLinkRecovered) {
          res.writeHead(404, { 'content-type': 'text/plain' });
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png1);
        return;
      }
      res.writeHead(404);
      res.end('Not Found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const listTxt = path.join(ROOT, 'batch_list.txt');
      fs.writeFileSync(listTxt, [
        '# Batch drop list with comments, blank lines, and a duplicate',
        '',
        `${baseUrl}/series/chapter-119`,
        `${baseUrl}/series/chapter-119`,
        `ch120 ${baseUrl}/series/chapter-120`,
        `${baseUrl}/series/chapter-121`,
        localSrcDir,
      ].join('\n'), 'utf8');

      // (a) Drop mixed batch .txt list.
      const dropRes = await runCliAsync(['queue', 'drop', '--out-dir', OUTB, '--list', listTxt, '--json']);
      assert.equal(dropRes.status, 0, dropRes.stderr);
      const dropJson = JSON.parse(dropRes.stdout);
      assert.equal(dropJson.added.length, 4);
      assert.equal(dropJson.batch_dupes.length, 1);

      // Dry-run does not mutate or hit server.
      const dryRes = await runCliAsync(['queue', 'run', '--out-dir', OUTB, '--dry-run', '--json']);
      assert.equal(dryRes.status, 0, dryRes.stderr);
      const dryJson = JSON.parse(dryRes.stdout);
      assert.equal(dryJson.runnable.length, 4);
      assert.equal(hitCounts.size, 0, 'dry-run must not fetch URLs');

      // (b) Run queue with failure isolation.
      const runRes = await runCliAsync([
        'queue', 'run', '--out-dir', OUTB, '--max-retries', '3', '--retry-delay-ms', '20', '--concurrency', '2', '--json',
      ]);
      assert.equal(runRes.status, 1, 'exit code must be 1 when one item fails while others succeed');
      const runJson = JSON.parse(runRes.stdout);
      assert.equal(runJson.succeeded, 3);
      assert.equal(runJson.failed, 1);
      assert.ok(transientCalls >= 2, 'ch120 must retry transient 503 and succeed');

      const q1 = await loadQueue(OUTB);
      assert.equal(q1.chapters.ch119.state, S.SLICE_GATED);
      assert.equal(q1.chapters.ch120.state, S.SLICE_GATED);
      assert.equal(q1.chapters.ch121.state, S.DOWNLOAD_FAILED);
      assert.equal(q1.chapters.ch123.state, S.SLICE_GATED);
      assert.equal(q1.chapters.ch121.source.last_error.status_code, 404);
      assert.ok(q1.chapters.ch121.source.attempts >= 1);

      // Verify gated outputs & chunk plans + download_manifest.json with sha256.
      const m119 = readJsonStrict(path.join(OUTB, 'chapters', 'ch119', 'gated_manifest.json'));
      assert.equal(m119.gated_count, 2);
      assert.equal(m119.chunk_plans.length, 1);
      const dl119 = readJsonStrict(path.join(OUTB, 'chapters', 'ch119', 'download_manifest.json'));
      assert.equal(dl119.page_count, 2);
      assert.equal(dl119.pages[0].sha256, await sha256File(path.join(OUTB, 'chapters', 'ch119', dl119.pages[0].file)));

      // (c) Idempotent re-drop: never resets SLICE_GATED, DOWNLOAD_FAILED, or VERIFIED_LOCKED.
      // Lock ch120 to VERIFIED_LOCKED first to prove locked immutability on re-drop & retry-failed.
      await setChapterState(OUTB, 'ch120', S.INDEXED_COMPLETE);
      const ledger120 = path.join(OUTB, 'chapters', 'ch120', 'chapter_verified_ledger.json');
      fs.writeFileSync(ledger120, JSON.stringify({ schema: 'verified-ledger/1', chapter: 'ch120', events: [] }));
      await setChapterState(OUTB, 'ch120', S.VERIFIED_LOCKED, {
        proof: { hard_errors: 0, ledger_path: 'chapters/ch120/chapter_verified_ledger.json' },
      });

      const redrop = await runCliAsync(['queue', 'drop', '--out-dir', OUTB, '--list', listTxt, '--json']);
      assert.equal(redrop.status, 0, redrop.stderr);
      const redropJson = JSON.parse(redrop.stdout);
      assert.equal(redropJson.added.length, 0);
      assert.equal(redropJson.skipped_locked.length, 1);
      assert.equal(redropJson.skipped_existing.length, 3);

      // Re-running queue with nothing runnable skips gated/locked/failed items cleanly.
      const hitsBefore = hitCounts.get('/img/ch119_1.png') ?? 0;
      const noopRun = await runCliAsync(['queue', 'run', '--out-dir', OUTB, '--json']);
      assert.equal(noopRun.status, 0);
      assert.equal(JSON.parse(noopRun.stdout).processed, 0);
      assert.equal(hitCounts.get('/img/ch119_1.png'), hitsBefore, 'already-gated chapters must not be re-downloaded');

      // (d) Server recovers; queue retry-failed resets ONLY ch121, preserves failure history & never touches VERIFIED_LOCKED.
      badLinkRecovered = true;
      const retryRes = await runCliAsync(['queue', 'retry-failed', '--out-dir', OUTB, '--json']);
      assert.equal(retryRes.status, 0, retryRes.stderr);
      const retryJson = JSON.parse(retryRes.stdout);
      assert.deepEqual(retryJson.reset.map((r) => r.chapter), ['ch121']);

      const qAfterRetry = await loadQueue(OUTB);
      assert.equal(qAfterRetry.chapters.ch121.state, S.QUEUED);
      assert.equal(qAfterRetry.chapters.ch121.error_history.length, 1);
      assert.equal(qAfterRetry.chapters.ch120.state, S.VERIFIED_LOCKED);

      const run2 = await runCliAsync(['queue', 'run', '--out-dir', OUTB, '--retry-delay-ms', '20', '--json']);
      assert.equal(run2.status, 0, run2.stderr + run2.stdout);
      const run2Json = JSON.parse(run2.stdout);
      assert.equal(run2Json.succeeded, 1);
      assert.equal(run2Json.failed, 0);
      const qFinal = await loadQueue(OUTB);
      assert.equal(qFinal.chapters.ch121.state, S.SLICE_GATED);
      assert.equal(qFinal.chapters.ch120.state, S.VERIFIED_LOCKED);
    } finally {
      server.close();
    }
  });

  test('crash-resume skips already-downloaded valid pages and custom --download-cmd works safely', async () => {
    const OUTR = path.join(ROOT, 'out-resume');
    const png1 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    const png2 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0003.png'));

    let failPage2 = true;
    let p1Hits = 0;
    let p2Hits = 0;

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/ch200.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ images: ['/p1.png', '/p2.png'] }));
        return;
      }
      if (urlPath === '/p1.png') {
        p1Hits += 1;
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png1);
        return;
      }
      if (urlPath === '/p2.png') {
        p2Hits += 1;
        if (failPage2) {
          res.writeHead(500);
          res.end('boom');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png2);
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const drop = await runCliAsync(['queue', 'drop', '--out-dir', OUTR, `http://127.0.0.1:${port}/ch200.json`]);
      assert.equal(drop.status, 0, drop.stderr);

      // Run 1: page 1 succeeds, page 2 fails 500 -> DOWNLOAD_FAILED, but page 1 is already saved atomically!
      const r1 = await runCliAsync(['queue', 'run', '--out-dir', OUTR, '--max-retries', '1', '--retry-delay-ms', '10']);
      assert.equal(r1.status, 1);
      assert.equal(p1Hits, 1);
      assert.ok(fs.existsSync(path.join(OUTR, 'chapters', 'ch200', '00_raw_pages', 'page_0001.png')));

      // Recover page 2, retry-failed, and resume: page 1 must NOT be re-fetched!
      failPage2 = false;
      assert.equal((await runCliAsync(['queue', 'retry-failed', '--out-dir', OUTR])).status, 0);
      const r2 = await runCliAsync(['queue', 'run', '--out-dir', OUTR, '--max-retries', '1', '--retry-delay-ms', '10', '--json']);
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(p1Hits, 1, 'cached valid page_0001.png must be skipped on resume');
      assert.equal(JSON.parse(r2.stdout).results[0].cached_pages, 1);

      // Also test custom --download-cmd hook + JSON drop list.
      const OUTCMD = path.join(ROOT, 'out-cmd');
      const scraperScript = path.join(ROOT, 'custom-scraper.mjs');
      fs.writeFileSync(scraperScript, `
        import fs from 'node:fs';
        import path from 'node:path';
        const outDir = process.env.STAGE0_OUT;
        const src = process.argv[2];
        fs.copyFileSync(src, path.join(outDir, 'page_0001.png'));
      `, 'utf8');

      const jsonDrop = path.join(ROOT, 'drop.json');
      fs.writeFileSync(jsonDrop, JSON.stringify([{ chapter: 'ch301', url: 'https://example.com/ch301?a=1&echo=nope' }]));
      assert.equal((await runCliAsync(['queue', 'drop', '--out-dir', OUTCMD, '--list', jsonDrop])).status, 0);

      const srcPng = path.join(SERIES, 'chB', '01_derived_hards', 'HARD_EVT_0001.png');
      const cmdTemplate = `"${process.execPath}" "${scraperScript}" "${srcPng}" "{url}" "{out}" "{chapter}"`;
      const cmdRun = await runCliAsync(['queue', 'run', '--out-dir', OUTCMD, '--download-cmd', cmdTemplate, '--json']);
      assert.equal(cmdRun.status, 0, cmdRun.stderr + cmdRun.stdout);
      const cmdQueue = await loadQueue(OUTCMD);
      assert.equal(cmdQueue.chapters.ch301.state, S.SLICE_GATED);
    } finally {
      server.close();
    }
  });

  test('direct image URL, timeout isolation, empty local_dir SLICE_FAILED -> retry-failed recovery', async () => {
    const OUTE = path.join(ROOT, 'out-edge');
    const png1 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    const emptyDir = path.join(ROOT, 'empty-ch125');
    fs.mkdirSync(emptyDir, { recursive: true });

    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/direct-ch124.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png1);
        return;
      }
      if (urlPath === '/slow-ch126') {
        // Never reply before client timeout (80ms)
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200);
            res.end('late');
          }
        }, 1000).unref();
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      const drop = await runCliAsync([
        'queue', 'drop', '--out-dir', OUTE,
        `http://127.0.0.1:${port}/direct-ch124.png`,
        emptyDir,
        `http://127.0.0.1:${port}/slow-ch126`,
      ]);
      assert.equal(drop.status, 0, drop.stderr);

      const run1 = await runCliAsync([
        'queue', 'run', '--out-dir', OUTE,
        '--max-retries', '1', '--retry-delay-ms', '10', '--timeout-ms', '80', '--json',
      ]);
      assert.equal(run1.status, 1);
      const q1 = await loadQueue(OUTE);
      assert.equal(q1.chapters.ch124.state, S.SLICE_GATED);
      assert.equal(q1.chapters.ch125.state, S.SLICE_FAILED);
      assert.equal(q1.chapters.ch126.state, S.DOWNLOAD_FAILED);
      assert.equal(q1.chapters.ch126.source.last_error.code, 'TIMEOUT');

      // Populate empty local dir and retry-failed only ch125 -> recovers cleanly!
      fs.writeFileSync(path.join(emptyDir, 'page1.png'), png1);
      const retry125 = await runCliAsync(['queue', 'retry-failed', '--out-dir', OUTE, '--chapters', 'ch125']);
      assert.equal(retry125.status, 0, retry125.stderr);

      const run2 = await runCliAsync(['queue', 'run', '--out-dir', OUTE, '--json']);
      assert.equal(run2.status, 0, run2.stderr);
      const q2 = await loadQueue(OUTE);
      assert.equal(q2.chapters.ch125.state, S.SLICE_GATED);
      assert.equal(q2.chapters.ch126.state, S.DOWNLOAD_FAILED, 'unselected failed chapter remains DOWNLOAD_FAILED');
    } finally {
      server.close();
    }
  });

  test('regression B1: queue.lock blocks queue init, queue mark, slice-gate, merge-validate, and wiki-build', async () => {
    const OUTLOCK = path.join(ROOT, 'out-lock-all');
    assert.equal(runCli(['queue', 'init', '--series-dir', SERIES, '--out-dir', OUTLOCK, '--chapters', 'chA']).status, 0);

    const lock = await acquireQueueLock(OUTLOCK);
    try {
      const rInit = await runCliAsync(['queue', 'init', '--series-dir', SERIES, '--out-dir', path.join(ROOT, 'out-lock-init'), '--chapters', 'chA']);
      assert.equal(rInit.status, 0);

      // Hold lock on out-lock-init too to prove queue init respects queue.lock
      const initLockDir = path.join(ROOT, 'out-lock-init-blocked');
      const initLock = await acquireQueueLock(initLockDir);
      try {
        const blockedInit = await runCliAsync(['queue', 'init', '--series-dir', SERIES, '--out-dir', initLockDir, '--chapters', 'chA']);
        assert.equal(blockedInit.status, 2);
        assert.match(blockedInit.stderr, /locked by pid/);
      } finally {
        await releaseQueueLock(initLockDir, initLock);
      }

      const rMark = await runCliAsync(['queue', 'mark', '--out-dir', OUTLOCK, '--chapter', 'chA', '--state', 'INDEXED_PARTIAL']);
      assert.equal(rMark.status, 2);
      assert.match(rMark.stderr, /locked by pid/);

      const rSlice = await runCliAsync(['slice-gate', '--series-dir', SERIES, '--out-dir', OUTLOCK, '--chapter', 'chA']);
      assert.equal(rSlice.status, 2);
      assert.match(rSlice.stderr, /locked by pid/);

      const rMerge = await runCliAsync(['merge-validate', '--out-dir', OUTLOCK, '--chapter', 'chA', '--entities', ENTITIES_PATH]);
      assert.equal(rMerge.status, 2);
      assert.match(rMerge.stderr, /locked by pid/);

      const rWiki = await runCliAsync(['wiki-build', '--out-dir', OUTLOCK, '--entities', ENTITIES_PATH, '--chapters', 'chA']);
      assert.equal(rWiki.status, 2);
      assert.match(rWiki.stderr, /locked by pid/);
    } finally {
      await releaseQueueLock(OUTLOCK, lock);
    }

    // Also verify bare --reason flag on queue mark is rejected cleanly (M9).
    const badReason = await runCliAsync(['queue', 'mark', '--out-dir', OUTLOCK, '--chapter', 'chA', '--state', 'INDEXED_PARTIAL', '--reason']);
    assert.equal(badReason.status, 2);
    assert.match(badReason.stderr, /--reason requires a text value/);
  });

  test('regression B2 & M4: stale/extra files in 00_raw_pages/ are pruned and unsafe manifest paths are rejected', async () => {
    const OUTP = path.join(ROOT, 'out-prune');
    const png1 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    const png2 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0003.png'));

    const jpgPath = path.join(ROOT, 'prune-panel.jpg');
    const conv = spawnSync(
      pyTool.exe,
      [...pyTool.prefix, '-c', 'import sys; from PIL import Image; Image.open(sys.argv[1]).convert("RGB").save(sys.argv[2], "JPEG")',
       path.join(SERIES, 'chB', '01_derived_hards', 'HARD_EVT_0001.png'), jpgPath],
      { encoding: 'utf8', windowsHide: true },
    );
    assert.equal(conv.status, 0, conv.stderr);
    const jpg1 = fs.readFileSync(jpgPath);

    let shrunkMode = false;
    const server = http.createServer((req, res) => {
      const urlPath = (req.url || '/').split('?')[0];
      if (urlPath === '/ch400') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (!shrunkMode) {
          res.end(JSON.stringify({ images: ['/p1.png', '/p2.png', '/p3.png'] }));
        } else {
          // Chapter shrank to 1 page and flipped format from .png to .jpg!
          res.end(JSON.stringify({ images: ['/p1.jpg'] }));
        }
        return;
      }
      if (urlPath === '/p1.png' || urlPath === '/p3.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png1);
        return;
      }
      if (urlPath === '/p2.png') {
        res.writeHead(200, { 'content-type': 'image/png' });
        res.end(png2);
        return;
      }
      if (urlPath === '/p1.jpg') {
        res.writeHead(200, { 'content-type': 'image/jpeg' });
        res.end(jpg1);
        return;
      }
      res.writeHead(404);
      res.end('missing');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      assert.equal((await runCliAsync(['queue', 'drop', '--out-dir', OUTP, `http://127.0.0.1:${port}/ch400`])).status, 0);
      assert.equal((await runCliAsync(['queue', 'run', '--out-dir', OUTP, '--json'])).status, 0);

      const rawDir400 = path.join(OUTP, 'chapters', 'ch400', '00_raw_pages');
      assert.deepEqual(fs.readdirSync(rawDir400).sort(), ['page_0001.png', 'page_0002.png', 'page_0003.png']);

      // Simulate re-run after chapter shrinks to 1 JPEG page + leave an extra phantom raw file behind.
      shrunkMode = true;
      fs.writeFileSync(path.join(rawDir400, 'phantom_extra_999.png'), png2);
      await setChapterState(OUTP, 'ch400', S.SLICE_FAILED, { reason: 'simulate re-ingest' });
      assert.equal((await runCliAsync(['queue', 'retry-failed', '--out-dir', OUTP])).status, 0);

      const run2 = await runCliAsync(['queue', 'run', '--out-dir', OUTP, '--json']);
      assert.equal(run2.status, 0, run2.stderr + run2.stdout);
      const manifest400 = readJsonStrict(path.join(OUTP, 'chapters', 'ch400', 'gated_manifest.json'));
      assert.equal(manifest400.gated_count, 1, 'only the single manifest.pages entry must be staged');
      assert.deepEqual(fs.readdirSync(rawDir400), ['page_0001.jpg'], 'stale PNGs & phantom files must be pruned');

      // Also verify staging from DOWNLOADED prunes unreferenced files and rejects path traversal in manifest.pages (M4).
      const OUTTRAV = path.join(ROOT, 'out-traversal');
      assert.equal((await runCliAsync(['queue', 'drop', '--out-dir', OUTTRAV, `http://127.0.0.1:${port}/ch400`])).status, 0);
      const chTravDir = path.join(OUTTRAV, 'chapters', 'ch400');
      fs.mkdirSync(path.join(chTravDir, '00_raw_pages'), { recursive: true });
      fs.writeFileSync(path.join(OUTTRAV, 'secret.png'), png1);
      fs.writeFileSync(
        path.join(chTravDir, 'download_manifest.json'),
        JSON.stringify({ schema: 'download-manifest/1', complete: true, page_count: 1, pages: [{ index: 1, file: '00_raw_pages/../../secret.png' }] }),
      );
      await setChapterState(OUTTRAV, 'ch400', S.DOWNLOADED, { reason: 'poisoned manifest test' });
      const travRun = await runCliAsync(['queue', 'run', '--out-dir', OUTTRAV, '--json']);
      assert.equal(travRun.status, 1);
      const travQ = await loadQueue(OUTTRAV);
      assert.equal(travQ.chapters.ch400.state, S.SLICE_FAILED);
      assert.equal(travQ.chapters.ch400.source.last_error.code, 'MANIFEST_INVALID_PATH');
    } finally {
      server.close();
    }
  });

  test('regression M5a/b & M2 & M9: single-pass {url}/{out} substitution, local manifest bypasses --download-cmd, body timeout, last_error reset', async () => {
    // M5a: single-pass substitution never chain-expands {out} inside a URL.
    const args = substituteCommandArgs(['--url', '{url}', '--out', '{out}', '--ch', '{chapter}'], {
      url: 'https://example.com/{out}/{chapter}/page',
      out: 'D:\\real\\raw',
      chapter: 'ch302',
    });
    assert.deepEqual(args, ['--url', 'https://example.com/{out}/{chapter}/page', '--out', 'D:\\real\\raw', '--ch', 'ch302']);

    // M5b: local manifest.json must use built-in manifest handling even when --download-cmd is provided.
    const OUTMAN = path.join(ROOT, 'out-local-manifest');
    const png1 = fs.readFileSync(path.join(SERIES, 'chA', '01_derived_hards', 'HARD_EVT_0001.png'));
    const localImg = path.join(ROOT, 'man-local-p1.png');
    fs.writeFileSync(localImg, png1);
    const localManifest = path.join(ROOT, 'ch303.json');
    fs.writeFileSync(localManifest, JSON.stringify({ images: [localImg] }));

    const failScript = path.join(ROOT, 'must-not-run.mjs');
    fs.writeFileSync(failScript, 'process.exit(99);', 'utf8');
    assert.equal((await runCliAsync(['queue', 'drop', '--out-dir', OUTMAN, localManifest])).status, 0);
    const manRun = await runCliAsync([
      'queue', 'run', '--out-dir', OUTMAN,
      '--download-cmd', `"${process.execPath}" "${failScript}" "{url}"`,
      '--json',
    ]);
    assert.equal(manRun.status, 0, manRun.stderr + manRun.stdout);
    assert.equal((await loadQueue(OUTMAN)).chapters.ch303.state, S.SLICE_GATED);

    // M2: body-read stall after HTTP 200 headers triggers TIMEOUT; M9: retry-failed clears source.last_error.
    const OUTBODY = path.join(ROOT, 'out-body-timeout');
    let stallBody = true;
    const server = http.createServer((req, res) => {
      if (req.url === '/ch304.png') {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': String(png1.length) });
        if (stallBody) {
          res.write(png1.subarray(0, 16));
          setTimeout(() => {
            if (!res.writableEnded) res.end(png1.subarray(16));
          }, 1000).unref();
        } else {
          res.end(png1);
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    try {
      assert.equal((await runCliAsync(['queue', 'drop', '--out-dir', OUTBODY, `http://127.0.0.1:${port}/ch304.png`])).status, 0);
      const rTimeout = await runCliAsync([
        'queue', 'run', '--out-dir', OUTBODY, '--max-retries', '0', '--timeout-ms', '80', '--json',
      ]);
      assert.equal(rTimeout.status, 1);
      const qFail = await loadQueue(OUTBODY);
      assert.equal(qFail.chapters.ch304.state, S.DOWNLOAD_FAILED);
      assert.equal(qFail.chapters.ch304.source.last_error.code, 'TIMEOUT');

      // M9: retry-failed clears source.last_error while preserving error_history.
      assert.equal((await runCliAsync(['queue', 'retry-failed', '--out-dir', OUTBODY])).status, 0);
      const qReset = await loadQueue(OUTBODY);
      assert.equal(qReset.chapters.ch304.state, S.QUEUED);
      assert.equal(qReset.chapters.ch304.source.last_error, null);
      assert.equal(qReset.chapters.ch304.error_history.length, 1);
      assert.equal(qReset.chapters.ch304.error_history[0].last_error.code, 'TIMEOUT');

      stallBody = false;
      assert.equal((await runCliAsync(['queue', 'run', '--out-dir', OUTBODY, '--json'])).status, 0);
      assert.equal((await loadQueue(OUTBODY)).chapters.ch304.state, S.SLICE_GATED);
    } finally {
      server.close();
    }
  });
});



