// Node wrapper around lib/slice_gate.py: finds a Python with Pillow, runs the slicer,
// then INDEPENDENTLY verifies every emitted artifact (file exists + sha256 matches the
// manifest + every slice strictly satisfies min_dim <= height <= max_height + per-source
// vertical tiling + chunk plans balanced and disjoint) before reporting success.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { readJsonStrict, sha256File } from './fs-util.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SLICE_GATE_PY = path.join(__dirname, 'slice_gate.py');

export function runCapture(exe, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const PIL_PROBE_SNIPPET = 'import PIL, sys; print("PIL-OK", PIL.__version__)';

async function tryProbe(exe, prefix) {
  try {
    const probe = await runCapture(exe, [...prefix, '-c', PIL_PROBE_SNIPPET]);
    if (probe.code === 0 && probe.stdout.includes('PIL-OK')) {
      return { exe, prefix, pil: probe.stdout.trim() };
    }
  } catch {
    // ENOENT and friends: this candidate simply does not exist — try the next one.
  }
  return null;
}

let pythonCache = null;

export async function findPython(preferred) {
  if (preferred) {
    const found = await tryProbe(String(preferred), []);
    if (found) return found;
    throw new Error(
      'Preferred python "' + preferred + '" not found or Pillow missing. Install with: pip install pillow',
    );
  }
  if (pythonCache) return pythonCache; // never clobbered by a preferred probe (handled above)
  const candidates = [];
  if (process.env.PYTHON) candidates.push([process.env.PYTHON, []]);
  candidates.push(['python', []], ['python3', []], ['py', ['-3']]);
  for (const [exe, prefix] of candidates) {
    const found = await tryProbe(exe, prefix);
    if (found) {
      pythonCache = found;
      return found;
    }
  }
  throw new Error(
    'No Python with Pillow found (tried: python, python3, py -3' +
      (process.env.PYTHON ? ', $PYTHON=' + process.env.PYTHON : '') +
      '). Install with: pip install pillow',
  );
}

// Independent verification: every gated PNG exists and hashes to its manifest sha256;
// every slice strictly satisfies min_dim <= height_px <= max_height and width_px >= min_dim;
// split parts tile their source [0, source_height_px] contiguously in part_index order;
// chunk plans are balanced, disjoint and cover every event exactly once.
export async function verifyGateOutputs({ outDir, chapter, manifest, chunkSize, minDim, maxHeight }) {
  const partsBySource = new Map();
  for (const ev of manifest.gated_events) {
    const p = path.join(outDir, ev.panel_image);
    if (!fs.existsSync(p)) {
      throw new Error('gated event file missing: ' + ev.panel_image);
    }
    const sha = await sha256File(p);
    if (sha !== ev.sha256) {
      throw new Error('sha256 mismatch for ' + ev.gated_event_id + ': manifest ' + ev.sha256 + ' != actual ' + sha);
    }
    if (minDim != null && maxHeight != null) {
      if ((ev.width_px ?? 0) < minDim) {
        throw new Error('gated event ' + ev.gated_event_id + ' width_px ' + ev.width_px + ' < min_dim ' + minDim);
      }
      const hpx = ev.height_px ?? 0;
      if (hpx < minDim || hpx > maxHeight) {
        throw new Error('gated event ' + ev.gated_event_id + ' height_px ' + hpx + ' outside [min_dim ' + minDim + ', max_height ' + maxHeight + ']');
      }
      if (ev.part_total > 1) {
        const arr = partsBySource.get(ev.source_hard_id) ?? [];
        arr.push(ev);
        partsBySource.set(ev.source_hard_id, arr);
      }
    }
  }
  if (minDim != null && maxHeight != null) {
    for (const [src, parts] of partsBySource) {
      parts.sort((a, b) => a.part_index - b.part_index);
      for (let k = 0; k < parts.length; k++) {
        if (parts[k].part_index !== k + 1) {
          throw new Error('split source ' + src + ' has non-contiguous part_index sequence');
        }
      }
      if (parts[0].y_start !== 0) {
        throw new Error('split source ' + src + ' does not start at y_start 0');
      }
      for (let k = 0; k < parts.length - 1; k++) {
        if (parts[k].y_end !== parts[k + 1].y_start) {
          throw new Error('split source ' + src + ' has a gap/overlap between parts ' + (k + 1) + ' and ' + (k + 2));
        }
      }
      const last = parts[parts.length - 1];
      const srcH = last.source_height_px;
      if (srcH != null && last.y_end !== srcH) {
        throw new Error('split source ' + src + ' tiling ends at y_end ' + last.y_end + ' != source_height_px ' + srcH);
      }
    }
  }
  const seen = new Set();
  for (const planRel of manifest.chunk_plans) {
    const plan = readJsonStrict(path.join(outDir, 'chapters', chapter, planRel));
    const ids = (plan.gated_events ?? []).map((e) => e.gated_event_id);
    if (ids.length > chunkSize) {
      throw new Error('chunk plan ' + planRel + ' holds ' + ids.length + ' events > chunk-size ' + chunkSize);
    }
    for (const id of ids) {
      if (seen.has(id)) {
        throw new Error('gated event ' + id + ' appears in multiple chunk plans (write paths must be disjoint)');
      }
      seen.add(id);
    }
  }
  if (manifest.gated_events.length !== seen.size) {
    throw new Error('chunk plans cover ' + seen.size + ' events but manifest has ' + manifest.gated_events.length);
  }
}

export async function runSliceGate(opts) {
  const {
    seriesDir,
    outDir,
    chapter,
    minDim = 150,
    maxHeight = 4200,
    chunkSize = 24,
    pythonExe,
  } = opts;
  if (chunkSize < 1) throw new Error('--chunk-size must be >= 1');
  const { exe, prefix } = await findPython(pythonExe);

  const args = [
    ...prefix,
    SLICE_GATE_PY,
    '--series-dir', String(seriesDir),
    '--chapter', String(chapter),
    '--out-dir', String(outDir),
    '--min-dim', String(minDim),
    '--max-height', String(maxHeight),
    '--chunk-size', String(chunkSize),
  ];
  const { code, stdout, stderr } = await runCapture(exe, args);
  if (code !== 0) {
    const tail = stderr.trim().split(/\r?\n/).slice(-8).join('\n  ');
    throw new Error(`slice_gate.py exited ${code} for ${chapter}:\n  ${tail || stdout.trim() || 'no output'}`);
  }

  const chDir = path.join(outDir, 'chapters', chapter);
  const result = readJsonStrict(path.join(chDir, 'slice_result.json'));
  if (result.ok !== true) {
    throw new Error('slice gate did not report success: ' + JSON.stringify(result));
  }
  const manifest = readJsonStrict(path.join(chDir, 'gated_manifest.json'));
  await verifyGateOutputs({ outDir, chapter, manifest, chunkSize, minDim, maxHeight });

  return { result, manifest };
}
