import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  openSeriesDb,
  setCleanupMark,
  bulkSetCleanupMark,
  getCleanupMarksMap,
  upsertPanelStage,
  getPipelineStateMap,
  detectBridgeSplits,
  applyMultiSplit,
  applyResetSplit,
} from '../lib/series-db.mjs';
import {
  ensureGraphSchema,
  upsertPanelScene,
  getPanelScenesMap,
} from '../lib/story-graph.mjs';
import { compileSceneWiki } from '../lib/scene-wiki-compiler.mjs';

const execFileAsync = promisify(execFile);

async function makeTempSeries() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-scene-atlas-'));
  await fs.mkdir(path.join(dir, 'ch001', '01_ribbon_panels'), { recursive: true });
  return dir;
}

test('panel_cleanup_marks supports toggle, bulk mark, and rejects invalid marks', async () => {
  const dir = await makeTempSeries();
  try {
    const { db } = openSeriesDb(dir);
    setCleanupMark(db, 'ribbon:ch001:RIBBON_P0001', 'needs_split', true, { chapter: 'ch001', note: 'Tall unsplit strip' });
    setCleanupMark(db, 'ribbon:ch001:RIBBON_P0001', 'needs_wm_clean', true, { chapter: 'ch001' });
    let map = getCleanupMarksMap(db);
    assert.deepEqual(map.get('ribbon:ch001:RIBBON_P0001').map((m) => m.mark).sort(), ['needs_split', 'needs_wm_clean']);

    // Clear one mark
    setCleanupMark(db, 'ribbon:ch001:RIBBON_P0001', 'needs_wm_clean', false);
    map = getCleanupMarksMap(db);
    assert.deepEqual(map.get('ribbon:ch001:RIBBON_P0001').map((m) => m.mark), ['needs_split']);

    // Bulk mark
    bulkSetCleanupMark(db, ['ribbon:ch001:RIBBON_P0002', 'ribbon:ch001:RIBBON_P0003'], 'needs_scene_scan', true);
    map = getCleanupMarksMap(db);
    assert.equal(map.get('ribbon:ch001:RIBBON_P0002')[0].mark, 'needs_scene_scan');
    assert.equal(map.get('ribbon:ch001:RIBBON_P0003')[0].mark, 'needs_scene_scan');

    // Invalid mark rejected
    assert.throws(() => setCleanupMark(db, 'ribbon:ch001:RIBBON_P0001', 'made_up_mark', true), /Invalid cleanup mark/);
    db.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('panel_pipeline_state tracks all 6 stages per panel', async () => {
  const dir = await makeTempSeries();
  try {
    const { db } = openSeriesDb(dir);
    upsertPanelStage(db, 'ribbon:ch001:RIBBON_P0001', 'ch001', {
      s1_geometry: 'PASS',
      s2_surface: 'PASS',
      s3_ocr: 'PASS',
      s4_scene: 'PASS',
      s5_graph: 'PASS',
      s6_wiki: 'PASS',
    });
    const map = getPipelineStateMap(db);
    const st = map.get('ribbon:ch001:RIBBON_P0001');
    assert.equal(st.s1_geometry, 'PASS');
    assert.equal(st.s4_scene, 'PASS');
    assert.equal(st.s6_wiki, 'PASS');
    db.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('panel_scenes upsert and compileSceneWiki generate strict non-interpretive Scene & Object Atlas', async () => {
  const dir = await makeTempSeries();
  try {
    const { db } = openSeriesDb(dir);
    ensureGraphSchema(db);

    upsertPanelScene(db, {
      panel_key: 'ribbon:ch001:RIBBON_P0001',
      chapter: 'ch001',
      panel_role: 'art',
      shot_type: 'wide',
      camera_angle: 'low',
      setting_name: 'Rainy Battlefield Mud',
      setting_visual: 'Dark overcast sky over churned wet ground',
      people: [
        { entity_id: null, name: 'Ghislain Perdium', pose_action: 'bracing greatsword vertically', wardrobe: 'dark armor and crimson cloak', position: 'center' },
      ],
      objects: [
        { entity_id: null, name: 'Fenris Greatsword', category: 'weapon', state: 'planted vertically in mud', holder: 'Ghislain Perdium' },
      ],
      visual_fx: [
        { kind: 'aura', description: 'vertical crimson energy pillar rising from blade' },
      ],
      lighting_mood: 'dark storm gray with red center glow',
      objective_action: 'Ghislain Perdium stands centered in wet mud holding Fenris Greatsword upright as a crimson energy pillar rises from the blade.',
      continuity_note: '',
    });

    upsertPanelScene(db, {
        panel_key: 'ribbon:ch001:RIBBON_P0002',
        chapter: 'ch001',
        panel_role: 'transition_beat',
        shot_type: 'insert',
        camera_angle: 'neutral',
        setting_name: 'Solid White Gutter',
        setting_visual: 'Pure white vertical transition space',
        people: [],
        objects: [
          { entity_id: null, name: 'Lavender Greatsword', category: 'weapon', state: 'spinning mid-air point-down', holder: null },
        ],
        visual_fx: [
          { kind: 'motion_trail', description: 'thin curved black spin lines around blade' },
        ],
        lighting_mood: 'high-key white background with violet sword',
        objective_action: 'A violet greatsword spins vertically downward across the white gutter space.',
        continuity_note: 'Bridges upper clash to lower kick panel.',
    });

    const scenes = getPanelScenesMap(db);
    assert.equal(scenes.size, 2);
    assert.equal(scenes.get('ribbon:ch001:RIBBON_P0002').panel_role, 'transition_beat');

    const res = await compileSceneWiki(db, dir);
    assert.equal(res.ok, true);
    assert.equal(res.totals.scene_covered, 2);
    assert.equal(res.totals.objects, 2);
    assert.equal(res.totals.locations, 2);
    assert.equal(res.totals.people_ledgers, 1);

    const indexMd = await fs.readFile(path.join(dir, 'scene_wiki', 'INDEX.md'), 'utf8');
    assert.match(indexMd, /Objective Scene & Object Atlas/);
    assert.match(indexMd, /Fenris Greatsword/);
    assert.match(indexMd, /Lavender Greatsword/);

    const chMd = await fs.readFile(path.join(dir, 'scene_wiki', 'Chapters', 'ch001.md'), 'utf8');
    assert.match(chMd, /transition_beat/);
    assert.match(chMd, /7. Objective Action/);

    const objMd = await fs.readFile(path.join(dir, 'scene_wiki', 'Objects', 'Fenris_Greatsword.md'), 'utf8');
    assert.match(objMd, /planted vertically in mud/);

    db.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('detectBridgeSplits + applyMultiSplit + applyResetSplit handles bridged gutter with transition_beat', async () => {
  const dir = await makeTempSeries();
  try {
    // Generate a synthetic 600x2100 comic strip:
    //   y=0..650: dark colored upper panel
    //   y=650..1350: 700px pure white gutter with a vertical purple sword + spin-arc crossing the center (~12% width -> bridged transition_beat!)
    //   y=1350..2100: dark colored lower panel
    const imgPath = path.join(dir, 'ch001', '01_ribbon_panels', 'RIBBON_P0001_ch001.png');
    const pyMake = [
      'from PIL import Image, ImageDraw',
      'im = Image.new("RGB", (600, 2100), (255, 255, 255))',
      'd = ImageDraw.Draw(im)',
      'd.rectangle([20, 0, 580, 650], fill=(45, 65, 110))',
      'd.rectangle([20, 1350, 580, 2100], fill=(90, 50, 75))',
      'd.rectangle([270, 650, 330, 1350], fill=(135, 70, 210))',
      'd.ellipse([235, 720, 365, 1280], outline=(80, 80, 80), width=4)',
      'im.save(r"' + imgPath + '")',
    ].join('\n');
    await execFileAsync('python', ['-c', pyMake]);

    const { db } = openSeriesDb(dir);
    const item = {
      key: 'ribbon:ch001:RIBBON_P0001',
      kind: 'ribbon',
      chapter: 'ch001',
      id: 'RIBBON_P0001',
      orig_image_rel: 'ch001/01_ribbon_panels/RIBBON_P0001_ch001.png',
      image_rel: 'ch001/01_ribbon_panels/RIBBON_P0001_ch001.png',
      width_px: 600,
      height_px: 2100,
    };

    const det = await detectBridgeSplits(dir, item, db);
    assert.equal(det.needs_split, true);
    assert.equal(det.segments.length, 3);
    assert.equal(det.segments[1].child_role, 'transition_beat');

    const splitRes = await applyMultiSplit(db, dir, item, det.segments, 'test');
    assert.equal(splitRes.children.length, 3);
    assert.equal(splitRes.parts[1].child_role, 'transition_beat');

    // Undo split cleanly
    const resetRes = await applyResetSplit(db, dir, { key: splitRes.children[1], chapter: 'ch001' }, 'test');
    assert.equal(resetRes.removed_children, 3);
    const remaining = db.prepare('SELECT COUNT(*) AS n FROM derived_children WHERE parent_key = ?').get(item.key).n;
    assert.equal(remaining, 0);

    db.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});
