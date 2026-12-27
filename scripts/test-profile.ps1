# Windows-only isolated WebView2 profile launcher. It is not part of the macOS
# CI/release path; macOS profile isolation remains outside this release lot.
<#
.SYNOPSIS
  Launches the built mycmux as an isolated test machine, alongside the real one.

.DESCRIPTION
  The test machine starts empty. It does NOT inherit the live workspace layout,
  because that layout carries agent session ids: copying it made the test build
  resume the real Claude and Codex conversations and take them over mid-flight.

  Every launch starts from a known state: the previous run's layout and runtime
  files are renamed aside rather than reused. Pass -Keep to carry them over.

  Pass -CloneData to seed it from the live layout anyway; the agent session ids
  are stripped on the way in, so panes still start as new sessions.

  Use a fresh -TrialRecord with -ExePath to record a candidate on clean exit.
  For release verification, supply the same record, the packaged executable,
  -VerifyRelease and -EmbeddedUiCheck. Use -EvidencePath for a specific new PNG.
  By default the probe saves it alongside the trial record.
  The launcher archives older inactive test data on the local D drive.
  CLI logins under the home directory may still be shared with the live app.
  The app refuses account switching and shared hook changes in a test profile.
#>
[CmdletBinding()]
param(
  [ValidatePattern('^[A-Za-z0-9_-]{1,64}$')]
  [string]$Name = 'test',
  # Seed the layout from the live machine, minus everything that would resume a
  # real conversation. Off by default: an empty machine is the safe one.
  [switch]$CloneData,
  # Seed the AI log so the usage tab has something to show (it is large).
  [switch]$CloneAiLog,
  # Carry the previous test run's layout over instead of starting fresh.
  [switch]$Keep,
  # The build to run, when it is not the one in this repository's own target.
  # Two sessions releasing from one repository have to build somewhere other
  # than target/release or they overwrite each other's binaries, and a test
  # machine still has to be launched through this script: it is what strips
  # the agent session handles and points the app at an isolated profile.
  [string]$ExePath,
  # A fresh receipt for a supervised trial. Wait for the app to exit normally.
  [ValidateNotNullOrEmpty()]
  [string]$TrialRecord,
  # Compare the shipment to the receipt and run the Windows embedded UI probe.
  [switch]$VerifyRelease,
  [ValidateNotNullOrEmpty()]
  [string]$EmbeddedUiCheck,
  [ValidateNotNullOrEmpty()]
  [string]$EvidencePath,
  # A cold performance run gets a disposable WebView cache of its own.
  [switch]$ColdWebView,
  # Let a supervising script wait for just the process it started.
  [switch]$PassThru,
  # Internal entry point for the detached cleanup process.
  [Parameter(DontShow = $true)]
  [ValidateRange(1, 2147483647)]
  [int]$AfterExit
)

$ErrorActionPreference = 'Stop'

function Test-ProfileRunning([string]$ProfileName) {
  # Match the case folding and scope of the Windows single-instance guard. Its name starts with the last two parts of the app identifier.
  $app = 'com.miyazaki.mycmux'.Substring(4).Replace('.', '-')
  $key = "Local\${app}-single-instance-profile-$($ProfileName.ToLowerInvariant())"
  $instance = $null
  if (-not [Threading.Mutex]::TryOpenExisting($key, [ref]$instance)) { return $false }
  $instance.Dispose()
  return $true
}

function Initialize-TestFolder([string]$Folder, [string]$Owner = '') {
  # Never adopt old profiles, including the pre-existing WebView backups.
  if (Test-Path -LiteralPath $Folder) {
    if ([IO.File]::GetAttributes($Folder) -band [IO.FileAttributes]::ReparsePoint) {
      throw 'Choose a profile without linked folders.'
    }
  } else {
    [IO.Directory]::CreateDirectory($Folder) | Out-Null
    [IO.File]::WriteAllText((Join-Path $Folder '.mycmux-test-v1'), $Owner)
  }
}

function Get-TestFolderBytes([IO.DirectoryInfo]$Directory) {
  $size = 0L
  foreach ($item in $Directory.EnumerateFileSystemInfos()) {
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile entry' }
    if ($item -is [IO.DirectoryInfo]) { $size += Get-TestFolderBytes $item }
    else { $size += $item.Length }
  }
  return $size
}

function New-TestArchive([string]$Root) {
  # WebView state must not inherit a shared drive's read permissions.
  $path = Join-Path $Root ("mycmux-test-" + [guid]::NewGuid().ToString('N'))
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent().User, 'FullControl',
    'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  [IO.Directory]::CreateDirectory($path) | Out-Null
  Set-Acl -LiteralPath $path -AclObject $acl
  return $path
}

function Move-TestFolder($Entry, [string]$Target) {
  # Cross-volume moves can stop midway. Leave the marker until every child has moved.
  $folder = [IO.Directory]::CreateDirectory($Target)
  if ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked archive target' }
  foreach ($item in $Entry.Directory.GetFileSystemInfos()) {
    if ($item.FullName -eq $Entry.Marker) { continue }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile entry' }
    $dest = Join-Path $Target $item.Name
    if ($item -is [IO.DirectoryInfo]) {
      [Microsoft.VisualBasic.FileIO.FileSystem]::MoveDirectory($item.FullName, $dest, $false)
    } else {
      [Microsoft.VisualBasic.FileIO.FileSystem]::MoveFile($item.FullName, $dest, $false)
    }
  }
  [Microsoft.VisualBasic.FileIO.FileSystem]::MoveDirectory($Entry.Directory.FullName, $Target, $false)
}

function Move-OldTestProfiles($Roaming, $Local, $ArchiveRoot, $Current) {
  $blocked = @{}
  $folders = foreach ($spec in @(
    @{ Root = "$Roaming\profiles"; Prefix = ''; Kind = 'settings' }
    @{ Root = "$Local\profiles"; Prefix = ''; Kind = 'web-panes' }
    @{ Root = $Local; Prefix = 'EBWebView-'; Kind = 'webview' }
  )) {
    if (-not [IO.Directory]::Exists($spec.Root)) { continue }
    if ([IO.File]::GetAttributes($spec.Root) -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile root' }
    foreach ($dir in Get-ChildItem -LiteralPath $spec.Root -Directory -Force -Filter "$($spec.Prefix)*") {
      if (-not $dir.Name.StartsWith($spec.Prefix, [StringComparison]::OrdinalIgnoreCase)) { continue }
      $profileName = $dir.Name.Substring($spec.Prefix.Length)
      # Cold caches are independent runs, even when the shared layout has the same name.
      $cold = $spec.Kind -eq 'webview' -and $profileName -match '^[A-Za-z0-9_-]{1,64}-cold-[a-f0-9]{32}$'
      if ($profileName -eq $Current -or (-not $cold -and $profileName -notmatch '^[A-Za-z0-9_-]{1,64}$')) { continue }
      $marker = Join-Path $dir.FullName '.mycmux-test-v1'
      if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
          -not [IO.File]::Exists($marker) -or
          ([IO.File]::GetAttributes($marker) -band [IO.FileAttributes]::ReparsePoint)) {
        $blocked[$profileName] = $true
        continue
      }
      try {
        $ownerId = [IO.File]::ReadAllText($marker)
        $started = [IO.File]::GetLastWriteTimeUtc($marker)
      } catch {
        $blocked[$profileName] = $true
        Write-Warning "Could not read the marker for $profileName. Leaving this profile in place."
        continue
      }
      [pscustomobject]@{
        Profile = $profileName; Directory = $dir; Kind = $spec.Kind; Marker = $marker
        Started = $started; Owner = $ownerId
      }
    }
  }
  $inactive = foreach ($group in $folders | Group-Object Profile) {
    if ($blocked[$group.Name] -or (Test-ProfileRunning $group.Name)) { continue }
    # A process may still be starting and not have its mutex yet.
    if ($group.Group | Where-Object { $_.Owner -match '^\d+$' -and (Get-Process -Id $_.Owner -ErrorAction SilentlyContinue) }) { continue }
    $last = $group.Group | Sort-Object Started -Descending | Select-Object -First 1
    [pscustomobject]@{ Started = $last.Started; Folders = $group.Group; Profile = $group.Name }
  }

  $eligible = $moved = 0
  $bytes = $movedBytes = 0L
  $archive = $null
  foreach ($candidate in $inactive | Sort-Object Started, Profile -Descending | Select-Object -Skip 3) {
    if (Test-ProfileRunning $candidate.Profile) { continue }
    try {
      $sizes = @($candidate.Folders | ForEach-Object { Get-TestFolderBytes $_.Directory })
      if ((Test-ProfileRunning $candidate.Profile) -or ($candidate.Folders | Where-Object {
        [IO.File]::GetLastWriteTimeUtc($_.Marker) -ne $_.Started
      })) { continue }
      $eligible += $candidate.Folders.Count
      $bytes += ($sizes | Measure-Object -Sum).Sum
      if (-not [IO.Directory]::Exists($ArchiveRoot)) { continue }

      Add-Type -AssemblyName Microsoft.VisualBasic
      $record = Join-Path $Local "test-archive-$($candidate.Profile).txt"
      if ([IO.File]::Exists($record)) {
        $destination = [IO.File]::ReadAllText($record)
        $leaf = [IO.Path]::GetFileName($destination)
        if ($leaf -notmatch '^mycmux-test-[a-f0-9]{32}$' -or $destination -ne (Join-Path $ArchiveRoot $leaf) -or
            -not [IO.Directory]::Exists($destination) -or
            ([IO.File]::GetAttributes($destination) -band [IO.FileAttributes]::ReparsePoint)) {
          throw 'Original archive unavailable'
        }
      } else {
        if (-not $archive) { $archive = New-TestArchive $ArchiveRoot }
        $destination = $archive
        [IO.Directory]::CreateDirectory($Local) | Out-Null
        $stream = [IO.File]::Open($record, 'CreateNew', 'Write')
        try {
          $pathBytes = [Text.Encoding]::UTF8.GetBytes($destination)
          $stream.Write($pathBytes, 0, $pathBytes.Length)
        } finally { $stream.Dispose() }
      }
      Write-Host "Profile archive: $destination"
      $i = 0
      foreach ($entry in $candidate.Folders) {
        $target = Join-Path $destination "$($entry.Kind)-$($entry.Profile)"
        Move-TestFolder $entry $target
        $moved++
        $movedBytes += $sizes[$i]
        $i++
      }
    } catch {
      Write-Warning "Could not finish archiving $($candidate.Profile). Check the profile and archive before retrying."
    }
  }
  $summary = "Test folders: eligible=$eligible bytes=$bytes moved=$moved movedBytes=$movedBytes"
  Write-Host $summary
  # A detached run has no console once the launching shell is gone.
  $log = Join-Path $Local 'test-profile-cleanup.log'
  if ([IO.Directory]::Exists($Local) -and
      (-not [IO.File]::Exists($log) -or -not ([IO.File]::GetAttributes($log) -band [IO.FileAttributes]::ReparsePoint))) {
    [IO.File]::AppendAllText($log, "$([datetime]::UtcNow.ToString('o')) $summary" + [Environment]::NewLine)
  }
}

function Get-TestArchiveRoot {
  if ([IO.DriveInfo]::new('D:\').DriveType -eq 'Fixed') { return 'D:\' }
  return ''
}

function Complete-TestProfileRun($Roaming, $Local, [int]$ProcessId) {
  # A short-lived process may have exited before this shell started.
  if ($ProcessId) { Wait-Process -Id $ProcessId -ErrorAction SilentlyContinue }
  # Two windows can close together. Only one process may resume an archive at a time.
  $mutex = [Threading.Mutex]::new($false, 'Local\mycmux-test-profile-cleanup')
  $locked = $false
  try {
    try { $locked = $mutex.WaitOne() } catch [Threading.AbandonedMutexException] { $locked = $true }
    Move-OldTestProfiles $Roaming $Local (Get-TestArchiveRoot) ''
  } finally {
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}

$appDataRoot = Join-Path $env:APPDATA 'com.miyazaki.mycmux'
$localRoot = Join-Path $env:LOCALAPPDATA 'com.miyazaki.mycmux'
$onSystemDrive = $appDataRoot -like 'C:\*' -and $localRoot -like 'C:\*'
if ($AfterExit) {
  if ($PSBoundParameters.Count -ne 1) { throw 'Cleanup cannot be combined with a launch.' }
  if ($onSystemDrive) {
    Complete-TestProfileRun $appDataRoot $localRoot $AfterExit
  }
  return
}

if (($TrialRecord -or $VerifyRelease) -and -not $ExePath) {
  throw 'Specify the distribution executable with -ExePath.'
}
if (($EmbeddedUiCheck -or $EvidencePath) -and -not $VerifyRelease) { throw 'Specify -VerifyRelease for the embedded UI check.' }
if ($TrialRecord) {
  $TrialRecord = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($TrialRecord)
  if (-not $VerifyRelease -and (Test-Path -LiteralPath $TrialRecord)) {
    throw 'Use a new trial record for each candidate.'
  }
}
$repoRoot = Split-Path -Parent $PSScriptRoot
$exePath = if ($ExePath) { $ExePath } else { Join-Path $repoRoot 'src-tauri\target\release\mycmux.exe' }
if (-not (Test-Path -LiteralPath $exePath -PathType Leaf)) {
  throw "Release executable was not found: $exePath. Run npm run tauri build first."
}
$exePath = (Resolve-Path -LiteralPath $exePath).ProviderPath
Write-Host "test machine exe: $exePath"

if ($VerifyRelease) {
  if (-not $TrialRecord -or -not $EmbeddedUiCheck) {
    throw 'Release verification requires -TrialRecord and -EmbeddedUiCheck.'
  }
  $expected = [IO.File]::ReadAllText($TrialRecord).Trim()
  $guard = [IO.File]::OpenRead($exePath)
  try {
    $actual = (Get-FileHash -Algorithm SHA256 -InputStream $guard).Hash
    if ($actual -ne $expected) { throw 'The distribution executable differs from the trial.' }
    if (-not (Test-Path -LiteralPath $EmbeddedUiCheck -PathType Leaf)) {
      throw "The embedded UI check was not found: $EmbeddedUiCheck"
    }
    $probe = (Resolve-Path -LiteralPath $EmbeddedUiCheck).ProviderPath
    $probeArgs = @('-ExePath', $exePath)
    $parameters = (Get-Command -Name $probe -CommandType ExternalScript).Parameters
    if ($EvidencePath) {
      $probeArgs += @('-EvidencePath', $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EvidencePath))
    } elseif ($parameters -and $parameters.ContainsKey('EvidencePath')) {
      $probeArgs += @('-EvidencePath', "$TrialRecord.$([guid]::NewGuid().ToString('N')).png")
    }
    & powershell.exe -NoProfile -NonInteractive -File $probe @probeArgs
    if ($LASTEXITCODE -ne 0) { throw 'The embedded UI check failed.' }
    Write-Host "Verified distribution SHA-256: $actual"
  } finally {
    $guard.Dispose()
  }
  return
}

$profileDataDir = Join-Path $appDataRoot (Join-Path 'profiles' $Name)
$runtimeDir = Join-Path $HOME ".mycmux-$Name"
$webviewFolder = Join-Path $env:LOCALAPPDATA "com.miyazaki.mycmux\EBWebView-$Name"
if ($ColdWebView) { $webviewFolder += "-cold-" + [guid]::NewGuid().ToString('N') }
$testFolders = @($profileDataDir, "$localRoot\profiles\$Name", $webviewFolder) | Select-Object -Unique
if (Test-ProfileRunning $Name) { throw 'This test profile is already running. Choose another name.' }
$archiveRecord = Join-Path $localRoot "test-archive-$Name.txt"
if ([IO.File]::Exists($archiveRecord)) {
  $savedAt = [IO.File]::ReadAllText($archiveRecord)
  if ($Keep -or ($testFolders | Where-Object { [IO.Directory]::Exists($_) })) {
    throw "Profile $Name was archived or partly moved to $savedAt. Restore the profile and set aside $archiveRecord before continuing."
  }
  [IO.File]::Move($archiveRecord, "$archiveRecord.$([guid]::NewGuid().ToString('N'))")
}
# Another run can close during setup, before the child owns its mutex.
foreach ($folder in $testFolders) { Initialize-TestFolder $folder $PID }
New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

$profileData = Join-Path $profileDataDir 'data.json'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

# A test machine is only worth trusting if it starts from a known state, so the
# previous run's layout is set aside on every launch. Nothing is deleted: the old
# state is renamed, and -Keep skips this entirely.
if (-not $Keep -and (Test-Path -LiteralPath $profileData -PathType Leaf)) {
  $backup = Join-Path $profileDataDir "data.json.bak-$stamp"
  Move-Item -LiteralPath $profileData -Destination $backup
  Write-Host "Set aside the previous test layout: $backup"
}

# The runtime dir carries all mutable profile state. Keeping it is how a
# "fresh" machine quietly reattaches to something it should not know about.
# `bin` is intentionally absent: it contains immutable launcher assets.
# `remote.port`/`remote-token` are retired (the built-in phone server was
# removed in 2026-09) but stay on the list so an older profile's leftovers
# still get swept.
$runtimeMutableState = @(
  'pane-sessions', 'sessions', 'mycmux.port', 'mycmux.token', 'remote.port', 'remote-token',
  'savepoint.json', 'savepoints',
  'ailog.db', 'ailog.db-wal', 'ailog.db-shm'
)
if (-not $Keep) {
  foreach ($stale in $runtimeMutableState) {
    $stalePath = Join-Path $runtimeDir $stale
    if (Test-Path -LiteralPath $stalePath) {
      Move-Item -LiteralPath $stalePath -Destination (Join-Path $runtimeDir "$stale.bak-$stamp")
      Write-Host "Set aside stale runtime state: $stale"
    }
  }
}

if ($CloneData) {
  $sourceData = Join-Path $appDataRoot 'data.json'
  if (Test-Path -LiteralPath $sourceData -PathType Leaf) {
    $live = Get-Content -LiteralPath $sourceData -Raw -Encoding UTF8 | ConvertFrom-Json
    # Drop every handle that could reattach the test machine to a live agent
    # conversation. Panes keep their shape and start fresh.
    $stripped = 0
    foreach ($workspace in @($live.workspaces)) {
      foreach ($pane in @($workspace.panes)) {
        foreach ($record in @($pane) + @($pane.tabs)) {
          foreach ($key in @('agent_session_id', 'claude_session_id', 'agent_kind', 'suppressed_agent_sessions', 'launch_env', 'terminal_snapshot')) {
            if ($null -ne $record.PSObject.Properties[$key]) {
              $record.PSObject.Properties.Remove($key)
              $stripped++
            }
          }
        }
      }
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText($profileData, ($live | ConvertTo-Json -Depth 100), $utf8NoBom)
    Write-Host "Seeded the layout from the live machine, stripping $stripped agent-session handles"
  }
}

if ($CloneAiLog) {
  $sourceAiLog = Join-Path $HOME '.mycmux\ailog.db'
  if (Test-Path -LiteralPath $sourceAiLog -PathType Leaf) {
    foreach ($suffix in @('', '-wal', '-shm')) {
      $source = "$sourceAiLog$suffix"
      if (Test-Path -LiteralPath $source -PathType Leaf) {
        Copy-Item -LiteralPath $source -Destination (Join-Path $runtimeDir "ailog.db$suffix") -Force
      }
    }
    $size = (Get-Item -LiteralPath (Join-Path $runtimeDir 'ailog.db')).Length
    Write-Host "Copied ailog.db ($size bytes)"
  }
}

if (-not (Test-Path -LiteralPath $profileData -PathType Leaf)) {
  Write-Host "Starting empty: no layout, no sessions, nothing shared with the live machine's window state."
}

# Start-Process hands this shell's environment to the app, and portable-pty then
# hands it to every pane. A test machine launched from an agent shell would run
# every pane under that shell's NO_COLOR/TERM, which reads as "the build lost all
# its colours". Drop those for the launch only, then put them back.
$launchScrubbed = @{}
# Not $name: PowerShell variable names are case-insensitive, so that would
# overwrite the $Name parameter and launch the wrong profile.
foreach ($envKey in @('NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE', 'TERM', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'COLORTERM')) {
  $item = Get-Item -LiteralPath "Env:$envKey" -ErrorAction SilentlyContinue
  if ($item) {
    $launchScrubbed[$envKey] = $item.Value
    Remove-Item -LiteralPath "Env:$envKey" -ErrorAction SilentlyContinue
  }
}
$hadWebviewFolder = Test-Path Env:\WEBVIEW2_USER_DATA_FOLDER
$previousWebviewFolder = $env:WEBVIEW2_USER_DATA_FOLDER
$env:WEBVIEW2_USER_DATA_FOLDER = $webviewFolder
$guard = $null
try {
  if ($TrialRecord) {
    $guard = [IO.File]::OpenRead($exePath)
    $trialHash = (Get-FileHash -Algorithm SHA256 -InputStream $guard).Hash
  }
  # A debug binary otherwise opens a second console beside the preview.
  $options = @{}
  if ($PassThru -and $Name -eq 'dev-preview') { $options.NoNewWindow = $true }
  $child = Start-Process -FilePath $exePath -ArgumentList @('--profile', $Name) -WorkingDirectory (Split-Path -Parent $exePath) -PassThru @options
} finally {
  if ($guard) { $guard.Dispose() }
  if ($hadWebviewFolder) { $env:WEBVIEW2_USER_DATA_FOLDER = $previousWebviewFolder }
  else { Remove-Item -LiteralPath 'Env:\WEBVIEW2_USER_DATA_FOLDER' -ErrorAction SilentlyContinue }
  foreach ($entry in $launchScrubbed.GetEnumerator()) {
    Set-Item -LiteralPath "Env:$($entry.Key)" -Value $entry.Value
  }
}
Write-Host "WebView2 profile: $webviewFolder"
if ($launchScrubbed.Count -gt 0) {
  Write-Host "Scrubbed from the launch environment: $($launchScrubbed.Keys -join ', ')"
}

$skipCleanup = $false
try {
  foreach ($folder in $testFolders) {
    $marker = Join-Path $folder '.mycmux-test-v1'
    if ([IO.File]::Exists($marker) -and -not ([IO.File]::GetAttributes($marker) -band [IO.FileAttributes]::ReparsePoint)) {
      [IO.File]::WriteAllText($marker, [string]$child.Id)
    }
  }
} catch {
  Write-Warning 'Could not update the test profile marker. Skipping cleanup.'
  $skipCleanup = $true
}
try {
  if ($TrialRecord) {
    $child.WaitForExit()
    if ($child.ExitCode -ne 0) { throw 'Trial failed. No receipt written.' }
    $receipt = [IO.File]::Open($TrialRecord, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write)
    try {
      $bytes = [Text.Encoding]::ASCII.GetBytes($trialHash)
      $receipt.Write($bytes, 0, $bytes.Length)
    } finally {
      $receipt.Dispose()
    }
    Write-Host "Trial SHA-256: $trialHash"
  }
} finally {
  try {
    if (-not $skipCleanup -and $onSystemDrive) {
      if ($TrialRecord) {
        Complete-TestProfileRun $appDataRoot $localRoot 0
      } else {
        # The caller needs the child immediately and may itself exit before the app.
        $watch = @('-NoProfile', '-NonInteractive', '-File', ('"' + $PSCommandPath + '"'), '-AfterExit', $child.Id)
        $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        Microsoft.PowerShell.Management\Start-Process -FilePath $shell -WindowStyle Hidden -ArgumentList $watch
      }
    }
  } catch {
    Write-Warning 'Could not inspect test profiles. Cleanup will be retried on the next launch.'
  }
}
if ($PassThru) { $child }
