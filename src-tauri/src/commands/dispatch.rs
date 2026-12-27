use std::collections::HashSet;

use tauri::State;

use crate::{dispatch::{ledger, watchdog, DispatchEntry}, session_state::{seat::SeatKind, SessionStateSnapshot}, AppState};

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchError {
    code: &'static str,
    detail: String,
}

impl DispatchError {
    fn internal(detail: impl Into<String>) -> Self { Self { code: "internal", detail: detail.into() } }
    fn ledger_unreadable(detail: impl Into<String>) -> Self { Self { code: "ledger_unreadable", detail: detail.into() } }
}

fn limited_sessions(snapshot: SessionStateSnapshot) -> HashSet<String> {
    snapshot.sessions.into_iter()
        .filter(|session| session.seat.as_ref().is_some_and(|seat| seat.kind == SeatKind::Limit))
        .map(|session| session.session_id)
        .collect()
}

#[tauri::command]
pub async fn dispatch_scan(state: State<'_, AppState>, include_closed: Option<bool>) -> Result<Vec<DispatchEntry>, DispatchError> {
    let rate_limited_sessions = limited_sessions(state.session_state_store.snapshot(None));
    let entries = tokio::task::spawn_blocking(move || ledger::scan_default_with_rate_limited_sessions(&rate_limited_sessions))
        .await
        .map_err(|error| DispatchError::internal(format!("dispatch scan task failed: {error}")))?
        .map_err(|error| DispatchError::ledger_unreadable(format!("dispatch ledger could not be read: {error}")))?;
    Ok(entries.into_iter().filter(|entry| include_closed.unwrap_or(false) || !ledger::is_inactive_status(entry.status.as_deref())).collect())
}

#[tauri::command]
pub async fn dispatch_claim_watchdog(ttl_ms: u64) -> Result<bool, DispatchError> {
    tokio::task::spawn_blocking(move || watchdog::claim(ttl_ms))
        .await
        .map_err(|error| DispatchError::internal(format!("dispatch watchdog task failed: {error}")))?
        .map_err(|error| DispatchError::internal(format!("dispatch watchdog lock could not be claimed: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{seat::Seat, AttentionKind, Evidence, Lifecycle, SessionStateStore};

    #[test]
    fn dispatch_counts_only_seats_at_the_limit() {
        let store = SessionStateStore::new();
        for id in ["limited", "ended", "undecided"] {
            store.ingest(id, Evidence::socket_lifecycle(10, 1, Lifecycle::Alive));
        }
        let mut snapshot = store.snapshot(None);
        for session in &mut snapshot.sessions {
            if session.session_id == "limited" {
                session.view.attention.kind = AttentionKind::Done;
                session.seat = Some(Seat::new(SeatKind::Limit, 10));
            } else {
                session.view.attention.kind = AttentionKind::RateLimited;
                session.seat = (session.session_id == "ended").then(|| Seat::new(SeatKind::Ended, 10));
            }
        }
        assert_eq!(limited_sessions(snapshot), HashSet::from(["limited".to_string()]));
    }
}
