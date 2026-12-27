//! Stop the shared Codex app-server this boot started.
//!
//! For a failed connection, capture its commands before closing stdin. Stop
//! a surviving command only after verifying its pid and creation time again.
use super::shared_stop::{ClaudeStops, Scope, Source, StoppedGroup};
use super::store::{ChildIntent, Phase};
use super::{connection, Coordinator, STOP_UNCONFIRMED};
use std::time::{Duration, Instant};
use tokio::process::Child;
use uuid::Uuid;

const EXIT_WAIT: Duration = Duration::from_secs(5);

/// Remember the command tree before closing the pipe. A retry may use the
/// identities it saved, even after the server exited and Unix reparented them.
/// Never infer ownership from a dead server's old pid.
fn remember_commands(
    child: &mut Child, pid: u32, birth: u64, outstanding: &mut Vec<(u32, u64)>,
) -> Result<bool, &'static str> {
    use std::collections::{HashMap, HashSet};
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

    if pid <= 1 || pid == std::process::id() || birth == 0 || child.id().is_some_and(|id| id != pid) {
        return Err(STOP_UNCONFIRMED);
    }
    let mut running = child.try_wait().map_err(|_| STOP_UNCONFIRMED)?.is_none();
    if !running && outstanding.is_empty() { return Ok(false); }
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().without_tasks());
    let matches = |id: u32, start| system.process(Pid::from_u32(id)).is_some_and(|p| p.start_time() == start);
    if running && !matches(pid, birth) {
        // The child may have exited while the OS was taking the snapshot.
        if child.try_wait().map_err(|_| STOP_UNCONFIRMED)?.is_none() { return Err(STOP_UNCONFIRMED); }
        running = false;
    }

    let mut children: HashMap<u32, Vec<(u32, u64)>> = HashMap::new();
    for (&id, process) in system.processes() {
        if let Some(parent) = process.parent() {
            children.entry(parent.as_u32()).or_default().push((id.as_u32(), process.start_time()));
        }
    }
    let mut seen = HashSet::from([pid]);
    let mut parents = Vec::new();
    if running { parents.push((pid, birth)); }
    for &(id, start) in outstanding.iter() {
        if matches(id, start) && seen.insert(id) { parents.push((id, start)); }
    }
    while let Some((parent, earliest)) = parents.pop() {
        for (id, start) in children.remove(&parent).unwrap_or_default() {
            if start == 0 || id <= 1 || id == std::process::id() { return Err(STOP_UNCONFIRMED); }
            // Windows retains a dead parent's pid on its children.
            if start >= earliest && seen.insert(id) {
                outstanding.push((id, start));
                parents.push((id, start));
            }
        }
    }
    Ok(running)
}

#[cfg(windows)]
fn stop_command(pid: u32, birth: u64) {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, TerminateProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_TERMINATE,
    };

    // Check creation time and terminate through the same handle; a reused
    // pid between these calls must not redirect the stop to a new process.
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else { return; };
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok() {
            let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
            // sysinfo stores whole Unix seconds.
            if (ticks / 10_000_000).checked_sub(11_644_473_600) == Some(birth) {
                let _ = TerminateProcess(handle, 1);
            }
        }
        let _ = CloseHandle(handle);
    }
}

#[cfg(unix)]
fn stop_command(pid: u32, birth: u64) {
    use super::tree_stop::{Birth, Os, Processes};
    let Some(id) = crate::util::process::signal_id(pid) else { return; };
    if Os.birth(pid) == Birth::At(birth) {
        // A single checked pid. The server shares its caller's process group.
        unsafe { libc::kill(id, libc::SIGKILL); }
    }
}

/// Only for a failed connection of this boot. The caller reserves this generation
/// and runs this off the UI thread, outside the coordinator lock. Keep identities
/// whose exit cannot be confirmed for this generation's next stop attempt.
pub(super) fn stop_codex(
    child: &mut Child, pid: u32, birth: u64, outstanding: &mut Vec<(u32, u64)>, close_stdin: impl FnOnce(Instant),
) -> Result<(), &'static str> {
    use super::tree_stop::{Birth, Os, Processes};
    let running = remember_commands(child, pid, birth, outstanding)?;
    let deadline = Instant::now() + EXIT_WAIT;
    drop(child.stdin.take());
    close_stdin(deadline);
    while running && Instant::now() < deadline {
        if child.try_wait().map_err(|_| STOP_UNCONFIRMED)?.is_some() { break; }
        std::thread::sleep(Duration::from_millis(20).min(deadline.saturating_duration_since(Instant::now())));
    }

    // Include children launched during the grace period by a still-owned process.
    if remember_commands(child, pid, birth, outstanding)? {
        let _ = child.start_kill();
    }
    for &(id, start) in outstanding.iter() {
        if id > 1 && id != std::process::id() && start != 0 { stop_command(id, start); }
    }

    let unconfirmed = |id, start| match Os.birth(id) {
        Birth::Gone => false,
        Birth::At(current) => current == start,
        Birth::Unreadable => true,
    };
    let deadline = Instant::now() + EXIT_WAIT;
    loop {
        let exited = child.try_wait().map_err(|_| STOP_UNCONFIRMED)?.is_some();
        outstanding.retain(|&(id, start)| unconfirmed(id, start));
        if exited && outstanding.is_empty() && !unconfirmed(pid, birth) { return Ok(()); }
        if Instant::now() >= deadline { return Err(STOP_UNCONFIRMED); }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn stop_child(child: &mut Child, pid: u32, birth: u64) -> Result<(), &'static str> {
    // After a failed save the retained handle has already been waited on.
    // Do not send a second kill, even if the old PID now belongs to another process.
    if let Some(id) = child.id() {
        if id != pid { return Err(STOP_UNCONFIRMED); }
        if connection::birth(pid) == Some(birth) {
            let _ = child.start_kill();
        } else if child.try_wait().ok().flatten().is_none() {
            return Err(STOP_UNCONFIRMED);
        }
    }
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
    -> Option<(Child, ChildIntent)>
{
    let mut state = coordinator.lock();
    if state.direct.preparing() { return None; }
    if idle_only && !state.direct.is_idle() { return None; }
    // A ready connection can fail between reap_broken's check and this lock.
    // Its recovery must still close stdin and account for descendants.
    if broken_only && (!state.direct.is_broken() || state.failed_connection().is_some()) { return None; }
    take_recorded(&mut state)
}

fn take_recorded(state: &mut super::Inner) -> Option<(Child, ChildIntent)> {
    let intent = state.store.as_ref()?.codex_stop_record().ok()?.cloned()?;
    if !matches!(intent.phase, Phase::Observed { .. }) { return None; }
    let child = state.direct.take_child(intent.generation)?;
    Some((child, intent))
}

fn settle(coordinator: &Coordinator, mut child: Child, intent: ChildIntent) -> Result<(), &'static str> {
    let stopped = match intent.phase {
        Phase::Observed { pid, birth } => stop_child(&mut child, pid, birth),
        _ => Err(STOP_UNCONFIRMED),
    };
    let mut state = coordinator.lock();
    let result = stopped.and_then(|()| {
        state.store.as_mut().ok_or("trial_store_unavailable")?.clear_stopped_codex(&intent)
    });
    if result.is_err() {
        state.direct.return_child(intent.generation, child);
    } else {
        // Codex's side only: the connections of Gemini's and Grok's children are theirs (decision D20).
        state.direct.reset_codex();
    }
    result
}

/// A failed initialization has no conversation to resume. A connection
/// that had become ready instead follows the single recovery for its generation.
pub(super) fn reap_broken(coordinator: &Coordinator, idle_only: bool) {
    if coordinator.lock().failed_connection().is_some() {
        let _ = coordinator.finish_failed_connection(None, false);
        return;
    }
    let Some((child, intent)) = take_owned(coordinator, idle_only, true) else { return; };
    let _ = settle(coordinator, child, intent);
}

impl Coordinator {
    /// Only the preparation that just recorded a negative comparison may take
    /// its own idle child. Keep the record until that process has actually ended.
    pub(super) fn stop_after_account_failure(
        &self, preparation: Uuid, rpc: &std::sync::Arc<super::rpc::Rpc>,
    ) -> Result<(), &'static str> {
        let (child, intent) = {
            let mut state = self.lock();
            if state.lifecycle.is_some() || state.close.is_some()
                || !state.direct.checking(preparation, rpc) || !state.direct.is_idle()
            {
                return Ok(());
            }
            let data = state.store.as_ref().ok_or("trial_store_unavailable")?.view()?;
            let intent = data.codex_child().ok_or(STOP_UNCONFIRMED)?;
            if !intent.targets.is_empty() { return Ok(()); }
            take_recorded(&mut state).ok_or(STOP_UNCONFIRMED)?
        };
        settle(self, child, intent)
    }

    /// Before the last window closes on Windows and Linux: stop the shared
    /// app-server when no conversation is bound to it any more.
    pub(super) fn stop_idle_child(&self) -> Result<(), &'static str> {
        {
            let state = self.lock();
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let Some(intent) = store.codex_stop_record()? else { return Ok(()); };
            if !intent.targets.is_empty() { return Err(STOP_UNCONFIRMED); }
        }
        let (child, intent) = take_owned(self, true, false).ok_or(STOP_UNCONFIRMED)?;
        settle(self, child, intent)
    }

    /// The last window stops the idle Codex and ACP children, then any
    /// remaining Claude writers. Their handshake or an unproven stop holds the close.
    pub(super) fn stop_idle_for_exit(&self) -> Result<(), &'static str> {
        self.stop_idle_child()?;
        self.stop_idle_acp()?;
        let claude = {
            let state = self.lock_after_claude_stop()?;
            ClaudeStops::capture(&state)?
        };
        claude.stop(self)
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
        let intent = state.store.as_ref()?.last_known().codex_child().cloned()?;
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
pub(super) mod tests {
    use super::super::lifecycle_tests::boot;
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

    // Both processes run only this fixture. Even when an assertion fails before
    // the stop, dropping the temp directory releases the 60-second command.
    #[test]
    fn codex_stop_fixture_process() {
        use std::io::Read;
        use std::process::{Command, Stdio};
        let Some(dir) = std::env::var_os("MYCMUX_C5_STOP_DIR").map(std::path::PathBuf::from) else { return; };
        if std::env::var_os("MYCMUX_C5_STOP_COMMAND").is_some() {
            std::fs::write(dir.join("command"), std::process::id().to_string()).unwrap();
            let deadline = Instant::now() + Duration::from_secs(60);
            while dir.is_dir() && !dir.join("release").exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            return;
        }

        let _command = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::native_stop::tests::codex_stop_fixture_process"])
            .env_clear().env("MYCMUX_C5_STOP_DIR", &dir).env("MYCMUX_C5_STOP_COMMAND", "1")
            .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
            .spawn().unwrap();
        std::io::stdin().read_to_end(&mut Vec::new()).unwrap();
        std::fs::write(dir.join("flushed"), b"complete").unwrap();
        // The command deliberately outlives this process on EOF.
    }

    #[tokio::test]
    async fn samehome_codex_stop_closes_input_and_stops_its_60s_command_only() {
        use super::super::tree_stop::{Birth, Os, Processes};
        use std::process::Stdio;
        let dir = tempfile::tempdir().unwrap();
        let mut other = fixture_child();
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::native_stop::tests::codex_stop_fixture_process"])
            .env_clear().env("MYCMUX_C5_STOP_DIR", dir.path())
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
            .kill_on_drop(true).spawn().unwrap();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).unwrap();
        let deadline = Instant::now() + Duration::from_secs(10);
        let command = loop {
            if let Some(pid) = std::fs::read_to_string(dir.path().join("command")).ok()
                .and_then(|text| text.parse::<u32>().ok()) { break pid; }
            assert!(Instant::now() < deadline, "command did not start");
            tokio::time::sleep(Duration::from_millis(20)).await;
        };
        let command_birth = Os.birth(command);
        assert!(matches!(command_birth, Birth::At(_)));
        let mut writer = child.stdin.take();

        let mut outstanding = Vec::new();
        let result = stop_codex(&mut child, pid, birth, &mut outstanding, |_| drop(writer.take()));
        let flushed = dir.path().join("flushed").exists();
        let command_after_stop = Os.birth(command);
        let other_running = other.try_wait().unwrap().is_none();
        drop(writer.take());
        drop(other.stdin.take());
        std::fs::write(dir.path().join("release"), b"").unwrap();
        let deadline = Instant::now() + EXIT_WAIT;
        while Os.birth(command) == command_birth && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        other.wait().await.unwrap();
        assert_eq!(result, Ok(()));
        assert!(outstanding.is_empty());
        assert!(other_running, "the unrelated child of the same name was stopped");
        assert!(flushed && command_after_stop != command_birth,
            "EOF reached the child: {flushed}, command after the stop: {command_after_stop:?}");
    }

    #[tokio::test]
    async fn samehome_codex_stop_rejects_a_different_birth_before_closing_input() {
        let mut child = fixture_child();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).unwrap();
        let mut writer = child.stdin.take();
        let result = stop_codex(&mut child, pid, birth + 1, &mut Vec::new(), |_| drop(writer.take()));
        let still_running = child.try_wait().unwrap().is_none();
        let still_open = writer.is_some();
        drop(writer.take());
        child.wait().await.unwrap();
        assert_eq!(result, Err(STOP_UNCONFIRMED));
        assert!(still_running && still_open);
    }

    #[tokio::test]
    async fn samehome_codex_stop_counts_writer_wait_in_the_five_seconds() {
        use std::process::Stdio;
        let dir = tempfile::tempdir().unwrap();
        let mut child = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "agent_wire::native_stop::tests::codex_stop_fixture_process"])
            .env_clear().env("MYCMUX_C5_STOP_DIR", dir.path()).env("MYCMUX_C5_STOP_COMMAND", "1")
            .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
            .kill_on_drop(true).spawn().unwrap();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).unwrap();
        // The blocked writer retains the pipe, and the child never reads it.
        let _writer = child.stdin.take().unwrap();
        let start = Instant::now();
        let result = stop_codex(&mut child, pid, birth, &mut Vec::new(), |deadline| {
            std::thread::sleep(deadline.saturating_duration_since(Instant::now()));
        });
        let elapsed = start.elapsed();
        assert_eq!(result, Ok(()));
        assert!(child.try_wait().unwrap().is_some());
        assert!(elapsed >= EXIT_WAIT && elapsed < Duration::from_secs(8),
            "the writer and child must share one five-second grace period: {elapsed:?}");
    }

    /// The shared app-server of this boot, recorded as the store records it.
    pub(in super::super) fn attach(coordinator: &Coordinator, targets: Vec<Uuid>) -> (u32, u64, Uuid, tokio::io::DuplexStream) {
        let child = fixture_child();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).expect("fixture birth");
        let generation = Uuid::new_v4();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                phase: Phase::Observed { pid, birth }, targets: targets.clone(), boot_session: None }));
            Ok(())
        }).unwrap();
        let transport = coordinator.attach_child_fixture(generation, child);
        (pid, birth, generation, transport)
    }

    fn recorded(coordinator: &Coordinator) -> bool {
        coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().is_some()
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
    async fn trial_save_an_owned_idle_child_can_stop_for_quit_update_or_restart_while_the_ledger_is_held() {
        for action in [Lifecycle::acquire_for_quit, Lifecycle::acquire, Lifecycle::acquire_for_restart] {
            let (_runtime, coordinator) = boot();
            let (pid, birth, _, _transport) = attach(&coordinator, Vec::new());
            let path = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
            let held = path.with_extension("held");
            std::fs::rename(&path, &held).unwrap();
            super::super::store::fail_saves_for_test(|| {
                let failed = coordinator.lock().store.as_mut().unwrap().edit(|data| data.next_close_order());
                assert!(failed.is_err());
                let lease = action(&coordinator).expect("only a verified child of this boot may be stopped");
                assert_ne!(connection::birth(pid), Some(birth));
                assert!(coordinator.lock().store.as_mut().unwrap().flush_pending().is_err());
                drop(lease);
            });
            std::fs::rename(held, &path).unwrap();
            coordinator.lock().store.as_mut().unwrap().flush_pending().unwrap();
            assert!(!recorded(&coordinator));
        }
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
    async fn a_different_recorded_pid_or_start_time_cannot_stop_the_child() {
        let mut child = fixture_child();
        let pid = child.id().unwrap();
        let birth = connection::birth(pid).unwrap();
        let wrong_pid = stop_child(&mut child, pid.wrapping_add(1), birth);
        let wrong_birth = stop_child(&mut child, pid, birth.wrapping_add(1));
        let running = child.try_wait().unwrap().is_none() && connection::birth(pid) == Some(birth);
        stop_child(&mut child, pid, birth).unwrap();
        assert!(running);
        assert_eq!(wrong_pid, Err(STOP_UNCONFIRMED));
        assert_eq!(wrong_birth, Err(STOP_UNCONFIRMED));
    }

    #[tokio::test]
    async fn retry_a_stopped_child_after_its_record_could_not_be_saved() {
        let (_runtime, coordinator) = boot();
        // Keep the simulated RPC open: a real child's exit and the RPC reader's
        // notification of that exit need not reach the next start in order.
        let (pid, birth, generation, _transport) = attach(&coordinator, Vec::new());
        let first = super::super::store::fail_saves_for_test(|| coordinator.stop_idle_child());
        assert_eq!(first, Err("trial_store_unconfirmed"));
        assert_ne!(connection::birth(pid), Some(birth), "the child was stopped before the save failed");
        assert!(!coordinator.lock().store.as_ref().unwrap().no_child_of_this_boot());

        // This is the cleanup done by the next Codex start, without reopening the application.
        reap_broken(&coordinator, true);
        assert!(coordinator.lock().store.as_ref().unwrap().view().is_ok_and(|data| data.codex_child().is_none()),
            "the next start must be able to clear the stopped child's record");
        assert!(!coordinator.lock().direct.is_broken());
        let (next_pid, next_birth, next_generation, _next_transport) = attach(&coordinator, Vec::new());
        assert_ne!(generation, next_generation);
        assert!(coordinator.lock().direct.holds_child(next_generation, next_pid));
        assert_eq!(connection::birth(next_pid), Some(next_birth));
        coordinator.stop_idle_child().unwrap();
        assert!(!recorded(&coordinator));
    }

    #[tokio::test]
    async fn the_window_refresh_or_draft_before_retrying_a_failed_stop_save_can_run() {
        for draft_first in [false, true] {
            let (_runtime, coordinator) = boot();
            let (_, _, _, _transport) = attach(&coordinator, Vec::new());
            let result = super::super::store::fail_saves_for_test(|| coordinator.stop_idle_child());
            assert_eq!(result, Err("trial_store_unconfirmed"));
            let place = super::super::placement::PlacementRef {
                generation: coordinator.generation(), revision: Uuid::new_v4(),
            };
            if draft_first {
                // A missing tab is still refused, but not because the entire ledger is held.
                let draft = coordinator.save_draft("main", place, Uuid::new_v4(), "draft".into());
                assert_eq!(draft, Err("trial_conversation_not_found"));
            }
            assert!(coordinator.project_tabs("main", place).unwrap().is_empty());
            reap_broken(&coordinator, true);
            assert!(!recorded(&coordinator));
            assert!(!coordinator.lock().direct.is_broken());
        }
    }

    #[tokio::test]
    async fn a_pending_stop_survives_a_failed_edit_but_does_not_authorize_a_changed_child() {
        let (_runtime, coordinator) = boot();
        let (_, _, _, _transport) = attach(&coordinator, Vec::new());
        let failure = super::super::store::fail_saves_for_test(|| coordinator.stop_idle_child());
        assert_eq!(failure, Err("trial_store_unconfirmed"));
        {
            let mut state = coordinator.lock();
            let store = state.store.as_mut().unwrap();
            let changed = store.edit(|data| { data.set_codex_child(None); Ok(()) });
            assert_eq!(changed, Err("trial_store_unconfirmed"));
            assert!(store.view().unwrap().codex_child().is_some());
            let failed = super::super::store::fail_saves_for_test(|| store.edit(|data| {
                data.close_order += 1;
                Ok(())
            }));
            assert_eq!(failed, Err("trial_store_save_failed"));
            assert_eq!(store.view().unwrap().close_order, 0);
        }
        reap_broken(&coordinator, true);
        assert!(!recorded(&coordinator));
    }

    #[tokio::test]
    async fn an_intact_ledger_allows_stopping_the_same_child_after_a_failed_edit() {
        let (_runtime, coordinator) = boot();
        let (pid, birth, _, _transport) = attach(&coordinator, Vec::new());
        coordinator.lose_fixture_connection();
        let result = super::super::store::fail_saves_for_test(|| {
            coordinator.lock().store.as_mut().unwrap().edit(|data| { data.close_order += 1; Ok(()) })
        });
        assert_eq!(result, Err("trial_store_save_failed"));
        reap_broken(&coordinator, true);
        assert!(!recorded(&coordinator));
        assert_ne!(connection::birth(pid), Some(birth));
    }

    #[tokio::test]
    async fn a_changed_ledger_is_never_overwritten_when_retrying_a_stopped_child() {
        let (_runtime, coordinator) = boot();
        let (_, _, _, _transport) = attach(&coordinator, Vec::new());
        let path = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
        let mut other: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        other["close_order"] = serde_json::json!(42);
        let bytes = serde_json::to_vec(&other).unwrap();
        let first = super::super::store::fail_saves_for_test(|| coordinator.stop_idle_child());
        assert_eq!(first, Err("trial_store_unconfirmed"));
        std::fs::write(&path, &bytes).unwrap();
        coordinator.lose_fixture_connection();
        reap_broken(&coordinator, true);
        assert!(coordinator.lock().store.as_ref().unwrap().view().is_err());
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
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
    async fn c2i_a_new_start_waits_for_a_failed_bound_connection_to_stop() {
        let (_runtime, coordinator) = boot();
        let tab = Uuid::new_v4();
        let (pid, birth, generation, _transport) = attach(&coordinator, vec![tab]);
        coordinator.bind_fixture_live(tab, generation);
        coordinator.lose_fixture_connection();
        reap_broken(&coordinator, true);
        assert!(coordinator.lock().direct.is_idle());
        reap_broken(&coordinator, true);
        assert!(!recorded(&coordinator), "the next start may open a new shared child");
        assert_ne!(connection::birth(pid), Some(birth));
    }

    #[test]
    fn c2i_a_child_recorded_by_an_earlier_boot_is_not_stopped_from_here() {
        let (_runtime, coordinator) = boot();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: Phase::Observed { pid: 123, birth: 456 }, targets: Vec::new(), boot_session: None }));
            Ok(())
        }).unwrap();
        assert!(NativeStop::owned(&coordinator).is_none());
        assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
        assert_eq!(coordinator.stop_idle_child(), Err(STOP_UNCONFIRMED));
        assert!(recorded(&coordinator));
    }
}
