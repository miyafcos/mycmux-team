"""Exercise the perf3 supervisor and builder with disposable artifacts."""
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import time
from types import SimpleNamespace
import re

import pytest


ROOT = Path(__file__).resolve().parents[1]


def supervisor(repo, monkeypatch):
    home = repo.parent / "home"
    home.mkdir(exist_ok=True)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr(os, "geteuid", lambda: 501, raising=False)
    monkeypatch.setitem(sys.modules, "pwd", SimpleNamespace(getpwuid=lambda _: SimpleNamespace(pw_dir=str(home))))
    monkeypatch.setattr(os, "PRIO_PROCESS", 0, raising=False)
    monkeypatch.setattr(os, "getpriority", lambda *_: 0, raising=False)
    monkeypatch.setattr(os, "getloadavg", lambda: (0, 0, 0), raising=False)
    monkeypatch.setattr(time, "sleep", lambda _: None)
    monkeypatch.syspath_prepend(str(ROOT / "scripts/perf"))
    driver = runpy.run_path(str(ROOT / "scripts/perf/run-mac-resumable.py"))["main"]
    monkeypatch.setitem(driver.__globals__, "REPO", repo)
    return driver


def supervisor_args(run_dir):
    return ["run-mac-resumable.py", "--run-dir", str(run_dir), "--phases", "smoke"]


@pytest.mark.parametrize("output_name", [None, "artifacts with spaces"])
def test_perf3_supervisor_hands_output_to_build_and_measurement(tmp_path, monkeypatch, output_name):
    repo = tmp_path / "checkout"
    repo.mkdir()
    artifacts = tmp_path / output_name if output_name else repo / "tmp/perf3"
    run_dir = tmp_path / "run"
    monkeypatch.setitem(sys.modules, "fcntl", SimpleNamespace(LOCK_EX=1, LOCK_NB=2, flock=lambda *_: None))
    monkeypatch.delenv("MYCMUX_PERF3_OUTPUT_DIR", raising=False)
    if output_name:
        monkeypatch.setenv("MYCMUX_PERF3_OUTPUT_DIR", str(artifacts))

    driver = supervisor(repo, monkeypatch)
    monkeypatch.setattr(sys, "argv", supervisor_args(run_dir))
    head = "1" * 40
    monkeypatch.setattr(subprocess, "check_output", lambda *a, **kw: head + "\n")
    calls = []

    def build(command, *, env=None, **kwargs):
        calls.append("build")
        assert Path(command[1]) == repo / "scripts/perf/build-perf3.sh"
        assert env and Path(env["MYCMUX_PERF3_OUTPUT_DIR"]) == artifacts
        binary = artifacts / "mycmux-e2e.app/Contents/MacOS/mycmux"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b"disposable fixture")
        (artifacts / "build-result.json").write_text(
            json.dumps({"head": head, "exit": 0}), encoding="utf-8",
        )
        return 0

    def measure(command, *, env=None, **kwargs):
        calls.append("measure")
        assert Path(command[2]) == repo / "scripts/e2e/measure_mac.py"
        assert env and Path(env["MYCMUX_PERF3_OUTPUT_DIR"]) == artifacts
        assert (artifacts / "mycmux-e2e.app/Contents/MacOS/mycmux").is_file()
        return SimpleNamespace(pid=1, wait=lambda: 0)

    monkeypatch.setattr(subprocess, "call", build)
    monkeypatch.setattr(subprocess, "Popen", measure)
    assert driver() == 0
    assert calls == ["build", "measure"]
    assert json.loads((run_dir / "state.json").read_bytes())["status"] == "finished"

    (artifacts / "build-result.json").write_bytes(b"")
    calls.clear()
    assert driver() == 0
    assert calls == ["build", "measure"]


@pytest.mark.skipif(os.name == "nt", reason="the Mac supervisor uses POSIX flock")
@pytest.mark.parametrize("contender", ["supervisor", "probe-control"])
def test_perf3_supervisors_share_a_lock_across_outputs(tmp_path, monkeypatch, contender):
    repo = tmp_path / "checkout"
    repo.mkdir()
    driver = supervisor(repo, monkeypatch)
    monkeypatch.setattr(sys, "argv", supervisor_args(tmp_path / "first-run"))
    monkeypatch.setenv("MYCMUX_PERF3_OUTPUT_DIR", str(tmp_path / "first-output"))
    head = "1" * 40

    first_output = tmp_path / "first-output"
    second_output = tmp_path / "second-output"
    second_output.mkdir()
    second_run = tmp_path / "second-run"
    builds = []

    def build(command, *, env, **kwargs):
        output = Path(env["MYCMUX_PERF3_OUTPUT_DIR"])
        builds.append(output)
        if output == first_output:
            with monkeypatch.context() as second:
                second.setenv("HOME", str(tmp_path / "different-ssh-home"))
                second.setenv("MYCMUX_PERF3_OUTPUT_DIR", str(second_output))
                if contender == "supervisor":
                    second.setattr(sys, "argv", supervisor_args(second_run))
                    with pytest.raises(SystemExit, match="another perf3 supervisor"):
                        driver()
                else:
                    second.setattr(sys, "path", sys.path[:])
                    second.setattr(sys, "argv", ["mac-probe-control.py", "--out", str(second_run)])
                    control = runpy.run_path(str(ROOT / "scripts/perf/mac-probe-control.py"))["main"]
                    second.setitem(control.__globals__, "Measure", lambda _: pytest.fail("probe control entered a busy perf3 profile"))
                    with pytest.raises(BlockingIOError):
                        control()
            assert not (second_run / "state.json").exists()
        binary = output / "mycmux-e2e.app/Contents/MacOS/mycmux"
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"fixture")
        (output / "build-result.json").write_text(
            json.dumps({"head": head, "exit": 0}), encoding="utf-8",
        )
        return 0

    fake_subprocess = SimpleNamespace(
        check_output=lambda *args, **kwargs: head,
        call=build,
        Popen=lambda *args, **kwargs: SimpleNamespace(pid=1, wait=lambda: 0),
    )
    monkeypatch.setitem(driver.__globals__, "subprocess", fake_subprocess)
    assert driver() == 0
    assert builds == [first_output]

    monkeypatch.setenv("MYCMUX_PERF3_OUTPUT_DIR", str(second_output))
    monkeypatch.setattr(sys, "argv", supervisor_args(second_run))
    assert driver() == 0
    assert builds == [first_output, second_output]


def test_app_stop_matches_only_its_literal_bundle_and_profile(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/e2e"))
    from mycmux_e2e import App
    from scenarios import stop

    folder = tmp_path / "artifacts with [brackets]"
    app = App("perf[3]", folder / "mycmux-e2e.app")
    binary = str(app.binary)
    process = f"{binary} --profile perf[3]"
    table = {
        101: process,
        102: process + "-other",
        103: process.replace("[brackets]", "b").replace("perf[3]", "perf3"),
        104: f"parent {process}",
    }
    polls = []
    stops = []

    def pgrep(command, **kwargs):
        assert command[:2] == ["pgrep", "-f"]
        if stops and len(polls) > 2:
            table.pop(101, None)
        matches = [pid for pid, args in table.items() if re.search(command[2], args)]
        polls.append(matches)
        return SimpleNamespace(stdout="\n".join(map(str, matches)))

    monkeypatch.setattr(subprocess, "run", pgrep)
    monkeypatch.setattr(app, "terminate", lambda: stops.append("terminate"))
    monkeypatch.setattr(time, "sleep", lambda _: None)
    monkeypatch.setattr(os, "kill", lambda *args: pytest.fail("unexpected OS signal"))
    assert app.pids() == [101], "process lookup did not match the literal bundle and profile"
    stop(app)
    assert stops == ["terminate"]
    assert polls == [[101], [101], [101], []]
    assert sorted(table) == [102, 103, 104]


ZSH = shutil.which("zsh")
requires_zsh = pytest.mark.skipif(not ZSH, reason="perf3 builder is a zsh script")


def builder_workspace(tmp_path):
    repo = tmp_path / "source checkout"
    dest = repo / "scripts/perf"
    dest.mkdir(parents=True)
    for name in ("build-perf3.sh", "perf3_output.py"):
        src = ROOT / "scripts/perf" / name
        if src.is_file():
            shutil.copyfile(src, dest / name)
    env = dict(os.environ, GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
    env["MYCMUX_PERF3_OUTPUT_DIR"] = str(tmp_path / "build results")
    env["FIXTURE_BUILD_CWD"] = str(tmp_path / "observed-cwd")
    subprocess.run(["git", "init", "-q", "--template="], cwd=repo, env=env, check=True)
    subprocess.run(
        ["git", "-c", "user.name=Perf Fixture", "-c", "user.email=perf@example.invalid",
         "-c", "commit.gpgsign=false", "commit", "-qm", "fixture", "--allow-empty"],
        cwd=repo, env=env, check=True,
    )
    head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, env=env, text=True).strip()
    return repo, dest / "build-perf3.sh", head, env


# A shell function takes precedence even after the script expands PATH.
FAILED_COMPILE = 'function nice { printf "%s\\n" "$PWD" > "$FIXTURE_BUILD_CWD"; return 67; }'


@requires_zsh
def test_perf3_build_failure_receipt_survives_missing_node(tmp_path):
    _, script, head, env = builder_workspace(tmp_path)
    result = subprocess.run(
        [ZSH, "-fc", FAILED_COMPILE + '; function node { return 127; }; source "$1"', "fixture", str(script)],
        cwd=tmp_path, env=env, capture_output=True, timeout=15,
    )
    assert result.returncode == 67, "simulated build failure must be preserved"
    output = Path(env["MYCMUX_PERF3_OUTPUT_DIR"])
    receipt = output / "build-result.json"
    assert receipt.is_file() and receipt.stat().st_size, "missing Node left no usable build receipt"
    report = json.loads(receipt.read_bytes())
    assert report["exit"] == 67 and report["head"] == head
    assert Path(report["log"]).is_file()


@requires_zsh
def test_perf3_builder_uses_the_real_script_checkout_through_a_symlink(tmp_path):
    repo, script, head, env = builder_workspace(tmp_path)
    link = tmp_path / "other checkout/scripts/perf/build-perf3.sh"
    link.parent.mkdir(parents=True)
    link.symlink_to(script)
    result = subprocess.run(
        [ZSH, "-fc", FAILED_COMPILE + '; source "$1"', "fixture", str(link)],
        cwd=tmp_path, env=env, capture_output=True, timeout=15,
    )
    assert result.returncode == 67
    observed = Path(env["FIXTURE_BUILD_CWD"]).read_text(encoding="utf-8").strip()
    assert Path(observed).resolve() == repo.resolve()
    receipt = json.loads((Path(env["MYCMUX_PERF3_OUTPUT_DIR"]) / "build-result.json").read_bytes())
    assert receipt["head"] == head and receipt["exit"] == 67


@requires_zsh
def test_real_perf3_build_hands_bundle_to_measurement_and_resumes(tmp_path, monkeypatch):
    repo, script, head, builder_env = builder_workspace(tmp_path)
    shutil.copytree(ROOT / "scripts/e2e", repo / "scripts/e2e")
    artifacts = tmp_path / "artifact output [sample]"
    run_dir = tmp_path / "run"
    driver = supervisor(repo, monkeypatch)
    monkeypatch.setenv("MYCMUX_PERF3_OUTPUT_DIR", str(artifacts))
    monkeypatch.setattr(sys, "argv", supervisor_args(run_dir))
    calls = []

    fake_compile = (
        'function nice { '
        'local app=src-tauri/target/aarch64-apple-darwin/release/bundle/macos/mycmux.app; '
        'mkdir -p "$app/Contents/MacOS" && '
        'printf "fixture app" > "$app/Contents/MacOS/mycmux"; '
        '}; source "$1"'
    )

    def build(command, *, env, stdout, stderr):
        calls.append("build")
        assert Path(command[1]) == script
        env = {**builder_env, "MYCMUX_PERF3_OUTPUT_DIR": env["MYCMUX_PERF3_OUTPUT_DIR"]}
        return subprocess.call(
            [ZSH, "-fc", fake_compile, "fixture", str(script)],
            env=env, cwd=tmp_path, stdout=stdout, stderr=stderr, timeout=15,
        )

    def measure(command, *, env, stdout, stderr):
        calls.append("measure")
        assert Path(command[2]) == repo / "scripts/e2e/measure_mac.py"
        with monkeypatch.context() as patch:
            patch.setenv("MYCMUX_PERF3_OUTPUT_DIR", env["MYCMUX_PERF3_OUTPUT_DIR"])
            patch.setattr(sys, "path", sys.path[:])
            patch.setattr(sys, "argv", command[2:])
            main = runpy.run_path(command[2])["main"]
            scope = main.__globals__

            def smoke(measurement):
                assert measurement.app.bundle == artifacts / "mycmux-e2e.app", "measurement selected the wrong bundle"
                assert measurement.app.binary.read_bytes() == b"fixture app"

            def observe(argv):
                if argv[0] == "git":
                    return {"stdout": subprocess.check_output(argv, env=builder_env, text=True)}
                assert argv[:2] == ["pgrep", "-fl"]
                return {"stdout": ""}

            patch.setattr(scope["Measure"], "smoke", smoke)
            patch.setitem(scope, "stop", lambda app: None)
            patch.setitem(scope, "run", observe)
            patch.setitem(scope, "fixtures", lambda _path: {})
            patch.setitem(scope, "LoadRecorder", lambda: SimpleNamespace(begin=lambda: None, finish=lambda _: {}))
            with redirect_stdout(stdout):
                status = main()
        return SimpleNamespace(pid=1, wait=lambda: int(status))

    fake_subprocess = SimpleNamespace(
        check_output=lambda *args, **kwargs: head, call=build, Popen=measure,
    )
    monkeypatch.setitem(driver.__globals__, "subprocess", fake_subprocess)
    first = driver()
    state = json.loads((run_dir / "state.json").read_bytes())
    assert "smoke" in state["phases"], state.get("error")
    result = json.loads((Path(state["phases"]["smoke"]["out"]) / "results.json").read_bytes())
    assert first == 0 and result["complete"], [e["error"] for e in result["errors"]]
    assert result["head"] == head
    assert calls == ["build", "measure"]
    receipt = json.loads((artifacts / "build-result.json").read_bytes())
    assert receipt["head"] == head and receipt["exit"] == 0
    assert Path(receipt["log"]).is_file()
    assert result["phase_state"]["smoke"]["status"] == "finished"

    calls.clear()
    assert driver() == 0
    assert calls == [], "a completed build or measurement was repeated"
    resumed = json.loads((run_dir / "state.json").read_bytes())
    assert resumed["phases"]["smoke"] == state["phases"]["smoke"]
