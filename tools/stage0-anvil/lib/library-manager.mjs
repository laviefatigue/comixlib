/**
 * library-manager.mjs
 *
 * Multi-series local storage manager for ComixLibrary.
 * Every manga/story lives in its own isolated folder under <libraryDir>/<slug>/
 * with its own SQLite WAL database (comix_events.db), source pages, ribbon panels,
 * working crops, Dialogue Wiki (wiki/), and Objective Scene Atlas (scene_wiki/).
 *
 * Adding a new series or ingesting chapters ch001..ch114 is strictly scoped to
 * (seriesSlug, chapter) and never overlaps or mutates other stories or chapters.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { openSeriesDb, appendEvent } from './series-db.mjs';
import { createJobEngine } from './job-engine.mjs';
import { runRibbonChapter } from './ribbon-db.mjs';
import { extractHtmlImageUrls, extractManifestImages, detectImageType } from './ingest.mjs';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const CHAPTER_DIR_RE = /^ch\d+$/i;
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8';

export function sanitizeSeriesSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned || cleaned.startsWith('.') || cleaned.startsWith('_')) {
    throw Object.assign(
      new Error('Series slug must start with a letter or number and contain only letters, digits, "_", "-", or "."'),
      { statusCode: 400 },
    );
  }
  if (cleaned.includes('..') || cleaned.includes('/') || cleaned.includes('\\')) {
    throw Object.assign(new Error('Invalid series slug'), { statusCode: 400 });
  }
  return cleaned;
}

export function normalizeChapterName(raw) {
  const s = String(raw || '').trim();
  if (!s) {
    throw Object.assign(new Error('Chapter name is required (e.g. ch001, ch114)'), { statusCode: 400 });
  }
  const numOnly = s.match(/^(\d{1,5})$/);
  if (numOnly) {
    return 'ch' + numOnly[1].padStart(3, '0');
  }
  const chMatch = s.match(/^ch(\d{1,5})$/i);
  if (chMatch) {
    return 'ch' + chMatch[1].padStart(3, '0');
  }
  throw Object.assign(
    new Error(`Invalid chapter name "${s}". Use format like ch001, ch114, or 114.`),
    { statusCode: 400 },
  );
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function listChapterDirs(seriesDir) {
  try {
    const entries = await fsp.readdir(seriesDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && CHAPTER_DIR_RE.test(e.name))
      .map((e) => e.name)
      .sort(naturalCompare);
  } catch {
    return [];
  }
}

export function createLibraryManager({ libraryDir = null, defaultSeriesDir }) {
  const absDefault = path.resolve(defaultSeriesDir);
  const absLibrary = libraryDir ? path.resolve(libraryDir) : path.dirname(absDefault);
  const defaultSlug = path.basename(absDefault);
  const contexts = new Map(); // slug -> { slug, absSeries, db, dbPath, jobEngine }

  function resolveSeriesPath(slug) {
    const targetSlug = slug ? sanitizeSeriesSlug(slug) : defaultSlug;
    if (targetSlug === defaultSlug) {
      return { slug: defaultSlug, absSeries: absDefault };
    }
    const candidate = path.resolve(absLibrary, targetSlug);
    const rel = path.relative(absLibrary, candidate);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw Object.assign(new Error('Series path escapes library root'), { statusCode: 403 });
    }
    return { slug: targetSlug, absSeries: candidate };
  }

  function getContext(slug = null) {
    const { slug: resolvedSlug, absSeries } = resolveSeriesPath(slug);
    if (contexts.has(resolvedSlug)) {
      return contexts.get(resolvedSlug);
    }
    if (!fs.existsSync(absSeries)) {
      throw Object.assign(new Error(`Series "${resolvedSlug}" not found in library`), { statusCode: 404 });
    }
    const { db, dbPath } = openSeriesDb(absSeries);
    const jobEngine = createJobEngine({ db, dbPath, seriesSlug: resolvedSlug });
    const ctx = { slug: resolvedSlug, absSeries, db, dbPath, jobEngine };
    contexts.set(resolvedSlug, ctx);
    return ctx;
  }

  async function listSeries() {
    const out = [];
    let entries = [];
    try {
      entries = await fsp.readdir(absLibrary, { withFileTypes: true });
    } catch {
      entries = [];
    }

    const seen = new Set();
    const candidates = [];

    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
      candidates.push({ slug: ent.name, absSeries: path.join(absLibrary, ent.name) });
      seen.add(ent.name);
    }

    if (!seen.has(defaultSlug) && fs.existsSync(absDefault)) {
      candidates.unshift({ slug: defaultSlug, absSeries: absDefault });
    }

    for (const c of candidates) {
      const chapters = await listChapterDirs(c.absSeries);
      const dbPath = path.join(c.absSeries, 'comix_events.db');
      const hasDb = fs.existsSync(dbPath);
      let dbBytes = 0;
      if (hasDb) {
        try { dbBytes = fs.statSync(dbPath).size; } catch {}
      }
      let title = c.slug.replace(/_/g, ' ');
      let activeJobs = 0;
      let lastEventAt = null;
      if (contexts.has(c.slug)) {
        const opened = contexts.get(c.slug);
        try {
          const tRow = opened.db.prepare("SELECT value FROM series_meta WHERE key = 'title'").get();
          if (tRow?.value) title = tRow.value;
          const st = opened.jobEngine.getStorageStatus();
          activeJobs = st.active_jobs.length;
          lastEventAt = st.last_event_at;
        } catch {}
      }
      out.push({
        slug: c.slug,
        title,
        abs_path: c.absSeries,
        chapters,
        chapter_count: chapters.length,
        has_db: hasDb,
        db_bytes: dbBytes,
        active_jobs: activeJobs,
        last_event_at: lastEventAt,
        is_default: c.slug === defaultSlug,
      });
    }

    out.sort((a, b) => (a.is_default ? -1 : b.is_default ? 1 : a.slug.localeCompare(b.slug)));
    return {
      library_dir: absLibrary,
      default_series: defaultSlug,
      series: out,
    };
  }

  async function createSeries({ name, slug = null, actor = 'ui' } = {}) {
    const displayName = String(name || slug || '').trim();
    if (!displayName) {
      throw Object.assign(new Error('Series name is required'), { statusCode: 400 });
    }
    const targetSlug = sanitizeSeriesSlug(slug || displayName.replace(/\s+/g, '_'));
    const absSeries = path.resolve(absLibrary, targetSlug);
    const rel = path.relative(absLibrary, absSeries);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw Object.assign(new Error('Series path escapes library root'), { statusCode: 403 });
    }
    if (fs.existsSync(absSeries)) {
      throw Object.assign(new Error(`Series "${targetSlug}" already exists`), { statusCode: 409 });
    }

    await fsp.mkdir(absSeries, { recursive: true });
    const ctx = getContext(targetSlug);
    const now = new Date().toISOString();
    ctx.db.prepare('INSERT OR REPLACE INTO series_meta (key, value) VALUES (?, ?)').run('title', displayName);
    ctx.db.prepare('INSERT OR REPLACE INTO series_meta (key, value) VALUES (?, ?)').run('created_at', now);
    ctx.db.prepare('INSERT OR REPLACE INTO series_meta (key, value) VALUES (?, ?)').run('slug', targetSlug);
    appendEvent(ctx.db, {
      chapter: null,
      itemKey: null,
      eventType: 'series.created',
      actor,
      payload: { slug: targetSlug, title: displayName, abs_path: absSeries },
    });

    return {
      ok: true,
      slug: targetSlug,
      title: displayName,
      abs_path: absSeries,
      db_path: ctx.dbPath,
    };
  }

  /**
   * Built-in isolated chapter extractor & ribbon slicer.
   * Stages images into <series>/<chapter>/00_source_as_is/ without ever touching other chapters.
   */
  async function ingestChapter(slug, opts = {}) {
    const ctx = getContext(slug);
    const chapter = normalizeChapterName(opts.chapter);
    const sourcePath = opts.sourcePath ? String(opts.sourcePath).trim() : '';
    const sourceUrl = opts.sourceUrl ? String(opts.sourceUrl).trim() : '';
    const sourceUrls = Array.isArray(opts.sourceUrls)
      ? opts.sourceUrls.map((u) => String(u).trim()).filter(Boolean)
      : [];
    const overwrite = Boolean(opts.overwrite);
    const runSlice = opts.runSlice !== false;
    const actor = String(opts.actor || 'ui');

    if (!sourcePath && !sourceUrl && sourceUrls.length === 0) {
      throw Object.assign(
        new Error('Provide either sourcePath (local folder of chapter images) or sourceUrl/sourceUrls.'),
        { statusCode: 400 },
      );
    }

    return ctx.jobEngine.runJob(
      {
        scopeType: 'chapter',
        scopeId: chapter,
        actionType: 'ingest_chapter',
        label: `Ingest ${chapter} (${ctx.slug})`,
        actor,
      },
      async (jobCtx) => {
        const chDir = path.join(ctx.absSeries, chapter);
        const srcDir = path.join(chDir, '00_source_as_is');
        const existingFiles = fs.existsSync(srcDir)
          ? (await fsp.readdir(srcDir)).filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()))
          : [];

        if (existingFiles.length > 0 && !overwrite) {
          throw Object.assign(
            new Error(`${chapter} already has ${existingFiles.length} source pages in ${ctx.slug}. Pass overwrite=true to replace.`),
            { statusCode: 409 },
          );
        }

        await fsp.mkdir(srcDir, { recursive: true });
        if (overwrite && existingFiles.length > 0) {
          for (const f of existingFiles) {
            await fsp.unlink(path.join(srcDir, f)).catch(() => {});
          }
        }

        const staged = [];

        if (sourcePath) {
          const absSrc = path.resolve(sourcePath);
          if (!fs.existsSync(absSrc)) {
            throw Object.assign(new Error(`Local source path not found: ${absSrc}`), { statusCode: 400 });
          }
          const stat = await fsp.stat(absSrc);
          let srcImages = [];
          if (stat.isDirectory()) {
            const entries = await fsp.readdir(absSrc, { withFileTypes: true });
            srcImages = entries
              .filter((e) => e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase()))
              .map((e) => path.join(absSrc, e.name))
              .sort(naturalCompare);
          } else if (stat.isFile() && IMAGE_EXTS.has(path.extname(absSrc).toLowerCase())) {
            srcImages = [absSrc];
          }
          if (srcImages.length === 0) {
            throw Object.assign(new Error(`No supported image files found in ${absSrc}`), { statusCode: 400 });
          }
          jobCtx.step(`Staging ${srcImages.length} local image(s) into ${chapter}/00_source_as_is/`, 20);
          for (let i = 0; i < srcImages.length; i++) {
            const srcFile = srcImages[i];
            const ext = path.extname(srcFile).toLowerCase() || '.png';
            const destName = `page_${String(i + 1).padStart(3, '0')}${ext}`;
            const destPath = path.join(srcDir, destName);
            const buf = await fsp.readFile(srcFile);
            const tmpPath = destPath + '.tmp';
            await fsp.writeFile(tmpPath, buf);
            await fsp.rename(tmpPath, destPath);
            staged.push({ filename: destName, bytes: buf.length, sha256: sha256Buffer(buf) });
          }
        } else {
          let urlsToFetch = sourceUrls;
          if (urlsToFetch.length === 0 && sourceUrl) {
            jobCtx.step(`Discovering images from ${sourceUrl}…`, 12);
            const r = await fetch(sourceUrl, { headers: { 'User-Agent': BROWSER_USER_AGENT } });
            if (!r.ok) throw new Error(`HTTP ${r.status} fetching ${sourceUrl}`);
            const ct = (r.headers.get('content-type') || '').toLowerCase();
            if (ct.startsWith('image/')) {
              urlsToFetch = [sourceUrl];
            } else if (ct.includes('json')) {
              const json = await r.json();
              urlsToFetch = extractManifestImages(json, sourceUrl).map((x) => (typeof x === 'string' ? x : x.url || x.src)).filter(Boolean);
            } else {
              const html = await r.text();
              urlsToFetch = extractHtmlImageUrls(html, sourceUrl);
            }
          }
          if (!urlsToFetch || urlsToFetch.length === 0) {
            throw Object.assign(new Error('No chapter images discovered at the provided URL'), { statusCode: 400 });
          }
          jobCtx.step(`Downloading ${urlsToFetch.length} page(s) into ${chapter}/00_source_as_is/`, 20);
          const imageHeaders = {
            'User-Agent': BROWSER_USER_AGENT,
            Accept: IMAGE_ACCEPT,
            ...(sourceUrl ? { Referer: new URL(sourceUrl).origin + '/' } : {}),
          };
          const completed = new Array(urlsToFetch.length);
          let nextIndex = 0;
          let finished = 0;
          let aborted = false;
          async function downloadWorker() {
            while (!aborted && nextIndex < urlsToFetch.length) {
              const i = nextIndex++;
              const u = urlsToFetch[i];
              try {
                let resp;
                for (let attempt = 0; attempt < 3 && !aborted; attempt++) {
                  try {
                    resp = await fetch(u, { headers: imageHeaders, signal: AbortSignal.timeout(30000) });
                    if (resp.ok || ![429, 500, 502, 503, 504].includes(resp.status) || attempt === 2) break;
                    await resp.body?.cancel();
                  } catch (error) {
                    if (attempt === 2) throw new Error('Failed downloading page ' + (i + 1) + ' after 3 attempts: ' + u, { cause: error });
                  }
                  if (!aborted) await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
                }
                if (aborted) { await resp?.body?.cancel().catch(() => {}); break; }
                if (!resp.ok) {
                  await resp.body?.cancel();
                  throw new Error('HTTP ' + resp.status + ' downloading page ' + (i + 1) + ': ' + u);
                }
                const buf = Buffer.from(await resp.arrayBuffer());
                const imageType = detectImageType(buf);
                if (!imageType) throw new Error('Invalid image data downloading page ' + (i + 1) + ': ' + u);
                const ext = imageType.ext;
                const destName = 'page_' + String(i + 1).padStart(3, '0') + ext;
                const destPath = path.join(srcDir, destName);
                const tmpPath = destPath + '.tmp';
                if (aborted) break;
                await fsp.writeFile(tmpPath, buf);
                if (aborted) { await fsp.unlink(tmpPath).catch(() => {}); break; }
                await fsp.rename(tmpPath, destPath);
                completed[i] = { filename: destName, bytes: buf.length, sha256: sha256Buffer(buf), url: u };
                finished++;
                jobCtx.step('Downloaded ' + finished + '/' + urlsToFetch.length + ' pages',
                  20 + Math.round((finished / urlsToFetch.length) * 40));
              } catch (error) {
                aborted = true;
                throw error;
              }
            }
          }
          const results = await Promise.allSettled(Array.from({ length: Math.min(6, urlsToFetch.length) }, () => downloadWorker()));
          const failure = results.find((result) => result.status === 'rejected');
          if (failure) {
            aborted = true;
            for (const item of completed.filter(Boolean)) await fsp.unlink(path.join(srcDir, item.filename)).catch(() => {});
            throw failure.reason;
          }
          staged.push(...completed);
        }

        const manifestPath = path.join(srcDir, 'ingest_manifest.json');
        await fsp.writeFile(manifestPath, JSON.stringify({
          schema: 'comix_chapter_ingest_v1',
          series: ctx.slug,
          chapter,
          ingested_at: new Date().toISOString(),
          page_count: staged.length,
          pages: staged,
        }, null, 2));

        let ribbonResult = null;
        if (runSlice) {
          jobCtx.step(`Running seamless ribbon slicer on ${chapter}…`, 70);
          ribbonResult = await runRibbonChapter(ctx.db, ctx.absSeries, chapter, { actor });
          jobCtx.log(`Ribbon sliced ${chapter}: ${ribbonResult.summary?.panel_count ?? 0} panels`);
        }

        appendEvent(ctx.db, {
          chapter,
          itemKey: null,
          eventType: 'chapter.ingested',
          actor,
          payload: {
            series: ctx.slug,
            chapter,
            staged_pages: staged.length,
            ribbon_panels: ribbonResult?.summary?.panel_count ?? null,
          },
        });

        const summary = `Ingested ${chapter}: ${staged.length} source page(s)${ribbonResult ? `, ${ribbonResult.summary?.panel_count ?? 0} ribbon panel(s)` : ''}`;
        return {
          ok: true,
          series: ctx.slug,
          chapter,
          staged_pages: staged.length,
          ribbon: ribbonResult,
          _summary: summary,
          _jobResult: {
            chapter,
            staged_pages: staged.length,
            ribbon_panels: ribbonResult?.summary?.panel_count ?? null,
          },
        };
      },
    );
  }

  function closeAll() {
    for (const ctx of contexts.values()) {
      try { ctx.jobEngine.close(); } catch {}
      try { ctx.db.close(); } catch {}
    }
    contexts.clear();
  }

  return {
    absLibrary,
    defaultSlug,
    getContext,
    listSeries,
    createSeries,
    ingestChapter,
    closeAll,
  };
}
