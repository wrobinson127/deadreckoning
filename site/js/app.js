/* DEAD RECKONING — instrument logic.
   Loads per-day aggregates on demand and colors H3 hexes via feature-state so
   scrubbing only mutates state (geometry stays put) and stays well under 100ms.
   Anomaly z-scores are derived client-side from data/baselines.json. */
(function () {
  "use strict";

  // Per-theme map palette. Static layer colours (carpet, hex outline, glow,
  // hatch, airspace, city dot) and the basemap style differ per ground; the
  // DATA ramps live in color.js (DR_COLOR.setTheme). Dark is the default.
  const THEME = {
    dark: {
      basemap: "https://tiles.openfreemap.org/styles/dark",
      bg: "#0a0c0f",
      quietFill: "#6aa79c", quietOp: 0.14,
      hexLine: "rgba(10,12,15,0.55)",
      glow: "#ffdf8f",
      hatch: "rgba(150,165,180,0.9)",
      airspace: "#b39ddb",
      cityDot: "#9aa6b2",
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
      quietFill: "#3f9184", quietOp: 0.24,
      hexLine: "rgba(28,40,56,0.30)",
      glow: "#d8531c",
      hatch: "rgba(40,52,68,0.5)",
      airspace: "#6d4fb0",
      cityDot: "#5a6470",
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
  const QUIET_FILL = "#6aa79c";  // desaturated teal; luminance-separated from bg so
                                 // it stays legible under color-vision deficiency
  const QUIET_OP = 0.14;         // faint "watched" floor for conf>=medium, low-degraded
  const FILL_OP_MIN = 0.0;       // 0 at bad_ratio=0 so quiet hexes show pure carpet
  const FILL_OP_MAX = 0.72;      // cap so the basemap/geography ghosts through at peak
  const RAW_GAMMA = 0.6;         // <1: nonlinear boost so mid-range degraded % carries more energy
  const EXTREME_RATIO = 0.85;    // degraded hexes at/above this get a subtle glow (raw view)
  // The "Quiet coverage" and "Low-sample cells" checkboxes dim these two layers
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
  const AIRSPACE_COLOR = "#b39ddb";
  const AIRSPACE_DASH = {
    closed:          [3, 1.8],   // long dash — airspace formally closed
    reduced_coverage:[1, 2.5],   // fine dash — avoidance / sparse coverage
    known_test_area: [1, 1.5],   // dotted — recurring announced testing
  };
  const el = (id) => document.getElementById(id);
  const fmtDate = (s) => s; // ISO already human-legible; kept for future locale work

  const state = {
    manifest: null,
    baselines: {},
    stdFloor: 0.02,
    anomalyClip: 4,
    floor: 5,
    regionsGeo: null,
    regions: {},        // id -> profile
    events: [],
    dayCache: new Map(),// day -> {byHex:Map, records:[]}
    dayData: null,      // current day's byHex map
    mode: "raw",
    quiet: true,    // quiet-coverage carpet on by default
    hatch: true,    // low-sample hatch ON by default — "too few aircraft to judge"
                    // must not read as calm (the no-data vs no-interference rule);
                    // the sensor-desert around sparse hotspots is itself information
    cities: true,   // major-city dots + names on by default
    regional: false,// admin-1 (regional) borders off by default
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
  };

  // Preview builds (localhost) show draft content; the public origin never does.
  const PREVIEW = /^(localhost|127\.|0\.0\.0\.0|\[?::1\]?)$/.test(location.hostname);

  // ---------- data ----------
  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return r.json();
  }

  // Daily aggregates are stored gzip-compressed (data/daily/*.json.gz) to keep
  // the archive small. Decompress client-side with the native DecompressionStream
  // API — no library. Static hosts (GitHub Pages, python http.server) serve .gz
  // as an opaque body without a Content-Encoding header, so the browser does NOT
  // auto-inflate it and we must do it here.
  async function getGzJSON(url) {
    if (typeof DecompressionStream === "undefined") {
      throw new Error("This browser lacks DecompressionStream (gzip); please update it.");
    }
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    const stream = r.body.pipeThrough(new DecompressionStream("gzip"));
    const text = await new Response(stream).text();
    return JSON.parse(text);
  }

  async function loadDay(day) {
    if (state.dayCache.has(day)) return state.dayCache.get(day);
    const records = await getGzJSON(`data/daily/${day}.json.gz`);
    const byHex = new Map();
    for (const r of records) byHex.set(r.hex, r);
    const entry = { records, byHex };
    state.dayCache.set(day, entry);
    return entry;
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
    if (state.mode === "coverage") {
      const t = covNorm(na);
      return { k: "val", c: DR_COLOR.coverage(t), op: 0.32 + 0.45 * t };
    }
    if (state.mode === "raw") {
      const t = Math.pow(br, RAW_GAMMA);   // nonlinear: mid-range pops
      return { k: "val", c: DR_COLOR.raw(t), op: opFor(t),
               ex: br >= EXTREME_RATIO ? 1 : 0 };
    }
    // anomaly
    const bl = state.baselines[rec.hex];
    if (!bl) return { k: "val", c: "#1c2430", op: 0.18 }; // measured, no baseline yet
    const z = (br - bl.mean) / Math.max(bl.std, state.stdFloor);
    // Opacity is DECOUPLED from z: any above-baseline cell gets a legible fixed
    // floor (was op = z/clip, which pushed mean anomaly opacity to ~0.09 and made
    // the layer read as empty). Cells at or below their own baseline are not
    // anomalies — the point of this view — so they recede to a faint ghost
    // (chronic zones that match their baseline correctly go quiet here). The
    // magma ramp still sorts intensity by color; opacity just guarantees any real
    // anomaly is visible. 2.7 glow on the strongest (>= 70% of the clip).
    const zc = Math.max(0, Math.min(1, z / state.anomalyClip));
    const op = z <= 0 ? 0.05 : 0.35 + 0.4 * zc;
    return { k: "val", c: DR_COLOR.anomaly(z, state.anomalyClip),
             op, z,
             ex: z >= state.anomalyClip * 0.7 ? 1 : 0 };
  }

  function anomalyZ(rec) {
    const bl = state.baselines[rec.hex];
    if (!bl) return null;
    const br = Number(rec.bad_ratio) || 0;
    return (br - bl.mean) / Math.max(bl.std, state.stdFloor);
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
      const r = await fetch(pal().basemap);
      if (r.ok) style = curateStyle(await r.json());
    } catch (e) { /* offline: keep fallback */ }

    // Land framed on the Baltic / Eastern-Europe hotspot — the chronic bloom the
    // whole instrument is about, and the anchor example the intro teaches. At the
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
        center: [26, 55],
        zoom: 4.3,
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
        "NIC data © adsb.lol (ODbL) · basemap © OpenStreetMap contributors",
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
    const ready = () => { if (mapReady) return; mapReady = true; onMapReady(); };
    map.on("load", ready);
    // Watchdog: reassure at 8s; fall back to a keyless minimal basemap at 11s so
    // the app never hangs on a slow/unreachable tile CDN.
    setTimeout(() => {
      const l = el("loader");
      if (l && !l.classList.contains("hide") && !l.classList.contains("failed")) {
        l.querySelector(".msg").textContent = "acquiring signal: loading the archive…";
      }
    }, 8000);
    setTimeout(() => {
      if (mapReady) return;
      try {
        map.setStyle(fallbackStyle());
        map.once("styledata", ready);
        toast("basemap slow: using a minimal map");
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
    // measured hex. Default on. Reads as coverage at continental zoom; never
    // competes with a bloom (QUIET_OP is a whisper vs the signal ramp above it).
    map.addLayer({
      id: "hex-quiet", type: "fill", source: "hexes",
      paint: {
        "fill-color": pal().quietFill,
        "fill-opacity": ["case", ["==", ["feature-state", "k"], "val"], pal().quietOp, 0],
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
    // (the sensor-desert must not read as calm; "Low-sample cells" only dims it).
    map.addLayer({
      id: "hex-insuf", type: "fill", source: "hexes",
      paint: {
        "fill-pattern": "hatch",
        "fill-opacity": ["case", ["==", ["feature-state", "k"], "insuf"], HATCH_OP, 0],
      },
    }, before);

    raiseBorders();
    wireHexInteraction();
    boot().catch((e) => fail(e));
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
    closed: (z) => `Closed to civil aviation since ${z.since}.`,
    reduced_coverage: (z) => `Reduced coverage: widely avoided, sparsely received`
      + (z.since && z.since !== "recurring" ? ` since ${z.since}` : "") + ".",
    known_test_area: (z) => `Known GPS-testing range: recurring, announced tests.`,
  };
  function showZoneCard(id, point) {
    const z = state.airspace[id];
    if (!z) return;
    const card = el("zoneCard");
    const lead = (ZONE_LEAD[z.type] || (() => ""))(z);
    const srcs = (z.sources || []).map((s) =>
      `<a href="${s.url}" target="_blank" rel="noopener">${escapeHtml(s.title)}</a>`).join("");
    const reg = (z.region_id && state.regions[z.region_id])
      ? `<button class="zc-region" data-rid="${z.region_id}">See the ${escapeHtml(state.regions[z.region_id].display_name || z.region_id)} region →</button>`
      : "";
    card.innerHTML =
      `<button class="zc-close" aria-label="close">×</button>
       <div class="zc-title">${escapeHtml(z.label)}</div>
       <div class="zc-lead">${escapeHtml(lead)}</div>
       <div class="zc-note">${escapeHtml(z.note || "")}</div>
       ${reg}
       <div class="zc-src">${srcs}</div>`;
    card.querySelector(".zc-close").addEventListener("click", hideZoneCard);
    const rb = card.querySelector(".zc-region");
    if (rb) rb.addEventListener("click", () => { hideZoneCard(); openRegion(rb.dataset.rid); });
    card.style.left = Math.min(window.innerWidth - 330, point.x + 14) + "px";
    card.style.top = Math.min(window.innerHeight - 220, point.y + 14) + "px";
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

  function renderDay() {
    const day = state.manifest.days[state.idx];
    const entry = state.dayCache.get(day);
    if (!entry) return;
    ensureGeometry(entry.records);
    const nextActive = new Set();
    let nHigh = 0, nInsuf = 0;
    for (const r of entry.records) {
      const st = styleFor(r);
      map.setFeatureState({ source: "hexes", id: r.hex },
        { c: st.c, k: st.k, op: st.op, ex: st.ex || 0 });
      nextActive.add(r.hex);
      if (r.confidence === "high") nHigh++;
      if (st.k === "insuf") nInsuf++;
    }
    // clear hexes that were shown yesterday but not today
    for (const h of state.prevActive) {
      if (!nextActive.has(h)) map.setFeatureState({ source: "hexes", id: h }, { c: null, k: "none", op: 0, ex: 0 });
    }
    state.prevActive = nextActive;
    state.dayData = entry.byHex;
    refreshReadout();
    el("scrubMeta").textContent =
      `${entry.records.length.toLocaleString()} cells · ${nHigh.toLocaleString()} high-confidence`;
  }

  async function goTo(idx) {
    idx = Math.max(0, Math.min(state.manifest.days.length - 1, idx));
    state.idx = idx;
    // Re-entrancy token: holding an arrow key or scrubbing fires overlapping
    // loads; without this, a slow earlier fetch resolving late could paint a
    // stale day over a newer one. Only the most recent navigation may render.
    const token = ++state.navToken;
    clearPin();   // a pinned cell's affected-aircraft list is day-specific
    resetReadout();   // never show the previous day's value under the new date
    const day = state.manifest.days[idx];
    el("mapDate").textContent = fmtDate(day);
    el("slider").value = idx;
    updateTrackFill();
    drawTrend();   // move the trend-strip cursor to the current day
    try {
      await loadDay(day);
      if (token !== state.navToken) return;   // superseded by a newer navigation
      renderDay();
    } catch (e) {
      if (token !== state.navToken) return;   // stale failure from a superseded load
      // A listed day that won't load/parse is a real gap, not "awaiting nightly"
      // (the manifest only ever lists already-processed days). Make it legible and
      // persistent — which day failed — instead of a fleeting toast.
      console.error(`day ${day} failed to load:`, e);
      el("scrubMeta").textContent = `no data for ${day}: see console`;
      toast(`no data for ${day}`);
      return;
    }
    updateEventPins(day);   // spatial markers for events within ±1 day of this date
  }

  // ---------- hover readout + pinned affected-aircraft ----------
  function wireHexInteraction() {
    map.on("mousemove", "hex-fill", (e) => {
      if (state.pinnedHex) return;   // a pinned readout is not disturbed by hover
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
      // Tapping a cell shows its readout — essential on touch, where there is no
      // hover. A degraded hex carries its top affected-aircraft list, so it pins;
      // any other valued cell just shows its value + aircraft count.
      const hf = map.getLayer("hex-fill")
        ? map.queryRenderedFeatures(e.point, { layers: ["hex-fill"] }) : [];
      if (hf.length) {
        const rec = state.dayData && state.dayData.get(hf[0].id);
        if (rec) {
          if (Array.isArray(rec.flights)) pinFlights(rec);
          else showReadout(rec);
          return;
        }
      }
      // otherwise region hit-test on click (point in region polygon)
      const rid = regionAt(e.lngLat.lng, e.lngLat.lat);
      if (rid) { clearPin(); openRegion(rid); return; }
      clearPin();   // clicking empty airspace/water unpins
    });
    el("roClose").addEventListener("click", clearPin);
  }

  function pinFlights(rec) {
    state.pinnedHex = rec.hex;
    showReadout(rec, true);
  }
  function clearPin() {
    if (!state.pinnedHex) return;
    state.pinnedHex = null;
    resetReadout();
  }
  // Unconditional reset to the empty state (day change, empty ground, unpin).
  function resetReadout() {
    if (state.pinnedHex) return;
    el("roClose").hidden = true;
    el("roFlights").hidden = true;
    el("roFlights").innerHTML = "";
    el("readout").classList.add("empty");
    el("readout").classList.remove("pinned");
    el("roVal").textContent = "–";
    el("roAircraft").textContent = "tap a cell";
    el("roConf").textContent = "";
    el("roConf").className = "conf";
    el("readout").classList.remove("low-sample");
  }
  // After a day or mode change: redraw the pinned or hovered cell from the
  // current day's data, or clear the readout if that cell has no record now.
  function refreshReadout() {
    const id = state.pinnedHex || state.hoverHex;
    const rec = id && state.dayData && state.dayData.get(id);
    if (rec) showReadout(rec, !!state.pinnedHex);
    else { state.pinnedHex = null; resetReadout(); }
  }

  // unix-seconds -> UTC HH:MM (aggregates and dates are UTC everywhere)
  function utcHM(ts) {
    const d = new Date(ts * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
  }

  function showReadout(rec, pinned) {
    const ro = el("readout");
    ro.classList.remove("empty");
    ro.classList.remove("collapsed");   // pop open if it was folded (mobile default)
    const z = anomalyZ(rec);
    const br = Number(rec.bad_ratio) || 0, na = Number(rec.n_aircraft) || 0;
    // Below the aircraft floor (the same test the map's hatch uses) there is no
    // value to show: muted, the legend's low-sample label, and the count only.
    const low = na < state.floor;
    ro.classList.toggle("low-sample", low);
    if (low) {
      el("roVal").textContent = "too few aircraft";
      el("roAircraft").textContent = `${na} aircraft`;
    } else if (state.mode === "anomaly") {
      el("roVal").textContent = z == null ? "–" : (z >= 0 ? "+" : "") + z.toFixed(1) + "σ";
    } else {
      el("roVal").textContent = (br * 100).toFixed(0) + "%";
    }
    if (!low) el("roAircraft").textContent = `${na} aircraft · ${(br * 100).toFixed(0)}% degraded`;
    const c = el("roConf");
    c.textContent = rec.confidence;
    c.className = "conf " + rec.confidence;

    // pinned view: the aircraft that drove this cell's degraded reading, from the
    // daily artifact (public ADS-B callsigns). Graceful empty state otherwise.
    const fl = el("roFlights"), close = el("roClose");
    ro.classList.toggle("pinned", !!pinned);
    if (pinned) {
      close.hidden = false;
      const flights = rec.flights || [];
      if (flights.length) {
        const rows = flights.map((f) =>
          `<div class="fl"><span class="fl-cs">${escapeHtml(f.cs || f.ic || "–")}</span>` +
          `<span class="fl-win">${utcHM(f.t0)}–${utcHM(f.t1)}Z</span>` +
          `<span class="fl-nd">${f.nd}</span></div>`).join("");
        fl.innerHTML =
          `<div class="fl-head">affected aircraft · top ${flights.length}` +
          `<span class="fl-key">callsign · window · degraded reports</span></div>` + rows;
      } else {
        fl.innerHTML = `<div class="fl-empty">no affected-aircraft detail for this cell</div>`;
      }
      fl.hidden = false;
    } else {
      close.hidden = true;
      fl.hidden = true;
    }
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
    state.activeRegion = rid;
    document.querySelectorAll(".chip").forEach((c) =>
      c.classList.toggle("active", c.dataset.rid === rid));
    el("drRid").textContent = rid;
    el("drName").textContent = prof.display_name || rid;
    const body = el("drBody");
    // Draft badge gates like events do: approved content (draft:false) never
    // shows it; genuinely-draft regions show it in preview builds only, never
    // on the public origin. (Previously hardcoded, which mislabeled every
    // approved region as DRAFT on the live site.)
    const regionDraft = state.regionsDraft || !!prof.draft;
    body.innerHTML = (regionDraft && PREVIEW)
      ? `<span class="draft-tag">DRAFT: pending author review</span>`
      : "";

    // trend sparkline
    let series = [];
    try { series = (await getJSON(`data/regions/${rid}.json`)).series || []; } catch (e) {}
    body.insertAdjacentHTML("beforeend",
      `<div class="section-label">${series.length ? series.length + "-day " : ""}trend · mean degraded ratio</div>
       <svg class="spark" id="sparkSvg"></svg>
       <div class="spark-axis"><span>${series[0]?.date || ""}</span><span>${series.at(-1)?.date || ""}</span></div>`);
    drawSpark(series);

    const ctx = prof.context || {};
    const sec = (label, txt) => txt
      ? `<div class="section-label">${label}</div><p>${escapeHtml(txt)}</p>` : "";
    // The disclaimer sits directly above the interpretive prose it governs (the
    // causes / actors / interpretation below) — NOT above the region's own
    // measured trend sparkline, which is measurement. Point-of-use honesty.
    if (ctx.typical_causes || ctx.known_actors || ctx.interpretation_notes) {
      body.insertAdjacentHTML("beforeend",
        `<div class="drawer-interp"><p class="drawer-disclaimer">Analyst interpretation from public reporting, not measurement.</p></div>`);
    }
    body.insertAdjacentHTML("beforeend",
      sec("Typical causes", ctx.typical_causes) +
      sec("Known actors (reported)", ctx.known_actors) +
      sec("Interpretation", ctx.interpretation_notes));

    // sources
    if (ctx.sources && ctx.sources.length) {
      const items = ctx.sources.map((s) => {
        if (typeof s === "string")
          return `<li class="needs-source">${escapeHtml(s)}</li>`;
        return `<li><a href="${encodeURI(s.url || "#")}" target="_blank" rel="noopener">${escapeHtml(s.title || s.url)}</a>${s.note ? ": " + escapeHtml(s.note) : ""}</li>`;
      }).join("");
      body.insertAdjacentHTML("beforeend",
        `<div class="section-label">Sources</div><ul class="src-list">${items}</ul>`);
    }

    // events for this region
    const evs = state.events.filter((e) => e.region_id === rid)
      .sort((a, b) => (a.date < b.date ? 1 : -1));
    if (evs.length) {
      const lis = evs.map((e) => `<li>
        <span class="e-date">${e.date}</span><span class="e-type">${e.type || ""}</span>
        <span class="e-title">${escapeHtml(e.title)}</span>
        <span class="e-one">${escapeHtml(e.one_line || "")}</span></li>`).join("");
      body.insertAdjacentHTML("beforeend",
        `<div class="section-label">Events</div><ul class="events-list">${lis}</ul>`);
    }
    el("drawer").classList.add("open");
    el("drawer").setAttribute("aria-hidden", "false");
    el("map").classList.add("drawer-open");
  }

  function closeRegion() {
    el("drawer").classList.remove("open");
    el("drawer").setAttribute("aria-hidden", "true");
    el("map").classList.remove("drawer-open");
    state.activeRegion = null;
    document.querySelectorAll(".chip").forEach((c) => c.classList.remove("active"));
  }

  function drawSpark(series) {
    const svg = d3.select("#sparkSvg");
    svg.selectAll("*").remove();
    const node = svg.node();
    const w = node.clientWidth || 320, h = 68, pad = 4;
    // theme tokens, so the chart follows light and dark like the rest of the page
    const cs = getComputedStyle(document.documentElement);
    const tok = (n, d) => (cs.getPropertyValue(n) || d).trim();
    const accent = tok("--phosphor", "#35e0d0"), faint = tok("--ink-faint", "#727f92"),
          mono = tok("--mono", "monospace");
    const pts = series.filter((d) => d.mean_bad_ratio != null);
    if (pts.length < 2) {
      svg.append("text").attr("x", w / 2).attr("y", h / 2)
        .attr("fill", faint).attr("font-size", 11).attr("text-anchor", "middle")
        .attr("font-family", mono).text("insufficient history");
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
        .attr("font-family", mono).text(v === 0 ? "0" : Math.round(v * 100) + "%");
    }
    const area = d3.area().x((d, i) => x(i)).y0(h - pad).y1((d) => y(d.mean_bad_ratio)).curve(d3.curveMonotoneX);
    const line = d3.line().x((d, i) => x(i)).y((d) => y(d.mean_bad_ratio)).curve(d3.curveMonotoneX);
    svg.append("path").datum(pts).attr("d", area).attr("fill", accent).attr("fill-opacity", 0.12);
    svg.append("path").datum(pts).attr("d", line).attr("fill", "none")
      .attr("stroke", accent).attr("stroke-width", 1.5);
    const last = pts.at(-1);
    svg.append("circle").attr("cx", x(pts.length - 1)).attr("cy", y(last.mean_bad_ratio))
      .attr("r", 2.5).attr("fill", accent);
  }

  // ---------- global trend strip (the always-visible acceleration band) ----------
  // One point per UTC day across the WHOLE archive: how many cells were strongly
  // degraded (bad_ratio >= the strong threshold) that day. This gives the time
  // dimension permanent presence — the arc of interference is visible without
  // opening a region — while the full scrubber stays folded by default. Honestly
  // scoped to the days that exist (the coverage label states the span); it grows
  // as the backfill deepens. Cheap to redraw (88 points), so we just redraw on
  // each day change rather than sync a separate cursor. Reuses d3.
  function drawTrend() {
    const svg = d3.select("#trendSvg");
    const node = svg.node();
    if (!node) return;
    svg.selectAll("*").remove();
    const series = state.trend || [];
    const w = node.clientWidth || 600, h = node.clientHeight || 52, pad = 2;
    if (series.length < 2) return;
    // left gutter for the y ticks, bottom band for the year ticks
    const gl = 34, gb = 14;
    // x matches the scrubber track below (the svg is inset by CSS so its plot
    // area starts where the track does), so a day sits at the same x in both
    const x = d3.scaleLinear().domain([0, series.length - 1]).range([gl, w]);
    const maxY = d3.max(series, (d) => d.strong) || 1;
    const y = d3.scaleLinear().domain([0, maxY]).range([h - gb, pad + 4]);
    const cs = getComputedStyle(document.documentElement);
    const accent = (cs.getPropertyValue("--phosphor") || "#35e0d0").trim();
    const faint = (cs.getPropertyValue("--ink-faint") || "#727f92").trim();
    const mono = (cs.getPropertyValue("--mono") || "monospace").trim();
    // y axis: 0 and the archive peak, in cells per day (unit named in the strip head)
    for (const v of [0, maxY]) {
      svg.append("text").attr("x", gl - 6).attr("y", y(v)).attr("dy", "0.32em")
        .attr("text-anchor", "end").attr("fill", faint).attr("font-size", 11)
        .attr("font-family", mono).text(v.toLocaleString());
    }
    svg.append("line").attr("x1", gl).attr("x2", w - pad).attr("y1", y(0)).attr("y2", y(0))
      .attr("stroke", faint).attr("stroke-opacity", 0.5);
    // x axis: a tick and label at the first archived day of each year
    let lastYear = null;
    series.forEach((d, i) => {
      const yr = d.date.slice(0, 4);
      if (yr === lastYear) return;
      lastYear = yr;
      if (i === 0 && series.length > 1 && series[1].date.slice(0, 4) !== yr) return;
      const xi = x(i);
      svg.append("line").attr("x1", xi).attr("x2", xi).attr("y1", y(0)).attr("y2", y(0) + 4)
        .attr("stroke", faint);
      svg.append("text").attr("x", xi + 3).attr("y", h - 1).attr("fill", faint)
        .attr("font-size", 11).attr("font-family", mono).text(yr);
    });
    const area = d3.area().x((d, i) => x(i)).y0(y(0))
      .y1((d) => y(d.strong)).curve(d3.curveMonotoneX);
    const line = d3.line().x((d, i) => x(i)).y((d) => y(d.strong)).curve(d3.curveMonotoneX);
    svg.append("path").datum(series).attr("d", area).attr("fill", accent).attr("fill-opacity", 0.13);
    svg.append("path").datum(series).attr("d", line).attr("fill", "none")
      .attr("stroke", accent).attr("stroke-width", 1.3).attr("stroke-opacity", 0.85);
    const i = Math.max(0, Math.min(series.length - 1, state.idx));
    const mx = x(i);
    svg.append("line").attr("x1", mx).attr("x2", mx).attr("y1", 0).attr("y2", y(0))
      .attr("stroke", accent).attr("stroke-width", 1).attr("stroke-opacity", 0.9);
    svg.append("circle").attr("cx", mx).attr("cy", y(series[i].strong))
      .attr("r", 2.4).attr("fill", accent);
    // put a NUMBER on the strip so it reads as magnitude, not just shape: the
    // scrubbed day's strong-cell count, plus the archive peak for scale.
    const now = el("trendNow");
    if (now) now.textContent = `${series[i].strong.toLocaleString()} this day · peak ${maxY.toLocaleString()}`;
  }

  // Click anywhere on the strip to jump to that day (the strip is a second, always-
  // visible way to move through time even while the full scrubber is folded).
  function wireTrend() {
    const svg = el("trendSvg");
    if (!svg) return;
    svg.addEventListener("click", (e) => {
      const series = state.trend || [];
      if (series.length < 2) return;
      const r = svg.getBoundingClientRect();
      const gl = 34;   // matches the y-tick gutter in drawTrend
      const frac = Math.max(0, Math.min(1, (e.clientX - r.left - gl) / (r.width - gl)));
      if (state.playing) togglePlay();
      goTo(Math.round(frac * (series.length - 1)));
    });
    let rAF = 0;
    window.addEventListener("resize", () => {
      cancelAnimationFrame(rAF);
      rAF = requestAnimationFrame(() => { drawTrend(); declutterPinLabels(); });
    });
  }

  // ---------- scrubber / ticks / events ----------
  function buildTicks() {
    const days = state.manifest.days;
    const ticks = el("ticks");
    ticks.innerHTML = "";
    const n = days.length;
    const eventByDay = new Map();
    for (const e of state.events) eventByDay.set(e.date, (eventByDay.get(e.date) || []).concat(e));
    days.forEach((d, i) => {
      const left = n === 1 ? 50 : (i / (n - 1)) * 100;
      const t = document.createElement("div");
      t.className = "tick";
      t.style.left = left + "%";
      ticks.appendChild(t);
    });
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
      const pin = document.createElement("div");
      pin.className = "tick event" + (e.date_precision === "approximate" ? " approx" : "");
      pin.style.left = left + "%";
      pin.addEventListener("mouseenter", (ev) => showEventCard(e, ev.target));
      pin.addEventListener("mouseleave", hideEventCard);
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
    labs.forEach((l) => l.classList.remove("hidden"));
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
    const disputed = e.disputed ? `<span class="e-tag">disputed</span>` : "";
    const draftTag = (state.eventsDraft || e.draft) ? `<span class="e-tag draft">draft</span>` : "";
    const approx = e.date_precision === "approximate"
      ? `<span class="e-tag approx">date approximate</span>` : "";
    const note = e.editorial_note
      ? `<div class="e-note">${escapeHtml(e.editorial_note)}</div>` : "";
    card.innerHTML = `<div class="e-date">${e.date} · ${e.type || ""}${disputed}${draftTag}${approx}</div>
      <div class="e-title">${escapeHtml(e.title)}</div>
      <div class="e-one">${escapeHtml(e.one_line || "")}</div>${note}`;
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

  function updateTrackFill() {
    const n = state.manifest.days.length;
    const pct = n <= 1 ? 100 : (state.idx / (n - 1)) * 100;
    el("trackFill").style.width = pct + "%";
  }

  const PLAY_DWELL_MS = 620;   // on-screen dwell per day AFTER it renders (consistent cadence)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function togglePlay() {
    state.playing = !state.playing;
    el("playBtn").textContent = state.playing ? "❚❚" : "▶";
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
      loadDay(days[after]).catch(() => {});   // warm the next day's cache
      await sleep(PLAY_DWELL_MS);
    }
  }

  // ---------- jump-to-date calendar ----------
  // Click the top date to open a month calendar; days present in the archive are
  // clickable (goTo). Gaps and dates outside the archive are shown but inert, so a
  // reader can see exactly which days exist. UTC throughout (the archive is UTC).
  let calMonth = null;   // Date at UTC midnight of the 1st of the displayed month
  const MON = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];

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
    dp.hidden = false;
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
      html += `<div class="dp-day${avail ? " avail" : ""}${s === cur ? " cur" : ""}"`
        + `${avail ? ` data-day="${s}"` : ""}>${d}</div>`;
    }
    const grid = el("dpGrid"); grid.innerHTML = html;
    grid.querySelectorAll(".dp-day.avail").forEach((c) =>
      c.addEventListener("click", () => {
        if (state.playing) togglePlay();
        goTo(idx.get(c.dataset.day)); closeCalendar();
      }));
    el("dpPrev").disabled = ym(y, m) <= first.slice(0, 7);
    el("dpNext").disabled = ym(y, m) >= last.slice(0, 7);
    el("dpFoot").innerHTML = `${days.length} days · <span class="nw">${escapeHtml(first)}</span>`
      + ` to <span class="nw">${escapeHtml(last)}</span>`;
  }

  // ---------- mode / coverage ----------
  function setMode(mode) {
    state.mode = mode;
    document.querySelectorAll("#modeToggle button").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));
    const L = ({
      raw:      { title: "Aircraft with degraded GPS", ramp: "raw",  lo: "0%",     hi: "100%",
                  cap: "Share of aircraft reporting degraded GPS in each cell this day." },
      anomaly:  { title: "Anomaly vs baseline (σ)",    ramp: "anom", lo: "normal", hi: state.anomalyClip + "σ+",
                  cap: "Where interference is new or worsening versus each cell's own 28-day normal. Areas that match their long-run normal recede, even if chronically degraded." },
      coverage: { title: "Aircraft per cell (log)",    ramp: "cov",  lo: "5",      hi: "1,500+",
                  cap: "How heavily each area is watched, so you can tell blindness from calm." },
    })[mode] || {};
    el("legendTitle").textContent = L.title || "";
    el("legendRamp").className = "ramp " + (L.ramp || "raw");
    el("legLo").textContent = L.lo || "";
    el("legHi").textContent = L.hi || "";
    el("legendCap").textContent = L.cap || "";
    // the quiet carpet is not drawn in Coverage mode, so its key row goes too
    const qRow = document.querySelector("#legend .swatch.quiet");
    if (qRow) qRow.parentElement.hidden = mode === "coverage";
    // The quiet carpet is context for the signal views; in Coverage mode the
    // density ramp already shows "how heavily watched", so hide it to avoid tinting.
    // (Its checkbox only dims it; see setQuiet.)
    const showCarpet = mode !== "coverage";
    if (map.getLayer("hex-quiet"))
      map.setLayoutProperty("hex-quiet", "visibility", showCarpet ? "visible" : "none");
    renderDay();   // also refreshes the readout in the new mode
    requestAnimationFrame(placeControls);   // legend height changes with the mode
  }
  function setQuiet(on) {
    state.quiet = on;
    const op = pal().quietOp * (on ? 1 : QUIET_DIM);
    map.setPaintProperty("hex-quiet", "fill-opacity",
      ["case", ["==", ["feature-state", "k"], "val"], op, 0]);
  }
  function setHatch(on) {
    state.hatch = on;
    map.setPaintProperty("hex-insuf", "fill-opacity",
      ["case", ["==", ["feature-state", "k"], "insuf"], on ? HATCH_OP : HATCH_OP_DIM, 0]);
  }
  // Basemap layer toggles (city labels/dots; admin-1 "regional" boundary lines).
  // Layer ids are per-theme (dark and positron name these differently).
  function setBasemapLayers(ids, on) {
    for (const id of ids)
      if (map.getLayer(id)) map.setLayoutProperty(id, "visibility", on ? "visible" : "none");
  }
  function setCities(on) { state.cities = on; setBasemapLayers(pal().cityLayers, on); }
  function setRegional(on) { state.regional = on; setBasemapLayers([pal().adminLayer], on); }

  // ---------- chrome ----------
  function buildChips() {
    const box = el("regionChips");
    box.innerHTML = "";
    const ids = state.regionsGeo.features.map((f) => f.properties.id);
    for (const rid of ids) {
      const prof = state.regions[rid] || {};
      const chip = document.createElement("div");
      chip.className = "chip"; chip.dataset.rid = rid;
      chip.textContent = prof.display_name || rid;
      chip.addEventListener("click", () => {
        if (state.activeRegion === rid) { closeRegion(); return; }
        flyToRegion(rid); openRegion(rid);
      });
      box.appendChild(chip);
    }
    const fade = () => box.classList.toggle("more-below",
      box.scrollTop + box.clientHeight < box.scrollHeight - 2);
    box.addEventListener("scroll", fade);
    window.addEventListener("resize", fade);
    requestAnimationFrame(fade);
  }
  function flyToRegion(rid) {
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
      { padding: { top: 90, bottom: 90, left: 90, right: 90 + dw }, maxZoom: 6, duration: 700 });
  }

  // On short maps (timeline open at 1024x768) the right column cannot stop
  // above the zoom + attribution controls without losing the region list, so
  // move the controls left of the column instead. Re-checked on resize and fold.
  function placeControls() {
    const rs = document.querySelector(".right-stack"),
          cc = document.querySelector(".maplibregl-ctrl-bottom-right");
    if (!rs || !cc) return;
    el("map").classList.remove("ctrl-beside");
    // the column's children can overflow its max-height, so measure them
    const bottom = Math.max(...[...rs.children].map((c) => c.getBoundingClientRect().bottom));
    const b = cc.getBoundingClientRect();
    if (bottom > b.top + 8) el("map").classList.add("ctrl-beside");
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (m) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
  }
  function toast(msg) {
    const t = el("toast"); t.textContent = msg; t.classList.add("show");
    setTimeout(() => t.classList.remove("show"), 2200);
  }
  function fail(e, msg) {
    console.error(e);
    const l = el("loader"), m = l && l.querySelector(".msg");
    if (l) l.classList.add("failed");   // stop the spinner under the error
    if (m) m.textContent = msg || "Signal lost. See the browser console.";
  }

  // No-WebGL fallback: the nightly job renders the latest day as a still picture
  // (scripts/render_static_day.py) with a sidecar naming its day. Shown only if
  // both load; otherwise the loader's message stands alone.
  async function showStatic() {
    try {
      const meta = await getJSON("assets/static-day.json");
      const img = el("staticImg");
      await new Promise((ok, bad) => { img.onload = ok; img.onerror = bad; img.src = "assets/static-day.png"; });
      img.alt = `Degraded GPS share per cell on ${meta.day}, centred on the Baltic`;
      el("staticCap").innerHTML =
        `Latest day in the archive, ${escapeHtml(meta.day)}: share of aircraft reporting degraded GPS per cell. ` +
        `A still picture with no basemap; hatched cells had too few aircraft to judge, bare ground had no aircraft seen, ` +
        `and dashed outlines mark closed or reduced-coverage airspace. ` +
        `<a href="methodology.html">Methodology</a> · <a href="validation.html">Validation</a>`;
      el("staticDay").hidden = false;
      el("loader").classList.add("has-static");
    } catch (e) { /* no picture: the message alone is still accurate */ }
  }

  // ---------- intro / orientation ----------
  const INTRO_KEY = "dr_front_v1";
  function showIntro() { el("intro").hidden = false; el("map").classList.add("fd-open"); }
  function hideIntro() {
    el("intro").hidden = true;
    el("map").classList.remove("fd-open");
    try { localStorage.setItem(INTRO_KEY, "1"); } catch (e) {}
  }
  function maybeShowIntro() {
    let seen = false;
    try { seen = localStorage.getItem(INTRO_KEY); } catch (e) {}
    if (!seen) showIntro();
  }

  // ---------- boot ----------
  async function boot() {
    const [manifest, baselines, regionsGeo, regions, events, airspaceGeo, airspace, trend] =
      await Promise.all([
        getJSON("data/manifest.json"),
        getJSON("data/baselines.json").catch(() => ({ hexes: {}, std_floor: 0.02 })),
        getJSON("content/regions.geojson").catch(() => ({ type: "FeatureCollection", features: [] })),
        getJSON("content/regions.json").catch(() => ({ regions: [] })),
        getJSON("content/events.json").catch(() => ({ events: [] })),
        getJSON("content/airspace.geojson").catch(() => ({ type: "FeatureCollection", features: [] })),
        getJSON("content/airspace.json").catch(() => ({ zones: [] })),
        getJSON("data/trend.json").catch(() => ({ series: [] })),
      ]);
    state.manifest = manifest;
    state.trend = trend.series || [];
    state.baselines = baselines.hexes || {};
    state.stdFloor = baselines.std_floor || 0.02;
    state.anomalyClip = manifest.anomaly_clip || 4;
    state.floor = manifest.min_aircraft_floor || 5;
    state.regionsGeo = regionsGeo;
    state.regions = Object.fromEntries((regions.regions || []).map((r) => [r.id, r]));
    state.events = events.events || [];
    state.eventsDraft = !!events.draft;
    state.regionsDraft = !!regions.draft;   // file-level draft flag from regions.json
    state.airspaceGeo = airspaceGeo;
    state.airspace = Object.fromEntries((airspace.zones || []).map((z) => [z.id, z]));
    addAirspace();

    // (legend text is set by setMode below, called after controls are wired)

    // scrubber bounds
    const n = manifest.days.length;
    el("slider").max = Math.max(0, n - 1);
    el("slider").value = n - 1;
    buildTicks();
    buildChips();
    // trend strip + the honest coverage-span readout (reads the actual archive
    // span, never hardcoded — it grows as the backfill deepens).
    el("trendCoverage").textContent =
      `Coverage: ${manifest.days[0]} → ${manifest.days.at(-1)} · ${n} days`;
    wireTrend();

    // wire controls
    document.querySelectorAll("#modeToggle button").forEach((b) =>
      b.addEventListener("click", () => setMode(b.dataset.mode)));
    const quietEl = el("quietToggle"), hatchEl = el("hatchToggle"),
          airspaceEl = el("airspaceToggle"),
          citiesEl = el("citiesToggle"), regionalEl = el("regionalToggle");
    quietEl.checked = state.quiet;      // default on
    hatchEl.checked = state.hatch;      // default on
    airspaceEl.checked = state.airspaceOn;  // default on
    citiesEl.checked = state.cities;    // default on
    regionalEl.checked = state.regional;// default off
    quietEl.addEventListener("change", (e) => setQuiet(e.target.checked));
    hatchEl.addEventListener("change", (e) => setHatch(e.target.checked));
    airspaceEl.addEventListener("change", (e) => setAirspace(e.target.checked));
    citiesEl.addEventListener("change", (e) => setCities(e.target.checked));
    regionalEl.addEventListener("change", (e) => setRegional(e.target.checked));
    setQuiet(state.quiet);           // apply initial visibility to the carpet layer
    setHatch(state.hatch);           // hatch defaults ON — show the sensor-desert
    setCities(state.cities);
    setRegional(state.regional);
    el("slider").addEventListener("input", (e) => {
      if (state.playing) togglePlay();
      goTo(+e.target.value);
    });
    el("playBtn").addEventListener("click", togglePlay);
    el("mapDate").addEventListener("click", toggleCalendar);
    el("dpPrev").addEventListener("click", () => shiftMonth(-1));
    el("dpNext").addEventListener("click", () => shiftMonth(1));
    el("drClose").addEventListener("click", closeRegion);
    el("introGo").addEventListener("click", hideIntro);
    el("helpBtn").addEventListener("click", showIntro);
    // Mobile nav: the hamburger toggles the links dropdown; tapping a link or
    // outside closes it. (Hidden on desktop, where the links flow inline.)
    const navToggle = el("navToggle"), navLinks = el("navLinks");
    if (navToggle && navLinks) {
      navToggle.addEventListener("click", (e) => {
        e.stopPropagation();
        const open = navLinks.classList.toggle("open");
        navToggle.setAttribute("aria-expanded", String(open));
      });
      navLinks.querySelectorAll("a").forEach((a) =>
        a.addEventListener("click", () => navLinks.classList.remove("open")));
      document.addEventListener("click", (e) => {
        if (navLinks.classList.contains("open") &&
            !navLinks.contains(e.target) && e.target !== navToggle)
          navLinks.classList.remove("open");
      });
    }
    // Collapsible overlay panels: every arrow tab folds its box (or the
    // timeline) away to declutter the map, and unfolds it again.
    document.querySelectorAll("[data-collapse]").forEach((btn) =>
      btn.addEventListener("click", () => {
        const box = btn.closest(".collapsible");
        if (!box) return;
        box.classList.toggle("collapsed");
        // the trend svg has zero width while the scrubber is folded, so redraw it
        // once the timeline is expanded and the strip has a measurable width.
        if (box.id === "scrubber" && !box.classList.contains("collapsed")) {
          drawTrend(); declutterPinLabels();
        }
        requestAnimationFrame(placeControls);
      }));
    // The timeline starts open where the window is tall enough (800px+) to keep
    // the map the hero; on shorter windows it starts folded to its tab.
    if (window.innerHeight < 800) el("scrubber").classList.add("collapsed");
    // On phones, start the layer + legend + watch-regions + readout panels folded
    // so they never cover the map (each stays reachable via its tab — the mobile
    // contract). The readout pops open automatically when a cell is tapped.
    if (window.matchMedia && window.matchMedia("(max-width: 760px)").matches) {
      el("controlsPanel").classList.add("collapsed");
      el("legend").classList.add("collapsed");
      el("regionBox").classList.add("collapsed");
      el("readout").classList.add("collapsed");
    }
    document.addEventListener("keydown", (e) => {
      if (!el("intro").hidden) { if (e.key === "Escape") hideIntro(); return; }
      if (!el("datePicker").hidden && e.key === "Escape") { closeCalendar(); return; }
      if (e.key === "ArrowLeft") goTo(state.idx - 1);
      else if (e.key === "ArrowRight") goTo(state.idx + 1);
      else if (e.key === " ") { e.preventDefault(); togglePlay(); }
      else if (e.key === "Escape") closeRegion();
    });

    window.addEventListener("resize", () => requestAnimationFrame(placeControls));
    setMode(state.mode);      // sync legend/buttons to the default view
    await goTo(n - 1);        // newest day
    el("loader").classList.add("hide");
    placeControls();
    maybeShowIntro();
  }

  // kick off (route any async throw to an honest loader message)
  const kick = () => initMap().catch((e) =>
    fail(e, "Couldn't start the map. See the browser console and refresh."));
  if (document.readyState !== "loading") kick();
  else document.addEventListener("DOMContentLoaded", kick);
})();
