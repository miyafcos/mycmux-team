from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
from tempfile import NamedTemporaryFile
import time
import unicodedata
from typing import Any, Callable, Sequence

DEFAULT_OBSERVATIONS = 5
DEFAULT_POLL_SECONDS = 0.2
AGENT_KINDS = ("claude", "codex", "claude-codex", "grok", "agy", "hermes", "omp", "cursor", "shell")
# CLIs mycmux keeps no agent kind for: only the live or displayed kind names them.
DISPLAY_ONLY_KINDS = {"antigravity": "agy", "agy": "agy", "hermes": "hermes", "omp": "omp", "cursor": "cursor"}
RESULT_KINDS = {
    "observed_delivered",
    "stale_target",
    "prompt_changed",
    "draft_not_observed",
    "residue_remains",
    "screen_changed_ambiguously",
    "verification_unavailable",
    "write_failed",
}


class BridgeError(RuntimeError):
    """A fail-closed bridge error with a stable result classification."""

    def __init__(self, kind: str, message: str, *, advanced_fingerprint: str | None = None):
        super().__init__(message)
        self.kind = kind
        self.ask_stage = "none"
        self.advanced_fingerprint = advanced_fingerprint
        self.advanced_input_revision = None
        self.next_question = False


class BridgeBase:
    def __init__(
        self,
        request: Callable[[str, dict[str, Any]], Any],
        *,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
        observations: int = DEFAULT_OBSERVATIONS,
        poll_seconds: float = DEFAULT_POLL_SECONDS,
    ) -> None:
        self.request = request
        self.sleep = sleep
        self.clock = clock
        self.observations = max(1, observations)
        self.poll_seconds = max(0.0, poll_seconds)
        self._ask_input_revisions: dict[str, int] = {}
        self._ask_stages: dict[str, str] = {}
        self._ask_targets: dict[str, dict[str, Any]] = {}
        self._ask_successors: set[str] = set()
        self._ask_before_submit: dict[str, list[str]] = {}
        self.review_directory: Path | None = None
        self._review_choices: dict[str, dict[str, Any]] = {}

    def _review_record_path(self, session_id: str) -> Path | None:
        if self.review_directory is None:
            return None
        name = hashlib.sha256(session_id.encode("utf-8")).hexdigest()
        return self.review_directory / (name + ".json")

    @staticmethod
    def _question_identity(state: dict[str, Any]) -> tuple[int, str | None]:
        view = state.get("view") or {}
        epoch = view.get("session_epoch")
        attention = view.get("attention") or {}
        question_id = attention.get("attention_id")
        if (type(epoch) is not int or epoch < 0 or "attention_id" not in attention
                or (question_id is not None and (type(question_id) is not str or not question_id))
                or (question_id is None and attention.get("kind") != "none")):
            raise BridgeError("prompt_changed", "AskUserQuestion identity is unavailable")
        return epoch, question_id

    def _ensure_ask_evidence(self, session_id, state, identity):
        if self._question_identity(state) != identity:
            raise BridgeError("prompt_changed", "AskUserQuestion identity changed before review")
        self._ensure_input_revision(state, self._ask_input_revision(session_id))

    def _review_anchor(self, state: dict[str, Any], ask: dict[str, Any]) -> list[Any] | None:
        epoch, question_id = self._question_identity(state)
        if question_id is None:
            return None
        # Reopening the same rows without the original binding must not change
        # the anchor. Keep the private row boundaries in addition to the public hash.
        return [epoch, self._input_revision(state), question_id,
                ask_fingerprint([ask.get("_public_hash"), ask.get("review_answer_rows")])]

    def _resume_review_choices(self, session_id, tab_id, state, ask):
        anchor = self._review_anchor(state, ask)
        if anchor is None:
            return {}
        record = self._review_choices.get(session_id)
        path = self._review_record_path(session_id)
        if path is not None:
            try:
                with path.open("rb") as stream:
                    raw = stream.read(32_769)
                record = json.loads(raw) if len(raw) <= 32_768 else None
            except FileNotFoundError:
                pass
            except (OSError, ValueError, RecursionError):
                return {}
        if (not isinstance(record, dict) or record.get("tab_id") != tab_id
                or record.get("session_id") != session_id):
            return {}
        stored_anchor = record.get("anchor")
        if (type(stored_anchor) is not list or len(stored_anchor) != len(anchor)
                or any(type(saved) is not type(current) or saved != current
                       for saved, current in zip(stored_anchor, anchor))):
            return {}
        choices = record.get("choices")
        if type(choices) is not dict or not all(
            type(question) is str and question and review_choice_fields(entry) is not None
            for question, entry in choices.items()
        ):
            return {}
        return dict(choices)

    def _remember_review_choices(self, session_id, tab_id, state, ask, choices):
        anchor = self._review_anchor(state, ask)
        if anchor is None:
            return
        record = {
            "tab_id": tab_id,
            "session_id": session_id,
            "anchor": anchor,
            "choices": dict(choices),
        }
        self._review_choices[session_id] = record
        path = self._review_record_path(session_id)
        if path is None:
            return
        data = json.dumps(record, ensure_ascii=True).encode("utf-8")
        if len(data) > 32_768:
            return
        try:
            path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
                stream.write(data)
            os.replace(stream.name, path)
        except OSError:
            # A later call without matching evidence cannot submit arrays.
            pass

    def answer_ask(self, session_id: str, answers: dict[str, Any], *,
                   expected_fingerprint: str | None = None,
                   expected_target: dict[str, Any] | None = None) -> dict[str, Any]:
        self._ask_stages[session_id] = "none"
        try:
            if expected_target is not None:
                if not valid_ask_target(expected_target):
                    raise BridgeError("prompt_changed", "invalid displayed Ask target")
                self._ask_targets[session_id] = expected_target
            result = self._answer_ask(session_id, answers, expected_fingerprint)
            if session_id in self._ask_successors:
                result["next_question"] = True
            return {**result, "ask_stage": self._ask_stages[session_id]}
        except BridgeError as exc:
            exc.ask_stage = self._ask_stages[session_id]
            exc.next_question = session_id in self._ask_successors
            if exc.advanced_fingerprint and exc.ask_stage == "next":
                exc.advanced_input_revision = self._ask_input_revisions.get(session_id)
            if exc.ask_stage == "submit" and exc.kind in {"stale_target", "prompt_changed"}:
                exc.kind = "verification_unavailable"
            raise
        finally:
            self._ask_targets.pop(session_id, None)
            self._ask_successors.discard(session_id)
            self._ask_stages.pop(session_id, None)
            self._ask_input_revisions.pop(session_id, None)
            self._ask_before_submit.pop(session_id, None)

    def _answer_ask(self, session_id, answers, expected_fingerprint):
        tab_id = self._exact_registry_entry(session_id)["tab_id"]
        if not isinstance(answers, dict) or not answers:
            raise BridgeError("prompt_changed", "answers must be a non-empty JSON object")
        answered: dict[str, Any] = {}
        state, _, ask = self._observe_ask(session_id)
        if expected_fingerprint is not None and expected_fingerprint != ask["_public_hash"]:
            raise BridgeError("prompt_changed", "the displayed question changed before the first key")
        target = self._ask_targets.get(session_id)
        if target and (target["tab_id"] != tab_id
                       or (target["epoch"], target["attention_id"]) != self._question_identity(state)
                       or target["input_revision"] != self._input_revision(state)):
            raise BridgeError("prompt_changed", "the displayed Ask target changed before the first key")
        if ask["kind"] == "single" and len(answers) != 1:
            raise BridgeError("prompt_changed", "a single question requires exactly one answer")
        # Bind once, including across single-choice and preview transitions.
        evidence_identity = self._question_identity(state)
        background = evidence_identity[1] is None
        if background:
            if ask["kind"] == "tabbed" and len(answers) != 1:
                raise BridgeError("prompt_changed", "answer one background tab at a time")
            if ask["options"][cursor_position(ask)]["role"] == "typeSomething":
                raise BridgeError("prompt_changed", "a background editor already has focus")
        # On a current background terminal text (including a digit) can be
        # rejected as a pending message. Choose the measured keys up front.
        use_keys = background and bool(ask.get("_modern"))
        headers = {} if ask["kind"] == "tabbed" and ask.get("_modern") else None
        previous_tab = None
        self._ask_input_revisions[session_id] = self._input_revision(state)
        observed_choices = (
            self._resume_review_choices(session_id, tab_id, state, ask) if ask["kind"] == "review" else {}
        )
        typed_answers: dict[str, str] = {}
        steps = 0
        max_steps = max(8, len(answers) * 12)
        while steps < max_steps:
            self._ensure_ask_evidence(session_id, state, evidence_identity)
            advanced = None
            if previous_tab is not None:
                question, before, position = previous_tab
                if ask["kind"] == "tabbed" and ask["question"] == before["question"]:
                    raise BridgeError("prompt_changed", f"no answer supplied for on-screen question: {ask['question']}")
                label = verified_tab_transition(before, position, ask)
                if headers is not None:
                    headers[question] = label
                if ask["kind"] == "review" and observed_choices:
                    choices = ({headers[q]: value for q, value in observed_choices.items()}
                               if headers is not None else observed_choices)
                    self._remember_review_choices(session_id, tab_id, state, ask, choices)
                if len(answers) == 1:
                    if ask["kind"] == "tabbed" or review_has_answer(
                        ask, label if headers is not None else question, question, answered[question],
                        observed_choices, typed_answers,
                    ):
                        advanced = ask["_public_hash"]
            prompt_hash = ask_fingerprint(ask)
            if ask["kind"] == "review":
                expected = answers if steps == 0 else answered
                if not review_matches_answers(
                    ask, expected, answers, observed_choices, typed_answers=typed_answers, headers=headers,
                ):
                    raise BridgeError("prompt_changed", "review answers do not match the requested answers",
                                      advanced_fingerprint=advanced)
                if (any(option.get("role") == "cancel" for option in ask["options"])
                        and len(ask["review_answers"]) != len(ask.get("tabs") or [])):
                    raise BridgeError("prompt_changed", "the review shows fewer answers than questions")
                submit_rows = [
                    option["index"] for option in ask["options"]
                    if option.get("role") == "submit" and type(option.get("index")) is int
                    and 1 <= option["index"] <= 9
                ]
                if len(submit_rows) != 1:
                    raise BridgeError("prompt_changed", "review screen has no single Submit row")
                receipt = ask["review_answers"]
                if headers is not None:
                    receipt = {q: receipt[h] for q, h in headers.items()}
                elif ask.get("_modern") and target and target.get("questions"):
                    receipt = {q["question"]: receipt[q["header"]] for q in target["questions"]}
                if use_keys:
                    if not option_by_index(ask, submit_rows[0])["current"]:
                        raise BridgeError("prompt_changed", "the background review cursor is not on Submit")
                    self._send_ask_key(session_id, "enter", state, prompt_hash,
                                       expected_tab_id=tab_id, stage="submit")
                else:
                    self._send_ask_digit(session_id, str(submit_rows[0]), state, prompt_hash,
                                         expected_tab_id=tab_id, stage="submit")
                self._await_delivery(session_id, state, receipt,
                                     header_review=not steps and bool(ask.get("_modern"))
                                     and not (target and target.get("questions")))
                return self._result("observed_delivered", session_id, "AskUserQuestion submitted")

            screen_question = ask["question"]
            question = match_question(list(answers), screen_question, ask.get("_question_rows"))
            if question is None or question in answered:
                raise BridgeError("prompt_changed", f"no answer supplied for on-screen question: {screen_question}",
                                  advanced_fingerprint=advanced)
            single = ask["kind"] == "single"
            stage = "submit" if single else "next"
            tab_index = None
            if not single:
                position = tab_position(ask)
                previous_tab = question, ask, position
                if headers is not None:
                    tab_index = position
            answer = answers[question]
            if isinstance(answer, dict):
                if background:
                    raise BridgeError("prompt_changed", "a question ID is required for free text")
                text = self._free_text_of(ask, answer)
                state, ask = self._answer_free_text(session_id, ask, state, text, evidence_identity)
                answered[question] = {"text": text}
                typed_answers[question] = text
            elif ask["multi_select"]:
                choices = answer if isinstance(answer, list) else [answer]
                selected = self._validate_choices(ask, choices)
                desired = set(selected)
                current = ask
                toggle_indices = [
                    option["index"] for option in current["options"]
                    if option["role"] == "option" and bool(option.get("checked")) != (option["index"] in desired)
                ]
                if not use_keys:
                    toggle_indices.sort(key=lambda index: index in desired)
                for index in toggle_indices:
                    if use_keys:
                        state, current = self._move_ask_cursor(
                            session_id, current, state, evidence_identity, index - 1, tab_index)
                    current_hash = ask_fingerprint(current)
                    if use_keys:
                        self._send_ask_key(session_id, "space", state, current_hash)
                    else:
                        self._send_ask_digit(session_id, str(index), state, current_hash)
                    before_toggle = current
                    state, _, current = self._await_ask_change(
                        session_id, current_hash, "multiSelect toggle", evidence_identity=evidence_identity)
                    if (not same_multi_question(before_toggle, current, toggled=index, tab_index=tab_index)
                            or option_by_index(current, index).get("checked") != (index in desired)):
                        raise BridgeError("verification_unavailable", "multiSelect toggle was not observed")
                    steps += 1
                checked = {o["index"] for o in current["options"] if o["role"] == "option" and o.get("checked")}
                if checked != desired:
                    raise BridgeError("prompt_changed", "multiSelect choices do not match the request")
                labels = [option_by_index(current, i)["label"] for i in sorted(desired)]
                answered[question] = labels
                options = [option["label"] for option in current["options"] if option["role"] == "option"]
                state, ask = self._move_to_submit_and_enter(session_id, current, state, evidence_identity, tab_index)
                observed_choices[question] = {"options": options, "selected": labels}
            else:
                choice = self._validate_choices(ask, [answer])[0]
                answered[question] = option_by_index(ask, choice)["label"]
                if use_keys:
                    state, current = self._move_ask_cursor(
                        session_id, ask, state, evidence_identity, choice - 1, tab_index)
                    prompt_hash = ask_fingerprint(current)
                    self._send_ask_key(session_id, "enter", state, prompt_hash, stage=stage)
                elif ask.get("layout") == "preview":
                    current = ask
                    if not option_by_index(current, choice)["current"]:
                        self._send_ask_digit(session_id, str(choice), state, prompt_hash)
                        steps += 1
                        state, _, current = self._await_ask_change(
                            session_id, prompt_hash, "preview cursor movement", evidence_identity=evidence_identity)
                        if (not same_question_except_focus(ask, current)
                                or not option_by_index(current, choice)["current"]):
                            raise BridgeError("verification_unavailable", "preview cursor movement was not observed")
                    prompt_hash = ask_fingerprint(current)
                    self._send_ask_key(session_id, "enter", state, prompt_hash, stage=stage)
                else:
                    self._send_ask_digit(session_id, str(choice), state, prompt_hash, stage=stage)
                if single:
                    self._await_delivery(session_id, state, {ask.get("_bound_question", screen_question): answered[question]})
                    ask = None
                else:
                    state, _, ask = self._await_ask_change(
                        session_id, prompt_hash, "single-choice response", evidence_identity=evidence_identity)
            steps += 1
            if ask is None:
                return self._result("observed_delivered", session_id, "single AskUserQuestion resolved")
        raise BridgeError("verification_unavailable", "AskUserQuestion sequence exceeded the safety bound")

    @staticmethod
    def _free_text_of(ask: dict[str, Any], answer: dict[str, Any]) -> str:
        """The text of a ``{"text": ...}`` answer, once the question can take it."""
        if set(answer) != {"text"}:
            raise BridgeError("prompt_changed", 'a free-text answer must be {"text": ...}')
        problem = free_text_problem(answer["text"])
        if problem is not None:
            raise BridgeError("prompt_changed", problem)
        row = free_text_row(ask)
        if row is None:
            raise BridgeError("prompt_changed", "this question does not take free text")
        text = answer["text"].strip()
        # This exact text was a valid answer on the older screen.
        if row["label"] == ASK_PLACEHOLDER and normalized_answer(text).strip().lower() == ASK_PLACEHOLDER.lower():
            raise BridgeError("prompt_changed", "free text is the name of a row of the question")
        return text

    def _answer_free_text(
        self,
        session_id: str,
        ask: dict[str, Any],
        state: dict[str, Any],
        text: str,
        evidence_identity: tuple[int, str | None],
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        """Type ``text`` into the free-input row and press Enter; the screen after it.

        Nothing is typed unless the cursor is on that row with no draft in it,
        and Enter goes only after the row is seen to hold exactly the text.
        """
        row = free_text_row(ask)
        if row is None:
            raise BridgeError("prompt_changed", "this question does not take free text")
        index = row["index"]
        kind = ask["kind"]
        initial = ask
        prompt_hash = ask_fingerprint(ask)
        # Before any key: a text that pushes the question off the top of the
        # screen cannot be read back, so it would be typed and left in the field.
        _, seen, checked = self._observe_ask(session_id)
        if ask_fingerprint(checked) != prompt_hash:
            raise BridgeError("prompt_changed", "the question changed before the text was typed")
        if not free_text_fits(seen, index, text):
            raise BridgeError("prompt_changed", FREE_TEXT_TOO_LONG)
        if row["current"]:
            if ask_vim_mode(seen) not in (None, "INSERT"):
                raise BridgeError("prompt_changed", FREE_TEXT_VIM)
            # A draft equal to the placeholder looks like an empty editor.
            raise BridgeError("prompt_changed", "the free-text editor was already open")
        self._send_ask_digit(session_id, str(index), state, prompt_hash)
        state, _, ask = self._await_ask_change(
            session_id, prompt_hash, "free-text row focus",
            seconds=FREE_TEXT_FOCUS_SECONDS, evidence_identity=evidence_identity)
        focused = free_text_row(ask)
        if not same_question_except_focus(initial, ask) or focused is None or focused["index"] != index:
            raise BridgeError("prompt_changed", "the question changed while the free-text row was focused")
        if not focused["current"]:
            raise BridgeError("verification_unavailable", "free-text row focus was not observed")
        prompt_hash = ask_fingerprint(ask)
        state, screen, observed = self._observe_ask(session_id)
        if ask_fingerprint(observed) != prompt_hash:
            raise BridgeError("prompt_changed", "the question changed before the text was typed")
        mode = ask_vim_mode(screen)
        if mode not in (None, "INSERT"):
            raise BridgeError("prompt_changed", FREE_TEXT_VIM)
        self._ensure_ask_evidence(session_id, state, evidence_identity)
        self._send_ask_text(session_id, text, state, prompt_hash)
        # From here the text is in the field: whatever stops us before Enter
        # leaves it there, and is reported as such.
        # Enter goes only on a match, so waiting longer costs time and nothing else: by the
        # clock (a loaded PC shows the text late), longer for a longer text, and by a count
        # as well so that a no-op sleep ends.
        deadline = time.monotonic() + free_text_wait_seconds(text)
        for _ in range(FREE_TEXT_MAX_PASSES):
            if time.monotonic() > deadline:
                break
            try:
                observed_state, _, observed = self._observe_ask(session_id)
            except BridgeError:
                self.sleep(self.poll_seconds)
                continue
            rows = [option for option in observed["options"]
                    if option.get("role") == "typeSomething" and option.get("index") == index]
            if not same_question_except_focus(initial, observed, free_index=index) or len(rows) != 1:
                raise BridgeError(
                    "residue_remains", "the question changed after the text was typed; Enter was not sent")
            try:
                self._ensure_ask_evidence(session_id, observed_state, evidence_identity)
            except BridgeError as exc:
                raise BridgeError("residue_remains", f"{exc}; Enter was not sent") from exc
            draft_rows = rows[0].get("draft_rows")
            if draft_rows and wrapped_text_matches(draft_rows, text, verified_input=evidence_identity[1] is not None):
                if rows[0].get("current") is not True:
                    raise BridgeError(
                        "residue_remains", "the cursor left the free-input row; Enter was not sent")
                typed_hash = ask_fingerprint(observed)
                try:
                    self._send_ask_key(session_id, "enter", observed_state, typed_hash,
                                       stage="submit" if kind == "single" else "next")
                except BridgeError as exc:
                    if exc.kind in {"prompt_changed", "stale_target"}:
                        raise BridgeError("residue_remains", f"{exc}; Enter was not sent") from exc
                    raise
                if kind == "single":
                    return self._await_delivery(session_id, observed_state, {initial.get("_bound_question", initial["question"]): text}), None
                after_state, _, after = self._await_ask_change(
                    session_id, typed_hash, "free-text submission", evidence_identity=evidence_identity)
                return after_state, after
            self.sleep(self.poll_seconds)
        raise BridgeError(
            "residue_remains", "the typed text was not seen in the free-input row; Enter was not sent")

    def _send_ask_text(
        self,
        session_id: str,
        text: str,
        state: dict[str, Any],
        expected_prompt_hash: str,
    ) -> None:
        """Type into the free-input row the cursor is on (the digit sender refuses that row)."""
        latest_state, lines, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before text response")
        row = free_text_row(latest_ask)
        if row is None or row.get("current") is not True:
            raise BridgeError("prompt_changed", "cursor is not on the free-text row")
        if ask_vim_mode(lines) not in (None, "INSERT"):
            raise BridgeError("prompt_changed", FREE_TEXT_VIM)
        # Focusing the row does not pin the terminal height.
        if not free_text_fits(lines, row["index"], text):
            raise BridgeError("prompt_changed", FREE_TEXT_TOO_LONG)
        self._write_ask(session_id, latest_state, lines, expected_prompt_hash, text=text)

    def _move_ask_cursor(self, session_id, current, state, identity, target, tab_index):
        """Move within one ordered menu, verifying the cursor and all rows at every step."""
        position = cursor_position(current)
        if not 0 <= target < len(current["options"]):
            raise BridgeError("prompt_changed", "AskUserQuestion cursor target is not a row")
        step = 1 if target > position else -1
        for _ in range(abs(target - position)):
            current_hash = ask_fingerprint(current)
            self._send_ask_key(session_id, "down" if step > 0 else "up", state, current_hash)
            state, _, advanced = self._await_ask_change(
                session_id, current_hash, "cursor movement", evidence_identity=identity)
            position += step
            same = (same_multi_question(current, advanced, tab_index=tab_index)
                    if current["multi_select"] else same_question_except_focus(current, advanced))
            if not same or cursor_position(advanced) != position:
                raise BridgeError("verification_unavailable", "AskUserQuestion cursor movement was not observed")
            current = advanced
        return state, current

    def _move_to_submit_and_enter(
        self,
        session_id: str,
        ask: dict[str, Any],
        state: dict[str, Any],
        evidence_identity: tuple[int, str | None],
        tab_index: int | None,
    ) -> tuple[dict[str, Any], dict[str, Any] | None]:
        options = ask["options"]
        if not tab_checks_match(ask, tab_index):
            raise BridgeError("prompt_changed", "checkboxes disagree with the tab tick")
        submit_positions = [index for index, option in enumerate(options) if option["role"] == "submit"]
        if len(submit_positions) != 1 or submit_positions[0] < cursor_position(ask):
            raise BridgeError("prompt_changed", "multiSelect cursor or Submit row is ambiguous")
        state, current = self._move_ask_cursor(
            session_id, ask, state, evidence_identity, submit_positions[0], tab_index)
        button = current["options"][cursor_position(current)]
        if button["role"] != "submit" or button["index"] is not None or not tab_checks_match(current, tab_index):
            raise BridgeError("prompt_changed", "multiSelect cursor is not on Submit")
        # In 2.1.346 a lone multi-select submits directly. Next in a tab
        # advances to another question or to the list of answers.
        direct = ask["kind"] == "single" and any(
            o["role"] == "typeSomething" and o["label"] == ASK_PLACEHOLDER for o in options
        )
        current_hash = ask_fingerprint(current)
        self._send_ask_key(session_id, "enter", state, current_hash, stage="submit" if direct else "next")
        if direct:
            labels = [o["label"] for o in options if o["role"] == "option" and o.get("checked")]
            return self._await_delivery(session_id, state, {
                ask.get("_bound_question", ask["question"]): ", ".join(labels)}), None
        state, _, review = self._await_ask_change(
            session_id, current_hash, "multiSelect review", evidence_identity=evidence_identity)
        if review is None or not (review["kind"] == "review"
                                  or button["label"] == "Next" and review["kind"] == "tabbed"):
            raise BridgeError("verification_unavailable", "multiSelect review screen was not observed")
        # The screen read and canonical state are separate observations.
        state = self._status_entry(session_id)
        self._ensure_ask_evidence(session_id, state, evidence_identity)
        return state, review
    def _await_delivery(self, session_id, before_state, expected, *, header_review=False):
        """Require positive evidence after the final write, still present at the last read."""
        before = self._ask_before_submit[session_id]
        revision = self._ask_input_revision(session_id)
        previous = None
        previous_id = before_state["view"]["attention"]["attention_id"]
        for attempt in range(self.observations + 1):
            if attempt:
                self.sleep(self.poll_seconds)
            try:
                state = self._status_entry(session_id)
                lines = self.read(session_id)["lines"]
            except BridgeError:
                previous = None
                continue
            self._ensure_same_session(before_state, state)
            attention = state["view"]["attention"]
            kind = attention.get("kind")
            if kind not in {"none", "input"}:
                raise BridgeError("verification_unavailable", "unexpected attention after submission")
            self._ensure_sendable(state, kind)
            _, current_id = self._question_identity(state)
            observed_revision = self._input_revision(state)
            if observed_revision > revision:
                raise BridgeError("verification_unavailable", "another input followed submission")
            successor = None
            if kind == "input" and current_id and current_id != previous_id:
                following = scan_ask_question(lines, _evidence=True)
                start = frame_start(lines, following) if following else None
                if start is not None:
                    successor = (current_id, ask_fingerprint(following))
                    lines = lines[:start]
            target = self._ask_targets.get(session_id, {})
            result = None
            if target.get("tool_id"):
                record = read_ask_transcript(target["transcript"], target["tool_id"], expected)
                result = record.get("result")
                if result in ("error", "different"):
                    raise BridgeError("verification_unavailable", "the Ask result did not confirm these answers")
                if result is None and not same_pending_ask(target, record):
                    previous = None
                    continue
            evidence = observed_revision == revision and (
                result == "matched" or delivery_evidence(
                    before, lines, expected, resolved=kind == "none" and current_id is None,
                    header_review=header_review, successor=successor is not None,
                    background=previous_id is None))
            observation = (successor, evidence)
            if attempt == self.observations and previous == observation:
                if successor:
                    self._ask_successors.add(session_id)
                if evidence:
                    return state
            previous = observation
        raise BridgeError("verification_unavailable", "the final AskUserQuestion response was not verified")

    def _await_ask_change(
        self,
        session_id: str,
        previous_hash: str,
        action: str,
        *,
        evidence_identity: tuple[int, str | None],
        seconds: float | None = None,
    ) -> tuple[dict[str, Any], list[str], dict[str, Any]]:
        passes = FREE_TEXT_MAX_PASSES if seconds is not None else self.observations
        deadline = time.monotonic() + seconds if seconds is not None else None
        for _ in range(passes):
            if deadline is not None and time.monotonic() > deadline:
                break
            try:
                observed = self._observe_ask(session_id)
            except BridgeError as exc:
                if exc.kind == "prompt_changed":
                    raise
                self._ensure_ask_evidence(session_id, self._status_entry(session_id), evidence_identity)
            else:
                self._ensure_ask_evidence(session_id, observed[0], evidence_identity)
                if ask_fingerprint(observed[2]) != previous_hash:
                    return observed
            self.sleep(self.poll_seconds)
        raise BridgeError("verification_unavailable", f"{action} did not advance")

    def _write_ask(self, session_id, state, lines, prompt_hash, *, text="", key=None, stage="editing"):
        revision = self._ask_input_revision(session_id)
        previous = self._ask_stages[session_id]
        for attempt in range(self.observations):
            if attempt:
                # Refused before anything was written: the state was reported again
                # after it was read, as it is after each key redraws the screen.
                # The question, its ID and our own input revision are what count.
                self.sleep(self.poll_seconds)
                fresh, lines, ask = self._observe_ask(session_id)
                self._ensure_same_target(state, fresh)
                if ask_fingerprint(ask) != prompt_hash:
                    raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before response")
                # A pane made smaller in the meantime may no longer show a long answer.
                row = free_text_row(ask) if len(text) > 1 else None
                if row is not None and not free_text_fits(lines, row["index"], text):
                    raise BridgeError("prompt_changed", FREE_TEXT_TOO_LONG)
                state = fresh
            self._ensure_input_revision(state, revision)
            args = self._send_args(session_id, state=state, text=text, key=key,
                                   require_attention=state["view"]["attention"]["kind"] != "none",
                                   expected_input_revision=revision)
            target = self._ask_targets.get(session_id)
            if target and self._exact_registry_entry(session_id)["tab_id"] != target["tab_id"]:
                raise BridgeError("stale_target", "the displayed Ask tab changed")
            if target and target.get("transcript"):
                if not same_pending_ask(target, read_ask_transcript(target["transcript"])):
                    raise BridgeError("prompt_changed", "the pending Ask changed before writing")
            self._ask_stages[session_id] = "unknown"
            result = self.request("pane.send_text", args)
            if not isinstance(result, dict) or result.get("sent") is not False:
                break
            self._ask_stages[session_id] = previous
            if result.get("reason") != "session_revision":
                break
        if (not accepted_write(result) or result.get("sessionId", session_id) != session_id
                or not (confirmed_key_write(result) if key else accepted_ask_text(result, session_id, text))):
            raise BridgeError("write_failed", "AskUserQuestion input was not accepted")
        self._ask_stages[session_id] = stage
        self._ask_input_revisions[session_id] = revision + 1
        if stage == "submit":
            self._ask_before_submit[session_id] = lines

    def _send_ask_digit(
        self,
        session_id: str,
        digit: str,
        state: dict[str, Any],
        expected_prompt_hash: str,
        *,
        expected_tab_id: str | None = None,
        stage: str = "editing",
    ) -> None:
        if len(digit) != 1 or digit not in "123456789":
            raise BridgeError("prompt_changed", "AskUserQuestion choice must be one digit")
        latest_state, latest_screen, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if any(option["current"] and option["role"] == "typeSomething" for option in latest_ask["options"]):
            raise BridgeError("verification_unavailable", "cursor is on the free-text row")
        if ask_input_active(latest_screen):
            raise BridgeError("verification_unavailable", "an input field is open; a digit would be typed into it")
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before response")
        if expected_tab_id is not None and self._exact_registry_entry(session_id)["tab_id"] != expected_tab_id:
            raise BridgeError("stale_target", "AskUserQuestion tab changed before review submission")
        self._write_ask(session_id, latest_state, latest_screen, expected_prompt_hash, text=digit, stage=stage)

    def _send_ask_key(
        self, session_id: str, key: str, state: dict[str, Any], expected_prompt_hash: str,
        *, stage: str = "editing", expected_tab_id: str | None = None,
    ) -> None:
        latest_state, lines, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before key response")
        if key == "enter" and ask_vim_mode(lines) not in (None, "INSERT"):
            raise BridgeError("prompt_changed", FREE_TEXT_VIM)
        if expected_tab_id is not None and self._exact_registry_entry(session_id)["tab_id"] != expected_tab_id:
            raise BridgeError("stale_target", "AskUserQuestion tab changed before review submission")
        self._write_ask(session_id, latest_state, lines, expected_prompt_hash, key=key, stage=stage)

    def _observe_ask(self, session_id: str) -> tuple[dict[str, Any], list[str], dict[str, Any]]:
        state = self._status_entry(session_id)
        attention = state["view"].get("attention") or {}
        kind = attention.get("kind")
        if kind not in ("none", "input") or (kind == "input" and not attention.get("attention_id")):
            raise BridgeError("prompt_changed", "no supported AskUserQuestion attention")
        self._ensure_sendable(state, kind)
        _, question_id = self._question_identity(state)
        if kind == "none" and question_id is not None:
            raise BridgeError("stale_target", "unexpected attention ID on a background seat")
        screen = self.read(session_id)["lines"]
        ask = scan_ask_question(screen, keep_answer_rows=True, _evidence=True)
        if ask is None:
            raise BridgeError("stale_target" if kind == "none" else "verification_unavailable",
                              "AskUserQuestion screen could not be parsed")
        if ask.get("unanswered"):
            raise BridgeError("prompt_changed", "a review answer may be missing")
        sources = attention.get("sources")
        target = self._ask_targets.get(session_id, {})
        if "sources" in target and target["sources"] != sources:
            raise BridgeError("prompt_changed", "the displayed Ask sources changed")
        questions = target.get("questions")
        frame = frame_start(screen, ask)
        if questions:
            bind_ask_questions(ask, questions)
        if kind == "none":
            if not questions or not background_ask_frame(screen, ask, sources):
                raise BridgeError("prompt_changed", "background Ask requires a matching pending question")
        elif ask.get("_modern") and (not isinstance(sources, list) or "hook" not in sources):
            raise BridgeError("prompt_changed", "no independent input hook for this Ask frame")
        if frame is None:
            raise BridgeError("prompt_changed", "no complete Ask frame")
        preceding = [s.strip() for s in screen[:frame] if s.strip()]
        if preceding and not questions and not (RECEIPT_TITLE.fullmatch(preceding[0]) and answer_echo(preceding)):
            raise BridgeError("prompt_changed", "unverified output immediately above the Ask frame")
        # Keep the raw *menu* locked. Repainting only the scrollback is not a
        # cursor movement, nor a reason to resend an already accepted key.
        if kind == "none":
            ask["_background_screen"] = screen[frame:]
        # The phone hashes the public parse. Private line boundaries remain
        # part of the stronger per-key fingerprint, never the phone contract.
        ask["_public_hash"] = ask_fingerprint(scan_ask_question(screen))
        return state, screen, ask

    def _validate_choices(self, ask: dict[str, Any], choices: list[Any]) -> list[int]:
        if not choices:
            raise BridgeError("prompt_changed", "at least one AskUserQuestion choice is required")
        available = {
            option["index"]
            for option in ask["options"]
            if option["role"] == "option" and isinstance(option["index"], int)
        }
        normalized: list[int] = []
        for choice in choices:
            if type(choice) is not int or choice not in available or not 1 <= choice <= 9:
                raise BridgeError("prompt_changed", f"invalid AskUserQuestion choice: {choice}")
            if choice not in normalized:
                normalized.append(choice)
        return normalized
    def _registry(self) -> list[dict[str, Any]]:
        result = self.request("pane.list_all", {})
        if not isinstance(result, dict) or not isinstance(result.get("panes"), list):
            raise BridgeError("verification_unavailable", "pane.list_all returned an invalid schema")
        entries: list[dict[str, Any]] = []
        seen_sessions: set[str] = set()
        for pane in result["panes"]:
            if not isinstance(pane, dict) or not isinstance(pane.get("tabs"), list):
                raise BridgeError("verification_unavailable", "pane.list_all returned an invalid pane")
            pane_id = pane.get("id")
            workspace_id = pane.get("workspaceId")
            if not isinstance(pane_id, str) or not isinstance(workspace_id, str):
                raise BridgeError("verification_unavailable", "pane.list_all omitted pane identities")
            for tab in pane["tabs"]:
                if not isinstance(tab, dict):
                    raise BridgeError("verification_unavailable", "pane.list_all returned an invalid tab")
                session_id = tab.get("sessionId")
                tab_id = tab.get("id")
                if not isinstance(session_id, str) or not session_id or not isinstance(tab_id, str):
                    raise BridgeError("verification_unavailable", "pane.list_all omitted PTY session identity")
                if session_id in seen_sessions:
                    raise BridgeError("stale_target", f"duplicate PTY session in pane.list_all: {session_id}")
                seen_sessions.add(session_id)
                agent_kind = infer_agent_kind(tab)
                selectors = {
                    value
                    for value in (
                        tab.get("label"),
                        pane.get("label"),
                        tab.get("agentId"),
                        agent_kind,
                        tab.get("agentSessionId"),
                        tab.get("claudeSessionId"),
                    )
                    if isinstance(value, str) and value
                }
                entries.append(
                    {
                        "workspace_id": workspace_id,
                        "workspace_name": pane.get("workspaceName"),
                        "pane_id": pane_id,
                        "pane_label": pane.get("label"),
                        "tab_id": tab_id,
                        "tab_type": tab.get("type", "terminal"),
                        "session_id": session_id,
                        "label": tab.get("label"),
                        "agent_kind": agent_kind,
                        "agent_id": tab.get("agentId"),
                        "agent_session_id": tab.get("agentSessionId"),
                        "claude_session_id": tab.get("claudeSessionId"),
                        "tab_lifecycle": tab.get("lifecycle", "unknown"),
                        "selectors": selectors,
                    }
                )
        return entries
    def _exact_registry_entry(self, session_id: str) -> dict[str, Any]:
        matches = [item for item in self._registry() if item["session_id"] == session_id]
        if len(matches) != 1:
            raise BridgeError("stale_target", f"PTY session must exist exactly once: {session_id}")
        if matches[0]["tab_type"] != "terminal":
            raise BridgeError("stale_target", "target tab is not a PTY terminal")
        return matches[0]
    def _status_entry(self, session_id: str) -> dict[str, Any]:
        state = self.request("session.state_view", {"session_id": session_id})
        mapping = self._state_map(state)
        if set(mapping) != {session_id}:
            raise BridgeError("stale_target", f"canonical state did not return exactly one session: {session_id}")
        return mapping[session_id]
    def _state_map(self, result: Any, *, strict: bool = True) -> dict[str, dict[str, Any]]:
        if not isinstance(result, dict) or not isinstance(result.get("sessions"), list):
            raise BridgeError("verification_unavailable", "session.state_view returned an invalid schema")
        mapping: dict[str, dict[str, Any]] = {}
        for entry in result["sessions"]:
            if not isinstance(entry, dict):
                raise BridgeError("verification_unavailable", "session.state_view returned an invalid entry")
            session_id = entry.get("session_id")
            view = entry.get("view")
            if not isinstance(session_id, str) or not isinstance(view, dict):
                raise BridgeError("verification_unavailable", "session.state_view omitted session identity")
            if strict:
                value = entry.get("input_revision")
                if "input_revision" not in entry or (value is not None and (
                    not isinstance(value, int) or isinstance(value, bool) or value < 0
                )):
                    raise BridgeError("verification_unavailable", "canonical input revision is unavailable")
            if view.get("session_id") != session_id or session_id in mapping:
                raise BridgeError("stale_target", "session.state_view returned mismatched or duplicate identity")
            mapping[session_id] = entry
        return mapping
    @staticmethod
    def _input_revision(state: dict[str, Any]) -> int:
        value = state.get("input_revision")
        if not isinstance(value, int) or isinstance(value, bool) or value < 0:
            raise BridgeError("verification_unavailable", "canonical input revision is unavailable")
        return value
    def _ensure_input_revision(self, state: dict[str, Any], expected: int) -> None:
        if self._input_revision(state) != expected:
            raise BridgeError("prompt_changed", "input revision changed outside this send")
    def _ask_input_revision(self, session_id: str) -> int:
        value = self._ask_input_revisions.get(session_id)
        if value is None:
            raise BridgeError("verification_unavailable", "AskUserQuestion input revision is unavailable")
        return value
    @staticmethod
    def _ensure_live(state: dict[str, Any]) -> None:
        view = state.get("view")
        if not isinstance(view, dict):
            raise BridgeError("verification_unavailable", "canonical state omitted view")
        if view.get("lifecycle") != "alive" or view.get("health") != "fresh":
            raise BridgeError("stale_target", "送信先の状態を確認できません。タブを開いて状態を確認してください。")
        if not isinstance(view.get("attention"), dict):
            raise BridgeError("stale_target", "送信先の状態が分かりません。タブを開いて確認してください。")

    def _ensure_sendable(self, state: dict[str, Any], expected_attention: str | None = None) -> str:
        self._ensure_live(state)
        return self._check_attention(state, expected_attention)

    @staticmethod
    def _check_attention(state: dict[str, Any], expected: str | None) -> str:
        kind = state["view"]["attention"].get("kind")
        seat = state.get("seat")
        status = seat.get("kind") if isinstance(seat, dict) else None
        # A reply that was cut off, or one whose limit is over, stays so until the next message.
        waits_for_more = status == "cut" or (status == "limit" and seat.get("limit_reset") is True)
        # Older apps omit seat. Newer ones also report done for errors and limits.
        if kind == "error" or status == "error":
            reason = "送信先でエラーが起きています。タブを開いてエラーを解消してください。"
        elif (kind == "rate_limited" or status == "limit") and not waits_for_more:
            reason = "送信先が利用上限に達しています。利用できるようになってから送ってください。"
        elif kind == "done" and seat is not None and not waits_for_more and (status != "ended" or seat.get("needs_you")):
            reason = "送信先は返答終了の状態ではありません。タブを開いて質問やエラーがないか確認してください。"
        elif (expected is None and kind in ("none", "done")) or (expected is not None and kind == expected):
            return kind
        elif kind == "input":
            reason = "送信先に質問があります。タブを開いて質問に答えてください。"
        elif kind == "approval":
            reason = "送信先が許可を待っています。タブを開いて許可するか選んでください。"
        else:
            reason = "送信先の状態が変わりました。タブを開いて入力欄を確認してください。"
        raise BridgeError("stale_target", reason)

    def _ensure_same_session(self, before: dict[str, Any], after: dict[str, Any]) -> None:
        before_view = before.get("view") or {}
        after_view = after.get("view") or {}
        if before_view.get("session_epoch") != after_view.get("session_epoch"):
            raise BridgeError("stale_target", "session epoch changed")

    def _ensure_same_target(self, before: dict[str, Any], after: dict[str, Any]) -> None:
        self._ensure_same_session(before, after)
        before_view = before.get("view") or {}
        after_view = after.get("view") or {}
        before_attention = before_view.get("attention") or {}
        after_attention = after_view.get("attention") or {}
        if before_attention.get("attention_id") != after_attention.get("attention_id"):
            raise BridgeError("stale_target", "送信先の状態が変わりました。タブを開いて入力欄を確認してください。")
    def _send_args(
        self,
        session_id: str,
        *,
        text: str,
        state: dict[str, Any],
        key: str | None = None,
        require_attention: bool = False,
        expected_input_revision: int | None = None,
        expected_conversation: str | None = None,
    ) -> dict[str, Any]:
        view = state["view"]
        attention = view.get("attention") or {}
        args: dict[str, Any] = {"sessionId": session_id, "text": text, "enter": False}
        if key is not None:
            args["key"] = key
        epoch = view.get("session_epoch")
        revision = view.get("session_revision")
        if any(type(value) is not int or value < 0 for value in (epoch, revision)):
            raise BridgeError("verification_unavailable", "canonical send expectations are unavailable")
        input_revision = (
            self._input_revision(state)
            if expected_input_revision is None
            else expected_input_revision
        )
        if (
            not isinstance(input_revision, int)
            or isinstance(input_revision, bool)
            or input_revision < 0
        ):
            raise BridgeError("verification_unavailable", "canonical input revision is unavailable")
        args["expectedSessionEpoch"] = epoch
        args["expectedSessionRevision"] = revision
        args["expectedInputRevision"] = input_revision
        if not isinstance(attention, dict) or "attention_id" not in attention:
            raise BridgeError("verification_unavailable", "canonical attention id is unavailable")
        attention_id = attention["attention_id"]
        if require_attention and (not isinstance(attention_id, str) or not attention_id):
            raise BridgeError("verification_unavailable", "AskUserQuestion attention id is unavailable")
        if attention_id is not None and (not isinstance(attention_id, str) or not attention_id):
            raise BridgeError("verification_unavailable", "canonical attention id is invalid")
        args["expectedAttentionId"] = attention_id or None
        if expected_conversation is not None:
            args["expectedAgentSessionId"] = expected_conversation
        return args
    @staticmethod
    def _result(kind: str, session_id: str, detail: str) -> dict[str, Any]:
        if kind not in RESULT_KINDS:
            kind = "verification_unavailable"
        return {"source": "mycmux", "session_id": session_id, "result": kind, "detail": detail}
def infer_agent_kind(tab: dict[str, Any]) -> str:
    values = [tab.get("agentKind"), tab.get("declaredTarget"), tab.get("agentId"), tab.get("lastProcess")]
    combined = " ".join(value.lower() for value in values if isinstance(value, str))
    if "claude-codex" in combined:
        return "claude-codex"
    if "grok" in combined:
        return "grok"
    if "codex" in combined:
        return "codex"
    if "claude" in combined:
        return "claude"
    for key in ("liveAgentKind", "displayKind"):
        value = tab.get(key)
        if isinstance(value, str) and value in DISPLAY_ONLY_KINDS:
            return DISPLAY_ONLY_KINDS[value]
    return "shell"
def screen_fingerprint(lines: Sequence[str]) -> str:
    normalized = "\n".join(line.rstrip("\r\n ") for line in lines)
    return hashlib.sha256(normalized.encode("utf-8")).hexdigest()
def screen_evidence_only(state: dict[str, Any]) -> bool:
    """True when the question was admitted from the screen, mycmux reporting no attention."""
    view = state.get("view") if isinstance(state, dict) else None
    attention = view.get("attention") if isinstance(view, dict) else None
    return isinstance(attention, dict) and attention.get("kind") == "none"


def ask_fingerprint(ask: dict[str, Any]) -> str:
    raw = json.dumps(ask, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()
INPUT_LINE_PATTERNS = (
    ("Codex", re.compile(r"^\s*[›»](?:[ \t\xa0]+(.*))?$")),
    ("Claude Code", re.compile(r"^\s*[>❯](?:[ \t\xa0]+(.*))?$")),
    ("PowerShell", re.compile(r"^\s*PS(?: [^>\r\n]*)?>[ \t]*(.*)$")),
    ("cmd", re.compile(r"^\s*[A-Za-z]:[\\/][^>\r\n]*>[ \t]*(.*)$")),
    ("shell", re.compile(r"^\s*(?:[\w.-]+@[\w.-]+(?::[^$#\r\n]*)?)?[$#](?:[ \t]+(.*))?$")),
)

INPUT_RULE = re.compile(r"[─━]{3,}")
CLAUDE_CLIPPED_RULE = re.compile(r"[─━]{3,}\s*↑\s*[1-9]\d*\s+more(?:\s*[─━]+)?")
CLAUDE_PASTE = re.compile(r"\[Pastedtext#(\d+)\+([1-9]\d{0,4})lines?\]")


def current_input_line(lines: Sequence[str]) -> tuple[int, str, str] | None:
    """Locate the last recognizable prompt; retain wrapped input below it."""
    # A scrolled Claude composer can hide the prompt itself. Ignore boxes in history.
    if any("↑" in row for row in lines):
        bottom = next((i for i in range(len(lines) - 1, max(-1, len(lines) - 6), -1)
                       if INPUT_RULE.fullmatch(lines[i].strip())), None)
        if bottom and not any(row.lstrip().startswith(("❯", "›", "»", ">")) for row in lines[bottom + 1:]):
            for top in range(bottom - 1, -1, -1):
                row = lines[top].strip()
                if INPUT_RULE.fullmatch(row):
                    break
                if CLAUDE_CLIPPED_RULE.fullmatch(row) and top + 1 < bottom:
                    return top + 2, "Claude Code", "\n".join(lines[top + 1:bottom])
    for index in range(len(lines) - 1, -1, -1):
        for kind, pattern in INPUT_LINE_PATTERNS:
            match = pattern.match(lines[index].rstrip("\r\n"))
            if match:
                body = "\n".join([match.group(1) or "", *lines[index + 1:]])
                return index + 1, kind, body
    return None

def draft_visible(
    lines: Sequence[str],
    text: str,
    *,
    baseline: Sequence[str] | None = None,
) -> bool:
    compact_text = re.sub(r"\s+", "", text)
    if not compact_text:
        return False

    def input_rows(body: str) -> list[str]:
        rows = []
        for row in body.split("\n"):
            if INPUT_RULE.fullmatch(row.strip()):
                break
            rows.append(row)
        return rows

    def prior_draft() -> bool:
        # A fold can hide text that was already in the composer before our write.
        previous = current_input_line(baseline) if baseline else None
        if not previous or previous[1] != "Claude Code":
            return False
        body = "\n".join(input_rows(previous[2])).strip()
        return bool(body) and not re.fullmatch(r'Try "[^"\n]+"', body)

    def occurrences(screen: Sequence[str]) -> int:
        input_line = current_input_line(screen)
        if input_line is None:
            return re.sub(r"\s+", "", "\n".join(screen)).count(compact_text)
        number, kind, body = input_line
        rows = input_rows(body)
        first = rows[0].strip() if rows else ""
        compact_area = re.sub(r"\s+", "", "".join(rows))
        if kind == "Claude Code":
            if number > 1 and CLAUDE_CLIPPED_RULE.fullmatch(screen[number - 2].strip()):
                return int(bool(compact_area) and compact_text.endswith(compact_area) and not prior_draft())
            if not first and not text.startswith(("\n", "\r")):
                return 0
            if re.fullmatch(r"\[PastedContent\d+chars\]", compact_area):
                return 1
            markers = list(CLAUDE_PASTE.finditer(compact_area))
            if markers and "".join(m[0] for m in markers) == compact_area:
                breaks = text.replace("\r\n", "\n").replace("\r", "\n").rstrip("\n").count("\n")
                if len(markers) == 1:
                    return int(not breaks or int(markers[0][2]) in (breaks, breaks + 1))
                # Each fragment counts its own newlines. A partial paste must not submit.
                return int(len({m[1] for m in markers}) == len(markers)
                           and sum(int(m[2]) for m in markers) == breaks and not prior_draft())
        elif re.fullmatch(r"\[(?:Pasted Content \d+ chars|Pasted text #\d+ \+\d+ lines)\]", first):
            return 1
        if len(compact_text) > 40 and len(compact_area) >= 40 and compact_text.endswith(compact_area):
            return 1
        if kind == "Claude Code":
            return int(compact_area == compact_text)
        # A wrapped body must start on the input line, not in a footer/output below it.
        first_line_length = len(re.sub(r"\s+", "", first))
        return sum(match.start() < first_line_length
                   for match in re.finditer(re.escape(compact_text), compact_area))

    count = occurrences(lines)
    if baseline is None:
        return count > 0
    # A second copy can appear during a delayed paste. Never submit both.
    return count == occurrences(baseline) + 1

def accepted_ask_text(result, session_id, text):
    # A plain text write may only acknowledge a queued byte count. Still
    # require the revision AND an observed transition after that response.
    if result.get("textWritten") is False:
        return False
    if "queuedBytes" in result:
        return (result.get("sessionId") == session_id and type(result["queuedBytes"]) is int
                and result["queuedBytes"] == len(text.encode("utf-8")))
    return result.get("sent") is True or result.get("textWritten") is True


RECEIPT_TITLE = re.compile(r"●\s+Answered Claude's questions:")
RECEIPT_HEAD = re.compile(r"⎿\s*·\s+(.+ → .+)")
ASK_WORKING = re.compile(r"[·✢✽✻] [^→]+… \(\d+s · ↓ [\d.]+k? tokens\)")


def answer_echo(lines):
    """Only the terminal, contiguous block directly below Claude's receipt heading."""
    rows = [line.strip() for line in lines]
    if rows and ASK_WORKING.fullmatch(rows[-1]):
        rows.pop()
    elif len(rows) >= 3 and rows[-3] == "● Done" and re.fullmatch(
            r"\* [^→]+… \(running Stop hooks… \d+/\d+ · \d+s · ↓ [\d.]+k? tokens\)", " ".join(rows[-2:])):
        rows = rows[:-3]
    answers = []
    while rows:
        text = rows.pop()
        head = RECEIPT_HEAD.fullmatch(text)
        if head:
            if not rows or not RECEIPT_TITLE.fullmatch(rows[-1]):
                return []
            return [head[1], *reversed(answers)]
        if not re.fullmatch(r"· .+ → .+", text):
            break
        answers.append(text[2:])
    return []


def composer_at_end(rows):
    """Return the opening rule. An unrecognized suffix can be a cropped dialog."""
    end = len(rows)
    if rows and rows[-1] == "? for shortcuts":
        end -= 1
    if (end >= 3 and SEPARATOR.fullmatch(rows[end - 3]) and rows[end - 2] in {"❯", ">"}
            and rows[end - 1] == rows[end - 3]):
        return end - 3
    return None


def receipt_rows(body):
    """Keep continuation boundaries, including a wrap before the arrow."""
    heading = next((i for i in range(len(body) - 1, -1, -1) if RECEIPT_TITLE.fullmatch(body[i])), None)
    if heading is None:
        return []
    rows = body[heading + 1:]
    if rows and ASK_WORKING.fullmatch(rows[-1]):
        rows = rows[:-1]
    elif len(rows) >= 3 and rows[-3] == "● Done" and re.fullmatch(
            r"\* [^→]+… \(running Stop hooks… \d+/\d+ · \d+s · ↓ [\d.]+k? tokens\)", " ".join(rows[-2:])):
        rows = rows[:-3]
    if not rows or not (head := re.fullmatch(r"⎿\s*·\s+(.+)", rows[0])):
        return []
    items = [[head[1]]]
    for line in rows[1:]:
        if line.startswith("· "):
            items.append([line[2:]])
        elif line.startswith(("⎿", "●", "❯")) or SEPARATOR.fullmatch(line):
            return []
        else:
            items[-1].append(line)
    return items


def delivery_evidence(before, lines, expected, *, resolved, header_review=False, successor=False,
                      background=False):
    """A fresh exact receipt, or a new idle composer after the input hook clears."""
    rows = [line.strip() for line in lines if line.strip()]
    old = [line.strip() for line in before if line.strip()]
    if not rows or not (resolved or successor) or any(ASK_OVERFLOW.fullmatch(s) for s in rows[-5:]):
        return False
    if ask_frame(rows) is not None or scan_ask_question(rows) is not None:
        return False
    composer = composer_at_end(rows)
    body = rows if composer is None else rows[:composer]
    echo = receipt_rows(body)
    if echo:
        # A complete receipt can remain visible while the question below it vanishes.
        if any((head := re.fullmatch(r"⎿\s*·\s+(.+)", row)) and head[1] == echo[0][0] for row in old):
            return False
        heading = max(i for i, s in enumerate(body) if RECEIPT_TITLE.fullmatch(s))
        if heading:
            # A newly printed example can contain even the real receipt heading.
            # Only unchanged history may precede a receipt used as evidence.
            prior = scan_ask_question(before, _evidence=True)
            top = frame_start(before, prior) if prior else None
            history = [s.strip() for s in before[:top] if s.strip()] if top is not None else []
            if body[:heading] != history[-heading:]:
                return False
        if header_review:
            # Headers alone cannot identify the original question text.
            return False
        return len(echo) == len(expected) and all(
            source_rows_match(parts, f"{q} → {answer}") for parts, (q, answer) in zip(echo, expected.items()))
    if background:
        return False
    if successor or any("⎿" in s or RECEIPT_TITLE.fullmatch(s) for s in rows):
        return False
    if composer is not None:
        if any(composer_at_end(old[:i]) is not None for i in range(3, len(old) + 1)):
            return False
        # Never infer acceptance from a cancellation, an arbitrary example,
        # or any residual option/command next to the composer.
        return not body or (len(body) == 1 and bool(re.fullmatch(
            r"● (?:Done[.!]?(?: Anything else\?)?|終わりました。)", body[0])))
    # Legacy closure can include a harmless Ask heading in the assistant text.
    return (ask_frame(before) is None and rows[0] == "● Done" and rows[0] not in old
            and not any(SEPARATOR.fullmatch(s) or parse_ask_option(s) or s.startswith(("❯", "--", "↑", "←", "☐"))
                        or FOOTER.search(s) or "cancel" in s.casefold() for s in rows))


def accepted_write(result: Any) -> bool:
    return isinstance(result, dict) and result.get("sent") is not False and result.get("ok") is not False

def text_write_status(reply: Any) -> bool | str:
    if not isinstance(reply, dict):
        return "unknown"
    if reply.get("textWritten") is True:
        return True
    reason = reply.get("reason")
    if (reply.get("writeMayHaveOccurred") is True or reply.get("enterWritten", False) is None
            or reason in ("send_deadline", "timeout")
            or (reason == "codex_startup_timeout" and reply.get("textWritten") is not False)):
        return "unknown"
    if reply.get("textWritten") is False or reason in (
        "incomplete_expectations", "stale_expectations", "unknown_session", "target_changed",
        "attention_id", "session_epoch", "session_revision", "input_revision",
        "text_too_long", "pending_prompt", "stale_staged_draft", "send_in_progress",
    ):
        return False
    # Older text-only writes acknowledge the queued bytes without confirming delivery.
    queued = reply.get("queuedBytes")
    if accepted_write(reply) and reply.get("outcome") != "unknown" and (
        reply.get("sent") is True or reply.get("unverified") is True
        or (type(queued) is int and queued > 0)
    ):
        return True
    return "unknown"


def confirmed_key_write(result: Any) -> bool:
    return isinstance(result, dict) and result.get("ok") is True and result.get("confirmed") is True
def state_transition_signature(state: dict[str, Any]) -> tuple[Any, ...]:
    view = state.get("view") or {}
    attention = view.get("attention") or {}
    return (
        view.get("session_revision"),
        view.get("activity"),
        attention.get("kind"),
        attention.get("attention_id"),
    )
def option_by_index(ask: dict[str, Any], index: int) -> dict[str, Any]:
    matches = [option for option in ask["options"] if option["index"] == index]
    if len(matches) != 1:
        raise BridgeError("prompt_changed", f"AskUserQuestion option is ambiguous: {index}")
    return matches[0]
def normalized_answer(value: str) -> str:
    return re.sub(r"\s+", " ", value).strip().rstrip(".")
def review_has_answer(ask, key, question, expected, observed_choices, typed_answers):
    review = ask["review_answers"]
    if key not in review:
        return False
    actual = review[key]
    answer_rows = ask.get("review_answer_rows", {})
    rows = answer_rows.get(key, [actual])
    if isinstance(expected, dict):
        if set(expected) != {"text"} or free_text_problem(expected["text"]) is not None:
            return False
        text = expected["text"].strip()
        verified_input = (typed_answers or {}).get(question) == text
        return wrapped_text_matches(rows, text, verified_input=verified_input)
    if isinstance(expected, str):
        if ask.get("_review_indices", {}).get(key):
            return actual == expected and source_rows_match(rows, expected)
        # Only the legacy parser removes a marker when folding the rows.
        if key in answer_rows and fold_wrapped(rows) != actual:
            rows = review_choice_rows(rows)
        return wrapped_text_matches(rows, expected)
    if isinstance(expected, list) and expected and all(isinstance(label, str) for label in expected):
        evidence = (observed_choices or {}).get(question)
        # Without private legacy evidence, keep punctuation literal.
        return confirmed_review_choices(actual, expected, evidence, literal="_review_questions" not in ask)
    return False


def review_matches_answers(
    ask: dict[str, Any],
    answered: dict[str, Any],
    requested: dict[str, Any],
    observed_choices: dict[str, Any] | None = None,
    *,
    typed_answers: dict[str, str] | None = None,
    headers: dict[str, str] | None = None,
) -> bool:
    """Require a one-to-one match with the review. Only observed choices can form a set."""
    review = ask.get("review_answers")
    if not isinstance(review, dict) or set(answered) != set(requested) or len(review) != len(requested):
        return False
    if headers is not None:
        if set(headers) != set(requested) or set(headers.values()) != set(review):
            return False
        keys = headers
    else:
        rows = ask.get("_review_questions", {})
        keys = {}
        for key in review:
            q = match_question(list(requested), key, rows.get(key))
            if q is None or q in keys:
                return False
            keys[q] = key
    return all(review_has_answer(ask, keys[q], q, expected, observed_choices, typed_answers)
               for q, expected in answered.items())


def review_choice_fields(evidence: Any) -> tuple[list[str], list[str]] | None:
    if type(evidence) is not dict or set(evidence) != {"options", "selected"}:
        return None
    options, selected = evidence["options"], evidence["selected"]
    if not all(type(labels) is list and 1 <= len(labels) <= 9
               and all(type(label) is str and label for label in labels) for labels in (options, selected)):
        return None
    return options, selected


def confirmed_review_choices(actual: str, expected: list[str], evidence: Any, *, literal: bool = False) -> bool:
    fields = review_choice_fields(evidence)
    if fields is None:
        return False
    options, selected = fields
    normalize = (lambda value: value) if literal else normalized_answer
    allowed = {normalize(label) for label in options}
    wanted = frozenset(normalize(label) for label in expected)
    if "" in allowed or len(allowed) != len(options) or not wanted <= allowed:
        return False
    if len(wanted) != len(expected) or wanted != frozenset(normalize(label) for label in selected):
        return False

    # A label can contain commas. Only an unambiguous partition into observed
    # option labels establishes what the review screen is showing.
    parses = set()

    def parse(tail, used):
        for label in allowed - used:
            if tail == label:
                parses.add(used | {label})
            elif literal and tail.startswith(label + ", "):
                parse(tail[len(label) + 2:], used | {label})
            elif not literal and tail.startswith(label + ","):
                parse(tail[len(label) + 1:].lstrip(), used | {label})

    parse(normalize(actual), frozenset())
    return parses == {wanted}


def _ask_form(block):
    raw = block["input"]["questions"]
    if not isinstance(raw, list) or not 1 <= len(raw) <= 4:
        raise ValueError("invalid questions")
    questions = []
    for q in raw:
        opts = q["options"]
        if not isinstance(opts, list):
            raise ValueError("invalid choices")
        questions.append(dict(header=q["header"], question=q["question"], multiSelect=q["multiSelect"],
                              labels=[o["label"] for o in opts],
                              descriptions=[o.get("description", "") for o in opts]))
    return questions


def _answer_result(record, block, expected):
    """Only the user result of this invocation can supersede a receipt."""
    if block.get("is_error", False) is not False:
        return "error"
    content = block.get("content")
    if isinstance(content, list) and len(content) == 1 and isinstance(content[0], dict):
        content = content[0].get("text") if content[0].get("type") == "text" else None
    structured = record.get("toolUseResult")
    answers = [item["answers"] for item in (structured, content)
               if isinstance(item, dict) and "answers" in item]
    if isinstance(content, dict) and "answers" not in content:
        answers.append(content)
    if answers:
        if not all(item == expected for item in answers):
            return "different"
        if not isinstance(content, str) or not content.startswith("User has answered your questions: "):
            return "matched"
    if isinstance(content, str):
        pairs = ", ".join(f'"{q}"="{a}"' for q, a in expected.items())
        text = f"User has answered your questions: {pairs}. You can now continue with the user's answers in mind."
        if content == text and not any('"' in s for item in expected.items() for s in item):
            return "matched"
    return "different"


def _ask_tail(path, tool_id, expected):
    # Never skip broken records at the end. Discard only a clipped *first* line.
    limit = 2 * 1024 * 1024
    with path.open("rb") as stream:
        start = max(0, stream.seek(0, 2) - limit)
        stream.seek(start)
        data = stream.read(limit + 1)
        if len(data) > limit or stream.tell() != stream.seek(0, 2):
            raise ValueError("moving transcript")
    if start:
        data = data.partition(b"\n")[2]
    state = {"state": "closed" if start else "missing"}
    completed = set()
    seen_message = False
    found_call = False
    results = []
    for raw in reversed(data.split(b"\n")):
        if not raw.strip():
            continue
        record = json.loads(raw.decode("utf-8"))
        kind = record.get("type")
        if kind not in ("assistant", "user"):
            continue
        message = record["message"]
        blocks = message.get("content")
        if not isinstance(blocks, list):
            blocks = []
        if kind == "user":
            for block in blocks:
                if block.get("type") == "tool_result":
                    tid = block.get("tool_use_id")
                    if isinstance(tid, str):
                        completed.add(tid)
                        if tid == tool_id and expected is not None:
                            results.append(_answer_result(record, block, expected))
        calls = [b for b in blocks if kind == "assistant" and b.get("type") == "tool_use"
                 and b.get("name") == "AskUserQuestion"]
        if calls:
            if not seen_message:
                if len(calls) != 1 or message.get("stop_reason") != "tool_use":
                    raise ValueError("ambiguous Ask")
                tid = calls[0]["id"]
                if not isinstance(tid, str) or not tid.strip():
                    raise ValueError("missing tool id")
                state = dict(state="pending", id=tid, questions=_ask_form(calls[0]))
            elif state["state"] == "missing":
                state = dict(state="closed", id=calls[0].get("id"))
            if tool_id and any(b.get("id") == tool_id for b in calls) and expected is not None:
                found_call = True
                break
            if state["state"] == "closed" and expected is None:
                break
        seen_message = True
    if state["state"] == "missing" and completed:
        state["state"] = "closed"
    if state.get("state") == "pending" and state["id"] in completed:
        raise ValueError("reused tool id")
    if results:
        state["result"] = results[0] if len(results) == 1 and found_call else "different"
    state["completed"] = sorted(completed)
    return state


def read_ask_transcript(path, tool_id=None, expected=None):
    """Read the bounded local JSONL tail. A malformed tail never revives a previous Ask."""
    for attempt in range(2):
        try:
            return _ask_tail(Path(path), tool_id, expected)
        except FileNotFoundError:
            return {"state": "missing"}
        except (OSError, AttributeError, KeyError, TypeError, ValueError, RecursionError):
            if not attempt:
                time.sleep(0.025)
    return {"state": "unstable"}


def same_pending_ask(target, record):
    if target.get("tool_id"):
        return (record["state"] == "pending" and record.get("id") == target["tool_id"]
                and record.get("questions") == target.get("questions"))
    return record["state"] == "missing"


def valid_ask_target(target):
    """Expected values come from Pocket's status and pending tool, never the POST body."""
    if (not isinstance(target, dict)
            or set(target) - {"tab_id", "epoch", "attention_id", "input_revision", "questions",
                              "sources", "transcript", "tool_id"}
            or not isinstance(target.get("tab_id"), str) or not target["tab_id"]
            or any(type(target.get(k)) is not int or target[k] < 0 for k in ("epoch", "input_revision"))
            or "attention_id" not in target):
        return False
    identity = target["attention_id"]
    if identity is not None and (not isinstance(identity, str) or not identity):
        return False
    if "transcript" in target and (not isinstance(target["transcript"], str) or not target["transcript"]):
        return False
    if "tool_id" in target and (not isinstance(target["tool_id"], str) or not target["tool_id"]
                                or "transcript" not in target or "questions" not in target):
        return False
    if "questions" not in target:
        return identity is not None
    questions = target["questions"]
    return (isinstance(questions, list) and 1 <= len(questions) <= 4
            and all(isinstance(q, dict) and all(isinstance(q.get(k), str) and q[k].strip()
                                                for k in ("header", "question"))
                    and type(q.get("multiSelect")) is bool and isinstance(q.get("labels"), list)
                    and 2 <= len(q["labels"]) <= 9 and all(isinstance(v, str) and v for v in q["labels"])
                    and ("descriptions" not in q or (
                        isinstance(q["descriptions"], list) and len(q["descriptions"]) == len(q["labels"])
                        and all(isinstance(v, str) for v in q["descriptions"])))
                    for q in questions)
            and len({q["header"] for q in questions}) == len(questions)
            and len({q["question"] for q in questions}) == len(questions))


def question_body_rows(rows: list[str]) -> list[str]:
    """Remove exactly the gutter. A bare bar is an observed blank paragraph row."""
    if all(row == "│" or row.startswith("│ ") for row in rows):
        return [row[2:] for row in rows]
    return rows


def source_row_count(rows: Sequence[str], text: str) -> int | None:
    """Consume a whole field at complete rows, never normalize within a row."""
    if not text:
        return 0
    pos = 0
    for index, row in enumerate(rows):
        if index:
            # A visible blank row accounts for a newline on each side.
            # Indentation following the gutter is part of the source text.
            if not row or not rows[index - 1] or row.startswith(" "):
                if not text.startswith("\n", pos):
                    return None
                pos += 1
            elif text.startswith((" ", "\n"), pos):
                pos += 1
        if not text.startswith(row, pos):
            return None
        pos += len(row)
        if pos == len(text):
            return index + 1
    return None


def source_rows_match(rows: Sequence[str], text: str) -> bool:
    return source_row_count(rows, text) == len(rows)


def source_options_match(ask, request):
    """A wrapped label must end at a row boundary before its description."""
    options = [o for o in ask["options"] if o["role"] == "option"]
    labels = request["labels"]
    if len(labels) != len(options):
        return False
    rows = ask.get("_option_rows")
    if rows is None:
        return len(set(labels)) == len(labels) and labels == [o["label"] for o in options]
    descriptions = request.get("descriptions")

    def matches(block, i):
        label = labels[i]
        end = source_row_count(block, label)
        if not end or ask_role(label, legacy=not ask.get("_modern")) != "option":
            return False
        if ask.get("layout") == "preview":
            return end == len(block)
        return descriptions is None or source_rows_match(block[end:], descriptions[i])

    # Each visible number must identify exactly one original label AND detail.
    return len(rows) == len(labels) and all(
        [i for i in range(len(labels)) if matches(block, i)] == [number]
        for number, block in enumerate(rows))


def review_selection(rows, source):
    """Decode all comma partitions, keeping option numbers and real row edges."""
    labels = source["labels"]
    compact = "".join(rows).replace(" ", "").replace("\n", "")
    possible = []
    budget = 4096

    def extend(prefix, used):
        nonlocal budget
        for i, label in enumerate(labels, 1):
            if i in used:
                continue
            budget -= 1
            if budget < 0 or len(possible) > 1:
                return
            candidate = prefix + label
            if not compact.startswith(candidate.replace(" ", "").replace("\n", "")):
                continue
            indices = [*used, i]
            if source_rows_match(rows, candidate):
                possible.append((indices, candidate))
            elif source["multiSelect"] and len(indices) < len(labels):
                extend(candidate + ", ", indices)

    extend("", [])
    if len(possible) > 1 or budget < 0 or (not possible and source["multiSelect"]):
        raise BridgeError("prompt_changed", "the review selection is not unique")
    # A single question may instead have an independently observed typed answer.
    return possible[0] if possible else ([], fold_wrapped(rows))


def bind_ask_questions(ask, questions):
    """The ordered tool request supplies the mapping lost when pane.read strips colour."""
    headers = [q["header"] for q in questions]
    names = [q["question"] for q in questions]
    if ask["kind"] == "single":
        if headers != [ask.get("header")]:
            raise BridgeError("prompt_changed", "the pending Ask header differs")
    elif headers != [tab["label"] for tab in ask["tabs"]]:
        raise BridgeError("prompt_changed", "the pending Ask tabs differ")
    if ask["kind"] == "review":
        if len(ask["review_answers"]) < len(questions):
            raise BridgeError("prompt_changed", "the review shows fewer answers than questions")
        if list(ask["review_answers"]) != (headers if ask.get("_modern") else names):
            raise BridgeError("prompt_changed", "the pending review questions differ")
        if ask.get("_modern"):
            ask["_review_indices"] = {}
            for source, key in zip(questions, headers, strict=True):
                rows = ask["review_answer_rows"][key]
                indices, value = review_selection(rows, source)
                ask["_review_indices"][key] = indices
                ask["review_answers"][key] = value
        return
    rows = ask.get("_question_rows", [ask["question"]])
    positions = [i for i, q in enumerate(questions) if source_rows_match(rows, q["question"])]
    if len(positions) != 1:
        raise BridgeError("prompt_changed", "the visible question does not uniquely match the pending Ask")
    position = positions[0]
    source = questions[position]
    if source["multiSelect"] != ask["multi_select"] or not source_options_match(ask, source):
        raise BridgeError("prompt_changed", "the pending Ask choices differ")
    ask["_bound_position"] = position
    ask["_bound_question"] = source["question"]
    if ask.get("_option_rows"):
        # Only reconstruct fields whose original boundaries have been proved.
        for i, option in enumerate(o for o in ask["options"] if o["role"] == "option"):
            option["label"] = source["labels"][i]
            if ask.get("layout") != "preview" and "descriptions" in source and source["descriptions"][i]:
                option["description"] = source["descriptions"][i]


def tab_position(ask: dict[str, Any]) -> int:
    """Bind an unanswered tab before writing. The display-only active guess is never evidence."""
    tabs = ask["tabs"]
    pending = [i for i, tab in enumerate(tabs) if not tab["answered"]]
    if not pending or pending != list(range(pending[0], len(tabs))):
        raise BridgeError("prompt_changed", "the tab order is ambiguous or already answered")
    index = pending[0]
    position = ask.get("_bound_position")
    if (position is None and len(tabs) != 1) or (position is not None and position != index):
        raise BridgeError("prompt_changed", "cannot establish the current question tab")
    if ask.get("_modern") and any(o.get("checked") for o in ask["options"]):
        raise BridgeError("prompt_changed", "cannot re-edit an answered tab")
    return index


def verified_tab_transition(before, index, after):
    """A single selection or Next must have completed exactly the bound tab."""
    if (bool(before.get("_modern")) != bool(after.get("_modern"))
            or [t["label"] for t in before["tabs"]] != [t["label"] for t in after["tabs"]]
            or [t["answered"] for t in after["tabs"]] !=
            [i <= index for i in range(len(before["tabs"]))]):
        raise BridgeError("prompt_changed", "unexpected AskUserQuestion tab progress")
    if after["kind"] == "tabbed":
        if tab_position(after) != index + 1:
            raise BridgeError("prompt_changed", "unexpected next tab")
    elif after["kind"] != "review" or index != len(before["tabs"]) - 1:
        raise BridgeError("prompt_changed", "unexpected AskUserQuestion review")
    return before["tabs"][index]["label"]


def same_question_except_focus(before, after, *, free_index=None) -> bool:
    """Allow only cursor movement and, on one designated input row, draft changes."""
    if not after or len(before["options"]) != len(after["options"]):
        return False
    for key in ("kind", "multi_select", "layout", "header", "tabs", "question", "_modern",
                "_question_rows", "_option_rows"):
        if before.get(key) != after.get(key):
            return False
    for old, new in zip(before["options"], after["options"]):
        if free_index is not None and old["index"] == free_index:
            if new["index"] != free_index or new["role"] != "typeSomething":
                return False
        elif dict(old, current=new["current"]) != new:
            return False
    return True


def tab_checks_match(ask, tab_index):
    if tab_index is None:
        return True
    checked = any(o.get("checked") for o in ask["options"] if o["role"] == "option")
    return [t["answered"] for t in ask["tabs"]] == [
        i < tab_index or (i == tab_index and checked) for i in range(len(ask["tabs"]))
    ]


def same_multi_question(before, after, *, toggled=None, tab_index=None) -> bool:
    """Across every toggle and Down, verify all rows and the same tab's tick."""
    if not after or not after.get("multi_select") or any(
        before.get(k) != after.get(k) for k in ("kind", "question", "_question_rows", "_option_rows", "layout", "_modern")
    ):
        return False
    if not tab_checks_match(before, tab_index) or not tab_checks_match(after, tab_index):
        return False
    if toggled is None:
        if before["tabs"] != after["tabs"] or before.get("header") != after.get("header"):
            return False
    else:
        if [t["label"] for t in before["tabs"]] != [t["label"] for t in after["tabs"]]:
            return False
        if not before["tabs"] and before.get("header") != after.get("header"):
            return False
        if before.get("_modern") and cursor_position(before) != cursor_position(after):
            return False
    if len(before["options"]) != len(after["options"]):
        return False
    for old, new in zip(before["options"], after["options"]):
        expected = dict(old, current=new["current"])
        if toggled is not None and old["index"] == toggled:
            expected["checked"] = not old["checked"]
        if expected != new:
            return False
    return True


def cursor_position(ask: dict[str, Any]) -> int:
    positions = [index for index, option in enumerate(ask["options"]) if option["current"]]
    if len(positions) != 1:
        raise BridgeError("prompt_changed", "AskUserQuestion cursor is ambiguous")
    return positions[0]
SEPARATOR = re.compile(r"^─{4,}\s*$")
TAB_BAR = re.compile(r"^\s*(?:←\s+)?(?:[☐☑☒]\s{2,})?(.*?)\s+(?:→|▶)\s*$")
TAB_BAR_START = re.compile(r"^\s*(?:←\s+[☐☑☒]|[☐☑☒]\s{2,}[☐☑☒])\s")
TAB_TOKEN = re.compile(r"([☐☑☒])\s+(.+?)(?=\s+[☐☑☒]\s+|\s+✔\s+Submit|$)|✔\s+Submit")
SIMPLE_HEADER = re.compile(r"^\s*☐\s+(.+)$")
NUMBERED = re.compile(r"^([1-9])\.\s+(?:\[([ ✔])\]\s+)?(.+)$")
FOOTER = re.compile(r"Enter to select")
VIM_FOOTER_START = re.compile(r"^\s*--\s[A-Z]+(?:\s[A-Z]+)*\s--\s*·")
VIM_MODE = re.compile(r"^\s*--\s([A-Z]+(?:\s[A-Z]+)*)\s--\s*·")
REVIEW_HEADING = re.compile(r"^\s*Review your answers\s*$")
FREE_PLACEHOLDER = "Type something."
READY = re.compile(r"^Ready to submit your answers\?\s*$")
# The preview layout (an option carries a `preview`, Claude Code 2.1.272): the
# options sit in a 30-cell column with the highlighted option's preview framed
# to their right, the footer gains "n to add notes", and a digit only moves the
# cursor - Enter selects (measured on a real seat, 2026-09-15). pane.read trims
# every row, so the frame is told apart by what a row starts with, and the
# label by the column gap (padding plus a 4-cell gap: never fewer than 4 spaces).
PREVIEW_FOOTER = re.compile(r"\bn to add notes\b")
PREVIEW_ROW = re.compile(r"^(?:[┌│├└]|Notes:)")
COLUMN_GAP = re.compile(r" {4,}")
TRAILING_TICK = re.compile(r"\s*[✔✓]$")
# A narrow pane can wrap a footer within a chord. Validate its joined rows as
# a whole, accepting only its own "·"-separated chords and no trailing output.
EDITOR = r"(?:VS Code|Devin Desktop|Sublime Text|IntelliJ IDEA|Android Studio|[^\s·]+)"
FOOTER_CHORD = (r"(?:Enter to select|↑/↓ to navigate|Tab/Arrow keys to navigate|n to add notes"
                rf"|Tab to switch questions|ctrl\+g to edit in {EDITOR}|Esc to cancel)")
FOOTER_TAIL = re.compile(rf"^(?:--\s[A-Z]+(?:\s[A-Z]+)*\s--\s*·\s*)?(?:·\s*)?{FOOTER_CHORD}(?:\s*·\s*{FOOTER_CHORD})*\s*·?$")


def _wide(character: str) -> bool:
    return unicodedata.east_asian_width(character) in {"W", "F"}


def join_wrapped(left: str, right: str) -> str:
    """Two rows of one wrapped label: CJK wraps mid-word, so no space is put back."""
    if left and right and _wide(left[-1]) and _wide(right[0]):
        return left + right
    return f"{left} {right}".strip()


def fold_wrapped(parts: Sequence[str]) -> str:
    """Rows of one wrapped text, folded with join_wrapped."""
    folded = ""
    for part in parts:
        folded = join_wrapped(folded, part) if folded else part
    return folded


def wrapped_text_matches(rows: Sequence[str], expected: str, *, verified_input: bool = False) -> bool:
    """Compare whole rows, using the verified write to account for trimmed wraps."""
    if len(rows) > 1 and not verified_input:
        return False
    offset = 0
    for index, row in enumerate(rows):
        if index:
            while offset < len(expected) and expected[offset].isspace():
                offset += 1
        if not expected.startswith(row, offset):
            return False
        offset += len(row)
    return offset == len(expected)


def match_question(candidates: Sequence[str], question: str,
                   rows: Sequence[str] | None = None) -> str | None:
    """Allow missing white space only at an observed line boundary."""
    matches = [candidate for candidate in candidates if isinstance(candidate, str)
               and (candidate == question or source_rows_match(rows or [question], candidate))]
    return matches[0] if len(matches) == 1 else None


MAX_FREE_TEXT = 1000


def free_text_problem(text: Any) -> str | None:
    """Why ``text`` cannot be typed into the free-input row, or None when it can."""
    if not isinstance(text, str):
        return "free text must be a string"
    stripped = text.strip()
    if not 1 <= len(stripped) <= MAX_FREE_TEXT:
        return "free text must be 1 to 1000 characters"
    if "\n" in stripped or "\r" in stripped:
        return "free text must be one line"
    if any(unicodedata.category(character).startswith("C") and character != "\u200d"
           for character in stripped):
        return "free text contains a control character"
    if stripped.rstrip(".").strip().lower() in RESERVED_ANSWERS:
        return "free text is the name of a row of the question"
    return None


FREE_TEXT_TOO_LONG = "free text does not fit the screen"
FREE_TEXT_VIM = "the free-text input is not in insert mode"
# Waits of one free-text answer. Worst case on the clock: the focus 3 s + the text 12 s +
# the check after Enter (DEFAULT_OBSERVATIONS x DEFAULT_POLL_SECONDS = 1 s), plus the reads.
FREE_TEXT_FOCUS_SECONDS = 3.0
FREE_TEXT_WAIT_BASE_SECONDS = 6.0
FREE_TEXT_WAIT_MAX_SECONDS = 12.0
FREE_TEXT_MAX_PASSES = 60


def free_text_wait_seconds(text: str) -> float:
    """How long to wait for the typed text to show: 6 s, a second more per 200 characters, at most 12 s."""
    return min(FREE_TEXT_WAIT_MAX_SECONDS, FREE_TEXT_WAIT_BASE_SECONDS + len(text) // 200)

# Words that name a row of the question screen: typed as an answer they could
# be read back as that row, so they are not typed.
RESERVED_ANSWERS = {"type something", "submit", "submit answers", "cancel", "chat about this"}


def display_width(text: str) -> int:
    """Cells the text takes on a terminal row: East Asian wide and full width are 2, the rest 1."""
    return sum(2 if _wide(character) else 1 for character in text)


def free_text_rows(text: str, index: int, screen_width: int) -> int:
    """Rows the typed row will take, with room for words that wrap early.

    The row starts with "❯ N. " and wraps at the screen width. A wrap that
    leaves a row short (a word kept whole) costs more rows than the plain
    division, so a tenth of the rows, at least one, is added: too many is
    refused, too few leaves the text in the field.
    """
    used = -(-(display_width(f"❯ {index}. ") + display_width(text)) // max(1, screen_width))
    return used + max(1, -(-used // 10))


# ponytail: empty rows are not counted and no screen height is returned (pane.read drops empty rows), so a roomy screen is judged tight; mycmux returning the height would lift it.
def free_text_fits(lines: Sequence[str], index: int, text: str) -> bool:
    """Whether the question frame keeps its top row on screen after ``text`` is typed.

    Typing grows the free-input row downward, so the rows above the frame (the
    conversation) scroll off first; the frame's own rows stay while the extra
    rows do not exceed the rows above its top rule. The width is that of the
    rules. No rule to measure, or no frame top, and the answer is no.
    """
    normalized = [line.rstrip("\r ") for line in lines]
    widths = [display_width(line) for line in normalized if SEPARATOR.match(line)]
    firsts = [position for position, line in enumerate(normalized)
              if (parsed := parse_ask_option(line)) is not None and parsed.get("index") == 1]
    if not widths or not firsts:
        return False
    tops = [position for position in range(firsts[-1]) if SEPARATOR.match(normalized[position])]
    if not tops:
        return False
    width = display_width(normalized[tops[-1]].rstrip())
    # A short replacement fits the existing placeholder row without scrolling.
    if display_width(f"❯ {index}. {text}") < width:
        return True
    return free_text_rows(text, index, width) - 1 <= tops[-1]


def free_text_row(ask: dict[str, Any]) -> dict[str, Any] | None:
    """The free-input row of a single or tabbed question that can be typed into."""
    if (ask.get("kind") not in {"single", "tabbed"} or ask.get("multi_select")
            or ask.get("layout") == "preview"):
        return None
    rows = [option for option in ask.get("options") or [] if option.get("role") == "typeSomething"]
    if len(rows) != 1:
        return None
    row = rows[0]
    index = row.get("index")
    if type(index) is not int or not 1 <= index <= 9 or "draft" in row:
        return None
    return row


def footer_area(lines: Sequence[str]) -> list[str]:
    """An old editor above the last rule cannot describe the current field."""
    start = max((i + 1 for i, line in enumerate(lines) if SEPARATOR.fullmatch(line)), default=0)
    return [line.rstrip("\r ") for line in lines[start:]]


def ask_input_active(lines: Sequence[str]) -> bool:
    """The footer says a text field has the keyboard (vim INSERT, or its editor chord)."""
    normalized = footer_area(lines)
    footer_index = max(
        (i for i, line in enumerate(normalized) if FOOTER.search(line) or VIM_FOOTER_START.match(line)),
        default=-1,
    )
    if footer_index < 0:
        return False
    text = " ".join(line.strip() for line in normalized[max(0, footer_index - 1):])
    return ask_vim_mode(lines) == "INSERT" or "ctrl+g to edit in" in text


def ask_vim_mode(lines: Sequence[str]) -> str | None:
    """The vim mode marker of the footer ("INSERT", "NORMAL"), or None when there is none."""
    normalized = footer_area(lines)
    footer_index = max(
        (i for i, line in enumerate(normalized) if FOOTER.search(line) or VIM_FOOTER_START.match(line)),
        default=-1,
    )
    if footer_index < 0:
        return None
    candidates = [footer_index]
    previous = footer_index - 1
    while previous >= 0 and not normalized[previous].strip():
        previous -= 1
    if previous >= 0:
        candidates.append(previous)
    for index in candidates:
        match = VIM_MODE.match(normalized[index])
        if match:
            return match.group(1)
    return None


def preview_column(line: str) -> str:
    """The options column of one row of the preview layout, or "" for a preview row."""
    if PREVIEW_ROW.match(line):
        return ""
    return COLUMN_GAP.split(line, 1)[0].rstrip()


# 2.1.346 uses a different frame, including a different meaning for Enter.
# Keep its exact, lower-case footer phrases separate from the legacy grammar.
ASK_HEADER = re.compile(r"^Ask · (\S.*)$")
ASK_TABS = re.compile(r"^Ask {2,}(.+?) {2,}Submit$")
ASK_NAV = "↑/↓ to navigate · "
ASK_SWITCH = "←/→ to switch · "
ASK_BACK = "← to go back · "
ASK_PLAN = re.compile(r"Planning: \S.*")
ASK_EDIT = re.compile(rf"ctrl\+g to edit in ({EDITOR})")
ASK_PLACEHOLDER = "Type something else"
ASK_OVERFLOW = re.compile(r"^↑ \d+ more lines?$")


def ask_frame(lines: Sequence[str]) -> int | None:
    """Index of the current Ask heading, bounded by the last horizontal rule."""
    for i in range(len(lines) - 1, -1, -1):
        if SEPARATOR.fullmatch(lines[i]):
            # In plan mode the file of the plan stands above the heading.
            header = i + 2 if i + 1 < len(lines) and ASK_PLAN.fullmatch(lines[i + 1]) else i + 1
            if header < len(lines) and lines[header].startswith(("Ask · ", "Ask  ")):
                return header
            break
    return None


def ask_rule(lines: Sequence[str], header: int) -> int:
    """Index of the rule above a current Ask heading, -1 where the heading is the first row."""
    return header - (2 if header > 1 and ASK_PLAN.fullmatch(lines[header - 1]) else 1)


def ask_action_problem(lines, target):
    """Display is independent of write eligibility. Return only a public reason code."""
    if not valid_ask_target(target):
        return "questionIdentityUnavailable"
    ask = scan_ask_question(lines, keep_answer_rows=True, _evidence=True)
    start = frame_start(lines, ask) if ask else None
    if start is None:
        return "incompleteFrame"
    if ask.get("unanswered"):
        return "reviewUnanswered"
    preceding = [s.strip() for s in lines[:start] if s.strip()]
    if target.get("questions"):
        try:
            bind_ask_questions(ask, target["questions"])
        except BridgeError:
            return "pendingQuestionMismatch"
    elif preceding and not (RECEIPT_TITLE.fullmatch(preceding[0]) and answer_echo(preceding)):
        return "unverifiedHistory"
    if ask["kind"] == "tabbed":
        try:
            tab_position(ask)
        except BridgeError:
            return "tabPositionUnknown"
    if target["attention_id"] is None:
        if not background_ask_frame(lines, ask, target.get("sources", [])):
            return "incompleteBackgroundFrame"
        if ask["kind"] == "review" and not any(
                o.get("current") and o["role"] == "submit" for o in ask["options"]):
            return "reviewCursorNotOnSubmit"
    elif ask.get("_modern") and "sources" in target:
        if not isinstance(target["sources"], list) or "hook" not in target["sources"]:
            return "inputHookMissing"
    if any(o.get("current") and o["role"] == "typeSomething" for o in ask["options"]):
        return "editorOpen"
    return None


def frame_start(lines, ask):
    """Find the top rule, including legacy layouts with an inner separator."""
    if ask.get("_modern"):
        header = ask_frame(lines)
        return ask_rule(lines, header) if header else None
    for i in range(len(lines) - 2, -1, -1):
        if SEPARATOR.fullmatch(lines[i]):
            header = next((s.strip() for s in lines[i + 1:] if s.strip()), "")
            if SIMPLE_HEADER.fullmatch(header) or TAB_BAR_START.match(header):
                return i
    return None


def background_ask_frame(lines, ask, sources):
    """Check the bottom frame in addition to the independent question data."""
    if sources is not None and sources != []:
        return False
    if ask.get("_modern"):
        return sources == [] and bool(ask_frame(lines))

    rows = [s.strip() for s in lines if s.strip()]
    openings = [i for i in range(1, len(rows)) if SEPARATOR.fullmatch(rows[i - 1])
                and (SIMPLE_HEADER.fullmatch(rows[i]) or TAB_BAR_START.match(rows[i]))]
    if not openings or ask["multi_select"]:
        return False
    frame = rows[openings[-1]:]
    options = ask["options"]
    if sum(s.startswith("❯") for s in frame) != 1:
        return False
    if ask["kind"] == "review":
        # Both recorded legacy reviews end at Cancel, without a help footer.
        tabs = ask["tabs"]
        return (bool(tabs) and all(t["answered"] for t in tabs)
                and len(ask["review_answers"]) == len(tabs)
                and [o["index"] for o in options] == [1, 2]
                and frame[-3:] == ["Ready to submit your answers?", "❯ 1. Submit answers", "2. Cancel"])
    if not ask.get("header") or not ask["question"] or not frame[-1].endswith("Esc to cancel"):
        return False
    footer = next((i for i, row in enumerate(frame) if row.startswith("Enter to select")), None)
    if footer is None:
        return False
    hint = " ".join(frame[footer:])
    if not FOOTER_TAIL.fullmatch(hint) or not ("↑/↓ to navigate" in hint or "Tab/Arrow keys to navigate" in hint):
        return False
    # Compare the raw rows too: the legacy parser can otherwise recover a
    # suffix after a repeated number and discard part of the current frame.
    raw = [o["index"] for line in frame[:footer] if (o := parse_ask_option(line))]
    if raw != [o["index"] for o in options]:
        return False
    if ask.get("layout") == "preview":
        if footer < 2 or frame[footer - 1] != "Chat about this" or not SEPARATOR.fullmatch(frame[footer - 2]):
            return False
        choices = options
    else:
        # Old menus number the non-selectable Type/Chat commands separately.
        # The two choices can be 1, 2 followed by commands 4, 5.
        if (len(options) < 4 or [o["role"] for o in options[-2:]] != ["typeSomething", "chatAbout"]
                or any(type(o["index"]) is not int for o in options[-2:])
                or options[-2]["index"] not in (len(options) - 1, len(options))
                or options[-1]["index"] != options[-2]["index"] + 1
                or any(o.get("description") or o.get("draft") for o in options[-2:])):
            return False
        choices = options[:-2]
    return len(choices) >= 2 and all(o["role"] == "option" and o["index"] == i
                                     for i, o in enumerate(choices, 1))


def ask_footer(rows: list[str], tabbed: bool, width: int, *, display_only: bool = False) -> tuple[int, str] | None:
    """Match one recorded footer, including line wraps, at the current frame's width."""
    select = "enter to select · esc to cancel"
    toggle = "space to toggle · esc to cancel"
    confirm = "enter to confirm · esc to cancel"
    switch = ASK_SWITCH if tabbed else ""
    # Complete hints also occur reflowed across rows. Only the abbreviations
    # depend on the width. Bounds were measured by resizing the same ConPTY.
    footers = {
        ASK_NAV + switch + select: "select",
        ASK_NAV + switch + toggle: "toggle",
        ASK_NAV + confirm: "confirm",
        # The review of a single question, which comes up when nothing was ticked.
        **({} if tabbed else {ASK_NAV + ASK_BACK + select: "review"}),
    }
    if 45 <= width <= (68 if tabbed else 52):
        # Below 51 columns tabbed questions drop the switch hint too.
        short = ASK_SWITCH if tabbed and width >= 51 else ""
        footers[short + select] = "select"
        footers[short + toggle] = "toggle"
    elif display_only and not tabbed and 53 <= width <= 65:
        # Retain the previous card contract for reflowed single-select
        # snapshots. The per-key reader must see the navigation hint here.
        footers[select] = "select"
    if 45 <= width <= 53:
        footers[confirm] = "confirm"
    for i in range(max(0, len(rows) - 4), len(rows)):
        tail = rows[i:]
        if not all(tail):
            continue
        text = " ".join(tail)
        if action := footers.get(text):
            return i, action
        if edit := ASK_EDIT.search(text):
            mark = "-- INSERT -- · " if text.startswith("-- ") else ""
            # In vim mode the row ends with the editor, so a name cut short
            # looks like another one. Take only the names that were recorded.
            if mark and edit[1] not in {"Notepad", "Vim", "VS Code"}:
                continue
            for hint, action in ((
                (f"enter to submit · {edit[0]}", "input"), (edit[0], "multi_input"),
            ) if mark else (
                (f"enter to submit · {edit[0]} · esc to cancel", "input"),
                (f"enter to confirm · {edit[0]} · esc to cancel", "multi_input"),
            )):
                whole = mark + ASK_NAV + hint
                fits = width >= len(whole) + 4
                # The navigation hint goes first where the whole does not fit.
                # The vim row of 2.1.346 could also wrap with it.
                if (text == whole and (fits or mark)) or (text == mark + hint and not fits and width >= 45):
                    return i, action
    return None


def ask_tabs(rows: list[str]) -> tuple[int, list[dict[str, Any]]] | None:
    # The tab colours are not available in pane.read. A tick belongs to the
    # label on its left. A wrap between labels removes the three-space gap.
    bar = rows[0]
    for i in range(min(5, len(rows))):
        if i:
            bar += "   " + rows[i]
        match = ASK_TABS.fullmatch(bar)
        if match:
            tabs = []
            for token in re.split(r" {2,}", match[1]):
                label = token.removesuffix(" ✔").strip()
                if not label or "✔" in label or label == "Submit":
                    return None
                tabs.append({"label": label, "answered": token.endswith(" ✔"), "active": False})
            if 2 <= len(tabs) <= 4 and len({t["label"] for t in tabs}) == len(tabs):
                return i + 1, tabs
            break
    return None


def ask_review_rows(lines: list[str], tabs: list[dict[str, Any]]) -> dict[str, list[str]] | None:
    """New reviews show aligned 'header: answer' rows, in tab order, without the questions."""
    if not tabs or not all(t["answered"] for t in tabs):
        return None
    labels = [t["label"] for t in tabs]
    answers: dict[str, list[str]] = {}
    for line in lines:
        label, colon, value = line.partition(":")
        if colon and label in labels:
            if label in answers or label != labels[len(answers)] or not value.strip():
                return None
            answers[label] = [value.strip()]
        elif not answers:
            return None
        else:
            answers[labels[len(answers) - 1]].append(line)
    if len(answers) != len(labels):
        return None
    return answers


def scan_ask_frame(lines: Sequence[str], start: int, keep_answer_rows: bool,
                   evidence: bool = False) -> dict[str, Any] | None:
    """Parse only a complete Ask frame. A cropped question cannot identify a safe answer."""
    rule = ask_rule(lines, start)
    if rule < 0 or not SEPARATOR.fullmatch(lines[rule]):
        return None
    rows = [line.strip() for line in lines[start:]]
    while rows and not rows[-1]:
        rows.pop()
    header = ASK_HEADER.fullmatch(rows[0])
    tabs = []
    body = 1
    if not header:
        bar = ask_tabs(rows)
        if bar is None:
            return None
        body, tabs = bar
    footer = ask_footer(rows, bool(tabs), len(lines[rule].rstrip()), display_only=not evidence)
    if footer is None:
        return None
    bound, action = footer
    # Do not let a partial or duplicated footer become part of a label/draft.
    content = rows[body:bound]
    if any(SEPARATOR.fullmatch(line) or ASK_OVERFLOW.fullmatch(line)
           or line.startswith(("↑/↓ ", "←/→ ", "-- ", "enter to ", "space to toggle", "esc to cancel"))
           for line in content):
        return None
    last = parse_ask_option(content[-1], allow_next=True) if content else None
    submit = last if last and last["index"] is None else None
    if submit:
        if submit["label"] != ("Next" if tabs else "Submit"):
            return None
        submit["role"] = "submit"
        content.pop()

    options = []
    descriptions: list[list[str]] = []
    question_rows = []
    for line in content:
        if not line:
            continue
        option = parse_ask_option(line, editing=action == "input")
        if option:
            if option["index"] != len(options) + 1 or option["index"] > 9:
                return None
            options.append(option)
            descriptions.append([])
        elif line.startswith("❯") or re.match(r"^\d+\.\s", line):
            return None
        elif options:
            descriptions[-1].append(line)
        else:
            question_rows.append(line)
    cursors = sum(o["current"] for o in options) + bool(submit and submit["current"])
    if not question_rows or not options or cursors != 1:
        return None
    if [o["label"] for o in options] == ["Submit answers", "Cancel"]:
        if (submit or any(descriptions) or action != ("select" if tabs else "review")
                or any("checked" in o for o in options)):
            return None
        answers = ask_review_rows(question_rows, tabs or [{"label": header[1], "answered": True}])
        if not answers:
            return None
        options[0]["role"], options[1]["role"] = "submit", "cancel"
        result = {
            "kind": "review", "question": "Review your answers", "tabs": tabs,
            "multi_select": False, "options": options,
            "review_answers": {k: fold_wrapped(v) for k, v in answers.items()},
            **({"unanswered": True} if any(v == ["Not answered"] for v in answers.values()) else {}),
        }
        if evidence:
            result["_modern"] = True
        if keep_answer_rows:
            result["review_answer_rows"] = answers
        return result

    multi = submit is not None
    if len(options) < 3 or any(("checked" in o) != multi for o in options):
        return None
    free = options[-1]
    expected = "toggle" if multi else "select"
    if free["current"]:
        expected = "multi_input" if multi else "input"
    elif submit and submit["current"]:
        expected = "confirm"
    if action != expected or free.get("checked"):
        return None
    for option, detail in zip(options[:-1], descriptions[:-1]):
        if tabs and not multi and option["label"].endswith(" ✔"):
            option["label"] = option["label"].removesuffix(" ✔")
            # A prior single-choice selection is visible independently of the
            # cursor. Keep it in the public fingerprint, without changing kind.
            option["checked"] = True
        if not option["label"] or ask_role(option["label"]) != "option":
            return None
        option["role"] = "option"
        if detail:
            option["description"] = fold_wrapped(detail)
    free["role"] = "typeSomething"
    if free["label"] != ASK_PLACEHOLDER or descriptions[-1]:
        # No separator or Chat row in this layout. Only the focused last
        # numbered row with the measured editor footer can hold a draft.
        if action != "input":
            return None
        draft = [free["label"], *descriptions[-1]]
        free["draft"] = fold_wrapped(draft)
        if keep_answer_rows:
            free["draft_rows"] = draft
    if submit:
        options.append(submit)
    question_rows = question_body_rows(question_rows)
    question = fold_wrapped([row.strip() for row in question_rows])
    if not question:
        return None
    return {
        "kind": "tabbed" if tabs else "single", "multi_select": multi, "tabs": tabs,
        "question": question, "options": options,
        "header": header[1] if header else active_tab(tabs, question),
        **({"_modern": True, "_question_rows": question_rows,
            "_option_rows": [[option["label"], *descriptions[i]] for i, option in enumerate(options)
                             if option["role"] == "option"]} if evidence else {}),
    }


def active_tab(tabs: list[dict[str, Any]], question: str) -> str | None:
    lower = question.lower()
    matching = [tab for tab in tabs if tab["label"].lower() in lower]
    active_label = matching[0]["label"] if len(matching) == 1 else next(
        (tab["label"] for tab in tabs if not tab["answered"]), None
    )
    for tab in tabs:
        tab["active"] = tab["label"] == active_label
    return active_label


def scan_ask_question(lines: Sequence[str], *, keep_answer_rows: bool = False,
                      _evidence: bool = False) -> dict[str, Any] | None:
    normalized = [line.rstrip("\r ") for line in lines]
    frame = ask_frame(normalized)
    if frame is not None:
        return scan_ask_frame(normalized, frame, keep_answer_rows, _evidence)
    footer_index = max(
        (i for i, line in enumerate(normalized) if FOOTER.search(line) or VIM_FOOTER_START.match(line)),
        default=-1,
    )
    # The mode marker can precede a row containing Enter to select, or push
    # that chord itself across rows. Include the marker in footer validation.
    footer_body_index = footer_index
    previous = footer_index - 1
    while previous >= 0 and not normalized[previous].strip():
        previous -= 1
    if previous >= 0 and VIM_FOOTER_START.match(normalized[previous]):
        footer_index = previous
    footer_text = ""
    if footer_index >= 0:
        # Skip exactly the blank gap already crossed while finding the mode
        # marker; blanks after the actual footer still terminate its block.
        footer_end = footer_body_index
        while footer_end < len(normalized) and normalized[footer_end].strip():
            footer_end += 1
        if any(line.strip() for line in normalized[footer_end:]):
            return None
        footer_text = " ".join(line.strip() for line in normalized[footer_index:footer_end])
    if footer_index >= 0 and (FOOTER_TAIL.fullmatch(footer_text) is None or FOOTER.search(footer_text) is None):
        return None
    bound = footer_index if footer_index >= 0 else len(normalized)
    preview = PREVIEW_FOOTER.search(footer_text) is not None
    hits: list[tuple[int, dict[str, Any]]] = []
    for index, line in enumerate(normalized[:bound]):
        parsed = parse_ask_option(line)
        if parsed is not None:
            hits.append((index, parsed))
    if not hits:
        return None
    cluster_start = len(hits) - 1
    for index in range(len(hits) - 2, -1, -1):
        left = hits[index][1].get("index")
        right = hits[index + 1][1].get("index")
        between = normalized[hits[index][0] + 1 : hits[index + 1][0]]
        if (
            any(FOOTER.search(line) or READY.match(line) or SIMPLE_HEADER.match(line) for line in between)
            or isinstance(left, int) and isinstance(right, int) and left >= right
        ):
            break
        cluster_start = index
    cluster = hits[cluster_start:]
    if not any(option["index"] is not None for _, option in cluster):
        return None
    if sum(bool(option["current"]) for _, option in cluster) != 1:
        return None
    current_offset = next(index for index, (_, option) in enumerate(cluster) if option["current"])
    if current_offset > 0:
        previous_index = cluster[current_offset - 1][1].get("index")
        current_index = cluster[current_offset][1].get("index")
        if isinstance(previous_index, int) and isinstance(current_index, int) and previous_index >= current_index:
            cluster = cluster[current_offset:]
    first_option_index = cluster[0][0]
    open_separator = max(
        (i for i in range(first_option_index) if SEPARATOR.match(normalized[i])),
        default=-1,
    )
    prefix = normalized[open_separator + 1 : first_option_index]
    tabs: list[dict[str, Any]] = []
    tab_offset = -1
    header_offset = -1
    for offset, line in enumerate(prefix):
        if offset <= tab_offset:
            continue
        tab_end = offset
        tab_text = line
        match = TAB_BAR.match(tab_text) if TAB_BAR_START.match(line) else None
        if match is None and TAB_BAR_START.match(line):
            # Stop at a blank row or the tab bar's closing arrow, and keep the
            # final row's offset so no tab text becomes part of the question.
            while tab_end + 1 < len(prefix) and prefix[tab_end + 1].strip():
                tab_end += 1
                tab_text = f"{tab_text.rstrip()} {prefix[tab_end].strip()}"
                match = TAB_BAR.match(tab_text)
                if match is not None:
                    break
        # A joined bar includes Submit; a question may also end with an arrow.
        if match and tab_end > offset and not re.search(r"✔\s+Submit", match.group(1)):
            match = None
        if match:
            tokens = list(TAB_TOKEN.finditer(match.group(1)))
            if not tokens or TAB_TOKEN.sub("", match.group(1)).strip():
                return None
            tabs = [
                {
                    "label": token.group(2).strip(),
                    "answered": token.group(1) in {"☑", "☒"},
                    "active": False,
                }
                for token in tokens
                if token.group(2) and token.group(2).strip() != "Submit"
            ]
            tab_offset = tab_end
            continue
        if SIMPLE_HEADER.match(line):
            header_offset = offset
    ready_index = first_option_index - 1
    while ready_index >= 0 and not normalized[ready_index].strip():
        ready_index -= 1
    is_review = ready_index >= 0 and READY.match(normalized[ready_index]) is not None
    # Newer Claude Code: a "Review your answers" heading, then Submit answers /
    # Cancel, and no "Ready to submit" row.
    heading_index = -1
    if not is_review:
        first_content = max(tab_offset, header_offset) + 1
        heading_index = next(
            (offset for offset in range(first_content, len(prefix))
             if prefix[offset].strip()),
            -1,
        )
        if heading_index >= 0 and REVIEW_HEADING.match(prefix[heading_index]) is None:
            heading_index = -1
        if heading_index >= 0:
            labels = [parsed["label"] for _, parsed in cluster]
            if labels != ["Submit answers", "Cancel"]:
                return None
    if is_review:
        question = normalized[ready_index]
        kind = "review"
    elif heading_index >= 0:
        question = prefix[heading_index].strip()
        kind = "review"
    else:
        content_start = max(tab_offset, header_offset) + 1
        question_lines = [line.strip() for line in prefix[content_start:] if line.strip()]
        if not question_lines:
            return None
        question_lines = question_body_rows(question_lines)
        question = fold_wrapped([row.strip() for row in question_lines])
        if tabs:
            kind = "tabbed"
        else:
            if footer_index < 0 or "↑/↓ to navigate" not in footer_text:
                return None
            kind = "single"
    if tabs and kind != "review":
        active_tab(tabs, question)
    options: list[dict[str, Any]] = []
    option_blocks: list[list[str]] = []
    for position, (line_index, parsed) in enumerate(cluster):
        end = cluster[position + 1][0] if position + 1 < len(cluster) else bound
        if preview and kind != "review":
            # No descriptions here: the rows beside and below an option are its
            # label wrapped in the 30-cell column, or the preview frame.
            cleaned = parse_ask_option(preview_column(normalized[line_index]))
            if cleaned is None:
                return None
            label = cleaned["label"]
            label_rows = [label]
            for line in normalized[line_index + 1 : end]:
                if SEPARATOR.match(line):
                    break
                more = preview_column(line)
                if more:
                    label_rows.append(more)
                    label = join_wrapped(label, more)
            label_rows[-1] = TRAILING_TICK.sub("", label_rows[-1])
            option_blocks.append(label_rows)
            parsed["label"] = TRAILING_TICK.sub("", label)
            parsed["role"] = ask_role(parsed["label"], legacy=True)
            options.append(parsed)
            continue
        detail = [line.strip() for line in normalized[line_index + 1 : end]
                  if line.strip() and not SEPARATOR.match(line)]
        option_blocks.append([parsed["label"], *detail])
        description = fold_wrapped(detail)
        parsed["role"] = ask_role(parsed["label"], legacy=True)
        if heading_index >= 0 and parsed["role"] == "option" and parsed["label"] == "Cancel":
            parsed["role"] = "cancel"
        if description:
            parsed["description"] = description
        options.append(parsed)
    if (kind != "review" and not preview and len(cluster) >= 2
            and not any("checked" in option for option in options)
            and options[-1]["role"] == "chatAbout"):
        # A free-input row that holds typed text no longer says "Type something.",
        # but it is still the row right above the rule that sets Chat about this
        # apart. Told apart by that position, the typed text is its draft.
        free_line = cluster[-2][0]
        free = options[-2]
        rule = any(SEPARATOR.match(line) for line in normalized[free_line + 1 : cluster[-1][0]])
        if rule and type(free.get("index")) is int and free["role"] in {"option", "chatAbout"}:
            rows = []
            for line in normalized[free_line + 1 : cluster[-1][0]]:
                if SEPARATOR.match(line):
                    break
                if line.strip():
                    rows.append(line.strip())
            free["role"] = "typeSomething"
            free.pop("description", None)
            draft_rows = [free["label"], *rows]
            free["draft"] = fold_wrapped(draft_rows)
            if keep_answer_rows:
                free["draft_rows"] = draft_rows
    result: dict[str, Any] = {
        "kind": kind,
        "multi_select": any("checked" in option for option in options),
        "tabs": [] if kind == "single" else tabs,
        "question": question,
        "options": options,
    }
    if preview and kind != "review":
        result["layout"] = "preview"
    if _evidence and kind != "review":
        result["_question_rows"] = question_lines
        result["_option_rows"] = [block for opt, block in zip(options, option_blocks, strict=True)
                                  if opt["role"] == "option"]
    if kind == "review":
        questions = {}
        rows = parse_review_answer_rows(
            normalized[open_separator + 1 : ready_index] if is_review
            else prefix[heading_index + 1 :], question_rows=questions)
        if _evidence:
            result["_review_questions"] = questions
        if not rows:
            return None
        result["review_answers"] = {question: fold_wrapped(review_choice_rows(answer))
                                    for question, answer in rows.items()}
        if keep_answer_rows:
            result["review_answer_rows"] = rows
    elif tabs:
        result["header"] = next((tab["label"] for tab in tabs if tab["active"]), None)
    else:
        header_match = next((SIMPLE_HEADER.match(line) for line in prefix if SIMPLE_HEADER.match(line)), None)
        if header_match:
            result["header"] = header_match.group(1).strip()
    return result

def review_choice_rows(rows: Sequence[str]) -> list[str]:
    return [re.sub(r"^☑\s*", "", rows[0]), *rows[1:]]


def parse_review_answers(lines: Sequence[str]) -> dict[str, str]:
    return {question: fold_wrapped(review_choice_rows(answer))
            for question, answer in parse_review_answer_rows(lines).items()}


def parse_review_answer_rows(lines: Sequence[str], *,
                             question_rows: dict[str, list[str]] | None = None) -> dict[str, list[str]]:
    rows: list[str] = []
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("│"):
            # A wrapped question is framed by a bar, its rows indented under the bullet.
            stripped = stripped[1:].strip()
        if stripped:
            rows.append(stripped)
    # Answers on rows of their own ("● question" then "→ answer") never carry the
    # one-row "▪ question → answer" form, so a question may contain an arrow.
    inline_form = not any(row.startswith("→") for row in rows)
    answers: dict[str, list[str]] = {}
    question: str | None = None
    answer: list[str] | None = None
    parts = []
    for row in rows:
        if row[0] in "▪●":
            if question is not None and answer is not None:
                answers[question] = answer
            question, answer = None, None
            inline = re.match(r"^[▪●]\s*(.+?)\s*→\s*(.+)$", row) if inline_form else None
            if inline:
                answers[inline.group(1).strip()] = [inline.group(2).strip()]
                continue
            text = row[1:].strip()
            question = text or None
            parts = [text]
        elif row[0] == "→":
            value = re.match(r"^→\s*(.+)$", row)
            if question is not None and answer is None and value:
                answer = [value.group(1).strip()]
                if question_rows is not None:
                    question_rows[question] = parts
        elif answer is not None:
            answer.append(row)
        elif question is not None:
            question = join_wrapped(question, row)
            parts.append(row)
    if question is not None and answer is not None:
        answers[question] = answer
    return answers
def parse_ask_option(line: str, *, allow_next: bool = False, editing: bool = False) -> dict[str, Any] | None:
    stripped = line.lstrip()
    current = stripped.startswith("❯")
    if current:
        stripped = stripped[1:].lstrip()
    elif stripped.startswith(("▪", "●", "→")):
        return None
    # A checkbox-shaped prefix in the focused single-select editor is text.
    match = NUMBERED.match(stripped)
    if match:
        editor = editing and current
        result: dict[str, Any] = {
            "index": int(match.group(1)),
            "label": stripped.partition(".")[2].strip() if editor else match.group(3).rstrip(),
            "current": current,
        }
        if match.group(2) and not editor:
            result["checked"] = match.group(2) == "✔"
        return result
    if stripped == "Submit" or (allow_next and stripped == "Next"):
        return {"index": None, "label": stripped, "current": current}
    return None
def ask_role(label: str, *, legacy: bool = False) -> str:
    normalized = label.lower().rstrip(".")
    if normalized == "type something" or (not legacy and normalized == ASK_PLACEHOLDER.lower()):
        return "typeSomething"
    if normalized == "chat about this":
        return "chatAbout"
    if normalized in {"submit", "submit answers"}:
        return "submit"
    return "option"
