import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createLineupHandler } from '../lib/story-lineup-data.mjs';
import { openSeriesDb } from '../lib/series-db.mjs';
import { ensureGraphSchema, upsertPanelScene, mintEntity } from '../lib/story-graph.mjs';
import { createJobEngine, ScopeBusyError } from '../lib/job-engine.mjs';

const execFileAsync = promisify(execFile);

async function makeTestPng(filePath, w = 600, h = 900, rgb = [50, 80, 120]) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const py = [
    'from PIL import Image, ImageDraw',
    `im = Image.new("RGB", (${w}, ${h}), (${rgb[0]}, ${rgb[1]}, ${rgb[2]}))`,
    'd = ImageDraw.Draw(im)',
    `d.rectangle([20, 20, ${w - 20}, ${Math.floor(h / 2) - 40}], fill=(120, 60, 80))`,
    `d.rectangle([0, ${Math.floor(h / 2) - 25}, ${w}, ${Math.floor(h / 2) + 25}], fill=(255, 255, 255))`,
    `d.rectangle([20, ${Math.floor(h / 2) + 40}, ${w - 20}, ${h - 20}], fill=(60, 110, 90))`,
    `im.save(r"${filePath}")`,
  ].join('\n');
  await execFileAsync('python', ['-c', py]);
}

async function createMultiSeriesTempRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-backend-'));
  const libDir = path.join(root, 'library');
  const seriesA = path.join(libDir, 'Series_Alpha');
  const ch115Src = path.join(seriesA, 'ch115', '00_source_as_is');
  const ch115Rib = path.join(seriesA, 'ch115', '01_ribbon_panels');
  await fs.mkdir(ch115Src, { recursive: true });
  await fs.mkdir(ch115Rib, { recursive: true });

  await makeTestPng(path.join(ch115Src, 'page_001.png'), 600, 900, [40, 60, 90]);
  await makeTestPng(path.join(ch115Rib, 'RIBBON_P0001_ch115.png'), 600, 900, [40, 60, 90]);
  await fs.writeFile(
    path.join(ch115Rib, 'ribbon_manifest.json'),
    JSON.stringify({
      chapter: 'ch115',
      panels: [
        {
          event_id: 'RIBBON_P0001',
          event_seq: 1,
          image_file: '01_ribbon_panels/RIBBON_P0001_ch115.png',
          file_name: 'RIBBON_P0001_ch115.png',
          width_px: 600,
          height_px: 900,
        },
      ],
    }, null, 2),
  );

  // Seed a rich Objective Scene record on Series_Alpha ch115:RIBBON_P0001
  const { db } = openSeriesDb(seriesA);
  ensureGraphSchema(db);
  upsertPanelScene(db, {
    panel_key: 'ribbon:ch115:RIBBON_P0001',
    chapter: 'ch115',
    panel_seq: 1,
    panel_role: 'art',
    shot_type: 'wide',
    camera_angle: 'eye_level',
    setting_name: 'Fortress Battlements',
    setting_visual: 'Stone ramparts overlooking smoke-filled valley',
    people: [{ entity_id: null, name: 'Rampart Soldier', pose_action: 'aiming cannon', position: 'upper' }],
    objects: [{ entity_id: null, name: 'Siege Cannon', category: 'weapon', state: 'firing' }],
    visual_fx: [{ kind: 'explosion', description: 'Orange muzzle flash' }],
    lighting_mood: 'Fiery twilight',
    objective_action: 'Rampart cannon fires in the upper half while explosions erupt below.',
    continuity_note: 'Continuous barrage sequence',
  }, { actor: 'test' });
  db.close();

  // Also create an external drop folder of raw chapter images to test scoped ingest
  const dropDir = path.join(root, 'incoming_ch001');
  await makeTestPng(path.join(dropDir, '01.png'), 600, 700, [70, 50, 100]);
  await makeTestPng(path.join(dropDir, '02.png'), 600, 700, [50, 90, 70]);

  return { root, libDir, seriesA, dropDir };
}

test('JobEngine enforces per-scope mutex while allowing disjoint scopes concurrently', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-jobs-'));
  try {
    const { db, dbPath } = openSeriesDb(dir);
    const engine = createJobEngine({ db, dbPath, seriesSlug: 'Test_Series' });

    let releaseFirst;
    const gate = new Promise((resolve) => { releaseFirst = resolve; });

    const p1 = engine.runJob(
      { scopeType: 'chapter', scopeId: 'ch001', actionType: 'ingest_chapter', label: 'Ingest ch001' },
      async (ctx) => {
        ctx.step('Working on ch001', 50);
        await gate;
        return { _summary: 'ch001 done' };
      },
    );

    // Same scope MUST fail with ScopeBusyError (409)
    await assert.rejects(
      () => engine.runJob(
        { scopeType: 'chapter', scopeId: 'ch001', actionType: 'ingest_chapter', label: 'Duplicate ch001' },
        async () => ({ _summary: 'should not run' }),
      ),
      (err) => err instanceof ScopeBusyError && err.statusCode === 409,
    );

    // Different chapter scope MUST succeed concurrently without blocking!
    const r2 = await engine.runJob(
      { scopeType: 'chapter', scopeId: 'ch002', actionType: 'ingest_chapter', label: 'Ingest ch002' },
      async (ctx) => {
        ctx.step('Working on ch002', 60);
        return { _summary: 'ch002 done' };
      },
    );
    assert.equal(r2.job.status, 'succeeded');
    assert.equal(r2.receipt.scope_id, 'ch002');

    releaseFirst();
    const r1 = await p1;
    assert.equal(r1.job.status, 'succeeded');
    assert.equal(r1.receipt.summary, 'ch001 done');

    const jobs = engine.listJobs({ limit: 10 });
    assert.equal(jobs.length, 2);
    engine.close();
    db.close();
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('Multi-series isolation, scoped chapter ingest, split cascade with parent reference, and symmetric lock/unlock', async () => {
  const { root, libDir, seriesA, dropDir } = await createMultiSeriesTempRoot();
  const handler = createLineupHandler({ seriesDir: seriesA, libraryDir: libDir });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Library lists Series_Alpha and allows creating isolated Series_Beta
    const lib1 = await (await fetch(base + '/api/library/series')).json();
    assert.equal(lib1.ok, true);
    assert.equal(lib1.series.some((s) => s.slug === 'Series_Alpha'), true);

    const crtRes = await fetch(base + '/api/library/series', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Series Beta' }),
    });
    assert.equal(crtRes.status, 201);
    const crtJson = await crtRes.json();
    assert.equal(crtJson.created.slug, 'Series_Beta');

    // 2. Scoped chapter ingest into Series_Beta (ch001) does NOT leak into Series_Alpha
    const ingRes = await fetch(base + '/api/library/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ series: 'Series_Beta', chapter: '1', source_path: dropDir, run_slice: true }),
    });
    const ingJson = await ingRes.json();
    assert.equal(ingRes.status, 200);
    assert.equal(ingJson.ok, true);
    assert.equal(ingJson.ingested.chapter, 'ch001');
    assert.equal(ingJson.ingested.staged_pages, 2);
    assert.ok(ingJson.receipt.job_id);
    assert.ok(ingJson.receipt.event_id >= 1);

    // Duplicate ingest without overwrite=true MUST be refused (409) to protect existing chapters!
    const dupIng = await fetch(base + '/api/library/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ series: 'Series_Beta', chapter: 'ch001', source_path: dropDir }),
    });
    assert.equal(dupIng.status, 409);

    // Verify strict series isolation
    const catAlpha = await (await fetch(base + '/api/catalog?series=Series_Alpha')).json();
    const catBeta = await (await fetch(base + '/api/catalog?series=Series_Beta')).json();
    assert.deepEqual(catAlpha.chapters.map((c) => c.chapter), ['ch115']);
    assert.deepEqual(catBeta.chapters.map((c) => c.chapter), ['ch001']);

    // 3. Split Cascade on Series_Alpha RIBBON_P0001 carries parent scene reference to _a and _b + rebuilds wikis
    const splitRes = await fetch(base + '/api/ops/split?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'ribbon:ch115:RIBBON_P0001', y: 450, cascade: true }),
    });
    const splitJson = await splitRes.json();
    assert.equal(splitRes.status, 200);
    assert.equal(splitJson.ok, true);
    assert.ok(splitJson.receipt?.job_id);
    assert.equal(splitJson.cascade.seeded.had_parent_scene, true);
    assert.equal(splitJson.cascade.seeded.seeded_children.length, 2);

    const kidA = splitJson.catalog.ribbon_panels.find((p) => p.key === 'ribbon:ch115:RIBBON_P0001_a');
    const kidB = splitJson.catalog.ribbon_panels.find((p) => p.key === 'ribbon:ch115:RIBBON_P0001_b');
    assert.ok(kidA && kidB, 'Both split children must appear in catalog');
    assert.equal(kidA.scene.qa_status, 'inherited_draft');
    assert.equal(kidA.parent_scene_ref.setting_name, 'Fortress Battlements');
    assert.equal(kidA.cleanup_marks.includes('needs_scene_scan'), true);
    assert.equal(kidA.pipeline.s4_scene, 'NEEDS_ACTION', 'Inherited draft must NOT falsely report green PASS');

    // Saving refined scene on kidA clears needs_scene_scan and flips S4 to PASS
    const saveSceneRes = await fetch(base + '/api/scene/upsert?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        panel_key: kidA.key,
        chapter: 'ch115',
        setting_name: 'Fortress Battlements',
        objective_action: 'Upper rampart cannon erupts with orange muzzle flash.',
      }),
    });
    const saveSceneJson = await saveSceneRes.json();
    assert.equal(saveSceneJson.ok, true);
    assert.ok(saveSceneJson.receipt?.event_id >= 1);
    const kidAAfter = saveSceneJson.catalog.ribbon_panels.find((p) => p.key === kidA.key);
    assert.equal(kidAAfter.cleanup_marks.includes('needs_scene_scan'), false);
    assert.equal(kidAAfter.pipeline.s4_scene, 'PASS');

    // 4. Symmetric Verify -> Lock -> Unlock on Series_Alpha ch115
    await fetch(base + '/api/order/verify?series=Series_Alpha', {


      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch115' }),
    });
    const lockJson = await (await fetch(base + '/api/order/lock?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch115' }),
    })).json();
    assert.equal(lockJson.ok, true);
    assert.equal(lockJson.order_status, 'ORDER_VERIFIED');

    const unlockJson = await (await fetch(base + '/api/order/unlock?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapter: 'ch115' }),
    })).json();
    assert.equal(unlockJson.ok, true);
    assert.equal(unlockJson.order_status, 'ORDER_WARN');

    // 5. Jobs & Storage Status endpoints report isolated jobs per series
    const jobsAlpha = await (await fetch(base + '/api/jobs?series=Series_Alpha')).json();
    const jobsBeta = await (await fetch(base + '/api/jobs?series=Series_Beta')).json();
    assert.equal(jobsAlpha.ok, true);
    assert.equal(jobsBeta.ok, true);
    assert.equal(jobsAlpha.jobs.some((j) => j.action_type === 'split_panel'), true);
    assert.equal(jobsAlpha.jobs.some((j) => j.action_type === 'ingest_chapter'), false, 'Beta ingest job must NOT leak into Alpha');
    assert.equal(jobsBeta.jobs.some((j) => j.action_type === 'ingest_chapter'), true);

    const storageAlpha = await (await fetch(base + '/api/storage/status?series=Series_Alpha')).json();
    assert.equal(storageAlpha.ok, true);
    assert.equal(storageAlpha.storage.journal_mode, 'WAL');
    assert.ok(storageAlpha.storage.total_events > 0);
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});

test('Agnostic panel tags, chapter skip detection, scoped multi-chapter actions, and Character Reference Web API', async () => {
  const { root, libDir, seriesA } = await createMultiSeriesTempRoot();
  // Add ch117 (intentionally skipping ch116!) so chapter_skips detects the missing ch116
  const ch117Src = path.join(seriesA, 'ch117', '00_source_as_is');
  const ch117Rib = path.join(seriesA, 'ch117', '01_ribbon_panels');
  await fs.mkdir(ch117Src, { recursive: true });
  await fs.mkdir(ch117Rib, { recursive: true });
  await makeTestPng(path.join(ch117Src, 'page_001.png'), 600, 900, [90, 40, 60]);
  await makeTestPng(path.join(ch117Rib, 'RIBBON_P0001_ch117.png'), 600, 900, [90, 40, 60]);
  await fs.writeFile(
    path.join(ch117Rib, 'ribbon_manifest.json'),
    JSON.stringify({
      chapter: 'ch117',
      panels: [
        { event_id: 'RIBBON_P0001', event_seq: 1, image_file: '01_ribbon_panels/RIBBON_P0001_ch117.png', file_name: 'RIBBON_P0001_ch117.png', width_px: 600, height_px: 900 },
      ],
    }, null, 2),
  );

  // Register Ghislain Perdium entity + sighting on ch117:RIBBON_P0001
  const { db } = openSeriesDb(seriesA);
  ensureGraphSchema(db);
  const { entity: gh } = await mintEntity(db, seriesA, {
    bucket: 'people',
    canonicalName: 'Ghislain Perdium',
    chapter: 'ch117',
    titles: ['Baron of Fenris'],
  });
  upsertPanelScene(db, {
    panel_key: 'ribbon:ch117:RIBBON_P0001',
    chapter: 'ch117',
    panel_seq: 1,
    panel_role: 'art',
    shot_type: 'close_up',
    camera_angle: 'side_profile',
    setting_name: 'Battlefield Ridge',
    people: [{ entity_id: gh.entity_id, name: 'Ghislain Perdium', pose_action: 'Standing in right side profile gripping Fenris Greatsword', wardrobe: 'Dark cloak and armor' }],
    objects: [{ entity_id: null, name: 'Fenris Greatsword', category: 'weapon', holder: 'Ghislain Perdium' }],
    visual_fx: [],
    objective_action: 'Ghislain glances sideways with his greatsword raised.',
  }, { actor: 'test' });
  db.close();

  const handler = createLineupHandler({ seriesDir: seriesA, libraryDir: libDir });
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Catalog exposes tag_taxonomy, auto-derived agnostic_tags, and chapter_skips (ch116 missing between ch115 and ch117)
    const cat = await (await fetch(base + '/api/catalog?series=Series_Alpha')).json();
    assert.ok(Array.isArray(cat.tag_taxonomy) && cat.tag_taxonomy.length >= 15);
    assert.equal(cat.chapter_skips.length, 1);
    assert.deepEqual(cat.chapter_skips[0].missing, ['ch116']);

    const p117 = cat.ribbon_panels.find((p) => p.key === 'ribbon:ch117:RIBBON_P0001');
    assert.ok(p117.agnostic_tags.includes('face_close_up'));
    assert.ok(p117.agnostic_tags.includes('side_profile'));
    assert.ok(p117.agnostic_tags.includes('part_weapon_prop'));
    assert.ok(p117.agnostic_tags.includes('clean_art_no_text'));

    // 2. Toggle agnostic tag persistently via POST /api/ops/tags
    const tagRes = await fetch(base + '/api/ops/tags?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: p117.key, chapter: 'ch117', tag: 'low_angle', enabled: true }),
    });
    const tagJson = await tagRes.json();
    assert.equal(tagRes.status, 200);
    assert.ok(tagJson.receipt?.event_id >= 1);
    const p117After = tagJson.catalog.ribbon_panels.find((p) => p.key === p117.key);
    assert.ok(p117After.agnostic_tags.includes('low_angle'));

    // 3. Scoped batch verify + lock on ONLY ['ch117'] leaves ch115 UNCHECKED
    const ver117 = await (await fetch(base + '/api/order/verify?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: ['ch117'] }),
    })).json();
    assert.equal(ver117.ok, true);
    assert.equal(ver117.catalog.chapters.find((c) => c.chapter === 'ch117').order_status, 'ORDER_READY');
    assert.equal(ver117.catalog.chapters.find((c) => c.chapter === 'ch115').order_status, 'UNCHECKED');

    const lock117 = await (await fetch(base + '/api/order/lock?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: ['ch117'] }),
    })).json();
    assert.equal(lock117.ok, true);
    assert.equal(lock117.catalog.chapters.find((c) => c.chapter === 'ch117').order_status, 'ORDER_VERIFIED');
    assert.equal(lock117.catalog.chapters.find((c) => c.chapter === 'ch115').order_status, 'UNCHECKED');

    // 4. Entity Index + Character Reference Web + persistent ref-part update
    const entIdx = await (await fetch(base + '/api/entities/index?series=Series_Alpha')).json();
    assert.equal(entIdx.ok, true);
    assert.ok(entIdx.entities.some((e) => e.entity_id === gh.entity_id && e.panel_count >= 1));

    const webRes = await (await fetch(base + `/api/entities/web?series=Series_Alpha&entity=${gh.entity_id}`)).json();
    assert.equal(webRes.ok, true);
    assert.equal(webRes.web.hub.name, 'Ghislain Perdium');
    assert.equal(webRes.web.nodes.length, 1);
    assert.ok(webRes.web.nodes[0].parts_shown.includes('weapon_prop'));
    assert.equal(webRes.web.nodes[0].view_angle, 'profile');

    const updRef = await (await fetch(base + '/api/entities/ref-update?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entity_id: gh.entity_id,
        panel_key: p117.key,
        chapter: 'ch117',
        parts: ['face', 'torso', 'weapon_prop', 'full_body'],
        view_angle: 'low',
        pinned: true,
      }),
    })).json();
    assert.equal(updRef.ok, true);
    assert.equal(updRef.web.hub.pinned_count, 1);

    // 5. Background execution (202 Accepted) runs non-blocking and completes cleanly in SQLite action_jobs
    const bgRes = await fetch(base + '/api/pipeline/reconcile?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: ['ch117'], background: true }),
    });
    const bgJson = await bgRes.json();
    assert.equal(bgRes.status, 202);
    assert.equal(bgJson.ok, true);
    assert.equal(bgJson.background, true);
    assert.ok(bgJson.job?.job_id);

    // Poll until background job settles to succeeded
    let finalJob = null;
    for (let i = 0; i < 40; i++) {
      const jr = await (await fetch(base + '/api/jobs?series=Series_Alpha&limit=10')).json();
      finalJob = (jr.jobs || []).find((j) => j.job_id === bgJson.job.job_id);
      if (finalJob && finalJob.status !== 'running' && finalJob.status !== 'queued') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(finalJob?.status, 'succeeded');

    // 6. Targeted run-queue returns exact affected_keys on 202 job & completes cleanly
    const qRes = await fetch(base + '/api/ops/run-queue?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: ['ch117'], target_keys: ['ribbon:ch117:RIBBON_P0001'], background: true }),
    });
    const qJson = await qRes.json();
    assert.equal(qRes.status, 202);
    assert.equal(qJson.ok, true);
    assert.ok(Array.isArray(qJson.job?.affected_keys));

    // Poll until queue job settles
    let qDone = null;
    for (let i = 0; i < 40; i++) {
      const jr = await (await fetch(base + '/api/jobs?series=Series_Alpha&limit=10')).json();
      qDone = (jr.jobs || []).find((j) => j.job_id === qJson.job.job_id);
      if (qDone && qDone.status !== 'running' && qDone.status !== 'queued') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(qDone?.status, 'succeeded');
    assert.ok(Array.isArray(qDone?.result?.outcomes));

    // 6b. Batch approve-drafts endpoint succeeds in background with affected_keys
    const appRes = await fetch(base + '/api/scene/approve-drafts?series=Series_Alpha', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chapters: ['ch117'], background: true }),
    });
    const appJson = await appRes.json();
    assert.equal(appRes.status, 202);
    assert.equal(appJson.ok, true);
    assert.ok(Array.isArray(appJson.job?.affected_keys));
    let appDone = null;
    for (let i = 0; i < 40; i++) {
      const jr = await (await fetch(base + '/api/jobs?series=Series_Alpha&limit=10')).json();
      appDone = (jr.jobs || []).find((j) => j.job_id === appJson.job.job_id);
      if (appDone && appDone.status !== 'running' && appDone.status !== 'queued') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(appDone?.status, 'succeeded');

    // 7. Hierarchical temp-lock: overlapping panel & chapter jobs reject with 409 SCOPE_BUSY
    const { createJobEngine, ScopeBusyError } = await import('../lib/job-engine.mjs');
    const { db: lockDb, dbPath: lockDbPath } = openSeriesDb(seriesA);
    try {
      const eng = createJobEngine({ db: lockDb, dbPath: lockDbPath, seriesSlug: 'LockTest' });
      let releaseFirst;
      const blocker = new Promise((r) => { releaseFirst = r; });
      const { job: activePanelJob, done: firstP } = eng.startBackgroundJob(
        { scopeType: 'panel', scopeId: 'ribbon:ch117:RIBBON_P0001', actionType: 'split_panel', label: 'Split P0001' },
        async () => { await blocker; return { _summary: 'done' }; },
      );
      assert.deepEqual(activePanelJob.affected_keys, ['ribbon:ch117:RIBBON_P0001']);
      assert.deepEqual(activePanelJob.affected_chapters, ['ch117']);

      assert.throws(
        () => eng.startBackgroundJob({ scopeType: 'panel', scopeId: 'ribbon:ch117:RIBBON_P0001', actionType: 'rotate_panel', label: 'Rotate P0001' }, async () => ({})),
        (err) => err instanceof ScopeBusyError && err.statusCode === 409,
      );
      assert.throws(
        () => eng.startBackgroundJob({ scopeType: 'chapter', scopeId: 'ch117', actionType: 'reorder', label: 'Reorder ch117', locksChapter: true }, async () => ({})),
        (err) => err instanceof ScopeBusyError && err.statusCode === 409,
      );
      const { job: otherJob, done: otherP } = eng.startBackgroundJob(
        { scopeType: 'panel', scopeId: 'ribbon:ch117:RIBBON_P0002', actionType: 'rotate_panel', label: 'Rotate P0002' },
        async () => ({ _summary: 'ok' }),
      );
      assert.deepEqual(otherJob.affected_keys, ['ribbon:ch117:RIBBON_P0002']);
      releaseFirst();
      await Promise.all([firstP, otherP]);
    } finally {
      lockDb.close();
    }
    assert.equal(updRef.web.nodes[0].pinned, true);
    assert.equal(updRef.web.nodes[0].view_angle, 'low');
    assert.ok(updRef.web.nodes[0].parts_shown.includes('full_body'));
  } finally {
    handler.close();
    await new Promise((resolve) => server.close(resolve));
    await fs.rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 }).catch(() => {});
  }
});
