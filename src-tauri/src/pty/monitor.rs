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
mod codex_rollout;
mod git_branch;
mod runner;
mod transcripts;

use detection::*;
pub(crate) use detection::{session_id_from_args, agent_kind_from_process, build_child_index,
    find_agent_descendant, session_id_from_agent_args, DetectedAgentKind};
use codex_rollout::*;
use git_branch::*;
pub use runner::start_monitor;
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
    store: MetadataStore,
    id: String,
}
impl ObservationOwner {
    pub(crate) fn new(epoch: u64, id: String, store: MetadataStore) -> Self { Self { epoch, id, store, live: Arc::new(Mutex::new(true)) } }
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
