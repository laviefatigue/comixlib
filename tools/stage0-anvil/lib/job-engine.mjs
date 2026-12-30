/**
 * job-engine.mjs
 *
 * Lightweight, zero-dependency SQLite-backed job & save-receipt engine
 * scoped per series/chapter/panel so actions are always observable,
 * non-overlapping, and backed by durable proof-of-save receipts.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function ensureJobSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS action_jobs (
      job_id       TEXT PRIMARY KEY,
      series       TEXT NOT NULL,
      scope_type   TEXT NOT NULL,
      scope_id     TEXT NOT NULL,
      action_type  TEXT NOT NULL,
      label        TEXT NOT NULL,
      status       TEXT NOT NULL,
      progress_pct INTEGER NOT NULL DEFAULT 0,
      step_label   TEXT NOT NULL DEFAULT '',
      log_json     TEXT NOT NULL DEFAULT '[]',
      result_json  TEXT NOT NULL DEFAULT '{}',
      error_msg    TEXT NOT NULL DEFAULT '',
      event_id     INTEGER,
      actor        TEXT NOT NULL DEFAULT 'ui',
      started_at   TEXT NOT NULL,
      finished_at  TEXT,
      duration_ms  INTEGER
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_started ON action_jobs(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_scope ON action_jobs(scope_type, scope_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON action_jobs(status, started_at DESC);
  `);

  // Recover any stale 'running' jobs left behind by a hard crash/kill on previous run
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE action_jobs
    SET status = 'failed',
        error_msg = CASE WHEN error_msg = '' THEN 'Interrupted by server restart' ELSE error_msg END,
        finished_at = COALESCE(finished_at, ?)
    WHERE status IN ('running', 'queued')
  `).run(now);
}

function safeJsonParse(str, fallback) {
  try {
    return str ? JSON.parse(str) : fallback;
  } catch {
    return fallback;
  }
}

function formatJobRow(r) {
  if (!r) return null;
  return {
    job_id: r.job_id,
    series: r.series,
    scope_type: r.scope_type,
    scope_id: r.scope_id,
    action_type: r.action_type,
    label: r.label,
    status: r.status,
    progress_pct: Number(r.progress_pct || 0),
    step_label: r.step_label || '',
    logs: safeJsonParse(r.log_json, []),
    result: safeJsonParse(r.result_json, {}),
    error_msg: r.error_msg || '',
    event_id: r.event_id ?? null,
    actor: r.actor || 'ui',
    started_at: r.started_at,
    finished_at: r.finished_at || null,
    duration_ms: r.duration_ms ?? null,
  };
}

export class ScopeBusyError extends Error {
  constructor(message, { scopeKey, activeJob } = {}) {
    super(message);
    this.name = 'ScopeBusyError';
    this.statusCode = 409;
    this.code = 'SCOPE_BUSY';
    this.scopeKey = scopeKey || '';
    this.activeJob = activeJob || null;
  }
}

export function createJobEngine({ db, dbPath, seriesSlug }) {
  ensureJobSchema(db);

  const activeByScope = new Map(); // scopeKey -> job summary (includes affected_keys, affected_chapters)
  const sseClients = new Set();

  function deriveAffectedScope(scopeType, scopeId, meta = {}) {
    const keys = new Set(Array.isArray(meta.affectedKeys) ? meta.affectedKeys.filter(Boolean).map(String) : []);
    const chs = new Set(Array.isArray(meta.affectedChapters) ? meta.affectedChapters.filter(Boolean).map(String) : []);
    if (scopeType === 'panel' && scopeId && scopeId !== '*' && !scopeId.startsWith('batch:')) {
      keys.add(scopeId);
    }
    if (scopeType === 'chapter' && scopeId && scopeId !== '*') {
      chs.add(scopeId);
    }
    // Extract chapter slug from canonical panel keys like "ribbon:ch117:RIBBON_P0040"
    for (const k of keys) {
      const m = String(k).match(/^(?:ribbon|panel|split):([^:]+):/i);
      if (m && m[1]) chs.add(m[1]);
    }
    return {
      affected_keys: [...keys],
      affected_chapters: [...chs],
      locks_chapter: Boolean(meta.locksChapter ?? (scopeType === 'chapter' && keys.size === 0)),
    };
  }

  function findConflictingActiveJob({ scopeKey, scopeType, scopeId, affected_keys, affected_chapters, locks_chapter, readOnly }) {
    if (activeByScope.has(scopeKey)) return activeByScope.get(scopeKey);
    const keySet = new Set(affected_keys);
    const chSet = new Set(affected_chapters);
    for (const running of activeByScope.values()) {
      // Exact key overlap ALWAYS conflicts (even read-only scan vs mutation on same panel)
      if (running.affected_keys?.length && keySet.size) {
        if (running.affected_keys.some((k) => keySet.has(k))) return running;
      }
      if (readOnly || running.read_only) continue;
      // Chapter-wide mutating job conflicts with any panel/chapter mutation inside that chapter
      if (running.locks_chapter && running.affected_chapters?.length && chSet.size) {
        if (running.affected_chapters.some((c) => chSet.has(c))) return running;
      }
      if (locks_chapter && chSet.size && running.affected_chapters?.length) {
        if (running.affected_chapters.some((c) => chSet.has(c))) return running;
      }
      // Series-wide pipeline/wiki mutation conflicts with same scopeId
      if (scopeType === 'series' && running.scope_type === 'series' && scopeId === running.scope_id) {
        return running;
      }
    }
    return null;
  }

  function decorateJob(job, extra) {
    if (!job) return job;
    return {
      ...job,
      affected_keys: extra.affected_keys,
      affected_chapters: extra.affected_chapters,
      locks_chapter: extra.locks_chapter,
    };
  }

  function broadcast(eventName, payload) {
    if (sseClients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(frame);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function getLatestEventMeta() {
    try {
      const row = db.prepare('SELECT id, ts FROM events ORDER BY id DESC LIMIT 1').get();
      const countRow = db.prepare('SELECT COUNT(*) AS n FROM events').get();
      return {
        last_event_id: row ? Number(row.id) : 0,
        last_event_at: row ? row.ts : null,
        total_events: Number(countRow?.n || 0),
      };
    } catch {
      return { last_event_id: 0, last_event_at: null, total_events: 0 };
    }
  }

  function listJobs({ limit = 50, scopeId = null, scopeType = null, status = null } = {}) {
    const clauses = [];
    const params = [];
    if (scopeId) {
      clauses.push('scope_id = ?');
      params.push(String(scopeId));
    }
    if (scopeType) {
      clauses.push('scope_type = ?');
      params.push(String(scopeType));
    }
    if (status) {
      clauses.push('status = ?');
      params.push(String(status));
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = db.prepare(`
      SELECT * FROM action_jobs
      ${where}
      ORDER BY CASE WHEN status = 'running' THEN 0 WHEN status = 'queued' THEN 1 ELSE 2 END, started_at DESC
      LIMIT ?
    `).all(...params, Math.max(1, Math.min(200, Number(limit) || 50)));
    return rows.map(formatJobRow);
  }

  function getJob(jobId) {
    const row = db.prepare('SELECT * FROM action_jobs WHERE job_id = ?').get(String(jobId));
    return formatJobRow(row);
  }

  function getStorageStatus() {
    let dbBytes = 0;
    let walBytes = 0;
    try {
      if (dbPath && fs.existsSync(dbPath)) dbBytes = fs.statSync(dbPath).size;
      if (dbPath && fs.existsSync(dbPath + '-wal')) walBytes = fs.statSync(dbPath + '-wal').size;
    } catch {}
    let journalMode = 'wal';
    try {
      const r = db.prepare('PRAGMA journal_mode').get();
      journalMode = r ? Object.values(r)[0] : 'wal';
    } catch {}
    const ev = getLatestEventMeta();
    const jobCountRow = db.prepare('SELECT COUNT(*) AS n FROM action_jobs').get();
    return {
      series: seriesSlug,
      db_path: dbPath,
      db_file: dbPath ? path.basename(dbPath) : 'comix_events.db',
      db_bytes: dbBytes,
      wal_bytes: walBytes,
      journal_mode: String(journalMode || 'wal').toUpperCase(),
      total_events: ev.total_events,
      last_event_id: ev.last_event_id,
      last_event_at: ev.last_event_at,
      total_jobs: Number(jobCountRow?.n || 0),
      active_jobs: Array.from(activeByScope.values()),
    };
  }

  function beginJobRecord(meta) {
    const scopeType = String(meta.scopeType || 'series');
    const scopeId = String(meta.scopeId || '*');
    const actionType = String(meta.actionType || 'action');
    const label = String(meta.label || actionType);
    const actor = String(meta.actor || 'ui');
    const readOnly = Boolean(meta.readOnly);
    const scopeKey = `${seriesSlug}::${scopeType}::${scopeId}`;
    const scopeMeta = deriveAffectedScope(scopeType, scopeId, meta);

    const conflict = findConflictingActiveJob({
      scopeKey,
      scopeType,
      scopeId,
      ...scopeMeta,
      readOnly,
    });
    if (conflict) {
      throw new ScopeBusyError(
        `Temporarily locked: "${conflict.label}" is currently running on this panel/chapter.`,
        { scopeKey, activeJob: conflict },
      );
    }

    const jobId = `job_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
    const startedAtMs = Date.now();
    const startedAt = new Date(startedAtMs).toISOString();
    const logs = [{ ts: startedAt, msg: `Started: ${label}` }];

    db.prepare(`
      INSERT INTO action_jobs (
        job_id, series, scope_type, scope_id, action_type, label,
        status, progress_pct, step_label, log_json, result_json, error_msg,
        actor, started_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'running', 5, ?, ?, '{}', '', ?, ?)
    `).run(
      jobId, seriesSlug, scopeType, scopeId, actionType, label,
      'Starting…', JSON.stringify(logs), actor, startedAt,
    );

    const activeSnapshot = {
      job_id: jobId,
      series: seriesSlug,
      scope_type: scopeType,
      scope_id: scopeId,
      action_type: actionType,
      label,
      status: 'running',
      progress_pct: 5,
      step_label: 'Starting…',
      started_at: startedAt,
      affected_keys: scopeMeta.affected_keys,
      affected_chapters: scopeMeta.affected_chapters,
      locks_chapter: scopeMeta.locks_chapter,
      read_only: readOnly,
    };
    activeByScope.set(scopeKey, activeSnapshot);
    const initialJob = decorateJob(getJob(jobId), scopeMeta);
    broadcast('job', { type: 'started', job: initialJob, storage: getStorageStatus() });

    const ctx = {
      jobId,
      step(stepLabel, pct = null) {
        const ts = new Date().toISOString();
        const msg = String(stepLabel || '').trim();
        if (msg) logs.push({ ts, msg });
        const nextPct = pct !== null ? Math.max(0, Math.min(99, Number(pct))) : activeSnapshot.progress_pct;
        activeSnapshot.progress_pct = nextPct;
        activeSnapshot.step_label = msg;
        db.prepare(`
          UPDATE action_jobs
          SET step_label = ?, progress_pct = ?, log_json = ?
          WHERE job_id = ?
        `).run(msg, nextPct, JSON.stringify(logs), jobId);
        broadcast('job', { type: 'progress', job: decorateJob(getJob(jobId), scopeMeta) });
      },
      log(msg) {
        const ts = new Date().toISOString();
        const text = String(msg || '').trim();
        if (!text) return;
        logs.push({ ts, msg: text });
        db.prepare('UPDATE action_jobs SET log_json = ? WHERE job_id = ?').run(JSON.stringify(logs), jobId);
        broadcast('job', { type: 'progress', job: decorateJob(getJob(jobId), scopeMeta) });
      },
    };

    return {
      jobId,
      scopeType,
      scopeId,
      actionType,
      label,
      scopeKey,
      scopeMeta,
      startedAtMs,
      logs,
      initialJob,
      ctx,
    };
  }

  async function executeJobRecord(rec, workFn, { catalogChanged = true } = {}) {
    const { jobId, scopeType, scopeId, actionType, label, scopeKey, scopeMeta, startedAtMs, logs, ctx } = rec;
    try {
      const workOut = await workFn(ctx);
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const durationMs = Math.max(1, finishedAtMs - startedAtMs);
      const ev = getLatestEventMeta();
      const summary = (workOut && typeof workOut === 'object' && workOut._summary)
        ? String(workOut._summary)
        : `${label} complete`;
      const cleanResult = (workOut && typeof workOut === 'object' && workOut._jobResult !== undefined)
        ? workOut._jobResult
        : { ok: true, summary };

      logs.push({ ts: finishedAt, msg: `Done (${durationMs}ms): ${summary}` });

      db.prepare(`
        UPDATE action_jobs
        SET status = 'succeeded',
            progress_pct = 100,
            step_label = ?,
            log_json = ?,
            result_json = ?,
            event_id = ?,
            finished_at = ?,
            duration_ms = ?
        WHERE job_id = ?
      `).run(
        summary,
        JSON.stringify(logs),
        JSON.stringify(cleanResult),
        ev.last_event_id,
        finishedAt,
        durationMs,
        jobId,
      );

      activeByScope.delete(scopeKey);
      const finishedJob = decorateJob(getJob(jobId), scopeMeta);
      broadcast('job', {
        type: 'succeeded',
        catalog_changed: Boolean(catalogChanged),
        job: finishedJob,
        storage: getStorageStatus(),
      });

      const receipt = {
        job_id: jobId,
        series: seriesSlug,
        scope_type: scopeType,
        scope_id: scopeId,
        action_type: actionType,
        label,
        summary,
        event_id: ev.last_event_id,
        saved_at: finishedAt,
        duration_ms: durationMs,
        db_file: dbPath ? path.basename(dbPath) : 'comix_events.db',
      };

      return { job: finishedJob, receipt, result: workOut };
    } catch (err) {
      const finishedAtMs = Date.now();
      const finishedAt = new Date(finishedAtMs).toISOString();
      const durationMs = Math.max(1, finishedAtMs - startedAtMs);
      const errMsg = String(err?.message || err || 'Unknown error');
      logs.push({ ts: finishedAt, msg: `Failed (${durationMs}ms): ${errMsg}` });

      db.prepare(`
        UPDATE action_jobs
        SET status = 'failed',
            step_label = 'Failed',
            log_json = ?,
            error_msg = ?,
            finished_at = ?,
            duration_ms = ?
        WHERE job_id = ?
      `).run(
        JSON.stringify(logs),
        errMsg,
        finishedAt,
        durationMs,
        jobId,
      );

      activeByScope.delete(scopeKey);
      const failedJob = decorateJob(getJob(jobId), scopeMeta);
      broadcast('job', { type: 'failed', job: failedJob, storage: getStorageStatus() });
      if (err && typeof err === 'object') {
        err.job = failedJob;
      }
      throw err;
    }
  }

  async function runJob(meta, workFn) {
    const rec = beginJobRecord(meta);
    return executeJobRecord(rec, workFn, { catalogChanged: meta.catalogChanged !== false });
  }

  function startBackgroundJob(meta, workFn) {
    const rec = beginJobRecord(meta);
    const promise = new Promise((resolve) => {
      setImmediate(async () => {
        try {
          const out = await executeJobRecord(rec, workFn, { catalogChanged: meta.catalogChanged !== false });
          resolve({ ok: true, ...out });
        } catch (err) {
          resolve({ ok: false, error: err?.message || String(err), job: err?.job || getJob(rec.jobId) });
        }
      });
    });
    return { job: rec.initialJob, done: promise };
  }

  function subscribeSse(req, res) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    });
    sseClients.add(res);
    const snapshot = {
      type: 'snapshot',
      series: seriesSlug,
      jobs: listJobs({ limit: 40 }),
      storage: getStorageStatus(),
    };
    res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot)}\n\n`);

    const timer = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        clearInterval(timer);
        sseClients.delete(res);
      }
    }, 20000);

    req.on('close', () => {
      clearInterval(timer);
      sseClients.delete(res);
    });
  }

  function close() {
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    sseClients.clear();
  }

  return {
    runJob,
    startBackgroundJob,
    listJobs,
    getJob,
    getStorageStatus,
    subscribeSse,
    close,
  };
}
