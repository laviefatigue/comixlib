import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLineupHandler } from '../lib/story-lineup-data.mjs';
import { openSeriesDb, setCleanupMark, applySplit, listEvents, closePythonWorkers } from '../lib/series-db.mjs';

const execFileAsync = promisify(execFile);

async function makeSyntheticPanels(ribDir) {
  const py = [
    'import os, sys',
    'from PIL import Image, ImageDraw',
    'out_dir = sys.argv[1]',
    '# Panel 1: tall 900x2800 with two distinct artwork boxes separated by a 160px pure white gutter',
    'im1 = Image.new("RGB", (900, 2800), (255, 255, 255))',
    'd1 = ImageDraw.Draw(im1)',
    'd1.rectangle([40, 40, 860, 1280], fill=(35, 55, 95), outline=(10, 10, 10), width=6)',
    'd1.ellipse([220, 260, 680, 980], fill=(210, 140, 80))',
    'd1.rectangle([40, 1500, 860, 2740], fill=(95, 35, 55), outline=(10, 10, 10), width=6)',
    'd1.polygon([(200, 2600), (450, 1700), (700, 2600)], fill=(230, 210, 90))',
    'im1.save(os.path.join(out_dir, "RIBBON_P0001_ch901.webp"), format="WEBP", lossless=True)',
    '# Panel 2: normal 900x1100 single art panel',
    'im2 = Image.new("RGB", (900, 1100), (30, 35, 48))',
    'd2 = ImageDraw.Draw(im2)',
    'd2.rectangle([60, 60, 840, 1040], fill=(60, 80, 110), outline=(200, 200, 210), width=4)',
    'im2.save(os.path.join(out_dir, "RIBBON_P0002_ch901.webp"), format="WEBP", lossless=True)',
  ].join('\n');
  await execFileAsync('python', ['-c', py, ribDir]);
}

async function httpJson(port, method, urlPath, bodyObj = null) {
  return await new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode, json, text });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('Staged Run Auto scans watermarks + cuts + bubbles, holds cut-flagged panels from Wiki, and logs cut training trials', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-auto-queue-'));
  const seriesDir = path.join(tmp, 'Test_Series');
  const ribDir = path.join(seriesDir, 'ch901', '01_ribbon_panels');
  await fs.mkdir(ribDir, { recursive: true });
  await makeSyntheticPanels(ribDir);

  const manifest = {
    schema: 'comix-ribbon-manifest/1.0',
    chapter: 'ch901',
    panels: [
      {
        event_id: 'RIBBON_P0001',
        event_seq: 1,
        image_file: '01_ribbon_panels/RIBBON_P0001_ch901.webp',
        width_px: 900,
        height_px: 2800,
        flags: [],
      },
      {
        event_id: 'RIBBON_P0002',
        event_seq: 2,
        image_file: '01_ribbon_panels/RIBBON_P0002_ch901.webp',
        width_px: 900,
        height_px: 1100,
        flags: [],
      },
    ],
  };
  await fs.writeFile(path.join(ribDir, 'ribbon_manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

  const handler = createLineupHandler({ seriesDir, libraryDir: tmp });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    // 1. Run Auto synchronously on ch901 (fresh chapter with no watermark or bubble cache)
    const runRes = await httpJson(port, 'POST', '/api/ops/run-queue', {
      chapter: 'ch901',
      sync: true,
    });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.json?.ok, true);
    const sum = runRes.json.summary;
    assert.equal(sum.wm_chapters_scanned, 1, 'should scan watermarks for fresh chapter');
    assert.equal(sum.bubble_chapters_scanned, 1, 'should scan speech bubbles for fresh chapter');
    assert.equal(sum.cut_trials_run, 1, 'should run auto-cut trial on tall 2800px panel');
    assert.equal(sum.splits_detected, 1, 'should detect 2 segments across the white gutter');
    assert.equal(sum.scene_review_remaining, 1, 'should hold back cut-flagged P0001 from Wiki, leaving only P0002 for Wiki');
    assert.ok(existsSync(path.join(ribDir, 'ribbon_watermarks.json')), 'ribbon_watermarks.json written');
    assert.ok(existsSync(path.join(ribDir, 'ribbon_bubbles.json')), 'ribbon_bubbles.json written');

    // 2. Verify P0001 got marked needs_split and cut.auto_trial event was recorded
    const { db } = openSeriesDb(seriesDir);
    try {
      const evs = listEvents(db, { chapter: 'ch901', limit: 50 });
      const trial = evs.find((e) => e.event_type === 'cut.auto_trial' && e.item_key === 'ribbon:ch901:RIBBON_P0001');
      assert.ok(trial, 'cut.auto_trial event should be logged in SQLite');
      assert.equal(trial.payload.flagged_for_review, true);
      assert.equal(trial.payload.predicted_segment_count, 2);
      assert.ok(trial.payload.predicted_cut_ys.length === 1);

      // 3. Human applies manual split on P0001 -> verify cut.manual_override links to trial
      await applySplit(
        db,
        seriesDir,
        {
          key: 'ribbon:ch901:RIBBON_P0001',
          kind: 'ribbon',
          chapter: 'ch901',
          id: 'RIBBON_P0001',
          orig_image_rel: 'ch901/01_ribbon_panels/RIBBON_P0001_ch901.webp',
        },
        trial.payload.predicted_cut_ys[0],
        'ui',
      );
      const evsAfterSplit = listEvents(db, { chapter: 'ch901', limit: 50 });
      const overrideSplit = evsAfterSplit.find(
        (e) => e.event_type === 'cut.manual_override' && e.item_key === 'ribbon:ch901:RIBBON_P0001',
      );
      assert.ok(overrideSplit, 'cut.manual_override should be logged on manual split');
      assert.equal(overrideSplit.payload.prior_trial_event_id, trial.id);
      assert.equal(overrideSplit.payload.outcome, 'confirmed');

      // 4. False-positive capture: mark P0002 needs_split then clear it as human
      setCleanupMark(db, 'ribbon:ch901:RIBBON_P0002', 'needs_split', true, { chapter: 'ch901', actor: 'queue_runner' });
      setCleanupMark(db, 'ribbon:ch901:RIBBON_P0002', 'needs_split', false, { chapter: 'ch901', actor: 'ui' });
      const evsAfterClear = listEvents(db, { chapter: 'ch901', limit: 50 });
      const fp = evsAfterClear.find(
        (e) => e.event_type === 'cut.manual_override' && e.item_key === 'ribbon:ch901:RIBBON_P0002',
      );
      assert.ok(fp, 'false_positive override should be logged when human dismisses needs_split');
      assert.equal(fp.payload.outcome, 'false_positive');
    } finally {
      if (typeof db?.close === 'function') db.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await handler.close?.();
    closePythonWorkers();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
  }
});
