import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openSeriesDb } from '../lib/series-db.mjs';
import {
  ensureGraphSchema,
  mintEntity,
  recordSighting,
  addEntityReferenceImage,
  recordSpokenLine,
  attributeLineSpeaker,
  resolveEntity,
  mergeEntities,
  getEntity,
  getGraphSummary,
  updateSpokenLine,
  addSpokenLine,
  setPanelBubbleQa,
  getPanelBubbleQaMap,
} from '../lib/story-graph.mjs';
import { compileGraphWiki } from '../lib/graph-wiki-compiler.mjs';

const execFileAsync = promisify(execFile);

async function makePng(filePath, rgb) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await execFileAsync('python', ['-c', `from PIL import Image; Image.new("RGB", (300, 400), (${rgb.join(',')})).save(r"${filePath}", "PNG")`]);
}

test('Subsystem 2 (Story Knowledge Graph): out-of-order scanning (ch115 -> ch15), noise quarantine, retroactive resolve & merge, zero-token TOC/wikilink update', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-graph-test-'));
  const seriesDir = path.join(root, 'Graph_Test_Series');
  await fs.mkdir(seriesDir, { recursive: true });
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  await makePng(path.join(seriesDir, 'ch115/01_derived_hards/HARD_EVT_0040.png'), [90, 40, 120]);
  await makePng(path.join(seriesDir, 'ch15/01_derived_hards/HARD_EVT_0008.png'), [40, 110, 80]);

  const { db } = openSeriesDb(seriesDir);
  try {
    ensureGraphSchema(db);

    // 1. Scan ch115 FIRST: unnamed hooded knight appears -> mint permanent numeric ID P0001 (unresolved)
    const { entity: p1 } = await mintEntity(db, seriesDir, {
      bucket: 'people',
      handle: 'Hooded Spearman',
      chapter: 'ch115',
      visualNotes: 'Tall scarred knight with obsidian spear',
    });
    assert.equal(p1.entity_id, 'P0001');
    assert.equal(p1.status, 'unresolved');

    // Also mint a World location W0001 and Object O0001
    const { entity: w1 } = await mintEntity(db, seriesDir, { bucket: 'world', canonicalName: 'Fenris Barony', chapter: 'ch115' });
    const { entity: o1 } = await mintEntity(db, seriesDir, { bucket: 'objects', canonicalName: 'Obsidian Halberd', chapter: 'ch115' });
    assert.equal(w1.entity_id, 'W0001');
    assert.equal(o1.entity_id, 'O0001');

    // Record sighting + copy local reference image into graph_wiki/refs/P0001/
    recordSighting(db, {
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0040',
      entityId: p1.entity_id,
      role: 'appears',
      stateLabel: 'crimson-cloak',
      actionNote: 'Steps through the Fenris Barony gate wielding Obsidian Halberd.',
    });
    const ref1 = await addEntityReferenceImage(db, seriesDir, {
      entityId: p1.entity_id,
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0040',
      sourceRel: 'ch115/01_derived_hards/HARD_EVT_0040.png',
      stateLabel: 'crimson-cloak',
    });
    assert.ok(ref1.ref_file_rel.startsWith('graph_wiki/refs/P0001/'));

    // Record real dialogue lines + scan-site noise lines in ch115
    const line1 = recordSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0040',
      seqInPanel: 1,
      speakerEntityId: p1.entity_id,
      verbatimText: 'Fenris Barony will not fall tonight.',
    });
    const lineMentionLater = recordSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0041',
      seqInPanel: 1,
      verbatimText: 'Wait — is that Sir Veyron from the northern border?!',
    });
    const noise1 = recordSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0001',
      seqInPanel: 1,
      verbatimText: 'ASUQASCANSCOM Join Our Discord Asura.gg/discord',
    });
    assert.equal(line1.is_non_story, 0);
    assert.equal(lineMentionLater.is_non_story, 0);
    assert.equal(noise1.is_non_story, 1, 'Scanlation banner text MUST be quarantined');

    // Register ch115 in chapter_scan_index so compiler renders Lines/ch115_lines.md
    db.prepare(
      "INSERT INTO chapter_scan_index (chapter, chapter_num, scan_order, panel_source, total_panels, story_lines, quarantined_noise_lines, sightings_count, scanned_at) VALUES ('ch115', 115, 1, 'test', 41, 2, 1, 1, ?)"
    ).run(new Date().toISOString());

    // Initial compile BEFORE ch15 discovery
    const c1 = await compileGraphWiki(db, seriesDir);
    assert.equal(c1.ok, true);
    const unresMd = await fs.readFile(path.join(seriesDir, 'graph_wiki/Unresolved/P0001.md'), 'utf8');
    assert.ok(unresMd.includes('Hooded Spearman'));
    const ch115LinesBefore = await fs.readFile(path.join(seriesDir, 'graph_wiki/Lines/ch115_lines.md'), 'utf8');
    assert.ok(ch115LinesBefore.includes('[[Unresolved/P0001|Hooded Spearman [P0001]]]'));
    assert.equal(ch115LinesBefore.includes('ASUQASCANS'), false, 'Zero scanlation noise allowed in Lines wiki');

    // 2. Now scan backwards to ch15! Suppose ch15 first mints P0002 before realizing P0002 == P0001 ("Sir Veyron")
    const { entity: p2 } = await mintEntity(db, seriesDir, {
      bucket: 'people',
      canonicalName: 'Sir Veyron',
      chapter: 'ch15',
      titles: ['Northern Vanguard'],
      evidence: 'ch15:EVT_0008 name plate',
    });
    assert.equal(p2.entity_id, 'P0002');
    recordSighting(db, { chapter: 'ch15', panelKey: 'panel:ch15:EVT_0008', entityId: p2.entity_id, role: 'appears', actionNote: 'Introduces himself as Sir Veyron.' });
    await addEntityReferenceImage(db, seriesDir, {
      entityId: p2.entity_id,
      chapter: 'ch15',
      panelKey: 'panel:ch15:EVT_0008',
      sourceRel: 'ch15/01_derived_hards/HARD_EVT_0008.png',
    });
    db.prepare(
      "INSERT INTO chapter_scan_index (chapter, chapter_num, scan_order, panel_source, total_panels, story_lines, quarantined_noise_lines, sightings_count, scanned_at) VALUES ('ch15', 15, 2, 'test', 20, 0, 0, 1, ?)"
    ).run(new Date().toISOString());

    // Retroactive merge: P0001 (from ch115) -> P0002 (Sir Veyron discovered in ch15)!
    const mRes = await mergeEntities(db, seriesDir, {
      fromId: p1.entity_id,
      intoId: p2.entity_id,
      chapter: 'ch15',
      evidence: 'Same scarred face & Obsidian Halberd across ch15 and ch115',
    });
    assert.equal(mRes.ok, true);
    assert.equal(mRes.entity.first_seen_chapter, 'ch15', 'Chronological span must start at ch15');
    assert.equal(mRes.entity.last_seen_chapter, 'ch115', 'Chronological span must extend to ch115');

    // Also test direct resolve on a fresh unresolved entity P0003
    const { entity: p3 } = await mintEntity(db, seriesDir, { bucket: 'people', handle: 'Masked Archer', chapter: 'ch115' });
    attributeLineSpeaker(db, { lineId: lineMentionLater.line_id, speakerQuery: p3.entity_id });
    const rRes = resolveEntity(db, { entityId: p3.entity_id, canonicalName: 'Elena Vance', chapter: 'ch15', evidence: 'ch15:EVT_0015' });
    assert.equal(rRes.entity.status, 'resolved');

    // 3. Zero-token deterministic recompile -> verify EVERY wikilink, TOC, Lines Wiki, and refs/ updated!
    const c2 = await compileGraphWiki(db, seriesDir);
    assert.equal(c2.ok, true);

    const toc = await fs.readFile(path.join(seriesDir, 'graph_wiki/TABLE_OF_CONTENTS.md'), 'utf8');
    assert.ok(toc.includes('[[People/Sir_Veyron|Sir Veyron]]'), 'TOC must link resolved Sir Veyron');
    assert.ok(toc.includes('ch15.. ch115') || toc.includes('ch15..ch115'), 'TOC must reflect full ch15..ch115 span');
    assert.ok(toc.includes('[[People/Elena_Vance|Elena Vance]]'), 'TOC must link resolved Elena Vance');

    // Stale Unresolved/P0001.md must be gone!
    const unresExists = await fs.access(path.join(seriesDir, 'graph_wiki/Unresolved/P0001.md')).then(() => true).catch(() => false);
    assert.equal(unresExists, false, 'Merged/resolved entity must no longer sit in Unresolved/');

    // Lines/ch115_lines.md must now link Sir Veyron AND Elena Vance AND auto-linked mention of Sir Veyron!
    const ch115LinesAfter = await fs.readFile(path.join(seriesDir, 'graph_wiki/Lines/ch115_lines.md'), 'utf8');
    assert.ok(ch115LinesAfter.includes('[[People/Sir_Veyron|Sir Veyron]]'), 'ch115 speaker line must retroactively link to Sir Veyron');
    assert.ok(ch115LinesAfter.includes('[[People/Elena_Vance|Elena Vance]]'), 'ch115 speaker line must retroactively link to Elena Vance');
    assert.ok(ch115LinesAfter.includes('[[World/Fenris_Barony|Fenris Barony]]'), 'ch115 line must link mentioned World entity');

    // People/Sir_Veyron.md must carry BOTH ch15 & ch115 sightings, BOTH ref images, his ch115 spoken line, AND Elena's mention of him!
    const veyronMd = await fs.readFile(path.join(seriesDir, 'graph_wiki/People/Sir_Veyron.md'), 'utf8');
    assert.ok(veyronMd.includes('panel:ch15:EVT_0008'));
    assert.ok(veyronMd.includes('panel:ch115:EVT_0040'));
    assert.ok(veyronMd.includes('Fenris Barony will not fall tonight.'));
    assert.ok(veyronMd.includes('Wait — is that Sir Veyron from the northern border?!'));

    const summary = getGraphSummary(db);
    assert.equal(summary.entities_unresolved, 0);
    assert.equal(summary.entities_merged, 1);
    assert.equal(summary.quarantined_noise_lines, 1);
    assert.equal(summary.reference_images, 2);
  } finally {
    db.close();
  }
});

test('Floating Dialogue Beats: ribbon re-anchoring, speaker_confidence (inferred/narrator), panel_bubble_qa, and natural Wiki order', async () => {
  const seriesDir = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-graph-bubbles-'));
  const { db } = openSeriesDb(seriesDir);
  try {
    ensureGraphSchema(db);
    const { entity: belinda } = await mintEntity(db, seriesDir, { bucket: 'people', canonicalName: 'Belinda', chapter: 'ch115' });

    // Seed a line on legacy panel key EVT_0071, then re-anchor it to ribbon:ch115:RIBBON_P0071 with inferred speaker
    const ln1 = addSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'panel:ch115:EVT_0071',
      verbatimText: 'ABOUT YOUR MOTHER, THE CAPTAIN OF THE SHADOW KNIGHTS...',
      qaStatus: 'flash_reviewed',
    });
    updateSpokenLine(db, {
      lineId: ln1.line.line_id,
      panelKey: 'ribbon:ch115:RIBBON_P0071',
      speakerQuery: belinda.entity_id,
      speakerConfidence: 'inferred',
      qaStatus: 'flash_reviewed',
      note: 'Re-anchored to floating bubble_only slice',
    });

    // Add an earlier floating beat on RIBBON_P0070 + a Narrator box on RIBBON_P0068
    addSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'ribbon:ch115:RIBBON_P0070',
      verbatimText: "ONCE THIS WAR IS OVER, I'LL TELL YOU EVERYTHING.",
      speakerQuery: belinda.entity_id,
      speakerConfidence: 'inferred',
      qaStatus: 'flash_reviewed',
    });
    addSpokenLine(db, {
      chapter: 'ch115',
      panelKey: 'ribbon:ch115:RIBBON_P0068',
      verbatimText: 'TWENTY YEARS AGO, THE SHADOW KNIGHTS VANISHED.',
      speakerQuery: 'Narrator',
      speakerConfidence: 'narrator',
      qaStatus: 'flash_reviewed',
    });

    // Record panel_bubble_qa verified_empty on an SFX-only panel
    setPanelBubbleQa(db, {
      panelKey: 'ribbon:ch115:RIBBON_P0067',
      chapter: 'ch115',
      panelRole: 'art',
      qaStatus: 'verified_empty',
      note: 'Pure Korean SFX only',
    });
    const qaMap = getPanelBubbleQaMap(db);
    assert.equal(qaMap.get('ribbon:ch115:RIBBON_P0067')?.qa_status, 'verified_empty');

    await compileGraphWiki(db, seriesDir);
    const chLines = await fs.readFile(path.join(seriesDir, 'graph_wiki/Lines/ch115_lines.md'), 'utf8');
    const pos68 = chLines.indexOf('RIBBON_P0068');
    const pos70 = chLines.indexOf('RIBBON_P0070');
    const pos71 = chLines.indexOf('RIBBON_P0071');
    assert.ok(pos68 > 0 && pos70 > pos68 && pos71 > pos70, 'Wiki Lines table must sort in natural panel order (P0068 < P0070 < P0071)');
    assert.ok(chLines.includes('[[People/Belinda|Belinda]] _(inferred)_'), 'Inferred speaker must render with _(inferred)_ cue');
    assert.ok(chLines.includes('_Narrator_'), 'Narrator box must render as _Narrator_');

    const summary = getGraphSummary(db);
    assert.equal(summary.attributed_lines, 3, 'Narrator + inferred lines must both count as attributed');
  } finally {
    db.close();
  }
});
