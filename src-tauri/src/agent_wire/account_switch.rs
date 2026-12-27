use super::slots::AgentKind;
use super::{Coordinator, Lifecycle, PlacementRef};
use crate::commands::window::{all_window_labels, is_valid_child_window_label};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::sync::oneshot;
use uuid::Uuid;

const UNCONFIRMED: &str = "trial_account_drafts_unconfirmed";
const NOTICE: &str = "mycmux://agent-wire-notice";

pub(super) struct DraftFlush {
    pending: BTreeMap<String, Uuid>,
    result: Option<oneshot::Sender<bool>>,
    saved: bool,
}

impl DraftFlush {
    pub(super) fn allows_write(&self, label: &str, placement: PlacementRef) -> bool {
        self.pending.get(label) == Some(&placement.revision)
    }
}

pub(crate) struct AccountSwitch {
    lease: Lifecycle,
    // Dropped after the lifecycle reservation so editing can resume immediately.
    _release: ReleaseDrafts,
}

struct ReleaseDrafts {
    app: AppHandle,
    id: Uuid,
    windows: BTreeMap<String, Uuid>,
}

impl Drop for ReleaseDrafts {
    fn drop(&mut self) {
        for label in self.windows.keys() {
            let _ = self.app.emit_to(label.as_str(), NOTICE,
                json!({"accountDrafts": {"action": "release", "operation": self.id}}));
        }
    }
}

pub(super) fn application_windows(app: &AppHandle) -> BTreeSet<String> {
    draft_windows(all_window_labels(app), crate::tearout::idle_spare_label(app).as_deref())
}

fn draft_windows(labels: impl IntoIterator<Item = String>, spare: Option<&str>) -> BTreeSet<String> {
    labels.into_iter()
        .filter(|label| Some(label.as_str()) != spare && (label == "main" || is_valid_child_window_label(label)))
        .collect()
}

impl AccountSwitch {
    pub(super) async fn reserve(app: &AppHandle, lease: Lifecycle) -> Result<Self, String> {
        let labels = application_windows(app);
        let (windows, ready) = lease.begin_draft_flush(&labels)?;
        let id = lease.id;
        let mut transaction = Self { lease, _release: ReleaseDrafts { app: app.clone(), id, windows } };
        if let Some(ready) = ready {
            for label in transaction._release.windows.keys() {
                app.emit_to(label.as_str(), NOTICE,
                    json!({"accountDrafts": {"action": "flush", "operation": id}}))
                    .map_err(|_| UNCONFIRMED)?;
            }
            if !matches!(tokio::time::timeout(Duration::from_secs(8), ready).await, Ok(Ok(true))) {
                return Err(UNCONFIRMED.into());
            }
            let latest_labels = application_windows(app);
            let state = transaction.lease.coordinator.lock();
            if latest_labels != labels
                || state.placements.stop_window_revisions().as_ref() != Some(&transaction._release.windows)
            {
                return Err(UNCONFIRMED.into());
            }
        }
        transaction.lease.record_switch_intent()?;
        Ok(transaction)
    }

    pub(crate) fn finish_switch<T>(
        &self, result: Result<T, String>, account_changed: impl FnOnce(&'static str, bool),
    ) -> Result<T, String> {
        // Unchanged outcomes never emit. An error that does emit means that
        // the CLI could not confirm which login it left in place.
        let uncertain = result.is_err();
        self.lease.finish_switch(result, |agent| account_changed(agent, uncertain))
    }

    /// For a switcher whose results the shared account API's table does not describe (Gemini).
    pub(crate) fn finish_switch_as<T>(
        &self, result: Result<T, String>, outcome: super::SwitchOutcome, account_changed: impl FnOnce(&'static str, bool),
    ) -> Result<T, String> {
        self.lease.finish_switch_as(result, outcome, |agent| {
            account_changed(agent, outcome == super::SwitchOutcome::Unknown)
        })
    }
}

impl Lifecycle {
    pub(super) fn begin_draft_flush(
        &self, labels: &BTreeSet<String>,
    ) -> Result<(BTreeMap<String, Uuid>, Option<oneshot::Receiver<bool>>), &'static str> {
        let mut state = self.coordinator.lock();
        let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
        // Even when the file cannot be checked, hold the editors until the user decides.
        let data = if self.agent.is_none() { store.last_known() } else { store.view()? };
        // Only the switching agent's conversations need their drafts saved first.
        let in_scope = |agent: AgentKind| self.agent.map_or(true, |switching| switching == agent);
        if !data.conversations.values().any(|row| !row.archived && in_scope(row.agent))
        {
            return Ok((BTreeMap::new(), None));
        }
        let windows = state.placements.stop_window_revisions().ok_or(UNCONFIRMED)?;
        if windows.is_empty() || !labels.iter().eq(windows.keys()) {
            return Err(UNCONFIRMED);
        }
        let (sender, receiver) = oneshot::channel();
        state.draft_flush = Some(DraftFlush { pending: windows.clone(), result: Some(sender), saved: true });
        Ok((windows, Some(receiver)))
    }
}

impl Coordinator {
    pub(super) fn acknowledge_account_drafts(
        &self, label: &str, placement: PlacementRef, operation: Uuid, saved: bool,
    ) -> Result<(), &'static str> {
        let mut state = self.lock();
        if state.lifecycle != Some(operation) || !state.placements.current(label, placement) {
            return Err(UNCONFIRMED);
        }
        let flush = state.draft_flush.as_mut().filter(|flush| flush.allows_write(label, placement))
            .ok_or(UNCONFIRMED)?;
        flush.pending.remove(label);
        flush.saved &= saved;
        if flush.pending.is_empty() {
            if let Some(result) = flush.result.take() { let _ = result.send(flush.saved); }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window_registry::WindowFragment;

    #[test]
    fn draft_windows_skip_only_the_unused_spare() {
        let labels = || ["main", "mycmux-w1", "mycmux-w2"].map(String::from);
        assert_eq!(draft_windows(labels(), Some("mycmux-w2")),
            BTreeSet::from(["main".to_owned(), "mycmux-w1".to_owned()]));
        assert_eq!(draft_windows(labels(), None), BTreeSet::from(labels()));
    }

    #[test]
    fn c2ff_002_waits_for_both_windows_to_confirm_their_saved_drafts() {
        check_draft_flush(false);
    }

    #[test]
    fn samehome_waits_for_both_windows_to_confirm_drafts_from_an_older_account() {
        check_draft_flush(true);
    }

    fn check_draft_flush(older: bool) {
        let (_runtime, wire) = super::super::lifecycle_tests::boot();
        let tab = Uuid::new_v4();
        let place = super::super::placement::Place { workspace_id: "sample-main".into(), pane_id: "sample-pane".into() };
        let (main, peer) = {
            let mut state = wire.lock();
            for (label, workspace) in [("main", "sample-main"), ("mycmux-w1", "sample-peer")] {
                state.placements.accept(&WindowFragment {
                    window_label: label.into(), workspaces: vec![json!({
                        "id":workspace, "name":"Sample", "panes":[{"pane_id":place.pane_id, "tabs":[]}]
                    })], ..Default::default()
                }, "", 1);
            }
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.insert(tab, super::super::store::Conversation {
                    codex_home: None,
                    tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(),
                    preferences: Default::default(), agent: AgentKind::Codex, session: None, draft: "saved".into(),
                    account: if older { Uuid::new_v4() } else { data.accounts.codex.account }, archived: false,
                });
                Ok(())
            }).unwrap();
            let reference = |label| state.placements.reference(label, "", 1, wire.generation()).unwrap();
            (reference("main"), reference("mycmux-w1"))
        };
        let lease = Lifecycle::acquire_for(&wire, Some(AgentKind::Codex)).unwrap();
        let labels = draft_windows(["main", "mycmux-w1", "mycmux-w2"].map(String::from), Some("mycmux-w2"));
        let (_, ready) = lease.begin_draft_flush(&labels).unwrap();
        let mut ready = ready.unwrap();
        assert!(wire.acknowledge_account_drafts("main", peer, lease.id, true).is_err());
        wire.acknowledge_account_drafts("mycmux-w1", peer, lease.id, true).unwrap();
        assert!(matches!(ready.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        wire.save_draft("main", main, tab, "saved+new".into()).unwrap();
        wire.acknowledge_account_drafts("main", main, lease.id, true).unwrap();
        assert_eq!(ready.try_recv().unwrap(), true);
        assert!(wire.save_draft("main", main, tab, "too late".into()).is_err());
        assert_eq!(wire.lock().store.as_ref().unwrap().view().unwrap().conversations[&tab].draft, "saved+new");
        drop(lease);

        let quit = super::super::reserve_quit(&wire).unwrap();
        let (_, ready) = quit.begin_draft_flush(&labels).unwrap();
        let mut ready = ready.unwrap();
        wire.acknowledge_account_drafts("mycmux-w1", peer, quit.id, false).unwrap();
        assert!(matches!(ready.try_recv(), Err(oneshot::error::TryRecvError::Empty)));
        wire.save_draft("main", main, tab, "last letter".into()).unwrap();
        wire.acknowledge_account_drafts("main", main, quit.id, true).unwrap();
        assert!(!ready.try_recv().unwrap());
        drop(quit);
        wire.save_draft("main", main, tab, "after cancel".into()).unwrap();
    }
}
