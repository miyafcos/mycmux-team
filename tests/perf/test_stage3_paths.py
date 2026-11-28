import hashlib
import time
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest

PERF = Path(__file__).resolve().parents[2] / "scripts" / "perf"
UUID = "ac9b7585-8b29-466b-bdd3-9d88f6ec87b3"


def powershell():
    exe = shutil.which("powershell") or shutil.which("pwsh")
    if os.name != "nt" or not exe:
        pytest.skip("Windows PowerShell is required for the mocked Stage 3 launcher")
    return [exe, "-NoProfile", "-NonInteractive", "-File"]


def make_results(output, fake):
    output.mkdir(parents=True, exist_ok=True)
    details = output / "s2-details.json"
    details.write_text(json.dumps({
        "before": {"time_ms": 1, "app": {"pid": 42}}, "after": {"time_ms": 4_000_000_000_000},
        "timeline": [], "timers": {"timers": []},
    }), encoding="utf-8")
    details.with_name("s2-profile.json").write_text('{"nodes":[]}', encoding="utf-8")
    details.with_name("fake-42.json").write_text(json.dumps([fake]), encoding="utf-8")
    (output / "stage3.json").write_text(json.dumps({
        "measurements": {"S2_L24S": {"samples": [{"run": 1, "detailsFile": str(details)}]}},
    }), encoding="utf-8")


@pytest.mark.parametrize("recorded", [True, False])
def test_stage3_summary_resolves_new_reference_and_explicit_legacy_root(tmp_path, recorded):
    fake = {"sessionId": "sample-tab", "transcriptId": UUID}
    results = tmp_path / "results"
    fixture = tmp_path / "f"
    if recorded:
        transcript = fixture / f"{UUID}.jsonl"
        fake["transcriptPath"] = str(transcript)
    else:
        # A legacy slug encodes the entire fixture path. A short synthetic
        # path keeps the test independent of Windows MAX_PATH policy.
        fixture = Path(tmp_path.anchor) / "stage3 synthetic fixture"
        slug = re.sub(r"[^A-Za-z0-9]", "-", str(fixture.resolve()))
        transcript = tmp_path / "h" / ".claude" / "projects" / slug / f"{UUID}.jsonl"
    transcript.parent.mkdir(parents=True)
    transcript.write_text('{"timestamp":"2034-06-13T07:08:09Z"}\n', encoding="utf-8")
    make_results(results, fake)
    elsewhere = tmp_path / "other cwd"
    elsewhere.mkdir()
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", USERPROFILE=str(tmp_path / "h"))
    env["HOME"] = str(tmp_path / "h")
    env.pop("PERF_STAGE3_FIXTURE_ROOT", None)
    args = [sys.executable, "-B", str(PERF / "summarize-stage3.py"), "--output-dir", str(results)]
    if not recorded:
        missing = subprocess.run(args, env=env, cwd=elsewhere, capture_output=True, text=True, timeout=15)
        assert missing.returncode != 0 and "--fixture-root" in missing.stderr
        args += ["--fixture-root", str(fixture)]
    p = subprocess.run(args, env=env, cwd=elsewhere, capture_output=True, text=True, timeout=15)
    assert p.returncode == 0, p.stderr
    summary = json.loads((results / "stage3-summary.json").read_bytes())
    coverage = summary["idle"]["S2_L24S"]["syntheticCoverage"]
    assert len(coverage) == 1 and coverage[0]["linesDuringWindow"] == 1


def test_stage3_fake_transcripts_cannot_select_a_normal_project(tmp_path):
    command = powershell()
    profile_root = tmp_path / "h"
    fixture_root = tmp_path / "source"
    fixture_root.mkdir()
    runtime = profile_root / ".mycmux-sample"
    project = profile_root / ".claude" / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(fixture_root))
    project.mkdir(parents=True)
    old_history = project / "original.jsonl"
    old_history.write_bytes(b"synth existing project\n")
    elsewhere = tmp_path / "cwd"
    elsewhere.mkdir()
    env = dict(
        os.environ, USERPROFILE=str(profile_root), MYCMUX_RUNTIME_DIR=str(runtime),
        MYCMUX_PANE_SESSION_ID="sample-tab", PERF_STAGE3_FIXTURE_ROOT=str(fixture_root),
    )
    # The baseline takes the fixture root from the environment. The new driver passes it explicitly.
    fake = PERF / "fake-agent.ps1"
    args = [*command, str(fake), "-SessionId", UUID, "-Name", "sample", "-Seconds", "1"]
    if "[string]$FixtureRoot" in fake.read_text(encoding="utf-8"):
        args += ["-FixtureRoot", str(fixture_root)]
    result = subprocess.run(args, env=env, cwd=elsewhere, capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    transcript = runtime / "transcripts" / "claude" / "projects" / "perf-stage3" / f"{UUID}.jsonl"
    assert transcript.is_file()
    assert json.loads(transcript.read_bytes().splitlines()[0])["sessionId"] == UUID
    assert sorted(item.name for item in project.iterdir()) == ["original.jsonl"]
    assert old_history.read_bytes() == b"synth existing project\n"


def test_stage3_driver_waits_for_the_child_transcript_used_by_the_summary(tmp_path):
    command = powershell()
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required for the mocked Stage 3 driver")
    fixture = tmp_path / "fixture's source"
    fixture.mkdir()
    child_cwd = tmp_path / "child cwd"
    child_cwd.mkdir()
    home = tmp_path / "profile"
    output = tmp_path / "report"
    output.mkdir()
    source = (PERF / "run-stage3.mjs").read_text(encoding="utf-8")
    declarations = re.findall(r"(?m)^const fixture(?:Root|Transcripts) = .*;$", source)
    assert len(declarations) == 2
    loader = source[source.index("async function fakeLoad("):source.index("async function emitPath(")]
    harness = tmp_path / "driver-probe.mjs"
    harness.write_text(r"""
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync as read, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
const { USERPROFILE, PERF_PROBE_OUT: out, PERF_PROBE_REPO: repo, PERF_PROBE_CHILD: child } = process.env;
const runtime = join(USERPROFILE, '.mycmux-probe');
const profile = 'probe';
const q = JSON.stringify;
const reads = [];
const readFileSync = (path, ...args) => { reads.push(path); return read(path, ...args); };
""" + "\n".join(declarations) + "\n" + loader + r"""
const ensureAll = async () => [{sessionId: 'reserved'}, {sessionId: 'mock-tab'}];
const scrollback = async () => ({text: 'Synthetic perf3 line 2'});
const waitUntil = async (predicate) => { if (!await predicate()) throw new Error('Mock wait failed'); };
await fakeLoad({pid: 42, cdp: {invoke(method, params) {
  if (method !== 'write_to_session') throw new Error('Unexpected mock call');
  execFileSync(process.env.PERF_PROBE_POWERSHELL, [
    '-NoProfile', '-NonInteractive', '-Command', params.data.slice(1,-1) + ' -Seconds 5'
  ], {cwd: child, env: {...process.env, MYCMUX_RUNTIME_DIR: runtime, MYCMUX_PANE_SESSION_ID: params.sessionId}});
}}});
console.log(q(reads));
""", encoding="utf-8")
    env = dict(os.environ, USERPROFILE=str(home), PERF_PROBE_POWERSHELL=command[0],
               PERF_STAGE3_FIXTURE_ROOT=fixture.name, PERF_PROBE_OUT=str(output),
               PERF_PROBE_REPO=str(PERF.parents[1]), PERF_PROBE_CHILD=str(child_cwd))
    started = int(time.time() * 1000) - 2000
    result = subprocess.run([node, str(harness)], env=env, cwd=tmp_path, capture_output=True,
                            encoding="utf-8", errors="replace", timeout=25)
    assert result.returncode == 0, result.stderr
    [record] = json.loads((output / "fake-42.json").read_bytes())
    [waited_path] = json.loads(result.stdout)
    assert waited_path == record["transcriptPath"]
    transcript = Path(waited_path)
    assert transcript.parent == home / ".mycmux-probe" / "transcripts" / "claude" / "projects" / "perf-stage3"
    rows = [json.loads(line) for line in transcript.read_bytes().splitlines()]
    assert len(rows) >= 3 and {Path(row["cwd"]) for row in rows} == {fixture}
    assert {row["sessionId"] for row in rows} == {record["transcriptId"]}
    make_results(output, record)
    details = output / "s2-details.json"
    evidence = json.loads(details.read_bytes())
    evidence["before"]["time_ms"] = started
    details.write_text(json.dumps(evidence), encoding="utf-8")
    result = subprocess.run([sys.executable, "-B", str(PERF / "summarize-stage3.py"),
                             "--output-dir", str(output)],
                            env=env, cwd=child_cwd, capture_output=True, text=True, timeout=15)
    assert result.returncode == 0, result.stderr
    summary = json.loads((output / "stage3-summary.json").read_bytes())
    coverage = summary["idle"]["S2_L24S"]["syntheticCoverage"]
    assert [run["linesDuringWindow"] for run in coverage] == [len(rows)]


def test_stage3_launcher_checks_the_binary_stop_from_a_different_work_directory(tmp_path):
    command = powershell()
    work = tmp_path / "new work"
    work.mkdir()
    exe = work / "sample.exe"
    exe.write_bytes(b"dummy executable bytes")
    digest = hashlib.sha256(exe.read_bytes()).hexdigest()
    stop = tmp_path / "local app data" / "mycmux-perf-stage3" / "isolation-blocked" / f"{digest}.json"
    node = shutil.which("node")
    if not node:
        pytest.skip("Node is required for the mocked isolation recorder")
    original_output = tmp_path / "original work" / "base"
    original_output.mkdir(parents=True)
    source = (PERF / "run-stage3.mjs").read_text(encoding="utf-8")
    functions = source[source.index("function binaryIsolationStop("):source.index("function importRows(")]
    probe = tmp_path / "stop-probe.mjs"
    probe.write_text("""
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const { PERF_PROBE_OUT: out, PERF_PROBE_HASH: exeHash } = process.env;
const q = JSON.stringify;
""" + functions + """
try { isolationStop({phase: 'synthetic'}); }
catch (error) { if (!error.message.includes('ISOLATION_BLOCKED.json')) throw error; }
""", encoding="utf-8")
    env = dict(os.environ, LOCALAPPDATA=str(stop.parents[2]),
               PERF_PROBE_OUT=str(original_output), PERF_PROBE_HASH=digest)
    p = subprocess.run([node, str(probe)], env=env, cwd=tmp_path, capture_output=True, text=True, timeout=15)
    assert p.returncode == 0, p.stderr
    assert json.loads(stop.read_bytes()) == {"phase": "synthetic"}
    assert (original_output / "ISOLATION_BLOCKED.json").read_bytes() == stop.read_bytes()
    source = (PERF / "launch-stage3.ps1").read_text(encoding="utf-8-sig")
    guard = tmp_path / "guard-only.ps1"
    guard.write_text(source.split("function Start-Process {", 1)[0] + "\nWrite-Output 'guard cleared'\n",
                     encoding="utf-8")
    env = dict(os.environ, LOCALAPPDATA=str(stop.parents[2]))
    p = subprocess.run([*command, str(guard), "-ExePath", str(exe), "-WorkDirectory", str(work)],
                       env=env, capture_output=True, text=True, timeout=15)
    assert p.returncode != 0 and "Isolated launch blocked" in p.stderr
    assert "guard cleared" not in p.stdout
