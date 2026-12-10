use super::{placement::Place, store::{ChildIntent, Phase}, Coordinator, Inner, Lifecycle, STOP_UNCONFIRMED};
use std::{collections::{BTreeMap, BTreeSet}, time::{Duration, Instant}};
use uuid::Uuid;

pub(super) const CONFIRMATION_WINDOW: Duration = Duration::from_secs(180);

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
        let data = state.store.as_ref()?.view().ok()?;
        let child = data.child.as_ref()?;
        if child.operation.is_nil() || child.generation.is_nil()
            || !matches!(child.phase, Phase::Observed { pid, birth } if pid != 0 && birth != 0)
            || child.targets.iter().collect::<BTreeSet<_>>().len() != child.targets.len()
        {
            return None;
        }
        let windows = state.placements.stop_window_revisions()?;
        let targets = child.targets.iter().map(|id| {
            let entry = data.conversations.get(id)?;
            if entry.tab != *id || entry.archived || entry.account != data.account {
                return None;
            }
            let window = state.placements.stop_window(&entry.place)?;
            Some(Target {
                tab: *id, placement: *windows.get(window)?, allocation: entry.allocation,
                thread: entry.thread?, place: entry.place.clone(), window: window.into(),
            })
        }).collect::<Option<Vec<_>>>()?;
        Some(Self { child: child.clone(), account: data.account, windows, targets })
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

impl Lifecycle {
    pub(super) fn acquire_with(
        coordinator: &Coordinator, source: Option<&mut dyn Source>, window: Duration,
    ) -> Result<Self, String> {
        let (lease, scope) = {
            let mut state = coordinator.lock();
            let pending = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?.child.is_some();
            if pending && source.is_none() {
                return Err(STOP_UNCONFIRMED.into());
            }
            if state.lifecycle.is_some() || state.close.is_some() {
                return Err("trial_lifecycle_busy".into());
            }
            let scope = if pending {
                Some(Scope::capture(&state)
                    .filter(|scope| state.direct.shared_stop_ready(coordinator.generation(), scope))
                    .ok_or(STOP_UNCONFIRMED)?)
            } else {
                None
            };
            let id = Uuid::new_v4();
            state.lifecycle = Some(id);
            (Self { coordinator: coordinator.clone(), id, previous_switch_uncertainty: None }, scope)
        };
        if let Some((scope, source)) = scope.zip(source) {
            lease.stop_shared(scope, source, window)?;
        }
        Ok(lease)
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
        state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            data.child = None;
            Ok(())
        })?;
        // All of this generation's live targets were covered by the proof.
        // The durable conversations and their history are still available.
        state.direct = Default::default();
        Ok(())
    }

    fn matches_scope(&self, state: &Inner, scope: &Scope) -> bool {
        state.lifecycle == Some(self.id) && Scope::capture(state).as_ref() == Some(scope)
    }
}
