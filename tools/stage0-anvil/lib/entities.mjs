// Canonical entity registry: strict taxonomy buckets, alias resolution, non-diegetic slots.
//
// canonical_entities.json shape:
// {
//   "schema": "canonical-entities/1",
//   "series": "...",
//   "entities": [
//     { "id": "Kaien_Balzak", "type": "character", "display_name": "Kaien Balzak", "aliases": ["Balzak"] },
//     { "id": "Fenris_Greatsword", "type": "weapon", ... },
//     ...
//   ]
// }
//
// Types: character | weapon | location | faction | ability | unidentified
// (non_diegetic is NOT a declarable type: "Narrator" / "Offscreen_Voice" are special
// speaker slots only and must never become entities or pages.)
//
// Safety rules (entity ids become wiki filenames on Windows NTFS):
//   * ids and unlisted Unidentified_* ids must match /^[A-Za-z][A-Za-z0-9_-]*$/
//     (blocks "../", drive letters, colons, spaces, non-ASCII path tricks)
//   * ids, aliases and casing are case-insensitively unique; resolution always
//     canonicalizes back to the declared casing so NTFS can never clobber files
//   * aliases may not shadow non-diegetic slots or Unidentified_* slots
import { readJsonStrict } from './fs-util.mjs';

export const NON_DIEGETIC_SLOTS = new Set(['Narrator', 'Offscreen_Voice']);
export const DIEGETIC_TYPES = new Set(['character', 'weapon', 'location', 'faction', 'ability', 'unidentified']);
export const KNOWN_TYPES = new Set(DIEGETIC_TYPES);
export const BUCKETS = ['characters', 'weapons', 'locations', 'factions', 'abilities', 'unidentified', 'chapters'];

export const SAFE_ID_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;

export function isSafeEntityId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id);
}

export function isUnidentifiedId(id) {
  return /^unidentified_/i.test(String(id || ''));
}

export class EntitiesError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EntitiesError';
    this.exitCode = 2;
  }
}

export function bucketFor(entity) {
  if (!entity) return null;
  if (entity.type === 'unidentified' || isUnidentifiedId(entity.id)) return 'unidentified';
  switch (entity.type) {
    case 'character': return 'characters';
    case 'weapon': return 'weapons';
    case 'location': return 'locations';
    case 'faction': return 'factions';
    case 'ability': return 'abilities';
    default: return null; // undeclared types are never written to any bucket
  }
}

export async function loadEntities(entitiesPath) {
  const raw = readJsonStrict(entitiesPath);
  const list = raw.entities;
  if (!Array.isArray(list) || list.length === 0) {
    throw new EntitiesError(`${entitiesPath} must contain a non-empty entities[] array`);
  }
  const byId = new Map();
  const byIdLower = new Map();
  const aliasToId = new Map();
  const conflicts = [];

  for (const e of list) {
    if (typeof e?.id !== 'string' || !e.id.trim()) {
      throw new EntitiesError(`${entitiesPath}: every entity needs a non-empty string "id"`);
    }
    if (!isSafeEntityId(e.id)) {
      throw new EntitiesError(`${entitiesPath}: entity id "${e.id}" is not a safe identifier (must match /^[A-Za-z][A-Za-z0-9_-]*$/) — ids become wiki filenames`);
    }
    if (NON_DIEGETIC_SLOTS.has(e.id)) {
      throw new EntitiesError(`${entitiesPath}: "${e.id}" is a non-diegetic slot and must never be declared as a canonical entity`);
    }
    if (byId.has(e.id)) {
      throw new EntitiesError(`${entitiesPath}: duplicate entity id "${e.id}"`);
    }
    const lower = e.id.toLowerCase();
    if (byIdLower.has(lower)) {
      throw new EntitiesError(`${entitiesPath}: entity id "${e.id}" collides case-insensitively with "${byIdLower.get(lower)}" (Windows filesystems cannot hold both)`);
    }
    if (!KNOWN_TYPES.has(e.type)) {
      throw new EntitiesError(`${entitiesPath}: entity "${e.id}" has unknown type "${e.type}" (known: ${[...KNOWN_TYPES].join(', ')})`);
    }
    byId.set(e.id, e);
    byIdLower.set(lower, e.id);
  }

  for (const e of list) {
    for (const alias of e.aliases ?? []) {
      if (typeof alias !== 'string' || !alias.trim()) {
        throw new EntitiesError(`${entitiesPath}: entity "${e.id}" has a blank alias`);
      }
      if (NON_DIEGETIC_SLOTS.has(alias)) {
        throw new EntitiesError(`${entitiesPath}: alias "${alias}" of "${e.id}" shadows a non-diegetic slot`);
      }
      if (isUnidentifiedId(alias)) {
        throw new EntitiesError(`${entitiesPath}: alias "${alias}" of "${e.id}" shadows the Unidentified_* slot namespace`);
      }
      const key = alias.toLowerCase();
      const existing = aliasToId.get(key);
      if (existing && existing !== e.id) {
        conflicts.push(`alias "${alias}" maps to both "${existing}" and "${e.id}"`);
      } else if (!existing) {
        aliasToId.set(key, e.id);
      }
      const asId = byIdLower.get(key);
      if (asId && asId !== e.id) {
        conflicts.push(`alias "${alias}" of "${e.id}" collides with entity id "${asId}"`);
      }
    }
  }
  if (conflicts.length) {
    throw new EntitiesError(`${entitiesPath}: ambiguous alias map (duplicate alias pages are banned):\n  - ${conflicts.join('\n  - ')}`);
  }

  // resolve(idOrAlias) -> { id, type, special, via_alias } | null
  // special: 'narrator' | 'offscreen' | 'unidentified' | null
  function resolve(idOrAlias) {
    if (typeof idOrAlias !== 'string') return null;
    const s = idOrAlias.trim();
    if (!s) return null;
    if (NON_DIEGETIC_SLOTS.has(s)) {
      return { id: s, type: 'non_diegetic', special: s === 'Narrator' ? 'narrator' : 'offscreen' };
    }
    const direct = byId.get(s) ?? byId.get(byIdLower.get(s.toLowerCase()) ?? '');
    if (direct) return { id: direct.id, type: direct.type, special: null };
    const aliasId = aliasToId.get(s.toLowerCase());
    if (aliasId) return { id: aliasId, type: byId.get(aliasId).type, special: null, via_alias: s };
    if (isUnidentifiedId(s)) {
      if (!isSafeEntityId(s)) return null; // blocks "Unidentified_../../pwn" and friends
      return { id: s, type: 'unidentified', special: 'unidentified' };
    }
    return null;
  }

  function resolveId(idOrAlias) {
    const r = resolve(idOrAlias);
    return r ? r.id : null;
  }

  return {
    raw,
    path: entitiesPath,
    series: typeof raw.series === 'string' ? raw.series : null,
    byId,
    aliasToId,
    resolve,
    resolveId,
    // diegetic = can be drawn in a panel / carry state / be mentioned
    isDiegetic(idOrAlias) {
      const r = resolve(idOrAlias);
      return !!r && r.special !== 'narrator' && r.special !== 'offscreen';
    },
  };
}
