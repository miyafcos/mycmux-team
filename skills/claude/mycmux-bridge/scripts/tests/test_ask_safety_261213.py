"""Safety regressions for review findings 1 through 9. No real PTY or server."""
import json
from pathlib import Path

import pytest

from test_ask_2_1_346 import (
    BOTH, COLORS, DATA, FRUIT, MULTI_KEYS, REVIEW, SCREENS, SNACK, TAB_KEYS, scan, seat,
)
from test_ask_free_text import BRIDGE, LEGACY, PROMPT, Seat, run, support

TEXT = {SNACK: {"text": "Peach"}}
FIXTURES = Path(__file__).parent / "fixtures"
PROBE = json.loads((FIXTURES / "claude_2_1_346_safety_261213.json").read_text(encoding="utf-8"))


def replace(name, old, new):
    lines = [s.replace(old, new) for s in SCREENS[name]]
    assert lines != SCREENS[name]
    return lines


def invoke(fake, answers, **kwargs):
    from test_ask_free_text import fixture_target
    kwargs["expected_target"] = fixture_target(fake)
    bridge = BRIDGE.Bridge(fake.request, sleep=lambda _: None, observations=3)
    try:
        return bridge.answer_ask("pty-1", answers, **kwargs)
    except BRIDGE.BridgeError as exc:
        return {"result": exc.kind, "ask_stage": getattr(exc, "ask_stage", None),
                "advanced_fingerprint": getattr(exc, "advanced_fingerprint", None)}


def intercept(fake, transform):
    request = fake.request

    def changed(cmd, args):
        return transform(cmd, request(cmd, args))

    fake.request = changed


# 1. The display fingerprint is from the public parse, without private row data.
@pytest.mark.parametrize("other", ["labels", "kind"])
def test_01_before_first_read(other):
    seen = support.ask_fingerprint(scan("single"))
    lines = replace("single", "Pear", "Lime") if other == "labels" else replace("multi", COLORS, FRUIT)
    fake = seat("single", single=lines)
    value = invoke(fake, {FRUIT: 2}, expected_fingerprint=seen)
    assert value["result"] == "prompt_changed" and not fake.sent


def test_01_cli_initial_lock(monkeypatch, capsys):
    fake = seat("single", single=replace("single", "Pear", "Lime"))
    monkeypatch.setattr(BRIDGE, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(BRIDGE, "load_agent_cli", lambda _: type("CLI", (), {"send_request": fake.request}))
    assert BRIDGE.main(["answer-ask", "--session", "pty-1", "--answers-json", json.dumps({FRUIT: 2}),
                        "--expected-fingerprint", support.ask_fingerprint(scan("single"))]) == 1
    result = json.loads(capsys.readouterr().err)
    assert (result["result"], result["ask_stage"], fake.sent) == ("prompt_changed", "none", [])


def test_01_review_uses_public_hash():
    fake = seat("review")
    assert invoke(fake, REVIEW, expected_fingerprint=support.ask_fingerprint(scan("review")))["result"] == "observed_delivered"
    assert fake.sent == ["1"]


# 2. The row itself may change. The surrounding question must not change.
@pytest.mark.parametrize("when", ["free_focused", "free_typed"])
@pytest.mark.parametrize("old,new", [("Snack", "Other"), ("Pear", "Lime"), ("green", "blue"),
                                      ("a snack", "asnack")])
def test_02_free_row_identity(when, old, new):
    fake = seat("free", **{when: replace(when, old, new)})
    out = invoke(fake, TEXT)
    assert fake.sent == (["4"] if when == "free_focused" else ["4", "Peach"])
    assert out["result"] == ("prompt_changed" if when == "free_focused" else "residue_remains")


@pytest.mark.parametrize("when", ["focus", "typed"])
def test_02_editor_cannot_change_tabs(when):
    first = ["● Test", *SCREENS["tab1"]]
    screens = {k: ["● Test", *v] for k, v in PROBE["screens"].items() if k in {"focus", "typed"}}
    screens[when] = [s.replace("Colors", "Other") for s in screens[when]]
    fake = seat("tab1", tab1=first, **screens)
    fake.flow.update({("tab1", "4"): "focus", ("focus", "Peach"): "typed", ("typed", "enter"): "tab2"})
    run(fake, {FRUIT: {"text": "Peach"}})
    assert fake.sent == (["4"] if when == "focus" else ["4", "Peach"])


# 3. A plausible check on the wrong tab is not authorization to continue.
@pytest.mark.parametrize("bar", ["Ask  Fruit   Colors ✔   Submit", "Ask  Fruit   Colors   Submit"])
def test_03_reverse_or_missing_tick(bar):
    fake = seat("tab1", tab2=replace("tab2", SCREENS["tab2"][1], bar),
                review=[s.replace("Plum", "FruitTemp").replace("Red, Gold", "Plum").replace("FruitTemp", "Red, Gold")
                        for s in SCREENS["review"]])
    assert run(fake, BOTH)[0] != "observed_delivered"
    assert fake.sent == ["3"]


@pytest.mark.parametrize("name,count", [("tab2_red", 1), ("tab2_red_gold", 2), ("tab2_next", 7)])
def test_03_must_keep_the_right_tick(name, count):
    fake = seat("tab2", **{name: replace(name, "Colors ✔", "Colors")})
    run(fake, {COLORS: [1, 3]})
    assert fake.sent == TAB_KEYS[1:1 + count]


def test_03_no_reediting_or_guessing_from_first_unanswered():
    fake = seat("tab2_skipped", tab2_skipped=replace("tab2_skipped", COLORS, "Choose two?"))
    fake.flow["tab2_skipped", "1"] = "tab2_red"
    run(fake, {"Choose two?": [1, 3]})
    assert fake.sent == []
    fake = seat("tab2_red")
    fake.flow["tab2_red", "1"] = "tab2"
    run(fake, {COLORS: [3]})
    assert fake.sent == []


def test_03_last_uncheck_must_clear_only_its_own_tick():
    wrong = support.scan_ask_question(replace("tab2", "Colors   ", "Colors ✔   "))
    assert support.same_multi_question(scan("tab2_red"), scan("tab2"), toggled=1, tab_index=1)
    assert not support.same_multi_question(scan("tab2_red"), wrong, toggled=1, tab_index=1)


@pytest.mark.parametrize("marker", ["☑ ", "☑"])
def test_04_checkmark_is_literal(marker):
    changed = replace("review", "Plum", marker + "Plum")
    fake = seat("review", review=changed)
    assert run(fake, REVIEW)[0] == "prompt_changed" and not fake.sent
    assert run(fake, {**REVIEW, "Fruit": marker + "Plum"})[0] == "observed_delivered"
    fake = seat("tab1", review=changed)
    assert run(fake, BOTH)[0] == "prompt_changed" and fake.sent == TAB_KEYS[:-1]


@pytest.mark.parametrize("label", ["Red, Gold.", "Red, Gold。", "Red,  Gold"])
def test_04_review_punctuation_and_spaces(label):
    fake = seat("tab1", review=replace("review", "Red, Gold", label))
    assert run(fake, BOTH)[0] == "prompt_changed" and fake.sent == TAB_KEYS[:-1]


def test_04_moving_a_tick_changes_the_fingerprint_and_blocks_a_digit():
    before = scan("tab1_selected")
    moved = [s.replace("Plum ✔", "Plum").replace("Pear", "Pear ✔") for s in SCREENS["tab1_selected"]]
    other = support.scan_ask_question(moved)
    assert other and support.ask_fingerprint(before) != support.ask_fingerprint(other)
    assert before["multi_select"] is False and before["options"][2]["label"] == "Plum"
    fake = seat("tab1_selected")
    fake.flow["tab1_selected", "2"] = "tab2"
    run(fake, {FRUIT: 2})
    assert not fake.sent


# 5. No guessing based on a look-alike dialog, a menu or an unmeasured footer.
@pytest.mark.parametrize("digits", ["０１", "１", "01", "10", "٠١", "0"])
def test_05_numbered_rows_only_use_one_ascii_digit(digits):
    assert support.parse_ask_option("❯ " + digits + ". Red") is None
    assert support.scan_ask_question(replace("single", "1. Apple", digits + ". Apple")) is None


@pytest.mark.parametrize("name", ["single", "multi_submit", "free_focused", "multi_at5", "tab1",
                                  "tab2", "tab2_next", "tab2_at5"])
def test_05_no_unmeasured_short_footer(name):
    assert support.scan_ask_question(replace(name, "↑/↓ to navigate · ", "")) is None


@pytest.mark.parametrize("kind", ["input", "none", "approval"])
@pytest.mark.parametrize("name,answers", [("single", {FRUIT: 2}), ("review", REVIEW)])
def test_05_quoted_screen_without_an_input_hook(kind, name, answers):
    fake = seat(name, **{name: ["● Example output follows", *SCREENS[name]]})

    def no_hook(cmd, value):
        if cmd == "session.state_view" and fake.name != "prompt":
            value["sessions"][0]["view"]["attention"] = {
                "kind": kind, "attention_id": None if kind == "none" else "screen-only", "sources": ["screen"],
            }
        return value

    intercept(fake, no_hook)
    assert run(fake, answers)[0] != "observed_delivered" and not fake.sent


@pytest.mark.parametrize("target", ["no_preview", "review", "changed_label"])
def test_06_preview_digit_never_enters_a_different_frame(target):
    if target == "changed_label":
        lines = [l.replace("見ていない", "別の内容") for l in LEGACY["preview_single_cursor_2"]]
    else:
        lines = [s.removeprefix("❯ ") if s.startswith("❯") else ("❯ " + s if s.startswith("2.") else s)
                 for s in SCREENS[target]]
    fake = Seat({**LEGACY, "after": lines}, "preview_single",
                {("preview_single", "2"): "after", ("after", "enter"): "prompt"})
    question = support.scan_ask_question(LEGACY["preview_single"])["question"]
    assert run(fake, {question: 2})[0] != "observed_delivered"
    assert fake.sent == ["2"]


def test_07_no_boolean_in_multi():
    fake = seat("multi")
    fake.flow["multi", "1"] = "multi_red_gold"
    assert run(fake, {COLORS: [True]})[0] == "prompt_changed" and not fake.sent


def test_07_single_rejects_extra_answers_before_any_key():
    fake = seat("single")
    assert run(fake, {FRUIT: 2, "Which shape?": 1})[0] == "prompt_changed" and not fake.sent


@pytest.mark.parametrize("name,old,new,answers", [
    ("single", FRUIT, "Pick 12?", {"Pick 1 2?": 2}),
    ("review", "Fruit", "A B", {"AB": "Plum", "Colors": "Red, Gold"}),
])
def test_07_do_not_erase_spaces_inside_a_line(name, old, new, answers):
    fake = seat(name, **{name: replace(name, old, new)})
    assert run(fake, answers)[0] == "prompt_changed" and not fake.sent


def test_07_actual_wrap_is_still_a_boundary():
    fake = seat("single", single=[*SCREENS["single"][:2], "Pick a", "fruit?", *SCREENS["single"][3:]])
    assert run(fake, {"Pick afruit?": 2})[0] == "observed_delivered"


def test_07_different_question_id_cannot_take_a_second_answer():
    fake = Seat(LEGACY, "tabbed_first", {("tabbed_first", "2"): "tabbed_second",
                                         ("tabbed_second", "2"): "review", ("review", "1"): "prompt"})

    def swapped(cmd, value):
        if cmd == "session.state_view" and fake.name == "tabbed_second":
            value["sessions"][0]["view"]["attention"]["attention_id"] = "other"
        return value

    intercept(fake, swapped)
    run(fake, {"Pick a colour": 2, "Pick a size": 2})
    assert fake.sent == ["2"]


# 8. Replay both real receipts and partial repaints in all four final-key paths.
FINAL = [
    ("single", {FRUIT: 2}, "single", "2", ["2"]),
    ("multi_submit", {COLORS: [2, 4]}, "multi_submit", "enter", ["enter"]),
    ("review", REVIEW, "review", "1", ["1"]),
    ("free", TEXT, "free_typed", "enter", ["4", "Peach", "enter"]),
]


@pytest.mark.parametrize("start,answers,last,key,keys", FINAL)
@pytest.mark.parametrize("case", ["empty", "cropped", "no_header", "footer", "rule", "wrong", "unrelated"])
def test_08_incomplete_end_is_not_delivery(start, answers, last, key, keys, case):
    rows = SCREENS[last]
    partial = {"empty": [], "cropped": SCREENS["cropped"], "no_header": rows[3 if start == "free" else 2:],
               "footer": rows[-1:], "rule": [*rows, "─" * 48], "wrong": DATA["answer_ask"][0]["result_rows"],
               "unrelated": ["● Some unrelated text"]}[case]
    fake = seat(start, partial=partial)
    fake.flow[last, key] = "partial"
    assert run(fake, answers)[0] == "verification_unavailable"
    assert fake.sent == keys


@pytest.mark.parametrize("first", [[], PROMPT, SCREENS["single_done"]])
@pytest.mark.parametrize("legacy", [False, True])
def test_08_returning_question_cancels_possible_delivery(first, legacy):
    rows = LEGACY["single"] if legacy else SCREENS["single"]
    fake = Seat({"start": rows, "next": first}, "start", {("start", "2"): "next"})
    reads = 0

    def repaint(current):
        nonlocal reads
        if current.name == "next":
            reads += 1
            if reads > 1:
                current.screens["next"] = rows

    fake.on_read = repaint
    assert run(fake, {"Pick a fruit" if legacy else FRUIT: 2})[0] == "verification_unavailable"
    assert fake.sent == ["2"]


@pytest.mark.parametrize("sample", DATA["answer_ask"], ids=lambda s: s["screen"])
@pytest.mark.parametrize("mismatch", [False, True])
def test_08_real_received_rows(sample, mismatch):
    answers = sample["answers"]
    echo = sample["result_rows"].copy()
    assert all(any(f"{q} → {answer}" in row for row in echo) for q, answer in sample["received"].items())
    if mismatch:
        echo[-1] += "."
    fake = seat(sample["screen"], receipt=echo)
    fake.flow.update({("single", "1"): "receipt", ("multi_submit", "enter"): "receipt",
                      ("review", "1"): "receipt", ("no_preview", "2"): "receipt",
                      ("free_focused", "Berry"): "free_typed", ("free_typed", "enter"): "receipt"})
    fake.screens["free_typed"] = replace("free_typed", "Peach", "Berry")
    # The receipt is a resolved tool result. A still-open hook is covered separately.
    def resolve(cmd, result):
        if cmd == "session.state_view" and fake.name == "receipt":
            result["sessions"][0]["view"]["attention"] = {"kind": "none", "attention_id": None}
        return result
    intercept(fake, resolve)
    assert run(fake, answers)[0] == ("verification_unavailable" if mismatch else "observed_delivered")


def test_08_a_stale_receipt_is_not_new_evidence():
    earlier = SCREENS["single_done"]
    fake = seat("single", single=[*earlier, *SCREENS["single"]])
    fake.flow["single", "2"] = "single_done"
    assert run(fake, {FRUIT: 2})[0] == "verification_unavailable"


@pytest.mark.parametrize("bad", ["empty", "revision", "epoch", "queued"])
def test_08_require_queue_or_acceptance_and_the_exact_input_revision(bad):
    fake = seat("single")

    def changed(cmd, value):
        if cmd == "pane.send_text" and bad in {"empty", "queued"}:
            return {} if bad == "empty" else {"sessionId": "pty-1", "queuedBytes": 2, "unverified": True}
        if cmd == "session.state_view" and fake.sent:
            if bad == "revision":
                value["sessions"][0]["input_revision"] -= 1
            if bad == "epoch":
                value["sessions"][0]["view"]["session_epoch"] += 1
        return value

    intercept(fake, changed)
    assert run(fake, {FRUIT: 2})[0] != "observed_delivered"
    assert fake.sent == ["2"]


# 9. The CLI can attest the next screen only after a verified transition.
@pytest.mark.parametrize("start,key,after,answers,stage", [
    ("cropped", None, None, {FRUIT: 2}, "none"),
    ("multi", "2", "cropped", {COLORS: [2, 4]}, "editing"),
    ("tab2", "1", "review", {COLORS: [1, 3]}, "editing"),
    ("tab2", "1", "other", {COLORS: [1, 3]}, "editing"),
    ("single", "2", "cropped", {FRUIT: 2}, "submit"),
    ("tab1", "3", "cropped", {FRUIT: 3}, "next"),
    ("tab2_next", "enter", "wrong", {COLORS: [1, 3]}, "none"),
])
def test_09_unverified_stage_proves_neither_delivery_nor_advance(start, key, after, answers, stage):
    fake = seat(start, other=replace("tab2_red", COLORS, "New question?"),
                wrong=replace("review", "Red, Gold", "Blue"))
    if key:
        fake.flow[start, key] = after
    result = invoke(fake, answers)
    assert result["result"] != "observed_delivered"
    assert not result.get("advanced_fingerprint")
    assert result["ask_stage"] == stage


@pytest.mark.parametrize("wrong", [False, True])
def test_09_confirm_next_only_if_its_answer_matches(wrong):
    fake = seat("tab2", review=replace("review", "Red, Gold", "Blue") if wrong else SCREENS["review"])
    result = invoke(fake, {COLORS: [1, 3]})
    assert result["ask_stage"] == "next"
    assert result.get("advanced_fingerprint") == (None if wrong else support.ask_fingerprint(scan("review")))
    assert result["result"] != "observed_delivered" and fake.sent == TAB_KEYS[1:-1]


def test_09_bound_next_question_and_final_stage():
    fake = seat("tab1")
    result = invoke(fake, {FRUIT: 3})
    assert result["ask_stage"] == "next"
    assert result["advanced_fingerprint"] == support.ask_fingerprint(scan("tab2"))
    assert invoke(seat("single"), {FRUIT: 2})["ask_stage"] == "submit"


# Regressions in display parsing and editor handling.
@pytest.mark.parametrize("phrase", ["Ask · Reading?", "Ask  me later?"])
@pytest.mark.parametrize("old", [False, True])
def test_card_body_can_begin_with_ask(phrase, old):
    lines = LEGACY["single"] if old else SCREENS["single"]
    lines = [phrase if s.startswith("Pick a fruit") else s for s in lines]
    result = support.scan_ask_question(lines)
    assert result and result["question"] == phrase


@pytest.mark.parametrize("text", ["Next", "Ask  me later", "Ask · Example"])
def test_card_description_is_not_a_button_or_heading(text):
    result = support.scan_ask_question(replace("single", "red", text))
    assert result and result["options"][0]["description"] == text


def test_card_earlier_editor_is_not_the_current_footer():
    fake = seat("single", single=[SCREENS["free_focused"][-1], *SCREENS["single"]])
    assert run(fake, {FRUIT: 2}) == ("observed_delivered", "")


def test_card_old_completion_with_ask_example():
    fake = Seat({**LEGACY, "prompt": ["● Done", "Ask · Example"]}, "single", {("single", "2"): "prompt"})
    assert run(fake, {"Pick a fruit": 2})[0] == "observed_delivered"


def test_card_no_append_to_an_already_open_placeholder():
    fake = seat("free_focused")
    assert run(fake, TEXT)[0] == "prompt_changed" and not fake.sent


@pytest.mark.parametrize("text", ["[ ] foo", "[✔] foo"])
def test_card_checkbox_text_is_never_left_behind(text):
    fake = seat("free", free_typed=replace("free_typed", "Peach", text))
    fake.flow["free_focused", text] = "free_typed"
    assert run(fake, {SNACK: {"text": text}})[0] == "observed_delivered"
    assert fake.sent == ["4", text, "enter"]


def test_03_a_title_inside_an_unrelated_word_does_not_locate_a_tab():
    fake = seat("tab1", tab1=replace("tab1", "Fruit", "It"))
    run(fake, {FRUIT: 3})
    assert not fake.sent


def test_04_public_parse_with_answer_rows_keeps_literal_check():
    ask = support.scan_ask_question(replace("review", "Plum", "☑ Plum"), keep_answer_rows=True)
    assert not support.review_matches_answers(ask, REVIEW, REVIEW)
    shown = {**REVIEW, "Fruit": "☑ Plum"}
    assert support.review_matches_answers(ask, shown, shown)


def test_04_public_parse_keeps_literal_period_on_multiple_answers():
    ask = support.scan_ask_question(replace("review", "Red, Gold", "Red, Gold."))
    wanted = {**REVIEW, "Colors": ["Red", "Gold"]}
    options = {"Colors": {"options": ["Red", "Blue", "Gold"], "selected": wanted["Colors"]}}
    assert not support.review_matches_answers(ask, wanted, wanted, options)


def test_05_a_string_containing_hook_is_not_a_source_list():
    fake = seat("single")

    def change(cmd, value):
        if cmd == "session.state_view":
            value["sessions"][0]["view"]["attention"]["sources"] = "not-a-hook"
        return value

    intercept(fake, change)
    run(fake, {FRUIT: 2})
    assert not fake.sent


def test_08_a_longer_received_answer_can_wrap_after_the_requested_prefix():
    fake = seat("single", prompt=[*SCREENS["single_done"], "sauce", *PROMPT])
    assert run(fake, {FRUIT: 2})[0] == "verification_unavailable"
    assert fake.sent == ["2"]


def test_08_resolved_legacy_input_with_unrelated_output_needs_more_evidence():
    fake = Seat({**LEGACY, "prompt": ["● Some unrelated text"]}, "single", {("single", "2"): "prompt"})
    assert run(fake, {"Pick a fruit": 2})[0] == "verification_unavailable"
    assert fake.sent == ["2"]


@pytest.mark.parametrize("tabbed", [True, False])
def test_09_cli_prints_only_the_verified_stage_and_next_hash(monkeypatch, capsys, tabbed):
    fake = seat("tab1" if tabbed else "single")
    monkeypatch.setattr(BRIDGE, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(BRIDGE, "load_agent_cli", lambda _: type("CLI", (), {"send_request": fake.request}))
    number = 3 if tabbed else 2
    from test_ask_free_text import fixture_target
    code = BRIDGE.main(["answer-ask", "--session", "pty-1", "--answers-json", json.dumps({FRUIT: number}),
                        "--expected-target-json", json.dumps(fixture_target(fake))])
    out, err = capsys.readouterr()
    if tabbed:
        assert code == 1 and not out
        result = json.loads(err)
        assert result["ask_stage"] == "next"
        assert result["advanced_fingerprint"] == support.ask_fingerprint(scan("tab2"))
    else:
        assert code == 0 and not err
        result = json.loads(out)
        assert result["result"] == "observed_delivered" and result["ask_stage"] == "submit"
        assert "advanced_fingerprint" not in result
    assert fake.sent == [str(number)]
