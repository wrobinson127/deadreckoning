"""
DeadReckoning — central configuration.

ALL tunable constants live here. Nothing downstream (parse/aggregate/baselines/
regions/frontend-data) should hard-code a threshold. This is a hard convention:
if you find yourself typing a magic number elsewhere, it belongs in this file.

Values chosen in Phase 0 are documented in docs/verification_report.md and
docs/METHODOLOGY.md, including their sensitivity. Every choice here that lacks a
strong empirical basis is a FLAG_FOR_REVIEW item in the self-audit.
"""

from __future__ import annotations

# --- Spatial aggregation -----------------------------------------------------
# H3 resolution for daily aggregation. res 4 ~ 1770 km^2 average hex area
# (edge ~22 km). Handoff default; res 5 (~252 km^2) considered only if the
# sample day shows it fits the per-day size budget — decision gate, not silent.
H3_RESOLUTION = 4

# --- NIC / integrity thresholds ----------------------------------------------
# Navigation Integrity Category scale is 0..11 (DO-260B). Lower NIC => larger
# containment radius (rc) => worse position integrity. GNSS interference drives
# NIC down. A report is "degraded" when nic <= NIC_DEGRADED_MAX.
# Default nic <= 6 corresponds to rc > ~1 km (NIC 7 => rc < 370 m; NIC 6 =>
# rc < 1111 m). Calibrated against the Phase 0 sample day so chronic zones read
# and quiet zones stay quiet. See METHODOLOGY.md for sensitivity.
NIC_DEGRADED_MAX = 6

# NIC is only meaningful when present. Reports with nic == None are ignored for
# the degraded/clean tally (they still may count toward coverage elsewhere).
# ADS-B version handling: NIC semantics are effectively consistent for our
# coarse "<=6 is degraded" rule across versions 0/1/2, but we record the version
# distribution in Phase 0 and note any anomalies. Version 0 nic is derived from
# the "type code" and is treated identically for this coarse threshold.

# --- Per-aircraft classification within a hex --------------------------------
# An aircraft is counted "bad" in a hex if the MAJORITY of its degraded-eligible
# reports in that hex are degraded (nic <= NIC_DEGRADED_MAX). This is the
# aircraft-level, not report-level, unit — one jet lingering does not dominate.
BAD_AIRCRAFT_MAJORITY = 0.5  # strictly greater-than this fraction => bad

# --- Affected-flights schema (per degraded hex) ------------------------------
# A degraded hex carries up to FLIGHTS_TOP_N of the aircraft that were counted
# "bad" there (majority-degraded), each as {ic, cs, t0, t1, nd}: ICAO, public
# callsign, first/last degraded-report unix-seconds, and #degraded reports.
# Attached ONLY to hexes at/above FLIGHTS_MIN_BAD_RATIO that also meet the
# aircraft floor — this bounds the size to the visually significant hexes and
# keeps quiet/corridor hexes byte-for-byte unchanged. Callsigns are public ADS-B
# broadcast data (see docs/METHODOLOGY.md).
FLIGHTS_TOP_N = 10
FLIGHTS_MIN_BAD_RATIO = 0.5

# --- Minimum-sample guard ----------------------------------------------------
# Hexes with fewer than this many unique aircraft render as "insufficient data"
# and NEVER as a ratio/color. This structurally encodes the FR24 inference rule:
# interference is inferred from MULTIPLE proximate aircraft, not single reports.
MIN_AIRCRAFT_FLOOR = 5

# --- Confidence tiers (by unique aircraft count in hex) -----------------------
# Calibrated on the sample day; documented in METHODOLOGY.md.
CONFIDENCE_HIGH_MIN = 10   # >= 10 unique aircraft
CONFIDENCE_MEDIUM_MIN = 5  # 5..9 ; below MIN_AIRCRAFT_FLOOR => "insufficient"


def confidence_tier(n_aircraft: int) -> str:
    """Map unique-aircraft count to a confidence tier string."""
    if n_aircraft >= CONFIDENCE_HIGH_MIN:
        return "high"
    if n_aircraft >= CONFIDENCE_MEDIUM_MIN:
        return "medium"
    return "insufficient"


# --- Trend strip (site) ------------------------------------------------------
# The always-visible bottom trend strip plots one point per UTC day: how many
# measured cells were "strongly degraded" that day. A cell counts as strong at
# or above this bad_ratio (a clear bloom, not corridor haze). Feeds data/trend.json.
TREND_STRONG_RATIO = 0.5

# --- Quiet and unusual (site) ------------------------------------------------
# A measured cell is drawn as quiet only below this bad_ratio. 0.10 is one step
# above the highest cell in the central US quiet control on the reference day
# (0.098, docs/verification_report.md). Quiet does not mean zero.
QUIET_MAX = 0.10
# Anomaly view: below this z-score a degraded cell is drawn as degraded but not
# unusual. Both reach the site through data/manifest.json.
UNUSUAL_Z = 1.0

# --- Baselines & anomaly -----------------------------------------------------
# A hex on a given day is judged against its own normal: the mean/std of bad_ratio
# over its most recent qualifying days before that day (pipeline/baselines.py).
# These three are judgment calls, set out on site/methodology.html.
BASELINE_WINDOW_DAYS = 28    # at most this many qualifying days
BASELINE_MIN_DAYS = 7        # fewer than this: no normal, so no score
BASELINE_MAX_AGE_DAYS = 60   # none more than this many days back
# Floor on std when computing z-scores, to avoid divide-by-tiny on very stable
# hexes (in bad_ratio units, i.e. 0..1).
BASELINE_STD_FLOOR = 0.02

# --- Parsing / filtering -----------------------------------------------------
# Valid latitude/longitude bounds; anything outside is dropped as corrupt.
LAT_MIN, LAT_MAX = -90.0, 90.0
LON_MIN, LON_MAX = -180.0, 180.0

# Ground positions are excluded: readsb encodes them as the string "ground" at
# point index 3. Airborne positions carry a numeric altitude.
GROUND_ALT_SENTINEL = "ground"

# Point array indices (readsb trace format; see wiedehopf README-json.md).
IDX_SECONDS = 0
IDX_LAT = 1
IDX_LON = 2
IDX_ALT = 3
IDX_GS = 4
IDX_TRACK = 5
IDX_FLAGS = 6
IDX_VRATE = 7
IDX_DETAIL = 8  # aircraft detail object or null; carries nic/rc/version/...

# --- Time --------------------------------------------------------------------
# Everything is UTC. adsb.lol dumps are UTC days. State this everywhere.
TIMEZONE = "UTC"

# --- Data source -------------------------------------------------------------
# adsb.lol daily dumps published as split-tar GitHub releases (ODbL 1.0).
GHIST_REPO_TEMPLATE = "adsblol/globe_history_{year}"
RELEASE_TAG_TEMPLATE = "v{date}-planes-readsb-prod-0"   # date as YYYY.MM.DD
RELEASE_STAGING_TEMPLATE = "v{date}-planes-readsb-staging-0"
# Reassembly: concatenate .tar.aa + .tar.ab (+...) then untar. The 2023 archive
# ships a single .tar (no split) — download._select_parts handles both eras.
#
# Upstream has not used one stable tag suffix for its whole history. Across
# 2023-2026 six suffixes appear; these are the ones we accept, in PREFERENCE
# order (first match with a tar payload wins), so a normal day still resolves to
# prod-0 exactly as before and the alternates only ever fill genuine holes:
#   prod-0       - the normal case, 1241 days
#   staging-0    - fallback when prod was not published, 1207 days
#   prod-0tmp    } upstream published 2025-05-28..06-10 under a temp-suffixed tag;
#   staging-0tmp } same pipeline, same ~3.2 GB split tars as neighbouring days
#   test-0       - the archive's first fortnight (2023-02-16..03-02) before the
#                  publisher settled on prod/staging. Real traces, but far fewer
#                  feeders (0.1-1.0 GB/day vs ~3 GB later), so most hexes fall
#                  under MIN_AIRCRAFT_FLOOR and render as hatch, as they should.
# DELIBERATELY EXCLUDED:
#   mlatonly-0 - MLAT positions are multilaterated by ground receivers, not
#                self-reported by the aircraft, so they carry no meaningful NIC.
#                Ingesting them would contaminate the measure. 2026-05-06 is the
#                only day where mlatonly is the sole release; it stays a gap.
#   prod-1     - never the sole release for any day (always alongside prod-0), so
#                accepting it would only risk double-counting an already-ingested
#                day. Left out on purpose.
RELEASE_TAG_SUFFIXES = (
    "prod-0",
    "staging-0",
    "prod-0tmp",
    "staging-0tmp",
    "test-0",
)
RELEASE_TAG_PATTERN = "v{date}-planes-readsb-{suffix}"

# Bulk-backfill disk guard: a single day's raw dump peaks at ~4 GB (2026) and is
# deleted immediately after that day aggregates, so scratch never holds more than
# one day. The backfill loop pauses (and flags) before starting a day if free
# space on the scratch volume drops below this floor, rather than filling the disk.
MIN_FREE_DISK_GB = 15

# Nightly catch-up: the nightly run also retries this many days before its target
# day. Days already present skip at no cost, so a night that paused or found no
# release heals on a later run instead of leaving a permanent hole (2026-10-31
# was lost that way: the run paused on low disk and still reported success).
NIGHTLY_CATCHUP_DAYS = 2

# --- Deep-backfill driver ----------------------------------------------------
# Knobs for the ordered, resumable deep backfill (pipeline/deep_backfill.py).
# Kept here so the single tunables file holds them (they were module constants).
BACKFILL_EVENT_PAD_DAYS = 7           # +/- days backfilled around each annotated event
BACKFILL_FLOOR_DATE = "2023-01-01"    # earliest day the deep backfill attempts
BACKFILL_DERIVE_EVERY = 10            # recompute derived aggregates every N landed days
BACKFILL_WINDOW_POLL_SECONDS = 300    # re-check cadence while paused outside the run window

# --- Output ------------------------------------------------------------------
# Daily aggregates are stored gzip-compressed (~13x smaller). This is a hard
# size gate for bulk backfill: 3 years uncompressed ~ 3.7 GB vs ~260 MB gzipped,
# against GitHub Pages' ~1 GB guidance. The browser decompresses client-side via
# native DecompressionStream (no library). All pipeline I/O goes through
# pipeline/dailyio.py so the storage format lives in exactly one place.
DAILY_TEMPLATE = "data/daily/{date}.json.gz"  # date as YYYY-MM-DD
GZIP_LEVEL = 9                                 # max ratio; artifacts are write-once
SCORES_TEMPLATE = "data/scores/{date}.json.gz"  # one per daily file, in the same record order
REGION_SERIES_TEMPLATE = "data/regions/{region_id}.json"
