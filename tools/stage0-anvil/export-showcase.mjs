/** Static, read-only ComixLibrary Studio showcase exporter (Node >=22.5 + Pillow). */
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildSeriesCatalog, buildStoryUniverseGraph } from './lib/story-lineup-data.mjs';
import { openSeriesDb } from './lib/series-db.mjs';
import { buildEntityIndex, buildEntityReferenceWeb } from './lib/reference-web.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SERIES = path.resolve(HERE, '../../library/The_Regressed_Merc_Has_A_Plan');
const DEFAULT_OUT = path.resolve(HERE, '../../dist/showcase');
const IMAGE_KEYS = new Set(['image_url', 'thumb_url', 'avatar_url', 'orig_url', 'orig_image_url', 'crop_url']);
const PRIVATE_KEYS = /^(?:series_dir|db_path|abs_path|disk_path|lineup_path|root_hub_path|toc_path|file_path|absolute_path|source_lock|_allByKey)$/i;
const HOST_PATH = /(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?:Users|home|tmp|var|mnt)\/)/;

function chaptersFrom(input) {
  const list = Array.isArray(input) ? input : String(input).split(',');
  const chapters = [...new Set(list.map((ch) => String(ch).trim()).filter(Boolean))];
  if (!chapters.length || chapters.some((ch) => !/^ch\d+$/i.test(ch))) throw new Error('chapters must be nonempty comma-separated chNNN identifiers');
  return chapters;
}
function boundedInt(value, name, min, max) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(name + ' must be an integer in ' + min + '..' + max);
  return n;
}
function cleanRel(url) {
  if (!url.startsWith('/img/')) throw new Error('Unsupported local image URL: ' + url);
  const raw = url.slice(5).split(/[?#]/, 1)[0];
  const pieces = raw.split('/').map((part) => decodeURIComponent(part));
  if (pieces.some((part) => !part || part === '.' || part === '..' || /[\\/\x00-\x1f:]/.test(part))) throw new Error('Unsafe image path: ' + url);
  return pieces.join('/');
}
function safeText(value) {
  return value.replace(/(?:[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/]|\/(?:Users|home|tmp|var|mnt)\/)[^\s"'<>)]*/g, '[local path removed]');
}
async function readWiki(seriesDir, name, tocFile, chapters) {
  const wikiRoot = path.join(seriesDir, name);
  const allowed = new Set(chapters);
  const pages = {};
  const visit = async (folder, rel = '') => {
    for (const entry of await fs.readdir(folder, { withFileTypes: true }).catch((e) => e.code === 'ENOENT' ? [] : Promise.reject(e))) {
      const child = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) await visit(path.join(folder, entry.name), child);
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const chapterHits = child.match(/ch\d+/gi) || [];
        if (chapterHits.some((ch) => !allowed.has(ch.toLowerCase()))) continue;
        pages[child] = safeText(await fs.readFile(path.join(folder, entry.name), 'utf8'));
      }
    }
  };
  await visit(wikiRoot);
  const toc = pages[tocFile] || '';
  return { ok: true, toc, pages };
}

const PYTHON_BATCH = "import json, sys, os\nfrom PIL import Image, ImageOps\nfor job in json.load(sys.stdin):\n    source, target = job['src'], job['dst']\n    os.makedirs(os.path.dirname(target), exist_ok=True)\n    with Image.open(source) as opened:\n        image = ImageOps.exif_transpose(opened)\n        image.thumbnail((min(job['width'], 16383), 16383), Image.Resampling.LANCZOS)\n        if image.mode not in ('RGB', 'RGBA'):\n            image = image.convert('RGBA' if 'A' in image.getbands() else 'RGB')\n        image.save(target, format='WEBP', lossless=job.get('lossless', False), quality=job['quality'], method=4)\n    os.utime(target, (job['mtime'] + 1, job['mtime'] + 1))\n";

/** Build a standalone static site without copying any source databases or lock metadata. */
export async function exportShowcase(opts = {}) {
  const seriesDir = path.resolve(opts.seriesDir ?? opts.series_dir ?? DEFAULT_SERIES);
  const out = path.resolve(opts.out ?? DEFAULT_OUT);
  const chapters = chaptersFrom(opts.chapters ?? (await fs.readdir(seriesDir, { withFileTypes: true })).filter((entry) => entry.isDirectory() && /^ch\d+$/i.test(entry.name)).map((entry) => entry.name).sort());
  const maxWidth = boundedInt(opts.maxWidth ?? opts.max_width ?? 1000, 'max-width', 1, 10000);
  const thumbWidth = boundedInt(opts.thumbWidth ?? opts.thumb_width ?? 320, 'thumb-width', 1, 10000);
  const quality = boundedInt(opts.quality ?? 84, 'quality', 1, 100);
  if (!(await fs.stat(seriesDir).catch(() => null))?.isDirectory()) throw new Error('Series directory not found: ' + seriesDir);
  const requested = new Set(chapters.map((ch) => ch.toLowerCase()));
  const available = (await fs.readdir(seriesDir, { withFileTypes: true })).filter((ent) => ent.isDirectory()).map((ent) => ent.name.toLowerCase());
  const missing = chapters.filter((ch) => !available.includes(ch.toLowerCase()));
  if (missing.length) throw new Error('Requested chapters not found: ' + missing.join(', '));

  const { db } = openSeriesDb(seriesDir);
  let catalog, entities, byId, graph;
  try {
    catalog = await buildSeriesCatalog(seriesDir, chapters, { db });
    let seriesTitle = path.basename(seriesDir).replace(/_/g, ' ');
    try {
      const titles = Object.fromEntries(db.prepare("SELECT key, value FROM series_meta WHERE key IN ('series_name', 'title')").all().map(({ key, value }) => [key, value]));
      seriesTitle = titles.series_name?.trim() || titles.title?.trim() || seriesTitle;
    } catch { /* Database may predate series_meta. */ }
    catalog.title = seriesTitle;
    // buildSeriesCatalog falls back to all discovered chapters for zero matches; enforce exact selection here too.
    const filtered = (rows) => rows.filter((row) => requested.has(String(row.chapter).toLowerCase()));
    for (const key of ['chapters', 'panels', 'ribbon_panels', 'pages']) catalog[key] = filtered(catalog[key] || []);
    for (const key of ['pipeline_by_chapter']) if (catalog[key]) catalog[key] = Object.fromEntries(Object.entries(catalog[key]).filter(([ch]) => requested.has(ch.toLowerCase())));
    catalog.chapter_skips = (catalog.chapter_skips || []).filter((skip) => requested.has(skip.before?.toLowerCase()) && requested.has(skip.after?.toLowerCase()));
    const { _allByKey, ...publicCatalog } = catalog;
    catalog = publicCatalog;
    entities = buildEntityIndex(db, catalog);
    byId = Object.fromEntries(entities.map((ent) => [ent.entity_id, buildEntityReferenceWeb(db, catalog, ent.entity_id)]));
    for (const web of Object.values(byId)) {
      for (const node of web?.nodes || []) node.thumb_url = node.image_url;
    }
    graph = buildStoryUniverseGraph(catalog, db);
    if (catalog.ribbon_panels.length) {
      const referencedKeys = new Set([
        ...graph.nodes.flatMap((node) => (node.sample_panels || []).map((panel) => panel.key)),
        ...graph.edges.flatMap((edge) => (edge.shared_panels || []).map((panel) => panel.key)),
        ...Object.values(byId).flatMap((web) => (web?.nodes || []).map((node) => node.panel_key)),
      ]);
      const ribbonKeys = new Set(catalog.ribbon_panels.map((panel) => panel.key));
      catalog.pages = [];
      catalog.panels = catalog.panels.filter((panel) => referencedKeys.has(panel.key) && !ribbonKeys.has(panel.key));
    }
  } finally { db.close(); }

  const wikiGraph = await readWiki(seriesDir, 'graph_wiki', 'TABLE_OF_CONTENTS.md', chapters);
  const wikiScene = await readWiki(seriesDir, 'scene_wiki', 'INDEX.md', chapters);
  const files = {
    'catalog.json': catalog,
    'entities-index.json': { ok: true, entities },
    'entities-web.json': { ok: true, by_id: byId },
    'story-graph-viz.json': graph,
    'wiki-graph.json': wikiGraph,
    'wiki-scene.json': wikiScene,
  };

  const tasks = new Map();
  const referencedAssets = new Set();
  const sourceCache = new Map();
  async function asset(url, kind) {
    const rel = cleanRel(url);
    let source = sourceCache.get(rel);
    if (!source) {
      const candidate = path.resolve(seriesDir, ...rel.split('/'));
      const realRoot = await fs.realpath(seriesDir);
      const realSource = await fs.realpath(candidate);
      if (!realSource.startsWith(realRoot + path.sep)) throw new Error('Image escapes series directory: ' + url);
      source = { path: realSource, stat: await fs.stat(realSource) };
      if (!source.stat.isFile()) throw new Error('Image is not a regular file: ' + url);
      sourceCache.set(rel, source);
    }
    const outputRel = 'assets/' + kind + '/' + rel + '.webp';
    referencedAssets.add(outputRel);
    const target = path.join(out, ...outputRel.split('/'));
    const old = await fs.stat(target).catch(() => null);
    if (!old || old.mtimeMs < source.stat.mtimeMs) {
      tasks.set(outputRel, { src: source.path, dst: target, width: kind === 'cutouts' ? 800 : kind === 'thumbs' ? thumbWidth : maxWidth, quality: kind === 'cutouts' ? 100 : kind === 'thumbs' ? 82 : quality, lossless: kind === 'cutouts', mtime: source.stat.mtimeMs / 1000 });
    }
    return outputRel;
  }
  async function rewrite(value, parent = null, key = '') {
    if (Array.isArray(value)) return Promise.all(value.map((entry) => rewrite(entry)));
    if (value && typeof value === 'object') {
      const obj = {};
      for (const [childKey, childValue] of Object.entries(value)) {
        if (PRIVATE_KEYS.test(childKey) || childKey.startsWith('_')) continue;
        obj[childKey] = await rewrite(childValue, value, childKey);
      }
      return obj;
    }
    if (typeof value !== 'string') return value;
    if (value.startsWith('/img/')) {
      const isOriginal = key === 'orig_url' || key === 'orig_image_url';
      const originalDifferent = isOriginal && parent?.image_url?.startsWith('/img/') && cleanRel(value) !== cleanRel(parent.image_url);
      return asset(value, key === 'crop_url' || /(?:design_layers|cutouts)/i.test(value) ? 'cutouts' : originalDifferent ? 'raw' : key === 'thumb_url' || key === 'avatar_url' || /[?&]w=\d+/.test(value) && !isOriginal ? 'thumbs' : 'panels');
    }
    if (IMAGE_KEYS.has(key) && value && (value.startsWith('/') || HOST_PATH.test(value))) throw new Error('Unsupported image URL in ' + key + ': ' + value);
    return HOST_PATH.test(value) ? safeText(value) : value;
  }
  for (const [key, value] of Object.entries(files)) files[key] = await rewrite(value);
  const storyPanels = (catalog.ribbon_panels.length ? catalog.ribbon_panels : catalog.panels)
    .filter((panel) => !panel.is_non_story && panel.chapter === catalog.chapters[0]?.chapter);
  const tallPanels = storyPanels.filter((panel) => Number(panel.height_px) >= 1200);
  const tallPreferred = tallPanels.find((panel) => panel.key === 'ribbon:ch001:RIBBON_P0002');
  const tourExample = tallPreferred || [...tallPanels].sort((a, b) => b.height_px - a.height_px)[0] || storyPanels[0];
  const boxExample = ['ribbon:ch001:RIBBON_P0006', 'ribbon:ch001:RIBBON_P0007']
    .map((key) => storyPanels.find((panel) => panel.key === key)).find(Boolean)
    || storyPanels.find((panel) => panel.scene?.people?.length || /character|sword|axe|attack/i.test(panel.literal_action || ''))
    || storyPanels[0];
  const uniqueCutouts = new Set([...catalog.ribbon_panels, ...catalog.panels]
    .flatMap((panel) => (panel.published_cutouts || []).map((cutout) => cutout.id)));
  const counts = {
    chapters: catalog.chapters.length,
    panels: (catalog.ribbon_panels.length ? catalog.ribbon_panels : catalog.panels).filter((p) => !p.is_non_story).length,
    entities: entities.length,
    edges: graph.edges.length,
    spoken_lines: (catalog.ribbon_panels.length ? catalog.ribbon_panels : catalog.panels).reduce((sum, p) => sum + (p.spoken_lines?.length || 0), 0),
    wiki_pages: Object.keys(wikiGraph.pages).length + Object.keys(wikiScene.pages).length,
    published_cutouts: uniqueCutouts.size,
  };
  const manifest = {
    mode: 'static-showcase', series: catalog.series, title: catalog.title || catalog.series.replace(/_/g, ' '),
    chapters: catalog.chapters.map((ch) => ch.chapter), counts,
    published_cutouts_count: uniqueCutouts.size, tour_example_key: tourExample?.key || null,
    tour_box_example_key: boxExample?.key || null, generated_at: new Date().toISOString(),
  };
  files['manifest.json'] = manifest;

  // Fail before publishing JSON when the browser would see an unresolved image or a host path.
  const encoded = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, JSON.stringify(data, null, 2) + '\n']));
  for (const [name, text] of Object.entries(encoded)) {
    if (text.includes('/img/') || HOST_PATH.test(text)) throw new Error('Unsafe/unresolved path in data/' + name);
  }
  if (tasks.size) await transcode([...tasks.values()]);
  // Incremental exports must not retain images referenced by a previous chapter selection.
  async function pruneAssets(directory, relative = 'assets') {
    for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
      const rel = relative + '/' + entry.name;
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        await pruneAssets(target, rel);
        if (!(await fs.readdir(target)).length) await fs.rmdir(target);
      } else if (!referencedAssets.has(rel)) await fs.unlink(target);
    }
  }
  await pruneAssets(path.join(out, 'assets'));
  await fs.mkdir(path.join(out, 'data'), { recursive: true });
  for (const [name, text] of Object.entries(encoded)) await fs.writeFile(path.join(out, 'data', name), text);
  for (const file of ['studio.css', 'graph-engine.js', 'showcase-adapter.js']) {
    const from = path.join(HERE, 'lib', file);
    if (await fs.stat(from).catch(() => null)) await fs.copyFile(from, path.join(out, file));
    else if (file !== 'showcase-adapter.js') throw new Error('Missing static shell asset: ' + from);
  }
  let html = await fs.readFile(path.join(HERE, 'lib', 'story-lineup.html'), 'utf8');
  html = html.replace(/(["'])\/(?:assets\/)?studio\.css\1/g, '$1./studio.css$1').replace(/(["'])\/(?:assets\/)?graph-engine\.js\1/g, '$1./graph-engine.js$1');
  const bootstrap = '<script>window.__COMIX_SHOWCASE__ = true;</script>\n<script src="./showcase-adapter.js"></script>\n';
  if (!/<\/head>/i.test(html)) throw new Error('Story lineup template has no </head>');
  if (!/<meta\s+name=["']robots["']/i.test(html)) {
    html = html.replace(/<\/head>/i, '<meta name="robots" content="noindex, nofollow, noarchive" />\n' + bootstrap + '</head>');
  } else html = html.replace(/<\/head>/i, bootstrap + '</head>');
  // The operator-only ingest form remains hidden in showcase mode, but its sample
  // Windows path must never leak into the published, inspectable HTML.
  html = html.replace(/placeholder="[A-Za-z]:[\\/][^"]*"/g, 'placeholder="Local series folder"');
  await fs.writeFile(path.join(out, 'index.html'), html);
  await fs.writeFile(path.join(out, 'robots.txt'), 'User-agent: *\nDisallow: /\n');
  await fs.writeFile(path.join(out, '_headers'), [
    '/*', '  X-Robots-Tag: noindex, nofollow, noarchive', '',
    '/', '  Content-Type: text/html; charset=utf-8', '',
    '/index.html', '  Content-Type: text/html; charset=utf-8', '',
    '/studio.css', '  Content-Type: text/css; charset=utf-8', '',
    '/graph-engine.js', '  Content-Type: application/javascript; charset=utf-8', '',
    '/showcase-adapter.js', '  Content-Type: application/javascript; charset=utf-8', '',
    '/robots.txt', '  Content-Type: text/plain; charset=utf-8', '',
    '/data/*', '  Content-Type: application/json; charset=utf-8', '',
    '/assets/*', '  Content-Type: image/webp', '  Cache-Control: public, max-age=604800', '',
  ].join('\n'));
  let bytes = 0;
  const measure = async (dir) => {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) await measure(file);
      else if (entry.isFile()) bytes += (await fs.stat(file)).size;
    }
  };
  await measure(out);
  return { out, counts, assets: sourceCache.size, transcoded: tasks.size, mb: +(bytes / 1048576).toFixed(2), manifest };
}

function transcode(jobs) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.PYTHON || 'python', ['-c', PYTHON_BATCH], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.resume();
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve() : reject(new Error('Pillow batch failed (' + code + '): ' + stderr.slice(-3000))));
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(jobs));
  });
}

function parseCli(args) {
  const switches = { '--series-dir': 'seriesDir', '--chapters': 'chapters', '--out': 'out', '--max-width': 'maxWidth', '--thumb-width': 'thumbWidth', '--quality': 'quality' };
  const opts = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!switches[args[i]] || !args[i + 1]) throw new Error('Usage: export-showcase.mjs [--series-dir path] [--chapters ch115,ch116] [--out path] [--max-width px] [--thumb-width px] [--quality 1-100]');
    opts[switches[args[i]]] = args[i + 1];
  }
  return opts;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  exportShowcase(parseCli(process.argv.slice(2))).then((result) => {
    console.log('Static showcase: ' + result.out + ' | chapters=' + result.counts.chapters + ' panels=' + result.counts.panels + ' entities=' + result.counts.entities + ' edges=' + result.counts.edges + ' spoken_lines=' + result.counts.spoken_lines + ' wiki_pages=' + result.counts.wiki_pages + ' images=' + result.assets + ' transcoded=' + result.transcoded + ' size=' + result.mb.toFixed(2) + ' MB | /img/=0');
  }).catch((error) => { console.error(error); process.exitCode = 1; });
}
