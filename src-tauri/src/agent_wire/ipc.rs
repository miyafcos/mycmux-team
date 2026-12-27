use super::{close, direct, Coordinator, Trial};
use crate::{ipc_caller::TrustedAppCaller, window_registry::WindowFragment, AppState};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use uuid::Uuid;

const WIRE_COMMANDS: &[&str] = &[
    "agent_wire_status", "agent_wire_set_enabled", "agent_wire_start", "agent_wire_send",
    "agent_wire_steer", "agent_wire_interrupt", "agent_wire_answer", "agent_wire_close",
    "agent_wire_history", "agent_wire_set_agent_enabled",
];

/// Runs after the existing caller guard and before argument deserialization.
pub(crate) fn gate_invoke<R: tauri::Runtime>(invoke: &tauri::ipc::Invoke<R>) -> Result<(), &'static str> {
    use tauri::ipc::InvokeBody;
    let command = invoke.message.command();
    let has_arg = |key: &str| match invoke.message.payload() {
        InvokeBody::Json(value) => value.get(key).is_some_and(|arg| !arg.is_null()),
        InvokeBody::Raw(_) => true,
    };
    if !WIRE_COMMANDS.contains(&command) && !matches!(command,
        "publish_window_fragment" | "kill_session" | "set_window_close_intent" | "quit_app")
    {
        return Ok(());
    }
    let view = invoke.message.webview_ref();
    let running = view.try_state::<Trial>().is_some_and(|trial| trial.generation().is_some());
    if !running && WIRE_COMMANDS.contains(&command) {
        if command == "agent_wire_set_enabled" || (command == "agent_wire_status" && !has_arg("request")) {
            return Ok(());
        }
        return Err("disabled");
    }
    if running && command == "publish_window_fragment" && has_arg("fragment") {
        return Err("trial_document_proof_required");
    }
    if running && matches!(command, "kill_session" | "set_window_close_intent" | "quit_app") {
        let state = view.try_state::<AppState>().ok_or("trial_document_unconfirmed")?;
        if !state.window_registry.wire_document_is_ready(view.label()) {
            return Err("trial_document_unconfirmed");
        }
        if command == "kill_session" {
            if let Some(refusal) = state.window_registry.agent_wire().and_then(Coordinator::closing) {
                return Err(refusal);
            }
        }
    }
    Ok(())
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Document {
    pub proof: Uuid,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct LayoutMove {
    tab: Uuid,
    order: String,
    source: super::placement::Place,
    place: super::placement::Place,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum StatusRequest {
    Publish { document: Document, publication_id: Option<String>, sequence: String, fragment: WindowFragment, layout: WindowFragment },
    Placement { document: Document, publication_id: Option<String> },
    Conversation {
        document: Document, publication_id: Option<String>, tab: Uuid, after: Option<String>,
        #[serde(default)] check_rollout: bool,
    },
    ClosedTab { document: Document, publication_id: Option<String>, #[serde(default)] all: bool },
    RestoreLayoutTabs { document: Document, publication_id: Option<String>, backup: String, moves: Vec<LayoutMove> },
    ClaimRecovery {
        document: Document, publication_id: Option<String>, operation: Uuid, order: String, tab: Uuid,
        source_window: Option<String>,
    },
    ReleaseRecovery { document: Document, publication_id: Option<String>, tab: Uuid },
    AcknowledgeRecovery {
        document: Document, publication_id: Option<String>, operation: Uuid, order: String, tab: Uuid,
        source_window: Option<String>,
    },
    RestoreTab {
        document: Document, publication_id: Option<String>, tab: Uuid, order: String, place: super::placement::Place,
        source_window: Option<String>,
    },
    Draft { document: Document, publication_id: Option<String>, tab: Uuid, draft: String },
    AcknowledgeAccountDrafts { document: Document, publication_id: Option<String>, operation: Uuid, saved: bool },
}

#[tauri::command]
pub async fn agent_wire_status(
    _trusted: TrustedAppCaller,
    window: Window,
    state: State<'_, AppState>,
    trial: State<'_, Trial>,
    request: Option<StatusRequest>,
) -> Result<Value, String> {
    let Some(request) = request else { return Ok(json!(trial.status())); };
    let wire = enabled(&state)?;
    let registry = &state.window_registry;
    let label = window.label();
    match request {
        StatusRequest::Publish { document, publication_id, sequence, fragment, layout } => {
            if fragment.window_label != label || layout.window_label != label {
                return Err("window fragment does not match its caller".into());
            }
            registry.publish_wire_document_fragment(
                fragment, layout, publication_id.as_deref(), document.proof, decimal(&sequence)?,
            ).map(|_| Value::Null).map_err(String::from)
        }
        StatusRequest::Placement { document, publication_id } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            Ok(json!({
                "generation": placement.generation, "revision": placement.revision,
                "tabs": wire.project_tabs(label, placement)?,
            }))
        }
        StatusRequest::Conversation { document, publication_id, tab, after, check_rollout } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let after = after.as_deref().map(decimal).transpose()?;
            wire.screen_conversation_status(label, placement, tab, after, check_rollout).await
        }
        StatusRequest::ClosedTab { document, publication_id, all } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let state = wire.lock();
            if !state.placements.current(label, placement) { return Err("trial_placement_unconfirmed".into()); }
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            if all { Ok(Value::Array(data.closed_list())) } else { Ok(data.latest_closed()) }
        }
        StatusRequest::ClaimRecovery { document, publication_id, operation, order, tab, source_window } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut inner = wire.lock();
            if inner.close.is_some() || inner.lifecycle.is_some() { return Err(inner.busy().into()); }
            if !inner.placements.current(label, placement) { return Err("trial_placement_unconfirmed".into()); }
            let data = inner.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            let snapshot = data.recovery_entry(source_window.as_deref().unwrap_or(label), operation, decimal(&order)?, tab)?;
            inner.placements.claim_recovery(label, tab)?;
            Ok(snapshot)
        }
        StatusRequest::ReleaseRecovery { document, publication_id, tab } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut inner = wire.lock();
            if !inner.placements.current(label, placement) { return Err("trial_placement_unconfirmed".into()); }
            inner.placements.release_recovery(label, tab);
            Ok(Value::Null)
        }
        StatusRequest::AcknowledgeRecovery { document, publication_id, operation, order, tab, source_window } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut inner = wire.lock();
            if inner.close.is_some() || inner.lifecycle.is_some() { return Err(inner.busy().into()); }
            let tab_id = tab.to_string();
            if !inner.placements.owns_recovery(label, tab)
                || !inner.placements.tabs(label, placement).is_some_and(|tabs| tabs.iter().any(|row| row.id == tab_id))
            {
                return Err("trial_close_targets_changed".into());
            }
            let order = decimal(&order)?;
            inner.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data|
                data.acknowledge_recovery(source_window.as_deref().unwrap_or(label), operation, order, tab))?;
            inner.placements.release_recovery(label, tab);
            drop(inner);
            let _ = window.emit("mycmux://trial-closed-changed", ());
            Ok(Value::Null)
        }
        StatusRequest::RestoreLayoutTabs { document, publication_id, backup, moves } => {
            let saved = crate::db::storage::trial_positions(window.app_handle(), &backup)?;
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut state = wire.lock();
            if state.close.is_some() || state.lifecycle.is_some() { return Err(state.busy().into()); }
            for item in &moves {
                state.placements.pane(label, placement, &item.place).ok_or("trial_place_unconfirmed")?;
                if !saved.iter().any(|row| row.tab_id == item.tab.to_string() && row.order == item.order
                    && row.pane_id == item.source.pane_id && row.workspace_id == item.source.workspace_id)
                {
                    return Err("trial_closed_tab_changed".into());
                }
            }
            state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
                for item in moves {
                    let order = item.order.parse().map_err(|_| "trial_closed_tab_changed")?;
                    data.restore_layout_tab(item.tab, order, &item.source, item.place)?;
                }
                Ok(())
            })?;
            Ok(Value::Null)
        }
        StatusRequest::RestoreTab { document, publication_id, tab, order, place, source_window } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut state = wire.lock();
            if state.close.is_some() || state.lifecycle.is_some() { return Err(state.busy().into()); }
            state.placements.pane(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            let order = decimal(&order)?;
            state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data|
                data.restore_closed(source_window.as_deref().unwrap_or(label), tab, order, place))?;
            drop(state);
            let _ = window.emit("mycmux://trial-closed-changed", ());
            Ok(Value::Null)
        }
        StatusRequest::AcknowledgeAccountDrafts { document, publication_id, operation, saved } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            wire.acknowledge_account_drafts(label, placement, operation, saved)?;
            Ok(Value::Null)
        }
        StatusRequest::Draft { document, publication_id, tab, draft } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            wire.save_draft(label, placement, tab, draft)?;
            Ok(Value::Null)
        }
    }
}

#[tauri::command]
pub async fn agent_wire_set_enabled(
    _trusted: TrustedAppCaller, app: AppHandle, enabled: bool,
) -> Result<Value, String> {
    let store_app = app.clone();
    let status = tauri::async_runtime::spawn_blocking(move || store_app.state::<Trial>().set_enabled(enabled)).await
        .map_err(|_| "trial_setting_result_unknown")??;
    let _ = app.emit("mycmux://agent-wire-next-setting", &status);
    Ok(json!(status))
}

/// DESIGN-C3 §3.5: one agent's switch for the next boot. The gate lets it through only on an ON boot.
#[tauri::command]
pub async fn agent_wire_set_agent_enabled(
    _trusted: TrustedAppCaller, app: AppHandle, agent: String, enabled: bool,
) -> Result<Value, String> {
    use super::slots::AgentKind;
    let agent = match agent.as_str() {
        "codex" => AgentKind::Codex,
        "gemini" => AgentKind::Gemini,
        "grok" => AgentKind::Grok,
        "claude" => AgentKind::Claude,
        "claude-codex" => AgentKind::ClaudeCodex,
        _ => return Err("trial_agent_unknown".into()),
    };
    let store_app = app.clone();
    let status = tauri::async_runtime::spawn_blocking(move || store_app.state::<Trial>().set_agent(agent, enabled)).await
        .map_err(|_| "trial_setting_result_unknown")??;
    let _ = app.emit("mycmux://agent-wire-next-setting", &status);
    Ok(json!(status))
}

#[tauri::command]
pub async fn agent_wire_start(
    _trusted: TrustedAppCaller,
    window: Window,
    state: State<'_, AppState>,
    request: direct::StartRequest,
) -> Result<Value, String> {
    enabled(&state)?.start(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_send(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>, request: direct::Send,
) -> Result<Value, String> {
    enabled(&state)?.send(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_steer(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>, request: direct::Steer,
) -> Result<Value, String> {
    enabled(&state)?.steer(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_interrupt(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>, request: direct::Interrupt,
) -> Result<Value, String> {
    enabled(&state)?.interrupt(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_answer(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>, request: direct::Respond,
) -> Result<Value, String> {
    enabled(&state)?.answer(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_history(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>, request: direct::History,
) -> Result<Value, String> {
    enabled(&state)?.history(&window, &state.window_registry, request).await
}

#[tauri::command]
pub async fn agent_wire_close(
    _trusted: TrustedAppCaller, window: Window, state: State<'_, AppState>,
    document: Document, publication_id: Option<String>, request: close::Request,
) -> Result<close::Receipt, String> {
    let notify_closed = matches!(&request, close::Request::Finalize { .. } | close::Request::Cancel { .. });
    let mut request = request;
    let mut recovered = None;
    loop {
        // No registry or coordinator guard crosses the wait. A second attempt
        // starts with the original document, revision, scope and allocations.
        match close_attempt(&window, &state, document.proof, publication_id.as_deref(), request, recovered)? {
            CloseStep::Reply(receipt) => {
                if notify_closed { let _ = window.emit("mycmux://trial-closed-changed", ()); }
                return Ok(receipt);
            }
            CloseStep::Recover(generation, original) => {
                let wire = enabled(&state)?;
                let result = wire.await_codex_recovery(window.app_handle()).await;
                recovered = Some((generation, result));
                request = original;
            }
            CloseStep::Quit(generation) => {
                crate::commands::quit::begin_codex_quit(window.app_handle(), generation);
                return Err(super::CODEX_STOP_FAILED.into());
            }
        }
    }
}

enum CloseStep {
    Reply(close::Receipt),
    Recover(Uuid, close::Request),
    Quit(Uuid),
}

fn close_attempt(
    window: &Window, state: &AppState, proof: Uuid, publication_id: Option<&str>, request: close::Request,
    recovered: Option<(Uuid, Result<(), &'static str>)>,
) -> Result<CloseStep, String> {
    let wire = enabled(state)?;
    let label = window.label();
    let needs_placement = matches!(&request, close::Request::Prepare { .. } | close::Request::Confirm { .. });
    let registry = &state.window_registry;
    let placement = if needs_placement {
        Some(registry.wire_document_placement(label, publication_id, proof)
            .ok_or("trial_placement_unconfirmed")?)
    } else {
        None
    };
    if matches!(&request, close::Request::Prepare { .. }) { wire.forget_ended_claude(); }
    let mut state_rows = wire.lock();
    if !registry.owns_wire_document(label, publication_id, proof) {
        return Err("trial_document_changed".into());
    }
    // A reservation names the agent whose account switches (review F-04).
    if state_rows.lifecycle.is_some() {
        return Err(state_rows.busy().into());
    }
    let pending = matches!(&request, close::Request::Prepare { .. }) && state_rows.recovery_pending();
    let super::Inner { placements, store, close, worker, lifecycle, direct, failed_codex, .. } = &mut *state_rows;
    if placement.is_some_and(|reference| !placements.current(label, reference)) || lifecycle.is_some() {
        return Err("trial_lifecycle_busy".into());
    }
    let store = store.as_mut().ok_or("trial_store_unavailable")?;
    if let close::Request::Prepare { placement: expected, ref scope, ref tabs, automatic, draft_save_failed, from } = request {
        if Some(expected) != placement {
            return Err("trial_close_targets_changed".into());
        }
        let placement = expected;
        if *scope == close::Scope::Window && state.window_registry.pending_adoption_len(label) != 0 {
            return Err("trial_window_adoption_pending".into());
        }
        if let Some(plan) = close {
            if plan.matches_retry(label, placement, scope, tabs, automatic) {
                return Ok(CloseStep::Reply(plan.renderer_receipt(state)));
            }
            return Err("trial_close_busy".into());
        }
        if let Some(step) = close_recovery_step(placements, store, label, &request, pending, *failed_codex, recovered)? {
            return Ok(step);
        }
        if draft_save_failed { return Err("trial_close_save_failed".into()); }
        let window_scope = *scope == close::Scope::Window;
        let close::Request::Prepare { scope, tabs, .. } = request else { unreachable!() };
        let mut plan = close::Close::prepare_with(
            |session| super::native_close::terminal_epoch(state, session),
            |tab| direct.can_unload(tab),
            |tab| direct.uses_child_stop(tab),
            placements, store, label, placement, scope, tabs, automatic,
        )?;
        if !window_scope { plan.from = from; }
        plan.bind_document(proof);
        let reply = plan.receipt();
        *close = Some(plan);
        return Ok(CloseStep::Reply(reply));
    }
    let operation = match &request {
        close::Request::Confirm { operation, .. } | close::Request::Observe { operation }
        | close::Request::Cancel { operation, .. } | close::Request::Finalize { operation } => *operation,
        close::Request::Prepare { .. } => unreachable!(),
    };
    let confirm = matches!(&request, close::Request::Confirm { .. });
    let plan = close.as_mut().filter(|plan| plan.is_for(label, operation, placement, proof, confirm))
        .ok_or("trial_close_changed")?;
    let reply = match request {
        close::Request::Confirm { tabs, .. } => {
            if plan.pending_trial_tabs().any(|tab| !direct.can_close(tab)) {
                return Err("trial_close_conversation_busy".into());
            }
            plan.check_held(close::visible_peer_remains(window.app_handle(), label))?;
            let would_exit = close::window_would_exit(window.app_handle(), label);
            let reply = plan.confirm_from_window_with(
                |session| super::native_close::terminal_epoch(state, session),
                placements, store, tabs, would_exit, &|slot| direct.preparing_for_close(slot),
            )?;
            begin_worker(window.app_handle(), worker, operation);
            reply
        }
        close::Request::Observe { .. } => {
            if worker.is_none() {
                plan.reconcile_placement(placements, store)?;
            }
            if plan.retry_pending() {
                plan.check_implicit_exit_with(
                    close::window_would_exit(window.app_handle(), label), store, &|slot| direct.preparing_for_close(slot),
                )?;
                begin_worker(window.app_handle(), worker, operation);
            }
            plan.renderer_receipt(state)
        }
        close::Request::Cancel { .. } | close::Request::Finalize { .. } => {
            let cancelled = matches!(request, close::Request::Cancel { .. });
            let allowed = if cancelled { plan.may_cancel() || plan.is_complete() } else { plan.may_finalize() };
            if !allowed || worker.is_some() { return Err("trial_close_busy".into()); }
            let reply = plan.renderer_receipt(state);
            if let close::Request::Cancel { removed_tab_ids, .. } = request {
                plan.remove_record_for_tabs(store, true, &removed_tab_ids)?;
            } else {
                plan.remove_record(store, false)?;
            }
            *close = None;
            reply
        }
        close::Request::Prepare { .. } => unreachable!(),
    };
    Ok(CloseStep::Reply(reply))
}

/// The caller has verified the document, placement and ownership of the close.
fn close_recovery_step(
    placements: &super::placement::Placements, store: &super::store::Store, label: &str, request: &close::Request,
    pending: bool, failed_codex: Option<Uuid>, recovered: Option<(Uuid, Result<(), &'static str>)>,
) -> Result<Option<CloseStep>, String> {
    let close::Request::Prepare { placement, scope, tabs, automatic, .. } = request else { return Ok(None); };
    let failed_window = failed_codex.filter(|_| !*automatic && *scope == close::Scope::Window);
    if pending || failed_window.is_some() {
        // recovery_target checks placement and tabs before reading the ledger.
        // An already failed stop may need the prompt on the very first close.
        let target = close::Close::recovery_target(placements, store, label, *placement, scope, tabs, *automatic);
        if let (Err("trial_store_unconfirmed"), Some(generation)) = (target, failed_window) {
            if recovered.is_none_or(|(id, result)| id == generation && result.is_err()) {
                return Ok(Some(CloseStep::Quit(generation)));
            }
        }
        if pending && target? {
            let generation = store.view()?.codex_child().ok_or("trial_process_unconfirmed")?.generation;
            if let Some((original, result)) = recovered {
                if original != generation { return Err("trial_close_targets_changed".into()); }
                if failed_codex == Some(generation) && *scope == close::Scope::Window {
                    return Ok(Some(CloseStep::Quit(generation)));
                }
                result?;
                return Err("trial_process_unconfirmed".into());
            }
            return Ok(Some(CloseStep::Recover(generation, request.clone())));
        }
    }
    if let Some((original, Err(error))) = recovered {
        if failed_codex == Some(original) { return Err(error.into()); }
        return Err("trial_close_targets_changed".into());
    }
    Ok(None)
}

fn begin_worker(app: &AppHandle, worker: &mut Option<Uuid>, operation: Uuid) {
    if worker.is_none() {
        *worker = Some(operation);
        tauri::async_runtime::spawn(close::drive(app.clone(), operation));
    }
}

fn enabled(state: &AppState) -> Result<&Coordinator, &'static str> {
    state.window_registry.agent_wire().ok_or("disabled")
}

pub(super) fn decimal(number: &str) -> Result<u64, &'static str> {
    let value: u64 = number.parse().map_err(|_| "trial_invalid_counter")?;
    (value.to_string() == number).then_some(value).ok_or("trial_invalid_counter")
}

#[test]
fn samehome_the_new_view_cannot_supply_a_terminal_thread_or_rollout_to_start() {
    let request = json!({
        "actor": {"document":{"proof":Uuid::new_v4()}},
        "operation":Uuid::new_v4(), "place":{"workspaceId":"work","paneId":"pane"},
        "agent":"codex", "existingTab":Uuid::new_v4()
    });
    assert!(serde_json::from_value::<direct::StartRequest>(request.clone()).is_ok());
    for (key, value) in [("threadId", json!(Uuid::new_v4())), ("session", json!(Uuid::new_v4())),
        ("path", json!("terminal.jsonl")), ("codexHome", json!("other-profile"))]
    {
        let mut invalid = request.clone();
        invalid[key] = value;
        assert!(serde_json::from_value::<direct::StartRequest>(invalid).is_err(), "{key}");
    }
}

#[test]
fn review7_first_window_close_can_offer_quit_after_a_failed_stop_and_a_changed_ledger() {
    use super::{c2i2_tests, store, tree_stop::fake::FakeProcesses, CODEX_STOP_FAILED};
    let (_runtime, wire, tab) = c2i2_tests::boot_after_kill();
    let placement = c2i2_tests::show_window(&wire);
    let (generation, allocation, path) = {
        let mut state = wire.lock();
        state.processes = std::sync::Arc::new(FakeProcesses::default()); // The earlier child is gone.
        let store = state.store.as_ref().unwrap();
        let data = store.view().unwrap();
        (data.codex_child().unwrap().generation, data.conversations[&tab].allocation, store.directory().join("ledger.json"))
    };
    let failed = store::fail_saves_for_test(|| wire.recheck_earlier_codex());
    assert_eq!(failed, Err("trial_store_unconfirmed"));
    let mut other: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    other["close_order"] = json!(42);
    let bytes = serde_json::to_vec(&other).unwrap();
    std::fs::write(&path, &bytes).unwrap();
    {
        let state = wire.lock();
        let store = state.store.as_ref().unwrap();
        assert_eq!(store.view().err(), Some("trial_store_unconfirmed"));
        assert_eq!(state.failed_codex, Some(generation));
        assert!(state.recovery_pending());
        let step = |scope, automatic, failed, recovered| {
            let request = close::Request::Prepare { placement, scope, tabs: vec![], automatic, draft_save_failed: false, from: Default::default() };
            close_recovery_step(&state.placements, store, "main", &request, state.recovery_pending(), failed, recovered)
        };
        let window = close::Scope::Window;
        let one_tab = close::Scope::TrialTab { tab_id: tab, allocation };
        assert!(!matches!(step(one_tab, false, state.failed_codex, None), Ok(Some(CloseStep::Quit(_)))));
        assert!(!matches!(step(window.clone(), true, state.failed_codex, None), Ok(Some(CloseStep::Quit(_)))));
        assert!(!matches!(step(window.clone(), false, None, None), Ok(Some(CloseStep::Quit(_)))));
        let stale = Some((Uuid::new_v4(), Err(CODEX_STOP_FAILED)));
        assert!(!matches!(step(window.clone(), false, state.failed_codex, stale), Ok(Some(CloseStep::Quit(_)))));
        let retry = Some((generation, Err(CODEX_STOP_FAILED)));
        assert!(matches!(step(window.clone(), false, state.failed_codex, retry),
            Ok(Some(CloseStep::Quit(id))) if id == generation));
        match step(window, false, state.failed_codex, None) {
            Ok(Some(CloseStep::Quit(id))) => assert_eq!(id, generation),
            Err(error) => panic!("the first close was refused before the quit prompt: {error}"),
            _ => panic!("expected quit without another stop attempt"),
        }
    }
    drop(wire.reserve_failed_codex_quit(Some(generation)).unwrap());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
}
