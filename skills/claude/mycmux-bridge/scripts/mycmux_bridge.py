#!/usr/bin/env python3
"""Deterministic bridge between Claude Code and the mycmux PTY registry."""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path
import sys
from typing import Any, Sequence

MAX_READ_LINES = 400
MAX_SEND_CHARS = 20_000


def _load_support():
    path = Path(__file__).with_name("mycmux_bridge_support.py")
    spec = importlib.util.spec_from_file_location("mycmux_bridge_support", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load mycmux bridge support")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_support = _load_support()
BridgeBase = _support.BridgeBase
BridgeError = _support.BridgeError
DEFAULT_OBSERVATIONS = _support.DEFAULT_OBSERVATIONS
DEFAULT_POLL_SECONDS = _support.DEFAULT_POLL_SECONDS
AGENT_KINDS = _support.AGENT_KINDS
RESULT_KINDS = _support.RESULT_KINDS | {"queued"}
accepted_write = _support.accepted_write
text_write_status = _support.text_write_status
confirmed_key_write = _support.confirmed_key_write
draft_visible = _support.draft_visible
current_input_line = _support.current_input_line
screen_fingerprint = _support.screen_fingerprint
state_transition_signature = _support.state_transition_signature
scan_ask_question = _support.scan_ask_question

def transport_error(_exc: BaseException) -> str:
    """Do not reflect socket errors because a peer may include authentication data."""
    return "mycmux request failed"


def queued_send(session_id: str, text_written: bool | str) -> dict[str, Any]:
    return {"source": "mycmux", "session_id": session_id, "result": "queued", "queued": True,
            "detail": "順番待ちに入りました。今の返事が終わると送られます。",
            "enter_sent": True, "text_written": text_written}


def write_refusal(reply: Any, expected_conversation: str | None = None) -> dict[str, str]:
    # Never echo arbitrary text from a socket peer.
    reason = reply.get("reason") if isinstance(reply, dict) else None
    if reason == "target_changed":
        if expected_conversation is None:
            # Process information can be temporarily unavailable while the agent starts.
            return {"write_reason": reason, "detail": "送信先を確認できませんでした。入力欄を確認してください。"}
        unavailable = "この AI では会話を確かめられません"
        detail = (unavailable + "。" if unavailable in str(reply.get("message", ""))
                  else "送信先が変わりました。会話を確かめてください。")
        return {"result": "stale_target", "write_reason": reason, "detail": detail}
    if reason == "send_in_progress":
        return {"write_reason": reason, "detail": "ほかの文を送っている途中です。少し待ってください。"}
    if reason == "still_pasting":
        return {"write_reason": reason, "detail": "Enter を送る期限が切れました。本文は送り直さず、入力欄を確かめてください。"}
    if reason == "send_deadline":
        return {"write_reason": reason, "detail": "送信の期限が切れました。入力欄を確かめてください。"}
    return {}


def resolve_agent_cli() -> Path:
    import os
    import sys
    explicit = os.environ.get("MYCMUX_AGENT_CLI")
    candidates = [lambda: Path(explicit).expanduser()] if explicit else []
    candidates.append(lambda: Path.home() / ".mycmux" / "bin" / "mycmux_agent_cli.py")
    try:
        parents = list(Path(__file__).resolve().parents)
    except (OSError, RuntimeError):
        parents = []
    candidates.extend(lambda parent=parent: parent / "scripts" / "mycmux_agent_cli.py" for parent in parents)
    for locate in candidates:
        try:
            candidate = locate()
            if candidate.is_file():
                return candidate
        except (OSError, RuntimeError, ValueError):
            continue  # a path that cannot be expanded or checked is not a candidate
    print("mycmux agent CLI not found. From the mycmux checkout run: "
          "python scripts/install_claude_skills.py install", file=sys.stderr)
    raise SystemExit(7)

def load_agent_cli(repo: Path):
    path = repo  # already resolved CLI file
    spec = importlib.util.spec_from_file_location("mycmux_agent_cli_bridge", path)
    if spec is None or spec.loader is None:
        raise BridgeError("verification_unavailable", f"cannot load mycmux agent CLI: {path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module
class Bridge(BridgeBase):
    _draft_deadline: float | None = None

    @property
    def request_deadline(self) -> float | None:
        # Reserve time for more than one read even on the shortest send.
        if self._draft_deadline is None:
            return None
        return min(self._draft_deadline, self.clock() + 2.5)

    def cli_request(self, cli, command, args):
        deadline = self.request_deadline
        if deadline is not None and hasattr(cli, "send_request_until"):
            return cli.send_request_until(command, args, deadline)
        return cli.send_request(command, args)

    def list_tabs(self) -> dict[str, Any]:
        registry = self._registry()
        state_by_session = self._state_map(self.request("session.state_view", {}), strict=False)
        sessions: list[dict[str, Any]] = []
        for item in registry:
            session_id = item["session_id"]
            state = state_by_session.get(session_id)
            view = state.get("view") if state else None
            view = view if isinstance(view, dict) else {}
            attention = view.get("attention")
            attention = attention if isinstance(attention, dict) else {}
            send_status, send_reason = "candidate", ""
            if item["tab_type"] != "terminal" or view.get("lifecycle") in {"closed", "exited"}:
                send_status, send_reason = "not_applicable", "target is not a live PTY terminal"
            elif state is None:
                send_status, send_reason = "unavailable", "canonical state is unavailable"
            else:
                try:
                    self._ensure_sendable(state, attention.get("kind"))
                    self._send_args(session_id, text="", state=state)
                except BridgeError as exc:
                    send_status, send_reason = "unavailable", str(exc)
            sessions.append(
                {
                    "source": "mycmux",
                    "workspace": {
                        "id": item["workspace_id"],
                        "name": item["workspace_name"],
                    },
                    "pane": {"id": item["pane_id"], "label": item["pane_label"]},
                    "tab": {"id": item["tab_id"], "type": item["tab_type"]},
                    "session_id": session_id,
                    "label": item["label"],
                    "agent_kind": item["agent_kind"],
                    "agent_id": item["agent_id"],
                    "agent_session_id": item["agent_session_id"],
                    "claude_session_id": item["claude_session_id"],
                    "lifecycle": view.get("lifecycle", item["tab_lifecycle"]),
                    "activity": view.get("activity", "unknown"),
                    "attention": attention.get("kind", "none"),
                    "attention_id": attention.get("attention_id"),
                    "health": view.get("health", "stale"),
                    "input_revision": state.get("input_revision") if state else None,
                    "send_status": send_status,
                    "send_reason": send_reason,
                    "ui_state": state.get("ui_state", "unknown") if state else "unknown",
                }
            )
        return {"source": "mycmux", "sessions": sessions}
    def read(self, session_id: str, lines: int = MAX_READ_LINES) -> dict[str, Any]:
        self._exact_registry_entry(session_id)
        return self._read_screen(session_id, lines)

    def _read_screen(self, session_id: str, lines: int = MAX_READ_LINES) -> dict[str, Any]:
        requested_lines = max(1, min(MAX_READ_LINES, lines))
        result = self.request("pane.read", {"sessionId": session_id, "lines": requested_lines})
        if (self._draft_deadline is not None and isinstance(result, dict)
                and result.get("sessionId") not in (None, session_id)):
            raise BridgeError("stale_target", "pane.read returned a different PTY session")
        if not isinstance(result, dict) or result.get("sessionId") != session_id:
            raise BridgeError("verification_unavailable", "pane.read returned an invalid schema")
        screen_lines = result.get("lines")
        if not isinstance(screen_lines, list) or any(not isinstance(line, str) for line in screen_lines):
            raise BridgeError("verification_unavailable", "pane.read returned invalid screen lines")
        if len(screen_lines) > MAX_READ_LINES:
            raise BridgeError("verification_unavailable", "pane.read exceeded the 400-line contract")
        return {
            "source": "mycmux",
            "session_id": session_id,
            "lines": screen_lines,
            "metadata": {
                "kind": "logical_screen_snapshot",
                "transcript": False,
                "max_lines": MAX_READ_LINES,
            },
        }
    def status(self, session_id: str) -> dict[str, Any]:
        self._exact_registry_entry(session_id)
        return self._status_entry(session_id)
    def resolve_target(self, *, session_id: str | None, target: str | None) -> str:
        registry = [item for item in self._registry() if item["tab_type"] == "terminal"]
        if bool(session_id) == bool(target):
            raise BridgeError("stale_target", "specify exactly one of session_id or target")
        if session_id:
            matches = [item for item in registry if item["session_id"] == session_id]
        else:
            assert target is not None
            matches = [item for item in registry if target in item["selectors"]]
        if len(matches) != 1:
            raise BridgeError(
                "stale_target",
                f"target must resolve to exactly one PTY session; matched {len(matches)}",
            )
        return matches[0]["session_id"]

    def _check_draft_state(self, original, state, revision, attention):
        view = state["view"]
        current = view.get("attention")
        kind = current.get("kind") if isinstance(current, dict) else None
        finished = attention == "none" and kind == "done"
        if view.get("lifecycle") != "alive":
            raise BridgeError("stale_target", "送信先が終了しました。タブを開いて会話を確認してください。")
        if kind is not None:
            self._check_attention(state, "done" if finished else attention)
        if finished or kind is None:
            self._ensure_same_session(original, state)
        else:
            self._ensure_same_target(original, state)
        self._ensure_input_revision(state, revision)
        if view.get("health") != "fresh" or kind is None:
            raise BridgeError("verification_unavailable", "target state is not fresh")
        if finished:
            # The guard can verify this draft again against the completed turn.
            raise BridgeError("prompt_changed", "送信中に返事が終わりました。Enter は押していません。入力欄を確認してください。")

    def _wait_for_draft(self, session_id, text, baseline, original, revision, attention, deadline):
        initial = screen_fingerprint(baseline)
        candidate = None
        stable = False
        ambiguous = False
        interval = DEFAULT_POLL_SECONDS
        while self.clock() < deadline:
            try:
                state = self._status_entry(session_id)
                self._check_draft_state(original, state, revision, attention)
                # Revalidate the registry once more immediately before Enter.
                lines = (self.read(session_id) if stable else self._read_screen(session_id))["lines"]
            except (RuntimeError, OSError) as exc:
                if isinstance(exc, BridgeError) and exc.kind != "verification_unavailable":
                    raise
            else:
                fingerprint = screen_fingerprint(lines)
                visible = draft_visible(lines, text, baseline=baseline)
                if stable:
                    if not visible or fingerprint != candidate:
                        raise BridgeError("prompt_changed", "draft screen changed before Enter")
                    return state, fingerprint
                if visible:
                    if fingerprint == candidate:
                        stable = True
                        continue
                    candidate = fingerprint
                    interval = DEFAULT_POLL_SECONDS
                else:
                    candidate = None
                    if fingerprint != initial and current_input_line(lines) is None:
                        ambiguous = True
            remaining = deadline - self.clock()
            if remaining > 0:
                # Keep the last second available for retries and a stable observation.
                self.sleep(min(interval, remaining, max(DEFAULT_POLL_SECONDS, remaining - 1.0)))
                interval = min(1.0, interval * 2)
        kind = "screen_changed_ambiguously" if ambiguous else "draft_not_observed"
        raise BridgeError(kind, "draft was not stably observed in the input area; Enter was not sent")

    def send(
        self,
        text: str,
        *,
        session_id: str | None = None,
        target: str | None = None,
        expected_attention: str | None = None,
        expected_conversation: str | None = None,
        expected_state: dict[str, Any] | None = None,
        enter_only: bool = False,
        deadline: float | None = None,
    ) -> dict[str, Any]:
        if not text and not enter_only:
            raise BridgeError("write_failed", "send requires non-empty text")
        resolved = self.resolve_target(session_id=session_id, target=target)
        enter_sent = False
        text_written: bool | str = False

        def send_result(kind: str, detail: str) -> dict[str, Any]:
            return {**self._result(kind, resolved, detail), "enter_sent": enter_sent, "text_written": text_written}

        def too_long(limit: int) -> dict[str, Any]:
            detail = f"この送り方で送れるのは {limit:,} 字までです。ファイルの場所を伝えてください。"
            return {**send_result("write_failed", detail), "write_reason": "text_too_long", "maxChars": limit}

        # The app checks combined sends only. Count CRLF once, as the file reader does.
        if len(text) - text.count("\r\n") > MAX_SEND_CHARS:
            return too_long(MAX_SEND_CHARS)

        initial_state = self._status_entry(resolved)
        # Bind a free composer to the observed turn before either write.
        expected_attention = self._ensure_sendable(initial_state, expected_attention)
        if expected_state is not None:
            self._ensure_same_target(expected_state, initial_state)
            self._ensure_input_revision(initial_state, self._input_revision(expected_state))
        self._input_revision(initial_state)
        initial_screen = self._read_screen(resolved)["lines"]
        initial_fingerprint = screen_fingerprint(initial_screen)
        current_state = self._status_entry(resolved)
        try:
            self._ensure_sendable(current_state, expected_attention)
            self._ensure_same_target(initial_state, current_state)
            self._ensure_input_revision(current_state, self._input_revision(initial_state))
        except BridgeError as exc:
            return send_result(exc.kind, str(exc))
        current_screen = self.read(resolved)["lines"]
        if screen_fingerprint(current_screen) != initial_fingerprint:
            return send_result("prompt_changed", "screen changed before text send")
        expected_enter_input_revision = self._input_revision(current_state)
        draft_deadline = deadline
        draft_fingerprint = initial_fingerprint
        try:
            if text:
                args = self._send_args(resolved, text=text, state=current_state,
                                       expected_conversation=expected_conversation)
                if deadline is not None and self.clock() >= deadline:
                    return send_result("write_failed", "send timed out before text write")
                try:
                    write_result = self.request("pane.send_text", args)
                except (RuntimeError, OSError) as exc:
                    text_written = "unknown"
                    return send_result("write_failed", transport_error(exc))
                text_written = text_write_status(write_result)
                if text_written is not True or not accepted_write(write_result):
                    if isinstance(write_result, dict) and write_result.get("reason") == "text_too_long":
                        limit = write_result.get("maxChars")
                        if type(limit) is int and limit > 0:
                            return too_long(limit)
                    return {**send_result("write_failed", "text write was rejected or is unconfirmed"),
                            **write_refusal(write_result, expected_conversation)}
                expected_enter_input_revision += 1
                if draft_deadline is None:
                    draft_deadline = self.clock() + min(60.0, max(10.0, 8.0 + len(text) * 0.003))
                self._draft_deadline = draft_deadline
                try:
                    latest_state, draft_fingerprint = self._wait_for_draft(
                        resolved, text, current_screen, current_state,
                        expected_enter_input_revision, expected_attention, draft_deadline,
                    )
                finally:
                    self._draft_deadline = None
            else:
                latest_state = self._status_entry(resolved)
                self._ensure_sendable(latest_state, expected_attention)
                self._ensure_same_target(current_state, latest_state)
                self._ensure_input_revision(latest_state, expected_enter_input_revision)
                if screen_fingerprint(self.read(resolved)["lines"]) != draft_fingerprint:
                    return send_result("prompt_changed", "draft screen changed before Enter")
            enter_args = self._send_args(
                resolved, text="", key="enter", state=latest_state,
                expected_input_revision=expected_enter_input_revision,
                expected_conversation=expected_conversation,
            )
        except BridgeError as exc:
            return send_result(exc.kind, str(exc))
        except (RuntimeError, OSError) as exc:
            return send_result("verification_unavailable", transport_error(exc))
        if draft_deadline is not None and self.clock() >= draft_deadline:
            return send_result("draft_not_observed", "send timed out; Enter was not sent")
        # Once issued, a lost reply is not proof that Enter was never written.
        enter_sent = True
        try:
            enter_result = self.request("pane.send_text", enter_args)
        except (RuntimeError, OSError) as exc:
            return send_result("write_failed", "Enter request outcome is unknown; " + transport_error(exc))
        if isinstance(enter_result, dict) and enter_result.get("sent") is False:
            enter_sent = False
            result = send_result("write_failed", "Enter write was explicitly rejected")
            result.update(write_refusal(enter_result, expected_conversation))
            if enter_result.get("reason") == "stale_staged_draft":
                result.update(write_reason="stale_staged_draft",
                              textWritten=enter_result.get("textWritten"),
                              enterWritten=enter_result.get("enterWritten"))
            return result
        # A queued message also disappears from the editor.
        if isinstance(enter_result, dict) and enter_result.get("queued") is True:
            return queued_send(resolved, text_written)
        enter_detail = (
            "single Enter confirmed"
            if confirmed_key_write(enter_result)
            else "single Enter request issued; frontend confirmation unavailable"
        )
        residue_seen = False
        verification_seen = False
        detail = "post-Enter verification failed"
        before_transition = state_transition_signature(latest_state)
        interval = self.poll_seconds
        for attempt in range(self.observations):
            if attempt:
                if deadline is not None:
                    interval = min(interval, max(0, deadline - self.clock()))
                self.sleep(interval)
                interval = min(1.0, interval * 2)
            if deadline is not None and self.clock() >= deadline:
                break
            try:
                after_state = self._status_entry(resolved)
                self._ensure_same_session(latest_state, after_state)
                after_lines = self._read_screen(resolved)["lines"]
                verification_seen = True
            except (BridgeError, RuntimeError, OSError):
                continue
            screen_changed = screen_fingerprint(after_lines) != draft_fingerprint
            input_line = current_input_line(after_lines)
            if input_line is None:
                residue_seen = not screen_changed
                detail = "input line not identified; post-Enter fingerprint " + (
                    "changed" if screen_changed else "unchanged"
                )
                delivered = screen_changed
            else:
                number, kind, _body = input_line
                residue_seen = draft_visible(after_lines, text)
                transition_seen = state_transition_signature(after_state) != before_transition
                detail = f"last {kind} input line {number}: " + (
                    "body remains" if residue_seen else "body absent"
                )
                detail += "; post-Enter fingerprint " + ("changed" if screen_changed else "unchanged")
                detail += "; canonical state " + ("transitioned" if transition_seen else "unchanged")
                delivered = not residue_seen and (screen_changed or transition_seen)
            if delivered:
                return send_result("observed_delivered", detail + "; " + enter_detail)
        if not verification_seen:
            return send_result("verification_unavailable", detail + "; " + enter_detail)
        if residue_seen:
            return send_result("residue_remains", detail + "; " + enter_detail)
        return send_result("verification_unavailable", detail + "; " + enter_detail)

def read_send_text_file(cli, path: Path) -> str:
    reader = getattr(cli, "read_send_text_file", None)
    if reader is None:
        raise BridgeError("write_failed", "--text-file を使うには同梱の CLI に更新してください。")
    try:
        return reader(path)
    except RuntimeError as exc:
        raise BridgeError("write_failed", str(exc)) from exc


def parse_answers(value: str) -> dict[str, Any]:
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError as exc:
        raise argparse.ArgumentTypeError(f"invalid answer JSON: {exc.msg}") from exc
    if not isinstance(parsed, dict):
        raise argparse.ArgumentTypeError("answers must be a JSON object")
    return parsed
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="subcommand", required=True)
    subparsers.add_parser("list", help="List normalized mycmux PTY sessions")
    read = subparsers.add_parser("read", help="Read a logical screen snapshot")
    read.add_argument("--session", required=True)
    read.add_argument("--lines", type=int, default=MAX_READ_LINES)
    status = subparsers.add_parser("status", help="Read canonical state for one PTY session")
    status.add_argument("--session", required=True)
    send = subparsers.add_parser("send", help="Safely type and submit one general message")
    send_target = send.add_mutually_exclusive_group(required=True)
    send_target.add_argument("--session")
    send_target.add_argument("--target")
    body = send.add_mutually_exclusive_group(required=True)
    body.add_argument("--text")
    body.add_argument("--text-file", type=Path,
                      help=f"UTF-8 file (read limit 100,000 characters, send limit {MAX_SEND_CHARS:,})")
    send.add_argument("--expect-attention", choices=("none", "done"),
                      help="Send only in this state (default: either)")
    send.add_argument("--expect-conversation", help="Write only to this agent conversation ID")
    answer = subparsers.add_parser("answer-ask", help="Answer a visible AskUserQuestion")
    answer.add_argument("--session", required=True)
    answer.add_argument("--answers-json", required=True, type=parse_answers)
    answer.add_argument("--expected-fingerprint", help="Reject changes since the question was displayed")
    answer.add_argument("--expected-target-json", type=json.loads,
                        help="Bind to the displayed PTY, attention, input revision and pending questions")
    return parser
def main(argv: Sequence[str] | None = None) -> int:
    for stream in (sys.stdout, sys.stderr):
        reconfigure = getattr(stream, "reconfigure", None)
        if reconfigure is not None:
            reconfigure(encoding="utf-8", errors="replace")
    args = build_parser().parse_args(argv)
    try:
        repo = resolve_agent_cli()
        cli = load_agent_cli(repo)
        bridge = Bridge(cli.send_request)
        if args.subcommand == "send":
            bridge.request = lambda cmd, payload: bridge.cli_request(cli, cmd, payload)
        if args.subcommand == "answer-ask":
            runtime_dir = getattr(cli, "runtime_dir", None)
            if callable(runtime_dir):
                bridge.review_directory = runtime_dir() / "bridge-review-choices"
        if args.subcommand == "list":
            result = bridge.list_tabs()
        elif args.subcommand == "read":
            result = bridge.read(args.session, args.lines)
        elif args.subcommand == "status":
            result = bridge.status(args.session)
        elif args.subcommand == "send":
            result = bridge.send(
                read_send_text_file(cli, args.text_file) if args.text_file is not None else args.text,
                session_id=args.session,
                target=args.target,
                expected_attention=args.expect_attention,
                expected_conversation=args.expect_conversation,
            )
        elif args.subcommand == "answer-ask":
            result = bridge.answer_ask(args.session, args.answers_json,
                                       expected_fingerprint=args.expected_fingerprint,
                                       expected_target=args.expected_target_json)
        else:  # pragma: no cover
            raise BridgeError("verification_unavailable", f"unsupported command: {args.subcommand}")
    except BridgeError as exc:
        error = {"result": exc.kind, "error": str(exc)}
        if args.subcommand == "send":
            error.update(enter_sent=False, text_written=False)
        if args.subcommand == "answer-ask":
            error["ask_stage"] = exc.ask_stage
            if exc.advanced_fingerprint is not None:
                error["advanced_fingerprint"] = exc.advanced_fingerprint
                error["advanced_input_revision"] = exc.advanced_input_revision
            if exc.next_question:
                error["next_question"] = True
        print(json.dumps(error, ensure_ascii=False), file=sys.stderr)
        return 1
    except (RuntimeError, OSError) as exc:
        print(
            json.dumps({"result": "verification_unavailable", "error": transport_error(exc),
                        **({"ask_stage": "unknown"} if args.subcommand == "answer-ask" else {}),
                        **({"enter_sent": False, "text_written": False} if args.subcommand == "send" else {})}, ensure_ascii=False),
            file=sys.stderr,
        )
        return 1
    print(json.dumps(result, ensure_ascii=False))
    if isinstance(result, dict) and result.get("result") in RESULT_KINDS - {"observed_delivered"}:
        return 1
    return 0
if __name__ == "__main__":
    raise SystemExit(main())
