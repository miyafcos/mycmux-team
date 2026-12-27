"""Exercise the Windows launcher with synthetic app data and a stand-in executable."""
import os
from pathlib import Path
import subprocess

import pytest

LAUNCHER = Path(__file__).resolve().parents[1] / "scripts" / "test-profile.ps1"
pytestmark = pytest.mark.skipif(os.name != "nt", reason="Windows profile launcher")


def run_ps(tmp_path, body):
    # An error stops the command before the last line. Without that line, a body that ends right after an expected error exits with 1.
    result = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
         "$ErrorActionPreference='Stop'\n$launcher=$env:TEST_LAUNCHER\n" + body + "\nexit 0"],
        cwd=tmp_path, capture_output=True, env=dict(os.environ, TEST_LAUNCHER=str(LAUNCHER)),
    )
    assert result.returncode == 0, (result.stdout, result.stderr)
    return result.stdout


def test_only_the_dev_preview_reuses_the_launch_console(tmp_path):
    (tmp_path / "sample.exe").write_bytes(b"sample")
    run_ps(tmp_path, r"""
$env:APPDATA = $env:LOCALAPPDATA = $PWD.Path
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
function Start-Process {
  param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru, [switch]$NoNewWindow)
  if (!$PassThru) { throw 'missing process handle' }
  return [pscustomobject]@{ Id = $PID; SharedConsole = $NoNewWindow.IsPresent }
}
$preview = & $launcher -Name dev-preview -Keep -ExePath .\sample.exe -PassThru
if (!$preview.SharedConsole) { throw 'extra debug console' }
$trial = & $launcher -Name example -Keep -ExePath .\sample.exe -PassThru
if ($trial.SharedConsole) { throw 'normal profile launch changed' }
""")


PROBE_PARAMS = ("param([Parameter(Mandatory)][string]$ExePath,"
                "[Parameter(Mandatory)][string]$EvidencePath)\n")


@pytest.mark.parametrize("explicit", [True, False])
def test_trial_records_the_exact_profile_executable_and_checks_embedding_once(tmp_path, explicit):
    exe = tmp_path / "sample build.exe"
    exe.write_bytes(b"sample")
    check = tmp_path / "embedded check.ps1"
    check.write_text(
        PROBE_PARAMS + "if ([IO.File]::ReadAllText($ExePath) -ne 'sample') { exit 2 }\n"
        "[IO.File]::WriteAllText($EvidencePath, 'capture')\n"
        "Add-Content -LiteralPath ./calls -Value checked\nexit 0\n", encoding="ascii",
    )
    run_ps(tmp_path, r"""
$env:APPDATA = $env:LOCALAPPDATA = $PWD.Path
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
function Start-Process {
  param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru)
  if (-not [IO.Directory]::Exists("$env:APPDATA\com.miyazaki.mycmux\profiles\example") -or
      -not [IO.Directory]::Exists("$HOME\.mycmux-example")) { throw 'missing isolated folders' }
  if ($FilePath -ne (Resolve-Path '.\sample build.exe').ProviderPath -or
      ($ArgumentList -join ' ') -ne '--profile example' -or
      $env:WEBVIEW2_USER_DATA_FOLDER -notlike '*\EBWebView-example') { throw 'wrong launch' }
  $child = [pscustomobject]@{ Id = $PID; ExitCode = 0 }
  $child | Add-Member ScriptMethod WaitForExit {}
  return $child
}
$argsForTrial = @{ Name='example'; ExePath='.\sample build.exe'; TrialRecord='.\trial.sha256' }
& $launcher @argsForTrial
if ((Get-Content .\trial.sha256 -Raw).Trim() -ne (Get-FileHash '.\sample build.exe').Hash) { throw 'wrong hash' }
& $launcher @argsForTrial -VerifyRelease -EmbeddedUiCheck '.\embedded check.ps1'""" +
           (" -EvidencePath '.\\window capture.png'" if explicit else ""))
    assert (tmp_path / "calls").read_text().splitlines() == ["checked"]
    capture, = tmp_path.glob("*.png")
    assert capture.read_text() == "capture"
    if explicit:
        assert capture.name == "window capture.png"


def test_running_trial_cannot_be_replaced_or_certified(tmp_path):
    (tmp_path / "app.exe").write_bytes(b"sample")
    run_ps(tmp_path, r"""
$env:APPDATA = $env:LOCALAPPDATA = $PWD.Path
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
$label = 'Test' + [guid]::NewGuid().ToString('N')
$layout = "$env:APPDATA\com.miyazaki.mycmux\profiles\$label\data.json"
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($layout)) | Out-Null
[IO.File]::WriteAllText($layout, 'original')
function Start-Process { throw 'unexpected launch' }
$app = 'com.miyazaki.mycmux'.Substring(4).Replace('.', '-')
$mutex = [Threading.Mutex]::new($false, "Local\${app}-single-instance-profile-$($label.ToLowerInvariant())")
try {
  & $launcher -Name $label -ExePath .\app.exe -TrialRecord .\trial.sha256
  throw 'did not reject duplicate'
} catch {
  if ($_.Exception.Message -notlike '*already running*') { throw }
} finally {
  $mutex.Dispose()
}
if ([IO.File]::ReadAllText($layout) -ne 'original') { throw 'changed layout' }
""")
    assert not (tmp_path / "trial.sha256").exists()


@pytest.mark.parametrize("failure", ["changed", "missing", "rejected"])
def test_release_rejects_a_changed_exe_or_unverified_ui(tmp_path, failure):
    (tmp_path / "app.exe").write_bytes(b"sample")
    if failure != "missing":
        (tmp_path / "probe.ps1").write_text(PROBE_PARAMS + "Add-Content ./calls checked\nexit 1\n", encoding="ascii")
    reason = {
        "changed": "differs from the trial",
        "missing": "embedded UI check was not found",
        "rejected": "embedded UI check failed",
    }[failure]
    run_ps(tmp_path, f"$reason='{reason}'\n" + r"""
(Get-FileHash .\app.exe).Hash | Set-Content .\trial.sha256 -Encoding ASCII
""" + ("Set-Content .\\app.exe changed\n" if failure == "changed" else "") + r"""
try {
  & $launcher -ExePath .\app.exe -TrialRecord .\trial.sha256 -VerifyRelease -EmbeddedUiCheck .\probe.ps1 -EvidencePath .\window.png
} catch {
  if ($_.Exception.Message -notlike "*$reason*") { throw }
  exit 0
}
throw 'verification unexpectedly succeeded'
""")
    assert (tmp_path / "calls").exists() == (failure == "rejected")


LOAD_FUNCTIONS = r"""
$tokens = $null
$errors = $null
$ast = [Management.Automation.Language.Parser]::ParseFile($launcher, [ref]$tokens, [ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($item in $ast.FindAll({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst]}, $false)) {
  . ([scriptblock]::Create($item.Extent.Text))
}
$roaming = Join-Path $PWD 'roaming'
$local = Join-Path $PWD 'local'
$destination = Join-Path $PWD 'archive'
"""


@pytest.mark.parametrize("archive", [True, False])
def test_retention_excludes_active_profiles_and_never_adopts_old_folders(tmp_path, archive):
    create = "[IO.Directory]::CreateDirectory($destination) | Out-Null\n" if archive else ""
    result = run_ps(tmp_path, LOAD_FUNCTIONS + create + r"""
$prefix = [guid]::NewGuid().ToString('N')
$busy = $prefix + 'busy'
$app = 'com.miyazaki.mycmux'.Substring(4).Replace('.', '-')
$mutex = [Threading.Mutex]::new($false, "Local\${app}-single-instance-profile-$busy")
try {
  foreach ($suffix in 'legacy','mixed','preweb','busy','starting','old','one','two','three','launch') {
    $profile = $prefix + $suffix
    foreach ($folder in @("$roaming\profiles\$profile", "$local\profiles\$profile", "$local\EBWebView-$profile")) {
      if ($suffix -eq 'legacy' -or ($suffix -eq 'mixed' -and $folder.StartsWith($roaming)) -or
          ($suffix -eq 'preweb' -and $folder.StartsWith("$local\EBWebView-"))) {
        [IO.Directory]::CreateDirectory($folder) | Out-Null
      }
      Initialize-TestFolder $folder
      [IO.File]::WriteAllText("$folder\sample", 'abc')
      if ([IO.File]::Exists("$folder\.mycmux-test-v1")) {
        $age = @{busy=0; preweb=8; mixed=7; starting=6; old=5; one=4; two=3; three=2; launch=1}[$suffix]
        if ($suffix -eq 'starting') { [IO.File]::WriteAllText("$folder\.mycmux-test-v1", [string]$PID) }
        [IO.File]::SetLastWriteTimeUtc("$folder\.mycmux-test-v1", [datetime]::UtcNow.AddDays(-$age))
      }
    }
  }
  Move-OldTestProfiles $roaming $local $destination ($prefix + 'launch')
  foreach ($suffix in 'legacy','mixed','preweb','busy','starting','one','two','three','launch') {
    $profile = $prefix + $suffix
    foreach ($folder in @("$roaming\profiles\$profile", "$local\profiles\$profile", "$local\EBWebView-$profile")) {
      if (-not [IO.File]::Exists("$folder\sample")) { throw "unexpected move: $suffix" }
    }
  }
  $old = "$local\EBWebView-$($prefix)old"
  if (Test-Path -LiteralPath $destination) {
    if (Test-Path -LiteralPath $old) { throw 'old profile retained' }
    $moved = @(Get-ChildItem -LiteralPath $destination -Recurse -Filter sample)
    if ($moved.Count -ne 3) { throw 'wrong folder count' }
    foreach ($file in $moved) {
      if ([IO.File]::ReadAllText($file.FullName) -ne 'abc') { throw 'data changed' }
    }
  } elseif (-not [IO.File]::Exists("$old\sample")) { throw 'moved without archive' }
} finally {
  $mutex.Dispose()
}
""")
    assert (b"moved=3" if archive else b"moved=0") in result
    assert b"eligible=3 bytes=9" in result
    assert (b"movedBytes=9" if archive else b"movedBytes=0") in result


@pytest.mark.parametrize("archive", [True, False])
def test_exit_cleanup_counts_the_just_closed_profile_and_keeps_only_three(tmp_path, archive):
    create = "[IO.Directory]::CreateDirectory($destination) | Out-Null\n" if archive else ""
    result = run_ps(tmp_path, LOAD_FUNCTIONS + create + r"""
$script:running = $true
function Get-Process {
  param($Id, $ErrorAction)
  if ($script:running) { [pscustomobject]@{ Id = $Id } }
}
function Wait-Process {
  param($Id, $ErrorAction)
  if ($Id -ne 12345) { throw 'unexpected owner' }
  if (![IO.Directory]::Exists("$local\EBWebView-old")) { throw 'moved before exit' }
  $script:running = $false
}
function Get-TestArchiveRoot {
  if ($script:running) { throw 'checked drive before exit' }
  return $destination
}
$age = 5
foreach ($profile in 'old','second','third','dev-preview') {
  foreach ($folder in "$roaming\profiles\$profile", "$local\profiles\$profile", "$local\EBWebView-$profile") {
    Initialize-TestFolder $folder
    $marker = "$folder\.mycmux-test-v1"
    if ($profile -eq 'dev-preview') { [IO.File]::WriteAllText($marker, '12345') }
    [IO.File]::WriteAllText("$folder\sample", 'abc')
    [IO.File]::SetLastWriteTimeUtc($marker, [datetime]::UtcNow.AddDays(-$age))
  }
  $age--
}
Complete-TestProfileRun $roaming $local 12345
if ($script:running) { throw 'did not wait for exit' }
$archived = [IO.Directory]::Exists($destination)
if ([IO.Directory]::Exists("$local\EBWebView-old") -eq $archived) { throw 'wrong retention' }
foreach ($profile in 'second','third','dev-preview') {
  if (![IO.File]::Exists("$local\EBWebView-$profile\sample")) { throw 'lost recent profile' }
}
""")
    summary = "eligible=3 bytes=9 " + ("moved=3 movedBytes=9" if archive else "moved=0 movedBytes=0")
    assert summary.encode() in result
    assert summary in (tmp_path / "local" / "test-profile-cleanup.log").read_text(encoding="utf-8")


def test_async_launcher_and_direct_candidate_share_the_exit_cleanup():
    launcher = LAUNCHER.read_text(encoding="utf-8")
    assert "'-AfterExit', $child.Id" in launcher
    assert "Complete-TestProfileRun $appDataRoot $localRoot $AfterExit" in launcher
    rust = (LAUNCHER.parents[1] / "src-tauri/src/test_profile.rs").read_text(encoding="utf-8")
    assert 'include_str!("../../scripts/test-profile.ps1")' in rust
    assert "-AfterExit" in rust
    startup = (LAUNCHER.parents[1] / "src-tauri/src/lib.rs").read_text(encoding="utf-8")
    assert (startup.index("single_instance::acquire(test_profile::name())")
            < startup.index("test_profile::prepare_direct_trial(") < startup.index("tauri::Builder::default()"))


def test_perf_launchers_leave_webview_creation_to_the_profile_launcher(tmp_path):
    perf = LAUNCHER.parent / "perf"
    baseline = (perf / "run-baseline.mjs").read_text(encoding="utf-8")
    launch = baseline.split("async function launch(", 1)[1].split("async function closeTest(", 1)[0]
    assert "test-profile.ps1" in launch and "mkdirSync(" not in launch
    stage = (perf / "launch-stage3.ps1").read_text(encoding="utf-8")
    assert "EBWebView-" not in stage and "-ColdWebView:$Cold" in stage
    (tmp_path / "app.exe").write_bytes(b"sample")
    run_ps(tmp_path, r"""
$env:APPDATA = Join-Path $PWD 'roaming'
$env:LOCALAPPDATA = Join-Path $PWD 'local'
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
function Start-Process {
  param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru)
  if ([IO.File]::ReadAllText("$env:WEBVIEW2_USER_DATA_FOLDER\.mycmux-test-v1") -ne [string]$PID) {
    throw 'no owner during launch'
  }
  [pscustomobject]@{ Id = $PID }
}
& $launcher -Name baseline -ExePath .\app.exe
& $launcher -Name stage -ExePath .\app.exe -ColdWebView
$root = "$env:LOCALAPPDATA\com.miyazaki.mycmux"
$cold = Get-ChildItem -LiteralPath $root -Directory -Filter 'EBWebView-stage-cold-*'
if ($cold.Name -notmatch '^EBWebView-stage-cold-[a-f0-9]{32}$') { throw 'missing cold profile' }
foreach ($dir in "$root\EBWebView-baseline", $cold.FullName) {
  if ([IO.File]::ReadAllText("$dir\.mycmux-test-v1") -ne [string]$PID) { throw 'no process owner' }
}
""")


def test_cold_webviews_age_independently_even_for_the_same_long_name(tmp_path):
    run_ps(tmp_path, LOAD_FUNCTIONS + r"""
[IO.Directory]::CreateDirectory($destination) | Out-Null
$base = 'x' * 64
foreach ($age in 1..5) {
  $folder = "$local\EBWebView-$base-cold-$([guid]::NewGuid().ToString('N'))"
  Initialize-TestFolder $folder
  $marker = "$folder\.mycmux-test-v1"
  if ($age -eq 5) { [IO.File]::WriteAllText($marker, [string]$PID) }
  [IO.File]::SetLastWriteTimeUtc($marker, [datetime]::UtcNow.AddDays(-$age))
  if ($age -eq 4) { $old = $folder }
}
Move-OldTestProfiles $roaming $local $destination $base
if ([IO.Directory]::Exists($old) -or @(Get-ChildItem $local -Directory -Filter 'EBWebView-*').Count -ne 4) {
  throw 'cold cache retention counted the active process or grouped distinct runs'
}
""")


def test_keep_reports_the_archive_before_creating_empty_folders(tmp_path):
    (tmp_path / "app.exe").write_bytes(b"sample")
    run_ps(tmp_path, LOAD_FUNCTIONS + r"""
$env:APPDATA = $roaming
$env:LOCALAPPDATA = $local
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
$roaming = "$roaming\com.miyazaki.mycmux"
$local = "$local\com.miyazaki.mycmux"
[IO.Directory]::CreateDirectory($destination) | Out-Null
foreach ($age in 1..4) {
  $folder = "$local\EBWebView-sample$age"
  Initialize-TestFolder $folder
  [IO.File]::SetLastWriteTimeUtc("$folder\.mycmux-test-v1", [datetime]::UtcNow.AddDays(-$age))
}
Move-OldTestProfiles $roaming $local $destination ''
$archive = (Get-ChildItem -LiteralPath $destination -Directory | Select-Object -First 1).FullName
if (-not $archive) { throw 'nothing moved' }
function Start-Process { throw 'unexpected launch' }
try {
  & $launcher -Name sample4 -Keep -ExePath .\app.exe
  throw 'missing archive warning'
} catch {
  if (-not $_.Exception.Message.Contains($archive)) { throw }
}
if ([IO.Directory]::Exists($folder) -or [IO.Directory]::Exists("$roaming\profiles\sample4")) { throw 'recreated empty data' }
""")


def test_locked_file_keeps_the_marker_and_resumes_into_one_archive(tmp_path):
    run_ps(tmp_path, LOAD_FUNCTIONS + r"""
[IO.Directory]::CreateDirectory($destination) | Out-Null
foreach ($age in 1..4) {
  $folder = "$local\EBWebView-retry$age"
  Initialize-TestFolder $folder
  [IO.File]::SetLastWriteTimeUtc("$folder\.mycmux-test-v1", [datetime]::UtcNow.AddDays(-$age))
}
[IO.File]::WriteAllText("$folder\a", 'first')
[IO.File]::WriteAllText("$folder\z", 'second')
$locked = [IO.File]::Open("$folder\z", 'Open', 'ReadWrite', 'None')
try {
  Move-OldTestProfiles $roaming $local $destination ''
  if (-not [IO.File]::Exists("$folder\.mycmux-test-v1")) { throw 'lost retry marker' }
} finally { $locked.Dispose() }
Move-OldTestProfiles $roaming $local $destination ''
$archives = @(Get-ChildItem -LiteralPath $destination -Directory)
if ($archives.Count -ne 1 -or [IO.Directory]::Exists($folder)) { throw 'did not finish the same move' }
$target = "$($archives[0].FullName)\webview-retry4"
if ([IO.File]::ReadAllText("$target\a") -ne 'first' -or [IO.File]::ReadAllText("$target\z") -ne 'second') {
  throw 'incomplete archive'
}
""")


def test_busy_marker_cannot_lose_a_trial_receipt_or_child_process(tmp_path):
    (tmp_path / "app.exe").write_bytes(b"sample")
    run_ps(tmp_path, r"""
$env:APPDATA = Join-Path $PWD 'roaming'
$env:LOCALAPPDATA = Join-Path $PWD 'local'
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
function Start-Process {
  param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru)
  $global:busyMarker = [IO.File]::Open("$env:WEBVIEW2_USER_DATA_FOLDER\.mycmux-test-v1", 'Open', 'ReadWrite', 'None')
  $child = [pscustomobject]@{ Id = $PID; ExitCode = 0 }
  $child | Add-Member ScriptMethod WaitForExit {}
  return $child
}
try {
  $app = & $launcher -Name busy -ExePath .\app.exe -TrialRecord .\trial.sha256 -PassThru
  if ($app.Id -ne $PID) { throw 'lost child' }
  if ((Get-Content .\trial.sha256 -Raw).Trim() -ne (Get-FileHash .\app.exe).Hash) { throw 'lost receipt' }
} finally {
  if ($global:busyMarker) { $global:busyMarker.Dispose() }
}
""")
    source = LAUNCHER.read_text(encoding="utf-8")
    assert source.index("$receipt.Write(") < source.index("Complete-TestProfileRun $appDataRoot $localRoot 0")


def test_unreadable_marker_protects_its_whole_group(tmp_path):
    run_ps(tmp_path, LOAD_FUNCTIONS + r"""
[IO.Directory]::CreateDirectory($destination) | Out-Null
foreach ($age in 1..4) {
  $folder = "$local\EBWebView-locked$age"
  Initialize-TestFolder $folder
  [IO.File]::SetLastWriteTimeUtc("$folder\.mycmux-test-v1", [datetime]::UtcNow.AddDays(-$age))
}
$config = "$roaming\profiles\locked4"
Initialize-TestFolder $config
$locked = [IO.File]::Open("$config\.mycmux-test-v1", 'Open', 'ReadWrite', 'None')
try {
  Move-OldTestProfiles $roaming $local $destination ''
  if (-not [IO.Directory]::Exists($folder) -or @(Get-ChildItem $destination).Count) {
    throw 'moved a profile despite the locked marker'
  }
} finally { $locked.Dispose() }
""")


def test_tearout_copied_launcher_marks_profiles_without_losing_hidden_cdp(tmp_path):
    e2e = LAUNCHER.parents[1] / "tests" / "e2e"
    driver = (e2e / "tearout_i3.py").read_text(encoding="utf-8")
    assert 'shutil.copy2(ROOT / "scripts/test-profile.ps1", E2E / "test-profile.ps1")' in driver
    (tmp_path / "test-profile.ps1").write_bytes(LAUNCHER.read_bytes())
    (tmp_path / "launch_tm.ps1").write_bytes((e2e / "tearout_i3_launch.ps1").read_bytes())
    (tmp_path / "sample build.exe").write_bytes(b"sample")
    run_ps(tmp_path, r"""
$env:APPDATA = Join-Path $PWD 'roaming'
$env:LOCALAPPDATA = Join-Path $PWD 'local'
Set-Variable HOME -Value $PWD.Path -Force -Scope Local
$env:MYCMUX_TEST_SENTINEL = 'inherited'
function Start-Process {
  [CmdletBinding()]
  param($FilePath, $ArgumentList, $WorkingDirectory, [switch]$PassThru, [string]$WindowStyle)
  if ($WindowStyle -ne 'Hidden' -or -not $PassThru -or $env:MYCMUX_TEST_SENTINEL -or
      ($ArgumentList -join ' ') -ne '--profile tearout' -or
      $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS -ne '--remote-debugging-port=9011 --remote-allow-origins=*' -or
      $env:WEBVIEW2_USER_DATA_FOLDER -ne "$env:LOCALAPPDATA\com.miyazaki.mycmux\EBWebView-tearout") {
    throw 'wrong tearout launch'
  }
  [pscustomobject]@{ Id = $PID }
}
& .\launch_tm.ps1 -Name tearout -Exe '.\sample build.exe' -Port 9011
$localRoot = "$env:LOCALAPPDATA\com.miyazaki.mycmux"
foreach ($folder in "$env:APPDATA\com.miyazaki.mycmux\profiles\tearout",
                    "$localRoot\profiles\tearout", "$localRoot\EBWebView-tearout") {
  if ([IO.File]::ReadAllText("$folder\.mycmux-test-v1") -ne [string]$PID) { throw 'untracked tearout data' }
}
""")
