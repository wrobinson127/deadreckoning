"""The write-up analysis runs clean on the current archive, and its stat logic
is guarded. Reads committed aggregates; no chart rendering here (fast, no I/O)."""
import json
import os

from analysis import analyze
from pipeline.paths import repo_path


def test_a_region_is_judged_by_the_days_before_only():
    dates = [f"2024-01-{d:02d}" for d in range(1, 13)] + ["2024-03-20"]
    r = [0.1] * 10 + [None, 0.5, 0.5]   # a null (no-coverage) day inside the window
    m, s = analyze.region_normals(dates, r)
    assert m[:7] == [None] * 7          # fewer than BASELINE_MIN_DAYS before it
    assert m[7] is not None
    assert abs(m[11] - 0.1) < 1e-9      # its own 0.5 is not in its normal
    assert m[12] is None                # everything earlier is over 60 days back


def test_the_analysis_has_no_rule_of_its_own():
    src = open(repo_path("analysis", "analyze.py"), encoding="utf-8").read()
    assert "baselines.normal_before(" in src and "baselines.score(" in src
    assert "BASELINE_" not in src


def test_classify_quadrants():
    rows = {
        "a": {"mean_interference": 0.80, "spikiness_std": 0.01},  # chronic
        "b": {"mean_interference": 0.80, "spikiness_std": 0.30},  # volatile
        "c": {"mean_interference": 0.02, "spikiness_std": 0.30},  # episodic
        "d": {"mean_interference": 0.02, "spikiness_std": 0.01},  # quiet
    }
    analyze.classify(rows)
    assert rows["a"]["classification"] == "chronic"
    assert rows["b"]["classification"] == "volatile"
    assert rows["c"]["classification"] == "episodic"
    assert rows["d"]["classification"] == "quiet"


def test_region_stats_runs_on_current_archive():
    regions = analyze.load_regions()
    assert regions, "no committed region series to analyze"
    rows, _ = analyze.region_stats(regions, analyze.load_events())
    analyze.classify(rows)
    assert rows, "region_stats produced no rows"
    for r in rows.values():
        assert 0.0 <= r["mean_interference"] <= 1.0
        assert 0.0 <= r["peak_ratio"] <= 1.0
        assert r["classification"] in {"chronic", "episodic", "quiet", "volatile"}
        assert r["n_events_in_window"] <= r["n_events_total"]


def test_committed_stats_json_is_wellformed_and_honest():
    p = repo_path("site", "assets", "analysis", "stats.json")
    if not os.path.exists(p):
        return  # figures not regenerated in this checkout
    d = json.load(open(p, encoding="utf-8"))
    for k in ("archive", "regions", "distribution", "events", "small_sample_note"):
        assert k in d, f"stats.json missing {k}"
    assert d["archive"]["n_days"] >= 1
    # the honesty guardrail must state its own limits, not a significance claim
    note = d["small_sample_note"].lower()
    assert "illustrative" in note and "no significance" in note


def test_committed_stats_json_carries_client_render_contract():
    """The interactive write-up charts render client-side from stats.json, so the
    file must carry the per-region series (with its normal) and the pre-binned
    distribution the browser needs. Guards site/js/writeup.js's data binding."""
    p = repo_path("site", "assets", "analysis", "stats.json")
    if not os.path.exists(p):
        return  # figures not regenerated in this checkout
    d = json.load(open(p, encoding="utf-8"))
    assert d.get("featured"), "no featured regions for the region panels"
    for rid, r in d["regions"].items():
        s = r.get("series")
        assert s, f"region {rid} has no series for the client line chart"
        pt = s[0]
        for k in ("d", "r", "bm", "bs"):        # date, ratio, baseline mean/std
            assert k in pt, f"series point in {rid} missing {k}"
        # ratio and baseline are numbers-or-null (no strings, no interpretation)
        for k in ("r", "bm", "bs"):
            assert pt[k] is None or isinstance(pt[k], (int, float))
    bins = d["distribution"].get("bins")
    assert bins, "distribution has no pre-binned counts for the client histogram"
    b0 = bins[0]
    for k in ("x0", "x1", "c"):
        assert k in b0, f"distribution bin missing {k}"
    assert all(b["c"] >= 0 for b in bins)
