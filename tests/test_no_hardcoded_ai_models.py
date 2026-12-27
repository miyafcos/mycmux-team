from pathlib import Path
import re

import pytest


ROOT = Path(__file__).resolve().parents[1]
RUST_ROOT = ROOT / "src-tauri" / "src"
MODEL_IDS = (
    "gpt-6.2-sol",
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.1-sol",
    "gpt-6-sol",
    "gpt-6-luna",
    "claude-fable-5-2",
    "claude-fable-5-1",
    "claude-haiku-5-5",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "gpt-6-astra",
    "claude-haiku-4-5-20251001",
    "claude-sonnet-5",
    "claude-opus-5",
    "claude-fable-5",
    "gpt-5.6-luna",
    "gpt-5.6-terra",
    "gpt-5.6-sol",
)


def allowed_model_path(path: Path) -> bool:
    relative = path.relative_to(RUST_ROOT).as_posix()
    return relative in {"ai/mod.rs", "ai/tests.rs", "ailog/price.rs", "claude_launch/tests.rs"} or relative.startswith("ailog/tests/")


def test_ai_models_are_centralized() -> None:
    catalog = (ROOT / "src/lib/aiModels.ts").read_text(encoding="utf-8")
    assert set(re.findall(r'\{ id: "([^"]+)", note:', catalog)) == set(MODEL_IDS)
    for path in RUST_ROOT.rglob("*.rs"):
        source = path.read_text(encoding="utf-8")
        if path.relative_to(RUST_ROOT).as_posix() == "livebrief/telemetry.rs":
            # Its tests name real models to check the context limits; the code before them may not.
            source, tests = source.split("#[cfg(test)]\nmod tests {", 1)
            assert tests
        for model in MODEL_IDS:
            if model in source:
                assert allowed_model_path(path), f"{path}: hardcoded model {model}"


def test_ai_command_building_is_centralized() -> None:
    for path in RUST_ROOT.rglob("*.rs"):
        source = path.read_text(encoding="utf-8")
        relative = path.relative_to(RUST_ROOT).as_posix()
        is_ai_module = relative.startswith("ai/")
        for token in ('"--model"', "codex_program", '"codex.cmd"', 'prepare_spawn_command("claude"'):
            # PTY launch/restore forwards the user's saved model; it does not
            # select a model for the application's internal AI calls.
            is_saved_pty_model = relative == "commands/terminal.rs" and token == '"--model"'
            # Hook attribution parses provider argv and skips option values;
            # it does not construct an AI command or select a model.
            # The same goes for the state of a CLI without a record, which asks whether its
            # argv held a text to work on, and for a saved fork, which asks what it copied.
            is_provider_argv_parse = relative in {
                "agent_state/hook_source.rs", "session_state/cli_status.rs",
                "session_state/cli_status_tests.rs",
            } and token == '"--model"' or relative == "pty/monitor/detection.rs" and token in {'"--model"', '"codex.cmd"'}
            # Like hook attribution, exact restore parses provider argv and
            # skips option values (also covered by its parser test vectors).
            # This parser does not construct an AI command or select a model. Limit
            # this exception to this file and this single option token.
            is_codex_restore_argv_parse = relative == "commands/terminal/codex_restore.rs" and token == '"--model"'
            # The conversation view starts the user's own Claude Code with the model
            # the user picked for that conversation; the rest are its tests.
            is_conversation_view = relative in {"agent_wire/claude_child.rs", "agent_wire/claude_loopback.rs",
                                                "agent_wire/claude_tests.rs"} and token == '"--model"'
            # Account registration runs `claude setup-token` in a background PTY. It
            # reuses the shared Windows executable resolver and passes no model, so it
            # is not an internal AI call. Limit this exception to this file and this token.
            is_setup_token_launch = relative == "cli_accounts/setup_token.rs" and token == 'prepare_spawn_command("claude"'
            # A fork's tests name the program whose arguments they read; nothing is started.
            is_fork_argv_test = (relative == "commands/workspace.rs" and token == '"codex.cmd"'
                                 and token not in source.split("#[cfg(test)]\nmod ", 1)[0])
            # The daily summary's tests read back the arguments the shared builder made.
            is_summary_test = (relative == "ailog/summarize.rs" and token == '"--model"'
                               and token not in source.split("#[cfg(test)]\nmod tests {", 1)[0])
            if is_setup_token_launch:
                assert source.count(token) <= 1, f"{path}: multiple setup-token command entry points"
            assert token not in source or is_ai_module or is_saved_pty_model or is_provider_argv_parse or is_codex_restore_argv_parse or is_conversation_view or is_setup_token_launch or is_summary_test or is_fork_argv_test, f"{path}: centralized AI command token {token}"


def sql_model_literals(source: str) -> list[str]:
    allowed_identity_literals = {"claude-codex", "claude-uuid:*", "claude-exec:*"}
    return [value for value in re.findall(r"'((?:gpt-|claude-)[^'\r\n]*)'", source)
            if value not in allowed_identity_literals]


def test_sql_model_literals_are_forbidden() -> None:
    for path in RUST_ROOT.rglob("*.rs"):
        source = path.read_text(encoding="utf-8")
        if allowed_model_path(path):
            continue
        assert not sql_model_literals(source), f"{path}: SQL model literal"


@pytest.mark.parametrize("model", MODEL_IDS)
def test_sql_model_detector_still_rejects_models(model: str) -> None:
    assert sql_model_literals(f"WHERE model='{model}'") == [model]


def test_sql_model_detector_distinguishes_exact_usage_identity_literals() -> None:
    assert not sql_model_literals("kind='claude-codex' AND execution_key GLOB 'claude-exec:*'")
    assert sql_model_literals("model='claude-unknown' OR model='gpt-future'") == ["claude-unknown", "gpt-future"]
