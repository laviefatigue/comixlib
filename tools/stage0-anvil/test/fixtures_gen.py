#!/usr/bin/env python3
"""Synthetic PNG fixtures for the stage0-anvil test suite. Deterministic drawing only.

Emits:
  <root>/series/chA/01_derived_hards/
    HARD_EVT_0001.png  800x1100 normal panel
    HARD_EVT_0002.png    90x60   junk micro-fragment (must be DROPPED)
    HARD_EVT_0003.png  640x900  normal panel
    HARD_EVT_0004.png  900x12000 mega-strip with pure-white 19px gutters every 2000 rows
    derived_hard_events.json (canonical order incl. the junk fragment)
  <root>/series/chB/01_derived_hards/
    HARD_EVT_0001.png  700x950 normal panel
    HARD_EVT_0002.png  750x1000 normal panel
  <root>/series/chC/01_derived_hards/
    HARD_EVT_0001.png  900x19022 perf mega-strip (same gutter layout)
"""
from __future__ import annotations

import json
import os
import sys

from PIL import Image, ImageDraw


def draw_panel(path, size, base):
    im = Image.new("RGB", size, base)
    d = ImageDraw.Draw(im)
    w, h = size
    # vertical stripe texture: every row carries horizontal variance (tone shift),
    # so uniform-region rows can never masquerade as gutter seams
    tone = tuple(max(0, min(255, c - 14)) for c in base)
    for x in range(0, w, 30):
        d.rectangle([x, 0, x + 14, h], fill=tone)
    # speech-bubble-like ellipse + caption box + action line, away from all edges
    d.ellipse([40, 60, 300, 220], fill=(250, 244, 214), outline=(25, 25, 25), width=5)
    d.rectangle([w - 300, h - 260, w - 40, h - 120], fill=(64, 64, 96), outline=(20, 20, 20), width=5)
    d.line([60, h - 70, w - 60, h - 50], fill=(15, 15, 15), width=7)
    d.rectangle([w // 2 - 50, h // 2 - 30, w // 2 + 50, h // 2 + 30], fill=(200, 180, 60), outline=(20, 20, 20), width=4)
    im.save(path, format="PNG")


def gen_mega(path, w, h, palette, period=2000):
    """Multi-panel strip: pure-white gutter rows around every multiple of the period.

    Gutters are strictly uniform white rows with uniform white neighbours -> transition
    energy and variance exactly 0, so the slicer must cut inside them (the center of the
    longest zero-energy run in the scanned window).
    """
    im = Image.new("RGB", (w, h), (255, 255, 255))
    d = ImageDraw.Draw(im)
    centers = list(range(period, h, period))
    prev = 10
    spans = []
    for c in centers:
        if c - 10 > prev and c + 10 < h:
            spans.append((prev, c - 10))
            prev = c + 10
    spans.append((prev, h - 10))
    for i, (ys, ye) in enumerate(spans):
        assert ye - ys >= 120, f"fixture panel too small: {ys}..{ye}"
        base = palette[i % len(palette)]
        d.rectangle([0, ys, w, ye], fill=base)
        # stripe texture across the whole panel: every art row gains horizontal variance
        tone = tuple(max(0, min(255, c - 14)) for c in base)
        for x in range(0, w, 30):
            d.rectangle([x, ys, x + 14, ye], fill=tone)
        # shapes keep >=60px clearance from every gutter
        d.ellipse([60, ys + 120, 320, ys + 380], fill=(250, 240, 200), outline=(30, 30, 30), width=6)
        d.rectangle([w - 360, ye - 420, w - 60, ye - 120], fill=(60, 60, 90), outline=(20, 20, 20), width=6)
        d.line([60, ye - 90, w - 60, ye - 60], fill=(20, 20, 20), width=6)
    im.save(path, format="PNG")
    return spans


def gen_rgba(path, w, h):
    """RGBA strip: fully transparent pure gutter rows over an opaque white backdrop.

    Without alpha compositing, a naive convert('L') keeps the garbage RGB channels of
    fully transparent pixels and can paint the seam black.
    """
    im = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(im)
    for x in range(0, w, 30):
        tone = (190, 40, 40, 255) if (x // 30) % 2 == 0 else (150, 30, 30, 255)
        d.rectangle([x, 0, x + 14, 499], fill=tone)
        tone2 = (40, 60, 170, 255) if (x // 30) % 2 == 0 else (30, 45, 140, 255)
        d.rectangle([x, 520, x + 14, h], fill=tone2)
    d.rectangle([0, 500, w, 519], fill=(0, 0, 0, 0))  # fully transparent gutter band
    im.save(path, format="PNG")


def gen_i16(path, w, h):
    """16-bit grayscale strip (mode I;16): 65535 gutters, ~40k/47k striped art.

    Without normalization, convert('L') clips every value above 255 down to 255 and the
    whole panel turns into one blind white wall.
    """
    im = Image.new("I;16", (w, h), 65535)
    d = ImageDraw.Draw(im)
    for ys, ye in ((0, 499), (520, h)):
        for x in range(0, w, 30):
            tone = 40000 if (x // 30) % 2 == 0 else 47000
            d.rectangle([x, ys, x + 14, ye], fill=tone)
    d.rectangle([0, 500, w, 519], fill=65535)
    im.save(path, format="PNG")


def main() -> int:
    root = os.path.abspath(sys.argv[1])

    chA = os.path.join(root, "series", "chA", "01_derived_hards")
    os.makedirs(chA, exist_ok=True)
    draw_panel(os.path.join(chA, "HARD_EVT_0001.png"), (800, 1100), (176, 48, 48))
    Image.new("RGB", (90, 60), (120, 120, 120)).save(os.path.join(chA, "HARD_EVT_0002.png"), format="PNG")
    draw_panel(os.path.join(chA, "HARD_EVT_0003.png"), (640, 900), (52, 96, 170))
    gen_mega(os.path.join(chA, "HARD_EVT_0004.png"), 900, 12000,
             [(60, 140, 70), (150, 90, 20), (90, 60, 150), (170, 40, 110), (40, 150, 150)])
    with open(os.path.join(chA, "derived_hard_events.json"), "w", encoding="utf-8") as f:
        json.dump(["HARD_EVT_0001", "HARD_EVT_0002", "HARD_EVT_0003", "HARD_EVT_0004"], f, indent=2)
        f.write("\n")

    chB = os.path.join(root, "series", "chB", "01_derived_hards")
    os.makedirs(chB, exist_ok=True)
    draw_panel(os.path.join(chB, "HARD_EVT_0001.png"), (700, 950), (110, 130, 60))
    draw_panel(os.path.join(chB, "HARD_EVT_0002.png"), (750, 1000), (140, 70, 30))

    chC = os.path.join(root, "series", "chC", "01_derived_hards")
    os.makedirs(chC, exist_ok=True)
    gen_mega(os.path.join(chC, "HARD_EVT_0001.png"), 900, 19022,
             [(60, 140, 70), (150, 90, 20), (90, 60, 150), (170, 40, 110), (40, 150, 150)])

    # chD: gutters every 1100px -> a perfect gutter sits at 4390..4410, BEYOND the 4200
    # budget. The bounded window must ignore it (no part may exceed max_height).
    chD = os.path.join(root, "series", "chD", "01_derived_hards")
    os.makedirs(chD, exist_ok=True)
    gen_mega(os.path.join(chD, "HARD_EVT_0001.png"), 900, 9000,
             [(60, 140, 70), (150, 90, 20), (90, 60, 150), (170, 40, 110), (40, 150, 150)],
             period=1100)

    # chE: height = max_height + 10 with a tight config (300/150): exercises the clamped
    # degenerate window so no trailing sliver below min_dim can occur.
    chE = os.path.join(root, "series", "chE", "01_derived_hards")
    os.makedirs(chE, exist_ok=True)
    draw_panel(os.path.join(chE, "HARD_EVT_0001.png"), (700, 310), (80, 120, 180))

    # chF / chG: mode-safety fixtures with a pure gutter at rows 500..519
    chF = os.path.join(root, "series", "chF", "01_derived_hards")
    os.makedirs(chF, exist_ok=True)
    gen_rgba(os.path.join(chF, "HARD_EVT_0001.png"), 600, 900)

    chG = os.path.join(root, "series", "chG", "01_derived_hards")
    os.makedirs(chG, exist_ok=True)
    gen_i16(os.path.join(chG, "HARD_EVT_0001.png"), 600, 900)

    # chH: real-data naming — image_path / bare-id / .PNG / prefix matches
    chH = os.path.join(root, "series", "chH", "01_derived_hards")
    os.makedirs(chH, exist_ok=True)
    draw_panel(os.path.join(chH, "HARD_EVT_0001_ch115_box01.png"), (600, 800), (176, 48, 48))
    draw_panel(os.path.join(chH, "HARD_EVT_0002.png"), (600, 820), (52, 96, 170))
    draw_panel(os.path.join(chH, "hard_evt_0003_box02.PNG"), (600, 830), (60, 140, 70))
    draw_panel(os.path.join(chH, "HARD_EVT_0004_extra.png"), (600, 840), (150, 90, 20))
    chh_events = [
        {"event_id": "HARD_EVT_0001", "image_path": "../renders/ch115/HARD_EVT_0001_ch115_box01.png"},
        "HARD_EVT_0002",
        {"hard_id": "HARD_EVT_0003", "source_file": "hard_evt_0003_box02.PNG"},
        {"id": "HARD_EVT_0004"},
    ]
    with open(os.path.join(chH, "derived_hard_events.json"), "w", encoding="utf-8") as f:
        json.dump(chh_events, f, indent=2)
        f.write("\n")

    print("fixtures-ok")
    return 0


if __name__ == "__main__":
    sys.exit(main())
