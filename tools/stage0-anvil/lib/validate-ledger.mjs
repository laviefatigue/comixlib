// Strict binary index, taxonomy & continuity validator.
//
// Reads gated_manifest.json + chunks_out/*.json and hard-rejects:
//   * incomplete/duplicated/extra event coverage
//   * non-VLM Track A statuses (AUTO_INDEXED_LITERAL), boilerplate/template literal_actions
//   * unknown non-Unidentified entity ids (aliases must resolve via canonical_entities.json)
//   * Track B raw-OCR fallback (OCR_EXTRACTED), null speakers, invalid deliveries,
//     scanlation watermark leaks, OCR-corrupt tokens (unless source_typo_verified: true)
//   * taxonomy violations: only characters may speak; Narrator/Offscreen_Voice are
//     non-diegetic slots that cannot appear, commit state or be mentioned
//   * continuity violations from continuity_rules.json
//
// PASS -> chapter_verified_ledger.json (alias-resolved canonical ledger) + VERIFIED_LOCKED
// FAIL -> validation_report.json + VALIDATION_FAILED. Never silently locks.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { listJsonFiles, readJsonStrict, sha256File, toPosix, writeJsonAtomic } from './fs-util.mjs';
import { loadEntities } from './entities.mjs';
import { LOCKED_STATES, S, assertTransition, loadQueue, setChapterState, withQueueLock } from './queue.mjs';

export const TRACK_A_VERIFIED = 'VLM_SIGHTED_VERIFIED';
export const TRACK_B_OK = new Set(['VLM_VERBATIM_VERIFIED', 'SILENT_ACTION_VERIFIED']);
export const DELIVERIES = new Set(['speech', 'shout', 'thought', 'narration', 'whisper', 'sfx_callout']);

export class MergeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MergeError';
    this.exitCode = 2;
  }
}

// Boilerplate template strings like "Dialogue HARD panel (900x19022)" or
// "Silent physical action HARD panel (1532×4850px, ...)" — the sound of an unsighted run.
export const BOILERPLATE_RE = /^(?:dialogue|silent\s+physical\s+action)\s+hard\s+panel\s*\(\d+\s*[xX×]\s*\d+/i;

// Targeted scanlation-promo patterns: bare English words like "discord" or
// "discordant" must NEVER false-positive, while group names ("Asura Scans",
// "Reaper Scans"), promo phrases ("Join Our Discord"), invite links (discord.gg)
// and domain-like scanlation URLs (anything .com/.gg/.net/.org) ARE caught.
const WATERMARK_PATTERNS = [
  ['asura scans', /asura\s*scans/i],
  ['sura scans', /sura\s*scans/i],
  ['reaper scans', /reaper\s*scans/i],
  ['asura.gg', /asura\.gg/i],
  ['join our discord', /join\s+our\s+discord/i],
  ['discord.gg', /discord\.gg/i],
  ['m7med', /m7med/i],
  ['scanlation domain', /\b[a-z0-9-]+\.(com|gg|net|org)\b/i],
];

export function findWatermarks(text) {
  const s = String(text ?? '');
  const hits = [];
  let sawAsura = false;
  for (const [label, re] of WATERMARK_PATTERNS) {
    if (label === 'sura scans' && sawAsura) continue; // "asura scans" already covers it
    if (re.test(s)) {
      hits.push({ label });
      if (label === 'asura scans') sawAsura = true;
    }
  }
  return hits;
}

// OCR-corruption detector.
//   CAUGHT:  "BL00D", "F00L", "TR00PS", "5word", "HELL0", "5WOZP", "F0Rces",
//            "K|LL", "$WORD", "K/LL/N", "Ø"/"€" glued into words
//   ALLOWED: comic ordinals/units ("1ST", "2ND", "3RD", "4TH", "10KM", "100HP"),
//            pure-alpha slash compounds ("AND/OR", "YES/NO", "LIFE/DEATH"),
//            price tags ("$100", "5 gold") and lowercase ordinals ("2nd")
// Genuine scanlation typos ("WAS BEEN") must be flagged source_typo_verified: true to pass.
export function detectOcrGarbage(text) {
  const bad = [];
  const tokens = String(text ?? '')
    .split(/\s+/)
    .map((t) => t.replace(/^[^A-Za-z0-9Ø€$£¥|/]+|[^A-Za-z0-9Ø€$£¥|/]+$/g, ''))
    .filter(Boolean);
  for (const tok of tokens) {
    if (/[Ø€]/.test(tok) && /[A-Za-z]/.test(tok)) {
      bad.push({ token: tok, reason: 'special glyph (Ø/€) embedded in a word' });
    } else if (/[A-Za-z]\|[A-Za-z]/.test(tok)) {
      bad.push({ token: tok, reason: 'pipe-as-letter corruption (K|LL style)' });
    } else if (/[€$£¥][A-Za-z]{2,}|[A-Za-z]{2,}[€$£¥]/.test(tok)) {
      bad.push({ token: tok, reason: 'currency glyph glued to a word ($WORD style)' });
    } else if (tok.includes('/')) {
      const parts = tok.split('/').filter(Boolean);
      if (parts.length >= 2 && parts.some((p) => /^[A-Za-z]$/.test(p))) {
        bad.push({ token: tok, reason: 'slash-corruption (K/LL/N style)' });
      }
    } else if (/[A-Za-z]\d+[A-Za-z]/.test(tok)) {
      bad.push({ token: tok, reason: 'digits embedded inside a word (F00L style)' });
    } else if (/[A-Za-z]{3,}\d+$/.test(tok)) {
      bad.push({ token: tok, reason: 'digit appended to a word (HELL0 style)' });
    } else if (/^\d{1,2}[a-z]{3,}/.test(tok)) {
      bad.push({ token: tok, reason: 'digit glued to a lowercase word (5word style)' });
    } else if (/^\d{1,2}[A-Z]{3,}/.test(tok)) {
      bad.push({ token: tok, reason: 'digit glued to an uppercase word (5WOZP style)' });
    }
  }
  return bad;
}

// "helmet_off" -> { key: 'helmet', value: 'off' }; single-token costume states parse to null.
export function parseCostumeState(costumeState) {
  const m = /^([A-Za-z0-9]+)[_-]([A-Za-z0-9]+)$/.exec(String(costumeState ?? '').trim());
  return m ? { key: m[1].toLowerCase(), value: m[2].toLowerCase() } : null;
}

// ---------------------------------------------------------------------------
// Continuity engine (declarative, sequence-checked over gated event order)
// ---------------------------------------------------------------------------

export class ContinuityConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ContinuityConfigError';
    this.exitCode = 2;
  }
}

function normalizeRule(raw, idx, entities, indexById) {
  const r = raw ?? {};
  if (r.type === 'forbidden_state_before_event') {
    const ent = entities.resolve(r.entity_id);
    if (!ent || ent.special === 'narrator' || ent.special === 'offscreen') {
      throw new ContinuityConfigError(`rule #${idx}: entity_id "${r.entity_id}" does not resolve to a diegetic entity`);
    }
    if (!r.state_key || !r.forbidden_value) {
      throw new ContinuityConfigError(`rule #${idx}: state_key and forbidden_value are required`);
    }
    if (!r.trigger?.state_key || !r.trigger?.value) {
      throw new ContinuityConfigError(`rule #${idx}: trigger {state_key, value} is required`);
    }
    return {
      idx,
      type: r.type,
      entity_id: ent.id,
      state_key: String(r.state_key),
      forbidden_value: String(r.forbidden_value),
      trigger: { state_key: String(r.trigger.state_key), value: String(r.trigger.value) },
    };
  }
  if (r.type === 'forbidden_entity_in_chapter_range') {
    const ent = entities.resolve(r.entity_id);
    if (!ent || ent.special === 'narrator' || ent.special === 'offscreen') {
      throw new ContinuityConfigError(`rule #${idx}: entity_id "${r.entity_id}" does not resolve to a diegetic entity`);
    }
    const range = Array.isArray(r.range) ? r.range : [];
    const fromIdx = indexById.get(range[0]);
    const toIdx = indexById.get(range[1]);
    if (fromIdx === undefined || toIdx === undefined || fromIdx > toIdx) {
      throw new ContinuityConfigError(`rule #${idx}: range must be [fromGatedEventId, toGatedEventId], both present in the manifest in order`);
    }
    const entryRequires = r.entry_requires ?? null;
    if (entryRequires !== null && entryRequires !== 'state_commit') {
      throw new ContinuityConfigError(`rule #${idx}: entry_requires must be null or "state_commit", got "${entryRequires}"`);
    }
    return { idx, type: r.type, entity_id: ent.id, fromIdx, toIdx, entry_requires: entryRequires };
  }
  throw new ContinuityConfigError(
    `rule #${idx}: unsupported rule type "${r.type}" (supported: forbidden_state_before_event, forbidden_entity_in_chapter_range)`,
  );
}

// events: alias-resolved ledger events in gated order. Returns violations[].
export function runContinuity(events, rules, entities, indexIds) {
  // Event slots may be null (manifest positions whose chunk event is missing); nulls keep
  // positions stable so rule ranges index against the MANIFEST, never against whatever
  // subset of events happened to be indexed. indexIds lets callers supply the full
  // manifest id list even when slots are null.
  const violations = [];
  const ids = indexIds ?? events.map((e) => e?.gated_event_id ?? null);
  const norm = (rules?.rules ?? []).map((r, i) => normalizeRule(r, i, entities, new Map(ids.map((id, j) => [id, j]))));

  const state = new Map(); // "entity|key" -> value
  const initial = rules?.initial_states ?? {};
  for (const [entRaw, kv] of Object.entries(initial)) {
    const ent = entities.resolve(entRaw);
    if (!ent || ent.special === 'narrator' || ent.special === 'offscreen') {
      throw new ContinuityConfigError(`initial_states: "${entRaw}" does not resolve to a diegetic entity`);
    }
    for (const [k, v] of Object.entries(kv ?? {})) state.set(`${ent.id}|${k}`, String(v));
  }

  const triggerSeen = new Set();
  const commitIndicesByEntity = new Map(); // entity -> sorted indices carrying any state_commit

  // A prior locked chapter that already ended in the trigger value arms its rule:
  // e.g. a chapter starting mid-helmet-drop tolerates helmet=off evidence from panel one.
  for (const r of norm) {
    if (r.type === 'forbidden_state_before_event'
      && state.get(`${r.entity_id}|${r.trigger.state_key}`) === r.trigger.value) {
      triggerSeen.add(r.idx);
    }
  }

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    if (!ev) continue;
    const ta = ev.track_a_happening ?? {};
    const commits = ta.state_commits ?? [];

    // (A) Mark rule triggers + record entry-commit indices BEFORE judging this event's evidence:
    //     a single event may legitimately drop the helmet AND show it off.
    for (const r of norm) {
      if (r.type !== 'forbidden_state_before_event') continue;
      if (!triggerSeen.has(r.idx)) {
        if (commits.some((c) => c.entity_id === r.entity_id && c.state_key === r.trigger.state_key && c.state_value === r.trigger.value)) {
          triggerSeen.add(r.idx);
        }
      }
    }
    for (const c of commits) {
      let arr = commitIndicesByEntity.get(c.entity_id);
      if (!arr) {
        arr = [];
        commitIndicesByEntity.set(c.entity_id, arr);
      }
      if (!arr.includes(i)) arr.push(i);
    }

    // (B) Collect visual-state evidence: state_commits + parseable pov costume states.
    const evidence = [];
    for (const c of commits) evidence.push({ entity: c.entity_id, key: c.state_key, value: c.state_value, src: 'state_commit' });
    for (const p of ta.pov_appearances ?? []) {
      const parsed = parseCostumeState(p.costume_state);
      if (parsed) evidence.push({ entity: p.entity_id, key: parsed.key, value: parsed.value, src: 'pov_costume_state' });
    }

    // (C) forbidden_state_before_event
    for (const evd of evidence) {
      for (const r of norm) {
        if (r.type !== 'forbidden_state_before_event') continue;
        if (r.entity_id !== evd.entity || r.state_key !== evd.key || r.forbidden_value !== evd.value) continue;
        const carried = state.get(`${evd.entity}|${evd.key}`) === r.forbidden_value; // carryover from a prior locked chapter
        if (!triggerSeen.has(r.idx) && !carried) {
          violations.push({
            rule_index: r.idx,
            rule_type: r.type,
            event_id: ev.gated_event_id,
            detail: `${evd.entity} ${evd.key}=${evd.value} (${evd.src}) appears before any ${r.trigger.state_key}=${r.trigger.value} commit and without chapter-carryover state`,
          });
        }
      }
    }

    // (D) forbidden_entity_in_chapter_range
    const appears = new Set([...(ta.appears_in ?? []), ...(ta.pov_appearances ?? []).map((p) => p.entity_id)]);
    for (const r of norm) {
      if (r.type !== 'forbidden_entity_in_chapter_range') continue;
      if (!appears.has(r.entity_id) || i < r.fromIdx || i > r.toIdx) continue;
      if (r.entry_requires !== 'state_commit') {
        violations.push({
          rule_index: r.idx,
          rule_type: r.type,
          event_id: ev.gated_event_id,
          detail: `${r.entity_id} appears inside forbidden span ${r.fromIdx}..${r.toIdx} with no entry mechanism allowed`,
        });
      } else {
        // Entry must be committed AT OR AFTER the span opens and no later than this
        // panel: a commit from BEFORE the forbidden span does not authorize an
        // appearance inside it.
        const idxs = commitIndicesByEntity.get(r.entity_id);
        const hasEntry = Array.isArray(idxs) && idxs.some((c) => c >= r.fromIdx && c <= i);
        if (!hasEntry) {
          violations.push({
            rule_index: r.idx,
            rule_type: r.type,
            event_id: ev.gated_event_id,
            detail: `${r.entity_id} appears inside forbidden span at ${ev.gated_event_id} without an entry state_commit within the span at or before that panel`,
          });
        }
      }
    }

    // (E) Apply normal state transitions.
    for (const c of commits) state.set(`${c.entity_id}|${c.state_key}`, c.state_value);
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Event-level validation
// ---------------------------------------------------------------------------

function validateEvent(ev, mEntry, ctx) {
  const { h, w, entities } = ctx;
  const id = mEntry.gated_event_id;
  if (typeof ev !== 'object' || ev === null) {
    h('EVENT_MALFORMED', id, 'event is not an object');
    return null;
  }
  if (ev.gated_event_id !== id) {
    h('EVENT_ID_MISMATCH', id, `event carries gated_event_id "${ev.gated_event_id}" but sits at manifest slot ${id}`);
  }

  // ---- Track A: sighted visual happening ----
  const ta = ev.track_a_happening;
  if (typeof ta !== 'object' || ta === null) {
    h('TRACK_A_MISSING', id, 'track_a_happening is missing');
    return null;
  }
  if (ta.status !== TRACK_A_VERIFIED) {
    h('TRACK_A_STATUS', id, `track_a_happening.status must be ${TRACK_A_VERIFIED}, got "${ta.status}"`);
  }
  const action = typeof ta.literal_action === 'string' ? ta.literal_action.trim() : '';
  if (action.length < 12) {
    h('TRACK_A_ACTION', id, `literal_action must be a meaningful string (>=12 chars), got ${action ? `"${action}" (${action.length} chars)` : 'empty/missing'}`);
  }
  if (BOILERPLATE_RE.test(action)) {
    h('TRACK_A_BOILERPLATE', id, `literal_action is boilerplate template text: "${action.slice(0, 80)}"`);
  }

  const appearsResolved = [];
  if (!Array.isArray(ta.appears_in)) {
    h('APPEARS_INVALID', id, `track_a_happening.appears_in must be an array, got ${typeof ta.appears_in}`);
  } else {
    for (const raw of ta.appears_in) {
      const r = entities.resolve(raw);
      if (!r) {
        h('ENTITY_UNKNOWN', id, `appears_in references unknown entity "${raw}" (aliases must resolve via canonical_entities.json; only Unidentified_* may be unlisted)`);
        continue;
      }
      if (r.special === 'narrator' || r.special === 'offscreen') {
        h('ENTITY_NON_DIEGETIC', id, `non-diegetic slot "${raw}" cannot be visually drawn in a panel`);
        continue;
      }
      if (!appearsResolved.includes(r.id)) appearsResolved.push(r.id); // dedupe after alias resolution
    }
  }

  const commitsResolved = [];
  if (!Array.isArray(ta.state_commits)) {
    h('STATE_COMMITS_INVALID', id, `track_a_happening.state_commits must be an array, got ${typeof ta.state_commits}`);
  } else {
    for (const c of ta.state_commits) {
      const okShape = typeof c === 'object' && c !== null
        && typeof c.entity_id === 'string' && c.entity_id.trim()
        && typeof c.state_key === 'string' && c.state_key.trim()
        && typeof c.state_value === 'string' && c.state_value.trim();
      if (!okShape) {
        h('STATE_COMMIT_INVALID', id, `state_commit must be {entity_id, state_key, state_value} with non-empty strings, got ${JSON.stringify(c)}`);
        continue;
      }
      const r = entities.resolve(c.entity_id);
      if (!r) {
        h('ENTITY_UNKNOWN', id, `state_commit references unknown entity "${c.entity_id}"`);
        continue;
      }
      if (r.special === 'narrator' || r.special === 'offscreen') {
        h('ENTITY_NON_DIEGETIC', id, `non-diegetic slot "${c.entity_id}" cannot carry a state commit`);
        continue;
      }
      commitsResolved.push({ entity_id: r.id, state_key: c.state_key.trim(), state_value: c.state_value.trim() });
    }
  }

  const povResolved = [];
  if (!Array.isArray(ta.pov_appearances)) {
    h('POV_INVALID', id, `track_a_happening.pov_appearances must be an array, got ${typeof ta.pov_appearances}`);
  } else {
    for (const p of ta.pov_appearances) {
      if (typeof p !== 'object' || p === null) {
        h('POV_INVALID', id, 'pov_appearance must be an object');
        continue;
      }
      const fields = ['entity_id', 'costume_state', 'shot_scale', 'pov_angle', 'action_or_expression'];
      const missing = fields.filter((f) => typeof p[f] !== 'string' || !p[f].trim());
      if (missing.length) {
        h('POV_INVALID', id, `pov_appearance missing/empty field(s): ${missing.join(', ')} in ${JSON.stringify(p)}`);
        continue;
      }
      const r = entities.resolve(p.entity_id);
      if (!r) {
        h('ENTITY_UNKNOWN', id, `pov_appearance references unknown entity "${p.entity_id}"`);
        continue;
      }
      if (r.special === 'narrator' || r.special === 'offscreen') {
        h('ENTITY_NON_DIEGETIC', id, `non-diegetic slot "${p.entity_id}" cannot have a POV appearance`);
        continue;
      }
      if (r.type !== 'character' && r.special !== 'unidentified' && r.type !== 'unidentified') {
        h('POV_ENTITY_NOT_CHARACTER', id, `pov_appearance entity "${p.entity_id}" is type ${r.type}; POV/Flats references are for characters (or Unidentified_*) only`);
        continue;
      }
      povResolved.push({
        entity_id: r.id,
        costume_state: p.costume_state.trim(),
        shot_scale: p.shot_scale.trim(),
        pov_angle: p.pov_angle.trim(),
        action_or_expression: p.action_or_expression.trim(),
      });
    }
  }

  // ---- Track B: verified speech ----
  const tb = ev.track_b_said;
  if (typeof tb !== 'object' || tb === null) {
    h('TRACK_B_MISSING', id, 'track_b_said is missing');
    return null;
  }
  if (!TRACK_B_OK.has(tb.status)) {
    const extra = tb.status === 'OCR_EXTRACTED' ? ' — raw OCR fallback is banned (24-49% garbled text regression)' : '';
    h('TRACK_B_STATUS', id, `track_b_said.status must be VLM_VERBATIM_VERIFIED or SILENT_ACTION_VERIFIED, got "${tb.status}"${extra}`);
  }
  const utsResolved = [];
  if (!Array.isArray(tb.utterances)) {
    h('UTTERANCES_INVALID', id, `track_b_said.utterances must be an array, got ${typeof tb.utterances}`);
  } else {
    for (const u of tb.utterances) {
      if (typeof u !== 'object' || u === null) {
        h('UTTERANCE_MALFORMED', id, 'utterance must be an object');
        continue;
      }
      const speakerRaw = u.speaker ?? null;
      if (speakerRaw === null || speakerRaw === undefined || speakerRaw === '') {
        h('SPEAKER_MISSING', id, `utterance has a null/missing speaker: "${String(u.verbatim_text ?? '').slice(0, 60)}"`);
        continue;
      }
      const sr = entities.resolve(speakerRaw);
      if (!sr) {
        h('SPEAKER_UNKNOWN', id, `speaker "${speakerRaw}" does not resolve to a canonical character, Unidentified_*, Narrator or Offscreen_Voice`);
        continue;
      }
      if (sr.special !== 'narrator' && sr.special !== 'offscreen' && sr.special !== 'unidentified' && sr.type !== 'character') {
        h('SPEAKER_NOT_CHARACTER', id, `speaker "${speakerRaw}" resolves to ${sr.id} of type ${sr.type}; only characters may speak (taxonomy violation)`);
        continue;
      }
      const delivery = typeof u.delivery === 'string' ? u.delivery.trim() : '';
      if (!DELIVERIES.has(delivery)) {
        h('DELIVERY_INVALID', id, `utterance delivery must be one of ${[...DELIVERIES].join('|')}, got "${delivery}"`);
        continue;
      }
      const text = typeof u.verbatim_text === 'string' ? u.verbatim_text.trim() : '';
      if (!text) {
        h('TEXT_MISSING', id, `utterance by "${speakerRaw}" has empty/missing verbatim_text`);
        continue;
      }
      const wm = findWatermarks(text);
      if (wm.length) {
        h('WATERMARK_TEXT', id, `scanlation watermark pattern(s) ${wm.map((x) => `'${x.label}'`).join(', ')} leaked into verbatim_text: "${text.slice(0, 90)}"`);
        continue;
      }
      const typoOk = u.source_typo_verified === true || tb.source_typo_verified === true;
      if (!typoOk) {
        const garbage = detectOcrGarbage(text);
        if (garbage.length) {
          h('OCR_GARBAGE', id, `OCR-corrupt token(s) ${garbage.map((g) => `"${g.token}" (${g.reason})`).join(', ')} in verbatim_text "${text.slice(0, 90)}" — set source_typo_verified:true only for genuine scanlation typos`);
          continue;
        }
      }
      let mentionedRaw = u.mentioned_entities ?? [];
      if (!Array.isArray(mentionedRaw)) {
        h('MENTION_INVALID', id, `mentioned_entities must be an array, got ${typeof u.mentioned_entities}`);
        mentionedRaw = [];
      }
      const mentionedResolved = [];
      for (const raw of mentionedRaw) {
        const r = entities.resolve(raw);
        if (!r) {
          h('MENTION_UNKNOWN', id, `mentioned_entities references unknown entity "${raw}"`);
          continue;
        }
        if (r.special === 'narrator' || r.special === 'offscreen') {
          h('MENTION_NON_DIEGETIC', id, `mentioned_entities cannot contain non-diegetic slot "${raw}"`);
          continue;
        }
        if (!mentionedResolved.includes(r.id)) mentionedResolved.push(r.id); // dedupe after alias resolution
      }
      utsResolved.push({
        speaker: sr.id,
        delivery,
        verbatim_text: text,
        mentioned_entities: mentionedResolved,
        ...(u.source_typo_verified === true ? { source_typo_verified: true } : {}),
      });
    }
  }
  if (action) {
    // Once per event (not per utterance): honest watermark documentation in the action
    // is a warning; dialogue leaks stay hard errors inside the loop above.
    const wmAction = findWatermarks(action);
    if (wmAction.length) {
      w('WATERMARK_IN_ACTION', id, `literal_action references watermark pattern(s) ${wmAction.map((x) => x.label).join(', ')} — panel watermark is visible; dialogue above must stay clean`);
    }
  }
  if (tb.status === 'SILENT_ACTION_VERIFIED' && tb.utterances?.length > 0) {
    h('SILENT_WITH_UTTERANCES', id, 'track_b_said is SILENT_ACTION_VERIFIED but the utterances array is non-empty');
  }
  if (tb.status === 'VLM_VERBATIM_VERIFIED' && (tb.utterances?.length ?? 0) === 0) {
    w('VERBATIM_NO_UTTERANCES', id, 'status VLM_VERBATIM_VERIFIED but zero utterances recorded — suspicious for a dialogue panel');
  }

  return {
    gated_event_id: id,
    source_hard_id: mEntry.source_hard_id,
    source_file: mEntry.source_file,
    panel_image: mEntry.panel_image,
    sha256: mEntry.sha256,
    width_px: mEntry.width_px,
    height_px: mEntry.height_px,
    part_index: mEntry.part_index,
    part_total: mEntry.part_total,
    y_start: mEntry.y_start,
    y_end: mEntry.y_end,
    track_a_happening: {
      status: ta.status,
      literal_action: action,
      appears_in: appearsResolved,
      state_commits: commitsResolved,
      pov_appearances: povResolved,
    },
    track_b_said: { status: tb.status, utterances: utsResolved },
  };
}

// ---------------------------------------------------------------------------
// Chapter-level validation
// ---------------------------------------------------------------------------

export async function buildValidationInput({ outDir, chapter }) {
  const chDir = path.join(outDir, 'chapters', chapter);
  const manifestPath = path.join(chDir, 'gated_manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new MergeError(`no gated_manifest.json for ${chapter} — run slice-gate first`);
  }
  const manifest = readJsonStrict(manifestPath);
  const manifestSha = await sha256File(manifestPath);
  const files = await listJsonFiles(path.join(chDir, 'chunks_out'));
  const chunks = [];
  for (const f of files) {
    let c;
    try {
      c = readJsonStrict(f);
    } catch (err) {
      // Torn/malformed chunk JSON becomes a reportable CHUNK_MALFORMED failure, never a crash.
      chunks.push({ __file: path.basename(f), __parse_error: err.message });
      continue;
    }
    c.__file = path.basename(f);
    chunks.push(c);
  }
  return { manifest, manifestSha, chunks };
}

export function validateChapterInput({ chapter, manifest, chunks, entities, continuity }) {
  const hard = [];
  const warnings = [];
  const failingEvents = Object.create(null);
  const h = (code, eventId, detail) => {
    hard.push({ code, event_id: eventId ?? null, detail });
    if (eventId) (failingEvents[eventId] ??= []).push(code);
  };
  const w = (code, eventId, detail) => warnings.push({ code, event_id: eventId ?? null, detail });

  // ---- Coverage: every gated event indexed exactly once, nothing extra ----
  const manifestEvents = Array.isArray(manifest.gated_events) ? manifest.gated_events : [];
  const byId = new Map();
  for (const m of manifestEvents) {
    if (!m?.gated_event_id) {
      h('MANIFEST_MALFORMED', null, 'manifest entry is missing gated_event_id');
      continue;
    }
    if (byId.has(m.gated_event_id)) h('MANIFEST_DUP', m.gated_event_id, 'gated event id appears twice in the manifest');
    byId.set(m.gated_event_id, m);
  }
  if (byId.size === 0) h('NO_GATED_EVENTS', null, 'gated manifest contains zero events — slice-gate produced nothing');

  const seen = new Map();
  const chunkIds = new Set();
  for (const c of chunks) {
    const fname = c.__file ?? '<chunk>';
    if (c.__parse_error) {
      h('CHUNK_MALFORMED', null, `${fname}: torn/malformed JSON — ${c.__parse_error}`);
      continue;
    }
    if (typeof c !== 'object' || c === null || !Array.isArray(c.events)) {
      h('CHUNK_MALFORMED', null, `${fname}: chunk file must be an object with an events[] array`);
      continue;
    }
    if (typeof c.chapter === 'string' && c.chapter && c.chapter !== chapter) {
      h('CHUNK_WRONG_CHAPTER', null, `${fname}: chunk claims chapter "${c.chapter}" but sits in ${chapter}`);
    }
    if (c.chunk_id != null) {
      if (chunkIds.has(c.chunk_id)) h('CHUNK_ID_DUP', null, `${fname}: chunk_id "${c.chunk_id}" is already used by another chunk file (parallel indexers must write disjoint paths)`);
      chunkIds.add(c.chunk_id);
    }
    for (const ev of c.events) {
      const eid = ev?.gated_event_id;
      if (!eid) {
        h('EVENT_ID_MISSING', null, `${fname}: an event is missing gated_event_id`);
        continue;
      }
      seen.set(eid, (seen.get(eid) ?? 0) + 1);
    }
  }
  for (const [id, n] of seen) {
    if (n > 1) h('COVERAGE_DUPLICATE', id, `event indexed ${n} times across chunk files (must be exactly once)`);
  }
  for (const id of byId.keys()) {
    if (!seen.has(id)) h('COVERAGE_MISSING', id, 'gated event was never indexed in any chunk file (100% panel coverage required)');
  }
  for (const id of seen.keys()) {
    if (!byId.has(id)) h('COVERAGE_EXTRA', id, 'indexed event is not in the gated manifest');
  }

  // ---- Per-event contract ----
  const evById = new Map();
  for (const c of chunks) {
    if (!Array.isArray(c.events)) continue;
    for (const ev of c.events) {
      if (ev?.gated_event_id && !evById.has(ev.gated_event_id)) evById.set(ev.gated_event_id, ev);
    }
  }
  const resolvedEvents = [];
  for (const m of manifestEvents) {
    const id = m?.gated_event_id;
    if (!id || !byId.has(id)) continue;
    const ev = evById.get(id);
    if (!ev) continue; // COVERAGE_MISSING already recorded
    const resolved = validateEvent(ev, m, { h, w, entities });
    if (resolved) resolvedEvents.push(resolved);
  }

  // ---- Continuity (over canonical resolved events, aligned to MANIFEST positions) ----
  // Misconfigured rules are a failure condition, not a crash: they land in the report.
  if (continuity) {
    try {
      const resolvedById = new Map(resolvedEvents.map((e) => [e.gated_event_id, e]));
      const aligned = manifestEvents.map((m) => resolvedById.get(m?.gated_event_id) ?? null);
      const manifestIdList = manifestEvents.map((m) => m?.gated_event_id ?? null);
      const violations = runContinuity(aligned, continuity, entities, manifestIdList);
      for (const v of violations) {
        h(`CONTINUITY_${String(v.rule_type).toUpperCase()}`, v.event_id, `rule #${v.rule_index}: ${v.detail}`);
      }
    } catch (err) {
      if (err instanceof ContinuityConfigError) h('CONTINUITY_CONFIG', null, err.message);
      else throw err;
    }
  }

  const stats = {
    events: resolvedEvents.length,
    chunks: chunks.length,
    utterances: resolvedEvents.reduce((n, e) => n + e.track_b_said.utterances.length, 0),
    visual_appearances: resolvedEvents.reduce((n, e) => n + e.track_a_happening.appears_in.length, 0),
    state_commits: resolvedEvents.reduce((n, e) => n + e.track_a_happening.state_commits.length, 0),
    pov_appearances: resolvedEvents.reduce((n, e) => n + e.track_a_happening.pov_appearances.length, 0),
  };
  const failureReasons = hard.map((x) => (x.event_id ? `[${x.event_id}] ${x.code}: ${x.detail}` : `[${chapter}] ${x.code}: ${x.detail}`));

  return {
    passed: hard.length === 0,
    hardErrors: hard,
    warnings,
    failureReasons,
    failingEvents,
    resolvedEvents,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Orchestration: validate + write verdict artifacts + advance queue
// ---------------------------------------------------------------------------

export async function runMergeValidate({ outDir, chapter, entitiesPath, continuityPath }) {
  return withQueueLock(outDir, async (lock) => {
  const queue = await loadQueue(outDir);
  const st = queue.chapters?.[chapter];
  if (!st) {
    throw new MergeError(`chapter "${chapter}" is not in the queue at ${outDir}`);
  }
  if (LOCKED_STATES.has(st.state)) {
    throw new MergeError(`chapter ${chapter} is already ${st.state}; a locked chapter is immutable — re-validation is refused`);
  }
  // Fail fast BEFORE any artifact is written: both verdict targets must be legal moves
  // from the current state (guards against state-machine drift sneaking artifacts in).
  assertTransition(st.state, S.VERIFIED_LOCKED);
  assertTransition(st.state, S.VALIDATION_FAILED);

  const entities = await loadEntities(entitiesPath);
  const input = await buildValidationInput({ outDir, chapter });
  const continuity = continuityPath ? readJsonStrict(continuityPath) : null;
  const report = validateChapterInput({ chapter, ...input, entities, continuity });

  const chDir = path.join(outDir, 'chapters', chapter);
  const ledgerPath = path.join(chDir, 'chapter_verified_ledger.json');
  const reportPath = path.join(chDir, 'validation_report.json');

  if (report.passed) {
    const ledger = {
      schema: 'chapter-ledger-verified/1',
      chapter,
      state: 'VERIFIED_LOCKED',
      hard_errors: 0,
      warnings: report.warnings,
      stats: report.stats,
      gated_manifest_sha256: input.manifestSha,
      continuity_rules: continuity
        ? { file: toPosix(String(continuityPath)), rule_count: (continuity.rules ?? []).length }
        : null,
      events: report.resolvedEvents,
    };
    await writeJsonAtomic(ledgerPath, ledger);
    await fsp.rm(reportPath, { force: true }); // a pass must never leave a stale fail report behind
    await setChapterState(outDir, chapter, S.VERIFIED_LOCKED, {
      reason: `merge-validate PASS: ${report.stats.events} events, ${report.stats.utterances} utterances, 0 hard errors`,
      proof: {
        ledger_path: toPosix(path.relative(outDir, ledgerPath)),
        hard_errors: 0,
        validated_at: new Date().toISOString(),
      },
      lock,
    });
    return { passed: true, report, ledgerPath };
  }

  await writeJsonAtomic(reportPath, {
    schema: 'validation-report/1',
    chapter,
    passed: false,
    hard_error_count: report.hardErrors.length,
    failure_reasons: report.failureReasons,
    failing_events: report.failingEvents,
    warnings: report.warnings,
    stats: report.stats,
  });
  await fsp.rm(ledgerPath, { force: true }); // never keep a stale pass artifact next to a fail verdict
  await setChapterState(outDir, chapter, S.VALIDATION_FAILED, {
    reason: `merge-validate FAIL: ${report.hardErrors.length} hard error(s)`,
    failureReasons: report.failureReasons,
    failingEvents: report.failingEvents,
    lock,
  });
  return { passed: false, report, reportPath };
  });
}
