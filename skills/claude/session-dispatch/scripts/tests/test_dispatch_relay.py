"""取り次ぎと通常の台帳・監視が同じ便を扱うことを、仮の箱と CLI で確かめる。"""

from __future__ import annotations

import hashlib
import json
import subprocess
import time

import pytest

import dispatch_canary
import dispatch_ledger as ledger
import dispatch_preflight
import dispatch_relay
import dispatch_status
import dispatch_watch as watch
import relay_box as box
import relay_wake


SLUG = "261208-sample"
TAB = "sample-tab"


def test_reserved_marker_and_spec_must_match_before_any_preflight_work(tmp_path, monkeypatch):
    root = tmp_path / ".claude" / "dispatch" / "relay"
    spec = tmp_path / "spec.md"
    with box.connect(root) as db:
        box.initialize(db)
        marker = dispatch_relay.reserve(db, tmp_path, SLUG, spec, time.time())

    calls = []
    monkeypatch.setattr(dispatch_preflight, "prepare_project", lambda *_: calls.append("prepare"))

    def check(text):
        spec.write_text(text, encoding="utf-8")
        return dispatch_preflight.preflight(
            str(tmp_path), home=tmp_path, spec=spec,
            doctor_fn=lambda: (0, ""), ensure_fn=lambda: {"alive": True},
        )

    assert check(marker + ".old")["exit_code"] == 4
    assert not calls
    assert check(marker)["ok"] and calls == ["prepare"]
    assert check("changed " + marker)["exit_code"] == 4
    assert calls == ["prepare"]


@pytest.mark.parametrize("field", ["done_file", "done_marker", "done_path"])
def test_relay_snapshot_and_status_do_not_claim_another_runs_marker(tmp_path, field):
    path = tmp_path / "ledger.jsonl"
    ledger.append_record(path, dict(slug=SLUG, dir=str(tmp_path), tab_session_id=TAB, status="open",
                                    kind="child", **{field: "result.md"}))
    (tmp_path / "DONE_02.md").touch()
    snapshot = ledger.load_relay_snapshot(path)
    assert snapshot.content_sha256 == hashlib.sha256(path.read_bytes()).hexdigest()
    (run,) = snapshot.dispatches
    assert dispatch_relay.named_paths(run) == [tmp_path / "result.md"]
    assert not ledger.done_markers(run)
    assert dispatch_status.live_state(run, ledger=path) == "DONE(要検収)"
    (candidate,), _ = ledger._classify_for_reconcile(ledger.load_dispatches(path), set())
    assert candidate["done_file_exists"] is False and candidate["done_file_unverified"] is True
    assert ledger._needs_review(candidate)
    (tmp_path / "result.md").touch()
    assert ledger.done_markers(run) == [tmp_path / "result.md"]
    (confirmed,), _ = ledger._classify_for_reconcile(ledger.load_dispatches(path), set())
    assert confirmed["done_file_exists"] is True and confirmed["done_file_unverified"] is False


@pytest.mark.parametrize("case", ["mothership", "cancelled", "own"])
def test_relay_auto_close_obeys_run_ownership_and_the_final_check(tmp_path, monkeypatch, case):
    # P1-R0918-014 は取り次ぎからの自動検収でも適用する。最後の行だけを見ると全部が子に見える。
    for key in ("MYCMUX_PANE_SESSION_ID", "MYCMUX_TAB_ID", "MYCMUX_TERM_PROGRAM", "MYCMUX_RUNTIME_DIR"):
        monkeypatch.delenv(key, raising=False)
    path = tmp_path / "ledger.jsonl"
    if case == "mothership":
        ledger.append_record(path, dict(slug="261208-parent", tab_session_id=TAB, kind="bokan", status="closed"))
    ledger.append_record(path, dict(slug=SLUG, dir=str(tmp_path), tab_session_id=TAB, kind="child", status="open"))
    record = ledger.load_dispatches(path)[-1]
    calls = []

    def cli(argv, **kwargs):
        assert kwargs["creationflags"] == getattr(subprocess, "CREATE_NO_WINDOW", 0)
        calls.append(argv[5:])
        if argv[5:] == ["panes", "--all"]:
            assert kwargs["timeout"] == 10
            reply = {"panes": [{"tabs": [{"sessionId": TAB}]}]}
        else:
            assert argv[5:] == ["close-tab", "--session", TAB]
            reply = {"closed": True}
        return subprocess.CompletedProcess(argv, 0, json.dumps(reply))

    def before_close(run, listed):
        assert listed and run.spawn_ts == record.spawn_ts
        assert TAB in ledger.load_result(path).pending_close
        calls.append("recheck")
        return case != "cancelled"

    monkeypatch.setattr(subprocess, "run", cli)
    verdict = tmp_path / "child.verdict.md"
    code = watch.verify_done(
        record, path, tmp_path, tmp_path / "spec.md", verdict_path=verdict,
        gate=watch.Gate(["verify"], auto_close=True), before_close=before_close,
        runner=lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, "", ""),
    )
    text = verdict.read_text(encoding="utf-8")
    assert not (tmp_path / "VERDICT.md").exists()
    final = ledger.load_result(path)
    assert not final.pending_close
    if case == "mothership":
        assert code == 1 and "DONE-VERIFIED-CLOSE-FAILED" in text and "mothership" in text
        assert calls == [["panes", "--all"]]
        assert final.dispatches[-1].status == "close_failed"
    elif case == "cancelled":
        assert code == 1 and "DONE-VERIFIED-STATE-CHANGED" in text
        assert calls == [["panes", "--all"], "recheck"]
        assert final.dispatches[-1].status == "open"
    else:
        assert code == 0 and "DONE-VERIFIED-CLOSED" in text
        assert calls == [["panes", "--all"], "recheck", ["close-tab", "--session", TAB]]
        assert final.dispatches[-1].status == "closed"


@pytest.mark.parametrize("timeout", [10, 2.5])
def test_live_bridge_reports_the_wake_timeout_even_with_an_older_cli(monkeypatch, timeout):
    from types import SimpleNamespace

    cli = SimpleNamespace(send_request=lambda command, payload: payload)
    monkeypatch.setattr(relay_wake, "load_agent_cli", lambda: cli)
    monkeypatch.setattr(relay_wake, "load_bridge", lambda: SimpleNamespace(Bridge=lambda transport: transport))
    request = relay_wake.live_bridge(timeout=timeout)
    args = {"sessionId": TAB, "text": box.WAKE_TEXT, "enter": True}
    assert request("pane.send_text", args) == {**args, "replyTimeoutMs": int(timeout * 1000)}
    assert cli.TIMEOUT_SECONDS == timeout and "replyTimeoutMs" not in args
    assert request("pane.read", {"sessionId": TAB}) == {"sessionId": TAB}


def test_an_unconfirmed_wake_needs_one_receipt_from_the_right_conversation(tmp_path):
    assert relay_wake.read_reply({"enterWritten": True, "confirmed": False})[0] == "unconfirmed"
    assert relay_wake.read_reply({"enterWritten": True, "confirmed": False, "queued": True}) == (
        "unconfirmed", "順番待ちに入りました。今の返事が終わると送られます。")
    assert relay_wake.read_reply({"sent": False, "textWritten": True})[0] == "partial"
    path = tmp_path / "parent.jsonl"
    row = json.dumps({"type": "user", "timestamp": "2026-12-08T00:00:05+00:00",
                      "message": {"content": box.WAKE_TEXT}}) + "\n"
    start = box.epoch("2026-12-08T00:00:00+00:00")
    path.write_text(row, encoding="utf-8")
    assert dispatch_canary.received_once(path, "parent", start, start + 30)
    assert not dispatch_canary.received_once(path, "other", start, start + 30)
    path.write_text(row * 2, encoding="utf-8")
    assert not dispatch_canary.received_once(path, "parent", start, start + 30)
