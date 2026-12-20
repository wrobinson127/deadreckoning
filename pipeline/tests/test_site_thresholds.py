"""The limits the map draws by come from pipeline/config.py, through the manifest."""
from __future__ import annotations

import json
import re

from pipeline import build_site_data, config as C
from pipeline.paths import repo_path


def _read(*parts):
    with open(repo_path(*parts), encoding="utf-8") as fh:
        return fh.read()


def test_manifest_carries_the_config_limits():
    built, committed = build_site_data.build_manifest(), json.loads(_read("data", "manifest.json"))
    for m in (built, committed):
        assert m["quiet_max"] == C.QUIET_MAX
        assert m["unusual_z"] == C.UNUSUAL_Z
        assert m["min_aircraft_floor"] == C.MIN_AIRCRAFT_FLOOR


def test_app_reads_the_manifest_and_its_fallbacks_agree():
    js = _read("site", "js", "app.js")
    for name, key, value in (("quietMax", "quiet_max", C.QUIET_MAX), ("unusualZ", "unusual_z", C.UNUSUAL_Z),
                             ("floor", "min_aircraft_floor", C.MIN_AIRCRAFT_FLOOR)):
        assert f"state.{name} = manifest.{key}" in js
        assert float(re.search(rf"^    {name}: ([0-9.]+),", js, re.M).group(1)) == value
    assert float(re.search(r"^    baseDays: ([0-9]+),", js, re.M).group(1)) == C.BASELINE_WINDOW_DAYS
    assert "QUIET_MAX" not in js and "UNUSUAL_Z" not in js


def test_static_picture_uses_the_same_limits():
    py = _read("scripts", "render_static_day.py")
    assert "C.QUIET_MAX" in py and not re.search(r"^QUIET_MAX", py, re.M)
    op = r"DEGRADED_OP = ([0-9.]+)"
    assert re.search(op, py).group(1) == re.search(op, _read("site", "js", "app.js")).group(1)


def test_the_words_match_the_limits():
    assert C.QUIET_MAX == 0.1 and C.BASELINE_WINDOW_DAYS == 28, "the key and Methodology say 1 in 10 and 28-day"
    for page in ("index.html", "methodology.html"):
        text = " ".join(_read("site", page).split())
        assert "fewer than 1 in 10" in text and "most recent 28-day normal" in text
