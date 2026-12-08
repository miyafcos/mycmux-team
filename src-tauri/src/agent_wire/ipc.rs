use super::{close, direct, Coordinator, Trial};
use crate::{ipc_caller::TrustedAppCaller, window_registry::WindowFragment, AppState};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State, Window};
use uuid::Uuid;

const WIRE_COMMANDS: &[&str] = &[
    "agent_wire_status", "agent_wire_set_enabled", "agent_wire_start", "agent_wire_send",
    "agent_wire_steer", "agent_wire_interrupt", "agent_wire_answer", "agent_wire_close",
    "agent_wire_history",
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
        if command == "kill_session" && state.window_registry.agent_wire().is_some_and(Coordinator::closing) {
            return Err("trial_lifecycle_busy");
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
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum StatusRequest {
    Publish { document: Document, publication_id: Option<String>, sequence: String, fragment: WindowFragment, layout: WindowFragment },
    Placement { document: Document, publication_id: Option<String> },
    Conversation { document: Document, publication_id: Option<String>, tab: Uuid, after: Option<String> },
    ClosedTab { document: Document, publication_id: Option<String> },
    AcknowledgeRecovery {
        document: Document, publication_id: Option<String>, operation: Uuid, order: String, tab: Uuid,
    },
    RestoreTab { document: Document, publication_id: Option<String>, tab: Uuid, order: String, place: super::placement::Place },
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
        StatusRequest::Conversation { document, publication_id, tab, after } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let after = after.as_deref().map(decimal).transpose()?;
            wire.conversation_status(label, placement, tab, after)
        }
        StatusRequest::ClosedTab { document, publication_id } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let state = wire.lock();
            if !state.placements.current(label, placement) { return Err("trial_placement_unconfirmed".into()); }
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            let head = data.closed_head(label);
            if let Some((operation, order, snapshot)) = data.recovery_head(label) {
                if head.is_none_or(|head| order > head.order) {
                    let mut snapshot_value = json!(snapshot);
                    snapshot_value["insertIndex"] = json!(data.recovery_insert_index(operation, snapshot));
                    return Ok(json!({"kind": "recovery", "operation": operation, "order": order.to_string(), "snapshot": snapshot_value}));
                }
            }
            let Some(head) = head else { return Ok(Value::Null); };
            let row = data.conversations.get(&head.tab).filter(|row| row.archived).ok_or("trial_closed_tab_changed")?;
            Ok(head.projection(&row.place))
        }
        StatusRequest::AcknowledgeRecovery { document, publication_id, operation, order, tab } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut inner = wire.lock();
            if inner.close.is_some() || inner.lifecycle.is_some() { return Err("trial_lifecycle_busy".into()); }
            let tab_id = tab.to_string();
            if !inner.placements.tabs(label, placement).is_some_and(|tabs| tabs.iter().any(|row| row.id == tab_id)) {
                return Err("trial_close_targets_changed".into());
            }
            let order = decimal(&order)?;
            inner.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data|
                data.acknowledge_recovery(label, operation, order, tab))?;
            Ok(Value::Null)
        }
        StatusRequest::RestoreTab { document, publication_id, tab, order, place } => {
            let placement = registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
                .ok_or("trial_placement_unconfirmed")?;
            let mut state = wire.lock();
            if state.close.is_some() || state.lifecycle.is_some() { return Err("trial_lifecycle_busy".into()); }
            state.placements.pane(label, placement, &place).ok_or("trial_place_unconfirmed")?;
            let order = decimal(&order)?;
            state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| data.restore_closed(label, tab, order, place))?;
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
    let wire = enabled(&state)?;
    let label = window.label();
    let needs_placement = matches!(&request, close::Request::Prepare { .. } | close::Request::Confirm { .. });
    let registry = &state.window_registry;
    let placement = if needs_placement {
        Some(registry.wire_document_placement(label, publication_id.as_deref(), document.proof)
            .ok_or("trial_placement_unconfirmed")?)
    } else {
        None
    };
    let mut state_rows = wire.lock();
    if !registry.owns_wire_document(label, publication_id.as_deref(), document.proof) {
        return Err("trial_document_changed".into());
    }
    let super::Inner { placements, store, close, worker, lifecycle, direct, .. } = &mut *state_rows;
    if placement.is_some_and(|reference| !placements.current(label, reference)) || lifecycle.is_some() {
        return Err("trial_lifecycle_busy".into());
    }
    let store = store.as_mut().ok_or("trial_store_unavailable")?;
    if let close::Request::Prepare { placement: expected, scope, tabs, automatic } = request {
        if Some(expected) != placement {
            return Err("trial_close_targets_changed".into());
        }
        let placement = expected;
        if scope == close::Scope::Window && state.window_registry.pending_adoption_len(label) != 0 {
            return Err("trial_window_adoption_pending".into());
        }
        if let Some(plan) = close {
            if plan.matches_retry(label, placement, &scope, &tabs, automatic) {
                return Ok(plan.renderer_receipt(&state));
            }
            return Err("trial_close_busy".into());
        }
        let mut plan = close::Close::prepare(
            |session| super::native_close::terminal_epoch(&state, session),
            |tab| direct.can_unload(tab),
            placements, store, label, placement, scope, tabs, automatic,
        )?;
        plan.bind_document(document.proof);
        let reply = plan.receipt();
        *close = Some(plan);
        return Ok(reply);
    }
    let operation = match &request {
        close::Request::Confirm { operation, .. } | close::Request::Observe { operation }
        | close::Request::Cancel { operation } | close::Request::Finalize { operation } => *operation,
        close::Request::Prepare { .. } => unreachable!(),
    };
    let confirm = matches!(&request, close::Request::Confirm { .. });
    let plan = close.as_mut().filter(|plan| plan.is_for(label, operation, placement, document.proof, confirm))
        .ok_or("trial_close_changed")?;
    match request {
        close::Request::Confirm { tabs, .. } => {
            if plan.pending_trial_tabs().any(|tab| !direct.can_unload(tab)) {
                return Err("trial_close_conversation_busy".into());
            }
            plan.check_held(close::visible_peer_remains(window.app_handle(), label))?;
            let would_exit = close::window_would_exit(window.app_handle(), label);
            let reply = plan.confirm_from_window(
                |session| super::native_close::terminal_epoch(&state, session),
                placements, store, tabs, would_exit,
            )?;
            begin_worker(window.app_handle(), worker, operation);
            Ok(reply)
        }
        close::Request::Observe { .. } => {
            if worker.is_none() {
                plan.reconcile_placement(placements, store)?;
            }
            if plan.retry_pending() {
                plan.check_implicit_exit(close::window_would_exit(window.app_handle(), label), store)?;
                begin_worker(window.app_handle(), worker, operation);
            }
            Ok(plan.renderer_receipt(&state))
        }
        close::Request::Cancel { .. } | close::Request::Finalize { .. } => {
            let cancelled = matches!(request, close::Request::Cancel { .. });
            let allowed = if cancelled { plan.may_cancel() || plan.is_complete() } else { plan.may_finalize() };
            if !allowed || worker.is_some() { return Err("trial_close_busy".into()); }
            let reply = plan.renderer_receipt(&state);
            plan.remove_record(store, cancelled)?;
            *close = None;
            Ok(reply)
        }
        close::Request::Prepare { .. } => unreachable!(),
    }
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
