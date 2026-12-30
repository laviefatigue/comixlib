/**
 * reference-web.mjs
 *
 * Story-agnostic universal panel tagging taxonomy AND Part 1 Character Reference Web builder.
 *
 * Works identically across any manga/manhwa/comic indexed in ComixLibrary:
 *   1. AGNOSTIC_TAG_TAXONOMY — universal framing, viewpoint, body-parts, and content/cut-out tags
 *      that auto-derive from panel_scenes + spoken_lines and support persistent SQLite overrides.
 *   2. buildEntityIndex(db, catalog) — story-local directory of characters/objects/settings with
 *      exact panel counts and representative reference thumbnails.
 *   3. buildEntityReferenceWeb(db, catalog, entityQuery) — builds an infinite-canvas wikilinked
 *      reference graph for a selected character (e.g. Ghislain Perdium), listing for every panel
 *      WHAT it is and WHAT parts are shown, plus editable/pinnable SQLite overrides for Part 2
 *      character pose/card assembly.
 */

import { ensureGraphSchema, findEntityByAliasOrId, listEntities, parseChapterNum } from './story-graph.mjs';

export const AGNOSTIC_TAG_TAXONOMY = [
  // Framing / Shot Scale
  { id: 'face_close_up',     group: 'framing',   label: 'Face / Close-Up',    short: 'Close-Up',    desc: 'Tight face, eye, or head-and-shoulders framing' },
  { id: 'upper_body',        group: 'framing',   label: 'Upper Body',         short: 'Upper Body',  desc: 'Medium / bust / waist-up character framing' },
  { id: 'full_body',         group: 'framing',   label: 'Full Body',          short: 'Full Body',   desc: 'Head-to-toe or full-stance character framing' },
  { id: 'establishing_wide', group: 'framing',   label: 'Wide / Establishing',short: 'Wide',        desc: 'Wide environment, architecture, or battlefield shot' },
  { id: 'detail_insert',     group: 'framing',   label: 'Detail / Insert',    short: 'Insert',      desc: 'Tight focus on hand, weapon, object, or micro-detail' },

  // Camera / Viewpoint
  { id: 'front_view',        group: 'viewpoint', label: 'Front View',         short: 'Front',       desc: 'Subject oriented toward camera / eye-level front' },
  { id: 'side_profile',      group: 'viewpoint', label: 'Side Profile',       short: 'Profile',     desc: 'Side-profile or 3/4 turned silhouette' },
  { id: 'back_view',         group: 'viewpoint', label: 'Back / Over-Shoulder', short: 'Back View', desc: 'Rear view, cape/back visible, or over-the-shoulder' },
  { id: 'high_angle',        group: 'viewpoint', label: 'High / Top-Down',    short: 'High Angle',  desc: 'Elevated, bird-eye, or top-down camera angle' },
  { id: 'low_angle',         group: 'viewpoint', label: 'Low / Hero Angle',   short: 'Low Angle',   desc: 'Upward low-angle framing' },
  { id: 'dutch_dynamic',     group: 'viewpoint', label: 'Dynamic / Dutch',    short: 'Dynamic',     desc: 'Tilted Dutch angle or high-speed motion blur' },

  // Body Parts & Visual Refs Shown (Feeds Character Reference Web)
  { id: 'part_face',         group: 'parts',     label: 'Face / Expression',  short: 'Face',        desc: 'Clear facial features or expression visible' },
  { id: 'part_torso_outfit', group: 'parts',     label: 'Torso / Outfit',     short: 'Torso/Outfit',desc: 'Upper garment, armor, cloak, or collar clearly visible' },
  { id: 'part_hands_arms',   group: 'parts',     label: 'Hands / Arms',       short: 'Hands/Arms',  desc: 'Hands, grip, gesture, or arm pose clearly visible' },
  { id: 'part_legs_boots',   group: 'parts',     label: 'Legs / Stance',      short: 'Legs/Stance', desc: 'Lower body, boots, stride, or full-body stance visible' },
  { id: 'part_weapon_prop',  group: 'parts',     label: 'Weapon / Prop',      short: 'Weapon/Prop', desc: 'Held weapon, tool, or distinct character prop visible' },

  // Content & Cut-Out Utility (Cut out unrelated scenes fast)
  { id: 'solo_subject',      group: 'content',   label: 'Solo Subject',       short: 'Solo',        desc: 'Single character focus (cleanest reference)' },
  { id: 'multi_subject',     group: 'content',   label: 'Multi-Character',    short: 'Multi',       desc: 'Two or more named/distinct characters interacting' },
  { id: 'crowd_army',        group: 'content',   label: 'Crowd / Army',       short: 'Crowd',       desc: 'Soldiers, spectators, or background group' },
  { id: 'no_characters',     group: 'content',   label: 'No Characters',      short: 'No People',   desc: 'Pure scenery, prop, FX, or empty shot (easy cut-out)' },
  { id: 'action_combat',     group: 'content',   label: 'Action / Combat',    short: 'Action',      desc: 'Strike, slash, clash, impact, or dynamic movement' },
  { id: 'dialogue_heavy',    group: 'content',   label: 'Has Dialogue',       short: 'Dialogue',    desc: 'Contains indexed speech bubbles / narration' },
  { id: 'clean_art_no_text', group: 'content',   label: 'Clean Art (No Text)',short: 'No Text',     desc: 'Zero speech bubbles — cleanest visual plate' },
  { id: 'fx_aura',           group: 'content',   label: 'FX / Aura / Blast',  short: 'FX/Aura',     desc: 'Energy, fire, slash trails, explosions, or magic FX' },
  { id: 'non_story',         group: 'content',   label: 'Non-Story / Cut',    short: 'Non-Story',   desc: 'Credits, banner, or non-narrative filler' },
];

export const AGNOSTIC_TAG_BY_ID = new Map(AGNOSTIC_TAG_TAXONOMY.map((t) => [t.id, t]));

export const REF_PARTS_CATALOG = [
  { id: 'face',       label: 'Face / Expression', color: '#38bdf8' },
  { id: 'hair_head',  label: 'Head / Hair',       color: '#60a5fa' },
  { id: 'torso',      label: 'Torso / Outfit',    color: '#a78bfa' },
  { id: 'arms_hands', label: 'Arms / Hands',      color: '#34d399' },
  { id: 'legs_boots', label: 'Legs / Stance',     color: '#f59e0b' },
  { id: 'full_body',  label: 'Full Body',         color: '#f472b6' },
  { id: 'back_cloak', label: 'Back / Cloak',      color: '#94a3b8' },
  { id: 'weapon_prop',label: 'Weapon / Prop',     color: '#fb7185' },
];

const ANATOMICAL_REF_PARTS = new Set(['face', 'hair_head', 'torso', 'arms_hands', 'legs_boots', 'full_body', 'back_cloak']);

export const VIEW_ANGLES_CATALOG = [
  { id: 'front',   label: 'Front' },
  { id: 'profile', label: 'Profile / 3/4' },
  { id: 'back',    label: 'Back / Over-Shoulder' },
  { id: 'high',    label: 'High / Top-Down' },
  { id: 'low',     label: 'Low / Hero' },
];

function safeJson(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

const ACTION_RE = /\b(slash|swing|strike|clash|thrust|kick|punch|leap|charge|block|parry|explode|explosion|blast|impact|fire|firing|cannon|sword|blade|attack|dodge|fall|smash|shatter|blood|battle|combat|fight|running|dash)\b/i;
const BACK_RE = /\b(from behind|back turned|seen from behind|rear view|over[- ]the[- ]shoulder|back to|facing away|shoulders and back|cape billowing behind)\b/i;
const PROFILE_RE = /\b(profile|side[- ]profile|turned sideways|three[- ]quarter|3\/4|looking sideways|side view)\b/i;
const FULL_BODY_RE = /\b(full[- ]body|head to toe|boots|feet|standing on|striding|leaping|kneeling|crouching|standing upright|legs|trousers|planted between his boots|stance)\b/i;
const HANDS_RE = /\b(hand|hands|fist|fists|grip|gripping|bracing|holding|pointing|reaching|fingers|palm|arm|arms|sleeve|sleeves|gauntlet|forearm|clenched|swinging|wielding|raising)\b/i;
const WEAPON_RE = /\b(sword|greatsword|blade|dagger|spear|lance|bow|shield|axe|hammer|cannon|staff|weapon|hilt|scabbard|halberd)\b/i;
const CROWD_RE = /\b(soldiers|army|troops|knights|crowd|guards|warriors|skeletons|skeletal|forces|battalion|ranks|mob|spectators)\b/i;
const FACE_RE = /\b(face|eyes|brow|mouth|jaw|chin|gaze|glare|glaring|smirk|smile|grin|frown|stare|staring|expression|tears|sweat|eyebrow|head|looking|glancing|shouting|speaking)\b/i;

/**
 * Deterministically infer story-agnostic tags for any panel, then apply SQLite overrides.
 */
export function deriveAgnosticTags(item, overrideList = []) {
  const tags = new Set();
  const sc = item.scene || null;
  const shot = String(sc?.shot_type || '').toLowerCase();
  const cam = String(sc?.camera_angle || '').toLowerCase();
  const people = Array.isArray(sc?.people) ? sc.people : [];
  const objects = Array.isArray(sc?.objects) ? sc.objects : [];
  const fx = Array.isArray(sc?.visual_fx) ? sc.visual_fx : (Array.isArray(sc?.fx_sfx) ? sc.fx_sfx : []);
  const actionTxt = String(sc?.objective_action || item.literal_action || '');
  const peopleTxt = people.map((p) => `${p.name || ''} ${p.pose_action || ''} ${p.wardrobe || ''}`).join(' ');
  const objTxt = objects.map((o) => `${o.name || ''} ${o.category || ''} ${o.state || ''}`).join(' ');
  const combined = `${actionTxt} ${peopleTxt} ${objTxt}`;

  if (item.is_non_story) {
    tags.add('non_story');
  }

  // Framing
  if (shot === 'close_up' || shot === 'extreme_close_up') tags.add('face_close_up');
  else if (shot === 'medium' || shot === 'over_shoulder') tags.add('upper_body');
  else if (shot === 'insert' || shot === 'dialogue_insert') tags.add('detail_insert');
  else if (shot === 'establishing' || shot === 'birds_eye') tags.add('establishing_wide');
  else if (shot === 'wide' || shot === 'low_angle' || shot === 'high_angle') {
    if (people.length > 0 && FULL_BODY_RE.test(combined)) tags.add('full_body');
    else tags.add('establishing_wide');
  }
  if (people.length > 0 && FULL_BODY_RE.test(combined)) {
    tags.add('full_body');
  }

  // Viewpoint
  if (cam.includes('profile') || PROFILE_RE.test(combined)) tags.add('side_profile');
  if (cam.includes('over_shoulder') || cam.includes('over_the_shoulder') || shot === 'over_shoulder' || BACK_RE.test(combined)) {
    tags.add('back_view');
  }
  if (cam.includes('high') || cam.includes('top_down') || cam.includes('birds_eye') || shot === 'high_angle' || shot === 'birds_eye') {
    tags.add('high_angle');
  }
  if (cam.includes('low') || shot === 'low_angle') {
    tags.add('low_angle');
  }
  if (cam.includes('dutch') || shot === 'action_blur') {
    tags.add('dutch_dynamic');
  }
  if (!tags.has('side_profile') && !tags.has('back_view') && (cam === 'eye_level' || cam === 'neutral' || !cam)) {
    if (people.length > 0) tags.add('front_view');
  }

  // Body parts & visual refs
  if (people.length > 0) {
    if (shot === 'close_up' || shot === 'extreme_close_up' || shot === 'medium' || FACE_RE.test(peopleTxt)) {
      if (!BACK_RE.test(peopleTxt) || people.length > 1) tags.add('part_face');
    }
    if (shot === 'medium' || shot === 'wide' || shot === 'over_shoulder' || people.some((p) => (p.wardrobe || '').trim().length > 4)) {
      tags.add('part_torso_outfit');
    }
    if (HANDS_RE.test(combined)) tags.add('part_hands_arms');
    if (FULL_BODY_RE.test(combined) || tags.has('full_body')) tags.add('part_legs_boots');
  }
  if (objects.some((o) => String(o.category || '').toLowerCase().includes('weapon')) || WEAPON_RE.test(combined)) {
    tags.add('part_weapon_prop');
  }

  // Content & cut-out flags
  const hasCrowd = people.some((p) => CROWD_RE.test(p.name || '')) || CROWD_RE.test(actionTxt);
  if (people.length === 0 && (!item.entities || item.entities.length === 0)) {
    tags.add('no_characters');
  } else if (hasCrowd) {
    tags.add('crowd_army');
  } else if (people.length === 1) {
    tags.add('solo_subject');
  } else if (people.length >= 2) {
    tags.add('multi_subject');
  }

  if (shot === 'action_blur' || ACTION_RE.test(combined)) {
    tags.add('action_combat');
  }
  const hasLines = (item.spoken_lines && item.spoken_lines.length > 0) || (item.utterances && item.utterances.length > 0) || item.panel_role === 'bubble_only';
  if (hasLines) tags.add('dialogue_heavy');
  else if (!item.is_non_story && item.panel_role !== 'bubble_only') tags.add('clean_art_no_text');

  if (fx.length > 0) tags.add('fx_aura');

  // Apply explicit SQLite overrides (enabled = 1 adds, enabled = 0 removes)
  const manualAdded = [];
  const manualRemoved = [];
  for (const ov of overrideList || []) {
    if (!ov || !ov.tag) continue;
    if (ov.enabled) {
      tags.add(ov.tag);
      manualAdded.push(ov.tag);
    } else {
      tags.delete(ov.tag);
      manualRemoved.push(ov.tag);
    }
  }

  return {
    tags: [...tags],
    manual_added: manualAdded,
    manual_removed: manualRemoved,
  };
}

/**
 * Derive exact visible parts & view angle for a SPECIFIC person entry inside a panel.
 */
export function derivePartsShownForPerson(personEntry, scene, objects = []) {
  const parts = new Set();
  const shot = String(scene?.shot_type || '').toLowerCase();
  const cam = String(scene?.camera_angle || '').toLowerCase();
  const pose = String(personEntry?.pose_action || '');
  const wardrobe = String(personEntry?.wardrobe || '');
  const name = String(personEntry?.name || '');
  const action = String(scene?.objective_action || '');
  const text = `${pose} ${wardrobe} ${action}`;

  // A speaker attribution is not evidence that the speaker is drawn. Insert frames
  // (including isolated hands/props) are not anatomical character references.
  const offscreen = /\b(voice\s*over|voiceover|off[ -]?screen|narration|speech bubble|text box|text[- ]only)\b/i.test(`${pose} ${action}`)
    && !/\b(face|eyes?|head|hair|body|standing|sitting|walking|looking|wearing|armou?r|shirt|cloak)\b/i.test(`${pose} ${wardrobe}`);
  if (!personEntry || shot === 'insert' || shot === 'dialogue_insert' || offscreen) {
    return { parts: [], view_angle: 'front', held_objects: [] };
  }

  // Determine view angle for this specific person
  let viewAngle = 'front';
  if (BACK_RE.test(pose) || (cam.includes('over_shoulder') && /foreground|behind/i.test(`${personEntry?.position || ''} ${pose}`))) {
    viewAngle = 'back';
  } else if (PROFILE_RE.test(pose) || cam.includes('profile')) {
    viewAngle = 'profile';
  } else if (cam.includes('high') || cam.includes('top_down') || cam.includes('birds_eye')) {
    viewAngle = 'high';
  } else if (cam.includes('low')) {
    viewAngle = 'low';
  }

  // Parts shown
  if (viewAngle === 'back') {
    parts.add('back_cloak');
    parts.add('hair_head');
    if (wardrobe) parts.add('torso');
  } else {
    const faceHidden = /\b(face obscured|face hidden|face not visible|only (?:his|her|their|the) (?:hand|arm|boot|leg)|(?:his|her|their) own point of view)\b/i.test(pose)
      || (/\b(?:visor|helmet|hooded)\b/i.test(wardrobe) && !/\b(?:eye|eyes|face|expression|mouth|smirk|smile)\b/i.test(pose))
      || (/\b(?:hand|arm|boot|leg)\b/i.test(pose) && /\b(?:reaching in|only|just|close[- ]up of)\b/i.test(`${pose} ${action}`)
        && !/\b(?:his|her|their) (?:face|eyes|head)\b/i.test(pose));
    if (!faceHidden && (shot === 'close_up' || shot === 'extreme_close_up' || shot === 'medium' || FACE_RE.test(pose) || !BACK_RE.test(pose))) {
      parts.add('face');
    }
    if (!/\b(?:his|her|their) own point of view\b/i.test(pose) && !/\b(?:reaching in|only (?:his|her|their|the) (?:hand|arm|boot|leg))\b/i.test(pose)
        && (parts.has('face') || /\b(?:hair|head|helmet|hood)\b/i.test(`${pose} ${wardrobe}`))) {
      parts.add('hair_head');
    }
  }

  const limbOnly = /\b(?:reaching in|only|just|close[- ]up of)\b/i.test(`${pose} ${action}`)
    && /\b(?:hand|arm|boot|leg)\b/i.test(pose)
    && !/\b(?:body|chest|torso|standing|sitting|walking|striding)\b/i.test(pose);
  if (!limbOnly && (shot === 'medium' || shot === 'wide' || shot === 'over_shoulder' || wardrobe.trim().length > 4)) {
    parts.add('torso');
  }
  if (HANDS_RE.test(pose) || HANDS_RE.test(wardrobe)) {
    parts.add('arms_hands');
  }
  if (FULL_BODY_RE.test(pose) || FULL_BODY_RE.test(wardrobe) || (shot === 'wide' && /\b(standing|striding|leaping|kneeling|boots|legs|trousers)\b/i.test(text))) {
    parts.add('legs_boots');
    parts.add('full_body');
  }
  if (/\b(cloak|cape|back|hood)\b/i.test(wardrobe)) {
    parts.add('back_cloak');
  }

  if (limbOnly) {
    for (const part of ANATOMICAL_REF_PARTS) {
      if (part !== 'arms_hands' && part !== 'legs_boots') parts.delete(part);
    }
  }

  const heldObjs = (objects || []).filter((o) => {
    const cat = String(o.category || '').toLowerCase();
    if (cat === 'armor_wardrobe' || cat === 'furniture_architecture' || cat === 'environment') return false;
    const h = String(o.holder || '').toLowerCase();
    const nm = String(o.name || '').toLowerCase();
    return (h && name && (h.includes(name.toLowerCase()) || name.toLowerCase().includes(h)) && (cat === 'weapon' || cat === 'prop' || WEAPON_RE.test(nm)))
      || (WEAPON_RE.test(nm) && (WEAPON_RE.test(pose) || (h && name && h.includes(name.toLowerCase()))));
  });
  if (heldObjs.length > 0 || WEAPON_RE.test(pose)) {
    parts.add('weapon_prop');
    parts.add('arms_hands');
  }

  // Unknown framing is not evidence of a visible face or outfit.


  return {
    parts: [...parts],
    view_angle: viewAngle,
    held_objects: heldObjs.map((o) => o.name).filter(Boolean),
  };
}

export function classifyPrimaryCluster(parts, viewAngle, scene) {
  const shot = String(scene?.shot_type || '').toLowerCase();
  const action = String(scene?.objective_action || '');
  if (parts.includes('full_body')) {
    if (ACTION_RE.test(action) || shot === 'action_blur') return 'action_combat';
    return 'full_body';
  }
  if (parts.includes('weapon_prop') && ACTION_RE.test(action)) return 'action_combat';
  if (shot === 'close_up' || shot === 'extreme_close_up') {
    if (viewAngle === 'profile' || viewAngle === 'back') return 'profile_back';
    if (parts.includes('face')) return 'face_expression';
    if (parts.includes('weapon_prop')) return 'weapons_props';
    if (parts.includes('arms_hands') || parts.includes('legs_boots')) return 'action_combat';
  }
  if (viewAngle === 'back' || viewAngle === 'profile') return 'profile_back';
  if (parts.includes('weapon_prop')) return 'weapons_props';
  if (parts.includes('torso')) return 'upper_body';
  if (parts.includes('face')) return 'face_expression';
  if (parts.includes('back_cloak')) return 'profile_back';
  if (parts.includes('arms_hands') || parts.includes('legs_boots')) return 'action_combat';
  return 'other_scenes';
}

export const WEB_CLUSTER_META = [
  { id: 'face_expression', label: 'Face & Expressions',   angleDeg: -135, color: '#38bdf8' },
  { id: 'upper_body',      label: 'Upper Body & Wardrobe',angleDeg: -45,  color: '#a78bfa' },
  { id: 'full_body',       label: 'Full Body & Stance',   angleDeg: 35,   color: '#f472b6' },
  { id: 'action_combat',   label: 'Action & Combat',      angleDeg: 105,  color: '#f59e0b' },
  { id: 'weapons_props',   label: 'Weapons & Props',      angleDeg: 165,  color: '#fb7185' },
  { id: 'profile_back',    label: 'Profile & Back Views', angleDeg: -175, color: '#34d399' },
  { id: 'other_scenes',    label: 'Other Appearances',    angleDeg: 135,  color: '#94a3b8' },
];

function matchPersonToEntity(person, entity, aliasesLower) {
  if (!person) return false;
  if (person.entity_id && entity.entity_id && person.entity_id === entity.entity_id) return true;
  const pName = String(person.name || '').trim().toLowerCase();
  if (!pName) return false;
  if (aliasesLower.has(pName)) return true;
  const canon = String(entity.canonical_name || entity.handle || '').trim().toLowerCase();
  if (canon && (pName === canon || pName.includes(canon) || (canon.length >= 5 && canon.includes(pName)))) {
    return true;
  }
  return false;
}

/**
 * Build story-local directory of characters, objects, and world entities with panel counts & cover thumbnails.
 */
export function buildEntityIndex(db, catalog) {
  ensureGraphSchema(db);
  const entities = listEntities(db, { includeMerged: false });
  const aliasRows = db.prepare('SELECT entity_id, alias_raw FROM entity_aliases').all();
  const aliasMap = new Map();
  for (const r of aliasRows) {
    if (!aliasMap.has(r.entity_id)) aliasMap.set(r.entity_id, new Set());
    aliasMap.get(r.entity_id).add(String(r.alias_raw || '').trim().toLowerCase());
  }

  const items = (catalog.ribbon_panels && catalog.ribbon_panels.length) ? catalog.ribbon_panels : (catalog.panels || []);
  const itemByKey = new Map(items.map((it) => [it.key, it]));

  // Map sightings & spoken lines per entity
  const sightingPanels = new Map();
  for (const row of db.prepare('SELECT entity_id, panel_key FROM panel_sightings').all()) {
    if (!sightingPanels.has(row.entity_id)) sightingPanels.set(row.entity_id, new Set());
    sightingPanels.get(row.entity_id).add(row.panel_key);
  }
  const spokenPanels = new Map();
  for (const row of db.prepare('SELECT speaker_entity_id, panel_key FROM spoken_lines WHERE speaker_entity_id IS NOT NULL').all()) {
    if (!spokenPanels.has(row.speaker_entity_id)) spokenPanels.set(row.speaker_entity_id, new Set());
    spokenPanels.get(row.speaker_entity_id).add(row.panel_key);
  }

  // Also index panel_scenes.people_json & objects_json directly by entity_id and lowercased name
  const scenePanelsById = new Map();
  const scenePanelsByName = new Map();
  for (const it of items) {
    if (it.is_non_story || !it.scene) continue;
    for (const p of it.scene.people || []) {
      if (p.entity_id) {
        if (!scenePanelsById.has(p.entity_id)) scenePanelsById.set(p.entity_id, []);
        scenePanelsById.get(p.entity_id).push(it);
      }
      const nm = String(p.name || '').trim().toLowerCase();
      if (nm) {
        if (!scenePanelsByName.has(nm)) scenePanelsByName.set(nm, []);
        scenePanelsByName.get(nm).push(it);
      }
    }
    for (const o of it.scene.objects || []) {
      if (o.entity_id) {
        if (!scenePanelsById.has(o.entity_id)) scenePanelsById.set(o.entity_id, []);
        scenePanelsById.get(o.entity_id).push(it);
      }
      const nm = String(o.name || '').trim().toLowerCase();
      if (nm) {
        if (!scenePanelsByName.has(nm)) scenePanelsByName.set(nm, []);
        scenePanelsByName.get(nm).push(it);
      }
    }
  }

  const out = [];
  for (const ent of entities) {
    const keys = new Set();
    const pushIfExists = (k) => { if (itemByKey.has(k)) keys.add(k); };
    for (const k of sightingPanels.get(ent.entity_id) || []) pushIfExists(k);
    for (const k of spokenPanels.get(ent.entity_id) || []) pushIfExists(k);
    for (const it of scenePanelsById.get(ent.entity_id) || []) keys.add(it.key);

    const lowerNames = new Set([
      String(ent.canonical_name || '').trim().toLowerCase(),
      String(ent.handle || '').trim().toLowerCase(),
      ...(aliasMap.get(ent.entity_id) || []),
    ].filter(Boolean));
    for (const ln of lowerNames) {
      for (const it of scenePanelsByName.get(ln) || []) keys.add(it.key);
    }

    const panelList = [...keys].map((k) => itemByKey.get(k)).filter(Boolean);
    if (!panelList.length && ent.status === 'unresolved') continue;

    // Pick best representative thumbnail (prefer solo close_up/medium with clean art)
    const scored = panelList.map((it) => {
      let score = 0;
      const st = String(it.scene?.shot_type || '');
      if (st === 'close_up') score += 5;
      else if (st === 'medium') score += 4;
      else if (st === 'wide') score += 2;
      if ((it.scene?.people || []).length === 1) score += 3;
      if (!(it.spoken_lines && it.spoken_lines.length)) score += 2;
      return { it, score };
    }).sort((a, b) => b.score - a.score);

    const thumb = scored[0]?.it?.image_url || null;
    const chSet = [...new Set(panelList.map((it) => it.chapter))].sort((a, b) => parseChapterNum(a) - parseChapterNum(b));

    out.push({
      entity_id: ent.entity_id,
      bucket: ent.bucket,
      status: ent.status,
      name: ent.canonical_name || ent.handle || ent.entity_id,
      slug: ent.canonical_slug || ent.entity_id,
      titles: safeJson(ent.titles_json, []),
      panel_count: panelList.length,
      chapters: chSet,
      first_chapter: chSet[0] || ent.first_seen_chapter || null,
      last_chapter: chSet[chSet.length - 1] || ent.last_seen_chapter || null,
      thumb_url: thumb,
    });
  }

  out.sort((a, b) => b.panel_count - a.panel_count || a.name.localeCompare(b.name));
  return out;
}

/**
 * Build full Character Reference Web payload for a selected entity (Part 1).
 */
export function buildEntityReferenceWeb(db, catalog, entityQuery) {
  ensureGraphSchema(db);
  const ent = findEntityByAliasOrId(db, entityQuery);
  if (!ent) return null;

  const aliases = db.prepare('SELECT alias_raw FROM entity_aliases WHERE entity_id = ?').all(ent.entity_id).map((r) => r.alias_raw);
  const aliasesLower = new Set([
    String(ent.canonical_name || '').trim().toLowerCase(),
    String(ent.handle || '').trim().toLowerCase(),
    ...aliases.map((a) => String(a || '').trim().toLowerCase()),
  ].filter(Boolean));

  // Load any persisted manual part/pose overrides from entity_ref_parts
  const refOverrides = new Map();
  try {
    const rows = db.prepare('SELECT * FROM entity_ref_parts WHERE entity_id = ?').all(ent.entity_id);
    for (const r of rows) {
      refOverrides.set(r.panel_key, {
        parts: safeJson(r.parts_json, null),
        view_angle: r.view_angle || null,
        wardrobe_note: r.wardrobe_note || '',
        pose_note: r.pose_note || '',
        pinned: Boolean(r.pinned),
        updated_at: r.updated_at,
      });
    }
  } catch {
    // Table may not exist on older test DBs before migration
  }

  const items = (catalog.ribbon_panels && catalog.ribbon_panels.length) ? catalog.ribbon_panels : (catalog.panels || []);
  const itemByKey = new Map(items.map((it) => [it.key, it]));

  // Prefer only published, entity-owned, verified cutouts with usable crop boxes.
  const publishedCutouts = new Map();
  try {
    for (const crop of db.prepare(`
      SELECT dl.doc_key, dl.entity_id, dl.bbox_json, dl.meta_json, pb.rel_path
      FROM design_layers dl JOIN pixel_blobs pb ON pb.blob_hash = dl.blob_hash
      WHERE dl.entity_id = ? AND dl.visible = 1 AND dl.layer_kind = 'object_cutout'
        AND pb.rel_path != '' ORDER BY dl.id DESC`).all(ent.entity_id)) {
      const meta = safeJson(crop.meta_json, {});
      const bbox = safeJson(crop.bbox_json, null);
      if (crop.entity_id !== ent.entity_id || !meta.verified ||
          !bbox || !['x', 'y', 'w', 'h'].every((k) => Number.isFinite(Number(bbox[k]))) ||
          Number(bbox.w) <= 0 || Number(bbox.h) <= 0) continue;
      publishedCutouts.set(crop.doc_key, '/img/' + crop.rel_path.split('/').map(encodeURIComponent).join('/'));
    }
  } catch (error) {
    if (!/no such table/i.test(error.message)) throw error;
  }

  // Collect all matching panels (from sightings, spoken_lines, and panel_scenes)
  const matchedKeys = new Set();
  for (const r of db.prepare('SELECT panel_key FROM panel_sightings WHERE entity_id = ?').all(ent.entity_id)) {
    if (itemByKey.has(r.panel_key)) matchedKeys.add(r.panel_key);
  }
  for (const r of db.prepare('SELECT panel_key FROM spoken_lines WHERE speaker_entity_id = ?').all(ent.entity_id)) {
    if (itemByKey.has(r.panel_key)) matchedKeys.add(r.panel_key);
  }

  for (const it of items) {
    if (it.is_non_story || !it.scene) continue;
    if (ent.bucket === 'people') {
      if ((it.scene.people || []).some((p) => matchPersonToEntity(p, ent, aliasesLower))) {
        matchedKeys.add(it.key);
      }
    } else if (ent.bucket === 'objects') {
      if ((it.scene.objects || []).some((o) => matchPersonToEntity(o, ent, aliasesLower))) {
        matchedKeys.add(it.key);
      }
    } else {
      const settingTxt = `${it.scene.setting_name || ''} ${it.scene.setting_visual || ''}`.toLowerCase();
      if ([...aliasesLower].some((a) => a.length >= 4 && settingTxt.includes(a))) {
        matchedKeys.add(it.key);
      }
    }
  }

  // Resolve entity lookup map for wikilinks
  const allEntities = listEntities(db, { includeMerged: false });
  const entityByLower = new Map();
  for (const e of allEntities) {
    if (e.canonical_name) entityByLower.set(e.canonical_name.toLowerCase(), e);
    if (e.handle) entityByLower.set(e.handle.toLowerCase(), e);
  }

  const nodes = [];
  const coOccurrenceCounts = new Map();
  const wardrobeSet = new Map();
  const partTotals = {};
  for (const p of REF_PARTS_CATALOG) partTotals[p.id] = 0;

  // Sort matched panels in canonical chapter + sequence order
  const orderedPanels = [...matchedKeys]
    .map((k) => itemByKey.get(k))
    .filter(Boolean)
    .sort((a, b) => parseChapterNum(a.chapter) - parseChapterNum(b.chapter) || (a.seq || 0) - (b.seq || 0));

  for (const it of orderedPanels) {
    const sc = it.scene || null;
    const people = sc?.people || [];
    const objects = sc?.objects || [];
    const personMatch = people.find((p) => matchPersonToEntity(p, ent, aliasesLower)) || null;
    const derived = derivePartsShownForPerson(personMatch, sc, objects);
    const ov = refOverrides.get(it.key) || null;

    // Manual labels cannot turn a voice-only/prop insert into a character sheet.
    const partsShown = (!personMatch || /^(?:insert|dialogue_insert)$/i.test(sc?.shot_type || '') || !derived.parts.length)
      ? (ov?.parts || derived.parts).filter((part) => !ANATOMICAL_REF_PARTS.has(part))
      : (ov?.parts && ov.parts.length) ? ov.parts : derived.parts;
    const viewAngle = ov?.view_angle || derived.view_angle;
    const wardrobe = ov?.wardrobe_note || personMatch?.wardrobe || '';
    const poseAction = ov?.pose_note || personMatch?.pose_action || sc?.objective_action || '';
    const clusterId = classifyPrimaryCluster(partsShown, viewAngle, sc);

    for (const p of partsShown) {
      partTotals[p] = (partTotals[p] || 0) + 1;
    }
    if (wardrobe) {
      const wKey = wardrobe.slice(0, 64);
      wardrobeSet.set(wKey, (wardrobeSet.get(wKey) || 0) + 1);
    }

    // Build wikilinks to co-occurring characters, objects, and setting
    const wikilinks = [];
    const seenLink = new Set();
    for (const p of people) {
      if (matchPersonToEntity(p, ent, aliasesLower)) continue;
      const nm = String(p.name || '').trim();
      if (!nm || seenLink.has(nm.toLowerCase())) continue;
      seenLink.add(nm.toLowerCase());
      const linkedEnt = entityByLower.get(nm.toLowerCase()) || null;
      wikilinks.push({
        kind: 'person',
        name: nm,
        entity_id: p.entity_id || linkedEnt?.entity_id || null,
      });
      const ck = linkedEnt?.entity_id || nm;
      const cur = coOccurrenceCounts.get(ck) || { entity_id: linkedEnt?.entity_id || null, name: linkedEnt?.canonical_name || nm, kind: 'person', count: 0 };
      cur.count += 1;
      coOccurrenceCounts.set(ck, cur);
    }
    for (const o of objects) {
      const nm = String(o.name || '').trim();
      if (!nm || seenLink.has(nm.toLowerCase())) continue;
      seenLink.add(nm.toLowerCase());
      const linkedEnt = entityByLower.get(nm.toLowerCase()) || null;
      wikilinks.push({
        kind: 'object',
        name: nm,
        category: o.category || '',
        entity_id: o.entity_id || linkedEnt?.entity_id || null,
      });
      if (o.category === 'weapon' || o.category === 'armor_wardrobe' || linkedEnt) {
        const ck = linkedEnt?.entity_id || nm;
        const cur = coOccurrenceCounts.get(ck) || { entity_id: linkedEnt?.entity_id || null, name: linkedEnt?.canonical_name || nm, kind: 'object', count: 0 };
        cur.count += 1;
        coOccurrenceCounts.set(ck, cur);
      }
    }

    const dialoguePreview = (it.spoken_lines || [])
      .map((l) => (l.speaker_name ? `[${l.speaker_name}] ${l.verbatim_text}` : l.verbatim_text))
      .join(' · ')
      .slice(0, 140);

    nodes.push({
      panel_key: it.key,
      panel_id: it.id,
      chapter: it.chapter,
      image_url: it.image_url,
      crop_url: publishedCutouts.get(it.key) || null,
      is_cutout: publishedCutouts.has(it.key),
      width_px: it.width_px || 900,
      height_px: it.height_px || 900,
      cluster_id: clusterId,
      parts_shown: partsShown,
      view_angle: viewAngle,
      pinned: Boolean(ov?.pinned),
      manual_override: Boolean(ov),
      what_it_is: {
        shot_type: sc?.shot_type || 'unknown',
        camera_angle: sc?.camera_angle || 'eye_level',
        setting_name: sc?.setting_name || '',
        pose_action: poseAction,
        wardrobe,
        held_objects: derived.held_objects,
        objective_action: sc?.objective_action || '',
        dialogue_preview: dialoguePreview,
        clean_no_text: !(it.spoken_lines && it.spoken_lines.length),
        solo: people.length <= 1,
      },
      wikilinks: wikilinks.slice(0, 8),
    });
  }

  // Sheet representatives: verified published isolation first, then clean art,
  // then clear close/medium character appearances. Preserve sequence for ties.
  nodes.sort((a, b) => {
    const score = (node) => {
      const shot = node.what_it_is.shot_type;
      return (node.is_cutout ? 100 : 0) + (node.what_it_is.clean_no_text ? 20 : 0)
        + (shot === 'close_up' || shot === 'extreme_close_up' ? 8 : shot === 'medium' ? 6 : 0)
        + (node.what_it_is.solo ? 2 : 0);
    };
    return score(b) - score(a);
  });

  // Group counts per cluster
  const clusters = WEB_CLUSTER_META.map((c) => ({
    ...c,
    count: nodes.filter((n) => n.cluster_id === c.id).length,
  })).filter((c) => c.count > 0);

  const coEntities = [...coOccurrenceCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 18);

  const wardrobes = [...wardrobeSet.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([text, count]) => ({ text, count }));

  const chSet = [...new Set(nodes.map((n) => n.chapter))].sort((a, b) => parseChapterNum(a) - parseChapterNum(b));

  return {
    hub: {
      entity_id: ent.entity_id,
      bucket: ent.bucket,
      status: ent.status,
      name: ent.canonical_name || ent.handle || ent.entity_id,
      slug: ent.canonical_slug || ent.entity_id,
      titles: safeJson(ent.titles_json, []),
      aliases: [...new Set(aliases)].slice(0, 12),
      chapters: chSet,
      total_refs: nodes.length,
      pinned_count: nodes.filter((n) => n.pinned).length,
      clean_art_count: nodes.filter((n) => n.what_it_is.clean_no_text).length,
      wardrobes,
      co_entities: coEntities,
    },
    parts_catalog: REF_PARTS_CATALOG,
    view_angles: VIEW_ANGLES_CATALOG,
    part_totals: partTotals,
    clusters,
    nodes,
  };
}
