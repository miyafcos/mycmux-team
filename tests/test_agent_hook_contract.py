from __future__ import annotations

import json
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
from contextlib import nullcontext
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parents[1]
LAUNCHER_SH = REPO_ROOT / "src-tauri" / "src" / "launcher.sh"
LAUNCHER_PS1 = REPO_ROOT / "src-tauri" / "src" / "launcher.ps1"
TEST_TAB = "04cd6155-ace1-4a2c-9e4e-f17bad909b4c"


# A busy PC takes ten seconds or more to start a shell. These only end a hung run; the launcher's own limits stay as they are.
START_LIMIT, RUN_LIMIT = 45, 60
# The first request of a new PowerShell spends most of the launcher's limit for one attempt on loading what it needs.
# The launcher then asks again, but the servers here answer a fixed number of times. Ask another server first.
WARM_POWERSHELL = r"""
$measured = $env:MYCMUX_RUNTIME_DIR
$env:MYCMUX_RUNTIME_DIR = $env:TEST_WARM_DIR
$null = Get-MycmuxHookCapability claude
$env:MYCMUX_RUNTIME_DIR = $measured
"""


class CapabilityServer:
    def __init__(self, runtime_dir: Path, replies: tuple[str, ...] = ("legacy", "legacy")) -> None:
        self.runtime_dir = runtime_dir
        self.replies = replies
        self.requests: list[dict[str, object]] = []
        self.error: BaseException | None = None
        self.listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.listener.bind(("127.0.0.1", 0))
        self.listener.listen()
        self.listener.settimeout(START_LIMIT)
        self.port = self.listener.getsockname()[1]
        runtime_dir.mkdir(parents=True)
        file = "delayed.port" if replies == ("late-port",) else "mycmux.port"
        (runtime_dir / file).write_text(str(self.port), encoding="utf-8")
        (runtime_dir / "mycmux.token").write_text("broad-test-token", encoding="utf-8")
        self.thread = threading.Thread(target=self._serve, daemon=True)

    def __enter__(self) -> "CapabilityServer":
        self.thread.start()
        return self

    def __exit__(self, *_: object) -> None:
        self.thread.join(timeout=RUN_LIMIT)
        self.listener.close()
        assert not self.thread.is_alive(), "capability test server did not finish"
        if self.error is not None:
            raise self.error

    def _serve(self) -> None:
        try:
            if self.replies == ("late-port",):
                until = time.monotonic() + START_LIMIT
                while not (self.runtime_dir / "starting").exists():
                    assert time.monotonic() < until, "launcher did not start"
                    time.sleep(0.005)
                time.sleep(0.3)
                (self.runtime_dir / "delayed.port").rename(self.runtime_dir / "mycmux.port")
            for index, reply in enumerate(self.replies, 1):
                connection, _ = self.listener.accept()
                with connection, connection.makefile("rb") as reader:
                    connection.settimeout(10)
                    request = json.loads(reader.readline())
                    self.requests.append(request)
                    if index == 1:
                        started = time.monotonic()
                    if reply == "no-offer":
                        # No receipt is sent if even the first reply is missing.
                        try:
                            assert reader.readline() == b""
                        except ConnectionResetError:
                            pass
                        continue
                    if reply == "rejected":
                        connection.sendall(b'{"error":"private test detail"}\n')
                        continue
                    if reply == "slow":
                        time.sleep(0.5)
                    response = {
                        "id": index,
                        "result": {
                            "hook_cap": f"capability-{index}",
                            "protocol_major": 1,
                            "protocol_minor": 0,
                        },
                        "error": None,
                    }
                    if reply != "legacy":
                        response["result"]["confirm_delivery"] = True
                    connection.sendall(json.dumps(response).encode("utf-8") + b"\n")
                    if reply == "legacy":
                        continue
                    assert reader.readline().rstrip(b"\r\n") == b"received"
                    if reply == "timeout":
                        # Keep the offer provisional until the launcher abandons it.
                        try:
                            assert reader.readline() == b""
                        except ConnectionResetError:
                            pass
                        assert time.monotonic() - started <= 2.0
                    else:
                        connection.sendall(b'{"result":{"ready":true}}\n')
        except BaseException as error:  # surfaced on the test thread
            self.error = error


def warm_server(folder: Path) -> CapabilityServer:
    server = CapabilityServer(folder, ("ready", "ready"))
    server.thread.start()
    return server


def launcher_environment(tmp_path: Path, runtime_dir: Path, capture: Path) -> dict[str, str]:
    home = tmp_path / "home"
    bin_dir = home / "bin"
    bin_dir.mkdir(parents=True)
    fake = bin_dir / "claude.cmd"
    fake.write_text(
        "@echo off\r\nif defined MYCMUX_LAUNCH_KIND (echo %MYCMUX_HOOK_CAP%^|%MYCMUX_LAUNCH_KIND%>>\"%MYCMUX_CAPTURE%\") else (echo %MYCMUX_HOOK_CAP%^|none>>\"%MYCMUX_CAPTURE%\")\r\n",
        encoding="utf-8",
    )
    appdata = tmp_path / "appdata"
    appdata.mkdir()
    env = os.environ.copy()
    env.pop("MYCMUX_HOOK_CAP", None)
    env.update(
        {
            "HOME": str(home),
            "USERPROFILE": str(home),
            "APPDATA": str(appdata),
            "MYCMUX_RUNTIME_DIR": str(runtime_dir),
            "MYCMUX_PANE_SESSION_ID": "terminal-test",
            "MYCMUX_HOOK_WRAPPERS_ONLY": "1",
            "MYCMUX_CAPTURE": str(capture),
        }
    )
    return env


def git_bash_path() -> str | None:
    candidates = [
        Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/bin/bash.exe",
        Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/usr/bin/bash.exe",
        Path(os.environ.get("LOCALAPPDATA", "")) / "Programs/Git/bin/bash.exe",
    ]
    return next((str(path) for path in candidates if path.is_file()), None)


def assert_two_launches(server: CapabilityServer, capture: Path) -> None:
    assert capture.read_text(encoding="utf-8").splitlines() == [
        "capability-1|resume",
        "capability-2|none",
    ]
    assert [request["cmd"] for request in server.requests] == [
        "launch.issue_hook_cap",
        "launch.issue_hook_cap",
    ]
    for request in server.requests:
        assert request["token"] == "broad-test-token"
        assert request["args"] == {
            "terminal_session_id": "terminal-test",
            "provider": "claude",
        }


def test_bash_two_launches_in_one_shell_receive_fresh_capabilities(tmp_path: Path) -> None:
    bash = git_bash_path()
    if bash is None:
        pytest.skip("bash is unavailable")
    runtime = tmp_path / "runtime-bash"
    capture = tmp_path / "bash-caps.txt"
    env = launcher_environment(tmp_path / "bash", runtime, capture)
    env["MYCMUX_LAUNCHER_PATH"] = LAUNCHER_SH.as_posix()
    with CapabilityServer(runtime) as server:
        subprocess.run(
            [bash, "-c", 'source "$MYCMUX_LAUNCHER_PATH"; __MYCMUX_PENDING_LAUNCH_KIND=resume; claude; claude'],
            env=env,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=RUN_LIMIT,
            # Git Bash leaves a shared console on code page 65001; give it its own hidden console so
            # later tests in the same run keep the console they started with (the perf-report tests need 932).
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    assert_two_launches(server, capture)


def test_powershell_two_launches_in_one_shell_receive_fresh_capabilities(
    tmp_path: Path,
) -> None:
    powershell = shutil.which("powershell")
    if powershell is None:
        pytest.skip("Windows PowerShell is unavailable")
    runtime = tmp_path / "runtime-powershell"
    capture = tmp_path / "powershell-caps.txt"
    env = launcher_environment(tmp_path / "powershell", runtime, capture)
    env["MYCMUX_LAUNCHER_PATH"] = str(LAUNCHER_PS1)
    env["TEST_WARM_DIR"] = str(tmp_path / "warm")
    with warm_server(tmp_path / "warm").listener, CapabilityServer(runtime) as server:
        subprocess.run(
            [
                powershell,
                "-NoLogo",
                "-NoProfile",
                "-Command",
                ". $env:MYCMUX_LAUNCHER_PATH\n" + WARM_POWERSHELL + "$script:MycmuxPendingLaunchKind = 'resume'; claude; claude",
            ],
            env=env,
            check=True,
            capture_output=True,
            text=True,
            timeout=RUN_LIMIT,
        )
    assert_two_launches(server, capture)


def restore_shell(engine: str) -> str:
    if engine == "powershell":
        executable = shutil.which("powershell") or shutil.which("pwsh")
    else:
        executable = git_bash_path() if os.name == "nt" else shutil.which("bash")
    if not executable:
        pytest.skip(f"{engine} unavailable")
    return executable


def run_restore_hook(runtime: Path, engine: str, executable: str, *, grok: str = "") -> list[str]:
    if engine == "powershell":
        args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]
        launcher = LAUNCHER_PS1
        probe = r"""
$ErrorActionPreference = 'Stop'
function Test-Codex {
  if ($env:MYCMUX_LAUNCH_KIND -ne 'resume') { throw 'missing launch kind' }
  if ($null -eq $env:MYCMUX_HOOK_CAP) { 'without' }
  elseif ($env:MYCMUX_HOOK_CAP -eq 'capability-1') { 'first' }
  elseif ($env:MYCMUX_HOOK_CAP -eq 'capability-2') { 'second' }
  else { throw 'unexpected grant' }
}
$script:MycmuxPendingLaunchKind = 'resume'
if ($env:TEST_GROK -eq 'picker') {
  $script:MycmuxPendingLaunchKind = 'grok-picker'
  Invoke-MycmuxAgentWithHook grok Test-Codex @('--no-alt-screen', '--permission-mode', 'auto')
} elseif ($env:TEST_GROK -in @('--continue', '-c')) {
  Invoke-MycmuxAgentWithHook grok Test-Codex @('--no-alt-screen', $env:TEST_GROK)
} elseif ($env:TEST_GROK -eq 'prompt') {
  Invoke-MycmuxAgentWithHook grok Test-Codex @('--no-alt-screen', '--', '--continue')
} else {
  Invoke-MycmuxAgentWithHook codex Test-Codex @('resume')
}
if ($null -ne $env:MYCMUX_HOOK_CAP) { throw 'leaked grant' }
"""
    else:
        args = ["--noprofile", "--norc", "-c"]
        launcher = LAUNCHER_SH
        probe = r"""
set -e
__mycmux_python() { [ -n "$TEST_PYTHON" ] || return 1; printf '%s\n' "$TEST_PYTHON"; }
test_codex() {
  [ "$MYCMUX_LAUNCH_KIND" = resume ] || exit 1
  case "$MYCMUX_HOOK_CAP" in
    capability-1) echo first ;;
    capability-2) echo second ;;
    "") echo without ;;
    *) exit 2 ;;
  esac
}
__MYCMUX_PENDING_LAUNCH_KIND=resume
if [ "$TEST_GROK" = picker ]; then
  __MYCMUX_PENDING_LAUNCH_KIND=grok-picker
  __mycmux_with_hook_cap grok test_codex --no-alt-screen --permission-mode auto
elif [ "$TEST_GROK" = --continue ] || [ "$TEST_GROK" = -c ]; then
  __mycmux_with_hook_cap grok test_codex --no-alt-screen "$TEST_GROK"
elif [ "$TEST_GROK" = prompt ]; then
  __mycmux_with_hook_cap grok test_codex --no-alt-screen -- --continue
else
  __mycmux_with_hook_cap codex test_codex resume
fi
[ -z "$MYCMUX_HOOK_CAP" ]
"""
    # Start the clock after shell initialization, leaving time for both file operations.
    if (runtime / "delayed.port").exists():
        probe = (
            '[IO.File]::WriteAllText((Join-Path $env:MYCMUX_RUNTIME_DIR "starting"), ""); Start-Sleep -Milliseconds 75\n'
            if engine == "powershell" else ': > "$MYCMUX_RUNTIME_DIR/starting"; sleep 0.075\n'
        ) + probe
    if engine == "powershell":
        probe = WARM_POWERSHELL + probe
    source = launcher.read_text(encoding="utf-8")
    hooks = "".join(
        part.split("# END CODEX RESTORE HOOKS", 1)[0]
        for part in source.split("# BEGIN CODEX RESTORE HOOKS")[1:]
    )
    env = os.environ.copy()
    env.pop("MYCMUX_HOOK_CAP", None)
    env.update(
        MYCMUX_PANE_SESSION_ID="terminal-test",
        MYCMUX_TAB_ID=TEST_TAB,
        TEST_GROK=grok,
        MYCMUX_RUNTIME_DIR=runtime.as_posix(),
        TEST_WARM_DIR=(runtime / "warm").as_posix(),
        MYCMUX_DISPATCH_GUARD="off",
        TEST_PYTHON="" if engine == "bash-no-python" else Path(sys.executable).as_posix(),
    )
    with warm_server(runtime / "warm").listener if engine == "powershell" else nullcontext():
        result = subprocess.run(
            [executable, *args, hooks + probe],
            env=env,
            capture_output=True,
            text=True,
            timeout=RUN_LIMIT,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
    assert result.returncode == 0, result.stderr
    assert not result.stderr
    return result.stdout.splitlines()


def assert_hook_outcome(runtime: Path, output: list[str], expected: str) -> str | None:
    assert output == [expected]
    markers = list((runtime / "hook-failures").glob("*"))
    if expected != "without":
        assert not markers
        return
    (marker,) = markers
    tab, reason, nonce = marker.name.split(".", 2)
    assert tab == TEST_TAB
    assert reason in {"timeout", "unavailable", "rejected", "invalid", "helper"}
    assert nonce and "private" not in nonce and "capability" not in nonce
    assert marker.read_bytes() == b""
    return reason


@pytest.mark.parametrize("engine", ["powershell", "bash"])
@pytest.mark.parametrize(("replies", "expected"), [
    (("slow",), "first"),
    (("late-port",), "first"),
    (("no-offer", "ready"), "second"),
    (("timeout", "ready"), "second"),
    (("timeout", "timeout"), "without"),
    (("rejected", "rejected"), "without"),
])
def test_restore_hook_uses_only_a_confirmed_grant(
    tmp_path: Path, engine: str, replies: tuple[str, ...], expected: str,
) -> None:
    executable = restore_shell(engine)
    runtime = tmp_path / "runtime"
    with CapabilityServer(runtime, replies) as server:
        output = run_restore_hook(runtime, engine, executable)
    assert len(server.requests) == len(replies)
    for request in server.requests:
        assert request["cmd"] == "launch.issue_hook_cap"
        assert request["confirm_delivery"] is True
        assert request["args"] == {"provider": "codex", "terminal_session_id": "terminal-test"}
    reason = assert_hook_outcome(runtime, output, expected)
    if replies == ("timeout", "timeout"):
        assert reason == "timeout"


def test_bash_classifies_pre_310_socket_timeout_as_a_timeout(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    # Python 3.9 has a distinct socket.timeout, even on platforms with TimeoutError.
    class LegacyTimeout(OSError):
        pass

    def timeout(*args, **kwargs):
        raise LegacyTimeout

    runtime = tmp_path / "runtime"
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(runtime))
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", "terminal-test")
    monkeypatch.setenv("MYCMUX_HOOK_PROVIDER", "codex")
    monkeypatch.setattr(socket, "timeout", LegacyTimeout)
    monkeypatch.setattr(socket, "create_connection", timeout)
    helper = LAUNCHER_SH.read_text(encoding="utf-8").split("__mycmux_issue_hook_cap() (", 1)[1]
    source = helper.split("<<'PY'", 1)[1].split("\n", 1)[1].split("\nPY\n", 1)[0]
    with CapabilityServer(runtime, ()), pytest.raises(SystemExit) as stopped:
        exec(source, {})
    assert stopped.value.code == 2


@pytest.mark.parametrize("engine", ["powershell", "bash"])
@pytest.mark.parametrize("grok", ["picker", "--continue", "-c", "prompt"])
def test_grok_picker_reports_its_own_pty_without_guessing_a_conversation(
    tmp_path: Path, engine: str, grok: str,
) -> None:
    executable = restore_shell(engine)
    runtime = tmp_path / "runtime"
    with CapabilityServer(runtime, ("ready",)) as server:
        output = run_restore_hook(runtime, engine, executable, grok=grok)
    (request,) = server.requests
    expected = {"provider": "grok", "terminal_session_id": "terminal-test"}
    if grok == "picker":
        expected["grok_picker"] = True
    assert request["args"] == expected
    assert_hook_outcome(runtime, output, "first")


@pytest.mark.parametrize("engine", ["powershell", "bash", "bash-no-python"])
def test_restore_hook_reports_failure_even_without_a_socket(tmp_path: Path, engine: str) -> None:
    output = run_restore_hook(tmp_path, engine, restore_shell(engine))
    assert_hook_outcome(tmp_path, output, "without")


@pytest.mark.parametrize("engine", ["powershell", "bash", "zsh"])
def test_nested_launches_leave_parent_hook_active(engine: str) -> None:
    executable = shutil.which(engine)
    if engine == "powershell":
        executable = executable or shutil.which("pwsh")
    if engine == "bash" and os.name == "nt":
        executable = git_bash_path()
    if not executable:
        pytest.skip(f"{engine} unavailable")

    # Exercise the shared launch function without starting a CLI or a hook server.
    if engine == "powershell":
        source = LAUNCHER_PS1.read_text(encoding="utf-8")
        start = source.index("function global:Invoke-MycmuxAgentWithHook {")
        args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]
        probe = r"""
$ErrorActionPreference = 'Stop'
function Get-MycmuxHookCapability { throw 'unexpected grant request' }
function Test-Child {
  if ($null -ne $env:MYCMUX_HOOK_CAP) { throw 'inherited grant' }
  'child'
}
function Test-Parent {
  if ($env:MYCMUX_HOOK_CAP -ne 'fixture-parent') { throw 'lost parent grant' }
  'parent'
}
Test-Parent
foreach ($i in 1..3) {
  Invoke-MycmuxAgentWithHook claude Test-Child @('--version')
  Test-Parent
  Invoke-MycmuxAgentWithHook claude Test-Child @('-p', 'sample')
  Test-Parent
  Invoke-MycmuxAgentWithHook codex Test-Child @('exec', 'sample')
  Test-Parent
}
"""
    else:
        source = LAUNCHER_SH.read_text(encoding="utf-8")
        start = source.index("__mycmux_with_hook_cap() {")
        args = ["-f", "-c"] if engine == "zsh" else ["--noprofile", "--norc", "-c"]
        probe = r"""
set -e
__mycmux_issue_hook_cap() { echo 'unexpected grant request' >&2; }
__mycmux_ensure_dispatch_guard() { :; }
test_child() { [ -z "${MYCMUX_HOOK_CAP+x}" ] || exit 2; echo child; }
test_parent() { [ "$MYCMUX_HOOK_CAP" = fixture-parent ] || exit 3; echo parent; }
test_parent
for i in 1 2 3; do
  __mycmux_with_hook_cap claude test_child --version
  test_parent
  __mycmux_with_hook_cap claude test_child -p sample
  test_parent
  __mycmux_with_hook_cap codex test_child exec sample
  test_parent
done
"""
    function = source[start : source.index("\n}\n", start) + 3]
    result = subprocess.run(
        [executable, *args, function + probe],
        env=dict(os.environ, MYCMUX_HOOK_CAP="fixture-parent", MYCMUX_PANE_SESSION_ID="terminal-test"),
        text=True,
        capture_output=True,
        timeout=RUN_LIMIT,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    )
    assert result.returncode == 0, result.stderr
    assert "unexpected grant request" not in result.stderr
    assert result.stdout.splitlines() == ["parent"] + ["child", "parent"] * 9


def test_hook_identity_and_log_contracts_are_fixed_in_source() -> None:
    model = (REPO_ROOT / "src-tauri/src/agent_state/model.rs").read_text(encoding="utf-8")
    hook = (REPO_ROOT / "src-tauri/src/agent_state/hook.rs").read_text(encoding="utf-8")
    socket_rs = (REPO_ROOT / "src-tauri/src/socket.rs").read_text(encoding="utf-8")
    wire = (REPO_ROOT / "docs/plans/2026-08-30-agent-hook-wire-v1.md").read_text(
        encoding="utf-8"
    )

    launch_slot = model[model.index("pub(crate) struct LaunchSlot") :]
    launch_slot = launch_slot[: launch_slot.index("}")]
    assert "terminal_session_id" in launch_slot
    assert "pane_id" not in launch_slot
    assert 'current_launch: HashMap<(TerminalSessionId, Provider), LaunchId>' in hook
    assert 'match command {\n            "hook.health"' in hook
    assert '"hook.observe" => self.observe' in hook
    assert "classify_and_strip_credentials" in socket_rs
    assert 'command.starts_with("hook.")' in socket_rs
    assert "unauthorized" in wire
    assert "stale_launch" in wire
    assert "wrong_provider" in wire
    assert "queue_dropped" in wire
    assert "too_large" in wire
    assert "malformed" in wire

    for line in (hook + "\n" + socket_rs).splitlines():
        if "diag_" in line or "eprintln!" in line or "println!" in line:
            assert "hook_cap" not in line.lower()


def test_terminal_session_id_generation_lifetime_and_reuse_contract() -> None:
    constants = (REPO_ROOT / "src/lib/constants.ts").read_text(encoding="utf-8")
    layout_store = (REPO_ROOT / "src/stores/workspaceLayoutStore.ts").read_text(
        encoding="utf-8"
    )
    manager = (REPO_ROOT / "src-tauri/src/pty/manager.rs").read_text(
        encoding="utf-8"
    )

    assert "`${SESSION_ID_PREFIX}-${workspaceId}-${paneId}`" in constants
    assert "const tabId = options?.id ?? uuid();" in layout_store
    assert "makeSessionId(workspaceId, `${paneId}-${tabId}`)" in layout_store
    assert "if let Some(session) = sessions.get(&session_id)" in manager
    assert "sessions.insert(session_id, session);" in manager
    assert "existing_session_reattaches_without_spawning" in manager
    assert "missing_session_spawns_once_and_is_inserted" in manager
