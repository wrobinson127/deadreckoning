"""Each day is judged by the cell's own earlier days, and by nothing else."""
from __future__ import annotations

import os
import random
from datetime import date, timedelta
from types import SimpleNamespace

import pytest

from pipeline import backfill, baselines as B, config as C, dailyio, deep_backfill
from pipeline.paths import repo_path

START = date(2024, 1, 1)


def _day(i):
    return (START + timedelta(days=i)).isoformat()


# ---- the rule ---------------------------------------------------------------
def test_a_hand_worked_day():
    # Seven earlier days: 10, 20, 30, 10, 20, 30, 20 percent. Mean 20.
    # Squares of the gaps: 100, 0, 100, 100, 0, 100, 0 = 400; 400 / 7 = 57.14;
    # square root 7.56. A day at 50 percent is 30 / 7.56 = 3.97 above normal.
    mean, std = B.normal_before(list(range(7)), [.1, .2, .3, .1, .2, .3, .2], 7)
    assert mean == pytest.approx(0.20) and std == pytest.approx(0.0756, abs=5e-5)
    assert B.score(0.5, (mean, std)) == pytest.approx(3.97, abs=0.005)


def test_a_day_sees_neither_itself_nor_the_future():
    days = list(range(40))
    past = [0.1] * 20
    want = B.normal_before(days[:20], past, 20)
    for rest in ([0.9] * 20, [0.0] * 20):
        assert B.normal_before(days, past + rest, 20) == want
    assert want[0] == pytest.approx(0.1)


def test_only_the_latest_28_days_count():
    n = C.BASELINE_WINDOW_DAYS
    assert B.normal_before(list(range(n + 1)), [1.0] + [0.2] * n, n + 1)[0] == pytest.approx(0.2)


def test_nothing_older_than_60_days_counts():
    cap = C.BASELINE_MAX_AGE_DAYS
    days = list(range(7))                                     # day 0 is the oldest
    assert B.normal_before(days, [0.2] * 7, cap) is not None  # day 0 is exactly 60 days back
    assert B.normal_before(days, [0.2] * 7, cap + 1) is None  # 61 back: six left
    assert B.normal_before(days + [7], [1.0] + [0.2] * 7, cap + 1)[0] == pytest.approx(0.2)


def test_fewer_than_seven_days_is_no_normal():
    assert B.normal_before(list(range(6)), [0.2] * 6, 6) is None
    assert B.normal_before([], [], 6) is None


def test_a_reading_exactly_on_the_limit_is_flagged():
    # 0.02 above a flat normal is a score of exactly 1; floating point gives
    # 0.12 - 0.1 = 0.01999..., which must not turn the cell grey.
    normal = B.normal_before(list(range(10)), [0.1] * 10, 10)
    assert (0.12 - 0.1) / C.BASELINE_STD_FLOOR < 1 <= B.score(0.12, normal)
    assert B.score(0.1199, normal) < C.UNUSUAL_Z


# ---- the files --------------------------------------------------------------
def _records(i):
    """A day of five cells: A noisy, B often under the aircraft floor, C seen for
    only six days, D seen again after a long gap, E flat at the limit."""
    rnd = random.Random(i)
    rows = [("A", 20, round(rnd.random(), 4)), ("B", rnd.choice([3, 4, 9]), round(rnd.random() / 5, 4)),
            ("E", 10, 0.12 if i % 9 == 8 else 0.1)]
    if i >= 94:
        rows.append(("C", 8, 0.5))
    if i < 10 or i >= 80:
        rows.append(("D", 8, round(rnd.random(), 4)))
    rnd.shuffle(rows)
    return [{"hex": h, "n_aircraft": n, "bad_ratio": r} for h, n, r in rows]


@pytest.fixture
def archive(tmp_path, monkeypatch):
    monkeypatch.setattr(C, "DAILY_TEMPLATE", str(tmp_path / "daily") + "/{date}.json.gz")
    here = lambda *p: os.path.join(tmp_path, *p[1:]) if p[0] == "data" else p[0]  # noqa: E731
    monkeypatch.setattr(dailyio, "repo_path", here)
    monkeypatch.setattr(B, "repo_path", here)
    monkeypatch.setattr(C, "SCORES_TEMPLATE", str(tmp_path / "scores") + "/{date}.json.gz")
    return SimpleNamespace(
        add=lambda *idx: [dailyio.write_daily(_day(i), _records(i)) for i in idx],
        files=lambda: {p.name: p.read_bytes() for p in (tmp_path / "scores").glob("*.gz")},
        wipe=lambda: [p.unlink() for p in (tmp_path / "scores").glob("*.gz")],
        z=lambda i: dict(zip([r["hex"] for r in _records(i)], dailyio.read_daily(B.scores_path(_day(i)))["z"])))


def test_a_score_file_matches_its_day(archive):
    archive.add(*range(100))
    assert len(B.write_scores()) == 100
    s = dailyio.read_daily(B.scores_path(_day(99)))
    assert s["day"] == _day(99) and s["daily"] == B.daily_hash(_day(99)) and len(s["z"]) == len(_records(99))
    assert archive.z(99)["C"] is None                 # five earlier days: too few to tell
    assert archive.z(6)["A"] is None and archive.z(7)["A"] is not None
    assert archive.z(80)["D"] is None                 # its earlier days are over 60 days back
    assert archive.z(8)["E"] == 10                    # exactly 1 above normal is flagged
    low = [i for i in range(60, 100) for r in _records(i) if r["hex"] == "B" and r["n_aircraft"] < 5]
    assert low and all(archive.z(i)["B"] is None for i in low)


def test_stored_scores_round_down(archive):
    archive.add(*range(60))
    B.write_scores()
    days = list(range(60))
    vals = [next(r["bad_ratio"] for r in _records(i) if r["hex"] == "A") for i in days]
    for i in range(7, 60):
        exact = B.score(vals[i], B.normal_before(days, vals, i))
        assert 0 <= exact * 10 - archive.z(i)["A"] < 1 + 1e-6
        assert (exact >= 1) == (archive.z(i)["A"] >= 10)


def test_nightly_and_backfill_write_the_same_files(archive):
    late = {30, 71}                                   # released after the days that follow them
    for i in range(100):                              # one night at a time
        if i not in late:
            archive.add(i)
            B.write_scores()
        if i - 2 in late:
            archive.add(i - 2)
            B.write_scores()
    nightly = archive.files()
    archive.wipe()
    B.write_scores()                                  # the whole archive in one go
    assert len(nightly) == 100 and archive.files() == nightly


def test_a_late_or_changed_day_rescores_the_60_days_after_it(archive):
    archive.add(*(i for i in range(100) if i != 20))
    B.write_scores()
    assert B.write_scores() == []                     # nothing to do, nothing written
    archive.add(20)
    assert B.write_scores() == [_day(i) for i in range(20, 81)]
    dailyio.write_daily(_day(50), _records(50)[:-1])
    assert B.write_scores() == [_day(i) for i in range(50, 100)]
    os.remove(dailyio.daily_path(_day(50)))
    B.write_scores()
    after = archive.files()
    assert _day(50) + ".json.gz" not in after
    archive.wipe()
    B.write_scores()
    assert archive.files() == after


def test_a_broken_score_file_or_a_new_rule_is_rescored(archive, monkeypatch):
    archive.add(*range(30))
    B.write_scores()
    good = archive.files()
    with open(B.scores_path(_day(12)), "wb") as fh:
        fh.write(b"half")
    assert _day(12) in B.write_scores() and archive.files() == good
    monkeypatch.setattr(C, "BASELINE_MAX_AGE_DAYS", 90)
    assert len(B.write_scores()) == 30


def test_both_backfills_write_scores(monkeypatch):
    for mod, run in ((backfill, None), (deep_backfill, deep_backfill._derive)):
        assert mod.baselines is B
        if run:
            called = []
            monkeypatch.setattr(B, "write_scores", lambda: called.append(1))
            monkeypatch.setattr(mod.regions, "build_region_series", lambda: None)
            monkeypatch.setattr(mod.build_site_data, "build_all", lambda: None)
            run("test")
            assert called


def test_every_committed_day_has_its_scores():
    days = [dailyio.day_of(p) for p in dailyio.daily_paths()]
    assert B.stale_days(days) == [], "run: python -m pipeline.baselines"
    for day in (days[0], "2024-06-01", days[-1]):
        recs, z = dailyio.read_daily(dailyio.daily_path(day)), dailyio.read_daily(B.scores_path(day))["z"]
        assert len(recs) == len(z)
        assert all(v is None for r, v in zip(recs, z) if r["n_aircraft"] < C.MIN_AIRCRAFT_FLOOR)
        assert (day == days[0]) == all(v is None for v in z)
