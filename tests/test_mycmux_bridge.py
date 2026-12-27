from __future__ import annotations

from copy import deepcopy
import importlib.util
import io
import json
from pathlib import Path
from typing import Any
import unicodedata

import pytest


BRIDGE_SCRIPT = (
    Path(__file__).parents[1] / "skills" / "claude" / "mycmux-bridge" / "scripts" / "mycmux_bridge.py"
)

spec = importlib.util.spec_from_file_location("mycmux_bridge", BRIDGE_SCRIPT)
assert spec is not None and spec.loader is not None
bridge_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge_module)

Bridge = bridge_module.Bridge
BridgeError = bridge_module.BridgeError
scan_ask_question = bridge_module.scan_ask_question
ask_fingerprint = bridge_module._support.ask_fingerprint

SESSION_ID = "pty-session-a"
OTHER_SESSION_ID = "pty-session-b"


def pane_list_all(*, duplicate_label: bool = False) -> dict[str, Any]:
    tabs = [
        {
            "id": "tab-a",
            "sessionId": SESSION_ID,
            "label": "worker",
            "agentId": "claude-codex",
            "agentKind": "claude-codex",
            "agentSessionId": "agent-a",
            "claudeSessionId": "claude-a",
            "type": "terminal",
        }
    ]
    if duplicate_label:
        tabs.append(
            {
                "id": "tab-b",
                "sessionId": OTHER_SESSION_ID,
                "label": "worker",
                "agentId": "codex",
                "agentKind": "codex",
                "agentSessionId": "agent-b",
                "type": "terminal",
            }
        )
    return {
        "activeWorkspaceId": "workspace-a",
        "panes": [
            {
                "workspaceId": "workspace-a",
                "workspaceName": "Main",
                "id": "pane-a",
                "label": "Agents",
                "tabs": tabs,
            }
        ],
    }


def state_entry(
    *,
    session_id: str = SESSION_ID,
    epoch: int = 7,
    revision: int = 11,
    input_revision: int = 5,
    lifecycle: str = "alive",
    activity: str = "idle",
    attention: str = "none",
    attention_id: str | None = None,
    health: str = "fresh",
) -> dict[str, Any]:
    return {
        "session_id": session_id,
        "input_revision": input_revision,
        "view": {
            "session_id": session_id,
            "session_epoch": epoch,
            "session_revision": revision,
            "lifecycle": lifecycle,
            "activity": activity,
            "attention": {"kind": attention, "attention_id": attention_id},
            "health": health,
        },
        "ui_state": "waiting" if attention != "none" else activity,
    }


def state_response(**kwargs: Any) -> dict[str, Any]:
    return {"sessions": [state_entry(**kwargs)]}


class ScriptedTransport:
    def __init__(
        self,
        *,
        states: list[dict[str, Any]] | None = None,
        screens: list[list[str]] | None = None,
        duplicate_label: bool = False,
    ) -> None:
        self.states = states or [state_response()]
        self.auto_input_revision = states is None
        self.screens = screens or [["ready"]]
        self.duplicate_label = duplicate_label
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.state_index = 0
        self.screen_index = 0

    def __call__(self, cmd: str, args: dict[str, Any]) -> Any:
        self.calls.append((cmd, deepcopy(args)))
        if cmd == "pane.list_all":
            return pane_list_all(duplicate_label=self.duplicate_label)
        if cmd == "session.state_view":
            value = self.states[min(self.state_index, len(self.states) - 1)]
            self.state_index += 1
            result = deepcopy(value)
            if self.auto_input_revision:
                result["sessions"][0]["input_revision"] += len(send_calls(self))
            return result
        if cmd == "pane.read":
            value = self.screens[min(self.screen_index, len(self.screens) - 1)]
            self.screen_index += 1
            return {"sessionId": args["sessionId"], "lines": deepcopy(value)}
        if cmd == "pane.send_text":
            if args.get("key"):
                return {"ok": True, "confirmed": True, "sent": True}
            return {"sent": True, "unverified": True}
        raise AssertionError(f"unexpected command: {cmd}")


class ManualClock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def make_bridge(transport: ScriptedTransport, *, observations: int = 2) -> Bridge:
    clock = ManualClock()
    return Bridge(transport, sleep=clock.sleep, clock=lambda: clock.now, observations=observations, poll_seconds=0)


def send_calls(transport: ScriptedTransport) -> list[dict[str, Any]]:
    return [args for cmd, args in transport.calls if cmd == "pane.send_text"]


def test_list_normalizes_all_tabs_with_canonical_status() -> None:
    transport = ScriptedTransport(
        states=[
            {
                "sessions": [
                    state_entry(),
                    state_entry(
                        session_id=OTHER_SESSION_ID,
                        lifecycle="exited",
                        activity="unknown",
                        health="stale",
                    ),
                ]
            }
        ],
        duplicate_label=True,
    )

    result = make_bridge(transport).list_tabs()

    assert result["source"] == "mycmux"
    assert [item["session_id"] for item in result["sessions"]] == [
        SESSION_ID,
        OTHER_SESSION_ID,
    ]
    first = result["sessions"][0]
    assert first == {
        "source": "mycmux",
        "workspace": {"id": "workspace-a", "name": "Main"},
        "pane": {"id": "pane-a", "label": "Agents"},
        "tab": {"id": "tab-a", "type": "terminal"},
        "session_id": SESSION_ID,
        "label": "worker",
        "agent_kind": "claude-codex",
        "agent_id": "claude-codex",
        "agent_session_id": "agent-a",
        "claude_session_id": "claude-a",
        "lifecycle": "alive",
        "activity": "idle",
        "attention": "none",
        "attention_id": None,
        "health": "fresh",
        "input_revision": 5,
        "send_status": "candidate",
        "send_reason": "",
        "ui_state": "idle",
    }


@pytest.mark.parametrize(
    ("observed", "expected"),
    [
        ({"displayKind": "antigravity"}, "agy"),
        ({"liveAgentKind": "antigravity", "displayKind": None}, "agy"),
        ({"displayKind": "hermes"}, "hermes"),
        ({"displayKind": "omp"}, "omp"),
        ({"displayKind": "cursor"}, "cursor"),
        ({"liveAgentKind": None, "displayKind": None}, "shell"),
        ({}, "shell"),
    ],
)
def test_list_names_clis_that_only_the_display_kind_knows(
    observed: dict[str, Any], expected: str
) -> None:
    # An agy tab is stored as a shell-starter tab with no agent kind.
    class LauncherTransport(ScriptedTransport):
        def __call__(self, command: str, args: dict[str, Any]) -> Any:
            if command != "pane.list_all":
                return super().__call__(command, args)
            result = pane_list_all()
            tab = result["panes"][0]["tabs"][0]
            for key in ("agentKind", "declaredTarget", "lastProcess"):
                tab.pop(key, None)
            tab["agentId"] = "shell-starter"
            tab.update(observed)
            return result

    bridge = make_bridge(LauncherTransport(states=[{"sessions": [state_entry()]}]))

    assert bridge.list_tabs()["sessions"][0]["agent_kind"] == expected
    if expected != "shell":
        assert bridge.resolve_target(session_id=None, target=expected) == SESSION_ID


def test_read_requires_exact_pty_session_and_caps_snapshot() -> None:
    lines = [f"line-{index}" for index in range(400)]
    transport = ScriptedTransport(screens=[lines])

    result = make_bridge(transport).read(SESSION_ID, 999)

    assert result["lines"] == lines
    assert result["metadata"] == {
        "kind": "logical_screen_snapshot",
        "transcript": False,
        "max_lines": 400,
    }
    pane_read = next(args for cmd, args in transport.calls if cmd == "pane.read")
    assert pane_read["lines"] == 400
    with pytest.raises(BridgeError, match="exactly once"):
        make_bridge(transport).read("pane-a")


def test_target_resolution_uses_control_label_not_display_name() -> None:
    class NamedTransport(ScriptedTransport):
        def __call__(self, command: str, args: dict[str, Any]) -> dict[str, Any]:
            if command == "pane.list_all":
                result = pane_list_all()
                result["panes"][0]["tabs"][0]["display_name"] = "toolx review"
                return result
            return super().__call__(command, args)

    bridge = make_bridge(NamedTransport())
    assert bridge.resolve_target(session_id=None, target="worker") == SESSION_ID
    with pytest.raises(BridgeError, match="matched 0"):
        bridge.resolve_target(session_id=None, target="toolx review")


def test_target_resolution_rejects_zero_and_duplicate_labels() -> None:
    bridge = make_bridge(ScriptedTransport())
    with pytest.raises(BridgeError, match="matched 0"):
        bridge.resolve_target(session_id=None, target="missing")

    duplicate = make_bridge(ScriptedTransport(duplicate_label=True))
    with pytest.raises(BridgeError, match="matched 2"):
        duplicate.resolve_target(session_id=None, target="worker")


@pytest.mark.parametrize("prompt, extra", [("❯", []), ("›", []), ("❯", ["--expect-attention", "done"])])
def test_follow_up_keeps_the_finished_turn_id_through_enter(monkeypatch, capsys, prompt, extra):
    draft = [prompt + " hello"]
    transport = ScriptedTransport(screens=[[prompt], [prompt], draft, draft, draft, [prompt]])
    entry = transport.states[0]["sessions"][0]
    entry["view"]["attention"] = {"kind": "done", "attention_id": "turn-1"}
    entry.update(ui_state="done", seat={"kind": "ended", "needs_you": False})
    cli = type("FakeCli", (), {"send_request": transport})
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: cli)
    monkeypatch.setattr(bridge_module, "Bridge", make_bridge)

    code = bridge_module.main(["send", "--session", SESSION_ID, "--text", "hello",
                               "--expect-conversation", "agent-a", *extra])

    assert code == 0 and json.loads(capsys.readouterr().out)["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(w.get("key"), w["expectedInputRevision"]) for w in writes] == [(None, 5), ("enter", 6)]
    assert all(w["expectedAttentionId"] == "turn-1" and w["expectedAgentSessionId"] == "agent-a" for w in writes)


@pytest.mark.parametrize("attention", ["none", "done"])
def test_an_explicit_none_refuses_a_finished_turn(monkeypatch, capsys, attention):
    draft = ["❯ hello"]
    transport = ScriptedTransport(screens=[["❯"], ["❯"], draft, draft, draft, ["❯"]])
    if attention == "done":
        entry = transport.states[0]["sessions"][0]
        entry["view"]["attention"] = {"kind": "done", "attention_id": "turn-1"}
        entry.update(ui_state="done", seat={"kind": "ended", "needs_you": False})
    cli = type("FakeCli", (), {"send_request": transport})
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: cli)
    monkeypatch.setattr(bridge_module, "Bridge", make_bridge)

    code = bridge_module.main(["send", "--session", SESSION_ID, "--text", "hello", "--expect-attention", "none"])

    output = capsys.readouterr()
    if attention == "none":
        assert code == 0 and json.loads(output.out)["result"] == "observed_delivered"
        assert [w.get("key") for w in send_calls(transport)] == [None, "enter"]
    else:
        assert code == 1 and json.loads(output.err)["result"] == "stale_target"
        assert send_calls(transport) == []


@pytest.mark.parametrize("seat", [
    {"kind": "cut", "needs_you": True},
    {"kind": "limit", "limit_reset": True, "needs_you": True},
], ids=["cut-off", "limit-over"])
@pytest.mark.parametrize("extra", [{}, {"expected_attention": "done"}], ids=["plain", "expects-done"])
def test_follow_up_reaches_a_conversation_that_only_waits_for_more(seat, extra):
    draft = ["❯ hello"]
    transport = ScriptedTransport(screens=[["❯"], ["❯"], draft, draft, draft, ["❯"]])
    entry = transport.states[0]["sessions"][0]
    entry["view"]["attention"] = {"kind": "done", "attention_id": "turn-1"}
    entry.update(ui_state="done", seat=seat)
    result = make_bridge(transport).send("hello", session_id=SESSION_ID, **extra)
    assert result["result"] == "observed_delivered"
    assert [w.get("key") for w in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("attention, seat, reason", [
    ("input", "needs_answer", "質問"), ("approval", "needs_answer", "許可"),
    ("error", None, "エラー"), ("rate_limited", None, "利用上限"),
    ("done", "error", "エラー"), ("done", "limit", "利用上限"),
    ("done", "needs_answer", "質問"),
])
def test_follow_up_refuses_blocked_tabs_before_writing(attention, seat, reason):
    entry = state_entry(attention=attention, attention_id="turn-1")
    if seat:
        entry["seat"] = {"kind": seat}
    transport = ScriptedTransport(states=[{"sessions": [entry]}])
    with pytest.raises(BridgeError, match=reason + ".*ください") as error:
        make_bridge(transport).send("hello", session_id=SESSION_ID)
    assert error.value.kind == "stale_target" and not send_calls(transport)


@pytest.mark.parametrize("seat, identity", [("limit", "turn-1"), ("error", "turn-1"), ("ended", "turn-2")])
def test_follow_up_stops_if_finished_turn_changes_before_enter(seat, identity):
    initial = state_response(attention="done", attention_id="turn-1")
    changed = state_response(attention="done", attention_id=identity, input_revision=6)
    changed["sessions"][0]["seat"] = {"kind": seat}
    transport = ScriptedTransport(states=[initial, initial, changed], screens=[["❯"], ["❯"], ["❯ hello"]])
    result = make_bridge(transport).send("hello", session_id=SESSION_ID)
    assert result["result"] == "stale_target" and not result["enter_sent"]
    assert [w.get("key") for w in send_calls(transport)] == [None]


def test_send_rejects_stale_unknown_and_degraded_without_writes() -> None:
    for entry in (
        state_response(lifecycle="exited"),
        state_response(lifecycle="unknown"),
        state_response(health="degraded"),
    ):
        transport = ScriptedTransport(states=[entry])
        with pytest.raises(BridgeError):
            make_bridge(transport).send("hello", session_id=SESSION_ID)
        assert send_calls(transport) == []


@pytest.mark.parametrize("size, limit", [(100, 10), (667, 10.001), (5_000, 23), (20_000, 60)])
@pytest.mark.parametrize("visible", [True, False])
def test_send_waits_for_the_draft_until_its_deadline(size, limit, visible):
    clock = ManualClock()
    transport = ScriptedTransport()
    text = "界" * size

    def request(cmd, args):
        result = transport(cmd, args)
        if cmd == "pane.read":
            shown = visible and clock.now >= limit - 1 and len(send_calls(transport)) == 1
            result["lines"] = ["PS> " + (text if shown else "")]
        if cmd == "pane.send_text" and args.get("key"):
            assert limit - 1 <= clock.now < limit
        return result

    result = Bridge(request, sleep=clock.sleep, clock=lambda: clock.now).send(text, session_id=SESSION_ID)
    assert result["enter_sent"] is visible
    assert result["result"] == ("observed_delivered" if visible else "draft_not_observed")
    assert [w.get("key") for w in send_calls(transport)] == ([None, "enter"] if visible else [None])
    assert clock.sleeps[0] == 0.2 and max(clock.sleeps) == 1
    assert sum(cmd == "pane.list_all" for cmd, _ in transport.calls) <= 4
    if not visible:
        assert clock.now == pytest.approx(limit)


@pytest.mark.parametrize("failed", ["pane.read", "session.state_view"])
@pytest.mark.parametrize("first_failure", [1, 3, "late"])
def test_send_retries_two_unavailable_reads_even_at_final_check(failed, first_failure):
    transport = ScriptedTransport()
    clock = ManualClock()
    reads = 0

    def request(cmd, args):
        nonlocal reads
        reply = transport(cmd, args)
        if len(send_calls(transport)) == 1 and (first_failure != "late" or clock.now >= 9):
            if cmd == failed:
                reads += 1
                start = 1 if first_failure == "late" else first_failure
                if reads == start:
                    raise OSError("unavailable")
                if reads == start + 1:
                    return {}
            if cmd == "pane.read":
                reply["lines"] = ["PS> hello"]
        return reply

    result = Bridge(request, sleep=clock.sleep, clock=lambda: clock.now).send("hello", session_id=SESSION_ID)
    assert result["result"] == "observed_delivered"
    assert [w.get("key") for w in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("failed", ["pane.read", "session.state_view"])
def test_two_slow_draft_reads_leave_time_to_submit_once(failed):
    from types import SimpleNamespace

    clock = ManualClock()
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], *[["PS> hello"]] * 3, ["PS>"]])
    timeouts = []

    def timed_request(cmd, args, deadline):
        assert len(send_calls(transport)) == 1
        assert clock.now < deadline <= min(10, clock.now + 3)
        if cmd == failed and len(timeouts) < 2:
            timeouts.append(deadline - clock.now)
            clock.now = deadline
            raise TimeoutError("read timed out")
        return transport(cmd, args)

    cli = SimpleNamespace(send_request=transport, send_request_until=timed_request)
    bridge = Bridge(lambda cmd, args: bridge.cli_request(cli, cmd, args),
                    sleep=clock.sleep, clock=lambda: clock.now)
    result = bridge.send("hello", session_id=SESSION_ID)
    assert len(timeouts) == 2 and clock.now < 10
    assert result["result"] == "observed_delivered"
    assert [w.get("key") for w in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("health", ["degraded", "stale"])
@pytest.mark.parametrize("recover", [True, False])
def test_unhealthy_draft_state_is_retried_until_fresh_or_expired(health, recover):
    clock = ManualClock()
    transport = ScriptedTransport()

    def request(cmd, args):
        reply = transport(cmd, args)
        if len(send_calls(transport)) == 1:
            if cmd == "session.state_view" and (not recover or clock.now < 0.5):
                reply["sessions"][0]["view"]["health"] = health
            if cmd == "pane.read":
                reply["lines"] = ["PS> hello"]
        return reply

    result = Bridge(request, sleep=clock.sleep, clock=lambda: clock.now).send("hello", session_id=SESSION_ID)
    assert result["result"] == ("observed_delivered" if recover else "draft_not_observed")
    assert result["text_written"] is True and result["enter_sent"] is recover
    assert [w.get("key") for w in send_calls(transport)] == ([None, "enter"] if recover else [None])
    if recover:
        assert 0.5 <= clock.now < 10
    else:
        assert clock.now == pytest.approx(10)


@pytest.mark.parametrize("change", [
    {"input_revision": 7}, {"epoch": 8}, {"attention": "input"},
    {"attention": "approval", "attention_id": "new"}, {"attention_id": "new"},
    {"lifecycle": "exited", "health": "degraded"}, {"epoch": 8, "health": "stale"},
    {"attention": "input", "health": "degraded"}, {"attention": "approval", "health": "stale"},
])
def test_send_stops_on_the_first_change_while_waiting(change):
    clock = ManualClock()
    transport = ScriptedTransport()

    def request(cmd, args):
        reply = transport(cmd, args)
        if cmd == "session.state_view" and clock.now >= 4:
            return state_response(**{"input_revision": 6, **change})
        return reply

    result = Bridge(request, sleep=clock.sleep, clock=lambda: clock.now).send("hello", session_id=SESSION_ID)
    assert result["result"] in {"prompt_changed", "stale_target"}
    assert not result["enter_sent"] and 4 <= clock.now < 5
    assert len(send_calls(transport)) == 1


def test_send_does_not_retry_a_screen_from_another_terminal():
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], ["PS> hello"]])

    def request(cmd, args):
        reply = transport(cmd, args)
        if cmd == "pane.read" and transport.screen_index == 3:
            reply["sessionId"] = OTHER_SESSION_ID
        return reply

    result = make_bridge(request).send("hello", session_id=SESSION_ID)
    assert result["result"] == "stale_target" and result["text_written"] is True
    assert not result["enter_sent"] and len(send_calls(transport)) == 1


@pytest.mark.parametrize("receipt, expected", [
    ({"textWritten": True, "writeMayHaveOccurred": True, "enterWritten": None}, True),
    ({"sent": False, "textWritten": True, "reason": "send_deadline"}, True),
    ({"textWritten": False, "writeMayHaveOccurred": True}, "unknown"),
    ({"textWritten": False, "enterWritten": None}, "unknown"),
    ({"textWritten": False, "reason": "send_deadline"}, "unknown"),
    ({"sent": False, "reason": "codex_startup_timeout"}, "unknown"),
    ({"textWritten": False}, False),
    ({"sent": False, "reason": "input_revision"}, False),
    ({"sent": False, "reason": "text_too_long"}, False),
    ({"sent": False, "reason": "unexpected"}, "unknown"),
    ({"ok": False, "outcome": "unknown"}, "unknown"),
    (None, "unknown"),
    (TimeoutError("no response"), "unknown"),
    ({"sent": False, "reason": "codex_startup_timeout", "textWritten": False, "enterWritten": False}, False),
    ({"sent": False, "reason": "codex_startup_timeout", "textWritten": False, "writeMayHaveOccurred": True}, "unknown"),
])
def test_send_reports_the_text_write_receipt_without_resubmitting(receipt, expected):
    transport = ScriptedTransport()

    def request(cmd, args):
        reply = transport(cmd, args)
        if cmd == "pane.send_text":
            if isinstance(receipt, BaseException):
                raise receipt
            return receipt
        return reply

    result = make_bridge(request).send("hello", session_id=SESSION_ID)
    assert result["text_written"] == expected
    assert result["enter_sent"] is False
    assert len(send_calls(transport)) == 1


@pytest.mark.parametrize("reply", [{"unverified": True}, {"sent": True}, {"queuedBytes": 5}])
def test_send_recognizes_legacy_text_receipts_when_enter_reply_is_lost(reply):
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], ["PS> hello"]])

    def request(cmd, args):
        result = transport(cmd, args)
        if cmd == "pane.send_text":
            if args.get("key"):
                raise TimeoutError("lost Enter receipt")
            return reply
        return result

    result = make_bridge(request).send("hello", session_id=SESSION_ID)
    assert result["text_written"] is True and result["enter_sent"] is True
    assert [w.get("key") for w in send_calls(transport)] == [None, "enter"]


def test_send_rechecks_the_deadline_after_the_final_screen_read():
    clock = ManualClock()
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], ["PS> hello"]])

    def request(cmd, args):
        reply = transport(cmd, args)
        if cmd == "pane.read" and transport.screen_index == 5:
            clock.now = 10.0
        return reply

    result = Bridge(request, sleep=clock.sleep, clock=lambda: clock.now).send("hello", session_id=SESSION_ID)
    assert not result["enter_sent"]
    assert len(send_calls(transport)) == 1


def test_send_text_draft_enter_once_residue_clears_and_state_transitions() -> None:
    text = "bridge delivery probe"
    transport = ScriptedTransport(
        states=[
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=11, input_revision=7, activity="running_silent"),
        ],
        screens=[
            ["prompt>"],
            ["prompt>"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            ["processing"],
        ],
    )

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [write.get("key") for write in writes] == [None, "enter"]
    assert writes[0]["text"] == text
    assert writes[0]["enter"] is False
    assert writes[1]["text"] == ""
    assert writes[1]["enter"] is False
    assert writes[0]["expectedAttentionId"] is None
    assert writes[1]["expectedAttentionId"] is None
    assert writes[0]["expectedInputRevision"] == 5
    assert writes[1]["expectedInputRevision"] == 6


def test_send_binds_enter_revision_to_its_own_text_write() -> None:
    text = "bridge revision probe"
    transport = ScriptedTransport(
        states=[
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=99),
            state_response(revision=10, input_revision=99),
        ],
        screens=[
            ["prompt>"],
            ["prompt>"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
        ],
    )

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "prompt_changed"
    writes = send_calls(transport)
    assert [write.get("key") for write in writes] == [None]


@pytest.mark.parametrize(
    ("screens", "expected"),
    [
        ([["prompt>"], ["prompt>"], ["prompt>"], ["prompt>"]], "draft_not_observed"),
        ([["prompt>"], ["prompt>"], ["unrelated output"], ["unrelated output"]], "screen_changed_ambiguously"),
    ],
)
def test_send_never_enters_when_draft_is_not_stably_visible(
    screens: list[list[str]], expected: str
) -> None:
    transport = ScriptedTransport(screens=screens)

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == expected
    assert [write.get("key") for write in send_calls(transport)] == [None]


def test_send_does_not_treat_existing_output_as_a_new_draft() -> None:
    transport = ScriptedTransport(
        screens=[
            ["previous: hello", "PS>"],
            ["previous: hello", "PS>"],
            ["previous: hello", "PS>"],
            ["previous: hello", "PS>"],
        ]
    )

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == "draft_not_observed"
    assert result["enter_sent"] is False
    assert [write.get("key") for write in send_calls(transport)] == [None]


def test_send_refuses_prompt_change_before_enter_without_extra_key() -> None:
    text = "hello"
    transport = ScriptedTransport(
        screens=[
            ["prompt>"],
            ["prompt>"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            ["different screen"],
        ]
    )

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "prompt_changed"
    assert [write.get("key") for write in send_calls(transport)] == [None]


def test_send_classifies_residue_without_second_enter() -> None:
    text = "hello"
    transport = ScriptedTransport(
        states=[
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=5),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=6),
            state_response(revision=10, input_revision=7),
            state_response(revision=11, input_revision=7, activity="running_silent"),
            state_response(revision=11, input_revision=7, activity="running_silent"),
        ],
        screens=[
            ["PS>"],
            ["PS>"],
            [f"PS> {text}"],
            [f"PS> {text}"],
            [f"PS> {text}"],
            [f"PS> {text}"],
            [f"PS> {text}"],
        ],
    )

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "residue_remains"
    assert result["enter_sent"] is True
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


def test_send_rejects_epoch_change_after_enter() -> None:
    text = "hello"
    transport = ScriptedTransport(
        states=[
            *[state_response(epoch=7, revision=10, input_revision=5 + (index >= 2) + (index >= 5))
              for index in range(5)],
            *[state_response(epoch=8, revision=11, input_revision=7) for _ in range(2)],
        ],
        screens=[
            ["prompt>"],
            ["prompt>"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            [f"prompt> {text}"],
            ["processing"],
        ],
    )

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "verification_unavailable"
    assert result["enter_sent"] is True
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


SINGLE_ASK = [
    "────────────────────────",
    "☐ Fruit",
    "Pick a fruit",
    "❯ 1. Apple",
    "2. Banana",
    "3. Type something.",
    "────────────────────────",
    "4. Chat about this",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
]
TABBED_FIRST = [
    "────────────────────────",
    "☐  ☐ Colour  ☐ Size  ✔ Submit  ▶",
    "Pick a colour",
    "❯ 1. Red",
    "2. Green",
    "3. Type something.",
    "────────────────────────",
    "4. Chat about this",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
]
TABBED_SECOND = [
    "────────────────────────",
    "☐  ☑ Colour  ☐ Size  ✔ Submit  ▶",
    "Pick a size",
    "❯ 1. Small",
    "2. Large",
    "3. Type something.",
    "────────────────────────",
    "4. Chat about this",
    "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
]
REVIEW = [
    "────────────────────────",
    "☐  ☑ Colour  ☑ Size  ✔ Submit  ▶",
    "Review your answers",
    "● Pick a colour",
    "→ Green",
    "● Pick a size",
    "→ Large",
    "Ready to submit your answers?",
    "❯ 1. Submit answers",
    "2. Cancel",
]
REVIEW_MULTI = [
    "────────────────────────",
    "☐  ☑ Toppings  ✔ Submit  ▶",
    "Review your answers",
    "● Pick toppings",
    "→ Cheese, Onion",
    "Ready to submit your answers?",
    "❯ 1. Submit answers",
    "2. Cancel",
]
MULTI_START = [
    "────────────────────────",
    "☐  ☐ Toppings  ✔ Submit  ▶",
    "Pick toppings",
    "❯ 1. [ ] Cheese",
    "2. [ ] Bacon",
    "3. [ ] Onion",
    "4. [ ] Type something",
    "Submit",
    "────────────────────────",
    "5. Chat about this",
    "Enter to select · ↑/↓ to navigate · Esc to cancel",
]
MULTI_TOGGLED_1 = [line.replace("1. [ ] Cheese", "1. [✔] Cheese") for line in MULTI_START]
MULTI_TOGGLED_3 = [line.replace("3. [ ] Onion", "3. [✔] Onion") for line in MULTI_TOGGLED_1]
MULTI_DOWN_1 = [line.replace("❯ 1. [✔]", "1. [✔]").replace("2. [ ]", "❯ 2. [ ]") for line in MULTI_TOGGLED_3]
MULTI_DOWN_2 = [line.replace("❯ 2. [ ]", "2. [ ]").replace("3. [✔]", "❯ 3. [✔]") for line in MULTI_DOWN_1]
MULTI_DOWN_3 = [line.replace("❯ 3. [✔]", "3. [✔]").replace("4. [ ]", "❯ 4. [ ]") for line in MULTI_DOWN_2]
MULTI_DOWN_4 = [
    "4. [ ] Type something"
    if line == "❯ 4. [ ] Type something"
    else "❯ Submit"
    if line == "Submit"
    else line
    for line in MULTI_DOWN_3
]

# Each change leaves the previous frame visible for one poll before the next two reads.
MULTI_SCREENS = [
    frame
    for frame in (
        MULTI_START, MULTI_TOGGLED_1, MULTI_TOGGLED_3, MULTI_DOWN_1, MULTI_DOWN_2,
        MULTI_DOWN_3, MULTI_DOWN_4,
    )
    for _ in range(3)
]

# Keep the pending request independent of the displayed choices and the caller's answers.
FRUIT_QUESTIONS = [
    {"header": "Fruit", "question": "Pick a fruit", "multiSelect": False, "labels": ["Apple", "Banana"]},
]
TABBED_QUESTIONS = [
    {"header": "Colour", "question": "Pick a colour", "multiSelect": False, "labels": ["Red", "Green"]},
    {"header": "Size", "question": "Pick a size", "multiSelect": False, "labels": ["Small", "Large"]},
]
TOPPING_QUESTIONS = [
    {"header": "Toppings", "question": "Pick toppings", "multiSelect": True, "labels": ["Cheese", "Bacon", "Onion"]},
]

# Synthetic answers in the format of Claude Code 2.1.346's result_rows.
RECEIPT_TITLE = "● Answered Claude's questions:"
FRUIT_RECEIPT = [RECEIPT_TITLE, "⎿ \xa0· Pick a fruit → Banana"]
TABBED_RECEIPT = [RECEIPT_TITLE, "⎿ \xa0· Pick a colour → Green", "· Pick a size → Large"]
TOPPING_RECEIPT = [RECEIPT_TITLE, "⎿ \xa0· Pick toppings → Cheese, Onion"]


def ask_target(
    questions: list[dict[str, Any]],
    *,
    input_revision: int = 5,
    attention_id: str | None = "ask-a",
    epoch: int = 7,
    tab_id: str = "tab-a",
) -> dict[str, Any]:
    return {
        "tab_id": tab_id,
        "epoch": epoch,
        "input_revision": input_revision,
        "attention_id": attention_id,
        "questions": deepcopy(questions),
    }


class AskTransport(ScriptedTransport):
    def __init__(
        self,
        screens: list[list[str]],
        *,
        attention: str = "input",
        states: list[dict[str, Any]] | None = None,
        close_after_writes: int | None = None,
    ) -> None:
        super().__init__(
            states=states or [state_response(attention=attention, attention_id="ask-a")],
            screens=screens,
        )
        # A single state is the starting point. An explicit sequence can model outside input.
        self.auto_input_revision = len(self.states) == 1
        self.close_after_writes = close_after_writes

    def __call__(self, cmd: str, args: dict[str, Any]) -> Any:
        reply = super().__call__(cmd, args)
        if cmd == "session.state_view":
            entry, = reply["sessions"]
            view = entry["view"]
            if self.close_after_writes is not None and len(send_calls(self)) >= self.close_after_writes:
                # Clearing the hook must preserve the epoch and the last accepted input revision.
                view["attention"] = {"kind": "none", "attention_id": None, "sources": []}
                view["session_revision"] += 1
                entry["ui_state"] = view["activity"]
            elif view["attention"]["kind"] == "input":
                view["attention"].setdefault("sources", ["hook"])
        return reply


def test_ask_parser_rejects_unstructured_screen() -> None:
    assert scan_ask_question(["ordinary shell output"]) is None


def test_ask_parser_accepts_measured_symbols_and_spaced_tab_labels() -> None:
    screen = [
        "────────────────────────",
        "☐  ☐ Output format  ☐ Density  ✔ Submit  ▶",
        "Choose output format",
        "❯ 1. Markdown",
        "2. Plain text",
        "Enter to select · Tab/Arrow keys to navigate · Esc to cancel",
    ]

    parsed = scan_ask_question(screen)

    assert parsed is not None
    assert parsed["kind"] == "tabbed"
    assert [tab["label"] for tab in parsed["tabs"]] == ["Output format", "Density"]


def test_ask_parser_joins_wrapped_question_and_rejects_stale_footer() -> None:
    wrapped = [
        "────────────────────────",
        "☐ Fixture",
        "Which deployment target should",
        "we use for production?",
        "❯ 1. Linux",
        "2. Windows",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ]
    parsed = scan_ask_question(wrapped)
    assert parsed is not None
    assert parsed["question"] == "Which deployment target should we use for production?"
    assert scan_ask_question([*wrapped, "answer accepted", "$ "]) is None


def test_ask_parser_does_not_treat_numbered_question_as_an_option() -> None:
    screen = [
        "────────────────────────",
        "☐ Fixture",
        "1. Which layout do you prefer?",
        "❯ 1. Compact",
        "2. Roomy",
        "Enter to select · ↑/↓ to navigate · Esc to cancel",
    ]

    parsed = scan_ask_question(screen)

    assert parsed is not None
    assert parsed["question"] == "1. Which layout do you prefer?"
    assert [option["label"] for option in parsed["options"]] == ["Compact", "Roomy"]


def test_state_schema_requires_non_negative_input_revision() -> None:
    invalid = state_response()
    del invalid["sessions"][0]["input_revision"]
    with pytest.raises(BridgeError, match="input revision"):
        make_bridge(ScriptedTransport(states=[invalid])).status(SESSION_ID)


def test_strict_state_accepts_null_input_revision_but_send_stays_unavailable() -> None:
    state = state_response(input_revision=None, lifecycle="alive")
    transport = ScriptedTransport(states=[state])
    assert make_bridge(transport).status(SESSION_ID)["input_revision"] is None
    with pytest.raises(BridgeError, match="input revision") as error:
        make_bridge(transport).send("hello", session_id=SESSION_ID)
    assert error.value.kind == "verification_unavailable"
    assert not send_calls(transport)


def test_strict_state_rejects_string_input_revision() -> None:
    with pytest.raises(BridgeError, match="input revision"):
        make_bridge(ScriptedTransport(states=[state_response(input_revision="0")])).status(SESSION_ID)


def test_answer_ask_single_uses_one_digit_and_zero_enter_keys() -> None:
    transport = AskTransport([SINGLE_ASK, SINGLE_ASK, FRUIT_RECEIPT], close_after_writes=1)

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick a fruit": 2}, expected_target=ask_target(FRUIT_QUESTIONS),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(write["text"], write.get("key"), write["enter"]) for write in writes] == [
        ("2", None, False)
    ]
    assert writes[0]["expectedInputRevision"] == 5
    assert writes[0]["expectedAttentionId"] == "ask-a"


@pytest.mark.parametrize(
    ("after", "close_after_writes"),
    [
        pytest.param([["done"]], 1, id="unrelated-output"),
        pytest.param([[RECEIPT_TITLE, "⎿ \xa0· Pick a fruit → Apple"]], 1, id="wrong-answer"),
        pytest.param([FRUIT_RECEIPT], None, id="still-pending"),
        pytest.param([FRUIT_RECEIPT, FRUIT_RECEIPT, SINGLE_ASK], 1, id="question-returns"),
    ],
)
def test_answer_ask_does_not_confirm_an_unverified_final_digit(
    after: list[list[str]], close_after_writes: int | None,
) -> None:
    transport = AskTransport([SINGLE_ASK, SINGLE_ASK, *after], close_after_writes=close_after_writes)

    with pytest.raises(BridgeError, match="final AskUserQuestion response was not verified") as error:
        make_bridge(transport).answer_ask(
            SESSION_ID, {"Pick a fruit": 2}, expected_target=ask_target(FRUIT_QUESTIONS),
        )

    assert (error.value.kind, error.value.ask_stage) == ("verification_unavailable", "submit")
    assert [write["text"] for write in send_calls(transport)] == ["2"]


def test_answer_ask_keeps_screen_bound_input_revision_when_reobservation_advances() -> None:
    transport = AskTransport(
        [SINGLE_ASK, SINGLE_ASK],
        states=[
            state_response(attention="input", attention_id="ask-a", revision=10, input_revision=5),
            state_response(attention="input", attention_id="ask-a", revision=10, input_revision=6),
        ],
    )

    # An outside write invalidates the screen, even when the visible rows are identical.
    with pytest.raises(BridgeError, match="input revision changed outside this send") as error:
        make_bridge(transport).answer_ask(
            SESSION_ID, {"Pick a fruit": 2}, expected_target=ask_target(FRUIT_QUESTIONS),
        )

    assert (error.value.kind, error.value.ask_stage) == ("prompt_changed", "none")
    assert send_calls(transport) == []


def test_answer_ask_advances_input_revision_after_each_accepted_write() -> None:
    transport = AskTransport(
        [TABBED_FIRST, TABBED_FIRST, TABBED_SECOND, TABBED_SECOND, REVIEW, REVIEW, TABBED_RECEIPT],
        close_after_writes=3,
    )

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick a colour": 2, "Pick a size": 2}, expected_target=ask_target(TABBED_QUESTIONS),
    )

    assert result["result"] == "observed_delivered"
    assert [write["expectedInputRevision"] for write in send_calls(transport)] == [5, 6, 7]


def test_answer_ask_accepts_approval_attention() -> None:
    """Keep the original regression ID. Approval attention now blocks even a matching Ask."""
    transport = AskTransport([SINGLE_ASK], attention="approval")

    with pytest.raises(BridgeError, match="no supported AskUserQuestion attention") as error:
        make_bridge(transport).answer_ask(
            SESSION_ID, {"Pick a fruit": 2}, expected_target=ask_target(FRUIT_QUESTIONS),
        )

    assert (error.value.kind, error.value.ask_stage) == ("prompt_changed", "none")
    assert send_calls(transport) == []


def test_answer_ask_multiple_questions_uses_digits_only() -> None:
    transport = AskTransport(
        [TABBED_FIRST, TABBED_FIRST, TABBED_SECOND, TABBED_SECOND, REVIEW, REVIEW, TABBED_RECEIPT],
        close_after_writes=3,
    )

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick a colour": 2, "Pick a size": 2}, expected_target=ask_target(TABBED_QUESTIONS),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(write["text"], write.get("key"), write["enter"]) for write in writes] == [
        ("2", None, False),
        ("2", None, False),
        ("1", None, False),
    ]


@pytest.mark.parametrize(
    ("pending", "reason"),
    [
        pytest.param(None, "cannot establish the current question tab", id="missing"),
        pytest.param(
            [dict(TABBED_QUESTIONS[0], labels=["Green", "Red"]), TABBED_QUESTIONS[1]],
            "pending Ask choices differ",
            id="reordered-options",
        ),
    ],
)
def test_answer_ask_needs_a_matching_pending_request_before_the_first_tab_digit(
    pending: list[dict[str, Any]] | None, reason: str,
) -> None:
    transport = AskTransport([TABBED_FIRST])
    target = ask_target(pending) if pending is not None else None

    with pytest.raises(BridgeError, match=reason) as error:
        make_bridge(transport).answer_ask(
            SESSION_ID, {"Pick a colour": 2, "Pick a size": 2}, expected_target=target,
        )

    assert (error.value.kind, error.value.ask_stage) == ("prompt_changed", "none")
    assert send_calls(transport) == []


def test_answer_ask_never_resends_a_digit_while_screen_is_stale() -> None:
    transport = AskTransport([TABBED_FIRST])

    with pytest.raises(BridgeError, match="single-choice response did not advance") as error:
        make_bridge(transport, observations=5).answer_ask(
            SESSION_ID, {"Pick a colour": 2, "Pick a size": 2}, expected_target=ask_target(TABBED_QUESTIONS),
        )

    assert (error.value.kind, error.value.ask_stage) == ("verification_unavailable", "next")
    assert [write["text"] for write in send_calls(transport)] == ["2"]


def test_answer_ask_rejects_mismatched_review_without_submission() -> None:
    wrong_review = [line.replace("Green", "Red") for line in REVIEW]
    transport = AskTransport([TABBED_FIRST, TABBED_FIRST, TABBED_SECOND, TABBED_SECOND, wrong_review])

    with pytest.raises(BridgeError, match="review answers do not match") as error:
        make_bridge(transport).answer_ask(
            SESSION_ID, {"Pick a colour": 2, "Pick a size": 2}, expected_target=ask_target(TABBED_QUESTIONS),
        )

    assert (error.value.kind, error.value.ask_stage) == ("prompt_changed", "next")
    assert [write["text"] for write in send_calls(transport)] == ["2", "2"]


def test_resume_confirmed_multiselect_requires_its_observed_choices(tmp_path) -> None:
    transport = AskTransport(
        [*MULTI_SCREENS, *([REVIEW_MULTI] * 5), TOPPING_RECEIPT], close_after_writes=8,
    )
    first = make_bridge(transport)
    first.review_directory = tmp_path
    # The checked options have been observed, but the extra question prevents submission.
    with pytest.raises(BridgeError, match="review answers do not match"):
        first.answer_ask(
            SESSION_ID, {"Pick toppings": [1, 3], "Unseen question": 1},
            expected_target=ask_target(TOPPING_QUESTIONS),
        )
    assert len(send_calls(transport)) == 7

    resumed = make_bridge(transport)
    resumed.review_directory = tmp_path
    target = ask_target(TOPPING_QUESTIONS, input_revision=12)
    with pytest.raises(BridgeError, match="review answers do not match"):
        resumed.answer_ask(SESSION_ID, {"Pick toppings": ["Onion", "Bacon"]}, expected_target=target)
    assert len(send_calls(transport)) == 7
    result = resumed.answer_ask(SESSION_ID, {"Pick toppings": ["Onion", "Cheese"]}, expected_target=target)
    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert len(writes) == 8
    assert (writes[-1]["text"], writes[-1]["expectedInputRevision"]) == ("1", 12)


@pytest.mark.parametrize("change", [
    "epoch-and-question", "question", "input-revision", "during-review-read",
])
def test_review_does_not_save_choices_across_prompt_transition(tmp_path, change):
    screens = [*MULTI_SCREENS, *([REVIEW_MULTI] * 5), TOPPING_RECEIPT]

    class ReplacedQuestion(AskTransport):
        review_read = False

        def __call__(self, cmd, args):
            reply = super().__call__(cmd, args)
            if len(send_calls(self)) != 7:
                return reply
            if cmd == "pane.read" and reply["lines"] == REVIEW_MULTI:
                self.review_read = True
            if cmd == "session.state_view" and (change != "during-review-read" or self.review_read):
                entry, = reply["sessions"]
                if change in {"epoch-and-question", "during-review-read"}:
                    entry["view"]["session_epoch"] = 8
                    entry["input_revision"] = 0
                if change != "input-revision":
                    entry["view"]["attention"]["attention_id"] = "ask-b"
                else:
                    entry["input_revision"] += 1
            return reply

    transport = ReplacedQuestion(
        screens, states=[state_response(epoch=7, input_revision=0, attention="input", attention_id="ask-a")],
        close_after_writes=8,
    )
    first = make_bridge(transport)
    first.review_directory = tmp_path
    with pytest.raises(BridgeError):
        first.answer_ask(SESSION_ID, {"Pick toppings": [1, 3], "Unseen question": 1})
    assert len(send_calls(transport)) == 7
    saved = len(list(tmp_path.glob("*.json")))
    resumed = make_bridge(transport)
    resumed.review_directory = tmp_path
    outcome = "delivered"
    try:
        resumed.answer_ask(SESSION_ID, {"Pick toppings": ["Onion", "Cheese"]})
    except BridgeError as error:
        outcome = error.kind

    assert (saved, outcome, len(send_calls(transport)) - 7) == (0, "prompt_changed", 0)


@pytest.mark.parametrize("damage", [
    "other-tab", "tab-id", "session-id", "boolean-anchor", "question-type", "choice-type",
])
def test_review_rejects_evidence_from_another_tab_or_with_wrong_types(tmp_path, damage):
    origin = AskTransport(
        [MULTI_DOWN_4] * 2 + [REVIEW_MULTI] * 3,
        states=[state_response(epoch=1, input_revision=0, attention="input", attention_id="ask-source")],
    )
    first = make_bridge(origin)
    first.review_directory = tmp_path
    with pytest.raises(BridgeError, match="review answers do not match"):
        first.answer_ask(
            SESSION_ID, {"Pick toppings": [1, 3], "Unseen question": 1},
            expected_target=ask_target(TOPPING_QUESTIONS, epoch=1, input_revision=0, attention_id="ask-source"),
        )
    assert [args.get("key") for args in send_calls(origin)] == ["enter"]
    [source] = tmp_path.glob("*.json")
    record = json.loads(source.read_bytes())
    session = OTHER_SESSION_ID if damage == "other-tab" else SESSION_ID
    if damage == "tab-id":
        record["tab_id"] = "tab-b"
    elif damage == "session-id":
        record["session_id"] = OTHER_SESSION_ID
    elif damage == "boolean-anchor":
        assert record["anchor"][:2] == [1, 1]
        record["anchor"][:2] = [True, True]
    elif damage == "question-type":
        record["anchor"][2] = 0
    elif damage == "choice-type":
        # Preserve the rendered answer so that only the stored type distinguishes it.
        record["choices"]["Pick toppings"]["selected"] = "Cheese, Onion"

    transport = ScriptedTransport(
        screens=[REVIEW_MULTI, REVIEW_MULTI, TOPPING_RECEIPT],
        states=[state_response(session_id=session, epoch=1, input_revision=1,
                               attention="input", attention_id="ask-source")],
        duplicate_label=True,
    )
    resumed = make_bridge(transport)
    # Use a different evidence directory to avoid replacing the control record.
    resumed.review_directory = tmp_path / "resume"
    resumed.review_directory.mkdir()
    resumed._review_record_path(session).write_text(json.dumps(record), encoding="utf-8")
    target = ask_target(
        TOPPING_QUESTIONS, epoch=1, input_revision=1, attention_id="ask-source",
        tab_id="tab-b" if session == OTHER_SESSION_ID else "tab-a",
    )
    with pytest.raises(BridgeError, match="review answers do not match"):
        resumed.answer_ask(session, {"Pick toppings": ["Onion", "Cheese"]}, expected_target=target)

    assert not send_calls(transport)


def record_preselected_toppings(directory, question_id):
    transport = AskTransport(
        [MULTI_DOWN_4] * 2 + [REVIEW_MULTI] * 3,
        states=[state_response(input_revision=0, attention="input" if question_id else "none",
                               attention_id=question_id)],
    )
    bridge = make_bridge(transport)
    bridge.review_directory = directory
    # This answer supplies an extra question so the first call cannot submit.
    with pytest.raises(BridgeError):
        bridge.answer_ask(
            SESSION_ID, {"Pick toppings": [1, 3], "Unseen question": 1},
            expected_target=ask_target(TOPPING_QUESTIONS, input_revision=0, attention_id=question_id),
        )
    return len(send_calls(transport))


@pytest.mark.parametrize("question_id", [None, ""], ids=["null-id", "empty-id"])
def test_multiselect_without_question_id_never_saves_or_submits(tmp_path, question_id):
    # A's selected toppings and B's free text have the same heading and display.
    revision = record_preselected_toppings(tmp_path, question_id)
    saved = len(list(tmp_path.glob("*.json")))
    transport = AskTransport(
        [REVIEW_MULTI, REVIEW_MULTI, TOPPING_RECEIPT],
        states=[state_response(input_revision=revision, attention_id=question_id)],
        close_after_writes=1,
    )
    resumed = make_bridge(transport)
    resumed.review_directory = tmp_path
    try:
        resumed.answer_ask(SESSION_ID, {"Pick toppings": ["Onion", "Cheese"]})
    except BridgeError as exc:
        outcome, reason = exc.kind, str(exc)
    else:
        outcome, reason = "observed_delivered", ""

    assert (saved, len(send_calls(transport)), outcome) == (0, 0, "prompt_changed")
    assert reason


def test_existing_multiselect_record_without_question_id_is_not_reused(tmp_path):
    # Start with a real record for these exact rows. Only the question ID is missing.
    assert record_preselected_toppings(tmp_path, "ask-toppings") == 1
    [source] = tmp_path.glob("*.json")
    record = json.loads(source.read_bytes())
    assert record["anchor"][:3] == [7, 1, "ask-toppings"]
    record["anchor"][2] = None
    source.write_text(json.dumps(record), encoding="utf-8")

    transport = AskTransport(
        [REVIEW_MULTI, REVIEW_MULTI, TOPPING_RECEIPT],
        states=[state_response(input_revision=1)],
        close_after_writes=1,
    )
    resumed = make_bridge(transport)
    resumed.review_directory = tmp_path
    target = ask_target(TOPPING_QUESTIONS, input_revision=1, attention_id=None)
    with pytest.raises(BridgeError, match="review answers do not match"):
        resumed.answer_ask(SESSION_ID, {"Pick toppings": ["Onion", "Cheese"]}, expected_target=target)

    assert not send_calls(transport)


@pytest.mark.parametrize("switch_on_read", [0, 1, 2], ids=["same-tab", "first-read", "submit-read"])
def test_resume_rechecks_tab_registration_after_reading_review(tmp_path, switch_on_read):
    question_id = "ask-toppings"
    revision = record_preselected_toppings(tmp_path, question_id)
    assert revision == 1 and len(list(tmp_path.glob("*.json"))) == 1

    class TabRegistration(AskTransport):
        def __call__(self, cmd, args):
            reply = super().__call__(cmd, args)
            if cmd == "pane.list_all" and switch_on_read and self.screen_index >= switch_on_read:
                # Only the renderer tab changes. The PTY, state and screen stay the same.
                reply["panes"][0]["tabs"][0]["id"] = "tab-b"
            return reply

    transport = TabRegistration(
        [REVIEW_MULTI, REVIEW_MULTI, TOPPING_RECEIPT],
        states=[state_response(input_revision=revision, attention="input", attention_id=question_id)],
        close_after_writes=1,
    )
    resumed = make_bridge(transport)
    resumed.review_directory = tmp_path
    target = ask_target(TOPPING_QUESTIONS, input_revision=revision, attention_id=question_id)
    answers = {"Pick toppings": ["Onion", "Cheese"]}
    if switch_on_read:
        with pytest.raises(BridgeError, match="tab changed") as error:
            resumed.answer_ask(SESSION_ID, answers, expected_target=target)
        assert (error.value.kind, error.value.ask_stage) == ("stale_target", "none")
        assert not send_calls(transport)
    else:
        result = resumed.answer_ask(SESSION_ID, answers, expected_target=target)
        assert result["result"] == "observed_delivered"
        assert [args["text"] for args in send_calls(transport)] == ["1"]


def test_answer_ask_multiselect_uses_toggle_down_enter_review_sequence() -> None:
    transport = AskTransport(
        [*MULTI_SCREENS, REVIEW_MULTI, REVIEW_MULTI, TOPPING_RECEIPT], close_after_writes=8,
    )

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick toppings": [1, 3]}, expected_target=ask_target(TOPPING_QUESTIONS),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(write["text"], write.get("key"), write["enter"]) for write in writes] == [
        ("1", None, False),
        ("3", None, False),
        ("", "down", False),
        ("", "down", False),
        ("", "down", False),
        ("", "down", False),
        ("", "enter", False),
        ("1", None, False),
    ]


def test_answer_ask_multiselect_unchecks_unrequested_preselected_options() -> None:
    preselected = [line.replace("2. [ ] Bacon", "2. [✔] Bacon") for line in MULTI_START]
    transport = AskTransport(
        [*([preselected] * 3), *MULTI_SCREENS, *([REVIEW_MULTI] * 3), TOPPING_RECEIPT],
        close_after_writes=9,
    )

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick toppings": [1, 3]}, expected_target=ask_target(TOPPING_QUESTIONS),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [write["text"] for write in writes[:3]] == ["2", "1", "3"]
    assert [write["expectedInputRevision"] for write in writes] == list(range(5, 14))


def test_answer_ask_does_not_send_when_screen_is_unstructured() -> None:
    transport = AskTransport([["ordinary shell output"]])

    with pytest.raises(BridgeError, match="could not be parsed"):
        make_bridge(transport).answer_ask(SESSION_ID, {"Pick a fruit": 1})

    assert send_calls(transport) == []


def test_token_never_appears_in_stdout_stderr_or_exception(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    secret = "super-secret-socket-token"

    class ExplodingBridge:
        def __init__(self, _request: Any) -> None:
            raise RuntimeError(f"socket rejected token={secret}")

    fake_cli = type("FakeCli", (), {"send_request": lambda *_args: None})
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: Path("C:/repo"))
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _repo: fake_cli)
    monkeypatch.setattr(bridge_module, "Bridge", ExplodingBridge)

    assert bridge_module.main(["list"]) == 1
    captured = capsys.readouterr()
    assert secret not in captured.out
    assert secret not in captured.err
    assert "mycmux request failed" in captured.err

    error = BridgeError("verification_unavailable", "source checkout missing")
    assert secret not in str(error)


def test_list_keeps_live_and_exited_null_rows_and_ignores_unregistered_null():
    transport = ScriptedTransport(states=[{"sessions": [
        state_entry(),
        state_entry(session_id=OTHER_SESSION_ID, lifecycle="exited", input_revision=None),
        state_entry(session_id="unregistered-exited", lifecycle="exited", input_revision=None),
    ]}], duplicate_label=True)
    result = make_bridge(transport).list_tabs()
    assert "result" not in result
    live, exited = result["sessions"]
    assert live["input_revision"] == 5
    assert live["send_status"] == "candidate"
    assert exited["input_revision"] is None
    assert exited["send_status"] == "not_applicable"
    assert not send_calls(transport)


@pytest.mark.parametrize("value", [None, -1, True, False])
def test_invalid_input_revision_is_displayed_but_never_sent(value):
    transport = ScriptedTransport(states=[state_response(input_revision=value)])
    result = make_bridge(transport).list_tabs()
    assert result["sessions"][0]["input_revision"] is value
    assert result["sessions"][0]["send_status"] == "unavailable"
    with pytest.raises(BridgeError, match="input revision"):
        make_bridge(transport).send("hello", session_id=SESSION_ID)
    assert not send_calls(transport)


@pytest.mark.parametrize("field", ["session_epoch", "session_revision"])
@pytest.mark.parametrize("value", [None, -1, True, False])
def test_invalid_canonical_expectations_never_write(field, value):
    state = state_response()
    state["sessions"][0]["view"][field] = value
    transport = ScriptedTransport(states=[state])
    bridge = make_bridge(transport)
    assert bridge.list_tabs()["sessions"][0]["send_status"] == "unavailable"
    result = bridge.send("hello", session_id=SESSION_ID)
    assert result["result"] != "observed_delivered"
    assert not send_calls(transport)


@pytest.mark.parametrize("tab_type", ["launcher", "web", "declared"])
def test_non_pty_tabs_are_listed_but_never_send_candidates(tab_type):
    registry = pane_list_all()
    registry["panes"][0]["tabs"].append({
        "id": "launcher-tab", "sessionId": "launcher-session",
        "type": tab_type, "label": "worker",
    })
    transport = ScriptedTransport(states=[{"sessions": [
        state_entry(),
        state_entry(session_id="launcher-session", input_revision=None),
    ]}])
    def request(cmd, args):
        if cmd == "pane.list_all":
            return deepcopy(registry)
        return transport(cmd, args)
    bridge = Bridge(request, sleep=lambda _seconds: None)
    rows = bridge.list_tabs()["sessions"]
    assert rows[1]["send_status"] == "not_applicable"
    assert rows[1]["input_revision"] is None
    assert bridge.resolve_target(session_id=None, target="worker") == SESSION_ID
    with pytest.raises(BridgeError):
        bridge.send("hello", session_id="launcher-session")
    assert not send_calls(transport)


@pytest.mark.parametrize("change", ["epoch", "input_revision"])
def test_pre_text_reobservation_does_not_adopt_changed_target(change):
    after = {"epoch": 8} if change == "epoch" else {"input_revision": 6}
    transport = ScriptedTransport(states=[state_response(), state_response(**after)])
    result = make_bridge(transport).send("hello", session_id=SESSION_ID)
    assert result["result"] in {"stale_target", "prompt_changed"}
    assert not send_calls(transport)


@pytest.mark.parametrize(
    ("prompt", "after", "kind"),
    [
        ("› ", ["› hello", "• response", "› Ask Codex to do anything", "... · Ready"], "Codex"),
        ("PS> ", ["PS> hello", "output", "PS>"], "PowerShell"),
        ("PS C:\\Users\\example\\_work> ",
         ["PS C:\\Users\\example\\_work> hello", "output", "PS C:\\Users\\example\\_work>"], "PowerShell"),
        ("> ", ["> hello", "response", "> "], "Claude Code"),
        ("❯ ", ["❯ hello", "response", "❯ "], "Claude Code"),
        ("C:\\work> ", ["C:\\work> hello", "output", "C:\\work>"], "cmd"),
        ("user@host:~/work$ ", ["user@host:~/work$ hello", "output", "user@host:~/work$"], "shell"),
    ],
)
def test_send_ignores_echo_above_the_last_input_line(prompt, after, kind):
    draft = [prompt + "hello"]
    transport = ScriptedTransport(screens=[[prompt], [prompt], draft, draft, draft, after])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == "observed_delivered"
    assert result["enter_sent"] is True
    assert f"last {kind} input line 3: body absent" in result["detail"]
    assert "canonical state unchanged" in result["detail"]
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("prompt", ["› ", "> ", "PS> "])
def test_send_reports_residue_in_current_input_and_never_repeats_enter(prompt):
    draft = [prompt + "hello"]
    transport = ScriptedTransport(screens=[[prompt], [prompt], draft, draft, draft, draft])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == "residue_remains"
    assert result["enter_sent"] is True
    assert "input line 1: body remains" in result["detail"]
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("new_history", [False, True])
def test_send_never_enters_when_text_is_only_output_and_not_in_input(new_history):
    before = ["previous: hello", "PS>"]
    after = ["previous: hello", "new output: hello", "PS>"] if new_history else before
    transport = ScriptedTransport(screens=[before, before, after, after])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == "draft_not_observed"
    assert result["enter_sent"] is False
    assert [write.get("key") for write in send_calls(transport)] == [None]


@pytest.mark.parametrize(
    ("after", "expected", "fingerprint"),
    [
        (["output: hello"], "observed_delivered", "changed"),
        (["composer: hello"], "residue_remains", "unchanged"),
    ],
)
def test_send_uses_fingerprint_if_input_line_cannot_be_identified(after, expected, fingerprint):
    draft = ["composer: hello"]
    transport = ScriptedTransport(screens=[["composer:"], ["composer:"], draft, draft, draft, after])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == expected
    assert result["enter_sent"] is True
    assert f"input line not identified; post-Enter fingerprint {fingerprint}" in result["detail"]
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("cleared", [False, True])
def test_send_preserves_wrapped_input_detection(cleared):
    draft = ["› line one", "  line two", "... · Ready"]
    after = [*draft, "• response", "› Ask Codex to do anything"] if cleared else draft
    transport = ScriptedTransport(screens=[["› "], ["› "], draft, draft, draft, after])

    result = make_bridge(transport).send("line one\nline two", session_id=SESSION_ID)

    assert result["result"] == ("observed_delivered" if cleared else "residue_remains")
    assert result["enter_sent"] is True
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize(
    ("reply", "expected", "enter_sent"),
    [
        ({"sent": False, "reason": "input_revision"}, "write_failed", False),
        ({"ok": False, "confirmed": False, "attempts": 1}, "observed_delivered", True),
        (None, "observed_delivered", True),
        (RuntimeError("transport disconnected"), "write_failed", True),
        (OSError("response lost"), "write_failed", True),
    ],
)
def test_send_distinguishes_rejected_enter_from_missing_confirmation(reply, expected, enter_sent):
    class EnterReplyTransport(ScriptedTransport):
        def __call__(self, cmd, args):
            result = super().__call__(cmd, args)
            if cmd == "pane.send_text" and args.get("key") == "enter":
                if isinstance(reply, BaseException):
                    raise reply
                return reply
            return result

    draft = ["PS> hello"]
    transport = EnterReplyTransport(screens=[["PS>"], ["PS>"], draft, draft, draft, ["PS>"]])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == expected
    assert result["enter_sent"] is enter_sent
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


def test_bridge_reports_a_queued_enter_before_an_empty_prompt_can_imply_delivery(monkeypatch, capsys):
    draft = ["PS> hello"]
    pty = ScriptedTransport(screens=[["PS>"], ["PS>"], draft, draft, draft, ["PS>"]])

    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.send_text" and args.get("key") == "enter":
            return {"ok": False, "confirmed": False, "enterWritten": True, "queued": True,
                    "reason": "submit_unconfirmed"}
        return result

    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: type("FakeCli", (), {"send_request": request}))
    monkeypatch.setattr(bridge_module, "Bridge", make_bridge)
    assert bridge_module.main(["send", "--target", "worker", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "queued" and result["queued"] is True
    assert result["detail"] == "順番待ちに入りました。今の返事が終わると送られます。"
    assert result["text_written"] is True and result["enter_sent"] is True
    assert [write.get("key") for write in send_calls(pty)] == [None, "enter"]
    assert pty.calls[-1][0] == "pane.send_text"


@pytest.mark.parametrize("conversation", [None, "requested-id"])
def test_bridge_send_binds_only_an_explicit_conversation_to_both_writes(monkeypatch, capsys, conversation):
    draft = ["PS> hello"]
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], draft, draft, draft, ["processing"]])
    cli = type("FakeCli", (), {"send_request": transport})
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: cli)
    monkeypatch.setattr(bridge_module, "Bridge", make_bridge)
    extra = [] if conversation is None else ["--expect-conversation", conversation]
    assert bridge_module.main(["send", "--target", "worker", "--text", "hello", *extra]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [write.get("key") for write in writes] == [None, "enter"]
    assert [write["expectedInputRevision"] for write in writes] == [5, 6]
    for write in writes:
        if conversation is None:
            assert "expectedAgentSessionId" not in write
        else:
            assert write["expectedAgentSessionId"] == conversation


@pytest.mark.parametrize("step, reason, message, detail", [
    ("text", "target_changed", "private", "会話"),
    ("text", "target_changed", "この AI では会話を確かめられません。private", "この AI では会話を確かめられません"),
    ("text", "send_in_progress", "private", "ほかの文を送っている途中です"),
    ("enter", "target_changed", "private", "会話"),
    ("enter", "still_pasting", "private", "期限"),
    ("only", "target_changed", "private", "会話"),
    ("only", "still_pasting", "private", "期限"),
])
def test_bridge_reports_refused_write_without_repeating_it(step, reason, message, detail):
    screens = [["PS> hello"]] if step == "only" else [["PS>"], ["PS>"], ["PS> hello"]]
    transport = ScriptedTransport(screens=screens)

    def request(cmd, args):
        response = transport(cmd, args)
        if cmd == "pane.send_text":
            assert args["expectedAgentSessionId"] == "child"
            if step == "text" or args.get("key") == "enter":
                return {"sent": False, "reason": reason, "message": message, "enterWritten": False}
        return response

    result = make_bridge(request).send("hello" if step != "only" else "", session_id=SESSION_ID,
                                       expected_conversation="child", enter_only=step == "only")
    assert result["write_reason"] == reason
    assert result["result"] == ("stale_target" if reason == "target_changed" else "write_failed")
    assert detail in result["detail"] and "private" not in result["detail"]
    assert result["enter_sent"] is False and result["text_written"] is (step == "enter")
    expected = {"text": [None], "enter": [None, "enter"], "only": ["enter"]}
    assert [write.get("key") for write in send_calls(transport)] == expected[step]


@pytest.mark.parametrize("step", ["text", "enter", "only"])
def test_unpinned_target_changed_keeps_the_write_failure(step):
    screens = [["PS> hello"]] if step == "only" else [["PS>"], ["PS>"], ["PS> hello"]]
    transport = ScriptedTransport(screens=screens)

    def request(cmd, args):
        response = transport(cmd, args)
        if cmd == "pane.send_text":
            assert "expectedAgentSessionId" not in args
            if step == "text" or args.get("key") == "enter":
                return {"sent": False, "reason": "target_changed", "message": "private"}
        return response

    result = make_bridge(request).send("hello" if step != "only" else "", session_id=SESSION_ID,
                                       enter_only=step == "only")
    assert result["result"] == "write_failed" and result["write_reason"] == "target_changed"
    assert "private" not in result["detail"]
    assert result["text_written"] is (step == "enter") and not result["enter_sent"]
    assert len(send_calls(transport)) == (2 if step == "enter" else 1)


def run_bridge_send(body_args, draft, monkeypatch, capsys):
    transport = ScriptedTransport(screens=[["❯"], ["❯"], draft, draft, draft, ["processing"]])
    cli = bridge_module.load_agent_cli(Path(__file__).parents[1] / "scripts/mycmux_agent_cli.py")
    monkeypatch.setattr(cli, "send_request", transport)
    monkeypatch.setattr(cli, "send_request_until", lambda cmd, args, deadline: transport(cmd, args))
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: cli)
    monkeypatch.setattr(bridge_module, "Bridge", make_bridge)
    code = bridge_module.main(["send", "--target", "worker", *body_args])
    return code, json.loads(capsys.readouterr().out), send_calls(transport)


@pytest.mark.parametrize("size, markers", [
    (667, None),
    (5_000, "[Pasted text #3 +92 lines][Pasted text #4 +21 lines]"),
    (20_000, "[Pasted text #5 +92 lines][Pasted text #6 +362 lines]"),
])
def test_claude_file_with_hidden_prompt_or_split_paste(tmp_path, monkeypatch, capsys, size, markers):
    suffix = "\n読み終えたら、ツールを使わずに「はい」とだけ返事して。"
    rows = [f"{i:04} 北斗学院の数学の三次原稿を確かめる。①②③ x^2+y^2=1「ひかりスタ」" for i in range(1, 456)]
    text = ("例" * 46 + "\n" + "\n".join(rows))[:size - len(suffix)] + suffix
    rule = "─" * 110
    if markers:
        draft = [rule, "❯\xa0" + markers, rule]
    else:
        assert len(text.splitlines()) == 16
        draft = ["─── ↑ 3 more " + "─" * 97, *rows[2:13], "0014 北斗学院の数学の三次原稿を確か", suffix[1:], rule]
    draft += ["Haiku 5.5 (medium)", "sess 0m", "-- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)"]
    path = tmp_path / "message.txt"
    path.write_bytes(text.encode("utf-8"))

    code, result, writes = run_bridge_send(["--text-file", str(path)], draft, monkeypatch, capsys)

    assert code == 0 and result["result"] == "observed_delivered"
    assert [(w["text"], w.get("key")) for w in writes] == [(text, None), ("", "enter")]


@pytest.mark.parametrize("draft", [
    ["─── ↑ 3 more ───", "追記" + "文" * 48, "────"],
    ["─── ↑ 3 more ───", "文" * 48, "追記", "────"],
    ["────", "文" * 48, "────"],
    ["─── ↑ 3 more ───", "文" * 48, "────", "❯ "],
    ["❯ [Pasted text #5 +92 lines][Pasted text #6 +362 lines]追記", "────"],
    ["❯ [Pasted text #5 +92 lines]", "追記", "────"],
    ["❯ [Pasted text #5 +92 lines]", "────"],
    ["❯", "[Pasted text #5 +92 lines][Pasted text #6 +362 lines]", "────"],
    ["❯ [Pasted text #5 +92 lines][Pasted text #6 +361 lines]", "────"],
    ["❯ [Pasted text #5 +227 lines][Pasted text #5 +227 lines]", "────"],
])
def test_claude_partial_or_mixed_draft_never_gets_enter(draft):
    text = "行\n" * 454 + "文" * 48
    transport = ScriptedTransport(screens=[["❯"], ["❯"], draft])
    result = make_bridge(transport).send(text, session_id=SESSION_ID)
    assert not result["enter_sent"] and result["text_written"] is True
    assert [w.get("key") for w in send_calls(transport)] == [None]


def test_claude_fold_does_not_hide_a_preexisting_draft():
    before = ["────", "❯ 送信前の書きかけ", "────"]
    draft = ["─── ↑ 3 more ───", "見える末尾", "────"]
    transport = ScriptedTransport(screens=[before, before, draft])
    result = make_bridge(transport).send("一行目\n二行目\n三行目\n見える末尾", session_id=SESSION_ID)
    assert not result["enter_sent"] and [w.get("key") for w in send_calls(transport)] == [None]


def test_bridge_file_uses_the_guarded_send_path(tmp_path, monkeypatch, capsys):
    path = tmp_path / "指示 書.txt"
    path.write_bytes('/続けて\t"引用"\r\n二行目\r三行目\n'.encode("utf-8-sig"))
    draft = ['❯ /続けて\t"引用"', "二行目", "三行目"]
    code, result, writes = run_bridge_send(["--text-file", str(path)], draft, monkeypatch, capsys)
    assert code == 0
    assert result["text_written"] is True and result["enter_sent"] is True
    assert [w.get("key") for w in writes] == [None, "enter"]
    assert [w["expectedInputRevision"] for w in writes] == [5, 6]
    assert writes[0]["text"] == '/続けて\t"引用"\n二行目\n三行目'


@pytest.mark.parametrize("source, size", [
    ("--text-file", 20_000), ("--text-file", 20_001), ("--text-file", 100_000),
    ("--text", 20_000), ("--text", 20_001),
])
def test_bridge_checks_the_skill_limit_before_writing(tmp_path, monkeypatch, capsys, source, size):
    body = "🌙\t\r\n" + "文" * (size - 3)
    if source == "--text-file":
        path = tmp_path / "input.txt"
        path.write_bytes((body + "\r\n\r\n").encode("utf-8-sig"))
        value = str(path)
        body = body.replace("\r\n", "\n")
    else:
        value = body
    code, result, writes = run_bridge_send([source, value], ["❯ " + body[-60:]], monkeypatch, capsys)
    if size == 20_000:
        assert code == 0 and result["text_written"] is True and result["enter_sent"] is True
        assert [w.get("key") for w in writes] == [None, "enter"]
        assert writes[0]["text"] == body and writes[0]["enter"] is False
    else:
        assert code == 1 and writes == []
        assert result["text_written"] is False and result["enter_sent"] is False
        assert result["write_reason"] == "text_too_long" and result["maxChars"] == 20_000
        assert "20,000" in result["detail"] and "ファイルの場所を伝えてください" in result["detail"]


@pytest.mark.parametrize("contents, reason", [
    (None, "見つかりません"), (b"private\xff", "UTF-8"), (b"\r\n", "空"), (b"x" * 100_001, "100,000"),
], ids=["missing", "bad-utf8", "only-newlines", "over-limit"])
def test_bridge_refuses_bad_files_before_contacting_the_app(tmp_path, monkeypatch, capsys, contents, reason):
    path = tmp_path / "input.txt"
    if contents is not None:
        path.write_bytes(contents)
    cli = bridge_module.load_agent_cli(Path(__file__).parents[1] / "scripts/mycmux_agent_cli.py")
    monkeypatch.setattr(cli, "send_request", lambda *_: pytest.fail("unexpected request"))
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: None)
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _: cli)
    assert bridge_module.main(["send", "--session", SESSION_ID, "--text-file", str(path)]) == 1
    result = json.loads(capsys.readouterr().err)
    assert result["enter_sent"] is False and result["text_written"] is False
    assert reason in result["error"] and "private" not in result["error"]


def test_bridge_file_and_inline_text_are_exclusive(tmp_path, capsys):
    with pytest.raises(SystemExit) as exc:
        bridge_module.build_parser().parse_args([
            "send", "--session", SESSION_ID, "--text-file", str(tmp_path / "absent"), "--text", "",
        ])
    assert exc.value.code == 2 and "not allowed" in capsys.readouterr().err


def test_send_cli_refusal_json_reports_enter_not_sent(monkeypatch, capsys):
    transport = ScriptedTransport(states=[state_response(lifecycle="closed")])
    fake_cli = type("FakeCli", (), {"send_request": transport})
    monkeypatch.setattr(bridge_module, "resolve_agent_cli", lambda: Path("C:/repo"))
    monkeypatch.setattr(bridge_module, "load_agent_cli", lambda _repo: fake_cli)

    assert bridge_module.main(["send", "--session", SESSION_ID, "--text", "hello"]) == 1

    result = json.loads(capsys.readouterr().err)
    assert result["enter_sent"] is False
    assert result["text_written"] is False
    assert send_calls(transport) == []


@pytest.mark.parametrize(
    ("text", "prompt", "after"),
    [
        ("Ready", "› ", ["› Ready", "• response", "› Ask Codex to do anything", "... · Ready"]),
        ("hello", "PS> ", ["PS>", "hello"]),
    ],
)
def test_send_does_not_treat_footer_or_output_below_input_as_residue(text, prompt, after):
    draft = [prompt + text]
    transport = ScriptedTransport(screens=[[prompt], [prompt], draft, draft, draft, after])

    result = make_bridge(transport).send(text, session_id=SESSION_ID)

    assert result["result"] == "observed_delivered"
    assert result["enter_sent"] is True
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


def test_send_does_not_treat_output_below_empty_input_as_a_new_draft():
    transport = ScriptedTransport(screens=[["PS>"], ["PS>"], ["PS>", "hello"], ["PS>", "hello"]])

    result = make_bridge(transport).send("hello", session_id=SESSION_ID)

    assert result["result"] == "draft_not_observed"
    assert result["enter_sent"] is False
    assert [write.get("key") for write in send_calls(transport)] == [None]


# Fictional wrapped draft in a Claude Code input box. The beginning is above the visible rows.
LONG_DRAFT_TEXT = (
    "Sample request for the planetarium exhibition. Please check whether the printed star maps match "
    "the table of constellations. On the first page, use the large map to locate the marked "
    "observation point. On the second page, compare the labels with the sample guide and mark each "
    "place where the two versions differ. Keep the order of the three maps and keep the captions "
    "with their illustrations. In the summary, mention the date printed on the title page and the "
    "names of the two sample routes. Leave the remaining diagrams in the same order. The last line "
    "should identify the map that is easiest to read at a distance."
)
LONG_DRAFT_SCREEN = [
    "\u5317\u6597\u5b66\u9662\u306e\u661f\u56f3\u5c55\u306e\u8ffd\u52a0\u307e\u3067\u78ba\u8a8d\u3057\u307e\u3057\u305f\u3002",
    "Sample report:",
    "C:/Examples/planetarium/report.md",
    "Draft illustrations and labels:",
    "C:/Examples/planetarium/illustrations/constellation-guide/",
    "sample-sheet-a/",
    "\u273b Finished for 12m 30s \xb7 done 8:20",
    "\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500",
    "\u276f use the large map to locate the marked observation point. On the second",
    "page, compare the labels with the sample guide and mark each place where",
    "the two versions differ. Keep the order of the three maps and keep the",
    "captions with their illustrations. In the summary, mention the date",
    "printed on the title page and the names of the two sample routes. Leave",
    "the remaining diagrams in the same order. The last line should identify",
    "the map that is easiest to read at a distance.",
    "\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500",
    "Claude Code \u2502 C:/Examples/planetarium \u2502 CTX\u2026",
    "5h 24% (3h20m) \u2502 sess 12m (08:08\u301c) \u2502 sid example",
]


def long_draft_states():
    return [
        state_response(revision=10, input_revision=5),
        state_response(revision=10, input_revision=5),
        state_response(revision=10, input_revision=6),
        state_response(revision=10, input_revision=6),
        state_response(revision=10, input_revision=6),
        state_response(revision=10, input_revision=6),
        state_response(revision=11, input_revision=7, activity="running_silent"),
    ]


@pytest.mark.parametrize("draft_screen", [
    LONG_DRAFT_SCREEN,
    ["\u276f [Pasted Content 1026 chars]", "\u2500" * 50],
    ["\u276f [Pasted text #1 +12 lines]", "\u2500" * 50],
])
def test_long_draft_or_paste_marker_reaches_one_enter(draft_screen):
    transport = ScriptedTransport(
        states=long_draft_states(),
        screens=[["\u276f"], ["\u276f"], draft_screen, draft_screen, draft_screen, ["processing"]],
    )
    result = make_bridge(transport).send(LONG_DRAFT_TEXT, session_id=SESSION_ID)
    assert result["result"] == "observed_delivered"
    assert [write.get("key") for write in send_calls(transport)] == [None, "enter"]


@pytest.mark.parametrize("draft_screen", [
    ["\u276f " + LONG_DRAFT_TEXT[-100:-1] + "X", "\u2500" * 50],
    ["\u276f " + LONG_DRAFT_TEXT[-39:], "\u2500" * 50],
])
def test_long_draft_rejects_wrong_or_too_short_visible_tail(draft_screen):
    transport = ScriptedTransport(
        screens=[["\u276f"], ["\u276f"], draft_screen, draft_screen],
    )
    result = make_bridge(transport).send(LONG_DRAFT_TEXT, session_id=SESSION_ID)
    assert result["enter_sent"] is False
    assert [write.get("key") for write in send_calls(transport)] == [None]


def test_long_draft_refuses_input_revision_skipping_a_write():
    transport = ScriptedTransport(
        states=long_draft_states()[:2] + [state_response(revision=10, input_revision=7)] * 4,
        screens=[["\u276f"], ["\u276f"], LONG_DRAFT_SCREEN, LONG_DRAFT_SCREEN],
    )
    result = make_bridge(transport).send(LONG_DRAFT_TEXT, session_id=SESSION_ID)
    assert result["result"] == "prompt_changed"
    assert [write.get("key") for write in send_calls(transport)] == [None]


def test_ask_parser_footer_wrapped_inside_chord_p_a05() -> None:
    screen = SINGLE_ASK[:-1] + [
        "Enter to select · ↑/↓ to", "navigate · Esc to cancel",
    ]
    parsed = scan_ask_question(screen)
    assert parsed is not None
    assert parsed["kind"] == "single"
    assert parsed["question"] == "Pick a fruit"
    assert [option["label"] for option in parsed["options"]] == [
        "Apple", "Banana", "Type something.", "Chat about this",
    ]


def test_ask_parser_wrapped_tab_bar_p_a09() -> None:
    screen = [TABBED_FIRST[0], "☐  ☐ Colour  ☐ Size", "✔ Submit  ▶", *TABBED_FIRST[2:]]
    parsed = scan_ask_question(screen)
    assert parsed is not None
    assert parsed["kind"] == "tabbed"
    assert parsed["question"] == "Pick a colour"
    assert [tab["label"] for tab in parsed["tabs"]] == ["Colour", "Size"]
    assert [tab["label"] for tab in parsed["tabs"] if tab["active"]] == ["Colour"]


def test_ask_parser_review_with_blank_before_options_p_a12() -> None:
    screen = REVIEW[:8] + [""] + REVIEW[8:]
    parsed = scan_ask_question(screen)
    assert parsed is not None
    assert parsed["kind"] == "review"
    assert parsed["question"] == "Ready to submit your answers?"
    assert [option["label"] for option in parsed["options"]] == ["Submit answers", "Cancel"]


def test_ask_parser_blank_review_guard_presses_submit_p_a12b() -> None:
    screen = REVIEW[:8] + [""] + REVIEW[8:]
    parsed = scan_ask_question(screen)
    assert parsed is not None
    # This is the guard's answer_ask choice, as exercised by probe P-A12b:
    # review -> 1; other dialogs -> first role=option (which must not be Cancel).
    digit = 1 if parsed["kind"] == "review" else next(
        option["index"] for option in parsed["options"] if option["role"] == "option"
    )
    assert digit == 1
    assert next(option["label"] for option in parsed["options"] if option["index"] == digit) == "Submit answers"


def test_ask_parser_question_ending_with_arrow_p_a13b() -> None:
    screen = [SINGLE_ASK[0], SINGLE_ASK[1], "Pick one →", *SINGLE_ASK[3:]]
    parsed = scan_ask_question(screen)
    assert parsed is not None
    assert parsed["kind"] == "single"
    assert parsed["question"] == "Pick one →"
    assert parsed["tabs"] == []


def test_answer_ask_free_text_cursor_never_writes_p_b01() -> None:
    screen = [SINGLE_ASK[0], SINGLE_ASK[1], SINGLE_ASK[2],
              "1. Apple", "2. Banana", "❯ 3. Type something.", *SINGLE_ASK[6:]]
    transport = AskTransport([screen, screen, ["done"], ["done"]])
    with pytest.raises(BridgeError) as error:
        make_bridge(transport).answer_ask(SESSION_ID, {"Pick a fruit": 1})
    assert error.value.kind == "verification_unavailable"
    assert send_calls(transport) == []



# Additional AskUserQuestion regression coverage.
# Synthetic wrapped question; no transcript or dispatch body.
RESUME_ASK = [
    '  Ran 2 checks',
    '',
    '──────────────────────────────────────────',
    ' ☐ Resume task',
    '',
    'A sample renderer wrapped this question',
    'across several display rows.',
    '',
    '❯ 1. Continue',
    '     Continue the synthetic task.',
    '  2. Pause',
    '     Keep the existing sample output.',
    '  3. Type something.',
    '──────────────────────────────────────────',
    '  4. Chat about this',
    '',
    'Enter to select · ↑/↓ to navigate · Esc to cancel',
]


LEGACY_PREVIEW_ASK = [
    "─" * 80,
    "☐ Layout",
    "Pick a layout",
    f"{'❯ 1. Compact':<30}    ┌────────────────┐",
    f"{'layout ✔':<30}    │ Sample panel   │",
    "└────────────────┘",
    "2. Roomy",
    "3. Type something.",
    "─" * 80,
    "4. Chat about this",
    "Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · ctrl+g to edit in code · Esc to cancel",
]


PREVIEW_ASK = [
    "─" * 80,
    "☐  ☐ Layout  ☐ Density  ✔ Submit  ▶",
    "Pick a layout",
    f"{'❯ 1. Compact':<30}    ┌────────────────┐",
    f"{'layout ✔':<30}    │ Sample panel   │",
    "└────────────────┘",
    "2. Roomy",
    "Notes: sample note",
    "─" * 80,
    "  Chat about this",
    # Two questions with a notes input: Tab switches questions and ctrl+g edits notes.
    "Enter to select · ↑/↓ to navigate · n to add notes · Tab to switch questions · ctrl+g to edit in VS Code · Esc to cancel",
]


SINGLE_TYPING = [
    line.removeprefix("❯ ").replace("3. Type something.", "❯ 3. Type something.")
    for line in SINGLE_ASK
]


TABBED_TYPING = [
    line.removeprefix("❯ ").replace("3. Type something.", "❯ 3. Type something.")
    for line in TABBED_FIRST
]


MULTI_TYPING = [
    line.removeprefix("❯ ").replace("4. [ ] Type something", "❯ 4. [ ] Type something")
    for line in MULTI_START
]


def wrap_ansi_rows(text: str, width: int) -> list[str]:
    """Plain-text wrap-ansi port for pane.read: trim=False, hard=True, wordWrap=True.

    Symbols assume one cell; footer text was verified against wrap-ansi 9.0.2.
    """
    assert width > 0

    def cell_width(character: str) -> int:
        if unicodedata.category(character) in {"Mn", "Me", "Cf"}:
            return 0
        return 2 if unicodedata.east_asian_width(character) in {"W", "F"} else 1

    rows: list[str] = []
    for line in text.split("\n"):
        wrapped = [""]
        used = 0
        for index, word in enumerate(line.split(" ")):
            if index:
                if used >= width:
                    wrapped.append("")
                    used = 0
                # trim:false preserves this space, including after an exactly full row.
                wrapped[-1] += " "
                used += 1
            word_width = sum(cell_width(character) for character in word)
            if word_width > width:
                here = 1 + (word_width - (width - used) - 1) // width
                fresh = (word_width - 1) // width
                if fresh < here:
                    wrapped.append("")
                    used = 0
                for character in word:
                    cells = cell_width(character)
                    if used + cells > width:
                        wrapped.append("")
                        used = 0
                    wrapped[-1] += character
                    used += cells
            else:
                if used + word_width > width and used and word_width:
                    wrapped.append("")
                    used = 0
                wrapped[-1] += word
                used += word_width
        rows.extend(wrapped)
    return rows


def wrap_ask_chrome(screen: list[str], width: int, *, wrap_tabs: bool = False) -> list[str]:
    """Wrap footer text like Ink; wrap_tabs is an unverified model, not a UI capture.

    Claude Code 2.1.319 truncates tab labels instead of word-wrapping the bar.
    The optional tab model exercises tolerant parsing only.
    """
    rows: list[str] = []
    for line in screen:
        if line.startswith(("Enter to select", "-- ")) or wrap_tabs and "✔ Submit" in line:
            rows.extend(wrap_ansi_rows(line, width))
        else:
            rows.append(line)
    return rows


@pytest.mark.parametrize(
    ("text", "width", "rows"),
    [
        (
            SINGLE_ASK[-1], 24,
            ["Enter to select · ↑/↓ to", " navigate · Esc to ", "cancel"],
        ),
        (SINGLE_ASK[-1], 42, ["Enter to select · ↑/↓ to navigate · Esc to", " cancel"]),
        ("Enter to select · 日本語の説明", 24, ["Enter to select · ", "日本語の説明"]),
        ("Enter to select · " + "界" * 13, 24, ["Enter to select · " + "界" * 3, "界" * 10]),
    ],
    ids=["leading-and-trailing-space", "exact-width-leading-space", "cjk-width", "hard-cjk-word"],
)
def test_wrap_ask_chrome_matches_ink_trim_false_hard(text: str, width: int, rows: list[str]) -> None:
    assert wrap_ask_chrome([text], width) == rows


def test_ask_parser_accepts_42_column_resume_reproduction() -> None:
    expected = scan_ask_question(RESUME_ASK)
    assert expected is not None
    assert expected["kind"] == "single"
    assert expected["header"] == "Resume task"
    assert len(expected["options"]) == 4
    wrapped = [
        *RESUME_ASK[:-1],
        "Enter to select · ↑/↓ to navigate · Esc to",
        "cancel",
    ]

    assert scan_ask_question(wrapped) == expected


@pytest.mark.parametrize("width", range(24, 81))
@pytest.mark.parametrize(
    "screen", [SINGLE_ASK, TABBED_FIRST, TABBED_SECOND], ids=["single", "first-tab", "second-tab"]
)
def test_ask_parser_accepts_word_wrapped_footers(screen: list[str], width: int) -> None:
    expected = scan_ask_question(screen)
    assert expected is not None

    parsed = scan_ask_question(wrap_ask_chrome(screen, width))

    assert parsed == expected
    assert ask_fingerprint(parsed) == ask_fingerprint(expected)


@pytest.mark.parametrize("width", range(24, 81))
@pytest.mark.parametrize(
    "screen", [TABBED_FIRST, TABBED_SECOND, REVIEW, MULTI_START],
    ids=["first-tab", "second-tab", "review", "multiselect"],
)
def test_ask_parser_accepts_unverified_wrapped_tab_bar_model(screen: list[str], width: int) -> None:
    """Unverified wrapping model; 2.1.319 truncates labels in its actual tab bar."""
    expected = scan_ask_question(screen)
    assert expected is not None
    # Keep the footer on one line to isolate tab-bar parsing from footer parsing.
    wrapped = wrap_ask_chrome(screen[:-1], width, wrap_tabs=True) + screen[-1:]

    parsed = scan_ask_question(wrapped)

    assert parsed == expected
    assert ask_fingerprint(parsed) == ask_fingerprint(expected)


@pytest.mark.parametrize(
    ("bar", "wrapped_bar"),
    [
        (
            "←  ☐ Topic  ☐ Scope  ✔ Submit  →",
            ["←  ☐ Topic  ☐ Scope", "✔ Submit  →"],
        ),
        (
            "☐  ☐ Output format  ☐ Density  ✔ Submit  ▶",
            ["☐  ☐ Output format", "☐ Density  ✔ Submit  ▶"],
        ),
        (
            "☐  ☑ Output format  ☐ Density  ✔ Submit  ▶",
            ["☐  ☑ Output", "format  ☐ Density", "✔ Submit  ▶"],
        ),
    ],
    ids=["submit-on-second-row", "tab-on-second-row", "label-on-three-rows"],
)
def test_ask_parser_joins_unverified_tab_bar_row_models(bar: str, wrapped_bar: list[str]) -> None:
    """These row splits are unverified models, not measured 2.1.319 rendering."""
    screen = [TABBED_FIRST[0], bar, *TABBED_FIRST[2:]]
    expected = scan_ask_question(screen)
    assert expected is not None
    wrapped = [screen[0], *wrapped_bar, *screen[2:]]

    assert scan_ask_question(wrapped) == expected


@pytest.mark.parametrize("arrow", ["→", "▶"])
def test_ask_parser_does_not_join_question_text_as_a_tab_bar(arrow: str) -> None:
    screen = [
        SINGLE_ASK[0],
        "☐ Direction",
        f"Which way {arrow}",
        "should we go?",
        *SINGLE_ASK[3:],
    ]

    parsed = scan_ask_question(screen)

    assert parsed is not None
    assert parsed["kind"] == "single"
    assert parsed["tabs"] == []
    assert parsed["header"] == "Direction"
    assert parsed["question"] == f"Which way {arrow} should we go?"


def test_ask_parser_rejects_blank_rows_inside_wrapped_footer() -> None:
    screen = [
        *SINGLE_ASK[:-1],
        "  Enter to select · ↑/↓ to navigate · Esc to  \r",
        "",
        "   ",
        "  cancel\r",
        "",
        "  ",
    ]

    assert scan_ask_question(screen) is None


@pytest.mark.parametrize("width", [24, 30, 42, 80])
def test_ask_parser_allows_only_blank_rows_after_complete_footer(width: int) -> None:
    screen = wrap_ask_chrome(SINGLE_ASK, width)

    assert scan_ask_question([*screen, "", "  ", "\r"]) == scan_ask_question(SINGLE_ASK)
    assert scan_ask_question([*screen, "", "· Esc to cancel"]) is None


@pytest.mark.parametrize(
    "question_rows", [["Which way ✔ Submit →", "should we go?"], ["Which way", "✔ Submit →", "should we go?"]],
    ids=["arrow-row", "submit-row"],
)
def test_ask_parser_keeps_single_header_separate_from_tab_like_question(question_rows: list[str]) -> None:
    screen = [SINGLE_ASK[0], "☐ Direction", *question_rows, *SINGLE_ASK[3:]]

    parsed = scan_ask_question(screen)

    assert parsed is not None
    assert parsed["kind"] == "single"
    assert parsed["tabs"] == []
    assert parsed["header"] == "Direction"
    assert parsed["question"] == " ".join(question_rows)


@pytest.mark.parametrize("unverified_wrap_model", [False, True], ids=["one-line", "unverified-wrap-model"])
def test_ask_parser_accepts_left_arrow_tab_bar_and_unverified_wrap_model(unverified_wrap_model: bool) -> None:
    """The multiline variant is an unverified model of tolerant bar parsing."""
    bar = "←  ☐ Colour  ☐ Size  ✔ Submit  →"
    screen = [TABBED_FIRST[0], bar, *TABBED_FIRST[2:]]
    expected = scan_ask_question(TABBED_FIRST)
    assert expected is not None
    if unverified_wrap_model:
        screen = [screen[0], "←  ☐ Colour  ☐ Size", "✔ Submit  →", *screen[2:]]

    assert scan_ask_question(screen) == expected


@pytest.mark.parametrize("editor", [None, "VS Code", "Notepad"], ids=["no-editor", "vs-code", "notepad"])
@pytest.mark.parametrize("mode", ["INSERT", "VISUAL", "VISUAL LINE"])
@pytest.mark.parametrize("width", [None, 24, 30, 42], ids=["one-line", "24", "30", "42"])
@pytest.mark.parametrize(
    ("screen", "navigation"),
    [(SINGLE_TYPING, "↑/↓ to navigate"), (MULTI_DOWN_3, "↑/↓ to navigate"), (TABBED_TYPING, "Tab/Arrow keys to navigate")],
    ids=["single", "multiselect", "tabbed"],
)
def test_ask_parser_accepts_vim_footer_without_esc(
    screen: list[str], navigation: str, width: int | None, mode: str, editor: str | None,
) -> None:
    expected = scan_ask_question(screen)
    assert expected is not None
    typed = [*screen[:-1], f"-- {mode} -- · Enter to select · {navigation}"]
    if editor is not None:
        typed[-1] += f" · ctrl+g to edit in {editor}"
    wrapped = typed if width is None else wrap_ask_chrome(typed, width)

    parsed = scan_ask_question(wrapped)

    assert parsed == expected
    assert ask_fingerprint(parsed) == ask_fingerprint(expected)
    assert scan_ask_question([*wrapped, "answer accepted"]) is None


def test_ask_parser_rejects_two_vim_mode_markers_in_footer() -> None:
    screen = [*SINGLE_TYPING[:-1], "-- INSERT -- · -- VISUAL -- · Enter to select · ↑/↓ to navigate"]

    assert scan_ask_question(screen) is None




@pytest.mark.parametrize(
    "screen",
    [
        [*SINGLE_ASK[:-1], "-- INSERT -- · ↑/↓ to navigate"],
        [*TABBED_FIRST, "", "-- INSERT -- · Esc to cancel"],
        [*TABBED_FIRST, "", "-- INSERT -- · ↑/↓ to navigate"],
    ],
    ids=["missing-enter", "stale-vim-esc-below-blank", "stale-vim-navigation-below-blank"],
)
def test_ask_parser_rejects_vim_footer_without_enter_to_select(screen: list[str]) -> None:
    assert scan_ask_question(screen) is None


@pytest.mark.parametrize("editor", ["VS Code", "Devin Desktop", "Sublime Text", "IntelliJ IDEA", "Android Studio"])
@pytest.mark.parametrize("width", [None, 42], ids=["one-line", "42"])
def test_ask_parser_accepts_spaced_editor_display_names(editor: str, width: int | None) -> None:
    screen = [*SINGLE_ASK[:-1], f"{SINGLE_ASK[-1]} · ctrl+g to edit in {editor}"]
    wrapped = screen if width is None else wrap_ask_chrome(screen, width)

    assert scan_ask_question(wrapped) == scan_ask_question(SINGLE_ASK)
    assert scan_ask_question([*wrapped, "answer accepted"]) is None
    assert scan_ask_question([*wrapped[:-1], wrapped[-1] + " answer accepted"]) is None


@pytest.mark.parametrize("review", [REVIEW, REVIEW_MULTI], ids=["tabbed", "multiselect"])
@pytest.mark.parametrize("gap", [[""], ["", "  ", "\r"]], ids=["margin-row", "blank-rows"])
def test_ask_parser_reads_review_with_blank_rows_before_options(review: list[str], gap: list[str]) -> None:
    first_option = next(index for index, line in enumerate(review) if line.startswith("❯"))
    screen = [*review[:first_option], *gap, *review[first_option:]]
    expected = scan_ask_question(review)
    assert expected is not None
    assert expected["kind"] == "review"

    parsed = scan_ask_question(screen)

    assert parsed == expected
    assert ask_fingerprint(parsed) == ask_fingerprint(expected)


@pytest.mark.parametrize("width", [24, 42, 80])
@pytest.mark.parametrize("tail", [["answer accepted"], ["$ "], ["· unrelated output"]])
def test_ask_parser_rejects_stale_text_after_wrapped_footer(width: int, tail: list[str]) -> None:
    assert scan_ask_question([*wrap_ask_chrome(SINGLE_ASK, width), *tail]) is None


@pytest.mark.parametrize("inline", [False, True])
@pytest.mark.parametrize("tail", ["answer accepted", "$", "· unrelated output"])
def test_ask_parser_rejects_stale_text_after_editor_chord(inline: bool, tail: str) -> None:
    footer = SINGLE_ASK[-1] + " · ctrl+g to edit in code"
    screen = [*SINGLE_ASK[:-1], footer]
    assert scan_ask_question(screen) == scan_ask_question(SINGLE_ASK)
    stale = [*screen[:-1], f"{footer} {tail}"] if inline else [*screen, tail]

    assert scan_ask_question(stale) is None


def test_ask_parser_preserves_preview_layout() -> None:
    parsed = scan_ask_question(LEGACY_PREVIEW_ASK)

    assert parsed == {
        "kind": "single",
        "multi_select": False,
        "tabs": [],
        "question": "Pick a layout",
        "options": [
            {"index": 1, "label": "Compact layout", "current": True, "role": "option"},
            {"index": 2, "label": "Roomy", "current": False, "role": "option"},
            {"index": 3, "label": "Type something.", "current": False, "role": "typeSomething"},
            {"index": 4, "label": "Chat about this", "current": False, "role": "chatAbout"},
        ],
        "layout": "preview",
        "header": "Layout",
    }


def test_ask_parser_reads_two_question_preview_with_notes_input() -> None:
    parsed = scan_ask_question(PREVIEW_ASK)

    assert parsed == {
        "kind": "tabbed",
        "multi_select": False,
        "tabs": [
            {"label": "Layout", "answered": False, "active": True},
            {"label": "Density", "answered": False, "active": False},
        ],
        "question": "Pick a layout",
        "options": [
            {"index": 1, "label": "Compact layout", "current": True, "role": "option"},
            {"index": 2, "label": "Roomy", "current": False, "role": "option"},
        ],
        "layout": "preview",
        "header": "Layout",
    }


@pytest.mark.parametrize("width", range(24, 81))
def test_ask_parser_preserves_preview_with_wrapped_footer(width: int) -> None:
    # Only the footer wraps; the preview's 30-cell column and right frame stay wide.
    expected = scan_ask_question(PREVIEW_ASK)
    assert expected is not None

    assert scan_ask_question(wrap_ask_chrome(PREVIEW_ASK, width)) == expected


@pytest.mark.parametrize(
    ("screen", "fingerprint"),
    [
        (SINGLE_ASK, "3ca60a8b164a54c240e33b3edc13928dcf9f0ae148efdbb0948d528257af0bec"),
        (RESUME_ASK, "6080ddec0ae3328a974c8ad6ddb0e29a749bfdcd496e77c742081116d1ac2eb7"),
        (TABBED_FIRST, "763ece861cffea785e4343bd45183a1f8802af727899c3632cc8f527018fc218"),
        (TABBED_SECOND, "1e2a06b09001d6cb89e9190d7cd23da3319a99bacb78846dda5da1b3fadb3b74"),
        (REVIEW, "6ab29afb82a426e89eaf32cfb322d1f41011a09f73ad01302f971563767948ff"),
        (MULTI_START, "bbe17085f5c9db7380f5fef54627a16b9a534f5d5eda8b47e086187a2d949d64"),
        (LEGACY_PREVIEW_ASK, "31cf23500d0c80682b2274fcd80b26683d3ebb35b94c39068f95a2dc8a18c233"),
    ],
    ids=["single", "resume", "first-tab", "second-tab", "review", "multiselect", "preview"],
)
def test_ask_parser_preserves_starting_commit_fingerprints(screen: list[str], fingerprint: str) -> None:
    # Original parser hashes; resume uses a synthetic fixture checked before import.
    parsed = scan_ask_question(screen)

    assert parsed is not None
    assert ask_fingerprint(parsed) == fingerprint


def test_ask_parser_rejects_footerless_effort_confirmation() -> None:
    screen = ["Change effort level?", "❯ 1. Yes, switch to high", "2. No, go back"]

    assert scan_ask_question(screen) is None


@pytest.mark.parametrize("screen", [SINGLE_ASK, TABBED_FIRST, PREVIEW_ASK], ids=["single", "tabbed", "preview"])
def test_ask_parser_rejects_question_scrolled_above_pane(screen: list[str]) -> None:
    assert scan_ask_question(screen[3:]) is None


@pytest.mark.parametrize("width", range(24, 81))
def test_answer_ask_single_accepts_wrapped_footer(width: int) -> None:
    screen = wrap_ask_chrome(SINGLE_ASK, width)
    transport = AskTransport([screen, screen, FRUIT_RECEIPT], close_after_writes=1)

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick a fruit": 2},
        expected_target=ask_target(FRUIT_QUESTIONS),
        expected_fingerprint=ask_fingerprint(scan_ask_question(SINGLE_ASK)),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(write["text"], write.get("key"), write["enter"]) for write in writes] == [
        ("2", None, False)
    ]
    assert writes[0]["expectedInputRevision"] == 5


@pytest.mark.parametrize("width", range(24, 81))
def test_answer_ask_multiple_accepts_wrapped_footer_and_unverified_tab_model(width: int) -> None:
    """The tab-row wrapping is an unverified model, not 2.1.319's truncating UI."""
    first = wrap_ask_chrome(TABBED_FIRST, width, wrap_tabs=True)
    second = wrap_ask_chrome(TABBED_SECOND, width, wrap_tabs=True)
    review = wrap_ask_chrome(REVIEW, width, wrap_tabs=True)
    transport = AskTransport(
        [first, first, second, second, review, review, TABBED_RECEIPT],
        close_after_writes=3,
    )

    result = make_bridge(transport).answer_ask(
        SESSION_ID, {"Pick a colour": 2, "Pick a size": 2},
        expected_target=ask_target(TABBED_QUESTIONS),
        expected_fingerprint=ask_fingerprint(scan_ask_question(TABBED_FIRST)),
    )

    assert result["result"] == "observed_delivered"
    writes = send_calls(transport)
    assert [(write["text"], write.get("key"), write["enter"]) for write in writes] == [
        ("2", None, False),
        ("2", None, False),
        ("1", None, False),
    ]
    assert [write["expectedInputRevision"] for write in writes] == [5, 6, 7]


@pytest.mark.parametrize("vim_insert", [False, True], ids=["normal-footer", "vim-insert"])
@pytest.mark.parametrize(
    ("screen", "answers"),
    [(SINGLE_TYPING, {"Pick a fruit": 2}), (MULTI_TYPING, {"Pick toppings": [1]})],
    ids=["single", "multiselect"],
)
def test_answer_ask_refuses_digits_on_free_text_row(
    screen: list[str], answers: dict[str, Any], vim_insert: bool,
) -> None:
    if vim_insert:
        screen = wrap_ask_chrome(
            [*screen[:-1], "-- INSERT -- · Enter to select · ↑/↓ to navigate · ctrl+g to edit in VS Code"], 30,
        )
    transport = AskTransport([screen])

    with pytest.raises(BridgeError) as error:
        make_bridge(transport).answer_ask(SESSION_ID, answers)

    assert send_calls(transport) == []
    assert error.value.kind == "verification_unavailable"
    assert str(error.value) == "cursor is on the free-text row"
