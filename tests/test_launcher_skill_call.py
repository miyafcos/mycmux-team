"""A skill picked on the skills screen reaches claude-codex and Grok as the first prompt.

Both launchers run whole against argv recorders in an isolated home; no provider starts.
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
TAB_ID = "4af809a7-ab03-44d3-b8f1-e264e8ee4061"
AGENTS = ("claude", "claude-codex", "codex", "grok")


def launch(tmp_path: Path, engine: str, target: str, skill: str) -> list[str]:
    home = tmp_path / "home"
    shims = home / "bin"
    shims.mkdir(parents=True)
    record = tmp_path / "record.py"
    record.write_text(
        "import json, os, sys\n"
        "open(os.environ['TEST_ARGV'], 'w', encoding='utf-8').write(json.dumps(sys.argv[1:]))\n",
        encoding="utf-8",
    )
    for name in ("claude-codex", "grok"):
        if os.name == "nt":
            (shims / f"{name}.cmd").write_text('@"%TEST_PYTHON%" "%TEST_RECORD%" %*\r\n', encoding="ascii")
        shim = shims / name
        if os.name != "nt" or (engine == "bash" and name == "grok"):
            shim.write_text('#!/bin/sh\nexec "$TEST_PYTHON" "$TEST_RECORD" "$@"\n', encoding="ascii", newline="\n")
            shim.chmod(0o755)
    # Keep every installed agent off PATH, so only the recorders can answer.
    path = [entry for entry in os.environ["PATH"].split(os.pathsep)
            if entry and not any(shutil.which(name, path=entry) for name in AGENTS)]
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith(("MYCMUX_", "ORCA_"))}
    argv = tmp_path / "argv.json"
    env.update(
        PATH=os.pathsep.join([str(shims), *path]), HOME=str(home), USERPROFILE=str(home),
        APPDATA=str(home / "AppData"), MYCMUX_RUNTIME_DIR=str(tmp_path / "runtime"),
        MYCMUX_DISPATCH_GUARD="off", MYCMUX_PANE_SESSION_ID="", MYCMUX_TAB_ID=TAB_ID,
        MYCMUX_LAUNCH_TARGET=target, MYCMUX_LAUNCH_SKILL=skill, TEST_ARGV=str(argv),
        TEST_PYTHON=Path(sys.executable).as_posix(), TEST_RECORD=record.as_posix(),
    )
    if engine == "bash":
        bash = Path(r"C:\Program Files\Git\bin\bash.exe") if os.name == "nt" else Path(shutil.which("bash") or "missing")
        if not bash.is_file():
            pytest.skip("bash unavailable")
        env["TEST_LAUNCHER"] = (ROOT / "src-tauri/src/launcher.sh").as_posix()
        script = '. "$TEST_LAUNCHER"; [ -z "${MYCMUX_LAUNCH_SKILL+x}" ] || exit 92'
        args = [str(bash), "--noprofile", "--norc", "-c", script]
    else:
        powershell = shutil.which("powershell")
        if not powershell:
            pytest.skip("Windows PowerShell unavailable")
        env["TEST_LAUNCHER"] = str(ROOT / "src-tauri/src/launcher.ps1")
        script = ("if ($HOME -ne $env:USERPROFILE) { exit 90 }; . $env:TEST_LAUNCHER; "
                  "if (Test-Path Env:MYCMUX_LAUNCH_SKILL) { exit 92 }")
        args = [powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script]
    result = subprocess.run(args, env=env, cwd=tmp_path, capture_output=True, text=True,
                            encoding="utf-8", errors="replace", timeout=60)
    assert result.returncode == 0, (result.returncode, result.stdout, result.stderr)
    assert argv.is_file(), (result.stdout, result.stderr)
    return json.loads(argv.read_text(encoding="utf-8"))


@pytest.mark.parametrize("engine", ["bash", "powershell"])
@pytest.mark.parametrize("target", ["claude-codex", "grok"])
def test_skill_call_is_the_last_argument(tmp_path: Path, engine: str, target: str) -> None:
    args = launch(tmp_path, engine, target, "/sample-review")
    assert args[-1] == "/sample-review"
    assert args.count("/sample-review") == 1


@pytest.mark.parametrize("engine", ["bash", "powershell"])
@pytest.mark.parametrize("skill", ["/a'b", "/two words", "plain", "/"])
def test_anything_but_a_skill_call_is_dropped(tmp_path: Path, engine: str, skill: str) -> None:
    args = launch(tmp_path, engine, "grok", skill)
    assert skill not in args
    assert "--no-alt-screen" in args
