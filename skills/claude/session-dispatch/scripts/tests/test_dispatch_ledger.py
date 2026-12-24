"""dispatch_ledger の契約テスト (B1/B6): マージ廃止・snake 書き込み・repair の正規化."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

import dispatch_ledger


def write_lines(path: Path, lines: list[str]) -> Path:
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return path


# --- 後勝ちシャローマージの廃止 ------------------------------------------------


def test_same_slug_different_tab_is_a_separate_dispatch(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [
            json.dumps(
                {
                    "ts": "2026-08-01T10:00:00",
                    "slug": "260801-foo",
                    "dir": "d1",
                    "cwd": "c1",
                    "tab_session_id": "tab-old",
                    "status": "open",
                }
            ),
            json.dumps({"ts": "2026-08-01T11:00:00", "slug": "260801-foo", "status": "closed"}),
            json.dumps(
                {
                    "ts": "2026-08-05T10:00:00",
                    "slug": "260801-foo",
                    "dir": "d2",
                    "tab_session_id": "tab-new",
                    "status": "open",
                }
            ),
        ],
    )
    dispatches = dispatch_ledger.load_dispatches(ledger)
    assert len(dispatches) == 2
    old, new = dispatches
    assert old.tab_session_id == "tab-old"
    assert old.status == "closed"
    # 新しいレコードに無いキー (cwd) が旧レコードから生き残らないこと
    assert new.tab_session_id == "tab-new"
    assert new.get("cwd") is None
    assert new.status == "open"


def test_status_only_row_attaches_to_latest_dispatch(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [
            json.dumps(
                {"ts": "2026-08-01T10:00:00", "slug": "260801-foo", "tab_session_id": "a", "status": "open"}
            ),
            json.dumps(
                {"ts": "2026-08-02T10:00:00", "slug": "260801-foo", "tab_session_id": "b", "status": "open"}
            ),
            json.dumps({"ts": "2026-08-02T11:00:00", "slug": "260801-foo", "status": "closed"}),
        ],
    )
    first, second = dispatch_ledger.load_dispatches(ledger)
    assert first.status == "open"
    assert second.status == "closed"


def test_spawn_ts_targets_the_right_dispatch(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [
            json.dumps(
                {"ts": "2026-08-01T10:00:00", "slug": "260801-foo", "tab_session_id": "a", "status": "open"}
            ),
            json.dumps(
                {"ts": "2026-08-02T10:00:00", "slug": "260801-foo", "tab_session_id": "b", "status": "open"}
            ),
        ],
    )
    dispatch_ledger.update_record(
        ledger, slug="260801-foo", spawn_ts="2026-08-01T10:00:00", status="closed"
    )
    first, second = dispatch_ledger.load_dispatches(ledger)
    assert first.status == "closed"
    assert second.status == "open"


def test_camel_case_rows_are_readable(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [json.dumps({"ts": "2026-08-01T10:00:00", "slug": "260801-foo", "tabSessionId": "a", "status": "open"})],
    )
    (dispatch,) = dispatch_ledger.load_dispatches(ledger)
    assert dispatch.tab_session_id == "a"


# --- status 語彙 --------------------------------------------------------------


def test_closed_status_set_covers_the_real_vocabulary() -> None:
    assert dispatch_ledger.is_closed("closed")
    assert dispatch_ledger.is_closed("done-verified-closed")
    assert dispatch_ledger.is_closed("abandoned")
    assert dispatch_ledger.is_closed("fallback-inline")
    # done は「子の自己申告」であってペインは生きている
    assert not dispatch_ledger.is_closed("done")
    assert not dispatch_ledger.is_closed("open")
    assert not dispatch_ledger.is_closed("running")
    # 未知・空は「閉じていない」側 (fail-closed)
    assert not dispatch_ledger.is_closed("something-new")
    assert not dispatch_ledger.is_closed(None)


# --- 書き込み -----------------------------------------------------------------


def test_append_rejects_undated_slug(tmp_path: Path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    with pytest.raises(ValueError):
        dispatch_ledger.append_record(ledger, {"slug": "kaiteibin", "status": "open"})
    assert not ledger.exists()


def test_append_rejects_unknown_status(tmp_path: Path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    with pytest.raises(ValueError):
        dispatch_ledger.append_record(ledger, {"slug": "260813-foo", "status": "in-progress"})


def test_append_writes_one_ascii_snake_object_per_line(tmp_path: Path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    dispatch_ledger.append_record(
        ledger,
        {
            "slug": "260813-foo",
            "status": "open",
            "tabSessionId": "tab-1",
            "spec": r"C:\Users\example\.claude\dispatch\260813-foo\spec.md",
            "note": "日本語のメモ",
        },
    )
    raw = ledger.read_text(encoding="ascii")
    assert raw.count("\n") == 1
    record = json.loads(raw)
    assert record["tab_session_id"] == "tab-1"
    assert "tabSessionId" not in record
    assert record["spec"].endswith(r"260813-foo\spec.md")
    assert record["note"] == "日本語のメモ"


# --- repair -------------------------------------------------------------------


def test_repair_fixes_escapes_concatenation_camel_and_slug(tmp_path: Path) -> None:
    ledger = tmp_path / "ledger.jsonl"
    good = json.dumps(
        {"ts": "2026-08-01T10:00:00", "slug": "260801-ok", "tab_session_id": "a", "status": "open"}
    )
    raw_backslash = (
        '{"slug":"newbook","ts":"2026-08-10T03:55:00",'
        '"spec":"C:\\Users\\example\\.claude\\dispatch\\260810-newbook\\spec.md",'
        '"tabSessionId":"tab-nb","status":"running"}'
    )
    concatenated = (
        '{"slug":"kaiteibin","status":"done-verified-closed","ts":"2026-08-12T06:02:48"} '
        '{"slug":"wahou","ts":"2026-08-12T06:02:48","tab_session_id":"tab-w","status":"running"}'
    )
    write_lines(ledger, [good, raw_backslash, concatenated, "{not json at all"])

    before = dispatch_ledger.load_result(ledger)
    assert len(before.unparsable_lines) == 3

    stats = dispatch_ledger.repair(ledger)
    assert stats.total_lines == 4
    assert stats.parsable_before == 1
    assert stats.records_after == 4
    assert stats.unrecoverable_lines == [4]
    assert Path(stats.backup_path).is_file()
    assert Path(stats.unrecoverable_path).is_file()
    assert stats.renamed_slugs == {
        "newbook": "260810-newbook",
        "kaiteibin": "260812-kaiteibin",
        "wahou": "260812-wahou",
    }

    after = dispatch_ledger.load_result(ledger)
    assert after.unparsable_lines == []
    slugs = sorted(dispatch.slug for dispatch in after.dispatches)
    assert slugs == ["260801-ok", "260810-newbook", "260812-kaiteibin", "260812-wahou"]
    newbook = next(d for d in after.dispatches if d.slug == "260810-newbook")
    assert newbook.get("spec").endswith(r"260810-newbook\spec.md")
    assert newbook.tab_session_id == "tab-nb"


def test_repair_keeps_the_backup_and_quarantines_nothing_when_clean(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [json.dumps({"ts": "2026-08-01T10:00:00", "slug": "260801-ok", "status": "open"})],
    )
    stats = dispatch_ledger.repair(ledger)
    assert stats.unrecoverable_lines == []
    assert stats.unrecoverable_path == ""
    assert Path(stats.backup_path).read_text(encoding="utf-8").strip().startswith("{")


def test_repair_does_not_overwrite_an_existing_backup(tmp_path: Path) -> None:
    ledger = write_lines(
        tmp_path / "ledger.jsonl",
        [json.dumps({"ts": "2026-08-01T10:00:00", "slug": "260801-ok", "status": "open"})],
    )
    first = dispatch_ledger.repair(ledger)
    second = dispatch_ledger.repair(ledger)
    assert first.backup_path != second.backup_path
    assert Path(first.backup_path).is_file()


def test_fix_backslash_escapes_keeps_valid_sequences() -> None:
    assert dispatch_ledger.fix_backslash_escapes(r'"a\\b"') == r'"a\\b"'
    assert dispatch_ledger.fix_backslash_escapes(r'"a\nb"') == r'"a\nb"'
    assert dispatch_ledger.fix_backslash_escapes(r'"\u3042"') == r'"\u3042"'
    assert dispatch_ledger.fix_backslash_escapes(r'"C:\Users"') == r'"C:\\Users"'


def test_split_concatenated_objects_ignores_braces_in_strings() -> None:
    text = '{"a":"}{"} {"b":1}'
    assert dispatch_ledger.split_concatenated_objects(text) == ['{"a":"}{"}', '{"b":1}']


def test_append_maps_spawn_ids_and_round_trips_through_cli(tmp_path, capsys):
    ledger = tmp_path / "ledger.jsonl"
    payload = {"sessionId": "pty-1", "tabId": "tab-1", "placement": "tab"}
    assert dispatch_ledger.main([
        "--ledger", str(ledger), "append", "--slug", "260907-new",
        "--json", json.dumps(payload),
    ]) == 0
    row = json.loads(capsys.readouterr().out)
    assert row["tab_session_id"] == "pty-1"
    assert row["tab_id"] == "tab-1"
    assert row["session_id"] == "pty-1"
    assert all(dispatch_ledger.snake_key(key) == key for key in row)
    assert dispatch_ledger.load_dispatches(ledger)[0].tab_session_id == "pty-1"


@pytest.mark.parametrize("aliases", [
    {"sessionId": "a", "session_id": "b"},
    {"sessionId": "a", "tab_session_id": "b"},
    {"session_id": "a", "tabSessionId": "b"},
    {"tabSessionId": "a", "tab_session_id": "b"},
    {"tabId": "a", "tab_id": "b"},
])
@pytest.mark.parametrize("reverse", [False, True])
def test_append_rejects_conflicting_aliases_without_touching_ledger(tmp_path, aliases, reverse):
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_text("{}\n", encoding="utf-8")
    before = ledger.read_bytes()
    if reverse:
        aliases = dict(reversed(list(aliases.items())))
    with pytest.raises(ValueError, match="conflicting aliases"):
        dispatch_ledger.append_record(ledger, {"slug": "260907-new", "status": "open", **aliases})
    assert ledger.read_bytes() == before


def test_append_accepts_equal_aliases(tmp_path):
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "260907-new", "status": "open",
        "sessionId": "pty-1", "session_id": "pty-1", "tab_session_id": "pty-1",
        "tabId": "tab-1", "tab_id": "tab-1",
    })
    assert row["tab_session_id"] == "pty-1"
    assert row["tab_id"] == "tab-1"


def test_historical_session_id_is_not_inferred(tmp_path):
    ledger = tmp_path / "ledger.jsonl"
    ledger.write_text(json.dumps({
        "slug": "260907-old", "status": "open", "sessionId": "legacy-pty",
    }) + "\n", encoding="utf-8")
    before = ledger.read_bytes()
    assert dispatch_ledger.load_dispatches(ledger)[0].tab_session_id is None
    assert ledger.read_bytes() == before


def test_update_keeps_explicit_tab_session_id_flag(tmp_path, capsys):
    ledger = tmp_path / "ledger.jsonl"
    assert dispatch_ledger.main([
        "--ledger", str(ledger), "update", "--slug", "260907-new",
        "--tab-session-id", "pty-1", "--status", "close_failed",
    ]) == 0
    assert json.loads(capsys.readouterr().out)["tab_session_id"] == "pty-1"
    dispatch = dispatch_ledger.load_dispatches(ledger)[0]
    assert dispatch.status == "close_failed"
    assert not dispatch.closed


# --- 便の同一性 (2026-09-09 の幽霊便) ------------------------------------------


def test_off_by_seconds_spawn_ts_attaches_to_the_real_run_via_tab_session_id(tmp_path):
    """2026-09-09 の実害そのもの。

    open 行は spawn_ts キーを持たず、後続行は open 行の ts を名乗る。10 秒ずれた
    closed を書くと load_result は当たり先を見つけられず、警告も出さずに別の便を
    作っていた。結果、本物の便は open のまま監視に lost にされ、幽霊便だけが
    closed になった。tab session id が一致するなら、ずれた spawn_ts より
    そちらを信じる。
    """
    ledger = tmp_path / "ledger.jsonl"
    dispatch_ledger.append_record(ledger, {
        "slug": "260909-followup", "status": "open", "tab_session_id": "pty-real",
    }, ledger_ts="2033-05-17T10:37:29")

    dispatch_ledger.update_record(
        ledger, slug="260909-followup", spawn_ts="2033-05-17T10:37:39",
        tab_session_id="pty-real", status="closed")

    runs = dispatch_ledger.load_dispatches(ledger)
    assert len(runs) == 1
    assert runs[0].spawn_ts == "2033-05-17T10:37:29"
    assert runs[0].status == "closed"


def test_unresolvable_spawn_ts_is_refused_instead_of_forking_a_phantom(tmp_path):
    """当たり先が無いキーは、黙って新しい便を作らずに拒む。"""
    ledger = tmp_path / "ledger.jsonl"
    dispatch_ledger.append_record(ledger, {
        "slug": "260909-followup", "status": "open", "tab_session_id": "pty-real",
    }, ledger_ts="2033-05-17T10:37:29")

    with pytest.raises(ValueError) as excinfo:
        dispatch_ledger.update_record(
            ledger, slug="260909-followup", spawn_ts="2033-05-17T10:37:39",
            status="closed")
    assert "2033-05-17T10:37:29" in str(excinfo.value)
    assert len(dispatch_ledger.load_dispatches(ledger)) == 1


def test_a_slug_with_no_rows_yet_still_accepts_a_diff_row(tmp_path):
    """初回の便や、まだ open 行が無い slug は従来どおり書ける。"""
    ledger = tmp_path / "ledger.jsonl"
    dispatch_ledger.update_record(
        ledger, slug="260909-brand-new", spawn_ts="2026-09-09T10:00:00",
        tab_session_id="pty-x", status="open")
    assert dispatch_ledger.load_dispatches(ledger)[0].status == "open"


@pytest.mark.parametrize("identity", [
    {"tab_id": "child-tab"},
    {"tab_session_id": "child-session"},
    {"session_id": "child-session"},
    {"tabId": "child-tab"},
    {"sessionId": "child-session"},
])
def test_append_records_environment_parent_for_seat_rows(tmp_path, monkeypatch, identity):
    monkeypatch.setenv("MYCMUX_TAB_ID", "parent-tab")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "parent-session")
    ledger = tmp_path / "ledger.jsonl"
    payload = {"slug": "261005-child", "status": "open", **identity}
    before = dict(payload)
    row = dispatch_ledger.append_record(ledger, payload)
    assert row["parent_tab_id"] == "parent-tab"
    assert row["parent_session_id"] == "parent-session"
    assert json.loads(ledger.read_text(encoding="ascii")) == row
    assert dispatch_ledger.load_dispatches(ledger)[0].get("parent_tab_id") == "parent-tab"
    assert payload == before


@pytest.mark.parametrize("explicit_parent", ["chosen-parent", None])
def test_append_does_not_overwrite_explicit_parent(tmp_path, monkeypatch, explicit_parent):
    monkeypatch.setenv("MYCMUX_TAB_ID", "environment-parent")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "environment-session")
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "261005-child", "tab_id": "child-tab",
        "parentTabId": explicit_parent, "parentSessionId": "chosen-session",
    })
    assert row["parent_tab_id"] == explicit_parent
    assert row["parent_session_id"] == "chosen-session"


@pytest.mark.parametrize("parent_tab_id", [None, ""])
def test_append_does_not_infer_parent_without_tab_environment(tmp_path, monkeypatch, parent_tab_id):
    if parent_tab_id is None:
        monkeypatch.delenv("MYCMUX_TAB_ID", raising=False)
    else:
        monkeypatch.setenv("MYCMUX_TAB_ID", parent_tab_id)
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "parent-session")
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "261005-child", "tab_id": "child-tab",
    })
    assert "parent_tab_id" not in row
    assert "parent_session_id" not in row


@pytest.mark.parametrize("tab_key", ["tab_id", "tabId"])
def test_append_does_not_record_itself_as_parent(tmp_path, monkeypatch, tab_key):
    monkeypatch.setenv("MYCMUX_TAB_ID", "same-tab")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "parent-session")
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "261005-child", tab_key: "same-tab", "session_id": "child-session",
    })
    assert "parent_tab_id" not in row
    assert "parent_session_id" not in row


def test_append_does_not_infer_parent_for_non_seat_row(tmp_path, monkeypatch):
    monkeypatch.setenv("MYCMUX_TAB_ID", "parent-tab")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "parent-session")
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "261005-child", "status": "done",
    })
    assert "parent_tab_id" not in row
    assert "parent_session_id" not in row


@pytest.mark.parametrize("parent_session_id", [None, ""])
def test_append_parent_session_is_optional(tmp_path, monkeypatch, parent_session_id):
    monkeypatch.setenv("MYCMUX_TAB_ID", "parent-tab")
    if parent_session_id is None:
        monkeypatch.delenv("MYCMUX_PANE_SESSION_ID", raising=False)
    else:
        monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", parent_session_id)
    row = dispatch_ledger.append_record(tmp_path / "ledger.jsonl", {
        "slug": "261005-child", "tab_id": "child-tab",
    })
    assert row["parent_tab_id"] == "parent-tab"
    assert "parent_session_id" not in row


def test_update_does_not_infer_environment_parent(tmp_path, monkeypatch):
    monkeypatch.setenv("MYCMUX_TAB_ID", "parent-tab")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "parent-session")
    ledger = tmp_path / "ledger.jsonl"
    row = dispatch_ledger.update_record(
        ledger, slug="261005-child", tab_session_id="child-session",
        tab_id="child-tab", status="open", ledger_ts="2026-10-05T22:00:00",
    )
    expected = {
        "ts": "2026-10-05T22:00:00", "slug": "261005-child",
        "tab_session_id": "child-session", "status": "open", "tab_id": "child-tab",
    }
    assert row == expected
    assert json.loads(ledger.read_text(encoding="ascii")) == expected


def test_append_preserves_explicit_parent_session_without_parent_tab(tmp_path, monkeypatch):
    monkeypatch.setenv("MYCMUX_TAB_ID", "environment-parent")
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "environment-session")
    path = tmp_path / "ledger.jsonl"
    row = dispatch_ledger.append_record(path, {
        "slug": "261107-child", "tab_id": "child-tab", "parent_session_id": "chosen-session",
    })
    assert row["parent_tab_id"] == "environment-parent"
    assert row["parent_session_id"] == "chosen-session"
    assert json.loads(path.read_text(encoding="ascii"))["parent_session_id"] == "chosen-session"


# --- bind ---------------------------------------------------------------------

BIND_SLUG = "261126-goal-bind"
BIND_TAB = "pty-target"
BIND_CWD = r"C:\Work\Goal-bind"
BIND_SPAWN = datetime(2026, 11, 26, 12, 36, 41)
SESSION_A = "abcdef12-3456-789a-bcde-f012345678ab"
SESSION_B = "abcdef12-3456-789a-bcde-f012345678bc"
SESSION_C = "abcdef12-3456-789a-bcde-f012345678cd"


@pytest.fixture
def bind_clock(monkeypatch):
    clock = SimpleNamespace(
        time=lambda: (BIND_SPAWN + timedelta(days=2)).timestamp(),
        monotonic=time.monotonic, sleep=time.sleep,
    )
    monkeypatch.setattr(dispatch_ledger, "time", clock)
    return clock


@pytest.fixture
def bind_sources(tmp_path, monkeypatch, bind_clock):
    panes = tmp_path / "panes.json"
    set_pane_tabs(panes, {"sessionId": BIND_TAB})
    codex = tmp_path / "codex-sessions"
    claude = tmp_path / "claude-projects"
    monkeypatch.setenv("DISPATCH_BIND_PANES_JSON", str(panes))
    monkeypatch.setenv("DISPATCH_BIND_CODEX_SESSIONS", str(codex))
    monkeypatch.setenv("DISPATCH_BIND_CLAUDE_PROJECTS", str(claude))

    def unexpected_mycmux(*args, **kwargs):
        pytest.fail("bind tests must use the pane fixture")

    monkeypatch.setattr(dispatch_ledger.subprocess, "run", unexpected_mycmux)
    return panes, codex, claude


def add_bind_run(ledger, *, spawn=BIND_SPAWN, **fields):
    record = {
        "slug": BIND_SLUG, "tab_session_id": BIND_TAB, "cwd": BIND_CWD,
        "kind": "codex", "status": "open",
    }
    record.update(fields)
    dispatch_ledger.append_record(ledger, record, ledger_ts=spawn.isoformat())


@pytest.fixture
def bind_ledger(tmp_path, bind_sources):
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger)
    return ledger


def run_bind(ledger, capsys, *options, selector=("--tab-session-id", BIND_TAB), slug=BIND_SLUG):
    code = dispatch_ledger.main([
        "--ledger", str(ledger), "bind", "--slug", slug, *selector, *options,
    ])
    output = capsys.readouterr()
    assert output.err == ""
    assert len(output.out.splitlines()) == 1
    reply = json.loads(output.out)
    assert set(reply) == {
        "ok", "slug", "tab_session_id", "goal_id", "agent_session_id",
        "bound_by", "deliverables", "wrote", "wrote_fields", "reason",
    }
    assert reply["wrote"] is bool(reply["wrote_fields"])
    return code, reply


@pytest.mark.parametrize("flag,value", [
    ("--goal-id", ""),
    ("--goal-id", "g:"),
    ("--goal-id", "g" * 201),
    ("--goal-id", "g:with/slash"),
    ("--goal-id", "g:unicode-\u65e5"),
    ("--goal-id", "g:trailing\n"),
    ("--agent-session-id", ""),
    ("--agent-session-id", SESSION_A.replace("-", "")),
    ("--agent-session-id", SESSION_A[:-1] + "g"),
    ("--agent-session-id", "{" + SESSION_A + "}"),
    ("--agent-session-id", SESSION_A + "\n"),
])
def test_bind_rejects_invalid_id_shapes(bind_ledger, capsys, flag, value):
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, flag, value)
    assert code != 0
    assert not reply["ok"] and not reply["wrote"]
    assert flag in reply["reason"]
    assert bind_ledger.read_bytes() == before


def test_bind_writes_given_ids_as_one_snake_case_row_and_merges(bind_ledger, capsys, monkeypatch):
    add_bind_run(bind_ledger, spawn=BIND_SPAWN + timedelta(seconds=1), tab_session_id="pty-other")
    now = "2026-11-26T12:40:00"
    monkeypatch.setattr(dispatch_ledger, "local_timestamp", lambda: now)
    goal = "g:case-stage:1234567890123:abc.def_01-2"
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", goal,
                           "--agent-session-id", SESSION_A.upper())
    assert code == 0
    assert reply == {
        "ok": True, "slug": BIND_SLUG, "tab_session_id": BIND_TAB, "goal_id": goal,
        "agent_session_id": SESSION_A, "bound_by": "given", "deliverables": [], "wrote": True,
        "wrote_fields": ["goal_id", "agent_session_id"], "reason": "bound",
    }

    lines = bind_ledger.read_text(encoding="ascii").splitlines()
    assert len(lines) == 3
    patch = json.loads(lines[-1])
    assert patch == {
        "ts": now, "slug": BIND_SLUG, "spawn_ts": BIND_SPAWN.isoformat(),
        "tab_session_id": BIND_TAB, "goal_id": goal, "agent_session_id": SESSION_A,
        "bound_at": now, "bound_by": "given", "goal_bound_by": "given", "goal_bound_at": now,
    }
    assert lines[-1] == json.dumps(patch, ensure_ascii=True)
    assert all(dispatch_ledger.snake_key(key) == key for key in patch)
    target, other = dispatch_ledger.load_dispatches(bind_ledger)
    assert (target.get("goal_id"), target.get("agent_session_id")) == (goal, SESSION_A)
    assert (other.get("goal_id"), other.get("agent_session_id")) == (None, None)
    assert dispatch_ledger.main(["--ledger", str(bind_ledger), "list"]) == 0
    target_row, other_row = json.loads(capsys.readouterr().out)
    assert (target_row["goal_id"], target_row["agent_session_id"]) == (goal, SESSION_A)
    assert (other_row["goal_id"], other_row["agent_session_id"]) == (None, None)


@pytest.mark.parametrize("goal", ["g:1", "g:" + "z" * 198])
def test_bind_accepts_goal_by_itself_then_session_by_itself(bind_ledger, capsys, goal):
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", goal)
    assert code == 0 and reply["wrote_fields"] == ["goal_id"]
    assert reply["agent_session_id"] is None and reply["bound_by"] is None
    code, reply = run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A)
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
    assert reply["goal_id"] == goal
    assert dispatch_ledger.load_dispatches(bind_ledger)[0].get("goal_id") == goal


def test_bind_refuses_conflicts_and_records_replaced_values(bind_ledger, capsys):
    assert run_bind(bind_ledger, capsys, "--goal-id", "g:old",
                    "--agent-session-id", SESSION_A)[0] == 0
    before = bind_ledger.read_bytes()
    for flag, value in (("--goal-id", "g:new"), ("--agent-session-id", SESSION_B)):
        code, reply = run_bind(bind_ledger, capsys, flag, value)
        assert code == 2 and not reply["wrote"] and "already set" in reply["reason"]
        assert ("--replace" in reply["reason"]) is (flag == "--agent-session-id")
        assert bind_ledger.read_bytes() == before

    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:new",
                           "--agent-session-id", SESSION_B, "--replace")
    assert code == 0 and reply["wrote"]
    (target,) = dispatch_ledger.load_dispatches(bind_ledger)
    assert (target.get("goal_id"), target.get("agent_session_id")) == ("g:new", SESSION_B)
    assert target.get("replaced_goal_id") == "g:old"
    assert target.get("replaced_agent_session_id") == SESSION_A

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:new",
                           "--agent-session-id", SESSION_B.upper(), "--replace")
    assert code == 0 and reply["ok"] and not reply["wrote"]
    assert reply["reason"] == "unchanged"
    assert bind_ledger.read_bytes() == before


def test_bind_dry_run_shows_spawn_target_with_no_tab(tmp_path, bind_sources, capsys):
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, tab_session_id=None)
    before = ledger.read_bytes()
    selector = ("--spawn-ts", BIND_SPAWN.isoformat())
    code, reply = run_bind(ledger, capsys, "--goal-id", "g:dry", "--agent-session-id",
                           SESSION_A, "--dry-run", selector=selector)
    assert code == 0 and reply["ok"] and not reply["wrote"]
    assert reply["tab_session_id"] is None
    assert (reply["goal_id"], reply["agent_session_id"]) == ("g:dry", SESSION_A)
    assert f"{BIND_SLUG}@{BIND_SPAWN.isoformat()}" in reply["reason"]
    assert ledger.read_bytes() == before


def set_pane_tabs(panes, *tabs):
    write_lines(panes, [json.dumps({"panes": [{"tabs": list(tabs)}]})])


def add_rollout(root, sid, started, *, cwd=BIND_CWD, preceding=(), source="cli", originator=None):
    local = started.astimezone()
    directory = root / f"{local:%Y}" / f"{local:%m}" / f"{local:%d}"
    directory.mkdir(parents=True, exist_ok=True)
    utc = local.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    meta = {
        "type": "session_meta", "timestamp": utc,
        "payload": {"id": sid, "cwd": cwd, "timestamp": utc},
    }
    if source is not None:
        meta["payload"]["source"] = source
    if originator is not None:
        meta["payload"]["originator"] = originator
    return write_lines(directory / f"rollout-{sid.lower()}.jsonl",
                       [json.dumps(row) for row in (*preceding, meta)])


@pytest.mark.parametrize("candidate_cwd, binds", [("/work/Atlas", False), ("/work/atlas", True)])
def test_bind_codex_preserves_posix_cwd_case(tmp_path, bind_sources, capsys, candidate_cwd, binds):
    _, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, cwd="/work/atlas")
    before = ledger.read_bytes()
    add_rollout(codex, SESSION_A, BIND_SPAWN, cwd=candidate_cwd)

    code, reply = run_bind(ledger, capsys, "--find-session")

    assert (code == 0) is binds
    assert reply["agent_session_id"] == (SESSION_A if binds else None)
    assert (ledger.read_bytes() != before) is binds


@pytest.mark.parametrize("candidate_cwd, binds", [
    (r"D:\Samples\atlas_a", False),
    (None, False),
    (r"d:\samples\ATLAS-a", True),
])
def test_bind_claude_verifies_cwd_inside_the_transcript(
    tmp_path, bind_sources, fixture_birthtimes, capsys, candidate_cwd, binds,
):
    _, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, cwd=r"D:\Samples\atlas-a", kind="claude")
    before = ledger.read_bytes()
    folder = claude / "D--Samples-atlas-a"
    folder.mkdir(parents=True)
    records = [
        {"type": "queue-operation", "sessionId": SESSION_A},
        {"type": "user", "sessionId": SESSION_A, "cwd": candidate_cwd},
    ]
    transcript = write_lines(folder / f"{SESSION_A}.jsonl", [json.dumps(r) for r in records])
    fixture_birthtimes[transcript] = BIND_SPAWN

    code, reply = run_bind(ledger, capsys, "--find-session")

    assert (code == 0) is binds
    assert reply["agent_session_id"] == (SESSION_A if binds else None)
    assert (ledger.read_bytes() != before) is binds


@pytest.mark.parametrize("extended,competing", [(False, False), (True, False), (False, True)])
def test_bind_windows_unc_aliases_have_one_identity(
    tmp_path, bind_sources, capsys, extended, competing,
):
    panes, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, cwd=r"\\SERVER\SHARE\Atlas")
    cwd = r"\\?\UNC\server\share\Atlas" if extended else "//server/share/atlas"
    add_rollout(codex, SESSION_A, BIND_SPAWN, cwd=cwd)
    if competing:
        set_pane_tabs(panes, {"sessionId": BIND_TAB},
                      {"sessionId": "pty-other", "agentKind": "codex", "cwd": "//server/share/atlas"})
        # The target transcript is the exact spelling, so an overlooked peer would bind.
        add_rollout(codex, SESSION_A, BIND_SPAWN, cwd=r"\\SERVER\SHARE\Atlas")
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == (2 if competing else 0)
    assert reply["agent_session_id"] == (None if competing else SESSION_A)


@pytest.mark.parametrize("second", [False, True])
def test_bind_claude_searches_resolved_junction_folder(
    tmp_path, bind_sources, fixture_birthtimes, monkeypatch, capsys, second,
):
    _, _, projects = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    directory = r"C:\Work\Link"
    real = r"C:\Different\Actual"
    add_bind_run(ledger, kind="claude", cwd=directory)
    # Windows directory APIs are simulated so both host OSes use the same volume and file ID.
    stat_original, resolve_original = os.stat, Path.resolve

    def fake_stat(path, *args, **kwargs):
        if str(path).replace("/", "\\").casefold() in {s.casefold() for s in (directory, real)}:
            return SimpleNamespace(st_dev=246, st_ino=824, st_mode=0o40700)
        return stat_original(path, *args, **kwargs)

    def fake_resolve(path, *args, **kwargs):
        if str(path).casefold() == directory.casefold():
            return Path(real)
        return resolve_original(path, *args, **kwargs)

    cases = [("C--Different-Actual", SESSION_A, real)]
    if second:
        cases.append(("C--Work-Link", SESSION_B, directory))
    for folder, sid, cwd in cases:
        folder = projects / folder
        folder.mkdir(parents=True)
        file = write_lines(folder / f"{sid}.jsonl", [json.dumps({"sessionId": sid, "cwd": cwd})])
        fixture_birthtimes[file] = BIND_SPAWN
    monkeypatch.setattr(os, "stat", fake_stat)
    monkeypatch.setattr(Path, "resolve", fake_resolve)
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == (2 if second else 0)
    assert reply["agent_session_id"] == (None if second else SESSION_A)


@pytest.mark.skipif(os.name != "nt", reason="requires Windows extended-path semantics")
def test_extended_drive_cwd_with_terminal_dot_is_not_a_codex_candidate():
    cwd = Path(__file__).resolve().parent.parent
    normal_dot = str(cwd) + "."
    extended_dot = "\\\\?\\" + normal_dot
    # Only the ordinary spelling drops the dot. The extended spelling reaches
    # the literal filesystem name, which does not exist in this checkout.
    assert Path(normal_dot).stat().st_ino == cwd.stat().st_ino
    with pytest.raises(FileNotFoundError):
        os.stat(extended_dot)
    metadata = {"type": "session_meta", "payload": {
        "source": "cli", "cwd": extended_dot, "id": SESSION_A, "timestamp": BIND_SPAWN.isoformat(),
    }}
    assert (dispatch_ledger._same_cwd(extended_dot, str(cwd)),
            dispatch_ledger._codex_metadata(metadata, str(cwd))[0]) == (False, None)


@pytest.mark.parametrize("path_kind", ["drive", "unc"])
def test_bind_rejects_unopened_extended_cwd_with_a_different_separator(
    tmp_path, bind_sources, capsys, monkeypatch, path_kind,
):
    _, codex, _ = bind_sources
    if path_kind == "drive":
        cwd = r"\\?\D:\\sample-atlas\scripts"
    else:
        cwd = r"\\?\UNC\fixture-host\sample-share\scripts."
    prefix, separator, name = cwd.rpartition("\\")
    assert separator
    unusable_cwd = prefix + "/" + name
    stat_original = os.stat
    queries = []

    def fake_stat(path, *args, **kwargs):
        if isinstance(path, str) and path in {cwd, unusable_cwd}:
            queries.append(path)
            if path == unusable_cwd:
                raise FileNotFoundError(path)
            return SimpleNamespace(st_dev=8, st_ino=27, st_mode=0o40700)
        return stat_original(path, *args, **kwargs)

    monkeypatch.setattr(os, "stat", fake_stat)
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, cwd=cwd)
    add_rollout(codex, SESSION_A, BIND_SPAWN, cwd=unusable_cwd)
    before = ledger.read_bytes()

    code, reply = run_bind(ledger, capsys, "--find-session")

    assert {cwd, unusable_cwd} <= set(queries)
    assert (code, reply["agent_session_id"], reply["wrote"], ledger.read_bytes() == before) == (
        2, None, False, True,
    )
    assert "session candidates=0" in reply["reason"]


def test_extended_unc_uses_the_literal_path_for_directory_identity(monkeypatch):
    ordinary = r"\\fixture-host\sample-share\atlas"
    dotted = r"\\?\UNC\fixture-host\sample-share\atlas."
    alias = r"R:\atlas-link"
    observed = []

    def directory_id(spelling):
        observed.append(spelling)
        return {ordinary: (3, 10), dotted: (3, 11), alias: (3, 11)}.get(spelling)

    monkeypatch.setattr(dispatch_ledger, "_windows_directory_id", directory_id)
    result = (dispatch_ledger._same_cwd(dotted, ordinary),
              dispatch_ledger._same_cwd(dotted, alias))
    assert (result, observed) == ((False, True), [dotted, ordinary, dotted, alias])


@pytest.mark.parametrize("source", ["missing-tab-id", "same-tab-history"])
def test_bind_unknown_cwd_needs_a_different_tab_as_owner(
    tmp_path, bind_sources, fixture_birthtimes, capsys, source,
):
    panes, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="claude")
    fixture_birthtimes[add_claude_transcript(claude, SESSION_A)] = BIND_SPAWN
    fixture_birthtimes[add_claude_transcript(claude, SESSION_B, {"type": "queue-operation"})] = BIND_SPAWN
    if source == "missing-tab-id":
        set_pane_tabs(panes, {"sessionId": BIND_TAB}, {"agentSessionId": SESSION_B})
    else:
        add_bind_run(ledger, kind="claude", spawn=BIND_SPAWN - timedelta(minutes=2),
                     slug="261126-prior-bind", agent_session_id=SESSION_B)
        assert len(dispatch_ledger.load_dispatches(ledger)) == 2
    before = ledger.read_bytes()

    code, reply = run_bind(ledger, capsys, "--find-session", selector=("--spawn-ts", BIND_SPAWN.isoformat()))

    assert (code, reply["wrote"], reply["agent_session_id"], ledger.read_bytes() == before) == (2, False, None, True)
    assert "could not verify cwd" in reply["reason"]


@pytest.mark.parametrize("claimed", [True, False])
def test_bind_ignores_unknown_cwd_only_for_an_owned_transcript(
    tmp_path, bind_sources, fixture_birthtimes, capsys, claimed,
):
    panes, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="claude")
    fixture_birthtimes[add_claude_transcript(claude, SESSION_A)] = BIND_SPAWN
    fixture_birthtimes[add_claude_transcript(claude, SESSION_B, {"type": "queue-operation"})] = BIND_SPAWN
    if claimed:
        set_pane_tabs(panes, {"sessionId": BIND_TAB}, {"sessionId": "pty-other", "agentSessionId": SESSION_B})
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == (0 if claimed else 2)
    assert reply["agent_session_id"] == (SESSION_A if claimed else None)


@pytest.mark.parametrize("limit_case", ["next_line", "discard_budget", "line_budget", "read_error"])
def test_bind_skips_an_oversized_claude_line_with_bounded_reads(
    tmp_path, bind_sources, fixture_birthtimes, monkeypatch, capsys, limit_case,
):
    _, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="claude")
    cap = dispatch_ledger._METADATA_LINE_LIMIT
    large = cap * (5 if limit_case == "discard_budget" else 1) + 50
    records = ([{"type": "snapshot"}] * 32 if limit_case == "line_budget"
               else [{"type": "snapshot", "text": "x" * large}])
    records.append({"type": "user", "sessionId": SESSION_A, "cwd": BIND_CWD})
    file = add_claude_transcript(claude, SESSION_A, *records)
    fixture_birthtimes[file] = BIND_SPAWN
    if limit_case == "read_error":
        actual_open = Path.open

        def fail_open(path, *args, **kwargs):
            if path == file:
                raise OSError("synthetic unavailable transcript")
            return actual_open(path, *args, **kwargs)

        monkeypatch.setattr(Path, "open", fail_open)
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == (0 if limit_case == "next_line" else 2)
    assert reply["agent_session_id"] == (SESSION_A if limit_case == "next_line" else None)


def add_claude_transcript(root, sid, *records):
    folder = root / "C--Work-Goal-bind"
    folder.mkdir(parents=True, exist_ok=True)
    first_records = records or ({"type": "user", "sessionId": sid, "cwd": BIND_CWD},)
    return write_lines(folder / f"{sid}.jsonl", [json.dumps(row) for row in first_records])


@pytest.fixture
def fixture_birthtimes(monkeypatch):
    created = {}
    stat_path = Path.stat

    def stat_with_fixture_birthtime(path, *args, **kwargs):
        info = stat_path(path, *args, **kwargs)
        if path not in created:
            return info
        return SimpleNamespace(st_mode=info.st_mode, st_ctime=info.st_ctime, st_size=info.st_size,
                               st_birthtime=created[path].timestamp())

    monkeypatch.setattr(Path, "stat", stat_with_fixture_birthtime)
    return created


@pytest.mark.parametrize("fields,expected", [
    ({"agentSessionId": SESSION_A.upper(), "claudeSessionId": SESSION_B}, SESSION_A),
    ({"agentSessionId": None, "claudeSessionId": SESSION_B}, SESSION_B),
])
def test_bind_finds_session_in_matching_pane_tab(bind_ledger, bind_sources, capsys, fields, expected):
    panes, codex, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": "pty-other", "agentSessionId": SESSION_C},
                  {"sessionId": BIND_TAB, **fields})
    add_rollout(codex, SESSION_C, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session", "--goal-id", "g:board")
    assert code == 0 and reply["wrote"]
    assert (reply["agent_session_id"], reply["bound_by"]) == (expected, "mycmux")
    (target,) = dispatch_ledger.load_dispatches(bind_ledger)
    assert (target.get("agent_session_id"), target.get("goal_id")) == (expected, "g:board")


def test_bind_ambiguous_pane_session_ids_do_not_fall_back(bind_ledger, bind_sources, capsys):
    panes, codex, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentSessionId": SESSION_A},
                  {"sessionId": BIND_TAB, "agentSessionId": SESSION_B})
    add_rollout(codex, SESSION_C, BIND_SPAWN)
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and not reply["wrote"]
    assert "candidates=2" in reply["reason"] and "mycmux panes" in reply["reason"]
    assert bind_ledger.read_bytes() == before


def test_bind_finds_codex_by_first_record_and_normalized_cwd(bind_ledger, bind_sources, capsys):
    panes, codex, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": BIND_TAB})
    good = add_rollout(codex, SESSION_A.upper(), BIND_SPAWN, cwd=r"c:/wORK\gOAL-Bind/")
    with good.open("ab") as stream:
        stream.write(b"\xff\n")
    add_rollout(codex, SESSION_B, BIND_SPAWN, cwd=r"C:\Work\Other")
    add_rollout(codex, SESSION_C, BIND_SPAWN, preceding=({"type": "event_msg"},))

    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["wrote"]
    assert (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "codex-rollout")
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and not reply["wrote"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("clock,offset,expected", [
    ((0, 0, 5), -11, False),
    ((0, 0, 5), -10, True),
    ((23, 59, 55), 300, True),
    ((23, 59, 55), 301, False),
])
def test_bind_codex_time_window_across_local_dates(
    tmp_path, bind_sources, capsys, clock, offset, expected,
):
    _, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    spawn = datetime(2026, 11, 26, *clock)
    add_bind_run(ledger, spawn=spawn, kind="bokan", launch_spec={"observed": False},
                 target="Codex gpt-6.2-sol max")
    add_rollout(codex, SESSION_A, spawn + timedelta(seconds=offset))
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert (code == 0) is expected
    assert reply["wrote"] is expected
    if expected:
        assert reply["agent_session_id"] == SESSION_A
    else:
        assert "candidates=0" in reply["reason"]
        assert ledger.read_bytes() == before


@pytest.mark.parametrize("first_type", ["last-prompt", "session-owner"])
def test_bind_finds_claude_by_creation_time_without_timestamp_in_first_record(
    tmp_path, bind_sources, fixture_birthtimes, capsys, monkeypatch, first_type,
):
    _, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="reviewer", launchSpec={"agentKind": "Claude"},
                 cwd="C:/Work/Goal-bind/")
    true_file = add_claude_transcript(
        claude, SESSION_A,
        {"type": first_type, "sessionId": SESSION_A},
        {"type": "user", "sessionId": SESSION_A, "cwd": BIND_CWD},
    )
    other_file = add_claude_transcript(claude, SESSION_B, {
        "type": "queue-operation", "sessionId": SESSION_B, "timestamp": BIND_SPAWN.isoformat(),
    })
    late_file = add_claude_transcript(claude, SESSION_C)
    fixture_birthtimes.update({
        true_file: BIND_SPAWN - timedelta(seconds=60),
        other_file: BIND_SPAWN - timedelta(seconds=61),
        late_file: BIND_SPAWN + timedelta(seconds=301),
    })

    real_open = Path.open
    reads = []

    def capture_open(path, *args, **kwargs):
        if path in {true_file, other_file, late_file}:
            reads.append(path)
        return real_open(path, *args, **kwargs)

    monkeypatch.setattr(Path, "open", capture_open)
    code, reply = run_bind(ledger, capsys, "--find-session", selector=("--spawn-ts", BIND_SPAWN.isoformat()))
    assert reads == [true_file]
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
    assert (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "claude-transcript")
    (target,) = dispatch_ledger.load_dispatches(ledger)
    assert target.tab_session_id == BIND_TAB and target.get("agent_session_id") == SESSION_A


@pytest.mark.parametrize("count", [0, 2])
@pytest.mark.parametrize("kind", ["codex", "claude"])
def test_bind_reports_transcript_search_count_and_location_without_writing(
    tmp_path, bind_sources, fixture_birthtimes, capsys, kind, count,
):
    panes, codex, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind=kind)
    root, source = ((codex, "codex-rollout") if kind == "codex"
                    else (claude, "claude-transcript"))
    for sid in (SESSION_A, SESSION_B)[:count]:
        if kind == "codex":
            add_rollout(root, sid, BIND_SPAWN)
        else:
            fixture_birthtimes[add_claude_transcript(root, sid)] = BIND_SPAWN

    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code != 0 and not reply["ok"] and not reply["wrote"]
    reason = reply["reason"]
    assert f"candidates={count}" in reason and "mycmux panes" in reason
    assert str(root) in reason and str(panes) in reason and source in reason
    assert ledger.read_bytes() == before


@pytest.mark.parametrize("field", [
    "agentSessionId", "claude_session_id", "codex_session_id", "conversation_id",
    "codex_conversation_id", "codex_thread", "thread_id", "codex_session", "thread",
    "resumed_thread", "resumed_conversation", "resume_of", "resumed_from", "tab_id",
])
def test_bind_excludes_conversation_ids_claimed_by_other_dispatches(
    bind_ledger, bind_sources, capsys, field,
):
    _, codex, _ = bind_sources
    add_bind_run(bind_ledger, slug="261125-other", tab_session_id="pty-other",
                 cwd=r"C:\Work\Other" if field in (
                     "tab_id", "resumed_thread", "resumed_conversation", "resume_of", "resumed_from",
                 ) else BIND_CWD,
                 **{field: SESSION_A.upper()})
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    add_rollout(codex, SESSION_B, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["wrote"] and reply["agent_session_id"] == SESSION_B


def test_bind_keeps_recorded_session_when_adding_goal_with_find_session(
    bind_ledger, bind_sources, capsys, monkeypatch,
):
    panes, _, _ = bind_sources
    assert run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A)[0] == 0
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentSessionId": SESSION_B})

    def unexpected_lookup(_):
        pytest.fail("a recorded session must be reused without lookup")

    monkeypatch.setattr(dispatch_ledger, "_search_session", unexpected_lookup)
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board", "--find-session")
    assert code == 0 and reply["wrote_fields"] == ["goal_id"]
    assert reply["agent_session_id"] == SESSION_A
    (target,) = dispatch_ledger.load_dispatches(bind_ledger)
    assert target.get("agent_session_id") == SESSION_A and target.get("goal_id") == "g:board"


@pytest.mark.parametrize("slug,selector,reason", [
    (BIND_SLUG, ("--spawn-ts", "2026-11-26T12:36:42"), "matches no run"),
    (BIND_SLUG, ("--tab-session-id", "pty-unknown"), "matches=0"),
    ("261126-unknown", ("--tab-session-id", BIND_TAB), "matches=0"),
])
def test_bind_does_not_create_dispatch_for_unknown_selector(bind_ledger, capsys, slug, selector, reason):
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board", selector=selector, slug=slug)
    assert code != 0 and not reply["wrote"] and reason in reply["reason"]
    assert bind_ledger.read_bytes() == before


def test_bind_requires_unique_spawn_timestamp_but_accepts_exact_tab(bind_ledger, capsys):
    add_bind_run(bind_ledger, tab_session_id="pty-other")
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board",
                           selector=("--spawn-ts", BIND_SPAWN.isoformat()))
    assert code != 0 and not reply["wrote"] and "matches=2" in reply["reason"]
    assert bind_ledger.read_bytes() == before
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board")
    assert code == 0 and reply["wrote"]
    target, other = dispatch_ledger.load_dispatches(bind_ledger)
    assert target.get("goal_id") == "g:board"
    assert other.get("goal_id") is None


def test_bind_refuses_to_create_missing_ledger(tmp_path, bind_sources, capsys):
    ledger = tmp_path / "missing.jsonl"
    code, reply = run_bind(ledger, capsys, "--goal-id", "g:board")
    assert code != 0 and not reply["wrote"]
    assert not ledger.exists()


def test_bind_does_not_swap_parallel_rollouts_while_own_rollout_is_missing(
    bind_ledger, bind_sources, capsys,
):
    panes, codex, _ = bind_sources
    earlier_spawn = BIND_SPAWN - timedelta(seconds=8)
    add_bind_run(bind_ledger, spawn=earlier_spawn, tab_session_id="pty-earlier",
                 kind=None, cwd=r"c:/work/GOAL-BIND/", tab_id=SESSION_C)
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex"},
                  {"sessionId": "pty-earlier", "agentKind": "codex"})
    add_rollout(codex, SESSION_A, earlier_spawn + timedelta(seconds=10))

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and not reply["wrote"] and "candidates=1" in reply["reason"]
    assert f"overlapping unbound dispatch {BIND_SLUG}@{earlier_spawn.isoformat()}" in reply["reason"]
    assert bind_ledger.read_bytes() == before

    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=12))
    code, reply = run_bind(bind_ledger, capsys, "--find-session",
                           selector=("--tab-session-id", "pty-earlier"))
    assert code != 0 and not reply["wrote"] and "overlapping unbound dispatch" in reply["reason"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("seconds,kind,cwd,blocked", [
    (310, "codex", BIND_CWD, True),
    (311, "codex", BIND_CWD, False),
    (10, "claude", BIND_CWD, False),
    (10, "codex", r"C:\Work\Other", False),
])
def test_bind_compares_window_cwd_and_kind_of_unbound_peers(
    bind_ledger, bind_sources, capsys, seconds, kind, cwd, blocked,
):
    _, codex, _ = bind_sources
    add_bind_run(bind_ledger, spawn=BIND_SPAWN + timedelta(seconds=seconds),
                 tab_session_id="pty-peer", kind=kind, cwd=cwd)
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=15))
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    if blocked:
        assert code != 0 and "overlapping unbound dispatch" in reply["reason"]
        assert bind_ledger.read_bytes() == before
    else:
        assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
        assert reply["agent_session_id"] == SESSION_A


@pytest.mark.parametrize("originator", ["codex-tui", "mycmux-extra", "MyCmux"])
def test_bind_ignores_only_exact_mycmux_originator_when_inferring(bind_ledger, bind_sources, capsys, originator):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN, originator=originator)
    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=3), originator="mycmux")
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "codex-rollout")


def test_bind_mycmux_originator_requires_an_explicit_session_id(bind_ledger, bind_sources, capsys):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN, originator="mycmux")
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and "candidates=0" in reply["reason"]
    assert bind_ledger.read_bytes() == before
    code, reply = run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A)
    assert code == 0 and reply["agent_session_id"] == SESSION_A


@pytest.mark.parametrize("source", [None, "exec", "vscode"])
def test_bind_ignores_rollouts_without_cli_source(bind_ledger, bind_sources, capsys, source):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN, source=source)
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and "candidates=0" in reply["reason"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("ledger_kind", [None, "claude"])
def test_bind_prioritizes_agent_kind_from_panes(
    tmp_path, bind_sources, capsys, ledger_kind,
):
    panes, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind=ledger_kind,
                 launch_spec={"observed": False, "requested": {}, "forwarded": {}})
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex"})
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
    assert (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "codex-rollout")


def test_bind_recovers_session_id_released_by_replace(bind_ledger, bind_sources, capsys):
    _, codex, _ = bind_sources
    add_bind_run(bind_ledger, spawn=BIND_SPAWN - timedelta(seconds=3), tab_session_id="pty-other")
    other = ("--tab-session-id", "pty-other")
    assert run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A, selector=other)[0] == 0
    assert run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_B, "--replace", selector=other)[0] == 0
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=6))
    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=7))

    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
    assert reply["agent_session_id"] == SESSION_A
    _, corrected = dispatch_ledger.load_dispatches(bind_ledger)
    assert corrected.get("agent_session_id") == SESSION_B
    assert corrected.get("replaced_agent_session_id") == SESSION_A


@pytest.mark.parametrize("field", ["replaced_agent_session_id", "replaced_codex_session_id"])
def test_bind_replaced_audit_fields_do_not_claim_sessions(bind_ledger, bind_sources, capsys, field):
    _, codex, _ = bind_sources
    add_bind_run(bind_ledger, tab_session_id="pty-other", agent_session_id=SESSION_B,
                 **{field: SESSION_A})
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["agent_session_id"] == SESSION_A


def test_bind_accepts_z_timestamp_with_python310_datetime_rules(
    bind_ledger, bind_sources, capsys, monkeypatch,
):
    class LegacyDatetime(datetime):
        @classmethod
        def fromisoformat(cls, value):
            if value.endswith("Z"):
                raise ValueError("this datetime parser requires a numeric UTC offset")
            return super().fromisoformat(value)

    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN.astimezone(timezone.utc))
    monkeypatch.setattr(dispatch_ledger, "datetime", LegacyDatetime)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["agent_session_id"] == SESSION_A


@pytest.mark.parametrize("shape,counter", [
    ("broken-json", "unreadable in window=1"),
    ("empty-file", "unreadable in window=1"),
    ("open-error", "unreadable in window=1"),
    ("oversized-json", "oversized in window=1"),
])
def test_bind_blocks_inference_on_unreadable_rollout_created_in_window(
    bind_ledger, bind_sources, fixture_birthtimes, capsys, monkeypatch, shape, counter,
):
    _, codex, _ = bind_sources
    path = add_rollout(codex, SESSION_A, BIND_SPAWN)
    fixture_birthtimes[path] = BIND_SPAWN + timedelta(seconds=6)
    good_line = path.read_bytes()
    if shape == "broken-json":
        path.write_bytes(good_line[: len(good_line) // 2])
    elif shape == "empty-file":
        path.write_bytes(b"")
    elif shape == "open-error":
        open_path = Path.open

        def reject_open(candidate, *args, **kwargs):
            if candidate == path:
                raise PermissionError("fixture first line is unreadable")
            return open_path(candidate, *args, **kwargs)

        monkeypatch.setattr(Path, "open", reject_open)
    else:
        row = json.loads(good_line)
        row["padding"] = "x" * (1024 * 1024)
        write_lines(path, [json.dumps(row)])
        assert path.stat().st_size > 1024 * 1024
    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=40))
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 2 and "candidates=1" in reply["reason"] and not reply["wrote"]
    assert counter in reply["reason"] and reply["agent_session_id"] is None
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("failure,expected", [
    ("missing-tab", "target tab"),
    ("unreadable", "could not read"),
    ("bad-json", "invalid JSON"),
    ("bad-shape", "invalid tab list"),
    ("bad-id", "invalid conversation ID"),
    ("nonzero-exit", "failed with exit code 3"),
    ("timeout", "timed out after 45 seconds"),
])
def test_bind_never_scans_logs_when_mycmux_cannot_confirm_an_empty_id(
    bind_ledger, bind_sources, capsys, monkeypatch, failure, expected,
):
    panes, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    subprocess_calls = []

    def fail_to_list(command, **options):
        subprocess_calls.append(command[-2:])
        assert options["timeout"] > 35
        if failure == "timeout":
            raise subprocess.TimeoutExpired(command, options["timeout"])
        raise subprocess.CalledProcessError(3, command)

    if failure == "missing-tab":
        set_pane_tabs(panes, {"sessionId": "pty-other"})
    elif failure == "unreadable":
        monkeypatch.setenv("DISPATCH_BIND_PANES_JSON", str(panes.with_name("missing.json")))
    elif failure == "bad-json":
        write_lines(panes, ["{broken JSON"])
    elif failure == "bad-shape":
        write_lines(panes, [json.dumps({"panes": [{"tabs": None}]})])
    elif failure == "bad-id":
        set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentSessionId": "broken"})
    else:
        monkeypatch.delenv("DISPATCH_BIND_PANES_JSON")
        monkeypatch.setattr(subprocess, "run", fail_to_list)

    def unexpected_scan(*args):
        pytest.fail("invalid mycmux observation must stop transcript discovery")

    monkeypatch.setattr(dispatch_ledger, "_transcript_session_ids", unexpected_scan)
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and not reply["wrote"]
    assert "mycmux panes" in reply["reason"] and expected in reply["reason"]
    assert bind_ledger.read_bytes() == before
    if failure in ("nonzero-exit", "timeout"):
        assert subprocess_calls == [["panes", "--all"]]


def test_bind_declines_auto_discovery_for_a_dispatch_without_tab_session_id(
    tmp_path, bind_sources, capsys,
):
    _, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, tab_session_id=None)
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session",
                           selector=("--spawn-ts", BIND_SPAWN.isoformat()))
    assert code != 0 and "no tab_session_id" in reply["reason"]
    assert not reply["wrote"] and ledger.read_bytes() == before


@pytest.mark.parametrize("problem,reason", [
    ("zero", "candidates=0"),
    ("ambiguous", "candidates=2"),
    ("missing-tab", "target tab"),
])
@pytest.mark.parametrize("dry_run", [False, True])
def test_bind_combined_lookup_failure_keeps_goal_and_reports_partial_result(
    bind_ledger, bind_sources, capsys, problem, reason, dry_run,
):
    panes, codex, _ = bind_sources
    if problem == "ambiguous":
        add_rollout(codex, SESSION_A, BIND_SPAWN)
        add_rollout(codex, SESSION_B, BIND_SPAWN)
    elif problem == "missing-tab":
        set_pane_tabs(panes, {"sessionId": "pty-other"})
    before = bind_ledger.read_bytes()
    flags = ("--dry-run",) if dry_run else ()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board", "--find-session", *flags)
    assert code == (2 if dry_run else 3) and not reply["ok"] and reason in reply["reason"]
    assert reply["goal_id"] == "g:board" and reply["agent_session_id"] is None
    if dry_run:
        assert reply["wrote_fields"] == [] and bind_ledger.read_bytes() == before
        assert f"{BIND_SLUG}@{BIND_SPAWN.isoformat()}" in reply["reason"]
    else:
        assert reply["wrote_fields"] == ["goal_id"]
        assert reply["reason"].startswith("goal_id だけ書いた")
        assert bind_ledger.read_bytes().startswith(before)
        row = json.loads(bind_ledger.read_bytes().splitlines()[-1])
        assert (row["goal_id"], row["goal_bound_by"]) == ("g:board", "given")
        assert row["goal_bound_at"] == row["ts"]
        assert "agent_session_id" not in row and "bound_by" not in row and "bound_at" not in row


def test_bind_adding_goal_preserves_session_provenance(
    bind_ledger, bind_sources, capsys, monkeypatch,
):
    _, codex, _ = bind_sources
    session_at, goal_at = "2026-11-26T12:40:00", "2026-11-26T12:45:00"
    timestamps = iter((session_at, goal_at))
    monkeypatch.setattr(dispatch_ledger, "local_timestamp", lambda: next(timestamps))
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["bound_by"] == "codex-rollout"
    first = json.loads(bind_ledger.read_bytes().splitlines()[-1])
    assert first["bound_at"] == session_at and "goal_bound_at" not in first

    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board")
    assert code == 0 and reply["wrote_fields"] == ["goal_id"]
    assert reply["bound_by"] == "codex-rollout"
    patch = json.loads(bind_ledger.read_bytes().splitlines()[-1])
    assert (patch["goal_bound_by"], patch["goal_bound_at"]) == ("given", goal_at)
    assert "bound_by" not in patch and "bound_at" not in patch
    (target,) = dispatch_ledger.load_dispatches(bind_ledger)
    assert (target.get("bound_by"), target.get("bound_at")) == ("codex-rollout", session_at)
    assert (target.get("goal_bound_by"), target.get("goal_bound_at")) == ("given", goal_at)


def test_bind_given_same_id_upgrades_guessed_provenance(
    bind_ledger, bind_sources, capsys, monkeypatch,
):
    _, codex, _ = bind_sources
    guess_at, given_at = "2026-11-26T12:40:00", "2026-11-26T12:50:00"
    timestamps = iter((guess_at, given_at))
    monkeypatch.setattr(dispatch_ledger, "local_timestamp", lambda: next(timestamps))
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["bound_by"] == "codex-rollout"

    code, reply = run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A.upper())
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id"]
    assert (reply["agent_session_id"], reply["bound_by"], reply["reason"]) == (SESSION_A, "given", "bound")
    patch = json.loads(bind_ledger.read_bytes().splitlines()[-1])
    assert (patch["agent_session_id"], patch["bound_by"], patch["bound_at"]) == (SESSION_A, "given", given_at)
    assert not any(key.startswith("replaced_") for key in patch)
    (target,) = dispatch_ledger.load_dispatches(bind_ledger)
    assert (target.get("agent_session_id"), target.get("bound_by")) == (SESSION_A, "given")

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--agent-session-id", SESSION_A)
    assert code == 0 and reply["wrote_fields"] == [] and reply["reason"] == "unchanged"
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("change,reason", [
    ("claim", "candidates=0"),
    ("overlap", "overlapping unbound dispatch"),
    ("cwd", "dispatch cwd or agent kind changed"),
])
def test_bind_search_is_unlocked_and_rechecks_ledger_before_appending(
    bind_ledger, bind_sources, capsys, monkeypatch, change, reason,
):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    search_session = dispatch_ledger._search_session
    concurrent_write = []

    def lookup_then_update(target):
        result = search_session(target)
        with dispatch_ledger._bind_lock(bind_ledger):
            if change == "claim":
                add_bind_run(bind_ledger, tab_session_id="pty-peer", agent_session_id=SESSION_A)
            elif change == "overlap":
                add_bind_run(bind_ledger, tab_session_id="pty-peer")
            else:
                dispatch_ledger.update_record(bind_ledger, slug=BIND_SLUG, tab_session_id=BIND_TAB,
                                              cwd=r"C:\Work\Moved")
            concurrent_write.append(bind_ledger.read_bytes())
        return result

    monkeypatch.setattr(dispatch_ledger, "_search_session", lookup_then_update)
    monkeypatch.setattr(dispatch_ledger, "_BIND_LOCK_TIMEOUT", 0.2)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code != 0 and not reply["wrote"] and reason in reply["reason"]
    assert concurrent_write == [bind_ledger.read_bytes()]


@pytest.fixture
def bind_lock_holder(bind_ledger, tmp_path):
    ready = tmp_path / "lock-ready"
    source = (
        "import sys\n"
        "from pathlib import Path\n"
        "sys.path.insert(0, sys.argv[1])\n"
        "import dispatch_ledger\n"
        "with dispatch_ledger._bind_lock(Path(sys.argv[2])):\n"
        "    Path(sys.argv[3]).write_bytes(b'locked')\n"
        "    sys.stdin.read(1)\n"
    )
    command = [
        sys.executable, "-X", "utf8", "-c", source,
        str(Path(dispatch_ledger.__file__).parent), str(bind_ledger), str(ready),
    ]
    process = subprocess.Popen(
        command, stdin=subprocess.PIPE, stderr=subprocess.PIPE,
        env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
    )
    try:
        deadline = time.monotonic() + 10
        while not ready.exists():
            if process.poll() is not None or time.monotonic() >= deadline:
                pytest.fail("fixture process failed to acquire the bind lock")
            time.sleep(0.02)
        yield process
    finally:
        if process.poll() is None:
            process.kill()
        process.communicate(timeout=10)


_BIND_RACE_CHILD = """
import os
import sys
import time
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, sys.argv[1])
import dispatch_ledger as ledger

role, marker = sys.argv[2], Path(sys.argv[3])
if role == "first":
    update_record = ledger.update_record

    def wait_at_write(*args, **kwargs):
        marker.write_bytes(b"before write")
        if sys.stdin.read(1) != "w":
            raise RuntimeError("test did not release the write")
        return update_record(*args, **kwargs)

    ledger.update_record = wait_at_write
else:
    def signal_contention(seconds):
        if not marker.exists():
            marker.write_bytes(b"waiting for lock")
        time.sleep(seconds)

    ledger.time = SimpleNamespace(monotonic=time.monotonic, sleep=signal_contention)

# The mutation applies in the subprocess memory only.
if os.environ.get("DISPATCH_BIND_TEST_WITHOUT_LOCK") == "1":
    ledger._bind_lock = lambda _: nullcontext()

raise SystemExit(ledger.main(sys.argv[4:]))
"""


def test_bind_lock_serializes_competing_processes(bind_ledger, tmp_path):
    first_at_write = tmp_path / "first-at-write"
    second_waiting = tmp_path / "second-waiting-for-lock"

    def start(role, marker, goal):
        command = [
            sys.executable, "-X", "utf8", "-c", _BIND_RACE_CHILD,
            str(Path(dispatch_ledger.__file__).parent), role, str(marker),
            "--ledger", str(bind_ledger), "bind", "--slug", BIND_SLUG,
            "--tab-session-id", BIND_TAB, "--goal-id", goal,
        ]
        return subprocess.Popen(
            command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            encoding="utf-8", env=dict(os.environ, PYTHONDONTWRITEBYTECODE="1"),
        )

    def wait_for_marker(marker, process):
        deadline = time.monotonic() + 8
        while not marker.exists() and process.poll() is None:
            assert time.monotonic() < deadline, f"worker stalled before {marker.name}"
            time.sleep(0.02)

    before = bind_ledger.read_bytes()
    processes = []
    try:
        first = start("first", first_at_write, "g:one")
        processes.append(first)
        wait_for_marker(first_at_write, first)
        assert first_at_write.is_file() and bind_ledger.read_bytes() == before

        second = start("second", second_waiting, "g:two")
        processes.append(second)
        # With no lock the second process commits and exits while the first is paused.
        wait_for_marker(second_waiting, second)
        first_stdout, first_stderr = first.communicate(input="w", timeout=15)
        second_stdout, second_stderr = second.communicate(timeout=15)
        assert not first_stderr and not second_stderr
        assert [first.returncode, second.returncode] == [0, 2]
        assert second_waiting.is_file()
        recorded, refused = json.loads(first_stdout), json.loads(second_stdout)
        assert recorded["wrote_fields"] == ["goal_id"]
        assert refused["wrote_fields"] == [] and "goal_id is already set" in refused["reason"]
        patches = bind_ledger.read_bytes().splitlines()
        assert len(patches) == 2 and json.loads(patches[-1])["goal_id"] == "g:one"
    finally:
        for process in processes:
            if process.poll() is None:
                process.kill()
            process.communicate(timeout=10)


def test_bind_lock_wait_timeout_has_readable_reason_and_keeps_ledger(
    bind_ledger, bind_lock_holder, capsys, monkeypatch,
):
    # 鍵は別プロセスが持っている。update_record も同じ鍵を待つので (2026-12-07 SK-r1-06)、
    # 前提の行は鍵を通さない書き込みで足す
    dispatch_ledger._write_line(bind_ledger, {
        "ts": dispatch_ledger.local_timestamp(), "slug": BIND_SLUG, "tab_session_id": BIND_TAB, "status": "done",
    })
    before = bind_ledger.read_bytes()
    monkeypatch.setattr(dispatch_ledger, "_BIND_LOCK_TIMEOUT", 0.2)
    started = time.monotonic()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board")
    assert time.monotonic() - started >= 0.15
    assert code != 0 and "timed out waiting for the ledger bind lock" in reply["reason"]
    assert not reply["wrote"] and bind_ledger.read_bytes() == before


def test_bind_lock_is_released_after_holder_is_killed(bind_ledger, bind_lock_holder, capsys):
    bind_lock_holder.kill()
    bind_lock_holder.wait(timeout=10)
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board")
    assert code == 0 and reply["wrote_fields"] == ["goal_id"]
    assert len(bind_ledger.read_bytes().splitlines()) == 2


@pytest.mark.parametrize("peer_visible", [False, True])
def test_bind_defers_for_overlapping_peer_with_unknown_kind(
    bind_ledger, bind_sources, capsys, peer_visible,
):
    panes, codex, _ = bind_sources
    peer_spawn = BIND_SPAWN - timedelta(seconds=8)
    add_bind_run(bind_ledger, spawn=peer_spawn, tab_session_id="pty-unknown-kind",
                 kind=None, cwd=r"c:/work/GOAL-BIND/")
    target_tab = {"sessionId": BIND_TAB, "agentKind": "codex"}
    peer_tab = {"sessionId": "pty-unknown-kind", "agentKind": "", "cwd": BIND_CWD}
    set_pane_tabs(panes, target_tab, *([peer_tab] if peer_visible else []))
    add_rollout(codex, SESSION_A, peer_spawn + timedelta(seconds=10))

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 2 and not reply["wrote"] and reply["agent_session_id"] is None
    assert "candidates=1" in reply["reason"] and "unknown agent kind" in reply["reason"]
    assert f"overlapping unbound dispatch {BIND_SLUG}@{peer_spawn.isoformat()}" in reply["reason"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("flags,code_expected", [
    (("--find-session",), 0),
    (("--find-session", "--replace"), 2),
    (("--goal-id", "g:new", "--replace"), 2),
    (("--goal-id", "g:new", "--find-session", "--replace"), 2),
])
def test_bind_replace_requires_explicit_session_and_returns_recorded_id(
    tmp_path, bind_sources, capsys, flags, code_expected,
):
    _, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, agent_session_id=SESSION_A, bound_by="given")
    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=9))

    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, *flags)
    assert code == code_expected and reply["wrote_fields"] == []
    assert (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "given")
    if code == 0:
        assert reply["reason"] == "unchanged"
    else:
        assert "--replace requires an explicit --agent-session-id" in reply["reason"]
    assert "use --replace" not in reply["reason"]
    assert ledger.read_bytes() == before


@pytest.mark.parametrize("observed_id", [None, SESSION_A])
def test_bind_refuses_unsupported_target_tab_kind(
    bind_ledger, bind_sources, capsys, observed_id,
):
    panes, codex, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "claude-codex",
                         "agentSessionId": observed_id})
    add_rollout(codex, SESSION_B, BIND_SPAWN)
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 2 and not reply["wrote"]
    assert "unsupported agentKind 'claude-codex'" in reply["reason"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("field", ["agent_session_id", "resumed_thread"])
def test_bind_returns_recorded_session_before_overlap_or_mycmux(
    tmp_path, bind_sources, capsys, monkeypatch, field,
):
    panes, _, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, **{field: SESSION_A})
    add_bind_run(ledger, tab_session_id="pty-peer", spawn=BIND_SPAWN + timedelta(seconds=8))
    set_pane_tabs(panes, {"sessionId": "pty-peer", "agentKind": "codex", "cwd": BIND_CWD})

    def unexpected_lookup(_):
        pytest.fail("recorded session should bypass mycmux and transcript discovery")

    monkeypatch.setattr(dispatch_ledger, "_search_session", unexpected_lookup)
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == 0 and reply["reason"] == "unchanged" and reply["wrote_fields"] == []
    assert reply["agent_session_id"] == SESSION_A and ledger.read_bytes() == before


def test_bind_goal_already_present_with_failed_lookup_returns_no_write(
    bind_ledger, capsys,
):
    assert run_bind(bind_ledger, capsys, "--goal-id", "g:board")[0] == 0
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board", "--find-session")
    assert code == 2 and not reply["wrote"] and "candidates=0" in reply["reason"]
    assert bind_ledger.read_bytes() == before


@pytest.mark.parametrize("platform,birth_available,expected_code", [
    ("posix", True, 0),
    ("nt", True, 0),
    ("nt", False, 0),
    ("posix", False, 2),
])
def test_bind_claude_file_creation_time_platform_rules(
    tmp_path, bind_sources, capsys, monkeypatch, platform, birth_available, expected_code,
):
    _, _, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="claude")
    transcript = add_claude_transcript(claude, SESSION_A)
    stat_path = Path.stat
    metadata = {
        "st_mode": transcript.stat().st_mode,
        "st_ctime": (BIND_SPAWN + timedelta(days=1)).timestamp() if birth_available else BIND_SPAWN.timestamp(),
    }
    if birth_available:
        metadata["st_birthtime"] = BIND_SPAWN.timestamp()

    def fake_stat(path, *args, **kwargs):
        return SimpleNamespace(**metadata) if path == transcript else stat_path(path, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", fake_stat)
    monkeypatch.setattr(dispatch_ledger, "os", SimpleNamespace(name=platform, environ=os.environ, stat=os.stat))
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session", "--dry-run")
    assert code == expected_code and not reply["wrote"] and ledger.read_bytes() == before
    if expected_code == 0:
        assert (reply["agent_session_id"], reply["bound_by"]) == (SESSION_A, "claude-transcript")
    else:
        assert "requires st_birthtime" in reply["reason"] and str(transcript.parent) in reply["reason"]


def test_bind_accepts_first_line_over_64_kib_and_reports_old_oversized_files(
    bind_ledger, bind_sources, fixture_birthtimes, capsys,
):
    _, codex, _ = bind_sources
    for sid, padding in ((SESSION_A, 128 * 1024), (SESSION_B, 1024 * 1024), (SESSION_C, 1024 * 1024)):
        path = add_rollout(codex, sid, BIND_SPAWN)
        row = json.loads(path.read_bytes())
        row["padding"] = "p" * padding
        write_lines(path, [json.dumps(row)])
        if sid != SESSION_A:
            fixture_birthtimes[path] = BIND_SPAWN - timedelta(seconds=11)

    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["agent_session_id"] == SESSION_A
    assert reply["wrote_fields"] == ["agent_session_id"]
    assert "oversized first lines skipped=2" in reply["reason"]


@pytest.mark.parametrize("offset,is_claimed", [
    (-400, True), (-311, True), (-310, True), (300, True), (301, False), (311, False),
])
def test_bind_excludes_earlier_claims_even_outside_window_and_allows_later_resumes(
    bind_ledger, bind_sources, capsys, offset, is_claimed,
):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=8))
    add_bind_run(bind_ledger, tab_session_id="pty-resume",
                 spawn=BIND_SPAWN + timedelta(seconds=offset), agent_session_id=SESSION_A)
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    if is_claimed:
        assert code == 2 and "candidates=0" in reply["reason"]
        assert not reply["wrote"] and bind_ledger.read_bytes() == before
    else:
        assert code == 0 and reply["agent_session_id"] == SESSION_A
        assert reply["wrote_fields"] == ["agent_session_id"]


@pytest.mark.parametrize("peer_overrides,blocked", [
    ({}, True),
    ({"cwd": r"C:\Work\Other"}, False),
    ({"agentKind": "claude"}, False),
    ({"agentSessionId": SESSION_B}, False),
    ({"claudeSessionId": SESSION_B}, False),
])
def test_bind_checks_unrecorded_mycmux_tabs_before_inference(
    bind_ledger, bind_sources, capsys, peer_overrides, blocked,
):
    panes, codex, _ = bind_sources
    peer = {"sessionId": "pty-manual", "agentKind": "codex", "cwd": r"c:/work/GOAL-bind/"}
    peer.update(peer_overrides)
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex", "cwd": BIND_CWD}, peer)
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=8))
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    if blocked:
        assert code == 2 and "unbound mycmux tab 'pty-manual'" in reply["reason"]
        assert not reply["wrote"] and bind_ledger.read_bytes() == before
    else:
        assert code == 0 and reply["agent_session_id"] == SESSION_A and reply["wrote"]


def test_bind_uses_direct_tab_id_even_with_unbound_manual_peer(
    bind_ledger, bind_sources, capsys,
):
    panes, _, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex",
                         "cwd": BIND_CWD, "agentSessionId": SESSION_A},
                  {"sessionId": "pty-manual", "agentKind": "codex", "cwd": BIND_CWD})
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0 and reply["agent_session_id"] == SESSION_A and reply["bound_by"] == "mycmux"


@pytest.mark.parametrize("field,peer_cwd,peer_kind", [
    ("agentSessionId", BIND_CWD, "codex"),
    ("claudeSessionId", r"C:\Work\Other", "claude"),
])
@pytest.mark.parametrize("own_rollout_present", [False, True])
def test_bind_excludes_sessions_from_all_other_tabs(
    bind_ledger, bind_sources, capsys, field, peer_cwd, peer_kind, own_rollout_present,
):
    panes, codex, _ = bind_sources
    set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex", "cwd": BIND_CWD},
                  {"sessionId": "pty-manual", "agentKind": peer_kind, "cwd": peer_cwd,
                   field: SESSION_A})
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=5))
    if own_rollout_present:
        add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=9))

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    if own_rollout_present:
        assert code == 0 and reply["agent_session_id"] == SESSION_B
        assert reply["wrote_fields"] == ["agent_session_id"]
    else:
        assert code == 2 and "candidates=0" in reply["reason"]
        assert not reply["wrote"] and bind_ledger.read_bytes() == before


@pytest.mark.parametrize("field", ["resumed_thread", "resumed_conversation", "resume_of", "resumed_from"])
def test_bind_overlapping_peer_with_resume_only_is_unbound(
    bind_ledger, bind_sources, capsys, field,
):
    _, codex, _ = bind_sources
    add_bind_run(bind_ledger, tab_session_id="pty-fork",
                 spawn=BIND_SPAWN - timedelta(seconds=5), **{field: SESSION_B})
    add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=2))

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 2 and reply["wrote_fields"] == []
    assert "candidates=1" in reply["reason"] and "overlapping unbound dispatch" in reply["reason"]
    assert bind_ledger.read_bytes() == before


def test_bind_unreadable_rollout_with_unknown_creation_time_blocks_inference(
    bind_ledger, bind_sources, capsys, monkeypatch,
):
    _, codex, _ = bind_sources
    path = add_rollout(codex, SESSION_A, BIND_SPAWN + timedelta(seconds=6))
    path.write_bytes(b"{")
    add_rollout(codex, SESSION_B, BIND_SPAWN + timedelta(seconds=40))
    monkeypatch.setattr(dispatch_ledger, "_file_creation_time", lambda _: None)

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 2 and "unknown creation time=1" in reply["reason"]
    assert not reply["wrote"] and bind_ledger.read_bytes() == before


@pytest.mark.parametrize("age,remaining", [(0, 60), (59.25, 1), (60, 0)])
@pytest.mark.parametrize("kind", ["codex", "claude"])
def test_bind_requires_sixty_seconds_before_inference(
    tmp_path, bind_sources, bind_clock, fixture_birthtimes, capsys, monkeypatch, age, remaining, kind,
):
    _, codex, claude = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind=kind)
    if kind == "codex":
        add_rollout(codex, SESSION_A, BIND_SPAWN)
    else:
        fixture_birthtimes[add_claude_transcript(claude, SESSION_A)] = BIND_SPAWN
    bind_clock.time = lambda: BIND_SPAWN.timestamp() + age
    if remaining:
        def unexpected_scan(*args):
            pytest.fail("a young dispatch must wait before scanning transcripts")

        monkeypatch.setattr(dispatch_ledger, "_transcript_session_ids", unexpected_scan)

    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session")
    if remaining:
        assert code == 2 and f"wait {remaining} more seconds" in reply["reason"]
        assert not reply["wrote"] and ledger.read_bytes() == before
    else:
        assert code == 0 and reply["agent_session_id"] == SESSION_A
        assert reply["wrote_fields"] == ["agent_session_id"]


def test_bind_early_inference_with_goal_still_returns_two_without_writing(
    bind_ledger, bind_sources, bind_clock, capsys,
):
    _, codex, _ = bind_sources
    add_rollout(codex, SESSION_A, BIND_SPAWN)
    bind_clock.time = lambda: BIND_SPAWN.timestamp() + 20
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board", "--find-session")
    assert code == 2 and "wait 40 more seconds" in reply["reason"]
    assert reply["wrote_fields"] == [] and bind_ledger.read_bytes() == before


@pytest.mark.parametrize("mode", ["given-goal", "given-session", "pane", "recorded"])
def test_bind_allows_confirmed_values_before_inference_delay(
    tmp_path, bind_sources, bind_clock, capsys, mode,
):
    panes, _, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    bind_clock.time = BIND_SPAWN.timestamp
    add_bind_run(ledger, agent_session_id=SESSION_A if mode == "recorded" else None)
    if mode == "given-goal":
        options = ("--goal-id", "g:board")
        wrote_fields = ["goal_id"]
    elif mode == "given-session":
        options = ("--agent-session-id", SESSION_A)
        wrote_fields = ["agent_session_id"]
    else:
        options = ("--find-session",)
        wrote_fields = ["agent_session_id"] if mode == "pane" else []
        if mode == "pane":
            set_pane_tabs(panes, {"sessionId": BIND_TAB, "agentKind": "codex",
                                 "agentSessionId": SESSION_A})
    code, reply = run_bind(ledger, capsys, *options)
    assert code == 0 and reply["wrote_fields"] == wrote_fields


# --- deliverables -------------------------------------------------------------


def test_bind_merges_deliverables_in_order_for_selected_dispatch(bind_ledger, capsys, monkeypatch):
    add_bind_run(bind_ledger, spawn=BIND_SPAWN + timedelta(seconds=1),
                 tab_session_id="pty-other", deliverables=["/Results/other.pdf"])
    drive_path = "C:\\Work\\\u6210\u679c \u7269\\Report.pdf"
    normalized_drive_path = drive_path.replace("\\", "/")
    mac_path = "/Users/qux/Results/report.pdf"
    url = "https://example.invalid/Results/report.pdf?view=1#page"
    first = [normalized_drive_path, mac_path]
    timestamps = iter(("2026-11-27T10:30:00", "2026-11-27T10:31:00"))
    monkeypatch.setattr(dispatch_ledger, "local_timestamp", lambda: next(timestamps))

    code, reply = run_bind(bind_ledger, capsys, "--deliverable", drive_path,
                           "--deliverable", normalized_drive_path.lower(),
                           "--deliverable", mac_path, "--deliverable", mac_path)
    assert code == 0 and reply["wrote_fields"] == ["deliverables"]
    assert reply["deliverables"] == first

    mac_variant = mac_path.replace("report.pdf", "Report.pdf")
    code, reply = run_bind(bind_ledger, capsys, "--deliverable", normalized_drive_path.lower(),
                           "--deliverable", url, "--deliverable", mac_variant)
    expected = [*first, url, mac_variant]
    assert code == 0 and reply["wrote_fields"] == ["deliverables"]
    assert reply["deliverables"] == expected

    lines = bind_ledger.read_text(encoding="ascii").splitlines()
    assert len(lines) == 4
    first_patch, last_patch = (json.loads(line) for line in lines[-2:])
    assert first_patch["deliverables"] == first
    assert last_patch == {
        "ts": "2026-11-27T10:31:00", "slug": BIND_SLUG, "spawn_ts": BIND_SPAWN.isoformat(),
        "tab_session_id": BIND_TAB, "deliverables": expected,
        "deliverables_at": "2026-11-27T10:31:00", "deliverables_by": "given",
    }
    target, other = dispatch_ledger.load_dispatches(bind_ledger)
    assert target.get("deliverables") == expected
    assert other.get("deliverables") == ["/Results/other.pdf"]

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--deliverable", drive_path.lower(), "--deliverable", url)
    assert code == 0 and reply["reason"] == "unchanged" and reply["wrote_fields"] == []
    assert reply["deliverables"] == expected and bind_ledger.read_bytes() == before


def test_bind_previews_deliverables_then_records_goal_and_list_in_one_row(
    bind_ledger, capsys, monkeypatch,
):
    original = "/Users/qux/Results/draft.pdf"
    assert run_bind(bind_ledger, capsys, "--deliverable", original)[0] == 0
    options = ("--goal-id", "g:board", "--deliverable", r"D:\Results\final.pdf")
    expected = [original, "D:/Results/final.pdf"]
    before = bind_ledger.read_bytes()

    code, reply = run_bind(bind_ledger, capsys, *options, "--dry-run")
    assert code == 0 and "would bind" in reply["reason"]
    assert reply["deliverables"] == expected and reply["goal_id"] == "g:board"
    assert reply["wrote_fields"] == [] and bind_ledger.read_bytes() == before

    now = "2026-11-27T10:30:00"
    monkeypatch.setattr(dispatch_ledger, "local_timestamp", lambda: now)
    code, reply = run_bind(bind_ledger, capsys, *options)
    assert code == 0 and reply["wrote_fields"] == ["goal_id", "deliverables"]
    assert reply["deliverables"] == expected
    raw = bind_ledger.read_bytes()
    assert raw.startswith(before) and len(raw.splitlines()) == len(before.splitlines()) + 1
    patch = json.loads(raw.splitlines()[-1])
    assert (patch["goal_id"], patch["goal_bound_by"], patch["goal_bound_at"]) == ("g:board", "given", now)
    assert (patch["deliverables"], patch["deliverables_by"], patch["deliverables_at"]) == (expected, "given", now)
    assert "bound_by" not in patch and "bound_at" not in patch


@pytest.mark.parametrize("value,reason", [
    ("Results/file.pdf", "absolute path"),
    ("C:Results/file.pdf", "absolute path"),
    (r"\\host\share\file.pdf", "absolute path"),
    ("http://example.invalid/file.pdf", "absolute path"),
    ("file:///C:/Results/file.pdf", "absolute path"),
    ("ftp://example.invalid/file.pdf", "absolute path"),
    ("https:///Results/file.pdf", "valid https://"),
    ("https://example.invalid:wrong/file.pdf", "valid https://"),
    ("https://example-user@example.invalid/file.pdf", "embedded credentials"),
    ("/Results/a\nb.pdf", "control characters"),
    ("https://example.invalid/a\rb.pdf", "control characters"),
    ("/Results/a\x00b.pdf", "control characters"),
    ("/Results/a\x7fb.pdf", "control characters"),
    ("/Results/a\x85b.pdf", "control characters"),
    ("/Results/a\u2028b.pdf", "control characters"),
    ("/a", "3 to 1000"),
    ("/" + "a" * 1000, "3 to 1000"),
    (r"C:\Results\.env", "protected filename"),
    ("/Results/.Env.local", "protected filename"),
    ("C:/Results/.env :stream", "protected filename"),
    ("/Results/CREDENTIALS_export.json", "protected filename"),
    (r"C:\Results\ToKeNs\file.pdf", "tokens directory"),
    ("https://example.invalid/Results/.%65nv?view=1", "protected filename"),
    ("https://example.invalid/Results/%74okens/file.pdf", "tokens directory"),
])
def test_bind_rejects_invalid_deliverable_without_any_write(bind_ledger, capsys, value, reason):
    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board",
                           "--deliverable", "/Results/valid.pdf", "--deliverable", value)
    assert code == 2 and not reply["ok"] and reply["wrote_fields"] == []
    assert reason in reply["reason"] and reply["deliverables"] == []
    assert bind_ledger.read_bytes() == before


def test_bind_allows_twenty_values_and_rejects_twenty_one_before_deduplication(bind_ledger, capsys):
    values = ["/" + "z" * 999, *(f"/Results/{number}.pdf" for number in range(19))]
    options = [item for value in values for item in ("--deliverable", value)]
    code, reply = run_bind(bind_ledger, capsys, *options)
    assert code == 0 and reply["wrote_fields"] == ["deliverables"]
    assert reply["deliverables"] == values

    before = bind_ledger.read_bytes()
    code, reply = run_bind(bind_ledger, capsys, *options, "--deliverable", values[0])
    assert code == 2 and reply["wrote_fields"] == []
    assert "20 --deliverable values" in reply["reason"]
    assert bind_ledger.read_bytes() == before


def test_bind_allows_two_hundred_unique_values_and_rejects_more_atomically(
    tmp_path, bind_sources, capsys,
):
    ledger = tmp_path / "ledger.jsonl"
    existing = [f"/Results/{number}.pdf" for number in range(199)]
    add_bind_run(ledger, deliverables=existing)
    code, reply = run_bind(ledger, capsys, "--deliverable", "/Results/199.pdf")
    expected = [*existing, "/Results/199.pdf"]
    assert code == 0 and reply["wrote_fields"] == ["deliverables"]
    assert reply["deliverables"] == expected

    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--deliverable", expected[0])
    assert code == 0 and reply["reason"] == "unchanged" and not reply["wrote"]
    assert ledger.read_bytes() == before

    code, reply = run_bind(ledger, capsys, "--goal-id", "g:board",
                           "--deliverable", "/Results/200.pdf")
    assert code == 2 and not reply["wrote"] and "at most 200 deliverables" in reply["reason"]
    assert reply["deliverables"] == expected
    assert ledger.read_bytes() == before


def test_bind_compares_legacy_path_spellings_without_rewriting_a_duplicate(
    tmp_path, bind_sources, capsys,
):
    ledger = tmp_path / "ledger.jsonl"
    original = [r"E:\Work\Report.pdf", "e:/work/report.pdf"]
    add_bind_run(ledger, deliverables=original)
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--deliverable", "e:/WORK/REPORT.PDF")
    assert code == 0 and reply["reason"] == "unchanged"
    assert reply["deliverables"] == original and ledger.read_bytes() == before

    code, reply = run_bind(ledger, capsys, "--deliverable", "/Results/new.pdf")
    assert code == 0 and reply["wrote_fields"] == ["deliverables"]
    assert reply["deliverables"] == ["E:/Work/Report.pdf", "/Results/new.pdf"]


@pytest.mark.parametrize("stored", ["/Results/not-a-list.pdf", [42]])
def test_bind_rejects_malformed_stored_deliverables_without_overwriting(
    tmp_path, bind_sources, capsys, stored,
):
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, deliverables=stored)
    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--goal-id", "g:board",
                           "--deliverable", "/Results/new.pdf")
    assert code == 2 and not reply["wrote"] and "stored deliverables" in reply["reason"]
    assert ledger.read_bytes() == before


def test_bind_preserves_goal_only_result_if_session_discovery_fails(
    bind_ledger, capsys,
):
    existing = "/Results/existing.pdf"
    assert run_bind(bind_ledger, capsys, "--deliverable", existing)[0] == 0
    code, reply = run_bind(bind_ledger, capsys, "--goal-id", "g:board",
                           "--find-session", "--deliverable", "/Results/new.pdf")
    assert code == 3 and reply["wrote_fields"] == ["goal_id"]
    assert reply["deliverables"] == [existing]
    patch = json.loads(bind_ledger.read_bytes().splitlines()[-1])
    assert patch["goal_id"] == "g:board" and "deliverables" not in patch


def test_bind_can_upgrade_inferred_session_and_record_deliverable_together(
    tmp_path, bind_sources, capsys,
):
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, agent_session_id=SESSION_A, bound_by="codex-rollout")
    path = "/Results/confirmed.pdf"
    code, reply = run_bind(ledger, capsys, "--agent-session-id", SESSION_A,
                           "--deliverable", path)
    assert code == 0 and reply["wrote_fields"] == ["agent_session_id", "deliverables"]
    assert reply["bound_by"] == "given" and reply["deliverables"] == [path]
    patch = json.loads(ledger.read_bytes().splitlines()[-1])
    assert patch["agent_session_id"] == SESSION_A and "replaced_agent_session_id" not in patch
    assert (patch["bound_by"], patch["deliverables_by"]) == ("given", "given")


def test_bind_does_not_count_a_claude_log_pinned_to_a_codex_run(bind_ledger, bind_sources, capsys):
    _, codex, _ = bind_sources
    dispatch_ledger.update_record(bind_ledger, slug=BIND_SLUG, tab_session_id=BIND_TAB,
                                  claude_session_id=SESSION_A)
    add_rollout(codex, SESSION_B, BIND_SPAWN)
    code, reply = run_bind(bind_ledger, capsys, "--find-session")
    assert code == 0, reply
    assert reply["agent_session_id"] == SESSION_B
    assert reply["wrote_fields"] == ["agent_session_id"]


def test_bind_treats_a_peer_holding_only_a_pinned_claude_log_as_unbound(
    tmp_path, bind_sources, capsys,
):
    _, codex, _ = bind_sources
    ledger = tmp_path / "ledger.jsonl"
    peer_spawn = BIND_SPAWN - timedelta(seconds=8)
    add_bind_run(ledger, spawn=peer_spawn, tab_session_id="pty-earlier",
                 kind=None, target="codex", claude_session_id=SESSION_C)
    add_bind_run(ledger, kind=None, target="codex")
    add_rollout(codex, SESSION_A, peer_spawn + timedelta(seconds=10))

    before = ledger.read_bytes()
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == 2 and not reply["wrote"] and "overlapping unbound dispatch" in reply["reason"]
    assert ledger.read_bytes() == before


def test_bind_still_returns_the_log_pinned_to_a_claude_run(tmp_path, bind_sources, capsys):
    ledger = tmp_path / "ledger.jsonl"
    add_bind_run(ledger, kind="claude", claude_session_id=SESSION_A)
    code, reply = run_bind(ledger, capsys, "--find-session")
    assert code == 0 and reply["agent_session_id"] == SESSION_A and not reply["wrote"]
