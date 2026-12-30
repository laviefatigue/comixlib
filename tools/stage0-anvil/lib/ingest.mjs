// Bulletproof Stage 0 ingest & batch runner:
//   * Drop URLs, local dirs, JSON manifests, or .txt/.json batch lists into queue_state.json
//   * Built-in zero-dependency HTTP(S) downloader (JSON manifest, HTML chapter page, direct image)
//     plus safe non-shell --download-cmd hook
//   * Atomic per-page downloads (.tmp -> rename), SHA-256 download_manifest.json, crash/resume skip
//   * Per-item failure isolation with bounded exponential-backoff retries
//   * Automatic staging to 01_derived_hards/*.png + deterministic slice-gate
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {
  ensureDir,
  pad,
  readJsonStrict,
  removeDirIfExists,
  sha256Buffer,
  sha256File,
  toPosix,
  writeBufferAtomic,
  writeJsonAtomic,
} from './fs-util.mjs';
import {
  CHAPTER_NAME_RE,
  DEFAULT_LOCK_STALE_MS,
  LOCKED_STATES,
  RUNNABLE_STATES,
  S,
  assertQueueLockOwned,
  loadQueue,
  refreshQueueLock,
  setChapterState,
  withQueueLock,
} from './queue.mjs';
import { findPython, runCapture, runSliceGate } from './slice-gate.mjs';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp']);
const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const NOISE_NAME_RE = /(?:^|[\/_.-])(favicon|icon|logo|avatar|banner|advert|ads|sponsor|promo|badge|emoji|spinner|loading|placeholder|watermark|discord|patreon|ko-fi|kofi|tracker|pixel|button)(?:$|[\/_.-])/i;
const REJECTED_ASSET_EXT_RE = /\.(svg|ico|css|js|woff2?|ttf|eot)$/i;

export class IngestError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'IngestError';
    this.code = opts.code ?? 'INGEST_ERROR';
    this.statusCode = opts.statusCode ?? null;
    this.retryable = opts.retryable ?? false;
    this.stage = opts.stage ?? 'download';
    this.exitCode = opts.exitCode ?? 2;
  }
}

export function isHttpUrl(input) {
  return /^https?:\/\//i.test(String(input ?? '').trim());
}

export function detectImageType(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
    buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    return { ext: '.png', mime: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mime: 'image/jpeg' };
  }
  if (
    buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61
  ) {
    return { ext: '.gif', mime: 'image/gif' };
  }
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { ext: '.webp', mime: 'image/webp' };
  }
  if (buf[0] === 0x42 && buf[1] === 0x4d) {
    return { ext: '.bmp', mime: 'image/bmp' };
  }
  return null;
}

export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

export function deriveChapterId(rawInput, kind = 'url') {
  const input = String(rawInput ?? '').trim();
  let targetForTokens = input;
  let tailSegment = '';

  if (isHttpUrl(input)) {
    const u = new URL(input);
    targetForTokens = `${u.pathname}${u.search}`;
    const segs = u.pathname.split('/').filter(Boolean);
    tailSegment = segs[segs.length - 1] ?? '';
    if (tailSegment && /\.(html?|json|php|aspx?|png|jpe?g|webp|gif)$/i.test(tailSegment) && segs.length > 1) {
      // keep tailSegment without ext, also inspect full path+query
      tailSegment = tailSegment.replace(/\.[a-z0-9]+$/i, '');
    } else {
      tailSegment = tailSegment.replace(/\.[a-z0-9]+$/i, '');
    }
  } else {
    const norm = path.resolve(input);
    let base = path.basename(norm);
    if (base.toLowerCase() === '01_derived_hards') {
      base = path.basename(path.dirname(norm));
    }
    if (kind === 'manifest') {
      base = base.replace(/\.json$/i, '');
    }
    tailSegment = base;
    targetForTokens = base;
  }

  // 1. Explicit chapter number match (prefer tailSegment, then full path/query).
  const chapterPatterns = [
    /(?:^|[\/_?&=-])(?:ch(?:apter)?)(?:[._-]|=)?(\d+(?:[._-]\d+)?)(?=$|[\/_?&#.= -])/i,
    /(?:^|[\/_?&=-])(?:ep(?:isode)?)(?:[._-]|=)?(\d+(?:[._-]\d+)?)(?=$|[\/_?&#.= -])/i,
  ];
  for (const re of chapterPatterns) {
    const mTail = tailSegment.match(re);
    if (mTail) {
      return `ch${mTail[1].replace(/\./g, '_')}`;
    }
    const mFull = targetForTokens.match(re);
    if (mFull) {
      return `ch${mFull[1].replace(/\./g, '_')}`;
    }
  }

  // 2. Pure numeric basename (e.g. dir "119" or "119.5"), or local dir already named ch*.
  const numOnly = tailSegment.match(/^(\d+(?:[._-]\d+)?)$/);
  if (numOnly) {
    return `ch${numOnly[1].replace(/\./g, '_')}`;
  }
  if (kind === 'local_dir' && CHAPTER_NAME_RE.test(tailSegment)) {
    return tailSegment;
  }

  // 3. Deterministic sanitized slug matching CHAPTER_NAME_RE (/^ch[a-z0-9][a-z0-9_-]*$/i).
  const slug = (tailSegment || targetForTokens)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44)
    .replace(/-+$/g, '');

  if (slug) {
    if (/^ch[a-z0-9]/i.test(slug) && CHAPTER_NAME_RE.test(slug)) {
      return slug;
    }
    const prefixed = `ch${slug}`;
    if (CHAPTER_NAME_RE.test(prefixed)) {
      return prefixed;
    }
  }

  return `ch${sha256Buffer(Buffer.from(input, 'utf8')).slice(0, 8)}`;
}

function classifyAndNormalizeEntry({ chapter, input, kind }) {
  const raw = String(input ?? '').trim();
  if (!raw) throw new Error('empty drop entry');

  let resolvedKind = kind;
  let normalizedInput = raw;
  if (isHttpUrl(raw)) {
    resolvedKind = resolvedKind === 'manifest' ? 'manifest' : 'url';
    normalizedInput = new URL(raw).toString();
  } else if (resolvedKind === 'manifest' || raw.toLowerCase().endsWith('.json')) {
    resolvedKind = 'manifest';
    normalizedInput = path.resolve(raw);
  } else {
    resolvedKind = 'local_dir';
    normalizedInput = path.resolve(raw);
  }

  const derivedChapter = chapter ? String(chapter).trim() : deriveChapterId(normalizedInput, resolvedKind);
  if (!CHAPTER_NAME_RE.test(derivedChapter)) {
    throw new Error(`invalid chapter id "${derivedChapter}" for input "${raw}"`);
  }
  return { chapter: derivedChapter, kind: resolvedKind, input: normalizedInput };
}

function parseTextListLine(line) {
  const cleaned = line.replace(/^\uFEFF/, '').trim();
  if (!cleaned || cleaned.startsWith('#')) return null;
  const m = cleaned.match(/^(ch[a-z0-9][a-z0-9_-]*)\s+(.+)$/i);
  if (m) {
    return { chapter: m[1], input: m[2].trim() };
  }
  return { chapter: null, input: cleaned };
}

export async function parseDropInputs({ listPaths = [], positionals = [], explicitChapter = null } = {}) {
  const rawEntries = [];

  for (const listPath of listPaths) {
    const absList = path.resolve(String(listPath));
    let text;
    try {
      text = await fsp.readFile(absList, 'utf8');
    } catch (err) {
      throw new IngestError(`cannot read drop list ${listPath}: ${err.message}`, { code: 'LIST_READ_ERROR' });
    }
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    const looksJson = absList.toLowerCase().endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{');

    if (looksJson) {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        throw new IngestError(`invalid JSON in drop list ${listPath}: ${err.message}`, { code: 'LIST_PARSE_ERROR' });
      }
      const arr = Array.isArray(parsed) ? parsed : (parsed?.items ?? parsed?.chapters ?? null);
      if (!Array.isArray(arr)) {
        throw new IngestError(`JSON drop list ${listPath} must be an array (or { items: [...] })`, { code: 'LIST_PARSE_ERROR' });
      }
      for (const item of arr) {
        if (typeof item === 'string') {
          const parsedLine = parseTextListLine(item);
          if (parsedLine) rawEntries.push(parsedLine);
        } else if (item && typeof item === 'object') {
          const target = item.url ?? item.path ?? item.input ?? item.src;
          if (!target || typeof target !== 'string') {
            throw new IngestError(`drop list entry in ${listPath} missing url/path`, { code: 'LIST_PARSE_ERROR' });
          }
          let resolvedTarget = target.trim();
          if (!isHttpUrl(resolvedTarget) && !path.isAbsolute(resolvedTarget)) {
            resolvedTarget = path.resolve(path.dirname(absList), resolvedTarget);
          }
          rawEntries.push({
            chapter: item.chapter ?? item.id ?? null,
            input: resolvedTarget,
            kind: item.kind ?? null,
          });
        } else {
          throw new IngestError(`unsupported entry in JSON drop list ${listPath}`, { code: 'LIST_PARSE_ERROR' });
        }
      }
    } else {
      for (const line of text.split(/\r?\n/)) {
        const parsedLine = parseTextListLine(line);
        if (!parsedLine) continue;
        let resolvedTarget = parsedLine.input;
        if (!isHttpUrl(resolvedTarget) && !path.isAbsolute(resolvedTarget)) {
          resolvedTarget = path.resolve(path.dirname(absList), resolvedTarget);
        }
        rawEntries.push({ chapter: parsedLine.chapter, input: resolvedTarget, kind: null });
      }
    }
  }

  for (const pos of positionals) {
    const cleaned = String(pos ?? '').trim();
    if (!cleaned) continue;
    rawEntries.push({ chapter: null, input: cleaned, kind: null });
  }

  if (explicitChapter && rawEntries.length === 1) {
    rawEntries[0].chapter = explicitChapter;
  } else if (explicitChapter && rawEntries.length > 1) {
    throw new IngestError('--chapter can only be used when dropping a single item', { code: 'USAGE_ERROR' });
  }

  const seen = new Set();
  const items = [];
  const batchDupes = [];
  for (const entry of rawEntries) {
    const item = classifyAndNormalizeEntry(entry);
    if (seen.has(item.chapter)) {
      batchDupes.push(item);
      continue;
    }
    seen.add(item.chapter);
    items.push(item);
  }

  return { items, batchDupes };
}

function decodeHtmlAttr(s) {
  return String(s)
    .replace(/&amp;/gi, '&')
    .replace(/&#0*38;/g, '&')
    .replace(/&#x0*26;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .trim();
}

function parseImgAttributes(tag) {
  const attrs = {};
  const attrRe = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m;
  while ((m = attrRe.exec(tag)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeHtmlAttr(val);
  }
  return attrs;
}

function pickSrcFromSrcset(srcset) {
  if (!srcset) return '';
  const candidates = srcset
    .split(',')
    .map((part) => part.trim().split(/\s+/)[0])
    .filter(Boolean);
  return candidates[candidates.length - 1] ?? '';
}

export function extractHtmlImageUrls(html, baseUrl) {
  const imgTagRe = /<img\b[^>]*>/gi;
  const fullHtml = String(html ?? '');
  const viewer = fullHtml.match(/<div[^<>]*id=["']_imageList["'][^<>]*>([\s\S]*?)<\/div>/i);
  const imageHtml = viewer && /<img\b/i.test(viewer[1]) ? viewer[1] : fullHtml;
  const seen = new Set();
  const out = [];
  let match;

  while ((match = imgTagRe.exec(imageHtml)) !== null) {
    const attrs = parseImgAttributes(match[0]);
    const candidates = [
      attrs['data-src'],
      attrs['data-lazy-src'],
      attrs['data-original'],
      attrs['data-url'],
      attrs.src,
      pickSrcFromSrcset(attrs.srcset),
    ];
    let rawUrl = '';
    for (const c of candidates) {
      if (c && !/^data:/i.test(c) && !/^javascript:/i.test(c)) {
        rawUrl = c;
        break;
      }
    }
    if (!rawUrl) continue;

    // Filter tiny declared UI elements (tracking pixels, icons).
    const wAttr = Number(attrs.width);
    const hAttr = Number(attrs.height);
    if ((Number.isFinite(wAttr) && wAttr > 0 && Number.isFinite(hAttr) && hAttr > 0)
      ? (wAttr < 50 && hAttr < 50)
      : ((Number.isFinite(wAttr) && wAttr > 0 && wAttr < 50) || (Number.isFinite(hAttr) && hAttr > 0 && hAttr < 50))) {
      continue;
    }

    let resolved;
    try {
      resolved = new URL(rawUrl, baseUrl);
    } catch {
      continue;
    }
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;

    const pathnameLower = resolved.pathname.toLowerCase();
    if (REJECTED_ASSET_EXT_RE.test(pathnameLower)) continue;
    if (NOISE_NAME_RE.test(pathnameLower)) continue;

    const classId = `${attrs.class ?? ''} ${attrs.id ?? ''}`.trim();
    if (classId && NOISE_NAME_RE.test(classId)) continue;

    const finalUrl = resolved.toString();
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);
    out.push(finalUrl);
  }

  return out;
}

export function extractManifestImages(data, baseUrlOrDir) {
  const list = Array.isArray(data) ? data : (data?.images ?? data?.pages ?? data?.urls ?? null);
  if (!Array.isArray(list)) {
    throw new IngestError('manifest JSON must be an array or contain an images[] array', {
      code: 'MANIFEST_INVALID',
      retryable: false,
    });
  }
  const out = [];
  for (const entry of list) {
    const raw = typeof entry === 'string'
      ? entry.trim()
      : String(entry?.url ?? entry?.src ?? entry?.path ?? entry?.file ?? '').trim();
    if (!raw) continue;
    if (isHttpUrl(raw)) {
      out.push(new URL(raw).toString());
    } else if (baseUrlOrDir && isHttpUrl(baseUrlOrDir)) {
      out.push(new URL(raw, baseUrlOrDir).toString());
    } else if (baseUrlOrDir) {
      out.push(path.isAbsolute(raw) ? raw : path.resolve(baseUrlOrDir, raw));
    } else {
      out.push(raw);
    }
  }
  return out;
}

async function fetchBufferWithTimeout(url, timeoutMs, extraHeaders = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ac.signal,
      redirect: 'follow',
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        accept: 'text/html,application/json,image/*,*/*;q=0.8',
        ...extraHeaders,
      },
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const retryable = RETRYABLE_HTTP_STATUS.has(res.status);
      throw new IngestError(`HTTP ${res.status} ${res.statusText || ''} for ${url}`.trim(), {
        code: `HTTP_${res.status}`,
        statusCode: res.status,
        retryable,
        stage: 'download',
      });
    }
    const ab = await res.arrayBuffer();
    return {
      buf: Buffer.from(ab),
      contentType: (res.headers.get('content-type') || '').toLowerCase(),
      finalUrl: res.url || url,
    };
  } catch (err) {
    if (err instanceof IngestError) throw err;
    const isTimeout = err?.name === 'AbortError' || /timed out/i.test(String(err?.message));
    throw new IngestError(isTimeout ? `timeout after ${timeoutMs}ms for ${url}` : `fetch error for ${url}: ${err.message}`, {
      code: isTimeout ? 'TIMEOUT' : (err?.code ?? 'NETWORK_ERROR'),
      retryable: true,
      stage: 'download',
    });
  } finally {
    clearTimeout(timer);
  }
}

async function withRetry(fn, { maxRetries = 3, retryDelayMs = 500 } = {}) {
  let attempts = 0;
  for (let retry = 0; ; retry++) {
    attempts += 1;
    try {
      const value = await fn(attempts);
      return { value, attempts };
    } catch (err) {
      const retryable = err?.retryable !== false && !(err instanceof IngestError && err.retryable === false);
      if (!retryable || retry >= maxRetries) {
        if (err && typeof err === 'object') {
          err.attempts = (err.attempts ?? 0) + attempts;
        }
        throw err;
      }
      const delay = retryDelayMs * (2 ** retry);
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

async function findExistingCachedPage(rawDir, pageNum, pageUrl, prevByIndex) {
  const prev = prevByIndex.get(pageNum);
  if (!prev || prev.url !== pageUrl) return null;
  const stem = `page_${pad(pageNum)}`;
  let files = [];
  try {
    files = await fsp.readdir(rawDir);
  } catch {
    return null;
  }
  const matchName = files.find((f) => {
    const ext = path.extname(f).toLowerCase();
    return IMAGE_EXTS.has(ext) && path.basename(f, ext) === stem;
  });
  if (!matchName) return null;

  const fullPath = path.join(rawDir, matchName);
  const buf = await fsp.readFile(fullPath).catch(() => null);
  if (!buf || buf.length === 0) return null;
  const imgType = detectImageType(buf);
  if (!imgType) return null;
  const sha = sha256Buffer(buf);

  if (prev.sha256 && prev.sha256 !== sha) {
    return null;
  }
  return {
    index: pageNum,
    url: pageUrl,
    file: `00_raw_pages/${matchName}`,
    absPath: fullPath,
    bytes: buf.length,
    sha256: sha,
    content_type: imgType.mime,
    cached: true,
  };
}

function loadPreviousManifestMap(manifestPath) {
  const byIndex = new Map();
  if (!fs.existsSync(manifestPath)) return byIndex;
  try {
    const prev = readJsonStrict(manifestPath);
    for (const p of prev?.pages ?? []) {
      if (Number.isInteger(p?.index)) byIndex.set(p.index, p);
    }
  } catch {
    // ignore corrupt previous manifest
  }
  return byIndex;
}

export function splitCommandTemplate(cmdStr) {
  const tokens = [];
  let cur = '';
  let quote = null;
  let hasToken = false;
  for (let i = 0; i < cmdStr.length; i++) {
    const ch = cmdStr[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && i + 1 < cmdStr.length && (cmdStr[i + 1] === '"' || cmdStr[i + 1] === '\\')) {
        cur += cmdStr[++i];
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = '';
        hasToken = false;
      }
    } else {
      cur += ch;
      hasToken = true;
    }
  }
  if (quote) throw new IngestError('unterminated quote in --download-cmd', { code: 'USAGE_ERROR', retryable: false });
  if (hasToken) tokens.push(cur);
  return tokens;
}

async function listValidImagesInDir(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const names = entries
    .filter((e) => e.isFile() && IMAGE_EXTS.has(path.extname(e.name).toLowerCase()))
    .map((e) => e.name)
    .sort(naturalCompare);

  const valid = [];
  for (const name of names) {
    const full = path.join(dir, name);
    const buf = await fsp.readFile(full).catch(() => null);
    if (!buf || !buf.length) continue;
    const type = detectImageType(buf);
    if (!type) continue;
    valid.push({ name, full, bytes: buf.length, sha256: sha256Buffer(buf), type });
  }
  return valid;
}

export function substituteCommandArgs(rawArgs, { url, out, chapter }) {
  const subs = {
    url: String(url),
    out: String(out),
    chapter: String(chapter),
  };
  return rawArgs.map((tok) =>
    String(tok).replace(/\{(url|out|chapter)\}/g, (_, key) => subs[key]),
  );
}

async function runCustomDownloadCmd({ downloadCmd, url, rawDir, chapter, timeoutMs }) {
  const parts = splitCommandTemplate(downloadCmd);
  if (!parts.length) throw new IngestError('--download-cmd cannot be empty', { code: 'USAGE_ERROR', retryable: false });
  await removeDirIfExists(rawDir);
  await ensureDir(rawDir);

  const [exe, ...rawArgs] = parts;
  const args = substituteCommandArgs(rawArgs, { url, out: rawDir, chapter });

  const res = await new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      shell: false,
      windowsHide: true,
      env: {
        ...process.env,
        STAGE0_URL: String(url),
        STAGE0_OUT: String(rawDir),
        STAGE0_CHAPTER: String(chapter),
      },
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new IngestError(`--download-cmd failed to launch "${exe}": ${err.message}`, {
        code: 'DOWNLOAD_CMD_SPAWN_ERROR',
        retryable: false,
      }));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });

  if (res.timedOut) {
    throw new IngestError(`--download-cmd timed out after ${timeoutMs}ms`, { code: 'TIMEOUT', retryable: true });
  }
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || '').trim().split(/\r?\n/).slice(-5).join(' | ');
    throw new IngestError(`--download-cmd exited ${res.code}: ${detail || 'no output'}`, {
      code: 'DOWNLOAD_CMD_FAILED',
      retryable: true,
    });
  }

  const valid = await listValidImagesInDir(rawDir);
  if (!valid.length) {
    throw new IngestError(`--download-cmd produced 0 valid images in ${rawDir}`, {
      code: 'NO_IMAGES',
      retryable: true,
    });
  }
  return valid.map((v, idx) => ({
    index: idx + 1,
    url: String(url),
    file: `00_raw_pages/${v.name}`,
    absPath: v.full,
    bytes: v.bytes,
    sha256: v.sha256,
    content_type: v.type.mime,
    cached: false,
  }));
}

async function downloadPagesList(imageUrls, { rawDir, manifestPath, sourceUrl, maxRetries, retryDelayMs, timeoutMs }) {
  if (!imageUrls.length) {
    throw new IngestError(`0 images found at ${sourceUrl}`, { code: 'NO_IMAGES', retryable: false });
  }
  await ensureDir(rawDir);
  const prevByIndex = loadPreviousManifestMap(manifestPath);
  const pages = [];
  let totalAttempts = 0;
  let cachedCount = 0;

  for (let i = 0; i < imageUrls.length; i++) {
    const pageNum = i + 1;
    const pageUrl = imageUrls[i];

    const cached = await findExistingCachedPage(rawDir, pageNum, pageUrl, prevByIndex);
    if (cached) {
      pages.push(cached);
      cachedCount += 1;
      continue;
    }

    let pageEntry;
    if (isHttpUrl(pageUrl)) {
      const { value, attempts } = await withRetry(async () => {
        const { buf } = await fetchBufferWithTimeout(pageUrl, timeoutMs, isHttpUrl(sourceUrl)
          ? { referer: new URL(sourceUrl).origin + '/' } : {});
        const imgType = detectImageType(buf);
        if (!imgType) {
          throw new IngestError(`invalid or non-raster image payload from ${pageUrl} (${buf.length} bytes)`, {
            code: 'INVALID_IMAGE',
            retryable: true,
            stage: 'download',
          });
        }
        const fileName = `page_${pad(pageNum)}${imgType.ext}`;
        const dest = path.join(rawDir, fileName);
        await writeBufferAtomic(dest, buf);
        return {
          index: pageNum,
          url: pageUrl,
          file: `00_raw_pages/${fileName}`,
          absPath: dest,
          bytes: buf.length,
          sha256: sha256Buffer(buf),
          content_type: imgType.mime,
          cached: false,
        };
      }, { maxRetries, retryDelayMs });
      totalAttempts += attempts;
      pageEntry = value;
    } else {
      // Local image path referenced inside a local manifest.json
      const buf = await fsp.readFile(pageUrl).catch((err) => {
        throw new IngestError(`cannot read manifest image ${pageUrl}: ${err.message}`, {
          code: 'LOCAL_FILE_MISSING',
          retryable: false,
        });
      });
      const imgType = detectImageType(buf);
      if (!imgType) {
        throw new IngestError(`invalid image file in manifest: ${pageUrl}`, {
          code: 'INVALID_IMAGE',
          retryable: false,
        });
      }
      const fileName = `page_${pad(pageNum)}${imgType.ext}`;
      const dest = path.join(rawDir, fileName);
      await writeBufferAtomic(dest, buf);
      totalAttempts += 1;
      pageEntry = {
        index: pageNum,
        url: pageUrl,
        file: `00_raw_pages/${fileName}`,
        absPath: dest,
        bytes: buf.length,
        sha256: sha256Buffer(buf),
        content_type: imgType.mime,
        cached: false,
      };
    }
    pages.push(pageEntry);

    // Persist manifest incrementally so crash-resume skips already fetched pages cleanly.
    await writeJsonAtomic(manifestPath, {
      schema: 'download-manifest/1',
      source_url: sourceUrl,
      downloaded_at: new Date().toISOString(),
      complete: false,
      page_count: pages.length,
      pages: pages.map(({ absPath: _abs, cached: _c, ...rest }) => rest),
    });
  }

  await pruneStaleRawFiles(rawDir, new Set(pages.map((p) => path.basename(p.file))));
  return { pages, attempts: Math.max(1, totalAttempts), cachedCount };
}

export async function downloadChapter({
  outDir,
  chapter,
  source,
  maxRetries = 3,
  retryDelayMs = 500,
  timeoutMs = 30000,
  downloadCmd = null,
}) {
  const chDir = path.join(outDir, 'chapters', chapter);
  const rawDir = path.join(chDir, '00_raw_pages');
  const manifestPath = path.join(chDir, 'download_manifest.json');
  await ensureDir(rawDir);

  if (source.kind === 'manifest' && !isHttpUrl(source.input)) {
    const data = readJsonStrict(source.input);
    const imageUrls = extractManifestImages(data, path.dirname(source.input));
    const dl = await downloadPagesList(imageUrls, {
      rawDir,
      manifestPath,
      sourceUrl: source.input,
      maxRetries,
      retryDelayMs,
      timeoutMs,
    });
    await writeJsonAtomic(manifestPath, {
      schema: 'download-manifest/1',
      chapter,
      source_url: source.input,
      downloaded_at: new Date().toISOString(),
      complete: true,
      page_count: dl.pages.length,
      pages: dl.pages.map(({ absPath: _abs, cached: _c, ...rest }) => rest),
    });
    return { rawDir, manifestPath, ...dl };
  }

  if (downloadCmd && isHttpUrl(source.input)) {
    const { value: pages, attempts } = await withRetry(
      () => runCustomDownloadCmd({ downloadCmd, url: source.input, rawDir, chapter, timeoutMs }),
      { maxRetries, retryDelayMs },
    );
    await writeJsonAtomic(manifestPath, {
      schema: 'download-manifest/1',
      chapter,
      source_url: source.input,
      downloaded_at: new Date().toISOString(),
      complete: true,
      page_count: pages.length,
      pages: pages.map(({ absPath: _abs, cached: _c, ...rest }) => rest),
    });
    return { rawDir, manifestPath, pages, attempts, cachedCount: 0 };
  }

  // URL entry: supports direct image, JSON manifest, or HTML chapter page.
  let entryAttempts = 0;
  const { value: resolvedPayload, attempts: topAttempts } = await withRetry(async () => {
    const { buf, contentType: ct, finalUrl } = await fetchBufferWithTimeout(source.input, timeoutMs);
    const imgType = detectImageType(buf);

    if (imgType || (ct.startsWith('image/') && !ct.includes('svg'))) {
      if (!imgType) {
        throw new IngestError(`response advertised ${ct} but payload is not a valid raster image`, {
          code: 'INVALID_IMAGE',
          retryable: true,
        });
      }
      return { mode: 'direct_image', finalUrl, buf, imgType };
    }

    const text = buf.toString('utf8');
    const trimmed = text.trim();
    const looksJson = ct.includes('json') || finalUrl.toLowerCase().endsWith('.json') || trimmed.startsWith('{') || trimmed.startsWith('[');
    if (looksJson) {
      let json;
      try {
        json = JSON.parse(trimmed);
      } catch (err) {
        if (ct.includes('json')) {
          throw new IngestError(`invalid JSON manifest at ${finalUrl}: ${err.message}`, {
            code: 'MANIFEST_INVALID',
            retryable: false,
          });
        }
        json = null;
      }
      if (json !== null) {
        const urls = extractManifestImages(json, finalUrl);
        return { mode: 'manifest', finalUrl, urls };
      }
    }

    const urls = extractHtmlImageUrls(text, finalUrl);
    if (!urls.length) {
      throw new IngestError(`0 chapter images extracted from HTML page ${finalUrl}`, {
        code: 'NO_IMAGES',
        retryable: false,
      });
    }
    return { mode: 'html', finalUrl, urls };
  }, { maxRetries, retryDelayMs });
  entryAttempts = topAttempts;

  let pages = [];
  let cachedCount = 0;
  let totalAttempts = entryAttempts;

  if (resolvedPayload.mode === 'direct_image') {
    const prevByIndex = loadPreviousManifestMap(manifestPath);
    const cached = await findExistingCachedPage(rawDir, 1, source.input, prevByIndex);
    const newSha = sha256Buffer(resolvedPayload.buf);
    if (cached && cached.sha256 === newSha) {
      pages = [cached];
      cachedCount = 1;
    } else {
      const fileName = `page_0001${resolvedPayload.imgType.ext}`;
      const dest = path.join(rawDir, fileName);
      await writeBufferAtomic(dest, resolvedPayload.buf);
      pages = [{
        index: 1,
        url: source.input,
        file: `00_raw_pages/${fileName}`,
        absPath: dest,
        bytes: resolvedPayload.buf.length,
        sha256: newSha,
        content_type: resolvedPayload.imgType.mime,
        cached: false,
      }];
    }
  } else {
    const dl = await downloadPagesList(resolvedPayload.urls, {
      rawDir,
      manifestPath,
      sourceUrl: source.input,
      maxRetries,
      retryDelayMs,
      timeoutMs,
    });
    pages = dl.pages;
    cachedCount = dl.cachedCount;
    totalAttempts += dl.attempts;
  }

  await pruneStaleRawFiles(rawDir, new Set(pages.map((p) => path.basename(p.file))));
  await writeJsonAtomic(manifestPath, {
    schema: 'download-manifest/1',
    chapter,
    source_url: source.input,
    downloaded_at: new Date().toISOString(),
    complete: true,
    page_count: pages.length,
    pages: pages.map(({ absPath: _abs, cached: _c, ...rest }) => rest),
  });

  return { rawDir, manifestPath, pages, attempts: totalAttempts, cachedCount };
}

async function convertImagesToLosslessWebpWithPillow(jobs) {
  if (!jobs.length) return;
  const { exe, prefix } = await findPython();
  const script = [
    'import json, sys',
    'from PIL import Image',
    'jobs = json.loads(sys.argv[1])',
    'for j in jobs:',
    '    with Image.open(j["src"]) as im:',
    '        if max(im.size) > 16383:',
    '            dst_png = j["dst"][:-5] + ".png" if j["dst"].lower().endswith(".webp") else j["dst"]',
    '            im.save(dst_png, format="PNG")',
    '        else:',
    '            out = im if im.mode in ("RGB", "RGBA") else im.convert("RGBA" if "A" in im.getbands() else "RGB")',
    '            out.save(j["dst"], format="WEBP", lossless=True, quality=75, method=4)',
  ].join('\n');
  const { code, stderr } = await runCapture(exe, [...prefix, '-c', script, JSON.stringify(jobs)]);
  if (code !== 0) {
    throw new IngestError(`Pillow VP8L image conversion failed: ${stderr.trim() || 'exit ' + code}`, {
      code: 'IMAGE_CONVERT_ERROR',
      retryable: false,
      stage: 'slice',
    });
  }
}

async function stageImagesToSeriesHards({ srcFiles, destHardsDir, preserveNames = false, extraJsonFile = null }) {
  await removeDirIfExists(destHardsDir);
  await ensureDir(destHardsDir);

  const convertJobs = [];
  for (let i = 0; i < srcFiles.length; i++) {
    const src = srcFiles[i];
    const isNativeWebp = src.type.ext === '.webp';
    const isNativePng = src.type.ext === '.png';
    // Native WebP copies verbatim with zero conversion; legacy preserveNames keeps exact names;
    // any non-WebP (JPG/BMP/PNG) staged fresh encodes directly to Lossless WebP (VP8L).
    const dstName = preserveNames
      ? path.basename(src.full)
      : `HARD_EVT_${pad(i + 1)}.webp`;
    const dst = path.join(destHardsDir, dstName);
    if (isNativeWebp || (preserveNames && isNativePng)) {
      await fsp.copyFile(src.full, dst);
    } else {
      convertJobs.push({ src: src.full, dst });
    }
  }

  if (convertJobs.length) {
    await convertImagesToLosslessWebpWithPillow(convertJobs);
  }
  if (extraJsonFile && fs.existsSync(extraJsonFile)) {
    await fsp.copyFile(extraJsonFile, path.join(destHardsDir, 'derived_hard_events.json'));
  }
}

async function stageChapterHards({ outDir, seriesDir, chapter, st, maxRetries, retryDelayMs, timeoutMs, downloadCmd }) {
  const source = st.source;
  const targetHardsDir = path.join(seriesDir, chapter, '01_derived_hards');

  // Legacy queue-init chapter without source metadata: expects pre-populated seriesDir/<ch>/01_derived_hards.
  if (!source) {
    const valid = await listValidImagesInDir(targetHardsDir);
    if (!valid.length) {
      throw new IngestError(`missing or empty hards dir: ${targetHardsDir}`, {
        code: 'NO_IMAGES',
        retryable: false,
        stage: 'slice',
      });
    }
    return { downloadedPages: valid.length, rawDir: null, attempts: 1, cachedCount: valid.length };
  }

  if (source.kind === 'local_dir') {
    const inputAbs = path.resolve(source.input);
    const stat = await fsp.stat(inputAbs).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new IngestError(`local_dir does not exist or is not a directory: ${inputAbs}`, {
        code: 'LOCAL_DIR_MISSING',
        retryable: false,
        stage: 'slice',
      });
    }

    const nestedHards = path.join(inputAbs, '01_derived_hards');
    const useNested = fs.existsSync(nestedHards) && fs.statSync(nestedHards).isDirectory();
    const srcDir = useNested ? nestedHards : inputAbs;
    const valid = await listValidImagesInDir(srcDir);
    if (!valid.length) {
      throw new IngestError(`no readable image files found in ${srcDir}`, {
        code: 'NO_IMAGES',
        retryable: false,
        stage: 'slice',
      });
    }

    const sameDir = path.resolve(srcDir).toLowerCase() === path.resolve(targetHardsDir).toLowerCase();
    const allNative = valid.every((v) => v.type.ext === '.webp' || v.type.ext === '.png');
    if (sameDir && allNative) {
      return { downloadedPages: valid.length, rawDir: srcDir, attempts: 1, cachedCount: valid.length };
    }
    if (sameDir && !allNative) {
      throw new IngestError(`non-WebP/PNG images in target hards dir ${srcDir} cannot be converted in place`, {
        code: 'LOCAL_DIR_NON_NATIVE',
        retryable: false,
        stage: 'slice',
      });
    }

    const orderJson = useNested ? path.join(srcDir, 'derived_hard_events.json') : null;
    await stageImagesToSeriesHards({
      srcFiles: valid,
      destHardsDir: targetHardsDir,
      preserveNames: Boolean(useNested && allNative),
      extraJsonFile: orderJson,
    });
    return { downloadedPages: valid.length, rawDir: srcDir, attempts: 1, cachedCount: valid.length };
  }

  // URL or manifest chapter: stage strictly from verified manifest.pages & prune stale raw files.
  const chDir = path.join(outDir, 'chapters', chapter);
  const rawDir = path.join(chDir, '00_raw_pages');
  const manifestPath = path.join(chDir, 'download_manifest.json');

  let dlResult = null;
  let verifiedPages = null;
  const alreadyDownloaded = st.state === S.DOWNLOADED && fs.existsSync(manifestPath);
  if (alreadyDownloaded) {
    try {
      verifiedPages = await loadVerifiedManifestPages(rawDir, manifestPath);
      dlResult = { rawDir, manifestPath, pages: verifiedPages, attempts: 0, cachedCount: verifiedPages.length };
    } catch (err) {
      if (err instanceof IngestError && err.code === 'MANIFEST_INVALID_PATH') {
        throw err;
      }
      verifiedPages = null;
      dlResult = null;
    }
  }

  if (!dlResult) {
    dlResult = await downloadChapter({
      outDir,
      chapter,
      source,
      maxRetries,
      retryDelayMs,
      timeoutMs,
      downloadCmd,
    });
    verifiedPages = await loadVerifiedManifestPages(rawDir, manifestPath);
  }

  await pruneStaleRawFiles(rawDir, new Set(verifiedPages.map((p) => p.name)));
  await stageImagesToSeriesHards({ srcFiles: verifiedPages, destHardsDir: targetHardsDir, preserveNames: false });
  return {
    downloadedPages: verifiedPages.length,
    rawDir: toPosix(path.relative(outDir, rawDir)),
    attempts: dlResult.attempts,
    cachedCount: dlResult.cachedCount,
  };
}

function validateRawPageFilename(fileRel) {
  if (typeof fileRel !== 'string' || !fileRel.startsWith('00_raw_pages/')) {
    throw new IngestError(`unsafe manifest page path "${fileRel}": must reside under 00_raw_pages/`, {
      code: 'MANIFEST_INVALID_PATH',
      retryable: false,
      stage: 'slice',
    });
  }
  const base = fileRel.slice('00_raw_pages/'.length);
  if (
    !base ||
    base === '.' ||
    base === '..' ||
    base.includes('/') ||
    base.includes('\\') ||
    base.includes('\0') ||
    path.basename(base) !== base
  ) {
    throw new IngestError(`unsafe manifest page basename "${fileRel}"`, {
      code: 'MANIFEST_INVALID_PATH',
      retryable: false,
      stage: 'slice',
    });
  }
  return base;
}

async function pruneStaleRawFiles(rawDir, keepBasenames) {
  let entries;
  try {
    entries = await fsp.readdir(rawDir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  for (const ent of entries) {
    if (!keepBasenames.has(ent.name)) {
      await fsp.rm(path.join(rawDir, ent.name), { recursive: true, force: true }).catch(() => {});
    }
  }
}

async function loadVerifiedManifestPages(rawDir, manifestPath) {
  const m = readJsonStrict(manifestPath);
  const pages = m?.pages ?? [];
  if (!m?.complete || !Array.isArray(pages) || pages.length === 0) {
    throw new IngestError(`incomplete or empty download manifest at ${manifestPath}`, {
      code: 'NO_IMAGES',
      retryable: false,
      stage: 'slice',
    });
  }
  const rawDirResolved = path.resolve(rawDir);
  const verified = [];
  for (const p of pages) {
    const base = validateRawPageFilename(p?.file);
    const abs = path.join(rawDirResolved, base);
    if (path.dirname(path.resolve(abs)) !== rawDirResolved) {
      throw new IngestError(`manifest page escapes raw directory: ${p.file}`, {
        code: 'MANIFEST_INVALID_PATH',
        retryable: false,
        stage: 'slice',
      });
    }
    const buf = await fsp.readFile(abs).catch(() => null);
    const imgType = buf ? detectImageType(buf) : null;
    if (!buf || !imgType) {
      throw new IngestError(`missing or invalid image listed in manifest: ${p.file}`, {
        code: 'INVALID_IMAGE',
        retryable: false,
        stage: 'slice',
      });
    }
    const actualSha = sha256Buffer(buf);
    if (p.sha256 && actualSha !== p.sha256) {
      throw new IngestError(`sha256 mismatch for manifest page ${p.file}`, {
        code: 'SHA256_MISMATCH',
        retryable: false,
        stage: 'slice',
      });
    }
    verified.push({
      ...p,
      name: base,
      full: abs,
      absPath: abs,
      bytes: buf.length,
      sha256: actualSha,
      type: imgType,
    });
  }
  return verified;
}

function makeQueueWriteSerializer() {
  let chain = Promise.resolve();
  return function serialize(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

function formatStructuredError(err, defaultStage) {
  return {
    stage: err?.stage ?? defaultStage,
    code: err?.code ?? 'INGEST_ERROR',
    status_code: err?.statusCode ?? null,
    message: err?.message ?? String(err),
    at: new Date().toISOString(),
  };
}

export async function runQueue({
  outDir,
  seriesDir = null,
  maxRetries = 3,
  retryDelayMs = 500,
  concurrency = 2,
  downloadCmd = null,
  timeoutMs = 30000,
  minDim = 150,
  maxHeight = 3600,
  chunkSize = 24,
  dryRun = false,
  lockOpts = {},
} = {}) {
  if (dryRun) {
    const initialQueue = await loadQueue(outDir);
    const effectiveSeriesDir = seriesDir ?? initialQueue.series_dir ?? path.join(outDir, 'series');
    const runnable = [];
    const skipped = [];
    for (const [ch, st] of Object.entries(initialQueue.chapters ?? {})) {
      if (RUNNABLE_STATES.has(st.state)) {
        runnable.push({
          chapter: ch,
          state: st.state,
          kind: st.source?.kind ?? 'series_dir',
          input: st.source?.input ?? path.join(effectiveSeriesDir, ch, '01_derived_hards'),
        });
      } else {
        skipped.push({ chapter: ch, state: st.state });
      }
    }
    return {
      ok: true,
      dry_run: true,
      out_dir: outDir,
      series_dir: effectiveSeriesDir,
      runnable,
      skipped,
      results: [],
      succeeded: 0,
      failed: 0,
    };
  }

  return withQueueLock(outDir, async (lock) => {
    const queueSnapshot = await loadQueue(outDir);
    const effectiveSeriesDir = seriesDir ?? queueSnapshot.series_dir ?? path.join(outDir, 'series');

    const runnable = [];
    const skipped = [];
    for (const [ch, st] of Object.entries(queueSnapshot.chapters ?? {})) {
      if (RUNNABLE_STATES.has(st.state)) {
        runnable.push(ch);
      } else {
        skipped.push({ chapter: ch, state: st.state });
      }
    }

    if (runnable.length === 0) {
      return {
        ok: true,
        dry_run: false,
        out_dir: outDir,
        series_dir: effectiveSeriesDir,
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped,
        results: [],
      };
    }

    const staleMs = Number.isFinite(lockOpts?.staleMs) && lockOpts.staleMs >= 0 ? lockOpts.staleMs : DEFAULT_LOCK_STALE_MS;
    const heartbeatIntervalMs = Math.max(1000, Math.floor(staleMs / 3));
    const heartbeatTimer = setInterval(() => {
      refreshQueueLock(outDir, lock).catch(() => {});
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    const writeMut = makeQueueWriteSerializer();
    const results = new Array(runnable.length);
    let cursor = 0;

    async function safePersistFailure(chapter, targetFailState, opts) {
      try {
        await writeMut(() => setChapterState(outDir, chapter, targetFailState, { ...opts, lock }));
      } catch {
        // Never allow a secondary queue write error to abort healthy sibling workers in Promise.all.
      }
    }

    async function processOne(chapter) {
      try {
        const st = queueSnapshot.chapters[chapter];
        if (!st || LOCKED_STATES.has(st.state)) {
          return { chapter, state: st?.state ?? 'UNKNOWN', ok: true, skipped: true };
        }

        const isUrlLike = st.source && (st.source.kind === 'url' || st.source.kind === 'manifest');
        const prevAttempts = st.source?.attempts ?? 0;
        const prevRetries = st.source?.retries ?? 0;
        let stageInfo = null;

        try {
          if (isUrlLike && st.state !== S.DOWNLOADED) {
            await writeMut(() =>
              setChapterState(outDir, chapter, S.DOWNLOADING, {
                reason: `downloading from ${st.source.input}`,
                lock,
              }),
            );
          }

          stageInfo = await stageChapterHards({
            outDir,
            seriesDir: effectiveSeriesDir,
            chapter,
            st,
            maxRetries,
            retryDelayMs,
            timeoutMs,
            downloadCmd,
          });

          if (isUrlLike && st.state !== S.DOWNLOADED) {
            await writeMut(() =>
              setChapterState(outDir, chapter, S.DOWNLOADED, {
                reason: `downloaded ${stageInfo.downloadedPages} page(s) (${stageInfo.cachedCount} cached)`,
                sourcePatch: {
                  downloaded_pages: stageInfo.downloadedPages,
                  raw_dir: stageInfo.rawDir,
                  attempts: prevAttempts + (stageInfo.attempts ?? 1),
                  retries: prevRetries + Math.max(0, (stageInfo.attempts ?? 1) - 1),
                  last_error: null,
                },
                lock,
              }),
            );
          }
        } catch (err) {
          const defaultStage = isUrlLike ? 'download' : 'slice';
          const structured = formatStructuredError(err, defaultStage);
          const targetFailState = structured.stage === 'download' && isUrlLike ? S.DOWNLOAD_FAILED : S.SLICE_FAILED;
          const callAttempts = err?.attempts ?? 1;
          await safePersistFailure(chapter, targetFailState, {
            reason: `${structured.code}: ${structured.message}`,
            failureReasons: [`${structured.code}: ${structured.message}`],
            sourcePatch: {
              attempts: prevAttempts + callAttempts,
              retries: prevRetries + Math.max(0, callAttempts - 1),
              last_error: structured,
            },
          });
          return {
            chapter,
            ok: false,
            state: targetFailState,
            error: structured,
          };
        }

        // Run slice-gate and transition to SLICE_GATED under lock fencing.
        try {
          await assertQueueLockOwned(outDir, lock);
          const { result } = await runSliceGate({
            seriesDir: effectiveSeriesDir,
            outDir,
            chapter,
            minDim,
            maxHeight,
            chunkSize,
          });

          await writeMut(async () => {
            await assertQueueLockOwned(outDir, lock);
            const liveQ = await loadQueue(outDir);
            const liveSt = liveQ.chapters?.[chapter];
            if (!liveSt || LOCKED_STATES.has(liveSt.state)) {
              throw new IngestError(`chapter ${chapter} became locked (${liveSt?.state}); refusing to clear verdicts`, {
                code: 'LOCKED_CHAPTER',
                retryable: false,
                stage: 'slice',
              });
            }
            await fsp.rm(path.join(outDir, 'chapters', chapter, 'validation_report.json'), { force: true });
            await fsp.rm(path.join(outDir, 'chapters', chapter, 'chapter_verified_ledger.json'), { force: true });
            await setChapterState(outDir, chapter, S.SLICE_GATED, {
              reason: `slice gate ok: ${result.gated_count} gated, ${result.dropped_count} dropped, ${result.split_source_count} split source(s), ${result.plan_count} plan(s)`,
              sourcePatch: st.source
                ? {
                    downloaded_pages: stageInfo.downloadedPages,
                    raw_dir: stageInfo.rawDir ?? st.source.raw_dir ?? null,
                    last_error: null,
                  }
                : undefined,
              lock,
            });
          });
          return {
            chapter,
            ok: true,
            state: S.SLICE_GATED,
            downloaded_pages: stageInfo.downloadedPages,
            cached_pages: stageInfo.cachedCount,
            gated_count: result.gated_count,
            dropped_count: result.dropped_count,
            plan_count: result.plan_count,
          };
        } catch (err) {
          const structured = formatStructuredError(err, 'slice');
          structured.stage = 'slice';
          await safePersistFailure(chapter, S.SLICE_FAILED, {
            reason: `SLICE_FAILED: ${structured.message}`,
            failureReasons: [`SLICE_FAILED: ${structured.message}`],
            sourcePatch: st.source
              ? {
                  attempts: (st.source.attempts ?? 0) + 1,
                  last_error: structured,
                }
              : undefined,
          });
          return {
            chapter,
            ok: false,
            state: S.SLICE_FAILED,
            error: structured,
          };
        }
      } catch (outerErr) {
        const structured = formatStructuredError(outerErr, 'slice');
        return {
          chapter,
          ok: false,
          state: 'ERROR',
          error: structured,
        };
      }
    }

    try {
      const workerCount = Math.max(1, Math.min(concurrency, runnable.length || 1));
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (true) {
            const idx = cursor++;
            if (idx >= runnable.length) break;
            results[idx] = await processOne(runnable[idx]);
          }
        }),
      );
    } finally {
      clearInterval(heartbeatTimer);
    }

    const succeeded = results.filter((r) => r && r.ok).length;
    const failed = results.filter((r) => r && !r.ok).length;
    return {
      ok: failed === 0,
      dry_run: false,
      out_dir: outDir,
      series_dir: effectiveSeriesDir,
      processed: results.length,
      succeeded,
      failed,
      skipped,
      results,
    };
  }, lockOpts);
}
