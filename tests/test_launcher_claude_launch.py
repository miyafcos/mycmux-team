from __future__ import annotations
"""Run the full launchers with fake agents in isolated homes."""
import json
import os
from pathlib import Path, PureWindowsPath
import re
import shutil
import uuid
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
SESSION_ID = "e0a4018a-280a-4c99-a41c-d88b43fbf1c3"
PANE_ID = "50e9077c-2a62-407c-865e-44a5f2f70c5b"
SPACED_HOME = "sample home"
JAPANESE_HOME = "例の作業 ' home"
SAMPLE_PROJECT = "sample project"
LAUNCHERS = {"bash": "launcher.sh", "powershell": "launcher.ps1"}
LAUNCH_TIMEOUT_SECONDS = 50
CLAUDE_NEW = ["--session-id", SESSION_ID, "--allow-dangerously-skip-permissions", "--permission-mode", "auto"]
SUBAGENT_PROMPT = (
    "Subagent model candidates: sonnet, haiku. When you start a subagent, pass one of these as its model, "
    "choosing by the weight of the task."
)
PROMPT = (
    "[mycmux] Collaboration for this session: MYCMUX_COLLAB=codex,agy,grok. "
    "codex (CODEX_COLLAB=1, models: gpt-6.2-sol, gpt-6.2-astra; effort max; pick the model that fits each role). "
    "agy (AGY_COLLAB=1, models: gemini-4-carbon-medium, gemini-4-carbon-high; effort high; pick the model that fits each role). "
    "grok (GROK_COLLAB=1, models: grok-4.7, grok-4.6; effort high; pick the model that fits each role). "
    "If the MYCMUX_COLLAB environment variable differs from the value in this prompt, report that collaboration is inactive. "
    "At the start, decide the role of each tool (first draft, independent check, both, or none) and state it in one line. "
    "Before calling a tool, check its usage quota. At the end, confirm each tool fulfilled its role and report any shortfall. "
    "If the mycmux-collab skill is installed, follow it. If your own environment already defines rules for these tools, those take precedence. "
    + SUBAGENT_PROMPT
)
PROFILE_NAME = "v3-2d6b62ff84db5992b75a2ee9"
PROFILE_ENV = {
    "CODEX_COLLAB": "1", "AGY_COLLAB": "1", "GROK_COLLAB": "1", "MYCMUX_COLLAB": "codex,agy,grok",
    "MYCMUX_COLLAB_CODEX_MODELS": "gpt-6.2-sol,gpt-6.2-astra", "MYCMUX_COLLAB_CODEX_EFFORT": "max",
    "MYCMUX_COLLAB_AGY_MODELS": "gemini-4-carbon-medium,gemini-4-carbon-high", "MYCMUX_COLLAB_AGY_EFFORT": "high",
    "MYCMUX_COLLAB_GROK_MODELS": "grok-4.7,grok-4.6", "MYCMUX_COLLAB_GROK_EFFORT": "high",
    "MYCMUX_SUBAGENT_MODELS": "sonnet,haiku",
}
PROFILE_RECORD = {
    "subagent_models": ["sonnet", "haiku"],
    "collab": {
        "agy": {"models": ["gemini-4-carbon-medium", "gemini-4-carbon-high"], "effort": "high"},
        "codex": {"models": ["gpt-6.2-sol", "gpt-6.2-astra"], "effort": "max"},
        "grok": {"models": ["grok-4.7", "grok-4.6"], "effort": "high"},
    },
}
CHILD_KEYS = (*PROFILE_ENV, "CLAUDE_CODE_SUBAGENT_MODEL", "MYCMUX_LAUNCH_PROFILE", "MYCMUX_COLLAB_CODEX_MODEL")


def write_executable(path: Path, source: str) -> None:
    path.write_bytes(source.encode("utf-8"))
    path.chmod(0o755)


def transcript_path(home, layout_cwd: str):
    project = re.sub(r"[^A-Za-z0-9]", "-", layout_cwd)
    return home / ".claude" / "projects" / project / f"{SESSION_ID}.jsonl"


DECLARED_PROMPT = 'Check the "sample" & report.\nSecond line: 日本語'


def capture_launch(
    shell: str, root: Path, flag: str | None,
    *, launcher: Path | None = None, mode: str = "new", target: str = "claude",
    model: str | None = None, effort: str | None = None, windows_bash: bool = False,
    spaced_home: bool = False, marked: bool = False, guard_probe: bool = False,
    home_name: str | None = None, parent_zsh: bool = False, start_at_parent: bool = False,
    expect_launch: bool = True, runtime_name: str = "runtime", handoff_name: str = "handoff.md", tab_id: str = SESSION_ID,
    missing_profile_path: str | None = None, timeout: int = LAUNCH_TIMEOUT_SECONDS,
) -> dict:
    launcher = launcher or ROOT / "src-tauri/src" / LAUNCHERS[shell]
    if (windows_bash or shell == "powershell") and os.name != "nt":
        pytest.skip("Windows launcher fixture")
    if shell == "bash":
        git_bash = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git/bin/bash.exe"
        exe = str(git_bash) if os.name == "nt" and git_bash.is_file() else shutil.which("bash")
    else:
        exe = shutil.which("powershell") or shutil.which("pwsh")
    if not exe:
        pytest.skip(f"{shell} is unavailable")
    home = root / (home_name or (SPACED_HOME if spaced_home else "home"))
    bin_dir = root / "bin"
    home_bin = home / "bin"
    cwd = root / SAMPLE_PROJECT
    for directory in (home_bin, bin_dir, cwd):
        directory.mkdir(parents=True)
    (root / runtime_name).mkdir(parents=True, exist_ok=True)
    env = {k: os.environ[k] for k in (
        "PATH", "SystemRoot", "SystemDrive", "WINDIR", "PATHEXT", "COMSPEC", "TEMP", "TMP",
    ) if k in os.environ}
    if os.name == "nt":
        system = Path(os.environ["SystemRoot"]) / "System32"
        git_tools = Path(os.environ.get("ProgramFiles", r"C:\Program Files")) / "Git/usr/bin"
        fixture_path = os.pathsep.join(map(str, (system, git_tools, Path(sys.executable).parent)))
    else:
        fixture_path = os.defpath
    capture = root / "argv.txt"
    guard_marker = root / "guard.txt"
    env.update(
        TEST_BIN=str(home_bin), TEST_ARGV_FILE=str(capture), HOME=str(home), USERPROFILE=str(home), APPDATA=str(home), LOCALAPPDATA=str(home),
        PATH=str(bin_dir) + os.pathsep + fixture_path, TERM="dumb",
        MYCMUX_RUNTIME_DIR=str(root / runtime_name), MYCMUX_DISPATCH_GUARD="off",
        MYCMUX_LAUNCH_TARGET=target, MYCMUX_PANE_SESSION_ID=PANE_ID,
        MYCMUX_TAB_ID=tab_id, TEST_LAUNCHER=launcher.as_posix(),
        TEST_CWD=cwd.as_posix(), TEST_GUARD_FILE=str(guard_marker), NO_COLOR="before",
    )
    if model:
        env["MYCMUX_LAUNCH_MODEL"] = model
    if effort:
        env["MYCMUX_LAUNCH_EFFORT"] = effort
    runtime = root / runtime_name / "claude-launch"
    markers = runtime / "sessions"
    selected = flag is not None or marked
    if selected:
        profile_name = "v3-1845f888d18ebfdc578622c1" if flag == "subagent" else PROFILE_NAME
        profile_dir = runtime / "profiles" / profile_name
        profile_dir.mkdir(parents=True)
        settings = PROFILE_ENV if flag != "subagent" else {"MYCMUX_SUBAGENT_MODELS": "sonnet,haiku"}
        (profile_dir / "settings.json").write_text(json.dumps({"env": settings}), encoding="utf-8")
        (profile_dir / "prompt.txt").write_text(PROMPT if flag != "subagent" else SUBAGENT_PROMPT, encoding="utf-8")
        env.update(settings)
        if missing_profile_path is not None:
            (profile_dir / missing_profile_path).rename(root / "unavailable-profile")
        markers.mkdir(parents=True)
        env["TEST_PROFILE_MARKERS"] = str(markers)
        parent_modes = {"resume", "resume-target", "fallback", "missing-transcript", "downgrade", "manual-resume"}
        record = json.dumps(
            {"subagent_models": ["sonnet", "haiku"]} if flag == "subagent" else PROFILE_RECORD,
            separators=(",", ":"),
        )
        if mode != "manual-resume":
            env.update(MYCMUX_LAUNCH_PROFILE=profile_name, MYCMUX_LAUNCH_PROFILE_RECORD=record)
        if mode in parent_modes:
            (markers / SESSION_ID).write_text(record + "\n", encoding="utf-8")
        if mode == "downgrade":
            env["MYCMUX_LAUNCH_CLAUDE_FRESH"] = "1"
        if mode == "manual-resume":
            for key in PROFILE_ENV:
                env.pop(key, None)
    if mode in ("resume", "resume-target", "fallback", "missing-transcript", "collision"):
        layout_cwd = (root / "missing").as_posix() if mode == "fallback" else cwd.as_posix()
        transcript_cwd = layout_cwd
        if shell == "bash" and os.name == "nt" and not windows_bash:
            transcript_cwd = "/" + transcript_cwd[0].lower() + transcript_cwd[2:]
        if mode != "missing-transcript":
            transcript = transcript_path(home, layout_cwd)
            transcript.parent.mkdir(parents=True)
            transcript.write_text(
                json.dumps({"type": "user", "cwd": transcript_cwd}) + "\n", encoding="utf-8",
            )
        if mode != "collision":
            env["MYCMUX_SESSION_ID"] = SESSION_ID
            if mode == "resume-target":
                env["MYCMUX_LAUNCH_TARGET"] = "claude-resume"
            else:
                env["MYCMUX_RESUME"] = "claude"
    if mode == "orphan-default":
        markers.mkdir(parents=True, exist_ok=True)
        (markers / SESSION_ID).write_text(json.dumps(PROFILE_RECORD), encoding="ascii")
    if mode == "manual-resume":
        env.update(MYCMUX_LAUNCH_TARGET="shell", TEST_MANUAL_RESUME=SESSION_ID)
    if target == "claude":
        env["CLAUDE_CODE_SUBAGENT_MODEL"] = "inherited"
        env["MYCMUX_COLLAB_CODEX_MODEL"] = "retired-value"
    if mode == "handoff":
        note = root / handoff_name
        note.write_text("Continue the sample.\n", encoding="utf-8")
        env.update(MYCMUX_HANDOFF=target, MYCMUX_HANDOFF_FROM="claude",
                   MYCMUX_HANDOFF_FROM_SESSION=SESSION_ID, MYCMUX_HANDOFF_PROMPT_FILE=str(note))
    if mode == "declared":
        env.update(MYCMUX_HANDOFF=target, MYCMUX_HANDOFF_FROM_SESSION="external",
                   MYCMUX_HANDOFF_LAUNCH_KIND="new", MYCMUX_HANDOFF_PROMPT_TEXT=DECLARED_PROMPT)
    if mode == "child-bash":
        env["MYCMUX_LAUNCH_TARGET"] = "shell"
        env["TEST_CHILD_BASH"] = "1"
    if guard_probe:
        env.pop("MYCMUX_DISPATCH_GUARD")
        guard = home / ".claude/skills/session-dispatch/scripts/dispatch_guard.py"
        guard.parent.mkdir(parents=True)
        guard.write_text(
            'import os\nfrom pathlib import Path\nPath(os.environ["TEST_GUARD_FILE"]).write_text(os.getenv("MYCMUX_COLLAB","unset")+"|"+os.getenv("MYCMUX_LAUNCH_PROFILE","unset"))\n',
            encoding="utf-8",
        )

    if shell == "bash" and not windows_bash:
        # Exercise the macOS branch even when Git Bash is available.
        write_executable(home_bin / "uname", "#!/bin/bash\nprintf 'Darwin\\n'\n")
        write_executable(home_bin / target, '''#!/bin/bash
{
    for key in CODEX_COLLAB AGY_COLLAB GROK_COLLAB MYCMUX_COLLAB MYCMUX_COLLAB_CODEX_MODELS MYCMUX_COLLAB_CODEX_EFFORT MYCMUX_COLLAB_AGY_MODELS MYCMUX_COLLAB_AGY_EFFORT MYCMUX_COLLAB_GROK_MODELS MYCMUX_COLLAB_GROK_EFFORT MYCMUX_SUBAGENT_MODELS CLAUDE_CODE_SUBAGENT_MODEL MYCMUX_LAUNCH_PROFILE MYCMUX_COLLAB_CODEX_MODEL; do
        printf 'ENV:%s=%s\\n' "$key" "${!key-unset}"
    done
    printf 'RECORD:'
    for ((i=1; i<=$#; i++)); do
        if [ "${!i}" = --session-id ] || [ "${!i}" = --resume ]; then
            j=$((i+1))
            [ ! -f "$TEST_PROFILE_MARKERS/${!j}" ] || cat -- "$TEST_PROFILE_MARKERS/${!j}"
            break
        fi
    done
    printf '\\n'
    printf 'EXECUTABLE:%s\\n' "$0"
    printf 'NO_COLOR:%s\\n' "${NO_COLOR-unset}"
    if [ "$#" -gt 0 ]; then printf 'ARG:%s\\n' "$@"; fi
} > "$TEST_ARGV_FILE"
''')
    else:
        recorder = bin_dir / "record.py"
        recorder.write_text(
            'import json, os, sys\n'
            'from pathlib import Path\n'
            f"keys = {CHILD_KEYS!r}\n"
            'lines = ["ENV:" + key + "=" + os.getenv(key, "unset") for key in keys]\n'
            'lines += ["EXECUTABLE:" + os.environ["TEST_EXECUTABLE"], "NO_COLOR:" + os.getenv("NO_COLOR", "unset")]\n'
            'lines.append("CWD:" + os.getcwd())\n'
            'argv = sys.argv[1:]\n'
            'lines.extend("ARG:" + arg for arg in argv)\n'
            'for flag in ("--session-id", "--resume"):\n'
            '    if flag in argv and argv.index(flag)+1 < len(argv) and os.getenv("TEST_PROFILE_MARKERS"):\n'
            '        marker = Path(os.environ["TEST_PROFILE_MARKERS"]) / argv[argv.index(flag)+1]\n'
            '        if marker.is_file(): lines.append("RECORD:" + marker.read_text(encoding="ascii").strip())\n'
            '        break\n'
            'with Path(os.environ["TEST_ARGV_FILE"]).open("x", encoding="utf-8") as out:\n'
            '    out.write("\\n".join(lines))\n',
            encoding="utf-8",
        )
        fake = bin_dir / f"{target}.cmd"
        fake.write_bytes(
            f'@echo off\r\nset "TEST_EXECUTABLE=%~f0"\r\n"{sys.executable}" "{recorder}" %*\r\n'.encode("utf-8")
        )
        if target == "claude":
            shutil.copyfile(fake, home_bin / fake.name)
            write_executable(bin_dir / "claude", '#!/bin/bash\nprintf "wrong PATH agent" >&2\nexit 42\n')
        if target == "codex":
            (home / "npm").mkdir()
            shutil.copyfile(fake, home / "npm" / fake.name)
    if shell == "bash":
        if windows_bash:
            env["TEST_WINDOWS_BASH"] = "1"
        command = [exe, "--noprofile", "--norc", "-c", r'''
if command -v cygpath >/dev/null 2>&1; then
  export HOME="$(cygpath -u "$HOME")"
  TEST_BIN="$(cygpath -u "$TEST_BIN")"
fi
if [ "$TEST_WINDOWS_BASH" = 1 ]; then
  export MSYSTEM=MINGW64
else
  unset MSYSTEM
  export PATH="$TEST_BIN:$PATH"
fi
[ -z "$TEST_PROFILE_MARKERS" ] || export TEST_PROFILE_MARKERS="$(cygpath -u "$TEST_PROFILE_MARKERS" 2>/dev/null || printf '%s' "$TEST_PROFILE_MARKERS")"
. "$TEST_LAUNCHER"
if [ -n "${TEST_MANUAL_RESUME:-}" ]; then claude --resume "$TEST_MANUAL_RESUME"; fi
if [ "${TEST_CHILD_BASH:-}" = 1 ]; then bash --noprofile --norc -c 'claude --version'; fi
printf '\nPLATFORM:%s\n' "$__MYCMUX_PLATFORM"
printf '\nAFTER:%s\nNO_COLOR_AFTER:%s\n' "${CODEX_COLLAB-unset}" "${NO_COLOR-unset}"
''']
    else:
        command = [exe, "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", r'''
if ($HOME -ne $env:USERPROFILE) { throw 'PowerShell home is outside the fixture' }
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
. $env:TEST_LAUNCHER
if ($env:TEST_MANUAL_RESUME) { claude --resume $env:TEST_MANUAL_RESUME }
$after = if ($env:CODEX_COLLAB) { $env:CODEX_COLLAB } else { "unset" }
"AFTER:$after"
"NO_COLOR_AFTER:$env:NO_COLOR"
''']
    if parent_zsh:
        command = ["/bin/zsh", "-fc", '"$@"', "zsh", *command]
    if start_at_parent:
        assert shell == "powershell"
        command[-1] = "Set-Location -LiteralPath $env:TEST_CWD\n" + command[-1]
    result = subprocess.run(command, cwd=root if start_at_parent else cwd, env=env, capture_output=True, text=True, encoding="utf-8",
                            errors="replace", timeout=timeout)
    assert result.returncode == 0, (result.stdout, result.stderr)
    if not expect_launch:
        assert not capture.exists(), "Claude was launched with a record it could not apply"
        return {"stdout":result.stdout,"stderr":result.stderr}
    assert capture.is_file(), (result.stdout, result.stderr)
    records = capture.read_text(encoding="utf-8").splitlines() + result.stdout.splitlines()

    def read(prefix):
        return [line[len(prefix):] for line in records if line.startswith(prefix)]

    if shell == "bash":
        assert read("PLATFORM:") == ["windows" if windows_bash else "macos"]
    executable = read("EXECUTABLE:")[0]
    if re.match(r"^/[a-zA-Z]/", executable):
        executable = executable[1] + ":" + executable[2:]
    return {
        "cwd": (read("CWD:") or [None])[0], "argv": read("ARG:"), **dict(line.split("=", 1) for line in read("ENV:")),
        "picker": dict(line.split("=", 1) for line in read("ENV:")).get("MYCMUX_LAUNCH_PROFILE"),
        "shell_after": read("AFTER:"), "launch_record": (read("RECORD:") or [None])[0],
        "stderr": result.stderr, "stdout": result.stdout,
        "executable": Path(executable).as_posix(), "platform": read("PLATFORM:") or ["windows"],
        "NO_COLOR": read("NO_COLOR:")[0],
        "no_color_after": read("NO_COLOR_AFTER:"), "guard_started": guard_marker.exists(),
        "saved_session_ids": sorted(item.name for item in markers.iterdir()) if markers.is_dir() else [],
    }



SHELLS = [("bash", False), ("powershell", False), ("bash", True)]


@pytest.fixture
def launch_root(tmp_path_factory: pytest.TempPathFactory) -> Path:
    # The transcript path includes the root twice, once inside the encoded project name.
    return tmp_path_factory.mktemp("c")


def test_transcript_path_fits_default_windows_temp(launch_root, tmp_path_factory):
    base = PureWindowsPath(r"C:\Users\alice\AppData\Local\Temp\pytest-of-alice\pytest-10000")
    relative_root = launch_root.relative_to(tmp_path_factory.getbasetemp()).as_posix()
    # The full parametrized run reaches two-digit case numbers even if this test gets c0.
    root = base / re.sub(r"\d{1,2}$", "99", relative_root)
    cwd = (root / SAMPLE_PROJECT).as_posix()
    for home_name in (SPACED_HOME, JAPANESE_HOME):
        transcript = transcript_path(root / home_name, cwd)
        utf16_units = len(str(transcript).encode("utf-16-le")) // 2
        assert utf16_units <= 259, transcript


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("mode", ["new", "resume", "resume-target", "handoff", "fallback", "missing-transcript", "downgrade", "collision", "manual-resume"])
def test_launch_profile_argv_and_record(shell, windows_bash, mode, launch_root):
    actual = capture_launch(shell, launch_root, "1", mode=mode, windows_bash=windows_bash, spaced_home=True)
    assert actual["MYCMUX_COLLAB_CODEX_MODEL"] == "unset"
    if mode == "manual-resume":
        assert actual["argv"] == ["--resume", SESSION_ID]
        assert actual["CODEX_COLLAB"] == "unset"
        return
    assert actual["argv"][0] == "--settings"
    settings = actual["argv"][1]
    assert settings.replace("\\", "/").endswith(f"/{PROFILE_NAME}/settings.json")
    assert actual["argv"][2:4] == ["--append-system-prompt", PROMPT]
    assert {key: actual[key] for key in PROFILE_ENV} == PROFILE_ENV
    assert actual["CLAUDE_CODE_SUBAGENT_MODEL"] == "inherited"
    assert actual["picker"] == "unset"
    assert actual["shell_after"] == ["unset"]
    if mode in ("resume", "resume-target"):
        assert actual["argv"][-2:] == ["--resume", SESSION_ID]
        assert actual["saved_session_ids"] == [SESSION_ID]
    else:
        sid = actual["argv"][actual["argv"].index("--session-id") + 1]
        assert str(uuid.UUID(sid)) == sid
        assert (sid == SESSION_ID) is (mode in ("new", "handoff"))
        assert sid in actual["saved_session_ids"]
        if mode == "handoff":
            assert actual["argv"][-1].startswith("Handoff from previous session.")
    assert json.loads(actual["launch_record"]) == PROFILE_RECORD



@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("selection", [None, "subagent"])
def test_default_and_subagent_only_profile(shell, windows_bash, selection, tmp_path):
    actual = capture_launch(shell, tmp_path / "case", selection, windows_bash=windows_bash)
    assert actual["CODEX_COLLAB"] == "unset"
    if selection == "subagent":
        assert actual["argv"][0] == "--settings"
        assert actual["argv"][2:4] == ["--append-system-prompt", SUBAGENT_PROMPT]
        assert actual["MYCMUX_SUBAGENT_MODELS"] == "sonnet,haiku"
        assert actual["CLAUDE_CODE_SUBAGENT_MODEL"] == "inherited"
    else:
        assert actual["argv"] == CLAUDE_NEW
        assert actual["CLAUDE_CODE_SUBAGENT_MODEL"] == "inherited"


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("missing", ["settings.json", "prompt.txt", pytest.param(".", id="profile-directory")])
def test_missing_profile_stops_selected_new_launch(shell, windows_bash, missing, launch_root):
    result = capture_launch(shell, launch_root, "1", windows_bash=windows_bash,
                            missing_profile_path=missing, expect_launch=False)
    notice = result["stdout"] + result["stderr"]
    assert notice.count("設定ファイルが見つかりません") == 1
    assert "起動を中止しました" in notice
    assert "組み合わせを選び直して" in notice
    runtime = launch_root / "runtime"
    records = runtime / "claude-launch"
    assert not list((records / "claims").iterdir())
    assert not (records / "sessions" / SESSION_ID).exists()
    assert not (records / "required" / SESSION_ID).exists()
    assert not (runtime / "pane-sessions" / f"{SESSION_ID}.txt").exists()


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("mode", ["resume", "missing-transcript", "downgrade"])
def test_missing_profile_keeps_resume_behavior(shell, windows_bash, mode, launch_root):
    result = capture_launch(shell, launch_root, "1", mode=mode, windows_bash=windows_bash,
                            missing_profile_path="settings.json")
    assert (result["stdout"] + result["stderr"]).count("Claude launch profile is unavailable") == 1
    assert "--settings" not in result["argv"]
    assert result["MYCMUX_COLLAB"] == "unset"
    assert result["saved_session_ids"] == [SESSION_ID]
    if mode == "resume":
        assert result["argv"][-2:] == ["--resume", SESSION_ID]
    else:
        sid = result["argv"][result["argv"].index("--session-id") + 1]
        assert sid != SESSION_ID
        assert (launch_root / "runtime/claude-launch/claims" / sid).is_file()


@pytest.mark.parametrize(("target", "model", "effort"), [
    ("claude", "opus", "high"), ("codex", "gpt-6.2-sol", "high"),
    ("grok", None, None), ("agy", "gemini-4-carbon-high", "high"), ("agy", None, None),
])
def test_windows_picker_matches_bash_argv_and_preserves_no_color(tmp_path, target, model, effort):
    opts = dict(target=target, model=model, effort=effort)
    bash = capture_launch("bash", tmp_path / "bash", None, **opts)
    powershell = capture_launch("powershell", tmp_path / "powershell", None, **opts)

    def picker_argv(result):
        argv = result["argv"]
        if target == "codex" and len(argv) > 1 and argv[1].startswith("shell_environment_policy.set.MYCMUX_PANE_SESSION_ID="):
            return argv[4:]
        return argv

    if target == "codex":
        # The tool environment of a codex seat names both its pane and its tab.
        for result in (bash, powershell):
            # PowerShell 5.1 drops the quotes on the way to a native program;
            # codex reads an unquoted value as the same string.
            assert result["argv"][3].replace('"', "") == f"shell_environment_policy.set.MYCMUX_TAB_ID={SESSION_ID}"
    assert picker_argv(powershell) == picker_argv(bash)
    if target == "agy":
        # With nothing picked the command is one word; it must still be agy.
        for result in (bash, powershell):
            assert Path(result["executable"]).stem == "agy"
            assert result["argv"] == (["--model", model, "--effort", effort] if model else [])
            assert result["NO_COLOR"] == "1"
            assert result["no_color_after"] == ["before"]


def test_windows_bash_exports_the_home_shim_selection_to_child_shells(tmp_path):
    root = tmp_path / "case"
    actual = capture_launch("bash", root, None, windows_bash=True, mode="child-bash")
    assert Path(actual["executable"]).samefile(root / "home/bin/claude.cmd")
    assert actual["argv"] == ["--version"]


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("mode", ["new", "resume"])
def test_home_with_japanese_and_apostrophe(shell, windows_bash, mode, launch_root):
    actual = capture_launch(shell, launch_root, "1", mode=mode, windows_bash=windows_bash, home_name=JAPANESE_HOME)
    assert actual["argv"][2:4] == ["--append-system-prompt", PROMPT]
    assert json.loads(actual["launch_record"]) == PROFILE_RECORD
    if mode == "resume":
        assert actual["argv"][-2:] == ["--resume", SESSION_ID]

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_uppercase_tab_uuid_uses_one_canonical_mapping_and_record(shell, windows_bash, tmp_path):
    actual = capture_launch(shell, tmp_path, "1", windows_bash=windows_bash, tab_id=SESSION_ID.upper())
    assert actual["argv"][actual["argv"].index("--session-id") + 1] == SESSION_ID
    assert actual["saved_session_ids"] == [SESSION_ID]
    assert json.loads(actual["launch_record"]) == PROFILE_RECORD


@pytest.mark.parametrize("mode", ["new", "resume"])
def test_powershell_batch_starts_in_the_selected_location(mode, launch_root):
    actual = capture_launch("powershell", launch_root, "1", mode=mode, start_at_parent=True)
    assert Path(actual["cwd"]).samefile(launch_root / "sample project")
    assert ("--resume" if mode == "resume" else "--session-id") in actual["argv"]


def test_powershell_preserves_complete_settings_and_handoff_arguments(tmp_path):
    dirname = "runtime %TEMP% with spaces"
    note = "notes %TEMP% with spaces.md"
    actual = capture_launch("powershell", tmp_path, "1", mode="handoff", runtime_name=dirname, handoff_name=note)
    settings = tmp_path / dirname / "claude-launch/profiles" / PROFILE_NAME / "settings.json"
    assert actual["argv"][1] == str(settings)
    assert json.loads(Path(actual["argv"][1]).read_text(encoding="utf-8")) == {"env": PROFILE_ENV}
    assert actual["argv"][-1] == f"Handoff from previous session. Read '{tmp_path / note}' and continue from where it left off."


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
@pytest.mark.parametrize("target", ["grok", "agy"])
def test_a_declared_prompt_reaches_the_cli_through_a_file(shell, windows_bash, target, tmp_path):
    if windows_bash and target == "agy":
        pytest.skip("agy ships as agy.exe, which the .cmd recorder cannot stand in for")
    actual = capture_launch(shell, tmp_path, None, target=target, mode="declared", windows_bash=windows_bash)
    (note,) = (tmp_path / "runtime/agent-prompts").glob("declared-*.md")
    assert note.read_bytes().decode("utf-8") == DECLARED_PROMPT
    prompt = actual["argv"][-1]
    assert prompt.startswith("Read '") and prompt.endswith("' and follow the instructions in it."), prompt
    assert Path(prompt[len("Read '"):prompt.rindex("'")]).samefile(note)
    if target == "agy":
        assert actual["argv"][-2] == "-i" and actual["NO_COLOR"] == "1"


@pytest.mark.parametrize("target", ["codex", "grok"])
def test_powershell_passes_a_spaced_instruction_path_as_one_argument(target, tmp_path):
    note = "notes with spaces.md"
    actual = capture_launch("powershell", tmp_path, "1", target=target, mode="handoff", handoff_name=note)
    assert actual["argv"][-1] == f"Handoff from previous session. Read '{tmp_path / note}' and continue from where it left off."

def test_dispatch_guard_receives_no_conversation_environment(tmp_path):
    actual = capture_launch("bash", tmp_path, "1", guard_probe=True)
    import time
    guard = tmp_path / "guard.txt"
    deadline = time.monotonic() + 4
    while not guard.is_file() and time.monotonic() < deadline:
        time.sleep(0.05)
    assert guard.read_text() == "unset|unset"
    assert actual["MYCMUX_COLLAB"] == "codex,agy,grok"

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_default_launch_rejects_uuid_with_an_orphan_profile(shell, windows_bash, tmp_path):
    actual = capture_launch(shell, tmp_path, None, mode="orphan-default", windows_bash=windows_bash)
    assert actual["argv"][actual["argv"].index("--session-id") + 1] != SESSION_ID
    assert actual["CODEX_COLLAB"] == "unset"


@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_disappearing_settings_after_record_prevents_launch(shell, windows_bash, tmp_path):
    launcher = tmp_path / LAUNCHERS[shell]
    original = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        anchor = "__write_session_mapping() {"
        injected = anchor + '\n  mv -- "$MYCMUX_RUNTIME_DIR/claude-launch/profiles/$__MYCMUX_PROFILE/settings.json" "$MYCMUX_RUNTIME_DIR/moved-settings"'
    else:
        anchor = "function Write-MycmuxSessionMapping {"
        # Insert after the parameter declaration so the fixture still binds all arguments.
        where = original.index("  param(", original.index(anchor))
        end = original.index("\n", original.index(")", where))
        original = original[:end] + '\n  [IO.File]::Move((Join-Path $env:MYCMUX_RUNTIME_DIR "claude-launch/profiles/$script:MycmuxProfile/settings.json"),(Join-Path $env:MYCMUX_RUNTIME_DIR "moved-settings"))' + original[end:]
        injected = anchor
    assert anchor in original
    launcher.write_bytes(original.replace(anchor, injected, 1).encode("utf-8"))
    result = capture_launch(shell, tmp_path / "case", "1", windows_bash=windows_bash, launcher=launcher, expect_launch=False)
    assert "launch stopped" in result["stdout"] + result["stderr"]
    records = tmp_path / "case/runtime/claude-launch"
    for directory in ("sessions", "claims", "required"):
        assert not (records / directory / SESSION_ID).exists()

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_interrupted_record_is_never_visible_at_the_session_path(shell, windows_bash, tmp_path):
    original = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        anchor = "__mycmux_record_claude_launch() {"
        fail = """\n  printf() {
    if [ -n "$__MYCMUX_PROFILE_RECORD" ] && [ "$2" = "$__MYCMUX_PROFILE_RECORD" ]; then
      builtin printf 'partial'; return 1
    fi
    builtin printf "$@"
  }"""
        assert anchor in original
        injected = original.replace(anchor, anchor + fail, 1)
    else:
        # Inject an I/O failure after a partial write, for the current and old writers.
        if "[IO.File]::WriteAllText($staged," in original:
            anchor = "[IO.File]::WriteAllText($staged, $line,"
            injected = original.replace(anchor, "[IO.File]::WriteAllText($staged, 'partial'); throw 'interrupted'; " + anchor, 1)
        else:
            anchor = "$stream.Write($bytes, 0, $bytes.Length)"
            injected = original.replace(anchor, "$stream.Write($bytes, 0, 4); throw 'interrupted'", 1)
        assert injected != original
    launcher = tmp_path / LAUNCHERS[shell]
    launcher.write_bytes(injected.encode("utf-8"))
    case = tmp_path / "case"
    capture_launch(shell, case, "1", windows_bash=windows_bash, launcher=launcher, expect_launch=False)
    assert not (case / "runtime/claude-launch/sessions" / SESSION_ID).exists()

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_simultaneous_reader_sees_only_the_completed_conversation_record(shell, windows_bash, tmp_path):
    from concurrent.futures import ThreadPoolExecutor
    from time import monotonic, sleep

    original = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        anchor = "__mycmux_record_claude_launch() {"
        pause = """
  printf() {
    if [ -n "$__MYCMUX_PROFILE_RECORD" ] && [ "$2" = "$__MYCMUX_PROFILE_RECORD" ]; then
      : > "$MYCMUX_RUNTIME_DIR/writing"
      while [ ! -f "$MYCMUX_RUNTIME_DIR/continue" ]; do sleep 0.05; done
    fi
    builtin printf "$@"
  }"""
        changed = original.replace(anchor, anchor + pause, 1)
    else:
        anchor = "[IO.File]::WriteAllText($staged," if "[IO.File]::WriteAllText($staged," in original else "$stream.Write($bytes,"
        pause = """[IO.File]::WriteAllText((Join-Path $env:MYCMUX_RUNTIME_DIR 'writing'), 'open')
      while (-not [IO.File]::Exists((Join-Path $env:MYCMUX_RUNTIME_DIR 'continue'))) { Start-Sleep -Milliseconds 50 }
      """
        changed = original.replace(anchor, pause + anchor, 1)
    assert changed != original
    launcher = tmp_path / LAUNCHERS[shell]
    launcher.write_bytes(changed.encode("utf-8"))
    case = tmp_path / "case"
    runtime = case / "runtime"
    record = runtime / "claude-launch/sessions" / SESSION_ID
    # Allow for slow shell startup and give the launcher its usual budget after staging.
    staging_timeout = 60
    with ThreadPoolExecutor(max_workers=1) as pool:
        writer = pool.submit(
            capture_launch, shell, case, "1", windows_bash=windows_bash, launcher=launcher,
            timeout=staging_timeout + LAUNCH_TIMEOUT_SECONDS,
        )
        try:
            deadline = monotonic() + staging_timeout
            while not (runtime / "writing").is_file():
                if writer.done(): writer.result()
                assert monotonic() < deadline, "writer did not reach its staging point"
                sleep(0.025)
            assert not record.exists()
        finally:
            if runtime.is_dir(): (runtime / "continue").touch()
        writer.result()
    raw = record.read_bytes()
    assert raw.endswith(b"\n") and len(raw.splitlines()) == 1 and json.loads(raw) == PROFILE_RECORD

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_profile_returning_after_missing_check_does_not_restart_launch(shell, windows_bash, tmp_path):
    original = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        anchor = '[ ! -f "$root/profiles/$__MYCMUX_PROFILE/prompt.txt" ]; then'
        restore = '    mv -- "$MYCMUX_RUNTIME_DIR/../unavailable-profile" "$root/profiles/$__MYCMUX_PROFILE"'
    else:
        anchor = "-not [IO.File]::Exists((Join-Path $profileDir 'prompt.txt'))) {"
        restore = '    [IO.Directory]::Move((Join-Path $env:MYCMUX_RUNTIME_DIR "../unavailable-profile"), $profileDir)'
    assert original.count(anchor) == 1
    launcher = tmp_path / LAUNCHERS[shell]
    launcher.write_bytes(original.replace(anchor, anchor + "\n" + restore).encode("utf-8"))
    case = tmp_path / "case"
    records = case / "runtime/claude-launch"
    claims = records / "claims"
    claims.mkdir(parents=True)
    previous_claim = claims / SESSION_ID
    previous_claim.write_text("previous launch", encoding="ascii")
    capture_launch(shell, case, "1", windows_bash=windows_bash, launcher=launcher,
                   missing_profile_path=".", expect_launch=False)
    assert (records / "profiles" / PROFILE_NAME / "settings.json").is_file()
    assert list(claims.iterdir()) == [previous_claim]
    assert previous_claim.read_text(encoding="ascii") == "previous launch"
    assert not list((records / "sessions").iterdir())


def test_bash_publishes_one_complete_record_on_a_filesystem_without_links(tmp_path):
    original = (ROOT / "src-tauri/src/launcher.sh").read_text(encoding="utf-8")
    launcher = tmp_path / "launcher.sh"
    launcher.write_bytes(("ln() { return 1; }\n" + original).encode("utf-8"))
    case = tmp_path / "case"
    result = capture_launch("bash", case, "1", launcher=launcher)
    assert json.loads(result["launch_record"]) == PROFILE_RECORD
    assert (case / "runtime/claude-launch/required" / SESSION_ID).is_file()
    assert "--settings" in result["argv"]

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_new_launch_cannot_adopt_an_equal_record_published_after_claim(shell, windows_bash, tmp_path):
    source = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        at = '  local staged target="$root/sessions/$id"'
        collide = '\n  mkdir -p "$root/sessions"\n  printf "%s\\n" "$__MYCMUX_PROFILE_RECORD" > "$target"'
    else:
        at = '    $line = $script:MycmuxProfileRecord + [char]10'
        collide = '\n    [IO.File]::WriteAllText($target, $line, [Text.UTF8Encoding]::new($false))'
    assert source.count(at) == 1
    launcher = tmp_path / LAUNCHERS[shell]
    launcher.write_bytes(source.replace(at, at + collide).encode("utf-8"))
    case = tmp_path / "case"
    result = capture_launch(shell, case, "1", windows_bash=windows_bash, launcher=launcher, expect_launch=False)
    assert "Could not save the Claude launch profile" in result["stdout"] + result["stderr"]
    records = case / "runtime/claude-launch"
    assert json.loads((records / "sessions" / SESSION_ID).read_bytes()) == PROFILE_RECORD
    assert not (records / "required" / SESSION_ID).exists()

@pytest.mark.parametrize(("shell", "windows_bash"), SHELLS)
def test_required_marker_failure_discards_own_record_and_claim_but_preserves_blocker(shell, windows_bash, tmp_path):
    source = (ROOT / "src-tauri/src" / LAUNCHERS[shell]).read_text(encoding="utf-8")
    if shell == "bash":
        anchor = '  local staged target="$root/sessions/$id"'
        block = '\n  mkdir -p "$root/required/$id" && printf peer > "$root/required/$id/keep"'
    else:
        anchor = '    $line = $script:MycmuxProfileRecord + [char]10'
        block = '\n    $blocked = Join-Path $required $Id\n    [void][IO.Directory]::CreateDirectory($blocked)\n    [IO.File]::WriteAllText((Join-Path $blocked "keep"), "peer")'
    assert source.count(anchor) == 1
    launcher = tmp_path / LAUNCHERS[shell]
    launcher.write_bytes(source.replace(anchor, anchor + block).encode("utf-8"))
    case = tmp_path / "case"
    result = capture_launch(shell, case, "1", windows_bash=windows_bash, launcher=launcher, expect_launch=False)
    assert "Could not save the Claude launch profile" in result["stdout"] + result["stderr"]
    records = case / "runtime/claude-launch"
    assert (records / "required" / SESSION_ID / "keep").read_text() == "peer"
    assert not (records / "sessions" / SESSION_ID).exists()
    assert not (records / "claims" / SESSION_ID).exists()
    assert not list((records / "sessions").iterdir())
