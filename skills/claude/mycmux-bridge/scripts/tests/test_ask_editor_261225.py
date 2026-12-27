"""Questions answered in the free-text row, or past it, without vim mode and with any editor."""
import json
from pathlib import Path

import pytest

from test_ask_free_text import Seat, run, support

FIXTURE = Path(__file__).parent / "fixtures" / "claude_2_1_358_editor_261225.json"
SCREENS = json.loads(FIXTURE.read_text(encoding="utf-8"))["screens"]
RECORDED = [(name, int(width)) for name, widths in SCREENS.items() for width in widths]
QUESTION, TEXT = "どちらの色にする？", "むらさきにして"


def rows_of(name, state, width, *, shown_at=None):
    return ["─" * (shown_at or width), *SCREENS[name][str(width)][state].split("\n")]


@pytest.mark.parametrize("name,width", RECORDED)
def test_a_question_is_answered_at_every_recorded_width(name, width):
    keys = ["1", "down", "down", "down", "enter"] if name == "multi" else ["3", TEXT, "enter"]
    states = [*SCREENS[name][str(width)], "prompt"]
    seat = Seat({state: rows_of(name, state, width) for state in states[:-1]}, states[0],
                dict(zip(zip(states, keys), states[1:])))
    answer = [1] if name == "multi" else {"text": TEXT}
    assert run(seat, {QUESTION: answer}, bound=False) == ("observed_delivered", "")
    assert seat.sent == keys


@pytest.mark.parametrize("name,width", RECORDED)
def test_a_cut_or_extended_editor_row_is_not_read(name, width):
    rows = rows_of(name, "free", width)
    assert support.scan_ask_question(rows)
    assert support.scan_ask_question([*rows[:-1], rows[-1][:-1]]) is None
    assert support.scan_ask_question([*rows, "Some unrelated output"]) is None


@pytest.mark.parametrize("name", SCREENS)
def test_the_short_row_belongs_to_the_widths_that_drop_the_navigation_hint(name):
    whole, short, _ = map(int, SCREENS[name])
    assert whole == short + 1
    assert support.scan_ask_question(rows_of(name, "free", short))
    for width in (44, whole):
        assert support.scan_ask_question(rows_of(name, "free", short, shown_at=width)) is None


@pytest.mark.parametrize("name", ["single", "code", "multi"])
def test_a_row_without_its_last_hint_is_not_read(name):
    for width in map(int, list(SCREENS[name])[:2]):
        *rows, last = rows_of(name, "free", width)
        assert last.endswith(" · esc to cancel")
        assert support.scan_ask_question([*rows, last.removesuffix(" · esc to cancel")]) is None


@pytest.mark.parametrize("editor", ["Nano", "Devin Desktop", "Sublime Text", "IntelliJ IDEA", "Android Studio"])
def test_any_editor_can_be_named_outside_vim_mode(editor):
    rows = rows_of("single", "free", 77, shown_at=100)
    assert support.scan_ask_question([*rows[:-1], rows[-1].replace(" in Vim ", f" in {editor} ")])
    marked = rows_of("vim", "free", 76, shown_at=100)
    assert support.scan_ask_question(marked)
    assert support.scan_ask_question([*marked[:-1], marked[-1].replace(" in Vim", f" in {editor}")]) is None


def test_a_draft_that_ends_like_the_navigation_hint_is_not_taken_for_it():
    rows = rows_of("single", "typed", 76)
    assert support.scan_ask_question([*rows[:-1], "↑/↓ to navigate ·", rows[-1]]) is None


def test_escape_pressed_on_the_pc_stops_the_answer_before_its_text():
    # In vim's normal mode the row looks like the one without vim mode, so only
    # the input revision tells that a key came in between.
    seat = Seat({state: rows_of("single", state, 77) for state in ("choices", "free")}, "choices", {("choices", "3"): "free"})

    def press_escape(seat):
        if seat.name == "free" and seat.revision == 1:
            seat.revision += 1

    seat.on_read = press_escape
    assert run(seat, {QUESTION: {"text": TEXT}}, bound=False)[0] != "observed_delivered"
    assert seat.sent == ["3"]
