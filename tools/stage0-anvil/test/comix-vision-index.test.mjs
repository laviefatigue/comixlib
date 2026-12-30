import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createAdminStore } from '../lib/admin-settings.mjs';
import { openSeriesDb } from '../lib/series-db.mjs';
import { indexVision, parseArgs } from '../comix-vision-index.mjs';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-vision-cli-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const seriesDir = path.join(root, 'Comix_Vision_Fixture');
  const ribbon = path.join(seriesDir, 'ch001', '01_ribbon_panels');
  await fs.mkdir(ribbon, { recursive: true });
  await fs.writeFile(path.join(ribbon, 'RIBBON_P0001_ch001.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  await fs.writeFile(path.join(ribbon, 'ribbon_manifest.json'), JSON.stringify({ panels: [{ event_id: 'RIBBON_P0001', event_seq: 1, image_file: '01_ribbon_panels/RIBBON_P0001_ch001.png' }] }));
  return { root, seriesDir };
}

for (const provider of ['ollama', 'openai']) {
  test(provider + ' standalone vision indexes scene, canonical entities, sightings and dialogue through localhost only', async (t) => {
    const { root, seriesDir } = await fixture(t);
    const requests = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      requests.push({ url: req.url, body: JSON.parse(raw), auth: req.headers.authorization });
      const panels = { panels: [{ index: 0, objective_action: 'Cecil raises his sword.', panel_role: 'art', shot_type: 'medium', people: [{ name: 'Cecil Perdium' }], objects: [{ name: 'Steel Sword' }], spoken_lines: [{ verbatim_text: 'Stand back!', speaker: 'Cecil Perdium' }] }] };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(provider === 'ollama' ? { message: { content: JSON.stringify(panels) } } : { choices: [{ message: { content: JSON.stringify(panels) } }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const endpoint = 'http://127.0.0.1:' + server.address().port;
    const admin = createAdminStore({ libraryDir: root });
    admin.updateSettings({ execution_mode: 'hybrid_guarded', tasks: { scene_scan: true }, providers: { [provider]: { base_url: endpoint, model: 'fixture-model' } } });
    admin.close();
    const oldKey = process.env.OPENAI_API_KEY;
    if (provider === 'openai') process.env.OPENAI_API_KEY = 'fixture-only-token';
    t.after(() => { if (oldKey === undefined) delete process.env.OPENAI_API_KEY; else process.env.OPENAI_API_KEY = oldKey; });
    const dry = await indexVision({ seriesDir, libraryDir: root, provider, chapters: 'ch001', dryRun: true });
    assert.equal(dry.panels, 1);
    assert.equal(requests.length, 0);
    const result = await indexVision({ seriesDir, libraryDir: root, provider, chapters: 'ch001', batchSize: 1 });
    assert.equal(result.indexed, 1);
    assert.equal(requests.length, 1, 'only the mock localhost endpoint may be reached');
    const req = requests[0];
    assert.equal(req.url, provider === 'ollama' ? '/api/chat' : '/chat/completions');
    assert.equal(req.body.model, 'fixture-model');
    if (provider === 'ollama') assert.match(req.body.messages[0].images[0], /^[A-Za-z0-9+/=]+$/);
    else {
      assert.match(req.body.messages[0].content[1].image_url.url, /^data:image\/png;base64,/);
      assert.equal(req.auth, 'Bearer fixture-only-token');
    }
    const { db } = openSeriesDb(seriesDir);
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM panel_scenes').get().n, 1);
      assert.equal(db.prepare('SELECT objective_action FROM panel_scenes').get().objective_action, 'Cecil raises his sword.');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM entities').get().n, 2);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM panel_sightings').get().n, 2);
      assert.equal(db.prepare('SELECT verbatim_text FROM spoken_lines').get().verbatim_text, 'Stand back!');
    } finally { db.close(); }
    await indexVision({ seriesDir, libraryDir: root, provider, chapters: 'ch001', batchSize: 1 });
    const check = openSeriesDb(seriesDir);
    try {
      for (const table of ['panel_scenes', 'spoken_lines', 'entities', 'panel_sightings']) assert.equal(check.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, table === 'entities' || table === 'panel_sightings' ? 2 : 1);
    } finally { check.db.close(); }
    assert.equal(requests.length, 2);
  });
}

test('CLI validates arguments and rejects unsafe providers', () => {
  assert.equal(parseArgs(['--series-dir', 'folder', '--batch-size', '3', '--dry-run']).batchSize, 3);
  assert.throws(() => parseArgs(['--series-dir', 'folder', '--provider', 'untrusted']), /provider must/);
  assert.throws(() => parseArgs(['--series-dir', 'folder', '--batch-size', '0']), /batch-size/);
});
