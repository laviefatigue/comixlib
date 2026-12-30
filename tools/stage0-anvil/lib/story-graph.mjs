/**
 * story-graph.mjs
 *
 * Subsystem 2: SQLite-backed Lensed Story Knowledge Graph.
 *
 * Implements Tolkien-style world-building taxonomy with permanent numeric IDs:
 *   - People  (P0001, P0002, ...)
 *   - World   (W0001, W0002, ...)
 *   - Objects (O0001, O0002, ...)
 *
 * Plus:
 *   - Local reference image folders: <seriesDir>/graph_wiki/refs/<ENTITY_ID>/
 *   - Separate Lines (script) table with automatic scanlation/promo noise quarantine
 *   - Out-of-order chapter scanning & zero-token retroactive resolve + entity merge
 *   - Deterministic co-appearance & mention graph edges
 *
 * Uses shared WAL SQLite DB (<seriesDir>/comix_events.db) via openSeriesDb().
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { appendEvent, getAllItemStates } from './series-db.mjs';

export const VALID_BUCKETS = Object.freeze(['people', 'world', 'objects']);

const BUCKET_PREFIX = {
  people: 'P',
  world: 'W',
  objects: 'O',
};

const NON_ENTITY_NAMES = new Set([
  'narrator',
  'offscreen',
  'offscreen_voice',
  'offscreen voice',
  'unknown',
  'sfx',
  'system',
  'caption',
  'crowd',
  'asurascans',
  'asuqascans',
]);

function isNonEntitySlug(raw) {
  const norm = normalizeAlias(raw);
  if (!norm || NON_ENTITY_NAMES.has(norm)) return true;
  if (/^fx[\s_-]/i.test(String(raw || '').trim())) return true;
  return false;
}

function isUnidentifiedHandle(raw) {
  const s = String(raw || '').trim();
  if (/^unidentified[\s_-]/i.test(s)) return true;
  // Descriptive multi-word visual handles (e.g. "Gray-Haired Wolf Banner Lord", "Kettle-Helm Spearmen")
  if (/\b(unidentified|obscured|foreground|background|kettle[\s-]helm|armored[\s-]skeleton|fur[\s-]mantle|blue[\s-]plate|red[\s-]hooded|red[\s-]scarf|white[\s-]armored|steel[\s-]gauntlet|skull[\s-]faced|horned[\s-]helm|dark[\s-]armored|cloaked[\s-]figure|rampart[\s-]officer|rampart[\s-]soldiers|rampart[\s-]defenders|lance[\s-]knights|artillery[\s-]crew|banner[\s-]bearer|greatsword[\s-]warrior|mustached|mustachioed|barechested|ponytail|sweating|wide[\s-]eyed)\b/i.test(s)) {
    return true;
  }
  return false;
}

function inferBucketFromName(raw, fallbackKind = 'people') {
  const s = String(raw || '').trim();
  if (/^(weap|prop|obj|item|artifact)[\s_-]/i.test(s)) return 'objects';
  if (/\b(dagger|sword|greatsword|blade|halberd|spear|lance|cannon|bow|shield|relic|ring|amulet|technique|aura|swordsmanship)\b/i.test(s) &&
      !/\b(warrior|knight|soldier|guard|swordsman|spearmen|officer|commander|lord|count|baron|duke|king)\b/i.test(s)) {
    return 'objects';
  }
  if (/^(loc|world|faction)[\s_-]/i.test(s)) return 'world';
  if (/\b(fortress|barony|earldom|kingdom|faction|court|house|castle|city|empire|border|rampart)\b/i.test(s) &&
      !/\b(officer|soldier|soldiers|defender|defenders|guard|guards|troops|knight|knights|lord|count|baron)\b/i.test(s)) {
    return 'world';
  }
  return mapLegacyKindToBucket(fallbackKind);
}

// Patterns identifying scan-site banners, URLs, Discord promos, and credit watermarks
// that must NEVER pollute the story wiki or spoken lines wiki.
const SCANLATION_NOISE_PATTERNS = [
  /[@a4]su[rq0o1i]a?\s*scans?/i,
  /s[uv]r[a4]\s*sc[a4][mn]s?/i,
  /for\s+the\s+fastest\s+releases?/i,
  /asur[aq0o]?\s*scans?/i,
  /scans?\s*\.?\s*(?:com|gg|net|org|li)\b/i,
  /asura\s*\.?\s*(?:gg|com|net|org|comic)/i,
  /asuracomic/i,
  /join\s+our\s+discord/i,
  /discord\.gg\//i,
  /reaper\s*scans?/i,
  /flame\s*scans?/i,
  /luminous\s*scans?/i,
  /comix\.li/i,
  /read\s+(?:at|on|only\s+at)\s+\S+\.(?:com|net|org|gg|li)/i,
  /^\s*(?:rd\s*i\s*m7med|m7med|dts|tl|pr|ts|cl|rd)\s*$/i,
  /^\s*(?:pr|ts|tl|cl|rd|qc|ed)\s+[a-z0-9_]{2,}\s*$/i,
  /(?:translated|typeset|proofread|redrawn|cleaned)\s+by\b/i,
  /continue\s+reading\s+(?:the\s+novel|more\s+chapters?)\s+at\b/i,
  /the\s+next\s+chapter,?\s+chapter\s+\d+.*will\s+be\s+released/i,
  /support\s+us\s+on\s+(?:patreon|ko-fi)/i,
  /^[\\/|.,;:'"`~^_\-=+*\s0-9]+$/,
];

function safeJsonParse(str, fallback) {
  try { return JSON.parse(str); } catch { return fallback; }
}

export function parseChapterNum(ch) {
  const m = String(ch || '').match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

export function normalizeAlias(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[_\-]+/g, ' ')
    .replace(/[^a-z0-9\s']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugifyName(str) {
  const clean = String(str || '')
    .trim()
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || 'Entity';
}

export function mapLegacyKindToBucket(kind) {
  const k = String(kind || '').trim().toLowerCase();
  if (['people', 'person', 'character', 'npc', 'hero', 'villain', 'protagonist', 'antagonist'].includes(k)) {
    return 'people';
  }
  if (['world', 'location', 'place', 'faction', 'house', 'kingdom', 'barony', 'earldom', 'region', 'organization', 'city', 'fortress'].includes(k)) {
    return 'world';
  }
  if (['objects', 'object', 'weapon', 'armor', 'item', 'artifact', 'relic', 'ability', 'technique', 'skill', 'magic', 'gear'].includes(k)) {
    return 'objects';
  }
  return 'people';
}

export function detectScanlationNoise(text) {
  const clean = String(text || '').trim();
  if (!clean) return 'empty_text';
  for (const re of SCANLATION_NOISE_PATTERNS) {
    if (re.test(clean)) return `scanlation_noise:${re.source.slice(0, 32)}`;
  }
  // Tiny 1-2 char OCR garbage fragments (e.g. "us", "a", "I" only when isolated? Keep "No", "Oh", "Go", "Me"!)
  if (clean.length <= 2 && !/^(no|oh|go|hi|ok|me|he|ah|eh|ha|hm|!|\?)$/i.test(clean)) {
    return 'ocr_micro_fragment';
  }
  return null;
}

const VALID_SHORT_EXCLAMATIONS = new Set([
  'no', 'yes', 'huh', 'hey', 'aha', 'ugh', 'oh', 'ah', 'hm', 'hmm', 'eh', 'ha', 'hah',
  'who', 'why', 'how', 'now', 'run', 'die', 'go', 'ok', 'sir', 'me', 'you', 'him', 'her',
  'hey', 'wow', 'tsk', 'guh', 'gah', 'ack', 'urk', 'hah', 'heh', 'yes', 'nah', 'yep', 'all', 'one', 'two',
]);

/**
 * Deterministic mechanical OCR quality classifier.
 * Never claims perfection — flags probable OCR garbles so cheap Vision-Flash or human
 * librarians review them instead of letting corrupt text silently enter canon wiki.
 */
const GLUED_SAFE_LONG_WORDS = new Set([
  'THEREFORE', 'THEMSELVES', 'THROUGHOUT', 'THROUGH', 'THOUGHTS', 'THOUSANDS', 'THREATENED',
  'WHATEVER', 'WHICHEVER', 'WHEREVER', 'WHENEVER', 'YOURSELF', 'YOURSELVES', 'WITHSTAND',
  'WITHDRAW', 'WITHOUT', 'EVERYTHING', 'EVERYWHERE', 'UNDERSTAND', 'UNDERSTANDING', 'SWORDSMANSHIP',
  'CIRCUMSTANCES', 'INSIGNIFICANT', 'UNBELIEVABLE', 'EXTRAORDINARY', 'REINFORCEMENTS', 'CONGRATULATIONS',
  'RESPONSIBILITY', 'DISAPPOINTING', 'IMMEDIATELY', 'UNFORTUNATELY', 'APPRECIATE', 'BENEFACTOR',
]);

// High-precision comic-font OCR misreads (D->P, G->C, I->J, L->I, etc.) from empirical confusion diffs
const COMIC_OCR_CONFUSION_RE =
  /\b(?:PO|POING|PIP|DIP|NEEP|ANP|PIVIPE|PUTY|TRAPE|PERPIUM|PEFEATEP|COINC|BRINC|KINC|CHISLAIN|PUEL|PUCE|ONW|COUV|JS|JCL|YOV|BURNAU|DECEMBERI|ZWALDTER|SAINTES|LEAPER|PIEASE)\b/;

export function classifyOcrLineQuality(text) {
  const clean = String(text || '').trim();
  const noiseReason = detectScanlationNoise(clean);
  if (noiseReason) {
    return { noise_reason: noiseReason, flags: ['scanlation_noise'] };
  }
  const flags = [];
  const capsWords = clean.match(/\b[A-Z]{2,}\b/g) || [];
  const hasCapsSpeech = capsWords.length >= 2 || /[A-Z]{4,}/.test(clean);

  // 1. Mixed-case inside a word (BecoME, YOu, RELEAse, vvgræcovZR, B,4Ck)
  if (
    /\b[A-Z]+[a-z]+[A-Z]\w*\b/.test(clean) ||
    /\b[A-Z]{2,}[a-z]+\w*\b/.test(clean) ||
    /\b[a-z]+[A-Z]+\w*\b/.test(clean)
  ) {
    flags.push('mixed_case_garble');
  }

  // 2. Title-case or all-lowercase word embedded inside ALL-CAPS comic speech (e.g. "Moge", "we", "swoge")
  if (hasCapsSpeech) {
    const lowers = clean.match(/\b[a-z]{2,}\b/g) || [];
    const realLowerAnom = lowers.filter((w) => !['st', 'nd', 'rd', 'th'].includes(w));
    if (realLowerAnom.length > 0) flags.push('lowercase_in_caps');
    if (capsWords.length >= 2 && /\b[A-Z][a-z]{2,}\b/.test(clean)) {
      flags.push('mixed_case_garble');
    }
  } else if (/\b[A-Z][a-z]+\b/.test(clean) && /\b[a-z]{2,}\b/.test(clean) && clean.split(/\s+/).length <= 3 && !/\b(the|and|you|that|this|with|have|from|what|your|will|not|are|for|boss|lord|sir)\b/i.test(clean)) {
    flags.push('garble_token');
  }

  // 3. Any digit glued to letters (ch01ce, 90UNP, 9Tove, US00N5EE, 4Ck, 5TRON6ER, TAKE5) or lone "1" for "I"
  const digitWordMatches = clean.match(/\b[A-Za-z]*[0-9]+[A-Za-z][A-Za-z0-9]*\b|\b[A-Za-z][A-Za-z0-9]*[0-9]+[A-Za-z0-9]*\b/g) || [];
  const badDigitWords = digitWordMatches.filter((w) => !/^\d+(?:st|nd|rd|th|s|px|kg|km|m|cm|mm|hr|min)$/i.test(w));
  if (
    badDigitWords.length > 0 ||
    /\b1\s+[A-Z]{2,}\b/.test(clean)
  ) {
    flags.push('digit_for_letter');
  }

  // 4. Non-ASCII garble (æ, É, Ä, etc.) or OCR symbol/punctuation corruption (TALKIN&?, .,., .. !, SAINTES")
  if (/[^\x20-\x7E’‘“”—…–]/.test(clean)) {
    flags.push('non_ascii_garble');
  }
  if (
    /[|\\/_~`^€¥£§°„Åø;]{1}/.test(clean) ||
    /[A-Za-z]&|&[A-Za-z]/.test(clean) ||
    /\.,\.|\.\s+!|,[0-9][A-Za-z]|[A-Z]"[.,\s]|\/\/|^r\s+[A-Z]|^[a-z]\s+[A-Z]{3,}|[A-Za-z]\/[A-Za-z]/.test(clean)
  ) {
    flags.push('symbol_noise');
  }

  // 5. Glued ALL-CAPS tokens with missing spaces (THEKINGPOMREAUYIS, THEBLADE, WHATAREYOU, UKEYOUPIP)
  const longCaps = clean.match(/\b[A-Z']{8,}\b/g) || [];
  for (const w of longCaps) {
    const bare = w.replace(/'/g, '');
    if (GLUED_SAFE_LONG_WORDS.has(bare)) continue;
    if (
      bare.length >= 15 ||
      /^(?:THE|WHAT|YOU|THIS|THAT|FROM|WITH|YOUR|HAVE|WILL|JUST)[A-Z]{4,}$/.test(bare) && !/^(?:THEIR|THERE|THESE|THOSE|THINK|THING|THREE|THREW|THANK|THEFT|THEME|WHATS|YOUNG|YOUTH|YOURS|WILLS|FROM|WITH|JUST|HAVEN|HAVING|WILLING|THINKING|THINGS|THANKS|THOUSAND|THROAT|THRONE|THROWN|THROUGHOUT|THEREFORE|THOUGHT|THOUGHTS|THEMSELVES|WHATEVER|WHICHEVER|WHEREVER|WHENEVER|WITHDRAW|WITHSTAND|WITHOUT|JUSTICE|JUSTIFY|FROM)/.test(bare) ||
      /YOU[A-Z]{3,}|[A-Z]{3,}YOU/.test(bare) ||
      /^[A-Z]'[A-Z]{5,}$/.test(w)
    ) {
      flags.push('glued_words');
      break;
    }
  }

  // 6. Empirical comic-font confusion words (PO/DO, KINC/KING, PERPIUM/PERDIUM, J/I, duplicate words)
  if (
    COMIC_OCR_CONFUSION_RE.test(clean) ||
    /\bJ\s+[A-Z]{2,}\b/.test(clean) ||
    /\b([A-Z]{2,})\s+\1\b/.test(clean) ||
    /^[a-z]+'[a-z]{1,2}$/.test(clean)
  ) {
    flags.push('ocr_confusion_word');
  }

  // 7. Pure lowercase gibberish or odd consonant/triple-letter tokens
  if (/^[a-z0-9\s.,;:'"-]+$/.test(clean) && !/\b(the|and|you|that|this|with|have|from|what|your|will|not|are|for)\b/.test(clean)) {
    flags.push('garble_token');
  }
  if (/([A-Za-z])\1\1/.test(clean) && !/\b(?:A{3,}|H{3,}|O{3,}|M{3,}|Z{3,}|E{3,}|G+R{3,}|S+H{3,}|T+S{3,}|U+G+H+|N+O{3,}|W+H+A+T+)\b/i.test(clean)) {
    flags.push('repeated_char_garble');
  }

  // 8. Truncated dangling sentence (no terminal punctuation and ends on dangling function/clipped word)
  if (
    !/[.?!…—-]$/.test(clean) &&
    clean.split(/\s+/).length >= 2 &&
    /\b(?:THE|A|AN|TO|OF|IN|ON|FOR|FROM|WITH|INTO|ONTO|WILL|WOULD|SHOULD|COULD|CAN|HAS|HAVE|HAD|ARE|WERE|WAS|IS|AND|OR|BUT|YOU|YOUR|MY|HIS|HER|THEIR|OUR|THIS|THAT|THOSE|THESE|NORTHERN|ROYAL|OVERTHROW|CROSS|MESHES)$/.test(clean)
  ) {
    flags.push('clipped_line');
  }

  // 9. Tiny fragment <= 4 chars not in valid exclamation whitelist
  const alphaOnly = clean.replace(/[^A-Za-z]/g, '').toLowerCase();
  if (clean.length <= 4 && alphaOnly.length <= 3 && !VALID_SHORT_EXCLAMATIONS.has(alphaOnly)) {
    flags.push('tiny_fragment');
  }
  return { noise_reason: null, flags: [...new Set(flags)] };
}

export function ensureGraphSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS graph_counters (
      bucket  TEXT PRIMARY KEY,
      next_id INTEGER NOT NULL DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS entities (
      entity_id              TEXT PRIMARY KEY,
      bucket                 TEXT NOT NULL,
      status                 TEXT NOT NULL DEFAULT 'unresolved',
      canonical_name         TEXT,
      canonical_slug         TEXT,
      handle                 TEXT NOT NULL DEFAULT '',
      merged_into_id         TEXT,
      titles_json            TEXT NOT NULL DEFAULT '[]',
      visual_notes           TEXT NOT NULL DEFAULT '',
      first_seen_chapter     TEXT,
      first_seen_chapter_num INTEGER,
      last_seen_chapter      TEXT,
      last_seen_chapter_num  INTEGER,
      discovered_in_chapter  TEXT,
      discovery_evidence     TEXT NOT NULL DEFAULT '',
      refs_dir               TEXT NOT NULL DEFAULT '',
      created_at             TEXT NOT NULL,
      updated_at             TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entity_aliases (
      alias_norm  TEXT NOT NULL,
      alias_raw   TEXT NOT NULL,
      entity_id   TEXT NOT NULL,
      source      TEXT NOT NULL DEFAULT 'ingest',
      created_at  TEXT NOT NULL,
      PRIMARY KEY (alias_norm, entity_id)
    );

    CREATE TABLE IF NOT EXISTS panel_sightings (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter         TEXT NOT NULL,
      chapter_num     INTEGER NOT NULL,
      panel_key       TEXT NOT NULL,
      entity_id       TEXT NOT NULL,
      role            TEXT NOT NULL DEFAULT 'appears',
      state_label     TEXT NOT NULL DEFAULT '',
      action_note     TEXT NOT NULL DEFAULT '',
      ref_image_rel   TEXT,
      confidence      REAL NOT NULL DEFAULT 1.0,
      source          TEXT NOT NULL DEFAULT 'ingest',
      created_at      TEXT NOT NULL,
      UNIQUE(panel_key, entity_id, role)
    );

    CREATE TABLE IF NOT EXISTS spoken_lines (
      line_id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      chapter                    TEXT NOT NULL,
      chapter_num                INTEGER NOT NULL,
      panel_key                  TEXT NOT NULL,
      seq_in_panel               INTEGER NOT NULL DEFAULT 1,
      speaker_entity_id          TEXT,
      speaker_raw                TEXT,
      delivery                   TEXT NOT NULL DEFAULT 'speech_bubble',
      verbatim_text              TEXT NOT NULL,
      mentioned_entity_ids_json  TEXT NOT NULL DEFAULT '[]',
      is_non_story               INTEGER NOT NULL DEFAULT 0,
      noise_reason               TEXT NOT NULL DEFAULT '',
      source                     TEXT NOT NULL DEFAULT 'ingest',
      created_at                 TEXT NOT NULL,
      UNIQUE(panel_key, seq_in_panel, verbatim_text)
    );

    CREATE TABLE IF NOT EXISTS entity_refs (
      id             INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_id      TEXT NOT NULL,
      chapter        TEXT NOT NULL,
      chapter_num    INTEGER NOT NULL,
      panel_key      TEXT NOT NULL,
      ref_file_rel   TEXT NOT NULL,
      source_rel     TEXT NOT NULL,
      sha256         TEXT NOT NULL,
      state_label    TEXT NOT NULL DEFAULT '',
      caption        TEXT NOT NULL DEFAULT '',
      created_at     TEXT NOT NULL,
      UNIQUE(entity_id, panel_key)
    );

    CREATE TABLE IF NOT EXISTS graph_edges (
      src_entity_id       TEXT NOT NULL,
      dst_entity_id       TEXT NOT NULL,
      relation            TEXT NOT NULL,
      weight              INTEGER NOT NULL DEFAULT 1,
      chapters_json       TEXT NOT NULL DEFAULT '[]',
      sample_panels_json  TEXT NOT NULL DEFAULT '[]',
      updated_at          TEXT NOT NULL,
      PRIMARY KEY (src_entity_id, dst_entity_id, relation)
    );

    CREATE TABLE IF NOT EXISTS chapter_scan_index (
      chapter                  TEXT PRIMARY KEY,
      chapter_num              INTEGER NOT NULL,
      scan_order               INTEGER NOT NULL,
      panel_source             TEXT NOT NULL,
      total_panels             INTEGER NOT NULL DEFAULT 0,
      story_lines              INTEGER NOT NULL DEFAULT 0,
      quarantined_noise_lines  INTEGER NOT NULL DEFAULT 0,
      sightings_count          INTEGER NOT NULL DEFAULT 0,
      scanned_at               TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_entities_bucket_status ON entities(bucket, status);
    CREATE INDEX IF NOT EXISTS idx_aliases_norm ON entity_aliases(alias_norm);
    CREATE INDEX IF NOT EXISTS idx_sightings_entity ON panel_sightings(entity_id, chapter_num);
    CREATE INDEX IF NOT EXISTS idx_sightings_panel ON panel_sightings(panel_key);
    CREATE INDEX IF NOT EXISTS idx_lines_ch ON spoken_lines(chapter_num, panel_key, seq_in_panel);
    CREATE INDEX IF NOT EXISTS idx_lines_speaker ON spoken_lines(speaker_entity_id, chapter_num);
    CREATE INDEX IF NOT EXISTS idx_refs_entity ON entity_refs(entity_id, chapter_num);

    CREATE TABLE IF NOT EXISTS ocr_review_diffs (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      line_id         INTEGER NOT NULL,
      chapter         TEXT NOT NULL,
      panel_key       TEXT NOT NULL,
      raw_ocr_text    TEXT NOT NULL,
      verified_text   TEXT NOT NULL,
      action          TEXT NOT NULL DEFAULT 'corrected',
      error_tags_json TEXT NOT NULL DEFAULT '[]',
      reviewer        TEXT NOT NULL DEFAULT 'flash_librarian',
      note            TEXT NOT NULL DEFAULT '',
      created_at      TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_ocr_diffs_ch ON ocr_review_diffs(chapter, line_id);

    CREATE TABLE IF NOT EXISTS panel_bubble_qa (
      panel_key   TEXT PRIMARY KEY,
      chapter     TEXT NOT NULL,
      panel_role  TEXT NOT NULL DEFAULT 'art',
      qa_status   TEXT NOT NULL DEFAULT 'verified_empty',
      note        TEXT NOT NULL DEFAULT '',
      reviewer    TEXT NOT NULL DEFAULT 'ui',
      reviewed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_bubble_qa_ch ON panel_bubble_qa(chapter);

    CREATE TABLE IF NOT EXISTS panel_scenes (
      panel_key          TEXT PRIMARY KEY,
      chapter            TEXT NOT NULL,
      chapter_num        INTEGER NOT NULL,
      panel_seq          INTEGER NOT NULL DEFAULT 0,
      panel_role         TEXT NOT NULL DEFAULT 'art',
      shot_type          TEXT NOT NULL DEFAULT 'medium',
      subpanel_count     INTEGER NOT NULL DEFAULT 1,
      setting_entity_id  TEXT,
      setting_cue        TEXT NOT NULL DEFAULT '',
      people_json        TEXT NOT NULL DEFAULT '[]',
      objects_json       TEXT NOT NULL DEFAULT '[]',
      fx_sfx_json        TEXT NOT NULL DEFAULT '[]',
      objective_action   TEXT NOT NULL DEFAULT '',
      scene_break        INTEGER NOT NULL DEFAULT 0,
      scene_title        TEXT NOT NULL DEFAULT '',
      image_sha256       TEXT NOT NULL DEFAULT '',
      qa_status          TEXT NOT NULL DEFAULT 'vision_extracted',
      updated_at         TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_panel_scenes_ch ON panel_scenes(chapter_num, panel_seq);
  `);

  // Idempotent migration for rich uniform objective scene columns
  const sceneCols = new Set(db.prepare('PRAGMA table_info(panel_scenes)').all().map((c) => c.name));
  if (!sceneCols.has('camera_angle')) db.exec("ALTER TABLE panel_scenes ADD COLUMN camera_angle TEXT NOT NULL DEFAULT 'eye_level'");
  if (!sceneCols.has('setting_name')) db.exec("ALTER TABLE panel_scenes ADD COLUMN setting_name TEXT NOT NULL DEFAULT ''");
  if (!sceneCols.has('setting_visual')) db.exec("ALTER TABLE panel_scenes ADD COLUMN setting_visual TEXT NOT NULL DEFAULT ''");
  if (!sceneCols.has('lighting_mood')) db.exec("ALTER TABLE panel_scenes ADD COLUMN lighting_mood TEXT NOT NULL DEFAULT ''");
  if (!sceneCols.has('continuity_note')) db.exec("ALTER TABLE panel_scenes ADD COLUMN continuity_note TEXT NOT NULL DEFAULT ''");

  // Idempotent migration for spoken_lines QA & speaker confidence columns
  const lineCols = new Set(db.prepare('PRAGMA table_info(spoken_lines)').all().map((c) => c.name));
  if (!lineCols.has('raw_ocr_text')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN raw_ocr_text TEXT NOT NULL DEFAULT ''");
    db.exec("UPDATE spoken_lines SET raw_ocr_text = verbatim_text WHERE raw_ocr_text = ''");
  }
  if (!lineCols.has('qa_status')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN qa_status TEXT NOT NULL DEFAULT 'raw_ocr'");
  }
  if (!lineCols.has('qa_flags_json')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN qa_flags_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!lineCols.has('reviewed_by')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN reviewed_by TEXT NOT NULL DEFAULT ''");
  }
  if (!lineCols.has('reviewed_at')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN reviewed_at TEXT");
  }
  if (!lineCols.has('speaker_confidence')) {
    db.exec("ALTER TABLE spoken_lines ADD COLUMN speaker_confidence TEXT NOT NULL DEFAULT 'unknown'");
    db.exec("UPDATE spoken_lines SET speaker_confidence = 'confirmed' WHERE speaker_entity_id IS NOT NULL AND speaker_entity_id != '' AND speaker_confidence = 'unknown'");
  }

  for (const b of VALID_BUCKETS) {
    db.prepare('INSERT OR IGNORE INTO graph_counters (bucket, next_id) VALUES (?, 1)').run(b);
  }
}

function allocateEntityId(db, bucket) {
  if (!VALID_BUCKETS.includes(bucket)) {
    throw new Error(`Invalid bucket: ${bucket}. Expected one of ${VALID_BUCKETS.join(', ')}`);
  }
  const row = db.prepare('SELECT next_id FROM graph_counters WHERE bucket = ?').get(bucket);
  const n = row ? Number(row.next_id) : 1;
  db.prepare('UPDATE graph_counters SET next_id = ? WHERE bucket = ?').run(n + 1, bucket);
  return `${BUCKET_PREFIX[bucket]}${String(n).padStart(4, '0')}`;
}

export function followMergeChain(db, entityId) {
  if (!entityId) return null;
  let cur = String(entityId);
  const seen = new Set();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const row = db.prepare('SELECT entity_id, merged_into_id FROM entities WHERE entity_id = ?').get(cur);
    if (!row) return null;
    if (!row.merged_into_id) return row.entity_id;
    cur = row.merged_into_id;
  }
  return cur;
}

export function findEntityByAliasOrId(db, query) {
  if (!query) return null;
  const raw = String(query).trim();
  // Direct ID match (e.g. P0001, W0003, O0002)
  if (/^[PWO]\d{4,}$/i.test(raw)) {
    const rootId = followMergeChain(db, raw.toUpperCase());
    if (rootId) return getEntity(db, rootId);
  }
  const norm = normalizeAlias(raw);
  if (!norm) return null;
  const aliasRow = db.prepare('SELECT entity_id FROM entity_aliases WHERE alias_norm = ? LIMIT 1').get(norm);
  if (aliasRow) {
    const rootId = followMergeChain(db, aliasRow.entity_id);
    if (rootId) return getEntity(db, rootId);
  }
  const slugRow = db.prepare('SELECT entity_id FROM entities WHERE lower(canonical_slug) = ? OR lower(canonical_name) = ? LIMIT 1').get(
    raw.toLowerCase(),
    raw.toLowerCase()
  );
  if (slugRow) {
    const rootId = followMergeChain(db, slugRow.entity_id);
    if (rootId) return getEntity(db, rootId);
  }
  return null;
}

function hydrateEntity(row) {
  if (!row) return null;
  return {
    entity_id: row.entity_id,
    bucket: row.bucket,
    status: row.status,
    canonical_name: row.canonical_name || null,
    canonical_slug: row.canonical_slug || null,
    display_name: row.canonical_name || (row.handle ? `${row.handle} [${row.entity_id}]` : `Unidentified ${row.entity_id}`),
    handle: row.handle || '',
    merged_into_id: row.merged_into_id || null,
    titles: safeJsonParse(row.titles_json, []),
    visual_notes: row.visual_notes || '',
    first_seen_chapter: row.first_seen_chapter || null,
    first_seen_chapter_num: row.first_seen_chapter_num != null ? Number(row.first_seen_chapter_num) : null,
    last_seen_chapter: row.last_seen_chapter || null,
    last_seen_chapter_num: row.last_seen_chapter_num != null ? Number(row.last_seen_chapter_num) : null,
    discovered_in_chapter: row.discovered_in_chapter || null,
    discovery_evidence: row.discovery_evidence || '',
    refs_dir: row.refs_dir || '',
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function getEntity(db, entityId) {
  ensureGraphSchema(db);
  const row = db.prepare('SELECT * FROM entities WHERE entity_id = ?').get(entityId);
  return hydrateEntity(row);
}

export function listEntities(db, { bucket = null, status = null, includeMerged = false } = {}) {
  ensureGraphSchema(db);
  const clauses = [];
  const params = [];
  if (bucket) { clauses.push('bucket = ?'); params.push(bucket); }
  if (status) { clauses.push('status = ?'); params.push(status); }
  else if (!includeMerged) { clauses.push("status != 'merged'"); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db.prepare(`SELECT * FROM entities ${where} ORDER BY bucket ASC, entity_id ASC`).all(...params);
  return rows.map(hydrateEntity);
}

export function addAlias(db, entityId, aliasRaw, source = 'manual') {
  const clean = String(aliasRaw || '').trim();
  const norm = normalizeAlias(clean);
  if (!norm || NON_ENTITY_NAMES.has(norm)) return false;
  const rootId = followMergeChain(db, entityId);
  if (!rootId) throw new Error(`Entity not found: ${entityId}`);
  const now = new Date().toISOString();
  db.prepare(
    'INSERT OR IGNORE INTO entity_aliases (alias_norm, alias_raw, entity_id, source, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run(norm, clean, rootId, source, now);
  return true;
}

export function updateEntityChapterSpan(db, entityId, chapter) {
  const chNum = parseChapterNum(chapter);
  if (!chNum) return;
  const row = db.prepare('SELECT first_seen_chapter_num, last_seen_chapter_num FROM entities WHERE entity_id = ?').get(entityId);
  if (!row) return;
  const now = new Date().toISOString();
  const curFirst = row.first_seen_chapter_num;
  const curLast = row.last_seen_chapter_num;
  if (curFirst == null || chNum < curFirst) {
    db.prepare('UPDATE entities SET first_seen_chapter = ?, first_seen_chapter_num = ?, updated_at = ? WHERE entity_id = ?')
      .run(chapter, chNum, now, entityId);
  }
  if (curLast == null || chNum > curLast) {
    db.prepare('UPDATE entities SET last_seen_chapter = ?, last_seen_chapter_num = ?, updated_at = ? WHERE entity_id = ?')
      .run(chapter, chNum, now, entityId);
  }
}

export function recalculateEntitySpan(db, entityId) {
  const sRow = db.prepare(`
    SELECT MIN(chapter_num) AS lo, MAX(chapter_num) AS hi FROM (
      SELECT chapter_num FROM panel_sightings WHERE entity_id = ?
      UNION ALL
      SELECT chapter_num FROM spoken_lines WHERE speaker_entity_id = ? AND is_non_story = 0
      UNION ALL
      SELECT chapter_num FROM entity_refs WHERE entity_id = ?
    )
  `).get(entityId, entityId, entityId);
  if (!sRow || sRow.lo == null) return;
  const now = new Date().toISOString();
  db.prepare(`
    UPDATE entities
    SET first_seen_chapter = ?, first_seen_chapter_num = ?,
        last_seen_chapter = ?, last_seen_chapter_num = ?, updated_at = ?
    WHERE entity_id = ?
  `).run(`ch${sRow.lo}`, sRow.lo, `ch${sRow.hi}`, sRow.hi, now, entityId);
}

/**
 * Mint a new entity with a permanent numeric ID (P0001 / W0001 / O0001).
 * Works both for unnamed entities discovered in a chapter (status='unresolved')
 * and for already-named canonical entities (status='resolved').
 */
export async function mintEntity(
  db,
  absSeries,
  {
    bucket = 'people',
    canonicalName = null,
    handle = '',
    chapter = null,
    titles = [],
    aliases = [],
    visualNotes = '',
    evidence = '',
    actor = 'cli',
  } = {}
) {
  ensureGraphSchema(db);
  const normBucket = mapLegacyKindToBucket(bucket);

  // Deduplicate if canonicalName or alias already exists in graph
  if (canonicalName) {
    const existing = findEntityByAliasOrId(db, canonicalName);
    if (existing) {
      if (chapter) updateEntityChapterSpan(db, existing.entity_id, chapter);
      for (const t of titles || []) addAlias(db, existing.entity_id, t, actor);
      for (const a of aliases || []) addAlias(db, existing.entity_id, a, actor);
      return { created: false, entity: getEntity(db, existing.entity_id) };
    }
  }

  const entityId = allocateEntityId(db, normBucket);
  const now = new Date().toISOString();
  const isNamed = Boolean(canonicalName && String(canonicalName).trim());
  const cleanName = isNamed ? String(canonicalName).trim() : null;
  const slug = isNamed ? slugifyName(cleanName) : entityId;
  const refsRel = `graph_wiki/refs/${entityId}`;
  await fs.mkdir(path.join(absSeries, refsRel), { recursive: true });

  const chNum = chapter ? parseChapterNum(chapter) : null;
  db.prepare(`
    INSERT INTO entities (
      entity_id, bucket, status, canonical_name, canonical_slug, handle,
      merged_into_id, titles_json, visual_notes,
      first_seen_chapter, first_seen_chapter_num,
      last_seen_chapter, last_seen_chapter_num,
      discovered_in_chapter, discovery_evidence, refs_dir, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    entityId,
    normBucket,
    isNamed ? 'resolved' : 'unresolved',
    cleanName,
    slug,
    String(handle || '').trim(),
    JSON.stringify([...new Set((titles || []).map((t) => String(t).trim()).filter(Boolean))]),
    String(visualNotes || '').trim(),
    chapter || null,
    chNum,
    chapter || null,
    chNum,
    isNamed ? (chapter || null) : null,
    String(evidence || '').trim(),
    refsRel,
    now,
    now
  );

  if (cleanName) addAlias(db, entityId, cleanName, actor);
  if (handle) addAlias(db, entityId, handle, actor);
  for (const t of titles || []) addAlias(db, entityId, t, actor);
  for (const a of aliases || []) addAlias(db, entityId, a, actor);

  const ev = appendEvent(db, {
    chapter: chapter || null,
    itemKey: entityId,
    eventType: 'graph.entity_minted',
    actor,
    payload: { entity_id: entityId, bucket: normBucket, status: isNamed ? 'resolved' : 'unresolved', canonical_name: cleanName, handle },
  });

  return { created: true, entity: getEntity(db, entityId), event: ev };
}

/**
 * Copy a sighting image into graph_wiki/refs/<ENTITY_ID>/ cleanly (immutable source).
 */
export async function addEntityReferenceImage(
  db,
  absSeries,
  { entityId, chapter, panelKey, sourceRel, stateLabel = '', caption = '', actor = 'cli' }
) {
  ensureGraphSchema(db);
  const rootId = followMergeChain(db, entityId);
  if (!rootId) throw new Error(`Entity not found: ${entityId}`);

  const srcAbs = path.join(absSeries, sourceRel);
  const buf = await fs.readFile(srcAbs);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const ext = path.extname(sourceRel) || '.png';
  const safePanel = String(panelKey).replace(/[^A-Za-z0-9._-]+/g, '_');
  const refsRelDir = `graph_wiki/refs/${rootId}`;
  const refFileRel = `${refsRelDir}/${safePanel}${ext}`;
  const refAbs = path.join(absSeries, refFileRel);

  await fs.mkdir(path.dirname(refAbs), { recursive: true });
  const tmpAbs = `${refAbs}.tmp`;
  await fs.writeFile(tmpAbs, buf);
  await fs.rename(tmpAbs, refAbs);

  const now = new Date().toISOString();
  const chNum = parseChapterNum(chapter);
  db.prepare(`
    INSERT INTO entity_refs (entity_id, chapter, chapter_num, panel_key, ref_file_rel, source_rel, sha256, state_label, caption, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(entity_id, panel_key) DO UPDATE SET
      ref_file_rel=excluded.ref_file_rel,
      source_rel=excluded.source_rel,
      sha256=excluded.sha256,
      state_label=CASE WHEN excluded.state_label != '' THEN excluded.state_label ELSE entity_refs.state_label END,
      caption=CASE WHEN excluded.caption != '' THEN excluded.caption ELSE entity_refs.caption END
  `).run(rootId, chapter, chNum, panelKey, refFileRel, sourceRel, sha, stateLabel, caption, now);

  updateEntityChapterSpan(db, rootId, chapter);
  return { entity_id: rootId, ref_file_rel: refFileRel, sha256: sha };
}

/**
 * Record a visual sighting or mention of an entity on a panel.
 */
export function recordSighting(
  db,
  { chapter, panelKey, entityId, role = 'appears', stateLabel = '', actionNote = '', refImageRel = null, confidence = 1.0, source = 'cli' }
) {
  ensureGraphSchema(db);
  const rootId = followMergeChain(db, entityId);
  if (!rootId) throw new Error(`Entity not found: ${entityId}`);
  if (!['appears', 'mentioned'].includes(role)) {
    throw new Error(`role must be appears or mentioned (got ${role})`);
  }
  const now = new Date().toISOString();
  const chNum = parseChapterNum(chapter);
  db.prepare(`
    INSERT INTO panel_sightings (chapter, chapter_num, panel_key, entity_id, role, state_label, action_note, ref_image_rel, confidence, source, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key, entity_id, role) DO UPDATE SET
      state_label=CASE WHEN excluded.state_label != '' THEN excluded.state_label ELSE panel_sightings.state_label END,
      action_note=CASE WHEN excluded.action_note != '' THEN excluded.action_note ELSE panel_sightings.action_note END,
      ref_image_rel=COALESCE(excluded.ref_image_rel, panel_sightings.ref_image_rel),
      confidence=excluded.confidence
  `).run(chapter, chNum, panelKey, rootId, role, stateLabel, actionNote, refImageRel, confidence, source, now);

  updateEntityChapterSpan(db, rootId, chapter);
  return { ok: true, entity_id: rootId, panel_key: panelKey, role };
}

/**
 * Record a verbatim spoken line (Track B) with automatic scanlation noise quarantine.
 */
export function recordSpokenLine(
  db,
  { chapter, panelKey, seqInPanel = 1, speakerEntityId = null, speakerRaw = null, delivery = 'speech_bubble', verbatimText, mentionedEntityIds = [], forceNonStory = false, source = 'ingest' }
) {
  ensureGraphSchema(db);
  const text = String(verbatimText || '').trim();
  if (!text) return null;

  const qaCheck = forceNonStory
    ? { noise_reason: 'panel_quarantined_non_story', flags: ['panel_quarantined_non_story'] }
    : classifyOcrLineQuality(text);
  const noiseReason = qaCheck.noise_reason;
  const isNonStory = noiseReason ? 1 : 0;
  const qaStatus = isNonStory ? 'quarantined' : (qaCheck.flags.length ? 'suspect' : 'raw_ocr');
  const resolvedSpeaker = speakerEntityId ? followMergeChain(db, speakerEntityId) : null;
  const chNum = parseChapterNum(chapter);
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO spoken_lines (
      chapter, chapter_num, panel_key, seq_in_panel, speaker_entity_id, speaker_raw,
      delivery, verbatim_text, raw_ocr_text, qa_status, qa_flags_json,
      mentioned_entity_ids_json, is_non_story, noise_reason, source, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key, seq_in_panel, verbatim_text) DO UPDATE SET
      speaker_entity_id=COALESCE(excluded.speaker_entity_id, spoken_lines.speaker_entity_id),
      speaker_raw=COALESCE(excluded.speaker_raw, spoken_lines.speaker_raw),
      is_non_story=CASE WHEN spoken_lines.qa_status IN ('flash_reviewed','human_verified','verified') THEN spoken_lines.is_non_story ELSE MAX(spoken_lines.is_non_story, excluded.is_non_story) END,
      noise_reason=CASE WHEN spoken_lines.qa_status IN ('flash_reviewed','human_verified','verified') THEN spoken_lines.noise_reason WHEN excluded.noise_reason != '' THEN excluded.noise_reason ELSE spoken_lines.noise_reason END,
      qa_flags_json=CASE WHEN spoken_lines.qa_status IN ('flash_reviewed','human_verified','verified') THEN spoken_lines.qa_flags_json ELSE excluded.qa_flags_json END,
      qa_status=CASE WHEN spoken_lines.qa_status IN ('flash_reviewed','human_verified','verified') THEN spoken_lines.qa_status WHEN excluded.is_non_story = 1 THEN 'quarantined' ELSE excluded.qa_status END
  `).run(
    chapter,
    chNum,
    panelKey,
    Number(seqInPanel) || 1,
    resolvedSpeaker,
    speakerRaw || null,
    delivery,
    text,
    text,
    qaStatus,
    JSON.stringify(qaCheck.flags),
    JSON.stringify([...new Set(mentionedEntityIds)]),
    isNonStory,
    noiseReason || '',
    source,
    now
  );

  if (resolvedSpeaker && !isNonStory) {
    updateEntityChapterSpan(db, resolvedSpeaker, chapter);
  }
  const row = db.prepare('SELECT line_id, is_non_story, noise_reason FROM spoken_lines WHERE panel_key = ? AND seq_in_panel = ? AND verbatim_text = ?')
    .get(panelKey, Number(seqInPanel) || 1, text);
  return row;
}

/**
 * Attribute an existing spoken line to a permanent entity ID (named or unresolved!).
 */
export function attributeLineSpeaker(db, { lineId, speakerQuery, actor = 'cli' }) {
  ensureGraphSchema(db);
  const ent = findEntityByAliasOrId(db, speakerQuery);
  if (!ent) throw new Error(`Speaker entity not found: ${speakerQuery}`);
  const line = db.prepare('SELECT * FROM spoken_lines WHERE line_id = ?').get(Number(lineId));
  if (!line) throw new Error(`Line #${lineId} not found`);

  db.prepare('UPDATE spoken_lines SET speaker_entity_id = ? WHERE line_id = ?').run(ent.entity_id, Number(lineId));
  updateEntityChapterSpan(db, ent.entity_id, line.chapter);
  const ev = appendEvent(db, {
    chapter: line.chapter,
    itemKey: line.panel_key,
    eventType: 'graph.line_attributed',
    actor,
    payload: { line_id: Number(lineId), speaker_entity_id: ent.entity_id, speaker_name: ent.display_name },
  });
  return { ok: true, line_id: Number(lineId), speaker: ent, event: ev };
}

/**
 * Retroactively resolve a numbered entity (e.g. P0014 discovered in ch15 after scanning ch115).
 * Zero LLM tokens: updates SQLite, adds aliases, relinks spoken-line mentions across ALL chapters!
 */
export function resolveEntity(
  db,
  { entityId, canonicalName, chapter = null, evidence = '', titles = [], aliases = [], visualNotes = null, actor = 'cli' }
) {
  ensureGraphSchema(db);
  const rootId = followMergeChain(db, entityId);
  if (!rootId) throw new Error(`Entity not found: ${entityId}`);
  const cleanName = String(canonicalName || '').trim();
  if (!cleanName) throw new Error('canonicalName is required');

  const existing = getEntity(db, rootId);
  const slug = slugifyName(cleanName);
  const mergedTitles = [...new Set([...(existing.titles || []), ...(titles || []).map((t) => String(t).trim()).filter(Boolean)])];
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE entities
    SET status = 'resolved',
        canonical_name = ?,
        canonical_slug = ?,
        titles_json = ?,
        visual_notes = CASE WHEN ? IS NOT NULL THEN ? ELSE visual_notes END,
        discovered_in_chapter = COALESCE(?, discovered_in_chapter),
        discovery_evidence = CASE WHEN ? != '' THEN ? ELSE discovery_evidence END,
        updated_at = ?
    WHERE entity_id = ?
  `).run(
    cleanName,
    slug,
    JSON.stringify(mergedTitles),
    visualNotes,
    visualNotes,
    chapter || null,
    String(evidence || ''),
    String(evidence || ''),
    now,
    rootId
  );

  addAlias(db, rootId, cleanName, 'resolve');
  for (const t of mergedTitles) addAlias(db, rootId, t, 'resolve');
  for (const a of aliases || []) addAlias(db, rootId, a, 'resolve');
  if (chapter) updateEntityChapterSpan(db, rootId, chapter);

  const relinked = relinkLineMentions(db);
  rebuildGraphEdges(db);

  const ev = appendEvent(db, {
    chapter: chapter || existing.discovered_in_chapter || null,
    itemKey: rootId,
    eventType: 'graph.entity_resolved',
    actor,
    payload: {
      entity_id: rootId,
      previous_status: existing.status,
      previous_name: existing.canonical_name || existing.handle || null,
      canonical_name: cleanName,
      canonical_slug: slug,
      discovered_in_chapter: chapter,
      evidence,
      relinked_lines: relinked.updated_lines,
    },
  });

  return { ok: true, entity: getEntity(db, rootId), relinked_lines: relinked.updated_lines, event: ev };
}

/**
 * Retroactively merge entity fromId into intoId (e.g. P0014 from ch115 is discovered to be P0003 from ch15).
 * Rolls up ALL sightings, spoken lines, mentions, aliases, and reference images cleanly.
 */
export async function mergeEntities(
  db,
  absSeries,
  { fromId, intoId, chapter = null, evidence = '', actor = 'cli' }
) {
  ensureGraphSchema(db);
  const srcRoot = followMergeChain(db, fromId);
  const dstRoot = followMergeChain(db, intoId);
  if (!srcRoot || !dstRoot) throw new Error(`Cannot merge: missing entity (${fromId} -> ${intoId})`);
  if (srcRoot === dstRoot) return { ok: true, noop: true, entity: getEntity(db, dstRoot) };

  const srcEnt = getEntity(db, srcRoot);
  const dstEnt = getEntity(db, dstRoot);
  const now = new Date().toISOString();

  // 1. Mark source merged
  db.prepare("UPDATE entities SET status = 'merged', merged_into_id = ?, updated_at = ? WHERE entity_id = ?")
    .run(dstRoot, now, srcRoot);

  // Merge titles & visual notes onto destination
  const combinedTitles = [...new Set([...(dstEnt.titles || []), ...(srcEnt.titles || [])])];
  const combinedNotes = [dstEnt.visual_notes, srcEnt.visual_notes].filter(Boolean).join(' | ');
  db.prepare('UPDATE entities SET titles_json = ?, visual_notes = ?, updated_at = ? WHERE entity_id = ?')
    .run(JSON.stringify(combinedTitles), combinedNotes, now, dstRoot);

  // 2. Repoint aliases
  const srcAliases = db.prepare('SELECT alias_norm, alias_raw, source FROM entity_aliases WHERE entity_id = ?').all(srcRoot);
  for (const a of srcAliases) {
    db.prepare('INSERT OR IGNORE INTO entity_aliases (alias_norm, alias_raw, entity_id, source, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(a.alias_norm, a.alias_raw, dstRoot, a.source, now);
  }
  db.prepare('DELETE FROM entity_aliases WHERE entity_id = ?').run(srcRoot);

  // 3. Repoint sightings (dedupe on panel_key + role)
  const srcSightings = db.prepare('SELECT * FROM panel_sightings WHERE entity_id = ?').all(srcRoot);
  for (const s of srcSightings) {
    db.prepare(`
      INSERT OR IGNORE INTO panel_sightings (chapter, chapter_num, panel_key, entity_id, role, state_label, action_note, ref_image_rel, confidence, source, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(s.chapter, s.chapter_num, s.panel_key, dstRoot, s.role, s.state_label, s.action_note, s.ref_image_rel, s.confidence, s.source, s.created_at);
  }
  db.prepare('DELETE FROM panel_sightings WHERE entity_id = ?').run(srcRoot);

  // 4. Repoint spoken_lines speakers & mentioned arrays
  db.prepare('UPDATE spoken_lines SET speaker_entity_id = ? WHERE speaker_entity_id = ?').run(dstRoot, srcRoot);
  const allMentionLines = db.prepare("SELECT line_id, mentioned_entity_ids_json FROM spoken_lines WHERE mentioned_entity_ids_json LIKE ?").all(`%${srcRoot}%`);
  for (const ml of allMentionLines) {
    const arr = safeJsonParse(ml.mentioned_entity_ids_json, []).map((id) => (id === srcRoot ? dstRoot : id));
    db.prepare('UPDATE spoken_lines SET mentioned_entity_ids_json = ? WHERE line_id = ?')
      .run(JSON.stringify([...new Set(arr)]), ml.line_id);
  }

  // 5. Copy reference image files from refs/<srcRoot> into refs/<dstRoot>
  const srcRefs = db.prepare('SELECT * FROM entity_refs WHERE entity_id = ?').all(srcRoot);
  const dstRefDir = `graph_wiki/refs/${dstRoot}`;
  await fs.mkdir(path.join(absSeries, dstRefDir), { recursive: true });
  for (const rf of srcRefs) {
    const srcFileAbs = path.join(absSeries, rf.ref_file_rel);
    const dstRel = `${dstRefDir}/${path.basename(rf.ref_file_rel)}`;
    const dstAbs = path.join(absSeries, dstRel);
    try {
      await fs.copyFile(srcFileAbs, dstAbs);
    } catch {
      // Source ref file may not exist on disk in synthetic tests
    }
    db.prepare(`
      INSERT OR IGNORE INTO entity_refs (entity_id, chapter, chapter_num, panel_key, ref_file_rel, source_rel, sha256, state_label, caption, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(dstRoot, rf.chapter, rf.chapter_num, rf.panel_key, dstRel, rf.source_rel, rf.sha256, rf.state_label, rf.caption, rf.created_at);
  }
  db.prepare('DELETE FROM entity_refs WHERE entity_id = ?').run(srcRoot);

  recalculateEntitySpan(db, dstRoot);
  const relinked = relinkLineMentions(db);
  rebuildGraphEdges(db);

  const ev = appendEvent(db, {
    chapter: chapter || null,
    itemKey: dstRoot,
    eventType: 'graph.entity_merged',
    actor,
    payload: {
      from_id: srcRoot,
      into_id: dstRoot,
      from_name: srcEnt.display_name,
      into_name: dstEnt.display_name,
      evidence,
      migrated_sightings: srcSightings.length,
      migrated_refs: srcRefs.length,
      relinked_lines: relinked.updated_lines,
    },
  });

  return {
    ok: true,
    merged_from: srcRoot,
    entity: getEntity(db, dstRoot),
    migrated_sightings: srcSightings.length,
    migrated_refs: srcRefs.length,
    event: ev,
  };
}

/**
 * Scan all non-noise spoken lines against every resolved entity's canonical names & aliases
 * (skipping short tokens <= 3 chars or overly generic titles) and update mentioned_entity_ids_json.
 */
export function relinkLineMentions(db) {
  ensureGraphSchema(db);
  const activeEntities = listEntities(db, { includeMerged: false });
  const matchers = [];
  const STOP_TOKENS = new Set(['lord', 'king', 'duke', 'count', 'baron', 'sir', 'knight', 'lady', 'young', 'master', 'sword', 'blade', 'army', 'plan', 'marquis']);

  for (const ent of activeEntities) {
    if (ent.status !== 'resolved') continue;
    const candidates = new Set();
    if (ent.canonical_name) candidates.add(ent.canonical_name);
    const aliasRows = db.prepare('SELECT alias_raw FROM entity_aliases WHERE entity_id = ?').all(ent.entity_id);
    for (const a of aliasRows) candidates.add(a.alias_raw);

    // Also allow distinct proper-noun surname/first-name tokens >= 5 chars for People (e.g. "Ghislain", "Balzak", "Belinda", "Zwalter")
    if (ent.bucket === 'people' && ent.canonical_name) {
      for (const tok of ent.canonical_name.split(/\s+/)) {
        const cleanTok = tok.replace(/[^A-Za-z']/g, '');
        if (cleanTok.length >= 5 && !STOP_TOKENS.has(cleanTok.toLowerCase())) {
          candidates.add(cleanTok);
        }
      }
    }

    for (const cand of candidates) {
      const clean = String(cand || '').trim();
      if (clean.length < 4 || STOP_TOKENS.has(clean.toLowerCase())) continue;
      const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[_\s]+/g, '[\\s_-]+');
      matchers.push({ entity_id: ent.entity_id, re: new RegExp(`\\b${escaped}\\b`, 'i') });
    }
  }

  const lines = db.prepare('SELECT line_id, speaker_entity_id, verbatim_text, mentioned_entity_ids_json FROM spoken_lines WHERE is_non_story = 0').all();
  const upd = db.prepare('UPDATE spoken_lines SET mentioned_entity_ids_json = ? WHERE line_id = ?');
  let updatedLines = 0;

  for (const line of lines) {
    const existing = safeJsonParse(line.mentioned_entity_ids_json, []).map((id) => followMergeChain(db, id)).filter(Boolean);
    const found = new Set(existing);
    for (const m of matchers) {
      if (m.entity_id === line.speaker_entity_id) continue;
      if (m.re.test(line.verbatim_text)) {
        found.add(m.entity_id);
      }
    }
    const nextArr = [...found].sort();
    const nextJson = JSON.stringify(nextArr);
    if (nextJson !== line.mentioned_entity_ids_json) {
      upd.run(nextJson, line.line_id);
      updatedLines++;
    }
  }
  return { total_lines: lines.length, updated_lines: updatedLines };
}

/**
 * Rebuild deterministic knowledge graph edges (CO_APPEARS_WITH, MENTIONS) from SQLite facts.
 */
export function rebuildGraphEdges(db) {
  ensureGraphSchema(db);
  db.exec('DELETE FROM graph_edges');
  const now = new Date().toISOString();
  const edgeMap = new Map();

  function addEdge(src, dst, relation, chapter, panelKey) {
    if (!src || !dst || src === dst) return;
    const [a, b] = relation === 'CO_APPEARS_WITH' && src > dst ? [dst, src] : [src, dst];
    const key = `${a}|${b}|${relation}`;
    let cur = edgeMap.get(key);
    if (!cur) {
      cur = { src: a, dst: b, relation, weight: 0, chapters: new Set(), panels: [] };
      edgeMap.set(key, cur);
    }
    cur.weight++;
    cur.chapters.add(chapter);
    if (cur.panels.length < 12 && !cur.panels.includes(panelKey)) cur.panels.push(panelKey);
  }

  // 1. Co-appearances on the same panel
  const sightings = db.prepare("SELECT chapter, panel_key, entity_id FROM panel_sightings WHERE role = 'appears' ORDER BY panel_key").all();
  const byPanel = new Map();
  for (const s of sightings) {
    const list = byPanel.get(s.panel_key) || [];
    list.push(s);
    byPanel.set(s.panel_key, list);
  }
  for (const [panelKey, list] of byPanel.entries()) {
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        addEdge(list[i].entity_id, list[j].entity_id, 'CO_APPEARS_WITH', list[i].chapter, panelKey);
      }
    }
  }

  // 2. Spoken mentions (Speaker -> Mentioned Entity)
  const lines = db.prepare('SELECT chapter, panel_key, speaker_entity_id, mentioned_entity_ids_json FROM spoken_lines WHERE is_non_story = 0').all();
  for (const l of lines) {
    const mentioned = safeJsonParse(l.mentioned_entity_ids_json, []);
    if (l.speaker_entity_id) {
      for (const mId of mentioned) {
        addEdge(l.speaker_entity_id, mId, 'MENTIONS', l.chapter, l.panel_key);
      }
    }
  }

  const ins = db.prepare(`
    INSERT INTO graph_edges (src_entity_id, dst_entity_id, relation, weight, chapters_json, sample_panels_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const e of edgeMap.values()) {
    ins.run(
      e.src,
      e.dst,
      e.relation,
      e.weight,
      JSON.stringify([...e.chapters].sort((x, y) => parseChapterNum(x) - parseChapterNum(y))),
      JSON.stringify(e.panels),
      now
    );
  }
  return { edge_count: edgeMap.size };
}

/**
 * Ingest an existing chapter's two-track ledger + series entity_resolution_registry.json
 * into the SQLite Knowledge Graph, quarantining scanlation noise and copying reference crops.
 */
export async function ingestChapterIntoGraph(db, absSeries, chapter, { copyRefs = true, actor = 'cli' } = {}) {
  ensureGraphSchema(db);
  const chDir = path.join(absSeries, chapter);
  const ledgerPath = path.join(chDir, '02_canon_wiki_index', 'chapter_two_track_ledger.json');
  const ledger = JSON.parse(await fs.readFile(ledgerPath, 'utf8'));

  // Load series entity_resolution_registry.json if present (e.g. Zwaldter_Perdium -> Count_Zwalter_Perdium)
  const regPath = path.join(absSeries, 'wiki', 'entity_resolution_registry.json');
  let resolutions = {};
  try {
    const reg = JSON.parse(await fs.readFile(regPath, 'utf8'));
    resolutions = reg.resolutions || {};
  } catch {
    resolutions = {};
  }

  // Load SQLite item_state to honor user-quarantined non-story panels
  const stateMap = getAllItemStates(db);

  // 1. Seed entities from ledger.entity_catalog + resolutions
  const slugToId = new Map();
  const catalog = ledger.entity_catalog || {};
  for (const [slug, meta] of Object.entries(catalog)) {
    if (isNonEntitySlug(slug)) continue;
    const resOverride = resolutions[slug];
    const displayLabel = resOverride?.canonical_title || meta?.title || slug.replace(/_/g, ' ');
    const bucket = inferBucketFromName(slug, resOverride?.kind || meta?.kind || 'people');
    const isUnres = !resOverride && (meta?.kind === 'unidentified' || isUnidentifiedHandle(slug) || isUnidentifiedHandle(displayLabel));
    const aliases = [slug, slug.replace(/_/g, ' ')];
    if (resOverride?.canonical_slug) aliases.push(resOverride.canonical_slug);

    const { entity } = await mintEntity(db, absSeries, {
      bucket,
      canonicalName: isUnres ? null : displayLabel,
      handle: isUnres ? displayLabel.replace(/^Unidentified\s+/i, '') : '',
      chapter,
      titles: meta?.titles || [],
      aliases,
      actor,
    });
    slugToId.set(slug, entity.entity_id);
  }

  // Also ensure any resolution registry targets exist and carry their orthographic alias
  for (const [variantSlug, res] of Object.entries(resolutions)) {
    const { entity } = await mintEntity(db, absSeries, {
      bucket: mapLegacyKindToBucket(res.kind || 'people'),
      canonicalName: res.canonical_title || res.canonical_slug.replace(/_/g, ' '),
      chapter: res.resolved_from_chapter || chapter,
      aliases: [variantSlug, res.canonical_slug],
      evidence: res.evidence_note || '',
      actor,
    });
    slugToId.set(variantSlug, entity.entity_id);
    if (res.canonical_slug) slugToId.set(res.canonical_slug, entity.entity_id);
  }

  // Helper to resolve or mint an entity slug encountered on a panel
  async function resolveSlugOrMint(rawName) {
    const clean = String(rawName || '').trim();
    if (!clean || isNonEntitySlug(clean)) return null;
    if (slugToId.has(clean)) return followMergeChain(db, slugToId.get(clean));
    const existing = findEntityByAliasOrId(db, clean);
    if (existing) {
      slugToId.set(clean, existing.entity_id);
      return existing.entity_id;
    }
    const bucket = inferBucketFromName(clean, 'people');
    const isUnres = isUnidentifiedHandle(clean);
    const label = clean.replace(/^(?:WEAP|PROP|LOC)_/i, '').replace(/_/g, ' ');
    const { entity } = await mintEntity(db, absSeries, {
      bucket,
      canonicalName: isUnres ? null : label,
      handle: isUnres ? label.replace(/^Unidentified\s+/i, '') : '',
      chapter,
      aliases: [clean],
      actor,
    });
    slugToId.set(clean, entity.entity_id);
    return entity.entity_id;
  }

  let storyLines = 0;
  let noiseLines = 0;
  let sightingsCount = 0;
  const entries = ledger.entries || [];

  for (const e of entries) {
    const shortId = String(e.event_id || '').replace(/^HARD_/, '');
    const panelKey = `panel:${chapter}:${shortId}`;
    const st = stateMap.get(panelKey);
    const panelIsNonStory = Boolean(st?.is_non_story);

    // Determine real image path relative to seriesDir
    const relFromChapter = e.hard_image_rel_chapter
      ? e.hard_image_rel_chapter.replace(/^\.\.\//, '')
      : null;
    const panelImgRel = st?.work_rel || (relFromChapter ? `${chapter}/${relFromChapter}` : null);

    // Track A: Visual Appearances
    const trackA = e.track_a_happening || {};
    const entsPresent = [...new Set([...(trackA.entities_present || []), ...(trackA.appears_in || [])])];
    if (!panelIsNonStory) {
      for (const entRaw of entsPresent) {
        const entId = await resolveSlugOrMint(entRaw);
        if (!entId) continue;
        recordSighting(db, {
          chapter,
          panelKey,
          entityId: entId,
          role: 'appears',
          stateLabel: st?.state_label || '',
          actionNote: trackA.literal_action || '',
          refImageRel: panelImgRel,
          source: 'ledger_ingest',
        });
        sightingsCount++;

        // Copy up to 6 local reference images per entity per chapter so refs/ stays curated & fast
        if (copyRefs && panelImgRel) {
          const refCount = db.prepare('SELECT COUNT(*) AS c FROM entity_refs WHERE entity_id = ? AND chapter = ?').get(entId, chapter)?.c || 0;
          if (refCount < 6) {
            try {
              await addEntityReferenceImage(db, absSeries, {
                entityId: entId,
                chapter,
                panelKey,
                sourceRel: panelImgRel,
                stateLabel: st?.state_label || '',
                caption: (trackA.literal_action || '').slice(0, 140),
                actor,
              });
            } catch {
              // Ignore missing image file
            }
          }
        }
      }
    }

    // Track B: Verbatim Spoken Lines (strictly separated, noise quarantined!)
    const utterances = e.track_b_said?.utterances || [];
    for (let i = 0; i < utterances.length; i++) {
      const u = utterances[i];
      const text = typeof u === 'string' ? u : u?.verbatim_text || '';
      const speakerRaw = typeof u === 'object' ? (u?.speaker || null) : null;
      const speakerId = speakerRaw ? await resolveSlugOrMint(speakerRaw) : null;
      const delivery = (typeof u === 'object' && u?.delivery) ? u.delivery : 'speech_bubble';

      const res = recordSpokenLine(db, {
        chapter,
        panelKey,
        seqInPanel: i + 1,
        speakerEntityId: speakerId,
        speakerRaw,
        delivery,
        verbatimText: text,
        forceNonStory: panelIsNonStory,
        source: 'ledger_ingest',
      });
      if (res) {
        if (res.is_non_story) noiseLines++;
        else storyLines++;
      }
    }
  }

  const relinked = relinkLineMentions(db);
  const edges = rebuildGraphEdges(db);

  // Record scan order in chapter_scan_index (tracks out-of-order scanning history!)
  const maxOrder = db.prepare('SELECT COALESCE(MAX(scan_order), 0) AS m FROM chapter_scan_index').get()?.m || 0;
  const existingScan = db.prepare('SELECT scan_order FROM chapter_scan_index WHERE chapter = ?').get(chapter);
  const scanOrder = existingScan ? existingScan.scan_order : maxOrder + 1;
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO chapter_scan_index (chapter, chapter_num, scan_order, panel_source, total_panels, story_lines, quarantined_noise_lines, sightings_count, scanned_at)
    VALUES (?, ?, ?, 'two_track_ledger', ?, ?, ?, ?, ?)
    ON CONFLICT(chapter) DO UPDATE SET
      total_panels=excluded.total_panels,
      story_lines=excluded.story_lines,
      quarantined_noise_lines=excluded.quarantined_noise_lines,
      sightings_count=excluded.sightings_count,
      scanned_at=excluded.scanned_at
  `).run(chapter, parseChapterNum(chapter), scanOrder, entries.length, storyLines, noiseLines, sightingsCount, now);

  const ev = appendEvent(db, {
    chapter,
    eventType: 'graph.chapter_ingested',
    actor,
    payload: {
      total_panels: entries.length,
      story_lines: storyLines,
      quarantined_noise_lines: noiseLines,
      sightings: sightingsCount,
      relinked_lines: relinked.updated_lines,
      edges: edges.edge_count,
    },
  });

  return {
    ok: true,
    chapter,
    total_panels: entries.length,
    story_lines: storyLines,
    quarantined_noise_lines: noiseLines,
    sightings: sightingsCount,
    relinked_lines: relinked.updated_lines,
    edges: edges.edge_count,
    event: ev,
  };
}

function inferErrorTagsFromDiff(rawText, newText, isNonStory, noiseReason) {
  const tags = [];
  if (isNonStory) {
    if (/scanlation|asura|watermark/i.test(String(noiseReason || '') + ' ' + rawText)) tags.push('watermark_leak');
    else tags.push('non_story_noise');
    return tags;
  }
  const a = String(rawText || '').trim();
  const b = String(newText || '').trim();
  if (a === b) return [];
  const qa = classifyOcrLineQuality(a);
  for (const f of qa.flags) tags.push(f);
  const aWords = a.toUpperCase().split(/\s+/).filter(Boolean);
  const bWords = b.toUpperCase().split(/\s+/).filter(Boolean);
  if (bWords.length > aWords.length) {
    if (bWords.length >= 2 && aWords.length >= 1 && bWords[0] !== aWords[0] && bWords.slice(1).join(' ').includes(aWords[0])) {
      tags.push('top_line_clipped');
    } else {
      tags.push('missing_word');
    }
  }
  if (bWords.length < aWords.length) tags.push('extra_ocr_noise');
  if (a.toUpperCase() !== b.toUpperCase() && !tags.length) tags.push('ocr_misread');
  return [...new Set(tags)];
}

function syncChapterScanLineCounts(db, chapter) {
  if (!chapter) return;
  const active = db.prepare('SELECT COUNT(*) AS c FROM spoken_lines WHERE chapter = ? AND is_non_story = 0').get(chapter)?.c || 0;
  const noise = db.prepare('SELECT COUNT(*) AS c FROM spoken_lines WHERE chapter = ? AND is_non_story = 1').get(chapter)?.c || 0;
  const now = new Date().toISOString();
  const nextOrder = (db.prepare('SELECT COALESCE(MAX(scan_order), 0) AS m FROM chapter_scan_index').get()?.m || 0) + 1;
  db.prepare(`
    INSERT INTO chapter_scan_index (chapter, chapter_num, scan_order, panel_source, story_lines, quarantined_noise_lines, scanned_at)
    VALUES (?, ?, ?, 'ribbon', ?, ?, ?)
    ON CONFLICT(chapter) DO UPDATE SET
      story_lines = excluded.story_lines,
      quarantined_noise_lines = excluded.quarantined_noise_lines
  `).run(chapter, parseChapterNum(chapter), nextOrder, active, noise, now);
}

/**
 * Deterministic mechanical OCR QA audit across spoken_lines.
 * Quarantines newly matched scanlation/watermark leaks and marks OCR garbles as 'suspect'
 * without overwriting already flash_reviewed / human_verified lines.
 */
export function auditSpokenLines(db, { chapter = null, quarantineNewNoise = true, actor = 'audit' } = {}) {
  ensureGraphSchema(db);
  const rows = chapter
    ? db.prepare('SELECT * FROM spoken_lines WHERE chapter = ? ORDER BY chapter_num ASC, panel_key ASC, seq_in_panel ASC').all(chapter)
    : db.prepare('SELECT * FROM spoken_lines ORDER BY chapter_num ASC, panel_key ASC, seq_in_panel ASC').all();

  const now = new Date().toISOString();
  let newlyQuarantined = 0;
  let newlyFlaggedSuspect = 0;
  const touchedChapters = new Set();
  const suspectLines = [];
  const quarantinedList = [];

  for (const r of rows) {
    const raw = r.raw_ocr_text || r.verbatim_text;
    if (!r.raw_ocr_text) {
      db.prepare('UPDATE spoken_lines SET raw_ocr_text = ? WHERE line_id = ?').run(raw, r.line_id);
    }
    if (r.is_non_story) {
      if (r.qa_status !== 'quarantined') {
        db.prepare("UPDATE spoken_lines SET qa_status = 'quarantined' WHERE line_id = ?").run(r.line_id);
      }
      continue;
    }
    // Preserve agency/human verified lines
    if (r.qa_status === 'human_verified' || r.qa_status === 'flash_reviewed' || r.qa_status === 'verified') {
      continue;
    }
    const check = classifyOcrLineQuality(r.verbatim_text);
    if (check.noise_reason && quarantineNewNoise) {
      db.prepare(
        "UPDATE spoken_lines SET is_non_story = 1, noise_reason = ?, qa_status = 'quarantined', qa_flags_json = ?, reviewed_by = ?, reviewed_at = ? WHERE line_id = ?"
      ).run(check.noise_reason, JSON.stringify(check.flags), actor, now, r.line_id);
      db.prepare(
        "INSERT INTO ocr_review_diffs (line_id, chapter, panel_key, raw_ocr_text, verified_text, action, error_tags_json, reviewer, note, created_at) VALUES (?, ?, ?, ?, '', 'quarantined', ?, ?, ?, ?)"
      ).run(r.line_id, r.chapter, r.panel_key, raw, JSON.stringify(['watermark_leak']), actor, check.noise_reason, now);
      newlyQuarantined++;
      touchedChapters.add(r.chapter);
      quarantinedList.push({ line_id: r.line_id, chapter: r.chapter, panel_key: r.panel_key, text: r.verbatim_text, reason: check.noise_reason });
    } else if (check.flags.length > 0) {
      if (r.qa_status !== 'suspect' || r.qa_flags_json !== JSON.stringify(check.flags)) {
        db.prepare("UPDATE spoken_lines SET qa_status = 'suspect', qa_flags_json = ? WHERE line_id = ?")
          .run(JSON.stringify(check.flags), r.line_id);
        newlyFlaggedSuspect++;
      }
      suspectLines.push({
        line_id: r.line_id,
        chapter: r.chapter,
        panel_key: r.panel_key,
        text: r.verbatim_text,
        flags: check.flags,
      });
    } else if (r.qa_status !== 'raw_ocr') {
      db.prepare("UPDATE spoken_lines SET qa_status = 'raw_ocr', qa_flags_json = '[]' WHERE line_id = ?").run(r.line_id);
    }
  }

  for (const ch of touchedChapters) syncChapterScanLineCounts(db, ch);

  if (newlyQuarantined > 0 || newlyFlaggedSuspect > 0) {
    appendEvent(db, {
      chapter: chapter || null,
      eventType: 'graph.ocr_audited',
      actor,
      payload: { newly_quarantined: newlyQuarantined, newly_flagged_suspect: newlyFlaggedSuspect },
    });
  }

  return {
    ok: true,
    newly_quarantined: newlyQuarantined,
    newly_flagged_suspect: newlyFlaggedSuspect,
    quarantined: quarantinedList,
    suspect_lines: suspectLines,
    qa_summary: getOcrQaSummary(db),
  };
}

/**
 * Update or verify a spoken line in SQLite (from Flash Librarian, CLI, or Story Lineup UI).
 * Preserves raw_ocr_text and records an immutable diff row in ocr_review_diffs so mechanical OCR can be sharpened.
 */
export function updateSpokenLine(
  db,
  {
    lineId,
    panelKey = undefined,
    verbatimText = undefined,
    isNonStory = undefined,
    noiseReason = '',
    speakerQuery = undefined,
    speakerConfidence = undefined,
    speakerRaw = undefined,
    qaStatus = 'human_verified',
    errorTags = [],
    note = '',
    actor = 'ui',
  }
) {
  ensureGraphSchema(db);
  const existing = db.prepare('SELECT * FROM spoken_lines WHERE line_id = ?').get(Number(lineId));
  if (!existing) throw new Error(`Spoken line #${lineId} not found`);

  const now = new Date().toISOString();
  const rawOcr = existing.raw_ocr_text || existing.verbatim_text;
  const nextPanelKey = panelKey ? String(panelKey).trim() : existing.panel_key;
  const nextText = verbatimText !== undefined ? String(verbatimText).trim() : existing.verbatim_text;
  const nextNonStory = isNonStory !== undefined ? (isNonStory ? 1 : 0) : existing.is_non_story;
  const nextNoiseReason = nextNonStory ? (String(noiseReason || '').trim() || existing.noise_reason || 'librarian_quarantined') : '';
  const nextQaStatus = nextNonStory ? 'quarantined' : (qaStatus || existing.qa_status || 'human_verified');
  let nextSpeakerId = existing.speaker_entity_id;
  let nextSpeakerConf = speakerConfidence !== undefined ? String(speakerConfidence || 'unknown') : (existing.speaker_confidence || 'unknown');
  let nextSpeakerRaw = speakerRaw !== undefined ? (speakerRaw ? String(speakerRaw).trim() : null) : existing.speaker_raw;

  if (speakerQuery !== undefined) {
    if (!speakerQuery) {
      nextSpeakerId = null;
      if (speakerConfidence === undefined) nextSpeakerConf = 'unknown';
    } else if (/^(narrator|narration)$/i.test(String(speakerQuery).trim())) {
      nextSpeakerId = null;
      nextSpeakerRaw = 'Narrator';
      nextSpeakerConf = 'narrator';
    } else {
      const ent = findEntityByAliasOrId(db, speakerQuery);
      if (!ent) throw new Error(`Speaker entity not found: ${speakerQuery}`);
      nextSpeakerId = ent.entity_id;
      if (speakerConfidence === undefined) nextSpeakerConf = 'confirmed';
    }
  }

  // Handle unique constraint (panel_key, seq_in_panel, verbatim_text) cleanly if changing text or re-anchoring panel_key
  const keyOrTextChanged = nextText !== existing.verbatim_text || nextPanelKey !== existing.panel_key;
  const clash = keyOrTextChanged
    ? db.prepare('SELECT line_id FROM spoken_lines WHERE panel_key = ? AND seq_in_panel = ? AND verbatim_text = ? AND line_id != ?')
        .get(nextPanelKey, existing.seq_in_panel, nextText, existing.line_id)
    : null;
  const nextSeq = (clash || nextPanelKey !== existing.panel_key)
    ? (db.prepare('SELECT COALESCE(MAX(seq_in_panel), 0) AS m FROM spoken_lines WHERE panel_key = ?').get(nextPanelKey)?.m || 0) + 1
    : existing.seq_in_panel;

  db.prepare(`
    UPDATE spoken_lines
    SET panel_key = ?,
        verbatim_text = ?,
        raw_ocr_text = ?,
        seq_in_panel = ?,
        is_non_story = ?,
        noise_reason = ?,
        speaker_entity_id = ?,
        speaker_raw = ?,
        speaker_confidence = ?,
        qa_status = ?,
        qa_flags_json = '[]',
        reviewed_by = ?,
        reviewed_at = ?
    WHERE line_id = ?
  `).run(
    nextPanelKey,
    nextText,
    rawOcr,
    nextSeq,
    nextNonStory,
    nextNoiseReason,
    nextSpeakerId,
    nextSpeakerRaw,
    nextSpeakerConf,
    nextQaStatus,
    actor,
    now,
    existing.line_id
  );

  const action = nextNonStory
    ? 'quarantined'
    : (nextText !== existing.verbatim_text ? 'corrected' : 'confirmed');
  const tags = Array.isArray(errorTags) && errorTags.length
    ? [...new Set(errorTags.map(String))]
    : inferErrorTagsFromDiff(rawOcr, nextText, Boolean(nextNonStory), nextNoiseReason);

  db.prepare(`
    INSERT INTO ocr_review_diffs (
      line_id, chapter, panel_key, raw_ocr_text, verified_text, action, error_tags_json, reviewer, note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    existing.line_id,
    existing.chapter,
    existing.panel_key,
    rawOcr,
    nextNonStory ? '' : nextText,
    action,
    JSON.stringify(tags),
    actor,
    String(note || ''),
    now
  );

  syncChapterScanLineCounts(db, existing.chapter);
  if (nextSpeakerId && !nextNonStory) {
    updateEntityChapterSpan(db, nextSpeakerId, existing.chapter);
  }

  const ev = appendEvent(db, {
    chapter: existing.chapter,
    itemKey: existing.panel_key,
    eventType: 'graph.line_reviewed',
    actor,
    payload: {
      line_id: existing.line_id,
      action,
      qa_status: nextQaStatus,
      raw_ocr_text: rawOcr,
      verified_text: nextNonStory ? '' : nextText,
      error_tags: tags,
    },
  });

  const updated = db.prepare('SELECT * FROM spoken_lines WHERE line_id = ?').get(existing.line_id);
  return { ok: true, line: updated, action, error_tags: tags, event: ev };
}

/**
 * Add a missed spoken line (e.g. a speech bubble mechanical OCR failed to extract) directly into SQLite.
 */
function normalizeChapterTag(chapter, panelKey = '') {
  const fromPanel = String(panelKey || '').match(/\b(ch\d+)\b/i);
  const raw = String(chapter ?? '').trim();
  if (/^ch\d+$/i.test(raw)) return raw.toLowerCase();
  const numM = raw.match(/^(\d+)(?:\.0+)?$/);
  if (numM) return `ch${numM[1]}`;
  if (fromPanel) return fromPanel[1].toLowerCase();
  return raw;
}

export function addSpokenLine(
  db,
  { chapter, panelKey, verbatimText, speakerQuery = null, speakerConfidence = undefined, speakerRaw = null, delivery = 'speech_bubble', qaStatus = 'human_verified', note = '', actor = 'ui' }
) {
  ensureGraphSchema(db);
  chapter = normalizeChapterTag(chapter, panelKey);
  const text = String(verbatimText || '').trim();
  if (!text) throw new Error('verbatimText is required');
  let speakerId = null;
  let nextSpeakerRaw = speakerRaw ? String(speakerRaw).trim() : null;
  let nextSpeakerConf = speakerConfidence || 'unknown';
  if (speakerQuery) {
    if (/^(narrator|narration)$/i.test(String(speakerQuery).trim())) {
      nextSpeakerRaw = 'Narrator';
      nextSpeakerConf = 'narrator';
    } else {
      const ent = findEntityByAliasOrId(db, speakerQuery);
      if (!ent) throw new Error(`Speaker entity not found: ${speakerQuery}`);
      speakerId = ent.entity_id;
      if (!speakerConfidence) nextSpeakerConf = 'confirmed';
    }
  } else if (delivery === 'narration_box' && !speakerConfidence) {
    nextSpeakerConf = 'narrator';
  }
  const maxSeq = db.prepare('SELECT COALESCE(MAX(seq_in_panel), 0) AS m FROM spoken_lines WHERE panel_key = ?').get(panelKey)?.m || 0;
  const now = new Date().toISOString();
  const chNum = parseChapterNum(chapter);

  const info = db.prepare(`
    INSERT INTO spoken_lines (
      chapter, chapter_num, panel_key, seq_in_panel, speaker_entity_id, speaker_raw, speaker_confidence,
      delivery, verbatim_text, raw_ocr_text, qa_status, qa_flags_json,
      mentioned_entity_ids_json, is_non_story, noise_reason, source, reviewed_by, reviewed_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, '[]', '[]', 0, '', ?, ?, ?, ?)
  `).run(chapter, chNum, panelKey, maxSeq + 1, speakerId, nextSpeakerRaw, nextSpeakerConf, delivery, text, qaStatus, actor, actor, now, now);

  const lineId = Number(info.lastInsertRowid);
  db.prepare(`
    INSERT INTO ocr_review_diffs (
      line_id, chapter, panel_key, raw_ocr_text, verified_text, action, error_tags_json, reviewer, note, created_at
    ) VALUES (?, ?, ?, '', ?, 'added', ?, ?, ?, ?)
  `).run(lineId, chapter, panelKey, text, JSON.stringify(['missed_bubble']), actor, String(note || ''), now);

  syncChapterScanLineCounts(db, chapter);
  const ev = appendEvent(db, {
    chapter,
    itemKey: panelKey,
    eventType: 'graph.line_added',
    actor,
    payload: { line_id: lineId, verbatim_text: text, qa_status: qaStatus },
  });
  const row = db.prepare('SELECT * FROM spoken_lines WHERE line_id = ?').get(lineId);
  return { ok: true, line: row, event: ev };
}

export function getOcrQaSummary(db) {
  ensureGraphSchema(db);
  const rows = db.prepare(`
    SELECT chapter,
           SUM(CASE WHEN is_non_story = 0 THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN is_non_story = 0 AND qa_status = 'human_verified' THEN 1 ELSE 0 END) AS human_verified,
           SUM(CASE WHEN is_non_story = 0 AND qa_status = 'flash_reviewed' THEN 1 ELSE 0 END) AS flash_reviewed,
           SUM(CASE WHEN is_non_story = 0 AND qa_status = 'verified' THEN 1 ELSE 0 END) AS sight_verified,
           SUM(CASE WHEN is_non_story = 0 AND qa_status = 'suspect' THEN 1 ELSE 0 END) AS suspect,
           SUM(CASE WHEN is_non_story = 0 AND qa_status NOT IN ('human_verified','flash_reviewed','verified','suspect') THEN 1 ELSE 0 END) AS raw_ocr,
           SUM(CASE WHEN is_non_story = 1 THEN 1 ELSE 0 END) AS quarantined
    FROM spoken_lines
    GROUP BY chapter
    ORDER BY MIN(chapter_num) ASC
  `).all();

  const totals = { active: 0, verified: 0, human_verified: 0, flash_reviewed: 0, sight_verified: 0, suspect: 0, raw_ocr: 0, quarantined: 0 };
  const by_chapter = {};
  for (const r of rows) {
    const entry = {
      chapter: r.chapter,
      active: Number(r.active || 0),
      human_verified: Number(r.human_verified || 0),
      flash_reviewed: Number(r.flash_reviewed || 0),
      sight_verified: Number(r.sight_verified || 0),
      verified: Number(r.human_verified || 0) + Number(r.flash_reviewed || 0) + Number(r.sight_verified || 0),
      suspect: Number(r.suspect || 0),
      raw_ocr: Number(r.raw_ocr || 0),
      quarantined: Number(r.quarantined || 0),
    };
    by_chapter[r.chapter] = entry;
    totals.active += entry.active;
    totals.human_verified += entry.human_verified;
    totals.flash_reviewed += entry.flash_reviewed;
    totals.sight_verified += entry.sight_verified;
    totals.verified += entry.verified;
    totals.suspect += entry.suspect;
    totals.raw_ocr += entry.raw_ocr;
    totals.quarantined += entry.quarantined;
  }

  const diffRows = db.prepare('SELECT action, error_tags_json FROM ocr_review_diffs').all();
  const errorTagCounts = {};
  const actionCounts = {};
  for (const d of diffRows) {
    actionCounts[d.action] = (actionCounts[d.action] || 0) + 1;
    for (const tag of safeJsonParse(d.error_tags_json, [])) {
      errorTagCounts[tag] = (errorTagCounts[tag] || 0) + 1;
    }
  }

  return {
    totals,
    by_chapter,
    diffs_total: diffRows.length,
    action_counts: actionCounts,
    error_tag_counts: errorTagCounts,
  };
}

export function getOcrReviewDiffs(db, { chapter = null, limit = 100 } = {}) {
  ensureGraphSchema(db);
  const rows = chapter
    ? db.prepare('SELECT * FROM ocr_review_diffs WHERE chapter = ? ORDER BY id DESC LIMIT ?').all(chapter, Number(limit) || 100)
    : db.prepare('SELECT * FROM ocr_review_diffs ORDER BY id DESC LIMIT ?').all(Number(limit) || 100);
  return rows.map((r) => ({
    ...r,
    error_tags: safeJsonParse(r.error_tags_json, []),
  }));
}

export function getGraphSummary(db) {
  ensureGraphSchema(db);
  const entities = listEntities(db, { includeMerged: false });
  const countsByBucket = { people: 0, world: 0, objects: 0 };
  let resolved = 0;
  let unresolved = 0;
  for (const e of entities) {
    countsByBucket[e.bucket] = (countsByBucket[e.bucket] || 0) + 1;
    if (e.status === 'resolved') resolved++;
    else unresolved++;
  }

  const mergedCount = db.prepare("SELECT COUNT(*) AS c FROM entities WHERE status = 'merged'").get()?.c || 0;
  const storyLines = db.prepare('SELECT COUNT(*) AS c FROM spoken_lines WHERE is_non_story = 0').get()?.c || 0;
  const noiseLines = db.prepare('SELECT COUNT(*) AS c FROM spoken_lines WHERE is_non_story = 1').get()?.c || 0;
  const attributedLines = db.prepare("SELECT COUNT(*) AS c FROM spoken_lines WHERE is_non_story = 0 AND (speaker_entity_id IS NOT NULL OR speaker_confidence = 'narrator')").get()?.c || 0;
  const sightings = db.prepare('SELECT COUNT(*) AS c FROM panel_sightings').get()?.c || 0;
  const refs = db.prepare('SELECT COUNT(*) AS c FROM entity_refs').get()?.c || 0;
  const edges = db.prepare('SELECT COUNT(*) AS c FROM graph_edges').get()?.c || 0;
  const scannedChapters = db.prepare('SELECT * FROM chapter_scan_index ORDER BY chapter_num ASC').all();
  const ocrQa = getOcrQaSummary(db);

  return {
    entities_total: entities.length,
    entities_resolved: resolved,
    entities_unresolved: unresolved,
    entities_merged: mergedCount,
    by_bucket: countsByBucket,
    story_lines: storyLines,
    attributed_lines: attributedLines,
    quarantined_noise_lines: noiseLines,
    panel_sightings: sightings,
    reference_images: refs,
    graph_edges: edges,
    scanned_chapters: scannedChapters,
    ocr_qa: ocrQa,
  };
}

export function setPanelBubbleQa(
  db,
  { panelKey, chapter, panelRole = 'art', qaStatus = 'verified_empty', note = '', actor = 'ui' }
) {
  ensureGraphSchema(db);
  const now = new Date().toISOString();
  const ch = normalizeChapterTag(chapter, panelKey);
  db.prepare(`
    INSERT INTO panel_bubble_qa (panel_key, chapter, panel_role, qa_status, note, reviewer, reviewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key) DO UPDATE SET
      chapter = excluded.chapter,
      panel_role = excluded.panel_role,
      qa_status = excluded.qa_status,
      note = excluded.note,
      reviewer = excluded.reviewer,
      reviewed_at = excluded.reviewed_at
  `).run(String(panelKey), ch, String(panelRole || 'art'), String(qaStatus || 'verified_empty'), String(note || ''), String(actor || 'ui'), now);
  return { ok: true, panel_key: panelKey, chapter: ch, panel_role: panelRole, qa_status: qaStatus };
}

export function getPanelBubbleQaMap(db) {
  ensureGraphSchema(db);
  const rows = db.prepare('SELECT * FROM panel_bubble_qa').all();
  const map = new Map();
  for (const r of rows) map.set(r.panel_key, r);
  return map;
}

export const VALID_SHOT_TYPES = Object.freeze([
  'extreme_closeup',
  'extreme_close_up',
  'closeup',
  'close_up',
  'medium',
  'wide',
  'establishing',
  'panorama',
  'montage',
  'insert',
  'over_shoulder',
  'low_angle',
  'high_angle',
  'birds_eye',
  'action_blur',
  'dialogue_insert',
]);

export const VALID_SCENE_ROLES = Object.freeze([
  'art',
  'bubble_only',
  'transition_beat',
  'sfx_only',
  'montage',
]);

function parseSceneRow(r) {
  if (!r) return null;
  const fxList = safeJsonParse(r.fx_sfx_json, []);
  return {
    panel_key: r.panel_key,
    chapter: r.chapter,
    chapter_num: r.chapter_num,
    panel_seq: r.panel_seq,
    panel_role: r.panel_role || 'art',
    shot_type: r.shot_type || 'medium',
    camera_angle: r.camera_angle || 'eye_level',
    subpanel_count: Number(r.subpanel_count || 1),
    setting_entity_id: r.setting_entity_id || null,
    setting_name: r.setting_name || '',
    setting_visual: r.setting_visual || r.setting_cue || '',
    setting_cue: r.setting_cue || r.setting_visual || '',
    people: safeJsonParse(r.people_json, []),
    objects: safeJsonParse(r.objects_json, []),
    visual_fx: fxList,
    fx_sfx: fxList,
    lighting_mood: r.lighting_mood || '',
    objective_action: r.objective_action || '',
    continuity_note: r.continuity_note || '',
    scene_break: Boolean(r.scene_break),
    scene_title: r.scene_title || '',
    image_sha256: r.image_sha256 || '',
    qa_status: r.qa_status || 'vision_extracted',
    updated_at: r.updated_at,
  };
}

export function getPanelScenesMap(db, chapter = null) {
  ensureGraphSchema(db);
  const rows = chapter
    ? db.prepare('SELECT * FROM panel_scenes WHERE chapter = ? ORDER BY panel_seq ASC, panel_key ASC').all(chapter)
    : db.prepare('SELECT * FROM panel_scenes ORDER BY chapter_num ASC, panel_seq ASC, panel_key ASC').all();
  const map = new Map();
  for (const r of rows) {
    map.set(r.panel_key, parseSceneRow(r));
  }
  return map;
}

export function listPanelScenes(db, chapter = null) {
  return [...getPanelScenesMap(db, chapter).values()];
}

/**
 * Upsert an Extract Layer 2 (Objective Scene & Objects) record for a story panel.
 * Uniform 6-field template:
 *   1. panel_role + shot_type (+ subpanel_count)
 *   2. setting_entity_id + setting_cue
 *   3. people ([{ entity_id?, name }])
 *   4. objects ([{ entity_id?, name, detail? }])
 *   5. fx_sfx ([{ entity_id?, text }])
 *   6. objective_action (1-2 neutral camera-factual sentences)
 * Automatically refreshes panel_sightings for that panel_key and marks Stage 4 PASS.
 */
export function upsertPanelScene(
  db,
  scene,
  { actor = 'vision_librarian', syncSightings = true } = {}
) {
  ensureGraphSchema(db);
  if (!scene || !scene.panel_key) {
    throw new Error('upsertPanelScene requires scene.panel_key');
  }
  const panelKey = String(scene.panel_key);
  const chapter = String(scene.chapter || panelKey.split(':')[1] || '');
  const chapterNum = Number(scene.chapter_num ?? parseChapterNum(chapter));
  const existing = db.prepare('SELECT * FROM panel_scenes WHERE panel_key = ?').get(panelKey);
  const now = new Date().toISOString();

  const panelRole = VALID_SCENE_ROLES.includes(scene.panel_role)
    ? scene.panel_role
    : (existing?.panel_role || 'art');
  const shotType = VALID_SHOT_TYPES.includes(scene.shot_type)
    ? scene.shot_type
    : (existing?.shot_type || 'medium');
  const subpanelCount = Math.max(1, Number(scene.subpanel_count ?? existing?.subpanel_count ?? 1));

  const cameraAngle = String(scene.camera_angle ?? existing?.camera_angle ?? 'eye_level').trim() || 'eye_level';

  // Resolve setting_entity_id if a query/name was given
  let settingEntityId = scene.setting_entity_id !== undefined
    ? (scene.setting_entity_id ? String(scene.setting_entity_id) : null)
    : (existing?.setting_entity_id || null);
  if (settingEntityId && !/^[PWOU]\d{4}$/.test(settingEntityId)) {
    const found = findEntityByAliasOrId(db, settingEntityId);
    settingEntityId = found ? found.entity_id : null;
  }

  const normalizeEntityList = (arr, kind) => {
    if (!Array.isArray(arr)) return [];
    const out = [];
    const seen = new Set();
    for (const item of arr) {
      if (!item) continue;
      if (kind === 'fx') {
        if (typeof item === 'string') {
          const s = item.trim();
          if (!s) continue;
          out.push({ kind: 'fx', description: s, text: s });
        } else if (typeof item === 'object') {
          const k = String(item.kind || 'fx').trim();
          const desc = String(item.description || item.text || item.name || '').trim();
          if (!desc && !k) continue;
          const key = `${k.toLowerCase()}:${desc.toLowerCase()}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push({ kind: k, description: desc, text: desc });
        }
        continue;
      }

      if (typeof item === 'string') {
        const s = item.trim();
        if (!s) continue;
        const found = findEntityByAliasOrId(db, s);
        const key = found ? found.entity_id : s.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(found ? { entity_id: found.entity_id, name: found.canonical_name || found.handle || s } : { entity_id: null, name: s });
      } else if (typeof item === 'object') {
        let eid = item.entity_id || null;
        let label = String(item.name || item.text || '').trim();
        if (eid && !/^[PWOU]\d{4}$/.test(eid)) {
          const found = findEntityByAliasOrId(db, eid);
          if (found) { eid = found.entity_id; if (!label) label = found.canonical_name || found.handle || ''; }
          else { if (!label) label = eid; eid = null; }
        } else if (eid) {
          const found = db.prepare('SELECT entity_id, canonical_name, handle FROM entities WHERE entity_id = ?').get(eid);
          if (found && !label) label = found.canonical_name || found.handle || eid;
        } else if (label) {
          const found = findEntityByAliasOrId(db, label);
          if (found) { eid = found.entity_id; label = found.canonical_name || found.handle || label; }
        }
        if (!eid && !label) continue;
        const key = kind === 'objects'
          ? `${eid || label.toLowerCase()}:${String(item.holder || '').toLowerCase()}`
          : (eid || label.toLowerCase());
        if (seen.has(key)) continue;
        seen.add(key);
        const entry = { entity_id: eid || null, name: label };
        if (kind === 'people') {
          if (item.pose_action) entry.pose_action = String(item.pose_action).trim();
          if (item.wardrobe) entry.wardrobe = String(item.wardrobe).trim();
          if (item.position) entry.position = String(item.position).trim();
        } else if (kind === 'objects') {
          if (item.category) entry.category = String(item.category).trim();
          if (item.state) entry.state = String(item.state).trim();
          if (item.holder) entry.holder = String(item.holder).trim();
        }
        if (item.detail) entry.detail = String(item.detail).trim();
        out.push(entry);
      }
    }
    return out;
  };

  const people = scene.people !== undefined
    ? normalizeEntityList(scene.people, 'people')
    : safeJsonParse(existing?.people_json, []);
  const objects = scene.objects !== undefined
    ? normalizeEntityList(scene.objects, 'objects')
    : safeJsonParse(existing?.objects_json, []);
  const rawFxInput = scene.visual_fx !== undefined ? scene.visual_fx : scene.fx_sfx;
  const fxSfx = rawFxInput !== undefined
    ? normalizeEntityList(rawFxInput, 'fx')
    : safeJsonParse(existing?.fx_sfx_json, []);

  const settingName = scene.setting_name !== undefined ? String(scene.setting_name || '').trim() : (existing?.setting_name || '');
  const settingVisual = scene.setting_visual !== undefined
    ? String(scene.setting_visual || '').trim()
    : (scene.setting_cue !== undefined ? String(scene.setting_cue || '').trim() : (existing?.setting_visual || existing?.setting_cue || ''));
  const settingCue = settingVisual || (existing?.setting_cue || '');
  const lightingMood = scene.lighting_mood !== undefined ? String(scene.lighting_mood || '').trim() : (existing?.lighting_mood || '');
  const objectiveAction = scene.objective_action !== undefined ? String(scene.objective_action || '').trim() : (existing?.objective_action || '');
  const continuityNote = scene.continuity_note !== undefined ? String(scene.continuity_note || '').trim() : (existing?.continuity_note || '');
  const sceneBreak = scene.scene_break !== undefined ? (scene.scene_break ? 1 : 0) : (existing?.scene_break || 0);
  const sceneTitle = scene.scene_title !== undefined ? String(scene.scene_title || '').trim() : (existing?.scene_title || '');
  const panelSeq = Number(scene.panel_seq ?? existing?.panel_seq ?? 0);
  const imageSha = scene.image_sha256 !== undefined ? String(scene.image_sha256 || '') : (existing?.image_sha256 || '');
  const qaStatus = scene.qa_status || (actor === 'ui' || actor === 'human' ? 'human_verified' : (existing?.qa_status || 'vision_extracted'));

  db.prepare(`
    INSERT INTO panel_scenes (
      panel_key, chapter, chapter_num, panel_seq,
      panel_role, shot_type, camera_angle, subpanel_count,
      setting_entity_id, setting_name, setting_visual, setting_cue,
      people_json, objects_json, fx_sfx_json,
      lighting_mood, objective_action, continuity_note,
      scene_break, scene_title,
      image_sha256, qa_status, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(panel_key) DO UPDATE SET
      chapter = excluded.chapter,
      chapter_num = excluded.chapter_num,
      panel_seq = excluded.panel_seq,
      panel_role = excluded.panel_role,
      shot_type = excluded.shot_type,
      camera_angle = excluded.camera_angle,
      subpanel_count = excluded.subpanel_count,
      setting_entity_id = excluded.setting_entity_id,
      setting_name = excluded.setting_name,
      setting_visual = excluded.setting_visual,
      setting_cue = excluded.setting_cue,
      people_json = excluded.people_json,
      objects_json = excluded.objects_json,
      fx_sfx_json = excluded.fx_sfx_json,
      lighting_mood = excluded.lighting_mood,
      objective_action = excluded.objective_action,
      continuity_note = excluded.continuity_note,
      scene_break = excluded.scene_break,
      scene_title = excluded.scene_title,
      image_sha256 = excluded.image_sha256,
      qa_status = excluded.qa_status,
      updated_at = excluded.updated_at
  `).run(
    panelKey, chapter, chapterNum, panelSeq,
    panelRole, shotType, cameraAngle, subpanelCount,
    settingEntityId, settingName, settingVisual, settingCue,
    JSON.stringify(people), JSON.stringify(objects), JSON.stringify(fxSfx),
    lightingMood, objectiveAction, continuityNote,
    sceneBreak, sceneTitle,
    imageSha, qaStatus, now
  );

  // Sync on-screen visual sightings directly onto the real ribbon panel_key!
  if (syncSightings) {
    db.prepare("DELETE FROM panel_sightings WHERE panel_key = ? AND source = 'scene_extract'").run(panelKey);
    const insSight = db.prepare(`
      INSERT OR REPLACE INTO panel_sightings (
        chapter, chapter_num, panel_key, entity_id, role, state_label, action_note, confidence, source, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 1.0, 'scene_extract', ?)
    `);
    for (const p of people) {
      if (p.entity_id) {
        insSight.run(chapter, chapterNum, panelKey, p.entity_id, 'appears', shotType, objectiveAction.slice(0, 220), now);
      }
    }
    for (const o of objects) {
      if (o.entity_id) {
        insSight.run(chapter, chapterNum, panelKey, o.entity_id, 'prop', o.detail || '', objectiveAction.slice(0, 220), now);
      }
    }
    for (const fx of fxSfx) {
      if (fx.entity_id) {
        insSight.run(chapter, chapterNum, panelKey, fx.entity_id, 'fx', fx.text || '', objectiveAction.slice(0, 220), now);
      }
    }
    if (settingEntityId) {
      insSight.run(chapter, chapterNum, panelKey, settingEntityId, 'setting', settingCue.slice(0, 120), sceneTitle || objectiveAction.slice(0, 180), now);
    }
  }

  // Clear needs_scene_scan mark & advance Stage 4 in panel_pipeline_state (if tables exist)
  try {
    db.prepare("DELETE FROM panel_cleanup_marks WHERE item_key = ? AND mark = 'needs_scene_scan'").run(panelKey);
    const stExists = db.prepare('SELECT panel_key FROM panel_pipeline_state WHERE panel_key = ?').get(panelKey);
    if (stExists) {
      db.prepare(`
        UPDATE panel_pipeline_state
        SET s4_scene = 'PASS', s4_note = ?, s6_wiki = 'STALE', updated_at = ?
        WHERE panel_key = ?
      `).run(qaStatus, now, panelKey);
    } else {
      db.prepare(`
        INSERT INTO panel_pipeline_state (panel_key, chapter, image_sha256, s4_scene, s4_note, updated_at)
        VALUES (?, ?, ?, 'PASS', ?, ?)
      `).run(panelKey, chapter, imageSha, qaStatus, now);
    }
  } catch {
    // panel_pipeline_state absent in minimal test DBs
  }

  appendEvent(db, {
    chapter,
    itemKey: panelKey,
    eventType: 'scene.upserted',
    actor,
    payload: {
      panel_role: panelRole,
      shot_type: shotType,
      setting_entity_id: settingEntityId,
      people_count: people.length,
      objects_count: objects.length,
      qa_status: qaStatus,
    },
  });

  return parseSceneRow(db.prepare('SELECT * FROM panel_scenes WHERE panel_key = ?').get(panelKey));
}

