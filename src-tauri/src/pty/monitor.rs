use std::collections::{HashMap, HashSet};
use std::io::BufRead;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;
use std::process::Command;
#[cfg(target_os = "windows")]
use crate::util::process::CREATE_NO_WINDOW;
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use chrono::{DateTime, Datelike, Local};
use dashmap::DashMap;
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
use tauri::{AppHandle, Emitter};

use crate::commands::session_mapping::AgentSessionMapping;

use super::manager::SessionManager;

#[derive(Clone, serde::Serialize)]
pub struct PtyMetadata {
    pub session_id: String,
    pub session_epoch: u64,
    pub cwd: String,
    pub git_branch: Option<String>,
    pub process_name: Option<String>,
    pub process_status: Option<String>,
    pub process_status_at: Option<i64>,
    pub last_output_at: Option<u64>,
    pub agent_active: bool,
    pub claude_session_id: Option<String>,
    pub agent_kind: Option<String>,
    /// Current display identity. Serialized as null when no agent is present.
    pub live_agent_kind: Option<String>,
    pub agent_session_id: Option<String>,
    pub agent_session_trusted: bool,
    /// Actual process observation and agent birth, in epoch milliseconds.
    pub observed_at: Option<u64>,
    pub agent_started_at: Option<u64>,
    /// Foreground agent PID from this observation, never the shell PTY PID.
    #[serde(skip)]
    pub(crate) agent_pid: Option<u32>,
}

impl PtyMetadata {
    /// A running PTY can precede its first monitor/OSC observation. It must
    /// still appear in snapshots, with explicit absence rather than a saved mark.
    pub(crate) fn unobserved(session_id: String) -> Self {
        Self {
            session_id,
            session_epoch: 0,
            cwd: String::new(),
            git_branch: None,
            process_name: None,
            process_status: None,
            process_status_at: None,
            last_output_at: None,
            agent_active: false,
            claude_session_id: None,
            agent_kind: None,
            live_agent_kind: None,
            agent_session_id: None,
            agent_session_trusted: false,
            observed_at: None,
            agent_started_at: None,
            agent_pid: None,
        }
    }
}

fn process_status_from_observation(
    process_name: Option<&str>,
    process_started_at: Option<i64>,
    agent_active: bool,
) -> (Option<String>, Option<i64>) {
    let status = process_name.map(|name| {
        if !agent_active && is_shell_process(name) {
            "idle".to_string()
        } else {
            "working".to_string()
        }
    });
    // The OS process start time is stable across mycmux restarts. Using the
    // monitor poll time here would make every tab look newly active at once.
    let status_at = status.as_ref().and(process_started_at.filter(|value| *value > 0));
    (status, status_at)
}

#[derive(Clone, serde::Serialize)]
pub struct PtyWorkDone {
    pub session_id: String,
    pub session_epoch: u64,
    pub prev_process: String,
    pub current_process: String,
}

/// Shell processes that signal "back to idle" when the foreground switches to them.
fn is_shell_process(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    let leaf = lower.strip_suffix(".exe").unwrap_or(&lower);
    matches!(
        leaf,
        "bash" | "sh" | "zsh" | "fish" | "pwsh" | "powershell" | "cmd" | "dash" | "ksh"
    )
}

/// A close check must see children launched since the last monitor tick, without
/// publishing a partial observation as the session's regular metadata.
pub(crate) fn close_process_snapshot(
    manager: &SessionManager,
    ids: Vec<String>,
) -> HashMap<String, PtyMetadata> {
    let live_root = |id: &str| {
        if !manager.is_running(id) { return None; }
        let (epoch, _, pid) = manager.intervention_observation(id)?;
        let root = pid.filter(|&pid| pid != 0)?;
        Some((epoch, Pid::from_u32(root)))
    };
    let targets: HashMap<_, _> = ids.into_iter()
        .filter_map(|id| live_root(&id).map(|owner| (id, owner)))
        .collect();
    if targets.is_empty() { return HashMap::new(); }

    // The child PIDs are not known yet. List once without reading command lines or CWDs.
    let mut sys = System::new();
    sys.refresh_processes_specifics(
        ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().without_tasks(),
    );
    let observed_at = crate::session_state::unix_epoch_millis();
    let children = build_child_index(&sys);
    targets.into_iter().filter_map(|(id, (session_epoch, root))| {
        let foreground = deepest_child_pid(&sys, &children, root);
        let name = get_foreground_process_name(&sys, foreground).filter(|s| !s.is_empty())?;
        let agent = find_agent_descendant(&sys, &children, root);
        let status_pid = agent.map(|(_, pid)| pid).unwrap_or(foreground);
        let started_at = sys.process(status_pid)?.start_time().checked_mul(1_000)
            .and_then(|ms| i64::try_from(ms).ok());
        let (process_status, process_status_at) =
            process_status_from_observation(Some(&name), started_at, agent.is_some());
        if live_root(&id) != Some((session_epoch, root)) { return None; }
        let row = PtyMetadata {
            session_epoch,
            process_name: Some(name),
            process_status,
            process_status_at,
            agent_active: agent.is_some(),
            observed_at: Some(observed_at),
            ..PtyMetadata::unobserved(id.clone())
        };
        Some((id, row))
    }).collect()
}

// A shell switch can happen between monitor ticks. Only the process tree at
// drop time can justify using cmd quotes for a name bash would expand.
pub(crate) fn is_cmd_foreground(root: u32) -> bool {
    let mut sys = System::new();
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing());
    cmd_at_prompt(Pid::from_u32(root), &build_child_index(&sys), |pid| {
        sys.process(pid)?.name().to_str()
    })
}

fn cmd_at_prompt<'a>(
    mut pid: Pid,
    children: &HashMap<Pid, Vec<Pid>>,
    name: impl Fn(Pid) -> Option<&'a str>,
) -> bool {
    // A child of an agent or one of several siblings need not own the prompt.
    for _ in 0..=children.len() {
        let Some(shell) = name(pid).filter(|s| is_shell_process(s)) else { return false };
        let mut next = children.get(&pid).into_iter().flatten().copied()
            .filter(|id| !name(*id).is_some_and(is_system_process));
        let Some(child) = next.next() else { return shell.eq_ignore_ascii_case("cmd.exe") };
        if next.next().is_some() { return false; }
        pid = child;
    }
    false
}

/// Shared metadata store, read by the socket API and the live brief.
pub type MetadataStore = Arc<DashMap<String, PtyMetadata>>;

pub fn new_metadata_store() -> MetadataStore {
    Arc::new(DashMap::new())
}

fn preserved_agent_metadata_fields(
    previous: Option<&PtyMetadata>,
) -> (Option<String>, Option<String>, Option<String>) {
    (
        previous.and_then(|meta| meta.agent_kind.clone()),
        previous.and_then(|meta| meta.agent_session_id.clone()),
        previous.and_then(|meta| meta.claude_session_id.clone()),
    )
}

/// agy has no conversation id to report, so an earlier CLI's kind and id in the
/// same pane must not pass for its own. Hermes and Oh My Pi keep them for resume.
fn recordless_agent_metadata_fields(
    kind: detection::DetectedAgentKind,
    previous: Option<&PtyMetadata>,
) -> (Option<String>, Option<String>, Option<String>) {
    match kind {
        detection::DetectedAgentKind::Antigravity => (None, None, None),
        _ => preserved_agent_metadata_fields(previous),
    }
}

fn codex_agent_metadata_fields(
    agent_session_id: Option<String>,
    claude_session_id: Option<String>,
) -> (Option<String>, Option<String>, Option<String>) {
    (
        Some("codex".to_string()),
        agent_session_id,
        claude_session_id,
    )
}

fn grok_agent_metadata_fields(
    agent_session_id: Option<String>,
    claude_session_id: Option<String>,
) -> (Option<String>, Option<String>, Option<String>) {
    (
        Some("grok".to_string()),
        agent_session_id,
        claude_session_id,
    )
}

fn write_detected_agent_session_mapping(
    session_id: &str,
    agent_kind: &str,
    agent_session_id: &str,
) {
    let _ = crate::commands::session_mapping::write_session_mapping_file(
        session_id,
        agent_kind,
        agent_session_id,
    );
}

/// Returns true when the session file was created at/after `min_created`.
/// Used to keep the mtime-newest fallback from adopting sessions that already
/// existed before the agent process started (e.g. a long-running claude in
/// another window sharing the same CWD keeps touching its old jsonl, which
/// would otherwise win every scan and resume a stale conversation).
mod detection;
pub(crate) mod hybrid_process;
mod codex_owners;
mod codex_rollout;
mod git_branch;
mod runner;
mod shell;
mod transcripts;

use detection::*;
pub(crate) use detection::{codex_fork_source, session_id_from_args, agent_kind_from_process, build_child_index,
    find_agent_descendant, session_id_from_agent_args, DetectedAgentKind};
use codex_rollout::*;
use git_branch::*;
pub use runner::start_monitor;
pub(super) use runner::MonitorWake;
pub(super) use shell::ShellActivity;
#[cfg(test)]
pub(crate) use runner::{publish_monitor_observation, publish_monitor_observation_checked};
#[cfg(test)]
pub(crate) use runner::monitor_status_changed;
use transcripts::*;


#[cfg(test)]
mod tests;

/// Shared by every observer of one PTY; retirement invalidates it before E2 publishes.
#[derive(Clone)]
pub(crate) struct ObservationOwner {
    pub epoch: u64,
    live: Arc<Mutex<bool>>,
    shell: Arc<ShellActivity>,
    store: MetadataStore,
    id: String,
}
impl ObservationOwner {
    pub(super) fn new(epoch: u64, id: String, store: MetadataStore, shell: Arc<ShellActivity>) -> Self {
        Self { epoch, id, store, live: Arc::new(Mutex::new(true)), shell }
    }

    // Both the monitor and the store's reader can report output as activity.
    pub(super) fn activity_output(&self, output: Option<u64>) -> Option<u64> {
        self.shell.activity_output(output)
    }

    pub(crate) fn publish(&self, apply: impl FnOnce()) -> bool {
        let live = self.live.lock().unwrap_or_else(|e| e.into_inner());
        if !*live { return false; }
        apply(); true
    }
    pub(crate) fn retire(&self) {
        *self.live.lock().unwrap_or_else(|e| e.into_inner()) = false;
        self.store.remove_if(&self.id, |_, meta| meta.session_epoch == self.epoch);
    }
}
