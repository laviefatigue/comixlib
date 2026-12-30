import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { openSeriesDb, listEvents } from '../lib/series-db.mjs';
import { runRibbonChapter, listRibbonRuns, listCallouts, resolveCallout, readRibbonManifest } from '../lib/ribbon-db.mjs';

const execFileAsync = promisify(execFile);

async function sha256(p) {
  return crypto.createHash('sha256').update(await fs.readFile(p)).digest('hex');
}

async function createSyntheticRibbonChapter() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'comix-ribbon-test-'));
  const seriesDir = path.join(root, 'Ribbon_Test_Series');
  const srcDir = path.join(seriesDir, 'ch116', '00_source_as_is');
  await fs.mkdir(srcDir, { recursive: true });

  // Build 4 realistic webp pages via Python/NumPy:
  //   0001.webp: 1532x400 promo outlier banner (must be quarantined!)
  //   0002.webp..0004.webp: 900px wide comic ribbon split mid-panel across seams:
  //     - Panel 1: y=[0..700) on 0002.webp
  //     - Gutter 1: y=[700..780) white
  //     - Panel 2: y=[780..1800) CROSSES SEAM between 0002.webp (h=1200) and 0003.webp (h=1200)!
  //     - Gutter 2: y=[1800..1860) white
  //     - Sliver fragment: y=[1860..1940) (80px) separated by 25px gutter -> must auto-merge into neighbor!
  //     - Gutter 3: y=[1940..1965) (25px)
  //     - Panel 3: y=[1965..2380) + continues onto 0004.webp up to 4400px tall (total > 3600px -> TALL callout!)
  const py = `
import os, numpy as np
from PIL import Image
rng = np.random.default_rng(42)
src = r"${srcDir}"

# 0001.webp: width-outlier scanlation promo banner
banner = rng.integers(20, 220, size=(400, 1532, 3), dtype=np.uint8)
Image.fromarray(banner).save(os.path.join(src, "0001.webp"), "WEBP")

# Full continuous story ribbon: height=6200, width=900
H, W = 6200, 900
ribbon = np.full((H, W, 3), 255, dtype=np.uint8)

def paint_art(y0, y1):
    # High-variance textured artwork
    ribbon[y0:y1] = rng.integers(15, 240, size=(y1 - y0, W, 3), dtype=np.uint8)

paint_art(20, 700)       # Panel 1 (680px)
# Gutter 700..780 (80px white)
paint_art(780, 1800)     # Panel 2 (1020px) -> bridges 0002.webp (ends at 1200) & 0003.webp!
# Gutter 1800..1860 (60px white)
paint_art(1860, 1940)    # Tiny 80px sliver
# Thin 25px gutter 1940..1965 -> sliver auto-merges into Panel 3!
paint_art(1965, 6100)    # Panel 3 (4135px tall -> emits TALL_OR_SIDEWAYS_SPREAD callout!)

# Arbitrarily slice ribbon into 3 webp CDN pages (1200, 1200, 3800)
cuts = [(0, 1200, "0002.webp"), (1200, 2400, "0003.webp"), (2400, 6200, "0004.webp")]
for y0, y1, name in cuts:
    Image.fromarray(ribbon[y0:y1]).save(os.path.join(src, name), "WEBP", lossless=True)
`;
  await execFileAsync('python', ['-c', py]);
  return { root, seriesDir, srcDir };
}

test('Subsystem 1 (Ribbon Slicer): quarantines outlier banner, bridges seams, eliminates slivers, emits & resolves callouts, preserves originals', async (t) => {
  const { root, seriesDir, srcDir } = await createSyntheticRibbonChapter();
  t.after(async () => { await fs.rm(root, { recursive: true, force: true }); });

  const origHashes = {};
  for (const f of ['0001.webp', '0002.webp', '0003.webp', '0004.webp']) {
    origHashes[f] = await sha256(path.join(srcDir, f));
  }

  const { db } = openSeriesDb(seriesDir);
  try {
    const res = await runRibbonChapter(db, seriesDir, 'ch116', { actor: 'test' });
    assert.equal(res.ok, true);
    assert.equal(res.summary.modal_width_px, 900, 'modal story width must stay 900px, not 1532px');
    assert.equal(res.summary.quarantined_page_count, 1, '1532px banner must be quarantined');
    assert.equal(res.summary.story_page_count, 3);
    assert.equal(res.summary.unaccounted_height_px, 0, '100% of ribbon height must be accounted for');
    assert.equal(res.summary.sliver_count, 0, '80px sliver must be auto-merged, leaving 0 slivers');
    assert.equal(res.summary.panel_count, 3, 'should yield exactly 3 clean panels');
    assert.ok(res.summary.seam_bridged_panel_count >= 2, 'panels crossing 0002->0003 and 0003->0004 must stay intact');

    // Verify manifest details
    const manifest = await readRibbonManifest(seriesDir, 'ch116');
    assert.equal(manifest.panels.length, 3);
    assert.equal(manifest.panels[1].crossed_page_seam, true, 'Panel 2 must bridge 0002.webp and 0003.webp');
    assert.deepEqual(manifest.panels[1].source_pages.map((p) => p.file_name), ['0002.webp', '0003.webp']);

    // Verify SQLite ribbon_runs & anomaly_callouts
    const runs = listRibbonRuns(db);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'COMPLETE');

    const callouts = listCallouts(db, { chapter: 'ch116', status: 'open' });
    const types = new Set(callouts.map((c) => c.callout_type));
    assert.ok(types.has('QUARANTINED_OUTLIER_BANNER'));
    assert.ok(types.has('TALL_OR_SIDEWAYS_SPREAD'));

    // Resolve the tall spread callout and verify SQLite event
    const tallC = callouts.find((c) => c.callout_type === 'TALL_OR_SIDEWAYS_SPREAD');
    const resolved = resolveCallout(db, tallC.id, { resolution: 'Verified intentional vertical slash', actor: 'agent' });
    assert.equal(resolved.ok, true);
    const openAfter = listCallouts(db, { chapter: 'ch116', status: 'open' });
    assert.equal(openAfter.length, callouts.length - 1);

    const evs = listEvents(db, { chapter: 'ch116' });
    assert.ok(evs.some((e) => e.event_type === 'ribbon.sliced'));
    assert.ok(evs.some((e) => e.event_type === 'ribbon.callout_updated'));
  } finally {
    db.close();
  }

  // Immutable original guarantee
  for (const [f, h] of Object.entries(origHashes)) {
    assert.equal(await sha256(path.join(srcDir, f)), h, `Original ${f} must never be modified`);
  }
});
