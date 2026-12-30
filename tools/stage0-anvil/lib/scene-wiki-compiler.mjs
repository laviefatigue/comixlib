/**
 * scene-wiki-compiler.mjs — Deterministic compiler for Wiki 2: Objective Scene & Object Atlas.
 *
 * Strictly separate from Wiki 1 (graph_wiki/ Narrative & Dialogue Wiki):
 *   - Compiles non-interpretive, camera-level visual facts from SQLite panel_scenes,
 *     panel_pipeline_state, derived_children, entities, and spoken_lines.
 *   - Produces Obsidian-ready Markdown under <series>/scene_wiki/:
 *       - INDEX.md                  (Master Atlas + 6-Stage Mechanical Checklist + Indexes)
 *       - Chapters/<ch>.md          (Uniform 7-field objective card for EVERY story panel)
 *       - Objects/<slug>.md         (Object / Weapon / Prop / Architecture visual dossier)
 *       - Locations/<slug>.md       (Setting & Backdrop visual dossier)
 *       - People/<slug>.md          (Objective visual-appearance & pose ledger per character)
 *       - SCENE_INDEX.json          (Machine-readable index for story/narrative builders)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { getPanelScenesMap, listEntities } from './story-graph.mjs';
import { setMeta } from './series-db.mjs';

function mdEsc(str) {
  return String(str ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function toSlug(str, fallback = 'item') {
  const s = String(str || '')
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  return s || fallback;
}

async function writeAtomic(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = filePath + ".tmp-" + process.pid + "-" + Date.now();
  await fs.writeFile(tmp, content, 'utf8');
  await fs.rename(tmp, filePath);
}

function panelSortKey(pk) {
  const s = String(pk || '');
  const m = s.match(/RIBBON_P(\d+)(?:_([a-z]+))?$/i);
  if (m) return [Number(m[1]), m[2] || ''];
  const m2 = s.match(/(\d+)/);
  return [m2 ? Number(m2[1]) : 999999, s];
}

function comparePanels(a, b) {
  const [an, asuf] = panelSortKey(a.panel_key || a.key);
  const [bn, bsuf] = panelSortKey(b.panel_key || b.key);
  if (an !== bn) return an - bn;
  return asuf.localeCompare(bsuf);
}

export async function compileSceneWiki(db, seriesDir, { catalog = null } = {}) {
  const t0 = Date.now();
  const absSeries = path.resolve(seriesDir);
  let seriesName = path.basename(absSeries);
  try {
    const titles = Object.fromEntries(db.prepare("SELECT key, value FROM series_meta WHERE key IN ('series_name', 'title')").all().map(({ key, value }) => [key, value]));
    seriesName = titles.series_name?.trim() || titles.title?.trim() || seriesName;
  } catch { /* Database may predate series_meta. */ }
  const atlasRoot = path.join(absSeries, 'scene_wiki');

  await Promise.all([
    fs.mkdir(path.join(atlasRoot, 'Chapters'), { recursive: true }),
    fs.mkdir(path.join(atlasRoot, 'Objects'), { recursive: true }),
    fs.mkdir(path.join(atlasRoot, 'Locations'), { recursive: true }),
    fs.mkdir(path.join(atlasRoot, 'People'), { recursive: true }),
  ]);

  const scenesMap = getPanelScenesMap(db);
  const allEntities = listEntities(db, { includeMerged: false });
  const entById = new Map(allEntities.map((e) => [e.entity_id, e]));

  const spokenRows = db.prepare(
    'SELECT line_id, chapter, panel_key, seq_in_panel, speaker_entity_id, speaker_confidence, verbatim_text FROM spoken_lines WHERE is_non_story = 0 ORDER BY chapter, panel_key, seq_in_panel, line_id'
  ).all();
  const linesByPanel = new Map();
  for (const r of spokenRows) {
    const pk = String(r.panel_key);
    if (!linesByPanel.has(pk)) linesByPanel.set(pk, []);
    linesByPanel.get(pk).push(r);
  }

  const bridgeByChild = new Map();
  try {
    const childRows = db.prepare('SELECT child_key, parent_key, y_start, y_end, child_role, bridge_type, bridge_note FROM derived_children').all();
    for (const c of childRows) bridgeByChild.set(String(c.child_key), c);
  } catch {}

  const chapterPanels = new Map();
  if (catalog && Array.isArray(catalog.ribbon_panels)) {
    for (const p of catalog.ribbon_panels) {
      if (p.is_non_story) continue;
      if (!chapterPanels.has(p.chapter)) chapterPanels.set(p.chapter, []);
      chapterPanels.get(p.chapter).push({
        panel_key: p.key,
        id: p.id,
        chapter: p.chapter,
        width_px: p.width_px || p.orig_width_px || 0,
        height_px: p.height_px || p.orig_height_px || 0,
        panel_role: p.scene?.panel_role || p.panel_role || 'art',
        bridge_type: p.bridge_type || null,
        bridge_note: p.bridge_note || '',
        pipeline: p.pipeline || null,
        spoken_lines: p.spoken_lines || linesByPanel.get(p.key) || [],
        scene: scenesMap.get(p.key) || null,
      });
    }
  } else {
    for (const sc of scenesMap.values()) {
      if (!chapterPanels.has(sc.chapter)) chapterPanels.set(sc.chapter, []);
      chapterPanels.get(sc.chapter).push({
        panel_key: sc.panel_key,
        id: sc.panel_key.split(':').pop(),
        chapter: sc.chapter,
        width_px: 0,
        height_px: 0,
        panel_role: sc.panel_role || 'art',
        bridge_type: bridgeByChild.get(sc.panel_key)?.bridge_type || null,
        bridge_note: bridgeByChild.get(sc.panel_key)?.bridge_note || '',
        pipeline: null,
        spoken_lines: linesByPanel.get(sc.panel_key) || [],
        scene: sc,
      });
    }
  }

  const chapterNames = [...chapterPanels.keys()].sort();
  for (const ch of chapterNames) chapterPanels.get(ch).sort(comparePanels);

  const objectsIndex = new Map();
  const locationsIndex = new Map();
  const peopleIndex = new Map();
  const fxByKind = new Map();

  const resolveEnt = (id) => (id ? entById.get(id) || null : null);
  const canonLabel = (id, fallbackName) => {
    const e = resolveEnt(id);
    if (e && e.canonical_name) return e.canonical_name;
    return String(fallbackName || id || 'Unnamed').trim();
  };

  let totalPanels = 0;
  let totalSceneCovered = 0;
  let totalObjectMentions = 0;
  let totalPeopleSightings = 0;
  let totalFxTags = 0;

  for (const ch of chapterNames) {
    for (const p of chapterPanels.get(ch)) {
      totalPanels++;
      const sc = p.scene;
      if (!sc || !(sc.objective_action || '').trim()) continue;
      totalSceneCovered++;

      const locName = canonLabel(sc.setting_entity_id, sc.setting_name || 'Unspecified Backdrop');
      const locEnt = resolveEnt(sc.setting_entity_id);
      const locSlug = (locEnt && locEnt.canonical_slug) ? locEnt.canonical_slug : toSlug(locName, 'location');
      if (!locationsIndex.has(locSlug)) {
        locationsIndex.set(locSlug, {
          slug: locSlug,
          name: locName,
          entity_id: sc.setting_entity_id || null,
          visuals: new Set(),
          moods: new Set(),
          chapters: new Set(),
          sightings: [],
        });
      }
      const locRec = locationsIndex.get(locSlug);
      if (sc.setting_visual) locRec.visuals.add(sc.setting_visual);
      if (sc.lighting_mood) locRec.moods.add(sc.lighting_mood);
      locRec.chapters.add(ch);
      locRec.sightings.push({
        chapter: ch,
        panel_key: p.panel_key,
        id: p.id,
        shot_type: sc.shot_type || 'medium',
        setting_visual: sc.setting_visual || '',
        objective_action: sc.objective_action || '',
      });

      for (const person of sc.people || []) {
        if (!person || (!person.name && !person.entity_id)) continue;
        totalPeopleSightings++;
        const pName = canonLabel(person.entity_id, person.name);
        const pEnt = resolveEnt(person.entity_id);
        const pSlug = (pEnt && pEnt.status === 'resolved' && pEnt.canonical_slug) ? pEnt.canonical_slug : toSlug(pName, person.entity_id || 'person');
        if (!peopleIndex.has(pSlug)) {
          peopleIndex.set(pSlug, {
            slug: pSlug,
            name: pName,
            entity_id: person.entity_id || null,
            wardrobes: new Set(),
            chapters: new Set(),
            sightings: [],
          });
        }
        const pRec = peopleIndex.get(pSlug);
        if (person.wardrobe) pRec.wardrobes.add(person.wardrobe);
        pRec.chapters.add(ch);
        pRec.sightings.push({
          chapter: ch,
          panel_key: p.panel_key,
          id: p.id,
          position: person.position || '',
          pose_action: person.pose_action || '',
          wardrobe: person.wardrobe || '',
          setting_name: locName,
        });
      }

      for (const obj of sc.objects || []) {
        if (!obj || (!obj.name && !obj.entity_id)) continue;
        totalObjectMentions++;
        const oName = canonLabel(obj.entity_id, obj.name);
        const oEnt = resolveEnt(obj.entity_id);
        const oSlug = (oEnt && oEnt.status === 'resolved' && oEnt.canonical_slug) ? oEnt.canonical_slug : toSlug(oName, obj.entity_id || 'object');
        if (!objectsIndex.has(oSlug)) {
          objectsIndex.set(oSlug, {
            slug: oSlug,
            name: oName,
            entity_id: obj.entity_id || null,
            categories: new Set(),
            holders: new Set(),
            chapters: new Set(),
            sightings: [],
          });
        }
        const oRec = objectsIndex.get(oSlug);
        if (obj.category) oRec.categories.add(obj.category);
        if (obj.holder) oRec.holders.add(obj.holder);
        oRec.chapters.add(ch);
        oRec.sightings.push({
          chapter: ch,
          panel_key: p.panel_key,
          id: p.id,
          category: obj.category || 'prop',
          state: obj.state || '',
          holder: obj.holder || '',
          setting_name: locName,
        });
      }

      for (const fx of sc.visual_fx || []) {
        if (!fx) continue;
        totalFxTags++;
        const k = String(fx.kind || 'fx').trim();
        fxByKind.set(k, (fxByKind.get(k) || 0) + 1);
      }
    }
  }

  let filesWritten = 0;

  // 1. Chapters/<ch>.md
  for (const ch of chapterNames) {
    const panels = chapterPanels.get(ch);
    const covered = panels.filter((p) => p.scene && (p.scene.objective_action || '').trim()).length;
    const transitionCount = panels.filter((p) => p.panel_role === 'transition_beat').length;
    const bubbleOnlyCount = panels.filter((p) => p.panel_role === 'bubble_only').length;

    const md = [
      "# " + ch.toUpperCase() + " — Objective Scene & Object Atlas",
      '',
      '> **Strict Non-Interpretive Visual Record** — Camera-level facts only (people, objects, wardrobe, setting, FX, physical action).',
      "> Companion Narrative & Dialogue Script: [[graph_wiki/Lines/" + ch + "_lines|" + ch + "_lines]] · [[graph_wiki/Chapters/" + ch + "|Chapter Narrative]]",
      '',
      "- **Story Panels:** " + panels.length + " (" + covered + "/" + panels.length + " scene-extracted · " + transitionCount + " transition beat · " + bubbleOnlyCount + " bubble-only)",
      '- **Back to Atlas Hub:** [[INDEX|Scene & Object Atlas INDEX]]',
      '',
      '---',
      '',
    ];

    for (let idx = 0; idx < panels.length; idx++) {
      const p = panels[idx];
      const sc = p.scene;
      const roleTag = p.panel_role && p.panel_role !== 'art' ? (' · `' + p.panel_role + '`') : '';
      const dims = p.width_px && p.height_px ? (' (' + p.width_px + '×' + p.height_px + 'px)') : '';
      md.push("## #" + String(idx + 1).padStart(3, "0") + " · " + p.id + dims + roleTag);
      md.push("- **Panel Key:** `" + p.panel_key + "`");

      if (!sc || !(sc.objective_action || '').trim()) {
        md.push('- **Status:** _Pending Stage 4 objective scene scan._');
        md.push('');
        continue;
      }

      const locName = canonLabel(sc.setting_entity_id, sc.setting_name || 'Unspecified');
      const locEnt = resolveEnt(sc.setting_entity_id);
      const locSlug = (locEnt && locEnt.canonical_slug) ? locEnt.canonical_slug : toSlug(locName, 'location');

      md.push("- **1. Shot & Camera:** `" + (sc.shot_type || "medium") + "` · angle `" + (sc.camera_angle || "eye_level") + "` · role `" + (sc.panel_role || p.panel_role || "art") + "`");
      md.push("- **2. Setting:** [[Locations/" + locSlug + "|" + mdEsc(locName) + "]]" + (sc.setting_visual ? (" — " + mdEsc(sc.setting_visual)) : ""));

      if ((sc.people || []).length) {
        const pItems = sc.people.map((person) => {
          const nm = canonLabel(person.entity_id, person.name);
          const pEnt = resolveEnt(person.entity_id);
          const pSlug = (pEnt && pEnt.status === 'resolved' && pEnt.canonical_slug) ? pEnt.canonical_slug : toSlug(nm, person.entity_id || 'person');
          const details = [person.position, person.pose_action, person.wardrobe ? ("wearing " + person.wardrobe) : ""].filter(Boolean).join("; ");
          return "[[People/" + pSlug + "|" + mdEsc(nm) + "]]" + (details ? (" (" + mdEsc(details) + ")") : "");
        });
        md.push("- **3. People Present (" + sc.people.length + "):** " + pItems.join(" · "));
      } else {
        md.push('- **3. People Present:** _None visible in frame_');
      }

      if ((sc.objects || []).length) {
        const oItems = sc.objects.map((obj) => {
          const nm = canonLabel(obj.entity_id, obj.name);
          const oEnt = resolveEnt(obj.entity_id);
          const oSlug = (oEnt && oEnt.status === 'resolved' && oEnt.canonical_slug) ? oEnt.canonical_slug : toSlug(nm, obj.entity_id || 'object');
          const meta = [obj.category, obj.state, obj.holder ? ("held/worn by " + obj.holder) : ""].filter(Boolean).join("; ");
          return "[[Objects/" + oSlug + "|" + mdEsc(nm) + "]]" + (meta ? (" (" + mdEsc(meta) + ")") : "");
        });
        md.push("- **4. Objects & Props (" + sc.objects.length + "):** " + oItems.join(" · "));
      } else {
        md.push('- **4. Objects & Props:** _None notable_');
      }

      if ((sc.visual_fx || []).length) {
        const fxItems = sc.visual_fx.map((fx) => "`" + (fx.kind || "fx") + "`: " + mdEsc(fx.description || ""));
        md.push("- **5. Visual FX:** " + fxItems.join(" · "));
      } else {
        md.push('- **5. Visual FX:** _None_');
      }

      md.push("- **6. Lighting & Palette:** " + mdEsc(sc.lighting_mood || "Standard panel lighting"));
      md.push("- **7. Objective Action:** " + mdEsc(sc.objective_action));

      const cont = [p.bridge_note, sc.continuity_note].filter(Boolean).join(" · ");
      if (cont) md.push("- **Continuity / Bridge:** " + mdEsc(cont));

      if ((p.spoken_lines || []).length) {
        const dl = p.spoken_lines.map((l) => {
          const sp = l.speaker_name || (l.speaker_entity_id ? canonLabel(l.speaker_entity_id, l.speaker_entity_id) : (l.speaker_confidence === 'narrator' ? 'Narrator' : 'Speaker'));
          return "**" + mdEsc(sp) + ":** “" + mdEsc(l.verbatim_text) + "”";
        });
        md.push("- **Dialogue Cross-Link:** " + dl.join(" / "));
      }
      md.push('');
    }

    await writeAtomic(path.join(atlasRoot, 'Chapters', ch + '.md'), md.join('\n'));
    filesWritten++;
  }

  // 2. Objects/<slug>.md
  const sortedObjects = [...objectsIndex.values()].sort((a, b) => b.sightings.length - a.sightings.length || a.name.localeCompare(b.name));
  for (const obj of sortedObjects) {
    const chSpan = [...obj.chapters].sort().join(", ");
    const md = [
      "# Object: " + obj.name,
      '',
      "- **Categories:** " + ([...obj.categories].join(", ") || "prop"),
      obj.entity_id ? ("- **Canonical Graph Entity:** `" + obj.entity_id + "`") : "- **Canonical Graph Entity:** _Scene-level object_",
      "- **Chapters Observed:** " + chSpan,
      "- **Total Panel Appearances:** " + obj.sightings.length,
      obj.holders.size ? ("- **Observed Holders / Wearers:** " + [...obj.holders].join(", ")) : "- **Observed Holders / Wearers:** _Environmental / unheld_",
      '',
      '## Objective Appearances',
      '| Chapter | Panel | Setting | Holder | Physical State |',
      '| --- | --- | --- | --- | --- |',
      ...obj.sightings.map((s) => "| [[Chapters/" + s.chapter + "|" + s.chapter + "]] | `" + s.id + "` | " + mdEsc(s.setting_name) + " | " + mdEsc(s.holder || "—") + " | " + mdEsc(s.state || "visible") + " |"),
      '',
    ];
    await writeAtomic(path.join(atlasRoot, 'Objects', obj.slug + '.md'), md.join('\n'));
    filesWritten++;
  }

  // 3. Locations/<slug>.md
  const sortedLocations = [...locationsIndex.values()].sort((a, b) => b.sightings.length - a.sightings.length || a.name.localeCompare(b.name));
  for (const loc of sortedLocations) {
    const chSpan = [...loc.chapters].sort().join(", ");
    const md = [
      "# Location: " + loc.name,
      '',
      loc.entity_id ? ("- **Canonical Graph Entity:** `" + loc.entity_id + "`") : "- **Canonical Graph Entity:** _Scene-level setting_",
      "- **Chapters Observed:** " + chSpan,
      "- **Total Panels Set Here:** " + loc.sightings.length,
      '',
      '## Observed Visual Details',
      ...[...loc.visuals].slice(0, 12).map((v) => "- " + mdEsc(v)),
      '',
      '## Observed Lighting & Palettes',
      ...[...loc.moods].slice(0, 10).map((m) => "- " + mdEsc(m)),
      '',
      '## Panels Set Here',
      '| Chapter | Panel | Shot | Objective Action |',
      '| --- | --- | --- | --- |',
      ...loc.sightings.map((s) => "| [[Chapters/" + s.chapter + "|" + s.chapter + "]] | `" + s.id + "` | `" + s.shot_type + "` | " + mdEsc(s.objective_action) + " |"),
      '',
    ];
    await writeAtomic(path.join(atlasRoot, 'Locations', loc.slug + '.md'), md.join('\n'));
    filesWritten++;
  }

  // 4. People/<slug>.md
  const sortedPeople = [...peopleIndex.values()].sort((a, b) => b.sightings.length - a.sightings.length || a.name.localeCompare(b.name));
  for (const per of sortedPeople) {
    const chSpan = [...per.chapters].sort().join(", ");
    const md = [
      "# Visual Appearance Ledger: " + per.name,
      '',
      '> Strictly objective on-panel visual observations (wardrobe, posture, physical movement). For spoken lines and narrative relationships, see `graph_wiki/`.',
      '',
      per.entity_id ? ("- **Canonical Graph Entity:** `" + per.entity_id + "`") : "- **Canonical Graph Entity:** _Visual sighting only_",
      "- **Chapters Visible:** " + chSpan,
      "- **Total Panels Visible:** " + per.sightings.length,
      '',
      '## Observed Wardrobes & Gear',
      ...([...per.wardrobes].length ? [...per.wardrobes].slice(0, 15).map((w) => "- " + mdEsc(w)) : ["_No specific wardrobe noted_"]),
      '',
      '## Panel-by-Panel Visual Log',
      '| Chapter | Panel | Setting | Position | Pose / Visible Action | Wardrobe |',
      '| --- | --- | --- | --- | --- | --- |',
      ...per.sightings.map((s) => "| [[Chapters/" + s.chapter + "|" + s.chapter + "]] | `" + s.id + "` | " + mdEsc(s.setting_name) + " | " + mdEsc(s.position || "—") + " | " + mdEsc(s.pose_action || "—") + " | " + mdEsc(s.wardrobe || "—") + " |"),
      '',
    ];
    await writeAtomic(path.join(atlasRoot, 'People', per.slug + '.md'), md.join('\n'));
    filesWritten++;
  }

  // 5. scene_wiki/INDEX.md
  const indexMd = [
    "# Objective Scene & Object Atlas — " + seriesName.replace(/_/g, " "),
    '',
    '> **Wiki 2 (Visual & Physical Truth)** — Strictly objective, non-interpretive catalog of what is physically visible inside every panel (people, weapons, props, furniture, environments, visual FX, and camera-level actions).',
    '> Companion **Wiki 1 (Narrative & Dialogue Wiki):** [[graph_wiki/TABLE_OF_CONTENTS|Master Narrative TOC]] · [[graph_wiki/Lines/INDEX|Lines & Script Wiki]]',
    '',
    '## Coverage Summary',
    "- **Story Panels Covered:** " + totalSceneCovered + " / " + totalPanels,
    "- **Distinct Objects & Props Cataloged:** " + sortedObjects.length + " (" + totalObjectMentions + " total panel sightings)",
    "- **Distinct Locations & Backdrops:** " + sortedLocations.length,
    "- **People Visual Ledgers:** " + sortedPeople.length + " (" + totalPeopleSightings + " visual appearances)",
    "- **Visual FX Instances:** " + totalFxTags,
    '',
    '## Mechanical Per-Chapter Checklist',
    '| Chapter | Story Panels | S1 Geo | S2 Surface | S3 OCR | S4 Scene | S5 Graph | Chapter Atlas |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];

  for (const ch of chapterNames) {
    const panels = chapterPanels.get(ch);
    const total = panels.length;
    const s4 = panels.filter((p) => p.scene && (p.scene.objective_action || '').trim()).length;
    const pl = catalog?.pipeline_by_chapter?.[ch];
    const s1 = pl ? pl.s1_geometry : total;
    const s2 = pl ? pl.s2_surface : total;
    const s3 = pl ? pl.s3_ocr : total;
    const s5 = pl ? pl.s5_graph : s4;
    indexMd.push("| **" + ch + "** | " + total + " | " + s1 + "/" + total + " | " + s2 + "/" + total + " | " + s3 + "/" + total + " | " + s4 + "/" + total + " | " + s5 + "/" + total + " | [[Chapters/" + ch + "|" + ch + " Scene Atlas]] |");
  }

  indexMd.push('');
  indexMd.push("## Objects & Props Index (" + sortedObjects.length + ")");
  indexMd.push('| Object | Categories | Sightings | Chapters | Holders |');
  indexMd.push('| --- | --- | ---: | --- | --- |');
  for (const o of sortedObjects.slice(0, 80)) {
    indexMd.push("| [[Objects/" + o.slug + "|" + mdEsc(o.name) + "]] | " + mdEsc([...o.categories].join(", ") || "prop") + " | " + o.sightings.length + " | " + [...o.chapters].sort().join(", ") + " | " + mdEsc([...o.holders].slice(0, 4).join(", ") || "—") + " |");
  }

  indexMd.push('');
  indexMd.push("## Locations & Backdrops Index (" + sortedLocations.length + ")");
  indexMd.push('| Location | Panels | Chapters |');
  indexMd.push('| --- | ---: | --- |');
  for (const l of sortedLocations.slice(0, 50)) {
    indexMd.push("| [[Locations/" + l.slug + "|" + mdEsc(l.name) + "]] | " + l.sightings.length + " | " + [...l.chapters].sort().join(", ") + " |");
  }

  indexMd.push('');
  indexMd.push("## People Visual Ledgers (" + sortedPeople.length + ")");
  indexMd.push('| Character | Panels Visible | Chapters |');
  indexMd.push('| --- | ---: | --- |');
  for (const p of sortedPeople.slice(0, 60)) {
    indexMd.push("| [[People/" + p.slug + "|" + mdEsc(p.name) + "]] | " + p.sightings.length + " | " + [...p.chapters].sort().join(", ") + " |");
  }

  if (fxByKind.size) {
    indexMd.push('');
    indexMd.push('## Visual FX Breakdown');
    indexMd.push('| FX Kind | Count |');
    indexMd.push('| --- | ---: |');
    for (const [k, c] of [...fxByKind.entries()].sort((a, b) => b[1] - a[1])) {
      indexMd.push("| `" + k + "` | " + c + " |");
    }
  }
  indexMd.push('');

  await writeAtomic(path.join(atlasRoot, 'INDEX.md'), indexMd.join('\n'));
  filesWritten++;

  // 6. SCENE_INDEX.json
  const compiledAt = new Date().toISOString();
  const sceneIndex = {
    schema: 'comix-scene-atlas/1.0',
    series: seriesName,
    compiled_at: compiledAt,
    compile_ms: Date.now() - t0,
    totals: {
      story_panels: totalPanels,
      scene_covered: totalSceneCovered,
      objects: sortedObjects.length,
      object_sightings: totalObjectMentions,
      locations: sortedLocations.length,
      people_ledgers: sortedPeople.length,
      people_sightings: totalPeopleSightings,
      visual_fx: totalFxTags,
    },
    chapters: chapterNames.map((ch) => ({
      chapter: ch,
      total_panels: chapterPanels.get(ch).length,
      scene_covered: chapterPanels.get(ch).filter((p) => p.scene && (p.scene.objective_action || '').trim()).length,
      wiki_page: "Chapters/" + ch + ".md",
    })),
    objects: sortedObjects.map((o) => ({
      slug: o.slug,
      name: o.name,
      entity_id: o.entity_id,
      categories: [...o.categories],
      sightings_count: o.sightings.length,
      chapters: [...o.chapters].sort(),
      wiki_page: "Objects/" + o.slug + ".md",
    })),
    locations: sortedLocations.map((l) => ({
      slug: l.slug,
      name: l.name,
      entity_id: l.entity_id,
      sightings_count: l.sightings.length,
      chapters: [...l.chapters].sort(),
      wiki_page: "Locations/" + l.slug + ".md",
    })),
    people: sortedPeople.map((p) => ({
      slug: p.slug,
      name: p.name,
      entity_id: p.entity_id,
      sightings_count: p.sightings.length,
      chapters: [...p.chapters].sort(),
      wiki_page: "People/" + p.slug + ".md",
    })),
  };

  await writeAtomic(path.join(atlasRoot, 'SCENE_INDEX.json'), JSON.stringify(sceneIndex, null, 2));
  filesWritten++;

  try {
    setMeta(db, 'scene_wiki_compiled_at', compiledAt);
  } catch {}

  return {
    ok: true,
    atlas_root: atlasRoot,
    files_written: filesWritten,
    compile_ms: Date.now() - t0,
    totals: sceneIndex.totals,
  };
}
