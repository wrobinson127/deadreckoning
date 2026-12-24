# DeadReckoning

DeadReckoning is a daily map of where aircraft report degraded GPS, and it finds a median 94% of the regions that Europe's aviation safety agency (EASA) ranks in its top 20, counting those with enough aircraft to score.

Live: [deadreckoning.walker-robinson.com](https://deadreckoning.walker-robinson.com)

[![Map of the share of aircraft that reported degraded GPS, 22 December 2026](docs/images/map.jpg)](https://deadreckoning.walker-robinson.com)

The comparison used 20 EASA tables from May 2025 to November 2026. The pass mark was 70%, and it was [committed before the result](https://github.com/wrobinson127/deadreckoning/pull/50/commits). A list drawn at random would score about 29%.

Limits:
- The order of the two lists agrees only weakly.
- About half of this archive's list is not in EASA's table.
- Both lists use the same kind of aircraft report, so neither is ground truth.
- The map does not show who or what caused a problem.

The full result is on the [Validation page](https://deadreckoning.walker-robinson.com/validation.html) and in [`docs/EASA_STAGE3.md`](docs/EASA_STAGE3.md).

## What it shows
Aircraft broadcast how much they trust their own GPS position, as a number called
the Navigation Integrity Category (NIC). DeadReckoning collects those reports from
open flight data.

- **A world map.** Each area is a hexagon of about 1,770 km². It can be colored by the
  share of its aircraft that reported degraded GPS, by how far that is from the area's own
  normal, or by how many aircraft were seen.
- **A timeline of days.** `data/manifest.json` lists every day the archive holds. Six days
  are missing because their source data are missing or unusable.
- **What it can't see.** Areas with fewer than 5 aircraft are hatched and get no value.
  They do not look like areas where GPS was working.
- **Regions and events.** Ten regions have a history and a short background, and events
  from public reporting are marked on their dates. The background is analyst interpretation with
  sources, and it is labeled that way.

[GPSJam](https://gpsjam.org) has daily maps back to 14 February 2022, and Flightradar24
and SkAI also map GPS interference. This project adds a comparison of each day with each
area's own normal.

## Method, in one paragraph
For each UTC day, the pipeline streams that day's adsb.lol dump, keeps airborne positions that
carry a NIC value, and groups them by H3 hexagon. An aircraft is degraded in a hexagon if
the majority of its reports there have a NIC of 6 or lower, which means that it can vouch for its
position only to within roughly 1 km. The hexagon's value is its degraded aircraft divided by
its unique aircraft. Its normal comes from its own earlier days with enough aircraft: 7 to 28 of
them, none more than 60 days before. The full method, its thresholds and its limits are on the
[Methodology page](https://deadreckoning.walker-robinson.com/methodology.html).

## Architecture
```
adsb.lol dump ──► pipeline/ ──► data/ ──► site/ (static, MapLibre)
  (ODbL, raw,      stream-parse   committed    reads data/ + content/
   deleted after)  aggregate      aggregates   as static fetches
                   score          only
content/ (regions.yaml, events.yaml, geojson) ─┘
```
- `pipeline/`: Python. `config.py` holds **all** tunables. `run_daily.py`
  processes one UTC day → `data/daily/YYYY-MM-DD.json.gz`; `backfill.py` a range;
  `baselines.py` scores each day against normal → `data/scores/YYYY-MM-DD.json.gz`, `regions.py` the per-region
  series, `build_site_data.py` the manifest + content JSON.
- `data/`: committed **aggregates only**. Never raw traces (see `.gitignore`).
- `content/`: named regions + curated events (sourced analyst layer).
- `site/`: buildless static frontend (MapLibre GL JS, h3-js, D3).
- `.github/workflows/`: `ci.yml` (tests) and `nightly.yml` (fetch→process→
  deploy; scheduled nightly).

## Run it
```bash
pip install -r requirements.txt
python -m pipeline.run_daily 2026-07-13          # process one UTC day
python -m pipeline.backfill 2026-06-30 2026-07-13 # process a date range
python -m pipeline.baselines                       # bring data/scores/ up to date
python -m pipeline.regions                          # recompute per-region series
python -m pipeline.build_site_data                  # manifest + content JSON
python -m pytest pipeline/tests -q                 # run tests
python -m http.server -d site 8000                 # serve the site locally
```
See `CLAUDE.md` for the full command reference and conventions.

## Data and licenses
- **Source:** [adsb.lol](https://www.adsb.lol) daily dumps
  ([globe_history_2026](https://github.com/adsblol/globe_history_2026)), **ODbL 1.0**.
- **Code:** MIT (`LICENSE`). **Published data** under `data/`: **ODbL 1.0**
  (`DATA_LICENSE.md`): a derivative database of adsb.lol.
- **Basemap:** [OpenFreeMap](https://openfreemap.org) / © OpenStreetMap
  contributors, ODbL.

## Author
Built by **Walker Robinson**, using AI-assisted development under a verification and
review process he designed. More of his work is on [his site](https://walker-robinson.com)
and his [GitHub](https://github.com/wrobinson127).
