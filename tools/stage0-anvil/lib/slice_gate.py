#!/usr/bin/env python3
"""Stage 0 Anvil deterministic slicer gate.

READ-ONLY on the source hards: <seriesDir>/<ch>/01_derived_hards/. All outputs land under
<outDir>/chapters/<ch>/ — 01_gated_hards/, chunks/, gated_manifest.json, dropped_fragments.json.

Gate rules:
  * width < min_dim OR height < min_dim  -> dropped (recorded in dropped_fragments.json)
  * height <= max_height                 -> clean copy to 01_gated_hards/GATED_EVT_NNNN.png
  * height >  max_height                 -> split vertically at the cleanest gutter seam
                                            (minimum row-transition energy + row variance,
                                            scanned in a +/-350px window around each target cut)

Deterministic: same inputs + same Pillow version => byte-identical manifest and PNG outputs
(unsplitted events are verbatim byte copies of the source; splits are PIL re-encodes).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import shutil
import sys

from PIL import Image, ImageChops

MANIFEST_SCHEMA = "gated-manifest/1"
DROPPED_SCHEMA = "dropped-fragments/1"
PLAN_SCHEMA = "chunk-plan/1"
RESULT_SCHEMA = "slice-result/1"

CUT_WINDOW = 350          # +/- px scanned around each target cut height
SCORE_COLS = 160          # band is width-downsampled to <= this many columns for scoring


def pad(n: int, width: int = 4) -> str:
    return str(n).zfill(width)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def read_event_order(hards_dir: str):
    """Canonical event order with defensive real-data matching.

    derived_hard_events.json entries may be plain id strings or objects carrying
    event_id / id / hard_id / hard_event_id plus optional image_path /
    hard_image_rel_chapter / source_file. Each entry is matched against disk files
    case-insensitively (handles .PNG and Windows casing):
      1. exact basename match,
      2. else prefix match  HARD_EVT_NNNN_*  — real files like
         HARD_EVT_0001_ch115_box01.png match a bare HARD_EVT_0001 entry,
      3. else the entry is reported unresolved (never silently gated).
    Each disk file is gated at most once; disk files no entry references are appended
    in sorted order so nothing on disk is ever skipped.
    """
    entries: list[str] = []
    path = os.path.join(hards_dir, "derived_hard_events.json")
    if os.path.isfile(path):
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except Exception:
            data = None
        if isinstance(data, dict):
            data = data.get("events") or data.get("items") or data.get("hards")
        if isinstance(data, list):
            for item in data:
                eid = None
                img = None
                if isinstance(item, str):
                    eid = item
                elif isinstance(item, dict):
                    img = (item.get("image_path") or item.get("hard_image_rel_chapter")
                           or item.get("source_file") or item.get("image") or item.get("file"))
                    eid = (item.get("event_id") or item.get("id") or item.get("hard_id")
                           or item.get("hard_event_id"))
                if isinstance(img, str) and img.strip():
                    entries.append(img.strip())
                elif isinstance(eid, str) and eid.strip():
                    entries.append(eid.strip())

    disk = [f for f in os.listdir(hards_dir) if f.lower().endswith((".webp", ".png", ".jpg", ".jpeg"))]
    disk_by_lower: dict[str, str] = {}
    for f in disk:
        disk_by_lower.setdefault(os.path.splitext(f)[0].lower(), f)

    ordered_files: list[str] = []
    used: set[str] = set()
    unresolved: list[str] = []
    match_counts = {"exact": 0, "prefix": 0, "duplicate_skipped": 0}
    for raw in entries:
        base = os.path.splitext(os.path.basename(raw))[0].lower()
        candidate = None
        mode = None
        if base in disk_by_lower:
            candidate = disk_by_lower[base]
            mode = "exact"
        else:
            prefixed = sorted(
                (f for f in disk
                 if f.lower() not in used
                 and os.path.splitext(f)[0].lower().startswith(base + "_")),
                key=str.lower,
            )
            if prefixed:
                candidate = prefixed[0]
                mode = "prefix"
        if candidate is None:
            unresolved.append(raw)
            continue
        if candidate.lower() in used:
            match_counts["duplicate_skipped"] += 1
            continue
        used.add(candidate.lower())
        ordered_files.append(candidate)
        match_counts[mode] += 1

    leftovers = sorted((f for f in disk if f.lower() not in used), key=str.lower)
    ordered_files.extend(leftovers)
    if entries:
        source = "derived_hard_events.json+disk_leftovers" if leftovers else "derived_hard_events.json"
    else:
        source = "disk_glob"
    return ordered_files, source, unresolved, leftovers, match_counts


TRANSPARENT_COMPOSITE_MODES = ("RGBA", "LA")
INTEGER_WIDE_MODES = ("I", "F", "I;16", "I;16B", "I;16L", "I;16N")


def band_grayscale(src_im: Image.Image, lo: int, hi: int) -> Image.Image:
    """Grayscale band [lo, hi) width-downsampled for scoring (rows preserved 1:1).

    Non-RGB sources are normalized first: alpha is composited onto an opaque white
    backdrop (RGBA / LA / P-with-transparency), and wide integer modes (I;16 / I / F)
    are stretched across the full 0..255 range so artwork is never clipped into a
    blind 0 or 255 wall.
    """
    band = src_im.crop((0, lo, src_im.width, hi))
    if band.mode in TRANSPARENT_COMPOSITE_MODES or (band.mode == "P" and "transparency" in band.info):
        band = band.convert("RGBA")
        backdrop = Image.new("RGBA", band.size, (255, 255, 255, 255))
        band = Image.alpha_composite(backdrop, band)
    if band.mode in INTEGER_WIDE_MODES:
        lo_v, hi_v = band.getextrema()
        floor = int(lo_v)
        span = max(1, int(hi_v) - floor)
        if band.mode != "I":
            band = band.convert("I")  # I;16* -> I is lossless; F truncates (fine for scoring)
        # mode="L" forces EAGER evaluation; the lambda must stay PURE AFFINE because
        # Pillow reduces I/F-mode point functions to scale+offset (a bare bare-lambda
        # with int()/branching returns a lazy ImagePointTransform that explodes).
        band = band.point(lambda v: (v - floor) * 255 / span, mode="L")
        # Some Pillow paths keep mode "I" even with mode="L" requested; values are now
        # 0..255 so this convert is lossless and downstream byte math stays exact.
        band = band.convert("L")
    else:
        band = band.convert("L")
    w, h = band.size
    if w > SCORE_COLS:
        step = math.ceil(w / SCORE_COLS)
        band = band.resize((max(1, w // step), h), Image.BILINEAR)
    return band


def row_transition_energy(band: Image.Image) -> list[int]:
    """per-row r: sum(|px[r] - px[r-1]|), index 0 -> 0. Low in flat gutters."""
    w, h = band.size
    if h < 2:
        return [0] * h
    top = band.crop((0, 0, w, h - 1))
    bot = band.crop((0, 1, w, h))
    diff = ImageChops.difference(top, bot).tobytes()  # row-major, 1 byte per L pixel
    out = [0]
    for r in range(h - 1):
        out.append(sum(diff[r * w:(r + 1) * w]))
    return out


def row_variance(band: Image.Image) -> list[float]:
    """Per-row pixel variance (via 256-bin histogram). Zero on uniform gutter rows."""
    w, h = band.size
    out = []
    for r in range(h):
        hist = band.crop((0, r, w, r + 1)).histogram()
        mean = sum(v * c for v, c in enumerate(hist)) / w
        var = sum(((v - mean) ** 2) * c for v, c in enumerate(hist)) / w
        out.append(var)
    return out


def best_cut_row(src_im: Image.Image, lo: int, hi: int) -> int:
    """Absolute y of the cleanest seam row inside (lo, hi).

    A perfect gutter run (uniform rows, zero transitions) is the ideal seam: prefer the
    CENTER of the longest zero-energy run in the window so the cut sits mid-gutter rather
    than on its noisy edge. Falls back to the strict argmin score when nothing is exactly
    zero (e.g. scan noise), which still picks the flattest row deterministically (first
    minimum wins ties).
    """
    band = band_grayscale(src_im, lo, hi)
    trans = row_transition_energy(band)
    var = row_variance(band)
    bh = band.size[1]

    zero = [False] * bh
    for i in range(1, bh - 1):
        zero[i] = trans[i] <= 0 and trans[i + 1] <= 0 and var[i] <= 0
    best_start = None
    best_len = 0
    i = 1
    while i < bh - 1:
        if zero[i]:
            j = i
            while j < bh - 1 and zero[j]:
                j += 1
            if (j - i) > best_len:
                best_len = j - i
                best_start = i
            i = j
        else:
            i += 1
    if best_start is not None:
        return lo + best_start + best_len // 2

    best_i = 1
    best_score = None
    for i in range(1, bh - 1):
        score = trans[i] + trans[i + 1] + var[i]
        if best_score is None or score < best_score:
            best_score = score
            best_i = i
    return lo + best_i


def split_points(src_im: Image.Image, min_dim: int, max_height: int) -> list[int]:
    """Cut y positions so EVERY part strictly satisfies min_dim <= height <= max_height.

    The search window is clamped to [y0 + min_dim, min(y0 + max_height, h - min_dim)]:
    a cut can never exceed y0 + max_height (no over-tall parts — even a perfect gutter
    beyond the budget is ignored) and never leaves a trailing remainder smaller than
    min_dim (no slivers).
    """
    h = src_im.height
    if max_height < 2 * min_dim:
        raise ValueError(f"max_height {max_height} must be >= 2 * min_dim {2 * min_dim}")
    cuts: list[int] = []
    y0 = 0
    guard = 0
    while h - y0 > max_height:
        guard += 1
        if guard > 100000:
            raise RuntimeError("split loop guard tripped — refusing to slice further")
        target = y0 + max_height
        lo = max(y0 + min_dim, target - CUT_WINDOW)
        hi = min(y0 + max_height, h - min_dim)
        if hi <= lo + 1:
            cuts.append(hi)  # clamped endpoint: both bounds hold by construction
        else:
            cuts.append(best_cut_row(src_im, lo, hi))
        y0 = cuts[-1]
    return cuts


def write_json(path: str, data) -> None:
    """Stage to a sibling tmp file then os.replace: readers never see torn JSON."""
    tmp = path + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            json.dump(data, f, indent=2, ensure_ascii=False)
            f.write("\n")
        os.replace(tmp, path)  # atomic on the same volume (Windows-safe)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="slice_gate", description="Stage 0 deterministic slicer gate")
    ap.add_argument("--series-dir", required=True)
    ap.add_argument("--chapter", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--min-dim", type=int, default=150)
    ap.add_argument("--max-height", type=int, default=4200)
    ap.add_argument("--chunk-size", type=int, default=24)
    args = ap.parse_args(argv)

    if args.min_dim < 1 or args.max_height < 1:
        print("slice_gate: --min-dim and --max-height must be >= 1", file=sys.stderr)
        return 2
    if args.chunk_size < 1:
        print("slice_gate: --chunk-size must be >= 1", file=sys.stderr)
        return 2

    hards_dir = os.path.join(os.path.abspath(args.series_dir), args.chapter, "01_derived_hards")
    if not os.path.isdir(hards_dir):
        print(f"slice_gate: missing hards dir: {hards_dir}", file=sys.stderr)
        return 2

    out_ch = os.path.join(os.path.abspath(args.out_dir), "chapters", args.chapter)
    gated_dir = os.path.join(out_ch, "01_gated_hards")
    plans_dir = os.path.join(out_ch, "chunks")
    chunks_out = os.path.join(out_ch, "chunks_out")
    # Fresh deterministic regeneration: stale gates/plans/indexing from previous runs are invalid.
    for d in (gated_dir, plans_dir, chunks_out):
        if os.path.isdir(d):
            shutil.rmtree(d)
        os.makedirs(d, exist_ok=True)

    ordered_files, ordering_source, unresolved_ids, leftovers, match_counts = read_event_order(hards_dir)
    png_ids = [f for f in ordered_files if os.path.isfile(os.path.join(hards_dir, f))]

    dropped = []
    events = []
    split_source_count = 0
    seq = 0

    for fname in png_ids:
        src = os.path.join(hards_dir, fname)
        hard_id = os.path.splitext(fname)[0]
        with Image.open(src) as im:
            w, h = im.size
            if w < args.min_dim or h < args.min_dim:
                reasons = []
                if w < args.min_dim:
                    reasons.append(f"width {w}px < min_dim {args.min_dim}px")
                if h < args.min_dim:
                    reasons.append(f"height {h}px < min_dim {args.min_dim}px")
                dropped.append({
                    "source_hard_id": hard_id,
                    "source_file": os.path.basename(src),
                    "width_px": w,
                    "height_px": h,
                    "reason": "; ".join(reasons),
                })
                continue

            if h <= args.max_height:
                spans = [(0, h)]
            else:
                cut_points = split_points(im, args.min_dim, args.max_height)
                spans = []
                prev = 0
                for c in cut_points:
                    spans.append((prev, c))
                    prev = c
                spans.append((prev, h))
                split_source_count += 1

            part_total = len(spans)
            src_ext = os.path.splitext(src)[1].lower()
            out_ext = ".png" if src_ext == ".png" else ".webp"
            for part_index, (ys, ye) in enumerate(spans, start=1):
                seq += 1
                gid = f"GATED_EVT_{pad(seq)}"
                dest = os.path.join(gated_dir, gid + out_ext)
                if part_total == 1 and src_ext == out_ext:
                    shutil.copyfile(src, dest)  # verbatim bytes — perfect determinism, zero conversion
                elif out_ext == ".webp":
                    crop_im = im if part_total == 1 else im.crop((0, ys, w, ye))
                    if crop_im.mode not in ("RGB", "RGBA"):
                        crop_im = crop_im.convert("RGBA" if "A" in crop_im.getbands() else "RGB")
                    crop_im.save(dest, format="WEBP", lossless=True, quality=75, method=4)
                else:
                    im.crop((0, ys, w, ye)).save(dest, format="PNG")
                events.append({
                    "gated_event_id": gid,
                    "source_hard_id": hard_id,
                    "source_file": os.path.basename(src),
                    "source_width_px": w,
                    "source_height_px": h,
                    "part_index": part_index,
                    "part_total": part_total,
                    "y_start": ys,
                    "y_end": ye,
                    "width_px": w,
                    "height_px": ye - ys,
                    "sha256": sha256_file(dest),
                    "panel_image": f"chapters/{args.chapter}/01_gated_hards/{gid}{out_ext}",
                })

    plan_count = max(1, math.ceil(len(events) / args.chunk_size)) if events else 0
    chunk_plans = []
    if events:
        base, extra = divmod(len(events), plan_count)
        idx = 0
        for i in range(plan_count):
            size = base + (1 if i < extra else 0)
            chunk_events = events[idx:idx + size]
            idx += size
            plan_id = f"plan_{pad(i + 1, 2)}"
            plan_name = f"chunks/{plan_id}.json"
            write_json(
                os.path.join(plans_dir, plan_id + ".json"),
                {
                    "schema": PLAN_SCHEMA,
                    "chapter": args.chapter,
                    "plan_id": plan_id,
                    "chunk_size": args.chunk_size,
                    "chunk_out_path": f"chunks_out/chunk_{pad(i + 1, 2)}.json",
                    "gated_events": chunk_events,
                },
            )
            chunk_plans.append(plan_name)

    write_json(
        os.path.join(out_ch, "dropped_fragments.json"),
        {
            "schema": DROPPED_SCHEMA,
            "chapter": args.chapter,
            "min_dim": args.min_dim,
            "dropped": dropped,
        },
    )
    write_json(
        os.path.join(out_ch, "gated_manifest.json"),
        {
            "schema": MANIFEST_SCHEMA,
            "chapter": args.chapter,
            "min_dim": args.min_dim,
            "max_height": args.max_height,
            "chunk_size": args.chunk_size,
            "ordering_source": ordering_source,
            "entry_match": match_counts,
            "unresolved_source_ids": unresolved_ids,
            "source_count": len(png_ids),
            "gated_count": len(events),
            "dropped_count": len(dropped),
            "split_source_count": split_source_count,
            "chunk_plans": chunk_plans,
            "dropped_file": "dropped_fragments.json",
            "gated_events": events,
        },
    )
    result = {
        "schema": RESULT_SCHEMA,
        "ok": True,
        "chapter": args.chapter,
        "ordering_source": ordering_source,
        "entry_match": match_counts,
        "source_count": len(png_ids),
        "gated_count": len(events),
        "dropped_count": len(dropped),
        "split_source_count": split_source_count,
        "plan_count": plan_count,
        "unresolved_source_ids": unresolved_ids,
    }
    write_json(os.path.join(out_ch, "slice_result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001 — surface any failure crisply to the Node wrapper
        print(f"slice_gate: {type(exc).__name__}: {exc}", file=sys.stderr)
        sys.exit(1)
