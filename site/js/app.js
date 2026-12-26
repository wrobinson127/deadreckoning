/* DEAD RECKONING — instrument logic.
   Loads per-day aggregates on demand and colors H3 hexes via feature-state so
   scrubbing only mutates state (geometry stays put) and stays well under 100ms.
   Anomaly scores come ready-made, one file per day (data/scores/). */
(function () {
  "use strict";

  // Per-theme map palette. Static layer colours (carpet, hex outline, glow,
  // hatch, airspace, city dot) and the basemap style differ per ground; the
  // DATA ramps live in color.js (DR_COLOR.setTheme). Dark is the default.
  const THEME = {
    dark: {
      basemap: "https://tiles.openfreemap.org/styles/dark",
      bg: "#0a0c0f",
      quietFill: "#6aa79c", quietOp: 0.14, steady: "#9a8f82",
      hexLine: "rgba(10,12,15,0.55)",
      glow: "#ffdf8f",
      hatch: "rgba(150,165,180,0.9)",
      airspace: "#b39ddb",
      cityDot: "#9aa6b2", selected: "#ffffff",
      // Basemap layer ids differ per style (OpenFreeMap dark vs positron): the
      // Cities / Regional-borders toggles and label curation must target the
      // right ids per theme or they silently no-op.
      cityLayers: ["place_city_large", "place_city", "place_town"],
      adminLayer: "boundary_state",
      dropLayers: ["place_state"],
      // country borders are basemap LINE layers, hidden under our hex fills; we
      // lift them above the fills and give them a readable stroke (per theme).
      borderLayers: ["boundary_country_z0-4", "boundary_country_z5-"],
      border: "#8a97a5",
    },
    light: {
      basemap: "https://tiles.openfreemap.org/styles/positron",
      bg: "#e9edf2",
      quietFill: "#3f9184", quietOp: 0.24, steady: "#857b70",
      hexLine: "rgba(28,40,56,0.30)",
      glow: "#d8531c",
      hatch: "rgba(40,52,68,0.5)",
      airspace: "#6d4fb0",
      cityDot: "#5a6470", selected: "#182430",
      cityLayers: ["label_city", "label_city_capital", "label_town"],
      adminLayer: "boundary_3",
      // positron's boundary_3 is minzoom 8 + near-white (hsl 0,0%,70%): invisible
      // at continental zoom on the light ground. Give the admin-1 (sub-region)
      // line a readable slate stroke so it shows when "Regional borders" is on
      // (dark's boundary_state already reads without help).
      adminColor: "#7a8794", adminOpacity: 0.9,
      dropLayers: ["label_state"],
      borderLayers: ["boundary_2", "boundary_disputed"],
      border: "#566472",
    },
  };
  const themeName = () => (window.DR_THEME && DR_THEME.current()) || "dark";
  const pal = () => THEME[themeName()];

  // Minimal offline fallback if the hosted basemap CDN is slow/unreachable —
  // the instrument still works (hexes on a plain ground); coastlines are simply
  // absent. Loads instantly, no network. Background follows the theme.
  function fallbackStyle() {
    return {
      version: 8,
      sources: {},
      layers: [{ id: "bg", type: "background", paint: { "background-color": pal().bg } }],
      glyphs: "https://fonts.openmaptiles.org/{fontstack}/{range}.pbf",
    };
  }

  // ---- Render tuning (all in one place; see docs/METHODOLOGY.md "Showing
  // coverage"). Absence of signal is only meaningful where monitoring is shown,
  // so measured-but-quiet hexes get a faint "watched airspace" carpet — a
  // whisper that must never compete with a real bloom. Tune against the
  // 2026-07-13 frame with the GPSJam green carpet as the *semantic* benchmark.
  // Quiet is a claim, so it has a limit (state.quietMax, from pipeline/config.py by
  // way of the manifest). At or above it a cell never gets the carpet, in any
  // view, and never fades below DEGRADED_OP.
  const DEGRADED_OP = 0.3;
  const FILL_OP_MIN = 0.0;       // 0 at bad_ratio=0 so quiet hexes show pure carpet
  const FILL_OP_MAX = 0.72;      // cap so the basemap/geography ghosts through at peak
  const RAW_GAMMA = 0.6;         // <1: nonlinear boost so mid-range degraded % carries more energy
  const EXTREME_RATIO = 0.85;    // degraded hexes at/above this get a subtle glow (raw view)
  // The "Little or no degraded GPS" and "Too few aircraft" checkboxes dim these two layers
  // but never hide them: they are what separates "no data" from "nothing
  // happened", and uncertainty displays may not be hidden (DESIGN.md).
  const HATCH_OP = 0.55;         // low-sample hatch, checkbox on
  const HATCH_OP_DIM = 0.3;      // checkbox off: dimmer, still visible
  const QUIET_DIM = 0.5;         // carpet opacity multiplier with its checkbox off

  // Airspace-context outlines: violet, chosen over warm/orange because warm hues
  // collapse toward the anomaly ramp / reserved extreme-red under red-green CVD,
  // and toward the ramp under blue-yellow CVD for plain blue. Violet carries both
  // red and blue, so it separates on all three axes (see docs/METHODOLOGY.md).
  // Outline only, NEVER filled. The three status types differ by DASH, not hue.
  const AIRSPACE_DASH = {
    closed:          [3, 1.8],   // long dash — airspace formally closed
    reduced_coverage:[1, 2.5],   // fine dash — avoidance / sparse coverage
    known_test_area: [1, 1.5],   // dotted — recurring announced testing
  };
  const el = (id) => document.getElementById(id);
  const MON = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];
  // "2026-12-22" -> "22 Dec 2026"; anything else is returned as it came
  const fmtDate = (s) => String(s).replace(/^(\d{4})-(\d\d)-(\d\d)$/, (m, y, mo, d) => `${+d} ${MON[mo - 1].slice(0, 3)} ${y}`);

  const state = {
    manifest: null,
    anomalyClip: 4,
    floor: 5,
    quietMax: 0.1,
    unusualZ: 1,
    baseWindow: 28,     // a cell's normal: at most this many earlier days,
    baseMaxAge: 60,     // none further back than this
    regionsGeo: null,
    regions: {},        // id -> profile
    events: [],
    dayCache: new Map(),// day -> {byHex:Map, records:[]}
    dayData: null,      // current day's byHex map
    mode: "raw",
    airspaceOn: true,   // airspace-context overlay on by default
    airspaceGeo: null,  // FeatureCollection of zone outlines
    airspace: {},       // id -> zone metadata (label/type/since/note/sources)
    idx: 0,
    navToken: 0,        // increments per goTo() so a slow load can't render a stale day
    playing: false,
    playTimer: null,
    geomIndex: new Set(),
    geomFC: { type: "FeatureCollection", features: [] },
    prevActive: new Set(),
    activeRegion: null,
    eventsDraft: false,   // file-level draft flag from events.json
    regionsDraft: false,  // file-level draft flag from regions.json
    eventMarkers: [],     // live maplibregl.Marker pins for the current day
    regionCentroids: {},  // rid -> [lon,lat] cache
    pinnedHex: null,      // hex id pinned in the readout (affected-aircraft view)
    hoverHex: null,       // hex id under the cursor, so a day or mode change can refresh the readout
    panel: null,          // index in PANELS of the one open panel
    booted: false,        // the first day is up: from here on the address follows the view
  };

  // Preview builds (localhost) show draft content; the public origin never does.
  const PREVIEW = /^(localhost|127\.|0\.0\.0\.0|\[?::1\]?)$/.test(location.hostname);

  // ---------- data ----------
  // A request that stalls without failing would leave the loading screen up for
  // good, so every request has a limit (body included).
  const get = (url, ms = 30000) => fetch(url, { signal: AbortSignal.timeout(ms) });
  async function getJSON(url, ms) {
    const r = await get(url, ms);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return r.json();
  }

  // Daily aggregates are stored gzip-compressed (data/daily/*.json.gz) to keep
  // the archive small. Decompress client-side with the native DecompressionStream
  // API — no library. Static hosts (GitHub Pages, python http.server) serve .gz
  // as an opaque body without a Content-Encoding header, so the browser does NOT
  // auto-inflate it and we must do it here.
  async function getGzJSON(url, ms) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser lacks DecompressionStream (gzip); please update it.");
    }
    const r = await get(url, ms);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    const bytes = await r.arrayBuffer();
    const stream = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"));
    return { bytes, json: JSON.parse(await new Response(stream).text()) };
  }

  // the first 16 hex digits of a file's SHA-256, as in pipeline/baselines.py
  async function hashOf(bytes) {
    if (!window.crypto || !crypto.subtle) return "";   // a page not served over https
    const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    return Array.from(sum.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  async function loadDay(day) {
    if (state.dayCache.has(day)) return state.dayCache.get(day);
    const { bytes, json: records } = await getGzJSON(`data/daily/${day}.json.gz`);
    const byHex = new Map();
    for (const r of records) byHex.set(r.hex, r);
    const entry = { records, byHex, hash: await hashOf(bytes), scored: false };
    state.dayCache.set(day, entry);
    return entry;
  }
  // The day's scores against normal (pipeline/baselines.py), put on its records as
  // z. The file names the daily file it was made from; if that is not the one
  // loaded here, or it did not load, the day has no comparison.
  async function loadScores(day) {
    const entry = state.dayCache.get(day);
    if (!entry || entry.scored) return;
    entry.unscored = false;
    try {
      const { json: s } = await getGzJSON(`data/scores/${day}.json.gz`, 10000);
      if (s.day !== day || s.daily !== entry.hash || s.z.length !== entry.records.length)
        throw new Error("the scores were made from another version of this day");
      entry.records.forEach((r, i) => { r.z = s.z[i] == null ? null : s.z[i] / 10; });
      entry.scored = true;
    } catch (e) {
      entry.unscored = true;
      console.error(`scores for ${day} not loaded:`, e);
    }
  }

  // ---------- styling ----------
  // Opacity scales with signal strength so faint hexes recede and real blooms
  // dominate — declutters the flight-corridor "haze" of near-zero hexes. Capped
  // at FILL_OP_MAX so the basemap/geography stays legible even under peak signal.
  function opFor(strength) {
    const s = Math.max(0, Math.min(1, strength));
    return FILL_OP_MIN + (FILL_OP_MAX - FILL_OP_MIN) * s;
  }

  // Traffic density is heavily skewed (corridors are orders of magnitude denser
  // than peripheries: floor 5, median ~50, max ~2300), so map it on a log scale.
  const COV_LO = Math.log(5), COV_HI = Math.log(1500);
  function covNorm(n) {
    return Math.max(0, Math.min(1, (Math.log(Math.max(n, 5)) - COV_LO) / (COV_HI - COV_LO)));
  }

  function styleFor(rec) {
    // Guard against a partial/malformed record: a missing field must not write
    // NaN into feature-state (MapLibre's coalesce only catches null, not NaN, so
    // a NaN opacity renders as an invisible/undefined cell rather than a value).
    const na = Number(rec.n_aircraft) || 0;
    const br = Number(rec.bad_ratio) || 0;
    if (na < state.floor) return { k: "insuf", c: null, op: null };
    const degraded = br >= state.quietMax, q = degraded ? 0 : 1;
    if (state.mode === "coverage") {
      const t = covNorm(na);
      return { k: "val", q, c: DR_COLOR.coverage(t), op: 0.32 + 0.45 * t };
    }
    if (state.mode === "raw") {
      const t = Math.pow(br, RAW_GAMMA);   // nonlinear: mid-range pops
      return { k: "val", q, c: DR_COLOR.raw(t), op: degraded ? Math.max(DEGRADED_OP, opFor(t)) : opFor(t),
               ex: br >= EXTREME_RATIO ? 1 : 0 };
    }
    // anomaly
    const z = rec.z ?? null;
    // Degraded, but no more than usual for this cell (or with too few days to
    // tell): its own colour and its own row in the key, never the quiet carpet.
    if (degraded && (z == null || z < state.unusualZ)) return { k: "val", q, c: pal().steady, op: 0.5, z };
    if (z == null) return { k: "val", q, c: "#1c2430", op: 0.18 }; // under the limit, no score
    // Opacity is DECOUPLED from z: any above-normal cell gets a legible fixed
    // floor (was op = z/clip, which pushed mean anomaly opacity to ~0.09 and made
    // the layer read as empty). Quiet cells at or below their own normal
    // recede to a faint ghost over the carpet. The
    // magma ramp still sorts intensity by color; opacity just guarantees any real
    // anomaly is visible. 2.7 glow on the strongest (>= 70% of the clip).
    const zc = Math.max(0, Math.min(1, z / state.anomalyClip));
    const op = z <= 0 ? 0.05 : (degraded ? 0.5 : 0.35) + (degraded ? 0.25 : 0.4) * zc;
    return { k: "val", q, c: DR_COLOR.anomaly(z, state.anomalyClip),
             op, z,
             ex: z >= state.anomalyClip * 0.7 ? 1 : 0 };
  }

  // ---------- map ----------
  let map;

  // Basemap "surgery": OpenFreeMap dark is OpenMapTiles-schema. De-clutter it so
  // an analyst orients instantly and the map never competes with signal:
  //  - English-only labels (kills the stacked latin\nnonlatin dual-script names),
  //  - drop admin-1/oblast labels ("MURMANSK OBLAST" class of noise),
  //  - push minor place labels to zoom-in only; mute + shrink country labels.
  // Coastlines, borders, seas, and major cities on zoom-in are retained.
  function curateStyle(style) {
    const EN = ["coalesce", ["get", "name:en"], ["get", "name_en"],
                ["get", "name:latin"], ["get", "name"]];
    const DROP = new Set(pal().dropLayers);          // oblast / admin-1 label clutter (per theme)
    const MIN_ZOOM = {                                // continental view stays clean
      place_country_other: 3.2, place_country_minor: 2.6,
      place_other: 6, place_suburb: 7, place_village: 6, place_town: 4.5, place_city: 3,
    };
    // Roads, rail and airport lines draw through the cells as dark strokes; the
    // instrument needs coastlines, borders and places, not transport.
    const TRANSPORT = new Set(["transportation", "aeroway"]);
    style.layers = (style.layers || []).filter((l) =>
      !DROP.has(l.id) && !(l.type === "line" && TRANSPORT.has(l["source-layer"])));
    for (const l of style.layers) {
      // Regional (admin-1) boundary lines start hidden — toggled by "Regional
      // borders". Country borders stay on. The admin-1 layer id is per-theme.
      if (l.id === pal().adminLayer) {
        l.layout = l.layout || {};
        l.layout.visibility = "none";
        // Make it legible WHEN toggled on: pull the minzoom down to a continental
        // view (positron's boundary_3 is minzoom 8 — hidden at the default zoom),
        // and apply a readable per-theme stroke. Only ever LOWER minzoom, so dark's
        // all-zoom boundary_state is left exactly as-is.
        if (typeof l.minzoom === "number" && l.minzoom > 3) l.minzoom = 3;
        if (pal().adminColor) {
          l.paint = l.paint || {};
          l.paint["line-color"] = pal().adminColor;
          l.paint["line-opacity"] = pal().adminOpacity ?? 0.9;
        }
        continue;
      }
      if (l.type !== "symbol") continue;
      l.layout = l.layout || {};
      if (l.layout["text-field"]) l.layout["text-field"] = EN;
      if (MIN_ZOOM[l.id] != null) l.minzoom = Math.max(l.minzoom || 0, MIN_ZOOM[l.id]);
      if (l.id.startsWith("place_country")) {        // muted, smaller country names
        l.paint = l.paint || {};
        l.paint["text-color"] = "#aab4be";
        l.paint["text-halo-color"] = "#0a0c0f";
        l.paint["text-halo-width"] = 2;
        l.layout["text-size"] = ["interpolate", ["linear"], ["zoom"], 2, 9, 5, 12];
      } else if (l.id.startsWith("place_")) {        // places stay readable on bright cells
        l.paint = l.paint || {};
        l.paint["text-color"] = "#d5dce3";
        l.paint["text-halo-color"] = "#0a0c0f";
        l.paint["text-halo-width"] = 1.6;
        l.paint["text-halo-blur"] = 0;
      }
    }
    return style;
  }

  // Is a usable WebGL context available? (maplibregl.supported() was removed in
  // MapLibre v3, so probe directly.) A blocked/blacklisted GPU is common on
  // locked-down machines; we must fail honestly rather than spin forever.
  function webglOK() {
    try {
      const c = document.createElement("canvas");
      return !!(window.WebGLRenderingContext &&
        (c.getContext("webgl") || c.getContext("experimental-webgl")));
    } catch (e) { return false; }
  }

  // The map runs edge to edge under the header and the timeline, so its centre
  // is set from the band left uncovered between them.
  const PHONE = () => window.innerWidth <= 760;
  const HOME = { center: [24, 55], zoom: () => (PHONE() ? 3.3 : 4.2) };
  function mapPadding() {
    return { top: document.querySelector(".topbar").offsetHeight, bottom: el("scrubber").offsetHeight, left: 0, right: 0 };
  }
  function syncBars() {
    el("app").style.setProperty("--tl-h", el("scrubber").offsetHeight + "px");
    el("app").style.setProperty("--bar-h", document.querySelector(".topbar").offsetHeight + "px");
  }

  async function initMap() {
    // Boot guards: the whole instrument is a WebGL map fed by CDN libraries and
    // inflates a gzipped archive client-side. If any prerequisite is missing,
    // stop with an accurate message — never leave the loader spinning (and never
    // misattribute a browser-capability failure to a data gap downstream).
    if (typeof maplibregl === "undefined" || typeof h3 === "undefined" ||
        typeof d3 === "undefined") {
      fail(new Error("map libraries unavailable"),
           "Couldn't load the map libraries. Check your connection and refresh.");
      return;
    }
    if (!webglOK()) {
      fail(new Error("WebGL unavailable"),
           "This browser can't display the interactive map: WebGL is unavailable or disabled.");
      showStatic();
      return;
    }
    if (typeof DecompressionStream === "undefined") {
      fail(new Error("DecompressionStream unavailable"),
           "This browser is too old to open the archive. Please update it.");
      return;
    }
    // Fetch + curate the style ourselves so the label surgery applies from the
    // first paint. If the CDN is unreachable, fall back to the minimal bg.
    DR_COLOR.setTheme(themeName());   // data ramps follow the boot theme
    // A theme toggle reloads so the map re-initialises cleanly in the new
    // basemap + ramps (a live, no-reload swap is a post-launch enhancement).
    window.addEventListener("dr:themechange", () => location.reload());
    let style = fallbackStyle();
    try {
      const r = await get(pal().basemap, 8000);
      if (r.ok) style = curateStyle(await r.json());
    } catch (e) { /* offline: keep fallback */ }

    // Land framed on the Baltic / Eastern-Europe hotspot — the chronic bloom the
    // whole instrument is about, and the clearest example of what it shows. At the
    // old continental default (center [22,48] z3.1) only ~1,250 of ~23k cells were
    // perceptible, so the signal read as a faint smudge until a reader manually
    // zoomed in. (A data-driven fitBounds to the strongest cells was considered,
    // but strong cells form several clusters — Baltic, Black Sea, Red Sea — so
    // their envelope is continental again; a deliberate hero framing is the
    // reliable choice. "Zoom out to all of Europe" is now the reader's move.)
    try {
      map = new maplibregl.Map({
        container: "map",
        style,
        center: HOME.center,
        zoom: HOME.zoom(),
        minZoom: 1.5,
        maxZoom: 8,
        attributionControl: false,
        dragRotate: false,
      });
    } catch (e) {
      // WebGL probed OK but context creation still failed (driver quirk, GPU
      // reset). Fail honestly instead of throwing into the void.
      fail(e, "This browser couldn't start the interactive map: WebGL failed to start.");
      showStatic();
      return;
    }
    // Localhost-only debug handle (no-op on the deployed origin) for scripted
    // verification / screenshotting.
    if (location.hostname === "localhost" || location.hostname === "127.0.0.1") {
      window.__drMap = map;
    }
    // The basemap's city layers reference a "circle-11" dot sprite that isn't in
    // the CDN sprite sheet; provide a small muted dot so major cities show a
    // marker, not just a name.
    map.on("styleimagemissing", (e) => {
      if (e.id === "circle-11" && !map.hasImage("circle-11")) {
        map.addImage("circle-11", makeDotImage(3, pal().cityDot), { pixelRatio: 2 });
      }
    });
    map.addControl(new maplibregl.AttributionControl({
      compact: true,
      customAttribution:
        "Flight data © adsb.lol (ODbL). Basemap © OpenStreetMap contributors",
    }), "bottom-right");
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "bottom-right");
    // MapLibre renders compact attribution EXPANDED by default; collapse it to
    // just the "i" once, at mount (not on every idle, so a user click to expand
    // it still sticks).
    const collapseAttrib = () =>
      document.querySelectorAll(".maplibregl-ctrl-attrib.maplibregl-compact-show")
        .forEach((e) => e.classList.remove("maplibregl-compact-show"));
    map.once("load", collapseAttrib);
    setTimeout(collapseAttrib, 400);

    // Fire onMapReady exactly once, whether the hosted style loads or we fall back.
    let mapReady = false;
    const ready = () => {
      if (mapReady) return;
      mapReady = true;
      // an error in here happens inside a map event, where nothing else catches it
      try { onMapReady(); } catch (e) { fail(e, "Couldn't draw the map. Refresh to try again."); }
    };
    map.on("load", ready);
    // Watchdog: fall back to a keyless minimal basemap at 11s so
    // the app never hangs on a slow/unreachable tile CDN.
    setTimeout(() => {
      if (mapReady) return;
      try {
        map.once("style.load", ready);   // the new style's own event, listened for first
        map.setStyle(fallbackStyle(), { diff: false });
        toast("The background map is slow to load, so a plain one is shown.");
      } catch (e) { ready(); }
    }, 11000);
  }

  function makeDotImage(r, color) {
    const d = r * 2 + 2, cv = document.createElement("canvas");
    cv.width = cv.height = d;
    const ctx = cv.getContext("2d");
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(d / 2, d / 2, r, 0, 2 * Math.PI);
    ctx.fill();
    return ctx.getImageData(0, 0, d, d);
  }

  function makeHatchImage() {
    const s = 8, cv = document.createElement("canvas");
    cv.width = cv.height = s;
    const ctx = cv.getContext("2d");
    ctx.clearRect(0, 0, s, s);
    ctx.strokeStyle = pal().hatch;
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, s); ctx.lineTo(s, 0); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(-2, 2); ctx.lineTo(2, -2); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(s - 2, s + 2); ctx.lineTo(s + 2, s - 2); ctx.stroke();
    return ctx.getImageData(0, 0, s, s);
  }

  // Insert our hex layers BENEATH the basemap's first label layer so place names
  // and geography stay readable through the blooms. On the fallback style (no
  // symbols) this returns undefined and layers go on top, which is fine.
  function firstSymbolId() {
    for (const l of (map.getStyle().layers || [])) {
      if (l.type === "symbol") return l.id;
    }
    return undefined;
  }

  function onMapReady() {
    map.addImage("hatch", makeHatchImage(), { pixelRatio: 2 });
    map.addSource("hexes", {
      type: "geojson", data: state.geomFC, promoteId: "h",
    });
    const before = firstSymbolId();

    // Quiet-coverage carpet (bottom): a faint "watched airspace" floor under every
    // measured hex that is quiet (state.quietMax). Default on. Reads as coverage at continental zoom; never
    // competes with a bloom (its opacity is a whisper vs the signal ramp above it).
    map.addLayer({
      id: "hex-quiet", type: "fill", source: "hexes",
      paint: {
        "fill-color": pal().quietFill,
        "fill-opacity": ["case", ["==", ["feature-state", "q"], 1], pal().quietOp, 0],
      },
    }, before);
    // Signal (the blooms) — color + capped opacity ramp, on top of the carpet.
    map.addLayer({
      id: "hex-fill", type: "fill", source: "hexes",
      paint: {
        "fill-color": ["coalesce", ["feature-state", "c"], "rgba(0,0,0,0)"],
        "fill-opacity": ["case", ["==", ["feature-state", "k"], "val"],
          ["coalesce", ["feature-state", "op"], 0.5], 0],
      },
    }, before);
    map.addLayer({
      id: "hex-line", type: "line", source: "hexes",
      paint: {
        "line-color": pal().hexLine,
        "line-width": 0.4,
        "line-opacity": ["case", ["==", ["feature-state", "k"], "val"], 0.6, 0],
      },
    }, before);
    // Subtle glow around the most-degraded (extreme) hexes — a blurred warm halo,
    // driven by the "ex" feature-state (raw view only). Adds heat without a fill.
    map.addLayer({
      id: "hex-glow", type: "line", source: "hexes",
      paint: {
        "line-color": pal().glow,
        "line-blur": 6,
        "line-width": ["case", ["==", ["feature-state", "ex"], 1], 2.4, 0],
        "line-opacity": ["case", ["==", ["feature-state", "ex"], 1], 0.65, 0],
      },
    }, before);
    // Low-sample hatch — distinct "too few aircraft to judge" state. Default ON
    // (the sensor-desert must not read as calm; its checkbox only dims it).
    map.addLayer({
      id: "hex-insuf", type: "fill", source: "hexes",
      paint: {
        "fill-pattern": "hatch",
        "fill-opacity": ["case", ["==", ["feature-state", "k"], "insuf"], HATCH_OP, 0],
      },
    }, before);

    // The selected area's outline, so the panel and the map point at the same place.
    map.addLayer({
      id: "hex-selected", type: "line", source: "hexes", filter: ["==", ["get", "h"], ""],
      paint: { "line-color": pal().selected, "line-width": 2.5 },
    }, before);

    raiseBorders();
    wireHexInteraction();
    boot().catch((e) => fail(e, e.name === "TimeoutError" ? el("loader").dataset.slow : undefined));
  }

  // Lift country borders above the hex fills. They are basemap LINE layers, so by
  // default they sit under our fills and vanish beneath the coverage carpet and
  // blooms. Move them above the fills (still below labels) and give them a
  // readable per-theme stroke so geography stays legible in every mode.
  function raiseBorders() {
    const sym = firstSymbolId();
    for (const id of (pal().borderLayers || [])) {
      if (!map.getLayer(id)) continue;
      try {
        map.moveLayer(id, sym);
        map.setPaintProperty(id, "line-color", pal().border);
        map.setPaintProperty(id, "line-opacity", 0.75);
      } catch (e) {}
    }
  }

  // ---------- airspace-context overlay ----------
  function airspaceLayerIds() {
    return Object.keys(AIRSPACE_DASH).map((t) => "airspace-" + t);
  }
  function addAirspace() {
    if (!state.airspaceGeo || !map) return;
    const before = firstSymbolId();
    if (map.getSource("airspace")) map.getSource("airspace").setData(state.airspaceGeo);
    else map.addSource("airspace", { type: "geojson", data: state.airspaceGeo });
    // Faint violet wash BENEATH the hex layers: it clarifies the zone's extent in
    // the empty (sensor-desert) interior, while any coverage/signal hexes render on
    // top of it. Violet is off the signal palette, and it sits under the data, so
    // it can't be read as jamming. Toggles with the outline.
    if (!map.getLayer("airspace-fill")) {
      map.addLayer({
        id: "airspace-fill", type: "fill", source: "airspace",
        paint: { "fill-color": pal().airspace, "fill-opacity": 0.06 },
        layout: { visibility: state.airspaceOn ? "visible" : "none" },
      }, map.getLayer("hex-quiet") ? "hex-quiet" : before);
    }
    // One line layer per status type — same violet hue, distinct dash. Outline
    // only: a filled zone would read as jamming signal, the exact confusion this
    // layer exists to cure. Sits above the hex fills but below the basemap labels.
    for (const [type, dash] of Object.entries(AIRSPACE_DASH)) {
      const id = "airspace-" + type;
      if (map.getLayer(id)) continue;
      map.addLayer({
        id, type: "line", source: "airspace",
        filter: ["==", ["get", "type"], type],
        paint: {
          "line-color": pal().airspace,
          "line-width": type === "closed" ? 1.7 : 1.3,
          "line-dasharray": dash,
          "line-opacity": 0.9,
        },
        layout: { visibility: state.airspaceOn ? "visible" : "none" },
      }, before);
      map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "help"; });
      map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
    }
  }
  function setAirspace(on) {
    state.airspaceOn = on;
    for (const id of airspaceLayerIds().concat(["airspace-fill"]))
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  }

  // Cards LEAD with the regulatory fact (airspace status), not the reasons — this
  // layer describes the instrument's blindness, never "conflict zones".
  const ZONE_LEAD = {
    closed: (z) => `Closed to civil aviation since ${fmtDate(z.since)}.`,
    reduced_coverage: (z) => `Reduced coverage: widely avoided, sparsely received`
      + (z.since && z.since !== "recurring" ? ` since ${fmtDate(z.since)}` : "") + ".",
    known_test_area: (z) => `Known GPS testing range: recurring, announced tests.`,
  };
  function showZoneCard(id, point) {
    const z = state.airspace[id];
    if (!z) return;
    closeRegion();
    const card = el("zoneCard");
    const lead = (ZONE_LEAD[z.type] || (() => ""))(z);
    const srcs = (z.sources || []).map((s) =>
      `<a href="${s.url}" target="_blank" rel="noopener">${escapeHtml(s.title)}</a>`).join("");
    const reg = (z.region_id && state.regions[z.region_id])
      ? `<button class="zc-region" data-rid="${z.region_id}">Open ${escapeHtml(state.regions[z.region_id].display_name || z.region_id)}</button>`
      : "";
    card.innerHTML =
      `<button class="close zc-close" aria-label="Close">×</button>
       <div class="zc-title">${escapeHtml(z.label)}</div>
       <div class="zc-lead">${escapeHtml(lead)}</div>
       <div class="zc-note">${escapeHtml(z.note || "")}</div>
       ${reg}
       <div class="zc-src">${srcs}</div>`;
    card.querySelector(".zc-close").addEventListener("click", hideZoneCard);
    const rb = card.querySelector(".zc-region");
    if (rb) rb.addEventListener("click", () => { hideZoneCard(); openRegion(rb.dataset.rid); });
    // keep it clear of the timeline
    const top = window.innerHeight - el("scrubber").offsetHeight - card.offsetHeight - 10;
    card.style.left = Math.max(8, Math.min(window.innerWidth - card.offsetWidth - 10, point.x + 14)) + "px";
    card.style.top = Math.max(60, Math.min(top, point.y + 14)) + "px";
    card.classList.add("show");
  }
  function hideZoneCard() { el("zoneCard").classList.remove("show"); }

  function ensureGeometry(records) {
    let added = false;
    for (const r of records) {
      if (state.geomIndex.has(r.hex)) continue;
      state.geomIndex.add(r.hex);
      // h3-js v4: cellToBoundary(h, true) -> [lng,lat] pairs (GeoJSON order)
      const ring = h3.cellToBoundary(r.hex, true);
      // Antimeridian unwrap: a hex straddling ±180° comes back with vertices on
      // both sides (~+179 and ~−179). Left as-is, MapLibre draws the polygon the
      // long way round — a globe-spanning streak (the South Pacific low-sample
      // cells). If the longitude span exceeds 180°, shift the western vertices
      // +360° so the ring stays contiguous (MapLibre re-wraps it for display).
      let lo = Infinity, hi = -Infinity;
      for (const p of ring) { if (p[0] < lo) lo = p[0]; if (p[0] > hi) hi = p[0]; }
      if (hi - lo > 180) { for (const p of ring) if (p[0] < 0) p[0] += 360; }
      ring.push(ring[0]);
      state.geomFC.features.push({
        type: "Feature", id: r.hex, properties: { h: r.hex },
        geometry: { type: "Polygon", coordinates: [ring] },
      });
      added = true;
    }
    if (added) map.getSource("hexes").setData(state.geomFC);
  }

  const CLEAR = { c: null, k: "none", op: 0, ex: 0, q: 0 };
  // No day on the map: nothing drawn, nothing to read, and the date block says why.
  function clearDay(why) {
    for (const h of state.prevActive) map.setFeatureState({ source: "hexes", id: h }, CLEAR);
    state.prevActive = new Set();
    state.dayData = null;
    updateEventPins(null);
    resetReadout();
    el("scrubber").classList.add("noday");
    dayLine(null, why);
  }
  // The line under the date: the day's count, or in words why there is none.
  function dayLine(count, why) {
    document.querySelector(".trend-head").classList.toggle("none", count == null);
    el("trendNow").textContent = count == null ? "" : count.toLocaleString();
    el("trendLabel").textContent = why || `area${count === 1 ? "" : "s"} where at least half of the aircraft reported degraded GPS`;
  }
  // Said once the day has settled, not for every day a drag or playback passes.
  let sayTimer = 0;
  function say(day) {
    clearTimeout(sayTimer);
    if (state.playing) return;
    sayTimer = setTimeout(() => {
      const n = el("trendNow").textContent, what = el("trendLabel").textContent;
      el("daySaid").textContent = (n ? `${fmtDate(day)}: ${n} ${what}` : what) + (el("dayNote").hidden ? "" : ". " + el("dayNote").textContent);
    }, 500);
  }

  function renderDay() {
    const day = state.manifest.days[state.idx];
    const entry = state.dayCache.get(day);
    if (!entry) return;
    ensureGeometry(entry.records);
    const nextActive = new Set();
    for (const r of entry.records) {
      const st = styleFor(r);
      map.setFeatureState({ source: "hexes", id: r.hex },
        { c: st.c, k: st.k, op: st.op, ex: st.ex || 0, q: st.q || 0 });
      nextActive.add(r.hex);
    }
    // clear hexes that were shown yesterday but not today
    for (const h of state.prevActive) {
      if (!nextActive.has(h)) map.setFeatureState({ source: "hexes", id: h }, CLEAR);
    }
    state.prevActive = nextActive;
    state.dayData = entry.byHex;
    el("scrubber").dataset.drawn = day;   // scripts/check_map.py waits for it
    refreshReadout();
  }

  async function goTo(idx) {
    idx = Math.max(0, Math.min(state.manifest.days.length - 1, idx));
    state.idx = idx;
    // Re-entrancy token: holding an arrow key or scrubbing fires overlapping
    // loads; without this, a slow earlier fetch resolving late could paint a
    // stale day over a newer one. Only the most recent navigation may render.
    const token = ++state.navToken;
    state.comparing = null;
    clearPin();   // a pinned cell's affected-aircraft list is day-specific
    saveView();
    resetReadout();   // never show the previous day's value under the new date
    const day = state.manifest.days[idx];
    el("mapDate").textContent = fmtDate(day);
    el("mapDate").dataset.day = day;
    el("slider").value = idx;
    el("slider").setAttribute("aria-valuetext", fmtDate(day));
    state.failed = false;
    const t = (state.trend || []).find((d) => d.date === day);
    const count = () => dayLine(t ? t.strong : null, t ? null : `No count for ${fmtDate(day)}`);
    count();
    dayNote();
    drawTrend();   // move the trend-strip cursor to the current day
    // the last day's map may stand under the new date for a moment, not longer
    const slow = setTimeout(() => {
      if (token !== state.navToken) return;
      clearDay(`Loading ${fmtDate(day)}`);
    }, 400);
    try {
      await loadDay(day);
      // leaving the anomaly view ends the wait: the other views need no scores
      if (state.mode === "anomaly") await Promise.race([loadScores(day), new Promise((r) => { state.leftAnomaly = r; })]);
      clearTimeout(slow);
      if (token !== state.navToken) return;   // superseded by a newer navigation
      renderDay();
      dayNote();
      el("scrubber").classList.remove("noday");
      count();
      say(day);
    } catch (e) {
      clearTimeout(slow);
      if (token !== state.navToken) return;   // stale failure from a superseded load
      // A listed day that won't load/parse is a real gap, not "awaiting nightly"
      // (the manifest only ever lists already-processed days). Make it legible and
      // persistent — which day failed — instead of a fleeting toast.
      console.error(`day ${day} failed to load:`, e);
      state.failed = true;
      clearDay(`No data loaded for ${fmtDate(day)}`);
      drawTrend();
      say(day);
      return;
    }
    updateEventPins(day);   // spatial markers for events within ±1 day of this date
  }

  // ---------- hover readout + pinned affected-aircraft ----------
  function wireHexInteraction() {
    map.on("mousemove", "hex-fill", (e) => {
      if (state.pinnedHex || panelOpen()) return;   // hover never adds a second panel
      const f = e.features && e.features[0];
      const rec = f && state.dayData && state.dayData.get(f.id);
      // The source keeps every cell ever loaded, so a cell with no record today
      // is empty ground for this day: clear rather than keep the last value.
      if (!rec) { state.hoverHex = null; map.getCanvas().style.cursor = ""; resetReadout(); return; }
      map.getCanvas().style.cursor = "crosshair";
      state.hoverHex = f.id;
      showReadout(rec);
    });
    map.on("mouseleave", "hex-fill", () => {
      map.getCanvas().style.cursor = "";
      state.hoverHex = null;
      if (!state.pinnedHex) resetReadout();
    });
    map.on("click", (e) => {
      // Airspace zone takes precedence — clicking a zone outline opens its card.
      // Query a small box (not the exact pixel) so the thin dashed line is an
      // easy target.
      if (state.airspaceOn) {
        const live = airspaceLayerIds().filter((id) => map.getLayer(id));
        const pad = 7, p = e.point;
        const box = [[p.x - pad, p.y - pad], [p.x + pad, p.y + pad]];
        const zf = live.length ? map.queryRenderedFeatures(box, { layers: live }) : [];
        if (zf.length) { clearPin(); showZoneCard(zf[0].properties.id, e.point); return; }
      }
      // Selecting an area keeps its reading on screen, on touch and desktop alike.
      const hf = map.getLayer("hex-fill")
        ? map.queryRenderedFeatures(e.point, { layers: ["hex-fill"] }) : [];
      const rec = hf.length && state.dayData && state.dayData.get(hf[0].id);
      if (rec) { pinArea(rec); return; }
      // otherwise region hit-test on click (point in region polygon)
      const rid = regionAt(e.lngLat.lng, e.lngLat.lat);
      if (rid) { clearPin(); openRegion(rid); return; }
      clearPin();   // clicking empty airspace/water unpins
    });
    // From the keyboard: arrows move the map, Enter selects the area at its center.
    const canvas = map.getCanvas();
    canvas.setAttribute("aria-label", "Map. Arrow keys move it. Enter selects the area at the center.");
    canvas.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const c = map.getCenter();
      const rec = state.dayData && state.dayData.get(h3.latLngToCell(c.lat, c.lng, AREA_RES));
      if (!rec) { toast("No aircraft were seen in the area at the center of the map."); return; }
      pinArea(rec);
      (el("roMore").hidden ? el("roClose") : el("roMore")).focus();
    });
    el("roClose").addEventListener("click", () => { clearPin(); canvas.focus({ preventScroll: true }); });
    el("roMore").addEventListener("click", () => showFlights(el("roFlights").hidden));
  }
  const AREA_RES = 4;   // the archive's H3 resolution (pipeline/config.py)

  function pinArea(rec) {
    closeRegion();
    hideZoneCard();
    closePanel();
    dropHint();
    state.pinnedHex = rec.hex;
    map.setFilter("hex-selected", ["==", ["get", "h"], rec.hex]);
    showReadout(rec);
    el("roSaid").textContent = `${el("roMain").textContent}. ${el("roSub").innerText.replace(/\n/g, ". ")}`;
    saveView();
  }
  function clearPin() {
    if (!state.pinnedHex) return;
    state.pinnedHex = null;
    map.setFilter("hex-selected", ["==", ["get", "h"], ""]);
    resetReadout();
    saveView();
  }
  // Back to no reading (day change, empty ground, unpin).
  function resetReadout() {
    if (state.pinnedHex) return;
    el("readout").hidden = true;
    showHint();
  }
  // After a day or mode change: redraw the pinned or hovered cell from the
  // current day's data, or clear the readout if that cell has no record now.
  function refreshReadout() {
    const id = state.pinnedHex || state.hoverHex;
    const rec = id && state.dayData && state.dayData.get(id);
    if (rec) showReadout(rec);
    else { clearPin(); resetReadout(); }
  }

  // One line that says an area can be selected; gone for good after the first time.
  const HINT_KEY = "dr_hint_used";
  function showHint() {
    let used = state.hintUsed;
    try { used = used || !!localStorage.getItem(HINT_KEY); } catch (e) {}
    el("hint").hidden = !!used || !state.booted;
  }
  function dropHint() {
    state.hintUsed = true;
    el("hint").hidden = true;
    try { localStorage.setItem(HINT_KEY, "1"); } catch (e) {}
  }

  // unix-seconds -> UTC HH:MM (aggregates and dates are UTC everywhere)
  function utcHM(ts) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  function showReadout(rec) {
    const z = rec.z ?? null, pinned = !!state.pinnedHex;
    const br = Number(rec.bad_ratio) || 0, na = Number(rec.n_aircraft) || 0;
    const share = `${(br * 100).toFixed(0)}% of ${na.toLocaleString()} aircraft reported degraded GPS`;
    const sure = rec.confidence === "high" ? "High confidence: 10 or more aircraft" : "Medium confidence: 5 to 9 aircraft";
    let main = share, subs = [sure];
    // Below the aircraft floor (the same test the map's hatch uses) there is no
    // value to show: the key's words and the count only.
    if (na < state.floor) {
      main = "Too few aircraft: not measured";
      subs = [`${na} aircraft seen, and at least ${state.floor} are needed`];
    } else if (state.mode === "anomaly") {
      const entry = state.dayCache.get(state.manifest.days[state.idx]);
      const n = z == null ? "" : Math.abs(z).toFixed(1);
      main = z == null ? (entry && entry.scored ? "Too few earlier days to compare" : "Comparison not loaded")
        : n === "0.0" ? "At its normal level"
        : `${n} standard deviation${n === "1.0" ? "" : "s"} ${z > 0 ? "above" : "below"} normal`;
      subs = [share, sure];
    }
    el("roMain").textContent = main;
    el("roSub").innerHTML = subs.map(escapeHtml).join("<br>");
    el("readout").classList.toggle("pinned", pinned);
    el("roClose").hidden = !pinned;
    el("hint").hidden = true;

    // the aircraft behind the reading, from the daily file (public ADS-B callsigns)
    const flights = pinned && Array.isArray(rec.flights) ? rec.flights : [];
    el("roMore").hidden = !flights.length;
    el("roFlights").innerHTML = !flights.length ? "" :
      `<table><caption>${rec.bad_aircraft > flights.length ? `The ${flights.length} with the most degraded reports, of ${rec.bad_aircraft}. ` : ""}Times are UTC.</caption>
       <thead><tr><th scope="col">Callsign</th><th scope="col">First</th><th scope="col">Last</th><th scope="col">Degraded reports</th></tr></thead><tbody>` +
      flights.map((f) => `<tr><td class="cs">${escapeHtml(f.cs || f.ic || "–")}</td><td>${utcHM(f.t0)}</td><td>${utcHM(f.t1)}</td><td>${f.nd}</td></tr>`).join("") +
      `</tbody></table>`;
    showFlights(false);
    el("readout").hidden = false;
  }
  function showFlights(on) {
    el("roFlights").hidden = !on;
    el("roMore").setAttribute("aria-expanded", String(on));
    el("roMore").textContent = on ? "Hide affected aircraft" : "Show affected aircraft";
  }

  // ---------- regions ----------
  function pointInRing(lng, lat, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      if ((yi > lat) !== (yj > lat) &&
          lng < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi) inside = !inside;
    }
    return inside;
  }
  function ringsOf(geom) {
    if (geom.type === "Polygon") return [geom.coordinates[0]];
    if (geom.type === "MultiPolygon") return geom.coordinates.map((p) => p[0]);
    return [];
  }
  // Per-feature bbox, computed once, so an empty-airspace click skips the full
  // point-in-polygon test for every region whose box doesn't even contain the
  // point (cheap now at ~10 regions; keeps the click handler O(hits) as the
  // region set grows).
  function bboxOf(f) {
    if (f._bbox) return f._bbox;
    let minX = 180, minY = 90, maxX = -180, maxY = -90;
    for (const ring of ringsOf(f.geometry)) for (const [x, y] of ring) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    return (f._bbox = [minX, minY, maxX, maxY]);
  }
  function regionAt(lng, lat) {
    for (const f of state.regionsGeo.features) {
      const b = bboxOf(f);
      if (lng < b[0] || lng > b[2] || lat < b[1] || lat > b[3]) continue;
      for (const ring of ringsOf(f.geometry)) {
        if (pointInRing(lng, lat, ring)) return f.properties.id;
      }
    }
    return null;
  }

  async function openRegion(rid) {
    const prof = state.regions[rid];
    if (!prof) return;
    hideZoneCard();
    clearPin();
    closePanel();
    state.activeRegion = rid;
    saveView();
    markRegion(rid);
    el("drName").textContent = prof.display_name || rid;
    const body = el("drBody");
    // Draft badge gates like events do: approved content (draft:false) never
    // shows it; genuinely-draft regions show it in preview builds only, never
    // on the public origin. (Previously hardcoded, which mislabeled every
    // approved region as DRAFT on the live site.)
    const regionDraft = state.regionsDraft || !!prof.draft;
    body.innerHTML = (regionDraft && PREVIEW)
      ? `<p class="draft-tag">Draft, not yet reviewed by the author</p>`
      : "";

    // trend sparkline
    let series = [];
    try { series = (await getJSON(`data/regions/${rid}.json`)).series || []; } catch (e) {}
    if (state.activeRegion !== rid) return;   // another region was opened meanwhile
    body.insertAdjacentHTML("beforeend",
      `<h3>Average share of aircraft reporting degraded GPS</h3>
       <svg class="spark" id="sparkSvg" role="img" aria-label="Daily average across the region's measured areas"></svg>
       <div class="spark-axis"><span>${fmtDate(series[0]?.date || "")}</span><span>${fmtDate(series.at(-1)?.date || "")}</span></div>`);
    drawSpark(series);

    const ctx = prof.context || {};
    const sec = (label, txt) => txt
      ? `<h3>${label}</h3><p>${escapeHtml(txt)}</p>` : "";
    // The disclaimer sits directly above the interpretive prose it governs (the
    // causes / actors / interpretation below) — NOT above the region's own
    // measured trend sparkline, which is measurement. Point-of-use honesty.
    if (ctx.typical_causes || ctx.known_actors || ctx.interpretation_notes) {
      body.insertAdjacentHTML("beforeend",
        `<p class="drawer-disclaimer">Analyst interpretation from public reporting, not measurement.</p>`);
    }
    body.insertAdjacentHTML("beforeend",
      sec("Typical causes", ctx.typical_causes) +
      sec("Known actors (reported)", ctx.known_actors) +
      sec("Interpretation", ctx.interpretation_notes));

    // events for this region
    const evs = state.events.filter((e) => e.region_id === rid)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    if (evs.length) {
      const lis = evs.map((e) => `<li>
        <span class="e-title">${escapeHtml(e.title)}</span>
        <span class="e-date">${fmtDate(e.date)}</span>
        <span class="e-one">${escapeHtml(e.one_line || "")}</span></li>`).join("");
      body.insertAdjacentHTML("beforeend",
        `<h3>Events</h3><ul class="events-list">${lis}</ul>`);
    }
    // sources
    if (ctx.sources && ctx.sources.length) {
      const items = ctx.sources.map((s) => {
        if (typeof s === "string")
          return `<li class="needs-source">${escapeHtml(s)}</li>`;
        return `<li><a href="${encodeURI(s.url || "#")}" target="_blank" rel="noopener">${escapeHtml(s.title || s.url)}</a>${s.note ? ": " + escapeHtml(s.note) : ""}</li>`;
      }).join("");
      body.insertAdjacentHTML("beforeend",
        `<details class="more"><summary>Sources</summary><ul class="src-list">${items}</ul></details>`);
    }

    el("drawer").classList.add("open");
    el("drawer").setAttribute("aria-hidden", "false");
    el("map").classList.add("drawer-open");
  }
  function markRegion(rid) {
    document.querySelectorAll(".region-row").forEach((c) =>
      c.setAttribute("aria-pressed", String(c.dataset.rid === rid)));
  }

  function closeRegion() {
    if (!state.activeRegion) return;
    el("drawer").classList.remove("open");
    el("drawer").setAttribute("aria-hidden", "true");
    el("map").classList.remove("drawer-open");
    state.activeRegion = null;
    markRegion(null);
    saveView();
  }

  function drawSpark(series) {
    const svg = d3.select("#sparkSvg");
    svg.selectAll("*").remove();
    const node = svg.node();
    const w = node.clientWidth || 320, h = 68, pad = 4;
    // theme tokens, so the chart follows light and dark like the rest of the page
    const cs = getComputedStyle(document.documentElement);
    const tok = (n, d) => (cs.getPropertyValue(n) || d).trim();
    const accent = tok("--phosphor", "#35e0d0"), faint = tok("--ink-faint", "#727f92");
    const pts = series.filter((d) => d.mean_bad_ratio != null);
    if (pts.length < 2) {
      svg.append("text").attr("x", w / 2).attr("y", h / 2)
        .attr("fill", faint).attr("font-size", 11).attr("text-anchor", "middle")
        .text("Not enough history");
      return;
    }
    // y runs from 0 to the highest plotted value (the line is the daily mean;
    // scaling to the daily max flattened it), with both ends labelled
    const gl = 32;
    const x = d3.scaleLinear().domain([0, pts.length - 1]).range([gl, w - pad]);
    const maxY = d3.max(pts, (d) => d.mean_bad_ratio) || 1;
    const y = d3.scaleLinear().domain([0, maxY]).range([h - pad, pad]);
    for (const v of [0, maxY]) {
      svg.append("text").attr("x", gl - 5).attr("y", y(v)).attr("dy", "0.32em")
        .attr("text-anchor", "end").attr("fill", faint).attr("font-size", 11)
        .text(v === 0 ? "0" : Math.round(v * 100) + "%");
    }
    const area = d3.area().x((d, i) => x(i)).y0(h - pad).y1((d) => y(d.mean_bad_ratio));
    const line = d3.line().x((d, i) => x(i)).y((d) => y(d.mean_bad_ratio));
    svg.append("path").datum(pts).attr("d", area).attr("fill", accent).attr("fill-opacity", 0.12);
    svg.append("path").datum(pts).attr("d", line).attr("fill", "none")
      .attr("stroke", accent).attr("stroke-width", 1.5);
    const last = pts.at(-1);
    svg.append("rect").attr("x", x(pts.length - 1) - 2.5).attr("y", y(last.mean_bad_ratio) - 2.5)
      .attr("width", 5).attr("height", 5).attr("fill", accent);
  }

  // ---------- global trend strip (the always-visible acceleration band) ----------
  // One point per UTC day across the WHOLE archive: how many cells were strongly
  // degraded (bad_ratio >= the strong threshold) that day. This gives the time
  // dimension permanent presence — the arc of interference is visible without
  // opening a region — while the full scrubber stays folded by default. Honestly
  // scoped to the days that exist (the coverage label states the span); it grows
  // as the backfill deepens. Cheap to redraw (88 points), so we just redraw on
  // each day change rather than sync a separate cursor. Reuses d3.
  const TL_INSET = 7;   // half the slider thumb: the curve, pins and thumb share one x
  function drawTrend() {
    const svg = d3.select("#trendSvg");
    const node = svg.node();
    if (!node) return;
    svg.selectAll("*").remove();
    const series = state.trend || [];
    const w = node.clientWidth, h = node.clientHeight;
    if (series.length < 2 || !w) return;
    const i = Math.max(0, Math.min(series.length - 1, state.idx));
    const gb = 18, gt = 30;   // year labels below, pin labels above
    const x = d3.scaleLinear().domain([0, series.length - 1]).range([TL_INSET, w - TL_INSET]);
    const maxY = d3.max(series, (d) => d.strong) || 1;
    const y = d3.scaleLinear().domain([0, maxY]).range([h - gb, gt]);
    const cs = getComputedStyle(document.documentElement);
    const tok = (n) => cs.getPropertyValue(n).trim();
    const accent = tok("--phosphor"), faint = tok("--ink-faint");
    const label = (tx, ty, t, anchor) => svg.append("text").attr("x", tx).attr("y", ty)
      .attr("fill", faint).attr("font-size", 11)
      .attr("text-anchor", anchor || "start").text(t);
    svg.append("line").attr("x1", 0).attr("x2", w).attr("y1", y(0)).attr("y2", y(0))
      .attr("stroke", faint).attr("stroke-opacity", 0.5);
    // a tick and label at the first archived day of each year
    let lastYear = null;
    series.forEach((d, i) => {
      const yr = d.date.slice(0, 4);
      if (yr === lastYear) return;
      lastYear = yr;
      svg.append("line").attr("x1", x(i)).attr("x2", x(i)).attr("y1", y(0)).attr("y2", y(0) + 5)
        .attr("stroke", faint);
      label(x(i) + 4, h - 4, yr);
    });
    const area = d3.area().x((d, i) => x(i)).y0(y(0)).y1((d) => y(d.strong));
    const line = d3.line().x((d, i) => x(i)).y((d) => y(d.strong));
    svg.append("path").datum(series).attr("d", area).attr("fill", accent).attr("fill-opacity", 0.16);
    svg.append("path").datum(series.slice(0, i + 1)).attr("d", area).attr("fill", accent).attr("fill-opacity", 0.22);
    svg.append("path").datum(series).attr("d", line).attr("fill", "none")
      .attr("stroke", accent).attr("stroke-width", 1.1);
    const mx = x(i);
    svg.append("line").attr("x1", mx).attr("x2", mx).attr("y1", gt - 8).attr("y2", y(0))
      .attr("stroke", tok("--ink")).attr("stroke-width", 1.5);
    if (!state.failed) svg.append("rect").attr("class", "day-dot").attr("x", mx - 4).attr("y", y(series[i].strong) - 4)
      .attr("width", 8).attr("height", 8).attr("fill", tok("--ink"));
  }

  function wireTrend() {
    let rAF = 0;
    window.addEventListener("resize", () => {
      cancelAnimationFrame(rAF);
      rAF = requestAnimationFrame(() => {
        syncBars(); map.setPadding(mapPadding()); drawTrend(); declutterPinLabels();
      });
    });
  }

  // ---------- scrubber / ticks / events ----------
  function buildTicks() {
    const days = state.manifest.days;
    const ticks = el("ticks");
    ticks.innerHTML = "";
    const n = days.length;
    // event pins positioned by date within [firstDay,lastDay] if in range,
    // else clamped to nearest edge (still discoverable).
    const first = days[0], last = days.at(-1);
    for (const e of state.events) {
      if (!eventVisible(e)) continue;   // draft events: preview builds only
      let i = days.indexOf(e.date);
      let left;
      if (i >= 0) left = n === 1 ? 50 : (i / (n - 1)) * 100;
      else if (e.date < first) left = 0;
      else if (e.date > last) left = 100;
      else continue;
      const pin = document.createElement("button");
      pin.className = "tick event" + (e.date_precision === "approximate" ? " approx" : "");
      pin.style.left = left + "%";
      pin.addEventListener("mouseenter", (ev) => showEventCard(e, ev.target));
      pin.addEventListener("mouseleave", hideEventCard);
      pin.addEventListener("focus", (ev) => showEventCard(e, ev.target));
      pin.addEventListener("blur", hideEventCard);
      pin.setAttribute("aria-label", `${fmtDate(e.date)}: ${e.title}`);
      pin.addEventListener("click", () => { if (e.region_id) openRegion(e.region_id); });
      const name = (state.regions[e.region_id] || {}).display_name;
      if (name) {
        const lab = document.createElement("span");
        lab.className = "pin-label";
        lab.textContent = name;
        pin.appendChild(lab);
      }
      ticks.appendChild(pin);
    }
    declutterPinLabels();
  }
  // Hide pin labels that would overlap the one to their left (hover still shows
  // the full event card). Re-run on resize, since spacing depends on width.
  function declutterPinLabels() {
    let right = -Infinity;
    const labs = [...document.querySelectorAll("#ticks .pin-label")];
    const edge = el("trackWrap").getBoundingClientRect().right;
    labs.forEach((l) => {
      l.classList.remove("hidden", "flip");
      if (l.getBoundingClientRect().right > edge) l.classList.add("flip");   // read leftward at the edge
    });
    labs.map((l) => ({ l, r: l.getBoundingClientRect() }))
      .sort((a, b) => a.r.left - b.r.left)
      .forEach(({ l, r }) => {
        if (r.width === 0) return;
        if (r.left < right + 8) l.classList.add("hidden");
        else right = r.right;
      });
  }

  function showEventCard(e, target) {
    const card = el("eventCard");
    const notes = [e.disputed && "Disputed", (state.eventsDraft || e.draft) && "Draft",
      e.date_precision === "approximate" && "The date is approximate"].filter(Boolean);
    card.innerHTML = `<div class="e-title">${escapeHtml(e.title)}</div>
      <div class="e-date">${fmtDate(e.date)}</div>
      <div class="e-one">${escapeHtml(e.one_line || "")}</div>` +
      notes.concat(e.editorial_note || []).map((n) => `<div class="e-note">${escapeHtml(n)}${/[.!?]$/.test(n) ? "" : "."}</div>`).join("");
    const tr = target.getBoundingClientRect();
    card.style.left = Math.max(8, Math.min(window.innerWidth - 300, tr.left)) + "px";
    if (target.closest(".track-wrap")) {           // timeline tick: anchored above the strip
      card.style.top = "auto"; card.style.bottom = "";
    } else {                                        // map pin: float near the marker
      card.style.bottom = "auto";
      card.classList.add("show");
      const ch = card.offsetHeight || 120;
      let top = tr.top - ch - 10;
      if (top < 8) top = tr.bottom + 10;
      card.style.top = Math.max(8, Math.min(window.innerHeight - ch - 8, top)) + "px";
      return;
    }
    card.classList.add("show");
  }
  function hideEventCard() { el("eventCard").classList.remove("show"); }

  // ---------- event pins (spatial markers) ----------
  function eventVisible(e) {
    const draft = state.eventsDraft || !!e.draft;
    return !draft || PREVIEW;   // draft events only render in local/preview builds
  }
  function regionCentroid(rid) {
    if (rid in state.regionCentroids) return state.regionCentroids[rid];
    let c = null;
    const f = (state.regionsGeo.features || []).find((x) => x.properties.id === rid);
    if (f) {
      let sx = 0, sy = 0, n = 0;
      for (const ring of ringsOf(f.geometry)) for (const p of ring) { sx += p[0]; sy += p[1]; n++; }
      if (n) c = [sx / n, sy / n];
    }
    state.regionCentroids[rid] = c;
    return c;
  }
  function updateEventPins(day) {
    for (const m of state.eventMarkers) m.remove();
    state.eventMarkers = [];
    if (!day) return;
    const t0 = Date.parse(day);
    for (const e of state.events) {
      if (!eventVisible(e)) continue;
      if (Math.abs((Date.parse(e.date) - t0) / 86400000) > 1) continue;   // within ±1 day
      const c = (e.lon != null && e.lat != null) ? [e.lon, e.lat] : regionCentroid(e.region_id);
      if (!c) continue;
      const pin = document.createElement("div");
      pin.className = "event-pin"
        + ((state.eventsDraft || e.draft) ? " draft" : "")
        + (e.date_precision === "approximate" ? " approx" : "");
      pin.setAttribute("aria-label", e.title);
      pin.addEventListener("mouseenter", () => showEventCard(e, pin));
      pin.addEventListener("mouseleave", hideEventCard);
      pin.addEventListener("click", (ev) => { ev.stopPropagation(); showEventCard(e, pin); });
      state.eventMarkers.push(new maplibregl.Marker({ element: pin }).setLngLat(c).addTo(map));
    }
  }

  const PLAY_DWELL_MS = 620;   // on-screen dwell per day AFTER it renders (consistent cadence)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function togglePlay() {
    state.playing = !state.playing;
    el("playBtn").textContent = state.playing ? "❚❚" : "▶";
    el("playBtn").setAttribute("aria-label", state.playing ? "Pause" : "Play the days");
    if (state.playing) playLoop();   // self-terminates when state.playing flips off
  }

  // Advance one day at a time, AWAITING each day's load+render before dwelling a
  // fixed time — so the cadence is consistent regardless of per-day load latency.
  // The old fixed setInterval fired new frames before the async goTo finished,
  // which made playback jerky/inconsistent. Prefetch the following day to stay smooth.
  async function playLoop() {
    const days = state.manifest.days;
    while (state.playing) {
      const next = state.idx >= days.length - 1 ? 0 : state.idx + 1;
      await goTo(next);
      if (!state.playing) break;
      const after = next >= days.length - 1 ? 0 : next + 1;
      loadDay(days[after])   // warm the next day's cache
        .then(() => { if (state.mode === "anomaly") return loadScores(days[after]); }).catch(() => {});
      await sleep(PLAY_DWELL_MS);
    }
  }

  // ---------- jump-to-date calendar ----------
  // Click the top date to open a month calendar; days present in the archive are
  // clickable (goTo). Gaps and dates outside the archive are shown but inert, so a
  // reader can see exactly which days exist. UTC throughout (the archive is UTC).
  let calMonth = null;   // Date at UTC midnight of the 1st of the displayed month
  function dayLookup() {
    if (!state._dayIdx) state._dayIdx = new Map(state.manifest.days.map((d, i) => [d, i]));
    return state._dayIdx;
  }
  function ym(y, m) { return `${y}-${String(m + 1).padStart(2, "0")}`; }
  function iso(y, m, d) { return `${ym(y, m)}-${String(d).padStart(2, "0")}`; }

  function toggleCalendar() {
    const dp = el("datePicker");
    if (!dp.hidden) return closeCalendar();
    calMonth = new Date(state.manifest.days[state.idx] + "T00:00:00Z");
    calMonth.setUTCDate(1);
    renderCalendar();
    closePanel();
    dp.hidden = false;
    const r = el("mapDate").getBoundingClientRect();
    dp.style.left = Math.max(8, r.left) + "px";
    dp.style.bottom = (window.innerHeight - r.top + 10) + "px";
    setTimeout(() => document.addEventListener("mousedown", onDocDownCal), 0);
  }
  function closeCalendar() {
    el("datePicker").hidden = true;
    document.removeEventListener("mousedown", onDocDownCal);
  }
  function onDocDownCal(e) {
    if (!el("datePicker").contains(e.target) && e.target !== el("mapDate")) closeCalendar();
  }
  function shiftMonth(delta) { calMonth.setUTCMonth(calMonth.getUTCMonth() + delta); renderCalendar(); }

  function renderCalendar() {
    const idx = dayLookup();
    const days = state.manifest.days, first = days[0], last = days.at(-1);
    const y = calMonth.getUTCFullYear(), m = calMonth.getUTCMonth();
    const cur = days[state.idx];
    el("dpTitle").textContent = `${MON[m]} ${y}`;
    const firstDow = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    let html = ["S", "M", "T", "W", "T", "F", "S"].map((d) => `<div class="dp-dow">${d}</div>`).join("");
    for (let i = 0; i < firstDow; i++) html += `<div class="dp-day empty"></div>`;
    for (let d = 1; d <= dim; d++) {
      const s = iso(y, m, d), avail = idx.has(s);
      html += avail
        ? `<button class="dp-day avail" data-day="${s}" aria-label="${fmtDate(s)}"${s === cur ? ' aria-current="date"' : ""}>${d}</button>`
        : `<div class="dp-day">${d}</div>`;
    }
    const grid = el("dpGrid"); grid.innerHTML = html;
    grid.querySelectorAll(".dp-day.avail").forEach((c) =>
      c.addEventListener("click", () => {
        if (state.playing) togglePlay();
        goTo(idx.get(c.dataset.day)); closeCalendar(); el("mapDate").focus();
      }));
    el("dpPrev").disabled = ym(y, m) <= first.slice(0, 7);
    el("dpNext").disabled = ym(y, m) >= last.slice(0, 7);
  }

  // ---------- mode / coverage ----------
  function setMode(mode) {
    state.mode = mode;
    const day = state.manifest.days[state.idx], entry = state.dayCache.get(day);
    state.comparing = null;
    if (mode !== "anomaly" && state.leftAnomaly) state.leftAnomaly();
    if (mode === "anomaly" && entry && !entry.scored) {
      // the wait shown on screen: only the request that began it may change or end it
      const wait = state.comparing = { slow: false };
      setTimeout(() => { if (state.comparing === wait) { wait.slow = true; dayNote(); } }, 400);
      loadScores(day).then(() => {
        if (state.comparing !== wait) return;
        state.comparing = null;
        renderDay();
        dayNote();
      });
    }
    document.querySelectorAll("#modeToggle button").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    const L = ({
      raw:      { title: "Aircraft with degraded GPS", ramp: "raw",  lo: "0%",     hi: "100%",
                  means: "The share of an area's aircraft that reported degraded GPS that day: "
                    + (themeName() === "light" ? "pale is few, deep red is nearly all." : "dark red is few, pale yellow is nearly all.")
                    + " An area is a hexagon of about 1,770 km²." },
      anomaly:  { title: "Compared with normal", ramp: "anom", lo: "normal", hi: `${state.anomalyClip}+ standard deviations above`,
                  means: `How far degraded GPS is above the area's own normal, which is up to ${state.baseWindow} earlier days with enough aircraft, none more than ${state.baseMaxAge} days before. Areas above their own normal but under 10% degraded are colored too; they are not flagged.` },
      coverage: { title: "Aircraft seen", ramp: "cov",  lo: "5",      hi: "1,500+",
                  means: "How many aircraft were seen in an area that day, on a log scale." },
    })[mode];
    el("legendTitle").textContent = el("keyTitle").textContent = L.title;
    el("keyMeans").textContent = L.means;
    el("steadyRow").hidden = mode !== "anomaly";
    el("scrubber").dataset.mode = mode;
    el("legendRamp").className = el("keyRamp").className = "ramp " + L.ramp;
    el("legLo").textContent = L.lo;
    el("legHi").textContent = L.hi;
    dayNote();
    saveView();
    // the quiet carpet is not drawn in Coverage mode, so its key row goes too
    el("quietRow").hidden = el("quietNote").hidden = mode === "coverage";
    // The quiet carpet is context for the signal views; in Coverage mode the
    // density ramp already shows "how heavily watched", so hide it to avoid tinting.
    // (Its checkbox only dims it; see setQuiet.)
    const showCarpet = mode !== "coverage";
    if (map.getLayer("hex-quiet"))
      map.setLayoutProperty("hex-quiet", "visibility", showCarpet ? "visible" : "none");
    renderDay();   // also refreshes the readout in the new mode
    syncBars();                              // the key's height changes with the mode
  }
  // In the anomaly view, a line for a day that cannot be compared, or only in
  // part: its scores did not load, or the archive does not yet hold a full window.
  function dayNote() {
    const days = state.manifest.days, day = days[state.idx], entry = state.dayCache.get(day);
    const note = el("dayNote"), was = note.textContent;
    let say = "";
    if (state.mode === "anomaly" && entry) {
      if (state.comparing) say = state.comparing.slow ? `Loading the comparison for ${fmtDate(day)}` : "";
      else if (!entry.scored) say = !entry.unscored ? "" : `No comparison loaded for ${fmtDate(day)}`;
      else if (state.idx < state.baseWindow) {
        const cells = entry.records.filter((r) => r.n_aircraft >= state.floor), none = cells.filter((r) => r.z == null).length;
        say = `The archive holds ${state.idx || "no"} earlier day${state.idx === 1 ? "" : "s"}; ${none === cells.length ? "no measured area has" : Math.round(100 * none / cells.length) + "% of measured areas do not have"} enough to compare.`;
      }
    }
    note.textContent = say;
    note.hidden = !say;
    if (was !== say) syncBars();
  }
  function setQuiet(on) {
    const op = pal().quietOp * (on ? 1 : QUIET_DIM);
    map.setPaintProperty("hex-quiet", "fill-opacity",
      ["case", ["==", ["feature-state", "q"], 1], op, 0]);
  }
  function setHatch(on) {
    map.setPaintProperty("hex-insuf", "fill-opacity",
      ["case", ["==", ["feature-state", "k"], "insuf"], on ? HATCH_OP : HATCH_OP_DIM, 0]);
  }
  // Basemap layer toggles (city labels/dots; admin-1 "regional" boundary lines).
  // Layer ids are per-theme (dark and positron name these differently).
  function setBasemapLayers(ids, on) {
    for (const id of ids)
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  }
  function setCities(on) { setBasemapLayers(pal().cityLayers, on); }
  function setRegional(on) { setBasemapLayers([pal().adminLayer], on); }

  // ---------- chrome ----------
  function buildRegionList() {
    const box = el("regionsPanel");
    box.innerHTML = "";
    for (const f of state.regionsGeo.features) {
      const rid = f.properties.id, row = document.createElement("button");
      row.className = "region-row"; row.dataset.rid = rid;
      row.setAttribute("aria-pressed", "false");
      row.textContent = (state.regions[rid] || {}).display_name || rid;
      row.addEventListener("click", () => { flyToRegion(rid); openRegion(rid); el("drawer").focus(); });
      box.appendChild(row);
    }
  }
  function flyToRegion(rid, duration = 700) {
    const f = state.regionsGeo.features.find((x) => x.properties.id === rid);
    if (!f) return;
    const rings = ringsOf(f.geometry);
    let minX = 180, minY = 90, maxX = -180, maxY = -90;
    for (const ring of rings) for (const [x, y] of ring) {
      minX = Math.min(minX, x); maxX = Math.max(maxX, x);
      minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    // keep the region clear of the drawer that opens on the right
    const dw = window.innerWidth > 760 ? (el("drawer").offsetWidth || 360) : 0;
    map.fitBounds([[minX, minY], [maxX, maxY]],
      { padding: { top: 60, bottom: 60, left: 60, right: 60 + dw }, maxZoom: 6, duration });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (m) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }
  let toastTimer = 0;
  function toast(msg) {
    const t = el("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("show"), 6000);
  }
  function fail(e, msg) {
    console.error(e);
    const l = el("loader"), m = l && l.querySelector(".msg");
    if (l) l.classList.add("failed");   // stop the spinner under the error
    if (m) m.textContent = msg || "The map could not load. Refresh to try again.";
  }

  // No-WebGL fallback: the nightly job renders the latest day as a still picture
  // (scripts/render_static_day.py) with a sidecar naming its day. Shown only if
  // both load; otherwise the loader's message stands alone.
  async function showStatic() {
    try {
      const meta = await getJSON("assets/static-day.json");
      const img = el("staticImg");
      await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = "assets/static-day.png"; });
      img.alt = `Share of aircraft reporting degraded GPS in each area on ${fmtDate(meta.day)}, centered on the Baltic`;
      el("staticCap").innerHTML =
        `Share of aircraft reporting degraded GPS in each area on ${escapeHtml(fmtDate(meta.day))}, the newest day. ` +
        `Hatched areas had too few aircraft to measure, bare ground had no aircraft seen, ` +
        `and dashed outlines mark closed or reduced-coverage airspace. ` +
        `<a href="methodology.html">How the map works</a>`;
      el("staticDay").hidden = false;
      el("loader").classList.add("has-static");
    } catch (e) { /* no picture: the message alone is still accurate */ }
  }

  // ---------- panels ----------
  // One at a time: the check, the settings, the regions, the key and the phone menu.
  // Opening one closes the others, a selected area and an open region.
  const PANELS = [["checkBtn", "checkCard"], ["settingsBtn", "settingsPanel"], ["regionsBtn", "regionsPanel"],
    ["keyBtn", "keyPanel"], ["navToggle", "navLinks"]];
  const panelOpen = () => state.panel != null;
  function showPanel(i, on) {
    const [btn, box] = PANELS[i].map(el);
    state.panel = on ? i : null;
    if (box.id === "navLinks") box.classList.toggle("open", on); else box.hidden = !on;
    btn.setAttribute("aria-expanded", String(on));
    return on ? box : btn;
  }
  function closePanel(refocus) {
    if (!panelOpen()) return;
    const btn = showPanel(state.panel, false);
    if (refocus) btn.focus();
  }
  function openPanel(i) {
    closePanel(); clearPin(); closeRegion(); hideZoneCard();
    state.hoverHex = null;
    resetReadout();
    const box = showPanel(i, true);
    if (box.hasAttribute("tabindex")) box.focus();
  }
  function wirePanels() {
    PANELS.forEach(([btn], i) => el(btn).addEventListener("click", () => (state.panel === i ? closePanel(true) : openPanel(i))));
    for (const id of ["checkClose", "keyClose"]) el(id).addEventListener("click", () => closePanel(true));
    document.addEventListener("pointerdown", (e) => {
      if (panelOpen() && !PANELS[state.panel].some((id) => el(id).contains(e.target))) closePanel();
    });
  }

  // ---------- the view in the address ----------
  // ?day=2026-12-10&view=compared&area=841f...&region=baltic&map=55.00,24.00,4.2&hide=cities&show=borders
  // Each part is left out while it stands at its default, so the plain address
  // always opens the newest day. A selected area names its day, because its
  // reading belongs to that day.
  const VIEWS = { compared: "anomaly", aircraft: "coverage" };
  const TICKS = { quiet: "quietToggle", few: "hatchToggle", airspace: "airspaceToggle", cities: "citiesToggle" };
  let saveTimer = 0;
  function saveView() {
    if (!state.booted) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {   // browsers limit how often the address may change
      const q = new URLSearchParams(location.search), days = state.manifest.days;
      const put = (k, v) => (v ? q.set(k, v) : q.delete(k));
      const c = map.getCenter(), z = map.getZoom();
      const home = Math.abs(c.lng - HOME.center[0]) < 0.01 && Math.abs(c.lat - HOME.center[1]) < 0.01 && Math.abs(z - HOME.zoom()) < 0.01;
      put("day", (state.idx < days.length - 1 || state.pinnedHex) && days[state.idx]);
      put("view", Object.keys(VIEWS).find((k) => VIEWS[k] === state.mode));
      put("area", state.pinnedHex);
      put("region", state.activeRegion);
      put("map", !home && [c.lat.toFixed(2), c.lng.toFixed(2), z.toFixed(1)].join(","));
      put("hide", Object.keys(TICKS).filter((k) => !el(TICKS[k]).checked).join(","));
      put("show", el("regionalToggle").checked && "borders");
      const s = q.toString().replace(/%2C/g, ",");
      history.replaceState(null, "", location.pathname + (s ? "?" + s : "") + location.hash);
    }, 300);
  }
  // Read once, before the first day is drawn. A part that makes no sense is ignored.
  function readView() {
    const q = new URLSearchParams(location.search), list = (k) => (q.get(k) || "").split(",");
    const [lat, lng, zoom] = list("map").map(parseFloat);
    return {
      day: q.get("day"), mode: VIEWS[q.get("view")] || "raw", area: q.get("area"),
      region: state.regions[q.get("region")] ? q.get("region") : null,
      camera: Math.abs(lat) <= 85 && Math.abs(lng) <= 540 && zoom >= 0 ? { center: [lng, lat], zoom } : null,
      hide: list("hide"), show: list("show"),
    };
  }

  // ---------- boot ----------
  async function boot() {
    const [manifest, regionsGeo, regions, events, airspaceGeo, airspace, trend] =
      await Promise.all([
        // the page cannot open without this one, so it gets a second try
        getJSON("data/manifest.json", 20000).catch(() => getJSON("data/manifest.json", 20000)),
        getJSON("content/regions.geojson").catch(() => ({ type: "FeatureCollection", features: [] })),
        getJSON("content/regions.json").catch(() => ({ regions: [] })),
        getJSON("content/events.json").catch(() => ({ events: [] })),
        getJSON("content/airspace.geojson").catch(() => ({ type: "FeatureCollection", features: [] })),
        getJSON("content/airspace.json").catch(() => ({ zones: [] })),
        getJSON("data/trend.json").catch(() => ({ series: [] })),
      ]);
    state.manifest = manifest;
    state.trend = trend.series || [];
    state.anomalyClip = manifest.anomaly_clip || 4;
    state.floor = manifest.min_aircraft_floor || 5;
    state.quietMax = manifest.quiet_max || state.quietMax;
    state.unusualZ = manifest.unusual_z || state.unusualZ;
    state.baseWindow = manifest.baseline_window_days || state.baseWindow;
    state.baseMaxAge = manifest.baseline_max_age_days || state.baseMaxAge;
    state.regionsGeo = regionsGeo;
    state.regions = Object.fromEntries((regions.regions || []).map((r) => [r.id, r]));
    state.events = events.events || [];
    state.eventsDraft = !!events.draft;
    state.regionsDraft = !!regions.draft;   // file-level draft flag from regions.json
    state.airspaceGeo = airspaceGeo;
    state.airspace = Object.fromEntries((airspace.zones || []).map((z) => [z.id, z]));
    addAirspace();

    // scrubber bounds
    const n = manifest.days.length;
    el("slider").max = Math.max(0, n - 1);
    el("slider").value = n - 1;
    buildTicks();
    buildRegionList();
    wireTrend();

    // wire controls
    const view = readView();
    for (const [k, id] of Object.entries(TICKS)) el(id).checked = !view.hide.includes(k);
    el("regionalToggle").checked = view.show.includes("borders");
    document.querySelectorAll("#modeToggle button").forEach((b) =>
      b.addEventListener("click", () => setMode(b.dataset.mode)));
    for (const [id, set] of [["quietToggle", setQuiet], ["hatchToggle", setHatch], ["airspaceToggle", setAirspace],
                             ["citiesToggle", setCities], ["regionalToggle", setRegional]]) {
      set(el(id).checked);
      el(id).addEventListener("change", (e) => { set(e.target.checked); saveView(); });
    }
    el("slider").addEventListener("input", (e) => {
      if (state.playing) togglePlay();
      goTo(+e.target.value);
    });
    el("playBtn").addEventListener("click", togglePlay);
    el("mapDate").addEventListener("click", toggleCalendar);
    el("dpPrev").addEventListener("click", () => shiftMonth(-1));
    el("dpNext").addEventListener("click", () => shiftMonth(1));
    el("drClose").addEventListener("click", () => { closeRegion(); el("regionsBtn").focus(); });
    wirePanels();
    // On a phone, and in a very short window, the curve starts folded: the day,
    // play and the key stay on screen.
    const foldTimeline = (shut) => {
      el("scrubber").classList.toggle("collapsed", shut);
      el("tlToggle").setAttribute("aria-expanded", String(!shut));
      el("tlToggle").textContent = shut ? "Show timeline" : "Hide timeline";
      syncBars();
      if (!shut) { drawTrend(); declutterPinLabels(); }
    };
    foldTimeline(window.innerHeight < 520 || PHONE());
    el("tlToggle").addEventListener("click", () => {
      foldTimeline(!el("scrubber").classList.contains("collapsed"));
      map.easeTo({ padding: mapPadding(), duration: 0 });
    });
    document.addEventListener("keydown", (e) => {
      // a focused control keeps its own keys: the slider its arrows, a button its Space
      const own = e.target.closest && e.target.closest("button, a, input, summary, canvas");
      if (e.key === "Escape") {
        if (panelOpen()) closePanel(true);
        else if (!el("datePicker").hidden) { closeCalendar(); el("mapDate").focus(); }
        else if (state.activeRegion) { closeRegion(); el("regionsBtn").focus(); }
        else { hideZoneCard(); clearPin(); }
        return;
      }
      if (own && (own.type === "range" || own.tagName === "CANVAS")) return;
      if (e.key === "ArrowLeft") goTo(state.idx - 1);
      else if (e.key === "ArrowRight") goTo(state.idx + 1);
      else if (e.key === " " && !own) { e.preventDefault(); togglePlay(); }
    });

    setMode(view.mode);      // sync the key and the buttons to the view
    map.setPadding(mapPadding());   // the framing, set before the first paint
    if (view.camera) map.jumpTo(view.camera);
    drawTrend(); declutterPinLabels();
    const asked = view.day ? manifest.days.indexOf(view.day) : n - 1;
    await goTo(asked < 0 ? n - 1 : asked);
    el("app").classList.remove("booting");
    el("loader").classList.add("hide");
    state.booted = true;
    if (asked < 0) toast(/^\d{4}-\d\d-\d\d$/.test(view.day)
      ? `The archive has no data for ${fmtDate(view.day)}, so this is the newest day.` : "The address names no day in the archive, so this is the newest.");
    else if (view.area && !state.failed) {
      const rec = state.dayData.get(view.area);
      if (!rec) toast("No aircraft were seen in that area on this day.");
      else {
        if (!view.camera) { const [lat, lng] = h3.cellToLatLng(rec.hex); map.jumpTo({ center: [lng, lat] }); }
        pinArea(rec);
      }
    } else if (view.region) {
      if (!view.camera) flyToRegion(view.region, 0);
      openRegion(view.region);
    }
    if (!state.pinnedHex) showHint();
    saveView();
    map.on("moveend", saveView);
  }

  // kick off (route any async throw to an honest loader message)
  // The build id is written into this file and the page by scripts/stamp_assets.py.
  // If they differ, the page is an older cached copy: fetch it fresh, once. A page that already
  // carries ?v= never reloads again, so caches that disagree cannot loop.
  const BUILD = "dev";
  const meta = document.querySelector('meta[name="build"]');   // pages from before this have none
  const here = new URL(location.href), asked = here.searchParams.get("v");
  if ((!meta || meta.content !== BUILD) && !asked) {
    here.searchParams.set("v", BUILD);
    location.replace(here);
    return;
  }
  if (asked) { here.searchParams.delete("v"); history.replaceState(null, "", here); }
  const kick = () => initMap().catch((e) =>
    fail(e, "Couldn't start the map. Refresh to try again."));
  if (document.readyState !== "loading") kick();
  else document.addEventListener("DOMContentLoaded", kick);
})();
