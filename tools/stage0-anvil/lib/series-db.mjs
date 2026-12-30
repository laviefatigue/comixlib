/**
 * series-db.mjs
 *
 * SQLite WAL state & append-only event store for a ComixLibrary series folder.
 * Uses Node 22 built-in `node:sqlite` (zero npm dependencies).
 *
 * Database file: <seriesDir>/comix_events.db
 * Immutable source guarantee: NEVER modifies 00_source_as_is/ or 01_derived_hards/.
 * Every transform writes atomically to 01_work_slices/, 01_work_pages/, or 02_clean_plates/
 * and records a real state row + event row in SQLite.
 */

import { DatabaseSync } from 'node:sqlite';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ensureDesignDocSchema,
  registerPixelBlob,
  addDesignLayer,
  listDesignLayers,
  listDesignLayerCountsByDoc,
  updateDesignLayer,
  deleteDesignLayer,
  buildInteractiveCompositeSvg,
} from './webp-design-doc.mjs';

export {
  ensureDesignDocSchema,
  registerPixelBlob,
  addDesignLayer,
  listDesignLayers,
  listDesignLayerCountsByDoc,
  updateDesignLayer,
  deleteDesignLayer,
  buildInteractiveCompositeSvg,
};

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SLICE_OPS_PY = path.join(THIS_DIR, 'slice_ops.py');

export function openSeriesDb(seriesDir) {
  const absSeries = path.resolve(seriesDir);
  const dbPath = path.join(absSeries, 'comix_events.db');
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA temp_store = MEMORY;');
  db.exec('PRAGMA mmap_size = 268435456;');
  db.exec('PRAGMA cache_size = -65536;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS series_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chapter_verification (
      chapter                TEXT PRIMARY KEY,
      completeness_status    TEXT NOT NULL,
      issues_json            TEXT NOT NULL DEFAULT '[]',
      source_page_count      INTEGER NOT NULL DEFAULT 0,
      source_total_height_px INTEGER NOT NULL DEFAULT 0,
      source_avg_width_px    REAL NOT NULL DEFAULT 0,
      slice_count            INTEGER NOT NULL DEFAULT 0,
      slice_total_height_px  INTEGER NOT NULL DEFAULT 0,
      slice_avg_width_px     REAL NOT NULL DEFAULT 0,
      height_coverage_ratio  REAL NOT NULL DEFAULT 0,
      area_coverage_ratio    REAL NOT NULL DEFAULT 0,
      sliver_count           INTEGER NOT NULL DEFAULT 0,
      slivers_json           TEXT NOT NULL DEFAULT '[]',
      tall_strip_count       INTEGER NOT NULL DEFAULT 0,
      watermark_count        INTEGER NOT NULL DEFAULT 0,
      verified_at            TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS item_state (
      item_key          TEXT PRIMARY KEY,
      kind              TEXT NOT NULL,
      chapter           TEXT NOT NULL,
      item_id           TEXT NOT NULL,
      rotation_deg      INTEGER NOT NULL DEFAULT 0,
      is_non_story      INTEGER NOT NULL DEFAULT 0,
      wm_scrubbed       INTEGER NOT NULL DEFAULT 0,
      merged_into       TEXT,
      merged_from_json  TEXT NOT NULL DEFAULT '[]',
      split_y           INTEGER,
      split_into_json   TEXT NOT NULL DEFAULT '[]',
      work_rel          TEXT,
      work_width        INTEGER,
      work_height       INTEGER,
      work_sha256       TEXT,
      clean_rel         TEXT,
      clean_sha256      TEXT,
      text_removed_rel  TEXT,
      scene_cleaned_rel TEXT,
      tags_json         TEXT NOT NULL DEFAULT '[]',
      entities_json     TEXT NOT NULL DEFAULT '[]',
      state_label       TEXT NOT NULL DEFAULT '',
      note              TEXT NOT NULL DEFAULT '',
      updated_at        TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS derived_children (
      child_key   TEXT PRIMARY KEY,
      parent_key  TEXT NOT NULL,
      kind        TEXT NOT NULL,
      chapter     TEXT NOT NULL,
      child_id    TEXT NOT NULL,
      part_index  INTEGER NOT NULL,
      rel_path    TEXT NOT NULL,
      width_px    INTEGER NOT NULL,
      height_px   INTEGER NOT NULL,
      sha256      TEXT NOT NULL,
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      ts           TEXT NOT NULL,
      chapter      TEXT,
      item_key     TEXT,
      event_type   TEXT NOT NULL,
      actor        TEXT NOT NULL DEFAULT 'system',
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_events_ts ON events(id DESC);
    CREATE INDEX IF NOT EXISTS idx_events_ch ON events(chapter, id DESC);
    CREATE INDEX IF NOT EXISTS idx_item_chapter ON item_state(chapter, kind);
    CREATE INDEX IF NOT EXISTS idx_children_parent ON derived_children(parent_key, part_index);
  `);

  // Idempotent column migrations for Wave 1 Order Gate & Custom Order
  const cvCols = new Set(db.prepare('PRAGMA table_info(chapter_verification)').all().map((c) => c.name));
  if (!cvCols.has('order_status')) {
    db.exec("ALTER TABLE chapter_verification ADD COLUMN order_status TEXT NOT NULL DEFAULT 'UNCHECKED';");
  }
  if (!cvCols.has('seam_anomalies_json')) {
    db.exec("ALTER TABLE chapter_verification ADD COLUMN seam_anomalies_json TEXT NOT NULL DEFAULT '[]';");
  }
  if (!cvCols.has('order_verified_at')) {
    db.exec('ALTER TABLE chapter_verification ADD COLUMN order_verified_at TEXT;');
  }
  if (!cvCols.has('order_report_json')) {
    db.exec("ALTER TABLE chapter_verification ADD COLUMN order_report_json TEXT NOT NULL DEFAULT '{}';");
  }

  const isCols = new Set(db.prepare('PRAGMA table_info(item_state)').all().map((c) => c.name));
  if (!isCols.has('custom_order')) {
    db.exec('ALTER TABLE item_state ADD COLUMN custom_order INTEGER;');
  }

  // Idempotent column migrations for Bridge-Aware Multi-Split derived_children
  const dcCols = new Set(db.prepare('PRAGMA table_info(derived_children)').all().map((c) => c.name));
  if (!dcCols.has('y_start')) {
    db.exec('ALTER TABLE derived_children ADD COLUMN y_start INTEGER;');
  }
  if (!dcCols.has('y_end')) {
    db.exec('ALTER TABLE derived_children ADD COLUMN y_end INTEGER;');
  }
  if (!dcCols.has('child_role')) {
    db.exec("ALTER TABLE derived_children ADD COLUMN child_role TEXT NOT NULL DEFAULT 'art';");
  }
  if (!dcCols.has('bridge_type')) {
    db.exec('ALTER TABLE derived_children ADD COLUMN bridge_type TEXT;');
  }
  if (!dcCols.has('bridge_note')) {
    db.exec("ALTER TABLE derived_children ADD COLUMN bridge_note TEXT NOT NULL DEFAULT '';");
  }

  // Actionable Cleanup Marks + Mechanical Event-Driven Per-Panel 6-Stage Checklist
  db.exec(`
    CREATE TABLE IF NOT EXISTS panel_cleanup_marks (
      item_key    TEXT NOT NULL,
      mark        TEXT NOT NULL,
      note        TEXT NOT NULL DEFAULT '',
      actor       TEXT NOT NULL DEFAULT 'ui',
      created_at  TEXT NOT NULL,
      PRIMARY KEY (item_key, mark)
    );

    CREATE TABLE IF NOT EXISTS panel_pipeline_state (
      panel_key      TEXT PRIMARY KEY,
      chapter        TEXT NOT NULL,
      image_sha256   TEXT NOT NULL DEFAULT '',
      s1_geometry    TEXT NOT NULL DEFAULT 'PENDING',
      s2_surface     TEXT NOT NULL DEFAULT 'PENDING',
      s3_ocr         TEXT NOT NULL DEFAULT 'PENDING',
      s4_scene       TEXT NOT NULL DEFAULT 'PENDING',
      s5_graph       TEXT NOT NULL DEFAULT 'PENDING',
      s6_wiki        TEXT NOT NULL DEFAULT 'PENDING',
      s1_note        TEXT NOT NULL DEFAULT '',
      s2_note        TEXT NOT NULL DEFAULT '',
      s3_note        TEXT NOT NULL DEFAULT '',
      s4_note        TEXT NOT NULL DEFAULT '',
      s5_note        TEXT NOT NULL DEFAULT '',
      updated_at     TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS panel_tags (
      item_key    TEXT NOT NULL,
      tag         TEXT NOT NULL,
      enabled     INTEGER NOT NULL DEFAULT 1,
      source      TEXT NOT NULL DEFAULT 'ui',
      updated_at  TEXT NOT NULL,
      PRIMARY KEY (item_key, tag)
    );

    CREATE TABLE IF NOT EXISTS entity_ref_parts (
      entity_id     TEXT NOT NULL,
      panel_key     TEXT NOT NULL,
      parts_json    TEXT NOT NULL DEFAULT '[]',
      view_angle    TEXT NOT NULL DEFAULT '',
      wardrobe_note TEXT NOT NULL DEFAULT '',
      pose_note     TEXT NOT NULL DEFAULT '',
      pinned        INTEGER NOT NULL DEFAULT 0,
      actor         TEXT NOT NULL DEFAULT 'ui',
      updated_at    TEXT NOT NULL,
      PRIMARY KEY (entity_id, panel_key)
    );

    CREATE INDEX IF NOT EXISTS idx_cleanup_marks_mark ON panel_cleanup_marks(mark);
    CREATE INDEX IF NOT EXISTS idx_pipeline_chapter ON panel_pipeline_state(chapter);
    CREATE INDEX IF NOT EXISTS idx_panel_tags_tag ON panel_tags(tag);
    CREATE INDEX IF NOT EXISTS idx_panel_tags_tag_key ON panel_tags(tag, item_key);
    CREATE INDEX IF NOT EXISTS idx_entity_ref_parts_ent ON entity_ref_parts(entity_id);
    CREATE INDEX IF NOT EXISTS idx_events_ch_key_id ON events(chapter, item_key, id DESC);
    CREATE INDEX IF NOT EXISTS idx_item_state_ch_kind ON item_state(chapter, kind);
  `);

  ensureDesignDocSchema(db);

  // SQLite FTS5 full-text search index for sub-millisecond panel/dialogue/scene search
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS panel_fts USING fts5(
        panel_key UNINDEXED,
        chapter,
        panel_id,
        dialogue,
        scene_text,
        entities,
        objects,
        tags,
        tokenize = 'porter unicode61'
      );
      CREATE INDEX IF NOT EXISTS idx_design_layers_doc_vis_z ON design_layers(doc_key, visible, z_index);
    `);
  } catch {
    // Graceful fallback if an exotic SQLite build omits FTS5
  }

  return { db, dbPath, absSeries };
}

export function appendEvent(db, { chapter = null, itemKey = null, eventType, actor = 'system', payload = {} }) {
  const ts = new Date().toISOString();
  const stmt = db.prepare(
    'INSERT INTO events (ts, chapter, item_key, event_type, actor, payload_json) VALUES (?, ?, ?, ?, ?, ?)'
  );
  const res = stmt.run(ts, chapter, itemKey, eventType, actor, JSON.stringify(payload));
  return { id: Number(res.lastInsertRowid), ts, chapter, item_key: itemKey, event_type: eventType, actor, payload };
}

export function listEvents(db, { chapter = null, limit = 50 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 50));
  const rows = chapter
    ? db.prepare('SELECT * FROM events WHERE chapter = ? ORDER BY id DESC LIMIT ?').all(chapter, safeLimit)
    : db.prepare('SELECT * FROM events ORDER BY id DESC LIMIT ?').all(safeLimit);
  return rows.map((r) => ({
    id: r.id,
    ts: r.ts,
    chapter: r.chapter,
    item_key: r.item_key,
    event_type: r.event_type,
    actor: r.actor,
    payload: safeJsonParse(r.payload_json, {}),
  }));
}

export function getMeta(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM series_meta WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setMeta(db, key, value) {
  db.prepare(
    'INSERT INTO series_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value ?? ''));
}

function safeJsonParse(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export function getChapterVerifications(db) {
  const rows = db.prepare('SELECT * FROM chapter_verification').all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.chapter, {
      chapter: r.chapter,
      completeness_status: r.completeness_status,
      issues: safeJsonParse(r.issues_json, []),
      source_page_count: r.source_page_count,
      source_total_height_px: r.source_total_height_px,
      source_avg_width_px: r.source_avg_width_px,
      slice_count: r.slice_count,
      slice_total_height_px: r.slice_total_height_px,
      slice_avg_width_px: r.slice_avg_width_px,
      height_coverage_ratio: r.height_coverage_ratio,
      area_coverage_ratio: r.area_coverage_ratio,
      sliver_count: r.sliver_count,
      slivers: safeJsonParse(r.slivers_json, []),
      tall_strip_count: r.tall_strip_count,
      watermark_count: r.watermark_count,
      verified_at: r.verified_at,
      order_status: r.order_status || 'UNCHECKED',
      seam_anomalies: safeJsonParse(r.seam_anomalies_json, []),
      order_verified_at: r.order_verified_at || null,
      order_report: safeJsonParse(r.order_report_json, {}),
    });
  }
  return map;
}

export function getAllItemStates(db) {
  const rows = db.prepare('SELECT * FROM item_state').all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.item_key, hydrateItemStateRow(r));
  }
  return map;
}

export function getItemState(db, itemKey) {
  const row = db.prepare('SELECT * FROM item_state WHERE item_key = ?').get(itemKey);
  return row ? hydrateItemStateRow(row) : null;
}

function hydrateItemStateRow(r) {
  return {
    item_key: r.item_key,
    kind: r.kind,
    chapter: r.chapter,
    item_id: r.item_id,
    rotation_deg: Number(r.rotation_deg || 0),
    is_non_story: Boolean(r.is_non_story),
    wm_scrubbed: Boolean(r.wm_scrubbed),
    merged_into: r.merged_into || null,
    merged_from: safeJsonParse(r.merged_from_json, []),
    split_y: r.split_y != null ? Number(r.split_y) : null,
    split_into: safeJsonParse(r.split_into_json, []),
    work_rel: r.work_rel || null,
    work_width: r.work_width != null ? Number(r.work_width) : null,
    work_height: r.work_height != null ? Number(r.work_height) : null,
    work_sha256: r.work_sha256 || null,
    clean_rel: r.clean_rel || null,
    clean_sha256: r.clean_sha256 || null,
    text_removed_rel: r.text_removed_rel || null,
    scene_cleaned_rel: r.scene_cleaned_rel || null,
    tags: safeJsonParse(r.tags_json, []),
    entities: safeJsonParse(r.entities_json, []),
    state_label: r.state_label || '',
    note: r.note || '',
    custom_order: r.custom_order != null ? Number(r.custom_order) : null,
    updated_at: r.updated_at,
  };
}

export function getDerivedChildrenByParent(db) {
  const rows = db.prepare('SELECT * FROM derived_children ORDER BY parent_key, part_index').all();
  const map = new Map();
  for (const r of rows) {
    const list = map.get(r.parent_key) || [];
    list.push({
      child_key: r.child_key,
      parent_key: r.parent_key,
      kind: r.kind,
      chapter: r.chapter,
      child_id: r.child_id,
      part_index: r.part_index,
      rel_path: r.rel_path,
      width_px: r.width_px,
      height_px: r.height_px,
      sha256: r.sha256,
      created_at: r.created_at,
    });
    map.set(r.parent_key, list);
  }
  return map;
}

export function upsertItemState(db, itemMeta, patch) {
  const existing = getItemState(db, itemMeta.key);
  const now = new Date().toISOString();
  const merged = {
    item_key: itemMeta.key,
    kind: existing?.kind || itemMeta.kind || 'panel',
    chapter: existing?.chapter || itemMeta.chapter,
    item_id: existing?.item_id || itemMeta.id,
    rotation_deg: patch.rotation_deg !== undefined ? patch.rotation_deg : (existing?.rotation_deg ?? 0),
    is_non_story: patch.is_non_story !== undefined ? (patch.is_non_story ? 1 : 0) : (existing?.is_non_story ? 1 : 0),
    wm_scrubbed: patch.wm_scrubbed !== undefined ? (patch.wm_scrubbed ? 1 : 0) : (existing?.wm_scrubbed ? 1 : 0),
    merged_into: patch.merged_into !== undefined ? patch.merged_into : (existing?.merged_into ?? null),
    merged_from: patch.merged_from !== undefined ? patch.merged_from : (existing?.merged_from ?? []),
    split_y: patch.split_y !== undefined ? patch.split_y : (existing?.split_y ?? null),
    split_into: patch.split_into !== undefined ? patch.split_into : (existing?.split_into ?? []),
    work_rel: patch.work_rel !== undefined ? patch.work_rel : (existing?.work_rel ?? null),
    work_width: patch.work_width !== undefined ? patch.work_width : (existing?.work_width ?? null),
    work_height: patch.work_height !== undefined ? patch.work_height : (existing?.work_height ?? null),
    work_sha256: patch.work_sha256 !== undefined ? patch.work_sha256 : (existing?.work_sha256 ?? null),
    clean_rel: patch.clean_rel !== undefined ? patch.clean_rel : (existing?.clean_rel ?? null),
    clean_sha256: patch.clean_sha256 !== undefined ? patch.clean_sha256 : (existing?.clean_sha256 ?? null),
    text_removed_rel: patch.text_removed_rel !== undefined ? patch.text_removed_rel : (existing?.text_removed_rel ?? null),
    scene_cleaned_rel: patch.scene_cleaned_rel !== undefined ? patch.scene_cleaned_rel : (existing?.scene_cleaned_rel ?? null),
    tags: patch.tags !== undefined ? patch.tags : (existing?.tags ?? []),
    entities: patch.entities !== undefined ? patch.entities : (existing?.entities ?? []),
    state_label: patch.state_label !== undefined ? patch.state_label : (existing?.state_label ?? ''),
    note: patch.note !== undefined ? patch.note : (existing?.note ?? ''),
    custom_order: patch.custom_order !== undefined ? patch.custom_order : (existing?.custom_order ?? null),
    updated_at: now,
  };

  db.prepare(`
    INSERT INTO item_state (
      item_key, kind, chapter, item_id, rotation_deg, is_non_story, wm_scrubbed,
      merged_into, merged_from_json, split_y, split_into_json,
      work_rel, work_width, work_height, work_sha256,
      clean_rel, clean_sha256, text_removed_rel, scene_cleaned_rel,
      tags_json, entities_json, state_label, note, custom_order, updated_at
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?
    )
    ON CONFLICT(item_key) DO UPDATE SET
      rotation_deg = excluded.rotation_deg,
      is_non_story = excluded.is_non_story,
      wm_scrubbed = excluded.wm_scrubbed,
      merged_into = excluded.merged_into,
      merged_from_json = excluded.merged_from_json,
      split_y = excluded.split_y,
      split_into_json = excluded.split_into_json,
      work_rel = excluded.work_rel,
      work_width = excluded.work_width,
      work_height = excluded.work_height,
      work_sha256 = excluded.work_sha256,
      clean_rel = excluded.clean_rel,
      clean_sha256 = excluded.clean_sha256,
      text_removed_rel = excluded.text_removed_rel,
      scene_cleaned_rel = excluded.scene_cleaned_rel,
      tags_json = excluded.tags_json,
      entities_json = excluded.entities_json,
      state_label = excluded.state_label,
      note = excluded.note,
      custom_order = excluded.custom_order,
      updated_at = excluded.updated_at
  `).run(
    merged.item_key, merged.kind, merged.chapter, merged.item_id,
    merged.rotation_deg, merged.is_non_story, merged.wm_scrubbed,
    merged.merged_into, JSON.stringify(merged.merged_from),
    merged.split_y, JSON.stringify(merged.split_into),
    merged.work_rel, merged.work_width, merged.work_height, merged.work_sha256,
    merged.clean_rel, merged.clean_sha256, merged.text_removed_rel, merged.scene_cleaned_rel,
    JSON.stringify(merged.tags), JSON.stringify(merged.entities),
    merged.state_label, merged.note, merged.custom_order, merged.updated_at
  );

  return getItemState(db, itemMeta.key);
}

// ── Persistent Multi-Worker Python Image Daemon Pool ────────────────────────
// Keeps PIL, NumPy, SciPy, and C libwebp warm in memory across all image ops
// (15-30x faster than cold-spawning python.exe on every call).
const PY_POOL_SIZE = 2;
const pyWorkers = [];
let pyReqSeq = 0;

class PersistentPyWorker {
  constructor(slot) {
    this.slot = slot;
    this.proc = null;
    this.readyPromise = null;
    this.buf = '';
    this.pending = new Map();
    this.inFlight = 0;
    this.closed = false;
    this.idleTimer = null;
  }

  _setRef(active) {
    if (!this.proc) return;
    const fn = active ? 'ref' : 'unref';
    try { this.proc[fn]?.(); } catch {}
    try { this.proc.stdin?.[fn]?.(); } catch {}
    try { this.proc.stdout?.[fn]?.(); } catch {}
    try { this.proc.stderr?.[fn]?.(); } catch {}
  }

  _scheduleIdleReap() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.pending.size === 0) {
      this._setRef(false);
      this.idleTimer = setTimeout(() => {
        if (this.pending.size === 0) this.close();
      }, 25000);
      if (typeof this.idleTimer.unref === 'function') this.idleTimer.unref();
    }
  }

  ensureStarted() {
    if (this.proc && !this.proc.killed && this.readyPromise) return this.readyPromise;
    this.closed = false;
    this.buf = '';
    const child = spawn('python', ['-u', SLICE_OPS_PY, '--daemon'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;
    this._setRef(true);

    let resolveReady, rejectReady;
    this.readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    let readySettled = false;

    const failAll = (err) => {
      if (!readySettled) {
        readySettled = true;
        rejectReady(err);
      }
      for (const [, p] of this.pending.entries()) {
        p.reject(err);
      }
      this.pending.clear();
      this.inFlight = 0;
      if (this.proc === child) {
        this.proc = null;
        this.readyPromise = null;
      }
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buf += chunk;
      let nl;
      while ((nl = this.buf.indexOf('\n')) !== -1) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.ready && !readySettled) {
          readySettled = true;
          resolveReady(true);
          continue;
        }
        const entry = this.pending.get(msg.id);
        if (entry) {
          this.pending.delete(msg.id);
          this.inFlight = Math.max(0, this.inFlight - 1);
          this._scheduleIdleReap();
          if (msg.ok) entry.resolve(msg.result);
          else entry.reject(new Error(msg.error || 'Python worker op failed'));
        }
      }
    });

    child.on('error', (err) => failAll(err));
    child.on('exit', (code, sig) => {
      if (!this.closed) {
        failAll(new Error(`Python worker exited (code=${code}, sig=${sig})`));
      }
    });

    return this.readyPromise;
  }

  async call(argv, timeoutMs = 120000) {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    await this.ensureStarted();
    this._setRef(true);
    const id = ++pyReqSeq;
    this.inFlight++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this.inFlight = Math.max(0, this.inFlight - 1);
          reject(new Error(`Python worker op timed out after ${timeoutMs}ms: ${argv[0]}`));
        }
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.proc.stdin.write(JSON.stringify({ id, argv }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        this.inFlight = Math.max(0, this.inFlight - 1);
        reject(err);
      }
    });
  }

  close() {
    this.closed = true;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    if (this.proc && !this.proc.killed) {
      try { this.proc.stdin.end(); } catch {}
      try { this.proc.kill(); } catch {}
    }
    this.proc = null;
    this.readyPromise = null;
  }
}

function pickPyWorker() {
  if (pyWorkers.length < PY_POOL_SIZE) {
    const idle = pyWorkers.find((w) => w.inFlight === 0);
    if (idle) return idle;
    const w = new PersistentPyWorker(pyWorkers.length);
    pyWorkers.push(w);
    return w;
  }
  let best = pyWorkers[0];
  for (let i = 1; i < pyWorkers.length; i++) {
    if (pyWorkers[i].inFlight < best.inFlight) best = pyWorkers[i];
  }
  return best;
}

export function closePythonWorkers() {
  while (pyWorkers.length) {
    const w = pyWorkers.pop();
    w.close();
  }
}

process.on('exit', () => closePythonWorkers());

export async function runPythonOp(args) {
  try {
    const worker = pickPyWorker();
    return await worker.call(args);
  } catch (workerErr) {
    // Clean fallback to one-shot spawn if daemon pipe fails
    const { stdout } = await execFileAsync('python', [SLICE_OPS_PY, ...args], {
      maxBuffer: 16 * 1024 * 1024,
    });
    return JSON.parse(stdout.trim());
  }
}

// ── SQLite FTS5 Instant Panel Search ────────────────────────────────────────
export function syncPanelFts(db, items = []) {
  if (!Array.isArray(items) || !items.length) return 0;
  try {
    // Check if FTS already matches current revision count/signature
    const rev = getDbRevision(db);
    const sig = `${rev}:${items.length}`;
    const prevSig = getMeta(db, 'panel_fts_sig', '');
    if (prevSig === sig) return items.length;

    const delStmt = db.prepare('DELETE FROM panel_fts');
    const insStmt = db.prepare(`
      INSERT INTO panel_fts (panel_key, chapter, panel_id, dialogue, scene_text, entities, objects, tags)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec('BEGIN');
    try {
      delStmt.run();
      for (const it of items) {
        const dialogue = (it.spoken_lines || []).map((l) => `${l.speaker_name || ''} ${l.verbatim_text || ''}`).join(' ');
        const sc = it.scene || {};
        const sceneText = [sc.setting_name, sc.setting_desc, sc.objective_action, it.literal_action, it.note]
          .filter(Boolean)
          .join(' ');
        const ents = [
          ...(it.entities || []),
          ...((sc.people || []).map((p) => p.name || p.entity_id)),
        ].filter(Boolean).join(' ');
        const objs = ((sc.objects || []).map((o) => o.name || o.desc)).filter(Boolean).join(' ');
        const tags = [...(it.agnostic_tags || []), ...(it.tags || []), ...(it.cleanup_marks || [])].join(' ');
        insStmt.run(it.key, it.chapter || '', it.id || '', dialogue, sceneText, ents, objs, tags);
      }
      setMeta(db, 'panel_fts_sig', sig);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    return items.length;
  } catch {
    return 0;
  }
}

export function searchPanelsFts(db, rawQuery, limit = 60) {
  const q = String(rawQuery || '').trim();
  if (!q) return [];
  const safeLimit = Math.max(1, Math.min(200, Number(limit) || 60));
  // Build safe FTS5 prefix query from alphanumeric tokens
  const tokens = q
    .replace(/["'*^():-]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1);
  if (!tokens.length) return [];
  const ftsQuery = tokens.map((t) => `"${t.replace(/"/g, '')}"*`).join(' AND ');
  try {
    const rows = db.prepare(`
      SELECT panel_key, chapter, panel_id,
             snippet(panel_fts, 3, '<mark>', '</mark>', '…', 14) AS dialogue_snip,
             snippet(panel_fts, 4, '<mark>', '</mark>', '…', 14) AS scene_snip,
             bm25(panel_fts, 0.0, 2.0, 2.5, 4.0, 2.0, 3.5, 2.5, 1.5) AS rank
      FROM panel_fts
      WHERE panel_fts MATCH ?
      ORDER BY rank ASC
      LIMIT ?
    `).all(ftsQuery, safeLimit);
    return rows.map((r) => ({
      key: r.panel_key,
      chapter: r.chapter,
      id: r.panel_id,
      dialogue_snip: r.dialogue_snip || '',
      scene_snip: r.scene_snip || '',
      rank: Number(r.rank || 0),
    }));
  } catch {
    return [];
  }
}

export async function verifyChapterIntoDb(db, absSeries, chapter, actor = 'system') {
  const chDir = path.join(absSeries, chapter);
  const result = await runPythonOp(['verify-chapter', '--chapter-dir', chDir]);
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO chapter_verification (
      chapter, completeness_status, issues_json,
      source_page_count, source_total_height_px, source_avg_width_px,
      slice_count, slice_total_height_px, slice_avg_width_px,
      height_coverage_ratio, area_coverage_ratio,
      sliver_count, slivers_json, tall_strip_count, watermark_count, verified_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chapter) DO UPDATE SET
      completeness_status = excluded.completeness_status,
      issues_json = excluded.issues_json,
      source_page_count = excluded.source_page_count,
      source_total_height_px = excluded.source_total_height_px,
      source_avg_width_px = excluded.source_avg_width_px,
      slice_count = excluded.slice_count,
      slice_total_height_px = excluded.slice_total_height_px,
      slice_avg_width_px = excluded.slice_avg_width_px,
      height_coverage_ratio = excluded.height_coverage_ratio,
      area_coverage_ratio = excluded.area_coverage_ratio,
      sliver_count = excluded.sliver_count,
      slivers_json = excluded.slivers_json,
      tall_strip_count = excluded.tall_strip_count,
      watermark_count = excluded.watermark_count,
      verified_at = excluded.verified_at
  `).run(
    chapter,
    result.completeness_status,
    JSON.stringify(result.issues || []),
    result.source_page_count,
    result.source_total_height_px,
    result.source_avg_width_px,
    result.slice_count,
    result.slice_total_height_px,
    result.slice_avg_width_px,
    result.height_coverage_ratio,
    result.area_coverage_ratio,
    result.sliver_count,
    JSON.stringify(result.slivers || []),
    result.tall_strip_count,
    result.watermark_count,
    now
  );

  appendEvent(db, {
    chapter,
    eventType: 'chapter.verified',
    actor,
    payload: {
      completeness_status: result.completeness_status,
      source_page_count: result.source_page_count,
      slice_count: result.slice_count,
      height_coverage_ratio: result.height_coverage_ratio,
      sliver_count: result.sliver_count,
      watermark_count: result.watermark_count,
      issues: result.issues,
    },
  });

  return { ...result, verified_at: now };
}

export async function verifyOrderIntoDb(db, absSeries, chapter, actor = 'system') {
  const chDir = path.join(absSeries, chapter);
  const result = await runPythonOp(['verify-order', '--chapter-dir', chDir]);
  const now = new Date().toISOString();

  const existing = db.prepare('SELECT order_status, order_verified_at FROM chapter_verification WHERE chapter = ?').get(chapter);
  // Preserve ORDER_VERIFIED only if the freshly measured scan has zero blockers and zero seam anomalies
  let nextStatus = result.order_status;
  let verifiedAt = existing?.order_verified_at || null;
  if (existing?.order_status === 'ORDER_VERIFIED' && result.order_status === 'ORDER_READY') {
    nextStatus = 'ORDER_VERIFIED';
  } else if (result.order_status !== 'ORDER_READY') {
    verifiedAt = null;
  }

  db.prepare(`
    INSERT INTO chapter_verification (
      chapter, completeness_status, issues_json,
      source_page_count, slice_count, verified_at,
      order_status, seam_anomalies_json, order_verified_at, order_report_json
    ) VALUES (?, 'UNCHECKED', '[]', ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chapter) DO UPDATE SET
      order_status = excluded.order_status,
      seam_anomalies_json = excluded.seam_anomalies_json,
      order_verified_at = excluded.order_verified_at,
      order_report_json = excluded.order_report_json
  `).run(
    chapter,
    result.source_page_count || 0,
    result.ribbon_panel_count || 0,
    now,
    nextStatus,
    JSON.stringify(result.seam_anomalies || []),
    verifiedAt,
    JSON.stringify(result)
  );

  appendEvent(db, {
    chapter,
    eventType: 'order.verified',
    actor,
    payload: {
      order_status: nextStatus,
      source_page_count: result.source_page_count,
      ribbon_panel_count: result.ribbon_panel_count,
      art_seams_checked: result.art_seams_checked,
      hard_blockers: (result.hard_blockers || []).length,
      seam_anomalies: (result.seam_anomalies || []).length,
      warnings: result.warnings || [],
    },
  });

  return {
    ...result,
    order_status: nextStatus,
    order_verified_at: verifiedAt,
  };
}

export function lockChapterOrder(db, chapter, { force = false, actor = 'ui', note = '' } = {}) {
  const row = db.prepare('SELECT * FROM chapter_verification WHERE chapter = ?').get(chapter);
  if (!row) {
    throw Object.assign(
      new Error(`Chapter ${chapter} has not run verify-order yet; run verify-order before locking.`),
      { statusCode: 409 }
    );
  }
  const report = safeJsonParse(row.order_report_json, {});
  const blockers = Array.isArray(report.hard_blockers) ? report.hard_blockers : [];
  if (blockers.length > 0 && !force) {
    throw Object.assign(
      new Error(`Cannot lock ${chapter} as ORDER_VERIFIED: ${blockers.length} hard order blocker(s) (${blockers.map((b) => b.code).join(', ')})`),
      { statusCode: 409 }
    );
  }
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE chapter_verification
    SET order_status = 'ORDER_VERIFIED', order_verified_at = ?
    WHERE chapter = ?
  `).run(now, chapter);

  const ev = appendEvent(db, {
    chapter,
    eventType: 'order.locked',
    actor,
    payload: {
      forced: Boolean(force),
      hard_blockers: blockers.length,
      seam_anomalies: safeJsonParse(row.seam_anomalies_json, []).length,
      note: String(note || '').slice(0, 300),
    },
  });

  return {
    ok: true,
    chapter,
    order_status: 'ORDER_VERIFIED',
    order_verified_at: now,
    event: ev,
  };
}

export function unlockChapterOrder(db, chapter, { actor = 'ui', note = '' } = {}) {
  const row = db.prepare('SELECT * FROM chapter_verification WHERE chapter = ?').get(chapter);
  if (!row) {
    return { ok: true, chapter, order_status: 'UNCHECKED', already_unlocked: true };
  }
  db.prepare(`
    UPDATE chapter_verification
    SET order_status = 'ORDER_WARN', order_verified_at = NULL
    WHERE chapter = ?
  `).run(chapter);

  const ev = appendEvent(db, {
    chapter,
    eventType: 'order.unlocked',
    actor,
    payload: { previous_status: row.order_status, note: String(note || '').slice(0, 300) },
  });

  return {
    ok: true,
    chapter,
    order_status: 'ORDER_WARN',
    order_verified_at: null,
    event: ev,
  };
}

export function invalidateChapterOrder(db, chapter, reason = 'structural_edit', actor = 'system') {
  const row = db.prepare('SELECT order_status FROM chapter_verification WHERE chapter = ?').get(chapter);
  if (!row || row.order_status !== 'ORDER_VERIFIED') return false;
  db.prepare(`
    UPDATE chapter_verification
    SET order_status = 'ORDER_WARN', order_verified_at = NULL
    WHERE chapter = ?
  `).run(chapter);
  appendEvent(db, {
    chapter,
    eventType: 'order.invalidated',
    actor,
    payload: { reason },
  });
  return true;
}

export function assertOrderVerified(db, chapter, { force = false } = {}) {
  if (force) return true;
  const row = db.prepare('SELECT order_status FROM chapter_verification WHERE chapter = ?').get(chapter);
  const status = row?.order_status || 'UNCHECKED';
  if (status !== 'ORDER_VERIFIED') {
    throw Object.assign(
      new Error(`Chapter ${chapter} is ${status} (must be ORDER_VERIFIED before batch actions; run verify-order --lock or confirm in Story Lineup).`),
      { statusCode: 409, code: 'ORDER_NOT_VERIFIED' }
    );
  }
  return true;
}

export function applyReorder(db, chapter, orderedKeys, actor = 'ui') {
  if (!Array.isArray(orderedKeys) || orderedKeys.length === 0) {
    throw new Error('orderedKeys must be a non-empty array');
  }
  db.exec('BEGIN');
  try {
    for (let i = 0; i < orderedKeys.length; i++) {
      const key = String(orderedKeys[i]);
      const parts = key.split(':');
      const kind = parts[0] || 'ribbon';
      const ch = parts[1] || chapter;
      const id = parts.slice(2).join(':') || key;
      if (ch !== chapter) continue;
      upsertItemState(db, { key, kind, chapter: ch, id }, { custom_order: i + 1 });
    }
    invalidateChapterOrder(db, chapter, 'panel.reordered', actor);
    const ev = appendEvent(db, {
      chapter,
      eventType: 'slice.reordered',
      actor,
      payload: { count: orderedKeys.length },
    });
    db.exec('COMMIT');
    return { ok: true, chapter, count: orderedKeys.length, event: ev };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export async function clearAutoSkippedWatermarks(db, absSeries, actor = 'system') {
  const rows = db.prepare('SELECT * FROM item_state').all();
  const cleared = [];
  const now = new Date().toISOString();

  db.exec('BEGIN');
  try {
    for (const r of rows) {
      const note = String(r.note || '').trim();
      const tags = safeJsonParse(r.tags_json, []);
      if (/^auto-skipped watermark\/banner$/i.test(note) && tags.includes('skip')) {
        const nextTags = tags.filter((t) => t !== 'skip');
        db.prepare('UPDATE item_state SET tags_json = ?, note = ?, updated_at = ? WHERE item_key = ?')
          .run(JSON.stringify(nextTags), '', now, r.item_key);
        cleared.push(r.item_key);
      }
    }
    if (cleared.length > 0) {
      appendEvent(db, {
        eventType: 'wm.auto_skip_cleared',
        actor,
        payload: { cleared_count: cleared.length, sample: cleared.slice(0, 10) },
      });
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Also scrub matching legacy auto-skip entries from story_lineup.json if present
  const lineupPath = path.join(absSeries, 'story_lineup.json');
  try {
    const raw = JSON.parse(await fs.readFile(lineupPath, 'utf8'));
    if (raw && raw.items && typeof raw.items === 'object') {
      let changed = false;
      for (const [k, v] of Object.entries(raw.items)) {
        if (v && /^auto-skipped watermark\/banner$/i.test(String(v.note || '').trim())) {
          const nextTags = (v.tags || []).filter((t) => t !== 'skip');
          if (nextTags.length === 0 && !(v.entities || []).length && !v.state_label) {
            delete raw.items[k];
          } else {
            v.tags = nextTags;
            delete v.note;
          }
          changed = true;
        }
      }
      if (changed) {
        raw.updated_at = now;
        const tmp = `${lineupPath}.tmp.${process.pid}.${Date.now()}`;
        await fs.writeFile(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
        await fs.rename(tmp, lineupPath);
      }
    }
  } catch {
    // story_lineup.json absent or unreadable; SQLite is already canonical
  }

  return { ok: true, cleared_count: cleared.length, cleared_keys: cleared };
}

function safeFileId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function workSubdirForKind(kind) {
  return kind === 'page' ? '01_work_pages' : '01_work_slices';
}

/**
 * Rotate a panel, split-child, or raw page non-destructively (0|90|180|270 CW).
 * Source image is read from wm-scrubbed plate if scrubbed, or merged base if merged,
 * otherwise the immutable original.
 */
export async function applyRotate(db, absSeries, item, targetDeg, actor = 'ui') {
  const deg = ((Number(targetDeg) % 360) + 360) % 360;
  if (![0, 90, 180, 270].includes(deg)) {
    throw new Error(`Invalid rotation_deg: ${targetDeg}`);
  }

  const existing = getItemState(db, item.key);
  // Base source before rotation: prefer clean WM-scrubbed plate if present, else merged base if present, else immutable original
  let baseRel = item.orig_image_rel;
  if (existing?.wm_scrubbed && existing?.clean_rel) {
    baseRel = existing.clean_rel;
  } else if (existing?.merged_from?.length) {
    for (const ext of ['.webp', '.png']) {
      const mergedBase = `${item.chapter}/${workSubdirForKind(item.kind)}/${safeFileId(item.id)}__merged_base${ext}`;
      const exists = await fs.access(path.join(absSeries, mergedBase)).then(() => true).catch(() => false);
      if (exists) {
        baseRel = mergedBase;
        break;
      }
    }
  }

  const srcAbs = path.join(absSeries, baseRel);
  const workDirRel = `${item.chapter}/${workSubdirForKind(item.kind)}`;
  const dstRel = `${workDirRel}/${safeFileId(item.id)}__work.webp`;
  const dstAbs = path.join(absSeries, dstRel);

  const op = await runPythonOp(['rotate', '--src', srcAbs, '--dst', dstAbs, '--deg', String(deg)]);
  await registerPixelBlob(db, absSeries, dstRel, { sourceKind: 'work_rotate' }).catch(() => {});

  const effectiveWorkRel = deg === 0 ? (baseRel !== item.orig_image_rel ? baseRel : null) : dstRel;
  const st = upsertItemState(db, item, {
    rotation_deg: deg,
    work_rel: effectiveWorkRel,
    work_width: op.width_px,
    work_height: op.height_px,
    work_sha256: op.sha256,
  });

  db.prepare("DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = 'needs_rotate'").run(item.key);
  invalidateDownstreamStages(db, item.key, item.chapter, 4, `Rotated to ${deg}deg`, actor);

  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: 'slice.rotated',
    actor,
    payload: {
      rotation_deg: deg,
      work_rel: effectiveWorkRel,
      width_px: op.width_px,
      height_px: op.height_px,
      sha256: op.sha256,
    },
  });

  return { state: st, event: ev };
}

/**
 * Split a panel or page horizontally at pixel y into two derived working slices.
 * Immutable original is untouched; parent is marked split_into=[a,b] and reversible via reset.
 */
export async function applySplit(db, absSeries, item, splitY, actor = 'ui') {
  const y = Math.round(Number(splitY));
  if (!Number.isFinite(y) || y <= 16) {
    throw new Error(`Invalid split y coordinate: ${splitY}`);
  }

  const existing = getItemState(db, item.key);
  const srcRel = existing?.work_rel || existing?.clean_rel || item.orig_image_rel;
  const srcAbs = path.join(absSeries, srcRel);

  const workDirRel = `${item.chapter}/${workSubdirForKind(item.kind)}`;
  const idA = `${item.id}_a`;
  const idB = `${item.id}_b`;
  const keyA = `${item.kind}:${item.chapter}:${idA}`;
  const keyB = `${item.kind}:${item.chapter}:${idB}`;
  const relA = `${workDirRel}/${safeFileId(idA)}.webp`;
  const relB = `${workDirRel}/${safeFileId(idB)}.webp`;

  const op = await runPythonOp([
    'split',
    '--src', srcAbs,
    '--y', String(y),
    '--dst-a', path.join(absSeries, relA),
    '--dst-b', path.join(absSeries, relB),
  ]);
  await Promise.all([
    registerPixelBlob(db, absSeries, relA, { sourceKind: 'work_split' }).catch(() => {}),
    registerPixelBlob(db, absSeries, relB, { sourceKind: 'work_split' }).catch(() => {}),
  ]);

  const now = new Date().toISOString();
  const totalH = (op.part_a.height_px || 0) + (op.part_b.height_px || 0);
  db.prepare('DELETE FROM derived_children WHERE parent_key = ?').run(item.key);
  const ins = db.prepare(`
    INSERT INTO derived_children (
      child_key, parent_key, kind, chapter, child_id, part_index,
      rel_path, width_px, height_px, sha256,
      y_start, y_end, child_role, bridge_type, bridge_note, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'art', NULL, '', ?)
  `);
  ins.run(keyA, item.key, item.kind, item.chapter, idA, 0, relA, op.part_a.width_px, op.part_a.height_px, op.part_a.sha256, 0, y, now);
  ins.run(keyB, item.key, item.kind, item.chapter, idB, 1, relB, op.part_b.width_px, op.part_b.height_px, op.part_b.sha256, y, totalH || (y + op.part_b.height_px), now);

  const parts = [
    { key: keyA, child_id: idA, part_index: 0, rel_path: relA, width_px: op.part_a.width_px, height_px: op.part_a.height_px, sha256: op.part_a.sha256, y_start: 0, y_end: y, child_role: 'art' },
    { key: keyB, child_id: idB, part_index: 1, rel_path: relB, width_px: op.part_b.width_px, height_px: op.part_b.height_px, sha256: op.part_b.sha256, y_start: y, y_end: totalH || (y + op.part_b.height_px), child_role: 'art' },
  ];

  // Clear parent needs_split mark & seed pipeline state rows for children
  db.prepare("DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = 'needs_split'").run(item.key);
  for (const p of parts) {
    upsertPanelStage(db, p.key, item.chapter, {
      image_sha256: p.sha256,
      s1_geometry: 'PASS',
      s2_surface: 'PASS',
      s3_ocr: 'PENDING',
      s4_scene: 'PENDING',
      s5_graph: 'PENDING',
      s6_wiki: 'PENDING',
      s1_note: `Manual split at y=${y}px from ${item.id}`,
    });
  }

  const st = upsertItemState(db, item, {
    split_y: y,
    split_into: [keyA, keyB],
  });
  invalidateChapterOrder(db, item.chapter, 'panel.split', actor);

  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: 'slice.split',
    actor,
    payload: {
      split_y: y,
      children: parts,
    },
  });
  recordCutManualOverride(db, item.key, item.chapter, {
    actualCutYs: [y],
    segmentCount: 2,
    actor,
  });

  return { state: st, event: ev, children: [keyA, keyB], parts };
}

/**
 * Carry a split parent's existing Objective Scene record and dialogue notice
 * forward onto its newly created children as an editable 'inherited_draft'
 * reference, and flag them so S4/S3 show NEEDS_ACTION until refined.
 */
export function seedSplitChildrenFromParent(db, parentKey, chapter, parts, { actor = 'split_cascade' } = {}) {
  const result = {
    had_parent_scene: false,
    parent_spoken_lines: 0,
    seeded_children: [],
  };

  let parentScene = null;
  let parentLines = [];
  try {
    parentScene = db.prepare('SELECT * FROM panel_scenes WHERE panel_key = ?').get(parentKey);
  } catch {}
  try {
    parentLines = db.prepare('SELECT line_id, verbatim_text, speaker_entity_id FROM spoken_lines WHERE panel_key = ?').all(parentKey);
  } catch {}

  result.had_parent_scene = Boolean(parentScene);
  result.parent_spoken_lines = parentLines.length;

  const now = new Date().toISOString();
  const hasRichCols = (() => {
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(panel_scenes)').all().map((c) => c.name));
      return cols.has('camera_angle') && cols.has('setting_name') && cols.has('continuity_note');
    } catch {
      return false;
    }
  })();

  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    const childKey = p.key || p.child_key;
    const role = p.child_role || 'art';
    const partLabel = `part ${i + 1}/${parts.length}`;

    if (parentScene && hasRichCols) {
      const baseNote = parentScene.continuity_note ? `${parentScene.continuity_note} | ` : '';
      const contNote = `${baseNote}Split ${partLabel} from ${parentKey} (verify/refine scene for this crop)`;
      const actionDraft = parentScene.objective_action
        ? `[Inherited from ${parentKey} · ${partLabel}] ${parentScene.objective_action}`
        : '';

      db.prepare(`
        INSERT INTO panel_scenes (
          panel_key, chapter, chapter_num, panel_seq,
          panel_role, shot_type, camera_angle, subpanel_count,
          setting_entity_id, setting_name, setting_visual, setting_cue,
          people_json, objects_json, fx_sfx_json,
          lighting_mood, objective_action, continuity_note,
          scene_break, scene_title, image_sha256, qa_status, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 'inherited_draft', ?)
        ON CONFLICT(panel_key) DO NOTHING
      `).run(
        childKey,
        chapter,
        parentScene.chapter_num || 0,
        parentScene.panel_seq || 0,
        role,
        parentScene.shot_type || 'medium',
        parentScene.camera_angle || 'eye_level',
        parentScene.setting_entity_id || null,
        parentScene.setting_name || '',
        parentScene.setting_visual || parentScene.setting_cue || '',
        parentScene.setting_cue || '',
        parentScene.people_json || '[]',
        parentScene.objects_json || '[]',
        parentScene.fx_sfx_json || '[]',
        parentScene.lighting_mood || '',
        actionDraft,
        contNote,
        parentScene.scene_title || '',
        p.sha256 || '',
        now,
      );
    }

    // Flag child for scene refinement (so S4 clearly shows NEEDS_ACTION instead of silently passing)
    setCleanupMark(db, childKey, 'needs_scene_scan', true, {
      chapter,
      note: `Split ${partLabel} from ${parentKey}${parentScene ? ' (parent scene inherited as draft)' : ''}`,
      actor,
    });

    if (parentLines.length > 0) {
      setCleanupMark(db, childKey, 'needs_ocr_fix', true, {
        chapter,
        note: `Parent ${parentKey} had ${parentLines.length} spoken line(s) — assign bubbles to the right child crop`,
        actor,
      });
    }

    result.seeded_children.push({
      key: childKey,
      role,
      inherited_scene: Boolean(parentScene),
      flagged_ocr: parentLines.length > 0,
    });
  }

  appendEvent(db, {
    chapter,
    itemKey: parentKey,
    eventType: 'slice.split.seeded_children',
    actor,
    payload: result,
  });

  return result;
}

/**
 * Merge a sliver item vertically into a target adjacent item (position: 'top' | 'bottom').
 * Immutable originals are untouched; absorbed item gets merged_into = target.key.
 */
export async function applyMerge(db, absSeries, sliverItem, targetItem, position = 'top', actor = 'ui') {
  if (sliverItem.key === targetItem.key) throw new Error('Cannot merge an item into itself');
  if (sliverItem.chapter !== targetItem.chapter) throw new Error('Cannot merge across different chapters');

  const stSliver = getItemState(db, sliverItem.key);
  const stTarget = getItemState(db, targetItem.key);
  const sliverRel = stSliver?.work_rel || stSliver?.clean_rel || sliverItem.orig_image_rel;
  const targetRel = stTarget?.work_rel || stTarget?.clean_rel || targetItem.orig_image_rel;

  const topRel = position === 'bottom' ? targetRel : sliverRel;
  const botRel = position === 'bottom' ? sliverRel : targetRel;

  const workDirRel = `${targetItem.chapter}/${workSubdirForKind(targetItem.kind)}`;
  const dstRel = `${workDirRel}/${safeFileId(targetItem.id)}__merged_base.webp`;
  const dstAbs = path.join(absSeries, dstRel);

  const op = await runPythonOp([
    'merge',
    '--top', path.join(absSeries, topRel),
    '--bottom', path.join(absSeries, botRel),
    '--dst', dstAbs,
  ]);
  await registerPixelBlob(db, absSeries, dstRel, { sourceKind: 'work_merge' }).catch(() => {});

  const mergedFrom = [...new Set([...(stTarget?.merged_from || []), sliverItem.key])];
  const updatedTarget = upsertItemState(db, targetItem, {
    rotation_deg: 0,
    merged_from: mergedFrom,
    work_rel: dstRel,
    work_width: op.width_px,
    work_height: op.height_px,
    work_sha256: op.sha256,
  });

  upsertItemState(db, sliverItem, {
    merged_into: targetItem.key,
  });
  invalidateChapterOrder(db, targetItem.chapter, 'panel.merged', actor);

  const ev = appendEvent(db, {
    chapter: targetItem.chapter,
    itemKey: targetItem.key,
    eventType: 'slice.merged',
    actor,
    payload: {
      absorbed_key: sliverItem.key,
      target_key: targetItem.key,
      position,
      work_rel: dstRel,
      width_px: op.width_px,
      height_px: op.height_px,
      sha256: op.sha256,
    },
  });

  return { state: updatedTarget, event: ev };
}

/**
 * Scrub detected corner watermark bbox(es) into 02_clean_plates/wm_scrubbed/
 * without skipping the story panel. Re-applies current rotation if non-zero.
 */
export async function applyScrubWatermark(db, absSeries, item, actor = 'ui') {
  const wms = item.visual_watermarks || [];
  if (!wms.length) {
    throw new Error(`No detected watermark bounding boxes on ${item.key}`);
  }

  const srcAbs = path.join(absSeries, item.orig_image_rel);
  const cleanRel = `${item.chapter}/02_clean_plates/wm_scrubbed/${safeFileId(item.id)}.webp`;
  const cleanAbs = path.join(absSeries, cleanRel);

  const op = await runPythonOp([
    'scrub-wm',
    '--src', srcAbs,
    '--dst', cleanAbs,
    '--bboxes', JSON.stringify(wms),
  ]);
  await registerPixelBlob(db, absSeries, cleanRel, { sourceKind: 'clean_plate' }).catch(() => {});

  const existing = getItemState(db, item.key);
  let workRel = cleanRel;
  let workW = op.width_px;
  let workH = op.height_px;
  let workSha = op.sha256;

  // If the slice is already rotated, rotate the freshly scrubbed plate so both edits stack cleanly!
  if (existing?.rotation_deg && existing.rotation_deg !== 0) {
    const rotRel = `${item.chapter}/${workSubdirForKind(item.kind)}/${safeFileId(item.id)}__work.webp`;
    const rotOp = await runPythonOp([
      'rotate',
      '--src', cleanAbs,
      '--dst', path.join(absSeries, rotRel),
      '--deg', String(existing.rotation_deg),
    ]);
    workRel = rotRel;
    workW = rotOp.width_px;
    workH = rotOp.height_px;
    workSha = rotOp.sha256;
  }

  const st = upsertItemState(db, item, {
    wm_scrubbed: true,
    clean_rel: cleanRel,
    clean_sha256: op.sha256,
    work_rel: workRel,
    work_width: workW,
    work_height: workH,
    work_sha256: workSha,
  });

  db.prepare("DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = 'needs_wm_clean'").run(item.key);
  upsertPanelStage(db, item.key, item.chapter, {
    image_sha256: workSha || '',
    s2_surface: 'PASS',
    s2_note: 'WM scrubbed',
  });

  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: 'slice.wm_scrubbed',
    actor,
    payload: {
      clean_rel: cleanRel,
      scrubbed_boxes: op.scrubbed_boxes,
      sha256: op.sha256,
    },
  });

  return { state: st, event: ev };
}

export function applyNonStory(db, item, isNonStory, actor = 'ui') {
  const flag = Boolean(isNonStory);
  const st = upsertItemState(db, item, { is_non_story: flag });
  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: flag ? 'slice.quarantined_non_story' : 'slice.restored_story',
    actor,
    payload: { is_non_story: flag },
  });
  return { state: st, event: ev };
}

/**
 * Reset a slice (or a split child's parent) cleanly back to its immutable original.
 */
export async function applyReset(db, absSeries, item, actor = 'ui') {
  // If resetting a split child, reset its parent instead so both halves collapse back cleanly
  const childRow = db.prepare('SELECT * FROM derived_children WHERE child_key = ?').get(item.key);
  const targetKey = childRow ? childRow.parent_key : item.key;
  const existing = getItemState(db, targetKey);

  // Remove derived child files & rows if split
  const children = db.prepare('SELECT * FROM derived_children WHERE parent_key = ?').all(targetKey);
  for (const ch of children) {
    await fs.unlink(path.join(absSeries, ch.rel_path)).catch(() => {});
    db.prepare('DELETE FROM item_state WHERE item_key = ?').run(ch.child_key);
  }
  db.prepare('DELETE FROM derived_children WHERE parent_key = ?').run(targetKey);

  // Un-merge any absorbed slivers
  if (existing?.merged_from?.length) {
    for (const absorbedKey of existing.merged_from) {
      db.prepare('UPDATE item_state SET merged_into = NULL, updated_at = ? WHERE item_key = ?')
        .run(new Date().toISOString(), absorbedKey);
    }
  }

  // Delete derived working/clean files (never touches 00_source_as_is or 01_derived_hards!)
  for (const rel of [existing?.work_rel, existing?.clean_rel]) {
    if (rel && (rel.includes('01_work_slices/') || rel.includes('01_work_pages/') || rel.includes('02_clean_plates/'))) {
      await fs.unlink(path.join(absSeries, rel)).catch(() => {});
    }
  }

  const meta = {
    key: targetKey,
    kind: existing?.kind || item.kind,
    chapter: existing?.chapter || item.chapter,
    id: existing?.item_id || item.id,
  };
  const st = upsertItemState(db, meta, {
    rotation_deg: 0,
    is_non_story: false,
    wm_scrubbed: false,
    merged_into: null,
    merged_from: [],
    split_y: null,
    split_into: [],
    work_rel: null,
    work_width: null,
    work_height: null,
    work_sha256: null,
    clean_rel: null,
    clean_sha256: null,
  });

  const ev = appendEvent(db, {
    chapter: meta.chapter,
    itemKey: targetKey,
    eventType: 'slice.reset',
    actor,
    payload: { reset_from_child: Boolean(childRow) },
  });

  return { state: st, event: ev };
}

/**
 * Run a pluggable CLI mechanical cleanup stage (text_remove | scene_clean)
 * concurrently across slices using a bounded worker pool.
 * Never fabricates output: requires the external command to write a real file at {out}.
 */
export async function runCleanStageConcurrent(db, absSeries, items, { stage, cmdTemplate, concurrency = 4, actor = 'cli' }) {
  if (!['text_remove', 'scene_clean'].includes(stage)) {
    throw new Error(`stage must be text_remove or scene_clean (got ${stage})`);
  }
  if (!cmdTemplate || !cmdTemplate.includes('{in}') || !cmdTemplate.includes('{out}')) {
    throw new Error('cmdTemplate must include {in} and {out} placeholders');
  }

  const outSubdir = stage === 'text_remove' ? '02_clean_plates/text_removed' : '02_clean_plates/scene_cleaned';
  const dbField = stage === 'text_remove' ? 'text_removed_rel' : 'scene_cleaned_rel';
  const evType = stage === 'text_remove' ? 'slice.text_removed' : 'slice.scene_cleaned';

  const queue = [...items];
  const results = [];
  const limit = Math.max(1, Math.min(16, Number(concurrency) || 4));

  async function worker() {
    while (queue.length > 0) {
      const item = queue.shift();
      const st = getItemState(db, item.key);
      // Chain cleanly: scene_clean reads text_removed if available, else work/clean/orig
      const inputRel =
        (stage === 'scene_clean' && st?.text_removed_rel) ||
        st?.work_rel ||
        st?.clean_rel ||
        item.orig_image_rel;
      const inAbs = path.join(absSeries, inputRel);
      const outRel = `${item.chapter}/${outSubdir}/${safeFileId(item.id)}.png`;
      const outAbs = path.join(absSeries, outRel);
      await fs.mkdir(path.dirname(outAbs), { recursive: true });

      // Safe token substitution without shell injection: split argv carefully
      const tokens = tokenizeCommand(cmdTemplate).map((tok) =>
        tok.replaceAll('{in}', inAbs).replaceAll('{out}', outAbs)
      );
      const [bin, ...argv] = tokens;
      try {
        await execFileAsync(bin, argv, { maxBuffer: 8 * 1024 * 1024 });
        const buf = await fs.readFile(outAbs);
        const sha = crypto.createHash('sha256').update(buf).digest('hex');
        upsertItemState(db, item, { [dbField]: outRel });
        appendEvent(db, {
          chapter: item.chapter,
          itemKey: item.key,
          eventType: evType,
          actor,
          payload: { in_rel: inputRel, out_rel: outRel, bytes: buf.length, sha256: sha },
        });
        results.push({ key: item.key, ok: true, out_rel: outRel, sha256: sha });
      } catch (err) {
        results.push({ key: item.key, ok: false, error: String(err?.message || err) });
      }
    }
  }



  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, () => worker()));
  return results;
}

function tokenizeCommand(cmd) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) { tokens.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur) tokens.push(cur);
  return tokens;
}


export const CLEANUP_MARK_TYPES = Object.freeze([
  'needs_split',
  'needs_rotate',
  'needs_wm_clean',
  'needs_ocr_fix',
  'needs_scene_scan',
]);

const MARK_TO_STAGE_COL = {
  needs_split: 's1_geometry',
  needs_rotate: 's1_geometry',
  needs_wm_clean: 's2_surface',
  needs_ocr_fix: 's3_ocr',
  needs_scene_scan: 's4_scene',
};

export function getCleanupMarksMap(db) {
  const map = new Map();
  const rows = db.prepare('SELECT item_key, mark, note, actor, created_at FROM panel_cleanup_marks ORDER BY created_at ASC').all();
  for (const r of rows) {
    if (!map.has(r.item_key)) map.set(r.item_key, []);
    map.get(r.item_key).push({
      mark: r.mark,
      note: r.note || '',
      actor: r.actor || 'ui',
      created_at: r.created_at,
    });
  }
  return map;
}

export function setCleanupMark(db, itemKey, mark, enabled = true, { chapter = null, note = '', actor = 'ui' } = {}) {
  if (!CLEANUP_MARK_TYPES.includes(mark)) {
    throw new Error(`Invalid cleanup mark: ${mark} (allowed: ${CLEANUP_MARK_TYPES.join(', ')})`);
  }
  const now = new Date().toISOString();
  const ch = chapter || (String(itemKey).split(':')[1] || '');
  if (enabled) {
    db.prepare(`
      INSERT INTO panel_cleanup_marks (item_key, mark, note, actor, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(item_key, mark) DO UPDATE SET
        note = excluded.note,
        actor = excluded.actor,
        created_at = excluded.created_at
    `).run(itemKey, mark, String(note || ''), actor, now);

    // Re-open corresponding pipeline stage to NEEDS_ACTION
    const stageCol = MARK_TO_STAGE_COL[mark];
    if (stageCol) {
      const noteCol = stageCol.replace(/_[a-z]+$/, '_note');
      upsertPanelStage(db, itemKey, ch, {
        [stageCol]: 'NEEDS_ACTION',
        [noteCol]: note || `Marked ${mark}`,
      });
    }
    const ev = appendEvent(db, {
      chapter: ch || null,
      itemKey,
      eventType: 'panel.mark_set',
      actor,
      payload: { mark, note },
    });
    return { ok: true, item_key: itemKey, mark, enabled: true, event: ev };
  } else {
    const hadMark = db.prepare('SELECT 1 FROM panel_cleanup_marks WHERE item_key = ? AND mark = ?').get(itemKey, mark);
    db.prepare('DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = ?').run(itemKey, mark);
    const ev = appendEvent(db, {
      chapter: ch || null,
      itemKey,
      eventType: 'panel.mark_cleared',
      actor,
      payload: { mark },
    });
    if (hadMark && mark === 'needs_split' && actor !== 'queue_runner') {
      recordCutManualOverride(db, itemKey, ch, {
        actualCutYs: [],
        segmentCount: 1,
        outcome: 'false_positive',
        actor,
      });
    }
    return { ok: true, item_key: itemKey, mark, enabled: false, event: ev };
  }
}

export function bulkSetCleanupMark(db, itemKeys, mark, enabled = true, { note = '', actor = 'ui' } = {}) {
  if (!CLEANUP_MARK_TYPES.includes(mark)) {
    throw new Error(`Invalid cleanup mark: ${mark}`);
  }
  const uniqueKeys = [...new Set((itemKeys || []).map(String).filter(Boolean))];
  const results = [];
  db.exec('BEGIN');
  try {
    for (const k of uniqueKeys) {
      results.push(setCleanupMark(db, k, mark, enabled, { note, actor }));
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { ok: true, mark, enabled: Boolean(enabled), count: results.length, keys: uniqueKeys };
}

export function getPipelineStateMap(db) {
  const map = new Map();
  const rows = db.prepare('SELECT * FROM panel_pipeline_state').all();
  for (const r of rows) {
    map.set(r.panel_key, {
      panel_key: r.panel_key,
      chapter: r.chapter,
      image_sha256: r.image_sha256 || '',
      s1_geometry: r.s1_geometry,
      s2_surface: r.s2_surface,
      s3_ocr: r.s3_ocr,
      s4_scene: r.s4_scene,
      s5_graph: r.s5_graph,
      s6_wiki: r.s6_wiki,
      s1_note: r.s1_note || '',
      s2_note: r.s2_note || '',
      s3_note: r.s3_note || '',
      s4_note: r.s4_note || '',
      s5_note: r.s5_note || '',
      updated_at: r.updated_at,
    });
  }
  return map;
}

export function upsertPanelStage(db, panelKey, chapter, patch = {}) {
  const existing = db.prepare('SELECT * FROM panel_pipeline_state WHERE panel_key = ?').get(panelKey);
  const now = new Date().toISOString();
  const row = {
    panel_key: panelKey,
    chapter: chapter || existing?.chapter || (String(panelKey).split(':')[1] || ''),
    image_sha256: patch.image_sha256 !== undefined ? String(patch.image_sha256 || '') : (existing?.image_sha256 || ''),
    s1_geometry: patch.s1_geometry || existing?.s1_geometry || 'PENDING',
    s2_surface: patch.s2_surface || existing?.s2_surface || 'PENDING',
    s3_ocr: patch.s3_ocr || existing?.s3_ocr || 'PENDING',
    s4_scene: patch.s4_scene || existing?.s4_scene || 'PENDING',
    s5_graph: patch.s5_graph || existing?.s5_graph || 'PENDING',
    s6_wiki: patch.s6_wiki || existing?.s6_wiki || 'PENDING',
    s1_note: patch.s1_note !== undefined ? String(patch.s1_note) : (existing?.s1_note || ''),
    s2_note: patch.s2_note !== undefined ? String(patch.s2_note) : (existing?.s2_note || ''),
    s3_note: patch.s3_note !== undefined ? String(patch.s3_note) : (existing?.s3_note || ''),
    s4_note: patch.s4_note !== undefined ? String(patch.s4_note) : (existing?.s4_note || ''),
    s5_note: patch.s5_note !== undefined ? String(patch.s5_note) : (existing?.s5_note || ''),
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO panel_pipeline_state (
      panel_key, chapter, image_sha256,
      s1_geometry, s2_surface, s3_ocr, s4_scene, s5_graph, s6_wiki,
      s1_note, s2_note, s3_note, s4_note, s5_note, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key) DO UPDATE SET
      chapter = excluded.chapter,
      image_sha256 = excluded.image_sha256,
      s1_geometry = excluded.s1_geometry,
      s2_surface = excluded.s2_surface,
      s3_ocr = excluded.s3_ocr,
      s4_scene = excluded.s4_scene,
      s5_graph = excluded.s5_graph,
      s6_wiki = excluded.s6_wiki,
      s1_note = excluded.s1_note,
      s2_note = excluded.s2_note,
      s3_note = excluded.s3_note,
      s4_note = excluded.s4_note,
      s5_note = excluded.s5_note,
      updated_at = excluded.updated_at
  `).run(
    row.panel_key, row.chapter, row.image_sha256,
    row.s1_geometry, row.s2_surface, row.s3_ocr, row.s4_scene, row.s5_graph, row.s6_wiki,
    row.s1_note, row.s2_note, row.s3_note, row.s4_note, row.s5_note, row.updated_at
  );
  return row;
}

export function invalidateDownstreamStages(db, panelKey, chapter, fromStage = 2, reason = 'upstream_changed', actor = 'system') {
  const patch = {};
  if (fromStage <= 2) { patch.s2_surface = 'STALE'; patch.s2_note = reason; }
  if (fromStage <= 3) { patch.s3_ocr = 'STALE'; patch.s3_note = reason; }
  if (fromStage <= 4) { patch.s4_scene = 'STALE'; patch.s4_note = reason; }
  if (fromStage <= 5) { patch.s5_graph = 'STALE'; patch.s5_note = reason; }
  if (fromStage <= 6) { patch.s6_wiki = 'STALE'; }
  const row = upsertPanelStage(db, panelKey, chapter, patch);
  appendEvent(db, {
    chapter,
    itemKey: panelKey,
    eventType: 'pipeline.stage_invalidated',
    actor,
    payload: { from_stage: fromStage, reason },
  });
  return row;
}

/**
 * Run bridge-aware gutter detection on an item's active image.
 */
export async function detectBridgeSplits(absSeries, item, db = null, opts = {}) {
  const existing = db ? getItemState(db, item.key) : null;
  const srcRel = existing?.work_rel || existing?.clean_rel || item.image_rel || item.orig_image_rel;
  const srcAbs = path.join(absSeries, srcRel);
  const args = ['detect-bridge-splits', '--src', srcAbs];
  if (opts.minGutterH != null) args.push('--min-gutter-h', String(opts.minGutterH));
  if (opts.minPanelH != null) args.push('--min-panel-h', String(opts.minPanelH));
  if (opts.transitionMinH != null) args.push('--transition-min-h', String(opts.transitionMinH));
  if (opts.bgThresh != null) args.push('--bg-thresh', String(opts.bgThresh));
  return runPythonOp(args);
}


export function getPanelTagsMap(db) {
  const map = new Map();
  try {
    const rows = db.prepare('SELECT item_key, tag, enabled, source, updated_at FROM panel_tags').all();
    for (const r of rows) {
      if (!map.has(r.item_key)) map.set(r.item_key, []);
      map.get(r.item_key).push({ tag: r.tag, enabled: Boolean(r.enabled), source: r.source, updated_at: r.updated_at });
    }
  } catch {
    // Table may not exist yet on legacy DBs
  }
  return map;
}

export function setPanelTag(db, itemKey, tag, enabled = true, { chapter = null, actor = 'ui' } = {}) {
  const cleanTag = String(tag || '').trim().toLowerCase();
  if (!itemKey || !cleanTag) throw new Error('itemKey and tag are required');
  const ts = new Date().toISOString();
  db.prepare(`
    INSERT INTO panel_tags (item_key, tag, enabled, source, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(item_key, tag) DO UPDATE SET
      enabled = excluded.enabled,
      source = excluded.source,
      updated_at = excluded.updated_at
  `).run(itemKey, cleanTag, enabled ? 1 : 0, actor, ts);
  appendEvent(db, {
    chapter,
    itemKey,
    eventType: enabled ? 'panel_tag_add' : 'panel_tag_remove',
    actor,
    payload: { tag: cleanTag, enabled: Boolean(enabled) },
  });
  return { item_key: itemKey, tag: cleanTag, enabled: Boolean(enabled), updated_at: ts };
}

export function upsertEntityRefParts(db, {
  entity_id,
  panel_key,
  parts = null,
  view_angle = null,
  wardrobe_note = null,
  pose_note = null,
  pinned = null,
  chapter = null,
  actor = 'ui',
}) {
  if (!entity_id || !panel_key) throw new Error('entity_id and panel_key are required');
  const existing = db.prepare('SELECT * FROM entity_ref_parts WHERE entity_id = ? AND panel_key = ?').get(entity_id, panel_key);
  const nextParts = Array.isArray(parts)
    ? JSON.stringify([...new Set(parts.map((x) => String(x || '').trim()).filter(Boolean))])
    : (existing?.parts_json || '[]');
  const nextAngle = view_angle !== null && view_angle !== undefined ? String(view_angle).trim() : (existing?.view_angle || '');
  const nextWardrobe = wardrobe_note !== null && wardrobe_note !== undefined ? String(wardrobe_note) : (existing?.wardrobe_note || '');
  const nextPose = pose_note !== null && pose_note !== undefined ? String(pose_note) : (existing?.pose_note || '');
  const nextPinned = pinned !== null && pinned !== undefined ? (pinned ? 1 : 0) : (existing?.pinned || 0);
  const ts = new Date().toISOString();

  db.prepare(`
    INSERT INTO entity_ref_parts (entity_id, panel_key, parts_json, view_angle, wardrobe_note, pose_note, pinned, actor, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_id, panel_key) DO UPDATE SET
      parts_json = excluded.parts_json,
      view_angle = excluded.view_angle,
      wardrobe_note = excluded.wardrobe_note,
      pose_note = excluded.pose_note,
      pinned = excluded.pinned,
      actor = excluded.actor,
      updated_at = excluded.updated_at
  `).run(entity_id, panel_key, nextParts, nextAngle, nextWardrobe, nextPose, nextPinned, actor, ts);

  appendEvent(db, {
    chapter,
    itemKey: panel_key,
    eventType: 'entity_ref_parts_upsert',
    actor,
    payload: { entity_id, parts: JSON.parse(nextParts), view_angle: nextAngle, pinned: Boolean(nextPinned) },
  });

  return {
    entity_id,
    panel_key,
    parts: JSON.parse(nextParts),
    view_angle: nextAngle,
    wardrobe_note: nextWardrobe,
    pose_note: nextPose,
    pinned: Boolean(nextPinned),
    updated_at: ts,
  };
}

/**
 * Non-destructive N-way bridge-aware split into derived_children (supports narrowest-waist
 * cuts, standalone transition_beat gutter objects, or overlapping [y_start, y_end] bleed ranges).
 */
export async function applyMultiSplit(db, absSeries, item, segments, actor = 'ui') {
  if (!Array.isArray(segments) || segments.length < 2) {
    throw new Error('applyMultiSplit requires at least 2 segments [{ y_start, y_end, child_role?, bridge_type?, bridge_note? }]');
  }
  const existing = getItemState(db, item.key);
  const srcRel = existing?.work_rel || existing?.clean_rel || item.orig_image_rel;
  const srcAbs = path.join(absSeries, srcRel);
  const workDirRel = `${item.chapter}/${workSubdirForKind(item.kind)}`;
  const dstDirAbs = path.join(absSeries, workDirRel);
  const baseId = safeFileId(item.id);

  const op = await runPythonOp([
    'split-ranges',
    '--src', srcAbs,
    '--ranges', JSON.stringify(segments),
    '--dst-dir', dstDirAbs,
    '--base-id', baseId,
  ]);

  const now = new Date().toISOString();
  // Clean up any prior derived children for this parent
  const prevKids = db.prepare('SELECT child_key, rel_path FROM derived_children WHERE parent_key = ?').all(item.key);
  const newChildFileSet = new Set(op.parts.map((p) => `${workDirRel}/${p.file_name}`));
  for (const prev of prevKids) {
    if (!newChildFileSet.has(prev.rel_path)) {
      await fs.unlink(path.join(absSeries, prev.rel_path)).catch(() => {});
    }
  }
  db.prepare('DELETE FROM derived_children WHERE parent_key = ?').run(item.key);

  const ins = db.prepare(`
    INSERT INTO derived_children (
      child_key, parent_key, kind, chapter, child_id, part_index,
      rel_path, width_px, height_px, sha256,
      y_start, y_end, child_role, bridge_type, bridge_note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const childKeys = [];
  const childPayload = [];
  for (const part of op.parts) {
    const childKey = `${item.kind}:${item.chapter}:${part.child_id}`;
    const relPath = `${workDirRel}/${part.file_name}`;
    ins.run(
      childKey, item.key, item.kind, item.chapter, part.child_id, part.part_index,
      relPath, part.width_px, part.height_px, part.sha256,
      part.y_start, part.y_end, part.child_role || 'art', part.bridge_type || null, part.bridge_note || '', now
    );
    childKeys.push(childKey);
    childPayload.push({
      key: childKey,
      child_id: part.child_id,
      rel_path: relPath,
      y_start: part.y_start,
      y_end: part.y_end,
      child_role: part.child_role || 'art',
      bridge_type: part.bridge_type || null,
      bridge_note: part.bridge_note || '',
      width_px: part.width_px,
      height_px: part.height_px,
      sha256: part.sha256,
    });
    // Initialize each new child in the per-panel pipeline at Stage 1 = PASS, Stages 2-6 = PENDING
    upsertPanelStage(db, childKey, item.chapter, {
      image_sha256: part.sha256,
      s1_geometry: 'PASS',
      s1_note: `Bridge-split child [${part.y_start}..${part.y_end}] of ${item.id}`,
      s2_surface: 'PASS',
      s2_note: existing?.wm_scrubbed ? 'Inherited scrubbed parent' : 'No WM detected',
      s3_ocr: 'PENDING',
      s4_scene: 'PENDING',
      s5_graph: 'PENDING',
      s6_wiki: 'PENDING',
    });
  }

  // Clear needs_split mark on parent
  db.prepare("DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = 'needs_split'").run(item.key);

  const st = upsertItemState(db, item, {
    split_y: op.parts[0]?.y_end ?? null,
    split_into: childKeys,
  });
  invalidateChapterOrder(db, item.chapter, 'panel.multi_split', actor);

  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: 'slice.multi_split',
    actor,
    payload: {
      segment_count: childKeys.length,
      children: childPayload,
    },
  });
  const cutYs = childPayload.slice(0, -1).map((c) => Number(c.y_end)).filter((n) => Number.isFinite(n) && n > 0);
  recordCutManualOverride(db, item.key, item.chapter, {
    actualCutYs: cutYs,
    segmentCount: childKeys.length,
    actor,
  });

  return { state: st, event: ev, children: childKeys, parts: childPayload };
}

/**
 * Undo a split cleanly (removes derived_children & restores parent panel without touching rotation/WM).
 */
export async function applyResetSplit(db, absSeries, item, actor = 'ui') {
  const childRow = db.prepare('SELECT * FROM derived_children WHERE child_key = ?').get(item.key);
  const parentKey = childRow ? childRow.parent_key : item.key;
  const existing = getItemState(db, parentKey);
  const kids = db.prepare('SELECT * FROM derived_children WHERE parent_key = ?').all(parentKey);
  for (const k of kids) {
    await fs.unlink(path.join(absSeries, k.rel_path)).catch(() => {});
    db.prepare('DELETE FROM item_state WHERE item_key = ?').run(k.child_key);
    db.prepare('DELETE FROM panel_pipeline_state WHERE panel_key = ?').run(k.child_key);
    db.prepare('DELETE FROM panel_cleanup_marks WHERE item_key = ?').run(k.child_key);
  }
  db.prepare('DELETE FROM derived_children WHERE parent_key = ?').run(parentKey);

  const meta = {
    key: parentKey,
    kind: existing?.kind || item.kind,
    chapter: existing?.chapter || item.chapter,
    id: existing?.item_id || item.id,
  };
  const st = upsertItemState(db, meta, {
    split_y: null,
    split_into: [],
  });
  invalidateChapterOrder(db, meta.chapter, 'panel.split_reset', actor);
  const ev = appendEvent(db, {
    chapter: meta.chapter,
    itemKey: parentKey,
    eventType: 'slice.split_reset',
    actor,
    payload: { removed_children: kids.map((k) => k.child_key) },
  });
  return { state: st, event: ev, parent_key: parentKey, removed_children: kids.length };
}

/**
 * Cut-trial training capture: logs every automated cut evaluation and any subsequent
 * human split / dismissal so auto-cut accuracy can be measured and trained over time.
 */
export function hasCutAutoTrial(db, itemKey) {
  try {
    const row = db
      .prepare("SELECT id FROM events WHERE item_key = ? AND event_type = 'cut.auto_trial' ORDER BY id DESC LIMIT 1")
      .get(itemKey);
    return Boolean(row);
  } catch {
    return false;
  }
}

export function getLatestCutAutoTrial(db, itemKey) {
  try {
    const row = db
      .prepare("SELECT id, payload_json, ts FROM events WHERE item_key = ? AND event_type = 'cut.auto_trial' ORDER BY id DESC LIMIT 1")
      .get(itemKey);
    if (!row) return null;
    let payload = {};
    try { payload = JSON.parse(row.payload_json || '{}'); } catch {}
    return { id: row.id, ts: row.ts, payload };
  } catch {
    return null;
  }
}

export function recordCutAutoTrial(db, item, det, { actor = 'queue_runner', reason = '' } = {}) {
  const segs = Array.isArray(det?.segments) ? det.segments : [];
  const predictedCutYs = segs.length >= 2
    ? segs.slice(0, -1).map((s) => Number(s.y_end)).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const flaggedForReview = segs.length >= 2;
  return appendEvent(db, {
    chapter: item.chapter || null,
    itemKey: item.key,
    eventType: 'cut.auto_trial',
    actor,
    payload: {
      panel_id: item.id || '',
      width_px: Number(item.width_px || item.orig_width_px || 0),
      height_px: Number(item.height_px || item.orig_height_px || 0),
      predicted_segment_count: segs.length,
      predicted_cut_ys: predictedCutYs,
      flagged_for_review: flaggedForReview,
      reason: reason || (flaggedForReview ? `detected_${segs.length}_segments` : 'no_horizontal_gutters'),
    },
  });
}

export function recordCutManualOverride(db, itemKey, chapter, { actualCutYs = [], segmentCount = 1, outcome = '', actor = 'ui' } = {}) {
  const prior = getLatestCutAutoTrial(db, itemKey);
  const priorYs = Array.isArray(prior?.payload?.predicted_cut_ys) ? prior.payload.predicted_cut_ys : [];
  let resolvedOutcome = outcome;
  if (!resolvedOutcome) {
    if (!actualCutYs.length) {
      resolvedOutcome = prior?.payload?.flagged_for_review ? 'false_positive' : 'confirmed_no_cut';
    } else if (!priorYs.length) {
      resolvedOutcome = 'missed_cut';
    } else if (
      priorYs.length === actualCutYs.length &&
      actualCutYs.every((y, i) => Math.abs(y - priorYs[i]) <= 24)
    ) {
      resolvedOutcome = 'confirmed';
    } else {
      resolvedOutcome = 'adjusted_y';
    }
  }
  return appendEvent(db, {
    chapter: chapter || (String(itemKey).split(':')[1] || null),
    itemKey,
    eventType: 'cut.manual_override',
    actor,
    payload: {
      prior_trial_event_id: prior?.id || null,
      prior_predicted_ys: priorYs,
      actual_cut_ys: actualCutYs,
      segment_count: segmentCount,
      outcome: resolvedOutcome,
    },
  });
}

/**
 * Lightweight monotonically increasing revision signature for catalog cache invalidation.
 * Combines SQLite PRAGMA data_version + latest event id + layer count in <0.2ms.
 */
export function getDbRevision(db) {
  try {
    const dv = db.prepare('PRAGMA data_version').get()?.data_version ?? 0;
    const ev = db.prepare('SELECT MAX(id) AS max_id FROM events').get()?.max_id ?? 0;
    const lc = db.prepare('SELECT COUNT(*) AS cnt, COALESCE(MAX(id), 0) AS max_id FROM design_layers').get();
    return `${dv}:${ev}:${lc?.cnt || 0}:${lc?.max_id || 0}`;
  } catch {
    return String(Date.now());
  }
}

/**
 * Domain-agnostic Object Tracer & Isolator:
 * Isolates a foreground object inside a user-drawn bbox (or auto center region) into:
 *   1. RGBA Lossless WebP (VP8L) cutout blob
 *   2. Binary Lossless WebP (VP8L) isolation mask blob
 *   3. Pixel-space SVG contour path for live HTML/SVG highlight & isolation
 * Stores both blobs in `pixel_blobs` and appends a non-destructive `object_cutout` layer in `design_layers`.
 */
export async function applyTraceIsolateObject(
  db,
  absSeries,
  item,
  { bbox = null, label = '', entityId = '', bgTol = 38 } = {},
  actor = 'ui',
) {
  const existing = getItemState(db, item.key);
  const srcRel = existing?.work_rel || existing?.clean_rel || item.orig_image_rel;
  const srcAbs = path.join(absSeries, srcRel);
  const layerId = `obj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const outRelDir = `${item.chapter}/03_design_layers/${safeFileId(item.id)}`;
  const outAbsDir = path.join(absSeries, outRelDir);

  const pyArgs = [
    'isolate-object',
    '--src', srcAbs,
    '--out-dir', outAbsDir,
    '--layer-id', layerId,
    '--bg-tol', String(Number(bgTol) || 38),
  ];
  if (bbox && typeof bbox === 'object') {
    pyArgs.push('--bbox', JSON.stringify(bbox));
  }

  const op = await runPythonOp(pyArgs);
  const cutoutRel = `${outRelDir}/${layerId}_cutout.webp`;
  const maskRel = `${outRelDir}/${layerId}_mask.webp`;

  const [cutoutBlob, maskBlob] = await Promise.all([
    registerPixelBlob(db, absSeries, cutoutRel, { sourceKind: 'object_cutout' }),
    registerPixelBlob(db, absSeries, maskRel, { sourceKind: 'isolation_mask' }),
  ]);

  const layerLabel = String(label || entityId || `Isolated Object (${op.tight_bbox.w}×${op.tight_bbox.h})`).trim();
  const layer = addDesignLayer(db, {
    docKey: item.key,
    layerKind: 'object_cutout',
    label: layerLabel,
    entityId: entityId || '',
    zIndex: 40,
    visible: true,
    opacity: 1.0,
    bbox: op.tight_bbox,
    blobHash: cutoutBlob.blob_hash,
    svgMarkup: op.svg_markup || '',
    meta: {
      layer_id: layerId,
      roi_bbox: op.roi_bbox,
      fg_coverage: op.fg_coverage,
      contour_point_count: op.contour_point_count,
      mask_blob_hash: maskBlob.blob_hash,
      mask_rel: maskRel,
      mask_url: '/img/' + maskRel.split('/').map(encodeURIComponent).join('/'),
      mask_bytes: maskBlob.bytes,
      bg_tol: Number(bgTol) || 38,
      source_width_px: op.source_width_px,
      source_height_px: op.source_height_px,
    },
    actor,
  });

  const ev = appendEvent(db, {
    chapter: item.chapter,
    itemKey: item.key,
    eventType: 'design.object_isolated',
    actor,
    payload: {
      layer_id: layer.id,
      label: layerLabel,
      entity_id: entityId || null,
      tight_bbox: op.tight_bbox,
      cutout_rel: cutoutRel,
      cutout_bytes: cutoutBlob.bytes,
      mask_rel: maskRel,
      mask_bytes: maskBlob.bytes,
      contour_point_count: op.contour_point_count,
    },
  });

  return { layer, cutout_blob: cutoutBlob, mask_blob: maskBlob, event: ev };
}
