"""Exercise only the two launchers' automatic log selectors on synthetic files."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


SRC = Path(__file__).resolve().parents[1] / "src-tauri" / "src"
CLI = "11111111-2222-3333-4444-555555555555"
WIRE = "99999999-8888-7777-6666-555555555555"


def choose(shell, root, logs, cwd):
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "PATH", "COMSPEC") if k in os.environ}
    env.update(HOME=str(root), USERPROFILE=str(root), TMP=str(root), TEMP=str(root),
               APPDATA=str(root), LOCALAPPDATA=str(root), MYCMUX_TRACK_DIR=str(logs),
               MYCMUX_TRACK_SINCE="1", MYCMUX_TRACK_CWD=str(cwd), MYCMUX_TRACK_KIND="codex",
               MYCMUX_TRACK_DEPTH="", MYCMUX_TRACK_PATTERN="rollout-*.jsonl",
               MYCMUX_TRACK_PANE_ID="pane", MYCMUX_TRACK_RUNTIME_DIR=str(root / "runtime"))
    text = (SRC / ("launcher." + shell)).read_text(encoding="utf-8")
    if shell == "sh":
        marker = text.index('MYCMUX_TRACK_DIR="$dir"')
        body = text[text.index("\n", marker) + 1:text.index("\nPY\n", marker)]
        args = [sys.executable, "-I", "-B", "-X", "utf8", "-c", body]
    else:
        ps = shutil.which("powershell.exe") or shutil.which("pwsh")
        if not ps:
            pytest.skip("no PowerShell to run the selector")
        # Only the job's selection logic; never execute the launcher or start a job.
        start = text.index("    function Normalize-MycmuxTrackingCwd {")
        body = text[start:text.index("\n  } | Out-Null", start)]
        setup = """
$ErrorActionPreference = "Stop"
$HomeDir = $env:USERPROFILE
$LaunchCwd = $env:MYCMUX_TRACK_CWD
$RuntimeDir = $env:MYCMUX_TRACK_RUNTIME_DIR
$Kind = "codex"
$PaneId = "pane"
$StartedAt = [datetime]::UtcNow.AddDays(-1)
"""
        args = [ps, "-NoProfile", "-NonInteractive", "-Command", setup + body]
    result = subprocess.run(args, cwd=root, env=env, capture_output=True, timeout=30, check=True)
    if shell == "sh":
        return result.stdout.decode("utf-8").strip()
    mapping = root / "runtime" / "pane-sessions" / "pane.txt"
    return mapping.read_text(encoding="utf-8").strip().removeprefix("codex:") if mapping.exists() else ""


@pytest.mark.parametrize("shell", ["sh", "ps1"])
@pytest.mark.parametrize(("originator", "alongside_cli", "expected"), [
    ("mycmux", True, CLI),
    ("mycmux", False, ""),
    ("MYCMUX", False, WIRE),
    ("other-editor", False, WIRE),
    ("other-editor", True, ""),
    (None, False, WIRE),
])
def test_automatic_codex_selection(tmp_path, shell, originator, alongside_cli, expected):
    logs = tmp_path / ".codex" / "sessions" / "day"
    logs.mkdir(parents=True)
    cwd = tmp_path / "working directory"
    cwd.mkdir()

    def write(sid, source, name, seconds_older):
        payload = dict(id=sid, cwd=str(cwd), source=source)
        if name is not None:
            payload["originator"] = name
        path = logs / f"rollout-2026-12-22-{sid}.jsonl"
        path.write_text(json.dumps(dict(type="session_meta", payload=payload)) + "\n", encoding="utf-8")
        timestamp = path.stat().st_mtime - seconds_older
        os.utime(path, (timestamp, timestamp))

    if alongside_cli:
        write(CLI, "cli", "codex-tui", 3)
    write(WIRE, "vscode", originator, 0)
    assert choose(shell, tmp_path, logs.parent, cwd) == expected


@pytest.mark.parametrize("shell", ["sh", "ps1"])
def test_no_automatic_selection_before_the_header_newline(tmp_path, shell):
    logs = tmp_path / ".codex" / "sessions"
    logs.mkdir(parents=True)
    record = logs / f"rollout-{CLI}.jsonl"
    payload = dict(id=CLI, cwd=str(tmp_path), originator="codex-tui", source="cli")
    record.write_text(json.dumps(dict(type="session_meta", payload=payload)), encoding="utf-8")
    assert choose(shell, tmp_path, logs, tmp_path) == ""
