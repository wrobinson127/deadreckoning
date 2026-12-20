"""
What is normal for a hex, and how far each day is from it.

A hex on a given day is judged against its own normal: the mean and standard
deviation of ``bad_ratio`` over its most recent qualifying days BEFORE that day.
A day qualifies when the hex met the minimum-aircraft floor. The rule, all of it
in config.py:

  - at most BASELINE_WINDOW_DAYS qualifying days, never the day itself;
  - none more than BASELINE_MAX_AGE_DAYS days before it;
  - at least BASELINE_MIN_DAYS of them, or there is no normal and no score.

``normal_before`` is the only place that rule is written. The nightly, both
backfills and analysis/analyze.py all use it.

Output: data/scores/<day>.json.gz, one per daily file. Daily files are never edited.
    {"day": "2026-12-18", "daily": "<hash of that day's file>", "rule": "...",
     "z": [12, null, -3, ...]}
``z`` follows the order of the daily file's records, in tenths of a standard
deviation rounded down, so 10 or more always means a score of at least 1. null
is a hex with too few aircraft that day, or too few days to have a normal.
"""
from __future__ import annotations

import glob
import hashlib
import math
import os
from bisect import bisect_left
from datetime import date

from . import config as C, dailyio
from .paths import repo_path


def normal_before(days: "list[int]", values: "list[float]", day: int) -> "tuple[float, float] | None":
    """(mean, std) of the qualifying days that ``day`` is judged against, or None.

    ``days`` are day numbers in ascending order, ``values`` the ratio on each.
    Entries on or after ``day`` are ignored, so a whole series can be passed.
    """
    end = bisect_left(days, day)
    start = max(0, end - C.BASELINE_WINDOW_DAYS,
                bisect_left(days, day - C.BASELINE_MAX_AGE_DAYS, 0, end))
    n = end - start
    if n < C.BASELINE_MIN_DAYS:
        return None
    window = values[start:end]
    mean = sum(window) / n
    return mean, math.sqrt(sum((v - mean) ** 2 for v in window) / n)


def score(value: float, normal: "tuple[float, float]") -> float:
    """Standard deviations above normal. Rounded far past any real precision, so
    a value exactly on a limit is not moved off it by floating-point error."""
    mean, std = normal
    return round((value - mean) / max(std, C.BASELINE_STD_FLOOR), 9)


def day_number(day: str) -> int:
    return date.fromisoformat(day).toordinal()


def rule_id() -> str:
    return "-".join(str(v) for v in (C.BASELINE_WINDOW_DAYS, C.BASELINE_MIN_DAYS, C.BASELINE_MAX_AGE_DAYS,
                                     C.BASELINE_STD_FLOOR, C.MIN_AIRCRAFT_FLOOR))


def scores_path(day: str) -> str:
    return repo_path(C.SCORES_TEMPLATE.format(date=day))


def daily_hash(day: str) -> str:
    """Ties a score file to the exact daily file it was made from."""
    with open(dailyio.daily_path(day), "rb") as fh:
        return hashlib.sha256(fh.read()).hexdigest()[:16]


def stale_days(days: "list[str]") -> "list[str]":
    """Days whose score file is missing, unreadable, made from another version of
    the daily file or by another rule; and scored days whose daily file is gone."""
    scored = {dailyio.day_of(p) for p in glob.glob(repo_path("data", "scores", "*.json.gz"))}
    rule, out = rule_id(), []
    for day in days:
        if day in scored:
            try:
                s = dailyio.read_daily(scores_path(day))
                if s["daily"] == daily_hash(day) and s["rule"] == rule:
                    continue
            except (OSError, EOFError, ValueError, KeyError, TypeError):
                pass
        out.append(day)
    return sorted(out + list(scored - set(days)))


def compute_scores(targets: "set[str]", days: "list[str]") -> "dict[str, dict]":
    """Score files for ``targets``, reading only the days they can depend on."""
    want = sorted(day_number(d) for d in targets)
    rule, out = rule_id(), {}
    history: "dict[str, tuple[list[int], list[float]]]" = {}
    keep = C.BASELINE_WINDOW_DAYS
    for day in days:
        n = day_number(day)
        i = bisect_left(want, n)
        if i == len(want) or want[i] - n > C.BASELINE_MAX_AGE_DAYS:
            continue
        target, z = day in targets, []
        for r in dailyio.read_daily(dailyio.daily_path(day)):
            if r["n_aircraft"] < C.MIN_AIRCRAFT_FLOOR:
                z.append(None)
                continue
            seen_days, seen = history.setdefault(r["hex"], ([], []))
            if target:
                normal = normal_before(seen_days, seen, n)
                z.append(None if normal is None else math.floor(score(r["bad_ratio"], normal) * 10))
            seen_days.append(n)
            seen.append(r["bad_ratio"])
            if len(seen) > 2 * keep:   # older ones can no longer count
                del seen_days[:-keep], seen[:-keep]
        if target:
            out[day] = {"day": day, "daily": daily_hash(day), "rule": rule, "z": z}
    return out


def write_scores() -> "list[str]":
    """Bring data/scores/ up to date with the daily files; return the days scored.

    A daily file that is new, re-run or gone changes the normal of every day up
    to BASELINE_MAX_AGE_DAYS after it, so all of those are scored again.
    """
    days = [dailyio.day_of(p) for p in dailyio.daily_paths()]
    stale = stale_days(days)
    if not stale:
        return []
    changed = [day_number(d) for d in stale]
    targets = set()
    for day in days:
        n = day_number(day)
        i = bisect_left(changed, n - C.BASELINE_MAX_AGE_DAYS)
        if i < len(changed) and changed[i] <= n:
            targets.add(day)
    files = compute_scores(targets, days)
    # Latest first: a run that dies part-way leaves the changed day itself stale,
    # so the next run scores everything after it again.
    for day in sorted(targets | (set(stale) - set(days)), reverse=True):
        if day in files:
            dailyio.write_gz(scores_path(day), files[day])
        else:
            os.remove(scores_path(day))
    return sorted(targets)


if __name__ == "__main__":
    print(f"scored {len(write_scores())} days")
