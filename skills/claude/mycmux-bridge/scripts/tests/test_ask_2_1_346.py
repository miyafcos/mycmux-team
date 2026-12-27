"""Claude Code 2.1.346: replay measured key transitions and fail closed on partial screens."""
from __future__ import annotations

import json
from pathlib import Path
import textwrap

import pytest

from test_ask_free_text import BRIDGE, LEGACY, Seat, run, single_seat, support, TS, fixture_target

FIXTURE = Path(__file__).parent / "fixtures" / "claude_2_1_346_screens_261213.json"
DATA = json.loads(FIXTURE.read_text(encoding="utf-8"))
SCREENS = DATA["screens"]
FLOW = {(start, key): end for trace in DATA["traces"] for start, key, end in trace["steps"]}
# The fake seat drops attention on the resolved screen.
FLOW = {k: "prompt" if v.endswith("_done") else v for k, v in FLOW.items()}
FRUIT, COLORS, SNACK = "Pick a fruit?", "Pick colors?", "Pick a snack?"
BOTH = {FRUIT: 3, COLORS: [1, 3]}
REVIEW = {"Fruit": "Plum", "Colors": "Red, Gold"}
MULTI_KEYS = ["2", "4", *(["down"] * 5), "enter"]
TAB_KEYS = ["3", "1", "3", *(["down"] * 5), "enter", "1"]


def seat(name, **overrides):
    return Seat({**SCREENS, **overrides}, name, FLOW.copy())


def scan(name):
    return support.scan_ask_question(SCREENS[name])


def narrow(lines):
    """Reflow the recorded phrases for a 48x30 pane. Keep only complete frames."""
    out = []
    for line in lines:
        if support.SEPARATOR.fullmatch(line):
            out.append("─" * 48)
        else:
            out.extend(textwrap.wrap(line, 48))
    return out[-30:]


def test_single_keeps_labels_descriptions_and_the_last_row():
    assert scan("single") == {
        "kind": "single", "header": "Fruit", "question": FRUIT, "multi_select": False, "tabs": [],
        "options": [
            {"index": 1, "label": "Apple", "current": True, "description": "red", "role": "option"},
            {"index": 2, "label": "Pear", "current": False, "description": "green", "role": "option"},
            {"index": 3, "label": "Plum", "current": False, "description": "purple", "role": "option"},
            {"index": 4, "label": "Type something else", "current": False, "role": "typeSomething"},
        ],
    }
    assert support.ask_role("Type something else") == "typeSomething"
    assert support.free_text_row(scan("single"))["index"] == 4
    assert "layout" not in scan("no_preview")


def test_narrow_multi_with_bars_and_no_navigation_hint():
    ask = scan("compact_multi")
    assert ask["kind"] == "single" and ask["multi_select"] and ask["tabs"] == []
    assert (ask["header"], ask["question"]) == ("色", "次の絵に使いたい色をすべて選んでください。")
    assert [o.get("checked") for o in ask["options"]] == [True, False, False, False, False, None]
    assert [o["role"] for o in ask["options"]] == ["option"] * 4 + ["typeSomething", "submit"]
    assert support.free_text_row(ask) is None


def test_digit_space_enter_and_down_have_distinct_effects():
    for name, checked in (("multi", []), ("multi_gold", [3]), ("multi_red_gold", [1, 3])):
        options = scan(name)["options"]
        assert [o["index"] for o in options if o.get("checked")] == checked
        assert options[0]["current"] is True
    assert FLOW["multi", "3"] == FLOW["multi_red_gold", "enter"] == "multi_gold"
    assert FLOW["multi_gold", "3"] == "multi"
    assert FLOW["multi_gold", "space"] == "multi_red_gold"
    for index, name in enumerate(["multi_blue_gray", "multi_at2", "multi_at3",
                                  "multi_at4", "multi_at5", "multi_submit"]):
        assert support.cursor_position(scan(name)) == index


def test_switching_tabs_and_returning_to_an_answered_choice():
    assert FLOW["tab1", "tab"] == "tab2_skipped"
    assert FLOW["tab2_skipped", "right"] == "review_empty"
    assert FLOW["review_empty", "left"] == "tab2_skipped"
    assert scan("tab1")["header"] == "Fruit"
    assert scan("tab2_skipped")["header"] == "Colors"
    assert scan("tab2")["tabs"] == [
        {"label": "Fruit", "answered": True, "active": False},
        {"label": "Colors", "answered": False, "active": True},
    ]
    assert scan("tab2_next")["options"][-1] == {
        "index": None, "label": "Next", "role": "submit", "current": True,
    }
    assert scan("tab1_selected")["options"][2]["label"] == "Plum"
    review = scan("review")
    assert review["kind"] == "review" and review["review_answers"] == REVIEW
    assert all(t["answered"] and not t["active"] for t in review["tabs"])
    assert [o["role"] for o in review["options"]] == ["submit", "cancel"]


@pytest.mark.parametrize("name", ["single", "multi", "multi_at5", "multi_submit", "tab1", "tab2",
                                  "tab2_at5", "tab2_next", "review", "free_focused", "free_typed"])
def test_wrapping_the_footer_keeps_the_same_question(name):
    expected = scan(name)
    assert expected and support.scan_ask_question(narrow(SCREENS[name])) == expected


def test_wrapped_tabs_and_japanese_review():
    lines = list(SCREENS["review"])
    lines[1:4] = ["Ask  どの果物 ✔", "どの色 ✔   Submit", "どの果物:   すもも", "どの色:  赤、", "金"]
    ask = support.scan_ask_question(lines, keep_answer_rows=True)
    assert ask["review_answers"] == {"どの果物": "すもも", "どの色": "赤、金"}
    assert ask["review_answer_rows"]["どの色"] == ["赤、", "金"]


@pytest.mark.parametrize("name", ["single_done", "multi_done", "tabs_done", "free_done", "review_empty",
                                  "cropped", "cropped_free", "cropped_third", "cropped_done"])
def test_incomplete_or_finished_dialog_has_no_send_path(name):
    assert scan(name) is None
    fake = seat(name)
    assert run(fake, {FRUIT: 2})[0] == "verification_unavailable"
    assert fake.sent == []


@pytest.mark.parametrize("name,change", [
    ("multi", lambda s: s[:-1] + ["space to select · esc to cancel"]),
    ("single", lambda s: s[:-1] + ["enter to select · Esc to cancel"]),
    ("single", lambda s: s[:-1] + ["↑/↓ to navigate · enter to select"]),
    ("single", lambda s: s[:-1] + [SCREENS["multi"][-1]]),
    ("single", lambda s: s + ["", "$ "]),
    ("single", lambda s: s + ["❯ 1. Yesterday", "2. Today"]),
    ("single", lambda s: s[1:]),
    ("single", lambda s: s[:3] + ["↑ 12 more lines"] + s[3:]),
    ("single", lambda s: [x.replace("2. Pear", "❯ 2. Pear") for x in s]),
    ("single", lambda s: [x.replace("2. Pear", "3. Pear") for x in s]),
    ("single", lambda s: [x.replace("Type something else", "unrecognized") for x in s]),
    ("multi", lambda s: [x.replace("[ ] Blue", "Blue") for x in s]),
    ("multi", lambda s: [x.replace("[ ] Type", "[✔] Type") for x in s]),
    ("multi", lambda s: s[:-2] + s[-1:]),
    ("multi_submit", lambda s: s[:-1] + [SCREENS["multi"][-1]]),
    ("tab2_next", lambda s: [x.replace("❯    Next", "❯    Submit") for x in s]),
    ("review", lambda s: s[:2] + s[3:]),
    ("review", lambda s: s[:2] + [s[2]] + s[2:]),
    ("review", lambda s: [x.replace("Colors", "Fruit") for x in s]),
    ("review", lambda s: [x.replace("2. Cancel", "2. Yes") for x in s]),
    ("review", lambda s: [x.replace("Plum", "") for x in s]),
    ("free_focused", lambda s: [x.replace("Notepad", "Unknown Editor") for x in s]),
    ("free_focused", lambda s: [x.replace("INSERT", "VISUAL") for x in s]),
])
def test_unknown_or_ambiguous_rows_fail_closed(name, change):
    assert support.scan_ask_question(change(SCREENS[name])) is None


@pytest.mark.parametrize("reflow", [False, True])
@pytest.mark.parametrize("start,answers,keys", [
    ("single", {FRUIT: 2}, ["2"]),
    ("multi", {COLORS: [2, 4]}, MULTI_KEYS),
    ("multi_gold", {COLORS: [2, 4]}, ["3", *MULTI_KEYS]),
    ("multi_blue_gray", {COLORS: [4, 2]}, MULTI_KEYS[2:]),
    ("tab1", BOTH, TAB_KEYS),
    ("review", REVIEW, ["1"]),
    ("free", {SNACK: {"text": "Peach"}}, ["4", "Peach", "enter"]),
])
def test_measured_answers_at_both_widths(reflow, start, answers, keys):
    fake = seat(start)
    if reflow:
        fake.screens = {k: narrow(s) for k, s in fake.screens.items()}
    assert run(fake, answers) == ("observed_delivered", "")
    assert fake.sent == keys and fake.name == "prompt"
    assert [args["expectedInputRevision"] for args in fake.args] == list(range(len(keys)))
    assert all(args["expectedAttentionId"] == "a-1" for args in fake.args)


def test_phone_sends_one_answer_at_a_time_then_the_exact_review():
    fake = seat("tab1")
    kind, error = run(fake, {FRUIT: 3})
    assert kind == "prompt_changed" and error.startswith("no answer supplied for on-screen question")
    assert fake.name == "tab2" and fake.sent == ["3"]
    assert run(fake, {COLORS: [1, 3]}) == ("prompt_changed", "review answers do not match the requested answers")
    assert fake.name == "review" and fake.sent == TAB_KEYS[:-1]
    assert run(fake, REVIEW) == ("observed_delivered", "")
    assert fake.sent == TAB_KEYS


def test_a_display_guess_cannot_identify_one_of_two_unanswered_tabs():
    screens = {k: [s.replace("Fruit", "First part").replace("Colors", "Second part") for s in v]
               for k, v in SCREENS.items()}
    fake = seat("tab1", **screens)
    assert run(fake, BOTH)[0] == "prompt_changed"
    assert fake.sent == []


def test_review_mismatch_stops_before_the_last_digit():
    changed = [s.replace("Red, Gold", "Blue, Gold") for s in SCREENS["review"]]
    fake = seat("tab1", review=changed)
    assert run(fake, BOTH)[0] == "prompt_changed"
    assert fake.sent == TAB_KEYS[:-1]
    assert run(fake, REVIEW)[0] == "prompt_changed"
    assert fake.sent == TAB_KEYS[:-1]


def test_multi_has_no_permission_to_guess_when_attention_is_missing():
    fake = seat("multi")
    fake.attention = "none"
    assert run(fake, {COLORS: [2]})[0] == "prompt_changed"
    assert not fake.sent


@pytest.mark.parametrize("name,value", [
    ("multi", [5]), ("multi", {"text": "Other"}), ("single", 4), ("free_typed", 1),
    ("free_typed", {"text": "Peach"}), ("free", {"text": "Type something else"}),
    ("free", {"text": "  TYPE Something Else.  "}), ("review", "Cancel"),
])
def test_never_type_a_digit_into_an_editor_or_choose_an_action_as_an_answer(name, value):
    fake = seat(name)
    assert run(fake, {scan(name)["question"]: value})[0] != "observed_delivered"
    assert not fake.sent


def test_the_new_placeholder_is_still_valid_text_on_the_legacy_screen():
    fake = single_seat(text="Type something else")
    assert run(fake, {TS: {"text": "Type something else"}})[0] == "observed_delivered"


def test_focus_and_draft_must_be_verified_in_the_last_row():
    assert support.ask_input_active(SCREENS["free_focused"])
    assert support.ask_vim_mode(SCREENS["free_focused"]) == "INSERT"
    typed = support.scan_ask_question(SCREENS["free_typed"], keep_answer_rows=True)
    assert typed["options"][-1]["draft_rows"] == ["Peach"] and support.free_text_row(typed) is None
    fake = seat("free", free_typed=[s.replace("Peach", "Berry") for s in SCREENS["free_typed"]])
    assert run(fake, {SNACK: {"text": "Peach"}})[0] == "residue_remains"
    assert fake.sent == ["4", "Peach"]


def test_fingerprint_is_rechecked_before_the_first_digit():
    fake = seat("single")
    def change_label(current):
        current.screens["single"] = [line.replace("Pear", "Lime") for line in SCREENS["single"]]

    fake.on_read = lambda current: setattr(current, "on_read", change_label)
    assert run(fake, {FRUIT: 2})[0] == "prompt_changed"
    assert fake.sent == []


@pytest.mark.parametrize("name,old,new,written", [
    ("multi_blue", "[✔] Blue", "[ ] Blue", 1),
    ("multi_blue", "Gray", "Green", 1),
    ("multi_at2", "❯ 2.", "2.", 3),
    ("multi_at4", "Pick colors?", "Another question?", 5),
    ("multi_submit", "[✔] Blue", "[ ] Blue", 7),
    ("multi_submit", "enter to confirm", "enter to erase", 7),
])
def test_multi_rechecks_the_entire_selection_before_continuing(name, old, new, written):
    fake = seat("multi", **{name: [s.replace(old, new) for s in SCREENS[name]]})
    assert run(fake, {COLORS: [2, 4]})[0] != "observed_delivered"
    assert fake.sent == MULTI_KEYS[:written]


@pytest.mark.parametrize("change,result,refused", [
    # On ConPTY the redraw after each toggle reported the state again, and the next Down was refused.
    (None, "observed_delivered", 2),
    ("always", "write_failed", 3),
    ("question", "prompt_changed", 1),
    ("attention", "stale_target", 1),
    ("input", "prompt_changed", 1),
])
def test_a_key_refused_before_writing_is_tried_again_only_for_the_same_question(change, result, refused):
    fake = seat("multi")
    real, seen = fake.request, []

    def request(command, args):
        if command == "session.state_view" and seen and change == "attention":
            state = real(command, args)
            state["sessions"][0]["view"]["attention"]["attention_id"] = "a-2"
            return state
        if command == "pane.send_text" and len(fake.sent) == 2 and (change == "always" or len(seen) < 2):
            seen.append(args["key"])
            if change == "question":
                fake.screens[fake.name] = [s.replace("Gray", "Green") for s in fake.screens[fake.name]]
            if change == "input":
                fake.revision += 1
            return {"sent": False, "reason": "session_revision", "current": None}
        return real(command, args)

    fake.request = request
    assert run(fake, {COLORS: [2, 4]})[0] == result
    assert seen == ["down"] * refused
    assert fake.sent == (MULTI_KEYS if change is None else MULTI_KEYS[:2])


def test_legacy_preview_still_moves_and_verifies_before_enter():
    fake = Seat(LEGACY, "preview_single", {
        ("preview_single", "2"): "preview_single_cursor_2", ("preview_single_cursor_2", "enter"): "prompt",
    })
    question = BRIDGE.scan_ask_question(LEGACY["preview_single"])["question"]
    assert run(fake, {question: 2}) == ("observed_delivered", "")
    assert fake.sent == ["2", "enter"]


def test_unknown_post_enter_screen_does_not_prove_closure():
    fake = seat("multi_submit", repaint=[*SCREENS["multi_submit"][:-1], "rendering"])
    fake.flow["multi_submit", "enter"] = "repaint"
    assert run(fake, {COLORS: [2, 4]})[0] == "verification_unavailable"
    assert fake.sent == ["enter"]


def test_a_digit_moving_instead_of_only_toggling_stops_the_sequence():
    moved = [line.removeprefix("❯ ").replace("2. [✔]", "❯ 2. [✔]") for line in SCREENS["multi_blue"]]
    fake = seat("multi", multi_blue=moved)
    assert run(fake, {COLORS: [2, 4]})[0] == "verification_unavailable"
    assert fake.sent == ["2"]


def test_inconsistent_tab_ticks_do_not_authorize_a_second_choice():
    premature = [s.replace("Colors   Submit", "Colors ✔   Submit") for s in SCREENS["tab2"]]
    fake = seat("tab1", tab2=premature)
    assert run(fake, BOTH)[0] == "prompt_changed"
    assert fake.sent == ["3"]


def test_three_questions_with_a_middle_multi_and_a_wrapped_bar():
    screens = {k: [s.replace("   Submit", "   Snack   Submit") for s in v]
               for k, v in SCREENS.items() if k.startswith("tab")}
    screens["third"] = [*screens["tab2_next"][:2], *SCREENS["free"][3:-1], SCREENS["tab1"][-1]]
    screens["review"] = [SCREENS["review"][0], "Ask  Fruit ✔   Colors ✔", "Snack ✔   Submit",
                         "Fruit:   Plum", "Colors:  Red, Gold", "Snack:   Apple", *SCREENS["review"][-3:]]
    fake = seat("tab1", **screens)
    fake.flow["tab2_next", "enter"] = "third"
    fake.flow["third", "1"] = "review"
    assert run(fake, {**BOTH, SNACK: 1}) == ("observed_delivered", "")
    assert fake.sent == [*TAB_KEYS[:-1], "1", "1"]


def test_tabbed_free_text_keeps_the_review_bound_to_the_right_header():
    first = ["● Test", *SCREENS["tab1"]]
    focused = [*first[:4], *SCREENS["free_focused"][4:]]
    typed = [*first[:4], *SCREENS["free_typed"][4:]]
    review = [s.replace("Plum", "Peach") for s in SCREENS["review"]]
    fake = seat("tab1", tab1=first, focused=focused, typed=typed, review=review)
    fake.flow["tab1", "4"] = "focused"
    fake.flow["focused", "Peach"] = "typed"
    fake.flow["typed", "enter"] = "tab2"
    assert run(fake, {**BOTH, FRUIT: {"text": "Peach"}}) == ("observed_delivered", "")
    assert fake.sent == ["4", "Peach", "enter", *TAB_KEYS[1:]]


@pytest.mark.parametrize("stale", [False, True])
def test_resumed_checkbox_evidence_requires_the_same_review_and_input_revision(stale):
    fake = seat("tab2")
    bridge = BRIDGE.Bridge(fake.request, sleep=lambda _: None)
    with pytest.raises(BRIDGE.BridgeError, match="review answers do not match"):
        bridge.answer_ask("pty-1", {COLORS: [1, 3]}, expected_target=fixture_target(fake))
    assert fake.name == "review"
    answers = {"Fruit": "Plum", "Colors": ["Red", "Gold"]}
    if stale:
        fake.revision += 1
        with pytest.raises(BRIDGE.BridgeError, match="review answers do not match"):
            bridge.answer_ask("pty-1", answers)
        assert fake.sent == TAB_KEYS[1:-1]
    else:
        assert bridge.answer_ask("pty-1", answers)["result"] == "observed_delivered"
        assert fake.sent == TAB_KEYS[1:]


def test_a_long_30_line_view_must_include_the_whole_question():
    lines = narrow(SCREENS["single"])
    question = ["│ " + "手" * 20 for _ in range(22)]
    complete = lines[:2] + question + lines[3:]
    assert support.scan_ask_question(complete)["question"] == "手" * 440
    assert support.scan_ask_question(complete[-30:]) is None
