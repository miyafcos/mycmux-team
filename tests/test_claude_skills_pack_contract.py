"""Content, portability, drift, and real isolated installation contracts."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "skills" / "claude"
NAMES = ("session-dispatch", "mycmux-bridge", "oracmux", "mycmux-collab")
spec = importlib.util.spec_from_file_location("skillpack_sync", ROOT / "scripts/sync_claude_skills.py")
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


def run(*args: str) -> subprocess.CompletedProcess:
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8")
    return subprocess.run([sys.executable, *map(str, args)], cwd=ROOT, env=env,
                          capture_output=True, text=True, encoding="utf-8", timeout=45)


def install(home, *args):
    return run("scripts/install_claude_skills.py", "install", "--home", home, *args)


def test_mycmux_collab_uses_the_shared_agent_cli_resolution():
    skill = (PACK / "mycmux-collab" / "SKILL.md").read_text(encoding="utf-8")
    readme = (PACK / "README.md").read_text(encoding="utf-8")
    assert skill.count('"<resolved-mycmux-agent-cli>" usage') == 2
    assert "bin/mycmux_agent_cli.py" not in skill
    assert re.search(r"(?m)^## 4 .* CLI ", readme)
    assert "MYCMUX_AGENT_CLI" in readme and "<resolved-mycmux-agent-cli>" in readme


def test_readmes_name_every_bundled_skill_and_where_the_card_is():
    strings = (ROOT / "src/components/settings/settingsStrings.ts").read_text(encoding="utf-8")
    section = re.search(r'integrationsAndSystem: "([^"]+)"', strings).group(1)
    tab = re.search(r'integrations: "([^"]+)"', strings).group(1)
    card = f"設定 → {section} → {tab}"
    for name in ("README.md", "docs/agent-integration.md", "skills/claude/README.md",
                 "docs/features/implemented/agent-integrations.md"):
        text = (ROOT / name).read_text(encoding="utf-8")
        assert card in text, name
        assert "3 スキル" not in text, name
    for name in ("README.md", "docs/agent-integration.md"):
        text = (ROOT / name).read_text(encoding="utf-8")
        assert f"{len(NAMES)} スキル" in text, name
        assert all(skill in text for skill in NAMES), name


@pytest.mark.parametrize("name", [
    "README.md", "session-dispatch/SKILL.md", "session-dispatch/references/dispatch-guide.md",
])
def test_dispatch_guides_explain_restart_and_persistent_stop(name):
    text = (PACK / name).read_text(encoding="utf-8")
    section = next(s for s in text.split("\n## ") if "dispatch_guard" in s.splitlines()[0])
    assert re.search(r"mycmux で [^。]*開くたびに[^。]*`ensure`", section)
    assert all(agent in section for agent in ("Claude Code", "claude-codex", "Codex", "Grok"))
    assert re.search(r"MYCMUX_DISPATCH_GUARD=off[^。]*ランチャーからの起動だけ", section)
    assert "起動前" in section and "送信後" in section
    assert re.search(r"`stop` だけでは[^。]*再起動", section)
    assert "~/.claude/dispatch/guard/DISABLED" in section and "DISPATCH_GUARD_DIR" in section
    assert re.search(r"先に [^。]*DISABLED` を置き、[^。]*`stop`", section)


def test_manifest_covers_exact_files_and_cli():
    manifest = json.loads((PACK / "manifest.json").read_text(encoding="utf-8"))
    assert [item["name"] for item in manifest["skills"]] == list(NAMES)
    assert manifest["pack_version"] and manifest["generated_at"]
    for item in manifest["skills"]:
        actual = {p.relative_to(PACK / item["name"]).as_posix(): sync.sha(p.read_bytes(), p)
                  for p in (PACK / item["name"]).rglob("*") if p.is_file()}
        assert actual == item["files"]
    assert manifest["cli"]["path"] == "scripts/mycmux_agent_cli.py"
    cli = ROOT / manifest["cli"]["path"]
    assert manifest["cli"]["sha256"] == sync.sha(cli.read_bytes(), cli)
    assert sync.check_manifest() == []


@pytest.mark.parametrize("explicit", [False, True])
def test_bundled_ledger_uses_the_installed_cli_without_a_checkout(tmp_path, monkeypatch, explicit):
    import runpy
    from types import SimpleNamespace

    installed = tmp_path / ".mycmux/bin/mycmux_agent_cli.py"
    installed.parent.mkdir(parents=True)
    installed.touch()
    alternate = tmp_path / "alternate.py"
    alternate.touch()
    location = tmp_path / ".claude/skills/session-dispatch/scripts/dispatch_ledger.py"
    location.parent.mkdir(parents=True)
    shutil.copyfile(PACK / "session-dispatch/scripts/dispatch_ledger.py", location)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.delenv("DISPATCH_BIND_PANES_JSON", raising=False)
    monkeypatch.delenv("MYCMUX_AGENT_CLI", raising=False)
    if explicit:
        monkeypatch.setenv("MYCMUX_AGENT_CLI", str(alternate))

    def list_panes(argv, **kwargs):
        assert Path(argv[4]) == (alternate if explicit else installed)
        assert argv[5:] == ["panes", "--all"]
        return SimpleNamespace(stdout='{"panes": [{"tabs": [{"sessionId": "sample"}]}]}')

    monkeypatch.setattr(subprocess, "run", list_panes)
    ledger = runpy.run_path(str(location))
    tabs, _ = ledger["_mycmux_tabs"]()
    assert tabs == [{"sessionId": "sample"}]


@pytest.mark.parametrize("goal", [False, True])
def test_bundled_ledger_missing_cli_returns_a_json_discovery_failure(tmp_path, monkeypatch, capsys, goal):
    import runpy
    from types import SimpleNamespace

    location = tmp_path / ".claude/skills/session-dispatch/scripts/dispatch_ledger.py"
    location.parent.mkdir(parents=True)
    shutil.copyfile(PACK / "session-dispatch/scripts/dispatch_ledger.py", location)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.delenv("DISPATCH_BIND_PANES_JSON", raising=False)
    monkeypatch.delenv("MYCMUX_AGENT_CLI", raising=False)
    real_is_file = Path.is_file

    def no_cli(path):
        return path.name != "mycmux_agent_cli.py" and real_is_file(path)

    monkeypatch.setattr(Path, "is_file", no_cli)
    def no_process(*args, **kwargs):
        pytest.fail("missing CLI must not spawn a process")
    monkeypatch.setattr(subprocess, "run", no_process)
    script = runpy.run_path(str(location))
    ledger = tmp_path / "ledger.jsonl"
    script["append_record"](ledger, {"slug": "200221-probe", "tab_session_id": "sample-tab",
                                      "kind": "claude"}, ledger_ts="2020-02-21T01:20:30")
    original = ledger.read_bytes()
    args = ["--ledger", str(ledger), "bind", "--slug", "200221-probe",
            "--tab-session-id", "sample-tab", "--find-session"]
    if goal:
        args += ["--goal-id", "g:sample"]
    code = script["main"](args)
    output = capsys.readouterr()
    assert code == (3 if goal else 2)
    assert output.err == ""
    reply = json.loads(output.out)
    assert reply["agent_session_id"] is None and "not found" in reply["reason"]
    assert reply["wrote_fields"] == (["goal_id"] if goal else [])
    assert (ledger.read_bytes() != original) is goal


def test_bundled_bind_instructions_use_a_portable_python_launcher():
    instructions = (PACK / "session-dispatch/SKILL.md").read_text(encoding="utf-8")
    commands = re.findall(r"`([^`]*dispatch_ledger\.py\x22? bind [^`]*)`", instructions)
    assert len(commands) == 2
    assert all(command.startswith("python3 -X utf8 ") for command in commands)
    assert "py -3" in instructions
    assert "python.exe" not in instructions


def test_dispatch_spawn_does_not_require_unpackaged_helpers():
    skill = PACK / "session-dispatch"
    instructions = (skill / "SKILL.md").read_text(encoding="utf-8")
    for rule in sync.packignore_rules(skill):
        if rule.endswith(".py"):
            assert rule not in instructions


def test_relay_notice_points_to_the_portable_inbox_command():
    import runpy

    scripts = PACK / "session-dispatch/scripts"
    notice = runpy.run_path(str(scripts / "relay_box.py"))["WAKE_TEXT"]
    assert (scripts / "dispatch_relay.py").is_file()
    assert 'python3 -X utf8 "$HOME/.claude/skills/session-dispatch/scripts/dispatch_relay.py" inbox' in notice
    assert "AppData" not in notice and "python.exe" not in notice


def test_portable_bridge_ask_tests_stub_the_same_cli_lookup_as_main():
    # Both CLI entry tests must stop before discovery, including outside a checkout.
    path = "scripts/tests/test_ask_safety_261213.py"
    live = b'monkeypatch.setattr(BRIDGE, "resolve_repo", lambda _: None)\n'
    bundled = b'monkeypatch.setattr(BRIDGE, "resolve_agent_cli", lambda: None)\n'
    assert sync.portable("mycmux-bridge", path, live * 2) == (path, bundled * 2)
    assert sync.portable("mycmux-bridge", path, bundled) == (path, bundled)


def test_bundled_deliverable_instructions_state_the_ledger_limits():
    instructions = (PACK / "session-dispatch/SKILL.md").read_text(encoding="utf-8")
    ledger = (PACK / "session-dispatch/scripts/dispatch_ledger.py").read_text(encoding="utf-8")
    per_bind = re.search(r"^_MAX_DELIVERABLES_PER_BIND = (\d+)$", ledger, re.M)[1]
    per_dispatch = re.search(r"^_MAX_DELIVERABLES_PER_DISPATCH = (\d+)$", ledger, re.M)[1]
    assert f"1 回 {per_bind} 本・累計 {per_dispatch} 本" in instructions
    assert "何本でも" not in instructions


def test_cli_history_covers_current_and_september_install():
    cli = json.loads((PACK / "manifest.json").read_text(encoding="utf-8"))["cli"]
    known = cli["known_sha256"]
    assert known == sorted(set(known))
    assert all(re.fullmatch(r"[0-9a-f]{64}", digest) for digest in known)
    assert cli["sha256"] in known
    # The unchanged 9/14-9/15 installer CLI that first exposed this failure.
    assert "9f4a967ff3a60215d5deed823e3e350a4766488129a9e02a455dd26a9da01174" in known


def test_manifest_regeneration_preserves_cli_hash_history(tmp_path, monkeypatch):
    checkout = tmp_path / "checkout"
    pack = checkout / "skills/claude"
    shutil.copytree(PACK, pack)
    cli = checkout / "scripts/mycmux_agent_cli.py"
    cli.parent.mkdir()
    cli.write_bytes(b"print('next distributed CLI')\n")
    stored = json.loads((pack / "manifest.json").read_text(encoding="utf-8"))
    monkeypatch.setattr(sync, "ROOT", checkout)
    monkeypatch.setattr(sync, "PACK", pack)
    args = ["--write-manifest", "--home", str(tmp_path / "no-live")]
    assert sync.main(args) == 0
    regenerated = json.loads((pack / "manifest.json").read_text(encoding="utf-8"))
    expected = set(stored["cli"]["known_sha256"]) | {stored["cli"]["sha256"], sync.sha(cli.read_bytes(), cli)}
    assert regenerated["cli"]["known_sha256"] == sorted(expected)
    assert regenerated["cli"]["sha256"] == sync.sha(cli.read_bytes(), cli)
    before = (pack / "manifest.json").read_bytes()
    assert sync.main(args) == 0
    assert (pack / "manifest.json").read_bytes() == before


def test_manifest_migration_retains_previous_cli_hash(tmp_path, monkeypatch):
    previous, current = "a" * 64, "b" * 64
    (tmp_path / "manifest.json").write_text(json.dumps({"cli": {"sha256": previous}}), encoding="utf-8")
    monkeypatch.setattr(sync, "PACK", tmp_path)
    assert sync.known_cli_hashes(current) == [previous, current]


@pytest.mark.parametrize("history", [["bad"], "bad", [None]])
def test_invalid_cli_hash_history_is_refused(tmp_path, monkeypatch, history):
    (tmp_path / "manifest.json").write_text(json.dumps({"cli": {"sha256": "a" * 64, "known_sha256": history}}), encoding="utf-8")
    monkeypatch.setattr(sync, "PACK", tmp_path)
    with pytest.raises(ValueError, match="invalid CLI hash history"):
        sync.known_cli_hashes("b" * 64)


def test_no_excluded_or_personal_content_and_utf8_lf():
    user = Path.home().name
    for path in PACK.rglob("*"):
        relative = path.relative_to(PACK)
        assert not sync.excluded(relative), path
        if path.is_file():
            data = path.read_bytes()
            assert not data.startswith(b"\xef\xbb\xbf") and b"\r" not in data, path
            text = data.decode("utf-8")
            assert "\ufffd" not in text, path
            assert not sync.has_personal_home_path(relative.as_posix(), text, user), path


@pytest.mark.parametrize("user", ["example", "separate-fixture-user"])
def test_lane_d_public_examples_pass_when_the_home_name_matches_or_differs(tmp_path, monkeypatch, user):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / user))
    test_no_excluded_or_personal_content_and_utf8_lf()
    skill = "session-dispatch"
    shipped = sync.files(PACK / skill)
    assert dict(sync.portable(skill, rel, data, user) for rel, data in shipped.items()) == shipped


@pytest.mark.parametrize("user", ["example", "separate-fixture-user"])
def test_lane_d_refuses_an_actual_home_in_unapproved_pack_input(tmp_path, monkeypatch, user):
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path / user))
    # A new path in the already approved fixture file has no fixture exemption.
    rel = "scripts/tests/test_dispatch_ledger.py" if user == "example" else "scripts/run.py"
    private = rf'fixture = r"D:\Users\{user}\local-work\private.md"' + "\n"
    with pytest.raises(ValueError, match="personal path remains"):
        sync.portable("session-dispatch", rel, private.encode("utf-8"), user)


def test_pack_text_files_are_lf_only():
    for path in PACK.rglob("*"):
        if path.is_file() and path.suffix.lower() in sync.TEXT_EXTENSIONS:
            assert b"\r" not in path.read_bytes(), path


def as_crlf(data: bytes) -> bytes:
    """A CRLF working copy of `data`, whatever line endings it has now.

    A checkout that predates .gitattributes still holds CRLF copies of the CLI;
    turning "\\n" into "\\r\\n" blindly on those made "\\r\\r\\n" and a bogus
    mismatch (v0.65.0 release run, 2026-09-07).
    """
    return data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")


def test_manifest_sha_uses_lf_normalization():
    manifest = json.loads((PACK / "manifest.json").read_text(encoding="utf-8"))
    for item in manifest["skills"]:
        for rel, expected in item["files"].items():
            path = PACK / item["name"] / rel
            data = path.read_bytes()
            assert sync.sha(data, path) == expected
            if path.suffix.lower() in sync.TEXT_EXTENSIONS:
                assert sync.sha(as_crlf(data), path) == expected
    cli = ROOT / manifest["cli"]["path"]
    assert sync.sha(as_crlf(cli.read_bytes()), cli) == manifest["cli"]["sha256"]


def test_normalization_extension_contract_and_binary_write(tmp_path):
    text_extensions = (".py", ".md", ".json", ".txt", ".yaml", ".yml",
                       ".sh", ".ps1", ".toml", ".cfg", ".ini")
    assert sync.TEXT_EXTENSIONS == frozenset(text_extensions)
    for extension in text_extensions:
        path = tmp_path / ("fixture" + extension.upper())
        assert sync.sha(b"a\r\nb\rc\n", path) == hashlib.sha256(b"a\nb\nc\n").hexdigest()
        assert sync.write(path, b"a\r\nb\rc\n")
        assert path.read_bytes() == b"a\nb\nc\n"
    binary = b"\x00\xff\r\n\r\n"
    path = tmp_path / "fixture.bin"
    assert sync.sha(binary, path) == hashlib.sha256(binary).hexdigest()
    assert sync.portable("oracmux", path.name, binary) == (path.name, binary)
    assert sync.write(path, binary)
    assert path.read_bytes() == binary


def test_crlf_checkout_installs_lf_and_ignores_editor_newline_changes(tmp_path):
    checkout = tmp_path / "CRLF checkout"
    shutil.copytree(PACK, checkout / "skills/claude")
    (checkout / "scripts").mkdir()
    for name in ("sync_claude_skills.py", "install_claude_skills.py", "mycmux_agent_cli.py"):
        shutil.copyfile(ROOT / "scripts" / name, checkout / "scripts" / name)
    for path in checkout.rglob("*"):
        if path.is_file() and path.suffix.lower() in sync.TEXT_EXTENSIONS:
            path.write_bytes(sync.normalized_bytes(path, path.read_bytes()).replace(b"\n", b"\r\n"))
    home = tmp_path / "installed home"
    installer = checkout / "scripts/install_claude_skills.py"
    result = run(checkout / "scripts/sync_claude_skills.py", "--check", "--home", tmp_path / "no-live")
    assert result.returncode == 0, result.stderr
    result = run(installer, "install", "--home", home)
    assert result.returncode == 0, result.stderr
    installed = [p for p in home.rglob("*") if p.is_file()]
    assert all(b"\r" not in p.read_bytes() for p in installed)
    for path in installed:
        path.write_bytes(path.read_bytes().replace(b"\n", b"\r\n"))
    assert run(installer, "check", "--home", home).returncode == 0
    result = run(installer, "install", "--home", home)
    assert result.returncode == 0 and result.stdout.count("NORMALIZE") == len(NAMES) + 1, result.stderr
    assert all(b"\r" not in p.read_bytes() for p in installed)


@pytest.mark.parametrize("name", NAMES)
def test_frontmatter(name):
    text = (PACK / name / "SKILL.md").read_text(encoding="utf-8")
    assert text.startswith("---\n")
    header = text.split("---", 2)[1]
    match = re.search(r"^name:\s*['\"]?([^'\"\n]+)", header, re.M)
    assert match and match[1].strip() == name


def test_install_noop_local_edit_force_and_check(tmp_path):
    home = tmp_path / "home with spaces"
    result = install(home)
    assert result.returncode == 0, result.stderr
    files = [p for p in home.rglob("*") if p.is_file()]
    before = {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in files}
    result = install(home)
    assert result.returncode == 0 and result.stdout.count("SKIP") == len(NAMES) + 1, result.stderr
    assert before == {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in files}
    assert run("scripts/install_claude_skills.py", "check", "--home", home).returncode == 0
    edited = home / ".claude/skills/oracmux/SKILL.md"
    edited.write_bytes(edited.read_bytes() + b"\nlocal edit\n")
    result = install(home)
    assert result.returncode == 1 and "--force" in result.stderr
    assert edited.read_bytes().endswith(b"local edit\n")
    assert run("scripts/install_claude_skills.py", "check", "--home", home).returncode == 1
    assert install(home, "--force").returncode == 0
    assert list(edited.parent.parent.glob("oracmux.bak-*"))
    assert run("scripts/install_claude_skills.py", "check", "--home", home).returncode == 0


def test_unmanaged_folder_extra_file_and_selection(tmp_path):
    dest = tmp_path / ".claude/skills/mycmux-bridge"
    dest.mkdir(parents=True)
    (dest / "custom.md").write_bytes(b"keep me")
    assert install(tmp_path).returncode == 1
    assert not (tmp_path / ".claude/skills/session-dispatch").exists()
    assert install(tmp_path, "--skills", "mycmux-bridge", "--force").returncode == 0
    assert not (tmp_path / ".claude/skills/session-dispatch").exists()
    (dest / "extra.py").write_bytes(b"extra = True\n")
    assert install(tmp_path, "--skills", "mycmux-bridge").returncode == 1
    assert install(tmp_path, "--skills", "../outside").returncode == 2


def test_outdated_marker_updates_without_force(tmp_path):
    assert install(tmp_path).returncode == 0
    marker = tmp_path / ".claude/skills/oracmux/.mycmux-pack.json"
    data = json.loads(marker.read_text(encoding="utf-8"))
    data["pack_version"] = "0.0.1"
    with open(marker, "w", encoding="utf-8", newline="\n") as handle:
        json.dump(data, handle)
    result = run("scripts/install_claude_skills.py", "check", "--home", tmp_path)
    assert result.returncode == 1 and "outdated" in result.stdout
    assert install(tmp_path).returncode == 0


def test_packignore_keeps_listed_paths_out_of_every_view(tmp_path):
    skill = tmp_path / "skill"
    (skill / "mcp").mkdir(parents=True)
    (skill / "references").mkdir()
    (skill / "SKILL.md").write_text("---\nname: x\n---\n", encoding="utf-8")
    (skill / "mcp" / "stack.py").write_text("print(1)\n", encoding="utf-8")
    (skill / "references" / "local-mcp-sandbox.md").write_text("private\n", encoding="utf-8")
    (skill / "references" / "public.md").write_text("public\n", encoding="utf-8")
    (skill / ".packignore").write_text("# personal setup\nmcp/\nreferences\\local-mcp-sandbox.md\n", encoding="utf-8")
    rules = sync.packignore_rules(skill)
    assert rules == ("mcp/", "references/local-mcp-sandbox.md")
    assert sorted(sync.files(skill)) == [".packignore", "SKILL.md", "references/public.md"]
    assert sorted(sync.live_view(skill, "oracmux")) == [".packignore", "SKILL.md", "references/public.md"]
    assert sync.packignored("mcp", rules) and sync.packignored("mcp/deep/x.py", rules)
    assert not sync.packignored("mcp2/x.py", rules) and not sync.packignored("references/local-mcp-sandbox.md.bak", rules)


def test_private_substitutions_rewrite_the_live_view_only(tmp_path, monkeypatch):
    rules = tmp_path / "pack_substitutions.txt"
    rules.write_bytes(b"# comment\nOwner-san decided\tthe user decided\nOwner-san\tthe user\n")
    monkeypatch.setattr(sync, "PRIVATE_SUBSTITUTIONS", rules)
    skill = tmp_path / "skill"
    skill.mkdir()
    (skill / "SKILL.md").write_bytes(b"Owner-san decided; ask Owner-san.\n")
    assert sync.live_view(skill, "oracmux")["SKILL.md"] == b"the user decided; ask the user.\n"
    # The live source itself is never rewritten.
    assert sync.files(skill)["SKILL.md"] == b"Owner-san decided; ask Owner-san.\n"
    monkeypatch.setattr(sync, "PRIVATE_SUBSTITUTIONS", tmp_path / "absent.txt")
    assert sync.live_view(skill, "oracmux")["SKILL.md"] == b"Owner-san decided; ask Owner-san.\n"
    rules.write_bytes(b"no tab here\n")
    monkeypatch.setattr(sync, "PRIVATE_SUBSTITUTIONS", rules)
    with pytest.raises(ValueError, match="line 1"):
        sync.live_view(skill, "oracmux")


def test_pack_carries_no_word_the_private_substitutions_replace():
    # Only where the private rules exist (never in the public mirror).
    rules = sync.private_substitutions()
    if not rules:
        pytest.skip("private pack substitutions are not part of this checkout")
    # Report paths only: the words themselves must not reach a test log.
    leaked = sorted(path.relative_to(PACK).as_posix() for path in PACK.rglob("*")
                    if path.is_file() and sync.is_text(path)
                    and any(old in path.read_text(encoding="utf-8") for old, _ in rules))
    assert not leaked, leaked


def test_oracmux_pack_carries_no_personal_mcp_setup():
    # 2026-09-14: the live skill's MCP sandbox notes (tunnel id, key location)
    # reached a published installer and the public mirror through the pack.
    rules = sync.packignore_rules(PACK / "oracmux")
    assert "mcp/" in rules and "references/local-mcp-sandbox.md" in rules
    assert not (PACK / "oracmux" / "mcp").exists()
    assert not (PACK / "oracmux" / "references" / "local-mcp-sandbox.md").exists()
    for path in (PACK / "oracmux").rglob("*.md"):
        assert "tunnel_" not in path.read_text(encoding="utf-8"), path


@pytest.mark.parametrize("name", NAMES)
def test_live_drift_when_present(name):
    source = Path.home() / ".claude/skills" / name
    if not source.is_dir():
        pytest.skip(f"live {name}: not installed at {source}")
    assert sync.hashes(sync.live_view(source, name)) == sync.hashes(sync.files(PACK / name))


@pytest.mark.parametrize("relative", [
    "session-dispatch/scripts/dispatch_send.py",
    "session-dispatch/scripts/dispatch_watch.py",
    "mycmux-bridge/scripts/mycmux_bridge.py",
    "oracmux/scripts/oracmux_lib/paths.py",
])
def test_resolver_priority_and_missing_exit7(tmp_path, monkeypatch, capsys, relative):
    text = (PACK / relative).read_text(encoding="utf-8")
    assert sync.RESOLVER.strip() in text
    repo = tmp_path / "repo"
    script = repo / "skills/claude/example/scripts/tool.py"
    script.parent.mkdir(parents=True)
    cli = repo / "scripts/mycmux_agent_cli.py"
    cli.parent.mkdir()
    cli.touch()
    home = tmp_path / "home"
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.delenv("MYCMUX_AGENT_CLI", raising=False)
    scope = {"Path": Path, "__file__": str(script)}
    exec(sync.RESOLVER, scope)
    resolve = scope["resolve_agent_cli"]
    assert resolve() == cli
    installed = home / ".mycmux/bin/mycmux_agent_cli.py"
    installed.parent.mkdir(parents=True)
    installed.touch()
    assert resolve() == installed
    explicit = tmp_path / "explicit.py"
    explicit.touch()
    monkeypatch.setenv("MYCMUX_AGENT_CLI", str(explicit))
    assert resolve() == explicit
    explicit.rename(explicit.with_suffix(".old"))
    installed.rename(installed.with_suffix(".old"))
    cli.rename(cli.with_suffix(".old"))
    with pytest.raises(SystemExit) as error:
        resolve()
    assert error.value.code == 7
    assert "python scripts/install_claude_skills.py install" in capsys.readouterr().err


@pytest.mark.parametrize("missing", [(), *[(name,) for name in NAMES], NAMES],
                         ids=["all-present", *NAMES, "all-missing"])
def test_from_live_requires_inputs_before_writing(tmp_path: Path, missing: tuple[str, ...]) -> None:
    checkout = tmp_path / "checkout"
    script = checkout / "scripts/sync_claude_skills.py"
    script.parent.mkdir(parents=True)
    shutil.copyfile(ROOT / "scripts/sync_claude_skills.py", script)
    (script.parent / "mycmux_agent_cli.py").write_bytes(b"pass\n")
    home = tmp_path / "example"
    pack = checkout / "skills/claude"
    for name in NAMES:
        (pack / name).mkdir(parents=True)
        (pack / name / "SKILL.md").write_bytes(b"bundled\n")
        if name not in missing:
            live = home / ".claude/skills" / name
            live.mkdir(parents=True)
            (live / "SKILL.md").write_bytes(b"updated\n")
    before = sync.files(pack)
    result = run("-I", "-B", "-X", "utf8", script, "--from-live", "--write-manifest", "--home", home)
    if set(missing) - {"mycmux-collab"}:
        assert result.returncode == 1 and "source missing" in result.stderr, result
        assert sync.files(pack) == before
    else:
        assert result.returncode == 0, result.stderr
        manifest = json.loads((pack / "manifest.json").read_text(encoding="utf-8"))
        expected = {}
        for name in NAMES:
            content = b"bundled\n" if name in missing else b"updated\n"
            assert (pack / name / "SKILL.md").read_bytes() == content
            expected[name] = {"SKILL.md": hashlib.sha256(content).hexdigest()}
        assert {entry["name"]: entry["files"] for entry in manifest["skills"]} == expected


def test_sync_roundtrip_and_stale_destination_refusal(tmp_path):
    for name in NAMES:
        # Portable transformation must be idempotent for --to-live round trips.
        original = sync.files(PACK / name)
        repeated = dict(sync.portable(name, rel, data) for rel, data in original.items())
        assert original == repeated
    result = run("scripts/sync_claude_skills.py", "--to-live", "--home", tmp_path)
    assert result.returncode == 0, result.stderr
    assert sync.check_live(tmp_path) == []
    extra = tmp_path / ".claude/skills/oracmux/extra.md"
    extra.write_bytes(b"do not remove\n")
    result = run("scripts/sync_claude_skills.py", "--to-live", "--home", tmp_path)
    assert result.returncode == 1 and "stale destination" in result.stderr
    assert extra.read_bytes() == b"do not remove\n"



def test_guard_example_uses_private_substitutions_and_portable_paths(tmp_path, monkeypatch):
    live = tmp_path / "live-oracmux"
    guard = live / "scripts/guard.json"
    guard.parent.mkdir(parents=True)
    sample_owner = "\u30b5\u30f3\u30d7\u30eb\u4f01\u753b"
    rules = tmp_path / "sample-substitutions.txt"
    rules.write_text(sample_owner + "\tExample user\n", encoding="utf-8")
    monkeypatch.setattr(sync, "PRIVATE_SUBSTITUTIONS", rules)
    source_user = "sample-owner"
    personal_home = "C:/" + "/".join(("Users", source_user, "example"))
    original = {"_comment": sample_owner + "; home=" + personal_home,
                "deny_roots": ["/private-example"], "enabled": True,
                "nested": {"limit": 3}}
    guard.write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")

    incoming = sync.live_view(live, "oracmux", source_user)

    assert set(incoming) == {"scripts/guard.example.json"}
    data = incoming["scripts/guard.example.json"]
    assert json.loads(data) == {**original, "_comment": "Example user; home=~/example", "deny_roots": []}
    assert sample_owner not in data.decode("utf-8")
    assert data.endswith(b"\n") and b"\r" not in data
    assert not data.startswith(b"\xef\xbb\xbf") and b"\xef\xbf\xbd" not in data


@pytest.mark.parametrize("separator", ["/", "\\", "\\\\"], ids=["slash", "backslash", "escaped-backslash"])
def test_guard_example_refuses_remaining_personal_paths(tmp_path, monkeypatch, separator):
    live = tmp_path / "live-oracmux"
    guard = live / "scripts/guard.json"
    guard.parent.mkdir(parents=True)
    sample_owner = "\u30b5\u30f3\u30d7\u30eb\u4f01\u753b"
    rules = tmp_path / "sample-substitutions.txt"
    rules.write_text(sample_owner + "\tExample user\n", encoding="utf-8")
    monkeypatch.setattr(sync, "PRIVATE_SUBSTITUTIONS", rules)
    source_user = "sample-owner"
    personal_path = "D:" + separator + separator.join(("Users", source_user, "example"))
    guard.write_text(json.dumps({"_comment": sample_owner + ": " + personal_path,
                                "deny_roots": ["/private-example"]}, ensure_ascii=False), encoding="utf-8")

    with pytest.raises(ValueError, match=r"personal path remains: oracmux/scripts/guard\.example\.json"):
        sync.live_view(live, "oracmux", source_user)


# --- 2026-12-07 pre-distribution review (SK-r1-11, 12, 13) -----------------------


def _resolver(tmp_path, monkeypatch, explicit=None):
    """The CLI resolver every bundled script embeds, loaded from its source text."""
    if explicit is None:
        monkeypatch.delenv("MYCMUX_AGENT_CLI", raising=False)
    else:
        monkeypatch.setenv("MYCMUX_AGENT_CLI", explicit)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    namespace = {"Path": Path, "__file__": str(tmp_path / "elsewhere" / "scripts" / "script.py")}
    exec(sync.RESOLVER, namespace)
    return namespace["resolve_agent_cli"]


def _installed_cli(tmp_path):
    installed = tmp_path / ".mycmux/bin/mycmux_agent_cli.py"
    installed.parent.mkdir(parents=True)
    installed.touch()
    return installed


def test_sk_r1_12_an_unexpandable_explicit_cli_path_falls_through_to_the_next_candidate(tmp_path, monkeypatch):
    installed = _installed_cli(tmp_path)
    real_expanduser = Path.expanduser

    def deleted_user(path):
        if str(path).startswith("~ghost"):
            raise RuntimeError("Could not determine home directory.")
        return real_expanduser(path)

    monkeypatch.setattr(Path, "expanduser", deleted_user)
    assert _resolver(tmp_path, monkeypatch, "~ghost/bin/cli.py")() == installed


@pytest.mark.parametrize("error", [PermissionError("denied"), OSError("broken"), ValueError("embedded null")])
def test_sk_r1_12_a_candidate_that_cannot_be_checked_is_skipped(tmp_path, monkeypatch, error):
    installed = _installed_cli(tmp_path)
    broken = tmp_path / "broken" / "cli.py"
    real_is_file = Path.is_file

    def is_file(path):
        if path == broken:
            raise error
        return real_is_file(path)

    monkeypatch.setattr(Path, "is_file", is_file)
    assert _resolver(tmp_path, monkeypatch, str(broken))() == installed


def test_sk_r1_12_exit_7_only_when_no_candidate_is_usable(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(Path, "expanduser", lambda path: (_ for _ in ()).throw(RuntimeError("no home")))
    resolve = _resolver(tmp_path, monkeypatch, "~ghost/cli.py")
    with pytest.raises(SystemExit) as exit_info:
        resolve()
    assert exit_info.value.code == 7 and "not found" in capsys.readouterr().err


def test_sk_r1_12_the_bundled_ledger_still_loads_when_the_explicit_cli_path_cannot_be_expanded(
    tmp_path, monkeypatch,
):
    import runpy

    location = tmp_path / ".claude/skills/session-dispatch/scripts/dispatch_ledger.py"
    location.parent.mkdir(parents=True)
    shutil.copyfile(PACK / "session-dispatch/scripts/dispatch_ledger.py", location)
    installed = _installed_cli(tmp_path)
    real_expanduser = Path.expanduser

    def deleted_user(path):
        if str(path).startswith("~ghost"):
            raise RuntimeError("Could not determine home directory.")
        return real_expanduser(path)

    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    monkeypatch.setattr(Path, "expanduser", deleted_user)
    monkeypatch.setenv("MYCMUX_AGENT_CLI", "~ghost/cli.py")
    assert runpy.run_path(str(location))["_MYCMUX_CLI"] == installed

    real_is_file = Path.is_file
    monkeypatch.setattr(Path, "is_file", lambda path: path.name != "mycmux_agent_cli.py" and real_is_file(path))
    assert runpy.run_path(str(location))["_MYCMUX_CLI"] is None  # a list/append still starts; bind reports it


def test_sk_r1_11_the_windows_launcher_note_covers_every_command_and_the_cleanup_guide():
    skill = (PACK / "session-dispatch/SKILL.md").read_text(encoding="utf-8")
    guide = (PACK / "session-dispatch/references/dispatch-guide.md").read_text(encoding="utf-8")
    note = [line for line in skill.splitlines() if "py -3" in line]
    assert len(note) == 1 and "\u4e0b\u8a18\u306e2\u3064" not in note[0]
    # The note comes before the first command example so that it reads as a rule for all of them.
    assert skill.index("py -3") < skill.index("python3 -X utf8")
    cleanup = guide.split("## \u7247\u4ed8\u3051", 1)[1].split("\n## ", 1)[0]
    assert "py -3" in cleanup and "python3" in cleanup
    assert "python.exe" not in skill + guide


FAKE_NAMES = ("sample-private-alpha", "sample-private-beta")


@pytest.fixture
def fake_policy(tmp_path, monkeypatch):
    """A private policy folder with invented names, so these tests carry no real private name (SK-r2-09)."""
    policy = tmp_path / "policy"
    policy.mkdir()
    names = policy / "pack_private_names.txt"
    names.write_text("# invented names\n" + "\n".join(FAKE_NAMES) + "\n", encoding="utf-8")
    monkeypatch.setattr(sync, "PRIVATE_POLICY_DIR", policy)
    monkeypatch.setattr(sync, "PRIVATE_PACK_NAMES", names)
    return names


def test_sk_r1_13_the_pack_carries_none_of_the_listed_names(fake_policy):
    assert sync.private_pack_names() == list(FAKE_NAMES)
    assert sync.check_private_names() == []


def test_sk_r1_13_a_listed_name_in_the_pack_stops_the_check(tmp_path, monkeypatch, capsys, fake_policy):
    pack = tmp_path / "skills" / "claude"
    shutil.copytree(PACK, pack)
    monkeypatch.setattr(sync, "PACK", pack)
    assert sync.check_private_names() == []
    for name in FAKE_NAMES:
        target = pack / "session-dispatch" / "references" / "dispatch-guide.md"
        original = target.read_bytes()
        target.write_bytes(original + f"\n- {name} を使う\n".encode("utf-8"))
        errors = sync.check_private_names()
        assert len(errors) == 1 and name in errors[0] and "dispatch-guide.md" in errors[0]
        # the same stop through the command the maintainer runs
        assert sync.main(["--check", "--home", str(tmp_path / "no-live")]) == 1
        assert "private name" in capsys.readouterr().err
        target.write_bytes(original)
    assert sync.check_private_names() == []


def test_sk_r1_13_the_names_file_is_in_the_private_policy_directory_the_export_withholds():
    path = sync.PRIVATE_PACK_NAMES
    assert path.parent == ROOT / "scripts" / "public_export"
    denylist = ROOT / "scripts/public_export/denylist.txt"
    if not denylist.is_file():
        pytest.skip("private pack policy is not part of this checkout")
    rules = [line.split("#", 1)[0].strip() for line in denylist.read_text(encoding="utf-8").splitlines()]
    assert "scripts/public_export/**" in rules


@pytest.mark.parametrize("content", [None, "", "# only a comment\n\n"])
def test_sk_r2_12_a_missing_or_empty_list_in_a_private_checkout_is_an_error(tmp_path, monkeypatch, capsys, content):
    policy = tmp_path / "policy"
    policy.mkdir()
    names = policy / "pack_private_names.txt"
    if content is not None:
        names.write_text(content, encoding="utf-8")
    monkeypatch.setattr(sync, "PRIVATE_POLICY_DIR", policy)
    monkeypatch.setattr(sync, "PRIVATE_PACK_NAMES", names)
    with pytest.raises(ValueError):
        sync.private_pack_names()
    errors = sync.check_private_names()
    assert len(errors) == 1 and "private pack name list" in errors[0]
    assert sync.main(["--check", "--home", str(tmp_path / "no-live")]) == 1
    assert "private pack name list" in capsys.readouterr().err


def test_sk_r2_12_a_public_checkout_has_no_names_to_check(tmp_path, monkeypatch):
    monkeypatch.setattr(sync, "PRIVATE_POLICY_DIR", tmp_path / "no-policy")
    monkeypatch.setattr(sync, "PRIVATE_PACK_NAMES", tmp_path / "no-policy" / "pack_private_names.txt")
    assert sync.private_pack_names() == []
    assert sync.check_private_names() == []


SKILL_ENV_TEST = ("skills/claude/session-dispatch/scripts/tests/test_dispatch_ledger_close.py::"
                  "test_sk_r1_09_the_conftest_fixes_home_and_cli_before_any_skill_module_is_imported")
DRIFT_TEST = "tests/test_claude_skills_pack_contract.py::test_live_drift_when_present[session-dispatch]"


def _pytest_with_home(home, *targets):
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8",
               HOME=str(home), USERPROFILE=str(home))
    env.pop("MYCMUX_AGENT_CLI", None)
    return subprocess.run(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", *map(str, targets)],
        cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", timeout=300)


@pytest.mark.parametrize("order", ["alone", "pack-first", "skill-first"])
def test_sk_r2_10_the_skill_tests_fake_environment_does_not_hide_a_live_drift(tmp_path, order):
    # An empty install of session-dispatch differs from the pack, so the drift test fails.
    # Collecting the skill's own tests in the same process must not change that (before the
    # fix their fake HOME made the drift test skip, and the run exited green).
    home = tmp_path / "home"
    (home / ".claude" / "skills" / "session-dispatch").mkdir(parents=True)
    targets = {"alone": [DRIFT_TEST],
               "pack-first": [DRIFT_TEST, SKILL_ENV_TEST],
               "skill-first": [SKILL_ENV_TEST, DRIFT_TEST]}[order]
    result = _pytest_with_home(home, *targets)
    assert result.returncode == 1, result.stdout[-2000:] + result.stderr[-500:]
    assert "1 failed" in result.stdout, result.stdout[-2000:]
    assert "skipped" not in result.stdout.splitlines()[-1]


def test_sk_r3_14_a_normal_import_after_the_skill_tests_gets_the_callers_ledger_and_cli(tmp_path):
    # Running the bundled tests in the caller's process must not leave their fake home behind in
    # the modules: a later test that imports the scripts normally reads the caller's ledger and CLI.
    home = tmp_path / "home"
    home.mkdir()
    caller_cli = tmp_path / "caller_cli.py"
    caller_cli.write_text("", encoding="utf-8")
    scripts = ROOT / "skills" / "claude" / "session-dispatch" / "scripts"
    outside = tmp_path / "test_outside.py"
    outside.write_text(
        "import sys\n\n\ndef test_a_normal_import_belongs_to_the_caller():\n"
        f"    sys.path.insert(0, {str(scripts)!r})\n"
        "    import dispatch_ledger\n"
        "    import dispatch_send\n"
        f"    assert str(dispatch_ledger.DEFAULT_LEDGER) == {str(home / '.claude' / 'dispatch' / 'ledger.jsonl')!r}\n"
        f"    assert str(dispatch_send.AGENT_CLI) == {str(caller_cli)!r}\n",
        encoding="utf-8")
    env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1", PYTHONIOENCODING="utf-8",
               HOME=str(home), USERPROFILE=str(home), MYCMUX_AGENT_CLI=str(caller_cli))
    result = None
    # SK-r4-01: the two targets are on D: and under %TEMP% on C: with no common ancestor, so without --rootdir the
    # child walks C:\ and %TEMP% while collecting and trips over temp files other processes delete. Fix the root to
    # this test's own folder, as the bundled _child_pytest does; the retry below stays for a race that still happens.
    for _ in range(5):  # a collection that raced with another process deleting a temp file is run again
        result = subprocess.run(
            [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider", f"--rootdir={tmp_path}",
             SKILL_ENV_TEST, str(outside)],
            cwd=ROOT, env=env, capture_output=True, text=True, encoding="utf-8", timeout=300)
        if not ("ERROR collecting test session" in result.stdout and "FileNotFoundError" in result.stdout):
            break
    assert result.returncode == 0 and "2 passed" in result.stdout, result.stdout[-2500:] + result.stderr[-500:]
