#!/usr/bin/env python3
"""
Reproducible visual asset generator for the Counterpart site (site/public/).

Generates:
  1. site/public/og-card.png                     (1200x630 social card, real app captures + new positioning)
  2. site/public/made/tuning-peg-guard.webp      (960x720 static CAD design illustration, reduced-motion fallback)
  3. site/public/made/tuning-peg-guard-anim.webp (960x720 short silent looping animation of removable rear cover & TPU pads)
  4. site/public/made/same-request-3-printers.webp (1200x460 personalization diagram: 1 prompt -> 3 printer plans)
  5. site/public/made/snap-rail-section.webp     (960x440 PETG flexure + TPU dovetail cross-section illustration)
  6. site/public/made/latch-scan-repair.webp     (1200x586 scan-to-reinforced-latch CAD illustration)

Requirements: Python 3, Pillow (PIL), and `rsvg-convert` (librsvg).
No Blender, no browsers, no external network calls.
"""

from __future__ import annotations

import argparse
import math
import subprocess
import tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageOps

REPO_ROOT = Path(__file__).resolve().parents[2]
PUBLIC = REPO_ROOT / "site" / "public"
SCREENS = PUBLIC / "screens"
MADE = PUBLIC / "made"

FONT_DISPLAY = "SF Pro Display, -apple-system, Helvetica Neue, Arial, sans-serif"
FONT_TEXT = "SF Pro Text, -apple-system, Helvetica Neue, Arial, sans-serif"
FONT_MONO = "SF Mono, Menlo, Consolas, monospace"


def render_svg_to_image(svg: str, width: int, height: int) -> Image.Image:
    """Rasterize an SVG string to an RGBA Pillow Image via rsvg-convert."""
    with tempfile.NamedTemporaryFile(suffix=".svg", mode="w", encoding="utf-8") as f_in, \
         tempfile.NamedTemporaryFile(suffix=".png") as f_out:
        f_in.write(svg)
        f_in.flush()
        subprocess.run(
            ["rsvg-convert", "-w", str(width), "-h", str(height), f_in.name, "-o", f_out.name],
            check=True,
        )
        return Image.open(f_out.name).convert("RGBA")


def round_corners(im: Image.Image, radius: int) -> Image.Image:
    """Return a copy of `im` with anti-aliased rounded corners."""
    w, h = im.size
    scale = 4
    mask = Image.new("L", (w * scale, h * scale), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, w * scale - 1, h * scale - 1), radius=radius * scale, fill=255)
    mask = mask.resize((w, h), Image.Resampling.LANCZOS)
    out = im.convert("RGBA")
    out.putalpha(mask)
    return out


def paste_card(
    canvas: Image.Image,
    img: Image.Image,
    box: tuple[int, int, int, int],
    radius: int = 16,
    border_rgba: tuple[int, int, int, int] = (255, 255, 255, 36),
    border_width: int = 2,
    shadow_alpha: int = 140,
    shadow_blur: int = 24,
    shadow_offset: tuple[int, int] = (0, 14),
    fit_mode: str = "cover",
) -> None:
    """Composite a real raster screenshot onto `canvas` inside a dark-glass frame."""
    x, y, w, h = box
    if fit_mode == "cover":
        fitted = ImageOps.fit(img.convert("RGB"), (w, h), method=Image.Resampling.LANCZOS)
    else:
        fitted = img.convert("RGBA").resize((w, h), Image.Resampling.LANCZOS)

    rounded = round_corners(fitted, radius)

    # Soft drop shadow
    pad = shadow_blur * 2 + 10
    sh = Image.new("RGBA", (w + pad * 2, h + pad * 2), (0, 0, 0, 0))
    sh_draw = ImageDraw.Draw(sh)
    sh_draw.rounded_rectangle(
        (pad, pad, pad + w, pad + h),
        radius=radius,
        fill=(0, 0, 0, shadow_alpha),
    )
    sh = sh.filter(ImageFilter.GaussianBlur(shadow_blur))
    canvas.alpha_composite(sh, (x - pad + shadow_offset[0], y - pad + shadow_offset[1]))

    # Card image
    canvas.alpha_composite(rounded, (x, y))

    # Crisp glass rim border
    if border_width > 0:
        scale = 2
        rim = Image.new("RGBA", (w * scale, h * scale), (0, 0, 0, 0))
        rdraw = ImageDraw.Draw(rim)
        rdraw.rounded_rectangle(
            (border_width, border_width, w * scale - border_width - 1, h * scale - border_width - 1),
            radius=radius * scale,
            outline=border_rgba,
            width=border_width * scale,
        )
        rim = rim.resize((w, h), Image.Resampling.LANCZOS)
        canvas.alpha_composite(rim, (x, y))


# ---------------------------------------------------------------------------
# 1. Social / Open Graph card: site/public/og-card.png (1200x630)
# ---------------------------------------------------------------------------

def build_og_card() -> Path:
    W, H = 1200, 630

    bg_svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <defs>
    <radialGradient id="glowOrange" cx="14%" cy="16%" r="58%">
      <stop offset="0%" stop-color="#f2622a" stop-opacity="0.24"/>
      <stop offset="55%" stop-color="#f2622a" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#0c0c0e" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glowBlue" cx="86%" cy="84%" r="56%">
      <stop offset="0%" stop-color="#5a94ff" stop-opacity="0.22"/>
      <stop offset="60%" stop-color="#3a7bd5" stop-opacity="0.05"/>
      <stop offset="100%" stop-color="#0c0c0e" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="32" height="32" patternUnits="userSpaceOnUse">
      <path d="M 32 0 L 0 0 0 32" fill="none" stroke="#ffffff" stroke-opacity="0.028" stroke-width="1"/>
    </pattern>
  </defs>

  <rect width="{W}" height="{H}" fill="#0c0c0e"/>
  <rect width="{W}" height="{H}" fill="url(#grid)"/>
  <rect width="{W}" height="{H}" fill="url(#glowOrange)"/>
  <rect width="{W}" height="{H}" fill="url(#glowBlue)"/>

  <!-- Brand wordmark (icon pasted at x=56, y=46, 56x56) -->
  <text x="128" y="85" fill="#f5f5f7" font-family="{FONT_DISPLAY}" font-size="31" font-weight="650" letter-spacing="-0.6">Counterpart</text>

  <!-- Headline -->
  <text x="56" y="196" fill="#f5f5f7" font-family="{FONT_DISPLAY}" font-size="68" font-weight="700" letter-spacing="-2.4">Make the part</text>
  <text x="56" y="266" fill="#ff7a3c" font-family="{FONT_DISPLAY}" font-size="68" font-weight="700" letter-spacing="-2.4">that fits.</text>

  <!-- Differentiator positioning subhead -->
  <text x="56" y="324" fill="#d4d4dc" font-family="{FONT_TEXT}" font-size="23" font-weight="450" letter-spacing="-0.2">Automatically tailored to your printer, tooling,</text>
  <text x="56" y="356" fill="#d4d4dc" font-family="{FONT_TEXT}" font-size="23" font-weight="450" letter-spacing="-0.2">materials, and physics — then sliced and printed.</text>

  <!-- 4-pill engineering strip -->
  <g transform="translate(56, 394)" font-family="{FONT_TEXT}" font-size="15.5" font-weight="600">
    <rect x="0" y="0" width="166" height="34" rx="17" fill="#1c1c21" stroke="#ffffff" stroke-opacity="0.11"/>
    <circle cx="18" cy="17" r="4" fill="#ff7a3c"/>
    <text x="31" y="22.5" fill="#ebebf0">Printer &amp; nozzles</text>

    <rect x="176" y="0" width="150" height="34" rx="17" fill="#1c1c21" stroke="#ffffff" stroke-opacity="0.11"/>
    <circle cx="194" cy="17" r="4" fill="#6ea3ff"/>
    <text x="207" y="22.5" fill="#ebebf0">Spools &amp; stock</text>

    <rect x="336" y="0" width="158" height="34" rx="17" fill="#1c1c21" stroke="#ffffff" stroke-opacity="0.11"/>
    <circle cx="354" cy="17" r="4" fill="#4cc47e"/>
    <text x="367" y="22.5" fill="#ebebf0">Mechanics &amp; fit</text>
  </g>
  <g transform="translate(56, 438)" font-family="{FONT_TEXT}" font-size="15.5" font-weight="600">
    <rect x="0" y="0" width="212" height="34" rx="17" fill="#2a1b14" stroke="#ff7a3c" stroke-opacity="0.35"/>
    <circle cx="18" cy="17" r="4" fill="#ff7a3c"/>
    <text x="31" y="22.5" fill="#ffab80">Exact sliced print plan</text>

    <rect x="222" y="0" width="186" height="34" rx="17" fill="#1c1c21" stroke="#ffffff" stroke-opacity="0.11"/>
    <circle cx="240" cy="17" r="4" fill="#a7a7af"/>
    <text x="253" y="22.5" fill="#ebebf0">Local · Open source</text>
  </g>

  <!-- Subtle divider line above footer -->
  <line x1="56" y1="534" x2="548" y2="534" stroke="#ffffff" stroke-opacity="0.09" stroke-width="1"/>

  <!-- Platform list -->
  <text x="56" y="575" fill="#9c9ca6" font-family="{FONT_TEXT}" font-size="18.5" font-weight="500">iPhone · iPad · Mac · Android · Linux</text>

  <!-- Right-side subtle glass backdrop behind the real captures -->
  <rect x="614" y="42" width="538" height="482" rx="28" fill="#17171c" fill-opacity="0.65" stroke="#ffffff" stroke-opacity="0.08" stroke-width="1.5"/>

  <!-- Domain pill bottom right -->
  <rect x="900" y="544" width="252" height="44" rx="22" fill="#1c1c22" stroke="#ffffff" stroke-opacity="0.14" stroke-width="1.2"/>
  <text x="1026" y="572" text-anchor="middle" fill="#f5f5f7" font-family="{FONT_TEXT}" font-size="19.5" font-weight="600" letter-spacing="-0.2">counterpart.dtmont.com</text>
</svg>"""

    canvas = render_svg_to_image(bg_svg, W, H)

    # Paste real Counterpart app icon
    icon = Image.open(PUBLIC / "icon-256.png").convert("RGBA").resize((56, 56), Image.Resampling.LANCZOS)
    icon = round_corners(icon, 13)
    canvas.alpha_composite(icon, (56, 46))

    # Real capture 1: live printer + 4 AMS spools (top-right inside frame)
    spools = Image.open(SCREENS / "mac-printer-spools.webp")
    paste_card(
        canvas,
        spools,
        box=(636, 62, 310, 92),
        radius=12,
        border_rgba=(255, 255, 255, 42),
        border_width=1,
        shadow_alpha=110,
        shadow_blur=16,
        shadow_offset=(0, 8),
        fit_mode="stretch",
    )

    # Real capture 2: What will print (middle-right)
    wwp = Image.open(SCREENS / "mac-what-will-print.webp")
    paste_card(
        canvas,
        wwp,
        box=(636, 168, 494, 272),
        radius=16,
        border_rgba=(255, 255, 255, 48),
        border_width=1,
        shadow_alpha=150,
        shadow_blur=24,
        shadow_offset=(0, 12),
        fit_mode="cover",
    )

    # Real capture 3: Printer camera finishing the blue-grey parts on the bed (overlapping bottom-left of right pane)
    bed = Image.open(SCREENS / "bed-screws-done.webp")
    paste_card(
        canvas,
        bed,
        box=(588, 344, 348, 196),
        radius=16,
        border_rgba=(255, 122, 60, 120),
        border_width=2,
        shadow_alpha=190,
        shadow_blur=28,
        shadow_offset=(0, 16),
        fit_mode="cover",
    )

    # Small crisp status chip over top-right of right card
    chip_svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
      <rect x="962" y="76" width="168" height="30" rx="15" fill="#12271b" stroke="#4cc47e" stroke-opacity="0.45"/>
      <circle cx="979" cy="91" r="4.5" fill="#4cc47e"/>
      <text x="992" y="96" fill="#a8e8c2" font-family="{FONT_TEXT}" font-size="13.5" font-weight="650">Verified on slice</text>
    </svg>"""
    canvas.alpha_composite(render_svg_to_image(chip_svg, W, H))

    out_path = PUBLIC / "og-card.png"
    # Optimize PNG size (< 400 KB) using palette quantization only if needed; check size first
    rgb = canvas.convert("RGB")
    rgb.save(out_path, format="PNG", optimize=True)
    if out_path.stat().st_size > 380_000:
        # Adaptive 256-color quantization with minimal dither keeps text razor-sharp and ~160 KB
        quant = rgb.quantize(colors=256, method=Image.Quantize.MEDIANCUT)
        quant.save(out_path, format="PNG", optimize=True)
    return out_path


# ---------------------------------------------------------------------------
# 2. Removable Two-Piece Tuning Peg Guard — CAD Illustration + Silent Loop
#    site/public/made/tuning-peg-guard.webp (static fallback)
#    site/public/made/tuning-peg-guard-anim.webp (looping animation)
# ---------------------------------------------------------------------------

def _ease_in_out(t: float) -> float:
    return t * t * (3.0 - 2.0 * t)


def _tuning_peg_guard_frame_svg(t_close: float, t_lock: float, show_contact: float) -> str:
    """
    Generate one frame of an original, technically faithful two-piece removable
    guitar tuning peg guard for a 3-per-side headstock.

    t_close: 0.0 (rear key cover slid off for tuning) -> 1.0 (rear cover telescoped shut)
    t_lock: 0.0 (quarter-turn bar unlocked) -> 1.0 (quarter-turn bar locked)
    show_contact: 0.0 -> 1.0 (subtle highlight on the Shore 90A TPU wood-contact pads)
    """
    W, H = 960, 720

    # Horizontal slide of the removable rear key cover in Section A-A
    dx_cover = 36.0 * (1.0 - t_close)
    # Subtle elastic pad seating cue in front & side views
    glow_op = 0.14 + 0.38 * show_contact
    # Outer rear cover opacity in front schematic (ghosted when open for tuning, solid when closed)
    cover_fill_op = 0.10 + 0.34 * t_close
    cover_stroke_op = 0.28 + 0.62 * t_close
    # Motion arrow visibility while moving/open
    arrow_op = max(0.0, 0.85 * (1.0 - t_close))
    # Quarter-turn bar visual height (vertical unlocked -> horizontal locked projection in side view)
    bar_half_h = 22.0 - 10.0 * t_lock
    lock_accent = "#4cc47e" if t_lock > 0.65 else "#8ea0bc"

    return f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#13151a"/>
      <stop offset="100%" stop-color="#0d0f13"/>
    </linearGradient>
    <radialGradient id="spot" cx="46%" cy="52%" r="48%">
      <stop offset="0%" stop-color="#3a7bd5" stop-opacity="0.14"/>
      <stop offset="65%" stop-color="#f2622a" stop-opacity="0.06"/>
      <stop offset="100%" stop-color="#0d0f13" stop-opacity="0"/>
    </radialGradient>
    <pattern id="cadgrid" width="24" height="24" patternUnits="userSpaceOnUse">
      <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#ffffff" stroke-opacity="0.032" stroke-width="1"/>
    </pattern>

    <!-- Rigid outer shell (matte charcoal PETG) -->
    <linearGradient id="shellFront" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#3e4552"/>
      <stop offset="100%" stop-color="#252a33"/>
    </linearGradient>
    <linearGradient id="shellRear" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#4b5464"/>
      <stop offset="100%" stop-color="#2b313c"/>
    </linearGradient>
    <linearGradient id="shellDark" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#232830"/>
      <stop offset="100%" stop-color="#181b21"/>
    </linearGradient>

    <!-- Compliant Shore 90A TPU contact pads (Counterpart filament orange) -->
    <linearGradient id="tpuPad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ff8a4f"/>
      <stop offset="100%" stop-color="#d9521a"/>
    </linearGradient>

    <!-- Guitar headstock wood reference volume (clean warm-ivory CAD neutral) -->
    <linearGradient id="woodBody" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#eef2f8" stop-opacity="0.94"/>
      <stop offset="100%" stop-color="#c6d0df" stop-opacity="0.88"/>
    </linearGradient>
    <linearGradient id="woodNeck" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#9aa7ba" stop-opacity="0.9"/>
      <stop offset="100%" stop-color="#768499" stop-opacity="0.9"/>
    </linearGradient>

    <filter id="softGlow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="7" result="blur"/>
      <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
    </filter>
  </defs>

  <!-- Viewport background -->
  <rect width="{W}" height="{H}" fill="url(#bg)"/>
  <rect width="{W}" height="{H}" fill="url(#cadgrid)"/>
  <rect width="{W}" height="{H}" fill="url(#spot)"/>

  <!-- Header metadata bar -->
  <g transform="translate(28, 22)">
    <rect x="0" y="0" width="424" height="30" rx="15" fill="#1a1d24" stroke="#ffffff" stroke-opacity="0.12"/>
    <circle cx="16" cy="15" r="4" fill="#ff7a3c"/>
    <text x="29" y="19.5" fill="#d8dce4" font-family="{FONT_MONO}" font-size="11.5" font-weight="600" letter-spacing="0.35">DESIGN ILLUSTRATION · TWO-PIECE TUNING PEG GUARD</text>
  </g>
  <g transform="translate(716, 22)">
    <rect x="0" y="0" width="216" height="30" rx="15" fill="#1a1d24" stroke="#ffffff" stroke-opacity="0.12"/>
    <text x="108" y="19.5" text-anchor="middle" fill="#a8b0be" font-family="{FONT_TEXT}" font-size="12.5" font-weight="600">PETG shell + Shore 90A TPU</text>
  </g>

  <!-- ===================================================================== -->
  <!-- CENTER HERO: FRONT CUTAWAY SCHEMATIC (3-per-side headstock + guard)   -->
  <!-- ===================================================================== -->
  <!-- Section cut line A-A across headstock -->
  <g stroke="#6ea3ff" stroke-opacity="0.38" stroke-width="1.2" stroke-dasharray="6 4">
    <line x1="438" y1="92" x2="438" y2="128"/>
    <line x1="438" y1="638" x2="438" y2="656"/>
  </g>
  <text x="446" y="108" fill="#84b4ff" font-family="{FONT_MONO}" font-size="11" font-weight="700">A</text>
  <text x="446" y="654" fill="#84b4ff" font-family="{FONT_MONO}" font-size="11" font-weight="700">A</text>

  <!-- Outer Removable Rear Key Cover silhouette (encloses all 6 tuning keys) -->
  <path d="M 380 462
           C 350 462, 330 444, 330 416
           L 330 330
           L 340 206
           C 343 166, 368 140, 408 138
           L 468 138
           C 508 140, 533 166, 536 206
           L 546 330
           L 546 416
           C 546 444, 526 462, 496 462
           L 474 462
           C 469 462, 466 458, 466 452
           L 466 442
           L 410 442
           L 410 452
           C 410 458, 407 462, 402 462 Z"
        fill="url(#shellRear)" fill-opacity="{cover_fill_op:.2f}"
        stroke="#9bb0cc" stroke-opacity="{cover_stroke_op:.2f}" stroke-width="2"
        stroke-dasharray="{'' if t_close > 0.5 else '7 5'}"/>

  <!-- Stylized 3+3 Guitar Headstock & Neck Reference Volume -->
  <g>
    <!-- Neck shaft exiting cleanly through bottom passage notch -->
    <path d="M 412 472 L 464 472 L 460 634 L 416 634 Z"
          fill="url(#woodNeck)" stroke="#dbe4f2" stroke-opacity="0.55" stroke-width="1.3"/>
    <!-- Fretboard & frets -->
    <path d="M 417 472 L 459 472 L 456 634 L 420 634 Z"
          fill="#262d38" fill-opacity="0.74" stroke="#99a8bf" stroke-opacity="0.35" stroke-width="1"/>
    <line x1="418" y1="510" x2="458" y2="510" stroke="#c8d3e3" stroke-opacity="0.45" stroke-width="1.4"/>
    <line x1="418" y1="550" x2="458" y2="550" stroke="#c8d3e3" stroke-opacity="0.45" stroke-width="1.4"/>
    <line x1="419" y1="590" x2="457" y2="590" stroke="#c8d3e3" stroke-opacity="0.45" stroke-width="1.4"/>
    <circle cx="438" cy="570" r="3.6" fill="#dbe4f2" opacity="0.65"/>

    <!-- Guitar nut -->
    <rect x="411" y="465" width="54" height="8" rx="2" fill="#f5f7fb" stroke="#8c9ab0" stroke-width="1"/>

    <!-- 3+3 Tuning keys & shafts (extending horizontally from headstock sides) -->
    <g fill="#7c8a9e" stroke="#d0d9e8" stroke-width="1.1">
      <!-- Shafts -->
      <rect x="372" y="388" width="24" height="5" rx="2"/>
      <rect x="377" y="328" width="22" height="5" rx="2"/>
      <rect x="380" y="268" width="22" height="5" rx="2"/>
      <rect x="480" y="388" width="24" height="5" rx="2"/>
      <rect x="477" y="328" width="22" height="5" rx="2"/>
      <rect x="474" y="268" width="22" height="5" rx="2"/>
      <!-- Key buttons (wider at lower pair, tapering slightly toward top per 3+3 geometry) -->
      <rect x="348" y="381" width="26" height="19" rx="6"/>
      <rect x="354" y="321" width="25" height="19" rx="6"/>
      <rect x="358" y="261" width="24" height="19" rx="6"/>
      <rect x="502" y="381" width="26" height="19" rx="6"/>
      <rect x="497" y="321" width="25" height="19" rx="6"/>
      <rect x="494" y="261" width="24" height="19" rx="6"/>
    </g>

    <!-- Guitar headstock wood silhouette -->
    <path d="M 411 465
             C 402 452, 394 434, 392 414
             L 396 204
             C 397 186, 412 178, 438 175
             C 464 178, 479 186, 480 204
             L 484 414
             C 482 434, 474 452, 465 465 Z"
          fill="url(#woodBody)" stroke="#ffffff" stroke-opacity="0.88" stroke-width="1.7"/>

    <!-- Subtle inner bevel line on headstock -->
    <path d="M 415 458 C 407 446, 400 431, 399 412 L 402 207 C 403 193, 416 186, 438 183 C 460 186, 473 193, 474 207 L 477 412 C 476 431, 469 446, 461 458 Z"
          fill="none" stroke="#6f7f96" stroke-opacity="0.32" stroke-width="1.1"/>

    <!-- 3+3 Tuning posts + clipped wire ends -->
    <g fill="#3a4352" stroke="#eef3fa" stroke-width="1.3">
      <circle cx="408" cy="390" r="7.2"/>
      <circle cx="412" cy="330" r="7.2"/>
      <circle cx="415" cy="270" r="7.2"/>
      <circle cx="468" cy="390" r="7.2"/>
      <circle cx="464" cy="330" r="7.2"/>
      <circle cx="461" cy="270" r="7.2"/>
    </g>
    <!-- Clipped string wire ends projecting sharply from posts (covered by front shield) -->
    <g stroke="#ffd28a" stroke-width="1.9" stroke-linecap="round">
      <line x1="402" y1="386" x2="392" y2="378"/>
      <line x1="406" y1="326" x2="396" y2="318"/>
      <line x1="409" y1="266" x2="399" y2="258"/>
      <line x1="474" y1="386" x2="484" y2="378"/>
      <line x1="470" y1="326" x2="480" y2="318"/>
      <line x1="467" y1="266" x2="477" y2="258"/>
    </g>

    <!-- 6 strings converging from posts across nut and down neck -->
    <g stroke="#506078" stroke-opacity="0.6" stroke-width="1">
      <line x1="415" y1="270" x2="430" y2="468"/>
      <line x1="412" y1="330" x2="424" y2="468"/>
      <line x1="408" y1="390" x2="418" y2="468"/>
      <line x1="468" y1="390" x2="458" y2="468"/>
      <line x1="464" y1="330" x2="452" y2="468"/>
      <line x1="461" y1="270" x2="446" y2="468"/>
      <line x1="418" y1="468" x2="421" y2="634"/>
      <line x1="424" y1="468" x2="427" y2="634"/>
      <line x1="430" y1="468" x2="433" y2="634"/>
      <line x1="446" y1="468" x2="443" y2="634"/>
      <line x1="452" y1="468" x2="449" y2="634"/>
      <line x1="458" y1="468" x2="455" y2="634"/>
    </g>
  </g>

  <!-- ===================================================================== -->
  <!-- 4 COMPLIANT SHORE 90A TPU PADS (Only surfaces touching wood!)         -->
  <!-- Positioned on plain wood clear of tuning posts & hardware             -->
  <!-- ===================================================================== -->
  <g>
    <!-- Soft contact glow on TPU pads -->
    <ellipse cx="420" cy="222" rx="18" ry="12" fill="#ff7a3c" opacity="{glow_op:.2f}" filter="url(#softGlow)"/>
    <ellipse cx="456" cy="222" rx="18" ry="12" fill="#ff7a3c" opacity="{glow_op:.2f}" filter="url(#softGlow)"/>
    <ellipse cx="408" cy="360" rx="14" ry="12" fill="#ff7a3c" opacity="{glow_op:.2f}" filter="url(#softGlow)"/>
    <ellipse cx="468" cy="360" rx="14" ry="12" fill="#ff7a3c" opacity="{glow_op:.2f}" filter="url(#softGlow)"/>

    <!-- Upper TPU pad pair (plain wood above top posts) -->
    <rect x="408" y="213" width="24" height="18" rx="5" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.4"/>
    <rect x="444" y="213" width="24" height="18" rx="5" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.4"/>
    <!-- Lower TPU pad pair (plain wood between row 1 & row 2 posts) -->
    <rect x="399" y="351" width="18" height="18" rx="5" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.4"/>
    <rect x="459" y="351" width="18" height="18" rx="5" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.4"/>
  </g>

  <!-- Front String & Wire Shield (translucent cutaway PETG rim + 4 perimeter bolt bosses) -->
  <g>
    <path d="M 384 452
             C 358 452, 342 436, 342 412
             L 342 332
             L 351 210
             C 354 176, 376 152, 412 150
             L 464 150
             C 500 152, 522 176, 525 210
             L 534 332
             L 534 412
             C 534 436, 518 452, 492 452
             L 470 452
             L 470 434
             C 470 428, 466 424, 460 424
             L 416 424
             C 410 424, 406 428, 406 434
             L 406 452 Z"
          fill="url(#shellFront)" fill-opacity="0.24" stroke="#8ea0bc" stroke-opacity="0.88" stroke-width="2"/>

    <!-- Subtle internal truss ribs routing load from 4 perimeter bosses to the 4 TPU pads -->
    <g stroke="#8ea0bc" stroke-opacity="0.34" stroke-width="2.2" stroke-linecap="round">
      <line x1="376" y1="212" x2="408" y2="222"/>
      <line x1="500" y1="212" x2="468" y2="222"/>
      <line x1="368" y1="426" x2="404" y2="369"/>
      <line x1="508" y1="426" x2="472" y2="369"/>
    </g>

    <!-- 4 Perimeter M4 fastener bosses (outside headstock wood) -->
    <g fill="#1c2028" stroke="#9aa8bf" stroke-width="1.4">
      <circle cx="376" cy="212" r="9.5"/>
      <circle cx="500" cy="212" r="9.5"/>
      <circle cx="368" cy="426" r="9.5"/>
      <circle cx="508" cy="426" r="9.5"/>
    </g>
    <g fill="#0e1014" stroke="#6f7d94" stroke-width="1">
      <circle cx="376" cy="212" r="4.2"/>
      <circle cx="500" cy="212" r="4.2"/>
      <circle cx="368" cy="426" r="4.2"/>
      <circle cx="508" cy="426" r="4.2"/>
    </g>
  </g>

  <!-- Contact-only rings on upper TPU pads when seated -->
  <g opacity="{show_contact:.2f}">
    <circle cx="420" cy="222" r="7" fill="none" stroke="#ff9a66" stroke-width="1.8"/>
    <circle cx="456" cy="222" r="7" fill="none" stroke="#ff9a66" stroke-width="1.8"/>
  </g>

  <!-- ===================================================================== -->
  <!-- LEFT TECHNICAL CALLOUTS (High contrast, concise, honest)              -->
  <!-- ===================================================================== -->
  <!-- Callout 1: Compliant TPU pads -->
  <g>
    <polyline points="407,222 308,222 272,222" fill="none" stroke="#ff8a4f" stroke-width="1.6"/>
    <circle cx="407" cy="222" r="3.5" fill="#ff8a4f"/>
    <rect x="28" y="180" width="244" height="84" rx="14" fill="#171920" fill-opacity="0.93" stroke="#ff7a3c" stroke-opacity="0.48"/>
    <text x="44" y="206" fill="#ff9a66" font-family="{FONT_DISPLAY}" font-size="14.5" font-weight="700">Compliant TPU pads</text>
    <text x="44" y="227" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="12.5">Only surfaces touching wood;</text>
    <text x="44" y="245" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="12.5">mechanically keyed into PETG</text>
  </g>

  <!-- Callout 2: Covers keys & wire ends -->
  <g>
    <polyline points="350,330 308,330 272,330" fill="none" stroke="#8ea0bc" stroke-width="1.6"/>
    <circle cx="350" cy="330" r="3.5" fill="#9fb0cc"/>
    <rect x="28" y="294" width="244" height="84" rx="14" fill="#171920" fill-opacity="0.93" stroke="#ffffff" stroke-opacity="0.16"/>
    <text x="44" y="320" fill="#f0f2f6" font-family="{FONT_DISPLAY}" font-size="14.5" font-weight="700">Covers keys &amp; wire ends</text>
    <text x="44" y="341" fill="#b7beca" font-family="{FONT_TEXT}" font-size="12.5">Rigid PETG shields headstock</text>
    <text x="44" y="359" fill="#b7beca" font-family="{FONT_TEXT}" font-size="12.5">with clear air gap to finish</text>
  </g>

  <!-- Callout 3: Neck & string passage -->
  <g>
    <polyline points="406,450 318,484 272,484" fill="none" stroke="#8ea0bc" stroke-width="1.6"/>
    <circle cx="406" cy="450" r="3.5" fill="#9fb0cc"/>
    <rect x="28" y="444" width="244" height="84" rx="14" fill="#171920" fill-opacity="0.93" stroke="#ffffff" stroke-opacity="0.16"/>
    <text x="44" y="470" fill="#f0f2f6" font-family="{FONT_DISPLAY}" font-size="14.5" font-weight="700">Clamped frame + passage</text>
    <text x="44" y="491" fill="#b7beca" font-family="{FONT_TEXT}" font-size="12.5">4 perimeter screws clamp pads;</text>
    <text x="44" y="509" fill="#b7beca" font-family="{FONT_TEXT}" font-size="12.5">radiused notch clears strings</text>
  </g>

  <!-- ===================================================================== -->
  <!-- RIGHT PANEL: SECTION A-A (Side cross-section showing two-piece fit)   -->
  <!-- ===================================================================== -->
  <g transform="translate(592, 92)">
    <rect x="0" y="0" width="340" height="552" rx="18" fill="#16181f" fill-opacity="0.95" stroke="#ffffff" stroke-opacity="0.15"/>
    <text x="18" y="28" fill="#84b4ff" font-family="{FONT_MONO}" font-size="11.5" font-weight="700">SECTION A–A · SIDE CROSS-SECTION</text>

    <!-- Sub-labels above cross-section -->
    <text x="64" y="58" text-anchor="middle" fill="#b4becf" font-family="{FONT_TEXT}" font-size="11.5" font-weight="600">Front shield</text>
    <text x="120" y="58" text-anchor="middle" fill="#e2e8f2" font-family="{FONT_TEXT}" font-size="11.5" font-weight="600">Wood</text>
    <text x="228" y="58" text-anchor="middle" fill="#b4becf" font-family="{FONT_TEXT}" font-size="11.5" font-weight="600">Removable rear cover</text>

    <!-- Cross-section geometry shifted neatly left so open cover + label never crowd right edge -->
    <g transform="translate(-12, 0)">
      <!-- Headstock Wood Slab (stops cleanly below top cap with air gap; neck exits bottom notch) -->
      <rect x="122" y="106" width="20" height="296" rx="4" fill="url(#woodBody)" stroke="#ffffff" stroke-opacity="0.85" stroke-width="1.4"/>
      <!-- Wood grain hints -->
      <line x1="129" y1="114" x2="129" y2="394" stroke="#7d8da6" stroke-opacity="0.35" stroke-width="1"/>
      <line x1="136" y1="114" x2="136" y2="394" stroke="#7d8da6" stroke-opacity="0.28" stroke-width="1"/>

      <!-- Front Tuning Post & Clipped Wire End (left of wood, clearly inside air gap) -->
      <rect x="96" y="196" width="26" height="13" rx="2" fill="#4d586b" stroke="#dbe4f2" stroke-width="1.1"/>
      <rect x="112" y="191" width="10" height="23" rx="2" fill="#6d7a90" stroke="#dbe4f2" stroke-width="1"/>
      <!-- Clipped wire tip -->
      <line x1="98" y1="199" x2="88" y2="190" stroke="#ffd28a" stroke-width="2" stroke-linecap="round"/>

      <!-- Rear Tuning Gearbox & Key (right of wood, clear of yoke spine below) -->
      <rect x="142" y="192" width="17" height="24" rx="3" fill="#4d586b" stroke="#dbe4f2" stroke-width="1.1"/>
      <rect x="159" y="200" width="17" height="8" rx="2" fill="#7c8a9e" stroke="#dbe4f2" stroke-width="1"/>
      <rect x="174" y="191" width="16" height="26" rx="5" fill="#8b99ad" stroke="#e4ecf8" stroke-width="1.2"/>

      <!-- FRONT STRING & WIRE SHIELD (closed top cap with air gap above wood; open bottom passage for neck/strings) -->
      <path d="M 116 82
               L 64 82
               C 52 82, 44 90, 44 102
               L 44 366
               C 44 378, 52 386, 64 386
               L 106 386
               L 106 373
               L 63 373
               C 59 373, 56 370, 56 365
               L 56 104
               C 56 99, 59 95, 64 95
               L 116 95 Z"
            fill="url(#shellFront)" stroke="#9aa8bf" stroke-width="1.5"/>

      <!-- Rigid PETG mushroom key stalks inside Front Shield (upper & lower) -->
      <path d="M 56 128 L 96 128 L 96 134 L 106 134 L 106 129 L 112 129 L 112 151 L 106 151 L 106 146 L 96 146 L 96 152 L 56 152 Z"
            fill="#353c48" stroke="#8594ab" stroke-width="1.1"/>
      <path d="M 56 318 L 96 318 L 96 324 L 106 324 L 106 319 L 112 319 L 112 341 L 106 341 L 106 336 L 96 336 L 96 342 L 56 342 Z"
            fill="#353c48" stroke="#8594ab" stroke-width="1.1"/>

      <!-- FRONT COMPLIANT TPU PADS (wrapping mushroom keys, ONLY contact with front wood!) -->
      <path d="M 98 122 L 122 122 L 122 158 L 98 158 L 98 147 L 106 147 L 106 151 L 113 151 L 113 129 L 106 129 L 106 133 L 98 133 Z"
            fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.2"/>
      <path d="M 98 312 L 122 312 L 122 348 L 98 348 L 98 337 L 106 337 L 106 341 L 113 341 L 113 319 L 106 319 L 106 323 L 98 323 Z"
            fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.2"/>

      <!-- REAR PADDED YOKE (open-backed frame routing around tuning key, stays clamped while cover lifts) -->
      <path d="M 164 126 L 176 126 L 176 160 L 164 160 Z" fill="#353c48" stroke="#8594ab" stroke-width="1.2"/>
      <path d="M 164 242 L 176 242 L 176 346 L 164 346 Z" fill="#353c48" stroke="#8594ab" stroke-width="1.2"/>
      <!-- Open-frame side rail behind tuning key (dashed to show open window around key) -->
      <line x1="170" y1="160" x2="170" y2="242" stroke="#8594ab" stroke-opacity="0.5" stroke-dasharray="4 3" stroke-width="2"/>
      <!-- Rear mushroom key stalks -->
      <path d="M 164 132 L 156 132 L 156 129 L 151 129 L 151 151 L 156 151 L 156 148 L 164 148 Z"
            fill="#353c48" stroke="#8594ab" stroke-width="1.1"/>
      <path d="M 164 322 L 156 322 L 156 319 L 151 319 L 151 341 L 156 341 L 156 338 L 164 338 Z"
            fill="#353c48" stroke="#8594ab" stroke-width="1.1"/>
      <!-- Rear TPU pads (ONLY contact with rear wood!) -->
      <path d="M 142 122 L 164 122 L 164 133 L 156 133 L 156 129 L 150 129 L 150 151 L 156 151 L 156 147 L 164 147 L 164 158 L 142 158 Z"
            fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.2"/>
      <path d="M 142 312 L 164 312 L 164 323 L 156 323 L 156 319 L 150 319 L 150 341 L 156 341 L 156 337 L 164 337 L 164 348 L 142 348 Z"
            fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1.2"/>

      <!-- Captive central pivot stem on rear yoke -->
      <rect x="176" y="264" width="38" height="8" rx="2" fill="#6f7d94" stroke="#b8c6db" stroke-width="1"/>

      <!-- REMOVABLE REAR KEY COVER (slides horizontally to telescope over front shield & keys) -->
      <g transform="translate({dx_cover:.2f}, 0)">
        <!-- Telescoping rear bell shell (laps over front shield at top; leaves open neck passage at bottom) -->
        <path d="M 96 71
                 L 214 71
                 C 226 71, 234 79, 234 91
                 L 234 376
                 C 234 388, 226 396, 214 396
                 L 154 396
                 L 154 385
                 L 212 385
                 C 218 385, 221 381, 221 375
                 L 221 92
                 C 221 86, 218 82, 212 82
                 L 96 82 Z"
              fill="url(#shellRear)" stroke="#a8b8d0" stroke-width="1.6"/>
        <!-- Soft TPU cover damper bumpers (no hard plastic chatter against yoke) -->
        <rect x="214" y="134" width="7" height="16" rx="3" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1"/>
        <rect x="214" y="322" width="7" height="16" rx="3" fill="url(#tpuPad)" stroke="#ffd2b8" stroke-width="1"/>
        <!-- Quarter-turn captive lock bar at back of cover -->
        <rect x="234" y="{268 - bar_half_h:.1f}" width="11" height="{bar_half_h * 2:.1f}" rx="4"
              fill="#2c3340" stroke="{lock_accent}" stroke-width="1.6"/>
        <circle cx="239.5" cy="268" r="3" fill="{lock_accent}"/>
      </g>

      <!-- Motion arrows showing removable cover lift-off / close direction -->
      <g opacity="{arrow_op:.2f}" stroke="#6ea3ff" stroke-width="1.8" fill="none" stroke-linecap="round">
        <line x1="248" y1="168" x2="216" y2="168"/>
        <polyline points="224,162 215,168 224,174"/>
        <line x1="248" y1="312" x2="216" y2="312"/>
        <polyline points="224,306 215,312 224,318"/>
      </g>

      <!-- Clear air-gap & contact labels inside Section A-A -->
      <g font-family="{FONT_MONO}" font-size="10">
        <text x="82" y="232" text-anchor="middle" fill="#9bc2ff">Air gap</text>
        <text x="190" y="178" text-anchor="middle" fill="#9bc2ff">Keys clear</text>
        <text x="290" y="264" fill="{lock_accent}" font-weight="700">1/4-turn</text>
        <text x="290" y="277" fill="{lock_accent}" font-weight="700">bar</text>
      </g>
    </g>

    <!-- Highlight pill inside panel -->
    <rect x="18" y="420" width="304" height="32" rx="10" fill="#2c1911" stroke="#ff7a3c" stroke-opacity="0.5"/>
    <circle cx="34" cy="436" r="4" fill="#ff8a4f"/>
    <text x="46" y="440.5" fill="#ffc4a3" font-family="{FONT_TEXT}" font-size="11.5" font-weight="650">Only TPU pads touch wood — no rigid contact</text>

    <!-- Panel explanatory caption -->
    <text x="18" y="476" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="12.5">Rear cover lifts off for tuning via a captive</text>
    <text x="18" y="495" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="12.5">quarter-turn bar while the padded frame stays</text>
    <text x="18" y="514" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="12.5">seated. TPU pads lock with mushroom keys — no glue.</text>
  </g>

  <!-- Bottom note -->
  <text x="28" y="694" fill="#828a99" font-family="{FONT_TEXT}" font-size="12.5">Original CAD concept illustration for a 3-per-side headstock. Geometry, clearances, and hardware adapt to your guitar and printer.</text>
</svg>"""


def build_tuning_peg_guard() -> tuple[Path, Path]:
    W, H = 960, 720
    n_frames = 48
    frames: list[Image.Image] = []
    durations: list[int] = []

    for i in range(n_frames):
        # Smooth cycle:
        # 0..14: removable rear cover slides shut over tuning keys & front shield rim
        # 15..20: quarter-turn lock bar engages + subtle TPU wood-contact highlight
        # 21..33: calm hold in closed/enclosed position
        # 34..38: quarter-turn bar unlocks
        # 39..47: rear cover slides back open for tuning access
        if i <= 14:
            u = _ease_in_out(i / 14.0)
            t_close = u
            t_lock = 0.0
            contact = max(0.0, (u - 0.7) / 0.3) * 0.55
            dur = 65
        elif i <= 20:
            u = _ease_in_out((i - 14) / 6.0)
            t_close = 1.0
            t_lock = u
            contact = 0.55 + 0.45 * u
            dur = 70
        elif i <= 33:
            t_close = 1.0
            t_lock = 1.0
            contact = 1.0
            dur = 95
        elif i <= 38:
            u = _ease_in_out((i - 33) / 5.0)
            t_close = 1.0
            t_lock = 1.0 - u
            contact = max(0.0, 1.0 - u * 0.8)
            dur = 65
        else:
            u = _ease_in_out((i - 38) / float(n_frames - 38))
            t_close = 1.0 - u
            t_lock = 0.0
            contact = 0.0
            dur = 65

        svg = _tuning_peg_guard_frame_svg(t_close, t_lock, contact)
        im = render_svg_to_image(svg, W, H).convert("RGB")
        frames.append(im)
        durations.append(dur)

    # Static fallback = crisp closed/locked frame (index 26)
    static_path = MADE / "tuning-peg-guard.webp"
    frames[26].save(static_path, format="WEBP", quality=86, method=6)

    # Animated silent WebP loop
    anim_path = MADE / "tuning-peg-guard-anim.webp"
    frames[0].save(
        anim_path,
        format="WEBP",
        save_all=True,
        append_images=frames[1:],
        duration=durations,
        loop=0,
        quality=80,
        method=4,
    )
    return static_path, anim_path


# ---------------------------------------------------------------------------
# 3. Same Request -> 3 Printer-Tailored Plans
#    site/public/made/same-request-3-printers.webp (1200x460)
# ---------------------------------------------------------------------------

def build_same_request_diagram() -> Path:
    W, H = 1200, 460
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <defs>
    <linearGradient id="bg3" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#13151a"/>
      <stop offset="100%" stop-color="#0d0f13"/>
    </linearGradient>
    <pattern id="g3" width="24" height="24" patternUnits="userSpaceOnUse">
      <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#ffffff" stroke-opacity="0.028" stroke-width="1"/>
    </pattern>
    <linearGradient id="tpu3" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ff8a4f"/>
      <stop offset="100%" stop-color="#d9521a"/>
    </linearGradient>
  </defs>

  <rect width="{W}" height="{H}" fill="url(#bg3)"/>
  <rect width="{W}" height="{H}" fill="url(#g3)"/>

  <!-- Top shared prompt pill -->
  <g transform="translate(300, 22)">
    <rect x="0" y="0" width="600" height="42" rx="21" fill="#1b1e26" stroke="#ffffff" stroke-opacity="0.16"/>
    <text x="300" y="26.5" text-anchor="middle" fill="#f5f5f7" font-family="{FONT_TEXT}" font-size="16" font-weight="600">Same request: “A cable clip for my 25 mm desk edge”</text>
  </g>
  <text x="1172" y="47" text-anchor="end" fill="#828a99" font-family="{FONT_MONO}" font-size="11" font-weight="600">DESIGN ILLUSTRATION</text>

  <!-- Branching connector lines -->
  <g stroke="#ffffff" stroke-opacity="0.22" stroke-width="1.5" fill="none">
    <path d="M 600 64 L 600 84"/>
    <path d="M 206 102 L 206 84 L 994 84 L 994 102"/>
    <path d="M 600 84 L 600 102"/>
  </g>
  <g fill="#ff7a3c">
    <circle cx="206" cy="102" r="3.5"/>
    <circle cx="600" cy="102" r="3.5"/>
    <circle cx="994" cy="102" r="3.5"/>
  </g>

  <!-- PANEL 1: A1 mini · Open PLA -->
  <g transform="translate(28, 114)">
    <rect width="360" height="320" rx="20" fill="#171a22" stroke="#ffffff" stroke-opacity="0.12"/>
    <text x="20" y="30" fill="#ff9a66" font-family="{FONT_MONO}" font-size="11.5" font-weight="700">A1 MINI · OPEN-FRAME PLA</text>
    <text x="20" y="52" fill="#f2f4f8" font-family="{FONT_DISPLAY}" font-size="17" font-weight="700">Single-piece in-plane flexure</text>

    <!-- CAD Diagram: Flat C-clip with wall-loop flow lines -->
    <g transform="translate(36, 76)">
      <!-- Desk edge reference (dashed 25 mm) -->
      <rect x="0" y="42" width="112" height="58" rx="4" fill="#232833" stroke="#68768c" stroke-dasharray="4 4" stroke-width="1.2"/>
      <text x="56" y="75" text-anchor="middle" fill="#8d99ad" font-family="{FONT_MONO}" font-size="11">25 mm desk</text>

      <!-- Single-piece PLA C-clip wrapping desk edge -->
      <path d="M 28 24 L 138 24 C 154 24, 162 34, 162 48 L 162 96 C 162 110, 154 118, 138 118 L 28 118 L 28 102 L 136 102 C 142 102, 145 98, 145 92 L 145 50 C 145 44, 142 40, 136 40 L 28 40 Z"
            fill="#4b6482" stroke="#9ec0e8" stroke-width="1.6"/>
      <!-- Cable retention loop on right -->
      <path d="M 162 46 L 208 46 C 228 46, 240 58, 240 72 C 240 86, 228 98, 208 98 L 194 98 L 194 84 L 208 84 C 218 84, 224 79, 224 72 C 224 65, 218 60, 208 60 L 162 60 Z"
            fill="#4b6482" stroke="#9ec0e8" stroke-width="1.6"/>
      <!-- Continuous X-Y wall-loop path indicator -->
      <path d="M 38 32 L 146 32 C 152 32, 154 38, 154 46 L 154 96 C 154 104, 150 110, 142 110 L 38 110"
            fill="none" stroke="#ffd2b8" stroke-dasharray="6 4" stroke-width="1.8"/>
      <text x="150" y="142" text-anchor="middle" fill="#a8b4c7" font-family="{FONT_TEXT}" font-size="12">Laid flat · continuous X–Y wall loops</text>
    </g>

    <line x1="20" y1="258" x2="340" y2="258" stroke="#ffffff" stroke-opacity="0.09"/>
    <text x="20" y="282" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="13">0.4 mm nozzle · zero supports</text>
    <text x="20" y="302" fill="#8e96a6" font-family="{FONT_TEXT}" font-size="12.5">Gentle strain band sized for everyday PLA</text>
  </g>

  <!-- PANEL 2: P1S / X1C · PETG + TPU -->
  <g transform="translate(420, 114)">
    <rect width="360" height="320" rx="20" fill="#171a22" stroke="#ff7a3c" stroke-opacity="0.38"/>
    <text x="20" y="30" fill="#ff9a66" font-family="{FONT_MONO}" font-size="11.5" font-weight="700">P1S / X1C · PETG + SHORE 90A TPU</text>
    <text x="20" y="52" fill="#f2f4f8" font-family="{FONT_DISPLAY}" font-size="17" font-weight="700">Two-material clip + grip pad</text>

    <g transform="translate(36, 76)">
      <!-- Desk edge -->
      <rect x="0" y="42" width="112" height="58" rx="4" fill="#232833" stroke="#68768c" stroke-dasharray="4 4" stroke-width="1.2"/>
      <text x="56" y="75" text-anchor="middle" fill="#8d99ad" font-family="{FONT_MONO}" font-size="11">25 mm desk</text>

      <!-- Rigid PETG frame with dovetail pocket -->
      <path d="M 24 20 L 140 20 C 156 20, 164 30, 164 46 L 164 98 C 164 112, 156 120, 140 120 L 24 120 L 24 102 L 138 102 L 138 40 L 106 40 L 100 32 L 54 32 L 48 40 L 24 40 Z"
            fill="#363d49" stroke="#9aa8bf" stroke-width="1.6"/>
      <!-- Trapped orange TPU grip pad interlocked in dovetail -->
      <path d="M 52 33 L 102 33 L 108 42 L 108 47 L 46 47 L 46 42 Z"
            fill="url(#tpu3)" stroke="#ffd2b8" stroke-width="1.3"/>
      <!-- Bottom TPU grip strip -->
      <rect x="46" y="96" width="62" height="8" rx="2" fill="url(#tpu3)" stroke="#ffd2b8" stroke-width="1.1"/>
      <!-- Cable cradle -->
      <path d="M 164 46 L 210 46 C 230 46, 242 58, 242 72 C 242 86, 230 98, 210 98 L 196 98 L 196 84 L 210 84 C 220 84, 226 79, 226 72 C 226 65, 220 60, 210 60 L 164 60 Z"
            fill="#363d49" stroke="#9aa8bf" stroke-width="1.6"/>

      <text x="150" y="142" text-anchor="middle" fill="#ffab80" font-family="{FONT_TEXT}" font-size="12">Trapped dovetail TPU grip · PETG body</text>
    </g>

    <line x1="20" y1="258" x2="340" y2="258" stroke="#ffffff" stroke-opacity="0.09"/>
    <text x="20" y="282" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="13">Draws spare rolls from Filament Library</text>
    <text x="20" y="302" fill="#8e96a6" font-family="{FONT_TEXT}" font-size="12.5">Higher thermal margin near warm lamps</text>
  </g>

  <!-- PANEL 3: H3C / Prusa XL · Multi-toolhead -->
  <g transform="translate(812, 114)">
    <rect width="360" height="320" rx="20" fill="#171a22" stroke="#6ea3ff" stroke-opacity="0.35"/>
    <text x="20" y="30" fill="#84b4ff" font-family="{FONT_MONO}" font-size="11.5" font-weight="700">H3C / PRUSA XL · MULTI-TOOLHEAD</text>
    <text x="20" y="52" fill="#f2f4f8" font-family="{FONT_DISPLAY}" font-size="17" font-weight="700">Independent melt paths</text>

    <g transform="translate(34, 72)">
      <!-- Toolhead 1 (Rigid 0.4 mm) -->
      <rect x="34" y="4" width="44" height="30" rx="6" fill="#2c3a4f" stroke="#6ea3ff" stroke-width="1.4"/>
      <polygon points="48,34 64,34 56,48" fill="#6ea3ff"/>
      <text x="56" y="23" text-anchor="middle" fill="#dcebff" font-family="{FONT_MONO}" font-size="10.5" font-weight="700">T1</text>

      <!-- Toolhead 2 (Dedicated soft TPU path) -->
      <rect x="198" y="4" width="44" height="30" rx="6" fill="#3d2318" stroke="#ff7a3c" stroke-width="1.4"/>
      <polygon points="212,34 228,34 220,48" fill="#ff7a3c"/>
      <text x="220" y="23" text-anchor="middle" fill="#ffe2d1" font-family="{FONT_MONO}" font-size="10.5" font-weight="700">T2</text>

      <!-- Nozzle paths converging cleanly without purge contamination -->
      <path d="M 56 52 L 56 76 L 104 76" fill="none" stroke="#6ea3ff" stroke-dasharray="3 3" stroke-width="1.4"/>
      <path d="M 220 52 L 220 76 L 172 76" fill="none" stroke="#ff7a3c" stroke-dasharray="3 3" stroke-width="1.4"/>

      <!-- Dual-extruder co-printed assembly -->
      <rect x="92" y="64" width="96" height="48" rx="10" fill="#2f3846" stroke="#8fb6f2" stroke-width="1.5"/>
      <rect x="114" y="88" width="52" height="22" rx="6" fill="url(#tpu3)" stroke="#ffd2b8" stroke-width="1.3"/>
      <!-- Precision clearance callout -->
      <line x1="92" y1="124" x2="188" y2="124" stroke="#4cc47e" stroke-width="1.4"/>
      <line x1="92" y1="119" x2="92" y2="129" stroke="#4cc47e" stroke-width="1.4"/>
      <line x1="188" y1="119" x2="188" y2="129" stroke="#4cc47e" stroke-width="1.4"/>
      <text x="140" y="144" text-anchor="middle" fill="#a8e8c2" font-family="{FONT_TEXT}" font-size="12">Dedicated TPU path · matched clearances</text>
    </g>

    <line x1="20" y1="258" x2="340" y2="258" stroke="#ffffff" stroke-opacity="0.09"/>
    <text x="20" y="282" fill="#d0d4de" font-family="{FONT_TEXT}" font-size="13">Mixed 0.2–0.8 mm docks · shared layer height</text>
    <text x="20" y="302" fill="#8e96a6" font-family="{FONT_TEXT}" font-size="12.5">Applies optional Material Lab bench readings</text>
  </g>
</svg>"""
    im = render_svg_to_image(svg, W, H).convert("RGB")
    out = MADE / "same-request-3-printers.webp"
    im.save(out, format="WEBP", quality=88, method=6)
    return out


# ---------------------------------------------------------------------------
# 4. Snap-Fit Rail Mount Cross-Section Illustration
#    site/public/made/snap-rail-section.webp (960x440)
# ---------------------------------------------------------------------------

def build_snap_rail_section() -> Path:
    W, H = 960, 440
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <defs>
    <linearGradient id="bg4" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#14171d"/>
      <stop offset="100%" stop-color="#0d0f13"/>
    </linearGradient>
    <pattern id="g4" width="20" height="20" patternUnits="userSpaceOnUse">
      <path d="M 20 0 L 0 0 0 20" fill="none" stroke="#ffffff" stroke-opacity="0.032" stroke-width="1"/>
    </pattern>
    <linearGradient id="petg4" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#434c5c"/>
      <stop offset="100%" stop-color="#2b313c"/>
    </linearGradient>
    <linearGradient id="tpu4" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ff8a4f"/>
      <stop offset="100%" stop-color="#d9521a"/>
    </linearGradient>
  </defs>

  <rect width="{W}" height="{H}" fill="url(#bg4)"/>
  <rect width="{W}" height="{H}" fill="url(#g4)"/>

  <!-- Header bar -->
  <text x="26" y="34" fill="#ff9a66" font-family="{FONT_MONO}" font-size="11.5" font-weight="700">DESIGN ILLUSTRATION · X–Y PRINT PLANE SECTION</text>
  <text x="934" y="34" text-anchor="end" fill="#8b94a6" font-family="{FONT_MONO}" font-size="11.5">0.4 MM NOZZLE · 0.20 MM LAYERS · ZERO SUPPORTS</text>

  <!-- Reference rail (dashed metallic profile) -->
  <rect x="276" y="148" width="224" height="128" rx="8" fill="#1d222c" stroke="#6d7c94" stroke-dasharray="6 4" stroke-width="1.6"/>
  <text x="388" y="216" text-anchor="middle" fill="#8c9ab0" font-family="{FONT_TEXT}" font-size="14" font-weight="600">Reference locating rail</text>

  <!-- Rigid PETG body + top cantilever flexure + positive catch shoulder + hard stop -->
  <path d="M 232 114
           L 524 114
           C 536 114, 544 122, 544 134
           L 544 166
           L 516 184
           L 516 154
           L 504 146
           L 276 146
           L 276 278
           L 336 278
           L 346 292
           L 430 292
           L 440 278
           L 516 278
           L 516 254
           L 544 254
           L 544 298
           C 544 312, 534 322, 520 322
           L 252 322
           C 238 322, 232 312, 232 298 Z"
        fill="url(#petg4)" stroke="#9aa8bf" stroke-width="1.8"/>

  <!-- Continuous in-plane wall loops along cantilever arm -->
  <path d="M 250 130 L 526 130 L 530 162" fill="none" stroke="#85b5ff" stroke-dasharray="7 4" stroke-width="2"/>

  <!-- Hard travel stop nub (limits max deflection to 2.9% strain) -->
  <rect x="462" y="88" width="54" height="16" rx="5" fill="#2a313d" stroke="#7d8ba3" stroke-width="1.4"/>
  <line x1="489" y1="104" x2="489" y2="114" stroke="#ff9a66" stroke-width="1.5" stroke-dasharray="2 2"/>

  <!-- Trapped mechanical dovetail Shore 90A TPU grip pad -->
  <path d="M 338 274 L 438 274 L 428 290 L 348 290 Z" fill="url(#tpu4)" stroke="#ffd2b8" stroke-width="1.4"/>
  <rect x="326" y="264" width="124" height="12" rx="4" fill="url(#tpu4)" stroke="#ffd2b8" stroke-width="1.4"/>

  <!-- Force arrows (~14 N snap-in / ~11 N thumb release) -->
  <g stroke="#4cc47e" stroke-width="2" fill="none" stroke-linecap="round">
    <line x1="596" y1="158" x2="554" y2="158"/>
    <polyline points="562,152 553,158 562,164"/>
  </g>
  <g stroke="#ff9a66" stroke-width="2" fill="none" stroke-linecap="round">
    <line x1="564" y1="142" x2="564" y2="114"/>
    <polyline points="558,121 564,113 570,121"/>
  </g>

  <!-- Callouts -->
  <!-- Left top: In-plane wall loops -->
  <polyline points="300,130 226,90 198,90" fill="none" stroke="#85b5ff" stroke-width="1.4"/>
  <circle cx="300" cy="130" r="3.5" fill="#85b5ff"/>
  <rect x="26" y="64" width="176" height="58" rx="12" fill="#171a22" stroke="#6ea3ff" stroke-opacity="0.4"/>
  <text x="38" y="86" fill="#9bc2ff" font-family="{FONT_DISPLAY}" font-size="13.5" font-weight="700">1.8% working strain</text>
  <text x="38" y="105" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">In-plane X–Y wall loops</text>

  <!-- Left bottom: Clearance callout -->
  <polyline points="274,210 218,210" fill="none" stroke="#4cc47e" stroke-width="1.4"/>
  <circle cx="274" cy="210" r="3.5" fill="#4cc47e"/>
  <rect x="26" y="180" width="194" height="62" rx="12" fill="#171a22" stroke="#4cc47e" stroke-opacity="0.4"/>
  <text x="38" y="203" fill="#8ce0ae" font-family="{FONT_DISPLAY}" font-size="13.5" font-weight="700">0.00 mm³ interference</text>
  <text x="38" y="222" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">±0.10 mm rail · 0.25 mm pocket</text>

  <!-- Bottom center: Trapped dovetail TPU -->
  <polyline points="388,284 388,366" fill="none" stroke="#ff8a4f" stroke-width="1.5"/>
  <circle cx="388" cy="284" r="3.5" fill="#ff8a4f"/>
  <rect x="236" y="366" width="304" height="50" rx="12" fill="#171a22" stroke="#ff7a3c" stroke-opacity="0.45"/>
  <text x="388" y="388" text-anchor="middle" fill="#ff9a66" font-family="{FONT_DISPLAY}" font-size="13.5" font-weight="700">Trapped dovetail · Shore 90A TPU pad</text>
  <text x="388" y="405" text-anchor="middle" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">Mechanical interlock stops rattle without glue</text>

  <!-- Right top: Hard travel stop -->
  <polyline points="516,96 632,96" fill="none" stroke="#9aa8bf" stroke-width="1.4"/>
  <circle cx="516" cy="96" r="3.5" fill="#9aa8bf"/>
  <rect x="632" y="66" width="302" height="58" rx="12" fill="#171a22" stroke="#ffffff" stroke-opacity="0.16"/>
  <text x="646" y="88" fill="#f0f2f6" font-family="{FONT_DISPLAY}" font-size="13.5" font-weight="700">2.9% solid travel stop</text>
  <text x="646" y="107" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">Prevents over-flexing · 0% sustained rest strain</text>

  <!-- Right middle: Latch & release forces -->
  <polyline points="590,154 632,182" fill="none" stroke="#4cc47e" stroke-width="1.4"/>
  <rect x="632" y="152" width="302" height="72" rx="12" fill="#171a22" stroke="#4cc47e" stroke-opacity="0.4"/>
  <text x="646" y="176" fill="#8ce0ae" font-family="{FONT_DISPLAY}" font-size="14" font-weight="700">~14 N snap-in · ~11 N release</text>
  <text x="646" y="195" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">Positive catch lip carries vertical pullout load</text>
  <text x="646" y="211" fill="#939cae" font-family="{FONT_TEXT}" font-size="11.5">Verified on sliced geometry</text>

  <!-- Right bottom: Thermal duty -->
  <rect x="632" y="252" width="302" height="62" rx="12" fill="#171a22" stroke="#ffffff" stroke-opacity="0.14"/>
  <text x="646" y="275" fill="#f0f2f6" font-family="{FONT_DISPLAY}" font-size="13.5" font-weight="700">PETG thermal margin</text>
  <text x="646" y="294" fill="#c6cedb" font-family="{FONT_TEXT}" font-size="12">Flags PLA above ~55 °C or hot car dashboards</text>
</svg>"""
    im = render_svg_to_image(svg, W, H).convert("RGB")
    out = MADE / "snap-rail-section.webp"
    im.save(out, format="WEBP", quality=88, method=6)
    return out


# ---------------------------------------------------------------------------
# 5. Glovebox Latch Scan-to-Replacement CAD Illustration
#    Replaces stale AI/stock workbench photo site/public/made/glovebox-latch.jpg
#    site/public/made/latch-scan-repair.webp (1200x586)
# ---------------------------------------------------------------------------

def build_latch_scan_repair() -> Path:
    W, H = 1200, 586
    svg = f"""<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">
  <defs>
    <linearGradient id="bg5" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#14171d"/>
      <stop offset="100%" stop-color="#0d0f13"/>
    </linearGradient>
    <pattern id="g5" width="24" height="24" patternUnits="userSpaceOnUse">
      <path d="M 24 0 L 0 0 0 24" fill="none" stroke="#ffffff" stroke-opacity="0.032" stroke-width="1"/>
    </pattern>
    <linearGradient id="solidBody" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#454e5e"/>
      <stop offset="100%" stop-color="#2a303b"/>
    </linearGradient>
    <linearGradient id="reinforce" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ff8a4f"/>
      <stop offset="100%" stop-color="#d9521a"/>
    </linearGradient>
  </defs>

  <rect width="{W}" height="{H}" fill="url(#bg5)"/>
  <rect width="{W}" height="{H}" fill="url(#g5)"/>

  <!-- Header -->
  <text x="30" y="38" fill="#9ba6b8" font-family="{FONT_MONO}" font-size="12" font-weight="700">COUNTERPART SCAN CLEANUP &amp; REINFORCEMENT</text>
  <rect x="978" y="18" width="194" height="28" rx="14" fill="#1a1d24" stroke="#ffffff" stroke-opacity="0.14"/>
  <text x="1075" y="36.5" text-anchor="middle" fill="#b4bcc9" font-family="{FONT_MONO}" font-size="11" font-weight="600">DESIGN ILLUSTRATION</text>

  <!-- LEFT PANEL: Scanned broken latch mesh -->
  <g transform="translate(30, 62)">
    <rect width="530" height="492" rx="22" fill="#171a22" stroke="#ffffff" stroke-opacity="0.11"/>
    <text x="24" y="36" fill="#ff9a66" font-family="{FONT_MONO}" font-size="12" font-weight="700">1 · SCANNED BROKEN PART</text>
    <text x="24" y="60" fill="#eef1f6" font-family="{FONT_DISPLAY}" font-size="18" font-weight="700">Cracked latch housing captured from phone</text>

    <!-- Stylized scanned mesh of glovebox latch -->
    <g transform="translate(65, 118)">
      <!-- Housing flange -->
      <rect x="0" y="24" width="400" height="224" rx="22" fill="#232833" stroke="#6f809c" stroke-width="1.6" stroke-dasharray="5 3"/>
      <!-- Subtle triangulation mesh hints -->
      <g stroke="#6ea3ff" stroke-opacity="0.22" stroke-width="1">
        <line x1="20" y1="24" x2="120" y2="248"/>
        <line x1="120" y1="24" x2="20" y2="248"/>
        <line x1="120" y1="24" x2="260" y2="248"/>
        <line x1="260" y1="24" x2="380" y2="248"/>
        <line x1="0" y1="136" x2="400" y2="136"/>
      </g>
      <!-- 4 corner screw holes -->
      <circle cx="38" cy="62" r="14" fill="#14171d" stroke="#7f91ad" stroke-width="1.5"/>
      <circle cx="38" cy="210" r="14" fill="#14171d" stroke="#7f91ad" stroke-width="1.5"/>
      <circle cx="362" cy="62" r="14" fill="#14171d" stroke="#7f91ad" stroke-width="1.5"/>
      <circle cx="362" cy="210" r="14" fill="#14171d" stroke="#7f91ad" stroke-width="1.5"/>
      <!-- Center latch recess + spring pocket -->
      <rect x="86" y="54" width="228" height="164" rx="12" fill="#181c24" stroke="#6f809c" stroke-width="1.4"/>
      <!-- Lever arm -->
      <path d="M 192 124 L 318 110 C 334 108, 342 120, 332 132 L 298 148 L 192 152 Z" fill="#313846" stroke="#899ab5" stroke-width="1.4"/>
      <circle cx="196" cy="138" r="14" fill="#232833" stroke="#899ab5" stroke-width="1.4"/>
      <!-- Original metal spring (coil hint) -->
      <g stroke="#b8c4d6" stroke-width="2" fill="none">
        <path d="M 218 168 L 226 196 M 228 168 L 236 196 M 238 168 L 246 196 M 248 168 L 256 196"/>
      </g>

      <!-- Highlighted crack fracture across thin left corner -->
      <path d="M -2 128 L 36 138 L 62 120 L 98 144 L 146 116 L 176 136" fill="none" stroke="#ff5e3a" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"/>
      <path d="M -2 128 L 36 138 L 62 120 L 98 144 L 146 116 L 176 136" fill="none" stroke="#ffd2c4" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>

      <!-- Callout pill for fracture -->
      <rect x="14" y="-18" width="194" height="32" rx="10" fill="#361812" stroke="#ff6d47" stroke-opacity="0.7"/>
      <text x="111" y="2.5" text-anchor="middle" fill="#ffb199" font-family="{FONT_TEXT}" font-size="12.5" font-weight="650">Thin corner cracked through</text>
      <line x1="92" y1="14" x2="92" y2="128" stroke="#ff6d47" stroke-dasharray="3 3" stroke-width="1.4"/>
    </g>

    <text x="24" y="458" fill="#9ea7b8" font-family="{FONT_TEXT}" font-size="13.5">Captures mounting hole centers, lever pivot, and spring pocket.</text>
  </g>

  <!-- Center Arrow -->
  <g transform="translate(574, 286)">
    <circle cx="26" cy="26" r="24" fill="#1e222c" stroke="#ff7a3c" stroke-opacity="0.55" stroke-width="1.6"/>
    <path d="M 16 26 L 35 26 M 28 18 L 36 26 L 28 34" fill="none" stroke="#ff9a66" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </g>

  <!-- RIGHT PANEL: Reinforced printable replacement -->
  <g transform="translate(640, 62)">
    <rect width="530" height="492" rx="22" fill="#171a22" stroke="#4cc47e" stroke-opacity="0.32"/>
    <text x="24" y="36" fill="#6ee09d" font-family="{FONT_MONO}" font-size="12" font-weight="700">2 · REINFORCED REPLACEMENT</text>
    <text x="24" y="60" fill="#eef1f6" font-family="{FONT_DISPLAY}" font-size="18" font-weight="700">Clean solid CAD with thickened stress zone</text>

    <g transform="translate(65, 118)">
      <!-- Clean solid CAD housing -->
      <rect x="0" y="24" width="400" height="224" rx="22" fill="url(#solidBody)" stroke="#a7b6ce" stroke-width="1.8"/>
      <!-- Reinforced gusseted wall highlighted in Counterpart orange -->
      <path d="M 4 102 L 96 102 C 110 102, 118 110, 118 124 L 118 164 C 118 178, 110 186, 96 186 L 4 186 Z"
            fill="url(#reinforce)" fill-opacity="0.32" stroke="#ff8a4f" stroke-width="2"/>
      <!-- 4 exact mounting holes preserved -->
      <circle cx="38" cy="62" r="14" fill="#14171d" stroke="#b9c6db" stroke-width="1.6"/>
      <circle cx="38" cy="210" r="14" fill="#14171d" stroke="#b9c6db" stroke-width="1.6"/>
      <circle cx="362" cy="62" r="14" fill="#14171d" stroke="#b9c6db" stroke-width="1.6"/>
      <circle cx="362" cy="210" r="14" fill="#14171d" stroke="#b9c6db" stroke-width="1.6"/>
      <!-- Center pocket & gusset fillets -->
      <rect x="92" y="54" width="222" height="164" rx="14" fill="#1d222c" stroke="#99a8bf" stroke-width="1.6"/>
      <!-- Lever arm -->
      <path d="M 192 124 L 318 110 C 334 108, 342 120, 332 132 L 298 148 L 192 152 Z" fill="#465061" stroke="#c3cfe3" stroke-width="1.6"/>
      <circle cx="196" cy="138" r="14" fill="#2c3340" stroke="#c3cfe3" stroke-width="1.6"/>
      <!-- Reused original metal spring pocket highlighted -->
      <rect x="210" y="162" width="56" height="40" rx="6" fill="#162b1f" stroke="#4cc47e" stroke-width="1.5"/>
      <g stroke="#8ce0ae" stroke-width="2.2" fill="none">
        <path d="M 218 168 L 226 196 M 228 168 L 236 196 M 238 168 L 246 196 M 248 168 L 256 196"/>
      </g>

      <!-- Callout 1: Reinforced corner -->
      <rect x="6" y="-18" width="206" height="32" rx="10" fill="#2f1c14" stroke="#ff8a4f" stroke-opacity="0.65"/>
      <text x="109" y="2.5" text-anchor="middle" fill="#ffc2a3" font-family="{FONT_TEXT}" font-size="12.5" font-weight="650">Reinforced fillet + wall boss</text>
      <line x1="68" y1="14" x2="68" y2="102" stroke="#ff8a4f" stroke-dasharray="3 3" stroke-width="1.4"/>

      <!-- Callout 2: Reused original spring -->
      <rect x="190" y="266" width="194" height="32" rx="10" fill="#14291d" stroke="#4cc47e" stroke-opacity="0.6"/>
      <text x="287" y="286.5" text-anchor="middle" fill="#a8e8c2" font-family="{FONT_TEXT}" font-size="12.5" font-weight="650">Original spring moves over</text>
      <line x1="238" y1="202" x2="238" y2="266" stroke="#4cc47e" stroke-dasharray="3 3" stroke-width="1.4"/>
    </g>

    <text x="24" y="458" fill="#9ea7b8" font-family="{FONT_TEXT}" font-size="13.5">Ready for PETG or ASA printing with verified clearances.</text>
  </g>
</svg>"""
    im = render_svg_to_image(svg, W, H).convert("RGB")
    out = MADE / "latch-scan-repair.webp"
    im.save(out, format="WEBP", quality=88, method=6)
    return out


def main() -> None:
    parser = argparse.ArgumentParser(description="Generate reproducible Counterpart site visual assets.")
    parser.add_argument(
        "--only",
        choices=["og-card", "tuning-peg-guard", "same-request", "snap-rail", "latch-repair"],
        help="Regenerate only one asset group to avoid unrelated asset churn.",
    )
    args = parser.parse_args()

    MADE.mkdir(parents=True, exist_ok=True)
    builders = {
        "og-card": lambda: [build_og_card()],
        "tuning-peg-guard": lambda: list(build_tuning_peg_guard()),
        "same-request": lambda: [build_same_request_diagram()],
        "snap-rail": lambda: [build_snap_rail_section()],
        "latch-repair": lambda: [build_latch_scan_repair()],
    }
    selected = [args.only] if args.only else list(builders.keys())
    outputs: list[Path] = []
    for key in selected:
        outputs.extend(builders[key]())
    for path in outputs:
        im = Image.open(path)
        n_frames = getattr(im, "n_frames", 1)
        anim_note = f", {n_frames} frames" if n_frames > 1 else ""
        print(f"OK  {path.relative_to(REPO_ROOT)}  {im.size[0]}x{im.size[1]}  {im.format}{anim_note}  ({path.stat().st_size / 1024:.1f} KB)")


if __name__ == "__main__":
    main()
