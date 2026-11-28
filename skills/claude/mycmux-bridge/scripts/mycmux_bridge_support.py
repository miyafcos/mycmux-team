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
AGENT_KINDS = ("claude", "codex", "claude-codex", "grok", "shell")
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

    def __init__(self, kind: str, message: str):
        super().__init__(message)
        self.kind = kind


class BridgeBase:
    def __init__(
        self,
        request: Callable[[str, dict[str, Any]], Any],
        *,
        sleep: Callable[[float], None] = time.sleep,
        observations: int = DEFAULT_OBSERVATIONS,
        poll_seconds: float = DEFAULT_POLL_SECONDS,
    ) -> None:
        self.request = request
        self.sleep = sleep
        self.observations = max(1, observations)
        self.poll_seconds = max(0.0, poll_seconds)
        self._ask_input_revisions: dict[str, int] = {}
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
        return [epoch, self._input_revision(state), question_id, ask_fingerprint(ask)]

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

    def answer_ask(self, session_id: str, answers: dict[str, Any]) -> dict[str, Any]:
        try:
            return self._answer_ask(session_id, answers)
        finally:
            self._ask_input_revisions.pop(session_id, None)
    def _answer_ask(self, session_id: str, answers: dict[str, Any]) -> dict[str, Any]:
        tab_id = self._exact_registry_entry(session_id)["tab_id"]
        if not isinstance(answers, dict) or not answers:
            raise BridgeError("prompt_changed", "answers must be a non-empty JSON object")
        answered: dict[str, Any] = {}
        state, _, ask = self._observe_ask(session_id)
        self._ask_input_revisions[session_id] = self._input_revision(state)
        observed_choices = (
            self._resume_review_choices(session_id, tab_id, state, ask) if ask["kind"] == "review" else {}
        )
        typed_answers: dict[str, str] = {}
        evidence_identity = None
        steps = 0
        max_steps = max(8, len(answers) * 12)
        while steps < max_steps:
            if evidence_identity is not None:
                self._ensure_ask_evidence(session_id, state, evidence_identity)
            prompt_hash = ask_fingerprint(ask)
            if ask["kind"] == "review":
                # A call that starts on the review screen supplies its expected
                # labels or free text directly, using the same answer types.
                expected = answers if steps == 0 else answered
                if not review_matches_answers(
                    ask, expected, answers, observed_choices, typed_answers=typed_answers,
                ):
                    raise BridgeError("prompt_changed", "review answers do not match the requested answers")
                if (any(option.get("role") == "cancel" for option in ask["options"])
                        and len(ask["review_answers"]) != len(ask.get("tabs") or [])):
                    # The newer review lists every question; a short list means a
                    # line was not read, and Submit would send what was not checked.
                    raise BridgeError("prompt_changed", "the review shows fewer answers than questions")
                submit_rows = [
                    option["index"] for option in ask["options"]
                    if option.get("role") == "submit" and type(option.get("index")) is int
                    and 1 <= option["index"] <= 9
                ]
                if len(submit_rows) != 1:
                    raise BridgeError("prompt_changed", "review screen has no single Submit row")
                self._send_ask_digit(
                    session_id, str(submit_rows[0]), state, prompt_hash,
                    expected_tab_id=tab_id if steps == 0 else None,
                )
                _, _, after_submit = self._await_ask_change(
                    session_id,
                    state,
                    prompt_hash,
                    "review submission",
                    allow_close=True,
                )
                if after_submit is not None:
                    raise BridgeError("verification_unavailable", "review submission did not close")
                return self._result("observed_delivered", session_id, "AskUserQuestion submitted")
            screen_question = ask["question"]
            question = match_question(list(answers), screen_question)
            if question is None:
                raise BridgeError(
                    "prompt_changed", f"no answer supplied for on-screen question: {screen_question}")
            if question in answered:
                # The same wording on a later tab: the answer given belongs to the
                # first one, so nothing is typed or pressed for this one.
                raise BridgeError(
                    "prompt_changed", f"no answer supplied for on-screen question: {screen_question}")
            answer = answers[question]
            if isinstance(answer, dict):
                text = self._free_text_of(ask, answer)
                evidence_identity = self._question_identity(state)
                state, ask = self._answer_free_text(session_id, ask, state, text, evidence_identity)
                answered[question] = {"text": text}
                if evidence_identity[1] is not None:
                    typed_answers[question] = text
                steps += 1
                if ask is None:
                    return self._result("observed_delivered", session_id, "single AskUserQuestion resolved")
                continue
            if ask["multi_select"]:
                evidence_identity = self._question_identity(state)
                if evidence_identity[1] is None:
                    raise BridgeError("prompt_changed", "AskUserQuestion ID is required to verify multiple selections")
                self._ensure_ask_evidence(session_id, state, evidence_identity)
                choices = answer if isinstance(answer, list) else [answer]
                selected = self._validate_choices(ask, choices)
                desired = set(selected)
                current = ask
                toggle_indices = [
                    option["index"]
                    for option in current["options"]
                    if option.get("role") == "option"
                    and isinstance(option.get("index"), int)
                    and bool(option.get("checked")) != (option["index"] in desired)
                ]
                toggle_indices.sort(key=lambda index: index in desired)
                for index in toggle_indices:
                    expected_checked = index in desired
                    if bool(option_by_index(current, index).get("checked")) == expected_checked:
                        continue
                    current_hash = ask_fingerprint(current)
                    self._send_ask_digit(session_id, str(index), state, current_hash)
                    state, _, current = self._await_ask_change(
                        session_id,
                        state,
                        current_hash,
                        "multiSelect toggle",
                        evidence_identity=evidence_identity,
                    )
                    if option_by_index(current, index).get("checked") != expected_checked:
                        raise BridgeError("verification_unavailable", "multiSelect toggle was not observed")
                    steps += 1
                checked = {
                    option["index"]
                    for option in current["options"]
                    if option.get("role") == "option" and option.get("checked") is True
                }
                if checked != desired:
                    raise BridgeError("prompt_changed", "multiSelect choices do not match the request")
                labels = [option_by_index(current, index)["label"] for index in selected]
                answered[question] = labels
                options = [option["label"] for option in current["options"] if option["role"] == "option"]
                state, ask = self._move_to_submit_and_enter(session_id, current, state, evidence_identity)
                observed_choices[compact(question)] = {"options": options, "selected": labels}
                self._remember_review_choices(session_id, tab_id, state, ask, observed_choices)
                steps += 1
                continue
            choice = self._validate_choices(ask, [answer])[0]
            answered[question] = option_by_index(ask, choice)["label"]
            if ask.get("layout") == "preview":
                # A digit only moves the cursor here; Enter selects. The move is
                # skipped when the cursor already sits on the choice, and it is
                # verified on screen before Enter goes.
                current = ask
                if option_by_index(current, choice).get("current") is not True:
                    self._send_ask_digit(session_id, str(choice), state, prompt_hash)
                    steps += 1
                    state, _, current = self._await_ask_change(
                        session_id, state, prompt_hash, "preview cursor movement", evidence_identity=evidence_identity)
                    if current is None or option_by_index(current, choice).get("current") is not True:
                        raise BridgeError("verification_unavailable", "preview cursor movement was not observed")
                current_hash = ask_fingerprint(current)
                self._send_ask_key(session_id, "enter", state, current_hash)
                steps += 1
                state, _, ask = self._await_ask_change(
                    session_id,
                    state,
                    current_hash,
                    "preview selection",
                    allow_close=current["kind"] == "single",
                    evidence_identity=evidence_identity,
                )
                if ask is None:
                    return self._result("observed_delivered", session_id, "single AskUserQuestion resolved")
                continue
            self._send_ask_digit(session_id, str(choice), state, prompt_hash)
            steps += 1
            state, _, ask = self._await_ask_change(
                session_id,
                state,
                prompt_hash,
                "single-choice response",
                allow_close=ask["kind"] == "single",
                evidence_identity=evidence_identity,
            )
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
        if free_text_row(ask) is None:
            raise BridgeError("prompt_changed", "this question does not take free text")
        return answer["text"].strip()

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
        question_key = compact(ask["question"])
        prompt_hash = ask_fingerprint(ask)
        # Before any key: a text that pushes the question off the top of the
        # screen cannot be read back, so it would be typed and left in the field.
        _, seen, checked = self._observe_ask(session_id)
        if ask_fingerprint(checked) != prompt_hash:
            raise BridgeError("prompt_changed", "the question changed before the text was typed")
        if not free_text_fits(seen, index, text):
            raise BridgeError("prompt_changed", FREE_TEXT_TOO_LONG)
        if row.get("current") is not True:
            self._send_ask_digit(session_id, str(index), state, prompt_hash)
            state, _, ask = self._await_ask_change(
                session_id, state, prompt_hash, "free-text row focus",
                seconds=FREE_TEXT_FOCUS_SECONDS, evidence_identity=evidence_identity)
            focused = free_text_row(ask) if ask is not None else None
            if (ask is None or ask["kind"] != kind or compact(ask["question"]) != question_key
                    or focused is None or focused["index"] != index):
                raise BridgeError("prompt_changed", "the question changed while the free-text row was focused")
            if focused.get("current") is not True:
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
            if (observed["kind"] != kind or compact(observed["question"]) != question_key
                    or len(rows) != 1):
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
                    self._send_ask_key(session_id, "enter", observed_state, typed_hash)
                except BridgeError as exc:
                    if exc.kind in {"prompt_changed", "stale_target"}:
                        raise BridgeError("residue_remains", f"{exc}; Enter was not sent") from exc
                    raise
                after_state, _, after = self._await_ask_change(
                    session_id, observed_state, typed_hash, "free-text submission",
                    allow_close=kind == "single", evidence_identity=evidence_identity)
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
        latest_state, _, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before text response")
        row = free_text_row(latest_ask)
        if row is None or row.get("current") is not True:
            raise BridgeError("prompt_changed", "cursor is not on the free-text row")
        expected_input_revision = self._ask_input_revision(session_id)
        result = self.request(
            "pane.send_text",
            self._send_args(
                session_id,
                text=text,
                state=latest_state,
                require_attention=not screen_evidence_only(latest_state),
                expected_input_revision=expected_input_revision,
            ),
        )
        if not accepted_write(result):
            raise BridgeError("write_failed", "AskUserQuestion text write was rejected")
        self._ask_input_revisions[session_id] = expected_input_revision + 1
    def _move_to_submit_and_enter(
        self,
        session_id: str,
        ask: dict[str, Any],
        state: dict[str, Any],
        evidence_identity: tuple[int, str | None],
    ) -> tuple[dict[str, Any], dict[str, Any]]:
        options = ask["options"]
        current_positions = [index for index, option in enumerate(options) if option["current"]]
        submit_positions = [index for index, option in enumerate(options) if option["role"] == "submit"]
        if len(current_positions) != 1 or len(submit_positions) != 1:
            raise BridgeError("prompt_changed", "multiSelect cursor or Submit row is ambiguous")
        moves = submit_positions[0] - current_positions[0]
        if moves < 0:
            raise BridgeError("prompt_changed", "multiSelect Submit row is above the cursor")
        current = ask
        for _ in range(moves):
            current_hash = ask_fingerprint(current)
            self._send_ask_key(session_id, "down", state, current_hash)
            state, _, advanced = self._await_ask_change(
                session_id,
                state,
                current_hash,
                "multiSelect cursor movement",
                evidence_identity=evidence_identity,
            )
            if advanced is None or cursor_position(advanced) != cursor_position(current) + 1:
                raise BridgeError("verification_unavailable", "multiSelect cursor movement was not observed")
            current = advanced
        current_hash = ask_fingerprint(current)
        self._send_ask_key(session_id, "enter", state, current_hash)
        state, _, review = self._await_ask_change(
            session_id,
            state,
            current_hash,
            "multiSelect review",
            evidence_identity=evidence_identity,
        )
        if review is None or review["kind"] != "review":
            raise BridgeError("verification_unavailable", "multiSelect review screen was not observed")
        # The screen read and canonical state are separate observations.
        state = self._status_entry(session_id)
        self._ensure_ask_evidence(session_id, state, evidence_identity)
        return state, review
    def _await_ask_change(
        self,
        session_id: str,
        before_state: dict[str, Any],
        previous_hash: str,
        action: str,
        *,
        allow_close: bool = False,
        seconds: float | None = None,
        evidence_identity: tuple[int, str | None] | None = None,
    ) -> tuple[dict[str, Any], list[str], dict[str, Any] | None]:
        closed_state: dict[str, Any] | None = None
        # By count, unless a time is given: then by that time (a loaded PC answers late),
        # with a count as the other bound so a no-op sleep still ends.
        passes = FREE_TEXT_MAX_PASSES if seconds is not None else self.observations
        deadline = time.monotonic() + seconds if seconds is not None else None
        for _ in range(passes):
            if deadline is not None and time.monotonic() > deadline:
                break
            try:
                observed = self._observe_ask(session_id)
            except BridgeError:
                if evidence_identity is not None and not allow_close:
                    self._ensure_ask_evidence(session_id, self._status_entry(session_id), evidence_identity)
                if allow_close:
                    try:
                        state = self._status_entry(session_id)
                        self._ensure_same_session(before_state, state)
                    except BridgeError:
                        self.sleep(self.poll_seconds)
                        continue
                    if state_transition_signature(state) != state_transition_signature(before_state):
                        closed_state = state
                    elif screen_evidence_only(before_state) and scan_ask_question(
                            self.read(session_id)["lines"]) is None:
                        closed_state = state
                self.sleep(self.poll_seconds)
                continue
            if evidence_identity is not None:
                self._ensure_ask_evidence(session_id, observed[0], evidence_identity)
            if ask_fingerprint(observed[2]) != previous_hash:
                return observed
            self.sleep(self.poll_seconds)
        if allow_close and closed_state is not None:
            return closed_state, [], None
        raise BridgeError("verification_unavailable", f"{action} did not advance")
    def _send_ask_digit(
        self,
        session_id: str,
        digit: str,
        state: dict[str, Any],
        expected_prompt_hash: str,
        *,
        expected_tab_id: str | None = None,
    ) -> None:
        if len(digit.encode("ascii", errors="ignore")) != 1 or digit not in "123456789":
            raise BridgeError("prompt_changed", "AskUserQuestion choice must be one digit")
        latest_state, latest_screen, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if any(option["current"] and option["role"] == "typeSomething" for option in latest_ask["options"]):
            raise BridgeError("verification_unavailable", "cursor is on the free-text row")
        if ask_input_active(latest_screen):
            # A row that holds typed text can look like a plain choice (no rule above
            # Chat about this to tell it by); the footer still says a field is open.
            raise BridgeError("verification_unavailable", "an input field is open; a digit would be typed into it")
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before response")
        if expected_tab_id is not None and self._exact_registry_entry(session_id)["tab_id"] != expected_tab_id:
            raise BridgeError("stale_target", "AskUserQuestion tab changed before review submission")
        expected_input_revision = self._ask_input_revision(session_id)
        result = self.request(
            "pane.send_text",
            self._send_args(
                session_id,
                text=digit,
                state=latest_state,
                require_attention=not screen_evidence_only(latest_state),
                expected_input_revision=expected_input_revision,
            ),
        )
        if not accepted_write(result):
            raise BridgeError("write_failed", "AskUserQuestion digit write was rejected")
        self._ask_input_revisions[session_id] = expected_input_revision + 1
    def _send_ask_key(
        self,
        session_id: str,
        key: str,
        state: dict[str, Any],
        expected_prompt_hash: str,
    ) -> None:
        latest_state, _, latest_ask = self._observe_ask(session_id)
        self._ensure_same_target(state, latest_state)
        if ask_fingerprint(latest_ask) != expected_prompt_hash:
            raise BridgeError("prompt_changed", "AskUserQuestion prompt changed before key response")
        expected_input_revision = self._ask_input_revision(session_id)
        result = self.request(
            "pane.send_text",
            self._send_args(
                session_id,
                text="",
                key=key,
                state=latest_state,
                require_attention=not screen_evidence_only(latest_state),
                expected_input_revision=expected_input_revision,
            ),
        )
        if not confirmed_key_write(result):
            raise BridgeError("write_failed", f"AskUserQuestion {key} write was not confirmed")
        self._ask_input_revisions[session_id] = expected_input_revision + 1
    def _observe_ask(self, session_id: str) -> tuple[dict[str, Any], list[str], dict[str, Any]]:
        state = self._status_entry(session_id)
        view = state.get("view")
        attention = view.get("attention") if isinstance(view, dict) else None
        expected_attention = attention.get("kind") if isinstance(attention, dict) else None
        if expected_attention == "none":
            # mycmux notices a question only on a tab it renders; a background
            # seat stays at "none". Then the parsed question on screen is the
            # evidence, and every send is locked to "no attention" instead.
            screen = self.read(session_id)["lines"]
            ask = scan_ask_question(screen, keep_answer_rows=True)
            if ask is None:
                raise BridgeError("stale_target", "target attention is not an AskUserQuestion")
            self._ensure_sendable(state, expected_attention)
            return state, screen, ask
        if expected_attention not in {"input", "approval"}:
            raise BridgeError("stale_target", "target attention is not an AskUserQuestion")
        self._ensure_sendable(state, expected_attention)
        screen = self.read(session_id)["lines"]
        ask = scan_ask_question(screen, keep_answer_rows=True)
        if ask is None:
            raise BridgeError("verification_unavailable", "AskUserQuestion screen could not be parsed")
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
            if not isinstance(choice, int) or choice not in available or not 1 <= choice <= 9:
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
    def _ensure_sendable(self, state: dict[str, Any], expected_attention: str) -> None:
        view = state.get("view")
        if not isinstance(view, dict):
            raise BridgeError("verification_unavailable", "canonical state omitted view")
        if view.get("lifecycle") != "alive" or view.get("health") != "fresh":
            raise BridgeError("stale_target", "target is not alive and fresh")
        attention = view.get("attention")
        if not isinstance(attention, dict) or attention.get("kind") != expected_attention:
            raise BridgeError("stale_target", f"target attention is not {expected_attention}")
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
            raise BridgeError("stale_target", "attention id changed")
    def _send_args(
        self,
        session_id: str,
        *,
        text: str,
        state: dict[str, Any],
        key: str | None = None,
        require_attention: bool = False,
        expected_input_revision: int | None = None,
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
    ("Codex", re.compile(r"^\s*›(?:[ \t\xa0]+(.*))?$")),
    ("Claude Code", re.compile(r"^\s*[>❯](?:[ \t\xa0]+(.*))?$")),
    ("PowerShell", re.compile(r"^\s*PS(?: [^>\r\n]*)?>[ \t]*(.*)$")),
    ("cmd", re.compile(r"^\s*[A-Za-z]:[\\/][^>\r\n]*>[ \t]*(.*)$")),
    ("shell", re.compile(r"^\s*(?:[\w.-]+@[\w.-]+(?::[^$#\r\n]*)?)?[$#](?:[ \t]+(.*))?$")),
)

def current_input_line(lines: Sequence[str]) -> tuple[int, str, str] | None:
    """Locate the last recognizable prompt; retain wrapped input below it."""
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

    def occurrences(screen: Sequence[str]) -> int:
        input_line = current_input_line(screen)
        area = input_line[2] if input_line is not None else "\n".join(screen)
        if input_line is not None:
            input_rows = []
            for row in area.split("\n"):
                if "\u2500" in row and re.fullmatch(r"[\s\u2500]+", row):
                    break
                input_rows.append(row)
            area = "\n".join(input_rows)
            first = input_rows[0].strip() if input_rows else ""
            if re.fullmatch(
                r"\[(?:Pasted Content \d+ chars|Pasted text #\d+ \+\d+ lines)\]",
                first,
            ):
                return 1
        compact_area = re.sub(r"\s+", "", area)
        if input_line is None:
            return compact_area.count(compact_text)
        if len(compact_text) > 40 and len(compact_area) >= 40 and compact_text.endswith(compact_area):
            return 1
        # A wrapped body must start on the input line, not in a footer/output below it.
        first_line_length = len(re.sub(r"\s+", "", area.partition("\n")[0]))
        return sum(match.start() < first_line_length
                   for match in re.finditer(re.escape(compact_text), compact_area))

    count = occurrences(lines)
    return count > (occurrences(baseline) if baseline is not None else 0)

def accepted_write(result: Any) -> bool:
    return isinstance(result, dict) and result.get("sent") is not False and result.get("ok") is not False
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
def review_matches_answers(
    ask: dict[str, Any],
    answered: dict[str, Any],
    requested: dict[str, Any],
    observed_choices: dict[str, Any] | None = None,
    *,
    typed_answers: dict[str, str] | None = None,
) -> bool:
    """Compare whole answers. Only observed checkbox choices can form a set."""
    review = ask.get("review_answers")
    if not isinstance(review, dict) or set(answered) != set(requested):
        return False
    screen_keys = {question: match_question(list(review), question) for question in requested}
    matched = set(screen_keys.values())
    if None in matched or not len(matched) == len(review) == len(requested):
        return False
    answer_rows = ask.get("review_answer_rows", {})
    for question, expected in answered.items():
        key = screen_keys[question]
        actual = review[key]
        rows = answer_rows.get(key, [actual])
        if isinstance(expected, dict):
            if set(expected) != {"text"} or free_text_problem(expected["text"]) is not None:
                return False
            text = expected["text"].strip()
            verified_input = typed_answers is not None and typed_answers.get(question) == text
            if not wrapped_text_matches(rows, text, verified_input=verified_input):
                return False
        elif isinstance(expected, str):
            if not wrapped_text_matches(review_choice_rows(rows), expected):
                return False
        elif isinstance(expected, list) and expected and all(isinstance(label, str) for label in expected):
            evidence = (observed_choices or {}).get(compact(question))
            if not confirmed_review_choices(actual, expected, evidence):
                return False
        else:
            return False
    return True


def review_choice_fields(evidence: Any) -> tuple[list[str], list[str]] | None:
    if type(evidence) is not dict or set(evidence) != {"options", "selected"}:
        return None
    options, selected = evidence["options"], evidence["selected"]
    if not all(type(labels) is list and 1 <= len(labels) <= 9
               and all(type(label) is str and label for label in labels) for labels in (options, selected)):
        return None
    return options, selected


def confirmed_review_choices(actual: str, expected: list[str], evidence: Any) -> bool:
    fields = review_choice_fields(evidence)
    if fields is None:
        return False
    options, selected = fields
    allowed = {normalized_answer(label) for label in options}
    wanted = frozenset(normalized_answer(label) for label in expected)
    if "" in allowed or len(allowed) != len(options) or not wanted <= allowed:
        return False
    if wanted != frozenset(normalized_answer(label) for label in selected):
        return False

    # A label can contain commas. Only an unambiguous partition into observed
    # option labels establishes what the review screen is showing.
    parses = set()

    def parse(tail, used):
        for label in allowed - used:
            if tail == label:
                parses.add(used | {label})
            elif tail.startswith(label + ","):
                parse(tail[len(label) + 1:].lstrip(), used | {label})

    parse(normalized_answer(actual), frozenset())
    return parses == {wanted}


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
NUMBERED = re.compile(r"^(\d+)\.\s+(?:\[([ ✔])\]\s+)?(.+)$")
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
FOOTER_CHORD = (r"(?:Enter to select|↑/↓ to navigate|Tab/Arrow keys to navigate|n to add notes"
                r"|Tab to switch questions|ctrl\+g to edit in (?:VS Code|Devin Desktop|Sublime Text|IntelliJ IDEA|Android Studio|[^\s·]+)|Esc to cancel)")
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


def compact(value: str) -> str:
    """A question with every space removed, for matching across wraps."""
    return re.sub(r"\s+", "", value)


def match_question(candidates: Sequence[str], question: str) -> str | None:
    """The one candidate equal to ``question`` once all spaces are removed."""
    wanted = compact(question)
    matches = [candidate for candidate in candidates if compact(candidate) == wanted]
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
    return free_text_rows(text, index, max(widths)) - 1 <= tops[-1]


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


def ask_input_active(lines: Sequence[str]) -> bool:
    """The footer says a text field has the keyboard (vim INSERT, or its editor chord)."""
    normalized = [line.rstrip("\r ") for line in lines]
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
    normalized = [line.rstrip("\r ") for line in lines]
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


def scan_ask_question(lines: Sequence[str], *, keep_answer_rows: bool = False) -> dict[str, Any] | None:
    normalized = [line.rstrip("\r ") for line in lines]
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
        if all(line.startswith("│") for line in question_lines):
            # Claude Code draws a bar at the head of every row of a question that wraps.
            question_lines = [line[1:].strip() for line in question_lines]
        question = fold_wrapped(question_lines)
        if tabs:
            kind = "tabbed"
        else:
            if footer_index < 0 or "↑/↓ to navigate" not in footer_text:
                return None
            kind = "single"
    if tabs and kind != "review":
        lower = question.lower()
        matching = [tab for tab in tabs if tab["label"].lower() in lower]
        active_label = matching[0]["label"] if len(matching) == 1 else next(
            (tab["label"] for tab in tabs if not tab["answered"]), None
        )
        for tab in tabs:
            tab["active"] = tab["label"] == active_label
    options: list[dict[str, Any]] = []
    for position, (line_index, parsed) in enumerate(cluster):
        end = cluster[position + 1][0] if position + 1 < len(cluster) else bound
        if preview and kind != "review":
            # No descriptions here: the rows beside and below an option are its
            # label wrapped in the 30-cell column, or the preview frame.
            cleaned = parse_ask_option(preview_column(normalized[line_index]))
            if cleaned is None:
                return None
            label = cleaned["label"]
            for line in normalized[line_index + 1 : end]:
                if SEPARATOR.match(line):
                    break
                more = preview_column(line)
                if more:
                    label = join_wrapped(label, more)
            parsed["label"] = TRAILING_TICK.sub("", label)
            parsed["role"] = ask_role(parsed["label"])
            options.append(parsed)
            continue
        description = fold_wrapped([
            line.strip()
            for line in normalized[line_index + 1 : end]
            if line.strip() and not SEPARATOR.match(line)
        ])
        parsed["role"] = ask_role(parsed["label"])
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
    if kind == "review":
        rows = parse_review_answer_rows(
            normalized[open_separator + 1 : ready_index] if is_review
            else prefix[heading_index + 1 :])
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


def parse_review_answer_rows(lines: Sequence[str]) -> dict[str, list[str]]:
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
        elif row[0] == "→":
            value = re.match(r"^→\s*(.+)$", row)
            if question is not None and answer is None and value:
                answer = [value.group(1).strip()]
        elif answer is not None:
            answer.append(row)
        elif question is not None:
            question = join_wrapped(question, row)
    if question is not None and answer is not None:
        answers[question] = answer
    return answers
def parse_ask_option(line: str) -> dict[str, Any] | None:
    stripped = line.lstrip()
    current = stripped.startswith("❯")
    if current:
        stripped = stripped[1:].lstrip()
    elif stripped.startswith(("▪", "●", "→")):
        return None
    match = NUMBERED.match(stripped)
    if match:
        result: dict[str, Any] = {
            "index": int(match.group(1)),
            "label": match.group(3).rstrip(),
            "current": current,
        }
        if match.group(2) is not None:
            result["checked"] = match.group(2) == "✔"
        return result
    if stripped == "Submit":
        return {"index": None, "label": "Submit", "current": current}
    return None
def ask_role(label: str) -> str:
    normalized = label.lower().rstrip(".")
    if normalized == "type something":
        return "typeSomething"
    if normalized == "chat about this":
        return "chatAbout"
    if normalized in {"submit", "submit answers"}:
        return "submit"
    return "option"
