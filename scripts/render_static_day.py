#!/usr/bin/env python3
"""Render a static picture of the latest archived day for visitors without WebGL.

    PYTHONPATH=. python scripts/render_static_day.py [--out PATH] [--theme dark|light]

The map page shows this image when the browser cannot start the WebGL map.
It draws the default Degraded % view with the same rules as the live map:
  - cells below MIN_AIRCRAFT_FLOOR are a hatch, never a value;
  - quiet cells (fewer than QUIET_MAX degraded) get the faint "watched" carpet;
  - degraded cells get the ramp, never the carpet, and never fainter than DEGRADED_OP;
  - bare ground (no cell) is left as ground.
No basemap is drawn (the job runs offline), so the cells themselves are the
only geography. Framing matches the live map's opening view (Baltic hotspot).

The nightly workflow runs this while assembling the Pages artifact, so the
picture always shows the newest day. It writes only to --out; nothing is
committed. Reads committed aggregates through pipeline.dailyio.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

import matplotlib

matplotlib.use("Agg")
import h3  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.collections import PolyCollection  # noqa: E402
from matplotlib.colors import LinearSegmentedColormap, to_rgba  # noqa: E402

from pipeline import config as C, dailyio  # noqa: E402
from pipeline.paths import repo_path  # noqa: E402

# Mirrors site/js/color.js and the THEME palette in site/js/app.js.
THEMES = {
    "dark": {
        "bg": "#0a0c0f", "quiet": "#6aa79c", "quiet_op": 0.14,
        "hatch": (150 / 255, 165 / 255, 180 / 255, 0.55),
        "raw": ["#8e4e3c", "#9a4a34", "#b0401e", "#cc3d18", "#ef6f1c", "#f9a838", "#fbd66b", "#fdf1b8"],
        "airspace": "#b39ddb",
    },
    "light": {
        "bg": "#e9edf2", "quiet": "#3f9184", "quiet_op": 0.24,
        "hatch": (40 / 255, 52 / 255, 68 / 255, 0.35),
        "raw": ["#ead9bc", "#eeb85e", "#e07d22", "#c6401a", "#961c0f", "#5c0c06"],
        "airspace": "#6d4fb0",
    },
}
RAW_GAMMA = 0.6            # app.js RAW_GAMMA
FILL_OP_MAX = 0.72         # app.js FILL_OP_MAX
QUIET_MAX = 0.1     # the same two limits as site/js/app.js
DEGRADED_OP = 0.3
# Opening view of the live map: center [26, 55], zoom 4.3 at about 1440x860.
EXTENT = (6.0, 46.0, 47.5, 62.5)   # lon0, lon1 (centre only), lat0, lat1


def _ring(cell: str):
    pts = [(lng, lat) for lat, lng in h3.cell_to_boundary(cell)]
    lo = min(p[0] for p in pts)
    hi = max(p[0] for p in pts)
    if hi - lo > 180:   # antimeridian: keep the ring contiguous
        pts = [(x + 360 if x < 0 else x, y) for x, y in pts]
    return pts


def render(out: str, theme: str = "dark", width_px: int = 1440, height_px: int = 860) -> str:
    T = THEMES[theme]
    with open(repo_path("data", "manifest.json"), encoding="utf-8") as f:
        days = json.load(f)["days"]
    day = days[-1]
    records = dailyio.read_daily(dailyio.daily_path(day))
    ramp = LinearSegmentedColormap.from_list("raw", T["raw"])

    quiet, fill, fill_c, insuf = [], [], [], []
    lon0, lon1, lat0, lat1 = EXTENT
    for r in records:
        ring = _ring(r["hex"])
        xs = [p[0] for p in ring]
        ys = [p[1] for p in ring]
        if max(xs) < lon0 - 12 or min(xs) > lon1 + 12 or max(ys) < lat0 - 4 or min(ys) > lat1 + 4:
            continue
        na = int(r.get("n_aircraft") or 0)
        if na < C.MIN_AIRCRAFT_FLOOR:
            insuf.append(ring)
            continue
        ratio = max(0.0, min(1.0, float(r.get("bad_ratio") or 0)))
        if ratio < QUIET_MAX:
            quiet.append(ring)
        t = ratio ** RAW_GAMMA
        if t > 0:
            rgba = list(ramp(t))
            rgba[3] = FILL_OP_MAX * t if ratio < QUIET_MAX else max(DEGRADED_OP, FILL_OP_MAX * t)
            fill.append(ring)
            fill_c.append(tuple(rgba))

    dpi = 100
    fig = plt.figure(figsize=(width_px / dpi, height_px / dpi), dpi=dpi)
    ax = fig.add_axes([0, 0, 1, 1])
    fig.patch.set_facecolor(T["bg"])
    ax.set_facecolor(T["bg"])
    ax.add_collection(PolyCollection(quiet, facecolors=to_rgba(T["quiet"], T["quiet_op"]),
                                     edgecolors="none"))
    ax.add_collection(PolyCollection(fill, facecolors=fill_c, edgecolors="none"))
    ax.add_collection(PolyCollection(insuf, facecolors="none", edgecolors=T["hatch"],
                                     hatch="////", linewidths=0))
    # Plate carree stretched by 1/cos(lat) (about 1/0.6 here) so shapes read
    # close to the web map; the longitude span follows from the frame's shape.
    aspect = 1 / 0.6
    cx = (lon0 + lon1) / 2
    half = (width_px / height_px) * (lat1 - lat0) * aspect / 2
    # Airspace context outlines (closed / reduced coverage / test areas), dashed
    # violet as on the live map, so blind airspace never reads as plain ground.
    try:
        with open(repo_path("content", "airspace.geojson"), encoding="utf-8") as f:
            zones = json.load(f).get("features", [])
    except (OSError, ValueError):
        zones = []
    for z in zones:
        g = z.get("geometry") or {}
        polys = [g["coordinates"]] if g.get("type") == "Polygon" else \
            (g["coordinates"] if g.get("type") == "MultiPolygon" else [])
        for poly in polys:
            for ring in poly[:1]:
                ax.plot([p[0] for p in ring], [p[1] for p in ring], color=T["airspace"],
                        linewidth=1.3, linestyle=(0, (4, 2.5)), alpha=0.9)
    ax.set_xlim(cx - half, cx + half)
    ax.set_ylim(lat0, lat1)
    ax.set_aspect(aspect)
    ax.set_axis_off()
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    fig.savefig(out, dpi=dpi, facecolor=T["bg"])
    plt.close(fig)
    # The page reads the date from this sidecar so the caption never drifts.
    with open(os.path.splitext(out)[0] + ".json", "w", encoding="utf-8") as f:
        json.dump({"day": day, "theme": theme}, f)
    return day


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--out", default=repo_path("site", "assets", "static-day.png"))
    ap.add_argument("--theme", default="dark", choices=sorted(THEMES))
    a = ap.parse_args(argv)
    day = render(a.out, a.theme)
    print(f"static day {day} -> {a.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
