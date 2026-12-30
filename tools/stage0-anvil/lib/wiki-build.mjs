// Deterministic wiki, story guide & POV atlas compiler.
//
//  * Refuses to run unless every requested chapter is VERIFIED_LOCKED / WIKI_PUBLISHED
//    (unless --allow-partial, in which case unverified chapters are visibly stamped
//    UNVERIFIED_EXCLUDED and contribute ZERO data).
//  * Strict taxonomy buckets from canonical_entities.json: characters/, weapons/,
//    locations/, factions/, abilities/, unidentified/, chapters/. Narrator and
//    Offscreen_Voice never become pages anywhere.
//  * Zero duplicate alias pages: every alias resolves to its canonical entity before
//    compilation; alias names are never used as filenames.
//  * Fixes the Mention-vs-Speech-vs-Appearance bug with three strictly separate sections:
//      ## Visual Appearances            <- ONLY track_a_happening.appears_in
//      ## Verified Verbatim Lines Spoken<- ONLY utterances where speaker === entity
//      ## Mentioned By Others           <- ONLY mentioned_entities where speaker !== entity
//  * Emits STORY_GUIDE.json (ordered cross-chapter beat timeline) and POV_ATLAS_INDEX.json
//    (real artist gated panel crops grouped costume_state -> pov_angle -> shot_scale).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { ensureDir, readJsonStrict, removeDirIfExists, toPosix, writeJsonAtomic } from './fs-util.mjs';
import { BUCKETS, bucketFor, isSafeEntityId, isUnidentifiedId, loadEntities } from './entities.mjs';
import { S, getChapter, loadQueue, setChapterState, withQueueLock } from './queue.mjs';

export class WikiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WikiError';
    this.exitCode = 1;
  }
}

const VERIFIED_STATES = new Set([S.VERIFIED_LOCKED, S.WIKI_PUBLISHED]);
const CLASS_LABEL = {
  character: 'Character',
  weapon: 'Weapon',
  location: 'Location',
  faction: 'Faction',
  ability: 'Ability',
  unidentified: 'Unidentified',
};

function quote(s) {
  return `"${String(s).replace(/"/g, "'")}"`;
}

function evRef(a) {
  return `${a.chapter} · ${a.gated_event_id}`;
}

function entityPage(s) {
  const { entity, bucket } = s;
  const cls = CLASS_LABEL[entity.type] ?? 'Unidentified';
  const aliases = entity.aliases ?? [];
  const first = s.appearances[0] ?? null;
  const last = s.appearances[s.appearances.length - 1] ?? null;
  const L = [];

  L.push('---');
  L.push(`entity: ${entity.id}`);
  L.push(`bucket: ${bucket}`);
  L.push(`class: ${entity.type}`);
  L.push(`display_name: ${entity.display_name ?? entity.id}`);
  L.push(`aliases: ${aliases.length ? aliases.join(', ') : 'none'}`);
  L.push(`visual_panels: ${s.appearances.length}`);
  L.push(`verified_lines: ${s.spoken.length}`);
  L.push(`mentions_by_others: ${s.mentioned.length}`);
  L.push(`first_visual_appearance: ${first ? evRef(first) : 'none'}`);
  L.push(`latest_visual_appearance: ${last ? evRef(last) : 'none'}`);
  L.push('---');
  L.push('');
  L.push(`# ${entity.display_name ?? entity.id}`);
  L.push('');
  L.push('## Infobox');
  L.push('');
  L.push('| Field | Value |');
  L.push('| --- | --- |');
  L.push(`| Entity ID | \`${entity.id}\` |`);
  L.push(`| Class | ${cls} |`);
  L.push(`| Aliases | ${aliases.length ? aliases.join(', ') : '_none_'} |`);
  L.push(`| First Visual Appearance | ${first ? evRef(first) : '_none recorded_'} |`);
  L.push(`| Latest Visual Appearance | ${last ? evRef(last) : '_none recorded_'} |`);
  L.push(`| Visual Panels | ${s.appearances.length} |`);
  L.push(`| Verified Verbatim Lines | ${s.spoken.length} |`);
  L.push(`| Mentioned By Others | ${s.mentioned.length} |`);
  L.push('');
  if (aliases.length) {
    L.push(`> Alias resolution: ${aliases.join(', ')} resolve to this canonical page. No alias pages are emitted.`);
    L.push('');
  }

  // 1 — VISUAL APPEARANCES (only from track_a_happening.appears_in)
  L.push('## Visual Appearances');
  L.push('');
  if (!s.appearances.length) {
    L.push('_None recorded in verified chapters._');
  } else {
    L.push(`**First Visual Appearance:** ${evRef(first)}`);
    L.push(`**Latest Visual Appearance:** ${evRef(last)}`);
    L.push('');
    L.push('| Chapter | Gated Event | Real Panel Crop | SHA-256 |');
    L.push('| --- | --- | --- | --- |');
    for (const a of s.appearances) {
      L.push(`| ${a.chapter} | ${a.gated_event_id} | \`${a.panel_image}\` | \`${a.sha256.slice(0, 12)}\` |`);
    }
  }
  L.push('');

  // 2 — VERIFIED VERBATIM LINES SPOKEN (only where utterance.speaker === entity_id)
  L.push('## Verified Verbatim Lines Spoken');
  L.push('');
  if (!s.spoken.length) {
    L.push('_None recorded in verified chapters._');
  } else {
    for (const u of s.spoken) {
      L.push(`- ${evRef(u)} — **${u.delivery}**: ${quote(u.verbatim_text)}`);
    }
  }
  L.push('');

  // 3 — MENTIONED BY OTHERS (only mentioned_entities where speaker !== entity_id)
  L.push('## Mentioned By Others');
  L.push('');
  L.push('_Mentions below are speech-bubble references only: this entity does NOT speak them, and they do NOT count as visual appearances._');
  L.push('');
  if (!s.mentioned.length) {
    L.push('_None recorded in verified chapters._');
  } else {
    for (const m of s.mentioned) {
      L.push(`- **${m.speaker}** — ${evRef(m)} (${m.delivery}): ${quote(m.verbatim_text)}`);
    }
  }
  L.push('');
  return L.join('\n');
}

function chapterPage(ch, led) {
  const L = [];
  L.push('---');
  L.push(`chapter: ${ch}`);
  L.push('status: VERIFIED_LOCKED');
  L.push(`events: ${led.events.length}`);
  L.push('---');
  L.push('');
  L.push(`# ${ch} — verified beat ledger`);
  L.push('');
  L.push(`${led.stats.events} events · ${led.stats.utterances} verified utterances · ${led.stats.visual_appearances} visual appearances · ${led.stats.state_commits} state commits`);
  L.push('');
  L.push('| Gated Event | Source | Visual Action | Lines | Appears In |');
  L.push('| --- | --- | --- | --- | --- |');
  for (const ev of led.events) {
    const action = ev.track_a_happening.literal_action.length > 110
      ? `${ev.track_a_happening.literal_action.slice(0, 107)}...`
      : ev.track_a_happening.literal_action;
    const speakers = new Set(ev.track_b_said.utterances.map((u) => u.speaker));
    L.push(`| ${ev.gated_event_id} | ${ev.source_hard_id} | ${action.replace(/\|/g, '/')} | ${speakers.size ? [...speakers].join(', ') : '—'} | ${ev.track_a_happening.appears_in.join(', ') || '—'} |`);
  }
  L.push('');
  return L.join('\n');
}

function excludedChapterPage(ch, queueState) {
  return [
    '---',
    `chapter: ${ch}`,
    'status: UNVERIFIED_EXCLUDED',
    `queue_state: ${queueState}`,
    '---',
    '',
    `# ${ch}`,
    '',
    '> **UNVERIFIED_EXCLUDED** — this chapter was NOT VERIFIED_LOCKED when the wiki was built.',
    '> Its events are deliberately absent from STORY_GUIDE.json, POV_ATLAS_INDEX.json and every entity page.',
    '> Run merge-validate until it locks, then rebuild the wiki to include it.',
    '',
  ].join('\n');
}

function indexPage(entities, subjects, included, excluded) {
  const L = [];
  L.push(`# Stage 0 Anvil — Canon Wiki v2`);
  L.push('');
  L.push(`Series: ${entities.series ?? '_unknown_'}`);
  L.push('');
  L.push('## Taxonomy buckets');
  L.push('');
  for (const bucket of BUCKETS.slice(0, -1)) {
    const pages = subjects.filter((s) => s.bucket === bucket);
    L.push(`### ${bucket}/ (${pages.length})`);
    L.push('');
    if (!pages.length) {
      L.push('_empty_');
    } else {
      for (const p of pages) L.push(`- [${p.id}](${bucket}/${p.id}.md)`);
    }
    L.push('');
  }
  L.push('## Chapters');
  L.push('');
  for (const ch of included) L.push(`- [${ch}](chapters/${ch}.md) — VERIFIED_LOCKED`);
  for (const e of excluded) L.push(`- ${e.chapter} — **UNVERIFIED_EXCLUDED** (queue state: ${e.queue_state})`);
  L.push('');
  L.push('## Machine-readable artifacts');
  L.push('');
  L.push('- [STORY_GUIDE.json](STORY_GUIDE.json) — ordered cross-chapter beat timeline');
  L.push('- [POV_ATLAS_INDEX.json](POV_ATLAS_INDEX.json) — real-crop POV references per character');
  L.push('- [build_report.json](build_report.json) — build provenance');
  L.push('');
  return L.join('\n');
}

export async function runWikiBuild({ outDir, entitiesPath, chapters, allowPartial = false }) {
  if (!Array.isArray(chapters) || chapters.length === 0) {
    throw new WikiError('wiki-build needs --chapters ch115,ch116,...');
  }
  const requestedChapters = [...new Set(chapters)]; // duplicate chapter args deduped, order preserved
  return withQueueLock(outDir, async (lock) => {
  const queue = await loadQueue(outDir);
  const included = [];
  const excluded = [];
  for (const ch of requestedChapters) {
    const st = getChapter(queue, ch);
    if (VERIFIED_STATES.has(st.state)) {
      included.push(ch);
    } else if (allowPartial) {
      excluded.push({ chapter: ch, queue_state: st.state });
    } else {
      throw new WikiError(
        `refusing wiki-build: chapter ${ch} is ${st.state}, not VERIFIED_LOCKED. Re-run merge-validate, or pass --allow-partial to exclude it visibly.`,
      );
    }
  }

  const entities = await loadEntities(entitiesPath);
  const ledgers = new Map();
  for (const ch of included) {
    const p = path.join(outDir, 'chapters', ch, 'chapter_verified_ledger.json');
    if (!fs.existsSync(p)) {
      throw new WikiError(`chapter ${ch} is ${getChapter(queue, ch).state} but chapter_verified_ledger.json is missing — ledger integrity failure, refusing to compile`);
    }
    const led = readJsonStrict(p);
    if (led.hard_errors !== 0 || !Array.isArray(led.events)) {
      throw new WikiError(`chapter ${ch} ledger is not a clean verified ledger — refusing to compile`);
    }
    ledgers.set(ch, led);
  }

  // ---- Aggregate observations with strict Mention/Speech/Appearance separation ----
  const obs = new Map();
  const ensureObs = (id) => {
    if (!obs.has(id)) obs.set(id, { appearances: [], spoken: [], mentioned: [] });
    return obs.get(id);
  };
  const isPageSubject = (id) => {
    const r = entities.resolve(id);
    return !!r && r.special !== 'narrator' && r.special !== 'offscreen';
  };
  for (const ch of included) {
    for (const ev of ledgers.get(ch).events) {
      for (const a of ev.track_a_happening.appears_in) {
        if (isPageSubject(a)) ensureObs(a).appearances.push({ chapter: ch, gated_event_id: ev.gated_event_id, panel_image: ev.panel_image, sha256: ev.sha256 });
      }
      for (const u of ev.track_b_said.utterances) {
        if (isPageSubject(u.speaker)) {
          ensureObs(u.speaker).spoken.push({ chapter: ch, gated_event_id: ev.gated_event_id, delivery: u.delivery, verbatim_text: u.verbatim_text });
        }
        for (const m of u.mentioned_entities ?? []) {
          if (m === u.speaker) continue; // Mentioned By Others only
          if (isPageSubject(m)) {
            ensureObs(m).mentioned.push({ chapter: ch, gated_event_id: ev.gated_event_id, speaker: u.speaker, delivery: u.delivery, verbatim_text: u.verbatim_text });
          }
        }
      }
    }
  }

  // ---- Page subjects: every canonical diegetic entity + observed Unidentified_* ----
  const subjects = [];
  for (const [id, entity] of entities.byId) {
    const bucket = bucketFor(entity);
    if (bucket === null) continue; // non_diegetic typed entities are never written
    subjects.push({ id, entity, bucket, ...ensureObs(id) });
  }
  for (const [id, o] of obs) {
    if (entities.byId.has(id)) continue;
    if (isUnidentifiedId(id) && isSafeEntityId(id)) { // belt-and-braces: ids become filenames
      subjects.push({ id, entity: { id, type: 'unidentified', display_name: id.replace(/_/g, ' ') }, bucket: 'unidentified', ...o });
    }
  }
  subjects.sort((a, b) => (a.bucket === b.bucket ? (a.id < b.id ? -1 : 1) : (a.bucket < b.bucket ? -1 : 1)));

  // ---- STORY_GUIDE.json: ordered cross-chapter beat timeline ----
  const timeline = [];
  for (const ch of included) {
    for (const ev of ledgers.get(ch).events) {
      timeline.push({
        chapter: ch,
        gated_event_id: ev.gated_event_id,
        source_hard_id: ev.source_hard_id,
        panel_image: ev.panel_image,
        sha256: ev.sha256,
        width_px: ev.width_px,
        height_px: ev.height_px,
        visual_action: {
          status: ev.track_a_happening.status,
          literal_action: ev.track_a_happening.literal_action,
          appears_in: ev.track_a_happening.appears_in,
        },
        state_commits: ev.track_a_happening.state_commits,
        dialogue: ev.track_b_said.utterances.map((u) => ({
          speaker: u.speaker,
          delivery: u.delivery,
          verbatim_text: u.verbatim_text,
          mentioned_entities: u.mentioned_entities,
        })),
        pov_appearances: ev.track_a_happening.pov_appearances,
      });
    }
  }
  const storyGuide = {
    schema: 'story-guide/1',
    series: entities.series,
    chapters_included: [...included],
    chapters_excluded: excluded.map((e) => ({ chapter: e.chapter, status: 'UNVERIFIED_EXCLUDED', queue_state: e.queue_state })),
    beat_count: timeline.length,
    timeline,
  };

  // ---- POV_ATLAS_INDEX.json: real artist crops, costume_state -> pov_angle -> shot_scale ----
  const atlas = {};
  let povEntries = 0;
  for (const ch of included) {
    for (const ev of ledgers.get(ch).events) {
      for (const p of ev.track_a_happening.pov_appearances) {
        const node = (atlas[p.entity_id] ??= { costume_states: {} });
        const cs = (node.costume_states[p.costume_state] ??= { pov_angles: {} });
        const ang = (cs.pov_angles[p.pov_angle] ??= { shot_scales: {} });
        const sc = (ang.shot_scales[p.shot_scale] ??= []);
        sc.push({ chapter: ch, gated_event_id: ev.gated_event_id, panel_image: ev.panel_image, action_or_expression: p.action_or_expression });
        povEntries += 1;
      }
    }
  }
  const povAtlas = {
    schema: 'pov-atlas/1',
    note: 'Real artist gated panel crops only — zero AI-redrawn cards. panel_image paths are relative to the anvil out dir.',
    chapters_included: [...included],
    characters: atlas,
  };

  // ---- Emit wiki_v2 (deterministic full regeneration) ----
  const wikiDir = path.join(outDir, 'wiki_v2');
  await removeDirIfExists(wikiDir);
  await ensureDir(wikiDir);
  for (const s of subjects) {
    await ensureDir(path.join(wikiDir, s.bucket));
    await fsp.writeFile(path.join(wikiDir, s.bucket, `${s.id}.md`), entityPage(s), 'utf8');
  }
  await ensureDir(path.join(wikiDir, 'chapters'));
  for (const ch of included) {
    await fsp.writeFile(path.join(wikiDir, 'chapters', `${ch}.md`), chapterPage(ch, ledgers.get(ch)), 'utf8');
  }
  for (const e of excluded) {
    await fsp.writeFile(path.join(wikiDir, 'chapters', `${e.chapter}.md`), excludedChapterPage(e.chapter, e.queue_state), 'utf8');
  }
  await writeJsonAtomic(path.join(wikiDir, 'STORY_GUIDE.json'), storyGuide);
  await writeJsonAtomic(path.join(wikiDir, 'POV_ATLAS_INDEX.json'), povAtlas);
  const buildReport = {
    schema: 'wiki-build-report/1',
    series: entities.series,
    entities_source: toPosix(String(entitiesPath)),
    chapters_requested: requestedChapters,
    chapters_included: [...included],
    chapters_excluded: excluded.map((e) => ({ chapter: e.chapter, status: 'UNVERIFIED_EXCLUDED', queue_state: e.queue_state })),
    counts: {
      entity_pages: subjects.length,
      chapter_pages: included.length + excluded.length,
      story_guide_beats: timeline.length,
      pov_entries: povEntries,
    },
    taxonomy_buckets: BUCKETS,
  };
  await writeJsonAtomic(path.join(wikiDir, 'build_report.json'), buildReport);
  await fsp.writeFile(path.join(wikiDir, 'index.md'), indexPage(entities, subjects, included, excluded), 'utf8');

  // ---- Advance queue: included chapters are now WIKI_PUBLISHED ----
  for (const ch of included) {
    if (getChapter(await loadQueue(outDir), ch).state === S.VERIFIED_LOCKED) {
      await setChapterState(outDir, ch, S.WIKI_PUBLISHED, {
        reason: 'wiki_v2 published (STORY_GUIDE + POV_ATLAS_INDEX compiled)',
        lock,
      });
    }
  }

  return { wikiDir, included, excluded, storyGuide, povAtlas, subjects: subjects.length, buildReport };
  });
}
