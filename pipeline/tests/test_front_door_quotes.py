"""The map's front door quotes the validation finding; keep the two in step.

Every element in site/index.html marked data-quote must appear word for word
in site/validation.html, so the front door can never drift from the page that
carries the method and the evidence.
"""
import html
import re

from pipeline.paths import repo_path


def _text(s: str) -> str:
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", html.unescape(s)).strip()


def test_front_door_quotes_match_validation_page():
    with open(repo_path("site", "index.html"), encoding="utf-8") as f:
        index = f.read()
    with open(repo_path("site", "validation.html"), encoding="utf-8") as f:
        validation = _text(f.read())
    quotes = re.findall(r'<p[^>]*data-quote="[^"]+"[^>]*>(.*?)</p>', index, re.S)
    assert len(quotes) >= 2
    for q in quotes:
        assert _text(q) in validation, _text(q)
    # the large figure is the same number the quoted sentence states
    num = re.search(r'class="fd-num">([^<]+)<', index).group(1).strip()
    assert num in _text(quotes[0])
