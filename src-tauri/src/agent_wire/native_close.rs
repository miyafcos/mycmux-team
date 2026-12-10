use crate::commands::terminal;
use crate::AppState;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum StopResult {
    Untouched,
    Waiting,
    Stopped,
    Refused,
    Unconfirmed,
}

pub(super) fn terminal_epoch(state: &AppState, id: &str) -> Option<u64> {
    let gate = terminal::codex_restore_lifecycle_gate(id);
    let _lock = gate.lock().unwrap_or_else(|error| error.into_inner());
    state.session_manager.session_observation(id).map(|row| row.0)
}

/// Used from a blocking worker. The lifecycle gate serializes create and
/// retire. The map entry protects the exact retained child while it is used.
pub(super) fn stop_terminal(
    app: &AppHandle,
    id: &str,
    expected_epoch: Option<u64>,
    previous: StopResult,
) -> (StopResult, Option<String>) {
    let app_state = app.state::<AppState>();
    let manager = &app_state.session_manager;
    let gate = terminal::codex_restore_lifecycle_gate(id);
    let _lock = gate.lock().unwrap_or_else(|error| error.into_inner());

    let Some(epoch) = expected_epoch else {
        return if manager.get(id).is_none() {
            (StopResult::Stopped, None)
        } else {
            (StopResult::Untouched, Some("terminal_generation_changed".into()))
        };
    };
    let Some(session) = manager.get(id).filter(|session| session.session_epoch() == epoch) else {
        return (StopResult::Unconfirmed, Some("terminal_generation_changed".into()));
    };
    if previous == StopResult::Untouched || previous == StopResult::Refused {
        if let Err(error) = session.request_trial_stop() {
            return (StopResult::Refused, Some(error));
        }
    }
    match session.trial_stop_confirmed() {
        Ok(true) => {}
        Ok(false) => return (StopResult::Waiting, None),
        Err(error) => return (StopResult::Unconfirmed, Some(error)),
    }
    terminal::invalidate_codex_restore_notice(app, id);
    session.report_exit_once(app, &app_state.session_state_store);
    drop(session);
    // Existing product creates and kill_session use the same gate. The
    // original object stays in the map until native termination is proved.
    let retired = manager.retire(id);
    terminal::publish_codex_restore_epoch(app, id, None);
    app_state.hook_service.queue_session_drain(id);
    drop(retired);
    (StopResult::Stopped, None)
}
