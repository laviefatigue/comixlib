/**
 * ribbon-db.mjs
 *
 * SQLite persistence, concurrent batch runner, and agency callout queue for
 * Subsystem 1: Seamless Full-Chapter Vertical Ribbon Slicer.
 *
 * Uses the shared WAL SQLite DB (<seriesDir>/comix_events.db) via openSeriesDb()
 * and adds subsystem-owned tables: ribbon_runs & anomaly_callouts.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appendEvent } from './series-db.mjs';

const execFileAsync = promisify(execFile);
const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const RIBBON_SLICER_PY = path.join(THIS_DIR, 'ribbon_slicer.py');

function safeJsonParse(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

export function ensureRibbonSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ribbon_runs (
      chapter                  TEXT PRIMARY KEY,
      status                   TEXT NOT NULL,
      modal_width_px           INTEGER NOT NULL DEFAULT 0,
      total_source_files       INTEGER NOT NULL DEFAULT 0,
      story_page_count         INTEGER NOT NULL DEFAULT 0,
      quarantined_page_count   INTEGER NOT NULL DEFAULT 0,
      total_story_height_px    INTEGER NOT NULL DEFAULT 0,
      panel_count              INTEGER NOT NULL DEFAULT 0,
      seam_bridged_count       INTEGER NOT NULL DEFAULT 0,
      sliver_count             INTEGER NOT NULL DEFAULT 0,
      tall_count               INTEGER NOT NULL DEFAULT 0,
      ribbon_accounted_ratio   REAL NOT NULL DEFAULT 0,
      unaccounted_height_px    INTEGER NOT NULL DEFAULT 0,
      manifest_rel             TEXT NOT NULL,
      legacy_comparison_json   TEXT,
      ran_at                   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS anomaly_callouts (
      id                INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter           TEXT NOT NULL,
      panel_key         TEXT,
      panel_id          TEXT,
      callout_type      TEXT NOT NULL,
      severity          TEXT NOT NULL DEFAULT 'warn',
      source_file       TEXT,
      y_local           INTEGER,
      message           TEXT NOT NULL,
      suggested_action  TEXT NOT NULL DEFAULT '',
      metrics_json      TEXT NOT NULL DEFAULT '{}',
      status            TEXT NOT NULL DEFAULT 'open',
      resolution_note   TEXT NOT NULL DEFAULT '',
      resolved_by       TEXT,
      created_at        TEXT NOT NULL,
      resolved_at       TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_callouts_ch_status ON anomaly_callouts(chapter, status);
  `);
}

export async function runRibbonChapter(
  db,
  absSeries,
  chapter,
  {
    gutterStd = 6.0,
    gutterGrad = 6.0,
    minGutter = 18,
    minPanel = 180,
    tallCallout = 3600,
    softSeamCallout = 2200,
    actor = 'cli',
  } = {}
) {
  ensureRibbonSchema(db);
  const chDir = path.join(absSeries, chapter);
  const argv = [
    RIBBON_SLICER_PY,
    'slice',
    '--chapter-dir', chDir,
    '--gutter-std', String(gutterStd),
    '--gutter-grad', String(gutterGrad),
    '--min-gutter', String(minGutter),
    '--min-panel', String(minPanel),
    '--tall-callout', String(tallCallout),
    '--soft-seam-callout', String(softSeamCallout),
  ];

  const { stdout } = await execFileAsync('python', argv, { maxBuffer: 32 * 1024 * 1024 });
  const parsed = JSON.parse(stdout);
  if (!parsed?.ok) {
    throw new Error(parsed?.error || `Ribbon slice failed for ${chapter}`);
  }

  const s = parsed.summary;
  const now = new Date().toISOString();
  const manifestRel = `${chapter}/01_ribbon_panels/ribbon_manifest.json`;

  db.prepare(`
    INSERT INTO ribbon_runs (
      chapter, status, modal_width_px, total_source_files, story_page_count,
      quarantined_page_count, total_story_height_px, panel_count, seam_bridged_count,
      sliver_count, tall_count, ribbon_accounted_ratio, unaccounted_height_px,
      manifest_rel, legacy_comparison_json, ran_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chapter) DO UPDATE SET
      status=excluded.status,
      modal_width_px=excluded.modal_width_px,
      total_source_files=excluded.total_source_files,
      story_page_count=excluded.story_page_count,
      quarantined_page_count=excluded.quarantined_page_count,
      total_story_height_px=excluded.total_story_height_px,
      panel_count=excluded.panel_count,
      seam_bridged_count=excluded.seam_bridged_count,
      sliver_count=excluded.sliver_count,
      tall_count=excluded.tall_count,
      ribbon_accounted_ratio=excluded.ribbon_accounted_ratio,
      unaccounted_height_px=excluded.unaccounted_height_px,
      manifest_rel=excluded.manifest_rel,
      legacy_comparison_json=excluded.legacy_comparison_json,
      ran_at=excluded.ran_at
  `).run(
    chapter,
    s.unaccounted_height_px === 0 ? 'COMPLETE' : 'PARTIAL',
    s.modal_width_px,
    s.total_source_files,
    s.story_page_count,
    s.quarantined_page_count,
    s.total_story_height_px,
    s.panel_count,
    s.seam_bridged_panel_count,
    s.sliver_count,
    s.tall_panel_count,
    s.ribbon_accounted_ratio,
    s.unaccounted_height_px,
    manifestRel,
    parsed.legacy_comparison ? JSON.stringify(parsed.legacy_comparison) : null,
    now
  );

  // Replace previous open callouts for this chapter so re-running stays clean & idempotent
  db.prepare("DELETE FROM anomaly_callouts WHERE chapter = ? AND status = 'open'").run(chapter);
  const insCallout = db.prepare(`
    INSERT INTO anomaly_callouts (
      chapter, panel_key, panel_id, callout_type, severity, source_file,
      y_local, message, suggested_action, metrics_json, status, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)
  `);

  for (const c of parsed.callouts || []) {
    const panelKey = c.panel_id ? `ribbon:${chapter}:${c.panel_id}` : null;
    insCallout.run(
      chapter,
      panelKey,
      c.panel_id || null,
      c.callout_type,
      c.severity || 'warn',
      c.source_file || null,
      c.y_local != null ? Number(c.y_local) : null,
      c.message,
      c.suggested_action || '',
      JSON.stringify(c.metrics || {}),
      now
    );
  }

  const ev = appendEvent(db, {
    chapter,
    eventType: 'ribbon.sliced',
    actor,
    payload: {
      panel_count: s.panel_count,
      modal_width_px: s.modal_width_px,
      seam_bridged: s.seam_bridged_panel_count,
      quarantined_pages: s.quarantined_page_count,
      sliver_count: s.sliver_count,
      callout_count: (parsed.callouts || []).length,
      unaccounted_height_px: s.unaccounted_height_px,
    },
  });

  return {
    ok: true,
    chapter,
    summary: s,
    legacy_comparison: parsed.legacy_comparison,
    callout_count: (parsed.callouts || []).length,
    manifest_rel: manifestRel,
    event: ev,
  };
}

export async function runRibbonBatchConcurrent(db, absSeries, chapters, opts = {}) {
  const concurrency = Math.max(1, Math.min(8, Number(opts.concurrency) || 4));
  const queue = [...chapters];
  const results = [];

  async function worker() {
    while (queue.length > 0) {
      const ch = queue.shift();
      try {
        results.push(await runRibbonChapter(db, absSeries, ch, opts));
      } catch (err) {
        results.push({ ok: false, chapter: ch, error: String(err?.message || err) });
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
  results.sort((a, b) => String(a.chapter).localeCompare(String(b.chapter), undefined, { numeric: true }));
  return results;
}

export function listRibbonRuns(db) {
  ensureRibbonSchema(db);
  const rows = db.prepare('SELECT * FROM ribbon_runs ORDER BY chapter ASC').all();
  return rows.map((r) => ({
    ...r,
    legacy_comparison: r.legacy_comparison_json ? safeJsonParse(r.legacy_comparison_json, null) : null,
  }));
}

export function listCallouts(db, { chapter = null, status = null, severity = null, limit = 200 } = {}) {
  ensureRibbonSchema(db);
  const clauses = [];
  const params = [];
  if (chapter) { clauses.push('chapter = ?'); params.push(chapter); }
  if (status && status !== 'all') { clauses.push('status = ?'); params.push(status); }
  if (severity) { clauses.push('severity = ?'); params.push(severity); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
  const rows = db.prepare(`SELECT * FROM anomaly_callouts ${where} ORDER BY id ASC LIMIT ?`).all(...params, safeLimit);
  return rows.map((r) => ({
    id: r.id,
    chapter: r.chapter,
    panel_key: r.panel_key,
    panel_id: r.panel_id,
    callout_type: r.callout_type,
    severity: r.severity,
    source_file: r.source_file,
    y_local: r.y_local,
    message: r.message,
    suggested_action: r.suggested_action,
    metrics: safeJsonParse(r.metrics_json, {}),
    status: r.status,
    resolution_note: r.resolution_note,
    resolved_by: r.resolved_by,
    created_at: r.created_at,
    resolved_at: r.resolved_at,
  }));
}

export function resolveCallout(db, id, { status = 'resolved', resolution = '', actor = 'cli' } = {}) {
  ensureRibbonSchema(db);
  if (!['resolved', 'dismissed', 'open'].includes(status)) {
    throw new Error(`Invalid callout status: ${status}`);
  }
  const existing = db.prepare('SELECT * FROM anomaly_callouts WHERE id = ?').get(Number(id));
  if (!existing) throw new Error(`Callout #${id} not found`);

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE anomaly_callouts
    SET status = ?, resolution_note = ?, resolved_by = ?, resolved_at = ?
    WHERE id = ?
  `).run(status, String(resolution || ''), actor, status === 'open' ? null : now, Number(id));

  const ev = appendEvent(db, {
    chapter: existing.chapter,
    itemKey: existing.panel_key || null,
    eventType: 'ribbon.callout_updated',
    actor,
    payload: { callout_id: Number(id), callout_type: existing.callout_type, status, resolution },
  });

  return { ok: true, id: Number(id), status, resolution, event: ev };
}

export async function readRibbonManifest(absSeries, chapter) {
  const p = path.join(absSeries, chapter, '01_ribbon_panels', 'ribbon_manifest.json');
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return null;
  }
}
