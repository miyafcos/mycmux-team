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


@pytest.mark.parametrize("shell", ["bash", "powershell"])
def test_codex_resume_without_id_starts_fresh(shell: str) -> None:
    if shell == "bash" and os.name == "nt":
        pytest.skip("Bash fixture is exercised on Mac/Linux")
    executable = shutil.which(shell)
    if not executable:
        pytest.skip(f"{shell} unavailable")
    # Execute the real automatic branch and report helpers, not a partial
    # extraction with an undefined helper. It must invoke fresh once, emit
    # one notice, record the missing-ID result and clean the caller env.
    from test_codex_restore_runtime import run_bash, run_powershell
    if shell == "bash":
        run_bash("missing")
    else:
        run_powershell("missing", executable)


@pytest.mark.parametrize("shell", ["bash", "powershell"])
@pytest.mark.parametrize("route", ["resume", "menu", "target"])
def test_grok_resume_without_id_opens_picker_and_keeps_mapping(shell: str, route: str, tmp_path: Path) -> None:
    check_grok_resume(shell, tmp_path, route, "")


@pytest.mark.parametrize("shell", ["bash", "powershell"])
def test_grok_resume_registers_the_selected_id_before_launch_without_hooks(shell: str, tmp_path: Path) -> None:
    check_grok_resume(shell, tmp_path, "resume", "095c0428-930a-403b-b701-f1b8f01a251d")


def check_grok_resume(shell: str, tmp_path: Path, route: str, selected: str) -> None:
    from test_agent_hook_contract import restore_shell

    executable = restore_shell(shell)
    runtime = tmp_path / "runtime"
    mapping = runtime / "pane-sessions" / f"{TAB_ID}.txt"
    mapping.parent.mkdir(parents=True)
    previous = "grok:bf778167-4a9b-419e-a0eb-eb254ab15358"
    mapping.write_text(previous, encoding="utf-8")
    env = {name: os.environ[name] for name in (
        "PATH", "SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATHEXT", "TEMP", "TMP",
    ) if name in os.environ}
    env.update(HOME=str(tmp_path), USERPROFILE=str(tmp_path), PSModuleAnalysisCachePath=str(tmp_path / "ps-modules"),
               MYCMUX_SESSION_ID=selected, MYCMUX_PANE_SESSION_ID="test-pane", MYCMUX_RUNTIME_DIR=runtime.as_posix(),
               MYCMUX_TAB_ID=TAB_ID, TEST_LAUNCHER=str(PS))
    if route == "resume":
        env["MYCMUX_RESUME"] = "grok"
    elif route == "target":
        env.update(MYCMUX_LAUNCH_TARGET="grok-resume", MYCMUX_ACCOUNT_HOME_KIND="grok",
                   GROK_HOME=(tmp_path / "account").as_posix())

    # Both the menu and the grok wrapper can allocate an ID. Keep the real
    # wrapper and only replace the executable and the hook transport.
    if shell == "bash":
        source = SH.read_text(encoding="utf-8")

        def block(first: str, last: str) -> str:
            start = source.index(first)
            return source[start:source.index(last, start) + len(last)] + "\n"

        script = "".join(block(f"\n{name}() {{", "\n}") for name in (
            "__mycmux_with_hook_cap", "__mycmux_grok_with_home", "__grok_session_id_taken", "__grok_new_session_id",
            "__mycmux_grok_launch_args", "grok", "__write_session_mapping", "__handoff_with_launch_spec",
            "__launch_grok_picker",
        )) + r'''
__MYCMUX_LAUNCH_MODEL=chosen-model
__MYCMUX_LAUNCH_EFFORT=
__mycmux_collab_binary() { printf fixture_grok; }
__mycmux_ensure_dispatch_guard() { :; }
__mycmux_issue_hook_cap() { printf 'PICKER:%s\n' "${2:-0}" >&2; }
fixture_grok() {
    printf 'MAP:%s\n' "$(< "$MYCMUX_RUNTIME_DIR/pane-sessions/$MYCMUX_TAB_ID.txt")"
    printf 'KIND:%s\n' "$MYCMUX_LAUNCH_KIND"
    printf 'ARG:%s\n' "$@"
}
'''
        if route == "resume":
            script += block('if [ -n "$MYCMUX_RESUME" ]; then', "\nfi")
        else:
            if route == "target":
                script += block('if [ -n "$MYCMUX_LAUNCH_TARGET" ]; then', "\nfi")
            else:
                script += block("\n  options=(\n", "\n  )") + block("\n  commands=(\n", "\n  )")
                script += r'''
for i in "${!options[@]}"; do
    if [ "${options[$i]}" = "Grok (resume)" ]; then cmd="${commands[$i]}"; break; fi
done
'''
            script += block('\ncase "$cmd" in\n', "\nesac") + '[ -z "$cmd" ]\n'
        command = [executable, "--noprofile", "--norc", "-s"]
    else:
        script = r'''
$ErrorActionPreference = 'Stop'
$src = Get-Content -LiteralPath $env:TEST_LAUNCHER -Raw -Encoding UTF8
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
$want = @('Invoke-MycmuxResumeFromEnv', 'Invoke-MycmuxGrokPicker', 'Invoke-MycmuxCommandArray',
          'Add-MycmuxLaunchSpecToCommandArray', 'Get-MycmuxCommandLeaf', 'Write-MycmuxSessionMapping',
          'New-MycmuxOption', 'Invoke-MycmuxOption', 'Test-MycmuxCommand', 'global:Invoke-MycmuxAgentWithHook',
          'global:Test-MycmuxGrokSessionIdTaken', 'global:Get-MycmuxGrokSessionId', 'global:Get-MycmuxGrokLaunchArgs',
          'global:grok')
$found = $ast.FindAll({param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -in $want}, $true)
if ($found.Count -ne $want.Count) { throw 'Missing launch helper' }
foreach ($fn in $found) { Invoke-Expression $fn.Extent.Text }
$script:MycmuxLaunchModel = 'chosen-model'
$global:MycmuxGrokExecutable = 'Test-Grok'
function Clear-Host {}
function Get-MycmuxHookCapability {
  param([string]$Provider, [bool]$Picker)
  [Console]::Error.WriteLine("PICKER:$([int]$Picker)")
}
function Test-Grok {
  $mapping = Join-Path $env:MYCMUX_RUNTIME_DIR "pane-sessions/$env:MYCMUX_TAB_ID.txt"
  Write-Output "MAP:$([IO.File]::ReadAllText($mapping).Trim())"
  Write-Output "KIND:$env:MYCMUX_LAUNCH_KIND"
  foreach ($arg in $args) { Write-Output "ARG:$arg" }
}
if ($env:MYCMUX_RESUME) {
  Invoke-MycmuxResumeFromEnv | Where-Object { $_ -isnot [bool] }
} else {
  foreach ($item in $ast.EndBlock.Statements) {
    if ($item -is [System.Management.Automation.Language.AssignmentStatementAst] -and
        $item.Left.Extent.Text -in @('$Options', '$LaunchTargets')) { Invoke-Expression $item.Extent.Text }
  }
  if ($env:MYCMUX_LAUNCH_TARGET) { Invoke-MycmuxOption $LaunchTargets[$env:MYCMUX_LAUNCH_TARGET] }
  else { Invoke-MycmuxOption ($Options | Where-Object Label -eq 'Grok (resume)') }
}
'''
        command = [executable, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]
    result = subprocess.run(command, input=script if shell == "bash" else None, env=env, cwd=tmp_path,
                            text=True, capture_output=True, encoding="utf-8", errors="replace", timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    assert f"PICKER:{int(not selected)}" in result.stderr.splitlines()
    assert "KIND:resume" in result.stdout.splitlines()
    expected = f"grok:{selected}" if selected else previous
    assert f"MAP:{expected}" in result.stdout.splitlines()
    assert mapping.read_text(encoding="utf-8").strip() == expected
    args = [line[4:] for line in result.stdout.splitlines() if line.startswith("ARG:")]
    account = ["--no-leader"] if route == "target" else []
    selector = ["--resume", selected] if selected else []
    assert args == [*account, "--model", "chosen-model", "--no-alt-screen", "--permission-mode", "auto", *selector]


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
