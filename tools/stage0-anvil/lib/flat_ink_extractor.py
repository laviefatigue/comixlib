#!/usr/bin/env python3
"""Stage 0 Anvil — Fixed Flat Albedo, Feature-Color & Adaptive Thin-Line Ink Extractor.

Pure numpy + scipy + Pillow implementation (optional rembg if installed; deterministic
two-color ink-enclosed fallback always available, zero skimage dependency).

Fixes the two critical defects found in contact_ghislain.png (atlas v0):
  1. Small high-contrast feature color preservation (icy-blue eyes, crimson accents):
     Never masks compact high-chroma foreground features as neon-magenta (0.60, 0.0, 0.60)
     and never allows global area-weighted k-means to merge tiny feature hues into body
     clusters. Compact high-contrast hue bands (e.g. icy-blue irises) are detected,
     extracted as dedicated protected_feature swatches with their true CIE Lab medoids,
     and rendered in true color.
  2. Adaptive thin-line ink extraction (jawline, nose bridge, hair strands):
     Combines core G-Pen ink (L* <= 20, C* < 12) with 4-direction 1D dark-valley +
     multi-scale morphological black top-hat thin-stroke detection with hysteresis.
     Captures thin anti-aliased colored ink lines (jawline, nose, eyelids, hair strands)
     without flooding flat shadows.

CLI usage:
  python flat_ink_extractor.py --inputs img1.png img2.png --entity ghislain --out-json manifest.json [--contact-sheet contact.png] [--svg-out schematic.svg] [--no-rembg]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import warnings
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont
from scipy import ndimage as ndi
from scipy.cluster.vq import kmeans2

SEED = 20261217
EXTRACTOR_VERSION = "stage0-anvil-extractor/2.0"

# Core G-Pen ink thresholds (CIE Lab D65)
INK_CORE_L_MAX = 20.0
INK_CORE_C_MAX = 12.0
INK_DEEP_L_MAX = 14.0
INK_DEEP_C_MAX = 20.0

# Adaptive thin-line stroke thresholds
THIN_VALLEY_STRONG = 6.5
THIN_VALLEY_WEAK = 3.8
THIN_REL_VALLEY_STRONG = 0.14
THIN_BH_STRONG = 12.0
THIN_BH_WEAK = 5.5
THIN_INK_L_MAX = 66.0
THIN_INK_C_MAX = 38.0

# Flat albedo & protected feature thresholds
HI_L_MIN = 88.0
K_CROP = 8
K_CANON = 6
MAX_KMEANS_PIX = 60000

# Hue bands for compact high-contrast feature preservation
FEATURE_HUE_BANDS = (
    ("cobalt_blue_feature", 195.0, 306.0, 22.0, 18.0, 94.0),
    ("crimson_accent", 0.0, 48.0, 38.0, 18.0, 72.0),
    ("crimson_accent_wrap", 344.0, 360.0, 38.0, 18.0, 72.0),
    ("emerald_accent", 125.0, 195.0, 30.0, 18.0, 86.0),
    ("amber_gold_accent", 58.0, 112.0, 42.0, 36.0, 92.0),
    ("violet_accent", 306.0, 344.0, 34.0, 18.0, 85.0),
)

MATTE_PARAMS = dict(
    border_frac=0.02,
    min_enclosed_frac=0.0005,
    k_fg=8,
    k_border=8,
    purify_de=6.0,
    fg_cluster_border_share_max=0.10,
    fg_cluster_ratio_min=0.15,
    min_border_share=0.03,
    t_sure=10.0,
    margin=3.0,
    subject_sigma_frac=0.015,
    subject_ink_density=0.06,
    min_hole_frac=0.002,
    min_fg_frac=0.003,
    line_fill_frac=0.012,
)

REMBG_PARAMS = dict(
    alpha_threshold=0.5,
    border_frac=0.02,
    hole_fill_max_frac=0.02,
    degenerate_fg_frac_max=0.003,
    min_fg_frac=0.003,
    min_tiny_hole_frac=0.0008,
    open_radius=1,
    close_radius=2,
    feather_sigma=0.8,
)
REMBG_MODEL_PREFERENCE = ("isnet-anime", "u2net")
_REMBG_SESSIONS: dict[str, Any] = {}
_REMBG_CHECK: dict[str, Any] = {}


# ---------------------------------------------------------------------------
# Color math (exact CIE Lab D65 + CIEDE2000, pure numpy)
# ---------------------------------------------------------------------------
_M_SRGB_TO_XYZ = np.array(
    [
        [0.4124564, 0.3575761, 0.1804375],
        [0.2126729, 0.7151522, 0.0721750],
        [0.0193339, 0.1191920, 0.9503041],
    ],
    dtype=np.float64,
)
_M_XYZ_TO_SRGB = np.linalg.inv(_M_SRGB_TO_XYZ)
_D65 = np.array([0.95047, 1.00000, 1.08883], dtype=np.float64)


def srgb_to_lab(rgb: np.ndarray) -> np.ndarray:
    rgb = np.clip(np.asarray(rgb, dtype=np.float64), 0.0, 1.0)
    lin = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    xyz = lin @ _M_SRGB_TO_XYZ.T
    xyz = xyz / _D65
    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    f = np.where(xyz > eps, np.cbrt(np.maximum(xyz, 0.0)), (kappa * xyz + 16.0) / 116.0)
    L = 116.0 * f[..., 1] - 16.0
    a = 500.0 * (f[..., 0] - f[..., 1])
    b = 200.0 * (f[..., 1] - f[..., 2])
    return np.stack([L, a, b], axis=-1)


def lab_to_rgb01(lab: np.ndarray) -> np.ndarray:
    lab = np.asarray(lab, dtype=np.float64)
    single = lab.ndim == 1
    if single:
        lab = lab[None, :]
    fy = (lab[..., 0] + 16.0) / 116.0
    fx = fy + lab[..., 1] / 500.0
    fz = fy - lab[..., 2] / 200.0
    eps = 216.0 / 24389.0
    kappa = 24389.0 / 27.0
    fx3, fy3, fz3 = fx ** 3, fy ** 3, fz ** 3
    xr = np.where(fx3 > eps, fx3, (116.0 * fx - 16.0) / kappa)
    yr = np.where(lab[..., 0] > kappa * eps, ((lab[..., 0] + 16.0) / 116.0) ** 3, lab[..., 0] / kappa)
    zr = np.where(fz3 > eps, fz3, (116.0 * fz - 16.0) / kappa)
    xyz = np.stack([xr, yr, zr], axis=-1) * _D65
    lin = xyz @ _M_XYZ_TO_SRGB.T
    lin = np.clip(lin, 0.0, 1.0)
    rgb = np.where(lin <= 0.0031308, 12.92 * lin, 1.055 * (np.maximum(lin, 0.0) ** (1.0 / 2.4)) - 0.055)
    rgb = np.clip(rgb, 0.0, 1.0)
    return rgb[0] if single else rgb


def lab_to_hex(lab) -> str:
    rgb = lab_to_rgb01(np.asarray(lab, dtype=np.float64)).reshape(-1)[:3]
    v = np.round(rgb * 255.0).astype(int)
    return "#{:02X}{:02X}{:02X}".format(int(v[0]), int(v[1]), int(v[2]))


def lab_chroma(lab: np.ndarray) -> np.ndarray:
    return np.hypot(lab[..., 1], lab[..., 2])


def lab_hue_deg(lab: np.ndarray) -> np.ndarray:
    return np.degrees(np.arctan2(lab[..., 2], lab[..., 1])) % 360.0


def ciede2000_matrix(lab1: np.ndarray, lab2: np.ndarray) -> np.ndarray:
    """Pairwise CIEDE2000 distance matrix between (N,3) and (M,3) Lab arrays."""
    lab1 = np.asarray(lab1, dtype=np.float64).reshape(-1, 3)
    lab2 = np.asarray(lab2, dtype=np.float64).reshape(-1, 3)
    L1, a1, b1 = lab1[:, 0:1], lab1[:, 1:2], lab1[:, 2:3]
    L2, a2, b2 = lab2[:, 0][None, :], lab2[:, 1][None, :], lab2[:, 2][None, :]

    C1 = np.hypot(a1, b1)
    C2 = np.hypot(a2, b2)
    Cbar = 0.5 * (C1 + C2)
    Cbar7 = Cbar ** 7
    G = 0.5 * (1.0 - np.sqrt(Cbar7 / (Cbar7 + 25.0 ** 7)))
    a1p = (1.0 + G) * a1
    a2p = (1.0 + G) * a2
    C1p = np.hypot(a1p, b1)
    C2p = np.hypot(a2p, b2)
    h1p = np.degrees(np.arctan2(b1, a1p)) % 360.0
    h2p = np.degrees(np.arctan2(b2, a2p)) % 360.0

    dLp = L2 - L1
    dCp = C2p - C1p
    dhp_raw = h2p - h1p
    prod_zero = (C1p * C2p) == 0.0
    dhp = np.where(
        prod_zero,
        0.0,
        np.where(np.abs(dhp_raw) <= 180.0, dhp_raw, np.where(dhp_raw > 180.0, dhp_raw - 360.0, dhp_raw + 360.0)),
    )
    dHp = 2.0 * np.sqrt(C1p * C2p) * np.sin(np.radians(dhp * 0.5))

    Lbarp = 0.5 * (L1 + L2)
    Cbarp = 0.5 * (C1p + C2p)
    hsum = h1p + h2p
    hbarp = np.where(
        prod_zero,
        hsum,
        np.where(
            np.abs(h1p - h2p) <= 180.0,
            0.5 * hsum,
            np.where(hsum < 360.0, 0.5 * (hsum + 360.0), 0.5 * (hsum - 360.0)),
        ),
    )
    T = (
        1.0
        - 0.17 * np.cos(np.radians(hbarp - 30.0))
        + 0.24 * np.cos(np.radians(2.0 * hbarp))
        + 0.32 * np.cos(np.radians(3.0 * hbarp + 6.0))
        - 0.20 * np.cos(np.radians(4.0 * hbarp - 63.0))
    )
    dtheta = 30.0 * np.exp(-(((hbarp - 275.0) / 25.0) ** 2))
    Cbarp7 = Cbarp ** 7
    RC = 2.0 * np.sqrt(Cbarp7 / (Cbarp7 + 25.0 ** 7))
    L50_2 = (Lbarp - 50.0) ** 2
    SL = 1.0 + (0.015 * L50_2) / np.sqrt(20.0 + L50_2)
    SC = 1.0 + 0.045 * Cbarp
    SH = 1.0 + 0.015 * Cbarp * T
    RT = -np.sin(np.radians(2.0 * dtheta)) * RC

    termL = dLp / SL
    termC = dCp / SC
    termH = dHp / SH
    return np.sqrt(np.maximum(0.0, termL ** 2 + termC ** 2 + termH ** 2 + RT * termC * termH))


# ---------------------------------------------------------------------------
# Pure scipy morphological helpers (no skimage needed)
# ---------------------------------------------------------------------------
def disk_footprint(radius: int) -> np.ndarray:
    r = max(1, int(radius))
    yy, xx = np.mgrid[-r : r + 1, -r : r + 1]
    return (xx * xx + yy * yy) <= (r * r)


def remove_small(mask: np.ndarray, min_px: int) -> np.ndarray:
    if min_px <= 1:
        return mask.copy()
    lbl, n = ndi.label(mask)
    if n == 0:
        return mask.copy()
    sizes = np.bincount(lbl.ravel())
    keep = sizes >= min_px
    keep[0] = False
    return keep[lbl]


def binary_closing_disk(mask: np.ndarray, radius: int) -> np.ndarray:
    return ndi.binary_closing(mask, structure=disk_footprint(radius))


def binary_opening_disk(mask: np.ndarray, radius: int) -> np.ndarray:
    return ndi.binary_opening(mask, structure=disk_footprint(radius))


def binary_dilation_disk(mask: np.ndarray, radius: int) -> np.ndarray:
    return ndi.binary_dilation(mask, structure=disk_footprint(radius))


def ridge_skeleton_mask(lines: np.ndarray, edt: np.ndarray) -> np.ndarray:
    """Fast local-maximum ridge centerline approximation on the Euclidean distance transform."""
    if not lines.any():
        return np.zeros_like(lines, dtype=bool)
    loc_max = ndi.maximum_filter(edt, size=3)
    return lines & (edt > 0.0) & (edt >= loc_max - 1e-6)


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _stride_subsample(arr: np.ndarray, cap: int) -> np.ndarray:
    n = len(arr)
    if n <= cap:
        return arr
    idx = np.linspace(0, n - 1, cap).astype(np.int64)
    return arr[idx]


def _seeded_kmeans(data: np.ndarray, k: int, iter_: int = 25):
    data = np.ascontiguousarray(data, dtype=np.float64)
    if len(data) == 0:
        return np.zeros((0, 3), dtype=np.float64), np.zeros(0, dtype=np.int64), np.zeros(0, dtype=np.float64)
    k = int(max(1, min(k, max(1, len(data) // 10))))
    if k == 1 or len(data) < 4:
        med = np.median(data, axis=0, keepdims=True)
        return med, np.zeros(len(data), dtype=np.int64), np.array([float(len(data))], dtype=np.float64)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        centers, labels = kmeans2(data, k, minit="++", seed=SEED, iter=iter_, missing="warn")
    counts = np.bincount(labels, minlength=k).astype(np.float64)
    keep = counts > 0
    if not keep.all():
        remap = np.cumsum(keep) - 1
        centers = centers[keep]
        counts = counts[keep]
        labels = np.where(keep[labels], remap[labels], -1)
    return centers, labels, counts


def load_rgba(path: Path, max_dim: int = 0):
    im = Image.open(path)
    im.load()
    has_alpha = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
    im = im.convert("RGBA")
    if max_dim and max(im.size) > max_dim:
        scale = max_dim / float(max(im.size))
        im = im.resize((max(1, int(round(im.size[0] * scale))), max(1, int(round(im.size[1] * scale)))), Image.LANCZOS)
    arr = np.asarray(im, dtype=np.float32) / 255.0
    alpha = arr[..., 3]
    real_alpha = has_alpha and (alpha.min() < 0.999)
    return arr[..., :3], (alpha if real_alpha else None)


# ---------------------------------------------------------------------------
# Optional rembg availability (never downloads)
# ---------------------------------------------------------------------------
def _md5_file(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def rembg_available() -> dict[str, Any]:
    if _REMBG_CHECK:
        return dict(_REMBG_CHECK)
    info: dict[str, Any] = dict(rembg=False, backend=None, model=None, reason="")
    import importlib.util
    if importlib.util.find_spec("onnxruntime") is None or importlib.util.find_spec("rembg") is None:
        info["reason"] = "rembg or onnxruntime unavailable in this interpreter -> deterministic ink-enclosed matte"
        _REMBG_CHECK.update(info)
        return dict(info)
    try:
        import contextlib
        import io
        import inspect
        import re
        with contextlib.redirect_stdout(io.StringIO()):
            import rembg
        from rembg.session_factory import sessions_class
        for model in REMBG_MODEL_PREFERENCE:
            cls = next((c for c in sessions_class if c.name() == model), None)
            if cls is None:
                continue
            mpath = Path(cls.u2net_home()) / f"{model}.onnx"
            if not mpath.exists():
                continue
            m = re.search(r"md5:([0-9a-f]{32})", inspect.getsource(cls.download_models))
            if m and _md5_file(mpath) != m.group(1):
                continue
            info.update(rembg=True, backend=f"rembg:{model}", model=model, model_path=str(mpath))
            break
    except Exception as exc:
        info["reason"] = f"rembg probe failed: {exc}"
    if not info["rembg"] and not info["reason"]:
        info["reason"] = "no cached verified ONNX model -> deterministic ink-enclosed matte"
    _REMBG_CHECK.update(info)
    return dict(info)


# ---------------------------------------------------------------------------
# BUG FIX #2: Adaptive thin-line + core G-Pen ink extraction
# ---------------------------------------------------------------------------
def _directional_dark_valley(L: np.ndarray, step: int) -> np.ndarray:
    """For each pixel, compute max across 4 orientations of min(L(p+d), L(p-d)) - L(p).
    Strongly positive on thin dark lines (jawline, nose, hair strands), ~0 on flat shadows & step edges."""
    d = max(1, int(step))
    p = np.pad(L, d, mode="edge")
    H, W = L.shape
    c = p[d : d + H, d : d + W]
    # 0 deg (horizontal neighbors -> detects vertical strokes)
    v0 = np.minimum(p[d : d + H, 0:W], p[d : d + H, 2 * d : 2 * d + W]) - c
    # 90 deg (vertical neighbors -> detects horizontal strokes)
    v90 = np.minimum(p[0:H, d : d + W], p[2 * d : 2 * d + H, d : d + W]) - c
    # 45 deg
    v45 = np.minimum(p[0:H, 0:W], p[2 * d : 2 * d + H, 2 * d : 2 * d + W]) - c
    # 135 deg
    v135 = np.minimum(p[0:H, 2 * d : 2 * d + W], p[2 * d : 2 * d + H, 0:W]) - c
    return np.maximum(np.maximum(v0, v90), np.maximum(v45, v135))


def extract_ink_masks(lab: np.ndarray) -> dict[str, np.ndarray]:
    """Extract BOTH core G-Pen ink AND adaptive thin-line colored/anti-aliased strokes.

    Preserves thin jawline, nose bridge, eyelid crease, and hair strand lines while
    avoiding flat-shadow flooding and excluding panel border frames.
    """
    L = lab[..., 0]
    C = lab_chroma(lab)
    H, W = L.shape

    # 1. Core G-Pen dark ink (neutral black + very deep tinted ink)
    core = ((L <= INK_CORE_L_MAX) & (C < INK_CORE_C_MAX)) | ((L <= INK_DEEP_L_MAX) & (C < INK_DEEP_C_MAX))
    core = binary_closing_disk(core, 1)
    core = remove_small(core, 6)

    # 2. Adaptive multi-scale thin-line detection (1D directional dark-valley + morphological black top-hat)
    scale = max(0.75, min(2.2, min(H, W) / 900.0))
    d_fine = max(2, int(round(2.5 * scale)))
    d_med = max(3, int(round(4.5 * scale)))

    valley_fine = _directional_dark_valley(L, d_fine)
    valley_med = _directional_dark_valley(L, d_med)
    valley = np.maximum(valley_fine, 0.90 * valley_med)

    r_fine = max(2, int(round(3.0 * scale)))
    r_med = max(4, int(round(5.0 * scale)))
    bh_fine = ndi.grey_closing(L, footprint=disk_footprint(r_fine)) - L
    bh_med = ndi.grey_closing(L, footprint=disk_footprint(r_med)) - L
    bh = np.maximum(bh_fine, 0.85 * bh_med)

    # Protect high-chroma bright features (e.g. glowing blue iris interior) from false thin-line tagging
    bright_high_chroma = (C >= 36.0) & (L >= 28.0)
    thin_eligible = (L <= THIN_INK_L_MAX) & (C <= THIN_INK_C_MAX) & (~bright_high_chroma)

    # Relative dark-valley catches subtle creases on dark charcoal armor AND faint jawline strokes on bright skin
    rel_valley = valley / np.maximum(L + valley, 18.0)

    thin_strong = thin_eligible & (
        (valley >= THIN_VALLEY_STRONG)
        | ((rel_valley >= THIN_REL_VALLEY_STRONG) & (valley >= 4.2) & (bh >= THIN_BH_WEAK))
        | ((bh >= THIN_BH_STRONG) & (valley >= 3.2) & (L <= 52.0))
    )
    thin_weak = thin_eligible & (valley >= THIN_VALLEY_WEAK) & (bh >= THIN_BH_WEAK)

    # Hysteresis: retain weak thin-line extensions connected to strong thin-line or core ink
    seed = core | thin_strong
    candidate = seed | thin_weak
    lbl_c, n_c = ndi.label(candidate)
    if n_c > 0:
        has_seed = np.zeros(n_c + 1, dtype=bool)
        has_seed[np.unique(lbl_c[seed])] = True
        has_seed[0] = False
        combined = has_seed[lbl_c]
    else:
        combined = seed.copy()

    # Keep small facial strokes (nostrils, lip corners, fine hair tips) while removing 1-4px dust
    combined = remove_small(combined, 5)
    thin_only = combined & ~core

    # Remove ONLY thin panel-border frame lines confined to the outer 2% border band
    # (never delete character armor/capes that span the interior!)
    bt = max(2, int(round(0.02 * min(H, W))))
    border_band = np.zeros((H, W), dtype=bool)
    border_band[:bt, :] = border_band[-bt:, :] = True
    border_band[:, :bt] = border_band[:, -bt:] = True
    lbl, n = ndi.label(combined)
    if n:
        for i, sl in enumerate(ndi.find_objects(lbl)):
            if sl is None:
                continue
            bw_c = sl[1].stop - sl[1].start
            bh_c = sl[0].stop - sl[0].start
            if bw_c > 0.92 * W or bh_c > 0.92 * H:
                comp = lbl == (i + 1)
                # Only treat as a panel frame if >= 75% of its pixels sit on the outer border strip
                if float((comp & border_band).sum()) / max(1, int(comp.sum())) >= 0.75:
                    combined[comp] = False
                    core[comp] = False
                    thin_only[comp] = False

    return dict(ink=combined, core=core, thin=thin_only)


# ---------------------------------------------------------------------------
# Foreground matte (optional rembg + deterministic ink-enclosed fallback)
# ---------------------------------------------------------------------------
def _detect_webtoon_gutters_and_bubbles(lab: np.ndarray, ink_raw: np.ndarray, ink_sealed: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Identify pure-white webtoon gutters (border-connected) and closed white speech bubbles
    so they never pollute foreground mattes, ink maps, or border color statistics."""
    H, W = lab.shape[:2]
    L = lab[..., 0]
    C = lab_chroma(lab)
    pure_white = (L >= 94.5) & (C <= 6.5)

    edge_mask = np.zeros((H, W), dtype=bool)
    edge_mask[0, :] = edge_mask[-1, :] = True
    edge_mask[:, 0] = edge_mask[:, -1] = True

    # 1. Border-connected pure-white webtoon gutters (stopping at sealed ink)
    w_cand = pure_white & (~ink_sealed)
    lbl_w, n_w = ndi.label(w_cand)
    edge_ids = np.unique(lbl_w[edge_mask])
    edge_ids = edge_ids[edge_ids > 0]
    gutter_bg = np.isin(lbl_w, edge_ids)
    if gutter_bg.any():
        gutter_bg = gutter_bg | (binary_dilation_disk(gutter_bg, 1) & pure_white)

    # 2. Closed white speech bubbles (contain dark interior lettering or bleed into gutter)
    bubble_bg = np.zeros((H, W), dtype=bool)
    gutter_dil = binary_dilation_disk(gutter_bg, 4) if gutter_bg.any() else np.zeros((H, W), dtype=bool)
    min_bubble_px = max(500, int(0.004 * H * W))
    rem_w = w_cand & (~gutter_bg)
    lbl_b, n_b = ndi.label(rem_w)
    if n_b:
        sizes_b = np.bincount(lbl_b.ravel(), minlength=n_b + 1)
        big_ids = np.nonzero(sizes_b >= min_bubble_px)[0]
        big_ids = big_ids[big_ids > 0]
        if len(big_ids):
            slices = ndi.find_objects(lbl_b)
            for cid in big_ids:
                sl = slices[cid - 1]
                if sl is None:
                    continue
                comp_sub = lbl_b[sl] == cid
                filled_sub = ndi.binary_fill_holes(comp_sub)
                filled_area = int(filled_sub.sum())
                comp_area = int(comp_sub.sum())
                if filled_area == 0:
                    continue
                white_ratio = comp_area / float(filled_area)
                if white_ratio < 0.58:
                    continue
                interior_ink = int((filled_sub & (~comp_sub) & ink_raw[sl]).sum())
                touches_gutter = bool((comp_sub & gutter_dil[sl]).any())
                if interior_ink >= 18 or (touches_gutter and comp_area >= max(1200, int(0.007 * H * W))):
                    outline = binary_dilation_disk(filled_sub, 2) & (ink_raw[sl] | pure_white[sl])
                    bubble_bg[sl] |= filled_sub | outline

    return gutter_bg, bubble_bg


def foreground_matte(rgb: np.ndarray, lab: np.ndarray, ink_raw: np.ndarray, p: dict = MATTE_PARAMS) -> np.ndarray:
    H, W, _ = rgb.shape
    L = lab[..., 0]
    valid = (L > INK_CORE_L_MAX) & (L < HI_L_MIN)

    def dmin_pts(pts, cs):
        if len(cs) == 0:
            return np.full(len(pts), 1e3, np.float64)
        return np.min(np.stack([np.linalg.norm(pts - c, axis=-1) for c in cs], axis=-1), axis=-1)

    def dmin_img(cs):
        if len(cs) == 0:
            return np.full((H, W), 1e3, np.float64)
        return np.min(np.stack([np.linalg.norm(lab - c, axis=-1) for c in cs], axis=-1), axis=-1)

    ink_sealed = binary_dilation_disk(ink_raw, 1)

    # Step 1: Strip pure-white webtoon gutters & closed white speech bubbles FIRST so they never
    # poison border color clustering or stay stuck inside fg/ink!
    gutter_bg, bubble_bg = _detect_webtoon_gutters_and_bubbles(lab, ink_raw, ink_sealed)
    non_art = gutter_bg | bubble_bg
    art_mask = ~non_art
    if art_mask.mean() < 0.03:
        art_mask = np.ones((H, W), dtype=bool)
        non_art = np.zeros((H, W), dtype=bool)

    def _finish_mask(mask_bool: np.ndarray) -> np.ndarray:
        m = mask_bool & art_mask
        if m.mean() < 0.01:
            m = art_mask.copy()
        return np.clip(ndi.gaussian_filter(m.astype(np.float32), 0.8), 0.0, 1.0)

    # Compute artwork bounding box (inside white gutters) for accurate close-up & border analysis
    ays, axs = np.nonzero(art_mask)
    ay0, ay1 = int(ays.min()), int(ays.max()) + 1
    ax0, ax1 = int(axs.min()), int(axs.max()) + 1
    aH, aW = max(1, ay1 - ay0), max(1, ax1 - ax0)
    at = max(3, int(round(p["border_frac"] * min(aH, aW))))

    art_border = np.zeros((H, W), dtype=bool)
    art_border[ay0 : min(ay1, ay0 + at), ax0:ax1] = True
    art_border[max(ay0, ay1 - at) : ay1, ax0:ax1] = True
    art_border[ay0:ay1, ax0 : min(ax1, ax0 + at)] = True
    art_border[ay0:ay1, max(ax0, ax1 - at) : ax1] = True
    art_border &= art_mask

    art_edge_ink_sides = sum([
        bool(ink_raw[ay0 : min(ay1, ay0 + at * 2), ax0:ax1].mean() > 0.015),
        bool(ink_raw[max(ay0, ay1 - at * 2) : ay1, ax0:ax1].mean() > 0.015),
        bool(ink_raw[ay0:ay1, ax0 : min(ax1, ax0 + at * 2)].mean() > 0.015),
        bool(ink_raw[ay0:ay1, max(ax0, ax1 - at * 2) : ax1].mean() > 0.015),
    ])

    lbl, n = ndi.label((~ink_sealed) & art_mask)
    sizes = np.bincount(lbl.ravel(), minlength=n + 1)
    touches = np.zeros(n + 1, bool)
    touches[np.unique(lbl[art_border | non_art])] = True
    enclosed_ids = np.nonzero((~touches) & (sizes >= p["min_enclosed_frac"] * H * W))[0]
    enclosed_ids = enclosed_ids[enclosed_ids > 0]
    enclosed = np.isin(lbl, enclosed_ids)
    if (enclosed & valid).sum() < 500:
        sigma = max(2.0, p["subject_sigma_frac"] * aH)
        enclosed = (ndi.gaussian_filter(ink_raw.astype(np.float32), sigma) >= p["subject_ink_density"]) & art_mask
    if (enclosed & valid).sum() < 100:
        return _finish_mask(art_mask)

    fpix = _stride_subsample(lab[enclosed & valid].astype(np.float64), MAX_KMEANS_PIX)
    fcenters, _, fcounts = _seeded_kmeans(fpix, p["k_fg"])
    ball = lab[art_border & valid].astype(np.float64)
    if len(ball) < 50 or len(fcenters) == 0:
        return _finish_mask(art_mask)

    D = np.stack([np.linalg.norm(ball - c, axis=-1) for c in fcenters], axis=-1)
    bshare = np.bincount(D.argmin(-1), minlength=len(fcenters)) / max(1, len(ball))
    eshare = fcounts / max(1.0, fcounts.sum())
    drop = (bshare >= p["fg_cluster_border_share_max"]) & (eshare / np.maximum(bshare, 1e-6) < p["fg_cluster_ratio_min"])
    keep = ~drop
    if not keep.any():
        keep[:] = True
    fcenters = fcenters[keep]

    # Subject-bleed guard inside the central artwork region (prevents punching holes through faces/hair!)
    cy0, cy1 = ay0 + int(0.22 * aH), ay0 + int(0.78 * aH)
    cx0, cx1 = ax0 + int(0.22 * aW), ax0 + int(0.78 * aW)
    center_mask = np.zeros((H, W), dtype=bool)
    center_mask[cy0:cy1, cx0:cx1] = True
    center_mask &= art_mask

    bpix = ball[dmin_pts(ball, fcenters) >= p["purify_de"]]
    if len(bpix) < 200:
        if art_edge_ink_sides >= 2:
            return _finish_mask(art_mask)
        bpix = ball
    bcenters, _, bcounts = _seeded_kmeans(_stride_subsample(bpix, MAX_KMEANS_PIX), p["k_border"])
    bf = bcounts / max(1.0, bcounts.sum())
    is_bg = bf >= p["min_border_share"]

    ink_dens = ndi.gaussian_filter(ink_raw.astype(np.float32), sigma=max(4.0, 0.014 * min(aH, aW)))

    center_valid = lab[center_mask & valid].astype(np.float64)
    if len(bcenters) and len(center_valid) >= 100 and art_edge_ink_sides >= 2:
        center_sample = _stride_subsample(center_valid, 15000)
        cd = np.stack([np.linalg.norm(center_sample - c, axis=-1) for c in bcenters], axis=-1)
        c_near = (cd < p["t_sure"]).mean(axis=0)
        is_bg = is_bg & (c_near < 0.10)

    if len(bcenters) and is_bg.any():
        b_valid_mask = art_border & valid
        b_labs = lab[b_valid_mask].astype(np.float64)
        b_inks = ink_dens[b_valid_mask]
        bd = np.stack([np.linalg.norm(b_labs - c, axis=-1) for c in bcenters], axis=-1)
        b_assign = bd.argmin(axis=-1)
        for ci in range(len(bcenters)):
            if not is_bg[ci]:
                continue
            sel = b_assign == ci
            if sel.any() and float(b_inks[sel].mean()) >= 0.18:
                is_bg[ci] = False

    if not is_bg.any():
        return _finish_mask(art_mask)
    bcenters = bcenters[is_bg]

    d_fg, d_bg = dmin_img(fcenters), dmin_img(bcenters)
    sure_fg = art_mask & valid & (d_fg < p["t_sure"]) & (d_fg < d_bg - p["margin"])
    bg_cand = art_mask & valid & (~ink_sealed) & (ink_dens < 0.14) & (d_bg < p["t_sure"]) & (d_bg < d_fg - p["margin"])
    lbl2, _ = ndi.label(bg_cand)
    bl = np.unique(lbl2[art_border])
    bl = bl[bl > 0]
    sure_bg = non_art | np.isin(lbl2, bl)

    holes = bg_cand & (~sure_bg) & (ink_dens < 0.03)
    lbl3, n3 = ndi.label(holes)
    if n3:
        hs = np.bincount(lbl3.ravel())
        big = np.nonzero(hs >= max(p["min_hole_frac"], 0.008) * H * W)[0]
        big = big[big > 0]
        if len(big):
            sure_bg |= np.isin(lbl3, big)

    unknown = ~(sure_fg | sure_bg)
    fg = sure_fg.copy()
    if unknown.any():
        if sure_fg.any() and sure_bg.any():
            dfg = ndi.distance_transform_edt(~sure_fg)
            dbg = ndi.distance_transform_edt(~sure_bg)
            fg[unknown] = dfg[unknown] < dbg[unknown]
        elif sure_fg.any():
            fg[unknown] = True

    fg &= art_mask
    fg = remove_small(fg, int(p["min_fg_frac"] * H * W))
    fg = binary_closing_disk(binary_opening_disk(fg, 1), 2)
    fg = ~remove_small(~fg, int(0.0008 * H * W))
    fg &= art_mask
    if fg.mean() < 0.01:
        return _finish_mask(art_mask)
    return np.clip(ndi.gaussian_filter(fg.astype(np.float32), 0.8), 0.0, 1.0)


def rembg_matte(rgb: np.ndarray, lab: np.ndarray, ink_raw: np.ndarray, model: str, p: dict = REMBG_PARAMS):
    from rembg import new_session, remove
    H, W = rgb.shape[:2]
    if model not in _REMBG_SESSIONS:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            _REMBG_SESSIONS[model] = new_session(model, providers=["CPUExecutionProvider"])
    sess = _REMBG_SESSIONS[model]
    arr = (rgb * 255.0 + 0.5).astype(np.uint8)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        raw = np.asarray(remove(arr, session=sess, only_mask=True), dtype=np.float32) / 255.0
    if raw.shape != (H, W):
        raw = np.asarray(Image.fromarray((raw * 255.0 + 0.5).astype(np.uint8), "L").resize((W, H), Image.LANCZOS), dtype=np.float32) / 255.0
    fg = raw > p["alpha_threshold"]
    if fg.mean() < p["degenerate_fg_frac_max"]:
        return None
    # Close-up guard: fill interior holes enclosed by fg + ink
    lbl, n = ndi.label(~(fg | ink_raw))
    if n > 0:
        sizes = np.bincount(lbl.ravel(), minlength=n + 1)
        t = max(3, int(round(p["border_frac"] * min(H, W))))
        border = np.zeros((H, W), bool)
        border[:t, :] = border[-t:, :] = True
        border[:, :t] = border[:, -t:] = True
        touches = np.zeros(n + 1, bool)
        touches[np.unique(lbl[border])] = True
        fill_ids = (~touches) & (sizes > 0) & (sizes <= int(p["hole_fill_max_frac"] * H * W))
        fg = fg | np.isin(lbl, np.nonzero(fill_ids)[0])
    fg = remove_small(fg, int(p["min_fg_frac"] * H * W))
    fg = binary_closing_disk(binary_opening_disk(fg, p["open_radius"]), p["close_radius"])
    fg = ~remove_small(~fg, int(p["min_tiny_hole_frac"] * H * W))
    return np.clip(ndi.gaussian_filter(fg.astype(np.float32), p["feather_sigma"]), 0.0, 1.0)


# ---------------------------------------------------------------------------
# Ink analysis
# ---------------------------------------------------------------------------
def ink_analysis(lab: np.ndarray, fg: np.ndarray, ink_masks: dict[str, np.ndarray]) -> dict[str, Any]:
    H, W = lab.shape[:2]
    near_fg = binary_dilation_disk(fg, 2)
    ink = ink_masks["ink"] & near_fg
    core = ink_masks["core"] & near_fg
    thin = ink_masks["thin"] & near_fg

    edt = ndi.distance_transform_edt(ink)
    lbl, n = ndi.label(ink)
    fill_thr = MATTE_PARAMS["line_fill_frac"] * H
    lines = np.zeros_like(ink)
    fills = np.zeros_like(ink)
    if n:
        maxedt = np.atleast_1d(ndi.maximum(edt, lbl, index=np.arange(1, n + 1)))
        lines = np.isin(lbl, np.nonzero(maxedt <= fill_thr)[0] + 1)
        fills = np.isin(lbl, np.nonzero(maxedt > fill_thr)[0] + 1)
    skel = ridge_skeleton_mask(lines, edt)
    widths = (2.0 * edt[skel] / max(1, H)) if skel.any() else np.zeros(0)
    fg_px = max(1, int(fg.sum()))
    stats: dict[str, Any] = dict(
        ink_fraction_of_fg=round(float(ink.sum()) / fg_px, 5),
        core_ink_fraction_of_fg=round(float(core.sum()) / fg_px, 5),
        thin_line_fraction_of_fg=round(float(thin.sum()) / fg_px, 5),
        line_fraction_of_fg=round(float(lines.sum()) / fg_px, 5),
        black_fill_count=int(len(np.unique(lbl[fills]))) if fills.any() else 0,
        skeleton_px=int(skel.sum()),
    )
    if widths.size:
        q = np.percentile(widths, [25, 50, 75, 90])
        stats.update(
            stroke_w_median_norm=round(float(q[1]), 5),
            stroke_w_p25_norm=round(float(q[0]), 5),
            stroke_w_p75_norm=round(float(q[2]), 5),
            stroke_w_p90_norm=round(float(q[3]), 5),
            stroke_w_iqr_norm=round(float(q[2] - q[0]), 5),
        )
    else:
        stats.update(
            stroke_w_median_norm=None,
            stroke_w_p25_norm=None,
            stroke_w_p75_norm=None,
            stroke_w_p90_norm=None,
            stroke_w_iqr_norm=None,
        )
    return dict(ink=ink, core=core, thin=thin, lines=lines, fills=fills, widths=widths, stats=stats)


# ---------------------------------------------------------------------------
# BUG FIX #1: Small high-contrast feature color preservation (NO magenta merge)
# ---------------------------------------------------------------------------
def auto_role(lab_px) -> str:
    lab_px = np.asarray(lab_px, dtype=np.float64)
    L = float(lab_px[0])
    C = float(math.hypot(lab_px[1], lab_px[2]))
    h = float(lab_hue_deg(lab_px))
    if L < 22 and C < 14:
        return "near_black"
    if C < 9:
        return "charcoal" if L < 36 else "slate_grey"
    if (h <= 45 or h >= 342) and C > 36 and L < 72:
        return "crimson"
    if 40 <= h <= 75 and 12 <= C <= 36 and 45 <= L <= 82:
        return "skin_tan"
    if 70 <= h <= 105 and C > 24 and L > 65:
        return "blond"
    if 45 <= h <= 85 and 10 <= C <= 28 and 26 <= L < 65:
        return "brown"
    if 195 <= h <= 312 and C >= 24 and L >= 16:
        return "icy_blue" if L >= 48 else "cobalt_blue"
    if 125 <= h <= 195 and C >= 26:
        return "emerald"
    return f"misc_L{int(L)}_C{int(C)}"


def compute_dhash64(rgb: np.ndarray) -> str:
    """Deterministic 64-bit perceptual difference hash (8x9 grayscale horizontal gradient)."""
    im = Image.fromarray((np.clip(rgb, 0, 1) * 255.0 + 0.5).astype(np.uint8), "RGB").convert("L").resize((9, 8), Image.BILINEAR)
    arr = np.asarray(im, dtype=np.int16)
    bits = (arr[:, 1:] > arr[:, :-1]).flatten()
    val = 0
    for b in bits:
        val = (val << 1) | int(b)
    return f"{val:016x}"


def detect_visual_watermarks(rgb: np.ndarray) -> list[dict[str, Any]]:
    """Detect corner scanlation watermark banners (e.g. purple/violet ASURASCANS.COM pill with white text)."""
    H, W = rgb.shape[:2]
    if W < 200 or H < 150:
        return []
    ch = min(140, max(70, int(H * 0.12)))
    cw = min(400, max(200, int(W * 0.48)))
    corners = {
        "bottom_left": rgb[H - ch : H, 0:cw],
        "bottom_right": rgb[H - ch : H, W - cw : W],
        "top_left": rgb[0:ch, 0:cw],
        "top_right": rgb[0:ch, W - cw : W],
    }
    hits: list[dict[str, Any]] = []
    for cname, patch in corners.items():
        lab = srgb_to_lab(patch)
        L, a, b = lab[..., 0], lab[..., 1], lab[..., 2]
        C = np.hypot(a, b)
        Hdeg = np.degrees(np.arctan2(b, a)) % 360.0
        purple = (Hdeg >= 295.0) & (Hdeg <= 336.0) & (C >= 35.0) & (L >= 14.0) & (L <= 58.0)
        if int(purple.sum()) < 1800:
            continue
        closed = ndi.binary_closing(purple, structure=np.ones((7, 13)))
        lbl, n = ndi.label(closed)
        for cid in range(1, n + 1):
            comp = lbl == cid
            area = int(comp.sum())
            if area < 2400:
                continue
            ys, xs = np.where(comp)
            y0, y1, x0, x1 = int(ys.min()), int(ys.max()) + 1, int(xs.min()), int(xs.max()) + 1
            bh, bw = y1 - y0, x1 - x0
            aspect = bw / max(1, bh)
            if bw < 140 or bh < 20 or bh > 75 or aspect < 3.0 or aspect > 12.0:
                continue
            box_purple = float(purple[y0:y1, x0:x1].mean())
            box_L = L[y0:y1, x0:x1]
            box_C = C[y0:y1, x0:x1]
            white = (box_L >= 68.0) & (box_C <= 24.0)
            box_white = float(white.mean())
            mid = white[max(0, bh // 5) : max(1, bh - bh // 5), :]
            transitions = float(np.abs(np.diff(mid.astype(np.int8), axis=1)).sum()) / max(1, mid.shape[0])
            if box_purple >= 0.45 and box_white >= 0.05 and transitions >= 10.0:
                hits.append(
                    dict(
                        label="visual_scanlation_banner",
                        corner=cname,
                        bbox=[x0, y0, bw, bh],
                        purple_ratio=round(box_purple, 3),
                        white_ratio=round(box_white, 3),
                        text_transitions=round(transitions, 1),
                    )
                )
    return hits


def extract_protected_features(
    lab: np.ndarray,
    fg: np.ndarray,
    ink: np.ndarray,
    blown: np.ndarray,
    entity_kind: str = "sprite",
) -> tuple[np.ndarray, list[dict[str, Any]]]:
    """Detect compact small high-contrast feature colors (icy-blue eyes on sprites,
    glints/gems on props, crimson accents) with component compactness filtering and
    zero neon-magenta substitution."""
    H, W = fg.shape
    L = lab[..., 0]
    C = lab_chroma(lab)
    h = lab_hue_deg(lab)
    pool = fg & (~ink) & (~blown)
    fg_px = max(1, int(pool.sum()))
    # Scale thresholds proportionally to foreground area (m4: preserves irises in WS frames!)
    min_comp_px = max(5, min(14, int(round(0.00005 * fg_px))))
    min_feature_px = max(10, min(40, int(round(0.00018 * fg_px))))
    max_comp_px = max(400, int(round(0.055 * fg_px)))

    fg_ys, fg_xs = np.nonzero(fg)
    fg_y0 = int(fg_ys.min()) if len(fg_ys) else 0
    fg_y1 = int(fg_ys.max()) if len(fg_ys) else H - 1
    fg_h = max(1, fg_y1 - fg_y0 + 1)

    band_masks: dict[str, np.ndarray] = {}
    for name, h0, h1, c_min, l_min, l_max in FEATURE_HUE_BANDS:
        canonical = "crimson_accent" if name == "crimson_accent_wrap" else name
        m = pool & (h >= h0) & (h < h1) & (C >= c_min) & (L >= l_min) & (L <= l_max)
        if canonical == "cobalt_blue_feature":
            m &= (lab[..., 2] <= -16.0)
        if canonical in band_masks:
            band_masks[canonical] |= m
        else:
            band_masks[canonical] = m

    protected_mask = np.zeros((H, W), dtype=bool)
    features: list[dict[str, Any]] = []

    for raw_name, mask in band_masks.items():
        lbl, n = ndi.label(mask)
        if n == 0:
            continue
        clean = np.zeros_like(mask)
        eye_like_px = 0
        for cid in range(1, n + 1):
            comp = lbl == cid
            area = int(comp.sum())
            if area < min_comp_px or area > max_comp_px:
                continue
            ys, xs = np.nonzero(comp)
            bh = int(ys.max() - ys.min() + 1)
            bw = int(xs.max() - xs.min() + 1)
            # Reject full-width edge banners or hairline border streaks
            if bw > int(W * 0.72) and (bw / max(1, bh)) > 5.0:
                continue
            solidity = area / float(max(1, bw * bh))
            if solidity < 0.24:
                continue
            clean |= comp
            # Check face/eye region prior for sprites (upper 70% of fg bbox, eye-like aspect)
            cy_rel = (float(ys.mean()) - fg_y0) / fg_h
            aspect = bw / float(max(1, bh))
            if raw_name == "cobalt_blue_feature" and entity_kind == "sprite":
                if 0.08 <= cy_rel <= 0.70 and 0.30 <= aspect <= 5.5 and solidity >= 0.30:
                    eye_like_px += area

        px_count = int(clean.sum())
        share = px_count / fg_px
        if px_count < min_feature_px or share > 0.12:
            continue

        pts = lab[clean].astype(np.float64)
        # Never emit *_eye roles for kind=prop! Only emit icy_blue_eye on sprites when eye-region prior
        # AND true cool icy-blue chromaticity (L_p75 >= 42, median a* <= 6) both hit.
        if raw_name == "cobalt_blue_feature":
            if entity_kind == "prop":
                name = "cobalt_blue_glint"
            elif entity_kind == "plate":
                name = "azure_plate_accent"
            elif (
                entity_kind == "sprite"
                and eye_like_px >= max(min_feature_px, 40)
                and float(np.percentile(pts[:, 0], 75)) >= 42.0
            ):
                name = "icy_blue_eye"
            else:
                name = "cobalt_blue_feature"
        else:
            name = raw_name
        l_p10, l_p90 = np.percentile(pts[:, 0], [10, 90])
        l_span = float(l_p90 - l_p10)
        sub_clusters: list[dict[str, Any]] = []
        if l_span >= 16.0 and px_count >= 60:
            l_mid = float(0.5 * (l_p10 + l_p90))
            for suffix, sel in (("bright", pts[:, 0] >= l_mid), ("deep", pts[:, 0] < l_mid)):
                if sel.sum() < 8:
                    continue
                sub_pts = pts[sel]
                center = np.median(sub_pts, axis=0)
                med = sub_pts[np.argmin(np.linalg.norm(sub_pts - center, axis=-1))]
                sub_clusters.append(
                    dict(
                        lab=[round(float(x), 3) for x in med],
                        hex=lab_to_hex(med),
                        share=round(float(sel.sum()) / fg_px, 5),
                        pixels=int(sel.sum()),
                        role=f"{name}_{suffix}",
                        protected_feature=True,
                        feature_group=name,
                    )
                )
        if not sub_clusters:
            center = np.median(pts, axis=0)
            med = pts[np.argmin(np.linalg.norm(pts - center, axis=-1))]
            sub_clusters.append(
                dict(
                    lab=[round(float(x), 3) for x in med],
                    hex=lab_to_hex(med),
                    share=round(float(px_count) / fg_px, 5),
                    pixels=px_count,
                    role=name,
                    protected_feature=True,
                    feature_group=name,
                )
            )
        protected_mask |= clean
        features.append(dict(name=name, mask=clean, pixels=px_count, share=round(share, 5), sub_clusters=sub_clusters))

    return protected_mask, features


def analyze_image(rgb: np.ndarray, png_alpha=None, use_rembg: bool = True, entity_kind: str = "sprite") -> dict[str, Any]:
    H, W = rgb.shape[:2]
    lab = srgb_to_lab(rgb)
    ink_masks = extract_ink_masks(lab)
    rb = rembg_available() if use_rembg else dict(rembg=False, backend=None)
    method = None
    alpha = None
    if png_alpha is not None:
        alpha, method = png_alpha, "png_alpha"
    elif rb.get("rembg") and rb.get("model"):
        alpha = rembg_matte(rgb, lab, ink_masks["core"], rb["model"])
        if alpha is not None:
            method = rb["backend"]
    if alpha is None:
        if entity_kind == "plate":
            # For environment/set plates, preserve the full painted backdrop & sky; strip only white gutters & speech bubbles!
            ink_sealed = binary_dilation_disk(ink_masks["core"], 1)
            gutter_bg, bubble_bg = _detect_webtoon_gutters_and_bubbles(lab, ink_masks["core"], ink_sealed)
            art_mask = ~(gutter_bg | bubble_bg)
            if art_mask.mean() < 0.03:
                art_mask = np.ones((H, W), dtype=bool)
            alpha = np.clip(ndi.gaussian_filter(art_mask.astype(np.float32), 0.8), 0.0, 1.0)
            method = "plate_art_mask_gutter_bubble_strip"
        else:
            alpha = foreground_matte(rgb, lab, ink_masks["core"])
            method = "fallback_two_model_ink_enclosed_v2"

    fg = alpha > 0.5
    ink = ink_analysis(lab, fg, ink_masks)
    blown = (lab[..., 0] >= HI_L_MIN) & fg & (~ink["ink"])

    # Bug Fix #1: Extract protected high-contrast feature colors BEFORE body k-means
    protected_mask, protected_features = extract_protected_features(lab, fg, ink["ink"], blown, entity_kind=entity_kind)
    body_elig = fg & (~ink["ink"]) & (~blown) & (~protected_mask)
    fg_flat_total = max(1, int((fg & (~ink["ink"]) & (~blown)).sum()))

    pix = lab[body_elig].astype(np.float64)
    if len(pix) >= 20:
        sample = _stride_subsample(pix, MAX_KMEANS_PIX)
        centers, _, _ = _seeded_kmeans(sample, K_CROP)
        d = np.stack([np.linalg.norm(pix - c, axis=-1) for c in centers], axis=-1)
        labels = d.argmin(axis=-1)
        body_medoids = []
        body_weights = []
        for i in range(len(centers)):
            sel = labels == i
            if sel.any():
                med = pix[sel][np.argmin(np.linalg.norm(pix[sel] - centers[i], axis=-1))]
                body_medoids.append(med)
                body_weights.append(float(sel.sum()) / fg_flat_total)
            else:
                body_medoids.append(centers[i])
                body_weights.append(0.0)
        body_medoids_arr = np.array(body_medoids, dtype=np.float64)
        body_weights_arr = np.array(body_weights, dtype=np.float64)
    else:
        body_medoids_arr = np.zeros((0, 3), dtype=np.float64)
        body_weights_arr = np.zeros(0, dtype=np.float64)
        labels = np.zeros(0, dtype=np.int64)

    # Build quantized flat image (ZERO magenta substitution!)
    q = lab.astype(np.float64).copy()
    if len(body_medoids_arr):
        q[body_elig] = body_medoids_arr[labels]
    # Assign each protected feature pixel to its nearest protected sub-medoid (true color!)
    feature_swatches: list[dict[str, Any]] = []
    for feat in protected_features:
        f_meds = np.array([sc["lab"] for sc in feat["sub_clusters"]], dtype=np.float64)
        f_pts = lab[feat["mask"]].astype(np.float64)
        fd = np.stack([np.linalg.norm(f_pts - m, axis=-1) for m in f_meds], axis=-1)
        q[feat["mask"]] = f_meds[fd.argmin(axis=-1)]
        feature_swatches.extend(feat["sub_clusters"])

    flat_rgb = lab_to_rgb01(q)
    flat_rgb[~fg] = (0.10, 0.10, 0.11)
    flat_rgb[ink["ink"] & fg] = (0.03, 0.03, 0.03)
    flat_rgb[blown] = (0.95, 0.95, 0.95)

    # Assemble combined swatches: dominant body swatches + protected feature swatches
    swatches: list[dict[str, Any]] = []
    for med, wgt in zip(body_medoids_arr, body_weights_arr):
        if wgt <= 0.0:
            continue
        swatches.append(
            dict(
                lab=[round(float(x), 3) for x in med],
                hex=lab_to_hex(med),
                weight=round(float(wgt), 5),
                role=auto_role(med),
                protected_feature=False,
            )
        )
    swatches.sort(key=lambda s: -s["weight"])
    for fs in sorted(feature_swatches, key=lambda s: -s["share"]):
        swatches.append(
            dict(
                lab=fs["lab"],
                hex=fs["hex"],
                weight=fs["share"],
                role=fs["role"],
                protected_feature=True,
                feature_group=fs["feature_group"],
            )
        )

    # M1: Measure actual neon-magenta substitution: literal legacy placeholder (0.60,0,0.60)
    # (DE00 < 3.0) replacing a genuinely non-magenta source pixel (DE00 >= 20.0), so natural
    # quantization of real crimson/violet aura pixels does not false-positive.
    legacy_magenta_lab = srgb_to_lab(np.array([[[0.60, 0.0, 0.60]]], dtype=np.float64)).reshape(1, 3)
    flat_lab_fg = srgb_to_lab(flat_rgb[fg].astype(np.float64)) if fg.any() else np.zeros((0, 3))
    if len(flat_lab_fg):
        src_lab_fg = lab[fg].astype(np.float64)
        de_flat_mag = ciede2000_matrix(flat_lab_fg, legacy_magenta_lab).reshape(-1)
        de_src_mag = ciede2000_matrix(src_lab_fg, legacy_magenta_lab).reshape(-1)
        measured_magenta_sub = int(np.sum((de_flat_mag < 3.0) & (de_src_mag >= 20.0)))
    else:
        measured_magenta_sub = 0

    mask_info = dict(
        fg_px=int(fg.sum()),
        ink_px=int((ink["ink"] & fg).sum()),
        core_ink_px=int((ink["core"] & fg).sum()),
        thin_ink_px=int((ink["thin"] & fg).sum()),
        blown_px=int(blown.sum()),
        protected_feature_px=int(protected_mask.sum()),
        body_eligible_px=int(body_elig.sum()),
        magenta_substituted_px=measured_magenta_sub,
    )

    return dict(
        H=H,
        W=W,
        lab=lab,
        alpha=alpha,
        fg=fg,
        method=method,
        ink=ink,
        blown=blown,
        protected_mask=protected_mask,
        protected_features=protected_features,
        body_elig=body_elig,
        body_medoids=body_medoids_arr,
        body_weights=body_weights_arr,
        flat_rgb=flat_rgb,
        swatches=swatches,
        feature_swatches=feature_swatches,
        mask_info=mask_info,
    )


# ---------------------------------------------------------------------------
# Diagnostic contact sheet & prop silhouette SVG schematic
# ---------------------------------------------------------------------------
def _font(size: int):
    for name in ("arial.ttf", "segoeui.ttf", "DejaVuSans.ttf"):
        try:
            return ImageFont.truetype(name, size)
        except Exception:
            continue
    return ImageFont.load_default()


def _to_pil(rgb01: np.ndarray) -> Image.Image:
    return Image.fromarray((np.clip(rgb01, 0, 1) * 255.0 + 0.5).astype(np.uint8), "RGB")


def _fit_cell(im: Image.Image, cell_h: int, max_w: int = 360) -> Image.Image:
    w, h = im.size
    s = min(cell_h / max(1, h), max_w / max(1, w))
    return im.resize((max(1, int(round(w * s))), max(1, int(round(h * s)))), Image.LANCZOS)


def _checkerboard(w: int, h: int, sq: int = 12) -> Image.Image:
    yy, xx = np.mgrid[0:h, 0:w]
    c = (((yy // sq) + (xx // sq)) % 2).astype(np.float32) * 0.18 + 0.72
    return Image.fromarray((np.stack([c] * 3, axis=-1) * 255).astype(np.uint8), "RGB")


def build_contact_sheet(entity_label: str, rows: list[dict[str, Any]], out_path: Path, cell_h: int = 400) -> Path:
    margin, header, col_titles, strip_h, legend_h, info_h = 14, 54, 30, 34, 42, 22
    f_title, f_col, f_small = _font(20), _font(14), _font(12)
    cell_w = 270
    col_x = [margin + i * (cell_w + margin) for i in range(4)]
    W = col_x[-1] + cell_w + margin
    row_h = cell_h + strip_h + legend_h + info_h + margin
    H = header + col_titles + row_h * len(rows) + margin
    sheet = Image.new("RGB", (W, H), (18, 18, 22))
    d = ImageDraw.Draw(sheet)
    d.text((margin, 14), f"{entity_label} - Stage 0 Anvil Extractor v2 (preserved features + adaptive thin ink)", font=f_title, fill=(238, 238, 242))
    titles = ["[1] Real artist crop", "[2] Foreground matte", "[3] Core + thin-line ink", "[4] Flat albedo + features"]
    for x, t_ in zip(col_x, titles):
        d.text((x, header), t_, font=f_col, fill=(204, 204, 210))

    y = header + col_titles
    for r in rows:
        for key, x in zip(("real", "matte", "ink", "flat"), col_x):
            thumb = _fit_cell(r[key], cell_h, max_w=cell_w)
            ox = x + (cell_w - thumb.size[0]) // 2
            oy = y + (cell_h - thumb.size[1]) // 2
            sheet.paste(thumb, (ox, oy))
            d.text((x + 4, y + 4), r["name"][:34], font=f_small, fill=(255, 255, 255), stroke_width=2, stroke_fill=(0, 0, 0))

        # Swatch bar: body swatches + protected feature badges
        sx, strip_y, strip_w = col_x[3], y + cell_h + 2, cell_w
        body_sw = [s for s in r["swatches"] if not s.get("protected_feature")][:6]
        feat_sw = [s for s in r["swatches"] if s.get("protected_feature")][:6]
        feat_reserve = min(int(strip_w * 0.48), len(feat_sw) * 20 + (4 if feat_sw else 0))
        body_w = max(40, strip_w - feat_reserve)
        cx = sx
        total_bw = sum(s["weight"] for s in body_sw) or 1.0
        for s in body_sw:
            ww = max(8, int(round(body_w * (s["weight"] / total_bw))))
            x1 = min(sx + body_w, cx + ww - 2)
            if x1 <= cx:
                break
            hexs = s["hex"]
            d.rectangle([cx, strip_y, x1, strip_y + strip_h - 2],
                        fill=tuple(int(hexs[i : i + 2], 16) for i in (1, 3, 5)))
            cx += ww
        fx = sx + body_w + 4
        for s in feat_sw:
            x1 = min(sx + strip_w, fx + 18)
            if x1 <= fx:
                break
            hexs = s["hex"]
            d.rectangle([fx, strip_y, x1, strip_y + strip_h - 2],
                        fill=tuple(int(hexs[i : i + 2], 16) for i in (1, 3, 5)), outline=(255, 255, 255), width=1)
            fx += 20

        leg_parts = [f"{s['hex']} {s['role']}" for s in (feat_sw[:2] + body_sw[:2])]
        line1 = " | ".join(leg_parts[:2])[:64]
        line2 = " | ".join(leg_parts[2:4])[:64]
        d.text((sx, strip_y + strip_h + 2), line1, font=f_small, fill=(208, 208, 214))
        if line2:
            d.text((sx, strip_y + strip_h + 17), line2, font=f_small, fill=(175, 178, 188))
        mi = r["mask_info"]
        ist = r["ink_stats"]
        d.text((col_x[0], y + cell_h + 4), f"fg {r['fg_frac']*100:.1f}% ({r['matte_method'][:22]})", font=f_small, fill=(175, 175, 185))
        d.text((col_x[1], y + cell_h + 4), f"feat_px {mi['protected_feature_px']:,}  magenta {mi['magenta_substituted_px']}", font=f_small, fill=(175, 215, 235))
        d.text((col_x[2], y + cell_h + 4), f"ink {ist['ink_fraction_of_fg']*100:.1f}% (thin +{ist['thin_line_fraction_of_fg']*100:.1f}%)", font=f_small, fill=(175, 225, 185))
        y += row_h

    out_path.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(out_path, optimize=False)
    return out_path


def write_silhouette_svg(unit_id: str, title: str, best_analysis: dict[str, Any], canonical_swatches: list[dict[str, Any]], out_path: Path, source_label: str = "", quality_status: str = "CLEAN") -> Path:
    """Emit a deterministic orthographic silhouette + palette schematic SVG for DUP v2 props/sprites."""
    fg = best_analysis["fg"]
    H, W = fg.shape
    # Sample silhouette bounding box & horizontal width profile at 48 vertical slices
    ys, xs = np.nonzero(fg)
    if len(ys) < 10:
        y0, y1, x0, x1 = 0, H - 1, 0, W - 1
    else:
        y0, y1 = int(ys.min()), int(ys.max())
        x0, x1 = int(xs.min()), int(xs.max())
    bw = max(1, x1 - x0 + 1)
    bh = max(1, y1 - y0 + 1)

    canvas_w, canvas_h = 640, 480
    draw_x, draw_y, draw_w, draw_h = 48, 64, 340, 360
    scale = min(draw_w / bw, draw_h / bh)
    ox = draw_x + (draw_w - bw * scale) * 0.5
    oy = draw_y + (draw_h - bh * scale) * 0.5

    n_slices = 48
    left_pts = []
    right_pts = []
    for i in range(n_slices):
        yy = y0 + int(round((bh - 1) * (i / max(1, n_slices - 1))))
        row = np.nonzero(fg[yy, x0 : x1 + 1])[0]
        if len(row) == 0:
            continue
        lx = ox + float(row[0]) * scale
        rx = ox + float(row[-1]) * scale
        py = oy + float(yy - y0) * scale
        left_pts.append(f"{lx:.1f},{py:.1f}")
        right_pts.append(f"{rx:.1f},{py:.1f}")

    poly_pts = " ".join(left_pts + list(reversed(right_pts)))
    primary_fill = canonical_swatches[0]["hex"] if canonical_swatches else "#3A3B40"

    swatch_svg = []
    sy = 92
    for sw in canonical_swatches[:8]:
        tag = " [FEATURE]" if sw.get("protected_feature") else ""
        swatch_svg.append(
            f'  <rect x="424" y="{sy}" width="26" height="20" rx="3" fill="{sw["hex"]}" stroke="#E2E4EA" stroke-width="1"/>'
            f'<text x="458" y="{sy + 14}" font-family="monospace" font-size="11" fill="#E6E8EE">{sw["hex"]} {sw["role"]}{tag}</text>'
        )
        sy += 28

    esc_title = title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    fg_pct = float(fg.mean()) * 100.0
    status_tag = "" if quality_status == "CLEAN" else f" [DRAFT:{quality_status} fg={fg_pct:.0f}%]"
    sub_fill = "#9AA3B2" if quality_status == "CLEAN" else "#F2B866"
    svg = "\n".join([
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {canvas_w} {canvas_h}" width="{canvas_w}" height="{canvas_h}">',
        f'  <rect width="{canvas_w}" height="{canvas_h}" fill="#14161A"/>',
        f'  <text x="24" y="34" font-family="sans-serif" font-size="18" font-weight="bold" fill="#F2F4F8">{esc_title}{status_tag}</text>',
        f'  <text x="24" y="52" font-family="monospace" font-size="11" fill="{sub_fill}">DUP v2 Silhouette Schematic | {quality_status} | aspect={bw}x{bh}px | fg={fg_pct:.1f}% | src={source_label[:26]}</text>',
        f'  <rect x="{draw_x}" y="{draw_y}" width="{draw_w}" height="{draw_h}" fill="#1D2026" stroke="#343944" stroke-width="1"/>',
        f'  <polygon points="{poly_pts}" fill="{primary_fill}" fill-opacity="0.88" stroke="#E8ECF4" stroke-width="2"/>' if poly_pts else '',
        f'  <text x="424" y="80" font-family="sans-serif" font-size="13" font-weight="bold" fill="#D5DAE3">Canonical Palette &amp; Features</text>',
        *swatch_svg,
        f'  <text x="24" y="{canvas_h - 18}" font-family="monospace" font-size="10" fill="#7D8696">Derived deterministically by {EXTRACTOR_VERSION} (zero prose fabrication)</text>',
        '</svg>',
        '',
    ])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(svg, encoding="utf-8")
    return out_path


# ---------------------------------------------------------------------------
# Batch processing & canonical entity rollup + outlier distance computation
# ---------------------------------------------------------------------------
def _rel_posix(p: Path, base: Path | None) -> str:
    if base is not None:
        try:
            return p.resolve().relative_to(base.resolve()).as_posix()
        except Exception:
            pass
    return p.name


def _silhouette_quality_score(A: dict[str, Any], is_primary: bool, has_watermark: bool, entity_kind: str = "sprite") -> float:
    """Score a crop for orthographic silhouette SVG generation (B2 & R1: props require tight crops; hard-penalize fg > 0.65!)."""
    if has_watermark:
        return -1e6
    H, W = A["H"], A["W"]
    fg_frac = float(A["fg"].mean())
    aspect = max(H / max(1, W), W / max(1, H))
    # For kind=prop, a full scene panel must NEVER beat an actual prop crop as silhouette source
    if entity_kind == "prop":
        score = 600.0 if is_primary else -400.0
    else:
        score = 100.0 if is_primary else 0.0
    if 0.08 <= fg_frac <= 0.65:
        score += 120.0 - abs(fg_frac - 0.38) * 60.0
    else:
        score -= 350.0 + abs(fg_frac - 0.38) * 120.0
    if aspect > 2.5:
        score -= (aspect - 2.5) * 35.0
    score += min(15.0, math.log1p(A["mask_info"]["fg_px"]) * 1.1)
    return score


def _rollup_medoid_features(
    all_feature_swatches: list[dict[str, Any]],
    total_palette_crops: int,
) -> list[dict[str, Any]]:
    """M3 & m3: Cluster feature swatches by group + CIEDE2000 medoid (never invented per-channel median)."""
    by_group: dict[str, list[dict[str, Any]]] = {}
    for fs in all_feature_swatches:
        grp = fs.get("feature_group") or fs.get("role") or "feature"
        by_group.setdefault(grp, []).append(fs)

    canonical_features: list[dict[str, Any]] = []
    denom = max(1, total_palette_crops)
    for grp, items in sorted(by_group.items()):
        labs = np.array([it["lab"] for it in items], dtype=np.float64)
        clusters: list[tuple[str, list[dict[str, Any]]]] = []
        if len(items) >= 2 and float(labs[:, 0].max() - labs[:, 0].min()) >= 18.0:
            l_mid = float(0.5 * (labs[:, 0].max() + labs[:, 0].min()))
            bright = [it for it in items if it["lab"][0] >= l_mid]
            deep = [it for it in items if it["lab"][0] < l_mid]
            if bright and deep:
                clusters.append((f"{grp}_bright", bright))
                clusters.append((f"{grp}_deep", deep))
        if not clusters:
            clusters.append((grp, items))

        for role, cl_items in clusters:
            cl_labs = np.array([it["lab"] for it in cl_items], dtype=np.float64)
            if len(cl_items) == 1:
                med_idx = 0
            else:
                de_mat = ciede2000_matrix(cl_labs, cl_labs)
                med_idx = int(np.argmin(de_mat.sum(axis=1)))
            med_item = cl_items[med_idx]
            med_lab = med_item["lab"]
            unique_crops = sorted({it.get("source_crop", "") for it in cl_items if it.get("source_crop")})
            total_share = sum(float(it["share"]) for it in cl_items) / denom
            canonical_features.append(
                dict(
                    lab=[round(float(x), 3) for x in med_lab],
                    hex=med_item["hex"],
                    share=round(float(total_share), 5),
                    role=role,
                    feature_group=grp,
                    protected_feature=True,
                    crop_hits=len(unique_crops) if unique_crops else len(cl_items),
                    medoid_source_crop=med_item.get("source_crop", ""),
                    source_crops=unique_crops,
                )
            )
    return canonical_features


def process_inputs(
    input_paths: list[Path],
    entity_id: str,
    title: str | None = None,
    use_rembg: bool = True,
    contact_sheet_path: Path | None = None,
    svg_out_path: Path | None = None,
    max_dim: int = 0,
    entity_kind: str = "sprite",
    primary_paths: set[str] | None = None,
    packet_dir: Path | None = None,
    max_sheet_rows: int = 10,
) -> dict[str, Any]:
    primary_resolved = {str(Path(x).resolve()).lower() for x in (primary_paths or set())}
    crops = []
    sheet_rows = []
    primary_body_pts = []
    isolated_primary_count = 0
    fallback_body_pts = []
    primary_feature_swatches: list[dict[str, Any]] = []
    fallback_feature_swatches: list[dict[str, Any]] = []
    primary_crop_names: list[str] = []
    all_clean_crop_names: list[str] = []
    matte_methods_used: set[str] = set()

    best_crop_analysis = None
    best_crop_label = ""
    best_crop_is_primary = False
    best_crop_score = -1e9

    for p in input_paths:
        is_primary = str(p.resolve()).lower() in primary_resolved
        rgb_native, png_alpha_native = load_rgba(p, max_dim=0)
        dhash = compute_dhash64(rgb_native)
        visual_wms = detect_visual_watermarks(rgb_native)
        if max_dim and max(rgb_native.shape[:2]) > max_dim:
            rgb, png_alpha = load_rgba(p, max_dim=max_dim)
        else:
            rgb, png_alpha = rgb_native, png_alpha_native

        A = analyze_image(rgb, png_alpha=png_alpha, use_rembg=use_rembg, entity_kind=entity_kind)
        H, W = A["H"], A["W"]
        fg_frac = round(float(A["fg"].mean()), 4)
        matte_methods_used.add(A["method"])
        rel_file = _rel_posix(p, packet_dir)

        body_pts = A["lab"][A["body_elig"]].astype(np.float64)
        tagged_feats = [dict(fs, source_crop=rel_file) for fs in A["feature_swatches"]]

        if not visual_wms:
            all_clean_crop_names.append(rel_file)
            if len(body_pts):
                fallback_body_pts.append(_stride_subsample(body_pts, 15000))
            fallback_feature_swatches.extend(tagged_feats)
            if is_primary:
                primary_crop_names.append(rel_file)
                if 0.08 <= fg_frac <= 0.65:
                    isolated_primary_count += 1
                    if len(body_pts):
                        primary_body_pts.append(_stride_subsample(body_pts, 15000))
                    primary_feature_swatches.extend(tagged_feats)

        sil_score = _silhouette_quality_score(A, is_primary=is_primary, has_watermark=bool(visual_wms), entity_kind=entity_kind)
        if sil_score > best_crop_score:
            best_crop_score = sil_score
            best_crop_analysis = A
            best_crop_label = rel_file
            best_crop_is_primary = is_primary

        if contact_sheet_path is not None:
            real = _to_pil(rgb)
            cb = _checkerboard(W, H)
            cb.paste(real, (0, 0), Image.fromarray((A["alpha"] * 255.0 + 0.5).astype(np.uint8), "L"))
            ink_img = np.full((H, W, 3), 0.96, np.float32)
            ink_img[A["ink"]["fills"]] = (0.24, 0.24, 0.28)
            ink_img[A["ink"]["core"] & ~A["ink"]["fills"]] = (0.02, 0.02, 0.03)
            ink_img[A["ink"]["thin"] & ~A["ink"]["core"]] = (0.05, 0.14, 0.30)
            ink_img[~A["fg"]] = (1.0, 1.0, 1.0)
            sheet_rows.append(
                dict(
                    name=p.name,
                    real=real,
                    matte=cb,
                    ink=_to_pil(ink_img),
                    flat=_to_pil(A["flat_rgb"]),
                    swatches=A["swatches"],
                    mask_info=A["mask_info"],
                    ink_stats=A["ink"]["stats"],
                    fg_frac=fg_frac,
                    matte_method=A["method"],
                    is_primary=is_primary,
                    feat_px=A["mask_info"]["protected_feature_px"],
                )
            )

        crops.append(
            dict(
                file=rel_file,
                name=p.name,
                is_primary_crop=is_primary,
                width=int(rgb_native.shape[1]),
                height=int(rgb_native.shape[0]),
                sha256=sha256_file(p),
                dhash64=dhash,
                visual_watermarks=visual_wms,
                matte_method=A["method"],
                fg_frac=fg_frac,
                mask_info=A["mask_info"],
                ink_stats=A["ink"]["stats"],
                swatches=A["swatches"],
                feature_swatches=tagged_feats,
            )
        )

    use_primary_palette = isolated_primary_count >= 2 and len(primary_body_pts) >= 2
    chosen_body_pts = primary_body_pts if use_primary_palette else fallback_body_pts
    use_primary_features = use_primary_palette and len(primary_feature_swatches) > 0
    chosen_feat_swatches = primary_feature_swatches if use_primary_features else fallback_feature_swatches
    palette_source_crops = (
        [c["file"] for c in crops if c["is_primary_crop"] and 0.08 <= c["fg_frac"] <= 0.65 and not c["visual_watermarks"]]
        if use_primary_palette
        else all_clean_crop_names
    )
    palette_source_mode = (
        "tight_entity_crops"
        if use_primary_palette
        else ("tight_crop_plus_clean_pov_frames" if len(primary_crop_names) >= 1 else "clean_pov_frames")
    )

    canonical_swatches: list[dict[str, Any]] = []
    if chosen_body_pts:
        pooled = _stride_subsample(np.concatenate(chosen_body_pts, axis=0), MAX_KMEANS_PIX)
        centers, labels, counts = _seeded_kmeans(pooled, K_CANON)
        total = max(1.0, float(counts.sum()))
        for i, c in enumerate(centers):
            sel = labels == i
            med = pooled[sel][np.argmin(np.linalg.norm(pooled[sel] - c, axis=-1))] if sel.any() else c
            canonical_swatches.append(
                dict(
                    lab=[round(float(x), 3) for x in med],
                    hex=lab_to_hex(med),
                    share=round(float(counts[i]) / total, 5),
                    role=auto_role(med),
                    protected_feature=False,
                )
            )
        canonical_swatches.sort(key=lambda s: -s["share"])

    feat_denom = len(primary_crop_names) if use_primary_features else (len(all_clean_crop_names) or len(crops))
    canonical_features = _rollup_medoid_features(chosen_feat_swatches, total_palette_crops=feat_denom)
    combined_canonical = canonical_swatches + canonical_features

    if canonical_swatches:
        canon_lab = np.array([c["lab"] for c in canonical_swatches], dtype=np.float64)
        for crop in crops:
            body_sw = [s for s in crop["swatches"] if not s.get("protected_feature") and s["weight"] >= 0.08]
            if body_sw:
                crop_lab = np.array([s["lab"] for s in body_sw], dtype=np.float64)
                de_min = ciede2000_matrix(crop_lab, canon_lab).min(axis=1)
                weights = np.array([s["weight"] for s in body_sw], dtype=np.float64)
                weighted_de = float(np.sum(de_min * weights) / max(1e-9, weights.sum()))
                crop["palette_drift_de00"] = round(weighted_de, 3)
            else:
                crop["palette_drift_de00"] = 0.0

    sheet_out = None
    if contact_sheet_path is not None and sheet_rows:
        display_rows = sheet_rows
        if max_sheet_rows > 0 and len(sheet_rows) > max_sheet_rows:
            ranked = sorted(
                enumerate(sheet_rows),
                key=lambda iv: (0 if iv[1].get("is_primary") else 1, -int(iv[1].get("feat_px", 0)), iv[0]),
            )
            keep_idx = sorted(i for i, _ in ranked[:max_sheet_rows])
            display_rows = [sheet_rows[i] for i in keep_idx]
        built = build_contact_sheet(title or entity_id, display_rows, contact_sheet_path)
        sheet_out = _rel_posix(built, packet_dir)

    sil_fg_frac = round(float(best_crop_analysis["fg"].mean()), 4) if best_crop_analysis is not None else None
    if sil_fg_frac is None:
        sil_quality_status = "NONE"
    elif entity_kind == "plate":
        sil_quality_status = "CLEAN" if sil_fg_frac >= 0.30 else "DRAFT_LOW_FG"
    elif entity_kind == "prop" and not best_crop_is_primary:
        sil_quality_status = "DRAFT_NO_ENTITY_CROP"
    elif 0.08 <= sil_fg_frac <= 0.65:
        sil_quality_status = "CLEAN"
    elif sil_fg_frac > 0.65:
        sil_quality_status = "DRAFT_HIGH_FG"
    else:
        sil_quality_status = "DRAFT_LOW_FG"

    svg_out = None
    if svg_out_path is not None and best_crop_analysis is not None:
        built_svg = write_silhouette_svg(
            entity_id,
            title or entity_id,
            best_crop_analysis,
            combined_canonical,
            svg_out_path,
            source_label=best_crop_label,
            quality_status=sil_quality_status,
        )
        svg_out = _rel_posix(built_svg, packet_dir)

    return dict(
        schema=EXTRACTOR_VERSION,
        entity_id=entity_id,
        kind=entity_kind,
        title=title or entity_id,
        seed=SEED,
        color_space="CIE Lab D65",
        crop_count=len(crops),
        palette_source_mode=palette_source_mode,
        palette_source_crops=palette_source_crops,
        silhouette_source_crop=best_crop_label,
        silhouette_fg_frac=sil_fg_frac,
        silhouette_quality_status=sil_quality_status,
        matte_methods_used=sorted(matte_methods_used),
        canonical_palette=canonical_swatches,
        protected_features=canonical_features,
        contact_sheet=sheet_out,
        schematic_svg=svg_out,
        crops=crops,
    )


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--entity", default="scan", help="Entity or unit id")
    ap.add_argument("--title", default=None, help="Display title")
    ap.add_argument("--kind", default="sprite", choices=["sprite", "prop", "image", "plate"], help="DUP unit kind")
    ap.add_argument("--inputs", nargs="+", required=True, help="Input image paths")
    ap.add_argument("--primary-inputs", nargs="*", default=[], help="Tight single-entity crop paths prioritized for palette & silhouette")
    ap.add_argument("--packet-dir", default=None, help="Optional DUP packet root for relative POSIX paths")
    ap.add_argument("--out-json", required=True, help="Output JSON manifest path")
    ap.add_argument("--contact-sheet", default=None, help="Optional contact sheet PNG path")
    ap.add_argument("--svg-out", default=None, help="Optional silhouette schematic SVG path")
    ap.add_argument("--no-rembg", action="store_true", help="Force deterministic fallback matte")
    ap.add_argument("--max-dim", type=int, default=0, help="Optional max pixel edge for fast scan passes (0=native)")
    ap.add_argument("--max-sheet-rows", type=int, default=10, help="Max rows rendered in contact-sheet.png (0=all; palette always samples all inputs)")
    ap.add_argument("--scan-watermarks-only", action="store_true", help="Fast Pass 0 mode: scan corner visual watermarks and dhash64 only")
    args = ap.parse_args(argv)

    paths = [Path(p) for p in args.inputs]
    for p in paths:
        if not p.is_file():
            print(f"error: input image not found: {p}", file=sys.stderr)
            return 2

    if args.scan_watermarks_only:
        results = []
        for p in paths:
            rgb, _ = load_rgba(p, max_dim=0)
            results.append(
                dict(
                    file=p.name,
                    sha256=sha256_file(p),
                    dhash64=compute_dhash64(rgb),
                    visual_watermarks=detect_visual_watermarks(rgb),
                )
            )
        out_json = Path(args.out_json)
        out_json.parent.mkdir(parents=True, exist_ok=True)
        out_json.write_text(json.dumps(dict(schema=EXTRACTOR_VERSION, mode="watermark_scan", files=results), indent=2) + "\n", encoding="utf-8")
        return 0

    res = process_inputs(
        paths,
        entity_id=args.entity,
        title=args.title,
        use_rembg=not args.no_rembg,
        contact_sheet_path=Path(args.contact_sheet) if args.contact_sheet else None,
        svg_out_path=Path(args.svg_out) if args.svg_out else None,
        max_dim=args.max_dim,
        entity_kind=args.kind,
        primary_paths=set(args.primary_inputs or []),
        packet_dir=Path(args.packet_dir) if args.packet_dir else None,
        max_sheet_rows=args.max_sheet_rows,
    )
    out_json = Path(args.out_json)
    out_json.parent.mkdir(parents=True, exist_ok=True)
    out_json.write_text(json.dumps(res, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
