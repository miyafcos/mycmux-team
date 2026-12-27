"""Windows Rust runner accounting with fixed libtest process output."""

from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

from scripts import run_windows_tests as runner


EMPTY = """running 0 tests

test result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
"""
PASSING = """running 1 test
test sample ... ok

test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
"""
FAILING = """running 1 test
test sample ... FAILED

test result: FAILED. 0 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s
"""
LIB = "mycmux_lib-deadbeef.exe"
BIN = "mycmux-deadbeef.exe"


@pytest.mark.parametrize(
    ("outputs", "status", "message"),
    [
        pytest.param({LIB: (EMPTY, 0), BIN: (EMPTY, 0)}, 1, "no Rust tests ran", id="zero-tests"),
        pytest.param({LIB: ("no summary\n", 0), BIN: (PASSING, 0)}, 1, "missing mycmux_lib", id="missing-lib-summary"),
        pytest.param({BIN: (PASSING, 0)}, 1, "missing mycmux_lib", id="missing-lib-binary"),
        pytest.param({LIB: (PASSING, 0), BIN: (EMPTY, 0)}, 0, "1 Rust tests ran", id="empty-companion"),
        pytest.param({LIB: (EMPTY, 0), BIN: (PASSING, 0)}, 0, "1 Rust tests ran", id="count-across-binaries"),
        pytest.param({LIB: (FAILING, 101)}, 1, "exit 101", id="failed-test"),
        pytest.param({LIB: (FAILING, 0)}, 1, "summary reports 1 failed", id="failed-summary-zero-exit"),
        pytest.param(
            {LIB: (FAILING + PASSING, 0)}, 1, "summary reports 1 failed",
            id="earlier-failed-summary-zero-exit",
        ),
    ],
)
def test_windows_rust_harness_requires_executed_tests_and_a_lib_summary(
    monkeypatch, tmp_path, capsys, outputs, status, message
):
    exes = [tmp_path / name for name in outputs]
    for exe in exes:
        exe.touch()
    monkeypatch.setattr(runner, "os", SimpleNamespace(name="nt"))
    monkeypatch.setattr(runner, "sys", SimpleNamespace(platform="win32", stderr=sys.stderr))
    monkeypatch.setattr(runner, "MANIFEST", Path(__file__))
    monkeypatch.setattr(runner, "build_test_binaries", lambda _: exes)
    monkeypatch.setattr(runner, "find_mt_exe", lambda: tmp_path / "mt.exe")
    monkeypatch.setattr(runner, "embed_manifest", lambda *_: None)
    monkeypatch.setattr(sys, "argv", ["run_windows_tests.py"])

    def fake_executable(argv):
        stdout, code = outputs[Path(argv[0]).name]
        program = "import sys; print(sys.argv[1], end=''); sys.exit(int(sys.argv[2]))"
        return [sys.executable, "-c", program, stdout, str(code)]

    monkeypatch.setattr(runner, "subprocess", SimpleNamespace(
        PIPE=subprocess.PIPE,
        run=lambda argv, **kwargs: subprocess.run(fake_executable(argv), **kwargs),
        Popen=lambda argv, **kwargs: subprocess.Popen(fake_executable(argv), **kwargs),
    ))

    assert runner.main() == status
    captured = capsys.readouterr()
    assert message in captured.out + captured.err


@pytest.mark.parametrize("first", [7.9, 0.9, None])
def test_windows_build_waits_for_eight_gb_before_invoking_cargo(monkeypatch, tmp_path, first):
    log = tmp_path / "memory.log"
    monkeypatch.setattr(runner, "RAM_LOG", log)
    monkeypatch.setenv("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "120")
    monkeypatch.setenv("MYCMUX_SKIP_RAM_GATE", "1")
    samples = iter([None if first is None else (first, 16.0), (8.0, 16.0)])
    monkeypatch.setattr(runner, "build_memory_gb", lambda: next(samples))
    calls = []

    def wait(seconds):
        assert not calls and seconds == runner.RAM_POLL_SECONDS
        line, = log.read_text(encoding="utf-8").splitlines()
        assert ("不明" if first is None else f"{first}GB") in line
        assert "開始していません" in line and "8.0GB 以上になったら開始" in line
        calls.append("wait")

    def cargo(argv, **kwargs):
        assert calls == ["wait"]
        assert argv[:4] == ["cargo", "test", "--release", "--no-run"]
        assert argv[-2:] == ["-j", "1"]
        calls.append("build")
        return SimpleNamespace(returncode=0, stdout="", stderr="")

    monkeypatch.setattr(runner.time, "sleep", wait)
    monkeypatch.setattr(runner, "subprocess", SimpleNamespace(run=cargo))
    runner.build_test_binaries(tmp_path)
    assert calls == ["wait", "build"]
    _, started = log.read_text(encoding="utf-8").splitlines()
    assert "8.0GB" in started and "開始します" in started


def test_windows_build_refuses_to_start_after_deadline(monkeypatch, tmp_path):
    log = tmp_path / "memory.log"
    monkeypatch.setattr(runner, "RAM_LOG", log)
    monkeypatch.setenv("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "0")
    monkeypatch.setattr(runner, "build_memory_gb", lambda: (7.9, 16.0))
    monkeypatch.setattr(runner, "subprocess", SimpleNamespace(run=lambda *a, **kw: pytest.fail("cargo")))
    with pytest.raises(SystemExit, match="空きRAM"):
        runner.build_test_binaries(tmp_path)
    line, = log.read_text(encoding="utf-8").splitlines()
    assert "7.9GB" in line and "中止" in line


@pytest.mark.parametrize("gate_only", [True, False])
def test_mac_cargo_waits_for_memory_and_records_the_deferral(monkeypatch, tmp_path, gate_only):
    log = tmp_path / "memory.log"
    events = []
    percentages = iter([79, 80])
    monkeypatch.setattr(runner, "RAM_LOG", log)
    monkeypatch.setattr(runner, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setenv("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "120")
    options = ["--wait-for-build-ram"] if gate_only else []
    monkeypatch.setattr(sys, "argv", ["run_windows_tests.py", *options])

    def probe(command, **kwargs):
        if command == ["/usr/sbin/sysctl", "-n", "hw.memsize"]:
            return str(10 * 1024**3)
        assert command == ["/usr/bin/memory_pressure"]
        return f"System-wide memory free percentage: {next(percentages)}%"

    def build(command, **kwargs):
        assert command[:3] == ["cargo", "test", "--release"]
        assert events == [60]
        events.append("cargo")
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(runner.time, "sleep", events.append)
    monkeypatch.setattr(runner, "subprocess", SimpleNamespace(check_output=probe, run=build))
    assert runner.main() == 0
    assert events == ([60] if gate_only else [60, "cargo"])
    waiting, start = log.read_text(encoding="utf-8").splitlines()
    assert "7.9GB" in waiting and "開始していません" in waiting
    assert "8.0GB" in start and "開始します" in start


def test_mac_build_refuses_unreadable_memory(monkeypatch):
    monkeypatch.setattr(runner, "sys", SimpleNamespace(platform="darwin"))
    monkeypatch.setattr(runner, "subprocess", SimpleNamespace(check_output=lambda *a, **kw: "unavailable"))
    assert runner.build_memory_gb() is None


@pytest.mark.parametrize("platform,total", [("win32", 8), ("darwin", 7)])
def test_small_github_hosted_runners_log_capacity_and_start(monkeypatch, tmp_path, platform, total):
    import ctypes

    log = tmp_path / "memory.log"
    monkeypatch.setattr(runner, "RAM_LOG", log)
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setenv("RUNNER_ENVIRONMENT", "github-hosted")
    monkeypatch.setenv("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "0")
    monkeypatch.setattr(runner, "sys", SimpleNamespace(platform=platform))
    if platform == "darwin":
        def probe(command, **kwargs):
            if command == ["/usr/sbin/sysctl", "-n", "hw.memsize"]:
                return str(total * 1024**3)
            assert command == ["/usr/bin/memory_pressure"]
            return "System-wide memory free percentage: 50%"
        monkeypatch.setattr(runner, "subprocess", SimpleNamespace(check_output=probe))
    else:
        def probe(status):
            status._obj.ullTotalPhys = total * 1024**3
            status._obj.ullAvailPhys = 5 * 1024**3
            return True
        monkeypatch.setattr(runner, "os", SimpleNamespace(name="nt", environ=runner.os.environ))
        monkeypatch.setattr(ctypes, "windll", SimpleNamespace(kernel32=SimpleNamespace(
            GlobalMemoryStatusEx=probe)), raising=False)

    assert runner.wait_for_build_ram(limit_jobs=platform == "win32") == (["-j", "1"] if platform == "win32" else [])
    line, = log.read_text(encoding="utf-8").splitlines()
    assert "github-hosted" in line and f"{total}.0 GiB" in line and "8.0 GiB" in line


@pytest.mark.parametrize("actions,environment,memory", [
    ("true", "self-hosted", (5.0, 8.0)),
    ("", "github-hosted", (5.0, 8.0)),
    ("true", "github-hosted", (5.0, 8.01)),
    ("true", "github-hosted", None),
])
def test_rust_start_requirement_still_applies_outside_small_hosted_runners(
    monkeypatch, tmp_path, actions, environment, memory
):
    monkeypatch.setenv("GITHUB_ACTIONS", actions)
    monkeypatch.setenv("RUNNER_ENVIRONMENT", environment)
    monkeypatch.setenv("MYCMUX_RAM_GATE_MAX_WAIT_MIN", "0")
    monkeypatch.setattr(runner, "RAM_LOG", tmp_path / "memory.log")
    monkeypatch.setattr(runner, "build_memory_gb", lambda: memory)
    with pytest.raises(SystemExit, match="空きRAM"):
        runner.wait_for_build_ram()


def test_readme_describes_the_supported_ram_wait_setting():
    readme = (runner.REPO_ROOT / "README.md").read_text(encoding="utf-8")
    assert "MYCMUX_SKIP_RAM_GATE" not in readme
    lines = [line for line in readme.splitlines() if "MYCMUX_RAM_GATE_MAX_WAIT_MIN" in line]
    assert len(lines) == 2 and all("8 GiB" in line and "120" in line for line in lines)
