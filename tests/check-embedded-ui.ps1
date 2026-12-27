# Run on an interactive Windows desktop with the exact executable to ship.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$ExePath,
  [Parameter(Mandatory)][string]$EvidencePath
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
if (!('PreviewWindowCapture' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PreviewWindowCapture {
    [DllImport("user32.dll")]
    public static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint flags);
}
'@
}

function Send-MarkerPage($Listeners) {
  $sent = $false
  foreach ($server in $Listeners) {
    if (!$server.Pending()) { continue }
    $client = $server.AcceptTcpClient()
    try {
      $client.SendTimeout = 1000
      $body = '<!doctype html><title>MYCMUX_LOCALHOST_MARKER</title><h1>MYCMUX_LOCALHOST_MARKER</h1>'
      $crlf = [Environment]::NewLine
      $headers = @('HTTP/1.1 200 OK', 'Content-Type: text/html', "Content-Length: $($body.Length)", 'Connection: close', '', '') -join $crlf
      $bytes = [Text.Encoding]::ASCII.GetBytes($headers + $body)
      $client.GetStream().Write($bytes, 0, $bytes.Length)
      $sent = $true
    } finally { $client.Dispose() }
  }
  $sent
}

function Find-PreviewControl($Root, $Kind) {
  $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, $Kind)
  $Root.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
}

function Save-PreviewWindow($Handle, $Rectangle, $Path) {
  $bitmap = [Drawing.Bitmap]::new([int]$Rectangle.Width, [int]$Rectangle.Height)
  $graphics = [Drawing.Graphics]::FromImage($bitmap)
  try {
    $dc = $graphics.GetHdc()
    try {
      if (![PreviewWindowCapture]::PrintWindow($Handle, $dc, 2)) { throw 'Window capture failed.' }
    } finally { $graphics.ReleaseHdc($dc) }
    $output = [IO.File]::Open($Path, 'CreateNew', 'Write')
    try { $bitmap.Save($output, [Drawing.Imaging.ImageFormat]::Png) } finally { $output.Dispose() }
  } finally {
    $graphics.Dispose()
    $bitmap.Dispose()
  }
}

$evidence = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($EvidencePath)
if (Test-Path -LiteralPath $evidence) { throw 'Choose a new PNG path.' }
$listeners = @()
$app = $null
try {
  foreach ($address in @('127.0.0.1', '::1')) {
    $server = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Parse($address), 1420)
    $server.ExclusiveAddressUse = $true
    $server.Start()
    $listeners += $server
  }
  $profile = 'embedded-' + [guid]::NewGuid().ToString('N')
  $app = & "$PSScriptRoot\..\scripts\test-profile.ps1" -Name $profile -ExePath $ExePath -PassThru
  $timer = [Diagnostics.Stopwatch]::StartNew()
  while ($timer.Elapsed.TotalSeconds -lt 60) {
    if (Send-MarkerPage $listeners) { throw 'The executable contacted localhost:1420.' }
    $app.Refresh()
    if ($app.HasExited) { throw 'The app exited before showing its UI.' }
    $handle = $app.MainWindowHandle
    if ($handle -ne [IntPtr]::Zero) {
      $window = [Windows.Automation.AutomationElement]::FromHandle($handle)
      $doc = Find-PreviewControl $window ([Windows.Automation.ControlType]::Document)
      if ($doc -and $doc.Current.Name -eq 'MYCMUX_LOCALHOST_MARKER') { throw 'Marker was displayed.' }
      if ($doc -and (Find-PreviewControl $doc ([Windows.Automation.ControlType]::Button))) {
        Save-PreviewWindow $handle $window.Current.BoundingRectangle $evidence
        if (Send-MarkerPage $listeners) { throw 'The executable contacted localhost:1420.' }
        Write-Host "Embedded controls found. Verify the mycmux screen in $evidence"
        return
      }
    }
    Start-Sleep -Milliseconds 200
  }
  throw 'No embedded UI controls were found.'
} finally {
  foreach ($server in $listeners) { $server.Stop() }
  if ($app -and !$app.HasExited) {
    # An unbundled build can stay invisible because only the app UI shows the window.
    if ($app.MainWindowHandle -eq [IntPtr]::Zero) {
      $app.Kill()
      [void]$app.WaitForExit(5000)
    } elseif (!$app.CloseMainWindow() -or !$app.WaitForExit(5000)) {
      Write-Warning "Close the isolated test window (PID $($app.Id), profile $profile)."
    }
  }
}
