"""Which launch commands start a session tracker; no agent is started."""
from __future__ import annotations

import os
from pathlib import Path
import shutil
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "src-tauri/src/launcher.sh"
PS = ROOT / "src-tauri/src/launcher.ps1"
TAB_ID = "4af809a7-ab03-44d3-b8f1-e264e8ee4061"

CASES = [
    # A model name is not the CLI that was started.
    ("agy --model claude-opus-5-5-high", True, ""),
    ("cursor-agent --model claude-sonnet-4", True, ""),
    ("cursor-agent --model gpt-5.3-codex", True, ""),
    ("omp.exe --allow-home --model openai-codex/gpt-6-sol", True, ""),
    ("claude --model opus", True, "claude"),
    ("claude --session-id saved-id", True, ""),
    ("codex --no-alt-screen", True, "codex"),
    ("codex resume --no-alt-screen", True, "codex"),
    ("grok --no-alt-screen", True, ""),
    # The claude-codex wrapper registers the id of a new conversation itself.
    ("claude-codex --backend gpt", True, ""),
    ("claude-codex --backend fcc --model codex-x", True, ""),
    ("claude-codex --resume", True, "claude-codex"),
    ("claude-codex --continue", True, "claude-codex"),
    ("claude-codex --backend gpt", False, "claude-codex"),
]


@pytest.mark.parametrize("shell", ["bash", "powershell"])
@pytest.mark.parametrize(("command", "has_tab", "tracked"), CASES)
def test_tracker_follows_the_executable(shell: str, command: str, has_tab: bool, tracked: str, tmp_path: Path) -> None:
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} unavailable")
    env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATHEXT") if key in os.environ}
    # PowerShell drops its module cache in the current folder unless told where to keep it.
    env.update(TEST_COMMAND=command, TEST_LAUNCHER=str(PS), MYCMUX_PANE_SESSION_ID="test-pane",
               PSModuleAnalysisCachePath=str(tmp_path / "ps-modules"),
               MYCMUX_TAB_ID=TAB_ID if has_tab else "")
    if shell == "bash":
        source = SH.read_text(encoding="utf-8")
        start = source.index("__mycmux_claude_codex_registers_id() {")
        predicate = source[start:source.index("\n}\n", start) + 3]
        start = source.index("__track_claude_session() {")
        end = source.index("\n__stable_new_session_id()", start)
        script = predicate + source[start:end] + r"""
__track_latest_jsonl_in_dir() { printf 'TRACK:%s\n' "$3"; }
__get_claude_project_dir() { :; }
__get_claude_codex_project_dir() { :; }
__track_codex_session() { printf 'TRACK:codex\n'; }
__track_command_session "$TEST_COMMAND" test-pane
wait
"""
        command_line = [executable, "-s"]
    else:
        script = r"""
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @('global:Test-MycmuxClaudeCodexRegistersId', 'Start-MycmuxCommandSessionTracking', 'Get-MycmuxCommandLeaf')
$found = $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $n.Name}, $true)
if ($found.Count -ne $want.Count) { throw 'Missing tracking helper' }
foreach ($f in $found) { Invoke-Expression $f.Extent.Text }
function Start-MycmuxSessionTracking { param($PaneId, $Kind, $ProjectDir) Write-Output "TRACK:$Kind" }
function Get-MycmuxClaudeProjectDir { return 'fixture' }
function Get-MycmuxClaudeCodexProjectDir { return 'fixture' }
Start-MycmuxCommandSessionTracking $env:TEST_COMMAND 'test-pane'
"""
        command_line = [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]
    result = subprocess.run(command_line, input=script if shell == "bash" else None, env=env,
                            capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert result.returncode == 0, result.stderr
    seen = [line[6:] for line in result.stdout.splitlines() if line.startswith("TRACK:")]
    assert seen == ([tracked] if tracked else [])


# The launches that skip the menu call the tracker themselves.
@pytest.mark.parametrize("has_tab", [True, False])
@pytest.mark.parametrize("launch", [
    {"MYCMUX_HANDOFF": "claude-codex", "MYCMUX_HANDOFF_PROMPT_FILE": "C:/note.md"},
    {"MYCMUX_HANDOFF": "claude-codex", "MYCMUX_HANDOFF_PROMPT_FILE": "C:/note.md", "MYCMUX_HANDOFF_LAUNCH_KIND": "new"},
    {"MYCMUX_RESUME": "claude-codex"},
], ids=["handoff", "prompt", "resume-without-id"])
def test_powershell_launch_from_env_leaves_a_registered_id_alone(launch: dict, has_tab: bool, tmp_path: Path) -> None:
    executable = shutil.which("powershell") or shutil.which("pwsh")
    if not executable:
        pytest.skip("PowerShell unavailable")
    env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATHEXT") if key in os.environ}
    env.update(launch, TEST_LAUNCHER=str(PS), PSModuleAnalysisCachePath=str(tmp_path / "ps-modules"), USERPROFILE=str(tmp_path),
               MYCMUX_PANE_SESSION_ID="test-pane", MYCMUX_TAB_ID=TAB_ID if has_tab else "")
    script = r"""
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @('global:Test-MycmuxClaudeCodexRegistersId', 'Invoke-MycmuxHandoffFromEnv', 'Invoke-MycmuxResumeFromEnv',
  'Invoke-MycmuxCommandArray', 'Add-MycmuxLaunchSpecToCommandArray', 'Get-MycmuxCommandLeaf')
$found = $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $want -contains $n.Name}, $true)
if ($found.Count -ne $want.Count) { throw 'Missing launch helper' }
foreach ($f in $found) { Invoke-Expression $f.Extent.Text }
function Start-MycmuxSessionTracking { param($PaneId, $Kind, $ProjectDir) Write-Host "TRACK:$Kind" }
function Get-MycmuxClaudeCodexProjectDir { return 'fixture' }
function claude-codex { Write-Host 'STARTED' }
if ($env:MYCMUX_RESUME) { $null = Invoke-MycmuxResumeFromEnv } else { $null = Invoke-MycmuxHandoffFromEnv }
"""
    result = subprocess.run([executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], env=env,
                            cwd=tmp_path, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=60)
    assert result.returncode == 0, result.stderr
    assert "STARTED" in result.stdout, result.stdout + result.stderr
    assert ("TRACK:claude-codex" in result.stdout) is not has_tab


@pytest.mark.parametrize("shell", ["bash", "powershell"])
@pytest.mark.parametrize("account_home", [True, False])
def test_codex_tracker_reads_the_account_home(shell: str, account_home: bool, tmp_path: Path) -> None:
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} unavailable")
    home, account = tmp_path / "home", tmp_path / "account"
    for root in (home / ".codex", account):
        (root / "sessions").mkdir(parents=True)
    env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATHEXT") if key in os.environ}
    env.update(HOME=home.as_posix() if shell == "bash" else str(home), USERPROFILE=str(home),
               PSModuleAnalysisCachePath=str(tmp_path / "ps-modules"),
               TEST_LAUNCHER=str(PS))
    if account_home:
        env["CODEX_HOME"] = account.as_posix()
    if shell == "bash":
        source = SH.read_text(encoding="utf-8")
        start = source.index("__track_codex_session() {")
        script = source[start:source.index("\n}\n", start) + 3] + r"""
__poll_single_unclaimed_session() { printf '%s' "$1" >&2; }
__track_codex_session test-pane
"""
        command_line = [executable, "-s"]
    else:
        script = r"""
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$fn = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Start-MycmuxSessionTracking'}, $true)
Invoke-Expression $fn.Extent.Text
function Start-Job { param($ArgumentList, $ScriptBlock) [Console]::Error.Write($ArgumentList[2]) }
Start-MycmuxSessionTracking 'test-pane' 'codex' $null
"""
        command_line = [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]
    result = subprocess.run(command_line, input=script if shell == "bash" else None, env=env,
                            capture_output=True, text=True, encoding="utf-8", timeout=60)
    assert result.returncode == 0, result.stderr
    # Git Bash spells the same folder /tmp/..., so compare the end of the path.
    searched = result.stderr.strip().replace("\\", "/")
    assert searched.endswith(f"{tmp_path.name}/{'account' if account_home else 'home/.codex'}/sessions"), searched
