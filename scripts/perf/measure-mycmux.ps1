# Windows-only full UI/AILog benchmark. On macOS, use measure-mac.sh for launch,
# RSS, and CPU sampling; UI automation and AILog parity are not covered there.
[CmdletBinding()]
param(
    [string]$RepoRoot = "",
    [Alias("Pid")]
    [int]$TargetPid = 0,
    [string]$ProcessName = "",
    [string]$ExecutablePath = "",
    [ValidateRange(1, 600)]
    [int]$SampleSeconds = 10,
    [switch]$UiProbe,
    [ValidateRange(100, 10000)]
    [int]$UiSettleMs = 900,
    [switch]$ScrollProbe,
    [ValidateRange(1, 600)]
    [int]$ScrollSeconds = 10,
    [ValidateRange(20, 5000)]
    [int]$ScrollIntervalMs = 120,
    [string]$OutputPath = "",
    [switch]$NoOutputFile,
    [switch]$Ailog,
    [string]$AilogDbPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Resolve-RepoRoot {
    param([string]$InputPath)

    if ([string]::IsNullOrWhiteSpace($InputPath)) {
        return (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..\..")).Path
    }
    return (Resolve-Path -LiteralPath $InputPath).Path
}

function ConvertTo-ReportPath {
    param([string]$PathValue)

    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return $null
    }
    try {
        $normalized = [IO.Path]::GetFullPath($PathValue).Replace('\', '/')
    } catch {
        return '<external>'
    }
    $script:ReportPaths.Add($PathValue) | Out-Null
    $roots = @(
        @('<repo>', $script:root),
        @('<localappdata>', $env:LOCALAPPDATA),
        @('<appdata>', $env:APPDATA),
        @('<home>', $env:USERPROFILE)
    )
    foreach ($entry in $roots) {
        if ([string]::IsNullOrWhiteSpace($entry[1])) {
            continue
        }
        $prefix = $entry[1].Replace('\', '/').TrimEnd('/')
        $comparison = [StringComparison]::OrdinalIgnoreCase
        if ($normalized.TrimEnd('/').Equals($prefix, $comparison)) {
            return $entry[0]
        }
        if ($normalized.StartsWith($prefix + '/', $comparison)) {
            return $entry[0] + $normalized.Substring($prefix.Length)
        }
    }
    return '<external>'
}

function ConvertTo-ReportError {
    param([string]$Message)

    # Resolve exact known paths first, including unquoted paths with spaces.
    $known = @($script:ReportPaths) + @($script:root, $env:APPDATA, $env:LOCALAPPDATA, $env:USERPROFILE)
    $known = $known | Where-Object { $_ -and [IO.Path]::IsPathRooted($_) } |
        Sort-Object -Property Length -Descending
    foreach ($path in $known) {
        $portable = ConvertTo-ReportPath $path
        $literal = [regex]::Escape($path.Replace('\', '/')).Replace('/', '[/\\]')
        $Message = [regex]::Replace($Message, '(?i)' + $literal + '(?![\w./\\-])', { $portable })
    }

    # The same root grammar is used for both forms. Quotes delimit even paths
    # containing spaces. A bare path stops before the following diagnostic.
    $rootPattern = '(?:\\\\\?\\(?:UNC\\|[a-z]:[/\\])|\\\\\?\\|[a-z]:[/\\]|[/\\]{2}|/)'
    $quoted = '(?i)(?<quote>[''"])(?<path>' + $rootPattern + '[^''"\r\n]+)\k<quote>'
    $Message = [regex]::Replace($Message, $quoted, {
        param($match)
        $quote = $match.Groups['quote'].Value
        $quote + (ConvertTo-ReportPath $match.Groups['path'].Value) + $quote
    })
    $unquoted = '(?i)(?:(?<![\w:/\\>])' + $rootPattern + '|(?<=\d:)/)' + '[^\s''"<>|:;,)]*'
    return [regex]::Replace($Message, $unquoted, {
        param($match)
        ConvertTo-ReportPath $match.Value
    })
}

function ConvertTo-PublicReportJson {
    param($Report)
    $json = $Report | ConvertTo-Json -Depth 12
    $validator = Join-Path $PSScriptRoot 'perf_report_contract.py'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))
    $encoded | & python -B -X utf8 $validator | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Generated performance report failed its public schema.' }
    return $json
}

function Get-AppConfig {
    param([string]$Root)

    $configPath = Join-Path $Root "src-tauri\tauri.conf.json"
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    return [ordered]@{
        product_name = [string]$config.productName
        identifier = [string]$config.identifier
        config_path = (ConvertTo-ReportPath $configPath)
    }
}

function Get-DataJsonCandidates {
    param(
        [string]$Identifier,
        [string]$ProductName
    )

    $candidates = New-Object System.Collections.Generic.List[object]
    foreach ($name in @($Identifier, $ProductName)) {
        if ([string]::IsNullOrWhiteSpace($name)) {
            continue
        }
        $path = Join-Path (Join-Path $env:APPDATA $name) "data.json"
        $candidates.Add([ordered]@{
            path = (ConvertTo-ReportPath $path)
            exists = (Test-Path -LiteralPath $path)
        })
    }
    return @($candidates.ToArray())
}

function Get-FileSha256 {
    param([string]$PathValue)

    if ([string]::IsNullOrWhiteSpace($PathValue)) {
        return $null
    }
    if (-not (Test-Path -LiteralPath $PathValue -PathType Leaf)) {
        return $null
    }
    return (Get-FileHash -LiteralPath $PathValue -Algorithm SHA256).Hash
}

function Get-ProcessPathSafe {
    param([System.Diagnostics.Process]$Process)

    try {
        return $Process.Path
    } catch {
        return $null
    }
}

function Resolve-TargetProcess {
    param(
        [int]$RequestedPid,
        [string]$RequestedProcessName,
        [string]$RequestedExecutablePath,
        [string]$DefaultProcessName
    )

    if ($RequestedPid -gt 0) {
        return Get-Process -Id $RequestedPid -ErrorAction Stop
    }

    if (-not [string]::IsNullOrWhiteSpace($RequestedExecutablePath)) {
        $resolvedPath = (Resolve-Path -LiteralPath $RequestedExecutablePath).Path
        $matchedProcesses = Get-Process | Where-Object {
            $path = Get-ProcessPathSafe -Process $_
            $path -and ([string]::Equals($path, $resolvedPath, [System.StringComparison]::OrdinalIgnoreCase))
        } | Sort-Object StartTime -Descending
        if ($matchedProcesses) {
            return $matchedProcesses[0]
        }
        throw "No running process found for executable path: $(ConvertTo-ReportPath $resolvedPath)"
    }

    $name = $RequestedProcessName
    if ([string]::IsNullOrWhiteSpace($name)) {
        $name = $DefaultProcessName
    }
    $name = [System.IO.Path]::GetFileNameWithoutExtension($name)
    $processes = Get-Process -Name $name -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending
    if ($processes) {
        return $processes[0]
    }

    throw "No running process found. Pass -Pid, -ProcessName, or -ExecutablePath."
}

function Get-ProcessSnapshot {
    param([System.Diagnostics.Process]$Process)

    $Process.Refresh()
    $path = Get-ProcessPathSafe -Process $Process
    $startTime = $null
    try {
        $startTime = $Process.StartTime.ToString("o")
    } catch {
        $startTime = $null
    }
    return [ordered]@{
        timestamp = (Get-Date).ToString("o")
        pid = $Process.Id
        process_name = $Process.ProcessName
        path = (ConvertTo-ReportPath $path)
        sha256 = (Get-FileSha256 -PathValue $path)
        total_processor_seconds = $Process.TotalProcessorTime.TotalSeconds
        working_set_bytes = $Process.WorkingSet64
        private_memory_bytes = $Process.PrivateMemorySize64
        main_window_handle = $Process.MainWindowHandle.ToInt64()
        responding = $Process.Responding
        start_time = $startTime
    }
}

function Measure-ProcessDelta {
    param(
        [System.Diagnostics.Process]$Process,
        [int]$Seconds,
        [string]$Label
    )

    $before = Get-ProcessSnapshot -Process $Process
    $start = Get-Date
    Start-Sleep -Seconds $Seconds
    $end = Get-Date
    $after = Get-ProcessSnapshot -Process $Process
    $elapsed = [Math]::Max(0.001, ($end - $start).TotalSeconds)
    $deltaCpu = [double]$after.total_processor_seconds - [double]$before.total_processor_seconds
    $cpuPctOneCore = ($deltaCpu / $elapsed) * 100.0
    $cpuPctAllCores = $cpuPctOneCore / [Environment]::ProcessorCount

    return [ordered]@{
        label = $Label
        kind = "process_delta"
        duration_seconds = [Math]::Round($elapsed, 3)
        cpu_delta_seconds = [Math]::Round($deltaCpu, 6)
        cpu_percent_one_core = [Math]::Round($cpuPctOneCore, 3)
        cpu_percent_all_cores = [Math]::Round($cpuPctAllCores, 3)
        working_set_delta_bytes = [int64]$after.working_set_bytes - [int64]$before.working_set_bytes
        working_set_before_bytes = $before.working_set_bytes
        working_set_after_bytes = $after.working_set_bytes
        private_memory_before_bytes = $before.private_memory_bytes
        private_memory_after_bytes = $after.private_memory_bytes
        before = $before
        after = $after
    }
}

function Ensure-SendKeys {
    try {
        Add-Type -AssemblyName System.Windows.Forms
    } catch {
        throw "System.Windows.Forms.SendKeys is unavailable: $(ConvertTo-ReportError $_.Exception.Message)"
    }
}

function Invoke-KeySequence {
    param(
        [System.Diagnostics.Process]$Process,
        [string]$Keys
    )

    if ($Process.MainWindowHandle.ToInt64() -eq 0) {
        throw "Target process has no main window handle."
    }
    $shell = New-Object -ComObject WScript.Shell
    $activated = $shell.AppActivate($Process.Id)
    if (-not $activated) {
        throw "Failed to activate target window for pid $($Process.Id)."
    }
    Start-Sleep -Milliseconds 150
    [System.Windows.Forms.SendKeys]::SendWait($Keys)
}

function Measure-KeyProbe {
    param(
        [System.Diagnostics.Process]$Process,
        [string]$Label,
        [string]$Keys,
        [int]$SettleMs
    )

    $before = Get-ProcessSnapshot -Process $Process
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        Invoke-KeySequence -Process $Process -Keys $Keys
        Start-Sleep -Milliseconds $SettleMs
        $timer.Stop()
        $after = Get-ProcessSnapshot -Process $Process
        return [ordered]@{
            label = $Label
            kind = "ui_key_probe"
            status = "ok"
            keys = $Keys
            settle_ms = $SettleMs
            elapsed_ms = [Math]::Round($timer.Elapsed.TotalMilliseconds, 3)
            cpu_delta_seconds = [Math]::Round(([double]$after.total_processor_seconds - [double]$before.total_processor_seconds), 6)
            working_set_delta_bytes = [int64]$after.working_set_bytes - [int64]$before.working_set_bytes
            before = $before
            after = $after
        }
    } catch {
        $timer.Stop()
        return [ordered]@{
            label = $Label
            kind = "ui_key_probe"
            status = "skipped"
            keys = $Keys
            reason = (ConvertTo-ReportError $_.Exception.Message)
            before = $before
        }
    }
}

function Measure-ScrollProbe {
    param(
        [System.Diagnostics.Process]$Process,
        [int]$Seconds,
        [int]$IntervalMs
    )

    $before = Get-ProcessSnapshot -Process $Process
    $timer = [System.Diagnostics.Stopwatch]::StartNew()
    $sent = 0
    try {
        while ($timer.Elapsed.TotalSeconds -lt $Seconds) {
            Invoke-KeySequence -Process $Process -Keys "{PGDN}"
            $sent += 1
            Start-Sleep -Milliseconds $IntervalMs
        }
        $timer.Stop()
        $after = Get-ProcessSnapshot -Process $Process
        $elapsed = [Math]::Max(0.001, $timer.Elapsed.TotalSeconds)
        $deltaCpu = [double]$after.total_processor_seconds - [double]$before.total_processor_seconds
        return [ordered]@{
            label = "scroll_cpu"
            kind = "scroll_probe"
            status = "ok"
            duration_seconds = [Math]::Round($elapsed, 3)
            key = "PageDown"
            keypresses = $sent
            interval_ms = $IntervalMs
            cpu_delta_seconds = [Math]::Round($deltaCpu, 6)
            cpu_percent_one_core = [Math]::Round(($deltaCpu / $elapsed) * 100.0, 3)
            cpu_percent_all_cores = [Math]::Round((($deltaCpu / $elapsed) * 100.0) / [Environment]::ProcessorCount, 3)
            working_set_delta_bytes = [int64]$after.working_set_bytes - [int64]$before.working_set_bytes
            before = $before
            after = $after
        }
    } catch {
        $timer.Stop()
        return [ordered]@{
            label = "scroll_cpu"
            kind = "scroll_probe"
            status = "skipped"
            reason = (ConvertTo-ReportError $_.Exception.Message)
            before = $before
        }
    }
}

function Invoke-AilogMeasurement {
    param(
        [string]$Root,
        [string]$DatabasePath
    )

    if ([string]::IsNullOrWhiteSpace($DatabasePath)) {
        $DatabasePath = Join-Path $env:USERPROFILE ".mycmux\ailog.db"
    }
    $script:ReportPaths.Add($DatabasePath) | Out-Null
    $resolvedDatabase = (Resolve-Path -LiteralPath $DatabasePath -ErrorAction Stop).Path
    $script:ReportPaths.Add($resolvedDatabase) | Out-Null
    if (-not (Test-Path -LiteralPath $resolvedDatabase -PathType Leaf)) {
        throw "AILog database is not a file: $(ConvertTo-ReportPath $resolvedDatabase)"
    }

    $wrapper = Join-Path $Root "scripts\run_windows_tests.py"
    $env:AILOG_PERF_DB = $resolvedDatabase
    $wrapperOutput = @(& python $wrapper)
    if ($LASTEXITCODE -ne 0) {
        throw "Windows Rust test wrapper failed with exit code ${LASTEXITCODE}: $(ConvertTo-ReportError ($wrapperOutput -join [Environment]::NewLine))"
    }
    $testExe = Get-ChildItem -LiteralPath (Join-Path $Root "src-tauri\target\release\deps") -Filter "mycmux_lib-*.exe" -File |
        Sort-Object LastWriteTimeUtc -Descending |
        Select-Object -First 1
    if ($null -eq $testExe) {
        throw "Could not find the manifest-patched mycmux test binary."
    }
    # Windows PowerShell turns a native program's ordinary stderr into a
    # terminating NativeCommandError under this script's Stop policy. Rust's
    # test runner writes progress to stderr even on success, so merge the two
    # streams inside cmd.exe and keep the real process exit code authoritative.
    $testCommand = '"{0}" --exact ailog::tests::perf_tests::measure_live_database_reports_read_only --ignored --nocapture 2>&1' -f $testExe.FullName
    $testOutput = @(& $env:COMSPEC /d /s /c $testCommand)
    if ($LASTEXITCODE -ne 0) {
        throw "AILog measurement test failed with exit code ${LASTEXITCODE}: $(ConvertTo-ReportError ($testOutput -join [Environment]::NewLine))"
    }
    $resultLine = $testOutput | Where-Object { $_ -like "AILOG_PERF_JSON=*" } | Select-Object -Last 1
    if ([string]::IsNullOrWhiteSpace($resultLine)) {
        throw "AILog measurement returned no AILOG_PERF_JSON line."
    }
    $result = $resultLine.Substring("AILOG_PERF_JSON=".Length) | ConvertFrom-Json
    $result.db_path = ConvertTo-ReportPath $result.db_path
    return $result
}

trap {
    throw (ConvertTo-ReportError $_.Exception.Message)
}
$script:ReportPaths = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
foreach ($path in @($RepoRoot, $ExecutablePath, $OutputPath, $AilogDbPath)) {
    if ($path) { $script:ReportPaths.Add($path) | Out-Null }
}
$root = $null
$root = Resolve-RepoRoot -InputPath $RepoRoot

if ($Ailog) {
    $ailogMeasurement = Invoke-AilogMeasurement -Root $root -DatabasePath $AilogDbPath
    $report = [ordered]@{
        schema_version = 1
        generated_at = (Get-Date).ToString("o")
        repo_root = (ConvertTo-ReportPath $root)
        ailog = $ailogMeasurement
        notes = @(
            "AILog measurements use SQLITE_OPEN_READ_ONLY and PRAGMA query_only=ON.",
            "This scenario does not activate a UI window or send input."
        )
    }
    $json = ConvertTo-PublicReportJson $report
    if ($NoOutputFile) {
        Write-Output $json
        return
    }
    if ([string]::IsNullOrWhiteSpace($OutputPath)) {
        $timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
        $OutputPath = Join-Path $PSScriptRoot "results\ailog-$timestamp.json"
    }
    $outputDir = Split-Path -Parent $OutputPath
    if (-not [string]::IsNullOrWhiteSpace($outputDir)) {
        New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
    }
    Set-Content -LiteralPath $OutputPath -Value $json -Encoding UTF8
    Write-Output $json
    Write-Host "Wrote AILog performance report: $(ConvertTo-ReportPath $OutputPath)"
    return
}

$app = Get-AppConfig -Root $root
$process = Resolve-TargetProcess -RequestedPid $TargetPid -RequestedProcessName $ProcessName -RequestedExecutablePath $ExecutablePath -DefaultProcessName $app.product_name

$measurements = New-Object System.Collections.Generic.List[object]
$measurements.Add((Measure-ProcessDelta -Process $process -Seconds $SampleSeconds -Label "cpu_${SampleSeconds}s_increment"))

if ($UiProbe -or $ScrollProbe) {
    Ensure-SendKeys
}

if ($UiProbe) {
    $measurements.Add((Measure-KeyProbe -Process $process -Label "ctrl_p_cold_open" -Keys "^{p}" -SettleMs $UiSettleMs))
    $null = Measure-KeyProbe -Process $process -Label "ctrl_p_close_after_cold" -Keys "{ESC}" -SettleMs 200
    Start-Sleep -Milliseconds 500
    $measurements.Add((Measure-KeyProbe -Process $process -Label "ctrl_p_warm_open" -Keys "^{p}" -SettleMs $UiSettleMs))
    $null = Measure-KeyProbe -Process $process -Label "ctrl_p_close_after_warm" -Keys "{ESC}" -SettleMs 200
}

if ($ScrollProbe) {
    $measurements.Add((Measure-ScrollProbe -Process $process -Seconds $ScrollSeconds -IntervalMs $ScrollIntervalMs))
}

$report = [ordered]@{
    schema_version = 1
    generated_at = (Get-Date).ToString("o")
    repo_root = (ConvertTo-ReportPath $root)
    app = $app
    data_json_candidates = @(Get-DataJsonCandidates -Identifier $app.identifier -ProductName $app.product_name)
    target_process = (Get-ProcessSnapshot -Process $process)
    measurements = @($measurements.ToArray())
    notes = @(
        "Default CPU sample is a 10 second TotalProcessorTime delta.",
        "Ctrl+P probes use SendKeys and a fixed settle window; verify visually when recording official before values.",
        "Scroll probe sends PageDown repeatedly to the active window."
    )
}

$json = ConvertTo-PublicReportJson $report

if ($NoOutputFile) {
    Write-Output $json
    return
}

if ([string]::IsNullOrWhiteSpace($OutputPath)) {
    $timestamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $safeProduct = ($app.product_name -replace "[^A-Za-z0-9_.-]", "_")
    $OutputPath = Join-Path $PSScriptRoot "results\week1-day1-$safeProduct-$timestamp.json"
}

$outputDir = Split-Path -Parent $OutputPath
if (-not [string]::IsNullOrWhiteSpace($outputDir)) {
    New-Item -ItemType Directory -Path $outputDir -Force | Out-Null
}

Set-Content -LiteralPath $OutputPath -Value $json -Encoding UTF8
Write-Output $json
Write-Host "Wrote performance report: $(ConvertTo-ReportPath $OutputPath)"
