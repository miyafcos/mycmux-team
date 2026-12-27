"""AskUserQuestion: the wrapped-question bar, the free-input row and the new review screen.

These synthetic rows preserve the wrapped and legacy AskUserQuestion layouts.
The scripted seat accepts only the keys described in each test and exposes the next screen.
"""
from __future__ import annotations

import importlib.util
import json
import re
from pathlib import Path

import pytest

HERE = Path(__file__).resolve().parent
SUPPORT_PATH = HERE.parent / "mycmux_bridge_support.py"
spec = importlib.util.spec_from_file_location("free_text_test_support", SUPPORT_PATH)
support = importlib.util.module_from_spec(spec)
spec.loader.exec_module(support)

bridge_spec = importlib.util.spec_from_file_location(
    "free_text_test_bridge", HERE.parent / "mycmux_bridge.py")
BRIDGE = importlib.util.module_from_spec(bridge_spec)
bridge_spec.loader.exec_module(BRIDGE)

REAL = json.loads((HERE / "fixtures" / "real_ask_screens_261118.json").read_text(encoding="utf-8"))
LEGACY = json.loads((HERE / "fixtures" / "legacy_ask_screens.json").read_text(encoding="utf-8"))["screens"]

Q1 = "【星図展の案内を選びます。来館者に渡す二種類の見本を用意】1 問目です。北斗学院の星図展で配布する案内図の種類を選びます。入口の近くに案内板を置くときの配置も考えてください。"
Q2 = "【星図展の案内を選びます。来館者に渡す二種類の見本を用意】2 問目です。"
HG = "星図展の案内板には、東の庭に進む道順がまだ載っていません (配布図の番号は 1.4 です)。受付の見本は手元にあります。中央展示室の案内板の番号も A-34 です。この案内板を台から外して星図展の入口で照明を当てて確認しますか？ (確認している間、ガイドの係が入口に立つ。終了後は案内板と配布図を元の場所に戻す)"
TS = "【北斗学院の星図展で配る案内を作ります】来館者向けの展示図は二種類です。案内図の細かな色は受付に置く見本と合わせてください。表紙に載せる文は星図と同じ日本語で、最後に英語の小見出し Star Atlas を一行入れます。"
LONG_DRAFT = "星図展の案内です。北斗学院の受付で見本を一部受け取り、順番に展示室の Star Atlas を見ていきます。入口の案内板には月面図の縮尺が書かれています。日本語と English の見出しを揃え、括弧 (入口に置く見本の話です)、整理番号 12345 も書きます。見取り図は丸い棚の手前に並べるので、解説カードも横に重ねてください。最初に渡した見本の配色に揃え、入口の明るい場所で同じ星図の番号も確かめます。Star Atlas を案内板の上段に印刷します。来館者が入口ですぐ読めるように短い英語と English の欄を添えてください。星図の説明は最後の行に置きます。"
FREE = "地図, 星図 です"


def scan(lines):
    return support.scan_ask_question(lines)


def roles(ask):
    return [(option["index"], option["role"]) for option in ask["options"]]


# --- the nine sample screens ---------------------------------------------------

CHAT_LAST = [(1, "option"), (2, "option"), (3, "typeSomething"), (4, "chatAbout")]


@pytest.mark.parametrize("name,kind,question,option_roles,draft", [
    ("tabbed_q1", "tabbed", Q1, CHAT_LAST, None),
    ("tabbed_q1_free_row_focused", "tabbed", Q1, CHAT_LAST, None),
    ("tabbed_q1_free_text_typed", "tabbed", Q1, CHAT_LAST, FREE),
    ("tabbed_q2", "tabbed", Q2, CHAT_LAST, None),
    ("tabbed_review_with_free_text", "review", "Review your answers",
     [(1, "submit"), (2, "cancel")], None),
    ("gallery_single", "single", HG,
     [(1, "option"), (2, "option"), (3, "option"), (4, "typeSomething"), (5, "chatAbout")], None),
    ("test_single", "single", TS, CHAT_LAST, None),
    ("single_long_free_text_typed", "single", TS, CHAT_LAST, LONG_DRAFT),
])
def test_sample_screens_are_read_without_bars_and_with_the_free_row(name, kind, question, option_roles, draft):
    ask = scan(REAL[name])
    assert ask is not None
    assert ask["kind"] == kind
    assert ask["question"] == question
    assert "│" not in ask["question"]
    assert roles(ask) == option_roles
    drafts = [option["draft"] for option in ask["options"] if "draft" in option]
    assert drafts == ([draft] if draft is not None else [])
    for option in ask["options"]:
        if "draft" in option:
            assert "description" not in option


def test_after_the_review_is_submitted_nothing_is_a_question():
    assert scan(REAL["after_review_submit"]) is None


def test_review_answers_of_the_new_review_screen_hold_both_questions_whole():
    ask = scan(REAL["tabbed_review_with_free_text"])
    assert ask["review_answers"] == {Q1: FREE, Q2: "丙"}
    assert [option["label"] for option in ask["options"]] == ["Submit answers", "Cancel"]
    assert [tab["answered"] for tab in ask["tabs"]] == [True, True]
    assert ask["multi_select"] is False


def test_japanese_descriptions_wrapped_mid_word_get_no_space():
    ask = scan(REAL["gallery_single"])
    assert ask["options"][0]["description"] == (
        "A-34 を受付で受け取り展示図を照明の下で読み直し、読めたら月の地図も確認。そのあと元の展示台に戻す")
    assert ask["options"][2]["description"] == (
        "案内板はそのまま。見比べるときは星図か、受付の見本を借りた状態で")


def test_the_bar_is_kept_when_one_row_of_the_question_has_none():
    lines = list(REAL["tabbed_q1"])
    lines[8] = lines[8].removeprefix("│ ")
    ask = scan(lines)
    assert ask["question"].startswith("│ 【星図展の案内を選びます。来館者に渡す二種類の見本を用意】1")


def test_the_bar_of_a_single_row_question_is_dropped():
    lines = [line for line in REAL["tabbed_q2"]]
    lines[7] = "│ " + lines[7]
    assert scan(lines)["question"] == Q2


def test_a_typed_text_that_says_submit_is_not_taken_for_the_free_row():
    lines = list(REAL["tabbed_q1_free_text_typed"])
    lines[14] = "❯ 3. Submit"
    ask = scan(lines)
    assert [option["role"] for option in ask["options"]] == ["option", "option", "submit", "chatAbout"]
    assert all("draft" not in option for option in ask["options"])


def test_without_the_rule_above_chat_about_this_no_row_is_guessed():
    lines = [line for line in REAL["tabbed_q1_free_text_typed"] if not support.SEPARATOR.match(line)
             or line is REAL["tabbed_q1_free_text_typed"][5]]
    ask = scan(lines)
    assert all("draft" not in option for option in ask["options"])


def test_a_free_row_is_not_guessed_in_the_preview_layout_or_multi_select():
    for name in ("preview_single", "preview_tabbed_first"):
        ask = scan(LEGACY[name])
        assert all(option["role"] != "typeSomething" for option in ask["options"])
    ask = scan(LEGACY["multi_select"])
    assert all("draft" not in option for option in ask["options"])


def test_a_heading_without_the_two_review_rows_is_no_question_at_all():
    lines = list(REAL["tabbed_review_with_free_text"])
    lines[-1] = "2. Cancel the whole thing"
    assert scan(lines) is None


# --- the older screens read as before ----------------------------------------

LEGACY_FINGERPRINTS = {
    "single": "06ac6ce0910cb3c1146bc9171d3a20d181c8ccf3ddacaade3d52bb8ab1aecdc4",
    "tabbed_first": "11d344345ad35d47b175281f18a0a02695ebc978ae4f85b4495242c38ab02469",
    "tabbed_second": "1e2a06b09001d6cb89e9190d7cd23da3319a99bacb78846dda5da1b3fadb3b74",
    "review": "6ab29afb82a426e89eaf32cfb322d1f41011a09f73ad01302f971563767948ff",
    "multi_select": "4dd458ef62d4f333888abd7f0262ec6d2f986eea5d98fd82901f048f353074ae",
    "prompt": None,
    "preview_single": "61bc49d8ece3800417ca0023e5124db113455df1f20e3ba2abf296b2b4da1bed",
    "preview_single_cursor_2": "4abd2cb13569e54c48a84f8390b5e918e13b1d9c9ac434456e558c8ec65a5b6d",
    "preview_tabbed_first": "9595b45cce7853b319eadc32963d2a0289b5e506a86345470fc35a0445a41fe8",
    "preview_tabbed_second": "f18b2621c7b86f0d55b266b4158531ca7e8e262a791d4236e72420370db4f942",
    "preview_review": "69dacb78656e6b6810b226b0b31ca8043c0cdc49959e0ac3a17252cda390eb4a",
    "preview_tabbed_first_cursor_2": "9a2eb6698faadbdee584ed07cdce6122ed3c344f42512d49dab889391eac8f8f",
}


@pytest.mark.parametrize("name", list(LEGACY_FINGERPRINTS))
def test_legacy_screens_keep_their_fingerprints(name):
    ask = scan(LEGACY[name])
    expected = LEGACY_FINGERPRINTS[name]
    assert (support.ask_fingerprint(ask) if ask is not None else None) == expected


def test_legacy_review_keeps_cancel_as_an_option_and_its_answers():
    ask = scan(LEGACY["review"])
    assert ask["question"] == "Ready to submit your answers?"
    assert [(o["label"], o["role"]) for o in ask["options"]] == [("Submit answers", "submit"), ("Cancel", "option")]
    assert ask["review_answers"] == {"Pick a colour": "Green", "Pick a size": "Large"}


# --- parse_review_answers ----------------------------------------------------

def test_review_answers_inline_form_still_reads():
    rows = ["▪ Pick a colour → ☑ Green", "▪ Pick a size   → ☑ Large"]
    assert support.parse_review_answers(rows) == {"Pick a colour": "Green", "Pick a size": "Large"}


def test_review_answers_with_an_arrow_inside_a_question_and_a_wrapped_answer():
    rows = ["│ ● A → B ですか？ 長い", "│   質問です", "→ はい。", "  とても", "● 次", "→ 丙"]
    assert support.parse_review_answers(rows) == {"A → B ですか？ 長い質問です": "はい。とても", "次": "丙"}


def test_review_answers_wrapped_japanese_joins_without_a_space():
    rows = ["● 日", "│   本語の質問", "→ 答", "え"]
    assert support.parse_review_answers(rows) == {"日本語の質問": "答え"}


# --- the text check ----------------------------------------------------------

@pytest.mark.parametrize("text,ok", [
    ("あ", True), ("a" * 1000, True), ("  a  ", True),
    ("", False), ("   ", False), ("a" * 1001, False), (" " + "a" * 1001 + " ", False),
    ("two\nlines", False), ("cr\rhere", False), ("tab\there", False), ("bell\x07", False),
    ("zero\u200bwidth", False), ("bom\ufeff", False), ("del\x7f", False),
    ("emoji \U0001F468\u200d\U0001F469 family", True),
    (None, False), (5, False), (["a"], False),
])
def test_free_text_check(text, ok):
    assert (support.free_text_problem(text) is None) is ok


# --- the fake seat -----------------------------------------------------------

def move_cursor(lines, index):
    out = []
    for line in lines:
        bare = line[2:] if line.startswith("❯ ") else line
        if bare.startswith(f"{index}. "):
            bare = "❯ " + bare
        out.append(bare)
    return out


def insert_footer(lines, mode="INSERT"):
    out = list(lines)
    for position, line in enumerate(out):
        if line.startswith("Enter to select"):
            out[position] = f"-- {mode} -- · " + line.replace("Esc to cancel", "ctrl+g to edit in Notepad")
    return out


def typed(lines, index, text, mode="INSERT"):
    base = insert_footer(move_cursor(lines, index), mode)
    return [f"❯ {index}. {text}" if line == f"❯ {index}. Type something." else line for line in base]


SINGLE = REAL["test_single"]
SINGLE_FOCUSED = insert_footer(move_cursor(SINGLE, 3))
SINGLE_TYPED = typed(SINGLE, 3, "自由入力です")
PROMPT = ["● 終わりました。", "────────────────────────────────────────", "❯", "────────────────────────────────────────"]


class Seat:
    """One Claude tab. ``flow`` maps (screen, what was sent) to the next screen."""

    def __init__(self, screens, start, flow, attention="input"):
        self.screens = dict(screens)
        self.screens.setdefault("prompt", PROMPT)
        self.name = start
        self.flow = flow
        self.sent = []
        self.revision = 0
        self.attention = attention
        self.args = []
        self.on_read = None  # called as on_read(seat) before every screen read

    def request(self, command, args):
        if command == "pane.list_all":
            return {"panes": [{"id": "pane", "workspaceId": "ws", "tabs": [
                {"id": "tab-1", "sessionId": "pty-1", "type": "terminal"}]}]}
        if command == "session.state_view":
            attention = ({"kind": "input", "attention_id": "a-1", "sources": ["hook"]}
                         if self.name != "prompt" and self.attention == "input"
                         else {"kind": "none", "attention_id": None})
            return {"sessions": [{"session_id": "pty-1", "input_revision": self.revision, "view": {
                "session_id": "pty-1", "lifecycle": "alive", "health": "fresh", "attention": attention,
                "session_epoch": 1, "session_revision": self.revision, "activity": "waiting"}}]}
        if command == "pane.read":
            if self.on_read is not None:
                self.on_read(self)
            return {"sessionId": "pty-1", "lines": list(self.screens[self.name])}
        if command == "pane.send_text":
            assert args["expectedInputRevision"] == self.revision, "input revision lock"
            assert args["enter"] is False
            item = args.get("key") or args["text"]
            self.args.append(args)
            self.sent.append(item)
            assert (self.name, item) in self.flow, f"unexpected {item!r} on {self.name}"
            self.revision += 1
            self.name = self.flow[(self.name, item)]
            return {"ok": True, "sent": True, "confirmed": True}
        raise AssertionError(command)


def fixture_target(seat):
    """Independent pending requests for the recorded happy paths, from the unedited fixtures."""
    ask = scan(seat.screens[seat.name])
    if not ask:
        return None
    headers = [tab["label"] for tab in ask["tabs"]] or [ask.get("header")]
    samples = [LEGACY["single"], LEGACY["tabbed_first"], LEGACY["tabbed_second"], LEGACY["preview_single"],
               LEGACY["preview_tabbed_first"], LEGACY["preview_tabbed_second"], REAL["test_single"],
               REAL["tabbed_q1"], REAL["tabbed_q2"], REAL["gallery_single"]]
    if any(h in {"Fruit", "Colors", "Snack", "Shape"} for h in headers):
        source = "narrow" if "(red)" in str(ask) or "(one)" in str(ask) or "(green)" in str(ask) else "screens"
        samples = _REQUEST_SAMPLES[source]
    requests = {}
    for frame in samples:
        candidate = scan(frame)
        requests[candidate["header"]] = {
            "header": candidate["header"], "question": candidate["question"],
            "multiSelect": candidate["multi_select"],
            "labels": [o["label"] for o in candidate["options"] if o["role"] == "option"]}
    if not all(h in requests for h in headers):
        return None
    return {"tab_id": "tab-1", "epoch": 1, "input_revision": seat.revision,
            "attention_id": "a-1" if seat.attention == "input" else None,
            "questions": [requests[h] for h in headers]}


_REQUEST_SAMPLES = {}
for _name in ("narrow", "screens"):
    _frames = json.loads((HERE / "fixtures" / ("claude_2_1_346_" + _name + "_261213.json")).read_text(
        encoding="utf-8"))["screens"]
    _REQUEST_SAMPLES[_name] = [_frames[key] for key in ("single", "multi", "free", "snack", "no_preview")
                               if key in _frames]


def run(seat, answers, observations=3, *, bound=True):
    bridge = BRIDGE.Bridge(seat.request, sleep=lambda _seconds: None, observations=observations)
    try:
        return bridge.answer_ask("pty-1", answers, expected_target=fixture_target(seat) if bound else None)["result"], ""
    except BRIDGE.BridgeError as exc:
        return exc.kind, str(exc)


def single_seat(extra=None, text="自由入力です"):
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed(SINGLE, 3, text)}
    flow = {("single", "3"): "focused", ("focused", text): "typed", ("typed", "enter"): "prompt"}
    flow.update(extra or {})
    return Seat(screens, "single", flow)


def tabbed_seat():
    screens = {
        "q1": REAL["tabbed_q1"], "q1_focused": REAL["tabbed_q1_free_row_focused"],
        "q1_typed": REAL["tabbed_q1_free_text_typed"], "q2": REAL["tabbed_q2"],
        "review": REAL["tabbed_review_with_free_text"],
    }
    flow = {("q1", "3"): "q1_focused", ("q1_focused", FREE): "q1_typed", ("q1_typed", "enter"): "q2",
            ("q2", "1"): "review", ("review", "1"): "prompt"}
    return Seat(screens, "q1", flow)


# --- (i) a single question answered with free text ---------------------------

def test_single_question_free_text_is_digit_then_text_then_enter():
    seat = single_seat()
    assert run(seat, {TS: {"text": "自由入力です"}}) == ("observed_delivered", "")
    assert seat.sent == ["3", "自由入力です", "enter"]
    assert seat.name == "prompt"


def test_free_text_is_trimmed_before_it_is_typed():
    seat = single_seat()
    assert run(seat, {TS: {"text": "  自由入力です \t"[:-1]}})[0] == "observed_delivered"
    assert seat.sent == ["3", "自由入力です", "enter"]


def test_the_answer_key_cannot_omit_spaces_inside_a_question_row():
    seat = single_seat()
    key = TS.replace(" ", "")
    assert key != TS
    assert run(seat, {key: {"text": "自由入力です"}})[0] == "prompt_changed"
    assert seat.sent == []


@pytest.mark.parametrize("fragments, delivered", [
    (["NewYork"], False),
    (["New", "York"], True),
    (["New  ", "  York"], True),
    (["New York"], False),
    (["東　", "  Atlas"], True),
    (["東Atlas"], False),
    (["東", "Atlas"], True),
])
def test_free_text_keeps_spaces_inside_a_display_row(fragments, delivered):
    text = {
        "New  ": "New  York", "New York": "New  York",
        "東　": "東　Atlas", "東Atlas": "東　Atlas", "東": "東Atlas",
    }.get(fragments[0], "New York")
    seat = single_seat(text=text)
    rows = typed(SINGLE, 3, fragments[0])
    position = rows.index(f"❯ 3. {fragments[0]}")
    rows[position + 1:position + 1] = fragments[1:]
    seat.screens["typed"] = rows

    result, _ = run(seat, {TS: {"text": text}})

    assert result == ("observed_delivered" if delivered else "residue_remains")
    assert seat.sent == (["3", text, "enter"] if delivered else ["3", text])


def test_a_long_text_that_wraps_on_screen_is_matched_by_its_letters():
    text = LONG_DRAFT
    # Room for 8 rows of answer: nine conversation rows above the question frame.
    above = ["● 会話の行"] * 9
    screens = {"single": above + list(SINGLE), "focused": above + list(SINGLE_FOCUSED),
               "typed": REAL["single_long_free_text_typed"]}
    flow = {("single", "3"): "focused", ("focused", text): "typed", ("typed", "enter"): "prompt"}
    seat = Seat(screens, "single", flow)
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    assert seat.sent == ["3", text, "enter"]


# --- (ii) a tabbed question answered with free text --------------------------

def test_tabbed_first_question_free_text_moves_to_the_second_question():
    seat = tabbed_seat()
    kind, detail = run(seat, {Q1: {"text": FREE}})
    assert kind == "prompt_changed" and detail.startswith("no answer supplied for on-screen question")
    assert seat.sent == ["3", FREE, "enter"]
    assert seat.name == "q2"


def test_both_tabs_in_one_call_end_on_the_review_and_submit_with_its_own_number():
    seat = tabbed_seat()
    answers = {Q1.replace(" ", ""): {"text": FREE}, Q2: 1}
    assert run(seat, answers) == ("observed_delivered", "")
    assert seat.sent == ["3", FREE, "enter", "1", "1"]
    assert "2" not in seat.sent


def test_a_review_that_shows_another_free_text_is_refused_before_any_submit_key():
    seat = tabbed_seat()
    seat.screens["review"] = [line.replace(FREE, "ちがう答え") for line in REAL["tabbed_review_with_free_text"]]
    assert run(seat, {Q1: {"text": FREE}, Q2: 1}) == (
        "prompt_changed", "review answers do not match the requested answers")
    assert seat.sent == ["3", FREE, "enter", "1"]


# --- (iii) the cursor is already on the free row -----------------------------

def test_cursor_already_on_the_free_row_never_appends_to_an_ambiguous_draft():
    screens = {"focused": SINGLE_FOCUSED, "typed": SINGLE_TYPED}
    flow = {("focused", "自由入力です"): "typed", ("typed", "enter"): "prompt"}
    seat = Seat(screens, "focused", flow)
    assert run(seat, {TS: {"text": "自由入力です"}})[0] == "prompt_changed"
    assert seat.sent == []


# --- (iv) the typed text never shows -----------------------------------------

def test_text_that_does_not_appear_is_not_submitted():
    seat = single_seat(extra={("focused", "自由入力です"): "focused"})
    kind, _ = run(seat, {TS: {"text": "自由入力です"}})
    assert kind == "residue_remains"
    assert seat.sent == ["3", "自由入力です"]


def test_a_different_text_in_the_row_is_not_submitted():
    seat = single_seat(extra={("focused", "自由入力です"): "typed_other"})
    seat.screens["typed_other"] = typed(SINGLE, 3, "ちがう字")
    assert run(seat, {TS: {"text": "自由入力です"}})[0] == "residue_remains"
    assert "enter" not in seat.sent


def test_a_wrong_digit_result_stops_before_any_text():
    seat = single_seat(extra={("single", "3"): "single"})
    assert run(seat, {TS: {"text": "自由入力です"}})[0] == "verification_unavailable"
    assert seat.sent == ["3"]


# --- (v) the free text is refused without a key ------------------------------

def test_a_row_that_already_holds_a_draft_takes_no_text():
    seat = Seat({"typed": REAL["tabbed_q1_free_text_typed"]}, "typed", {})
    assert run(seat, {Q1: {"text": "もう一つ"}}) == ("prompt_changed", "this question does not take free text")
    assert seat.sent == []


def test_multi_select_and_preview_take_no_text():
    for name, question in (("multi_select", "Pick toppings"),
                           ("preview_single", "テスト質問 1: 画面の下に黒い帯のボタンは出ていましたか？")):
        seat = Seat({"s": LEGACY[name]}, "s", {})
        assert run(seat, {question: {"text": "abc"}})[0] == "prompt_changed"
        assert seat.sent == []


def test_a_question_without_a_free_row_takes_no_text():
    lines = [line for line in SINGLE if "Type something" not in line]
    lines = [re.sub(r"^4\. Chat", "3. Chat", line) for line in lines]
    seat = Seat({"s": lines}, "s", {})
    assert run(seat, {TS: {"text": "abc"}})[0] == "prompt_changed"
    assert seat.sent == []


@pytest.mark.parametrize("value", [
    {"text": ""}, {"text": "   "}, {"text": "a\nb"}, {"text": "a" * 1001}, {"text": 5}, {"text": "x\x07"},
    {}, {"txt": "abc"}, {"text": "abc", "extra": 1},
])
def test_bad_free_text_answers_send_no_key(value):
    seat = single_seat()
    assert run(seat, {TS: value})[0] == "prompt_changed"
    assert seat.sent == []


def test_a_thousand_characters_pass_the_check_but_not_a_screen_that_cannot_hold_them():
    text = "あ" * 1000
    assert support.free_text_problem(text) is None
    seat = Seat({"single": SINGLE}, "single", {})
    assert run(seat, {TS: {"text": text}}) == ("prompt_changed", support.FREE_TEXT_TOO_LONG)
    assert seat.sent == []


# --- a text that would push the question off the screen -----------------------

OVERFLOW = json.loads((HERE / "fixtures" / "long_text_overflow_rows_261118.json").read_text(encoding="utf-8"))
OVERFLOW_TEXT = support.fold_wrapped([OVERFLOW[0][len("❯ 3. "):], *OVERFLOW[1:20]])


def test_the_measured_overflow_screen_has_no_question_left_to_read():
    assert len(OVERFLOW) == 23 and OVERFLOW[0].startswith("❯ 3. ")
    assert scan(OVERFLOW) is None
    assert 920 <= len(OVERFLOW_TEXT) <= 940


def test_the_930_character_answer_is_refused_before_any_key():
    seat = Seat({"single": SINGLE}, "single", {})
    assert run(seat, {TS: {"text": OVERFLOW_TEXT}}) == ("prompt_changed", "free text does not fit the screen")
    assert seat.sent == []
    assert support.free_text_fits(SINGLE, 3, OVERFLOW_TEXT) is False


def test_a_250_character_answer_of_the_same_kind_is_typed_and_sent():
    text = OVERFLOW_TEXT[:250]
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed(SINGLE, 3, text)}
    flow = {("single", "3"): "focused", ("focused", text): "typed", ("typed", "enter"): "prompt"}
    seat = Seat(screens, "single", flow)
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    assert seat.sent == ["3", text, "enter"]


def test_the_estimate_is_made_on_the_screen_as_it_stands_not_on_a_guess():
    # The same answer is refused on a screen with fewer rows above the frame.
    text = OVERFLOW_TEXT[:250]
    tight = SINGLE[4:]
    assert support.free_text_fits(tight, 3, text) is False
    assert support.free_text_fits(SINGLE, 3, text) is True


def test_a_pane_made_shorter_after_focus_takes_no_text_on_the_first_attempt():
    text = OVERFLOW_TEXT[:250]
    seat = Seat({"single": SINGLE, "shorter": SINGLE_FOCUSED[4:]},
                "single", {("single", "3"): "shorter"})
    assert run(seat, {TS: {"text": text}}) == ("prompt_changed", support.FREE_TEXT_TOO_LONG)
    assert seat.sent == ["3"]


def test_a_pane_made_shorter_before_a_refused_text_is_tried_again_takes_no_text():
    text = OVERFLOW_TEXT[:250]
    seat = Seat({"single": SINGLE, "focused": SINGLE_FOCUSED, "shorter": SINGLE_FOCUSED[4:]},
                "single", {("single", "3"): "focused"})
    real, refused = seat.request, []

    def request(command, args):
        if command == "pane.send_text" and args.get("text") == text:
            refused.append(text)
            seat.name = "shorter"
            return {"sent": False, "reason": "session_revision", "current": None}
        return real(command, args)

    seat.request = request
    assert run(seat, {TS: {"text": text}}) == ("prompt_changed", support.FREE_TEXT_TOO_LONG)
    assert refused == [text]
    assert seat.sent == ["3"]


def test_display_width_counts_wide_and_full_width_as_two():
    assert support.display_width("abc") == 3
    assert support.display_width("日本語") == 6
    assert support.display_width("ＡＢ") == 4
    assert support.display_width("日a本") == 5
    assert support.display_width("❯ 3. ") == 5
    assert support.display_width("") == 0


@pytest.mark.parametrize("text,width,rows", [
    ("a" * 75, 80, 2),    # 5 + 75 = 80: one row, plus one spare
    ("a" * 76, 80, 3),    # 81 cells: two rows, plus one spare
    ("日" * 37, 80, 2),    # 5 + 74 = 79 cells: one row, plus one spare
    ("日" * 38, 80, 3),    # 5 + 76 = 81 cells: two rows, plus one spare
    ("a" * 395, 80, 6),   # 400 cells: five rows, plus one spare
    ("a" * 396, 80, 7),   # 401 cells: six rows, plus one spare
    ("a" * 1995, 80, 28),  # 2000 cells: 25 rows plus a tenth of them (3)
    ("a", 80, 2),
    ("a" * 10, 0, 17),     # a width of 0 is treated as 1: 15 rows plus 2
])
def test_free_text_rows_estimate(text, width, rows):
    assert support.free_text_rows(text, 3, width) == rows


@pytest.mark.parametrize("length,fits", [(395, True), (396, False)])
def test_fit_boundary_on_a_screen_with_five_rows_above_the_frame(length, fits):
    # 5 rows above the frame, rule 80 wide: 395 half-width letters take 5 rows (+1 spare = 6; 5 extra).
    assert support.free_text_fits(SINGLE, 3, "a" * length) is fits


def test_without_a_rule_or_a_frame_the_answer_is_no():
    assert support.free_text_fits([line for line in SINGLE if not support.SEPARATOR.match(line)], 3, "a") is False
    assert support.free_text_fits(["● 質問はありません"], 3, "a") is False
    assert support.free_text_fits(SINGLE[:6], 3, "a") is False


def test_vim_normal_mode_stops_before_the_text():
    focused = insert_footer(move_cursor(SINGLE, 3), "NORMAL")
    seat = Seat({"focused": focused}, "focused", {})
    assert run(seat, {TS: {"text": "abc"}}) == ("prompt_changed", support.FREE_TEXT_VIM)
    assert seat.sent == []
    # The digit that focuses the row is the only key when the mark shows up after it.
    seat = Seat({"single": SINGLE, "focused": focused}, "single", {("single", "3"): "focused"})
    assert run(seat, {TS: {"text": "abc"}}) == ("prompt_changed", support.FREE_TEXT_VIM)
    assert seat.sent == ["3"]


def test_the_vim_mark_is_read_from_the_footer_only():
    assert support.ask_vim_mode(SINGLE) is None
    assert support.ask_vim_mode(SINGLE_FOCUSED) == "INSERT"
    assert support.ask_vim_mode(insert_footer(SINGLE, "NORMAL")) == "NORMAL"
    assert support.ask_vim_mode(REAL["tabbed_q1_free_row_focused"]) == "INSERT"


def test_the_mark_does_not_change_the_fingerprint_of_a_screen_without_one():
    assert support.ask_fingerprint(scan(SINGLE)) == support.ask_fingerprint(scan(insert_footer(SINGLE, "NORMAL")))
    assert "vim" not in json.dumps(scan(SINGLE_FOCUSED))


# --- (vi) Cancel is never pressed, (vii) the review is submitted by its role ---

def test_cancel_cannot_be_chosen_on_the_review():
    for answers in ({Q1: 2, Q2: 2}, {"Review your answers": 2}, {Q1: "Cancel", Q2: "Cancel"}):
        seat = Seat({"review": REAL["tabbed_review_with_free_text"]}, "review", {})
        assert run(seat, answers) == ("prompt_changed", "review answers do not match the requested answers")
        assert seat.sent == []


def test_a_review_from_the_phone_is_submitted_with_the_submit_row_number():
    seat = Seat({"review": REAL["tabbed_review_with_free_text"]}, "review", {("review", "1"): "prompt"})
    assert run(seat, {Q1: FREE, Q2: "丙"}) == ("observed_delivered", "")
    assert seat.sent == ["1"]


def test_a_review_from_the_phone_whose_wrap_differs_still_matches_and_submits():
    seat = Seat({"review": REAL["tabbed_review_with_free_text"]}, "review", {("review", "1"): "prompt"})
    assert run(seat, {Q1.replace(" ", ""): FREE, Q2: "丙"})[0] == "observed_delivered"


@pytest.mark.parametrize("actual, requested, delivered", [
    ("blue, red", "red, blue", False),
    ("blue, red", {"text": "blue, red"}, True),
    ("blue, red", {"text": "red, blue"}, False),
    ("blue, red, red", {"text": "blue, red"}, False),
    ("blue, red.", {"text": "blue, red"}, False),
    ("blue,red", {"text": "blue, red"}, False),
    ("map, chart here", {"text": "map chart here"}, False),
    ("blue, red", ["red", "blue"], False),
])
def test_review_resume_respects_the_answer_type(actual, requested, delivered):
    original = REAL["tabbed_review_with_free_text"]
    lines = list(original)
    first = next(index for index, line in enumerate(lines) if line.startswith("→"))
    second = next(index for index in range(first + 1, len(lines)) if lines[index].startswith("●"))
    lines[first:second] = [f"→ {actual}", ""]
    seat = Seat({"review": lines}, "review", {("review", "1"): "prompt"})

    result, _ = run(seat, {Q1: requested, Q2: "丙"})

    assert result == ("observed_delivered" if delivered else "prompt_changed")
    assert seat.sent == (["1"] if delivered else [])


@pytest.mark.parametrize("requested", [{"text": "東　　Atlas"}, "東　　Atlas"])
def test_review_does_not_submit_guessed_whitespace_at_a_wrap(requested):
    # The actual free answer is 東Atlas. The display trimmed both wrapped rows.
    lines = list(REAL["tabbed_review_with_free_text"])
    first = next(i for i, line in enumerate(lines) if line.startswith("→"))
    second = next(i for i in range(first + 1, len(lines)) if lines[i].startswith("●"))
    lines[first:second] = ["→ 東", "  Atlas", ""]
    seat = Seat({"review": lines}, "review", {("review", "1"): "prompt"})

    result, reason = run(seat, {Q1: requested, Q2: "丙"})

    assert (result, seat.sent) == ("prompt_changed", [])
    assert reason


def test_review_does_not_supply_wrapped_whitespace_without_a_question_id():
    seat = tabbed_seat()
    seat.attention = "none"
    text = "東　　Atlas"
    seat.screens["q1_typed"] = [line.replace(FREE, text) for line in seat.screens["q1_typed"]]
    seat.flow[("q1_focused", text)] = "q1_typed"
    review = list(seat.screens["review"])
    first = next(i for i, line in enumerate(review) if line.startswith("→"))
    second = next(i for i in range(first + 1, len(review)) if review[i].startswith("●"))
    # After the handoff, the new prompt has the same title and an answer
    # with no spaces. The trimmed review rows do not expose that difference.
    review[first:second] = ["→ 東", "  Atlas", ""]
    seat.screens["review"] = review

    result, reason = run(seat, {Q1: {"text": text}, Q2: 1})

    # An unbound screen cannot authorize even the digit that opens the editor.
    assert (result, seat.sent) == ("prompt_changed", [])
    assert reason


def test_review_free_text_allows_wide_space_at_an_observed_wrap():
    seat = tabbed_seat()
    text = "東　Atlas"
    lines = list(seat.screens["review"])
    first = next(i for i, line in enumerate(lines) if line.startswith("→"))
    second = next(i for i in range(first + 1, len(lines)) if lines[i].startswith("●"))
    lines[first:second] = ["→ 東　", "  Atlas", ""]
    seat.screens["review"] = lines
    seat.screens["q1_typed"] = [line.replace(FREE, text) for line in seat.screens["q1_typed"]]
    seat.flow[("q1_focused", text)] = "q1_typed"
    assert run(seat, {Q1: {"text": text}, Q2: 1})[0] == "observed_delivered"
    assert seat.sent == ["3", text, "enter", "1", "1"]


def test_the_number_sent_is_the_one_in_front_of_submit_not_a_fixed_one():
    lines = [line.replace("❯ 1. Submit answers", "1. Cancel").replace("2. Cancel", "❯ 2. Submit answers")
             for line in LEGACY["review"]]
    ask = scan(lines)
    assert [(o["index"], o["role"]) for o in ask["options"]] == [(1, "option"), (2, "submit")]
    seat = Seat({"review": lines}, "review", {("review", "2"): "prompt"})
    assert run(seat, {"Pick a colour": "Green", "Pick a size": "Large"}) == ("observed_delivered", "")
    assert seat.sent == ["2"]


def test_the_review_with_a_free_text_that_has_commas_matches_the_text_whole():
    ask = scan(REAL["tabbed_review_with_free_text"])
    requested = {Q1: {"text": FREE}, Q2: 1}
    assert support.review_matches_answers(ask, {Q1: {"text": FREE}, Q2: "丙"}, requested)
    assert not support.review_matches_answers(ask, {Q1: {"text": FREE.split(", ")}, Q2: "丙"}, requested)
    assert not support.review_matches_answers(ask, {Q1: {"text": "テスト"}, Q2: "丙"}, requested)


def test_two_requested_questions_that_differ_only_in_spaces_do_not_match_one_review_line():
    ask = scan(REAL["tabbed_review_with_free_text"])
    answered = {Q2: ["丙"], Q2.replace(" ", ""): ["丙"]}
    assert not support.review_matches_answers(ask, answered, dict(answered))


# --- the old flows are unchanged ---------------------------------------------

def test_single_choice_by_number_is_still_one_digit():
    seat = Seat({"single": LEGACY["single"]}, "single", {("single", "2"): "prompt"})
    assert run(seat, {"Pick a fruit": 2}) == ("observed_delivered", "")
    assert seat.sent == ["2"]


def test_a_choice_on_a_screen_that_needs_the_type_row_is_still_refused_by_the_digit_sender():
    seat = Seat({"focused": SINGLE_FOCUSED}, "focused", {})
    assert run(seat, {TS: 1})[0] == "verification_unavailable"
    assert seat.sent == []


# --- third pass: guards found by an independent read --------------------------

DIGIT_ONLY = json.loads((HERE / "fixtures" / "digit_only_draft_rows_261118.json").read_text(encoding="utf-8"))


def test_a_draft_of_a_single_digit_is_a_draft_not_a_choice():
    # "2" typed into the free-input row stays a draft ("2");
    # Enter answers '2'. The row is read by position, so the digit is never a row number.
    ask = scan(DIGIT_ONLY)
    row = ask["options"][2]
    assert (row["index"], row["role"], row["draft"], row["current"]) == (3, "typeSomething", "2", True)
    assert "description" not in row
    assert [option["role"] for option in ask["options"]] == ["option", "option", "typeSomething", "chatAbout"]
    assert support.free_text_row(ask) is None  # a draft is never typed over


def test_a_text_that_is_only_a_digit_is_not_refused():
    assert support.free_text_problem("2") is None
    text = "2"
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed(SINGLE, 3, text)}
    flow = {("single", "3"): "focused", ("focused", text): "typed", ("typed", "enter"): "prompt"}
    seat = Seat(screens, "single", flow)
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    assert seat.sent == ["3", "2", "enter"]


# M1: Enter only while the cursor is on the free-input row

def test_enter_is_not_sent_when_the_cursor_is_on_another_row():
    text = "自由入力です"
    off_row = move_cursor(typed(SINGLE, 3, text), 1)
    ask = scan(off_row)
    assert (ask["options"][2]["role"], ask["options"][2]["draft"], ask["options"][2]["current"]) == (
        "typeSomething", text, False)
    seat = Seat({"single": SINGLE, "focused": SINGLE_FOCUSED, "off": off_row}, "single",
                {("single", "3"): "focused", ("focused", text): "off"})
    kind, detail = run(seat, {TS: {"text": text}})
    assert kind == "residue_remains" and "cursor" in detail
    assert seat.sent == ["3", text]


# M2-a: the same wording on the next tab is not answered by the first answer

def twin_seat():
    second = list(REAL["tabbed_q1"])
    second[6] = "←  ☒ テスト1  ☐ テスト2  ✔ Submit  →"
    screens = {"q1": REAL["tabbed_q1"], "q1_focused": REAL["tabbed_q1_free_row_focused"],
               "q1_typed": REAL["tabbed_q1_free_text_typed"], "q1_again": second}
    flow = {("q1", "1"): "q1_again", ("q1", "3"): "q1_focused", ("q1_focused", FREE): "q1_typed",
            ("q1_typed", "enter"): "q1_again"}
    return Seat(screens, "q1", flow)


def test_the_same_question_on_the_next_tab_gets_no_second_answer():
    seat = twin_seat()
    kind, detail = run(seat, {Q1: 1})
    assert (kind, detail) == ("prompt_changed", "the pending Ask tabs differ")
    assert seat.sent == ["1"]


def test_the_same_question_on_the_next_tab_gets_no_second_text():
    seat = twin_seat()
    kind, detail = run(seat, {Q1: {"text": FREE}})
    assert (kind, detail) == ("prompt_changed", "the pending Ask tabs differ")
    assert seat.sent == ["3", FREE, "enter"]  # nothing is typed or pressed for the second tab


# M2-b: a digit never goes into an open input field

def open_field_screen():
    lines = insert_footer(typed(SINGLE, 3, "書きかけ"))
    rules = [position for position, line in enumerate(lines) if support.SEPARATOR.match(line)]
    del lines[rules[-1]]  # no rule above Chat about this: the typed row reads as a plain choice
    return lines


def test_a_screen_that_reads_the_typed_row_as_a_choice_gets_no_digit():
    lines = open_field_screen()
    ask = scan(lines)
    assert [(o["role"], o["current"]) for o in ask["options"]][2] == ("option", True)
    assert support.ask_input_active(lines) is True
    seat = Seat({"s": lines}, "s", {})
    # The pending request already rules out the extra "option" before the digit guard.
    assert run(seat, {TS: 1})[0] == "prompt_changed"
    assert seat.sent == []


def test_input_active_reads_the_footer():
    assert support.ask_input_active(SINGLE) is False
    assert support.ask_input_active(SINGLE_FOCUSED) is True
    assert support.ask_input_active(insert_footer(SINGLE, "NORMAL")) is True
    assert support.ask_input_active([line.replace("Esc to cancel", "ctrl+g to edit in Notepad") for line in SINGLE]) is True
    assert support.ask_input_active(REAL["tabbed_q1"]) is False
    assert support.ask_input_active(["no footer here"]) is False


def test_choosing_by_digit_still_works_on_a_screen_without_an_open_field():
    seat = Seat({"single": SINGLE}, "single", {("single", "2"): "prompt"})
    assert run(seat, {TS: 2}) == ("observed_delivered", "")
    assert seat.sent == ["2"]


# L1: a question without a "Type something." row keeps the reading it has today

def test_a_question_without_a_type_something_row_reads_as_before():
    # Claude Code always draws a "Type something." row, so this is not a screen it makes.
    # Should it ever not, the row above the rule is taken for the free row (by position).
    # Fixed here, not fixed up: a change to this reading has to be a deliberate one.
    lines = [re.sub(r"^4\. Chat", "3. Chat", line) for line in SINGLE if "Type something" not in line]
    ask = scan(lines)
    assert roles(ask) == [(1, "option"), (2, "typeSomething"), (3, "chatAbout")]
    assert ask["options"][1]["draft"] == "青試験用の選択肢その 2。押さないでください"
    assert "draft" not in ask["options"][0]
    seat = Seat({"s": lines}, "s", {})
    assert run(seat, {TS: {"text": "abc"}})[0] == "prompt_changed"  # the row holds a draft: no text goes in
    assert seat.sent == []


# L2: an error after the text went in and before Enter means the text is still there

def test_a_change_between_the_check_and_enter_is_reported_as_text_left():
    text = "自由入力です"
    typed_lines = typed(SINGLE, 3, text)
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed_lines,
               "moved": move_cursor(typed_lines, 1)}
    seat = Seat(screens, "single", {("single", "3"): "focused", ("focused", text): "typed"})
    reads = []

    def on_read(current):
        if text in current.sent:
            reads.append(1)
            if len(reads) >= 2:  # the read of the check passed; the read made for Enter differs
                current.name = "moved"

    seat.on_read = on_read
    kind, detail = run(seat, {TS: {"text": text}})
    assert kind == "residue_remains" and detail.endswith("Enter was not sent")
    assert "enter" not in seat.sent and seat.sent == ["3", text]


# L3: the name of a row is not typed as an answer

@pytest.mark.parametrize("text", [
    "Type something.", "type something", "Submit", " submit. ", "Submit answers", "SUBMIT ANSWERS.",
    "Cancel", "cancel.", "Chat about this", "chat about this.",
])
def test_a_text_that_names_a_row_is_refused_before_any_key(text):
    assert support.free_text_problem(text) == "free text is the name of a row of the question"
    seat = single_seat()
    assert run(seat, {TS: {"text": text}}) == ("prompt_changed", "free text is the name of a row of the question")
    assert seat.sent == []


@pytest.mark.parametrize("text", ["Cancel it", "submit later", "Type something else", "chat", "キャンセル"])
def test_a_text_that_only_contains_such_a_word_is_fine(text):
    assert support.free_text_problem(text) is None


# L4: the text is waited for by the clock, not by a count of looks

def late_seat(text, appears_on):
    """A seat that shows the typed text from the ``appears_on``-th read after it was sent (0: never)."""
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed(SINGLE, 3, text)}
    seat = Seat(screens, "single", {("single", "3"): "focused", ("focused", text): "focused",
                                    ("typed", "enter"): "prompt"})
    seat.reads_after_text = 0

    def on_read(current):
        if text in current.sent:
            current.reads_after_text += 1
            if appears_on and current.reads_after_text >= appears_on and current.name == "focused":
                current.name = "typed"

    seat.on_read = on_read
    return seat


@pytest.mark.parametrize("length,seconds", [(1, 6), (199, 6), (200, 7), (399, 7), (400, 8), (1000, 11), (1200, 12), (5000, 12)])
def test_the_wait_for_the_text_is_six_seconds_and_a_second_per_200_characters_up_to_twelve(length, seconds):
    assert support.free_text_wait_seconds("a" * length) == seconds


def test_a_text_that_shows_only_from_the_fourth_look_is_still_sent():
    text = FREE
    seat = late_seat(text, appears_on=4)  # the old five looks would have been enough; three were not
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    assert seat.sent == ["3", text, "enter"]


def test_a_text_that_shows_after_many_looks_is_still_sent_but_a_count_ends_the_wait():
    text = "a" * 50
    seat = late_seat(text, appears_on=40)
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    seat = late_seat(text, appears_on=0)
    kind, detail = run(seat, {TS: {"text": text}})
    assert kind == "residue_remains" and "Enter was not sent" in detail
    assert "enter" not in seat.sent and seat.sent == ["3", text]
    # 60 looks at most (a sleep that takes no time cannot end the wait by the clock).
    assert seat.reads_after_text == support.FREE_TEXT_MAX_PASSES == 60


def test_a_text_that_never_shows_is_given_up_on_after_the_time_and_no_enter(monkeypatch):
    text = "a" * 50
    seat = late_seat(text, appears_on=0)
    clock = [1000.0]
    slept = []

    def sleep(seconds):
        slept.append(seconds)
        clock[0] += seconds

    monkeypatch.setattr(support.time, "monotonic", lambda: clock[0])
    bridge = BRIDGE.Bridge(seat.request, sleep=sleep)
    with pytest.raises(BRIDGE.BridgeError) as stopped:
        bridge.answer_ask("pty-1", {TS: {"text": text}}, expected_target=fixture_target(seat))
    assert stopped.value.kind == "residue_remains"
    waited = sum(slept)
    assert 6.0 <= waited <= 6.5  # the 6 s of a short text, in steps of poll_seconds
    assert 30 <= seat.reads_after_text <= 33
    assert "enter" not in seat.sent


def late_focus_seat(appears_on):
    text = "自由入力です"
    screens = {"single": SINGLE, "focused": SINGLE_FOCUSED, "typed": typed(SINGLE, 3, text)}
    seat = Seat(screens, "single", {("single", "3"): "single", ("focused", text): "typed",
                                    ("typed", "enter"): "prompt"})
    seat.reads_after_digit = 0

    def on_read(current):
        if "3" in current.sent:
            current.reads_after_digit += 1
            if appears_on and current.reads_after_digit >= appears_on and current.name == "single":
                current.name = "focused"

    seat.on_read = on_read
    return seat, text


def test_a_cursor_that_reaches_the_free_row_after_a_few_looks_is_waited_for():
    seat, text = late_focus_seat(appears_on=9)  # the ordinary five looks would not reach it
    assert run(seat, {TS: {"text": text}}) == ("observed_delivered", "")
    assert seat.sent == ["3", text, "enter"]


def test_a_cursor_that_never_reaches_the_free_row_stops_before_any_text():
    seat, text = late_focus_seat(appears_on=0)
    kind, detail = run(seat, {TS: {"text": text}})
    assert kind == "verification_unavailable" and "free-text row focus" in detail
    assert seat.sent == ["3"]
    assert seat.reads_after_digit <= support.FREE_TEXT_MAX_PASSES + 3


def test_the_focus_wait_is_three_seconds_by_the_clock(monkeypatch):
    seat, text = late_focus_seat(appears_on=0)
    clock = [50.0]
    slept = []
    monkeypatch.setattr(support.time, "monotonic", lambda: clock[0])
    bridge = BRIDGE.Bridge(seat.request, sleep=lambda seconds: (slept.append(seconds), clock.__setitem__(0, clock[0] + seconds)))
    with pytest.raises(BRIDGE.BridgeError):
        bridge.answer_ask("pty-1", {TS: {"text": text}}, expected_target=fixture_target(seat))
    assert 3.0 <= sum(slept) <= 3.5


def test_the_other_waits_are_still_counted_not_timed():
    # A choice by digit looks DEFAULT_OBSERVATIONS times and no more.
    seat = Seat({"single": LEGACY["single"]}, "single", {("single", "2"): "single"})
    kind, _ = run(seat, {"Pick a fruit": 2}, observations=3)
    assert kind == "verification_unavailable" and seat.sent == ["2"]


def test_the_waits_of_one_answer_fit_the_servers_thirty_seconds():
    # focus 3 s + text 12 s + the check after Enter (5 looks x 0.2 s = 1 s) = 16 s of waiting;
    # ASK_ANSWER_TIMEOUT_SECONDS is 30 in server.py, which leaves the reads their 14 s.
    waits = (support.FREE_TEXT_FOCUS_SECONDS + support.FREE_TEXT_WAIT_MAX_SECONDS
             + support.DEFAULT_OBSERVATIONS * support.DEFAULT_POLL_SECONDS)
    assert waits == 16.0 and waits + 10 <= 30


# L6: the newer review is submitted only when it lists every question

def test_a_review_that_lists_fewer_answers_than_tabs_is_not_submitted():
    lines = [line for line in REAL["tabbed_review_with_free_text"]
             if "2 問目" not in line and not line.startswith("→ 丙")]
    ask = scan(lines)
    assert ask["kind"] == "review" and list(ask["review_answers"]) == [Q1] and len(ask["tabs"]) == 2
    seat = Seat({"review": lines}, "review", {})
    assert run(seat, {Q1: FREE}) == ("prompt_changed", "the review shows fewer answers than questions")
    assert seat.sent == []


def test_a_review_that_lists_every_question_is_still_submitted():
    seat = Seat({"review": REAL["tabbed_review_with_free_text"]}, "review", {("review", "1"): "prompt"})
    assert run(seat, {Q1: FREE, Q2: "丙"}) == ("observed_delivered", "")
