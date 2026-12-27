"""dispatch_send の契約テスト (B5): 鮮度ガードの期待値組み立て."""

from __future__ import annotations

import json
from copy import deepcopy
from types import SimpleNamespace
from pathlib import Path

import pytest

import dispatch_send

STATE_VIEW = {
    "sessions": [
        {
            "session_id": "pty-tab-1",
            "ui_state": "waiting",
            "input_revision": 5,
            "view": {
                "session_id": "pty-tab-1",
                "session_epoch": 1786548298595,
                "session_revision": 265,
                "lifecycle": "alive",
                "health": "fresh",
                "activity": "idle",
                "attention": {"attention_id": "pty-tab-1:1786548298595:2:1", "kind": "input"},
            },
        }
    ]
}


def write_ledger(tmp_path: Path, records: list[dict]) -> Path:
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_text(
        "".join(json.dumps(record) + "\n" for record in records), encoding="utf-8"
    )
    return ledger


def test_expectations_come_from_state_view() -> None:
    expectations = dispatch_send.build_expectations(STATE_VIEW, "pty-tab-1")
    assert expectations == {
        "expect_epoch": 1786548298595,
        "expect_revision": 265,
        "expect_attention_id": "pty-tab-1:1786548298595:2:1",
        "expect_input_revision": 5,
    }


def test_attention_guard_is_always_present() -> None:
    assert dispatch_send.build_expectations(STATE_VIEW, "pty-tab-1", include_attention=True) == (
        dispatch_send.build_expectations(STATE_VIEW, "pty-tab-1")
    )


def test_unknown_session_refuses_to_send() -> None:
    with pytest.raises(RuntimeError):
        dispatch_send.build_expectations({"sessions": []}, "pty-tab-1")
    with pytest.raises(RuntimeError):
        dispatch_send.build_expectations(None, "pty-tab-1")


def test_missing_epoch_refuses_to_send() -> None:
    view = {"sessions": [{"session_id": "s", "view": {"session_epoch": None, "session_revision": 1}}]}
    with pytest.raises(RuntimeError):
        dispatch_send.build_expectations(view, "s")


def test_argv_carries_every_guard() -> None:
    expectations = dispatch_send.build_expectations(
        STATE_VIEW, "pty-tab-1", include_attention=True
    )
    argv = dispatch_send.build_send_argv("pty-tab-1", "こんにちは", enter=True, expectations=expectations)
    assert argv[2] == "send"
    assert "--enter" in argv
    assert argv[argv.index("--expect-epoch") + 1] == "1786548298595"
    assert argv[argv.index("--expect-revision") + 1] == "265"
    assert argv[argv.index("--expect-attention-id") + 1] == "pty-tab-1:1786548298595:2:1"


def test_resolve_refuses_closed_and_ambiguous(tmp_path: Path) -> None:
    closed = write_ledger(
        tmp_path,
        [{"ts": "2026-08-13T10:00:00", "slug": "260813-foo", "tab_session_id": "t1", "status": "closed"}],
    )
    with pytest.raises(RuntimeError, match="クローズ済み"):
        dispatch_send.resolve_session_id(closed, "260813-foo", None)

    ambiguous = write_ledger(
        tmp_path,
        [
            {"ts": "2026-08-13T10:00:00", "slug": "260813-foo", "tab_session_id": "t1", "status": "open"},
            {"ts": "2026-08-13T11:00:00", "slug": "260813-foo", "tab_session_id": "t2", "status": "open"},
        ],
    )
    with pytest.raises(RuntimeError, match="複数"):
        dispatch_send.resolve_session_id(ambiguous, "260813-foo", None)
    assert (
        dispatch_send.resolve_session_id(ambiguous, "260813-foo", "2026-08-13T11:00:00") == "t2"
    )


def test_resolve_reports_missing_slug(tmp_path: Path) -> None:
    ledger = write_ledger(tmp_path, [])
    with pytest.raises(RuntimeError, match="slug"):
        dispatch_send.resolve_session_id(ledger, "260813-foo", None)


@pytest.mark.parametrize("field", ["session_epoch", "session_revision", "input_revision"])
@pytest.mark.parametrize("value", [None, -1, True, False])
def test_invalid_expectation_refuses(field, value) -> None:
    state = deepcopy(STATE_VIEW)
    entry = state["sessions"][0]
    container = entry if field == "input_revision" else entry["view"]
    container[field] = value
    with pytest.raises(RuntimeError):
        dispatch_send.build_expectations(state, "pty-tab-1")


def test_no_attention_is_json_null_and_argv_includes_input_revision() -> None:
    state = deepcopy(STATE_VIEW)
    state["sessions"][0]["view"]["attention"] = {"kind": "none", "attention_id": None}
    expectations = dispatch_send.build_expectations(state, "pty-tab-1")
    assert json.loads(json.dumps(expectations))["expect_attention_id"] is None
    argv = dispatch_send.build_send_argv("pty-tab-1", "hello", enter=True, expectations=expectations)
    assert argv[argv.index("--expect-attention-id") + 1] == "null"
    assert argv[argv.index("--expect-input-revision") + 1] == "5"


class MockPty:
    """Canonical state and guarded writes; no sockets or subprocess sends."""
    def __init__(self, *, interference=None):
        self.entry = deepcopy(STATE_VIEW["sessions"][0])
        self.entry["view"]["attention"] = {"kind": "none", "attention_id": None}
        self.interference = interference
        self.calls = []
        self.writes = []
        self.text = ""
        self.submitted = False
        self.states_after_text = 0
        self.reads = 0
        self.draft_reads = 0

    def __call__(self, cmd, args):
        self.calls.append((cmd, deepcopy(args)))
        if cmd == "pane.list_all":
            return {"panes": [{
                "id": "pane-1", "workspaceId": "ws-1",
                "tabs": [{"id": "tab-1", "sessionId": "pty-tab-1", "type": "terminal"}],
            }]}
        if cmd == "session.state_view":
            self.reads += 1
            if self.reads == 2 and self.interference == "old_epoch":
                self.entry["view"]["session_epoch"] += 1
            if self.text and not self.submitted:
                self.states_after_text += 1
                if (self.interference == "after_text" and self.states_after_text == 1
                        or self.interference == "before_enter" and self.states_after_text == 3):
                    self.entry["input_revision"] += 1
            return {"sessions": [deepcopy(self.entry)]}
        if cmd == "pane.read":
            lines = ["processing", "PS>"] if self.submitted else ["PS> " + self.text]
            if self.text and not self.submitted:
                self.draft_reads += 1
                if self.interference == "last_gap" and self.draft_reads == 3:
                    self.entry["input_revision"] += 1
            return {"sessionId": "pty-tab-1", "lines": lines}
        assert cmd == "pane.send_text"
        expected = {
            "expectedSessionEpoch": self.entry["view"]["session_epoch"],
            "expectedSessionRevision": self.entry["view"]["session_revision"],
            "expectedAttentionId": self.entry["view"]["attention"]["attention_id"],
            "expectedInputRevision": self.entry["input_revision"],
        }
        assert set(expected) <= set(args)
        if any(args[key] != value for key, value in expected.items()):
            return {"sent": False, "reason": "input_revision"}
        self.writes.append(deepcopy(args))
        self.entry["input_revision"] += 1
        if args.get("key") == "enter":
            self.submitted = True
            self.entry["view"]["session_revision"] += 1
            self.entry["view"]["activity"] = "running_silent"
            self.entry["view"]["attention"] = {"kind": "none", "attention_id": None}
            return {"ok": True, "confirmed": True}
        self.text = args["text"]
        return {"sessionId": "pty-tab-1", "queuedBytes": len(self.text.encode("utf-8")), "unverified": True}


@pytest.mark.parametrize("mode", ["late", "no_receipt", "enter_slow", "entered", "changed", "done", "slow_reads", "queued"])
def test_guard_send_shares_ten_seconds_from_validation_through_enter(tmp_path, monkeypatch, mode):
    import guard_actions
    from guard_classify import Observation, Verdict

    current = [100.0]
    def advance(seconds):
        current[0] += seconds

    monkeypatch.setattr(guard_actions, "time", SimpleNamespace(
        monotonic=lambda: current[0], time=lambda: current[0], sleep=advance))
    pty = MockPty()
    slow_reads = []
    def request(cmd, args):
        if pty.text and not pty.submitted and cmd != "pane.send_text":
            assert actions.deadline == min(110, current[0] + 2.5)
            if mode == "slow_reads" and cmd == "pane.read" and len(slow_reads) < 2:
                slow_reads.append(actions.deadline)
                current[0] = actions.deadline
                raise TimeoutError("screen read timed out")
        else:
            assert actions.deadline == 110
        if not pty.calls:
            advance(1)
        result = pty(cmd, args)
        if cmd == "pane.send_text":
            assert current[0] < actions.deadline
            assert args["guardDeadlineMs"] == 110_000
            if args.get("text") and mode == "no_receipt":
                raise TimeoutError("reply lost")
            if args.get("key") and mode == "enter_slow":
                current[0] = actions.deadline - 0.1
            if args.get("key") and mode == "queued":
                return {"queued": True, "enterWritten": True, "confirmed": False, "ok": False}
        if cmd == "pane.read" and pty.text:
            if mode == "late" or (not pty.submitted and current[0] < 108):
                result["lines"] = ["PS>"]
            elif mode == "enter_slow" and pty.submitted:
                result["lines"] = ["PS> " + pty.text]
        if mode == "changed" and pty.text and cmd == "session.state_view":
            result["sessions"][0]["view"]["attention"]["kind"] = "input"
        if mode == "done" and pty.text and cmd == "session.state_view":
            result["sessions"][0]["view"]["attention"] = {"kind": "done", "attention_id": "done-1"}
        return result

    bridge = dispatch_send.load_bridge().Bridge(request)
    actions = guard_actions.Actions(bridge, root=tmp_path)
    actions.cycle_deadline = 129
    obs = Observation(screen_lines=["PS> "], state_view=dict(pty.entry["view"], input_revision=5))
    result = actions.execute("pty-tab-1", Verdict("idle", "nudge", ""), obs)
    assert result["enter_sent"] is (mode in {"entered", "enter_slow", "slow_reads", "queued"})
    if mode == "queued":
        assert result["result"] == "queued"
        assert not guard_actions.pending_by_session(tmp_path)
    if mode == "slow_reads":
        assert len(slow_reads) == 2
    if mode == "done":
        assert result["guard_pending"] is True
        assert guard_actions.pending_by_session(tmp_path)["pty-tab-1"]["input_revision_after"] == 6
    assert result["text_written"] == ("unknown" if mode == "no_receipt" else True)
    assert len(pty.writes) == (2 if result["enter_sent"] else 1)
    assert current[0] <= 110 and actions.deadline == 129
    if mode in {"late", "enter_slow"}:
        assert current[0] == pytest.approx(110)
    if mode in {"no_receipt", "changed"}:
        assert not guard_actions.pending_by_session(tmp_path)
    assert pty.text not in (tmp_path / "guard.log").read_text(encoding="utf-8")


@pytest.mark.parametrize("queued", [False, True])
def test_guard_pending_enter_spends_only_the_remaining_time_on_confirmation(tmp_path, monkeypatch, queued):
    import guard_actions
    from guard_classify import Observation, Verdict

    current = [0.0]
    def advance(seconds):
        current[0] += seconds

    monkeypatch.setattr(guard_actions, "time", SimpleNamespace(
        monotonic=lambda: current[0], time=lambda: current[0], sleep=advance))
    pty = MockPty()
    pty.text = "draft"
    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.send_text":
            advance(8)
            if queued:
                return {"queued": True, "enterWritten": True, "confirmed": False, "ok": False}
        if cmd == "pane.read":
            result["lines"] = ["PS> draft"]
        return result

    bridge = dispatch_send.load_bridge().Bridge(request)
    pending = guard_actions.register_pending("pty-tab-1", pty.text, root=tmp_path, input_revision_after=5)
    obs = Observation(screen_lines=["PS> draft"], state_view=dict(pty.entry["view"], input_revision=5),
                      pending_send=pending)
    actions = guard_actions.Actions(bridge, root=tmp_path)
    verdict = Verdict("stuck", "deliver_pending", "", params={"corrupted": False})
    result = actions.execute("pty-tab-1", verdict, obs)
    assert not result["delivered_confirmed"]
    assert current[0] == pytest.approx(8 if queued else 10)
    if queued:
        assert result["write"]["queued"] is True
        assert not guard_actions.pending_by_session(tmp_path)
    assert len(pty.writes) == 1 and pty.writes[0]["key"] == "enter"
    assert pty.writes[0]["guardDeadlineMs"] == 10_000
    assert sum(cmd == "pane.list_all" for cmd, _ in pty.calls) <= 4


@pytest.fixture()
def install_transport(monkeypatch):
    original_confirm = dispatch_send.confirm_delivery
    monkeypatch.setattr(dispatch_send, "confirm_delivery",
                        lambda *a, **kw: original_confirm(*a, timeout=0, **kw))
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": True})
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: {})
    module = dispatch_send.load_bridge()
    bridge_class = module.Bridge
    current = [0.0]
    def sleep(seconds):
        current[0] += seconds
    monkeypatch.setattr(module, "Bridge", lambda request: bridge_class(
        request, sleep=sleep, clock=lambda: current[0], observations=2,
    ))
    def install(transport):
        monkeypatch.setattr(dispatch_send, "load_agent_cli", lambda: SimpleNamespace(send_request=transport))
        return transport
    return install


@pytest.mark.parametrize("extra", [[], ["--enter"]])
def test_main_delivers_body_then_exactly_one_enter(install_transport, capsys, extra):
    transport = install_transport(MockPty())
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello", *extra]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "observed_delivered"
    assert result["ok"] is True and result["confirmed"] is True
    assert result["text_written"] is True
    assert result["enter_sent"] is True
    assert "warning" not in result
    assert [write.get("key") for write in transport.writes] == [None, "enter"]
    assert [write["expectedInputRevision"] for write in transport.writes] == [5, 6]
    assert all(write["expectedAttentionId"] is None and write["enter"] is False for write in transport.writes)


@pytest.mark.parametrize("mode", [[], ["--enter"], ["--dry-run"]])
def test_dispatch_file_reads_once_and_uses_the_same_guarded_request(
    tmp_path, install_transport, monkeypatch, capsys, mode,
):
    pty = install_transport(MockPty())
    path = tmp_path / "指示 書.txt"
    body = '続けて\t"引用"\n次の行'
    reads = []
    cli = dispatch_send.load_agent_cli()

    def read_file(source):
        reads.append(source)
        return body

    cli.read_send_text_file = read_file
    monkeypatch.setattr(dispatch_send, "load_agent_cli", lambda: cli)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text-file", str(path), *mode]) == 0
    result = json.loads(capsys.readouterr().out)
    assert reads == [path]
    if mode == ["--dry-run"]:
        assert result["request"]["text"] == body and result["submit_after_stable_draft"] is True
        assert not pty.writes and result["text_written"] is False and result["enter_sent"] is False
    else:
        assert result["text_written"] is True and result["enter_sent"] is True
        assert [w["expectedInputRevision"] for w in pty.writes] == [5, 6]
        assert [w.get("key") for w in pty.writes] == [None, "enter"]
        assert pty.writes[0]["text"] == body


@pytest.mark.parametrize("size", [20_000, 20_001, 100_000])
def test_dispatch_file_checks_the_skill_limit_before_writing(install_transport, monkeypatch, capsys, size):
    pty = install_transport(MockPty())
    body = "🌙" * size
    cli = dispatch_send.load_agent_cli()
    cli.read_send_text_file = lambda path: body
    monkeypatch.setattr(dispatch_send, "load_agent_cli", lambda: cli)
    if size > 20_000:
        monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: pytest.fail("no pending write"))
    code = dispatch_send.main(["--session", "pty-tab-1", "--text-file", "input.txt"])
    result = json.loads(capsys.readouterr().out)
    if size == 20_000:
        assert code == 0 and result["text_written"] is True and result["enter_sent"] is True
        assert [w.get("key") for w in pty.writes] == [None, "enter"]
        assert pty.writes[0]["text"] == body and pty.writes[0]["enter"] is False
    else:
        assert code == 1 and not pty.writes
        assert result["text_written"] is False and result["enter_sent"] is False
        assert result["write_reason"] == "text_too_long" and result["maxChars"] == 20_000
        assert "20,000" in result["detail"] and "ファイルの場所を伝えてください" in result["detail"]


@pytest.mark.parametrize("old_cli", [False, True])
def test_dispatch_file_failure_never_becomes_enter_only(
    tmp_path, install_transport, monkeypatch, capsys, old_cli,
):
    pty = install_transport(MockPty())
    cli = dispatch_send.load_agent_cli()

    def unreadable(path):
        raise RuntimeError("--text-file requires UTF-8")

    if not old_cli:
        cli.read_send_text_file = unreadable
    monkeypatch.setattr(dispatch_send, "load_agent_cli", lambda: cli)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text-file", str(tmp_path / "file"), "--enter"]) != 0
    result = json.loads(capsys.readouterr().out)
    assert not pty.calls and not result["text_written"] and not result["enter_sent"]
    assert "--text-file" in result["detail"] and ("CLI" if old_cli else "UTF-8") in result["detail"]


def test_dispatch_refuses_both_text_sources_even_with_empty_text(tmp_path, capsys):
    with pytest.raises(SystemExit) as exc:
        dispatch_send.parse_args(["--session", "s", "--text", "", "--text-file", str(tmp_path / "x")])
    assert exc.value.code == 2 and "not allowed" in capsys.readouterr().err


@pytest.mark.parametrize("mode", ["--show", "--dry-run", "--enter"])
def test_dispatch_binds_the_preview_and_enter_only_to_the_requested_conversation(install_transport, capsys, mode):
    pty = install_transport(MockPty())
    assert dispatch_send.main(["--session", "pty-tab-1", "--expect-conversation", "child", mode]) == 0
    result = json.loads(capsys.readouterr().out)
    if mode == "--show":
        assert not pty.writes and result["expect_conversation"] == "child"
        argv = dispatch_send.build_send_argv("pty-tab-1", "", enter=True, expectations=result)
        assert argv[argv.index("--expect-conversation") + 1] == "child"
    elif mode == "--dry-run":
        assert not pty.writes and result["request"]["expectedAgentSessionId"] == "child"
        assert result["expectations"]["expectedAgentSessionId"] == "child"
    else:
        assert len(pty.writes) == 1 and pty.writes[0]["key"] == "enter"
        assert pty.writes[0]["expectedAgentSessionId"] == "child"


@pytest.mark.parametrize("step, reason", [
    ("text", "target_changed"), ("enter", "target_changed"),
    ("text", "send_in_progress"),
])
def test_dispatch_refused_conversation_or_draft_never_retries_or_hands_off(
        install_transport, monkeypatch, capsys, step, reason):
    pty = MockPty()
    requests = []

    def request(cmd, args):
        if cmd == "pane.send_text":
            assert args["expectedAgentSessionId"] == "child"
            requests.append(args.get("key"))
            if step == "text" or args.get("key") == "enter":
                return {"sent": False, "reason": reason, "textWritten": False, "enterWritten": False}
        return pty(cmd, args)

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: pytest.fail("cannot retry a refused write"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello",
                               "--expect-conversation", "child"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["write_reason"] == reason
    assert result["text_written"] is (step == "enter") and result["enter_sent"] is False
    assert not result.get("guard_pending") and "recovery" not in result
    assert requests == ([None, "enter"] if step == "enter" else [None])
    assert not pty.submitted and pty.text == ("hello" if step == "enter" else "")


@pytest.mark.parametrize("sender", ["dispatch", "guard"])
@pytest.mark.parametrize("reason, conversation", [
    ("target_changed", None), ("still_pasting", None), ("still_pasting", "child"),
])
def test_refused_enter_keeps_the_written_draft_for_the_guard(
        monkeypatch, capsys, tmp_path, sender, reason, conversation):
    import guard_actions
    from guard_classify import Observation, Verdict

    pty = MockPty()
    sid = "pty-tab-1"
    requests = []

    def request(cmd, args):
        if cmd == "pane.send_text":
            requests.append(args)
            if args.get("key") == "enter" and len(requests) == 2:
                return {"sent": False, "reason": reason, "textWritten": False, "enterWritten": False}
        return pty(cmd, args)

    actions = guard_actions.Actions(dispatch_send.load_bridge().Bridge(request), root=tmp_path)
    if sender == "dispatch":
        monkeypatch.setattr(dispatch_send, "load_agent_cli", lambda: SimpleNamespace(send_request=request))
        monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": True})
        monkeypatch.setattr(dispatch_send, "handoff_pending",
                            lambda *a, **kw: guard_actions.register_pending(*a, root=tmp_path, **kw))
        extra = [] if conversation is None else ["--expect-conversation", conversation]
        assert dispatch_send.main(["--session", sid, "--text", "hello", *extra]) == 1
        result = json.loads(capsys.readouterr().out)
    else:
        result = actions.send_text(sid, "hello", expected_conversation=conversation)

    assert result["result"] == "write_failed" and result["write_reason"] == reason
    assert result["text_written"] is True and result["enter_sent"] is False and result["guard_pending"]
    assert len(requests) == 2 and pty.text == "hello" and not pty.submitted
    pending = guard_actions.pending_by_session(tmp_path)[sid]
    assert pending["input_revision_after"] == pty.entry["input_revision"] == 6
    assert pending["session_epoch"] == pty.entry["view"]["session_epoch"]
    obs = Observation(agent_kind="claude", screen_lines=["PS> hello"], pending_send=pending,
                      state_view=dict(pty.entry["view"], input_revision=6))
    verdict = Verdict("draft_unsent", "deliver_pending", "", params={"corrupted": False})
    assert actions.execute(sid, verdict, obs)["delivered_confirmed"]
    assert [write.get("key") for write in requests] == [None, "enter", "enter"]
    assert [write.get("text") for write in requests] == ["hello", "", ""]
    assert [write["expectedInputRevision"] for write in requests] == [5, 6, 6]
    if conversation is None:
        assert "expected_conversation" not in pending
        assert all("expectedAgentSessionId" not in write for write in requests)
    else:
        assert pending["expected_conversation"] == conversation
        assert all(write["expectedAgentSessionId"] == conversation for write in requests)
    assert not guard_actions.pending_by_session(tmp_path)


def test_dispatch_reports_the_app_limit_without_enter_or_handoff(install_transport, monkeypatch, capsys):
    pty = MockPty()

    def request(cmd, args):
        if cmd == "pane.send_text":
            assert args["text"] == "一二三四" and not args.get("key")
            pty.writes.append(args)
            return {"sent": False, "reason": "text_too_long", "maxChars": 3, "message": "private"}
        return pty(cmd, args)

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: pytest.fail("no pending write"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "一二三四"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert not result["text_written"] and not result["enter_sent"] and len(pty.writes) == 1
    assert result["maxChars"] == 3 and "3 字" in result["detail"] and "private" not in result["detail"]


@pytest.mark.parametrize("interference", ["after_text", "before_enter", "last_gap"])
def test_external_input_never_applies_enter(install_transport, capsys, interference):
    transport = install_transport(MockPty(interference=interference))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["result"] != "observed_delivered"
    assert result["enter_sent"] is False
    assert [write.get("key") for write in transport.writes] == [None]
    requests = [args for cmd, args in transport.calls if cmd == "pane.send_text"]
    assert len(requests) == (2 if interference == "last_gap" else 1)
    if interference == "last_gap":
        assert requests[-1]["expectedInputRevision"] == 6


@pytest.mark.parametrize("lifecycle", ["closed", "exited"])
def test_direct_closed_session_never_writes(install_transport, lifecycle):
    transport = MockPty()
    transport.entry["view"]["lifecycle"] = lifecycle
    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 3
    assert transport.writes == []


def test_old_epoch_refuses_before_any_input(install_transport):
    transport = install_transport(MockPty(interference="old_epoch"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 3
    assert transport.writes == []


@pytest.mark.parametrize("mode", ["--show", "--dry-run"])
def test_preview_preserves_state_expectations_and_never_sends(install_transport, capsys, mode):
    transport = install_transport(MockPty())
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello", mode]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["enter_sent"] is False
    assert not any(cmd == "pane.send_text" for cmd, _ in transport.calls)
    assert result["text_written"] is False
    if mode == "--dry-run":
        assert result["state"]["input_revision"] == 5
        assert result["request"]["text"] == "hello"
        assert result["expectations"] == {
            "expectedSessionEpoch": 1786548298595,
            "expectedAttentionId": None,
            "expectedSessionRevision": 265,
            "expectedInputRevision": 5,
        }
    else:
        assert result["expect_input_revision"] == 5


def test_explicit_empty_enter_is_one_guarded_key(install_transport, capsys):
    transport = install_transport(MockPty())
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "", "--enter"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "observed_delivered"
    assert result["text_written"] is False
    assert len(transport.writes) == 1
    assert transport.writes[0]["key"] == "enter"
    assert transport.writes[0]["expectedInputRevision"] == 5


def test_attention_opt_in_keeps_exact_id_until_submit(install_transport, capsys):
    transport = MockPty()
    transport.entry["view"]["attention"] = {"kind": "input", "attention_id": "ask-1"}
    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello", "--expect-attention"]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "observed_delivered"
    assert all(write["expectedAttentionId"] == "ask-1" for write in transport.writes)


def test_main_reports_ambiguous_slug_without_contacting_mycmux(tmp_path, monkeypatch, capsys):
    ledger = write_ledger(tmp_path, [
        {"slug": "260907-new", "ts": "t1", "tab_session_id": "a", "status": "open"},
        {"slug": "260907-new", "ts": "t2", "tab_session_id": "b", "status": "open"},
    ])
    def unexpected():
        raise AssertionError("ambiguous ledger must not contact mycmux")
    monkeypatch.setattr(dispatch_send, "load_agent_cli", unexpected)
    assert dispatch_send.main([
        "--slug", "260907-new", "--ledger", str(ledger), "--text", "hello",
    ]) == 3
    assert "--spawn-ts" in capsys.readouterr().err


@pytest.mark.parametrize(
    "post_screen",
    [
        ["› hello", "• response", "› Ask Codex to do anything", "... · Ready"],
        ["PS> hello", "output", "PS>"],
    ],
)
def test_main_reports_delivery_despite_transcript_echo(install_transport, capsys, post_screen):
    pty = MockPty()

    def transport(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.read" and pty.submitted:
            result["lines"] = post_screen
        return result

    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "observed_delivered"
    assert result["enter_sent"] is True
    assert result["ok"] is True and result["confirmed"] is True
    assert result["text_written"] is True
    assert "warning" not in result
    assert [write.get("key") for write in pty.writes] == [None, "enter"]


@pytest.mark.parametrize(
    ("mode", "expected"),
    [
        ("residue", "residue_remains"),
        ("verification_error", "verification_unavailable"),
        ("lost_reply", "write_failed"),
    ],
)
def test_main_returns_zero_and_warning_after_enter_even_when_uncertain(install_transport, capsys, mode, expected):
    pty = MockPty()

    def transport(cmd, args):
        if mode == "verification_error" and pty.submitted and cmd == "session.state_view":
            raise RuntimeError("state unavailable")
        result = pty(cmd, args)
        if mode == "residue" and pty.submitted and cmd == "pane.read":
            result["lines"] = ["PS> hello"]
        if mode == "lost_reply" and cmd == "pane.send_text" and args.get("key") == "enter":
            raise OSError("response lost")
        return result

    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == expected
    assert result["enter_sent"] is True
    assert result["ok"] is False and result["confirmed"] is False
    assert "Do not resend automatically" in result["warning"]
    assert [write.get("key") for write in pty.writes] == [None, "enter"]


def test_main_draft_not_observed_is_nonzero_and_enter_not_sent(install_transport, capsys):
    pty = MockPty()

    def transport(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.read":
            result["lines"] = ["previous: hello", "PS>"]
        return result

    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "draft_not_observed"
    assert result["text_written"] is True
    assert result["enter_sent"] is False
    assert [write.get("key") for write in pty.writes] == [None]


@pytest.mark.parametrize("mode", ["closed", "no_text"])
def test_main_refusal_has_json_enter_not_sent(install_transport, capsys, mode):
    pty = MockPty()
    if mode == "closed":
        pty.entry["view"]["lifecycle"] = "closed"
    install_transport(pty)
    args = ["--session", "pty-tab-1"] + (["--text", "hello"] if mode == "closed" else [])
    assert dispatch_send.main(args) == (3 if mode == "closed" else 2)
    captured = capsys.readouterr()
    result = json.loads(captured.out)
    assert result["enter_sent"] is False
    assert result["ok"] is False and result["confirmed"] is False
    assert "SEND-REFUSED:" in captured.err
    assert result["text_written"] is False
    assert pty.writes == []


@pytest.mark.parametrize("reply, expected", [
    ({"sent": False, "reason": "stale_expectations"}, False),
    ({"sent": False, "enterWritten": None, "textWritten": False}, "unknown"),
    ({"ok": False, "writeMayHaveOccurred": True}, "unknown"),
    ({"sent": False, "reason": "send_deadline", "textWritten": True}, True),
    (None, "unknown"),
    (TimeoutError("no reply"), "unknown"),
])
def test_dispatch_preserves_write_uncertainty_without_retry(install_transport, monkeypatch, capsys, reply, expected):
    pty = MockPty()

    def transport(cmd, args):
        response = pty(cmd, args)
        if cmd == "pane.send_text":
            if isinstance(reply, BaseException):
                raise reply
            return reply
        return response

    install_transport(transport)
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: pytest.fail("unowned draft"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["text_written"] == expected
    assert not result["enter_sent"] and len(pty.writes) == 1


@pytest.mark.parametrize("change", ["question", "epoch", "finished_in_new_epoch", "exited"])
def test_dispatch_never_hands_a_changed_target_to_the_guard(install_transport, monkeypatch, capsys, change):
    pty = MockPty()

    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "session.state_view" and pty.text:
            view = result["sessions"][0]["view"]
            if change == "question":
                view["attention"] = {"kind": "input", "attention_id": "question"}
            elif change == "exited":
                view["lifecycle"] = "exited"
            else:
                view["session_epoch"] += 1
                if change == "finished_in_new_epoch":
                    view["attention"] = {"kind": "done", "attention_id": "done-2"}
        return result

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: pytest.fail("target changed"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    output = json.loads(capsys.readouterr().out)
    assert output["result"] == "stale_target" and output["text_written"] is True
    assert not output["enter_sent"] and len(pty.writes) == 1


@pytest.mark.parametrize("conversation", [None, "child"])
def test_dispatch_hands_a_finished_turn_to_the_guard_for_one_enter(
        install_transport, monkeypatch, capsys, tmp_path, conversation):
    import guard_actions
    from guard_classify import Observation, Verdict

    pty = MockPty()
    sid = "pty-tab-1"
    pty.entry["view"]["activity"] = "streaming"

    def request(cmd, args):
        if cmd == "session.state_view" and pty.text and not pty.submitted:
            pty.entry["view"].update(activity="idle", attention={"kind": "done", "attention_id": "done-1"})
        return pty(cmd, args)

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "handoff_pending",
                        lambda *a, **kw: guard_actions.register_pending(*a, root=tmp_path, **kw))
    extra = [] if conversation is None else ["--expect-conversation", conversation]
    assert dispatch_send.main(["--session", sid, "--text", "hello", *extra]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["text_written"] is True and not result["enter_sent"]
    assert result["guard_pending"] is True and result["warning"]
    pending = guard_actions.pending_by_session(tmp_path)[sid]
    assert pending["input_revision_after"] == pty.entry["input_revision"] == 6
    assert len(pty.writes) == 1

    obs = Observation(agent_kind="claude", screen_lines=["PS> hello"], pending_send=pending,
                      state_view=dict(pty.entry["view"], input_revision=6))
    actions = guard_actions.Actions(dispatch_send.load_bridge().Bridge(pty), root=tmp_path)
    verdict = Verdict("stuck", "deliver_pending", "", params={"corrupted": False})
    assert actions.execute(sid, verdict, obs)["delivered_confirmed"]
    assert [w.get("key") for w in pty.writes] == [None, "enter"]
    assert pty.writes[-1]["expectedAttentionId"] == "done-1"
    if conversation is None:
        assert "expected_conversation" not in pending
        assert all("expectedAgentSessionId" not in write for write in pty.writes)
    else:
        assert pending["expected_conversation"] == conversation
        assert all(write["expectedAgentSessionId"] == conversation for write in pty.writes)
    assert not guard_actions.pending_by_session(tmp_path)


@pytest.mark.parametrize("attention", ["none", "done", None])
def test_dispatch_retries_a_degraded_state_before_enter(install_transport, capsys, attention):
    pty = MockPty()

    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "session.state_view" and pty.states_after_text == 1:
            view = result["sessions"][0]["view"]
            view["health"] = "degraded"
            if attention == "done":
                view["attention"] = {"kind": "done", "attention_id": "old-turn"}
            elif attention is None:
                view.pop("attention")
        return result

    install_transport(request)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "observed_delivered"
    assert [w.get("key") for w in pty.writes] == [None, "enter"]


def test_dispatch_does_not_recover_after_draft_timeout(install_transport, monkeypatch, capsys):
    pty = MockPty()
    guard_checked = False

    def transport(cmd, args):
        reply = pty(cmd, args)
        if cmd == "pane.read" and not guard_checked:
            reply["lines"] = ["PS>"]
        return reply

    def missing_guard():
        nonlocal guard_checked
        guard_checked = True
        return {"alive": False}

    install_transport(transport)
    monkeypatch.setattr(dispatch_send, "ensure_guard", missing_guard)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["text_written"] is True and not result["enter_sent"]
    assert len(pty.writes) == 1


def test_unconfirmed_send_records_owned_revision_and_added_fields(install_transport, monkeypatch, capsys):
    pty = MockPty()
    def transport(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.read" and pty.submitted:
            result["lines"] = ["PS> hello"]
        return result
    install_transport(transport)
    pending = []
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: pending.append((a, kw)))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["guard_pending"] is True and result["delivered_confirmed"] is False
    assert pending[0][1]["input_revision_after"] == 7
    assert pending[0][1]["session_epoch"] == pty.entry["view"]["session_epoch"]
    assert [write.get("key") for write in pty.writes] == [None, "enter"]

def test_external_edit_handoff_keeps_machine_revision_not_human_revision(install_transport, monkeypatch, capsys):
    pty = install_transport(MockPty(interference="after_text"))
    pending = []
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: pending.append((a, kw)))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["enter_sent"] is False
    assert pending[0][1]["input_revision_after"] == 6
    assert pty.entry["input_revision"] == 7


def test_text_to_a_finished_child_expects_its_current_done_id(install_transport, capsys):
    transport = MockPty()
    transport.entry["view"]["attention"] = {"kind": "done", "attention_id": "pty-tab-1:done:7"}
    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "observed_delivered"
    assert [write.get("key") for write in transport.writes] == [None, "enter"]
    assert all(write["expectedAttentionId"] == "pty-tab-1:done:7" for write in transport.writes)


def test_finished_child_accepts_one_draft_split_across_three_markers(install_transport, capsys):
    pty = MockPty()
    pty.entry["view"]["attention"] = {"kind": "done", "attention_id": "turn-1"}
    pty.entry["seat"] = {"kind": "ended"}

    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.read" and not pty.submitted:
            body = ["❯ [Pasted text #7 +92 lines][Pasted text #8 +92 lines]",
                    "  [Pasted text #9 +21 lines]"] if pty.text else ["❯"]
            result["lines"] = ["────", *body, "────", "-- INSERT --"]
        return result

    install_transport(request)
    text = "sample\n" * 205 + "end"
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", text]) == 0
    assert json.loads(capsys.readouterr().out)["result"] == "observed_delivered"
    assert [(w["text"], w.get("key")) for w in pty.writes] == [(text, None), ("", "enter")]


@pytest.mark.parametrize("seat, reason", [("error", "エラー"), ("limit", "利用上限")])
def test_text_is_not_sent_to_a_blocked_done_seat(install_transport, capsys, seat, reason):
    transport = MockPty()
    transport.entry["view"]["attention"] = {"kind": "done", "attention_id": "turn-1"}
    transport.entry["seat"] = {"kind": seat}
    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 3
    result = json.loads(capsys.readouterr().out)
    assert reason in result["detail"] and "ください" in result["detail"]
    assert not result["text_written"] and not result["enter_sent"] and not transport.writes
    assert dispatch_send.main(["--session", "pty-tab-1", "--show"]) == 0
    assert json.loads(capsys.readouterr().out)["expect_attention_id"] == "turn-1"


@pytest.mark.parametrize("kind, reason", [
    ("approval", "許可"), ("input", "質問"), ("error", "エラー"), ("rate_limited", "利用上限"),
])
def test_text_is_not_sent_into_another_prompt(install_transport, capsys, kind, reason):
    transport = MockPty()
    transport.entry["view"]["attention"] = {"kind": kind, "attention_id": "prompt-1"}
    install_transport(transport)
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 3
    captured = capsys.readouterr()
    assert json.loads(captured.out)["enter_sent"] is False
    assert reason in captured.err and "ください" in captured.err
    assert not any(cmd == "pane.send_text" for cmd, _ in transport.calls)


class RecoveryPty(MockPty):
    def __init__(self, mode):
        super().__init__()
        self.mode = mode
        self.hidden_reads = 0
        self.refused = False
        self.clear_count = 0

    def __call__(self, cmd, args):
        if cmd == "pane.read" and self.mode == "claude_hint":
            body = self.text if not self.submitted else ""
            return {"sessionId": "pty-tab-1", "lines": ["\u2500" * 20,
                "\u276f\xa0" + (body or 'Try "an example"'), "\u2500" * 20, "-- INSERT --"]}
        if cmd == "pane.read" and self.text and not self.submitted:
            self.hidden_reads += 1
            if self.mode in {"enter_only", "stale_retry", "foreign", "duplicate", "unknown_enter", "unknown_text"} and self.hidden_reads <= 2:
                return {"sessionId": "pty-tab-1", "lines": ["PS>"]}
            if self.mode == "foreign":
                return {"sessionId": "pty-tab-1", "lines": ["PS> other input"]}
            if self.mode == "duplicate":
                return {"sessionId": "pty-tab-1", "lines": ["PS> " + self.text * 2]}
        if cmd == "pane.send_text":
            if args.get("key") == "enter" and self.mode == "unknown_enter":
                raise OSError("reply lost after Enter")
            if args.get("key") == "enter" and self.mode in {"stale", "stale_retry", "claude_hint", "legacy", "not_empty", "clear_race", "unknown_combined", "unknown_clear", "refused_clear"} and not self.refused:
                self.refused = True
                self.entry["input_revision"] += 1
                return {"sent": False, "reason": "session_revision" if self.mode == "legacy" else "stale_staged_draft",
                        "textWritten": False, "enterWritten": False}
            if args.get("key") == "ctrl-c":
                self.clear_count += 1
                if self.mode == "unknown_clear":
                    raise OSError("clear outcome unknown")
                if self.mode == "refused_clear":
                    return {"sent": False, "enterWritten": False}
                assert args["expectedInputRevision"] == self.entry["input_revision"]
                self.writes.append(deepcopy(args))
                self.entry["input_revision"] += 2 if self.mode == "clear_race" else 1
                if self.mode != "not_empty":
                    self.text = ""
                return {"ok": False, "confirmed": False, "enterWritten": True}
            if args.get("enter") is True:
                if self.mode == "unknown_combined":
                    raise OSError("reply lost after combined send")
                assert self.text == ""
                assert args["expectedInputRevision"] == self.entry["input_revision"]
                self.writes.append(deepcopy(args))
                self.entry["input_revision"] += 2
                self.entry["view"]["session_revision"] += 1
                self.entry["view"]["activity"] = "running_silent"
                self.text = args["text"]
                self.submitted = True
                return {"ok": True, "confirmed": True, "enterWritten": True}
        response = super().__call__(cmd, args)
        if cmd == "pane.send_text" and args.get("text") and self.mode == "unknown_text":
            raise OSError("text reply lost")
        return response


@pytest.mark.parametrize("recover", [False, True])
def test_dispatch_returns_a_queued_send_without_confirming_or_retrying(install_transport, monkeypatch, capsys, recover):
    pty = RecoveryPty("stale") if recover else MockPty()

    def request(cmd, args):
        result = pty(cmd, args)
        if cmd == "pane.send_text" and pty.submitted:
            return {"ok": False, "confirmed": False, "queued": True, "enterWritten": True,
                    "reason": "submit_unconfirmed", **({"textWritten": True} if recover else {})}
        return result

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": not recover})
    monkeypatch.setattr(dispatch_send, "confirm_delivery", lambda *a, **kw: pytest.fail("already queued"))
    monkeypatch.setattr(dispatch_send, "handoff_pending", lambda *a, **kw: pytest.fail("do not retry"))
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["result"] == "queued" and result["queued"] is True
    assert result["warning"] == "順番待ちに入りました。今の返事が終わると送られます。"
    assert result["ok"] is False and result["confirmed"] is False and result["delivered_confirmed"] is False
    assert result["enter_sent"] is True and result["text_written"] is True
    assert [w.get("key") for w in pty.writes] == ([None, "ctrl-c", None] if recover else [None, "enter"])


@pytest.mark.parametrize("changed_at", ["ctrl-c", "combined", None])
def test_dead_guard_keeps_the_original_conversation_through_recovery(
        install_transport, monkeypatch, capsys, changed_at):
    pty = RecoveryPty("stale")
    requests = []

    def request(cmd, args):
        if cmd == "pane.send_text":
            assert args["expectedAgentSessionId"] == "child"
            step = "combined" if args.get("enter") else args.get("key") or "text"
            requests.append(step)
            if step == changed_at:
                return {"sent": False, "reason": "target_changed", "textWritten": False, "enterWritten": False}
        return pty(cmd, args)

    install_transport(request)
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": False})
    status = dispatch_send.main(["--session", "pty-tab-1", "--text", "hello", "--expect-conversation", "child"])
    result = json.loads(capsys.readouterr().out)
    assert requests == ["text", "enter", "ctrl-c"] + ([] if changed_at == "ctrl-c" else ["combined"])
    assert result["guard_pending"] is False and result["text_written"] is (changed_at != "combined")
    if changed_at:
        assert status == 1 and result["write_reason"] == "target_changed" and not pty.submitted
    else:
        assert status == 0 and pty.submitted and result["recovery"] == "combined"


@pytest.mark.parametrize("mode", ["enter_only", "stale", "stale_retry", "claude_hint"])
def test_dead_guard_finishes_in_the_request(install_transport, monkeypatch, capsys, mode):
    pty = install_transport(RecoveryPty(mode))
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": False})
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["enter_sent"] is True and pty.submitted
    assert result.get("enterWritten") is not False
    if mode in {"stale", "claude_hint"}:
        assert result["initial_rejection"] == {"write_reason": "stale_staged_draft",
                                                "textWritten": False, "enterWritten": False}
        assert "write_reason" not in result
    assert result["guard_pending"] is False
    assert len([p for p in pty.writes if p.get("text")]) == (1 if mode == "enter_only" else 2)
    assert pty.clear_count == (0 if mode == "enter_only" else 1)
    assert result["text_written"] is True
    if mode == "enter_only":
        # The draft appears after two reads, still within the normal wait.
        assert "recovery" not in result
    else:
        assert result["recovery"] == "combined"


@pytest.mark.parametrize("mode", ["foreign", "duplicate", "legacy", "not_empty", "clear_race", "unknown_clear", "refused_clear", "unknown_text"])
def test_dead_guard_refuses_foreign_input_and_legacy_refusals(install_transport, monkeypatch, capsys, mode):
    pty = install_transport(RecoveryPty(mode))
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": False})
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 1
    result = json.loads(capsys.readouterr().out)
    assert result["enter_sent"] is False and not pty.submitted
    assert result["guard_pending"] is False
    assert len([p for p in pty.writes if p.get("text")]) == 1
    assert "guard owns" not in result["warning"]
    assert result["recovery"] == "stopped"
    if mode in {"not_empty", "clear_race"}:
        assert result["text_written"] is False
    elif mode == "unknown_clear":
        assert result["text_written"] == "unknown"
    elif mode == "refused_clear":
        assert result["text_written"] is True and pty.text == "hello"


@pytest.mark.parametrize("mode", ["unknown_enter", "unknown_combined"])
def test_dead_guard_never_repeats_an_unknown_submit(install_transport, monkeypatch, capsys, mode):
    pty = install_transport(RecoveryPty(mode))
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": False})
    assert dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["enter_sent"] is True
    assert result["text_written"] == ("unknown" if mode == "unknown_combined" else True)
    assert pty.clear_count <= 1
    assert len([p for p in pty.writes if p.get("text")]) == 1
    assert result["confirmed"] is False


@pytest.mark.parametrize("reply, expected", [
    ({"sent": False, "textWritten": False, "enterWritten": False}, False),
    ({"sent": False, "reason": "input_revision", "enterWritten": False}, False),
    ({"sent": False, "textWritten": False, "enterWritten": None}, "unknown"),
    ({"ok": False, "textWritten": False, "writeMayHaveOccurred": True}, "unknown"),
    ({"ok": False, "textWritten": True, "enterWritten": None}, True),
    (None, "unknown"),
])
def test_dead_guard_reports_combined_text_receipt(install_transport, monkeypatch, capsys, reply, expected):
    pty = RecoveryPty("stale")
    combined = []

    def transport(cmd, args):
        if cmd == "pane.send_text" and args.get("enter") is True:
            assert pty.text == ""
            combined.append(args["text"])
            return reply
        return pty(cmd, args)

    install_transport(transport)
    monkeypatch.setattr(dispatch_send, "ensure_guard", lambda: {"alive": False})
    dispatch_send.main(["--session", "pty-tab-1", "--text", "hello"])
    result = json.loads(capsys.readouterr().out)
    assert result["text_written"] == expected
    assert pty.clear_count == 1 and combined == ["hello"]
    assert result["guard_pending"] is False


RECOVERY_BODY = "Read the sample specification and preserve every completed artifact. " * 4
RECOVERY_MULTILINE = "Read the sample specification.\nPreserve completed artifacts.\nWrite the requested result."


CODEX_0165_STATUS = "Context 3% used \u00b7 sample-model \u00b7 ~\\work\\sample"


class RecoveryScreenPty(RecoveryPty):
    """Synthetic wrapped/paste/Codex screens; all writes stay in this transport."""
    def __init__(self, screen, empty_screen="codex-empty"):
        super().__init__("")
        self.screen = screen
        self.empty_screen = empty_screen

    def __call__(self, command, args):
        if command != "pane.read":
            return super().__call__(command, args)
        body = self.text if not self.submitted else ""
        if not body and self.empty_screen == "codex-0165":
            lines = ["\u203a Ask Codex to do anything", CODEX_0165_STATUS, "? for shortcuts"]
        elif not body:
            hint = {"codex-empty": "", "codex-try": 'Try "a sample task"',
                    "codex-example": "Ask Codex to do anything"}[self.empty_screen]
            lines = ["\u203a " + hint, "", "? for shortcuts", "sample-model \u00b7 100% context left"]
        elif self.screen == "wrapped":
            rows = [body[i:i + 37] for i in range(0, len(body), 37)]
            lines = ["\u2500" * 40, "\u276f\xa0" + rows[0],
                     *("  " + row for row in rows[1:]), "\u2500" * 40, "-- INSERT --"]
        elif self.screen == "multiline":
            rows = body.splitlines()
            lines = ["\u276f " + rows[0], *("  " + row for row in rows[1:]),
                     "\u2500" * 40, "-- INSERT --"]
        elif self.screen == "paste":
            lines = ["\u276f\xa0[Pasted text #1 +42 lines]", "\u2500" * 40, "-- INSERT --"]
        elif self.screen == "two-pastes":
            lines = ["\u276f [Pasted text #1 +42 lines]", "  [Pasted text #2 +42 lines]", "\u2500" * 40]
        elif self.screen == "foreign":
            lines = ["\u203a unrelated input", "? for shortcuts", "sample-model \u00b7 100% context left"]
        elif self.screen == "duplicate":
            lines = ["\u203a " + body * 2, "? for shortcuts", "sample-model \u00b7 100% context left"]
        elif self.screen == "codex-0165":
            # 0.165.0 with a status_line starting at context-used: the status row sits right under the input.
            rows = [body[i:i + 53] for i in range(0, len(body), 53)]
            lines = ["\u203a " + rows[0], *("  " + row for row in rows[1:]), CODEX_0165_STATUS, "? for shortcuts"]
        else:
            assert self.screen == "codex"
            rows = [body[i:i + 53] for i in range(0, len(body), 53)]
            lines = ["\u203a " + rows[0], *("  " + row for row in rows[1:]),
                     "", "? for shortcuts", "sample-model \u00b7 100% context left"]
        return {"sessionId": "pty-tab-1", "lines": lines}


def recover_screen(screen, *, stale=False, empty_screen="codex-empty", extra_input=0):
    module = dispatch_send.load_bridge()
    pty = RecoveryScreenPty(screen, empty_screen)
    writes = []

    def request(command, args):
        response = pty(command, args)
        if command == "pane.send_text":
            writes.append({"payload": deepcopy(args), "response": deepcopy(response)})
        return response

    bridge = module.Bridge(request)
    initial = bridge.status("pty-tab-1")
    body = RECOVERY_MULTILINE if screen == "multiline" else RECOVERY_BODY
    # Create the post-text state, then (for stale) one competing input revision.
    pty.text = body
    pty.entry["input_revision"] += 1 + int(stale) + extra_input
    if stale:
        writes.append({"payload": {"key": "enter"}, "response": {
            "sent": False, "reason": "stale_staged_draft", "textWritten": False, "enterWritten": False}})
    result = dispatch_send.recover_dead_guard(bridge, module, "pty-tab-1", body, initial, "none", writes)
    return pty, result


@pytest.mark.parametrize("screen", ["wrapped", "multiline", "paste", "codex"])
def test_dead_guard_screen_enter_only_finishes(install_transport, screen):
    pty, result = recover_screen(screen)
    assert result["enter_sent"] is True and result["recovery"] == "enter_only"
    assert pty.submitted and pty.clear_count == 0
    assert [write.get("key") for write in pty.writes] == ["enter"]
    assert not any(write.get("text") for write in pty.writes)


@pytest.mark.parametrize("screen", ["wrapped", "multiline", "codex"])
@pytest.mark.parametrize("empty_screen", ["codex-empty", "codex-try", "codex-example"])
def test_dead_guard_screen_stale_compact_match_finishes(install_transport, screen, empty_screen):
    pty, result = recover_screen(screen, stale=True, empty_screen=empty_screen)
    assert result["enter_sent"] is True and result["recovery"] == "combined"
    assert pty.submitted and pty.clear_count == 1
    assert [write.get("key") for write in pty.writes] == ["ctrl-c", None]
    combined = pty.writes[-1]
    assert combined["enter"] is True
    assert combined["text"] == (RECOVERY_MULTILINE if screen == "multiline" else RECOVERY_BODY)


@pytest.mark.parametrize("stale", [False, True])
def test_dead_guard_codex_0165_status_row_is_not_part_of_the_draft(install_transport, stale):
    pty, result = recover_screen("codex-0165", stale=stale, empty_screen="codex-0165")
    assert result["enter_sent"] is True
    assert result["recovery"] == ("combined" if stale else "enter_only")
    assert pty.submitted and pty.clear_count == int(stale)
    assert [write.get("key") for write in pty.writes] == (["ctrl-c", None] if stale else ["enter"])
    if stale:
        assert pty.writes[-1]["enter"] is True and pty.writes[-1]["text"] == RECOVERY_BODY


def test_dead_guard_screen_stale_paste_stops_without_writing(install_transport):
    pty, result = recover_screen("paste", stale=True)
    assert result["enter_sent"] is False and result["recovery"] == "stopped"
    assert not pty.submitted and pty.clear_count == 0 and pty.writes == []


@pytest.mark.parametrize("screen", ["foreign", "duplicate", "two-pastes"])
@pytest.mark.parametrize("stale", [False, True])
def test_dead_guard_screen_ambiguous_input_stops_without_writing(install_transport, screen, stale):
    pty, result = recover_screen(screen, stale=stale)
    assert result["enter_sent"] is False and result["recovery"] == "stopped"
    assert not pty.submitted and pty.clear_count == 0 and pty.writes == []


def test_dead_guard_screen_changed_revision_stops_without_writing(install_transport):
    pty, result = recover_screen("paste", extra_input=1)
    assert result["enter_sent"] is False and result["recovery"] == "stopped"
    assert pty.clear_count == 0 and pty.writes == []


@pytest.mark.parametrize("hint", ["", 'Try "a sample task"', "Ask Codex to do anything"])
def test_dead_guard_screen_codex_empty_input_excludes_footer(install_transport, hint):
    module = dispatch_send.load_bridge()
    lines = ["\u203a " + hint, "", "? for shortcuts", "sample-model \u00b7 100% context left"]
    assert dispatch_send.recovery_input_body(module, lines) == ""
    assert dispatch_send.recovery_input_empty(module, lines) is True
