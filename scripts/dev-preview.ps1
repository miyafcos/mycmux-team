# Windows PowerShell 5.1. Only -Build invokes Cargo.
[CmdletBinding()]
param(
  [Parameter(Position=0)]
  [string]$Worktree,
  [switch]$Build
)

function Get-PreviewFreeMiB {
  [int][math]::Floor((Get-CimInstance Win32_OperatingSystem -Property FreePhysicalMemory).FreePhysicalMemory / 1024)
}

function Assert-PreviewMemory([int]$Free, [int]$Minimum) {
  if ($Free -lt $Minimum) {
    throw "空きメモリは $Free MiB です。$Minimum MiB 以上空けてからやり直してください。"
  }
}

function Get-PreviewMinimum([int]$Before, [int]$Lowest) {
  # Keep at least 1 GiB free after the measured peak.
  1024 + [math]::Max(0, $Before - $Lowest)
}

function Get-PreviewListeners {
  Get-NetTCPConnection -State Listen -ErrorAction Stop |
    Where-Object LocalPort -eq 1420 | Select-Object -ExpandProperty OwningProcess -Unique
}

function Assert-PreviewPort([int]$Owner = 0) {
  $listeners = @(Get-PreviewListeners)
  foreach ($id in $listeners) {
    if ($Owner -and $id -eq $Owner) { continue }
    $info = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    $folder = 'フォルダーを確認できません'
    if ($info.CommandLine -match '(?:^|\s)(?:"([A-Za-z]:[\\/][^"\r\n]*?)|([A-Za-z]:[\\/][^\s"]*?))[\\/]node_modules[\\/]') {
      $folder = if ($Matches[1]) { $Matches[1] } else { $Matches[2] }
    } elseif ($info.ExecutablePath -and (Split-Path -Leaf $info.ExecutablePath) -ne 'node.exe') {
      $folder = Split-Path -Parent $info.ExecutablePath
    }
    throw "1420 番は使用中です（PID $id、$folder）。自分で起動した Vite なら、この PID の Vite を終了してからやり直してください。"
  }
  if ($Owner -and !$listeners.Count) { throw '1420 番で画面を開けません。Vite を確認してください。' }
}

function Wait-PreviewPage($Node) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while (!$Node.HasExited -and $timer.Elapsed.TotalSeconds -lt 15) {
    $request = [Net.HttpWebRequest]::Create('http://localhost:1420/')
    $request.Proxy = $null
    $request.AllowAutoRedirect = $false
    $request.Timeout = 1000
    $request.ReadWriteTimeout = 1000
    try {
      $response = $request.GetResponse()
      try {
        $reader = [IO.StreamReader]::new($response.GetResponseStream())
        $html = $reader.ReadToEnd()
        if ($response.StatusCode -eq 200 -and $html.Contains('/@vite/client') -and $html.Contains('/src/main.tsx')) {
          Assert-PreviewPort $Node.Id
          if (!$Node.HasExited) { return }
        }
      } finally { $response.Dispose() }
    } catch [Net.WebException] {
      if ($_.Exception.Response) { $_.Exception.Response.Dispose() }
    } catch [IO.IOException] { }
    Start-Sleep -Milliseconds 200
  }
  throw 'Vite が応答しません。作業ツリーと依存ファイルを確認してください。'
}

function Assert-PreviewSource($Tree, $Commit) {
  $message = 'src-tauri が異なるため exe を作り直す必要があります。変更を確定して -Build を実行してください。'
  if (!$Commit -or $Commit -notmatch '^[0-9a-f]{40}$') { throw $message }
  try {
    git -C $Tree diff --quiet --no-ext-diff $Commit -- src-tauri 2>$null
    if ($LASTEXITCODE -ne 0) { throw $message }
    $status = git -C $Tree status --porcelain --untracked-files=normal -- src-tauri
    if ($LASTEXITCODE -ne 0 -or $status -match '^\?\?') { throw $message }
  } catch { throw $message }
}

function Build-PreviewExe($Tree, $Target, $Exe, $Stamp) {
  $commit = git -C $Tree log -1 --format=%H
  Assert-PreviewSource $Tree $commit
  $free = Get-PreviewFreeMiB
  Assert-PreviewMemory $free 8192
  $oldTarget = $env:CARGO_TARGET_DIR
  try {
    $env:CARGO_TARGET_DIR = $Target
    [void][IO.Directory]::CreateDirectory($Target)
    [IO.File]::WriteAllText($Stamp, 'building')
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $lowest = $free
    $buildProcess = Start-Process -FilePath 'cargo.exe' -ArgumentList 'build --locked --bin mycmux' -WorkingDirectory (Join-Path $Tree 'src-tauri') -NoNewWindow -PassThru
    [void]$buildProcess.Handle
    while (!$buildProcess.WaitForExit(1000)) {
      $lowest = [math]::Min($lowest, (Get-PreviewFreeMiB))
    }
    $timer.Stop()
    if ($buildProcess.ExitCode -ne 0 -or !(Test-Path -LiteralPath $Exe -PathType Leaf)) {
      throw '開発用のビルドに失敗しました。Cargo の表示を確認してください。'
    }
    $bytes = (Get-ChildItem -LiteralPath $Target -File -Recurse | Measure-Object Length -Sum).Sum
    Write-Host "Build $commit / $([int]$timer.Elapsed.TotalSeconds) s / free $free MiB, minimum $lowest MiB / target $bytes bytes"
    Assert-PreviewSource $Tree $commit
    [IO.File]::WriteAllText($Stamp, $commit)
  } finally {
    $env:CARGO_TARGET_DIR = $oldTarget
  }
}

function Start-PreviewApp($Exe) {
  $previous = $env:MYCMUX_TEST_REAL_GEMINI
  try {
    $env:MYCMUX_TEST_REAL_GEMINI = $null
    & "$PSScriptRoot\test-profile.ps1" -Name dev-preview -Keep -ExePath $Exe -PassThru
  } finally {
    $env:MYCMUX_TEST_REAL_GEMINI = $previous
  }
}

function Start-PreviewWindow($Tree, $Exe, [int]$Minimum) {
  $free = Get-PreviewFreeMiB
  Assert-PreviewMemory $free $Minimum
  Assert-PreviewPort
  $vite = Join-Path $Tree 'node_modules\vite\bin\vite.js'
  $oldHost = $env:TAURI_DEV_HOST
  try {
    $env:TAURI_DEV_HOST = $null
    $arguments = @(('"' + $vite + '"'), '--host', 'localhost', '--port', '1420', '--strictPort')
    $node = Start-Process -FilePath 'node.exe' -ArgumentList $arguments -WorkingDirectory $Tree -WindowStyle Hidden -PassThru
  } finally {
    $env:TAURI_DEV_HOST = $oldHost
  }
  try {
    Wait-PreviewPage $node
    $lowest = [math]::Min($free, (Get-PreviewFreeMiB))
    $app = Start-PreviewApp $Exe
    [void]$app.Handle
    Write-Host "Vite PID $($node.Id) / mycmux PID $($app.Id)"
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while (!$app.WaitForExit(500)) {
      if ($timer.Elapsed.TotalSeconds -ge 15) {
        $app.WaitForExit()
        break
      }
      $lowest = [math]::Min($lowest, (Get-PreviewFreeMiB))
    }
    if ($app.ExitCode -ne 0) { throw "開発用の mycmux が終了しました（$($app.ExitCode)）。" }
    Write-Host "Startup free $free MiB, minimum $lowest MiB"
    if ($timer.Elapsed.TotalSeconds -ge 15) { Get-PreviewMinimum $free $lowest }
  } finally {
    if (!$node.HasExited) {
      $node.Kill()
      [void]$node.WaitForExit(5000)
    }
  }
}

if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
$mutex = [Threading.Mutex]::new($false, 'Local\mycmux-dev-preview')
$locked = $false
try {
  if ($env:OS -ne 'Windows_NT') { throw '開発用の起動は Windows 専用です。' }
  if (!$Worktree) { $Worktree = Split-Path -Parent $PSScriptRoot }
  $tree = (Resolve-Path -LiteralPath $Worktree).ProviderPath
  try { $locked = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $locked = $true }
  if (!$locked) {
    Assert-PreviewPort
    throw '開発用の起動は 1 つまでです。先に開いた画面を閉じてください。'
  }
  $target = Join-Path $env:LOCALAPPDATA 'mycmux-dev-preview\target'
  $exe = Join-Path $target 'debug\mycmux.exe'
  $stamp = Join-Path $target 'preview.commit'
  $sample = Join-Path $target 'startup-mib.txt'
  if ($Build) {
    Build-PreviewExe $tree $target $exe $stamp
    return
  }
  if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $stamp -PathType Leaf)) {
    throw '開発用の exe がありません。先に -Build を実行してください。'
  }
  Assert-PreviewSource $tree ([IO.File]::ReadAllText($stamp))
  if (!(Test-Path -LiteralPath (Join-Path $tree 'node_modules\vite\bin\vite.js') -PathType Leaf)) {
    throw 'Vite がありません。依存ファイルを用意した作業ツリーを指定してください。'
  }
  $first = !(Test-Path -LiteralPath $sample -PathType Leaf)
  $minimum = if ($first) { 8192 } else { [int][IO.File]::ReadAllText($sample) }
  $measured = Start-PreviewWindow $tree $exe ([math]::Max(1024, $minimum))
  if ($first -and $measured) {
    [IO.File]::WriteAllText($sample, [string]$measured)
    Write-Host "Minimum free memory: $measured MiB"
  }
} catch {
  [Console]::Error.WriteLine(($_.Exception.Message -replace '[\r\n]+', ' '))
  exit 1
} finally {
  if ($locked) { $mutex.ReleaseMutex() }
  $mutex.Dispose()
}
