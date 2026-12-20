"""The deployed copy's pages name the scripts and styles of their own build."""
from __future__ import annotations

import re
import shutil

import pytest

from pipeline.paths import repo_path
from scripts.stamp_assets import stamp


def _copy(tmp_path, name):
    out = tmp_path / name
    shutil.copytree(repo_path("site"), out, ignore=shutil.ignore_patterns("assets"))
    return out


def test_every_local_script_and_style_is_stamped(tmp_path):
    out = _copy(tmp_path, "a")
    build = stamp(str(out))
    for page in out.glob("*.html"):
        refs = re.findall(r'(?:src|href)="((?:js|css)/[^"]+)"', page.read_text(encoding="utf-8"))
        assert refs and all(r.endswith(f"?v={build}") for r in refs), (page.name, refs)
    assert f'<meta name="build" content="{build}" />' in (out / "index.html").read_text(encoding="utf-8")
    assert f'const BUILD = "{build}";' in (out / "js" / "app.js").read_text(encoding="utf-8")


def test_the_id_follows_the_content(tmp_path):
    a, b, c = (_copy(tmp_path, n) for n in "abc")
    with open(c / "css" / "style.css", "a", encoding="utf-8") as fh:
        fh.write("/* changed */")
    ids = [stamp(str(x)) for x in (a, b, c)]
    assert ids[0] == ids[1] != ids[2]


def test_stamping_twice_is_refused(tmp_path):
    out = _copy(tmp_path, "a")
    stamp(str(out))
    with pytest.raises(SystemExit):
        stamp(str(out))


def test_the_nightly_stamps_the_copy_it_deploys():
    with open(repo_path(".github", "workflows", "nightly.yml"), encoding="utf-8") as fh:
        yml = fh.read()
    assert yml.index("cp -r site/* public/") < yml.index("python scripts/stamp_assets.py public") < yml.index("upload-pages-artifact")
