"""Schema for the published Windows performance reports and their emitters."""

import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest


PERF = Path(__file__).resolve().parents[1] / "scripts" / "perf"
import importlib.util

_contract_spec = importlib.util.spec_from_file_location(
    "perf_report_contract", PERF / "perf_report_contract.py"
)
contract = importlib.util.module_from_spec(_contract_spec)
_contract_spec.loader.exec_module(contract)
APP, DATA, SNAPSHOT = contract.APP, contract.DATA, contract.SNAPSHOT
SCALAR_PATH, OPTIONAL_PATH = contract.SCALAR_PATH, contract.OPTIONAL_PATH
NORMAL, WITH_AILOG = contract.NORMAL, contract.WITH_AILOG
MEASUREMENT_SCHEMAS = contract.MEASUREMENT_SCHEMAS
validate_report = contract.validate_report


def windows_report_tables(script):
    headers = re.finditer(r"(?m)^([ \t]*)[^\n]*?\[ordered\]@\{[ \t]*$", script)
    for header in headers:
        indent = header[1]
        suffix = script[header.end():]
        end = re.search(rf"(?m)^{indent}\}}\)?[ \t]*$", suffix)
        assert end is not None, "unterminated report table"
        pairs = re.findall(r"(?m)(?:^|;)[ \t]*(\w+)\s*=\s*([^\n;]+)", suffix[:end.start()])
        assert len(pairs) == len(dict(pairs)), "duplicate report key"
        yield {name: expression.strip() for name, expression in pairs}


def validate_windows_report_tables(script):
    # Preserve quotes in command arguments while dropping line/block comments.
    quoted_or_comment = re.compile(
        r"'(?:''|[^'])*'|\x22(?:\x60[\s\S]|\x22\x22|[^\x22\x60])*\x22"
        r"|(?P<comment><#[\s\S]*?#>|#[^\r\n]*)"
    )
    script = quoted_or_comment.sub(
        lambda match: " " + "\n" * match[0].count("\n") if match["comment"] else match[0],
        script,
    )
    shapes = [APP, DATA, SNAPSHOT, *MEASUREMENT_SCHEMAS.values(), WITH_AILOG, NORMAL]
    tables = list(windows_report_tables(script))
    assert len(tables) == len(shapes), "unexpected number of report tables"
    for index, (table, shape) in enumerate(zip(tables, shapes)):
        assert set(table) == set(shape), f"report table {index + 1}: unexpected keys {set(table) - set(shape)}"
    for table, shape in zip(tables, shapes):
        for key, schema in shape.items():
            if schema in (SCALAR_PATH, OPTIONAL_PATH):
                assert table[key].startswith("(ConvertTo-ReportPath "), f"{key}: absolute path expression"
            elif key == "reason":
                assert table[key] == "(ConvertTo-ReportError $_.Exception.Message)", "unfiltered exception"
    assert re.search(r"(?m)^\s*\$result\.db_path\s*=\s*ConvertTo-ReportPath \$result\.db_path$", script)
    assert [table["ailog"] for table in tables if "ailog" in table] == ["$ailogMeasurement"]
    assert tables[-1]["app"] == "$app"
    assert tables[-1]["data_json_candidates"].startswith("@(Get-DataJsonCandidates ")
    assert tables[-1]["target_process"] == "(Get-ProcessSnapshot -Process $process)"
    assert tables[-1]["measurements"] == "@($measurements.ToArray())"
    command_start = r"(?im)(?:^|[({;|=&])\s*"
    git_name = (r"(?:git(?:\.exe)?"
                r"|(?P<quote>['\x22])(?:[^'\x22\r\n]*[/\\])?git(?:\.exe)?(?P=quote))")
    direct = command_start + git_name + r"[ \t]+"
    resolved = command_start + r"Get-Command\b[^;\r\n|()]*?[ \t]" + git_name + r"(?![\w.-])"
    assert not (re.search(direct, script) or re.search(resolved, script)), "Git command in published performance script"


def test_windows_perf_report_does_not_serialize_git_revision_or_status_paths():
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    validate_windows_report_tables(script)


def test_published_perf_records_have_no_git_revision_or_status_paths():
    paths = sorted((PERF / "results").glob("*.json"))
    assert paths
    for path in paths:
        validate_report(json.loads(path.read_text(encoding="utf-8-sig")), path.name)


@pytest.mark.parametrize("injection, problem", [
    ("aliases", "unexpected keys"),
    ("nested", "unexpected keys"),
    ("home_path", "portable path"),
    ("failure_text", "absolute path in text"),
])
def test_public_report_schema_rejects_private_data_in_synthetic_records(injection, problem):
    source = PERF / "results" / "week1-after-mycmux-idle.json"
    original = json.loads(source.read_text(encoding="utf-8-sig"))
    report = copy.deepcopy(original)
    validate_report(original, "control")
    if injection == "aliases":
        report.update(revision="sample-revision", branch="sample-branch", changes=["sample-path"])
    elif injection == "nested":
        report["measurements"][0]["after"]["repo_git"] = {"commit": "sample-revision"}
    elif injection == "home_path":
        report["measurements"][0]["before"]["path"] = "C:/Users/fixture-user/sample.exe"
    else:
        report["notes"].append(r"Could not open 'C:\Users\fixture-user\sample.exe'")
    with pytest.raises(ValueError, match=problem):
        validate_report(report, "synthetic injection")


def test_report_script_rejects_alternate_git_field_names():
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    original = "    schema_version = 1"
    injected = (
        "    schema_version = 1; revision = (git log -1 --format=%H); "
        "branch = (git branch --show-current); changes = @(git status --short)"
    )
    with pytest.raises(AssertionError, match="unexpected keys"):
        validate_windows_report_tables(script.replace(original, injected, 1))


@pytest.mark.parametrize("note", [
    "open=/srv/sample/x.db", "code 2:/home/sample/x.db failed", "code 2:/sample.db failed",
])
def test_saved_report_rejects_posix_paths_after_nonword_delimiters(note):
    source = PERF / "results" / "week1-after-mycmux-idle.json"
    report = json.loads(source.read_text(encoding="utf-8-sig"))
    validate_report(report, "unmodified saved report")
    report["notes"].append(note)
    with pytest.raises(ValueError, match=r"notes.*absolute path in text"):
        validate_report(report, "injected saved report")


def test_report_script_rejects_git_head_in_a_permitted_process_field():
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    source_expression = "process_name = $Process.ProcessName"
    assert script.count(source_expression) == 1
    validate_windows_report_tables(script)
    with pytest.raises(AssertionError, match="Git command"):
        validate_windows_report_tables(script.replace(source_expression, "process_name = (git rev-parse HEAD)"))


MOCK_GIT_REVISION = "e71c5a0d" * 5


# Execute the script's real report paths with no app, UI, native test binary or live data.
REPORT_PROBE = """
param([string]$Source, [string]$Scenario, [string]$Sandbox, [string]$ActualPython, [string]$Diagnostic)
$ErrorActionPreference = 'Stop'
$env:USERPROFILE = Join-Path $Sandbox 'sample home'
$env:APPDATA = Join-Path $env:USERPROFILE 'AppData\\Roaming'
$env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\\Local'
$env:COMSPEC = 'Invoke-SyntheticNativeTest'
$env:AILOG_PERF_DB = ''
$gitCalls = Join-Path $Sandbox 'mock-git-calls.txt'
function git {
    [IO.File]::AppendAllText($gitCalls, 'x')
    return 'MOCK_GIT_REVISION_LITERAL'
}
function git.exe { git @args }
$sourceText = [IO.File]::ReadAllText($Source).Replace('$PSScriptRoot', '$Sandbox')
$tokens = $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($sourceText,[ref]$tokens,[ref]$errors)
if ($errors) { throw ($errors | Out-String) }
foreach ($definition in $ast.EndBlock.Statements) {
    if ($definition -is [System.Management.Automation.Language.FunctionDefinitionAst]) {
        Invoke-Expression $definition.Extent.Text
    }
}
function Resolve-TargetProcess { Get-Process -Id $PID }
function Get-ProcessPathSafe { param($Process) $sampleExe }
function Ensure-SendKeys { }
function Start-Sleep { param($Seconds, $Milliseconds) }
function Invoke-KeySequence {
    param($Process, $Keys)
    if ($Scenario -eq 'probes-ok') { return }
    if ($Diagnostic) { throw $Diagnostic }
    throw ("Locked at $db because file is in use or " +
           "'\\\\?\\UNC\\fixture-host\\share\\sample dir\\x.db'" + ' while checking /srv/sample/x.db')
}
function python {
    if ($args -like '*run_windows_tests.py') {
        $global:LASTEXITCODE = 0
    } else {
        $input | & $ActualPython @args
        $global:LASTEXITCODE = $LASTEXITCODE
    }
}
function Invoke-SyntheticNativeTest {
    $global:LASTEXITCODE = 0
    if ($Scenario -eq 'ailog-error') {
        $global:LASTEXITCODE = 4
        if ($Diagnostic) { return $Diagnostic }
        return 'cannot open /srv/sample/x.db because the database is locked'
    }
    $distribution = @{runs=3; p50_ms=5; p95_ms=6; min_ms=4; max_ms=6}
    $result = @{
        db_path=$db; query_only=1
        scenarios=@(@{name='synthetic'; reports=@(@{name='overview';
            timings=@{sqlMs=2; buildMs=3; path='rollup'; rowsScanned=4; rawRows=1;
            rollupRows=3; rawTurns=0; rawTurnsMeasured=$false;
            sessionPrepare=@{aggregateUs=5; nodeSqlUs=6; pathUs=7}}})})
        repeated=@(@{name='overview'; cold=$distribution; warm=$distribution;
            sample_rows=4; sample_json_bytes=42; sample_json_bytes_min=40;
            sample_json_bytes_max=43; note='synthetic report'})
    }
    return 'AILOG_PERF_JSON=' + ($result | ConvertTo-Json -Depth 12 -Compress)
}
$RepoRoot = Join-Path $Sandbox 'sample repo'
$Ailog = $Scenario.StartsWith('ailog')
$NoOutputFile = $true
$AilogDbPath = $db = Join-Path $env:USERPROFILE 'bench db.sqlite'
$sampleExe = Join-Path $env:LOCALAPPDATA 'sample.exe'
foreach ($leaf in @((Split-Path -Parent $db), (Split-Path -Parent $sampleExe),
        (Join-Path $RepoRoot 'src-tauri'), (Join-Path $RepoRoot 'src-tauri\\target\\release\\deps'),
        $env:APPDATA)) { [IO.Directory]::CreateDirectory($leaf) | Out-Null }
[IO.File]::WriteAllText($sampleExe,'synthetic exe')
[IO.File]::WriteAllText($db,'dummy db')
[IO.File]::WriteAllText((Join-Path $RepoRoot 'src-tauri\\tauri.conf.json'),'{"productName":"SampleApp","identifier":"example.sample"}')
[IO.File]::WriteAllText((Join-Path $RepoRoot 'src-tauri\\target\\release\\deps\\mycmux_lib-fake.exe'),'stub')
$OutputPath = $ExecutablePath = $ProcessName = ''
$TargetPid = $ScrollSeconds = $ScrollIntervalMs = $UiSettleMs = $SampleSeconds = 1
$UiProbe = $ScrollProbe = $Scenario.StartsWith('probes')
if ($Scenario -eq 'probes-ok') { $ScrollSeconds = 0 }
$start = $sourceText.IndexOf('trap {')
if ($start -lt 0) { throw 'Missing main error boundary' }
Invoke-Expression ($sourceText.Substring($start))
""".replace("MOCK_GIT_REVISION_LITERAL", MOCK_GIT_REVISION)


def generate_with_powershell(script, tmp_path, scenario, diagnostic=""):
    powershell = shutil.which("powershell") or shutil.which("pwsh")
    if os.name != "nt" or not powershell:
        pytest.skip("Windows PowerShell is required for the mocked producer")
    probe = tmp_path / "probe.ps1"
    probe.write_text(REPORT_PROBE, encoding="utf-8")
    source = tmp_path / "measure.ps1"
    source.write_text(script, encoding="utf-8")
    # The producer locates its validator relative to the script.
    validator = PERF / "perf_report_contract.py"
    if validator.is_file():
        shutil.copyfile(validator, tmp_path / validator.name)
    call_log = tmp_path / "mock-git-calls.txt"
    call_log.write_bytes(b"")
    process = subprocess.run([powershell, "-NoProfile", "-NonInteractive", "-File", str(probe),
                              str(source), scenario, str(tmp_path), sys.executable, diagnostic], cwd=tmp_path,
                             capture_output=True, encoding="utf-8", errors="replace", timeout=45,
                             # Its own hidden console, so a code page another test left on the shared console
                             # (Git Bash switches it to 65001) cannot change how the producer runs.
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    process.mock_git_calls = len(call_log.read_bytes())
    return process


def validate_generated_report(process, scenario):
    assert process.returncode == 0, process.stderr
    report = json.loads(process.stdout)
    assert (process.mock_git_calls, MOCK_GIT_REVISION in json.dumps(report)) == (0, False), (
        "mock Git was called or its revision appeared in the public report"
    )
    validate_report(report, scenario, historical=False)
    assert report["repo_root"] == "<repo>" and report["schema_version"] == 1
    if scenario.startswith("ailog"):
        ailog = report["ailog"]
        assert ailog["db_path"] == "<home>/bench db.sqlite"
        assert ailog["query_only"] == 1
        assert ailog["scenarios"][0]["reports"][0]["timings"] == {
            "sqlMs": 2, "buildMs": 3, "path": "rollup", "rowsScanned": 4, "rawRows": 1,
            "rollupRows": 3, "rawTurns": 0, "rawTurnsMeasured": False,
            "sessionPrepare": {"aggregateUs": 5, "nodeSqlUs": 6, "pathUs": 7},
        }
        assert ailog["repeated"][0]["cold"]["p95_ms"] == 6
    else:
        assert report["app"] == {
            "config_path": "<repo>/src-tauri/tauri.conf.json", "identifier": "example.sample",
            "product_name": "SampleApp",
        }
        snapshots = [report["target_process"]]
        for measurement in report["measurements"]:
            snapshots.extend(measurement[key] for key in ("before", "after") if key in measurement)
        expected_name = Path(process.args[0]).stem.casefold()
        for snapshot in snapshots:
            assert snapshot["process_name"].casefold() == expected_name, "process_name does not match the fixture process"
        assert report["target_process"]["path"] == "<localappdata>/sample.exe"
        assert report["target_process"]["sha256"].lower() == hashlib.sha256(b"synthetic exe").hexdigest()
        assert {row["path"] for row in report["data_json_candidates"]} == {
            "<appdata>/example.sample/data.json", "<appdata>/SampleApp/data.json",
        }
        assert all(row["before"]["path"] == "<localappdata>/sample.exe" for row in report["measurements"])
        assert all(row["after"]["path"] == "<localappdata>/sample.exe"
                   for row in report["measurements"] if "after" in row)
        if scenario == "probes":
            assert all(row["reason"] == (
                "Locked at <home>/bench db.sqlite because file is in use "
                "or '<external>' while checking <external>"
            ) for row in report["measurements"][1:])
        if scenario == "probes-ok":
            assert [row["status"] for row in report["measurements"][1:]] == ["ok"] * 3


@pytest.mark.parametrize("scenario", ["normal", "ailog", "probes", "probes-ok", "ailog-error"])
def test_actual_performance_report_generation_and_rethrown_error(tmp_path, scenario):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    process = generate_with_powershell(script, tmp_path, scenario)
    if scenario == "ailog-error":
        assert process.returncode and not process.stdout.strip()
        assert "cannot open <external> because the database is locked" in process.stderr
        assert "/srv/sample/" not in process.stderr
    else:
        validate_generated_report(process, scenario)


@pytest.mark.parametrize("mutation,scenario", [
    ("known_field", "normal"), ("top_level", "ailog"), ("nested", "ailog"),
])
def test_actual_generation_contract_rejects_metadata_mutations(tmp_path, mutation, scenario):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    if mutation == "known_field":
        script = script.replace("[string]$config.productName", "'40decade40decade40decade40decade40decade'", 1)
        process = generate_with_powershell(script, tmp_path, scenario)
        assert process.returncode == 0, process.stderr
        report = json.loads(process.stdout)
        validate_report(report, scenario, historical=False)
        assert report["app"]["product_name"] == "40decade40decade40decade40decade40decade"
        with pytest.raises(AssertionError, match="product_name"):
            validate_generated_report(process, scenario)
    else:
        needle = "    $json ="
        extra = ("    $report['revision'] = 'synthetic metadata'\n" if mutation == "top_level"
                 else "    $report.ailog | Add-Member -NotePropertyName metadata -NotePropertyValue @{commit='synthetic'}\n")
        process = generate_with_powershell(script.replace(needle, extra + needle, 1), tmp_path, scenario)
        # The actual producer checks its public contract before writing any JSON.
        assert process.returncode != 0 and not process.stdout.strip()
        assert "Generated performance report failed its public schema." in process.stderr


@pytest.mark.parametrize("note", [
    "open=/srv/sample/x.db", "code 2:/home/sample/x.db failed", "code 2:/sample.db failed",
])
def test_report_generator_rejects_raw_posix_paths_after_nonword_delimiters(tmp_path, note):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    boundary = "\n$json = ConvertTo-PublicReportJson $report"
    assert script.count(boundary) == 1
    injected = script.replace(boundary, f"\n$report.notes += @('{note}')" + boundary)

    process = generate_with_powershell(injected, tmp_path, "normal")

    assert process.returncode != 0 and not process.stdout.strip(), "unsafe report was emitted"
    assert "Generated performance report failed its public schema." in process.stderr


@pytest.mark.parametrize("scenario", ["probes", "ailog-error"])
@pytest.mark.parametrize("raw, expected", [
    ("open=/srv/sample/x.db; code 2:/home/sample/x.db failed", "open=<external>; code 2:<external> failed"),
    ("code 2:/sample.db failed", "code 2:<external> failed"),
], ids=["nested-path", "root-file"])
def test_report_diagnostics_redact_posix_paths_after_nonword_delimiters(tmp_path, scenario, raw, expected):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")

    process = generate_with_powershell(script, tmp_path, scenario, diagnostic=raw)

    if scenario == "ailog-error":
        assert process.returncode != 0 and not process.stdout.strip()
        diagnostic = "".join(process.stderr.partition("\nAt line:")[0].splitlines())
        assert expected in diagnostic, diagnostic
    else:
        assert process.returncode == 0, process.stderr
        payload = json.loads(process.stdout)
        validate_report(payload, "redacted probe output", historical=False)
        assert payload["measurements"][1]["reason"] == expected


def test_report_generation_detects_git_shaped_value_in_process_name(tmp_path):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    sample_revision = "eb1f04a2" * 5
    source_expression = "process_name = $Process.ProcessName"
    assert script.count(source_expression) == 1
    changed = script.replace(source_expression, f"process_name = '{sample_revision}'")
    process = generate_with_powershell(changed, tmp_path, "normal")
    assert process.returncode == 0, process.stderr
    report = json.loads(process.stdout)
    assert report["target_process"]["process_name"] == sample_revision
    with pytest.raises(AssertionError, match="process_name"):
        validate_generated_report(process, "normal")


def inject_report_note_source(script, lines):
    boundary = "\n$json = ConvertTo-PublicReportJson $report"
    assert script.count(boundary) == 1
    return script.replace(boundary, "\n" + "\n".join(lines) + boundary)


def test_report_script_rejects_git_resolved_by_get_command():
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    changed = inject_report_note_source(script, (
        "$gitCommand = Get-Command -Name 'git'",
        "$report.notes += @(& $gitCommand rev-parse HEAD)",
    ))
    with pytest.raises(AssertionError, match="Git command"):
        validate_windows_report_tables(changed)


def test_report_script_ignores_git_examples_in_comments():
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    comments = "# Example: (git status)\n<#\n(Get-Command git)\n(git rev-parse HEAD)\n#>\n"
    validate_windows_report_tables(comments + script)


@pytest.mark.parametrize("variant, expected", [
    ("resolved-and-published", (1, True)), ("call-only", (1, False)), ("value-only", (0, True)),
])
def test_report_generation_detects_git_calls_and_values_in_notes(tmp_path, variant, expected):
    script = (PERF / "measure-mycmux.ps1").read_text(encoding="utf-8-sig")
    resolved = "$gitCommand = Get-Command -Name 'git'"
    changes = {
        "resolved-and-published": (resolved, "$report.notes += @(& $gitCommand rev-parse HEAD)"),
        "call-only": (resolved, "$null = & $gitCommand rev-parse HEAD"),
        "value-only": (f"$report.notes += @('{MOCK_GIT_REVISION}')",),
    }
    process = generate_with_powershell(inject_report_note_source(script, changes[variant]), tmp_path, "normal")
    assert process.returncode == 0, process.stderr
    report = json.loads(process.stdout)
    assert (process.mock_git_calls, MOCK_GIT_REVISION in report["notes"]) == expected
    with pytest.raises(AssertionError, match="mock Git"):
        validate_generated_report(process, "normal")
