"""Codex startup and pane-id overrides are scoped to the launcher argv."""
from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest


ROOT = Path(__file__).resolve().parents[1]
SH = ROOT / "src-tauri/src/launcher.sh"
PS = ROOT / "src-tauri/src/launcher.ps1"
PANE_ID = 'C:\\my path\\pane "one"'
TAB_ID = "4af809a7-ab03-44d3-b8f1-e264e8ee4061"


def test_bash_codex_quotes_pane_id_and_keeps_resume_args() -> None:
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash unavailable")
    env = os.environ.copy()
    env.update(MYCMUX_HOOK_WRAPPERS_ONLY="1", MYCMUX_PANE_SESSION_ID=PANE_ID, MYCMUX_TAB_ID=TAB_ID,
               MYCMUX_DISPATCH_GUARD="off", TEST_LAUNCHER=SH.as_posix())
    script = r'''
source "$TEST_LAUNCHER"
__mycmux_issue_hook_cap() { printf cap; }
__mycmux_ensure_dispatch_guard() { :; }
test_codex() { printf 'ARG:%s\n' "$@"; printf 'KIND:%s\n' "${MYCMUX_LAUNCH_KIND:-none}"; }
__MYCMUX_PENDING_LAUNCH_KIND=resume
__mycmux_codex_with_pane test_codex resume --last
'''
    result = subprocess.run([bash, "-s"], input=script, env=env, text=True,
                            capture_output=True, encoding="utf-8", timeout=60)
    assert result.returncode == 0, result.stderr
    args = [line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")]
    assert args == ["-c", f"shell_environment_policy.set.MYCMUX_PANE_SESSION_ID={json.dumps(PANE_ID)}",
                    "-c", f'shell_environment_policy.set.MYCMUX_TAB_ID="{TAB_ID}"',
                    "-c", "check_for_update_on_startup=false", "resume", "--last"]
    assert "KIND:resume" in result.stdout


def test_powershell_codex_quotes_pane_id_and_keeps_resume_args() -> None:
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell unavailable")
    env = os.environ.copy()
    env.update(MYCMUX_PANE_SESSION_ID=PANE_ID, MYCMUX_TAB_ID=TAB_ID, TEST_LAUNCHER=str(PS))
    script = r'''
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$fn = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -in @('codex', 'global:codex')}, $true)
Invoke-Expression $fn.Extent.Text
function Invoke-MycmuxAgentWithHook {
  param([string]$Provider, [string]$Executable, [object[]]$AgentArgs)
  foreach ($arg in $AgentArgs) { Write-Output "ARG:$arg" }
}
codex resume --last
'''
    result = subprocess.run([shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
                            env=env, text=True, capture_output=True, encoding="utf-8", timeout=60)
    assert result.returncode == 0, result.stderr
    args = [line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")]
    assert args == ["-c", f"shell_environment_policy.set.MYCMUX_PANE_SESSION_ID={json.dumps(PANE_ID)}",
                    "-c", f'shell_environment_policy.set.MYCMUX_TAB_ID="{TAB_ID}"',
                    "-c", "check_for_update_on_startup=false", "resume", "--last"]


@pytest.mark.parametrize("kind,expected_arg", [("codex", None), ("grok", "--continue")])
@pytest.mark.parametrize("shell", ["bash", "powershell"])
def test_resume_without_id_uses_continue_kind(shell: str, kind: str, expected_arg: str | None) -> None:
    if shell == "bash" and kind == "codex" and os.name == "nt":
        pytest.skip("Bash fixture is exercised on Mac/Linux")
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} unavailable")
    if kind == "codex":
        # Execute the real automatic branch and report helpers, not a partial
        # extraction with an undefined helper. It must invoke fresh once, emit
        # one notice, record the missing-ID result and clean the caller env.
        from test_codex_restore_runtime import run_bash, run_powershell
        if shell == "bash":
            run_bash("missing")
        else:
            run_powershell("missing", executable)
        return
    env = os.environ.copy()
    env.update(MYCMUX_RESUME=kind, MYCMUX_SESSION_ID="", MYCMUX_PANE_SESSION_ID="test-pane",
               TEST_LAUNCHER=str(PS))
    if shell == "bash":
        source = SH.read_text(encoding="utf-8")
        start = source.index('if [ -n "$MYCMUX_RESUME" ]; then')
        end = source.index('\nfi', start) + 3
        script = r'''
__track_codex_session() { :; }
codex() { printf 'KIND:%s\n' "${__MYCMUX_PENDING_LAUNCH_KIND:-}"; printf 'ARG:%s\n' "$@"; }
grok() { printf 'KIND:%s\n' "${__MYCMUX_PENDING_LAUNCH_KIND:-}"; printf 'ARG:%s\n' "$@"; }
''' + source[start:end]
        helper = source.index("__handoff_with_launch_spec() {")
        script = source[helper:source.index("\n}\n", helper) + 3] + "__MYCMUX_LAUNCH_MODEL=chosen-model\n__MYCMUX_LAUNCH_EFFORT=\n" + script
        command = [executable, "-s"]
    else:
        script = r'''
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
foreach ($name in @('Invoke-MycmuxResumeFromEnv', 'Add-MycmuxLaunchSpecToCommandArray', 'Get-MycmuxCommandLeaf')) {
  $fn = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name}, $true)
  Invoke-Expression $fn.Extent.Text
}
$script:MycmuxLaunchModel = 'chosen-model'
function Start-MycmuxSessionTracking {}
function Invoke-MycmuxCommandArray { param([string[]]$Command) Write-Output "KIND:$script:MycmuxPendingLaunchKind"; foreach ($arg in $Command) { Write-Output "ARG:$arg" } }
Invoke-MycmuxResumeFromEnv | Where-Object { $_ -isnot [bool] }
'''
        command = [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]
    result = subprocess.run(command, input=script if shell == "bash" else None, env=env,
                            text=True, capture_output=True, encoding="utf-8", timeout=60)
    assert result.returncode == 0, result.stderr
    assert "KIND:resume" in result.stdout
    assert f"ARG:{expected_arg}" in result.stdout
    args = [line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")]
    assert args[-4:] == ["--model", "chosen-model", "--no-alt-screen", expected_arg]



@pytest.mark.parametrize("engine", ["bash", "powershell"])
@pytest.mark.parametrize("provider", ["codex", "grok"])
@pytest.mark.parametrize("marker", ["", "matching", "other"])
@pytest.mark.parametrize("resume", [False, True])
def test_private_home_flags_are_provider_scoped_and_precede_positionals(tmp_path: Path, engine: str, provider: str, marker: str, resume: bool) -> None:
    executable = (str(Path(r"C:\Program Files\Git\bin\bash.exe")) if os.name == "nt" else shutil.which("bash")) if engine == "bash" else (shutil.which("powershell") or shutil.which("pwsh"))
    if not executable or (engine == "bash" and os.name == "nt" and not Path(executable).is_file()):
        pytest.skip(f"{engine} unavailable")
    env = {key: value for key, value in os.environ.items() if not key.upper().startswith(("MYCMUX_", "ORCA_"))}
    env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path), APPDATA=str(tmp_path), TEST_LAUNCHER=(SH.as_posix() if engine == "bash" else str(PS)), MYCMUX_HOOK_WRAPPERS_ONLY="1", MYCMUX_DISPATCH_GUARD="off", TEST_PROVIDER=provider, TEST_RESUME="1" if resume else "0", MYCMUX_PANE_SESSION_ID="fixture-pane")
    if marker:
        env["MYCMUX_ACCOUNT_HOME_KIND"] = provider if marker == "matching" else ("grok" if provider == "codex" else "codex")
    if engine == "bash":
        script = r'''
source "$TEST_LAUNCHER"
__mycmux_issue_hook_cap() { printf fixture-cap; }
__mycmux_ensure_dispatch_guard() { :; }
fixture_agent() { printf 'ARG:%s\n' "$@"; }
argv=(--model fixture-model)
if [ "$TEST_RESUME" = 1 ]; then
  if [ "$TEST_PROVIDER" = codex ]; then argv=(resume fixture-id --model fixture-model)
  else argv=(--resume fixture-id --model fixture-model); fi
fi
if [ "$TEST_PROVIDER" = codex ]; then __mycmux_codex_with_pane fixture_agent "${argv[@]}"
else __mycmux_grok_with_home fixture_agent "${argv[@]}"; fi
'''
        result = subprocess.run([executable, "--noprofile", "--norc", "-s"], input=script, env=env, text=True, capture_output=True, encoding="utf-8", timeout=60)
    else:
        script = r'''
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
foreach ($name in @('codex','grok','Get-MycmuxGrokLaunchArgs')) {
  $fn = $ast.Find({param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq "global:$name"}, $true)
  Invoke-Expression $fn.Extent.Text
}
function Invoke-MycmuxAgentWithHook { param([string]$Provider, [string]$Executable, [object[]]$AgentArgs) foreach ($arg in $AgentArgs) { Write-Output "ARG:$arg" } }
$global:MycmuxGrokExecutable = 'fixture-never-executed'
$argv = @('--model','fixture-model')
if ($env:TEST_RESUME -eq '1') {
  if ($env:TEST_PROVIDER -eq 'codex') { $argv = @('resume','fixture-id','--model','fixture-model') }
  else { $argv = @('--resume','fixture-id','--model','fixture-model') }
}
& $env:TEST_PROVIDER @argv
'''
        result = subprocess.run([executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script], env=env, text=True, capture_output=True, encoding="utf-8", timeout=60)
    assert result.returncode == 0, (result.stdout, result.stderr)
    actual = [line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")]
    expected = (["resume", "fixture-id"] if provider == "codex" else ["--resume", "fixture-id"]) if resume else []
    expected += ["--model", "fixture-model"]
    if provider == "codex":
        expected = ["-c", 'shell_environment_policy.set.MYCMUX_PANE_SESSION_ID="fixture-pane"',
                    "-c", "check_for_update_on_startup=false"] + expected
    if marker == "matching":
        expected = (["--no-daemon", "-c", 'cli_auth_credentials_store="file"'] if provider == "codex" else ["--no-leader"]) + expected
    assert actual == expected
