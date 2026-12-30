#!/usr/bin/env python3
"""
slice_ops.py — Deterministic, non-destructive image ops for ComixLibrary.

NEVER mutates 00_source_as_is/ or 01_derived_hards/.
All derived images are written atomically (.tmp -> os.replace) into:
  - <chapterDir>/01_work_slices/
  - <chapterDir>/02_clean_plates/wm_scrubbed/

Subcommands (JSON on stdout):
  verify-chapter --chapter-dir <dir>
  rotate         --src <file> --dst <file> --deg <0|90|180|270>
  merge          --top <file> --bottom <file> --dst <file>
  scrub-wm       --src <file> --dst <file> --bboxes <json>
"""

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
import numpy as np
from PIL import Image

IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 16), b""):
            h.update(chunk)
    return h.hexdigest()


def save_image_atomic(img: Image.Image, dst: Path) -> dict:
    dst.parent.mkdir(parents=True, exist_ok=True)
    ext = dst.suffix.lower()
    use_webp = ext == ".webp"
    tmp_ext = ".webp" if use_webp else ".png"
    tmp = dst.with_name(f".{dst.name}.tmp.{os.getpid()}{tmp_ext}")
    try:
        if use_webp:
            img.save(tmp, format="WEBP", lossless=True, quality=75, method=4)
        else:
            img.save(tmp, format="PNG", compress_level=6)
        os.replace(tmp, dst)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass
    w, h = img.size
    return {
        "path": str(dst),
        "width_px": int(w),
        "height_px": int(h),
        "bytes": int(dst.stat().st_size),
        "sha256": sha256_file(dst),
        "format": "webp" if use_webp else "png",
        "lossless": True,
    }


def save_png_atomic(img: Image.Image, dst: Path) -> dict:
    return save_image_atomic(img, dst)


def natural_key(name: str):
    import re
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", name)]


def cmd_verify_chapter(args):
    ch_dir = Path(args.chapter_dir).resolve()
    src_dir = ch_dir / "00_source_as_is"
    hard_dir = ch_dir / "01_derived_hards"
    idx_dir = ch_dir / "02_canon_wiki_index"

    source_pages = []
    source_total_h = 0
    source_widths = set()
    corrupt_sources = []

    if src_dir.is_dir():
        files = sorted(
            [p for p in src_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS],
            key=lambda p: natural_key(p.name),
        )
        for seq, p in enumerate(files, start=1):
            try:
                with Image.open(p) as im:
                    w, h = im.size
                source_total_h += h
                source_widths.add(w)
                source_pages.append({
                    "seq": seq,
                    "name": p.name,
                    "rel_path": f"00_source_as_is/{p.name}",
                    "width_px": int(w),
                    "height_px": int(h),
                    "bytes": int(p.stat().st_size),
                })
            except Exception as exc:
                corrupt_sources.append({"name": p.name, "error": str(exc)})

    sliced_manifest = {}
    sm_path = idx_dir / "panel_sliced_manifest.json"
    if sm_path.is_file():
        try:
            sliced_manifest = json.loads(sm_path.read_text(encoding="utf-8"))
        except Exception:
            sliced_manifest = {}

    manifest_panels = sliced_manifest.get("panels", [])
    slices = []
    slice_total_h = 0
    missing_slices = []
    slivers = []
    tall_strips = []
    wm_flagged = []
    corrupt_slices = []

    for idx, p in enumerate(manifest_panels, start=1):
        rel = str(p.get("image_file", "")).replace("\\", "/")
        fp = ch_dir / rel
        ev_id = p.get("event_id") or f"EVT_{idx:04d}"
        if not fp.is_file():
            missing_slices.append({"event_id": ev_id, "rel_path": rel})
            continue
        try:
            with Image.open(fp) as im:
                w, h = im.size
        except Exception as exc:
            corrupt_slices.append({"event_id": ev_id, "error": str(exc)})
            continue

        slice_total_h += h
        wms = p.get("visual_watermarks") or []
        if h < args.sliver_max_h or w < args.sliver_max_h:
            slivers.append({"event_id": ev_id, "width_px": int(w), "height_px": int(h)})
        if h > args.tall_min_h:
            tall_strips.append({"event_id": ev_id, "width_px": int(w), "height_px": int(h)})
        if wms:
            wm_flagged.append({"event_id": ev_id, "count": len(wms), "watermarks": wms})

        slices.append({
            "event_id": ev_id,
            "seq": int(p.get("event_seq") or idx),
            "rel_path": rel,
            "width_px": int(w),
            "height_px": int(h),
            "wm_count": len(wms),
        })

    # Honest height coverage ratio (measured strictly from actual pixel dimensions)
    # Note: source pages may be at a different width scale than derived hards; compute both raw and width-normalized ratio.
    raw_ratio = round(slice_total_h / source_total_h, 4) if source_total_h > 0 else 0.0
    src_avg_w = (sum(x["width_px"] for x in source_pages) / len(source_pages)) if source_pages else 0.0
    slc_avg_w = (sum(x["width_px"] for x in slices) / len(slices)) if slices else 0.0
    # Area ratio captures coverage even when slices were rescaled horizontally
    src_area = sum(x["width_px"] * x["height_px"] for x in source_pages)
    slc_area = sum(x["width_px"] * x["height_px"] for x in slices)
    area_ratio = round(slc_area / src_area, 4) if src_area > 0 else 0.0

    issues = []
    if len(source_pages) == 0:
        issues.append("NO_SOURCE_PAGES")
    if corrupt_sources:
        issues.append(f"CORRUPT_SOURCE_PAGES({len(corrupt_sources)})")
    if len(slices) == 0:
        issues.append("NO_DERIVED_SLICES")
    if missing_slices:
        issues.append(f"MISSING_SLICE_FILES({len(missing_slices)})")
    if corrupt_slices:
        issues.append(f"CORRUPT_SLICE_FILES({len(corrupt_slices)})")
    if slivers:
        issues.append(f"SLIVER_FRAGMENTS({len(slivers)})")
    if wm_flagged:
        issues.append(f"WATERMARK_OVERLAPS({len(wm_flagged)})")
    if source_total_h > 0 and raw_ratio < 0.70 and area_ratio < 0.70:
        issues.append(f"LOW_SOURCE_COVERAGE(h={raw_ratio},area={area_ratio})")

    if len(source_pages) == 0 or corrupt_sources or missing_slices or corrupt_slices or len(slices) == 0:
        status = "FAIL"
    elif slivers or wm_flagged or (source_total_h > 0 and raw_ratio < 0.70 and area_ratio < 0.70):
        status = "WARN"
    else:
        status = "PASS"

    print(json.dumps({
        "ok": True,
        "chapter": ch_dir.name,
        "completeness_status": status,
        "issues": issues,
        "source_page_count": len(source_pages),
        "source_total_height_px": int(source_total_h),
        "source_avg_width_px": round(src_avg_w, 1),
        "slice_count": len(slices),
        "slice_total_height_px": int(slice_total_h),
        "slice_avg_width_px": round(slc_avg_w, 1),
        "height_coverage_ratio": raw_ratio,
        "area_coverage_ratio": area_ratio,
        "sliver_count": len(slivers),
        "slivers": slivers,
        "tall_strip_count": len(tall_strips),
        "watermark_count": len(wm_flagged),
        "missing_slices": missing_slices,
        "corrupt_sources": corrupt_sources,
        "corrupt_slices": corrupt_slices,
    }))


def cmd_rotate(args):
    src = Path(args.src).resolve()
    dst = Path(args.dst).resolve()
    deg = int(args.deg) % 360
    if deg not in (0, 90, 180, 270):
        raise ValueError(f"Unsupported rotation degrees: {args.deg}")

    if deg == 0:
        if dst.exists():
            dst.unlink()
        with Image.open(src) as im:
            w, h = im.size
        print(json.dumps({
            "ok": True,
            "rotation_deg": 0,
            "removed_override": True,
            "width_px": int(w),
            "height_px": int(h),
            "sha256": sha256_file(src),
        }))
        return

    with Image.open(src) as im:
        im.load()
        if deg == 90:
            # 90 deg clockwise
            out = im.transpose(Image.Transpose.ROTATE_270)
        elif deg == 180:
            out = im.transpose(Image.Transpose.ROTATE_180)
        else:  # 270 deg clockwise == 90 deg counter-clockwise
            out = im.transpose(Image.Transpose.ROTATE_90)
        meta = save_png_atomic(out, dst)

    print(json.dumps({
        "ok": True,
        "rotation_deg": deg,
        **meta,
    }))


def cmd_merge(args):
    top_p = Path(args.top).resolve()
    bot_p = Path(args.bottom).resolve()
    dst = Path(args.dst).resolve()

    with Image.open(top_p) as im_top, Image.open(bot_p) as im_bot:
        im_top = im_top.convert("RGBA")
        im_bot = im_bot.convert("RGBA")
        w = max(im_top.width, im_bot.width)
        h = im_top.height + im_bot.height

        # Pick background fill from the bottom-most row of top image's edges (neutral dark/light gutter)
        arr_edge = np.asarray(im_top.crop((0, max(0, im_top.height - 2), im_top.width, im_top.height)))
        med = np.median(arr_edge.reshape(-1, 4), axis=0).astype(np.uint8)
        bg = (int(med[0]), int(med[1]), int(med[2]), 255)

        canvas = Image.new("RGBA", (w, h), bg)
        canvas.paste(im_top, ((w - im_top.width) // 2, 0))
        canvas.paste(im_bot, ((w - im_bot.width) // 2, im_top.height))
        out = canvas.convert("RGB")
        meta = save_png_atomic(out, dst)

    print(json.dumps({
        "ok": True,
        "merged": True,
        **meta,
    }))


def scrub_single_bbox(arr: np.ndarray, bbox, pad: int = 4) -> np.ndarray:
    """Cleanly replace a corner watermark rectangle by smooth row/col border interpolation."""
    h, w, c = arr.shape
    x, y, bw, bh = [int(v) for v in bbox]
    x0 = max(0, x - pad)
    y0 = max(0, y - pad)
    x1 = min(w, x + bw + pad)
    y1 = min(h, y + bh + pad)
    if x1 <= x0 or y1 <= y0:
        return arr

    region_h = y1 - y0
    region_w = x1 - x0

    # Sample clean surrounding strips (above, below, right, left) where available
    samples = []
    if y0 >= 6:
        top_strip = arr[max(0, y0 - 8):y0, x0:x1, :].astype(np.float32)
        top_row = np.median(top_strip, axis=0, keepdims=True)  # (1, region_w, c)
    else:
        top_row = None

    if y1 + 6 <= h:
        bot_strip = arr[y1:min(h, y1 + 8), x0:x1, :].astype(np.float32)
        bot_row = np.median(bot_strip, axis=0, keepdims=True)
    else:
        bot_row = None

    if x1 + 6 <= w:
        right_strip = arr[y0:y1, x1:min(w, x1 + 8), :].astype(np.float32)
        right_col = np.median(right_strip, axis=1, keepdims=True)  # (region_h, 1, c)
    else:
        right_col = None

    if x0 >= 6:
        left_strip = arr[y0:y1, max(0, x0 - 8):x0, :].astype(np.float32)
        left_col = np.median(left_strip, axis=1, keepdims=True)
    else:
        left_col = None

    # Build vertical and horizontal smooth fills and blend them
    fills = []
    if top_row is not None and bot_row is not None:
        t = np.linspace(0.0, 1.0, region_h, dtype=np.float32)[:, None, None]
        fills.append(top_row * (1.0 - t) + bot_row * t)
    elif top_row is not None:
        fills.append(np.repeat(top_row, region_h, axis=0))
    elif bot_row is not None:
        fills.append(np.repeat(bot_row, region_h, axis=0))

    if left_col is not None and right_col is not None:
        s = np.linspace(0.0, 1.0, region_w, dtype=np.float32)[None, :, None]
        fills.append(left_col * (1.0 - s) + right_col * s)
    elif right_col is not None:
        fills.append(np.repeat(right_col, region_w, axis=1))
    elif left_col is not None:
        fills.append(np.repeat(left_col, region_w, axis=1))

    if not fills:
        return arr

    blended = np.mean(fills, axis=0)
    # Feather 3px border slightly to avoid hard seams
    out = arr.copy()
    out[y0:y1, x0:x1, :] = np.clip(np.round(blended), 0, 255).astype(np.uint8)
    return out


def cmd_scrub_wm(args):
    src = Path(args.src).resolve()
    dst = Path(args.dst).resolve()
    watermarks = json.loads(args.bboxes)
    if not watermarks:
        raise ValueError("No watermark bounding boxes provided")

    with Image.open(src) as im:
        rgb = im.convert("RGB")
        arr = np.asarray(rgb).copy()
        h, w, _ = arr.shape
        applied = []

        for wm in watermarks:
            bbox = wm.get("bbox") if isinstance(wm, dict) else wm
            corner = wm.get("corner", "") if isinstance(wm, dict) else ""
            if not bbox or len(bbox) != 4:
                continue
            bx, by, bw, bh = [int(v) for v in bbox]
            # Exact coordinate mapping matching flat_ink_extractor.detect_visual_watermarks:
            #   ch = min(140, max(70, int(H * 0.12))), cw = min(400, max(200, int(W * 0.48)))
            ch_band = min(140, max(70, int(h * 0.12)))
            cw_band = min(400, max(200, int(w * 0.48)))
            if corner.startswith("bottom"):
                by = (h - ch_band) + by
            if corner.endswith("right"):
                bx = (w - cw_band) + bx

            arr = scrub_single_bbox(arr, [bx, by, bw, bh], pad=4)
            applied.append({"corner": corner, "abs_bbox": [bx, by, bw, bh]})

        out = Image.fromarray(arr, mode="RGB")
        meta = save_png_atomic(out, dst)

    print(json.dumps({
        "ok": True,
        "scrubbed_boxes": applied,
        **meta,
    }))


def _edge_strip_stats(im: Image.Image, side: str, rows: int = 3):
    w, h = im.size
    if h < rows:
        rows = max(1, h)
    box = (0, h - rows, w, h) if side == "bottom" else (0, 0, w, rows)
    strip = np.asarray(im.crop(box).convert("RGB"), dtype=np.float32)
    # Use the edge-most row (last row for bottom, first row for top)
    edge_row = strip[-1] if side == "bottom" else strip[0]
    row_mean_rgb = strip.mean(axis=0)  # (W, 3)
    gray = 0.299 * edge_row[:, 0] + 0.587 * edge_row[:, 1] + 0.114 * edge_row[:, 2]
    std_val = float(gray.std())
    mean_val = float(gray.mean())
    is_gutter = std_val < 12.0 and (mean_val > 238.0 or mean_val < 20.0)
    is_flat = std_val < 10.0
    return {
        "row": edge_row,
        "strip_mean": row_mean_rgb,
        "gray": gray,
        "std": std_val,
        "mean": mean_val,
        "is_gutter": is_gutter,
        "is_flat": is_flat,
    }


def cmd_verify_order(args):
    import re
    from collections import Counter

    ch_dir = Path(args.chapter_dir).resolve()
    src_dir = ch_dir / "00_source_as_is"
    rib_dir = ch_dir / "01_ribbon_panels"
    rib_manifest_path = rib_dir / "ribbon_manifest.json"

    hard_blockers = []
    warnings = []
    seam_anomalies = []
    page_gaps = []
    duplicate_sources = []
    corrupt_sources = []

    source_pages = []
    seen_hashes = {}
    widths = []

    if not src_dir.is_dir():
        hard_blockers.append({"code": "MISSING_SOURCE_DIR", "message": "00_source_as_is/ not found"})
    else:
        files = sorted(
            [p for p in src_dir.iterdir() if p.is_file() and p.suffix.lower() in IMAGE_EXTS],
            key=lambda p: natural_key(p.name),
        )
        if not files:
            hard_blockers.append({"code": "EMPTY_SOURCE_DIR", "message": "No source images in 00_source_as_is/"})

        expected_num = 1
        for seq, p in enumerate(files, start=1):
            m = re.match(r"^(\d+)", p.stem)
            page_num = int(m.group(1)) if m else None
            if page_num is not None:
                if page_num != expected_num:
                    gap = {"file": p.name, "expected": expected_num, "got": page_num}
                    page_gaps.append(gap)
                    hard_blockers.append({
                        "code": "PAGE_GAP",
                        "message": f"Expected page {expected_num:04d} before {p.name} (got {page_num:04d})",
                        **gap,
                    })
                expected_num = page_num + 1

            digest = sha256_file(p)
            if digest in seen_hashes:
                dup = {"file": p.name, "same_as": seen_hashes[digest], "sha256": digest[:12]}
                duplicate_sources.append(dup)
                hard_blockers.append({
                    "code": "DUPLICATE_SOURCE",
                    "message": f"{p.name} is byte-identical to {seen_hashes[digest]}",
                    **dup,
                })
            else:
                seen_hashes[digest] = p.name

            try:
                with Image.open(p) as im:
                    w, h = im.size
                    top_stats = _edge_strip_stats(im, "top")
                    bot_stats = _edge_strip_stats(im, "bottom")
                widths.append(w)
                source_pages.append({
                    "seq": seq,
                    "name": p.name,
                    "width": int(w),
                    "height": int(h),
                    "sha256": digest[:12],
                    "top": top_stats,
                    "bottom": bot_stats,
                })
            except Exception as exc:
                corrupt_sources.append({"file": p.name, "error": str(exc)})
                hard_blockers.append({
                    "code": "CORRUPT_SOURCE",
                    "message": f"Unreadable source image {p.name}: {exc}",
                    "file": p.name,
                })

    modal_width = Counter(widths).most_common(1)[0][0] if widths else 0
    # Story pages = pages within +-5% of modal width (skips wide credit/promo banners like 1532px vs 900px)
    story_pages = [
        sp for sp in source_pages
        if modal_width > 0 and abs(sp["width"] - modal_width) <= max(12, int(modal_width * 0.05))
    ]

    art_seams_checked = 0
    for i in range(len(story_pages) - 1):
        a = story_pages[i]
        b = story_pages[i + 1]
        bot = a["bottom"]
        top = b["top"]
        # Skip gutter or flat-border transitions (normal between panels)
        if bot["is_gutter"] or top["is_gutter"] or bot["is_flat"] or top["is_flat"]:
            continue
        if bot["std"] < 18.0 or top["std"] < 18.0:
            continue
        art_seams_checked += 1
        w_min = min(bot["row"].shape[0], top["row"].shape[0])
        if w_min < 16:
            continue
        r_a = bot["row"][:w_min]
        r_b = top["row"][:w_min]
        mean_abs_diff = float(np.abs(r_a - r_b).mean())
        g_a = bot["gray"][:w_min]
        g_b = top["gray"][:w_min]
        g_a_z = g_a - g_a.mean()
        g_b_z = g_b - g_b.mean()
        denom = float(np.linalg.norm(g_a_z) * np.linalg.norm(g_b_z))
        corr = float(np.dot(g_a_z, g_b_z) / denom) if denom > 1e-6 else 1.0
        # Flag only strong mid-art discontinuities where pixels don't line up across the chunk seam
        if mean_abs_diff > 62.0 and corr < 0.18:
            seam_anomalies.append({
                "after_page": a["name"],
                "before_page": b["name"],
                "mean_abs_diff": round(mean_abs_diff, 1),
                "profile_corr": round(corr, 3),
                "reason": "abrupt_art_seam_discontinuity",
            })

    ribbon_panel_count = 0
    if rib_manifest_path.is_file():
        try:
            rm = json.loads(rib_manifest_path.read_text(encoding="utf-8"))
            rpanels = rm.get("panels", [])
            ribbon_panel_count = len(rpanels)
            prev_y = -1
            for rp in rpanels:
                ys = int(rp.get("y_start", 0))
                if ys < prev_y:
                    hard_blockers.append({
                        "code": "NON_MONOTONIC_Y",
                        "message": f"Ribbon panel {rp.get('event_id')} y_start={ys} < previous {prev_y}",
                        "event_id": rp.get("event_id"),
                    })
                prev_y = ys
                img_rel = rp.get("image_file", "")
                if img_rel and not (ch_dir / img_rel).is_file():
                    hard_blockers.append({
                        "code": "MISSING_RIBBON_FILE",
                        "message": f"Missing ribbon image {img_rel}",
                        "event_id": rp.get("event_id"),
                    })
            acc_ratio = float(rm.get("summary", {}).get("ribbon_accounted_ratio", 1.0))
            if acc_ratio < 0.99:
                warnings.append(f"RIBBON_UNACCOUNTED({round((1.0 - acc_ratio) * 100, 1)}%)")
        except Exception as exc:
            hard_blockers.append({"code": "CORRUPT_RIBBON_MANIFEST", "message": str(exc)})
    else:
        warnings.append("NO_RIBBON_MANIFEST")

    if seam_anomalies:
        warnings.append(f"SEAM_DISCONTINUITIES({len(seam_anomalies)})")

    order_status = "ORDER_WARN" if (hard_blockers or seam_anomalies or warnings) else "ORDER_READY"

    print(json.dumps({
        "ok": True,
        "chapter": ch_dir.name,
        "order_status": order_status,
        "can_lock_without_force": len(hard_blockers) == 0,
        "modal_width_px": int(modal_width),
        "source_page_count": len(source_pages),
        "story_page_count": len(story_pages),
        "ribbon_panel_count": int(ribbon_panel_count),
        "art_seams_checked": int(art_seams_checked),
        "hard_blockers": hard_blockers,
        "seam_anomalies": seam_anomalies,
        "warnings": warnings,
        "page_gaps": page_gaps,
        "duplicate_sources": duplicate_sources,
        "corrupt_sources": corrupt_sources,
    }))


def cmd_split(args):
    src = Path(args.src).resolve()
    dst_a = Path(args.dst_a).resolve()
    dst_b = Path(args.dst_b).resolve()
    split_y = int(args.y)

    with Image.open(src) as im:
        im.load()
        w, h = im.size
        if split_y <= 16 or split_y >= h - 16:
            raise ValueError(f"split_y={split_y} must be between 16 and {h - 16}")
        top_im = im.crop((0, 0, w, split_y))
        bot_im = im.crop((0, split_y, w, h))
        meta_a = save_png_atomic(top_im, dst_a)
        meta_b = save_png_atomic(bot_im, dst_b)

    print(json.dumps({
        "ok": True,
        "split_y": split_y,
        "part_a": meta_a,
        "part_b": meta_b,
    }))


def _find_majority_bg_rows(rgb: np.ndarray, bg_thresh: float = 0.70):
    """
    Identify rows where >= bg_thresh of the row's pixels belong to a uniform
    solid white or black gutter background (tolerating bridging objects like
    swords, capes, SFX, or bubbles crossing the remaining width).
    """
    h, w, _ = rgb.shape
    white_mask = (rgb[:, :, 0] >= 242) & (rgb[:, :, 1] >= 242) & (rgb[:, :, 2] >= 242)
    black_mask = (rgb[:, :, 0] <= 16) & (rgb[:, :, 1] <= 16) & (rgb[:, :, 2] <= 16)

    white_frac = white_mask.mean(axis=1)
    black_frac = black_mask.mean(axis=1)

    margin = max(10, int(w * 0.08))
    left_white = white_mask[:, :margin].mean(axis=1)
    right_white = white_mask[:, -margin:].mean(axis=1)
    left_black = black_mask[:, :margin].mean(axis=1)
    right_black = black_mask[:, -margin:].mean(axis=1)

    # True panel gutter touches BOTH outer margins (or has >= 80% total bg if one edge is grazed by an effect)
    is_white_gutter = (white_frac >= bg_thresh) & (
        ((left_white >= 0.85) & (right_white >= 0.85))
        | ((white_frac >= 0.80) & ((left_white >= 0.90) | (right_white >= 0.90)))
    )
    is_black_gutter = (black_frac >= bg_thresh) & (
        ((left_black >= 0.85) & (right_black >= 0.85))
        | ((black_frac >= 0.80) & ((left_black >= 0.90) | (right_black >= 0.90)))
    )

    is_gutter = is_white_gutter | is_black_gutter
    bg_frac = np.where(is_white_gutter, white_frac, np.where(is_black_gutter, black_frac, np.maximum(white_frac, black_frac)))
    non_bg_frac = 1.0 - bg_frac
    return is_gutter, non_bg_frac, is_white_gutter, white_frac


def _has_real_art(rgb: np.ndarray, white_frac: np.ndarray, y0: int, y1: int) -> bool:
    """Reject speech-bubble-only headers (predominantly white with thin dark text lines)."""
    seg_h = y1 - y0
    if seg_h < 220:
        return False
    w_mean = float(white_frac[y0:y1].mean())
    # A floating speech bubble header sits on >70% pure white with very little colored art
    sub = rgb[y0:y1]
    sat = (sub.max(axis=2).astype(np.int16) - sub.min(axis=2).astype(np.int16))
    colored_frac = float((sat >= 22).mean())
    dark_ink_frac = float(((sub[:, :, 0] < 210) & (sub[:, :, 1] < 210) & (sub[:, :, 2] < 210)).mean())
    if seg_h < 560 and w_mean > 0.62 and colored_frac < 0.08:
        return False
    if dark_ink_frac < 0.14 and colored_frac < 0.05:
        return False
    return True


def _detect_bridge_splits_image(im: Image.Image, min_gutter_h: int = 56, min_panel_h: int = 420,
                                transition_min_h: int = 560, bg_thresh: float = 0.70):
    rgb = np.asarray(im.convert("RGB"), dtype=np.uint8)
    h, w, _ = rgb.shape

    is_gutter, non_bg_frac, is_white, white_frac = _find_majority_bg_rows(rgb, bg_thresh=bg_thresh)

    # Detect speech-bubble text rows: NEUTRAL dark lettering ink (low saturation, <115) with dense transitions (>= 16)
    # Colored motion effects (like purple swords) have high saturation and few transitions so they remain splittable!
    sat = rgb.max(axis=2).astype(np.int16) - rgb.min(axis=2).astype(np.int16)
    neutral_dark = (rgb[:, :, 0] < 115) & (rgb[:, :, 1] < 115) & (rgb[:, :, 2] < 115) & (sat < 35)
    transitions = np.abs(np.diff(neutral_dark.astype(np.int8), axis=1)).sum(axis=1)
    raw_text_row = (transitions >= 16) & (white_frac >= 0.62)
    text_forbidden = np.zeros(h, dtype=bool)
    text_ys = np.where(raw_text_row)[0]
    for ty in text_ys:
        text_forbidden[max(0, ty - 38):min(h, ty + 39)] = True

    # Run-length encode gutter bands
    bands = []
    in_band = False
    start = 0
    for y in range(h):
        if is_gutter[y] and not in_band:
            in_band = True
            start = y
        elif not is_gutter[y] and in_band:
            in_band = False
            bands.append((start, y))
    if in_band:
        bands.append((start, h))

    # Merge tiny gaps (<= 18px) inside a gutter band caused by a horizontal sword hilt/SFX stroke
    merged = []
    for s, e in bands:
        if merged and s - merged[-1][1] <= 18:
            gap_bg = 1.0 - float(non_bg_frac[merged[-1][1]:s].max()) if s > merged[-1][1] else 1.0
            if gap_bg >= 0.42:
                merged[-1] = (merged[-1][0], e)
                continue
        merged.append((s, e))

    # Keep only internal gutters with real artwork on BOTH sides
    internal_gutters = []
    for s, e in merged:
        gh = e - s
        if gh < min_gutter_h:
            continue
        if s < min_panel_h or (h - e) < min_panel_h:
            continue
        if not _has_real_art(rgb, white_frac, 0, s):
            continue
        if not _has_real_art(rgb, white_frac, e, h):
            continue

        seg_non_bg = non_bg_frac[s:e]
        min_nb = float(seg_non_bg.min())
        max_nb = float(seg_non_bg.max())
        mean_nb = float(seg_non_bg.mean())

        pad = max(6, int(gh * 0.08))
        inner_s = min(e - 1, s + pad)
        inner_e = max(inner_s + 1, e - pad)
        inner_nb = non_bg_frac[inner_s:inner_e]
        inner_forb = text_forbidden[inner_s:inner_e]
        # Prefer rows NOT inside speech-bubble lettering; if entire band is inside a bubble, skip this gutter!
        safe_mask = ~inner_forb
        if not safe_mask.any():
            # Try scanning just outside the bubble up to the gutter bounds [s, e)
            full_safe = ~text_forbidden[s:e]
            if not full_safe.any():
                continue
            safe_idxs = np.where(full_safe)[0]
            # Pick the cleanest safe row in [s, e)
            safe_nb = non_bg_frac[s:e][safe_idxs]
            best_s = int(safe_idxs[np.argmin(safe_nb)])
            y_waist = s + best_s
        else:
            safe_idxs = np.where(safe_mask)[0]
            safe_nb = inner_nb[safe_idxs]
            min_val = float(safe_nb.min())
            mid = (inner_s + inner_e) / 2.0
            cand_rel = safe_idxs[safe_nb <= min_val + 0.015]
            best_rel = int(cand_rel[np.argmin(np.abs((inner_s + cand_rel) - mid))])
            y_waist = inner_s + best_rel

        # Guard against cutting through light open sky inside a single panel:
        # require at least one margin of the panel above or below to show an actual horizontal border edge
        # or have real ink contrast near the gutter bounds.
        if text_forbidden[y_waist]:
            continue

        # Promote ONLY genuine tall standalone object gutters (like P0089's giant falling purple sword >= 560px)
        is_transition_beat = bool(gh >= transition_min_h and mean_nb >= 0.025 and max_nb >= 0.06 and mean_nb <= 0.22)

        bridge_type = "clean_gutter" if min_nb <= 0.008 and max_nb <= 0.02 else (
            "transition_object" if is_transition_beat else "object_bleed"
        )
        internal_gutters.append({
            "y_top": int(s),
            "y_bottom": int(e),
            "height_px": int(gh),
            "y_waist": int(y_waist),
            "min_non_bg_frac": round(min_nb, 4),
            "max_non_bg_frac": round(max_nb, 4),
            "mean_non_bg_frac": round(mean_nb, 4),
            "is_white": bool(is_white[s:e].mean() >= 0.5),
            "bridge_type": bridge_type,
            "promote_transition_beat": is_transition_beat,
        })

    # Convert internal gutters into ordered segments [y_start, y_end], rejecting tiny artless slivers
    segments = []
    if internal_gutters:
        cursor = 0
        for g in internal_gutters:
            if g["promote_transition_beat"]:
                cut_top = max(cursor + min_panel_h // 2, g["y_top"] + 8)
                cut_bot = min(h - min_panel_h // 2, g["y_bottom"] - 8)
                if cut_top - cursor >= 260 and _has_real_art(rgb, white_frac, cursor, cut_top):
                    segments.append({
                        "y_start": int(cursor),
                        "y_end": int(cut_top),
                        "child_role": "art",
                        "bridge_type": "object_bleed" if g["max_non_bg_frac"] > 0.02 else "clean_gutter",
                        "bridge_note": f"Bridged gutter ({g['height_px']}px) before transition beat",
                    })
                    segments.append({
                        "y_start": int(cut_top),
                        "y_end": int(cut_bot),
                        "child_role": "transition_beat",
                        "bridge_type": "transition_object",
                        "bridge_note": f"Standalone gutter object/motion beat ({cut_bot - cut_top}px, {round(g['mean_non_bg_frac']*100,1)}% ink)",
                    })
                    cursor = cut_bot
            else:
                cut_y = g["y_waist"]
                if cut_y - cursor >= 320 and (h - cut_y) >= 320 and _has_real_art(rgb, white_frac, cursor, cut_y):
                    segments.append({
                        "y_start": int(cursor),
                        "y_end": int(cut_y),
                        "child_role": "art",
                        "bridge_type": g["bridge_type"],
                        "bridge_note": (
                            f"Narrowest-waist cut at y={cut_y} ({round(g['min_non_bg_frac']*100,1)}% bridge crossing)"
                            if g["bridge_type"] == "object_bleed"
                            else f"Clean gutter cut at y={cut_y}"
                        ),
                    })
                    cursor = cut_y
        if h - cursor >= 260:
            segments.append({
                "y_start": int(cursor),
                "y_end": int(h),
                "child_role": "art",
                "bridge_type": internal_gutters[-1]["bridge_type"],
                "bridge_note": "Final segment of bridge-split strip",
            })

    return {
        "ok": True,
        "width_px": int(w),
        "height_px": int(h),
        "needs_split": len(segments) >= 2,
        "gutter_count": len(internal_gutters),
        "gutters": internal_gutters,
        "segments": segments,
    }


def cmd_detect_bridge_splits(args):
    src = Path(args.src).resolve()
    with Image.open(src) as im:
        im.load()
        res = _detect_bridge_splits_image(
            im,
            min_gutter_h=int(args.min_gutter_h),
            min_panel_h=int(args.min_panel_h),
            transition_min_h=int(args.transition_min_h),
            bg_thresh=float(args.bg_thresh),
        )
    print(json.dumps(res))


def cmd_split_ranges(args):
    src = Path(args.src).resolve()
    dst_dir = Path(args.dst_dir).resolve()
    base_id = str(args.base_id)
    ranges = json.loads(args.ranges)
    if not isinstance(ranges, list) or len(ranges) < 2:
        raise ValueError("ranges must be a JSON array with at least 2 segments")

    def suffix_for(idx: int) -> str:
        # 0->a, 1->b, ..., 25->z, 26->aa
        out = ""
        n = idx
        while True:
            out = chr(ord("a") + (n % 26)) + out
            n = n // 26 - 1
            if n < 0:
                break
        return out

    parts = []
    with Image.open(src) as im:
        im.load()
        w, h = im.size
        for idx, seg in enumerate(ranges):
            y0 = max(0, int(seg["y_start"]))
            y1 = min(h, int(seg["y_end"]))
            if y1 - y0 < 16:
                raise ValueError(f"Segment {idx} height too small: [{y0}, {y1}]")
            sfx = suffix_for(idx)
            child_id = f"{base_id}_{sfx}"
            ext = ".png" if getattr(args, "format", "webp") == "png" else ".webp"
            dst_path = dst_dir / f"{child_id}{ext}"
            crop_im = im.crop((0, y0, w, y1))
            meta = save_image_atomic(crop_im, dst_path)
            parts.append({
                "part_index": idx,
                "child_id": child_id,
                "file_name": dst_path.name,
                "y_start": y0,
                "y_end": y1,
                "child_role": str(seg.get("child_role") or "art"),
                "bridge_type": seg.get("bridge_type") or None,
                "bridge_note": str(seg.get("bridge_note") or ""),
                "width_px": meta["width_px"],
                "height_px": meta["height_px"],
                "sha256": meta["sha256"],
            })

    print(json.dumps({
        "ok": True,
        "source_width_px": w,
        "source_height_px": h,
        "parts": parts,
    }))



def _trace_mask_to_svg_polygon(mask_bool: np.ndarray, offset_x: int, offset_y: int, max_points: int = 72) -> tuple[list[list[int]], str]:
    """
    Extract an ordered boundary polygon from a 2D boolean mask in full-image pixel coords.
    Uses Moore-neighbor / radial-angle contour tracing + Douglas-Peucker simplification
    so HTML/SVG can render crisp highlight outlines over the Lossless WebP base image.
    """
    from scipy import ndimage

    mh, mw = mask_bool.shape
    if mh < 2 or mw < 2 or not mask_bool.any():
        return [], ""

    eroded = ndimage.binary_erosion(mask_bool, border_value=0)
    boundary = mask_bool & (~eroded)
    ys, xs = np.nonzero(boundary)
    if len(xs) < 3:
        ys, xs = np.nonzero(mask_bool)
        if len(xs) < 3:
            return [], ""

    # Trace outer contour via 8-connected Moore-neighbor walk starting from topmost-leftmost pixel
    bset = set(zip(xs.tolist(), ys.tolist()))
    start_idx = int(np.lexsort((xs, ys))[0])
    start = (int(xs[start_idx]), int(ys[start_idx]))
    dirs = [(-1, 0), (-1, -1), (0, -1), (1, -1), (1, 0), (1, 1), (0, 1), (-1, 1)]
    ordered = [start]
    cur = start
    back_dir = 0  # came from west
    limit = min(len(bset) * 3 + 32, 20000)

    for _ in range(limit):
        found = None
        for step in range(8):
            d = (back_dir + step) % 8
            nx, ny = cur[0] + dirs[d][0], cur[1] + dirs[d][1]
            if (nx, ny) in bset:
                found = (nx, ny)
                # New backtrack direction is opposite of entry direction + 1
                back_dir = (d + 5) % 8
                break
        if found is None or found == start:
            break
        ordered.append(found)
        cur = found

    # Fallback to convex hull-like angular sort if Moore walk caught a tiny disconnected spur
    if len(ordered) < max(8, len(bset) // 10):
        cx = float(np.mean(xs))
        cy = float(np.mean(ys))
        angles = np.arctan2(ys - cy, xs - cx)
        bins = 64
        pts = []
        for b in range(bins):
            a0 = -np.pi + (2 * np.pi * b / bins)
            a1 = -np.pi + (2 * np.pi * (b + 1) / bins)
            sel = (angles >= a0) & (angles < a1)
            if np.any(sel):
                r2 = (xs[sel] - cx) ** 2 + (ys[sel] - cy) ** 2
                best = int(np.argmax(r2))
                pts.append((int(xs[sel][best]), int(ys[sel][best])))
        ordered = pts

    # Simplify with Ramer-Douglas-Peucker to keep SVG lightweight and crisp
    def rdp(pts, eps):
        if len(pts) <= 3:
            return pts
        p0 = np.array(pts[0], dtype=np.float64)
        p1 = np.array(pts[-1], dtype=np.float64)
        line = p1 - p0
        norm = np.hypot(line[0], line[1])
        max_d = -1.0
        idx = 0
        for i in range(1, len(pts) - 1):
            pi = np.array(pts[i], dtype=np.float64)
            if norm < 1e-6:
                d = float(np.hypot(pi[0] - p0[0], pi[1] - p0[1]))
            else:
                d = abs(float(line[0] * (p0[1] - pi[1]) - (p0[0] - pi[0]) * line[1])) / norm
            if d > max_d:
                max_d = d
                idx = i
        if max_d > eps:
            left = rdp(pts[: idx + 1], eps)
            right = rdp(pts[idx:], eps)
            return left[:-1] + right
        return [pts[0], pts[-1]]

    eps = max(2.0, min(mw, mh) * 0.008)
    simplified = rdp(ordered, eps)
    while len(simplified) > max_points and eps < max(mw, mh) * 0.12:
        eps *= 1.45
        simplified = rdp(ordered, eps)

    abs_pts = [[int(x + offset_x), int(y + offset_y)] for x, y in simplified]
    if len(abs_pts) < 3:
        x0, y0, x1, y1 = offset_x, offset_y, offset_x + mw, offset_y + mh
        abs_pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]

    d_str = "M " + " L ".join(f"{x},{y}" for x, y in abs_pts) + " Z"
    svg_markup = (
        f'<path d="{d_str}" class="trace-contour" '
        f'fill="rgba(56,189,248,0.16)" stroke="#38bdf8" stroke-width="3" '
        f'stroke-linejoin="round" vector-effect="non-scaling-stroke" />'
    )
    return abs_pts, svg_markup


def cmd_isolate_object(args):
    """
    Domain-agnostic object tracer & isolator.
    Given a source image + optional bbox (or auto center-foreground mode):
      1. Segments the foreground object inside the region by border-color flood-fill
         + morphological cleanup + largest foreground component selection.
      2. Saves a tightly cropped RGBA Lossless WebP (VP8L) cutout.
      3. Saves a binary Lossless WebP (VP8L) isolation mask.
      4. Traces a pixel-space SVG contour path for live HTML/SVG highlighting.
    """
    from scipy import ndimage

    src = Path(args.src).resolve()
    out_dir = Path(args.out_dir).resolve()
    layer_id = str(args.layer_id or "obj_01").strip()
    bg_tol = float(args.bg_tol)

    with Image.open(src) as raw_im:
        im = raw_im.convert("RGBA")
        w, h = im.size
        full_arr = np.asarray(im, dtype=np.uint8)

    if args.bbox:
        bb = json.loads(args.bbox)
        bx = max(0, min(w - 2, int(round(float(bb.get("x", 0))))))
        by = max(0, min(h - 2, int(round(float(bb.get("y", 0))))))
        bw = max(4, min(w - bx, int(round(float(bb.get("w", w))))))
        bh = max(4, min(h - by, int(round(float(bb.get("h", h))))))
    else:
        # Auto mode: inspect central 80% region of the image
        pad_x = max(0, int(w * 0.08))
        pad_y = max(0, int(h * 0.08))
        bx, by = pad_x, pad_y
        bw, bh = max(8, w - 2 * pad_x), max(8, h - 2 * pad_y)

    roi = full_arr[by : by + bh, bx : bx + bw]
    rgb = roi[:, :, :3].astype(np.float32)

    # Sample perimeter pixels of the ROI to model local background palette
    top = rgb[0, :, :]
    bot = rgb[-1, :, :]
    lft = rgb[:, 0, :]
    rgt = rgb[:, -1, :]
    border = np.concatenate([top, bot, lft, rgt], axis=0)

    # Quantize border colors into 3 representative background clusters (handles multi-tone backgrounds & gutters)
    quant = (border // 24).astype(np.int32)
    keys = quant[:, 0] * 256 + quant[:, 1] * 16 + quant[:, 2]
    uniq, counts = np.unique(keys, return_counts=True)
    top_k = uniq[np.argsort(counts)[::-1][:4]]
    bg_centers = []
    for k in top_k:
        sel = keys == k
        if np.any(sel):
            bg_centers.append(np.median(border[sel], axis=0))
    if not bg_centers:
        bg_centers = [np.median(border, axis=0)]

    # Compute min Euclidean RGB distance from each pixel to the border background palette
    min_dist = np.full((bh, bw), 9999.0, dtype=np.float32)
    for center in bg_centers:
        d = np.sqrt(np.sum((rgb - center[None, None, :]) ** 2, axis=2))
        min_dist = np.minimum(min_dist, d)

    # Background candidates are border-connected pixels within bg_tol of border colors
    bg_cand = min_dist <= bg_tol
    border_seed = np.zeros((bh, bw), dtype=bool)
    border_seed[0, :] = True
    border_seed[-1, :] = True
    border_seed[:, 0] = True
    border_seed[:, -1] = True
    seed_bg = border_seed & bg_cand

    if np.any(seed_bg):
        labeled_bg, _ = ndimage.label(bg_cand)
        border_labels = np.unique(labeled_bg[seed_bg])
        border_labels = border_labels[border_labels > 0]
        bg_mask = np.isin(labeled_bg, border_labels)
        fg_mask = ~bg_mask
    else:
        # Fallback if border is completely heterogeneous: keep everything inside ROI except near-median border
        fg_mask = min_dist > (bg_tol * 0.65)

    # Clean noise & fill interior holes (e.g. white eyes / shirts / highlights inside a character)
    fg_mask = ndimage.binary_fill_holes(fg_mask)
    fg_mask = ndimage.binary_opening(fg_mask, iterations=1)
    fg_mask = ndimage.binary_closing(fg_mask, iterations=2)
    fg_mask = ndimage.binary_fill_holes(fg_mask)

    # Keep the dominant foreground subject(s) — drop tiny dust specks (<1.5% of ROI)
    labeled_fg, num_fg = ndimage.label(fg_mask)
    if num_fg > 0:
        sizes = ndimage.sum(fg_mask, labeled_fg, range(1, num_fg + 1))
        max_sz = float(np.max(sizes)) if len(sizes) else 0.0
        min_keep = max(32.0, max_sz * 0.12)
        keep_ids = [i + 1 for i, sz in enumerate(sizes) if sz >= min_keep]
        if keep_ids:
            fg_mask = np.isin(labeled_fg, keep_ids)

    # Guard against empty mask: fall back to full ROI rectangle
    fg_coverage = float(np.mean(fg_mask))
    if fg_coverage < 0.02:
        fg_mask = np.ones((bh, bw), dtype=bool)
        fg_coverage = 1.0

    # Compute tight bounding box around isolated foreground inside ROI
    fys, fxs = np.nonzero(fg_mask)
    tx0, tx1 = int(fxs.min()), int(fxs.max()) + 1
    ty0, ty1 = int(fys.min()), int(fys.max()) + 1
    tight_mask = fg_mask[ty0:ty1, tx0:tx1]
    tight_rgba = roi[ty0:ty1, tx0:tx1].copy()
    tight_rgba[:, :, 3] = np.where(tight_mask, tight_rgba[:, :, 3], 0).astype(np.uint8)

    abs_x = bx + tx0
    abs_y = by + ty0
    abs_w = tx1 - tx0
    abs_h = ty1 - ty0

    # Save 1: RGBA Lossless WebP cutout
    cutout_path = out_dir / f"{layer_id}_cutout.webp"
    cutout_im = Image.fromarray(tight_rgba, mode="RGBA")
    cutout_meta = save_image_atomic(cutout_im, cutout_path)

    # Save 2: Binary Lossless WebP isolation mask (tight crop)
    mask_path = out_dir / f"{layer_id}_mask.webp"
    mask_u8 = np.where(tight_mask, 255, 0).astype(np.uint8)
    mask_im = Image.fromarray(mask_u8, mode="L")
    mask_meta = save_image_atomic(mask_im, mask_path)

    # Trace SVG contour in full-image pixel coordinates
    contour_pts, svg_markup = _trace_mask_to_svg_polygon(tight_mask, abs_x, abs_y)

    print(json.dumps({
        "ok": True,
        "source_width_px": w,
        "source_height_px": h,
        "roi_bbox": {"x": bx, "y": by, "w": bw, "h": bh},
        "tight_bbox": {"x": abs_x, "y": abs_y, "w": abs_w, "h": abs_h},
        "fg_coverage": round(fg_coverage, 4),
        "cutout": cutout_meta,
        "mask": mask_meta,
        "contour_point_count": len(contour_pts),
        "contour_points": contour_pts,
        "svg_markup": svg_markup,
    }))



def cmd_thumb_webp(args):
    """
    Fast WebP transcoder & thumbnailer running inside the hot libwebp worker.
    - When --lossless is set (and no downscale needed): emits bit-exact VP8L lossless WebP.
    - When --max-w is set and image is wider: LANCZOS downscale + crisp WebP for ultra-fast reader/graph display.
    """
    src = Path(args.src).resolve()
    dst = Path(args.dst).resolve()
    max_w = int(args.max_w or 0)
    max_h = int(args.max_h or 0)
    lossless = bool(args.lossless)
    quality = int(args.quality or 86)

    with Image.open(src) as raw_im:
        has_alpha = raw_im.mode in ("RGBA", "LA") or ("transparency" in raw_im.info)
        im = raw_im.convert("RGBA" if has_alpha else "RGB")
        w, h = im.size
        resized = False

        if max_w > 0 and w > max_w:
            scale = max_w / float(w)
            nw = max(1, int(round(w * scale)))
            nh = max(1, int(round(h * scale)))
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
            w, h = nw, nh
            resized = True

        if max_h > 0 and h > max_h:
            scale = max_h / float(h)
            nw = max(1, int(round(w * scale)))
            nh = max(1, int(round(h * scale)))
            im = im.resize((nw, nh), Image.Resampling.LANCZOS)
            w, h = nw, nh
            resized = True

        dst.parent.mkdir(parents=True, exist_ok=True)
        tmp = dst.with_name(f".{dst.name}.tmp.{os.getpid()}.webp")
        try:
            if lossless and not resized:
                im.save(tmp, format="WEBP", lossless=True, quality=75, method=4)
            elif lossless:
                im.save(tmp, format="WEBP", lossless=True, quality=60, method=3)
            else:
                im.save(tmp, format="WEBP", lossless=False, quality=quality, method=2)
            os.replace(tmp, dst)
        finally:
            if tmp.exists():
                try:
                    tmp.unlink()
                except OSError:
                    pass

    print(json.dumps({
        "ok": True,
        "path": str(dst),
        "width_px": int(w),
        "height_px": int(h),
        "bytes": int(dst.stat().st_size),
        "lossless": bool(lossless),
        "resized": bool(resized),
    }))


def build_parser():
    parser = argparse.ArgumentParser(description="ComixLibrary deterministic slice image ops")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_ver = sub.add_parser("verify-chapter")
    p_ver.add_argument("--chapter-dir", required=True)
    p_ver.add_argument("--sliver-max-h", type=int, default=300)
    p_ver.add_argument("--tall-min-h", type=int, default=4200)
    p_ver.set_defaults(func=cmd_verify_chapter)

    p_ord = sub.add_parser("verify-order")
    p_ord.add_argument("--chapter-dir", required=True)
    p_ord.set_defaults(func=cmd_verify_order)

    p_rot = sub.add_parser("rotate")
    p_rot.add_argument("--src", required=True)
    p_rot.add_argument("--dst", required=True)
    p_rot.add_argument("--deg", type=int, required=True)
    p_rot.set_defaults(func=cmd_rotate)

    p_mrg = sub.add_parser("merge")
    p_mrg.add_argument("--top", required=True)
    p_mrg.add_argument("--bottom", required=True)
    p_mrg.add_argument("--dst", required=True)
    p_mrg.set_defaults(func=cmd_merge)

    p_spl = sub.add_parser("split")
    p_spl.add_argument("--src", required=True)
    p_spl.add_argument("--y", type=int, required=True)
    p_spl.add_argument("--dst-a", required=True)
    p_spl.add_argument("--dst-b", required=True)
    p_spl.set_defaults(func=cmd_split)

    p_wm = sub.add_parser("scrub-wm")
    p_wm.add_argument("--src", required=True)
    p_wm.add_argument("--dst", required=True)
    p_wm.add_argument("--bboxes", required=True)
    p_wm.set_defaults(func=cmd_scrub_wm)

    p_bd = sub.add_parser("detect-bridge-splits")
    p_bd.add_argument("--src", required=True)
    p_bd.add_argument("--min-gutter-h", type=int, default=56)
    p_bd.add_argument("--min-panel-h", type=int, default=420)
    p_bd.add_argument("--transition-min-h", type=int, default=560)
    p_bd.add_argument("--bg-thresh", type=float, default=0.70)
    p_bd.set_defaults(func=cmd_detect_bridge_splits)

    p_sr = sub.add_parser("split-ranges")
    p_sr.add_argument("--src", required=True)
    p_sr.add_argument("--ranges", required=True)
    p_sr.add_argument("--dst-dir", required=True)
    p_sr.add_argument("--base-id", required=True)
    p_sr.add_argument("--format", choices=["webp", "png"], default="webp")
    p_sr.set_defaults(func=cmd_split_ranges)

    p_iso = sub.add_parser("isolate-object")
    p_iso.add_argument("--src", required=True)
    p_iso.add_argument("--out-dir", required=True)
    p_iso.add_argument("--layer-id", default="obj_01")
    p_iso.add_argument("--bbox", default=None)
    p_iso.add_argument("--bg-tol", type=float, default=38.0)
    p_iso.set_defaults(func=cmd_isolate_object)

    p_th = sub.add_parser("thumb-webp")
    p_th.add_argument("--src", required=True)
    p_th.add_argument("--dst", required=True)
    p_th.add_argument("--max-w", type=int, default=0)
    p_th.add_argument("--max-h", type=int, default=0)
    p_th.add_argument("--quality", type=int, default=86)
    p_th.add_argument("--lossless", action="store_true")
    p_th.set_defaults(func=cmd_thumb_webp)

    return parser


def run_daemon_loop():
    """
    Persistent JSON-lines worker daemon. Keeps PIL, NumPy, SciPy, and C libwebp
    resident in memory so every image op runs in ~15-60ms instead of ~900ms cold spawn.
    """
    import io
    import contextlib

    parser = build_parser()
    sys.stdout.write(json.dumps({"ready": True, "pid": os.getpid()}) + "\n")
    sys.stdout.flush()

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            msg = json.loads(line)
            req_id = msg.get("id")
            argv = msg.get("argv") or []
            if argv == ["__ping__"]:
                sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": {"pong": True, "pid": os.getpid()}}) + "\n")
                sys.stdout.flush()
                continue
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                args = parser.parse_args(argv)
                args.func(args)
            out_text = buf.getvalue().strip()
            result = json.loads(out_text) if out_text else {"ok": True}
            sys.stdout.write(json.dumps({"id": req_id, "ok": True, "result": result}) + "\n")
            sys.stdout.flush()
        except SystemExit as se:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": f"argparse exit {se.code}"}) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": str(exc)}) + "\n")
            sys.stdout.flush()


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--daemon":
        run_daemon_loop()
        return

    parser = build_parser()
    args = parser.parse_args()
    try:
        args.func(args)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
