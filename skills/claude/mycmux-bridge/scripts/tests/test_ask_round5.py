"""Offline regression cases for terminal / transcript agreement."""
import json

import pytest

from test_ask_2_1_346 import BRIDGE, SCREENS, Seat, support
from test_ask_binding_261213 import target


def form():
    return dict(header="Fruit", question="Pick 12?", multiSelect=False,
                labels=["Apple", "Pear", "Plum"], descriptions=["red", "green", "purple"])


def pending(q, tool="req-A"):
    opts = [dict(label=a, description=b) for a, b in zip(q["labels"], q["descriptions"])]
    item = dict(type="tool_use", name="AskUserQuestion", id=tool,
                input=dict(questions=[dict(header=q["header"], question=q["question"],
                                           options=opts, multiSelect=False)]))
    return dict(type="assistant", message=dict(stop_reason="tool_use", content=[item]))


def answer(value, error=False, tool="req-A"):
    item = dict(type="tool_result", tool_use_id=tool, is_error=error, content=value)
    return dict(type="user", message=dict(content=[item]))


def write(path, *records, partial=b""):
    path.write_bytes(b"".join(json.dumps(r).encode("ascii") + b"\n" for r in records) + partial)


def frame():
    return SCREENS["single"][:2] + ["\u2502 Pick 1", "\u2502 2?"] + SCREENS["single"][3:]


def attempt(fake, expected):
    try:
        reply = BRIDGE.Bridge(fake.request, sleep=lambda _: None).answer_ask(
            "pty-1", {"Pick 12?": 2}, expected_target=expected)
        return reply["result"]
    except BRIDGE.BridgeError as exc:
        return exc.kind


@pytest.mark.parametrize("words,ok", [(["Pick 12?"], True), (["Pick 1 2?"], False),
                                     (["Pick 1", "2?"], True), (["Pi ck 12?"], False)])
def test_receipt_uses_source_even_at_an_ascii_wrap(words, ok):
    lines = [SCREENS["single_done"][0], "\u23bf  \u00b7 " + words[0], *words[1:]]
    lines[-1] += " \u2192 Pear"
    f = Seat({"q": frame(), "prompt": lines}, "q", {("q", "2"): "prompt"})
    assert (attempt(f, target([form()])) == "observed_delivered") is ok
    assert f.sent == ["2"]


def test_row_join_cannot_map_to_two_option_numbers():
    q = dict(form(), labels=["Whiteboard", "White board"], descriptions=["blue", "blue"])
    rows = frame()[:4] + ["\u276f 1. White", "board", "blue", "2. White", "board", "blue",
                         "3. Type something else", frame()[-1]]
    assert support.ask_action_problem(rows, target([q])) == "pendingQuestionMismatch"
    f = Seat({"q": rows}, "q", {("q", "2"): "prompt"})
    assert attempt(f, target([q])) != "observed_delivered" and not f.sent


def test_tail_states_are_distinct(tmp_path):
    path = tmp_path / "test.jsonl"
    assert support.read_ask_transcript(path)["state"] == "missing"
    write(path, pending(form()), partial=b'{"type":"user"')
    assert support.read_ask_transcript(path)["state"] == "unstable"
    write(path, pending(form()), answer("ok"))
    assert support.read_ask_transcript(path)["state"] == "closed"
    write(path, pending(form()), answer("ok"), pending(form(), "req-B"))
    info = support.read_ask_transcript(path)
    assert info["id"] == "req-B" and "req-A" in info["completed"]


@pytest.mark.parametrize("mode,expected", [("ok", True), ("wrong", False), ("denied", False),
                                           ("none", False), ("other", False), ("literal", True)])
def test_tool_result_overrides_empty_background_composer(tmp_path, mode, expected):
    path = tmp_path / "test.jsonl"
    q = form()
    write(path, pending(q))
    t = dict(target([q]), tool_id="req-A", transcript=str(path), attention_id=None, sources=[])
    fake = Seat({"q": frame(), "two": [r.replace("\u276f 1.", "1.").replace("2. Pear", "\u276f 2. Pear")
                                      for r in frame()], "prompt": ["\u2500" * 80, "\u276f", "\u2500" * 80]},
                "q", {("q", "down"): "two", ("two", "enter"): "prompt"}, "none")
    request = fake.request

    def step(cmd, args):
        result = request(cmd, args)
        if cmd == "session.state_view":
            result["sessions"][0]["view"]["attention"]["sources"] = []
        if cmd == "pane.send_text" and fake.name == "prompt" and mode != "none":
            content = {"answers": {"Pick 12?": "Apple" if mode == "wrong" else "Pear"}}
            if mode == "literal":
                content = 'User has answered your questions: "Pick 12?"="Pear". You can now continue with the user\'s answers in mind.'
            write(path, pending(q), answer(content, mode == "denied", "req-B" if mode == "other" else "req-A"))
        return result

    fake.request = step
    assert (attempt(fake, t) == "observed_delivered") is expected
    assert fake.sent == ["down", "enter"]


@pytest.mark.parametrize("change", ["id", "form", "partial", "closed"])
def test_transcript_reread_between_keys(tmp_path, change):
    path = tmp_path / "test.jsonl"
    q = form()
    write(path, pending(q))
    t = dict(target([q]), tool_id="req-A", transcript=str(path), attention_id=None, sources=[])
    f = Seat({"q": frame(), "two": [r.replace("\u276f 1.", "1.").replace("2. Pear", "\u276f 2. Pear")
                                   for r in frame()]}, "q", {("q", "down"): "two"}, "none")
    request = f.request

    def step(cmd, args):
        result = request(cmd, args)
        if cmd == "session.state_view":
            result["sessions"][0]["view"]["attention"]["sources"] = []
        if cmd == "pane.send_text":
            if change == "form":
                write(path, pending(dict(q, question="Pick 1 2?")))
            elif change == "id":
                write(path, pending(q, "another"))
            else:
                write(path, pending(q), answer("no")) if change == "closed" else write(path, pending(q), partial=b"{")
        return result

    f.request = step
    assert attempt(f, t) != "observed_delivered"
    assert f.sent == ["down"]


def test_literal_unanswered_is_display_only():
    lines = [x.replace("Plum", "Not answered") for x in SCREENS["review"]]
    assert support.scan_ask_question(lines)["unanswered"] is True
    assert support.ask_action_problem(lines, dict(tab_id="tab-1", epoch=1, input_revision=0,
                                                  attention_id="a-1")) == "reviewUnanswered"


def test_selection_has_one_decoding_across_lines():
    q = dict(labels=["Red", "Red, Gold", "Gold"], multiSelect=True)
    with pytest.raises(support.BridgeError):
        support.review_selection(["Red,", "Gold"], q)
    q["labels"][1] = "Blue"
    assert support.review_selection(["Red,", "Gold"], q) == ([1, 3], "Red, Gold")
