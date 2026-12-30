// Bulletproof resumable queue state machine.
//
// State flow:
//   QUEUED -> DOWNLOADING -> DOWNLOADED -> SLICE_GATED -> (INDEXED_PARTIAL ->) INDEXED_COMPLETE -> VERIFIED_LOCKED -> WIKI_PUBLISHED
//          \-> SLICE_GATED (for pre-staged seriesDir / local_dir)
//          \-> DOWNLOAD_FAILED / SLICE_FAILED / VALIDATION_FAILED (fail-closed; retry from here)
//
// Hard rule: NO chapter may enter VERIFIED_LOCKED without a validation proof carrying
// hard_errors === 0 and the verified ledger path. Failure runs persist exact
// failure_reasons + failing_events (and source.last_error) for clean resume.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureDir, readJsonStrict, writeJsonAtomic } from './fs-util.mjs';

export const S = {
  QUEUED: 'QUEUED',
  DOWNLOADING: 'DOWNLOADING',
  DOWNLOADED: 'DOWNLOADED',
  DOWNLOAD_FAILED: 'DOWNLOAD_FAILED',
  SLICE_FAILED: 'SLICE_FAILED',
  SLICE_GATED: 'SLICE_GATED',
  INDEXED_PARTIAL: 'INDEXED_PARTIAL',
  INDEXED_COMPLETE: 'INDEXED_COMPLETE',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  VERIFIED_LOCKED: 'VERIFIED_LOCKED',
  WIKI_PUBLISHED: 'WIKI_PUBLISHED',
};

// States from which mutating operations (re-slice, re-validate, re-drop) are refused.
export const LOCKED_STATES = new Set([S.VERIFIED_LOCKED, S.WIKI_PUBLISHED]);

export const FAILED_STATES = new Set([S.DOWNLOAD_FAILED, S.SLICE_FAILED, S.VALIDATION_FAILED]);

export const RUNNABLE_STATES = new Set([S.QUEUED, S.DOWNLOADING, S.DOWNLOADED]);

export const CHAPTER_NAME_RE = /^ch[a-z0-9][a-z0-9_-]*$/i;

export const DEFAULT_LOCK_STALE_MS = 30 * 60 * 1000;

const TRANSITIONS = {
  [S.QUEUED]: [S.QUEUED, S.DOWNLOADING, S.DOWNLOADED, S.DOWNLOAD_FAILED, S.SLICE_GATED, S.SLICE_FAILED],
  [S.DOWNLOADING]: [S.QUEUED, S.DOWNLOADING, S.DOWNLOADED, S.DOWNLOAD_FAILED, S.SLICE_GATED, S.SLICE_FAILED],
  [S.DOWNLOADED]: [S.QUEUED, S.DOWNLOADING, S.DOWNLOADED, S.SLICE_GATED, S.SLICE_FAILED],
  [S.DOWNLOAD_FAILED]: [S.QUEUED, S.DOWNLOADING, S.DOWNLOAD_FAILED],
  [S.SLICE_FAILED]: [S.QUEUED, S.DOWNLOADING, S.DOWNLOADED, S.SLICE_GATED, S.SLICE_FAILED],
  [S.SLICE_GATED]: [S.SLICE_GATED, S.SLICE_FAILED, S.INDEXED_PARTIAL, S.INDEXED_COMPLETE, S.VALIDATION_FAILED, S.VERIFIED_LOCKED],
  [S.INDEXED_PARTIAL]: [S.SLICE_GATED, S.SLICE_FAILED, S.INDEXED_PARTIAL, S.INDEXED_COMPLETE, S.VALIDATION_FAILED, S.VERIFIED_LOCKED],
  [S.INDEXED_COMPLETE]: [S.SLICE_GATED, S.SLICE_FAILED, S.INDEXED_PARTIAL, S.INDEXED_COMPLETE, S.VALIDATION_FAILED, S.VERIFIED_LOCKED],
  [S.VALIDATION_FAILED]: [S.QUEUED, S.SLICE_GATED, S.SLICE_FAILED, S.INDEXED_PARTIAL, S.INDEXED_COMPLETE, S.VALIDATION_FAILED, S.VERIFIED_LOCKED],
  [S.VERIFIED_LOCKED]: [S.VERIFIED_LOCKED, S.WIKI_PUBLISHED],
  [S.WIKI_PUBLISHED]: [S.WIKI_PUBLISHED],
};

export class QueueError extends Error {
  constructor(message) {
    super(message);
    this.name = 'QueueError';
    this.exitCode = 2;
  }
}

export function queuePath(outDir) {
  return path.join(outDir, 'queue_state.json');
}

export function queueLockPath(outDir) {
  return path.join(outDir, 'queue.lock');
}

export function chapterDir(outDir, chapter) {
  return path.join(outDir, 'chapters', chapter);
}

export function assertTransition(from, to) {
  const allowed = TRANSITIONS[from];
  if (!allowed) throw new QueueError(`unknown chapter state "${from}"`);
  if (!allowed.includes(to)) {
    throw new QueueError(`illegal transition ${from} -> ${to} (allowed from ${from}: ${allowed.join(', ')})`);
  }
  return true;
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function readLockInfo(lockPath) {
  try {
    const text = await fsp.readFile(lockPath, 'utf8');
    return { exists: true, data: JSON.parse(text), parseError: false };
  } catch (err) {
    if (err?.code === 'ENOENT') return { exists: false, data: null, parseError: false };
    return { exists: true, data: null, parseError: true };
  }
}

export async function acquireQueueLock(outDir, opts = {}) {
  const staleMs = Number.isFinite(opts.staleMs) && opts.staleMs >= 0 ? opts.staleMs : DEFAULT_LOCK_STALE_MS;
  const lockPath = queueLockPath(outDir);
  await ensureDir(outDir);

  const host = os.hostname();
  const now = new Date().toISOString();
  const payload = {
    pid: process.pid,
    started_at: now,
    heartbeat_at: now,
    host,
    token: randomUUID(),
  };

  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await fsp.writeFile(lockPath, `${JSON.stringify(payload, null, 2)}\n`, { flag: 'wx', encoding: 'utf8' });
      return { path: lockPath, ...payload };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;

      let info = await readLockInfo(lockPath);
      if (!info.exists) continue;
      if (info.parseError) {
        // Brief pause in case a racing creator just created the file and is flushing bytes.
        await new Promise((r) => setTimeout(r, 50));
        info = await readLockInfo(lockPath);
        if (!info.exists) continue;
      }

      let stale = false;
      let staleReason = '';
      if (info.parseError || !info.data || typeof info.data !== 'object') {
        const st = await fsp.stat(lockPath).catch(() => null);
        if (!st) continue;
        const age = Date.now() - st.mtimeMs;
        if (age >= Math.min(staleMs, 5000)) {
          stale = true;
          staleReason = 'corrupt lockfile';
        } else {
          throw new QueueError(`queue lock is currently being initialized (${lockPath})`);
        }
      } else {
        const existing = info.data;
        const startedMs = Date.parse(existing.heartbeat_at ?? existing.started_at);
        const ageMs = Number.isFinite(startedMs) ? Date.now() - startedMs : Infinity;
        const sameHost = !existing.host || existing.host === host;
        const pidAlive = sameHost ? isPidAlive(existing.pid) : true;

        if (!pidAlive) {
          stale = true;
          staleReason = `dead pid ${existing.pid}`;
        } else if (ageMs >= staleMs) {
          stale = true;
          staleReason = `expired age ${Math.round(ageMs / 1000)}s >= ${Math.round(staleMs / 1000)}s`;
        } else {
          throw new QueueError(
            `queue is locked by pid ${existing.pid} on ${existing.host ?? 'unknown'} since ${existing.started_at} (${lockPath})`,
          );
        }
      }

      if (stale) {
        await fsp.rm(lockPath, { force: true }).catch(() => {});
        continue;
      }
      throw new QueueError(`queue is locked (${lockPath}): ${staleReason}`);
    }
  }
  throw new QueueError(`failed to acquire queue lock at ${lockPath} after contention retries`);
}

export async function releaseQueueLock(outDir, lock) {
  if (!lock) return;
  const lockPath = lock.path ?? queueLockPath(outDir);
  const info = await readLockInfo(lockPath);
  if (!info.exists) return;
  if (info.data && lock.token && info.data.token && info.data.token !== lock.token) {
    return; // Never delete a lock reclaimed by another process.
  }
  await fsp.rm(lockPath, { force: true }).catch(() => {});
}

export async function assertQueueLockOwned(outDir, lock) {
  if (!lock || !lock.token) {
    throw new QueueError('queue lock fencing failed: missing lock token');
  }
  const lockPath = lock.path ?? queueLockPath(outDir);
  const info = await readLockInfo(lockPath);
  if (!info.exists || info.parseError || !info.data || info.data.token !== lock.token) {
    throw new QueueError(`queue lock fencing failed: lock at ${lockPath} is missing or owned by another process`);
  }
  return info.data;
}

export async function refreshQueueLock(outDir, lock) {
  const existing = await assertQueueLockOwned(outDir, lock);
  const lockPath = lock.path ?? queueLockPath(outDir);
  const updated = { ...existing, heartbeat_at: new Date().toISOString() };
  await writeJsonAtomic(lockPath, updated);
  return updated;
}

export async function withQueueLock(outDir, fn, opts = {}) {
  const lock = await acquireQueueLock(outDir, opts);
  try {
    return await fn(lock);
  } finally {
    await releaseQueueLock(outDir, lock);
  }
}

export async function initQueue({ seriesDir, outDir, chapters, lockOpts } = {}) {
  if (!Array.isArray(chapters) || chapters.length === 0) {
    throw new QueueError('queue init needs at least one chapter');
  }
  const bad = chapters.filter((c) => !CHAPTER_NAME_RE.test(c));
  if (bad.length) throw new QueueError(`invalid chapter name(s): ${bad.join(', ')} (expected chNNN style, e.g. ch115)`);
  const dup = chapters.filter((c, i) => chapters.indexOf(c) !== i);
  if (dup.length) throw new QueueError(`duplicate chapters in --chapters: ${[...new Set(dup)].join(', ')}`);

  return withQueueLock(outDir, async (lock) => {
    const p = queuePath(outDir);
    if (fs.existsSync(p)) throw new QueueError(`queue already initialized at ${p} — refusing to clobber it`);

    const now = new Date().toISOString();
    const queue = {
      schema: 'stage0-queue/1',
      created_at: now,
      updated_at: now,
      series_dir: seriesDir != null ? String(seriesDir) : null,
      out_dir: String(outDir),
      chapters: {},
    };
    for (const c of chapters) {
      queue.chapters[c] = {
        state: S.QUEUED,
        history: [{ at: now, from: null, to: S.QUEUED, reason: 'queue init' }],
        failure_reasons: [],
        failing_events: {},
        proof: null,
      };
    }
    await assertQueueLockOwned(outDir, lock);
    await writeJsonAtomic(p, queue);
    return queue;
  }, lockOpts);
}

export async function loadQueue(outDir) {
  return readJsonStrict(queuePath(outDir));
}

export async function loadOrCreateQueue({ seriesDir = null, outDir }) {
  const p = queuePath(outDir);
  if (fs.existsSync(p)) {
    const q = readJsonStrict(p);
    if (seriesDir != null && !q.series_dir) {
      q.series_dir = String(seriesDir);
    }
    return q;
  }
  const now = new Date().toISOString();
  return {
    schema: 'stage0-queue/1',
    created_at: now,
    updated_at: now,
    series_dir: seriesDir != null ? String(seriesDir) : null,
    out_dir: String(outDir),
    chapters: {},
  };
}

export async function saveQueue(outDir, queue, opts = {}) {
  if (opts.lock) {
    await assertQueueLockOwned(outDir, opts.lock);
  }
  queue.updated_at = new Date().toISOString();
  await writeJsonAtomic(queuePath(outDir), queue);
  return queue;
}

export function getChapter(queue, chapter) {
  const st = queue.chapters?.[chapter];
  if (!st) throw new QueueError(`chapter "${chapter}" is not in the queue (run: queue init --chapters ${chapter})`);
  return st;
}

async function applyChapterState(outDir, chapter, to, opts, lock) {
  await assertQueueLockOwned(outDir, lock);
  const queue = await loadQueue(outDir);
  const st = getChapter(queue, chapter);
  const from = st.state;
  assertTransition(from, to);

  // Leaving a failed state for a non-failed state clears failure bookkeeping unless explicitly kept.
  if (FAILED_STATES.has(from) && !FAILED_STATES.has(to) && !opts.keepFailureReasons) {
    st.failure_reasons = [];
    st.failing_events = {};
  }

  if (to === S.VERIFIED_LOCKED && from !== S.VERIFIED_LOCKED) {
    const proof = opts.proof;
    if (!proof || typeof proof !== 'object') {
      throw new QueueError(`refusing VERIFIED_LOCKED for ${chapter}: no validation proof supplied`);
    }
    if (proof.hard_errors !== 0) {
      throw new QueueError(`refusing VERIFIED_LOCKED for ${chapter}: proof.hard_errors must be exactly 0, got ${proof.hard_errors}`);
    }
    if (!proof.ledger_path) {
      throw new QueueError(`refusing VERIFIED_LOCKED for ${chapter}: proof.ledger_path missing`);
    }
    const ledgerAbs = path.resolve(String(outDir), String(proof.ledger_path));
    if (!fs.existsSync(ledgerAbs)) {
      throw new QueueError(`refusing VERIFIED_LOCKED for ${chapter}: proof.ledger_path does not exist on disk: ${proof.ledger_path}`);
    }
    st.proof = proof;
  }

  if (opts.failureReasons || opts.failingEvents) {
    st.failure_reasons = opts.failureReasons ?? [];
    st.failing_events = opts.failingEvents ?? {};
  }

  if (opts.sourcePatch && typeof opts.sourcePatch === 'object') {
    st.source = { ...(st.source ?? {}), ...opts.sourcePatch };
  }

  if (opts.errorHistoryEntry) {
    st.error_history = st.error_history ?? [];
    st.error_history.push(opts.errorHistoryEntry);
  }

  st.state = to;
  st.history.push({ at: new Date().toISOString(), from, to, reason: opts.reason ?? null });
  await saveQueue(outDir, queue, { lock });
  return queue;
}

export async function setChapterState(outDir, chapter, to, opts = {}) {
  if (opts.lock) {
    return applyChapterState(outDir, chapter, to, opts, opts.lock);
  }
  return withQueueLock(outDir, (lock) => applyChapterState(outDir, chapter, to, opts, lock), opts.lockOpts);
}

export async function dropChapters(outDir, { seriesDir = null, items, lockOpts } = {}) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new QueueError('queue drop needs at least one URL, local path, or list entry');
  }
  return withQueueLock(outDir, async (lock) => {
    const queue = await loadOrCreateQueue({ seriesDir, outDir });
    const now = new Date().toISOString();
    const added = [];
    const skippedExisting = [];
    const skippedLocked = [];

    for (const item of items) {
      const ch = String(item.chapter ?? '').trim();
      if (!CHAPTER_NAME_RE.test(ch)) {
        throw new QueueError(`invalid derived chapter name "${ch}" for input "${item.input}"`);
      }
      const existing = queue.chapters[ch];
      if (existing) {
        if (LOCKED_STATES.has(existing.state)) {
          skippedLocked.push({ chapter: ch, state: existing.state, input: item.input });
        } else {
          skippedExisting.push({ chapter: ch, state: existing.state, input: item.input });
        }
        continue;
      }
      queue.chapters[ch] = {
        state: S.QUEUED,
        source: {
          kind: item.kind,
          input: item.input,
          retries: 0,
          attempts: 0,
          last_error: null,
          downloaded_pages: 0,
          raw_dir: null,
        },
        history: [{ at: now, from: null, to: S.QUEUED, reason: `queue drop (${item.kind}: ${item.input})` }],
        failure_reasons: [],
        failing_events: {},
        proof: null,
      };
      added.push({ chapter: ch, kind: item.kind, input: item.input });
    }

    await saveQueue(outDir, queue, { lock });
    return { queue, added, skippedExisting, skippedLocked };
  }, lockOpts);
}

export async function retryFailedChapters(outDir, { chapters = null, lockOpts } = {}) {
  return withQueueLock(outDir, async (lock) => {
    const queue = await loadQueue(outDir);
    const filter = chapters && chapters.length ? new Set(chapters) : null;
    const now = new Date().toISOString();
    const reset = [];
    const skipped = [];

    for (const [ch, st] of Object.entries(queue.chapters)) {
      if (filter && !filter.has(ch)) continue;
      if (LOCKED_STATES.has(st.state) || !FAILED_STATES.has(st.state)) {
        skipped.push({ chapter: ch, state: st.state });
        continue;
      }
      const prev = st.state;
      assertTransition(prev, S.QUEUED);

      st.error_history = st.error_history ?? [];
      st.error_history.push({
        at: now,
        from_state: prev,
        last_error: st.source?.last_error ?? null,
        failure_reasons: [...(st.failure_reasons ?? [])],
        attempts: st.source?.attempts ?? null,
      });

      if (prev === S.VALIDATION_FAILED) {
        st.failure_reasons = [];
        st.failing_events = {};
      } else {
        st.failure_reasons = [];
      }
      if (st.source && typeof st.source === 'object') {
        st.source.last_error = null;
      }

      st.state = S.QUEUED;
      st.history.push({
        at: now,
        from: prev,
        to: S.QUEUED,
        reason: `retry-failed reset from ${prev}`,
      });
      reset.push({ chapter: ch, from: prev, to: S.QUEUED });
    }

    if (reset.length > 0) {
      await saveQueue(outDir, queue, { lock });
    }
    return { queue, reset, skipped };
  }, lockOpts);
}
