"""House rule: no em dashes in the text the map cards show.

A source's title is left exactly as listed, so `sources[].title` is exempt.
Both the authored YAML and the JSON the browser fetches are checked, so an
edit to one that skips the rebuild fails here too.
"""
import json

import pytest
import yaml

from pipeline.paths import repo_path

FILES = {"regions": "regions", "events": "events", "airspace": "zones"}


def _dashes(node, path=""):
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _dashes(value, f"{path}.{key}")
    elif isinstance(node, list):
        for i, value in enumerate(node):
            yield from _dashes(value, f"{path}[{i}]")
    elif isinstance(node, str) and "\u2014" in node:
        if not (".sources[" in path and path.endswith(".title")):
            yield f"{path}: {node[:80]}"


def _load(name, ext):
    with open(repo_path("content", f"{name}.{ext}"), encoding="utf-8") as fh:
        return yaml.safe_load(fh) if ext == "yaml" else json.load(fh)


@pytest.mark.parametrize("ext", ["yaml", "json"])
@pytest.mark.parametrize("name", FILES)
def test_card_text_has_no_em_dash(name, ext):
    assert list(_dashes(_load(name, ext))) == []


@pytest.mark.parametrize("name", FILES)
def test_browser_json_matches_the_authored_yaml(name):
    assert _load(name, "json")[FILES[name]] == json.loads(
        json.dumps(_load(name, "yaml")[FILES[name]], default=str))


def test_the_check_sees_a_dash_and_spares_a_source_title():
    assert list(_dashes({"note": "thin \u2014 patchy"}))
    assert not list(_dashes({"sources": [{"title": "FAA \u2014 Guide"}]}))
