/**
 * story-lineup-data.mjs
 *
 * SQLite-backed catalog builder, atomic lineup persistence, focus-plan derivator,
 * and HTTP router for the ComixLibrary Story Lineup & Slice Workbench.
 *
 * Immutable source guarantee:
 *   00_source_as_is/ and 01_derived_hards/ are READ-ONLY.
 *   All edits (rotate, split, merge, wm-scrub, non-story, tags) persist in
 *   <seriesDir>/comix_events.db (SQLite WAL) + derived files under
 *   01_work_slices/, 01_work_pages/, and 02_clean_plates/.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { gzipSync, brotliCompressSync, constants as zlibConstants } from 'node:zlib';
import { createReadStream, existsSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { renderLineupHtml } from './story-lineup-ui.mjs';
import {
  openSeriesDb,
  appendEvent,
  listEvents,
  getMeta,
  setMeta,
  getChapterVerifications,
  getAllItemStates,
  getDerivedChildrenByParent,
  upsertItemState,
  verifyChapterIntoDb,
  verifyOrderIntoDb,
  lockChapterOrder,
  unlockChapterOrder,
  assertOrderVerified,
  applyReorder,
  clearAutoSkippedWatermarks,
  applyRotate,
  applySplit,
  applyMerge,
  applyScrubWatermark,
  applyNonStory,
  applyReset,
  CLEANUP_MARK_TYPES,
  getCleanupMarksMap,
  setCleanupMark,
  bulkSetCleanupMark,
  getPipelineStateMap,
  upsertPanelStage,
  detectBridgeSplits,
  applyMultiSplit,
  applyResetSplit,
  seedSplitChildrenFromParent,
  getPanelTagsMap,
  setPanelTag,
  upsertEntityRefParts,
  getDbRevision,
  applyTraceIsolateObject,
  listDesignLayers,
  listDesignLayerCountsByDoc,
  updateDesignLayer,
  deleteDesignLayer,
  buildInteractiveCompositeSvg,
  runPythonOp,
  closePythonWorkers,
  syncPanelFts,
  searchPanelsFts,
  hasCutAutoTrial,
  recordCutAutoTrial,
} from './series-db.mjs';
import {
  AGNOSTIC_TAG_TAXONOMY,
  deriveAgnosticTags,
  buildEntityIndex,
  buildEntityReferenceWeb,
} from './reference-web.mjs';
import { createLibraryManager } from './library-manager.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXTRACTOR_PY = path.join(THIS_DIR, 'flat_ink_extractor.py');
const BUBBLE_DETECTOR_PY = path.join(THIS_DIR, 'bubble_detector.py');
import {
  ensureRibbonSchema,
  listRibbonRuns,
  listCallouts,
  resolveCallout,
  runRibbonBatchConcurrent,
} from './ribbon-db.mjs';
import {
  ensureGraphSchema,
  getGraphSummary,
  auditSpokenLines,
  updateSpokenLine,
  addSpokenLine,
  getOcrQaSummary,
  getOcrReviewDiffs,
  setPanelBubbleQa,
  getPanelBubbleQaMap,
  getPanelScenesMap,
  upsertPanelScene,
  listEntities,
  rebuildGraphEdges,
} from './story-graph.mjs';
import { compileGraphWiki } from './graph-wiki-compiler.mjs';
import { compileSceneWiki } from './scene-wiki-compiler.mjs';
import { createAdminStore } from './admin-settings.mjs';
import {
  LINEUP_SCHEMA,
  VALID_TAGS,
  createEmptyLineup,
  sanitizeLineupPayload,
  loadLineup,
  saveLineupAtomic,
  deriveIngestionFocus,
  handleTaggingRequest,
} from './story-lineup-tagging.mjs';

export {
  LINEUP_SCHEMA,
  VALID_TAGS,
  createEmptyLineup,
  sanitizeLineupPayload,
  loadLineup,
  saveLineupAtomic,
  deriveIngestionFocus,
  handleTaggingRequest,
};

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif)$/i;
const CHAPTER_DIR_RE = /^ch(\d+)$/i;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.json': 'application/json; charset=utf-8',
};

function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

const JSON_FILE_CACHE = new Map();
const JSON_FILE_CACHE_MAX = 600;

async function readJsonSafe(filePath) {
  try {
    const st = await fs.stat(filePath);
    const cached = JSON_FILE_CACHE.get(filePath);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
      return cached.data;
    }
    const data = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (JSON_FILE_CACHE.size >= JSON_FILE_CACHE_MAX) {
      const oldestKey = JSON_FILE_CACHE.keys().next().value;
      JSON_FILE_CACHE.delete(oldestKey);
    }
    JSON_FILE_CACHE.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, data });
    return data;
  } catch {
    return null;
  }
}

function toImgUrl(rel, version = '') {
  const clean = String(rel).replace(/\\/g, '/');
  const encoded = clean.split('/').map(encodeURIComponent).join('/');
  return version ? `/img/${encoded}?v=${encodeURIComponent(version.slice(0, 12))}` : `/img/${encoded}`;
}

export async function discoverChapters(seriesDir, requestedChapters = null) {
  const entries = await fs.readdir(seriesDir, { withFileTypes: true }).catch(() => []);
  const discovered = entries
    .filter((e) => e.isDirectory() && CHAPTER_DIR_RE.test(e.name))
    .map((e) => e.name)
    .sort(naturalCompare);

  if (!requestedChapters || requestedChapters.length === 0) {
    return discovered;
  }
  const allowed = new Set(requestedChapters.map((c) => c.trim().toLowerCase()));
  const filtered = discovered.filter((c) => allowed.has(c.toLowerCase()));
  return filtered.length ? filtered : discovered;
}

export function makeItemKey(kind, chapter, id) {
  return `${kind}:${chapter}:${id}`;
}

/**
 * Hydrate an item with its persisted SQLite state (rotation, merged working copy,
 * WM-scrubbed plate, non-story quarantine, clean plates).
 */
function applyStateToItem(baseItem, stateMap) {
  const st = stateMap.get(baseItem.key) || null;
  const activeRel = st?.work_rel || st?.clean_rel || baseItem.orig_image_rel;
  const activeVer = st?.work_sha256 || st?.clean_sha256 || '';
  const widthPx = st?.work_width || baseItem.orig_width_px;
  const heightPx = st?.work_height || baseItem.orig_height_px;

  return {
    ...baseItem,
    image_rel: activeRel,
    image_url: toImgUrl(activeRel, activeVer),
    orig_image_url: toImgUrl(baseItem.orig_image_rel),
    width_px: widthPx,
    height_px: heightPx,
    aspect_ratio: widthPx ? +(heightPx / widthPx).toFixed(3) : 0,
    rotation_deg: st?.rotation_deg ?? 0,
    is_non_story: Boolean(st?.is_non_story),
    wm_scrubbed: Boolean(st?.wm_scrubbed),
    merged_from: st?.merged_from || [],
    merged_into: st?.merged_into || null,
    has_work_override: Boolean(st?.work_rel || st?.clean_rel),
    text_removed_rel: st?.text_removed_rel || null,
    scene_cleaned_rel: st?.scene_cleaned_rel || null,
    custom_order: st?.custom_order ?? null,
    is_sliver: Boolean(heightPx > 0 && (heightPx < 300 || widthPx < 300)),
  };
}

function parsePageRange(refStr, fallbackPages = null) {
  if (Array.isArray(fallbackPages) && fallbackPages.length > 0) {
    const nums = fallbackPages
      .map((p) => {
        const m = String(p).match(/(\d+)/);
        return m ? parseInt(m[1], 10) : null;
      })
      .filter((n) => n !== null);
    if (nums.length) return [Math.min(...nums), Math.max(...nums)];
  }
  const matches = [...String(refStr || '').matchAll(/p(\d+)/gi)].map((m) => parseInt(m[1], 10));
  if (matches.length >= 2) return [Math.min(...matches), Math.max(...matches)];
  if (matches.length === 1) return [matches[0], matches[0]];
  return null;
}

/**
 * Align legacy chapter_two_track_ledger entries onto Ribbon panels by overlapping
 * source page range + proportional vertical height position inside each range.
 * Preserves 100% of dialogue utterances, literal actions, and entity sightings.
 */
function alignLedgerToRibbonPanels(ribbonManifest, ledgerEntries, hardEvents, slicedPanels, obsVal, failedIds) {
  const byRibbonId = new Map();
  const ribbonPanels = ribbonManifest?.panels || [];
  if (!ribbonPanels.length || !ledgerEntries?.length) return byRibbonId;

  const hardById = new Map();
  for (const ev of hardEvents?.events || []) {
    const bare = String(ev.event_id || '').replace(/^HARD_/, '');
    hardById.set(bare, ev);
  }
  const slicedById = new Map();
  for (const p of slicedPanels || []) {
    const bare = String(p.event_id || '').replace(/^HARD_/, '');
    slicedById.set(bare, p);
  }
  const quarantined = Array.isArray(ribbonManifest?.quarantined_pages) ? ribbonManifest.quarantined_pages : [];

  // Precompute page range and exact global Y spans for Ribbon panels
  const ribMeta = ribbonPanels.map((rp, idx) => {
    const range = parsePageRange(rp.source_strip_ref, rp.source_pages);
    const y0 = Number(rp.ribbon_y_start ?? 0);
    const h = Math.max(1, Number(rp.height_px || 1));
    const y1 = Number(rp.ribbon_y_end ?? (y0 + h));
    return {
      id: rp.event_id,
      idx,
      y0,
      y1,
      h,
      pStart: range ? range[0] : idx + 1,
      pEnd: range ? range[1] : idx + 1,
    };
  });

  // Group legacy entries by their source_strip_ref batch
  const batches = new Map();
  for (let i = 0; i < ledgerEntries.length; i++) {
    const e = ledgerEntries[i];
    const bare = String(e.event_id || '').replace(/^HARD_/, '');
    const he = hardById.get(bare) || null;
    const sp = slicedById.get(bare) || null;
    const w = Number(he?.width_px || sp?.width_px || 0);
    const h = Number(he?.height_px || sp?.height_px || 0);
    const bbox = Array.isArray(he?.bbox_in_group) ? he.bbox_in_group : null;

    // Exclude quarantined outlier banners (e.g. 0001.webp Asura header) so they don't pollute story RIBBON_P0001
    const isQuarantinedEdge = quarantined.some((qp) =>
      Math.abs(Number(qp.width || 0) - w) <= 4 &&
      Math.abs(Number(qp.height || 0) - h) <= 4 &&
      ((qp.page_index === 1 && bbox && Number(bbox[1]) <= 10) || (qp.page_index > 1 && i === ledgerEntries.length - 1))
    );
    if (isQuarantinedEdge) continue;

    const key = String(he?.source_group || e.source_strip_ref || `__idx_${i}`);
    const list = batches.get(key) || [];
    list.push({ entry: e, he, sp, bbox, h: Math.max(1, h || 1), seq: i });
    batches.set(key, list);
  }

  for (const [, batchEntries] of batches.entries()) {
    const firstRange = parsePageRange(batchEntries[0].he?.source_strip_ref || batchEntries[0].entry.source_strip_ref);
    let candidates = ribMeta;
    if (firstRange) {
      const [bStart, bEnd] = firstRange;
      const overlapping = ribMeta.filter((r) => r.pEnd >= bStart && r.pStart <= bEnd);
      if (overlapping.length > 0) candidates = overlapping;
    }

    // Direct pixel-space alignment in Ribbon coordinates (immune to chunk-end seam-bridged drift!)
    const modalRibW = Number(ribbonManifest?.summary?.modal_width_px || ribbonPanels[0]?.width_px || 900);
    const ribMinY = candidates[0].y0;
    const ribIntervals = candidates.map((r) => ({
      id: r.id,
      a: r.y0,
      b: r.y1,
      c: (r.y0 + r.y1) / 2,
    }));

    const allHaveBbox = batchEntries.every((x) => x.bbox && x.bbox.length >= 4);
    let legIntervals;
    if (allHaveBbox) {
      const legMinY = Number(batchEntries[0].bbox[1]);
      // Scale factor from legacy stitched chunk width to modal Ribbon width (e.g. 1532/900 or 900/900)
      const batchW = Math.max(...batchEntries.map((x) => Number(x.he?.width_px || x.bbox[2] || modalRibW)));
      const scale = batchW > 0 && modalRibW > 0 ? (batchW / modalRibW) : 1;
      legIntervals = batchEntries.map((x) => {
        const y0 = ribMinY + (Number(x.bbox[1]) - legMinY) / scale;
        const y1 = y0 + Number(x.bbox[3]) / scale;
        return { entry: x.entry, a: y0, b: y1, c: (y0 + y1) / 2 };
      });
    } else {
      const ribMaxY = candidates[candidates.length - 1].y1;
      const ribSpan = Math.max(1, ribMaxY - ribMinY);
      const totalLegH = batchEntries.reduce((s, x) => s + x.h, 0) || 1;
      let cumLeg = 0;
      legIntervals = batchEntries.map((x) => {
        const a = ribMinY + (cumLeg / totalLegH) * ribSpan;
        const b = ribMinY + ((cumLeg + x.h) / totalLegH) * ribSpan;
        cumLeg += x.h;
        return { entry: x.entry, a, b, c: (a + b) / 2 };
      });
    }

    for (const ev of legIntervals) {
      const entry = ev.entry;
      let best = ribIntervals[0];
      let bestScore = -Infinity;
      for (let j = 0; j < ribIntervals.length; j++) {
        const r = ribIntervals[j];
        const overlap = Math.max(0, Math.min(ev.b, r.b) - Math.max(ev.a, r.a));
        const dist = Math.abs(ev.c - r.c);
        const score = overlap * 10 - dist;
        if (score > bestScore) {
          bestScore = score;
          best = r;
        }
      }

      const bare = String(entry.event_id || '').replace(/^HARD_/, '');
      const trackA = entry.track_a_happening || {};
      const trackB = entry.track_b_said || {};
      const action = String(trackA.literal_action || '').trim();
      const isBoilerplate = /^(?:dialogue|silent\s+physical\s+action)\s+hard\s+panel\s*\(/i.test(action);
      const utterances = (trackB.utterances || [])
        .map((u) => (u?.verbatim_text || '').trim())
        .filter(Boolean);
      const entities = Array.isArray(trackA.entities_present) ? trackA.entities_present : [];
      const sighted = Boolean(
        action && !isBoilerplate && !failedIds.has(bare) && (obsVal?.ok === true || trackA.status === 'SIGHTED_LITERAL')
      );

      const acc = byRibbonId.get(best.id) || {
        entities: [],
        utterances: [],
        actions: [],
        sighted: false,
        obs_failed: false,
        legacy_event_ids: [],
      };
      for (const ent of entities) {
        if (ent && !acc.entities.includes(ent)) acc.entities.push(ent);
      }
      for (const u of utterances) {
        if (u && !acc.utterances.includes(u)) acc.utterances.push(u);
      }
      if (action && !isBoilerplate) acc.actions.push(action);
      if (sighted) acc.sighted = true;
      if (failedIds.has(bare)) acc.obs_failed = true;
      acc.legacy_event_ids.push(bare);
      byRibbonId.set(best.id, acc);
    }
  }

  return byRibbonId;
}

export async function scanRibbonWatermarksForChapter(absSeries, chapter) {
  const ribDir = path.join(absSeries, chapter, '01_ribbon_panels');
  const manifest = await readJsonSafe(path.join(ribDir, 'ribbon_manifest.json'));
  if (!manifest?.panels?.length) {
    return { ok: true, chapter, scanned: 0, detected: 0, watermarks_by_file: {} };
  }
  const filePaths = manifest.panels
    .map((rp) => path.join(absSeries, chapter, String(rp.image_file || '').replace(/\\/g, '/')))
    .filter(Boolean);

  const tmpOut = path.join(os.tmpdir(), `ribbon_wm_${chapter}_${process.pid}_${Date.now()}.json`);
  try {
    await execFileAsync('python', [EXTRACTOR_PY, '--scan-watermarks-only', '--inputs', ...filePaths, '--out-json', tmpOut], {
      maxBuffer: 16 * 1024 * 1024,
    });
    const parsed = JSON.parse(await fs.readFile(tmpOut, 'utf8'));
    const rows = Array.isArray(parsed) ? parsed : (parsed.files || []);
    const byFile = {};
    let detected = 0;
    for (const row of rows) {
      const fname = path.basename(String(row.file || ''));
      const wms = Array.isArray(row.visual_watermarks) ? row.visual_watermarks : [];
      byFile[fname] = { dhash64: row.dhash64 || null, visual_watermarks: wms };
      if (wms.length > 0) detected++;
    }
    const cachePath = path.join(ribDir, 'ribbon_watermarks.json');
    const payload = {
      schema: 'comix-ribbon-watermarks/1.0',
      chapter,
      scanned_at: new Date().toISOString(),
      scanned: rows.length,
      detected,
      by_file: byFile,
    };
    const tmpCache = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
    await fs.writeFile(tmpCache, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    await fs.rename(tmpCache, cachePath);
    return { ok: true, chapter, scanned: rows.length, detected, cache_path: cachePath };
  } finally {
    await fs.unlink(tmpOut).catch(() => {});
  }
}

export async function scanRibbonBubblesForChapter(absSeries, chapter) {
  const ribDir = path.join(absSeries, chapter, '01_ribbon_panels');
  const manifest = await readJsonSafe(path.join(ribDir, 'ribbon_manifest.json'));
  if (!manifest?.panels?.length) {
    return { ok: true, chapter, scanned: 0, with_bubbles: 0 };
  }
  await execFileAsync(
    'python',
    [BUBBLE_DETECTOR_PY, '--series-dir', absSeries, '--chapters', chapter, '--write-cache'],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const cachePath = path.join(ribDir, 'ribbon_bubbles.json');
  const parsed = await readJsonSafe(cachePath);
  const byId = parsed?.panels || parsed?.by_file || {};
  const entries = Object.values(byId);
  const withBubbles = entries.filter((e) => e?.has_speech_bubble || e?.has_bubble || (e?.bubble_clusters || 0) > 0 || (e?.bubble_count || 0) > 0).length;
  return {
    ok: true,
    chapter,
    scanned: entries.length,
    with_bubbles: withBubbles,
    cache_path: cachePath,
  };
}

export async function buildSeriesCatalog(seriesDir, requestedChapters = null, { db = null } = {}) {
  const absSeries = path.resolve(seriesDir);
  const seriesName = path.basename(absSeries);
  const chapterNames = await discoverChapters(absSeries, requestedChapters);

  let ownDb = null;
  if (!db) {
    ownDb = openSeriesDb(absSeries);
    db = ownDb.db;
  }

  try {
    ensureRibbonSchema(db);
    ensureGraphSchema(db);
    const verifications = getChapterVerifications(db);
    const ribbonRunsByCh = new Map(listRibbonRuns(db).map((r) => [r.chapter, r]));
    const openCallouts = listCallouts(db, { status: 'open' });
    const graphSummary = getGraphSummary(db);
    const stateMap = getAllItemStates(db);
    const childrenByParent = getDerivedChildrenByParent(db);
    const bubbleQaMap = getPanelBubbleQaMap(db);
    const cleanupMarksMap = getCleanupMarksMap(db);
    const pipelineStateMap = getPipelineStateMap(db);
    const panelTagsMap = getPanelTagsMap(db);
    const scenesMap = getPanelScenesMap(db);
    // Published crops are immutable image blobs tied to exact panel-coordinate boxes.
    const publishedByPanel = new Map();
    try {
      const rows = db.prepare(`
        SELECT dl.id, dl.doc_key, dl.entity_id, dl.label, dl.bbox_json, dl.meta_json, pb.rel_path
        FROM design_layers dl JOIN pixel_blobs pb ON pb.blob_hash = dl.blob_hash
        WHERE dl.visible = 1 AND dl.layer_kind = 'object_cutout' AND pb.rel_path != ''
        ORDER BY dl.id`).all();
      for (const row of rows) {
        let bbox, meta;
        try { bbox = JSON.parse(row.bbox_json); meta = JSON.parse(row.meta_json || '{}'); } catch { continue; }
        if (!bbox || !['x', 'y', 'w', 'h'].every((key) => Number.isFinite(Number(bbox[key]))) || Number(bbox.w) <= 0 || Number(bbox.h) <= 0) continue;
        const [, chapter, panelId] = String(row.doc_key).split(':');
        if (!chapter || !panelId) continue;
        const crop = {
          id: row.id, entity_id: row.entity_id || null, panel_key: row.doc_key,
          chapter, panel_id: panelId, label: row.label,
          category: meta.category || 'object',
          bbox: Object.fromEntries(['x', 'y', 'w', 'h'].map((key) => [key, Number(bbox[key])])),
          crop_url: toImgUrl(row.rel_path),
        };
        const list = publishedByPanel.get(row.doc_key) || [];
        list.push(crop);
        publishedByPanel.set(row.doc_key, list);
      }
    } catch (error) {
      if (!/no such table/i.test(error.message)) throw error;
    }

    const allActiveEntities = listEntities(db, { includeMerged: false });
    const entNameById = new Map();
    const toUiEnt = (e) => {
      const display = e.canonical_name || (e.handle ? `${e.handle} (${e.entity_id})` : e.entity_id);
      entNameById.set(e.entity_id, e.canonical_name || e.handle || e.entity_id);
      return {
        entity_id: e.entity_id,
        bucket: e.bucket,
        display_name: display,
        canonical_slug: e.canonical_slug || '',
        status: e.status,
      };
    };
    const allUiEntities = allActiveEntities.map(toUiEnt);
    const peopleEntities = allUiEntities.filter((e) => e.bucket === 'people');
    const worldEntities = allUiEntities.filter((e) => e.bucket === 'world');
    const objectEntities = allUiEntities.filter((e) => e.bucket === 'objects');

    const wikiCompiledAt = getMeta(db, 'graph_wiki_compiled_at') || '';

    const enrichScene = (sc) => {
      if (!sc) return null;
      return {
        ...sc,
        setting_name: sc.setting_name || (sc.setting_entity_id ? (entNameById.get(sc.setting_entity_id) || sc.setting_entity_id) : ''),
      };
    };

    const computePanelPipeline = (item, scene, marksArr, persisted) => {
      const markSet = new Set(marksArr);
      const lines = item.spoken_lines || [];

      const s1 = (markSet.has('needs_split') || markSet.has('needs_rotate')) ? 'NEEDS_ACTION' : 'PASS';
      const s2 = markSet.has('needs_wm_clean')
        ? 'NEEDS_ACTION'
        : (item.has_watermark && !item.wm_scrubbed ? 'NEEDS_ACTION' : 'PASS');

      let s3 = 'PASS';
      if (markSet.has('needs_ocr_fix') || item.missing_ocr_bubble || item.has_ocr_suspect) {
        s3 = 'NEEDS_ACTION';
      } else if (lines.some((l) => l.qa_status === 'raw_ocr')) {
        s3 = 'PENDING';
      } else if (item.split_parent_key && persisted?.s3_ocr === 'PENDING') {
        s3 = 'PENDING';
      }

      let s4 = 'PENDING';
      if (markSet.has('needs_scene_scan')) {
        s4 = 'NEEDS_ACTION';
      } else if (scene && scene.qa_status === 'inherited_draft') {
        s4 = 'PENDING';
      } else if (scene && (scene.objective_action || '').trim().length > 0) {
        if (persisted?.s4_scene === 'STALE') s4 = 'STALE';
        else s4 = 'PASS';
      }

      let s5 = 'PENDING';
      if (s3 === 'PASS' && s4 === 'PASS') {
        const unattributed = lines.some((l) => !l.speaker_entity_id && l.speaker_confidence !== 'narrator');
        s5 = unattributed ? 'PENDING' : 'PASS';
      }

      const s6 = (s1 === 'PASS' && s2 === 'PASS' && s3 === 'PASS' && s4 === 'PASS' && s5 === 'PASS' && wikiCompiledAt && (!scene?.updated_at || wikiCompiledAt >= scene.updated_at))
        ? 'PASS'
        : (wikiCompiledAt ? 'STALE' : 'PENDING');

      return {
        s1_geometry: s1,
        s2_surface: s2,
        s3_ocr: s3,
        s4_scene: s4,
        s5_graph: s5,
        s6_wiki: s6,
        all_pass: s1 === 'PASS' && s2 === 'PASS' && s3 === 'PASS' && s4 === 'PASS' && s5 === 'PASS',
      };
    };

    // Single source of truth for spoken dialogue: SQLite spoken_lines joined with speaker display names
    const spokenRows = db.prepare(`
      SELECT sl.line_id, sl.chapter, sl.panel_key, sl.seq_in_panel,
             sl.speaker_entity_id, sl.speaker_raw, sl.speaker_confidence,
             sl.verbatim_text, sl.raw_ocr_text,
             sl.is_non_story, sl.noise_reason, sl.qa_status, sl.qa_flags_json,
             sl.reviewed_by, sl.reviewed_at,
             COALESCE(e.canonical_name, CASE WHEN e.handle != '' THEN e.handle ELSE e.entity_id END) AS speaker_name
      FROM spoken_lines sl
      LEFT JOIN entities e ON e.entity_id = sl.speaker_entity_id
      ORDER BY sl.chapter_num ASC, sl.panel_key ASC, sl.seq_in_panel ASC, sl.line_id ASC
    `).all();
    const spokenByPanelKey = new Map();
    const chaptersWithSqliteLines = new Set();
    for (const r of spokenRows) {
      chaptersWithSqliteLines.add(r.chapter);
      let flags = [];
      try { flags = JSON.parse(r.qa_flags_json || '[]'); } catch { flags = []; }
      const item = {
        line_id: r.line_id,
        chapter: r.chapter,
        panel_key: r.panel_key,
        seq_in_panel: r.seq_in_panel,
        speaker_entity_id: r.speaker_entity_id || null,
        speaker_name: r.speaker_name || (r.speaker_confidence === 'narrator' ? 'Narrator' : (r.speaker_raw || null)),
        speaker_raw: r.speaker_raw || null,
        speaker_confidence: r.speaker_confidence || 'unknown',
        verbatim_text: r.verbatim_text,
        raw_ocr_text: r.raw_ocr_text || r.verbatim_text,
        is_non_story: Boolean(r.is_non_story),
        noise_reason: r.noise_reason || '',
        qa_status: r.qa_status || 'raw_ocr',
        qa_flags: flags,
        reviewed_by: r.reviewed_by || '',
        reviewed_at: r.reviewed_at || null,
      };
      const arr = spokenByPanelKey.get(r.panel_key) || [];
      arr.push(item);
      spokenByPanelKey.set(r.panel_key, arr);
    }

    const computeLineMeta = (linesList) => {
      const active = linesList.filter((l) => !l.is_non_story);
      const hasSuspect = active.some((l) => l.qa_status === 'suspect');
      const allVerified = active.length > 0 && active.every((l) => l.qa_status === 'human_verified' || l.qa_status === 'flash_reviewed' || l.qa_status === 'verified');
      const state = !active.length ? 'none' : hasSuspect ? 'suspect' : allVerified ? 'verified' : 'raw';
      return { active, hasSuspect, state };
    };

    const entityCounts = new Map();
    const chapters = [];
    const panelItems = [];
    const ribbonItems = [];
    const pageItems = [];
    const allItemsByKey = new Map();
    const attachCutouts = (item) => {
      item.published_cutouts = publishedByPanel.get(item.key) || [];
      return item;
    };

    for (const ch of chapterNames) {
      const chDir = path.join(absSeries, ch);
      const idxDir = path.join(chDir, '02_canon_wiki_index');
      const srcDir = path.join(chDir, '00_source_as_is');

      const [sliced, hardEvents, ribbonManifest, ribbonWmCache, ribbonBubbleCache, obsVal, ledger, review, srcEntries] = await Promise.all([
        readJsonSafe(path.join(idxDir, 'panel_sliced_manifest.json')),
        readJsonSafe(path.join(chDir, '01_derived_hards', 'derived_hard_events.json')),
        readJsonSafe(path.join(chDir, '01_ribbon_panels', 'ribbon_manifest.json')),
        readJsonSafe(path.join(chDir, '01_ribbon_panels', 'ribbon_watermarks.json')),
        readJsonSafe(path.join(chDir, '01_ribbon_panels', 'ribbon_bubbles.json')),
        readJsonSafe(path.join(idxDir, 'panel_observed_validation.json')),
        readJsonSafe(path.join(idxDir, 'chapter_two_track_ledger.json')),
        readJsonSafe(path.join(idxDir, 'chapter_review_packet.json')),
        fs.readdir(srcDir).catch(() => []),
      ]);

      const ledgerById = new Map();
      for (const entry of ledger?.entries || []) {
        const bare = String(entry.event_id || '').replace(/^HARD_/, '');
        ledgerById.set(bare, entry);
      }

      const failedIds = new Set(
        (obsVal?.failures || []).map((f) => String(f.event_id || '').replace(/^HARD_/, '')).filter(Boolean)
      );

      let chapterActivePanels = 0;
      let chapterSightedPanels = 0;

      for (let idx = 0; idx < (sliced?.panels || []).length; idx++) {
        const p = sliced.panels[idx];
        const le = ledgerById.get(p.event_id) || null;
        const trackA = le?.track_a_happening || {};
        const trackB = le?.track_b_said || {};
        const entities = Array.isArray(trackA.entities_present) ? trackA.entities_present : [];
        for (const ent of entities) {
          if (!ent || /^(FX_|PROP_|WEAP_|Unidentified_)/.test(ent)) continue;
          entityCounts.set(ent, (entityCounts.get(ent) || 0) + 1);
        }

        const relImage = String(p.image_file || '').replace(/\\/g, '/');
        const origRel = `${ch}/${relImage}`;
        const parentKey = makeItemKey('panel', ch, p.event_id);

        const dbLinesForPanel = spokenByPanelKey.get(parentKey) || [];
        const useSqlitePanel = chaptersWithSqliteLines.has(ch);
        const lineMetaPanel = computeLineMeta(dbLinesForPanel);
        const utterances = useSqlitePanel
          ? lineMetaPanel.active.map((l) => l.verbatim_text)
          : (trackB.utterances || []).map((u) => (u?.verbatim_text || '').trim()).filter(Boolean);

        const action = String(trackA.literal_action || '').trim();
        const isBoilerplate = /^(?:dialogue|silent\s+physical\s+action)\s+hard\s+panel\s*\(/i.test(action);
        const sighted = Boolean(
          action && !isBoilerplate && !failedIds.has(p.event_id) && (obsVal?.ok === true || trackA.status === 'SIGHTED_LITERAL')
        );

        const baseItem = {
          key: parentKey,
          kind: 'panel',
          chapter: ch,
          id: p.event_id,
          seq: Number(p.event_seq ?? idx + 1),
          file_name: p.file_name || path.basename(relImage),
          orig_image_rel: origRel,
          orig_width_px: Number(p.width_px || 0),
          orig_height_px: Number(p.height_px || 0),
          source_strip_ref: le?.source_strip_ref || null,
          slice_verdict: p.slice_verdict || 'PASS',
          warnings: Array.isArray(p.warnings) ? p.warnings : [],
          visual_watermarks: Array.isArray(p.visual_watermarks) ? p.visual_watermarks : [],
          has_watermark: Array.isArray(p.visual_watermarks) && p.visual_watermarks.length > 0,
          sighted,
          obs_failed: failedIds.has(p.event_id),
          entities,
          literal_action: isBoilerplate ? '' : action,
          utterances,
          spoken_lines: lineMetaPanel.active,
          has_ocr_suspect: lineMetaPanel.hasSuspect,
          ocr_qa_state: lineMetaPanel.state,
          split_parent_key: null,
        };

        const hydratedParent = attachCutouts(applyStateToItem(baseItem, stateMap));
        allItemsByKey.set(hydratedParent.key, hydratedParent);

        // If absorbed via merge into another slice, skip from active visual strip
        if (hydratedParent.merged_into) continue;

        // If split into derived children, render children in exact reading position
        const splitKids = childrenByParent.get(parentKey);
        if (splitKids && splitKids.length) {
          for (const kid of splitKids) {
            const kidBase = {
              ...baseItem,
              key: kid.child_key,
              id: kid.child_id,
              file_name: path.basename(kid.rel_path),
              orig_image_rel: kid.rel_path,
              orig_width_px: kid.width_px,
              orig_height_px: kid.height_px,
              split_parent_key: parentKey,
              visual_watermarks: [],
              has_watermark: false,
            };
            const hydratedKid = attachCutouts(applyStateToItem(kidBase, stateMap));
            panelItems.push(hydratedKid);
            allItemsByKey.set(hydratedKid.key, hydratedKid);
            chapterActivePanels++;
            if (hydratedKid.sighted) chapterSightedPanels++;
          }
        } else {
          panelItems.push(hydratedParent);
          chapterActivePanels++;
          if (hydratedParent.sighted) chapterSightedPanels++;
        }
      }

      const sourceFiles = srcEntries.filter((f) => IMAGE_EXT_RE.test(f)).sort(naturalCompare);
      let chapterActivePages = 0;
      for (let idx = 0; idx < sourceFiles.length; idx++) {
        const fname = sourceFiles[idx];
        const pageId = path.basename(fname, path.extname(fname));
        const origRel = `${ch}/00_source_as_is/${fname}`;
        const parentKey = makeItemKey('page', ch, pageId);

        const basePage = {
          key: parentKey,
          kind: 'page',
          chapter: ch,
          id: `P_${pageId}`,
          seq: idx + 1,
          file_name: fname,
          orig_image_rel: origRel,
          orig_width_px: 0,
          orig_height_px: 0,
          source_strip_ref: `${ch}:p${pageId}`,
          slice_verdict: 'SOURCE',
          warnings: [],
          visual_watermarks: [],
          has_watermark: false,
          sighted: false,
          obs_failed: false,
          entities: [],
          literal_action: '',
          utterances: [],
          split_parent_key: null,
        };

        const hydratedPage = attachCutouts(applyStateToItem(basePage, stateMap));
        allItemsByKey.set(hydratedPage.key, hydratedPage);
        if (hydratedPage.merged_into) continue;

        const splitKids = childrenByParent.get(parentKey);
        if (splitKids && splitKids.length) {
          for (const kid of splitKids) {
            const kidBase = {
              ...basePage,
              key: kid.child_key,
              id: kid.child_id,
              file_name: path.basename(kid.rel_path),
              orig_image_rel: kid.rel_path,
              orig_width_px: kid.width_px,
              orig_height_px: kid.height_px,
              split_parent_key: parentKey,
            };
            const hydratedKid = attachCutouts(applyStateToItem(kidBase, stateMap));
            pageItems.push(hydratedKid);
            allItemsByKey.set(hydratedKid.key, hydratedKid);
            chapterActivePages++;
          }
        } else {
          pageItems.push(hydratedPage);
          chapterActivePages++;
        }
      }

      const ribbonStoryMap = alignLedgerToRibbonPanels(
        ribbonManifest,
        ledger?.entries || [],
        hardEvents,
        sliced?.panels || [],
        obsVal,
        failedIds
      );
      const ribbonWmByFile = ribbonWmCache?.by_file || {};
      const ribbonBubblesById = ribbonBubbleCache?.panels || {};
      const chRibbonStart = ribbonItems.length;
      let chapterActiveRibbon = 0;
      let chapterRibbonWmCount = 0;
      for (let idx = 0; idx < (ribbonManifest?.panels || []).length; idx++) {
        const rp = ribbonManifest.panels[idx];
        const relImg = String(rp.image_file || '').replace(/\\/g, '/');
        const origRel = `${ch}/${relImg}`;
        const parentKey = makeItemKey('ribbon', ch, rp.event_id);
        const fname = rp.file_name || path.basename(relImg);
        const wmEntry = ribbonWmByFile[fname];
        const visualWms = Array.isArray(wmEntry?.visual_watermarks) ? wmEntry.visual_watermarks : [];
        if (visualWms.length > 0) chapterRibbonWmCount++;
        const storyAlign = ribbonStoryMap.get(rp.event_id) || null;
        const legacyIds = storyAlign?.legacy_event_ids || [];
        const gatheredDbLines = [];
        const seenLineIds = new Set();
        for (const k of [parentKey, ...legacyIds.map((evId) => makeItemKey('panel', ch, evId))]) {
          for (const ln of spokenByPanelKey.get(k) || []) {
            if (!seenLineIds.has(ln.line_id)) {
              seenLineIds.add(ln.line_id);
              gatheredDbLines.push(ln);
            }
          }
        }
        const useSqliteRib = chaptersWithSqliteLines.has(ch);
        const ribLineMeta = computeLineMeta(gatheredDbLines);
        const ribUtterances = useSqliteRib
          ? ribLineMeta.active.map((l) => l.verbatim_text)
          : (storyAlign?.utterances || []);
        const bubbleDet = ribbonBubblesById[rp.event_id] || null;
        const bubbleQa = bubbleQaMap.get(parentKey) || null;
        const panelRole = bubbleQa?.panel_role || bubbleDet?.panel_role || 'art';
        const hasDetectedBubble = Boolean(bubbleDet?.has_speech_bubble);
        const baseRibbon = {
          key: parentKey,
          kind: 'ribbon',
          chapter: ch,
          id: rp.event_id,
          seq: Number(rp.event_seq ?? idx + 1),
          file_name: fname,
          orig_image_rel: origRel,
          orig_width_px: Number(rp.width_px || 0),
          orig_height_px: Number(rp.height_px || 0),
          source_strip_ref: rp.source_strip_ref || null,
          slice_verdict: 'RIBBON',
          warnings: Array.isArray(rp.flags) ? rp.flags : [],
          crossed_page_seam: Boolean(rp.crossed_page_seam),
          soft_seams: Array.isArray(rp.soft_seams) ? rp.soft_seams : [],
          visual_watermarks: visualWms,
          has_watermark: visualWms.length > 0,
          sighted: Boolean(storyAlign?.sighted),
          obs_failed: Boolean(storyAlign?.obs_failed),
          entities: storyAlign?.entities || [],
          literal_action: storyAlign?.actions?.join(' ') || '',
          utterances: ribUtterances,
          spoken_lines: ribLineMeta.active,
          has_ocr_suspect: ribLineMeta.hasSuspect,
          ocr_qa_state: ribLineMeta.state,
          panel_role: panelRole,
          has_detected_bubble: hasDetectedBubble,
          bubble_qa_status: bubbleQa?.qa_status || '',
          missing_ocr_bubble: false,
          legacy_event_ids: legacyIds,
          split_parent_key: null,
        };
        const hydrated = attachCutouts(applyStateToItem(baseRibbon, stateMap));
        hydrated.missing_ocr_bubble = Boolean(
          !hydrated.is_non_story &&
          ribLineMeta.active.length === 0 &&
          hasDetectedBubble &&
          bubbleQa?.qa_status !== 'verified_empty'
        );
        const parentMarksDetail = cleanupMarksMap.get(parentKey) || [];
        const parentMarks = parentMarksDetail.map((m) => m.mark);
        const parentScene = enrichScene(scenesMap.get(parentKey) || null);
        hydrated.cleanup_marks = parentMarks;
        hydrated.cleanup_marks_detail = parentMarksDetail;
        hydrated.scene = parentScene;
        if (parentScene) {
          if (parentScene.panel_role) hydrated.panel_role = parentScene.panel_role;
          const sceneEntNames = [
            ...(parentScene.people || []).map((x) => x.name).filter(Boolean),
            ...(parentScene.objects || []).map((x) => x.name).filter(Boolean),
          ];
          if (sceneEntNames.length) hydrated.entities = sceneEntNames;
        }
        hydrated.pipeline = computePanelPipeline(hydrated, parentScene, parentMarks, pipelineStateMap.get(parentKey));
        const tagInfo = deriveAgnosticTags(hydrated, panelTagsMap.get(parentKey) || []);
        hydrated.agnostic_tags = tagInfo.tags;
        hydrated.agnostic_tags_manual = { added: tagInfo.manual_added, removed: tagInfo.manual_removed };
        allItemsByKey.set(hydrated.key, hydrated);
        if (hydrated.merged_into) continue;

        const splitKids = childrenByParent.get(parentKey);
        if (splitKids && splitKids.length) {
          for (const kid of splitKids) {
            const kidLinesRaw = spokenByPanelKey.get(kid.child_key) || [];
            const kidLineMeta = computeLineMeta(kidLinesRaw);
            const kidBubbleQa = bubbleQaMap.get(kid.child_key) || null;
            const kidMarksDetail = cleanupMarksMap.get(kid.child_key) || [];
            const kidMarks = kidMarksDetail.map((m) => m.mark);
            const kidScene = enrichScene(scenesMap.get(kid.child_key) || null);
            const kidRole = kidScene?.panel_role || kid.child_role || kidBubbleQa?.panel_role || 'art';
            const kidBase = {
              ...baseRibbon,
              key: kid.child_key,
              id: kid.child_id,
              file_name: path.basename(kid.rel_path),
              orig_image_rel: kid.rel_path,
              orig_width_px: kid.width_px,
              orig_height_px: kid.height_px,
              visual_watermarks: [],
              has_watermark: false,
              entities: kidScene
                ? [...(kidScene.people || []).map((x) => x.name), ...(kidScene.objects || []).map((x) => x.name)].filter(Boolean)
                : [],
              literal_action: kidScene?.objective_action || '',
              utterances: kidLineMeta.active.map((l) => l.verbatim_text),
              spoken_lines: kidLineMeta.active,
              has_ocr_suspect: kidLineMeta.hasSuspect,
              ocr_qa_state: kidLineMeta.state,
              panel_role: kidRole,
              has_detected_bubble: false,
              bubble_qa_status: kidBubbleQa?.qa_status || '',
              missing_ocr_bubble: false,
              split_parent_key: parentKey,
              y_start: kid.y_start ?? null,
              y_end: kid.y_end ?? null,
              bridge_type: kid.bridge_type || null,
              bridge_note: kid.bridge_note || '',
            };
            const hydratedKid = attachCutouts(applyStateToItem(kidBase, stateMap));
            hydratedKid.cleanup_marks = kidMarks;
            hydratedKid.cleanup_marks_detail = kidMarksDetail;
            hydratedKid.scene = kidScene;
            hydratedKid.parent_scene_ref = parentScene || null;
            hydratedKid.parent_spoken_lines = hydrated.spoken_lines || [];
            hydratedKid.pipeline = computePanelPipeline(hydratedKid, kidScene, kidMarks, pipelineStateMap.get(kid.child_key));
            const kidTagInfo = deriveAgnosticTags(hydratedKid, panelTagsMap.get(kid.child_key) || []);
            hydratedKid.agnostic_tags = kidTagInfo.tags;
            hydratedKid.agnostic_tags_manual = { added: kidTagInfo.manual_added, removed: kidTagInfo.manual_removed };
            ribbonItems.push(hydratedKid);
            allItemsByKey.set(hydratedKid.key, hydratedKid);
            chapterActiveRibbon++;
          }
        } else {
          ribbonItems.push(hydrated);
          chapterActiveRibbon++;
        }
      }

      // Respect persisted manual custom_order within this chapter's Ribbon items
      const chRibSlice = ribbonItems.slice(chRibbonStart);
      if (chRibSlice.some((it) => it.custom_order != null)) {
        chRibSlice.sort((a, b) => {
          const oa = a.custom_order != null ? a.custom_order : 1e9 + a.seq;
          const ob = b.custom_order != null ? b.custom_order : 1e9 + b.seq;
          return oa - ob || a.seq - b.seq;
        });
        ribbonItems.splice(chRibbonStart, chRibSlice.length, ...chRibSlice);
      }

      const ver = verifications.get(ch) || null;
      chapters.push({
        chapter: ch,
        panel_count: chapterActivePanels,
        ribbon_count: chapterActiveRibbon,
        ribbon_wm_count: chapterRibbonWmCount,
        page_count: chapterActivePages,
        sighted_count: chapterSightedPanels,
        obs_ok: obsVal ? Boolean(obsVal.ok) : null,
        obs_failures: obsVal?.failures?.length ?? null,
        review_verdict: review?.verdict ?? null,
        order_status: ver?.order_status || 'UNCHECKED',
        order_verified_at: ver?.order_verified_at || null,
        seam_anomalies: ver?.seam_anomalies || [],
        verification: ver,
        ribbon_run: ribbonRunsByCh.get(ch) || null,
      });
    }

    const wikiCharsDir = path.join(absSeries, 'wiki', 'characters');
    const wikiCharFiles = await fs.readdir(wikiCharsDir).catch(() => []);
    for (const f of wikiCharFiles) {
      if (f.endsWith('.md')) {
        const slug = path.basename(f, '.md');
        if (!entityCounts.has(slug)) entityCounts.set(slug, 0);
      }
    }

    const suggestedEntities = [...entityCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([slug, count]) => ({ slug, count }))
      .slice(0, 24);

    const pipelineByChapter = {};
    const cleanupMarkCounts = {};
    for (const m of CLEANUP_MARK_TYPES) cleanupMarkCounts[m] = 0;

    for (const chInfo of chapters) {
      const storyCh = ribbonItems.filter((p) => p.chapter === chInfo.chapter && !p.is_non_story);
      const total = storyCh.length;
      const countPass = (col) => storyCh.filter((p) => p.pipeline?.[col] === 'PASS').length;
      const summary = {
        total,
        s1_geometry: countPass('s1_geometry'),
        s2_surface: countPass('s2_surface'),
        s3_ocr: countPass('s3_ocr'),
        s4_scene: countPass('s4_scene'),
        s5_graph: countPass('s5_graph'),
        s6_wiki: countPass('s6_wiki'),
        all_pass: storyCh.filter((p) => p.pipeline?.all_pass).length,
      };
      chInfo.pipeline = summary;
      pipelineByChapter[chInfo.chapter] = summary;
    }

    const designLayerCounts = listDesignLayerCountsByDoc(db);
    for (const arr of [ribbonItems, panelItems, pageItems]) {
      for (const it of arr) {
        it.design_layer_count = designLayerCounts.get(it.key) || 0;
      }
    }

    const agnosticTagCounts = {};
    for (const td of AGNOSTIC_TAG_TAXONOMY) agnosticTagCounts[td.id] = 0;
    for (const rp of ribbonItems) {
      for (const t of rp.agnostic_tags || []) {
        agnosticTagCounts[t] = (agnosticTagCounts[t] || 0) + 1;
      }
      if (rp.is_non_story) continue;
      for (const m of rp.cleanup_marks || []) {
        if (cleanupMarkCounts[m] !== undefined) cleanupMarkCounts[m]++;
      }
    }

    const chapterNums = chapters
      .map((c) => ({ chapter: c.chapter, num: Number(String(c.chapter).replace(/^[^0-9]*/, '')) }))
      .filter((x) => Number.isFinite(x.num) && x.num > 0)
      .sort((a, b) => a.num - b.num);
    const chapterSkips = [];
    for (let i = 1; i < chapterNums.length; i++) {
      if (chapterNums[i].num - chapterNums[i - 1].num > 1) {
        const missing = [];
        for (let m = chapterNums[i - 1].num + 1; m < chapterNums[i].num; m++) {
          missing.push(`ch${String(m).padStart(3, '0')}`);
        }
        chapterSkips.push({
          after: chapterNums[i - 1].chapter,
          before: chapterNums[i].chapter,
          missing,
        });
      }
    }

    return {
      series: seriesName,
      series_dir: absSeries,
      db_path: path.join(absSeries, 'comix_events.db'),
      lineup_path: path.join(absSeries, 'story_lineup.json'),
      chapters,
      suggested_entities: suggestedEntities,
      people_entities: peopleEntities,
      world_entities: worldEntities,
      object_entities: objectEntities,
      all_entities: allUiEntities,
      panels: panelItems,
      ribbon_panels: ribbonItems,
      pages: pageItems,
      open_callout_count: openCallouts.length,
      bubble_only_count: ribbonItems.filter((p) => p.panel_role === 'bubble_only' && !p.is_non_story).length,
      transition_beat_count: ribbonItems.filter((p) => p.panel_role === 'transition_beat' && !p.is_non_story).length,
      missing_ocr_bubble_count: ribbonItems.filter((p) => p.missing_ocr_bubble && !p.is_non_story).length,
      scene_covered_count: ribbonItems.filter((p) => !p.is_non_story && p.pipeline?.s4_scene === 'PASS').length,
      story_panel_count: ribbonItems.filter((p) => !p.is_non_story).length,
      cleanup_mark_counts: cleanupMarkCounts,
      tag_taxonomy: AGNOSTIC_TAG_TAXONOMY,
      agnostic_tag_counts: agnosticTagCounts,
      chapter_skips: chapterSkips,
      pipeline_by_chapter: pipelineByChapter,
      graph_summary: graphSummary,
      _allByKey: allItemsByKey,
    };
  } finally {
    if (ownDb) ownDb.db.close();
  }
}

// Tagging & Stage-0 focus-plan helpers live in ./story-lineup-tagging.mjs

export async function reconcilePipelineStates(db, absSeries, { chapters = null, actor = 'pipeline' } = {}) {
  const cat = await buildSeriesCatalog(absSeries, chapters, { db });
  const story = (cat.ribbon_panels || []).filter((p) => !p.is_non_story);
  db.exec('BEGIN');
  try {
    for (const p of story) {
      const pl = p.pipeline || {};
      upsertPanelStage(db, p.key, p.chapter, {
        image_sha256: p.scene?.image_sha256 || '',
        s1_geometry: pl.s1_geometry || 'PENDING',
        s2_surface: pl.s2_surface || 'PENDING',
        s3_ocr: pl.s3_ocr || 'PENDING',
        s4_scene: pl.s4_scene || 'PENDING',
        s5_graph: pl.s5_graph || 'PENDING',
        s6_wiki: pl.s6_wiki || 'PENDING',
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  appendEvent(db, {
    chapter: null,
    itemKey: null,
    eventType: 'pipeline.reconciled',
    actor,
    payload: {
      story_panels: story.length,
      by_chapter: cat.pipeline_by_chapter,
    },
  });
  return {
    ok: true,
    story_panels: story.length,
    by_chapter: cat.pipeline_by_chapter,
    cleanup_mark_counts: cat.cleanup_mark_counts,
  };
}

function stripInternalCatalog(cat) {
  const { _allByKey, ...pub } = cat;
  return pub;
}

function buildSlimCatalog(cat, includeSet = new Set()) {
  const pub = stripInternalCatalog(cat);
  const slimItem = (p) => {
    const sc = p.scene
      ? {
          setting_name: p.scene.setting_name || '',
          objective_action: p.scene.objective_action ? String(p.scene.objective_action).slice(0, 160) : '',
          qa_status: p.scene.qa_status || '',
          panel_role: p.scene.panel_role || '',
          shot_type: p.scene.shot_type || '',
          camera_angle: p.scene.camera_angle || '',
          people: Array.isArray(p.scene.people) ? p.scene.people.slice(0, 4).map((x) => ({ name: x.name || '' })) : [],
          objects: Array.isArray(p.scene.objects) ? p.scene.objects.slice(0, 3).map((x) => ({ name: x.name || '' })) : [],
        }
      : null;
    const { spoken_lines, scene, ...rest } = p;
    return {
      ...rest,
      scene: sc,
      spoken_line_count: Array.isArray(spoken_lines) ? spoken_lines.length : 0,
      spoken_lines: Array.isArray(spoken_lines)
        ? spoken_lines.slice(0, 2).map((l) => ({
            line_id: l.line_id,
            speaker_name: l.speaker_name || l.speaker || null,
            speaker_confidence: l.speaker_confidence || 'unknown',
            verbatim_text: String(l.verbatim_text || l.text || '').slice(0, 140),
            qa_status: l.qa_status || 'raw_ocr',
          }))
        : [],
      _slim: true,
    };
  };
  return {
    ...pub,
    slim_mode: true,
    ribbon_panels: (pub.ribbon_panels || []).map(slimItem),
    panels: includeSet.has('panels') ? (pub.panels || []).map(slimItem) : [],
    pages: includeSet.has('pages') ? (pub.pages || []) : [],
    counts_full: {
      ribbon_panels: (pub.ribbon_panels || []).length,
      panels: (pub.panels || []).length,
      pages: (pub.pages || []).length,
    },
  };
}

function pickEncoding(req) {
  const ae = String(req?.headers?.['accept-encoding'] || '');
  if (/\bbr\b/i.test(ae)) return 'br';
  if (/\bgzip\b/i.test(ae)) return 'gzip';
  return 'identity';
}

function compressBuffer(rawBuf, enc) {
  if (enc === 'br') {
    return brotliCompressSync(rawBuf, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 },
    });
  }
  if (enc === 'gzip') {
    return gzipSync(rawBuf, { level: 6 });
  }
  return rawBuf;
}

function createPrecompressedEntry(rawBuf, contentType, etag) {
  return {
    raw: rawBuf,
    contentType,
    etag,
    br: null,
    gzip: null,
    getFor(enc) {
      if (rawBuf.length < 1024 || enc === 'identity') return { buf: rawBuf, encoding: null };
      if (enc === 'br') {
        if (!this.br) this.br = compressBuffer(rawBuf, 'br');
        return { buf: this.br, encoding: 'br' };
      }
      if (enc === 'gzip') {
        if (!this.gzip) this.gzip = compressBuffer(rawBuf, 'gzip');
        return { buf: this.gzip, encoding: 'gzip' };
      }
      return { buf: rawBuf, encoding: null };
    },
  };
}

function sendPrecompressed(req, res, entry, { cacheControl = 'no-cache' } = {}) {
  if (entry.etag && req?.headers?.['if-none-match'] === entry.etag) {
    res.writeHead(304, { ETag: entry.etag, 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' });
    res.end();
    return;
  }
  const enc = pickEncoding(req);
  const { buf, encoding } = entry.getFor(enc);
  const headers = {
    'Content-Type': entry.contentType,
    'Content-Length': buf.length,
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding',
  };
  if (encoding) headers['Content-Encoding'] = encoding;
  if (entry.etag) headers.ETag = entry.etag;
  res.writeHead(200, headers);
  res.end(buf);
}

function sendJson(res, statusCode, payload, { etag = null, cacheControl = 'no-store' } = {}) {
  const req = res._req;
  if (etag && req?.headers?.['if-none-match'] === etag) {
    res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl, Vary: 'Accept-Encoding' });
    res.end();
    return;
  }
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const enc = raw.length >= 1024 ? pickEncoding(req) : 'identity';
  const body = enc === 'identity' ? raw : compressBuffer(raw, enc);
  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': cacheControl,
    Vary: 'Accept-Encoding',
  };
  if (enc !== 'identity') headers['Content-Encoding'] = enc;
  if (etag) headers.ETag = etag;
  res.writeHead(statusCode, headers);
  res.end(body);
}

function appendImgQuery(imgUrl, paramsStr) {
  if (!imgUrl) return '';
  return imgUrl.includes('?') ? `${imgUrl}&${paramsStr}` : `${imgUrl}?${paramsStr}`;
}

/**
 * Build the complete interconnected Series Universe Graph for the 2.5D Canvas Force Engine:
 * - Character nodes (entities + scene people)
 * - Recurring Object/Prop/Weapon nodes
 * - Recurring Location/Setting nodes
 * - Isolated Lossless WebP (VP8L) design layer nodes
 * - Weighted co-appearance & dialogue-exchange edges carrying exact shared panels!
 */
export function buildStoryUniverseGraph(catalog, db) {
  const items = (catalog.ribbon_panels && catalog.ribbon_panels.length ? catalog.ribbon_panels : catalog.panels || [])
    .filter((p) => !p.is_non_story);

  const nodeMap = new Map();
  const edgeMap = new Map();

  const normKey = (prefix, rawName) => {
    const clean = String(rawName || '')
      .trim()
      .replace(/_/g, ' ')
      .replace(/\s+/g, ' ');
    if (!clean || clean.length < 2) return null;
    const slug = clean.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    if (!slug) return null;
    return { id: `${prefix}:${slug}`, label: clean };
  };

  const ensureNode = (id, label, type, extra = {}) => {
    let n = nodeMap.get(id);
    if (!n) {
      n = {
        id,
        label,
        type,
        entity_id: extra.entity_id || null,
        count: 0,
        chapters: new Set(),
        avatar_url: '',
        avatar_score: -1,
        sample_panels: [],
        titles: new Set(),
        wardrobes: new Set(),
        isolated_count: 0,
        dialogue_lines: 0,
        _panelKeys: new Set(),
      };
      nodeMap.set(id, n);
    }
    if (extra.entity_id && !n.entity_id) n.entity_id = extra.entity_id;
    return n;
  };

  const addPanelToNode = (node, p, { avatarBonus = 0, wardrobe = '', roleHint = '' } = {}) => {
    if (p.key && node._panelKeys.has(p.key)) return;
    if (p.key) node._panelKeys.add(p.key);
    node.count++;
    if (p.chapter) node.chapters.add(p.chapter);
    if (wardrobe && node.wardrobes.size < 4) node.wardrobes.add(String(wardrobe).slice(0, 72));
    if (roleHint && node.titles.size < 4) node.titles.add(String(roleHint).slice(0, 48));

    const aspect = p.width_px && p.height_px ? p.height_px / p.width_px : 1.5;
    const cleanScore =
      (p.has_watermark && !p.wm_scrubbed ? 0 : 12) +
      (p.spoken_lines?.length ? 0 : 10) +
      (aspect >= 0.7 && aspect <= 1.85 ? 15 : 4) +
      avatarBonus;
    if (cleanScore > node.avatar_score && p.image_url) {
      node.avatar_score = cleanScore;
      node.avatar_url = appendImgQuery(p.image_url, 'w=240');
    }
    if (node.sample_panels.length < 10) {
      node.sample_panels.push({
        key: p.key,
        chapter: p.chapter,
        id: p.id,
        thumb_url: appendImgQuery(p.image_url, 'w=320'),
        image_url: p.image_url,
        action: String(p.scene?.objective_action || p.literal_action || '').slice(0, 120),
      });
    }
  };

  const addEdge = (idA, idB, p, { weightBoost = 1, kind = 'co_appear' } = {}) => {
    if (idA === idB) return;
    const [s, t] = idA < idB ? [idA, idB] : [idB, idA];
    const ek = `${s}||${t}`;
    let e = edgeMap.get(ek);
    if (!e) {
      e = {
        id: ek,
        source: s,
        target: t,
        weight: 0,
        kind,
        dialogue_weight: 0,
        chapters: new Set(),
        shared_panels: [],
        _seenPanels: new Set(),
      };
      edgeMap.set(ek, e);
    }
    e.weight += weightBoost;
    if (kind === 'cutout') e.kind = kind;
    if (kind === 'dialogue') e.dialogue_weight += 1;
    if (p.chapter) e.chapters.add(p.chapter);
    if (!e._seenPanels.has(p.key)) {
      e._seenPanels.add(p.key);
      if (e.shared_panels.length < 16) {
        e.shared_panels.push({
          key: p.key,
          chapter: p.chapter,
          id: p.id,
          thumb_url: appendImgQuery(p.image_url, 'w=320'),
          action: String(p.scene?.objective_action || p.literal_action || '').slice(0, 110),
        });
      }
    }
  };

  // Canonical entity metadata from SQLite entities table + global object/location slug sets
  // so an object or location listed in p.entities NEVER duplicates as a character node.
  const entityMetaById = new Map();
  try {
    const ents = listEntities(db);
    for (const ent of ents) entityMetaById.set(ent.entity_id, ent);
  } catch {}

  const isMetaNoise = (name) =>
    new RegExp("\\b(speech|thought|narration|text|caption|sfx)\\s*(bubbles?|gutters?|boxes?)\\b|^sfx\\b|solid white speech", "i").test(
      String(name || ""),
    );
  const slugOf = (raw) =>
    String(raw || "")
      .trim()
      .replace(/_/g, " ")
      .replace(/\s+/g, " ")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "");

  const knownObjSlugs = new Set();
  const knownLocSlugs = new Set();
  for (const p of items) {
    for (const obj of p.scene?.objects || []) {
      const s = slugOf(obj.name);
      if (s) knownObjSlugs.add(s);
    }
    if (p.scene?.setting_name) {
      const s = slugOf(p.scene.setting_name);
      if (s) knownLocSlugs.add(s);
    }
  }

  for (const p of items) {
    const panelNodeIds = new Set();
    const seenSlugsInPanel = new Set();

    // 1. Characters from scene.people
    for (const person of p.scene?.people || []) {
      const rawName = person.name || person.entity_id;
      if (isMetaNoise(rawName)) continue;
      const nk = normKey('char', rawName);
      if (!nk) continue;
      const slug = nk.id.slice(5);
      if (seenSlugsInPanel.has(slug)) continue;
      seenSlugsInPanel.add(slug);
      const ent = person.entity_id ? entityMetaById.get(person.entity_id) : null;
      const node = ensureNode(nk.id, ent?.canonical_name || nk.label, 'character', {
        entity_id: person.entity_id || nk.label,
      });
      const isClose = /close|portrait|bust|upper/i.test(`${p.scene?.shot_type || ''} ${person.pose || ''}`);
      addPanelToNode(node, p, {
        avatarBonus: isClose ? 14 : 5,
        wardrobe: person.wardrobe || '',
        roleHint: person.role || '',
      });
      panelNodeIds.add(node.id);
    }

    // 2. Objects / Props / Weapons (deduped, skipping speech/thought bubble UI noise)
    for (const obj of p.scene?.objects || []) {
      if (isMetaNoise(obj.name)) continue;
      const nk = normKey('obj', obj.name);
      if (!nk) continue;
      const slug = nk.id.slice(4);
      if (seenSlugsInPanel.has(slug)) continue;
      seenSlugsInPanel.add(slug);
      const node = ensureNode(nk.id, nk.label, 'object');
      addPanelToNode(node, p, { avatarBonus: 6, roleHint: obj.category || 'Prop' });
      panelNodeIds.add(node.id);
    }

    // 3. Indexed entities not yet captured in scene.people/objects — routed by true bucket!
    for (const rawEnt of p.entities || []) {
      if (!rawEnt || /^(FX_|Unidentified_)/i.test(rawEnt)) continue;
      const ent = entityMetaById.get(rawEnt);
      const displayName = ent?.canonical_name || rawEnt;
      if (isMetaNoise(displayName)) continue;
      const slug = slugOf(displayName);
      if (!slug || seenSlugsInPanel.has(slug)) continue;

      const isObj =
        /^(PROP_|WEAP_)/i.test(rawEnt) ||
        ent?.bucket === 'objects' ||
        knownObjSlugs.has(slug);
      const isLoc = ent?.bucket === 'locations' || knownLocSlugs.has(slug);
      const prefix = isObj ? 'obj' : isLoc ? 'loc' : 'char';
      const type = isObj ? 'object' : isLoc ? 'location' : 'character';
      const nk = normKey(prefix, displayName);
      if (!nk) continue;
      seenSlugsInPanel.add(slug);
      const node = ensureNode(nk.id, displayName.replace(/_/g, ' '), type, { entity_id: rawEnt });
      addPanelToNode(node, p, { avatarBonus: 3 });
      panelNodeIds.add(node.id);
    }

    // 4. Dialogue speaker counts + dialogue edges
    const speakersInPanel = new Set();
    for (const ln of p.spoken_lines || []) {
      if (!ln.speaker_name || /^narrator$/i.test(ln.speaker_name)) continue;
      const nk = normKey('char', ln.speaker_name);
      if (!nk) continue;
      const node = ensureNode(nk.id, nk.label, 'character', { entity_id: ln.speaker_entity_id || nk.label });
      node.dialogue_lines++;
      speakersInPanel.add(node.id);
      panelNodeIds.add(node.id);
    }

    // 3. Locations / Settings
    if (p.scene?.setting_name && !isMetaNoise(p.scene.setting_name)) {
      const nk = normKey('loc', p.scene.setting_name);
      if (nk) {
        const node = ensureNode(nk.id, nk.label, 'location');
        addPanelToNode(node, p, { avatarBonus: 4 });
        panelNodeIds.add(node.id);
      }
    }

    // Connect co-occurring nodes within this panel
    const idList = [...panelNodeIds];
    for (let i = 0; i < idList.length; i++) {
      for (let j = i + 1; j < idList.length; j++) {
        const a = idList[i];
        const b = idList[j];
        const bothSpeak = speakersInPanel.has(a) && speakersInPanel.has(b);
        const bothChar = a.startsWith('char:') && b.startsWith('char:');
        addEdge(a, b, p, {
          weightBoost: bothSpeak ? 2 : 1,
          kind: bothSpeak ? 'dialogue' : bothChar ? 'co_appear' : 'context',
        });
      }
    }
  }

  // Published VP8L cutouts are keyed by layer ID, and linked to canonical owners.
  try {
    const layerRows = db.prepare(`
      SELECT dl.id, dl.doc_key, dl.label, dl.entity_id, dl.bbox_json, dl.meta_json,
             pb.rel_path, pb.bytes, pb.width_px, pb.height_px
      FROM design_layers dl JOIN pixel_blobs pb ON pb.blob_hash = dl.blob_hash
      WHERE dl.visible = 1 AND dl.layer_kind = 'object_cutout' AND pb.rel_path != ''
      ORDER BY dl.id DESC
      LIMIT 100`).all();
    const publishedPanels = new Map(items.map((p) => [p.key, p]));
    const ownerByEntityId = new Map([...nodeMap.values()]
      .filter((n) => (n.type === 'character' || n.type === 'object') && entityMetaById.has(n.entity_id))
      .map((n) => [n.entity_id, n]));
    for (const lr of layerRows) {
      const parentItem = publishedPanels.get(lr.doc_key);
      if (!parentItem) continue;
      let bbox, meta;
      try { bbox = JSON.parse(lr.bbox_json); meta = JSON.parse(lr.meta_json || '{}'); } catch { continue; }
      if (!bbox || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(bbox[k]))) || Number(bbox.w) <= 0 || Number(bbox.h) <= 0) continue;
      bbox = Object.fromEntries(['x', 'y', 'w', 'h'].map((k) => [k, Number(bbox[k])]));
      const cropUrl = toImgUrl(lr.rel_path);
      const cutout = {
        id: lr.id, entity_id: lr.entity_id || null, panel_key: lr.doc_key,
        chapter: parentItem.chapter, panel_id: parentItem.id, label: lr.label,
        category: meta.category || 'object', bbox, crop_url: cropUrl,
        width_px: lr.width_px, height_px: lr.height_px,
      };
      const node = ensureNode('iso:' + lr.id, lr.label || 'Cutout #' + lr.id, 'cutout', { entity_id: lr.entity_id });
      node.count = 1;
      node.isolated_count = 1;
      node.panel_key = lr.doc_key;
      node.bbox = bbox;
      node.crop_url = cropUrl;
      node.width_px = lr.width_px;
      node.height_px = lr.height_px;
      node.category = cutout.category;
      node.avatar_url = cropUrl;
      node.chapters.add(parentItem.chapter);
      node.sample_panels.push({ key: parentItem.key, chapter: parentItem.chapter, id: parentItem.id,
        thumb_url: cropUrl, crop_url: cropUrl, bbox, action: 'Published cutout (' + Math.round(lr.bytes / 1024) + ' KB)' });
      let owner = ownerByEntityId.get(lr.entity_id);
      if (!owner && lr.entity_id) {
        const entity = entityMetaById.get(lr.entity_id);
        if (entity) {
          const nk = normKey(entity.bucket === 'objects' ? 'obj' : 'char', entity.canonical_name || entity.handle || lr.label);
          if (nk) {
            owner = ensureNode(nk.id, entity.canonical_name || nk.label, entity.bucket === 'objects' ? 'object' : 'character', { entity_id: lr.entity_id });
            addPanelToNode(owner, parentItem);
            ownerByEntityId.set(lr.entity_id, owner);
          }
        }
      }
      if (owner) {
        (owner.cutouts ||= []).push(cutout);
        addEdge(node.id, owner.id, parentItem, { kind: 'cutout' });
      }
    }
  } catch (error) {
    if (!/no such table/i.test(error.message)) throw error;
  }

  // Keep highest-signal nodes (all characters + cutouts, plus objects/locations appearing >= 2 times)
  const keptNodes = [];
  const keptIds = new Set();
  let keptRegularNodes = 0;
  const sortedAll = [...nodeMap.values()].sort((a, b) => b.count - a.count);
  for (const n of sortedAll) {
    const keep =
      n.type === 'cutout' ||
      (n.type === 'character' && n.count >= 1) ||
      ((n.type === 'object' && (n.count >= 2 || n.cutouts?.length)) || (n.type === 'location' && n.count >= 2));
    if (!keep) continue;
    if (n.type !== 'cutout' && keptRegularNodes >= 110) continue;
    if (n.type !== 'cutout') keptRegularNodes++;
    keptIds.add(n.id);
    keptNodes.push({
      id: n.id,
      label: n.label,
      type: n.type,
      entity_id: n.entity_id,
      count: n.count,
      dialogue_lines: n.dialogue_lines,
      isolated_count: n.isolated_count,
      chapters: [...n.chapters].sort(naturalCompare),
      titles: [...n.titles],
      wardrobes: [...n.wardrobes],
      avatar_url: n.avatar_url,
      sample_panels: n.sample_panels,
      cutouts: n.cutouts || [],
      panel_key: n.panel_key || null,
      bbox: n.bbox || null,
      crop_url: n.crop_url || '',
      width_px: n.width_px || null,
      height_px: n.height_px || null,
      category: n.category || null,
    });
  }

  const keptEdges = [];
  for (const e of edgeMap.values()) {
    if (!keptIds.has(e.source) || !keptIds.has(e.target)) continue;
    keptEdges.push({
      id: e.id,
      source: e.source,
      target: e.target,
      kind: e.kind,
      weight: e.weight,
      dialogue_weight: e.dialogue_weight,
      chapters: [...e.chapters].sort(naturalCompare),
      shared_count: e._seenPanels.size,
      shared_panels: e.shared_panels,
    });
  }
  keptEdges.sort((a, b) => b.weight - a.weight);

  const typeCounts = { character: 0, object: 0, location: 0, cutout: 0 };
  for (const n of keptNodes) typeCounts[n.type] = (typeCounts[n.type] || 0) + 1;

  return {
    ok: true,
    series: catalog.series_slug || catalog.series || '',
    chapters: (catalog.chapters || []).map((c) => c.chapter),
    stats: {
      nodes: keptNodes.length,
      edges: keptEdges.length,
      panels_analyzed: items.length,
      by_type: typeCounts,
    },
    nodes: keptNodes,
    edges: keptEdges.slice(0, 320),
  };
}

async function readJsonBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON payload'), { statusCode: 400 });
  }
}

export function createLineupHandler({ seriesDir, libraryDir = null, chapters = null }) {
  const libMgr = createLibraryManager({ libraryDir, defaultSeriesDir: seriesDir });
  const adminStore = createAdminStore({
    libraryDir: libraryDir ? path.resolve(libraryDir) : path.dirname(path.resolve(seriesDir)),
    repoRoot: process.cwd(),
  });
  // Eagerly open the default series so SQLite schema & WAL are initialized immediately
  const defaultCtx = libMgr.getContext(null);

  function resolveCtx(req, url, body = null) {
    const requestedSlug =
      url.searchParams.get('series') ||
      req.headers['x-comix-series'] ||
      (body && typeof body.series === 'string' ? body.series : null) ||
      null;
    return libMgr.getContext(requestedSlug);
  }

  function effectiveChaptersFor(ctx) {
    return ctx.slug === libMgr.defaultSlug ? chapters : null;
  }

  const catalogCache = new Map();
  const httpPayloadCache = new Map();
  const staticAssetCache = new Map();
  const inFlightImgOps = new Map();
  let htmlEntryCache = null;

  async function loadCatalogFor(ctx, { force = false } = {}) {
    const chList = effectiveChaptersFor(ctx);
    const chKey = Array.isArray(chList) ? chList.join(',') : '*';
    const rev = getDbRevision(ctx.db);
    const cacheKey = `${ctx.slug}|${chKey}`;
    const cached = catalogCache.get(cacheKey);
    if (!force && cached && cached.rev === rev && Date.now() - cached.at < 30000) {
      cached.cat.storage = ctx.jobEngine.getStorageStatus();
      return cached.cat;
    }
    const cat = await buildSeriesCatalog(ctx.absSeries, chList, { db: ctx.db });
    cat.series_slug = ctx.slug;
    cat.db_rev = rev;
    cat.storage = ctx.jobEngine.getStorageStatus();
    // Keep SQLite FTS5 index synchronized with catalog revisions (no-op when revision unchanged)
    syncPanelFts(ctx.db, cat.ribbon_panels?.length ? cat.ribbon_panels : cat.panels || []);
    catalogCache.set(cacheKey, { rev, at: Date.now(), cat });
    return cat;
  }

  function getCachedHttpPayload(key, etag, buildFn) {
    const existing = httpPayloadCache.get(key);
    if (existing && existing.etag === etag) return existing;
    const data = buildFn();
    const entry = createPrecompressedEntry(Buffer.from(JSON.stringify(data), 'utf8'), 'application/json; charset=utf-8', etag);
    if (httpPayloadCache.size > 40) httpPayloadCache.clear();
    httpPayloadCache.set(key, entry);
    return entry;
  }

  async function serveStaticAsset(req, res, fileName, contentType) {
    const abs = path.join(THIS_DIR, fileName);
    let st;
    try {
      st = await fs.stat(abs);
    } catch {
      sendJson(res, 404, { ok: false, error: `Asset not found: ${fileName}` });
      return;
    }
    let cached = staticAssetCache.get(fileName);
    if (!cached || cached.mtimeMs !== st.mtimeMs || cached.size !== st.size) {
      const raw = await fs.readFile(abs);
      const etag = `W/"asset-${fileName}-${st.size}-${Math.floor(st.mtimeMs)}"`;
      cached = { mtimeMs: st.mtimeMs, size: st.size, entry: createPrecompressedEntry(raw, contentType, etag) };
      staticAssetCache.set(fileName, cached);
    }
    sendPrecompressed(req, res, cached.entry, { cacheControl: 'no-cache' });
  }

  /**
   * Post-split cascade:
   *  1. Seed children with parent scene reference (inherited_draft) + cleanup flags
   *  2. Rebuild graph edges
   *  3. Recompile both Dialogue Wiki and Objective Scene Atlas
   *  4. Reconcile 6-stage checklist for the affected chapter
   */
  async function runSplitCascade(ctx, jobCtx, parentItem, parts, actor = 'split_cascade') {
    ensureGraphSchema(ctx.db);
    jobCtx.step(`Seeding ${parts.length} child panel(s) with parent reference from ${parentItem.id}…`, 45);
    const seeded = seedSplitChildrenFromParent(ctx.db, parentItem.key, parentItem.chapter, parts, { actor });

    jobCtx.step('Rebuilding Story Graph edges…', 65);
    const edges = rebuildGraphEdges(ctx.db);

    jobCtx.step('Recompiling Dialogue Wiki & Objective Scene Atlas…', 80);
    const [graphWiki, sceneWiki] = await Promise.all([
      compileGraphWiki(ctx.db, ctx.absSeries, { actor }),
      compileSceneWiki(ctx.db, ctx.absSeries, { actor }),
    ]);

    jobCtx.step(`Reconciling 6-stage checklist for ${parentItem.chapter}…`, 92);
    const reconciled = await reconcilePipelineStates(ctx.db, ctx.absSeries, {
      chapters: [parentItem.chapter],
      actor,
    });

    return {
      seeded,
      edges,
      graph_wiki_pages: graphWiki?.counts || graphWiki?.totals || null,
      scene_wiki_totals: sceneWiki?.totals || null,
      reconciled_chapter: reconciled?.by_chapter?.[parentItem.chapter] || null,
    };
  }

  async function runOrBackground(body, res, { jobEngine, loadCatalogFresh }, meta, workFn, formatSync) {
    if (body && body.background === true) {
      const { job } = jobEngine.startBackgroundJob(meta, workFn);
      sendJson(res, 202, { ok: true, background: true, job });
      return;
    }
    const { receipt, result } = await jobEngine.runJob(meta, workFn);
    const updated = await loadCatalogFresh();
    const extra = typeof formatSync === 'function' ? formatSync(result, updated) : {};
    sendJson(res, 200, { ok: true, ...extra, receipt, catalog: stripInternalCatalog(updated) });
  }

  async function postFixChapterChecks(db, absSeries, jobCtx, chapters, { actor = 'ui', pct = 85 } = {}) {
    const chList = [...new Set((chapters || []).filter(Boolean))];
    if (!chList.length) return null;
    jobCtx.step(`Reorganizing order & running checks on ${chList.join(', ')}…`, pct);
    return reconcilePipelineStates(db, absSeries, { chapters: chList, actor });
  }

  const handler = async function handleRequest(req, res) {
    res._req = req;
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = renderLineupHtml();
        if (!htmlEntryCache || htmlEntryCache.rawStr !== html) {
          const rawBuf = Buffer.from(html, 'utf8');
          const etag = `W/"html-${crypto.createHash('sha1').update(rawBuf).digest('hex').slice(0, 12)}"`;
          htmlEntryCache = { rawStr: html, entry: createPrecompressedEntry(rawBuf, 'text/html; charset=utf-8', etag) };
        }
        sendPrecompressed(req, res, htmlEntryCache.entry, { cacheControl: 'no-cache' });
        return;
      }

      if (req.method === 'GET' && pathname === '/assets/studio.css') {
        await serveStaticAsset(req, res, 'studio.css', 'text/css; charset=utf-8');
        return;
      }

      if (req.method === 'GET' && pathname === '/assets/graph-engine.js') {
        await serveStaticAsset(req, res, 'graph-engine.js', 'application/javascript; charset=utf-8');
        return;
      }

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }

      // ── Multi-Series Library Manager Endpoints ─────────────────────────────
      if (req.method === 'GET' && pathname === '/api/library/series') {
        const list = await libMgr.listSeries();
        sendJson(res, 200, { ok: true, ...list });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/library/series') {
        const body = await readJsonBody(req);
        const created = await libMgr.createSeries({
          name: body.name,
          slug: body.slug || null,
          actor: body.actor || 'ui',
        });
        const list = await libMgr.listSeries();
        sendJson(res, 201, { ok: true, created, library: list });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/library/ingest') {
        const body = await readJsonBody(req);
        const targetSlug = body.series || url.searchParams.get('series') || req.headers['x-comix-series'] || null;
        const { job, receipt, result } = await libMgr.ingestChapter(targetSlug, {
          chapter: body.chapter,
          sourcePath: body.source_path || body.sourcePath || '',
          sourceUrl: body.source_url || body.sourceUrl || '',
          sourceUrls: body.source_urls || body.sourceUrls || [],
          overwrite: Boolean(body.overwrite),
          runSlice: body.run_slice !== false,
          actor: body.actor || 'ui',
        });
        const ctx = libMgr.getContext(targetSlug);
        const updated = await loadCatalogFor(ctx);
        sendJson(res, 200, {
          ok: true,
          ingested: result,
          job,
          receipt,
          catalog: stripInternalCatalog(updated),
        });
        return;
      }

      // Resolve isolated series context for all series-scoped requests
      const reqCtx = resolveCtx(req, url);
      const { db, dbPath, absSeries, jobEngine, slug: seriesSlug } = reqCtx;
      const loadCatalogFresh = () => loadCatalogFor(reqCtx);

      // ── Top-Level Admin Settings, Providers, Budget Guardrails & Traces ──
      if (req.method === 'GET' && pathname === '/api/admin/settings') {
        sendJson(res, 200, { ok: true, ...adminStore.getSanitizedPayload() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/settings') {
        const body = await readJsonBody(req);
        const updated = adminStore.updateSettings(body);
        sendJson(res, 200, { ok: true, ...updated });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/test-connection') {
        const body = await readJsonBody(req);
        const result = await adminStore.testProviderConnection(body.provider_id || null);
        sendJson(res, 200, { ...result, usage: adminStore.getUsageSummary() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/dry-run') {
        const body = await readJsonBody(req);
        const task = body.task || 'scene_scan';
        const panelCount = Math.max(1, Number(body.panel_count || 1));
        const record = body.record_trace === true;
        if (record) {
          const out = await adminStore.runAgentTask({
            task,
            panelCount,
            series: body.series || '',
            chapter: body.chapter || '',
            panelKey: body.panel_key || '',
            prompt: body.prompt || 'Dry-run estimate',
            dryRun: true,
          });
          sendJson(res, 200, { ok: true, ...out, usage: adminStore.getUsageSummary() });
          return;
        }
        const guardrail = adminStore.evaluateGuardrails({
          task,
          panelCount,
          providerId: body.provider_id || null,
        });
        sendJson(res, 200, { ok: true, guardrail, usage: adminStore.getUsageSummary() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/admin/traces') {
        const traces = adminStore.listTraces({
          limit: Number(url.searchParams.get('limit') || 100),
          task: url.searchParams.get('task') || null,
          status: url.searchParams.get('status') || null,
          provider_id: url.searchParams.get('provider_id') || null,
          search: url.searchParams.get('q') || null,
        });
        sendJson(res, 200, { ok: true, traces, usage: adminStore.getUsageSummary() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/admin/traces/export') {
        const traces = adminStore.listTraces({ limit: 500 });
        const jsonl = traces.map((t) => JSON.stringify(t)).join('\n') + (traces.length ? '\n' : '');
        res.writeHead(200, {
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Disposition': 'attachment; filename="comix-agent-traces.jsonl"',
          'Cache-Control': 'no-store',
        });
        res.end(jsonl);
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/traces/clear') {
        const body = await readJsonBody(req);
        const cleared = adminStore.clearTraces({ keepDays: Number(body.keep_days || 0) });
        sendJson(res, 200, { ok: true, ...cleared, usage: adminStore.getUsageSummary() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/admin/config/export') {
        const tpl = JSON.stringify(adminStore.getSanitizedExport(), null, 2) + '\n';
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': 'attachment; filename="comix-settings.template.json"',
          'Cache-Control': 'no-store',
        });
        res.end(tpl);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          series: seriesSlug,
          series_dir: absSeries,
          library_dir: libMgr.absLibrary,
          db_path: dbPath,
          storage: jobEngine.getStorageStatus(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/storage/status') {
        sendJson(res, 200, {
          ok: true,
          series: seriesSlug,
          series_dir: absSeries,
          library_dir: libMgr.absLibrary,
          storage: jobEngine.getStorageStatus(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/jobs') {
        const limit = Number(url.searchParams.get('limit') || 50);
        const scopeId = url.searchParams.get('scope_id') || null;
        const scopeType = url.searchParams.get('scope_type') || null;
        const status = url.searchParams.get('status') || null;
        sendJson(res, 200, {
          ok: true,
          series: seriesSlug,
          jobs: jobEngine.listJobs({ limit, scopeId, scopeType, status }),
          storage: jobEngine.getStorageStatus(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/jobs/stream') {
        jobEngine.subscribeSse(req, res);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/catalog') {
        const mode = url.searchParams.get('mode') || 'full';
        const inc = new Set(
          String(url.searchParams.get('include') || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        );
        const incStr = [...inc].sort().join('.');
        const catalog = await loadCatalogFresh();
        const etag = `W/"cat-${seriesSlug}-${mode}-${incStr}-${catalog.db_rev || ''}"`;
        const cacheKey = `cat:${seriesSlug}:${mode}:${incStr}`;
        const entry = getCachedHttpPayload(cacheKey, etag, () =>
          mode === 'slim' ? buildSlimCatalog(catalog, inc) : stripInternalCatalog(catalog),
        );
        sendPrecompressed(req, res, entry, { cacheControl: 'no-cache' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/search') {
        const q = String(url.searchParams.get('q') || '').trim();
        const limit = Number(url.searchParams.get('limit') || 60);
        const catalog = await loadCatalogFresh();
        if (!q) {
          sendJson(res, 200, { ok: true, query: '', total: 0, hits: [] });
          return;
        }
        const t0 = performance.now();
        const rawHits = searchPanelsFts(db, q, limit);
        const hits = rawHits.map((h) => {
          const item = catalog._allByKey.get(h.key);
          return {
            ...h,
            thumb_url: item ? appendImgQuery(item.image_url, 'w=240') : '',
            setting: item?.scene?.setting_name || '',
            action: String(item?.scene?.objective_action || '').slice(0, 120),
          };
        });
        sendJson(res, 200, {
          ok: true,
          query: q,
          total: hits.length,
          ms: +(performance.now() - t0).toFixed(2),
          hits,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/story-graph-viz') {
        const catalog = await loadCatalogFresh();
        const etag = `W/"gviz-v2-${seriesSlug}-${catalog.db_rev || ''}"`;
        const cacheKey = `gviz:${seriesSlug}`;
        const entry = getCachedHttpPayload(cacheKey, etag, () => buildStoryUniverseGraph(catalog, db));
        sendPrecompressed(req, res, entry, { cacheControl: 'no-cache' });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/panel') {
        const key = url.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { ok: false, error: 'key query parameter is required' });
          return;
        }
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(key) || null;
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Panel not found: ${key}` });
          return;
        }
        const layers = listDesignLayers(db, key);
        const compositeSvg = buildInteractiveCompositeSvg({
          width: item.width_px || 900,
          height: item.height_px || 900,
          baseImageUrl: item.image_url,
          layers,
        });
        sendJson(res, 200, { ok: true, item, layers, composite_svg: compositeSvg });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/design/layers') {
        const key = url.searchParams.get('key') || '';
        if (!key) {
          sendJson(res, 400, { ok: false, error: 'key query parameter is required' });
          return;
        }
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(key) || null;
        const layers = listDesignLayers(db, key);
        const compositeSvg = buildInteractiveCompositeSvg({
          width: item?.width_px || 900,
          height: item?.height_px || 900,
          baseImageUrl: item?.image_url || '',
          layers,
        });
        sendJson(res, 200, { ok: true, doc_key: key, layers, composite_svg: compositeSvg });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/trace-isolate') {
        const body = await readJsonBody(req);
        const key = String(body.key || '').trim();
        if (!key) {
          sendJson(res, 400, { ok: false, error: 'key is required' });
          return;
        }
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(key);
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Panel not found: ${key}` });
          return;
        }
        const result = await applyTraceIsolateObject(
          db,
          absSeries,
          item,
          {
            bbox: body.bbox || null,
            label: body.label || '',
            entityId: body.entity_id || '',
            bgTol: body.bg_tol ?? 38,
          },
          body.actor || 'ui',
        );
        const layers = listDesignLayers(db, key);
        const compositeSvg = buildInteractiveCompositeSvg({
          width: item.width_px || 900,
          height: item.height_px || 900,
          baseImageUrl: item.image_url,
          layers,
        });
        sendJson(res, 200, { ok: true, ...result, layers, composite_svg: compositeSvg });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/design/layer/update') {
        const body = await readJsonBody(req);
        const id = Number(body.id);
        if (!Number.isFinite(id) || id <= 0) {
          sendJson(res, 400, { ok: false, error: 'Valid layer id is required' });
          return;
        }
        const updatedLayer = updateDesignLayer(db, id, body);
        if (!updatedLayer) {
          sendJson(res, 404, { ok: false, error: `Layer #${id} not found` });
          return;
        }
        const layers = listDesignLayers(db, updatedLayer.doc_key);
        sendJson(res, 200, { ok: true, layer: updatedLayer, layers });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/design/layer/delete') {
        const body = await readJsonBody(req);
        const id = Number(body.id);
        const docKey = String(body.doc_key || '');
        if (!Number.isFinite(id) || id <= 0) {
          sendJson(res, 400, { ok: false, error: 'Valid layer id is required' });
          return;
        }
        const deleted = deleteDesignLayer(db, id);
        const layers = docKey ? listDesignLayers(db, docKey) : [];
        sendJson(res, 200, { ok: true, deleted, layers });
        return;
      }

      // Stage-0 tagging endpoints delegated to standalone story-lineup-tagging.mjs module
      if (await handleTaggingRequest(req, res, pathname, { absSeries, db, dbPath, loadCatalogFresh, readJsonBody, sendJson })) {
        return;
      }

      if (req.method === 'GET' && pathname === '/api/events') {
        const ch = url.searchParams.get('chapter') || null;
        const limit = Number(url.searchParams.get('limit') || 60);
        sendJson(res, 200, { ok: true, series: seriesSlug, events: listEvents(db, { chapter: ch, limit }) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/callouts') {
        const ch = url.searchParams.get('chapter') || null;
        const status = url.searchParams.get('status') || 'open';
        sendJson(res, 200, { ok: true, callouts: listCallouts(db, { chapter: ch, status }) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/callouts/resolve') {
        const body = await readJsonBody(req);
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'series', scopeId: `callout:${body.id}`, actionType: 'resolve_callout', label: `Resolve callout #${body.id}` },
          async () => {
            const r = resolveCallout(db, body.id, {
              status: body.status || 'resolved',
              resolution: body.resolution || '',
              actor: 'ui',
            });
            return { result: r, _summary: `Callout #${body.id} marked ${body.status || 'resolved'}` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.result, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ribbon/slice') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const targets = body.chapter
          ? [body.chapter]
          : catalog.chapters.map((c) => c.chapter);
        const scopeId = body.chapter || '*';
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: body.chapter ? 'chapter' : 'series', scopeId, actionType: 'ribbon_slice', label: `Ribbon slice ${scopeId}` },
          async (jobCtx) => {
            jobCtx.step(`Slicing ${targets.length} chapter(s) into seamless ribbon panels…`, 30);
            const r = await runRibbonBatchConcurrent(db, absSeries, targets, { concurrency: 4, actor: 'ui' });
            return { results: r, _summary: `Ribbon sliced ${targets.length} chapter(s)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, results: result.results, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/graph/summary') {
        sendJson(res, 200, { ok: true, summary: getGraphSummary(db) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/graph/compile') {
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'series', scopeId: 'wiki', actionType: 'compile_dialogue_wiki', label: 'Compile Dialogue Wiki' },
          async (jobCtx) => {
            jobCtx.step('Rebuilding Story Graph & Dialogue Wiki…', 40);
            const compiled = await compileGraphWiki(db, absSeries, { actor: 'ui' });
            jobCtx.step('Reconciling checklist…', 85);
            await reconcilePipelineStates(db, absSeries, { actor: 'ui' });
            return { compiled, _summary: `Dialogue Wiki compiled (${compiled?.counts?.pages ?? compiled?.totals?.pages ?? 'ok'} pages)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, compiled: result.compiled, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/audit') {
        const body = await readJsonBody(req);
        const reqChs = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (body.chapter ? [body.chapter] : null);
        const scopeId = reqChs ? (reqChs.length === 1 ? reqChs[0] : `${reqChs.length}ch`) : '*';
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: reqChs?.length === 1 ? 'chapter' : 'series', scopeId, actionType: 'ocr_audit', label: `OCR Audit (${scopeId})` },
          async (jobCtx) => {
            jobCtx.step(`Running mechanical OCR audit (${scopeId})…`, 35);
            let auditRes;
            if (reqChs && reqChs.length > 1) {
              let newly_flagged_suspect = 0;
              let newly_quarantined = 0;
              for (const ch of reqChs) {
                const r = auditSpokenLines(db, { chapter: ch, actor: 'ui' });
                newly_flagged_suspect += r.newly_flagged_suspect ?? 0;
                newly_quarantined += r.newly_quarantined ?? 0;
              }
              auditRes = { chapters: reqChs, newly_flagged_suspect, newly_quarantined };
            } else {
              auditRes = auditSpokenLines(db, { chapter: reqChs?.[0] || null, actor: 'ui' });
            }
            jobCtx.step('Updating Dialogue Wiki…', 75);
            await compileGraphWiki(db, absSeries, { actor: 'ui' });
            return { audit: auditRes, _summary: `OCR audited (${scopeId}): ${auditRes.newly_flagged_suspect ?? 0} suspect, ${auditRes.newly_quarantined ?? 0} quarantined` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, audit: result.audit, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/update-line') {
        const body = await readJsonBody(req);
        if (!body.line_id) {
          sendJson(res, 400, { ok: false, error: 'line_id is required' });
          return;
        }
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.panel_key || `line:${body.line_id}`, actionType: 'ocr_update_line', label: `Save dialogue line #${body.line_id}` },
          async (jobCtx) => {
            jobCtx.step('Saving spoken line to SQLite…', 40);
            const updRes = updateSpokenLine(db, {
              lineId: Number(body.line_id),
              panelKey: body.panel_key || undefined,
              verbatimText: body.verbatim_text !== undefined ? body.verbatim_text : undefined,
              isNonStory: body.is_non_story !== undefined ? Boolean(body.is_non_story) : undefined,
              noiseReason: body.noise_reason || '',
              speakerQuery: body.speaker_query !== undefined ? body.speaker_query : undefined,
              speakerConfidence: body.speaker_confidence !== undefined ? body.speaker_confidence : undefined,
              speakerRaw: body.speaker_raw !== undefined ? body.speaker_raw : undefined,
              qaStatus: body.qa_status || 'human_verified',
              errorTags: Array.isArray(body.error_tags) ? body.error_tags : [],
              note: body.note || '',
              actor: body.actor || 'ui',
            });
            jobCtx.step('Updating Dialogue Wiki…', 80);
            await compileGraphWiki(db, absSeries, { actor: body.actor || 'ui' });
            return { updRes, _summary: `Saved line #${body.line_id} & updated Dialogue Wiki` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.updRes, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/add-line') {
        const body = await readJsonBody(req);
        if (!body.chapter || !body.panel_key || !body.verbatim_text) {
          sendJson(res, 400, { ok: false, error: 'chapter, panel_key, and verbatim_text are required' });
          return;
        }
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.panel_key, actionType: 'ocr_add_line', label: `Add bubble on ${body.panel_key}` },
          async (jobCtx) => {
            jobCtx.step('Saving spoken line to SQLite…', 40);
            const addRes = addSpokenLine(db, {
              chapter: body.chapter,
              panelKey: body.panel_key,
              verbatimText: body.verbatim_text,
              speakerQuery: body.speaker_query || null,
              speakerConfidence: body.speaker_confidence || undefined,
              speakerRaw: body.speaker_raw || null,
              qaStatus: body.qa_status || 'human_verified',
              note: body.note || '',
              actor: body.actor || 'ui',
            });
            jobCtx.step('Updating Dialogue Wiki…', 80);
            await compileGraphWiki(db, absSeries, { actor: body.actor || 'ui' });
            return { addRes, _summary: `Added spoken line on ${body.panel_key}` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.addRes, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/bubble-qa') {
        const body = await readJsonBody(req);
        if (!body.panel_key) {
          sendJson(res, 400, { ok: false, error: 'panel_key is required' });
          return;
        }
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.panel_key, actionType: 'bubble_qa', label: `Bubble QA ${body.panel_key}` },
          async () => {
            const resQa = setPanelBubbleQa(db, {
              panelKey: body.panel_key,
              chapter: body.chapter || '',
              panelRole: body.panel_role || 'art',
              qaStatus: body.qa_status || 'verified_empty',
              note: body.note || '',
              actor: body.actor || 'ui',
            });
            return { resQa, _summary: `Marked ${body.panel_key} as ${body.qa_status || 'verified_empty'}` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.resQa, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/ocr/diffs') {
        const chapter = url.searchParams.get('chapter') || null;
        const limit = Number(url.searchParams.get('limit') || 100);
        sendJson(res, 200, {
          ok: true,
          summary: getOcrQaSummary(db),
          diffs: getOcrReviewDiffs(db, { chapter, limit }),
        });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ocr/plan') {
        const body = await readJsonBody(req);
        const scopeId = body.chapter || '*';
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: body.chapter ? 'chapter' : 'series', scopeId, actionType: 'ocr_plan', label: `Export OCR batches (${scopeId})` },
          async (jobCtx) => {
            jobCtx.step('Auditing spoken lines…', 25);
            const auditRes = auditSpokenLines(db, { chapter: body.chapter || null, actor: 'ui' });
            const { buildOcrWorklist } = await import('../comix-ocr-librarian.mjs');
            jobCtx.step('Building OCR QA batches…', 55);
            const wl = await buildOcrWorklist(absSeries, {
              chapters: body.chapter ? [body.chapter] : effectiveChaptersFor(reqCtx) || null,
              includeRaw: Boolean(body.include_raw),
            });
            const outDir = path.join(absSeries, 'ocr_qa_batches');
            await fs.mkdir(outDir, { recursive: true });
            const chunkSize = Math.max(1, Number(body.chunk_size) || 12);
            const chunks = [];
            for (let i = 0; i < wl.panels.length; i += chunkSize) {
              const idx = chunks.length + 1;
              const slice = wl.panels.slice(i, i + chunkSize);
              const fname = `batch-${String(idx).padStart(2, '0')}.json`;
              await fs.writeFile(path.join(outDir, fname), JSON.stringify(slice, null, 2), 'utf8');
              chunks.push({ file: fname, panels: slice.length, chapters: [...new Set(slice.map((p) => p.chapter))] });
            }
            await compileGraphWiki(db, absSeries, { actor: 'ui' });
            return {
              out_dir: outDir,
              panels_needing_vision: wl.panels.length,
              chunks,
              audit: { newly_quarantined: auditRes.newly_quarantined, newly_flagged_suspect: auditRes.newly_flagged_suspect },
              _summary: `Exported ${chunks.length} OCR QA batch(es) (${wl.panels.length} panels)`,
            };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, {
          ok: true,
          out_dir: result.out_dir,
          panels_needing_vision: result.panels_needing_vision,
          chunks: result.chunks,
          audit: result.audit,
          receipt,
          catalog: stripInternalCatalog(updated),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/wiki/toc') {
        const wikiRoot = path.join(absSeries, 'graph_wiki');
        const tocPath = path.join(wikiRoot, 'TABLE_OF_CONTENTS.md');
        const graphIndex = await readJsonSafe(path.join(wikiRoot, 'GRAPH_INDEX.json'));
        let markdown = '';
        try {
          markdown = await fs.readFile(tocPath, 'utf8');
        } catch {
          markdown = '# Wiki Not Compiled Yet\n\nClick **Compile Wiki** in Actions to generate `graph_wiki/TABLE_OF_CONTENTS.md`.';
        }
        sendJson(res, 200, {
          ok: true,
          toc_path: tocPath,
          root_hub_path: path.join(absSeries, 'WIKI.md'),
          markdown,
          summary: getGraphSummary(db),
          index: graphIndex,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/wiki/page') {
        const rawPage = String(url.searchParams.get('path') || '').trim().replace(/\\/g, '/');
        const cleanPage = rawPage.endsWith('.md') ? rawPage : `${rawPage}.md`;
        const parts = cleanPage.split('/').filter(Boolean);
        if (!parts.length) {
          sendJson(res, 400, { ok: false, error: 'Invalid wiki path' });
          return;
        }
        if (parts.some((p) => p === '.' || p === '..')) {
          sendJson(res, 403, { ok: false, error: 'Path escapes graph_wiki' });
          return;
        }
        const wikiRoot = path.join(absSeries, 'graph_wiki');
        const target = path.resolve(wikiRoot, ...parts);
        const rel = path.relative(wikiRoot, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          sendJson(res, 403, { ok: false, error: 'Path escapes graph_wiki' });
          return;
        }
        try {
          const markdown = await fs.readFile(target, 'utf8');
          sendJson(res, 200, { ok: true, path: cleanPage, markdown });
        } catch {
          sendJson(res, 404, { ok: false, error: `Wiki page not found: ${cleanPage}` });
        }
        return;
      }

      if (req.method === 'GET' && pathname === '/api/scene-wiki/toc') {
        const sceneRoot = path.join(absSeries, 'scene_wiki');
        const tocPath = path.join(sceneRoot, 'INDEX.md');
        const sceneIndex = await readJsonSafe(path.join(sceneRoot, 'SCENE_INDEX.json'));
        let markdown = '';
        try {
          markdown = await fs.readFile(tocPath, 'utf8');
        } catch {
          markdown = '# Objective Scene & Object Atlas Not Compiled Yet\n\nClick **Compile Scene Atlas** to generate `scene_wiki/INDEX.md`.';
        }
        sendJson(res, 200, {
          ok: true,
          toc_path: tocPath,
          markdown,
          index: sceneIndex,
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/scene-wiki/page') {
        const rawPage = String(url.searchParams.get('path') || '').trim().replace(/\\/g, '/');
        const cleanPage = rawPage.endsWith('.md') ? rawPage : `${rawPage}.md`;
        const parts = cleanPage.split('/').filter(Boolean);
        if (!parts.length) {
          sendJson(res, 400, { ok: false, error: 'Invalid scene wiki path' });
          return;
        }
        if (parts.some((p) => p === '.' || p === '..')) {
          sendJson(res, 403, { ok: false, error: 'Path escapes scene_wiki' });
          return;
        }
        const sceneRoot = path.join(absSeries, 'scene_wiki');
        const target = path.resolve(sceneRoot, ...parts);
        const rel = path.relative(sceneRoot, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          sendJson(res, 403, { ok: false, error: 'Path escapes scene_wiki' });
          return;
        }
        try {
          const markdown = await fs.readFile(target, 'utf8');
          sendJson(res, 200, { ok: true, path: cleanPage, markdown });
        } catch {
          sendJson(res, 404, { ok: false, error: `Scene wiki page not found: ${cleanPage}` });
        }
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scene-wiki/compile') {
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'series', scopeId: 'scene_wiki', actionType: 'compile_scene_wiki', label: 'Compile Objective Scene Atlas' },
          async (jobCtx) => {
            jobCtx.step('Building Objective Scene & Object Atlas…', 40);
            const catalog = await loadCatalogFresh();
            const compiled = await compileSceneWiki(db, absSeries, { catalog });
            jobCtx.step('Reconciling checklist…', 85);
            await reconcilePipelineStates(db, absSeries, { actor: 'ui' });
            return { compiled, _summary: `Scene Atlas compiled (${compiled?.totals?.story_panels ?? 0} panels, ${compiled?.totals?.objects ?? 0} objects)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, compiled: result.compiled, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/order/verify') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const reqChs = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (body.chapter ? [body.chapter] : null);
        const targets = reqChs
          ? catalog.chapters.filter((c) => reqChs.includes(c.chapter)).map((c) => c.chapter)
          : catalog.chapters.map((c) => c.chapter);
        const scopeId = targets.length === 1 ? targets[0] : (reqChs ? `${targets.length}ch` : '*');
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: targets.length === 1 ? 'chapter' : 'series', scopeId, actionType: 'verify_order', label: `Verify order (${scopeId})` },
          async (jobCtx) => {
            const results = [];
            for (let i = 0; i < targets.length; i++) {
              const ch = targets[i];
              jobCtx.step(`Verifying ${ch} sequence & seams…`, Math.round(((i + 1) / Math.max(1, targets.length)) * 85));
              results.push(await verifyOrderIntoDb(db, absSeries, ch, 'ui'));
            }
            return { results, _summary: `Verified order across ${results.length} chapter(s)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, results: result.results, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/order/lock') {
        const body = await readJsonBody(req);
        const targets = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (body.chapter ? [body.chapter] : []);
        if (!targets.length) {
          sendJson(res, 400, { ok: false, error: 'chapter or chapters required' });
          return;
        }
        const scopeId = targets.length === 1 ? targets[0] : `${targets.length}ch`;
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: targets.length === 1 ? 'chapter' : 'series', scopeId, actionType: 'lock_order', label: `Lock order (${scopeId})` },
          async (jobCtx) => {
            const lockedList = [];
            for (let i = 0; i < targets.length; i++) {
              const ch = targets[i];
              jobCtx.step(`Locking ${ch}…`, Math.round(((i + 1) / targets.length) * 90));
              lockedList.push(lockChapterOrder(db, ch, {
                force: Boolean(body.force),
                actor: 'ui',
                note: body.note || '',
              }));
            }
            return {
              locked: lockedList[0],
              results: lockedList,
              _summary: targets.length === 1 ? `Locked ${targets[0]} (ORDER_VERIFIED)` : `Locked ${lockedList.length} chapter(s) (ORDER_VERIFIED)`,
            };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, ...result.locked, results: result.results, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/order/unlock') {
        const body = await readJsonBody(req);
        const targets = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (body.chapter ? [body.chapter] : []);
        if (!targets.length) {
          sendJson(res, 400, { ok: false, error: 'chapter or chapters required' });
          return;
        }
        const scopeId = targets.length === 1 ? targets[0] : `${targets.length}ch`;
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: targets.length === 1 ? 'chapter' : 'series', scopeId, actionType: 'unlock_order', label: `Unlock order (${scopeId})` },
          async (jobCtx) => {
            const unlockedList = [];
            for (let i = 0; i < targets.length; i++) {
              const ch = targets[i];
              jobCtx.step(`Unlocking ${ch}…`, Math.round(((i + 1) / targets.length) * 90));
              unlockedList.push(unlockChapterOrder(db, ch, {
                actor: 'ui',
                note: body.note || '',
              }));
            }
            return {
              unlocked: unlockedList[0],
              results: unlockedList,
              _summary: targets.length === 1 ? `Unlocked ${targets[0]} for editing` : `Unlocked ${unlockedList.length} chapter(s) for editing`,
            };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, ...result.unlocked, results: result.results, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/reorder') {
        const body = await readJsonBody(req);
        if (!body.chapter || !Array.isArray(body.ordered_keys) || !body.ordered_keys.length) {
          sendJson(res, 400, { ok: false, error: 'chapter and ordered_keys required' });
          return;
        }
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'chapter', scopeId: body.chapter, actionType: 'reorder', label: `Reorder ${body.chapter}`, affectedChapters: [body.chapter], locksChapter: true },
          async (jobCtx) => {
            jobCtx.step(`Updating panel order in ${body.chapter}…`, 45);
            const reordered = applyReorder(db, body.chapter, body.ordered_keys, 'ui');
            await postFixChapterChecks(db, absSeries, jobCtx, [body.chapter], { actor: 'ui', pct: 85 });
            return { reordered, _summary: `Reordered ${body.ordered_keys.length} panels & updated ${body.chapter} checks` };
          },
          (result) => ({ ...result.reordered }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/clear-auto-skip-wm') {
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'series', scopeId: '*', actionType: 'clear_auto_skip_wm', label: 'Clear auto-skipped watermarks' },
          async () => {
            const cleared = await clearAutoSkippedWatermarks(db, absSeries, 'ui');
            return { cleared, _summary: 'Cleared auto-skipped watermarks' };
          },
        );
        const updated = await loadCatalogFresh();
        const lineup = await loadLineup(absSeries, updated.series, updated.chapters.map((c) => c.chapter), db);
        sendJson(res, 200, { ok: true, ...result.cleared, lineup, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/scan-ribbon-wm') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const reqChs = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (body.chapter ? [body.chapter] : null);
        const targets = reqChs
          ? catalog.chapters.filter((c) => reqChs.includes(c.chapter)).map((c) => c.chapter)
          : catalog.chapters.map((c) => c.chapter);
        const scopeId = targets.length === 1 ? targets[0] : (reqChs ? `${targets.length}ch` : '*');
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: targets.length === 1 ? 'chapter' : 'series', scopeId, actionType: 'scan_wm', label: `Scan watermarks (${scopeId})` },
          async (jobCtx) => {
            const results = [];
            for (let i = 0; i < targets.length; i++) {
              const ch = targets[i];
              jobCtx.step(`Scanning ${ch} for watermarks…`, Math.round(((i + 1) / Math.max(1, targets.length)) * 85));
              results.push(await scanRibbonWatermarksForChapter(absSeries, ch));
            }
            return { results, _summary: `Scanned watermarks across ${results.length} chapter(s)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, results: result.results, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/scrub-wm-chapter') {
        const body = await readJsonBody(req);
        if (!body.chapter) {
          sendJson(res, 400, { ok: false, error: 'chapter required' });
          return;
        }
        assertOrderVerified(db, body.chapter, { force: Boolean(body.force) });
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'chapter', scopeId: body.chapter, actionType: 'scrub_wm_chapter', label: `Clean watermarks in ${body.chapter}`, affectedChapters: [body.chapter], locksChapter: true },
          async (jobCtx) => {
            const catalog = await loadCatalogFresh();
            const mode = body.mode || 'ribbon';
            const sourceList = mode === 'panel' ? catalog.panels : (catalog.ribbon_panels?.length ? catalog.ribbon_panels : catalog.panels);
            const targets = sourceList.filter((p) => p.chapter === body.chapter && p.visual_watermarks?.length && !p.is_non_story && !p.wm_scrubbed);
            const results = [];
            for (let i = 0; i < targets.length; i++) {
              const item = targets[i];
              jobCtx.step(`Cleaning ${item.id} (${i + 1}/${targets.length})…`, Math.round(((i + 1) / Math.max(1, targets.length)) * 80));
              results.push(await applyScrubWatermark(db, absSeries, item, 'ui'));
            }
            await postFixChapterChecks(db, absSeries, jobCtx, [body.chapter], { actor: 'ui', pct: 92 });
            return { results, _summary: `Cleaned ${results.length} watermarked panel(s) in ${body.chapter}` };
          },
          (result) => ({ count: result.results.length, results: result.results }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/verify') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const targets = body.chapter
          ? catalog.chapters.filter((c) => c.chapter === body.chapter).map((c) => c.chapter)
          : catalog.chapters.map((c) => c.chapter);
        const scopeId = body.chapter || '*';
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: body.chapter ? 'chapter' : 'series', scopeId, actionType: 'verify_chapter', label: `Verify coverage (${scopeId})` },
          async () => {
            const verified = await Promise.all(targets.map((ch) => verifyChapterIntoDb(db, absSeries, ch, 'ui')));
            return { verified, _summary: `Verified coverage on ${verified.length} chapter(s)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, verified: result.verified, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/rotate') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const keys = Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : [];
        if (!keys.length) {
          sendJson(res, 400, { ok: false, error: 'key or keys required' });
          return;
        }
        const scopeId = keys.length === 1 ? keys[0] : `batch:${keys.length}`;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId, actionType: 'rotate_panel', label: `Rotate ${scopeId}`, affectedKeys: keys },
          async (jobCtx) => {
            const results = [];
            const touchedChs = new Set();
            for (const key of keys) {
              const item = catalog._allByKey.get(key);
              if (!item) throw Object.assign(new Error(`Item not found: ${key}`), { statusCode: 404 });
              jobCtx.step(`Rotating ${item.id}…`, 50);
              const targetDeg = body.delta !== undefined
                ? ((item.rotation_deg || 0) + Number(body.delta))
                : Number(body.deg ?? 0);
              results.push(await applyRotate(db, absSeries, item, targetDeg, 'ui'));
              if (item.chapter) touchedChs.add(item.chapter);
            }
            await postFixChapterChecks(db, absSeries, jobCtx, [...touchedChs], { actor: 'ui', pct: 88 });
            return { results, _summary: `Rotated ${results.length} panel(s) & updated checks` };
          },
          (result) => ({ results: result.results }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/split') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(body.key);
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Item not found: ${body.key}` });
          return;
        }
        const doCascade = body.cascade !== false;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId: item.key, actionType: 'split_panel', label: `Split ${item.id}${doCascade ? ' & Reorganize' : ''}`, affectedKeys: [item.key], affectedChapters: [item.chapter] },
          async (jobCtx) => {
            jobCtx.step(`Slicing ${item.id} at y=${body.y}px…`, 25);
            const resSplit = await applySplit(db, absSeries, item, body.y, 'ui');
            let cascade = null;
            if (doCascade) {
              cascade = await runSplitCascade(reqCtx, jobCtx, item, resSplit.parts || [], 'split_cascade');
            } else {
              await postFixChapterChecks(db, absSeries, jobCtx, [item.chapter], { actor: 'ui', pct: 85 });
            }
            const summary = doCascade
              ? `Split ${item.id} into ${resSplit.children.length} parts, reorganized ${item.chapter} & rebuilt wikis`
              : `Split ${item.id} into ${resSplit.children.length} parts & updated ${item.chapter}`;
            return { resSplit, cascade, _summary: summary };
          },
          (result) => ({ ...result.resSplit, cascade: result.cascade }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/detect-splits') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(body.key);
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Item not found: ${body.key}` });
          return;
        }
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: item.key, actionType: 'detect_splits', label: `Detect bridge gutters on ${item.id}` },
          async (jobCtx) => {
            jobCtx.step(`Scanning ${item.id} for bridge-aware gutters…`, 40);
            const detected = await detectBridgeSplits(absSeries, item, db, {
              minGutterH: body.min_gutter_h,
              minPanelH: body.min_panel_h,
              transitionMinH: body.transition_min_h,
              bgThresh: body.bg_thresh,
            });
            const n = detected.segments?.length || 0;
            return {
              detected,
              _summary: n >= 2
                ? `Detected ${n} segments (${(detected.bridges || []).length} bridged gutter(s))`
                : 'No horizontal bridge gutters found — use Manual Split Line',
            };
          },
        );
        sendJson(res, 200, { ok: true, key: item.key, ...result.detected, receipt });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/multi-split') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(body.key);
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Item not found: ${body.key}` });
          return;
        }
        let segments = Array.isArray(body.segments) ? body.segments : null;
        if (!segments && Array.isArray(body.split_ys) && body.split_ys.length > 0) {
          const totalH = Number(item.height_px || item.orig_height_px || 0);
          const ys = [...new Set(body.split_ys.map((y) => Math.round(Number(y))).filter((y) => y > 16 && y < totalH - 16))].sort((a, b) => a - b);
          if (!ys.length) {
            sendJson(res, 400, { ok: false, error: 'At least one valid split_y inside image bounds required' });
            return;
          }
          segments = [];
          let prev = 0;
          for (const y of ys) {
            segments.push({ y_start: prev, y_end: y, child_role: 'art', bridge_type: 'manual_cut', bridge_note: `Manual cut at y=${y}` });
            prev = y;
          }
          segments.push({ y_start: prev, y_end: totalH, child_role: 'art', bridge_type: 'manual_cut', bridge_note: 'Final manual segment' });
        }
        if (!segments || segments.length < 2) {
          sendJson(res, 400, { ok: false, error: 'segments (>=2) or split_ys (>=1) required' });
          return;
        }
        const doCascade = body.cascade !== false;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId: item.key, actionType: 'multi_split', label: `Split ${item.id} (${segments.length} parts)`, affectedKeys: [item.key], affectedChapters: [item.chapter] },
          async (jobCtx) => {
            jobCtx.step(`Slicing ${item.id} into ${segments.length} parts…`, 25);
            const resSplit = await applyMultiSplit(db, absSeries, item, segments, 'ui');
            let cascade = null;
            if (doCascade) {
              cascade = await runSplitCascade(reqCtx, jobCtx, item, resSplit.parts || [], 'split_cascade');
            } else {
              await postFixChapterChecks(db, absSeries, jobCtx, [item.chapter], { actor: 'ui', pct: 85 });
            }
            const summary = doCascade
              ? `Split ${item.id} into ${resSplit.children.length} parts, reorganized ${item.chapter} & rebuilt wikis`
              : `Split ${item.id} into ${resSplit.children.length} parts & updated ${item.chapter}`;
            return { resSplit, cascade, _summary: summary };
          },
          (result) => ({ ...result.resSplit, cascade: result.cascade }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/reset-split') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const item = catalog._allByKey.get(body.key);
        if (!item) {
          sendJson(res, 404, { ok: false, error: `Item not found: ${body.key}` });
          return;
        }
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          {
            scopeType: 'panel',
            scopeId: item.split_parent_key || item.key,
            actionType: 'reset_split',
            label: `Undo split on ${item.id}`,
            affectedKeys: (catalog.ribbon_panels || [])
              .filter((p) => p.key === item.key || (item.split_parent_key && p.split_parent_key === item.split_parent_key))
              .map((p) => p.key),
            affectedChapters: [item.chapter],
          },
          async (jobCtx) => {
            jobCtx.step('Restoring original unsplit panel…', 40);
            const resReset = await applyResetSplit(db, absSeries, item, 'ui');
            jobCtx.step(`Reorganizing ${item.chapter} & updating wikis…`, 78);
            await Promise.all([
              compileGraphWiki(db, absSeries, { actor: 'ui' }),
              compileSceneWiki(db, absSeries, { actor: 'ui' }),
            ]);
            await postFixChapterChecks(db, absSeries, jobCtx, [item.chapter], { actor: 'ui', pct: 92 });
            return { resReset, _summary: `Restored unsplit panel & updated ${item.chapter}` };
          },
          (result) => ({ ...result.resReset }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/mark') {
        const body = await readJsonBody(req);
        if (!body.key || !body.mark) {
          sendJson(res, 400, { ok: false, error: 'key and mark required' });
          return;
        }
        const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.key, actionType: 'flag_cleanup_mark', label: `${enabled ? 'Flag' : 'Clear'} ${body.mark} on ${body.key.split(':').pop()}` },
          async () => {
            const r = setCleanupMark(db, body.key, body.mark, enabled, {
              chapter: body.chapter || null,
              note: body.note || '',
              actor: 'ui',
            });
            return { r, _summary: `${enabled ? 'Flagged' : 'Cleared'} ${body.mark} in SQLite queue` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.r, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/bulk-mark') {
        const body = await readJsonBody(req);
        if (!Array.isArray(body.keys) || !body.mark) {
          sendJson(res, 400, { ok: false, error: 'keys[] and mark required' });
          return;
        }
        const enabled = body.enabled !== undefined ? Boolean(body.enabled) : true;
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'series', scopeId: `marks:${body.mark}`, actionType: 'bulk_flag_mark', label: `${enabled ? 'Flag' : 'Clear'} ${body.mark} (${body.keys.length} panels)` },
          async () => {
            const r = bulkSetCleanupMark(db, body.keys, body.mark, enabled, {
              note: body.note || '',
              actor: 'ui',
            });
            return { r, _summary: `${enabled ? 'Flagged' : 'Cleared'} ${body.mark} on ${body.keys.length} panel(s)` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, result: result.r, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/tags') {
        const body = await readJsonBody(req);
        if (!body.key || !body.tag) {
          sendJson(res, 400, { ok: false, error: 'key and tag are required' });
          return;
        }
        const enabled = body.enabled !== false;
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.key, actionType: 'panel_tag', label: `${enabled ? 'Tag' : 'Untag'} ${body.tag} on ${body.key.split(':').pop()}` },
          async () => {
            const saved = setPanelTag(db, body.key, body.tag, enabled, { chapter: body.chapter || null, actor: 'ui' });
            return { saved, _summary: `${enabled ? 'Added' : 'Removed'} tag "${body.tag}" on ${body.key.split(':').pop()}` };
          },
        );
        const updated = await loadCatalogFresh();
        sendJson(res, 200, { ok: true, tag: result.saved, receipt, catalog: stripInternalCatalog(updated) });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/entities/index') {
        const catalog = await loadCatalogFresh();
        const entities = buildEntityIndex(db, catalog);
        sendJson(res, 200, { ok: true, series: seriesSlug, entities });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/entities/web') {
        const entityQuery = url.searchParams.get('entity') || '';
        if (!entityQuery) {
          sendJson(res, 400, { ok: false, error: 'entity query param required' });
          return;
        }
        const catalog = await loadCatalogFresh();
        const web = buildEntityReferenceWeb(db, catalog, entityQuery);
        if (!web) {
          sendJson(res, 404, { ok: false, error: `Entity not found: ${entityQuery}` });
          return;
        }
        sendJson(res, 200, { ok: true, series: seriesSlug, web });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/entities/ref-update') {
        const body = await readJsonBody(req);
        if (!body.entity_id || !body.panel_key) {
          sendJson(res, 400, { ok: false, error: 'entity_id and panel_key required' });
          return;
        }
        const { receipt, result } = await jobEngine.runJob(
          { scopeType: 'panel', scopeId: body.panel_key, actionType: 'entity_ref_update', label: `Update ref parts (${body.entity_id} · ${body.panel_key.split(':').pop()})` },
          async () => {
            const saved = upsertEntityRefParts(db, { ...body, actor: 'ui' });
            return { saved, _summary: `Saved reference parts for ${body.entity_id} on ${body.panel_key.split(':').pop()}` };
          },
        );
        const catalog = await loadCatalogFresh();
        const web = buildEntityReferenceWeb(db, catalog, body.entity_id);
        sendJson(res, 200, { ok: true, ref: result.saved, web, receipt });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/run-queue') {
        const body = await readJsonBody(req);
        const targetChapter = body.chapter || null;
        const reqChs = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : (targetChapter ? [targetChapter] : null);
        const reqKeys = Array.isArray(body.target_keys) && body.target_keys.length ? new Set(body.target_keys.map(String)) : null;
        const stageMode = String(body.stage || 'all'); // 'all' | 'cuts' | 'wiki'

        const selectQueuePanels = (cat) => (cat.ribbon_panels || []).filter((p) => {
          if (p.is_non_story) return false;
          if (reqKeys && !reqKeys.has(p.key)) return false;
          if (reqChs && !reqChs.includes(p.chapter)) return false;
          const hasMarks = (p.cleanup_marks || []).length > 0;
          const isIncomplete = Boolean(p.pipeline && !p.pipeline.all_pass);
          const hasWm = Boolean(p.has_watermark && !p.wm_scrubbed);
          return hasMarks || isIncomplete || hasWm;
        });

        // Pre-resolve exact flagged panels so SSE + active_jobs lock ONLY those panels immediately
        const preCatalog = await loadCatalogFresh();
        const prePanels = selectQueuePanels(preCatalog);
        const affectedKeys = prePanels.map((p) => p.key);
        const affectedChapters = [...new Set(prePanels.map((p) => p.chapter).concat(reqChs || []))].filter(Boolean);
        const scopeId = targetChapter || (affectedChapters.length === 1 ? affectedChapters[0] : (affectedChapters.length ? `${affectedChapters.length}ch` : 'queue'));
        const panelCountLbl = affectedKeys.length ? `${affectedKeys.length} panel${affectedKeys.length === 1 ? '' : 's'}` : scopeId;

        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          {
            scopeType: targetChapter ? 'chapter' : 'series',
            scopeId,
            actionType: 'run_cleanup_queue',
            label: stageMode === 'cuts'
              ? `Run Cuts Check (${panelCountLbl})`
              : stageMode === 'wiki'
                ? `Run Wiki Pass (${panelCountLbl})`
                : `Run Auto Mechanics (${panelCountLbl})`,
            affectedKeys,
            affectedChapters,
            locksChapter: affectedKeys.length === 0,
          },
          async (jobCtx) => {
            let catalog = await loadCatalogFresh();
            let panels = selectQueuePanels(catalog);
            const outcomeMap = new Map();
            const getOutcome = (p) => {
              if (!outcomeMap.has(p.key)) {
                outcomeMap.set(p.key, {
                  key: p.key,
                  id: p.id,
                  chapter: p.chapter,
                  status: 'clean',
                  actions: [],
                  remaining: [],
                });
              }
              return outcomeMap.get(p.key);
            };
            for (const p of panels) getOutcome(p);

            const summary = {
              stage_mode: stageMode,
              total_flagged: panels.length,
              wm_chapters_scanned: 0,
              wm_scrubbed: 0,
              cut_trials_run: 0,
              splits_detected: 0,
              bubble_chapters_scanned: 0,
              bubbles_detected: 0,
              ocr_audited: false,
              ocr_verified_clean: 0,
              scene_drafted: 0,
              scene_review_remaining: 0,
              wiki_blocked_reason: null,
              manual_remaining: [],
              outcomes: [],
            };

            const runMechanics = stageMode === 'all' || stageMode === 'cuts';
            const runWiki = stageMode === 'all' || stageMode === 'wiki';

            // ── STAGE 1: Mechanical Watermark Scan (if cache missing) + Auto-Scrub ──
            if (runMechanics && affectedChapters.length) {
              let scannedAnyWm = false;
              for (let ci = 0; ci < affectedChapters.length; ci++) {
                const ch = affectedChapters[ci];
                const wmCachePath = path.join(absSeries, ch, '01_ribbon_panels', 'ribbon_watermarks.json');
                const manifestPath = path.join(absSeries, ch, '01_ribbon_panels', 'ribbon_manifest.json');
                if (existsSync(manifestPath) && !existsSync(wmCachePath)) {
                  jobCtx.step(`Scanning watermarks in ${ch} (${ci + 1}/${affectedChapters.length})…`, 12);
                  try {
                    const wmRes = await scanRibbonWatermarksForChapter(absSeries, ch);
                    summary.wm_chapters_scanned++;
                    scannedAnyWm = true;
                    jobCtx.log(`${ch}: scanned ${wmRes.scanned} panels, ${wmRes.detected} watermark(s)`);
                  } catch (wmErr) {
                    jobCtx.log(`${ch}: watermark scan skipped (${wmErr.message})`);
                  }
                }
              }
              if (scannedAnyWm) {
                appendEvent(db, {
                  chapter: targetChapter,
                  itemKey: null,
                  eventType: 'scanner.watermarks_completed',
                  actor: 'queue_runner',
                  payload: { chapters_scanned: summary.wm_chapters_scanned },
                });
                catalog = await loadCatalogFresh();
                panels = selectQueuePanels(catalog);
                for (const p of panels) getOutcome(p);
              }

              const wmTargets = panels.filter((p) =>
                (p.cleanup_marks.includes('needs_wm_clean') || (p.has_watermark && !p.wm_scrubbed)) &&
                p.visual_watermarks?.length
              );
              for (let i = 0; i < wmTargets.length; i++) {
                const p = wmTargets[i];
                const pct = 18 + Math.round(((i + 1) / Math.max(1, wmTargets.length)) * 14);
                jobCtx.step(`Cleaning watermark on ${p.id} (${i + 1}/${wmTargets.length})…`, pct);
                await applyScrubWatermark(db, absSeries, p, 'queue_runner');
                if (p.cleanup_marks.includes('needs_wm_clean')) {
                  setCleanupMark(db, p.key, 'needs_wm_clean', false, { chapter: p.chapter, actor: 'queue_runner' });
                }
                summary.wm_scrubbed++;
                const o = getOutcome(p);
                o.status = 'fixed';
                o.actions.push('Watermark cleaned');
              }
            }

            // ── STAGE 2: Mechanical Cut Audit + Training Trial Capture ──
            const cutBlockedKeys = new Set();
            if (runMechanics) {
              const splitTargets = panels.filter((p) => {
                if (p.cleanup_marks.includes('needs_split')) return true;
                if (stageMode === 'cuts') return !p.split_parent_key;
                // In full auto mode, audit tall unsplit panels (>= 2400px) that haven't had a cut trial yet
                const h = Number(p.height_px || p.orig_height_px || 0);
                return !p.split_parent_key && h >= 2400 && !hasCutAutoTrial(db, p.key);
              });
              for (let i = 0; i < splitTargets.length; i++) {
                const p = splitTargets[i];
                const pct = 34 + Math.round(((i + 1) / Math.max(1, splitTargets.length)) * 20);
                jobCtx.step(`Checking cut lines on ${p.id} (${i + 1}/${splitTargets.length})…`, pct);
                const det = await detectBridgeSplits(absSeries, p, db, {});
                recordCutAutoTrial(db, p, det, { actor: 'queue_runner' });
                summary.cut_trials_run++;
                const o = getOutcome(p);
                if ((det.segments || []).length >= 2) {
                  summary.splits_detected++;
                  cutBlockedKeys.add(p.key);
                  if (!p.cleanup_marks.includes('needs_split')) {
                    setCleanupMark(db, p.key, 'needs_split', true, {
                      chapter: p.chapter,
                      note: `Auto-cut found ${det.segments.length} segments — review & split`,
                      actor: 'queue_runner',
                    });
                    p.cleanup_marks.push('needs_split');
                  }
                  o.actions.push(`${det.segments.length} cuts found`);
                  o.remaining.push({ mark: 'needs_split', reason: 'Review & split' });
                  jobCtx.log(`${p.id}: found ${det.segments.length} segments (held for human cut review)`);
                } else if (p.cleanup_marks.includes('needs_split')) {
                  cutBlockedKeys.add(p.key);
                  const reason = 'Manual cut';
                  summary.manual_remaining.push({ key: p.key, mark: 'needs_split', reason });
                  o.remaining.push({ mark: 'needs_split', reason });
                  jobCtx.log(`${p.id}: 0 horizontal gutters`);
                } else {
                  o.actions.push('Cut check passed');
                }
              }

              // Report needs_rotate honestly (angle choice is human)
              const rotTargets = panels.filter((p) => p.cleanup_marks.includes('needs_rotate'));
              for (const p of rotTargets) {
                cutBlockedKeys.add(p.key);
                const reason = 'Rotation';
                summary.manual_remaining.push({ key: p.key, mark: 'needs_rotate', reason });
                getOutcome(p).remaining.push({ mark: 'needs_rotate', reason });
              }
            }

            // ── STAGE 3: Mechanical Speech-Bubble Scan ($0) + Dialogue Audit ──
            if (runMechanics && affectedChapters.length) {
              let scannedAnyBubbles = false;
              for (let ci = 0; ci < affectedChapters.length; ci++) {
                const ch = affectedChapters[ci];
                const bubbleCachePath = path.join(absSeries, ch, '01_ribbon_panels', 'ribbon_bubbles.json');
                const manifestPath = path.join(absSeries, ch, '01_ribbon_panels', 'ribbon_manifest.json');
                if (existsSync(manifestPath) && !existsSync(bubbleCachePath)) {
                  jobCtx.step(`Detecting speech bubbles in ${ch} (${ci + 1}/${affectedChapters.length})…`, 60);
                  try {
                    const bRes = await scanRibbonBubblesForChapter(absSeries, ch);
                    summary.bubble_chapters_scanned++;
                    summary.bubbles_detected += Number(bRes.with_bubbles || 0);
                    scannedAnyBubbles = true;
                    jobCtx.log(`${ch}: scanned ${bRes.scanned} panels, ${bRes.with_bubbles} with speech bubbles`);
                  } catch (bErr) {
                    jobCtx.log(`${ch}: bubble scan skipped (${bErr.message})`);
                  }
                }
              }
              if (scannedAnyBubbles) {
                appendEvent(db, {
                  chapter: targetChapter,
                  itemKey: null,
                  eventType: 'scanner.bubbles_completed',
                  actor: 'queue_runner',
                  payload: { chapters_scanned: summary.bubble_chapters_scanned, bubbles_detected: summary.bubbles_detected },
                });
                catalog = await loadCatalogFresh();
                panels = selectQueuePanels(catalog);
                for (const p of panels) getOutcome(p);
              }

              if (panels.some((p) => p.cleanup_marks.includes('needs_ocr_fix') || p.pipeline?.s3_ocr === 'PENDING')) {
                jobCtx.step('Verifying dialogue & OCR checks…', 70);
                auditSpokenLines(db, { chapter: targetChapter, actor: 'queue_runner' });
                summary.ocr_audited = true;
                for (const p of panels) {
                  const o = getOutcome(p);
                  if (p.cleanup_marks.includes('needs_ocr_fix')) {
                    if (!p.has_ocr_suspect && !p.missing_ocr_bubble) {
                      setCleanupMark(db, p.key, 'needs_ocr_fix', false, { chapter: p.chapter, actor: 'queue_runner' });
                      summary.ocr_verified_clean++;
                      o.status = 'fixed';
                      o.actions.push('Dialogue clean');
                    } else {
                      const reason = 'Dialogue review';
                      summary.manual_remaining.push({ key: p.key, mark: 'needs_ocr_fix', reason });
                      o.remaining.push({ mark: 'needs_ocr_fix', reason });
                    }
                  } else if (
                    p.split_parent_key &&
                    p.pipeline?.s3_ocr === 'PENDING' &&
                    !p.missing_ocr_bubble &&
                    !p.has_ocr_suspect &&
                    !(p.spoken_lines || []).length
                  ) {
                    try {
                      db.prepare("UPDATE panel_pipeline_state SET s3_ocr = 'PASS' WHERE panel_key = ? AND s3_ocr = 'PENDING'").run(p.key);
                      summary.ocr_verified_clean++;
                      o.status = 'fixed';
                      o.actions.push('Dialogue passed');
                    } catch {}
                  }
                }
              }
            }

            // ── STAGE 4: Wiki / Scene Pass (ONLY on panels that cleared Cuts & Mechanics) ──
            if (runWiki) {
              const sceneTargets = panels.filter((p) => {
                if (cutBlockedKeys.has(p.key)) return false;
                if (p.cleanup_marks.includes('needs_split') || p.cleanup_marks.includes('needs_rotate')) return false;
                if (p.cleanup_marks.includes('needs_wm_clean') || (p.has_watermark && !p.wm_scrubbed)) return false;
                if (stageMode === 'wiki') return true;
                return p.cleanup_marks.includes('needs_scene_scan') || p.pipeline?.s4_scene !== 'PASS';
              });
              if (sceneTargets.length) {
                const guard = adminStore.evaluateGuardrails({ task: 'scene_scan', panelCount: sceneTargets.length });
                if (!guard.allowed) {
                  summary.wiki_blocked_reason = guard.reason || 'local_only';
                  summary.scene_review_remaining = sceneTargets.length;
                  for (const p of sceneTargets) {
                    const reason = p.scene?.qa_status === 'inherited_draft' ? 'Draft ready' : 'Needs Wiki (local-only)';
                    summary.manual_remaining.push({ key: p.key, mark: 'needs_scene_scan', reason });
                    getOutcome(p).remaining.push({ mark: 'needs_scene_scan', reason });
                  }
                } else {
                  for (let i = 0; i < sceneTargets.length; i++) {
                    const p = sceneTargets[i];
                    const pct = 75 + Math.round(((i + 1) / Math.max(1, sceneTargets.length)) * 15);
                    jobCtx.step(`Scanning Wiki/Scene on ${p.id} (${i + 1}/${sceneTargets.length})…`, pct);
                    const imgAbs = p.image_path ? path.resolve(absSeries, p.image_path) : null;
                    const agentRes = await adminStore.runAgentTask({
                      task: 'scene_scan',
                      series: ctx.slug,
                      chapter: p.chapter,
                      panelKey: p.key,
                      imagePath: imgAbs,
                      panelCount: 1,
                      prompt: `Describe the visible scene, setting, people, and props in comic panel ${p.key} concisely in plain factual sentences.`,
                    });
                    if (agentRes.ok && agentRes.text) {
                      upsertPanelScene(db, p.key, {
                        ...(p.scene || {}),
                        chapter: p.chapter,
                        setting_desc: agentRes.text.slice(0, 600),
                        qa_status: 'agent_draft',
                        qa_notes: `Scanned via ${guard.provider_id}/${guard.model} (trace ${agentRes.trace?.trace_id || ''})`,
                      }, { actor: 'agent_scene_scan' });
                      summary.scene_drafted++;
                      const o = getOutcome(p);
                      o.actions.push(`Wiki draft (${agentRes.usage?.total_tokens || 0} tok)`);
                      summary.scene_review_remaining++;
                      const reason = 'Draft ready';
                      summary.manual_remaining.push({ key: p.key, mark: 'needs_scene_scan', reason });
                      o.remaining.push({ mark: 'needs_scene_scan', reason });
                    } else {
                      summary.scene_review_remaining++;
                      const reason = `Scan failed: ${agentRes.error || 'error'}`;
                      summary.manual_remaining.push({ key: p.key, mark: 'needs_scene_scan', reason });
                      getOutcome(p).remaining.push({ mark: 'needs_scene_scan', reason });
                    }
                  }
                }
              }
            }

            jobCtx.step('Refreshing chapter order & pipeline checks…', 94);
            await reconcilePipelineStates(db, absSeries, { chapters: affectedChapters.length ? affectedChapters : null, actor: 'queue_runner' });

            for (const o of outcomeMap.values()) {
              if (!o.actions.length) o.actions.push('Checks refreshed');
              if (o.remaining.length) o.status = 'needs_review';
              else if (o.status !== 'fixed') o.status = 'clean';
              summary.outcomes.push(o);
            }

            const parts = [];
            if (summary.wm_chapters_scanned) parts.push(`${summary.wm_chapters_scanned} ch watermark-scanned`);
            if (summary.wm_scrubbed) parts.push(`${summary.wm_scrubbed} watermark${summary.wm_scrubbed === 1 ? '' : 's'} cleaned`);
            if (summary.cut_trials_run) parts.push(`${summary.cut_trials_run} cut check${summary.cut_trials_run === 1 ? '' : 's'} (${summary.splits_detected} flagged)`);
            if (summary.bubble_chapters_scanned) parts.push(`${summary.bubbles_detected} bubble panel${summary.bubbles_detected === 1 ? '' : 's'} found`);
            if (summary.ocr_verified_clean) parts.push(`${summary.ocr_verified_clean} dialogue passed`);
            if (summary.scene_drafted) parts.push(`${summary.scene_drafted} wiki drafted`);
            if (summary.scene_review_remaining) {
              parts.push(
                summary.wiki_blocked_reason
                  ? `${summary.scene_review_remaining} awaiting Wiki (local-only)`
                  : `${summary.scene_review_remaining} awaiting Wiki review`
              );
            } else if (summary.manual_remaining.length) {
              parts.push(`${summary.manual_remaining.length} awaiting review`);
            }
            const humanSummary = parts.length ? parts.join(' · ') : `Checked ${panels.length} panel${panels.length === 1 ? '' : 's'}`;

            return {
              summary,
              _summary: humanSummary,
              _jobResult: summary,
            };
          },
          (result) => ({ summary: result.summary }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scene/upsert') {
        const body = await readJsonBody(req);
        if (!body.panel_key) {
          sendJson(res, 400, { ok: false, error: 'panel_key required' });
          return;
        }
        const panelShort = body.panel_key.split(':').pop();
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          {
            scopeType: 'panel',
            scopeId: body.panel_key,
            actionType: 'scene_upsert',
            label: body.approve_draft ? `Approve Scene Draft ${panelShort}` : `Save Scene Card ${panelShort}`,
            affectedKeys: [body.panel_key],
          },
          async (jobCtx) => {
            jobCtx.step('Saving Objective Scene Card to SQLite…', 35);
            let payload = { ...body, qa_status: body.qa_status || 'human_verified' };
            if (body.approve_draft) {
              const existing = db.prepare('SELECT * FROM panel_scenes WHERE panel_key = ?').get(body.panel_key);
              if (existing) {
                const cleanAction = String(existing.objective_action || '').replace(/^\[Inherited from [^\]]+\]\s*/i, '');
                payload = {
                  panel_key: existing.panel_key,
                  chapter: existing.chapter,
                  chapter_num: existing.chapter_num,
                  panel_seq: existing.panel_seq,
                  panel_role: existing.panel_role,
                  shot_type: existing.shot_type,
                  camera_angle: existing.camera_angle,
                  setting_entity_id: existing.setting_entity_id,
                  setting_name: existing.setting_name,
                  setting_visual: existing.setting_visual,
                  people: JSON.parse(existing.people_json || '[]'),
                  objects: JSON.parse(existing.objects_json || '[]'),
                  visual_fx: JSON.parse(existing.fx_sfx_json || '[]'),
                  lighting_mood: existing.lighting_mood,
                  objective_action: cleanAction || existing.objective_action,
                  continuity_note: existing.continuity_note,
                  qa_status: 'human_verified',
                };
              }
            }
            const saved = upsertPanelScene(db, payload, { actor: body.actor || 'ui' });
            // Clear needs_scene_scan automatically once the scene is saved/verified
            setCleanupMark(db, body.panel_key, 'needs_scene_scan', false, { chapter: saved.chapter || body.chapter || null, actor: 'ui' });
            if (body.recompile !== false) {
              jobCtx.step('Updating Objective Scene Atlas & checks…', 75);
              await compileSceneWiki(db, absSeries, { actor: 'ui' });
              await reconcilePipelineStates(db, absSeries, { chapters: saved.chapter ? [saved.chapter] : null, actor: 'ui' });
            }
            return { saved, _summary: body.approve_draft ? `Approved scene draft for ${panelShort}` : `Saved scene card for ${panelShort}` };
          },
          (result) => ({ scene: result.saved }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/scene/approve-drafts') {
        const body = await readJsonBody(req);
        const reqKeys = Array.isArray(body.panel_keys) && body.panel_keys.length ? new Set(body.panel_keys.map(String)) : null;
        const reqChs = Array.isArray(body.chapters) && body.chapters.length ? body.chapters : null;
        const preCatalog = await loadCatalogFresh();
        const targets = (preCatalog.ribbon_panels || []).filter((p) => {
          if (p.is_non_story) return false;
          if (reqKeys && !reqKeys.has(p.key)) return false;
          if (reqChs && !reqChs.includes(p.chapter)) return false;
          return p.scene && (p.scene.qa_status === 'inherited_draft' || (p.cleanup_marks || []).includes('needs_scene_scan'));
        });
        const affectedKeys = targets.map((p) => p.key);
        const affectedChapters = [...new Set(targets.map((p) => p.chapter))].filter(Boolean);
        const scopeId = affectedChapters.length === 1 ? affectedChapters[0] : (affectedChapters.length ? `${affectedChapters.length}ch` : 'drafts');

        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          {
            scopeType: affectedChapters.length === 1 ? 'chapter' : 'series',
            scopeId,
            actionType: 'approve_scene_drafts',
            label: `Approve ${affectedKeys.length} Scene Draft${affectedKeys.length === 1 ? '' : 's'}`,
            affectedKeys,
            affectedChapters,
            locksChapter: false,
          },
          async (jobCtx) => {
            const outcomes = [];
            for (let i = 0; i < targets.length; i++) {
              const p = targets[i];
              jobCtx.step(`Approving scene draft ${p.id} (${i + 1}/${targets.length})…`, Math.round(15 + (i / Math.max(1, targets.length)) * 55));
              const existing = db.prepare('SELECT * FROM panel_scenes WHERE panel_key = ?').get(p.key);
              if (existing) {
                const cleanAction = String(existing.objective_action || '').replace(/^\[Inherited from [^\]]+\]\s*/i, '');
                upsertPanelScene(db, {
                  panel_key: existing.panel_key,
                  chapter: existing.chapter,
                  chapter_num: existing.chapter_num,
                  panel_seq: existing.panel_seq,
                  panel_role: existing.panel_role,
                  shot_type: existing.shot_type,
                  camera_angle: existing.camera_angle,
                  setting_entity_id: existing.setting_entity_id,
                  setting_name: existing.setting_name,
                  setting_visual: existing.setting_visual,
                  people: JSON.parse(existing.people_json || '[]'),
                  objects: JSON.parse(existing.objects_json || '[]'),
                  visual_fx: JSON.parse(existing.fx_sfx_json || '[]'),
                  lighting_mood: existing.lighting_mood,
                  objective_action: cleanAction || existing.objective_action,
                  continuity_note: existing.continuity_note,
                  qa_status: 'human_verified',
                }, { actor: body.actor || 'ui' });
              }
              setCleanupMark(db, p.key, 'needs_scene_scan', false, { chapter: p.chapter, actor: body.actor || 'ui' });
              outcomes.push({
                key: p.key,
                id: p.id,
                chapter: p.chapter,
                status: 'fixed',
                actions: ['Scene draft verified & cleared Needs Scene Scan'],
                remaining: [],
              });
            }
            if (targets.length) {
              jobCtx.step('Updating Scene Atlas & chapter checks…', 82);
              await compileSceneWiki(db, absSeries, { actor: body.actor || 'ui' });
              await reconcilePipelineStates(db, absSeries, { chapters: affectedChapters, actor: body.actor || 'ui' });
            }
            const summary = {
              approved_count: outcomes.length,
              outcomes,
            };
            return {
              summary,
              _summary: `Approved ${outcomes.length} scene draft${outcomes.length === 1 ? '' : 's'} & refreshed chapter checks`,
              _jobResult: summary,
            };
          },
          (result) => ({ summary: result.summary }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/pipeline/reconcile') {
        const body = await readJsonBody(req);
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'series', scopeId: 'pipeline', actionType: 'reconcile_pipeline', label: 'Refresh Chapter Checks', affectedChapters: Array.isArray(body.chapters) ? body.chapters : [] },
          async (jobCtx) => {
            jobCtx.step('Running panel & chapter checks…', 50);
            const r = await reconcilePipelineStates(db, absSeries, {
              chapters: body.chapters || null,
              actor: 'ui',
            });
            return { r, _summary: `Updated checks across ${r.story_panels} panels` };
          },
          (result) => ({ result: result.r }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/merge') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const sliver = catalog._allByKey.get(body.sliver_key);
        const target = catalog._allByKey.get(body.target_key);
        if (!sliver || !target) {
          sendJson(res, 404, { ok: false, error: 'sliver_key and target_key must exist' });
          return;
        }
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId: target.key, actionType: 'merge_panels', label: `Merge ${sliver.id} into ${target.id}`, affectedKeys: [sliver.key, target.key], affectedChapters: [sliver.chapter, target.chapter] },
          async (jobCtx) => {
            jobCtx.step(`Merging ${sliver.id} into ${target.id}…`, 45);
            const resMerge = await applyMerge(db, absSeries, sliver, target, body.position || 'top', 'ui');
            await postFixChapterChecks(db, absSeries, jobCtx, [sliver.chapter, target.chapter], { actor: 'ui', pct: 88 });
            return { resMerge, _summary: `Merged ${sliver.id} into ${target.id} & updated chapter checks` };
          },
          (result) => ({ ...result.resMerge }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/scrub-wm') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const keys = Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : [];
        const scopeId = keys.length === 1 ? keys[0] : `batch:${keys.length}`;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId, actionType: 'scrub_wm', label: `Clean watermark on ${scopeId}`, affectedKeys: keys },
          async (jobCtx) => {
            const results = [];
            const touchedChs = new Set();
            for (let i = 0; i < keys.length; i++) {
              const key = keys[i];
              const item = catalog._allByKey.get(key);
              if (!item) throw Object.assign(new Error(`Item not found: ${key}`), { statusCode: 404 });
              if (!item.visual_watermarks?.length) continue;
              jobCtx.step(`Cleaning ${item.id}…`, Math.round(((i + 1) / Math.max(1, keys.length)) * 80));
              results.push(await applyScrubWatermark(db, absSeries, item, 'ui'));
              if (item.chapter) touchedChs.add(item.chapter);
            }
            await postFixChapterChecks(db, absSeries, jobCtx, [...touchedChs], { actor: 'ui', pct: 92 });
            return { results, _summary: `Cleaned ${results.length} panel(s) & updated checks` };
          },
          (result) => ({ count: result.results.length, results: result.results }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/non-story') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const keys = Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : [];
        const val = Boolean(body.value);
        const scopeId = keys.length === 1 ? keys[0] : `batch:${keys.length}`;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId, actionType: 'set_non_story', label: `${val ? 'Mark Non-Story' : 'Restore Story'}: ${scopeId}`, affectedKeys: keys },
          async (jobCtx) => {
            const results = [];
            const touchedChs = new Set();
            for (const key of keys) {
              const item = catalog._allByKey.get(key);
              if (!item) continue;
              results.push(applyNonStory(db, item, val, 'ui'));
              if (item.chapter) touchedChs.add(item.chapter);
            }
            await postFixChapterChecks(db, absSeries, jobCtx, [...touchedChs], { actor: 'ui', pct: 88 });
            return { results, _summary: `Updated ${results.length} panel(s) & refreshed chapter checks` };
          },
          (result) => ({ results: result.results }),
        );
        return;
      }

      if (req.method === 'POST' && pathname === '/api/ops/reset') {
        const body = await readJsonBody(req);
        const catalog = await loadCatalogFresh();
        const keys = Array.isArray(body.keys) ? body.keys : body.key ? [body.key] : [];
        const scopeId = keys.length === 1 ? keys[0] : `batch:${keys.length}`;
        await runOrBackground(
          body,
          res,
          { jobEngine, loadCatalogFresh },
          { scopeType: 'panel', scopeId, actionType: 'reset_panel', label: `Reset ${scopeId}`, affectedKeys: keys },
          async (jobCtx) => {
            const results = [];
            const touchedChs = new Set();
            for (const key of keys) {
              const item = catalog._allByKey.get(key);
              if (!item) continue;
              results.push(await applyReset(db, absSeries, item, 'ui'));
              if (item.chapter) touchedChs.add(item.chapter);
            }
            await postFixChapterChecks(db, absSeries, jobCtx, [...touchedChs], { actor: 'ui', pct: 88 });
            return { results, _summary: `Reset ${results.length} panel(s) to original & refreshed checks` };
          },
          (result) => ({ results: result.results }),
        );
        return;
      }

      if (req.method === 'GET' && pathname.startsWith('/img/')) {
        const rawRel = pathname.slice('/img/'.length);
        const decodedParts = rawRel.split('/').map((seg) => decodeURIComponent(seg));
        if (decodedParts.some((seg) => !seg || seg === '.' || seg === '..' || seg.includes('\\'))) {
          sendJson(res, 403, { ok: false, error: 'Forbidden path' });
          return;
        }
        const target = path.resolve(absSeries, ...decodedParts);
        const relCheck = path.relative(absSeries, target);
        if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
          sendJson(res, 403, { ok: false, error: 'Path escapes series directory' });
          return;
        }
        let stat;
        try {
          stat = await fs.stat(target);
        } catch {
          sendJson(res, 404, { ok: false, error: 'Image not found' });
          return;
        }
        if (!stat.isFile()) {
          sendJson(res, 404, { ok: false, error: 'Not a file' });
          return;
        }
        const ext = path.extname(target).toLowerCase();
        const reqW = Number(url.searchParams.get('w') || 0);
        const clampedW = reqW >= 64 ? Math.min(1800, Math.round(reqW)) : 0;
        const reqFmt = String(url.searchParams.get('fmt') || '').toLowerCase();
        const isRaster = ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp';

        // On-the-fly disk-cached WebP thumbnail (?w=...) or bit-exact Lossless WebP VP8L (?fmt=webp on PNG/JPG)
        const wantThumb = isRaster && clampedW > 0;
        const wantLosslessWebp = isRaster && !wantThumb && reqFmt === 'webp' && ext !== '.webp';

        if (wantThumb || wantLosslessWebp) {
          const cacheSig = crypto
            .createHash('sha1')
            .update(`${relCheck}|${stat.size}|${Math.floor(stat.mtimeMs)}|${clampedW}|${wantLosslessWebp ? 'vp8l' : 'q84'}`)
            .digest('hex')
            .slice(0, 20);
          const subDir = wantLosslessWebp ? 'vp8l' : 'thumbs';
          const cacheFile = path.join(absSeries, '.anvil_cache', subDir, `${cacheSig}.webp`);
          const etag = `W/"img-${cacheSig}"`;
          if (req.headers['if-none-match'] === etag) {
            res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=31536000, immutable' });
            res.end();
            return;
          }
          try {
            let cStat = await fs.stat(cacheFile).catch(() => null);
            if (!cStat) {
              let inflight = inFlightImgOps.get(cacheFile);
              if (!inflight) {
                const pyArgs = wantLosslessWebp
                  ? ['thumb-webp', '--src', target, '--dst', cacheFile, '--lossless']
                  : ['thumb-webp', '--src', target, '--dst', cacheFile, '--max-w', String(clampedW), '--quality', '84'];
                inflight = runPythonOp(pyArgs).finally(() => inFlightImgOps.delete(cacheFile));
                inFlightImgOps.set(cacheFile, inflight);
              }
              await inflight;
              cStat = await fs.stat(cacheFile);
            }
            res.writeHead(200, {
              'Content-Type': 'image/webp',
              'Content-Length': cStat.size,
              'Cache-Control': 'public, max-age=31536000, immutable',
              ETag: etag,
              'X-Comix-Image-Mode': wantLosslessWebp ? 'vp8l-lossless' : `webp-w${clampedW}`,
            });
            const stream = createReadStream(cacheFile);
            stream.on('error', () => {
              if (!res.headersSent) res.writeHead(500);
              res.end();
            });
            stream.pipe(res);
            return;
          } catch {
            // Fall through safely to original file if transcode fails
          }
        }

        const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
        const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'public, max-age=3600' });
          res.end();
          return;
        }
        const directHeaders = {
          'Content-Type': contentType,
          'Content-Length': stat.size,
          'Cache-Control': 'public, max-age=3600',
          ETag: etag,
        };
        if (ext === '.webp') {
          directHeaders['X-Comix-Image-Mode'] = 'webp-native';
        }
        res.writeHead(200, directHeaders);
        const stream = createReadStream(target);
        stream.on('error', () => {
          if (!res.headersSent) res.writeHead(500);
          res.end();
        });
        stream.pipe(res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      const status = err?.statusCode || 500;
      sendJson(res, status, {
        ok: false,
        error: String(err?.message || err),
        code: err?.code || undefined,
        job: err?.job || undefined,
        active_job: err?.activeJob || undefined,
      });
    }
  };

  handler.close = () => {
    libMgr.closeAll();
    adminStore.close();
    closePythonWorkers();
  };

  return handler;
}
