"""Contract: a spawned tab leaves a note of the tab that opened it.

Phone and desktop viewers fold a worker seat under its opener only when they
know the opener. `spawn` / `spawn-tab` append one line per spawned tab to
`<runtime>/spawn_parents.jsonl` from the caller's MYCMUX_TAB_ID. A caller
without that env (the phone server strips it) records nothing, and a failed
note never fails the spawn.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import mycmux_agent_cli as cli  # noqa: E402

PARENT_TAB = "aaaa1111-2222-3333-4444-555566667777"
CHILD_TAB = "bbbb1111-2222-3333-4444-555566667777"
PANE_SESSION = "pty-ws-pane-" + PARENT_TAB


def run_spawn(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, result: dict[str, Any],
              parent: str | None = PARENT_TAB, *, argv: list[str] | None = None) -> int:
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path))
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION)
    if parent is None:
        monkeypatch.delenv("MYCMUX_TAB_ID", raising=False)
    else:
        monkeypatch.setenv("MYCMUX_TAB_ID", parent)
    monkeypatch.setattr(cli, "require_capabilities", lambda namespace: None)
    monkeypatch.setattr(cli, "send_request", lambda cmd, args: dict(result))
    return cli.main(argv or ["spawn-tab", "--label", "worker", "--no-activate", "--", "pwsh"])


def notes(tmp_path: Path) -> list[dict[str, Any]]:
    path = tmp_path / "spawn_parents.jsonl"
    if not path.exists():
        return []
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_spawn_tab_records_the_opening_tab(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    assert run_spawn(monkeypatch, tmp_path, {"tab_id": CHILD_TAB, "session_id": "pty-x"}) == 0
    [row] = notes(tmp_path)
    assert row["tab_id"] == CHILD_TAB and row["parent_tab_id"] == PARENT_TAB and row["ts"]


def test_camel_case_tab_id_is_recorded(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    assert run_spawn(monkeypatch, tmp_path, {"tabId": CHILD_TAB}) == 0
    assert [row["tab_id"] for row in notes(tmp_path)] == [CHILD_TAB]


@pytest.mark.parametrize("argv", [
    ["spawn", "--split", "--target", "codex"],
    ["spawn-tab", "--detach", "--target", "codex"],
])
def test_split_records_only_the_returned_tab_id(monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
                                                 argv: list[str]) -> None:
    reply = {"paneId": "new-pane", "sessionId": "pty-ws-new-pane-" + CHILD_TAB}
    assert run_spawn(monkeypatch, tmp_path, reply, argv=argv) == 0
    assert notes(tmp_path) == []  # Even a UUID suffix is not a returned tab id.
    assert run_spawn(monkeypatch, tmp_path, {**reply, "tabId": CHILD_TAB}, argv=argv) == 0
    [row] = notes(tmp_path)
    assert row["parent_tab_id"] == PARENT_TAB and row["tab_id"] == CHILD_TAB


@pytest.mark.parametrize("result,parent", [
    ({"tab_id": CHILD_TAB}, None),            # caller outside a tab (phone server)
    ({"tab_id": CHILD_TAB}, ""),              # empty env
    ({"session_id": "pty-x"}, PARENT_TAB),    # no tab id in the answer
    ({"tab_id": PARENT_TAB}, PARENT_TAB),     # a tab is never its own parent
    ({"tab_id": CHILD_TAB, "ok": False}, PARENT_TAB),
])
def test_nothing_is_recorded_without_a_clear_link(monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
                                                  result: dict[str, Any], parent: str | None) -> None:
    run_spawn(monkeypatch, tmp_path, result, parent=parent)
    assert notes(tmp_path) == []


def test_unwritable_note_does_not_fail_the_spawn(monkeypatch: pytest.MonkeyPatch, tmp_path: Path,
                                                 capsys: pytest.CaptureFixture[str]) -> None:
    (tmp_path / "spawn_parents.jsonl").mkdir()  # a directory where the file should be
    assert run_spawn(monkeypatch, tmp_path, {"tab_id": CHILD_TAB}) == 0
    assert json.loads(capsys.readouterr().out)["tab_id"] == CHILD_TAB
