"""agy left off PATH by its installer is still found by both launchers."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

SOURCES = Path(__file__).resolve().parents[1] / "src-tauri" / "src"
MARK = "# agy's installer does not always reach PATH"

pytestmark = pytest.mark.skipif(os.name != "nt", reason="the install location is a Windows one")


def launcher_block(name: str, end: str) -> str:
    source = (SOURCES / name).read_text(encoding="utf-8-sig")
    start = source.index(MARK)
    return source[start:source.index(end, start) + len(end)]


def environment(local_app_data: Path, extra_path: tuple[str, ...] = ()) -> dict[str, str]:
    inherited = [p for p in os.environ.get("PATH", "").split(os.pathsep) if p and "agy" not in p.lower()]
    env = {name: os.environ[name] for name in ("SystemRoot", "PATHEXT", "TEMP") if name in os.environ}
    env["PATH"] = os.pathsep.join([*extra_path, *inherited])
    env["LOCALAPPDATA"] = str(local_app_data)
    return env


def install(root: Path) -> Path:
    folder = root / "agy" / "bin"
    folder.mkdir(parents=True)
    (folder / "agy.exe").write_bytes(b"MZ")
    return folder


def run_shell(env: dict[str, str]) -> str:
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    script = launcher_block("launcher.sh", "\nfi\n") + 'command -v agy || printf none\n'
    result = subprocess.run([bash, "-c", script], capture_output=True, text=True, encoding="utf-8",
                            env=env, timeout=60)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


def run_powershell(env: dict[str, str]) -> str:
    shell = shutil.which("powershell")
    if not shell:
        pytest.skip("PowerShell is not available")
    script = launcher_block("launcher.ps1", "\n}\n") + "\n(Get-Command agy -ErrorAction SilentlyContinue).Source"
    result = subprocess.run([shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
                            capture_output=True, text=True, encoding="utf-8", env=env, timeout=120)
    assert result.returncode == 0, result.stderr
    return result.stdout.strip()


@pytest.mark.parametrize("run", [run_shell, run_powershell])
def test_an_installed_agy_is_reachable_without_path(run, tmp_path: Path) -> None:
    install(tmp_path)
    found = run(environment(tmp_path)).replace("\\", "/").removesuffix(".exe")
    assert found.endswith("/agy/bin/agy"), found


@pytest.mark.parametrize("run", [run_shell, run_powershell])
def test_an_agy_already_on_path_stays_first(run, tmp_path: Path) -> None:
    install(tmp_path / "local")
    chosen = tmp_path / "chosen"
    chosen.mkdir()
    (chosen / "agy.exe").write_bytes(b"MZ")
    found = run(environment(tmp_path / "local", (str(chosen),))).replace("\\", "/")
    assert "/chosen/agy" in found, found
