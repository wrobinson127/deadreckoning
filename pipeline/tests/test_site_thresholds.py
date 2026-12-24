"""The limits the map draws by come from pipeline/config.py, through the manifest."""
from __future__ import annotations

import json
import re

from pipeline import build_site_data, config as C, dailyio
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
        assert [m[f"baseline_{k}_days"] for k in ("window", "min", "max_age")] == \
            [C.BASELINE_WINDOW_DAYS, C.BASELINE_MIN_DAYS, C.BASELINE_MAX_AGE_DAYS]


def test_app_reads_the_manifest_and_its_fallbacks_agree():
    js = _read("site", "js", "app.js")
    for name, key, value in (("quietMax", "quiet_max", C.QUIET_MAX), ("unusualZ", "unusual_z", C.UNUSUAL_Z),
                             ("floor", "min_aircraft_floor", C.MIN_AIRCRAFT_FLOOR),
                             ("baseWindow", "baseline_window_days", C.BASELINE_WINDOW_DAYS),
                             ("baseMaxAge", "baseline_max_age_days", C.BASELINE_MAX_AGE_DAYS)):
        assert f"state.{name} = manifest.{key}" in js
        assert float(re.search(rf"^    {name}: ([0-9.]+),", js, re.M).group(1)) == value
    assert "QUIET_MAX" not in js and "UNUSUAL_Z" not in js
    assert re.search(r"const AREA_RES = (\d+);", js).group(1) == str(C.H3_RESOLUTION)


def test_static_picture_uses_the_same_limits():
    py = _read("scripts", "render_static_day.py")
    assert "C.QUIET_MAX" in py and not re.search(r"^QUIET_MAX", py, re.M)
    op = r"DEGRADED_OP = ([0-9.]+)"
    assert re.search(op, py).group(1) == re.search(op, _read("site", "js", "app.js")).group(1)


def test_the_words_match_the_limits():
    assert C.QUIET_MAX == 0.1 and C.UNUSUAL_Z == 1 and C.MIN_AIRCRAFT_FLOOR == 5
    for page in ("index.html", "methodology.html"):
        text = " ".join(_read("site", page).split())
        assert "fewer than 1 in 10" in text
    for words in (f"Up to {C.BASELINE_WINDOW_DAYS} days, never the day itself", f"At least {C.BASELINE_MIN_DAYS} days",
                  f"None more than {C.BASELINE_MAX_AGE_DAYS} days before", f"its first {C.BASELINE_MIN_DAYS} days have no scores"):
        assert words in text, words


def test_the_count_of_checks_comes_from_the_data():
    """A check is one area on one day with at least MIN_AIRCRAFT_FLOOR aircraft."""
    trend, days = json.loads(_read("data", "trend.json")), json.loads(_read("data", "manifest.json"))["days"]
    assert [d["date"] for d in trend["series"]] == days
    for d in (trend["series"][0], trend["series"][-1]):
        recs = dailyio.read_daily(dailyio.daily_path(d["date"]))
        assert d["measured"] == sum(r["n_aircraft"] >= C.MIN_AIRCRAFT_FLOOR for r in recs)
    html, js = _read("site", "methodology.html"), _read("site", "js", "methodology.js")
    assert 'id="checks" hidden' in html and "d.measured" in js and "daily GPS checks since " in js
    assert not re.search(r"[0-9] million", html + js), "never typed by hand"
    assert f"one area on one day, with at least {C.MIN_AIRCRAFT_FLOOR} aircraft" in " ".join(_read("site", "methodology.html").split())


def test_nothing_reads_the_old_single_normal():
    for f in ("site/js/app.js", "pipeline/backfill.py", "pipeline/deep_backfill.py", "analysis/analyze.py", "README.md", "CLAUDE.md"):
        assert "baselines.json" not in _read(*f.split("/")), f
