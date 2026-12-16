"""Background Ask contracts and the 52-column PTY recorded on 2026-12-13."""
import json
from pathlib import Path

import pytest

from test_ask_free_text import LEGACY, Seat, run, support

CAPTURE = json.loads((Path(__file__).parent / "fixtures" /
                      "claude_2_1_346_narrow_261213.json").read_text(encoding="utf-8"))
FRAMES = CAPTURE["screens"]
FLOW = {(start, key): end for start, key, end in CAPTURE["steps"]}
FRUIT = "Pick a fruit?"
COLORS = "Pick colors?"
REVIEW = {"Fruit": "Pear (green)", "Colors": "Blue (two), Gray (four)"}


def background(start, *, screens=None, flow=None, change=None):
    fake = Seat(screens or FRAMES, start, flow if flow is not None else FLOW, attention="none")
    request = fake.request

    def record(command, args):
        if command == "pane.send_text":
            assert args["expectedAttentionId"] is None
            assert args["expectedSessionEpoch"] == 1
            assert args["expectedSessionRevision"] == args["expectedInputRevision"] == fake.revision
        result = request(command, args)
        if command == "session.state_view":
            state = result["sessions"][0]
            if screens is None:  # Modern state_view explicitly reports no attention sources.
                state["view"]["attention"]["sources"] = []
            if change:
                change(fake, state)
        return result

    fake.request = record
    return fake


# The older server ships the same layouts, including the separately numbered
# Type/Chat commands and the review that ends at Cancel without a navigation hint.
# The simulated plain composer has neither a receipt nor a result on this background seat.
@pytest.mark.parametrize("start,choice,keys,end,kind", [
    ("single", 2, ["2"], "prompt", "verification_unavailable"),
    ("tabbed_first", 2, ["2"], "tabbed_second", "prompt_changed"),
    ("tabbed_second", 2, ["2"], "review", "prompt_changed"),
    ("review", None, ["1"], "prompt", "verification_unavailable"),
    ("preview_single", 1, ["enter"], "prompt", "verification_unavailable"),
    ("preview_single", 2, ["2", "enter"], "prompt", "verification_unavailable"),
    ("preview_tabbed_first", 2, ["2", "enter"], "preview_tabbed_second", "prompt_changed"),
    ("preview_tabbed_second", 1, ["enter"], "preview_review", "prompt_changed"),
    ("preview_review", None, ["1"], "prompt", "verification_unavailable"),
])
def test_background_server_flows(start, choice, keys, end, kind):
    ask = support.scan_ask_question(LEGACY[start])
    answers = ask["review_answers"] if choice is None else {ask["question"]: choice}
    mid = start + "_cursor_2" if len(keys) == 2 else start
    flow = {(start, keys[0]): mid, (mid, keys[-1]): end}
    fake = background(start, screens=LEGACY, flow=flow)
    result, detail = run(fake, answers)
    assert (result, fake.sent) == (kind, keys)
    if kind == "prompt_changed":
        assert detail.startswith(("no answer supplied", "review answers do not match"))


def test_background_plain_prompt_is_stale():
    fake = background("prompt", screens=LEGACY, flow={})
    assert run(fake, {"Pick a fruit": 2})[0] == "stale_target"
    assert not fake.sent


@pytest.mark.parametrize("start,case", [
    ("single", "header"), ("single", "gap"), ("single", "cursor"), ("single", "trailer"),
    ("single", "action"), ("tabbed_first", "footer"), ("tabbed_first", "header"),
    ("preview_single", "footer"), ("preview_single", "trailer"),
    ("review", "trailer"), ("review", "cancel"), ("review", "partial"),
])
def test_background_incomplete_legacy_frame(start, case):
    lines = LEGACY[start].copy()
    ask = support.scan_ask_question(lines)
    if case == "header":
        lines = [s for s in lines if not s.strip().startswith("☐")]
    elif case == "gap":
        lines = [s.replace("2. Banana", "3. Banana") for s in lines]
    elif case == "cursor":
        lines = [s.replace("  2. Banana", "❯ 2. Banana") for s in lines]
    elif case == "action":
        lines = [s.replace("5. Chat", "6. Chat") for s in lines]
    elif case == "trailer":
        lines.append("shell prompt")
    elif case in {"footer", "cancel"}:
        lines.pop()
    elif case == "partial":
        lines = [s for s in lines if "Pick a size" not in s]
    assert lines != LEGACY[start]
    fake = background(start, screens={**LEGACY, start: lines}, flow={})
    answers = ask.get("review_answers") or {ask["question"]: 2}
    assert run(fake, answers)[0] != "observed_delivered"
    assert not fake.sent


@pytest.mark.parametrize("issue", ["id", "attention", "revision", "epoch", "header", "trailer"])
def test_background_preview_requires_a_new_lock_before_enter(issue):
    def change(fake, state):
        if not fake.sent:
            return
        if issue == "attention":
            state["view"]["attention"] = {"kind": "input", "attention_id": "other"}
        elif issue == "id":
            state["view"]["attention"]["attention_id"] = "unexpected"
        elif issue == "epoch":
            state["view"]["session_epoch"] += 1
        elif issue == "revision":
            state["input_revision"] += 1

    second = LEGACY["preview_single_cursor_2"].copy()
    if issue == "header":
        second = [s.replace("☐ 帯の確認", "☐ 別の確認") for s in second]
    if issue == "trailer":
        second.append("unrelated output")
    fake = background("preview_single", screens={**LEGACY, "after": second},
                      flow={("preview_single", "2"): "after"}, change=change)
    ask = support.scan_ask_question(LEGACY["preview_single"])
    assert run(fake, {ask["question"]: 2})[0] != "observed_delivered"
    assert fake.sent == ["2"]


@pytest.mark.parametrize("name", [k for k in FRAMES if not k.endswith("_done")])
def test_narrow_measured_frames(name):
    rows = FRAMES[name]
    assert len(rows[0]) == CAPTURE["columns"] == 52
    ask = support.scan_ask_question(rows)
    assert ask and sum(o["current"] for o in ask["options"]) == 1
    if name == "review":
        assert ask["kind"] == "review" and ask["review_answers"] == REVIEW
    else:
        assert ask["kind"] == ("tabbed" if rows[1].startswith("Ask  ") else "single")
        assert ask["multi_select"] == ("[ ]" in "\n".join(rows))
        if name.endswith("_edit"):
            row = next(o for o in ask["options"] if o["current"])
            assert row["role"] == "typeSomething"


@pytest.mark.parametrize("start,answers,keys,kind", [
    ("single", {FRUIT: 3}, ["down", "down", "enter"], "observed_delivered"),
    ("multi", {COLORS: [1]}, ["space", *(["down"] * 5), "enter"], "observed_delivered"),
    ("tab1", {FRUIT: 2}, ["down", "enter"], "prompt_changed"),
    ("tab2", {COLORS: [2, 4]}, ["down", "space", "down", "down", "space", "down", "down", "enter"],
     "prompt_changed"),
    ("review", REVIEW, ["enter"], "observed_delivered"),
])
def test_background_measured_keys_and_receipts(start, answers, keys, kind):
    fake = background(start)
    result, _ = run(fake, answers)
    assert (result, fake.sent) == (kind, keys)
    assert all(not a.get("text") for a in fake.args)


@pytest.mark.parametrize("start", ["single", "review"])
@pytest.mark.parametrize("prefix", ["● Example output follows", "Log:", "$ example"])
def test_background_quoted_modern_frame_with_no_detector(start, prefix):
    fake = background(start)
    fake.screens[start] = [prefix, *FRAMES[start]]
    assert run(fake, REVIEW if start == "review" else {FRUIT: 3}, bound=False)[0] != "observed_delivered"
    assert not fake.sent


@pytest.mark.parametrize("start,tail", [
    ("single", "enter to select"), ("single", "←/→ to switch · enter to select · esc to cancel"),
    ("tab1", "enter to select · esc to cancel"), ("tab2", "space to toggle · esc to cancel"),
    ("review", "enter to select · esc to cancel"), ("submit", "enter to confirm"),
    ("next", "←/→ to switch · enter to confirm · esc to cancel"),
    ("multi_edit", "-- INSERT -- · ctrl+g to edit in Code"),
    ("snack_edit", "in Code"), ("single", "enter to select · esc to cancel\nexample"),
])
def test_narrow_refuses_unmeasured_or_misplaced_hint(start, tail):
    rows = [*FRAMES[start][:-1], *tail.splitlines()]
    assert support.scan_ask_question(rows) is None


@pytest.mark.parametrize("change", ["label", "header", "same_cursor", "gap", "footer"])
def test_background_navigation_cannot_confirm_a_different_menu(change):
    fake = background("single")
    rows = FRAMES["fruit2"].copy()
    if change == "same_cursor":
        rows = FRAMES["single"]
    elif change == "label":
        rows = [s.replace("Plum", "Peach") for s in rows]
    elif change == "header":
        rows[1] = "Ask · Different"
    elif change == "gap":
        rows = [s.replace("3. Plum", "6. Plum") for s in rows]
    else:
        rows.append("unrelated output")
    fake.screens["fruit2"] = rows
    assert run(fake, {FRUIT: 3})[0] != "observed_delivered"
    assert fake.sent == ["down"]


@pytest.mark.parametrize("issue", ["tick", "wrong_row", "lost_source"])
def test_background_toggles_still_require_every_transition(issue):
    def change(fake, state):
        if issue == "lost_source" and len(fake.sent) >= 2:
            state["view"]["attention"]["sources"] = ["screen"]

    fake = background("tab2", change=change)
    if issue == "tick":
        fake.screens["tab2_checked"] = [s.replace("Colors ✔", "Colors") for s in FRAMES["tab2_checked"]]
    elif issue == "wrong_row":
        fake.screens["tab2_checked"] = [s.replace("[✔] Blue", "[ ] Blue").replace("[ ] Red", "[✔] Red")
                                        for s in FRAMES["tab2_checked"]]
    assert run(fake, {COLORS: [2, 4]})[0] != "observed_delivered"
    assert fake.sent == ["down", "space"]


def test_background_editor_is_not_opened_without_an_input_id():
    fake = background("snack")
    assert run(fake, {"Pick a snack?": {"text": "Berry"}})[0] == "prompt_changed"
    assert not fake.sent


@pytest.mark.parametrize("end,expected", [
    ("prompt", "observed_delivered"),
    ("fruit_done", "verification_unavailable"),
])
def test_narrow_an_input_hook_keeps_the_digit_path(end, expected):
    # Only the prompt state clears the hook in Seat. The same bare composer
    # with an unresolved input is not enough to report delivery.
    fake = Seat({**FRAMES, "prompt": FRAMES["fruit_done"]}, "single", {("single", "3"): end})
    assert run(fake, {FRUIT: 3})[0] == expected
    assert fake.sent == ["3"]
    assert fake.args[0]["expectedAttentionId"] == "a-1"


def test_background_after_a_receipt_selects_the_current_choice_with_only_enter():
    fake = background("snack3")
    fake.screens["snack3"] = [*FRAMES["review_done"][:3], *FRAMES["snack3"]]
    assert run(fake, {"Pick a snack?": 3})[0] == "observed_delivered"
    assert fake.sent == ["enter"]


@pytest.mark.parametrize("change", ["no_sources", "bad_sources", "attention", "partial", "cancel"])
def test_background_no_submit_on_ambiguous_review(change):
    def alter(fake, state):
        attention = state["view"]["attention"]
        if change == "no_sources":
            del attention["sources"]
        elif change == "bad_sources":
            attention["sources"] = ["screen"]
        elif change == "attention":
            attention.update(kind="approval", attention_id="not-an-ask")

    fake = background("review", change=alter)
    if change == "partial":
        fake.screens["review"] = FRAMES["review"][1:]
    if change == "cancel":
        fake.screens["review"] = [s.removeprefix("❯ ") if s.startswith("❯") else
                                  "❯ " + s if s == "2. Cancel" else s for s in FRAMES["review"]]
    assert run(fake, REVIEW)[0] != "observed_delivered"
    assert not fake.sent


def test_background_no_advance_across_anonymous_questions_in_one_request():
    fake = background("tab1")
    assert run(fake, {FRUIT: 2, COLORS: [2, 4]})[0] == "prompt_changed"
    assert not fake.sent


def test_background_must_recheck_raw_footer_just_before_a_key():
    fake = background("single")
    reads = []

    def reflow(current):
        reads.append(current.name)
        if len(reads) == 2:
            # Still parses to an identical public menu, but the screen changed.
            current.screens["single"] = [*FRAMES["single"][:-1], "enter to select ·", "esc to cancel"]

    fake.on_read = reflow
    assert run(fake, {FRUIT: 3})[0] == "prompt_changed"
    assert not fake.sent


@pytest.mark.parametrize("width,accepted", [(44, False), (45, True), (48, True), (65, True), (66, False), (80, False)])
def test_narrow_range_only_admits_the_measured_short_select_hint(width, accepted):
    rows = ["─" * width, *FRAMES["single"][1:]]
    assert (support.scan_ask_question(rows) is not None) is accepted


def test_background_a_no_attention_digit_refusal_is_never_retried():
    fake = background("single", screens=LEGACY, flow={})
    request = fake.request
    writes = []

    def denied(cmd, args):
        if cmd == "pane.send_text":
            writes.append(args["text"])
            return {"sent": False, "textWritten": False, "reason": "pending_prompt"}
        return request(cmd, args)

    fake.request = denied
    assert run(fake, {"Pick a fruit": 2})[0] == "write_failed"
    assert writes == ["2"]
