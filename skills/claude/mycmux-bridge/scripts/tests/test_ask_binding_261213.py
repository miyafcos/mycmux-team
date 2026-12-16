"""Fixed Claude form observations only. Nothing here reads a real session."""
from copy import deepcopy
import json
from pathlib import Path

import pytest

from test_ask_2_1_346 import BRIDGE, Seat, SCREENS, support

FIXTURES = Path(__file__).parent / "fixtures"
ANON = json.loads((FIXTURES / "real_pair_cd_anon.json").read_text(encoding="utf-8"))
MEASURED = json.loads((FIXTURES / "claude_2_1_346_binding_261213.json").read_text(encoding="utf-8"))


def requests(form, *, descriptions=False):
    questions = []
    for source in form["questions"]:
        options = source["options"]
        q = {k: source[k] for k in ("question", "multiSelect", "header")}
        q["labels"] = [o["label"] for o in options]
        if descriptions:
            q["descriptions"] = [o["description"] for o in options]
        questions.append(q)
    return questions


def target(questions):
    return dict(tab_id="tab-1", epoch=1, input_revision=0, attention_id="a-1", questions=questions)


def examples():
    yield pytest.param(ANON["screen_lines"], ANON["pending"]["questions"], 0, id="real-52")
    for count, form in enumerate(MEASURED["forms"], 1):
        for width, screens in form["screens"].items():
            for i, rows in enumerate(screens):
                yield pytest.param(rows, requests(form), i, id=f"{count}-q{i+1}-{width}")


CASES = list(examples())


@pytest.mark.parametrize("lines,questions,index", CASES)
def test_original_words_match_at_observed_boundaries(lines, questions, index):
    assert support.ask_action_problem(lines, target(questions)) is None
    ask = support.scan_ask_question(lines, _evidence=True)
    support.bind_ask_questions(ask, questions)
    assert ask["_bound_position"] == index
    # The next read before a key must bind the same tab and accept the phone's question key.
    public = support.scan_ask_question(lines)
    assert support.match_question([public["question"]], ask["question"], ask["_question_rows"]) == public["question"]
    key = questions[index]["question"]
    assert support.match_question([key], ask["question"], ask["_question_rows"]) == key


@pytest.mark.parametrize("lines,questions,index", CASES)
@pytest.mark.parametrize("change", ["letter", "label", "space"])
def test_no_guessing_inside_a_row(lines, questions, index, change):
    bad = deepcopy(questions)
    item = bad[index]
    text = item["question"]
    if change == "letter":
        item["question"] = text[:1] + "X" + text[2:]
    elif change == "space":
        item["question"] = text[:1] + " " + text[1:]
    else:
        item["labels"][0] = "X" + item["labels"][0][1:]
    assert support.ask_action_problem(lines, target(bad)) == "pendingQuestionMismatch"
    fake = Seat({"start": lines}, "start", {})
    bridge = BRIDGE.Bridge(fake.request, sleep=lambda _: None)
    with pytest.raises(BRIDGE.BridgeError) as stop:
        bridge.answer_ask("pty-1", {support.scan_ask_question(lines)["question"]: 1}, expected_target=target(bad))
    assert not fake.sent and stop.value.ask_stage == "none"


@pytest.mark.parametrize("width", ["52", "65", "80"])
def test_measured_labels_and_descriptions_have_a_single_split(width):
    for n, form in enumerate(MEASURED["forms"], 1):
        for i, lines in enumerate(form["screens"][width]):
            data = requests(form, descriptions=True)
            # The renderer received a different character in one description.
            if n == 2 and i == 0:
                assert support.ask_action_problem(lines, target(data)) == "pendingQuestionMismatch"
                data[0]["descriptions"][0] = data[0]["descriptions"][0].replace("舟", "舶")
            assert support.ask_action_problem(lines, target(data)) is None
            data[i]["descriptions"][0] += "!"
            assert support.ask_action_problem(lines, target(data)) == "pendingQuestionMismatch"


@pytest.mark.parametrize("width", ["52", "65"])
def test_description_cannot_complete_a_truncated_or_extended_label(width):
    form = MEASURED["forms"][0]
    lines = form["screens"][width][0]
    item = requests(form, descriptions=True)[0]
    assert support.ask_action_problem(lines, target([item])) is None
    first = support.scan_ask_question(lines)["options"][0]["label"]
    assert first != item["labels"][0]
    for label in [first, item["labels"][0] + "X", item["labels"][0] + item["descriptions"][0]]:
        assert support.ask_action_problem(lines, target([{**item, "labels": [label, "白"]}])) == "pendingQuestionMismatch"


def test_real_without_pending_stays_read_only():
    t = target([])
    del t["questions"]
    assert support.ask_action_problem(ANON["screen_lines"], t) == "unverifiedHistory"


@pytest.mark.parametrize("separator", ["", " ", "\n", "  ", "\t", "\r", "\n\n", "\u3000"])
def test_only_one_plain_space_newline_or_nothing_at_a_boundary(separator):
    lines = [*SCREENS["single"][:2], "│ Pick 1", "│ 2?", *SCREENS["single"][3:]]
    value = "Pick 1" + separator + "2?"
    q = dict(header="Fruit", question=value, labels=["Apple", "Pear", "Plum"], multiSelect=False)
    valid = separator in ("", " ", "\n")
    assert (support.ask_action_problem(lines, target([q])) is None) == valid
    assert (support.match_question([value], "Pick 1 2?", ["Pick 1", "2?"]) == value) == valid


def test_whole_paragraph_and_indentation_have_to_match():
    for n, index, old, new in [(0, 0, "\n\n", "\n"), (0, 0, "\n\n", "\n\n\n"),
                               (1, 1, "\n  A", "\n A"), (1, 1, "\n  B", "\n   B")]:
        form = MEASURED["forms"][n]
        lines = form["screens"]["52"][index]
        data = requests(form)
        assert support.ask_action_problem(lines, target(data)) is None
        assert old in data[index]["question"]
        data[index]["question"] = data[index]["question"].replace(old, new)
        assert support.ask_action_problem(lines, target(data)) == "pendingQuestionMismatch"


def test_two_distinct_sources_fit_the_same_rows_so_no_key_is_safe():
    lines = [*SCREENS["tab1"][:2], "│ Pick 1", "│ 2?", *SCREENS["tab1"][3:]]
    data = [dict(header=h, question=q, labels=["Apple", "Pear", "Plum"], multiSelect=False)
            for h, q in [("Fruit", "Pick 1 2?"), ("Colors", "Pick 12?")]]
    assert support.ask_action_problem(lines, target(data)) == "pendingQuestionMismatch"
    fake = Seat({"q": lines}, "q", {})
    with pytest.raises(BRIDGE.BridgeError):
        BRIDGE.Bridge(fake.request).answer_ask("pty-1", {"Pick 1 2?": 1}, expected_target=target(data))
    assert fake.sent == []


def test_multiline_form_takes_the_measured_steps_through_submit():
    form = MEASURED["forms"][0]
    frames = [form["screens"]["80"][0], *MEASURED["one_steps"]]
    keys = ["1", "down", "down", "down", "enter"]
    flow = {(i, k): i + 1 if i < len(keys) - 1 else "prompt" for i, k in enumerate(keys)}
    fake = Seat(dict(enumerate(frames)), 0, flow)
    result = BRIDGE.Bridge(fake.request, sleep=lambda _: None).answer_ask(
        "pty-1", {form["questions"][0]["question"]: [1]},
        expected_fingerprint=support.ask_fingerprint(support.scan_ask_question(frames[0])),
        expected_target=target(requests(form, descriptions=True)))
    assert fake.sent == keys and result["result"] == "observed_delivered"


@pytest.mark.parametrize("text,expected", [
    ("甘酸っぱい定番の果物", None), ("甘酸っぱい 定番の果物", None),
    ("甘酸っぱい\n定番の果物", None), ("甘 酸っぱい定番の果物", "pendingQuestionMismatch"),
    ("甘酸っぱい  定番の果物", "pendingQuestionMismatch"), ("甘い定番の果物", "pendingQuestionMismatch"),
])
def test_legacy_description_also_uses_its_observed_rows(text, expected):
    fixture = json.loads((FIXTURES / "legacy_ask_screens.json").read_text(encoding="utf-8"))
    lines = fixture["screens"]["single"]
    lines[6:7] = ["     甘酸っぱい", "     定番の果物"]
    q = dict(header="Probe A", question="Pick a fruit", multiSelect=False,
             labels=["Apple", "Banana"], descriptions=[text, ""])
    assert support.ask_action_problem(lines, target([q])) == expected
