"""Shared SSH, worktree home and GUI lock resolution for Mac E2E."""
import os
from pathlib import Path, PurePosixPath
import subprocess


def mac_ssh() -> list[str]:
    host = os.environ.get("MYCMUX_E2E_MAC_SSH_HOST", "")
    if not host or host.startswith("-") or any(c.isspace() or c == "\x00" for c in host):
        raise ValueError("set MYCMUX_E2E_MAC_SSH_HOST to a Mac SSH destination")
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", host]


def _checked_home(value: str) -> PurePosixPath:
    path = PurePosixPath(value)
    if path.anchor != "/" or len(path.parts) < 2 or ".." in path.parts or any(c.isspace() or c == "\x00" for c in value):
        raise ValueError("MYCMUX_E2E_MAC_HOME or the Mac home must be an absolute path without whitespace")
    return path


def _mac_account_home() -> Path:
    return Path(_checked_home(str(Path.home())))


def local_mac_home() -> Path:
    value = os.environ.get("MYCMUX_E2E_MAC_HOME")
    return Path(_checked_home(value)) if value is not None else _mac_account_home()


def remote_mac_home(ssh: list[str]) -> PurePosixPath:
    value = os.environ.get("MYCMUX_E2E_MAC_HOME")
    if value is None:
        raw = subprocess.check_output([*ssh, 'printf "%s\\n" "$HOME"'], timeout=15)
        value = raw.removesuffix(b"\n").decode("utf-8")
    return _checked_home(value)


# Embed this in the SSH payload so existing remote checkouts can run it too.
MAC_GUI_LOCK_SOURCE = """
def mac_gui_command(argv):
    import os
    import pwd
    from pathlib import Path

    account_home = Path(pwd.getpwuid(os.geteuid()).pw_dir)
    lock = account_home / ".mycmux-gui-e2e.lock"
    return ["/usr/bin/lockf", "-k", "-t", "7200", str(lock), *argv]
"""
