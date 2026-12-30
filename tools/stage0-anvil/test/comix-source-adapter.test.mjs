import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  PANEL_OBSERVED_SCHEMA,
  POV_ANGLES,
  POV_BUCKETS,
  SHOT_SCALES,
  VISIBILITY_STATES,
  classifyPovBucket,
  validatePanelObserved,
} from '../lib/panel-enums.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, '../cli.mjs');
const EXTRACTOR_PY = path.resolve(__dirname, '../lib/flat_ink_extractor.py');
const DUP_CHECK_SCRIPT = process.env.DUP_CHECK_SCRIPT || '';
const REAL_GHISLAIN_FACE_WEBP = process.env.REAL_GHISLAIN_FACE || path.resolve(__dirname, '../../../library/The_Regressed_Merc_Has_A_Plan/wiki/sprites/CHAR_Ghislain_Perdium__Charcoal_Fenris_Plate/00_real_crops/crop_01_ch117_HARD_EVT_0090.webp');
const REAL_GHISLAIN_FACE_PNG = path.resolve(__dirname, '../../../library/The_Regressed_Merc_Has_A_Plan/wiki/sprites/CHAR_Ghislain_Perdium__Charcoal_Fenris_Plate/00_real_crops/crop_01_ch117_HARD_EVT_0090.png');
const REAL_GHISLAIN_FACE = fs.existsSync(REAL_GHISLAIN_FACE_WEBP) ? REAL_GHISLAIN_FACE_WEBP : REAL_GHISLAIN_FACE_PNG;

async function runCli(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return { exitCode: 0, stdout, stderr };
  } catch (err) {
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: String(err.stdout ?? ''),
      stderr: String(err.stderr ?? ''),
    };
  }
}

async function makeSyntheticPortraitPng(outPath, opts = {}) {
  const py = [
    'import numpy as np',
    'from PIL import Image, ImageDraw',
    'w, h = ' + (opts.width || 240) + ', ' + (opts.height || 300),
    'bg = ' + JSON.stringify(opts.bg || [235, 232, 224]),
    'im = Image.new("RGB", (w, h), tuple(bg))',
    'd = ImageDraw.Draw(im)',
    '# Dark charcoal torso / cape',
    'd.polygon([(40, h-10), (w-40, h-10), (w-60, 175), (60, 175)], fill=(58, 52, 56), outline=(14, 14, 16), width=3)',
    '# Skin face oval',
    'd.ellipse([75, 55, 165, 175], fill=(214, 178, 155))',
    '# Brown hair',
    'd.pieslice([68, 38, 172, 130], 180, 360, fill=(96, 68, 52), outline=(18, 16, 16), width=3)',
    '# Thin 1-2px colored anti-aliased jawline, nose bridge, brows, and hair strokes (NOT pure black core ink!)',
    'd.arc([76, 60, 164, 174], 20, 160, fill=(104, 74, 62), width=2)',
    'd.line([(120, 92), (120, 136), (114, 140)], fill=(116, 82, 70), width=2)',
    'd.line([(86, 98), (112, 100)], fill=(76, 52, 42), width=2)',
    'd.line([(128, 100), (154, 98)], fill=(76, 52, 42), width=2)',
    'for hx in range(78, 164, 10): d.line([(hx, 48), (hx - 4, 96)], fill=(64, 42, 34), width=1)',
    '# Small high-contrast icy-blue eyes (~0.9% of image area!)',
    opts.noBlueEyes ? '' : 'd.rectangle([92, 106, 111, 116], fill=(54, 98, 238), outline=(22, 24, 34), width=1)',
    opts.noBlueEyes ? '' : 'd.rectangle([129, 106, 148, 116], fill=(78, 132, 252), outline=(22, 24, 34), width=1)',
    opts.fxTint ? 'arr = np.asarray(im, dtype=np.float32); arr[...,0] = np.clip(arr[...,0]*0.3 + 210, 0, 255); arr[...,2] = np.clip(arr[...,2]*0.3 + 40, 0, 255); im = Image.fromarray(arr.astype(np.uint8))' : '',
    'im.save(' + JSON.stringify(outPath) + ')',
  ].filter(Boolean).join('\n');
  await execFileAsync('python', ['-c', py], { windowsHide: true });
}

describe('Comix Source Adapter — Closed POV/Scale Enum Validator (Pass 1)', () => {
  const validObs = {
    schema: PANEL_OBSERVED_SCHEMA,
    event_id: 'EVT_0001',
    image_file: '01_derived_hards/HARD_EVT_0001_ch01_box01.png',
    image_sha256: 'a'.repeat(64),
    width_px: 900,
    height_px: 1200,
    shot_scale: 'MCU',
    pov_angle: 'three_quarter_right',
    visibility: 'clear',
    visual_literal: 'SUBJ_01 stands gripping WEAP_01 across his chest in a stone corridor.',
    subjects: [
      {
        handle: 'SUBJ_01',
        role: 'character',
        shot_scale: 'MCU',
        pov_angle: 'three_quarter_right',
        visibility: 'clear',
        visual_cues: 'young brown-haired swordsman with icy-blue eyes and charcoal layered plate armor',
      },
      {
        handle: 'WEAP_01',
        role: 'weapon',
        shot_scale: 'MS',
        pov_angle: 'three_quarter_right',
        visibility: 'clear',
        visual_cues: 'massive dark-metal greatsword with winged charcoal crossguard',
      },
    ],
  };

  it('accepts a valid agnostic observation using closed enums', () => {
    const res = validatePanelObserved(validObs, { strictAgnostic: true });
    assert.equal(res.ok, true, JSON.stringify(res.errors));
    assert.deepEqual(res.errors, []);
    assert.equal(SHOT_SCALES.includes('ECU'), true);
    assert.equal(POV_ANGLES.includes('dutch_dynamic'), true);
    assert.equal(VISIBILITY_STATES.includes('fx_heavy'), true);
  });

  it('rejects free-text shot_scale, pov_angle, and visibility values fail-closed', () => {
    const bad = {
      ...validObs,
      shot_scale: 'super_close_portrait',
      pov_angle: 'sort_of_sideways',
      visibility: 'mostly_fine',
    };
    const res = validatePanelObserved(bad, { strictAgnostic: true });
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    assert.equal(codes.has('ENUM_SHOT_SCALE_INVALID'), true);
    assert.equal(codes.has('ENUM_POV_ANGLE_INVALID'), true);
    assert.equal(codes.has('ENUM_VISIBILITY_INVALID'), true);
  });

  it('rejects [[wikilink]] leakage and watermark leaks inside strict agnostic Pass 1', () => {
    const leaky = {
      ...validObs,
      visual_literal: '[[Ghislain_Perdium]] raises [[Fenris_Greatsword]] (asurascans.com).',
    };
    const strictRes = validatePanelObserved(leaky, { strictAgnostic: true });
    assert.equal(strictRes.ok, false);
    assert.equal(strictRes.errors.some((e) => e.code === 'NON_AGNOSTIC_WIKILINK'), true);
    assert.equal(strictRes.errors.some((e) => e.code === 'WATERMARK_LEAK'), true);
    const relaxedRes = validatePanelObserved({ ...validObs, visual_literal: '[[Ghislain_Perdium]] raises sword.' }, { strictAgnostic: false });
    assert.equal(relaxedRes.ok, true);
  });

  it('rejects duplicate or wikilinked subject handles and invalid subject role', () => {
    const badSubj = {
      ...validObs,
      subjects: [
        { ...validObs.subjects[0], handle: '[[Ghislain]]', role: 'hero' },
        { ...validObs.subjects[0], handle: 'SUBJ_01' },
        { ...validObs.subjects[0], handle: 'SUBJ_01' },
      ],
    };
    const res = validatePanelObserved(badSubj, { strictAgnostic: true });
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    assert.equal(codes.has('NON_AGNOSTIC_HANDLE'), true);
    assert.equal(codes.has('ENUM_SUBJECT_ROLE_INVALID'), true);
    assert.equal(codes.has('SUBJECT_HANDLE_DUPLICATE'), true);
  });
});

describe('Comix Source Adapter — POV-Bucket & Outlier-Quarantine Router (Pass 4)', () => {
  it('routes clean POV/scale observations into the 7 canonical POV buckets', () => {
    assert.equal(POV_BUCKETS.length, 7);
    const rFront = classifyPovBucket({ shot_scale: 'MCU', pov_angle: 'front', visibility: 'clear', width_px: 800, height_px: 1000 });
    assert.deepEqual({ decision: rFront.decision, bucket: rFront.bucket }, { decision: 'bucket', bucket: 'front' });

    const r3q = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'three_quarter_left', visibility: 'clear', width_px: 800, height_px: 1000 });
    assert.deepEqual({ decision: r3q.decision, bucket: r3q.bucket }, { decision: 'bucket', bucket: 'three_quarter' });

    const rProf = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'profile_right', visibility: 'clear', width_px: 800, height_px: 1000 });
    assert.deepEqual({ decision: rProf.decision, bucket: rProf.bucket }, { decision: 'bucket', bucket: 'profile' });

    const rBack = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'back', visibility: 'clear', width_px: 800, height_px: 1000 });
    assert.deepEqual({ decision: rBack.decision, bucket: rBack.bucket }, { decision: 'bucket', bucket: 'back' });

    const rDetail = classifyPovBucket({ shot_scale: 'INSERT_DETAIL', pov_angle: 'three_quarter_right', visibility: 'clear', width_px: 800, height_px: 800 });
    assert.deepEqual({ decision: rDetail.decision, bucket: rDetail.bucket }, { decision: 'bucket', bucket: 'closeup_detail' });

    const rFull = classifyPovBucket({ shot_scale: 'WS', pov_angle: 'three_quarter_right', visibility: 'clear', width_px: 800, height_px: 1400 });
    assert.deepEqual({ decision: rFull.decision, bucket: rFull.bucket }, { decision: 'bucket', bucket: 'full_body' });

    const rDyn = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'dutch_dynamic', visibility: 'clear', width_px: 800, height_px: 1100 });
    assert.deepEqual({ decision: rDyn.decision, bucket: rDyn.bucket }, { decision: 'bucket', bucket: 'dynamic_angle' });
  });

  it('quarantines FX-heavy, silhouette, EWS, extreme-strip, low-fg, and high-drift frames', () => {
    const fx = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'front', visibility: 'fx_heavy', width_px: 800, height_px: 1000 });
    assert.equal(fx.decision, 'outlier');
    assert.equal(fx.bucket, 'outliers');
    assert.ok(fx.reasons.some((r) => r.includes('fx_heavy')));

    const ews = classifyPovBucket({ shot_scale: 'EWS', pov_angle: 'front', visibility: 'clear', width_px: 800, height_px: 1000 });
    assert.equal(ews.decision, 'outlier');

    const strip = classifyPovBucket({ shot_scale: 'MS', pov_angle: 'front', visibility: 'clear', width_px: 900, height_px: 3800 });
    assert.equal(strip.decision, 'outlier');
    assert.ok(strip.reasons.some((r) => r.includes('extreme_vertical_strip')));

    const drift = classifyPovBucket(
      { shot_scale: 'MS', pov_angle: 'front', visibility: 'clear', width_px: 800, height_px: 1000 },
      { fg_frac: 0.45, palette_drift_de00: 27.5 },
      { maxDriftDe00: 18.0 },
    );
    assert.equal(drift.decision, 'outlier');
    assert.ok(drift.reasons.some((r) => r.includes('palette_drift')));
  });
});

describe('Stage 0 Anvil Fixed Flat/Ink Extractor v2 (Python)', () => {
  it('preserves small icy-blue eyes with ZERO magenta substitution and extracts adaptive thin-line ink', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-ext-'));
    try {
      const img1 = path.join(tmp, 'face_01.png');
      const img2 = path.join(tmp, 'face_02.png');
      await makeSyntheticPortraitPng(img1, { width: 240, height: 300 });
      await makeSyntheticPortraitPng(img2, { width: 240, height: 300, bg: [225, 224, 218] });

      const outJson = path.join(tmp, 'manifest.json');
      const contactPng = path.join(tmp, 'contact.png');
      const svgOut = path.join(tmp, 'schematic.svg');

      await execFileAsync('python', [
        EXTRACTOR_PY,
        '--entity', 'test-hero',
        '--title', 'Test Hero',
        '--inputs', img1, img2,
        '--out-json', outJson,
        '--contact-sheet', contactPng,
        '--svg-out', svgOut,
        '--no-rembg',
      ], { windowsHide: true });

      const manifest = JSON.parse(await fsp.readFile(outJson, 'utf8'));
      assert.equal(manifest.schema, 'stage0-anvil-extractor/2.0');
      assert.equal(manifest.crops.length, 2);

      for (const c of manifest.crops) {
        assert.equal(c.mask_info.magenta_substituted_px, 0);
        assert.ok(c.mask_info.protected_feature_px > 100, 'must detect small icy-blue eyes as protected features');
        assert.ok(c.ink_stats.thin_line_fraction_of_fg > 0.002, 'thin_line_fraction_of_fg must recover thin colored strokes');
        assert.ok(c.ink_stats.ink_fraction_of_fg > c.ink_stats.core_ink_fraction_of_fg, 'total ink must exceed core ink alone');
      }

      const blueFeat = (manifest.protected_features || []).find((f) => f.role.startsWith('icy_blue_eye'));
      assert.ok(blueFeat, 'expected icy_blue_eye in protected_features');
      assert.ok(blueFeat.lab[2] < -15, 'icy_blue_eye swatch must remain truly blue in Lab (b* < -15)');

      assert.ok((await fsp.stat(contactPng)).size > 2000);
      const svgText = await fsp.readFile(svgOut, 'utf8');
      assert.ok(svgText.includes('<svg') && svgText.includes('Test Hero'));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('preserves Ghislain icy-blue eyes and thin facial strokes on real ch117 EVT_0090 crop', async (t) => {
    if (!fs.existsSync(REAL_GHISLAIN_FACE)) {
      t.skip('real ch117 face crop not present on disk');
      return;
    }
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-real-'));
    try {
      const outJson = path.join(tmp, 'ghislain_face.json');
      await execFileAsync('python', [
        EXTRACTOR_PY,
        '--entity', 'ghislain-face',
        '--inputs', REAL_GHISLAIN_FACE,
        '--out-json', outJson,
        '--no-rembg',
      ], { windowsHide: true });
      const manifest = JSON.parse(await fsp.readFile(outJson, 'utf8'));
      const crop = manifest.crops[0];
      assert.equal(crop.mask_info.magenta_substituted_px, 0);
      assert.ok(crop.ink_stats.thin_line_fraction_of_fg >= 0.03, 'expected >=3% thin facial/hair linework recovery on EVT_0090');
      const blueFeat = (manifest.protected_features || []).find((f) => f.role.startsWith('icy_blue_eye'));
      assert.ok(blueFeat, 'icy_blue_eye must be preserved on real Ghislain EVT_0090 crop');
      assert.ok(blueFeat.lab[2] < -20, 'real Ghislain eye swatch must have strong blue b* < -20');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('Comix Source Adapter — End-to-End Pass 0-4 CLI + optional dup.mjs check', () => {
  it('runs panel.sliced -> panel.observed -> panel.wikilinked -> chapter.review -> entity.dup_harvest -> dup.mjs check PASS', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-e2e-'));
    try {
      const chapterDir = path.join(tmp, 'ch99');
      const hardsDir = path.join(chapterDir, '01_derived_hards');
      const outWorld = path.join(tmp, 'dup_world');
      await fsp.mkdir(hardsDir, { recursive: true });

      await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_0001_ch99_box01.png'), { bg: [235, 232, 224] });
      await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_0002_ch99_box02.png'), { bg: [228, 226, 220] });
      await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_0003_ch99_box03.png'), { bg: [222, 220, 215] });
      await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_0004_ch99_box04.png'), { bg: [216, 214, 210] });
      await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_0005_ch99_box05.png'), { bg: [230, 225, 220], fxTint: true });

      // Pass 0: panel.sliced
      const p0 = await runCli(['panel.sliced', '--chapter-dir', chapterDir, '--series', 'Test_Series', '--chapter', 'ch99', '--json']);
      assert.equal(p0.exitCode, 0, p0.stderr);
      const p0Json = JSON.parse(p0.stdout);
      assert.equal(p0Json.counts.total, 5);

      // Pass 1 negative test: reject invalid free-text POV enum fail-closed
      const badObsPath = path.join(tmp, 'bad_obs.json');
      await fsp.writeFile(badObsPath, JSON.stringify({
        observations: [
          {
            schema: PANEL_OBSERVED_SCHEMA,
            event_id: 'EVT_0001',
            shot_scale: 'medium_ish',
            pov_angle: 'front',
            visibility: 'clear',
            visual_literal: 'SUBJ_01 stands in corridor.',
            subjects: [],
          },
        ],
      }));
      const p1Bad = await runCli(['panel.observed', '--chapter-dir', chapterDir, '--observations', badObsPath, '--json']);
      assert.equal(p1Bad.exitCode, 1, 'invalid shot_scale enum must fail closed with exit 1');

      // Pass 1 valid agnostic observations (zero [[wikilinks]] in Pass 1!)
      const obsPath = path.join(tmp, 'valid_obs.json');
      const makeObs = (seq, scale, pov, vis, cue) => ({
        schema: PANEL_OBSERVED_SCHEMA,
        event_id: 'EVT_' + String(seq).padStart(4, '0'),
        shot_scale: scale,
        pov_angle: pov,
        visibility: vis,
        visual_literal: 'SUBJ_01 grips WEAP_01 across the courtyard.',
        subjects: [
          {
            handle: 'SUBJ_01',
            role: 'character',
            shot_scale: scale,
            pov_angle: pov,
            visibility: vis,
            visual_cues: cue,
          },
          {
            handle: 'WEAP_01',
            role: 'weapon',
            shot_scale: 'MS',
            pov_angle: pov,
            visibility: vis,
            visual_cues: 'dark charcoal greatsword with winged crossguard',
          },
        ],
      });
      await fsp.writeFile(obsPath, JSON.stringify({
        observations: [
          makeObs(1, 'ECU', 'front', 'clear', 'brown-haired swordsman with icy-blue eyes and charcoal plate armor'),
          makeObs(2, 'MCU', 'three_quarter_right', 'clear', 'brown-haired swordsman with charcoal layered plate armor'),
          makeObs(3, 'MS', 'three_quarter_left', 'clear', 'armored swordsman continuing stance in charcoal cloak'),
          makeObs(4, 'WS', 'profile_right', 'clear', 'brown-haired swordsman in charcoal plate standing full body'),
          makeObs(5, 'MS', 'dutch_dynamic', 'fx_heavy', 'brown-haired swordsman engulfed in glowing red energy aura'),
        ],
      }));

      const p1 = await runCli(['panel.observed', '--chapter-dir', chapterDir, '--observations', obsPath, '--json']);
      assert.equal(p1.exitCode, 0, p1.stderr + '\n' + p1.stdout);
      assert.equal(JSON.parse(p1.stdout).counts.validated_panels, 5);

      // Pass 2: sliding-window panel.wikilinked
      const regPath = path.join(tmp, 'registry.json');
      await fsp.writeFile(regPath, JSON.stringify({
        entities: {
          Ghislain_Perdium: {
            role: 'character',
            visual_signature: 'brown-haired swordsman icy-blue eyes charcoal layered plate armor cloak',
          },
          Fenris_Greatsword: {
            role: 'weapon',
            visual_signature: 'dark charcoal greatsword winged crossguard',
          },
        },
      }));

      const p2 = await runCli(['panel.wikilinked', '--chapter-dir', chapterDir, '--registry', regPath, '--window', '5', '--json']);
      assert.equal(p2.exitCode, 0, p2.stderr);
      const p2Json = JSON.parse(p2.stdout);
      assert.equal(p2Json.counts.panels, 5);
      assert.equal(p2Json.counts.unresolved_appearances, 0);

      const evt03Md = await fsp.readFile(path.join(chapterDir, '02_canon_wiki_index', 'panels', 'EVT_0003.md'), 'utf8');
      assert.ok(evt03Md.includes('[[Ghislain_Perdium]]'));
      assert.ok(evt03Md.includes('[[Fenris_Greatsword]]'));
      assert.ok(evt03Md.includes('[[EVT_0002]]') && evt03Md.includes('[[EVT_0004]]'));

      // Pass 3: single-session chapter.review
      const p3 = await runCli(['chapter.review', '--chapter-dir', chapterDir, '--json']);
      assert.equal(p3.exitCode, 0, p3.stderr);
      const p3Json = JSON.parse(p3.stdout);
      assert.equal(p3Json.verdict, 'READY_FOR_HARVEST');
      assert.equal(p3Json.d7.wikilinked_panels, 5);

      // Pass 4: entity.dup_harvest (POV buckets + outliers quarantine + Coverage Map + dup.mjs check PASS)
      const harvestArgs = [
        'entity.dup_harvest',
        '--chapter-dir', chapterDir,
        '--entity', 'Ghislain_Perdium',
        '--unit-id', 'ghislain-test',
        '--kind', 'sprite',
        '--title', 'Ghislain Test Sprite',
        '--out-world', outWorld,
        '--no-rembg',
        '--json',
      ];
      if (DUP_CHECK_SCRIPT && fs.existsSync(DUP_CHECK_SCRIPT)) {
        harvestArgs.push('--verify-dup', DUP_CHECK_SCRIPT);
      }
      const p4 = await runCli(harvestArgs);
      assert.equal(p4.exitCode, 0, p4.stderr + '\n' + p4.stdout);
      const p4Json = JSON.parse(p4.stdout);
      assert.equal(p4Json.totals.harvested, 5);
      assert.equal(p4Json.totals.in_bucket, 4);
      assert.equal(p4Json.totals.outliers, 1);
      assert.ok(p4Json.denseBuckets.includes('three_quarter'));
      assert.ok(p4Json.missingBuckets.includes('back'));
      if (DUP_CHECK_SCRIPT && fs.existsSync(DUP_CHECK_SCRIPT)) {
        assert.equal(p4Json.dupCheckOk, true, 'exported 01-model-packet/ must pass external dup.mjs check');
      }

      // Verify quarantined EVT_0005 is inside outliers/ and NOT inside photos/
      const packetDir = path.join(outWorld, 'units', 'ghislain-test', '01-model-packet');
      const qManifest = JSON.parse(await fsp.readFile(path.join(packetDir, 'outliers', 'quarantine-manifest.json'), 'utf8'));
      assert.equal(qManifest.quarantined_count, 1);
      assert.equal(qManifest.entries[0].event_id, 'EVT_0005');
      assert.ok(fs.existsSync(path.join(packetDir, 'coverage-map.json')));
      assert.ok(fs.existsSync(path.join(packetDir, 'coverage-map.md')));
      assert.ok(fs.existsSync(path.join(packetDir, 'contact-sheet.png')));
      assert.ok(fs.existsSync(path.join(packetDir, 'ghislain-test-schematic.svg')));
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

describe('Comix Source Adapter — Cross-Provider Review Regression Guards', () => {
  it('Pass 1 rejects canonical registry names/aliases and unknown keys in strict agnostic mode', () => {
    const res = validatePanelObserved(
      {
        schema: PANEL_OBSERVED_SCHEMA,
        event_id: 'EVT_0001',
        shot_scale: 'MS',
        pov_angle: 'front',
        visibility: 'clear',
        visual_literal: 'Ghislain raises his Fenris Greatsword in the hall.',
        bogus_extra_field: true,
        subjects: [
          {
            handle: 'SUBJ_01',
            role: 'character',
            shot_scale: 'MS',
            pov_angle: 'front',
            visibility: 'clear',
            visual_cues: 'Ghislain Perdium in charcoal plate',
          },
        ],
      },
      {
        strictAgnostic: true,
        forbiddenCanonicalIds: ['Ghislain_Perdium', 'Fenris_Greatsword'],
        forbiddenNames: ['Ghislain', 'Perdium', 'Fenris Greatsword'],
      },
    );
    assert.equal(res.ok, false);
    const codes = new Set(res.errors.map((e) => e.code));
    assert.ok(codes.has('NON_AGNOSTIC_CANONICAL_ID'), 'must reject canonical registry names in Pass 1');
    assert.ok(codes.has('UNKNOWN_FIELD'), 'must reject unknown top-level fields in Pass 1');
  });

  it('Pass 4 prop kind NEVER emits *_eye roles and detects synthetic purple corner watermark banner', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-reg-py-'));
    try {
      const cleanImg = path.join(tmp, 'prop_clean.png');
      const wmImg = path.join(tmp, 'prop_wm.png');
      await makeSyntheticPortraitPng(cleanImg, { width: 320, height: 360 });

      // Draw a synthetic purple ASURASCANS-style corner watermark pill with white text in bottom-left
      const pyScript = [
        'from PIL import Image, ImageDraw',
        'im = Image.open(r"' + cleanImg.replace(/\\/g, '\\\\') + '").convert("RGB")',
        'd = ImageDraw.Draw(im)',
        'w, h = im.size',
        'd.rectangle([6, h - 38, 190, h - 8], fill=(120, 48, 168))',
        'for x in range(16, 180, 10): d.rectangle([x, h - 30, x + 4, h - 16], fill=(248, 248, 252))',
        'im.save(r"' + wmImg.replace(/\\/g, '\\\\') + '")',
      ].join('\n');
      await execFileAsync('python', ['-c', pyScript], { windowsHide: true });

      const outJson = path.join(tmp, 'prop_manifest.json');
      await execFileAsync('python', [
        EXTRACTOR_PY,
        '--entity', 'test-sword',
        '--kind', 'prop',
        '--inputs', cleanImg, wmImg,
        '--out-json', outJson,
        '--no-rembg',
      ], { windowsHide: true });

      const m = JSON.parse(await fsp.readFile(outJson, 'utf8'));
      for (const f of m.protected_features || []) {
        assert.ok(!f.role.includes('eye'), 'kind=prop must NEVER emit *_eye role, got ' + f.role);
      }
      const wmCrop = m.crops.find((c) => c.name === 'prop_wm.png');
      assert.ok(wmCrop && wmCrop.visual_watermarks.length > 0, 'synthetic purple corner watermark pill must be detected');
      assert.equal(wmCrop.visual_watermarks[0].corner, 'bottom_left');
      assert.equal(m.silhouette_quality_status, 'DRAFT_NO_ENTITY_CROP', 'prop without --primary-inputs tight entity crop must be marked DRAFT_NO_ENTITY_CROP');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('Pass 3 exits 1 on NEEDS_REVIEW and Pass 4 enforces fail-closed gate + zero silent outlier promotion + unit.json merge', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-reg-e2e-'));
    try {
      const chapterDir = path.join(tmp, 'ch88');
      const hardsDir = path.join(chapterDir, '01_derived_hards');
      const extraDir = path.join(tmp, 'extra_crops');
      const outWorld = path.join(tmp, 'dup_world');
      await fsp.mkdir(hardsDir, { recursive: true });
      await fsp.mkdir(extraDir, { recursive: true });

      // 4 frames: 1 clean + 3 fx_heavy outliers
      for (let i = 1; i <= 4; i++) {
        await makeSyntheticPortraitPng(path.join(hardsDir, 'HARD_EVT_000' + i + '_ch88_box0' + i + '.png'), {
          width: 240,
          height: 300,
          bg: [220, 225 - i * 18, 215 - i * 12],
          fxTint: i >= 2,
        });
      }
      // Put a full-frame duplicate of EVT_0001 into extra_crops -> must be deduplicated, NOT double-counted!
      await fsp.copyFile(
        path.join(hardsDir, 'HARD_EVT_0001_ch88_box01.png'),
        path.join(extraDir, 'crop_01_ch88_HARD_EVT_0001.png'),
      );

      const p0 = await runCli(['panel.sliced', '--chapter-dir', chapterDir, '--series', 'Reg_Series', '--chapter', 'ch88', '--skip-watermark-scan', '--json']);
      assert.equal(p0.exitCode, 0, p0.stderr);

      // Observations with a clean prop on EVT_0001 and 3 fx_heavy outliers on EVT_0002..0004
      // First write an observation whose subject cannot resolve -> Pass 3 must exit 1 (NEEDS_REVIEW)!
      const obsUnresolved = path.join(tmp, 'obs_unresolved.json');
      await fsp.writeFile(obsUnresolved, JSON.stringify({
        observations: [1, 2, 3, 4].map((seq) => ({
          schema: PANEL_OBSERVED_SCHEMA,
          event_id: 'EVT_000' + seq,
          shot_scale: 'MS',
          pov_angle: seq === 1 ? 'front' : 'dutch_dynamic',
          visibility: seq === 1 ? 'clear' : 'fx_heavy',
          visual_literal: 'WEAP_01 glows in the courtyard.',
          subjects: [
            {
              handle: 'WEAP_01',
              role: 'weapon',
              shot_scale: 'MS',
              pov_angle: seq === 1 ? 'front' : 'dutch_dynamic',
              visibility: seq === 1 ? 'clear' : 'fx_heavy',
              visual_cues: 'mysterious unindexed relic blade',
            },
          ],
        })),
      }));
      const regPath = path.join(tmp, 'reg.json');
      await fsp.writeFile(regPath, JSON.stringify({
        entities: {
          Test_Relic_Sword: {
            role: 'weapon',
            visual_signature: 'obsidian rune greatsword notched crossguard',
          },
        },
      }));

      assert.equal((await runCli(['panel.observed', '--chapter-dir', chapterDir, '--observations', obsUnresolved, '--registry', regPath, '--json'])).exitCode, 0);
      assert.equal((await runCli(['panel.wikilinked', '--chapter-dir', chapterDir, '--registry', regPath, '--window', '3', '--json'])).exitCode, 0);

      // Pass 3 MUST return exitCode 1 when unresolved appearances exist!
      const p3Bad = await runCli(['chapter.review', '--chapter-dir', chapterDir, '--json']);
      assert.equal(p3Bad.exitCode, 1, 'chapter.review must exit 1 on NEEDS_REVIEW');
      assert.equal(JSON.parse(p3Bad.stdout).verdict, 'NEEDS_REVIEW');

      // Pass 4 MUST refuse to harvest while chapter.review is NEEDS_REVIEW (without --force)
      const p4Blocked = await runCli(['entity.dup_harvest', '--chapter-dir', chapterDir, '--entity', 'Test_Relic_Sword', '--out-world', outWorld, '--no-rembg']);
      assert.equal(p4Blocked.exitCode, 1, 'entity.dup_harvest must refuse NEEDS_REVIEW chapter without --force');

      // Now fix cues so all 4 resolve -> Pass 3 READY_FOR_HARVEST -> Pass 4 must NOT promote the 3 fx_heavy outliers!
      const obsResolved = path.join(tmp, 'obs_resolved.json');
      await fsp.writeFile(obsResolved, JSON.stringify({
        observations: [1, 2, 3, 4].map((seq) => ({
          schema: PANEL_OBSERVED_SCHEMA,
          event_id: 'EVT_000' + seq,
          shot_scale: 'MS',
          pov_angle: seq === 1 ? 'front' : 'dutch_dynamic',
          visibility: seq === 1 ? 'clear' : 'fx_heavy',
          visual_literal: 'WEAP_01 glows in the courtyard.',
          subjects: [
            {
              handle: 'WEAP_01',
              role: 'weapon',
              shot_scale: 'MS',
              pov_angle: seq === 1 ? 'front' : 'dutch_dynamic',
              visibility: seq === 1 ? 'clear' : 'fx_heavy',
              visual_cues: 'obsidian rune greatsword notched crossguard',
            },
          ],
        })),
      }));
      assert.equal((await runCli(['panel.observed', '--chapter-dir', chapterDir, '--observations', obsResolved, '--registry', regPath, '--json'])).exitCode, 0);
      assert.equal((await runCli(['panel.wikilinked', '--chapter-dir', chapterDir, '--registry', regPath, '--window', '3', '--json'])).exitCode, 0);
      assert.equal((await runCli(['chapter.review', '--chapter-dir', chapterDir, '--json'])).exitCode, 0);

      // Pre-seed unit.json with custom metadata to verify merge preservation on re-harvest!
      const unitDir = path.join(outWorld, 'units', 'test-relic-sword');
      await fsp.mkdir(unitDir, { recursive: true });
      await fsp.writeFile(path.join(unitDir, 'unit.json'), JSON.stringify({
        schema_version: '2.0',
        unit_id: 'test-relic-sword',
        kind: 'prop',
        title: 'Old Title',
        created_at: '2026-01-01T00:00:00.000Z',
        custom_owner_note: 'keep-me',
        variants: [{ id: '@state_battle_worn', label: 'Preserved Variant' }],
      }));

      const p4 = await runCli([
        'entity.dup_harvest',
        '--chapter-dir', chapterDir,
        '--entity', 'Test_Relic_Sword',
        '--unit-id', 'test-relic-sword',
        '--kind', 'prop',
        '--out-world', outWorld,
        '--extra-crops', extraDir,
        '--no-rembg',
        '--json',
      ]);
      assert.equal(p4.exitCode, 0, p4.stderr + '\n' + p4.stdout);
      const j4 = JSON.parse(p4.stdout);
      // 1 clean + 3 outliers (NO silent promotion to 3 clean frames!), and 1 full-frame duplicate collapsed!
      assert.equal(j4.totals.harvested, 4);
      assert.equal(j4.totals.in_bucket, 1, 'must NEVER silently promote quarantined outliers into photos/');
      assert.equal(j4.totals.outliers, 3);
      assert.equal(j4.totals.deduplicated, 1, 'full-frame duplicate in --extra-crops must be deduplicated');

      const mergedUnit = JSON.parse(await fsp.readFile(path.join(unitDir, 'unit.json'), 'utf8'));
      assert.equal(mergedUnit.created_at, '2026-01-01T00:00:00.000Z', 'must preserve created_at');
      assert.equal(mergedUnit.custom_owner_note, 'keep-me', 'must preserve custom unit.json fields');
      assert.equal(mergedUnit.variants[0].id, '@state_battle_worn', 'must preserve existing variants');

      // R-M1: Stale or deleted chapter_review_packet.json must block entity.dup_harvest (exit 1) unless --force
      const reviewPath = path.join(chapterDir, '02_canon_wiki_index', 'chapter_review_packet.json');
      const revData = JSON.parse(await fsp.readFile(reviewPath, 'utf8'));
      revData.wikilinked_manifest_sha256 = '0'.repeat(64);
      await fsp.writeFile(reviewPath, JSON.stringify(revData, null, 2));
      const p4Stale = await runCli(['entity.dup_harvest', '--chapter-dir', chapterDir, '--entity', 'Test_Relic_Sword', '--out-world', outWorld, '--no-rembg']);
      assert.equal(p4Stale.exitCode, 1, 'stale chapter_review_packet.json must fail entity.dup_harvest with exit 1');

      await fsp.rm(reviewPath, { force: true });
      const p4Missing = await runCli(['entity.dup_harvest', '--chapter-dir', chapterDir, '--entity', 'Test_Relic_Sword', '--out-world', outWorld, '--no-rembg']);
      assert.equal(p4Missing.exitCode, 1, 'missing chapter_review_packet.json must fail entity.dup_harvest with exit 1');

      const p4Forced = await runCli(['entity.dup_harvest', '--chapter-dir', chapterDir, '--entity', 'Test_Relic_Sword', '--out-world', outWorld, '--no-rembg', '--force', '--json']);
      assert.equal(p4Forced.exitCode, 0, '--force must allow harvesting when review packet is missing');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('Matte v3 strips pure-white webtoon gutters & closed speech bubbles without punching face holes', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-matte-v3-'));
    try {
      const panelPath = path.join(tmp, 'webtoon_bubble_panel.png');
      const pyCheck = "import sys, numpy as np\nfrom PIL import Image, ImageDraw\nsys.path.insert(0, sys.argv[1])\nimport flat_ink_extractor as fie\nW, H = 360, 440\nimg = Image.new('RGB', (W, H), (255, 255, 255))\nd = ImageDraw.Draw(img)\nd.rectangle([0, 55, W - 1, 385], fill=(64, 52, 58))\nd.ellipse([40, 60, 320, 310], fill=(225, 190, 165), outline=(18, 16, 20), width=4)\nfor y in range(90, 290, 24):\n    d.line([(60, y), (300, y + 10)], fill=(25, 22, 26), width=2)\nd.ellipse([90, 320, 270, 400], fill=(255, 255, 255), outline=(15, 15, 18), width=3)\nfor x in range(120, 245, 12):\n    d.rectangle([x, 352, x + 5, 368], fill=(15, 15, 18))\nimg.save(sys.argv[2])\nrgb = np.asarray(Image.open(sys.argv[2]).convert('RGB'), dtype=np.float32) / 255.0\nA = fie.analyze_image(rgb, use_rembg=False, entity_kind='sprite')\nfg = A['fg']\ntop_gutter_fg = float(fg[:45, :].mean())\nbubble_fg = float(fg[340:380, 120:240].mean())\nface_center_fg = float(fg[130:260, 100:260].mean())\nprint(f'{top_gutter_fg:.4f},{bubble_fg:.4f},{face_center_fg:.4f}')\nassert top_gutter_fg < 0.05, f'top white gutter leaked into fg: {top_gutter_fg}'\nassert bubble_fg < 0.08, f'speech bubble leaked into fg: {bubble_fg}'\nassert face_center_fg > 0.90, f'face center punched out: {face_center_fg}'";
      const { stdout } = await execFileAsync('python', ['-c', pyCheck, path.dirname(EXTRACTOR_PY), panelPath], {
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.ok(stdout.trim().length > 0, 'matte v3 check must report metrics');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });

  it('kind=plate preserves painted sky/environment while stripping gutters/bubbles and avoids *_eye roles', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-plate-matte-'));
    try {
      const panelPath = path.join(tmp, 'plate_sky_bubble.png');
      const pyCheck = "import sys, numpy as np\nfrom PIL import Image, ImageDraw\nsys.path.insert(0, sys.argv[1])\nimport flat_ink_extractor as fie\nW, H = 320, 360\nimg = Image.new('RGB', (W, H), (255, 255, 255))\nd = ImageDraw.Draw(img)\n# Painted sky + castle plate inside white webtoon gutters (y=40..320)\nd.rectangle([0, 40, W - 1, 210], fill=(115, 138, 178))\nd.rectangle([0, 210, W - 1, 320], fill=(112, 118, 128))\n# Small vivid blue flag accent in upper half (must NOT become icy_blue_eye on kind=plate)\nd.rectangle([135, 95, 175, 125], fill=(42, 135, 225), outline=(18, 22, 30), width=2)\n# Closed white speech bubble with dark lettering\nd.ellipse([60, 230, 260, 305], fill=(255, 255, 255), outline=(16, 16, 20), width=3)\nfor x in range(95, 225, 14):\n    d.rectangle([x, 260, x + 6, 278], fill=(16, 16, 20))\nimg.save(sys.argv[2])\nrgb = np.asarray(Image.open(sys.argv[2]).convert('RGB'), dtype=np.float32) / 255.0\nA = fie.analyze_image(rgb, use_rembg=False, entity_kind='plate')\nfg = A['fg']\nsky_fg = float(fg[55:190, 20:120].mean())\ngutter_fg = float(fg[:30, :].mean())\nbubble_fg = float(fg[250:285, 95:225].mean())\nfeat_names = [f['name'] for f in A['protected_features']]\nprint(f'{sky_fg:.4f},{gutter_fg:.4f},{bubble_fg:.4f},{feat_names}')\nassert sky_fg > 0.95, f'plate sky must stay preserved: {sky_fg}'\nassert gutter_fg < 0.05, f'plate white gutter must be stripped: {gutter_fg}'\nassert bubble_fg < 0.08, f'plate speech bubble must be stripped: {bubble_fg}'\nassert not any('eye' in n for n in feat_names), f'plate must never emit *_eye roles: {feat_names}'";
      const { stdout } = await execFileAsync('python', ['-c', pyCheck, path.dirname(EXTRACTOR_PY), panelPath], {
        maxBuffer: 16 * 1024 * 1024,
      });
      assert.ok(stdout.trim().length > 0, 'plate matte check must report metrics');
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true });
    }
  });
});

