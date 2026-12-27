from __future__ import annotations

import re
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]


def read_repo_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def contains_ignoring_layout(haystack: str, needle: str) -> bool:
    """Match a Rust snippet without pinning rustfmt's line breaks.

    These assertions care that a construct exists, not where the formatter chose
    to wrap it. Comparing with every whitespace run removed keeps the intent and
    stops a reformat from turning a passing contract into a red one.
    """
    return _squeeze(needle) in _squeeze(haystack)


def _squeeze(text: str) -> str:
    return re.sub(r"\s+", "", text)


def test_rust_profile_isolation_uses_the_runtime_directory() -> None:
    targets = [
        "src-tauri/src/commands/session_mapping.rs",
        # The socket token took over this contract from remote/auth.rs when
        # the built-in phone server was removed (2026-09).
        "src-tauri/src/socket.rs",
        "src-tauri/src/commands/artifact/mod.rs",
        "src-tauri/src/commands/online.rs",
        "src-tauri/src/commands/online_publish.rs",
        "src-tauri/src/commands/online/transfer.rs",
    ]

    for target in targets:
        text = read_repo_text(target)
        production_text = text.split("#[cfg(test)]", 1)[0]
        assert 'home.join(".mycmux")' not in production_text, target
        assert '"/.mycmux/"' not in production_text, target
        assert "crate::test_profile::runtime_dir" in text, target

    for target in ["src/lib/agents.ts", "src/components/workspace/TerminalPane.tsx"]:
        assert '"/.mycmux/"' not in read_repo_text(target), target


def test_frontend_profile_isolation_resolves_runtime_paths_from_ipc() -> None:
    agents = read_repo_text("src/lib/agents.ts")
    terminal_pane = read_repo_text("src/components/workspace/TerminalPane.tsx")

    assert 'invoke<string | null>("get_test_profile")' in agents
    assert '`.mycmux-${profile}`' in agents
    assert 'invoke<string | null>("get_test_profile")' in terminal_pane
    assert '`.mycmux-${testProfile}`' in terminal_pane
    assert "testProfile === undefined" in terminal_pane
    assert "catch(() => setTestProfile(undefined))" in terminal_pane
    assert "let _runtimeLeaf: string | undefined;" in agents
    assert "Unknown profile state must not launch through production paths" in agents


def test_profile_account_consumers_and_mutations_do_not_reach_production_app_data() -> None:
    cli_commands = read_repo_text("src-tauri/src/commands/cli_accounts.rs")
    usage = read_repo_text("src-tauri/src/commands/usage.rs")
    orphan = read_repo_text("src-tauri/src/cli_accounts/mod.rs")

    for text in [cli_commands, usage, orphan]:
        assert "test_profile::app_data_dir_from" in text
    assert "CLI account switching is disabled while a test profile is active" in cli_commands


def test_profile_blocks_shared_pet_mutations() -> None:
    gallery = read_repo_text("src-tauri/src/commands/pet_gallery.rs")

    assert "ensure_pet_mutation_allowed(crate::test_profile::is_active())?" in gallery
    assert gallery.count("ensure_pet_mutation_allowed(crate::test_profile::is_active())?") == 3


def test_profile_launcher_and_transcript_fallbacks_are_fail_closed() -> None:
    launcher_sh = read_repo_text("src-tauri/src/launcher.sh")
    launcher_ps1 = read_repo_text("src-tauri/src/launcher.ps1")
    terminal = read_repo_text("src-tauri/src/commands/terminal.rs")
    transcripts = read_repo_text("src-tauri/src/pty/monitor/transcripts.rs")

    assert '__LAUNCH_RUNTIME_DIR="${MYCMUX_RUNTIME_DIR:-$HOME/.mycmux}"' in launcher_sh
    assert '"$__LAUNCH_RUNTIME_DIR/bin/launcher.local.sh"' in launcher_sh
    # The test-profile guard used to sit inside __refresh_anken_roots_bg, which
    # kicked a private script (~/.claude/scripts/update_launch_anken.py) in the
    # background. That refresh moved into the app's own ledger (launcher_dirs),
    # so the fail-closed property is now that the launcher spawns nothing at all.
    assert "__refresh_anken_roots_bg" not in launcher_sh
    assert "update_launch_anken" not in launcher_sh
    assert "$localRuntimeDir = if ($env:MYCMUX_RUNTIME_DIR)" in launcher_ps1
    assert '"MYCMUX_TEST_PROFILE".to_string(), "1".to_string()' in terminal
    # Claude-family scans now use a profile-owned transcript root; Codex's
    # fallback remains disabled in profiles. Neither route falls through home.
    profile = read_repo_text("src-tauri/src/test_profile.rs")
    assert 'crate::test_profile::agent_projects_dir("claude")?' in transcripts
    assert 'crate::test_profile::agent_projects_dir("claude-codex")?' in transcripts
    assert 'if crate::test_profile::is_active() {' in transcripts
    assert 'runtime_dir().ok()?.join("transcripts").join(kind).join("projects")' in profile


# test_profile_remote_binds_ephemeral_port_and_persists_the_bound_value used
# to guard the built-in phone server's per-profile port. That server was
# removed in 2026-09; the only listener left is the socket API, whose port
# file already lives under the profile runtime dir (checked above).


def test_profile_intervention_audit_uses_runtime_directory() -> None:
    intervene = read_repo_text("src-tauri/src/livebrief/intervene.rs")
    assert "let dir = crate::test_profile::runtime_dir()?;" in intervene


def test_profile_clone_strips_every_agent_resume_field_from_panes_and_tabs() -> None:
    script = read_repo_text("scripts/test-profile.ps1")
    expected_keys = [
        "agent_session_id",
        "claude_session_id",
        "agent_kind",
        "suppressed_agent_sessions",
        "launch_env",
        "terminal_snapshot",
    ]

    assert "@($live.workspaces)" in script
    assert "@($workspace.panes)" in script
    assert "@($pane.tabs)" in script
    assert "@($pane) + @($pane.tabs)" in script
    for key in expected_keys:
        assert f"'{key}'" in script
    assert "$record.PSObject.Properties.Remove($key)" in script
    assert "Write-Host \"Seeded the layout" in script
    assert "System.Text.UTF8Encoding($false)" in script
    assert "[IO.File]::WriteAllText" in script


def test_profile_fresh_start_rotates_all_mutable_runtime_state() -> None:
    script = read_repo_text("scripts/test-profile.ps1")

    assert "$runtimeMutableState = @(" in script
    assert "foreach ($stale in $runtimeMutableState)" in script
    for path in [
        "savepoint.json",
        "savepoints",
        "ailog.db",
        "ailog.db-wal",
        "ailog.db-shm",
    ]:
        assert f"'{path}'" in script


def test_profile_clone_ailog_copies_sqlite_sidecars() -> None:
    script = read_repo_text("scripts/test-profile.ps1")

    assert "foreach ($suffix in @('', '-wal', '-shm'))" in script


def test_profile_gets_its_own_webview2_browser_process() -> None:
    """WebView2 keys one browser process per user-data folder.

    Without a folder of its own the test machine rides on the live machine's
    browser process. On 2026-09-03 that test window painted nothing and answered
    no socket call while its PTYs ran fine underneath -- the launcher menu was
    in the scrollback and nowhere on screen, which read as "the launcher does
    not come up" in a build that was in fact fine.
    """
    script = read_repo_text("scripts/test-profile.ps1")

    # The assignment, not just the name: every other mention of the variable is
    # the save/restore around it, so matching the name alone passes even with
    # the isolation deleted.
    assert "$env:WEBVIEW2_USER_DATA_FOLDER = $webviewFolder" in script, (
        "the test machine shares the live WebView2 browser process"
    )
    assert 'EBWebView-$Name' in script, "the WebView2 folder is not per-profile"
    assert "$webviewFolder = Join-Path $env:LOCALAPPDATA" in script
    # Set for the launch only, like the colour variables above it: this shell
    # keeps running afterwards.
    assert "$previousWebviewFolder" in script
    assert r"Remove-Item -LiteralPath 'Env:\WEBVIEW2_USER_DATA_FOLDER'" in script


def test_live_record_display_requires_explicit_profile_opt_in_before_environment_scrub() -> None:
    lib = read_repo_text("src-tauri/src/lib.rs")
    assert lib.index("livebrief::init_display_records()") < lib.index("for &key in EPHEMERAL_LAUNCH_ENV_KEYS")
    for target in ("src-tauri/src/lib.rs", "src-tauri/src/commands/terminal.rs",
                   "src/components/layout/SocketListener.tsx", "src/lib/spawnLaunchEnv.ts"):
        assert '"MYCMUX_TEST_LIVE_RECORDS",' in read_repo_text(target)
    policy = read_repo_text("src-tauri/src/livebrief/display_records/policy.rs")
    assert 'active && opt_in == Some(OsStr::new("1"))' in policy
    display = read_repo_text("src-tauri/src/livebrief/display_records.rs")
    assert 'std::env::var_os("MYCMUX_TEST_LIVE_RECORDS")' in display
    assert "unwrap_or(false)" in display


def test_live_record_readers_require_the_current_pty_and_exact_identity() -> None:
    code = read_repo_text("src-tauri/src/livebrief/archive_commands.rs")
    assert "display_records::authorize" in code
    assert code.index("display_records::authorize") < code.index("archive::accepted")
    assert code.count("authorize_reader(") >= 5  # declaration, page, body, heartbeat and tail
    display = read_repo_text("src-tauri/src/livebrief/display_records.rs")
    assert "trusted_agent_identity(pty)" in display
    assert "requested_conversation" not in display
    assert "mapping" in display and "archive::safe_id" in display
    policy = read_repo_text("src-tauri/src/livebrief/display_records/policy.rs")
    assert "trusted == Some((kind, id))" in policy
    assert "mapped == Some((kind, id))" in policy
    assert 'name == format!("{id}.jsonl")' in policy
    assert 'name.ends_with(&format!("-{id}.jsonl"))' in policy
    assert "mtime" not in display and "cwd" not in display
    live = read_repo_text("src-tauri/src/livebrief/mod.rs")
    refresh = live[live.index("fn refresh_one("):live.index("fn base_binding(")]
    assert refresh.index("display_records::authorize") < refresh.index("refresh_bound_transcript(")
    assert "display_records::locate" in refresh
    assert "display_records::locate" in code


def test_live_record_opt_in_never_changes_discovery_restore_hooks_or_cleanup() -> None:
    for path in ("session_retention.rs", "commands/terminal/agent_restore.rs",
                 "commands/terminal/claude_launch.rs", "agent_state/hook.rs", "pty/monitor/transcripts.rs"):
        code = read_repo_text("src-tauri/src/" + path)
        assert "test_profile::agent_projects_dir" in code
        assert "display_records" not in code
        assert "MYCMUX_TEST_LIVE_RECORDS" not in code
    profile = read_repo_text("src-tauri/src/test_profile.rs")
    # A trial that was allowed to may read where production does. The switch is asked in one
    # place, for a profile only, and the discovery below stays off for every profile.
    assert "display_records" not in profile
    assert profile.count("reads_live_records()") == 1
    assert contains_ignoring_layout(
        profile, "fn has_own_records() -> bool { is_active() && !crate::livebrief::reads_live_records() }",
    )
    discovery = read_repo_text("src-tauri/src/pty/monitor/transcripts.rs")
    for name in ("claude_session_id", "claude_codex_session_id"):
        fn = discovery.split(f"fn detect_{name}(", 1)[1].split("\n}", 1)[0]
        assert contains_ignoring_layout(fn, "if crate::test_profile::is_active() { return None; }")
    codex = read_repo_text("src-tauri/src/pty/monitor/codex_owners.rs")
    assert "if scan && !cwd.is_empty() && !crate::test_profile::has_own_records() {" in codex


def test_preview_livebrief_has_an_explicit_no_ingest_path() -> None:
    code = read_repo_text("src-tauri/src/livebrief/mod.rs")
    assert "HistorySink::Disabled" in code
    assert "HistorySink::Round" in code and "HistorySink::Immediate" in code
    assert "if let Some(round) = &mut self.round" not in code
    record = code.split("fn record(&mut self, path: &Path", 1)[1].split("\n}", 1)[0]
    assert record.index("HistorySink::Disabled") < record.index("HistoryRecord {")
