"""gork, Grok Build's other name, gets the same shell wrapper as grok."""

import os
import shutil
import subprocess
from pathlib import Path

import pytest

SOURCES = Path(__file__).resolve().parents[1] / "src-tauri" / "src"


def launcher_block(name: str, mark: str, end: str) -> str:
    source = (SOURCES / name).read_text(encoding="utf-8-sig")
    start = source.index(mark)
    return source[start:source.index(end, start) + len(end)]


def install(folder: Path, names: tuple[str, ...]) -> None:
    for name in names:
        (folder / name).write_bytes(b"#!/bin/sh\nexit 0\n")
        (folder / name).chmod(0o755)


@pytest.mark.parametrize("names,expected", [(("grok", "gork"), "grok:--version"), (("grok",), "none")])
def test_the_shell_launcher_wraps_gork_beside_grok(tmp_path: Path, names, expected) -> None:
    bash = shutil.which("bash")
    if not bash:
        pytest.skip("bash is not available")
    install(tmp_path, names)
    block = launcher_block("launcher.sh", "# Grok Build ships gork beside grok", "unset __mycmux_grok_path\n")
    script = (
        "grok() { printf 'grok:%s' \"$*\"; }\n"
        '__mycmux_collab_binary() { printf "%s/grok" "$FOLDER"; }\n'
        + block
        + "if declare -F gork >/dev/null; then gork --version; else printf none; fi\n"
    )
    result = subprocess.run([bash, "-c", script], capture_output=True, text=True, encoding="utf-8", timeout=60,
                            env={**os.environ, "FOLDER": tmp_path.as_posix()})
    assert result.returncode == 0, result.stderr
    assert result.stdout == expected


@pytest.mark.parametrize("names,expected", [(("grok.exe", "gork.exe"), "grok:--version"), (("grok.exe",), "none")])
def test_the_powershell_launcher_wraps_gork_beside_grok(tmp_path: Path, names, expected) -> None:
    shell = shutil.which("powershell") or shutil.which("pwsh")
    if not shell:
        pytest.skip("PowerShell is not available")
    install(tmp_path, names)
    block = launcher_block("launcher.ps1", "# Grok Build ships gork.exe", "{ grok @args }\n}\n")
    script = (
        "function global:grok { \"grok:$args\" }\n"
        f"$global:MycmuxGrokExecutable = '{tmp_path / 'grok.exe'}'\n"
        + block
        + "if (Get-Command gork -CommandType Function -ErrorAction SilentlyContinue) { gork --version } else { 'none' }\n"
    )
    result = subprocess.run([shell, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
                            capture_output=True, text=True, encoding="utf-8", timeout=120)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == expected
