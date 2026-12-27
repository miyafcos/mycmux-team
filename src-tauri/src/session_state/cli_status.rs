//! Which CLI process runs in each terminal, and the status file Claude Code (and
//! claude-codex) keeps about itself, `<config dir>/sessions/<pid>.json`.
//!
//! The thread that decides the seats calls `CliWatch::poll` every half second and
//! gets back only what changed. Status files are read, never written, and nothing
//! but the conversation's id and its status is taken from them.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use serde::Deserialize;
use serde_json::Value;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};

use super::seat_event::CliProcess;
use crate::agent_state::is_noninteractive_agent;
use crate::pty::manager::{SessionManager, TrustedAgentIdentity};
use crate::pty::monitor::{agent_kind_from_process, build_child_index, find_agent_descendant};

/// How long the last reading stands while the file cannot be read.
const HOLD_MS: u64 = 3_000;
/// Listing every process costs far more than looking at one.
const SEARCH_EVERY_MS: u64 = 2_000;
/// The values this version knows. Others are passed on and noted in `diag.log`.
const STATUSES: [&str; 4] = ["busy", "shell", "waiting", "idle"];
const WAIT_REASONS: [&str; 5] =
    ["permission prompt", "input needed", "sandbox request", "worker request", "dialog open"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ProcessId {
    pub pid: u32,
    /// Unix seconds. Tells a process from a later one with the same number.
    pub started_at: u64,
}

impl ProcessId {
    /// The form the seat's facts take. The id changes with every start.
    pub fn seat_process(self) -> CliProcess {
        CliProcess { id: format!("{}-{}", self.pid, self.started_at), started_at: self.started_at as i64 * 1_000 }
    }
}

/// What one status file says, with the values as the CLI wrote them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliReport {
    pub process: ProcessId,
    /// The conversation the process is in now.
    pub session_id: String,
    /// `None` for the first seconds, before the CLI has said.
    pub status: Option<String>,
    pub waiting_for: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CliChange {
    /// The first CLI seen in this terminal, another one than before, or `None`
    /// when it ended. What the previous one reported no longer stands.
    Process(Option<ProcessId>),
    /// `None`: the file has been unreadable for too long, so there is none.
    Report(Option<CliReport>),
}

/// One terminal to follow.
#[derive(Debug, Clone)]
pub struct CliTarget {
    pub tab: String,
    pub agent_kind: String,
    /// The terminal's first process; `None` once the terminal has ended.
    pub root_pid: Option<u32>,
    /// The CLI process a hook proved to be this terminal's.
    pub hooked: Option<ProcessId>,
}

impl CliTarget {
    /// Keep the hook's process and conversation from the same observation.
    pub fn of(manager: &SessionManager, tab: &str, agent_kind: &str) -> (Self, Option<String>) {
        let identity = manager.trusted_agent_identity(tab);
        let conversation = identity.as_ref().map(|agent| agent.session_id.clone());
        let target = Self {
            tab: tab.to_string(),
            agent_kind: agent_kind.to_string(),
            root_pid: manager
                .is_running(tab)
                .then(|| manager.get(tab).and_then(|session| session.process_id()))
                .flatten(),
            hooked: hooked_process(identity),
        };
        let hooked = target.hooked.and(conversation);
        (target, hooked)
    }
}

/// The monitor reads identities off command lines too. The process it names may
/// only be a wrapper, with the CLI and its status file under it.
fn hooked_process(identity: Option<TrustedAgentIdentity>) -> Option<ProcessId> {
    identity
        .filter(|agent| agent.from_hook)
        .map(|agent| ProcessId { pid: agent.agent_pid, started_at: agent.agent_started_at })
}

/// What the watcher asks the OS. Tests answer it from a table.
pub trait Processes {
    /// The start time of a process that is running, in Unix seconds.
    fn started_at(&mut self, pid: u32) -> Option<u64>;
    /// Takes a new list of all processes, for `below` and `agent_below`.
    fn refresh(&mut self);
    /// `root` and everything under it, nearest first.
    fn below(&self, root: u32) -> Vec<u32>;
    /// The parent of a process in the last list.
    fn parent(&self, _pid: u32) -> Option<u32> {
        None
    }
    /// The kind and command line of a process in the last list that is an AI CLI.
    fn cli_command(&self, _pid: u32) -> Option<(&'static str, Vec<String>)> {
        None
    }
    /// For each process, the config folders its status file may be in.
    fn config_dirs(&mut self, pids: &[u32]) -> Vec<Vec<PathBuf>>;
    /// The AI CLI under `root`, as the process monitor tells them apart.
    fn agent_below(&self, root: u32) -> Option<u32>;
}

#[derive(Default)]
struct Followed {
    process: Option<ProcessId>,
    file: Option<PathBuf>,
    /// This process has written a status file, so only its own is looked for.
    had_file: bool,
    stamp: Option<(Option<SystemTime>, u64)>,
    report: Option<CliReport>,
    failing_since: Option<u64>,
}

/// The searching one poll does, for all the tabs that lack something.
struct Round {
    due: bool,
    searched: bool,
    listed: bool,
}

#[derive(Default)]
pub struct CliWatch<P: Processes = OsProcesses> {
    processes: P,
    tabs: HashMap<String, Followed>,
    /// Unknown values already written to `diag.log`.
    logged: HashSet<String>,
    /// One time for all tabs: CLIs that ended at different moments must not each
    /// list every process.
    search_at: u64,
}

impl<P: Processes> CliWatch<P> {
    #[cfg(test)]
    pub(super) fn with(processes: P) -> Self {
        Self { processes, tabs: HashMap::new(), logged: HashSet::new(), search_at: 0 }
    }

    #[cfg(test)]
    pub(super) fn processes_mut(&mut self) -> &mut P {
        &mut self.processes
    }

    /// A hook or the monitor may confirm the conversation after the last file change.
    pub(super) fn report(&self, tab: &str) -> Option<&CliReport> {
        self.tabs.get(tab)?.report.as_ref()
    }

    /// A cached value kept through a failed read cannot confirm an idle CLI.
    pub(super) fn confirmed_idle(&self, tab: &str, id: &str) -> Option<&CliReport> {
        let followed = self.tabs.get(tab)?;
        followed.report.as_ref().filter(|report| {
            followed.failing_since.is_none() && report.session_id == id && report.status.as_deref() == Some("idle")
        })
    }

    pub(super) fn command(&self, tab: &str) -> Option<(&'static str, Vec<String>)> {
        self.processes.cli_command(self.tabs.get(tab)?.process?.pid)
    }

    /// Whether the tab's CLI may have been started with something to do. A text that
    /// could be a prompt is enough, and so is not knowing the command line.
    pub(super) fn may_have_prompt(&self, tab: &str) -> bool {
        let Some((kind, args)) = self.command(tab) else {
            return true;
        };
        let program = args.first().map(|program| program.to_ascii_lowercase()).unwrap_or_default();
        let leaf = program.rsplit(['/', '\\']).next().unwrap_or_default().trim_end_matches(".exe");
        // `node cli.js …`: the script's own path may hold a space or a Japanese name.
        let own = if matches!(leaf, "node" | "bun") { 2 } else { 1 };
        let claude = matches!(kind, "claude" | "claude-codex");
        let mut args = args.iter().skip(own).map(String::as_str).peekable();
        let mut options = true;
        while let Some(arg) = args.next() {
            if options && arg.starts_with('-') {
                if arg == "--" {
                    options = false;
                } else if claude && matches!(arg,
                    "--add-dir" | "--allowedTools" | "--allowed-tools" | "--disallowedTools"
                    | "--disallowed-tools" | "--betas" | "--file" | "--mcp-config" | "--tools"
                ) {
                    while args.next_if(|value| !value.starts_with('-')).is_some() {}
                } else if matches!(arg, "--model" | "--resume" | "-r" | "--session-id")
                    || kind == "codex" && matches!(arg,
                        "-C" | "--cd" | "--add-dir" | "-c" | "--config" | "-i" | "--image" | "-m"
                        | "-p" | "--profile" | "-s" | "--sandbox" | "-a" | "--ask-for-approval"
                        | "--enable" | "--disable" | "--remote" | "--remote-auth-token-env" | "--env" | "--local-provider"
                    )
                    || claude && matches!(arg,
                        "--agent" | "--agents" | "--append-system-prompt" | "--append-system-prompt-file"
                        | "--autocompact" | "--cloud" | "-d" | "--debug" | "--debug-file" | "--effort"
                        | "--environment" | "--fallback-model" | "--from-pr" | "--input-format" | "--json-schema"
                        | "--max-budget-usd" | "-n" | "--name" | "--output-format" | "--permission-mode"
                        | "--permission-prompts" | "--plugin-dir" | "--plugin-url" | "--prompt-suggestions"
                        | "--remote-control" | "--remote-control-session-name-prefix" | "--setting-sources"
                        | "--settings" | "--system-prompt" | "--system-prompt-file" | "--system-prompt-snapshot"
                        | "--teleport" | "-w" | "--worktree"
                    )
                {
                    args.next_if(|value| !value.starts_with('-'));
                }
                // A value after '=' was part of the option itself.
                continue;
            }
            if !arg.is_ascii() || arg.contains(char::is_whitespace) {
                return true;
            }
        }
        false
    }

    /// The PC slept, so the next poll does not wait to look for processes.
    pub fn look_again(&mut self) {
        self.search_at = 0;
    }

    /// What changed since the last call. A tab left out of `targets` is forgotten.
    /// `now` is `watchdog::awake_ms()`, so that no wait here runs out while the PC
    /// sleeps or because its clock was set.
    pub fn poll(&mut self, targets: &[CliTarget], now: u64) -> Vec<(String, CliChange)> {
        self.tabs.retain(|tab, _| targets.iter().any(|target| &target.tab == tab));
        let mut round = Round { due: now >= self.search_at, searched: false, listed: false };
        let mut changes = Vec::new();
        for target in targets {
            let mut followed = self.tabs.remove(&target.tab).unwrap_or_default();
            let new = self.follow(target, &mut followed, &mut round, now);
            changes.extend(new.into_iter().map(|change| (target.tab.clone(), change)));
            self.tabs.insert(target.tab.clone(), followed);
        }
        if round.searched {
            self.search_at = now + SEARCH_EVERY_MS;
        }
        changes
    }

    fn follow(&mut self, target: &CliTarget, followed: &mut Followed, round: &mut Round, now: u64) -> Vec<CliChange> {
        let before = followed.process;
        let writes_files = matches!(target.agent_kind.as_str(), "claude" | "claude-codex");
        let mut found = match target.root_pid {
            Some(_) => target
                .hooked
                .filter(|id| self.running(*id))
                .or_else(|| before.filter(|id| self.running(*id))),
            None => None,
        };
        if found != before {
            *followed = Followed::default();
        }
        let lacking = found.is_none() || (writes_files && followed.file.is_none());
        if let Some(root) = target.root_pid.filter(|_| lacking && round.due) {
            round.searched = true;
            if writes_files {
                match found.filter(|id| followed.had_file || target.hooked == Some(*id)) {
                    Some(id) => {
                        let dirs = self.processes.config_dirs(&[id.pid]);
                        followed.file = dirs.first().and_then(|dirs| file_of(id, dirs));
                    }
                    // A process without a file may be a wrapper in front of the CLI.
                    None => {
                        self.list(&mut round.listed);
                        if let Some((id, file)) = self.file_below(root) {
                            found = Some(id);
                            followed.file = Some(file);
                        }
                    }
                }
            }
            if found.is_none() {
                self.list(&mut round.listed);
                found = self
                    .processes
                    .agent_below(root)
                    .filter(|pid| self.cli_tree(root).contains(pid))
                    .and_then(|pid| self.id_of(pid));
            }
        }

        let mut changes = Vec::new();
        if found != before {
            changes.push(CliChange::Process(found));
        }
        followed.process = found;
        let reported = followed.report.clone();
        self.read(followed, now);
        if followed.report != reported {
            changes.push(CliChange::Report(followed.report.clone()));
        }
        changes
    }

    fn read(&mut self, followed: &mut Followed, now: u64) {
        let (Some(id), Some(file)) = (followed.process, followed.file.as_deref()) else {
            return;
        };
        let stamp = std::fs::metadata(file).ok().map(|meta| (meta.modified().ok(), meta.len()));
        if stamp.is_some() && stamp == followed.stamp {
            followed.failing_since = None;
        } else if let Some((report, unknown)) = read_report(file, id) {
            followed.stamp = stamp;
            followed.had_file = true;
            followed.failing_since = None;
            followed.report = Some(report);
            if let Some(unknown) = unknown {
                if self.logged.insert(unknown.clone()) {
                    crate::diag_warn!("seat", "unknown value in a CLI status file: {unknown}");
                }
            }
        } else if now.saturating_sub(*followed.failing_since.get_or_insert(now)) >= HOLD_MS {
            followed.file = None;
            followed.stamp = None;
            followed.failing_since = None;
            followed.report = None;
        }
    }

    fn running(&mut self, id: ProcessId) -> bool {
        self.processes.started_at(id.pid) == Some(id.started_at)
    }

    fn id_of(&mut self, pid: u32) -> Option<ProcessId> {
        self.processes.started_at(pid).map(|started_at| ProcessId { pid, started_at })
    }

    /// One list of processes serves every tab of a poll.
    fn list(&mut self, listed: &mut bool) {
        if !std::mem::replace(listed, true) {
            self.processes.refresh();
        }
    }

    /// `root` and everything under it, nearest first. A one-shot run such as
    /// `claude -p` is a job, not the terminal's CLI, though it writes a status
    /// file too: it is left out, with everything it started.
    fn cli_tree(&self, root: u32) -> Vec<u32> {
        let mut jobs = HashSet::new();
        let mut pids = self.processes.below(root);
        // Parents come before their children in the list.
        pids.retain(|&pid| {
            let job = self.processes.parent(pid).is_some_and(|parent| jobs.contains(&parent))
                || self
                    .processes
                    .cli_command(pid)
                    .is_some_and(|(kind, args)| is_noninteractive_agent(kind, &args));
            if job {
                jobs.insert(pid);
            }
            !job
        });
        pids
    }

    /// The nearest process under the terminal that has a status file of its own.
    fn file_below(&mut self, root: u32) -> Option<(ProcessId, PathBuf)> {
        let pids = self.cli_tree(root);
        let dirs = self.processes.config_dirs(&pids);
        pids.into_iter().zip(dirs).find_map(|(pid, dirs)| {
            let id = self.id_of(pid)?;
            Some((id, file_of(id, &dirs)?))
        })
    }
}

/// Only `<pid>.json`: the folder also holds key files, which are never opened.
fn file_of(process: ProcessId, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .map(|dir| dir.join("sessions").join(format!("{}.json", process.pid)))
        .find(|file| read_report(file, process).is_some())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatusFile {
    pid: u32,
    session_id: String,
    #[serde(default)]
    proc_start: Value,
    started_at: Option<u64>,
    status: Option<String>,
    waiting_for: Option<String>,
    version: Option<String>,
}

/// Windows writes the process start as the OS's own 100 ns ticks since 1601.
/// Where the form is another one, the file has to be written after the process
/// started, which rules out one left by an earlier process with the same number.
fn belongs_to(file: &StatusFile, process: ProcessId) -> bool {
    const SMALLEST_TICKS: u64 = 100_000_000_000_000_000;
    const UNIX_EPOCH_SECS: u64 = 11_644_473_600;
    if file.pid != process.pid {
        return false;
    }
    let ticks = match &file.proc_start {
        Value::String(text) => text.parse().ok(),
        other => other.as_u64(),
    };
    match ticks.filter(|ticks| *ticks >= SMALLEST_TICKS) {
        Some(ticks) => (ticks / 10_000_000 - UNIX_EPOCH_SECS).abs_diff(process.started_at) <= 1,
        None => file.started_at.is_some_and(|at| at / 1_000 >= process.started_at),
    }
}

/// The file's report if it is about `process`, and the name of a value this
/// version does not know.
fn read_report(path: &Path, process: ProcessId) -> Option<(CliReport, Option<String>)> {
    let file: StatusFile = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    if file.session_id.trim().is_empty() || !belongs_to(&file, process) {
        return None;
    }
    let unknown = match (file.status.as_deref(), file.waiting_for.as_deref()) {
        (Some(status), _) if !STATUSES.contains(&status) => Some(("status", status)),
        (Some("waiting"), Some(reason)) if !WAIT_REASONS.contains(&reason) => Some(("waitingFor", reason)),
        _ => None,
    }
    .map(|(field, value)| {
        let version = file.version.as_deref().unwrap_or("?");
        format!("{field}={} version={}", plain(value), plain(version))
    });
    let report = CliReport {
        process,
        session_id: file.session_id,
        status: file.status,
        waiting_for: file.waiting_for,
    };
    Some((report, unknown))
}

/// A short name that is safe to write to the log.
fn plain(value: &str) -> String {
    value
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || " _-.".contains(*c))
        .take(32)
        .collect()
}

/// The OS's process table.
#[derive(Default)]
pub struct OsProcesses {
    system: System,
    children: HashMap<Pid, Vec<Pid>>,
    /// A process on Windows keeps its environment for life, so each is read only
    /// once. Elsewhere a script can set the folder and then become the CLI under
    /// the same number, so only a folder that was found is kept.
    folders: HashMap<ProcessId, Vec<PathBuf>>,
}

impl Processes for OsProcesses {
    fn started_at(&mut self, pid: u32) -> Option<u64> {
        running_since(pid)
    }

    fn refresh(&mut self) {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().with_cmd(UpdateKind::OnlyIfNotSet),
        );
        self.children = build_child_index(&self.system);
        self.folders.retain(|id, _| self.system.process(Pid::from_u32(id.pid)).is_some());
    }

    fn below(&self, root: u32) -> Vec<u32> {
        let mut found = vec![root];
        let mut seen = HashSet::from([root]);
        let mut next = 0;
        while let Some(&parent) = found.get(next) {
            next += 1;
            for child in self.children.get(&Pid::from_u32(parent)).into_iter().flatten() {
                if seen.insert(child.as_u32()) {
                    found.push(child.as_u32());
                }
            }
        }
        found
    }

    fn parent(&self, pid: u32) -> Option<u32> {
        self.system.process(Pid::from_u32(pid))?.parent().map(Pid::as_u32)
    }

    fn cli_command(&self, pid: u32) -> Option<(&'static str, Vec<String>)> {
        let kind = agent_kind_from_process(&self.system, Pid::from_u32(pid))?.display_kind();
        let process = self.system.process(Pid::from_u32(pid))?;
        Some((kind, process.cmd().iter().map(|arg| arg.to_string_lossy().into_owned()).collect()))
    }

    fn config_dirs(&mut self, pids: &[u32]) -> Vec<Vec<PathBuf>> {
        let mut unkept = HashMap::new();
        let ids: Vec<Option<ProcessId>> = pids
            .iter()
            .map(|&pid| running_since(pid).map(|started_at| ProcessId { pid, started_at }))
            .collect();
        let unread: Vec<ProcessId> = ids.iter().flatten().filter(|id| !self.folders.contains_key(id)).copied().collect();
        if !unread.is_empty() {
            let unread_pids: Vec<Pid> = unread.iter().map(|id| Pid::from_u32(id.pid)).collect();
            // A list of its own, so that whole environments are dropped on return.
            let mut probe = System::new();
            probe.refresh_processes_specifics(
                ProcessesToUpdate::Some(&unread_pids),
                true,
                ProcessRefreshKind::nothing().with_environ(UpdateKind::Always),
            );
            let usual: Vec<PathBuf> = ["claude", "claude-codex"]
                .into_iter()
                .filter_map(crate::test_profile::agent_projects_dir)
                .filter_map(|projects| projects.parent().map(Path::to_path_buf))
                .collect();
            for id in unread {
                if let Some(process) = probe.process(Pid::from_u32(id.pid)) {
                    match config_dir_in(process.environ()) {
                        Some(dir) => self.folders.insert(id, vec![dir]),
                        None if cfg!(windows) => self.folders.insert(id, usual.clone()),
                        None => unkept.insert(id, usual.clone()),
                    };
                }
            }
        }
        ids.iter()
            .map(|id| id.and_then(|id| self.folders.get(&id).or_else(|| unkept.get(&id)).cloned()).unwrap_or_default())
            .collect()
    }

    fn agent_below(&self, root: u32) -> Option<u32> {
        find_agent_descendant(&self.system, &self.children, Pid::from_u32(root)).map(|(_, pid)| pid.as_u32())
    }
}

fn config_dir_in(environ: &[OsString]) -> Option<PathBuf> {
    environ.iter().find_map(|entry| {
        let (name, value) = entry.to_str()?.split_once('=')?;
        (name.eq_ignore_ascii_case("CLAUDE_CONFIG_DIR") && !value.is_empty()).then(|| PathBuf::from(value))
    })
}

/// Windows answers for one process directly; `sysinfo` would list them all.
#[cfg(windows)]
fn running_since(pid: u32) -> Option<u64> {
    use windows::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
    use windows::Win32::System::Threading::{
        GetExitCodeProcess, GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    // SAFETY: the handle is used only here and closed before returning; every
    // out parameter points at a local of the type the call writes.
    unsafe {
        let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
        let mut code = 0u32;
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let running = GetExitCodeProcess(handle, &mut code).is_ok()
            && code == STILL_ACTIVE.0 as u32
            && GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user).is_ok();
        let _ = CloseHandle(handle);
        let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
        // The same whole Unix seconds as `sysinfo`, which the hooks use.
        running.then(|| (ticks / 10_000_000).checked_sub(11_644_473_600)).flatten()
    }
}

#[cfg(not(windows))]
fn running_since(pid: u32) -> Option<u64> {
    use sysinfo::ProcessStatus::{Dead, Zombie};
    let pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
    system
        .process(pid)
        .filter(|process| !matches!(process.status(), Dead | Zombie))
        .map(|process| process.start_time())
        .filter(|started_at| *started_at > 0)
}

#[cfg(test)]
#[path = "cli_status_tests.rs"]
mod tests;
