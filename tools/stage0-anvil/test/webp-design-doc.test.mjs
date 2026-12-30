import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

import {
  readImageDimensions,
  parseImageHeader,
  registerPixelBlob,
  addDesignLayer,
  listDesignLayers,
  updateDesignLayer,
  deleteDesignLayer,
  buildInteractiveCompositeSvg,
} from '../lib/webp-design-doc.mjs';
import { openSeriesDb, applyTraceIsolateObject, applyRotate, applySplit } from '../lib/series-db.mjs';
import { createLineupHandler } from '../lib/story-lineup-data.mjs';

const execFileAsync = promisify(execFile);

async function makeSyntheticGraphic(filePath, w, h, fmt = 'WEBP', lossless = true) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const py = [
    'from PIL import Image, ImageDraw',
    `im = Image.new("RGB", (${w}, ${h}), (245, 245, 248))`,
    'dr = ImageDraw.Draw(im)',
    `dr.ellipse((${Math.round(w * 0.25)}, ${Math.round(h * 0.2)}, ${Math.round(w * 0.75)}, ${Math.round(h * 0.8)}), fill=(32, 90, 180), outline=(10, 14, 24), width=8)`,
    `dr.rectangle((${Math.round(w * 0.42)}, ${Math.round(h * 0.35)}, ${Math.round(w * 0.58)}, ${Math.round(h * 0.65)}), fill=(230, 170, 40))`,
    fmt === 'WEBP'
      ? `im.save(${JSON.stringify(filePath)}, format="WEBP", lossless=${lossless ? 'True' : 'False'}, quality=85)`
      : `im.save(${JSON.stringify(filePath)}, format=${JSON.stringify(fmt)})`,
  ].join('; ');
  await execFileAsync('python', ['-c', py]);
}

async function rawHttpReq(port, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, buf });
        });
      },
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('readImageDimensions parses Lossless WebP (VP8L), lossy WebP (VP8), PNG, and JPEG headers accurately', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'webp-hdr-'));
  try {
    const pVp8l = path.join(tmp, 'lossless.webp');
    const pVp8 = path.join(tmp, 'lossy.webp');
    const pPng = path.join(tmp, 'sample.png');
    const pJpg = path.join(tmp, 'sample.jpg');

    await Promise.all([
      makeSyntheticGraphic(pVp8l, 320, 480, 'WEBP', true),
      makeSyntheticGraphic(pVp8, 300, 420, 'WEBP', false),
      makeSyntheticGraphic(pPng, 240, 360, 'PNG', true),
      makeSyntheticGraphic(pJpg, 200, 260, 'JPEG', false),
    ]);

    const [hL, hV, hP, hJ] = await Promise.all([
      readImageDimensions(pVp8l),
      readImageDimensions(pVp8),
      readImageDimensions(pPng),
      readImageDimensions(pJpg),
    ]);

    assert.equal(hL.width, 320);
    assert.equal(hL.height, 480);
    assert.equal(hL.format, 'webp');
    assert.equal(hL.codec, 'VP8L');
    assert.equal(hL.lossless, true);

    assert.equal(hV.width, 300);
    assert.equal(hV.height, 420);
    assert.equal(hV.format, 'webp');
    assert.equal(hV.lossless, false);

    assert.equal(hP.width, 240);
    assert.equal(hP.height, 360);
    assert.equal(hP.format, 'png');
    assert.equal(hP.lossless, true);

    assert.equal(hJ.width, 200);
    assert.equal(hJ.height, 260);
    assert.equal(hJ.format, 'jpeg');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('applyRotate, applySplit, and applyTraceIsolateObject emit Lossless WebP (VP8L) + SVG contour layers', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'webp-ops-'));
  const { db } = openSeriesDb(tmp);
  try {
    const relOrig = 'ch001/01_ribbon_panels/RIBBON_P0001_ch001.webp';
    await makeSyntheticGraphic(path.join(tmp, relOrig), 360, 520, 'WEBP', true);

    const item = {
      key: 'ribbon:ch001:RIBBON_P0001',
      kind: 'ribbon',
      chapter: 'ch001',
      id: 'RIBBON_P0001',
      orig_image_rel: relOrig,
      width_px: 360,
      height_px: 520,
    };

    // 1. Rotate emits lossless WebP
    const rot = await applyRotate(db, tmp, item, 90, 'test');
    assert.ok(rot.state.work_rel.endsWith('.webp'), 'rotate should output .webp');
    const rotHdr = await readImageDimensions(path.join(tmp, rot.state.work_rel));
    assert.equal(rotHdr.codec, 'VP8L');
    assert.equal(rotHdr.lossless, true);
    assert.equal(rotHdr.width, 520);
    assert.equal(rotHdr.height, 360);

    // Reset back to 0 so isolate runs on upright synthetic subject
    await applyRotate(db, tmp, item, 0, 'test');

    // 2. Trace & isolate foreground subject -> RGBA Lossless WebP cutout + binary Lossless WebP mask + SVG contour
    const iso = await applyTraceIsolateObject(db, tmp, item, { label: 'Emblem Shield' }, 'test');
    assert.equal(iso.cutout_blob.codec, 'VP8L');
    assert.equal(iso.cutout_blob.lossless, true);
    assert.equal(iso.cutout_blob.has_alpha, true);
    assert.equal(iso.mask_blob.codec, 'VP8L');
    assert.equal(iso.mask_blob.lossless, true);
    assert.ok(iso.layer.svg_markup.includes('<path d="M '), 'layer should carry traced SVG contour');
    assert.ok(iso.layer.bbox.w > 100 && iso.layer.bbox.w < 300, 'tight bbox should isolate center subject');

    // Layer CRUD & SVG composite
    const layers = listDesignLayers(db, item.key);
    assert.equal(layers.length, 1);
    const svg = buildInteractiveCompositeSvg({
      width: 360,
      height: 520,
      baseImageUrl: '/img/' + relOrig,
      layers,
    });
    assert.ok(svg.includes('viewBox="0 0 360 520"'));
    assert.ok(svg.includes('Emblem Shield'));

    const updated = updateDesignLayer(db, iso.layer.id, { visible: false });
    assert.equal(updated.visible, false);
    assert.equal(deleteDesignLayer(db, iso.layer.id), true);
    assert.equal(listDesignLayers(db, item.key).length, 0);

    // 3. Split emits lossless WebP children
    const spl = await applySplit(db, tmp, item, 260, 'test');
    assert.equal(spl.parts.length, 2);
    assert.ok(spl.parts[0].rel_path.endsWith('.webp'));
    const splHdr = await readImageDimensions(path.join(tmp, spl.parts[0].rel_path));
    assert.equal(splHdr.codec, 'VP8L');
    assert.equal(splHdr.lossless, true);
  } finally {
    db.close();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('HTTP server serves gzip, 304 ETag, slim catalog, /api/panel, and /api/ops/trace-isolate', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'webp-http-'));
  const chRib = path.join(tmp, 'ch001', '01_ribbon_panels');
  await makeSyntheticGraphic(path.join(chRib, 'RIBBON_P0001_ch001.webp'), 320, 440, 'WEBP', true);
  await fs.writeFile(
    path.join(chRib, 'ribbon_manifest.json'),
    JSON.stringify({
      chapter: 'ch001',
      panels: [
        {
          event_id: 'RIBBON_P0001',
          event_seq: 1,
          image_file: '01_ribbon_panels/RIBBON_P0001_ch001.webp',
          file_name: 'RIBBON_P0001_ch001.webp',
          width_px: 320,
          height_px: 440,
        },
      ],
    }),
  );

  const handler = createLineupHandler({ seriesDir: tmp });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. HTML gzip + ETag 304
    const rHtml = await rawHttpReq(port, '/', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(rHtml.status, 200);
    assert.equal(rHtml.headers['content-encoding'], 'gzip');
    assert.ok(rHtml.headers.etag);
    const htmlStr = gunzipSync(rHtml.buf).toString('utf8');
    assert.ok(htmlStr.includes('lbTraceSvg'));

    const rHtml304 = await rawHttpReq(port, '/', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': rHtml.headers.etag },
    });
    assert.equal(rHtml304.status, 304);

    // 2. Catalog gzip + slim mode + 304 ETag
    const rCat = await rawHttpReq(port, '/api/catalog?mode=slim', { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(rCat.status, 200);
    assert.ok(rCat.headers.etag);
    const catBody = rCat.headers['content-encoding'] === 'gzip' ? gunzipSync(rCat.buf) : rCat.buf;
    const catJson = JSON.parse(catBody.toString('utf8'));
    assert.equal(catJson.slim_mode, true);
    assert.equal(catJson.ribbon_panels.length, 1);

    const rCat304 = await rawHttpReq(port, '/api/catalog?mode=slim', {
      headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': rCat.headers.etag },
    });
    assert.equal(rCat304.status, 304);

    // 3. POST /api/ops/trace-isolate + GET /api/panel
    const rIso = await rawHttpReq(port, '/api/ops/trace-isolate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ribbon:ch001:RIBBON_P0001', label: 'Center Object' }),
    });
    assert.equal(rIso.status, 200);
    const isoJson = JSON.parse(rIso.buf.toString('utf8'));
    assert.equal(isoJson.ok, true);
    assert.equal(isoJson.layers.length, 1);
    assert.equal(isoJson.cutout_blob.codec, 'VP8L');

    const rPanel = await rawHttpReq(port, '/api/panel?key=' + encodeURIComponent('ribbon:ch001:RIBBON_P0001'));
    assert.equal(rPanel.status, 200);
    const panelJson = JSON.parse(rPanel.buf.toString('utf8'));
    assert.equal(panelJson.ok, true);
    assert.equal(panelJson.layers.length, 1);
    assert.ok(panelJson.composite_svg.includes('<svg'));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    handler.close?.();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('Brotli assets, /img WebP thumb + VP8L transcode cache, FTS5 /api/search, and /api/story-graph-viz', async () => {
  const { brotliDecompressSync } = await import('node:zlib');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'webp-perf-'));
  const chRib = path.join(tmp, 'ch001', '01_ribbon_panels');
  // Create a legacy PNG panel so we verify transparent PNG -> WebP thumb AND PNG -> Lossless VP8L!
  await makeSyntheticGraphic(path.join(chRib, 'RIBBON_P0001_ch001.png'), 900, 1200, 'PNG', true);
  await fs.writeFile(
    path.join(chRib, 'ribbon_manifest.json'),
    JSON.stringify({
      chapter: 'ch001',
      panels: [
        {
          event_id: 'RIBBON_P0001',
          event_seq: 1,
          image_file: '01_ribbon_panels/RIBBON_P0001_ch001.png',
          file_name: 'RIBBON_P0001_ch001.png',
          width_px: 900,
          height_px: 1200,
        },
      ],
    }),
  );

  // Seed a scene + spoken line into SQLite so FTS5 and Universe Graph have real entities/edges
  const { db } = openSeriesDb(tmp);
  const { ensureGraphSchema, upsertPanelScene } = await import('../lib/story-graph.mjs');
  ensureGraphSchema(db);
  upsertPanelScene(db, {
    panel_key: 'ribbon:ch001:RIBBON_P0001',
    chapter: 'ch001',
    panel_id: 'RIBBON_P0001',
    setting_name: 'Perdium Fortress Gate',
    objective_action: 'Ghislain raises his Runic Greatsword beside Vanessa on the stone rampart.',
    people: [
      { name: 'Ghislain', role: 'protagonist' },
      { name: 'Vanessa', role: 'mage' },
    ],
    objects: [{ name: 'Runic Greatsword', category: 'weapon' }],
    qa_status: 'verified',
  });
  db.close();

  const handler = createLineupHandler({ seriesDir: tmp });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    // 1. Brotli static assets (/assets/studio.css, /assets/graph-engine.js)
    const rCss = await rawHttpReq(port, '/assets/studio.css', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(rCss.status, 200);
    assert.equal(rCss.headers['content-encoding'], 'br');
    assert.ok(brotliDecompressSync(rCss.buf).toString('utf8').includes('.ug-canvas'));

    const rJs = await rawHttpReq(port, '/assets/graph-engine.js', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(rJs.status, 200);
    assert.equal(rJs.headers['content-encoding'], 'br');
    assert.ok(brotliDecompressSync(rJs.buf).toString('utf8').includes('UniverseGraphEngine'));

    // 2. /img PNG -> WebP resized thumbnail (?w=300) + immutable Cache-Control + 304
    const imgBase = '/img/ch001/01_ribbon_panels/RIBBON_P0001_ch001.png';
    const rThumb = await rawHttpReq(port, imgBase + '?w=300');
    assert.equal(rThumb.status, 200);
    assert.equal(rThumb.headers['content-type'], 'image/webp');
    assert.match(rThumb.headers['cache-control'], /immutable/);
    assert.equal(rThumb.buf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(rThumb.buf.subarray(8, 12).toString('ascii'), 'WEBP');
    const rThumb304 = await rawHttpReq(port, imgBase + '?w=300', { headers: { 'If-None-Match': rThumb.headers.etag } });
    assert.equal(rThumb304.status, 304);

    // 3. /img PNG -> Bit-exact Lossless WebP VP8L (?fmt=webp)
    const rVp8l = await rawHttpReq(port, imgBase + '?fmt=webp');
    assert.equal(rVp8l.status, 200);
    assert.equal(rVp8l.headers['content-type'], 'image/webp');
    assert.equal(rVp8l.headers['x-comix-image-mode'], 'vp8l-lossless');
    const hdr = parseImageHeader(rVp8l.buf);
    assert.equal(hdr.codec, 'VP8L');
    assert.equal(hdr.lossless, true);
    assert.equal(hdr.width, 900);
    assert.equal(hdr.height, 1200);

    // 4. SQLite FTS5 /api/search
    const rSearch = await rawHttpReq(port, '/api/search?q=Greatsword');
    assert.equal(rSearch.status, 200);
    const sJson = JSON.parse(rSearch.buf.toString('utf8'));
    assert.equal(sJson.ok, true);
    assert.equal(sJson.total, 1);
    assert.equal(sJson.hits[0].key, 'ribbon:ch001:RIBBON_P0001');

    // 5. Universe Graph /api/story-graph-viz (Brotli-compressed)
    const rGraph = await rawHttpReq(port, '/api/story-graph-viz', { headers: { 'Accept-Encoding': 'br, gzip' } });
    assert.equal(rGraph.status, 200);
    const gBuf = rGraph.headers['content-encoding'] === 'br' ? brotliDecompressSync(rGraph.buf) : rGraph.buf;
    const gJson = JSON.parse(gBuf.toString('utf8'));
    assert.equal(gJson.ok, true);
    assert.ok(gJson.nodes.some((n) => n.label === 'Ghislain' && n.type === 'character'));
    assert.ok(gJson.nodes.some((n) => n.label === 'Vanessa' && n.type === 'character'));
    assert.ok(gJson.edges.length >= 1, 'should connect co-appearing characters');

    // 6. Native .webp panel serves X-Comix-Image-Mode: webp-native with zero .anvil_cache/vp8l transcode
    const nativeWebpPath = path.join(chRib, 'RIBBON_P0002_ch001.webp');
    await makeSyntheticGraphic(nativeWebpPath, 600, 800, 'WEBP', true);
    const rNative = await rawHttpReq(port, '/img/ch001/01_ribbon_panels/RIBBON_P0002_ch001.webp?fmt=webp');
    assert.equal(rNative.status, 200);
    assert.equal(rNative.headers['content-type'], 'image/webp');
    assert.equal(rNative.headers['x-comix-image-mode'], 'webp-native');
    const nHdr = parseImageHeader(rNative.buf);
    assert.equal(nHdr.codec, 'VP8L');
    assert.equal(nHdr.lossless, true);
    assert.equal(nHdr.width, 600);
    assert.equal(nHdr.height, 800);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    handler.close?.();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
