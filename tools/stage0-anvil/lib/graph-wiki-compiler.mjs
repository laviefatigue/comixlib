/**
 * graph-wiki-compiler.mjs
 *
 * Zero-token deterministic compiler for Subsystem 2: Lensed Story Knowledge Graph.
 * Compiles SQLite tables (entities, entity_aliases, panel_sightings, spoken_lines,
 * entity_refs, graph_edges, chapter_scan_index) into:
 *
 *   <seriesDir>/graph_wiki/
 *     TABLE_OF_CONTENTS.md       (Master TOC — auto-updates on any retroactive resolve/merge!)
 *     GRAPH_INDEX.json           (Machine-readable graph for agents & Story Lineup UI)
 *     People/<Slug>.md           (Canon People pages with refs, sightings, lines, connections)
 *     World/<Slug>.md            (Canon World: locations, kingdoms, factions, houses)
 *     Objects/<Slug>.md          (Canon Objects: weapons, artifacts, techniques)
 *     Unresolved/<ID>.md         (Numbered entities awaiting retroactive name discovery)
 *     Lines/INDEX.md             (Separate Lines/Script Wiki index)
 *     Lines/<ch>_lines.md        (Per-chapter verbatim script with [[wikilinks]])
 *     Lines/by_speaker/<Slug>.md (Per-speaker verbatim dialogue dossier)
 *     Chapters/<ch>.md           (Per-chapter entity + script summary)
 *     refs/<ID>/                 (Local reference image folders — preserved, never deleted)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { appendEvent, setMeta } from './series-db.mjs';
import { compileSceneWiki } from './scene-wiki-compiler.mjs';
import {
  ensureGraphSchema,
  listEntities,
  getGraphSummary,
  relinkLineMentions,
  rebuildGraphEdges,
  parseChapterNum,
} from './story-graph.mjs';

const BUCKET_DIR = {
  people: 'People',
  world: 'World',
  objects: 'Objects',
};

function safeJsonParse(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}

function mdEsc(s) {
  return String(s || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

function entityWikiTarget(ent) {
  if (ent.status === 'resolved' && ent.canonical_slug) {
    return `${BUCKET_DIR[ent.bucket]}/${ent.canonical_slug}`;
  }
  return `Unresolved/${ent.entity_id}`;
}

function wikilink(ent) {
  const target = entityWikiTarget(ent);
  const label = ent.canonical_name ? `${ent.canonical_name} (${ent.entity_id})` : ent.display_name;
  return `[[${target}|${label}]]`;
}

function shortWikilink(ent) {
  const target = entityWikiTarget(ent);
  const label = ent.canonical_name || ent.display_name;
  return `[[${target}|${label}]]`;
}

async function resetCleanDir(dirPath) {
  await fs.rm(dirPath, { recursive: true, force: true });
  await fs.mkdir(dirPath, { recursive: true });
}

async function writeAtomic(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp`;
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, filePath);
}

export async function compileGraphWiki(db, absSeries, { relink = true, actor = 'cli', catalog = null } = {}) {
  ensureGraphSchema(db);
  const t0 = Date.now();

  if (relink) {
    relinkLineMentions(db);
    rebuildGraphEdges(db);
  }

  let seriesName = path.basename(absSeries);
  try {
    const titles = Object.fromEntries(db.prepare("SELECT key, value FROM series_meta WHERE key IN ('series_name', 'title')").all().map(({ key, value }) => [key, value]));
    seriesName = titles.series_name?.trim() || titles.title?.trim() || seriesName;
  } catch { /* Database may predate series_meta. */ }
  const wikiRoot = path.join(absSeries, 'graph_wiki');
  await fs.mkdir(wikiRoot, { recursive: true });

  // Clean ONLY generated markdown dirs; NEVER touch graph_wiki/refs/!
  await Promise.all([
    resetCleanDir(path.join(wikiRoot, 'People')),
    resetCleanDir(path.join(wikiRoot, 'World')),
    resetCleanDir(path.join(wikiRoot, 'Objects')),
    resetCleanDir(path.join(wikiRoot, 'Unresolved')),
    resetCleanDir(path.join(wikiRoot, 'Lines')),
    resetCleanDir(path.join(wikiRoot, 'Chapters')),
  ]);
  await fs.mkdir(path.join(wikiRoot, 'Lines', 'by_speaker'), { recursive: true });

  const activeEntities = listEntities(db, { includeMerged: false });
  const mergedEntities = listEntities(db, { status: 'merged', includeMerged: true });
  const entById = new Map(activeEntities.map((e) => [e.entity_id, e]));

  const allAliases = db.prepare('SELECT entity_id, alias_raw, source FROM entity_aliases ORDER BY alias_raw ASC').all();
  const aliasesByEnt = new Map();
  for (const a of allAliases) {
    const arr = aliasesByEnt.get(a.entity_id) || [];
    arr.push(a.alias_raw);
    aliasesByEnt.set(a.entity_id, arr);
  }

  const allSightings = db.prepare('SELECT * FROM panel_sightings ORDER BY chapter_num ASC, panel_key ASC').all();
  const sightingsByEnt = new Map();
  const sightingsByCh = new Map();
  for (const s of allSightings) {
    const arr = sightingsByEnt.get(s.entity_id) || [];
    arr.push(s);
    sightingsByEnt.set(s.entity_id, arr);

    const cArr = sightingsByCh.get(s.chapter) || [];
    cArr.push(s);
    sightingsByCh.set(s.chapter, cArr);
  }

  // Strictly non-noise story lines ONLY
  const storyLines = db.prepare('SELECT * FROM spoken_lines WHERE is_non_story = 0 ORDER BY chapter_num ASC, panel_key ASC, seq_in_panel ASC').all();
  const noiseCount = db.prepare('SELECT COUNT(*) AS c FROM spoken_lines WHERE is_non_story = 1').get()?.c || 0;

  const linesBySpeaker = new Map();
  const linesMentioning = new Map();
  const linesByCh = new Map();
  for (const l of storyLines) {
    const cArr = linesByCh.get(l.chapter) || [];
    cArr.push(l);
    linesByCh.set(l.chapter, cArr);

    if (l.speaker_entity_id) {
      const sArr = linesBySpeaker.get(l.speaker_entity_id) || [];
      sArr.push(l);
      linesBySpeaker.set(l.speaker_entity_id, sArr);
    }

    const mentioned = safeJsonParse(l.mentioned_entity_ids_json, []);
    for (const mId of mentioned) {
      if (mId === l.speaker_entity_id) continue;
      const mArr = linesMentioning.get(mId) || [];
      mArr.push(l);
      linesMentioning.set(mId, mArr);
    }
  }

  const allRefs = db.prepare('SELECT * FROM entity_refs ORDER BY chapter_num ASC, panel_key ASC').all();
  const refsByEnt = new Map();
  for (const rf of allRefs) {
    const arr = refsByEnt.get(rf.entity_id) || [];
    arr.push(rf);
    refsByEnt.set(rf.entity_id, arr);
  }

  const allEdges = db.prepare('SELECT * FROM graph_edges ORDER BY weight DESC').all();
  const edgesByEnt = new Map();
  for (const ed of allEdges) {
    const sArr = edgesByEnt.get(ed.src_entity_id) || [];
    sArr.push({ ...ed, direction: 'out', other: ed.dst_entity_id });
    edgesByEnt.set(ed.src_entity_id, sArr);

    const dArr = edgesByEnt.get(ed.dst_entity_id) || [];
    dArr.push({ ...ed, direction: 'in', other: ed.src_entity_id });
    edgesByEnt.set(ed.dst_entity_id, dArr);
  }

  const chapters = db.prepare('SELECT * FROM chapter_scan_index ORDER BY chapter_num ASC').all();
  const resolutionEvents = db.prepare(
    "SELECT ts, chapter, item_key, event_type, actor, payload_json FROM events WHERE event_type IN ('graph.entity_resolved', 'graph.entity_merged') ORDER BY id DESC LIMIT 100"
  ).all().map((r) => ({
    ts: r.ts,
    chapter: r.chapter,
    entity_id: r.item_key,
    event_type: r.event_type,
    actor: r.actor,
    payload: safeJsonParse(r.payload_json, {}),
  }));

  let filesWritten = 0;

  // 1. Write each Entity Page (People/, World/, Objects/, or Unresolved/) + refs.json
  for (const ent of activeEntities) {
    const targetRel = entityWikiTarget(ent);
    const mdPath = path.join(wikiRoot, `${targetRel}.md`);
    const aliases = [...new Set(aliasesByEnt.get(ent.entity_id) || [])];
    const sightings = sightingsByEnt.get(ent.entity_id) || [];
    const spoken = linesBySpeaker.get(ent.entity_id) || [];
    const mentionedIn = linesMentioning.get(ent.entity_id) || [];
    const refs = refsByEnt.get(ent.entity_id) || [];
    const edges = edgesByEnt.get(ent.entity_id) || [];

    // Also update local refs/<ENTITY_ID>/refs.json so any agent inspecting the folder has full metadata
    const refsDirAbs = path.join(wikiRoot, 'refs', ent.entity_id);
    await fs.mkdir(refsDirAbs, { recursive: true });
    await writeAtomic(
      path.join(refsDirAbs, 'refs.json'),
      JSON.stringify({
        entity_id: ent.entity_id,
        bucket: ent.bucket,
        status: ent.status,
        canonical_name: ent.canonical_name,
        display_name: ent.display_name,
        first_seen_chapter: ent.first_seen_chapter,
        last_seen_chapter: ent.last_seen_chapter,
        refs,
      }, null, 2)
    );
    filesWritten++;

    const spanStr = ent.first_seen_chapter
      ? (ent.first_seen_chapter === ent.last_seen_chapter ? ent.first_seen_chapter : `${ent.first_seen_chapter} .. ${ent.last_seen_chapter}`)
      : 'unrecorded';

    const stateLabels = [...new Set(sightings.map((s) => s.state_label).filter(Boolean))];
    const lines = [];
    lines.push(`# ${ent.canonical_name || ent.display_name}`);
    lines.push('');
    lines.push(`- **Entity ID:** \`${ent.entity_id}\``);
    lines.push(`- **Bucket:** ${BUCKET_DIR[ent.bucket]}`);
    lines.push(`- **Status:** ${ent.status === 'resolved' ? 'RESOLVED' : 'UNRESOLVED (awaiting retroactive name discovery)'}`);
    lines.push(`- **Chapter Span:** ${spanStr}`);
    if (ent.discovered_in_chapter) {
      lines.push(`- **Name Discovered In:** [[Chapters/${ent.discovered_in_chapter}|${ent.discovered_in_chapter}]]${ent.discovery_evidence ? ` — ${ent.discovery_evidence}` : ''}`);
    }
    if (ent.titles.length) lines.push(`- **Titles:** ${ent.titles.join(', ')}`);
    if (aliases.length) lines.push(`- **Known Aliases:** ${aliases.join(', ')}`);
    if (ent.visual_notes) lines.push(`- **Visual Notes:** ${ent.visual_notes}`);
    if (stateLabels.length) lines.push(`- **Observed States (@k):** ${stateLabels.map((s) => `\`@${s}\``).join(', ')}`);
    lines.push(`- **Reference Folder:** [refs/${ent.entity_id}/](<../refs/${ent.entity_id}/refs.json>) (${refs.length} saved sighting(s))`);
    if (spoken.length) {
      const spSlug = ent.status === 'resolved' && ent.canonical_slug ? ent.canonical_slug : ent.entity_id;
      lines.push(`- **Full Dialogue Dossier:** [[Lines/by_speaker/${spSlug}|Lines Spoken (${spoken.length})]]`);
    }
    lines.push('');

    // Reference Gallery
    lines.push('## Reference Images');
    if (!refs.length) {
      lines.push('_No local reference crops stored yet._');
    } else {
      for (const rf of refs) {
        const relFromEntityMd = `../refs/${ent.entity_id}/${path.basename(rf.ref_file_rel)}`;
        const stTag = rf.state_label ? ` · \`@${rf.state_label}\`` : '';
        lines.push(`- **${rf.chapter}** (\`${rf.panel_key}\`${stTag}): [${path.basename(rf.ref_file_rel)}](<${relFromEntityMd}>)${rf.caption ? ` — ${rf.caption}` : ''}`);
      }
    }
    lines.push('');

    // Visual Appearances (strictly Track A)
    lines.push(`## Visual Appearances (${sightings.length})`);
    if (!sightings.length) {
      lines.push('_No visual sightings logged yet._');
    } else {
      lines.push('| Chapter | Panel | Role | State @k | Action / Sighting |');
      lines.push('| --- | --- | --- | --- | --- |');
      for (const s of sightings) {
        lines.push(`| [[Chapters/${s.chapter}|${s.chapter}]] | \`${s.panel_key}\` | ${s.role} | ${mdEsc(s.state_label || '-')} | ${mdEsc(s.action_note || '-')} |`);
      }
    }
    lines.push('');

    // Verified Verbatim Lines Spoken (strictly Track B where speaker === entity)
    lines.push(`## Verified Verbatim Lines Spoken (${spoken.length})`);
    if (!spoken.length) {
      lines.push('_No attributed spoken lines yet._');
    } else {
      for (const l of spoken) {
        const mIds = safeJsonParse(l.mentioned_entity_ids_json, []);
        const mStr = mIds.length ? ` _(mentions: ${mIds.map((id) => entById.get(id) ? shortWikilink(entById.get(id)) : id).join(', ')})_` : '';
        lines.push(`- **[[Lines/${l.chapter}_lines|${l.chapter}]]** (\`${l.panel_key}\`, line #${l.line_id}): “${mdEsc(l.verbatim_text)}”${mStr}`);
      }
    }
    lines.push('');

    // Mentioned By Others (strictly lines where speaker !== entity)
    lines.push(`## Mentioned By Others (${mentionedIn.length})`);
    if (!mentionedIn.length) {
      lines.push('_Not yet mentioned by name in attributed/indexed lines._');
    } else {
      for (const l of mentionedIn.slice(0, 60)) {
        const spEnt = l.speaker_entity_id ? entById.get(l.speaker_entity_id) : null;
        const spStr = spEnt ? shortWikilink(spEnt) : '_Unattributed speaker_';
        lines.push(`- **[[Lines/${l.chapter}_lines|${l.chapter}]]** (\`${l.panel_key}\`) — ${spStr}: “${mdEsc(l.verbatim_text)}”`);
      }
    }
    lines.push('');

    // Knowledge Graph Connections
    lines.push(`## Knowledge Graph Connections (${edges.length})`);
    if (!edges.length) {
      lines.push('_No graph edges yet._');
    } else {
      for (const ed of edges.slice(0, 30)) {
        const other = entById.get(ed.other);
        const otherLink = other ? wikilink(other) : ed.other;
        const chs = safeJsonParse(ed.chapters_json, []).join(', ');
        lines.push(`- \`${ed.relation}\` (${ed.direction === 'out' ? '→' : '←'} ${ed.weight}×) ${otherLink} _[${chs}]_`);
      }
    }
    lines.push('');

    await writeAtomic(mdPath, lines.join('\n'));
    filesWritten++;
  }

  const qaBadge = (status) => {
    if (status === 'human_verified' || status === 'verified') return '✅ Verified';
    if (status === 'flash_reviewed') return '⚡ Flash';
    if (status === 'suspect') return '⚠️ Suspect OCR';
    return '⬜ Raw OCR';
  };
  const chapterQaBadge = (qa) => {
    if (!qa || !qa.active) return '—';
    if (qa.suspect > 0) return `🔴 ${qa.suspect} Suspect / ${qa.verified} Reviewed`;
    if (qa.verified === qa.active) return '✅ Agency Verified';
    if (qa.verified > 0) return `⚡ ${qa.verified}/${qa.active} Reviewed`;
    return '⬜ Unreviewed Raw OCR';
  };

  // 2. Write Separate LINES WIKI (Lines/<chapter>_lines.md + Lines/by_speaker/<Slug_or_ID>.md + Lines/INDEX.md)
  const summaryForLines = getGraphSummary(db);
  const ocrTotals = summaryForLines.ocr_qa?.totals || { active: storyLines.length, verified: 0, suspect: 0, raw_ocr: storyLines.length, quarantined: noiseCount };
  const linesIndexMd = [
    `# Lines & Script Wiki — ${seriesName.replace(/_/g, ' ')}`,
    '',
    `> Strictly story dialogue and narration. **${noiseCount}** scanlation/promo/OCR-noise line(s) quarantined out of canon.`,
    `> **Agency QA Status:** ${ocrTotals.verified} verified (Sight/Flash/Human) · ${ocrTotals.suspect} suspect OCR · ${ocrTotals.raw_ocr} unreviewed raw OCR.`,
    `> Every speaker and mentioned entity uses live \`[[wikilinks]]\` bound to permanent numeric IDs.`,
    '',
    '## By Chapter',
    '| Chapter | Story Lines | Agency QA | Attributed | Script Page |',
    '| --- | ---: | --- | ---: | --- |',
  ];

  for (const ch of chapters) {
    const chLines = linesByCh.get(ch.chapter) || [];
    const attrCount = chLines.filter((l) => l.speaker_entity_id || l.speaker_confidence === 'narrator').length;
    const chQa = summaryForLines.ocr_qa?.by_chapter?.[ch.chapter] || null;
    linesIndexMd.push(`| [[Chapters/${ch.chapter}|${ch.chapter}]] | ${chLines.length} | ${chapterQaBadge(chQa)} | ${attrCount} | [[Lines/${ch.chapter}_lines|${ch.chapter}_lines]] |`);

    const chMd = [
      `# ${ch.chapter.toUpperCase()} — Verbatim Story Lines`,
      '',
      `- **Chapter Summary:** [[Chapters/${ch.chapter}|${ch.chapter}]]`,
      `- **Story Lines:** ${chLines.length} (${attrCount} speaker-attributed)`,
      `- **Agency QA Status:** ${chapterQaBadge(chQa)}`,
      `- **Quarantined Non-Story Noise Lines:** ${ch.quarantined_noise_lines}`,
      '',
      '| Line # | QA | Panel | Speaker | Verbatim Line | Linked Mentions |',
      '| ---: | --- | --- | --- | --- | --- |',
    ];

    const panelOrderNum = (pk) => {
      const m = String(pk || '').match(/(\d+)\s*$/);
      return m ? Number(m[1]) : 999999;
    };
    const sortedChLines = [...chLines].sort((a, b) =>
      panelOrderNum(a.panel_key) - panelOrderNum(b.panel_key) ||
      (a.seq_in_panel || 0) - (b.seq_in_panel || 0) ||
      a.line_id - b.line_id
    );
    for (const l of sortedChLines) {
      const spEnt = l.speaker_entity_id ? entById.get(l.speaker_entity_id) : null;
      const conf = l.speaker_confidence || 'unknown';
      const spCell = spEnt
        ? (conf === 'inferred' ? `${shortWikilink(spEnt)} _(inferred)_` : shortWikilink(spEnt))
        : (conf === 'narrator' ? '_Narrator_' : (l.speaker_raw ? `_${mdEsc(l.speaker_raw)}_` : '_Unattributed_'));
      const mIds = safeJsonParse(l.mentioned_entity_ids_json, []);
      const mCell = mIds.length
        ? mIds.map((id) => (entById.get(id) ? shortWikilink(entById.get(id)) : id)).join(', ')
        : '—';
      chMd.push(`| ${l.line_id} | ${qaBadge(l.qa_status)} | \`${l.panel_key}\` | ${spCell} | ${mdEsc(l.verbatim_text)} | ${mCell} |`);
    }
    chMd.push('');
    await writeAtomic(path.join(wikiRoot, 'Lines', `${ch.chapter}_lines.md`), chMd.join('\n'));
    filesWritten++;
  }

  linesIndexMd.push('');
  linesIndexMd.push('## By Speaker');
  linesIndexMd.push('| Entity ID | Speaker | Lines | Dossier |');
  linesIndexMd.push('| --- | --- | ---: | --- |');

  for (const [entId, spLines] of linesBySpeaker.entries()) {
    const ent = entById.get(entId);
    if (!ent) continue;
    const spSlug = ent.status === 'resolved' && ent.canonical_slug ? ent.canonical_slug : ent.entity_id;
    linesIndexMd.push(`| \`${ent.entity_id}\` | ${shortWikilink(ent)} | ${spLines.length} | [[Lines/by_speaker/${spSlug}|${spSlug}]] |`);

    const spMd = [
      `# Spoken Lines — ${ent.canonical_name || ent.display_name} (${ent.entity_id})`,
      '',
      `- **Entity Page:** ${wikilink(ent)}`,
      `- **Total Verified Lines:** ${spLines.length}`,
      '',
      '| Line # | Chapter | Panel | Verbatim Line | Mentions |',
      '| ---: | --- | --- | --- | --- |',
    ];
    for (const l of spLines) {
      const mIds = safeJsonParse(l.mentioned_entity_ids_json, []);
      const mCell = mIds.length
        ? mIds.map((id) => (entById.get(id) ? shortWikilink(entById.get(id)) : id)).join(', ')
        : '—';
      spMd.push(`| ${l.line_id} | [[Lines/${l.chapter}_lines|${l.chapter}]] | \`${l.panel_key}\` | ${mdEsc(l.verbatim_text)} | ${mCell} |`);
    }
    spMd.push('');
    await writeAtomic(path.join(wikiRoot, 'Lines', 'by_speaker', `${spSlug}.md`), spMd.join('\n'));
    filesWritten++;
  }
  linesIndexMd.push('');
  await writeAtomic(path.join(wikiRoot, 'Lines', 'INDEX.md'), linesIndexMd.join('\n'));
  filesWritten++;

  // 3. Write Per-Chapter Overview Pages (Chapters/<ch>.md)
  for (const ch of chapters) {
    const chSightings = sightingsByCh.get(ch.chapter) || [];
    const chLines = linesByCh.get(ch.chapter) || [];
    const seenEntIds = [...new Set(chSightings.map((s) => s.entity_id))];
    const spokenEntIds = [...new Set(chLines.map((l) => l.speaker_entity_id).filter(Boolean))];
    const mentionedEntIds = [...new Set(chLines.flatMap((l) => safeJsonParse(l.mentioned_entity_ids_json, [])))];

    const cMd = [
      `# ${ch.chapter.toUpperCase()} — Knowledge Graph Summary`,
      '',
      `- **Chronological Chapter #:** ${ch.chapter_num} (scanned #${ch.scan_order})`,
      `- **Panels Indexed:** ${ch.total_panels}`,
      `- **Story Lines:** [[Lines/${ch.chapter}_lines|${chLines.length} lines]] (${ch.quarantined_noise_lines} scanlation/noise lines quarantined)`,
      '',
      `## Entities Visually Sighted (${seenEntIds.length})`,
      ...(seenEntIds.length
        ? seenEntIds.map((id) => `- ${entById.get(id) ? wikilink(entById.get(id)) : id}`)
        : ['_No visual sightings indexed yet for this chapter._']),
      '',
      `## Speakers Attributed (${spokenEntIds.length})`,
      ...(spokenEntIds.length
        ? spokenEntIds.map((id) => `- ${entById.get(id) ? wikilink(entById.get(id)) : id}`)
        : ['_No speakers attributed yet._']),
      '',
      `## Entities Mentioned in Dialogue (${mentionedEntIds.length})`,
      ...(mentionedEntIds.length
        ? mentionedEntIds.map((id) => `- ${entById.get(id) ? wikilink(entById.get(id)) : id}`)
        : ['_No entity name mentions matched yet._']),
      '',
    ];
    await writeAtomic(path.join(wikiRoot, 'Chapters', `${ch.chapter}.md`), cMd.join('\n'));
    filesWritten++;
  }

  // 4. Write Master TABLE_OF_CONTENTS.md (Tolkien Buckets: People / World / Objects + Unresolved + Lines)
  const summary = getGraphSummary(db);
  const resolvedByBucket = { people: [], world: [], objects: [] };
  const unresolvedList = [];
  for (const ent of activeEntities) {
    if (ent.status === 'resolved') resolvedByBucket[ent.bucket].push(ent);
    else unresolvedList.push(ent);
  }

  function renderBucketTable(list) {
    if (!list.length) return ['_None yet._'];
    const rows = [
      '| ID | Name | Chapter Span | Discovered In | Sightings | Lines | Refs |',
      '| --- | --- | --- | --- | ---: | ---: | ---: |',
    ];
    for (const e of list) {
      const span = e.first_seen_chapter
        ? (e.first_seen_chapter === e.last_seen_chapter ? e.first_seen_chapter : `${e.first_seen_chapter}.. ${e.last_seen_chapter}`)
        : '—';
      const disc = e.discovered_in_chapter || '—';
      const sc = (sightingsByEnt.get(e.entity_id) || []).length;
      const lc = (linesBySpeaker.get(e.entity_id) || []).length;
      const rc = (refsByEnt.get(e.entity_id) || []).length;
      rows.push(`| \`${e.entity_id}\` | ${shortWikilink(e)} | ${span} | ${disc} | ${sc} | ${lc} | ${rc} |`);
    }
    return rows;
  }

  const tocLines = [
    `# Story Knowledge Graph — Table of Contents (${seriesName.replace(/_/g, ' ')})`,
    '',
    `> Auto-compiled deterministically from SQLite (\`comix_events.db\`) in **${Date.now() - t0}ms** (0 LLM tokens).`,
    `> Scanning chapters in any order (e.g. ch115 → ch15) updates every entry and \`[[wikilink]]\` retroactively.`,
    '',
    '## Live Graph Totals',
    `- **People:** ${summary.by_bucket.people} · **World:** ${summary.by_bucket.world} · **Objects:** ${summary.by_bucket.objects}`,
    `- **Resolved:** ${summary.entities_resolved} · **Unresolved (Numbered):** ${summary.entities_unresolved} · **Merged:** ${summary.entities_merged}`,
    `- **Lines Wiki:** [[Lines/INDEX|${summary.story_lines} story lines]] (${summary.attributed_lines} speaker-attributed, ${summary.quarantined_noise_lines} scanlation/noise lines quarantined)`,
    `- **OCR Agency QA:** **${ocrTotals.verified}** verified (${ocrTotals.sight_verified || 0} sight · ${ocrTotals.human_verified || 0} human · ${ocrTotals.flash_reviewed || 0} flash) · **${ocrTotals.suspect}** suspect OCR · **${ocrTotals.raw_ocr}** unreviewed raw OCR`,
    `- **Reference Images:** ${summary.reference_images} · **Visual Sightings:** ${summary.panel_sightings} · **Graph Edges:** ${summary.graph_edges}`,
    '',
    `## People — Named (${resolvedByBucket.people.length} of ${summary.by_bucket.people}; ${unresolvedList.filter((e) => e.bucket === 'people').length} unresolved below)`,
    ...renderBucketTable(resolvedByBucket.people),
    '',
    `## World — Locations, Factions & Houses (${resolvedByBucket.world.length})`,
    ...renderBucketTable(resolvedByBucket.world),
    '',
    `## Objects — Weapons, Artifacts & Techniques (${resolvedByBucket.objects.length})`,
    ...renderBucketTable(resolvedByBucket.objects),
    '',
    `## Unresolved Numbered Entities (${unresolvedList.length})`,
    ...(unresolvedList.length
      ? [
          '_Waiting for retroactive name discovery during backwards/forwards chapter scans:_',
          '',
          '| ID | Bucket | Temporary Handle | Chapter Span | Sightings | Lines | Refs |',
          '| --- | --- | --- | --- | ---: | ---: | ---: |',
          ...unresolvedList.map((e) => {
            const span = e.first_seen_chapter
              ? (e.first_seen_chapter === e.last_seen_chapter ? e.first_seen_chapter : `${e.first_seen_chapter}..${e.last_seen_chapter}`)
              : '—';
            return `| \`${e.entity_id}\` | ${BUCKET_DIR[e.bucket]} | ${shortWikilink(e)} | ${span} | ${(sightingsByEnt.get(e.entity_id) || []).length} | ${(linesBySpeaker.get(e.entity_id) || []).length} | ${(refsByEnt.get(e.entity_id) || []).length} |`;
          }),
        ]
      : ['_All tracked entities are currently resolved._']),
    '',
    `## Chapters Scanned (${chapters.length})`,
    '| Chapter | Scan Order | Panels | Story Lines | Agency OCR QA | Quarantined Noise | Sightings | Script |',
    '| --- | ---: | ---: | ---: | --- | ---: | ---: | --- |',
    ...chapters.map(
      (c) =>
        `| [[Chapters/${c.chapter}|${c.chapter}]] | #${c.scan_order} | ${c.total_panels} | ${c.story_lines} | ${chapterQaBadge(summary.ocr_qa?.by_chapter?.[c.chapter])} | ${c.quarantined_noise_lines} | ${c.sightings_count} | [[Lines/${c.chapter}_lines|Lines]] |`
    ),
    '',
  ];

  if (resolutionEvents.length) {
    tocLines.push('## Retroactive Resolution & Merge Audit Log');
    for (const ev of resolutionEvents.slice(0, 20)) {
      tocLines.push(`- \`${ev.ts.slice(0, 19)}\` **${ev.event_type}** (${ev.entity_id}, ch=${ev.chapter || 'n/a'}): ${JSON.stringify(ev.payload)}`);
    }
    tocLines.push('');
  }

  await writeAtomic(path.join(wikiRoot, 'TABLE_OF_CONTENTS.md'), tocLines.join('\n'));
  filesWritten++;

  // 4b. Write series-root WIKI.md hub (single canonical entry point for the project)
  let orderStatusByCh = new Map();
  try {
    const cvRows = db.prepare('SELECT chapter, order_status FROM chapter_verification').all();
    orderStatusByCh = new Map(cvRows.map((r) => [r.chapter, r.order_status || 'UNCHECKED']));
  } catch {
    // chapter_verification may not exist in standalone graph unit tests
  }
  const rootWikiLines = [
    `# ${seriesName.replace(/_/g, ' ')} — Series Wikilink Hub`,
    '',
    '> **Single Canonical Source:** Auto-compiled deterministically from SQLite (`comix_events.db`).',
    '> Open [[graph_wiki/TABLE_OF_CONTENTS|Master Table of Contents]] or [[graph_wiki/Lines/INDEX|Lines & Script Wiki]] to explore every entity, panel sighting, and verbatim line.',
    '',
    '## Quick Links (Dual-Wiki Architecture)',
    `- **Wiki 1 — Narrative & Dialogue TOC:** [[graph_wiki/TABLE_OF_CONTENTS|TABLE_OF_CONTENTS]] (${summary.entities_resolved} resolved · ${summary.entities_unresolved} unresolved · ${summary.story_lines} lines)`,
    `- **Wiki 1 — Lines & Script Wiki:** [[graph_wiki/Lines/INDEX|Lines/INDEX]] (${summary.attributed_lines} speaker-attributed · ${summary.quarantined_noise_lines} noise quarantined)`,
    `- **Wiki 2 — Objective Scene & Object Atlas:** [[scene_wiki/INDEX|scene_wiki/INDEX]] (strictly non-interpretive visual & object catalog per panel)`,
    `- **Machine Indexes:** \`graph_wiki/GRAPH_INDEX.json\` · \`scene_wiki/SCENE_INDEX.json\``,
    '',
    '## Chapters',
    '| Chapter | Order Gate | Agency OCR QA | Panels | Story Lines | Sightings | Summary | Script |',
    '| --- | --- | --- | ---: | ---: | ---: | --- | --- |',
    ...chapters.map((c) => {
      const ord = orderStatusByCh.get(c.chapter) || 'UNCHECKED';
      const qa = chapterQaBadge(summary.ocr_qa?.by_chapter?.[c.chapter]);
      return `| **${c.chapter}** | \`${ord}\` | ${qa} | ${c.total_panels} | ${c.story_lines} | ${c.sightings_count} | [[graph_wiki/Chapters/${c.chapter}|Chapter]] | [[graph_wiki/Lines/${c.chapter}_lines|Lines]] |`;
    }),
    '',
    '## Key Canon Entities',
    `- **People (${resolvedByBucket.people.length}):** ${resolvedByBucket.people.map((e) => `[[graph_wiki/${entityWikiTarget(e)}|${e.canonical_name}]]`).join(' · ') || '_none_'}`,
    `- **World (${resolvedByBucket.world.length}):** ${resolvedByBucket.world.map((e) => `[[graph_wiki/${entityWikiTarget(e)}|${e.canonical_name}]]`).join(' · ') || '_none_'}`,
    `- **Objects (${resolvedByBucket.objects.length}):** ${resolvedByBucket.objects.map((e) => `[[graph_wiki/${entityWikiTarget(e)}|${e.canonical_name}]]`).join(' · ') || '_none_'}`,
    '',
  ];
  await writeAtomic(path.join(absSeries, 'WIKI.md'), rootWikiLines.join('\n'));
  filesWritten++;

  // 5. Write machine-readable GRAPH_INDEX.json
  const graphIndex = {
    schema: 'comix-story-graph/1.0',
    series: seriesName,
    compiled_at: new Date().toISOString(),
    compile_ms: Date.now() - t0,
    summary,
    nodes: activeEntities.map((e) => ({
      ...e,
      wiki_page: `${entityWikiTarget(e)}.md`,
      aliases: [...new Set(aliasesByEnt.get(e.entity_id) || [])],
      sightings_count: (sightingsByEnt.get(e.entity_id) || []).length,
      lines_spoken_count: (linesBySpeaker.get(e.entity_id) || []).length,
      mentioned_count: (linesMentioning.get(e.entity_id) || []).length,
      refs_count: (refsByEnt.get(e.entity_id) || []).length,
    })),
    merged_redirects: mergedEntities.map((m) => ({
      from_id: m.entity_id,
      into_id: m.merged_into_id,
      handle: m.handle || m.canonical_name,
    })),
    edges: allEdges.map((ed) => ({
      src: ed.src_entity_id,
      dst: ed.dst_entity_id,
      relation: ed.relation,
      weight: ed.weight,
      chapters: safeJsonParse(ed.chapters_json, []),
      sample_panels: safeJsonParse(ed.sample_panels_json, []),
    })),
    unresolved_queue: unresolvedList.map((e) => ({
      entity_id: e.entity_id,
      bucket: e.bucket,
      handle: e.handle,
      first_seen_chapter: e.first_seen_chapter,
      last_seen_chapter: e.last_seen_chapter,
      refs_dir: e.refs_dir,
      sightings_count: (sightingsByEnt.get(e.entity_id) || []).length,
      lines_spoken_count: (linesBySpeaker.get(e.entity_id) || []).length,
    })),
    retroactive_resolutions: resolutionEvents,
  };

  await writeAtomic(path.join(wikiRoot, 'GRAPH_INDEX.json'), JSON.stringify(graphIndex, null, 2));
  filesWritten++;

  try {
    setMeta(db, 'graph_wiki_compiled_at', graphIndex.compiled_at);
  } catch {}

  const sceneWiki = await compileSceneWiki(db, absSeries, { catalog });

  const elapsedMs = Date.now() - t0;
  const ev = appendEvent(db, {
    eventType: 'graph.wiki_compiled',
    actor,
    payload: {
      files_written: filesWritten,
      scene_wiki_files: sceneWiki.files_written,
      compile_ms: elapsedMs,
      entities_total: summary.entities_total,
      unresolved: summary.entities_unresolved,
      story_lines: summary.story_lines,
      quarantined_noise_lines: summary.quarantined_noise_lines,
      scene_covered: sceneWiki.totals.scene_covered,
    },
  });

  return {
    ok: true,
    wiki_root: wikiRoot,
    toc_path: path.join(wikiRoot, 'TABLE_OF_CONTENTS.md'),
    graph_index_path: path.join(wikiRoot, 'GRAPH_INDEX.json'),
    scene_wiki_root: sceneWiki.atlas_root,
    scene_wiki: sceneWiki,
    files_written: filesWritten,
    compile_ms: elapsedMs,
    summary,
    event: ev,
  };
}
