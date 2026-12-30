#!/usr/bin/env node
/**
 * comix-graph.mjs — Standalone CLI for Subsystem 2: Lensed Story Knowledge Graph & Retroactive Wiki Compiler.
 *
 * Commands:
 *   ingest          [--series-dir <dir>] [--chapter ch115 | --chapters ch115,ch116,...] [--no-refs] [--compile]
 *   mint            --bucket <people|world|objects> [--name "<Canon Name>" | --handle "<Visual Handle>"]
 *                   [--chapter ch115] [--note "<visual notes>"] [--titles "T1,T2"] [--aliases "A1,A2"]
 *   cite            --id <P0001|name> --chapter <ch> --panel <panel_key> [--role appears|mentioned]
 *                   [--state-label "<@k>"] [--note "<action>"] [--ref-image <rel_path>]
 *   add-line        --chapter <ch> --panel <panel_key> --text "<verbatim>" [--speaker <P0001|name>] [--seq 1]
 *   attribute-line  --line-id <N> --speaker <P0001|name>
 *   resolve         --id <P0014> --name "<Discovered Canon Name>" [--chapter ch15] [--evidence "<panel/quote>"]
 *                   [--titles "T1,T2"] [--aliases "A1,A2"] [--compile]
 *   merge           --from <P0014> --into <P0003> [--chapter ch15] [--evidence "<reason>"] [--compile]
 *   compile         [--series-dir <dir>] [--json]
 *   status          [--series-dir <dir>] [--json]
 *   unresolved      [--series-dir <dir>] [--json]
 *   query           --id <P0001|name> [--series-dir <dir>] [--json]
 *   lines           [--chapter <ch>] [--speaker <P0001|name>] [--limit 50] [--json]
 */

import path from 'node:path';
import { openSeriesDb } from './lib/series-db.mjs';
import { discoverChapters } from './lib/story-lineup-data.mjs';
import {
  ensureGraphSchema,
  ingestChapterIntoGraph,
  mintEntity,
  recordSighting,
  addEntityReferenceImage,
  recordSpokenLine,
  attributeLineSpeaker,
  resolveEntity,
  mergeEntities,
  findEntityByAliasOrId,
  listEntities,
  getGraphSummary,
  auditSpokenLines,
  updateSpokenLine,
  addSpokenLine,
  getOcrQaSummary,
  getOcrReviewDiffs,
} from './lib/story-graph.mjs';
import { compileGraphWiki } from './lib/graph-wiki-compiler.mjs';

function parseArgs(argv) {
  const cmd = argv[0];
  const flags = {
    seriesDir: 'library/The_Regressed_Merc_Has_A_Plan',
    chapter: null,
    chapters: null,
    bucket: 'people',
    id: null,
    from: null,
    into: null,
    name: null,
    handle: '',
    panel: null,
    role: 'appears',
    stateLabel: '',
    note: '',
    evidence: '',
    refImage: null,
    text: null,
    speaker: null,
    lineId: null,
    seq: 1,
    titles: [],
    aliases: [],
    copyRefs: true,
    compile: false,
    patch: null,
    quarantine: false,
    qaStatus: 'human_verified',
    errorTags: [],
    actor: 'cli',
    limit: 50,
    json: false,
  };

  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--series-dir' && argv[i + 1]) flags.seriesDir = argv[++i];
    else if (a === '--chapter' && argv[i + 1]) flags.chapter = argv[++i];
    else if (a === '--chapters' && argv[i + 1]) flags.chapters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--bucket' && argv[i + 1]) flags.bucket = argv[++i];
    else if (a === '--id' && argv[i + 1]) flags.id = argv[++i];
    else if (a === '--from' && argv[i + 1]) flags.from = argv[++i];
    else if (a === '--into' && argv[i + 1]) flags.into = argv[++i];
    else if (a === '--name' && argv[i + 1]) flags.name = argv[++i];
    else if (a === '--handle' && argv[i + 1]) flags.handle = argv[++i];
    else if (a === '--panel' && argv[i + 1]) flags.panel = argv[++i];
    else if (a === '--role' && argv[i + 1]) flags.role = argv[++i];
    else if (a === '--state-label' && argv[i + 1]) flags.stateLabel = argv[++i];
    else if (a === '--note' && argv[i + 1]) flags.note = argv[++i];
    else if (a === '--evidence' && argv[i + 1]) flags.evidence = argv[++i];
    else if (a === '--ref-image' && argv[i + 1]) flags.refImage = argv[++i];
    else if (a === '--text' && argv[i + 1]) flags.text = argv[++i];
    else if (a === '--speaker' && argv[i + 1]) flags.speaker = argv[++i];
    else if (a === '--line-id' && argv[i + 1]) flags.lineId = Number(argv[++i]);
    else if (a === '--seq' && argv[i + 1]) flags.seq = Number(argv[++i]);
    else if (a === '--titles' && argv[i + 1]) flags.titles = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--aliases' && argv[i + 1]) flags.aliases = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--no-refs') flags.copyRefs = false;
    else if (a === '--compile') flags.compile = true;
    else if (a === '--patch' && argv[i + 1]) flags.patch = argv[++i];
    else if (a === '--quarantine') flags.quarantine = true;
    else if (a === '--qa-status' && argv[i + 1]) flags.qaStatus = argv[++i];
    else if (a === '--error-tags' && argv[i + 1]) flags.errorTags = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--actor' && argv[i + 1]) flags.actor = argv[++i];
    else if (a === '--limit' && argv[i + 1]) flags.limit = Number(argv[++i]);
    else if (a === '--json') flags.json = true;
  }
  return { cmd, flags };
}

const { cmd, flags } = parseArgs(process.argv.slice(2));
if (!cmd || cmd === '--help' || cmd === '-h') {
  console.log(`comix-graph — Lensed Story Knowledge Graph & Retroactive Wiki Compiler

Usage:
  node tools/stage0-anvil/comix-graph.mjs <command> [options]

Commands:
  ingest          Ingest chapter ledgers into SQLite graph (Tolkien P/W/O IDs + noise quarantine)
  mint            Create a new numbered entity (resolved or unresolved) with local refs/ folder
  cite            Record a panel sighting (and optional ref image) for an entity
  add-line        Add a verbatim spoken line (auto-quarantines scanlation noise)
  attribute-line  Attribute an existing spoken line to a numbered entity ID
  resolve         Retroactively name an unresolved entity (updates all chapters & TOC on compile)
  merge           Retroactively merge duplicate numbered entities (rolls up refs, sightings, lines)
  compile         Zero-token compile of graph_wiki/ (TOC, People/World/Objects, separate Lines Wiki)
  status          Show SQLite Knowledge Graph summary
  unresolved      List all numbered unresolved entities awaiting name discovery
  query           Inspect a single entity by ID or alias
  lines           Inspect verbatim story lines (by chapter or speaker)
`);
  process.exit(0);
}

const absSeries = path.resolve(flags.seriesDir);
const { db } = openSeriesDb(absSeries);
ensureGraphSchema(db);

try {
  if (cmd === 'ingest') {
    const requested = flags.chapter ? [flags.chapter] : flags.chapters;
    const chList = await discoverChapters(absSeries, requested);
    const results = [];
    for (const ch of chList) {
      results.push(await ingestChapterIntoGraph(db, absSeries, ch, { copyRefs: flags.copyRefs, actor: flags.actor }));
    }
    let compiled = null;
    if (flags.compile) {
      compiled = await compileGraphWiki(db, absSeries, { relink: false, actor: flags.actor });
    }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, ingested: results, compiled }, null, 2));
    } else {
      console.log('CHAPTER | PANELS | STORY_LINES | QUAR_NOISE | SIGHTINGS | EDGES');
      for (const r of results) {
        console.log(
          `${r.chapter.padEnd(7)} | ${String(r.total_panels).padStart(6)} | ${String(r.story_lines).padStart(11)} | ${String(r.quarantined_noise_lines).padStart(10)} | ${String(r.sightings).padStart(9)} | ${String(r.edges).padStart(5)}`
        );
      }
      if (compiled) {
        console.log(`\nCompiled graph_wiki/ (${compiled.files_written} files in ${compiled.compile_ms}ms) -> ${compiled.toc_path}`);
      }
    }
  } else if (cmd === 'mint') {
    const res = await mintEntity(db, absSeries, {
      bucket: flags.bucket,
      canonicalName: flags.name,
      handle: flags.handle,
      chapter: flags.chapter,
      titles: flags.titles,
      aliases: flags.aliases,
      visualNotes: flags.note,
      evidence: flags.evidence,
      actor: flags.actor,
    });
    if (flags.compile) await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === 'cite') {
    const ent = findEntityByAliasOrId(db, flags.id);
    if (!ent) throw new Error(`Entity not found: ${flags.id}`);
    if (!flags.chapter || !flags.panel) throw new Error('Specify --chapter and --panel');
    const out = recordSighting(db, {
      chapter: flags.chapter,
      panelKey: flags.panel,
      entityId: ent.entity_id,
      role: flags.role,
      stateLabel: flags.stateLabel,
      actionNote: flags.note,
      refImageRel: flags.refImage,
      source: flags.actor,
    });
    let refRes = null;
    if (flags.refImage) {
      refRes = await addEntityReferenceImage(db, absSeries, {
        entityId: ent.entity_id,
        chapter: flags.chapter,
        panelKey: flags.panel,
        sourceRel: flags.refImage,
        stateLabel: flags.stateLabel,
        caption: flags.note,
        actor: flags.actor,
      });
    }
    if (flags.compile) await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify({ ...out, ref: refRes }, null, 2));
  } else if (cmd === 'add-line') {
    if (!flags.chapter || !flags.panel || !flags.text) throw new Error('Specify --chapter, --panel, and --text');
    const sp = flags.speaker ? findEntityByAliasOrId(db, flags.speaker) : null;
    const out = recordSpokenLine(db, {
      chapter: flags.chapter,
      panelKey: flags.panel,
      seqInPanel: flags.seq,
      speakerEntityId: sp?.entity_id || null,
      speakerRaw: flags.speaker,
      verbatimText: flags.text,
      source: flags.actor,
    });
    if (flags.compile) await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'attribute-line') {
    if (!flags.lineId || !flags.speaker) throw new Error('Specify --line-id and --speaker');
    const out = attributeLineSpeaker(db, { lineId: flags.lineId, speakerQuery: flags.speaker, actor: flags.actor });
    if (flags.compile) await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'resolve') {
    if (!flags.id || !flags.name) throw new Error('Specify --id and --name');
    const out = resolveEntity(db, {
      entityId: flags.id,
      canonicalName: flags.name,
      chapter: flags.chapter,
      evidence: flags.evidence,
      titles: flags.titles,
      aliases: flags.aliases,
      visualNotes: flags.note || null,
      actor: flags.actor,
    });
    let compiled = null;
    if (flags.compile) compiled = await compileGraphWiki(db, absSeries, { relink: false, actor: flags.actor });
    console.log(JSON.stringify({ ...out, compiled }, null, 2));
  } else if (cmd === 'merge') {
    if (!flags.from || !flags.into) throw new Error('Specify --from and --into');
    const out = await mergeEntities(db, absSeries, {
      fromId: flags.from,
      intoId: flags.into,
      chapter: flags.chapter,
      evidence: flags.evidence,
      actor: flags.actor,
    });
    let compiled = null;
    if (flags.compile) compiled = await compileGraphWiki(db, absSeries, { relink: false, actor: flags.actor });
    console.log(JSON.stringify({ ...out, compiled }, null, 2));
  } else if (cmd === 'compile') {
    const out = await compileGraphWiki(db, absSeries, { actor: flags.actor });
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`Compiled graph_wiki/ in ${out.compile_ms}ms (${out.files_written} files, 0 LLM tokens)`);
      console.log(`  TOC:        ${out.toc_path}`);
      console.log(`  Graph JSON: ${out.graph_index_path}`);
      console.log(`  Entities:   ${out.summary.entities_total} (${out.summary.by_bucket.people} People, ${out.summary.by_bucket.world} World, ${out.summary.by_bucket.objects} Objects; ${out.summary.entities_unresolved} unresolved)`);
      console.log(`  Lines Wiki: ${out.summary.story_lines} story lines (${out.summary.quarantined_noise_lines} scanlation/noise quarantined)`);
    }
  } else if (cmd === 'status') {
    const s = getGraphSummary(db);
    console.log(JSON.stringify(s, null, 2));
  } else if (cmd === 'unresolved') {
    const list = listEntities(db, { status: 'unresolved' });
    if (flags.json) {
      console.log(JSON.stringify(list, null, 2));
    } else if (!list.length) {
      console.log('No unresolved numbered entities.');
    } else {
      console.log('ID     | BUCKET  | HANDLE               | SPAN           | REFS_DIR');
      for (const e of list) {
        const span = e.first_seen_chapter ? `${e.first_seen_chapter}..${e.last_seen_chapter}` : '-';
        console.log(`${e.entity_id.padEnd(6)} | ${e.bucket.padEnd(7)} | ${(e.handle || '-').padEnd(20)} | ${span.padEnd(14)} | ${e.refs_dir}`);
      }
    }
  } else if (cmd === 'query') {
    const ent = findEntityByAliasOrId(db, flags.id);
    if (!ent) throw new Error(`Entity not found: ${flags.id}`);
    const sightings = db.prepare('SELECT * FROM panel_sightings WHERE entity_id = ? ORDER BY chapter_num ASC').all(ent.entity_id);
    const spoken = db.prepare('SELECT * FROM spoken_lines WHERE speaker_entity_id = ? AND is_non_story = 0 ORDER BY chapter_num ASC').all(ent.entity_id);
    const refs = db.prepare('SELECT * FROM entity_refs WHERE entity_id = ? ORDER BY chapter_num ASC').all(ent.entity_id);
    const aliases = db.prepare('SELECT alias_raw FROM entity_aliases WHERE entity_id = ?').all(ent.entity_id).map((r) => r.alias_raw);
    console.log(JSON.stringify({ entity: ent, aliases, refs, sightings, spoken_lines: spoken }, null, 2));
  } else if (cmd === 'lines') {
    const clauses = ['is_non_story = 0'];
    const params = [];
    if (flags.chapter) { clauses.push('chapter = ?'); params.push(flags.chapter); }
    if (flags.speaker) {
      const sp = findEntityByAliasOrId(db, flags.speaker);
      if (!sp) throw new Error(`Speaker not found: ${flags.speaker}`);
      clauses.push('speaker_entity_id = ?');
      params.push(sp.entity_id);
    }
    const rows = db.prepare(`SELECT * FROM spoken_lines WHERE ${clauses.join(' AND ')} ORDER BY chapter_num ASC, panel_key ASC, seq_in_panel ASC LIMIT ?`).all(...params, flags.limit);
    console.log(JSON.stringify(rows, null, 2));
  } else if (cmd === 'audit-lines') {
    const res = auditSpokenLines(db, { chapter: flags.chapter, actor: flags.actor });
    let compiled = null;
    if (flags.compile) compiled = await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify({ ...res, compiled }, null, 2));
  } else if (cmd === 'update-line') {
    if (!flags.lineId) throw new Error('--line-id is required');
    const res = updateSpokenLine(db, {
      lineId: flags.lineId,
      verbatimText: flags.text !== null ? flags.text : undefined,
      isNonStory: flags.quarantine ? true : undefined,
      noiseReason: flags.quarantine ? (flags.note || 'librarian_quarantined') : '',
      speakerQuery: flags.speaker !== null ? flags.speaker : undefined,
      qaStatus: flags.qaStatus,
      errorTags: flags.errorTags,
      note: flags.note,
      actor: flags.actor,
    });
    let compiled = null;
    if (flags.compile) compiled = await compileGraphWiki(db, absSeries, { actor: flags.actor });
    console.log(JSON.stringify({ ...res, compiled }, null, 2));
  } else if (cmd === 'ocr-diffs') {
    const summary = getOcrQaSummary(db);
    const diffs = getOcrReviewDiffs(db, { chapter: flags.chapter, limit: flags.limit });
    console.log(JSON.stringify({ summary, diffs }, null, 2));
  } else if (cmd === 'apply-ocr-patch') {
    if (!flags.patch) throw new Error('--patch <json_path> is required');
    const fs = await import('node:fs/promises');
    const raw = JSON.parse(await fs.readFile(path.resolve(flags.patch), 'utf8'));
    const actor = flags.actor === 'cli' ? 'flash_librarian' : flags.actor;
    let corrected = 0, quarantined = 0, confirmed = 0, added = 0, skipped = 0;
    for (const u of raw.updates || []) {
      const lineId = Number(u.line_id);
      if (!lineId) { skipped++; continue; }
      try {
        if (u.action === 'quarantine') {
          updateSpokenLine(db, {
            lineId,
            isNonStory: true,
            noiseReason: u.reason || 'flash_librarian_quarantined',
            qaStatus: 'quarantined',
            errorTags: u.error_tags || [],
            note: u.note || '',
            actor,
          });
          quarantined++;
        } else if (u.action === 'correct') {
          updateSpokenLine(db, {
            lineId,
            verbatimText: u.verified_text,
            isNonStory: false,
            qaStatus: 'flash_reviewed',
            errorTags: u.error_tags || [],
            note: u.note || '',
            actor,
          });
          corrected++;
        } else if (u.action === 'confirm') {
          updateSpokenLine(db, {
            lineId,
            isNonStory: false,
            qaStatus: 'flash_reviewed',
            errorTags: u.error_tags || [],
            note: u.note || 'Confirmed verbatim by visual review',
            actor,
          });
          confirmed++;
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
    }
    for (const a of raw.added_lines || []) {
      const txt = String(a.verbatim_text || '').trim();
      if (!txt || /^[.!?…\s]+$/.test(txt) || !a.panel_key) { skipped++; continue; }
      const ch = a.chapter || (String(a.panel_key).match(/ch\d+/i)?.[0] || '');
      if (!ch) { skipped++; continue; }
      addSpokenLine(db, {
        chapter: ch,
        panelKey: a.panel_key,
        verbatimText: txt,
        qaStatus: 'flash_reviewed',
        note: a.note || 'Missed speech bubble added by visual review',
        actor,
      });
      added++;
    }
    let compiled = null;
    if (flags.compile) compiled = await compileGraphWiki(db, absSeries, { actor });
    console.log(JSON.stringify({ ok: true, batch: raw.batch || flags.patch, corrected, quarantined, confirmed, added, skipped, compiled }, null, 2));
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
} finally {
  db.close();
}
