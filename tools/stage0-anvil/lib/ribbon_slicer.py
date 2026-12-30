#!/usr/bin/env python3
"""
ribbon_slicer.py — Seamless full-chapter virtual vertical ribbon panel slicer.

Replaces artificial CDN page boundaries and 12-page block chunking with a single
continuous vertical coordinate space across all story pages in 00_source_as_is/.

Guarantees:
  * 00_source_as_is/ and 01_derived_hards/ are STRICTLY READ-ONLY.
  * Head/tail width-outlier scanlation banners (e.g. 1532x1024 promo on 900px comic)
    are quarantined cleanly instead of upscaling pages 2-12.
  * Memory-safe two-pass streaming: computes 1D row features across the entire
    200,000px+ chapter without allocating a giant full-chapter RGB image.
  * Cuts strictly on real panel gutters, bridges .webp page seams seamlessly,
    eliminates accidental slivers, and emits concrete anomaly callouts for
    agent/human spot checks (sideways spreads, soft internal seams, banners).
"""

import argparse
import collections
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

import numpy as np
from PIL import Image

IMAGE_EXTS = {'.webp', '.png', '.jpg', '.jpeg'}


def natural_key(name: str):
    return [int(tok) if tok.isdigit() else tok.lower() for tok in re.split(r'(\d+)', name)]


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(65536), b''):
            h.update(chunk)
    return h.hexdigest()


def discover_source_images(src_dir: Path):
    if not src_dir.is_dir():
        return []
    files = [
        p for p in src_dir.iterdir()
        if p.is_file() and p.suffix.lower() in IMAGE_EXTS
    ]
    files.sort(key=lambda p: natural_key(p.name))
    return files


def audit_and_classify_pages(files):
    """
    Inspect all source pages, determine modal story width, and quarantine
    head/tail width-outlier promo/credit banners (e.g. 1532x1024 on a 900px comic).
    """
    raw_meta = []
    width_counts = collections.Counter()
    for idx, p in enumerate(files):
        with Image.open(p) as im:
            w, h = im.size
            fmt = im.format or p.suffix.lstrip('.').upper()
        width_counts[w] += 1
        raw_meta.append({
            'page_index': idx + 1,
            'file_name': p.name,
            'abs_path': str(p),
            'width': int(w),
            'height': int(h),
            'format': fmt,
        })

    if not raw_meta:
        return 0, [], [], []

    modal_width = width_counts.most_common(1)[0][0]
    story_pages = []
    quarantined_pages = []
    callouts = []

    n = len(raw_meta)
    for idx, pm in enumerate(raw_meta):
        width_ratio = abs(pm['width'] - modal_width) / max(1, modal_width)
        is_edge = idx < 2 or idx >= n - 2
        # Quarantine clear width-outlier banners at head/tail (e.g. >20% wider/narrower than story width)
        if is_edge and width_ratio > 0.20 and width_counts[modal_width] >= 3:
            pm['quarantine_reason'] = f'edge_width_outlier ({pm["width"]}px vs modal {modal_width}px)'
            quarantined_pages.append(pm)
            callouts.append({
                'callout_type': 'QUARANTINED_OUTLIER_BANNER',
                'severity': 'info',
                'panel_id': None,
                'source_file': pm['file_name'],
                'y_local': None,
                'message': (
                    f'Quarantined edge page {pm["file_name"]} ({pm["width"]}x{pm["height"]}) '
                    f'because width differs by {width_ratio*100:.0f}% from modal story width {modal_width}px.'
                ),
                'suggested_action': 'Verify banner is scanlation promo; keep excluded from story ribbon.',
                'metrics': {'width': pm['width'], 'height': pm['height'], 'modal_width': modal_width},
            })
        else:
            if pm['width'] != modal_width:
                scaled_h = max(1, int(round(pm['height'] * (modal_width / pm['width']))))
                pm['normalized_width'] = modal_width
                pm['normalized_height'] = scaled_h
                pm['was_width_normalized'] = True
                callouts.append({
                    'callout_type': 'WIDTH_NORMALIZED_PAGE',
                    'severity': 'info',
                    'panel_id': None,
                    'source_file': pm['file_name'],
                    'y_local': None,
                    'message': f'Story page {pm["file_name"]} rescaled width {pm["width"]}px -> {modal_width}px.',
                    'suggested_action': 'Spot-check alignment across adjacent seam.',
                    'metrics': {'orig_width': pm['width'], 'modal_width': modal_width},
                })
            else:
                pm['normalized_width'] = pm['width']
                pm['normalized_height'] = pm['height']
                pm['was_width_normalized'] = False
            story_pages.append(pm)

    return modal_width, story_pages, quarantined_pages, callouts


def compute_virtual_ribbon_profile(story_pages, modal_width: int):
    """
    Stream through all story pages sequentially to compute continuous 1D row features
    over the full virtual chapter ribbon y in [0, total_height).
    """
    row_stds = []
    row_grads = []
    row_means = []
    page_spans = []

    prev_last_row = None
    y_cursor = 0
    seam_art_count = 0
    seam_gutter_count = 0

    for pm in story_pages:
        with Image.open(pm['abs_path']) as im:
            rgb = im.convert('RGB')
            if rgb.size[0] != modal_width:
                rgb = rgb.resize((modal_width, pm['normalized_height']), Image.Resampling.LANCZOS)
            arr = np.asarray(rgb, dtype=np.float32)

        h, w, _ = arr.shape
        r_std = arr.std(axis=(1, 2))
        r_mean = arr.mean(axis=(1, 2))
        r_grad = np.zeros(h, dtype=np.float32)
        if h > 1:
            r_grad[1:] = np.abs(arr[1:] - arr[:-1]).mean(axis=(1, 2))
        if prev_last_row is not None:
            seam_diff = float(np.abs(arr[0] - prev_last_row).mean())
            r_grad[0] = seam_diff
            if float(r_std[0]) > 10.0:
                seam_art_count += 1
            else:
                seam_gutter_count += 1

        prev_last_row = arr[-1].copy()
        row_stds.append(r_std)
        row_grads.append(r_grad)
        row_means.append(r_mean)

        page_spans.append({
            'page_index': pm['page_index'],
            'file_name': pm['file_name'],
            'abs_path': pm['abs_path'],
            'y_start': y_cursor,
            'y_end': y_cursor + h,
            'height': h,
            'width': w,
            'was_width_normalized': pm['was_width_normalized'],
        })
        y_cursor += h

    if not row_stds:
        return (
            np.array([], dtype=np.float32),
            np.array([], dtype=np.float32),
            np.array([], dtype=np.float32),
            [],
            {'total_height': 0, 'seam_art_count': 0, 'seam_gutter_count': 0},
        )

    return (
        np.concatenate(row_stds),
        np.concatenate(row_grads),
        np.concatenate(row_means),
        page_spans,
        {
            'total_height': y_cursor,
            'seam_art_count': seam_art_count,
            'seam_gutter_count': seam_gutter_count,
        },
    )


def find_runs(mask: np.ndarray):
    if mask.size == 0:
        return []
    padded = np.concatenate(([False], mask, [False]))
    starts = np.where(padded[1:] & ~padded[:-1])[0]
    ends = np.where(~padded[1:] & padded[:-1])[0]
    return list(zip(starts.tolist(), ends.tolist()))


def detect_soft_seams(row_std, row_grad, y0: int, y1: int, min_sub_panel: int = 380):
    """
    Inside a tall panel [y0, y1), detect candidate softer horizontal dividers
    (thin 4..17px uniform bands or sharp full-width frame borders) so an agent
    or human in Story Lineup gets exact local Y coordinates to inspect/split.
    """
    sub_std = row_std[y0:y1]
    sub_grad = row_grad[y0:y1]
    length = y1 - y0
    if length < min_sub_panel * 2:
        return []

    soft_mask = (sub_std <= 9.5) & (sub_grad <= 8.0)
    candidates = []
    for rs, re_ in find_runs(soft_mask):
        run_len = re_ - rs
        mid = (rs + re_) // 2
        if run_len >= 4 and mid >= min_sub_panel and (length - mid) >= min_sub_panel:
            candidates.append({
                'y_local': int(mid),
                'y_global': int(y0 + mid),
                'band_px': int(run_len),
                'mean_std': round(float(sub_std[rs:re_].mean()), 2),
                'kind': 'thin_uniform_band',
            })

    # Also check crisp full-width hard border jumps if no thin band found nearby
    if len(candidates) < 4:
        # Sharp row transition where adjacent rows are much smoother
        sharp = np.where(sub_grad >= 55.0)[0]
        for idx in sharp.tolist():
            if idx < min_sub_panel or (length - idx) < min_sub_panel:
                continue
            if any(abs(c['y_local'] - idx) < 250 for c in candidates):
                continue
            # Require at least one side of the jump to be very uniform (frame edge)
            before_std = float(sub_std[max(0, idx - 3):idx].mean()) if idx >= 3 else 99.0
            after_std = float(sub_std[idx:min(length, idx + 3)].mean()) if idx + 3 <= length else 99.0
            if min(before_std, after_std) <= 10.0:
                candidates.append({
                    'y_local': int(idx),
                    'y_global': int(y0 + idx),
                    'band_px': 1,
                    'mean_std': round(min(before_std, after_std), 2),
                    'kind': 'hard_frame_edge',
                })

    candidates.sort(key=lambda c: (-c['band_px'], c['mean_std']))
    return candidates[:5]


def segment_ribbon(
    row_std: np.ndarray,
    row_grad: np.ndarray,
    row_mean: np.ndarray,
    gutter_std: float = 6.0,
    gutter_grad: float = 6.0,
    min_gutter_px: int = 18,
    min_panel_px: int = 180,
    pad_px: int = 4,
):
    """
    Segment the continuous ribbon into clean comic panels with zero accidental slivers.
    Returns (segments, gutter_runs, stats).
    Each segment is dict: { y_start, y_end, trimmed_y_start, trimmed_y_end, gutter_before_px, gutter_after_px, merged_micro_count }.
    """
    total_h = int(row_std.size)
    if total_h == 0:
        return [], [], {'gutter_count': 0, 'gutter_total_px': 0, 'merged_slivers': 0, 'dropped_blank_micro': 0}

    is_gutter = (row_std <= gutter_std) & (row_grad <= gutter_grad)
    raw_gutters = [(s, e) for (s, e) in find_runs(is_gutter) if (e - s) >= min_gutter_px]

    # Build initial non-gutter content spans between hard gutters
    spans = []
    cursor = 0
    for gs, ge in raw_gutters:
        if gs > cursor:
            spans.append({'y0': cursor, 'y1': gs, 'g_before': 0, 'g_after': ge - gs})
        cursor = ge
    if cursor < total_h:
        spans.append({'y0': cursor, 'y1': total_h, 'g_before': 0, 'g_after': 0})

    # Populate exact gutter distances on both sides
    for i, sp in enumerate(spans):
        if i == 0:
            sp['g_before'] = sp['y0']
        else:
            sp['g_before'] = sp['y0'] - spans[i - 1]['y1']
        if i == len(spans) - 1:
            sp['g_after'] = total_h - sp['y1']
        else:
            sp['g_after'] = spans[i + 1]['y0'] - sp['y1']
        sp['merged_micro_count'] = 0

    # Pass 1: Drop near-blank micro noise (< min_panel_px AND very low pixel variance)
    filtered = []
    dropped_blank = 0
    for sp in spans:
        h = sp['y1'] - sp['y0']
        mean_std = float(row_std[sp['y0']:sp['y1']].mean()) if h > 0 else 0.0
        if h < min_panel_px and mean_std < 7.0:
            dropped_blank += 1
            continue
        filtered.append(sp)

    # Recompute gutter gaps after dropping blank micro strips
    def recompute_gaps(arr):
        for i, sp in enumerate(arr):
            sp['g_before'] = sp['y0'] if i == 0 else sp['y0'] - arr[i - 1]['y1']
            sp['g_after'] = (total_h - sp['y1']) if i == len(arr) - 1 else arr[i + 1]['y0'] - sp['y1']

    recompute_gaps(filtered)

    # Pass 2: Zero-sliver auto-merge — attach tiny content slivers (< min_panel_px)
    # across the closer gutter if that gutter is reasonable (<= 140px).
    merged_slivers = 0
    changed = True
    while changed and len(filtered) > 1:
        changed = False
        for i in range(len(filtered)):
            sp = filtered[i]
            h = sp['y1'] - sp['y0']
            if h >= min_panel_px:
                continue
            gb = sp['g_before'] if i > 0 else 10**9
            ga = sp['g_after'] if i < len(filtered) - 1 else 10**9
            if min(gb, ga) <= 140:
                if gb <= ga and i > 0:
                    filtered[i - 1]['y1'] = sp['y1']
                    filtered[i - 1]['merged_micro_count'] += 1 + sp['merged_micro_count']
                    filtered.pop(i)
                else:
                    filtered[i + 1]['y0'] = sp['y0']
                    filtered[i + 1]['merged_micro_count'] += 1 + sp['merged_micro_count']
                    filtered.pop(i)
                merged_slivers += 1
                recompute_gaps(filtered)
                changed = True
                break

    # Finalize bounds with slight safe breathing pad (never overlapping adjacent panel)
    segments = []
    for i, sp in enumerate(filtered):
        min_y = 0 if i == 0 else (filtered[i - 1]['y1'] + sp['y0']) // 2
        max_y = total_h if i == len(filtered) - 1 else (sp['y1'] + filtered[i + 1]['y0']) // 2
        y_start = max(min_y, sp['y0'] - pad_px)
        y_end = min(max_y, sp['y1'] + pad_px)
        # Ensure non-empty
        if y_end <= y_start:
            continue
        segments.append({
            'y_start': int(y_start),
            'y_end': int(y_end),
            'content_y0': int(sp['y0']),
            'content_y1': int(sp['y1']),
            'gutter_before_px': int(sp['g_before']),
            'gutter_after_px': int(sp['g_after']),
            'merged_micro_count': int(sp['merged_micro_count']),
            'mean_brightness': round(float(row_mean[y_start:y_end].mean()), 1),
            'mean_row_std': round(float(row_std[y_start:y_end].mean()), 2),
        })

    gutter_total_px = sum(e - s for s, e in raw_gutters)
    return segments, raw_gutters, {
        'gutter_count': len(raw_gutters),
        'gutter_total_px': int(gutter_total_px),
        'merged_slivers': merged_slivers,
        'dropped_blank_micro': dropped_blank,
    }


def extract_ribbon_crop(page_spans, modal_width: int, y_start: int, y_end: int, page_cache: dict):
    """
    Seamlessly crop [y_start, y_end) across one or more source pages without
    ever allocating the whole chapter in RAM. Keeps a tiny LRU cache of open RGB pages.
    """
    out_h = y_end - y_start
    canvas = Image.new('RGB', (modal_width, out_h))
    overlapping = []
    paste_y = 0

    for ps in page_spans:
        if ps['y_end'] <= y_start:
            continue
        if ps['y_start'] >= y_end:
            break

        local_y0 = max(0, y_start - ps['y_start'])
        local_y1 = min(ps['height'], y_end - ps['y_start'])
        slice_h = local_y1 - local_y0
        if slice_h <= 0:
            continue

        key = ps['abs_path']
        im = page_cache.get(key)
        if im is None:
            # Keep cache tiny (max 4 decoded pages)
            if len(page_cache) >= 4:
                oldest = next(iter(page_cache))
                page_cache.pop(oldest).close()
            raw = Image.open(key).convert('RGB')
            if raw.size[0] != modal_width:
                raw = raw.resize((modal_width, ps['height']), Image.Resampling.LANCZOS)
            page_cache[key] = raw
            im = raw

        crop = im.crop((0, local_y0, modal_width, local_y1))
        canvas.paste(crop, (0, paste_y))
        paste_y += slice_h
        overlapping.append({
            'file_name': ps['file_name'],
            'page_index': ps['page_index'],
            'local_y0': int(local_y0),
            'local_y1': int(local_y1),
        })

    return canvas, overlapping


def run_ribbon_slice(
    chapter_dir: Path,
    gutter_std: float = 6.0,
    gutter_grad: float = 6.0,
    min_gutter_px: int = 18,
    min_panel_px: int = 180,
    tall_callout_px: int = 3600,
    soft_seam_callout_px: int = 2200,
):
    chapter_dir = chapter_dir.resolve()
    chapter = chapter_dir.name
    src_dir = chapter_dir / '00_source_as_is'
    out_dir = chapter_dir / '01_ribbon_panels'
    out_dir.mkdir(parents=True, exist_ok=True)

    files = discover_source_images(src_dir)
    if not files:
        raise RuntimeError(f'No source images found in {src_dir}')

    modal_width, story_pages, quarantined_pages, callouts = audit_and_classify_pages(files)
    row_std, row_grad, row_mean, page_spans, profile_stats = compute_virtual_ribbon_profile(story_pages, modal_width)
    segments, raw_gutters, seg_stats = segment_ribbon(
        row_std,
        row_grad,
        row_mean,
        gutter_std=gutter_std,
        gutter_grad=gutter_grad,
        min_gutter_px=min_gutter_px,
        min_panel_px=min_panel_px,
    )

    # Clean stale RIBBON_P*.png / .webp from prior runs in 01_ribbon_panels/ ONLY (never touch source or hards)
    for pat in ('RIBBON_P*.png', 'RIBBON_P*.webp'):
        for old in out_dir.glob(pat):
            try:
                old.unlink()
            except OSError:
                pass

    panels = []
    page_cache = {}
    seam_crossing_count = 0
    sliver_count = 0
    tall_count = 0
    total_panel_height = 0

    try:
        for idx, seg in enumerate(segments, start=1):
            panel_id = f'RIBBON_P{idx:04d}'
            file_name = f'{panel_id}_{chapter}.webp'
            out_path = out_dir / file_name

            img, overlapping = extract_ribbon_crop(
                page_spans, modal_width, seg['y_start'], seg['y_end'], page_cache
            )
            tmp_path = out_dir / f'.{file_name}.tmp.webp'
            img.save(tmp_path, format='WEBP', lossless=True, quality=75, method=4)
            os.replace(tmp_path, out_path)
            w, h = img.size
            img.close()
            sha = sha256_file(out_path)

            crossed_seam = len(overlapping) > 1
            if crossed_seam:
                seam_crossing_count += 1
            is_sliver = h < min_panel_px or w < 300
            if is_sliver:
                sliver_count += 1
            is_tall = h >= tall_callout_px
            if is_tall:
                tall_count += 1
            total_panel_height += h

            src_files = [o['file_name'] for o in overlapping]
            first_p = overlapping[0]['page_index'] if overlapping else 0
            last_p = overlapping[-1]['page_index'] if overlapping else 0
            source_strip_ref = (
                f'{chapter}:p{first_p:03d}'
                if first_p == last_p
                else f'{chapter}:p{first_p:03d}..p{last_p:03d}'
            )

            soft_seams = []
            if h >= soft_seam_callout_px:
                soft_seams = detect_soft_seams(row_std, row_grad, seg['y_start'], seg['y_end'])

            panel_flags = []
            if crossed_seam:
                panel_flags.append('SEAM_BRIDGED')
            if is_sliver:
                panel_flags.append('FLOATING_MICRO_PANEL')
                callouts.append({
                    'callout_type': 'FLOATING_MICRO_PANEL',
                    'severity': 'warn',
                    'panel_id': panel_id,
                    'source_file': src_files[0] if src_files else None,
                    'y_local': None,
                    'message': f'{panel_id} is {w}x{h}px isolated between wide gutters ({seg["gutter_before_px"]}px / {seg["gutter_after_px"]}px).',
                    'suggested_action': 'Inspect in Story Lineup: keep as floating beat/SFX or merge into neighbor.',
                    'metrics': {'width': w, 'height': h, 'gutter_before': seg['gutter_before_px'], 'gutter_after': seg['gutter_after_px']},
                })
            if is_tall:
                panel_flags.append('TALL_OR_SIDEWAYS_SPREAD')
                callouts.append({
                    'callout_type': 'TALL_OR_SIDEWAYS_SPREAD',
                    'severity': 'warn',
                    'panel_id': panel_id,
                    'source_file': src_files[0] if src_files else None,
                    'y_local': soft_seams[0]['y_local'] if soft_seams else None,
                    'message': (
                        f'{panel_id} is {w}x{h}px (aspect {h/max(1,w):.2f}x) — check if rotated sideways spread '
                        f'(rotate 90deg) or multi-panel flush sequence ({len(soft_seams)} soft seam candidate(s)).'
                    ),
                    'suggested_action': 'Spot-check orientation (R to rotate) or split at suggested soft seam.',
                    'metrics': {'width': w, 'height': h, 'aspect': round(h / max(1, w), 3), 'soft_seams': soft_seams},
                })
            elif soft_seams:
                panel_flags.append('SOFT_SEAM_CANDIDATE')
                callouts.append({
                    'callout_type': 'SOFT_SEAM_CANDIDATE',
                    'severity': 'info',
                    'panel_id': panel_id,
                    'source_file': src_files[0] if src_files else None,
                    'y_local': soft_seams[0]['y_local'],
                    'message': f'{panel_id} ({w}x{h}px) has {len(soft_seams)} thin internal divider candidate(s) (top: y={soft_seams[0]["y_local"]}px).',
                    'suggested_action': 'Inspect in Story Lineup; split on line if two panels are touching flush.',
                    'metrics': {'width': w, 'height': h, 'soft_seams': soft_seams},
                })

            panels.append({
                'event_seq': idx,
                'event_id': panel_id,
                'image_file': f'01_ribbon_panels/{file_name}',
                'file_name': file_name,
                'width_px': w,
                'height_px': h,
                'aspect_ratio': round(h / max(1, w), 3),
                'sha256': sha,
                'ribbon_y_start': seg['y_start'],
                'ribbon_y_end': seg['y_end'],
                'gutter_before_px': seg['gutter_before_px'],
                'gutter_after_px': seg['gutter_after_px'],
                'merged_micro_count': seg['merged_micro_count'],
                'crossed_page_seam': crossed_seam,
                'source_strip_ref': source_strip_ref,
                'source_pages': overlapping,
                'soft_seams': soft_seams,
                'flags': panel_flags,
            })
    finally:
        for im in page_cache.values():
            try:
                im.close()
            except Exception:
                pass

    total_story_h = profile_stats['total_height']
    # Measure exact accounted coverage: panels + trimmed empty gutters between panels = 100% of ribbon
    panel_plus_gutter_px = total_panel_height + sum(
        max(0, panels[i]['ribbon_y_start'] - panels[i - 1]['ribbon_y_end'])
        for i in range(1, len(panels))
    )
    if panels:
        panel_plus_gutter_px += panels[0]['ribbon_y_start'] + max(0, total_story_h - panels[-1]['ribbon_y_end'])
    unaccounted_px = max(0, total_story_h - panel_plus_gutter_px)

    # Compare against legacy 01_derived_hards if present (measured, never fabricated)
    legacy_comparison = None
    legacy_manifest_path = chapter_dir / '02_canon_wiki_index' / 'panel_sliced_manifest.json'
    if legacy_manifest_path.is_file():
        try:
            leg = json.loads(legacy_manifest_path.read_text(encoding='utf-8'))
            leg_panels = leg.get('panels', [])
            leg_slivers = sum(1 for p in leg_panels if int(p.get('height_px', 0)) < 300 or int(p.get('width_px', 0)) < 300)
            leg_widths = sorted({int(p.get('width_px', 0)) for p in leg_panels if p.get('width_px')})
            leg_tall = sum(1 for p in leg_panels if int(p.get('height_px', 0)) >= tall_callout_px)
            legacy_comparison = {
                'legacy_panel_count': len(leg_panels),
                'legacy_sliver_count': leg_slivers,
                'legacy_distinct_widths': leg_widths,
                'legacy_tall_count': leg_tall,
                'ribbon_panel_count': len(panels),
                'ribbon_sliver_count': sliver_count,
                'ribbon_distinct_widths': [modal_width],
                'ribbon_tall_count': tall_count,
                'sliver_delta': sliver_count - leg_slivers,
            }
        except Exception:
            legacy_comparison = None

    manifest = {
        'schema': 'comix-ribbon-manifest/1.0',
        'chapter': chapter,
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'params': {
            'gutter_std': gutter_std,
            'gutter_grad': gutter_grad,
            'min_gutter_px': min_gutter_px,
            'min_panel_px': min_panel_px,
            'tall_callout_px': tall_callout_px,
            'soft_seam_callout_px': soft_seam_callout_px,
        },
        'summary': {
            'total_source_files': len(files),
            'story_page_count': len(story_pages),
            'quarantined_page_count': len(quarantined_pages),
            'modal_width_px': modal_width,
            'total_story_height_px': total_story_h,
            'panel_count': len(panels),
            'panel_total_height_px': total_panel_height,
            'art_height_ratio': round(total_panel_height / max(1, total_story_h), 4),
            'ribbon_accounted_ratio': round(panel_plus_gutter_px / max(1, total_story_h), 4),
            'unaccounted_height_px': unaccounted_px,
            'seam_art_crossings_detected': profile_stats['seam_art_count'],
            'seam_gutter_crossings_detected': profile_stats['seam_gutter_count'],
            'seam_bridged_panel_count': seam_crossing_count,
            'sliver_count': sliver_count,
            'tall_panel_count': tall_count,
            'merged_sliver_fragments': seg_stats['merged_slivers'],
            'dropped_blank_micro': seg_stats['dropped_blank_micro'],
            'callout_count': len(callouts),
        },
        'quarantined_pages': quarantined_pages,
        'legacy_comparison': legacy_comparison,
        'callouts': callouts,
        'panels': panels,
    }

    manifest_path = out_dir / 'ribbon_manifest.json'
    tmp_m = out_dir / '.ribbon_manifest.json.tmp'
    tmp_m.write_text(json.dumps(manifest, indent=2), encoding='utf-8')
    os.replace(tmp_m, manifest_path)

    return {
        'ok': True,
        'chapter': chapter,
        'manifest_path': str(manifest_path),
        'summary': manifest['summary'],
        'legacy_comparison': legacy_comparison,
        'callouts': callouts,
        'panel_count': len(panels),
    }


def main():
    ap = argparse.ArgumentParser(description='Seamless full-chapter vertical ribbon panel slicer')
    sub = ap.add_subparsers(dest='cmd', required=True)

    p_slice = sub.add_parser('slice', help='Slice a chapter via continuous virtual ribbon')
    p_slice.add_argument('--chapter-dir', required=True)
    p_slice.add_argument('--gutter-std', type=float, default=6.0)
    p_slice.add_argument('--gutter-grad', type=float, default=6.0)
    p_slice.add_argument('--min-gutter', type=int, default=18)
    p_slice.add_argument('--min-panel', type=int, default=180)
    p_slice.add_argument('--tall-callout', type=int, default=3600)
    p_slice.add_argument('--soft-seam-callout', type=int, default=2200)

    args = ap.parse_args()
    try:
        if args.cmd == 'slice':
            res = run_ribbon_slice(
                Path(args.chapter_dir),
                gutter_std=args.gutter_std,
                gutter_grad=args.gutter_grad,
                min_gutter_px=args.min_gutter,
                min_panel_px=args.min_panel,
                tall_callout_px=args.tall_callout,
                soft_seam_callout_px=args.soft_seam_callout,
            )
            print(json.dumps(res))
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': str(exc)}), file=sys.stderr)
        sys.exit(1)


if __name__ == '__main__':
    main()
