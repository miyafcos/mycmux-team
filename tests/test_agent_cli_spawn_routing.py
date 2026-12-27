"""Contract: `spawn` defaults to a same-pane tab and splits only on request.

commit 57b4da3 routed the CLI `spawn` subcommand: with the caller's pane
session id (MYCMUX_PANE_SESSION_ID) and no placement options it must become
a `pane.spawn_tab` request anchored to that pane. Only an explicit --split
opens a new pane (`pane.spawn`). Since 2026-08-21 there is no implicit split:
--workspace / --anchor-pane / --direction without --split and a missing env
are errors instead of a silent fallback to a new pane.
"""

from __future__ import annotations

import json
import sys
from pathlib import Path
from typing import Any

import pytest

REPO_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import mycmux_agent_cli as cli  # noqa: E402

PANE_SESSION_ID = "11112222-3333-4444-5555-666677778888"


@pytest.fixture(autouse=True)
def isolate_cli_environment(monkeypatch: pytest.MonkeyPatch) -> None:
    # These are all MYCMUX_* keys read from os.environ by this CLI.
    # Tests needing a caller or runtime directory must set it explicitly.
    for name in ("MYCMUX_PANE_SESSION_ID", "MYCMUX_RUNTIME_DIR", "MYCMUX_COLLAB"):
        monkeypatch.delenv(name, raising=False)


def request_for_spawn(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["spawn", *argv])
    return cli.request_for(namespace)


def request_for_spawn_tab(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(
        ["spawn-tab", "--anchor-session", PANE_SESSION_ID, *argv]
    )
    return cli.request_for(namespace)


def request_for_panes(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["panes", *argv])
    return cli.request_for(namespace)


def request_for_status(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["status", *argv])
    return cli.request_for(namespace)


def request_for_move(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["move", *argv])
    return cli.request_for(namespace)


def request_for_rename(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["rename", *argv])
    return cli.request_for(namespace)


def request_for_send(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["send", *argv])
    return cli.request_for(namespace)


def request_for_activate_tab(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["activate-tab", *argv])
    return cli.request_for(namespace)


def request_for_restore_activation(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["restore-activation", *argv])
    return cli.request_for(namespace)


def request_for_declare_tab(argv: list[str]) -> tuple[str, dict[str, Any]]:
    namespace = cli.build_parser().parse_args(["declare-tab", *argv])
    return cli.request_for(namespace)


def test_panes_keeps_existing_default_route() -> None:
    assert request_for_panes([]) == ("pane.list", {})


def test_status_routes_to_canonical_state_view() -> None:
    assert request_for_status([]) == ("session.state_view", {})
    assert request_for_status(["--session", PANE_SESSION_ID]) == (
        "session.state_view",
        {"session_id": PANE_SESSION_ID},
    )


def canonical_status_entry() -> dict[str, Any]:
    return {
        "session_id": PANE_SESSION_ID,
        "input_revision": 5,
        "view": {
            "session_id": PANE_SESSION_ID,
            "session_epoch": 7,
            "session_revision": 11,
            "lifecycle": "alive",
            "activity": "idle",
            "attention": {"attention_id": None, "kind": "none"},
            "health": "fresh",
        },
        "ui_state": "idle",
    }


def test_status_validation_rejects_missing_duplicate_and_bad_schema() -> None:
    valid = {"sessions": [canonical_status_entry()]}
    assert cli.validate_status_result(valid, PANE_SESSION_ID) == valid
    with pytest.raises(RuntimeError):
        cli.validate_status_result({"sessions": []}, PANE_SESSION_ID)
    with pytest.raises(RuntimeError):
        cli.validate_status_result(
            {"sessions": [valid["sessions"][0], valid["sessions"][0]]},
            PANE_SESSION_ID,
        )
    with pytest.raises(RuntimeError):
        cli.validate_status_result({"sessions": [{"session_id": PANE_SESSION_ID}]}, None)


def test_status_all_accepts_null_input_revision_but_rejects_missing_or_string() -> None:
    live = canonical_status_entry()
    exited = canonical_status_entry()
    exited["session_id"] = "closed-session"
    exited["view"]["session_id"] = "closed-session"
    exited["view"]["lifecycle"] = "exited"
    exited["input_revision"] = None
    result = {"sessions": [live, exited]}
    assert cli.validate_status_result(result, None) == result
    for invalid in ({**exited, "input_revision": "0"}, {key: value for key, value in exited.items() if key != "input_revision"}):
        with pytest.raises(RuntimeError, match="incomplete canonical session state"):
            cli.validate_status_result({"sessions": [live, invalid]}, None)


@pytest.mark.parametrize(
    ("container", "field"),
    [
        ("view", "session_epoch"),
        ("view", "session_revision"),
        ("view", "lifecycle"),
        ("view", "activity"),
        ("view", "attention"),
        ("view", "health"),
        ("entry", "input_revision"),
        ("entry", "ui_state"),
    ],
)
def test_status_validation_rejects_incomplete_canonical_state(
    container: str,
    field: str,
) -> None:
    entry = canonical_status_entry()
    target = entry["view"] if container == "view" else entry
    del target[field]
    with pytest.raises(RuntimeError, match="incomplete canonical session state"):
        cli.validate_status_result({"sessions": [entry]}, PANE_SESSION_ID)


def test_status_validation_rejects_incomplete_attention() -> None:
    entry = canonical_status_entry()
    del entry["view"]["attention"]["attention_id"]
    with pytest.raises(RuntimeError, match="incomplete canonical session state"):
        cli.validate_status_result({"sessions": [entry]}, PANE_SESSION_ID)


def test_send_without_expectations_preserves_existing_args() -> None:
    assert request_for_send(
        ["--session", PANE_SESSION_ID, "--text", "yes", "--enter"]
    ) == (
        "pane.send_text",
        {"sessionId": PANE_SESSION_ID, "text": "yes", "enter": True},
    )


def test_send_expectation_flags_are_additive() -> None:
    assert request_for_send(
        [
            "--session",
            PANE_SESSION_ID,
            "--text",
            "yes",
            "--expect-epoch",
            "7",
            "--expect-attention-id",
            "attention-a",
            "--expect-revision",
            "11",
            "--expect-input-revision",
            "5",
        ]
    ) == (
        "pane.send_text",
        {
            "sessionId": PANE_SESSION_ID,
            "text": "yes",
            "enter": False,
            "expectedSessionEpoch": 7,
            "expectedAttentionId": "attention-a",
            "expectedSessionRevision": 11,
            "expectedInputRevision": 5,
        },
    )


def test_send_key_routes_semantic_key_after_text() -> None:
    assert request_for_send(
        ["--session", PANE_SESSION_ID, "--text", "yes", "--key", "up"]
    ) == (
        "pane.send_text",
        {"sessionId": PANE_SESSION_ID, "text": "yes", "enter": False, "key": "up"},
    )


def test_send_key_can_be_used_without_text() -> None:
    assert request_for_send(["--session", PANE_SESSION_ID, "--key", "enter"]) == (
        "pane.send_text",
        {"sessionId": PANE_SESSION_ID, "text": "", "enter": False, "key": "enter"},
    )


def test_panes_keeps_existing_workspace_route() -> None:
    assert request_for_panes(["--workspace", "workspace-1"]) == (
        "pane.list",
        {"workspaceId": "workspace-1"},
    )


def test_panes_all_routes_to_cross_workspace_command() -> None:
    assert request_for_panes(["--all"]) == ("pane.list_all", {})


def test_panes_rejects_workspace_with_all() -> None:
    with pytest.raises(SystemExit):
        cli.build_parser().parse_args(
            ["panes", "--workspace", "workspace-1", "--all"]
        )


def test_move_routes_session_and_zero_based_position() -> None:
    assert request_for_move(
        ["--session", PANE_SESSION_ID, "--column", "2", "--row", "3"]
    ) == (
        "pane.move",
        {"sessionId": PANE_SESSION_ID, "toColumn": 2, "toRow": 3},
    )


def test_rename_routes_label_and_preserves_empty_reset() -> None:
    assert request_for_rename(
        ["--session", PANE_SESSION_ID, "--label", "人が読める名前"]
    ) == (
        "pane.rename_tab",
        {"sessionId": PANE_SESSION_ID, "label": "人が読める名前", "source": "ai"},
    )
    assert request_for_rename(
        ["--session", PANE_SESSION_ID, "--label", ""]
    ) == (
        "pane.rename_tab",
        {"sessionId": PANE_SESSION_ID, "label": "", "source": "ai"},
    )


def test_activate_tab_routes_session_id() -> None:
    assert request_for_activate_tab(["--session", PANE_SESSION_ID]) == (
        "pane.activate_tab",
        {"sessionId": PANE_SESSION_ID},
    )


def test_declare_tab_defaults_origin_to_agent() -> None:
    assert request_for_declare_tab(
        ["--session", PANE_SESSION_ID, "--label", "Later"]
    ) == (
        "pane.declare_tab",
        {"sessionId": PANE_SESSION_ID, "label": "Later", "origin": "agent"},
    )


def test_declare_tab_rejects_untracked_omp_target() -> None:
    with pytest.raises(SystemExit) as error:
        request_for_declare_tab(
            ["--session", PANE_SESSION_ID, "--label", "Oh My Pi", "--target", "omp"]
        )
    assert error.value.code == 2


@pytest.mark.parametrize("target", ["claude", "codex", "claude-codex", "grok", "agy"])
def test_declare_tab_accepts_every_supported_cli(target: str) -> None:
    _, args = request_for_declare_tab(["--session", PANE_SESSION_ID, "--label", "Later", "--target", target])
    assert args["declaredTarget"] == target


def test_handoff_from_grok_is_refused_with_the_reason() -> None:
    namespace = cli.build_parser().parse_args(
        ["spawn", "--target", "claude", "--handoff-from-session", "old", "--handoff-from-kind", "grok"])
    with pytest.raises(RuntimeError, match="grok conversations cannot be read"):
        cli.add_launch_mode_request_args({}, namespace)


def test_declare_tab_forwards_explicit_human_origin_and_intent() -> None:
    assert request_for_declare_tab(
        [
            "--session",
            PANE_SESSION_ID,
            "--label",
            "Later",
            "--prompt",
            "Inspect",
            "--target",
            "codex",
            "--origin",
            "human",
        ]
    ) == (
        "pane.declare_tab",
        {
            "sessionId": PANE_SESSION_ID,
            "label": "Later",
            "origin": "human",
            "declaredPrompt": "Inspect",
            "declaredTarget": "codex",
        },
    )


def test_restore_activation_routes_token_object_unchanged() -> None:
    token = {
        "previous_session_id": "previous",
        "target_session_id": "target",
        "focus_revision": 7,
        "previous_session_identity": {
            "server_epoch": "server",
            "session_epoch": 11,
            "pane_id": "pane-a",
            "tab_id": "tab-a",
        },
        "target_session_identity": {
            "server_epoch": "server",
            "session_epoch": 12,
            "pane_id": "pane-b",
            "tab_id": "tab-b",
        },
    }
    assert request_for_restore_activation(
        ["--token", json.dumps(token)]
    ) == ("pane.restore_activation", token)


@pytest.mark.parametrize("value", ["[]", '"token"', "not-json"])
def test_restore_activation_rejects_non_object_token(value: str) -> None:
    with pytest.raises(SystemExit):
        cli.build_parser().parse_args(
            ["restore-activation", "--token", value]
        )


@pytest.mark.parametrize("command, extra, method", [
    ("spawn", [], "pane.spawn_tab"),
    ("spawn", ["--split"], "pane.spawn"),
    ("spawn-tab", [], "pane.spawn_tab"),
])
def test_launch_title_uses_the_existing_label_field(
    monkeypatch: pytest.MonkeyPatch, command: str, extra: list[str], method: str,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    args = [command, *extra, "--target", "codex"]
    title = cli.request_for(cli.build_parser().parse_args([*args, "--title", "国語の動画直し"]))
    label = cli.request_for(cli.build_parser().parse_args([*args, "--label", "国語の動画直し"]))
    assert title == label
    assert title[0] == method
    assert title[1]["label"] == "国語の動画直し"


def test_env_and_no_placement_options_routes_to_same_pane_tab(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "codex"])
    assert cmd == "pane.spawn_tab"
    assert args["anchorSessionId"] == PANE_SESSION_ID
    assert args["target"] == "codex"
    assert args["activate"] is False


@pytest.mark.parametrize("command, options", [
    ("spawn", []),
    ("spawn", ["--split"]),
    ("spawn-tab", ["--prompt-file", "child.md"]),
    ("spawn-tab", ["--detach", "--handoff-from-session", PANE_SESSION_ID]),
])
def test_new_claude_inherits_only_the_parent_collaboration_tools(
    monkeypatch: pytest.MonkeyPatch, command: str, options: list[str],
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    namespace = cli.build_parser().parse_args([command, "--target", "claude", *options])
    _, baseline = cli.request_for(namespace)
    monkeypatch.setenv("MYCMUX_COLLAB", "codex,agy")
    monkeypatch.setenv("MYCMUX_COLLAB_CODEX_MODELS", "parent-model")
    monkeypatch.setenv("MYCMUX_COLLAB_CODEX_EFFORT", "high")
    monkeypatch.setenv("MYCMUX_SUBAGENT_MODELS", "sonnet")
    monkeypatch.setenv("MYCMUX_LAUNCH_MODEL", "opus")
    monkeypatch.setenv("MYCMUX_LAUNCH_EFFORT", "max")
    monkeypatch.setenv("MYCMUX_LAUNCH_PROFILE", '{"permissionMode":"plan"}')
    monkeypatch.setenv("MYCMUX_HANDOFF_PROMPT_FILE", "parent.md")
    monkeypatch.setenv("MYCMUX_HANDOFF_PROMPT_TEXT", "parent prompt")

    _, args = cli.request_for(namespace)
    assert args == {**baseline, "collab": "codex,agy"}
    assert cli.required_capabilities(namespace) == ("spawn.claude_launch_profile.v1",)


@pytest.mark.parametrize("route", [
    ["--target", "codex"],
    ["--target", "claude-codex"],
    ["--target", "claude", "--resume-session", PANE_SESSION_ID],
    ["--", "claude"],
])
def test_collaboration_is_not_inherited_outside_new_claude(
    monkeypatch: pytest.MonkeyPatch, route: list[str],
) -> None:
    monkeypatch.setenv("MYCMUX_COLLAB", "codex")
    _, args = request_for_spawn_tab(route)
    assert "collab" not in args


@pytest.mark.parametrize("parent", ["codex,unknown", "codex,codex", "agy,"])
def test_invalid_inherited_collaboration_stops_before_spawn(
    monkeypatch: pytest.MonkeyPatch, parent: str,
) -> None:
    monkeypatch.setenv("MYCMUX_COLLAB", parent)
    with pytest.raises(RuntimeError, match="MYCMUX_COLLAB.*--collab none"):
        request_for_spawn_tab(["--target", "claude"])


@pytest.mark.parametrize("parent, explicit, inherited", [
    ("codex", None, True),
    ("codex", "none", False),
    ("codex", "agy", False),
    ("invalid", "none", False),
    ("none", None, False),
    ("  ", None, False),
])
def test_spawn_reports_inherited_collaboration_only_when_used(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str],
    parent: str, explicit: str | None, inherited: bool,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    monkeypatch.setenv("MYCMUX_COLLAB", parent)

    def respond(cmd: str, args: dict[str, Any]) -> dict[str, Any]:
        if cmd == "system.version":
            return {"capabilities": ["spawn.claude_launch_profile.v1"]}
        assert cmd == "pane.spawn_tab"
        assert args.get("collab") == (parent if inherited else explicit)
        return {"sessionId": "child"}

    monkeypatch.setattr(cli, "send_request", respond)
    options = ["--collab", explicit] if explicit is not None else []
    assert cli.main(["spawn-tab", "--target", "claude", *options]) == 0
    result = json.loads(capsys.readouterr().out)
    assert result["placement"] == "tab"
    if inherited:
        assert result["collabInherited"] is True
        assert result["collab"] == parent
    else:
        assert not result.get("collabInherited")


def test_grok_target_routes_to_same_pane_tab(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "grok"])
    assert cmd == "pane.spawn_tab"
    assert args["target"] == "grok"


def test_activate_flag_requests_same_pane_tab_activation_without_foreground_switch(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "codex", "--activate"])
    assert cmd == "pane.spawn_tab"
    assert args["activate"] is True


def test_split_flag_forces_split_pane(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "claude", "--split"])
    assert cmd == "pane.spawn"
    assert args["activate"] is False


def test_split_activate_requests_activation_without_foreground_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "claude", "--split", "--activate"])
    assert cmd == "pane.spawn"
    assert args["activate"] is True


def test_split_reports_the_caller_pane_so_it_lands_next_to_the_caller(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Without this the frontend falls back to the operator's active workspace,
    so an agent in a background workspace splits the pane they are working in."""
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    _, args = request_for_spawn(["--target", "claude", "--split"])
    assert args["anchorSessionId"] == PANE_SESSION_ID


def test_split_from_outside_a_pane_omits_the_caller_pane(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MYCMUX_PANE_SESSION_ID", raising=False)
    _, args = request_for_spawn(["--target", "claude", "--split"])
    assert "anchorSessionId" not in args


def test_split_no_activate_remains_supported(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(
        ["--target", "claude", "--split", "--no-activate"]
    )
    assert cmd == "pane.spawn"
    assert args["activate"] is False


def test_direction_with_split_routes_split_pane(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "claude", "--split", "--direction", "down"])
    assert cmd == "pane.spawn"
    assert args["direction"] == "down"


def test_anchor_pane_with_split_routes_split_pane(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    cmd, args = request_for_spawn(["--target", "claude", "--split", "--anchor-pane", "pane-42"])
    assert cmd == "pane.spawn"
    assert args["anchorPaneId"] == "pane-42"


@pytest.mark.parametrize(
    "placement",
    [["--workspace", "ws-1"], ["--anchor-pane", "pane-42"], ["--direction", "down"]],
)
def test_placement_option_without_split_is_an_error(
    monkeypatch: pytest.MonkeyPatch, placement: list[str]
) -> None:
    """No implicit split: placement options must be paired with --split."""
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    with pytest.raises(RuntimeError, match="--split"):
        request_for_spawn(["--target", "claude", *placement])


def test_missing_env_is_an_error_not_a_split_fallback(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MYCMUX_PANE_SESSION_ID", raising=False)
    with pytest.raises(RuntimeError, match="MYCMUX_PANE_SESSION_ID"):
        request_for_spawn(["--target", "claude"])


def test_spawn_tab_detach_routes_split_pane_with_warning(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], tmp_path: Path
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    namespace = cli.build_parser().parse_args(
        ["spawn-tab", "--target", "claude", "--detach", "--prompt", "x"]
    )
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path))
    cmd, _ = cli.request_for(namespace)
    assert cmd == "pane.spawn"
    assert "NEW PANE" in capsys.readouterr().err


def test_prompt_writes_prompt_file_and_records_from_session(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    monkeypatch.setenv("MYCMUX_RUNTIME_DIR", str(tmp_path))
    cmd, args = request_for_spawn(["--target", "claude", "--prompt", "続きを頼む"])
    assert cmd == "pane.spawn_tab"
    prompt_file = Path(args["promptFile"])
    assert prompt_file.parent == (tmp_path / "agent-prompts").resolve()
    assert prompt_file.read_text(encoding="utf-8") == "続きを頼む"
    assert args["fromSessionId"] == PANE_SESSION_ID


def test_spawn_tab_defaults_to_background() -> None:
    cmd, args = request_for_spawn_tab(["--target", "codex"])
    assert cmd == "pane.spawn_tab"
    assert args["activate"] is False


def test_spawn_tab_activate_flag_requests_activation_without_foreground_switch() -> None:
    cmd, args = request_for_spawn_tab(["--activate", "--", "cmd.exe", "/c", "echo ok"])
    assert cmd == "pane.spawn_tab"
    assert args["commandArgv"] == ["cmd.exe", "/c", "echo ok"]
    assert args["activate"] is True


@pytest.mark.parametrize(("options", "socket_command"), [
    ([], "pane.spawn_tab"),
    (["--detach"], "pane.spawn"),
])
def test_raw_codex_argv_reaches_the_native_launch_path(
    monkeypatch: pytest.MonkeyPatch, options: list[str], socket_command: str,
) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    command_argv = ["codex", "resume", PANE_SESSION_ID]
    namespace = cli.build_parser().parse_args(["spawn-tab", *options, "--", *command_argv])

    command, args = cli.request_for(namespace)

    assert command == socket_command
    assert args["commandArgv"] == command_argv


def test_spawn_tab_no_activate_remains_supported() -> None:
    cmd, args = request_for_spawn_tab(["--no-activate", "--target", "claude"])
    assert cmd == "pane.spawn_tab"
    assert args["activate"] is False


def test_spawn_tab_detach_routes_to_a_new_pane(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MYCMUX_PANE_SESSION_ID", PANE_SESSION_ID)
    namespace = cli.build_parser().parse_args(["spawn-tab", "--detach", "--target", "codex"])
    cmd, args = cli.request_for(namespace)
    assert cmd == "pane.spawn"
    assert args["anchorSessionId"] == PANE_SESSION_ID
    assert args["target"] == "codex"


def test_spawn_tab_detach_rejects_explicit_anchor() -> None:
    namespace = cli.build_parser().parse_args([
        "spawn-tab", "--detach", "--anchor-session", PANE_SESSION_ID, "--target", "codex",
    ])
    with pytest.raises(RuntimeError, match="cannot be used with --anchor-session"):
        cli.request_for(namespace)


@pytest.mark.parametrize(("value", "expected"), [
    ("null", None), ("none", None), ("NULL", None), ("None", None),
    ("attention-a", "attention-a"), ("none-id", "none-id"),
])
def test_attention_null_is_present_in_serialized_send_request(value, expected):
    cmd, args = request_for_send([
        "--session", PANE_SESSION_ID, "--text", "hello",
        "--expect-epoch", "7", "--expect-attention-id", value,
        "--expect-revision", "11", "--expect-input-revision", "5",
    ])
    wire_args = json.loads(json.dumps(args))
    assert cmd == "pane.send_text"
    assert "expectedAttentionId" in wire_args
    assert wire_args["expectedAttentionId"] == expected
    assert wire_args["expectedSessionEpoch"] == 7
    assert wire_args["expectedSessionRevision"] == 11
    assert wire_args["expectedInputRevision"] == 5


def test_spawn_tab_operator_marks_the_request_as_a_human_tap() -> None:
    cmd, args = request_for_spawn_tab(["--target", "claude", "--activate", "--operator"])
    assert cmd == "pane.spawn_tab"
    assert args["activate"] is True
    assert args["operator"] is True


def test_spawn_tab_omits_operator_unless_asked() -> None:
    _, args = request_for_spawn_tab(["--target", "claude", "--activate"])
    assert "operator" not in args


def test_spawn_tab_operator_requires_activate() -> None:
    with pytest.raises(RuntimeError, match="requires --activate"):
        request_for_spawn_tab(["--target", "claude", "--operator"])


def test_spawn_tab_operator_rejects_detach() -> None:
    namespace = cli.build_parser().parse_args([
        "spawn-tab", "--detach", "--target", "codex", "--activate", "--operator",
    ])
    with pytest.raises(RuntimeError, match="cannot be used with --detach"):
        cli.request_for(namespace)
