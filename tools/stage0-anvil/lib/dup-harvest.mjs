// Pass 4: entity.dup_harvest — POV-Bucket + Outlier-Quarantine DUP v2 Exporter.
//
// Harvests appearances of a canonical entity (character sprite or weapon/item prop)
// from Pass 2 panel_wikilinked_manifest.json (plus optional genuine tight sub-region crops),
// runs the fixed flat_ink_extractor.py (preserved high-contrast feature colors,
// measured zero-magenta substitution, adaptive thin-line ink, corner watermark scan,
// perceptual dhash64), partitions frames into dense POV buckets vs outliers/ quarantine
// (ZERO silent promotion!), emits Coverage Map (JSON + MD), and outputs a standard,
// dup.mjs check --stage packet valid DUP v2 world & 01-model-packet/ folder.
//
// Keeps downstream schema consumers 100% comic-agnostic.

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ensureDir,
  pathExists,
  readJsonStrict,
  sha256File,
  toPosix,
  writeBufferAtomic,
  writeJsonAtomic,
} from './fs-util.mjs';
import { AdapterError, appendAdapterEvents, readImageDimensions } from './adapter-events.mjs';
import {
  DUP_HARVEST_SCHEMA,
  POV_BUCKETS,
  SHOT_SCALES,
  classifyPovBucket,
  isNonEmptyString,
} from './panel-enums.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTRACTOR_PY = path.join(__dirname, 'flat_ink_extractor.py');

const DUP_VALID_KINDS = new Set(['prop', 'sprite', 'image', 'plate']);
const UNIT_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

export function slugifyUnitId(raw) {
  const s = String(raw ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'unit';
}

function isPathInside(parentDir, childPath) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function hammingHex64(a, b) {
  if (!a || !b || a.length !== 16 || b.length !== 16) return 64;
  let x = BigInt('0x' + a) ^ BigInt('0x' + b);
  let dist = 0;
  while (x > 0n) {
    dist += Number(x & 1n);
    x >>= 1n;
  }
  return dist;
}

async function runExtractorPy({
  python = 'python',
  entityId,
  title,
  kind = 'sprite',
  inputPaths,
  primaryInputs = [],
  packetDir = null,
  outJson,
  contactSheet,
  svgOut,
  noRembg = false,
  maxDim = 0,
  maxSheetRows = 10,
}) {
  const args = [
    EXTRACTOR_PY,
    '--entity', entityId,
    '--title', title || entityId,
    '--kind', kind,
    '--inputs', ...inputPaths,
    '--out-json', outJson,
  ];
  if (primaryInputs && primaryInputs.length > 0) {
    args.push('--primary-inputs', ...primaryInputs);
  }
  if (packetDir) args.push('--packet-dir', packetDir);
  if (contactSheet) args.push('--contact-sheet', contactSheet);
  if (svgOut) args.push('--svg-out', svgOut);
  if (noRembg) args.push('--no-rembg');
  if (maxDim > 0) args.push('--max-dim', String(maxDim));
  if (maxSheetRows >= 0) args.push('--max-sheet-rows', String(maxSheetRows));

  try {
    await execFileAsync(python, args, {
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err) {
    const stderr = (err.stderr || err.stdout || err.message || '').toString().trim();
    throw new AdapterError('flat_ink_extractor.py failed for ' + entityId + ': ' + stderr, 2);
  }
  return readJsonStrict(outJson);
}

async function ensureDupWorldGrammar(worldDir, worldId, worldTitle) {
  await ensureDir(worldDir);
  await ensureDir(path.join(worldDir, 'units'));
  const grammarPath = path.join(worldDir, 'world-grammar.json');
  if (await pathExists(grammarPath)) {
    return grammarPath;
  }
  const grammar = {
    schema_version: '2.0',
    world_id: slugifyUnitId(worldId || path.basename(worldDir)),
    title: worldTitle || (worldId || path.basename(worldDir)) + ' — DUP v2 Reference World',
    units_dir: 'units',
    kinds: ['prop', 'sprite', 'image', 'plate', 'shot', 'backplate', 'screen', 'cut'],
    gates: {
      prop_min_photos: 3,
      prop_requires_svg: true,
      backplate_requires_camera_proxy: true,
      backplate_wireframe_extensions: ['svg', 'png'],
      shot_requires_layout: true,
      publish_require_love: false,
      publish_require_daily_hash_match: true,
      owner_rating_require_pointer: true,
    },
    review_policy: {
      require_sighted: true,
      require_route_differs: true,
      require_cross_provider: true,
      require_blind: true,
    },
  };
  await writeJsonAtomic(grammarPath, grammar);
  return grammarPath;
}

// JS-M7: Word-boundary filename POV hint parser (zero hardcoded chapter/panel IDs!)
function inferCropPovOverride(fileName) {
  const tokens = String(fileName ?? '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const has = (set) => tokens.some((t) => set.has(t));
  if (has(new Set(['closeup', 'face', 'ecu', 'portrait']))) return { shot_scale: 'ECU', pov_angle: 'front' };
  if (has(new Set(['full', 'fullbody', 'standing']))) return { shot_scale: 'WS', pov_angle: 'three_quarter_left' };
  if (has(new Set(['leap', 'leaping', 'action', 'dynamic']))) return { shot_scale: 'WS', pov_angle: 'dutch_dynamic' };
  if (has(new Set(['back', 'rear']))) return { shot_scale: 'MS', pov_angle: 'back' };
  if (has(new Set(['profile', 'sideview']))) return { shot_scale: 'MS', pov_angle: 'profile_right' };
  if (has(new Set(['hilt', 'blade', 'detail', 'insert']))) return { shot_scale: 'INSERT_DETAIL', pov_angle: 'three_quarter_right' };
  return null;
}

function renderCoverageMapMd(cov) {
  const bt = (s) => '`' + s + '`';
  const lines = [
    '# Coverage Map — ' + cov.title + ' (' + bt(cov.unit_id) + ')',
    '',
    '- **Source Entity**: ' + bt(cov.entity_id) + ' (' + bt(cov.kind) + ')',
    '- **Harvested Unique Panels**: ' + cov.totals.harvested + ' -> **' + cov.totals.in_bucket + ' in POV buckets** | **' + cov.totals.outliers + ' quarantined in ' + bt('outliers/') + '** (deduped duplicates: ' + cov.totals.deduplicated + ')',
    ...(cov.tight_crop_substitutions && cov.tight_crop_substitutions.length > 0
      ? ['- **Pass 3 -> Pass 4 Tight-Crop Substitutions**: ' + cov.tight_crop_substitutions.map((s) => s.event_id + ' (' + s.replaced_file + ' -> ' + s.crop_file + ', chapter_baseline=' + s.baseline_decision + ' -> final=' + s.final_decision + ')').join('; ')]
      : []),
    '- **Dense POV Buckets (>=2 frames)**: ' + (cov.dense_buckets.length ? cov.dense_buckets.map(bt).join(', ') : '_none_'),
    '- **Sparse / Missing POV Buckets (0 frames — Radar Gaps)**: ' + (cov.missing_buckets.length ? cov.missing_buckets.map(bt).join(', ') : '_none_'),
    '- **Palette Source Mode**: ' + bt(cov.palette_source_mode) + ' (' + cov.palette_source_crops.length + '/' + cov.totals.in_bucket + ' clean in-bucket frame(s) sampled)',
    '- **Silhouette Source Crop**: ' + bt(cov.silhouette_source_crop || 'none') + ' (status=' + bt(cov.silhouette_quality_status || 'NONE') + ', fg=' + (cov.silhouette_fg_frac != null ? (cov.silhouette_fg_frac * 100).toFixed(1) + '%' : '-') + ')',
    '- **Matte Method(s)**: ' + cov.matte_methods_used.map(bt).join(', '),
    '',
    '## POV Bucket x Shot Scale Matrix',
    '',
    '| POV Bucket | Count | Density | ' + SHOT_SCALES.join(' | ') + ' |',
    '| --- | ---: | --- | ' + SHOT_SCALES.map(() => '---:').join(' | ') + ' |',
  ];

  for (const bucket of POV_BUCKETS) {
    const row = cov.buckets[bucket] || { count: 0, density: 'missing', by_scale: {} };
    const scaleCells = SHOT_SCALES.map((sc) => String(row.by_scale[sc] || 0));
    lines.push('| ' + bt(bucket) + ' | ' + row.count + ' | ' + row.density + ' | ' + scaleCells.join(' | ') + ' |');
  }
  lines.push('');

  if (cov.protected_features.length > 0) {
    lines.push('## Protected Small High-Contrast Feature Colors (Measured Zero Magenta Merge)', '');
    lines.push('| Role | Hex | CIE Lab | Avg Share | Crop Hits | Medoid Source |');
    lines.push('| --- | --- | --- | ---: | ---: | --- |');
    for (const f of cov.protected_features) {
      lines.push('| ' + f.role + ' | ' + bt(f.hex) + ' | [' + f.lab.join(', ') + '] | ' + (f.share * 100).toFixed(2) + '% | ' + f.crop_hits + ' | ' + bt(f.medoid_source_crop || '-') + ' |');
    }
    lines.push('');
  }

  lines.push('## Canonical Body Palette (CIE Lab D65 Medoids)', '');
  lines.push('| Role | Hex | CIE Lab | Share |');
  lines.push('| --- | --- | --- | ---: |');
  for (const s of cov.canonical_palette) {
    lines.push('| ' + s.role + ' | ' + bt(s.hex) + ' | [' + s.lab.join(', ') + '] | ' + (s.share * 100).toFixed(1) + '% |');
  }
  lines.push('');

  lines.push('## Quarantined Outliers (' + bt('outliers/') + ')', '');
  if (cov.outlier_entries.length === 0) {
    lines.push('_No frames quarantined._', '');
  } else {
    lines.push('| File | Source Panel | Scale / POV / Visibility | Drift DE00 | Quarantine Reasons |');
    lines.push('| --- | --- | --- | ---: | --- |');
    for (const o of cov.outlier_entries) {
      const drift = o.palette_drift_de00 != null ? o.palette_drift_de00.toFixed(2) : '-';
      lines.push('| ' + bt(o.dest_name) + ' | ' + o.event_id + ' | ' + o.shot_scale + ' / ' + o.pov_angle + ' / ' + o.visibility + ' | ' + drift + ' | ' + o.reasons.join('; ') + ' |');
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function runEntityDupHarvest(opts) {
  const chapterDir = path.resolve(opts.chapterDir);
  const obsPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_manifest.json');
  const wikiPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_wikilinked_manifest.json');
  const valPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_validation.json');
  const reviewPath = path.join(chapterDir, '02_canon_wiki_index', 'chapter_review_packet.json');

  if (!(await pathExists(wikiPath))) {
    throw new AdapterError('Pass 2 manifest missing: run panel.wikilinked first (' + wikiPath + ')', 1);
  }
  // JS-B2 & R-M1: Fail-closed freshness gate requiring matching Pass 1 validation & current Pass 3 READY_FOR_HARVEST review (unless --force)
  if (!(await pathExists(valPath)) || !(await pathExists(obsPath))) {
    throw new AdapterError('Pass 1 validation report or manifest missing: run panel.observed first (' + valPath + ')', 1);
  }
  const obsVal = readJsonStrict(valPath);
  const obsManifest = readJsonStrict(obsPath);
  if (obsVal.ok !== true || obsVal.generated_at !== obsManifest.generated_at) {
    throw new AdapterError('refusing entity.dup_harvest: panel_observed_validation.json is NOT passing or stale vs panel_observed_manifest.json', 1);
  }
  const liveWikiSha = await sha256File(wikiPath);
  const liveObsSha = await sha256File(obsPath);
  if (!opts.force) {
    if (!(await pathExists(reviewPath))) {
      throw new AdapterError('refusing entity.dup_harvest: Pass 3 chapter_review_packet.json missing — run chapter.review first (or pass --force)', 1);
    }
    const rev = readJsonStrict(reviewPath);
    if (rev.verdict !== 'READY_FOR_HARVEST') {
      throw new AdapterError('refusing entity.dup_harvest: chapter_review_packet verdict is ' + JSON.stringify(rev.verdict) + ' (pass --force to override)', 1);
    }
    if (rev.wikilinked_manifest_sha256 !== liveWikiSha || rev.observed_manifest_sha256 !== liveObsSha) {
      throw new AdapterError('refusing entity.dup_harvest: chapter_review_packet.json is STALE vs current Pass 1/2 manifests — re-run chapter.review (or pass --force)', 1);
    }
  }

  const wiki = readJsonStrict(wikiPath);
  const entityId = opts.entity;
  if (!isNonEmptyString(entityId)) {
    throw new AdapterError('entity.dup_harvest requires --entity <Canonical_Entity_Id>', 2);
  }

  const unitId = opts.unitId ? String(opts.unitId) : slugifyUnitId(entityId);
  if (!UNIT_ID_RE.test(unitId)) {
    throw new AdapterError('unitId "' + unitId + '" must be kebab-case matching /^[a-z0-9][a-z0-9-]*$/', 2);
  }

  const kind = opts.kind || (/(?:^|_)(?:sword|greatsword|longsword|blade|dagger|weapon|axe|spear|bow|shield|prop|item)(?:$|_)/i.test(entityId) ? 'prop' : 'sprite');
  if (!DUP_VALID_KINDS.has(kind)) {
    throw new AdapterError('kind "' + kind + '" must be one of: ' + [...DUP_VALID_KINDS].join(', '), 2);
  }

  const title = opts.title || entityId.replace(/_/g, ' ');
  const series = opts.series || wiki.series;
  const chapter = opts.chapter || wiki.chapter;
  const outWorldDir = path.resolve(
    opts.outWorld || path.join(path.dirname(chapterDir), 'dup_exports', slugifyUnitId(series)),
  );
  const maxDriftDe00 = Number(opts.maxDriftDe00 ?? 18.0);
  const minFgFrac = Number(opts.minFgFrac ?? 0.08);
  const maxAspectRatio = Number(opts.maxAspectRatio ?? 3.4);
  const minConfidence = Number(opts.minConfidence ?? 0.80);

  // 1. Collect chapter panel appearances with strict path containment & live SHA-256 verification (JS-M3)
  const panelByEvent = new Map();
  for (const page of wiki.pages || []) {
    const match = (page.appearances || []).find((a) => a.resolved_entity === entityId && (a.confidence == null || a.confidence >= minConfidence));
    if (!match) continue;
    const abs = path.resolve(chapterDir, page.image_file);
    if (!isPathInside(chapterDir, abs)) {
      throw new AdapterError('PATH_TRAVERSAL_BLOCKED: image_file escapes chapterDir: ' + page.image_file, 1);
    }
    if (!(await pathExists(abs))) {
      throw new AdapterError('MISSING_PANEL_IMAGE: ' + abs, 1);
    }
    const liveSha = await sha256File(abs);
    if (page.image_sha256 && liveSha !== page.image_sha256) {
      throw new AdapterError('IMAGE_SHA256_MISMATCH for ' + page.event_id + ': disk=' + liveSha + ' manifest=' + page.image_sha256, 1);
    }
    panelByEvent.set(page.event_id, {
      event_id: page.event_id,
      source_kind: 'chapter_panel_hard',
      is_tight_crop: false,
      abs_path: abs,
      rel_source: toPosix(path.relative(path.dirname(chapterDir), abs)),
      file_name: path.basename(abs),
      sha256: liveSha,
      width_px: page.width_px,
      height_px: page.height_px,
      shot_scale: match.shot_scale,
      pov_angle: match.pov_angle,
      visibility: match.visibility,
      parent_visibility: match.visibility,
      parent_pov_angle: match.pov_angle,
    });
  }

  // Record Pass 3 baseline per event_id BEFORE optional tight-crop substitutions (R2 reconciliation)
  const baselineByEvent = new Map();
  for (const [eid, p] of panelByEvent.entries()) {
    const baseRoute = classifyPovBucket({
      shot_scale: p.shot_scale,
      pov_angle: p.pov_angle,
      visibility: p.visibility,
      width_px: p.width_px,
      height_px: p.height_px,
    });
    baselineByEvent.set(eid, { file_name: p.file_name, decision: baseRoute.decision });
  }
  const tightCropSubstitutions = [];

  // 2. Merge optional extra tight real crops (M4 & M5: deduplicate full-frame re-encodes,
  //    keep ONE canonical frame per event_id so counts never inflate across files!)
  let deduplicatedCount = 0;
  if (opts.extraCropsDir) {
    const cropsDir = path.resolve(opts.extraCropsDir);
    if (!(await pathExists(cropsDir))) {
      throw new AdapterError('--extra-crops directory not found: ' + cropsDir, 2);
    }
    const cropFiles = (await fsp.readdir(cropsDir, { withFileTypes: true }))
      .filter((d) => d.isFile() && /\.(png|jpe?g|webp)$/i.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));

    for (const fname of cropFiles) {
      const abs = path.join(cropsDir, fname);
      const sha = await sha256File(abs);
      let dims = { width: 0, height: 0 };
      if (/\.(png|webp|jpe?g|gif)$/i.test(fname)) {
        dims = await readImageDimensions(abs);
      }
      const mEvt = /(?:HARD_)?EVT_(\d+)/i.exec(fname);
      const evtId = mEvt ? 'EVT_' + (mEvt[1].replace(/^0+/, '') || '0').padStart(4, '0') : 'CROP_' + fname.replace(/\.[^.]+$/, '');
      const parent = panelByEvent.get(evtId) || null;

      // Check whether this file is a genuine tight sub-region crop vs a full-frame re-encode!
      const parentArea = parent ? parent.width_px * parent.height_px : 0;
      const cropArea = dims.width * dims.height;
      const isFullFrameDuplicate =
        parent !== null &&
        parentArea > 0 &&
        cropArea > 0 &&
        Math.abs(dims.width - parent.width_px) <= 4 &&
        Math.abs(dims.height - parent.height_px) <= 4;

      if (isFullFrameDuplicate) {
        // M4: Full-frame re-encode (e.g. 900x1580 == 900x1580): do NOT double-count or overwrite Pass 2 POV!
        deduplicatedCount += 1;
        continue;
      }

      // Genuine tight sub-region crop (< 85% of full panel area, or standalone crop not in chapter panel map)
      const ov = inferCropPovOverride(fname);
      const shot_scale = parent ? parent.shot_scale : (ov?.shot_scale || 'MS');
      const pov_angle = parent ? parent.pov_angle : (ov?.pov_angle || 'three_quarter_right');
      // M4: Inherit quarantine visibility (silhouette / fx_heavy / motion_blur / occluded) from parent panel!
      const visibility = parent ? parent.visibility : 'clear';

      if (parent) {
        deduplicatedCount += 1;
        tightCropSubstitutions.push({
          event_id: evtId,
          replaced_file: parent.file_name,
          crop_file: fname,
          baseline_decision: baselineByEvent.get(evtId)?.decision || 'unknown',
          final_decision: null,
        });
      }
      panelByEvent.set(evtId, {
        event_id: evtId,
        source_kind: 'tight_real_crop',
        is_tight_crop: true,
        abs_path: abs,
        rel_source: toPosix(path.relative(path.dirname(chapterDir), abs)),
        file_name: fname,
        sha256: sha,
        width_px: dims.width || parent?.width_px || 0,
        height_px: dims.height || parent?.height_px || 0,
        shot_scale,
        pov_angle,
        visibility,
        parent_visibility: parent?.visibility ?? visibility,
        parent_pov_angle: parent?.pov_angle ?? pov_angle,
      });
    }
  }

  const rawCandidates = [...panelByEvent.values()].sort((a, b) => a.event_id.localeCompare(b.event_id));
  if (rawCandidates.length === 0) {
    throw new AdapterError('no appearances found for entity "' + entityId + '" in ' + wikiPath, 1);
  }

  // 3. Scan pass via fixed flat_ink_extractor.py (dhash64 + visual_watermarks + fg_frac + palette_drift_de00)
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-harvest-' + unitId + '-'));
  try {
    const scanManifestPath = path.join(tmpWork, 'scan.json');
    const tightPaths = rawCandidates.filter((c) => c.is_tight_crop).map((c) => c.abs_path);
    const scanRes = await runExtractorPy({
      python: opts.python || 'python',
      entityId: unitId,
      title,
      kind,
      inputPaths: rawCandidates.map((c) => c.abs_path),
      primaryInputs: tightPaths,
      outJson: scanManifestPath,
      noRembg: opts.noRembg === true,
      maxDim: 900,
    });
    const cropBySha = new Map();
    for (const c of scanRes.crops || []) cropBySha.set(c.sha256, c);

    // Exact SHA-256 deduplication across all frames + perceptual dHash64 deduplication (Hamming <= 3)
    // for extra crops re-encoding an already-kept panel (never silently drops distinct sequential comic panels).
    const candidates = [];
    const keptShas = new Set();
    const keptHashes = [];
    for (const cand of rawCandidates) {
      const extCrop = cropBySha.get(cand.sha256);
      if (!extCrop) {
        throw new AdapterError('extractor scan missing sha256 for ' + cand.event_id, 1);
      }
      if (keptShas.has(cand.sha256)) {
        deduplicatedCount += 1;
        continue;
      }
      const dh = extCrop.dhash64;
      if (cand.is_tight_crop && dh && keptHashes.some((prev) => hammingHex64(prev, dh) <= 3)) {
        deduplicatedCount += 1;
        continue;
      }
      keptShas.add(cand.sha256);
      if (dh) keptHashes.push(dh);
      candidates.push({ ...cand, _scanCrop: extCrop });
    }

    // 4. Fail-closed POV-bucket vs outlier-quarantine routing (JS-B3: ZERO silent outlier promotion!)
    const bucketed = [];
    const outliers = [];
    for (const cand of candidates) {
      const extCrop = cand._scanCrop;
      const route = classifyPovBucket(cand, extCrop, {
        maxDriftDe00,
        minFgFrac,
        maxAspectRatio,
      });
      const entry = {
        event_id: cand.event_id,
        source_kind: cand.source_kind,
        is_tight_crop: cand.is_tight_crop,
        abs_path: cand.abs_path,
        rel_source: cand.rel_source,
        file_name: cand.file_name,
        sha256: cand.sha256,
        dhash64: extCrop.dhash64 || null,
        width_px: cand.width_px || extCrop.width,
        height_px: cand.height_px || extCrop.height,
        shot_scale: cand.shot_scale,
        pov_angle: cand.pov_angle,
        visibility: cand.visibility,
        decision: route.decision,
        bucket: route.bucket,
        reasons: route.reasons,
        fg_frac: extCrop.fg_frac ?? null,
        palette_drift_de00: extCrop.palette_drift_de00 ?? null,
        visual_watermarks: extCrop.visual_watermarks || [],
        ink_stats: extCrop.ink_stats ?? null,
        protected_feature_px: extCrop.mask_info?.protected_feature_px ?? 0,
        magenta_substituted_px: extCrop.mask_info?.magenta_substituted_px ?? 0,
      };
      if (route.decision === 'bucket') bucketed.push(entry);
      else outliers.push(entry);
    }

    // 5. Stage new packet directories in tmpWork BEFORE touching the live unitDir (JS-M10 atomic swap!)
    const stagePacket = path.join(tmpWork, '01-model-packet');
    const stagePhotos = path.join(stagePacket, 'photos');
    const stageOutliers = path.join(stagePacket, 'outliers');
    await ensureDir(stagePhotos);
    await ensureDir(stageOutliers);

    const bucketRecords = [];
    for (const item of bucketed) {
      const destDir = path.join(stagePhotos, item.bucket);
      await ensureDir(destDir);
      const destName = (item.event_id + '__' + item.shot_scale + '__' + item.pov_angle + '__' + item.file_name).replace(/[^A-Za-z0-9._-]+/g, '_');
      const destPath = path.join(destDir, destName);
      await fsp.copyFile(item.abs_path, destPath);
      bucketRecords.push({
        ...item,
        dest_name: destName,
        dest_rel: toPosix(path.relative(stagePacket, destPath)),
        dest_abs: destPath,
      });
    }

    const outlierRecords = [];
    for (const item of outliers) {
      const destName = (item.event_id + '__OUTLIER__' + item.file_name).replace(/[^A-Za-z0-9._-]+/g, '_');
      const destPath = path.join(stageOutliers, destName);
      await fsp.copyFile(item.abs_path, destPath);
      outlierRecords.push({
        ...item,
        dest_name: destName,
        dest_rel: toPosix(path.relative(stagePacket, destPath)),
        dest_abs: destPath,
      });
    }

    // Reconcile final decisions for any Pass 4 tight-crop substitutions (R2)
    const finalDecisionByEvent = new Map();
    for (const b of bucketRecords) finalDecisionByEvent.set(b.event_id, 'bucket');
    for (const o of outlierRecords) finalDecisionByEvent.set(o.event_id, 'outlier');
    for (const sub of tightCropSubstitutions) {
      sub.final_decision = finalDecisionByEvent.get(sub.event_id) || 'deduplicated';
    }

    // 6. R3: Sample ALL clean in-bucket frames for canonical palette & protected feature colors (zero silent drops of eye/face frames!),
    //    while capping only contact-sheet.png rows at 10 (prioritizing tight crops + richest protected-feature frames).
    const allCleanOrdered = [
      ...bucketRecords.filter((x) => x.is_tight_crop),
      ...bucketRecords.filter((x) => !x.is_tight_crop),
    ];

    const stagePalettePath = path.join(stagePacket, 'palette-ink-manifest.json');
    const stageContactPath = path.join(stagePacket, 'contact-sheet.png');
    const stageSvgPath = path.join(stagePacket, unitId + '-schematic.svg');

    let finalExt = {
      canonical_palette: [],
      protected_features: [],
      palette_source_mode: 'none',
      palette_source_crops: [],
      silhouette_source_crop: null,
      silhouette_fg_frac: null,
      silhouette_quality_status: 'NONE',
      matte_methods_used: [],
      crops: [],
    };
    if (allCleanOrdered.length > 0) {
      const repPrimary = allCleanOrdered.filter((x) => x.is_tight_crop).map((x) => x.dest_abs);
      finalExt = await runExtractorPy({
        python: opts.python || 'python',
        entityId: unitId,
        title,
        kind,
        inputPaths: allCleanOrdered.map((x) => x.dest_abs),
        primaryInputs: repPrimary,
        packetDir: stagePacket,
        outJson: stagePalettePath,
        contactSheet: stageContactPath,
        svgOut: stageSvgPath,
        noRembg: opts.noRembg === true,
        maxSheetRows: 10,
      });
      // M1 gate: verify measured magenta substitution is literally 0 across all extracted crops!
      const totalMagentaSub = (finalExt.crops || []).reduce((acc, c) => acc + (c.mask_info?.magenta_substituted_px || 0), 0);
      if (totalMagentaSub > 0) {
        throw new AdapterError('MAGENTA_SUBSTITUTION_REGRESSION: measured ' + totalMagentaSub + ' substituted magenta px', 1);
      }
    }

    // 7. Build quarantine-manifest.json, coverage-map.json/.md, unit.json (merged!), and contract.json in staging
    const ts = new Date().toISOString();
    const quarantineManifest = {
      schema: DUP_HARVEST_SCHEMA,
      unit_id: unitId,
      entity_id: entityId,
      policy: {
        max_drift_de00: maxDriftDe00,
        min_fg_frac: minFgFrac,
        max_aspect_ratio: maxAspectRatio,
      },
      quarantined_count: outlierRecords.length,
      entries: outlierRecords.map((o) => ({
        event_id: o.event_id,
        file: o.dest_rel,
        source: o.rel_source,
        sha256: o.sha256,
        shot_scale: o.shot_scale,
        pov_angle: o.pov_angle,
        visibility: o.visibility,
        fg_frac: o.fg_frac,
        palette_drift_de00: o.palette_drift_de00,
        visual_watermarks: o.visual_watermarks,
        reasons: o.reasons,
      })),
    };
    await writeJsonAtomic(path.join(stageOutliers, 'quarantine-manifest.json'), quarantineManifest);

    const bucketsSummary = {};
    for (const bucket of POV_BUCKETS) {
      const items = bucketRecords.filter((x) => x.bucket === bucket);
      const byScale = {};
      for (const sc of SHOT_SCALES) byScale[sc] = 0;
      for (const it of items) byScale[it.shot_scale] = (byScale[it.shot_scale] || 0) + 1;
      const density = items.length >= 2 ? 'dense' : items.length === 1 ? 'sparse' : 'missing';
      bucketsSummary[bucket] = {
        count: items.length,
        density,
        by_scale: byScale,
        files: items.map((it) => ({
          event_id: it.event_id,
          file: it.dest_rel,
          source_kind: it.source_kind,
          shot_scale: it.shot_scale,
          pov_angle: it.pov_angle,
          visibility: it.visibility,
          sha256: it.sha256,
          dhash64: it.dhash64,
          palette_drift_de00: it.palette_drift_de00,
        })),
      };
    }
    const denseBuckets = POV_BUCKETS.filter((b) => bucketsSummary[b].count >= 2);
    const sparseBuckets = POV_BUCKETS.filter((b) => bucketsSummary[b].count === 1);
    const missingBuckets = POV_BUCKETS.filter((b) => bucketsSummary[b].count === 0);

    const coverageMap = {
      schema: DUP_HARVEST_SCHEMA,
      generated_at: ts,
      unit_id: unitId,
      entity_id: entityId,
      kind,
      title,
      totals: {
        harvested: candidates.length,
        in_bucket: bucketRecords.length,
        outliers: outlierRecords.length,
        deduplicated: deduplicatedCount,
      },
      dense_buckets: denseBuckets,
      sparse_buckets: sparseBuckets,
      missing_buckets: missingBuckets,
      tight_crop_substitutions: tightCropSubstitutions,
      palette_source_mode: finalExt.palette_source_mode || 'none',
      palette_source_crops: finalExt.palette_source_crops || [],
      silhouette_source_crop: finalExt.silhouette_source_crop || null,
      silhouette_fg_frac: finalExt.silhouette_fg_frac ?? null,
      silhouette_quality_status: finalExt.silhouette_quality_status || 'NONE',
      matte_methods_used: finalExt.matte_methods_used || [],
      buckets: bucketsSummary,
      canonical_palette: finalExt.canonical_palette || [],
      protected_features: finalExt.protected_features || [],
      outlier_entries: outlierRecords.map((o) => ({
        event_id: o.event_id,
        dest_name: o.dest_name,
        shot_scale: o.shot_scale,
        pov_angle: o.pov_angle,
        visibility: o.visibility,
        palette_drift_de00: o.palette_drift_de00,
        reasons: o.reasons,
      })),
    };
    await writeJsonAtomic(path.join(stagePacket, 'coverage-map.json'), coverageMap);
    await writeBufferAtomic(path.join(stagePacket, 'coverage-map.md'), Buffer.from(renderCoverageMapMd(coverageMap), 'utf8'));

    const matteNote = (finalExt.matte_methods_used || []).join(', ') || 'none';
    const sampledCount = (finalExt.palette_source_crops || []).length;
    const anchorFrame = bucketRecords.find((x) => x.width_px > 0 && x.height_px > 0) || null;
    const provenance = [
      {
        key: 'source_reference_photos',
        state: 'LOCKED_REAL_HARD',
        ...(anchorFrame ? { dimensions: { width_px: anchorFrame.width_px, height_px: anchorFrame.height_px } } : {}),
        source: 'ComixLibrary:' + series + '/' + chapter + ' (' + bucketRecords.length + ' clean POV-bucketed frames across ' + (POV_BUCKETS.length - missingBuckets.length) + ' buckets, ' + outlierRecords.length + ' quarantined in outliers/, ' + deduplicatedCount + ' duplicate(s) collapsed)',
        note: 'All images in 01-model-packet/photos/ are SHA-256 verified real raster frames with zero corner watermark banners and zero silent outlier promotions.',
      },
      {
        key: 'canonical_palette_and_protected_features',
        state: 'DERIVED_DETERMINISTIC',
        source: '01-model-packet/palette-ink-manifest.json (stage0-anvil-extractor/2.0)',
        note: 'Derived via ' + (finalExt.palette_source_mode || 'none') + ' from ' + sampledCount + ' sampled frame(s) using matte=' + matteNote + '; ' + (finalExt.canonical_palette || []).length + ' CIE Lab D65 body medoids, ' + (finalExt.protected_features || []).length + ' protected feature medoids, 0 measured magenta substitutions.',
      },
      {
        key: 'orthographic_silhouette_schematic',
        state: finalExt.silhouette_quality_status === 'CLEAN' ? 'DERIVED_DETERMINISTIC' : 'RADAR_PING_OPEN',
        source: '01-model-packet/' + unitId + '-schematic.svg',
        note: 'Deterministic silhouette width profile extracted from ' + (finalExt.silhouette_source_crop || 'none') + ' (status=' + (finalExt.silhouette_quality_status || 'NONE') + ', fg=' + (finalExt.silhouette_fg_frac != null ? (finalExt.silhouette_fg_frac * 100).toFixed(1) + '%' : '-') + ', matte=' + matteNote + ').',
      },
    ];
    if (finalExt.silhouette_quality_status && finalExt.silhouette_quality_status !== 'CLEAN') {
      provenance.push({
        key: 'draft_silhouette_high_fg',
        state: 'RADAR_PING_OPEN',
        source: '01-model-packet/' + unitId + '-schematic.svg',
        note: 'No clean isolated tight entity crop with fg <= 65% was available (status=' + finalExt.silhouette_quality_status + ', best fg=' + (finalExt.silhouette_fg_frac != null ? (finalExt.silhouette_fg_frac * 100).toFixed(1) + '%' : '-') + '); schematic is stamped DRAFT until a tighter isolated crop is supplied.',
      });
    }
    if (missingBuckets.length > 0) {
      provenance.push({
        key: 'missing_pov_buckets',
        state: 'RADAR_PING_OPEN',
        source: '01-model-packet/coverage-map.json',
        note: 'Zero frames observed yet in POV bucket(s): ' + missingBuckets.join(', ') + '. Harvest additional chapters to close.',
      });
    }
    if (kind === 'prop' && bucketRecords.length < 3) {
      provenance.push({
        key: 'prop_min_photos_gap',
        state: 'RADAR_PING_OPEN',
        source: '01-model-packet/coverage-map.json',
        note: 'Only ' + bucketRecords.length + ' clean non-outlier frame(s) available (< 3 prop_min_photos gate); quarantined outliers were NOT promoted.',
      });
    }

    const featSummary = (finalExt.protected_features || []).map((f) => f.role + '=' + f.hex).join(', ') || 'none';
    const contractJson = {
      schema_version: '2.0',
      unit_id: unitId,
      kind,
      title,
      summary: 'Evidence-backed DUP v2 packet for ' + title + ' harvested from ' + series + '/' + chapter + ' (' + bucketRecords.length + ' POV-bucketed refs, ' + outlierRecords.length + ' quarantined outliers).',
      acceptance_criteria: [
        'Reference pack contains ' + bucketRecords.length + ' verified real raster frames partitioned into canonical POV buckets under photos/ (zero watermarked or silently promoted outliers).',
        'Outlier frames (' + outlierRecords.length + ') are quarantined under outliers/ with explicit deterministic reasons.',
        'Protected high-contrast feature colors (' + featSummary + ') preserved with 0 measured neon-magenta substitution.',
        'Silhouette schematic (' + unitId + '-schematic.svg from ' + (finalExt.silhouette_source_crop || 'none') + ') and Coverage Map (coverage-map.json) are derived deterministically (matte=' + matteNote + ').',
      ],
      source_adapter: {
        schema: DUP_HARVEST_SCHEMA,
        series,
        chapter,
        entity_id: entityId,
        harvested_at: ts,
        palette_source_mode: finalExt.palette_source_mode || 'none',
        palette_source_crops: finalExt.palette_source_crops || [],
        silhouette_source_crop: finalExt.silhouette_source_crop || null,
        silhouette_quality_status: finalExt.silhouette_quality_status || 'NONE',
        tight_crop_substitutions: tightCropSubstitutions,
        matte_methods_used: finalExt.matte_methods_used || [],
        coverage_map: 'coverage-map.json',
        quarantine_manifest: 'outliers/quarantine-manifest.json',
        palette_ink_manifest: 'palette-ink-manifest.json',
        contact_sheet: 'contact-sheet.png',
        schematic_svg: unitId + '-schematic.svg',
      },
      canonical_palette: finalExt.canonical_palette || [],
      protected_features: finalExt.protected_features || [],
      provenance,
    };
    await writeJsonAtomic(path.join(stagePacket, 'contract.json'), contractJson);

    // 8. Commit staged packet into live unitDir cleanly (JS-M10: merge unit.json & swap packet dir!)
    const grammarPath = await ensureDupWorldGrammar(outWorldDir, series, series.replace(/_/g, ' ') + ' — DUP v2 World');
    const unitDir = path.join(outWorldDir, 'units', unitId);
    const packetDir = path.join(unitDir, '01-model-packet');
    await ensureDir(unitDir);
    for (const sibling of ['02-wip', '03-dailies', '04-reviews', '05-published']) {
      await ensureDir(path.join(unitDir, sibling));
    }

    const unitJsonPath = path.join(unitDir, 'unit.json');
    let existingUnit = {};
    if (await pathExists(unitJsonPath)) {
      try { existingUnit = readJsonStrict(unitJsonPath); } catch { existingUnit = {}; }
    }
    const unitJson = {
      ...existingUnit,
      schema_version: '2.0',
      unit_id: unitId,
      kind,
      title,
      world: slugifyUnitId(series),
      created_at: existingUnit.created_at || ts,
      updated_at: ts,
      variants: Array.isArray(existingUnit.variants) && existingUnit.variants.length > 0
        ? existingUnit.variants
        : [{ id: '@state_base', label: 'Base appearance harvested from ' + chapter }],
    };
    await writeJsonAtomic(unitJsonPath, unitJson);

    await fsp.rm(packetDir, { recursive: true, force: true });
    await fsp.cp(stagePacket, packetDir, { recursive: true });

    // 9. Optional immediate verification via external dupCheckScript (if provided)
    let dupCheck = null;
    if (opts.verifyDupScript) {
      const dupScript = path.resolve(opts.verifyDupScript);
      if (!(await pathExists(dupScript))) {
        throw new AdapterError('verify-dup script not found: ' + dupScript, 2);
      }
      try {
        const { stdout } = await execFileAsync(
          process.execPath,
          [dupScript, 'check', '--project', outWorldDir, '--unit', unitId, '--stage', 'packet', '--json'],
          { maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        );
        const parsed = JSON.parse(stdout);
        dupCheck = parsed?.report ?? parsed;
      } catch (err) {
        const outText = (err.stdout || '').toString().trim();
        try {
          const parsed = JSON.parse(outText);
          dupCheck = parsed?.report ?? parsed;
        } catch {
          throw new AdapterError('dup.mjs check failed: ' + (err.stderr || err.message || outText).toString().trim(), 1);
        }
      }
      if (!dupCheck?.ok) {
        throw new AdapterError('dup.mjs check FAILED for ' + unitId + ': ' + JSON.stringify(dupCheck?.failures || []), 1);
      }
    }

    const eventsPath = await appendAdapterEvents(chapterDir, [
      {
        schema: DUP_HARVEST_SCHEMA,
        event: 'entity.dup_harvest',
        timestamp: ts,
        series,
        chapter,
        payload: {
          entity_id: entityId,
          unit_id: unitId,
          kind,
          out_world: toPosix(outWorldDir),
          unit_dir: toPosix(unitDir),
          in_bucket: bucketRecords.length,
          outliers: outlierRecords.length,
          deduplicated: deduplicatedCount,
          dense_buckets: denseBuckets,
          missing_buckets: missingBuckets,
          silhouette_source_crop: finalExt.silhouette_source_crop || null,
          protected_features: (finalExt.protected_features || []).map((f) => ({ role: f.role, hex: f.hex })),
          dup_check_ok: dupCheck ? dupCheck.ok : null,
        },
      },
    ]);

    return {
      ok: true,
      worldDir: outWorldDir,
      grammarPath,
      unitDir,
      packetDir,
      coverageJsonPath: path.join(packetDir, 'coverage-map.json'),
      coverageMdPath: path.join(packetDir, 'coverage-map.md'),
      contactSheetPath: path.join(packetDir, 'contact-sheet.png'),
      schematicSvgPath: path.join(packetDir, unitId + '-schematic.svg'),
      paletteManifestPath: path.join(packetDir, 'palette-ink-manifest.json'),
      eventsPath,
      totals: coverageMap.totals,
      denseBuckets,
      missingBuckets,
      silhouetteSourceCrop: finalExt.silhouette_source_crop || null,
      protectedFeatures: finalExt.protected_features || [],
      dupCheck,
    };
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true }).catch(() => {});
  }
}
