"""Round four. All inputs come from fixtures. Never talk to a live session."""
import pytest

from test_ask_2_1_346 import BRIDGE, FRUIT, COLORS, SCREENS, LEGACY, Seat, seat, support
import test_ask_background_261213 as bg

RULE = "─" * 52
PROMPT = [RULE, "❯", RULE]
RECEIPT = SCREENS["single_done"]
QUESTIONS = [
    {"header": "Fruit", "question": FRUIT, "multiSelect": False, "labels": ["Apple", "Pear", "Plum"]},
    {"header": "Colors", "question": COLORS, "multiSelect": True, "labels": ["Red", "Blue", "Gold", "Gray"]},
]


def target(**edits):
    return dict({"tab_id": "tab-1", "epoch": 1, "attention_id": "a-1", "input_revision": 0}, **edits)


def answer(fake, answers=None, **kwargs):
    bridge = BRIDGE.Bridge(fake.request, sleep=lambda _: None)
    try:
        return bridge.answer_ask("pty-1", answers or {FRUIT: 2}, **kwargs)
    except BRIDGE.BridgeError as exc:
        return {"result": exc.kind, "ask_stage": exc.ask_stage, "next_question": getattr(exc, "next_question", False)}


@pytest.mark.parametrize("boundary", ["● New message", "❯", RULE, "> draft", "$ command", "ordinary line"])
def test_receipt_cannot_jump_a_boundary(boundary):
    assert not support.answer_echo([*RECEIPT, boundary, "· One? → Two"])


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("hook", [False, True])
@pytest.mark.parametrize("history", [[], ["● Example output follows"], [*RECEIPT, "● output", "· A → B"]])
def test_no_independent_evidence_for_history_or_background(legacy, hook, history):
    if hook and not history:
        history = ["● Output"]
    rows = LEGACY["single"][2:] if legacy else SCREENS["single"]
    fake = Seat({"x": [*history, *rows]}, "x", {("x", "2"): "prompt", ("x", "enter"): "prompt"},
                "input" if hook else "none")
    def sources(cmd, args):
        data = request(cmd, args)
        if cmd == "session.state_view" and not hook:
            data["sessions"][0]["view"]["attention"]["sources"] = []
        return data
    request = fake.request
    fake.request = sources
    answer(fake, {"Pick a fruit" if legacy else FRUIT: 2 if hook or legacy else 1})
    assert not fake.sent


@pytest.mark.parametrize("trailer", [
    ["4. Type something else", "enter to select · esc to cancel"],
    ["2. Cancel", "←/→ to switch · enter to select · esc to cancel"],
    ["5. [ ] Type something else", "Submit", "space to toggle · esc to cancel"],
    ["● Still waiting"], ["2. Cancel"], ["unknown status"], ["? for shortcuts", "Cancel"],
])
def test_only_measured_status_after_the_composer(trailer):
    assert not support.delivery_evidence(SCREENS["single"], PROMPT + trailer, {FRUIT: "Pear"}, resolved=True)


@pytest.mark.parametrize("before,after", [
    (PROMPT, PROMPT), ([*PROMPT, *RECEIPT], [*PROMPT, *RECEIPT]),
    (RECEIPT, [*RECEIPT, *PROMPT]), ([], ["● Answer cancelled", *PROMPT]),
    ([], ["● Example output follows", RECEIPT[1]]),
    ([], [RECEIPT[1], "● Still waiting", "2. Cancel", "←/→ to switch · enter to select · esc to cancel"]),
    ([], [*RECEIPT, "● Still waiting"]), ([], [*RECEIPT, "● Answer cancelled", *PROMPT]),
    ([], [*RECEIPT, "· Unrelated → item", *PROMPT]),
])
def test_delivery_requires_a_fresh_complete_receipt_or_new_composer(before, after):
    assert not support.delivery_evidence([*before, *SCREENS["single"]], after, {FRUIT: "Pear"}, resolved=True)


@pytest.mark.parametrize("question", ["Choose a color for the fruit?", "単色の見本を何部用意しますか？"])
def test_words_in_the_question_are_not_tab_identity(question):
    lines = [s.replace(COLORS, question) for s in SCREENS["tab2_skipped"]]
    if "単色" in question:
        lines = [s.replace("Fruit", "色").replace("Colors", "印刷") for s in lines]
    fake = seat("tab2_skipped", tab2_skipped=lines)
    fake.flow["tab2_skipped", "1"] = "tab2_red"
    answer(fake, {question: [1, 3]})
    assert not fake.sent


@pytest.mark.parametrize("change", [{"epoch": 2}, {"epoch": True}, {"input_revision": 1}, {"input_revision": False},
                                   {"attention_id": "different"}, {"tab_id": "another"}])
def test_identical_pixels_must_have_the_same_display_target(change):
    fake = seat("single")
    result = answer(fake, expected_target=target(**change))
    assert result["ask_stage"] == "none" and not fake.sent


def test_identical_questions_on_two_tabs_are_not_locatable():
    fake = seat("tab1")
    questions = [QUESTIONS[0], dict(QUESTIONS[0], header="Colors")]
    answer(fake, {FRUIT: 3}, expected_target=target(questions=questions))
    assert not fake.sent


@pytest.mark.parametrize("good", [True, False])
def test_id_change_after_submit_is_distinct_from_before_the_key(good):
    rows = [*(RECEIPT if good else []), *SCREENS["single"]]
    fake = seat("single", after=rows)
    fake.flow["single", "2"] = "after"
    request = fake.request
    def new_id(cmd, args):
        data = request(cmd, args)
        if cmd == "session.state_view" and fake.sent:
            data["sessions"][0]["view"]["attention"]["attention_id"] = "a-2"
        return data
    fake.request = new_id
    result = answer(fake)
    assert fake.sent == ["2"] and result["ask_stage"] == "submit"
    assert result["result"] == ("observed_delivered" if good else "verification_unavailable")
    assert result["next_question"] is True


def test_old_pending_hook_is_not_delivery():
    fake = seat("single")
    fake.flow["single", "2"] = "single_done"
    assert answer(fake)["result"] == "verification_unavailable"


def test_history_only_repaint_waits_for_actual_cursor_movement():
    fake = bg.background("single")
    changed = [*RECEIPT, *bg.FRAMES["single"]]
    delayed = [changed, bg.FRAMES["fruit2"]]
    def redraw(f):
        if f.name == "fruit2" and delayed:
            f.screens[f.name] = delayed.pop(0)
    fake.on_read = redraw
    question = dict(QUESTIONS[0], labels=["Apple (red)", "Pear (green)", "Plum (purple)"])
    result = answer(fake, {FRUIT: 3}, expected_target=target(attention_id=None, questions=[question]))
    assert result["result"] == "observed_delivered"
    assert fake.sent == ["down", "down", "enter"]


@pytest.mark.parametrize("prefix", [["● Example output follows"], ["● Answer cancelled"], ["❯ previous draft"]])
def test_a_new_quotation_or_cancel_with_a_full_receipt_is_not_proof(prefix):
    assert not support.delivery_evidence(SCREENS["single"], [*prefix, *RECEIPT, *PROMPT],
                                         {FRUIT: "Pear"}, resolved=True)


def test_one_remaining_tick_cannot_identify_a_manually_selected_answered_tab():
    # No layout information for the answered tab is present in this read.
    fake = seat("tab2")
    answer(fake, {COLORS: [1, 3]})
    assert not fake.sent


def test_a_validated_receipt_may_follow_unchanged_history():
    prefix = ["● Previous result"]
    assert support.delivery_evidence([*prefix, *SCREENS["single"]], [*prefix, *RECEIPT, *PROMPT],
                                     {FRUIT: "Pear"}, resolved=True)


def test_same_header_different_transcript_question_cannot_write():
    fake = seat("single")
    wrong = dict(QUESTIONS[0], labels=["Apple", "Plum", "Pear"])
    result = answer(fake, expected_target=target(questions=[wrong]))
    assert result["ask_stage"] == "none" and not fake.sent
