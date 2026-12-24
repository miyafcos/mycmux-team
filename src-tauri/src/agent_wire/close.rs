use super::native_close::{terminal_epoch, StopResult};
use super::placement::{Place, PlacementRef, Placements, RecoveryTab, Tab};
use super::slots::{AgentKind, ChildSlot};
use super::store::{ClosedTab, CloseRecord, Data, Store};
use crate::AppState;
use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

const MAX_CLOSE_TAB_COUNT: usize = 2048;
const MAX_CLOSE_RECORDS: usize = 64;
const CONFIRMATION_LIFETIME: Duration = Duration::from_secs(180);

#[derive(Clone, Debug, Eq, PartialEq, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(super) enum Scope {
    Window,
    Workspace { workspace_id: String },
    Place { place: Place },
    Tabs { tab_ids: Vec<String> },
    TrialTab { tab_id: Uuid, allocation: Uuid },
}

impl Scope {
    fn contains(&self, place: &Place, tab: &str) -> bool {
        match self {
            Self::Window => true,
            Self::Workspace { workspace_id } => workspace_id == &place.workspace_id,
            Self::Place { place: target } => target == place,
            Self::Tabs { tab_ids } => tab_ids.iter().any(|id| id == tab),
            Self::TrialTab { .. } => false,
        }
    }

    fn contains_trial(&self, place: &Place, tab: Uuid, owner: Uuid) -> bool {
        match self {
            Self::TrialTab { tab_id, allocation } => tab == *tab_id && owner == *allocation,
            Self::Tabs { .. } => false,
            _ => self.contains(place, ""),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase", deny_unknown_fields)]
pub(crate) enum Request {
    Prepare {
        placement: PlacementRef, scope: Scope, tabs: Vec<Tab>, automatic: bool,
        #[serde(default)] draft_save_failed: bool,
    },
    Confirm { operation: Uuid, tabs: Vec<Tab> },
    Observe { operation: Uuid },
    Cancel { operation: Uuid },
    Finalize { operation: Uuid },
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub tab: Tab,
    #[serde(serialize_with = "super::wire_decimal")]
    pub epoch: Option<u64>,
    pub result: StopResult,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct TrialTarget {
    pub tab_id: Uuid,
    #[serde(default)]
    pub allocation: Uuid,
    pub place: Place,
    pub result: StopResult,
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Phase {
    Confirm,
    Running,
    Waiting,
    Partial,
    Complete,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    operation: Uuid,
    phase: Phase,
    targets: Vec<Target>,
    trial_tabs: Vec<Uuid>,
    trial_targets: Vec<TrialTarget>,
    superseded_sessions: Vec<String>,
    #[serde(serialize_with = "super::wire_decimal")]
    normal_close_order: Option<u64>,
}

pub(super) struct Close {
    id: Uuid,
    window: String,
    placement: PlacementRef,
    document: Option<Uuid>,
    scope: Scope,
    deadline: Instant,
    targets: Vec<Target>,
    trial_targets: Vec<TrialTarget>,
    recovery: Vec<RecoveryTab>,
    phase: Phase,
    automatic: bool,
    normal_close_order: Option<u64>,
    /// The window keeps conversations an earlier boot's child holds; only quitting may take them.
    keeps_held: bool,
    /// mycmux quits with this window: its conversations keep their tabs, as after an update.
    quits: bool,
}

fn targets_in_scope(tabs: Vec<Tab>, scope: &Scope) -> Vec<Tab> {
    tabs.into_iter().filter(|tab| scope.contains(&tab.place, &tab.id)).collect()
}

fn sorted_tabs(mut tabs: Vec<Tab>) -> Vec<Tab> {
    tabs.sort_by(|left, right| left.id.cmp(&right.id));
    tabs
}

/// Their transcripts go after the ledger was saved without them, behind any append asked
/// before (one writer, in order).
fn forget_transcripts(store: &Store, pruned: Vec<Uuid>) {
    let gone = store.view().map(|data| pruned.into_iter()
        .filter(|tab| !data.conversations.contains_key(tab)).collect()).unwrap_or_default();
    store.transcripts().remove(gone);
}

fn owns_terminal(tab: &Tab) -> bool {
    !tab.declared && matches!(tab.kind.as_deref(), None | Some("terminal"))
}

impl Close {
    #[cfg(test)]
    pub(super) fn prepare(
        observe_epoch: impl Fn(&str) -> Option<u64>,
        can_unload: impl Fn(Uuid) -> bool,
        layouts: &Placements,
        store: &Store,
        label: &str,
        placement: PlacementRef,
        scope: Scope,
        tabs: Vec<Tab>,
        automatic: bool,
    ) -> Result<Self, &'static str> {
        Self::prepare_with(observe_epoch, can_unload, |_| Ok(false), layouts, store, label, placement, scope, tabs, automatic)
    }

    /// Verify the entire scope before an explicit close can stop a recorded
    /// writer. The normal prepare checks these identities again after the wait.
    pub(super) fn recovery_target(
        layouts: &Placements, store: &Store, label: &str, placement: PlacementRef,
        scope: &Scope, tabs: &[Tab], automatic: bool,
    ) -> Result<bool, &'static str> {
        if automatic || matches!(scope, Scope::Tabs { .. }) { return Ok(false); }
        if tabs.len() > MAX_CLOSE_TAB_COUNT { return Err("trial_close_capacity"); }
        let expected = targets_in_scope(layouts.tabs(label, placement).ok_or("trial_placement_unconfirmed")?, scope);
        if sorted_tabs(expected.clone()) != sorted_tabs(tabs.to_vec()) { return Err("trial_close_targets_changed"); }
        let data = store.view()?;
        if data.closes.values().any(|record| record.awaiting_stop_of(&expected)) {
            return Err("trial_close_unconfirmed");
        }
        let Some(child) = data.codex_child() else { return Ok(false); };
        let mut owned = false;
        for row in data.conversations.values().filter(|row| !row.archived
            && layouts.pane(label, placement, &row.place).is_some()
            && scope.contains_trial(&row.place, row.tab, row.allocation))
        {
            owned = true;
            if child.targets.contains(&row.tab) { return Ok(true); }
        }
        if !owned && matches!(scope, Scope::TrialTab { .. }) { return Err("trial_close_targets_changed"); }
        Ok(*scope == Scope::Window && child.targets.is_empty())
    }

    /// `uses_child_stop` covers Gemini, Grok and Claude. The close takes the conversation by interrupting,
    /// settling and closing it, so a turn that runs is no reason to refuse (C3a step 5, D17). Codex's conversations
    /// are refused while busy, as before.
    pub(super) fn prepare_with(
        observe_epoch: impl Fn(&str) -> Option<u64>,
        can_unload: impl Fn(Uuid) -> bool,
        uses_child_stop: impl Fn(Uuid) -> Result<bool, &'static str>,
        layouts: &Placements,
        store: &Store,
        label: &str,
        placement: PlacementRef,
        scope: Scope,
        tabs: Vec<Tab>,
        automatic: bool,
    ) -> Result<Self, &'static str> {
        if tabs.len() > MAX_CLOSE_TAB_COUNT {
            return Err("trial_close_capacity");
        }
        let expected = targets_in_scope(
            layouts.tabs(label, placement).ok_or("trial_placement_unconfirmed")?, &scope,
        );
        if sorted_tabs(expected.clone()) != sorted_tabs(tabs) {
            return Err("trial_close_targets_changed");
        }
        let data = store.view()?;
        if data.closes.values().any(|record| record.awaiting_stop_of(&expected)) {
            return Err("trial_close_unconfirmed");
        }
        let mut trial_targets = Vec::new();
        let mut keeps_held = false;
        let held = store.child_from_earlier_boot();
        for conversation in data.conversations.values().filter(|conversation| {
            !conversation.archived
                && layouts.pane(label, placement, &conversation.place).is_some()
                && scope.contains_trial(&conversation.place, conversation.tab, conversation.allocation)
        }) {
            if automatic {
                return Err("trial_close_requires_confirmation");
            }
            let tab_id = conversation.tab;
            let owned = uses_child_stop(tab_id)?;
            // Losing a Claude subscription is not proof that its writer stopped.
            if !owned && conversation.agent.claude_port() {
                let slot = super::claude_child::slot_of(conversation.agent, tab_id);
                if data.children.contains_key(&slot) && !store.slot_from_earlier_boot(slot) {
                    return Err(super::stop_unconfirmed(conversation.agent));
                }
            }
            let active = owned || data.codex_child().is_some_and(|child| child.targets.contains(&tab_id));
            if active && held && !owned {
                // An unresolved previous writer is never archived by a close.
                if scope != Scope::Window { return Err("trial_recovery_held"); }
                keeps_held = true;
                continue;
            }
            if active && !owned && !can_unload(tab_id) {
                return Err("trial_close_conversation_busy");
            }
            trial_targets.push(TrialTarget {
                tab_id, allocation: conversation.allocation, place: conversation.place.clone(), error: None,
                result: if active { StopResult::Untouched } else { StopResult::Stopped },
            });
        }
        if matches!(scope, Scope::TrialTab { .. }) && trial_targets.is_empty() {
            return Err("trial_close_targets_changed");
        }
        let recovery = expected.iter().filter_map(|tab| layouts.recovery(label, placement, tab).cloned())
            .map(|mut row| {
                row.reopen_id = Some(Uuid::new_v4());
                row
            }).collect();
        let targets = expected.into_iter().map(|tab| Target {
            epoch: owns_terminal(&tab).then(|| observe_epoch(&tab.session_id)).flatten(),
            tab,
            result: StopResult::Untouched,
            error: None,
        }).collect();
        Ok(Self {
            id: Uuid::new_v4(), window: label.into(), placement, document: None, scope,
            deadline: Instant::now() + CONFIRMATION_LIFETIME,
            targets, trial_targets, recovery, phase: Phase::Confirm, automatic, normal_close_order: None, keeps_held,
            quits: false,
        })
    }

    /// The confirmation as the ledger alone sees the children: every child of this boot holds the last
    /// window. The product uses `confirm_from_window_with`, which also knows the ACP connections.
    #[cfg(test)]
    pub(super) fn confirm_from_window(
        &mut self,
        observe_epoch: impl Fn(&str) -> Option<u64>,
        layouts: &Placements,
        store: &mut Store,
        tabs: Vec<Tab>,
        would_exit: bool,
    ) -> Result<Receipt, &'static str> {
        self.confirm_from_window_with(observe_epoch, layouts, store, tabs, would_exit, &|_| None)
    }

    /// For a Gemini, Grok or Claude connection this boot holds, the callback tells whether a handshake is
    /// under way (`Some(true)`) or not; any other slot is `None` (see `check_implicit_exit_with`).
    pub(super) fn confirm_from_window_with(
        &mut self,
        observe_epoch: impl Fn(&str) -> Option<u64>,
        layouts: &Placements,
        store: &mut Store,
        tabs: Vec<Tab>,
        would_exit: bool,
        preparing: &dyn Fn(ChildSlot) -> Option<bool>,
    ) -> Result<Receipt, &'static str> {
        self.check_implicit_exit_with(would_exit, store, preparing)?;
        self.confirm(observe_epoch, layouts, store, tabs)
    }

    /// A window that keeps a killed boot's conversation closes only when the app
    /// quits with it: with another visible window open, the conversation would lose its place.
    pub(super) fn check_held(&self, visible_peer_remains: bool) -> Result<(), &'static str> {
        if self.keeps_held && visible_peer_remains { Err("trial_recovery_held") } else { Ok(()) }
    }

    /// The last window's close quits the app: a child this boot started (of any agent) must be
    /// stopped by the quit's own reservation first (DESIGN-C3 §3.2, the table's `close.rs:219-224`).
    #[cfg(test)]
    pub(super) fn check_implicit_exit(&self, would_exit: bool, store: &Store) -> Result<(), &'static str> {
        self.check_implicit_exit_with(would_exit, store, &|_| None)
    }

    /// When preparing the close a known writer may still be stopped by the worker.
    /// A pending handshake waits. The final checks accept no remaining Claude writer.
    pub(super) fn check_implicit_exit_with(
        &self, would_exit: bool, store: &Store, preparing: &dyn Fn(ChildSlot) -> Option<bool>,
    ) -> Result<(), &'static str> {
        if would_exit && self.scope == Scope::Window {
            for slot in store.view()?.children.keys().filter(|slot| !store.slot_from_earlier_boot(**slot)) {
                match preparing(*slot) {
                    Some(false) => {}
                    Some(true) => return Err(super::stop_waiting(slot.agent)),
                    None => return Err(super::stop_unconfirmed(slot.agent)),
                }
            }
        }
        Ok(())
    }

    pub(super) fn confirm(
        &mut self,
        observe_epoch: impl Fn(&str) -> Option<u64>,
        layouts: &Placements,
        store: &mut Store,
        tabs: Vec<Tab>,
    ) -> Result<Receipt, &'static str> {
        if self.phase != Phase::Confirm || self.deadline <= Instant::now() {
            return Err("trial_close_confirmation_expired");
        }
        if sorted_tabs(tabs) != sorted_tabs(self.targets.iter().map(|target| target.tab.clone()).collect()) {
            return Err("trial_close_targets_changed");
        }
        self.check_current(layouts)?;
        self.check_trial_targets(store)?;
        if self.targets.iter().any(|target|
            owns_terminal(&target.tab) && observe_epoch(&target.tab.session_id) != target.epoch)
        {
            return Err("terminal_generation_changed");
        }
        self.persist(store)?;
        self.phase = Phase::Running;
        Ok(self.receipt())
    }

    fn check_trial_targets(&self, store: &Store) -> Result<(), &'static str> {
        let data = store.view()?;
        if self.trial_targets.iter().any(|target| !data.conversations.get(&target.tab_id)
            .is_some_and(|record| !record.archived
                && record.allocation == target.allocation && record.place == target.place))
        {
            return Err("trial_close_targets_changed");
        }
        Ok(())
    }

    pub(super) fn check_current(&self, layouts: &Placements) -> Result<(), &'static str> {
        if layouts.current(&self.window, self.placement) { Ok(()) }
        else { Err("trial_close_targets_changed") }
    }

    pub(super) fn reconcile_placement(
        &mut self, layouts: &Placements, store: &mut Store,
    ) -> Result<(), &'static str> {
        if self.retry_pending() && self.check_current(layouts).is_err() {
            // The recorded stops remain valid. A changed placement cannot
            // authorize any further stop under this reservation.
            self.record_closed_history(store, false)?;
            self.phase = Phase::Partial;
        }
        Ok(())
    }

    pub(super) fn advance(
        &mut self,
        mut stop: impl FnMut(&Target) -> (StopResult, Option<String>),
        layouts: &Placements,
        store: &mut Store,
    ) -> Result<Phase, &'static str> {
        self.reconcile_placement(layouts, store)?;
        if !self.retry_pending() {
            return Ok(self.phase);
        }
        if self.pending_trial_tabs().next().is_some() {
            return Err("trial_close_unconfirmed");
        }
        if let Some(index) = self.targets.iter().position(|row|
            owns_terminal(&row.tab) && row.result != StopResult::Stopped)
        {
            let target = self.targets[index].clone();
            self.targets[index].result = StopResult::Waiting;
            self.persist(store)?;
            let (outcome, error) = stop(&target);
            self.targets[index].result = outcome;
            self.targets[index].error = error;
            self.persist(store)?;
            self.phase = match outcome {
                StopResult::Waiting => Phase::Waiting,
                StopResult::Stopped => Phase::Running,
                _ => Phase::Partial,
            };
            if self.phase == Phase::Partial {
                self.record_closed_history(store, false)?;
            }
        } else {
            // Declared, web and document tabs stay in the layout until the
            // whole close can commit. They have no stopped process to restore.
            for target in self.targets.iter_mut().filter(|row| !owns_terminal(&row.tab)) {
                target.result = StopResult::Stopped;
            }
            self.record_closed_history(store, true)?;
            self.phase = Phase::Complete;
        }
        Ok(self.phase)
    }

    fn record_closed_history(&mut self, store: &mut Store, archive_trial: bool) -> Result<(), &'static str> {
        let (normal_order, pruned) = store.edit(|data| {
            let has_normal = self.targets.iter().any(|target| target.result == StopResult::Stopped);
            let normal_order = if has_normal { Some(data.next_close_order()?) } else { None };
            if !archive_trial {
                data.closes.get_mut(&self.id).ok_or("trial_close_targets_changed")?.recovery_order = normal_order;
            }
            let pruned = if archive_trial && !self.quits { self.archive_trials(data)? } else { Vec::new() };
            Ok((normal_order, pruned))
        })?;
        self.normal_close_order = normal_order;
        forget_transcripts(store, pruned);
        Ok(())
    }

    fn archive_trials(&self, data: &mut Data) -> Result<Vec<Uuid>, &'static str> {
        for target in self.trial_targets.iter().filter(|target| target.result == StopResult::Stopped) {
            let tab = target.tab_id;
            let record = data.conversations.get_mut(&tab).ok_or("trial_close_targets_changed")?;
            record.archived = true;
            let order = data.next_close_order()?;
            data.closed_tabs.insert(tab, ClosedTab { window: self.window.clone(), tab, order });
        }
        // DESIGN-C3 §3.3 (C3g step 7): past `CLOSED_TABS_KEPT` closed tabs, the oldest leave the ledger.
        Ok(data.prune_closed(super::store::CLOSED_TABS_KEPT))
    }

    /// Before each step of the worker: whether mycmux quits with this window.
    pub(super) fn set_quits(&mut self, quits: bool) {
        self.quits = quits && self.scope == Scope::Window;
    }

    /// Before the window goes. Another window opened since: mycmux stays open, and the conversations
    /// would lose their place, so they are closed like any other tab.
    pub(super) fn settle_quit(&mut self, quits: bool, store: &mut Store) -> Result<(), &'static str> {
        if !self.quits || quits { return Ok(()); }
        let pruned = store.edit(|data| self.archive_trials(data))?;
        self.quits = false;
        forget_transcripts(store, pruned);
        Ok(())
    }

    pub(super) fn is_waiting(&self) -> bool { self.phase == Phase::Waiting }

    pub(super) fn retry_pending(&self) -> bool {
        matches!(self.phase, Phase::Waiting | Phase::Running)
    }

    pub(super) fn may_cancel(&self) -> bool {
        matches!(self.phase, Phase::Confirm | Phase::Partial)
    }

    pub(super) fn is_complete(&self) -> bool { self.phase == Phase::Complete }

    pub(super) fn may_finalize(&self) -> bool {
        self.phase == Phase::Complete && self.scope != Scope::Window
    }

    pub(super) fn operation(&self) -> Uuid { self.id }

    pub(super) fn pending_trial_tabs(&self) -> impl Iterator<Item = Uuid> + '_ {
        self.trial_targets.iter().filter(|row| row.result != StopResult::Stopped).map(|row| row.tab_id)
    }

    pub(super) fn verify_trial_target(&self, tab: Uuid, layouts: &Placements) -> Result<(), &'static str> {
        self.check_current(layouts)?;
        if !self.pending_trial_tabs().any(|id| id == tab) {
            return Err("trial_close_targets_changed");
        }
        Ok(())
    }

    pub(super) fn record_trial_result(
        &mut self, tab: Uuid, outcome: &Result<(), String>, store: &mut Store,
    ) -> Result<(), &'static str> {
        let target = self.trial_targets.iter_mut().find(|row| row.tab_id == tab)
            .ok_or("trial_close_targets_changed")?;
        if outcome.is_ok() {
            let data = store.view()?;
            if let Some(agent) = data.conversations.get(&tab).map(|row| row.agent).filter(|agent| agent.claude_port()) {
                let slot = super::claude_child::slot_of(agent, tab);
                if data.children.contains_key(&slot) && !store.slot_from_earlier_boot(slot) {
                    return Err(super::stop_unconfirmed(agent));
                }
            }
        }
        target.result = if outcome.is_ok() { StopResult::Stopped } else { StopResult::Waiting };
        target.error = outcome.as_ref().err().cloned();
        self.persist(store)
    }

    pub(super) fn hold_unconfirmed(&mut self) {
        if self.phase == Phase::Running { self.phase = Phase::Waiting; }
    }

    pub(super) fn destroyed(&self) -> bool {
        self.scope == Scope::Window && self.phase == Phase::Complete
    }

    pub(super) fn matches_retry(
        &self, label: &str, placement: PlacementRef, scope: &Scope, tabs: &[Tab], automatic: bool,
    ) -> bool {
        self.window == label && self.placement == placement && &self.scope == scope
            && self.automatic == automatic && self.phase != Phase::Confirm
            && sorted_tabs(tabs.to_vec()) == sorted_tabs(self.targets.iter().map(|target| target.tab.clone()).collect())
    }

    pub(super) fn may_destroy(
        &self, label: &str, layouts: &Placements, state: &AppState,
    ) -> bool {
        self.window == label && self.scope == Scope::Window && self.phase == Phase::Complete
            && self.deadline > Instant::now()
            && self.check_current(layouts).is_ok()
            && self.targets.iter().all(|target|
                !owns_terminal(&target.tab) || terminal_epoch(state, &target.tab.session_id).is_none())
    }

    pub(super) fn bind_document(&mut self, document: Uuid) {
        self.document = Some(document);
    }

    pub(super) fn is_for(
        &self, label: &str, operation: Uuid, placement: Option<PlacementRef>,
        document: Uuid, confirm: bool,
    ) -> bool {
        self.window == label && self.id == operation && self.document == Some(document)
            && (!confirm || Some(self.placement) == placement)
    }

    pub(super) fn window(&self) -> &str { &self.window }

    pub(super) fn receipt(&self) -> Receipt {
        Receipt {
            operation: self.id, phase: self.phase, targets: self.targets.clone(),
            trial_tabs: self.trial_targets.iter().map(|row| row.tab_id).collect(),
            trial_targets: self.trial_targets.clone(),
            superseded_sessions: Vec::new(),
            normal_close_order: self.normal_close_order,
        }
    }

    pub(super) fn renderer_receipt(&self, state: &AppState) -> Receipt {
        let mut receipt = self.receipt();
        if matches!(self.phase, Phase::Partial | Phase::Complete) {
            receipt.superseded_sessions = self.targets.iter().filter(|row|
                row.result == StopResult::Stopped && owns_terminal(&row.tab)
                    && terminal_epoch(state, &row.tab.session_id).is_some())
                .map(|row| row.tab.session_id.clone()).collect();
        }
        receipt
    }

    fn persist(&self, store: &mut Store) -> Result<(), &'static str> {
        store.edit(|data| {
            if !data.closes.contains_key(&self.id) && data.closes.len() >= MAX_CLOSE_RECORDS {
                return Err("trial_close_recovery_capacity");
            }
            data.closes.insert(self.id, CloseRecord {
                window: self.window.clone(),
                targets: self.targets.iter().map(|row| row.tab.clone()).collect(),
                trial_tabs: self.trial_targets.iter().map(|row| row.tab_id).collect(),
                trial_results: self.trial_targets.clone(),
                recovery: self.recovery.clone(),
                recovery_order: None,
                stopped: self.targets.iter().filter(|row| row.result == StopResult::Stopped)
                    .map(|row| row.tab.id.clone()).collect(),
                waiting: self.targets.iter().find(|row| row.result == StopResult::Waiting).map(|row| row.tab.id.clone()),
                refused: self.targets.iter().find(|row| matches!(
                    row.result, StopResult::Refused | StopResult::Unconfirmed | StopResult::Untouched
                ) && row.error.is_some()).map(|row| row.tab.id.clone()),
            });
            Ok(())
        })
    }

    pub(super) fn remove_record(&self, store: &mut Store, cancelled: bool) -> Result<(), &'static str> {
        let Some(record) = store.view()?.closes.get(&self.id) else { return Ok(()); };
        let needs_recovery = cancelled && record.recoverable().next().is_some();
        let waiting = record.waiting.is_some();
        store.edit(|data| {
            if needs_recovery || waiting {
                data.closes.get_mut(&self.id).ok_or("trial_close_targets_changed")?
                    .recovery_order = self.normal_close_order;
            } else {
                data.closes.remove(&self.id);
            }
            Ok(())
        })
    }
}

pub(super) fn window_would_exit(app: &AppHandle, label: &str) -> bool {
    cfg!(not(target_os = "macos"))
        && last_window_among(&crate::commands::window::all_window_labels(app), label, None)
}

/// Another window the person can see stays open after `label` closes.
pub(super) fn visible_peer_remains(app: &AppHandle, label: &str) -> bool {
    !last_window_among(&crate::commands::window::all_window_labels(app), label,
        crate::tearout::idle_spare_label(app).as_deref())
}

/// mycmux quits with `label`: the hidden spare does not keep it open. macOS stays open without a window.
pub(super) fn window_quits(app: &AppHandle, label: &str) -> bool {
    cfg!(not(target_os = "macos")) && !visible_peer_remains(app, label)
}

/// Closing `label` leaves no window that keeps the app alive. The idle tear-out
/// spare is hidden and is destroyed with the last window (`tearout::release_idle_after_destroy`).
pub(super) fn last_window_among(labels: &[String], label: &str, idle_spare: Option<&str>) -> bool {
    labels.iter().all(|peer| peer == label || Some(peer.as_str()) == idle_spare)
}

/// What the close does about the children this boot started: `(the close may go on, the idle children are
/// stopped first)`. An accepted reservation still needs to stop any remaining
/// current ACP and Claude children before the last window can close.
pub(super) fn exit_plan(passes: bool, exits: bool, children_held: bool) -> (bool, bool) {
    if passes { (true, exits && children_held) } else { (exits, exits) }
}

impl Store {
    pub(super) fn has_current_claude(&self) -> bool {
        self.view().is_ok_and(|data| data.children.keys()
            .any(|slot| slot.agent.claude_port() && !self.slot_from_earlier_boot(*slot)))
    }
}

/// The close worker owns the operation until it hands a failed window
/// close to quit. A tab close stays pending for the usual retry or cancel.
fn failed_window_exit(wire: &super::Coordinator, id: Uuid) -> Option<Uuid> {
    let mut state = wire.lock();
    let generation = state.failed_codex?;
    if state.worker != Some(id) { return None; }
    let super::Inner { placements, store, close, .. } = &mut *state;
    let plan = close.as_ref().filter(|plan| plan.operation() == id && plan.scope == Scope::Window)?;
    plan.check_current(placements).ok()?;
    let store = store.as_mut()?;
    // No terminal stop has been requested. Preserve any held ledger unchanged.
    if store.view().is_ok() { let _ = plan.remove_record(store, true); }
    *close = None;
    state.worker = None;
    wire.0.stopped.notify_all();
    Some(generation)
}

pub(super) async fn drive(app: AppHandle, id: Uuid) {
    let deadline = Instant::now() + Duration::from_secs(8);
    let state = app.state::<AppState>();
    let Some(wire) = state.window_registry.agent_wire() else { return; };
    // Closing the last window exits the app. A shared app-server that this
    // boot started is stopped after this close unloads its conversations, as are remaining
    // ACP and Claude children (`stop_idle_for_exit`); anything else recorded
    // keeps the window.
    let (exit_allowed, stop_shared_child) = {
        let inner = wire.lock();
        match inner.close.as_ref().zip(inner.store.as_ref()).filter(|(plan, _)| plan.operation() == id) {
            Some((plan, store)) => {
                let exits = window_would_exit(&app, plan.window());
                let checked = plan.check_implicit_exit_with(exits, store, &|slot| match slot.agent {
                    AgentKind::Claude | AgentKind::ClaudeCodex => inner.direct.claude_preparing(slot),
                    _ => inner.direct.acp_preparing(slot),
                });
                let held = !inner.direct.acp.is_empty() || !inner.direct.claude_writers().is_empty()
                    || store.has_current_claude();
                exit_plan(checked.is_ok(), exits, held)
            }
            None => (false, false),
        }
    };
    if !exit_allowed || wire.unload_close_targets(id).await.is_err() {
        if let Some(generation) = failed_window_exit(wire, id) {
            crate::commands::quit::begin_codex_quit(&app, generation);
            return;
        }
        wire.hold_close_unconfirmed(id);
        wire.end_worker(id);
        return;
    }
    if stop_shared_child {
        let worker_app = app.clone();
        let stopped = tauri::async_runtime::spawn_blocking(move || {
            let state = worker_app.state::<AppState>();
            let wire = state.window_registry.agent_wire().ok_or("disabled")?;
            wire.finish_failed_connection(Some(id), false)?;
            wire.stop_idle_for_exit()
        }).await;
        if !matches!(stopped, Ok(Ok(()))) {
            if let Some(generation) = failed_window_exit(wire, id) {
                crate::commands::quit::begin_codex_quit(&app, generation);
                return;
            }
            wire.hold_close_unconfirmed(id);
            wire.end_worker(id);
            return;
        }
    }
    loop {
        let worker_app = app.clone();
        let progress = tauri::async_runtime::spawn_blocking(move || {
            let state = worker_app.state::<AppState>();
            state.window_registry.agent_wire().ok_or("disabled")?.advance(&worker_app, id)
        }).await;
        match progress {
            Ok(Ok(Phase::Running)) => {}
            Ok(Ok(Phase::Waiting)) if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
            _ => break,
        }
    }
    let state = app.state::<AppState>();
    if let Some(wire) = state.window_registry.agent_wire() { wire.end_worker(id); }
}


#[cfg(test)]
mod tests {
    use super::*;
    use super::super::slots::SessionId;
    use crate::window_registry::WindowFragment;
    use serde_json::json;

    fn arrangement(size: usize) -> (tempfile::TempDir, Store, Placements, PlacementRef, Vec<Tab>) {
        let temp = tempfile::tempdir().unwrap();
        let store = Store::open(temp.path()).unwrap();
        let tabs: Vec<_> = (0..size).map(|index| json!({
            "tab_id":format!("test-tab-{index}"), "session_id":format!("test-pty-{index}"), "type":"terminal",
            "cwd":format!("/fixture/work-{index}"), "agent_kind":"codex",
            "agent_session_id":Uuid::from_u128((index + 1) as u128),
        })).collect();
        let source = WindowFragment {
            window_label: "main".into(), workspaces: vec![json!({
                "id":"test-workspace", "name":"Synthetic project",
                "panes":[{"pane_id":"place","tabs":tabs}],
            })], ..Default::default()
        };
        let mut layouts = Placements::default();
        layouts.accept(&source, "", 0);
        let placement = layouts.reference("main", "", 0, Uuid::new_v4()).unwrap();
        let targets = layouts.tabs("main", placement).unwrap();
        (temp, store, layouts, placement, targets)
    }

    #[test]
    fn c2ff_003_keeps_processless_tabs_when_a_pty_refuses() {
        for outcome in [StopResult::Refused, StopResult::Stopped] {
            let (_root, mut store, mut layouts, placement, _) = arrangement(0);
            layouts.accept(&WindowFragment {
                window_label: "main".into(),
                workspaces: vec![json!({"id":"test-workspace","name":"Sample",
                    "panes":[{"pane_id":"place","tabs":[
                        {"tab_id":"proposal","session_id":"proposal-placeholder","type":"terminal",
                         "lifecycle":"declared","declared_prompt":"Send the sample request"},
                        {"tab_id":"document","session_id":"document-placeholder","type":"browser"},
                        {"tab_id":"shell","session_id":"sample-pty","type":"terminal"}
                    ]}]} )],
                ..Default::default()
            }, "", 0);
            let current = layouts.reference("main", "", 0, placement.generation).unwrap();
            let tabs = layouts.tabs("main", current).unwrap();
            let epoch = |_: &str| Some(4);
            let mut plan = Close::prepare(epoch, |_| false, &layouts, &store, "main", current,
                Scope::Workspace { workspace_id: "test-workspace".into() }, tabs.clone(), false).unwrap();
            plan.confirm(epoch, &layouts, &mut store, tabs).unwrap();
            let mut stopped = Vec::new();
            while plan.advance(|target| {
                stopped.push(target.tab.id.clone());
                (outcome, (outcome == StopResult::Refused).then(|| "synthetic refusal".into()))
            }, &layouts, &mut store).unwrap() == Phase::Running {}
            assert_eq!(stopped, ["shell"]);
            let receipt = plan.receipt();
            let expected = if outcome == StopResult::Refused { StopResult::Untouched } else { StopResult::Stopped };
            assert_eq!(receipt.targets[0].result, expected);
            assert_eq!(receipt.targets[1].result, expected);
            if outcome == StopResult::Refused {
                assert!(store.view().unwrap().closes[&plan.id].stopped.is_empty());
            }
        }
    }

    #[test]
    fn c2ff_007_changed_publication_makes_a_running_close_cancellable() {
        let (_root, mut store, mut layouts, placement, tabs) = arrangement(2);
        let epoch = |_: &str| Some(4);
        let mut plan = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Workspace { workspace_id: "test-workspace".into() }, tabs.clone(), false).unwrap();
        plan.confirm(epoch, &layouts, &mut store, tabs).unwrap();
        assert_eq!(plan.advance(|_| (StopResult::Stopped, None), &layouts, &mut store), Ok(Phase::Running));
        layouts.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![
                json!({"id":"test-workspace","name":"Synthetic project","panes":[{"pane_id":"place","tabs":[
                    {"tab_id":"test-tab-0","session_id":"test-pty-0","type":"terminal"},
                    {"tab_id":"test-tab-1","session_id":"test-pty-1","type":"terminal"}
                ]}]}),
                json!({"id":"unrelated","name":"Renamed","panes":[]}),
            ],
            ..Default::default()
        }, "", 0);
        assert_eq!(plan.advance(|_| panic!("no second stop after placement changed"), &layouts, &mut store), Ok(Phase::Partial));
        assert!(plan.may_cancel());
        assert_eq!(plan.receipt().targets[1].result, StopResult::Untouched);
        plan.remove_record(&mut store, true).unwrap();
        assert_eq!(store.view().unwrap().recovery_head("main").unwrap().2.tab["tab_id"], "test-tab-0");
    }

    #[test]
    fn c2ff_013_recovers_a_confirmed_stop_after_interruption() {
        let (root, mut store, layouts, placement, tabs) = arrangement(2);
        let epoch = |_: &str| Some(4);
        let mut plan = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        plan.confirm(epoch, &layouts, &mut store, tabs).unwrap();
        assert_eq!(plan.advance(|_| (StopResult::Stopped, None), &layouts, &mut store), Ok(Phase::Running));
        let record = &store.view().unwrap().closes[&plan.id];
        assert_eq!(record.stopped, ["test-tab-0"]);
        assert!(record.recovery_order.is_none());
        drop(store);
        let mut restarted = Store::open(root.path()).unwrap();
        let (operation, order, snapshot) = restarted.view().unwrap().recovery_head("main")
            .expect("the confirmed stop must be recoverable after interruption");
        assert_eq!(operation, plan.id);
        assert_eq!(snapshot.tab["tab_id"], "test-tab-0");
        let reopened = snapshot.reopen_id.unwrap();
        restarted.edit(|data| data.acknowledge_recovery("main", operation, order, reopened)).unwrap();
        assert!(restarted.view().unwrap().closes.is_empty());
    }

    #[test]
    fn c2ff_013_preserves_an_unconfirmed_stop_after_restoring_the_confirmed_one() {
        let (root, mut store, layouts, placement, tabs) = arrangement(2);
        let epoch = |_: &str| Some(4);
        let mut plan = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        plan.confirm(epoch, &layouts, &mut store, tabs.clone()).unwrap();
        assert_eq!(plan.advance(|_| (StopResult::Stopped, None), &layouts, &mut store), Ok(Phase::Running));
        assert_eq!(plan.advance(|_| (StopResult::Waiting, None), &layouts, &mut store), Ok(Phase::Waiting));
        drop(store);
        let mut restarted = Store::open(root.path()).unwrap();
        let (operation, order, snapshot) = restarted.view().unwrap().recovery_head("main").unwrap();
        let reopened = snapshot.reopen_id.unwrap();
        restarted.edit(|data| data.acknowledge_recovery("main", operation, order, reopened)).unwrap();
        let data = restarted.view().unwrap();
        assert!(data.recovery_head("main").is_none());
        assert_eq!(data.closes[&operation].waiting.as_deref(), Some("test-tab-1"));
        assert_eq!(Close::prepare(epoch, |_| false, &layouts, &restarted, "main", placement,
            Scope::Window, tabs, false).err(), Some("trial_close_unconfirmed"));
    }

    #[test]
    fn c2b_acceptance_keeps_mixed_window_results_after_refusal() {
        let (_runtime, mut store, layouts, placement, tabs) = arrangement(2);
        let trial = Uuid::new_v4();
        store.edit(|data| {
            data.conversations.insert(trial, super::super::store::Conversation {
                codex_home: None,
                tab: trial,
                allocation: Uuid::new_v4(),
                place: tabs[0].place.clone(),
                cwd: "/fixture".into(),
                preferences: Default::default(),
                agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())),
                draft: "synthetic draft".into(),
                account: data.accounts.codex.account,
                archived: false,
            });
            Ok(())
        }).unwrap();
        let epoch = |_: &str| Some(17);
        let mut close = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        close.confirm(epoch, &layouts, &mut store, tabs).unwrap();
        close.advance(|_| (StopResult::Stopped, None), &layouts, &mut store).unwrap();
        close.advance(|_| (StopResult::Refused, Some("fixture_denial".into())), &layouts, &mut store).unwrap();
        let receipt = close.receipt();
        assert_eq!(receipt.phase, Phase::Partial);
        assert_eq!(receipt.targets[0].result, StopResult::Stopped);
        assert_eq!(receipt.targets[1].result, StopResult::Refused);
        assert!(!close.destroyed());
        let data = store.view().unwrap();
        let conversation = &data.conversations[&trial];
        assert!(!conversation.archived);
        assert_eq!(conversation.draft, "synthetic draft");
        let accepted = serde_json::to_value(receipt.clone()).unwrap();
        let recorded = serde_json::to_value(&data.closes[&receipt.operation]).unwrap();
        assert_eq!(accepted["trialTargets"][0]["result"], "stopped");
        assert_eq!(recorded["trial_results"][0], accepted["trialTargets"][0]);
    }

    #[test]
    fn closes_thirty_three_then_keeps_refused_and_unvisited_targets() {
        let (_runtime, mut store, layouts, placement, tabs) = arrangement(35);
        let epoch = |_: &str| Some(17);
        let mut close = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement, Scope::Window, tabs.clone(), false).unwrap();
        close.confirm(epoch, &layouts, &mut store, tabs).unwrap();
        let mut attempts = Vec::new();
        while close.advance(|target| {
            attempts.push(target.tab.session_id.clone());
            if attempts.len() == 34 {(StopResult::Refused, Some("fixture_denial".into()))}
            else {(StopResult::Stopped, None)}
        }, &layouts, &mut store).unwrap() == Phase::Running {}
        assert_eq!(attempts.len(), 34);
        let last = close.receipt();
        assert_eq!(last.phase, Phase::Partial);
        assert_eq!(last.targets.iter().filter(|row| row.result == StopResult::Stopped).count(), 33);
        assert_eq!(last.targets[34].result, StopResult::Untouched);
        let data = store.view().unwrap();
        assert_eq!(data.closes[&last.operation].stopped.len(), 33);
        assert_eq!(data.closes[&last.operation].targets.len(), 35);
    }

    #[test]
    fn claude_close_never_archives_an_unconfirmed_child() {
        use super::super::store::{ChildIntent, Conversation, Phase as ChildPhase};
        let (_root, mut store, layouts, placement, tabs) = arrangement(0);
        let (tab, allocation) = (Uuid::new_v4(), Uuid::new_v4());
        let slot = super::super::claude_child::slot(tab);
        store.edit(|data| {
            data.conversations.insert(tab, Conversation {
                tab, allocation, agent: AgentKind::Claude, account: data.accounts.claude.account,
                place: Place { workspace_id: "test-workspace".into(), pane_id: "place".into() },
                cwd: "/fixture".into(), preferences: Default::default(), codex_home: None,
                session: Some(SessionId::Claude(Uuid::new_v4().to_string())), draft: "draft".into(), archived: false,
            });
            data.set_child(slot, Some(ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: ChildPhase::Observed { pid: 72, birth: 14 }, targets: Vec::new(), boot_session: None,
            }));
            Ok(())
        }).unwrap();
        let scope = Scope::TrialTab { tab_id: tab, allocation };
        let prepare = |held| Close::prepare_with(
            |_| None, |_| false, |_| Ok(held), &layouts, &store, "main", placement, scope.clone(), tabs.clone(), false,
        );
        let blocked = super::super::stop_unconfirmed(AgentKind::Claude);
        assert_eq!(prepare(false).err(), Some(blocked));
        let mut close = prepare(true).unwrap();
        close.confirm(|_| None, &layouts, &mut store, tabs).unwrap();
        assert_eq!(close.record_trial_result(tab, &Ok(()), &mut store), Err(blocked));
        assert_eq!(close.pending_trial_tabs().collect::<Vec<_>>(), [tab]);
        assert!(!store.view().unwrap().conversations[&tab].archived);
        store.edit(|data| { data.set_child(slot, None); Ok(()) }).unwrap();
        close.record_trial_result(tab, &Ok(()), &mut store).unwrap();
        assert_eq!(close.advance(|_| unreachable!(), &layouts, &mut store).unwrap(), Phase::Complete);
        assert!(store.view().unwrap().conversations[&tab].archived);
    }

    #[test]
    fn quitting_with_the_last_window_keeps_the_conversation_tabs() {
        use super::super::store::Conversation;
        for (quits, still) in [(true, true), (true, false), (false, false)] {
            let (root, mut store, layouts, placement, tabs) = arrangement(1);
            let tab = Uuid::new_v4();
            store.edit(|data| {
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(), agent: AgentKind::Grok, account: data.accounts.grok.account,
                    place: Place { workspace_id: "test-workspace".into(), pane_id: "place".into() },
                    cwd: "/fixture".into(), preferences: Default::default(), codex_home: None,
                    session: None, draft: "draft".into(), archived: false,
                });
                Ok(())
            }).unwrap();
            let epoch = |_: &str| Some(4);
            let mut close = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
                Scope::Window, tabs.clone(), false).unwrap();
            close.confirm(epoch, &layouts, &mut store, tabs).unwrap();
            close.set_quits(quits);
            assert_eq!(close.advance(|_| (StopResult::Stopped, None), &layouts, &mut store), Ok(Phase::Running));
            assert_eq!(close.advance(|_| unreachable!(), &layouts, &mut store), Ok(Phase::Complete));
            assert_eq!(store.view().unwrap().conversations[&tab].archived, !quits);
            // Another window may open before this one goes.
            for _ in 0..2 { close.settle_quit(still, &mut store).unwrap(); }
            close.remove_record(&mut store, false).unwrap();
            drop(store);
            let data = Store::open(root.path()).unwrap().view().unwrap().clone();
            assert_eq!(data.conversations[&tab].archived, !still);
            assert_eq!(data.closed_tabs.contains_key(&tab), !still);
            assert_eq!(data.conversations[&tab].draft, "draft");
        }
    }

    #[test]
    fn a_tab_closed_alone_is_never_kept_by_a_quit() {
        let (_root, store, layouts, placement, tabs) = arrangement(1);
        let ids = tabs.iter().map(|tab| tab.id.clone()).collect();
        let mut close = Close::prepare(|_| Some(4), |_| false, &layouts, &store, "main", placement,
            Scope::Tabs { tab_ids: ids }, tabs, false).unwrap();
        close.set_quits(true);
        assert!(!close.quits);
    }

    #[test]
    fn claude_last_window_waits_for_the_opening_and_requires_an_owner() {
        use super::super::store::{ChildIntent, Phase as ChildPhase};
        let (_root, mut store, layouts, placement, tabs) = arrangement(0);
        let slot = super::super::claude_child::slot(Uuid::new_v4());
        store.edit(|data| {
            data.set_child(slot, Some(ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(), targets: Vec::new(), boot_session: None,
                phase: ChildPhase::Observed { pid: 72, birth: 14 },
            }));
            Ok(())
        }).unwrap();
        let close = Close::prepare(|_| None, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs, false).unwrap();
        let check = |held| close.check_implicit_exit_with(true, &store, &|key| { assert_eq!(key, slot); held });
        assert_eq!(check(None), Err(super::super::stop_unconfirmed(AgentKind::Claude)));
        assert_eq!(check(Some(true)), Err(super::super::stop_waiting(AgentKind::Claude)));
        assert_eq!(check(Some(false)), Ok(()));
        assert_eq!(exit_plan(true, true, store.has_current_claude()), (true, true));
        assert_eq!(exit_plan(true, false, store.has_current_claude()), (true, false));
    }

    #[test]
    fn c2bf_close_final_window_holds_before_any_stop_but_a_peer_window_can_close() {
        let (_root, mut store, layouts, placement, tabs) = arrangement(1);
        store.edit(|data| {
            data.set_codex_child(Some(super::super::store::ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: super::super::store::Phase::Spawning,
                targets: Vec::new(), boot_session: None,
            }));
            Ok(())
        }).unwrap();
        let epoch = |_: &str| Some(17);
        let mut last = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        assert!(matches!(
            last.confirm_from_window(epoch, &layouts, &mut store, tabs.clone(), true),
            Err(super::super::STOP_UNCONFIRMED)
        ));
        assert_eq!(last.phase, Phase::Confirm);
        assert!(store.view().unwrap().closes.is_empty());
        let mut peer = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        assert_eq!(peer.confirm_from_window(epoch, &layouts, &mut store, tabs, false).unwrap().phase,
            Phase::Running);
        let mut stops = 0;
        peer.advance(|_| { stops += 1; (StopResult::Stopped, None) }, &layouts, &mut store).unwrap();
        assert_eq!(stops, 1);
    }

    #[test]
    fn c3g_closing_one_trial_tab_too_many_removes_the_oldest_conversation_with_its_transcript() {
        use super::super::store::{ClosedTab, Conversation, CLOSED_TABS_KEPT};
        use super::super::transcript::{self, Entry};
        let (_root, mut store, layouts, placement, _tabs) = arrangement(0);
        let place = Place { workspace_id: "test-workspace".into(), pane_id: "place".into() };
        let conversation = |tab: Uuid, account: Uuid, archived: bool| Conversation {
            codex_home: None,
            tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: "/fixture".into(), preferences: Default::default(),
            agent: AgentKind::Codex, session: None, draft: "synthetic draft".into(), account, archived,
        };
        let earlier: Vec<Uuid> = (0..CLOSED_TABS_KEPT).map(|_| Uuid::new_v4()).collect();
        let id = Uuid::new_v4();
        store.edit(|data| {
            let account = data.accounts.codex.account;
            for tab in &earlier {
                data.conversations.insert(*tab, conversation(*tab, account, true));
                let order = data.next_close_order()?;
                data.closed_tabs.insert(*tab, ClosedTab { window: "main".into(), tab: *tab, order });
            }
            data.conversations.insert(id, conversation(id, account, false));
            Ok(())
        }).unwrap();
        let writer = store.transcripts().clone();
        for tab in [earlier[0], earlier[1], id] {
            writer.append(tab, 0, vec![Entry::TurnEnd { status: "completed".into() }]);
        }
        writer.flush();
        let epoch = |_: &str| Some(17);
        let allocation = store.view().unwrap().conversations[&id].allocation;
        let mut trial = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::TrialTab { tab_id: id, allocation }, Vec::new(), false).unwrap();
        trial.confirm(epoch, &layouts, &mut store, Vec::new()).unwrap();
        trial.advance(|_| panic!("a trial tab has no process to stop here"), &layouts, &mut store).unwrap();
        writer.flush();
        let data = store.view().unwrap();
        assert_eq!(data.closed_tabs.len(), CLOSED_TABS_KEPT);
        assert!(data.conversations[&id].archived && data.closed_tabs.contains_key(&id));
        assert!(!data.conversations.contains_key(&earlier[0]) && !data.closed_tabs.contains_key(&earlier[0]));
        assert!(data.conversations.contains_key(&earlier[1]));
        let dir = writer.directory();
        assert!(!dir.join(transcript::file_name(earlier[0], 0)).exists());
        assert_eq!(transcript::read(dir, earlier[1], 0).unwrap().len(), 1);
        assert_eq!(transcript::read(dir, id, 0).unwrap().len(), 1);
    }

    #[test]
    fn c2bf_close_rejects_replaced_trial_ownership_even_when_the_tab_id_matches() {
        let (_root, mut store, mut layouts, placement, _tabs) = arrangement(1);
        let id = Uuid::new_v4();
        let place = Place { workspace_id: "test-workspace".into(), pane_id: "place".into() };
        store.edit(|data| {
            data.conversations.insert(id, super::super::store::Conversation {
                codex_home: None,
                tab: id, allocation: Uuid::new_v4(), place: place.clone(),
                cwd: "/fixture".into(), preferences: Default::default(), agent: AgentKind::Codex, session: None,
                draft: "synthetic draft".into(), account: data.accounts.codex.account, archived: false,
            });
            Ok(())
        }).unwrap();
        layouts.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({"id":"test-workspace", "panes":[{"pane_id":"place",
                "tabs":[{"tab_id":id, "session_id":"normal-fixture", "type":"terminal"}]
            }]})],
            ..Default::default()
        }, "", 0);
        let placement = layouts.reference("main", "", 0, placement.generation).unwrap();
        let normal = layouts.tabs("main", placement).unwrap();
        let epoch = |_: &str| Some(17);
        let mut ordinary = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::Tabs { tab_ids: vec![id.to_string()] }, normal.clone(), false).unwrap();
        assert!(ordinary.receipt().trial_targets.is_empty());
        ordinary.confirm(epoch, &layouts, &mut store, normal).unwrap();
        ordinary.advance(|_| (StopResult::Stopped, None), &layouts, &mut store).unwrap();
        ordinary.advance(|_| panic!("unexpected second stop"), &layouts, &mut store).unwrap();
        assert!(!store.view().unwrap().conversations[&id].archived);

        let mut trial = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::TrialTab { tab_id: id, allocation: store.view().unwrap().conversations[&id].allocation },
            Vec::new(), false).unwrap();
        assert!(trial.receipt().targets.is_empty());
        store.edit(|data| {
            data.conversations.get_mut(&id).unwrap().allocation = Uuid::new_v4();
            Ok(())
        }).unwrap();
        assert!(matches!(trial.confirm(epoch, &layouts, &mut store, Vec::new()),
            Err("trial_close_targets_changed")));
        let current = &store.view().unwrap().conversations[&id];
        assert!(!current.archived);
        let mut trial = Close::prepare(epoch, |_| false, &layouts, &store, "main", placement,
            Scope::TrialTab { tab_id: id, allocation: current.allocation }, Vec::new(), false).unwrap();
        assert!(trial.receipt().targets.is_empty());
        trial.confirm(epoch, &layouts, &mut store, Vec::new()).unwrap();
        trial.advance(|_| panic!("the ordinary tab with the same ID must not stop"), &layouts, &mut store).unwrap();
        assert!(store.view().unwrap().conversations[&id].archived);
        assert_eq!(layouts.tabs("main", placement).unwrap()[0].session_id, "normal-fixture");
    }

    #[test]
    fn c2bf_close_keeps_recovery_data_for_all_completed_stops() {
        let (root, mut store, layouts, placement, tabs) = arrangement(35);
        let mut close = Close::prepare(|_| Some(17), |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        close.confirm(|_| Some(17), &layouts, &mut store, tabs).unwrap();
        let mut attempts = 0;
        while close.advance(|_| {
            attempts += 1;
            if attempts == 34 { (StopResult::Refused, Some("synthetic refusal".into())) }
            else { (StopResult::Stopped, None) }
        }, &layouts, &mut store).unwrap() == Phase::Running {}
        assert_eq!(attempts, 34);
        let record = serde_json::to_value(&store.view().unwrap().closes[&close.operation()]).unwrap();
        let snapshot = record["recovery"].as_array().expect("pre-stop durable snapshot");
        assert_eq!(snapshot.len(), 35);
        for (index, entry) in snapshot.iter().enumerate() {
            assert_eq!(entry["tab"]["cwd"], format!("/fixture/work-{index}"));
            assert_eq!(entry["tab"]["agent_session_id"], Uuid::from_u128((index + 1) as u128).to_string());
            assert_eq!(entry["place"]["workspaceId"], "test-workspace");
            assert_eq!(entry["place"]["paneId"], "place");
            assert_eq!(entry["tabIndex"], index);
        }
        assert_eq!(record["stopped"].as_array().unwrap().len(), 33);
        assert_eq!(record["refused"], "test-tab-33");
        assert_eq!(close.receipt().targets[34].result, StopResult::Untouched);
        close.remove_record(&mut store, true).unwrap();

        let mut restarted = Store::open(root.path()).unwrap();
        for index in (0..33).rev() {
            let data = restarted.view().unwrap();
            let (operation, order, target) = data.recovery_head("main").unwrap();
            assert_eq!(target.tab["tab_id"], format!("test-tab-{index}"));
            assert_eq!(data.recovery_insert_index(operation, target), 0);
            let reopen_id = target.reopen_id.unwrap();
            assert!(restarted.edit(|data| data.acknowledge_recovery(
                "other-window", operation, order, reopen_id,
            )).is_err());
            restarted.edit(|data| data.acknowledge_recovery("main", operation, order, reopen_id)).unwrap();
        }
        assert!(restarted.view().unwrap().closes.is_empty());
    }

    #[test]
    fn c2bf_close_cancel_owns_document_even_after_a_new_placement() {
        let (_root, store, layouts, placement, tabs) = arrangement(1);
        let mut close = Close::prepare(|_| Some(17), |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs, false).unwrap();
        let proof = Uuid::new_v4();
        close.bind_document(proof);
        let updated = PlacementRef { revision: Uuid::new_v4(), ..placement };
        assert!(!close.is_for("main", close.operation(), Some(updated), proof, true));
        assert!(!close.is_for("main", close.operation(), Some(updated), Uuid::new_v4(), false));
        assert!(close.is_for("main", close.operation(), Some(updated), proof, false));
        assert!(close.may_cancel());
    }

    #[test]
    fn c2bf_close_zero_success_cancellation_returns_capacity_after_restart() {
        let (root, mut store, layouts, placement, tabs) = arrangement(1);
        for retry in 0..=MAX_CLOSE_RECORDS {
            if retry == MAX_CLOSE_RECORDS {
                store = Store::open(root.path()).unwrap();
            }
            let mut close = Close::prepare(|_| Some(17), |_| false, &layouts, &store, "main", placement,
                Scope::Window, tabs.clone(), false).unwrap();
            close.confirm(|_| Some(17), &layouts, &mut store, tabs.clone()).unwrap();
            let succeeds = retry == MAX_CLOSE_RECORDS;
            close.advance(|_| if succeeds { (StopResult::Stopped, None) }
                else { (StopResult::Refused, Some("synthetic refusal".into())) }, &layouts, &mut store).unwrap();
            if succeeds {
                close.advance(|_| panic!("second stop"), &layouts, &mut store).unwrap();
                assert_eq!(close.phase, Phase::Complete);
            } else {
                assert!(close.may_cancel());
                close.remove_record(&mut store, true).unwrap();
            }
        }
        assert_eq!(store.view().unwrap().closes.len(), 1);
    }

    #[test]
    fn confirmation_with_recreated_terminal_never_reserves_a_stop() {
        let (_runtime, mut store, layouts, placement, tabs) = arrangement(2);
        let mut close = Close::prepare(|_| Some(17), |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        assert!(matches!(close.confirm(|_| Some(18), &layouts, &mut store, tabs),
            Err("terminal_generation_changed")));
        assert!(store.view().unwrap().closes.is_empty());
        assert_eq!(close.receipt().phase, Phase::Confirm);
    }

    #[test]
    fn retry_observes_original_waiting_target_without_sending_a_second_stop() {
        let (_runtime, mut store, layouts, placement, tabs) = arrangement(1);
        let mut close = Close::prepare(|_| Some(17), |_| false, &layouts, &store, "main", placement,
            Scope::Window, tabs.clone(), false).unwrap();
        close.confirm(|_| Some(17), &layouts, &mut store, tabs).unwrap();
        close.advance(|row| {
            assert_eq!(row.result, StopResult::Untouched);
            (StopResult::Waiting, None)
        }, &layouts, &mut store).unwrap();
        let id = close.receipt().operation;
        assert!(store.view().unwrap().closes[&id].waiting.is_some());
        close.advance(|row| {
            assert_eq!(row.result, StopResult::Waiting);
            (StopResult::Stopped, None)
        }, &layouts, &mut store).unwrap();
        close.advance(|_| panic!("a confirmed target must not be stopped again"), &layouts, &mut store).unwrap();
        assert_eq!(close.receipt().operation, id);
        assert_eq!(close.receipt().phase, Phase::Complete);
    }
}
