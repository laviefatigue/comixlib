import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { openSeriesDb } from '../lib/series-db.mjs';
import { mintEntity, ensureGraphSchema, recordSighting, recordSpokenLine, getOcrQaSummary, auditSpokenLines } from '../lib/story-graph.mjs';
import { exportShowcase } from '../export-showcase.mjs';
import { compileGraphWiki } from '../lib/graph-wiki-compiler.mjs';
import { buildEntityReferenceWeb, classifyPrimaryCluster, WEB_CLUSTER_META } from '../lib/reference-web.mjs';
import { buildStoryUniverseGraph } from '../lib/story-lineup-data.mjs';
import { registerPixelBlob, addDesignLayer } from '../lib/webp-design-doc.mjs';

const python = process.env.PYTHON || 'python';
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'showcase-export-'));
  const seriesDir = path.join(root, 'Fixture_Series');
  const out = path.join(root, 'out');
  for (const chapter of ['ch115', 'ch116']) {
    const folder = path.join(seriesDir, chapter, '01_derived_hards');
    await fs.mkdir(folder, { recursive: true });
    const filename = 'HARD_EVT_0001_'+ chapter + '.png';
    const image = path.join(folder, filename);
    const py = spawnSync(python, ['-c', 'from PIL import Image; import sys; Image.new("RGB", (640, 850), "#3988bd").save(sys.argv[1])', image], { encoding: 'utf8' });
    assert.equal(py.status, 0, py.stderr);
    await fs.mkdir(path.join(seriesDir, chapter, '02_canon_wiki_index'), { recursive: true });
    await fs.writeFile(path.join(seriesDir, chapter, '02_canon_wiki_index', 'panel_sliced_manifest.json'), JSON.stringify({ panels: [{ event_seq: 1, event_id: 'EVT_0001', image_file: '01_derived_hards/' + filename, width_px: 640, height_px: 850, file_name: filename }] }));
    await fs.writeFile(path.join(seriesDir, chapter, '02_canon_wiki_index', 'chapter_two_track_ledger.json'), JSON.stringify({ entries: [{ event_id: 'HARD_EVT_0001', track_a_happening: { literal_action: 'Hero raises a sword.' }, track_b_said: { utterances: [{ verbatim_text: 'Ready.' }] } }] }));
  }
  const ribbonDir = path.join(seriesDir, 'ch115', '01_ribbon_panels');
  await fs.mkdir(ribbonDir, { recursive: true });
  const ribbonFile = 'RIBBON_P0001_ch115.png';
  await fs.copyFile(path.join(seriesDir, 'ch115', '01_derived_hards', 'HARD_EVT_0001_ch115.png'), path.join(ribbonDir, ribbonFile));
  await fs.writeFile(path.join(ribbonDir, 'ribbon_manifest.json'), JSON.stringify({ panels: [{ event_id: 'RIBBON_P0001', event_seq: 1, image_file: '01_ribbon_panels/' + ribbonFile, file_name: ribbonFile, width_px: 640, height_px: 850 }] }));
  const sourceDir = path.join(seriesDir, 'ch115', '00_source_as_is');
  await fs.mkdir(sourceDir, { recursive: true });
  await fs.copyFile(path.join(ribbonDir, ribbonFile), path.join(sourceDir, '0001.png'));
  const alt = path.join(seriesDir, 'ch115', '02_clean_plates', 'Clean.png');
  await fs.mkdir(path.dirname(alt), { recursive: true });
  await fs.copyFile(path.join(seriesDir, 'ch115', '01_derived_hards', 'HARD_EVT_0001_ch115.png'), alt);
  await fs.mkdir(path.join(seriesDir, 'graph_wiki', 'Chapters'), { recursive: true });
  await fs.mkdir(path.join(seriesDir, 'scene_wiki', 'Chapters'), { recursive: true });
  await fs.writeFile(path.join(seriesDir, 'graph_wiki', 'TABLE_OF_CONTENTS.md'), '# Dialogue Wiki');
  await fs.writeFile(path.join(seriesDir, 'graph_wiki', 'Chapters', 'ch115.md'), '# ch115');
  await fs.writeFile(path.join(seriesDir, 'graph_wiki', 'Chapters', 'ch116.md'), '# ch116');
  await fs.writeFile(path.join(seriesDir, 'scene_wiki', 'INDEX.md'), '# Scene Atlas');
  await fs.writeFile(path.join(seriesDir, 'scene_wiki', 'Chapters', 'ch116.md'), '# ch116');
  await fs.writeFile(path.join(seriesDir, 'source_lock.json'), '{"private":true}');
  const { db } = openSeriesDb(seriesDir);
  try {
    ensureGraphSchema(db);
    const hero = await mintEntity(db, seriesDir, { bucket: 'people', canonicalName: 'Hero', chapter: 'ch115' });
    recordSighting(db, { chapter: 'ch115', panelKey: 'ribbon:ch115:RIBBON_P0001', entityId: hero.entity.entity_id });
    const cropRel = 'ch115/03_design_layers/cutouts/Hero.webp';
    const cropPath = path.join(seriesDir, cropRel);
    await fs.mkdir(path.dirname(cropPath), { recursive: true });
    const pyCrop = spawnSync(python, ['-c', 'from PIL import Image; import sys; Image.open(sys.argv[1]).crop((40, 50, 280, 370)).save(sys.argv[2], format="WEBP", lossless=True)', path.join(ribbonDir, ribbonFile), cropPath], { encoding: 'utf8' });
    assert.equal(pyCrop.status, 0, pyCrop.stderr);
    const blob = await registerPixelBlob(db, seriesDir, cropRel);
    addDesignLayer(db, { docKey: 'ribbon:ch115:RIBBON_P0001', layerKind: 'object_cutout', label: 'Hero portrait', entityId: hero.entity.entity_id, bbox: { x: 40, y: 50, w: 240, h: 320 }, blobHash: blob.blob_hash, meta: { category: 'character', verified: true } });
    db.prepare('INSERT INTO item_state (item_key, kind, chapter, item_id, work_rel, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('ribbon:ch115:RIBBON_P0001', 'ribbon', 'ch115', 'RIBBON_P0001', 'ch115/02_clean_plates/Clean.png', new Date().toISOString());
  } finally { db.close(); }
  return { root, seriesDir, out };
}

test('exportShowcase filters chapters, transcodes assets, and produces safe read-only data', async (t) => {
  const { root, seriesDir, out } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = await exportShowcase({ seriesDir, out, chapters: 'ch115', maxWidth: 500, thumbWidth: 160 });
  assert.equal(first.counts.chapters, 1);
  assert.deepEqual(first.manifest.chapters, ['ch115']);
  assert.equal(first.manifest.tour_example_key, 'ribbon:ch115:RIBBON_P0001');
  assert.equal(first.manifest.tour_box_example_key, 'ribbon:ch115:RIBBON_P0001');
  assert.equal(first.counts.published_cutouts, 1);
  const names = ['catalog', 'entities-index', 'entities-web', 'story-graph-viz', 'wiki-graph', 'wiki-scene', 'manifest'];
  const data = {};
  for (const name of names) {
    const text = await fs.readFile(path.join(out, 'data', name + '.json'), 'utf8');
    assert.doesNotMatch(text, /\/img\/|[A-Za-z]:[\\/]|source_lock\.json|comix_events\.db|\/tmp\/|\/Users\//);
    data[name] = JSON.parse(text);
  }
  assert.deepEqual(data.catalog.chapters.map((ch) => ch.chapter), ['ch115']);
  for (const type of ['panels', 'ribbon_panels', 'pages']) assert.ok(data.catalog[type].every((item) => item.chapter === 'ch115'));
  assert.deepEqual(data['story-graph-viz'].chapters, ['ch115']);
  assert.equal(data['wiki-graph'].pages['Chapters/ch116.md'], undefined);
  assert.equal(data['wiki-graph'].pages['Chapters/ch115.md'], '# ch115');
  assert.equal(data['wiki-scene'].pages['Chapters/ch116.md'], undefined);
  assert.ok(data['entities-web'].by_id);
  const refNodes = Object.values(data['entities-web'].by_id).flatMap((web) => web?.nodes || []);
  assert.ok(refNodes.length > 0, 'fixture must exercise reference nodes');
  for (const node of refNodes) {
    assert.match(node.thumb_url, /^assets\/thumbs\/.+\.webp$/);
    assert.equal((await fs.stat(path.join(out, node.thumb_url))).isFile(), true);
  }
  assert.ok(data.catalog.ribbon_panels.length > 0, 'fixture must exercise ribbon-first export');
  const published = data.catalog.ribbon_panels[0].published_cutouts;
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].bbox, { x: 40, y: 50, w: 240, h: 320 });
  assert.match(published[0].crop_url, /^assets\/cutouts\/.+\.webp$/);
  assert.equal((await fs.stat(path.join(out, published[0].crop_url))).isFile(), true);
  const owner = data['story-graph-viz'].nodes.find((n) => n.entity_id === published[0].entity_id && n.type === 'character');
  const cutoutNode = data['story-graph-viz'].nodes.find((n) => n.type === 'cutout' && n.panel_key === published[0].panel_key);
  assert.ok(owner?.cutouts?.some((crop) => crop.id === published[0].id));
  assert.deepEqual(cutoutNode.bbox, published[0].bbox);
  assert.equal(cutoutNode.crop_url, published[0].crop_url);
  assert.ok(data['story-graph-viz'].edges.some((e) => e.kind === 'cutout' && [e.source, e.target].includes(owner.id) && [e.source, e.target].includes(cutoutNode.id)));
  assert.deepEqual(data.catalog.pages, [], 'raw source pages must not be exported');
  assert.deepEqual(data.catalog.panels, [], 'unused hard panels must not be exported');
  const panels = data.catalog.ribbon_panels;
  assert.match(panels[0].image_url, /^assets\/panels\//);
  assert.match(panels[0].orig_image_url, /^assets\/raw\//);
  assert.notEqual(panels[0].image_url, panels[0].orig_image_url);
  assert.ok(!JSON.stringify(data.catalog).includes('00_source_as_is/'));
  await assert.rejects(fs.stat(path.join(out, 'assets', 'panels', 'ch115', '00_source_as_is')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(out, 'assets', 'panels', 'ch115', '01_derived_hards')), { code: 'ENOENT' });
  const catalogKeys = new Set([...data.catalog.panels, ...data.catalog.ribbon_panels].map((item) => item.key));
  for (const node of data['story-graph-viz'].nodes) {
    for (const sample of node.sample_panels || []) assert.ok(catalogKeys.has(sample.key), 'graph sample must resolve to a catalog panel: ' + sample.key);
  }
  for (const edge of data['story-graph-viz'].edges) {
    for (const sample of edge.shared_panels || []) assert.ok(catalogKeys.has(sample.key), 'graph edge sample must resolve: ' + sample.key);
  }
  const walk = async (value) => {
    if (Array.isArray(value)) return Promise.all(value.map(walk));
    if (value && typeof value === 'object') return Promise.all(Object.values(value).map(walk));
    if (typeof value === 'string' && value.startsWith('assets/')) assert.equal((await fs.stat(path.join(out, value))).isFile(), true);
  };
  await walk(data);
  const html = await fs.readFile(path.join(out, 'index.html'), 'utf8');
  assert.match(html, /window\.__COMIX_SHOWCASE__ = true/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow, noarchive" \/>/);
  assert.match(await fs.readFile(path.join(out, 'robots.txt'), 'utf8'), /^User-agent: \*\nDisallow: \/\n$/);
  const headers = await fs.readFile(path.join(out, '_headers'), 'utf8');
  assert.match(headers, /X-Robots-Tag: noindex, nofollow, noarchive/);
  for (const rule of ['/index.html', '/studio.css', '/graph-engine.js', '/showcase-adapter.js', '/robots.txt', '/data/*', '/assets/*']) assert.ok(headers.includes(rule));
  assert.match(html, /state\.catalog\?\.title \|\| state\.catalog\?\.series/, 'browser uses canonical title when present');
  assert.doesNotMatch(html, /(?:D|C):\\(?:Manga|Users|ComixLibrary)/i, 'standalone HTML must not expose operator host paths');
  assert.match(html, /<script src="\.\/showcase-adapter\.js"><\/script>/);
  assert.match(html, /\.\/studio\.css/);
  assert.match(html, /\.\/graph-engine\.js/);
  const exported = [];
  const enumerate = async (folder) => {
    for (const entry of await fs.readdir(folder, { withFileTypes: true })) {
      if (entry.isDirectory()) await enumerate(path.join(folder, entry.name));
      else exported.push(entry.name);
    }
  };
  await enumerate(out);
  assert.ok(exported.every((name) => !name.endsWith('.db') && name !== 'source_lock.json'));
  const staleAsset = path.join(out, 'assets', 'panels', 'ch116', '00_source_as_is', 'unreferenced.webp');
  await fs.mkdir(path.dirname(staleAsset), { recursive: true });
  await fs.writeFile(staleAsset, 'stale');
  const second = await exportShowcase({ seriesDir, out, chapters: 'ch115', maxWidth: 500, thumbWidth: 160 });
  assert.equal(second.transcoded, 0, 'incremental rebuild should reuse up-to-date WebP outputs');
  await assert.rejects(fs.stat(staleAsset), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.dirname(staleAsset)), { code: 'ENOENT' });
});

test('published cutouts survive graph cap after 110 high-count nodes', async (t) => {
  const { root, seriesDir } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { db } = openSeriesDb(seriesDir);
  try {
    const catalog = { ribbon_panels: [{
      key: 'ribbon:ch115:RIBBON_P0001', id: 'RIBBON_P0001', chapter: 'ch115',
      image_url: '/img/hero', entities: ['Hero', ...Array.from({ length: 109 }, (_, i) => 'Character ' + i)],
      scene: { people: [{ name: 'Hero' }] },
    }, { key: 'ribbon:ch115:RIBBON_P0002', id: 'RIBBON_P0002', chapter: 'ch115',
      image_url: '/img/hero2', scene: { people: [{ name: 'Hero' }] } }] };
    const graph = buildStoryUniverseGraph(catalog, db);
    const cutout = graph.nodes.find((n) => n.type === 'cutout');
    assert.ok(cutout, 'published cutout must survive cap');
    assert.ok(graph.stats.nodes > 110, 'cutout is additional to 110 regular nodes');
  } finally { db.close(); }
});

test('reference web omits insert and speech-only panels from anatomical groups', async (t) => {
  const { root, seriesDir } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { db } = openSeriesDb(seriesDir);
  try {
    const makePanel = (id, shot_type, objective_action, people) => ({
      key: 'ribbon:ch115:' + id, id, chapter: 'ch115', seq: Number(id.slice(-1)),
      image_url: '/img/' + id, scene: { shot_type, objective_action, people },
      spoken_lines: [{ verbatim_text: 'Line' }],
    });
    const catalog = { ribbon_panels: [
      makePanel('RIBBON_P0001', 'close_up', 'Hero looks ahead.', [{ name: 'Hero', pose_action: 'face clearly visible' }]),
      makePanel('RIBBON_P0002', 'insert', 'Speech bubble on a black background; Hero speaks off-panel.', [{ name: 'Hero', pose_action: 'voiceover' }]),
      makePanel('RIBBON_P0003', 'insert', 'Floral nesting dolls, no visible Hero.', [{ name: 'Hero', pose_action: 'off-screen voice' }]),
    ] };
    const web = buildEntityReferenceWeb(db, catalog, 'Hero');
    assert.ok(web, 'fixture entity resolves');
    const anatomy = ['face', 'hair_head', 'torso', 'arms_hands', 'legs_boots', 'full_body', 'back_cloak'];
    for (const node of web.nodes.filter((n) => n.what_it_is.shot_type === 'insert')) {
      assert.ok(anatomy.every((part) => !node.parts_shown.includes(part)), node.panel_id + ' must not be anatomical');
    }
    for (const part of ['face', 'hair_head']) {
      assert.ok(web.nodes.filter((n) => n.parts_shown.includes(part)).every((n) => n.what_it_is.shot_type !== 'insert'));
    }
    const faceNodes = web.nodes.filter((n) => n.cluster_id === 'face_expression');
    assert.ok(faceNodes.length >= 1, 'face close-up lands in face_expression');
    assert.ok(faceNodes.every((n) => n.parts_shown.includes('face')), 'every face_expression node must show face');
    for (const node of web.nodes.filter((n) => n.what_it_is.shot_type === 'insert')) {
      assert.equal(node.cluster_id, 'other_scenes', node.panel_id + ' insert must route to other_scenes');
    }
  } finally { db.close(); }
});

test('classifyPrimaryCluster only assigns face_expression when parts includes face', () => {
  assert.equal(classifyPrimaryCluster(['face'], 'front', { shot_type: 'close_up' }), 'face_expression');
  assert.equal(classifyPrimaryCluster(['face'], 'front', { shot_type: 'extreme_close_up' }), 'face_expression');
  assert.equal(classifyPrimaryCluster(['face'], 'front', { shot_type: 'medium' }), 'face_expression');

  assert.notEqual(classifyPrimaryCluster([], 'front', { shot_type: 'close_up' }), 'face_expression');
  assert.equal(classifyPrimaryCluster([], 'front', { shot_type: 'close_up' }), 'other_scenes');
  assert.equal(classifyPrimaryCluster([], 'front', { shot_type: 'extreme_close_up' }), 'other_scenes');
  assert.equal(classifyPrimaryCluster([], 'front', { shot_type: 'medium' }), 'other_scenes');

  assert.notEqual(classifyPrimaryCluster(['arms_hands'], 'front', { shot_type: 'close_up' }), 'face_expression');
  assert.equal(classifyPrimaryCluster(['arms_hands'], 'front', { shot_type: 'close_up' }), 'action_combat');

  assert.notEqual(classifyPrimaryCluster(['back_cloak', 'torso'], 'front', { shot_type: 'close_up' }), 'face_expression');
  assert.equal(classifyPrimaryCluster(['back_cloak', 'torso'], 'front', { shot_type: 'close_up' }), 'upper_body');
  assert.equal(classifyPrimaryCluster(['back_cloak', 'torso'], 'back', { shot_type: 'close_up' }), 'profile_back');
  assert.equal(classifyPrimaryCluster(['back_cloak'], 'front', { shot_type: 'medium' }), 'profile_back');
  assert.equal(classifyPrimaryCluster(['weapon_prop'], 'front', { shot_type: 'close_up' }), 'weapons_props');
  assert.equal(classifyPrimaryCluster(['face'], 'profile', { shot_type: 'close_up' }), 'profile_back');
  assert.equal(classifyPrimaryCluster(['face'], 'back', { shot_type: 'close_up' }), 'profile_back');

  assert.ok(WEB_CLUSTER_META.some((c) => c.id === 'other_scenes'), 'other_scenes cluster metadata is registered');
});

test('sighted verified lines count as verified, not unreviewed OCR', async (t) => {
  const { root, seriesDir } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { db } = openSeriesDb(seriesDir);
  recordSpokenLine(db, { chapter: 'ch115', panelKey: 'ribbon:ch115:RIBBON_P0001', verbatimText: '?!', speakerRaw: 'Hero' });
  db.prepare("UPDATE spoken_lines SET qa_status='verified', is_non_story=0, noise_reason='' WHERE chapter='ch115'").run();
  const audit = auditSpokenLines(db, { chapter: 'ch115' });
  assert.equal(audit.newly_quarantined, 0);
  assert.equal(db.prepare('SELECT qa_status FROM spoken_lines WHERE chapter = ?').get('ch115').qa_status, 'verified');
  recordSpokenLine(db, { chapter: 'ch115', panelKey: 'ribbon:ch115:RIBBON_P0001', verbatimText: '?!', speakerRaw: 'Hero' });
  assert.equal(db.prepare('SELECT qa_status FROM spoken_lines WHERE chapter = ?').get('ch115').qa_status, 'verified');
  const qa = getOcrQaSummary(db);
  assert.equal(qa.totals.verified, 1);
  assert.equal(qa.totals.sight_verified, 1);
  assert.equal(qa.totals.raw_ocr, 0);
  db.close();
});

test('exportShowcase discovers chapters and honors a clean DB series title by default', async (t) => {
  const { root, seriesDir, out } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const { db } = openSeriesDb(seriesDir);
  db.prepare("INSERT INTO series_meta (key,value) VALUES ('title',?)").run('Fallback Title');
  db.prepare("INSERT INTO series_meta (key,value) VALUES ('series_name',?)").run(' Official Series Title ');
  recordSpokenLine(db, { chapter: 'ch115', panelKey: 'ribbon:ch115:RIBBON_P0001', verbatimText: 'Sighted dialogue.', speakerRaw: 'Hero' });
  db.prepare("UPDATE spoken_lines SET qa_status='verified' WHERE chapter='ch115'").run();
  db.prepare("INSERT INTO chapter_scan_index (chapter, chapter_num, scan_order, panel_source, total_panels, story_lines, sightings_count, scanned_at) VALUES ('ch115',115,1,'fixture',1,1,1,?)").run(new Date().toISOString());
  await compileGraphWiki(db, seriesDir);
  db.close();
  const script = await fs.readFile(path.join(seriesDir, 'graph_wiki', 'Lines', 'ch115_lines.md'), 'utf8');
  assert.match(script, /✅ Verified/);
  assert.doesNotMatch(script, /⬜ Raw OCR/);
  assert.match(await fs.readFile(path.join(seriesDir, 'graph_wiki', 'TABLE_OF_CONTENTS.md'), 'utf8'), /Official Series Title/);
  assert.match(await fs.readFile(path.join(seriesDir, 'scene_wiki', 'INDEX.md'), 'utf8'), /Official Series Title/);
  const result = await exportShowcase({ seriesDir, out });
  assert.deepEqual(result.manifest.chapters, ['ch115', 'ch116']);
  assert.equal(result.manifest.title, 'Official Series Title');
  const catalog = JSON.parse(await fs.readFile(path.join(out, 'data', 'catalog.json'), 'utf8'));
  assert.equal(catalog.title, 'Official Series Title');
  assert.equal(catalog.ribbon_panels.find((p) => p.id === 'RIBBON_P0001').ocr_qa_state, 'verified');
  const { db: fallbackDb } = openSeriesDb(seriesDir);
  fallbackDb.prepare("UPDATE series_meta SET value='   ' WHERE key='series_name'").run();
  await compileGraphWiki(fallbackDb, seriesDir);
  fallbackDb.close();
  assert.match(await fs.readFile(path.join(seriesDir, 'graph_wiki', 'TABLE_OF_CONTENTS.md'), 'utf8'), /Fallback Title/);
  assert.match(await fs.readFile(path.join(seriesDir, 'scene_wiki', 'INDEX.md'), 'utf8'), /Fallback Title/);
  const fallback = await exportShowcase({ seriesDir, out });
  assert.equal(fallback.manifest.title, 'Fallback Title');
});

test('exportShowcase refuses missing chapters instead of leaking other chapters', async (t) => {
  const { root, seriesDir, out } = await fixture();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(exportShowcase({ seriesDir, out, chapters: 'ch999' }), /Requested chapters not found/);
});
