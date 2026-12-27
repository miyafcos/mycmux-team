import copy
import importlib.util
import json
from pathlib import Path
import pytest
import dispatch_guard as dg
import dispatch_ledger as ledger
import dispatch_send
import dispatch_watch
from dispatch_status import Activity
from guard_actions import (Actions, observe_delivery, register_pending, pending_by_session,
                           resolve_pending, json_rows)
from guard_classify import Observation, classify, current_input_line

class FakeBridge:
    def __init__(self, lines=None):
        self.lines = lines or [">"]
        self.writes = []
        self.tabs = [{"session_id": "s", "agent_kind": "claude"}]
        self.state = {"session_id": "s", "input_revision": 2, "view": {
            "session_id": "s", "session_epoch": 10, "session_revision": 20,
            "lifecycle": "alive", "health": "fresh", "activity": "idle",
            "attention": {"kind": "input", "attention_id": "a"}}}
        self.mutate_on_status = None
        self.submit = False

    def list_tabs(self):
        return {"sessions": self.tabs}
    def status(self, session):
        if self.mutate_on_status:
            self.mutate_on_status(self)
        return copy.deepcopy(self.state)
    def read(self, session, lines=40):
        return {"lines": self.lines}
    def request(self, command, args):
        assert command == "pane.send_text"
        assert args["expectedSessionEpoch"] == self.state["view"]["session_epoch"]
        assert args["expectedSessionRevision"] == self.state["view"]["session_revision"]
        assert args["expectedAttentionId"] == self.state["view"]["attention"]["attention_id"]
        assert args["expectedInputRevision"] == self.state["input_revision"]
        assert args["enter"] is False
        self.writes.append(args)
        self.state["input_revision"] += 1
        if self.submit:
            self.lines = [">"]
            self.state["view"]["session_revision"] += 1
            self.state["view"]["activity"] = "streaming"
        return {"ok": True, "confirmed": True}

def setup(tmp_path, bridge, now=lambda: 1000, scope="all"):
    path = tmp_path / "ledger.jsonl"
    ledger.append_record(path, {"slug": "260908-test", "status": "open", "tab_session_id": "s",
                               "cwd": str(tmp_path), "dir": str(tmp_path)})
    alerts = []
    actions = Actions(bridge, root=tmp_path, ledger_path=path, input_scope=scope,
                      alert=lambda c: alerts.append(c) or {"enqueue_exit": 0}, now=now)
    guard = dg.Guard(bridge, root=tmp_path, ledger_path=path, actions=actions, now=now, asks=lambda: set())
    return guard, actions, path, alerts

def test_union_of_manual_tabs_and_active_ledger(tmp_path):
    bridge = FakeBridge()
    bridge.tabs += [{"session_id": "manual", "agent_kind": "codex"},
                    {"session_id": "shell", "agent_kind": "shell"}]
    guard, _, _, _ = setup(tmp_path, bridge)
    assert set(guard.cycle()["targets"]) == {"s", "manual"}

def test_cycle_defers_slow_child_sends_and_rotates_after_a_single_tab_check(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(dg.time, "monotonic", lambda: clock[0])
    bridge = FakeBridge()
    guard, actions, path, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    monkeypatch.setattr(dg.dispatch_status, "dispatch_activity", lambda *a, **kw: Activity("UNKNOWN"))
    monkeypatch.setattr(dg, "transcript_path", lambda *a: None)
    for index in range(1, 45):
        sid = f"s{index:02d}"
        bridge.tabs.append({"session_id": sid, "agent_kind": "claude"})
        ledger.append_record(path, {"slug": f"260908-child-{index}", "status": "open",
                                   "tab_session_id": sid})
    saved = {"counters": {"idle_no_done": 1}, "session_epoch": 10,
             "terminal": {"cls": "login_required", "action": "block", "at": 997}}
    guard.state["targets"]["s02"] = copy.deepcopy(saved)
    sent = []

    def slow_send(sid, verdict, obs, child):
        assert obs.is_dispatch_child and child.tab_session_id == sid
        sent.append(sid)
        clock[0] += 10
        return {"action": "nudge"}

    monkeypatch.setattr(dg, "classify", lambda obs: dg.Verdict("idle_no_done", "nudge", "", [], {}))
    monkeypatch.setattr(actions, "execute", slow_send)
    state = guard.cycle()
    assert sent == ["s", "s01"]
    assert state["cycle_duration_sec"] <= 30 and state["cycle_epoch"] == clock[0]
    assert state["targets"]["s02"] == saved
    guard.dry_run = True
    guard.cycle(session="s44")
    guard.dry_run = False
    for _ in range(22):
        before = clock[0]
        guard.cycle()
        assert clock[0] - before <= 30
    assert sent[:45] == [tab["session_id"] for tab in bridge.tabs]


def test_slow_read_defers_the_send_without_using_an_attempt(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(dg.time, "monotonic", lambda: clock[0])
    bridge = FakeBridge()
    guard, actions, _, _ = setup(tmp_path, bridge)
    sent = []
    monkeypatch.setattr(dg, "classify", lambda obs: dg.Verdict("idle_no_done", "nudge", "", [], {}))
    monkeypatch.setattr(actions, "execute", lambda sid, *args: sent.append(sid) or {})
    def slow_read(_):
        clock[0] += 21
    bridge.mutate_on_status = slow_read
    assert "s" not in guard.cycle()["targets"]
    assert not sent
    bridge.mutate_on_status = None
    assert guard.cycle()["targets"]["s"]["counters"]["idle_no_done"] == 1
    assert sent == ["s"]


def test_slow_first_tab_cannot_keep_the_other_tabs_from_running(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(dg.time, "monotonic", lambda: clock[0])
    bridge = FakeBridge()
    bridge.tabs.append({"session_id": "t", "agent_kind": "codex"})
    guard, actions, _, _ = setup(tmp_path, bridge)
    calls = []

    def read(session, lines):
        if session == "s":
            clock[0] += 21
        return {"lines": [">"]}

    bridge.read = read
    monkeypatch.setattr(dg, "classify", lambda obs: dg.Verdict("idle_no_done", "nudge", "", [], {}))
    monkeypatch.setattr(actions, "execute", lambda sid, *args: calls.append(sid) or {})
    for _ in range(3):
        guard.cycle()
    assert calls == ["t"]


def test_cycle_skips_the_ask_process_if_inventory_used_the_budget(tmp_path, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(dg.time, "monotonic", lambda: clock[0])
    bridge = FakeBridge()
    guard, _, _, _ = setup(tmp_path, bridge)
    def inventory():
        clock[0] += 27
        return {"sessions": bridge.tabs}
    bridge.list_tabs = inventory
    guard.asks = lambda: pytest.fail("the ask process could run for another ten seconds")
    assert guard.cycle()["cycle_duration_sec"] <= 30


def test_absent_tab_two_cycles_lost_and_not_closed(tmp_path):
    bridge = FakeBridge()
    bridge.tabs = []
    guard, _, path, alerts = setup(tmp_path, bridge)
    guard.cycle()
    dispatch = ledger.load_dispatches(path)[0]
    assert dispatch.status == "lost" and not dispatch.closed
    assert len(alerts) == 0 and not bridge.writes
    assert "s" not in guard.cycle()["targets"]

def test_inventory_failure_not_mistaken_for_missing_tab(tmp_path):
    bridge = FakeBridge()
    guard, _, path, _ = setup(tmp_path, bridge)
    bridge.list_tabs = lambda: (_ for _ in ()).throw(RuntimeError("offline"))
    with pytest.raises(RuntimeError):
        guard.cycle()
    assert ledger.load_dispatches(path)[0].status == "open"

def test_login_block_and_alert_dedup_persist_restart(tmp_path):
    bridge = FakeBridge(["Not logged in", "/login"])
    guard, actions, path, alerts = setup(tmp_path, bridge)
    guard.cycle()
    guard.cycle()
    assert ledger.load_dispatches(path)[0].status == "blocked"
    assert len(alerts) == 1 and not bridge.writes
    guard = dg.Guard(bridge, root=tmp_path, ledger_path=path, actions=actions,
                     now=lambda: 1001, asks=lambda: set())
    guard.cycle()
    assert len(alerts) == 1

def test_startup_keys_have_four_expectations_and_retry_cap(tmp_path):
    bridge = FakeBridge(["2 new MCP servers found", "Select any you wish to enable.", "Enable selected"])
    guard, _, _, alerts = setup(tmp_path, bridge)
    for _ in range(4):
        guard.cycle()
    assert [r["key"] for r in bridge.writes] == ["enter"] * 3
    assert len(alerts) == 1

def test_acceptance_scope_suppresses_noncanary_input(tmp_path):
    bridge = FakeBridge(["2 new MCP servers found", "Select any you wish to enable.", "Enable selected"])
    guard, _, path, _ = setup(tmp_path, bridge, scope="canary")
    guard.cycle()
    assert not bridge.writes
    ledger.update_record(path, slug="260908-test", tab_session_id="s", guard_canary=True)
    guard.cycle()
    assert len(bridge.writes) == 1

def test_manual_ask_never_becomes_child_from_audit(tmp_path):
    """A manual tab leaves no trace in the ledger at all.

    This used to be satisfied by writing a YYMMDD-guard-manual row with
    status fallback-inline. That row was itself the problem: 6,829 of 7,687
    ledger rows on 2026-09-09 were these, and because ask-inject.py and
    dispatch-child-guard.py read "is this a dispatch child" as the last status
    seen for a pane session id, such a row could mask a live child. The guard
    trail belongs in guard.log.
    """
    bridge = FakeBridge(["Not logged in"])
    guard, actions, path, _ = setup(tmp_path, bridge)
    bridge.tabs = [{"session_id": "manual", "agent_kind": "claude"}]
    before = len(ledger.load_dispatches(path))
    guard.cycle()
    assert not [d for d in ledger.load_dispatches(path) if d.tab_session_id == "manual"]
    assert len(ledger.load_dispatches(path)) == before
    assert any(row.get("session_id") == "manual"
               for row in list(json_rows(tmp_path / "guard.log")))
    guard.cycle()
    assert guard.state["targets"]["manual"]["slug"] is None

def test_unowned_input_and_revision_interference_no_write(tmp_path):
    bridge = FakeBridge(["> hello"])
    guard, _, _, _ = setup(tmp_path, bridge)
    guard.cycle()
    guard.state["targets"]["s"]["idle_since"] = 0
    register_pending("s", "hello", root=tmp_path, input_revision_after=1, session_epoch=10)
    guard.cycle()
    assert not bridge.writes
    assert guard.state["targets"]["s"]["verdict"]["cls"] == "human_draft"

def test_machine_draft_single_enter_and_durable_resolution(tmp_path):
    clock = [1000]
    bridge = FakeBridge(["> hello"])
    bridge.submit = True
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    register_pending("s", "hello", root=tmp_path, input_revision_after=2, session_epoch=10)
    guard.cycle()
    clock[0] += 61
    guard.cycle()
    assert len(bridge.writes) == 1 and bridge.writes[0]["key"] == "enter"
    assert pending_by_session(tmp_path) == {}
    guard.cycle()
    assert len(bridge.writes) == 1

def test_stale_action_screen_refuses_before_write(tmp_path):
    bridge = FakeBridge(["> machine"])
    guard, actions, path, _ = setup(tmp_path, bridge)
    obs = Observation(screen_lines=list(bridge.lines), state_view={**bridge.state["view"], "input_revision": 2})
    actions.expected_observation = obs
    actions.session = "s"
    bridge.lines = ["> changed by person"]
    with pytest.raises(RuntimeError):
        actions.press_key("s", "enter")
    assert not bridge.writes

def test_delivery_needs_empty_input_plus_state_or_transcript():
    bridge = FakeBridge([">"])
    before = copy.deepcopy(bridge.state)
    assert not observe_delivery(bridge, "s", before, timeout=0)["delivered_confirmed"]
    assert observe_delivery(bridge, "s", before, timeout=0,
        transcript_mtime=lambda: 20, before_mtime=10)["delivered_confirmed"]
    bridge.state["view"]["session_revision"] += 1
    assert observe_delivery(bridge, "s", before, timeout=0)["delivered_confirmed"]
    bridge.lines = ["> human draft"]
    assert not observe_delivery(bridge, "s", before, timeout=0)["delivered_confirmed"]
    bridge.lines = ["Working"]
    assert not observe_delivery(bridge, "s", before, timeout=0)["delivered_confirmed"]

def test_changed_epoch_never_confirms_delivery():
    bridge = FakeBridge()
    before = copy.deepcopy(bridge.state)
    bridge.state["view"]["session_epoch"] += 1
    assert not observe_delivery(bridge, "s", before, timeout=0)["delivered_confirmed"]

def test_pending_resolution_does_not_remove_newer_send(tmp_path):
    one = register_pending("s", "one", root=tmp_path)
    two = register_pending("s", "two", root=tmp_path)
    resolve_pending(tmp_path, one, "late_old_result")
    assert pending_by_session(tmp_path)["s"]["id"] == two["id"]

def test_singleton_and_stale_pid(tmp_path):
    lock = dg.Singleton(tmp_path)
    assert lock.acquire()
    other = dg.Singleton(tmp_path)
    try:
        assert dg.held(tmp_path)
        assert not other.acquire()
        assert dg.doctor(tmp_path)["alive"]
    finally:
        lock.close()
    assert not dg.held(tmp_path)
    assert not dg.doctor(tmp_path)["alive"]
    assert other.acquire()
    other.close()

def test_ledger_lost_and_blocked_vocabulary_and_send_refusal(tmp_path):
    assert ledger.CLOSED_STATUSES == {"closed", "done-verified-closed", "abandoned", "fallback-inline"}
    assert "blocked" in ledger.ACTIVE_STATUSES and "lost" in ledger.INACTIVE_STATUSES
    path = tmp_path / "ledger.jsonl"
    ledger.append_record(path, {"slug": "260908-test", "status": "lost", "tab_session_id": "s"})
    with pytest.raises(RuntimeError):
        dispatch_send.resolve_session_id(path, "260908-test", None)
    assert dispatch_watch.select_dispatch(path, "260908-test")[0] is None

@pytest.mark.parametrize("legacy,expected", [(False, "TIMEOUT"), (True, "STALL")])
def test_watcher_handoff_continues_to_timeout(tmp_path, monkeypatch, capsys, legacy, expected):
    path = tmp_path / "ledger.jsonl"
    ledger.append_record(path, {"slug": "260908-test", "status": "open", "tab_session_id": "s",
                               "cwd": str(tmp_path), "dir": str(tmp_path)})
    (tmp_path / "spec.md").write_text("# test", encoding="utf-8")
    monkeypatch.setenv("DISPATCH_LEDGER", str(path))
    ticks = iter([0, 1, 2, 601, 602])
    monkeypatch.setattr(dispatch_watch.time, "monotonic", lambda: next(ticks))
    monkeypatch.setattr(dispatch_watch.time, "sleep", lambda s: None)
    monkeypatch.setattr(dispatch_watch, "dispatch_activity", lambda *a, **kw: Activity("STALL", "x", 60))
    calls = []
    monkeypatch.setattr(dispatch_watch, "ensure_guard", lambda: calls.append(1))
    args = ["--slug", "260908-test", "--timeout-min", "10"] + (["--legacy-stall-exit"] if legacy else [])
    assert dispatch_watch.main(args) == 2
    assert expected in capsys.readouterr().out
    assert calls == ([] if legacy else [1])
    events = [r["event"] for r in json_rows(path) if "event" in r]
    assert events.count("stall-handed-to-guard") == (0 if legacy else 1)


def test_seen_alive_disappearance_alerts_after_two_missing_cycles(tmp_path):
    bridge = FakeBridge()
    guard, _, path, alerts = setup(tmp_path, bridge)
    guard.cycle()
    bridge.tabs = []
    guard.cycle()
    assert ledger.load_dispatches(path)[0].status == "open"
    guard.cycle()
    assert ledger.load_dispatches(path)[0].status == "lost"
    assert len(alerts) == 1
    assert "s" in guard.state["initial_alive_sessions"]

def test_reconcile_seventy_one_rows_is_silent(tmp_path):
    bridge = FakeBridge()
    bridge.tabs = []
    guard, _, path, alerts = setup(tmp_path, bridge)
    for i in range(70):
        ledger.append_record(path, {"slug": "260908-old-" + str(i), "status": "open",
                                  "tab_session_id": "old-" + str(i)})
    state = guard.cycle()
    assert all(d.status == "lost" for d in ledger.load_dispatches(path))
    assert not alerts and state["alerts"]["cards"] == 0
    assert not list(json_rows(tmp_path / "escalations.jsonl"))

def test_batch_many_events_exactly_one_card_and_thirty_minute_dedup(tmp_path):
    bridge = FakeBridge(["Not logged in"])
    bridge.tabs = [{"session_id": "s" + str(i), "agent_kind": "claude"} for i in range(5)]
    guard, _, _, alerts = setup(tmp_path, bridge)
    state = guard.cycle()
    assert len(alerts) == 1 and state["alerts"]["cards"] == 1
    assert state["alerts"]["events"] == 5
    assert "login_required" in alerts[0]["question"] and "manual-s0" in alerts[0]["question"]
    assert "guard/escalations.jsonl" in alerts[0]["detail"]
    assert len(alerts[0]["detail"].splitlines()) <= 3
    guard.cycle()
    assert len(alerts) == 1

def test_dry_run_is_record_only_even_for_missing_or_login(tmp_path):
    bridge = FakeBridge(["Not logged in"])
    guard, _, path, alerts = setup(tmp_path, bridge)
    guard.dry_run = True
    before = path.read_bytes()
    state = guard.cycle()
    assert not bridge.writes and not alerts and path.read_bytes() == before
    assert state["alerts"]["cards"] == 0
    bridge.tabs = []
    guard.cycle()
    guard.cycle()
    assert path.read_bytes() == before

def test_readable_lock_and_stale_heartbeat_takeover(tmp_path):
    import time
    from guard_actions import atomic_json
    lock = dg.Singleton(tmp_path)
    assert lock.acquire()
    metadata = json.loads((tmp_path / "guard.lock").read_text(encoding="utf-8"))
    assert metadata["pid"] > 0 and metadata["started_at"]
    atomic_json(tmp_path / "state.json", {"lease_token": metadata["token"],
                                        "cycle_epoch": time.time() - 31})
    assert not dg.held(tmp_path)
    replacement = dg.Singleton(tmp_path)
    try:
        assert replacement.acquire()
        assert not lock.owns()
    finally:
        lock.close()
        replacement.close()

def test_decode_transcript_path_before_canary_comparison():
    from dispatch_canary import first_user
    assert first_user([{"type": "user", "message": {"content": "Read C:\\\\foo\\\\spec.md"}}],
                      "C:\\\\foo\\\\spec.md")
    assert first_user([{"type": "user", "message": {"content": [{"type": "text",
                       "text": "Read C:/foo/spec.md"}]}}], "C:/foo/spec.md")

def test_transcript_end_turn_then_new_user_clears_idle_evidence(tmp_path):
    from dispatch_guard import transcript_observation
    path = tmp_path / "child.jsonl"
    path.write_text(json.dumps({"type": "assistant", "message": {"stop_reason": "end_turn"}}) + "\n",
                    encoding="utf-8")
    assert transcript_observation(path)[1]
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps({"type": "user", "message": {"content": "next turn"}}) + "\n")
    assert not transcript_observation(path)[1]


def test_corrupted_claude_draft_clears_and_bracket_pastes_with_four_guards(tmp_path, monkeypatch):
    import guard_actions
    monkeypatch.setattr(guard_actions.time, "sleep", lambda s: None)
    bridge = FakeBridge(["> hello[13;2u world"])
    original = bridge.request
    def request(command, args):
        result = original(command, args)
        if args.get("text") == "\x15":
            bridge.lines = [">"]
        elif args.get("text", "").startswith("\x1b[200~"):
            bridge.lines = ["> hello world"]
        elif args.get("key") == "enter":
            bridge.lines = [">"]
            bridge.state["view"]["session_revision"] += 1
        return result
    bridge.request = request
    clock = [1000]
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    register_pending("s", "hello world", root=tmp_path, input_revision_after=2, session_epoch=10)
    guard.cycle()
    clock[0] += 61
    guard.cycle()
    assert [r.get("text") for r in bridge.writes] == ["\x15", "\x1b[200~hello world\x1b[201~", ""]
    assert bridge.writes[-1]["key"] == "enter"
    assert not pending_by_session(tmp_path)


def test_guard_stops_retrying_a_refused_pending_enter(tmp_path):
    reason = "target_changed"
    bridge = FakeBridge(["> hello"])
    clock = [1000]
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])

    def request(command, args):
        assert command == "pane.send_text" and args["key"] == "enter"
        assert args["expectedAgentSessionId"] == "child"
        bridge.writes.append(args)
        return {"sent": False, "reason": reason, "textWritten": False, "enterWritten": False}

    bridge.request = request
    register_pending("s", "hello", root=tmp_path, input_revision_after=2, session_epoch=10,
                     expected_conversation="child")
    guard.cycle()
    clock[0] += 61
    outcome = guard.cycle()["targets"]["s"]["result"]
    assert reason in outcome["error"]
    clock[0] += 61
    guard.cycle()
    assert len(bridge.writes) == 1 and not pending_by_session(tmp_path)
    assert bridge.lines == ["> hello"] and bridge.state["input_revision"] == 2


@pytest.mark.parametrize("reason, conversation", [
    ("target_changed", None), ("still_pasting", None), ("still_pasting", "child"),
])
def test_guard_rechecks_a_refused_draft_before_retrying_only_enter(tmp_path, reason, conversation):
    bridge = FakeBridge(["> hello"])
    clock = [1000]
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    original = bridge.request

    def request(command, args):
        if not bridge.writes:
            assert command == "pane.send_text"
            bridge.writes.append(args)
            return {"sent": False, "reason": reason, "textWritten": False, "enterWritten": False}
        return original(command, args)

    bridge.request = request
    pending = register_pending("s", "hello", root=tmp_path, input_revision_after=2, session_epoch=10,
                               expected_conversation=conversation)
    guard.cycle()
    clock[0] += 61
    assert reason in guard.cycle()["targets"]["s"]["result"]["error"]
    assert pending_by_session(tmp_path)["s"] == pending
    assert len(bridge.writes) == 1 and bridge.state["input_revision"] == 2
    bridge.submit = True
    clock[0] += 61
    assert guard.cycle()["targets"]["s"]["result"]["delivered_confirmed"]
    assert len(bridge.writes) == 2 and not pending_by_session(tmp_path)
    for write in bridge.writes:
        assert write["key"] == "enter" and not write["text"]
        assert write["expectedInputRevision"] == 2 and write["expectedSessionEpoch"] == 10
        if conversation is None:
            assert "expectedAgentSessionId" not in write
        else:
            assert write["expectedAgentSessionId"] == conversation


@pytest.mark.parametrize("conversation", [None, "child"])
@pytest.mark.parametrize("agent", ["claude", "codex", "grok"])
def test_corrupted_draft_timeout_keeps_the_repasted_revision_for_next_cycle(tmp_path, monkeypatch, agent, conversation):
    from types import SimpleNamespace
    import guard_actions

    clock = [1000.0]
    def advance(seconds):
        clock[0] += seconds
    def now():
        return clock[0]

    monkeypatch.setattr(dg.time, "monotonic", now)
    monkeypatch.setattr(guard_actions, "time", SimpleNamespace(monotonic=now, time=now, sleep=advance))
    monkeypatch.setattr(dg, "transcript_path", lambda *args: None)
    monkeypatch.setattr(dg.dispatch_status, "dispatch_activity", lambda *a, **kw: Activity("UNKNOWN"))
    bridge = FakeBridge(["> hello[13;2u world"])
    bridge.tabs[0]["agent_kind"] = agent
    bridge.state["view"]["attention"] = {"kind": "none", "attention_id": None}
    guard, actions, _, _ = setup(tmp_path, bridge, now=now)
    original = bridge.request

    def request(command, args):
        if command == "pane.list_all":
            return {"panes": [dict(id="p", workspaceId="w", tabs=[
                dict(id="tab", type="terminal", sessionId="s", agentKind=agent)])]}
        if command == "session.state_view":
            return {"sessions": [bridge.status("s")]}
        if command == "pane.read":
            return {"sessionId": "s", "lines": bridge.lines}
        result = original(command, args)
        if args.get("text") == "\x15":
            bridge.lines = [">"]
        elif args.get("key") == "enter":
            bridge.lines = [">"]
            bridge.state["view"]["session_revision"] += 1
        else:
            if agent == "claude":
                clock[0] = actions.deadline
            return {"queuedBytes": len(args["text"]), "unverified": True}
        return result

    def check_deadline(_bridge):
        if actions.send_deadline is not None and now() >= actions.deadline:
            raise TimeoutError("Read after paste expired")

    bridge.request = request
    bridge.mutate_on_status = check_deadline
    initial = register_pending("s", "hello world", root=tmp_path, input_revision_after=2, session_epoch=10,
                               expected_conversation=conversation)
    advance(61)
    outcome = guard.cycle()["targets"]["s"]["result"]
    assert now() == pytest.approx(1071)
    paste = "\x1b[200~hello world\x1b[201~" if agent == "claude" else "hello world"
    assert [write["text"] for write in bridge.writes] == ["\x15", paste]
    pending = pending_by_session(tmp_path)["s"]
    assert pending["input_revision_after"] == bridge.state["input_revision"] == 4
    if agent == "claude":
        assert "TimeoutError" in outcome["error"]
        assert pending["id"] == initial["id"]
    else:
        assert outcome["write"]["guard_pending"]
        assert pending["id"] != initial["id"]

    bridge.lines = ["> hello world"]
    advance(61)
    assert guard.cycle()["targets"]["s"]["result"]["delivered_confirmed"]
    assert len(bridge.writes) == 3 and bridge.writes[-1]["key"] == "enter"
    if conversation is None:
        assert "expected_conversation" not in pending
        assert all("expectedAgentSessionId" not in write for write in bridge.writes)
    else:
        assert pending["expected_conversation"] == conversation
        assert all(write["expectedAgentSessionId"] == conversation for write in bridge.writes)
    assert not pending_by_session(tmp_path)

def test_corrupt_draft_human_interference_after_clear_never_repasted(tmp_path, monkeypatch):
    import guard_actions
    monkeypatch.setattr(guard_actions.time, "sleep", lambda s: None)
    bridge = FakeBridge(["> hello[13;2u world"])
    original = bridge.request
    def request(command, args):
        result = original(command, args)
        bridge.state["input_revision"] += 1
        bridge.lines = ["> human"]
        return result
    bridge.request = request
    clock = [1000]
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    register_pending("s", "hello world", root=tmp_path, input_revision_after=2, session_epoch=10)
    guard.cycle()
    clock[0] += 61
    guard.cycle()
    assert len(bridge.writes) == 1 and bridge.writes[0]["text"] == "\x15"
    assert pending_by_session(tmp_path)["s"]["input_revision_after"] == 3


@pytest.mark.parametrize("reply", [
    {"ok": True, "confirmed": True},
    {"ok": False, "textWritten": False, "enterWritten": True},
])
def test_pending_enter_does_not_claim_a_later_human_edit(tmp_path, monkeypatch, reply):
    clock = [1000.0]
    monkeypatch.setattr(dg.time, "monotonic", lambda: clock[0])
    def advance(seconds):
        clock[0] += seconds
    monkeypatch.setattr(dg.time, "sleep", advance)
    bridge = FakeBridge(["> hello"])
    original = bridge.request
    def request(command, args):
        original(command, args)
        bridge.state["input_revision"] += 1
        bridge.lines = ["> hello from a person"]
        return reply
    bridge.request = request
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    register_pending("s", "hello", root=tmp_path, input_revision_after=2, session_epoch=10)
    guard.cycle()
    clock[0] += 61
    guard.cycle()
    assert pending_by_session(tmp_path)["s"]["input_revision_after"] == 3
    assert bridge.state["input_revision"] == 4
    assert guard.cycle()["targets"]["s"]["verdict"]["cls"] == "human_draft"
    assert len(bridge.writes) == 1


def test_running_guard_refreshes_its_lease_before_a_slow_inventory(tmp_path, monkeypatch):
    from types import SimpleNamespace
    clock = [1000.0]
    calls = []

    def advance(seconds):
        clock[0] += seconds

    def request(command, args, deadline):
        calls.append(clock[0])
        assert deadline == clock[0] + 29
        assert len(calls) <= 2
        if len(calls) == 2:
            advance(20)
            assert dg.held(tmp_path)
            state = dg.read_json(tmp_path / "state.json")
            dg.atomic_json(tmp_path / "state.json", dict(state, stop_requested=True))
        return {"sessions": []}

    guard = dg.Guard
    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path))
    monkeypatch.setenv("DISPATCH_LEDGER", str(tmp_path / "ledger.jsonl"))
    monkeypatch.setattr(dg, "time", SimpleNamespace(monotonic=lambda: clock[0], time=lambda: clock[0], sleep=advance))
    monkeypatch.setattr(dg, "Guard", lambda *a, **kw: guard(*a, now=lambda: clock[0], **kw))
    monkeypatch.setattr(dg, "process_alive", lambda pid: True)
    monkeypatch.setattr(dg, "load_agent_cli", lambda: SimpleNamespace(send_request_until=request))
    monkeypatch.setattr(dg, "load_bridge", lambda: SimpleNamespace(
        Bridge=lambda req: SimpleNamespace(list_tabs=lambda: req("pane.list_all", {}))))
    assert dg.main(["run", "--dry-run"]) == 0
    assert calls == [1000, 1015]


@pytest.mark.parametrize("command", ["ensure", "run", "once"])
def test_guard_skips_start_commands_only_with_a_local_disabled_file(tmp_path, monkeypatch, capsys, command):
    calls = []
    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path))
    monkeypatch.setattr(dg, "held", lambda _: False)
    monkeypatch.setattr(dg, "ensure", lambda **kw: calls.append("ensure") or {"alive": True})
    monkeypatch.setattr(dg, "run", lambda args: calls.append(args.command) or 0)

    assert dg.main([command]) == 0
    assert calls == [command]
    capsys.readouterr()
    flag = tmp_path / "DISABLED"
    flag.touch()
    assert dg.main([command]) == 0
    assert calls == [command]
    assert json.loads(capsys.readouterr().out) == {"disabled": True, "command": command, "flag": str(flag)}


@pytest.mark.parametrize("disabled", [False, True])
def test_preflight_uses_the_same_guard_startup_check(tmp_path, monkeypatch, disabled):
    from types import SimpleNamespace
    import dispatch_preflight

    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path))
    if disabled:
        (tmp_path / "DISABLED").touch()
    requested, started = [], []

    def launch(argv, **kwargs):
        requested.append(argv[4])
        assert dg.main(argv[4:]) == 0
        return SimpleNamespace(poll=lambda: 0)

    monkeypatch.setattr(dispatch_preflight, "prepare_project", lambda *_: None)
    monkeypatch.setattr(dg.subprocess, "Popen", launch)
    monkeypatch.setattr(dg, "run", lambda args: started.append(args.command) or 0)
    dispatch_preflight.preflight(str(tmp_path), home=tmp_path, doctor_fn=lambda: (0, ""))
    assert requested == ["run"]
    assert started == ([] if disabled else ["run"])


def test_guard_disabled_file_still_allows_inspection_and_stop(tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path))
    (tmp_path / "DISABLED").touch()
    assert dg.main(["doctor"]) == 0
    assert json.loads(capsys.readouterr().out)["alive"] is False
    assert dg.main(["stop"]) == 0
    assert json.loads(capsys.readouterr().out)["stop_requested"] is True
    assert dg.read_json(tmp_path / "state.json")["stop_requested"] is True


@pytest.mark.parametrize("name", ["SKILL.md", "references/dispatch-guide.md"])
def test_dispatch_instructions_describe_the_local_guard_startup_switch(name):
    text = (Path(__file__).resolve().parents[2] / name).read_text(encoding="utf-8")
    section = text.split("## 監視 (dispatch_guard.py)", 1)[1].split("\n## ", 1)[0]
    assert "から停止中" not in section
    assert "~/.claude/dispatch/guard/DISABLED" in section and "DISPATCH_GUARD_DIR" in section
    assert "起動前" in section and "がない PC" in section and "がある PC" in section
    assert all(word in section for word in ("ensure", "run", "once", "doctor", "stop"))


def test_once_dry_run_never_sends(tmp_path, monkeypatch, capsys):
    from types import SimpleNamespace
    bridge = FakeBridge(["2 new MCP servers found", "Select any you wish to enable.", "Enable selected"])
    _, _, path, _ = setup(tmp_path, bridge)
    monkeypatch.setenv("DISPATCH_GUARD_DIR", str(tmp_path))
    monkeypatch.setenv("DISPATCH_LEDGER", str(path))
    monkeypatch.setattr(dg, "load_agent_cli", lambda: SimpleNamespace(send_request=bridge.request))
    monkeypatch.setattr(dg, "load_bridge", lambda: SimpleNamespace(Bridge=lambda req: bridge))
    assert dg.main(["once", "--session", "s", "--dry-run"]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["dry_run"] and result["alerts"]["cards"] == 0
    assert not bridge.writes

def test_dead_pty_is_classified_even_when_strict_status_is_unavailable(tmp_path):
    bridge = FakeBridge()
    bridge.tabs[0]["lifecycle"] = "exited"
    bridge.status = lambda sid: (_ for _ in ()).throw(RuntimeError("input revision unavailable"))
    guard, _, path, alerts = setup(tmp_path, bridge)
    state = guard.cycle()
    assert state["targets"]["s"]["verdict"]["cls"] == "pty_dead"
    assert ledger.load_dispatches(path)[0].status == "lost"
    assert len(alerts) == 1

@pytest.mark.parametrize("cls,lines", [
    ("login_required", ["Not logged in"]),
    ("tab_gone", None),
])
def test_guard_cards_satisfy_the_real_ops_entry_gate(tmp_path, cls, lines):
    """Bind the card the guard actually builds to the validator that judges it.

    The two lived apart until 2026-09-09: the guard's question carried a 句点 and
    ops_common rejected every one of them on question_sentences, silently, 51
    times. Import the real validator rather than restating its rules here, so a
    change on either side fails this test instead of the delivery path.
    """
    ops_path = Path.home() / ".claude" / "ops" / "ops_common.py"
    if not ops_path.is_file():
        pytest.skip("ops_common.py is not installed; the real ops entry gate requires it")
    spec = importlib.util.spec_from_file_location("ops_common", ops_path)
    ops = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(ops)

    captured = []
    bridge = FakeBridge(lines) if lines else FakeBridge()
    if lines is None:
        bridge.tabs[0]["lifecycle"] = "exited"
        bridge.status = lambda sid: (_ for _ in ()).throw(RuntimeError("unavailable"))
    guard, actions, _, _ = setup(tmp_path, bridge)
    actions.alert = lambda card: captured.append(card) or {"enqueue_exit": 0}
    guard.cycle()

    assert captured, "the guard raised no card for " + cls
    for card in captured:
        ops.validate_ask_card(
            card["question"], card["detail"], card["options"],
            card["recommendation_reason"], card["blocking_reason"],
            card["decision_class"])

def test_append_only_files_have_a_ceiling(tmp_path):
    """No file this skill writes may grow without bound."""
    from guard_actions import MAX_LOG_BYTES, append_json, rotate_if_large
    log = tmp_path / "guard.log"
    log.write_bytes(b"x" * MAX_LOG_BYTES)
    append_json(log, {"event": "guard:cycle"})
    assert log.stat().st_size < MAX_LOG_BYTES
    assert (tmp_path / "guard.log.1").stat().st_size == MAX_LOG_BYTES
    # Below the ceiling nothing is moved.
    rotate_if_large(log)
    assert len(list(json_rows(log))) == 1

def test_guard_alert_timeout_uses_the_rest_of_the_cycle_and_keeps_the_card(tmp_path, monkeypatch):
    import guard_actions
    current = [100.0]
    monkeypatch.setattr(guard_actions.time, "monotonic", lambda: current[0])
    _, actions, _, _ = setup(tmp_path, FakeBridge())
    actions.cycle_deadline = 102.0
    actions.alert = None
    actions.escalate("s", "login_required", "Check login")

    def run(command, **kwargs):
        assert kwargs["timeout"] == 2
        current[0] += kwargs["timeout"]
        raise guard_actions.subprocess.TimeoutExpired(command, kwargs["timeout"])

    monkeypatch.setattr(guard_actions.subprocess, "run", run)
    result = actions.flush_escalations()
    assert not result["result"]["toast"] and current[0] == 102
    assert len(list(json_rows(tmp_path / "undelivered.jsonl"))) == 1


def test_guard_asks_keep_their_own_waits(tmp_path, monkeypatch):
    _, actions, _, _ = setup(tmp_path, FakeBridge())
    actions.cycle_deadline = dg.time.monotonic() + 29
    seen = []
    monkeypatch.setattr(actions, "answer_verified_ask", lambda session: seen.append(actions.deadline) or {})
    actions.execute("s", dg.Verdict("ask_dialog", "answer_ask", ""), Observation())
    assert seen == [actions.cycle_deadline]


def test_rejected_escalation_is_spooled_instead_of_lost(tmp_path):
    """A card the ops entry gate refuses must stay visible.

    On 2026-09-08/09 the guard shelled out to ops_common enqueue, captured
    exit 2 into the audit trail, and moved on. 51 escalations vanished that way
    over 17 hours; nothing distinguished "never raised" from "raised and
    refused". The spool is what ask-inject reads to tell the two apart.
    """
    bridge = FakeBridge(["Not logged in"])
    guard, actions, _, alerts = setup(tmp_path, bridge)
    actions.alert = lambda card: alerts.append(card) or {
        "enqueue_exit": 2,
        "output": "ask validation failed [question_sentences]: ...",
    }
    guard.cycle()

    spooled = list(json_rows(tmp_path / "undelivered.jsonl"))
    assert len(spooled) == 1
    assert spooled[0]["cls"] == "login_required"
    assert spooled[0]["enqueue_exit"] == 2
    assert spooled[0]["card"]["question"]
    assert "question_sentences" in spooled[0]["output"]

def test_accepted_escalation_leaves_no_spool_row(tmp_path):
    bridge = FakeBridge(["Not logged in"])
    guard, _, _, alerts = setup(tmp_path, bridge)
    guard.cycle()
    assert len(alerts) == 1
    assert not (tmp_path / "undelivered.jsonl").exists()

def test_dead_pty_settles_and_does_not_re_act_on_the_next_cycle(tmp_path):
    """The whole point of the terminal gate: repeating a verdict must be free.

    Regression for 2026-09-09, when one dead-but-listed tab was re-judged every
    15 s for 4 h 21 min. mark_lost had already moved the ledger row, and
    Actions.escalate deduplicated the card, but audit() still wrote two rows per
    cycle -- 782 repeats for the worst single session. The old pty_dead test ran
    one cycle only, so nothing caught it.
    """
    bridge = FakeBridge()
    bridge.tabs[0]["lifecycle"] = "exited"
    bridge.status = lambda sid: (_ for _ in ()).throw(RuntimeError("input revision unavailable"))
    guard, _, path, alerts = setup(tmp_path, bridge)

    first = guard.cycle()
    assert first["targets"]["s"]["verdict"]["cls"] == "pty_dead"
    assert ledger.load_dispatches(path)[0].status == "lost"
    assert len(alerts) == 1
    rows_after_first = len(ledger.load_dispatches(path))
    log_after_first = len(list(json_rows(tmp_path / "guard.log")))

    second = guard.cycle()
    assert second["targets"]["s"]["verdict"]["cls"] == "pty_dead"
    assert second["targets"]["s"]["result"] == {"action": "mark_lost", "suppressed": "terminal"}
    assert len(alerts) == 1
    assert len(ledger.load_dispatches(path)) == rows_after_first
    # Only the per-cycle guard:cycle row may be added; no action / action-result pair.
    added = list(json_rows(tmp_path / "guard.log"))[log_after_first:]
    assert [row.get("event") for row in added] == ["guard:cycle"]

def test_terminal_gate_expires_so_a_still_stuck_tab_is_reported_again(tmp_path):
    """Settled is not silence forever: re-report on the documented 30 min cadence."""
    clock = {"t": 1000}
    bridge = FakeBridge()
    bridge.tabs[0]["lifecycle"] = "exited"
    bridge.status = lambda sid: (_ for _ in ()).throw(RuntimeError("input revision unavailable"))
    guard, _, _, alerts = setup(tmp_path, bridge, now=lambda: clock["t"])
    guard.cycle()
    assert len(alerts) == 1
    clock["t"] += dg.TERMINAL_TTL_SEC - 1
    guard.cycle()
    assert len(alerts) == 1
    clock["t"] += 2
    guard.cycle()
    assert len(alerts) == 2

def test_terminal_marker_is_dropped_when_the_session_epoch_changes(tmp_path):
    """A new epoch is a new life; the old verdict must not silence it."""
    bridge = FakeBridge(["Not logged in"])
    guard, _, _, alerts = setup(tmp_path, bridge)
    guard.cycle()
    assert guard.state["targets"]["s"]["verdict"]["cls"] == "login_required"
    assert len(alerts) == 1
    guard.cycle()
    assert len(alerts) == 1
    assert guard.state["targets"]["s"]["result"] == {"action": "block", "suppressed": "terminal"}
    bridge.state["view"]["session_epoch"] += 1
    third = guard.cycle()
    assert third["targets"]["s"]["result"] != {"action": "block", "suppressed": "terminal"}

def test_pending_delivery_confirms_exact_child_transcript_growth_when_state_does_not_change(tmp_path, monkeypatch):
    log = tmp_path / "child.jsonl"
    log.write_text("{}", encoding="utf-8")
    bridge = FakeBridge(["> hello"])
    original = bridge.request
    def request(command, args):
        result = original(command, args)
        bridge.lines = [">"]
        import os
        stat = log.stat()
        os.utime(log, (stat.st_atime, stat.st_mtime + 2))
        return result
    bridge.request = request
    monkeypatch.setattr(dg, "transcript_path", lambda *a, **kw: log)
    clock = [1000]
    guard, _, _, _ = setup(tmp_path, bridge, now=lambda: clock[0])
    register_pending("s", "hello", root=tmp_path, input_revision_after=2, session_epoch=10)
    guard.cycle()
    clock[0] += 61
    state = guard.cycle()
    assert state["targets"]["s"]["result"]["delivered_confirmed"]
    assert not state["targets"]["s"]["result"]["state_transition"]
    assert state["targets"]["s"]["result"]["transcript_growth"]
    assert len(bridge.writes) == 1

def test_permission_denies_with_one_digit_then_sends_required_instruction(tmp_path):
    from guard_actions import DENY_TEXT
    bridge = FakeBridge(["Do you want to proceed?", "\u276f 1. Yes",
                         "  2. Yes, and don't ask again",
                         "  3. No, and tell Claude what to do differently"])
    original = bridge.request
    def request(command, args):
        result = original(command, args)
        bridge.lines = [">"]
        return result
    bridge.request = request
    guard, actions, _, _ = setup(tmp_path, bridge)
    instructions = []
    actions.send_text = lambda sid, text: instructions.append(text) or {"result": "observed_delivered"}
    guard.cycle()
    assert len(bridge.writes) == 1 and bridge.writes[0]["text"] == "3"
    assert not bridge.writes[0].get("key") and bridge.writes[0]["enter"] is False
    assert instructions == [DENY_TEXT]


@pytest.mark.parametrize("mode", ["clears", "busy", "timeout"])
def test_permission_denial_polls_only_the_target_with_backoff(tmp_path, monkeypatch, mode):
    from types import SimpleNamespace
    import guard_actions

    now = [100.0]
    sleeps = []
    reads = []
    instructions = []

    def sleep(seconds):
        sleeps.append(seconds)
        now[0] += seconds

    monkeypatch.setattr(guard_actions, "time", SimpleNamespace(
        time=lambda: now[0], monotonic=lambda: now[0], sleep=sleep))
    bridge = FakeBridge(["Do you want to proceed?", "  3. No"])
    _, actions, _, _ = setup(tmp_path, bridge)

    def read_screen(session, lines):
        assert session == "s" and lines == 40 and len(bridge.writes) == 1
        reads.append(now[0])
        if mode == "timeout" and len(reads) == 5:
            now[0] = actions.deadline
            raise RuntimeError("socket request timed out")
        return {"lines": [">"] if mode == "clears" and len(reads) >= 5 else bridge.lines}

    bridge._read_screen = read_screen
    actions.send_text = lambda sid, text: instructions.append((sid, text)) or {}
    obs = Observation(screen_lines=bridge.lines, state_view=dict(bridge.state["view"], input_revision=2))
    verdict = dg.Verdict("permission_prompt", "deny_permission", "", params={"digit": "3"})
    result = actions.execute("s", verdict, obs)
    assert [w["text"] for w in bridge.writes] == ["3"]
    assert sleeps[:4] == pytest.approx([0.2, 0.4, 0.8, 1.0])
    assert max(sleeps) == 1 and max(reads) < 110
    if mode == "clears":
        assert len(reads) == 5 and instructions == [("s", guard_actions.DENY_TEXT)]
    else:
        assert now[0] == pytest.approx(110)
        assert not instructions and result["instruction_pending"] is True


def test_single_ask_without_a_transcript_is_escalated(tmp_path):
    fixture = Path(__file__).parent / "fixtures" / "screens" / "ask_single.txt"
    bridge = FakeBridge(fixture.read_text(encoding="utf-8").splitlines())
    guard, _, _, alerts = setup(tmp_path, bridge)
    guard.cycle()
    assert not bridge.writes and len(alerts) == 1


def child_guard_for_kind_test():
    path = Path(__file__).parents[1] / "dispatch-child-guard.py"
    spec = importlib.util.spec_from_file_location("child_guard_kind_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.mark.parametrize("status", ["open", "running", "blocked"])
@pytest.mark.parametrize("session_key", ["tab_session_id", "tabSessionId"])
def test_bokan_guard_and_child_guard_agree(tmp_path, status, session_key):
    fixture = Path(__file__).parent / "fixtures/screens/ask_single.txt"
    bridge = FakeBridge(fixture.read_text(encoding="utf-8").splitlines())
    guard, _, path, alerts = setup(tmp_path, bridge)
    row = {"slug": "261107-mothership", "status": status, "kind": "bokan", session_key: "s"}
    path.write_text(json.dumps(row) + "\n", encoding="utf-8")

    assert child_guard_for_kind_test().decide("AskUserQuestion", "s", path) == (0, "")
    target = guard.cycle()["targets"]["s"]

    assert target["slug"] is None
    assert target["verdict"]["cls"] == "ask_dialog"
    assert target["verdict"]["action"] == "escalate"
    assert len(alerts) == 1
    assert not bridge.writes


@pytest.mark.parametrize("new_slug", ["260908-test", "261107-reregistered"])
def test_bokan_session_reregistered_as_child_uses_latest_kind(tmp_path, new_slug):
    fixture = Path(__file__).parent / "fixtures/screens/ask_single.txt"
    bridge = FakeBridge(fixture.read_text(encoding="utf-8").splitlines())
    guard, _, path, alerts = setup(tmp_path, bridge)
    ledger.update_record(path, slug="260908-test", tab_session_id="s", kind="bokan")
    if new_slug != "260908-test":
        # 別の便として登録し直すなら、前の母艦の便は閉じてある (開いたままなら、母艦の便と子の便が
        # 同じタブを持つ食い違いで、子として扱わない・SK-r4-03)
        ledger.update_record(path, slug="260908-test", tab_session_id="s", status="closed")
    ledger.append_record(path, {"slug": new_slug, "tab_session_id": "s", "kind": "claude", "status": "open"})

    code, message = child_guard_for_kind_test().decide("AskUserQuestion", "s", path)
    assert code == 2 and "AskUserQuestion" in message
    target = guard.cycle()["targets"]["s"]

    assert target["slug"] == new_slug
    assert target["verdict"]["action"] == "answer_ask"
    assert not bridge.writes and len(alerts) == 1


def test_bokan_kind_survives_status_only_update(tmp_path):
    fixture = Path(__file__).parent / "fixtures/screens/ask_single.txt"
    bridge = FakeBridge(fixture.read_text(encoding="utf-8").splitlines())
    guard, _, path, alerts = setup(tmp_path, bridge)
    ledger.update_record(path, slug="260908-test", tab_session_id="s", status="open", kind="bokan")
    ledger.update_record(path, slug="260908-test", tab_session_id="s", status="running")

    assert child_guard_for_kind_test().decide("AskUserQuestion", "s", path) == (0, "")
    target = guard.cycle()["targets"]["s"]

    assert target["slug"] is None
    assert target["verdict"]["cls"] == "ask_dialog"
    assert target["verdict"]["action"] == "escalate"
    assert len(alerts) == 1
    assert not bridge.writes


def test_child_guard_import_failure_keeps_child_and_mothership_rules(tmp_path, monkeypatch):
    import sys

    path = tmp_path / "import-failure.jsonl"
    ledger.append_record(path, {"slug": "261107-child", "tab_session_id": "child", "status": "open"})
    ledger.append_record(path, {"slug": "261107-mothership", "tab_session_id": "mother",
                                "status": "open", "kind": "bokan"})
    with monkeypatch.context() as patch:
        patch.setitem(sys.modules, "dispatch_ledger", None)
        child_guard = child_guard_for_kind_test()

    assert child_guard.decide("AskUserQuestion", "child", path)[0] == 2
    assert child_guard.decide("AskUserQuestion", "mother", path) == (0, "")
    ledger.update_record(path, slug="261107-mothership", tab_session_id="mother", status="running")
    assert child_guard.decide("AskUserQuestion", "mother", path) == (0, "")
    ledger.update_record(path, slug="261107-mothership", tab_session_id="mother", status="blocked", kind="")
    assert child_guard.decide("AskUserQuestion", "mother", path) == (0, "")
    # 母艦の便を閉じてから子として登録し直す (開いたままなら、役割が食い違うタブで子として扱わない・SK-r4-03)
    ledger.update_record(path, slug="261107-mothership", tab_session_id="mother", status="closed")
    ledger.append_record(path, {"slug": "261107-reregistered", "tab_session_id": "mother",
                                "status": "open", "kind": "claude"})
    assert child_guard.decide("AskUserQuestion", "mother", path)[0] == 2


def test_sk_r2_05_the_guard_does_not_mark_lost_a_run_the_parent_closed_after_the_guard_read_it(tmp_path, monkeypatch):
    bridge = FakeBridge()
    bridge.tabs = []
    guard, _, path, alerts = setup(tmp_path, bridge)
    real_update = ledger.update_record

    def parent_closes_first(*args, **kwargs):
        # ガードが「開いている便」と読んだあとで、親の close が先に closed を確定させる
        ledger.update_record = real_update
        real_update(path, slug="260908-test", tab_session_id="s", status="closed", reason="parent")
        return real_update(*args, **kwargs)

    monkeypatch.setattr(ledger, "update_record", parent_closes_first)
    guard.cycle()
    dispatch = ledger.load_dispatches(path)[0]
    assert dispatch.status == "closed" and [row.get("status") for row in dispatch.rows][-1] == "closed"


# --- SK3b: Actions.mark_lost / execute("block") はガードが読んだ時の状態を条件にする (SK-r2-05) ---------

def _guard_execute(tmp_path, *, action, done_exists=False, parent_closes=False, status="open"):
    from guard_classify import Verdict
    tmp_path.mkdir(parents=True, exist_ok=True)
    guard, actions, path, alerts = setup(tmp_path, FakeBridge())
    if status != "open":
        ledger.update_record(path, slug="260908-test", tab_session_id="s", status=status)
    read = ledger.load_dispatches(path)[0]          # ガードが読んだ時点の便
    if parent_closes:
        ledger.update_record(path, slug="260908-test", tab_session_id="s", status="closed", reason="parent")
    verdict = Verdict("tab_gone" if action == "mark_lost" else "login_required", action, "test reason",
                      params={} if action == "mark_lost" else {"escalation": "login_required"})
    obs = Observation(slug="260908-test", done_exists=done_exists)
    result = actions.execute("s", verdict, obs, dispatch=read)
    actions.flush_escalations()
    rows = list(json_rows(path))
    return result, rows, alerts, tmp_path


@pytest.mark.parametrize("done_exists", [False, True])
def test_sk3b_mark_lost_does_not_overwrite_a_run_the_parent_closed_after_the_read(tmp_path, done_exists):
    result, rows, alerts, root = _guard_execute(tmp_path, action="mark_lost", done_exists=done_exists,
                                                parent_closes=True)
    # SK-r3-11: 以前は error ("LedgerStateChanged: ...") だった。今は「未実施・次回再判定」の共通の結果
    assert result["skipped"] == "state-changed" and result["reconciled"] is False and "error" not in result
    assert [row["status"] for row in rows] == ["open", "closed"]          # lost / guard:reconcile-done を重ねない
    assert not alerts and not (root / "escalations.jsonl").exists()      # カードも出さない
    assert ledger.load_dispatches(root / "ledger.jsonl")[0].status == "closed"


def test_sk3b_block_does_not_overwrite_a_run_the_parent_closed_after_the_read(tmp_path):
    result, rows, alerts, root = _guard_execute(tmp_path, action="block", parent_closes=True)
    assert result["skipped"] == "state-changed" and result["reconciled"] is False and "error" not in result
    assert [row["status"] for row in rows] == ["open", "closed"]
    assert not alerts and not (root / "escalations.jsonl").exists()


def test_sk3b_the_guard_still_moves_a_run_whose_state_did_not_change(tmp_path):
    # 対照: 状態が変わっていなければ、これまでどおり lost / closed / blocked にする (判定は緩めても厳しくもしない)
    result, rows, alerts, _ = _guard_execute(tmp_path / "a", action="mark_lost")
    assert rows[-1]["status"] == "lost" and rows[-1]["event"] == "guard:reconcile" and len(alerts) == 1
    result, rows, _, _ = _guard_execute(tmp_path / "b", action="mark_lost", done_exists=True)
    assert rows[-1]["status"] == "closed" and rows[-1]["event"] == "guard:reconcile-done"
    result, rows, alerts, _ = _guard_execute(tmp_path / "c", action="block")
    assert rows[-1]["status"] == "blocked" and rows[-1]["event"] == "guard:auth-blocked" and len(alerts) == 1


# --- SK-r3-18: 母艦の判定は、台帳と同じ「便とタブを解いた物理の行順の役割」を使う -------------------

def _mothership_by_tabless_update(path):
    """点検の再現: T 付きの子の便を登録し、同じ起動時刻で kind=bokan に変える。この更新の行だけタブ ID を省く。"""
    ledger.update_record(path, slug="260908-test", spawn_ts=ledger.load_dispatches(path)[0].spawn_ts, kind="bokan")


def _ask_screen():
    return (Path(__file__).parent / "fixtures/screens/ask_single.txt").read_text(encoding="utf-8").splitlines()


def test_sk_r3_18_a_mothership_made_by_a_tabless_update_gets_no_automatic_answer(tmp_path):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    _mothership_by_tabless_update(path)

    assert child_guard_for_kind_test().decide("AskUserQuestion", "s", path) == (0, "")
    target = guard.cycle()["targets"]["s"]

    assert target["slug"] is None
    assert target["verdict"]["cls"] == "ask_dialog" and target["verdict"]["action"] == "escalate"
    assert len(alerts) == 1 and not bridge.writes  # 人への確認 1 件・入力 0


def test_sk_r3_18_the_first_confirmation_of_the_tab_carries_the_earlier_role_to_the_guard_and_the_hook(tmp_path):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    path.write_text("", encoding="utf-8")
    ledger.append_record(path, {"slug": "260908-test", "status": "open", "kind": "bokan",
                                "spawn_ts": "2026-09-08T10:00:00", "cwd": str(tmp_path), "dir": str(tmp_path)})
    ledger.update_record(path, slug="260908-test", spawn_ts="2026-09-08T10:00:00", tab_session_id="s")

    assert child_guard_for_kind_test().decide("AskUserQuestion", "s", path) == (0, "")
    target = guard.cycle()["targets"]["s"]
    assert target["verdict"]["action"] == "escalate" and not bridge.writes and len(alerts) == 1


def _child_guard_without_the_ledger_module():
    import sys
    from unittest import mock
    with mock.patch.dict(sys.modules, {"dispatch_ledger": None}):
        return child_guard_for_kind_test()


def test_sk_r3_18_the_hook_decides_the_same_way_without_the_ledger_module(tmp_path):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, _ = setup(tmp_path, bridge)
    hook = _child_guard_without_the_ledger_module()
    assert hook.decide("AskUserQuestion", "s", path)[0] == 2  # 子はこれまでどおり止める
    _mothership_by_tabless_update(path)
    assert hook.decide("AskUserQuestion", "s", path) == (0, "")


@pytest.mark.parametrize("seed", range(40))
def test_sk_r3_18_the_hooks_fallback_roles_equal_the_ledger_roles_on_random_ledgers(tmp_path, seed):
    import random
    rng = random.Random(seed)
    slugs = ["260908-a", "260908-b"]
    tabs = ["t1", "t2", None]
    spawns = ["2026-09-08T10:00:00", "2026-09-08T11:00:00", None]
    kinds = [None, "", "bokan", "claude", "codex"]
    rows = []
    for number in range(rng.randint(3, 9)):
        row = {"slug": rng.choice(slugs), "ts": f"2026-09-08T10:{number:02d}:00", "status": "open"}
        tab, spawn, kind = rng.choice(tabs), rng.choice(spawns), rng.choice(kinds)
        if tab:
            row["tab_session_id" if rng.random() < 0.7 else "tabSessionId"] = tab
        if spawn:
            row["spawn_ts"] = spawn
        if kind is not None:
            row["kind"] = kind
        rows.append(row)
    path = tmp_path / "ledger.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    hook = _child_guard_without_the_ledger_module()
    for tab in ("t1", "t2"):
        expected = ledger.is_mothership_session(ledger.ledger_role_rows(path), tab)
        assert hook.is_mothership_tab(hook.load_jsonl(path), tab) is expected


# --- SK-r4-03: 同じタブを持つ閉じていない便が 2 つ以上あり、役割が食い違うタブは子として扱わない -------------

CHILD_GUARD_PATH = Path(__file__).resolve().parents[1] / "dispatch-child-guard.py"
MOTHER_SPAWN = "2026-12-07T09:00:00"
CHILD_SPAWN = "2026-12-07T09:10:00"


def _run_hook_process(hook_path, path, tmp_path, tab="s", name="home"):
    """本物のフックをプロセスで起動する (deny の記録を本物の child-guard.jsonl に書かせない)。"""
    import os
    import subprocess
    import sys
    home = tmp_path / name
    env = dict(os.environ, MYCMUX_PANE_SESSION_ID=tab, DISPATCH_LEDGER=str(path),
               USERPROFILE=str(home), HOME=str(home))
    proc = subprocess.run([sys.executable, "-X", "utf8", str(hook_path)],
                          input=json.dumps({"tool_name": "AskUserQuestion"}).encode("utf-8"),
                          capture_output=True, env=env, timeout=60)
    return proc.returncode


def _hook_copy_without_the_ledger_module(tmp_path):
    import shutil
    folder = tmp_path / "hook-alone"
    folder.mkdir(exist_ok=True)
    target = folder / "dispatch-child-guard.py"
    shutil.copyfile(CHILD_GUARD_PATH, target)
    return target


def _mother_then_child_confirmed_later(path, *, mother_status="open", child_kind="claude", confirm_status=None):
    """点検の並び: M を kind=bokan・タブ s・open で登録し、C をタブなしで append して、あとから update で s を付ける。"""
    path.write_text("", encoding="utf-8")
    ledger.append_record(path, {"slug": "261207-mother", "ts": MOTHER_SPAWN, "spawn_ts": MOTHER_SPAWN,
                                "status": mother_status, "kind": "bokan", "tab_session_id": "s"})
    ledger.append_record(path, {"slug": "261207-child", "ts": CHILD_SPAWN, "spawn_ts": CHILD_SPAWN,
                                "status": "open", "kind": child_kind, "cwd": str(path.parent), "dir": str(path.parent)})
    ledger.update_record(path, slug="261207-child", spawn_ts=CHILD_SPAWN, tab_session_id="s", status=confirm_status)


def test_guard_escalates_a_shared_tab_when_the_parent_is_registered_last(tmp_path):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    ledger.append_record(path, {"slug": "261207-parent", "kind": "bokan", "status": "open",
                                "tab_session_id": "s"})
    target = guard.cycle()["targets"]["s"]
    assert target["slug"] is None and target["verdict"]["action"] == "escalate"
    assert len(alerts) == 1 and not bridge.writes


def test_sk_r4_03_a_child_confirmed_later_on_an_open_mothership_tab_is_not_a_child(tmp_path):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    _mother_then_child_confirmed_later(path)

    assert _run_hook_process(CHILD_GUARD_PATH, path, tmp_path) == 0  # フックは止めない
    assert _run_hook_process(_hook_copy_without_the_ledger_module(tmp_path), path, tmp_path, name="home2") == 0
    target = guard.cycle()["targets"]["s"]

    assert target["slug"] is None
    assert target["verdict"]["cls"] == "ask_dialog" and target["verdict"]["action"] == "escalate"
    assert len(alerts) == 1 and not bridge.writes  # 人への確認 1 件・自動の入力 0


@pytest.mark.parametrize("child_kind", ["claude", "codex"])
def test_sk_r4_03_without_a_mothership_run_the_same_tab_is_still_a_child(tmp_path, child_kind):
    """対照: 母艦の便が無く C だけが s を持つときは今のまま子 (フック 2・ガード answer_ask)。"""
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    path.write_text("", encoding="utf-8")
    ledger.append_record(path, {"slug": "261207-child", "ts": CHILD_SPAWN, "spawn_ts": CHILD_SPAWN,
                                "status": "open", "kind": child_kind, "cwd": str(path.parent), "dir": str(path.parent)})
    ledger.update_record(path, slug="261207-child", spawn_ts=CHILD_SPAWN, tab_session_id="s")

    assert _run_hook_process(CHILD_GUARD_PATH, path, tmp_path) == 2
    assert _run_hook_process(_hook_copy_without_the_ledger_module(tmp_path), path, tmp_path, name="home2") == 2
    target = guard.cycle()["targets"]["s"]
    assert target["slug"] == "261207-child" and target["verdict"]["action"] == "answer_ask"
    assert not bridge.writes and len(alerts) == 1


@pytest.mark.parametrize("mother_status", ["closed", "lost"])
def test_sk_r4_03_a_closed_mothership_run_does_not_make_the_tab_ambiguous(tmp_path, mother_status):
    bridge = FakeBridge(_ask_screen())
    guard, _, path, alerts = setup(tmp_path, bridge)
    _mother_then_child_confirmed_later(path, mother_status=mother_status, confirm_status="open")

    assert _run_hook_process(CHILD_GUARD_PATH, path, tmp_path) == 2
    assert _run_hook_process(_hook_copy_without_the_ledger_module(tmp_path), path, tmp_path, name="home2") == 2
    target = guard.cycle()["targets"]["s"]
    assert target["slug"] == "261207-child" and target["verdict"]["action"] == "answer_ask"
    assert not bridge.writes and len(alerts) == 1


def test_sk_r4_03_two_open_runs_that_agree_on_the_role_keep_the_rule_as_before(tmp_path):
    """食い違いが無ければ (どちらも子) 今のまま子。どちらも母艦なら今のまま母艦で人へ。"""
    path = tmp_path / "ledger.jsonl"
    path.write_text("", encoding="utf-8")
    for slug, spawn in (("261207-a", MOTHER_SPAWN), ("261207-b", CHILD_SPAWN)):
        ledger.append_record(path, {"slug": slug, "ts": spawn, "spawn_ts": spawn, "status": "open",
                                    "kind": "claude", "tab_session_id": "s"})
    assert ledger.role_conflict_tabs(ledger.load_dispatches(path)) == set()
    assert _run_hook_process(CHILD_GUARD_PATH, path, tmp_path) == 2
    path.write_text("", encoding="utf-8")
    for slug, spawn in (("261207-a", MOTHER_SPAWN), ("261207-b", CHILD_SPAWN)):
        ledger.append_record(path, {"slug": slug, "ts": spawn, "spawn_ts": spawn, "status": "open",
                                    "kind": "bokan", "tab_session_id": "s"})
    assert ledger.role_conflict_tabs(ledger.load_dispatches(path)) == set()
    assert _run_hook_process(CHILD_GUARD_PATH, path, tmp_path) == 0


@pytest.mark.parametrize("seed", range(40))
def test_sk_r4_03_the_hooks_fallback_conflicts_equal_the_ledgers_on_random_ledgers(tmp_path, seed):
    import random
    rng = random.Random(1000 + seed)
    slugs = ["260908-a", "260908-b", "260908-c"]
    tabs = ["t1", "t2", None]
    spawns = ["2026-09-08T10:00:00", "2026-09-08T11:00:00", None]
    kinds = [None, "", "bokan", "claude", "codex"]
    statuses = ["open", "open", "running", "closed", "lost", "done", None, ""]
    rows = []
    for number in range(rng.randint(3, 10)):
        row = {"slug": rng.choice(slugs), "ts": f"2026-09-08T10:{number:02d}:00"}
        status, tab, spawn, kind = rng.choice(statuses), rng.choice(tabs), rng.choice(spawns), rng.choice(kinds)
        if status is not None:
            row["status"] = status
        if tab:
            row["tab_session_id" if rng.random() < 0.7 else "tabSessionId"] = tab
        if spawn:
            row["spawn_ts"] = spawn
        if kind is not None:
            row["kind"] = kind
        rows.append(row)
    path = tmp_path / "ledger.jsonl"
    path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
    hook = _child_guard_without_the_ledger_module()
    expected = ledger.role_conflict_tabs(ledger.load_dispatches(path))
    assert hook.role_conflict_tabs_from_records(hook.load_jsonl(path)) == expected
    with_module = child_guard_for_kind_test()
    assert with_module.role_conflict_tabs_from_records(with_module.load_jsonl(path)) == expected


# --- SK-r4-04: DONE の印が読めないときは、催促を自動で送らず人へ回す ----------------------------------------


def _entry_whose_is_file_fails(real_entry):
    class Entry:
        name = real_entry.name

        def is_file(self, *args, **kwargs):
            raise PermissionError(13, "denied")

    return Entry()


def _make_done_marker_unreadable(monkeypatch, folder):
    """DONE.md の is_file だけを権限の誤りにする (点検の再現)。ほかの場所の走査は本物のまま。"""
    import os
    real_scandir = os.scandir

    class Scan:
        def __init__(self, path):
            self.inner = real_scandir(path)
            self.fail = Path(path) == Path(folder)

        def __enter__(self):
            self.inner.__enter__()
            return self

        def __exit__(self, *exc):
            return self.inner.__exit__(*exc)

        def __iter__(self):
            for entry in self.inner:
                yield _entry_whose_is_file_fails(entry) if self.fail and entry.name == "DONE.md" else entry

    monkeypatch.setattr(ledger.os, "scandir", lambda path=".": Scan(path))
    # 点検の再現と同じ形 (Path.is_file が権限の誤りになる) も当てる。どの読み方でも「確かめられない」になる
    real_is_file = Path.is_file

    def is_file(self, *args, **kwargs):
        if self.name == "DONE.md" and self.parent == Path(folder):
            raise PermissionError(13, "denied")
        return real_is_file(self, *args, **kwargs)

    monkeypatch.setattr(Path, "is_file", is_file)


def _idle_child_cycles(tmp_path, monkeypatch, *, done_name=None, unreadable=False, cycles=4):
    bridge = FakeBridge()  # 入力待ち・入力欄は空
    bridge.writes = sent = []  # 偽の入力先は送信前の一覧の確かめで止まるので、送信の呼び出しそのものを数える

    def record_send(self, session, text, **kwargs):
        sent.append(text)
        return {"sent": True}

    monkeypatch.setattr(Actions, "send_text", record_send)
    clock = [1000]
    guard, _, path, alerts = setup(tmp_path, bridge, now=lambda: clock[0])
    if done_name:
        (tmp_path / done_name).write_text("done", encoding="utf-8")
    if unreadable:
        _make_done_marker_unreadable(monkeypatch, tmp_path)
    results = []
    for _ in range(cycles):
        results.append(guard.cycle()["targets"]["s"])
        clock[0] += 400  # 3 分より長く止まったまま、10 分の催促の間隔も過ぎる
    return bridge, alerts, results


def test_sk_r4_04_an_unreadable_done_marker_never_gets_an_automatic_nudge(tmp_path, monkeypatch):
    bridge, alerts, results = _idle_child_cycles(tmp_path, monkeypatch, done_name="DONE.md", unreadable=True)
    assert bridge.writes == []  # send_text 0 回 (4 周)
    assert dg.has_done_marker(tmp_path) is None
    assert any(r["verdict"]["action"] == "escalate" and r["verdict"]["cls"] == "idle_no_done" for r in results)
    assert not any(r["verdict"]["action"] == "nudge" for r in results)
    assert len(alerts) == 1  # 人へ回す (30 分の重ねの抑えで 1 件)


def test_sk_r4_04_a_readable_done_marker_is_waiting_with_no_input(tmp_path, monkeypatch):
    """対照: 読める DONE.md は今のまま ok_waiting・入力 0。"""
    bridge, alerts, results = _idle_child_cycles(tmp_path, monkeypatch, done_name="DONE.md")
    assert bridge.writes == [] and not alerts
    assert {r["verdict"]["cls"] for r in results} == {"ok_waiting"}
    assert dg.has_done_marker(tmp_path) is True


def test_sk_r4_04_a_folder_that_lists_with_no_marker_is_still_nudged_as_before(tmp_path, monkeypatch):
    """対照: 列挙できて DONE が 0 件なら今のまま催促する (lost の判定を含め「無い」扱いは変えない)。"""
    bridge, alerts, results = _idle_child_cycles(tmp_path, monkeypatch)
    assert dg.has_done_marker(tmp_path) is False
    assert any(r["verdict"]["action"] == "nudge" for r in results)
    assert bridge.writes


def test_sk_r4_04_has_done_marker_is_three_valued_and_a_missing_folder_stays_no_marker(tmp_path, monkeypatch):
    assert dg.has_done_marker(tmp_path / "not-there") is False
    assert dg.has_done_marker(tmp_path) is False
    (tmp_path / "DONE_01.md").write_text("done", encoding="utf-8")
    assert dg.has_done_marker(tmp_path) is True
    def denied(path=".", *args, **kwargs):
        raise PermissionError(13, "denied")

    monkeypatch.setattr(ledger.os, "scandir", denied)
    assert dg.has_done_marker(tmp_path) is None  # 列挙できない = 確かめられない
    monkeypatch.undo()
    monkeypatch.setattr(dg.os, "stat", denied)
    assert dg.has_done_marker(tmp_path) is None  # フォルダそのものの属性が取れない = 確かめられない


# --- SK-r3-11: 状態不一致で見送った処理は「未実施・次回再判定」。終端の記録 (最大 30 分の抑止) を残さない ---------


def _parent_changes_the_run_just_before_the_guard_writes(monkeypatch, path, status, only_event=None):
    real_update = ledger.update_record
    seen = {"done": False}

    def update(*args, **kwargs):
        if not seen["done"] and (only_event is None or kwargs.get("event") == only_event):
            seen["done"] = True
            real_update(path, slug="260908-test", tab_session_id="s", status=status, reason="parent")
        return real_update(*args, **kwargs)

    monkeypatch.setattr(ledger, "update_record", update)


@pytest.mark.parametrize("parent_status", ["closed", "running"])
def test_sk_r3_11_the_initial_reconciliation_refused_by_a_state_change_is_judged_again_next_cycle(
    tmp_path, monkeypatch, parent_status,
):
    bridge = FakeBridge()
    bridge.tabs = []
    guard, _, path, alerts = setup(tmp_path, bridge)
    _parent_changes_the_run_just_before_the_guard_writes(monkeypatch, path, parent_status)

    first = guard.cycle()["targets"]["s"]
    assert first["result"]["skipped"] == "state-changed" and first["result"]["reconciled"] is False
    assert "terminal" not in first                        # 終端は保存しない
    assert ledger.load_dispatches(path)[0].status == parent_status

    second = guard.cycle()["targets"].get("s")
    if parent_status == "running":
        # 対照: 次回も対象。タブは不在のままなので、今度は lost にする (抑止されない)
        assert second["result"].get("suppressed") is None and second["result"]["reconciled"] is True
        assert ledger.load_dispatches(path)[0].status == "lost"
    else:
        # 親が閉じた便は対象外になり、lost を重ねない
        assert second is None or second["result"].get("suppressed") is None
        assert ledger.load_dispatches(path)[0].status == "closed"
    assert not alerts


def test_sk_r3_11_a_refused_block_is_not_remembered_as_done_and_the_next_cycle_blocks(tmp_path, monkeypatch):
    bridge = FakeBridge(["Not logged in"])
    guard, _, path, alerts = setup(tmp_path, bridge)
    _parent_changes_the_run_just_before_the_guard_writes(monkeypatch, path, "running", only_event="guard:auth-blocked")

    first = guard.cycle()["targets"]["s"]
    assert first["result"]["skipped"] == "state-changed" and "terminal" not in first
    assert not alerts and ledger.load_dispatches(path)[0].status == "running"

    second = guard.cycle()["targets"]["s"]
    assert second["result"].get("suppressed") is None
    assert ledger.load_dispatches(path)[0].status == "blocked" and len(alerts) == 1

    # 実施できた処理の重複抑止は保つ
    third = guard.cycle()["targets"]["s"]
    assert third["result"] == {"action": "block", "suppressed": "terminal"} and len(alerts) == 1


@pytest.mark.parametrize("fixture", ["ask_single", "ask_review", "ask_multi"])
def test_old_bridge_cannot_bypass_verification(tmp_path, monkeypatch, fixture):
    import guard_actions
    screen = Path(__file__).parent / "fixtures" / "screens" / (fixture + ".txt")
    bridge = FakeBridge(screen.read_text(encoding="utf-8").splitlines())
    guard, _, _, alerts = setup(tmp_path, bridge)
    monkeypatch.setattr(guard_actions, "load_bridge", lambda: object())
    guard.cycle()
    assert not bridge.writes and len(alerts) == 1


@pytest.mark.parametrize("mismatch", [None, "tool", "history", "tail", "result"])
def test_guard_binds_a_single_child_to_its_pending_request(tmp_path, monkeypatch, mismatch):
    import guard_actions
    module = dispatch_send.load_bridge()
    lines = ["\u2500" * 52, "Ask \u00b7 Fruit", "Pick one?", "\u276f 1. Apple", "2. Pear",
             "3. Type something else", "enter to select \u00b7 esc to cancel"]
    question = dict(header="Fruit", question="Pick one?", multiSelect=False,
                    options=[dict(label="Other" if mismatch == "tool" else "Apple"), dict(label="Pear")])
    call = dict(type="tool_use", id="first", name="AskUserQuestion", input={"questions": [question]})
    entry = dict(type="assistant", message=dict(content=[call], stop_reason="tool_use"))
    path = tmp_path / "child.jsonl"
    path.write_text(json.dumps(entry) + "\n" + ("{" if mismatch == "tail" else ""), encoding="utf-8")
    monkeypatch.setattr(dg, "transcript_path", lambda child, tab: path)
    writes = []
    if mismatch == "history":
        lines.insert(0, "Example output follows")

    def request(command, args):
        if command == "pane.list_all":
            return {"panes": [dict(id="p", workspaceId="w", tabs=[
                dict(id="tab", type="terminal", sessionId="s", agentKind="claude", claudeSessionId="child")])]}
        if command == "session.state_view":
            attention = (dict(kind="none", attention_id=None, sources=[]) if writes or mismatch == "history"
                         else dict(kind="input", attention_id="a", sources=["hook"]))
            view = dict(session_id="s", lifecycle="alive", health="fresh", session_epoch=1,
                        session_revision=len(writes), activity="waiting", attention=attention)
            return {"sessions": [dict(session_id="s", view=view, input_revision=len(writes))]}
        if command == "pane.read":
            receipt = ["\u25cf Answered Claude's questions:", "\u23bf  \u00b7 Pick one? \u2192 Apple"]
            return dict(sessionId="s", lines=receipt if writes else lines)
        assert command == "pane.send_text"
        writes.append(args.get("key") or args["text"])
        if mismatch == "result":
            result = dict(type="tool_result", tool_use_id="first", is_error=True, content="declined")
            with path.open("a", encoding="utf-8") as stream:
                stream.write(json.dumps(dict(type="user", message=dict(content=[result]))) + "\n")
        return dict(ok=True, sent=True, confirmed=True)

    bridge = module.Bridge(request, sleep=lambda _: None)
    action = Actions(bridge, root=tmp_path)
    action.escalate = lambda *a: {"result": "escalate"}
    action.audit = lambda *a, **kw: None
    monkeypatch.setattr(action, "audited_bridge", lambda: bridge)
    state = bridge.status("s")
    obs = Observation(screen_lines=lines, is_dispatch_child=True, state_view=dict(state["view"], input_revision=0))
    verdict = guard_actions.classify(obs)
    if verdict.action != "answer_ask":
        assert not hasattr(getattr(module, "_support", None), "read_ask_transcript")
        return
    result = action.execute("s", verdict, obs, {"tab_session_id": "s"})
    supported = hasattr(getattr(module, "_support", None), "read_ask_transcript")
    assert writes == (["1"] if supported and mismatch in (None, "result") else [])
    assert result["result"] == ("observed_delivered" if supported and mismatch is None else "escalate")


def _child_logs(tmp_path, monkeypatch, **record):
    """One kind-specific dispatch with a same-named log under both transcript roots."""
    import dispatch_status
    monkeypatch.setattr(dispatch_status, "PROJECTS", tmp_path / "claude")
    monkeypatch.setattr(dispatch_status, "CLAUDE_CODEX_PROJECTS", tmp_path / "claude-codex")
    logs = []
    for root in (dispatch_status.PROJECTS, dispatch_status.CLAUDE_CODEX_PROJECTS):
        folder = root / dispatch_status.slugify_cwd(str(tmp_path))
        folder.mkdir(parents=True)
        logs.append(folder / "child.jsonl")
        logs[-1].write_text("{}\n", encoding="utf-8")
    path = tmp_path / "ledger.jsonl"
    ledger.append_record(path, {"slug": "260908-test", "status": "open", "tab_session_id": "s",
                               "cwd": str(tmp_path), "claude_session_id": "child", **record})
    (dispatch,) = ledger.load_dispatches(path)
    return dispatch, logs


@pytest.mark.parametrize("record,tab_kind", [
    ({"target": "claude-codex"}, None),
    ({"target": "claude-codex"}, "claude"),
    ({}, "claude-codex"),
])
def test_transcript_path_reads_a_claude_codex_child_from_its_own_root(tmp_path, monkeypatch, record, tab_kind):
    dispatch, (_, own) = _child_logs(tmp_path, monkeypatch, **record)
    assert dg.transcript_path(dispatch, {"agent_kind": tab_kind} if tab_kind else None) == own


@pytest.mark.parametrize("record,tab_kind", [
    ({}, "grok"),
    ({}, "agy"),
    ({"target": "grok"}, None),
    ({"target": "agy"}, "shell"),
    ({"target": "codex"}, "claude"),
])
def test_transcript_path_never_hands_a_claude_log_to_another_cli(tmp_path, monkeypatch, record, tab_kind):
    dispatch, _ = _child_logs(tmp_path, monkeypatch, **record)
    assert dg.transcript_path(dispatch, {"agent_kind": tab_kind} if tab_kind else None) is None


def test_transcript_path_keeps_the_claude_log_for_a_child_shown_as_a_shell(tmp_path, monkeypatch):
    dispatch, (claude, _) = _child_logs(tmp_path, monkeypatch, target="claude")
    assert dg.transcript_path(dispatch, {"agent_kind": "shell"}) == claude


def test_the_cycle_judges_activity_by_the_kind_the_tab_shows(tmp_path, monkeypatch):
    import dispatch_status
    seen = []
    def activity(child, **kwargs):
        seen.append(kwargs.get("kind"))
        return Activity("UNKNOWN")
    monkeypatch.setattr(dispatch_status, "dispatch_activity", activity)
    monkeypatch.setattr(dg, "transcript_path", lambda *a, **kw: None)
    bridge = FakeBridge()
    bridge.tabs[0]["agent_kind"] = "claude-codex"
    guard, *_ = setup(tmp_path, bridge)
    guard.cycle()
    assert seen == ["claude-codex"]
