/**
 * story-lineup-tagging.mjs
 *
 * Standalone Stage-0 / downstream annotation & focus-plan tagging module
 * (Target / Anchor / State @k / Beat / Skip marks + story_lineup.json mirror).
 *
 * Kept cleanly separated from ComixLib core mechanics (catalog, chapter order gate,
 * watermark scrubbing, non-destructive slice edits, OCR QA, and canonical Wiki).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import {
  openSeriesDb,
  appendEvent,
  getMeta,
  setMeta,
  getAllItemStates,
  upsertItemState,
} from './series-db.mjs';

export const LINEUP_SCHEMA = 'comix-story-lineup/1.0';
export const VALID_TAGS = Object.freeze(['target', 'anchor', 'state_change', 'anim_beat', 'skip']);

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function createEmptyLineup(seriesName, chapters = []) {
  return {
    schema: LINEUP_SCHEMA,
    series: seriesName,
    updated_at: new Date().toISOString(),
    chapters,
    arc_title: '',
    arc_notes: '',
    items: {},
  };
}

export function sanitizeLineupPayload(raw, seriesName, defaultChapters = []) {
  const base = createEmptyLineup(seriesName, defaultChapters);
  if (!raw || typeof raw !== 'object') return base;

  const validTagSet = new Set(VALID_TAGS);
  const cleanItems = {};
  const rawItems = raw.items && typeof raw.items === 'object' ? raw.items : {};

  for (const [key, val] of Object.entries(rawItems)) {
    if (!val || typeof val !== 'object') continue;
    const rawTags = Array.isArray(val.tags) ? val.tags : [];
    const tags = [...new Set(rawTags.filter((t) => validTagSet.has(t)))];
    const entities = Array.isArray(val.entities)
      ? [...new Set(val.entities.map((e) => String(e || '').trim()).filter(Boolean))]
      : [];
    const stateLabel = String(val.state_label || '').trim().slice(0, 80);
    const note = String(val.note || '').trim().slice(0, 500);

    if (tags.length === 0 && entities.length === 0 && !stateLabel && !note) continue;

    cleanItems[key] = {
      kind: val.kind === 'page' ? 'page' : val.kind === 'ribbon' ? 'ribbon' : (key.startsWith('ribbon:') ? 'ribbon' : key.startsWith('page:') ? 'page' : 'panel'),
      chapter: String(val.chapter || key.split(':')[1] || ''),
      id: String(val.id || key.split(':')[2] || ''),
      tags,
      entities,
      ...(stateLabel ? { state_label: stateLabel } : {}),
      ...(note ? { note } : {}),
    };
  }

  return {
    schema: LINEUP_SCHEMA,
    series: String(raw.series || seriesName),
    updated_at: new Date().toISOString(),
    chapters: Array.isArray(raw.chapters) && raw.chapters.length ? raw.chapters.map(String) : defaultChapters,
    arc_title: String(raw.arc_title || '').trim().slice(0, 160),
    arc_notes: String(raw.arc_notes || '').trim().slice(0, 2000),
    items: cleanItems,
  };
}

export async function loadLineup(seriesDir, seriesName, defaultChapters = [], db = null) {
  let ownDb = null;
  if (!db) {
    ownDb = openSeriesDb(seriesDir);
    db = ownDb.db;
  }
  try {
    const stateMap = getAllItemStates(db);
    const items = {};
    let hasDbLineup = false;

    for (const [key, st] of stateMap.entries()) {
      if (st.tags.length || st.entities.length || st.state_label || st.note) {
        hasDbLineup = true;
        items[key] = {
          kind: st.kind,
          chapter: st.chapter,
          id: st.item_id,
          tags: st.tags,
          entities: st.entities,
          ...(st.state_label ? { state_label: st.state_label } : {}),
          ...(st.note ? { note: st.note } : {}),
        };
      }
    }

    const arcTitle = getMeta(db, 'arc_title', '');
    const arcNotes = getMeta(db, 'arc_notes', '');

    if (!hasDbLineup && !arcTitle) {
      const filePath = path.join(path.resolve(seriesDir), 'story_lineup.json');
      const legacy = await readJsonSafe(filePath);
      if (legacy && typeof legacy === 'object') {
        return {
          ...createEmptyLineup(seriesName, defaultChapters),
          ...legacy,
          schema: LINEUP_SCHEMA,
          items: legacy.items && typeof legacy.items === 'object' ? legacy.items : {},
        };
      }
    }

    return {
      schema: LINEUP_SCHEMA,
      series: seriesName,
      updated_at: getMeta(db, 'lineup_updated_at', new Date().toISOString()),
      chapters: defaultChapters,
      arc_title: arcTitle,
      arc_notes: arcNotes,
      items,
    };
  } finally {
    if (ownDb) ownDb.db.close();
  }
}

export async function saveLineupAtomic(seriesDir, lineup, db = null) {
  const absSeries = path.resolve(seriesDir);
  let ownDb = null;
  if (!db) {
    ownDb = openSeriesDb(absSeries);
    db = ownDb.db;
  }
  try {
    const existing = getAllItemStates(db);
    const incomingKeys = new Set(Object.keys(lineup.items || {}));

    db.exec('BEGIN');
    try {
      setMeta(db, 'arc_title', lineup.arc_title || '');
      setMeta(db, 'arc_notes', lineup.arc_notes || '');
      setMeta(db, 'lineup_updated_at', lineup.updated_at);

      for (const [key, st] of existing.entries()) {
        if (!incomingKeys.has(key) && (st.tags.length || st.entities.length || st.state_label || st.note)) {
          upsertItemState(db, { key, kind: st.kind, chapter: st.chapter, id: st.item_id }, {
            tags: [],
            entities: [],
            state_label: '',
            note: '',
          });
        }
      }
      for (const [key, val] of Object.entries(lineup.items || {})) {
        upsertItemState(db, { key, kind: val.kind, chapter: val.chapter, id: val.id }, {
          tags: val.tags || [],
          entities: val.entities || [],
          state_label: val.state_label || '',
          note: val.note || '',
        });
      }
      appendEvent(db, {
        eventType: 'lineup.saved',
        actor: 'tagging-module',
        payload: { marked_count: incomingKeys.size, arc_title: lineup.arc_title || '' },
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    const filePath = path.join(absSeries, 'story_lineup.json');
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    const text = JSON.stringify(lineup, null, 2) + '\n';
    await fs.writeFile(tmpPath, text, 'utf8');
    await fs.rename(tmpPath, filePath);
    return { filePath, bytes: Buffer.byteLength(text, 'utf8') };
  } finally {
    if (ownDb) ownDb.db.close();
  }
}

export function deriveIngestionFocus(catalog, lineup) {
  const itemsMap = lineup?.items || {};
  const byChapter = {};
  const invariantAnchors = [];
  const stateChanges = [];
  const animBeats = [];
  const transformsSummary = {
    rotated: 0,
    wm_scrubbed: 0,
    non_story_quarantined: 0,
    split_children: 0,
    merged_targets: 0,
  };

  for (const chInfo of catalog.chapters) {
    byChapter[chInfo.chapter] = {
      chapter: chInfo.chapter,
      completeness_status: chInfo.verification?.completeness_status || 'UNVERIFIED',
      total_panels: chInfo.panel_count,
      target_ids: [],
      skip_ids: [],
      non_story_ids: [],
      anchor_ids: [],
      state_change_ids: [],
      anim_beat_ids: [],
      unmarked_count: 0,
      unsighted_target_ids: [],
    };
  }

  for (const panel of catalog.panels) {
    const chBucket = byChapter[panel.chapter];
    if (!chBucket) continue;

    if (panel.rotation_deg) transformsSummary.rotated++;
    if (panel.wm_scrubbed) transformsSummary.wm_scrubbed++;
    if (panel.is_non_story) transformsSummary.non_story_quarantined++;
    if (panel.split_parent_key) transformsSummary.split_children++;
    if (panel.merged_from?.length) transformsSummary.merged_targets++;

    const mark = itemsMap[panel.key];
    const tags = new Set(mark?.tags || []);
    const isNonStory = Boolean(panel.is_non_story);
    const isSkip = isNonStory || tags.has('skip');
    const isTarget = !isSkip && (tags.has('target') || tags.has('anchor') || tags.has('state_change') || tags.has('anim_beat'));

    if (isNonStory) {
      chBucket.non_story_ids.push(panel.id);
    } else if (isSkip) {
      chBucket.skip_ids.push(panel.id);
    } else if (isTarget) {
      chBucket.target_ids.push(panel.id);
      if (!panel.sighted) chBucket.unsighted_target_ids.push(panel.id);
    } else {
      chBucket.unmarked_count++;
    }

    if (!isNonStory && tags.has('anchor')) {
      chBucket.anchor_ids.push(panel.id);
      invariantAnchors.push({
        chapter: panel.chapter,
        event_id: panel.id,
        entities: mark.entities?.length ? mark.entities : panel.entities,
        rotation_deg: panel.rotation_deg,
        wm_scrubbed: panel.wm_scrubbed,
        note: mark.note || '',
        image_rel: panel.image_rel,
      });
    }
    if (!isNonStory && tags.has('state_change')) {
      chBucket.state_change_ids.push(panel.id);
      stateChanges.push({
        chapter: panel.chapter,
        event_id: panel.id,
        state_label: mark.state_label || 'state_shift',
        entities: mark.entities?.length ? mark.entities : panel.entities,
        note: mark.note || '',
        image_rel: panel.image_rel,
      });
    }
    if (!isNonStory && tags.has('anim_beat')) {
      chBucket.anim_beat_ids.push(panel.id);
      animBeats.push({
        beat_index: animBeats.length + 1,
        chapter: panel.chapter,
        event_id: panel.id,
        entities: mark.entities?.length ? mark.entities : panel.entities,
        rotation_deg: panel.rotation_deg,
        state_label: mark.state_label || null,
        note: mark.note || '',
        image_rel: panel.image_rel,
      });
    }
  }

  const chapterList = Object.values(byChapter);
  const totalPanels = chapterList.reduce((s, c) => s + c.total_panels, 0);
  const totalTargets = chapterList.reduce((s, c) => s + c.target_ids.length, 0);
  const totalSkipped = chapterList.reduce((s, c) => s + c.skip_ids.length, 0);
  const totalNonStory = chapterList.reduce((s, c) => s + c.non_story_ids.length, 0);
  const totalUnsightedTargets = chapterList.reduce((s, c) => s + c.unsighted_target_ids.length, 0);

  return {
    schema: 'comix-story-lineup-focus/1.0',
    series: catalog.series,
    generated_at: new Date().toISOString(),
    arc_title: lineup?.arc_title || '',
    totals: {
      chapters: chapterList.length,
      total_panels: totalPanels,
      target_panels: totalTargets,
      skipped_panels: totalSkipped,
      non_story_panels: totalNonStory,
      unmarked_panels: totalPanels - totalTargets - totalSkipped - totalNonStory,
      unsighted_target_panels: totalUnsightedTargets,
      invariant_anchors: invariantAnchors.length,
      state_changes: stateChanges.length,
      anim_beats: animBeats.length,
    },
    transforms: transformsSummary,
    chapters: chapterList,
    invariant_anchors: invariantAnchors,
    state_changes: stateChanges,
    anim_beats: animBeats,
  };
}

/**
 * Optional HTTP sub-handler for Stage-0 tagging APIs (/api/lineup, /api/focus-plan).
 * Returns true if the request was handled by the tagging module.
 */
export async function handleTaggingRequest(req, res, pathname, { absSeries, db, dbPath, loadCatalogFresh, readJsonBody, sendJson }) {
  if (req.method === 'GET' && pathname === '/api/lineup') {
    const catalog = await loadCatalogFresh();
    const lineup = await loadLineup(absSeries, catalog.series, catalog.chapters.map((c) => c.chapter), db);
    sendJson(res, 200, lineup);
    return true;
  }

  if (req.method === 'PUT' && pathname === '/api/lineup') {
    const catalog = await loadCatalogFresh();
    const parsed = await readJsonBody(req);
    const clean = sanitizeLineupPayload(parsed, catalog.series, catalog.chapters.map((c) => c.chapter));
    const saved = await saveLineupAtomic(absSeries, clean, db);
    const focus = deriveIngestionFocus(catalog, clean);
    sendJson(res, 200, {
      ok: true,
      saved_path: saved.filePath,
      db_path: dbPath,
      bytes: saved.bytes,
      updated_at: clean.updated_at,
      totals: focus.totals,
    });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/focus-plan') {
    const catalog = await loadCatalogFresh();
    const lineup = await loadLineup(absSeries, catalog.series, catalog.chapters.map((c) => c.chapter), db);
    const focus = deriveIngestionFocus(catalog, lineup);
    sendJson(res, 200, focus);
    return true;
  }

  return false;
}
