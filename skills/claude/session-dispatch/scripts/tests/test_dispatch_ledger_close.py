"""CLI tests for closing and reconciling dispatches against a simulated mycmux."""

import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from threading import Event, Thread, current_thread, main_thread

import pytest

import dispatch_ledger as ledger_cli


SLUG = "261205-example"
SPAWN = "2026-12-05T09:00:00"
TAB = "pty-example"
LIST = ("panes", "--all")
CLOSE = ("close-tab", "--session", TAB)


@pytest.fixture
def ledger(tmp_path):
    return tmp_path / "ledger.jsonl"


_FAKE = {}


@pytest.fixture(autouse=True)
def mycmux(monkeypatch):
    replies = {}
    calls = []
    _FAKE["replies"] = replies

    def run(command, *, check, capture_output, encoding, timeout):
        assert command[:5] == [
            sys.executable, "-B", "-X", "utf8", str(ledger_cli._MYCMUX_CLI),
        ]
        assert check and capture_output and encoding == "utf-8" and timeout > 0
        args = tuple(command[5:])
        calls.append(args)
        assert args in replies, f"unexpected mycmux command: {args}"
        reply = replies[args]
        if callable(reply):
            reply = reply()
        if isinstance(reply, BaseException):
            raise reply
        output = reply if isinstance(reply, str) else json.dumps(reply)
        return subprocess.CompletedProcess(command, 0, stdout=output, stderr="")

    monkeypatch.setattr(ledger_cli.subprocess, "run", run)
    # mycmux の席の中で走らせても、その席の値で判断が変わらないようにする
    monkeypatch.delenv("MYCMUX_PANE_SESSION_ID", raising=False)
    monkeypatch.delenv("MYCMUX_RUNTIME_DIR", raising=False)
    for name in ("MYCMUX_TERM_PROGRAM", "MYCMUX_TAB_ID", "DISPATCH_LEDGER"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(ledger_cli, "_ABSENCE_RECHECK_SECONDS", 0, raising=False)
    return replies, calls


def registry(*tabs):
    return {"panes": [{"tabs": list(tabs)}]}


def add_run(ledger, slug=SLUG, *, tab=TAB, spawn=SPAWN, status="open", **fields):
    record = {"slug": slug, "ts": spawn, "spawn_ts": spawn, "status": status, **fields}
    if tab is not None:
        record["tab_session_id"] = tab
    ledger_cli.append_record(ledger, record)


def cli(ledger, capsys, *args):
    code = ledger_cli.main(["--ledger", str(ledger), *args])
    captured = capsys.readouterr()
    if code:
        assert not captured.out
        return code, json.loads(captured.err)
    assert not captured.err
    return code, json.loads(captured.out)


def apply_reconcile(ledger, capsys, count, *options, live=None, fingerprint=None):
    """適用。--expect-fingerprint は下見の値を使う代わりに、今の台帳と一覧から同じ手順で出す。

    一覧が呼ぶたびに変わる試験は live (載っているタブの ID) か fingerprint を明示する。
    """
    if fingerprint is None:
        if live is None:
            listing = _FAKE["replies"][LIST]
            live = [tab["sessionId"] for pane in listing["panes"] for tab in pane["tabs"]]
        candidates, _ = ledger_cli._classify_for_reconcile(ledger_cli.load_dispatches(ledger), set(live))
        fingerprint = ledger_cli._candidate_fingerprint(candidates)
    return cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", str(count),
               "--expect-fingerprint", fingerprint, *options)


ANY_FINGERPRINT = "f" * 64


def fingerprint_of(ledger, *live):
    """今の台帳と、載っているタブ (live) から、下見が出す候補の照合値を出す。"""
    candidates, _ = ledger_cli._classify_for_reconcile(ledger_cli.load_dispatches(ledger), set(live))
    return ledger_cli._candidate_fingerprint(candidates)


def with_fingerprint(ledger, command, *live):
    if command[0] == "reconcile":
        return (*command, "--expect-fingerprint", fingerprint_of(ledger, *(live or ("pty-other",))))
    return command


def close(ledger, capsys, selector=("--tab-session-id", TAB)):
    return cli(ledger, capsys, "close", "--slug", SLUG, *selector)


@pytest.mark.parametrize("selector", [("--tab-session-id", TAB), ("--spawn-ts", SPAWN)])
def test_close_appends_one_row_after_confirmation(ledger, mycmux, capsys, selector):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux

    def confirm():
        # SK-r3-05: 要求を送る前に、タブの保留が独立した 1 行として保存されている (closed の行はまだ無い)
        assert ledger.read_bytes().startswith(before)
        pending = [json.loads(line) for line in ledger.read_bytes()[len(before):].splitlines()]
        assert [(row["event"], row["close_unknown_tab"]) for row in pending] == [("close-tab-pending", TAB)]
        return {"closed": True}

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: confirm})
    code, row = close(ledger, capsys, selector)
    assert code == 0
    assert calls == [LIST, CLOSE]
    assert row["status"] == "closed" and row["reason"] == "close-tab"
    assert row["tab_session_id"] == TAB and row["spawn_ts"] == SPAWN
    body = ledger.read_bytes()
    assert body.startswith(before) and row["wrote"] is True and row["tab_closed"] is True
    written = {key: value for key, value in row.items() if key not in {"wrote", "tab_closed"}}
    # 保留の行のあとに closed が 1 行だけ。closed の行が保留を解く (確定の応答)
    appended = [json.loads(line) for line in body[len(before):].splitlines()]
    assert [r.get("event") for r in appended] == ["close-tab-pending", None]
    assert appended[-1] == written and written["close_unknown_tab"] == ""

    code, reply = close(ledger, capsys, selector)
    assert code == 0 and reply["wrote"] is False and reply["tab_closed"] is False
    assert reply["reason"] == "already-closed"
    assert calls == [LIST, CLOSE] and ledger.read_bytes() == body


@pytest.mark.parametrize("reply", [
    subprocess.CalledProcessError(1, ["close-tab"]),
    {"closed": False, "effect": "needs_confirmation"},
    "{invalid close response",
])
def test_close_failure_leaves_the_run_open_and_the_tab_unmarked(ledger, mycmux, capsys, reply):
    # SK-r3-05 で期待を変えた。以前は「台帳のバイトが変わらない」。要求の前に保留を保存するので、確定した
    # 失敗のあとは「保留の行と解除の行だけが増え、便は open のまま・保留は残らない」
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: reply})

    code, response = close(ledger, capsys)
    assert code != 0 and "close-tab" in response["error"]
    assert calls == [LIST, CLOSE]
    body = ledger.read_bytes()
    assert body.startswith(before)
    assert [r.get("event") for r in _plain_ledger_rows(ledger)[1:]] == ["close-tab-pending", "close-tab-failed"]
    loaded = ledger_cli.load_result(ledger)
    assert [d.status for d in loaded.dispatches] == ["open"] and loaded.pending_close == {}


def test_close_targets_the_exact_tab_of_a_shared_slug_and_spawn_time(ledger, mycmux, capsys):
    other = "pty-other"
    add_run(ledger, tab=other, status="running")
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": other}, {"sessionId": TAB}),
                    CLOSE: {"closed": True}})

    code, row = close(ledger, capsys)
    assert code == 0 and row["tab_session_id"] == TAB
    assert calls == [LIST, CLOSE]
    assert {d.tab_session_id: d.status for d in ledger_cli.load_dispatches(ledger)} == {
        other: "running", TAB: "closed",
    }


@pytest.mark.parametrize("selector,reason", [
    (("--spawn-ts", SPAWN), "multiple runs"),
    (("--tab-session-id", "pty-unknown"), "matches=0"),
])
def test_close_refuses_unresolved_selection(ledger, mycmux, capsys, selector, reason):
    add_run(ledger)
    add_run(ledger, tab="pty-other", spawn="2026-12-05T09:30:00")
    before = ledger.read_bytes()
    _, calls = mycmux

    code, reply = close(ledger, capsys, selector)
    assert code != 0 and reason in reply["error"]
    assert calls == [] and ledger.read_bytes() == before


def test_close_refuses_a_run_without_a_tab_session_id(ledger, mycmux, capsys):
    add_run(ledger, tab=None)
    before = ledger.read_bytes()
    _, calls = mycmux

    code, reply = close(ledger, capsys, ("--spawn-ts", SPAWN))
    assert code != 0 and "tab_session_id" in reply["error"]
    assert calls == [] and ledger.read_bytes() == before


def test_close_marks_an_already_missing_tab_without_calling_close_tab(ledger, mycmux, capsys):
    add_run(ledger)
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, row = close(ledger, capsys)
    assert code == 0 and calls == [LIST, LIST]
    assert row["status"] == "closed" and row["reason"] == "tab-gone"
    assert row["wrote"] is True and row["tab_closed"] is False
    assert ledger_cli.load_dispatches(ledger)[0].rows[-1] == {
        key: value for key, value in row.items() if key not in {"wrote", "tab_closed"}
    }


@pytest.fixture
def reconcile_ledger(ledger, mycmux):
    add_run(ledger, tab="pty-absent", status="lost")
    add_run(ledger, "261205-exited", tab="pty-exited", status="done")
    add_run(ledger, "261205-alive", tab="pty-alive", status="running")
    add_run(ledger, "261205-declared", tab="pty-declared")
    add_run(ledger, "261205-no-tab", tab=None)
    add_run(ledger, "261205-closed", tab="pty-closed")
    ledger_cli.update_record(ledger, slug="261205-closed", status="closed")
    add_run(ledger, "261205-abandoned", tab="pty-abandoned", status="abandoned")
    add_run(ledger, "261205-legacy-closed", tab="pty-legacy", status="done-verified-closed")
    replies, _ = mycmux
    replies[LIST] = registry(
        {"sessionId": "pty-exited", "lifecycle": "exited"},
        {"sessionId": "pty-alive", "lifecycle": "alive"},
        {"sessionId": "pty-declared", "lifecycle": "declared"},
    )
    return ledger


def test_reconcile_dry_run_lists_missing_tabs_and_preserves_bytes(
    reconcile_ledger, mycmux, capsys, monkeypatch,
):
    before = reconcile_ledger.read_bytes()
    monkeypatch.setenv("DISPATCH_BIND_PANES_JSON", str(reconcile_ledger))
    code, reply = cli(reconcile_ledger, capsys, "reconcile")
    assert code == 0 and reply["dry_run"] is True
    assert reply["candidate_count"] == 1 and reply["listed_count"] == 3
    assert reply["no_tab_session_id_count"] == 1
    # done-verified-closed is already in CLOSED_STATUSES, so it is not re-closed.
    assert {d["tab_session_id"] for d in reply["candidates"]} == {"pty-absent"}
    assert reply["written_count"] == 0 and reply["backup_path"] is None
    assert mycmux[1] == [LIST]
    assert reconcile_ledger.read_bytes() == before
    assert list(reconcile_ledger.parent.iterdir()) == [reconcile_ledger]


def test_reconcile_apply_backs_up_before_appending_and_preserves_listed_tabs(
    reconcile_ledger, mycmux, capsys, monkeypatch,
):
    ledger = reconcile_ledger
    before = ledger.read_bytes()
    # Even a valid final line without an LF must remain intact.
    before = before.removesuffix(b"\n")
    ledger.write_bytes(before)
    original_backup = ledger.with_name(ledger.name + ledger_cli.BACKUP_SUFFIX)
    original_backup.write_bytes(b"older backup")
    append_rows = ledger_cli._write_lines

    def check_backup(path, rows, **options):
        backups = [p for p in ledger.parent.iterdir() if p not in {ledger, original_backup}]
        assert len(backups) == 1 and backups[0].read_bytes() == before
        assert ledger.read_bytes() == before
        append_rows(path, rows, **options)

    monkeypatch.setattr(ledger_cli, "_write_lines", check_backup)
    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code == 0 and reply["dry_run"] is False and reply["written_count"] == 1
    backup = ledger.parent / reply["backup_path"]
    assert backup.parent == ledger.parent and backup.read_bytes() == before
    assert backup.name.startswith("ledger.jsonl.bak-") and backup.name.endswith("-reconcile")
    assert original_backup.read_bytes() == b"older backup"

    body = ledger.read_bytes()
    assert body.startswith(before + b"\n")
    updates = [json.loads(line) for line in body[len(before):].splitlines() if line]
    assert {row["tab_session_id"] for row in updates} == {"pty-absent"}
    for row in updates:
        assert row["status"] == "closed" and row["reason"] == "tab-gone-reconcile"
        assert row["checked_at"] == row["ts"] == reply["checked_at"]

    statuses = {d.tab_session_id: d.status for d in ledger_cli.load_dispatches(ledger)}
    assert statuses["pty-exited"] == "done"
    assert statuses["pty-alive"] == "running"
    assert statuses["pty-legacy"] == "done-verified-closed"
    assert statuses["pty-declared"] == statuses[None] == "open"

    code, no_op = apply_reconcile(ledger, capsys, 0)
    assert code == 0 and no_op["written_count"] == 0 and no_op["backup_path"] is None
    assert mycmux[1] == [LIST, LIST, LIST, LIST] and ledger.read_bytes() == body


@pytest.mark.parametrize("bad_list", [
    subprocess.TimeoutExpired(["panes", "--all"], 45),
    subprocess.CalledProcessError(1, ["panes", "--all"]),
    FileNotFoundError("mycmux CLI unavailable"),
    "{invalid list",
    {"sessions": []},
    {"panes": [{"tabs": None}]},
    registry({}),
    registry({"sessionId": TAB}, {"sessionId": TAB}),
])
def test_reconcile_list_failure_leaves_ledger_and_backups_untouched(
    ledger, mycmux, capsys, bad_list,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = bad_list

    code, reply = apply_reconcile(ledger, capsys, 1, fingerprint=ANY_FINGERPRINT)
    assert code != 0 and "mycmux panes" in reply["error"]
    assert calls == [LIST] and ledger.read_bytes() == before
    assert list(ledger.parent.iterdir()) == [ledger]


def test_reconcile_does_not_apply_a_snapshot_if_the_ledger_changes(
    ledger, mycmux, capsys,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux

    def append_during_listing():
        if calls == [LIST]:
            ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="running")
        # 空の一覧は別の止め (registry_problem) に当たるので、ほかのタブを 1 つ載せる
        return registry({"sessionId": "pty-other"})

    replies[LIST] = append_during_listing
    code, reply = apply_reconcile(ledger, capsys, 1, live=["pty-other"])
    assert code != 0 and "ledger changed" in reply["error"]
    assert calls == [LIST, LIST] and len(ledger.read_bytes().splitlines()) == 2
    assert ledger.read_bytes().startswith(before)
    assert ledger_cli.load_dispatches(ledger)[0].status == "running"
    assert list(ledger.parent.iterdir()) == [ledger]


# --- 2026-12-05 点検の指摘 1・2・4 の止め ----------------------------------------


def test_reconcile_apply_refuses_an_empty_registry(ledger, mycmux, capsys):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry()

    code, dry = cli(ledger, capsys, "reconcile")
    assert code == 0 and dry["registry_problem"] and dry["candidate_count"] == 1
    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code != 0 and "no tabs" in reply["error"]
    assert calls == [LIST, LIST] and ledger.read_bytes() == before
    assert list(ledger.parent.iterdir()) == [ledger]


def test_reconcile_apply_refuses_when_the_calling_seat_is_not_listed(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "pty-caller")

    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code != 0 and "own tab" in reply["error"]
    assert ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]

    replies[LIST] = registry({"sessionId": "pty-other"}, {"sessionId": "pty-caller"})
    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code == 0 and reply["written_count"] == 1 and reply["registry_problem"] is None


def test_reconcile_apply_refuses_another_mycmux_runtime(ledger, mycmux, capsys, monkeypatch, tmp_path):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path / ".mycmux-profile"))

    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code != 0 and "MYCMUX_RUNTIME_DIR" in reply["error"]
    assert ledger.read_bytes() == before

    # 既定の場所なら、末尾の区切りが付いていても同じ mycmux とみなす
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(ledger_cli.Path.home() / ".mycmux") + ledger_cli.os.sep)
    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code == 0 and reply["written_count"] == 1


def test_reconcile_apply_respects_the_candidate_cap(ledger, mycmux, capsys):
    for index in range(ledger_cli.MAX_RECONCILE_CANDIDATES + 1):
        add_run(ledger, f"261205-cap-{index}", tab=f"pty-gone-{index}")
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, reply = apply_reconcile(ledger, capsys, ledger_cli.MAX_RECONCILE_CANDIDATES + 1)
    assert code != 0 and f"exceed --max-candidates {ledger_cli.MAX_RECONCILE_CANDIDATES}" in reply["error"]
    assert ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]

    raised_cap = ledger_cli.MAX_RECONCILE_CANDIDATES + 1
    code, reply = apply_reconcile(ledger, capsys, raised_cap, "--max-candidates", str(raised_cap))
    assert code == 0 and reply["written_count"] == ledger_cli.MAX_RECONCILE_CANDIDATES + 1


def test_close_refuses_a_tab_gone_close_when_the_registry_is_unreliable(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry()
    code, reply = close(ledger, capsys)
    assert code != 0 and "no tabs" in reply["error"] and calls == [LIST]
    assert ledger.read_bytes() == before

    replies[LIST] = registry({"sessionId": "pty-other"})
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "pty-caller")
    code, reply = close(ledger, capsys)
    assert code != 0 and "own tab" in reply["error"] and calls == [LIST, LIST]
    assert ledger.read_bytes() == before

    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(ledger.parent / ".mycmux-profile"))
    code, reply = close(ledger, capsys)
    assert code != 0 and "MYCMUX_RUNTIME_DIR" in reply["error"] and calls == [LIST, LIST, LIST]
    assert ledger.read_bytes() == before


def test_close_refuses_to_close_a_tab_another_open_run_uses(ledger, mycmux, capsys):
    add_run(ledger)
    add_run(ledger, "261206-next-job", spawn="2026-12-06T09:00:00")
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": TAB})
    code, reply = close(ledger, capsys)
    assert code != 0 and "261206-next-job" in reply["error"]
    assert calls == [LIST] and ledger.read_bytes() == before

    # タブがもう無いなら close-tab は撃たないので、この便だけ閉じてよい
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, row = close(ledger, capsys)
    assert code == 0 and row["reason"] == "tab-gone" and calls == [LIST, LIST, LIST]


@pytest.mark.parametrize("own", ["calling seat", "mothership"])
def test_close_refuses_the_calling_seat_and_mothership_tabs(ledger, mycmux, capsys, monkeypatch, own):
    if own == "calling seat":
        add_run(ledger)
        monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", TAB)
    else:
        ledger_cli.append_record(ledger, {"slug": SLUG, "ts": SPAWN, "spawn_ts": SPAWN, "status": "open",
                                          "tab_session_id": TAB, "kind": "bokan"})
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": TAB})
    code, reply = close(ledger, capsys)
    assert code != 0 and own in reply["error"]
    assert calls == [LIST] and ledger.read_bytes() == before


def test_r2_reconcile_keeps_tabs_seen_in_either_listing(ledger, mycmux, capsys):
    add_run(ledger)
    add_run(ledger, "261205-first", tab="pty-first-list")
    add_run(ledger, "261205-second", tab="pty-second-list")
    replies, calls = mycmux
    listings = iter([registry({"sessionId": "pty-first-list"}), registry({"sessionId": "pty-second-list"})])
    replies[LIST] = lambda: next(listings)

    code, reply = apply_reconcile(ledger, capsys, 1, live=["pty-first-list", "pty-second-list"])

    assert code == 0 and calls == [LIST, LIST]
    assert reply["listed_count"] == 2 and reply["written_count"] == 1
    assert {d.tab_session_id: d.status for d in ledger_cli.load_dispatches(ledger)} == {
        TAB: "closed", "pty-first-list": "open", "pty-second-list": "open",
    }


def test_r2_close_stops_if_the_tab_appears_in_the_second_listing(ledger, mycmux, capsys):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    listings = iter([registry({"sessionId": "pty-other"}), registry({"sessionId": TAB})])
    replies[LIST] = lambda: next(listings)

    code, reply = close(ledger, capsys)

    assert code == 2 and "second" in reply["error"]
    assert calls == [LIST, LIST] and ledger.read_bytes() == before


@pytest.mark.parametrize("command", [
    ("reconcile", "--apply", "--expect-candidates", "1"), ("close", "--slug", SLUG, "--tab-session-id", TAB),
])
def test_r2_second_listing_must_pass_the_registry_guard(ledger, mycmux, capsys, monkeypatch, command):
    add_run(ledger)
    before = ledger.read_bytes()
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "pty-caller")
    replies, calls = mycmux
    listings = iter([registry({"sessionId": "pty-caller"}), registry({"sessionId": "pty-other"})])
    replies[LIST] = lambda: next(listings)

    code, reply = cli(ledger, capsys, *with_fingerprint(ledger, command, "pty-caller"))

    assert code == 2 and "own tab" in reply["error"]
    assert calls == [LIST, LIST] and ledger.read_bytes() == before
    assert list(ledger.parent.iterdir()) == [ledger]


def test_r2_close_reports_write_and_keeps_previous_status_and_explicit_done_path(
    ledger, mycmux, capsys, tmp_path,
):
    done = tmp_path / "DONE.md"
    done.write_text("done\n", encoding="utf-8")
    add_run(ledger, status="blocked", done_path=str(done))
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, reply = close(ledger, capsys)

    assert code == 0 and reply["wrote"] is True
    row = ledger_cli.load_dispatches(ledger)[0].rows[-1]
    assert row["previous_status"] == "blocked" and row["done_file_exists"] is True


def test_r2_reconcile_counts_review_candidates_and_records_what_was_closed(ledger, mycmux, capsys, tmp_path):
    reviewed = tmp_path / "with-done"
    reviewed.mkdir()
    (reviewed / "DONE.md").write_text("done\n", encoding="utf-8")
    missing = tmp_path / "without-done"
    missing.mkdir()
    runs = [
        ("open-done", "open", str(reviewed), True),
        ("running-done", "running", str(reviewed), True),
        ("blocked-done", "blocked", str(reviewed), True),
        ("open-missing", "open", str(missing), False),
        ("reported-done", "done", None, None),
        ("close-failed", "close_failed", None, None),
        ("lost-done", "lost", str(reviewed), True),
        ("unknown-done", "open", None, None),
    ]
    for name, status, directory, _ in runs:
        add_run(ledger, f"261205-{name}", tab=f"pty-{name}", status=status, dir=directory)
    add_run(ledger, "261205-listed", tab="pty-listed", status="done")
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-listed"})
    before = ledger.read_bytes()

    code, dry = cli(ledger, capsys, "reconcile")
    assert code == 0 and dry["needs_review_count"] == 6 and dry["candidate_count"] == len(runs)
    assert ledger.read_bytes() == before

    code, reply = apply_reconcile(ledger, capsys, len(runs), "--allow-needs-review")
    assert code == 0 and reply["needs_review_count"] == 6 and reply["written_count"] == len(runs)
    rows = [json.loads(line) for line in ledger.read_bytes()[len(before):].splitlines()]
    assert {r["slug"]: (r["previous_status"], r["done_file_exists"]) for r in rows} == {
        f"261205-{name}": (status, done_exists) for name, status, _, done_exists in runs
    }


def test_r2_spawn_only_update_belongs_to_the_original_run(ledger, capsys):
    add_run(ledger)
    code, _ = cli(ledger, capsys, "update", "--slug", SLUG, "--spawn-ts", SPAWN,
                  "--tab-session-id", "pty-resumed", "--set", "note=resumed_after_app_crash_2250")
    assert code == 0
    code, row = cli(ledger, capsys, "update", "--slug", SLUG, "--spawn-ts", SPAWN, "--status", "closed")
    assert code == 0 and "tab_session_id" not in row

    original, resumed = ledger_cli.load_dispatches(ledger)
    assert original.tab_session_id == TAB and original.status == "closed"
    assert original.get("note") is None and original.rows[-1] == row
    assert resumed.tab_session_id == "pty-resumed" and resumed.status == ""
    assert resumed.get("note") == "resumed_after_app_crash_2250"


def test_r2_a_parallel_close_can_finish_during_a_15_second_listing(ledger, mycmux, capsys):
    add_run(ledger)
    replies, _ = mycmux
    listing_started = Event()
    listing_finished = Event()
    listing = registry({"sessionId": TAB})

    def list_tabs():
        if current_thread() is not main_thread() and not listing_started.is_set():
            listing_started.set()
            time.sleep(15)
            listing_finished.set()
        return listing

    replies.update({LIST: list_tabs, CLOSE: {"closed": True}})
    with ThreadPoolExecutor(max_workers=1) as worker:
        slow = worker.submit(ledger_cli._run_reconcile, ledger, apply=True, expect_candidates=0,
                              expect_fingerprint=ledger_cli._candidate_fingerprint([]))
        assert listing_started.wait(timeout=5)
        code, reply = close(ledger, capsys)
        finished_during_listing = not listing_finished.is_set()
        assert slow.result(timeout=20)["written_count"] == 0

    assert code == 0 and reply["wrote"] is True and finished_during_listing


def test_r2_close_tab_holds_the_ledger_lock_so_no_other_writer_can_take_the_tab(
    ledger, mycmux, capsys, monkeypatch,
):
    # 2026-12-07 SK-r1-04 で向きを変えた。以前は「close-tab の間は鍵を持たない」だったが、
    # 持ち主の確かめから要求・closed の追記までを一続きにするため、要求の間は鍵を持つ。
    add_run(ledger)
    replies, _ = mycmux
    monkeypatch.setattr(ledger_cli, "_BIND_LOCK_TIMEOUT", 0)
    outcome = []

    def close_tab():
        def other_writer():
            try:
                with ledger_cli._bind_lock(ledger):
                    outcome.append("got the lock")
            except ValueError as exc:
                outcome.append(str(exc))

        worker = Thread(target=other_writer)
        worker.start()
        worker.join(10)
        return {"closed": True}

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: close_tab})
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["wrote"] is True
    assert outcome and "timed out waiting for the ledger bind lock" in outcome[0]


@pytest.mark.parametrize("result", [{"closed": True}, subprocess.CalledProcessError(1, ["close-tab"])])
def test_r2_close_returns_already_closed_if_the_run_closed_while_waiting(ledger, mycmux, capsys, result):
    add_run(ledger)
    replies, _ = mycmux

    def other_close_finishes_first():
        ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="closed")
        return result

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: other_close_finishes_first})
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["wrote"] is False and reply["reason"] == "already-closed"
    # SK-r3-05: 保留の行 (要求の前)・他の書き手の closed・保留の解除の行。closed の行はこの close が足さない
    rows = ledger_cli.load_dispatches(ledger)[0].rows
    assert [r.get("event") for r in rows] == [None, "close-tab-pending", None, "close-tab-settled"]
    assert [r["status"] for r in rows if "status" in r] == ["open", "closed"]
    assert ledger_cli.load_result(ledger).pending_close == {}


def test_r2_close_rechecks_tab_ownership_after_the_listing(ledger, mycmux, capsys):
    add_run(ledger)
    replies, calls = mycmux

    def start_another_run():
        add_run(ledger, "261205-tab-reused", spawn="2026-12-05T09:01:00")
        return registry({"sessionId": TAB})

    replies.update({LIST: start_another_run, CLOSE: {"closed": True}})
    code, reply = close(ledger, capsys)
    assert code == 2 and "261205-tab-reused" in reply["error"]
    assert calls == [LIST] and all(not d.closed for d in ledger_cli.load_dispatches(ledger))


def test_r2_close_checks_for_an_append_before_its_write(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    def stamp_after_other_writer():
        ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="running", ledger_ts=SPAWN)
        return SPAWN

    monkeypatch.setattr(ledger_cli, "local_timestamp", stamp_after_other_writer)
    code, reply = close(ledger, capsys)
    assert code == 2 and "ledger changed" in reply["error"]
    assert [r["status"] for r in ledger_cli.load_dispatches(ledger)[0].rows] == ["open", "running"]


@pytest.mark.parametrize("command", [
    ("reconcile", "--apply", "--expect-candidates", "1"), ("close", "--slug", SLUG, "--tab-session-id", TAB),
])
def test_r2_interleaved_append_is_reported_after_writing(ledger, mycmux, capsys, monkeypatch, command):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    write_lines = ledger_cli._write_lines

    def interleave(path, rows, **options):
        write_lines(path, [{"slug": SLUG, "tab_session_id": TAB, "status": "running"}])
        write_lines(path, rows, **options)

    monkeypatch.setattr(ledger_cli, "_write_lines", interleave)
    code, reply = cli(ledger, capsys, *with_fingerprint(ledger, command))
    assert code == 2 and "ledger append verification failed" in reply["error"]
    assert ledger.read_bytes().startswith(before)
    assert [r["status"] for r in ledger_cli.load_dispatches(ledger)[0].rows] == ["open", "running", "closed"]


def test_r2_reconcile_reports_truncated_rows_after_append(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    add_run(ledger, "261205-next", tab="pty-next")
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    write_lines = ledger_cli._write_lines

    def truncate_last_row(path, rows, **options):
        first, _ = rows
        write_lines(path, [first], **options)
        with path.open("ab") as stream:
            stream.write(b'{"slug":')

    monkeypatch.setattr(ledger_cli, "_write_lines", truncate_last_row)
    code, reply = apply_reconcile(ledger, capsys, 2)
    assert code == 2 and "ledger append verification failed" in reply["error"]
    assert "some rows could not be verified" in reply["error"]
    assert ledger.read_bytes().startswith(before) and ledger.read_bytes().endswith(b'{"slug":')
    assert ledger_cli.load_result(ledger).unparsable_lines == [4]


@pytest.mark.parametrize("command", [LIST, CLOSE])
def test_r2_mycmux_error_includes_the_stderr_tail(ledger, mycmux, capsys, command):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, _ = mycmux
    stderr = "earlier output\n" + ("x" * 300) + "\nsocket refused\n"
    replies[LIST] = registry({"sessionId": TAB})
    replies[command] = subprocess.CalledProcessError(1, command, stderr=stderr)

    code, reply = close(ledger, capsys)
    assert code == 2 and reply["error"].endswith(stderr.strip()[-300:])
    assert "earlier output" not in reply["error"]
    if command == LIST:
        assert ledger.read_bytes() == before
    else:
        # SK-r3-05: 要求を送ったあとの確定した失敗。保留の行と解除の行が増え、便は open のまま
        assert ledger.read_bytes().startswith(before) and ledger_cli.load_result(ledger).pending_close == {}
        assert [d.status for d in ledger_cli.load_dispatches(ledger)] == ["open"]


@pytest.mark.parametrize("listed", [True, False])
def test_r2_close_refuses_old_run_while_a_newer_run_of_the_slug_is_open(ledger, mycmux, capsys, listed):
    add_run(ledger, tab="pty-newer", spawn="2026-12-05T09:01:00", status="running")
    add_run(ledger)
    replies, calls = mycmux
    listed_id = TAB if listed else "pty-newer"
    replies.update({LIST: registry({"sessionId": listed_id}), CLOSE: {"closed": True}})
    before = ledger.read_bytes()

    code, reply = close(ledger, capsys)
    assert code == 2 and "newer open run" in reply["error"]
    assert CLOSE not in calls and ledger.read_bytes() == before

    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id="pty-newer", status="closed")
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["wrote"] is True


@pytest.mark.parametrize("newer_tab", ["pty-newer", None])
def test_r2_reconcile_counts_old_runs_excluded_by_a_newer_open_run(ledger, mycmux, capsys, newer_tab):
    add_run(ledger)
    add_run(ledger, tab=newer_tab, spawn="2026-12-05T09:01:00", status="running")
    add_run(ledger, "261205-gone", tab="pty-gone")
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-newer"})
    before = ledger.read_bytes()

    code, reply = cli(ledger, capsys, "reconcile")
    assert code == 0 and reply["superseded_count"] == 1 and reply["candidate_count"] == 1
    assert ledger.read_bytes() == before

    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code == 0 and reply["superseded_count"] == reply["written_count"] == 1
    assert ledger_cli.load_dispatches(ledger)[0].status == "open"
    assert [r["slug"] for r in map(json.loads, ledger.read_bytes()[len(before):].splitlines())] == ["261205-gone"]


@pytest.mark.parametrize("older, newer", [
    (
        "2026-12-05T12:00:00",
        (datetime(2026, 12, 5, 12).astimezone(timezone.utc) + timedelta(hours=1))
        .isoformat().replace("+00:00", "Z"),
    ),
    ("2026-12-05T12:00:00+09:00", "2026-12-05T10:00:00.123456+00:00"),
    ("2026-12-05T12:00:00+09:00", "2026-12-05T03:00:00Z"),  # same instant, later row
])
def test_r2b_orders_utc_and_local_spawn_times(ledger, mycmux, capsys, older, newer):
    add_run(ledger, tab="pty-older", spawn=older)
    add_run(ledger, spawn=newer, status="running")
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = cli(ledger, capsys, "reconcile")
    assert code == 0 and reply["superseded_count"] == 1 and reply["candidate_count"] == 0

    code, reply = close(ledger, capsys)
    assert code == 0 and reply["reason"] == "close-tab" and calls == [LIST, LIST, CLOSE]


def test_r2b_unreadable_spawn_time_uses_ledger_order(ledger, mycmux, capsys):
    add_run(ledger, tab="pty-older", spawn="2026-12-05T20:0x")
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code == 0 and reply["reason"] == "close-tab" and calls == [LIST, CLOSE]


def test_r2b_reconcile_preserves_listed_and_superseded_siblings(ledger, mycmux, capsys):
    add_run(ledger, tab="pty-old-alive", status="running")
    add_run(ledger, spawn="2026-12-05T10:00:00")
    add_run(ledger, "261205-gone-pair", tab="pty-old-gone")
    add_run(ledger, "261205-gone-pair", tab="pty-new-gone", spawn="2026-12-05T10:00:00")
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": "pty-old-alive"})

    code, dry = cli(ledger, capsys, "reconcile")
    assert code == 0 and [d["tab_session_id"] for d in dry["candidates"]] == ["pty-new-gone"]
    assert dry["candidate_count"] == dry["sibling_alive_count"] == dry["superseded_count"] == 1

    code, applied = apply_reconcile(ledger, capsys, dry["candidate_count"])
    assert code == 0 and applied["written_count"] == 1 and applied["sibling_alive_count"] == 1
    assert calls == [LIST, LIST, LIST]
    assert {d.tab_session_id: d.status for d in ledger_cli.load_dispatches(ledger)} == {
        "pty-old-alive": "running", TAB: "open", "pty-old-gone": "open", "pty-new-gone": "closed",
    }


@pytest.mark.parametrize("older_seen_first", [True, False])
def test_r2b_close_warns_about_an_older_sibling_listed_in_either_snapshot(
    ledger, mycmux, capsys, older_seen_first,
):
    add_run(ledger, tab="pty-old-alive", status="running")
    add_run(ledger, spawn="2026-12-05T10:00:00")
    replies, calls = mycmux
    snapshots = [registry({"sessionId": "pty-old-alive"}), registry({"sessionId": "pty-unrelated"})]
    listings = iter(snapshots if older_seen_first else reversed(snapshots))
    replies[LIST] = lambda: next(listings)

    code, reply = close(ledger, capsys)

    assert code == 0 and reply["reason"] == "tab-gone" and calls == [LIST, LIST]
    assert "pty-old-alive" in reply["warning"] and reply["tab_closed"] is False
    older, newer = ledger_cli.load_dispatches(ledger)
    assert older.status == "running" and newer.status == "closed" and "warning" not in newer.rows[-1]


@pytest.mark.parametrize("confirmed", [True, False])
def test_r2b_already_closed_reports_whether_close_tab_was_confirmed(ledger, mycmux, capsys, confirmed):
    add_run(ledger)
    replies, _ = mycmux

    def other_writer_closes_ledger():
        ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="closed")
        return {"closed": confirmed, "effect": "closed" if confirmed else "needs_confirmation"}

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: other_writer_closes_ledger})
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["reason"] == "already-closed" and reply["wrote"] is False
    assert reply["tab_closed"] is confirmed
    if not confirmed:
        assert "needs_confirmation" in reply["close_tab_error"]
    # SK-r3-05: 保留の行・他の書き手の closed・保留の解除の行 (旧: 2 行)
    rows = ledger_cli.load_dispatches(ledger)[0].rows
    assert [r.get("event") for r in rows] == [None, "close-tab-pending", None, "close-tab-settled"]
    assert ledger_cli.load_result(ledger).pending_close == {}


def test_r2b_close_verification_error_reports_rows_already_written(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    replies, _ = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    write_lines = ledger_cli._write_lines

    def interleave(path, rows, **options):
        write_lines(path, [{"slug": "261205-peer", "status": "running"}])
        write_lines(path, rows, **options)

    monkeypatch.setattr(ledger_cli, "_write_lines", interleave)
    code, reply = close(ledger, capsys)
    assert code == 2 and "closed rows were written" in reply["error"]
    assert "ledger append verification failed" in reply["error"] and reply["tab_closed"] is True
    assert ledger_cli.load_dispatches(ledger)[0].status == "closed"


@pytest.mark.parametrize("stage", ["before-append", "after-append"])
def test_r2b_reconcile_errors_name_the_backup_after_it_is_written(
    ledger, mycmux, capsys, monkeypatch, stage,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    encode_lines = ledger_cli._encode_lines
    write_lines = ledger_cli._write_lines

    def append_from_peer(path):
        write_lines(path, [{"slug": "261205-peer", "status": "running"}])

    if stage == "before-append":
        raced = False

        def interrupted_encoding(rows):
            nonlocal raced
            if not raced:
                raced = True
                append_from_peer(ledger)
            return encode_lines(rows)

        monkeypatch.setattr(ledger_cli, "_encode_lines", interrupted_encoding)
    else:
        def interleave(path, rows, **options):
            append_from_peer(path)
            write_lines(path, rows, **options)

        monkeypatch.setattr(ledger_cli, "_write_lines", interleave)

    code, reply = apply_reconcile(ledger, capsys, 1)
    backup, = ledger.parent.glob(ledger.name + ".bak-*-reconcile")
    assert code == 2 and str(backup) in reply["error"] and backup.read_bytes() == before
    assert ledger_cli.load_dispatches(ledger)[0].closed == (stage == "after-append")
    if stage == "after-append":
        assert "closed rows were written" in reply["error"] and "ledger append verification failed" in reply["error"]
    else:
        assert "ledger changed before appending" in reply["error"]


def test_r2b_lost_run_with_done_is_a_review_candidate(ledger, mycmux, capsys, tmp_path):
    (tmp_path / "DONE.md").write_text("done\n", encoding="utf-8")
    add_run(ledger, status="lost", dir=str(tmp_path))
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, reply = cli(ledger, capsys, "reconcile")

    assert code == 0 and reply["needs_review_count"] == reply["candidate_count"] == 1


@pytest.mark.parametrize("newer_tab", ["pty-newer", None])
def test_r2b_close_refusal_identifies_newer_run_and_gives_recovery_commands(
    ledger, mycmux, capsys, newer_tab,
):
    add_run(ledger)
    spawn = "2026-12-05T10:00:00"
    add_run(ledger, tab=newer_tab, spawn=spawn)
    before = ledger.read_bytes()

    code, reply = close(ledger, capsys)

    assert code == 2 and "newer open run" in reply["error"] and SLUG in reply["error"]
    if newer_tab is None:
        assert spawn in reply["error"] and f"update --slug {SLUG} --spawn-ts " in reply["error"]
    else:
        assert newer_tab in reply["error"] and f"close --slug {SLUG} --tab-session-id " in reply["error"]
    assert f"update --slug {SLUG} --tab-session-id " in reply["error"]
    assert mycmux[1] == [] and ledger.read_bytes() == before


def test_r2b_apply_requires_expected_count_before_listing(ledger, mycmux, capsys):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, reply = cli(ledger, capsys, "reconcile", "--apply")

    assert code == 2 and "--expect-candidates" in reply["error"]
    assert calls == [] and ledger.read_bytes() == before
    assert list(ledger.parent.iterdir()) == [ledger]


@pytest.mark.parametrize("more_candidates", [True, False])
def test_r2b_apply_refuses_a_count_that_differs_from_the_dry_run(ledger, mycmux, capsys, more_candidates):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    tab_listed = registry({"sessionId": "pty-other"}, {"sessionId": TAB})
    tab_missing = registry({"sessionId": "pty-other"})
    replies[LIST] = tab_listed if more_candidates else tab_missing
    code, dry = cli(ledger, capsys, "reconcile")
    assert code == 0 and dry["candidate_count"] == (0 if more_candidates else 1)
    replies[LIST] = tab_missing if more_candidates else tab_listed

    code, reply = apply_reconcile(ledger, capsys, dry["candidate_count"])

    assert code == 2 and "candidate count changed" in reply["error"]
    assert calls == [LIST, LIST, LIST] and ledger.read_bytes() == before
    assert list(ledger.parent.iterdir()) == [ledger]


def test_r2b_apply_requires_opt_in_if_a_candidate_needs_review(ledger, mycmux, capsys):
    add_run(ledger, status="done")
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})

    code, reply = apply_reconcile(ledger, capsys, 1)
    assert code == 2 and "--allow-needs-review" in reply["error"]
    assert ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]

    code, reply = apply_reconcile(ledger, capsys, 1, "--allow-needs-review")
    assert code == 0 and reply["written_count"] == reply["needs_review_count"] == 1


def test_r2b_cleanup_guides_cover_the_apply_checks_and_close_recovery():
    skill = Path(__file__).resolve().parents[2]
    guide_text = (skill / "references/dispatch-guide.md").read_text(encoding="utf-8")
    skill_text = (skill / "SKILL.md").read_text(encoding="utf-8")
    step = skill_text.split("5. **\u7247\u4ed8\u3051**", 1)[1].split("\n\n", 1)[0]
    guide = guide_text.split("## \u7247\u4ed8\u3051", 1)[1].split("\n## ", 1)[0]
    assert len(skill_text.splitlines()) <= 120
    for section in (step, guide):
        for term in (
            "--expect-candidates", "--allow-needs-review", "registry_problem",
            "superseded_count", "sibling_alive_count", "newer open run",
            "ledger changed", "close-tab succeeded", "tab appeared in the second listing",
            "needs_review_count", "done_file_exists", "close_failed", "lost", "tab_closed",
            "--spawn-ts", "19\u6587\u5b57", "3\u79d2",
            # 2026-12-07 \u70b9\u691c (SK-r1-05/07/08/10)
            "--expect-fingerprint", "candidates_fingerprint", "--max-candidates", "DISPATCH_LEDGER", "DONE_01.md",
        ):
            assert term in section, term
        assert "\u5bfe\u8c61\u5916\u3002 \x60" not in section


# --- 2026-12-07 配布前点検 (SK-r1) の再現 ----------------------------------------
# 点検の再現の並びをそのまま試験にした。番号は点検の指摘番号 (SK-r1-NN)。


def _plain_ledger_rows(ledger):
    return [json.loads(line) for line in ledger.read_bytes().splitlines() if line.strip()]


def test_sk_r1_01_a_later_mothership_row_outranks_an_older_childs_row_of_the_same_tab(
    ledger, mycmux, capsys,
):
    # 同じタブ T の物理の行順: 便 A (open)・便 B (子・open)・B の closed・A の kind=bokan
    peer = "261205-peer"
    add_run(ledger)
    add_run(ledger, peer, kind="child", spawn="2026-12-05T09:10:00")
    ledger_cli.update_record(ledger, slug=peer, tab_session_id=TAB, status="closed")
    ledger_cli.append_record(ledger, {"slug": SLUG, "ts": SPAWN, "spawn_ts": SPAWN, "status": "open",
                                      "tab_session_id": TAB, "kind": "bokan"})
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "mothership" in reply["error"]
    assert calls == [LIST] and ledger.read_bytes() == before


@pytest.mark.parametrize("problem", ["runtime", "own-missing"])
def test_sk_r1_02_a_listed_tab_in_an_unreliable_registry_is_not_closed(
    ledger, mycmux, capsys, monkeypatch, tmp_path, problem,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    # 対象のタブ T は一覧に載っている (別プロファイルに同じレイアウトを復元した場合)
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    if problem == "runtime":
        monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path / ".mycmux-profile"))
        reason = "MYCMUX_RUNTIME_DIR"
    else:
        monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "pty-caller")
        reason = "own tab"

    code, reply = close(ledger, capsys)
    assert code != 0 and reason in reply["error"] and reply["tab_closed"] is False
    assert CLOSE not in calls and calls == [LIST] and ledger.read_bytes() == before


def _in_mycmux(monkeypatch, tab_id="tab-caller"):
    monkeypatch.setenv("MYCMUX_TERM_PROGRAM", "mycmux")
    monkeypatch.setenv("MYCMUX_TAB_ID", tab_id)


def test_sk_r1_03_the_tab_of_the_calling_seat_is_protected_by_its_tab_id(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    before = ledger.read_bytes()
    _in_mycmux(monkeypatch)  # MYCMUX_PANE_SESSION_ID だけが引き継がれない子プロセス
    replies, calls = mycmux
    replies.update({LIST: registry({"id": "tab-caller", "sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "calling seat's own tab" in reply["error"] and "identified" not in reply["error"]
    assert calls == [LIST] and ledger.read_bytes() == before


def test_sk_r1_03_no_close_tab_request_when_the_calling_seat_cannot_be_identified(
    ledger, mycmux, capsys, monkeypatch,
):
    add_run(ledger)
    before = ledger.read_bytes()
    _in_mycmux(monkeypatch)
    replies, calls = mycmux
    # MYCMUX_TAB_ID に当たるタブが一覧に無い。自分の席を決められない
    replies.update({LIST: registry({"id": "tab-other", "sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "identified" in reply["error"] and reply["tab_closed"] is False
    assert CLOSE not in calls and ledger.read_bytes() == before

    # 台帳だけの扱い (タブが既に無い) は今のまま
    replies[LIST] = registry({"id": "tab-other", "sessionId": "pty-other"})
    code, row = close(ledger, capsys)
    assert code == 0 and row["reason"] == "tab-gone" and row["tab_closed"] is False


def test_sk_r1_03_outside_mycmux_the_close_is_not_blocked_by_a_missing_seat_id(ledger, mycmux, capsys):
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    code, row = close(ledger, capsys)
    assert code == 0 and row["reason"] == "close-tab" and calls == [LIST, CLOSE]


def test_sk_r1_04_the_tab_cannot_be_handed_to_another_run_while_close_tab_is_in_flight(
    ledger, mycmux, capsys,
):
    add_run(ledger)
    replies, calls = mycmux
    seen = {}

    def other_run_takes_the_tab():
        worker = Thread(target=lambda: ledger_cli.append_record(ledger, {
            "slug": "261205-tab-reused", "ts": "2026-12-05T09:05:00", "spawn_ts": "2026-12-05T09:05:00",
            "status": "open", "tab_session_id": TAB}))
        worker.start()
        worker.join(0.5)
        seen["blocked"] = worker.is_alive()
        seen["worker"] = worker
        return {"closed": True}

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: other_run_takes_the_tab})
    code, row = close(ledger, capsys)
    seen["worker"].join(10)
    assert code == 0 and row["reason"] == "close-tab" and calls == [LIST, CLOSE]
    assert seen["blocked"] is True
    rows = _plain_ledger_rows(ledger)
    # SK-r3-05: 要求の前に保留の行 (status なし) が入る。引き継ぎは closed の行のあと
    assert [(r["slug"], r.get("status")) for r in rows] == [
        (SLUG, "open"), (SLUG, None), (SLUG, "closed"), ("261205-tab-reused", "open")]


def test_sk_r1_04_close_tab_has_a_time_limit_shorter_than_the_lock_wait(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    replies, _ = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    limits = {}
    fake_run = ledger_cli.subprocess.run

    def spy(command, **kwargs):
        limits[tuple(command[5:])] = kwargs["timeout"]
        return fake_run(command, **kwargs)

    monkeypatch.setattr(ledger_cli.subprocess, "run", spy)
    code, _ = close(ledger, capsys)
    assert code == 0
    # 値は 8 秒で、鍵を待つ側の 10 秒より厳密に短い (SK-r2-11)
    assert limits[CLOSE] == 8 and ledger_cli._BIND_LOCK_TIMEOUT == 10
    assert limits[CLOSE] < ledger_cli._BIND_LOCK_TIMEOUT


def _hold_the_ledger_lock(ledger):
    """別スレッドで台帳の鍵を持つ。戻り値の (release, thread) の release() で手放す。"""
    acquired, release = Event(), Event()

    def holder():
        with ledger_cli._bind_lock(ledger):
            acquired.set()
            release.wait(10)

    thread = Thread(target=holder)
    thread.start()
    assert acquired.wait(5)
    return release, thread


@pytest.mark.parametrize("writer", ["append", "update"])
def test_sk_r1_06_append_and_update_wait_for_the_same_lock_as_close(ledger, monkeypatch, writer):
    add_run(ledger)
    before = ledger.read_bytes()
    monkeypatch.setattr(ledger_cli, "_BIND_LOCK_TIMEOUT", 0.2)
    release, thread = _hold_the_ledger_lock(ledger)
    try:
        with pytest.raises(ValueError, match="timed out waiting for the ledger bind lock"):
            if writer == "append":
                add_run(ledger, "261205-other", tab="pty-other")
            else:
                ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="running")
        assert ledger.read_bytes() == before
    finally:
        release.set()
        thread.join(10)


def test_sk_r1_06_a_writer_cannot_slip_between_the_last_byte_check_and_the_closed_row(
    ledger, mycmux, capsys, monkeypatch,
):
    add_run(ledger)
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    write_lines = ledger_cli._write_lines
    seen = {}

    def write_with_a_peer_waiting(path, rows, **options):
        if seen:  # 並行の更新自身の書き込みには手を出さない
            return write_lines(path, rows, **options)
        seen["started"] = True
        peer = Thread(target=lambda: ledger_cli.update_record(
            ledger, slug=SLUG, tab_session_id=TAB, status="running"))
        peer.start()
        peer.join(0.5)
        seen["blocked"], seen["peer"] = peer.is_alive(), peer
        write_lines(path, rows, **options)

    monkeypatch.setattr(ledger_cli, "_write_lines", write_with_a_peer_waiting)
    code, _ = close(ledger, capsys)
    seen["peer"].join(10)
    assert code == 0 and seen["blocked"] is True
    # 閉じる側の追記は元のバイトの直後に付き、並行の更新はそのあとに並ぶ
    assert [r["status"] for r in _plain_ledger_rows(ledger)] == ["open", "closed", "running"]


def test_sk_r1_05_apply_refuses_when_a_different_candidate_replaces_the_reviewed_one(
    ledger, mycmux, capsys,
):
    # 下見: A だけが不在 (要検収) → 親が A を確認する。適用前: A が一覧に戻り B が消える。件数は 1 のまま
    add_run(ledger, "261205-a", tab="pty-a", status="done")
    add_run(ledger, "261205-b", tab="pty-b", status="done")
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-b"})
    code, dry = cli(ledger, capsys, "reconcile")
    assert code == 0 and dry["candidate_count"] == 1 and dry["candidates"][0]["slug"] == "261205-a"
    fingerprint = dry["candidates_fingerprint"]
    assert isinstance(fingerprint, str) and fingerprint
    before = ledger.read_bytes()

    replies[LIST] = registry({"sessionId": "pty-a"})
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", fingerprint, "--allow-needs-review")
    assert code == 2 and "candidates changed" in reply["error"]
    assert ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]

    # 同じ候補なら通る
    replies[LIST] = registry({"sessionId": "pty-b"})
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", fingerprint, "--allow-needs-review")
    assert code == 0 and reply["written_count"] == 1


def test_sk_r1_05_apply_requires_the_dry_run_fingerprint(ledger, mycmux, capsys):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1")
    assert code == 2 and "--expect-fingerprint" in reply["error"]
    assert calls == [] and ledger.read_bytes() == before


def test_sk_r1_05_the_fingerprint_follows_slug_spawn_tab_and_review_state(ledger, mycmux, capsys, tmp_path):
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    folder = tmp_path / "run"
    folder.mkdir()
    add_run(ledger, status="open", dir=str(folder))
    code, first = cli(ledger, capsys, "reconcile")
    code, again = cli(ledger, capsys, "reconcile")
    assert first["candidates_fingerprint"] == again["candidates_fingerprint"]
    # 要検収の状態 (DONE が出来た) が変わると値が変わる
    (folder / "DONE.md").write_text("done\n", encoding="utf-8")
    code, reviewed = cli(ledger, capsys, "reconcile")
    assert reviewed["needs_review_count"] == 1
    assert reviewed["candidates_fingerprint"] != first["candidates_fingerprint"]
    # タブ・spawn_ts・slug が違えば値が変わる
    seen = {reviewed["candidates_fingerprint"]}
    for index, extra in enumerate(({"tab": "pty-changed"}, {"spawn": "2026-12-05T09:00:01"},
                                    {"slug": "261205-renamed"})):
        other = ledger.parent / f"other-{index}.jsonl"
        add_run(other, dir=str(folder), **{("slug" if key == "slug" else key): value
                                           for key, value in extra.items()})
        code, reply = cli(other, capsys, "reconcile")
        seen.add(reply["candidates_fingerprint"])
    assert len(seen) == 4


@pytest.mark.parametrize("marker, expected", [
    ("DONE_01.md", True), ("DONE.md", True), ("DONE-notes.md", True),
    ("README.md", False), ("done.txt", False),
])
def test_sk_r1_07_lane_done_files_make_a_run_a_review_candidate(ledger, mycmux, capsys, tmp_path, marker, expected):
    (tmp_path / marker).write_text("done\n", encoding="utf-8")
    add_run(ledger, status="open", dir=str(tmp_path))
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, reply = cli(ledger, capsys, "reconcile")
    assert code == 0 and reply["candidates"][0]["done_file_exists"] is expected
    assert reply["needs_review_count"] == int(expected)


def test_sk_r1_07_an_explicit_done_path_names_the_only_file_that_is_checked(ledger, mycmux, capsys, tmp_path):
    (tmp_path / "DONE_01.md").write_text("done\n", encoding="utf-8")
    add_run(ledger, status="open", dir=str(tmp_path), done_path=str(tmp_path / "RESULT.md"))
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, reply = cli(ledger, capsys, "reconcile")
    assert code == 0 and reply["candidates"][0]["done_file_exists"] is False
    (tmp_path / "RESULT.md").write_text("done\n", encoding="utf-8")
    code, reply = cli(ledger, capsys, "reconcile")
    assert reply["candidates"][0]["done_file_exists"] is True


def test_sk_r1_07_a_lane_done_run_is_not_closed_without_the_review_opt_in(ledger, mycmux, capsys, tmp_path):
    (tmp_path / "DONE_01.md").write_text("done\n", encoding="utf-8")
    add_run(ledger, status="running", dir=str(tmp_path))
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, dry = cli(ledger, capsys, "reconcile")
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", dry["candidates_fingerprint"])
    assert code == 2 and "--allow-needs-review" in reply["error"] and ledger.read_bytes() == before


def test_sk_r1_08_more_than_the_default_cap_needs_both_explicit_options(ledger, mycmux, capsys):
    # 既定 20 件。--expect-candidates と --max-candidates の両方を明示したときだけ増やせる
    total = ledger_cli.MAX_RECONCILE_CANDIDATES + 1
    for index in range(total):
        add_run(ledger, f"261205-cap-{index}", tab=f"pty-gone-{index}")
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, dry = cli(ledger, capsys, "reconcile")
    assert dry["max_candidates"] == ledger_cli.MAX_RECONCILE_CANDIDATES and dry["candidate_count"] == total
    fingerprint = dry["candidates_fingerprint"]
    base = ("reconcile", "--apply", "--expect-fingerprint", fingerprint)
    code, reply = cli(ledger, capsys, *base, "--expect-candidates", str(total))
    assert code == 2 and "--max-candidates" in reply["error"] and ledger.read_bytes() == before
    code, reply = cli(ledger, capsys, *base, "--max-candidates", str(total))
    assert code == 2 and "--expect-candidates" in reply["error"] and ledger.read_bytes() == before
    code, reply = cli(ledger, capsys, *base, "--expect-candidates", str(total), "--max-candidates", str(total))
    assert code == 0 and reply["written_count"] == total


def test_sk_r1_09_the_conftest_fixes_home_and_cli_before_any_skill_module_is_imported():
    import conftest  # noqa: PLC0415
    assert Path.home() == conftest.ISOLATED_HOME
    assert ledger_cli.DEFAULT_LEDGER == conftest.ISOLATED_HOME / ".claude" / "dispatch" / "ledger.jsonl"
    assert (conftest.ISOLATED_HOME / ".mycmux" / "bin" / "mycmux_agent_cli.py").is_file()


def test_sk_r1_10_the_ledger_cli_honours_dispatch_ledger_like_the_watcher(ledger, monkeypatch, tmp_path, capsys):
    watched = tmp_path / "watched.jsonl"
    monkeypatch.setenv("DISPATCH_LEDGER", str(watched))
    code = ledger_cli.main(["append", "--slug", SLUG, "--set", "tab_session_id=pty-env"])
    assert code == 0 and watched.is_file() and not ledger_cli.DEFAULT_LEDGER.exists()
    capsys.readouterr()
    # --ledger が環境変数より先
    explicit = tmp_path / "explicit.jsonl"
    assert ledger_cli.main(["--ledger", str(explicit), "append", "--slug", SLUG,
                            "--set", "tab_session_id=pty-explicit"]) == 0
    capsys.readouterr()
    assert [r["tab_session_id"] for r in _plain_ledger_rows(watched)] == ["pty-env"]
    assert [r["tab_session_id"] for r in _plain_ledger_rows(explicit)] == ["pty-explicit"]
    # 読む側も同じ台帳を見る
    assert ledger_cli.main(["list"]) == 0
    assert [row["tab_session_id"] for row in json.loads(capsys.readouterr().out)] == ["pty-env"]
    monkeypatch.delenv("DISPATCH_LEDGER")
    assert ledger_cli.main(["--ledger", str(ledger), "list"]) == 0


# --- 2026-12-07 配布前点検 2 回目 (SK-r2) の再現 ---------------------------------------
# 点検の再現の並びをそのまま試験にした。番号は点検の指摘番号 (SK-r2-NN)。


def _capture(function):
    try:
        function()
    except Exception as exc:  # noqa: BLE001 - the test inspects whatever the writer raised
        return exc
    return None


@pytest.mark.parametrize("later_kinds, refused", [(["bokan"], True), (["bokan", "child"], False)])
def test_sk_r2_01_a_role_row_without_a_tab_id_belongs_to_its_run_and_that_runs_tab(
    ledger, mycmux, capsys, later_kinds, refused,
):
    add_run(ledger, kind="child")
    for kind in later_kinds:
        # タブ ID を省いた更新: --spawn-ts と --set kind=... だけ
        code, row = cli(ledger, capsys, "update", "--slug", SLUG, "--spawn-ts", SPAWN, "--set", f"kind={kind}")
        assert code == 0 and "tab_session_id" not in row
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    if refused:
        assert code != 0 and "mothership" in reply["error"]
        assert CLOSE not in calls and ledger.read_bytes() == before
    else:
        # 物理の行の順で最後の役割が子なら、これまでどおり閉じられる
        assert code == 0 and reply["reason"] == "close-tab" and calls == [LIST, CLOSE]


@pytest.mark.parametrize("runtime", ["~/.mycmux", ".mycmux", "relative/mycmux-runtime"])
def test_sk_r2_02_a_runtime_dir_that_is_not_absolute_is_refused_for_close_and_apply(
    ledger, mycmux, capsys, monkeypatch, runtime,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    # CLI は Path(値) をそのまま使う。~ を含む・相対の値は作業フォルダの下を見る
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", runtime)
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "MYCMUX_RUNTIME_DIR" in reply["error"] and "absolute" in reply["error"]
    assert reply["tab_closed"] is False and CLOSE not in calls and ledger.read_bytes() == before

    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "0",
                      "--expect-fingerprint", ANY_FINGERPRINT)
    assert code == 2 and "MYCMUX_RUNTIME_DIR" in reply["error"]
    assert CLOSE not in calls and ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]


def test_sk_r2_02_the_absolute_default_runtime_dir_is_still_accepted(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(Path.home() / ".mycmux"))
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["reason"] == "close-tab" and calls == [LIST, CLOSE]


def _close_tab_times_out():
    return subprocess.TimeoutExpired(["close-tab"], 8)


def _timed_out_close(ledger, mycmux, capsys):
    """A の close-tab が時間切れになった状態を作る (結果は分からない)。"""
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: _close_tab_times_out()})
    code, reply = close(ledger, capsys)
    assert code != 0 and reply["close_result"] == "unknown" and reply["tab_closed"] is False
    return code, reply, replies, calls


def test_sk_r2_03_a_close_tab_timeout_is_recorded_as_unknown_before_the_lock_is_released(
    ledger, mycmux, capsys,
):
    add_run(ledger)
    replies, calls = mycmux
    seen = {}

    def request_is_pending_and_times_out():
        # 要求を出している間に、別の便が同じタブを引き継ごうとして鍵を待つ
        worker = Thread(target=lambda: seen.update(error=_capture(lambda: add_run(
            ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00"))))
        worker.start()
        worker.join(0.5)
        seen["worker"] = worker
        raise _close_tab_times_out()

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: request_is_pending_and_times_out})
    code, reply = close(ledger, capsys)
    seen["worker"].join(10)

    assert code != 0 and reply["tab_closed"] is False and reply["close_result"] == "unknown"
    rows = _plain_ledger_rows(ledger)
    assert [row["slug"] for row in rows] == [SLUG, SLUG]
    assert rows[-1]["close_unknown_tab"] == TAB and ledger_cli.load_dispatches(ledger)[0].status == "open"
    # 鍵を待っていた引き継ぎは、時間切れの記録を見て断られる (台帳に便が増えない)
    assert isinstance(seen["error"], ValueError) and "close-tab" in str(seen["error"])


def test_sk_r2_03_a_marked_tab_is_neither_closed_again_nor_handed_over(ledger, mycmux, capsys):
    code, reply, replies, calls = _timed_out_close(ledger, mycmux, capsys)
    assert code != 0 and reply["close_result"] == "unknown" and calls.count(CLOSE) == 1
    before = ledger.read_bytes()

    code, reply = close(ledger, capsys)  # 次の閉じる要求
    assert code != 0 and "unknown" in reply["error"] and calls.count(CLOSE) == 1
    with pytest.raises(ValueError, match="unknown"):  # 同じタブへの open
        add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")
    assert ledger.read_bytes() == before

    # すでに同じタブを持つ別の便の bind
    ledger_cli._write_line(ledger, {"slug": "261205-sharer", "ts": "2026-12-05T09:40:00",
                                    "spawn_ts": "2026-12-05T09:40:00", "status": "open", "tab_session_id": TAB})
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "bind", "--slug", "261205-sharer",
                            "--tab-session-id", TAB, "--goal-id", "goal-1"])
    reply = json.loads(capsys.readouterr().out)
    assert code != 0 and reply["wrote"] is False and "unknown" in reply["reason"]
    assert ledger.read_bytes() == before


def test_sk_r2_03_the_mark_ends_when_the_tab_leaves_the_list(ledger, mycmux, capsys):
    _, _, replies, calls = _timed_out_close(ledger, mycmux, capsys)
    with pytest.raises(ValueError, match="unknown"):
        add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, row = close(ledger, capsys)
    assert code == 0 and row["reason"] == "tab-gone" and row["status"] == "closed"
    add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")  # もう止められない
    assert calls.count(CLOSE) == 1


def test_sk_r2_03_the_mother_ship_can_clear_the_mark_by_hand(ledger, mycmux, capsys):
    _, _, replies, calls = _timed_out_close(ledger, mycmux, capsys)
    with pytest.raises(ValueError, match="unknown"):
        add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")
    code, _ = cli(ledger, capsys, "update", "--slug", SLUG, "--tab-session-id", TAB,
                  "--set", "close_unknown_tab=")
    assert code == 0
    add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")
    # 引き継いだ便が同じタブを使うので、元の便はタブを閉じられない (共有の確かめは従来どおり)
    code, reply = close(ledger, capsys)
    assert code != 0 and "also used by" in reply["error"] and calls.count(CLOSE) == 1


def test_sk_r2_03_a_plain_failure_is_not_marked(ledger, mycmux, capsys):
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: subprocess.CalledProcessError(1, ["close-tab"])})
    before = ledger.read_bytes()
    code, reply = close(ledger, capsys)
    # SK-r3-05 で期待を変えた (旧: 台帳のバイトが変わらない)。保留は送る前に保存し、確定した失敗で解く
    assert code != 0 and "close_result" not in reply and ledger.read_bytes().startswith(before)
    assert ledger_cli.load_result(ledger).pending_close == {}
    add_run(ledger, "261205-takeover", tab="pty-elsewhere", spawn="2026-12-05T09:30:00")


def test_sk_r2_05_an_automatic_update_does_not_write_over_a_run_closed_after_it_was_observed(
    ledger, mycmux, capsys,
):
    add_run(ledger)
    observed = ledger_cli.load_dispatches(ledger)[0].status
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, _ = close(ledger, capsys)  # 親が先に閉じる
    assert code == 0
    before = ledger.read_bytes()

    with pytest.raises(ledger_cli.LedgerStateChanged):
        ledger_cli.update_record(ledger, slug=SLUG, spawn_ts=SPAWN, tab_session_id=TAB,
                                 status="lost", event="guard:reconcile", expect_status=observed)
    assert ledger.read_bytes() == before
    assert ledger_cli.load_dispatches(ledger)[0].status == "closed"


def test_sk_r2_05_the_condition_holds_when_nothing_changed_and_the_manual_update_is_unconditional(
    ledger, capsys,
):
    add_run(ledger)
    ledger_cli.update_record(ledger, slug=SLUG, spawn_ts=SPAWN, tab_session_id=TAB,
                             status="running", expect_status="open")
    assert ledger_cli.load_dispatches(ledger)[0].status == "running"
    # 手で状態を変える update (expect なし) は今のまま
    code, _ = cli(ledger, capsys, "update", "--slug", SLUG, "--tab-session-id", TAB, "--status", "done")
    assert code == 0 and ledger_cli.load_dispatches(ledger)[0].status == "done"


def test_sk_r2_05_the_comparison_is_made_inside_the_ledger_lock(ledger):
    add_run(ledger)
    release, holder = _hold_the_ledger_lock(ledger)
    seen = {}
    updater = Thread(target=lambda: seen.update(error=_capture(lambda: ledger_cli.update_record(
        ledger, slug=SLUG, spawn_ts=SPAWN, tab_session_id=TAB, status="lost", expect_status="open"))))
    updater.start()
    updater.join(0.3)
    assert updater.is_alive()  # 観測した状態のまま鍵を待っている
    ledger_cli._write_line(ledger, {"ts": "2026-12-05T09:05:00", "slug": SLUG, "spawn_ts": SPAWN,
                                    "tab_session_id": TAB, "status": "closed"})  # 鍵の持ち主 (親の close) が先に確定させる
    release.set()
    holder.join(10)
    updater.join(10)
    assert isinstance(seen["error"], ledger_cli.LedgerStateChanged)
    assert [row["status"] for row in _plain_ledger_rows(ledger)] == ["open", "closed"]


@pytest.mark.parametrize("case", ["relative-done-path", "done-path-in-another-dir"])
def test_sk_r2_06_a_relative_done_path_is_checked_against_the_recorded_dir(
    ledger, mycmux, capsys, tmp_path, monkeypatch, case,
):
    folder = tmp_path / "run"
    folder.mkdir()
    other = tmp_path / "elsewhere"
    other.mkdir()
    add_run(ledger, status="running", dir=str(folder), done_path="RESULT.md")
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    if case == "done-path-in-another-dir":
        (other / "RESULT.md").write_text("done\n", encoding="utf-8")  # 作業フォルダ側にあっても、便のフォルダの物ではない
    code, dry = cli(ledger, capsys, "reconcile")
    candidate = dry["candidates"][0]
    assert candidate["done_file_exists"] is False and candidate["done_file_unverified"] is False
    assert dry["needs_review_count"] == 0
    (folder / "RESULT.md").write_text("done\n", encoding="utf-8")
    code, dry = cli(ledger, capsys, "reconcile")
    assert dry["candidates"][0]["done_file_exists"] is True and dry["needs_review_count"] == 1


@pytest.mark.parametrize("fields", [
    {"done_path": "RESULT.md"},                                # 起点の dir が無い
    {"done_path": "RESULT.md", "dir": "relative-run-folder"},  # 起点の dir が相対
    {"dir": "relative-run-folder"},                            # 明示の done_path が無く dir が相対
], ids=["no-dir", "relative-dir", "relative-dir-only"])
def test_sk_r2_06_a_run_whose_done_file_cannot_be_checked_counts_as_needing_review(ledger, mycmux, capsys, fields):
    add_run(ledger, status="running", **fields)
    before = ledger.read_bytes()
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, dry = cli(ledger, capsys, "reconcile")
    candidate = dry["candidates"][0]
    assert candidate["done_file_exists"] is None and candidate["done_file_unverified"] is True
    assert dry["needs_review_count"] == 1
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", dry["candidates_fingerprint"])
    assert code == 2 and "--allow-needs-review" in reply["error"] and ledger.read_bytes() == before


def test_sk_r2_06_a_run_with_nothing_to_check_is_not_marked_unverified(ledger, mycmux, capsys):
    add_run(ledger, status="running")
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, dry = cli(ledger, capsys, "reconcile")
    assert dry["candidates"][0]["done_file_unverified"] is False and dry["needs_review_count"] == 0


@pytest.mark.parametrize("argv", [
    ["append", "--slug", SLUG],
    ["update", "--slug", SLUG, "--status", "running"],
    ["close", "--slug", SLUG, "--tab-session-id", TAB],
    ["reconcile"],
    ["list"],
    ["repair"],
], ids=lambda argv: argv[0])
@pytest.mark.parametrize("how", ["flag", "env"])
def test_sk_r2_08_an_empty_ledger_selection_stops_before_the_default_ledger_is_touched(
    tmp_path, monkeypatch, capsys, mycmux, argv, how,
):
    default = tmp_path / "default.jsonl"
    monkeypatch.setattr(ledger_cli, "DEFAULT_LEDGER", default)
    monkeypatch.delenv("DISPATCH_LEDGER", raising=False)
    add_run(default)
    before = default.read_bytes()
    if how == "flag":
        full = ["--ledger", "", *argv]
    else:
        monkeypatch.setenv("DISPATCH_LEDGER", "")
        full = argv
    code = ledger_cli.main(full)
    captured = capsys.readouterr()
    assert code == 2 and "empty" in captured.err and not captured.out
    assert default.read_bytes() == before and list(tmp_path.iterdir()) == [default]
    assert mycmux[1] == []  # CLI も呼ばれない


def test_sk_r2_08_an_unset_selection_still_means_the_default_ledger(tmp_path, monkeypatch, capsys):
    default = tmp_path / "default.jsonl"
    monkeypatch.setattr(ledger_cli, "DEFAULT_LEDGER", default)
    monkeypatch.delenv("DISPATCH_LEDGER", raising=False)
    assert ledger_cli.main(["append", "--slug", SLUG, "--set", "tab_session_id=pty-default"]) == 0
    assert default.is_file()


def _child_pytest(cwd, env, *targets):
    """別のプロセスの pytest で targets を回し、(終了値, 出力) を返す。

    subprocess.run はこのモジュールの fixture が偽物に差し替えているので Popen を使う。共通の祖先 (ホーム) から
    Temp 全体を走査する収集は、ほかのプロセスが同時に消す一時ファイルの lstat で落ちることがある (SK4 の実測)。
    --rootdir を子の作業場に固定してそれを避け、それでも起きた収集の誤りだけは取り直す。試験の合否そのものは
    取り直さない。
    """
    output, returncode = "", None
    for _ in range(5):
        child = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-m", "pytest", "-q", "-p", "no:cacheprovider",
             f"--rootdir={cwd}", *targets],
            cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, encoding="utf-8")
        output, _ = child.communicate(timeout=300)
        returncode = child.returncode
        if not ("ERROR collecting test session" in output and "FileNotFoundError" in output):
            break
    return returncode, output


def test_sk_r2_10_the_isolated_environment_does_not_outlive_the_skill_tests_in_the_same_process(tmp_path):
    outside = tmp_path / "test_outside.py"
    outside.write_text(
        "import os\n\n\ndef test_the_callers_environment_is_intact():\n"
        "    assert os.environ['HOME'] == 'caller-home'\n"
        "    assert os.environ['USERPROFILE'] == 'caller-home'\n"
        "    assert os.environ['MYCMUX_AGENT_CLI'] == 'caller-cli'\n", encoding="utf-8")
    inside = f"{Path(__file__)}::test_sk_r1_09_the_conftest_fixes_home_and_cli_before_any_skill_module_is_imported"
    env = {**os.environ, "HOME": "caller-home", "USERPROFILE": "caller-home",
           "MYCMUX_AGENT_CLI": "caller-cli", "PYTHONDONTWRITEBYTECODE": "1"}
    for targets in ([str(outside), inside], [inside, str(outside)]):
        returncode, output = _child_pytest(tmp_path, env, *targets)
        assert returncode == 0 and "2 passed" in output, output


def test_sk_r3_14_a_normal_import_after_the_skill_tests_gets_the_callers_ledger_not_the_fake_one(tmp_path):
    scripts = Path(__file__).resolve().parent.parent
    outside = tmp_path / "test_outside.py"
    outside.write_text(
        "import sys\n\n\ndef test_a_normal_import_belongs_to_the_caller():\n"
        f"    sys.path.insert(0, {str(scripts)!r})\n"
        "    import dispatch_ledger\n"
        "    from pathlib import Path\n"
        "    expected = Path('caller-home') / '.claude' / 'dispatch' / 'ledger.jsonl'\n"
        "    assert dispatch_ledger.DEFAULT_LEDGER == expected, dispatch_ledger.DEFAULT_LEDGER\n"
        "    assert 'dispatch-skill-tests-' not in str(dispatch_ledger.DEFAULT_LEDGER)\n",
        encoding="utf-8")
    inside = f"{Path(__file__)}::test_sk_r1_09_the_conftest_fixes_home_and_cli_before_any_skill_module_is_imported"
    env = {**os.environ, "HOME": "caller-home", "USERPROFILE": "caller-home",
           "MYCMUX_AGENT_CLI": "caller-cli", "PYTHONDONTWRITEBYTECODE": "1"}
    returncode, output = _child_pytest(tmp_path, env, inside, str(outside))
    assert returncode == 0 and "2 passed" in output, output


def test_sk_r2_15_repair_holds_the_ledger_lock_from_the_read_to_the_write(ledger, monkeypatch):
    add_run(ledger)
    real_parse_line = ledger_cli.parse_line
    seen = {}

    def parse_with_a_peer_waiting(raw):
        if "peer" not in seen:
            peer = Thread(target=lambda: ledger_cli.update_record(
                ledger, slug=SLUG, tab_session_id=TAB, status="running", event="peer"))
            peer.start()
            peer.join(0.5)
            seen["peer"], seen["blocked"] = peer, peer.is_alive()
        return real_parse_line(raw)

    monkeypatch.setattr(ledger_cli, "parse_line", parse_with_a_peer_waiting)
    ledger_cli.repair(ledger)
    seen["peer"].join(10)
    assert seen["blocked"] is True
    # 並行の追記は repair の書き戻しのあとに並び、巻き戻されない
    assert [row.get("event") for row in _plain_ledger_rows(ledger)][-1] == "peer"


def test_sk_r2_15_repair_gives_up_without_writing_when_the_lock_is_not_free(ledger, monkeypatch, capsys):
    add_run(ledger)
    before = ledger.read_bytes()
    monkeypatch.setattr(ledger_cli, "_BIND_LOCK_TIMEOUT", 0.2)
    release, holder = _hold_the_ledger_lock(ledger)
    try:
        with pytest.raises(ValueError, match="timed out waiting for the ledger bind lock"):
            ledger_cli.repair(ledger)
        code = ledger_cli.main(["--ledger", str(ledger), "repair"])
        assert code == 2 and "timed out" in capsys.readouterr().err
        assert ledger.read_bytes() == before and list(ledger.parent.iterdir()) == [ledger]
    finally:
        release.set()
        holder.join(10)


# --- 2026-12-07 配布前点検 3 回目 (SK-r3) の再現 ---------------------------------------
# 点検の再現の並びをそのまま試験にした。番号は点検の指摘番号 (SK-r3-NN)。


def _confirm_tab_later(ledger, *, kind=None):
    """タブ未定の便の、初めてのタブ確定の行 (--spawn-ts と --tab-session-id だけ)。"""
    fields = {} if kind is None else {"kind": kind}
    ledger_cli.update_record(ledger, slug=SLUG, spawn_ts=SPAWN, tab_session_id=TAB, **fields)


@pytest.mark.parametrize("roles, confirm_kind, refused", [
    (["bokan"], None, True),                 # 点検の再現: 役割が先、タブの確定が後
    (["bokan", "child"], None, False),       # 確定の前に子へ戻していれば、最後の役割は子
    (["child"], "bokan", True),              # 確定の行が自分で母艦を名乗る
    (["bokan"], "child", False),             # 確定の行が自分で子を名乗る (その行が最後)
])
def test_sk_r3_01_the_role_decided_before_the_tab_is_known_follows_the_tab_when_it_is_first_confirmed(
    ledger, mycmux, capsys, roles, confirm_kind, refused,
):
    add_run(ledger, tab=None, kind=roles[0])
    for kind in roles[1:]:
        ledger_cli.update_record(ledger, slug=SLUG, spawn_ts=SPAWN, kind=kind)
    _confirm_tab_later(ledger, kind=confirm_kind)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    if refused:
        assert code != 0 and "mothership" in reply["error"]
        assert CLOSE not in calls and ledger.read_bytes() == before  # 閉じる要求 0・追記 0
    else:
        assert code == 0 and reply["reason"] == "close-tab" and CLOSE in calls


def test_sk_r3_01_the_confirming_row_does_not_outrank_a_later_role_change_of_another_run(ledger, mycmux, capsys):
    # 他の便への役割の変更との前後は、物理の行の順のまま
    add_run(ledger, tab=None, kind="bokan")
    _confirm_tab_later(ledger)
    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, kind="child")
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["reason"] == "close-tab"


def _runtime_with_parent_reference(tmp_path, monkeypatch):
    """~/.mycmux と同じ場所に見える、`..` を含む絶対の指定 (link は別の場所へのリンク。作れない環境では ただのフォルダ)。"""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    link = home / "link"
    other = tmp_path / "other-instance"
    (other / "sub").mkdir(parents=True)
    try:
        os.symlink(other / "sub", link, target_is_directory=True)
    except (OSError, NotImplementedError, AttributeError):
        link.mkdir()  # リンクを作れない環境でも、同じ入力 (`..` を含む指定) を止める試験として成り立つ
    return link, os.path.join(str(link), "..", ".mycmux")


def test_sk_r3_02_a_runtime_dir_with_a_parent_reference_is_refused_even_when_it_looks_like_the_default(
    ledger, mycmux, capsys, monkeypatch, tmp_path,
):
    link, runtime = _runtime_with_parent_reference(tmp_path, monkeypatch)
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    # 字面だけ読むと <home>/.mycmux (既定) に見える。リンクをたどると別の場所を指す
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", runtime)
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "MYCMUX_RUNTIME_DIR" in reply["error"] and ".." in reply["error"]
    assert reply["tab_closed"] is False and CLOSE not in calls and ledger.read_bytes() == before

    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "0",
                      "--expect-fingerprint", ANY_FINGERPRINT)
    assert code == 2 and "MYCMUX_RUNTIME_DIR" in reply["error"]
    assert CLOSE not in calls and ledger.read_bytes() == before


def test_sk_r3_02_two_spellings_of_the_same_real_directory_are_the_default_and_a_different_one_is_not(
    ledger, mycmux, capsys, monkeypatch, tmp_path,
):
    home = tmp_path / "home"
    (home / ".mycmux").mkdir(parents=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    other = tmp_path / "elsewhere"
    other.mkdir()
    alias = tmp_path / "alias"
    try:
        os.symlink(home / ".mycmux", alias, target_is_directory=True)
        monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(alias))  # 実体が既定と同じ
        assert ledger_cli._registry_problem({TAB}) is None
    except (OSError, NotImplementedError, AttributeError):
        pass  # リンクを作れない環境では、上の `..` の試験が同じ入力を止める
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(other))
    assert "not the default" in ledger_cli._registry_problem({TAB})

    # 既定の ~/.mycmux 自体がリンクのとき、リンクの先の実体を指す指定も同じ場所
    real = tmp_path / "real-runtime"
    real.mkdir()
    linked_home = tmp_path / "linked-home"
    linked_home.mkdir()
    try:
        os.symlink(real, linked_home / ".mycmux", target_is_directory=True)
    except (OSError, NotImplementedError, AttributeError):
        return
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: linked_home))
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(real))
    assert ledger_cli._registry_problem({TAB}) is None


# --- SK-r3-03 / 04 / 05: 閉鎖要求の保留 (結果が分からないタブ) ---------------------------


def _refused_takeover(ledger, slug="261205-takeover", spawn="2026-12-05T09:30:00", tab=TAB):
    before = ledger.read_bytes()
    with pytest.raises(ValueError, match="unknown"):
        add_run(ledger, slug, tab=tab, spawn=spawn)
    assert ledger.read_bytes() == before


def test_sk_r3_03_the_mark_survives_the_run_becoming_lost_and_the_tab_is_not_asked_again(ledger, mycmux, capsys):
    _, _, replies, calls = _timed_out_close(ledger, mycmux, capsys)
    # ガードが、一覧に残る終了済みの席の便を lost にした
    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="lost", event="guard:reconcile")
    before = ledger.read_bytes()

    code, reply = close(ledger, capsys)  # タブは同じ一覧に載ったまま
    assert code != 0 and "unknown" in reply["error"] and calls.count(CLOSE) == 1
    assert ledger.read_bytes() == before
    _refused_takeover(ledger)


def test_sk_r3_03_a_closed_that_did_not_see_the_tab_gone_does_not_release_the_tab(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="closed")  # 手の closed (不在を確かめない)
    _refused_takeover(ledger)
    code, _ = cli(ledger, capsys, "update", "--slug", SLUG, "--tab-session-id", TAB, "--set", "close_unknown_tab=")
    assert code == 0
    add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")  # 明示の解除で通る


def test_sk_r3_03_a_reconcile_that_saw_the_tab_gone_in_two_listings_releases_it(ledger, mycmux, capsys):
    _, _, replies, _ = _timed_out_close(ledger, mycmux, capsys)
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, reply = apply_reconcile(ledger, capsys, 1, live=["pty-other"])
    assert code == 0 and reply["written_count"] == 1
    assert ledger_cli.load_result(ledger).pending_close == {}
    add_run(ledger, "261205-takeover", tab=TAB, spawn="2026-12-05T09:30:00")


def test_sk_r3_04_a_tab_id_given_later_by_update_does_not_pass_the_mark(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    # B はタブなしで登録され、起動時刻とタブ ID つきの update で初めてタブを得ようとする
    add_run(ledger, "261205-takeover", tab=None, spawn="2026-12-05T09:30:00")
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", "261205-takeover",
                            "--spawn-ts", "2026-12-05T09:30:00", "--tab-session-id", TAB])
    captured = capsys.readouterr()
    assert code == 2 and "unknown" in captured.err and ledger.read_bytes() == before
    owners = {d.slug for d in ledger_cli.load_dispatches(ledger) if d.tab_session_id == TAB}
    assert owners == {SLUG}


def test_sk_r3_04_a_bind_of_another_run_that_shares_the_tab_does_not_pass_the_mark(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    # 鍵を使わない書き手が、別の便 (別の slug) にも同じタブを持たせてしまった
    other = "2026-12-05T09:40:00"
    ledger_cli._write_line(ledger, {"slug": "261205-takeover", "ts": other, "spawn_ts": other, "status": "open",
                                    "tab_session_id": TAB})
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "bind", "--slug", "261205-takeover",
                            "--tab-session-id", TAB, "--goal-id", "goal-1"])
    reply = json.loads(capsys.readouterr().out)
    assert code != 0 and reply["wrote"] is False and "unknown" in reply["reason"]
    assert ledger.read_bytes() == before


def test_sk_r3_04_the_run_that_holds_the_mark_can_still_be_updated_and_bound(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="running")
    code = ledger_cli.main(["--ledger", str(ledger), "bind", "--slug", SLUG, "--tab-session-id", TAB,
                            "--goal-id", "goal-1"])
    assert code == 0 and json.loads(capsys.readouterr().out)["wrote"] is True


# --- SK-r4-02: --set で書く行の値にも同じ検査 -------------------------------------------


@pytest.mark.parametrize("extra", [
    ("--set", "tabSessionId=" + TAB),
    ("--tab-session-id", "pty-other", "--set", "tabSessionId=" + TAB),
    ("--set", "TabSessionId=" + TAB),
])
def test_sk_r4_02_a_set_of_the_tab_id_does_not_pass_the_mark(ledger, mycmux, capsys, extra):
    _timed_out_close(ledger, mycmux, capsys)
    add_run(ledger, "261205-takeover", tab=None, spawn="2026-12-05T09:30:00")
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", "261205-takeover",
                            "--spawn-ts", "2026-12-05T09:30:00", *extra])
    captured = capsys.readouterr()
    assert code == 2 and "unknown" in captured.err and ledger.read_bytes() == before
    owners = {d.slug for d in ledger_cli.load_dispatches(ledger) if d.tab_session_id == TAB}
    assert owners == {SLUG}


def test_sk_r4_02_the_explicit_tab_id_argument_and_the_holders_own_set_are_as_before(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    add_run(ledger, "261205-takeover", tab=None, spawn="2026-12-05T09:30:00")
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", "261205-takeover",
                            "--spawn-ts", "2026-12-05T09:30:00", "--tab-session-id", TAB])
    assert code == 2 and "unknown" in capsys.readouterr().err and ledger.read_bytes() == before
    # 印を持つ便自身の --set は通る。別のタブへの付け替えも (印のないタブなら) 通る
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", SLUG, "--spawn-ts", SPAWN,
                            "--set", "tabSessionId=" + TAB])
    assert code == 0
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", "261205-takeover",
                            "--spawn-ts", "2026-12-05T09:30:00", "--set", "tabSessionId=pty-free"])
    assert code == 0
    capsys.readouterr()


def test_sk_r4_02_an_explicit_release_still_lets_the_tab_move_on(ledger, mycmux, capsys):
    _timed_out_close(ledger, mycmux, capsys)
    add_run(ledger, "261205-takeover", tab=None, spawn="2026-12-05T09:30:00")
    code, _ = cli(ledger, capsys, "update", "--slug", SLUG, "--tab-session-id", TAB, "--set", "close_unknown_tab=")
    assert code == 0
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", "261205-takeover",
                            "--spawn-ts", "2026-12-05T09:30:00", "--set", "tabSessionId=" + TAB])
    assert code == 0
    capsys.readouterr()


@pytest.mark.parametrize("key", ["Status", "STATUS"])
def test_sk_r4_02_a_set_of_status_goes_through_the_same_status_check(ledger, mycmux, capsys, key):
    add_run(ledger)
    before = ledger.read_bytes()
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", SLUG, "--spawn-ts", SPAWN,
                            "--set", key + "=bogus"])
    captured = capsys.readouterr()
    assert code == 2 and "status" in captured.err and ledger.read_bytes() == before
    # 既知の値は大文字の鍵でも通る
    code = ledger_cli.main(["--ledger", str(ledger), "update", "--slug", SLUG, "--spawn-ts", SPAWN,
                            "--set", "Status=running"])
    assert code == 0
    capsys.readouterr()
    assert [d.status for d in ledger_cli.load_dispatches(ledger)] == ["running"]


def test_sk_r3_05_a_ledger_without_a_final_newline_keeps_the_mark_as_its_own_line(ledger, mycmux, capsys):
    add_run(ledger)
    ledger.write_bytes(ledger.read_bytes().rstrip(b"\n"))  # 最後の行は正常な JSON だが改行が無い
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: _close_tab_times_out()})
    code, reply = close(ledger, capsys)
    assert code != 0 and reply["close_result"] == "unknown"

    loaded = ledger_cli.load_result(ledger)
    assert loaded.unparsable_lines == []  # 印は前の行に直結していない
    assert list(loaded.pending_close) == [TAB]
    _refused_takeover(ledger)  # 鍵を待っていた引き継ぎは断られる
    assert calls.count(CLOSE) == 1


@pytest.mark.parametrize("how", ["write-fails", "not-readable-back"])
def test_sk_r3_05_when_the_mark_cannot_be_saved_and_read_back_no_request_is_sent(
    ledger, mycmux, capsys, monkeypatch, how,
):
    add_run(ledger)
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})
    real = ledger_cli._write_lines

    def broken(path, rows, **options):
        if how == "write-fails":
            raise OSError("disk full")
        real(path, [{"slug": SLUG, "note": "not the mark"}], **options)  # 書けたが、保留を読み戻せない

    monkeypatch.setattr(ledger_cli, "_write_lines", broken)
    code, reply = close(ledger, capsys)
    assert code == 2 and "could not record the pending close" in reply["error"]
    assert reply["tab_closed"] is False and CLOSE not in calls
    if how == "write-fails":
        assert ledger.read_bytes() == before


def _count_reads_before_the_close_request(ledger, mycmux, monkeypatch):
    """close の鍵を取ってから close-tab の要求を出すまでに、台帳の全体を読んだ回数を数える (SK-r4-08)。

    時間は測らない。台帳を読む関数 (`_iter_raw_lines`) の呼び出しと、台帳そのもののバイト列の読みを数え、
    一覧 (鍵を取る直前に呼ばれる) と要求のそれぞれの時点の差を取る。
    """
    replies, calls = mycmux
    counts = {"lines": 0, "bytes": 0}
    marks = {}
    real_lines = ledger_cli._iter_raw_lines
    real_read_bytes = Path.read_bytes

    def counted_lines(path):
        if Path(path) == ledger:
            counts["lines"] += 1
        return real_lines(path)

    def counted_read_bytes(self):
        if self == ledger:
            counts["bytes"] += 1
        return real_read_bytes(self)

    monkeypatch.setattr(ledger_cli, "_iter_raw_lines", counted_lines)
    monkeypatch.setattr(Path, "read_bytes", counted_read_bytes)

    def at_listing():
        marks["listing"] = dict(counts)
        return registry({"sessionId": TAB})

    def at_request():
        marks["request"] = dict(counts)
        return {"closed": True}

    replies.update({LIST: at_listing, CLOSE: at_request})
    return marks


def test_sk_r4_08_the_whole_ledger_is_read_once_between_taking_the_lock_and_the_close_request(
    ledger, mycmux, capsys, monkeypatch,
):
    add_run(ledger)
    marks = _count_reads_before_the_close_request(ledger, mycmux, monkeypatch)
    code, reply = close(ledger, capsys)
    assert code == 0 and reply["tab_closed"] is True
    lines = marks["request"]["lines"] - marks["listing"]["lines"]
    raw = marks["request"]["bytes"] - marks["listing"]["bytes"]
    assert lines == 1, f"whole-ledger reads before the request: {lines}"  # 鍵を取ったときの 1 回だけ
    assert raw == 1, f"whole-ledger byte reads before the request: {raw}"  # 追記の照合に使う元のバイト列 1 回


def test_sk_r4_08_the_pending_mark_is_still_a_row_of_its_own_that_can_be_read_back_from_the_end(
    ledger, mycmux, capsys, monkeypatch,
):
    """読み戻しを末尾だけにしても、保留の行は独立の 1 行・正しい便とタブで、要求の前に保存される。"""
    add_run(ledger)
    ledger.write_bytes(ledger.read_bytes().rstrip(b"\n"))  # 末尾に改行の無い台帳でも前の行に直結しない
    replies, calls = mycmux
    seen = {}

    def at_request():
        seen["rows"] = ledger_rows_of(ledger)
        seen["pending"] = ledger_cli.load_result(ledger).pending_close
        return {"closed": True}

    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: at_request})
    code, reply = close(ledger, capsys)
    assert code == 0
    mark = seen["rows"][-1]
    assert mark["event"] == "close-tab-pending" and mark["close_unknown_tab"] == TAB
    assert (mark["slug"], mark["spawn_ts"], mark["tab_session_id"]) == (SLUG, SPAWN, TAB)
    assert list(seen["pending"]) == [TAB]


def ledger_rows_of(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def test_sk_r3_05_a_ledger_error_after_the_confirmed_close_keeps_the_mark(ledger, mycmux, capsys, monkeypatch):
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    def fails(*args, **kwargs):
        raise ValueError("ledger changed before appending closed rows; rerun the command")

    real_append = ledger_cli._append_closed_rows
    monkeypatch.setattr(ledger_cli, "_append_closed_rows", fails)
    code, reply = close(ledger, capsys)
    assert code == 2 and reply["tab_closed"] is True
    assert list(ledger_cli.load_result(ledger).pending_close) == [TAB]  # 保留は残る
    _refused_takeover(ledger)
    monkeypatch.setattr(ledger_cli, "_append_closed_rows", real_append)

    # タブが一覧から消えたあとの close が、台帳に closed を足して保留を解く
    replies[LIST] = registry({"sessionId": "pty-other"})
    code, row = close(ledger, capsys)
    assert code == 0 and row["reason"] == "tab-gone" and ledger_cli.load_result(ledger).pending_close == {}


def test_sk_r3_05_a_confirmed_failure_whose_mark_cannot_be_cleared_keeps_it_and_says_so(
    ledger, mycmux, capsys, monkeypatch,
):
    add_run(ledger)
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: subprocess.CalledProcessError(1, ["close-tab"])})

    def fails(*args, **kwargs):
        raise OSError("disk full")

    monkeypatch.setattr(ledger_cli, "_clear_pending_close", fails)
    code, reply = close(ledger, capsys)
    assert code == 2 and "could not be cleared" in reply["error"]
    assert list(ledger_cli.load_result(ledger).pending_close) == [TAB]


# --- SK-r3-12 / 13: 要検収の判定 (完了ファイルを確かめられたか) ---------------------------------


def _reconcile_dry(ledger, mycmux, capsys):
    replies, _ = mycmux
    replies[LIST] = registry({"sessionId": "pty-other"})
    return cli(ledger, capsys, "reconcile")[1]


@pytest.mark.parametrize("spec", ["D:RESULT.md", r"\RESULT.md", r"D:sub\RESULT.md",
                                  pytest.param("/RESULT.md", marks=pytest.mark.skipif(
                                      os.name != "nt", reason="on POSIX a leading slash is an absolute path"))],
                         ids=["drive-only", "root-only", "drive-relative-folder", "root-only-slash"])
def test_sk_r3_12_a_drive_only_or_root_only_done_path_cannot_be_fixed_from_the_run_folder(
    ledger, mycmux, capsys, tmp_path, spec,
):
    folder = tmp_path / "run"
    folder.mkdir()
    add_run(ledger, status="running", dir=str(folder), done_path=spec)
    before = ledger.read_bytes()
    dry = _reconcile_dry(ledger, mycmux, capsys)
    candidate = dry["candidates"][0]
    assert candidate["done_file_exists"] is None and candidate["done_file_unverified"] is True
    assert dry["needs_review_count"] == 1
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", dry["candidates_fingerprint"])
    assert code == 2 and "--allow-needs-review" in reply["error"] and ledger.read_bytes() == before


def test_sk_r3_12_a_plain_relative_path_and_an_absolute_path_on_another_drive_stay_checkable(
    ledger, mycmux, capsys, tmp_path,
):
    # 対照: 普通の相対指定は便のフォルダに結び付く。ドライブ付きの絶対指定はそのファイルを調べる
    folder = tmp_path / "run"
    folder.mkdir()
    add_run(ledger, status="running", dir=str(folder), done_path="RESULT.md")
    candidate = _reconcile_dry(ledger, mycmux, capsys)["candidates"][0]
    assert candidate["done_file_exists"] is False and candidate["done_file_unverified"] is False
    outside = tmp_path / "elsewhere.md"
    outside.write_text("done\n", encoding="utf-8")
    other = ledger.parent / "second.jsonl"
    add_run(other, status="running", dir=str(folder), done_path=str(outside))
    candidate = cli(other, capsys, "reconcile")[1]["candidates"][0]
    assert candidate["done_file_exists"] is True and candidate["done_file_unverified"] is False


class _Entry:
    def __init__(self, name, *, fails=False):
        self.name, self._fails = name, fails

    def is_file(self):
        if self._fails:
            raise PermissionError("attribute unavailable")
        return True


class _Entries:
    def __init__(self, entries):
        self._entries = entries

    def __enter__(self):
        return iter(self._entries)

    def __exit__(self, *exc):
        return False


def _lane_done_run(ledger, tmp_path, name="DONE_01.md"):
    folder = tmp_path / "run"
    folder.mkdir()
    (folder / name).write_text("done\n", encoding="utf-8")
    add_run(ledger, status="running", dir=str(folder))
    return folder


@pytest.mark.parametrize("failure", ["enumeration", "attribute"])
def test_sk_r3_13_a_lane_done_search_that_could_not_be_completed_is_unverified_not_absent(
    ledger, mycmux, capsys, tmp_path, monkeypatch, failure,
):
    folder = _lane_done_run(ledger, tmp_path)
    before = ledger.read_bytes()
    real_scandir = os.scandir
    if failure == "enumeration":
        def scandir(path="."):
            if Path(path) == folder:
                raise PermissionError("access denied")
            return real_scandir(path)
    else:
        def scandir(path="."):
            if Path(path) == folder:
                return _Entries([_Entry("DONE_01.md", fails=True)])
            return real_scandir(path)
    monkeypatch.setattr(ledger_cli.os, "scandir", scandir)
    dry = _reconcile_dry(ledger, mycmux, capsys)
    candidate = dry["candidates"][0]
    assert candidate["done_file_exists"] is None and candidate["done_file_unverified"] is True
    assert dry["needs_review_count"] == 1
    code, reply = cli(ledger, capsys, "reconcile", "--apply", "--expect-candidates", "1",
                      "--expect-fingerprint", dry["candidates_fingerprint"])
    assert code == 2 and "--allow-needs-review" in reply["error"] and ledger.read_bytes() == before


def test_sk_r3_13_a_run_folder_that_does_not_exist_cannot_be_searched_and_is_unverified(
    ledger, mycmux, capsys, tmp_path,
):
    add_run(ledger, status="running", dir=str(tmp_path / "no-such-run-folder"))
    dry = _reconcile_dry(ledger, mycmux, capsys)
    candidate = dry["candidates"][0]
    assert candidate["done_file_exists"] is None and candidate["done_file_unverified"] is True
    assert dry["needs_review_count"] == 1


def test_sk_r3_13_a_completed_search_still_tells_present_from_absent(ledger, mycmux, capsys, tmp_path):
    folder = _lane_done_run(ledger, tmp_path)
    candidate = _reconcile_dry(ledger, mycmux, capsys)["candidates"][0]
    assert candidate["done_file_exists"] is True and candidate["done_file_unverified"] is False
    empty = tmp_path / "empty-run"
    empty.mkdir()
    other = ledger.parent / "second.jsonl"
    add_run(other, status="running", dir=str(empty))
    candidate = cli(other, capsys, "reconcile")[1]["candidates"][0]
    assert candidate["done_file_exists"] is False and candidate["done_file_unverified"] is False


# --- 2026-12-09 v0.90.18 点検 P1-R0918-014 (K33) の再現 -----------------------------


def test_p1_r0918_014_closing_an_open_mothership_run_is_refused_after_a_child_run_on_the_same_tab_closed(
    ledger, mycmux, capsys,
):
    # 同じタブに母艦の便 A (open) と子の便 B が登録され、物理の行順で B の役割が最後に来る。B だけを閉じたあと、
    # 開いたままの母艦の便 A の close が、タブ単位の「最後の役割 = 子」で保護を抜けてはいけない。
    peer = "261205-peer"
    add_run(ledger, kind="bokan")
    add_run(ledger, peer, kind="child", spawn="2026-12-05T09:10:00")
    ledger_cli.update_record(ledger, slug=peer, tab_session_id=TAB, status="closed")
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = close(ledger, capsys)
    assert code != 0 and "mothership" in reply["error"]
    assert CLOSE not in calls and calls == [LIST] and ledger.read_bytes() == before


def test_p1_r0918_014_a_child_run_cannot_close_a_tab_that_a_mothership_run_registered(ledger, mycmux, capsys):
    # 母艦の便 A を手で closed にしても、そのタブは母艦の席。あとから同じタブに付いた子の便 B の close は、
    # 派遣した席自身のタブではないので、閉じる要求を出さずに断る。
    peer = "261205-peer"
    add_run(ledger, kind="bokan")
    ledger_cli.update_record(ledger, slug=SLUG, tab_session_id=TAB, status="closed")
    add_run(ledger, peer, kind="child", spawn="2026-12-05T09:10:00")
    before = ledger.read_bytes()
    replies, calls = mycmux
    replies.update({LIST: registry({"sessionId": TAB}), CLOSE: {"closed": True}})

    code, reply = cli(ledger, capsys, "close", "--slug", peer, "--tab-session-id", TAB)
    assert code != 0 and "mothership" in reply["error"]
    assert CLOSE not in calls and calls == [LIST] and ledger.read_bytes() == before
