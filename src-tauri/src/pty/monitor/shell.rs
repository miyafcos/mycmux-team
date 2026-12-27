use super::*;
use crate::session_state::{
    cli_status::ProcessId, Evidence, MonitorStatus, ProcessIdentity, SessionStateStore,
    QUIET_AFTER_MS,
};
use std::ffi::OsString;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering};

#[derive(Default)]
pub(super) struct Shell {
    git_bash: bool,
    pub(super) command: Option<ProcessId>,
}

fn interactive(name: &str, args: &[OsString]) -> bool {
    if !is_shell_process(name) || args.is_empty() { return false; }
    let flags = &args[1..];
    if name.eq_ignore_ascii_case("cmd.exe") {
        return !flags.iter().any(|arg| arg.eq_ignore_ascii_case("/c"));
    }
    if matches!(name.to_ascii_lowercase().trim_end_matches(".exe"), "powershell" | "pwsh") {
        return flags.is_empty() || flags.iter().any(|arg| arg.eq_ignore_ascii_case("-NoExit"));
    }
    if let Some(i) = flags.iter().position(|arg| arg == "-c") {
        // The Windows codepage setup and integrated launcher both exec an
        // interactive shell. A user script running under bash -c does not.
        return flags.get(i + 1).and_then(|arg| arg.to_str()).is_some_and(|line| {
            line.ends_with("exec bash -i") && line.starts_with("chcp.com 65001 ")
                || line.ends_with("exec sh -i") && line.starts_with("chcp.com 65001 ")
                || line.contains("exec \"$BASH\" --noprofile") && line.contains(" -i")
        });
    }
    let mut options = flags.iter();
    while let Some(arg) = options.next() {
        match arg.to_str() {
            Some("-i" | "-l" | "--login" | "--norc" | "--noprofile" | "-il" | "-li") => {}
            Some("--rcfile") if options.next().is_some() => {}
            Some("--init-command") if name.eq_ignore_ascii_case("fish") && options.next().is_some() => {}
            _ => return false,
        }
    }
    true
}

fn bash_path(argv: &[OsString]) -> Option<String> {
    let path = argv.first()?.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
    let mut parts = Vec::new();
    for part in path.split('/') {
        match part {
            "." => {}
            ".." => { parts.pop()?; }
            _ => parts.push(part),
        }
    }
    Some(parts.join("/"))
}

fn git_bash_wrapper(args: &[OsString], child: &[OsString]) -> bool {
    let Some(parent) = bash_path(args) else { return false };
    let Some(root) = parent.strip_suffix("/bin/bash.exe") else { return false };
    let Some(inner) = bash_path(child) else { return false };
    !root.ends_with("/usr") && (inner == format!("{root}/usr/bin/bash.exe")
        || matches!(inner.as_str(), "bash" | "bash.exe" | "/usr/bin/bash") && args.iter().any(|a| a == "-c"))
}

// Only watch a single job. A nested shell keeps output-based status.
fn shell_in_tree<'a>(
    root: Pid, foreground: Pid, children: &HashMap<Pid, Vec<Pid>>, possible_agent: bool,
    process: impl Fn(Pid) -> Option<(&'a str, &'a [OsString], u64)>,
) -> Option<Shell> {
    if possible_agent { return None; }
    let single_child = |pid| {
        let mut iter = children.get(&pid).into_iter().flatten().copied()
            .filter(|child| !process(*child).is_some_and(|(name, _, _)| is_system_process(name)));
        let first = iter.next();
        iter.next().is_none().then_some(first)
    };
    let (name, args, _) = process(root)?;
    if !interactive(name, args) { return None; }
    let mut git_bash = (name.eq_ignore_ascii_case("bash.exe") || name.eq_ignore_ascii_case("sh.exe"))
        && bash_path(args).is_some_and(|path| path.contains("/git/") || path.contains("/usr/bin/"));
    let mut pid = root;
    let mut current = args;
    let mut child = single_child(pid)?;
    // Git for Windows can retain both launchers. Never skip a second
    // interactive bash once the launcher's exec has reached its target.
    for _ in 0..2 {
        let Some(next) = child else { break };
        let (inner, argv, _) = process(next)?;
        if !inner.eq_ignore_ascii_case("bash.exe") || !git_bash_wrapper(args, argv)
            || !interactive(inner, argv) || (pid != root && !current.iter().any(|arg| arg == "-c"))
        {
            break;
        }
        git_bash = true;
        pid = next;
        current = argv;
        child = single_child(pid)?;
    }
    let command = if let Some(mut job) = child {
        let (program, argv, _) = process(job)?;
        // The MSYS waiter can spell argv[0] differently from the interactive bash.
        if git_bash && program.eq_ignore_ascii_case("bash.exe")
            && argv.get(1..) == current.get(1..) && argv.iter().any(|arg| arg == "-i")
        {
            job = single_child(job)??;
        }
        let (program, _, started_at) = process(job)?;
        if is_shell_process(program) || job != foreground || started_at == 0 { return None; }
        Some(ProcessId { pid: job.as_u32(), started_at })
    } else {
        if pid != foreground { return None; }
        None
    };
    Some(Shell { git_bash, command })
}

pub(super) fn observe_shell(
    sys: &System, root: Pid, foreground: Pid, children: &HashMap<Pid, Vec<Pid>>, possible_agent: bool,
) -> Option<Shell> {
    shell_in_tree(root, foreground, children, possible_agent, |pid| {
        let p = sys.process(pid)?;
        Some((p.name().to_str()?, p.cmd(), p.start_time()))
    })
}

// These modes belong to one PTY epoch. The reader and the store must agree
// with a sweep without waiting for each other or looking at the process tree.
const INITIAL: u8 = 0;
const OTHER: u8 = 1;
const SHELL: u8 = 2;
const CHILD: u8 = 3;
const GIT_BASH: u8 = 4;
const RUNNING: u8 = 5;

#[derive(Default)]
pub(in crate::pty) struct ShellActivity {
    mode: AtomicU8,
    input_at: AtomicU64,
    resize_at: AtomicU64,
    builtin_output_at: AtomicU64,
    prompt_at: AtomicU64,
    ps1_at: AtomicU64,
    pending_enter_at: AtomicU64,
    pub(super) recheck_secs: AtomicU64,
    wake_on_prompt: AtomicBool,
}

pub(super) struct ShellReading {
    pub(super) watch: Option<ProcessId>,
    working: Option<bool>,
    changed: bool,
}

impl ShellActivity {
    pub(in crate::pty) fn note_input(&self, at: u64) {
        self.input_at.store(at, Ordering::Relaxed);
    }

    // Resize calls are serialized by the geometry lock. The redraw can
    // reach the reader before the OS call returns.
    pub(in crate::pty) fn note_resize(&self, at: u64) -> u64 {
        self.resize_at.swap(at, Ordering::AcqRel)
    }

    pub(in crate::pty) fn note_enter(&self, at: u64) {
        self.recheck_secs.store(0, Ordering::Relaxed);
        self.pending_enter_at.store(at, Ordering::SeqCst);
    }

    pub(in crate::pty) fn note_output(&self, at: u64, prompt: Option<bool>, wake: Option<&MonitorWake>) {
        if let Some(with_ps1) = prompt {
            self.builtin_output_at.store(0, Ordering::Release);
            self.ps1_at.store(if with_ps1 { at } else { 0 }, Ordering::Relaxed);
            self.prompt_at.store(at, Ordering::SeqCst);
            if self.pending_enter_at.load(Ordering::SeqCst) <= at {
                self.pending_enter_at.store(0, Ordering::SeqCst);
                if self.wake_on_prompt.swap(false, Ordering::SeqCst) {
                    if let Some(wake) = wake { wake.request(); }
                }
            }
            return;
        }
        // Git may spend seconds building PS1 after OSC 7.
        let ps1 = self.ps1_at.load(Ordering::Relaxed);
        if ps1 == 0 && self.prompt_at.load(Ordering::Acquire) != 0 {
            self.ps1_at.store(at, Ordering::Relaxed);
            return;
        }
        let mode = self.mode.load(Ordering::Acquire);
        if matches!(mode, CHILD | OTHER) { return; }
        let last = ps1.max(self.input_at.load(Ordering::Relaxed)).max(self.resize_at.load(Ordering::Acquire));
        if last != 0 && at.saturating_sub(last) > 1_500 {
            let previous = self.builtin_output_at.swap(at, Ordering::AcqRel);
            if mode == SHELL && (previous == 0 || at.saturating_sub(previous) >= QUIET_AFTER_MS) {
                if let Some(wake) = wake { wake.request(); }
            }
        }
    }

    pub(super) fn activity_output(&self, output: Option<u64>) -> Option<u64> {
        let mode = self.mode.load(Ordering::Acquire);
        let mut at = match mode {
            OTHER => return output,
            INITIAL | GIT_BASH if self.prompt_at.load(Ordering::Acquire) == 0 => return output,
            CHILD => output.unwrap_or_default(),
            _ => self.builtin_output_at.load(Ordering::Acquire),
        };
        // Count a silent submission only after the monitor has confirmed it.
        if matches!(mode, RUNNING | CHILD) { at = at.max(self.pending_enter_at.load(Ordering::SeqCst)); }
        (at != 0).then_some(at)
    }

    pub(super) fn observe(
        &self, shell: Option<&Shell>, possible_agent: bool, foreground: Option<&str>,
        output: Option<u64>, now: u64,
    ) -> ShellReading {
        let old = self.mode.load(Ordering::Acquire);
        let enter = self.pending_enter_at.load(Ordering::SeqCst);
        let visible = foreground.is_some_and(|name| !is_shell_process(name));
        let prompted = self.prompt_at.load(Ordering::SeqCst) != 0;
        let mut mode = if possible_agent {
            OTHER
        } else if prompted {
            let elapsed = Duration::from_millis(now.saturating_sub(enter));
            match enter {
                0 if visible => CHILD,
                0 => SHELL,
                _ if matches!(old, RUNNING | CHILD) || elapsed >= runner::FIRST_OUTPUT_CHECK => RUNNING,
                _ => SHELL,
            }
        } else {
            match shell {
                // A replacement may itself be a launcher or have several children.
                // Only a confirmed return to the original shell ends a watched job.
                None if old == CHILD => CHILD,
                None => OTHER,
                Some(s) if s.command.is_some() => CHILD,
                Some(s) if s.git_bash => GIT_BASH,
                Some(_) => SHELL,
            }
        };
        self.mode.store(mode, Ordering::Release);
        if matches!(mode, CHILD | OTHER) {
            self.builtin_output_at.store(0, Ordering::Release);
        }
        let mut working = match mode {
            RUNNING | CHILD => Some(true),
            SHELL | GIT_BASH => Some(self.activity_output(output)
                .is_some_and(|at| now.saturating_sub(at) < QUIET_AFTER_MS)),
            _ => None,
        };
        // Recheck after arming in case a prompt cleared the submission or
        // the queued command's output during this sweep.
        let arm = working == Some(true) && !(prompted && mode == CHILD);
        self.wake_on_prompt.store(arm, Ordering::SeqCst);
        if arm && self.prompt_at.load(Ordering::SeqCst) != 0
            && self.pending_enter_at.load(Ordering::SeqCst) == 0
            && self.builtin_output_at.load(Ordering::Acquire) == 0
        {
            self.wake_on_prompt.store(false, Ordering::Release);
            mode = if visible { CHILD } else { SHELL };
            self.mode.store(mode, Ordering::Release);
            working = Some(visible);
        }
        if mode == CHILD { self.recheck_secs.fetch_max(1, Ordering::Relaxed); }
        if working != Some(true) { self.recheck_secs.store(0, Ordering::Relaxed); }
        ShellReading {
            watch: shell.and_then(|s| s.command).filter(|_| mode == CHILD),
            working,
            changed: mode != old && mode == SHELL,
        }
    }
}

impl ObservationOwner {
    pub(super) fn report_output(
        &self, store: &SessionStateStore, output: Option<u64>, reported: &mut HashMap<String, u64>,
    ) {
        let Some(at) = self.activity_output(output) else { return };
        if at > reported.get(&self.id).copied().unwrap_or_default() {
            store.ingest(&self.id, Evidence::last_output(at, self.epoch, crate::session_state::OutputOrigin::Pty));
            reported.insert(self.id.clone(), at);
        }
    }
}

impl ShellReading {
    pub(super) fn process_status(
        &self, name: Option<&str>, started_at: Option<i64>, agent_active: bool,
    ) -> (Option<String>, Option<i64>) {
        let (mut status, at) = process_status_from_observation(name, started_at, agent_active);
        if let Some(working) = self.working {
            status = Some((if working { "working" } else { "idle" }).into());
        }
        (status, at)
    }

    pub(super) fn publish(
        &self, store: &SessionStateStore, previous: Option<&PtyMetadata>, meta: &PtyMetadata,
        process: Option<ProcessIdentity>, now: u64, emit: impl FnOnce(PtyWorkDone),
    ) {
        if !self.changed && !runner::monitor_status_changed(previous, &meta.process_status) {
            return;
        }
        let status = match meta.process_status.as_deref() {
            Some("working") => MonitorStatus::Working,
            Some("idle") => MonitorStatus::Idle,
            _ => MonitorStatus::Unknown,
        };
        if status == MonitorStatus::Idle {
            let previous = previous.filter(|m| m.process_status.as_deref() == Some("working"));
            if let (Some(prev), Some(current)) = (
                previous.and_then(|m| m.process_name.as_deref()), meta.process_name.as_deref(),
            ) {
                emit(work_done(store, &meta.session_id, meta.session_epoch, now, prev, current));
            }
        }
        store.ingest(&meta.session_id, Evidence::monitor_status(now, meta.session_epoch, status, process));
    }
}

fn work_done(
    store: &SessionStateStore, id: &str, epoch: u64, now: u64, previous: &str, current: &str,
) -> PtyWorkDone {
    let done = PtyWorkDone {
        session_id: id.to_owned(), session_epoch: epoch,
        prev_process: previous.to_owned(), current_process: current.to_owned(),
    };
    store.ingest(id, Evidence::work_done(now, epoch, done.prev_process.clone(), done.current_process.clone()));
    done
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{seat::SeatKind, seat_inputs::SeatContext, OutputOrigin};

    fn observe(commands: &[Program<'_>], cli: bool) -> Option<Shell> {
        observe_tree(commands, cli, commands.len() as u32)
    }

    fn observe_tree(commands: &[Program<'_>], cli: bool, foreground: u32) -> Option<Shell> {
        let args: Vec<Vec<OsString>> = commands.iter()
            .map(|(_, args)| args.iter().copied().map(OsString::from).collect()).collect();
        let last = commands.len() as u32;
        let pid = |n| Pid::from_u32(if n == last { foreground } else { n });
        let children = (1..last).map(|n| (pid(n), vec![pid(n + 1)])).collect();
        shell_in_tree(pid(1), pid(last), &children, cli, |id| {
            let i = (if id == pid(last) { last } else { id.as_u32() }) as usize - 1;
            Some((commands[i].0, &args[i], 100 + i as u64))
        })
    }

    #[test]
    fn git_bash_wrapper_is_one_shell_but_another_bash_or_a_script_is_not() {
        let wrapper = ("bash.exe", &[r"C:\Git\bin\bash.exe", "-c", "chcp.com 65001 >/dev/null 2>&1; exec bash -i"][..]);
        let bash = ("bash.exe", &[r"C:\Git\usr\bin\bash.exe", "--noprofile", "--rcfile", "launcher.sh", "-i"][..]);
        let inner = ("bash.exe", &["bash", "-i"][..]);
        assert!(observe(&[wrapper, bash], false).unwrap().command.is_none());
        assert!(observe(&[wrapper, bash, inner], false).is_none());
        assert!(observe(&[bash, inner], false).is_none());
        assert!(observe(&[("bash", &["bash", "build.sh"])], false).is_none());
        assert!(observe(&[("bash", &["bash", "build.sh", "-i"])], false).is_none());
        assert!(observe(&[("bash", &["bash", "-c", "run"])], false).is_none());
        assert!(observe(&[wrapper, bash], true).is_none());
    }

    type Program<'a> = (&'a str, &'a [&'a str]);
    const START: u64 = 1_000_000;
    const PROMPT: &[u8] = b"\x1b]7;file://localhost/c/projects\x07$ ";
    const LAUNCH: &str = "chcp.com 65001 >/dev/null 2>&1; exec bash -i";
    const BASH: Program<'static> = ("bash.exe", &[r"C:\Program Files\Git\usr\bin\bash.exe", "-i"]);
    const GIT: [Program<'static>; 3] = [
        ("bash.exe", &[r"C:\Program Files\Git\bin\bash.exe", "-c", LAUNCH]),
        ("bash.exe", &[r"C:\Program Files\Git\bin\..\usr\bin\bash.exe", "-c", LAUNCH]),
        BASH,
    ];
    const PING: Program<'static> = ("PING.EXE", &["PING.EXE", "-n", "5", "127.0.0.1"]);

    struct Terminal {
        manager: Arc<SessionManager>,
        store: SessionStateStore,
        owner: ObservationOwner,
        parser: crate::pty::osc7::Osc7Parser,
        now: Arc<AtomicU64>,
        reported: HashMap<String, u64>,
        previous: Option<PtyMetadata>,
        changes: Arc<Mutex<Vec<SeatKind>>>,
        done: usize,
    }

    impl Terminal {
        fn new() -> Self {
            let manager = Arc::new(SessionManager::new());
            manager.install_fixture_owner("shell", 1, Duration::ZERO, new_metadata_store());
            let owner = manager.get("shell").unwrap().observation_owner();
            let now = Arc::new(AtomicU64::new(START));
            let clock = now.clone();
            let store = SessionStateStore::with_clock(Arc::new(move || clock.load(Ordering::SeqCst)));
            let reader = manager.clone();
            store.set_observation_provider(Arc::new(move |id| reader.session_observation(id)));
            // A past real output makes the quiet deadline apply even to a silent command.
            store.ingest("shell", Evidence::last_output(START - 90_000, owner.epoch, OutputOrigin::Pty));
            store.set_seat_context("shell", SeatContext { listed: true, ..Default::default() });
            let changes = Arc::new(Mutex::new(Vec::new()));
            let events = changes.clone();
            store.set_change_listener(Arc::new(move |projection| {
                events.lock().unwrap().push(projection.seat.unwrap().kind);
            }));
            Self {
                manager, store, owner, parser: Default::default(), now, changes,
                previous: None, reported: HashMap::new(), done: 0,
            }
        }

        fn input(&self, at: u64, data: &[u8]) {
            self.manager.get("shell").unwrap().fixture_enter(data, at);
        }

        fn read(&mut self, at: u64, data: &[u8]) {
            self.now.store(at, Ordering::SeqCst);
            self.manager.get("shell").unwrap().fixture_read(&mut self.parser, data, at);
        }

        fn sweep(&mut self, at: u64, tree: &[Program<'_>], possible_agent: bool) -> Option<ProcessId> {
            self.now.store(at, Ordering::SeqCst);
            let name = tree.last().unwrap().0;
            let pid = if is_shell_process(name) { tree.len() as u32 } else { at as u32 };
            let shell = observe_tree(tree, possible_agent, pid);
            let output = self.manager.last_output_snapshot()["shell"];
            let reading = self.owner.shell.observe(shell.as_ref(), possible_agent, Some(name), output, at);
            self.owner.report_output(&self.store, output, &mut self.reported);
            let (status, since) = reading.process_status(Some(name), Some(100_000), possible_agent);
            let meta = PtyMetadata {
                session_epoch: self.owner.epoch, process_name: Some(name.into()),
                process_status: status, process_status_at: since, observed_at: Some(at),
                ..PtyMetadata::unobserved("shell".into())
            };
            let process = Some(ProcessIdentity { pid, started_at: 100_000 });
            reading.publish(&self.store, self.previous.as_ref(), &meta, process, at, |_| self.done += 1);
            self.previous = Some(meta);
            reading.watch
        }

        fn ended(&self, job: ProcessId, elapsed: u64, normal: u64, started_at: impl FnMut(u32) -> Option<u64>) -> bool {
            runner::command_recheck_due(
                &[(job, self.owner.shell.clone())], Duration::from_secs(elapsed), Duration::from_secs(normal), started_at,
            )
        }

        fn seat(&self, at: u64) -> SeatKind {
            self.now.store(at, Ordering::SeqCst);
            self.store.current_projection("shell").unwrap().seat.unwrap().kind
        }

        fn take_wake(&self) -> Option<Instant> {
            self.manager.monitor_wake.take_request(None)
        }

        fn assert_one_finish(&self, since: u64) {
            use crate::session_state::EvidenceSignal;
            let snapshot = self.store.snapshot(Some("shell"));
            let recent = snapshot.sessions[0].recent_evidence.iter().filter(|e| e.observed_at >= since);
            assert_eq!(self.done, 1);
            assert_eq!(recent.clone().filter(|e| matches!(e.signal, EvidenceSignal::WorkDone { .. })).count(), 1);
            assert_eq!(recent.filter(|e| matches!(e.signal,
                EvidenceSignal::MonitorStatus { status: MonitorStatus::Idle })).count(), 1);
        }
    }

    #[test]
    fn git_bash_launchers_reach_the_real_prompt_and_native_waiter() {
        let native = [GIT[0], GIT[1], BASH, BASH, PING];
        assert!(observe(&GIT, false).unwrap().command.is_none());
        assert_eq!(observe(&native, false).unwrap().command.unwrap().pid, 5);
        assert!(observe(&native, true).is_none());
        assert!(observe(&native[..4], false).is_none());
        let waiter = ("bash.exe", &["bash.exe", "-i"][..]);
        assert_eq!(observe(&[GIT[0], GIT[1], BASH, waiter, PING], false).unwrap().command.unwrap().pid, 5);

        let mut t = Terminal::new();
        t.read(START, PROMPT);
        t.sweep(START, &GIT, false);
        t.input(START + 100, b"ping -n 5 127.0.0.1 &\r");
        t.read(START + 200, PROMPT);
        assert!(t.sweep(START + 600, &native, false).is_some());
        assert_eq!(t.seat(START + 600), SeatKind::Working);
        t.sweep(START + 5_000, &GIT, false);
        assert_eq!(t.seat(START + 5_000), SeatKind::Idle);
        t.assert_one_finish(START + 100);
    }

    #[test]
    fn git_bash_echo_resize_and_quick_commands_never_publish_working() {
        let mut t = Terminal::new();
        t.read(START, b"\x1b]7;file://loc");
        t.read(START + 1, b"alhost/c/projects\x07$ ");
        t.sweep(START + 2, &GIT, false);
        t.input(START + 10, b"a");
        t.read(START + 12, b"a");
        t.manager.get("shell").unwrap().resize(90, 25).unwrap();
        t.read(START + 30, b"\r$ a");
        assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, None)));
        assert_eq!(t.take_wake(), None);
        t.sweep(START + 40, &GIT, false);
        for (i, input) in [b"echo quick\r".as_slice(), b"clear\r", b"\r"].iter().enumerate() {
            let at = START + 100 + i as u64 * 1_000;
            t.input(at, input);
            assert!(t.take_wake().is_some());
            t.read(at + 50, b"quick\r\n");
            let visible = [GIT[0], GIT[1], BASH, ("echo.exe", &["echo", "quick"][..])];
            assert!(t.sweep(at + 100, &visible, false).is_none());
            assert_eq!(t.seat(at + 100), SeatKind::Idle);
            t.read(at + 200, PROMPT);
            assert_eq!(t.take_wake(), None);
            t.sweep(at + 500, &GIT, false);
            assert_eq!(t.seat(at + 500), SeatKind::Idle);
        }
        assert_eq!(t.done, 0);
        assert!(!t.changes.lock().unwrap().contains(&SeatKind::Working));
    }

    #[test]
    fn silent_msys_commands_expire_after_a_minute_and_finish_once_on_prompt() {
        for duration in [6_000, 90_000] {
            let mut t = Terminal::new();
            t.read(START, PROMPT);
            t.sweep(START, &GIT, false);
            let enter = START + 1_000;
            let before = Instant::now();
            t.input(enter, format!("sleep {}\r", duration / 1_000).as_bytes());
            let due = t.take_wake().unwrap();
            assert!(due >= before + Duration::from_millis(500));
            assert!(due <= Instant::now() + Duration::from_millis(1_500));
            t.sweep(enter + 499, &GIT, false);
            assert_eq!(t.seat(enter + 499), SeatKind::Idle);
            t.sweep(enter + 500, &GIT, false);
            assert_eq!(t.seat(enter + 500), SeatKind::Working);
            assert_eq!(t.previous.as_ref().unwrap().process_status.as_deref(), Some("working"));
            for elapsed in (1_000..duration).step_by(1_000) {
                if elapsed % 10_000 == 0 { t.sweep(enter + elapsed, &GIT, false); }
                let expected = if elapsed < 60_000 { SeatKind::Working } else { SeatKind::Idle };
                assert_eq!(t.seat(enter + elapsed), expected, "elapsed {elapsed} ms");
            }
            assert_eq!(t.manager.last_output_snapshot()["shell"], Some(START));
            let end = enter + duration;
            t.read(end, PROMPT);
            if duration == 90_000 {
                assert_eq!(t.seat(end), SeatKind::Idle);
                assert_eq!(t.done, 0);
            }
            let due = t.manager.monitor_wake.take_request(Some(Instant::now())).unwrap();
            assert!(due <= Instant::now() + Duration::from_secs(2));
            t.read(end + 1, PROMPT);
            assert_eq!(t.take_wake(), None);
            t.sweep(end + 1_000, &GIT, false);
            assert_eq!(t.seat(end + 1_000), SeatKind::Idle);
            t.sweep(end + 11_000, &GIT, false);
            t.assert_one_finish(enter);
        }
    }

    #[test]
    fn queued_commands_and_early_input_keep_output_after_the_prompt() {
        for early in [false, true] {
            let mut t = Terminal::new();
            if !early {
                t.read(START, PROMPT);
                t.sweep(START, &GIT, false);
                t.input(START + 100, b"sleep 30\r");
                t.sweep(START + 600, &GIT, false);
                assert_eq!(t.seat(START + 600), SeatKind::Working);
            }
            t.input(START + 1_000, b"make\r");
            let prompt = START + 30_100;
            t.read(prompt, PROMPT);
            assert!(t.take_wake().is_some());
            t.sweep(prompt + 500, &GIT, false);
            assert_eq!(t.seat(prompt + 500), SeatKind::Idle);
            t.read(prompt + 1_500, b"redraw");
            assert_eq!(t.take_wake(), None);
            let output = prompt + 1_501;
            t.read(output, b"compiling");
            assert!(t.take_wake().is_some());
            t.sweep(output + 500, &GIT, false);
            assert_eq!(t.seat(output + 500), SeatKind::Working);
            t.input(output + 2_000, b"a");
            t.read(output + 3_500, b"a");
            t.owner.shell.note_resize(output + 4_000);
            t.read(output + 5_500, b"redraw");
            assert_eq!(t.owner.activity_output(Some(output + 5_500)), Some(output));
            t.read(output + 40_000, b"linking");
            assert_eq!(t.seat(output + 60_000), SeatKind::Working);
            assert_eq!(t.take_wake(), None);
            t.read(output + 61_000, PROMPT);
            assert!(t.take_wake().is_some());
            t.sweep(output + 61_500, &GIT, false);
            assert_eq!(t.seat(output + 61_500), SeatKind::Idle);
            assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, None)));
        }
    }

    #[test]
    fn slow_ps1_starts_the_redraw_window_when_its_text_arrives() {
        let mut t = Terminal::new();
        t.input(START, b"cd projects\r");
        t.read(START + 100, b"\x1b]7;file://localhost/c/projects\x07");
        t.sweep(START + 600, &GIT, false);
        assert!(t.take_wake().is_some());
        t.read(START + 3_100, b"$ ");
        t.read(START + 4_600, b"redraw");
        t.sweep(START + 4_600, &GIT, false);
        assert_eq!(t.take_wake(), None);
        assert_eq!(t.seat(START + 4_600), SeatKind::Idle);
        assert!(!t.changes.lock().unwrap().contains(&SeatKind::Working));
        t.read(START + 4_601, b"output");
        t.sweep(START + 5_101, &GIT, false);
        assert_eq!(t.seat(START + 64_600), SeatKind::Working);
        assert_eq!(t.seat(START + 64_601), SeatKind::Idle);
    }

    #[test]
    fn visible_background_child_keeps_its_watch_and_expires_from_real_output() {
        let mut t = Terminal::new();
        let native = [GIT[0], GIT[1], BASH, BASH, PING];
        t.read(START, PROMPT);
        t.sweep(START, &GIT, false);
        t.input(START + 100, b"ping -t 127.0.0.1 &\r");
        t.sweep(START + 600, &native, false);
        t.read(START + 700, PROMPT);
        assert!(t.sweep(START + 1_200, &native, false).is_some());
        assert_eq!(t.seat(START + 60_699), SeatKind::Working);
        assert_eq!(t.seat(START + 60_700), SeatKind::Idle);
        t.read(START + 61_000, b"reply");
        assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, Some(START + 61_000))));
        assert_eq!(t.seat(START + 61_000), SeatKind::Working);
        assert_eq!(t.seat(START + 121_000), SeatKind::Idle);
        assert!(t.sweep(START + 122_000, &native, false).is_some());
        assert_eq!(t.seat(START + 122_000), SeatKind::Idle);
        t.sweep(START + 123_000, &GIT, false);
        t.assert_one_finish(START + 100);
    }

    #[test]
    fn undetected_codex_in_plain_bash_expires_and_resumes_on_output_or_enter() {
        let mut t = Terminal::new();
        t.read(START, PROMPT);
        t.sweep(START, &[BASH], false);
        let enter = START + 1_000;
        t.input(enter, b"codex\r");
        t.read(enter + 10, b"\r\n");
        t.sweep(enter + 500, &[BASH], false);
        assert_eq!(t.seat(enter + 500), SeatKind::Working);
        t.read(enter + 2_000, b"answer");
        t.sweep(enter + 10_000, &[BASH], false);
        assert_eq!(t.seat(enter + 61_999), SeatKind::Working);
        assert_eq!(t.seat(enter + 62_000), SeatKind::Idle);
        t.read(enter + 65_000, b"more");
        assert_eq!(t.seat(enter + 65_000), SeatKind::Working);
        t.input(enter + 70_000, b"next\r");
        t.read(enter + 70_010, b"next\r\n");
        t.sweep(enter + 70_500, &[BASH], false);
        assert_eq!(t.seat(enter + 129_999), SeatKind::Working);
        assert_eq!(t.seat(enter + 130_000), SeatKind::Idle);
        t.read(enter + 131_000, PROMPT);
        t.sweep(enter + 131_500, &[BASH], false);
        t.assert_one_finish(enter);
    }

    #[test]
    fn undecodable_local_paths_end_the_command_only_on_a_complete_osc7() {
        for terminator in [b"\x07".as_slice(), b"\x1b\\"] {
            let mut t = Terminal::new();
            t.read(START, PROMPT);
            t.sweep(START, &GIT, false);
            t.input(START + 100, b"cd 100%\r");
            assert!(t.take_wake().is_some());
            t.sweep(START + 600, &GIT, false);
            t.read(START + 700, b"\x1b]7;file://remote.invalid/c/100%\x07");
            t.read(START + 800, b"\x1b]7;file://localhost/c/100%");
            t.sweep(START + 900, &GIT, false);
            assert_eq!(t.seat(START + 900), SeatKind::Working);
            assert_eq!(t.take_wake(), None);
            t.read(START + 1_000, terminator);
            assert!(t.take_wake().is_some());
            t.sweep(START + 1_500, &GIT, false);
            assert_eq!(t.seat(START + 1_500), SeatKind::Idle);
            t.assert_one_finish(START + 100);
        }
    }

    #[test]
    fn ctrl_c_and_a_first_prompt_after_launch_wake_only_displayed_work() {
        let mut t = Terminal::new();
        t.input(START, b"sleep 6\r");
        t.read(START + 1, b"\r\n");
        assert!(t.take_wake().is_some());
        t.sweep(START + 500, &GIT, false);
        assert_eq!(t.seat(START + 500), SeatKind::Working);
        t.input(START + 1_000, b"\x03");
        t.read(START + 1_010, PROMPT);
        assert!(t.take_wake().is_some());
        t.sweep(START + 1_510, &GIT, false);
        assert_eq!(t.seat(START + 1_510), SeatKind::Idle);
        t.input(START + 2_000, b"\x03");
        t.read(START + 2_010, PROMPT);
        assert_eq!(t.take_wake(), None);
        t.sweep(START + 3_000, &GIT, false);
        t.assert_one_finish(START);
    }

    #[test]
    fn a_new_epoch_and_possible_agents_do_not_inherit_prompt_status() {
        let mut t = Terminal::new();
        let fish = [("fish", &["fish", "--init-command", "function prompt; end"][..])];
        t.read(START, PROMPT);
        t.input(START + 10, b"read value\r");
        t.sweep(START + 510, &fish, false);
        assert_eq!(t.seat(START + 510), SeatKind::Working);
        assert!(t.take_wake().is_some());
        t.read(START + 600, b"agent output");
        t.sweep(START + 700, &fish, true);
        assert_eq!(t.store.current_view("shell").unwrap().last_output_at, START + 600);
        assert_eq!(t.seat(START + 60_599), SeatKind::Working);
        assert_eq!(t.seat(START + 60_600), SeatKind::Idle);
        t.read(START + 61_000, PROMPT);
        assert_eq!(t.take_wake(), None);
        t.sweep(START + 61_100, &fish, false);
        assert_eq!(t.seat(START + 61_100), SeatKind::Idle);

        let old = t.owner;
        t.manager.install_fixture_owner("shell", 2, Duration::ZERO, new_metadata_store());
        let new = t.manager.get("shell").unwrap().observation_owner();
        assert_ne!(old.epoch, new.epoch);
        assert_eq!(new.shell.prompt_at.load(Ordering::Acquire), 0);
        assert_eq!(new.activity_output(Some(START + 62_000)), Some(START + 62_000));
    }

    #[test]
    fn without_osc7_a_missing_msys_job_uses_the_output_deadline() {
        let mut t = Terminal::new();
        t.input(START, b"sleep 6\r");
        t.read(START + 10, b"\r\n");
        t.sweep(START + 500, &GIT, false);
        assert_eq!(t.seat(START + 500), SeatKind::Working);
        t.read(START + 6_000, b"$ ");
        t.sweep(START + 10_000, &GIT, false);
        assert_eq!(t.seat(START + 65_999), SeatKind::Working);
        assert_eq!(t.seat(START + 66_000), SeatKind::Idle);
    }

    #[test]
    fn shell_echo_redraw_and_quick_commands_stay_idle_and_sleep_ends_on_its_own_pid() {
        let mut t = Terminal::new();
        let bash = ("bash", &["bash", "-i"][..]);
        t.sweep(START, &[bash], false);
        for (i, data) in [b"a".as_slice(), b"\x1b[200~b\x1b[201~", b"echo quick\r"].iter().enumerate() {
            let at = START + (i as u64 + 1) * 100;
            t.input(at, data);
            t.read(at + 10, b"echo");
            t.sweep(at + 20, &[bash], false);
            assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, None)));
            assert_eq!(t.manager.last_output_snapshot()["shell"], Some(at + 10));
            assert_eq!(t.seat(at + 20), SeatKind::Idle);
        }
        t.input(START + 500, b"sleep 6\r");
        t.read(START + 501, b"\r\n");
        let job = t.sweep(START + 1_000, &[bash, ("sleep", &["sleep", "6"])], false).unwrap();
        for second in 1..=5 {
            assert!(!t.ended(job, 1, 10, |pid| {
                assert_eq!(pid, job.pid);
                Some(job.started_at)
            }));
            assert_eq!(t.seat(START + second * 1_000), SeatKind::Working);
        }
        assert!(t.ended(job, 1, 10, |_| Some(job.started_at + 1)));
        assert!(t.ended(job, 2, 10, |_| None));
        let ended = START + 6_500;
        t.read(ended, b"$ ");
        assert_eq!(t.seat(ended), SeatKind::Working);
        t.sweep(ended + 500, &[bash], false);
        assert_eq!(t.seat(ended + 500), SeatKind::Idle);
        assert_eq!(t.previous.as_ref().unwrap().process_status.as_deref(), Some("idle"));
        t.assert_one_finish(START + 500);
        t.input(ended + 501, b"a");
        t.read(ended + 502, b"a");
        assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, None)));
        assert_eq!(t.seat(ended + 502), SeatKind::Idle);
        t.read(ended + 510, b"nested");
        t.sweep(ended + 520, &[bash, bash], false);
        assert_eq!(t.seat(ended + 520), SeatKind::Working);
        t.read(ended + 530, b"detached");
        t.sweep(ended + 540, &[bash], true);
        assert_eq!(t.seat(ended + 540), SeatKind::Working);
    }

    #[test]
    fn replacing_npm_or_repeating_ffmpeg_never_finishes_between_children() {
        let zsh = ("zsh", &["zsh"][..]);
        let pwsh = ("pwsh.exe", &["pwsh.exe", "-NoExit"][..]);
        let ci = ("npm", &["npm", "ci"][..]);
        let build = ("npm", &["npm", "run", "build"][..]);
        let ffmpeg = ("ffmpeg", &["ffmpeg", "-i", "sample"][..]);
        for (shell, line, jobs) in [
            (zsh, b"npm ci && npm run build\r".as_slice(), vec![ci, build]),
            (pwsh, b"foreach ($f in $files) { ffmpeg -i $f }\r".as_slice(), vec![ffmpeg; 6]),
        ] {
            let mut t = Terminal::new();
            t.sweep(START, &[shell], false);
            t.input(START + 100, line);
            t.read(START + 101, b"\r\n");
            let mut at = START + 600;
            let mut previous_pid = None;
            let mut delay = 1;
            for job in jobs {
                let command = t.sweep(at, &[shell, job], false).unwrap();
                assert_ne!(previous_pid.replace(command.pid), Some(command.pid));
                assert_eq!(t.seat(at), SeatKind::Working);
                t.read(at + 400, b"progress");
                assert!(t.ended(command, delay, 10, |_| None));
                assert_eq!(t.seat(at + 500), SeatKind::Working);
                assert_eq!(t.done, 0);
                at += delay * 1_000;
                delay = (2 * delay).min(10);
            }
            // A shell launching the next program is not a return to the original prompt.
            t.sweep(at, &[shell, ("sh", &["sh", "-c", "next"])], false);
            assert_eq!(t.seat(at), SeatKind::Working);
            assert_eq!(t.done, 0);
            at += 1_000;
            let changes = t.changes.lock().unwrap().clone();
            let first = changes.iter().position(|kind| *kind == SeatKind::Working).unwrap();
            assert!(changes[first..].iter().all(|kind| *kind == SeatKind::Working));
            t.sweep(at, &[shell], false);
            assert_eq!(t.seat(at), SeatKind::Idle);
            t.assert_one_finish(START + 100);
        }
    }

    #[test]
    fn one_second_children_back_off_per_terminal_until_idle_or_enter() {
        let shell = ("zsh", &["zsh"][..]);
        let commands = [shell, ("sleep", &["sleep", "1"][..])];
        for (normal, expected) in [
            (10, &[1u64, 3, 7, 15, 25, 35, 45, 55][..]),
            (20, &[1, 3, 7, 15, 31, 51][..]),
        ] {
            let mut t = Terminal::new();
            t.input(START, b"while true; do sleep 1; done\r");
            t.read(START + 1, b"\r\n");
            let mut job = t.sweep(START + 500, &commands, false).unwrap();
            let mut last = 0;
            let mut sweeps = Vec::new();
            for second in 1..=60 {
                let elapsed = second - last;
                if elapsed >= normal || t.ended(job, elapsed, normal, |_| None) {
                    let now = START + 500 + second * 1_000;
                    job = t.sweep(now, &commands, false).unwrap();
                    assert_eq!(t.seat(now), SeatKind::Working);
                    sweeps.push(second);
                    last = second;
                }
            }
            assert_eq!(sweeps.as_slice(), expected);
            assert!(sweeps.len() <= 8);
            assert_eq!(t.done, 0);

            let mut other = Terminal::new();
            let fresh = other.sweep(START + 61_000, &commands, false).unwrap();
            assert!(!t.ended(job, 1, normal, |_| None));
            assert!(runner::command_recheck_due(
                &[(job, t.owner.shell.clone()), (fresh, other.owner.shell.clone())],
                Duration::from_secs(1), Duration::from_secs(normal), |_| None,
            ));
            t.input(START + 61_000, b"\r");
            let fresh = t.sweep(START + 61_500, &commands, false).unwrap();
            // An Enter during the OS lookup must also reset the replacement's delay.
            assert!(t.ended(fresh, 1, normal, |_| {
                t.input(START + 62_500, b"\r");
                None
            }));
            let replacement = t.sweep(START + 63_000, &commands, false).unwrap();
            assert!(t.ended(replacement, 1, normal, |_| None));
            t.sweep(START + 64_000, &[shell], false);
            t.assert_one_finish(START);
            let next = t.sweep(START + 65_000, &commands, false).unwrap();
            assert!(t.ended(next, 1, normal, |_| None));
        }
    }

    #[test]
    fn childless_powershell_and_zsh_keep_late_output_for_a_minute() {
        for (shell, command) in [
            (("powershell.exe", &["powershell.exe", "-NoExit"][..]), b"Get-ChildItem -Recurse\r".as_slice()),
            (("zsh", &["zsh"][..]), b"while true; do echo again; done\r".as_slice()),
        ] {
            let mut t = Terminal::new();
            t.sweep(START, &[shell], false);
            t.input(START + 100, command);
            assert!(t.take_wake().is_some());
            t.read(START + 1_600, b"echo");
            t.sweep(START + 1_600, &[shell], false);
            assert_eq!(t.seat(START + 1_600), SeatKind::Idle);
            t.owner.shell.note_resize(START + 2_000);
            t.read(START + 3_500, b"redraw");
            assert_eq!(t.take_wake(), None);
            assert_eq!(t.manager.session_observation("shell"), Some((t.owner.epoch, None)));
            let before_refresh = t.manager.last_output_snapshot()["shell"];
            t.read(START + 3_501, b"first result");
            assert_eq!(t.owner.activity_output(before_refresh), Some(START + 3_501));
            assert!(t.take_wake().is_some());
            t.input(START + 3_510, b"a");
            t.read(START + 3_520, b"a");
            t.sweep(START + 4_000, &[shell], false);
            assert_eq!(t.seat(START + 4_000), SeatKind::Working);
            assert_eq!(t.store.current_view("shell").unwrap().last_output_at, START + 3_501);
            for elapsed in [5_100, 40_000, 75_000] {
                t.read(START + elapsed, b"more results");
                assert_eq!(t.seat(START + elapsed), SeatKind::Working);
                assert_eq!(t.take_wake(), None);
            }
            assert_eq!(t.seat(START + 134_999), SeatKind::Working);
            assert_eq!(t.seat(START + 135_000), SeatKind::Idle);
        }
    }
}
