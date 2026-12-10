//! Stop the shared Codex app-server this boot started.
//!
//! Only the child whose handle this process holds, with the recorded PID and
//! start time, is stopped. Its record is released after the same PID no longer
//! carries that start time. Descendants that outlive it are not searched for
//! or stopped (design §6: no stop by name or by one process listing).
use super::shared_stop::{Scope, Source, StoppedGroup};
use super::store::Phase;
use super::{connection, Coordinator, STOP_UNCONFIRMED};
use std::time::{Duration, Instant};
use tokio::process::Child;
use uuid::Uuid;

const EXIT_WAIT: Duration = Duration::from_secs(5);

fn stop_child(child: &mut Child, pid: u32, birth: u64) -> Result<(), &'static str> {
    if child.id() != Some(pid) && child.try_wait().ok().flatten().is_none() {
        return Err(STOP_UNCONFIRMED);
    }
    let _ = child.start_kill();
    wait_for_exit(child, pid, birth)
}

fn wait_for_exit(child: &mut Child, pid: u32, birth: u64) -> Result<(), &'static str> {
    let deadline = Instant::now() + EXIT_WAIT;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => return Err(STOP_UNCONFIRMED),
        }
    }
    if connection::birth(pid) == Some(birth) {
        return Err(STOP_UNCONFIRMED);
    }
    Ok(())
}

/// Take this boot's handle of the recorded child, if it is the one recorded.
fn take_owned(coordinator: &Coordinator, idle_only: bool, broken_only: bool)
    -> Option<(Child, u32, u64, Uuid)>
{
    let mut state = coordinator.lock();
    if state.direct.preparing() { return None; }
    if idle_only && !state.direct.is_idle() { return None; }
    if broken_only && !state.direct.is_broken() { return None; }
    let intent = state.store.as_ref()?.view().ok()?.child.clone()?;
    let Phase::Observed { pid, birth } = intent.phase else { return None; };
    let child = state.direct.take_child(intent.generation)?;
    Some((child, pid, birth, intent.generation))
}

fn settle(coordinator: &Coordinator, child: Child, generation: Uuid, stopped: Result<(), &'static str>)
    -> Result<(), &'static str>
{
    let mut state = coordinator.lock();
    if stopped.is_err() {
        state.direct.return_child(generation, child);
        return stopped;
    }
    state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
        if data.child.as_ref().is_some_and(|intent| intent.generation == generation) {
            data.child = None;
        }
        Ok(())
    })?;
    state.direct = Default::default();
    Ok(())
}

/// A connection this boot opened has failed (lost frames or no initialize
/// reply). Nothing can be sent to it any more, so stop the child we hold.
/// `idle_only` keeps it while a conversation is still bound (a new start);
/// exit and the other lifecycle operations stop it regardless.
pub(super) fn reap_broken(coordinator: &Coordinator, idle_only: bool) {
    let Some((mut child, pid, birth, generation)) = take_owned(coordinator, idle_only, true) else { return; };
    let stopped = stop_child(&mut child, pid, birth);
    let _ = settle(coordinator, child, generation, stopped);
}

impl Coordinator {
    /// Before the last window closes on Windows and Linux: stop the shared
    /// app-server when no conversation is bound to it any more.
    pub(super) fn stop_idle_child(&self) -> Result<(), &'static str> {
        {
            let state = self.lock();
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            let Some(intent) = data.child.as_ref() else { return Ok(()); };
            if !intent.targets.is_empty() { return Err(STOP_UNCONFIRMED); }
        }
        let (mut child, pid, birth, generation) = take_owned(self, true, false).ok_or(STOP_UNCONFIRMED)?;
        let stopped = stop_child(&mut child, pid, birth);
        settle(self, child, generation, stopped)
    }
}

/// The stop source for app exit, restart, update and Codex switch.
pub(super) struct NativeStop {
    coordinator: Coordinator,
    generation: Uuid,
    child: Option<Child>,
    stopped: bool,
}

impl NativeStop {
    /// A source only when this boot holds the recorded child's handle. A
    /// child recorded by an earlier boot stays held until it can be proven
    /// stopped (`Store::open`).
    pub(super) fn owned(coordinator: &Coordinator) -> Option<Self> {
        let state = coordinator.lock();
        let intent = state.store.as_ref()?.view().ok()?.child.clone()?;
        let Phase::Observed { pid, .. } = intent.phase else { return None; };
        state.direct.holds_child(intent.generation, pid)
            .then(|| Self { coordinator: coordinator.clone(), generation: intent.generation, child: None, stopped: false })
    }
}

impl Source for NativeStop {
    fn confirm(&mut self, scope: &Scope) -> bool {
        // Every bound conversation is idle (checked by `shared_stop_ready`
        // under the same reservation), so stopping loses no turn or answer.
        if scope.child.generation != self.generation { return false; }
        let mut state = self.coordinator.lock();
        self.child = state.direct.take_child(self.generation);
        self.child.is_some()
    }

    fn request_stop(&mut self, scope: &Scope) -> Result<(), &'static str> {
        // Called with the coordinator locked: only the held handle is used.
        let Phase::Observed { pid, .. } = scope.child.phase else { return Err(STOP_UNCONFIRMED); };
        let child = self.child.as_mut().ok_or(STOP_UNCONFIRMED)?;
        if child.id() != Some(pid) { return Err(STOP_UNCONFIRMED); }
        child.start_kill().map_err(|_| STOP_UNCONFIRMED)
    }

    fn wait_for_stop(&mut self, scope: &Scope) -> Result<StoppedGroup, &'static str> {
        let Phase::Observed { pid, birth } = scope.child.phase else { return Err(STOP_UNCONFIRMED); };
        wait_for_exit(self.child.as_mut().ok_or(STOP_UNCONFIRMED)?, pid, birth)?;
        self.stopped = true;
        Ok(StoppedGroup(scope.clone()))
    }
}

impl Drop for NativeStop {
    fn drop(&mut self) {
        if self.stopped { return; }
        if let Some(child) = self.child.take() {
            self.coordinator.lock().direct.return_child(self.generation, child);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::lifecycle_tests::boot;
    use super::super::store::ChildIntent;
    use super::super::Lifecycle;
    use super::*;

    fn fixture_child() -> Child {
        tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::lifecycle_tests::isolated_stop_fixture_process"])
            .env_clear().env("MYCMUX_C2B_ISOLATED_STOP_CHILD", "fixture")
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn().unwrap()
    }

    /// The shared app-server of this boot, recorded as the store records it.
    fn attach(coordinator: &Coordinator, targets: Vec<Uuid>) -> (u32, u64, Uuid, tokio::io::DuplexStream) {
        let child = fixture_child();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).expect("fixture birth");
        let generation = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.child = Some(ChildIntent { operation: Uuid::new_v4(), generation,
                phase: Phase::Observed { pid, birth }, targets: targets.clone(), boot_session: None });
            Ok(())
        }).unwrap();
        let transport = coordinator.attach_child_fixture(generation, child);
        (pid, birth, generation, transport)
    }

    fn recorded(coordinator: &Coordinator) -> bool {
        coordinator.lock().store.as_ref().unwrap().view().unwrap().child.is_some()
    }

    #[tokio::test]
    async fn c2i_native_exit_stops_the_idle_shared_child_and_releases_its_record() {
        let (_runtime, coordinator) = boot();
        let (pid, birth, _, _transport) = attach(&coordinator, Vec::new());
        let lease = Lifecycle::acquire(&coordinator).expect("an idle shared child is stopped for exit");
        assert!(!recorded(&coordinator));
        assert_ne!(connection::birth(pid), Some(birth), "the fixture child is gone");
        drop(lease);
        drop(Lifecycle::acquire(&coordinator).unwrap());
    }

    #[tokio::test]
    async fn c2i_native_exit_keeps_an_active_conversation_and_its_child() {
        let (_runtime, coordinator) = boot();
        let tab = Uuid::new_v4();
        let (pid, birth, generation, _transport) = attach(&coordinator, vec![tab]);
        coordinator.bind_fixture_live(tab, generation);
        coordinator.start_fixture_turn(tab);
        assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
        assert!(recorded(&coordinator));
        assert_eq!(connection::birth(pid), Some(birth), "the child of a running turn is not stopped");
        assert!(coordinator.lock().direct.holds_child(generation, pid), "the handle is kept");
        assert_eq!(coordinator.stop_idle_child(), Err(STOP_UNCONFIRMED));
        let mut child = coordinator.lock().direct.take_child(generation).unwrap();
        stop_child(&mut child, pid, birth).unwrap();
    }

    #[tokio::test]
    async fn c2i_last_window_close_stops_the_unbound_shared_child() {
        let (_runtime, coordinator) = boot();
        assert_eq!(coordinator.stop_idle_child(), Ok(()), "nothing recorded");
        let (pid, birth, _, _transport) = attach(&coordinator, Vec::new());
        coordinator.stop_idle_child().unwrap();
        assert!(!recorded(&coordinator));
        assert_ne!(connection::birth(pid), Some(birth));
    }

    #[tokio::test]
    async fn c2i_a_failed_connection_is_stopped_before_exit_instead_of_holding_it() {
        let (_runtime, coordinator) = boot();
        let (pid, birth, generation, _transport) = attach(&coordinator, Vec::new());
        let _ = generation;
        coordinator.lose_fixture_connection();
        drop(Lifecycle::acquire(&coordinator).expect("a lost connection's own child is stopped"));
        assert!(!recorded(&coordinator));
        assert_ne!(connection::birth(pid), Some(birth));
    }

    #[tokio::test]
    async fn c2i_a_new_start_replaces_a_failed_idle_connection_but_not_a_bound_one() {
        let (_runtime, coordinator) = boot();
        let tab = Uuid::new_v4();
        let (pid, birth, generation, _transport) = attach(&coordinator, vec![tab]);
        coordinator.bind_fixture_live(tab, generation);
        coordinator.lose_fixture_connection();
        reap_broken(&coordinator, true);
        assert!(recorded(&coordinator) && coordinator.lock().direct.holds_child(generation, pid),
            "a bound conversation keeps its failed connection until exit");
        coordinator.unbind_fixture_live();
        reap_broken(&coordinator, true);
        assert!(!recorded(&coordinator), "the next start may open a new shared child");
        assert_ne!(connection::birth(pid), Some(birth));
    }

    #[test]
    fn c2i_a_child_recorded_by_an_earlier_boot_is_not_stopped_from_here() {
        let (_runtime, coordinator) = boot();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.child = Some(ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: Phase::Observed { pid: 123, birth: 456 }, targets: Vec::new(), boot_session: None });
            Ok(())
        }).unwrap();
        assert!(NativeStop::owned(&coordinator).is_none());
        assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
        assert_eq!(coordinator.stop_idle_child(), Err(STOP_UNCONFIRMED));
        assert!(recorded(&coordinator));
    }
}
