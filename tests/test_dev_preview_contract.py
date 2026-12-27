import os
from pathlib import Path
import shutil
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[1]


def source(path):
    return (ROOT / path).read_text(encoding="utf-8-sig")


def test_preview_uses_the_selected_tree_and_a_persistent_isolated_profile():
    script = source("scripts/dev-preview.ps1")
    profile = source("scripts/test-profile.ps1")
    assert "-WorkingDirectory $Tree" in script
    assert "-Name dev-preview -Keep -ExePath $Exe -PassThru" in script
    assert "@('--profile', $Name)" in profile
    assert "WEBVIEW2_USER_DATA_FOLDER = $webviewFolder" in profile
    assert "if ($PassThru)" in profile
    assert "git -C $Tree diff --quiet" in script and "-- src-tauri" in script
    assert "$env:CARGO_TARGET_DIR = $Target" in script
    assert "build --locked --bin mycmux" in script.split("function Start-PreviewWindow", 1)[0]
    assert "cargo.exe" not in script.split("function Start-PreviewWindow", 1)[1]
    assert script.index("if ($Build)") < script.index("Build-PreviewExe $tree $target") < script.index("$measured = Start-PreviewWindow")
    assert "$mutex.WaitOne(0)" in script
    assert "Assert-PreviewPort $Node.Id" in script
    assert "$env:MYCMUX_TEST_REAL_GEMINI = $null" in script
    lib = source("src-tauri/src/lib.rs")
    assert lib.count(".open_devtools()") == 1
    block = lib[lib.rindex("#[cfg(debug_assertions)]", 0, lib.index(".open_devtools()")):]
    assert block.index("!test_profile::is_active()") < block.index(".open_devtools()")


def test_release_uses_tauri_and_checks_the_packaged_ui():
    assert '@("run", "tauri", "build")' in source("scripts/release-local.ps1")
    assert "tauri-apps/tauri-action@" in source(".github/workflows/release.yml")
    check = source("tests/check-embedded-ui.ps1")
    assert "127.0.0.1" in check and "::1" in check
    assert "test-profile.ps1" in check and "-ExePath" in check
    assert "MYCMUX_LOCALHOST_MARKER" in check
    assert "ControlType]::Document" in check and "ControlType]::Button" in check
    assert "PrintWindow" in check


def test_profile_refusals_precede_shared_settings_and_account_changes():
    hooks = source("src-tauri/src/commands/agent_hooks.rs").split("pub async fn agent_hooks_set(", 1)[1]
    assert hooks.index("crate::test_profile::is_active()") < hooks.index("agent_state::settings::set_default")
    lib = source("src-tauri/src/lib.rs").split("install_launcher_script() {", 1)[-1]
    assert lib.index("if !test_profile::is_active()") < lib.index("commands::agent_hooks::install_at_startup")
    accounts = source("src-tauri/src/commands/cli_accounts.rs").split("async fn switch_cli_account_inner", 1)[1]
    assert accounts.index("if crate::test_profile::is_active()") < accounts.index(
        "return Err(\"CLI account switching is disabled while a test profile is active"
    ) < accounts.index("let base = app_data_dir")
    assert "gemini_refused_in_test_profile()" in accounts.split("pub fn check_gemini_login()", 1)[1].split("\n}", 1)[0]
    assert "gemini_refused_in_test_profile()?" in accounts.split("pub async fn remove_gemini_account", 1)[1].split("\n}", 1)[0]


@pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell")
def test_preview_file_without_worktree_reaches_the_missing_build_message(tmp_path):
    script = ROOT / "scripts" / "dev-preview.ps1"
    result = subprocess.run(
        [shutil.which("powershell.exe"), "-NoProfile", "-NonInteractive", "-File", str(script)],
        cwd=tmp_path, env=dict(os.environ, LOCALAPPDATA=str(tmp_path)),
        capture_output=True, timeout=30,
    )
    assert result.returncode == 1
    assert b"-Build" in result.stderr and b"Split-Path" not in result.stderr
    assert len(result.stderr.splitlines()) == 1


@pytest.mark.skipif(sys.platform != "win32", reason="Windows PowerShell")
def test_preview_preconditions_and_cleanup_without_launching_an_app():
    program = r"""
$ErrorActionPreference = 'Stop'
. .\scripts\dev-preview.ps1
function Assert-Refused([scriptblock]$Action, [string]$Expected) {
  try { & $Action } catch {
    if ($_.Exception.Message.Contains($Expected)) { return }
    throw
  }
  throw "Expected refusal: $Expected"
}
Assert-Refused { Assert-PreviewMemory 900 1024 } '1024'
Assert-PreviewMemory 1024 1024
if ((Get-PreviewMinimum 5000 3500) -le 1500) { throw 'missing memory reserve' }
function Get-PreviewListeners { 77 }
function Get-CimInstance { [pscustomobject]@{
  CommandLine = $script:commandLine
  ExecutablePath = 'C:\Program Files\nodejs\node.exe'
} }
$script:commandLine = 'node "D:\sample tree\node_modules\vite\bin\vite.js"'
Assert-Refused { Assert-PreviewPort } 'D:\sample tree'
Assert-Refused { Assert-PreviewPort 78 } 'D:\sample tree'
Assert-PreviewPort 77
$script:commandLine = '"node" "D:\npm tree\node_modules\.bin\\..\vite\bin\vite.js"'
Assert-Refused { Assert-PreviewPort } 'D:\npm tree'
Assert-Refused { Assert-PreviewPort } 'PID 77'
$script:commandLine = 'node .\node_modules\vite\bin\vite.js'
try { Assert-PreviewPort; throw 'expected a port error' } catch {
  if ($_.Exception.Message.Contains('nodejs') -or !$_.Exception.Message.Contains('PID 77')) { throw }
  if (!$_.Exception.Message.Contains('フォルダーを確認できません')) { throw }
  if (!$_.Exception.Message.Contains('Vite を終了')) { throw }
}
function Get-PreviewListeners { }
Assert-Refused { Assert-PreviewPort 77 } '1420'
function Get-PreviewFreeMiB { 4096 }
function Start-Process {
  $node = [pscustomobject]@{ Id = 77; HasExited = $false }
  $node | Add-Member ScriptMethod Kill { $script:killed = $true }
  $node | Add-Member ScriptMethod WaitForExit { $true }
  return $node
}
function Start-PreviewApp { throw 'app launched too early' }
function Wait-PreviewPage { throw 'no response' }
$script:killed = $false
Assert-Refused { Start-PreviewWindow $PWD 'unused.exe' 1024 } 'no response'
if (!$script:killed) { throw 'Vite survived failure' }
function Wait-PreviewPage { }
function Start-PreviewApp {
  $app = [pscustomobject]@{ Id = 78; ExitCode = $script:exitCode }
  $app | Add-Member ScriptMethod WaitForExit { $true }
  return $app
}
foreach ($script:exitCode in @(0, 12)) {
  $script:killed = $false
  if ($script:exitCode) {
    Assert-Refused { Start-PreviewWindow $PWD 'unused.exe' 1024 } '12'
  } else {
    Start-PreviewWindow $PWD 'unused.exe' 1024
  }
  if (!$script:killed) { throw 'Vite survived app exit' }
}
function git {
  $global:LASTEXITCODE = if ($args -contains 'diff') { $script:changed } else { 0 }
  if ($args -contains 'status' -and $script:extra) { '?? src-tauri/src/new.rs' }
}
$script:changed = 0
$commit = 'a' * 40
Assert-PreviewSource $PWD $commit
$script:changed = 1
Assert-Refused { Assert-PreviewSource $PWD $commit } 'src-tauri'
$script:changed = 0
$script:extra = $true
Assert-Refused { Assert-PreviewSource $PWD $commit } 'src-tauri'
foreach ($file in @('scripts/dev-preview.ps1','tests/check-embedded-ui.ps1','scripts/test-profile.ps1')) {
  [void][scriptblock]::Create([IO.File]::ReadAllText((Resolve-Path $file)))
}
"""
    subprocess.run([shutil.which("powershell.exe"), "-NoProfile", "-NonInteractive", "-Command", program],
                   cwd=ROOT, check=True, timeout=30)
