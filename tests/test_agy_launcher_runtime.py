"""agy handoff and "continue the last conversation", against a PATH-first argv recorder."""
from pathlib import Path
import json
import os
import shutil
import subprocess

import pytest

ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "src-tauri/src/launcher.sh"
PS = ROOT / "src-tauri/src/launcher.ps1"


def environment(tmp_path, **extra):
    bin_dir = tmp_path / "fake bin"
    bin_dir.mkdir()
    home = tmp_path / "isolated home"
    home.mkdir()
    argv = tmp_path / "argv.txt"
    env = {key: os.environ[key] for key in ("PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "PATHEXT") if key in os.environ}
    env.update(PATH=str(bin_dir) + os.pathsep + env.get("PATH", ""), HOME=str(home), USERPROFILE=str(home),
               MYCMUX_RUNTIME_DIR=str(home / "runtime"), TEST_ARGV=str(argv), TEST_LAUNCHER=str(PS))
    env.update(extra)
    return bin_dir, argv, env


def handoff_env(tmp_path):
    prompt = tmp_path / "handoff prompt with spaces.md"
    prompt.write_text("Synthetic handoff only\n", encoding="utf-8")
    bootstrap = f"Handoff from previous session. Read '{prompt}' and continue from where it left off."
    return prompt, bootstrap, {"MYCMUX_LAUNCH_TARGET": "agy", "MYCMUX_HANDOFF": "agy",
                              "MYCMUX_HANDOFF_PROMPT_FILE": str(prompt), "MYCMUX_HANDOFF_FROM_SESSION": "source"}


def run_bash(tmp_path, bin_dir, env):
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("Bash unavailable")
    agy = bin_dir / "agy"
    agy.write_text('#!/bin/bash\nprintf "%s\\n" "$@" >> "$TEST_ARGV"\n', encoding="utf-8", newline="\n")
    agy.chmod(0o755)
    result = subprocess.run([bash, str(SH)], cwd=tmp_path, env=env, input="", capture_output=True,
                            text=True, encoding="utf-8", timeout=30)
    assert result.returncode == 0, result.stderr


def test_bash_hands_a_savepoint_to_agy_as_its_first_prompt(tmp_path):
    _, bootstrap, extra = handoff_env(tmp_path)
    bin_dir, argv, env = environment(tmp_path, **extra)
    run_bash(tmp_path, bin_dir, env)
    assert argv.read_text(encoding="utf-8").splitlines() == ["-i", bootstrap]


def test_bash_continues_the_last_agy_conversation(tmp_path):
    bin_dir, argv, env = environment(tmp_path, MYCMUX_LAUNCH_TARGET="agy-resume")
    run_bash(tmp_path, bin_dir, env)
    assert argv.read_text(encoding="utf-8").splitlines() == ["--continue"]


def run_powershell(tmp_path, env, script):
    powershell = shutil.which("powershell")
    if not powershell:
        pytest.skip("Windows PowerShell 5.1 unavailable")
    preamble = r"""
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding utf8
$errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$errors)
if ($errors.Count) { throw 'Launcher parse errors' }
"""
    result = subprocess.run([powershell, "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                             "-Command", preamble + script],
                            cwd=tmp_path, env=env, capture_output=True, text=True, encoding="utf-8", timeout=30)
    assert result.returncode == 0, result.stderr
    return result.stdout


def test_powershell_hands_a_savepoint_to_agy_as_its_first_prompt(tmp_path):
    _, bootstrap, extra = handoff_env(tmp_path)
    bin_dir, argv, env = environment(tmp_path, **extra)
    (bin_dir / "agy.ps1").write_text(
        '[IO.File]::WriteAllText($env:TEST_ARGV, (ConvertTo-Json -Compress -InputObject @(@("NO_COLOR=$env:NO_COLOR") + $args)), [Text.UTF8Encoding]::new($false))\n',
        encoding="utf-8")
    run_powershell(tmp_path, env, r"""
$names = @('Get-MycmuxCommandLeaf', 'Get-MycmuxLaunchSpecValue', 'Read-MycmuxLaunchSpecFromEnv', 'Add-MycmuxLaunchSpecToCommandArray',
  'Invoke-MycmuxCommandArray', 'Invoke-MycmuxHandoffFromEnv', 'Invoke-MycmuxWithNoColorGuard', 'Test-MycmuxColorSensitiveAgentLeaf')
$found = $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $names -contains $n.Name}, $true)
if ($found.Count -ne $names.Count) { throw 'Missing handoff helper' }
foreach ($f in $found) { Invoke-Expression $f.Extent.Text }
Read-MycmuxLaunchSpecFromEnv
if (-not (Invoke-MycmuxHandoffFromEnv)) { throw 'Handoff not executed' }
if (Test-Path Env:\MYCMUX_HANDOFF) { throw 'Handoff state not consumed' }
if (Test-Path Env:\NO_COLOR) { throw 'NO_COLOR leaked into the host shell' }
""")
    assert json.loads(argv.read_text(encoding="utf-8-sig")) == ["NO_COLOR=1", "-i", bootstrap]


def test_powershell_agy_resume_target_continues_the_last_conversation(tmp_path):
    _, _, env = environment(tmp_path)
    output = run_powershell(tmp_path, env, r"""
$maker = $ast.Find({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'New-MycmuxOption'}, $true)
Invoke-Expression $maker.Extent.Text
foreach ($name in @('Options', 'LaunchTargets')) {
  $assign = $ast.Find({param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq "`$$name"}, $true)
  Invoke-Expression $assign.Extent.Text
}
ConvertTo-Json -Compress -InputObject @($LaunchTargets['agy-resume'].Command)
""")
    assert json.loads(output.strip().splitlines()[-1]) == ["agy", "--continue"]
