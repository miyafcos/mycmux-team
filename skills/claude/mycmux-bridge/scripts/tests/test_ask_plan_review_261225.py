"""Claude Code 2.1.358: a question in plan mode, and the review that comes up when nothing was ticked."""
import pytest

from test_ask_free_text import Seat, run, support

RULE = "─" * 128
PLAN = "Planning: /Users/someone/.claude/plans/1-magical-torvalds.md"
QUESTION, TEXT = "どの並びで出しますか？", "数学を先頭にする"
SELECT = "↑/↓ to navigate · enter to select · esc to cancel"
WRITE = "↑/↓ to navigate · enter to submit · ctrl+g to edit in Vim · esc to cancel"
CHOICES = ["1. 国語・数学・英語", "今の集計表と同じ並びです。", "2. 英語・数学・国語", "北斗学院の成績票と同じ並びです。"]


def question(cursor, last="Type something else", footer=SELECT):
    rows = [*CHOICES, f"3. {last}"]
    return [f"❯ {row}" if row.startswith(f"{cursor}. ") else row for row in rows] + [footer]


def planned(*args, above=(PLAN,)):
    return ["● 計画を立てます。", RULE, *above, "Ask · 列の並び", QUESTION, *question(*args)]


REVIEW = [RULE, "Ask · 足す列", "足す列:  Not answered", "❯ 1. Submit answers", "2. Cancel",
          "↑/↓ to navigate · ← to go back · enter to select · esc to cancel"]


def test_a_question_in_plan_mode_reads_like_any_other():
    ask = support.scan_ask_question(planned(1), _evidence=True)
    assert ask == support.scan_ask_question(planned(1, above=()), _evidence=True)
    assert (ask["header"], ask["question"]) == ("列の並び", QUESTION)
    assert support.frame_start(planned(1), ask) == 1
    assert support.ask_frame(planned(1)) == 3


@pytest.mark.parametrize("answer,keys", [(2, ["2"]), ({"text": TEXT}, ["3", TEXT, "enter"])])
def test_a_question_in_plan_mode_is_answered(answer, keys):
    screens = {"ask": planned(1), "free": planned(3, "Type something else", WRITE), "typed": planned(3, TEXT, WRITE)}
    seat = Seat(screens, "ask", {("ask", "2"): "prompt", ("ask", "3"): "free",
                                 ("free", TEXT): "typed", ("typed", "enter"): "prompt"})
    # Nothing but the frame may stand above a question that no pending request backs.
    seat.screens = {name: rows[1:] if rows[1:2] == [RULE] else rows for name, rows in seat.screens.items()}
    assert run(seat, {QUESTION: answer}, bound=False) == ("observed_delivered", "")
    assert seat.sent == keys


@pytest.mark.parametrize("above", [
    ("Planning:",), (PLAN, PLAN), (PLAN, "docs/plan.md"), ("docs/plan.md",), ("Planning the next step",)])
def test_only_one_row_with_the_file_of_the_plan_may_stand_above_the_heading(above):
    assert support.scan_ask_question(planned(1, above=above)) is None


def test_the_file_of_a_plan_without_a_question_is_no_question():
    rows = [RULE, PLAN, "❯ ", RULE, "⏸ plan mode on (shift+tab to cycle)"]
    assert support.ask_frame(rows) is None and support.scan_ask_question(rows) is None


def test_the_review_with_nothing_ticked_is_shown_and_never_sent():
    ask = support.scan_ask_question(REVIEW, _evidence=True)
    assert (ask["kind"], ask["unanswered"], ask["tabs"]) == ("review", True, [])
    assert ask["review_answers"] == {"足す列": "Not answered"}
    assert [option["role"] for option in ask["options"]] == ["submit", "cancel"]
    seat = Seat({"review": REVIEW}, "review", {})
    assert run(seat, {"Review your answers": [1]}, bound=False) == ("prompt_changed", "a review answer may be missing")
    assert seat.sent == []


@pytest.mark.parametrize("rows", [
    [row.replace("← to go back · ", "") for row in REVIEW],
    [row.replace("足す列:  ", "列:  ") for row in REVIEW],
    [*REVIEW, "Some unrelated output"],
    # The row that goes back belongs to the review alone.
    [RULE, "Ask · 列の並び", QUESTION, *question(1)[:-1], REVIEW[-1]],
])
def test_a_review_that_is_not_whole_is_not_read(rows):
    assert support.scan_ask_question(rows) is None
