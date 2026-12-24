//! Stop a child of Gemini, Grok or Claude and what it started (DESIGN-C3 §3.2, R2-023, R3-015).
//!
//! Only a process whose pid still carries the recorded start time is stopped, so a pid the OS has
//! given to another process is never touched: the start time is read again just before every signal
//! (review SA2-02). Windows stops the tree (`taskkill /T /F`). Unix sends TERM to the process group
//! (the child is started as its leader) and KILL after the wait; when the recorded process is gone
//! after TERM, what is left of its group gets KILL at once (review SA-01). A child that does not lead
//! a group gets the signals itself (review SA-02). What counts as proof is the recorded process
//! alone: it is stopped once its pid no longer carries that start time.
//!
//! What the wait saw decides the next step (review SA2-01, SA2-03): gone, the rest of the group is
//! killed; another process with the pid, nothing more is sent (a group's id is not given to a new
//! process while the group has members, so the recorded group is empty); the same child, it is
//! forced; a start time that cannot be read, nothing is forced and the stop is unconfirmed. Codex's
//! shared app-server keeps C2's rule (`native_stop.rs`).
//!
//! A process whose start time cannot be read is not taken for another one: nothing is sent and the
//! stop is unconfirmed, so its record stays (DESIGN-C3 §3.2 R3-003; review SA-03).
//!
//! Limit (review SA2-01, SA2-02): between reading the start time and sending a signal the pid could
//! be given to another process; the window is the time of one system call, and no signal is sent
//! after a reading that differs. Unix has no handle for a process group to close it.
//!
//! Limits: on Unix a process that left the group (`setsid`, Node's `detached`) is not reached; Claude's
//! helper process stops its own (C3c checks it). On Windows `taskkill /T` follows the parent ids, which
//! Windows does not clear when a parent ends, so a much older process whose parent id was reused could
//! be taken in; C3a and C3c put each child in a job instead (review SA-05).
use std::time::{Duration, Instant};

/// How long each step waits for the recorded process to end.
pub(super) const TREE_WAIT: Duration = Duration::from_secs(5);

/// What the OS says of a pid.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Birth {
    /// No living process has the pid (one waiting to be reaped has ended).
    Gone,
    /// A process has the pid, but its start time could not be read.
    Unreadable,
    /// The start time of the living process with the pid.
    At(u64),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum TreeStop {
    /// No process carries the recorded pid and start time: nothing was stopped.
    Gone,
    /// It was running and has ended.
    Stopped,
    /// It still runs after the stop.
    Unconfirmed,
}

/// What the stop needs from the OS; tests give their own.
pub(super) trait Processes: Send + Sync {
    /// What the OS says of `pid`.
    fn birth(&self, pid: u32) -> Birth;
    /// Ask the process and what it started to end (Unix: TERM to its group, or to the process when
    /// it leads none; Windows: the tree). Nothing is sent unless `pid` still carries `birth` just
    /// before each signal (review SA2-02).
    fn ask_to_end(&self, pid: u32, birth: u64);
    /// End them now (Unix: KILL the same way; Windows: the tree again), with the same check.
    fn force_end(&self, pid: u32, birth: u64);
    /// The recorded process ended when asked: end what is left of its group at once (Unix). On
    /// Windows the tree was already forced.
    fn end_rest(&self, pid: u32);
    /// How long each step waits for the process to end.
    fn wait(&self) -> Duration {
        TREE_WAIT
    }
}

/// The real processes.
pub(super) struct Os;

impl Processes for Os {
    fn birth(&self, pid: u32) -> Birth {
        use sysinfo::ProcessStatus::{Dead, Zombie};
        let mut system = sysinfo::System::new();
        let id = sysinfo::Pid::from_u32(pid);
        system.refresh_processes(sysinfo::ProcessesToUpdate::Some(&[id]), true);
        match system.process(id) {
            None => Birth::Gone,
            // An ended process waiting for its parent to reap it has stopped.
            Some(process) if matches!(process.status(), Zombie | Dead) => Birth::Gone,
            Some(process) if process.start_time() == 0 => Birth::Unreadable,
            Some(process) => Birth::At(process.start_time()),
        }
    }

    fn ask_to_end(&self, pid: u32, birth: u64) {
        let same = || self.birth(pid) == Birth::At(birth);
        #[cfg(unix)]
        group_or_process(pid, &same, &mut |id| unsafe { send(id, libc::SIGTERM) });
        #[cfg(not(unix))]
        if same() { crate::util::process::kill_tree(pid); }
    }

    fn force_end(&self, pid: u32, birth: u64) {
        let same = || self.birth(pid) == Birth::At(birth);
        #[cfg(unix)]
        group_or_process(pid, &same, &mut |id| unsafe { send(id, libc::SIGKILL) });
        #[cfg(not(unix))]
        if same() { crate::util::process::kill_tree(pid); }
    }

    fn end_rest(&self, pid: u32) {
        #[cfg(unix)]
        crate::util::process::signal_group(pid, libc::SIGKILL);
        #[cfg(not(unix))]
        let _ = pid;
    }
}

/// `kill(id, signal)`: 0, or the error number.
///
/// # Safety
/// A plain signal; the caller passes a checked id (`signal_id`), negated for a group.
#[cfg(unix)]
unsafe fn send(id: i32, signal: i32) -> i32 {
    if libc::kill(id, signal) == 0 { 0 } else { std::io::Error::last_os_error().raw_os_error().unwrap_or(-1) }
}

/// A signal to the group `pid` leads, or to `pid` itself when it leads none (review SA-02). `same`
/// reads the recorded start time again: before the group's signal, and again before the process's
/// own after the group was not found (review SA2-02). `kill` sends the signal to an id (negative for a group)
/// and gives 0 or the error number. A pid that is not a positive `pid_t` above 1 gets nothing.
#[cfg(unix)]
fn group_or_process(pid: u32, same: &dyn Fn() -> bool, kill: &mut dyn FnMut(i32) -> i32) {
    let Some(id) = crate::util::process::signal_id(pid) else { return; };
    if !same() {
        return;
    }
    if kill(-id) == libc::ESRCH && same() {
        kill(id);
    }
}

/// Stop the recorded process and its tree. Blocking: up to twice `wait`.
pub(super) fn stop_recorded(processes: &dyn Processes, pid: u32, birth: u64, wait: Duration) -> TreeStop {
    // 0 and 1 are never a child of mycmux; a record with them is not acted on.
    if pid <= 1 || birth == 0 {
        return TreeStop::Unconfirmed;
    }
    match processes.birth(pid) {
        Birth::At(now) if now == birth => {}
        Birth::Unreadable => return TreeStop::Unconfirmed,
        Birth::Gone | Birth::At(_) => return TreeStop::Gone,
    }
    processes.ask_to_end(pid, birth);
    match watch(processes, pid, birth, wait) {
        // What is left of its group may still run (review SA-01).
        Seen::Gone => {
            processes.end_rest(pid);
            return TreeStop::Stopped;
        }
        // Another process has the pid: the recorded group is empty, and nothing more is sent (review SA2-01).
        Seen::Replaced => return TreeStop::Stopped,
        // Not shown to be the same child: nothing is forced, and the record stays (review SA2-03).
        Seen::Unreadable => return TreeStop::Unconfirmed,
        Seen::Same => {}
    }
    processes.force_end(pid, birth);
    match watch(processes, pid, birth, wait) {
        Seen::Gone | Seen::Replaced => TreeStop::Stopped,
        Seen::Same | Seen::Unreadable => TreeStop::Unconfirmed,
    }
}

/// What the wait last saw of the recorded pid.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Seen {
    Gone,
    Replaced,
    Same,
    Unreadable,
}

/// Waits up to `wait` for the recorded process to be gone or replaced; otherwise gives what it saw last.
fn watch(processes: &dyn Processes, pid: u32, birth: u64, wait: Duration) -> Seen {
    let deadline = Instant::now() + wait;
    loop {
        let seen = match processes.birth(pid) {
            Birth::Gone => return Seen::Gone,
            Birth::At(now) if now != birth => return Seen::Replaced,
            Birth::At(_) => Seen::Same,
            Birth::Unreadable => Seen::Unreadable,
        };
        if Instant::now() >= deadline {
            return seen;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[cfg(test)]
pub(super) mod fake {
    use super::Processes;
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// Processes that end when asked, when forced, or never, by pid. Every ask and force is recorded
    /// in `calls`, every kill of what is left of a group in `rests`. A start time of 0 cannot be read.
    #[derive(Default)]
    pub(in crate::agent_wire) struct FakeProcesses {
        pub living: Mutex<BTreeMap<u32, (u64, Ends)>>,
        pub calls: Mutex<Vec<String>>,
        pub rests: Mutex<Vec<u32>>,
        /// When set, the next ask tells the first and waits for the second before it acts (review SA2-04).
        pub hold: Mutex<Option<(std::sync::mpsc::Sender<()>, std::sync::mpsc::Receiver<()>)>>,
    }

    #[derive(Clone, Copy, Debug, Eq, PartialEq)]
    pub(in crate::agent_wire) enum Ends {
        WhenAsked,
        WhenForced,
        Never,
        /// On TERM it ends and its pid goes to another process at once (review SA2-01).
        ReplacedWhenAsked,
        /// On TERM its start time can no longer be read, and it stays (review SA2-03).
        UnreadableWhenAsked,
        /// Asking it to end panics, as a fault of the stopping thread would (review SA2-05).
        PanicsWhenAsked,
    }

    impl FakeProcesses {
        pub(in crate::agent_wire) fn with(processes: &[(u32, u64, Ends)]) -> Self {
            let fake = Self::default();
            fake.living.lock().unwrap().extend(processes.iter().map(|(pid, birth, ends)| (*pid, (*birth, *ends))));
            fake
        }

        pub(in crate::agent_wire) fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    /// The fake ends a process at once, so it needs no wait.
    impl Processes for FakeProcesses {
        fn wait(&self) -> std::time::Duration {
            std::time::Duration::ZERO
        }

        fn birth(&self, pid: u32) -> super::Birth {
            match self.living.lock().unwrap().get(&pid) {
                None => super::Birth::Gone,
                Some((0, _)) => super::Birth::Unreadable,
                Some((birth, _)) => super::Birth::At(*birth),
            }
        }

        fn end_rest(&self, pid: u32) {
            self.rests.lock().unwrap().push(pid);
        }

        fn ask_to_end(&self, pid: u32, birth: u64) {
            self.calls.lock().unwrap().push(format!("ask {pid}"));
            let hold = self.hold.lock().unwrap().take();
            if let Some((entered, release)) = hold {
                let _ = entered.send(());
                let _ = release.recv();
            }
            let panics = self.living.lock().unwrap().get(&pid).is_some_and(|(_, ends)| *ends == Ends::PanicsWhenAsked);
            if panics { panic!("fixture: the stop panics"); }
            let mut living = self.living.lock().unwrap();
            // Like the real one, nothing reaches a pid that no longer carries the recorded start time.
            let Some((now, ends)) = living.get(&pid).copied() else { return; };
            if now != birth { return; }
            match ends {
                Ends::WhenAsked => { living.remove(&pid); }
                Ends::ReplacedWhenAsked => { living.insert(pid, (birth + 1_000, Ends::Never)); }
                Ends::UnreadableWhenAsked => { living.insert(pid, (0, Ends::Never)); }
                Ends::WhenForced | Ends::Never | Ends::PanicsWhenAsked => {}
            }
        }

        fn force_end(&self, pid: u32, birth: u64) {
            self.calls.lock().unwrap().push(format!("force {pid}"));
            let mut living = self.living.lock().unwrap();
            let Some((now, ends)) = living.get(&pid).copied() else { return; };
            if now != birth { return; }
            if ends != Ends::Never { living.remove(&pid); }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::fake::{Ends, FakeProcesses};
    use super::*;

    const SHORT: Duration = Duration::from_millis(100);

    #[test]
    fn c3g_a_recorded_child_that_is_gone_or_was_replaced_is_not_touched() {
        // R3-003: the same pid with another start time is another process.
        let processes = FakeProcesses::with(&[(4242, 99, Ends::WhenAsked)]);
        assert_eq!(stop_recorded(&processes, 4242, 7, SHORT), TreeStop::Gone);
        assert_eq!(stop_recorded(&processes, 5151, 7, SHORT), TreeStop::Gone);
        assert!(processes.calls().is_empty(), "nothing is asked to end: {:?}", processes.calls());
    }

    #[test]
    fn c3g_a_recorded_child_is_asked_to_end_and_forced_only_when_it_does_not() {
        let asked = FakeProcesses::with(&[(4242, 7, Ends::WhenAsked)]);
        assert_eq!(stop_recorded(&asked, 4242, 7, SHORT), TreeStop::Stopped);
        assert_eq!(asked.calls(), ["ask 4242"]);
        let forced = FakeProcesses::with(&[(4242, 7, Ends::WhenForced)]);
        assert_eq!(stop_recorded(&forced, 4242, 7, SHORT), TreeStop::Stopped);
        assert_eq!(forced.calls(), ["ask 4242", "force 4242"]);
        let stuck = FakeProcesses::with(&[(4242, 7, Ends::Never)]);
        assert_eq!(stop_recorded(&stuck, 4242, 7, SHORT), TreeStop::Unconfirmed);
        assert_eq!(stuck.calls(), ["ask 4242", "force 4242"]);
    }

    #[test]
    fn c3g_review_a_start_time_that_cannot_be_read_is_not_taken_for_another_process() {
        // Review SA-03 (DESIGN-C3 §3.2 R3-003): nothing is sent, and the stop is not confirmed.
        let processes = FakeProcesses::with(&[(4242, 0, Ends::WhenAsked)]);
        assert_eq!(stop_recorded(&processes, 4242, 7, SHORT), TreeStop::Unconfirmed);
        assert!(processes.calls().is_empty(), "{:?}", processes.calls());
    }

    #[test]
    fn c3g_review_when_the_recorded_process_ends_on_its_own_the_rest_of_its_group_is_killed() {
        // Review SA-01: only the recorded process is the proof, so what it started may still run.
        let asked = FakeProcesses::with(&[(4242, 7, Ends::WhenAsked)]);
        assert_eq!(stop_recorded(&asked, 4242, 7, SHORT), TreeStop::Stopped);
        assert_eq!(*asked.rests.lock().unwrap(), [4242]);
        let forced = FakeProcesses::with(&[(4242, 7, Ends::WhenForced)]);
        assert_eq!(stop_recorded(&forced, 4242, 7, SHORT), TreeStop::Stopped);
        assert!(forced.rests.lock().unwrap().is_empty(), "the group was killed already");
    }

    #[test]
    fn c3g_review_r2_a_pid_given_to_another_process_after_term_gets_nothing_more() {
        // Review SA2-01: after TERM another process carries the pid. No KILL to its number's group, no force.
        let processes = FakeProcesses::with(&[(4242, 7, Ends::ReplacedWhenAsked)]);
        assert_eq!(stop_recorded(&processes, 4242, 7, SHORT), TreeStop::Stopped);
        assert_eq!(processes.calls(), ["ask 4242"]);
        assert!(processes.rests.lock().unwrap().is_empty(), "{:?}", processes.rests.lock().unwrap());
    }

    #[test]
    fn c3g_review_r2_a_start_time_that_cannot_be_read_after_term_is_not_forced() {
        // Review SA2-03: first the same child, then unreadable until the wait ends. The record stays.
        let processes = FakeProcesses::with(&[(4242, 7, Ends::UnreadableWhenAsked)]);
        assert_eq!(stop_recorded(&processes, 4242, 7, SHORT), TreeStop::Unconfirmed);
        assert_eq!(processes.calls(), ["ask 4242"], "nothing is forced");
        assert!(processes.rests.lock().unwrap().is_empty());
    }

    /// Review SA2-02: each signal is sent only after the start time was read again.
    #[cfg(unix)]
    #[test]
    fn c3g_review_r2_each_signal_waits_for_the_start_time_to_be_read_again() {
        use std::cell::{Cell, RefCell};
        // The group is not found, and by then the pid carries another process: the process's own signal is not sent.
        let readings = Cell::new(0);
        let same = || { readings.set(readings.get() + 1); readings.get() == 1 };
        let sent = RefCell::new(Vec::new());
        group_or_process(4242, &same, &mut |id| { sent.borrow_mut().push(id); libc::ESRCH });
        assert_eq!(*sent.borrow(), [-4242], "only the group's signal");
        assert_eq!(readings.get(), 2, "read before each signal");
        // Still the same child: the process gets it after the group was not found.
        let sent = RefCell::new(Vec::new());
        group_or_process(4242, &|| true, &mut |id| { sent.borrow_mut().push(id); libc::ESRCH });
        assert_eq!(*sent.borrow(), [-4242, 4242]);
        // Another error than ESRCH (no permission) is not followed by the process's own signal.
        let sent = RefCell::new(Vec::new());
        group_or_process(4242, &|| true, &mut |id| { sent.borrow_mut().push(id); libc::EPERM });
        assert_eq!(*sent.borrow(), [-4242]);
        // Not the recorded child at the first reading: nothing.
        let sent = RefCell::new(Vec::new());
        group_or_process(4242, &|| false, &mut |id| { sent.borrow_mut().push(id); 0 });
        assert!(sent.borrow().is_empty());
        // A record that is not a positive pid_t above 1 gets nothing, whatever the start time says.
        for pid in [0, 1, u32::MAX, i32::MAX as u32 + 1] {
            let sent = RefCell::new(Vec::new());
            group_or_process(pid, &|| true, &mut |id| { sent.borrow_mut().push(id); 0 });
            assert!(sent.borrow().is_empty(), "{pid}");
        }
    }

    #[test]
    fn c3g_a_record_naming_pid_0_or_1_is_never_acted_on() {
        let processes = FakeProcesses::with(&[(0, 7, Ends::WhenAsked), (1, 7, Ends::WhenAsked)]);
        assert_eq!(stop_recorded(&processes, 0, 7, SHORT), TreeStop::Unconfirmed);
        assert_eq!(stop_recorded(&processes, 1, 7, SHORT), TreeStop::Unconfirmed);
        assert!(processes.calls().is_empty());
    }

    /// A real child of `sh` that starts a grandchild in its group and ignores TERM, so only KILL
    /// ends it: the whole group goes, and the record is the proof.
    #[cfg(unix)]
    #[test]
    fn c3g_the_tree_of_a_recorded_child_is_stopped_on_unix() {
        use std::os::unix::process::CommandExt;
        let folder = tempfile::tempdir().unwrap();
        let pids = folder.path().join("pids");
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c").arg("trap '' TERM\nsleep 60 &\necho \"$$ $!\" > \"$PIDS\"\nwait\n")
            .env("PIDS", &pids).process_group(0)
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let written = (0..200).find_map(|_| {
            let text = std::fs::read_to_string(&pids).ok().filter(|text| text.ends_with('\n'));
            if text.is_none() { std::thread::sleep(Duration::from_millis(50)); }
            text
        }).expect("the child wrote its pids");
        let ids: Vec<u32> = written.split_whitespace().map(|id| id.parse().unwrap()).collect();
        // The child is reaped by this test, as its holder would; the recorded start time is read
        // the way the ledger gets it.
        let reaper = std::thread::spawn(move || child.wait());
        let Birth::At(birth) = Os.birth(ids[0]) else { panic!("the child runs") };
        assert_eq!(stop_recorded(&Os, ids[0], birth, Duration::from_secs(2)), TreeStop::Stopped);
        reaper.join().unwrap().unwrap();
        gone_within(ids[1], "what it started is stopped with it");
    }

    #[cfg(unix)]
    fn gone_within(pid: u32, why: &str) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Os.birth(pid) != Birth::Gone && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(50)); }
        assert_eq!(Os.birth(pid), Birth::Gone, "{why}");
    }

    #[cfg(unix)]
    fn pids_written(path: &std::path::Path) -> Vec<u32> {
        let written = (0..200).find_map(|_| {
            let text = std::fs::read_to_string(path).ok().filter(|text| text.ends_with('\n'));
            if text.is_none() { std::thread::sleep(Duration::from_millis(50)); }
            text
        }).expect("the child wrote its pids");
        written.split_whitespace().map(|id| id.parse().unwrap()).collect()
    }

    /// Review SA-01: the recorded child ends on TERM, a process it started ignores TERM. The rest of
    /// the group is killed once the recorded one has ended.
    #[cfg(unix)]
    #[test]
    fn c3g_review_what_ignores_term_is_killed_after_the_recorded_child_ends() {
        use std::os::unix::process::CommandExt;
        let folder = tempfile::tempdir().unwrap();
        let pids = folder.path().join("pids");
        // Review SA2-18: the grandchild writes `READY` after its TERM is ignored, and only then is the
        // child stopped, so the grandchild cannot end on the first TERM.
        let ready = folder.path().join("ready");
        let mut child = std::process::Command::new("/bin/sh")
            .arg("-c").arg("(trap '' TERM; echo ready > \"$READY\"; exec sleep 60) &\necho \"$$ $!\" > \"$PIDS\"\nwait\n")
            .env("PIDS", &pids).env("READY", &ready).process_group(0)
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let ids = pids_written(&pids);
        assert!((0..200).any(|_| {
            let written = std::fs::read_to_string(&ready).is_ok_and(|text| text.ends_with('\n'));
            if !written { std::thread::sleep(Duration::from_millis(50)); }
            written
        }), "the grandchild ignores TERM before the stop");
        let reaper = std::thread::spawn(move || child.wait());
        let Birth::At(birth) = Os.birth(ids[0]) else { panic!("the child runs") };
        assert_eq!(stop_recorded(&Os, ids[0], birth, Duration::from_secs(2)), TreeStop::Stopped);
        reaper.join().unwrap().unwrap();
        gone_within(ids[1], "the process that ignored TERM is killed with the rest of the group");
    }

    /// Review SA-02: a child that does not lead a group gets the signals itself.
    #[cfg(unix)]
    #[test]
    fn c3g_review_a_child_that_leads_no_group_is_still_stopped() {
        let mut child = std::process::Command::new("/bin/sleep").arg("60")
            .stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null())
            .spawn().unwrap();
        let pid = child.id();
        let reaper = std::thread::spawn(move || child.wait());
        let Birth::At(birth) = Os.birth(pid) else { panic!("the child runs") };
        assert_eq!(stop_recorded(&Os, pid, birth, Duration::from_secs(2)), TreeStop::Stopped);
        reaper.join().unwrap().unwrap();
    }
}
