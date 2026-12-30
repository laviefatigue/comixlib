// Strict closed POV, shot-scale, visibility & subject-role enum validators
// for Pass 1 (panel.observed) and Pass 4 (entity.dup_harvest POV-bucketing).
//
// Fail-closed design: free-text POV/scale descriptors are ALWAYS rejected.
// Every observation must pick from the exact closed sets below.

import { BOILERPLATE_RE, findWatermarks } from './validate-ledger.mjs';

export const PANEL_OBSERVED_SCHEMA = 'comix-source-adapter/panel.observed/1.0';
export const PANEL_SLICED_SCHEMA = 'comix-source-adapter/panel.sliced/1.0';
export const PANEL_WIKILINKED_SCHEMA = 'comix-source-adapter/panel.wikilinked/1.0';
export const CHAPTER_REVIEW_SCHEMA = 'comix-source-adapter/chapter.review/1.0';
export const DUP_HARVEST_SCHEMA = 'comix-source-adapter/entity.dup_harvest/1.0';

export const SHOT_SCALES = Object.freeze([
  'ECU',           // extreme close-up (eyes, hilt emblem, facial detail)
  'CU',            // close-up (head & shoulders / isolated prop detail)
  'MCU',           // medium close-up (chest up)
  'MS',            // medium shot (waist up)
  'MWS',           // medium wide shot (knees/shins up)
  'WS',            // wide shot (full body with environment)
  'EWS',           // extreme wide / establishing / distant crowd
  'INSERT_DETAIL', // dedicated weapon / emblem / object insert
]);

export const POV_ANGLES = Object.freeze([
  'front',
  'three_quarter_left',
  'three_quarter_right',
  'profile_left',
  'profile_right',
  'back',
  'three_quarter_back',
  'high_angle',
  'low_angle',
  'overhead_top',
  'dutch_dynamic',
  'silhouette_obscured',
]);

export const VISIBILITY_STATES = Object.freeze([
  'clear',
  'partial',
  'occluded',
  'motion_blur',
  'fx_heavy',
  'silhouette',
]);

export const SUBJECT_ROLES = Object.freeze([
  'character',
  'weapon',
  'prop',
  'creature',
  'effect',
  'environment',
]);

export const POV_BUCKETS = Object.freeze([
  'front',
  'three_quarter',
  'profile',
  'back',
  'closeup_detail',
  'full_body',
  'dynamic_angle',
]);

export const SHOT_SCALE_SET = new Set(SHOT_SCALES);
export const POV_ANGLE_SET = new Set(POV_ANGLES);
export const VISIBILITY_SET = new Set(VISIBILITY_STATES);
export const SUBJECT_ROLE_SET = new Set(SUBJECT_ROLES);
export const POV_BUCKET_SET = new Set(POV_BUCKETS);

export const EVENT_ID_RE = /^EVT_\d{4,}$/;
export const SHA256_RE = /^[0-9a-f]{64}$/;
export const WIKILINK_RE = /\[\[[^\]]+\]\]/;

const ALLOWED_OBS_KEYS = new Set([
  'schema',
  'event_id',
  'source_event_id',
  'event_seq',
  'image_file',
  'image_sha256',
  'width_px',
  'height_px',
  'shot_scale',
  'pov_angle',
  'visibility',
  'visual_literal',
  'environment_literal',
  'visible_sfx',
  'observer_mode',
  'subjects',
]);

export function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

export function normalizeEventId(raw, fallbackSeq = null) {
  const s = String(raw ?? '').trim();
  const m = /(?:HARD_)?EVT_(\d+)/i.exec(s);
  if (m) {
    const stripped = m[1].replace(/^0+/, '') || '0';
    return 'EVT_' + stripped.padStart(4, '0');
  }
  if (Number.isInteger(fallbackSeq) && fallbackSeq >= 1) {
    return 'EVT_' + String(fallbackSeq).padStart(4, '0');
  }
  return s;
}

function scanAgnosticStrings(value, fieldPath, strictAgnostic, forbiddenRes, add) {
  if (typeof value === 'string') {
    if (strictAgnostic && WIKILINK_RE.test(value)) {
      add('NON_AGNOSTIC_WIKILINK', fieldPath, 'Pass 1 panel.observed must be canon-agnostic and must not contain [[wikilinks]]');
    }
    const wms = findWatermarks(value);
    if (wms.length) {
      add('WATERMARK_LEAK', fieldPath, 'scanlation watermark leaked: ' + wms.map((w) => w.label).join(', '));
    }
    if (strictAgnostic && forbiddenRes && forbiddenRes.length) {
      for (const { id, re } of forbiddenRes) {
        if (re.test(value)) {
          add('NON_AGNOSTIC_CANONICAL_ID', fieldPath, 'Pass 1 must not leak canonical entity id "' + id + '"');
          break;
        }
      }
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanAgnosticStrings(item, fieldPath + '[' + idx + ']', strictAgnostic, forbiddenRes, add));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      scanAgnosticStrings(v, fieldPath + '.' + k, strictAgnostic, forbiddenRes, add);
    }
  }
}

/**
 * Validate a single Pass 1 agnostic `panel.observed` record.
 * Enforces:
 *   - Exact closed enums for shot_scale, pov_angle, visibility, and subject roles
 *   - Real image backing (event_id, image_file, width_px, height_px, image_sha256)
 *   - Agnosticism guard across ALL string fields (no [[wikilinks]] or canonical IDs in Pass 1)
 *   - Zero boilerplate / scanlation watermark leaks
 */
export function validatePanelObserved(obs, options = {}) {
  const strictAgnostic = options.strictAgnostic !== false;
  const rawForbidden = [
    ...(Array.isArray(options.forbiddenCanonicalIds) ? options.forbiddenCanonicalIds.filter((id) => typeof id === 'string' && id.length >= 4 && id.includes('_')) : []),
    ...(Array.isArray(options.forbiddenNames) ? options.forbiddenNames.filter((n) => typeof n === 'string' && n.trim().length >= 5) : []),
  ];
  const forbiddenRes = [...new Set(rawForbidden)].map((id) => ({
    id,
    re: new RegExp('\\b' + id.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'i'),
  }));
  const errors = [];
  const add = (code, field, message) => errors.push({ code, field, message });

  if (!obs || typeof obs !== 'object' || Array.isArray(obs)) {
    add('OBSERVATION_NOT_OBJECT', '$', 'panel.observed payload must be a JSON object');
    return { ok: false, errors };
  }

  // Reject unexpected top-level keys that could bypass agnostic checks
  for (const k of Object.keys(obs)) {
    if (!ALLOWED_OBS_KEYS.has(k)) {
      add('UNKNOWN_FIELD', k, 'unexpected field "' + k + '" in panel.observed record');
    }
  }

  if (obs.schema !== PANEL_OBSERVED_SCHEMA) {
    add('SCHEMA_INVALID', 'schema', 'schema must be "' + PANEL_OBSERVED_SCHEMA + '" (got ' + JSON.stringify(obs.schema ?? null) + ')');
  }
  if (!isNonEmptyString(obs.event_id) || !EVENT_ID_RE.test(obs.event_id)) {
    add('EVENT_ID_INVALID', 'event_id', 'event_id must match EVT_XXXX (got ' + JSON.stringify(obs.event_id ?? null) + ')');
  }
  if (!isNonEmptyString(obs.image_file)) {
    add('IMAGE_FILE_MISSING', 'image_file', 'image_file must be a non-empty relative path');
  }
  if (typeof obs.image_sha256 !== 'string' || !SHA256_RE.test(obs.image_sha256)) {
    add('IMAGE_SHA256_INVALID', 'image_sha256', 'image_sha256 must be 64 lowercase hex characters');
  }
  if (!Number.isInteger(obs.width_px) || obs.width_px <= 0) {
    add('WIDTH_INVALID', 'width_px', 'width_px must be a positive integer');
  }
  if (!Number.isInteger(obs.height_px) || obs.height_px <= 0) {
    add('HEIGHT_INVALID', 'height_px', 'height_px must be a positive integer');
  }

  if (!SHOT_SCALE_SET.has(obs.shot_scale)) {
    add('ENUM_SHOT_SCALE_INVALID', 'shot_scale', 'shot_scale ' + JSON.stringify(obs.shot_scale ?? null) + ' is outside closed enum [' + SHOT_SCALES.join(', ') + ']');
  }
  if (!POV_ANGLE_SET.has(obs.pov_angle)) {
    add('ENUM_POV_ANGLE_INVALID', 'pov_angle', 'pov_angle ' + JSON.stringify(obs.pov_angle ?? null) + ' is outside closed enum [' + POV_ANGLES.join(', ') + ']');
  }
  if (!VISIBILITY_SET.has(obs.visibility)) {
    add('ENUM_VISIBILITY_INVALID', 'visibility', 'visibility ' + JSON.stringify(obs.visibility ?? null) + ' is outside closed enum [' + VISIBILITY_STATES.join(', ') + ']');
  }

  if (!isNonEmptyString(obs.visual_literal)) {
    add('VISUAL_LITERAL_MISSING', 'visual_literal', 'visual_literal must be a non-empty literal visual description');
  } else {
    if (BOILERPLATE_RE.test(obs.visual_literal.trim())) {
      add('BOILERPLATE_REJECTED', 'visual_literal', 'visual_literal contains unsighted boilerplate text');
    }
    scanAgnosticStrings(obs.visual_literal, 'visual_literal', strictAgnostic, forbiddenRes, add);
  }

  if (obs.environment_literal !== undefined) {
    scanAgnosticStrings(obs.environment_literal, 'environment_literal', strictAgnostic, forbiddenRes, add);
  }
  if (obs.visible_sfx !== undefined) {
    scanAgnosticStrings(obs.visible_sfx, 'visible_sfx', strictAgnostic, forbiddenRes, add);
  }

  if (!Array.isArray(obs.subjects)) {
    add('SUBJECTS_MISSING', 'subjects', 'subjects must be an array (may be empty for pure scenery panels)');
  } else {
    const seenHandles = new Set();
    obs.subjects.forEach((subj, i) => {
      const prefix = 'subjects[' + i + ']';
      if (!subj || typeof subj !== 'object' || Array.isArray(subj)) {
        add('SUBJECT_INVALID', prefix, 'subject entry must be an object');
        return;
      }
      if (!isNonEmptyString(subj.handle)) {
        add('SUBJECT_HANDLE_MISSING', prefix + '.handle', 'subject.handle must be a non-empty agnostic handle (e.g. SUBJ_01)');
      } else {
        if (seenHandles.has(subj.handle)) {
          add('SUBJECT_HANDLE_DUPLICATE', prefix + '.handle', 'duplicate subject handle ' + subj.handle);
        }
        seenHandles.add(subj.handle);
        if (strictAgnostic && WIKILINK_RE.test(subj.handle)) {
          add('NON_AGNOSTIC_HANDLE', prefix + '.handle', 'subject.handle must not contain [[wikilinks]]');
        }
      }
      if (!SUBJECT_ROLE_SET.has(subj.role)) {
        add('ENUM_SUBJECT_ROLE_INVALID', prefix + '.role', 'subject.role ' + JSON.stringify(subj.role ?? null) + ' is outside closed enum [' + SUBJECT_ROLES.join(', ') + ']');
      }
      if (!SHOT_SCALE_SET.has(subj.shot_scale)) {
        add('ENUM_SHOT_SCALE_INVALID', prefix + '.shot_scale', 'subject.shot_scale ' + JSON.stringify(subj.shot_scale ?? null) + ' is outside closed enum [' + SHOT_SCALES.join(', ') + ']');
      }
      if (!POV_ANGLE_SET.has(subj.pov_angle)) {
        add('ENUM_POV_ANGLE_INVALID', prefix + '.pov_angle', 'subject.pov_angle ' + JSON.stringify(subj.pov_angle ?? null) + ' is outside closed enum [' + POV_ANGLES.join(', ') + ']');
      }
      if (!VISIBILITY_SET.has(subj.visibility)) {
        add('ENUM_VISIBILITY_INVALID', prefix + '.visibility', 'subject.visibility ' + JSON.stringify(subj.visibility ?? null) + ' is outside closed enum [' + VISIBILITY_STATES.join(', ') + ']');
      }
      if (!isNonEmptyString(subj.visual_cues)) {
        add('SUBJECT_CUES_MISSING', prefix + '.visual_cues', 'subject.visual_cues must be a non-empty visual cue description');
      } else {
        if (strictAgnostic && WIKILINK_RE.test(subj.visual_cues)) {
          add('NON_AGNOSTIC_CUES', prefix + '.visual_cues', 'subject.visual_cues must be agnostic (no [[wikilinks]])');
        }
        const wms = findWatermarks(subj.visual_cues);
        if (wms.length) {
          add('WATERMARK_LEAK', prefix + '.visual_cues', 'scanlation watermark leaked: ' + wms.map((w) => w.label).join(', '));
        }
      }
    });
  }

  return { ok: errors.length === 0, errors };
}

/**
 * Deterministic, fail-closed POV-bucket vs outlier-quarantine router for Pass 4 entity.dup_harvest.
 *
 * Returns:
 *   { decision: 'bucket', bucket: <POV_BUCKETS member>, reasons: [] }
 *   OR
 *   { decision: 'outlier', bucket: 'outliers', reasons: [ ... ] }
 */
export function classifyPovBucket(appearance, extractorCrop = null, policy = {}) {
  const maxDriftDe00 = policy.maxDriftDe00 ?? 18.0;
  const minFgFrac = policy.minFgFrac ?? 0.08;
  const maxAspectRatio = policy.maxAspectRatio ?? 3.4;

  const reasons = [];
  const scale = appearance?.shot_scale;
  const pov = appearance?.pov_angle;
  const vis = appearance?.visibility;

  // Fail-closed: missing or out-of-set closed enum values ALWAYS quarantine!
  if (!SHOT_SCALE_SET.has(scale)) reasons.push('enum_invalid:shot_scale=' + String(scale ?? 'missing'));
  if (!POV_ANGLE_SET.has(pov)) reasons.push('enum_invalid:pov_angle=' + String(pov ?? 'missing'));
  if (!VISIBILITY_SET.has(vis)) reasons.push('enum_invalid:visibility=' + String(vis ?? 'missing'));

  // Visual scanlation watermark banner quarantine (B1)
  const vwm = appearance?.visual_watermarks || extractorCrop?.visual_watermarks || [];
  if (Array.isArray(vwm) && vwm.length > 0) {
    reasons.push('visual_watermark_banner(' + vwm.map((w) => w.corner || 'corner').join(',') + ')');
  }

  // 1. Visibility / occlusion / FX / silhouette quarantine
  if (vis === 'fx_heavy' || vis === 'silhouette' || vis === 'motion_blur' || vis === 'occluded') {
    reasons.push('visibility=' + vis);
  }
  if (pov === 'silhouette_obscured') {
    reasons.push('pov_angle=silhouette_obscured');
  }
  if (scale === 'EWS') {
    reasons.push('shot_scale=EWS (entity too distant)');
  }

  // 2. Extreme aspect ratio mega-strip quarantine (skip for intentional tight crops)
  const w = Number(appearance?.width_px || extractorCrop?.width || 0);
  const h = Number(appearance?.height_px || extractorCrop?.height || 0);
  if (w > 0 && h > 0 && !appearance?.is_tight_crop) {
    const ar = Math.max(h / w, w / h);
    if (ar > maxAspectRatio) {
      reasons.push('extreme_vertical_strip (aspect=' + ar.toFixed(2) + ' > ' + maxAspectRatio + ')');
    }
  }

  // 3. Extractor foreground-fraction & CIE Lab palette-drift quarantine
  if (extractorCrop && typeof extractorCrop === 'object') {
    if (typeof extractorCrop.fg_frac === 'number' && extractorCrop.fg_frac < minFgFrac) {
      reasons.push('low_foreground_fraction (fg=' + (extractorCrop.fg_frac * 100).toFixed(1) + '% < ' + (minFgFrac * 100).toFixed(0) + '%)');
    }
    if (typeof extractorCrop.palette_drift_de00 === 'number' && extractorCrop.palette_drift_de00 > maxDriftDe00) {
      reasons.push('palette_drift_de00=' + extractorCrop.palette_drift_de00.toFixed(2) + ' > ' + maxDriftDe00);
    }
  }

  if (reasons.length > 0) {
    return { decision: 'outlier', bucket: 'outliers', reasons };
  }

  // 4. Deterministic canonical POV bucket assignment
  if (scale === 'INSERT_DETAIL' || (scale === 'ECU' && pov !== 'front') || (scale === 'CU' && (pov === 'three_quarter_left' || pov === 'three_quarter_right'))) {
    return { decision: 'bucket', bucket: 'closeup_detail', reasons: [] };
  }
  if (pov === 'back' || pov === 'three_quarter_back') {
    return { decision: 'bucket', bucket: 'back', reasons: [] };
  }
  if (pov === 'profile_left' || pov === 'profile_right') {
    return { decision: 'bucket', bucket: 'profile', reasons: [] };
  }
  if (pov === 'front') {
    return { decision: 'bucket', bucket: 'front', reasons: [] };
  }
  if (scale === 'WS' || scale === 'MWS') {
    return { decision: 'bucket', bucket: 'full_body', reasons: [] };
  }
  if (pov === 'three_quarter_left' || pov === 'three_quarter_right') {
    return { decision: 'bucket', bucket: 'three_quarter', reasons: [] };
  }
  if (pov === 'high_angle' || pov === 'low_angle' || pov === 'overhead_top' || pov === 'dutch_dynamic') {
    return { decision: 'bucket', bucket: 'dynamic_angle', reasons: [] };
  }
  return { decision: 'outlier', bucket: 'outliers', reasons: ['unmapped_pov:' + String(pov)] };
}
