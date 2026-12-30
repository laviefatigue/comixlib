#!/usr/bin/env node
/**
 * comix-ocr-librarian.mjs
 *
 * Series-wide 3-Tier Agency OCR QA worker for ComixLibrary:
 *   Tier 1 (Mechanical, $0):   Sharpened auditSpokenLines() across all chapters in the collection.
 *   Tier 2 (Text Triage):      Ultra-cheap text-only LLM pass over raw_ocr lines (~1.5k tok/ch)
 *                              to catch silent semantic/all-caps typos (e.g. "PO" for "DO", "WAS BEEN").
 *   Tier 3 (Targeted Vision):  Direct stateless Gemini Vision API calls (8 panels/request, no agent loop)
 *                              ONLY on panels flagged by Tier 1 or Tier 2, plus deterministic patch import.
 *
 * Commands:
 *   plan          --series-dir <dir> [--chapters ch1,ch2] [--out-dir <dir>] [--chunk-size 12] [--include-raw]
 *   run           --series-dir <dir> [--chapters ch1,ch2] [--model gemini-2.5-flash-lite] [--chunk-size 8] [--compile]
 *   apply-dir     --series-dir <dir> --patches-dir <dir> [--actor <name>] [--compile]
 *   confirm-clean --series-dir <dir> --line-ids 1,2,3 [--actor tier2_text_triage] [--compile]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { openSeriesDb } from './lib/series-db.mjs';
import {
  ensureGraphSchema,
  auditSpokenLines,
  updateSpokenLine,
  addSpokenLine,
  getOcrQaSummary,
  setPanelBubbleQa,
} from './lib/story-graph.mjs';
import { upsertItemState } from './lib/series-db.mjs';
import { compileGraphWiki } from './lib/graph-wiki-compiler.mjs';
import { buildSeriesCatalog } from './lib/story-lineup-data.mjs';

function parseArgs(argv) {
  const cmd = argv[2] || 'plan';
  const flags = {
    seriesDir: null,
    chapters: null,
    outDir: null,
    patchesDir: null,
    lineIds: [],
    chunkSize: 12,
    includeRaw: false,
    model: process.env.COMIX_OCR_MODEL || 'gemini-2.5-flash-lite',
    actor: 'comix_ocr_librarian',
    compile: true,
    noCompile: false,
  };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--series-dir' && argv[i + 1]) flags.seriesDir = argv[++i];
    else if (a === '--chapters' && argv[i + 1]) flags.chapters = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--out-dir' && argv[i + 1]) flags.outDir = argv[++i];
    else if (a === '--patches-dir' && argv[i + 1]) flags.patchesDir = argv[++i];
    else if (a === '--line-ids' && argv[i + 1]) flags.lineIds = argv[++i].split(',').map((s) => Number(s.trim())).filter(Boolean);
    else if (a === '--chunk-size' && argv[i + 1]) flags.chunkSize = Math.max(1, Number(argv[++i]) || 12);
    else if (a === '--include-raw') flags.includeRaw = true;
    else if (a === '--model' && argv[i + 1]) flags.model = argv[++i];
    else if (a === '--actor' && argv[i + 1]) flags.actor = argv[++i];
    else if (a === '--compile') flags.compile = true;
    else if (a === '--no-compile') { flags.compile = false; flags.noCompile = true; }
  }
  return { cmd, flags };
}

export async function buildOcrWorklist(absSeries, { chapters = null, includeRaw = false, extraLineIds = [] } = {}) {
  const extraSet = new Set(extraLineIds.map(Number));
  const catalog = await buildSeriesCatalog(absSeries, chapters);
  const panels = [];
  const rawCleanLineIds = [];

  for (const rp of catalog.ribbon_panels || []) {
    if (rp.is_non_story) continue;
    const lines = rp.spoken_lines || [];
    const needsMissingBubble = Boolean(rp.missing_ocr_bubble);
    if (!lines.length && !needsMissingBubble) continue;
    const needsVision = needsMissingBubble || lines.some(
      (l) =>
        l.qa_status === 'suspect' ||
        extraSet.has(l.line_id) ||
        (includeRaw && l.qa_status === 'raw_ocr')
    );
    if (needsVision) {
      panels.push({
        chapter: rp.chapter,
        ribbon_id: rp.id,
        image_path: path.join(absSeries, rp.orig_image_rel).replace(/\\/g, '/'),
        image_rel: rp.orig_image_rel,
        dims: `${rp.orig_width_px}x${rp.orig_height_px}`,
        lines: lines
          .filter((l) => l.qa_status === 'suspect' || l.qa_status === 'raw_ocr' || extraSet.has(l.line_id))
          .map((l) => ({
            line_id: l.line_id,
            panel_key: l.panel_key,
            qa_status: l.qa_status,
            qa_flags: l.qa_flags || [],
            text: l.verbatim_text,
          })),
      });
    } else {
      for (const l of lines) {
        if (l.qa_status === 'raw_ocr') rawCleanLineIds.push(l.line_id);
      }
    }
  }

  return {
    chapters: catalog.chapters,
    panels,
    rawCleanLineIds,
  };
}

export function applyPatchObject(db, patchObj, { actor = 'comix_ocr_librarian' } = {}) {
  ensureGraphSchema(db);
  let corrected = 0;
  let quarantined = 0;
  let confirmed = 0;
  let added = 0;
  let skipped = 0;

  for (const u of patchObj.updates || []) {
    const lineId = Number(u.line_id);
    if (!lineId) { skipped++; continue; }
    try {
      if (u.action === 'quarantine') {
        updateSpokenLine(db, {
          lineId,
          isNonStory: true,
          noiseReason: u.reason || 'librarian_quarantined',
          qaStatus: 'quarantined',
          errorTags: u.error_tags || [],
          note: u.note || '',
          actor,
        });
        quarantined++;
      } else if (u.action === 'correct' || u.action === 'reanchor') {
        updateSpokenLine(db, {
          lineId,
          panelKey: u.panel_key || undefined,
          verbatimText: u.verified_text !== undefined ? u.verified_text : undefined,
          speakerQuery: u.speaker_query !== undefined ? u.speaker_query : undefined,
          speakerConfidence: u.speaker_confidence || undefined,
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
          panelKey: u.panel_key || undefined,
          speakerQuery: u.speaker_query !== undefined ? u.speaker_query : undefined,
          speakerConfidence: u.speaker_confidence || undefined,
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

  for (const a of patchObj.added_lines || []) {
    const txt = String(a.verbatim_text || '').trim();
    if (!txt || /^[.!?…\s]+$/.test(txt) || !a.panel_key) { skipped++; continue; }
    const ch = a.chapter || (String(a.panel_key).match(/ch\d+/i)?.[0] || '');
    if (!ch) { skipped++; continue; }
    const dup = db.prepare('SELECT line_id FROM spoken_lines WHERE panel_key = ? AND UPPER(verbatim_text) = UPPER(?) AND is_non_story = 0').get(a.panel_key, txt);
    if (dup) { skipped++; continue; }
    try {
      addSpokenLine(db, {
        chapter: ch,
        panelKey: a.panel_key,
        verbatimText: txt,
        speakerQuery: a.speaker_query || null,
        speakerConfidence: a.speaker_confidence || undefined,
        delivery: a.delivery || 'speech_bubble',
        qaStatus: 'flash_reviewed',
        note: a.note || 'Missed speech bubble added by visual review',
        actor,
      });
      added++;
    } catch {
      addSpokenLine(db, {
        chapter: ch,
        panelKey: a.panel_key,
        verbatimText: txt,
        speakerRaw: a.speaker_query || null,
        speakerConfidence: a.speaker_confidence || 'unknown',
        delivery: a.delivery || 'speech_bubble',
        qaStatus: 'flash_reviewed',
        note: a.note || 'Missed speech bubble added by visual review',
        actor,
      });
      added++;
    }
  }

  let verifiedEmpty = 0;
  for (const ve of patchObj.verified_empty_panels || []) {
    const pk = typeof ve === 'string' ? ve : ve.panel_key;
    if (!pk) continue;
    const ch = (typeof ve === 'object' && ve.chapter) || (String(pk).match(/ch\d+/i)?.[0] || '');
    setPanelBubbleQa(db, {
      panelKey: pk,
      chapter: ch,
      panelRole: (typeof ve === 'object' && ve.panel_role) || 'art',
      qaStatus: 'verified_empty',
      note: (typeof ve === 'object' && ve.note) || 'No spoken dialogue (SFX/art only)',
      actor,
    });
    verifiedEmpty++;
  }

  let nonStoryMarked = 0;
  for (const ns of patchObj.non_story_panels || []) {
    const pk = typeof ns === 'string' ? ns : ns.panel_key;
    if (!pk) continue;
    const parts = String(pk).split(':');
    if (parts.length < 3) continue;
    upsertItemState(db, { key: pk, kind: parts[0], chapter: parts[1], id: parts.slice(2).join(':') }, { is_non_story: true });
    nonStoryMarked++;
  }

  return { batch: patchObj.batch || 'inline', corrected, quarantined, confirmed, added, verifiedEmpty, nonStoryMarked, skipped };
}

async function callGeminiJson(apiKey, model, parts) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      contents: [{ role: 'user', parts }],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
      },
    }),
  });
  if (!resp.ok) {
    const errTxt = await resp.text();
    throw new Error(`Gemini API HTTP ${resp.status}: ${errTxt.slice(0, 400)}`);
  }
  const data = await resp.json();
  const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || '{}';
  return JSON.parse(txt);
}

async function runStatelessGeminiFunnel(db, absSeries, flags) {
  const apiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '';
  const audit = auditSpokenLines(db, { actor: flags.actor });

  if (!apiKey) {
    const wl = await buildOcrWorklist(absSeries, { chapters: flags.chapters, includeRaw: flags.includeRaw });
    return {
      ok: true,
      mode: 'plan_only_no_api_key',
      hint: 'Set GEMINI_API_KEY to execute direct stateless Tier 2+3 API calls (~$0.002-$0.01/chapter), or run agent review over exported batches.',
      audit: { newly_quarantined: audit.newly_quarantined, newly_flagged_suspect: audit.newly_flagged_suspect },
      panels_needing_vision: wl.panels.length,
      qa_summary: getOcrQaSummary(db),
    };
  }

  // Tier 2: Single-shot text-only triage over all raw_ocr lines per chapter
  const rawRows = db.prepare(`
    SELECT line_id, chapter, panel_key, verbatim_text
    FROM spoken_lines
    WHERE is_non_story = 0 AND qa_status = 'raw_ocr'
    ORDER BY chapter_num ASC, panel_key ASC, seq_in_panel ASC
  `).all();
  const filteredRaw = flags.chapters ? rawRows.filter((r) => flags.chapters.includes(r.chapter)) : rawRows;
  const tier2SuspectIds = [];
  const tier2CleanIds = [];

  if (filteredRaw.length > 0) {
    const triagePrompt = [
      'You are Tier-2 Text OCR Triage for uppercase English manhwa dialogue.',
      'Inspect every numbered line below. Return strict JSON: { "suspect_ids": number[], "clean_ids": number[] }.',
      'Flag a line in suspect_ids if it has ANY typo, OCR confusion (like PO for DO, WAS BEEN, missing word, clipped start/end, glued words, wrong punctuation), or looks like non-story scanlation/author note.',
      'Put completely natural, grammatical, complete English dialogue lines in clean_ids.',
      '',
      ...filteredRaw.map((r) => `#${r.line_id} [${r.chapter}] ${r.verbatim_text}`),
    ].join('\n');

    const t2 = await callGeminiJson(apiKey, flags.model, [{ text: triagePrompt }]);
    const susSet = new Set((t2.suspect_ids || []).map(Number));
    for (const r of filteredRaw) {
      if (susSet.has(r.line_id)) {
        tier2SuspectIds.push(r.line_id);
        db.prepare("UPDATE spoken_lines SET qa_status = 'suspect', qa_flags_json = ? WHERE line_id = ?")
          .run(JSON.stringify(['tier2_text_triage']), r.line_id);
      } else {
        tier2CleanIds.push(r.line_id);
      }
    }
  }

  // Tier 3: Direct stateless Vision calls (chunkSize panels per call, no agent loop)
  const wl = await buildOcrWorklist(absSeries, { chapters: flags.chapters, extraLineIds: tier2SuspectIds });
  const batchResults = [];
  for (let i = 0; i < wl.panels.length; i += flags.chunkSize) {
    const chunk = wl.panels.slice(i, i + flags.chunkSize);
    const parts = [
      {
        text: [
          'You are a stateless Vision-Librarian verifying manhwa speech bubbles.',
          'For each panel image below, compare the visible speech bubbles against the listed lines.',
          'Return strict JSON: { "updates": [{ "line_id": number, "action": "correct"|"quarantine"|"confirm", "verified_text"?: string, "reason"?: string, "error_tags": string[], "note"?: string }], "added_lines": [{ "chapter": string, "panel_key": string, "verbatim_text": string }] }.',
          'Panels metadata:',
          JSON.stringify(chunk.map((p, idx) => ({ image_index: idx + 1, chapter: p.chapter, ribbon_id: p.ribbon_id, lines: p.lines }))),
        ].join('\n'),
      },
    ];
    for (const p of chunk) {
      const buf = await fs.readFile(p.image_path);
      const ext = path.extname(p.image_path).toLowerCase();
      const mimeType = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      parts.push({ inlineData: { mimeType, data: buf.toString('base64') } });
    }
    const patch = await callGeminiJson(apiKey, flags.model, parts);
    patch.batch = `stateless-${i / flags.chunkSize + 1}`;
    batchResults.push(applyPatchObject(db, patch, { actor: `${flags.model}:vision` }));
  }

  // Confirm Tier-2 clean lines that weren't touched by Tier 3
  let confirmedClean = 0;
  for (const lineId of tier2CleanIds) {
    const row = db.prepare('SELECT qa_status, is_non_story FROM spoken_lines WHERE line_id = ?').get(lineId);
    if (row && !row.is_non_story && row.qa_status === 'raw_ocr') {
      updateSpokenLine(db, {
        lineId,
        qaStatus: 'flash_reviewed',
        note: 'Verified clean by Tier-2 text triage',
        actor: `${flags.model}:tier2_text_triage`,
      });
      confirmedClean++;
    }
  }

  const compiled = flags.compile ? await compileGraphWiki(db, absSeries, { actor: flags.actor }) : null;
  return {
    ok: true,
    mode: 'stateless_gemini_3tier',
    model: flags.model,
    tier2_flagged: tier2SuspectIds.length,
    tier2_confirmed_clean: confirmedClean,
    tier3_batches: batchResults,
    qa_summary: getOcrQaSummary(db),
    compiled: compiled ? { files_written: compiled.files_written } : null,
  };
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  if (!flags.seriesDir) {
    console.error('Usage: node tools/stage0-anvil/comix-ocr-librarian.mjs <plan|run|apply-dir|confirm-clean> --series-dir <dir>');
    process.exit(1);
  }
  const absSeries = path.resolve(flags.seriesDir);
  const { db } = openSeriesDb(absSeries);
  ensureGraphSchema(db);

  try {
    if (cmd === 'plan') {
      const audit = auditSpokenLines(db, { actor: flags.actor });
      const wl = await buildOcrWorklist(absSeries, { chapters: flags.chapters, includeRaw: flags.includeRaw });
      const outDir = flags.outDir ? path.resolve(flags.outDir) : path.join(absSeries, 'ocr_qa_batches');
      await fs.mkdir(outDir, { recursive: true });
      const chunks = [];
      for (let i = 0; i < wl.panels.length; i += flags.chunkSize) {
        const idx = chunks.length + 1;
        const slice = wl.panels.slice(i, i + flags.chunkSize);
        const fname = `batch-${String(idx).padStart(2, '0')}.json`;
        await fs.writeFile(path.join(outDir, fname), JSON.stringify(slice, null, 2), 'utf8');
        chunks.push({ file: fname, panels: slice.length, chapters: [...new Set(slice.map((p) => p.chapter))] });
      }
      if (flags.compile) await compileGraphWiki(db, absSeries, { actor: flags.actor });
      console.log(JSON.stringify({
        ok: true,
        series_dir: absSeries,
        out_dir: outDir,
        audit: { newly_quarantined: audit.newly_quarantined, newly_flagged_suspect: audit.newly_flagged_suspect },
        panels_needing_vision: wl.panels.length,
        chunks,
        qa_summary: getOcrQaSummary(db),
      }, null, 2));
    } else if (cmd === 'run') {
      const res = await runStatelessGeminiFunnel(db, absSeries, flags);
      console.log(JSON.stringify(res, null, 2));
    } else if (cmd === 'apply-dir') {
      if (!flags.patchesDir) throw new Error('--patches-dir is required');
      const pDir = path.resolve(flags.patchesDir);
      const files = (await fs.readdir(pDir)).filter((f) => /^patch-.*\.json$/i.test(f)).sort();
      const results = [];
      for (const f of files) {
        const obj = JSON.parse(await fs.readFile(path.join(pDir, f), 'utf8'));
        results.push(applyPatchObject(db, obj, { actor: flags.actor }));
      }
      const compiled = flags.compile ? await compileGraphWiki(db, absSeries, { actor: flags.actor }) : null;
      console.log(JSON.stringify({
        ok: true,
        patches_applied: results.length,
        results,
        qa_summary: getOcrQaSummary(db),
        compiled: compiled ? { files_written: compiled.files_written } : null,
      }, null, 2));
    } else if (cmd === 'confirm-clean') {
      let confirmed = 0;
      for (const lineId of flags.lineIds) {
        const row = db.prepare('SELECT qa_status, is_non_story FROM spoken_lines WHERE line_id = ?').get(lineId);
        if (row && !row.is_non_story && row.qa_status === 'raw_ocr') {
          updateSpokenLine(db, {
            lineId,
            qaStatus: 'flash_reviewed',
            note: 'Confirmed clean by Tier-2 text triage',
            actor: flags.actor,
          });
          confirmed++;
        }
      }
      const compiled = flags.compile ? await compileGraphWiki(db, absSeries, { actor: flags.actor }) : null;
      console.log(JSON.stringify({
        ok: true,
        confirmed,
        qa_summary: getOcrQaSummary(db),
        compiled: compiled ? { files_written: compiled.files_written } : null,
      }, null, 2));
    } else {
      throw new Error(`Unknown command: ${cmd}`);
    }
  } finally {
    db.close();
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
if (isMain) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
