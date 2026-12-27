from __future__ import annotations

import importlib.util
import json
import os
import select
import socket
import subprocess
import sys
import threading
import time
from datetime import datetime
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
HOOK_SCRIPT = REPO_ROOT / "src-tauri" / "hooks" / "mycmux_hook.py"


def run_hook(
    runtime: Path,
    stdin: str,
    *,
    cap: str | None,
    event_kind: str = "turn_ended",
    provider: str = "codex",
) -> subprocess.CompletedProcess[str]:
    env = os.environ.copy()
    env["MYCMUX_RUNTIME_DIR"] = str(runtime)
    if cap is None:
        env.pop("MYCMUX_HOOK_CAP", None)
    else:
        env["MYCMUX_HOOK_CAP"] = cap
    return subprocess.run(
        [
            sys.executable,
            str(HOOK_SCRIPT),
            "--provider",
            provider,
            "--event-kind",
            event_kind,
        ],
        input=stdin,
        env=env,
        capture_output=True,
        text=True,
        timeout=5,
        check=False,
    )


def assert_silent_success(result: subprocess.CompletedProcess[str], cap: str | None) -> None:
    assert result.returncode == 0
    assert result.stdout == ""
    assert result.stderr == ""
    if cap is not None:
        assert cap not in result.stdout
        assert cap not in result.stderr


def test_samehome_codex_without_any_terminal_context_exits_without_reporting(tmp_path: Path) -> None:
    # Run the repository copy with a disposable profile. Fail if it tries any network I/O.
    env = {key: value for key, value in os.environ.items()
           if key.upper() in {"SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"}}
    env.update({key: str(tmp_path) for key in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP")})
    assert not any(key.startswith("MYCMUX_") for key in env)
    check = """
import runpy, sys
def deny_network(event, args):
    if event.startswith("socket."):
        print("unexpected network activity", file=sys.stderr)
        raise AssertionError(event)
sys.addaudithook(deny_network)
sys.argv = sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
"""
    result = subprocess.run(
        [sys.executable, "-I", "-B", "-c", check, str(HOOK_SCRIPT),
         "--provider", "codex", "--event-kind", "turn_ended"],
        cwd=tmp_path, input='{"session_id":"synthetic"}', capture_output=True,
        text=True, env=env, timeout=10, check=False,
    )
    assert_silent_success(result, None)
    assert not list(tmp_path.iterdir())


def test_missing_capability_is_a_silent_noop(tmp_path: Path) -> None:
    assert_silent_success(run_hook(tmp_path, "not even json", cap=None), None)


def test_malformed_input_is_a_silent_noop(tmp_path: Path) -> None:
    assert_silent_success(run_hook(tmp_path, "not json", cap="secret-cap"), "secret-cap")


# A refused connection can take the whole wait on Windows, and the end of a reply is tried twice.
@pytest.mark.parametrize(("event_kind", "limit"), [("turn_active", 1.0), ("turn_ended", 3.8)])
def test_refused_connection_is_fast_and_silent(tmp_path: Path, event_kind: str, limit: float) -> None:
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    port = listener.getsockname()[1]
    listener.close()
    (tmp_path / "mycmux.port").write_text(str(port), encoding="utf-8")
    started = time.monotonic()
    result = run_hook(tmp_path, '{"session_id":"session-a"}', cap="secret-cap", event_kind=event_kind)
    elapsed = time.monotonic() - started
    assert_silent_success(result, "secret-cap")
    assert elapsed < limit


@pytest.mark.parametrize(("provider", "event_kind", "extra", "wire_kind"), [
    ("codex", "turn_ended", {}, "turn_ended"),
    ("claude", "session_start", {"hook_event_name": "SessionStart", "source": "clear"}, "session_start"),
    *[("claude", "pre_tool_use", {"tool_name": "Skill", "agent_id": agent_id}, "turn_active")
      for agent_id in ("agent-1_A", "a" * 128, None, "", " ", "a" * 129, "agent/1", "agent.1", "\u00e9", 42, [], {})],
    *[("claude", "attention_required", {"notification_type": kind}, "attention_required") for kind in (
        "permission_prompt", "elicitation_dialog", "elicitation_url_dialog",
    )],
    *[("claude", "attention_required", {"notification_type": kind}, "notice") for kind in (
        "agent_needs_input", "future_notification", None,
    )],
    ("claude", "attention_required", {"hook_event_name": "PermissionRequest"}, "attention_required"),
    ("claude", "pre_tool_use", {"hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion"}, "attention_required"),
    *[("claude", "pre_tool_use", {"hook_event_name": "PreToolUse", "tool_name": tool}, "turn_active") for tool in (
        "Bash", "PowerShell", "Edit", "Write", "MultiEdit", "NotebookEdit",
        "WebFetch", "WebSearch", "Agent", "Skill",
    )],
    ("claude", "turn_active", {"hook_event_name": "PostToolUse", "tool_name": "AskUserQuestion"}, "turn_active"),
    ("claude", "turn_ended", {"notification_type": "idle_prompt"}, "turn_ended"),
])
def test_observe_reaches_the_socket(
    tmp_path: Path, provider: str, event_kind: str, extra: dict[str, object], wire_kind: str,
) -> None:
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(1)
    listener.settimeout(2)
    (tmp_path / "mycmux.port").write_text(
        str(listener.getsockname()[1]), encoding="utf-8"
    )
    requests: list[dict[str, object]] = []
    error: list[BaseException] = []

    def serve() -> None:
        try:
            connection, _ = listener.accept()
            with connection, connection.makefile("rwb") as stream:
                requests.append(json.loads(stream.readline()))
                stream.write(b'{"id":1,"ok":true,"result":{"accepted":true}}\n')
                stream.flush()
        except BaseException as exc:
            error.append(exc)

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    result = run_hook(
        tmp_path,
        json.dumps({"session_id": "session-a", "turn_id": "turn-a", "event_id": "event-a", "sender_pid": 0, **extra}),
        cap="secret-cap",
        provider=provider,
        event_kind=event_kind,
    )
    thread.join(timeout=3)
    listener.close()
    assert not error
    assert not thread.is_alive()
    assert_silent_success(result, "secret-cap")
    assert [request["cmd"] for request in requests] == ["hook.observe"]
    assert requests[0]["hook_cap"] == "secret-cap"
    sender_pid = requests[0]["body"].pop("sender_pid")
    assert isinstance(sender_pid, int) and sender_pid > 0
    assert isinstance(requests[0]["body"].pop("fired_at"), int)
    expected_agent = extra.get("agent_id")
    agent_body = {"agent_id": expected_agent} if expected_agent in ("agent-1_A", "a" * 128) else {}
    asks_permission = event_kind != "session_start" and wire_kind == "attention_required" and (
        extra.get("hook_event_name") == "PermissionRequest" or extra.get("notification_type") == "permission_prompt"
    )
    assert requests[0]["body"] == {
        "event_kind": wire_kind,
        "provider_session_id": "session-a",
        "provider_turn_id": "turn-a",
        "source_event_id": "event-a",
        "provider": provider,
        **agent_body,
        **({"source": extra["source"]} if event_kind == "session_start" else {}),
        **({"permission": True} if asks_permission else {}),
        **({"hook": extra["hook_event_name"]} if "hook_event_name" in extra else {}),
        **({"tool_name": extra["tool_name"]} if "tool_name" in extra else {}),
        **({"notification_type": extra["notification_type"]} if extra.get("notification_type") else {}),
    }


@pytest.mark.parametrize(("event_kind", "extra"), [
    *[("attention_required", {"notification_type": kind}) for kind in (
        "idle_prompt", "auth_success", "elicitation_complete", "elicitation_response",
        "agent_completed", "quota_auto_resume_fired", "quota_auto_resume_stale",
        "quota_auto_resume_disabled",
    )],
    *[("pre_tool_use", {"hook_event_name": "PreToolUse", "tool_name": tool}) for tool in (
        "Read", "UnknownTool", "", None, ["Bash"],
    )],
    ("pre_tool_use", {"hook_event_name": "PreToolUse"}),
    ("session_start", {"hook_event_name": "SessionStart", "source": "unrecognized"}),
])
def test_filtered_events_do_not_connect(
    tmp_path: Path, event_kind: str, extra: dict[str, object],
) -> None:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        (tmp_path / "mycmux.port").write_text(str(listener.getsockname()[1]), encoding="utf-8")
        result = run_hook(
            tmp_path,
            json.dumps({"session_id": "session-a", **extra}),
            cap="secret-cap",
            event_kind=event_kind,
            provider="claude",
        )
        assert_silent_success(result, "secret-cap")
        assert not select.select([listener], [], [], 0)[0], "filtered hook opened a socket"


def observed_body(tmp_path: Path, provider: str, event_kind: str, payload: dict[str, object]) -> dict[str, object] | None:
    """Run the helper against a throwaway listener; None when it never connected."""
    tmp_path.mkdir(parents=True, exist_ok=True)
    requests: list[dict[str, object]] = []
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        listener.settimeout(5)
        (tmp_path / "mycmux.port").write_text(str(listener.getsockname()[1]), encoding="utf-8")
        done = threading.Event()

        def serve() -> None:
            while not done.is_set():
                if not select.select([listener], [], [], 0.05)[0]:
                    continue
                connection, _ = listener.accept()
                with connection, connection.makefile("rwb") as stream:
                    requests.append(json.loads(stream.readline()))
                    stream.write(b'{"id":1,"ok":true,"result":{"accepted":true}}\n')
                    stream.flush()
                return

        thread = threading.Thread(target=serve, daemon=True)
        thread.start()
        result = run_hook(tmp_path, json.dumps(payload), cap="secret-cap", provider=provider, event_kind=event_kind)
        done.set()
        thread.join(timeout=5)
    assert_silent_success(result, "secret-cap")
    return requests[0]["body"] if requests else None


@pytest.mark.parametrize(("event_kind", "extra"), [
    ("turn_active", {"subagentType": "explore"}),
    ("turn_ended", {"subagentType": "explore"}),
    ("session_terminated", {"subagent_type": "explore"}),
    ("attention_required", {"subagentType": "explore", "notificationType": "elicitation_dialog"}),
    ("attention_required", {"notification_type": "task_complete"}),
    ("attention_required", {"notificationType": "task_complete"}),
    ("attention_required", {"notification_type": "turn_complete"}),
    ("turn_ended", {"reason": "channel_closed"}),
    ("turn_ended", {"reason": "shutdown"}),
])
def test_grok_events_that_must_not_reach_the_pane(
    tmp_path: Path, event_kind: str, extra: dict[str, object],
) -> None:
    assert observed_body(tmp_path, "grok", event_kind, {"sessionId": "session-a", **extra}) is None


def test_grok_bodies_name_the_turn_and_mark_a_subagent(tmp_path: Path) -> None:
    def send(name: str, event_kind: str, **extra: object) -> dict[str, object]:
        body = observed_body(tmp_path / name, "grok", event_kind, {"sessionId": "session-a", **extra})
        assert body is not None
        return body

    start = send("start", "turn_active", promptId="prompt-a")
    assert (start["event_kind"], start["prompt_id"]) == ("turn_active", "prompt-a")
    cancel = send("cancel", "cancelled", prompt_id="prompt-a")
    assert (cancel["event_kind"], cancel["prompt_id"]) == ("cancelled", "prompt-a")
    tool = send("tool", "post_tool_use", promptId="prompt-a")
    assert (tool["event_kind"], tool["own_request_only"]) == ("turn_active", True)
    assert "prompt_id" not in tool
    assert "own_request_only" not in start and "own_request_only" not in cancel
    assert send("stop", "turn_ended", reason="end_turn")["event_kind"] == "turn_ended"
    child = send("child", "attention_required", subagentType="explore", notification_type="permission_prompt")
    assert child["agent_id"] == "grok-subagent"
    assert "own_request_only" not in child
    for kind in ("post_tool_use", "cancelled"):
        answered = send(f"child-{kind}", kind, subagentType="explore", agent_id="child-7", promptId="prompt-b")
        assert (answered["event_kind"], answered["agent_id"], answered["own_request_only"]) == (
            "turn_active", "grok-subagent", True,
        )
        assert "prompt_id" not in answered


def test_the_end_of_a_reply_carries_counts_and_times_only(tmp_path: Path) -> None:
    body = observed_body(tmp_path, "claude", "turn_ended", {
        "session_id": "session-a", "hook_event_name": "Stop", "last_assistant_message": "private",
        "background_tasks": [{"id": "a", "type": "subagent", "status": "running", "description": "private"}],
        "session_crons": [{"id": "b", "schedule": "0 * * * *", "prompt": "private"}],
    })
    assert body is not None
    assert body["background_tasks"] == [{"type": "subagent", "running": True}]
    assert 0 < body["resume_at"] - body["fired_at"] <= 3_600_000
    assert "private" not in json.dumps(body) and "0 * * * *" not in json.dumps(body)


@pytest.mark.parametrize(("schedule", "expected"), [
    # Friday 2026-12-25 10:30 is "now".
    ("*/15 * * * *", (2026, 12, 25, 10, 45)),
    ("30 10 * * *", (2026, 12, 26, 10, 30)),
    ("0 9-11 * * *", (2026, 12, 25, 11, 0)),
    ("0 9 * * 1,3", (2026, 12, 28, 9, 0)),
    ("0 9 * * 7", (2026, 12, 27, 9, 0)),
    ("0 9 28 * 6", (2026, 12, 26, 9, 0)),
    ("5 4 1 2 *", (2027, 2, 1, 4, 5)),
    ("0 0 30 2 *", None),
    ("61 * * * *", None),
    ("soon", None),
])
def test_the_next_run_of_a_schedule(schedule: str, expected: tuple[int, ...] | None) -> None:
    spec = importlib.util.spec_from_file_location("mycmux_hook_under_test", HOOK_SCRIPT)
    assert spec is not None and spec.loader is not None
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    found = helper._next_run({"schedule": schedule}, datetime(2026, 12, 25, 10, 30))
    assert found == (None if expected is None else int(datetime(*expected).timestamp() * 1000))


def next_run(cron: dict[str, object], now: datetime) -> int | None:
    spec = importlib.util.spec_from_file_location("mycmux_hook_under_test", HOOK_SCRIPT)
    assert spec is not None and spec.loader is not None
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper._next_run(cron, now)


@pytest.mark.parametrize(("schedule", "expected"), [
    # Friday 2026-12-25 10:31 is "now": the reply outlasted the time asked for.
    ("30 10 25 12 *", (2026, 12, 25, 10, 30)),
    ("40 10 25 12 *", (2026, 12, 25, 10, 40)),
    ("30 10 23 12 *", (2027, 12, 23, 10, 30)),
    # Without a date it can be meant for tomorrow.
    ("30 10 * * *", (2026, 12, 26, 10, 30)),
])
def test_a_one_time_prompt_whose_minute_passed_is_still_due(schedule: str, expected: tuple[int, ...]) -> None:
    now = datetime(2026, 12, 25, 10, 31)
    found = next_run({"schedule": schedule, "recurring": False}, now)
    assert found == int(datetime(*expected).timestamp() * 1000)


def test_a_recurring_prompt_never_names_a_passed_time() -> None:
    found = next_run({"schedule": "30 10 25 12 *", "recurring": True}, datetime(2026, 12, 25, 10, 31))
    assert found == int(datetime(2027, 12, 25, 10, 30).timestamp() * 1000)


@pytest.mark.parametrize(("status", "running"), [
    ("running", True), ("pending", True), ("a_status_not_known_yet", True),
    ("completed", False), ("failed", False), ("killed", False), ("stopped", False),
])
def test_only_ended_background_work_stops_counting(tmp_path: Path, status: str, running: bool) -> None:
    body = observed_body(tmp_path, "claude", "turn_ended", {
        "session_id": "session-a", "hook_event_name": "Stop",
        "background_tasks": [{"id": "a", "type": "shell", "status": status}],
    })
    assert body is not None
    assert body["background_tasks"] == [{"type": "shell", "running": running}]


def test_a_quick_refusal_is_not_retried_at_once(tmp_path: Path) -> None:
    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(2)
    listener.settimeout(4)
    (tmp_path / "mycmux.port").write_text(str(listener.getsockname()[1]), encoding="utf-8")
    arrived: list[float] = []

    def serve() -> None:
        for _ in range(2):
            connection, _ = listener.accept()
            with connection, connection.makefile("rwb") as stream:
                stream.readline()
                arrived.append(time.monotonic())
                stream.write(b'{"id":1,"ok":false,"reason":"queue_dropped","retryable":true}\n')
                stream.flush()

    server = threading.Thread(target=serve, daemon=True)
    server.start()
    started = time.monotonic()
    result = run_hook(tmp_path, '{"session_id":"session-a"}', cap="secret-cap")
    elapsed = time.monotonic() - started
    server.join(timeout=4)
    listener.close()
    assert_silent_success(result, "secret-cap")
    assert len(arrived) == 2
    assert arrived[1] - arrived[0] >= 0.3
    assert elapsed < 3.0


def test_the_approval_and_the_tool_call_share_a_key(tmp_path: Path) -> None:
    tool = {"session_id": "session-a", "tool_name": "Bash", "tool_input": {"command": "private"}}
    call = observed_body(tmp_path / "call", "claude", "pre_tool_use", {"hook_event_name": "PreToolUse", **tool})
    ask = observed_body(tmp_path / "ask", "claude", "attention_required", {"hook_event_name": "PermissionRequest", **tool})
    assert call is not None and ask is not None
    assert len(call["tool_key"]) == 16 and call["tool_key"] == ask["tool_key"]
    assert "private" not in json.dumps([call, ask])


@pytest.mark.parametrize(("provider", "extra", "marked"), [
    ("claude", {"hook_event_name": "PermissionRequest", "tool_name": "Bash"}, True),
    ("claude", {"hook_event_name": "Notification", "notification_type": "permission_prompt"}, True),
    ("codex", {"hook_event_name": "PermissionRequest"}, True),
    ("claude", {"hook_event_name": "PermissionRequest", "tool_name": "AskUserQuestion"}, False),
    ("claude", {"hook_event_name": "Notification", "notification_type": "elicitation_dialog"}, False),
])
def test_only_permission_requests_are_marked(
    tmp_path: Path, provider: str, extra: dict[str, object], marked: bool,
) -> None:
    body = observed_body(tmp_path, provider, "attention_required", {"session_id": "session-a", **extra})
    assert body is not None
    assert body.get("permission", False) is marked


@pytest.mark.parametrize(("provider", "event_kind"), [("claude", "turn_active"), ("claude", "turn_ended")])
def test_the_same_input_twice_is_two_events(tmp_path: Path, provider: str, event_kind: str) -> None:
    payload = {"session_id": "session-a", "prompt": "continue"}
    first = observed_body(tmp_path / "first", provider, event_kind, payload)
    second = observed_body(tmp_path / "second", provider, event_kind, payload)
    assert first is not None and second is not None
    for key in ("source_event_id", "provider_turn_id"):
        assert first[key].startswith("hook:")
        assert first[key] != second[key]


@pytest.mark.parametrize("event", ["sessionStart", "preToolUse", "postToolUse", "stop", "sessionEnd"])
def test_cursor_hooks_never_observe_as_claude(tmp_path: Path, monkeypatch, event: str) -> None:
    monkeypatch.setenv("CURSOR_VERSION", "2026.10.14-test")
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen(1)
        (tmp_path / "mycmux.port").write_text(str(listener.getsockname()[1]), encoding="utf-8")
        result = run_hook(tmp_path, json.dumps({
            "session_id": "cursor-session", "conversation_id": "cursor-session",
            "hook_event_name": event, "cursor_version": "2026.10.14-test",
            "workspace_roots": [str(tmp_path)], "tool_name": "AskUserQuestion",
        }), cap="secret-cap", provider="claude", event_kind="turn_active")
        assert_silent_success(result, "secret-cap")
        assert not select.select([listener], [], [], 0)[0], "Cursor opened a Claude observation socket"


def test_claude_code_nested_in_cursor_still_observes(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("CURSOR_VERSION", "2026.10.14-test")
    monkeypatch.setenv("CURSOR_PROJECT_DIR", str(tmp_path))
    test_observe_reaches_the_socket(tmp_path, "claude", "pre_tool_use", {
        "hook_event_name": "PreToolUse", "tool_name": "AskUserQuestion",
    }, "attention_required")


def test_cursor_environment_alone_does_not_filter_legacy_claude_payload(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("CURSOR_VERSION", "2026.10.14-test")
    test_observe_reaches_the_socket(tmp_path, "claude", "turn_ended", {}, "turn_ended")
