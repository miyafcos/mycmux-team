use super::{placement::Place, slots::{AgentKind, ChildSlot}, store::{ChildIntent, Phase}, Coordinator, Inner, Lifecycle, STOP_UNCONFIRMED};
use std::{collections::{BTreeMap, BTreeSet}, time::{Duration, Instant}};
use uuid::Uuid;

pub(super) const CONFIRMATION_WINDOW: Duration = Duration::from_secs(180);

/// What a reservation does with an earlier boot's child of Gemini, Grok or Claude.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum EarlierChildren {
    /// Stop it by its record; keep the hold if it does not stop (a switch, update, restart).
    Stop,
    /// Leave it and its record (quitting: DESIGN-C3 §3.2, R2-003).
    Leave,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Target {
    pub tab: Uuid,
    pub placement: Uuid,
    pub allocation: Uuid,
    pub thread: Uuid,
    pub place: Place,
    pub window: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Scope {
    pub child: ChildIntent,
    pub account: Uuid,
    pub windows: BTreeMap<String, Uuid>,
    pub targets: Vec<Target>,
}

impl Scope {
    fn capture(state: &Inner) -> Option<Self> {
        let data = state.store.as_ref()?.last_known();
        let child = data.codex_child()?;
        if child.operation.is_nil() || child.generation.is_nil()
            || !matches!(child.phase, Phase::Observed { pid, birth } if pid != 0 && birth != 0)
            || child.targets.iter().collect::<BTreeSet<_>>().len() != child.targets.len()
        {
            return None;
        }
        let windows = state.placements.stop_window_revisions()?;
        let targets = child.targets.iter().map(|id| {
            let entry = data.conversations.get(id)?;
            // The shared Codex child serves only Codex conversations of Codex's generation.
            if entry.tab != *id || entry.archived || entry.agent != AgentKind::Codex
                || entry.account != data.accounts.codex.account
            {
                return None;
            }
            let window = state.placements.stop_window(&entry.place)?;
            Some(Target {
                tab: *id, placement: *windows.get(window)?, allocation: entry.allocation,
                thread: entry.thread()?, place: entry.place.clone(), window: window.into(),
            })
        }).collect::<Option<Vec<_>>>()?;
        Some(Self { child: child.clone(), account: data.accounts.codex.account, windows, targets })
    }
}

/// Issued by the component that owns the verified group, after its stop has been observed.
pub(super) struct StoppedGroup(pub Scope);

pub(super) trait Source {
    fn confirm(&mut self, scope: &Scope) -> bool;
    /// Send the stop request while placement and writer changes are excluded.
    /// The wait for the group to finish belongs in `wait_for_stop`.
    fn request_stop(&mut self, scope: &Scope) -> Result<(), &'static str>;
    fn wait_for_stop(&mut self, scope: &Scope) -> Result<StoppedGroup, &'static str>;
}

impl Inner {
    /// A failed save cannot invalidate handles already owned here. It can never
    /// authorize a stop by PID alone, a new writer, or an account switch.
    pub(super) fn exit_records(&self) -> Result<&super::store::Data, &'static str> {
        let store = self.store.as_ref().ok_or("trial_store_unavailable")?;
        match store.view() {
            Ok(data) => Ok(data),
            Err(error) => {
                let data = store.last_known();
                if !store.pending_verification() || !data.children.iter().all(|(&slot, child)| {
                    if store.slot_from_earlier_boot(slot) { return false; }
                    if slot == ChildSlot::CODEX {
                        matches!(child.phase, Phase::Observed { pid, .. } if self.direct.holds_child(child.generation, pid))
                    } else if slot.agent.claude_port() {
                        self.direct.holds_claude(slot, child.operation, child.generation)
                    } else {
                        self.direct.acp.get(&slot).is_some_and(|owner| owner.generation == child.generation
                            && owner.operation == child.operation)
                    }
                }) {
                    return Err(error);
                }
                Ok(data)
            }
        }
    }
}

impl Coordinator {
    // A disconnect or a dropped handshake can already own this stop. Wait on
    // the same condition as the recorded stop, without sending a second signal.
    pub(super) fn lock_after_claude_stop(&self) -> Result<std::sync::MutexGuard<'_, Inner>, &'static str> {
        self.forget_ended_claude();
        let mut state = self.lock();
        let deadline = Instant::now() + super::earlier_stop_wait(&*state.processes);
        loop {
            let pending = state.stopping.iter().copied().find(|slot| slot.agent.claude_port()
                && !state.store.as_ref().is_some_and(|store| store.slot_from_earlier_boot(*slot)));
            let Some(slot) = pending else { return Ok(state) };
            while state.stopping.contains(&slot) {
                let left = deadline.saturating_duration_since(Instant::now());
                if left.is_zero() { return Err(super::stop_unconfirmed(slot.agent)); }
                state = self.0.stopped.wait_timeout(state, left).unwrap_or_else(|e| e.into_inner()).0;
            }
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            if store.view()?.children.contains_key(&slot) {
                return Err(super::stop_unconfirmed(slot.agent));
            }
        }
    }
}

/// Capture current Claude writers under the coordinator lock. A child
/// from a previous boot is handled separately by its recorded process identity.
#[derive(Default)]
pub(super) struct ClaudeStops(Vec<(ChildSlot, Uuid)>);

impl ClaudeStops {
    pub(super) fn capture(state: &Inner) -> Result<Self, &'static str> {
        Self::capture_scoped(state, None)
    }

    /// `agent` leaves the other agent of Claude's port running (an account switch stops its own only).
    fn capture_scoped(state: &Inner, agent: Option<AgentKind>) -> Result<Self, &'static str> {
        let in_scope = |slot: ChildSlot| agent.is_none_or(|agent| slot.agent == agent);
        let mut stops = Self::default();
        let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
        // A failed Codex quit may have a held ledger with no other writer.
        let mut live = state.direct.claude_writers();
        live.retain(|(slot, _)| in_scope(*slot));
        if live.is_empty() && !store.has_current_non_codex_child() { return Ok(stops); }
        let data = if agent.is_none() { state.exit_records()? } else { store.view()? };
        for (&slot, child) in &data.children {
            if !slot.agent.claude_port() || !in_scope(slot) || store.slot_from_earlier_boot(slot) { continue; }
            stops.include(slot, child, state.direct.claude_preparing(slot),
                state.direct.holds_claude(slot, child.operation, child.generation))?;
        }
        // The lease can release the ledger before the owner saves its final
        // transcript rows. Join that owner too, without acting on a replacement.
        for (slot, operation) in live {
            if stops.0.contains(&(slot, operation)) { continue; }
            if !slot.agent.claude_port() || operation.is_nil() || data.children.contains_key(&slot) {
                return Err(super::stop_unconfirmed(slot.agent));
            }
            stops.0.push((slot, operation));
        }
        Ok(stops)
    }

    fn include(
        &mut self, slot: ChildSlot, child: &ChildIntent, preparing: Option<bool>, owned: bool,
    ) -> Result<(), &'static str> {
        if preparing == Some(true) { return Err(super::stop_waiting(slot.agent)); }
        if preparing.is_none() || !owned || child.operation.is_nil() || child.generation.is_nil()
            || !matches!(slot.key, super::slots::SlotKey::Conversation(id) if !id.is_nil())
            || !matches!(child.phase, Phase::Observed { pid, birth } if pid > 1 && birth > 0)
        {
            return Err(super::stop_unconfirmed(slot.agent));
        }
        self.0.push((slot, child.operation));
        Ok(())
    }

    /// The worker must be able to lock the coordinator while it releases its lease.
    pub(super) fn stop(self, coordinator: &Coordinator) -> Result<(), &'static str> {
        for (slot, operation) in self.0 {
            coordinator.stop_claude_slot(slot, operation)?;
            let state = coordinator.lock();
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            if store.last_known().children.contains_key(&slot)
                || state.direct.claude_writers().iter().any(|(key, _)| *key == slot)
            {
                return Err(super::stop_unconfirmed(slot.agent));
            }
        }
        Ok(())
    }
}

impl Lifecycle {
    /// Every agent's children (quit, update, restart).
    pub(super) fn acquire_with(
        coordinator: &Coordinator, source: Option<&mut dyn Source>, window: Duration,
    ) -> Result<Self, String> {
        Self::acquire_scoped(coordinator, None, EarlierChildren::Stop, source, window)
    }

    /// `agent` limits the reservation to that agent's children (an account switch). `source`
    /// stops the shared Codex app-server. The ACP and Claude owners then stop their
    /// children. An earlier boot's child is stopped by its record or left (`earlier`).
    pub(super) fn acquire_scoped(
        coordinator: &Coordinator, agent: Option<AgentKind>, earlier: EarlierChildren,
        source: Option<&mut dyn Source>, window: Duration,
    ) -> Result<Self, String> {
        let include_claude = agent.is_none_or(AgentKind::claude_port);
        let (lease, scope, earlier_children, mine, claude) = {
            let mut state = if include_claude { coordinator.lock_after_claude_stop()? } else { coordinator.lock() };
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let data = if agent.is_none() { state.exit_records()? } else { store.view()? };
            let in_scope = |slot: &ChildSlot| agent.map_or(true, |agent| slot.agent == agent);
            let pending = in_scope(&ChildSlot::CODEX) && data.codex_child().is_some();
            let mut earlier_children = Vec::new();
            for (slot, child) in data.children.iter().filter(|(slot, _)| **slot != ChildSlot::CODEX && in_scope(slot)) {
                if !store.slot_from_earlier_boot(*slot) {
                    if !slot.agent.claude_port() && !state.direct.acp.contains_key(slot) {
                        return Err(super::stop_unconfirmed(slot.agent).into());
                    }
                    continue;
                }
                if earlier == EarlierChildren::Stop {
                    earlier_children.push((*slot, child.clone()));
                }
            }
            let mut mine = Vec::new();
            for (slot, connection) in state.direct.acp.iter().filter(|(slot, _)| in_scope(slot)) {
                if connection.preparing.is_some() {
                    return Err(super::stop_waiting(slot.agent).into());
                }
                mine.push(*slot);
            }
            let claude = if include_claude {
                ClaudeStops::capture_scoped(&state, agent)?
            } else { ClaudeStops::default() };
            if pending && source.is_none() {
                return Err(STOP_UNCONFIRMED.into());
            }
            if state.lifecycle.is_some() || state.close.is_some() {
                return Err(state.busy().into());
            }
            let scope = if pending {
                let scope = Scope::capture(&state).ok_or(STOP_UNCONFIRMED)?;
                if !state.direct.shared_stop_ready(coordinator.generation(), &scope) {
                    // A turn, an answer or an opening ends by itself; anything else is not waited for (review SA2-07).
                    let waiting = state.direct.shared_stop_waiting();
                    return Err(if waiting { super::stop_waiting(AgentKind::Codex) } else { STOP_UNCONFIRMED }.into());
                }
                Some(scope)
            } else {
                None
            };
            let id = Uuid::new_v4();
            state.lifecycle = Some(id);
            state.switching = agent;
            (Self { coordinator: coordinator.clone(), id, agent, previous_switch_uncertainty: None }, scope, earlier_children, mine, claude)
        };
        if let Some((scope, source)) = scope.zip(source) {
            lease.stop_shared(scope, source, window)?;
        }
        // Stop the owners of this boot before the ledger's earlier children.
        // One that does not stop ends the reservation; those stopped before it stay stopped (DESIGN-C3 §3.2).
        for slot in mine {
            lease.coordinator.stop_acp_slot(slot)?;
        }
        claude.stop(coordinator)?;
        for (slot, child) in earlier_children {
            lease.stop_earlier(slot, &child)?;
        }
        Ok(lease)
    }

    /// Stop an earlier boot's child of Gemini, Grok or Claude by its record, and drop the record. No
    /// conversation of this boot is bound to it. The settling thread may be stopping it already: the
    /// coordinator lets one party stop it, and the other takes the result (review SA2-04).
    fn stop_earlier(&self, slot: ChildSlot, child: &ChildIntent) -> Result<(), &'static str> {
        self.coordinator.stop_earlier_child(slot, child.operation)
    }

    fn stop_shared(
        &self, scope: Scope, source: &mut dyn Source, window: Duration,
    ) -> Result<(), &'static str> {
        let deadline = Instant::now() + window;
        if !source.confirm(&scope) {
            return Err("trial_lifecycle_cancelled");
        }
        {
            let state = self.coordinator.lock();
            if Instant::now() >= deadline {
                return Err("trial_lifecycle_confirmation_expired");
            }
            if !self.matches_scope(&state, &scope)
                || !state.direct.shared_stop_ready(self.coordinator.generation(), &scope)
            {
                return Err("trial_lifecycle_changed");
            }
            source.request_stop(&scope)?;
        }
        let StoppedGroup(observed) = source.wait_for_stop(&scope)?;
        let mut state = self.coordinator.lock();
        if observed != scope || !self.matches_scope(&state, &scope) {
            return Err(STOP_UNCONFIRMED);
        }
        let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
        store.record_stopped(ChildSlot::CODEX, scope.child.operation)?;
        let saved = if self.agent.is_some() { store.flush_pending() } else { Ok(()) };
        // All of this generation's live targets were covered by the proof.
        // The durable conversations and their history are still available.
        state.direct.reset_codex();
        saved
    }

    fn matches_scope(&self, state: &Inner, scope: &Scope) -> bool {
        state.lifecycle == Some(self.id) && Scope::capture(state).as_ref() == Some(scope)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agent_wire::slots::SlotKey;

    #[test]
    fn claude_stops_require_an_observed_writer_owned_by_this_generation() {
        let slot = ChildSlot { agent: AgentKind::Claude, key: SlotKey::Conversation(Uuid::new_v4()) };
        let mut child = ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase: Phase::Observed { pid: 72, birth: 14 }, targets: Vec::new(), boot_session: None,
        };
        let mut stops = ClaudeStops::default();
        let blocked = Err(super::super::stop_unconfirmed(AgentKind::Claude));
        assert_eq!(stops.include(slot, &child, Some(true), false), Err(super::super::stop_waiting(AgentKind::Claude)));
        assert_eq!(stops.include(slot, &child, None, true), blocked);
        assert_eq!(stops.include(slot, &child, Some(false), false), blocked);
        let shared = ChildSlot { agent: AgentKind::Claude, key: SlotKey::Shared };
        assert_eq!(stops.include(shared, &child, Some(false), true), blocked);
        let observed = child.phase.clone();
        for phase in [Phase::Prepared, Phase::Spawning, Phase::Observed { pid: 1, birth: 14 },
                      Phase::Observed { pid: 72, birth: 0 }] {
            child.phase = phase;
            assert_eq!(stops.include(slot, &child, Some(false), true), blocked);
        }
        assert!(stops.0.is_empty());
        child.phase = observed;
        stops.include(slot, &child, Some(false), true).unwrap();
        assert_eq!(stops.0, [(slot, child.operation)]);
    }
}
