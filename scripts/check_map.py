#!/usr/bin/env python3
"""Browser checks for the map page, run on the repository as it stands.

    python scripts/check_map.py        (needs playwright and chromium)

  1. Quiet is never drawn on a degraded cell. In every view, at a desktop and a
     phone size, each cell of the newest day with QUIET_MAX or more degraded
     aircraft stands without the quiet carpet and no fainter than DEGRADED_OP,
     the bar names the view and every state an area can be in, and
     the key that opens from it explains every kind of cell the view shows.
  2. A day that fails to load, or is slow, leaves no other day's cells or count
     under its date, and the line by the date says so.
  3. The curve and the event pins stay put whatever the day's count.
  4. In the anomaly view, each cell is drawn by its own score for that day, and a
     day with no scores, or only some, says so and flags nothing it cannot score.
  5. A request that stalls ends in a map or a message, never an endless loader.
  6. The address carries the view, and opening it brings the same view back.
  7. One panel is open at a time, and a selected area says what was measured.
"""
import functools
import http.server
import json
import os
import re
import sys
import threading

from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
from pipeline.config import QUIET_MAX, UNUSUAL_Z  # noqa: E402

JS = open(os.path.join(ROOT, "site", "js", "app.js"), encoding="utf-8").read()
DEGRADED_OP = float(re.search(r"const DEGRADED_OP = ([0-9.]+);", JS).group(1))
BAD = []


def check(name, ok, detail=""):
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else f" | {detail}"))
    if not ok:
        BAD.append(name)

DAYS = json.load(open(os.path.join(ROOT, "data", "manifest.json"), encoding="utf-8"))["days"]
MON = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()


def said(day):
    """A date as the page writes it: 2024-06-01 is 1 Jun 2024."""
    y, m, d = day.split("-")
    return f"{int(d)} {MON[int(m) - 1]} {y}"


class Handler(http.server.SimpleHTTPRequestHandler):
    """site/ at the root, with data/ and content/ beside it, as deployed."""

    def translate_path(self, path):
        path = path.split("?")[0].split("#")[0].lstrip("/") or "index.html"
        return os.path.join(ROOT, *([] if path.startswith(("data/", "content/")) else ["site"]), *path.split("/"))

    def log_message(self, *a):
        pass


CELLS = """async ([quietMax]) => {
  const day = document.getElementById("mapDate").dataset.day;
  const r = await fetch(`data/daily/${day}.json.gz`);
  const recs = JSON.parse(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).text());
  const out = { degraded: 0, greened: 0, faint: 1, quiet: 0, bare: 0 };
  for (const c of recs) {
    if (c.n_aircraft < 5) continue;
    const s = __drMap.getFeatureState({ source: "hexes", id: c.hex });
    if (c.bad_ratio >= quietMax) { out.degraded++; if (s.q === 1) out.greened++; out.faint = Math.min(out.faint, s.op || 0); }
    else { out.quiet++; if (s.q !== 1) out.bare++; }
  }
  out.carpet = JSON.stringify(__drMap.getPaintProperty("hex-quiet", "fill-opacity"));
  return out;
}"""
# the degraded cells as drawn, against the day's score file
SCORED = """async ([quietMax, unusual]) => {
  const day = document.getElementById("mapDate").dataset.day;
  const get = async (u) => { const r = await fetch(u); return JSON.parse(await new Response(r.body.pipeThrough(new DecompressionStream("gzip"))).text()); };
  const recs = await get(`data/daily/${day}.json.gz`), z = await get(`data/scores/${day}.json.gz`).then((s) => s.z, () => []);
  const out = { flagged: 0, grey: 0, greened: 0, wrong: 0, noScore: 0 };
  recs.forEach((c, i) => {
    if (c.n_aircraft < 5 || c.bad_ratio < quietMax) return;
    const s = __drMap.getFeatureState({ source: "hexes", id: c.hex }), grey = s.op === 0.5 && !s.ex && ["#9a8f82", "#857b70"].includes(s.c);
    out[grey ? "grey" : "flagged"]++;
    if (s.q) out.greened++;
    if (z[i] == null) out.noScore++;
    if (grey === (z[i] != null && z[i] >= 10 * unusual)) out.wrong++;
  });
  return out;
}"""
SHOWN = """(sel) => [...document.querySelectorAll(sel)].filter((e) => e.offsetParent).map((e) => e.innerText.trim())"""
DRAWN = """() => __drMap.querySourceFeatures("hexes").filter((f) => {
  const s = __drMap.getFeatureState({ source: "hexes", id: f.properties.h }); return s.k === "val" || s.k === "insuf" || s.q === 1; }).length"""
LINE = """() => { const e = document.querySelector(".trend-head"), r = e.getBoundingClientRect();
  return [document.getElementById("mapDate").dataset.day, e.innerText.trim(), r.width > 0 && r.bottom <= innerHeight]; }"""
PLACE = """() => [...document.querySelectorAll("#ticks .tick, #trendSvg, #trendSvg path")].map((e) => Math.round(e.getBoundingClientRect().left * 10) / 10)"""


def ask(pg, js, arg=None):
    """Evaluate an async function. Chromium may garbage-collect a promise that only
    the debugger is waiting on, and Playwright then blames a navigation that never
    happened ("Promise was collected"), so the page holds on to it."""
    return pg.evaluate(f"(arg) => (window.__asked = ({js})(arg))", arg)


def go(pg, day, wait=True):
    pg.evaluate("""(i) => { const s = document.getElementById("slider"); s.value = i; s.dispatchEvent(new Event("input", { bubbles: true })); }""", DAYS.index(day))
    if wait:
        pg.wait_for_timeout(1500)


def hang_once(asked, answer):
    """A route that never answers its first request, and gives the rest to answer."""
    def route(r):
        asked.append(r)
        if len(asked) > 1:
            answer(r)
    return route


def settled(pg):
    """The day asked for has finished loading, however slow the machine is."""
    # not only "no longer says Loading": for the first 400 ms of a load the line does not say it yet
    pg.wait_for_function("""() => { const line = document.querySelector('.trend-head').innerText.trim();
      return line.startsWith("No data loaded") || (!line.startsWith("Loading")
        && document.getElementById("scrubber").dataset.drawn === document.getElementById("mapDate").dataset.day); }""", timeout=60000)


def opened(pg, url):
    """Open the map. A slow machine gets a second try; the first try's message is printed."""
    for last in (False, True):
        pg.goto(url)
        try:
            return pg.wait_for_selector("#loader.hide", state="attached", timeout=90000)
        except Exception:
            print("NOTE the map did not open in 90 s:", pg.evaluate("document.querySelector('#loader .msg').textContent"))
            if last:
                raise


def main():
    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Handler))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{srv.server_address[1]}/index.html"
    with sync_playwright() as p:
        # GitHub's runner does not allow Chromium's sandbox; everywhere else it is on.
        b = p.chromium.launch(chromium_sandbox=not os.environ.get("CI"), args=["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist"])
        for size, phone in (((1440, 900), False), ((390, 844), True)):
            at = f"@{size[0]}"
            ctx = b.new_context(viewport={"width": size[0], "height": size[1]}, has_touch=phone, is_mobile=phone)
            pg = ctx.new_page()
            opened(pg, url)
            pg.wait_for_timeout(1500)
            newest = pg.get_attribute("#mapDate", "data-day")

            for mode, title in (("raw", "Aircraft with degraded GPS"), ("anomaly", "Compared with normal"), ("coverage", "Aircraft seen")):
                pg.evaluate("m => document.querySelector(`[data-mode=${m}]`).click()", mode)
                pg.wait_for_timeout(700)
                c = ask(pg, CELLS, [QUIET_MAX])
                check(f"{mode}: no degraded cell is drawn as quiet {at}", c["degraded"] > 100 and c["greened"] == 0 and '"q"' in c["carpet"], c)
                check(f"{mode}: no degraded cell fades out {at}", c["faint"] >= DEGRADED_OP, c)
                check(f"{mode}: every quiet cell keeps its carpet {at}", c["bare"] == 0, c)
                bar = pg.evaluate(SHOWN, ".swatch-row")
                named = pg.evaluate("[document.getElementById('legendTitle').textContent, document.querySelector(`[data-mode=${document.getElementById('scrubber').dataset.mode}][aria-pressed=true]`) != null]")
                check(f"{mode}: the bar names the view and what is not measured {at}", named == [title, True]
                      and bar == ["too few aircraft: not measured", "no aircraft seen"] + ["little or no degraded GPS"] * (mode != "coverage") + ["airspace closed, avoided or GPS test range"], [named, bar])
                pg.click("#keyBtn")
                key = pg.evaluate(SHOWN, "#keyPanel dt")
                check(f"{mode}: the key explains every kind of cell {at}",
                      [title in key, "Too few aircraft" in key, "No aircraft seen" in key, "Airspace outline" in key] == [True] * 4
                      and ("Little or no degraded GPS" in key) == (mode != "coverage")
                      and ("Degraded, not flagged as unusual" in key) == (mode == "anomaly"), key)
                pg.keyboard.press("Escape")
            # each day by its own scores; the first days have none, the next few weeks some
            pg.evaluate("document.querySelector('[data-mode=anomaly]').click()")
            note = lambda: pg.is_visible("#dayNote") and pg.inner_text("#dayNote") or ""
            for d, says in (("2024-06-01", ""), (newest, ""), ("2023-02-20", "The archive holds 4 earlier days; no measured area has enough to compare."), ("2023-02-23", "The archive holds 7 earlier days; 44% of measured areas do not have enough to compare.")):
                go(pg, d)
                settled(pg)
                s = ask(pg, SCORED, [QUIET_MAX, UNUSUAL_Z])
                check(f"{d} is drawn by its own scores {at}", s["wrong"] == 0 and (s["flagged"] > 50) == (d > "2023-03") and s["grey"] > 0, s)
                check(f"{d}: the line about its normals {at}", note() == says, note())
            # leaving the anomaly view while a new day's scores stall draws the plain view at once
            pg.route("**/scores/2024-06-06*", lambda r: None)
            go(pg, "2024-06-06")
            waiting = pg.evaluate(LINE)[1]
            for mode in ("raw", "coverage"):
                pg.evaluate("m => document.querySelector(`[data-mode=${m}]`).click()", mode)
                pg.wait_for_timeout(700)
                line, drawn = pg.evaluate(LINE), pg.evaluate(DRAWN)
                check(f"{mode}: scores that stall do not hold up the plain view {at}",
                      waiting == "Loading 6 Jun 2024" and "at least half" in line[1] and drawn > 100 and pg.is_visible(".swatch-row .swatch.nocell"), [waiting, line, drawn])
            pg.evaluate("document.querySelector('[data-mode=anomaly]').click()")
            # a score file that is missing, or was made from another version of the day
            other = open(os.path.join(ROOT, "data", "scores", "2024-05-01.json.gz"), "rb").read()
            for d, how in (("2024-06-03", lambda r: r.abort()), ("2024-06-04", lambda r: r.fulfill(body=other))):
                pg.route(f"**/scores/{d}*", how)
                go(pg, d)
                settled(pg)
                s = ask(pg, SCORED, [QUIET_MAX, UNUSUAL_Z])
                check(f"a day without its scores says so and flags nothing {at}",
                      note() == f"No comparison loaded for {said(d)}" and s["flagged"] == 0 and s["greened"] == 0 and s["grey"] > 100, [note(), s])
            pg.evaluate("document.querySelector('[data-mode=raw]').click()")
            check(f"the degraded view needs no such line {at}", note() == "")
            # switching to the view while the day's scores stall
            pg.route("**/scores/2024-06-05*", lambda r: None)
            go(pg, "2024-06-05")
            settled(pg)
            pg.evaluate("document.querySelector('[data-mode=anomaly]').click()")
            for says in ("Loading the comparison for 5 Jun 2024", "No comparison loaded for 5 Jun 2024"):
                try:
                    pg.wait_for_function("(t) => document.getElementById('dayNote').textContent === t", arg=says, timeout=20000)
                except Exception:
                    pass
                check(f"scores that stall: {says} {at}", note() == says, note())
            # a day left while its scores stall, then opened again: the line follows the
            # second request, before and after the first one gives up at 10 s
            view = lambda m: pg.evaluate("m => document.querySelector(`[data-mode=${m}]`).click()", m)
            for d, answer, says in (("2024-07-01", lambda r: r.continue_(), ""), ("2024-07-02", lambda r: r.abort(), "No comparison loaded for 2 Jul 2024")):
                view("raw")
                go(pg, d)
                settled(pg)
                asked = []
                pg.route(f"**/scores/{d}*", hang_once(asked, answer))
                view("anomaly")
                try:
                    pg.wait_for_function("() => document.getElementById('dayNote').textContent", timeout=8000)
                except Exception:
                    pass   # the check below reports it
                first = note()
                go(pg, "2024-11-20")
                go(pg, d)
                settled(pg)
                then = note()
                pg.wait_for_timeout(9000)
                check(f"a day opened again goes by its second request: {says or 'no line'} {at}",
                      [first, then, note(), len(asked)] == [f"Loading the comparison for {said(d)}", says, says, 2], [first, then, note(), len(asked)])
            # an old day's late ending leaves the new day's loading line alone
            held = []
            view("raw")
            for d in ("2024-07-03", "2024-07-04"):
                pg.route(f"**/scores/{d}*", lambda r: held.append(r))
                go(pg, d)
                settled(pg)
                view("anomaly")
                pg.wait_for_timeout(100)
                if len(held) == 1:
                    view("raw")
            held[0].abort()
            pg.wait_for_timeout(1500)
            check(f"an old day's late ending leaves the new day's line alone {at}", len(held) == 2 and note() == "Loading the comparison for 4 Jul 2024", [len(held), note()])
            pg.evaluate("document.querySelector('[data-mode=raw]').click()")
            go(pg, newest)

            # one panel at a time, and a selected area
            pg.click("#settingsBtn")
            pg.click("#regionsBtn")
            check(f"opening a panel closes the last one {at}", not pg.is_visible("#settingsPanel") and pg.is_visible("#regionsPanel"))
            pg.keyboard.press("Escape")
            check(f"Escape closes the panel and returns the focus {at}", not pg.is_visible("#regionsPanel") and pg.evaluate("document.activeElement.id") == "regionsBtn")
            pg.click("#settingsBtn")
            area, spot = ask(pg, """async () => {
              const day = document.getElementById("mapDate").dataset.day;
              const recs = JSON.parse(await new Response((await fetch(`data/daily/${day}.json.gz`)).body.pipeThrough(new DecompressionStream("gzip"))).text());
              const top = document.querySelector(".topbar").offsetHeight + 130, low = innerHeight - document.getElementById("scrubber").offsetHeight - 20;
              for (const c of recs) {
                if (!c.flights || c.bad_aircraft <= 10) continue;
                const [lat, lng] = h3.cellToLatLng(c.hex), p = __drMap.project([lng, lat]);
                if (!(p.x > innerWidth * 0.4 && p.x < innerWidth - 60 && p.y > top + 60 && p.y < low)) continue;
                if (document.elementFromPoint(p.x, p.y) !== __drMap.getCanvas()) continue;   // under a panel
                // an airspace outline beside the point would answer the click instead
                const near = __drMap.queryRenderedFeatures([[p.x - 9, p.y - 9], [p.x + 9, p.y + 9]]).map((f) => f.layer.id);
                if (near.includes("hex-fill") && !near.some((id) => id.startsWith("airspace"))) return [c, [p.x, p.y]];
              }
            }""")
            pg.mouse.click(*spot)
            pg.wait_for_selector("#roClose", state="visible")
            read = pg.inner_text("#roMain")
            check(f"a selected area gives its share and closes the settings {at}", not pg.is_visible("#settingsPanel")
                  and re.fullmatch(rf"\d+% of {area['n_aircraft']} aircraft reported degraded GPS", read) is not None
                  and abs(int(read.split("%")[0]) - 100 * area["bad_ratio"]) <= 0.51 and "High confidence" in pg.inner_text("#roSub"), [read, area["bad_ratio"]])
            check(f"the affected aircraft wait for a press {at}", not pg.is_visible("#roFlights"))
            pg.click("#roMore")
            check(f"the affected aircraft say they are a part {at}", pg.locator("#roFlights tbody tr").count() == 10 and f"of {area['bad_aircraft']}." in pg.inner_text("#roFlights caption"))
            check(f"the hint is gone once an area was selected {at}", not pg.is_visible("#hint"))

            # the address: this area again in a new tab, then a view with everything set
            pg.wait_for_function("(hex) => location.search.includes('area=' + hex)", arg=area["hex"])
            again = ctx.new_page()
            opened(again, pg.evaluate("location.href"))
            again.wait_for_selector("#roClose", state="visible")
            check(f"the address of an area opens it again {at}", f"area={area['hex']}" in pg.url and f"day={newest}" in pg.url
                  and again.inner_text("#roMain") == read, [pg.url, again.url])
            full = url + "?day=2024-06-01&view=compared&region=baltic&map=40.00,30.00,5.0&hide=few,cities&show=borders"
            opened(again, full)
            again.wait_for_timeout(1200)
            got = again.evaluate("""() => { const c = __drMap.getCenter(); return [document.getElementById("mapDate").dataset.day, document.querySelector("[data-mode=anomaly]").getAttribute("aria-pressed"),
              document.getElementById("drawer").classList.contains("open"), Math.round(c.lat), Math.round(c.lng), __drMap.getZoom(),
              document.getElementById("hatchToggle").checked, document.getElementById("citiesToggle").checked, document.getElementById("quietToggle").checked, document.getElementById("regionalToggle").checked]; }""")
            check(f"an address with everything set opens that view {at}", got == ["2024-06-01", "true", True, 40, 30, 5, False, False, True, True] and again.url == full, [got, again.url])
            opened(again, url + "?day=2026-05-05&view=nonsense&area=x&map=a,b")
            check(f"a day that is not in the archive says so {at}", again.get_attribute("#mapDate", "data-day") == newest and "no data for 5 May 2026" in again.inner_text("#toast"), again.inner_text("#toast"))
            again.close()
            pg.click("#roClose")
            try:
                pg.wait_for_function("() => !location.search", timeout=8000)
            except Exception:
                pass   # the check below reports it
            check(f"the plain view has the plain address {at}", pg.url == url, pg.url)

            # a day that fails
            pg.route("**/daily/2026-12-10*", lambda r: r.abort())
            go(pg, "2026-12-10")
            line, drawn = pg.evaluate(LINE), pg.evaluate(DRAWN)
            check(f"a failed day says so by its date {at}", line == ["2026-12-10", "No data loaded for 10 Dec 2026", True], line)
            check(f"a failed day leaves no cells on the map {at}", drawn == 0, drawn)
            check(f"the key does not explain an empty map {at}", not pg.is_visible(".swatch-row .swatch.nocell"))
            check(f"a failed day is announced {at}", "No data loaded" in (pg.text_content("#daySaid") or ""))
            pg.evaluate("document.querySelector('[data-mode=anomaly]').click()")
            pg.wait_for_timeout(500)
            line, drawn = pg.evaluate(LINE), pg.evaluate(DRAWN)
            check(f"a change of view does not bring a failed day back {at}", drawn == 0 and line[1].startswith("No data loaded"), [line, drawn])
            held = []
            # a day left behind that fails late must not clear the day now shown
            pg.route("**/daily/2026-12-08*", lambda r: held.append(r))
            go(pg, "2026-12-08")
            go(pg, newest)
            held.pop().abort()
            pg.wait_for_timeout(700)
            line, drawn = pg.evaluate(LINE), pg.evaluate(DRAWN)
            check(f"a late failure leaves the next day alone {at}", drawn > 100 and line[0] == newest and "at least half" in line[1], [line, drawn])
            # a day that is slow, then arrives
            pg.route("**/daily/2026-12-09*", lambda r: held.append(r))
            go(pg, newest)
            settled(pg)
            check(f"the next good day is drawn again {at}", pg.evaluate(DRAWN) > 100 and "at least half" in pg.evaluate(LINE)[1], pg.evaluate(LINE))
            go(pg, "2026-12-09")
            line, drawn = pg.evaluate(LINE), pg.evaluate(DRAWN)
            check(f"a slow day does not keep the last day's cells {at}", line[1] == "Loading 9 Dec 2026" and drawn == 0, [line, drawn])
            held[0].continue_()
            pg.wait_for_timeout(1500)
            settled(pg)
            check(f"a slow day is drawn when it arrives {at}", pg.evaluate(DRAWN) > 100 and "at least half" in pg.evaluate(LINE)[1], pg.evaluate(LINE))

            # the timeline, open, at counts of 0, 1, 2 and 3 digits and on a failed day
            if phone:
                pg.locator("#tlToggle").click()
            series = ask(pg, "async () => (await (await fetch('data/trend.json')).json()).series.map((d) => [d.date, d.strong])")
            days = [next(d for d, n in reversed(series) if len(str(n)) == k and (k > 1 or n > 0)) for k in (1, 2, 3)] + ["2026-12-10"]
            seen = []
            for d in days:
                go(pg, d)
                seen.append(pg.evaluate(PLACE))
            check(f"the curve and pins do not move with the count {at}", len(seen[0]) > 5 and all(s == seen[0] for s in seen), [days, [s[:2] for s in seen]])
            ctx.close()

        # stalled requests: held open, neither answered nor refused
        for name, pattern, opens in (("basemap style", "**/styles/*", True), ("basemap tiles", "**/*.pbf*", True),
                                     ("map library", "**/maplibre-gl.js", False),
                                     ("manifest", "**/data/manifest.json", False), ("first day", "**/data/daily/*", True)):
            pg = b.new_page()
            pg.route(pattern, lambda r: None)
            pg.goto(url, wait_until="commit")
            try:
                pg.wait_for_selector("#loader.hide, #loader.failed", state="attached", timeout=70000)
                got = pg.evaluate("[document.getElementById('loader').className, document.querySelector('#loader .msg').textContent, document.querySelector('.trend-head').innerText.trim()]")
            except Exception:
                got = ["still loading", "", ""]
            check(f"a stalled {name} ends in {'the map' if opens else 'a message'}", ("hide" in got[0]) == opens and "still" not in got[0]
                  and (opens or "taking too long" in got[1]) and (name != "first day" or got[2].startswith("No data loaded")), got)
            pg.unroute_all(behavior="ignoreErrors")
            pg.close()
        # an older cached page that meets a newer app.js is fetched fresh, once
        pg, asked = b.new_page(), []
        pg.on("request", lambda r: asked.append(r.url) if r.is_navigation_request() else None)
        pg.route("**/js/app.js*", lambda r: r.fulfill(content_type="text/javascript", body=JS.replace('const BUILD = "dev"', 'const BUILD = "newer"')))
        pg.goto(url)
        pg.wait_for_selector("#loader.hide", state="attached", timeout=90000)
        check("a page older than its script is fetched fresh, once", len(asked) == 2 and asked[1].endswith("?v=newer") and pg.url == url, [asked, pg.url])
        pg.close()
        # caches that keep disagreeing: every request brings a script with another id
        pg, asked, served = b.new_page(), [], []
        pg.on("request", lambda r: asked.append(r.url) if r.is_navigation_request() else None)
        pg.route("**/js/app.js*", lambda r: (served.append(1), r.fulfill(content_type="text/javascript", body=JS.replace('const BUILD = "dev"', f'const BUILD = "id{len(served)}"'))))
        pg.goto(url)
        pg.wait_for_selector("#loader.hide", state="attached", timeout=90000)
        check("caches that disagree cannot make the page reload forever", len(asked) == 2, asked[:6])
        pg.close()
        # the manifest's second try
        pg, tries = b.new_page(), []
        pg.route("**/data/manifest.json", lambda r: (tries.append(1), r.abort() if len(tries) == 1 else r.continue_()))
        pg.goto(url, wait_until="commit")
        pg.wait_for_selector("#loader.hide, #loader.failed", state="attached", timeout=70000)
        check("a manifest that fails once is asked for again", "hide" in pg.get_attribute("#loader", "class"), tries)
        pg.close()
        b.close()
    srv.shutdown()
    print("ALL PASS" if not BAD else f"{len(BAD)} FAILED")
    return 1 if BAD else 0


if __name__ == "__main__":
    sys.exit(main())
