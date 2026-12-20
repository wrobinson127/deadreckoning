#!/usr/bin/env python3
"""Stamp an assembled site with a build id, so a page and its scripts match.

    python scripts/stamp_assets.py public

The id is a hash of the pages, scripts and styles, so it changes only when one of
them does. Every local script and style address gets ?v=<id>, and the map page and
app.js each carry the id. A cached page that still meets a newer app.js (the host
ignores the query) is noticed there and fetched fresh, once.
Run on the copy that is deployed, never on site/.
"""
from __future__ import annotations

import hashlib
import pathlib
import re
import sys

REF = re.compile(r'((?:src|href)=")((?:js|css)/[^"?#]+\.(?:js|css))(")')
META = '<meta name="build" content="dev" />'
BUILD = 'const BUILD = "dev";'


def stamp(root: str) -> str:
    base = pathlib.Path(root)
    pages = sorted(base.glob("*.html"))
    files = pages + sorted(base.glob("js/*.js")) + sorted(base.glob("css/*.css"))
    h = hashlib.sha256()
    for f in files:
        h.update(f.relative_to(base).as_posix().encode() + b"\0" + f.read_bytes() + b"\0")
    build = h.hexdigest()[:10]

    def put(path: pathlib.Path, text: str, old: str, new: str) -> str:
        if text.count(old) != 1:
            raise SystemExit(f"{path}: expected one {old!r}; is this copy already stamped?")
        return text.replace(old, new)

    for f in pages:
        text = f.read_text(encoding="utf-8")
        for _a, ref, _b in REF.findall(text):
            if not (base / ref).exists():
                raise SystemExit(f"{f}: {ref} is not in {root}")
        text = REF.sub(rf"\g<1>\g<2>?v={build}\g<3>", text)
        if f.name == "index.html":
            text = put(f, text, META, META.replace("dev", build))
        f.write_text(text, encoding="utf-8", newline="\n")
    app = base / "js" / "app.js"
    app.write_text(put(app, app.read_text(encoding="utf-8"), BUILD, BUILD.replace("dev", build)),
                   encoding="utf-8", newline="\n")
    return build


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit(__doc__)
    print("build", stamp(sys.argv[1]))
