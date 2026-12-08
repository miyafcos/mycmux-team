"""The canary's cleanup closes only a tab it still owns (SK-r3-19).

Everything here is fake: the mycmux CLI the ledger calls, the bridge, and the ledger file.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

import dispatch_canary
import dispatch_ledger

SLUG = "261207-guard-canary-abc"
TAB = "pty-canary"
LIST = ("panes", "--all")
CLOSE = ("close-tab", "--session", TAB)


@pytest.fixture
def mycmux(monkeypatch):
    replies: dict = {}
    calls: list = []

    def run(command, *, check, capture_output, encoding, timeout):
        assert command[:5] == [sys.executable, "-B", "-X", "utf8", str(dispatch_ledger._MYCMUX_CLI)]
        args = tuple(command[5:])
        calls.append(args)
        assert args in replies, f"unexpected mycmux command: {args}"
        reply = replies[args]
        if isinstance(reply, BaseException):
            raise reply
        return subprocess.CompletedProcess(command, 0, stdout=json.dumps(reply), stderr="")

    monkeypatch.setattr(dispatch_ledger.subprocess, "run", run)
    for name in ("MYCMUX_PANE_SESSION_ID", "MYCMUX_RUNTIME_DIR", "MYCMUX_TERM_PROGRAM", "MYCMUX_TAB_ID",
                 "DISPATCH_LEDGER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(dispatch_ledger, "_ABSENCE_RECHECK_SECONDS", 0)
    replies[LIST] = {"panes": [{"tabs": [{"sessionId": TAB}]}]}
    replies[CLOSE] = {"closed": True}
    return replies, calls


class FakeBridge:
    def __init__(self, tabs):
        self.tabs = list(tabs)
        self.closed_by_cli = []

    def list_tabs(self):
        return {"sessions": [dict(tab) for tab in self.tabs]}


def canary_row(ledger_path):
    dispatch_ledger.append_record(ledger_path, {
        "slug": SLUG, "status": "open", "dir": str(ledger_path.parent), "cwd": str(ledger_path.parent),
        "tab_session_id": TAB, "tab_id": "tab-1", "guard_canary": True, "scenario": "startup"})


def cleanup(tmp_path, bridge, *, registered, launch_tab_id="tab-1", run_cli=None):
    result = {"passed": True, "closed": False}
    dispatch_canary.cleanup_canary(
        session=TAB, slug=SLUG, ledger_path=tmp_path / "ledger.jsonl", registered=registered,
        launch_tab_id=launch_tab_id, result=result, bridge=bridge, run_cli=run_cli)
    return result


def test_a_registered_trial_run_is_closed_through_the_shared_ledger_close(tmp_path, mycmux):
    replies, calls = mycmux
    canary_row(tmp_path / "ledger.jsonl")
    result = cleanup(tmp_path, FakeBridge([{"session_id": TAB}]), registered=True)
    assert result["passed"] is True and result["closed"] is True and result["close_path"] == "ledger"
    assert calls.count(CLOSE) == 1
    last = [json.loads(line) for line in (tmp_path / "ledger.jsonl").read_text(encoding="utf-8").splitlines()][-1]
    assert last["status"] == "closed" and last["event"] == "canary:closed" and last["canary_passed"] is True


@pytest.mark.parametrize("takeover", ["another-run", "mothership"])
def test_a_tab_the_parent_handed_to_another_run_is_not_closed_by_the_cleanup(tmp_path, mycmux, takeover):
    replies, calls = mycmux
    ledger_path = tmp_path / "ledger.jsonl"
    canary_row(ledger_path)
    other = {"slug": "261207-real-work", "status": "open", "tab_session_id": TAB, "dir": str(tmp_path),
             "cwd": str(tmp_path)}
    if takeover == "mothership":
        other["kind"] = "bokan"
    # 試しの席を実行中に、親が同じタブを別の便 (または母艦) として登録した
    with ledger_path.open("ab") as stream:
        stream.write((json.dumps({**other, "ts": "2026-12-07T12:00:00"}) + "\n").encode("utf-8"))
    before = ledger_path.read_bytes()
    result = cleanup(tmp_path, FakeBridge([{"session_id": TAB}]), registered=True)
    assert CLOSE not in calls and ledger_path.read_bytes() == before
    assert result["passed"] is False and result["closed"] is False and result["close_error"]


def test_a_launch_whose_registration_failed_is_closed_by_its_own_launch_info(tmp_path, mycmux):
    replies, calls = mycmux
    ledger_path = tmp_path / "ledger.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    bridge = FakeBridge([{"session_id": TAB, "tab_id": "tab-1"}])
    sent = []

    def run_cli(*args):
        sent.append(args)
        bridge.tabs = []
        return {"closed": True}

    result = cleanup(tmp_path, bridge, registered=False, run_cli=run_cli)
    assert result["passed"] is True and result["closed"] is True and result["close_path"] == "launch-info"
    assert sent == [("close-tab", "--session", TAB)] and calls == []
    assert ledger_path.read_bytes() == b""  # 登録の無い便に台帳の行は付けない


@pytest.mark.parametrize("problem", ["held-by-a-run", "calling-seat", "different-tab"])
def test_a_launch_without_a_registered_run_still_does_not_close_a_tab_it_cannot_prove_is_its_own(
    tmp_path, mycmux, monkeypatch, problem,
):
    ledger_path = tmp_path / "ledger.jsonl"
    ledger_path.write_text("", encoding="utf-8")
    entry = {"session_id": TAB, "tab_id": "tab-1"}
    if problem == "held-by-a-run":
        dispatch_ledger.append_record(ledger_path, {"slug": "261207-real-work", "status": "open",
                                                    "tab_session_id": TAB})
    if problem == "calling-seat":
        monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", TAB)
    if problem == "different-tab":
        entry["tab_id"] = "tab-other"
    sent = []
    result = cleanup(tmp_path, FakeBridge([entry]), registered=False, run_cli=lambda *a: sent.append(a) or {})
    assert sent == [] and result["passed"] is False and result["closed"] is False and result["close_error"]
