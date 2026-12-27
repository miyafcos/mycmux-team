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
@pytest.mark.parametrize("arguments", [
    ["--no-alt-screen", "fix the build"], ["--no-alt-screen", "--permission-mode", "auto"],
])
def test_new_conversation_takes_the_tab_id(shell: str, arguments: list[str], tmp_path: Path) -> None:
    actual, mapping = run(shell, arguments, tmp_path)
    assert actual == ["--session-id", TAB_ID, *arguments]
    assert mapping == f"grok:{TAB_ID}"


@pytest.mark.parametrize("shell", ["bash", "powershell"])
def test_fresh_launch_uses_the_backend_id_and_rechecks_collisions(shell: str, tmp_path: Path) -> None:
    chosen = "2498e866-7898-4482-b3be-accc9b4c66f5"
    account = tmp_path / "account"
    (tmp_path / "home" / ".grok" / "sessions" / "other" / chosen).mkdir(parents=True)
    extra = dict(MYCMUX_LAUNCH_TARGET="grok", MYCMUX_SESSION_ID=chosen, GROK_HOME=account.as_posix())
    arguments = ["--no-alt-screen", "--permission-mode", "auto"]
    actual, mapping = run(shell, arguments, tmp_path, **extra)
    assert actual == ["--session-id", chosen, *arguments]
    assert mapping == f"grok:{chosen}"
    (account / "sessions" / "other" / chosen).mkdir(parents=True)
    actual, mapping = run(shell, arguments, tmp_path, **extra)
    assert actual[1] != chosen and actual[2:] == arguments
    assert mapping == f"grok:{actual[1]}"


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
    ["--resume", "saved"], ["--continue"], ["-c"], ["-rsaved"], ["--session-id=given"], ["-p", "question"],
    ["--fork"], ["--version"], ["mcp", "list"], ["sessions"], ["v"], ["disk-usage"], ["du"],
])
def test_other_launches_are_left_alone(shell: str, arguments: list[str], tmp_path: Path) -> None:
    captured, mapping = run(shell, arguments, tmp_path)
    assert captured == arguments
    assert mapping == ""


@pytest.mark.parametrize("path", [SH, PS])
def test_managed_grok_uses_auto_once_and_never_resumes_without_an_id(path: Path) -> None:
    launches = [line for line in path.read_text(encoding="utf-8-sig").splitlines()
                if "grok" in line and "--no-alt-screen" in line]
    assert any("--session-id" in line for line in launches)
    assert any("--resume" in line for line in launches)
    assert not any("--continue" in line for line in launches)
    for line in launches:
        assert line.count("--permission-mode") == 1, line
        assert re.search(r'--permission-mode[" ,]+auto\b', line), line
        if "--resume" in line:
            assert re.search(r'--resume[" ,]+\$(?:env:)?MYCMUX_SESSION_ID\b', line), line
