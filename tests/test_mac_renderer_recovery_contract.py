"""Protect Windows parity, shipping isolation and Mac notification boundaries.

Only the working tree is read (no fixed base commit), so the checks also hold in the
public mirror, whose history does not carry the private commits.
"""
import importlib.util
import json
import os
import re
import shutil
import sys
import runpy
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

ROOT=Path(__file__).resolve().parents[1]
WATCHDOG=ROOT/'src-tauri/src/watchdog.rs'

def gates(source,signature):
    """The cfg attribute above each occurrence of an item, skipping doc comments and derives."""
    found=[]
    start=source.find(signature)
    while start!=-1:
        above=source[:source.rfind('\n',0,start)].splitlines()
        gate=next((line.strip() for line in reversed(above)
            if not line.strip().startswith(('///','#[derive'))),'')
        found.append(gate)
        start=source.find(signature,start+1)
    return found

def body(source,name):
    start=source.index('{',source.index('fn '+name+'('))
    depth=0
    for i in range(start,len(source)):
        depth+=(source[i]=='{')-(source[i]=='}')
        if depth==0:return source[start:i+1]
    raise AssertionError('unbalanced function '+name)

def test_renderer_recovery_is_partitioned_by_platform():
    # The Mac path is separate code: none of it compiles into the Windows build,
    # and the Windows callback, queue and recovery keep their own definitions.
    source=WATCHDOG.read_text(encoding='utf-8')
    assert gates(source,'fn register_process_failed(')==['#[cfg(windows)]',
        '#[cfg(not(any(windows, target_os = "macos")))]','#[cfg(target_os = "macos")]']
    assert gates(source,'fn queue_renderer_failure(')==['#[cfg(windows)]','#[cfg(target_os = "macos")]']
    assert gates(source,'fn recover_renderers(')==['#[cfg(not(target_os = "macos"))]','#[cfg(target_os = "macos")]']
    for item in ['struct MacReloadBudget','impl MacReloadBudget','mod mac_process_failed',
                 'use register_process_failed as register_mac_process_failed']:
        assert gates(source,item)==['#[cfg(target_os = "macos")]'],item

def test_both_platforms_heartbeat_identity_comes_from_the_caller_and_prunes_closed_views():
    source=WATCHDOG.read_text(encoding='utf-8')
    assert source.count('pub async fn report_renderer_heartbeat(')==1
    assert 'struct MacRendererWatches' not in source
    assert 'Mutex<RendererWatch>' not in source
    for item in ['struct RendererWatches', 'impl RendererWatches', 'fn renderers()']:
        assert all(not gate.startswith('#[cfg(') for gate in gates(source,item)),item
    command=body(source,'report_renderer_heartbeat')
    assert 'caller: tauri::Webview' in source
    assert 'heartbeat(caller.label(), &heartbeat, renderer_clock_ms())' in command
    assert 'renderers().lock()' in command
    assert 'let recovery_now_ms = renderer_clock_ms();' in source
    assert '.poll(recovery_now_ms, |label| app.get_webview(label).is_some())' in source
    assert 'failure_receiver.try_iter().chain(silent), recovery_now_ms, &mut lines);' in source
    assert 'self.views.retain(|label, _| exists(label))' in source
    assert '[renderer] heap_used_mib={heap}' in source
    assert 'webview={label}' in body(source,'heartbeat') or 'format!("{line} webview={label}")' in source
    for name in ['a_spare_heartbeat_cannot_conceal_a_silent_main_renderer',
                 'a_live_main_heartbeat_cannot_conceal_a_silent_child_renderer',
                 'destroyed_renderers_are_pruned_without_false_silence',
                 'shared_legacy_heartbeat_masks_silence_but_per_view_watches_do_not',
                 'per_view_renderer_metrics_keep_the_existing_prefix_and_rate_limits']:
        assert gates(source,'fn '+name+'(')==['#[test]'],name

def test_mac_creation_registrations_are_macos_only():
    for relative in ['src-tauri/src/lib.rs','src-tauri/src/commands/window.rs','src-tauri/src/commands/webpane.rs']:
        source=(ROOT/relative).read_text(encoding='utf-8')
        gated=re.findall(r'^[ \t]*#\[cfg\(target_os = "macos"\)\]\n[ \t]*(?:crate::)?watchdog::register_mac_process_failed\(',source,flags=re.M)
        assert len(gated)==1,relative
        assert source.count('register_mac_process_failed(')==1,relative

def test_wry_delegate_class_name_follows_the_locked_wry_version():
    # wry registers its delegate class under module_path + crate version. A wry update
    # renames the class, and the Mac hook would then only log a mismatch and never recover.
    lock=(ROOT/'src-tauri/Cargo.lock').read_text(encoding='utf-8')
    versions=re.findall(r'^name = "wry"\nversion = "([^"]+)"$',lock,flags=re.M)
    assert len(versions)==1,versions
    names=re.findall(r'WryNavigationDelegate([0-9][0-9A-Za-z.+-]*)"',WATCHDOG.read_text(encoding='utf-8'))
    assert names==versions,(names,versions)

def test_test_only_fault_injection_stays_out_of_shipped_builds():
    lib=(ROOT/'src-tauri/src/lib.rs').read_text(encoding='utf-8')
    assert '#[cfg(feature = "e2e")]\nmod e2e;' in lib
    e2e=(ROOT/'src-tauri/src/e2e.rs').read_text(encoding='utf-8')
    assert body(e2e,'dispatch').index('!crate::test_profile::is_active()')<body(e2e,'dispatch').index('"e2e.renderer"')
    injection=body(e2e,'renderer_action')
    assert '_webProcessIdentifier' in injection
    assert 'pid <= 1 || pid == std::process::id() as i32' in injection
    assert 'libc::kill(pid, libc::SIGKILL)' in injection
    features=(ROOT/'src-tauri/Cargo.toml').read_text(encoding='utf-8').split('\n[features]\n',1)[1].split('\n[',1)[0]
    assert re.search(r'^e2e = \[\]$',features,flags=re.M)
    default=re.search(r'^default\s*=\s*\[([^\]]*)\]',features,flags=re.M)
    assert default is None or 'e2e' not in default.group(1)

def test_termination_callback_forwards_wry_and_only_enqueues():
    source=(ROOT/'src-tauri/src/watchdog.rs').read_text(encoding='utf-8')
    callback=body(source,'terminated')
    assert 'original(delegate, selector, view)' in callback
    assert 'objc_getAssociatedObject' in callback
    assert 'queue_renderer_failure' in callback
    for forbidden in ['.reload(','.navigate(','.recv(','.lock(', 'std::fs', 'session_manager','diag::log(']:
        assert forbidden not in callback,forbidden

def test_native_label_lifetime_is_owned_by_each_webview():
    source=(ROOT/'src-tauri/src/watchdog.rs').read_text(encoding='utf-8')
    assert 'objc_setAssociatedObject' in source
    assert 'OBJC_ASSOCIATION_RETAIN_NONATOMIC = 1' in source
    assert 'static LABEL_KEY: u8 = 0;' in source
    assert 'HashMap<usize' not in source

def test_every_mac_gui_case_is_serialized_by_the_shared_lock(monkeypatch):
    driver=(ROOT/'scripts/e2e/run_mac_robust.py').read_text(encoding='utf-8')
    resolve = runpy.run_path(str(ROOT/'scripts/e2e/mac_home.py'))['remote_mac_home']
    ssh = ["ssh", "sample-host"]
    queries = []

    def remote_home(command, *, timeout):
        queries.append(command)
        return b"/Users/qux\n"

    monkeypatch.delenv("MYCMUX_E2E_MAC_HOME", raising=False)
    monkeypatch.setattr(subprocess, "check_output", remote_home)
    assert resolve(ssh).as_posix() == "/Users/qux"
    monkeypatch.setenv("MYCMUX_E2E_MAC_HOME", "/Users/xyz")
    assert resolve(ssh).as_posix() == "/Users/xyz"
    assert queries == [[*ssh, 'printf "%s\\n" "$HOME"']]
    assert "home = remote_mac_home(ssh)" in driver
    assert 'remote = home / "Developer" / ROOT.name' in driver
    assert "command=mac_gui_command([" in driver
    assert "'scripts/e2e/mac_robust.py'" in driver
    assert 'subprocess.run(command,cwd=root)' in driver
    harness=(ROOT/'scripts/e2e/mac_robust.py').read_text(encoding='utf-8')
    assert "profile=f'{SEAT}-" in harness
    assert "['open', '-n', '-g'" in harness
    assert 'CGEventPost' not in harness and 'cliclick' not in harness


def test_mac_home_rejects_carriage_return_from_ssh(monkeypatch):
    resolver = runpy.run_path(str(ROOT / "scripts/e2e/mac_home.py"))["remote_mac_home"]
    monkeypatch.delenv("MYCMUX_E2E_MAC_HOME", raising=False)
    check_output = subprocess.check_output

    def fake_ssh(command, **kwargs):
        return check_output(
            [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'/Users/qux\\r\\n')"],
            **kwargs,
        )

    monkeypatch.setattr(subprocess, "check_output", fake_ssh)
    with pytest.raises(ValueError):
        resolver(["ssh", "fixture-mac"])
    for invalid_home in ("", "relative", "/Users/with space", "/Users/qux\n", "/Users/qux\t", "/"):
        monkeypatch.setenv("MYCMUX_E2E_MAC_HOME", invalid_home)
        with pytest.raises(ValueError):
            resolver(["ssh", "fixture-mac"])
    monkeypatch.delenv("MYCMUX_E2E_MAC_HOME")
    monkeypatch.setattr(subprocess, "check_output", lambda *a, **kw: b"/Users/qux\x00\n")
    with pytest.raises(ValueError):
        resolver(["ssh", "fixture-mac"])


def test_mac_home_rejects_root_from_local_fallback(monkeypatch):
    resolver = runpy.run_path(str(ROOT / "scripts/e2e/mac_home.py"))["local_mac_home"]
    monkeypatch.delenv("MYCMUX_E2E_MAC_HOME", raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: cls("/")))
    with pytest.raises(ValueError):
        resolver()


# The child maps the remote POSIX paths to disposable files on either OS.
# It has its own modules and HOME, as an SSH session would.
REMOTE_PYTHON = r"""
import base64
import json
import os
from pathlib import Path, PurePosixPath
import subprocess
import sys
from types import SimpleNamespace

fixture = json.load(sys.stdin)
disk = Path(fixture["disk"])
locked = []

class RemotePath(PurePosixPath):
    @classmethod
    def home(cls):
        return cls(os.environ["HOME"])

    def local(self):
        return disk.joinpath(*self.parts[1:])

    def glob(self, pattern):
        return [self / path.name for path in self.local().glob(pattern)]

    def read_text(self, **kwargs):
        return self.local().read_text(**kwargs)

    def mkdir(self, **kwargs):
        return self.local().mkdir(**kwargs)

    def write_text(self, value, **kwargs):
        return self.local().write_text(value, **kwargs)

def getpwuid(uid):
    assert uid == 501
    return SimpleNamespace(pw_dir="/Users/qux")

def run(command, *, cwd, **kwargs):
    if command[0] == "swiftc":
        return SimpleNamespace(returncode=0)
    locked.append([command, str(cwd)])
    return SimpleNamespace(returncode=0, stdout="", stderr="")

sys.modules["pathlib"] = SimpleNamespace(Path=RemotePath, PurePosixPath=PurePosixPath)
sys.modules["pwd"] = SimpleNamespace(getpwuid=getpwuid)
os.geteuid = lambda: 501
subprocess.run = run

assert "mac_home" not in sys.modules
assert fixture["caller"] not in sys.path
if fixture["remote_modules"]:
    sys.path.insert(0, fixture["remote_modules"])

try:
    exec(compile(base64.b64decode(fixture["payload"]), "<remote GUI driver>", "exec"), {})
except ImportError as error:
    if error.name != "mac_home":
        raise
    print("remote checkout has no compatible mac_home helper", file=sys.stderr)
    raise SystemExit(19) from None
except SystemExit as result:
    print(json.dumps(locked))
    raise
"""


@pytest.mark.parametrize("remote_has_current_helper", [False, True], ids=["older-checkout", "overridden-home"])
def test_mac_gui_drivers_share_lock_across_worktree_overrides(tmp_path, monkeypatch, remote_has_current_helper):
    checkout = "mycmux-wt-mac-sample-261003"
    caller = tmp_path / "caller" / checkout / "scripts/e2e"
    caller.mkdir(parents=True)
    drivers = ("run_mac_robust.py", "mac_tearout_remote.py")
    for name in (*drivers, "mac_home.py"):
        shutil.copyfile(ROOT / "scripts/e2e" / name, caller / name)
    (caller / "mac_tearout_spike.swift").write_text("// sample", encoding="utf-8")

    disk = tmp_path / "remote"
    remote_modules = disk / "modules"
    remote_modules.mkdir(parents=True)
    if remote_has_current_helper:
        shutil.copyfile(caller / "mac_home.py", remote_modules / "mac_home.py")

    first = f"/Users/qux/Developer/{checkout}"
    second = f"/Users/xyz/Developer/{checkout}"
    records = disk / first[1:] / "tmp/robust-sample"
    records.mkdir(parents=True)
    (records / "build-sample.json").write_text(
        json.dumps({"head": "sample-head", "exit": 0, "bundle": "sample.app"}), encoding="utf-8",
    )
    (disk / second[1:]).mkdir(parents=True)
    observed = []
    queries = []
    run_child = subprocess.run

    def home_query(command, *, timeout):
        assert command[-2:] == ["fixture-mac", 'printf "%s\\n" "$HOME"']
        queries.append(command[-2])
        return b"/Users/qux\n"

    def ssh(command, **options):
        assert command[0] == "ssh" and command[-2] == "fixture-mac"
        payload = re.search(r"b64decode\('([a-zA-Z0-9+/=]+)'\)", command[-1])
        assert payload, "SSH did not receive the encoded remote command"
        env = {key: os.environ[key] for key in ("SystemRoot", "WINDIR") if key in os.environ}
        env.update(HOME="/Users/qux" if not observed else "/Users/other", MYCMUX_E2E_MAC_HOME="/Users/remote")
        data = {"disk": str(disk), "caller": str(caller), "payload": payload[1],
                "remote_modules": str(remote_modules) if remote_has_current_helper else None}
        child = run_child(
            [sys.executable, "-I", "-B", "-c", REMOTE_PYTHON], cwd=disk, env=env,
            input=json.dumps(data), capture_output=True, encoding="utf-8", timeout=15,
        )
        assert child.returncode == 0, child.stderr.strip() or "remote driver failed"
        observed.extend(json.loads(child.stdout.splitlines()[-1]))
        return child

    parent_env, parent_path, parent_helper = dict(os.environ), sys.path[:], sys.modules.get("mac_home")
    with monkeypatch.context() as patch:
        patch.setenv("HOME", "/Users/caller")
        patch.setenv("MYCMUX_E2E_MAC_SSH_HOST", "fixture-mac")
        patch.delenv("MYCMUX_E2E_MAC_HOME", raising=False)
        local_spec = importlib.util.spec_from_file_location("mac_home", caller / "mac_home.py")
        assert local_spec and local_spec.loader
        caller_helper = importlib.util.module_from_spec(local_spec)
        local_spec.loader.exec_module(caller_helper)
        patch.setitem(sys.modules, "mac_home", caller_helper)
        patch.setattr(subprocess, "check_output", home_query)
        patch.setattr(subprocess, "run", ssh)
        for driver, args, override in (
            (drivers[0], ["--mode", "after", "--build-head", "sample-head"], None),
            (drivers[1], ["spike"], "/Users/xyz"),
        ):
            if override:
                patch.setenv("MYCMUX_E2E_MAC_HOME", override)
            patch.setattr(sys, "argv", [str(caller / driver), *args])
            before_ssh = dict(os.environ)
            with pytest.raises(SystemExit) as result:
                runpy.run_path(str(caller / driver), run_name="__main__")
            assert result.value.code == 0
            assert dict(os.environ) == before_ssh and sys.modules["mac_home"] is caller_helper
    assert dict(os.environ) == parent_env and sys.path == parent_path
    assert sys.modules.get("mac_home") is parent_helper

    assert queries == ["fixture-mac"]
    assert [cwd for _, cwd in observed] == [first, second]
    assert [argv[:4] for argv, _ in observed] == [["/usr/bin/lockf", "-k", "-t", "7200"]] * 2
    assert [argv[4] for argv, _ in observed] == ["/Users/qux/.mycmux-gui-e2e.lock"] * 2, (
        "the same UID must use one GUI lock despite SSH HOME and worktree overrides"
    )
    assert observed[0][0][5:] == [
        "python3", "scripts/e2e/mac_robust.py", "--bundle", "sample.app",
        "--mode", "after", "--case", "crash", "--sample", "1",
    ]
    assert observed[1][0][5:] == [f"{second}/tmp/tearout-sample/spike"]
