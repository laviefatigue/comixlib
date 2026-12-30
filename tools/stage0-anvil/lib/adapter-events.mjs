// Event-driven Comix Source Adapter: Pass 0 -> Pass 1 -> Pass 2 -> Pass 3.
//
// Pass 0: panel.sliced     -> audit/slice 01_derived_hards/, emit panel_sliced_manifest.json + events
// Pass 1: panel.observed   -> agnostic per-image visual observation with strict closed POV/scale enums
// Pass 2: panel.wikilinked -> sliding-window entity resolution + per-image EVT_XXXX.md with [[wikilinks]]
// Pass 3: chapter.review   -> single-session review packet (JSON + MD) with D7 coverage & D8 entity bank

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ensureDir,
  listJsonFiles,
  pathExists,
  readJsonStrict,
  sha256File,
  toPosix,
  writeBufferAtomic,
  writeJsonAtomic,
} from './fs-util.mjs';
import { runSliceGate } from './slice-gate.mjs';
import { readImageDimensions } from './webp-design-doc.mjs';
import { findWatermarks } from './validate-ledger.mjs';
import {
  CHAPTER_REVIEW_SCHEMA,
  EVENT_ID_RE,
  PANEL_OBSERVED_SCHEMA,
  PANEL_SLICED_SCHEMA,
  PANEL_WIKILINKED_SCHEMA,
  POV_ANGLES,
  SHOT_SCALES,
  VISIBILITY_STATES,
  classifyPovBucket,
  isNonEmptyString,
  normalizeEventId,
  validatePanelObserved,
} from './panel-enums.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTRACTOR_PY = path.join(__dirname, 'flat_ink_extractor.py');

export class AdapterError extends Error {
  constructor(message, exitCode = 2) {
    super(message);
    this.name = 'AdapterError';
    this.exitCode = exitCode;
  }
}

// ---------------------------------------------------------------------------
// Helpers: PNG dimensions, event log, YAML/markdown escaping
// ---------------------------------------------------------------------------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export { readImageDimensions };

export async function readPngDimensions(filePath) {
  try {
    const { width, height } = await readImageDimensions(filePath);
    return { width, height };
  } catch (err) {
    throw new AdapterError(`not a valid image file: ${filePath} (${err.message})`);
  }
}

export async function appendAdapterEvents(chapterDir, events) {
  if (!events || events.length === 0) return;
  const eventsPath = path.join(chapterDir, '02_canon_wiki_index', 'events', 'adapter_events.jsonl');
  await ensureDir(path.dirname(eventsPath));
  const lines = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  await fsp.appendFile(eventsPath, lines, 'utf8');
  return eventsPath;
}

function nowIso() {
  return new Date().toISOString();
}

function extractSeqFromName(filename, fallbackIdx) {
  const m = /(?:HARD_)?EVT_(\d+)/i.exec(filename);
  if (m) return Number(m[1]);
  const mBox = /(?:page|panel|box|part|img)[_-]?(\d+)/i.exec(filename);
  if (mBox) return Number(mBox[1]);
  return fallbackIdx + 1;
}

async function scanVisualWatermarks(filePaths, python = 'python') {
  const map = new Map();
  if (!filePaths.length) return map;
  const tmpFile = path.join(os.tmpdir(), 'stage0-wm-' + process.pid + '-' + Date.now() + '.json');
  try {
    await execFileAsync(
      python,
      [EXTRACTOR_PY, '--scan-watermarks-only', '--inputs', ...filePaths, '--out-json', tmpFile],
      { maxBuffer: 16 * 1024 * 1024, windowsHide: true },
    );
    const data = readJsonStrict(tmpFile);
    for (const row of data.files || []) {
      map.set(row.file, { dhash64: row.dhash64, visual_watermarks: row.visual_watermarks || [] });
    }
  } finally {
    await fsp.rm(tmpFile, { force: true }).catch(() => {});
  }
  return map;
}

function mdCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

function yamlQuote(v) {
  return JSON.stringify(String(v ?? ''));
}

// ---------------------------------------------------------------------------
// Pass 0: panel.sliced
// ---------------------------------------------------------------------------
export async function runPanelSliced(opts) {
  const chapterDir = path.resolve(opts.chapterDir);
  const series = opts.series || path.basename(path.dirname(chapterDir));
  const chapter = opts.chapter || path.basename(chapterDir);
  const hardsDir = opts.hardsDir ? path.resolve(opts.hardsDir) : path.join(chapterDir, '01_derived_hards');
  const maxHeight = Number(opts.maxHeight ?? 4200);
  const minEdge = Number(opts.minEdge ?? 150);

  if (opts.slice) {
    const srcDir = opts.sourceDir ? path.resolve(opts.sourceDir) : path.join(chapterDir, '00_source_as_is');
    if (!(await pathExists(srcDir))) {
      throw new AdapterError(`source strips directory not found: ${srcDir}`);
    }
    // JS-B1: stage into a temp seriesDir/outDir matching slice-gate.mjs exact contract, then promote into hardsDir
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'stage0-panel-slice-'));
    try {
      const stageSeries = path.join(tmpRoot, 'series');
      const stageHards = path.join(stageSeries, chapter, '01_derived_hards');
      const stageOut = path.join(tmpRoot, 'out');
      await ensureDir(stageHards);
      const rawFiles = (await fsp.readdir(srcDir, { withFileTypes: true }))
        .filter((d) => d.isFile() && /\.(png|jpe?g|webp)$/i.test(d.name))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
      if (rawFiles.length === 0) {
        throw new AdapterError(`no source images found in ${srcDir}`);
      }
      for (const rf of rawFiles) {
        await fsp.copyFile(path.join(srcDir, rf), path.join(stageHards, rf));
      }
      await runSliceGate({
        seriesDir: stageSeries,
        outDir: stageOut,
        chapter,
        minDim: minEdge,
        maxHeight,
        pythonExe: opts.python,
      });
      const gatedDir = path.join(stageOut, 'chapters', chapter, '01_gated_hards');
      await ensureDir(hardsDir);
      const gatedFiles = (await fsp.readdir(gatedDir, { withFileTypes: true }))
        .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.png'))
        .map((d) => d.name)
        .sort((a, b) => a.localeCompare(b));
      for (const gf of gatedFiles) {
        await fsp.copyFile(path.join(gatedDir, gf), path.join(hardsDir, gf));
      }
    } finally {
      await fsp.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  }

  if (!(await pathExists(hardsDir))) {
    throw new AdapterError(`01_derived_hards directory not found: ${hardsDir}`);
  }

  const entries = (await fsp.readdir(hardsDir, { withFileTypes: true }))
    .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.png'))
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));

  if (entries.length === 0) {
    throw new AdapterError(`no PNG panel images found in ${hardsDir}`);
  }

  const absPaths = entries.map((fn) => path.join(hardsDir, fn));
  const wmScanMap = opts.skipWatermarkScan ? new Map() : await scanVisualWatermarks(absPaths, opts.python || 'python');

  const panels = [];
  const events = [];
  const seenEventIds = new Set();
  const ts = nowIso();
  let passCount = 0;
  let warnCount = 0;
  let visualWatermarkCount = 0;

  for (let i = 0; i < entries.length; i++) {
    const fileName = entries[i];
    const absPath = absPaths[i];
    const { width, height } = await readPngDimensions(absPath);
    const sha256 = await sha256File(absPath);
    const seq = extractSeqFromName(fileName, i);
    const event_id = normalizeEventId(fileName, seq);
    if (seenEventIds.has(event_id)) {
      throw new AdapterError(`DUPLICATE_EVENT_ID: multiple files map to ${event_id} (duplicate file: ${fileName})`, 1);
    }
    seenEventIds.add(event_id);
    const source_event_id = /HARD_EVT_\d+/i.exec(fileName)?.[0] ?? event_id;
    const aspect_ratio = Number((height / Math.max(1, width)).toFixed(3));
    const scanInfo = wmScanMap.get(fileName) || { dhash64: null, visual_watermarks: [] };
    const visual_watermarks = scanInfo.visual_watermarks || [];
    if (visual_watermarks.length > 0) visualWatermarkCount += 1;

    const warnings = [];
    if (height > maxHeight) warnings.push(`height ${height}px exceeds maxHeight ${maxHeight}px`);
    if (Math.min(width, height) < minEdge) warnings.push(`min edge ${Math.min(width, height)}px below minEdge ${minEdge}px`);
    if (visual_watermarks.length > 0) {
      warnings.push(`visual_watermark_banner(${visual_watermarks.map((w) => w.corner).join(',')})`);
    }
    const verdict = warnings.length === 0 ? 'PASS' : 'WARN';
    if (verdict === 'PASS') passCount += 1;
    else warnCount += 1;

    const image_rel = toPosix(path.relative(chapterDir, absPath));
    const record = {
      event_seq: seq,
      event_id,
      source_event_id,
      image_file: image_rel,
      file_name: fileName,
      width_px: width,
      height_px: height,
      aspect_ratio,
      image_sha256: sha256,
      dhash64: scanInfo.dhash64,
      visual_watermarks,
      slice_verdict: verdict,
      warnings,
    };
    panels.push(record);
    events.push({
      schema: PANEL_SLICED_SCHEMA,
      event: 'panel.sliced',
      timestamp: ts,
      series,
      chapter,
      event_id,
      payload: record,
    });
  }

  panels.sort((a, b) => a.event_seq - b.event_seq || a.event_id.localeCompare(b.event_id));

  const manifest = {
    schema: PANEL_SLICED_SCHEMA,
    generated_at: ts,
    series,
    chapter,
    chapter_dir: toPosix(chapterDir),
    hards_dir: toPosix(hardsDir),
    thresholds: { max_height_px: maxHeight, min_edge_px: minEdge },
    counts: {
      total: panels.length,
      pass: passCount,
      warn: warnCount,
      visual_watermarks: visualWatermarkCount,
    },
    panels,
  };

  const outPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_sliced_manifest.json');
  await writeJsonAtomic(outPath, manifest);
  const eventsPath = await appendAdapterEvents(chapterDir, events);

  return {
    ok: true,
    manifestPath: outPath,
    eventsPath,
    counts: manifest.counts,
    manifest,
  };
}

// ---------------------------------------------------------------------------
// Pass 1: panel.observed (agnostic visual observation + strict closed enums)
// ---------------------------------------------------------------------------
function inferShotScale(text, width, height) {
  const t = String(text ?? '').toLowerCase();
  if (/extreme\s+close[- ]?up|eyes\s+only|pupil|iris|glint\s+in\s+his\s+eye|hilt\s+detail/.test(t)) return 'ECU';
  if (/close[- ]?up|face\s+fills|headshot|portrait|chin|jaw|staring\s+intently|grimac/.test(t)) return 'CU';
  if (/insert|sword\s+slams|blade\s+glow|emblem|dagger\s+held/.test(t) && !/full[- ]?body|battlefield/.test(t)) {
    if (/only|blade|hilt|dagger|weapon/.test(t) && !/standing|walking|lunging/.test(t)) return 'INSERT_DETAIL';
  }
  if (/extreme\s+wide|distant|horizon|entire\s+battlefield|panoramic|army\s+of/.test(t)) return 'EWS';
  if (/wide\s+shot|hillside|full[- ]?body|airborne|leaping|mid[- ]?air|standing\s+on|landing|crater|ground\s+explosion/.test(t)) {
    return height > width * 2.2 ? 'WS' : 'MWS';
  }
  if (/chest|shoulders|bust|upper\s+body|neck/.test(t)) return 'MCU';
  if (/waist|torso|swings|parries|clashes|blocks|slashes|draws/.test(t)) return 'MS';
  if (height >= width * 2.6) return 'WS';
  if (height <= width * 1.15) return 'CU';
  return 'MS';
}

function inferPovAngle(text) {
  const t = String(text ?? '').toLowerCase();
  if (/silhouette|shadowed\s+figure|obscured\s+in\s+smoke/.test(t)) return 'silhouette_obscured';
  if (/upside[- ]?down|mid[- ]?air|spiral|spinning|airborne|lunges\s+diagonally|dynamic\s+tilt/.test(t)) return 'dutch_dynamic';
  if (/overhead|bird'?s[- ]?eye|top[- ]?down|from\s+directly\s+above/.test(t)) return 'overhead_top';
  if (/from\s+above|high[- ]?angle|looking\s+down\s+at/.test(t)) return 'high_angle';
  if (/from\s+below|low[- ]?angle|looking\s+up\s+at|towering/.test(t)) return 'low_angle';
  if (/from\s+behind|rear\s+view|back\s+turned|over\s+his\s+shoulder|back\s+facing/.test(t)) {
    return /shoulder|angled|three[- ]?quarter/.test(t) ? 'three_quarter_back' : 'back';
  }
  if (/profile|side\s+view/.test(t)) {
    return /facing\s+left|to\s+the\s+left/.test(t) ? 'profile_left' : 'profile_right';
  }
  if (/facing\s+forward|straight\s+ahead|head[- ]?on|staring\s+directly|front\s+view|eyes\s+locked\s+forward/.test(t)) return 'front';
  if (/to\s+the\s+left|angled\s+left|facing\s+left|leftward/.test(t)) return 'three_quarter_left';
  if (/to\s+the\s+right|angled\s+right|facing\s+right|rightward/.test(t)) return 'three_quarter_right';
  return 'three_quarter_right';
}

function inferVisibility(text) {
  const t = String(text ?? '').toLowerCase();
  if (/silhouette|pure\s+black\s+outline/.test(t)) return 'silhouette';
  if (/motion\s+blur|blurred\s+streak|afterimage|speed[- ]?blur/.test(t)) return 'motion_blur';
  if (/explosion|blinding\s+flash|engulfed\s+in\s+aura|heavy\s+energy\s+burst|shockwave\s+obscur|radial\s+ground\s+explosion|massive\s+energy/.test(t)) return 'fx_heavy';
  if (/obscured|hidden\s+behind|occluded|covered\s+by\s+dust|buried\s+in\s+smoke/.test(t)) return 'occluded';
  if (/partial|cropped\s+at|only\s+his\s+hand|only\s+the\s+tip|edge\s+of\s+frame/.test(t)) return 'partial';
  return 'clear';
}

const NON_VISUAL_PSEUDO_ENTITIES = new Set(['Offscreen', 'Narrator', 'SFX', 'Unknown_Speaker']);

function inferSubjectRole(entityId) {
  const id = String(entityId ?? '');
  if (/^WEAP_/i.test(id)) return 'weapon';
  if (/^PROP_|^ITEM_/i.test(id)) return 'prop';
  if (/^CREA_/i.test(id)) return 'creature';
  if (/^FX_/i.test(id)) return 'effect';
  if (/^LOC_|(?:^|_)(?:fortress|castle|keep|citadel|village|city|battlefield|valley|forest|hall|palace|camp|gate)(?:$|_)/i.test(id)) return 'environment';
  if (/(?:^|_)(?:lord|knight|warrior|swordsman|officer|commander|figure|soldier|soldiers|mage|mercenary|count|duke|king|prince|assassin|attendant)(?:$|_)/i.test(id)) return 'character';
  if (/(?:^|_)(?:sword|greatsword|longsword|blade|dagger|spear|bow|axe|shield|lance|staff|mace|hammer|halberd)(?:$|_)/i.test(id)) return 'weapon';
  if (/(?:^|_)(?:banner|carriage|scroll|letter|ring|amulet|potion|chest|coin)(?:$|_)/i.test(id)) return 'prop';
  if (/(?:^|_)(?:horse|wolf|dragon|beast|mount|monster)(?:$|_)/i.test(id)) return 'creature';
  if (/(?:^|_)(?:aura|mana|explosion)(?:$|_)/i.test(id)) return 'effect';
  return 'character';
}

function loadRegistryVisualMap(registryPath, explicit = false) {
  const map = new Map();
  if (!registryPath) return map;
  if (!fs.existsSync(registryPath)) {
    if (explicit) throw new AdapterError(`registry file not found: ${registryPath}`, 2);
    return map;
  }
  let reg;
  try {
    reg = readJsonStrict(registryPath);
  } catch (err) {
    if (explicit) throw new AdapterError(`failed to read registry ${registryPath}: ${err.message}`, 2);
    return map;
  }
  const all = [
    ...(Array.isArray(reg.characters) ? reg.characters : []),
    ...(Array.isArray(reg.weapons) ? reg.weapons : []),
    ...(Array.isArray(reg.items) ? reg.items : []),
    ...(Array.isArray(reg.entities) ? reg.entities : []),
  ];
  for (const item of all) {
    const id = item.canonical_id || item.entity_id || item.id;
    if (!id) continue;
    const cues = [
      item.visual_signature,
      item.visual_summary,
      item.appearance,
      item.silhouette,
      item.description,
    ].filter(isNonEmptyString);
    if (cues.length) map.set(id, cues.join('; '));
  }
  if (reg.entities && typeof reg.entities === 'object' && !Array.isArray(reg.entities)) {
    for (const [id, info] of Object.entries(reg.entities)) {
      const cues = [info?.visual_signature, info?.appearance, info?.role, info?.costume, info?.notes].filter(isNonEmptyString);
      if (cues.length) map.set(id, cues.join('; '));
    }
  }
  return map;
}

function stripWikilinksAgnostic(text, entityToHandle) {
  let out = String(text ?? '');
  out = out.replace(/\[\[([^\]]+)\]\]/g, (_, rawName) => {
    const clean = rawName.trim();
    return entityToHandle.get(clean) || 'UNIDENTIFIED_SUBJECT';
  });
  return out;
}

function buildAgnosticFromLedgerEntry(panel, ledgerEntry, visualMap) {
  const trackA = ledgerEntry?.track_a_happening ?? {};
  const rawEntities = (Array.isArray(trackA.entities_present) ? trackA.entities_present : [])
    .filter((id) => isNonEmptyString(id) && !NON_VISUAL_PSEUDO_ENTITIES.has(id));
  const entityToHandle = new Map();
  let charIdx = 0;
  let weapIdx = 0;
  let propIdx = 0;

  const subjects = rawEntities.map((entId) => {
    const role = inferSubjectRole(entId);
    let handle;
    if (role === 'weapon') handle = `WEAP_${String(++weapIdx).padStart(2, '0')}`;
    else if (role === 'prop') handle = `PROP_${String(++propIdx).padStart(2, '0')}`;
    else handle = `SUBJ_${String(++charIdx).padStart(2, '0')}`;
    entityToHandle.set(entId, handle);

    const rawAction = String(trackA.literal_action ?? '');
    const envText = String(trackA.environment_and_props ?? '');
    const combinedText = `${rawAction} ${envText}`;
    let subjScale = inferShotScale(combinedText, panel.width_px, panel.height_px);
    if (role === 'weapon' && subjScale === 'CU' && !/dagger|hilt|blade/.test(rawAction.toLowerCase())) {
      subjScale = 'MS';
    }
    const subjPov = inferPovAngle(combinedText);
    const subjVis = inferVisibility(combinedText);
    const rawCue = visualMap.get(entId) || `observed ${role} figure in frame`;
    const agnosticCue = rawCue.replace(/\[\[([^\]]+)\]\]/g, 'subject');

    return {
      handle,
      role,
      shot_scale: subjScale,
      pov_angle: subjPov,
      visibility: subjVis,
      visual_cues: agnosticCue,
    };
  });

  const literalRaw = isNonEmptyString(trackA.literal_action)
    ? trackA.literal_action
    : `Visual comic panel (${panel.width_px}x${panel.height_px}) depicting scene framing.`;
  const agnosticLiteral = stripWikilinksAgnostic(literalRaw, entityToHandle);
  const envRaw = isNonEmptyString(trackA.environment_and_props)
    ? stripWikilinksAgnostic(trackA.environment_and_props, entityToHandle)
    : '';

  const panelScale = inferShotScale(`${literalRaw} ${envRaw}`, panel.width_px, panel.height_px);
  const panelPov = inferPovAngle(`${literalRaw} ${envRaw}`);
  const panelVis = inferVisibility(`${literalRaw} ${envRaw}`);

  return {
    schema: PANEL_OBSERVED_SCHEMA,
    event_id: panel.event_id,
    source_event_id: panel.source_event_id,
    event_seq: panel.event_seq,
    image_file: panel.image_file,
    image_sha256: panel.image_sha256,
    width_px: panel.width_px,
    height_px: panel.height_px,
    shot_scale: panelScale,
    pov_angle: panelPov,
    visibility: panelVis,
    visual_literal: agnosticLiteral,
    environment_literal: envRaw,
    visible_sfx: Array.isArray(trackA.visible_sfx) ? trackA.visible_sfx : [],
    subjects,
    observer_mode: 'bootstrap_from_sighted_ledger',
  };
}

export async function runPanelObserved(opts) {
  const chapterDir = path.resolve(opts.chapterDir);
  const slicedPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_sliced_manifest.json');
  if (!(await pathExists(slicedPath))) {
    throw new AdapterError(`Pass 0 manifest missing: run panel.sliced first (${slicedPath})`);
  }
  const sliced = readJsonStrict(slicedPath);
  const series = opts.series || sliced.series;
  const chapter = opts.chapter || sliced.chapter;
  const strictAgnostic = opts.strictAgnostic !== false;

  const slicedSha = await sha256File(slicedPath);
  const explicitRegistry = Boolean(opts.registryPath);
  const registryPath = opts.registryPath
    ? path.resolve(opts.registryPath)
    : path.join(path.dirname(chapterDir), 'wiki', 'entity_resolution_registry.json');
  const visualMap = loadRegistryVisualMap(registryPath, explicitRegistry);
  const forbiddenCanonicalIds = [...visualMap.keys()];

  const observationsById = new Map();
  const failures = [];
  const observerMode = opts.observationsPath ? 'external_observations' : 'bootstrap_from_ledger';

  if (opts.observationsPath) {
    const obsPath = path.resolve(opts.observationsPath);
    const stat = await fsp.stat(obsPath).catch(() => null);
    if (!stat) throw new AdapterError(`observations input not found: ${obsPath}`);
    let rawList = [];
    if (stat.isDirectory()) {
      const files = await listJsonFiles(obsPath);
      for (const f of files) {
        const doc = readJsonStrict(f);
        if (Array.isArray(doc)) rawList.push(...doc);
        else if (Array.isArray(doc.observations)) rawList.push(...doc.observations);
        else rawList.push(doc);
      }
    } else {
      const doc = readJsonStrict(obsPath);
      if (Array.isArray(doc)) rawList = doc;
      else if (Array.isArray(doc.observations)) rawList = doc.observations;
      else rawList = [doc];
    }
    for (const item of rawList) {
      const eid = normalizeEventId(item?.event_id ?? item?.source_event_id);
      if (observationsById.has(eid)) {
        failures.push({
          event_id: eid,
          code: 'DUPLICATE_OBSERVATION',
          field: 'event_id',
          message: `duplicate observation supplied for ${eid}`,
        });
        continue;
      }
      observationsById.set(eid, item);
    }
  } else if (opts.bootstrapFromLedger) {
    const ledgerPath = path.resolve(opts.bootstrapFromLedger);
    if (!(await pathExists(ledgerPath))) {
      throw new AdapterError(`bootstrap ledger not found: ${ledgerPath}`);
    }
    const ledger = readJsonStrict(ledgerPath);
    const entries = Array.isArray(ledger.entries) ? ledger.entries : [];
    const byId = new Map();
    for (const e of entries) {
      byId.set(normalizeEventId(e.event_id, e.event_seq), e);
    }
    for (const p of sliced.panels) {
      const entry = byId.get(p.event_id);
      if (!entry) {
        // JS-M2: Never fabricate observations for panels absent from the ledger!
        continue;
      }
      observationsById.set(p.event_id, buildAgnosticFromLedgerEntry(p, entry, visualMap));
    }
  } else {
    throw new AdapterError('panel.observed requires either --observations <file|dir> or --bootstrap-from-ledger <ledger.json>');
  }

  // Strict fail-closed validation across ALL sliced panels
  const validated = [];
  const panelSet = new Set(sliced.panels.map((p) => p.event_id));

  for (const extraId of observationsById.keys()) {
    if (!panelSet.has(extraId)) {
      failures.push({
        event_id: extraId,
        code: 'EXTRA_OBSERVATION',
        field: 'event_id',
        message: `observation ${extraId} has no matching panel in panel_sliced_manifest.json`,
      });
    }
  }

  for (const panel of sliced.panels) {
    const obs = observationsById.get(panel.event_id);
    if (!obs) {
      failures.push({
        event_id: panel.event_id,
        code: 'MISSING_OBSERVATION',
        field: 'event_id',
        message: `panel ${panel.event_id} (${panel.file_name}) is missing from observations`,
      });
      continue;
    }
    // JS-M3: Reject explicit mismatches against authoritative Pass 0 metadata; hydrate when omitted
    if (obs.image_file !== undefined && toPosix(obs.image_file) !== toPosix(panel.image_file)) {
      failures.push({
        event_id: panel.event_id,
        code: 'IMAGE_FILE_MISMATCH',
        field: 'image_file',
        message: `observation image_file ${obs.image_file} does not match sliced panel ${panel.image_file}`,
      });
      continue;
    }
    if (obs.width_px !== undefined && obs.width_px !== panel.width_px) {
      failures.push({
        event_id: panel.event_id,
        code: 'DIMENSIONS_MISMATCH',
        field: 'width_px',
        message: `observation width_px ${obs.width_px} does not match sliced panel ${panel.width_px}`,
      });
      continue;
    }
    if (obs.height_px !== undefined && obs.height_px !== panel.height_px) {
      failures.push({
        event_id: panel.event_id,
        code: 'DIMENSIONS_MISMATCH',
        field: 'height_px',
        message: `observation height_px ${obs.height_px} does not match sliced panel ${panel.height_px}`,
      });
      continue;
    }
    if (obs.image_sha256 !== undefined && obs.image_sha256 !== panel.image_sha256) {
      failures.push({
        event_id: panel.event_id,
        code: 'IMAGE_SHA256_MISMATCH',
        field: 'image_sha256',
        message: `observation sha256 ${obs.image_sha256} does not match sliced panel ${panel.image_sha256}`,
      });
      continue;
    }

    const hydrated = {
      ...obs,
      source_event_id: panel.source_event_id,
      event_seq: panel.event_seq,
      image_file: panel.image_file,
      image_sha256: panel.image_sha256,
      width_px: panel.width_px,
      height_px: panel.height_px,
    };
    const check = validatePanelObserved(hydrated, { strictAgnostic, forbiddenCanonicalIds });
    if (!check.ok) {
      for (const err of check.errors) {
        failures.push({ event_id: panel.event_id, ...err });
      }
      continue;
    }
    validated.push(hydrated);
  }

  const ts = nowIso();
  const reportPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_validation.json');
  const obsManifestPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_manifest.json');
  const obsDir = path.join(chapterDir, '02_canon_wiki_index', 'observations');
  const validationReport = {
    schema: PANEL_OBSERVED_SCHEMA,
    generated_at: ts,
    series,
    chapter,
    observer_mode: observerMode,
    strict_agnostic: strictAgnostic,
    slice_manifest_sha256: slicedSha,
    ok: failures.length === 0,
    closed_enums: {
      shot_scale: SHOT_SCALES,
      pov_angle: POV_ANGLES,
      visibility: VISIBILITY_STATES,
    },
    counts: {
      sliced_panels: sliced.panels.length,
      validated_panels: validated.length,
      failures: failures.length,
    },
    failures,
  };
  await writeJsonAtomic(reportPath, validationReport);

  if (failures.length > 0) {
    // JS-B2: Fail-closed — remove any stale Pass 1 outputs so downstream passes cannot consume them!
    await fsp.rm(obsManifestPath, { force: true }).catch(() => {});
    await fsp.rm(obsDir, { recursive: true, force: true }).catch(() => {});
    return {
      ok: false,
      reportPath,
      counts: validationReport.counts,
      failures,
    };
  }

  // Clean & rewrite per-image observation files + manifest + event stream (JS-m4)
  await fsp.rm(obsDir, { recursive: true, force: true });
  await ensureDir(obsDir);
  const events = [];
  for (const obs of validated) {
    await writeJsonAtomic(path.join(obsDir, `${obs.event_id}.observed.json`), obs);
    events.push({
      schema: PANEL_OBSERVED_SCHEMA,
      event: 'panel.observed',
      timestamp: ts,
      series,
      chapter,
      event_id: obs.event_id,
      payload: {
        image_file: obs.image_file,
        image_sha256: obs.image_sha256,
        shot_scale: obs.shot_scale,
        pov_angle: obs.pov_angle,
        visibility: obs.visibility,
        subject_count: obs.subjects.length,
      },
    });
  }

  const manifest = {
    schema: PANEL_OBSERVED_SCHEMA,
    generated_at: ts,
    series,
    chapter,
    counts: validationReport.counts,
    closed_enums: validationReport.closed_enums,
    observations: validated,
  };
  const manifestPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_manifest.json');
  await writeJsonAtomic(manifestPath, manifest);
  const eventsPath = await appendAdapterEvents(chapterDir, events);

  return {
    ok: true,
    manifestPath,
    reportPath,
    eventsPath,
    counts: validationReport.counts,
    manifest,
  };
}

// ---------------------------------------------------------------------------
// Pass 2: panel.wikilinked (sliding-window entity resolution + EVT_XXXX.md)
// ---------------------------------------------------------------------------
function buildEntityMatchers(registryPath, extraLedgerEntities = []) {
  const matchers = new Map();
  const addMatcher = (canonicalId, role, aliases = [], cues = '') => {
    if (!canonicalId) return;
    const prev = matchers.get(canonicalId) || {
      canonical_id: canonicalId,
      role: role || inferSubjectRole(canonicalId),
      aliases: new Set(),
      tokens: new Set(),
    };
    prev.aliases.add(canonicalId.toLowerCase());
    prev.aliases.add(canonicalId.replace(/_/g, ' ').toLowerCase());
    for (const a of aliases) {
      if (isNonEmptyString(a)) prev.aliases.add(a.trim().toLowerCase());
    }
    const tokenSrc = `${canonicalId.replace(/_/g, ' ')} ${aliases.join(' ')} ${cues}`.toLowerCase();
    for (const tok of tokenSrc.split(/[^a-z0-9]+/)) {
      if (tok.length >= 3 && !['the', 'and', 'with', 'from', 'his', 'her', 'for', 'wearing', 'observed', 'subject', 'frame'].includes(tok)) {
        prev.tokens.add(tok);
      }
    }
    matchers.set(canonicalId, prev);
  };

  if (registryPath) {
    if (!fs.existsSync(registryPath)) {
      if (explicitRegistry) throw new AdapterError(`registry file not found: ${registryPath}`, 2);
    } else {
      let reg;
      try {
        reg = readJsonStrict(registryPath);
      } catch (err) {
        if (explicitRegistry) throw new AdapterError(`failed to read registry ${registryPath}: ${err.message}`, 2);
        reg = null;
      }
      if (reg) {
        const buckets = [
          ...(Array.isArray(reg.characters) ? reg.characters : []),
          ...(Array.isArray(reg.weapons) ? reg.weapons : []),
          ...(Array.isArray(reg.items) ? reg.items : []),
          ...(Array.isArray(reg.entities) ? reg.entities : []),
        ];
        for (const item of buckets) {
          const id = item.canonical_id || item.entity_id || item.id;
          const aliases = [
            ...(Array.isArray(item.aliases) ? item.aliases : []),
            ...(Array.isArray(item.raw_names) ? item.raw_names : []),
            item.display_name,
          ].filter(Boolean);
          const cues = [item.visual_signature, item.appearance, item.description].filter(Boolean).join(' ');
          addMatcher(id, item.role || item.kind, aliases, cues);
        }
        if (reg.entities && typeof reg.entities === 'object' && !Array.isArray(reg.entities)) {
          for (const [id, info] of Object.entries(reg.entities)) {
            const aliases = Array.isArray(info?.aliases) ? info.aliases : [];
            const cues = [info?.visual_signature, info?.appearance, info?.notes].filter(Boolean).join(' ');
            addMatcher(id, info?.role || info?.kind, aliases, cues);
          }
        }
      }
    }
  }

  for (const entId of extraLedgerEntities) {
    addMatcher(entId, inferSubjectRole(entId), [], '');
  }

  return [...matchers.values()];
}

function scoreEntityMatch(subject, matcher, windowCounts) {
  const cueText = `${subject.visual_cues ?? ''} ${subject.handle ?? ''}`.toLowerCase();
  if (subject.role && matcher.role && subject.role !== matcher.role) {
    // Allow prop/weapon cross-match only if explicit alias hits
    if (!(subject.role === 'weapon' && matcher.role === 'prop') && !(subject.role === 'prop' && matcher.role === 'weapon')) {
      return { score: 0, method: 'role_mismatch' };
    }
  }
  for (const alias of matcher.aliases) {
    if (alias.length >= 4 && cueText.includes(alias)) {
      return { score: 100 + (windowCounts.get(matcher.canonical_id) || 0) * 4, method: 'direct_alias' };
    }
  }
  const cueTokens = new Set(cueText.split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
  let overlap = 0;
  for (const tok of matcher.tokens) {
    if (cueTokens.has(tok)) overlap += 1;
  }
  const winBoost = Math.min(3, windowCounts.get(matcher.canonical_id) || 0);
  if (overlap >= 3) {
    return { score: overlap * 12 + winBoost * 6, method: winBoost > 0 ? 'visual_cue_window_confirmed' : 'visual_cue' };
  }
  if (overlap >= 2 && winBoost > 0) {
    return { score: overlap * 10 + winBoost * 8, method: 'sliding_window_carry' };
  }
  return { score: 0, method: 'none' };
}

function renderPanelMarkdown(page) {
  const fmLines = [
    '---',
    `schema: ${yamlQuote(PANEL_WIKILINKED_SCHEMA)}`,
    `event_id: ${yamlQuote(page.event_id)}`,
    `source_event_id: ${yamlQuote(page.source_event_id)}`,
    `event_seq: ${page.event_seq}`,
    `series: ${yamlQuote(page.series)}`,
    `chapter: ${yamlQuote(page.chapter)}`,
    `image_file: ${yamlQuote(page.image_file)}`,
    `image_sha256: ${yamlQuote(page.image_sha256)}`,
    `width_px: ${page.width_px}`,
    `height_px: ${page.height_px}`,
    `shot_scale: ${yamlQuote(page.shot_scale)}`,
    `pov_angle: ${yamlQuote(page.pov_angle)}`,
    `visibility: ${yamlQuote(page.visibility)}`,
    `window_size: ${page.window_size}`,
    `window_prev: ${yamlQuote(page.window_prev ?? '')}`,
    `window_next: ${yamlQuote(page.window_next ?? '')}`,
    `entities: [${page.entities.map(yamlQuote).join(', ')}]`,
    `unresolved_count: ${page.unresolved.length}`,
    '---',
  ];

  const navParts = [];
  if (page.window_prev) navParts.push(`Prev: [[${page.window_prev}]]`);
  navParts.push(`Index: [[index]]`);
  if (page.window_next) navParts.push(`Next: [[${page.window_next}]]`);

  const lines = [
    ...fmLines,
    '',
    `# ${page.event_id} — ${page.chapter} (${page.shot_scale} / ${page.pov_angle})`,
    '',
    navParts.join(' | '),
    '',
    '- **Image**: [`' + path.basename(page.image_file) + '`](../../' + page.image_file + ') (`' + page.width_px + 'x' + page.height_px + '`, sha256 `' + page.image_sha256.slice(0, 12) + '`)',
    `- **Camera / Framing**: \`shot_scale=${page.shot_scale}\` | \`pov_angle=${page.pov_angle}\` | \`visibility=${page.visibility}\``,
    `- **Entities**: ${page.entities.length ? page.entities.map((e) => `[[${e}]]`).join(', ') : '_none_'}`,
    `- **Sliding Window (${page.window_size})**: ${page.window_neighbors.length ? page.window_neighbors.map((w) => `[[${w}]]`).join(', ') : '_none_'}`,
    '',
    '## Track A — Literal Visual Observation (Wikilinked)',
    '',
    page.wikilinked_literal,
    '',
  ];

  if (page.environment_literal) {
    lines.push(`**Environment & Props**: ${page.environment_literal}`, '');
  }
  if (page.visible_sfx.length) {
    lines.push(`**Visible SFX**: ${page.visible_sfx.map((s) => `\`${s}\``).join(', ')}`, '');
  }

  lines.push('## Resolved Subjects & POV Appearances', '');
  if (page.appearances.length === 0) {
    lines.push('_No discrete foreground subjects recorded._', '');
  } else {
    lines.push('| Handle | Entity | Role | Shot Scale | POV Angle | Visibility | DUP Bucket | Resolution |');
    lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const a of page.appearances) {
      const entCell = a.resolved_entity ? `[[${a.resolved_entity}]]` : `_UNRESOLVED_ (${mdCell(a.handle)})`;
      lines.push(
        `| ${mdCell(a.handle)} | ${entCell} | ${a.role} | ${a.shot_scale} | ${a.pov_angle} | ${a.visibility} | ${a.preliminary_bucket} | ${a.resolution_method} |`,
      );
    }
    lines.push('');
  }

  lines.push('## Track B — Verbatim Dialogue & Continuity', '');
  if (page.utterances.length === 0) {
    lines.push('_Silent action panel / no spoken dialogue recorded._', '');
  } else {
    for (const u of page.utterances) {
      const spk = isNonEmptyString(u.speaker) ? `[[${u.speaker}]]` : '_Unattributed_';
      const deliv = u.delivery ? ` (${u.delivery})` : '';
      lines.push(`- ${spk}${deliv}: ${u.text}`);
    }
    lines.push('');
  }

  if (page.unresolved.length > 0) {
    lines.push('## Unresolved Flags (Review Queue)', '');
    for (const u of page.unresolved) {
      lines.push('- `' + u.handle + '` (' + u.role + '): ' + u.visual_cues);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function runPanelWikilinked(opts) {
  const chapterDir = path.resolve(opts.chapterDir);
  const obsManifestPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_manifest.json');
  const valPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_validation.json');
  const slicedPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_sliced_manifest.json');
  if (!(await pathExists(obsManifestPath))) {
    throw new AdapterError(`Pass 1 manifest missing: run panel.observed first (${obsManifestPath})`, 1);
  }
  if (!(await pathExists(valPath))) {
    throw new AdapterError(`Pass 1 validation report missing: run panel.observed first (${valPath})`, 1);
  }
  const obsVal = readJsonStrict(valPath);
  const obsManifest = readJsonStrict(obsManifestPath);
  if (obsVal.ok !== true || obsVal.generated_at !== obsManifest.generated_at) {
    throw new AdapterError('Pass 1 panel_observed_validation is not PASS or does not match panel_observed_manifest', 1);
  }
  const obsSha = await sha256File(obsManifestPath);
  const slicedById = new Map();
  if (await pathExists(slicedPath)) {
    const sliced = readJsonStrict(slicedPath);
    for (const p of sliced.panels || []) slicedById.set(p.event_id, p);
  }

  const series = opts.series || obsManifest.series;
  const chapter = opts.chapter || obsManifest.chapter;
  const windowSize = Number(opts.windowSize ?? 5);
  if (!Number.isInteger(windowSize) || windowSize < 1 || windowSize % 2 === 0) {
    throw new AdapterError(`--window must be a positive odd integer (got ${opts.windowSize})`, 2);
  }
  const halfWin = Math.floor(windowSize / 2);

  const explicitRegistry = Boolean(opts.registryPath);
  const registryPath = opts.registryPath
    ? path.resolve(opts.registryPath)
    : path.join(path.dirname(chapterDir), 'wiki', 'entity_resolution_registry.json');

  // Optional sighted chapter ledger for dialogue utterances & cross-check alignment
  const ledgerById = new Map();
  const extraEntities = new Set();
  const ledgerPath = opts.ledgerPath
    ? path.resolve(opts.ledgerPath)
    : path.join(chapterDir, '02_canon_wiki_index', 'chapter_two_track_ledger.json');
  if (await pathExists(ledgerPath)) {
    const ledger = readJsonStrict(ledgerPath);
    for (const e of ledger.entries || []) {
      const eid = normalizeEventId(e.event_id, e.event_seq);
      ledgerById.set(eid, e);
      for (const ent of e.track_a_happening?.entities_present || []) extraEntities.add(ent);
    }
  }

  const matchers = buildEntityMatchers(registryPath, [...extraEntities], explicitRegistry);
  const observations = obsManifest.observations || [];

  // Pass 2a: Initial direct/cue resolution pass so sliding window has bidirectional context
  const initialEntitiesPerPanel = observations.map((obs) => {
    const ledgerEntry = ledgerById.get(obs.event_id);
    const ledgerEnts = (Array.isArray(ledgerEntry?.track_a_happening?.entities_present)
      ? ledgerEntry.track_a_happening.entities_present
      : []
    ).filter((id) => isNonEmptyString(id) && !NON_VISUAL_PSEUDO_ENTITIES.has(id));
    const found = new Set();
    const emptyCounts = new Map();
    obs.subjects.forEach((subj, idx) => {
      if (ledgerEnts[idx] && inferSubjectRole(ledgerEnts[idx]) === subj.role) {
        found.add(ledgerEnts[idx]);
        return;
      }
      let best = null;
      for (const m of matchers) {
        const res = scoreEntityMatch(subj, m, emptyCounts);
        if (res.score > 0 && (!best || res.score > best.score)) best = { id: m.canonical_id, ...res };
      }
      if (best) found.add(best.id);
    });
    return found;
  });

  // Pass 2b: Sliding-window resolution + per-image EVT_XXXX.md generation
  const panelsDir = path.join(chapterDir, '02_canon_wiki_index', 'panels');
  await fsp.rm(panelsDir, { recursive: true, force: true });
  await ensureDir(panelsDir);

  const ts = nowIso();
  const pages = [];
  const events = [];
  let totalResolved = 0;
  let totalUnresolved = 0;

  for (let i = 0; i < observations.length; i++) {
    const obs = observations[i];
    const ledgerEntry = ledgerById.get(obs.event_id);
    const ledgerEnts = (Array.isArray(ledgerEntry?.track_a_happening?.entities_present)
      ? ledgerEntry.track_a_happening.entities_present
      : []
    ).filter((id) => isNonEmptyString(id) && !NON_VISUAL_PSEUDO_ENTITIES.has(id));

    // Build sliding window entity counts over neighbors [i - halfWin .. i + halfWin] excluding i
    const windowCounts = new Map();
    const windowNeighbors = [];
    for (let j = Math.max(0, i - halfWin); j <= Math.min(observations.length - 1, i + halfWin); j++) {
      if (j === i) continue;
      windowNeighbors.push(observations[j].event_id);
      for (const ent of initialEntitiesPerPanel[j]) {
        windowCounts.set(ent, (windowCounts.get(ent) || 0) + 1);
      }
    }

    const handleToEntity = new Map();
    const appearances = [];
    const unresolved = [];
    const entitiesSet = new Set();

    obs.subjects.forEach((subj, idx) => {
      let resolved = null;
      let method = 'unresolved';
      let confidence = 0.0;

      // 1. Score against registry matchers with sliding-window boost
      let best = null;
      for (const m of matchers) {
        const r = scoreEntityMatch(subj, m, windowCounts);
        if (r.score > 0 && (!best || r.score > best.score)) {
          best = { id: m.canonical_id, score: r.score, method: r.method };
        }
      }

      if (ledgerEnts[idx] && inferSubjectRole(ledgerEnts[idx]) === subj.role) {
        resolved = ledgerEnts[idx];
        method = windowCounts.has(resolved) ? 'sliding_window_ledger_verified' : 'ledger_sighted';
        confidence = windowCounts.has(resolved) ? 0.96 : 0.90;
      } else if (best && best.score >= 28) {
        resolved = best.id;
        method = best.method;
        confidence = Math.min(0.99, Number((0.68 + Math.min(31, best.score) / 100).toFixed(2)));
      }

      const slicedPanel = slicedById.get(obs.event_id);
      const bucketPlan = classifyPovBucket({
        shot_scale: subj.shot_scale,
        pov_angle: subj.pov_angle,
        visibility: subj.visibility,
        width_px: obs.width_px,
        height_px: obs.height_px,
        visual_watermarks: slicedPanel?.visual_watermarks || [],
      });

      if (resolved) {
        totalResolved += 1;
        entitiesSet.add(resolved);
        handleToEntity.set(subj.handle, resolved);
      } else {
        totalUnresolved += 1;
        unresolved.push({ handle: subj.handle, role: subj.role, visual_cues: subj.visual_cues });
      }

      appearances.push({
        handle: subj.handle,
        resolved_entity: resolved,
        role: subj.role,
        shot_scale: subj.shot_scale,
        pov_angle: subj.pov_angle,
        visibility: subj.visibility,
        visual_cues: subj.visual_cues,
        resolution_method: method,
        confidence,
        preliminary_bucket: bucketPlan.bucket,
        preliminary_outlier_reasons: bucketPlan.reasons,
      });
    });

    // Replace agnostic handles in literal text with [[Canonical_Entity]] wikilinks
    let wikilinkedLiteral = obs.visual_literal;
    for (const [handle, entId] of handleToEntity.entries()) {
      const re = new RegExp(`\\b${handle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
      wikilinkedLiteral = wikilinkedLiteral.replace(re, () => `[[${entId}]]`);
    }

    const utterances = Array.isArray(ledgerEntry?.track_b_said?.utterances)
      ? ledgerEntry.track_b_said.utterances
          .filter((u) => isNonEmptyString(u?.text))
          .map((u) => ({
            speaker: u.speaker ?? null,
            delivery: u.delivery ?? 'speech',
            text: u.text,
          }))
      : [];

    const mdFileRel = toPosix(path.join('02_canon_wiki_index', 'panels', `${obs.event_id}.md`));
    const page = {
      schema: PANEL_WIKILINKED_SCHEMA,
      event_id: obs.event_id,
      source_event_id: obs.source_event_id || obs.event_id,
      event_seq: obs.event_seq ?? i + 1,
      series,
      chapter,
      image_file: obs.image_file,
      image_sha256: obs.image_sha256,
      width_px: obs.width_px,
      height_px: obs.height_px,
      shot_scale: obs.shot_scale,
      pov_angle: obs.pov_angle,
      visibility: obs.visibility,
      window_size: windowSize,
      window_prev: i > 0 ? observations[i - 1].event_id : null,
      window_next: i + 1 < observations.length ? observations[i + 1].event_id : null,
      window_neighbors: windowNeighbors,
      entities: [...entitiesSet],
      appearances,
      unresolved,
      wikilinked_literal: wikilinkedLiteral,
      environment_literal: obs.environment_literal || '',
      visible_sfx: obs.visible_sfx || [],
      utterances,
      wiki_md_file: mdFileRel,
    };

    if (!EVENT_ID_RE.test(obs.event_id)) {
      throw new AdapterError(`refusing to write unsafe event_id markdown: ${obs.event_id}`, 1);
    }
    const mdContent = renderPanelMarkdown(page);
    await writeBufferAtomic(path.join(panelsDir, `${obs.event_id}.md`), Buffer.from(mdContent, 'utf8'));

    pages.push(page);
    events.push({
      schema: PANEL_WIKILINKED_SCHEMA,
      event: 'panel.wikilinked',
      timestamp: ts,
      series,
      chapter,
      event_id: page.event_id,
      payload: {
        wiki_md_file: mdFileRel,
        entities: page.entities,
        unresolved_count: page.unresolved.length,
        window_size: windowSize,
      },
    });
  }

  // Write chapter panels/index.md
  const idxLines = [
    '---',
    `series: ${yamlQuote(series)}`,
    `chapter: ${yamlQuote(chapter)}`,
    `panel_count: ${pages.length}`,
    `window_size: ${windowSize}`,
    '---',
    '',
    `# ${series} — ${chapter} Per-Image Panel Wiki Index (${pages.length} Panels)`,
    '',
    '| Panel | Image | Scale | POV | Visibility | Entities |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const p of pages) {
    const entLinks = p.entities.length ? p.entities.map((e) => `[[${e}]]`).join(', ') : '_none_';
    idxLines.push(
      `| [[${p.event_id}]] | \`${path.basename(p.image_file)}\` (${p.width_px}x${p.height_px}) | ${p.shot_scale} | ${p.pov_angle} | ${p.visibility} | ${mdCell(entLinks)} |`,
    );
  }
  idxLines.push('');
  await writeBufferAtomic(path.join(panelsDir, 'index.md'), Buffer.from(idxLines.join('\n'), 'utf8'));

  const manifest = {
    schema: PANEL_WIKILINKED_SCHEMA,
    generated_at: ts,
    series,
    chapter,
    observed_manifest_sha256: obsSha,
    window_size: windowSize,
    counts: {
      panels: pages.length,
      resolved_appearances: totalResolved,
      unresolved_appearances: totalUnresolved,
    },
    pages,
  };
  const manifestPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_wikilinked_manifest.json');
  await writeJsonAtomic(manifestPath, manifest);
  const eventsPath = await appendAdapterEvents(chapterDir, events);

  return {
    ok: true,
    manifestPath,
    panelsDir,
    eventsPath,
    counts: manifest.counts,
    manifest,
  };
}

// ---------------------------------------------------------------------------
// Pass 3: chapter.review (single-session review packet: JSON + MD)
// ---------------------------------------------------------------------------
export async function runChapterReview(opts) {
  const chapterDir = path.resolve(opts.chapterDir);
  const slicedPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_sliced_manifest.json');
  const obsPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_manifest.json');
  const obsValPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_observed_validation.json');
  const wikiPath = path.join(chapterDir, '02_canon_wiki_index', 'panel_wikilinked_manifest.json');

  for (const [label, p] of [
    ['panel.sliced', slicedPath],
    ['panel.observed', obsPath],
    ['panel.observed validation', obsValPath],
    ['panel.wikilinked', wikiPath],
  ]) {
    if (!(await pathExists(p))) {
      throw new AdapterError(`missing upstream artifact for ${label}: ${p}`, 1);
    }
  }

  const sliced = readJsonStrict(slicedPath);
  const obs = readJsonStrict(obsPath);
  const obsVal = readJsonStrict(obsValPath);
  const wiki = readJsonStrict(wikiPath);
  const obsSha = await sha256File(obsPath);
  const wikiSha = await sha256File(wikiPath);

  const series = opts.series || wiki.series;
  const chapter = opts.chapter || wiki.chapter;
  const ts = nowIso();

  // Build D8 evidence-backed character & item/weapon bank
  const entityBank = new Map();
  const unresolvedItems = [];
  const watermarkAlerts = [];
  const scaleHistogram = {};
  const povHistogram = {};

  for (const page of wiki.pages || []) {
    scaleHistogram[page.shot_scale] = (scaleHistogram[page.shot_scale] || 0) + 1;
    povHistogram[page.pov_angle] = (povHistogram[page.pov_angle] || 0) + 1;

    for (const u of page.utterances || []) {
      const wms = findWatermarks(u.text);
      if (wms.length) {
        watermarkAlerts.push({ kind: 'text_utterance', event_id: page.event_id, labels: wms.map((w) => w.label), text: u.text });
      }
    }
    const litWms = findWatermarks(page.wikilinked_literal || '');
    if (litWms.length) {
      watermarkAlerts.push({ kind: 'text_visual_literal', event_id: page.event_id, labels: litWms.map((w) => w.label) });
    }

    for (const a of page.appearances || []) {
      if (!a.resolved_entity) {
        unresolvedItems.push({
          event_id: page.event_id,
          handle: a.handle,
          role: a.role,
          visual_cues: a.visual_cues,
        });
        continue;
      }
      const rec = entityBank.get(a.resolved_entity) || {
        entity_id: a.resolved_entity,
        role: a.role,
        panel_ids: [],
        pov_buckets: {},
        shot_scales: {},
        in_bucket_count: 0,
        outlier_count: 0,
      };
      rec.panel_ids.push(page.event_id);
      rec.pov_buckets[a.preliminary_bucket] = (rec.pov_buckets[a.preliminary_bucket] || 0) + 1;
      rec.shot_scales[a.shot_scale] = (rec.shot_scales[a.shot_scale] || 0) + 1;
      if (a.preliminary_bucket === 'outliers') rec.outlier_count += 1;
      else rec.in_bucket_count += 1;
      entityBank.set(a.resolved_entity, rec);
    }
  }

  const HARVESTABLE_ROLES = new Set(['character', 'weapon', 'prop', 'creature']);
  const bankList = [...entityBank.values()]
    .map((e) => ({
      ...e,
      total_appearances: e.panel_ids.length,
      dup_harvest_ready: HARVESTABLE_ROLES.has(e.role) && e.in_bucket_count >= 3,
    }))
    .sort((a, b) => b.total_appearances - a.total_appearances || a.entity_id.localeCompare(b.entity_id));

  const visualWatermarkAlerts = [];
  for (const sp of sliced.panels || []) {
    if (Array.isArray(sp.visual_watermarks) && sp.visual_watermarks.length > 0) {
      visualWatermarkAlerts.push({
        kind: 'visual_corner_banner',
        event_id: sp.event_id,
        file: sp.file_name,
        corners: sp.visual_watermarks.map((w) => w.corner),
        action: 'auto_quarantine_in_pass4',
      });
    }
  }

  const slicedShaMap = new Map((sliced.panels || []).map((p) => [p.event_id, p.image_sha256]));
  const obsShaMap = new Map((obs.observations || []).map((o) => [o.event_id, o.image_sha256]));
  const wikiShaMap = new Map((wiki.pages || []).map((p) => [p.event_id, p.image_sha256]));
  let exactIdentityMatch = slicedShaMap.size > 0 && slicedShaMap.size === obsShaMap.size && slicedShaMap.size === wikiShaMap.size;
  if (exactIdentityMatch) {
    for (const [eid, sha] of slicedShaMap.entries()) {
      if (obsShaMap.get(eid) !== sha || wikiShaMap.get(eid) !== sha) {
        exactIdentityMatch = false;
        break;
      }
    }
  }
  const coverageComplete = exactIdentityMatch;
  const enumZeroViolations = obsVal.ok === true && (obsVal.counts?.failures ?? 0) === 0 && obsVal.generated_at === obs.generated_at;
  const verdict =
    coverageComplete && enumZeroViolations && unresolvedItems.length === 0 && watermarkAlerts.length === 0
      ? 'READY_FOR_HARVEST'
      : 'NEEDS_REVIEW';

  const packet = {
    schema: CHAPTER_REVIEW_SCHEMA,
    generated_at: ts,
    series,
    chapter,
    verdict,
    d7_panel_contract: {
      sliced_panels: sliced.counts.total,
      slice_pass: sliced.counts.pass,
      slice_warn: sliced.counts.warn,
      observed_panels: obs.counts.validated_panels,
      wikilinked_panels: wiki.counts.panels,
      coverage_complete: coverageComplete,
      closed_enum_violations: obsVal.counts?.failures ?? 0,
      shot_scale_histogram: scaleHistogram,
      pov_angle_histogram: povHistogram,
    },
    d8_entity_bank: bankList,
    observer_mode: obsVal.observer_mode || obs.observer_mode || 'unknown',
    strict_agnostic: obsVal.strict_agnostic !== false,
    observed_manifest_sha256: obsSha,
    wikilinked_manifest_sha256: wikiSha,
    review_flags: {
      unresolved_appearances: unresolvedItems,
      watermark_alerts: watermarkAlerts,
      visual_watermark_banners: visualWatermarkAlerts,
      slice_warnings: (sliced.panels || []).filter((p) => p.slice_verdict !== 'PASS').map((p) => ({
        event_id: p.event_id,
        file: p.file_name,
        warnings: p.warnings,
      })),
    },
    harvest_candidates: bankList.filter((e) => e.dup_harvest_ready).map((e) => ({
      entity_id: e.entity_id,
      role: e.role,
      in_bucket_count: e.in_bucket_count,
      outlier_count: e.outlier_count,
    })),
  };

  const jsonPath = path.join(chapterDir, '02_canon_wiki_index', 'chapter_review_packet.json');
  await writeJsonAtomic(jsonPath, packet);

  // Render concise single-session Markdown review packet
  const md = [
    '---',
    `schema: ${yamlQuote(CHAPTER_REVIEW_SCHEMA)}`,
    `series: ${yamlQuote(series)}`,
    `chapter: ${yamlQuote(chapter)}`,
    `verdict: ${yamlQuote(verdict)}`,
    `panel_count: ${sliced.counts.total}`,
    `entity_count: ${bankList.length}`,
    '---',
    '',
    `# Single-Session Chapter Review Packet — ${series} / ${chapter}`,
    '',
    `- **Verdict**: \`${verdict}\``,
    `- **D7 Panel Coverage**: ${sliced.counts.total} sliced -> ${obs.counts.validated_panels} observed -> ${wiki.counts.panels} wikilinked (${obsVal.counts?.failures ?? 0} closed-enum violations)`,
    `- **D8 Evidence-Backed Entities**: ${bankList.length} total (${packet.harvest_candidates.length} DUP harvest-ready with >=3 in-bucket frames)`,
    `- **Observer Mode**: \`${packet.observer_mode}\` (strict_agnostic=${packet.strict_agnostic})`,
    `- **Flags**: ${unresolvedItems.length} unresolved appearances | ${watermarkAlerts.length} text watermark alerts | ${visualWatermarkAlerts.length} visual corner watermark banners (auto-quarantined in Pass 4) | ${packet.review_flags.slice_warnings.length} slice warnings`,
    '',
    '## D8 Evidence-Backed Character & Item Bank',
    '',
    '_Note: Pass 3 counts reflect raw chapter hard panels prior to optional Pass 4 `--extra-crops` tight-crop rescues (which are reconciled explicitly in each unit `coverage-map.md`)._',
    '',
    '| Entity | Role | Total Panels | In-Bucket | Outliers | Harvest Ready | Sample Citations |',
    '| --- | --- | ---: | ---: | ---: | --- | --- |',
  ];

  for (const e of bankList) {
    const sample = e.panel_ids.slice(0, 5).map((id) => `[[${id}]]`).join(', ');
    const more = e.panel_ids.length > 5 ? ` (+${e.panel_ids.length - 5})` : '';
    md.push(
      `| [[${e.entity_id}]] | ${e.role} | ${e.total_appearances} | ${e.in_bucket_count} | ${e.outlier_count} | ${e.dup_harvest_ready ? 'YES' : 'sparse'} | ${sample}${more} |`,
    );
  }
  md.push('');

  if (unresolvedItems.length > 0) {
    md.push('## Unresolved Appearances (Action Needed)', '');
    for (const u of unresolvedItems) {
      md.push(`- [[${u.event_id}]] \`${u.handle}\` (${u.role}): ${u.visual_cues}`);
    }
    md.push('');
  }

  if (watermarkAlerts.length > 0) {
    md.push('## Text Watermark Alerts (Blocking)', '');
    for (const w of watermarkAlerts) {
      md.push(`- [[${w.event_id}]] (${w.kind}): ${w.labels.join(', ')}`);
    }
    md.push('');
  }

  if (visualWatermarkAlerts.length > 0) {
    md.push('## Visual Corner Watermark Banners (Auto-Quarantined in Pass 4)', '');
    for (const vw of visualWatermarkAlerts) {
      md.push('- [[' + vw.event_id + ']] (`' + vw.file + '`): corner=' + vw.corners.join(', ') + ' -> `outliers/`');
    }
    md.push('');
  }

  md.push('## Single-Session Sign-Off Checklist', '');
  md.push(`- [${coverageComplete ? 'x' : ' '}] 100% panel coverage with exact SHA-256 identity across Pass 0 -> Pass 1 -> Pass 2 (${wiki.counts.panels}/${sliced.counts.total})`);
  md.push(`- [${enumZeroViolations ? 'x' : ' '}] Strict closed POV/scale enum validator passed with 0 violations`);
  md.push(`- [${unresolvedItems.length === 0 ? 'x' : ' '}] Zero unresolved subject handles remaining`);
  md.push(`- [${watermarkAlerts.length === 0 ? 'x' : ' '}] Zero text scanlation watermark leaks in dialogue/descriptions (${visualWatermarkAlerts.length} visual corner banner(s) flagged for automatic Pass 4 quarantine)`);
  md.push('- [x] Per-image panel wiki pages emitted under `02_canon_wiki_index/panels/EVT_XXXX.md`');
  md.push('');

  const mdPath = path.join(chapterDir, '02_canon_wiki_index', 'chapter_review_packet.md');
  await writeBufferAtomic(mdPath, Buffer.from(md.join('\n'), 'utf8'));

  const eventsPath = await appendAdapterEvents(chapterDir, [
    {
      schema: CHAPTER_REVIEW_SCHEMA,
      event: 'chapter.review',
      timestamp: ts,
      series,
      chapter,
      payload: {
        verdict,
        review_json: toPosix(path.relative(chapterDir, jsonPath)),
        review_md: toPosix(path.relative(chapterDir, mdPath)),
        panel_count: sliced.counts.total,
        entity_count: bankList.length,
        harvest_ready_count: packet.harvest_candidates.length,
      },
    },
  ]);

  return {
    ok: true,
    verdict,
    jsonPath,
    mdPath,
    eventsPath,
    packet,
  };
}
