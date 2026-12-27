mod agent_restore;
pub(super) mod claude_launch;
mod agent_session_guard;
mod codex_restore;
use codex_restore::*;
pub(crate) use codex_restore::{invalidate_codex_restore_notice, publish_codex_restore_epoch};
pub(crate) fn codex_restore_lifecycle_gate(pty: &str) -> std::sync::Arc<std::sync::Mutex<()>> {
    codex_restore::creation_gate(pty)
}
#[cfg(feature = "e2e")]
pub(crate) mod codex_restore_harness;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use tauri::ipc::{Channel, InvokeResponseBody, Response};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::commands::session_mapping::{is_agent_session_kind, write_session_mapping_file};
use crate::pty::monitor::PtyMetadata;
use crate::pty::session::InputKind;
use crate::util::ids::is_uuid_like;
use crate::AppState;

pub(crate) use agent_restore::{can_restore_agent_session, ClaudeRestoreProjects};
pub(crate) use agent_restore::{
    check_list_session, check_list_session_in, codex_list_candidates, list_record_metadata, ListSession,
};
#[cfg(test)]
pub(crate) use agent_restore::check_codex_list_session;
use agent_session_guard::{owner_conversation, requested_conversation, Conversation, LaunchClaim, Owner};
use agent_restore::{ensure_claude_project_trusted, last_claude_effort};

#[derive(serde::Serialize)]
pub struct TerminalConfigPayload {
    pub font_family: String,
    pub font_size: f32,
    pub shell: String,
    pub background: String,
    pub foreground: String,
    pub ansi: Vec<String>,
    pub windows_build_number: Option<u32>,
}

fn rgb_hex(c: [u8; 3]) -> String {
    format!("#{:02x}{:02x}{:02x}", c[0], c[1], c[2])
}

#[cfg(windows)]
fn windows_build_number() -> Option<u32> {
    sysinfo::System::kernel_version().and_then(|v| v.parse::<u32>().ok())
}

#[cfg(not(windows))]
fn windows_build_number() -> Option<u32> {
    None
}

#[tauri::command(async)]
pub async fn get_terminal_config() -> TerminalConfigPayload {
    crate::util::task::run_blocking_value("get_terminal_config", move || {
        let cfg = crate::terminal_config::load();
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".to_string());
        TerminalConfigPayload {
            font_family: cfg.font_family,
            font_size: cfg.font_size,
            shell,
            background: rgb_hex(cfg.colors.background),
            foreground: rgb_hex(cfg.colors.foreground),
            ansi: cfg.colors.ansi.iter().map(|c| rgb_hex(*c)).collect(),
            windows_build_number: windows_build_number(),
        }
    }).await
}

#[tauri::command(async)]
pub async fn is_session_cmd(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, session_id: String,
) -> Result<bool, String> {
    if !cfg!(windows) { return Ok(false); }
    let manager = state.session_manager.clone();
    crate::util::task::run_blocking("is_session_cmd", move || {
        let Some(before @ (_, _, Some(root))) = manager.intervention_observation(&session_id) else {
            return Ok(false);
        };
        Ok(crate::pty::monitor::is_cmd_foreground(root)
            && manager.is_running(&session_id)
            && manager.intervention_observation(&session_id) == Some(before))
    }).await
}

#[tauri::command(async)]
pub async fn get_pty_metadata_snapshot(
    state: State<'_, AppState>,
    refresh_process_for: Option<Vec<String>>,
) -> Result<HashMap<String, PtyMetadata>, String> {
    let manager = state.session_manager.clone();
    let metadata = state.metadata_store.clone();
    crate::util::task::run_blocking("get_pty_metadata_snapshot", move || {
        Ok(match refresh_process_for {
            Some(ids) => crate::pty::monitor::close_process_snapshot(&manager, ids),
            None => metadata_snapshot_for(&manager, &metadata),
        })
    }).await
}

pub(crate) fn metadata_snapshot_for(manager: &crate::pty::manager::SessionManager, metadata_store: &crate::pty::monitor::MetadataStore) -> HashMap<String, PtyMetadata> {
    manager
        .iter_pids()
        .into_iter()
        .filter(|(id, _)| manager.is_running(id))
        .filter_map(|(id, _)| {
            let session = manager.get(&id)?;
            let epoch = session.session_epoch();
            let mut metadata = metadata_store
                .get(&id)
                .filter(|entry| entry.session_epoch == epoch)
                .map(|entry| entry.clone())
                .unwrap_or_else(|| PtyMetadata::unobserved(id.clone()));
            metadata.session_epoch = epoch;
            Some((id, metadata))
        })
        .collect()
}

#[tauri::command(async)]
pub async fn list_running_session_ids(state: State<'_, AppState>) -> Result<Vec<String>, String> {
    let manager = state.session_manager.clone();
    crate::util::task::run_blocking("list_running_session_ids", move || Ok(running_session_ids_for(&manager))).await
}

fn running_session_ids(state: &AppState) -> Vec<String> {
    running_session_ids_for(&state.session_manager)
}

fn running_session_ids_for(manager: &crate::pty::manager::SessionManager) -> Vec<String> {
    manager.iter_pids().into_iter().map(|(id, _)| id)
        .filter(|id| manager.is_running(id)).collect()
}

#[tauri::command(async)]
pub async fn get_agent_conversation_owner(
    state: State<'_, AppState>, kind: String, agent_session_id: String,
) -> Result<Option<String>, String> {
    let manager = state.session_manager.clone();
    let metadata = state.metadata_store.clone();
    let request = Conversation::new(&kind, &agent_session_id).ok_or("Invalid conversation")?;
    crate::util::task::run_blocking("get_agent_conversation_owner", move || {
        Ok(select_conversation_owner(conversation_owners_for(&manager, &metadata), &request, false))
    }).await
}

fn select_conversation_owner(owners: Vec<Owner>, request: &Conversation, unique_only: bool) -> Option<String> {
    let mut matching = owners.into_iter()
        .filter(|owner| {
            let candidate = &owner.conversation;
            candidate == request || (unique_only && candidate.agent_session_id == request.agent_session_id
                && matches!((candidate.kind.as_str(), request.kind.as_str()),
                    ("claude", "claude-codex") | ("claude-codex", "claude")))
        })
        .map(|owner| owner.session_id);
    matching.next().filter(|first| !unique_only || !matching.any(|other| &other != first))
}

fn running_conversation_owners(state: &AppState) -> Vec<Owner> {
    conversation_owners_for(&state.session_manager, &state.metadata_store)
}

// Only PTY roots and descendants need command lines for ownership checks.
fn owner_commandline_pids(children: &HashMap<sysinfo::Pid, Vec<sysinfo::Pid>>, roots: &[sysinfo::Pid]) -> Vec<sysinfo::Pid> {
    let mut selected = std::collections::HashSet::new();
    let mut pending = roots.to_vec();
    while let Some(pid) = pending.pop() {
        if !selected.insert(pid) { continue; }
        if let Some(descendants) = children.get(&pid) {
            pending.extend(descendants.iter().copied());
        }
    }
    selected.into_iter().collect()
}

fn conversation_owners_for(manager: &crate::pty::manager::SessionManager, _metadata: &crate::pty::monitor::MetadataStore) -> Vec<Owner> {
    let ptys = manager.iter_pids();
    let roots: Vec<_> = ptys.iter().filter_map(|(_, root)| *root).collect();
    conversation_owners_from_tree(manager, ptys, &process_tree_for_roots(&roots))
}

pub(crate) fn process_tree_for_roots(roots: &[u32]) -> sysinfo::System {
    use crate::pty::monitor::build_child_index;
    use sysinfo::{Pid, System, ProcessRefreshKind, ProcessesToUpdate, UpdateKind};
    let mut sys = System::new();
    // Parent links and creation times are cheap. Reading every Windows command
    // line can exceed the terminal attach deadline on a busy computer.
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    let roots: Vec<_> = roots.iter().copied().map(Pid::from_u32).collect();
    let selected = owner_commandline_pids(&build_child_index(&sys), &roots);
    if !selected.is_empty() {
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&selected), true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet));
    }
    sys
}

pub(crate) fn presend_owns_reply(
    manager: &crate::pty::manager::SessionManager, session_id: &str,
    ptys: Vec<(String, Option<u32>)>, system: &sysinfo::System, kind: &str, agent_session_id: &str,
) -> bool {
    Conversation::new(kind, agent_session_id).is_some_and(|request| {
        select_conversation_owner(conversation_owners_from_tree(manager, ptys, system), &request, true)
            .as_deref() == Some(session_id)
    })
}

fn conversation_owners_from_tree(
    manager: &crate::pty::manager::SessionManager,
    ptys: Vec<(String, Option<u32>)>, sys: &sysinfo::System,
) -> Vec<Owner> {
    use crate::pty::monitor::{agent_kind_from_process, build_child_index, find_agent_descendant, session_id_from_agent_args};
    use sysinfo::Pid;
    let children = build_child_index(sys);
    let mut owners = Vec::new();
    for (session_id, root) in ptys {
        if !manager.is_running(&session_id) { continue; }
        let agent = root.and_then(|root| find_agent_descendant(sys, &children, Pid::from_u32(root)));
        let Some((kind, pid)) = agent else {
            if let Some((kind, id)) = manager.pending_requested_conversation(&session_id) {
                if let Some(conversation) = Conversation::new(&kind, &id) {
                    owners.push(Owner { session_id, conversation, is_running: true });
                }
            }
            continue;
        };
        manager.note_agent_seen(&session_id);
        if !kind.is_restorable() { continue; }
        let Some(process) = sys.process(pid) else { continue; };
        let arguments: Vec<_> = process.cmd().iter().map(|v| v.to_string_lossy().into_owned()).collect();
        if crate::agent_state::is_noninteractive_agent(kind.display_kind(), &arguments) { continue; }
        let requested = manager.requested_conversation(&session_id)
            .filter(|(requested_kind, _)| requested_kind == kind.display_kind() || (requested_kind == "claude-codex" && kind.display_kind() == "claude"))
            .and_then(|(kind, id)| Conversation::new(&kind, &id));
        let verified_hook = manager.trusted_agent_identity(&session_id)
            .filter(|identity| identity.from_hook && identity.agent_pid == pid.as_u32()
                && identity.agent_started_at == process.start_time()
                && agent_kind_from_process(sys, pid).is_some_and(|kind| kind.display_kind() == identity.kind
                    || (kind.display_kind() == "claude" && identity.kind == "claude-codex")))
            .and_then(|identity| Conversation::new(&identity.kind, &identity.session_id));
        let effective_kind = requested.as_ref().map(|v| v.kind.as_str()).filter(|value|
            *value == kind.display_kind() || (*value == "claude-codex" && kind.display_kind() == "claude"))
            .unwrap_or(kind.display_kind());
        let argv = session_id_from_agent_args(sys, pid, kind.display_kind() == "codex")
            .and_then(|id| Conversation::new(effective_kind, &id));
        if let Some(conversation) = owner_conversation(true, requested, argv, verified_hook, None, None) {
            owners.push(Owner { session_id, conversation, is_running: true });
        }
    }
    owners
}

#[tauri::command(async)]
pub async fn get_session_output_snapshot(state: State<'_, AppState>) -> Result<HashMap<String, Option<u64>>, String> {
    Ok(state.session_manager.last_output_snapshot())
}

// Filesystem, process creation and teardown belong to the blocking pool,
// keeping both the UI thread and the async workers available for PTY output.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub async fn create_session(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    caller: tauri::Webview,
    app_handle: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    command: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    background_only: Option<bool>,
    attach_reason: Option<String>,
    restore_confirmed: Option<bool>,
    restore_reason: Option<String>,
    grok_tabs_ready: Option<bool>,
    grok_no_turns_since: Option<u64>,
    attachment_context: crate::tearout::attachment_epoch::AttachmentContext,
) -> Result<crate::tearout::attachment_epoch::AttachmentContext, String> {
    let attachment_window = crate::tearout::attachment_epoch::window_proof(&caller.window());
    let reason = match attach_reason.as_deref() {
        Some("channel-stall" | "write-stall" | "background") => attach_reason.as_deref().unwrap(),
        _ => "mount",
    };
    let attach_origin = format!("window={} reason={reason}", caller.label());
    let reconnect_webview = matches!(reason, "channel-stall" | "write-stall")
        .then(|| caller.label().to_owned());
    // Capture owned handles; borrowed IPC State never crosses the worker boundary.
    let worker_app = app_handle.clone();
    let _ = state;
    crate::util::task::run_blocking("create_session", move || {
        let state = worker_app.state::<AppState>();
        create_session_blocking(app_handle, state, session_id, command, args, cols, rows, on_data, cwd, env, background_only.unwrap_or(false), attach_origin, restore_confirmed.unwrap_or(false), restore_reason, grok_tabs_ready.unwrap_or(false), grok_no_turns_since, |_| Ok(attachment_context), attachment_window, reconnect_webview.as_deref())
    }).await
}

#[allow(clippy::too_many_arguments)]
fn create_session_blocking(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    session_id: String,
    command: String,
    args: Vec<String>,
    cols: u16,
    rows: u16,
    on_data: Channel<InvokeResponseBody>,
    cwd: Option<String>,
    env: Option<HashMap<String, String>>,
    background_only: bool,
    attach_origin: String,
    restore_confirmed: bool,
    restore_reason: Option<String>,
    grok_tabs_ready: bool,
    grok_no_turns_since: Option<u64>,
    attachment_context: impl FnOnce(bool) -> Result<crate::tearout::attachment_epoch::AttachmentContext, String>,
    attachment_window: crate::tearout::attachment_epoch::WindowProof,
    reconnect_webview: Option<&str>,
) -> Result<crate::tearout::attachment_epoch::AttachmentContext, String> {
    crate::perf_timeline::mark("session.create.enter", Some(&session_id));
    #[cfg(feature = "e2e")]
    codex_restore_harness::publication_checkpoint(&session_id, "create-enter");
    let create_gate = codex_restore::creation_gate(&session_id);
    let creation_guard = create_gate.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(webview) = reconnect_webview {
        if background_only {
            return Err("stream recovery requires an existing foreground session".into());
        }
        if !state.session_manager.is_alive(&session_id) {
            return Err("terminal_reconnect_session_ended".into());
        }
        let context = attachment_context(true)?;
        crate::tearout::attachment_epoch::registry().lock().map_err(|e| e.to_string())?
            .validate(&session_id, &attachment_window, &context, true)?;
        crate::watchdog::admit_terminal_reconnect(webview, &session_id)?;
        state.session_manager.attach_existing(&session_id, &attachment_window, &context, on_data)
            .map_err(|error| if error == "tearout_session_not_alive" {
                "terminal_reconnect_session_ended".into()
            } else { error })?;
        invalidate_codex_restore_notice(&app_handle, &session_id);
        let epoch = state.session_manager.session_observation(&session_id).map(|value| value.0);
        publish_codex_restore_epoch(&app_handle, &session_id, epoch);
        crate::perf_timeline::mark("session.create.done", Some(&session_id));
        return Ok(context);
    }
    let mut requested_command = command;
    let mut args = args;
    let mut env_map = env.unwrap_or_default();
    codex_restore::sanitize_report_env(&mut env_map);
    validate_terminal_shell_launch(&mut env_map)?;
    let mut restore_notice = false;
    let mut failed_claude_resume = None;
    let mut cwd = cwd;
    // A PTY that is still tracked for this session_id means create() below
    // will take the reattach branch (channel swap only, no spawn / resume).
    // The resume effort and restore validation only matter for an actual
    // spawn, so skip both here — otherwise reattaches (e.g. every pane on an
    // Allotment remount) would read transcripts, re-run stale-id validation
    // and re-emit "agent-restore-downgraded" for sessions that were never
    // being restored in the first place.
    let reattach = state.session_manager.is_alive(&session_id);
    let verified_list = if reattach {
        None
    } else {
        validate_list_resume(&env_map, cwd.as_deref(), check_list_session)?
    };
    let list_resume = verified_list.is_some();
    if let Some(verified) = &verified_list {
        cwd = Some(verified.cwd.clone());
    }
    // Login homes are backend-owned capabilities. Ignore all frontend command,
    // argv and home choices when a pending login ID is supplied.
    let incoming_login_id = env_map.get("MYCMUX_CLI_LOGIN_ID").cloned();
    let login_launch = if !reattach {
        take_cli_login_launch(&app_handle, &mut env_map, &session_id)?
    } else { None };
    if let Some(login) = login_launch.as_ref() {
        requested_command = login.0.clone(); args = login.1.clone();
    }
    // Resolve private account context before restore existence checks. Paths
    // remain out of env until after sanitize_launch_env.
    let mut evidence_base = None;
    let mut account_context = if !reattach && login_launch.is_none() {
        resolve_launch_account(&mut env_map, &requested_command, &args, |provider, id| {
            let default_dir = app_handle.path().app_data_dir()
                .map_err(|_| crate::cli_accounts::account_homes::ERR_HOME_ISOLATION_UNAVAILABLE.to_string())?;
            let base = crate::test_profile::app_data_dir_from(default_dir);
            evidence_base = Some(base.clone());
            resolve_registered_launch_context(&base, provider, id, &session_id,
                |session| state.session_manager.is_alive(session), crate::cli_accounts::account_homes::global_home,
                || {
                    let _ = app_handle.emit("tab-account-evidence-updated", serde_json::json!({ "profile_id": id }));
                })
        })?
    } else { None };
    // Production supplies its IPC-issued context. The e2e adapter issues one
    // here so its existing pre-gate race checkpoints remain authoritative.
    let attachment_context = attachment_context(reattach)?;
    crate::tearout::attachment_epoch::registry().lock().map_err(|e| e.to_string())?
        .validate(&session_id, &attachment_window, &attachment_context, reattach)?;
    let codex_restore = !reattach && codex_restore_requested(&requested_command, &args, &env_map, restore_reason.as_deref());
    let codex_executable = if codex_restore {
        Some(codex_restore::classify_executable(&requested_command, &args)
            .ok_or("Unsupported Codex restore executable")?)
    } else { None };
    if codex_restore && !env_map.contains_key("MYCMUX_RESUME") {
        if let Some(id) = codex_restore::exact_resume_id(&requested_command, &args) { env_map.insert("MYCMUX_SESSION_ID".into(), id); }
        env_map.insert("MYCMUX_RESUME".into(), "codex".into());
    }
    let codex_requested_id = codex_restore.then(|| env_map.get("MYCMUX_SESSION_ID").cloned()).flatten();
    let restore_tab_id = env_map.get("MYCMUX_TAB_ID").filter(|id| is_uuid_like(id)).cloned();
    let codex_generation = codex_restore.then(|| uuid::Uuid::new_v4().to_string());
    let mut codex_downgrade_reason = None;
    let mut codex_report_unavailable = false;
    if codex_restore { codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "request", "saved-conversation"); }
    let grok_start = !reattach && login_launch.is_none() && !codex_restore;
    let direct_grok = grok_start && command_leaf(&requested_command.to_ascii_lowercase()) == "grok";
    let latest_grok = grok_start && !direct_grok && prepare_grok_resume_target(&mut env_map);
    let restoring_grok = grok_start && env_map.get("MYCMUX_RESUME").is_some_and(|kind| kind == "grok");
    let direct_continue = if direct_grok && !restoring_grok {
        let root = agent_restore::grok_sessions_dir(account_context.as_ref());
        prepare_direct_grok(&mut args, root.as_ref(), restore_tab_id.as_deref())
    } else { None };
    // Guard before restore recovery, mapping writes, trust writes or spawn.
    // Keep the claim in scope through every success/error return from create.
    let _launch_claim = if reattach {
        None
    } else if latest_grok || direct_continue.is_some() {
        let root = agent_restore::grok_sessions_dir(account_context.as_ref());
        let mut candidates = match (root.as_ref(), resolve_launch_cwd(cwd.as_deref())) {
            // An unresponsive window may still own any of the candidates.
            (Some(root), Some(folder)) if grok_tabs_ready => agent_restore::recent_grok_sessions(root, &folder),
            _ => Vec::new(),
        };
        let tabs = crate::session_state::seat_inputs::seat_inputs().tabs().cloned().collect();
        let occupied = grok_tab_ids(tabs, &session_id, |ids| {
            crate::commands::session_mapping::agent_mappings_for_ids(ids).into_values()
                .filter(|mapping| mapping.agent_kind.as_deref() == Some("grok"))
                .map(|mapping| mapping.session_id).collect()
        });
        for group in &mut candidates {
            group.retain(|id| !occupied.contains(id));
        }
        let claim = claim_recent_grok(candidates, &mut env_map, &session_id, || running_conversation_owners(&state))?;
        if let Some(index) = direct_continue {
            bind_direct_grok_continue(&mut args, index, &mut env_map, root.as_ref());
        }
        claim
    } else if let Some(request) = requested_conversation(&requested_command, &args, &env_map) {
        match LaunchClaim::acquire(request, &session_id, || running_conversation_owners(&state)) {
            Ok(claim) => Some(claim),
            Err(error) => {
                crate::diag::warn("launch", &error);
                return Err(error);
            }
        }
    } else {
        None
    };
    if !reattach && !restore_confirmed {
        if let Some(request) = requested_conversation(&requested_command, &args, &env_map) {
            let history = state.session_manager.conversation_history(&session_id);
            if let Some(choice) = agent_restore::unattended_restore_choice(&request.kind, &request.agent_session_id,
                cwd.as_deref(), env_map.get("MYCMUX_TAB_ID").map(String::as_str), &history) {
                return Err(format!("AGENT_RESTORE_CHOICE_REQUIRED:{}", serde_json::to_string(&choice).unwrap()));
            }
        }
    }
    if codex_restore && codex_restore::clear_codex_restore_report(&session_id).is_err() {
        if list_resume { return Err("この会話を開けませんでした。もう一度お試しください".into()); }
        if account_context.is_some() { return Err(crate::cli_accounts::account_homes::ERR_HOME_ISOLATION_UNAVAILABLE.into()); }
        codex_report_unavailable = true;
        codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "downgrade", "report-unavailable");
        for id in std::iter::once(session_id.as_str()).chain(restore_tab_id.as_deref()) { let _ = crate::commands::session_mapping::remove_session_mapping_file(id); }
        for key in ["MYCMUX_RESUME", "MYCMUX_SESSION_ID", "MYCMUX_AGENT_KIND", "MYCMUX_RESUME_FORK", "MYCMUX_LAUNCH_KIND", "MYCMUX_LAUNCH_TARGET"] { env_map.remove(key); }
        env_map.insert("__CMUX_LAUNCHER_DONE".into(), "1".into());
        requested_command = codex_restore_report_unavailable_shell(&mut args);
        if cwd.as_deref().is_some_and(|value| !Path::new(value).is_dir()) { cwd = None; }
    }
    if !reattach {
        inherit_claude_resume_effort(&args, &mut env_map, cwd.as_deref(), last_claude_effort);
    }
    if command_leaf(&requested_command).eq_ignore_ascii_case("claude") {
        normalize_claude_launch_args(&mut args, &env_map);
    }
    if codex_restore && !codex_report_unavailable && !list_resume {
        let validation = agent_restore::validate_agent_restore_request_with_home(cwd.as_deref(), &env_map, account_context.as_ref());
        let reason = match codex_requested_id.as_deref() {
            None => "missing-id",
            Some(id) if id.trim().is_empty() => "missing-id",
            Some(id) if !is_uuid_like(id) => "malformed-id",
            _ if validation.is_err() || cwd.as_deref().is_some_and(|value| !Path::new(value).is_dir()) => "validation-failed",
            _ => "exists",
        };
        codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "validation", reason);
        if reason == "missing-id" {
            crate::diag::log(&format!("{} guidance=Install the Codex owner hook in Settings to record conversation IDs (owner decision).",
                codex_restore_diag_line(&session_id, restore_tab_id.as_deref(), None, "guidance", "missing-id")));
        }
        if reason != "exists" {
            if account_context.is_some() { return Err(crate::cli_accounts::account_homes::ERR_HOME_NOT_READY.into()); }
            codex_downgrade_reason = Some(reason);
            if let Some(fresh) = codex_executable.as_ref().and_then(|exe| exe.fresh_args()) { args = fresh; }
            for id in std::iter::once(session_id.as_str()).chain(restore_tab_id.as_deref()) { let _ = crate::commands::session_mapping::remove_session_mapping_file(id); }
            for key in ["MYCMUX_RESUME", "MYCMUX_SESSION_ID", "MYCMUX_AGENT_KIND", "MYCMUX_RESUME_FORK"] { env_map.remove(key); }
            if matches!(codex_executable, Some(codex_restore::CodexExecutable::Launcher)) { env_map.insert("MYCMUX_LAUNCH_TARGET".into(), "codex".into()); }
            if cwd.as_deref().is_some_and(|value| !Path::new(value).is_dir()) { cwd = None; }
            codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "downgrade", reason);
        }
    }
    if !reattach && !codex_restore && !list_resume {
        let validation = agent_restore::validate_agent_restore_request_with_home(cwd.as_deref(), &env_map, account_context.as_ref()).and_then(|()| {
            if env_map.get("MYCMUX_RESUME").is_some_and(|kind| kind == "claude")
                && (env_map.get("MYCMUX_SESSION_ID").is_none_or(|id| id.trim().is_empty())
                    || cwd.as_deref().is_some_and(|value| !Path::new(value).is_dir()))
            {
                Err("Previous Claude session id or working directory is unavailable".to_string())
            } else {
                Ok(())
            }
        });
        match validation {
            Ok(()) => {}
            Err(err) => {
                if let Some(account) = account_context.as_ref() {
                    if account.provider != crate::cli_accounts::CliProvider::Grok
                        || !env_map.get("MYCMUX_RESUME").is_some_and(|kind| kind == "grok")
                        || !env_map.get("MYCMUX_SESSION_ID").is_some_and(|id| is_uuid_like(id))
                    {
                        return Err(crate::cli_accounts::account_homes::ERR_HOME_NOT_READY.into());
                    }
                }
                let kind = env_map
                    .get("MYCMUX_RESUME")
                    .as_deref()
                    .filter(|value| is_agent_session_kind(value))
                    .map(|value| value.to_string());
                if let Some(kind) = kind.as_deref() {
                    let requested_session_id = env_map
                        .get("MYCMUX_SESSION_ID")
                        .cloned()
                        .unwrap_or_default();
                    let recovery = if kind == "grok" {
                        // A background tab may have lost its record since the undo.
                        let sent = crate::human_sent::sent_to_any(
                            &[Some(requested_session_id.as_str()), Some(session_id.as_str()), restore_tab_id.as_deref()],
                            grok_no_turns_since,
                        );
                        agent_restore::grok_sessions_dir(account_context.as_ref())
                            .ok_or("grok_record_not_found")?.confirm_unsent(&requested_session_id, sent)?;
                        apply_agent_restore_fallback_args(&requested_command, &mut args, kind);
                        AgentRestoreRecovery::Downgrade
                    } else {
                        apply_agent_restore_recovery_args(
                            &requested_command, &mut args, kind, &requested_session_id, &[], cwd.as_deref(),
                        )
                    };
                    match recovery {
                        AgentRestoreRecovery::RequestedValid => {}
                        AgentRestoreRecovery::FreshUnderRequestedId if kind != "claude" => {}
                        AgentRestoreRecovery::FreshUnderRequestedId | AgentRestoreRecovery::Downgrade => {
                            if kind == "claude" {
                                failed_claude_resume = Some(crate::claude_launch::read_session(&crate::test_profile::runtime_dir()?, &requested_session_id)?);
                                apply_agent_restore_fallback_args(&requested_command, &mut args, kind);
                            }
                            let empty_grok = kind == "grok";
                            if !empty_grok {
                                eprintln!("[mycmux] agent restore validation failed, starting a fresh session: {err}");
                            }
                            // An unused Grok id still needs clearing even when no warning is due.
                            let _ = app_handle.emit(
                                "agent-restore-downgraded",
                                serde_json::json!({
                                    "session_id": &session_id,
                                    "kind": kind,
                                    "reason": &err,
                                    "empty_grok": empty_grok,
                                }),
                            );
                            if matches!(kind, "claude" | "claude-codex") {
                                restore_notice = true;
                            }
                            if cwd.as_deref().is_some_and(|value| !Path::new(value).is_dir()) {
                                cwd = None;
                            }
                            // The pane is about to hold a different
                            // conversation, so the mapping that still points at
                            // the one that went missing has to go with it —
                            // otherwise the monitor keeps writing that id back
                            // onto the pane and the new session is never
                            // tracked.
                            if let Err(error) =
                                crate::commands::session_mapping::remove_session_mapping_file(
                                    &session_id,
                                )
                            {
                                crate::diag_warn!(
                                    "restore",
                                    "could not drop the mapping for {session_id}: {error}"
                                );
                            }
                            drop_missing_resume(&mut env_map, &requested_command, kind);
                        }
                    }
                } else {
                    env_map.remove("MYCMUX_SESSION_ID");
                    env_map.remove("MYCMUX_RESUME");
                }
            }
        }
    }
    // A new id has no history yet. Pass it to the launcher after restore validation.
    let fresh_grok = if grok_start && !direct_grok && needs_fresh_grok_launcher_id(&env_map, latest_grok || restoring_grok)
    {
        let root = agent_restore::grok_sessions_dir(account_context.as_ref());
        Some(set_fresh_grok_launcher_id(&mut env_map, root.as_ref()))
    } else { None };
    crate::perf_timeline::mark("session.restore.checked", Some(&session_id));
    let launch_cwd = resolve_launch_cwd(cwd.as_deref());
    // Stash frontend-provided pane bookkeeping before sanitize_launch_env strips
    // it; canonical values are re-injected below so launcher.sh session tracking
    // (__write_session_mapping / __stable_new_session_id) keeps working while
    // forged values from persistence or parent shells still cannot pass through.
    let incoming_tab_id = env_map.get("MYCMUX_TAB_ID").cloned();
    let incoming_launcher_done = env_map
        .get("__CMUX_LAUNCHER_DONE")
        .map(|value| value == "1")
        .unwrap_or(false);
    sanitize_launch_env(&mut env_map);
    let mut pending_conversation = crate::claude_launch::PendingConversation::default();
    if !reattach && login_launch.is_none() {
        if let Some(reason) = claude_launch::prepare_pending(&crate::test_profile::runtime_dir()?, &requested_command,
            &mut args, &mut env_map, failed_claude_resume, &mut pending_conversation)?
        {
            let _ = app_handle.emit("claude-profile-restore-warning",
                serde_json::json!({"session_id": &session_id, "reason": reason}));
        }
    } else {
        crate::claude_launch::Profile::take_selection(&mut env_map)?;
    }
    let mut pending_account_evidence = None;
    inject_claude_launch_account(&mut env_map, &requested_command, reattach, |profile_id| {
        let default_dir = app_handle.path().app_data_dir()
            .map_err(|_| crate::cli_accounts::ERR_ACCOUNTS_UNAVAILABLE.to_string())?;
        let base = crate::test_profile::app_data_dir_from(default_dir);
        let loaded = crate::cli_accounts::launch_tokens::load_for_launch(&base, profile_id)?;
        if let Some(loaded) = loaded.as_ref() {
            pending_account_evidence = Some((base, crate::cli_accounts::tab_evidence::TabAccountEvidence::claude(&loaded.status)));
        }
        Ok(loaded)
    }, chrono::Utc::now())?;
    if let Some(context) = account_context.as_ref() {
        context.apply_env(&mut env_map);
        add_account_home_args(context.provider, &requested_command, &mut args)?;
        if let Some(base) = evidence_base.take() {
            pending_account_evidence = Some((base, crate::cli_accounts::tab_evidence::TabAccountEvidence::home(context)));
        }
    }
    if let Some((_, _, key, home)) = login_launch.as_ref() {
        let provider = if *key == "CODEX_HOME" { crate::cli_accounts::CliProvider::Codex } else if *key == "GROK_HOME" { crate::cli_accounts::CliProvider::Grok } else { crate::cli_accounts::CliProvider::Claude };
        env_map.retain(|name, _| !crate::cli_accounts::account_homes::provider_auth_keys(provider).iter().any(|key| name.eq_ignore_ascii_case(key)));
        env_map.insert((*key).into(), home.to_string_lossy().into_owned());
    }
    if !reattach && login_launch.is_none() {
        let tab = restore_tab_id.as_deref().or_else(|| {
            let ids = session_id.strip_prefix("pty-")?;
            ids.get(ids.len().checked_sub(36)?..)
        });
        grant_direct_hook_capability(&mut env_map, &requested_command, codex_restore, tab, |provider| {
            tauri::async_runtime::block_on(state.hook_service.issue_capability(
                session_id.clone(), provider, crate::socket::pane_id_from_terminal_session(&session_id),
            )).map(|grant| grant.hook_cap).map_err(|error| error.reason.unwrap_or("unavailable"))
        });
    }
    if let Some(reason) = codex_downgrade_reason { env_map.insert("MYCMUX_CODEX_RESTORE_REASON".into(), reason.into()); }
    if let Some(generation) = codex_generation.as_ref() { env_map.insert("MYCMUX_CODEX_RESTORE_GENERATION".into(), generation.clone()); }
    // Canonical MYCMUX_HTML_OUT (HTML sidetab path) for this pane. sanitize_launch_env
    // just stripped any incoming value, so untrusted env cannot redirect the output.
    // session_id is used as a single directory segment, so reject anything that
    // could escape the sessions/ root (path separators or "."/".." components)
    // before joining — a forged restore id must not be able to redirect the dir.
    let session_id_is_safe = !session_id.is_empty()
        && !session_id.contains('/')
        && !session_id.contains('\\')
        && session_id != "."
        && session_id != "..";
    if session_id_is_safe {
        if let Ok(runtime_dir) = crate::test_profile::runtime_dir() {
            let html_dir = runtime_dir.join("sessions").join(&session_id);
            match std::fs::create_dir_all(&html_dir) {
                Ok(()) => {
                    let html_path = html_dir.join("out.html");
                    let markdown_path = html_dir.join("out.md");
                    let artifacts_dir = html_dir.join("artifacts");
                    let _ = std::fs::create_dir_all(&artifacts_dir);
                    env_map.insert(
                        "MYCMUX_HTML_OUT".to_string(),
                        html_path.to_string_lossy().to_string(),
                    );
                    env_map.insert(
                        "MYCMUX_MARKDOWN_OUT".to_string(),
                        markdown_path.to_string_lossy().to_string(),
                    );
                    env_map.insert(
                        "MYCMUX_ARTIFACTS_DIR".to_string(),
                        artifacts_dir.to_string_lossy().to_string(),
                    );
                }
                Err(err) => {
                    eprintln!(
                        "[mycmux] failed to create sidetab dir {}: {err}",
                        html_dir.display()
                    );
                }
            }
        }
    } else {
        eprintln!("[mycmux] skipping sidetab for unsafe session_id: {session_id:?}");
    }
    // Canonical pane/tab identity for launcher.sh session tracking. The pane
    // session id is the create_session argument itself (the mapping filename
    // launcher.sh writes under ~/.mycmux/pane-sessions/), so re-injecting it
    // here cannot be forged — same pattern as MYCMUX_HTML_OUT above.
    if session_id_is_safe {
        env_map.insert("MYCMUX_PANE_SESSION_ID".to_string(), session_id.clone());
    }
    if let Ok(runtime_dir) = crate::test_profile::runtime_dir() {
        env_map.insert(
            "MYCMUX_RUNTIME_DIR".to_string(),
            runtime_dir.to_string_lossy().to_string(),
        );
    }
    if crate::test_profile::is_active() {
        env_map.insert("MYCMUX_TEST_PROFILE".to_string(), "1".to_string());
    }
    if let Some(tab_id) = incoming_tab_id {
        if is_uuid_like(&tab_id) {
            env_map.insert("MYCMUX_TAB_ID".to_string(), tab_id);
        }
    }
    if incoming_launcher_done {
        env_map.insert("__CMUX_LAUNCHER_DONE".to_string(), "1".to_string());
    }
    // macOS hands a Finder/Dock-launched app launchd's PATH, which holds none
    // of the agents. See `commands::shell::login_shell_path`.
    #[cfg(target_os = "macos")]
    if !env_map.contains_key("PATH") {
        if let Some(path) = crate::commands::shell::login_shell_path(&app_handle) {
            env_map.insert("PATH".to_string(), path.to_string());
        }
    }
    if !reattach {
        codex_restore::disable_startup_update_check(&requested_command, &mut args);
    }
    let command = prepare_spawn_command(&requested_command, &mut args);
    if let Some(kind) = launch_kind_for_agent(&requested_command, &args) {
        env_map.insert("MYCMUX_LAUNCH_KIND".to_string(), kind.to_string());
    }
    if let Some(verified) = verified_list {
        mark_list_resume(&mut env_map, verified.codex_home.as_deref())?;
    }
    // A launcher pane that starts the plain shell instead of the launcher looks
    // identical on screen to one whose CLI exited instantly, and the frontend
    // decides the command, so record what was actually spawned: it is the one
    // line that separates "the launcher never ran" from "the CLI failed".
    if let Some(target) = env_map.get("MYCMUX_LAUNCH_TARGET") {
        if codex_restore && target == "codex" { codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "dispatch", "launcher"); }
        else { crate::diag::warn(
            "launch",
            &format!("target={target} command={command} args={args:?}"),
        ); }
    }
    inject_osc7_hook(&command, &mut args, &mut env_map);
    let command = if env_map.contains_key(crate::claude_launch::PROFILE_KEY) {
        claude_launch::isolated_launcher(&command, &mut args, &crate::test_profile::runtime_dir()?)?
    } else { command };
    inject_no_color_for_agy(&command, &mut env_map);
    if should_trust_claude_workspace(&requested_command, &env_map) {
        if let Some(trusted_cwd) = launch_cwd.as_deref() {
            if let Err(error) = ensure_claude_project_trusted(trusted_cwd) {
                eprintln!("[claude] failed to mark workspace trusted: {error}");
            }
        }
    }
    write_launch_session_mapping(&session_id, &env_map);
    // Explicit argv resumes need an identity immediately too: the monitor may
    // not have observed this new PTY when a subsequent create checks owners.
    if !reattach && !env_map.contains_key("MYCMUX_SESSION_ID") {
        if let Some(request) = requested_conversation(&requested_command, &args, &env_map) {
            write_session_mapping_file(&session_id, &request.kind, &request.agent_session_id)?;
        }
    }
    let command = if let Some(mut fresh_args) = codex_executable.as_ref().filter(|_| !codex_report_unavailable && account_context.is_none()).and_then(|exe| exe.fresh_args()) {
        codex_restore::disable_startup_update_check(&requested_command, &mut fresh_args);
        let fresh_command = prepare_spawn_command(&requested_command, &mut fresh_args);
        wrap_codex_restore(&command, &mut args, &fresh_command, &fresh_args)
    } else if restore_notice {
        wrap_restore_notice(&command, &mut args)
    } else {
        command
    };
    let launch_conversation = fresh_grok.or_else(|| requested_conversation(&requested_command, &args, &env_map));
    #[cfg(feature = "e2e")]
    {
        let capture_env = env_map.iter()
            .filter(|(key, _)| !key.eq_ignore_ascii_case("CLAUDE_CODE_OAUTH_TOKEN"))
            .filter(|(key, _)| !crate::cli_accounts::account_homes::HOME_ENV_KEYS.iter().any(|name| key.eq_ignore_ascii_case(name)))
            .map(|(key, value)| (key.clone(), value.clone())).collect();
        codex_restore_harness::capture_launch(&session_id, &command, &args, &capture_env);
    }
    invalidate_codex_restore_notice(&app_handle, &session_id);
    let created = state.session_manager.create(
        session_id.clone(),
        &command,
        &args,
        cols,
        rows,
        on_data,
        || app_handle.clone(),
        launch_cwd,
        Some(env_map),
        state.metadata_store.clone(),
        state.scrollback_dir.get().map(PathBuf::as_path),
        background_only,
        &attach_origin,
        &attachment_context,
        &attachment_window,
    );
    if codex_restore && created.is_err() { codex_restore_diag(&session_id, restore_tab_id.as_deref(), codex_requested_id.as_deref(), "spawn-failure", "pty-spawn-failed"); }
    if let Some(login_id) = incoming_login_id.as_deref().filter(|_| !reattach) {
        crate::cli_accounts::account_homes::finish_login_launch(login_id, created.is_ok());
        if created.is_err() { app_handle.state::<crate::cli_accounts::login_watch::LoginRegistry>().request_cancel(login_id); }
    }
    pending_conversation.finish(created)?;
    if let Some(context) = account_context.as_mut() { context.commit(); }
    if !reattach {
        if let Some((base, evidence)) = pending_account_evidence {
            let profile_id = evidence.profile_id.clone();
            crate::cli_accounts::tab_evidence::remember(&base, &session_id, evidence, |id| state.session_manager.is_alive(id));
            let _ = app_handle.emit("tab-account-evidence-updated", serde_json::json!({ "profile_id": profile_id }));
        }
    }
    if !reattach {
        if let Some(request) = launch_conversation {
            state.session_manager.remember_requested_conversation(&session_id, &request.kind, &request.agent_session_id);
        }
    }
    // Create, kill and attachment share this gate through publication.
    // Release before report registration/delivery.
    let active_epoch = state.session_manager.session_observation(&session_id).map(|value| value.0);
    let codex_epoch = (!reattach && codex_restore).then_some(active_epoch).flatten();
    #[cfg(feature = "e2e")]
    codex_restore_harness::publication_checkpoint(&session_id, "create-publish");
    publish_codex_restore_epoch(&app_handle, &session_id, active_epoch);
    drop(creation_guard);
    #[cfg(feature = "e2e")]
    codex_restore_harness::after_native_create(&session_id, codex_generation.as_deref());
    if !reattach && codex_restore {
        if let (Some(epoch), Some(generation)) = (codex_epoch, codex_generation) {
            let context = codex_restore::RestoreReportContext::new(epoch, generation, restore_tab_id, codex_requested_id);
            if codex_report_unavailable {
                codex_restore::emit_notice(&app_handle, &session_id, &context, "report-unavailable");
            } else {
                codex_restore::watch_report(app_handle.clone(), state.session_manager.clone(), session_id.clone(), context);
            }
        }
    }
    crate::perf_timeline::mark("session.create.done", Some(&session_id));
    if let Some((session_epoch, _)) = state.session_manager.session_observation(&session_id) {
        state.session_state_store.ingest(
            session_id,
            crate::session_state::Evidence::socket_lifecycle(
                crate::session_state::unix_epoch_millis(),
                session_epoch,
                crate::session_state::Lifecycle::Alive,
            ),
        );
    }
    Ok(attachment_context)
}

// Notification freshness only; not an identity/save reader or authority.
#[tauri::command(async)]
pub async fn get_codex_restore_epoch(state: State<'_, AppState>, session_id: String) -> Result<Option<u64>, String> {
    let manager = state.session_manager.clone();
    crate::util::task::run_blocking("codex_restore_epoch", move || {
        #[cfg(feature = "e2e")]
        codex_restore_harness::publication_checkpoint(&session_id, "epoch-enter");
        let gate = codex_restore_lifecycle_gate(&session_id);
        let _guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        Ok(manager.session_observation(&session_id).map(|value| value.0))
    }).await
}

#[cfg(target_os = "windows")]
pub(crate) fn prepare_spawn_command(command: &str, args: &mut Vec<String>) -> String {
    let Some(resolved) = resolve_windows_command(command) else {
        return command.to_string();
    };
    let extension = resolved
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let resolved_command = resolved.to_string_lossy().to_string();
    // Both Windows spawn paths handle batch files at the command-line boundary:
    // std::process::Command uses its batch rules and ConPTY uses its cmd builder.
    if !matches!(extension.as_str(), "cmd" | "bat") {
        force_utf8_codepage_for_interactive_shell(&resolved_command, args);
    }
    resolved_command
}

#[cfg(not(target_os = "windows"))]
pub(crate) fn prepare_spawn_command(command: &str, _args: &mut Vec<String>) -> String {
    command.to_string()
}

#[cfg(target_os = "windows")]
fn resolve_windows_command(command: &str) -> Option<std::path::PathBuf> {
    let command_path = Path::new(command);
    let has_separator = command.contains(['/', '\\']);
    if has_separator {
        return resolve_windows_command_candidate(command_path);
    }

    let path_env = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_env) {
        if let Some(resolved) = resolve_windows_command_candidate(&dir.join(command)) {
            return Some(resolved);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn resolve_windows_command_candidate(path: &Path) -> Option<std::path::PathBuf> {
    if path.extension().is_some() && path.is_file() {
        return Some(path.to_path_buf());
    }

    for extension in ["cmd", "exe", "bat", "com"] {
        let candidate = path.with_extension(extension);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

#[cfg(target_os = "windows")]
fn force_utf8_codepage_for_interactive_shell(command: &str, args: &mut Vec<String>) {
    let leaf = Path::new(command)
        .file_stem()
        .and_then(|value| value.to_str())
        .unwrap_or(command)
        .to_ascii_lowercase();
    match leaf.as_str() {
        "bash" | "sh" if args.is_empty() || args.as_slice() == ["-i"] => {
            let executable = leaf;
            *args = vec![
                "-c".to_string(),
                format!("chcp.com 65001 >/dev/null 2>&1; exec {executable} -i"),
            ];
        }
        "bash" | "sh" => {
            if let Some(command_index) = args.iter().position(|arg| arg == "-c") {
                if let Some(script) = args.get_mut(command_index + 1) {
                    if !script.contains("chcp.com 65001") {
                        *script = format!("chcp.com 65001 >/dev/null 2>&1; {script}");
                    }
                }
            }
        }
        "powershell" | "pwsh" if args.is_empty() => {
            *args = vec![
                "-NoExit".to_string(),
                "-Command".to_string(),
                "chcp.com 65001 > $null; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding; [Console]::InputEncoding = New-Object System.Text.UTF8Encoding".to_string(),
            ];
        }
        "cmd" if args.is_empty() => {
            *args = vec![
                "/d".to_string(),
                "/k".to_string(),
                "chcp.com 65001 >nul".to_string(),
            ];
        }
        _ => {}
    }
}

// Only a direct launch can use its imported transcript as a temporary resume target.
pub(crate) fn codex_fork_copy<'a>(command: &str, args: &'a [String]) -> Option<&'a str> {
    if command_leaf(&command.to_ascii_lowercase()) != "codex" {
        return None;
    }
    crate::pty::monitor::codex_fork_source(args).filter(|id| args.last().is_some_and(|last| last == *id))
}

fn command_leaf(command: &str) -> &str {
    let leaf = command.rsplit(['/', '\\']).next().unwrap_or(command);
    leaf.strip_suffix(".exe")
        .or_else(|| leaf.strip_suffix(".cmd"))
        .or_else(|| leaf.strip_suffix(".bat"))
        .or_else(|| leaf.strip_suffix(".com"))
        .unwrap_or(leaf)
}

// An explicit picker must stay unbound until Grok reports which conversation was chosen.
fn prepare_grok_resume_target(env: &mut HashMap<String, String>) -> bool {
    if env.contains_key("MYCMUX_HANDOFF")
        || env.get("MYCMUX_SESSION_ID").is_some_and(|id| !id.trim().is_empty())
    {
        return false;
    }
    if env.get("MYCMUX_RESUME").is_some_and(|kind| kind == "grok")
        && env.get("MYCMUX_LAUNCH_TARGET").is_none_or(|t| t == "grok" || t == "grok-resume")
    {
        env.remove("MYCMUX_RESUME");
        env.remove("MYCMUX_SESSION_ID");
        env.remove("MYCMUX_AGENT_KIND");
        env.insert("MYCMUX_LAUNCH_TARGET".into(), "grok-resume".into());
        return false;
    }
    if env.get("MYCMUX_LAUNCH_TARGET").is_some_and(|target| target == "grok-resume") {
        env.remove("MYCMUX_SESSION_ID");
        return true;
    }
    false
}

fn grok_tab_ids(
    tabs: Vec<crate::session_state::seat_inputs::SeatTab>,
    requester: &str,
    mapped: impl FnOnce(Vec<String>) -> Vec<String>,
) -> std::collections::HashSet<String> {
    let mut ids = std::collections::HashSet::new();
    let mut pending = Vec::new();
    for tab in tabs {
        if tab.session_id == requester || tab.agent_kind.as_deref().is_some_and(|kind| kind != "grok") {
            continue;
        }
        if let Some(id) = tab.agent_session_id.filter(|value| !value.is_empty()) {
            ids.insert(id);
        } else {
            pending.push(tab.tab_id);
        }
    }
    // Mapping files outlive closed tabs. Only consult them for tabs still listed.
    ids.extend(mapped(pending));
    ids
}

fn claim_recent_grok(
    candidates: Vec<Vec<String>>,
    env: &mut HashMap<String, String>,
    requester: &str,
    owners: impl FnMut() -> Vec<Owner>,
) -> Result<Option<LaunchClaim<'static>>, String> {
    if let Some((id, claim)) = LaunchClaim::acquire_recent_grok(candidates, requester, owners)? {
        env.remove("MYCMUX_LAUNCH_TARGET");
        env.insert("MYCMUX_RESUME".into(), "grok".into());
        env.insert("MYCMUX_AGENT_KIND".into(), "grok".into());
        env.insert("MYCMUX_SESSION_ID".into(), id);
        return Ok(Some(claim));
    }
    env.remove("MYCMUX_SESSION_ID");
    env.insert("MYCMUX_LAUNCH_TARGET".into(), "grok".into());
    Ok(None)
}

fn bind_direct_grok_continue(
    args: &mut Vec<String>, index: usize, env: &mut HashMap<String, String>,
    root: Option<&agent_restore::GrokSessions>,
) {
    let identity = if let Some(id) = env.get("MYCMUX_SESSION_ID") {
        ["--resume".into(), id.clone()]
    } else {
        // A fresh id belongs in argv only; a restore check would reject it.
        env.remove("MYCMUX_LAUNCH_TARGET");
        ["--session-id".into(), agent_restore::fresh_grok_id(root, None)]
    };
    args.splice(index..=index, identity);
}

// A verified unused tab requests a new id. Without a backend assignment the
// launcher can reuse the tab id, which may be the abandoned conversation id.
fn needs_fresh_grok_launcher_id(env: &HashMap<String, String>, recovering: bool) -> bool {
    env.get("MYCMUX_LAUNCH_TARGET").is_some_and(|target| target == "grok")
        && !env.contains_key("MYCMUX_RESUME")
        && (recovering || (!env.contains_key("MYCMUX_AGENT_KIND") && !env.contains_key("MYCMUX_HANDOFF")
            && env.get("MYCMUX_SESSION_ID").is_some_and(|id| is_uuid_like(id))))
}

// Only a backend-assigned fallback can stand in for a launch with no resume argv.
fn set_fresh_grok_launcher_id(env: &mut HashMap<String, String>, root: Option<&agent_restore::GrokSessions>) -> Conversation {
    let id = agent_restore::fresh_grok_id(root, None);
    env.insert("MYCMUX_AGENT_KIND".into(), "grok".into());
    env.insert("MYCMUX_SESSION_ID".into(), id.clone());
    Conversation { kind: "grok".into(), agent_session_id: id }
}

// A command-line continue needs the same account and ownership checks as the launcher.
fn prepare_direct_grok(args: &mut Vec<String>, root: Option<&agent_restore::GrokSessions>, tab: Option<&str>) -> Option<usize> {
    let flags = args.split(|arg| arg == "--").next().unwrap_or_default();
    if crate::agent_state::is_noninteractive_agent("grok", flags)
        || flags.iter().any(|arg| matches!(arg.split('=').next(),
            Some("--resume" | "--fork-session" | "--fork" | "--single" |
                "--prompt-file" | "--prompt-json" | "--version" | "--help" | "-r" | "-s")))
    {
        return None;
    }
    if let Some(index) = flags.iter().position(|arg| matches!(arg.as_str(), "--continue" | "-c")) {
        return (!flags.iter().any(|arg| arg == "--session-id" || arg.starts_with("--session-id="))).then_some(index);
    }
    if !flags.iter().any(|arg| arg == "--no-alt-screen")
        || flags.iter().any(|arg| arg.starts_with("--continue=")) { return None; }
    if let Some(index) = flags.iter().position(|arg| arg == "--session-id") {
        if let Some(id) = args.get_mut(index + 1).filter(|value| is_uuid_like(value)) {
            *id = agent_restore::fresh_grok_id(root, Some(id.as_str()));
        }
    } else if let Some(index) = flags.iter().position(|arg| arg.starts_with("--session-id=")) {
        if let Some(id) = args[index].strip_prefix("--session-id=").filter(|id| is_uuid_like(id)) {
            let fresh = agent_restore::fresh_grok_id(root, Some(id));
            args[index] = format!("--session-id={fresh}");
        }
    } else {
        // Options must precede the optional first prompt.
        args.splice(..0, ["--session-id".into(), agent_restore::fresh_grok_id(root, tab)]);
    }
    None
}

fn launch_kind_for_agent(command: &str, args: &[String]) -> Option<&'static str> {
    let leaf = command_leaf(command);
    let is_resume = match leaf.to_ascii_lowercase().as_str() {
        "claude" | "claude-codex" | "grok" => args.iter().any(|arg| {
            matches!(arg.as_str(), "--resume" | "--continue")
                || arg.starts_with("--resume=")
        }),
        "codex" => args.iter().any(|arg| arg == "resume"),
        _ => return None,
    };
    Some(if is_resume { "resume" } else { "new" })
}

// Keep explicit saved values, without supplying a model or effort default.
fn claude_launch_spec_args(args: &[String]) -> Vec<String> {
    let mut values = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if matches!(arg.as_str(), "--model" | "--effort") {
            if let Some(value) = iter.next() {
                values.extend([arg.clone(), value.clone()]);
            }
        } else if arg.starts_with("--model=") || arg.starts_with("--effort=") {
            values.push(arg.clone());
        }
    }
    values
}

/// A model or effort value is only put on a command line when it cannot be
/// read as a flag or as shell syntax: an alphanumeric first byte, then
/// `A-Za-z0-9._/-`, at most 128 bytes. `/` is allowed because claude-codex
/// names an OpenRouter model by its gateway picker id
/// (`anthropic/gateway/fcc/open_router/x-ai/grok-4.3`); it is not special to
/// either shell. Mirrors `LAUNCH_SPEC_VALUE` in src/lib/agentCatalog.ts,
/// `Get-MycmuxLaunchSpecValue` in launcher.ps1 and `__launch_spec_value` in
/// launcher.sh.
pub(crate) fn is_launch_spec_value(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value.as_bytes()[0].is_ascii_alphanumeric()
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._/-".contains(&byte))
}

const LIST_RESUME: &str = "list-resume";

const CODEX_LIST_SOURCE: &str = "MYCMUX_CODEX_LIST_SOURCE";

// Ordinary list requests are one-shot. Only a Codex tab from a separate store
// retains its source so a restart cannot silently fall back to the default home.
fn validate_list_resume(
    env: &HashMap<String, String>,
    cwd: Option<&str>,
    check: impl FnOnce(&str, &str, &str, Option<&Path>) -> Result<ListSession, crate::session_list::OpenCheck>,
) -> Result<Option<ListSession>, String> {
    use crate::session_list::OpenCheck;
    let kind = env.get("MYCMUX_RESUME").map(String::as_str).unwrap_or_default();
    let source = env.get(CODEX_LIST_SOURCE).filter(|_| kind == "codex").map(Path::new);
    if env.get("MYCMUX_LAUNCH_KIND").map(String::as_str) != Some(LIST_RESUME) && source.is_none() {
        return Ok(None);
    }
    let id = env.get("MYCMUX_SESSION_ID").map(String::as_str).unwrap_or_default();
    if env.contains_key("MYCMUX_LAUNCH_ACCOUNT") || env.contains_key("MYCMUX_CLI_LOGIN_ID") {
        return Err(OpenCheck::AccountMismatch.message(kind).to_owned());
    }
    if env.contains_key("MYCMUX_HANDOFF") || env.contains_key("MYCMUX_LAUNCH_TARGET")
        || env.get("MYCMUX_AGENT_KIND").is_some_and(|value| value != kind)
        || !is_agent_session_kind(kind) || !is_uuid_like(id)
    {
        return Err(OpenCheck::MissingRecord.message(kind).to_owned());
    }
    let verified = check(kind, id, cwd.unwrap_or_default(), source)
        .map_err(|error| error.message(kind).to_owned())?;
    if source.is_some() && verified.codex_home.is_none() {
        return Err(OpenCheck::MissingRecord.message(kind).to_owned());
    }
    Ok(Some(verified))
}

// Only restore backend-owned values after sanitizing the frontend's environment.
fn mark_list_resume(env: &mut HashMap<String, String>, home: Option<&Path>) -> Result<(), String> {
    env.insert("MYCMUX_LAUNCH_KIND".into(), LIST_RESUME.into());
    if env.get("MYCMUX_RESUME").is_some_and(|kind| kind == "codex") {
        if let Some(home) = home {
            let value = home.to_str().ok_or_else(|| {
                crate::session_list::OpenCheck::MissingRecord.message("codex").to_owned()
            })?;
            env.insert("CODEX_HOME".into(), value.into());
        }
    }
    Ok(())
}

/// Launch targets are fixed identifiers, never user command text.
fn validate_terminal_shell_launch(env: &mut HashMap<String, String>) -> Result<(), String> {
    env.retain(|key, _| !["MYCMUX_LAUNCH_TARGET", "MYCMUX_LAUNCH_COMMAND"].iter()
        .any(|canonical| key != *canonical && key.eq_ignore_ascii_case(canonical)));
    if let Some(target) = env.get("MYCMUX_LAUNCH_TARGET") {
        if !matches!(target.as_str(), "shell" | "claude" | "codex" | "claude-codex" | "grok"
            | "hermes" | "omp" | "cursor" | "agy" | "gemini" | "antigravity" | "aider"
            | "claude-resume" | "codex-resume" | "claude-codex-resume" | "grok-resume" | "agy-resume"
            | "claude-codex-open" | "fcc" | "fcc-claude" | "custom" | "chatgpt"
            | "web-chatgpt" | "web-gemini" | "gemini-web" | "web-grok" | "grok-web"
            | "web-claude" | "claude-web" | "claude-ai" | "web-notebooklm" | "notebooklm"
            | "web-browser" | "web-dots" | "app-grokbot") {
            return Err("Invalid launcher target".into());
        }
    }
    if let Some(command) = env.get("MYCMUX_LAUNCH_COMMAND") {
        if env.get("MYCMUX_LAUNCH_TARGET").map(String::as_str) != Some("shell")
            || command.trim().is_empty() || command.encode_utf16().count() > 4096
            || command.chars().any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}')) {
            // Never include the command in an error or diagnostic.
            return Err("Terminal command must be one line of at most 4096 characters".into());
        }
    }
    Ok(())
}

fn normalize_claude_launch_args(args: &mut Vec<String>, env: &HashMap<String, String>) {
    let mut normalized = Vec::new();
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        match arg.as_str() {
            "--permission-mode" => { iter.next(); }
            "--dangerously-skip-permissions" | "--allow-dangerously-skip-permissions" => {}
            _ if arg.starts_with("--permission-mode=") => {}
            _ => normalized.push(arg.clone()),
        }
    }
    normalized.extend([
        "--allow-dangerously-skip-permissions".to_string(),
        "--permission-mode".to_string(),
        "auto".to_string(),
    ]);
    for (key, flag) in [("MYCMUX_LAUNCH_MODEL", "--model"), ("MYCMUX_LAUNCH_EFFORT", "--effort")] {
        let Some(value) = env.get(key).map(|value| value.trim()).filter(|value| is_launch_spec_value(value))
        else { continue };
        if !normalized.iter().any(|arg| arg == flag || arg.starts_with(&format!("{flag}="))) {
            normalized.extend([flag.to_string(), value.to_string()]);
        }
    }
    *args = normalized;
}

/// Launcher requests carry the one-shot flag to the script. Explicit Claude
/// argv (for example a full savepoint join) goes straight to the executable.

/// A restored Claude pane resumes at the effort its conversation last ran at.
///
/// Claude Code brings the model back from the transcript on `--resume` but
/// takes the effort from the shared settings default, and `/effort max` is
/// never saved there, so a pane that ran at `max` would come back at the
/// default. The level read from the transcript goes into
/// `MYCMUX_LAUNCH_EFFORT`, which `normalize_claude_launch_args` (direct
/// launch) and launcher.ps1 / launcher.sh (launcher resume) already turn into
/// `--effort`. Only a Claude or claude-codex
/// resume is looked at (the wrapper would otherwise run a GPT model at its own
/// default), and an effort the caller chose, in the env or on the command line,
/// is left alone. `lookup` is `last_claude_effort` outside tests.
fn inherit_claude_resume_effort<F>(
    args: &[String],
    env: &mut HashMap<String, String>,
    cwd: Option<&str>,
    lookup: F,
) where
    F: FnOnce(&str, Option<&str>, &str) -> Option<String>,
{
    let Some(kind) = env
        .get("MYCMUX_RESUME")
        .filter(|kind| matches!(kind.as_str(), "claude" | "claude-codex"))
        .cloned()
    else {
        return;
    };
    if kind == "claude-codex" && agent_restore::wrapper_store_overridden(env) {
        return;
    }
    let effort_in_env = env
        .get("MYCMUX_LAUNCH_EFFORT")
        .is_some_and(|value| !value.trim().is_empty());
    let effort_in_args = args
        .iter()
        .any(|arg| arg == "--effort" || arg.starts_with("--effort="));
    if effort_in_env || effort_in_args {
        return;
    }
    let Some(session_id) = env
        .get("MYCMUX_SESSION_ID")
        .filter(|id| is_uuid_like(id))
        .cloned()
    else {
        return;
    };
    let Some(effort) = lookup(&kind, cwd, &session_id) else {
        return;
    };
    crate::diag::log(&format!(
        "[restore] {kind} session {session_id} resumes at effort {effort} (last reply in transcript)"
    ));
    env.insert("MYCMUX_LAUNCH_EFFORT".to_string(), effort);
}

// Print through the PTY itself, so release builds and terminal scrollback retain
// the warning. Arguments stay separate from shell code (literal-quoted on Windows).
fn wrap_restore_notice(command: &str, args: &mut Vec<String>) -> String {
    #[cfg(target_os = "windows")]
    {
        let quote = |value: &str| format!("'{}'", value.replace('\'', "''"));
        let invocation = std::iter::once(command).chain(args.iter().map(String::as_str))
            .map(quote).collect::<Vec<_>>().join(" ");
        *args = vec!["-NoLogo".into(), "-NoProfile".into(), "-Command".into(), format!(
            "Write-Host '  前の会話を開けませんでした。新しい会話を始めます。'; & {invocation}; exit $LASTEXITCODE"
        )];
        "powershell.exe".to_string()
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut wrapped = vec![
            "-c".to_string(),
            "printf '%s\\n' '  前の会話を開けませんでした。新しい会話を始めます。'; exec \"$@\"".to_string(),
            "mycmux-restore".to_string(), command.to_string(),
        ];
        wrapped.append(args);
        *args = wrapped;
        "/bin/sh".to_string()
    }
}

fn apply_agent_restore_fallback_args(command: &str, args: &mut Vec<String>, kind: &str) {
    let leaf = command_leaf(command).to_ascii_lowercase();
    match (leaf.as_str(), kind) {
        ("claude", "claude") => {
            let launch_spec = claude_launch_spec_args(args);
            *args = vec![
                "--allow-dangerously-skip-permissions".to_string(),
                "--permission-mode".to_string(),
                "auto".to_string(),
            ];
            args.extend(launch_spec);
        }
        ("codex", "codex") => {
            *args = vec!["--no-alt-screen".to_string()];
        }
        ("claude-codex", "claude-codex") => *args = Vec::new(),
        ("grok", "grok") => {
            *args = vec![
                "--no-alt-screen".into(), "--session-id".into(), uuid::Uuid::new_v4().to_string(),
                "--permission-mode".into(), "auto".into(),
            ];
        }
        _ => {}
    }
}

#[derive(Debug, PartialEq, Eq)]
enum AgentRestoreRecovery {
    RequestedValid,
    /// Nothing was ever written under the saved id, so there is no
    /// conversation to lose: start a new one under that same id.
    FreshUnderRequestedId,
    Downgrade,
}

fn apply_agent_restore_recovery_args(
    command: &str,
    args: &mut Vec<String>,
    kind: &str,
    requested_session_id: &str,
    _fallback_session_ids: &[String],
    cwd: Option<&str>,
) -> AgentRestoreRecovery {
    apply_agent_restore_recovery_args_with(
        command,
        args,
        kind,
        requested_session_id,
        _fallback_session_ids,
        cwd,
        |kind, session_id, cwd| {
            // Only a missing wrapper transcript fails a claude-codex restore.
            kind != "claude-codex" && !(kind == "claude" && (session_id.trim().is_empty()
                || cwd.is_some_and(|value| !Path::new(value).is_dir())))
                && can_restore_agent_session(kind, session_id, cwd)
        },
    )
}

fn apply_agent_restore_recovery_args_with<F>(
    command: &str,
    args: &mut Vec<String>,
    kind: &str,
    requested_session_id: &str,
    _fallback_session_ids: &[String],
    cwd: Option<&str>,
    mut can_restore: F,
) -> AgentRestoreRecovery
where
    F: FnMut(&str, &str, Option<&str>) -> bool,
{
    if can_restore(kind, requested_session_id, cwd) {
        return AgentRestoreRecovery::RequestedValid;
    }
    // A Claude pane that was never typed into has no transcript anywhere —
    // which is exactly why the check above failed. Starting a fresh session
    // with a *new* id used to strand it: the tab and the launcher mapping kept
    // pointing at the id nobody would ever write, so the conversation the user
    // then had was never tracked and every restart said it could not be
    // restored. Claude takes `--session-id`, so the pane can simply start
    // under the id it was already carrying.
    if kind == "claude"
        && is_uuid_like(requested_session_id)
        && cwd.is_some_and(|value| Path::new(value).is_dir())
    {
        apply_claude_pinned_id_args(command, args, requested_session_id);
        return AgentRestoreRecovery::FreshUnderRequestedId;
    }
    apply_agent_restore_fallback_args(command, args, kind);
    AgentRestoreRecovery::Downgrade
}

/// Take the resume request off a restore that cannot happen. A launcher pane
/// is told which agent to start instead, or it falls back to its menu.
fn drop_missing_resume(env: &mut HashMap<String, String>, command: &str, kind: &str) {
    if !command_leaf(command).eq_ignore_ascii_case(kind) {
        env.insert("MYCMUX_LAUNCH_TARGET".to_string(), kind.to_string());
    }
    env.remove("MYCMUX_SESSION_ID");
    env.remove("MYCMUX_RESUME");
}

/// The agent whose CLI this session starts itself, so its hooks need a grant
/// from here. A launcher asks for one per agent it starts, and the Codex
/// restore supervisor does the same.
fn direct_hook_provider(command: &str, codex_restore: bool) -> Option<crate::agent_state::Provider> {
    use crate::agent_state::Provider;
    match command_leaf(&command.to_ascii_lowercase()) {
        "claude" | "claude-codex" => Some(Provider::Claude),
        "grok" => Some(Provider::Grok),
        "codex" if !codex_restore => Some(Provider::Codex),
        _ => None,
    }
}

// Each request is bounded by the hook service's 500 ms deadline.
fn grant_direct_hook_capability(
    env: &mut HashMap<String, String>,
    command: &str,
    codex_restore: bool,
    tab_id: Option<&str>,
    mut issue: impl FnMut(crate::agent_state::Provider) -> Result<String, &'static str>,
) {
    let Some(provider) = direct_hook_provider(command, codex_restore) else { return };
    // A full queue may reject a launch immediately. Count time already spent waiting.
    let started = std::time::Instant::now();
    let mut reason = "unavailable";
    for attempt in 0..2 {
        if attempt == 1 {
            if let Some(wait) = std::time::Duration::from_millis(300).checked_sub(started.elapsed()) {
                std::thread::sleep(wait);
            }
        }
        reason = match issue(provider) {
            Ok(capability) if !capability.trim().is_empty() => {
                env.insert("MYCMUX_HOOK_CAP".to_string(), capability);
                return;
            }
            Ok(_) => "invalid",
            Err("queue_dropped" | "unavailable") => "unavailable",
            Err(_) => "rejected",
        };
    }
    let tab = tab_id.filter(|id| is_uuid_like(id)).unwrap_or("unknown");
    crate::diag::warn("hook", &format!("tab={tab} reason={reason}"));
}

/// Start Claude under a given id rather than resuming it.
///
/// Only meaningful when the command is Claude itself; a launcher command
/// (`bash -i -c …`) keeps its arguments and decides inside the script, which is
/// where it can also write the pane mapping.
fn apply_claude_pinned_id_args(command: &str, args: &mut Vec<String>, session_id: &str) {
    if !command_leaf(command).eq_ignore_ascii_case("claude") {
        return;
    }
    let launch_spec = claude_launch_spec_args(args);
    *args = vec![
        "--allow-dangerously-skip-permissions".to_string(),
        "--permission-mode".to_string(),
        "auto".to_string(),
        "--session-id".to_string(),
        session_id.to_string(),
    ];
    args.extend(launch_spec);
}

fn should_trust_claude_workspace(command: &str, env: &HashMap<String, String>) -> bool {
    // A pane launched with CLAUDE_CONFIG_DIR reads its config from the staging
    // directory. Writing trust into the live ~/.claude.json has no effect there
    // and only rewrites the file, which makes live_sync re-capture for nothing.
    if env.contains_key("CLAUDE_CONFIG_DIR") {
        return false;
    }
    let kind = env
        .get("MYCMUX_AGENT_KIND")
        .or_else(|| env.get("MYCMUX_RESUME"))
        .map(|value| value.as_str());
    kind == Some("claude") || command_leaf(command).eq_ignore_ascii_case("claude")
}

pub(crate) fn resolve_launch_cwd(cwd: Option<&str>) -> Option<String> {
    if let Some(value) = cwd.filter(|value| !value.trim().is_empty()) {
        return Some(value.to_string());
    }
    dirs::home_dir().map(|path| path.to_string_lossy().to_string())
}

/// Last-line defense against MYCMUX_* env pollution leaking into a freshly
/// spawned PTY child.
///
/// `validate_agent_restore_request` only rejects *invalid* resume payloads — it
/// will happily pass through `MYCMUX_RESUME=1` on its own (no MYCMUX_SESSION_ID),
/// or stray `MYCMUX_PANE_SESSION_ID` / `__CMUX_LAUNCHER_DONE` left over from
/// persistence or parent shells. Any of those reaching the child triggers
/// unintended agent auto-resume / kind detection.
///
/// Strategy:
///   - If the payload looks like a *legitimate* resume (`MYCMUX_SESSION_ID` +
///     a recognized kind in `MYCMUX_RESUME` / `MYCMUX_AGENT_KIND`) or a
///     legitimate handoff (`MYCMUX_HANDOFF` + `MYCMUX_HANDOFF_FROM_SESSION`),
///     keep the resume / handoff payload and only strip pane-internal bookkeeping
///     (`MYCMUX_PANE_SESSION_ID`, `MYCMUX_TAB_ID`, `__CMUX_LAUNCHER_DONE`).
///   - Otherwise strip *every* MYCMUX_* and `__CMUX_LAUNCHER_DONE`.
///
/// Pane bookkeeping is stripped here but `create_session` re-injects canonical
/// values afterwards (`MYCMUX_PANE_SESSION_ID` = the session_id argument,
/// `MYCMUX_TAB_ID` = the frontend value when UUID-shaped, `__CMUX_LAUNCHER_DONE`
/// when the frontend explicitly sent "1") — launcher.sh session tracking
/// depends on them.
///
/// Keep this list in sync with `lib.rs::run()` startup `remove_var` and the
/// frontend `EPHEMERAL_LAUNCH_ENV_KEYS` set in `SocketListener.tsx`.
pub(crate) fn sanitize_launch_env(env: &mut HashMap<String, String>) {
    const ALWAYS_INTERNAL: &[&str] = &[
        "CLAUDE_CODE_OAUTH_TOKEN",
        "CODEX_HOME",
        "GROK_HOME",
        "CODEX_SQLITE_HOME",
        "GROK_AUTH_PATH",
        "MYCMUX_GROK_KEEPALIVE",
        "GROK_LEADER_SOCKET",
        "MYCMUX_ACCOUNT_HOME_KIND",
        "MYCMUX_CLI_LOGIN_ID",
        "MYCMUX_PANE_SESSION_ID",
        "MYCMUX_TAB_ID",
        "__CMUX_LAUNCHER_DONE",
        // Always stripped so frontend/parent-shell cannot forge a path. The
        // canonical absolute value is re-injected by create_session below.
        "MYCMUX_HTML_OUT",
        "MYCMUX_MARKDOWN_OUT",
        "MYCMUX_ARTIFACTS_DIR",
        "MYCMUX_RUNTIME_DIR",
        "MYCMUX_TEST_PROFILE",
        "MYCMUX_TEST_LIVE_RECORDS",
        "MYCMUX_HOOK_CAP",
        "MYCMUX_LAUNCH_KIND",
        "MYCMUX_RESUME_FORK",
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
        // Retired single-model keys are still stripped from inherited or persisted env.
        "MYCMUX_LAUNCH_SUBAGENT_MODEL",
        "MYCMUX_LAUNCH_COLLAB_CODEX_MODEL",
        "MYCMUX_LAUNCH_COLLAB_AGY_MODEL",
        "MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL",
        "MYCMUX_COLLAB_CODEX_MODEL",
        "MYCMUX_COLLAB_AGY_MODEL",
    ];
    const RESUME_QUARTET: &[&str] = &[
        "MYCMUX_RESUME",
        "MYCMUX_SESSION_ID",
        "MYCMUX_AGENT_KIND",
    ];
    const HANDOFF_QUARTET: &[&str] = &[
        "MYCMUX_HANDOFF",
        "MYCMUX_HANDOFF_FROM",
        "MYCMUX_HANDOFF_PROMPT_FILE",
        "MYCMUX_HANDOFF_FROM_SESSION",
        "MYCMUX_HANDOFF_LAUNCH_KIND",
        "MYCMUX_HANDOFF_PROMPT_TEXT",
    ];

    // Windows environment names are case-insensitive. Keep canonical keys for
    // the existing legitimacy checks below, but strip every case alias before
    // handing the map to portable-pty where aliases would otherwise merge.
    env.retain(|key, _| {
        // This tab's record path survives persistence but must never reach a child process.
        if key.eq_ignore_ascii_case(CODEX_LIST_SOURCE) {
            return false;
        }
        const SELECTION: &[&str] = &[
            "MYCMUX_LAUNCH_COLLAB",
            "MYCMUX_LAUNCH_SUBAGENT_MODELS",
            "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
            "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
            "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
            "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
            "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
            "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
            "MYCMUX_LAUNCH_CODEX_COLLAB",
        ];
        if SELECTION.iter().any(|name| key != *name && key.eq_ignore_ascii_case(name)) {
            return false;
        }
        !ALWAYS_INTERNAL
            .iter()
            .chain(RESUME_QUARTET.iter())
            .chain(HANDOFF_QUARTET.iter())
            .any(|protected| key != *protected && key.eq_ignore_ascii_case(protected))
    });

    let has_session = env
        .get("MYCMUX_SESSION_ID")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let resume_kind = env
        .get("MYCMUX_RESUME")
        .or_else(|| env.get("MYCMUX_AGENT_KIND"))
        .map(|v| v.as_str());
    let has_kind = resume_kind.map(is_agent_session_kind).unwrap_or(false);
    let legitimate_resume = has_session && has_kind;

    let has_handoff = env
        .get("MYCMUX_HANDOFF")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let has_handoff_from = env
        .get("MYCMUX_HANDOFF_FROM_SESSION")
        .map(|v| !v.trim().is_empty())
        .unwrap_or(false);
    let legitimate_handoff = has_handoff && has_handoff_from;

    env.remove("MYCMUX_LAUNCH_CODEX_COLLAB");
    for key in ALWAYS_INTERNAL {
        env.remove(*key);
    }
    if !legitimate_resume {
        for key in RESUME_QUARTET {
            env.remove(*key);
        }
    }
    if !legitimate_handoff {
        for key in HANDOFF_QUARTET {
            env.remove(*key);
        }
    }
}

// A trial cannot check whether the installed app owns the CLI's most recent conversation.
fn continues_in_folder<'a>(command: &str, mut args: impl Iterator<Item = &'a str>) -> bool {
    let lower = command.to_ascii_lowercase();
    let script;
    let cli = match command_leaf(&lower) {
        "node" | "bun" => {
            script = args.next().unwrap_or_default().to_ascii_lowercase();
            let mut path = script.rsplit(['/', '\\']);
            match path.next().unwrap_or_default() {
                "cli.js" | "wrapper.js" => path.next().unwrap_or_default(),
                leaf => leaf.strip_suffix(".js").unwrap_or(leaf),
            }
        }
        leaf => leaf,
    };
    let mut flags = args.take_while(|arg| *arg != "--");
    match cli {
        "codex" => flags.any(|arg| arg == "resume") && flags.any(|arg| arg == "--last"),
        "claude" | "claude-code" | "claude-codex" | "claude-codex-native" | "grok" | "gork" =>
            flags.any(|arg| matches!(arg, "--continue" | "-c" | "--continue=true")),
        "agy" | "antigravity" | "gemini" | "hermes" | "omp" | "cursor-agent" =>
            flags.any(|arg| arg == "--continue"),
        _ => false,
    }
}

/// Consume Codex/Grok selectors before any filesystem restore validation.
/// Claude remains on its step-1a token injection path below.
fn resolve_launch_account<T>(env: &mut HashMap<String, String>, command: &str, args: &[String], lookup: impl FnOnce(crate::cli_accounts::CliProvider, &str) -> Result<Option<T>, String>) -> Result<Option<T>, String> {
    use crate::cli_accounts::{CliProvider, account_homes, ERR_LAUNCH_ACCOUNT_NOT_FOUND};
    if crate::livebrief::reads_live_records() {
        let latest = match env.get("MYCMUX_LAUNCH_TARGET").map(String::as_str) {
            Some("grok-resume") => prepare_grok_resume_target(&mut env.clone()),
            Some("agy-resume") => true,
            Some("shell") => env.get("MYCMUX_LAUNCH_COMMAND").is_some_and(|line| {
                let mut words = line.split_whitespace().map(|word| word.trim_matches(['\'', '"']));
                words.next().is_some_and(|cli| continues_in_folder(cli, words))
            }),
            _ => false,
        };
        if latest || continues_in_folder(command, args.iter().map(String::as_str)) {
            // The terminal translates this existing key into a provider-neutral history message.
            return Err("grok_record_not_found".into());
        }
    }
    let Some(id) = env.get("MYCMUX_LAUNCH_ACCOUNT").cloned() else {
        env.retain(|key, _| !key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT"));
        return Ok(None);
    };
    crate::cli_accounts::launch_tokens::validate_profile_id(&id)?;
    let lower = command.to_ascii_lowercase();
    let leaf = command_leaf(&lower);
    let direct = match leaf {
        "codex" | "grok" | "claude" | "claude-codex" => Some(leaf),
        "node" | "bun" => args.first().and_then(|script| {
            let leaf = script.rsplit(['/', '\\']).next()?.to_ascii_lowercase();
            match leaf.as_str() { "codex.js" => Some("codex"), "grok.js" => Some("grok"), _ => None }
        }),
        _ => None,
    };
    let target = env.get("MYCMUX_LAUNCH_TARGET").map(String::as_str).map(|kind| kind.strip_suffix("-resume").unwrap_or(kind));
    let resume = env.get("MYCMUX_RESUME").or_else(|| env.get("MYCMUX_AGENT_KIND")).map(String::as_str);
    let kind = target.or(resume).or(direct);
    let provider = match kind { Some("claude") => CliProvider::Claude, Some("codex") => CliProvider::Codex, Some("grok") => CliProvider::Grok, _ => return Ok(None) };
    if [target, resume, direct].into_iter().flatten().any(|value| Some(value) != kind) { return Err(ERR_LAUNCH_ACCOUNT_NOT_FOUND.into()); }
    if direct.is_none() && !args.iter().any(|arg| arg.contains("launcher.sh") || arg.contains("launcher.ps1")) {
        return Err(account_homes::ERR_HOME_ISOLATION_UNAVAILABLE.into());
    }
    if provider != CliProvider::Claude { env.retain(|key, _| !key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")); }
    lookup(provider, &id)
}

fn resolve_registered_launch_context(
    base: &Path, provider: crate::cli_accounts::CliProvider, id: &str, session_id: &str,
    alive: impl Fn(&str) -> bool, source: impl FnOnce(crate::cli_accounts::CliProvider) -> Result<PathBuf, String>,
    list_changed: impl FnOnce(),
) -> Result<Option<crate::cli_accounts::account_homes::AccountLaunchContext>, String> {
    let registered = crate::cli_accounts::registered_profile_provider(base, id)
        .map_err(|_| crate::cli_accounts::ERR_LAUNCH_ACCOUNT_NOT_FOUND.to_string())?;
    if registered != provider { return Err(crate::cli_accounts::ERR_LAUNCH_ACCOUNT_NOT_FOUND.into()); }
    if provider == crate::cli_accounts::CliProvider::Claude { return Ok(None); }
    let source = source(provider)?;
    crate::cli_accounts::account_homes::prepare_launch_notifying(base, provider, id, session_id, alive, &source, list_changed).map(Some)
}

fn add_account_home_args(provider: crate::cli_accounts::CliProvider, command: &str, args: &mut Vec<String>) -> Result<(), String> {
    use crate::cli_accounts::{CliProvider, account_homes::ERR_HOME_ISOLATION_UNAVAILABLE};
    let lower = command.to_ascii_lowercase();
    let prefix = match command_leaf(&lower) {
        "codex" | "grok" => 0,
        "node" | "bun" if args.first().is_some_and(|script| script.to_ascii_lowercase().ends_with("codex.js") || script.to_ascii_lowercase().ends_with("grok.js")) => 1,
        // Launchers add flags immediately before each CLI dispatch themselves.
        _ => return Ok(()),
    };
    let mut index = prefix;
    while index < args.len() {
        let arg = &args[index];
        if arg == "--" { break; }
        if ["--remote", "--leader", "--leader-socket", "--auth-path"].iter().any(|key| arg == key || arg.starts_with(&format!("{key}="))) {
            return Err(ERR_HOME_ISOLATION_UNAVAILABLE.into());
        }
        let assignment = if matches!(arg.as_str(), "-c" | "--config") {
            index += 1;
            Some(args.get(index).ok_or_else(|| ERR_HOME_ISOLATION_UNAVAILABLE.to_string())?.as_str())
        } else { arg.strip_prefix("--config=").or_else(|| arg.strip_prefix("-c").filter(|value| !value.is_empty())) };
        if let Some(assignment) = assignment {
            let (key, value) = assignment.split_once('=').ok_or_else(|| ERR_HOME_ISOLATION_UNAVAILABLE.to_string())?;
            // Codex accepts bare strings as option values (e.g. effort=max).
            // Parse the key alone so those existing model/effort values stay intact.
            let key_source = format!("{key}=true");
            let document = toml_edit::Document::parse(&key_source).map_err(|_| ERR_HOME_ISOLATION_UNAVAILABLE.to_string())?;
            let file_store = value.trim() == "file" || toml_edit::Document::parse(assignment).ok()
                .and_then(|doc| doc.get("cli_auth_credentials_store").and_then(|item| item.as_str()).map(str::to_string)).as_deref() == Some("file");
            if document.get("sqlite_home").is_some() || document.get("log_dir").is_some()
                || (document.get("cli_auth_credentials_store").is_some() && !file_store)
                || document.get("profiles").is_some() {
                return Err(ERR_HOME_ISOLATION_UNAVAILABLE.into());
            }
        }
        index += 1;
    }
    let flags: &[&str] = if provider == CliProvider::Codex { &["--no-daemon", "-c", "cli_auth_credentials_store=\"file\""] } else { &["--no-leader"] };
    args.splice(prefix..prefix, flags.iter().map(|s| (*s).to_string()));
    Ok(())
}

type CliLoginLaunch = (String, Vec<String>, &'static str, PathBuf);
fn take_cli_login_launch(app: &AppHandle, env: &mut HashMap<String, String>, session_id: &str) -> Result<Option<CliLoginLaunch>, String> {
    let login_id = env.remove("MYCMUX_CLI_LOGIN_ID");
    env.retain(|key, _| !key.eq_ignore_ascii_case("MYCMUX_CLI_LOGIN_ID"));
    let Some(login_id) = login_id else { return Ok(None); };
    let default_dir = app.path().app_data_dir().map_err(|_| crate::cli_accounts::account_homes::ERR_HOME_ISOLATION_UNAVAILABLE.to_string())?;
    let base = crate::test_profile::app_data_dir_from(default_dir);
    let launch = if crate::cli_accounts::account_homes::login_status(&base, &login_id).is_ok() {
        crate::cli_accounts::account_homes::claim_login(&base, &login_id, session_id)?
    } else {
        let (provider, dir) = app.state::<crate::cli_accounts::login_watch::LoginRegistry>().claim_launch(&login_id, session_id)?;
        let (command, args, key) = crate::cli_accounts::staging::login_command(provider);
        (command.into(), args, key, dir)
    };
    // A login is an ephemeral plain command, never a resume or account launch.
    env.retain(|key, _| !key.to_ascii_uppercase().starts_with("MYCMUX_")
        && !key.eq_ignore_ascii_case("__CMUX_LAUNCHER_DONE")
        && !crate::cli_accounts::account_homes::HOME_ENV_KEYS.iter().any(|name| key.eq_ignore_ascii_case(name)));
    Ok(Some(launch))
}

/// Consume the account selector once, after frontend/parent secrets were scrubbed.
/// The lookup is injectable; this function performs no I/O and never logs secrets.
fn inject_claude_launch_account(
    env: &mut HashMap<String, String>, command: &str, reattach: bool,
    lookup: impl FnOnce(&str) -> Result<Option<crate::cli_accounts::launch_tokens::LaunchToken>, String>,
    now: chrono::DateTime<chrono::Utc>,
) -> Result<(), String> {
    use crate::cli_accounts::{launch_tokens, ERR_LAUNCH_TOKEN_MISSING, ERR_LAUNCH_TOKEN_EXPIRED, ERR_SNAPSHOT_UNAVAILABLE};
    let profile_id = env.remove("MYCMUX_LAUNCH_ACCOUNT");
    // A Windows case alias must not escape consumption or reach a child shell.
    env.retain(|key, _| !key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT"));
    // Reattaching only replaces the channel of a live PTY; it needs no token.
    if reattach { return Ok(()); }
    let Some(profile_id) = profile_id else { return Ok(()) };
    launch_tokens::validate_profile_id(&profile_id)?;
    let is_claude = env.get("MYCMUX_LAUNCH_TARGET").is_some_and(|kind| kind == "claude")
        || env.get("MYCMUX_RESUME").or_else(|| env.get("MYCMUX_AGENT_KIND")).is_some_and(|kind| kind == "claude")
        || command_leaf(&command.to_ascii_lowercase()) == "claude";
    if !is_claude { return Ok(()); }
    let token = lookup(&profile_id).map_err(|error| {
        if error == crate::cli_accounts::ERR_LAUNCH_TOKEN_OWNER_MISMATCH
            || error == crate::cli_accounts::ERR_LAUNCH_TOKEN_RECORD_MISMATCH { error } else { ERR_SNAPSHOT_UNAVAILABLE.to_string() }
    })?
        .ok_or_else(|| ERR_LAUNCH_TOKEN_MISSING.to_string())?;
    if token.expires_at <= now { return Err(ERR_LAUNCH_TOKEN_EXPIRED.into()); }
    env.insert("CLAUDE_CODE_OAUTH_TOKEN".into(), token.token);
    Ok(())
}

fn write_launch_session_mapping(session_id: &str, env: &HashMap<String, String>) {
    let Some(agent_session_id) = env
        .get("MYCMUX_SESSION_ID")
        .filter(|value| !value.is_empty())
    else {
        return;
    };
    let Some(agent_kind) = env
        .get("MYCMUX_AGENT_KIND")
        .or_else(|| env.get("MYCMUX_RESUME"))
        .map(|value| value.as_str())
        .filter(|value| is_agent_session_kind(value))
    else {
        return;
    };
    let _ = write_session_mapping_file(session_id, agent_kind, agent_session_id);
}

/// Inject a shell-specific OSC 7 emission hook so the PTY reader can observe
/// CWD changes immediately. Silent no-op for shells we don't know how to hook
/// (PowerShell, cmd.exe, zsh for now) — sysinfo monitor remains the fallback.
fn inject_osc7_hook(command: &str, args: &mut Vec<String>, env: &mut HashMap<String, String>) {
    // Allow the frontend to opt out at spawn time by setting MYCMUX_OSC7=0.
    if env.get("MYCMUX_OSC7").map(|v| v == "0").unwrap_or(false) {
        return;
    }
    let lower = command.to_ascii_lowercase();
    let leaf = lower.rsplit(['/', '\\']).next().unwrap_or("");
    let shell = leaf.strip_suffix(".exe").unwrap_or(leaf);

    match shell {
        "bash" | "sh" => {
            let hook = r#"printf '\e]7;file://%s%s\a' "${HOSTNAME:-localhost}" "$PWD""#;
            let existing = env.get("PROMPT_COMMAND").cloned().unwrap_or_default();
            let combined = if existing.is_empty() {
                hook.to_string()
            } else {
                // Run the hook after user's PROMPT_COMMAND so their exit
                // status logic is preserved.
                format!("{};{}", existing, hook)
            };
            env.insert("PROMPT_COMMAND".into(), combined);
        }
        "fish" => {
            let init = r#"function __mycmux_osc7 --on-event fish_prompt; printf '\e]7;file://%s%s\a' (hostname) $PWD; end"#;
            args.insert(0, "--init-command".into());
            args.insert(1, init.into());
        }
        // zsh: needs ZDOTDIR override + precmd hook; deferred.
        // pwsh / powershell / cmd: no OSC 7 equivalent; sysinfo handles them.
        _ => {}
    }
}

/// agy (Antigravity CLI) hardcodes light-background ANSI/256-color escapes and
/// never queries the terminal background (OSC 11); mycmux's 16-color ANSI theme
/// cannot patch the truecolor/256-color output it emits directly, and agy has no
/// --theme/--no-color flag (confirmed on agy 1.1.11). NO_COLOR=1 is the only known
/// mitigation. This only covers panes whose own top-level command IS the agent
/// binary (e.g. a BUILT_IN_AGENTS direct launch such as `command: "gemini"` in
/// src/lib/agents.ts) — panes that reach agy via launcher.sh/launcher.ps1's own
/// menu are handled inside those scripts instead, since Rust never sees the
/// inner `eval`'d command.
fn inject_no_color_for_agy(command: &str, env: &mut HashMap<String, String>) {
    let leaf = command_leaf(command).to_ascii_lowercase();
    if matches!(leaf.as_str(), "agy" | "antigravity" | "gemini") {
        env.entry("NO_COLOR".to_string())
            .or_insert_with(|| "1".to_string());
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GuardedWriteResult {
    sent: bool,
    reason: Option<&'static str>,
}

#[tauri::command]
pub fn write_to_session(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>,
    session_id: String,
    data: String,
    terminal_reply: Option<bool>,
    prompt_answer: Option<bool>,
) -> Result<(), String> {
    let kind = if terminal_reply == Some(true) { InputKind::TerminalReply }
        else if prompt_answer == Some(true) { InputKind::Answer }
        else { InputKind::Key };
    state.session_manager.write_terminal_input(&session_id, data.as_bytes(), kind)
}

#[tauri::command(async)]
pub async fn get_session_input_revision(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<u64, String> {
    state.session_manager.input_revision(&session_id)
}

#[tauri::command(async)]
pub async fn write_to_session_guarded(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>,
    session_id: String,
    data: String,
    expected_attention_id: Option<String>,
    expected_session_epoch: u64,
    expected_session_revision: u64,
    expected_input_revision: u64,
    guard_deadline_ms: Option<u64>,
) -> Result<GuardedWriteResult, String> {
    // A question card answers without passing through the terminal's keyboard handler.
    // Use the seat only for an explicit answer to this exact prompt and revision.
    let answer = expected_attention_id.is_some()
        && state.metadata_store.get(&session_id).is_some_and(|meta| meta.session_epoch == expected_session_epoch
            && matches!(meta.live_agent_kind.as_deref(), Some("claude" | "claude-codex")))
        && state.session_state_store.current_projection(&session_id).is_some_and(|current| {
            current.view.session_epoch == Some(expected_session_epoch)
                && current.view.session_revision == expected_session_revision
                && current.view.attention.attention_id == expected_attention_id
                && current.seat.is_some_and(|seat| seat.ask.is_some())
        });
    let guarded_write = state
        .session_state_store
        .with_current_view(&session_id, |current| {
            if current.attention.attention_id.as_ref() != expected_attention_id.as_ref() {
                return Ok(Err("attention_id"));
            }
            if current.session_epoch != Some(expected_session_epoch) {
                return Ok(Err("session_epoch"));
            }
            if current.session_revision != expected_session_revision {
                return Ok(Err("session_revision"));
            }
            state
                .session_manager
                .write_guarded_key(
                    &session_id,
                    expected_session_epoch,
                    expected_input_revision,
                    data.as_bytes(),
                    if answer { InputKind::Answer } else { InputKind::Key },
                    guard_deadline_ms,
                )
                .map(Ok)
        });
    let receiver = match guarded_write {
        None => {
            return Ok(GuardedWriteResult {
                sent: false,
                reason: Some("unknown_session"),
            });
        }
        Some(Ok(Err(reason))) => {
            return Ok(GuardedWriteResult {
                sent: false,
                reason: Some(reason),
            });
        }
        Some(Ok(Ok(receiver))) => receiver,
        Some(Err(error)) if error == "send_deadline" => {
            return Ok(GuardedWriteResult { sent: false, reason: Some("send_deadline") });
        }
        Some(Err(error)) if error.starts_with("PTY_INPUT_REVISION_CONFLICT:") => {
            return Ok(GuardedWriteResult {
                sent: false,
                reason: Some("input_revision"),
            });
        }
        Some(Err(error)) if error.starts_with("PTY_SESSION_EPOCH_CONFLICT:") => {
            return Ok(GuardedWriteResult {
                sent: false,
                reason: Some("session_epoch"),
            });
        }
        Some(Err(error)) => return Err(error),
    };
    let write_result = tauri::async_runtime::spawn_blocking(move || {
        receiver.recv_timeout(std::time::Duration::from_secs(10))
    })
        .await
        .map_err(|error| format!("PTY_INPUT_WRITER_FAILED: {error}"))?
        .map_err(|error| format!("PTY_INPUT_WRITER_FAILED: writer completion unavailable: {error}"))?;
    match write_result {
        Err(reason) if reason == "send_deadline" => return Ok(GuardedWriteResult { sent: false, reason: Some("send_deadline") }),
        Err(reason) if reason == "input_revision" => return Ok(GuardedWriteResult { sent: false, reason: Some("input_revision") }),
        result => result?,
    }
    Ok(GuardedWriteResult {
        sent: true,
        reason: None,
    })
}

#[tauri::command(async)]
pub async fn is_session_alive(state: State<'_, AppState>, session_id: String) -> Result<bool, String> {
    Ok(state.session_manager.is_alive(&session_id))
}

#[tauri::command(async)]
pub async fn resize_session(
    state: State<'_, AppState>,
    session_id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let manager = state.session_manager.clone();
    crate::util::task::run_blocking("resize_session", move || {
        manager.resize(&session_id, cols, rows)
    }).await
}

#[tauri::command]
pub fn ack_frontend_data(
    state: State<'_, AppState>,
    session_id: String,
    generation: u64,
    seq: u64,
    bytes: usize,
) -> Result<(), String> {
    state
        .session_manager
        .ack_frontend_data(&session_id, generation, seq, bytes);
    Ok(())
}

#[tauri::command]
pub fn set_frontend_visible(
    state: State<'_, AppState>,
    session_id: String,
    visible: bool,
    channel_id: Option<u32>,
) -> Result<(), String> {
    state
        .session_manager
        .set_frontend_visible(&session_id, visible, channel_id);
    Ok(())
}

/// Per-window frontend visibility. Every window reports its own
/// `document.visibilityState`, so a single shared flag let a hidden detached
/// window slow the metadata monitor down for the main window too. The shared
/// `AppState::frontend_visible` now carries the aggregate — "is any window
/// on screen" — and this map holds what each window last said.
static WINDOW_FRONTEND_VISIBILITY: std::sync::Mutex<Option<HashMap<String, bool>>> =
    std::sync::Mutex::new(None);

/// Records one window's visibility and answers whether any tracked window is
/// still on screen. `live_labels`, when given, drops windows that no longer
/// exist so a closed window cannot hold the aggregate up forever.
pub(crate) fn merge_window_frontend_visibility(
    tracked: &mut HashMap<String, bool>,
    live_labels: Option<&std::collections::HashSet<String>>,
    label: &str,
    visible: bool,
) -> bool {
    if let Some(live) = live_labels {
        tracked.retain(|known, _| known == label || live.contains(known));
    }
    tracked.insert(label.to_string(), visible);
    tracked.values().any(|entry| *entry)
}

#[tauri::command(async)]
pub async fn set_app_frontend_visible(
    window: tauri::Window,
    state: State<'_, AppState>,
    visible: bool,
) -> Result<(), String> {
    // `tauri::Window`, not `tauri::WebviewWindow`: a window that hosts a web
    // pane is no longer a webview window, and the argument would fail to
    // resolve there.
    let live_labels: std::collections::HashSet<String> =
        window.app_handle().windows().into_keys().collect();
    let any_visible = {
        let mut guard = WINDOW_FRONTEND_VISIBILITY
            .lock()
            .map_err(|e| format!("Lock failed: {e}"))?;
        let tracked = guard.get_or_insert_with(HashMap::new);
        merge_window_frontend_visibility(tracked, Some(&live_labels), window.label(), visible)
    };
    state.frontend_visible.store(any_visible, Ordering::Release);
    Ok(())
}

#[tauri::command(async)]
pub async fn get_session_scrollback(
    state: State<'_, AppState>,
    session_id: String,
    since: Option<crate::pty::session::ScrollbackCursor>,
) -> Result<Response, String> {
    let manager = state.session_manager.clone();
    crate::util::task::run_blocking("get_session_scrollback", move || {
        manager
            .get_scrollback_snapshot(&session_id, since.as_ref())
            .map(|snapshot| Response::new(snapshot.into_wire()))
    }).await
}

#[tauri::command(async)]
pub async fn has_persisted_scrollback(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<bool, String> {
    let dir = state.scrollback_dir.get().cloned();
    crate::util::task::run_blocking("has_persisted_scrollback", move || {
        Ok(dir.as_ref()
            .is_some_and(|dir| crate::pty::scrollback_store::load(dir, &session_id).is_some()))
    }).await
}

#[tauri::command(async)]
pub async fn remove_workspace_scrollback(
    state: State<'_, AppState>,
    workspace_id: String,
    session_ids: Vec<String>,
) -> Result<(), String> {
    // Older renderers still send this request after closing a workspace.
    // Startup retention can check both the saved layout and its recovery copies.
    let _ = (state, workspace_id, session_ids);
    Ok(())
}

#[tauri::command(async)]
pub async fn discard_session_scrollback(
    state: State<'_, AppState>,
    session_id: String,
) -> Result<(), String> {
    // A resume conflict can leave the tab and its scrollback in the layout.
    let _ = (state, session_id);
    Ok(())
}

#[tauri::command(async)]
pub async fn kill_session(app_handle: AppHandle, state: State<'_, AppState>, session_id: String) -> Result<(), String> {
    let hooks = state.hook_service.clone();
    let manager = state.session_manager.clone();
    let session_state = state.session_state_store.clone();
    hooks.queue_session_drain(&session_id);
    crate::util::task::run_blocking("kill_session", move || {
        #[cfg(feature = "e2e")]
        codex_restore_harness::publication_checkpoint(&session_id, "kill-enter");
        let gate = codex_restore_lifecycle_gate(&session_id);
        let guard = gate.lock().unwrap_or_else(|e| e.into_inner());
        invalidate_codex_restore_notice(&app_handle, &session_id);
        let session_epoch = manager
            .session_observation(&session_id)
            .map(|(session_epoch, _)| session_epoch);
        let retired = manager.retire(&session_id);
        // A retired PTY can share its on-disk history key with a surviving tab.
        let published_epoch = manager.session_observation(&session_id).map(|value| value.0);
        #[cfg(feature = "e2e")]
        codex_restore_harness::publication_checkpoint(&session_id, "kill-publish");
        publish_codex_restore_epoch(&app_handle, &session_id, published_epoch);
        drop(guard);
        // Child termination / ClosePseudoConsole operate only on this retired
        // object, outside the lifecycle gate. Never publish after its teardown.
        #[cfg(feature = "e2e")]
        codex_restore_harness::retirement_checkpoint(&session_id);
        let kill_result = retired.as_ref().map_or(Ok(()), |session| session.kill());
        drop(retired);
        kill_result?;
        if let Some(session_epoch) = session_epoch {
            session_state.ingest(
                session_id,
                crate::session_state::Evidence::socket_lifecycle(
                    crate::session_state::unix_epoch_millis(),
                    session_epoch,
                    crate::session_state::Lifecycle::Exited,
                ),
            );
        }
        Ok(())
    }).await
}

#[tauri::command(async)]
pub async fn is_directory(path: String) -> bool {
    crate::util::task::run_blocking_value("is_directory", move || {
        std::path::Path::new(&path).is_dir()
    }).await
}

#[tauri::command(async)]
pub async fn get_launch_cwd() -> Option<String> {
    crate::util::task::run_blocking_value("get_launch_cwd", move || {
        for arg in std::env::args().skip(1) {
            if arg.starts_with('-') {
                continue;
            }
            let path = std::path::Path::new(&arg);
            if path.is_dir() {
                if let Ok(canonical) = path.canonicalize() {
                    let s = canonical.to_string_lossy().to_string();
                    // Strip Windows UNC prefix (\\?\)
                    return Some(s.strip_prefix(r"\\?\").unwrap_or(&s).to_string());
                }
                return Some(arg);
            }
        }
        None
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn l3_88_89_90_retiring_a_terminal_cannot_unlink_a_shared_history_key() {
        let source = include_str!("terminal.rs");
        for name in ["kill_session", "remove_workspace_scrollback", "discard_session_scrollback"] {
            let command = format!("pub async fn {name}(");
            let body = source.split_once(&command).unwrap().1.split("\n#[tauri::command").next().unwrap();
            assert!(!body.contains("scrollback_store::remove"),
                "{name} can unlink history while a different layout or session still needs it");
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn close_process_snapshot_sees_a_new_child_through_ipc_without_changing_cached_metadata() {
        use serde_json::{json, Value};
        use std::io::{Read, Write};
        use std::process::{Command, Stdio};
        use std::sync::{Arc, OnceLock};
        use std::time::{Duration, SystemTime, UNIX_EPOCH};
        use tauri::test::{get_ipc_response, mock_builder, mock_context, noop_assets};

        // Keep the shell as the PTY root and wait for its child to echo input.
        let mut shell = Command::new("/bin/sh").args(["-c", "/bin/cat -u; :"])
            .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn().unwrap();
        shell.stdin.as_mut().unwrap().write_all(b"x\n").unwrap();
        shell.stdout.as_mut().unwrap().read_exact(&mut [0; 2]).unwrap();
        let mut idle = Command::new("/bin/sh").stdin(Stdio::piped())
            .stdout(Stdio::null()).stderr(Stdio::null()).spawn().unwrap();

        let manager = Arc::new(crate::pty::manager::SessionManager::new());
        let metadata = crate::pty::monitor::new_metadata_store();
        manager.install_fixture_owner("shell", shell.id(), Duration::ZERO, metadata.clone());
        manager.install_fixture_owner("idle", idle.id(), Duration::ZERO, metadata.clone());
        manager.install_fixture_owner("other", std::process::id(), Duration::ZERO, metadata.clone());
        let epoch = manager.session_observation("shell").unwrap().0;
        let mut cached = PtyMetadata::unobserved("shell".into());
        cached.session_epoch = epoch;
        cached.process_status = Some("idle".into());
        cached.observed_at = Some(1);
        metadata.insert("shell".into(), cached);
        let store = crate::session_state::SessionStateStore::new();
        let app = mock_builder()
            .manage(AppState {
                session_manager: manager.clone(),
                scrollback_dir: OnceLock::new(),
                session_state_store: store.clone(),
                status_feed: crate::status_feed::StatusFeed::new(store.clone()),
                frontend_visible: Arc::new(std::sync::atomic::AtomicBool::new(true)),
                metadata_store: metadata.clone(),
                livebrief_service: crate::livebrief::LiveBriefService::new(manager.clone(), metadata),
                hook_service: crate::agent_state::HookService::with_session_manager(store, manager),
                window_registry: crate::window_registry::WindowRegistry::new(),
            })
            .invoke_handler(tauri::generate_handler![super::get_pty_metadata_snapshot])
            .build(mock_context(noop_assets())).unwrap();
        let view = tauri::WebviewWindowBuilder::new(&app, "main", Default::default()).build().unwrap();
        let snapshot = |args| {
            get_ipc_response(&view, tauri::webview::InvokeRequest {
                cmd: "get_pty_metadata_snapshot".into(),
                callback: tauri::ipc::CallbackFn(0),
                error: tauri::ipc::CallbackFn(1),
                url: "tauri://localhost/".parse().unwrap(),
                body: tauri::ipc::InvokeBody::Json(args),
                headers: Default::default(),
                invoke_key: tauri::test::INVOKE_KEY.into(),
            }).unwrap().deserialize::<Value>().unwrap()
        };

        let saved = snapshot(json!({}));
        let now_ms = || SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64;
        let start = now_ms();
        let fresh = snapshot(json!({"refreshProcessFor": ["shell", "idle", "missing"]}));
        let end = now_ms();
        assert!(shell.wait().unwrap().success());
        assert!(idle.wait().unwrap().success());
        assert_eq!(saved["shell"]["process_status"], "idle");
        assert!(saved.get("other").is_some());
        assert_eq!(fresh.as_object().unwrap().len(), 2);
        assert_eq!(fresh["idle"]["process_status"], "idle");
        let row = &fresh["shell"];
        assert_eq!(row["session_id"], "shell");
        assert_eq!(row["session_epoch"], epoch);
        assert_eq!(row["process_name"], "cat");
        assert_eq!(row["process_status"], "working");
        assert!((start..=end).contains(&row["observed_at"].as_u64().unwrap()));
        assert_eq!(fresh["idle"]["observed_at"], row["observed_at"]);
        assert_eq!(snapshot(json!({"refreshProcessFor": []})), json!({}));
        assert_eq!(snapshot(json!({})), saved);
    }

    #[test]
    fn si_t1_owner_commandline_refresh_excludes_foreign_processes_and_handles_cycles() {
        use sysinfo::Pid;
        let pid = Pid::from_u32;
        let children = HashMap::from([
            (pid(1), vec![pid(2)]),
            (pid(2), vec![pid(3)]),
            (pid(3), vec![pid(1), pid(4)]),
            (pid(99), vec![pid(100)]),
        ]);
        let mut selected: Vec<_> = owner_commandline_pids(&children, &[pid(1), pid(1)])
            .into_iter().map(Pid::as_u32).collect();
        selected.sort_unstable();
        assert_eq!(selected, vec![1, 2, 3, 4]);
        assert_eq!(owner_commandline_pids(&children, &[pid(42)]), vec![pid(42)]);
    }


    fn env(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    #[test]
    fn claude_restore_keeps_explicit_launch_values_and_auto_permissions() {
        let mut args: Vec<String> = ["--resume", "missing", "--model=opus", "--effort", "high"]
            .into_iter().map(str::to_string).collect();
        apply_agent_restore_fallback_args("claude", &mut args, "claude");
        assert_eq!(args, ["--allow-dangerously-skip-permissions", "--permission-mode", "auto",
            "--model=opus", "--effort", "high"]);
    }

    #[cfg(windows)]
    #[test]
    fn direct_windows_claude_shim_receives_spaced_arguments() {
        let fixture = tempfile::tempdir().unwrap();
        let spaced = fixture.path().join("sample home");
        std::fs::create_dir(&spaced).unwrap();
        let shim = spaced.join("claude.cmd");
        std::fs::write(
            &shim,
            "@echo off\r\n>argv.txt echo [%~1]\r\n>>argv.txt echo [%~2]\r\n",
        ).unwrap();
        let mut args = vec!["--append-system-prompt".into(), "A prompt with internal spaces".into()];
        let exe = prepare_spawn_command(shim.to_str().unwrap(), &mut args);
        let pair = portable_pty::native_pty_system().openpty(portable_pty::PtySize::default()).unwrap();
        let mut command = portable_pty::CommandBuilder::new(exe);
        command.args(args);
        command.cwd(&spaced);
        let mut child = pair.slave.spawn_command(command).unwrap();
        drop(pair.slave);
        assert!(child.wait().unwrap().success());
        assert_eq!(
            std::fs::read_to_string(spaced.join("argv.txt")).unwrap().lines().collect::<Vec<_>>(),
            ["[--append-system-prompt]", "[A prompt with internal spaces]"],
        );
    }

    #[test]
    fn claude_direct_launch_normalizes_permissions_and_uses_saved_env_values() {
        let mut args: Vec<String> = ["--dangerously-skip-permissions", "--permission-mode=auto", "--resume", "saved"]
            .into_iter().map(str::to_string).collect();
        normalize_claude_launch_args(&mut args, &env(&[
            ("MYCMUX_LAUNCH_MODEL", " opus "), ("MYCMUX_LAUNCH_EFFORT", " high "),
        ]));
        assert_eq!(args, ["--resume", "saved", "--allow-dangerously-skip-permissions",
            "--permission-mode", "auto", "--model", "opus", "--effort", "high"]);
        normalize_claude_launch_args(&mut args, &env(&[
            ("MYCMUX_LAUNCH_MODEL", "sonnet"), ("MYCMUX_LAUNCH_EFFORT", "low"),
        ]));
        assert_eq!(claude_launch_spec_args(&args), ["--model", "opus", "--effort", "high"]);
    }

    #[test]
    fn claude_direct_launch_does_not_invent_defaults_or_accept_unsafe_env_values() {
        for values in [env(&[]), env(&[("MYCMUX_LAUNCH_MODEL", "$(bad)"), ("MYCMUX_LAUNCH_EFFORT", "--bad")])] {
            let mut args = Vec::new();
            normalize_claude_launch_args(&mut args, &values);
            assert_eq!(args, ["--allow-dangerously-skip-permissions", "--permission-mode", "auto"]);
        }
    }

    const RESUMED_CLAUDE_ID: &str = "019bc371-82cf-7d82-ad0b-96d026aaca73";

    /// The env every restore path sends for a saved `kind` session.
    fn resume_env(kind: &str) -> HashMap<String, String> {
        env(&[
            ("MYCMUX_AGENT_KIND", kind),
            ("MYCMUX_SESSION_ID", RESUMED_CLAUDE_ID),
            ("MYCMUX_RESUME", kind),
        ])
    }

    fn strings(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn launch_effort(env: &HashMap<String, String>) -> Option<&str> {
        env.get("MYCMUX_LAUNCH_EFFORT").map(String::as_str)
    }

    #[test]
    fn list_resume_rechecks_the_record_and_keeps_the_selected_id_on_failure() {
        let dir = tempfile::tempdir().unwrap();
        let cwd = dir.path().to_str().unwrap();
        let path = dir.path().join(format!("rollout-time-{RESUMED_CLAUDE_ID}.jsonl.zst"));
        std::fs::write(&path, [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        let mut launch = resume_env("codex");
        launch.insert("MYCMUX_LAUNCH_KIND".into(), "list-resume".into());
        let check = |kind: &str, id: &str, cwd: &str, _: Option<&Path>| {
            check_list_session_in(kind, id, cwd, dir.path())
        };
        assert_eq!(validate_list_resume(&launch, Some(cwd), check).unwrap().unwrap().cwd, cwd);
        std::fs::rename(&path, dir.path().join("moved")).unwrap();
        let error = validate_list_resume(&launch, Some(cwd), check).unwrap_err();
        assert!(error.contains("この会話の記録が見つかりません"));
        assert_eq!(launch["MYCMUX_SESSION_ID"], RESUMED_CLAUDE_ID);
        assert_eq!(launch["MYCMUX_RESUME"], "codex");
    }

    #[test]
    fn list_resume_binds_the_configured_store_to_the_saved_id_and_rechecks_it_after_restart() {
        let user = tempfile::tempdir().unwrap();
        let normal = user.path().join(".codex/sessions");
        let configured = user.path().join("chosen");
        let sessions = configured.join("sessions");
        std::fs::create_dir_all(&normal).unwrap();
        std::fs::create_dir_all(&sessions).unwrap();
        let file = format!("rollout-{RESUMED_CLAUDE_ID}.jsonl.zst");
        let source = sessions.join(&file);
        let cwd = user.path().to_str();
        let check = |_: &str, id: &str, cwd: &str, path: Option<&Path>| {
            agent_restore::check_codex_list_session(id, cwd, path, Some(&normal), Some(&configured))
        };
        let mut launch = resume_env("codex");
        launch.insert("MYCMUX_LAUNCH_KIND".into(), LIST_RESUME.into());
        std::fs::write(normal.join(&file), [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        let recent = validate_list_resume(&launch, cwd, check).unwrap().unwrap();
        let mut initial = launch.clone();
        sanitize_launch_env(&mut initial);
        mark_list_resume(&mut initial, recent.codex_home.as_deref()).unwrap();
        assert!(!initial.contains_key("CODEX_HOME"));

        std::fs::write(&source, [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        launch.insert(CODEX_LIST_SOURCE.into(), source.to_str().unwrap().into());
        for restored in [false, true] {
            if restored {
                launch.remove("MYCMUX_LAUNCH_KIND");
            }
            let verified = validate_list_resume(&launch, cwd, check).unwrap().unwrap();
            let mut spawn = launch.clone();
            sanitize_launch_env(&mut spawn);
            mark_list_resume(&mut spawn, verified.codex_home.as_deref()).unwrap();
            assert_eq!(spawn["CODEX_HOME"], configured.to_str().unwrap());
            assert_eq!(spawn["MYCMUX_LAUNCH_KIND"], LIST_RESUME);
            assert!(!spawn.contains_key(CODEX_LIST_SOURCE));
        }
        let replaced = user.path().join("another");
        assert!(validate_list_resume(&launch, cwd, |_, id, cwd, path| {
            agent_restore::check_codex_list_session(id, cwd, path, Some(&normal), Some(&replaced))
        }).is_err());
        std::fs::rename(&source, sessions.join("moved")).unwrap();
        assert!(validate_list_resume(&launch, cwd, check).is_err());
        assert_eq!(launch["MYCMUX_SESSION_ID"], RESUMED_CLAUDE_ID);
    }

    #[test]
    fn list_resume_is_one_shot_and_saved_restore_keeps_its_own_policy() {
        for kind in ["claude", "claude-codex", "codex", "grok"] {
            let mut launch = resume_env(kind);
            assert!(validate_list_resume(&launch, None, |_, _, _, _| panic!("saved restore")).unwrap().is_none());
            launch.insert("MYCMUX_LAUNCH_KIND".into(), "list-resume".into());
            let error = validate_list_resume(&launch, None, |_, _, _, _| {
                Err(crate::session_list::OpenCheck::MissingFolder)
            }).unwrap_err();
            assert!(error.contains("元のフォルダがありません"));
            sanitize_launch_env(&mut launch);
            assert!(!launch.contains_key("MYCMUX_LAUNCH_KIND"));
            assert_eq!(launch["MYCMUX_SESSION_ID"], RESUMED_CLAUDE_ID);
            launch.insert("MYCMUX_LAUNCH_KIND".into(), "resume".into());
            mark_list_resume(&mut launch, Some(Path::new("selected"))).unwrap();
            assert_eq!(launch["MYCMUX_LAUNCH_KIND"], "list-resume");
            assert_eq!(launch.get("CODEX_HOME").map(String::as_str), (kind == "codex").then_some("selected"));
        }
    }

    #[test]
    fn list_resume_cannot_select_a_codex_home_from_the_tab_environment() {
        let mut launch = resume_env("codex");
        launch.insert("MYCMUX_LAUNCH_KIND".into(), "list-resume".into());
        launch.insert("CODEX_HOME".into(), "untrusted".into());
        assert!(validate_list_resume(&launch, Some("folder"), |_, _, cwd, _| Ok(ListSession::new(cwd))).unwrap().is_some());
        sanitize_launch_env(&mut launch);
        mark_list_resume(&mut launch, None).unwrap();
        assert!(!launch.contains_key("CODEX_HOME"));
    }

    #[test]
    fn list_resume_does_not_probe_the_default_store_for_another_account() {
        let mut launch = resume_env("codex");
        launch.insert("MYCMUX_LAUNCH_KIND".into(), "list-resume".into());
        launch.insert("MYCMUX_LAUNCH_ACCOUNT".into(), "other".into());
        assert!(validate_list_resume(&launch, None, |_, _, _, _| panic!("default store")).is_err());
    }

    #[test]
    fn a_claude_resume_takes_the_effort_of_its_last_reply() {
        let mut launch_env = resume_env("claude");
        let mut asked = Vec::new();
        inherit_claude_resume_effort(
            &strings(&["--resume", RESUMED_CLAUDE_ID]),
            &mut launch_env,
            Some(r"C:\work"),
            |_, cwd, session_id| {
                asked.push((cwd.map(str::to_string), session_id.to_string()));
                Some("max".to_string())
            },
        );

        assert_eq!(launch_effort(&launch_env), Some("max"));
        assert_eq!(
            asked,
            [(Some(r"C:\work".to_string()), RESUMED_CLAUDE_ID.to_string())]
        );
    }

    #[test]
    fn an_empty_launch_effort_is_not_a_choice() {
        for blank in ["", "  "] {
            let mut launch_env = resume_env("claude");
            launch_env.insert("MYCMUX_LAUNCH_EFFORT".to_string(), blank.to_string());
            inherit_claude_resume_effort(&[], &mut launch_env, None, |_, _, _| {
                Some("xhigh".to_string())
            });
            assert_eq!(launch_effort(&launch_env), Some("xhigh"), "{blank:?}");
        }
    }

    #[test]
    fn a_claude_resume_without_a_known_effort_leaves_the_env_alone() {
        let mut launch_env = resume_env("claude");
        let before = launch_env.clone();
        inherit_claude_resume_effort(&[], &mut launch_env, None, |_, _, _| None);
        assert_eq!(launch_env, before);
    }

    #[test]
    fn an_effort_the_caller_chose_is_not_replaced() {
        let calls = std::cell::Cell::new(0);
        let lookup = |_: &str, _: Option<&str>, _: &str| {
            calls.set(calls.get() + 1);
            Some("max".to_string())
        };

        let mut launch_env = resume_env("claude");
        launch_env.insert("MYCMUX_LAUNCH_EFFORT".to_string(), "low".to_string());
        inherit_claude_resume_effort(&[], &mut launch_env, None, lookup);
        assert_eq!(launch_effort(&launch_env), Some("low"));

        for args in [
            strings(&["--resume", RESUMED_CLAUDE_ID, "--effort", "low"]),
            strings(&["--resume", RESUMED_CLAUDE_ID, "--effort=low"]),
        ] {
            let mut launch_env = resume_env("claude");
            inherit_claude_resume_effort(&args, &mut launch_env, None, lookup);
            assert_eq!(launch_effort(&launch_env), None, "{args:?}");
        }
        assert_eq!(
            calls.get(),
            0,
            "an explicit effort must not cost a transcript read"
        );
    }

    #[test]
    fn only_a_claude_resume_inherits_an_effort() {
        let calls = std::cell::Cell::new(0);
        let lookup = |_: &str, _: Option<&str>, _: &str| {
            calls.set(calls.get() + 1);
            Some("max".to_string())
        };

        for kind in ["codex", "grok"] {
            let mut launch_env = resume_env(kind);
            inherit_claude_resume_effort(&[], &mut launch_env, None, lookup);
            assert_eq!(launch_effort(&launch_env), None, "{kind}");
        }
        // A fresh Claude pane names its kind but resumes nothing.
        let mut launch_env = env(&[("MYCMUX_AGENT_KIND", "claude")]);
        inherit_claude_resume_effort(&[], &mut launch_env, None, lookup);
        assert_eq!(launch_effort(&launch_env), None);
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn a_claude_codex_resume_takes_the_effort_of_its_own_transcript() {
        let mut launch_env = resume_env("claude-codex");
        inherit_claude_resume_effort(&[], &mut launch_env, None, |kind, _, _| {
            assert_eq!(kind, "claude-codex");
            Some("max".to_string())
        });
        assert_eq!(launch_effort(&launch_env), Some("max"));

        for key in ["CLAUDE_CODEX_HOME", "claude_config_dir"] {
            let mut launch_env = resume_env("claude-codex");
            launch_env.insert(key.to_string(), "custom".to_string());
            inherit_claude_resume_effort(&[], &mut launch_env, None, |_, _, _| Some("max".to_string()));
            assert_eq!(launch_effort(&launch_env), None, "{key}");
        }
    }

    #[test]
    fn a_missing_resume_tells_a_launcher_pane_which_agent_to_start() {
        for kind in ["claude", "claude-codex", "grok"] {
            let mut launcher = resume_env(kind);
            drop_missing_resume(&mut launcher, "powershell.exe", kind);
            assert_eq!(launcher.get("MYCMUX_LAUNCH_TARGET").map(String::as_str), Some(kind));
            assert!(!launcher.contains_key("MYCMUX_RESUME"), "{kind}");
            assert!(!launcher.contains_key("MYCMUX_SESSION_ID"), "{kind}");

            let mut direct = resume_env(kind);
            drop_missing_resume(&mut direct, &format!("{kind}.cmd"), kind);
            assert!(!direct.contains_key("MYCMUX_LAUNCH_TARGET"), "{kind}");
            assert!(!direct.contains_key("MYCMUX_RESUME"), "{kind}");
        }
    }

    #[test]
    fn a_missing_wrapper_transcript_takes_the_resume_off_the_launch() {
        // The general check accepts every claude-codex id, so this goes through
        // the caller that the launch path uses after wrapper_restore_error.
        let original = strings(&["-NoLogo", "-File", "launcher.ps1"]);
        let mut args = original.clone();
        let recovery = apply_agent_restore_recovery_args(
            "powershell.exe", &mut args, "claude-codex", RESUMED_CLAUDE_ID, &[], None,
        );
        assert_eq!(recovery, AgentRestoreRecovery::Downgrade);
        assert_eq!(args, original);
    }

    #[test]
    fn live_trial_rejects_folder_continues_before_account_lookup() {
        let check = |command: &str, args: &[&str], mut launch: HashMap<String, String>| {
            let run = |env: &mut HashMap<String, String>| {
                resolve_launch_account::<()>(env, command, &strings(args), |_, _| panic!("unexpected account lookup"))
            };
            assert!(run(&mut launch.clone()).is_ok());
            crate::livebrief::LIVE_FOR_TEST.set(true);
            let result = run(&mut launch);
            crate::livebrief::LIVE_FOR_TEST.set(false);
            result
        };
        for target in ["grok-resume", "agy-resume"] {
            let launch = env(&[("MYCMUX_LAUNCH_TARGET", target)]);
            assert_eq!(check("bash", &["launcher.sh"], launch).unwrap_err(), "grok_record_not_found");
        }
        let direct: &[(&str, &[&str])] = &[
            ("grok", &["--no-alt-screen", "--continue"]), ("GROK.CMD", &["-c"]),
            ("claude", &["--continue"]), ("claude-codex", &["-c"]), ("agy", &["--continue"]),
            ("codex", &["--no-alt-screen", "resume", "--last"]), ("node", &["bin/codex.js", "resume", "--last"]),
        ];
        for &(command, args) in direct {
            assert!(check(command, args, HashMap::new()).is_err());
        }
        assert!(check("pwsh", &["launcher.ps1"], env(&[
            ("MYCMUX_LAUNCH_TARGET", "shell"), ("MYCMUX_LAUNCH_COMMAND", "claude --continue"),
        ])).is_err());
        assert!(check("bash", &["launcher.sh"], env(&[("MYCMUX_LAUNCH_TARGET", "grok")])).is_ok());
        assert!(check("bash", &["launcher.sh"], env(&[
            ("MYCMUX_LAUNCH_TARGET", "grok-resume"), ("MYCMUX_RESUME", "grok"),
        ])).is_ok());
        assert!(check("grok", &["--", "--continue"], HashMap::new()).is_ok());
        assert!(check("codex", &["-c", "key=value", "resume", "--", "--last"], HashMap::new()).is_ok());
    }

    #[test]
    fn grok_latest_skips_current_tabs_across_windows_and_reuses_a_closed_one() {
        use crate::session_state::seat_inputs::{SeatInputs, SeatTab};
        let tab = |n: u32| SeatTab {
            tab_id: format!("tab-{n}"), session_id: format!("pty-{n}"),
            agent_kind: Some("grok".into()), agent_session_id: Some(format!("talk-{n}")),
            account_id: None, parent_tab_id: None, parent_agent_session_id: None, dormant: n == 44, human_wrote: false,
        };
        let mut inputs = SeatInputs::default();
        inputs.set_tabs("main", (0..23).map(tab).collect());
        inputs.set_tabs("other", (23..45).map(tab).collect());
        let mut pending = tab(45);
        pending.agent_session_id = None;
        inputs.set_tabs("pending", vec![pending]);
        let mappings = |ids: Vec<String>| {
            assert_eq!(ids, ["tab-45"]);
            vec!["talk-45".to_string()]
        };
        let ids = grok_tab_ids(inputs.tabs().cloned().collect(), "pty-0", mappings);
        assert!(ids.contains("talk-44") && ids.contains("talk-43") && ids.contains("talk-45"));
        assert!(!ids.contains("talk-0"));
        inputs.set_tabs("other", (23..44).map(tab).collect());
        let ids = grok_tab_ids(inputs.tabs().cloned().collect(), "pty-0", mappings);
        assert!(!ids.contains("talk-44"));
        assert!(ids.contains("talk-43"));
    }

    #[test]
    fn grok_latest_claims_different_conversations_even_before_either_pty_exists() {
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let start = std::sync::Barrier::new(2);
        let launch = |pty: &str| {
            let mut env = env(&[("MYCMUX_LAUNCH_TARGET", "grok-resume")]);
            start.wait();
            let claim = claim_recent_grok(vec![vec![first.clone()], vec![second.clone()]], &mut env, pty, Vec::new)
                .unwrap().unwrap();
            sanitize_launch_env(&mut env);
            let request = requested_conversation("bash", &[], &env).unwrap();
            assert_eq!(request.kind, "grok");
            assert!(!env.contains_key("MYCMUX_LAUNCH_TARGET"));
            (request.agent_session_id, claim)
        };
        let (a, b) = std::thread::scope(|scope| {
            let a = scope.spawn(|| launch("pty-first"));
            let b = launch("pty-second");
            (a.join().unwrap(), b)
        });
        assert_ne!(a.0, b.0);
        assert!([a.0, b.0].contains(&first));
    }

    #[test]
    fn grok_latest_skips_the_previous_launch_after_its_claim_is_released() {
        let first = uuid::Uuid::new_v4().to_string();
        let second = uuid::Uuid::new_v4().to_string();
        let candidates = vec![vec![first.clone()], vec![second.clone()]];
        let mut env = env(&[("MYCMUX_LAUNCH_TARGET", "grok-resume")]);
        assert!(prepare_grok_resume_target(&mut env));
        let claim = claim_recent_grok(candidates.clone(), &mut env, "first", Vec::new).unwrap().unwrap();
        assert_eq!(env["MYCMUX_SESSION_ID"], first);
        drop(claim);
        let owner = || vec![Owner {
            session_id: "first".into(), conversation: Conversation::new("grok", &first).unwrap(),
            is_running: true,
        }];
        let mut next = HashMap::from([("MYCMUX_LAUNCH_TARGET".into(), "grok-resume".into())]);
        let _claim = claim_recent_grok(candidates, &mut next, "next", owner).unwrap().unwrap();
        assert_eq!(next["MYCMUX_SESSION_ID"], second);
        assert!(!prepare_grok_resume_target(&mut next));
    }

    #[test]
    fn grok_latest_with_no_free_history_starts_fresh_and_picker_keeps_its_identity_unknown() {
        let id = uuid::Uuid::new_v4().to_string();
        let mut latest = env(&[("MYCMUX_LAUNCH_TARGET", "grok-resume"), ("MYCMUX_SESSION_ID", "")]);
        assert!(prepare_grok_resume_target(&mut latest));
        assert!(!latest.contains_key("MYCMUX_SESSION_ID"));
        let owner = || vec![Owner {
            session_id: "other".into(), conversation: Conversation::new("grok", &id).unwrap(),
            is_running: true,
        }];
        assert!(claim_recent_grok(vec![vec![id.clone()]], &mut latest, "pty", owner).unwrap().is_none());
        assert_eq!(latest["MYCMUX_LAUNCH_TARGET"], "grok");
        set_fresh_grok_launcher_id(&mut latest, None);
        sanitize_launch_env(&mut latest);
        assert!(is_uuid_like(&latest["MYCMUX_SESSION_ID"]));
        assert_ne!(latest["MYCMUX_SESSION_ID"], id);
        assert!(!latest.contains_key("MYCMUX_RESUME"));

        let mut picker = env(&[("MYCMUX_RESUME", "grok")]);
        assert!(!prepare_grok_resume_target(&mut picker));
        sanitize_launch_env(&mut picker);
        assert_eq!(picker["MYCMUX_LAUNCH_TARGET"], "grok-resume");
        assert!(!picker.contains_key("MYCMUX_SESSION_ID"));
        assert!(requested_conversation("bash", &[], &picker).is_none());
    }

    #[test]
    fn grok_direct_continue_skips_busy_history_and_binds_the_id_before_spawn() {
        let busy = uuid::Uuid::new_v4().to_string();
        let available = uuid::Uuid::new_v4().to_string();
        let owner = || vec![Owner {
            session_id: "other".into(), conversation: Conversation::new("grok", &busy).unwrap(),
            is_running: true,
        }];
        for flag in ["--continue", "-c"] {
            let mut args = strings(&["--no-alt-screen", flag, "--", "--continue"]);
            let mut env = HashMap::new();
            let index = prepare_direct_grok(&mut args, None, None).unwrap();
            let candidates = vec![vec![busy.clone(), available.clone()]];
            let _claim = claim_recent_grok(candidates, &mut env, "direct", owner).unwrap().unwrap();
            bind_direct_grok_continue(&mut args, index, &mut env, None);
            assert_eq!(args, ["--no-alt-screen", "--resume", &available, "--", "--continue"]);
            assert_eq!(requested_conversation("grok", &args, &env).unwrap().agent_session_id, available);

            let mut args = strings(&[flag]);
            let mut env = HashMap::from([("MYCMUX_SESSION_ID".into(), busy.clone())]);
            let index = prepare_direct_grok(&mut args, None, None).unwrap();
            assert!(claim_recent_grok(vec![vec![busy.clone()]], &mut env, "new", owner).unwrap().is_none());
            bind_direct_grok_continue(&mut args, index, &mut env, None);
            assert_eq!(args[0], "--session-id");
            assert!(is_uuid_like(&args[1]));
            assert_ne!(args[1], busy);
            assert_eq!(requested_conversation("grok", &args, &env).unwrap().agent_session_id, args[1]);
        }
        for mut args in [strings(&["--", "--continue"]), strings(&["-p", "--continue"])] {
            assert!(prepare_direct_grok(&mut args, None, None).is_none());
        }
    }

    #[test]
    fn grok_fresh_direct_checks_the_account_and_preserves_the_prompt_and_explicit_resumes() {
        let root = tempfile::tempdir().unwrap();
        let store = agent_restore::GrokSessions::Account(root.path().to_owned());
        let id = uuid::Uuid::new_v4().to_string();
        let mut args = strings(&["--no-alt-screen", "--permission-mode", "auto", "task"]);
        let _ = prepare_direct_grok(&mut args, Some(&store), Some(&id));
        assert_eq!(requested_conversation("grok", &args, &HashMap::new()).unwrap().agent_session_id, id);
        assert_eq!(args.last().unwrap(), "task");
        assert_eq!(args.iter().filter(|a| *a == "--permission-mode").count(), 1);

        std::fs::create_dir_all(root.path().join("other").join(&id)).unwrap();
        let mut another = strings(&["--no-alt-screen", "--permission-mode", "auto"]);
        let _ = prepare_direct_grok(&mut another, Some(&store), Some(&id));
        let new = requested_conversation("grok", &another, &HashMap::new()).unwrap();
        assert!(is_uuid_like(&new.agent_session_id));
        assert_ne!(new.agent_session_id, id);
        let mut chosen = strings(&["--no-alt-screen", "--session-id", &id, "--permission-mode", "auto"]);
        let _ = prepare_direct_grok(&mut chosen, Some(&store), None);
        assert!(is_uuid_like(&chosen[2]));
        assert_ne!(chosen[2], id);
        let mut inline = vec!["--no-alt-screen".to_string(), format!("--session-id={id}")];
        let _ = prepare_direct_grok(&mut inline, Some(&store), None);
        assert_ne!(requested_conversation("grok", &inline, &HashMap::new()).unwrap().agent_session_id, id);
        for original in [
            strings(&["--no-alt-screen", "--resume", &id]),
            strings(&["--no-alt-screen", "--continue"]),
            strings(&["--no-alt-screen", "--resume", &id, "--fork-session", "--session-id", &id]),
            strings(&["--no-alt-screen", "-p", "task"]),
        ] {
            let mut args = original.clone();
            let _ = prepare_direct_grok(&mut args, Some(&store), Some(&id));
            assert_eq!(args, original);
        }
    }

    #[test]
    fn grok_verified_new_launcher_gets_a_backend_id_before_env_cleanup() {
        let mut launch = env(&[("MYCMUX_LAUNCH_TARGET", "grok"), ("MYCMUX_SESSION_ID", RESUMED_CLAUDE_ID)]);
        assert!(needs_fresh_grok_launcher_id(&launch, false));
        let fresh = set_fresh_grok_launcher_id(&mut launch, None);
        sanitize_launch_env(&mut launch);
        assert_ne!(fresh.agent_session_id, RESUMED_CLAUDE_ID);
        assert_eq!(launch["MYCMUX_SESSION_ID"], fresh.agent_session_id);
        assert!(!launch.contains_key("MYCMUX_RESUME"));
        launch.insert("MYCMUX_RESUME".into(), "grok".into());
        assert!(!needs_fresh_grok_launcher_id(&launch, true));
        assert!(!needs_fresh_grok_launcher_id(&env(&[("MYCMUX_LAUNCH_TARGET", "grok")]), false));
    }

    #[test]
    fn an_unused_grok_session_starts_under_a_new_id_that_can_be_tracked() {
        let mut args = strings(&["--no-alt-screen", "--resume", RESUMED_CLAUDE_ID]);
        apply_agent_restore_fallback_args("grok", &mut args, "grok");

        let request = requested_conversation("grok", &args, &HashMap::new()).unwrap();
        assert_eq!(request.kind, "grok");
        assert_ne!(request.agent_session_id, RESUMED_CLAUDE_ID);
        assert!(is_uuid_like(&request.agent_session_id));
        assert_eq!(args[..2], ["--no-alt-screen", "--session-id"]);
        assert_eq!(args[3..], ["--permission-mode", "auto"]);
    }

    #[test]
    fn a_fresh_direct_grok_keeps_the_id_it_was_given() {
        // What the recovery panel sends for "start a new conversation".
        let args = strings(&["--no-alt-screen", "--session-id", RESUMED_CLAUDE_ID]);
        let request = requested_conversation("grok", &args, &HashMap::new()).unwrap();
        assert_eq!(request.agent_session_id, RESUMED_CLAUDE_ID);
    }

    #[test]
    fn direct_hook_retry_gives_a_busy_service_time_to_recover() {
        let mut launch_env = HashMap::new();
        let mut calls = 0;
        let start = std::time::Instant::now();
        grant_direct_hook_capability(&mut launch_env, "claude", false, None, |_| {
            calls += 1;
            if calls == 1 || start.elapsed() < std::time::Duration::from_millis(250) {
                Err("queue_dropped")
            } else {
                Ok("recovered".into())
            }
        });
        assert_eq!(calls, 2);
        assert_eq!(launch_env["MYCMUX_HOOK_CAP"], "recovered");
    }

    #[test]
    fn direct_hook_retry_only_hands_the_cli_the_successful_grant() {
        for command in ["claude", "claude-codex", "codex", "grok"] {
            let mut launch_env = HashMap::new();
            let mut calls = 0;
            grant_direct_hook_capability(&mut launch_env, command, false, None, |_| {
                calls += 1;
                if calls == 1 { Err("queue_dropped") } else { Ok("second".into()) }
            });
            assert_eq!(calls, 2);
            assert_eq!(launch_env["MYCMUX_HOOK_CAP"], "second");
            grant_direct_hook_capability(&mut launch_env, command, false, None, |_| {
                calls += 1;
                Ok("first".into())
            });
            assert_eq!(calls, 3);
        }
        for (command, supervisor) in [("bash", false), ("powershell", false), ("codex", true)] {
            grant_direct_hook_capability(&mut HashMap::new(), command, supervisor, None, |_| {
                panic!("the launcher asks once it knows which CLI it is starting")
            });
        }
    }

    #[tokio::test]
    async fn direct_hook_failure_keeps_launching_and_logs_only_the_tab_and_reason_once() {
        let root = tempfile::tempdir().unwrap();
        let tab = "11111111-2222-4333-8444-555555555555";
        let mut launch_env = env(&[("MYCMUX_LAUNCH_MODEL", "unlogged")]);
        let mut calls = 0;
        crate::diag::with_test_dir(root.path().to_owned(), async {
            grant_direct_hook_capability(&mut launch_env, "claude", false, Some(tab), |_| {
                calls += 1;
                Err("queue_dropped")
            });
        }).await;
        assert_eq!(calls, 2);
        assert_eq!(launch_env, env(&[("MYCMUX_LAUNCH_MODEL", "unlogged")]));
        let log = std::fs::read_to_string(root.path().join("diag.log")).unwrap();
        assert_eq!(log.lines().count(), 1);
        assert_eq!(log.trim_end().split_once(' ').unwrap().1, format!("[hook] tab={tab} reason=unavailable"));
    }

    #[test]
    fn a_fresh_grok_fallback_is_known_to_layout_without_a_hook_but_a_picker_is_not() {
        let mut launch = env(&[("MYCMUX_LAUNCH_TARGET", "grok")]);
        let known = set_fresh_grok_launcher_id(&mut launch, None);
        sanitize_launch_env(&mut launch);
        assert_eq!(known.kind, "grok");
        assert_eq!(known.agent_session_id, launch["MYCMUX_SESSION_ID"]);
        let mut picker = env(&[("MYCMUX_RESUME", "grok")]);
        assert!(!prepare_grok_resume_target(&mut picker));
        sanitize_launch_env(&mut picker);
        assert!(requested_conversation("bash", &[], &picker).is_none());
    }

    #[test]
    fn only_a_cli_started_from_here_is_handed_its_own_hook_grant() {
        use crate::agent_state::{parse_provider, Provider};
        for (command, provider) in [
            ("claude", "claude"), ("C:\\bin\\CLAUDE.EXE", "claude"), ("claude-codex.cmd", "claude"),
            ("/usr/bin/grok", "grok"), ("codex", "codex"),
        ] {
            let mut launch_env = HashMap::new();
            grant_direct_hook_capability(&mut launch_env, command, false, None, |asked| {
                assert_eq!(Some(asked), parse_provider(provider), "{command}");
                Ok(format!("grant-{provider}"))
            });
            assert_eq!(launch_env.get("MYCMUX_HOOK_CAP"), Some(&format!("grant-{provider}")));

            let mut refused = HashMap::new();
            grant_direct_hook_capability(&mut refused, command, false, None, |_| Err("unavailable"));
            assert!(refused.is_empty(), "{command}");
        }
        for command in ["powershell.exe", "/bin/bash", "agy"] {
            assert!(direct_hook_provider(command, false).is_none(), "{command}");
        }
        assert!(matches!(direct_hook_provider("claude", true), Some(Provider::Claude)));
        assert!(direct_hook_provider("codex", true).is_none(), "the restore supervisor asks for its own");
    }

    #[test]
    fn a_session_id_that_is_not_a_uuid_is_never_looked_up() {
        let calls = std::cell::Cell::new(0);
        let lookup = |_: &str, _: Option<&str>, _: &str| {
            calls.set(calls.get() + 1);
            Some("max".to_string())
        };

        for session_id in [
            "",
            "saved",
            r"..\..\secrets",
            "019bc371-82cf-7d82-ad0b-96d026aaca7",
        ] {
            let mut launch_env = env(&[
                ("MYCMUX_RESUME", "claude"),
                ("MYCMUX_SESSION_ID", session_id),
            ]);
            inherit_claude_resume_effort(&[], &mut launch_env, None, lookup);
            assert_eq!(launch_effort(&launch_env), None, "{session_id:?}");
        }
        let mut launch_env = env(&[("MYCMUX_RESUME", "claude")]);
        inherit_claude_resume_effort(&[], &mut launch_env, None, lookup);
        assert_eq!(launch_effort(&launch_env), None);
        assert_eq!(calls.get(), 0);
    }

    #[test]
    fn an_inherited_effort_reaches_the_direct_claude_command_line() {
        let mut args = strings(&["--resume", RESUMED_CLAUDE_ID]);
        let mut launch_env = resume_env("claude");
        inherit_claude_resume_effort(&args, &mut launch_env, None, |_, _, _| Some("max".to_string()));
        normalize_claude_launch_args(&mut args, &launch_env);

        assert_eq!(
            args,
            [
                "--resume",
                RESUMED_CLAUDE_ID,
                "--allow-dangerously-skip-permissions",
                "--permission-mode",
                "auto",
                "--effort",
                "max"
            ]
        );
    }

    #[test]
    fn an_inherited_effort_survives_the_env_sanitizing_on_its_way_to_the_launcher() {
        // launcher.ps1 / launcher.sh read MYCMUX_LAUNCH_EFFORT themselves.
        let mut launch_env = resume_env("claude");
        inherit_claude_resume_effort(
            &strings(&["-NoLogo", "-NoExit", "-File", "launcher.ps1"]),
            &mut launch_env,
            None,
            |_, _, _| Some("max".to_string()),
        );
        sanitize_launch_env(&mut launch_env);

        assert_eq!(launch_effort(&launch_env), Some("max"));
    }

    #[test]
    fn launch_spec_values_accept_gateway_ids_and_refuse_flags_and_shell() {
        for good in [
            "opus",
            "vendor-1.2-tier",
            "anthropic/gateway/fcc/open_router/qwen/qwen3-235b-a22b-2507",
            &"a".repeat(128),
        ] {
            assert!(is_launch_spec_value(good), "{good} should pass");
        }
        for bad in [
            "",
            "--model",
            "/abs/path",
            "a;b",
            "$(bad)",
            "a b",
            "a\\b",
            "open_router/x:y",
            &"a".repeat(129),
        ] {
            assert!(!is_launch_spec_value(bad), "{bad} should be refused");
        }
    }

    #[test]
    fn sanitize_drops_pane_internal_keys_when_no_resume_context() {
        let mut e = env(&[
            ("MYCMUX_PANE_SESSION_ID", "pane-1"),
            ("MYCMUX_TAB_ID", "tab-1"),
            ("MYCMUX_MARKDOWN_OUT", "C:/tmp/out.md"),
            ("__CMUX_LAUNCHER_DONE", "1"),
            ("FOO", "bar"),
        ]);
        sanitize_launch_env(&mut e);
        assert!(!e.contains_key("MYCMUX_PANE_SESSION_ID"));
        assert!(!e.contains_key("MYCMUX_TAB_ID"));
        assert!(!e.contains_key("MYCMUX_MARKDOWN_OUT"));
        assert!(!e.contains_key("__CMUX_LAUNCHER_DONE"));
        assert_eq!(e.get("FOO"), Some(&"bar".to_string()));
    }

    #[test]
    fn sanitize_strips_stray_resume_marker_without_session_id() {
        // Bug class: MYCMUX_RESUME=1 leaks from a parent shell with no SESSION_ID.
        // Must not reach the child or the agent will auto-resume.
        let mut e = env(&[
            ("MYCMUX_RESUME", "claude"),
            ("MYCMUX_RESUME_FORK", "1"),
            ("FOO", "bar"),
        ]);
        sanitize_launch_env(&mut e);
        assert!(!e.contains_key("MYCMUX_RESUME"));
        assert!(!e.contains_key("MYCMUX_RESUME_FORK"));
        assert_eq!(e.get("FOO"), Some(&"bar".to_string()));
    }

    #[test]
    fn sanitize_strips_stray_session_id_without_kind() {
        let mut e = env(&[("MYCMUX_SESSION_ID", "abc-123")]);
        sanitize_launch_env(&mut e);
        assert!(!e.contains_key("MYCMUX_SESSION_ID"));
    }

    #[test]
    fn sanitize_strips_noncanonical_case_aliases_of_ephemeral_keys() {
        let mut e = env(&[
            ("mycmux_pane_session_id", "pane-1"),
            ("MyCmUx_ReSuMe", "claude"),
            ("mYcMuX_hAnDoFf", "codex"),
            ("__cmux_launcher_done", "1"),
            ("SAFE", "value"),
        ]);
        sanitize_launch_env(&mut e);
        assert!(e.keys().all(|key| {
            !key.eq_ignore_ascii_case("MYCMUX_PANE_SESSION_ID")
                && !key.eq_ignore_ascii_case("MYCMUX_RESUME")
                && !key.eq_ignore_ascii_case("MYCMUX_HANDOFF")
                && !key.eq_ignore_ascii_case("__CMUX_LAUNCHER_DONE")
        }));
        assert_eq!(e.get("SAFE"), Some(&"value".to_string()));
    }

    #[test]
    fn isolated_login_panes_are_never_trusted_into_the_live_config() {
        // The pane reads ~/.claude.json from the staging directory, so writing
        // trust into the live file would only churn it for live_sync.
        let e = env(&[
            ("MYCMUX_AGENT_KIND", "claude"),
            ("CLAUDE_CONFIG_DIR", "C:/data/cli_login_staging/abc"),
        ]);
        assert!(!should_trust_claude_workspace("claude", &e));
        assert!(!should_trust_claude_workspace(
            "C:/tools/claude.cmd",
            &env(&[("CLAUDE_CONFIG_DIR", "C:/data/cli_login_staging/abc")]),
        ));
    }

    #[test]
    fn ordinary_claude_panes_still_trust_their_workspace() {
        assert!(should_trust_claude_workspace(
            "claude",
            &env(&[("HOME", "/home/u")])
        ));
        assert!(should_trust_claude_workspace(
            "bash",
            &env(&[("MYCMUX_AGENT_KIND", "claude")])
        ));
        assert!(!should_trust_claude_workspace("bash", &env(&[])));
    }

    #[test]
    fn sanitize_keeps_legitimate_resume_payload() {
        let mut e = env(&[
            ("MYCMUX_RESUME", "claude"),
            ("MYCMUX_SESSION_ID", "abc-123"),
            ("MYCMUX_AGENT_KIND", "claude"),
            ("MYCMUX_RESUME_FORK", "1"),
            ("MYCMUX_PANE_SESSION_ID", "should-be-stripped"),
            ("__CMUX_LAUNCHER_DONE", "1"),
            ("HOME", "/home/u"),
        ]);
        sanitize_launch_env(&mut e);
        assert_eq!(e.get("MYCMUX_RESUME").map(String::as_str), Some("claude"));
        assert_eq!(
            e.get("MYCMUX_SESSION_ID").map(String::as_str),
            Some("abc-123")
        );
        assert_eq!(
            e.get("MYCMUX_AGENT_KIND").map(String::as_str),
            Some("claude")
        );
        assert!(!e.contains_key("MYCMUX_RESUME_FORK"));
        assert!(!e.contains_key("MYCMUX_PANE_SESSION_ID"));
        assert!(!e.contains_key("__CMUX_LAUNCHER_DONE"));
        assert_eq!(e.get("HOME").map(String::as_str), Some("/home/u"));
    }

    #[test]
    fn sanitize_strips_fork_marker_from_codex_resume_payload() {
        let mut e = env(&[
            ("MYCMUX_RESUME", "codex"),
            ("MYCMUX_SESSION_ID", "abc-123"),
            ("MYCMUX_AGENT_KIND", "codex"),
            ("MYCMUX_RESUME_FORK", "1"),
        ]);
        sanitize_launch_env(&mut e);
        assert_eq!(e.get("MYCMUX_RESUME").map(String::as_str), Some("codex"));
        assert_eq!(
            e.get("MYCMUX_SESSION_ID").map(String::as_str),
            Some("abc-123")
        );
        assert!(!e.contains_key("MYCMUX_RESUME_FORK"));
    }

    #[test]
    fn sanitize_keeps_legitimate_handoff_payload() {
        let mut e = env(&[
            ("MYCMUX_HANDOFF", "codex"),
            ("MYCMUX_HANDOFF_FROM", "claude"),
            ("MYCMUX_HANDOFF_PROMPT_FILE", "/tmp/p.md"),
            ("MYCMUX_HANDOFF_FROM_SESSION", "src-sess"),
            ("MYCMUX_HANDOFF_LAUNCH_KIND", "handoff"),
            ("MYCMUX_TAB_ID", "should-be-stripped"),
        ]);
        sanitize_launch_env(&mut e);
        assert_eq!(e.get("MYCMUX_HANDOFF").map(String::as_str), Some("codex"));
        assert_eq!(
            e.get("MYCMUX_HANDOFF_FROM_SESSION").map(String::as_str),
            Some("src-sess")
        );
        assert_eq!(
            e.get("MYCMUX_HANDOFF_LAUNCH_KIND").map(String::as_str),
            Some("handoff")
        );
        assert!(!e.contains_key("MYCMUX_TAB_ID"));
    }

    fn fake_account_token(now: chrono::DateTime<chrono::Utc>) -> crate::cli_accounts::launch_tokens::LaunchToken {
        crate::cli_accounts::launch_tokens::LaunchToken {
            token: format!("sk-ant-oat01-{}", "a".repeat(32)), expires_at: now + chrono::Duration::days(1),
            status: serde_json::from_value(serde_json::json!({
                "profile_id":"claude-fixture", "registered_at":"2026-11-11T00:00:00Z",
                "expires_at":"2027-11-11T00:00:00Z", "owner_check":"unverified", "fingerprint":"0123456789"
            })).unwrap(),
        }
    }

    #[test]
    fn explicit_claude_account_injection_supports_launcher_restore_and_direct_command() {
        let now = chrono::Utc::now();
        for (command, launch) in [
            ("pwsh", vec![("MYCMUX_LAUNCH_TARGET", "claude")]),
            ("bash", vec![("MYCMUX_RESUME", "claude"), ("MYCMUX_SESSION_ID", "saved-session")]),
            ("bash", vec![("MYCMUX_AGENT_KIND", "claude"), ("MYCMUX_SESSION_ID", "saved-session")]),
            ("C:\\bin\\CLAUDE.EXE", vec![]), ("/usr/local/bin/claude", vec![]),
        ] {
            let mut e = env(&launch);
            e.insert("MYCMUX_LAUNCH_ACCOUNT".into(), "claude-1a2b3c4d".into());
            e.insert("mycmux_launch_account".into(), "claude-forged".into());
            sanitize_launch_env(&mut e);
            inject_claude_launch_account(&mut e, command, false, |id| {
                assert_eq!(id, "claude-1a2b3c4d"); Ok(Some(fake_account_token(now)))
            }, now).unwrap();
            assert_eq!(e["CLAUDE_CODE_OAUTH_TOKEN"], fake_account_token(now).token);
            assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")));
        }
    }

    #[test]
    fn explicit_claude_account_missing_expired_and_lookup_errors_never_inject_or_expose_secrets() {
        use crate::cli_accounts::{ERR_LAUNCH_TOKEN_MISSING, ERR_LAUNCH_TOKEN_EXPIRED, ERR_SNAPSHOT_UNAVAILABLE};
        let now = chrono::Utc::now();
        for (mode, expected) in [(0, ERR_LAUNCH_TOKEN_MISSING), (1, ERR_LAUNCH_TOKEN_EXPIRED),
            (2, ERR_SNAPSHOT_UNAVAILABLE)] {
            let mut e = env(&[("MYCMUX_LAUNCH_TARGET", "claude"), ("MYCMUX_LAUNCH_ACCOUNT", "claude-1a2b3c4d")]);
            let error = inject_claude_launch_account(&mut e, "bash", false, |_| {
                if mode == 0 { return Ok(None); }
                if mode == 2 { return Err(fake_account_token(now).token); }
                let mut token = fake_account_token(now);
                token.expires_at = now - chrono::Duration::seconds(1);
                Ok(Some(token))
            }, now).unwrap_err();
            assert_eq!(error, expected);
            assert!(!error.contains("sk-ant-"));
            assert!(!e.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
            assert!(!e.contains_key("MYCMUX_LAUNCH_ACCOUNT"));
        }
    }

    fn assert_inject_claude_launch_account_preserves_mismatch(expected: &str) {
        let now = chrono::Utc::now();
        let secret = fake_account_token(now).token;
        let mut e = env(&[("MYCMUX_LAUNCH_TARGET", "claude"),
            ("MYCMUX_LAUNCH_ACCOUNT", "claude-1a2b3c4d"),
            ("mycmux_launch_account", "claude-forged")]);
        e.insert("CLAUDE_CODE_OAUTH_TOKEN".into(), secret.clone());
        e.insert("claude_code_oauth_token".into(), secret.clone());
        sanitize_launch_env(&mut e);
        let error = inject_claude_launch_account(&mut e, "bash", false,
            |_| Err(expected.to_string()), now).unwrap_err();
        assert_eq!(error, expected);
        assert!(!error.contains("sk-ant-"));
        assert!(!error.contains(&secret));
        assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("CLAUDE_CODE_OAUTH_TOKEN")));
        assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")));
    }

    #[test]
    fn inject_claude_launch_account_preserves_owner_mismatch() {
        assert_inject_claude_launch_account_preserves_mismatch(crate::cli_accounts::ERR_LAUNCH_TOKEN_OWNER_MISMATCH);
    }

    #[test]
    fn inject_claude_launch_account_preserves_record_mismatch() {
        assert_inject_claude_launch_account_preserves_mismatch(crate::cli_accounts::ERR_LAUNCH_TOKEN_RECORD_MISMATCH);
    }

    #[test]
    fn fixr_r06_reattach_consumes_selector_without_reading_missing_expired_or_failed_store() {
        let now = chrono::Utc::now();
        for unavailable in ["missing", "expired", "store error"] {
            let mut e = env(&[("MYCMUX_LAUNCH_TARGET", "claude"),
                ("MYCMUX_LAUNCH_ACCOUNT", "claude-1a2b3c4d"),
                ("mycmux_launch_account", "forged"), ("Mycmux_Launch_Account", "forged")]);
            inject_claude_launch_account(&mut e, "claude", true,
                |_| panic!("reattach must not read a {unavailable} token"), now).unwrap();
            assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")));
            assert!(!e.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
        }
    }

    #[test]
    fn explicit_account_is_consumed_without_lookup_for_other_agents_and_invalid_ids() {
        let now = chrono::Utc::now();
        for target in ["codex", "claude-codex", "grok"] {
            for command in ["bash", target] {
                let mut e = env(&[("MYCMUX_LAUNCH_TARGET", target), ("MYCMUX_LAUNCH_ACCOUNT", "claude-1a2b3c4d")]);
                inject_claude_launch_account(&mut e, command, false, |_| panic!("non-Claude lookup"), now).unwrap();
                assert!(!e.contains_key("CLAUDE_CODE_OAUTH_TOKEN"));
                assert!(!e.contains_key("MYCMUX_LAUNCH_ACCOUNT"));
            }
        }
        for id in ["../claude-escape", "claude-../../escape", "", "wrong-prefix"] {
            let mut e = env(&[("MYCMUX_LAUNCH_TARGET", "claude"), ("MYCMUX_LAUNCH_ACCOUNT", id)]);
            let error = inject_claude_launch_account(&mut e, "claude", false, |_| panic!("invalid id lookup"), now).unwrap_err();
            assert_eq!(error, crate::cli_accounts::ERR_LAUNCH_ACCOUNT_NOT_FOUND);
            assert!(!error.contains("sk-ant-"));
            assert!(!e.contains_key("MYCMUX_LAUNCH_ACCOUNT"));
        }
        let mut default_env = env(&[("MYCMUX_LAUNCH_TARGET", "claude"), ("KEEP", "value")]);
        let before = default_env.clone();
        inject_claude_launch_account(&mut default_env, "claude", false, |_| panic!("default lookup"), now).unwrap();
        assert_eq!(default_env, before);
    }

    #[test]
    fn sanitize_always_drops_frontend_oauth_token_and_case_aliases() {
        let fake = fake_account_token(chrono::Utc::now()).token;
        let mut e = env(&[("CLAUDE_CODE_OAUTH_TOKEN", &fake), ("claude_code_oauth_token", &fake),
            ("Claude_Code_Oauth_Token", &fake), ("MYCMUX_LAUNCH_TARGET", "claude"),
            ("MYCMUX_RESUME", "claude"), ("MYCMUX_SESSION_ID", "saved-session")]);
        sanitize_launch_env(&mut e);
        assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("CLAUDE_CODE_OAUTH_TOKEN")));
        assert_eq!(e["MYCMUX_RESUME"], "claude");
    }

    #[test]
    fn sanitize_drops_forged_launch_kind() {
        let mut e = env(&[
            ("MYCMUX_LAUNCH_KIND", "resume"),
            ("mycmux_launch_kind", "handoff"),
            ("MYCMUX_RESUME", "claude"),
            ("MYCMUX_SESSION_ID", "saved-id"),
        ]);
        sanitize_launch_env(&mut e);
        assert!(!e.keys().any(|key| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_KIND")));
    }

    #[test]
    fn direct_agent_launch_kind_follows_final_command() {
        let cases: &[(&str, &[&str], Option<&str>)] = &[
            ("claude.exe", &["--resume", "saved-id"], Some("resume")),
            ("claude", &["--resume", "saved-id", "--fork-session"], Some("resume")),
            ("claude", &["--session-id", "saved-id"], Some("new")),
            ("codex.exe", &["resume", "--last"], Some("resume")),
            ("codex", &["--no-alt-screen"], Some("new")),
            ("grok", &["--continue"], Some("resume")),
            ("grok", &["--no-alt-screen"], Some("new")),
            ("claude-codex", &["--resume", "saved-id"], Some("resume")),
            ("powershell.exe", &["-NoExit"], None),
        ];
        for (command, args, expected) in cases {
            let args = args.iter().map(|arg| arg.to_string()).collect::<Vec<_>>();
            assert_eq!(launch_kind_for_agent(command, &args), *expected, "{command}");
        }
    }

    #[test]
    fn terminal_shell_accepts_verbatim_command_and_rejects_unsafe_envelopes() {
        let command = r#" printf '%s' \"quoted\"; echo $value | cat # 日本語 "#;
        let mut valid = env(&[("MYCMUX_LAUNCH_TARGET", "shell"), ("MYCMUX_LAUNCH_COMMAND", command)]);
        assert!(validate_terminal_shell_launch(&mut valid).is_ok());
        sanitize_launch_env(&mut valid);
        assert_eq!(valid.get("MYCMUX_LAUNCH_COMMAND").map(String::as_str), Some(command));
        for bad in ["", " ", "echo ok\necho bad", "echo\rok", "echo\tok", "echo\u{1b}ok", "echo\u{85}ok", "echo\u{2028}ok", "echo\u{2029}ok"] {
            let mut invalid = env(&[("MYCMUX_LAUNCH_TARGET", "shell"), ("MYCMUX_LAUNCH_COMMAND", bad)]);
            let error = validate_terminal_shell_launch(&mut invalid).unwrap_err();
            assert_eq!(error, "Terminal command must be one line of at most 4096 characters");
        }
        let mut boundary = env(&[("MYCMUX_LAUNCH_TARGET", "shell"), ("MYCMUX_LAUNCH_COMMAND", &"x".repeat(4096))]);
        assert!(validate_terminal_shell_launch(&mut boundary).is_ok());
        boundary.insert("MYCMUX_LAUNCH_COMMAND".into(), "x".repeat(4097));
        assert!(validate_terminal_shell_launch(&mut boundary).is_err());
        boundary.insert("MYCMUX_LAUNCH_COMMAND".into(), "\u{1f600}".repeat(2049));
        assert!(validate_terminal_shell_launch(&mut boundary).is_err());
        for target in ["invalid", "shell;echo secret", "claude"] {
            let mut invalid = env(&[("MYCMUX_LAUNCH_TARGET", target), ("MYCMUX_LAUNCH_COMMAND", "secret")]);
            let error = validate_terminal_shell_launch(&mut invalid).unwrap_err();
            assert!(!error.contains("secret"));
        }
        let mut aliases = env(&[("mycmux_launch_command", "secret"), ("mycmux_launch_target", "shell")]);
        assert!(validate_terminal_shell_launch(&mut aliases).is_ok());
        assert!(aliases.is_empty());
    }

    #[test]
    fn agy_continue_target_and_agy_handoff_reach_the_launcher() {
        let mut resume = env(&[("MYCMUX_LAUNCH_TARGET", "agy-resume")]);
        assert!(validate_terminal_shell_launch(&mut resume).is_ok());
        sanitize_launch_env(&mut resume);
        assert_eq!(resume.get("MYCMUX_LAUNCH_TARGET").map(String::as_str), Some("agy-resume"));

        let mut handoff = env(&[
            ("MYCMUX_LAUNCH_TARGET", "agy"),
            ("MYCMUX_HANDOFF", "agy"),
            ("MYCMUX_HANDOFF_PROMPT_FILE", "C:/prompts/task.md"),
            ("MYCMUX_HANDOFF_FROM_SESSION", "caller-session"),
        ]);
        sanitize_launch_env(&mut handoff);
        assert_eq!(handoff.get("MYCMUX_HANDOFF").map(String::as_str), Some("agy"));
        assert_eq!(handoff.get("MYCMUX_HANDOFF_PROMPT_FILE").map(String::as_str), Some("C:/prompts/task.md"));
    }

    #[test]
    fn sanitize_keeps_cursor_fresh_prompt_payload() {
        for from_session in ["external", "caller-session"] {
            let mut e = env(&[
                ("MYCMUX_LAUNCH_TARGET", "cursor"),
                ("MYCMUX_HANDOFF", "cursor"),
                ("MYCMUX_HANDOFF_PROMPT_FILE", "C:/prompts/task.md"),
                ("MYCMUX_HANDOFF_FROM_SESSION", from_session),
                ("MYCMUX_HANDOFF_LAUNCH_KIND", "new"),
                ("MYCMUX_LAUNCH_MODEL", "composer-2.5"),
            ]);
            let expected = e.clone();
            sanitize_launch_env(&mut e);
            assert_eq!(e, expected, "Cursor prompt source: {from_session}");
        }
    }

    #[test]
    fn sanitize_drops_partial_handoff_without_from_session() {
        // Incomplete handoff payload — likely env leak — must be stripped wholesale.
        let mut e = env(&[
            ("MYCMUX_HANDOFF", "codex"),
            ("MYCMUX_HANDOFF_PROMPT_FILE", "/tmp/p.md"),
            ("MYCMUX_HANDOFF_LAUNCH_KIND", "new"),
        ]);
        sanitize_launch_env(&mut e);
        assert!(!e.contains_key("MYCMUX_HANDOFF"));
        assert!(!e.contains_key("MYCMUX_HANDOFF_PROMPT_FILE"));
        assert!(!e.contains_key("MYCMUX_HANDOFF_LAUNCH_KIND"));
    }

    #[test]
    fn sanitize_rejects_unknown_agent_kind() {
        // Spoofing attempt: MYCMUX_RESUME=evil with a SESSION_ID. is_agent_session_kind
        // should reject "evil" and the whole resume trio must be stripped.
        let mut e = env(&[("MYCMUX_RESUME", "evil"), ("MYCMUX_SESSION_ID", "abc-123")]);
        sanitize_launch_env(&mut e);
        assert!(!e.contains_key("MYCMUX_RESUME"));
        assert!(!e.contains_key("MYCMUX_SESSION_ID"));
    }

    #[test]
    fn restore_missing_codex_session_starts_fresh_without_last() {
        let mut args = vec![
            "resume".to_string(),
            "--no-alt-screen".to_string(),
            "-C".to_string(),
            "C:\\work".to_string(),
            "missing-session".to_string(),
        ];
        apply_agent_restore_fallback_args("codex", &mut args, "codex");
        assert_eq!(
            args,
            vec![
                "--no-alt-screen".to_string(),
            ]
        );
        assert!(!args.iter().any(|arg| arg == "missing-session"));
        assert!(!args.iter().any(|arg| arg == "--last"));
    }

    #[test]
    fn restore_missing_requested_id_does_not_probe_any_fallback() {
        let mut args = vec![
            "--allow-dangerously-skip-permissions".to_string(),
            "--permission-mode".to_string(),
            "auto".to_string(),
            "--resume".to_string(),
            "missing-session".to_string(),
        ];
        let fallback_ids = vec![
            "also-missing".to_string(),
            "existing-transcript".to_string(),
            "later-existing-transcript".to_string(),
        ];

        let recovery = apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            "missing-session",
            &fallback_ids,
            Some("C:\\work"),
            |_, session_id, _| {
                assert_eq!(session_id, "missing-session");
                false
            },
        );

        assert_eq!(recovery, AgentRestoreRecovery::Downgrade);
        assert!(!args.iter().any(|arg| arg == "existing-transcript"));
        assert!(!args.iter().any(|arg| arg == "missing-session"));
        assert!(!args.iter().any(|arg| arg == "--continue"));
    }

    #[test]
    fn restore_invalid_agent_session_starts_fresh_for_every_agent_kind() {
        for (command, kind) in [
            ("claude", "claude"),
            ("codex", "codex"),
            ("claude-codex", "claude-codex"),
            ("grok", "grok"),
        ] {
            let mut args = vec![
                "resume".to_string(),
                "--resume".to_string(),
                "missing-session".to_string(),
                "--continue".to_string(),
                "--last".to_string(),
            ];

            apply_agent_restore_fallback_args(command, &mut args, kind);

            assert!(
                !args.iter().any(|arg| {
                    matches!(arg.as_str(), "resume" | "--resume" | "--continue" | "--last" | "missing-session")
                }),
                "{kind} restore args unexpectedly retained a resume fallback: {args:?}",
            );
            if kind == "grok" {
                assert_eq!(args[..2], ["--no-alt-screen", "--session-id"]);
            }
        }
    }

    #[test]
    fn restore_missing_requested_id_starts_fresh_without_continue() {
        let mut args = vec!["--resume".to_string(), "missing-session".to_string()];
        let fallback_ids = vec!["also-missing".to_string()];

        let recovery = apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            "missing-session",
            &fallback_ids,
            Some("C:\\work"),
            |_, _, _| false,
        );

        assert_eq!(recovery, AgentRestoreRecovery::Downgrade);
        assert_eq!(
            args,
            vec![
                "--allow-dangerously-skip-permissions".to_string(),
                "--permission-mode".to_string(),
                "auto".to_string(),
            ]
        );
        assert!(!args.iter().any(|arg| arg == "--continue"));
    }

    #[test]
    fn a_claude_session_nobody_wrote_to_starts_under_the_same_id() {
        // The pane was opened and never typed into, so there is no transcript
        // to find — and nothing to lose by starting under the id it carries.
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let mut args = vec![
            "--allow-dangerously-skip-permissions".to_string(),
            "--permission-mode".to_string(),
            "auto".to_string(),
            "--resume".to_string(),
            session_id.to_string(),
        ];

        let recovery = apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            session_id,
            &[],
            Some(dir.path().to_str().unwrap()),
            |_, _, _| false,
        );

        assert_eq!(recovery, AgentRestoreRecovery::FreshUnderRequestedId);
        assert_eq!(
            args,
            vec![
                "--allow-dangerously-skip-permissions".to_string(),
                "--permission-mode".to_string(),
                "auto".to_string(),
                "--session-id".to_string(),
                session_id.to_string(),
            ]
        );
    }

    #[test]
    fn a_pinned_id_keeps_the_model_and_effort_the_pane_was_launched_with() {
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let mut args = vec![
            "--model".to_string(),
            "opus".to_string(),
            "--resume".to_string(),
            session_id.to_string(),
        ];

        apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            session_id,
            &[],
            Some(dir.path().to_str().unwrap()),
            |_, _, _| false,
        );

        assert!(args.windows(2).any(|pair| pair == ["--model", "opus"]));
        assert!(args.windows(2).any(|pair| pair == ["--session-id", session_id]));
    }

    #[test]
    fn a_launcher_command_is_left_to_pin_the_id_itself() {
        // launcher.sh reads MYCMUX_SESSION_ID and writes the pane mapping; its
        // arguments must not be rewritten into a Claude command line.
        let dir = tempfile::tempdir().unwrap();
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let mut args = vec!["-i".to_string(), "-c".to_string(), "source launcher.sh".to_string()];
        let original = args.clone();

        let recovery = apply_agent_restore_recovery_args_with(
            "/bin/bash",
            &mut args,
            "claude",
            session_id,
            &[],
            Some(dir.path().to_str().unwrap()),
            |_, _, _| false,
        );

        assert_eq!(recovery, AgentRestoreRecovery::FreshUnderRequestedId);
        assert_eq!(args, original);
    }

    #[test]
    fn a_session_id_without_a_working_directory_still_starts_fresh() {
        let session_id = "019bc371-82cf-7d82-ad0b-96d026aaca73";
        let mut args = vec!["--resume".to_string(), session_id.to_string()];

        let recovery = apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            session_id,
            &[],
            Some(r"C:\definitely-not-a-directory-9f2a"),
            |_, _, _| false,
        );

        assert_eq!(recovery, AgentRestoreRecovery::Downgrade);
        assert!(!args.iter().any(|arg| arg == "--session-id"));
    }

    #[test]
    fn restore_valid_requested_id_ignores_fallbacks() {
        let mut args = vec!["--resume".to_string(), "requested-session".to_string()];
        let original = args.clone();
        let fallback_ids = vec!["existing-transcript".to_string()];

        let recovery = apply_agent_restore_recovery_args_with(
            "claude",
            &mut args,
            "claude",
            "requested-session",
            &fallback_ids,
            Some("C:\\work"),
            |_, session_id, _| {
                assert_eq!(session_id, "requested-session");
                true
            },
        );

        assert_eq!(recovery, AgentRestoreRecovery::RequestedValid);
        assert_eq!(args, original);
    }

    #[test]
    fn restore_fallback_args_leave_launcher_shell_args_alone() {
        let mut args = vec![
            "-i".to_string(),
            "-c".to_string(),
            "source \"$HOME/.mycmux/bin/launcher.sh\"".to_string(),
        ];
        let original = args.clone();
        apply_agent_restore_fallback_args("bash", &mut args, "codex");
        assert_eq!(args, original);
    }

    #[test]
    fn injects_no_color_for_direct_agy_launch() {
        let mut e = env(&[]);
        inject_no_color_for_agy("agy", &mut e);
        assert_eq!(e.get("NO_COLOR"), Some(&"1".to_string()));
    }

    #[test]
    fn injects_no_color_for_antigravity_and_gemini_leaves_too() {
        let mut e = env(&[]);
        inject_no_color_for_agy(
            "C:\\Users\\example\\AppData\\Local\\agy\\bin\\antigravity.exe",
            &mut e,
        );
        assert_eq!(e.get("NO_COLOR"), Some(&"1".to_string()));

        let mut e2 = env(&[]);
        inject_no_color_for_agy("gemini", &mut e2);
        assert_eq!(e2.get("NO_COLOR"), Some(&"1".to_string()));
    }

    #[test]
    fn injects_no_color_leaves_existing_value_alone() {
        let mut e = env(&[("NO_COLOR", "0")]);
        inject_no_color_for_agy("agy", &mut e);
        assert_eq!(e.get("NO_COLOR"), Some(&"0".to_string()));
    }

    #[test]
    fn does_not_inject_no_color_for_unrelated_commands() {
        let mut e = env(&[]);
        inject_no_color_for_agy("bash", &mut e);
        assert!(!e.contains_key("NO_COLOR"));
    }

    #[test]
    fn a_hidden_detached_window_does_not_make_the_whole_app_look_hidden() {
        let live: std::collections::HashSet<String> =
            ["main", "pane-1"].into_iter().map(String::from).collect();
        let mut tracked = HashMap::new();

        assert!(merge_window_frontend_visibility(
            &mut tracked,
            Some(&live),
            "main",
            true
        ));
        // The detached window goes behind something; main is still on screen.
        assert!(merge_window_frontend_visibility(
            &mut tracked,
            Some(&live),
            "pane-1",
            false
        ));
        // Only once every window is hidden does the app count as hidden.
        assert!(!merge_window_frontend_visibility(
            &mut tracked,
            Some(&live),
            "main",
            false
        ));
    }

    #[test]
    fn a_closed_window_stops_holding_the_aggregate_up() {
        let mut tracked = HashMap::new();
        let both: std::collections::HashSet<String> =
            ["main", "pane-1"].into_iter().map(String::from).collect();
        merge_window_frontend_visibility(&mut tracked, Some(&both), "pane-1", true);

        let only_main: std::collections::HashSet<String> =
            ["main"].into_iter().map(String::from).collect();
        assert!(!merge_window_frontend_visibility(
            &mut tracked,
            Some(&only_main),
            "main",
            false
        ));
        assert_eq!(tracked.len(), 1);
    }
}

#[cfg(test)]
mod f4_profile_owner_tests {
    use super::*;
    #[test]
    fn f4_codex_profile_retains_the_duplicate_launch_owner() {
        let args = ["codex", "-p", "sample-profile", "resume", "11111111-1111-4111-8111-111111111111"].map(str::to_string);
        let interactive = !crate::agent_state::is_noninteractive_agent("codex", &args);
        let conversation = Conversation::new("codex", &args[4]).unwrap();
        assert_eq!(owner_conversation(interactive, None, Some(conversation.clone()), None, None, None), Some(conversation));
    }
}

#[cfg(test)]
mod n3_restore_bindings {
    use super::*;
    fn restore_entry(command: &str, args: &[String], env: &HashMap<String, String>, reason: Option<&str>) -> bool {
        codex_restore_requested(command, args, env, reason)
    }
    fn restore_wrapper(command: &str, args: &mut Vec<String>) -> String {
        wrap_codex_restore(command, args, "codex", &["--no-alt-screen".into()])
    }
    include!("../../../tests/helpers/codex_restore_native.rs");
}

#[cfg(test)]
mod account_homes_terminal_tests {
    use super::*;
    use crate::cli_accounts::{CliProvider, account_homes, ERR_LAUNCH_ACCOUNT_NOT_FOUND};
    use std::cell::Cell;
    fn args(values: &[&str]) -> Vec<String> { values.iter().map(|s| (*s).into()).collect() }
    fn env(kind: &str, account: &str) -> HashMap<String, String> {
        HashMap::from([("MYCMUX_LAUNCH_TARGET".into(), kind.into()), ("MYCMUX_LAUNCH_ACCOUNT".into(), account.into())])
    }
    fn registry_fixture(base: &Path, provider: &str, id: &str) {
        let text = serde_json::json!({"version":1,"profiles":[{"id":id,"provider":provider,"label":"fixture","identity_key":"fixture-owner","captured_at":"2026-11-11T00:00:00Z"}]});
        std::fs::write(base.join("cli_accounts.json"), serde_json::to_vec(&text).unwrap()).unwrap();
    }
    #[test]
    fn account_homes_provider_mismatches_fail_before_a_spawn_or_source_lookup() {
        for (launch, registered, id) in [("codex", "claude", "claude-fixture"), ("grok", "claude", "claude-fixture"), ("claude", "codex", "codex-fixture"), ("codex", "grok", "grok-fixture")] {
            let base = tempfile::tempdir().unwrap(); registry_fixture(base.path(), registered, id);
            let spawns = Cell::new(0); let sources = Cell::new(0);
            let result = resolve_launch_account(&mut env(launch, id), launch, &[], |provider, id|
                resolve_registered_launch_context(base.path(), provider, id, "fixture-pty", |_| false, |_| { sources.set(sources.get()+1); Ok(base.path().join("fixture-source")) }, || panic!("no saved change")))
                .map(|_| spawns.set(spawns.get()+1));
            assert_eq!(result.unwrap_err(), ERR_LAUNCH_ACCOUNT_NOT_FOUND);
            assert_eq!(spawns.get(), 0); assert_eq!(sources.get(), 0);
        }
    }
    #[test]
    fn account_homes_unknown_and_not_ready_launches_do_not_spawn_or_fall_back() {
        let base = tempfile::tempdir().unwrap();
        for (id, expected) in [("codex-missing", ERR_LAUNCH_ACCOUNT_NOT_FOUND), ("codex-fixture", account_homes::ERR_HOME_NOT_READY)] {
            registry_fixture(base.path(), "codex", "codex-fixture");
            let spawns = Cell::new(0);
            let result = resolve_launch_account(&mut env("codex", id), "codex", &[], |provider, id|
                resolve_registered_launch_context(base.path(), provider, id, "fixture-pty", |_| false, |_| Ok(base.path().join("source")), || panic!("no saved change")))
                .map(|_| spawns.set(1));
            assert_eq!(result.unwrap_err(), expected); assert_eq!(spawns.get(), 0);
        }
    }
    #[test]
    fn account_homes_resolver_consumes_only_private_selectors_and_preserves_claude() {
        for kind in ["codex", "grok"] {
            for (command, argv, resume) in [(kind, vec![], false), ("pwsh", args(&["-File", "launcher.ps1"]), true), ("node", args(&[&format!("/fixture/{kind}.js")]), false)] {
                let mut selected = env(kind, &format!("{kind}-fixture"));
                selected.insert("mycmux_launch_account".into(), "forged".into());
                if resume { selected.insert("MYCMUX_RESUME".into(), kind.into()); selected.insert("MYCMUX_SESSION_ID".into(), "11111111-1111-4111-8111-111111111111".into()); }
                let result = resolve_launch_account(&mut selected, command, &argv, |provider, id| {
                    assert_eq!(account_homes::provider_name(provider).unwrap(), kind);
                    assert_eq!(id, format!("{kind}-fixture")); Ok(Some(provider))
                }).unwrap();
                assert!(result.is_some()); assert!(!selected.keys().any(|key| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")));
            }
        }
        let mut selected = env("claude", "claude-fixture");
        let result = resolve_launch_account::<()>(&mut selected, "claude", &[], |provider, _| { assert_eq!(provider, CliProvider::Claude); Ok(None) }).unwrap();
        assert!(result.is_none()); assert!(selected.contains_key("MYCMUX_LAUNCH_ACCOUNT"));
        inject_claude_launch_account(&mut selected, "claude", false, |_| Ok(Some(crate::cli_accounts::launch_tokens::LaunchToken {
            token: "fixture-long-lived-token".into(), expires_at: chrono::Utc::now()+chrono::Duration::days(1), status: serde_json::from_value(serde_json::json!({
                "profile_id":"claude-fixture", "registered_at":"2026-11-11T00:00:00Z",
                "expires_at":"2027-11-11T00:00:00Z", "owner_check":"unverified", "fingerprint":"0123456789"
            })).unwrap() })), chrono::Utc::now()).unwrap();
        assert_eq!(selected.get("CLAUDE_CODE_OAUTH_TOKEN").map(String::as_str), Some("fixture-long-lived-token"));
        for kind in ["claude-codex", "shell"] {
            assert!(resolve_launch_account::<()>(&mut env(kind, "claude-fixture"), kind, &[], |_,_| panic!("non-private lookup")).unwrap().is_none());
        }
    }
    #[test]
    fn account_homes_conflicting_kind_or_invalid_id_cannot_reach_the_lookup() {
        for kind in ["codex", "grok"] {
            let mut selected = env(kind, "claude-fixture");
            selected.insert("MYCMUX_RESUME".into(), "claude".into());
            assert_eq!(resolve_launch_account::<()>(&mut selected, kind, &[], |_,_| panic!("conflicting kinds")).unwrap_err(), ERR_LAUNCH_ACCOUNT_NOT_FOUND);
            assert!(resolve_launch_account::<()>(&mut env(kind, "../escape"), kind, &[], |_,_| panic!("invalid id")).is_err());
        }
    }
    #[test]
    fn account_homes_default_env_and_arguments_only_lose_reserved_keys() {
        let mut selected = HashMap::from([("KEEP".into(), "kept".into()), ("mycmux_launch_account".into(), "forged".into())]);
        for key in account_homes::HOME_ENV_KEYS { selected.insert(key.to_string(), "forged".into()); selected.insert(key.to_ascii_lowercase(), "forged".into()); }
        assert!(resolve_launch_account::<()>(&mut selected, "codex", &[], |_,_| panic!("default must not look up an account")).unwrap().is_none());
        sanitize_launch_env(&mut selected);
        assert_eq!(selected, HashMap::from([("KEEP".into(), "kept".into())]));
    }
    #[test]
    fn account_homes_flags_precede_new_resume_and_node_subcommands() {
        for (provider, command, original, prefix) in [
            (CliProvider::Codex,"codex",args(&["--model","fixture-model","-c","model_reasoning_effort=max"]),0),
            (CliProvider::Codex,"C:\\fixture\\CODEX.CMD",args(&["resume","11111111-1111-4111-8111-111111111111"]),0),
            (CliProvider::Codex,"node",args(&["/fixture/Codex.js","resume","saved"]),1),
            (CliProvider::Grok,"grok",args(&["--resume","saved","--model","fixture-model"]),0),
        ] {
            let mut actual = original.clone(); add_account_home_args(provider,command,&mut actual).unwrap();
            let flags = if provider == CliProvider::Codex { args(&["--no-daemon","-c","cli_auth_credentials_store=\"file\""]) } else { args(&["--no-leader"]) };
            assert_eq!(&actual[prefix..prefix+flags.len()], &flags);
            let mut restored=actual; restored.drain(prefix..prefix+flags.len()); assert_eq!(restored,original);
        }
    }
    #[test]
    fn account_homes_external_overrides_are_rejected_but_prompt_data_is_unchanged() {
        for original in [args(&["--remote=fixture"]), args(&["-c","'sqlite_home'='/outside'"]), args(&["--config=log_dir='/outside'"]), args(&["-ccli_auth_credentials_store=keyring"]), args(&["-c","profiles.other.sqlite_home='/outside'"])] {
            let mut actual=original; assert_eq!(add_account_home_args(CliProvider::Codex,"codex",&mut actual).unwrap_err(), account_homes::ERR_HOME_ISOLATION_UNAVAILABLE);
        }
        let mut prompt=args(&["--","--remote=prompt","log_dir=prompt"]);
        add_account_home_args(CliProvider::Codex,"codex",&mut prompt).unwrap(); assert_eq!(&prompt[3..], &["--","--remote=prompt","log_dir=prompt"]);
    }
    #[test]
    fn account_homes_command_builder_scrubs_parent_aliases_before_backend_injection() {
        use crate::pty::session::scrub_account_home_parent_env;
        for kind in [None, Some("codex"), Some("grok"), Some("claude")] {
            let mut cmd=portable_pty::CommandBuilder::new("fixture-never-executed"); cmd.env_clear(); cmd.env("KEEP","kept");
            for key in account_homes::HOME_ENV_KEYS { cmd.env(key,"parent-fixture"); cmd.env(key.to_ascii_lowercase(),"parent-fixture"); }
            let claude_keys = ["CLAUDE_CODE_OAUTH_TOKEN", "claude_code_oauth_token", "Claude_Code_Oauth_Token",
                "MYCMUX_LAUNCH_ACCOUNT", "mycmux_launch_account", "Mycmux_Launch_Account"];
            for key in claude_keys { cmd.env(key, "parent-secret-fixture"); }
            for key in ["OPENAI_API_KEY","openai_api_key","XAI_API_KEY","xai_api_key"] { cmd.env(key,"parent-secret-fixture"); }
            let extra=kind.map(|kind| if kind == "claude" {
                HashMap::from([("CLAUDE_CODE_OAUTH_TOKEN".into(), "backend-only-token".into())])
            } else { HashMap::from([("MYCMUX_ACCOUNT_HOME_KIND".into(),kind.into())]) });
            scrub_account_home_parent_env(&mut cmd,extra.as_ref());
            for key in account_homes::HOME_ENV_KEYS { assert!(cmd.get_env(key).is_none()); assert!(cmd.get_env(key.to_ascii_lowercase()).is_none()); }
            for key in claude_keys { assert!(cmd.get_env(key).is_none()); }
            assert_eq!(cmd.get_env("KEEP"),Some(std::ffi::OsStr::new("kept")));
            if kind==Some("codex") { assert!(cmd.get_env("OPENAI_API_KEY").is_none()); assert!(cmd.get_env("openai_api_key").is_none()); }
            if kind==Some("grok") { assert!(cmd.get_env("XAI_API_KEY").is_none()); assert!(cmd.get_env("xai_api_key").is_none()); }
            if kind.is_none() { assert!(cmd.get_env("OPENAI_API_KEY").is_some()); assert!(cmd.get_env("XAI_API_KEY").is_some()); }
            // Match PtySession::spawn: backend-owned extra values are added after scrubbing.
            for (key, value) in extra.iter().flatten() { cmd.env(key, value); }
            if kind == Some("claude") {
                assert_eq!(cmd.get_env("CLAUDE_CODE_OAUTH_TOKEN"), Some(std::ffi::OsStr::new("backend-only-token")));
                assert_eq!(cmd.iter_full_env_as_str().filter(|(key, _)| key.eq_ignore_ascii_case("CLAUDE_CODE_OAUTH_TOKEN")).count(), 1);
            } else { assert!(cmd.get_env("CLAUDE_CODE_OAUTH_TOKEN").is_none()); }
            assert!(!cmd.iter_full_env_as_str().any(|(key, _)| key.eq_ignore_ascii_case("MYCMUX_LAUNCH_ACCOUNT")));
        }
    }
}
