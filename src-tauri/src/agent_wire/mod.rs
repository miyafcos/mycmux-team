//! Product boundary for new, directly owned Codex conversations.
mod account_check;
mod account_switch;
#[cfg(test)]
mod account_tests;
mod acp_child;
mod acp_port;
mod agents;
mod capacity;
mod child_command;
mod child_env;
mod claude_child;
mod claude_claim;
mod claude_control;
#[cfg(test)]
mod claude_control_tests;
#[cfg(test)]
mod claude_job_tests;
#[cfg(test)]
mod claude_loopback;
mod claude_permission;
mod claude_port;
mod claude_resume;
mod claude_startup;
#[cfg(test)]
mod claude_tests;
mod claude_wire;
mod close;
mod codex_port;
mod connection;
mod default_account;
mod direct;
#[cfg(feature = "e2e")]
pub(crate) mod e2e_fixture;
mod codex_schema;
mod interactions;
pub(crate) mod ipc;
mod journal;
mod lifecycle;
#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod c2i2_tests;
#[cfg(test)]
mod earlier_children_tests;
mod native_close;
mod native_stop;
mod placement;
mod port;
mod protocol;
mod rollouts;
mod rpc;
mod shared_stop;
mod slots;
mod store;
mod streaming;
mod transcript;
mod trial;
mod tree_stop;
mod turn;

pub(crate) use lifecycle::{install_update, register_process_plugin, report_blocked, reserve_native_implicit_exit};
#[cfg(feature = "e2e")]
pub(crate) use lifecycle::probe_wrong_process_plugin;
#[cfg(feature = "e2e")]
pub(crate) use lifecycle::reserve_trial_update;
pub(crate) use placement::PlacementRef;
pub(crate) use trial::Trial;

use crate::window_registry::WindowFragment;
use crate::AppState;
use close::{Close, Phase};
use placement::Placements;
use serde::{Serialize, Serializer};
use slots::AgentKind;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct Coordinator(Arc<Runtime>);

struct Runtime {
    generation: Uuid,
    state: Mutex<Inner>,
    /// A thread settles an earlier boot's children (review SA-04): one at a time.
    settling: std::sync::atomic::AtomicBool,
    /// Wakes a party that waits while another stops the same slot (`Inner::stopping`, review SA2-04).
    stopped: std::sync::Condvar,
}

struct Inner {
    placements: Placements,
    store: Option<store::Store>,
    close: Option<Close>,
    worker: Option<Uuid>,
    lifecycle: Option<Uuid>,
    /// The agent whose account the reservation switches.
    switching: Option<AgentKind>,
    draft_flush: Option<account_switch::DraftFlush>,
    direct: direct::Direct,
    /// The layout this boot opens was compared with the conversations' places.
    placed: bool,
    /// Confirm a quit only for the exact Codex generation whose stop failed.
    failed_codex: Option<Uuid>,
    /// Process identity and tree stop for recorded children.
    processes: Arc<dyn tree_stop::Processes>,
    /// The slots of an earlier boot's children that one party is stopping now (review SA2-04).
    stopping: std::collections::BTreeSet<slots::ChildSlot>,
    /// The children of Gemini and Grok that run or are being opened, counted by `capacity` (C3a).
    reservations: Arc<capacity::Reservations>,
    /// Which agents besides Codex a start may open (C3a step 5, decision D21).
    gate: Gate,
    /// What notices of the ACP conversations are handed to (the app's windows; a test's recorder).
    screen: Option<Arc<dyn direct::Screen>>,
    /// How long after a cancel a turn that has not ended makes its conversation "unknown" (D7, D27).
    cancel_wait: std::time::Duration,
    /// How long a turn of Gemini or Grok may hear nothing before its conversation shows "no response" (D27, 5g).
    silence_wait: std::time::Duration,
    /// A replay (`session/load`) ends after this long without a replayed notice, and in `replay_cap` at the latest
    /// (DESIGN-C3 §3.3, D23, 5h).
    replay_quiet: std::time::Duration,
    replay_cap: std::time::Duration,
    /// Children that started and cannot be shown to have stopped, each with the slot it holds in `capacity`:
    /// the slot is given back when their record is forgotten, not before (C3a step 4 review, `acp_child::abandon`).
    unstopped: Vec<(slots::ChildSlot, Uuid, capacity::Reservation)>,
}

/// After a cancel, a turn that has not ended in this long leaves its conversation "unknown" (D27).
const CANCEL_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
/// A turn that has heard nothing in this long shows "no response" and can be interrupted (D27).
const SILENCE_WAIT: std::time::Duration = std::time::Duration::from_secs(120);
/// A replay with nothing new for this long has ended, and one that has run this long has ended whatever comes.
const REPLAY_QUIET: std::time::Duration = std::time::Duration::from_secs(3);
const REPLAY_CAP: std::time::Duration = std::time::Duration::from_secs(30);

/// The gate of a start of a conversation of another agent (DESIGN-C3 §3.5; C3a step 5, D18, D21): the
/// agents this build has ports for, this boot's switches, and the test machine's block on a real Gemini.
#[derive(Clone, Debug)]
pub(super) struct Gate {
    available: Vec<AgentKind>,
    switches: Option<agents::Switches>,
    blocks_real_gemini: bool,
}

impl Gate {
    fn of(trial: &Trial) -> Self {
        Self {
            available: agents::AVAILABLE.to_vec(), switches: trial.agent_switches(),
            blocks_real_gemini: crate::test_profile::blocks_real_gemini(),
        }
    }

    /// Why `agent` cannot be started (Codex follows the trial's own switch and is never refused here).
    fn refusal(&self, agent: AgentKind) -> Option<String> {
        if agent == AgentKind::Codex {
            return None;
        }
        let name = agent.name();
        if !self.available.contains(&agent) {
            return Some(format!("trial_agent_unavailable_{name}"));
        }
        if agent == AgentKind::Gemini && self.blocks_real_gemini {
            return Some("trial_gemini_blocked_on_test_machine".into());
        }
        let on = self.switches.is_some_and(|switches| match agent {
            AgentKind::Gemini => switches.gemini,
            AgentKind::Grok => switches.grok,
            AgentKind::Claude => switches.claude,
            AgentKind::ClaudeCodex => switches.claude_codex,
            AgentKind::Codex => true,
        });
        (!on).then(|| format!("trial_agent_off_{name}"))
    }
}

impl Inner {
    fn prune_history(&mut self) {
        self.direct.prune_history(&self.placements, self.store.as_ref());
    }

    /// Why an operation waits for the reservation. During an account switch the person is told
    /// which agent is switching (DESIGN-C3 §3.1, R3-010).
    fn busy(&self) -> &'static str {
        match self.lifecycle.and(self.switching) {
            Some(AgentKind::Codex) => "trial_account_switching_codex",
            Some(AgentKind::Gemini) => "trial_account_switching_gemini",
            Some(AgentKind::Grok) => "trial_account_switching_grok",
            Some(AgentKind::Claude) => "trial_account_switching_claude",
            // No account switch is claude-codex's own.
            Some(AgentKind::ClaudeCodex) | None => "trial_lifecycle_busy",
        }
    }
}

impl Coordinator {
    /// The boot's coordinator (lib.rs). A trial boot whose ledger cannot be read, or that a later
    /// version of mycmux wrote, runs as an OFF boot (review F-07): quitting, closing, updating,
    /// restarting and switching take the OFF ways, which need no ledger, and the settings say why. A
    /// switch made meanwhile is one the trial did not see, as one made outside mycmux (DESIGN-C3
    /// §3.1). The flag still says ON, so the next boot tries again. A ledger that was read but whose
    /// save at the boot is not shown to be done boots ON with the ledger held (review SB2-07): the
    /// switches, the update and the restart hold with `trial_store_unconfirmed`, and quitting goes
    /// ahead while no child of this boot is recorded.
    pub(crate) fn boot(trial: &mut Trial) -> Option<Self> {
        let generation = trial.generation()?;
        let processes: Arc<dyn tree_stop::Processes> = Arc::new(tree_stop::Os);
        let opened = trial.runtime().map(|path| store::Store::open_with(path, &*processes));
        let store = match opened {
            Some(Ok(store)) => store,
            Some(Err(error)) if store::is_newer(&error) => {
                trial.run_as_off(trial::ReadReason::LedgerNewer);
                return None;
            }
            Some(Err(_)) | None => {
                trial.run_as_off(trial::ReadReason::LedgerUnreadable);
                return None;
            }
        };
        Some(Self::assemble(generation, Some(store), processes, Gate::of(trial)).settled())
    }

    /// The tests' boot. A ledger that cannot be opened leaves the store empty, so the holds of
    /// DESIGN-C3 §3.2 that defend against it can be tried; the product boots with `boot`.
    #[cfg(test)]
    pub(crate) fn from_boot(trial: &Trial) -> Option<Self> {
        Some(Self::build(trial, Arc::new(tree_stop::Os))?.settled())
    }

    /// Only ACP writers are settled automatically at boot. An explicit continue
    /// or a lifecycle action checks any surviving Claude writer.
    fn settled(self) -> Self {
        // A held ledger cannot drop their records in this boot (review SB2-07).
        if self.lock().store.as_ref().is_some_and(|store| store.view().is_ok()
            && store.earlier_children().iter().any(|(slot, _)| !slot.agent.claude_port()))
        {
            self.spawn_settler(|owner| owner.settle_previous(false));
        }
        self
    }

    /// Settles an earlier boot's children on a thread of its own, unless one already does. The mark is
    /// let go however the thread ends, a panic too (review SA2-05).
    pub(super) fn settle_in_background(&self) {
        self.spawn_settler(Self::settle_earlier_children);
    }

    fn spawn_settler(&self, settle: fn(&Self)) {
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Settled(Coordinator);
        impl Drop for Settled {
            fn drop(&mut self) {
                let settling: &AtomicBool = &self.0 .0.settling;
                settling.store(false, Ordering::Release);
            }
        }
        if self.0.settling.swap(true, Ordering::AcqRel) {
            return;
        }
        let settling = self.clone();
        let started = std::thread::Builder::new().name("agent-wire-settle".into()).spawn(move || {
            let settled = Settled(settling);
            settle(&settled.0);
        });
        if started.is_err() {
            self.0.settling.store(false, Ordering::Release);
        }
    }

    #[cfg(test)]
    pub(super) fn settling(&self) -> bool {
        self.0.settling.load(std::sync::atomic::Ordering::Acquire)
    }

    /// A test boot's coordinator, with `processes` for the children of Gemini, Grok and Claude.
    #[cfg(test)]
    fn build(trial: &Trial, processes: Arc<dyn tree_stop::Processes>) -> Option<Self> {
        let generation = trial.generation()?;
        let store = trial.runtime().and_then(|path| store::Store::open_with(path, &*processes).ok());
        Some(Self::assemble(generation, store, processes, Gate::of(trial)))
    }

    fn assemble(generation: Uuid, store: Option<store::Store>, processes: Arc<dyn tree_stop::Processes>, gate: Gate) -> Self {
        let mut direct = direct::Direct::default();
        if let Some(store) = &store { direct.restore_unsaved(store); }
        Self(Arc::new(Runtime {
            generation,
            state: Mutex::new(Inner {
                placements: Placements::default(),
                store,
                close: None,
                worker: None,
                lifecycle: None,
                switching: None,
                draft_flush: None,
                direct,
                placed: false,
                failed_codex: None,
                processes,
                stopping: Default::default(),
                reservations: Default::default(),
                gate,
                screen: None,
                cancel_wait: CANCEL_WAIT,
                silence_wait: SILENCE_WAIT,
                replay_quiet: REPLAY_QUIET,
                replay_cap: REPLAY_CAP,
                unstopped: Vec::new(),
            }),
            settling: std::sync::atomic::AtomicBool::new(false),
            stopped: std::sync::Condvar::new(),
        }))
    }

    /// An explicit restart checks every previous writer, including Claude.
    pub(super) fn settle_earlier_children(&self) {
        self.settle_previous(true);
    }

    fn settle_previous(&self, include_claude: bool) {
        let earlier = self.lock().store.as_ref().map(store::Store::earlier_children).unwrap_or_default();
        for (slot, child) in earlier {
            // A previous Claude process is checked on an explicit continue or a scoped stop.
            if include_claude || !slot.agent.claude_port() {
                let _ = self.stop_earlier_child(slot, child.operation);
            }
        }
    }

    /// Stop an earlier boot's child of Gemini, Grok or Claude by its record (`tree_stop`), and drop the
    /// record. The settling thread and a reservation (a switch, the update) both come here, and one
    /// party at a time stops a slot (review SA2-04): one that comes while another stops it waits for that
    /// stop and reads the ledger again, without sending anything. A record gone, or naming another
    /// operation, is a stopped child; one that stays is not shown to have stopped.
    fn stop_earlier_child(&self, slot: slots::ChildSlot, operation: Uuid) -> Result<(), &'static str> {
        let mut state = self.lock();
        let deadline = std::time::Instant::now() + earlier_stop_wait(&*state.processes);
        let mut waited = false;
        while state.stopping.contains(&slot) {
            waited = true;
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                return Err(stop_unconfirmed(slot.agent));
            }
            state = self.0.stopped.wait_timeout(state, left).unwrap_or_else(|error| error.into_inner()).0;
        }
        let child = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?
            .children.get(&slot).filter(|child| child.operation == operation).cloned();
        let Some(child) = child else { return Ok(()); };
        if waited {
            return Err(stop_unconfirmed(slot.agent));
        }
        // Being started when that boot ended: there is no pid to check.
        let store::Phase::Observed { pid, birth } = child.phase else { return Err(stop_unconfirmed(slot.agent)); };
        state.stopping.insert(slot);
        let processes = state.processes.clone();
        drop(state);
        let _owner = StoppingSlot { coordinator: self, slot };
        if tree_stop::stop_recorded(&*processes, pid, birth, processes.wait()) == tree_stop::TreeStop::Unconfirmed {
            return Err(stop_unconfirmed(slot.agent));
        }
        self.forget_child(slot, operation)
    }

    fn codex_stop_failed(&self, generation: Option<Uuid>) -> bool {
        let state = self.lock();
        state.failed_codex.is_some_and(|id| generation.is_none_or(|requested| requested == id))
    }

    fn implicit_exit_needs_worker(&self) -> bool {
        let state = self.lock();
        state.failed_codex.is_some() || state.recovery_pending()
            || !state.direct.claude_writers().is_empty()
            || state.stopping.iter().any(|slot| slot.agent.claude_port())
            || state.store.as_ref().is_some_and(|store| store.has_current_claude())
    }

    /// Switch, update and restart may join a user's stop, but must never
    /// start a new stop of a previous boot's Codex on their own.
    fn wait_for_codex_stop(&self) {
        let mut state = self.lock();
        while state.stopping.contains(&slots::ChildSlot::CODEX) {
            state = self.0.stopped.wait(state).unwrap_or_else(|error| error.into_inner());
        }
    }

    /// Recheck a previous boot's Codex only for an explicit operation. Unlike
    /// the other ports the startup thread never signals this slot.
    fn recheck_earlier_codex(&self) -> Result<(), &'static str> {
        use slots::ChildSlot;
        use tree_stop::{Birth, TreeStop};
        let slot = ChildSlot::CODEX;
        let mut state = self.lock();
        let mut waited = false;
        while state.stopping.contains(&slot) {
            waited = true;
            state = self.0.stopped.wait(state).unwrap_or_else(|error| error.into_inner());
        }
        let Some(store) = state.store.as_ref().filter(|s| s.child_from_earlier_boot()) else { return Ok(()); };
        let Some(child) = store.codex_stop_record()?.cloned() else { return Ok(()); };
        let generation = child.generation;
        if waited { return Err(CODEX_STOP_FAILED); }
        if state.lifecycle.is_some() || state.close.is_some() { return Err(state.busy()); }
        let store::Phase::Observed { pid, birth } = child.phase else {
            state.failed_codex = Some(generation);
            return Err("trial_recovery_held_start");
        };
        state.stopping.insert(slot);
        let processes = state.processes.clone();
        state.failed_codex = None;
        state.notify_codex(generation, &child.targets, "stopping");
        drop(state);
        let _owner = StoppingSlot { coordinator: self, slot };
        let grace = processes.wait().min(std::time::Duration::from_secs(5));
        let deadline = std::time::Instant::now() + grace;
        let checked = loop {
            match processes.birth(pid) {
                Birth::Gone => break Ok(()),
                Birth::At(now) if now != birth => break Ok(()),
                Birth::Unreadable => break Err("trial_recovery_held_start"),
                Birth::At(_) => {}
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() {
                // stop_recorded checks the birth again immediately before each signal.
                break match tree_stop::stop_recorded(&*processes, pid, birth, processes.wait()) {
                    TreeStop::Gone | TreeStop::Stopped => Ok(()),
                    TreeStop::Unconfirmed => Err(CODEX_STOP_FAILED),
                };
            }
            std::thread::sleep(left.min(std::time::Duration::from_millis(50)));
        };
        let mut state = self.lock();
        let result = checked.and_then(|()| {
            state.store.as_mut().ok_or("trial_store_unavailable")?.clear_stopped_codex(&child)
        });
        if result.is_err() { state.failed_codex = Some(generation); }
        else { state.direct.mark_previous_stopped(generation, &child.targets); }
        state.notify_codex(generation, &child.targets, if result.is_ok() { "stopped" } else { "failed" });
        result
    }

    async fn await_codex_recovery(&self, app: &AppHandle) -> Result<(), &'static str> {
        {
            let mut state = self.lock();
            if !state.recovery_pending() { return Ok(()); }
            state.screen.get_or_insert_with(|| Arc::new(app.clone()));
        }
        let coordinator = self.clone();
        tokio::task::spawn_blocking(move || {
            coordinator.finish_failed_connection(None, true)?;
            coordinator.recheck_earlier_codex()
        }).await.map_err(|_| CODEX_STOP_FAILED)?
    }

    /// Drop the slot's record if it is still the same child.
    fn forget_child(&self, slot: slots::ChildSlot, operation: Uuid) -> Result<(), &'static str> {
        let mut state = self.lock();
        let exiting = state.lifecycle.is_some() && state.switching.is_none();
        let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
        let forgotten = if exiting {
            store.record_stopped(slot, operation)
        } else {
            store.edit(|data| {
                if data.children.get(&slot).is_some_and(|child| child.operation == operation) {
                    data.children.remove(&slot);
                }
                Ok(())
            })
        };
        if forgotten.is_ok() {
            state.unstopped.retain(|(held, held_operation, _)| !(*held == slot && *held_operation == operation));
        }
        forgotten
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.state.lock().unwrap_or_else(|error| error.into_inner())
    }
}

/// How long a party waits for another's stop of the same slot: two waits of `tree_stop` (after TERM and
/// after KILL) and room for the signals themselves (review SA2-04).
fn earlier_stop_wait(processes: &dyn tree_stop::Processes) -> std::time::Duration {
    processes.wait() * 2 + std::time::Duration::from_secs(10)
}

/// The stop of one slot in progress: let go when the stop ends, however it ends (review SA2-04).
struct StoppingSlot<'a> {
    coordinator: &'a Coordinator,
    slot: slots::ChildSlot,
}

impl Drop for StoppingSlot<'_> {
    fn drop(&mut self) {
        self.coordinator.lock().stopping.remove(&self.slot);
        self.coordinator.0.stopped.notify_all();
    }
}

impl Coordinator {
    pub(crate) fn serialize_placement(&self) -> PlacementGuard<'_> {
        PlacementGuard(self.lock())
    }

    /// The refusal for a recorded child of any agent (the first by name), if there is one.
    fn recorded_child_refusal(&self) -> Option<&'static str> {
        self.lock().store.as_ref().and_then(|store| store.view().ok())
            .and_then(|data| data.children.keys().next().map(|slot| stop_unconfirmed(slot.agent)))
    }

    pub(crate) fn generation(&self) -> Uuid { self.0.generation }

    /// The first layout this boot hands to a window. Every way out of mycmux keeps the conversations in
    /// their panes, but a pane without a tab to save is not in it.
    pub(crate) fn open_layout<'a>(&self, panes: impl Iterator<Item = (&'a str, &'a str)>) {
        let mut state = self.lock();
        if std::mem::replace(&mut state.placed, true) { return; }
        let opens: std::collections::BTreeSet<_> = panes.collect();
        if let Some(store) = state.store.as_mut() {
            let _ = store.close_unplaced(|place| opens.contains(&(place.workspace_id.as_str(), place.pane_id.as_str())));
        }
    }

    pub(crate) fn recipient_is_current(&self, label: &str, placement: PlacementRef) -> bool {
        placement.generation == self.0.generation && self.lock().placements.current(label, placement)
    }

    /// Why a terminal cannot be closed now: a reservation (naming the agent whose account switches)
    /// or a close of the trial's tabs (review F-04).
    fn closing(&self) -> Option<&'static str> {
        let state = self.lock();
        if state.lifecycle.is_some() {
            Some(state.busy())
        } else {
            state.close.is_some().then_some("trial_lifecycle_busy")
        }
    }

    fn advance(&self, app: &AppHandle, id: Uuid) -> Result<Phase, &'static str> {
        let mut state = self.lock();
        if state.worker != Some(id) {
            return Err("trial_close_changed");
        }
        let Inner { placements, store, close, worker, direct, .. } = &mut *state;
        let close = close.as_mut().ok_or("trial_close_changed")?;
        let store = store.as_mut().ok_or("trial_store_unavailable")?;
        // The worker has already stopped Claude. Any remaining current Claude record holds the close.
        close.check_implicit_exit_with(
            self::close::window_would_exit(app, close.window()), store, &|slot| direct.acp_preparing(slot),
        )?;
        close.set_quits(self::close::window_quits(app, close.window()));
        let phase = close.advance(
            |row| native_close::stop_terminal(app, &row.tab.session_id, row.epoch, row.result),
            placements, store,
        );
        if !matches!(&phase, Ok(Phase::Running | Phase::Waiting)) {
            *worker = None;
            state.prune_history();
        }
        phase
    }

    fn hold_close_unconfirmed(&self, id: Uuid) {
        let mut state = self.lock();
        if let Some(close) = state.close.as_mut().filter(|close| close.operation() == id) {
            close.hold_unconfirmed();
        }
    }

    fn end_worker(&self, id: Uuid) {
        let mut state = self.lock();
        if state.worker == Some(id) {
            state.worker = None;
            self.0.stopped.notify_all();
        }
    }

    pub(crate) fn verify_destroy<T>(
        &self,
        label: &str,
        app: &AppHandle,
        app_state: &AppState,
        entries: Vec<serde_json::Value>,
        commit: impl FnOnce() -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let mut state = self.lock();
        let Inner { placements, store, close, direct, .. } = &mut *state;
        let close = close.as_mut().filter(|close| close.may_destroy(label, placements, app_state))
            .ok_or("trial_window_close_unconfirmed")?;
        close.check_held(self::close::visible_peer_remains(app, label))?;
        let store = store.as_mut().ok_or("trial_store_unavailable")?;
        close.check_implicit_exit_with(self::close::window_would_exit(app, label), store,
            &|slot| direct.acp_preparing(slot))?;
        let quits = self::close::window_quits(app, label);
        // Publish, adoption and closure all use the same order before touching
        // the old registry. Drop this lock before the native destroy callback.
        let committed = commit()?;
        close.stage_window_destroy(quits, entries);
        Ok(committed)
    }

    pub(crate) fn finish_window_destroy(&self, label: &str, destroyed: bool) -> Option<Vec<serde_json::Value>> {
        let mut state = self.lock();
        let Inner { store, close, .. } = &mut *state;
        let plan = close.as_mut().filter(|plan| plan.window() == label && plan.destroyed() && plan.destroy_pending())?;
        let entries = plan.finish_window_destroy(store.as_mut()?, destroyed);
        *close = None;
        Some(entries)
    }
}

pub(crate) enum WireMovePhase { Committed, Received, RolledBack }

pub(crate) struct PlacementGuard<'a>(std::sync::MutexGuard<'a, Inner>);

impl PlacementGuard<'_> {
    pub(crate) fn begin_move(
        &mut self, id: &str, source: &str, destination: &str, workspaces: Vec<String>,
    ) -> Result<(), &'static str> {
        if self.0.lifecycle.is_some() || self.0.close.is_some() {
            return Err(self.0.busy());
        }
        self.0.placements.begin_move(id, source, destination, workspaces);
        self.0.prune_history();
        Ok(())
    }

    pub(crate) fn advance_move(&mut self, id: &str, phase: WireMovePhase) {
        self.0.placements.advance_move(id, phase);
        self.0.prune_history();
    }

    pub(crate) fn destroyed(&mut self, label: &str) {
        self.invalidate(label);
        self.0.placements.destroyed(label);
    }

    pub(crate) fn reference(
        &self, label: &str, publisher: &str, document: u64, generation: Uuid,
    ) -> Option<PlacementRef> {
        self.0.placements.reference(label, publisher, document, generation)
    }

    pub(crate) fn can_accept(&self, fragment: &WindowFragment, layout: &WindowFragment) -> bool {
        self.0.placements.can_accept(fragment, layout)
    }

    pub(crate) fn accept(&mut self, fragment: &WindowFragment, publisher: &str, document: u64) {
        self.0.placements.accept(fragment, publisher, document);
        self.0.prune_history();
    }

    pub(crate) fn invalidate(&mut self, label: &str) {
        self.0.placements.invalidate(label);
        self.0.prune_history();
        if self.0.close.as_ref().is_some_and(|close| close.window() == label && close.may_cancel()) {
            let Inner { store, close, .. } = &mut *self.0;
            if let (Some(store), Some(plan)) = (store, close.as_ref()) {
                let _ = plan.remove_record(store, true);
            }
            *close = None;
        }
    }

    pub(crate) fn transfer(&mut self, source: &str, destination: &str, ids: Vec<String>) {
        self.0.placements.transfer(source, destination, &ids);
        self.0.prune_history();
    }
}

pub(super) const CODEX_STOP_FAILED: &str = "trial_connection_stop_failed";
pub(super) const STOP_UNCONFIRMED: &str = "trial_conversation_stop_unconfirmed";

/// The refusal when a child of `agent` could not be shown to have stopped. Codex keeps the code
/// it had before the other agents (DESIGN-C3 §3.2, the table's `lifecycle.rs:152`).
fn stop_unconfirmed(agent: AgentKind) -> &'static str {
    match agent {
        AgentKind::Codex => STOP_UNCONFIRMED,
        AgentKind::Gemini => "trial_conversation_stop_unconfirmed_gemini",
        AgentKind::Grok => "trial_conversation_stop_unconfirmed_grok",
        AgentKind::Claude => "trial_conversation_stop_unconfirmed_claude",
        AgentKind::ClaudeCodex => "trial_conversation_stop_unconfirmed_claude-codex",
    }
}

/// The agent a stop refusal names, if `code` is one.
fn stop_unconfirmed_agent(code: &str) -> Option<AgentKind> {
    AgentKind::ALL.into_iter().find(|agent| code == stop_unconfirmed(*agent))
}

/// A stop of this boot's child that waits only for what runs in the agent's conversations: a turn, a
/// request waiting for the person's answer, a conversation being opened (review SA2-07). It ends by
/// itself, so the automatic switch tries again instead of turning itself off.
fn stop_waiting(agent: AgentKind) -> &'static str {
    match agent {
        AgentKind::Codex => "trial_conversation_stop_waiting_codex",
        AgentKind::Gemini => "trial_conversation_stop_waiting_gemini",
        AgentKind::Grok => "trial_conversation_stop_waiting_grok",
        AgentKind::Claude => "trial_conversation_stop_waiting_claude",
        AgentKind::ClaudeCodex => "trial_conversation_stop_waiting_claude-codex",
    }
}

/// The agent a waiting stop names, if `code` is one.
fn stop_waiting_agent(code: &str) -> Option<AgentKind> {
    AgentKind::ALL.into_iter().find(|agent| code == stop_waiting(*agent))
}

pub(crate) struct Lifecycle {
    coordinator: Coordinator,
    id: Uuid,
    /// The agent whose children the reservation covers (an account switch); none covers every
    /// agent (quit, update, restart). DESIGN-C3 §3.1.
    agent: Option<AgentKind>,
    previous_switch_uncertainty: Option<bool>,
}

/// What an account switch did, by the switcher's result.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum SwitchOutcome {
    /// Refused or rolled back before the agent's sign-in changed.
    Unchanged,
    Changed,
    /// It may or may not have changed.
    Unknown,
}

impl SwitchOutcome {
    /// The shared account API's results (Codex, Claude and Grok), by the agent that switched: each
    /// agent keeps its own table (DESIGN-C3 §3.1, review F-02). Every code listed is returned before
    /// `cli_accounts::switch_account_locked` writes the agent's sign-in (`restore`); the API's wrapped
    /// form (`cli_account.api.core_error:`) counts the same. Anything else may have changed it.
    fn of_cli_account<T>(agent: AgentKind, result: &Result<T, String>) -> Self {
        use crate::cli_accounts::{
            ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_CLAUDE_IDENTITY_INVALID,
            ERR_CLAUDE_IDENTITY_UNREADABLE, ERR_CODEX_CONFIG_UNREADABLE,
            ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED, ERR_CODEX_IDENTITY_INVALID,
            ERR_CODEX_IDENTITY_UNREADABLE, ERR_GROK_AUTH_LOCK_TIMEOUT,
            ERR_GROK_IDENTITY_INVALID, ERR_GROK_IDENTITY_UNREADABLE, ERR_LIVE_LOGIN_UNAVAILABLE,
            ERR_NEEDS_RELOGIN, ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED, ERR_SNAPSHOT_FOREIGN,
            ERR_SNAPSHOT_INVALID, ERR_SNAPSHOT_PROVIDER_MISMATCH, ERR_SNAPSHOT_UNAVAILABLE,
        };
        // Grok's auth lock fails this way only on Windows (`cli_accounts/mod.rs` defines it there and in
        // tests), so the other builds neither import nor list it.
        #[cfg(any(windows, test))]
        use crate::cli_accounts::ERR_GROK_AUTH_LOCK_UNAVAILABLE;
        /// Refused before any write, for every agent of the shared API.
        const SHARED: &[&str] = &[
            ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_LIVE_LOGIN_UNAVAILABLE, ERR_NEEDS_RELOGIN,
            ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED, ERR_SNAPSHOT_FOREIGN, ERR_SNAPSHOT_INVALID,
            ERR_SNAPSHOT_PROVIDER_MISMATCH, ERR_SNAPSHOT_UNAVAILABLE, crate::cli_accounts::api::ALREADY_ACTIVE,
        ];
        /// Codex: the credential store check and the capture of the current sign-in.
        const CODEX: &[&str] = &[
            ERR_CODEX_CONFIG_UNREADABLE, ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED, ERR_CODEX_IDENTITY_INVALID,
            ERR_CODEX_IDENTITY_UNREADABLE,
        ];
        /// Claude: the capture of the current sign-in.
        const CLAUDE: &[&str] = &[ERR_CLAUDE_IDENTITY_INVALID, ERR_CLAUDE_IDENTITY_UNREADABLE];
        /// Grok: its auth lock (taken first, and checked again just before the write) and the capture.
        const GROK: &[&str] = &[
            ERR_GROK_AUTH_LOCK_TIMEOUT,
            #[cfg(any(windows, test))]
            ERR_GROK_AUTH_LOCK_UNAVAILABLE,
            ERR_GROK_IDENTITY_INVALID, ERR_GROK_IDENTITY_UNREADABLE,
        ];
        let own: &[&str] = match agent {
            AgentKind::Codex => CODEX,
            AgentKind::Claude => CLAUDE,
            AgentKind::Grok => GROK,
            AgentKind::Gemini | AgentKind::ClaudeCodex => &[],
        };
        match result {
            Ok(_) => Self::Changed,
            Err(error) => {
                let code = error.strip_prefix("cli_account.api.core_error:").unwrap_or(error);
                if SHARED.contains(&code) || own.contains(&code) { Self::Unchanged } else { Self::Unknown }
            }
        }
    }

    /// Gemini's switch (`cli_accounts::gemini::switch`) has its own errors. Everything it refuses
    /// before writing agy's credential, and a write it put back, left the sign-in as it was; an
    /// empty backup folder means the account was already signed in. A failed restore, or anything
    /// not listed, may have changed it.
    pub(crate) fn of_gemini(result: &Result<crate::cli_accounts::gemini::GeminiSwitchResult, String>) -> Self {
        use crate::cli_accounts::gemini::{
            ERR_GEMINI_CREDENTIAL_UNREADABLE, ERR_GEMINI_IDENTITY_INVALID, ERR_GEMINI_SWITCH_ROLLED_BACK,
            ERR_GEMINI_UNSUPPORTED,
        };
        use crate::cli_accounts::{
            ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED,
            ERR_SNAPSHOT_INVALID, ERR_SNAPSHOT_UNAVAILABLE,
        };
        match result {
            Ok(switched) if switched.backup_dir.is_empty() => Self::Unchanged,
            Ok(_) => Self::Changed,
            Err(error) if matches!(error.as_str(),
                ERR_ACCOUNTS_UNAVAILABLE | ERR_PROFILE_NOT_FOUND | ERR_SNAPSHOT_INVALID | ERR_SNAPSHOT_UNAVAILABLE
                    | ERR_GEMINI_IDENTITY_INVALID | ERR_GEMINI_CREDENTIAL_UNREADABLE | ERR_GEMINI_UNSUPPORTED
                    | ERR_REGISTRY_SAVE_FAILED | ERR_BACKUP_FAILED | ERR_GEMINI_SWITCH_ROLLED_BACK
            ) => Self::Unchanged,
            Err(_) => Self::Unknown,
        }
    }
}

impl Lifecycle {
    /// Every agent's children (quit, update, restart).
    fn acquire(coordinator: &Coordinator) -> Result<Self, String> {
        Self::acquire_for(coordinator, None)
    }

    fn acquire_for(coordinator: &Coordinator, agent: Option<AgentKind>) -> Result<Self, String> {
        Self::acquire_for_with(coordinator, agent, shared_stop::EarlierChildren::Stop)
    }

    /// The process plugin dispatches restart off the window thread. It can join a Codex
    /// stop already in progress (review SA-04). While one of Gemini, Grok or
    /// Claude is still recorded, the restart holds at once with its agent's name and the settling
    /// thread tries again; a later press goes ahead once it is gone. The update and the switches stop
    /// it themselves, off the async threads.
    ///
    /// Never settle earlier children from an unverified ledger. A slot already being
    /// stopped holds too. A verified handle from this boot can still be stopped.
    fn acquire_for_restart(coordinator: &Coordinator) -> Result<Self, String> {
        coordinator.wait_for_codex_stop();
        coordinator.finish_failed_connection(None, false).map_err(|_| STOP_UNCONFIRMED)?;
        let left = {
            let state = coordinator.lock_after_claude_stop()?;
            if state.store.is_some() { state.exit_records()?; }
            state.stopping.iter().next().map(|slot| slot.agent).or_else(|| state.store.as_ref()
                .and_then(|store| store.earlier_children().first().map(|(slot, _)| slot.agent)))
        };
        if let Some(agent) = left {
            coordinator.settle_in_background();
            return Err(stop_unconfirmed(agent).into());
        }
        Self::acquire(coordinator)
    }

    /// The shared Codex app-server this boot started is stopped through its own handle; a Codex
    /// child an earlier boot recorded keeps the hold. An earlier boot's child of Gemini, Grok or
    /// Claude is stopped by its record, or left with `EarlierChildren::Leave`. This boot's
    /// ACP and Claude writers must each acknowledge a stop through their own connection.
    fn acquire_for_with(
        coordinator: &Coordinator, agent: Option<AgentKind>, earlier: shared_stop::EarlierChildren,
    ) -> Result<Self, String> {
        let codex = agent.map_or(true, |agent| agent == AgentKind::Codex);
        if codex {
            coordinator.wait_for_codex_stop();
            coordinator.finish_failed_connection(None, false).map_err(|_| STOP_UNCONFIRMED)?;
            native_stop::reap_broken(coordinator, false);
        }
        // C3a step 6: a broken child of Gemini or Grok is stopped whichever agent asks, the way Codex's is above. The restart
        // path (a window's thread) comes here too, and a stop waits at most `wait() * 2 + 10` seconds (`stop_acp_slot`).
        coordinator.reap_broken_acp();
        match codex.then(|| native_stop::NativeStop::owned(coordinator)).flatten() {
            Some(mut source) => Self::acquire_scoped(coordinator, agent, earlier, Some(&mut source), shared_stop::CONFIRMATION_WINDOW),
            None => Self::acquire_scoped(coordinator, agent, earlier, None, shared_stop::CONFIRMATION_WINDOW),
        }
    }

    /// A quit explicitly rechecks the earlier Codex. Earlier children of the
    /// other agents keep their records for the next start (DESIGN-C3 §3.2).
    ///
    /// With no child of this boot, an unreadable ledger can stay as it is. A current child
    /// still requires its own verified stop before the draft question can allow quitting.
    fn acquire_for_quit(coordinator: &Coordinator) -> Result<Self, String> {
        if coordinator.codex_stop_failed(None) && coordinator.lock().store.as_ref().is_some_and(|s| s.view().is_err()) {
            return Err(CODEX_STOP_FAILED.into());
        }
        coordinator.finish_failed_connection(None, false)?;
        let earlier_codex = {
            let state = coordinator.lock_after_claude_stop()?;
            let earlier = state.store.as_ref().filter(|s| s.view().is_ok() && s.child_from_earlier_boot());
            // A Codex prompt cannot authorize leaving another agent's current
            // child behind. Keep that refusal before touching the old child.
            if let Some(store) = earlier {
                for slot in store.view()?.children.keys().filter(|slot| !store.slot_from_earlier_boot(**slot)) {
                    if !slot.agent.claude_port() && !state.direct.acp.contains_key(slot) {
                        return Err(stop_unconfirmed(slot.agent).into());
                    }
                }
                shared_stop::ClaudeStops::capture(&state)?;
            }
            earlier.is_some()
        };
        if earlier_codex {
            coordinator.recheck_earlier_codex().map_err(|reason| match reason {
                "trial_recovery_held_start" => CODEX_STOP_FAILED,
                _ if coordinator.codex_stop_failed(None) => CODEX_STOP_FAILED,
                other => other,
            })?;
        }
        {
            let mut state = coordinator.lock();
            let leaves = state.store.as_ref().is_some_and(|store| store.only_earlier_children()
                || store.view().is_err() && store.no_child_of_this_boot());
            if leaves && state.direct.claude_writers().is_empty() {
                if state.lifecycle.is_some() || state.close.is_some() {
                    return Err(state.busy().into());
                }
                let id = Uuid::new_v4();
                state.lifecycle = Some(id);
                return Ok(Self { coordinator: coordinator.clone(), id, agent: None, previous_switch_uncertainty: None });
            }
        }
        Self::acquire_for_with(coordinator, None, shared_stop::EarlierChildren::Leave)
    }

    /// Before an account switch: the agent's account is marked unknown until the switch
    /// finishes. If mycmux ends before that, the next start treats the switch as done
    /// (DESIGN-C3 §3.1, R3-009); Codex keeps the mark until its account check.
    fn record_switch_intent(&mut self) -> Result<(), &'static str> {
        let agent = self.agent.ok_or("trial_lifecycle_busy")?;
        let mut state = self.coordinator.lock();
        if state.lifecycle != Some(self.id) { return Err("trial_lifecycle_busy"); }
        let previous = state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            let account = data.accounts.get_mut(agent);
            let previous = account.switch_uncertain;
            account.switch_uncertain = true;
            Ok(previous)
        })?;
        self.previous_switch_uncertainty = Some(previous);
        if agent == AgentKind::Codex { state.direct.invalidate_history(); }
        Ok(())
    }

    /// `account_changed` is told the agent's name (`codex`, `gemini`, `grok`, `claude`): the screen
    /// retires only that agent's live subscriptions and usage, keeping the tabs.
    pub(crate) fn finish_switch<T>(
        &self, result: Result<T, String>, account_changed: impl FnOnce(&'static str),
    ) -> Result<T, String> {
        let Some(agent) = self.agent else { return result; };
        let outcome = SwitchOutcome::of_cli_account(agent, &result);
        self.finish_switch_as(result, outcome, account_changed)
    }

    pub(crate) fn finish_switch_as<T>(
        &self, result: Result<T, String>, outcome: SwitchOutcome, account_changed: impl FnOnce(&'static str),
    ) -> Result<T, String> {
        let Some(agent) = self.agent else { return result; };
        if outcome == SwitchOutcome::Unchanged {
            if let Some(previous) = self.previous_switch_uncertainty {
                if let Some(store) = self.coordinator.lock().store.as_mut() {
                    let _ = store.edit(|data| { data.accounts.get_mut(agent).switch_uncertain = previous; Ok(()) });
                }
            }
            return result;
        }

        let recorded = self.record_switch(agent, outcome == SwitchOutcome::Unknown);
        account_changed(agent.name());
        // The switcher's result says what happened to the account (review F-06). A record that
        // could not be saved leaves the store refusing further use, and the mark saved before the
        // switch has the next start finish it (`record_switch_intent`, R3-009).
        if let Err(error) = recorded {
            crate::diag::log(&format!("[agent_wire] the switch of {} was not recorded error={error}", agent.name()));
        }
        result
    }

    /// Invalidate old login checks and usage. The generation is independent
    /// of the saved sessions, their drafts and their placement in the window.
    fn record_switch(&self, agent: AgentKind, uncertain: bool) -> Result<(), &'static str> {
        let mut state = self.coordinator.lock();
        if agent == AgentKind::Codex { state.direct.invalidate_history(); }
        state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            *data.accounts.get_mut(agent) = store::AccountState {
                account: Uuid::new_v4(), verified: false, switch_uncertain: uncertain && agent == AgentKind::Codex,
            };
            Ok(())
        })
    }
}

impl Drop for Lifecycle {
    fn drop(&mut self) {
        let mut state = self.coordinator.lock();
        if state.lifecycle == Some(self.id) {
            state.draft_flush = None;
            state.lifecycle = None;
            state.switching = None;
            self.coordinator.0.stopped.notify_all();
        }
    }
}

fn reserve_lifecycle(app: &AppHandle) -> Result<Option<Lifecycle>, String> {
    let Some(state) = app.try_state::<AppState>() else { return Ok(None); };
    state.window_registry.agent_wire().map(Lifecycle::acquire).transpose()
}

/// The reservation around switching the account of Codex, Claude or Grok (DESIGN-C3 §3.1). It
/// covers only that agent's conversations and children.
pub(crate) async fn reserve_account_switch(
    app: &AppHandle, provider: crate::cli_accounts::CliProvider,
) -> Result<Option<account_switch::AccountSwitch>, String> {
    use crate::cli_accounts::CliProvider;
    let agent = match provider {
        CliProvider::Codex => AgentKind::Codex,
        CliProvider::Claude => AgentKind::Claude,
        CliProvider::Grok => AgentKind::Grok,
    };
    reserve_agent_switch(app, agent).await
}

/// The reservation around switching Gemini's (agy's) account.
pub(crate) async fn reserve_gemini_switch(app: &AppHandle) -> Result<Option<account_switch::AccountSwitch>, String> {
    reserve_agent_switch(app, AgentKind::Gemini).await
}

async fn reserve_agent_switch(
    app: &AppHandle, agent: AgentKind,
) -> Result<Option<account_switch::AccountSwitch>, String> {
    let Some(state) = app.try_state::<AppState>() else { return Ok(None); };
    let Some(coordinator) = state.window_registry.agent_wire().cloned() else { return Ok(None); };
    // Stopping an earlier boot's child of the agent can take seconds: not on an async thread (review SA-04).
    let lease = joined(tauri::async_runtime::spawn_blocking(move || Lifecycle::acquire_for(&coordinator, Some(agent))).await)?;
    account_switch::AccountSwitch::reserve(app, lease).await.map(Some)
}

/// The reservation's own result, or a failure of its task that is not another operation under way
/// (review SA2-05): the task could not be joined, so the person is told to try again.
fn joined<T, E>(result: Result<Result<T, String>, E>) -> Result<T, String> {
    result.map_err(|_| String::from("trial_lifecycle_failed"))?
}

pub(crate) fn reserve_native_quit(app: &AppHandle) -> Result<Option<Lifecycle>, String> {
    let Some(state) = app.try_state::<AppState>() else { return Ok(None); };
    state.window_registry.agent_wire().map(|wire| {
        {
            let mut state = wire.lock();
            if state.recovery_pending() {
                state.screen.get_or_insert_with(|| Arc::new(app.clone()));
            }
        }
        reserve_quit(wire)
    }).transpose()
}

/// The reservation for quitting the app: the menu, the last window and the exit command.
pub(super) fn reserve_quit(coordinator: &Coordinator) -> Result<Lifecycle, String> {
    Lifecycle::acquire_for_quit(coordinator)
}

/// DESIGN-C3 §3.3 (C3D-033): the conversation view's ports for `agent_adapters`; none on an OFF boot.
pub(crate) fn conversation_declaration(trial: &Trial) -> Vec<crate::agent_adapters::AdapterCapabilities> {
    // The ports besides Codex's: `enabled` is this boot's switch of the agent (C3a step 6).
    let switches = trial.agent_switches().unwrap_or_default();
    let acp = [
        crate::agent_adapters::AcpPort { agent: "gemini", enabled: switches.gemini, tested_version: acp_port::VERIFIED_GEMINI },
        crate::agent_adapters::AcpPort { agent: "grok", enabled: switches.grok, tested_version: acp_port::VERIFIED_GROK },
    ];
    let mut ports = crate::agent_adapters::conversation_capabilities(trial.generation().is_some(), codex_port::VERIFIED_VERSION, &acp);
    for (enabled, agent) in [(switches.claude, AgentKind::Claude), (switches.claude_codex, AgentKind::ClaudeCodex)] {
        if trial.generation().is_some() && enabled {
            let mut port = crate::agent_adapters::claude_conversation_capabilities(claude_wire::VERIFIED_VERSION);
            port.agent = agent.name().into();
            ports.push(port);
        }
    }
    ports
}

struct TrialDocumentScript(String);

impl tauri::plugin::Plugin<tauri::Wry> for TrialDocumentScript {
    fn name(&self) -> &'static str { "agent-wire-document" }
    fn initialization_script(&self) -> Option<String> { Some(self.0.clone()) }
}

/// What the boot knows of this machine for the entry list (C3a step 6), asked once when the script is made. On Windows the
/// CLIs are looked for the way a start looks for them (`acp_child::locate`; nothing is started). A Mac is not asked: the
/// login shell's PATH is read after this (`lib.rs` setup), so `search_path` would only see the narrow PATH of a GUI app, and
/// a start that finds no CLI says so itself (`trial_agent_missing_gemini`, `_grok`).
fn boot_facts() -> agents::BootFacts {
    let cli = cfg!(windows).then(|| agents::CliFound {
        gemini: acp_child::locate(acp_port::Agent::Gemini).is_ok(),
        grok: acp_child::locate(acp_port::Agent::Grok).is_ok(),
    });
    let claude_codex = if !cfg!(windows) {
        Some(agents::ClaudeCodexLack::WindowsOnly)
    } else {
        // Any other refusal (a test machine's) is left for the start to report.
        matches!(claude_child::locate(slots::AgentKind::ClaudeCodex), Err(claude_child::CODEX_MISSING))
            .then_some(agents::ClaudeCodexLack::NativeMissing)
    };
    agents::BootFacts { cli, blocks_real_gemini: crate::test_profile::blocks_real_gemini(), claude_codex }
}

/// The initialization script that tells the ON boot's own windows about the trial.
pub(super) fn trial_boot_script(trial: &Trial) -> Option<String> {
    trial_boot_script_with(trial, boot_facts)
}

/// `trial_boot_script` with the facts of the machine given by the caller (only an ON boot asks for them).
fn trial_boot_script_with(trial: &Trial, facts: impl FnOnce() -> agents::BootFacts) -> Option<String> {
    let generation = trial.generation()?;
    #[cfg(feature = "e2e")]
    let fixture = e2e_fixture::active().map(|fixture| {
        format!(", fixtureUpdateVersion: {:?}", fixture.available_version())
    }).unwrap_or_default();
    #[cfg(not(feature = "e2e"))]
    let fixture = "";
    // DESIGN-C3 §3.5: this boot's switches and the ports this build has, for the entry list.
    let agent_fields = agents::boot_fields(trial.agent_switches()?, facts());
    Some(format!(r#"
        (() => {{
            const boot = Object.freeze({{ runningEnabled: true, generation: "{generation}"{agent_fields}{fixture} }});
            // Tauri can publish its window metadata after this initialization script.
            // Read it synchronously with the first consumer, before choosing the UI.
            Object.defineProperty(window, "__MYCMUX_AGENT_WIRE_BOOT__", {{
                get() {{
                    const metadata = window.__TAURI_INTERNALS__?.metadata;
                    const label = metadata?.currentWindow?.label;
                    if (window !== window.top || label !== metadata?.currentWebview?.label) return;
                    if (label !== "main" && !/^mycmux-w[0-9]+$/.test(label ?? "")) return;
                    const local = window.location.hostname === "tauri.localhost"
                        || window.location.protocol === "tauri:" && window.location.hostname === "localhost"
                        || {debug} && window.location.origin === "http://localhost:1420";
                    return local ? boot : undefined;
                }}
            }});
        }})();
    "#, debug = cfg!(debug_assertions)))
}

pub(crate) fn advertise_trial(
    builder: tauri::Builder<tauri::Wry>, trial: &Trial,
) -> tauri::Builder<tauri::Wry> {
    let Some(script) = trial_boot_script(trial) else { return builder; };
    builder.plugin(TrialDocumentScript(script))
    .on_page_load(|view, payload| {
        use tauri::webview::PageLoadEvent;
        if !matches!(payload.event(), PageLoadEvent::Finished) || view.label() != view.window().label() {
            return;
        }
        let url = payload.url();
        let local = match (url.scheme(), url.host_str()) {
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")) => true,
            ("http", Some("localhost")) => cfg!(debug_assertions) && url.port() == Some(1420),
            _ => false,
        };
        if !local { return; }
        let Some(state) = view.try_state::<AppState>() else { return; };
        let Some(proof) = state.window_registry.issue_wire_document(view.label()) else { return; };
        let _ = view.eval(format!(r#"
            if (window.__MYCMUX_AGENT_WIRE_BOOT__ && !window.__MYCMUX_AGENT_WIRE_DOCUMENT__) {{
                Object.defineProperty(window, "__MYCMUX_AGENT_WIRE_DOCUMENT__", {{ value: "{proof}" }});
                window.dispatchEvent(new Event("mycmux-agent-wire-document"));
            }}
        "#));
    })
}

fn wire_decimal<S: Serializer>(value: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
    value.map(|number| number.to_string()).serialize(serializer)
}
