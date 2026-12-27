param([string]$Name, [string]$Exe, [int]$Port)
$ErrorActionPreference = 'Stop'
if ($Name -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'Invalid isolated profile' }
foreach ($item in @(Get-ChildItem Env:)) {
  if ($item.Name -match '^(CLAUDE|MYCMUX_|BASH_FUNC_|CODEX_|FUGU_|OPENAI_|ANTHROPIC_)') {
    Remove-Item -LiteralPath "Env:$($item.Name)" -ErrorAction SilentlyContinue
  }
}
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port --remote-allow-origins=*"
$launcher = Join-Path $PSScriptRoot 'test-profile.ps1'
if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) {
  $launcher = Join-Path $PSScriptRoot '..\..\scripts\test-profile.ps1'
}
$PSDefaultParameterValues = @{ 'Start-Process:WindowStyle' = 'Hidden' }
& $launcher -Name $Name -ExePath $Exe
