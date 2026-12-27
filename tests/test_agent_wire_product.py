"""Check the trial reaches its public entrances without replacing the legacy ones."""

from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parents[1]
COMMANDS = {
    "agent_wire_" + verb
    for verb in ("status", "set_enabled", "start", "send", "steer", "interrupt",
                 "answer", "close", "history", "set_agent_enabled")
}


def source(path):
    return (ROOT / path).read_text(encoding="utf-8")


def test_app_dispatch_appends_only_ten_commands_to_the_legacy_guard():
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
    pocket_commands = ["pocket_server::get_pocket_setup", "pocket_server::set_pocket_enabled"]
    model_commands = {"commands::agy_models::agy_model_choices"}
    # What 0.91.5 adds. A new command is named here on purpose, never only counted.
    new_commands = {
        "commands::agent_dormancy::get_agent_dormancy_work",
        "commands::terminal::is_session_cmd",
        "commands::window::live_window_labels",
        "commands::window::window_input_composition",
        "commands::cli_accounts::check_gemini_login",
        "agent_titles::name_material::tab_name_materials",
        "agent_titles::name_material::tab_name_note_passed",
        "agent_titles::name_store::tab_names_load",
        "agent_titles::name_store::tab_names_save",
        "ai::shared_settings::set_shared_settings",
        "closed_tabs::closed_tabs_add",
        "closed_tabs::closed_tabs_list",
        "closed_tabs::closed_tabs_take",
        "commands::ailog::ailog_reprice_now",
        "commands::artifact::clicked_file_exists",
        "commands::crsm::crsm_check_grok_resume",
        "commands::fs::is_local_document_path",
        "commands::fs::local_file_times",
        "commands::fs::local_link_drives",
        "commands::quit::quit_last_trial_window",
        "commands::seat::seat_dismiss",
        "commands::seat::seat_opened",
        "commands::seat::seat_set_done",
        "commands::seat::seat_set_tabs",
        "commands::seat::seat_shown",
        "commands::shell::ensure_agent_service_path",
        "db::storage::note_layout_close",
        "db::storage::list_layout_backups",
        "db::storage::read_layout_backup",
        "db::storage::answer_layout_offer",
        "db::storage::layout_restore_turn",
        "commands::workspace::check_layout_conversation",
        "human_sent::human_sent_forget",
        "human_sent::human_sent_note",
        "human_sent::human_sent_snapshot",
        "watchdog::reload_current_window",
        "watchdog::resume_terminal_reconnects",
        "watchdog::get_awake_ms",
        "resume_state::resume_action",
        "resume_state::resume_sessions",
        "session_list::open_check::session_open_check",
    }
    assert paths[-12:-10] == pocket_commands
    assert launch_commands | reload_commands | dashboard_commands | model_commands | new_commands <= set(paths[:-12])
    assert len(paths) == (332 + len(launch_commands) + len(reload_commands) + len(dashboard_commands)
                          + len(pocket_commands) + len(model_commands) + len(new_commands))
    assert {path.rsplit("::", 1)[1] for path in paths[-10:]} == COMMANDS
    assert paths[-1].rsplit("::", 1)[1] == "agent_wire_set_agent_enabled"
    handler = source("src-tauri/src/app_commands.rs")
    assert "ipc_caller::guard_app_handler(" in handler
    assert handler.count("tauri::generate_handler!") == 1


def test_app_permissions_are_local_and_complete_only_for_the_ten_commands():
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
    # C3g: every agent's switch is reserved (was agent_wire::reserve_codex_switch, Codex only).
    inner = switch.split("async fn switch_cli_account_inner", 1)[1].split("\n}\n", 1)[0]
    assert inner.count("agent_wire::reserve_account_switch(&app, provider)") == 2
    gemini = switch.split("pub async fn switch_gemini_account(", 1)[1].split("\n}\n", 1)[0]
    assert gemini.index("gemini_refused_in_test_profile()?") < gemini.index("agent_wire::reserve_gemini_switch(&app)")
    assert gemini.index("agent_wire::reserve_gemini_switch(&app)") < gemini.index("cli_accounts::gemini::switch(")
    assert "SwitchOutcome::of_gemini(&result)" in gemini
    # Review F-13 (5): that outcome is the one Gemini's switch is finished with.
    assert "trial_switch.finish_switch_as(result, outcome, |agent, uncertain|" in gemini
    # Each path identifies the agent and distinguishes an unknown result without sending account details.
    notice = 'serde_json::json!({ "accountChanged": { "agent": agent, "uncertain": uncertain } })'
    assert switch.count(notice) == 3 and '"accountChanged": true' not in switch
    begin = quit_source.split("pub fn begin_quit(", 1)[1]
    # Reserve this attempt before dispatch. A repeated menu action must not start another stop.
    assert begin.index("state.start()") < begin.index("std::thread::spawn") < begin.index("agent_wire::reserve_native_quit")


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
    # C3g (DESIGN-C3 §3.2): the held restart names the agent whose child did not stop. Review F-04: every
    # hold of the conversation view is told in words (was isTrialStopUnconfirmed, the stop refusals only).
    assert "if (trialHoldMessage(code)) setRestartHeld(code);" in dashboard and "relaunch().catch(" in dashboard
    assert "trialHoldMessage(restartHeld)" in dashboard


def test_quit_dialog_words_are_the_screen_words():
    # Review F-04: quitting's native dialog says what the screen says for the same hold.
    rust = source("src-tauri/src/agent_wire/lifecycle.rs").split("pub(super) fn blocked_message", 1)[1].split("\n}\n", 1)[0]
    screen = source("src/lib/agentWireLifecycle.ts")
    pairs = re.findall(r'"(trial_[a-z_]+)" =>\s*"([^"]+)"', rust)
    # A failed replacement can be retried without restarting the app.
    assert len(pairs) == 12, pairs
    for code, text in pairs:
        for agent in ("Codex", "Gemini", "Grok", "Claude", "claude-codex"):
            if code.startswith("trial_account_switching_") and text.startswith(agent + " "):
                assert code.endswith(agent.lower())
                text = "${TRIAL_ACCOUNT_SWITCHING[key]}" + text[len(agent):]
        assert text in screen, (code, text)
    # The name on screen is the kind's own, claude-codex's with its hyphen.
    same = lambda kind, name: kind.lower() == name.lower().replace("-", "")
    stops = re.findall(r'Some\(AgentKind::(\w+)\) => return "([\w-]+) の会話が止まった([^"]+)"', rust)
    assert len(stops) == 5 and all(same(kind, name) for kind, name, _ in stops), stops
    assert all("${agent} の会話が止まった" + rest in screen for _, _, rest in stops)
    # C3g review SA2-07: the stops that wait for a turn, an answer or an opening, one per agent.
    waits = re.findall(r'Some\(AgentKind::(\w+)\) =>\s*return "([\w-]+) の会話が応答中([^"]+)"', rust)
    assert len(waits) == 5 and all(same(kind, name) for kind, name, _ in waits), waits
    assert all("${agent} の会話が応答中" + rest in screen for _, _, rest in waits)


# Raw strings (r, br) end with the same number of hashes. A plain byte
# string (b) follows the normal quoted-string escape rules.
RUST_STRING_PREFIX = re.compile(r'(?<!\w)(?:b?r(#{0,255})"|b")')


def _matching_brace(text, start, opening="{", closing="}"):
    """The index of the brace closing the one at `start` (a parenthesis when `opening` is one), outside
    comments, strings and chars."""
    depth, i = 0, start
    while i < len(text):
        c = text[i]
        if text.startswith("//", i):
            i = text.find("\n", i)
            if i < 0:
                break
            continue
        if text.startswith("/*", i):
            i = text.index("*/", i) + 2
            continue
        literal = RUST_STRING_PREFIX.match(text, i) if c in "br" else None
        if literal and literal[1] is not None:
            end = '"' + literal[1]
            i = text.index(end, literal.end()) + len(end)
            continue
        if literal or c == '"':
            i = literal.end() if literal else i + 1
            while text[i] != '"':
                i += 2 if text[i] == "\\" else 1
            i += 1
            continue
        if c == "'":
            if text[i + 1] == "\\":
                i = text.index("'", i + 2) + 1
                continue
            if i + 2 < len(text) and text[i + 2] == "'":
                i += 3
                continue
        if c == opening:
            depth += 1
        elif c == closing:
            depth -= 1
            if depth == 0:
                return i
        i += 1
    raise AssertionError("unbalanced braces")


def test_c3g_matching_brace_keeps_product_code_after_rust_byte_strings():
    product = "fn product() { launch(); }"
    for literal in (r'br#"{"key":{"#', r'br##"prefix"# }"##', r'b"\"}\\"', r'r#"{"text":{"#'):
        module = "#[cfg(test)] mod tests { let data = " + literal + "; }"
        assert _without_test_modules(module + product) == product
    call = r'build(br#"value")"#, b"\"(")'
    assert _matching_brace(call, call.index("("), "(", ")") == len(call) - 1


def _without_test_modules(text):
    """`text` without its `#[cfg(test)]` modules."""
    head = re.compile(r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{")
    kept, i = [], 0
    while (found := head.search(text, i)) is not None:
        kept.append(text[i:found.start()])
        i = _matching_brace(text, found.end() - 1) + 1
    kept.append(text[i:])
    return "".join(kept)


TEST_MODULE_DECLARATION = re.compile(r"#\[cfg\(test\)\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?mod\s+(\w+)\s*;")


INCLUDED = re.compile(r'\binclude!\("([^"]+\.rs)"\)')


def files_of_test_modules(folder):
    """The files below `folder` (by path from it) that `#[cfg(test)] mod name;` declarations name, and
    everything below the folder of such a module. A declaration puts `name.rs` or `name/mod.rs` in the
    folder of the file that declares it (in `file/` when that file is not a `mod.rs`); the end of a
    file's name says nothing (review SA2-12: it left out a product file of another folder)."""
    files = {path.relative_to(folder) for path in folder.rglob("*.rs")}
    declared, below = set(), set()
    for path in sorted(files):
        children = path.parent if path.name == "mod.rs" else path.parent / path.stem
        text = (folder / path).read_text(encoding="utf-8")
        for name in TEST_MODULE_DECLARATION.findall(text):
            declared |= {children / f"{name}.rs", children / name / "mod.rs"}
            below.add(children / name)
        # A file that only a test module includes is test code too.
        for name in set(INCLUDED.findall(text)) - set(INCLUDED.findall(_without_test_modules(text))):
            declared.add(path.parent / name)
    return {path.as_posix() for path in files if path in declared or any(parent in below for parent in path.parents)}


def product_sources(folder):
    """relative path -> source without its test modules, for each file below `folder` that no declaration
    of a test-only module names (review SA2-12)."""
    excluded = files_of_test_modules(folder)
    return {relative: _without_test_modules(path.read_text(encoding="utf-8")) for path in sorted(folder.rglob("*.rs"))
            if (relative := path.relative_to(folder).as_posix()) not in excluded}


COMMAND_RETURN = r"\bfn\s+(\w+)[^{;]*?->[^{;]*?\b(?:Command|CommandBuilder)\b"


def outside_launchers(source_folder, folder):
    """The names of the functions below `source_folder`, outside `folder`, that return a command: a way to
    start a child that is not a `Command::new` written in the folder (review SA2-13)."""
    names = set()
    for path in source_folder.rglob("*.rs"):
        if folder not in path.parents:
            names |= {match.group(1) for match in re.finditer(COMMAND_RETURN, path.read_text(encoding="utf-8"))}
    return frozenset(names)


def launch_sites(product, outside=frozenset()):
    """What starts a child in `product` (review SA2-13): each `Command::new` / `CommandBuilder::new`
    (written over lines, or by a type alias or a renamed import of either), the names that stand for them,
    and the functions outside the folder that return a command and that `product` names by their path."""
    names, renamed = ["Command", "CommandBuilder"], []
    while True:
        known = "|".join(names)
        found = [match.group(1) for match in re.finditer(rf"\b(?:{known})\s+as\s+(\w+)", product)]
        found += [match.group(1) for match in re.finditer(
            rf"\btype\s+(\w+)\s*(?:<[^>]*>)?\s*=\s*(?:\w+\s*::\s*)*(?:{known})\s*;", product)]
        added = [name for name in dict.fromkeys(found) if name not in names and name != "_"]
        if not added:
            break
        names += added
        renamed += added
    helpers = sorted(name for name in outside
                     if re.search(rf"\bcrate\s*::\s*(?!agent_wire\b)(?:\w+\s*::\s*)*{name}\b", product)
                     or re.search(rf"\buse\s+crate\s*::\s*(?!agent_wire\b)[^;]*\b{name}\b", product))
    return {"new": len(re.findall(rf"\b(?:{'|'.join(names)})\s*::\s*new\s*\(", product)),
            "renamed": renamed, "helpers": helpers}


CODEX_METHOD = re.compile(r'"((?:thread|turn|item|account|serverRequest)/[A-Za-z/]*|initialize|initialized|0\.177\.4)"')


def codex_names(product):
    """The Codex method names and version written in `product`: a literal continued over lines is read
    as one, and the first piece of a name ("turn/") counts (review SA2-13)."""
    return CODEX_METHOD.findall(re.sub(r"\\\r?\n\s*", "", product))


ENV_METHOD = r"(?:env|envs|env_clear|env_remove)"


def command_builders(sources):
    """module -> names of its functions that return a command, in the product sources of the folder."""
    builders = {}
    for relative, product in sources.items():
        path = Path(relative)
        module = path.parent.name if path.stem == "mod" else path.stem
        for match in re.finditer(COMMAND_RETURN, product):
            builders.setdefault(module, set()).add(match.group(1))
    return builders


def env_after_assembly(sources):
    """Where a name is set or removed on a command that `child_command::command` built (review SA2-11): on
    what it returned in the same statement, on a variable that holds it or what a function of the folder
    that returns it gave, and on any command a function is given. The builder and what it prepares
    with (`child_command.rs`, `child_env.rs`) are where the environment is made, and not checked."""
    builders = command_builders(sources)
    found = set()
    for relative, product in sources.items():
        path = Path(relative)
        if path.name in ("child_command.rs", "child_env.rs"):
            continue
        calls = [(r"\bchild_command\s*::\s*command\s*\(", "child_command::command")]
        for module, names in builders.items():
            for name in names:
                calls.append((rf"\b{module}\s*::\s*{name}\s*\(", f"{module}::{name}"))
                if module == path.stem:
                    calls.append((rf"(?<![\w:.]){name}\s*\(", name))
        for pattern, shown in calls:
            for match in re.finditer(pattern, product):
                if re.search(r"\bfn\s+$", product[:match.start()]):
                    continue
                close = _matching_brace(product, match.end() - 1, "(", ")")
                end = product.find(";", close)
                chained = re.search(rf"\.\s*({ENV_METHOD})\s*\(", product[close:end if end >= 0 else len(product)])
                if chained:
                    found.add(f"{relative}: {shown}(...).{chained.group(1)}")
                start = max(product.rfind(mark, 0, match.start()) for mark in ";{}") + 1
                held = re.search(r"\blet\s+(?:mut\s+)?(\w+)\s*(?::[^=;]*)?=\s*[^;]*$", product[start:match.start()])
                if held:
                    found |= {f"{relative}: {held.group(1)}.{later}" for later in re.findall(
                        rf"\b{held.group(1)}\s*\.\s*({ENV_METHOD})\s*\(", product[close:])}
        for given in re.findall(r"\b(\w+)\s*:\s*(?:&\s*(?:mut\s+)?)?(?:\w+\s*::\s*)*(?:Command|CommandBuilder)\b", product):
            found |= {f"{relative}: {given}.{later}" for later in re.findall(rf"\b{given}\s*\.\s*({ENV_METHOD})\s*\(", product)}
    return sorted(found)


def write_tree(root, files):
    for relative, text in files.items():
        (root / relative).parent.mkdir(parents=True, exist_ok=True)
        (root / relative).write_text(text, encoding="utf-8", newline="\n")


def test_c3g_every_child_of_the_conversation_view_is_started_through_child_command():
    # DESIGN-C3 §3.4 (C3g step 3): a port that built its own command could give its child an API key
    # or mycmux's own variables. Test modules and test-only files may start what they need.
    folder = ROOT / "src-tauri/src/agent_wire"
    # Review SA2-12: the files left out are the ones a declaration names, by their paths (was by the end of
    # the name, which left out a product file of another folder with the same end).
    assert {"account_tests.rs", "lifecycle_tests.rs", "earlier_children_tests.rs"} <= files_of_test_modules(folder)
    # Review SA-09: every file below the folder (a port in a folder of its own included), the builder of
    # the pseudo terminal's commands, and an import under another name (each was not seen).
    # Review SA2-13: a start written over lines, under a type alias or through a function of the crate
    # outside the folder that returns a command is counted the same.
    sources = product_sources(folder)
    outside = outside_launchers(ROOT / "src-tauri/src", folder)
    assert len(outside) >= 3, outside
    starts = {}
    for relative, product in sources.items():
        sites = launch_sites(product, outside)
        assert not sites["renamed"] and not sites["helpers"], (relative, sites)
        if sites["new"]:
            starts[relative] = sites["new"]
    assert len(sources) >= 35, len(sources)
    # connection.rs reads the PATH a pseudo terminal's command would get on Windows; it starts nothing.
    assert starts == {"child_command.rs": 1, "connection.rs": 1}, starts
    connection_source = _without_test_modules(source("src-tauri/src/agent_wire/connection.rs"))
    assert 'portable_pty::CommandBuilder::new("codex").get_env("PATH")' in connection_source
    removed = _without_test_modules(source("src-tauri/src/agent_wire/native_stop.rs"))
    assert "current_exe" not in removed, "the test module was removed, not kept"
    connection = _without_test_modules(source("src-tauri/src/agent_wire/connection.rs"))
    codex = connection.split("fn codex_command(", 1)[1].split("\n}\n", 1)[0]
    assert "child_command::command(child_command::Child {" in codex
    assert "group_leader: false" in codex and "codex_home: None" in codex and "added: &[]" in codex
    builder = _without_test_modules(source("src-tauri/src/agent_wire/child_command.rs"))
    body = builder.split("fn command_from(", 1)[1].split("\n}\n", 1)[0]
    # Removal comes before the port's own variables, and the refusal before both.
    # Review SA-08: the refusal is now a list of the names a port may set (was account_or_credential).
    order = [body.index(text) for text in ("refused_to_add(", "private_environment(name)",
                                          "child_env::prepare(", "for (name, value) in child.added")]
    assert order == sorted(order)


def test_c3g_review_only_codex_s_child_leads_no_process_group():
    # Review SA-02: on Unix a child that leads no group is stopped by its pid alone, and what it
    # started is not reached. Only Codex's shared app-server (C2's stop) starts so; every port of C3a
    # and C3c writes `group_leader: true`.
    folder = ROOT / "src-tauri/src/agent_wire"
    values = {}
    for relative, product in product_sources(folder).items():
        assert not re.search(r"\bgroup_leader\s*[,}]", product), f"{relative}: a shorthand hides the value"
        for value in re.findall(r"\bgroup_leader\s*:\s*([^,}\s]+)", product):
            values.setdefault(relative, []).append(value)
    assert values.pop("child_command.rs") == ["bool"]
    assert values.pop("connection.rs") == ["false"]
    assert all(set(found) == {"true"} for found in values.values()), values


def test_samehome3_disallow_old_tab_or_allocation_before_starting_and_before_binding():
    direct = _without_test_modules(source("src-tauri/src/agent_wire/direct.rs"))
    prepare = direct.index("self.prepare_connection(")
    opened = direct.index("self.open_thread(", prepare)
    assert "codex_record_for_start(" in direct[:prepare]
    assert "codex_record_for_start(" in direct[prepare:opened]
    assert "trial_legacy_codex" in direct
    assert "create_dedicated_home" not in direct
    assert "default_codex_email" not in direct


def test_c3g_codex_s_shared_app_server_starts_only_with_memory_for_it():
    # DESIGN-C3 §3.2 (C3g step 4). prepare_connection needs a Tauri app, so its wiring is read here;
    # capacity::admit itself is tested in Rust. Nothing is made before the check refuses.
    direct = _without_test_modules(source("src-tauri/src/agent_wire/direct.rs"))
    prepare = direct.split("async fn prepare_connection(", 1)[1].split("\n    }\n", 1)[0]
    # Review SA-10: the children being opened and what they will take are given too (Codex's shared
    # app-server is counted by the writers' limit, so none of its own; was without the fourth value).
    check = prepare.index("super::capacity::admit(AgentKind::Codex, 0, |_| 0, 0, super::capacity::available_mib())?;")
    assert check < prepare.index("connection::command(&cwd)") < prepare.index("self.spawn(")
    assert prepare.count("capacity::admit(") == 1


def test_c3g_codex_s_method_names_live_only_in_its_port():
    # DESIGN-C3 §3.3 (C3g step 5): Codex's method names and its checked version are written in its
    # port (and the generated schema), so the ACP and Claude ports of C3a and C3c are added beside it
    # and not threaded through the conversation code. Test modules may name what they check.
    folder = ROOT / "src-tauri/src/agent_wire"
    declared = source("src-tauri/src/agent_wire/mod.rs")
    assert {"mod codex_port;", "mod port;"} <= set(re.findall(r"^mod \w+;", declared, re.M))
    # Review SA-09: every file below the folder. Review SA2-12, SA2-13: the same files as above, and a name
    # written over two lines or in two pieces is read as one.
    found = {}
    sources = product_sources(folder)
    for relative, product in sources.items():
        names = codex_names(product)
        if names:
            found[relative] = sorted(set(names))
    assert len(sources) >= 35, len(sources)
    # C3a step 2: the Agent Client Protocol names its first request `initialize` too; ACP's port may
    # write that one name and no other of Codex's.
    assert found.pop("acp_port.rs", None) == ["initialize"], found
    # The only shared spelling in Claude's own stream-json handshake is its initialize subtype.
    assert found.pop("claude_wire.rs", None) == ["initialize"], found
    assert '"subtype":"initialize"' in re.sub(r"\s+", "", sources["claude_wire.rs"])
    assert {"claude_job_tests.rs", "claude_loopback.rs", "claude_tests.rs"} <= files_of_test_modules(folder)
    assert all("ANTHROPIC_BASE_URL" not in code for name, code in sources.items() if name.startswith("claude_"))
    assert set(found) == {"codex_port.rs", "codex_schema.rs"}, found
    assert {"initialize", "initialized", "account/read", "thread/start", "thread/resume", "turn/start",
            "turn/steer", "turn/interrupt", "thread/unsubscribe", "thread/loaded/list", "serverRequest/resolved",
            "0.177.4"} <= set(found["codex_port.rs"])
    # One enum, dispatched by match: no trait object for the ports.
    port = _without_test_modules(source("src-tauri/src/agent_wire/port.rs"))
    code = "\n".join(line.split("//", 1)[0] for line in port.splitlines())
    assert "pub(super) enum Port {" in code
    assert not re.search(r"\bdyn\s|\btrait\s+\w+", code)
    # The replies kept after a timeout are each port's: rpc.rs asks the ports, with the connection's own
    # dialect. A call with no limit (`deadline.is_none()`) keeps its row whatever its method (C3a step 3).
    rpc = _without_test_modules(source("src-tauri/src/agent_wire/rpc.rs"))
    assert "super::port::retained_after_timeout(self.dialect, method)" in rpc
    assert ("retain_after_commit: isolated && (deadline.is_none() || "
            "super::port::retained_after_timeout(self.dialect, method)),") in rpc


def test_c3g_review_the_scan_leaves_out_only_the_files_a_test_declaration_names(tmp_path):
    # Review SA2-12, the self-test: a test-only module (a file, and a folder with a `mod.rs`) is left
    # out by where the declaration puts it; a product file of another folder with the same file name,
    # and a child folder of a product file, are scanned.
    write_tree(tmp_path, {
        "mod.rs": "#[cfg(test)]\nmod account_tests;\n#[cfg(test)]\npub(crate) mod fixtures;\nmod sub;\n",
        "account_tests.rs": "fn only_a_test() {}\n",
        "fixtures/mod.rs": "mod inner;\n",
        "fixtures/inner.rs": "fn only_a_test() {}\n",
        "sub/mod.rs": "mod account_tests;\nmod deeper;\n#[cfg(test)]\nmod own_tests;\n",
        "sub/account_tests.rs": "fn product() {}\n",
        "sub/own_tests.rs": "fn only_a_test() {}\n",
        "sub/deeper.rs": "mod account_tests;\n",
        "sub/deeper/account_tests.rs": "fn product() {}\n",
    })
    assert files_of_test_modules(tmp_path) == {"account_tests.rs", "fixtures/mod.rs", "fixtures/inner.rs", "sub/own_tests.rs"}
    assert sorted(product_sources(tmp_path)) == [
        "mod.rs", "sub/account_tests.rs", "sub/deeper.rs", "sub/deeper/account_tests.rs", "sub/mod.rs"]


def test_c3g_review_a_start_written_another_way_is_still_counted(tmp_path):
    # Review SA2-13, the self-test: a construction over two lines, a type alias (and an alias of an
    # alias), a renamed import and a function outside the folder that returns a command; a function of the
    # folder with the same name as such a helper is not one.
    write_tree(tmp_path, {
        "src/util.rs": "pub fn spawner() -> std::process::Command {\n    std::process::Command::new(\"x\")\n}\n"
                       "pub fn other(a: (i32, i32)) -> Result<tokio::process::Command, ()> { todo!() }\n"
                       "pub fn plain() -> i32 { 1 }\n",
        "src/agent_wire/mod.rs": "mod a;\n",
        "src/agent_wire/a.rs": "fn f() { let c = Command\n        ::new(\"x\"); }\n",
        "src/agent_wire/b.rs": "type Cmd = tokio::process::Command;\ntype Again = Cmd;\nfn f() { Again::new(\"x\"); }\n",
        "src/agent_wire/c.rs": "use std::process::{Command\n    as Runner};\nfn f() { Runner::new(\"x\"); }\n",
        "src/agent_wire/d.rs": "use crate::util::{plain, spawner};\nfn f() { crate::util::other((1, 2)); }\n",
        "src/agent_wire/e.rs": "fn spawner() {}\nfn g() { spawner(); crate::util::plain(); }\n",
    })
    outside = outside_launchers(tmp_path / "src", tmp_path / "src/agent_wire")
    assert outside == {"spawner", "other"}, outside
    found = {relative: launch_sites(product, outside) for relative, product in product_sources(tmp_path / "src/agent_wire").items()}
    assert found["a.rs"] == {"new": 1, "renamed": [], "helpers": []}
    assert found["b.rs"] == {"new": 1, "renamed": ["Cmd", "Again"], "helpers": []}
    assert found["c.rs"] == {"new": 1, "renamed": ["Runner"], "helpers": []}
    assert found["d.rs"] == {"new": 0, "renamed": [], "helpers": ["other", "spawner"]}
    assert found["e.rs"] == {"new": 0, "renamed": [], "helpers": []}


def test_c3g_review_a_method_name_written_over_lines_or_in_pieces_is_still_counted(tmp_path):
    # Review SA2-13, the self-test: a literal continued over lines, and the first piece of a name.
    write_tree(tmp_path, {
        "mod.rs": "mod a;\nmod b;\nmod c;\n",
        "a.rs": "fn f() { let m = \"thread/\\\n        start\"; }\n",
        "b.rs": "fn f() { let p = \"turn/\"; let m = format!(\"{p}start\"); }\n",
        "c.rs": "fn f() { let a = \"item\"; let b = \"unrelated/thing\"; let c = \"initialize\"; }\n",
    })
    found = {relative: codex_names(product) for relative, product in product_sources(tmp_path).items()}
    assert found == {"mod.rs": [], "a.rs": ["thread/start"], "b.rs": ["turn/"], "c.rs": ["initialize"]}


def test_c3g_no_child_of_the_conversation_view_is_given_an_environment_after_child_command_builds_it():
    # Review SA2-11 (the contract of it): `child_command::command` removes what a child must not inherit and
    # refuses a name the port may not set, and returns a command that could still be given any name after
    # that; in the folder nothing is.
    sources = product_sources(ROOT / "src-tauri/src/agent_wire")
    builders = command_builders(sources)
    assert {"command", "command_from"} <= builders["child_command"] and {"app_server_command", "codex_command"} <= builders["connection"], builders
    assert env_after_assembly(sources) == []


def test_c3g_review_an_environment_set_after_the_command_is_built_is_found(tmp_path):
    # Review SA2-11, the self-test: a name set on what `child_command::command` returned (by a variable,
    # in the same statement, on what a function of the folder returns from it, or on a command a function
    # is given) is told; what only starts the child, and the builder itself, are not.
    write_tree(tmp_path, {
        "mod.rs": "mod ok;\nmod late;\nmod chain;\nmod wrap;\nmod late2;\nmod param;\nmod child_command;\n",
        "ok.rs": "fn f() { let mut command = child_command::command(child)?;\n    command.kill_on_drop(true);\n"
                 "    child_command::command(other)?.stdin(x).spawn(); }\n",
        "late.rs": "fn f() { let mut command = child_command::command(child)?;\n"
                   "    command.env(\"OPENAI_API_KEY\", key);\n    command.spawn(); }\n",
        "chain.rs": "fn f() { child_command::command(child)?\n    .env_remove(\"X\").spawn(); }\n",
        "wrap.rs": "pub(super) fn built() -> Result<tokio::process::Command, &'static str> { child_command::command(c) }\n",
        "late2.rs": "fn f() { let mut c = wrap::built()?;\n    c.envs(vars);\n    let built = wrap::built()?; built.kill_on_drop(true); }\n",
        "param.rs": "fn tweak(command: &mut tokio::process::Command) { command.env_clear(); }\n",
        "child_command.rs": "pub(super) fn command(c: Child) -> Result<Command, &'static str> { let mut command = Command::new(c.image); command.env(\"A\", \"b\"); Ok(command) }\n",
        "child_env.rs": "pub(super) fn prepare(command: &mut Command) { command.env_clear(); }\n",
    })
    assert env_after_assembly(product_sources(tmp_path)) == [
        "chain.rs: child_command::command(...).env_remove",
        "late.rs: command.env",
        "late2.rs: c.envs",
        "param.rs: command.env_clear",
    ]


def test_c3g_the_agents_switch_is_refused_on_an_off_boot_and_the_menu_lists_every_agent():
    # DESIGN-C3 §3.5: on an OFF boot only the trial's own switch and the bare status pass the gate.
    ipc = source("src-tauri/src/agent_wire/ipc.rs")
    table = ipc.split("const WIRE_COMMANDS: &[&str] = &[", 1)[1].split("];", 1)[0]
    assert set(re.findall(r'"(\w+)"', table)) == COMMANDS
    gate = ipc.split("pub(crate) fn gate_invoke", 1)[1].split("\n}\n", 1)[0]
    off = gate.split("if !running && WIRE_COMMANDS.contains(&command) {", 1)[1].split('return Err("disabled");', 1)[0]
    assert re.findall(r'command == "(\w+)"', off) == ["agent_wire_set_enabled", "agent_wire_status"]
    # The pane menu's entry list comes from the one function the tests check.
    bar = source("src/components/workspace/PaneTabBar.tsx")
    assert bar.count("trialStartEntries(agentWireTrialBoot(), trial.ready, ") == 1
    assert "会話の表示で Codex を始める" not in bar
