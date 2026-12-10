"""Run the shipped collaboration examples from a child Bash with only local fixture tools."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import time

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.parametrize("peer", ["codex", "grok"])
def test_inherited_wrapper_reaches_the_bash_peer_and_restarts_a_clean_guard(tmp_path, peer):
    windows = os.name == "nt"
    if peer == "codex" and not windows:
        pytest.skip("Windows PATH-only Codex")
    bash = str(Path(os.environ.get("ProgramFiles", "C:/Program Files")) / "Git/bin/bash.exe") if windows else shutil.which("bash")
    home, bin_dir = tmp_path / "home", tmp_path / "bin"
    home.mkdir()
    bin_dir.mkdir()
    capture, guard_capture = tmp_path / "peer.txt", tmp_path / "guard.txt"
    if peer == "codex":
        # A real PE, under a fake name, records exactly the arguments it receives.
        source = tmp_path / "Peer.cs"
        source.write_text('using System; using System.IO; class Peer { static void Main(string[] args) { File.WriteAllLines(Environment.GetEnvironmentVariable("TEST_PEER"), args); } }', encoding="ascii")
        compiler = Path(os.environ["WINDIR"]) / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
        subprocess.run([str(compiler), "/nologo", "/out:" + str(bin_dir / "codex.exe"), str(source)], check=True)
    else:
        grok = home / ".grok/bin/grok"
        grok.parent.mkdir(parents=True)
        grok.write_bytes(b'#!/bin/bash\nprintf "%s\\n" "$@" > "$TEST_PEER"\n')
        grok.chmod(0o755)
    guard = home / ".claude/skills/session-dispatch/scripts/dispatch_guard.py"
    guard.parent.mkdir(parents=True)
    guard.write_text('import json,os\nfrom pathlib import Path\nPath(os.environ["TEST_GUARD"]).write_text(json.dumps([os.getenv(k) for k in ["CODEX_COLLAB","GROK_COLLAB","MYCMUX_COLLAB","MYCMUX_COLLAB_CODEX_MODELS","MYCMUX_LAUNCH_PROFILE","CLAUDE_CODE_SUBAGENT_MODEL"]]))\n', encoding="ascii")
    blocks = re.findall(r"```bash\n(.*?)\n```", (ROOT / "skills/claude/mycmux-collab/SKILL.md").read_text(encoding="utf-8"), re.S)
    child = tmp_path / "child.sh"
    child.write_bytes((blocks[0] + '\nrole=draft; work_dir=.; answer_path=result; task_prompt=fixture\n' + blocks[1 if peer == "codex" else 3] + "\n").encode())
    env = {k: os.environ[k] for k in ("SystemRoot", "WINDIR", "SystemDrive", "PATHEXT", "COMSPEC", "TEMP", "TMP") if k in os.environ}
    safe = [str(bin_dir), str(Path(sys.executable).parent)]
    if windows:
        safe += [str(Path(bash).parents[1] / "usr/bin"), str(Path(env["WINDIR"]) / "System32")]
    else:
        safe += ["/usr/bin", "/bin"]
    env.update(HOME=home.as_posix(), USERPROFILE=str(home), APPDATA=home.as_posix(), PATH=os.pathsep.join(safe),
               MYCMUX_RUNTIME_DIR=(home / "runtime").as_posix(), MYCMUX_LAUNCH_TARGET="shell", TERM="dumb",
               TEST_GUARD=guard_capture.as_posix(), TEST_PEER=capture.as_posix(), CLAUDE_CODE_SUBAGENT_MODEL="user")
    if peer == "codex":
        env["MSYSTEM"] = "MINGW64"
    parent = r"""
. "$1"
export CODEX_COLLAB=1 GROK_COLLAB=1 MYCMUX_COLLAB=codex,grok MYCMUX_COLLAB_CODEX_MODELS=fixture-model
export MYCMUX_PANE_SESSION_ID=fixture
"$BASH" --noprofile --norc "$2"
"""
    subprocess.run([bash, "--noprofile", "--norc", "-c", parent, "_", (ROOT / "src-tauri/src/launcher.sh").as_posix(), child.as_posix()],
                   env=env, cwd=home, capture_output=True, check=True, timeout=20)
    args = capture.read_text(encoding="utf-8-sig").splitlines()
    assert "fixture" in args
    if peer == "codex":
        assert "exec" in args and "check_for_update_on_startup=false" in args and "fixture-model" in args
    deadline = time.monotonic() + 5
    while not guard_capture.is_file() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert json.loads(guard_capture.read_text()) == [None, None, None, None, None, "user"]
