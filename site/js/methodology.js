/* Charts for the Methodology page (Observable Plot, client-side).
   Reads assets/analysis/stats.json so every value stays live with the archive and the
   dated captions quarantine window-specificity. Mechanical only: no interpretation,
   no causal or significance language. (Sensor scatter + distribution render code is
   shared in spirit with js/writeup.js; kept self-contained here on purpose.) */
(function () {
  "use strict";
  var P = window.Plot;
  // Theme-aware palette: the charts follow the page theme (dark by default, light
  // on toggle). Text/leader colors come from the site's CSS tokens so they track
  // the theme; the warm mark color is set per theme for contrast on each ground.
  function palette() {
    var cs = getComputedStyle(document.documentElement);
    var v = function (n, d) { var x = cs.getPropertyValue(n).trim(); return x || d; };
    var dark = document.documentElement.getAttribute("data-theme") !== "light";
    return {
      INK_DIM: v("--ink-dim", "#8b96a3"),
      INK_FAINT: v("--ink-faint", "#727f92"),
      PANEL: v("--bg-panel", dark ? "#10141a" : "#ffffff"),
      WARM: dark ? "#e0673a" : "#c2531c"      // burnt orange, readable on the light panel
    };
  }
  function chartStyle(pal) { return { background: "transparent", color: pal.INK_DIM, fontSize: "12px", fontFamily: "var(--sans)", overflow: "visible" }; }
  var W = function (el) { return Math.max(240, Math.min(820, el.clientWidth || 760)); };

  // Short labels for on-chart text, by region id (the full name stays in the hover tip).
  var SHORT = {
    "baltic": "Baltic", "eastern-med": "Eastern Med", "black-sea": "Black Sea", "us-southwest": "US Southwest",
    "kaliningrad": "Kaliningrad", "persian-gulf": "Persian Gulf", "levant": "Levant",
    "ukraine-west": "Western Ukraine", "korea": "Korea", "red-sea": "Red Sea"
  };
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function fmtDate(s) { var p = s.split("-"); return +p[2] + " " + MON[p[1] - 1] + " " + p[0]; }
  function pct(v) { return (100 * v).toFixed(1) + "%"; }
  function fill(el, node) { el.innerHTML = ""; el.append(node); }

  // Per-point scatter labels with a greedy vertical declutter in approximate pixel
  // space; labels pulled clear of their dot get a faint leader line back to it.
  function labelMarks(items, xf, yf, plotW, plotH, ymaxDom, pal) {
    var placed = [], texts = [], links = [];
    items
      .map(function (it) { return { it: it, px: it.nx * plotW, py: (1 - it.ny) * plotH }; })
      .sort(function (a, b) { return a.py - b.py; })
      .forEach(function (o) {
        var right = o.it.nx > 0.62;
        var ly = o.py - 6, guard = 0;
        while (guard++ < 14 && placed.some(function (p) { return Math.abs(p.px - o.px) < 150 && Math.abs(p.ly - ly) < 14; })) ly -= 14;
        placed.push({ px: o.px, ly: ly });
        texts.push(P.text([o.it.d], {
          x: xf, y: yf, text: function () { return o.it.label; },
          dx: right ? -9 : 9, dy: ly - o.py, fill: pal.INK_DIM, fontSize: 12,
          textAnchor: right ? "end" : "start"
        }));
        if (o.py - ly > 13) {
          var ldy = (1 - ly / plotH) * ymaxDom;
          links.push(P.link([o.it.d], { x1: xf, y1: yf, x2: xf, y2: function () { return ldy; },
            stroke: pal.INK_FAINT, strokeWidth: 0.6, strokeOpacity: 0.6 }));
        }
      });
    return links.concat(texts);
  }

  var stats;

  // Where the map can't see: aircraft counted per day against the degraded share.
  function renderSensor() {
    var el = document.querySelector('.plot[data-chart="sensor"]'); if (!el) return;
    var rows = Object.keys(stats.regions).map(function (id) { var r = stats.regions[id]; return { name: r.name, label: SHORT[id] || r.name, x: r.mean_aircraft_per_day, y: r.mean_interference }; })
      .filter(function (d) { return d.x; });
    var ymax = Math.max.apply(null, rows.map(function (d) { return d.y; }));
    var lg = function (v) { return Math.log(v) / Math.LN10; };
    var lo = Math.min.apply(null, rows.map(function (d) { return lg(d.x); }));
    var hi = Math.max.apply(null, rows.map(function (d) { return lg(d.x); }));
    var w = W(el), mL = 52, mR = 20, mT = 12, mB = 34, yd = ymax * 1.18;
    var pal = palette();
    fill(el, P.plot({
      width: w, height: 380, marginLeft: mL, marginRight: mR, marginTop: mT, marginBottom: mB, style: chartStyle(pal),
      x: { type: "log", grid: true, label: "Aircraft counted per day, on a log scale" },
      y: { grid: true, domain: [0, yd], tickFormat: "%", label: "Average share with degraded GPS" },
      marks: [
        P.dot(rows, { x: "x", y: "y", fill: pal.WARM, symbol: "square", r: 5, stroke: pal.PANEL,
          title: function (d) { return d.name + "\n" + Math.round(d.x).toLocaleString() + " aircraft counted per day\n" + pct(d.y) + " with degraded GPS on average"; }, tip: true })
      ].concat(labelMarks(rows.map(function (d) { return { d: d, label: d.label, nx: (lg(d.x) - lo) / (hi - lo), ny: d.y / yd }; }), "x", "y", w - mL - mR, 380 - mT - mB, yd, pal))
    }));
  }

  // Thresholds: per-area degraded share (pre-binned counts, log y).
  function renderDistribution() {
    var el = document.querySelector('.plot[data-chart="distribution"]'); if (!el) return;
    var bins = stats.distribution.bins.filter(function (b) { return b.c > 0; });
    var maxc = Math.max.apply(null, bins.map(function (b) { return b.c; }));
    var pal = palette();
    fill(el, P.plot({
      width: W(el), height: 300, marginLeft: 60, marginRight: 16, style: chartStyle(pal),
      x: { tickFormat: "%", label: "Share of the area's aircraft that were degraded" },
      y: { type: "log", domain: [0.9, maxc * 1.4], grid: true, label: "Areas, counted once per day" },
      marks: [
        P.rectY(bins, { x1: "x0", x2: "x1", y1: 0.9, y2: "c", fill: pal.WARM, fillOpacity: 0.85, inset: 0.5,
          title: function (d) { return pct(d.x0) + " to " + pct(d.x1) + "\n" + d.c.toLocaleString(); }, tip: true }),
        P.ruleY([0.9])
      ]
    }));
  }

  // Every tracked region: its average day and its highest day.
  function renderGlance() {
    var el = document.getElementById("glanceTable"); if (!el) return;
    var rows = Object.keys(stats.regions).map(function (id) { return stats.regions[id]; })
      .sort(function (a, b) { return b.mean_interference - a.mean_interference; });
    el.innerHTML = "<thead><tr><th>Region</th><th class=\"num\">Average degraded share</th><th class=\"num\">Highest day</th><th>Date of highest day</th></tr></thead><tbody>" +
      rows.map(function (r) {
        return "<tr><td>" + r.name + "</td><td class=\"num\">" + pct(r.mean_interference) + "</td><td class=\"num\">" + pct(r.peak_ratio) +
          "</td><td>" + fmtDate(r.peak_day) + "</td></tr>";
      }).join("") + "</tbody>";
  }

  // Dated captions: the window every figure covers.
  function fillDated() {
    var a = stats.archive, txt = "Data from " + fmtDate(a.start) + " to " + fmtDate(a.end) + ".";
    Array.prototype.forEach.call(document.querySelectorAll("[data-dated]"), function (n) { n.textContent = txt; });
  }

  // The newest day's counts, fetched when their section is first opened.
  async function renderNewest() {
    var day = stats.archive.end;
    var r = await fetch("data/daily/" + day + ".json.gz");
    var recs = JSON.parse(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).text());
    var high = recs.filter(function (c) { return c.confidence === "high"; }).length;
    var p = document.getElementById("newest");
    p.textContent = "The archive has " + stats.archive.n_days.toLocaleString() + " days, up to " + fmtDate(day) + ". On that day, " +
      recs.length.toLocaleString() + " areas had at least one aircraft, and " + high.toLocaleString() + " of them had 10 or more.";
    p.hidden = false;
  }

  function renderPlots() { renderSensor(); renderDistribution(); }

  // the same count the map shows, from the same file
  fetch("data/trend.json").then(function (r) { return r.json(); }).then(function (t) {
    var n = t.series.reduce(function (sum, d) { return sum + d.measured; }, 0);
    if (!n) return;
    document.getElementById("checksN").textContent =
      (n / 1e6).toFixed(1) + " million daily GPS checks since " + t.series[0].date.slice(0, 4) + ".";
    document.getElementById("checks").hidden = false;
  }).catch(function (e) { console.error("count of checks not loaded", e); });

  (async function () {
    try {
      stats = await (await fetch("assets/analysis/stats.json")).json();
      fillDated();
      renderGlance();
      var days = document.getElementById("missing-days"), asked = false;
      var newest = function () { if (days.open && !asked) { asked = true; renderNewest().catch(function (e) { console.error("newest day not loaded", e); }); } };
      days.addEventListener("toggle", newest);
      newest();
      if (window.Plot) {
        renderPlots();
        // a chart in a closed section has no width until the section opens
        document.querySelectorAll("details").forEach(function (d) { if (d.querySelector(".plot")) d.addEventListener("toggle", function () { if (d.open) renderPlots(); }); });
        var t; window.addEventListener("resize", function () { clearTimeout(t); t = setTimeout(renderPlots, 200); });
        // re-render the charts when the theme toggles (the glance table follows CSS)
        new MutationObserver(function () { renderPlots(); }).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
      } else {
        Array.prototype.forEach.call(document.querySelectorAll(".plot"), function (e) { e.textContent = "This chart did not load. Check your connection and refresh."; });
      }
    } catch (e) { console.error("methodology charts failed", e); }
  })();
})();
