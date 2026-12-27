"""dispatch_watch の契約テスト (B3): close-tab の fail-closed 化."""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from threading import Event, Thread

import pytest

import dispatch_ledger
import dispatch_watch


def write_ledger(path: Path, records: list[dict]) -> Path:
    path.write_text(
        "".join(json.dumps(record) + "\n" for record in records), encoding="utf-8"
    )
    return path


def base_record(**overrides: object) -> dict:
    record = {
        "ts": "2026-08-13T10:00:00",
        "slug": "260813-foo",
        "dir": "d",
        "cwd": "c",
        "tab_session_id": "tab-new",
        "status": "open",
    }
    record.update(overrides)
    return record


def test_select_refuses_a_closed_dispatch(tmp_path: Path) -> None:
    ledger = write_ledger(
        tmp_path / "ledger.jsonl",
        [base_record(), base_record(ts="2026-08-13T11:00:00", status="done-verified-closed")],
    )
    dispatch, error = dispatch_watch.select_dispatch(ledger, "260813-foo")
    assert dispatch is None
    assert "already closed" in error


def test_select_never_inherits_an_old_dispatch_tab(tmp_path: Path) -> None:
    """別日の同名 slug の tab_session_id を引き継がない (誤 close-tab の経路)."""
    ledger = write_ledger(
        tmp_path / "ledger.jsonl",
        [
            base_record(ts="2026-08-01T10:00:00", tab_session_id="tab-old"),
            {"ts": "2026-08-01T12:00:00", "slug": "260813-foo", "status": "closed"},
            base_record(tab_session_id="tab-new", dir=None),
        ],
    )
    dispatch, error = dispatch_watch.select_dispatch(ledger, "260813-foo")
    assert error == ""
    assert dispatch is not None
    assert dispatch.tab_session_id == "tab-new"
    # 旧レコードの dir がマージで生き残らない
    assert dispatch.get("dir") is None


def test_select_refuses_ambiguous_active_dispatches(tmp_path: Path) -> None:
    ledger = write_ledger(
        tmp_path / "ledger.jsonl",
        [
            base_record(ts="2026-08-13T10:00:00", tab_session_id="tab-a"),
            base_record(ts="2026-08-13T10:30:00", tab_session_id="tab-b"),
        ],
    )
    dispatch, error = dispatch_watch.select_dispatch(ledger, "260813-foo")
    assert dispatch is None
    assert "multiple active dispatches" in error
    picked, error = dispatch_watch.select_dispatch(
        ledger, "260813-foo", "2026-08-13T10:30:00"
    )
    assert error == ""
    assert picked is not None and picked.tab_session_id == "tab-b"


def test_main_refuses_closed_dispatch_without_touching_the_tab(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    ledger = write_ledger(tmp_path / "ledger.jsonl", [base_record(status="closed")])
    monkeypatch.setenv("DISPATCH_LEDGER", str(ledger))
    calls: list[str] = []
    monkeypatch.setattr(dispatch_watch, "close_tab", lambda sid: calls.append(sid))
    assert dispatch_watch.main(["--slug", "260813-foo"]) == 3
    assert calls == []
    assert "CONFIG-ERROR" in capsys.readouterr().out


def test_main_requires_a_tab_session_id(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    ledger = write_ledger(
        tmp_path / "ledger.jsonl",
        [{"ts": "2026-08-13T10:00:00", "slug": "260813-foo", "dir": "d", "cwd": "c", "status": "open"}],
    )
    monkeypatch.setenv("DISPATCH_LEDGER", str(ledger))
    assert dispatch_watch.main(["--slug", "260813-foo"]) == 3
    assert "tab_session_id" in capsys.readouterr().out


@pytest.mark.parametrize("exists", [False, True])
def test_template_path_gate_is_fail_closed(tmp_path, exists):
    template = Path(__file__).resolve().parents[2] / "references" / "spec-template.md"
    command = dispatch_watch.parse_gate(template).commands[0]
    target = tmp_path / "artifact.txt"
    if exists:
        target.write_text("ready\n", encoding="utf-8")
    command = command.replace("<成果物のフルパス>", str(target))
    result = dispatch_watch.run_gate(dispatch_watch.Gate([command]), tmp_path)
    assert result[0].passed is exists


# --- 2026-12-07 配布前点検 2 回目 (SK-r2-04 / 08 / 13 / 14) --------------------------
# 監視の自動の閉じは、台帳の close と同じ道 (持ち主・母艦・自分の席・接続先・鍵・応答の確かめ) を通る。

SLUG = "260813-foo"
LIST = ("panes", "--all")
CLOSE = ("close-tab", "--session", "tab-new")


@pytest.fixture
def mycmux(monkeypatch):
    """偽の mycmux CLI。台帳側の close が呼ぶ subprocess.run を差し替える。"""
    replies: dict = {}
    calls: list = []

    def run(command, *, check, capture_output, encoding, timeout):
        assert command[:5] == [sys.executable, "-B", "-X", "utf8", str(dispatch_ledger._MYCMUX_CLI)]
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

    monkeypatch.setattr(dispatch_ledger.subprocess, "run", run)
    for name in ("MYCMUX_PANE_SESSION_ID", "MYCMUX_RUNTIME_DIR", "MYCMUX_TERM_PROGRAM", "MYCMUX_TAB_ID"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(dispatch_ledger, "_ABSENCE_RECHECK_SECONDS", 0)
    monkeypatch.setattr(
        dispatch_watch, "run_gate",
        lambda gate, cwd_path: [dispatch_watch.CommandResult("echo ok", 0, "")],
    )
    replies[LIST] = {"panes": [{"tabs": [{"sessionId": "tab-new"}]}]}
    replies[CLOSE] = {"closed": True}
    return replies, calls


def watch_case(tmp_path: Path, monkeypatch: pytest.MonkeyPatch, *, extra_rows=()):
    """DONE が出来て、機械検収が通り、auto_close が真の便。台帳には古い同名便が先にある。"""
    dispatch_dir = tmp_path / SLUG
    dispatch_dir.mkdir()
    cwd = tmp_path / "work"
    cwd.mkdir()
    (dispatch_dir / "spec.md").write_text(
        "## 自動検収 (machine gate)\n\nauto_close: true\n\n```verify\necho ok\n```\n", encoding="utf-8")
    (dispatch_dir / "DONE.md").write_text("done\n", encoding="utf-8")
    ledger = write_ledger(
        tmp_path / "ledger.jsonl",
        [
            base_record(ts="2026-08-01T10:00:00", tab_session_id="tab-old", dir=str(dispatch_dir), cwd=str(cwd)),
            {"ts": "2026-08-01T12:00:00", "slug": SLUG, "status": "closed"},
            base_record(tab_session_id="tab-new", dir=str(dispatch_dir), cwd=str(cwd)),
            *extra_rows,
        ],
    )
    monkeypatch.setenv("DISPATCH_LEDGER", str(ledger))
    return ledger, dispatch_dir


def ledger_rows(ledger: Path) -> list[dict]:
    return [json.loads(line) for line in ledger.read_text(encoding="utf-8").splitlines()]


def test_done_with_passing_gate_closes_only_this_dispatch_tab_through_the_ledger_close(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    before = len(ledger_rows(ledger))

    assert dispatch_watch.main(["--slug", SLUG]) == 0
    output = capsys.readouterr().out
    assert f"VERDICT DONE-VERIFIED-CLOSED slug={SLUG}" in output
    # 閉じる要求は 1 回だけ。要求の前に保留の行 (SK-r3-05) が付き、closed の行は 1 つだけ付く
    # (検収の結果は closed の行に入り、その行が保留を解く)
    assert calls == [LIST, CLOSE]
    added = ledger_rows(ledger)[before:]
    assert len(added) == 2
    assert added[0]["event"] == "close-tab-pending" and added[0]["close_unknown_tab"] == "tab-new"
    last = added[1]
    assert last["close_unknown_tab"] == ""
    assert last["status"] == "closed" and last["reason"] == "close-tab" and last["verify"] == "auto-pass"
    assert last["tab_session_id"] == "tab-new" and last["spawn_ts"] == "2026-08-13T10:00:00"
    assert f"DONE-VERIFIED-CLOSED slug={SLUG}" in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


@pytest.mark.parametrize("reply", [
    subprocess.CalledProcessError(1, ["close-tab"]),
    {"closed": False, "effect": "needs_confirmation"},
    "{invalid close response",
    "",
], ids=["exit-1", "needs-confirmation", "invalid-json", "no-response"])
def test_a_close_reply_that_does_not_confirm_the_closure_is_a_close_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux, reply
) -> None:
    replies, calls = mycmux
    replies[CLOSE] = reply
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert "DONE-VERIFIED-CLOSE-FAILED" in output and "DONE-VERIFIED-CLOSED" not in output
    last = ledger_rows(ledger)[-1]
    assert last["status"] == "close_failed" and last["verify"] == "auto-pass" and last["close_error"]
    assert calls.count(CLOSE) == 1
    assert "DONE-VERIFIED-CLOSED" not in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


def test_a_tab_that_another_run_has_taken_over_is_not_closed_by_the_old_watcher(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    taken_over = base_record(slug="260813-newcomer", ts="2026-08-13T10:30:00", tab_session_id="tab-new",
                             dir=str(tmp_path), cwd=str(tmp_path))
    ledger, _ = watch_case(tmp_path, monkeypatch, extra_rows=[taken_over])

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert "also used by open run" in output and "DONE-VERIFIED-CLOSED" not in output
    assert CLOSE not in calls
    assert ledger_rows(ledger)[-1]["status"] == "close_failed"


@pytest.mark.parametrize("problem", ["mothership", "calling-seat", "other-mycmux"])
def test_the_watcher_close_applies_the_mothership_calling_seat_and_registry_checks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux, problem
) -> None:
    replies, calls = mycmux
    extra = []
    if problem == "mothership":
        extra = [{"ts": "2026-08-13T10:05:00", "slug": SLUG, "tab_session_id": "tab-new", "kind": "bokan"}]
    ledger, _ = watch_case(tmp_path, monkeypatch, extra_rows=extra)
    if problem == "calling-seat":
        monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "tab-new")
    if problem == "other-mycmux":
        monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path / "other-profile"))

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    assert "DONE-VERIFIED-CLOSED" not in capsys.readouterr().out
    assert CLOSE not in calls
    assert ledger_rows(ledger)[-1]["status"] == "close_failed"


def test_watcher_timeout_blocks_manual_assignment_until_the_mark_is_cleared(
    tmp_path, monkeypatch, capsys, mycmux,
):
    replies, calls = mycmux
    replies[CLOSE] = subprocess.TimeoutExpired(["close-tab"], 8)
    ledger, _ = watch_case(tmp_path, monkeypatch)
    assert dispatch_watch.main(["--slug", SLUG]) == 1
    assert "DONE-VERIFIED-CLOSE-UNKNOWN" in capsys.readouterr().out
    assert "tab-new" in dispatch_ledger.load_result(ledger).pending_close
    other = {"slug": "260813-other", "spawn_ts": "2026-08-13T11:00:00"}
    dispatch_ledger.append_record(ledger, {**other, "ts": other["spawn_ts"], "status": "open"})
    with pytest.raises(ValueError, match="unknown"):
        dispatch_ledger.update_record(ledger, **other, tab_session_id="tab-new")
    dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", close_unknown_tab="")
    dispatch_ledger.update_record(ledger, **other, tab_session_id="tab-new")
    assert any(d.slug == other["slug"] and d.tab_session_id == "tab-new"
               for d in dispatch_ledger.load_dispatches(ledger))
    assert calls.count(CLOSE) == 1


def test_watcher_cannot_close_a_child_tab_registered_by_a_finished_parent(
    tmp_path, monkeypatch, capsys, mycmux,
):
    _, calls = mycmux
    ledger, _ = watch_case(tmp_path, monkeypatch, extra_rows=[
        base_record(slug="260813-parent", ts="2026-08-13T09:00:00", kind="bokan", status="closed"),
        {"ts": "2026-08-13T10:05:00", "slug": SLUG, "tab_session_id": "tab-new", "kind": "claude"},
    ])
    assert dispatch_watch.main(["--slug", SLUG]) == 1
    assert "DONE-VERIFIED-CLOSE-FAILED" in capsys.readouterr().out
    assert "mothership" in ledger_rows(ledger)[-1]["close_error"]
    assert CLOSE not in calls


def test_a_close_tab_timeout_is_reported_as_unknown_and_is_not_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    replies[CLOSE] = subprocess.TimeoutExpired(["close-tab"], 8)
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert "CLOSE-UNKNOWN" in output and "DONE-VERIFIED-CLOSED" not in output
    last = ledger_rows(ledger)[-1]
    assert last["close_unknown_tab"] == "tab-new" and last.get("status") != "closed"
    assert "DONE-VERIFIED-CLOSED" not in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


def test_a_ledger_that_cannot_be_updated_never_gets_the_success_verdict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    before = ledger.read_bytes()
    before_rows = len(ledger_rows(ledger))

    def refuse(*_args, **_kwargs):
        raise ValueError("simulated: the closed row could not be appended")

    real_append = dispatch_ledger._append_closed_rows
    monkeypatch.setattr(dispatch_ledger, "_append_closed_rows", refuse)
    # 別の便の閉鎖・適用が鍵を持っていて、台帳の更新が成り立たない
    assert dispatch_watch.main(["--slug", SLUG]) == 4
    output = capsys.readouterr().out
    verdict = (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")
    assert "TAB-CLOSED-LEDGER-PENDING" in output and "--retry-ledger" in output
    assert "TAB-CLOSED-LEDGER-PENDING" in verdict and "DONE-VERIFIED-CLOSED" not in verdict + output
    # 台帳に増えたのは、要求の前に保存した保留の行 1 つだけ (closed の行は無い)。要求は 1 回
    assert ledger.read_bytes().startswith(before)
    added = ledger_rows(ledger)[before_rows:]
    assert [row.get("event") for row in added] == ["close-tab-pending"] and "status" not in added[0]
    assert calls.count(CLOSE) == 1

    # 台帳への反映だけをやり直す。閉じる要求は出さない
    monkeypatch.setattr(dispatch_ledger, "_append_closed_rows", real_append)
    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    output = capsys.readouterr().out
    assert f"VERDICT DONE-VERIFIED-CLOSED slug={SLUG}" in output
    assert calls.count(CLOSE) == 1
    last = ledger_rows(ledger)[-1]
    assert last["status"] == "closed" and last["verify"] == "auto-pass" and last["tab_session_id"] == "tab-new"
    assert last["close_unknown_tab"] == "" and dispatch_ledger.load_result(ledger).pending_close == {}


def test_the_ledger_retry_refuses_when_no_pending_verdict_exists(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    ledger, _ = watch_case(tmp_path, monkeypatch)
    before = ledger.read_bytes()
    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 3
    assert "CONFIG-ERROR" in capsys.readouterr().out
    assert ledger.read_bytes() == before and calls == []


def test_a_ledger_lock_held_by_another_run_stops_the_close_before_any_request(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux
) -> None:
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    monkeypatch.setattr(dispatch_ledger, "_BIND_LOCK_TIMEOUT", 0.2)
    acquired, release = Event(), Event()

    def holder():
        with dispatch_ledger._bind_lock(ledger):
            acquired.set()
            release.wait(10)

    thread = Thread(target=holder)
    thread.start()
    assert acquired.wait(5)
    try:
        code = dispatch_watch.main(["--slug", SLUG])
    finally:
        release.set()
        thread.join(10)
    output = capsys.readouterr().out
    assert code != 0 and "DONE-VERIFIED-CLOSED" not in output
    assert CLOSE not in calls
    assert "DONE-VERIFIED-CLOSED" not in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


def test_an_empty_ledger_variable_is_a_configuration_error(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    default = tmp_path / "default.jsonl"
    write_ledger(default, [base_record()])
    monkeypatch.setattr(dispatch_ledger, "DEFAULT_LEDGER", default)
    monkeypatch.setattr(dispatch_watch, "DEFAULT_LEDGER", default)
    monkeypatch.setenv("DISPATCH_LEDGER", "")
    assert dispatch_watch.main(["--slug", SLUG]) == 3
    output = capsys.readouterr().out
    assert "CONFIG-ERROR" in output and "empty" in output


def test_a_ledger_row_that_changed_since_it_was_read_is_not_overwritten_by_the_verdict_write(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys
) -> None:
    ledger = write_ledger(tmp_path / "ledger.jsonl", [base_record(), base_record(status="closed", ts="2026-08-13T11:00:00")])
    (record,) = [d for d in dispatch_ledger.load_dispatches(ledger)]
    before = ledger.read_bytes()
    code = dispatch_watch.finish(
        record, tmp_path, ledger, "DONE-NEEDS-REVIEW", 1, ledger_fields={"status": "done", "verify": "auto-fail"},
        expect_status="open",
    )
    assert code == 1 and "LEDGER-STATE-CHANGED" in capsys.readouterr().out
    assert ledger.read_bytes() == before


@pytest.mark.parametrize("gate_passes", [True, False])
def test_a_status_change_while_the_gate_runs_stops_the_verdict_write_but_not_the_verdict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux, gate_passes
) -> None:
    replies, calls = mycmux
    replies[CLOSE] = subprocess.CalledProcessError(1, ["close-tab"])
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)

    def gate_with_a_concurrent_writer(gate, cwd_path):
        # 機械検収の間に、別の書き手 (親) が状態を変える
        dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", status="running")
        return [dispatch_watch.CommandResult("echo ok", 0 if gate_passes else 1, "")]

    monkeypatch.setattr(dispatch_watch, "run_gate", gate_with_a_concurrent_writer)
    code = dispatch_watch.main(["--slug", SLUG])
    output = capsys.readouterr().out
    assert code == 1 and "LEDGER-STATE-CHANGED" in output
    # 読んだ時 (open) の状態の判断では書かない。親が付けた running が最後の行のまま
    assert [row.get("status") for row in ledger_rows(ledger)][-1] == "running"
    # 検収が通ったときは、閉じる要求を出さない (SK-r3-07)。以前は要求を出して失敗の応答を記録に使っていた
    assert ("DONE-VERIFIED-STATE-CHANGED" if gate_passes else "DONE-NEEDS-REVIEW") in output
    assert CLOSE not in calls


# --- 2026-12-07 配布前点検 3 回目 (SK-r3-06 / 07 / 08 / 09 / 10 / 17) -------------------------


def _parent_changes_the_run_after_the_watcher_selects_it(monkeypatch, ledger, **change):
    """監視が便を選んだあと、DONE を扱う前に、親が台帳の状態を変える。"""
    real_select = dispatch_watch.select_dispatch

    def select(*args, **kwargs):
        picked = real_select(*args, **kwargs)
        dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", **change)
        return picked

    monkeypatch.setattr(dispatch_watch, "select_dispatch", select)


@pytest.mark.parametrize("setup", ["keep", "gate-fails", "no-gate", "auto-close"])
@pytest.mark.parametrize("status,code", [("closed", 0), ("lost", 2)])
def test_sk_r3_06_a_run_the_parent_settled_before_done_is_not_written_back_to_done(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux, setup, status, code,
) -> None:
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    spec = dispatch_dir / "spec.md"
    if setup == "keep":
        spec.write_text(spec.read_text(encoding="utf-8").replace("auto_close: true", "auto_close: false"),
                        encoding="utf-8")
    if setup == "no-gate":
        spec.write_text("# spec without a machine gate\n", encoding="utf-8")
    if setup == "gate-fails":
        monkeypatch.setattr(dispatch_watch, "run_gate",
                            lambda gate, cwd_path: [dispatch_watch.CommandResult("echo ok", 1, "no")])
    _parent_changes_the_run_after_the_watcher_selects_it(monkeypatch, ledger, status=status)
    settled = None

    real_current = dispatch_watch.current_run

    def current(ledger_path, record):
        nonlocal settled
        settled = ledger.read_bytes()
        return real_current(ledger_path, record)

    monkeypatch.setattr(dispatch_watch, "current_run", current)
    assert dispatch_watch.main(["--slug", SLUG]) == code
    output = capsys.readouterr().out
    assert "DONE-SETTLED-ELSEWHERE" in output and f"already {status!r}" in output
    assert ledger.read_bytes() == settled  # 監視は何も書かない
    assert [row.get("status") for row in ledger_rows(ledger)][-1] == status
    assert calls == [] and not (dispatch_dir / "VERDICT.md").exists()


def test_sk_r3_07_a_run_the_parent_resumed_during_the_gate_is_not_closed_even_if_the_close_would_succeed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    replies, calls = mycmux
    replies[CLOSE] = {"closed": True}
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)

    def gate_while_the_parent_resumes(gate, cwd_path):
        dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", status="running")
        return [dispatch_watch.CommandResult("echo ok", 0, "")]

    monkeypatch.setattr(dispatch_watch, "run_gate", gate_while_the_parent_resumes)
    before = None

    real_close = dispatch_ledger.close_run

    def close(*args, **kwargs):
        nonlocal before
        before = ledger.read_bytes()
        return real_close(*args, **kwargs)

    monkeypatch.setattr(dispatch_ledger, "close_run", close)
    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert "DONE-VERIFIED-STATE-CHANGED" in output and "DONE-VERIFIED-CLOSED" not in output
    assert CLOSE not in calls and ledger.read_bytes() == before  # 閉じる要求も追記もない
    assert [row.get("status") for row in ledger_rows(ledger)][-1] == "running"
    assert "STATE-CHANGED" in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


def test_sk_r3_07_the_manual_close_does_not_compare_a_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mycmux,
) -> None:
    replies, calls = mycmux
    ledger, _ = watch_case(tmp_path, monkeypatch)
    dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", status="running")
    reply = dispatch_ledger.close_run(ledger, SLUG, "tab-new")  # 監視の観測値なし = 手の close と同じ
    assert reply["wrote"] is True and reply["tab_closed"] is True and calls.count(CLOSE) == 1


def test_sk_r3_08_a_tab_absent_from_two_listings_is_reported_as_tab_gone_not_as_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    replies, calls = mycmux
    replies[LIST] = {"panes": [{"tabs": [{"sessionId": "tab-other"}]}]}
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    assert dispatch_watch.main(["--slug", SLUG]) == 0
    output = capsys.readouterr().out
    assert f"VERDICT DONE-VERIFIED-TAB-GONE slug={SLUG}" in output and "DONE-VERIFIED-CLOSED" not in output
    assert CLOSE not in calls and calls.count(LIST) == 2
    last = ledger_rows(ledger)[-1]
    assert last["status"] == "closed" and last["reason"] == "tab-gone"
    verdict = (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")
    assert "DONE-VERIFIED-TAB-GONE" in verdict and "DONE-VERIFIED-CLOSED" not in verdict


def test_sk_r3_08_a_close_reply_without_a_closed_tab_is_never_the_success_verdict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    ledger, _ = watch_case(tmp_path, monkeypatch)
    monkeypatch.setattr(dispatch_watch, "close_tab",
                        lambda *args, **kwargs: {"wrote": True, "reason": "close-tab", "tab_closed": False})
    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert "DONE-VERIFIED-CLOSE-UNCONFIRMED" in output and "DONE-VERIFIED-CLOSED" not in output


def _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux):
    """タブは閉じたが台帳への反映が成り立たなかった便 (TAB-CLOSED-LEDGER-PENDING) を作る。"""
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    real_append = dispatch_ledger._append_closed_rows

    def refuse(*_args, **_kwargs):
        raise ValueError("simulated: the closed row could not be appended")

    monkeypatch.setattr(dispatch_ledger, "_append_closed_rows", refuse)
    assert dispatch_watch.main(["--slug", SLUG]) == 4
    capsys.readouterr()
    monkeypatch.setattr(dispatch_ledger, "_append_closed_rows", real_append)
    return ledger, dispatch_dir, calls


def _start_the_next_run_with_the_same_slug_and_folder(ledger, dispatch_dir, tmp_path):
    dispatch_ledger.append_record(ledger, base_record(
        ts="2026-08-14T09:00:00", tab_session_id="tab-next", dir=str(dispatch_dir), cwd=str(tmp_path / "work")))


def test_sk_r3_09_a_pending_record_written_for_the_old_run_does_not_close_the_new_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    ledger, dispatch_dir, calls = _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux)
    # 旧い便は別の手で閉じられ、同じ slug・同じフォルダで新しい便が始まる
    dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", status="closed",
                                  close_unknown_tab="", reason="closed-by-hand")
    _start_the_next_run_with_the_same_slug_and_folder(ledger, dispatch_dir, tmp_path)
    before = ledger.read_bytes()

    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    capsys.readouterr()
    # 新しい便は触られない (追記は 0 行・開いたまま・閉じる要求も増えない)
    assert ledger.read_bytes() == before and calls.count(CLOSE) == 1
    new_run = [d for d in dispatch_ledger.load_dispatches(ledger) if d.tab_session_id == "tab-next"]
    assert [d.status for d in new_run] == ["open"]


@pytest.mark.parametrize("damage", ["old-format", "other-spawn", "other-tab", "other-slug", "other-ledger"])
def test_sk_r3_09_a_record_that_does_not_match_the_run_writes_nothing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux, damage,
) -> None:
    ledger, dispatch_dir, calls = _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux)
    verdict = dispatch_dir / "VERDICT.md"
    text = verdict.read_text(encoding="utf-8")
    if damage == "old-format":
        # 構造のある記録が無い (文字列の slug だけが残る) 旧い形
        text = text.split("## Pending ledger record")[0]
    else:
        key = {"other-spawn": "- Spawn: ", "other-tab": "- Tab: ", "other-slug": "- Slug: ",
               "other-ledger": "- Ledger: "}[damage]
        text = "\n".join(line + "-x" if line.startswith(key) else line for line in text.splitlines()) + "\n"
    verdict.write_text(text, encoding="utf-8")
    before = ledger.read_bytes()

    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 3
    assert "CONFIG-ERROR" in capsys.readouterr().out
    assert ledger.read_bytes() == before and calls.count(CLOSE) == 1


def test_sk_r3_10_a_closed_row_that_is_already_in_the_ledger_finishes_the_retry_without_another_row(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    ledger, dispatch_dir, calls = _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux)
    # 別の書き手が正しい closed の行を先に反映した (現在の便の選び方では「閉鎖済み」で選べなくなる)
    dispatch_ledger.update_record(ledger, slug=SLUG, tab_session_id="tab-new", status="closed",
                                  close_unknown_tab="", reason="close-tab", verify="auto-pass")
    before = ledger.read_bytes()

    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    assert f"VERDICT DONE-VERIFIED-CLOSED slug={SLUG}" in capsys.readouterr().out
    assert ledger.read_bytes() == before and calls.count(CLOSE) == 1
    assert "DONE-VERIFIED-CLOSED" in (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")


def test_sk_r3_10_running_the_retry_again_ends_in_the_same_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    ledger, dispatch_dir, calls = _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux)
    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    after_first = ledger.read_bytes()
    assert ledger_rows(ledger)[-1].get("status") == "closed"
    capsys.readouterr()

    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    assert ledger.read_bytes() == after_first and calls.count(CLOSE) == 1
    assert f"DONE-VERIFIED-CLOSED slug={SLUG}" in capsys.readouterr().out


def test_sk_r3_17_the_retry_keeps_the_gate_commands_and_exit_values_of_the_original_verdict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    ledger, dispatch_dir, calls = _pending_after_the_tab_closed(tmp_path, monkeypatch, capsys, mycmux)
    verdict = dispatch_dir / "VERDICT.md"
    pending_text = verdict.read_text(encoding="utf-8")
    assert "- Command: `echo ok`" in pending_text and "- Exit code: 0" in pending_text
    pending_stamp = next(l for l in pending_text.splitlines() if l.startswith("- Timestamp:"))

    assert dispatch_watch.main(["--slug", SLUG, "--retry-ledger"]) == 0
    text = verdict.read_text(encoding="utf-8")
    assert "- Command: `echo ok`" in text and "- Exit code: 0" in text  # 検収の記録は残る
    assert f"- Verdict: DONE-VERIFIED-CLOSED slug={SLUG}" in text
    assert "TAB-CLOSED-LEDGER-PENDING" not in text.split("## Pending ledger record")[0]
    assert "- Ledger reflected at:" in text and f"- Pending since: {pending_stamp[len('- Timestamp:'):].strip()}" in text


# --- SK-r4-06: 要求のあいだに別の書き手が閉じても、結果が分からない要求なら「閉じた」と言わない -----------------


def _closed_by_someone_else_during_the_request(ledger, outcome):
    """close-tab の要求の最中に、別の書き手が台帳へ closed を書く。outcome は要求の結果 (応答または例外)。"""
    def reply():
        dispatch_ledger._write_line(ledger, {
            "ts": "2026-08-13T10:05:00", "slug": SLUG, "spawn_ts": "2026-08-13T10:00:00",
            "tab_session_id": "tab-new", "status": "closed", "reason": "parent-closed"})
        return outcome

    return reply


def test_sk_r4_06_a_timed_out_request_while_someone_else_closes_the_run_is_close_unknown_not_already_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    replies[CLOSE] = _closed_by_someone_else_during_the_request(ledger, subprocess.TimeoutExpired(["close-tab"], 8))

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    output = capsys.readouterr().out
    assert f"VERDICT DONE-VERIFIED-CLOSE-UNKNOWN slug={SLUG}" in output
    assert "ALREADY-CLOSED" not in output and "nothing written" not in output
    verdict_text = (dispatch_dir / "VERDICT.md").read_text(encoding="utf-8")
    assert "DONE-VERIFIED-CLOSE-UNKNOWN" in verdict_text and "ALREADY-CLOSED" not in verdict_text
    # 要求の前に保留の行を書いてある (時間切れでは解かない)
    rows = ledger_rows(ledger)
    assert any(row.get("event") == "close-tab-pending" and row.get("close_unknown_tab") == "tab-new" for row in rows)
    assert not any(row.get("event") == "close-tab-settled" for row in rows)


def test_concurrent_close_with_a_negative_reply_reports_unknown_but_clears_the_mark(
    tmp_path, monkeypatch, capsys, mycmux,
):
    replies, calls = mycmux
    ledger, _ = watch_case(tmp_path, monkeypatch)
    replies[CLOSE] = _closed_by_someone_else_during_the_request(ledger, {"closed": False})

    assert dispatch_watch.main(["--slug", SLUG]) == 1
    assert "DONE-VERIFIED-CLOSE-UNKNOWN" in capsys.readouterr().out
    assert calls.count(CLOSE) == 1
    assert any(row.get("event") == "close-tab-settled" for row in ledger_rows(ledger))
    assert dispatch_ledger.load_result(ledger).pending_close == {}


def test_sk_r4_06_a_closed_tab_reply_while_someone_else_closes_the_run_stays_already_closed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys, mycmux,
) -> None:
    """対照: 要求の結果が分かっている (close_tab_error が無い) already-closed は今のまま終了 0。"""
    replies, calls = mycmux
    ledger, dispatch_dir = watch_case(tmp_path, monkeypatch)
    replies[CLOSE] = _closed_by_someone_else_during_the_request(ledger, {"closed": True})

    assert dispatch_watch.main(["--slug", SLUG]) == 0
    output = capsys.readouterr().out
    assert f"VERDICT DONE-VERIFIED-ALREADY-CLOSED slug={SLUG}" in output
    assert "nothing written" not in output  # 要求の前に保留の行を書いているので、書いていないとは言わない
