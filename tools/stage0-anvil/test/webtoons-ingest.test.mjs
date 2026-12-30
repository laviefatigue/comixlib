import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { test } from 'node:test';
import { deriveChapterId, extractHtmlImageUrls } from '../lib/ingest.mjs';
import { createLibraryManager } from '../lib/library-manager.mjs';

const episode1 = 'https://www.webtoons.com/en/action/the-regressed-mercenary-has-a-plan/episode-1-/viewer?title_no=7261&episode_no=1';
const episode2 = 'https://www.webtoons.com/en/action/the-regressed-mercenary-has-a-plan/episode-2/viewer?title_no=7261&episode_no=2';

test('viewer scopes lazy images and retains wide tail slices, not carousel thumbnails', () => {
  const html = '<img src="/thumb_Episode_2.jpg">' +
    '<div class="_images" id="_imageList">' +
    '<img src="/bg_transparency.png" data-url="https://cdn.example/001.jpg?type=q90" width="800" height="1280">' +
    '<img src="/bg_transparency.png" data-url="https://cdn.example/002.jpg?type=q90" width="800" height="48.0">' +
    '<img src="/icon.png" width="20" height="20"></div>' +
    '<img src="/thumb_Episode_1.jpg">';
  assert.deepEqual(extractHtmlImageUrls(html, episode1), [
    'https://cdn.example/001.jpg?type=q90', 'https://cdn.example/002.jpg?type=q90',
  ]);
  const malformed = '<div ' + 'x'.repeat(25000) + '<div id="_imageList"><img src="/real.jpg"></div>';
  assert.deepEqual(extractHtmlImageUrls(malformed, episode1), [new URL('/real.jpg', episode1).href]);
});

test('Webtoons episode numbers derive chapter IDs', () => {
  assert.equal(deriveChapterId(episode1), 'ch1');
  assert.equal(deriveChapterId(episode2), 'ch2');
});

test('manager forwards origin referer and stages all images in source order', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'webtoons-ingest-'));
  const hits = [];
  const server = createServer((req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port + '/';
    if (req.url === '/viewer') {
      res.setHeader('content-type', 'text/html');
      res.end('<div id="_imageList">' + [1, 2, 3, 4, 5, 6, 7].map((i) =>
        '<img src="/bg_transparency.png" data-url="/page_' + i + '.jpg?type=q90" width="800" height="32">').join('') + '</div><img src="/thumb_Episode_2.jpg">');
      return;
    }
    hits.push({ url: req.url, referer: req.headers.referer, accept: req.headers.accept, agent: req.headers['user-agent'] });
    if (req.headers.referer !== origin) { res.writeHead(403).end('hotlink blocked'); return; }
    const index = Number(req.url.match(/page_(\d+)/)?.[1]);
    setTimeout(() => { res.setHeader('content-type', 'image/jpeg'); res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, index])); }, (8 - index) * 8);
  });
  const mgr = createLibraryManager({ libraryDir: root, defaultSeriesDir: path.join(root, 'Webtoons_Test') });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await mgr.createSeries({ name: 'Webtoons Test', slug: 'Webtoons_Test', actor: 'cli' });
    const result = await mgr.ingestChapter('Webtoons_Test', {
      chapter: 'ch001', sourceUrl: 'http://127.0.0.1:' + server.address().port + '/viewer', runSlice: false, actor: 'cli',
    });
    assert.equal(result.result?.staged_pages ?? result.staged_pages, 7);
    const dir = path.join(root, 'Webtoons_Test', 'ch001', '00_source_as_is');
    const names = (await readdir(dir)).filter((name) => name.endsWith('.jpg')).sort();
    assert.deepEqual(names, [1, 2, 3, 4, 5, 6, 7].map((i) => 'page_00' + i + '.jpg'));
    for (let i = 0; i < names.length; i++) assert.equal((await readFile(path.join(dir, names[i])))[11], i + 1);
    assert.equal(hits.length, 7);
    assert.ok(hits.every((hit) => hit.referer === 'http://127.0.0.1:' + server.address().port + '/'));
    assert.ok(hits.every((hit) => hit.accept.includes('image/avif') && hit.agent.includes('Mozilla/5.0')));
  } finally {
    mgr.closeAll();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});


test('manager retries transient transport errors and rejects HTML disguised as an image', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'webtoons-retry-'));
  const attempts = new Map();
  const server = createServer((req, res) => {
    const count = (attempts.get(req.url) || 0) + 1;
    attempts.set(req.url, count);
    if (req.url === '/retry.jpg' && count === 1) { req.socket.destroy(); return; }
    if (req.url === '/html.jpg') { res.setHeader('content-type', 'image/jpeg'); res.end('<html>Error from CDN</html>'); return; }
    res.setHeader('content-type', 'image/jpeg');
    res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, count]));
  });
  const mgr = createLibraryManager({ libraryDir: root, defaultSeriesDir: path.join(root, 'Retry_Test') });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await mgr.createSeries({ name: 'Retry Test', slug: 'Retry_Test', actor: 'cli' });
    const base = 'http://127.0.0.1:' + server.address().port;
    const result = await mgr.ingestChapter('Retry_Test', { chapter: 'ch001', sourceUrls: [base + '/retry.jpg'], runSlice: false });
    assert.equal(result.result?.staged_pages ?? result.staged_pages, 1);
    assert.equal(attempts.get('/retry.jpg'), 2);
    await assert.rejects(mgr.ingestChapter('Retry_Test', { chapter: 'ch002', sourceUrls: [base + '/html.jpg'], runSlice: false }), /Invalid image data/);
    assert.deepEqual((await readdir(path.join(root, 'Retry_Test', 'ch002', '00_source_as_is'))).filter(x => x.startsWith('page_')), []);
  } finally {
    mgr.closeAll();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
});
