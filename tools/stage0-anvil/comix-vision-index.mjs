#!/usr/bin/env node
/** Standalone, stateless comic vision indexer. Node >=22.5; no AI agent runtime required. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAdminStore, PROVIDER_BY_ID, isLocalhostUrl } from './lib/admin-settings.mjs';
import { openSeriesDb } from './lib/series-db.mjs';
import { mintEntity, findEntityByAliasOrId, recordSighting, recordSpokenLine, upsertPanelScene, ensureGraphSchema, rebuildGraphEdges } from './lib/story-graph.mjs';
import { compileGraphWiki } from './lib/graph-wiki-compiler.mjs';

const USAGE = 'Usage: node comix-vision-index.mjs --series-dir <dir> [--chapters ch001,ch002] [--provider ollama|gemini|openai] [--model name] [--batch-size 4] [--dry-run] [--compile]';
const PROMPT = 'You are indexing a webtoon. For each numbered image return ONLY a JSON object {"panels":[{"index":0,"objective_action":"one factual sentence","panel_role":"art","shot_type":"medium","people":[{"name":"canonical visible character name"}],"objects":[{"name":"visible prop name"}],"spoken_lines":[{"verbatim_text":"exact visible dialogue","speaker":"speaker name or empty"}]}]}. Use each provided index exactly once; never invent unseen text or entities. All fields required. JSON only, no Markdown.';

export function parseArgs(argv) {
  const opts = { batchSize: 4, dryRun: false, compile: false };
  const names = { '--series-dir': 'seriesDir', '--chapters': 'chapters', '--provider': 'provider', '--model': 'model', '--batch-size': 'batchSize' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--compile') opts.compile = true;
    else if (names[arg] && argv[i + 1] && !argv[i + 1].startsWith('--')) opts[names[arg]] = argv[++i];
    else throw new Error(USAGE + ' (unexpected argument: ' + arg + ')');
  }
  if (!opts.seriesDir) throw new Error(USAGE);
  opts.batchSize = Number(opts.batchSize);
  if (!Number.isInteger(opts.batchSize) || opts.batchSize < 1 || opts.batchSize > 10) throw new Error('--batch-size must be 1..10');
  if (opts.provider && !['ollama', 'gemini', 'openai'].includes(opts.provider)) throw new Error('--provider must be ollama, gemini, or openai');
  if (opts.chapters && !String(opts.chapters).split(',').every((ch) => /^ch\d+$/i.test(ch.trim()))) throw new Error('--chapters must list chNNN identifiers');
  return opts;
}

function decodeJson(value) {
  if (typeof value !== 'string') throw new Error('Vision response has no JSON text');
  const clean = value.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const data = JSON.parse(clean);
  if (!data || !Array.isArray(data.panels)) throw new Error('Vision response requires panels array');
  return data.panels;
}

async function requestVision(provider, baseUrl, model, apiKey, panels, maxTokens) {
  const images = await Promise.all(panels.map(async (panel, index) => ({ index, base64: (await fs.readFile(panel.path)).toString('base64'), mime: panel.path.endsWith('.png') ? 'image/png' : panel.path.endsWith('.webp') ? 'image/webp' : 'image/jpeg' })));
  const instruction = PROMPT + '\nImage keys: ' + panels.map((panel, index) => index + '=' + panel.key).join(', ');
  let url, body, headers = { 'content-type': 'application/json' };
  if (provider === 'ollama') {
    url = baseUrl.replace(/\/$/, '') + '/api/chat';
    body = { model, stream: false, format: 'json', options: { num_predict: maxTokens }, messages: [{ role: 'user', content: instruction, images: images.map((img) => img.base64) }] };
  } else if (provider === 'gemini') {
    url = baseUrl.replace(/\/$/, '') + '/models/' + encodeURIComponent(model) + ':generateContent';
    headers['x-goog-api-key'] = apiKey;
    body = { contents: [{ role: 'user', parts: [{ text: instruction }, ...images.map((img) => ({ inline_data: { mime_type: img.mime, data: img.base64 } }))] }], generationConfig: { responseMimeType: 'application/json', maxOutputTokens: maxTokens } };
  } else {
    url = baseUrl.replace(/\/$/, '') + '/chat/completions';
    if (apiKey) headers.authorization = 'Bearer ' + apiKey;
    body = { model, response_format: { type: 'json_object' }, max_tokens: maxTokens, messages: [{ role: 'user', content: [{ type: 'text', text: instruction }, ...images.map((img) => ({ type: 'image_url', image_url: { url: 'data:' + img.mime + ';base64,' + img.base64 } }))] }] };
  }
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(180000) });
  if (!response.ok) throw new Error(provider + ' vision HTTP ' + response.status + ': ' + (await response.text()).slice(0, 400));
  const json = await response.json();
  const answer = provider === 'ollama' ? json.message?.content : provider === 'gemini' ? json.candidates?.[0]?.content?.parts?.map((part) => part.text || '').join('') : json.choices?.[0]?.message?.content;
  return decodeJson(answer);
}

async function listPanels(seriesDir, chapters) {
  const found = [];
  for (const chapter of chapters) {
    const manifest = JSON.parse(await fs.readFile(path.join(seriesDir, chapter, '01_ribbon_panels', 'ribbon_manifest.json'), 'utf8'));
    for (const [index, entry] of (manifest.panels || []).entries()) {
      const rel = String(entry.image_file || '').replace(/\\/g, '/');
      if (!/^01_ribbon_panels\/[^/]+\.(?:png|jpe?g|webp)$/i.test(rel)) throw new Error('Unsafe ribbon image path: ' + rel);
      const imagePath = path.join(seriesDir, chapter, rel);
      await fs.access(imagePath);
      found.push({ chapter, key: 'ribbon:' + chapter + ':' + entry.event_id, seq: Number(entry.event_seq || index + 1), path: imagePath });
    }
  }
  return found;
}

/** Index only the selected images. Guardrails are evaluated before each remote request. */
export async function indexVision(options) {
  const seriesDir = path.resolve(options.seriesDir);
  const libraryDir = options.libraryDir ? path.resolve(options.libraryDir) : path.dirname(seriesDir);
  const admin = createAdminStore({ libraryDir });
  let db;
  try {
    const cfg = admin.getSettings();
    const provider = options.provider || cfg.active_provider;
    if (!['ollama', 'gemini', 'openai'].includes(provider)) throw new Error('Unsupported vision provider: ' + provider);
    const meta = PROVIDER_BY_ID[provider];
    const saved = cfg.providers[provider] || {};
    const baseUrl = process.env[meta.env_url_key] || saved.base_url || meta.default_base_url;
    const model = options.model || saved.model || meta.default_model;
    const apiKey = process.env[meta.env_secret_key] || admin.resolveSecret(provider).value;
    if (provider !== 'ollama' && !apiKey && !isLocalhostUrl(baseUrl)) throw new Error('Missing API key for ' + provider);
    if (cfg.kill_switch) throw new Error('Vision guardrail blocked: Emergency Kill-Switch is ON');
    const chapters = options.chapters ? (Array.isArray(options.chapters) ? options.chapters : options.chapters.split(',')).map((ch) => ch.trim()) : (await fs.readdir(seriesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^ch\d+$/i.test(entry.name)).map((entry) => entry.name).sort();
    if (!chapters.length || chapters.some((chapter) => !/^ch\d+$/i.test(chapter))) throw new Error('No valid chapters selected');
    const panels = await listPanels(seriesDir, chapters);
    const batchSize = Number(options.batchSize || 4);
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 10) throw new Error('Invalid batch size');
    const result = { provider, model, chapters, panels: panels.length, indexed: 0, dry_run: Boolean(options.dryRun), compiled: false };
    if (options.dryRun) return result;
    ({ db } = openSeriesDb(seriesDir));
    ensureGraphSchema(db);
    for (let offset = 0; offset < panels.length; offset += batchSize) {
      const batch = panels.slice(offset, offset + batchSize);
      const guard = admin.evaluateGuardrails({ task: 'scene_scan', panelCount: batch.length, providerId: provider });
      if (!guard.allowed) throw new Error('Vision guardrail blocked: ' + guard.reason);
      const rows = await requestVision(provider, baseUrl, model, apiKey, batch, cfg.guardrails.max_tokens_per_call);
      if (rows.length !== batch.length || new Set(rows.map((r) => r.index)).size !== batch.length) throw new Error('Vision response must contain one unique index per image');
      for (const row of rows) {
        if (!Number.isInteger(row.index) || row.index < 0 || row.index >= batch.length || typeof row.objective_action !== 'string' || !Array.isArray(row.people) || !Array.isArray(row.objects) || !Array.isArray(row.spoken_lines)) throw new Error('Invalid vision panel schema');
      }
      for (const row of rows) {
        const panel = batch[row.index];
        const resolve = async (item, bucket) => {
          const name = String(typeof item === 'string' ? item : item?.name || '').trim();
          if (!name) return null;
          let entity = findEntityByAliasOrId(db, name);
          if (!entity) entity = (await mintEntity(db, seriesDir, { bucket, canonicalName: name, chapter: panel.chapter, actor: 'vision_cli' })).entity;
          return { entity_id: entity.entity_id, name };
        };
        const people = (await Promise.all(row.people.map((item) => resolve(item, 'people')))).filter(Boolean);
        const objects = (await Promise.all(row.objects.map((item) => resolve(item, 'objects')))).filter(Boolean);
        upsertPanelScene(db, { panel_key: panel.key, chapter: panel.chapter, panel_seq: panel.seq, objective_action: row.objective_action, panel_role: row.panel_role || 'art', shot_type: row.shot_type || 'medium', people, objects, qa_status: 'vision_extracted' }, { actor: 'vision_cli', syncSightings: false });
        for (const entity of [...people, ...objects]) recordSighting(db, { chapter: panel.chapter, panelKey: panel.key, entityId: entity.entity_id, source: 'vision_cli' });
        for (const [lineIndex, line] of row.spoken_lines.entries()) {
          const text = String(line.verbatim_text || '').trim();
          if (!text) continue;
          const speaker = String(line.speaker || '').trim();
          const match = speaker ? await resolve({ name: speaker }, 'people') : null;
          recordSpokenLine(db, { chapter: panel.chapter, panelKey: panel.key, seqInPanel: lineIndex + 1, speakerEntityId: match?.entity_id, speakerRaw: speaker || null, verbatimText: text, source: 'vision_cli' });
        }
        result.indexed++;
      }
    }
    rebuildGraphEdges(db);
    if (options.compile) { await compileGraphWiki(db, seriesDir); result.compiled = true; }
    return result;
  } finally {
    db?.close();
    admin.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  indexVision(parseArgs(process.argv.slice(2))).then((result) => console.log(JSON.stringify(result, null, 2))).catch((error) => { console.error(error.message); process.exitCode = 1; });
}
