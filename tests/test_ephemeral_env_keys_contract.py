from __future__ import annotations

import re
from pathlib import Path


REPO_ROOT = Path(__file__).resolve().parents[1]

EXPECTED_EPHEMERAL_ENV_KEYS = {
    "MYCMUX_LAUNCH_ACCOUNT",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_HOME",
    "GROK_HOME",
    "CODEX_SQLITE_HOME",
    "GROK_AUTH_PATH",
    "MYCMUX_GROK_KEEPALIVE",
    "GROK_LEADER_SOCKET",
    "MYCMUX_ACCOUNT_HOME_KIND",
    "MYCMUX_CLI_LOGIN_ID",
    "MYCMUX_RESUME",
    "MYCMUX_SESSION_ID",
    "MYCMUX_AGENT_KIND",
    "MYCMUX_RESUME_FORK",
    "MYCMUX_LAUNCH_TARGET",
    "MYCMUX_LAUNCH_COMMAND",
    "MYCMUX_LAUNCH_MODEL",
    "MYCMUX_LAUNCH_EFFORT",
    "MYCMUX_LAUNCH_SKILL",
    "MYCMUX_LAUNCH_CODEX_COLLAB",
    "MYCMUX_LAUNCH_COLLAB",
    "MYCMUX_LAUNCH_SUBAGENT_MODELS",
    "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
    "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
    "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
    "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
    "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
    "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
    "MYCMUX_LAUNCH_PROFILE",
    "MYCMUX_LAUNCH_PROFILE_RECORD",
    "MYCMUX_LAUNCH_CLAUDE_FRESH",
    "CODEX_COLLAB",
    "AGY_COLLAB",
    "GROK_COLLAB",
    "MYCMUX_COLLAB",
    "MYCMUX_COLLAB_CODEX_MODELS",
    "MYCMUX_COLLAB_CODEX_EFFORT",
    "MYCMUX_COLLAB_AGY_MODELS",
    "MYCMUX_COLLAB_AGY_EFFORT",
    "MYCMUX_COLLAB_GROK_MODELS",
    "MYCMUX_COLLAB_GROK_EFFORT",
    "MYCMUX_SUBAGENT_MODELS",
    # Retired single-model keys are still stripped from inherited or persisted env.
    "MYCMUX_LAUNCH_SUBAGENT_MODEL",
    "MYCMUX_LAUNCH_COLLAB_CODEX_MODEL",
    "MYCMUX_LAUNCH_COLLAB_AGY_MODEL",
    "MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL",
    "MYCMUX_COLLAB_CODEX_MODEL",
    "MYCMUX_COLLAB_AGY_MODEL",
    "MYCMUX_HANDOFF",
    "MYCMUX_HANDOFF_FROM",
    "MYCMUX_HANDOFF_PROMPT_FILE",
    "MYCMUX_HANDOFF_FROM_SESSION",
    "MYCMUX_HANDOFF_LAUNCH_KIND",
    "MYCMUX_HANDOFF_PROMPT_TEXT",
    "MYCMUX_LAUNCH_KIND",
    "MYCMUX_CODEX_RESTORE_GENERATION",
    "MYCMUX_CODEX_RESTORE_REASON",
    "MYCMUX_PANE_SESSION_ID",
    "MYCMUX_TAB_ID",
    "MYCMUX_HTML_OUT",
    "MYCMUX_MARKDOWN_OUT",
    "MYCMUX_ARTIFACTS_DIR",
    "MYCMUX_RUNTIME_DIR",
    "MYCMUX_TEST_PROFILE",
    "MYCMUX_TEST_LIVE_RECORDS",
    "MYCMUX_HOOK_CAP",
    "__CMUX_LAUNCHER_DONE",
}

TERMINAL_ENV_GROUPS = (
    "ALWAYS_INTERNAL",
    "RESUME_QUARTET",
    "HANDOFF_QUARTET",
)

# Report intent is created by the backend after frontend persistence has
# already run. Keep the existing persistence and shared-identity guards exact.
BACKEND_CODEX_REPORT_KEYS = {
    "MYCMUX_CODEX_RESTORE_GENERATION", "MYCMUX_CODEX_RESTORE_REASON",
}


def read_repo_text(relative_path: str) -> str:
    return (REPO_ROOT / relative_path).read_text(encoding="utf-8")


def strip_line_comments(text: str) -> str:
    return re.sub(r"//.*$", "", text, flags=re.M)


def assert_nonempty(keys: set[str], source: str) -> None:
    assert keys, f"{source} extraction returned no keys"


def assert_matches_expected(
    keys: set[str], source: str, expected: set[str] = EXPECTED_EPHEMERAL_ENV_KEYS
) -> None:
    unexpected = keys - expected
    stale = expected - keys
    assert not unexpected, (
        f"{source} contains ephemeral env keys that are not in "
        f"EXPECTED_EPHEMERAL_ENV_KEYS. Add them consciously: {sorted(unexpected)}"
    )
    assert not stale, (
        f"EXPECTED_EPHEMERAL_ENV_KEYS contains keys missing from {source}. "
        f"Remove stale entries consciously: {sorted(stale)}"
    )


def extract_lib_remove_var_keys() -> set[str]:
    text = read_repo_text("src-tauri/src/lib.rs")
    match = re.search(
        r"const EPHEMERAL_LAUNCH_ENV_KEYS: &\[&str\] = &\[(?P<body>.*?)\];",
        text,
        re.S,
    )
    assert match is not None, "Missing shared launch environment list"
    assert "for &key in EPHEMERAL_LAUNCH_ENV_KEYS {" in text and "std::env::remove_var(key)" in text
    assert "crate::EPHEMERAL_LAUNCH_ENV_KEYS" in read_repo_text("src-tauri/src/pty/session.rs")
    keys = set(re.findall(r'"([^"]+)"', strip_line_comments(match.group("body"))))
    assert_nonempty(keys, "src-tauri/src/lib.rs")
    return keys


def extract_terminal_group_keys(name: str) -> set[str]:
    text = read_repo_text("src-tauri/src/commands/terminal.rs")
    match = re.search(
        rf"const\s+{re.escape(name)}\s*:\s*&\s*\[\s*&str\s*\]\s*=\s*&\s*"
        r"\[(?P<body>.*?)\]\s*;",
        text,
        re.S,
    )
    assert match is not None, f"Missing terminal.rs {name} const array"
    keys = set(re.findall(r'"([^"]+)"', strip_line_comments(match.group("body"))))
    assert_nonempty(keys, f"src-tauri/src/commands/terminal.rs {name}")
    return keys


def extract_terminal_grouped_keys() -> dict[str, set[str]]:
    return {name: extract_terminal_group_keys(name) for name in TERMINAL_ENV_GROUPS}


def extract_socket_listener_keys() -> set[str]:
    text = read_repo_text("src/components/layout/SocketListener.tsx")
    match = re.search(
        r"const\s+EPHEMERAL_LAUNCH_ENV_KEYS\s*=\s*new\s+Set\s*\(\s*"
        r"\[(?P<body>.*?)\]\s*\)\s*;",
        text,
        re.S,
    )
    assert match is not None, "Missing SocketListener.tsx EPHEMERAL_LAUNCH_ENV_KEYS set"
    keys = set(re.findall(r'"([^"]+)"', strip_line_comments(match.group("body"))))
    assert_nonempty(keys, "src/components/layout/SocketListener.tsx")
    return keys


def test_ephemeral_env_keys_stay_in_sync_across_all_guards() -> None:
    sources = {
        "src-tauri/src/lib.rs startup remove_var": (
            extract_lib_remove_var_keys(),
            EXPECTED_EPHEMERAL_ENV_KEYS,
        ),
        "src-tauri/src/commands/terminal.rs sanitize_launch_env arrays": (
            set().union(*extract_terminal_grouped_keys().values()),
            # These keys are intentional launch input and must reach launcher.sh.
            # Unlike canonical internal paths, terminal.rs must not strip them.
            EXPECTED_EPHEMERAL_ENV_KEYS - {
                "MYCMUX_LAUNCH_TARGET",
                "MYCMUX_LAUNCH_ACCOUNT",
                "MYCMUX_LAUNCH_COMMAND",
                "MYCMUX_LAUNCH_MODEL",
                "MYCMUX_LAUNCH_EFFORT",
                "MYCMUX_LAUNCH_SKILL",
                "MYCMUX_LAUNCH_CODEX_COLLAB",
                "MYCMUX_LAUNCH_COLLAB",
                "MYCMUX_LAUNCH_SUBAGENT_MODELS",
                "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
                "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
                "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
                "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
                "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
                "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
            } - BACKEND_CODEX_REPORT_KEYS,
        ),
        "src/components/layout/SocketListener.tsx persistence filter": (
            extract_socket_listener_keys(),
            # This key is injected only by the backend after frontend state is
            # already fixed, so it cannot be persisted by SocketListener.
            EXPECTED_EPHEMERAL_ENV_KEYS - {"MYCMUX_TEST_PROFILE", "MYCMUX_HOOK_CAP"} - BACKEND_CODEX_REPORT_KEYS,
        ),
    }

    for source, (keys, expected) in sources.items():
        assert_nonempty(keys, source)
        assert_matches_expected(keys, source, expected)

    # The extra backend-only keys need their own launch-entry scrub, before
    # the unmodified claim/identity reader runs. No key silently escapes a guard.
    terminal = read_repo_text("src-tauri/src/commands/terminal.rs")
    create = terminal[terminal.index("fn create_session_blocking("):terminal.index("pub(crate) fn prepare_spawn_command(")]
    assert create.index("codex_restore::sanitize_report_env(&mut env_map);") < create.index("let _launch_claim")
    report = read_repo_text("src-tauri/src/commands/terminal/codex_restore.rs")
    scrub = report[report.index("fn sanitize_report_env("):report.index("\n}", report.index("fn sanitize_report_env("))]
    assert set(re.findall(r'"(MYCMUX_CODEX_RESTORE_[A-Z_]+)"', scrub)) == BACKEND_CODEX_REPORT_KEYS
    assert "env.remove(key)" in scrub
    for key in BACKEND_CODEX_REPORT_KEYS:
        assert f'env_map.insert("{key}"' in create


def test_terminal_ephemeral_env_groups_are_disjoint() -> None:
    groups = extract_terminal_grouped_keys()

    for left_name, left_keys in groups.items():
        for right_name, right_keys in groups.items():
            if left_name >= right_name:
                continue
            overlap = left_keys & right_keys
            assert not overlap, (
                f"terminal.rs {left_name} and {right_name} must stay disjoint. "
                f"Overlap: {sorted(overlap)}"
            )


def test_spawn_inheritance_filter_matches_startup_removal() -> None:
    text = read_repo_text("src/lib/spawnLaunchEnv.ts")
    match = re.search(
        r"EPHEMERAL_LAUNCH_ENV_KEYS\s*=\s*new\s+Set\s*\(\s*\[(?P<body>.*?)\]\s*\)",
        text,
        re.S,
    )
    assert match is not None, "Missing spawn inheritance filter"
    keys = set(re.findall(r'"([^"]+)"', strip_line_comments(match.group("body"))))
    assert_matches_expected(keys, "src/lib/spawnLaunchEnv.ts")
    assert keys == extract_lib_remove_var_keys()
