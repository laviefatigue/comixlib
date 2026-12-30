#!/usr/bin/env python3
"""
bubble_detector.py — $0 mechanical speech-bubble & Dialogue-Beat detector for ComixLibrary.

Scans ribbon panels in a series/chapter and produces:
  1. panel_role: 'bubble_only' | 'art'
     Identifies floating gutter speech bubbles (short slices dominated by white/pale
     background + speech bubble lettering) so they stay first-class Dialogue Beats
     in ComixLib & Wiki instead of being silently spliced out.
  2. has_speech_bubble: bool + confidence + metrics
     Detects white speech bubbles & narration boxes containing crisp dark lettering
     (high horizontal ink-transition density inside bright interior regions).
     Used as a Zero-Line Bubble Gate: any panel with 0 spoken_lines in SQLite that
     scores has_speech_bubble=True gets flagged 'missing_ocr_bubble' so dropped
     bubbles (like ch115:RIBBON_P0070) can never slip past QA.

Usage:
  python tools/stage0-anvil/lib/bubble_detector.py --series-dir <dir> [--chapters ch115,ch116] [--write-cache]
"""

import argparse
import json
import sys
from pathlib import Path

import numpy as np
from PIL import Image


def analyze_panel_image(img_path: Path):
    with Image.open(img_path) as im:
        rgb = im.convert('RGB')
        orig_w, orig_h = rgb.size
        # Downscale width to <= 450px for blazing fast ~5ms/panel analysis while keeping comic lettering crisp
        scale = min(1.0, 450.0 / max(1, orig_w))
        if scale < 1.0:
            new_w = max(1, int(round(orig_w * scale)))
            new_h = max(1, int(round(orig_h * scale)))
            arr = np.asarray(rgb.resize((new_w, new_h), Image.Resampling.BILINEAR), dtype=np.uint8)
        else:
            arr = np.asarray(rgb, dtype=np.uint8)

    h, w, _ = arr.shape
    r = arr[:, :, 0].astype(np.int32)
    g = arr[:, :, 1].astype(np.int32)
    b = arr[:, :, 2].astype(np.int32)

    maxc = np.maximum(np.maximum(r, g), b)
    minc = np.minimum(np.minimum(r, g), b)
    sat = maxc - minc
    gray = (r * 77 + g * 150 + b * 29) >> 8

    # Bright neutral (white speech bubble or white gutter)
    is_white = (minc >= 225) & (sat <= 22)
    # Pale / washed-out mist background (like fade-in gutter transitions)
    is_pale = (minc >= 200) & (sat <= 42)
    # Crisp dark lettering ink (low brightness, low saturation)
    is_dark_ink = (gray <= 115) & (sat <= 45)

    # Find white-surrounded dark lettering pixels:
    # A lettering pixel sits inside a bright white bubble/box, so its local neighborhood (radius ~6px)
    # is overwhelmingly bright white (>= 45% white pixels in an 11x11 window) and NOT solid black art.
    # Compute fast box sum via 2D integral image!
    def box_mean(mask_bool: np.ndarray, rad: int) -> np.ndarray:
        m = mask_bool.astype(np.int32)
        pad = np.pad(m, ((rad + 1, rad), (rad + 1, rad)), mode='constant', constant_values=0)
        ii = pad.cumsum(axis=0).cumsum(axis=1)
        win = (2 * rad + 1)
        s = (
            ii[win:, win:]
            - ii[:-win, win:]
            - ii[win:, :-win]
            + ii[:-win, :-win]
        )
        return s / float(win * win)

    white_local = box_mean(is_white, 6)
    ink_local = box_mean(is_dark_ink, 6)

    # Lettering pixels: dark ink sitting inside a mostly white interior (white >= 0.35, ink between 0.03 and 0.55)
    # Also exclude the bottom 12% right/left watermark band if very tiny? No — keep full scan, watermarks are flagged separately.
    text_ink = is_dark_ink & (white_local >= 0.35) & (ink_local >= 0.03) & (ink_local <= 0.52)

    # Count horizontal ink transitions (letter strokes create dense 0->1 transitions along text rows!)
    trans_x = (text_ink[:, 1:] & (~text_ink[:, :-1])).sum(axis=1)
    # A comic text line row typically has >= 4 distinct letter stroke starts
    text_rows = trans_x >= 4
    text_row_count = int(text_rows.sum())
    total_trans = int(trans_x[text_rows].sum()) if text_row_count > 0 else 0
    total_text_ink = int(text_ink.sum())

    # Group contiguous text rows (allowing up to 14px line-spacing gap between lines in same bubble)
    bubble_clusters = []
    if text_row_count > 0:
        ys = np.where(text_rows)[0]
        c_start = int(ys[0])
        c_prev = int(ys[0])
        c_rows = 1
        c_trans = int(trans_x[ys[0]])
        for y in ys[1:]:
            yi = int(y)
            if yi - c_prev <= 14:
                c_prev = yi
                c_rows += 1
                c_trans += int(trans_x[yi])
            else:
                if c_rows >= 4 and c_trans >= 24:
                    bubble_clusters.append((c_start, c_prev, c_rows, c_trans))
                c_start = yi
                c_prev = yi
                c_rows = 1
                c_trans = int(trans_x[yi])
        if c_rows >= 4 and c_trans >= 24:
            bubble_clusters.append((c_start, c_prev, c_rows, c_trans))

    # Validate each cluster has a clean white bubble/box surround (at least 45% white in its horizontal band bbox)
    valid_clusters = []
    for y0, y1, crows, ctrans in bubble_clusters:
        band = text_ink[y0:y1 + 1, :]
        xs = np.where(band.any(axis=0))[0]
        if xs.size == 0:
            continue
        x0, x1 = int(xs[0]), int(xs[-1])
        bw = x1 - x0 + 1
        bh = y1 - y0 + 1
        if bw < 22 or bh < 6:
            continue
        pad_x0, pad_x1 = max(0, x0 - 8), min(w, x1 + 9)
        pad_y0, pad_y1 = max(0, y0 - 8), min(h, y1 + 9)
        white_ratio_in_box = float(is_white[pad_y0:pad_y1, pad_x0:pad_x1].mean())
        ink_ratio_in_box = float(is_dark_ink[y0:y1 + 1, x0:x1 + 1].mean())
        if white_ratio_in_box >= 0.42 and 0.04 <= ink_ratio_in_box <= 0.45:
            valid_clusters.append({
                'y0_pct': round(y0 / max(1, h), 3),
                'y1_pct': round(y1 / max(1, h), 3),
                'rows': crows,
                'transitions': ctrans,
                'white_ratio': round(white_ratio_in_box, 3),
            })

    # Also check dark/black inverted speech bubbles (white text inside black box, e.g., dramatic whispers/narration)
    is_black = (maxc <= 42) & (sat <= 25)
    is_bright_text = (minc >= 210) & (sat <= 35)
    black_local = box_mean(is_black, 6)
    bright_local = box_mean(is_bright_text, 6)
    inv_ink = is_bright_text & (black_local >= 0.42) & (bright_local >= 0.03) & (bright_local <= 0.45)
    inv_trans = (inv_ink[:, 1:] & (~inv_ink[:, :-1])).sum(axis=1)
    inv_rows = inv_trans >= 5
    inv_row_count = int(inv_rows.sum())
    inv_total_trans = int(inv_trans[inv_rows].sum()) if inv_row_count > 0 else 0
    has_inverted_bubble = inv_row_count >= 8 and inv_total_trans >= 55

    # Overall panel background statistics for panel_role classification
    white_frac = float(is_white.mean())
    pale_frac = float(is_pale.mean())
    colorful_frac = float((sat >= 45).mean())
    dark_art_frac = float(((gray < 140) & (~text_ink)).mean())
    aspect = orig_h / max(1.0, float(orig_w))

    has_speech_bubble = len(valid_clusters) > 0 or has_inverted_bubble

    # Classify panel_role:
    # A slice is 'bubble_only' (Dialogue Beat) when it is short/squat (aspect <= 0.62, orig_h <= 560),
    # has detected speech bubble text, and is dominated by white/pale gutter space (very little actual artwork).
    is_bubble_only = (
        orig_h <= 560
        and aspect <= 0.62
        and (
            (white_frac >= 0.58 and dark_art_frac <= 0.16 and colorful_frac <= 0.12)
            or (pale_frac >= 0.68 and dark_art_frac <= 0.14 and colorful_frac <= 0.15)
        )
        and (has_speech_bubble or text_row_count >= 3)
    )

    return {
        'panel_role': 'bubble_only' if is_bubble_only else 'art',
        'has_speech_bubble': bool(has_speech_bubble),
        'bubble_clusters': len(valid_clusters),
        'has_inverted_bubble': bool(has_inverted_bubble),
        'text_rows': text_row_count,
        'transitions': total_trans,
        'white_frac': round(white_frac, 3),
        'pale_frac': round(pale_frac, 3),
        'colorful_frac': round(colorful_frac, 3),
        'dark_art_frac': round(dark_art_frac, 3),
        'dims': f'{orig_w}x{orig_h}',
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--series-dir', required=True)
    ap.add_argument('--chapters', default='')
    ap.add_argument('--write-cache', action='store_true')
    args = ap.parse_args()

    series_dir = Path(args.series_dir).resolve()
    if args.chapters.strip():
        ch_names = [c.strip() for c in args.chapters.split(',') if c.strip()]
    else:
        ch_names = sorted(
            [p.name for p in series_dir.iterdir() if p.is_dir() and (p / '01_ribbon_panels' / 'ribbon_manifest.json').exists()]
        )

    out = {'series_dir': str(series_dir), 'chapters': {}}
    for ch in ch_names:
        rib_dir = series_dir / ch / '01_ribbon_panels'
        man_path = rib_dir / 'ribbon_manifest.json'
        if not man_path.exists():
            continue
        manifest = json.loads(man_path.read_text(encoding='utf-8'))
        panels_res = {}
        for p in manifest.get('panels', []):
            pid = p.get('event_id') or p.get('id') or p.get('panel_id')
            fname = p.get('file_name') or p.get('file') or p.get('filename') or f'{pid}.png'
            img_path = rib_dir / fname
            if not img_path.exists() and p.get('image_rel'):
                img_path = series_dir / p['image_rel']
            if not img_path.exists():
                continue
            panels_res[pid] = analyze_panel_image(img_path)

        ch_summary = {
            'total': len(panels_res),
            'bubble_only': sum(1 for v in panels_res.values() if v['panel_role'] == 'bubble_only'),
            'has_speech_bubble': sum(1 for v in panels_res.values() if v['has_speech_bubble']),
        }
        out['chapters'][ch] = {'summary': ch_summary, 'panels': panels_res}
        if args.write_cache:
            cache_path = rib_dir / 'ribbon_bubbles.json'
            cache_path.write_text(json.dumps({
                'schema': 'comix-ribbon-bubbles/1.0',
                'chapter': ch,
                'summary': ch_summary,
                'panels': panels_res,
            }, indent=2), encoding='utf-8')

    if args.write_cache:
        print(json.dumps({
            'ok': True,
            'series_dir': str(series_dir),
            'summaries': {ch: v['summary'] for ch, v in out['chapters'].items()},
        }, indent=2))
    else:
        print(json.dumps(out))


if __name__ == '__main__':
    main()
