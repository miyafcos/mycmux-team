"""A grok typed by hand gets a conversation id for its tab; no agent is started."""
from __future__ import annotations

import os
from pathlib import Path
import re
import shutil
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "src-tauri/src/launcher.sh"
PS = ROOT / "src-tauri/src/launcher.ps1"
TAB_ID = "4af809a7-ab03-44d3-b8f1-e264e8ee4061"


def run(shell: str, arguments: list[str], tmp_path: Path, **extra: str) -> tuple[list[str], str]:
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} unavailable")
    home, runtime = tmp_path / "home", tmp_path / "runtime"
    home.mkdir(exist_ok=True)
    environment = {name: os.environ[name] for name in (
        "PATH", "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
    ) if name in os.environ}
    # PowerShell drops its module cache in the current folder unless told where to keep it.
    environment.update(HOME=str(home), USERPROFILE=str(home), PSModuleAnalysisCachePath=str(tmp_path / "ps-modules"),
                       MYCMUX_RUNTIME_DIR=runtime.as_posix(),
                       MYCMUX_PANE_SESSION_ID="test-pane", MYCMUX_TAB_ID=TAB_ID,
                       TEST_LAUNCHER=str(PS), TEST_ARGS="\n".join(arguments), **extra)
    if shell == "bash":
        source = SH.read_text(encoding="utf-8")
        start = source.index("__make_uuid() {")
        helpers = source[start:source.index("\ngrok() {", start)]
        script = "__mycmux_python() { command -v python || command -v python3; }\n" + helpers + r"""
argv=()
while IFS= read -r argument || [ -n "$argument" ]; do argv+=("$argument"); done <<< "$TEST_ARGS"
__mycmux_grok_launch_args "${argv[@]}"
printf 'ARG:%s\n' "${__MYCMUX_GROK_ARGS[@]}"
"""
        command, stdin = [executable, "-s"], script
    else:
        script = r"""
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @('global:Test-MycmuxGrokSessionIdTaken', 'global:Get-MycmuxGrokSessionId', 'global:Get-MycmuxGrokLaunchArgs')
$found = $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $n.Name}, $true)
if ($found.Count -ne $want.Count) { throw 'Missing grok helper' }
foreach ($f in $found) { Invoke-Expression $f.Extent.Text }
foreach ($argument in @(Get-MycmuxGrokLaunchArgs -AgentArgs @($env:TEST_ARGS -split "`n"))) { Write-Output "ARG:$argument" }
"""
        command, stdin = [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], None
    result = subprocess.run(command, input=stdin, env=environment, capture_output=True,
                            text=True, encoding="utf-8", errors="replace", timeout=90)
    assert result.returncode == 0, result.stdout + result.stderr
    mapping = runtime / "pane-sessions" / f"{TAB_ID}.txt"
    return ([line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")],
            mapping.read_text(encoding="utf-8").strip() if mapping.exists() else "")


@pytest.mark.parametrize("shell", ["bash", "powershell"])
def test_new_conversation_takes_the_tab_id(shell: str, tmp_path: Path) -> None:
    arguments, mapping = run(shell, ["--no-alt-screen", "fix the build"], tmp_path)
    assert arguments == ["--session-id", TAB_ID, "--no-alt-screen", "fix the build"]
    assert mapping == f"grok:{TAB_ID}"


@pytest.mark.parametrize("shell", ["bash", "powershell"])
@pytest.mark.parametrize("where", ["home", "account"])
def test_used_id_is_not_handed_out_again(shell: str, where: str, tmp_path: Path) -> None:
    extra = {}
    if where == "account":
        root = tmp_path / "account"
        extra["GROK_HOME"] = root.as_posix()
    else:
        root = tmp_path / "home" / ".grok"
    (root / "sessions" / "C%3A%5Cwork" / TAB_ID).mkdir(parents=True)
    arguments, mapping = run(shell, ["--no-alt-screen"], tmp_path, **extra)
    assert arguments[0] == "--session-id" and arguments[2:] == ["--no-alt-screen"]
    assert arguments[1] != TAB_ID and len(arguments[1]) == 36
    assert mapping == f"grok:{arguments[1]}"


@pytest.mark.parametrize("shell", ["bash", "powershell"])
@pytest.mark.parametrize("arguments", [
    ["--resume", "saved"], ["--continue"], ["-rsaved"], ["--session-id=given"], ["-p", "question"],
    ["--fork"], ["--version"], ["mcp", "list"], ["sessions"], ["v"], ["disk-usage"], ["du"],
])
def test_other_launches_are_left_alone(shell: str, arguments: list[str], tmp_path: Path) -> None:
    captured, mapping = run(shell, arguments, tmp_path)
    assert captured == arguments
    assert mapping == ""


@pytest.mark.parametrize(("path", "lines"), [(SH, 4), (PS, 3), (ROOT / "src/lib/terminalLaunchArgs.ts", 1)])
def test_resumed_grok_chooses_no_permission_mode(path: Path, lines: int) -> None:
    resumes = [line for line in path.read_text(encoding="utf-8-sig").splitlines()
               if "--no-alt-screen" in line and ("--resume" in line or "--continue" in line)]
    assert len(resumes) >= lines
    for line in resumes:
        assert "--permission-mode" not in line, line
