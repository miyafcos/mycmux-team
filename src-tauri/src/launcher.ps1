$ErrorActionPreference = "Continue"

# Take the one-shot line out of the process environment before any child runs.
$script:MycmuxTerminalCommand = $env:MYCMUX_LAUNCH_COMMAND
[Environment]::SetEnvironmentVariable("MYCMUX_LAUNCH_COMMAND", $null, "Process")

# Rust resolves the profile before the shell starts. Capture its child environment
# before any helper can run, then only put it back for the one Claude invocation.
$script:MycmuxProfile = $env:MYCMUX_LAUNCH_PROFILE
$script:MycmuxProfileRecord = $env:MYCMUX_LAUNCH_PROFILE_RECORD
$script:MycmuxClaudeFresh = $env:MYCMUX_LAUNCH_CLAUDE_FRESH
$script:MycmuxProfileEnv = @{}
foreach ($key in @('MYCMUX_LAUNCH_PROFILE', 'MYCMUX_LAUNCH_PROFILE_RECORD', 'MYCMUX_LAUNCH_CLAUDE_FRESH',
    'MYCMUX_LAUNCH_SUBAGENT_MODEL', 'MYCMUX_LAUNCH_COLLAB_CODEX_MODEL', 'MYCMUX_LAUNCH_COLLAB_AGY_MODEL',
    'MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL', 'MYCMUX_COLLAB_CODEX_MODEL', 'MYCMUX_COLLAB_AGY_MODEL')) {
  [Environment]::SetEnvironmentVariable($key, $null, 'Process')
}
foreach ($key in @('CODEX_COLLAB', 'AGY_COLLAB', 'GROK_COLLAB', 'MYCMUX_SUBAGENT_MODELS', 'MYCMUX_COLLAB', 'MYCMUX_COLLAB_CODEX_MODELS',
    'MYCMUX_COLLAB_CODEX_EFFORT', 'MYCMUX_COLLAB_AGY_MODELS', 'MYCMUX_COLLAB_AGY_EFFORT',
    'MYCMUX_COLLAB_GROK_MODELS', 'MYCMUX_COLLAB_GROK_EFFORT')) {
  $value = [Environment]::GetEnvironmentVariable($key, 'Process')
  if ($script:MycmuxProfile -and $value) { $script:MycmuxProfileEnv[$key] = $value }
  [Environment]::SetEnvironmentVariable($key, $null, 'Process')
}
$knownClaudeId = $env:MYCMUX_SESSION_ID -match '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
if ($knownClaudeId -and $env:MYCMUX_LAUNCH_TARGET -ceq 'claude-resume' -and
    -not $env:MYCMUX_HANDOFF -and -not $env:MYCMUX_RESUME) {
  $env:MYCMUX_RESUME = 'claude'
}

function Invoke-MycmuxTerminalShell {
  $__mycmuxTerminalLine = $script:MycmuxTerminalCommand
  $script:MycmuxTerminalCommand = $null
  [Environment]::SetEnvironmentVariable("MYCMUX_LAUNCH_TARGET", $null, "Process")
  if ($null -eq $__mycmuxTerminalLine -or $__mycmuxTerminalLine.Length -eq 0) { return }
  if ([string]::IsNullOrWhiteSpace($__mycmuxTerminalLine) -or $__mycmuxTerminalLine.Length -gt 4096 -or
      $__mycmuxTerminalLine -match '[\x00-\x1f\x7f-\x9f\u2028\u2029]') {
    Write-Warning "Terminal command must be one line of at most 4096 characters."
    $__mycmuxTerminalLine = $null
    return
  }
  try {
    # Dot-source the parsed line: quotes/operators remain shell syntax and
    # assignments and cwd changes belong to the interactive shell, not a child.
    . ([scriptblock]::Create($__mycmuxTerminalLine))
  } catch {
    Write-Warning "Terminal command failed."
  } finally {
    $__mycmuxTerminalLine = $null
  }
}

$global:MycmuxGrokExecutable = Get-Command grok -CommandType Application,ExternalScript -ErrorAction SilentlyContinue |
  Select-Object -First 1 -ExpandProperty Source

# agy's installer does not always reach PATH; mycmux's usage readout already looks here.
if ($env:LOCALAPPDATA -and -not (Get-Command agy -CommandType Application,ExternalScript -ErrorAction SilentlyContinue)) {
  $agyDirectory = Join-Path $env:LOCALAPPDATA "agy\bin"
  if (Test-Path -LiteralPath (Join-Path $agyDirectory "agy.exe")) { $env:PATH = "$env:PATH;$agyDirectory" }
}

# BEGIN CODEX RESTORE HOOKS
function global:Get-MycmuxHookCapability {
  param([Parameter(Mandatory = $true)][string]$Provider, [bool]$GrokPicker = $false)
  if ([string]::IsNullOrWhiteSpace($env:MYCMUX_PANE_SESSION_ID)) {
    return $null
  }
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME ".mycmux" }
  $clock = [Diagnostics.Stopwatch]::StartNew()
  # Share one deadline across connect, write and both replies, including partial reads.
  function Wait-MycmuxHookIO([System.Threading.Tasks.Task]$operation) {
    $remaining = [int]($deadline - $clock.ElapsedMilliseconds)
    if ($remaining -le 0 -or -not $operation.Wait($remaining)) { throw [TimeoutException]::new() }
  }
  for ($attempt = 0; $attempt -lt 2; $attempt++) {
    # The port file or terminal may not yet be ready at startup.
    $wait = 300 - $clock.ElapsedMilliseconds
    if ($attempt -eq 1 -and $wait -gt 0) { [Threading.Thread]::Sleep([int]$wait) }
    $deadline = [Math]::Min([long]1900, $clock.ElapsedMilliseconds + 900)
    $client = $null
    $reason = 'unavailable'
    try {
      $port = [int]([IO.File]::ReadAllText((Join-Path $runtimeDir "mycmux.port"))).Trim()
      $params = @{ terminal_session_id = $env:MYCMUX_PANE_SESSION_ID; provider = $Provider }
      if ($GrokPicker) { $params.grok_picker = $true }
      $request = @{
        token = ([IO.File]::ReadAllText((Join-Path $runtimeDir "mycmux.token"))).Trim()
        cmd = "launch.issue_hook_cap"
        confirm_delivery = $true
        args = $params
      } | ConvertTo-Json -Compress -Depth 4
      $client = [Net.Sockets.TcpClient]::new()
      Wait-MycmuxHookIO ($client.ConnectAsync("127.0.0.1", $port))
      $stream = $client.GetStream()
      $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false), 1024, $true)
      $writer.AutoFlush = $true
      $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $false, 1024, $true)
      Wait-MycmuxHookIO ($writer.WriteLineAsync($request))
      $line = $reader.ReadLineAsync()
      Wait-MycmuxHookIO $line
      $reason = 'invalid'
      $response = $line.Result | ConvertFrom-Json -ErrorAction Stop
      if ($response.error) { $reason = 'rejected'; continue }
      $capability = $response.result.hook_cap
      if ($capability -isnot [string] -or [string]::IsNullOrWhiteSpace($capability) -or $capability.Length -gt 512) {
        continue
      }
      if ($response.result.confirm_delivery -eq $true) {
        Wait-MycmuxHookIO ($writer.WriteLineAsync("received"))
        $line = $reader.ReadLineAsync()
        Wait-MycmuxHookIO $line
        $response = $line.Result | ConvertFrom-Json -ErrorAction Stop
        if ($response.error) { $reason = 'rejected'; continue }
        if ($response.result.ready -isnot [bool] -or -not $response.result.ready) { continue }
      }
      if ($clock.ElapsedMilliseconds -ge $deadline) { throw [TimeoutException]::new() }
      return $capability
    } catch [TimeoutException] {
      $reason = 'timeout'
    } catch {
      # A failed request must never prevent the command from starting.
    } finally {
      if ($null -ne $client) { $client.Dispose() }
    }
  }
  # The socket itself may be down. Only the app writes the diagnostic.
  if ($env:MYCMUX_RUNTIME_DIR) {
    try {
      $tab = $env:MYCMUX_TAB_ID
      $uuid = '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}'
      if ($tab -notmatch "^$uuid\z") {
        $tab = if ($env:MYCMUX_PANE_SESSION_ID -match "-($uuid)\z") { $Matches[1] } else { 'unknown' }
      }
      $dir = Join-Path $runtimeDir "hook-failures"
      [void][IO.Directory]::CreateDirectory($dir)
      $name = "$tab.$reason.$([guid]::NewGuid().ToString('N'))"
      [IO.File]::Open((Join-Path $dir $name), [IO.FileMode]::CreateNew).Dispose()
    } catch {}
  }
  return $null
}
# END CODEX RESTORE HOOKS

# cmd expands the variable once. Its contents are never parsed as percent
# substitutions, and the temporary command line is cleared before the shim runs.
function global:Invoke-MycmuxClaudeBatch {
  param([string]$Executable, [object[]]$AgentArgs)
  $words = foreach ($arg in @($Executable) + $AgentArgs) {
    $value = [string]$arg
    if ($value -match '[\r\n]') { throw 'A Windows batch argument must be on one line.' }
    $value = [regex]::Replace($value, '(\\*)"', '$1$1""')
    '"' + [regex]::Replace($value, '(\\+)$', '$1$1') + '"'
  }
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $env:ComSpec
  $start.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath
  $start.UseShellExecute = $false
  $start.Arguments = '/d /s /v:off /c set MYCMUX_CLAUDE_CMDLINE=&%MYCMUX_CLAUDE_CMDLINE%'
  $start.EnvironmentVariables['MYCMUX_CLAUDE_CMDLINE'] = $words -join ' '
  $process = [Diagnostics.Process]::Start($start)
  try {
    $process.WaitForExit()
    $global:LASTEXITCODE = $process.ExitCode
  } finally { $process.Dispose() }
}

# BEGIN CODEX RESTORE HOOKS
function global:Invoke-MycmuxAgentWithHook {
  param(
    [Parameter(Mandatory = $true)][string]$Provider,
    [Parameter(Mandatory = $true)][string]$Executable,
    [object[]]$AgentArgs
  )
  $previous = [Environment]::GetEnvironmentVariable("MYCMUX_HOOK_CAP", "Process")
  $previousLaunchKind = [Environment]::GetEnvironmentVariable("MYCMUX_LAUNCH_KIND", "Process")
  $launchKind = $script:MycmuxPendingLaunchKind
  $script:MycmuxPendingLaunchKind = $null
  $picker = $Provider -eq "grok" -and $launchKind -eq "grok-picker"
  if ($picker) { $launchKind = "resume" }
  # Issuing another grant for this pane would invalidate the parent CLI's hooks.
  $capability = if (-not $previous) {
    Get-MycmuxHookCapability $Provider $picker
  }
  try {
    if ([string]::IsNullOrWhiteSpace($capability)) {
      [Environment]::SetEnvironmentVariable("MYCMUX_HOOK_CAP", $null, "Process")
    } else {
      [Environment]::SetEnvironmentVariable("MYCMUX_HOOK_CAP", $capability, "Process")
    }
    [Environment]::SetEnvironmentVariable("MYCMUX_LAUNCH_KIND", $launchKind, "Process")
    if ($Provider -eq 'claude' -and $Executable -match '\.(cmd|bat)$') {
      Invoke-MycmuxClaudeBatch $Executable $AgentArgs
    } else { & $Executable @AgentArgs }
  } finally {
    [Environment]::SetEnvironmentVariable("MYCMUX_HOOK_CAP", $previous, "Process")
    [Environment]::SetEnvironmentVariable("MYCMUX_LAUNCH_KIND", $previousLaunchKind, "Process")
  }
}
# END CODEX RESTORE HOOKS

function Undo-MycmuxRecordedLaunch {
  $id = $script:MycmuxRecordedId
  if ($id -cmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
    $runtime = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
    $root = Join-Path $runtime 'claude-launch'
    [IO.File]::Delete((Join-Path (Join-Path $root 'sessions') $id))
    if ($script:MycmuxOwnMarker) { [IO.File]::Delete((Join-Path (Join-Path $root 'required') $id)) }
    [IO.File]::Delete((Join-Path (Join-Path $root 'claims') $id))
  }
  $script:MycmuxRecordedId = $null
  $script:MycmuxOwnMarker = $false
}

function global:claude {
  $executable = Join-Path $HOME "bin\claude.cmd"
  $name = $script:MycmuxProfile
  $committed = $script:MycmuxProfileCommitted
  $script:MycmuxProfileCommitted = $false
  $profileEnv = $script:MycmuxProfileEnv
  $script:MycmuxProfile = $null
  $script:MycmuxProfileRecord = $null
  $script:MycmuxClaudeFresh = $null
  $script:MycmuxProfileEnv = @{}
  $launchArgs = @($args)
  $previous = @{}
  try {
    if ($name -cmatch '^v3-[0-9a-f]{24}$') {
      $runtime = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
      $directory = Join-Path (Join-Path (Join-Path $runtime 'claude-launch') 'profiles') $name
      $settings = Join-Path $directory 'settings.json'
      $promptPath = Join-Path $directory 'prompt.txt'
      if ([IO.File]::Exists($settings) -and [IO.File]::Exists($promptPath)) {
        $flags = @('--settings', $settings)
        $prompt = [IO.File]::ReadAllText($promptPath) -replace '[\r\n]', ''
        if ($prompt) { $flags += @('--append-system-prompt', $prompt) }
        $launchArgs = $flags + $launchArgs
        foreach ($key in $profileEnv.Keys) {
          $previous[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
          [Environment]::SetEnvironmentVariable($key, $profileEnv[$key], 'Process')
        }
      } else {
        if ($committed) { Undo-MycmuxRecordedLaunch; Write-Warning 'Claude launch profile is unavailable after recording; launch stopped.'; return }
        Write-Host 'Claude launch profile is unavailable; starting without it.'
      }
    }
    $script:MycmuxRecordedId = $null
    $script:MycmuxOwnMarker = $false
    Invoke-MycmuxAgentWithHook 'claude' $executable $launchArgs
  } finally {
    if ($script:MycmuxRecordedId) { Undo-MycmuxRecordedLaunch }
    foreach ($key in $previous.Keys) { [Environment]::SetEnvironmentVariable($key, $previous[$key], 'Process') }
  }
}

function Write-MycmuxClaudeLaunchRecord {
  param([string]$Id, [switch]$ResumeFallback)
  if ($script:MycmuxProfile -cnotmatch '^v3-[0-9a-f]{24}$') { return $true }
  if ($Id -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { return $false }
  $runtime = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
  $root = Join-Path $runtime 'claude-launch'
  $profileDir = Join-Path (Join-Path $root 'profiles') $script:MycmuxProfile
  if (-not [IO.File]::Exists((Join-Path $profileDir 'settings.json')) -or
      -not [IO.File]::Exists((Join-Path $profileDir 'prompt.txt'))) {
    $script:MycmuxProfile = $null
    $script:MycmuxProfileRecord = $null
    $script:MycmuxProfileEnv = @{}
    # A resume fallback (in the shell or in Rust) inherits the previous conversation's profile.
    if ($ResumeFallback -or $script:MycmuxClaudeFresh -ceq '1') {
      Write-Warning 'Claude launch profile is unavailable; starting without it.'
      return $true
    }
    [IO.File]::Delete((Join-Path (Join-Path $root 'claims') $Id))
    Write-Warning '組み合わせの設定ファイルが見つかりません。Claude Code の起動を中止しました。起動メニューで組み合わせを選び直してください。'
    return $false
  }
  try {
    if (-not $script:MycmuxProfileRecord) { throw 'Missing launch record' }
    $directory = Join-Path $root 'sessions'
    [void][IO.Directory]::CreateDirectory($directory)
    $required = Join-Path $root 'required'
    [void][IO.Directory]::CreateDirectory($required)
    $target = Join-Path $directory $Id
    $staged = Join-Path $directory ([guid]::NewGuid().ToString() + '.pending')
    $line = $script:MycmuxProfileRecord + [char]10
    try {
      [IO.File]::WriteAllText($staged, $line, [Text.UTF8Encoding]::new($false))
      [IO.File]::Move($staged, $target)
      $script:MycmuxRecordedId = $Id
      $script:MycmuxOwnMarker = $false
      $markerPath = Join-Path $required $Id
      try {
        $marker = [IO.File]::Open($markerPath, 'CreateNew', 'Write', 'ReadWrite')
        $script:MycmuxOwnMarker = $true
      } catch [IO.IOException] {
        if (-not [IO.File]::Exists($markerPath)) { throw }
        $marker = [IO.File]::Open($markerPath, 'Open', 'Write', 'ReadWrite')
      }
      $marker.Dispose()
      $script:MycmuxProfileCommitted = $true
    } finally { if ([IO.File]::Exists($staged)) { [IO.File]::Delete($staged) } }
    return $true
  } catch {
    if ($script:MycmuxRecordedId -eq $Id) { Undo-MycmuxRecordedLaunch }
    else { [IO.File]::Delete((Join-Path (Join-Path $root 'claims') $Id)) }
    Write-Host 'Could not save the Claude launch profile for the new conversation.'
    return $false
  }
}

# True when the wrapper gives this launch its own --session-id. No log tracker
# may guess one for such a launch.
function global:Test-MycmuxClaudeCodexRegistersId {
  param([object[]]$AgentArgs)
  if ([string]::IsNullOrWhiteSpace($env:MYCMUX_PANE_SESSION_ID) -or $env:MYCMUX_TAB_ID -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') {
    return $false
  }
  foreach ($argument in @($AgentArgs)) {
    if ([string]$argument -match '^(--session-id|--resume|--continue|--fork-session|--print|--no-session-persistence|--help|--version)(=|$)|^-[prc]|^-[hv]$|^(agents|attach|auth|auto-mode|doctor|gateway|import|install|logs|mcp|plugin|plugins|purge|respawn|rm|setup-token|stop|kill|ultrareview|update|upgrade)$') {
      return $false
    }
  }
  return $true
}

function global:Get-MycmuxClaudeCodexLaunchArgs {
  param([object[]]$AgentArgs)
  $launchArgs = @($AgentArgs)
  $tabId = $env:MYCMUX_TAB_ID
  if (-not (Test-MycmuxClaudeCodexRegistersId $launchArgs)) {
    return $launchArgs
  }
  $sessionId = [guid]::NewGuid().ToString()
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME ".mycmux" }
  $mappingDir = Join-Path $runtimeDir "pane-sessions"
  try {
    [IO.Directory]::CreateDirectory($mappingDir) | Out-Null
    [IO.File]::WriteAllText((Join-Path $mappingDir "$tabId.txt"), "claude-codex:$sessionId`n", [Text.UTF8Encoding]::new($false))
  } catch {
    Write-Warning "Claude Codex tab identity could not be registered: $($_.Exception.Message)"
    return $launchArgs
  }
  # A resume has no --backend of its own, and the wrapper's default may send the
  # conversation to another provider. Remember which one it started on.
  for ($i = 0; $i -lt $launchArgs.Count; $i++) {
    $backend = $null
    if ([string]$launchArgs[$i] -ceq '--backend') { $backend = [string]$launchArgs[$i + 1] }
    elseif ([string]$launchArgs[$i] -cmatch '^--backend=(.*)$') { $backend = $Matches[1] }
    if ($backend -cmatch '^(gpt|claude|gemini|fugu|fcc)$') {
      try {
        $backendDir = Join-Path $runtimeDir "claude-codex-backend"
        [IO.Directory]::CreateDirectory($backendDir) | Out-Null
        [IO.File]::WriteAllText((Join-Path $backendDir $sessionId), "$backend`n", [Text.UTF8Encoding]::new($false))
      } catch { }
    }
  }
  return @("--session-id", $sessionId) + $launchArgs
}

function global:claude-codex {
  $launchArgs = @(Get-MycmuxClaudeCodexLaunchArgs -AgentArgs @($args))
  Invoke-MycmuxAgentWithHook "claude" (Join-Path $HOME "bin\claude-codex.cmd") $launchArgs
}

function global:codex {
  $agentArgs = @("-c", "check_for_update_on_startup=false") + @($args)
  if (-not [string]::IsNullOrWhiteSpace($env:MYCMUX_TAB_ID)) {
    $quotedTabId = ConvertTo-Json -InputObject $env:MYCMUX_TAB_ID -Compress
    $agentArgs = @("-c", "shell_environment_policy.set.MYCMUX_TAB_ID=$quotedTabId") + $agentArgs
  }
  if (-not [string]::IsNullOrWhiteSpace($env:MYCMUX_PANE_SESSION_ID)) {
    $quotedPaneId = ConvertTo-Json -InputObject $env:MYCMUX_PANE_SESSION_ID -Compress
    $agentArgs = @("-c", "shell_environment_policy.set.MYCMUX_PANE_SESSION_ID=$quotedPaneId") + $agentArgs
  }
  if ($env:MYCMUX_ACCOUNT_HOME_KIND -eq "codex") {
    $agentArgs = @("--no-daemon", "-c", 'cli_auth_credentials_store="file"') + $agentArgs
  }
  Invoke-MycmuxAgentWithHook "codex" (Join-Path $env:APPDATA "npm\codex.cmd") $agentArgs
}

# Grok stores one directory per conversation under a percent-encoded cwd bucket:
# ~/.grok/sessions/C%3A%5CUsers%5C.../<session-id>/. Handing it an id that already
# has a directory makes it exit at once with "Session ID is already in use", so
# every candidate is checked against all buckets first. An account tab keeps its
# conversations under GROK_HOME instead.
function global:Test-MycmuxGrokSessionIdTaken {
  param([Parameter(Mandatory = $true)][string]$SessionId)
  if ([string]::IsNullOrWhiteSpace($SessionId)) {
    return $true
  }
  $homeDir = if ($env:GROK_HOME) { $env:GROK_HOME } else { Join-Path $HOME ".grok" }
  $root = Join-Path $homeDir "sessions"
  if (-not (Test-Path -LiteralPath $root)) { return $false }
  foreach ($bucket in Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue) {
    if (Test-Path -LiteralPath (Join-Path $bucket.FullName $SessionId)) {
      return $true
    }
  }
  return $false
}

# MYCMUX_TAB_ID stays the same for the life of a tab, so a second grok launch in
# that tab would collide with the first one. Fall back to fresh UUIDs then.
function global:Get-MycmuxGrokSessionId {
  if ($env:MYCMUX_LAUNCH_TARGET -ceq "grok" -and $env:MYCMUX_SESSION_ID -match '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' -and
      -not (Test-MycmuxGrokSessionIdTaken $env:MYCMUX_SESSION_ID)) {
    return $env:MYCMUX_SESSION_ID
  }
  if ($env:MYCMUX_TAB_ID -and -not (Test-MycmuxGrokSessionIdTaken $env:MYCMUX_TAB_ID)) {
    return $env:MYCMUX_TAB_ID
  }
  while ($true) {
    $candidate = ([guid]::NewGuid()).ToString().ToLowerInvariant()
    if (-not (Test-MycmuxGrokSessionIdTaken $candidate)) {
      return $candidate
    }
  }
}

# A hand-typed grok has no conversation id unless one is given. New interactive
# conversations get one, so the tab can be resumed.
function global:Get-MycmuxGrokLaunchArgs {
  param([object[]]$AgentArgs)
  $launchArgs = @($AgentArgs)
  if ($script:MycmuxPendingLaunchKind -eq "grok-picker") { return $launchArgs }
  $tabId = $env:MYCMUX_TAB_ID
  if ([string]::IsNullOrWhiteSpace($env:MYCMUX_PANE_SESSION_ID) -or $tabId -notmatch '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$') {
    return $launchArgs
  }
  foreach ($argument in $launchArgs) {
    if ([string]$argument -cmatch '^(--resume|--continue|--session-id|--single|--prompt-file|--prompt-json|--fork|--fork-session|--help|--version)(=|$)|^-[rcsp]|^-[hv]$|^(agent|clone|completions|dashboard|doctor|du|export|help|inspect|leader|login|logout|mcp|memory|models|plugin|sessions|setup|trace|update|usage|v|version|disk-usage|worker|worktree|wrap)$') {
      return $launchArgs
    }
  }
  $sessionId = Get-MycmuxGrokSessionId
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME ".mycmux" }
  $mappingDir = Join-Path $runtimeDir "pane-sessions"
  try {
    [IO.Directory]::CreateDirectory($mappingDir) | Out-Null
    [IO.File]::WriteAllText((Join-Path $mappingDir "$tabId.txt"), "grok:$sessionId`n", [Text.UTF8Encoding]::new($false))
  } catch {
    Write-Warning "Grok tab identity could not be registered: $($_.Exception.Message)"
    return $launchArgs
  }
  return @("--session-id", $sessionId) + $launchArgs
}

function global:grok {
  if ([string]::IsNullOrWhiteSpace($global:MycmuxGrokExecutable)) {
    Write-Error "grok was not found on PATH."
    return
  }
  $agentArgs = @(Get-MycmuxGrokLaunchArgs -AgentArgs @($args))
  if ($env:MYCMUX_ACCOUNT_HOME_KIND -eq "grok") { $agentArgs = @("--no-leader") + $agentArgs }
  Invoke-MycmuxAgentWithHook "grok" $global:MycmuxGrokExecutable $agentArgs
}

# Grok Build ships gork.exe beside grok.exe as another name for it; give it the same hooks.
if ($global:MycmuxGrokExecutable -and
    (Test-Path -LiteralPath (Join-Path (Split-Path -Parent $global:MycmuxGrokExecutable) "gork.exe"))) {
  function global:gork { grok @args }
}

if ($env:MYCMUX_HOOK_WRAPPERS_ONLY -eq "1") {
  return
}

if ($env:MYCMUX_LAUNCH_TARGET -eq 'shell') {
  foreach ($key in @('MYCMUX_RESUME', 'MYCMUX_SESSION_ID', 'MYCMUX_AGENT_KIND', 'MYCMUX_RESUME_FORK', 'MYCMUX_LAUNCH_MODEL', 'MYCMUX_LAUNCH_EFFORT', 'MYCMUX_LAUNCH_SKILL', 'MYCMUX_LAUNCH_KIND')) {
    [Environment]::SetEnvironmentVariable($key, $null, 'Process')
  }
  . Invoke-MycmuxTerminalShell
  return
}

function Test-MycmuxCommand {
  param([Parameter(Mandatory = $true)][string]$Name)
  switch ($Name) {
    "claude" { return Test-Path -LiteralPath (Join-Path $HOME "bin\claude.cmd") }
    "claude-codex" { return Test-Path -LiteralPath (Join-Path $HOME "bin\claude-codex.cmd") }
    "codex" { return Test-Path -LiteralPath (Join-Path $env:APPDATA "npm\codex.cmd") }
    "grok" { return -not [string]::IsNullOrWhiteSpace($global:MycmuxGrokExecutable) }
  }
  return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

function Import-MycmuxUserEnvIfMissing {
  param([Parameter(Mandatory = $true)][string]$Name)
  if ([Environment]::GetEnvironmentVariable($Name, "Process")) {
    return
  }
  $value = [Environment]::GetEnvironmentVariable($Name, "User")
  if ($value) {
    [Environment]::SetEnvironmentVariable($Name, $value, "Process")
  }
}

function New-MycmuxOption {
  param(
    [Parameter(Mandatory = $true)][string]$Label,
    [string[]]$Command,
    [string]$RequiredCommand,
    # MYCMUX_LAUNCH_TARGET this row corresponds to. Only set on rows that can
    # take a model / effort, which is what the launch-spec menu keys off.
    [string]$Target
  )
  [pscustomobject]@{
    Label = $Label
    Command = $Command
    RequiredCommand = $RequiredCommand
    Target = $Target
  }
}

function Write-MycmuxSessionMapping {
  param(
    [string]$PaneId,
    [string]$Kind,
    [string]$SessionId
  )
  if ([string]::IsNullOrWhiteSpace($SessionId)) { return }
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME ".mycmux" }
  if ([string]::IsNullOrWhiteSpace($PaneId)) { return }
  $mappingId = if ($env:MYCMUX_TAB_ID -match "^[0-9a-fA-F-]{36}$") { $env:MYCMUX_TAB_ID } else { $PaneId }
  if ([string]::IsNullOrWhiteSpace($mappingId)) { return }
  $mapDir = Join-Path $runtimeDir "pane-sessions"
  New-Item -ItemType Directory -Force -Path $mapDir | Out-Null
  $mapPath = Join-Path $mapDir "$mappingId.txt"
  $encoding = New-Object System.Text.UTF8Encoding($false)
  if ([string]::IsNullOrWhiteSpace($Kind)) {
    $content = $SessionId
  } else {
    $content = "{0}:{1}" -f $Kind, $SessionId
  }
  [System.IO.File]::WriteAllText($mapPath, $content + [Environment]::NewLine, $encoding)
}

function ConvertTo-MycmuxProjectPath {
  param([Parameter(Mandatory = $true)][string]$Path)
  if ($Path -match "^/([a-zA-Z])/(.*)$") {
    return ("{0}:\{1}" -f $Matches[1].ToUpperInvariant(), $Matches[2].Replace("/", "\"))
  }
  return $Path
}

function Get-MycmuxClaudeProjectDir {
  $mangled = Get-MycmuxClaudeProjectKey (Get-Location).Path
  return Join-Path (Join-Path $HOME ".claude\projects") $mangled
}

function Get-MycmuxClaudeProjectKey {
  param([Parameter(Mandatory = $true)][string]$Path)
  $normalized = (ConvertTo-MycmuxProjectPath $Path).TrimEnd([char[]]@('\', '/'))
  $mangled = ([regex]::Replace($normalized, "[^A-Za-z0-9-]", "-")).TrimStart([char]'-')
  if ($mangled.Length -le 200) { return $mangled }
  # Past 200 characters Claude Code keeps the first 200 and appends a base-36
  # hash of the path it was given (2.1.274: JA / K9 / F9). A .NET string is
  # already UTF-16, which is the unit Claude's regex and hash both count.
  # Plain 64-bit arithmetic with an explicit modulo: PowerShell 5.1's -band
  # does not mask a [uint64], and the running value never exceeds 2^32 * 31.
  [long]$hash = 0
  foreach ($character in $normalized.ToCharArray()) {
    $hash = ($hash * 31 + [long][int]$character) % 4294967296
  }
  if ($hash -ge 2147483648) { $hash -= 4294967296 }
  $remaining = [math]::Abs($hash)
  $digits = "0123456789abcdefghijklmnopqrstuvwxyz"
  $suffix = ""
  while ($remaining -gt 0) {
    $suffix = $digits[[int]($remaining % 36)] + $suffix
    $remaining = [math]::Floor($remaining / 36)
  }
  if ($suffix -eq "") { $suffix = "0" }
  return ("{0}-{1}" -f $mangled.Substring(0, 200), $suffix)
}

function Find-MycmuxClaudeSessionFile {
  param([Parameter(Mandatory = $true)][string]$SessionId, [string]$Root)
  if ($SessionId -notmatch "^[0-9a-fA-F-]{36}$") {
    return $null
  }
  if (-not $Root) { $Root = Join-Path $HOME ".claude\projects" }
  if (-not (Test-Path -LiteralPath $root)) {
    return $null
  }
  $candidates = @()
  foreach ($projectDir in Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue) {
    $candidate = Join-Path $projectDir.FullName "$SessionId.jsonl"
    if (Test-Path -LiteralPath $candidate) {
      $item = Get-Item -LiteralPath $candidate -ErrorAction SilentlyContinue
      if ($null -ne $item) {
        $candidates += $item
      }
    }
  }
  return $candidates |
    Sort-Object -Property @{ Expression = "LastWriteTimeUtc"; Descending = $true }, @{ Expression = "Length"; Descending = $true } |
    Select-Object -First 1 -ExpandProperty FullName
}

function Get-MycmuxClaudeSessionCwd {
  param([Parameter(Mandatory = $true)][string]$SessionFile)
  $projectKey = Split-Path -Leaf (Split-Path -Parent $SessionFile)
  foreach ($line in [System.IO.File]::ReadLines($SessionFile, [System.Text.Encoding]::UTF8)) {
    try {
      $value = $line | ConvertFrom-Json -ErrorAction Stop
      if ($value.cwd -and -not [string]::IsNullOrWhiteSpace([string]$value.cwd)) {
        $candidate = [string]$value.cwd
        if ((Get-MycmuxClaudeProjectKey $candidate) -eq $projectKey) {
          return $candidate
        }
      }
    } catch {
      continue
    }
  }
  return $null
}

function Set-MycmuxClaudeResumeLocation {
  param([Parameter(Mandatory = $true)][string]$SessionId, [switch]$ClaudeCodex)
  $sessionFile = if ($ClaudeCodex) {
    Find-MycmuxClaudeSessionFile $SessionId (Join-Path $HOME ".claude-codex\config\projects")
  } else {
    Find-MycmuxClaudeSessionFile $SessionId
  }
  if ([string]::IsNullOrWhiteSpace($sessionFile)) {
    return $false
  }
  $sessionCwd = Get-MycmuxClaudeSessionCwd $sessionFile
  if ([string]::IsNullOrWhiteSpace($sessionCwd) -or -not (Test-Path -LiteralPath $sessionCwd -PathType Container)) {
    return $false
  }
  Set-Location -LiteralPath $sessionCwd
  $currentProjectDir = if ($ClaudeCodex) { Get-MycmuxClaudeCodexProjectDir } else { Get-MycmuxClaudeProjectDir }
  return Test-Path -LiteralPath (Join-Path $currentProjectDir "$SessionId.jsonl")
}

function Get-MycmuxClaudeCodexProjectDir {
  $mangled = Get-MycmuxClaudeProjectKey (Get-Location).Path
  return Join-Path (Join-Path $HOME ".claude-codex\config\projects") $mangled
}

# The --backend a claude-codex conversation was started with, if it was recorded.
function Get-MycmuxClaudeCodexBackendArgs {
  param([string]$SessionId)
  if ($SessionId -notmatch "^[0-9a-fA-F-]{36}$") { return @() }
  $runtime = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
  $record = Join-Path (Join-Path $runtime 'claude-codex-backend') $SessionId
  if (-not (Test-Path -LiteralPath $record -PathType Leaf)) { return @() }
  $backend = ([IO.File]::ReadAllText($record)).Trim()
  if ($backend -cnotmatch '^(gpt|claude|gemini|fugu|fcc)$') { return @() }
  return @("--backend", $backend)
}

function Get-MycmuxStableSessionId {
  param([string]$ProjectDir, [switch]$Fresh)
  $runtime = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
  $root = Join-Path $runtime 'claude-launch'
  $claims = Join-Path $root "claims"
  [void][IO.Directory]::CreateDirectory($claims)
  $candidate = ([string]$env:MYCMUX_TAB_ID).ToLowerInvariant()
  $random = $Fresh -or $script:MycmuxClaudeFresh -ceq '1'
  while ($true) {
    if ($random -or $candidate -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') {
      $candidate = ([guid]::NewGuid()).ToString()
    }
    if (-not (Test-Path -LiteralPath (Join-Path $root "sessions/$candidate")) -and
        -not (Test-Path -LiteralPath (Join-Path $root "required/$candidate")) -and
        (-not $ProjectDir -or -not (Test-Path -LiteralPath (Join-Path $ProjectDir "$candidate.jsonl"))) -and
        -not (Find-MycmuxClaudeSessionFile $candidate)) {
      $claim = Join-Path $claims $candidate
      try {
        $file = [IO.File]::Open($claim, 'CreateNew', 'Write', 'Read')
        $file.Dispose()
        return $candidate
      } catch [IO.IOException] { if (-not [IO.File]::Exists($claim)) { throw } }
    }
    $random = $true
  }
}

function Start-MycmuxSessionTracking {
  param(
    [string]$PaneId,
    [Parameter(Mandatory = $true)][string]$Kind,
    [string]$ProjectDir
  )
  if ([string]::IsNullOrWhiteSpace($PaneId)) {
    return
  }
  $homeDir = $HOME
  # Trackers guess which log belongs to the pane just launched. A file that
  # predates the launch cannot be that log, and adopting it would bind the pane
  # to somebody else's session, so anything older than $startedAt is rejected
  # and no mapping is written. Ambiguous candidates are rejected too, because
  # a wrong mapping is worse than leaving attribution to the monitor.
  $startedAt = (Get-Date).ToUniversalTime()
  $launchCwd = (Get-Location).Path
  if ($Kind -eq "codex") {
    # An account tab keeps its sessions under CODEX_HOME.
    $codexHome = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $homeDir ".codex" }
    $ProjectDir = Join-Path $codexHome "sessions"
  }
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $homeDir ".mycmux" }
  Start-Job -ArgumentList $PaneId, $Kind, $ProjectDir, $homeDir, $startedAt, $launchCwd, $runtimeDir -ScriptBlock {
    param($PaneId, $Kind, $ProjectDir, $HomeDir, $StartedAt, $LaunchCwd, $RuntimeDir)
    Start-Sleep -Seconds 4

    function Normalize-MycmuxTrackingCwd {
      param([string]$Path)
      if ([string]::IsNullOrWhiteSpace($Path)) { return $null }
      if ($Path -match "^/([a-zA-Z])/(.*)$") {
        $Path = ("{0}:\{1}" -f $Matches[1].ToUpperInvariant(), $Matches[2].Replace("/", "\"))
      }
      try { $Path = (Resolve-Path -LiteralPath $Path -ErrorAction Stop).Path } catch {
        try { $Path = [System.IO.Path]::GetFullPath($Path) } catch { }
      }
      return $Path.Replace("/", "\").TrimEnd([char[]]@('\', '/')).ToLowerInvariant()
    }

    function Get-MycmuxTrackingCandidate {
      param($File, [string]$CandidateKind, [string]$ExpectedCwd)
      $candidateCwd = $null
      if ($CandidateKind -eq "codex") {
        # A still-growing header is not a candidate, even if it already parses as JSON.
        $reader = $null
        try {
          $reader = [System.IO.File]::OpenText($File.FullName)
          $header = [System.Text.StringBuilder]::new()
          $chunk = [char[]]::new(4096)
          do {
            $count = $reader.ReadBlock($chunk, 0, $chunk.Length)
            if ($count -eq 0) { return $null }
            $end = [Array]::IndexOf($chunk, [char]10, 0, $count)
            if ($end -ge 0) { $count = $end }
            [void]$header.Append($chunk, 0, $count)
          } while ($end -lt 0)
          $payload = ($header.ToString() | ConvertFrom-Json -ErrorAction Stop).payload
        } catch { return $null } finally { if ($reader) { $reader.Dispose() } }
        if ([string]::Equals($payload.originator, "mycmux", [StringComparison]::Ordinal)) { return $null }
        $candidateCwd = [string]$payload.cwd
      } else {
        $lineCount = 0
        foreach ($line in [System.IO.File]::ReadLines($File.FullName, [System.Text.Encoding]::UTF8)) {
          if (++$lineCount -gt 32) { break }
          try { $value = $line | ConvertFrom-Json -ErrorAction Stop } catch { continue }
          $candidateCwd = [string]$value.cwd
          if (-not [string]::IsNullOrWhiteSpace($candidateCwd)) { break }
        }
      }
      if ((Normalize-MycmuxTrackingCwd $candidateCwd) -ne $ExpectedCwd) { return $null }
      if ($CandidateKind -eq "codex") {
        $match = [regex]::Match([System.IO.Path]::GetFileNameWithoutExtension($File.Name), "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
        if (-not $match.Success) { return $null }
        $sessionId = $match.Value
      } else {
        $sessionId = [System.IO.Path]::GetFileNameWithoutExtension($File.Name)
      }
      if ([string]::IsNullOrWhiteSpace($sessionId)) { return $null }
      return [pscustomobject]@{ SessionId = $sessionId; File = $File }
    }

    $normalizedLaunchCwd = Normalize-MycmuxTrackingCwd $LaunchCwd
    if ([string]::IsNullOrWhiteSpace($normalizedLaunchCwd)) { return }
    if ($Kind -eq "codex") {
      $searchDir = if ($ProjectDir) { $ProjectDir } else { Join-Path $HomeDir ".codex\sessions" }
      if (-not (Test-Path -LiteralPath $searchDir)) { return }
      $files = Get-ChildItem -LiteralPath $searchDir -Recurse -Filter "rollout-*.jsonl" -File -ErrorAction SilentlyContinue
    } else {
      if ([string]::IsNullOrWhiteSpace($ProjectDir) -or -not (Test-Path -LiteralPath $ProjectDir)) { return }
      $files = Get-ChildItem -LiteralPath $ProjectDir -Filter "*.jsonl" -File -ErrorAction SilentlyContinue
    }

    $candidates = @($files |
      Where-Object { $_.LastWriteTimeUtc -ge $StartedAt } |
      ForEach-Object { Get-MycmuxTrackingCandidate $_ $Kind $normalizedLaunchCwd } |
      Where-Object { $null -ne $_ })
    $mapDir = Join-Path $RuntimeDir "pane-sessions"
    $claimedSessionIds = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    if (Test-Path -LiteralPath $mapDir) {
      foreach ($mapFile in Get-ChildItem -LiteralPath $mapDir -Filter "*.txt" -File -ErrorAction SilentlyContinue) {
        if ($mapFile.BaseName -eq $PaneId) { continue }
        try { $mapping = [System.IO.File]::ReadAllText($mapFile.FullName, [System.Text.Encoding]::UTF8).Trim() } catch { continue }
        if ($mapping -match '^(?:claude|codex|claude-codex):(.+)$') { [void]$claimedSessionIds.Add($Matches[1]) }
      }
    }
    $remainingCandidates = @($candidates |
      Where-Object { -not $claimedSessionIds.Contains($_.SessionId) })
    if ($remainingCandidates.Count -ne 1) { return }
    $sessionId = $remainingCandidates[0].SessionId

    New-Item -ItemType Directory -Force -Path $mapDir | Out-Null
    $mapPath = Join-Path $mapDir "$PaneId.txt"
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($mapPath, ("{0}:{1}" -f $Kind, $sessionId) + [Environment]::NewLine, $encoding)
  } | Out-Null
}

function Start-MycmuxCommandSessionTracking {
  param(
    [Parameter(Mandatory = $true)][string]$CommandText,
    [string]$PaneId
  )
  if ([string]::IsNullOrWhiteSpace($PaneId)) {
    return
  }
  # Only the executable says which CLI this is: a model name such as
  # claude-opus-5-5 (agy) or openai-codex/gpt (omp) must not start a tracker.
  # Grok receives an explicit id before launch and is not tracked here.
  $words = @($CommandText.Trim() -split '\s+')
  $leaf = Get-MycmuxCommandLeaf $words[0]
  $ownsId = $CommandText -match "(^|\s)--session-id(=|\s)"
  if ($leaf -eq "claude-codex") {
    if (-not $ownsId -and -not (Test-MycmuxClaudeCodexRegistersId @($words | Select-Object -Skip 1))) {
      Start-MycmuxSessionTracking $PaneId "claude-codex" (Get-MycmuxClaudeCodexProjectDir)
    }
  } elseif ($leaf -eq "claude") {
    if (-not $ownsId) {
      Start-MycmuxSessionTracking $PaneId "claude" (Get-MycmuxClaudeProjectDir)
    }
  } elseif ($leaf -eq "codex") {
    Start-MycmuxSessionTracking $PaneId "codex" $null
  }
}

function Test-MycmuxClaudeNeedsNewSessionId {
  param([Parameter(Mandatory = $true)][string]$CommandText)
  $trimmed = $CommandText.Trim()
  if (-not ($trimmed -eq "claude" -or $trimmed.StartsWith("claude "))) {
    return $false
  }
  # Every alternative needs the `$` anchor: menu entries end with a bare `--resume`,
  # and without it the guard missed them and injected a fresh --session-id into a
  # resume launch.
  return $trimmed -notmatch "(^|\s)(--resume(=|\s|$)|--continue(=|\s|$)|--session-id(=|\s|$)|-r(=|\s|$))"
}

function Add-MycmuxClaudeSessionIdToCommandText {
  param([Parameter(Mandatory = $true)][string]$CommandText)
  if (-not (Test-MycmuxClaudeNeedsNewSessionId $CommandText)) {
    return $CommandText
  }
  $projectDir = Get-MycmuxClaudeProjectDir
  $sid = Get-MycmuxStableSessionId $projectDir
  if ([string]::IsNullOrWhiteSpace($sid)) {
    return $CommandText
  }
  if (-not (Write-MycmuxClaudeLaunchRecord $sid)) { return }
  Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude" $sid
  return "claude --session-id $sid$($CommandText.Substring(6))"
}

function Add-MycmuxClaudeSessionIdToCommandArray {
  param([Parameter(Mandatory = $true)][string[]]$Command)
  $commandText = $Command -join " "
  if (-not (Test-MycmuxClaudeNeedsNewSessionId $commandText)) {
    return $Command
  }
  $projectDir = Get-MycmuxClaudeProjectDir
  $sid = Get-MycmuxStableSessionId $projectDir
  if ([string]::IsNullOrWhiteSpace($sid)) {
    return $Command
  }
  if (-not (Write-MycmuxClaudeLaunchRecord $sid)) { return }
  Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude" $sid
  if ($Command.Count -gt 1) {
    return @("claude", "--session-id", $sid) + $Command[1..($Command.Count - 1)]
  }
  return @("claude", "--session-id", $sid)
}

function Test-MycmuxGrokNeedsNewSessionId {
  param([Parameter(Mandatory = $true)][string]$CommandText)
  $trimmed = $CommandText.Trim()
  if (-not ($trimmed -eq "grok" -or $trimmed.StartsWith("grok "))) {
    return $false
  }
  return $trimmed -notmatch "(^|\s)(--resume(=|\s|$)|--continue(=|\s|$)|--session-id(=|\s|$)|-r(=|\s|$)|-c(=|\s|$)|-s(=|\s|$))"
}

function Add-MycmuxGrokSessionIdToCommandText {
  param([Parameter(Mandatory = $true)][string]$CommandText)
  if (-not (Test-MycmuxGrokNeedsNewSessionId $CommandText)) {
    return $CommandText
  }
  $sid = Get-MycmuxGrokSessionId
  if ([string]::IsNullOrWhiteSpace($sid)) {
    return $CommandText
  }
  Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "grok" $sid
  return "grok --session-id $sid$($CommandText.Substring(4))"
}

function Add-MycmuxGrokSessionIdToCommandArray {
  param([Parameter(Mandatory = $true)][string[]]$Command)
  $commandText = $Command -join " "
  if (-not (Test-MycmuxGrokNeedsNewSessionId $commandText)) {
    return $Command
  }
  $sid = Get-MycmuxGrokSessionId
  if ([string]::IsNullOrWhiteSpace($sid)) {
    return $Command
  }
  Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "grok" $sid
  if ($Command.Count -gt 1) {
    return @("grok", "--session-id", $sid) + $Command[1..($Command.Count - 1)]
  }
  return @("grok", "--session-id", $sid)
}

function Get-MycmuxCommandLeaf {
  param([Parameter(Mandatory = $true)][string]$Command)
  return (Split-Path -Leaf $Command) -replace '\.(exe|cmd|bat|com)$', ''
}

function Test-MycmuxColorSensitiveAgentLeaf {
  param([Parameter(Mandatory = $true)][string]$Leaf)
  return (Get-MycmuxCommandLeaf $Leaf) -in @("agy", "antigravity", "gemini")
}

function Invoke-MycmuxWithNoColorGuard {
  param(
    [Parameter(Mandatory = $true)][string]$Leaf,
    [Parameter(Mandatory = $true)][scriptblock]$Action
  )
  # agy (Antigravity CLI) hardcodes light-background ANSI/256-color escapes and
  # never queries the terminal background (OSC 11); mycmux's ANSI theme cannot
  # patch the truecolor/256-color output it emits directly, and agy has no
  # --theme/--no-color flag (confirmed on agy 1.1.11). NO_COLOR=1 is the only
  # known mitigation. Unlike launcher.sh (which execs into a fresh shell after
  # the command finishes), this host runs -NoExit and stays the same process,
  # so a leaked $env:NO_COLOR would keep suppressing colors after agy exits —
  # always restore the previous value in finally.
  if (-not (Test-MycmuxColorSensitiveAgentLeaf $Leaf)) {
    & $Action
    return
  }
  $hadPrevious = Test-Path Env:\NO_COLOR
  $previous = $env:NO_COLOR
  $env:NO_COLOR = "1"
  try {
    & $Action
  } finally {
    if ($hadPrevious) { $env:NO_COLOR = $previous }
    else { Remove-Item Env:\NO_COLOR -ErrorAction SilentlyContinue }
  }
}

# Cursor emits PowerShell hook syntax on Windows. MSYSTEM otherwise makes its
# shell-exec factory prefer Git Bash. Change only the current child invocation.
function Get-MycmuxCursorCommand {
  if ($env:LOCALAPPDATA) {
    $installed = Join-Path $env:LOCALAPPDATA "cursor-agent\cursor-agent.cmd"
    if (Test-Path -LiteralPath $installed -PathType Leaf) { return $installed }
  }
  $found = Get-Command cursor-agent -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($found) { return $found.Source }
  return $null
}

function Invoke-MycmuxCursor {
  param([string[]]$Arguments = @())
  $exe = Get-MycmuxCursorCommand
  if (-not $exe) {
    Write-Host "Cursor CLI が見つかりません。PowerShell で irm 'https://cursor.com/install?win32=true' | iex を実行してください。"
    return
  }
  $saved = @{}
  foreach ($key in @("SHELL", "MSYSTEM", "EXEPATH")) {
    $saved[$key] = [Environment]::GetEnvironmentVariable($key, "Process")
  }
  try {
    $env:SHELL = "powershell"
    Remove-Item Env:\MSYSTEM -ErrorAction SilentlyContinue
    Remove-Item Env:\EXEPATH -ErrorAction SilentlyContinue
    & $exe @Arguments
  } finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key], "Process") }
  }
}

# --- Launch spec (model / effort) --------------------------------------------
# Fresh launches and Claude resume use the same saved model / effort values.
$script:MycmuxLaunchModel = ""
$script:MycmuxLaunchEffort = ""

function Get-MycmuxLaunchSpecValue {
  param([string]$Value)
  if ([string]::IsNullOrWhiteSpace($Value)) { return "" }
  $trimmed = $Value.Trim()
  # The value lands on a command line, so it must not be mistakable for a flag.
  # Mirrors sanitizeLaunchSpecValue in src/lib/agentCatalog.ts.
  # `/` is allowed for claude-codex's gateway picker ids (anthropic/gateway/...).
  # -cnotmatch: a case-insensitive match lets letters that fold to ASCII
  # (the Kelvin sign) through, which the other three checks refuse.
  if ($trimmed -cnotmatch '^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$') { return "" }
  return $trimmed
}

# Read once at startup and clear: this host runs -NoExit and outlives the
# command it starts, so values left in the environment would silently re-apply
# the first pick to whatever is launched next.
function Read-MycmuxLaunchSpecFromEnv {
  $script:MycmuxLaunchModel = Get-MycmuxLaunchSpecValue $env:MYCMUX_LAUNCH_MODEL
  $script:MycmuxLaunchEffort = Get-MycmuxLaunchSpecValue $env:MYCMUX_LAUNCH_EFFORT
  Remove-Item Env:\MYCMUX_LAUNCH_MODEL -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_LAUNCH_EFFORT -ErrorAction SilentlyContinue
  # A skill call reaches the CLI as its first prompt, through cmd.exe for a
  # .cmd shim, so only name characters pass.
  $script:MycmuxLaunchSkill = if ($env:MYCMUX_LAUNCH_SKILL -cmatch '^/[\p{L}\p{M}\p{N}_:.-]{1,127}\z') { $env:MYCMUX_LAUNCH_SKILL } else { "" }
  Remove-Item Env:\MYCMUX_LAUNCH_SKILL -ErrorAction SilentlyContinue
}

function Add-MycmuxLaunchSpecToCommandArray {
  param([string[]]$Command)
  if (-not $Command -or $Command.Count -eq 0) { return $Command }
  $model = $script:MycmuxLaunchModel
  $effort = $script:MycmuxLaunchEffort
  if (-not $model -and -not $effort) { return $Command }

  $leaf = Get-MycmuxCommandLeaf $Command[0]
  $extra = @()
  if ($leaf -eq "claude" -or $leaf -eq "claude-codex") {
    if ($model) { $extra += @("--model", $model) }
    if ($effort) { $extra += @("--effort", $effort) }

  } elseif ($leaf -eq "codex") {
    if ($model) { $extra += @("--model", $model) }
    # codex has no native effort flag; reasoning effort is a config override.
    if ($effort) { $extra += @("-c", "model_reasoning_effort=$effort") }
  } elseif ($leaf -eq "grok") {
    if ($model) { $extra += @("--model", $model) }
    if ($effort) { $extra += @("--reasoning-effort", $effort) }
  } elseif ($leaf -eq "agy") {
    if ($model) { $extra += @("--model", $model) }
    if ($effort) { $extra += @("--effort", $effort) }
  } elseif ($leaf -eq "cursor-agent") {
    if ($model) { $extra += @("--model", $model) }
  } elseif ($leaf -eq "omp") {
    if ($model) { $extra += @("--model", $model) }
    if ($effort) { $extra += @("--thinking", $effort) }
  } else {
    return $Command
  }
  if ($extra.Count -eq 0) { return $Command }

  # Flags go right after the executable, never at the end: `codex resume <id>`
  # takes a positional argument that a trailing flag would swallow.
  $rest = @()
  if ($Command.Count -gt 1) { $rest = $Command[1..($Command.Count - 1)] }
  return @($Command[0]) + $extra + $rest
}

function Start-MycmuxDispatchGuard {
  # Keep the session-dispatch guard (dispatch_guard.py, shipped in the Claude skill
  # pack) alive whenever an agent TUI starts in a pane. `ensure` is idempotent (it
  # exits at once when a guard already holds the lease) and runs detached, so a
  # missing or broken guard can never delay or break the launch. MYCMUX_DISPATCH_GUARD=off
  # opts out. Mirrors __mycmux_ensure_dispatch_guard in launcher.sh.
  param([Parameter(Mandatory = $true)][string]$Executable)
  try {
    if ($env:MYCMUX_DISPATCH_GUARD -eq "off") { return }
    $name = [System.IO.Path]::GetFileNameWithoutExtension($Executable).ToLowerInvariant()
    if (@("claude", "claude-codex", "codex", "grok") -notcontains $name) { return }
    if ([string]::IsNullOrWhiteSpace($HOME)) { return }
    $guard = Join-Path $HOME ".claude\skills\session-dispatch\scripts\dispatch_guard.py"
    if (-not (Test-Path -LiteralPath $guard)) { return }
    $python = $null
    foreach ($candidate in @("pythonw", "python")) {
      $found = Get-Command $candidate -ErrorAction SilentlyContinue
      if ($found) { $python = $found.Source; break }
    }
    if (-not $python) { return }
    Start-Process -FilePath $python -ArgumentList @("-X", "utf8", "`"$guard`"", "ensure") -WindowStyle Hidden -ErrorAction Stop | Out-Null
  } catch { }
}

function Invoke-MycmuxCommandArray {
  param([Parameter(Mandatory = $true)][string[]]$Command)
  if ($Command.Count -eq 0) {
    return
  }
  if (($Command -join " ") -like "*fugu*") {
    Import-MycmuxUserEnvIfMissing "FUGU_API_KEY"
  }
  $exe = $Command[0]
  $args = @()
  if ($Command.Count -gt 1) {
    $args = $Command[1..($Command.Count - 1)]
  }
  # Guarded lookup: contract tests load this function on its own, and a launcher
  # without the guard helper must still start the agent.
  if (Get-Command Start-MycmuxDispatchGuard -ErrorAction SilentlyContinue) {
    Start-MycmuxDispatchGuard -Executable $exe
  }
  & $exe @args
}

function Invoke-MycmuxHandoffFromEnv {
  $handoffKind = $env:MYCMUX_HANDOFF
  $handoffFile = $env:MYCMUX_HANDOFF_PROMPT_FILE
  $handoffFrom = $env:MYCMUX_HANDOFF_FROM
  $handoffFromSession = $env:MYCMUX_HANDOFF_FROM_SESSION
  $handoffLaunchKind = $env:MYCMUX_HANDOFF_LAUNCH_KIND
  $handoffPromptText = $env:MYCMUX_HANDOFF_PROMPT_TEXT
  # Env: is case-insensitive on Windows. Consume even incomplete launch state.
  Remove-Item Env:\MYCMUX_HANDOFF -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_HANDOFF_PROMPT_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_HANDOFF_FROM -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_HANDOFF_FROM_SESSION -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_HANDOFF_LAUNCH_KIND -ErrorAction SilentlyContinue
  Remove-Item Env:\MYCMUX_HANDOFF_PROMPT_TEXT -ErrorAction SilentlyContinue
  if (-not $handoffKind) {
    return $false
  }
  if ($handoffPromptText -and -not $handoffFile) {
    # A declared tab carries its prompt as text; every CLI here reads it from a file.
    $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
    $promptDir = Join-Path $runtimeDir 'agent-prompts'
    [IO.Directory]::CreateDirectory($promptDir) | Out-Null
    $handoffFile = Join-Path $promptDir "declared-$([guid]::NewGuid().ToString('N')).md"
    [IO.File]::WriteAllText($handoffFile, $handoffPromptText, [Text.UTF8Encoding]::new($false))
  }
  $script:MycmuxPendingLaunchKind = if ($handoffLaunchKind -eq "new") { "new" } else { "handoff" }
  # No double quotes: PowerShell 5.1 splits such an argument at a space in the path.
  $bootstrap = if ($handoffLaunchKind -eq "new") {
    "Read '$handoffFile' and follow the instructions in it."
  } else {
    "Handoff from previous session. Read '$handoffFile' and continue from where it left off."
  }
  # A handoff pane starts a brand new agent session, so it must get its own id
  # the same way the normal launch path does. Writing the *source* pane id here
  # (the old "<kind>-handoff:<pane>" mapping) left the pane with no real session
  # id, so restore fell back to `--continue` and adopted another tab's
  # conversation in the same cwd. Mirrors the handoff branch in launcher.sh.
  switch -Wildcard ($handoffKind) {
    "cursor" {
      # Pass a file reference as one positional argument, never as shell code.
      if ($handoffLaunchKind -ne "new" -or -not $handoffFile -or $handoffFile -match '[&|<>^%"`\r\n]') {
        Write-Host "Cursor: unsupported instruction file path."
        return $true
      }
      $command = Add-MycmuxLaunchSpecToCommandArray @("cursor-agent", "--", "Read the UTF-8 instruction file at $handoffFile and follow its instructions.")
      Invoke-MycmuxCursor -Arguments $command[1..($command.Count - 1)]
      return $true
    }
    "claude" {
      $sid = Get-MycmuxStableSessionId (Get-MycmuxClaudeProjectDir)
      if ([string]::IsNullOrWhiteSpace($sid)) {
        Start-MycmuxSessionTracking $env:MYCMUX_PANE_SESSION_ID "claude" (Get-MycmuxClaudeProjectDir)
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude", "--allow-dangerously-skip-permissions", "--permission-mode", "auto", $bootstrap))
      } else {
        if (-not (Write-MycmuxClaudeLaunchRecord $sid)) { return $true }
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude" $sid
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude", "--session-id", $sid, "--allow-dangerously-skip-permissions", "--permission-mode", "auto", $bootstrap))
      }
      return $true
    }
    "codex" {
      # codex has no --session-id flag, so the real id can only be learned after
      # the fact from the rollout log it writes.
      Start-MycmuxSessionTracking $env:MYCMUX_PANE_SESSION_ID "codex" $null
      Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("codex", "--no-alt-screen", $bootstrap))
      return $true
    }
    "grok" {
      $sid = Get-MycmuxGrokSessionId
      if ([string]::IsNullOrWhiteSpace($sid)) {
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("grok", "--no-alt-screen", "--permission-mode", "auto", $bootstrap))
      } else {
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "grok" $sid
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("grok", "--no-alt-screen", "--session-id", $sid, "--permission-mode", "auto", $bootstrap))
      }
      return $true
    }
    "claude-codex" {
      if (-not (Test-MycmuxClaudeCodexRegistersId @())) {
        Start-MycmuxSessionTracking $env:MYCMUX_PANE_SESSION_ID "claude-codex" (Get-MycmuxClaudeCodexProjectDir)
      }
      Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude-codex", $bootstrap))
      return $true
    }
    "agy" {
      # agy keeps no conversation id, so there is nothing to map. It has no hook
      # wrapper to consume the launch kind either.
      $command = Add-MycmuxLaunchSpecToCommandArray @("agy", "-i", $bootstrap)
      try {
        Invoke-MycmuxWithNoColorGuard -Leaf "agy" -Action { Invoke-MycmuxCommandArray -Command $command }
      } finally {
        $script:MycmuxPendingLaunchKind = $null
      }
      return $true
    }
  }
  $script:MycmuxPendingLaunchKind = $null
  return $true
}

# BEGIN CODEX RESTORE HELPERS
function Write-MycmuxCodexRestoreReport {
  param([string]$Outcome, [string]$Reason)
  $script:MycmuxCodexReportWritten = $false
  $paneId = $env:MYCMUX_PANE_SESSION_ID
  if (-not $paneId -or $paneId -notmatch '^[a-zA-Z0-9_.-]+$' -or $paneId -in @('.', '..')) { return }
  $tabId = if ($env:MYCMUX_TAB_ID -match '^[0-9a-fA-F-]{36}$') { $env:MYCMUX_TAB_ID } else { '' }
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
  try {
    $directory = Join-Path $runtimeDir 'pane-sessions'
    New-Item -ItemType Directory -Path $directory -Force -ErrorAction Stop | Out-Null
    $path = Join-Path $directory "$paneId.codex-restore.json"
    if (Test-Path -LiteralPath $path -PathType Container) { return }
    $json = @{ generation = $script:MycmuxCodexReportGeneration; tab_id = $tabId; outcome = $Outcome; reason = $Reason } | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText("$path.tmp-$PID", $json, (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath "$path.tmp-$PID" -Destination $path -Force -ErrorAction Stop
    $script:MycmuxCodexReportWritten = $true
  } catch { }
}

function Remove-MycmuxCodexRestoreMapping {
  $runtimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME '.mycmux' }
  foreach ($id in @($env:MYCMUX_PANE_SESSION_ID, $env:MYCMUX_TAB_ID)) {
    if ($id -and $id -match '^[a-zA-Z0-9_.-]+$' -and $id -notin @('.', '..')) {
      Remove-Item -LiteralPath (Join-Path $runtimeDir "pane-sessions\$id.txt") -ErrorAction SilentlyContinue
    }
  }
}

function Invoke-MycmuxCodexRestoreCommand {
  param([string[]]$Command)
  $script:MycmuxCodexInvoked = $false
  $script:MycmuxCodexExitCode = 0
  # Make invocation errors terminating locally under the launcher's Continue
  # policy. Native nonzero exit codes still do not throw in Windows PS 5.1.
  $previousErrorActionPreference = $ErrorActionPreference
  $ErrorActionPreference = 'Stop'
  try {
    $env:MYCMUX_LAUNCH_KIND = $script:MycmuxPendingLaunchKind
    $global:LASTEXITCODE = 0
    Invoke-MycmuxCommandArray -Command $Command
    $script:MycmuxCodexInvoked = $true
    $script:MycmuxCodexExitCode = $global:LASTEXITCODE
  } catch [System.Management.Automation.CommandNotFoundException] {
    $script:MycmuxCodexExitCode = 127
  } catch [System.Management.Automation.ApplicationFailedException] {
    $script:MycmuxCodexExitCode = 126
  } catch [System.ComponentModel.Win32Exception] {
    $script:MycmuxCodexExitCode = 126
  } catch {
    # Interrupted pipelines and provider/application errors are not evidence
    # that no CLI started. Do not replay them as a fresh conversation.
    $script:MycmuxCodexInvoked = $true
    $script:MycmuxCodexExitCode = 1
  } finally {
    $ErrorActionPreference = $previousErrorActionPreference
    Remove-Item Env:\MYCMUX_LAUNCH_KIND -ErrorAction SilentlyContinue
  }
}

function Invoke-MycmuxCodexRestore {
  param([string[]]$ResumeCommand, [string[]]$FreshCommand)
  $requestedId = $env:MYCMUX_SESSION_ID
  $fromList = $env:MYCMUX_LAUNCH_KIND -eq 'list-resume'
  $reason = $env:MYCMUX_CODEX_RESTORE_REASON
  $script:MycmuxCodexReportGeneration = $env:MYCMUX_CODEX_RESTORE_GENERATION
  foreach ($key in @('MYCMUX_RESUME', 'MYCMUX_SESSION_ID', 'MYCMUX_AGENT_KIND', 'MYCMUX_RESUME_FORK', 'MYCMUX_CODEX_RESTORE_REASON', 'MYCMUX_CODEX_RESTORE_GENERATION', 'MYCMUX_LAUNCH_KIND', 'MYCMUX_LAUNCH_TARGET')) {
    Remove-Item "Env:\$key" -ErrorAction SilentlyContinue
  }
  if (-not $reason) {
    if ([string]::IsNullOrWhiteSpace($requestedId)) { $reason = 'missing-id' }
    elseif ($requestedId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$') { $reason = 'malformed-id' }
  }
  if (-not $reason) {
    $script:MycmuxPendingLaunchKind = 'resume'
    Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID 'codex' $requestedId
    if (-not $ResumeCommand) { $ResumeCommand = @('codex', 'resume', '--no-alt-screen', $requestedId) }
    Invoke-MycmuxCodexRestoreCommand -Command $ResumeCommand
    if ($script:MycmuxCodexInvoked) {
      if ($script:MycmuxCodexExitCode -eq 0) { Write-MycmuxCodexRestoreReport 'completed' 'cli-exit' }
      else {
        Write-MycmuxCodexRestoreReport 'exited' 'cli-exit'
        Write-Host "  Codex が終了しました（終了コード $($script:MycmuxCodexExitCode)）。シェルに戻ります。"
      }
      if (-not $script:MycmuxCodexReportWritten) {
        Write-Host '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
      }
      $script:MycmuxPendingLaunchKind = $null
      return
    }
    $reason = 'spawn-failed'
  }
  if ($env:MYCMUX_ACCOUNT_HOME_KIND -eq 'codex') {
    Write-Host '  このタブのアカウントで Codex を起動できませんでした（codex コマンドが見つからないか、実行できません）。ほかのアカウントでは起動していません。codex コマンドを直してから、このタブを開き直してください。'
    $script:MycmuxPendingLaunchKind = $null
    return
  }
  if ($fromList) {
    if ($reason -eq 'spawn-failed') { Write-Host '  Codex を起動できませんでした。設定を確認して、一覧からもう一度開いてください。' }
    else { Write-Host '  この会話の記録が見つかりません。一覧を更新してください。' }
    $script:MycmuxPendingLaunchKind = $null
    return
  }
  Remove-MycmuxCodexRestoreMapping
  Write-MycmuxCodexRestoreReport 'downgrade' $reason
  if (-not $script:MycmuxCodexReportWritten) {
    Write-Host '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
    $script:MycmuxPendingLaunchKind = $null
    return
  }
  Write-Host '  前の会話を開けませんでした。新しい会話を始めます。'
  $script:MycmuxPendingLaunchKind = 'new'
  if (Get-Command Start-MycmuxSessionTracking -ErrorAction SilentlyContinue) {
    Start-MycmuxSessionTracking $env:MYCMUX_PANE_SESSION_ID 'codex' $null
  }
  if (-not $FreshCommand) { $FreshCommand = @('codex', '--no-alt-screen') }
  Invoke-MycmuxCodexRestoreCommand -Command $FreshCommand
  if (-not $script:MycmuxCodexInvoked -or $script:MycmuxCodexExitCode -ne 0) {
    Write-MycmuxCodexRestoreReport 'fresh-failed' $reason
    Write-Host "  新しい会話も続けられませんでした（終了コード $($script:MycmuxCodexExitCode)）。シェルに戻ります。"
  } else {
    Write-MycmuxCodexRestoreReport 'fresh-completed' $reason
  }
  if (-not $script:MycmuxCodexReportWritten) {
    Write-Host '  Codex の会話を開き直した結果を記録できませんでした。シェルに戻ります。'
  }
  $script:MycmuxPendingLaunchKind = $null
}
# END CODEX RESTORE HELPERS

# Grok shows recent sessions at startup. --continue would open the newest one.
function Invoke-MycmuxGrokPicker {
  $script:MycmuxPendingLaunchKind = "grok-picker"
  try {
    Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("grok", "--no-alt-screen", "--permission-mode", "auto"))
  } finally {
    $script:MycmuxPendingLaunchKind = $null
  }
}

function Invoke-MycmuxResumeFromEnv {
  if ($env:MYCMUX_CODEX_RESTORE_REASON -and (-not $env:MYCMUX_RESUME -or $env:MYCMUX_RESUME -eq 'codex') -and (-not $env:MYCMUX_LAUNCH_TARGET -or $env:MYCMUX_LAUNCH_TARGET -eq 'codex')) {
    Invoke-MycmuxCodexRestore
    return $true
  }
  if (-not $env:MYCMUX_RESUME) {
    return $false
  }
  $fromList = $env:MYCMUX_LAUNCH_KIND -eq 'list-resume' -and $env:MYCMUX_RESUME -ne 'codex'
  if ($fromList) {
    $env:MYCMUX_LAUNCH_KIND = $null
    if (-not $env:MYCMUX_SESSION_ID) {
      Write-Host '  この会話の記録が見つかりません。一覧を更新してください。'
      return $true
    }
  }
  $script:MycmuxPendingLaunchKind = "resume"
  switch -Wildcard ($env:MYCMUX_RESUME) {
    "claude-codex*" {
      if ($env:MYCMUX_SESSION_ID) {
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude-codex" $env:MYCMUX_SESSION_ID
        # Like claude, resume from the folder the conversation started in.
        if (-not (Set-MycmuxClaudeResumeLocation $env:MYCMUX_SESSION_ID -ClaudeCodex) -and $fromList) {
          Write-Host '  この会話の記録が見つかりません。一覧を更新してください。'
          $script:MycmuxPendingLaunchKind = $null
          return $true
        }
        $resume = @("claude-codex") + @(Get-MycmuxClaudeCodexBackendArgs $env:MYCMUX_SESSION_ID) + @("--resume", $env:MYCMUX_SESSION_ID)
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray $resume)
      } else {
        $script:MycmuxPendingLaunchKind = "new"
        if (-not (Test-MycmuxClaudeCodexRegistersId @())) {
          Start-MycmuxSessionTracking $env:MYCMUX_PANE_SESSION_ID "claude-codex" (Get-MycmuxClaudeCodexProjectDir)
        }
        Write-Host "  前の会話を開けませんでした。新しい会話を始めます。"
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude-codex"))
      }
      return $true
    }
    "claude*" {
      if ($env:MYCMUX_SESSION_ID -and (Set-MycmuxClaudeResumeLocation $env:MYCMUX_SESSION_ID)) {
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude" $env:MYCMUX_SESSION_ID
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude", "--allow-dangerously-skip-permissions", "--permission-mode", "auto", "--resume", $env:MYCMUX_SESSION_ID))
      } elseif ($fromList) {
        Write-Host '  この会話の記録が見つかりません。一覧を更新してください。'
        $script:MycmuxPendingLaunchKind = $null
      } else {
        $script:MycmuxPendingLaunchKind = "new"
        Write-Host "  前の会話を開けませんでした。新しい会話を始めます。"
        $sid = Get-MycmuxStableSessionId (Get-MycmuxClaudeProjectDir) -Fresh
        if (-not (Write-MycmuxClaudeLaunchRecord $sid -ResumeFallback)) { return $true }
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "claude" $sid
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("claude", "--allow-dangerously-skip-permissions", "--permission-mode", "auto", "--session-id", $sid))
      }
      return $true
    }
    "codex*" {
      Invoke-MycmuxCodexRestore
      return $true
    }
    "grok*" {
      if ($env:MYCMUX_SESSION_ID) {
        Write-MycmuxSessionMapping $env:MYCMUX_PANE_SESSION_ID "grok" $env:MYCMUX_SESSION_ID
        Invoke-MycmuxCommandArray -Command (Add-MycmuxLaunchSpecToCommandArray @("grok", "--no-alt-screen", "--permission-mode", "auto", "--resume", $env:MYCMUX_SESSION_ID))
      } else {
        Invoke-MycmuxGrokPicker
      }
      return $true
    }
  }
  $script:MycmuxPendingLaunchKind = $null
  return $true
}

$Options = @(
  New-MycmuxOption "Claude Code" @("claude", "--allow-dangerously-skip-permissions", "--permission-mode", "auto") "claude" "claude"
  New-MycmuxOption "Codex" @("codex", "--no-alt-screen") "codex" "codex"
  New-MycmuxOption "claude-codex" @("claude-codex", "--backend", "gpt") "claude-codex" "claude-codex"
  New-MycmuxOption "Grok" @("grok", "--no-alt-screen", "--permission-mode", "auto") "grok" "grok"
  New-MycmuxOption "claude-codex (Open Models)" @("claude-codex", "--backend", "fcc") "claude-codex" "claude-codex-open"
  # Gemini CLI was sunset for individual accounts on 2026-06-18; agy (Antigravity CLI) replaces it
  New-MycmuxOption "agy" @("agy") $null "agy"
  New-MycmuxOption "Hermes" @("$env:LOCALAPPDATA\hermes\bin\hermes.exe") $null "hermes"
  New-MycmuxOption "Oh My Pi" @("$env:LOCALAPPDATA\omp\omp.exe", "--allow-home") $null "omp"
  # Not processes: these open a web tab through the socket, handled before exec.
  New-MycmuxOption "ChatGPT (Web)" @("__web_chatgpt__") $null
  New-MycmuxOption "Gemini (Web)" @("__web_gemini__") $null
  New-MycmuxOption "Grok (Web)" @("__web_grok__") $null
  New-MycmuxOption "Claude.ai (Web)" @("__web_claude__") $null
  New-MycmuxOption "NotebookLM (Web)" @("__web_notebooklm__") $null
  New-MycmuxOption "Browser (Web)" @("__web_browser__") $null
  New-MycmuxOption "Claude Code (resume)" @("claude", "--allow-dangerously-skip-permissions", "--permission-mode", "auto", "--resume") "claude"
  New-MycmuxOption "Codex (resume)" @("codex", "resume", "--no-alt-screen") "codex"
  New-MycmuxOption "claude-codex (resume)" @("claude-codex", "--resume") "claude-codex"
  New-MycmuxOption "Grok (resume)" @("__grok_picker__") "grok"
  New-MycmuxOption "Custom..." @("__custom__") $null
  # Append so every existing agent/resume shortcut keeps its index.
  New-MycmuxOption "ChatGPT dots (Web)" @("__web_dots__") $null
  New-MycmuxOption "Grok Bot (アプリ)" @("__app_grokbot__") $null
  New-MycmuxOption "Cursor" @("cursor-agent") $null "cursor"
  New-MycmuxOption "agy (resume)" @("agy", "--continue") $null
)

function New-MycmuxModelChoice {
  param([Parameter(Mandatory = $true)][string]$Label, [Parameter(Mandatory = $true)][string]$Value)
  [pscustomobject]@{ Label = $Label; Value = $Value }
}

# What the launch-spec menu offers per target. Mirrors AGENT_CATALOG in
# src/lib/agentCatalog.ts -- tests/test_launcher_catalog_contract.py fails when
# the two lists drift, which is the whole reason the GUI list is a catalog now.
$ClaudeModels = @(
  New-MycmuxModelChoice "Fable (flagship)" "fable"
  New-MycmuxModelChoice "Opus" "opus"
  New-MycmuxModelChoice "Sonnet" "sonnet"
  New-MycmuxModelChoice "Haiku" "haiku"
)
# Codex CLI 0.177.1 models_cache.json (visibility=list), verified 2026-12-12.
# 0.172.0 does not list gpt-6.3-astra and the ChatGPT backend refuses it there.
# gpt-5.6-sol/terra are hidden there now; they stay so saved choices keep a row.
$CodexModels = @(
  New-MycmuxModelChoice "Astra (6.3)" "gpt-6.3-astra"
  New-MycmuxModelChoice "Sol (6.2)" "gpt-6.2-sol"
  New-MycmuxModelChoice "Astra (6.2)" "gpt-6.2-astra"
  New-MycmuxModelChoice "Terra (6.1)" "gpt-6.1-terra"
  New-MycmuxModelChoice "Sol (6.1)" "gpt-6.1-sol"
  New-MycmuxModelChoice "Astra (6 flagship)" "gpt-6-astra"
  New-MycmuxModelChoice "Sol (6)" "gpt-6-sol"
  New-MycmuxModelChoice "Luna (6 light)" "gpt-6-luna"
  New-MycmuxModelChoice "Sol (5.6)" "gpt-5.6-sol"
  New-MycmuxModelChoice "Terra (5.6)" "gpt-5.6-terra"
  New-MycmuxModelChoice "Luna (5.6)" "gpt-5.6-luna"
)
# agy 1.6.3: agy models, verified 2026-12-23.
$AgyModels = @(
  New-MycmuxModelChoice "Gemini 4 Neon (High)" "gemini-4-neon-high"
  New-MycmuxModelChoice "Gemini 4 Neon (XHigh)" "gemini-4-neon-xhigh"
  New-MycmuxModelChoice "Gemini 4 Neon (Medium)" "gemini-4-neon-medium"
  New-MycmuxModelChoice "Gemini 4 Neon (Low)" "gemini-4-neon-low"
  New-MycmuxModelChoice "Gemini 4 Carbon (Medium)" "gemini-4-carbon-medium"
  New-MycmuxModelChoice "Gemini 4 Carbon (High)" "gemini-4-carbon-high"
  New-MycmuxModelChoice "Gemini 4 Carbon (Low)" "gemini-4-carbon-low"
  New-MycmuxModelChoice "Gemini Helium (High)" "gemini-helium-high"
  New-MycmuxModelChoice "Gemini Helium (XHigh)" "gemini-helium-xhigh"
  New-MycmuxModelChoice "Gemini Helium (Medium)" "gemini-helium-medium"
  New-MycmuxModelChoice "Gemini Helium (Low)" "gemini-helium-low"
  New-MycmuxModelChoice "Gemini 4 Hydrogen (High)" "gemini-4-hydrogen-high"
  New-MycmuxModelChoice "Gemini 4 Hydrogen (XHigh)" "gemini-4-hydrogen-xhigh"
  New-MycmuxModelChoice "Gemini 4 Hydrogen (Medium)" "gemini-4-hydrogen-medium"
  New-MycmuxModelChoice "Gemini 4 Hydrogen (Low)" "gemini-4-hydrogen-low"
  New-MycmuxModelChoice "Orchestrator (Neon)" "gemini-pro-orchestrator-neon"
  New-MycmuxModelChoice "Orchestrator (Carbon)" "gemini-pro-orchestrator"
  New-MycmuxModelChoice "Claude Opus 5.5 (Low)" "claude-opus-5-5-low"
  New-MycmuxModelChoice "Claude Opus 5.5 (Medium)" "claude-opus-5-5-medium"
  New-MycmuxModelChoice "Claude Opus 5.5 (High)" "claude-opus-5-5-high"
  New-MycmuxModelChoice "Claude Sonnet 5.5 (Low)" "claude-sonnet-5-5-low"
  New-MycmuxModelChoice "Claude Sonnet 5.5 (Medium)" "claude-sonnet-5-5-medium"
  New-MycmuxModelChoice "Claude Sonnet 5.5 (High)" "claude-sonnet-5-5-high"
)
# Grok Build 1.0.77: ~/.grok/models_cache.json, verified 2026-11-12.
$GrokModels = @(
  New-MycmuxModelChoice "Grok 4.7" "grok-4.7"
  New-MycmuxModelChoice "Grok 4.7 Fast" "grok-4.7-build-fast"
  New-MycmuxModelChoice "Grok 4.6" "grok-4.6"
  New-MycmuxModelChoice "Grok 4.5" "grok-4.5"
)
# omp 18.2.11: omp models openai-codex --no-extensions, verified 2026-11-18.
$OmpModels = @(
  New-MycmuxModelChoice "Luna (5.6)" "openai-codex/gpt-5.6-luna"
  New-MycmuxModelChoice "Sol (5.6)" "openai-codex/gpt-5.6-sol"
  New-MycmuxModelChoice "Terra (5.6)" "openai-codex/gpt-5.6-terra"
  New-MycmuxModelChoice "Astra (6 flagship)" "openai-codex/gpt-6-astra"
  New-MycmuxModelChoice "Luna (6 light)" "openai-codex/gpt-6-luna"
  New-MycmuxModelChoice "Sol (6)" "openai-codex/gpt-6-sol"
)
# cursor-agent 2026.10.19-6bbf2c4: cursor-agent models, verified 2026-11-18.
$CursorModels = @(
  New-MycmuxModelChoice "Auto" "auto"
  New-MycmuxModelChoice "Composer 2.5" "composer-2.5"
  New-MycmuxModelChoice "Composer 2.5 Fast" "composer-2.5-fast"
  New-MycmuxModelChoice "Claude Fable 5.2 1M High (NO ZDR)" "claude-fable-5-2-high"
  New-MycmuxModelChoice "Claude Fable 5.2 1M Max (NO ZDR)" "claude-fable-5-2-max"
  New-MycmuxModelChoice "Claude Opus 5.5 1M High" "claude-opus-5-5-high"
  New-MycmuxModelChoice "Claude Opus 5.5 1M Max" "claude-opus-5-5-max"
  New-MycmuxModelChoice "Claude Sonnet 5.5 High" "claude-sonnet-5-5-high"
  New-MycmuxModelChoice "Claude Sonnet 5.5 Max" "claude-sonnet-5-5-max"
  New-MycmuxModelChoice "Claude Haiku 5.5 High No Thinking" "claude-haiku-5-5-high"
  New-MycmuxModelChoice "Claude Haiku 5.5 Max No Thinking" "claude-haiku-5-5-max"
  New-MycmuxModelChoice "GPT-5.6 Sol 1M High" "gpt-5.6-sol-high"
  New-MycmuxModelChoice "GPT-5.6 Sol 1M Extra High" "gpt-5.6-sol-xhigh"
  New-MycmuxModelChoice "GPT-5.6 Terra 1M High" "gpt-5.6-terra-high"
  New-MycmuxModelChoice "GPT-5.6 Terra 1M Max" "gpt-5.6-terra-max"
  New-MycmuxModelChoice "GPT-5.6 Luna 1M High" "gpt-5.6-luna-high"
  New-MycmuxModelChoice "Grok 4.7 Low" "grok-4.7-low"
  New-MycmuxModelChoice "Grok 4.7 Medium" "grok-4.7-medium"
  New-MycmuxModelChoice "Grok 4.7 High" "grok-4.7-high"
  New-MycmuxModelChoice "Grok 4.7 Extra High" "grok-4.7-xhigh"
  New-MycmuxModelChoice "Gemini 4 Carbon High" "gemini-4-carbon-high"
  New-MycmuxModelChoice "Gemini 4 Argon High" "gemini-4-argon-high"
  New-MycmuxModelChoice "Gemini 4 Hydrogen High" "gemini-4-hydrogen-high"
  New-MycmuxModelChoice "Gemini 4 Hydrogen Extra High" "gemini-4-hydrogen-xhigh"
  New-MycmuxModelChoice "Gemini 3.1 Pro" "gemini-3.1-pro"
)
$ClaudeEfforts = @("low", "medium", "high", "xhigh", "max")
$CodexEfforts = @("low", "medium", "high", "xhigh", "max", "ultra")
# Codex CLI 0.177.1 offers "persistent" (keep working on long-running tasks)
# only for these models; verified 2026-12-12.
$CodexPersistentModels = @("gpt-6.3-astra")
# Menu effort levels from agy 1.5.27 --help, verified 2026-12-09.
$AgyEfforts = @("low", "medium", "high", "xhigh", "max")
# Grok Build 1.0.77 models_cache.json, verified 2026-11-12.
$GrokEfforts = @("low", "medium", "high", "xhigh")
$OmpEfforts = @("low", "medium", "high", "xhigh", "max")

$LaunchSpecCatalog = @{
  "claude" = [pscustomobject]@{ Models = $ClaudeModels; Efforts = $ClaudeEfforts }
  "codex" = [pscustomobject]@{ Models = $CodexModels; Efforts = $CodexEfforts }
  "claude-codex" = [pscustomobject]@{ Models = $CodexModels; Efforts = $ClaudeEfforts }
  "grok" = [pscustomobject]@{ Models = $GrokModels; Efforts = $GrokEfforts }
  # The fcc backend's open models depend on the account; keep its type-in path.
  "claude-codex-open" = [pscustomobject]@{ Models = @(); Efforts = $ClaudeEfforts }
  "agy" = [pscustomobject]@{ Models = $AgyModels; Efforts = $AgyEfforts }
  # hermes picks provider+model with `hermes model`; mycmux passes no flags.
  "hermes" = [pscustomobject]@{ Models = @(); Efforts = @() }
  "omp" = [pscustomobject]@{ Models = $OmpModels; Efforts = $OmpEfforts }
  "cursor" = [pscustomobject]@{ Models = $CursorModels; Efforts = @() }
}

# claude-codex's model menu is its installed model table, not a list kept here:
# the rules match claude_codex_models.rs (src-tauri/src/commands) and
# tests/fixtures/claude_codex_models pins both to the same expected lists. The
# gpt, claude, fugu and OpenCode Go profiles plus the fcc profile's cloud
# open_router/ ids are what the proxy publishes to Claude Code's /model picker; an id with a
# slash only passes --model in the gateway spelling. Empty when the table
# cannot be read, and $CodexModels stays the menu then.
#
# Known, accepted differences from the Rust reader, all outside what
# claude-codex writes (UTF-8 JSON with lower-case keys): ConvertFrom-Json takes
# single-quoted or bare keys and UTF-16 files that serde_json refuses, and
# refuses keys that differ only in case, which serde_json takes.

# Case-sensitive, type-checked field read. PowerShell's own member access
# ignores case and unrolls arrays; serde_json does neither, and the two readers
# must accept the same shapes.
function Get-MycmuxJsonField {
  param($Object, [string]$Name)
  if ($Object -isnot [System.Management.Automation.PSCustomObject]) { return $null }
  foreach ($property in $Object.PSObject.Properties) {
    if ($property.Name -ceq $Name) {
      Write-Output -NoEnumerate $property.Value
      return
    }
  }
  return $null
}

# A label is shown in the menu, so control characters (escape sequences, line
# breaks) are dropped before it is trimmed.
function Get-MycmuxCleanLabel {
  param($Text)
  if ($Text -isnot [string]) { return "" }
  return ($Text -replace '\p{Cc}', '').Trim()
}

function Get-MycmuxClaudeCodexModelChoices {
  param([string]$Path)
  if (-not $Path) {
    $base = if ($env:CLAUDE_CODEX_HOME) { $env:CLAUDE_CODEX_HOME } else { [Environment]::GetFolderPath("UserProfile") }
    $Path = Join-Path $base ".claude-codex\config\models.json"
  }
  try {
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    $json = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json
  } catch {
    return @()
  }
  $backends = Get-MycmuxJsonField $json "backends"
  if ($backends -isnot [System.Management.Automation.PSCustomObject]) { return @() }
  $seen = New-Object "System.Collections.Generic.HashSet[string]"
  $choices = @()
  foreach ($route in @(@("gpt", "codex"), @("claude", "claude"), @("fugu", "fugu"), @("fcc", "fcc"), @("opencodego", "opencode-go"))) {
    $backend = Get-MycmuxJsonField $backends $route[0]
    $ids = Get-MycmuxJsonField $backend "availableModels"
    if ($ids -isnot [array]) { continue }
    $aliases = Get-MycmuxJsonField $backend "aliases"
    $display = Get-MycmuxJsonField $backend "display"
    foreach ($raw in $ids) {
      if ($raw -isnot [string]) { continue }
      $id = $raw.Trim()
      if ($route[0] -eq "fcc" -and -not $id.StartsWith("open_router/", [StringComparison]::Ordinal)) { continue }
      $value = if ($id.Contains("/")) { "anthropic/gateway/{0}/{1}" -f $route[1], $id } else { $id }
      if ($route[0] -eq "opencodego") {
        # Its ids already start with the family, and no other spelling is published.
        if (-not $id.StartsWith("opencode-go/", [StringComparison]::Ordinal) -or $id.Length -le 12) { continue }
        $value = "anthropic/gateway/$id"
      }
      if (-not $value -or (Get-MycmuxLaunchSpecValue $value) -cne $value) { continue }
      if (-not $seen.Add($value)) { continue }
      $label = ""
      foreach ($family in @("fable", "opus", "sonnet", "haiku")) {
        $aliasTarget = Get-MycmuxJsonField $aliases $family
        if ($aliasTarget -isnot [string] -or $aliasTarget -cne $id) { continue }
        $label = Get-MycmuxCleanLabel (Get-MycmuxJsonField $display ("{0}Name" -f $family))
        if ($label) { break }
      }
      if (-not $label) {
        $tail = ($id -split "/")[-1]
        $label = if ($tail) { $tail } else { $id }
      }
      $choices += New-MycmuxModelChoice $label $value
    }
  }
  return $choices
}

# Index-based, so inserting an option shifts everything after it. The two Fugu
# entries were dropped on 2026-08-29, ChatGPT (Web) took a slot after agy, and
# on 2026-09-03 four more web entries landed next to it -- every index below
# the web block moved by four.
$LaunchTargets = @{
  "claude" = $Options[0]
  "codex" = $Options[1]
  "claude-codex" = $Options[2]
  "grok" = $Options[3]
  "claude-codex-open" = $Options[4]
  "fcc" = $Options[4]
  "fcc-claude" = $Options[4]
  "agy" = $Options[5]
  # "gemini" stays on the Antigravity CLI: the web tab is "web-gemini".
  "gemini" = $Options[5]
  "antigravity" = $Options[5]
  "hermes" = $Options[6]
  "omp" = $Options[7]
  "chatgpt" = $Options[8]
  "web-chatgpt" = $Options[8]
  "web-gemini" = $Options[9]
  "gemini-web" = $Options[9]
  "web-grok" = $Options[10]
  "grok-web" = $Options[10]
  "web-claude" = $Options[11]
  "claude-web" = $Options[11]
  "claude-ai" = $Options[11]
  "web-notebooklm" = $Options[12]
  "notebooklm" = $Options[12]
  "web-browser" = $Options[13]
  "claude-resume" = $Options[14]
  "codex-resume" = $Options[15]
  "claude-codex-resume" = $Options[16]
  "grok-resume" = $Options[17]
  "custom" = $Options[18]
  "web-dots" = $Options[19]
  "app-grokbot" = $Options[20]
  "cursor" = $Options[21]
  "agy-resume" = $Options[22]
}

function Invoke-MycmuxCustomCommand {
  Clear-Host
  Write-Host "  Command: (e.g. claude --resume sid:xxx, codex resume --last)"
  Write-Host ""
  $cmd = Read-Host "  >"
  if ([string]::IsNullOrWhiteSpace($cmd)) {
    return
  }
  $cmd = Add-MycmuxClaudeSessionIdToCommandText $cmd
  if (-not $cmd) { return }
  $cmd = Add-MycmuxGrokSessionIdToCommandText $cmd
  Start-MycmuxCommandSessionTracking $cmd $env:MYCMUX_PANE_SESSION_ID
  $leaf = ($cmd -split '\s+', 2)[0]
  if ((Get-MycmuxCommandLeaf $leaf) -in @("claude", "claude-codex", "codex", "grok")) {
    $script:MycmuxPendingLaunchKind = "new"
  }
  Invoke-MycmuxWithNoColorGuard -Leaf $leaf -Action { Invoke-Expression $cmd }
}

function Invoke-MycmuxWebTab {
  param([Parameter(Mandatory = $true)][string]$Preset)

  # A web tab is not a process, so there is nothing to exec here. Ask the
  # mycmux backend over the socket to open one in place of this tab: every other
  # launcher entry replaces the shell with the program picked, and web-open
  # --replace-anchor is how a tab that cannot host a PTY does the same. spawn
  # without --split lands on pane.spawn_tab, which has no web branch.
  Clear-Host
  $cli = Join-Path $HOME "cmux-for-linux-dev-master\scripts\mycmux_agent_cli.py"
  if (-not (Test-Path $cli)) {
    Write-Host "  mycmux_agent_cli.py was not found:"
    Write-Host "    $cli"
    Write-Host ""
    Write-Host "  Press any key to return to the shell."
    [void][Console]::ReadKey($true)
    return
  }

  Write-Host "  Opening the $Preset web tab..."
  $prevEncoding = $env:PYTHONIOENCODING
  $env:PYTHONIOENCODING = "utf-8"
  try {
    $output = & python $cli web-open --preset $Preset --replace-anchor 2>&1
    $code = $LASTEXITCODE
  } finally {
    $env:PYTHONIOENCODING = $prevEncoding
  }

  if ($code -ne 0) {
    # Never swallow the reason: a silent no-op reads as "the launcher is broken".
    Write-Host ""
    Write-Host "  Could not open the web tab (exit $code):"
    foreach ($line in @($output)) { Write-Host "    $line" }
    Write-Host ""
    Write-Host "  Press any key to return to the shell."
    [void][Console]::ReadKey($true)
  }
}

function Get-MycmuxGrokBotLaunchPath {
  $protocol = "Registry::HKEY_CURRENT_USER\Software\Classes\grokbot"
  if (Test-Path -LiteralPath $protocol) {
    $registration = Get-ItemProperty -LiteralPath $protocol -Name "URL Protocol" -ErrorAction SilentlyContinue
    if ($null -ne $registration) { return "grokbot://" }
  }
  if ($env:LOCALAPPDATA) {
    $exe = Join-Path $env:LOCALAPPDATA "Programs\Grok Bot\Grok Bot.exe"
    if (Test-Path -LiteralPath $exe -PathType Leaf) { return $exe }
  }
  return $null
}

function Invoke-MycmuxGrokBot {
  $launchPath = Get-MycmuxGrokBotLaunchPath
  if ($launchPath) {
    try {
      if ($launchPath -eq "grokbot://") {
        Start-Process -FilePath $launchPath -ErrorAction Stop
      } else {
        Start-Process -FilePath $launchPath -ArgumentList "grokbot://" -ErrorAction Stop
      }
      Write-Host "Grok Bot のウィンドウを開きました。そちらで会話を続けてください。"
      return
    } catch {
      # A stale registration or executable must still return to the shell.
    }
  }
  Write-Host "Grok Bot を開けませんでした。まだインストールしていない場合は https://x.ai/bot から入手できます。"
}

function Invoke-MycmuxOption {
  param([Parameter(Mandatory = $true)]$Option)

  if ($null -eq $Option.Command) {
    return
  }

  if ($Option.Command[0] -eq "__custom__") {
    Invoke-MycmuxCustomCommand
    return
  }

  # One arm per pseudo command on purpose: a menu entry with no arm is a dead
  # button, and tests/test_web_pane_contract.py checks these pair up by name.
  if ($Option.Command[0] -eq "__app_grokbot__") {
    Invoke-MycmuxGrokBot
    return
  }
  if ($Option.Command[0] -eq "__web_dots__") {
    Invoke-MycmuxWebTab "dots"
    return
  }
  if ($Option.Command[0] -eq "__web_chatgpt__") {
    Invoke-MycmuxWebTab "chatgpt"
    return
  }
  if ($Option.Command[0] -eq "__web_gemini__") {
    Invoke-MycmuxWebTab "gemini"
    return
  }
  if ($Option.Command[0] -eq "__web_grok__") {
    Invoke-MycmuxWebTab "grok"
    return
  }
  if ($Option.Command[0] -eq "__web_claude__") {
    Invoke-MycmuxWebTab "claude"
    return
  }
  if ($Option.Command[0] -eq "__web_browser__") {
    Invoke-MycmuxWebTab "browser"
    return
  }
  if ($Option.Command[0] -eq "__web_notebooklm__") {
    Invoke-MycmuxWebTab "notebooklm"
    return
  }

  Clear-Host
  if ($Option.Target -eq "cursor") {
    $command = @(Add-MycmuxLaunchSpecToCommandArray $Option.Command)
    $cursorArgs = if ($command.Count -gt 1) { $command[1..($command.Count - 1)] } else { @() }
    Invoke-MycmuxCursor -Arguments $cursorArgs
    return
  }
  if ($Option.RequiredCommand -and -not (Test-MycmuxCommand $Option.RequiredCommand)) {
    Write-Host "  $($Option.RequiredCommand) was not found on PATH."
    Write-Host ""
    Write-Host "  Install it or choose another launcher item."
    Write-Host "  Press any key to return to the shell."
    [void][Console]::ReadKey($true)
    return
  }

  Write-Host "  Starting $($Option.Label)..."
  Write-Host ""
  if ($Option.Command[0] -eq "__grok_picker__") {
    Invoke-MycmuxGrokPicker
    return
  }
  if (($Option.Command -join " ") -like "*fugu*") {
    Import-MycmuxUserEnvIfMissing "FUGU_API_KEY"
  }
  $command = Add-MycmuxClaudeSessionIdToCommandArray $Option.Command
  if (-not $command) { return }
  $command = Add-MycmuxGrokSessionIdToCommandArray $command
  # @() keeps a one-word command (agy, hermes) from unrolling into a string,
  # whose [0] is its first letter.
  $command = @(Add-MycmuxLaunchSpecToCommandArray $command)
  $exe = $command[0]
  $optionArgs = @()
  if ($command.Count -gt 1) {
    $optionArgs = $command[1..($command.Count - 1)]
  }
  Start-MycmuxCommandSessionTracking ($command -join " ") $env:MYCMUX_PANE_SESSION_ID
  if ((Get-MycmuxCommandLeaf $exe) -in @("claude", "claude-codex", "codex", "grok")) {
    $script:MycmuxPendingLaunchKind = "new"
  }
  # Appended after the tracking above, which classifies a launch by its command text.
  if ($script:MycmuxLaunchSkill -and (Get-MycmuxCommandLeaf $exe) -in @("claude-codex", "grok")) {
    $optionArgs = @($optionArgs) + $script:MycmuxLaunchSkill
    $script:MycmuxLaunchSkill = ""
  }
  Invoke-MycmuxWithNoColorGuard -Leaf $exe -Action { & $exe @optionArgs }
}

function Draw-MycmuxMenu {
  param([Parameter(Mandatory = $true)][int]$Selected)
  Clear-Host
  Write-Host ""
  Write-Host "  Launch:"
  Write-Host ""
  for ($i = 0; $i -lt $Options.Count; $i++) {
    $num = $i + 1
    if ($i -eq $Selected) {
      Write-Host ("> {0}. {1}" -f $num, $Options[$i].Label)
    } else {
      Write-Host ("  {0}. {1}" -f $num, $Options[$i].Label)
    }
  }
  Write-Host ""
  Write-Host "  Up/Down or j/k move  Enter/number select  -> model  / custom  q shell"
}

# --- Launch-spec menu (model, then effort) ------------------------------------
# Reached with Right or m from the main menu, never by Enter or a number: the
# existing keys must start what they have always started. Each list leads with
# "(default)", so Enter twice is the same launch as before.

$MYCMUX_SPEC_DEFAULT = "__default__"
$MYCMUX_SPEC_TYPE_IN = "__type__"

# "" = nothing typed, take the default. $null = refused, go back to the list.
# launcher.sh's __spec_menu draws the same distinction; keep them in step.
function Read-MycmuxTypedSpecValue {
  param([Parameter(Mandatory = $true)][string]$Prompt)
  Clear-Host
  Write-Host ""
  Write-Host ("  {0}" -f $Prompt)
  Write-Host ""
  $typed = Read-Host "  >"
  if (-not $typed -or -not $typed.Trim()) { return "" }
  $value = Get-MycmuxLaunchSpecValue $typed
  if (-not $value) {
    Write-Host ""
    Write-Host "  Refused: start with a letter or digit, then letters, digits, . _ / - only (128 at most)."
    Start-Sleep -Milliseconds 1200
    return $null
  }
  return $value
}

# Returns the chosen value ("" for the default), or $null when the user backs
# out with Esc / Left / q.
function Show-MycmuxSpecMenu {
  param(
    [Parameter(Mandatory = $true)][string]$Title,
    [Parameter(Mandatory = $true)][AllowEmptyCollection()][object[]]$Choices,
    [string]$Note
  )
  $rows = @(, [pscustomobject]@{ Label = "(default)"; Value = $MYCMUX_SPEC_DEFAULT })
  foreach ($choice in $Choices) { $rows += $choice }
  $rows += [pscustomobject]@{ Label = "Type it in..."; Value = $MYCMUX_SPEC_TYPE_IN }

  $selected = 0
  $visibleRows = 12
  while ($true) {
    Clear-Host
    Write-Host ""
    Write-Host ("  {0}" -f $Title)
    if ($Note) { Write-Host ("  {0}" -f $Note) }
    Write-Host ""
    $first = [Math]::Max(0, $selected - $visibleRows + 1)
    $end = [Math]::Min($rows.Count, $first + $visibleRows)
    for ($i = $first; $i -lt $end; $i++) {
      $num = if ($rows[$i].Value -eq $MYCMUX_SPEC_TYPE_IN) { "0" } elseif ($i -lt 9) { [string]($i + 1) } else { "-" }
      $suffix = ""
      if ($rows[$i].Value -notin @($MYCMUX_SPEC_DEFAULT, $MYCMUX_SPEC_TYPE_IN) -and $rows[$i].Label -ne $rows[$i].Value) {
        $suffix = "  ($($rows[$i].Value))"
      }
      $line = "{0} {1}. {2}{3}" -f $(if ($i -eq $selected) { ">" } else { " " }), $num, $rows[$i].Label, $suffix
      Write-Host $line
    }
    Write-Host ""
    Write-Host "  Up/Down or j/k move  Enter/1-9 select  0 type in  Esc back"

    $key = [Console]::ReadKey($true)
    if ($key.Key -eq [ConsoleKey]::UpArrow -or $key.KeyChar -eq "k") {
      $selected--
      if ($selected -lt 0) { $selected = $rows.Count - 1 }
      continue
    }
    if ($key.Key -eq [ConsoleKey]::DownArrow -or $key.KeyChar -eq "j") {
      $selected++
      if ($selected -ge $rows.Count) { $selected = 0 }
      continue
    }
    if ($key.Key -eq [ConsoleKey]::Escape -or $key.Key -eq [ConsoleKey]::LeftArrow -or $key.KeyChar -eq "q") {
      return $null
    }
    if ($key.KeyChar -eq "0") {
      $selected = $rows.Count - 1
    } elseif ($key.KeyChar -match "^[1-9]$") {
      $index = [int]::Parse([string]$key.KeyChar) - 1
      if ($index -lt $rows.Count) { $selected = $index } else { continue }
    } elseif ($key.Key -ne [ConsoleKey]::Enter -and $key.Key -ne [ConsoleKey]::RightArrow) {
      continue
    }

    $value = $rows[$selected].Value
    if ($value -eq $MYCMUX_SPEC_DEFAULT) { return "" }
    if ($value -eq $MYCMUX_SPEC_TYPE_IN) {
      $typed = Read-MycmuxTypedSpecValue $Title
      if ($null -eq $typed) { continue }
      return $typed
    }
    $validated = Get-MycmuxLaunchSpecValue $value
    if (-not $validated) { return $null }
    return $validated
  }
}

# Fills in the model / effort for one menu row. $false means the user backed out
# and the main menu should stay open.
function Invoke-MycmuxLaunchSpecMenu {
  param([Parameter(Mandatory = $true)]$Option)
  if (-not $Option.Target -or -not $LaunchSpecCatalog.ContainsKey($Option.Target)) {
    return $false
  }
  $spec = $LaunchSpecCatalog[$Option.Target]
  $models = $spec.Models
  if ($Option.Target -eq "claude-codex") {
    $installed = @(Get-MycmuxClaudeCodexModelChoices)
    if ($installed.Count -gt 0) { $models = $installed }
  }

  $model = Show-MycmuxSpecMenu -Title ("{0} - model" -f $Option.Label) -Choices $models
  if ($null -eq $model) { return $false }

  $note = if ($model) { "model: $model" } else { "model: (default)" }
  $effortChoices = @()
  foreach ($effort in $spec.Efforts) {
    # An agy id that ends in its effort leaves nothing to choose.
    if ($Option.Target -eq "agy" -and $model -cmatch '-(low|medium|high|xhigh|max)$') { break }
    if ($Option.Target -eq "codex" -and $model -cin @("gpt-6-luna", "gpt-5.6-luna") -and $effort -eq "ultra") { continue }
    if ($Option.Target -eq "grok" -and $model -ceq "grok-4.5" -and $effort -eq "xhigh") { continue }
    $effortChoices += [pscustomobject]@{ Label = $effort; Value = $effort }
  }
  if ($Option.Target -eq "codex" -and $model -cin $CodexPersistentModels) {
    $effortChoices += [pscustomobject]@{ Label = "persistent"; Value = "persistent" }
  }
  $effort = Show-MycmuxSpecMenu -Title ("{0} - effort" -f $Option.Label) -Choices $effortChoices -Note $note
  if ($null -eq $effort) { return $false }

  $script:MycmuxLaunchModel = $model
  $script:MycmuxLaunchEffort = $effort
  return $true
}

Read-MycmuxLaunchSpecFromEnv
if ($null -ne $script:MycmuxTerminalCommand -or
    ($env:MYCMUX_LAUNCH_TARGET -and -not $LaunchTargets.ContainsKey($env:MYCMUX_LAUNCH_TARGET))) {
  $script:MycmuxTerminalCommand = $null
  [Environment]::SetEnvironmentVariable("MYCMUX_LAUNCH_TARGET", $null, "Process")
  Write-Warning "Invalid launcher target or terminal command."
  return
}

if (Invoke-MycmuxHandoffFromEnv) {
  return
}

if (Invoke-MycmuxResumeFromEnv) {
  return
}

if ($env:MYCMUX_LAUNCH_TARGET -and $LaunchTargets.ContainsKey($env:MYCMUX_LAUNCH_TARGET)) {
  Invoke-MycmuxOption $LaunchTargets[$env:MYCMUX_LAUNCH_TARGET]
  return
}

$selected = 0
while ($true) {
  Draw-MycmuxMenu $selected
  $key = [Console]::ReadKey($true)

  if ($key.Key -eq [ConsoleKey]::UpArrow -or $key.KeyChar -eq "k") {
    $selected--
    if ($selected -lt 0) { $selected = $Options.Count - 1 }
    continue
  }

  if ($key.Key -eq [ConsoleKey]::DownArrow -or $key.KeyChar -eq "j") {
    $selected++
    if ($selected -ge $Options.Count) { $selected = 0 }
    continue
  }

  # Right or m picks a model and an effort for this row before launching it.
  # Enter and the number keys are deliberately untouched: they have to start
  # what they have always started, at whatever the CLI defaults to.
  if ($key.Key -eq [ConsoleKey]::RightArrow -or $key.Key -eq [ConsoleKey]::M) {
    if (Invoke-MycmuxLaunchSpecMenu $Options[$selected]) { break }
    continue
  }

  if ($key.Key -eq [ConsoleKey]::Enter) {
    break
  }

  if ($key.Key -eq [ConsoleKey]::Q -or $key.KeyChar -eq "q") {
    Clear-Host
    return
  }

  if ($key.KeyChar -eq "/") {
    $selected = [Array]::IndexOf($Options, $LaunchTargets["custom"])
    break
  }

  if ($key.KeyChar -eq "0") {
    if ($Options.Count -ge 10) {
      $selected = 9
      break
    }
  }

  if ($key.KeyChar -match "^[1-9]$") {
    $index = [int]::Parse([string]$key.KeyChar) - 1
    if ($index -lt $Options.Count) {
      $selected = $index
      break
    }
  }
}

Invoke-MycmuxOption $Options[$selected]

$localRuntimeDir = if ($env:MYCMUX_RUNTIME_DIR) { $env:MYCMUX_RUNTIME_DIR } else { Join-Path $HOME ".mycmux" }
$localHook = Join-Path $localRuntimeDir "bin\launcher.local.ps1"
if (Test-Path $localHook) { . $localHook }
