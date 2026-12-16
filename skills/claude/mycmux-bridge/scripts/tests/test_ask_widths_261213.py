"""Actual 65-column keys and in-place resizes of the same Claude Code menus."""
import json
from pathlib import Path

import pytest

from test_ask_background_261213 import background
from test_ask_free_text import run, support


FIXTURE = Path(__file__).parent / "fixtures" / "claude_2_1_346_widths_261213.json"
DATA = json.loads(FIXTURE.read_text(encoding="utf-8"))
SCREENS = DATA["screens"]
FLOW = {(src, key): dst for src, key, dst in DATA["steps"]}
READINGS = {(name, width): entry["footer"]
            for name, groups in DATA["measurements"].items()
            for entry in groups for width in entry["widths"]}


def rendered(name, width, *, hint_from=None):
    # The shared rows were identical in the actual buffers at all sampled
    # widths. Only the rule and the last one or two rows changed.
    footer = READINGS[name, width if hint_from is None else hint_from]
    return ["─" * width, *SCREENS[name][1:-1], *footer]


@pytest.mark.parametrize("name,width", READINGS)
def test_recorded_width_keeps_the_complete_menu(name, width):
    rows = rendered(name, width)
    original = support.scan_ask_question(SCREENS[name])
    assert original and len(SCREENS[name][0]) == DATA["columns"] == 65
    assert (rows == SCREENS[name]) == (width == 65)
    assert support.scan_ask_question(rows) == original
    # A card alone is not enough. A real reading must pass the per-key parser.
    observed = support.scan_ask_question(rows, keep_answer_rows=True, _evidence=True)
    assert observed and observed["kind"] == original["kind"] and observed["options"] == original["options"]


@pytest.mark.parametrize("name,source,width", [
    ("single", 52, 44), ("single", 52, 53), ("single", 52, 60), ("single", 52, 65),
    ("multi", 52, 53), ("multi", 52, 65),
    ("submit", 53, 54), ("next", 53, 54),
    ("multi_edit", 61, 62), ("tab2_edit", 61, 62),
    ("single_edit", 79, 80), ("tab1_edit", 79, 80),
    ("tab1", 50, 51), ("tab2", 50, 51), ("review", 50, 51),
    ("tab1", 51, 50), ("tab2", 51, 50), ("review", 51, 50),
    ("tab1", 68, 69), ("tab2", 68, 69), ("review", 68, 69),
    ("tab1", 50, 44), ("tab2", 50, 44), ("review", 50, 44),
])
def test_short_hint_from_another_width_is_not_key_evidence(name, source, width):
    rows = rendered(name, width, hint_from=source)
    assert support.scan_ask_question(rows, keep_answer_rows=True, _evidence=True) is None
    if not (name == "single" and 53 <= width <= 65):
        assert support.scan_ask_question(rows) is None


@pytest.mark.parametrize("width", [53, 60, 65])
def test_older_display_compatibility_cannot_authorize_a_key(width):
    rows = rendered("single", width, hint_from=52)
    assert support.scan_ask_question(rows)
    fake = background("single", flow=FLOW)
    fake.screens = {**SCREENS, "single": rows}
    result, _ = run(fake, {"Pick a fruit?": 3})
    assert result != "observed_delivered" and not fake.sent


@pytest.mark.parametrize("name", DATA["measurements"])
@pytest.mark.parametrize("change", ["truncated", "trailing"])
def test_65_columns_never_allows_a_partial_or_extended_hint(name, change):
    rows = SCREENS[name].copy()
    if change == "truncated":
        rows[-1] = rows[-1][:-1]
    else:
        rows.append("Some unrelated output")
    assert support.scan_ask_question(rows) is None


@pytest.mark.parametrize("start,answers,keys,result", [
    ("single", {"Pick a fruit?": 3}, ["down", "down", "enter"], "observed_delivered"),
    ("multi", {"Pick colors?": [1]}, ["space", *(["down"] * 5), "enter"], "observed_delivered"),
    ("tab1", {"Pick a fruit?": 2}, ["down", "enter"], "prompt_changed"),
    ("tab2", {"Pick colors?": [2, 4]}, ["down", "space", "down", "down", "space", "down", "down", "enter"],
     "prompt_changed"),
    ("review", {"Fruit": "Pear", "Colors": "Blue, Gray"}, ["enter"], "observed_delivered"),
])
def test_65_column_transitions_and_exact_receipts(start, answers, keys, result):
    fake = background(start, flow=FLOW)
    fake.screens = dict(SCREENS)
    assert run(fake, answers)[0] == result
    assert fake.sent == keys and not any(a.get("text") for a in fake.args)


@pytest.mark.parametrize("change", ["different", "continuation", "unrecognized"])
def test_spinner_does_not_hide_a_receipt_mismatch(change):
    receipt = SCREENS["red_done"].copy()
    if change == "different":
        receipt[1] = receipt[1].replace("Red", "Blue")
    elif change == "continuation":
        receipt.insert(2, "wood")
    else:
        receipt[2] = "✢ ordinary continuation"
    assert not support.delivery_evidence(SCREENS["submit"], receipt, {"Pick colors?": "Red"}, resolved=True)
