"""Check the trial reaches its public entrances without replacing the legacy ones."""

from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parents[1]
COMMANDS = {
    "agent_wire_" + verb
    for verb in ("status", "set_enabled", "start", "send", "steer", "interrupt",
                 "answer", "close", "history")
}


def source(path):
    return (ROOT / path).read_text(encoding="utf-8")


def test_app_dispatch_appends_only_nine_commands_to_the_legacy_guard():
    lib = source("src-tauri/src/lib.rs")
    table = lib.split("app_commands![", 1)[1].split("];", 1)[0]
    paths = re.findall(r"(?:\w+::)+\w+(?=,)", table)
    launch_commands = {
        "commands::crsm::claude_launch_profile",
        "commands::online::inspect_savepoint_launch_profile",
        "commands::window::settings_writer_window",
    }
    reload_commands = {"commands::window_registry::reload_drafts_put", "commands::window_registry::reload_drafts_load"}
    dashboard_commands = {
        "commands::dashboard_attachment::save_dashboard_attachment",
        "commands::grouping_parents::read_grouping_spawn_parents",
        "livebrief::archive_commands::read_transcript_history_image",
    }
    assert launch_commands | reload_commands | dashboard_commands <= set(paths[:-9])
    assert len(paths) == 331 + len(launch_commands) + len(reload_commands) + len(dashboard_commands)
    assert {path.rsplit("::", 1)[1] for path in paths[-9:]} == COMMANDS
    handler = source("src-tauri/src/app_commands.rs")
    assert "ipc_caller::guard_app_handler(" in handler
    assert handler.count("tauri::generate_handler!") == 1


def test_app_permissions_are_local_and_complete_only_for_the_nine_commands():
    capabilities = json.loads(source("src-tauri/gen/schemas/capabilities.json"))
    acl = json.loads(source("src-tauri/gen/schemas/acl-manifests.json"))["__app-acl__"]
    assert capabilities["default"]["webviews"] == ["main", "mycmux-w*"]
    assert len(capabilities["web-pane"]["permissions"]) == 4
    assert "app-local" in capabilities["default"]["permissions"]
    for name in COMMANDS:
        for mode in ("allow", "deny"):
            identifier = f"{mode}-{name.replace('_', '-')}"
            assert acl["permissions"][identifier]["commands"][mode] == [name]
            for target in ("desktop", "windows", "macOS", "linux"):
                schema = source(f"src-tauri/gen/schemas/{target}-schema.json")
                assert f'"const": "{identifier}"' in schema
        assert f"allow-{name.replace('_', '-')}" in acl["permission_sets"]["app-local"]["permissions"]


def test_secondary_startup_returns_before_the_one_trial_read():
    lib = source("src-tauri/src/lib.rs")
    startup = lib.split("pub fn run()", 1)[1]
    flag = "agent_wire::Trial::read_at_startup("
    assert startup.count(flag) == 1
    assert startup.index("open_with::forward_to_running_instance") < startup.index(flag)
    # Retention behavior is exercised with the product startup path by the Rust test.
    assert startup.index("open_with::forward_to_running_instance") < startup.index("startup_with_cutoff(")
    assert startup.index(flag) < startup.index("tauri::Builder::default()")


def test_lifecycle_guards_reach_update_switch_and_native_quit():
    update = source("src-tauri/src/commands/update.rs")
    switch = source("src-tauri/src/commands/cli_accounts.rs")
    quit_source = source("src-tauri/src/commands/quit.rs")
    assert "agent_wire::install_update" in update
    assert "agent_wire::reserve_codex_switch" in switch
    begin = quit_source.split("pub fn begin_quit(", 1)[1]
    assert begin.index("agent_wire::reserve_native_quit") < begin.index("state.start()")


def test_all_window_close_prompts_start_the_same_trial_preparation():
    for path in ("SocketListener", "DetachedPaneShell", "NativePaneShell"):
        body = source(f"src/components/layout/{path}.tsx")
        assert "prepareTrialWindowClose(" in body
        assert "closeWindowWorkspacesAndDestroy(" in body


def test_workspace_close_splits_before_the_first_dynamic_import():
    source_text = source("src/lib/workspaceClose.ts")
    assert source_text.index("agentWireTrialBoot()") < source_text.index("await Promise.all(")


def test_pane_close_splits_before_the_first_legacy_reservation():
    source_text = source("src/lib/paneCloseOperation.ts").split("export async function closePaneOperation(", 1)[1]
    assert source_text.index("agentWireTrialBoot()") < source_text.index("operations.get(")


def test_c2bf_probe_uses_the_product_process_registration_and_event_handler():
    lib = source("src-tauri/src/lib.rs")
    probe = source("src-tauri/src/agent_wire_probe.rs")
    assert "agent_wire::register_process_plugin(" in lib
    assert "agent_wire::register_process_plugin(" in probe
    assert "commands::window::handle_app_run_event(" in probe


def test_c2bf_shared_stop_proof_is_exercised_through_the_process_delegate():
    lifecycle = source("src-tauri/src/agent_wire/lifecycle.rs")
    tests = source("src-tauri/src/agent_wire/lifecycle_tests.rs")
    assert "delegate_process(" in lifecycle.split("fn extend_api(", 1)[1]
    case = tests.split("async fn c2b_acceptance_shared_stop_releases_only_after_confirmation_and_group_proof()", 1)[1]
    case = case.split("#[tokio::test]", 1)[0]
    assert "delegate_process(" in case
    assert 'source.calls.push("delegate")' not in case


def test_c2bf_recovery_restart_propagates_the_recorded_child_reason():
    lifecycle = source("src-tauri/src/agent_wire/lifecycle.rs")
    dashboard = source("src/components/dashboard/GroupingStatusBar.tsx")
    gate = lifecycle.split("fn extend_api(", 1)[1]
    assert "reserve_process_command(" in gate
    assert "trialStopUnconfirmedMessage" in dashboard and "relaunch().catch(" in dashboard
