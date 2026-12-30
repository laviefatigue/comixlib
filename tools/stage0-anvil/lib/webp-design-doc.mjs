/**
 * webp-design-doc.mjs
 *
 * Domain-agnostic Lossless WebP (VP8L) Design Document & Layer Engine.
 *
 * Separates three distinct concerns cleanly:
 *   1. Codec Layer    — Immutable Lossless WebP (VP8L) pixel rasters (content-addressed
 *                       by SHA-256 in `pixel_blobs`), with PNG/JPEG/GIF accepted at
 *                       import/export boundaries.
 *   2. Editing Layer  — In-memory RGBA ops (crop, rotate, scrub, flat-ink extraction,
 *                       object isolation & contour tracing) with zero generation loss.
 *   3. Document Layer — Non-destructive SQLite layer stack (`design_layers`) combining
 *                       Lossless WebP rasters/masks/cutouts with pixel-aligned SVG vector
 *                       traces and semantic HTML/CSS highlight overlays.
 *
 * Reusable across comic panels, DUP v2 packets, Design Forge flat assets, sprites,
 * and interactive web-design surfaces.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export const DESIGN_LAYER_KINDS = new Set([
  'base_raster',
  'cleanup_patch',
  'clean_plate',
  'flat_ink',
  'isolation_mask',
  'object_cutout',
  'trace_svg',
  'highlight_region',
  'html_overlay',
]);

/**
 * Parse image header bytes without decoding pixel payloads.
 * Supports WebP (VP8L lossless, VP8 lossy, VP8X extended), PNG, JPEG, and GIF.
 *
 * @param {Buffer} buf - First >= 30 bytes (or full buffer for JPEG SOF scan)
 * @returns {{ width: number, height: number, format: string, codec: string, lossless: boolean, has_alpha: boolean } | null}
 */
export function parseImageHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG
  if (buf.length >= 24 && buf.subarray(0, 8).equals(PNG_SIG)) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    const colorType = buf.length > 25 ? buf[25] : 2;
    const hasAlpha = colorType === 4 || colorType === 6;
    return { width, height, format: 'png', codec: 'PNG', lossless: true, has_alpha: hasAlpha };
  }

  // WebP (RIFF....WEBP)
  if (
    buf.length >= 30 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 12) === 'WEBP'
  ) {
    const chunk = buf.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const flags = buf[20];
      const hasAlpha = Boolean(flags & 0x10);
      const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      // Check if an embedded VP8L chunk follows for lossless detection
      const lossless = buf.indexOf('VP8L', 30, 'ascii') !== -1;
      return { width, height, format: 'webp', codec: lossless ? 'VP8L' : 'VP8X', lossless, has_alpha: hasAlpha };
    }
    if (chunk === 'VP8L') {
      // Byte 20 is 0x2f signature; bits 0..13 = width-1, bits 14..27 = height-1, bit 28 = alpha
      if (buf[20] !== 0x2f) return null;
      const b0 = buf[21];
      const b1 = buf[22];
      const b2 = buf[23];
      const b3 = buf[24];
      const width = 1 + (b0 | ((b1 & 0x3f) << 8));
      const height = 1 + (((b1 & 0xc0) >> 6) | (b2 << 2) | ((b3 & 0x0f) << 10));
      const hasAlpha = Boolean(b3 & 0x10);
      return { width, height, format: 'webp', codec: 'VP8L', lossless: true, has_alpha: hasAlpha };
    }
    if (chunk === 'VP8 ') {
      // Keyframe start code 0x9d 0x01 0x2a at offset 23..25
      if (buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return { width, height, format: 'webp', codec: 'VP8', lossless: false, has_alpha: false };
      }
    }
  }

  // GIF
  if (buf.length >= 10 && (buf.toString('ascii', 0, 6) === 'GIF89a' || buf.toString('ascii', 0, 6) === 'GIF87a')) {
    return {
      width: buf.readUInt16LE(6),
      height: buf.readUInt16LE(8),
      format: 'gif',
      codec: 'GIF',
      lossless: true,
      has_alpha: true,
    };
  }

  // JPEG (scan SOF markers)
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < buf.length) {
      if (buf[offset] !== 0xff) {
        offset++;
        continue;
      }
      while (offset < buf.length && buf[offset] === 0xff) offset++;
      if (offset >= buf.length) break;
      const marker = buf[offset++];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 7 < buf.length) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return { width, height, format: 'jpeg', codec: 'JPEG', lossless: false, has_alpha: false };
      }
      offset += segLen;
    }
  }

  return null;
}

/**
 * Fast header-only image dimension & codec reader (<1ms, zero pixel decoding).
 * Works on Lossless WebP (VP8L), lossy WebP (VP8/VP8X), PNG, JPEG, and GIF.
 */
export async function readImageDimensions(filePath) {
  const fh = await fsp.open(filePath, 'r');
  try {
    // 4096 bytes covers PNG, WebP (including VP8X + chunk scan), GIF, and almost all JPEG SOF headers
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    let parsed = parseImageHeader(buf.subarray(0, bytesRead));
    if (!parsed && bytesRead === buf.length && buf[0] === 0xff && buf[1] === 0xd8) {
      // Fallback for JPEGs with very large EXIF blocks before SOF
      const big = Buffer.alloc(65536);
      const { bytesRead: br2 } = await fh.read(big, 0, big.length, 0);
      parsed = parseImageHeader(big.subarray(0, br2));
    }
    if (!parsed) {
      throw new Error(`Unsupported or corrupt image header: ${filePath}`);
    }
    return parsed;
  } finally {
    await fh.close();
  }
}

export function ensureDesignDocSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pixel_blobs (
      blob_hash   TEXT PRIMARY KEY,
      rel_path    TEXT NOT NULL,
      mime        TEXT NOT NULL DEFAULT 'image/webp',
      codec       TEXT NOT NULL DEFAULT 'VP8L',
      lossless    INTEGER NOT NULL DEFAULT 1,
      width_px    INTEGER NOT NULL DEFAULT 0,
      height_px   INTEGER NOT NULL DEFAULT 0,
      has_alpha   INTEGER NOT NULL DEFAULT 0,
      bytes       INTEGER NOT NULL DEFAULT 0,
      source_kind TEXT NOT NULL DEFAULT 'panel',
      created_at  TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS design_layers (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      doc_key     TEXT NOT NULL,
      layer_kind  TEXT NOT NULL,
      label       TEXT NOT NULL DEFAULT '',
      entity_id   TEXT NOT NULL DEFAULT '',
      z_index     INTEGER NOT NULL DEFAULT 10,
      visible     INTEGER NOT NULL DEFAULT 1,
      opacity     REAL NOT NULL DEFAULT 1.0,
      blend_mode  TEXT NOT NULL DEFAULT 'normal',
      bbox_json   TEXT NOT NULL DEFAULT '{}',
      blob_hash   TEXT REFERENCES pixel_blobs(blob_hash),
      svg_markup  TEXT NOT NULL DEFAULT '',
      html_markup TEXT NOT NULL DEFAULT '',
      meta_json   TEXT NOT NULL DEFAULT '{}',
      actor       TEXT NOT NULL DEFAULT 'ui',
      created_at  TEXT NOT NULL,
      updated_at  TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_pixel_blobs_rel ON pixel_blobs(rel_path);
    CREATE INDEX IF NOT EXISTS idx_design_layers_doc ON design_layers(doc_key, z_index, id);
    CREATE INDEX IF NOT EXISTS idx_design_layers_entity ON design_layers(entity_id);
    CREATE INDEX IF NOT EXISTS idx_design_layers_kind ON design_layers(layer_kind);
  `);
}

function safeJson(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

/**
 * Register an existing image file into the content-addressed `pixel_blobs` table.
 * Computes SHA-256 + header metadata without decoding full pixels.
 */
export async function registerPixelBlob(db, absRoot, relPath, { sourceKind = 'layer' } = {}) {
  ensureDesignDocSchema(db);
  const normRel = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '');
  const absPath = path.resolve(absRoot, normRel);
  const [raw, stat] = await Promise.all([fsp.readFile(absPath), fsp.stat(absPath)]);
  const blobHash = crypto.createHash('sha256').update(raw).digest('hex');
  const hdr = parseImageHeader(raw) || {
    width: 0,
    height: 0,
    format: path.extname(normRel).slice(1).toLowerCase() || 'webp',
    codec: 'UNKNOWN',
    lossless: true,
    has_alpha: false,
  };
  const mime =
    hdr.format === 'webp' ? 'image/webp'
      : hdr.format === 'png' ? 'image/png'
      : hdr.format === 'jpeg' ? 'image/jpeg'
      : hdr.format === 'gif' ? 'image/gif'
      : 'application/octet-stream';
  const now = new Date().toISOString();

  db.prepare(`
    INSERT INTO pixel_blobs (blob_hash, rel_path, mime, codec, lossless, width_px, height_px, has_alpha, bytes, source_kind, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(blob_hash) DO UPDATE SET
      rel_path = excluded.rel_path,
      width_px = CASE WHEN excluded.width_px > 0 THEN excluded.width_px ELSE pixel_blobs.width_px END,
      height_px = CASE WHEN excluded.height_px > 0 THEN excluded.height_px ELSE pixel_blobs.height_px END
  `).run(
    blobHash,
    normRel,
    mime,
    hdr.codec,
    hdr.lossless ? 1 : 0,
    hdr.width,
    hdr.height,
    hdr.has_alpha ? 1 : 0,
    stat.size,
    sourceKind,
    now,
  );

  return {
    blob_hash: blobHash,
    rel_path: normRel,
    mime,
    codec: hdr.codec,
    lossless: Boolean(hdr.lossless),
    width_px: hdr.width,
    height_px: hdr.height,
    has_alpha: Boolean(hdr.has_alpha),
    bytes: stat.size,
  };
}

export function addDesignLayer(
  db,
  {
    docKey,
    layerKind,
    label = '',
    entityId = '',
    zIndex = 10,
    visible = true,
    opacity = 1.0,
    blendMode = 'normal',
    bbox = {},
    blobHash = null,
    svgMarkup = '',
    htmlMarkup = '',
    meta = {},
    actor = 'ui',
  },
) {
  ensureDesignDocSchema(db);
  if (!docKey) throw new Error('docKey is required');
  if (!DESIGN_LAYER_KINDS.has(layerKind)) {
    throw new Error(`Invalid layer_kind: ${layerKind}`);
  }
  const now = new Date().toISOString();
  const res = db.prepare(`
    INSERT INTO design_layers (
      doc_key, layer_kind, label, entity_id, z_index, visible, opacity, blend_mode,
      bbox_json, blob_hash, svg_markup, html_markup, meta_json, actor, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    docKey,
    layerKind,
    String(label || ''),
    String(entityId || ''),
    Number(zIndex) || 10,
    visible ? 1 : 0,
    Math.max(0, Math.min(1, Number(opacity ?? 1))),
    String(blendMode || 'normal'),
    JSON.stringify(bbox || {}),
    blobHash || null,
    String(svgMarkup || ''),
    String(htmlMarkup || ''),
    JSON.stringify(meta || {}),
    String(actor || 'ui'),
    now,
    now,
  );
  return getDesignLayerById(db, Number(res.lastInsertRowid));
}

function hydrateLayerRow(r) {
  if (!r) return null;
  const relPath = r.blob_rel_path || null;
  return {
    id: r.id,
    doc_key: r.doc_key,
    layer_kind: r.layer_kind,
    label: r.label,
    entity_id: r.entity_id || null,
    z_index: r.z_index,
    visible: Boolean(r.visible),
    opacity: Number(r.opacity ?? 1),
    blend_mode: r.blend_mode || 'normal',
    bbox: safeJson(r.bbox_json, {}),
    blob_hash: r.blob_hash || null,
    blob: relPath
      ? {
          blob_hash: r.blob_hash,
          rel_path: relPath,
          url: '/img/' + relPath.split('/').map(encodeURIComponent).join('/'),
          mime: r.blob_mime,
          codec: r.blob_codec,
          lossless: Boolean(r.blob_lossless),
          width_px: r.blob_width_px,
          height_px: r.blob_height_px,
          has_alpha: Boolean(r.blob_has_alpha),
          bytes: r.blob_bytes,
        }
      : null,
    svg_markup: r.svg_markup || '',
    html_markup: r.html_markup || '',
    meta: safeJson(r.meta_json, {}),
    actor: r.actor,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

export function getDesignLayerById(db, id) {
  ensureDesignDocSchema(db);
  const row = db.prepare(`
    SELECT l.*,
           b.rel_path AS blob_rel_path,
           b.mime AS blob_mime,
           b.codec AS blob_codec,
           b.lossless AS blob_lossless,
           b.width_px AS blob_width_px,
           b.height_px AS blob_height_px,
           b.has_alpha AS blob_has_alpha,
           b.bytes AS blob_bytes
    FROM design_layers l
    LEFT JOIN pixel_blobs b ON b.blob_hash = l.blob_hash
    WHERE l.id = ?
  `).get(Number(id));
  return hydrateLayerRow(row);
}

export function listDesignLayers(db, docKey) {
  ensureDesignDocSchema(db);
  const rows = db.prepare(`
    SELECT l.*,
           b.rel_path AS blob_rel_path,
           b.mime AS blob_mime,
           b.codec AS blob_codec,
           b.lossless AS blob_lossless,
           b.width_px AS blob_width_px,
           b.height_px AS blob_height_px,
           b.has_alpha AS blob_has_alpha,
           b.bytes AS blob_bytes
    FROM design_layers l
    LEFT JOIN pixel_blobs b ON b.blob_hash = l.blob_hash
    WHERE l.doc_key = ?
    ORDER BY l.z_index ASC, l.id ASC
  `).all(docKey);
  return rows.map(hydrateLayerRow);
}

export function listDesignLayerCountsByDoc(db) {
  ensureDesignDocSchema(db);
  const rows = db.prepare(
    'SELECT doc_key, COUNT(*) AS cnt FROM design_layers WHERE visible = 1 GROUP BY doc_key'
  ).all();
  const map = new Map();
  for (const r of rows) map.set(r.doc_key, Number(r.cnt || 0));
  return map;
}

export function updateDesignLayer(db, id, patch = {}) {
  ensureDesignDocSchema(db);
  const existing = getDesignLayerById(db, id);
  if (!existing) return null;
  const visible = patch.visible !== undefined ? (patch.visible ? 1 : 0) : (existing.visible ? 1 : 0);
  const label = patch.label !== undefined ? String(patch.label) : existing.label;
  const entityId = patch.entity_id !== undefined ? String(patch.entity_id || '') : (existing.entity_id || '');
  const opacity = patch.opacity !== undefined ? Math.max(0, Math.min(1, Number(patch.opacity))) : existing.opacity;
  const zIndex = patch.z_index !== undefined ? Number(patch.z_index) : existing.z_index;
  const now = new Date().toISOString();
  db.prepare(
    'UPDATE design_layers SET visible = ?, label = ?, entity_id = ?, opacity = ?, z_index = ?, updated_at = ? WHERE id = ?'
  ).run(visible, label, entityId, opacity, zIndex, now, Number(id));
  return getDesignLayerById(db, id);
}

export function deleteDesignLayer(db, id) {
  ensureDesignDocSchema(db);
  const res = db.prepare('DELETE FROM design_layers WHERE id = ?').run(Number(id));
  return Number(res.changes || 0) > 0;
}

/**
 * Build a portable, self-contained HTML+SVG+WebP interactive composite snippet.
 * Usable directly in any web page, Design Forge preview, or DUP packet viewer.
 */
export function buildInteractiveCompositeSvg({ width, height, baseImageUrl, layers = [] }) {
  const w = Math.max(1, Number(width) || 900);
  const h = Math.max(1, Number(height) || 900);
  const esc = (s) =>
    String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  const svgLayers = layers
    .filter((l) => l.visible && l.svg_markup)
    .map(
      (l) =>
        `  <g class="design-layer design-layer-${esc(l.layer_kind)}" data-layer-id="${l.id}" data-label="${esc(l.label)}" data-entity="${esc(l.entity_id || '')}" opacity="${l.opacity}">\n    ${l.svg_markup}\n  </g>`,
    )
    .join('\n');
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" class="webp-design-composite">`,
    baseImageUrl ? `  <image href="${esc(baseImageUrl)}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" />` : '',
    svgLayers,
    '</svg>',
  ]
    .filter(Boolean)
    .join('\n');
}
