// Shared filesystem helpers: atomic JSON writes, strict reads, hashing.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export function toPosix(p) {
  return String(p).split(path.sep).join('/');
}

export function pad(n, width = 4) {
  return String(n).padStart(width, '0');
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

// Windows AV/indexer handles can hold a freshly written file for a few milliseconds;
// a bare rename then fails with EPERM/EACCES/EBUSY. Retry briefly, bounded.
const RENAME_RETRY_DELAYS_MS = [25, 50, 100, 200, 400];

async function renameWithRetry(tmpPath, finalPath) {
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmpPath, finalPath);
      return;
    } catch (err) {
      const transient = err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
      if (!transient || attempt >= RENAME_RETRY_DELAYS_MS.length) throw err;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_DELAYS_MS[attempt]));
    }
  }
}

// Write temp file in the SAME directory then rename: readers never see a torn file.
export async function writeBufferAtomic(filePath, buf) {
  const dir = path.dirname(filePath);
  await ensureDir(dir);
  const tmp = path.join(
    dir,
    `.tmp-${path.basename(filePath)}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
  );
  try {
    await fsp.writeFile(tmp, buf);
    await renameWithRetry(tmp, filePath);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => {});
  }
  return filePath;
}

export async function writeJsonAtomic(filePath, data) {
  const body = `${JSON.stringify(data, null, 2)}\n`;
  return writeBufferAtomic(filePath, Buffer.from(body, 'utf8'));
}

export function readJsonStrict(filePath) {
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`cannot read ${filePath}: ${err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in ${filePath}: ${err.message}`);
  }
}

export async function sha256File(filePath) {
  const buf = await fsp.readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export async function pathExists(p) {
  try {
    await fsp.stat(p);
    return true;
  } catch {
    return false;
  }
}

export async function removeDirIfExists(p) {
  await fsp.rm(p, { recursive: true, force: true });
}

export async function listJsonFiles(dir) {
  let names;
  try {
    names = await fsp.readdir(dir);
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  return names.filter((n) => n.toLowerCase().endsWith('.json')).sort().map((n) => path.join(dir, n));
}
