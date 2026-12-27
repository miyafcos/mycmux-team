//! Live transcript summaries and fail-closed intervention support.
//!
//! This module deliberately does not use the analytics database. A live brief
//! is rebuilt from the mapped transcript and is considered writable only while
//! its source, binding and PTY input revision all still match.

mod adapter;
mod display_records;
pub(crate) use display_records::{enabled as reads_live_records, init_display_records};
#[cfg(test)]
pub(crate) use display_records::LIVE_FOR_TEST;
mod archive_images;
pub(crate) mod world_state;
pub(crate) mod archive_projection;
pub(crate) mod archive_scan;
pub(crate) mod archive;
pub(crate) mod archive_commands;
mod autonomy;
#[cfg(test)]
mod autonomy_tests;
#[cfg(test)]
mod fix4_tests;
#[cfg(test)]
mod fix5_tests;
#[cfg(test)]
mod fix6_tests;
#[cfg(test)]
pub(crate) mod hook_tests;
mod excerpt;
pub(crate) mod excerpt_ja;
pub(crate) mod intervene;
pub(crate) mod message_send;
mod native_ids;
mod reducer;
pub(crate) mod naming;
mod telemetry;
// What a record says for the seat, for dormancy and for resuming.
pub(crate) mod record_failure;
pub(crate) mod record_lookup;
#[cfg_attr(not(test), allow(dead_code))] // The list of cut-off conversations calls it.
pub(crate) mod midway;
pub(crate) mod seat_reader;
pub(crate) mod waiting_work;

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dashmap::DashMap;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, State};
use uuid::Uuid;

use crate::commands::session_mapping::{agent_mappings_for_ids, AgentSessionMapping};
use crate::history::{IngestInput, JournalEvent};
use crate::pty::manager::SessionManager;
use crate::pty::monitor::MetadataStore;
use crate::AppState;

pub use autonomy::SessionAutonomy;
pub(crate) use adapter::HistoryState;
pub use adapter::{AgentAdapter, ByteRange, SemanticEventEnvelope, SemanticEventKind, UserMessageKind};
pub(crate) use excerpt::ContextExcerpt;
pub use intervene::{InterventionAction, InterventionExpectation, InterventionResult};
pub use reducer::{LiveBriefReducer, PendingInputKind, PendingOption};
pub use telemetry::AgentTelemetry;

const EVENT_NAME: &str = "livebrief://update";
const MAX_BOOTSTRAP_BYTES: u64 = 32 * 1024 * 1024;
const MAX_LINE_BYTES: usize = 1024 * 1024;
const RING_CAPACITY: usize = 200;
/// A message folded from Grok's chunks stops growing here.
const MAX_FOLDED_BYTES: usize = 256 * 1024;
const FOLD_OMITTED: &str = "\n（長いため途中までです。続きは端末で確認してください）";
const DEFAULT_EVENT_LIMIT: usize = 50;
const MIN_EVENT_LIMIT: usize = 8;
/// Turn-mark restore only ever needs the prompts that can still be on screen,
/// so it reads a much smaller tail than a full livebrief bootstrap.
const MAX_PROMPT_SCAN_BYTES: u64 = 8 * 1024 * 1024;
/// Matches `MAX_TURN_MARKS_PER_SESSION` on the frontend: more prompts than
/// that could never all hold a mark anyway.
const MAX_RESTORED_PROMPTS: usize = 200;
const HISTORY_FLUSH_EVENTS: usize = 2_048;
const REFRESH_MIN_INTERVAL: Duration = Duration::from_millis(500);
/// How long the sweep thread parks between checks while nobody is subscribed.
/// `subscribe` unparks it, so a returning subscriber never waits this long.
const SWEEP_IDLE_PARK: Duration = Duration::from_secs(30);
/// A sweep that has not finished a refresh for this long is idle: the once-a-
/// second loop is parked, so an event poll refreshes once itself (see `events`).
const SWEEP_IDLE_GRACE: Duration = Duration::from_secs(5);

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveBinding {
    pub pty_session_id: String,
    pub agent_session_id: String,
    pub agent_kind: String,
    pub pty_instance_id: String,
    pub pty_generation: u64,
    pub source_revision: u64,
    pub pty_input_revision: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionBrief {
    #[serde(flatten)]
    pub binding: LiveBinding,
    pub task: Option<String>,
    /// The most recent instruction on its own, without the folded task history.
    pub latest_instruction: Option<String>,
    pub task_source_event_ids: Vec<String>,
    /// Bounded operator-event references used only by automatic naming. The
    /// generic task/latest instruction still exclude Answer and Ack.
    #[serde(default)]
    pub naming_source_event_ids: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub naming_plan: Option<naming::NamingPlan>,
    pub activity_kind: Option<String>,
    pub activity_text: Option<String>,
    pub activity_source_event_id: Option<String>,
    pub checkpoint: Option<String>,
    pub checkpoint_evidence_event_ids: Vec<String>,
    pub pending_input_kind: Option<PendingInputKind>,
    pub pending_prompt: Option<String>,
    pub pending_options: Vec<PendingOption>,
    pub prompt_event_id: Option<String>,
    pub prompt_hash: Option<String>,
    pub event_seq: u64,
    pub operational_state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub autonomy: Option<SessionAutonomy>,
    pub telemetry_health: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry_detail: Option<String>,
    pub last_event_at: Option<i64>,
    pub last_successful_read_at: Option<i64>,
    pub updated_at: i64,
    pub service_epoch: String,
    pub brief_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub telemetry: Option<AgentTelemetry>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveBriefUpdate {
    pub brief: LiveSessionBrief,
}

/// Text-free read success proof. Semantic revision and phone payloads stay unchanged.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all="camelCase")]
pub struct LiveReadObservation {
    #[serde(flatten)]
    pub binding: LiveBinding,
    pub last_successful_read_at: i64,
    pub service_epoch: String,
}

/// Tail of the semantic event ring for one session. Read straight out of the
/// cache the refresh thread already maintains; it never triggers a re-read.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveSessionEvents {
    pub pty_session_id: String,
    pub brief_revision: u64,
    pub telemetry_health: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_observation: Option<LiveReadObservation>,
    pub events: Vec<SemanticEventEnvelope>,
    /// The conversation has records before the first event returned here.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub older_omitted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    presend_reply_source: Option<crate::ai::presend::PresendReplySource>,
}

/// One prompt the operator typed, as recorded in the transcript.
///
/// Turn-mark restore matches these against the terminal buffer an agent
/// redrew, so the payload is the raw prompt text and nothing else.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptPrompt {
    pub text: String,
    pub occurred_at: i64,
}

#[derive(Clone, Debug)]
struct TailCursor {
    path: PathBuf,
    file_identity: String,
    stream_generation: u64,
    read_offset: u64,
    committed_offset: u64,
    pending_bytes: Vec<u8>,
    committed_anchor: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct AgentProcessIdentity {
    pid: u32,
    started_at_seconds: u64,
}

impl From<&crate::pty::manager::TrustedAgentIdentity> for AgentProcessIdentity {
    fn from(identity: &crate::pty::manager::TrustedAgentIdentity) -> Self {
        Self { pid: identity.agent_pid, started_at_seconds: identity.agent_started_at }
    }
}

#[derive(Clone, Debug)]
pub(crate) struct SessionSnapshot {
    brief: LiveSessionBrief,
    cursor: TailCursor,
    adapter: AgentAdapter,
    reducer: LiveBriefReducer,
    events: VecDeque<SemanticEventEnvelope>,
    agent_process: Option<AgentProcessIdentity>,
    agent_process_cutoff: Option<i64>,
}

pub(crate) struct CachedAttentionSession {
    pub brief: LiveSessionBrief,
    pub file_changes: Vec<(String, String)>,
    pub question_excerpt: Option<String>,
}

#[derive(Default)]
struct ServiceState {
    // Only the refresh reader holds a second reference, for the duration
    // of I/O. Subscribers receive LiveSessionBrief or bounded event views.
    sessions: Arc<HashMap<String, SessionSnapshot>>,
    brief_revision: u64,
    refresh_in_progress: bool,
    last_refresh_started_at: Option<Instant>,
    last_refresh_finished_at: Option<std::time::Instant>,
    presend_shared_through: HashMap<String, i64>,
}

impl ServiceState {
    fn sessions_mut(&mut self) -> &mut HashMap<String, SessionSnapshot> {
        Arc::make_mut(&mut self.sessions)
    }

    fn observe_presend_overlap(&mut self, now: i64) {
        let mut seen = HashSet::new();
        for snapshot in self.sessions.values() {
            let binding = &snapshot.brief.binding;
            if binding.pty_generation == 0 || binding.agent_session_id.is_empty()
                || snapshot.brief.operational_state == "ended"
            {
                continue;
            }
            if !seen.insert(&binding.agent_session_id) {
                let cutoff = self.presend_shared_through.entry(binding.agent_session_id.clone()).or_insert(now);
                *cutoff = (*cutoff).max(now);
            }
        }
    }

    fn finish_presend_scan(&mut self, session_ids: &[String], now: i64) {
        // Keep the overlap through the sweep that first removes a departed writer.
        self.observe_presend_overlap(now);
        let active: HashSet<_> = session_ids.iter().filter_map(|id| self.sessions.get(id))
            .map(|snapshot| &snapshot.brief.binding.agent_session_id).collect();
        self.presend_shared_through.retain(|id, _| active.contains(id));
    }
}

fn presend_snapshot_recent(state: &ServiceState) -> bool {
    state.last_refresh_finished_at.is_some_and(|at| at.elapsed() <= SWEEP_IDLE_GRACE)
}

fn presend_reply_source(state: &ServiceState, session_id: &str) -> Option<crate::ai::presend::PresendReplySource> {
    let snapshot = state.sessions.get(session_id)?;
    let brief = &snapshot.brief;
    let binding = &brief.binding;
    if brief.telemetry_health != "live" || brief.operational_state == "ended"
        || binding.pty_generation == 0 || binding.agent_kind.is_empty() || binding.agent_session_id.is_empty()
    {
        return None;
    }
    // History views can prefer the newest binding for a shared transcript.
    // A pre-send request cannot attribute its reply to either writer.
    if state.sessions.iter().any(|(id, other)| {
        let other_binding = &other.brief.binding;
        id != session_id && other.brief.operational_state != "ended"
            && other_binding.agent_session_id == binding.agent_session_id
            && other_binding.pty_generation > 0
    }) {
        return None;
    }
    let (last, text) = snapshot.events.iter().rev().find_map(|event| match &event.kind {
        SemanticEventKind::AgentMessage { text } => Some((event, text)),
        _ => None,
    })?;
    let occurred_at = snapshot.adapter.presend_reply_time(last)?;
    if state.presend_shared_through.get(&binding.agent_session_id)
        .is_some_and(|cutoff| occurred_at <= (*cutoff).max(0) as u64)
    {
        return None;
    }
    Some(crate::ai::presend::PresendReplySource {
        pty_generation: binding.pty_generation,
        agent_kind: binding.agent_kind.clone(),
        agent_session_id: binding.agent_session_id.clone(),
        occurred_at,
        event_id: last.event_id.clone(),
        source_revision: last.source_revision,
        source_byte_start: last.source_byte_start,
        source_byte_end: last.source_byte_end,
        file_generation: snapshot.cursor.stream_generation,
        // A bootstrap after rotation can reuse the generation and byte window.
        content_digest: sha256_hex(text.as_bytes()),
    })
}

#[cfg(test)]
mod presend_reply_tests {
    use super::*;

    fn with_reply(pty: &str, record: &str) -> SessionSnapshot {
        with_reply_at(pty, record, 0, 7, 1)
    }

    fn with_reply_at(pty: &str, record: &str, start: u64, generation: u64, revision: u64) -> SessionSnapshot {
        let binding = LiveBinding {
            pty_session_id: pty.into(), agent_kind: "claude".into(), agent_session_id: "toy-conversation".into(),
            pty_instance_id: pty.into(), pty_generation: generation, source_revision: revision, pty_input_revision: 0,
        };
        let mut snapshot = unavailable_snapshot(binding, "unavailable", "toy-service");
        snapshot.adapter = AgentAdapter::new("claude").unwrap();
        snapshot.brief.telemetry_health = "live".into();
        snapshot.brief.operational_state = "working".into();
        snapshot.events.extend(snapshot.adapter.decode_record(
            record, ByteRange { start, end: start + record.len() as u64 }, revision,
        ).unwrap());
        assert!(snapshot.events.iter().any(|item| matches!(item.kind, SemanticEventKind::AgentMessage { .. })));
        snapshot
    }

    impl LiveBriefService {
        pub(crate) fn cache_presend_fixture_record(&self, pty: &str, record: &str, start: u64, revision: u64, file_generation: u64) {
            let generation = self.manager.session_observation(pty).unwrap().0;
            let mut snapshot = with_reply_at(pty, record, start, generation, revision);
            snapshot.cursor.stream_generation = file_generation;
            let mut state = self.state.lock().unwrap();
            state.sessions_mut().insert(pty.into(), snapshot);
            state.last_refresh_finished_at = Some(std::time::Instant::now());
        }
    }

    #[test]
    fn l5_fix2_departed_writer_does_not_leave_its_reply_with_the_survivor() {
        let from_shared_period = r#"{"type":"assistant","uuid":"from-b","timestamp":"2026-11-24T01:00:00Z","message":{"content":[{"type":"text","text":"synthetic reply from second tab"}]}}"#;
        let from_sole_period = r#"{"type":"assistant","uuid":"from-a","timestamp":"2026-11-24T01:00:02Z","message":{"content":[{"type":"text","text":"synthetic reply from remaining tab"}]}}"#;
        let mut state = ServiceState::default();
        state.sessions_mut().insert("first".into(), with_reply("first", from_shared_period));
        state.sessions_mut().insert("second".into(), with_reply("second", from_shared_period));
        assert!(presend_reply_source(&state, "first").is_none());

        let observed = chrono::DateTime::parse_from_rfc3339("2026-11-24T01:00:01Z").unwrap().timestamp_millis();
        state.finish_presend_scan(&["first".into()], observed);
        state.sessions_mut().remove("second");
        assert!(presend_reply_source(&state, "first").is_none(), "closing the second tab proved no writer");
        state.sessions_mut().insert("first".into(), with_reply("first", from_sole_period));
        state.finish_presend_scan(&["first".into()], observed + 2_000);
        assert!(presend_reply_source(&state, "first").is_some(), "a newer reply followed the sole-owner observation");
    }

    #[test]
    fn l5_fix2_distinguishes_replies_with_the_same_recorded_timestamp() {
        let old = r#"{"type":"assistant","uuid":"toy-old","timestamp":"2026-11-24T01:00:00Z","message":{"content":[{"type":"text","text":"first synthetic reply"}]}}"#;
        let new = r#"{"type":"assistant","uuid":"toy-new","timestamp":"2026-11-24T01:00:00Z","message":{"content":[{"type":"text","text":"other synthetic reply"}]}}"#;
        let mut state = ServiceState::default();
        state.sessions_mut().insert("first".into(), with_reply("first", old));
        let before = presend_reply_source(&state, "first").unwrap();
        state.sessions_mut().insert("first".into(), with_reply("first", new));
        let after = presend_reply_source(&state, "first").unwrap();
        assert_eq!(before.occurred_at, after.occurred_at);
        assert_ne!(before, after, "equal times must not make different replies interchangeable");
    }


    #[test]
    fn l5_fix3_reply_requires_the_writer_of_the_record_between_sweeps() {
        let record = r#"{"type":"assistant","uuid":"from-b","timestamp":"2026-11-24T01:00:00Z","message":{"content":[{"type":"text","text":"synthetic reply from second tab"}]}}"#;
        for second_writes in [true, false] {
            let manager = Arc::new(SessionManager::new());
            let metadata = crate::pty::monitor::new_metadata_store();
            let service = LiveBriefService::new(manager.clone(), metadata.clone());
            let install = |id: &str, pid, event: &str| {
                manager.install_fixture_owner(id, pid, Duration::ZERO, metadata.clone());
                let epoch = manager.session_observation(id).unwrap().0;
                let identity = crate::pty::manager::TrustedAgentIdentity {
                    session_epoch: epoch, kind: "claude".into(), session_id: "toy-conversation".into(),
                    agent_pid: pid, agent_started_at: 9, from_hook: true,
                };
                manager.remember_hook_identity(id, identity, Some(event));
                epoch
            };
            let epoch = install("first", 41, if second_writes { "from-a" } else { "from-b" });
            {
                let mut state = service.state.lock().unwrap();
                state.finish_presend_scan(&["first".into()], 1);
                state.last_refresh_finished_at = Some(std::time::Instant::now());
            }
            if second_writes {
                install("second", 42, "from-b");
                assert_eq!(manager.iter_pids().len(), 2);
                assert_eq!(manager.trusted_agent_identity("second").unwrap().session_id, "toy-conversation");
                manager.kill("second").unwrap();
            }
            let mut snapshot = with_reply("first", record);
            snapshot.brief.binding.pty_generation = epoch;
            {
                let mut state = service.state.lock().unwrap();
                state.sessions_mut().insert("first".into(), snapshot);
                state.finish_presend_scan(&["first".into()], 2);
                state.last_refresh_finished_at = Some(std::time::Instant::now());
            }
            let batch = service.events_with_presend_source(&["first".into()], 10, true).pop().unwrap();
            assert_eq!(manager.iter_pids().len(), 1);
            assert_eq!(batch.presend_reply_source.is_some(), !second_writes, "second_writes={second_writes}");
            assert_eq!(service.presend_reply_source("first"), batch.presend_reply_source);
        }
    }

    #[test]
    fn l5_fix2_transcript_warning_omits_the_path() {
        let synthetic_path = Path::new("sample/person@example.test/conversation.jsonl");
        assert_eq!(skipped_line_warning(synthetic_path, 0), None);
        assert_eq!(skipped_line_warning(synthetic_path, 3).as_deref(), Some("skipped 3 malformed transcript line(s)"));
    }

    #[test]
    fn presend_excerpt_requires_a_recorded_time_and_an_unshared_conversation() {
        let untimed = r#"{"type":"assistant","uuid":"toy-old","message":{"content":[{"type":"text","text":"old synthetic reply"}]}}"#;
        let timed = r#"{"type":"assistant","uuid":"toy-new","timestamp":"2026-11-24T01:00:00Z","message":{"content":[{"type":"text","text":"fresh synthetic reply"}]}}"#;
        let mut state = ServiceState::default();
        state.sessions_mut().insert("first".into(), with_reply("first", untimed));
        assert!(presend_reply_source(&state, "first").is_none());
        state.sessions_mut().insert("first".into(), with_reply("first", timed));
        assert!(presend_reply_source(&state, "first").is_some());
        state.sessions_mut().insert("second".into(), with_reply("second", timed));
        assert!(presend_reply_source(&state, "first").is_none());
        assert!(presend_reply_source(&state, "second").is_none());
    }
}

/// The refresh flag is a lease: it must be released even if parsing or a
/// publisher panics, including while poisoning the service-state mutex.
struct RefreshInProgress(Arc<Mutex<ServiceState>>);

impl RefreshInProgress {
    fn acquire(state: &Arc<Mutex<ServiceState>>) -> Option<Self> {
        let mut current = state.lock().unwrap_or_else(|p| p.into_inner());
        if current.refresh_in_progress
            || current.last_refresh_finished_at.is_some_and(|at| at.elapsed() <= REFRESH_MIN_INTERVAL) {
            return None;
        }
        current.refresh_in_progress = true;
        Some(Self(state.clone()))
    }
}

impl Drop for RefreshInProgress {
    fn drop(&mut self) {
        self.0.lock().unwrap_or_else(|p| p.into_inner()).refresh_in_progress = false;
    }
}

#[derive(Clone)]
pub struct LiveBriefService {
    manager: Arc<SessionManager>,
    metadata: MetadataStore,
    state: Arc<Mutex<ServiceState>>,
    service_epoch: String,
    app_handle: Arc<OnceLock<AppHandle>>,
    started: Arc<OnceLock<()>>,
    subscribers: Arc<Mutex<HashSet<String>>>,
    /// The sweep thread, kept so `subscribe` can wake it out of its idle park.
    sweep: Arc<OnceLock<thread::Thread>>,
    coordinators: Arc<DashMap<String, Arc<Mutex<intervene::Coordinator>>>>,
}

impl LiveBriefService {
    /// Naming never wakes the normal transcript bootstrap reader.
    pub fn peek_naming_events(&self, id: &str) -> Option<(LiveSessionBrief, Vec<SemanticEventEnvelope>)> {
        let state = self.state.lock().ok()?;
        let snapshot = state.sessions.get(id)?;
        let ids: HashSet<_> = snapshot.brief.naming_plan.as_ref()?.entries.iter().map(|entry| entry.event_id.as_str()).collect();
        Some((snapshot.brief.clone(), snapshot.events.iter().filter(|event| ids.contains(event.event_id.as_str())).cloned().collect()))
    }

    pub fn new(manager: Arc<SessionManager>, metadata: MetadataStore) -> Self {
        Self {
            manager,
            metadata,
            state: Arc::new(Mutex::new(ServiceState::default())),
            service_epoch: Uuid::new_v4().to_string(),
            app_handle: Arc::new(OnceLock::new()),
            started: Arc::new(OnceLock::new()),
            subscribers: Arc::new(Mutex::new(HashSet::new())),
            sweep: Arc::new(OnceLock::new()),
            coordinators: Arc::new(DashMap::new()),
        }
    }

    pub fn start(&self, app_handle: AppHandle) {
        let _ = self.app_handle.set(app_handle);
        if self.started.set(()).is_err() {
            return;
        }
        let service = self.clone();
        let handle = thread::spawn(move || loop {
            if !service.has_subscribers() {
                // Parked rather than asleep: `subscribe` unparks, so the first
                // refresh after a subscriber returns is immediate instead of up
                // to `SWEEP_IDLE_PARK` late. A spurious wake just re-checks.
                thread::park_timeout(SWEEP_IDLE_PARK);
                continue;
            }
            service.refresh_all();
            thread::sleep(Duration::from_secs(1));
        });
        let _ = self.sweep.set(handle.thread().clone());
    }

    fn has_subscribers(&self) -> bool {
        !self.subscribers.lock().unwrap_or_else(|p| p.into_inner()).is_empty()
    }

    pub fn subscribe(&self, window_label: &str) {
        self.subscribers.lock().unwrap_or_else(|p| p.into_inner()).insert(window_label.to_string());
        if let Some(sweep) = self.sweep.get() {
            sweep.unpark();
        }
    }

    pub fn unsubscribe(&self, window_label: &str) {
        self.subscribers.lock().unwrap_or_else(|p| p.into_inner()).remove(window_label);
    }

    pub fn snapshots(&self) -> Vec<LiveSessionBrief> {
        self.refresh_all();
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.sessions.values().map(|snapshot| snapshot.brief.clone()).collect()
    }

    /// Return only cached evidence; this must not make a stopped sweep look fresh.
    pub fn read_observations(&self, ids: &[String]) -> Vec<LiveReadObservation> {
        let state=self.state.lock().unwrap_or_else(|p|p.into_inner());
        ids.iter().take(60).filter_map(|id| {
            let brief=&state.sessions.get(id)?.brief;
            if brief.telemetry_health!="live" {return None;}
            Some(LiveReadObservation {binding:brief.binding.clone(),last_successful_read_at:brief.last_successful_read_at?,service_epoch:brief.service_epoch.clone()})
        }).collect()
    }

    fn refresh_all(&self) {
        self.refresh_all_with(|| {
        let started = Instant::now();
        crate::perf_timeline::mark("livebrief.refresh.enter", None);
        let session_ids: Vec<String> = self.manager.iter_pids().into_iter().map(|(id, _)| id).collect();
        let mappings = agent_mappings_for_ids(session_ids.iter().map(String::as_str));
        let priors = {
            let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            Arc::clone(&state.sessions)
        };
        let mut next = HashMap::new();
        let mut reused: Vec<String> = Vec::new();
        let mut history_round = HistoryRound::default();
        for session_id in &session_ids {
            match self.refresh_one(session_id, mappings.get(session_id), &mappings, priors.get(session_id), &mut history_round) {
                Some(snapshot) => { next.insert(session_id.clone(), snapshot); }
                None => reused.push(session_id.clone()),
            }
        }
        telemetry::refresh_indexed_costs(&priors, &mut next, &mut reused);
        // RefreshInProgress excludes other writers. Release the reader's
        // handle before updating timestamps so the map stays unique.
        drop(priors);
        let ingested = history_round.finish();
        let now = unix_ms();
        let mut state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.observe_presend_overlap(now);
        for session_id in reused {
            let Some(owner) = self.manager.get(&session_id) else { continue; };
            if let Some(snapshot) = state.sessions_mut().get_mut(&session_id).filter(|s| owner.session_epoch() == s.brief.binding.pty_generation) {
                snapshot.brief.last_successful_read_at = Some(now);
                snapshot.brief.updated_at = now;
            }
        }
        let mut spills = Vec::new();
        for (session_id, snapshot) in next {
            let Some(owner) = self.manager.get(&session_id) else { continue; };
            if owner.session_epoch() != snapshot.brief.binding.pty_generation { continue; }
            let previous = state.sessions.get(&session_id);
            let mut snapshot = keep_last_picture(previous, snapshot);
            let changed = previous.map(|old| brief_changed(&old.brief, &snapshot.brief)).unwrap_or(true);
            let previous_revision = previous.map(|old| old.brief.brief_revision).unwrap_or(0);
            if changed {
                state.brief_revision = state.brief_revision.saturating_add(1);
                snapshot.brief.brief_revision = state.brief_revision;
                if self.has_subscribers() {
                    if let Some(app) = self.app_handle.get() {
                    let _ = app.emit(EVENT_NAME, LiveBriefUpdate { brief: snapshot.brief.clone() });
                    }
                }
            } else {
                // Same meaning as last tick: keep the revision (and therefore the
                // frontend's merge guard) still, and emit nothing.
                snapshot.brief.brief_revision = previous_revision;
            }
            if let Some(ids) = snapshot.adapter.pending_id_spill() {
                spills.push((session_id.clone(), ids));
            }
            state.sessions_mut().insert(session_id, snapshot);
        }
        state.finish_presend_scan(&session_ids, now);
        state.sessions_mut().retain(|session_id, _| session_ids.contains(session_id));
        if !spills.is_empty() {
            // RefreshInProgress still excludes other writers. Readers can use
            // the published pending keys while SQLite runs outside the lock.
            drop(state);
            for (_, ids) in &mut spills {
                ids.spill();
            }
            state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            for (id, ids) in spills {
                if let Some(snapshot) = state.sessions_mut().get_mut(&id) {
                    snapshot.adapter.finish_id_spill(ids);
                }
            }
        }
        state.last_refresh_started_at = Some(started);
        state.last_refresh_finished_at = Some(std::time::Instant::now());
        crate::perf_timeline::mark("livebrief.refresh.done", None);
        drop(state);
        crate::diag::cpu::record_livebrief(started.elapsed(), ingested);
        });
    }

    fn refresh_all_with(&self, refresh: impl FnOnce()) {
        let Some(_refresh_guard) = RefreshInProgress::acquire(&self.state) else { return; };
        refresh();
    }

    /// Rebuild one session. `None` means the cached snapshot is still exact —
    /// the transcript file identity and the binding both match — so the caller
    /// keeps it instead of re-reading up to `MAX_BOOTSTRAP_BYTES`.
    fn refresh_one(
        &self,
        pty_session_id: &str,
        mapping: Option<&AgentSessionMapping>,
        all_mappings: &HashMap<String, AgentSessionMapping>,
        prior: Option<&SessionSnapshot>,
        history_round: &mut HistoryRound,
    ) -> Option<SessionSnapshot> {
        let (pty_generation, pty_input_revision, _) = self.manager
            .intervention_observation(pty_session_id)
            .unwrap_or((0, 0, None));
        let mapping = mapping.filter(|mapping| matches!(mapping.agent_kind.as_deref(), Some("claude") | Some("codex") | Some("claude-codex") | Some("grok")));
        let Some(mapping) = mapping else {
            return Some(unavailable_snapshot(
                self.base_binding(pty_session_id, "", "", pty_generation, pty_input_revision),
                "unlinked",
                &self.service_epoch,
            ));
        };
        let kind = mapping.agent_kind.as_deref().unwrap_or_default();
        let same_session: Vec<&str> = all_mappings
            .iter()
            .filter(|(id, candidate)| {
                candidate.agent_kind.as_deref() == Some(kind) && candidate.session_id == mapping.session_id
                    && crate::agent_home_roots::provider(kind).is_none_or(|provider| !crate::agent_home_roots::is_registered()
                        || crate::agent_home_roots::for_session(provider,id).ok() == crate::agent_home_roots::for_session(provider,pty_session_id).ok())
            })
            .map(|(id, _)| id.as_str())
            .collect();
        if same_session.len() != 1 {
            let newest = mapping_dir().and_then(|dir| newest_pane_by_mapping_mtime(&dir, &same_session));
            if newest.as_deref() != Some(pty_session_id) {
                return Some(unavailable_snapshot(
                    self.base_binding(pty_session_id, kind, &mapping.session_id, pty_generation, pty_input_revision),
                    "unavailable",
                    &self.service_epoch,
                ));
            }
        }
        let binding = self.base_binding(pty_session_id, kind, &mapping.session_id, pty_generation, pty_input_revision);
        let preview = display_records::enabled();
        if preview
            && display_records::authorize(
                &self.manager,
                pty_session_id,
                kind,
                &mapping.session_id,
                Some(mapping),
            )
            .is_err()
        {
            return Some(unavailable_snapshot(
                binding,
                "unavailable",
                &self.service_epoch,
            ));
        }
        let prior = prior.filter(|snapshot| {
            !preview
                || snapshot.cursor.path.as_os_str().is_empty()
                || display_records::allowed_path(&snapshot.cursor.path)
        });
        let (history_cwd, history_branch) = self
            .metadata
            .get(pty_session_id)
            .filter(|metadata| metadata.session_epoch == pty_generation)
            .map(|metadata| (Some(metadata.cwd.clone()), metadata.git_branch.clone()))
            .unwrap_or((None, None));
        let scoped_roots = (crate::agent_home_roots::is_registered() && !crate::test_profile::is_active()).then(|| crate::agent_home_roots::provider(kind)).flatten().map(|provider| crate::agent_home_roots::for_session(provider, pty_session_id));
        if let Some(Err(error)) = &scoped_roots {
            let mut snapshot = unavailable_snapshot(binding, "unavailable", &self.service_epoch);
            snapshot.brief.telemetry_detail = Some(error.clone()); return Some(snapshot);
        }
        let prior = prior.filter(|snapshot| scoped_roots.as_ref().is_none_or(|roots| roots.as_ref().is_ok_and(|roots|
            snapshot.cursor.path.as_os_str().is_empty() || (roots.iter().any(|root| snapshot.cursor.path.starts_with(&root.path)) && crate::agent_home_roots::record_path_allowed(&snapshot.cursor.path)))));
        let mut history = TranscriptHistory {
            // Profile display access must not ingest live records into the journal.
            sink: if preview {
                HistorySink::Disabled
            } else {
                HistorySink::Round(history_round)
            },
            cwd: history_cwd.as_deref(),
            branch: history_branch.as_deref(),
        };
        let next = refresh_bound_transcript(
            prior,
            &binding,
            kind,
            &mapping.session_id,
            &self.service_epoch,
            &mut history,
            |kind, id| {
                if preview {
                    display_records::locate(kind, id, pty_session_id, history_cwd.as_deref()).ok()
                } else {
                    locate_transcript_for_session(kind, id, pty_session_id)
                        .ok()
                        .flatten()
                }
            },
        );
        let now = unix_ms();
        let identity = self.manager.trusted_agent_identity(pty_session_id)
            .filter(|identity| identity.session_epoch == pty_generation && identity.kind == kind && identity.session_id == mapping.session_id && identity.agent_started_at > 0);
        let process = identity.as_ref().map(AgentProcessIdentity::from);
        let process_started_at = identity
            .map(|identity| (identity.agent_started_at as i64).saturating_mul(1000))
            .or_else(|| self.metadata.get(pty_session_id)
                .filter(|meta| meta.session_epoch == pty_generation && (meta.live_agent_kind.as_deref() == Some(kind)
                    || (kind == "claude-codex" && meta.live_agent_kind.as_deref() == Some("claude"))))
                .and_then(|meta| meta.agent_started_at).and_then(|at| i64::try_from(at).ok()))
            .or_else(|| self.manager.session_age(pty_session_id)
                .map(|age| now.saturating_sub(age.as_millis().min(i64::MAX as u128) as i64)));
        refresh_autonomy_for_process(next, prior, now, process_started_at, process)
    }

    fn base_binding(&self, pty_session_id: &str, agent_kind: &str, agent_session_id: &str, pty_generation: u64, pty_input_revision: u64) -> LiveBinding {
        LiveBinding {
            pty_session_id: pty_session_id.to_string(),
            agent_session_id: agent_session_id.to_string(),
            agent_kind: agent_kind.to_string(),
            pty_instance_id: format!("pty-{pty_generation}"),
            pty_generation,
            source_revision: 0,
            pty_input_revision,
        }
    }

    /// Tail of the cached event ring for each requested session.
    ///
    /// While someone is subscribed the once-a-second sweep keeps
    /// `state.sessions` current and a poll must stay a memory read: refreshing
    /// on every poll is the output-driven amplification that 2c9391b0 cut.
    /// Only when the sweep has been idle (nobody subscribed, thread parked) is
    /// one refresh run here, so a reader that polls without subscribing still
    /// sees the transcript tail instead of a ring nobody has read for minutes.
    pub fn events(&self, ids: &[String], limit: usize) -> Vec<LiveSessionEvents> {
        self.events_with_presend_source(ids, limit, false)
    }

    fn events_with_presend_source(&self, ids: &[String], limit: usize, include_source: bool) -> Vec<LiveSessionEvents> {
        // The reader can proceed with its draft when there is no recent transcript.
        // It does not wake a full transcript sweep on the pre-send latency path.
        if !include_source && self.sweep_is_idle(SWEEP_IDLE_GRACE) {
            self.refresh_all();
        }
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        ids.iter()
            .filter_map(|pty_session_id| {
                let snapshot = state.sessions.get(pty_session_id)?;
                let skip = snapshot.events.len().saturating_sub(limit);
                Some(LiveSessionEvents {
                    pty_session_id: pty_session_id.clone(),
                    brief_revision: snapshot.brief.brief_revision,
                    telemetry_health: snapshot.brief.telemetry_health.clone(),
                    read_observation: snapshot
                        .brief
                        .last_successful_read_at
                        .filter(|_| !include_source && snapshot.brief.telemetry_health == "live")
                        .map(|last_successful_read_at| LiveReadObservation {
                            binding: snapshot.brief.binding.clone(),
                            last_successful_read_at,
                            service_epoch: snapshot.brief.service_epoch.clone(),
                        }),
                    events: snapshot.events.iter().skip(skip).cloned().collect(),
                    older_omitted: skip > 0 || snapshot.adapter.history_omitted(),
                    presend_reply_source: (include_source && presend_snapshot_recent(&state))
                        .then(|| self.verified_presend_reply_source(&state, pty_session_id)).flatten(),
                })
            })
            .collect()
    }

    fn sweep_is_idle(&self, grace: Duration) -> bool {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        !state.refresh_in_progress
            && state.last_refresh_finished_at.is_none_or(|at| at.elapsed() > grace)
    }

    pub(crate) fn refresh_for_attention(&self, changed_at: Option<Instant>) {
        let needs_refresh = if self.has_subscribers() {
            match changed_at {
                Some(change) => self
                    .state
                    .lock()
                    .unwrap_or_else(|p| p.into_inner())
                    .last_refresh_started_at
                    .is_none_or(|start| start < change),
                None => self.sweep_is_idle(SWEEP_IDLE_GRACE),
            }
        } else {
            self.sweep_is_idle(REFRESH_MIN_INTERVAL)
        };
        if needs_refresh {
            self.refresh_all();
        }
    }

    pub(crate) fn presend_reply_source(&self, session_id: &str) -> Option<crate::ai::presend::PresendReplySource> {
        let state = self.state.lock().ok()?;
        if !presend_snapshot_recent(&state) { return None; }
        self.verified_presend_reply_source(&state, session_id)
    }

    fn verified_presend_reply_source(&self, state: &ServiceState, session_id: &str) -> Option<crate::ai::presend::PresendReplySource> {
        let source = presend_reply_source(state, session_id)?;
        let (writer, recorded_id) = self.manager.presend_reply_event(session_id)?;
        let (native_id, _) = source.event_id.rsplit_once(':')?;
        // Byte ranges identify positions in a shared file, never its writer.
        (source.matches(Some(source.pty_generation), &writer) && native_id == recorded_id
            && native_id != format!("{}:{}", source.source_byte_start, source.source_byte_end)).then_some(source)
    }

    /// Builds an excerpt from already-cached data without refreshing transcripts.
    pub(crate) fn context_excerpt(&self, pty_session_id: &str, max_chars: usize) -> Option<ContextExcerpt> {
        let (brief, events) = {
            let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            let snapshot = state.sessions.get(pty_session_id)?;
            (snapshot.brief.clone(), snapshot.events.iter().cloned().collect::<Vec<_>>())
        };
        // Masking takes time, so it runs with the state unlocked.
        excerpt::build_context_excerpt(&brief, &events, max_chars)
    }

    /// Read briefs and their evidence from the same sweep, without waking it.
    pub(crate) fn cached_attention_sessions(&self) -> Vec<CachedAttentionSession> {
        let state = self.state.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        state.sessions.values().map(|snapshot| {
            let brief = &snapshot.brief;
            let question_excerpt = if brief.pending_prompt.is_some() || brief.operational_state == "needsHuman" {
                semantic_question_excerpt(snapshot.events.iter(), brief.prompt_event_id.as_deref().unwrap_or_default())
                    .or_else(|| brief.pending_prompt.clone())
                    .or_else(|| brief.activity_text.clone())
            } else {
                None
            };
            let file_changes = snapshot.events.iter().filter_map(|event| match &event.kind {
                SemanticEventKind::FileChange { path, .. } => Some((event.event_id.clone(), path.clone())),
                _ => None,
            }).collect();
            CachedAttentionSession { brief: brief.clone(), file_changes, question_excerpt }
        }).collect()
    }

    pub(crate) fn current(&self, pty_session_id: &str) -> Option<SessionSnapshot> {
        self.refresh_all();
        self.state.lock().ok()?.sessions.get(pty_session_id).cloned()
    }

    pub(crate) fn coordinator(&self, pty_session_id: &str) -> Arc<Mutex<intervene::Coordinator>> {
        self.coordinators
            .entry(pty_session_id.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(intervene::Coordinator::default())))
            .clone()
    }

    pub(crate) fn manager(&self) -> &Arc<SessionManager> { &self.manager }
    pub(crate) fn metadata(&self) -> &MetadataStore { &self.metadata }
}

pub(crate) fn semantic_question_excerpt<'a>(
    events: impl DoubleEndedIterator<Item = &'a SemanticEventEnvelope>,
    prompt_event_id: &str,
) -> Option<String> {
    events.rev().find_map(|event| match &event.kind {
        SemanticEventKind::Question { prompt_event_id: id, prompt, .. } if id == prompt_event_id => Some(prompt.clone()),
        _ => None,
    })
}

/// Keep the last meaningful picture of a pane whose agent has gone away.
///
/// When an agent exits the mapping disappears and the rebuild yields an empty
/// `unlinked`/`unavailable` snapshot, which used to wipe the event ring and the
/// task the operator was still reading. The history is carried over and marked
/// `ended` instead. Everything actionable — the pending question and its hashes
/// — is dropped on purpose: intervening against a prompt whose agent no longer
/// exists would type into whatever now owns the PTY.
fn session_identity_changed(previous: &LiveBinding, next: &LiveBinding) -> bool {
    previous.agent_session_id != next.agent_session_id
        || previous.pty_instance_id != next.pty_instance_id
        || previous.pty_generation != next.pty_generation
}

fn waiting_for_claude_record(brief: &LiveSessionBrief) -> bool {
    matches!(brief.binding.agent_kind.as_str(), "claude" | "claude-codex")
        && !brief.binding.agent_session_id.is_empty()
        && brief.telemetry_health == "unavailable"
        && brief.telemetry_detail.as_deref() == Some("recordNotFound")
}

fn same_agent_pty(old: &LiveBinding, new: &LiveBinding) -> bool {
    old.pty_session_id == new.pty_session_id && old.pty_instance_id == new.pty_instance_id
        && old.pty_generation == new.pty_generation && old.agent_kind == new.agent_kind
}

fn keep_last_picture(previous: Option<&SessionSnapshot>, mut next: SessionSnapshot) -> SessionSnapshot {
    if next.brief.telemetry_health == "live" || !next.events.is_empty() { return next; }
    let Some(previous) = previous else { return next };
    let session_changed = session_identity_changed(&previous.brief.binding, &next.brief.binding);
    // SessionStart after /clear can precede the first record. A new conversation
    // must not inherit a failed read, prompt or cursor from the previous one.
    if waiting_for_claude_record(&next.brief)
        && (session_changed || waiting_for_claude_record(&previous.brief))
    {
        if next.brief.autonomy.is_none() && same_agent_pty(&previous.brief.binding, &next.brief.binding) {
            next.adapter.inherit_before_replay(&previous.adapter, false);
        }
        return next;
    }
    if previous.brief.telemetry_health == "ended" && !session_changed {
        let mut kept = previous.clone();
        kept.brief.binding.pty_input_revision = next.brief.binding.pty_input_revision;
        kept.brief.telemetry_detail =
            (next.brief.telemetry_health == "unavailable").then(|| "readFailed".into());
        return kept;
    }
    if previous.brief.telemetry_health != "live" && previous.brief.telemetry_health != "ended" {
        return next;
    }
    let mut merged = previous.clone();
    merged.brief.binding = next.brief.binding;
    if session_changed {
        merged.brief.telemetry = None;
        merged.reducer.reset_telemetry();
    }
    merged.brief.telemetry_health = "ended".to_string();
    merged.brief.telemetry_detail =
        (next.brief.telemetry_health == "unavailable").then(|| "readFailed".into());
    merged.brief.operational_state = "ended".to_string();
    merged.brief.pending_input_kind = None;
    merged.brief.pending_prompt = None;
    merged.brief.pending_options = Vec::new();
    merged.brief.prompt_event_id = None;
    merged.brief.prompt_hash = None;
    merged.brief.last_successful_read_at = next.brief.last_successful_read_at;
    merged.brief.updated_at = next.brief.updated_at;
    merged
}

/// Attach turn/work observations without changing operational_state.
fn apply_autonomy(adapter: &AgentAdapter, brief: &mut LiveSessionBrief, now: i64, process_started_at: Option<i64>) {
    if !matches!(brief.binding.agent_kind.as_str(), "claude" | "claude-codex" | "codex") { return; }
    brief.autonomy = Some(adapter.autonomy_at(now, process_started_at));
    // The adapter owns the normalized meaningful-event clock. Combining it
    // with the reducer's raw future timestamp would undo a clock correction.
    brief.last_event_at = adapter.autonomy_last_event_at();
}

// OS birth times have one-second precision. Only an observed PID/birth change
// retires the ambiguous first second as old work; unchanged/first observations
// keep the original timestamp rule. Never attach a reply to an uncertain owner.
fn refresh_autonomy_for_process(
    mut next: Option<SessionSnapshot>, prior: Option<&SessionSnapshot>, now: i64,
    process_started_at: Option<i64>, process: Option<AgentProcessIdentity>,
) -> Option<SessionSnapshot> {
    let previous_process = prior.and_then(|snapshot| snapshot.agent_process);
    let changed = previous_process.zip(process).is_some_and(|(old, new)| old != new);
    // Keep the observed generation's cutoff across cached polls and replay.
    // Re-reading the same old question must not make it writable again.
    let previous_cutoff = prior.and_then(|snapshot| snapshot.agent_process_cutoff);
    let cutoff = if changed {
        process_started_at.map(|start| start.saturating_add(1000))
    } else {
        previous_cutoff.filter(|cutoff| process_started_at == Some(cutoff.saturating_sub(1000)))
            .or(process_started_at)
    };
    if let (Some(old), Some(snapshot)) = (prior, next.as_mut()) {
        let before = &old.brief.binding;
        let after = &snapshot.brief.binding;
        let changed_conversation = before.agent_session_id != after.agent_session_id;
        let waiting = waiting_for_claude_record(&snapshot.brief);
        if process.is_some() && previous_process == process && same_agent_pty(before, after)
            && matches!(after.agent_kind.as_str(), "claude" | "claude-codex")
            && (changed_conversation || waiting_for_claude_record(&old.brief))
            && (waiting || snapshot.brief.telemetry_health == "live")
        {
            // /clear can happen entirely between polls. Missing evidence belongs
            // to the process, even when no job remains to carry across the clear.
            snapshot.adapter.preserve_background_gap(&old.adapter, cutoff);
            if waiting {
                // A missing first record is not a read. Publish only surviving
                // process work, never the previous conversation's prompt or clock.
                // With no badge, keep_last_picture alone carries the fallback.
                let work = old.adapter.autonomy_at(now, cutoff).running_background;
                if work.command > 0 || work.agent > 0 || work.monitor > 0 {
                    snapshot.adapter.inherit_autonomy(&old.adapter, now, cutoff);
                    snapshot.adapter.confirm_continuing_background();
                    snapshot.brief.autonomy = Some(snapshot.adapter.autonomy_at(now, cutoff));
                }
            } else if !changed_conversation {
                // Only the first replay of the conversation we waited for can
                // confirm surviving jobs. Do not reinsert work or notifications.
                snapshot.adapter.confirm_continuing_background();
            }
        }
    }
    let mut next = refresh_autonomy(next, prior, now, cutoff);
    if process.is_some() && previous_process != process && next.is_none() { next = prior.cloned(); }
    if let Some(snapshot) = &mut next {
        snapshot.agent_process = process.or(previous_process);
        snapshot.agent_process_cutoff = if changed { cutoff }
            else if process.is_some() && previous_process != process { None }
            else { previous_cutoff };
    }
    next
}

// Expiry and process replacement must be observed even when no transcript
// bytes arrived. Reuse the cached parser; publish only a meaningful change.
fn refresh_autonomy(next: Option<SessionSnapshot>, prior: Option<&SessionSnapshot>, now: i64, process_started_at: Option<i64>) -> Option<SessionSnapshot> {
    let fresh = next.is_some();
    if !fresh {
        let old = prior?;
        if old.brief.telemetry_health != "live" || !matches!(old.brief.binding.agent_kind.as_str(), "claude" | "claude-codex" | "codex") { return None; }
        let autonomy = old.adapter.autonomy_at(now, process_started_at);
        let last_event_at = old.adapter.autonomy_last_event_at();
        if old.brief.autonomy.as_ref() == Some(&autonomy) && old.brief.last_event_at == last_event_at
            && !old.adapter.has_prior_process_work(process_started_at)
            && !old.adapter.event_clock_needs_rebase(now) {
            return None; // No deep copy for an unchanged autonomy poll.
        }
    }
    let mut snapshot = next.or_else(|| prior.cloned())?;
    if snapshot.brief.telemetry_health == "live" {
        retire_prior_process(&mut snapshot, now, process_started_at);
        snapshot.adapter.prune_autonomy(now, process_started_at);
        apply_autonomy(&snapshot.adapter, &mut snapshot.brief, now, process_started_at);
    }
    if fresh || prior.is_none_or(|old| brief_changed(&old.brief, &snapshot.brief)) { Some(snapshot) } else { None }
}

fn retire_prior_process(snapshot: &mut SessionSnapshot, now: i64, start: Option<i64>) {
    let kinds = snapshot.adapter.retire_prior_process(start);
    if kinds.is_empty() { return; }
    let mut binding = snapshot.brief.binding.clone();
    binding.source_revision = binding.source_revision.saturating_add(1);
    for (index, kind) in kinds.into_iter().enumerate() {
        let event = SemanticEventEnvelope {
            event_id: format!("process-boundary:{}:{}:{index}", start.unwrap_or(now), binding.source_revision),
            source_revision: binding.source_revision, occurred_at: now,
            source_byte_start: snapshot.cursor.committed_offset, source_byte_end: snapshot.cursor.committed_offset, kind,
        };
        snapshot.reducer.apply(&event);
        snapshot.events.push_back(event);
        if snapshot.events.len() > RING_CAPACITY {
            if let Some(evicted) = snapshot.events.front() {
                snapshot.reducer.naming_evicted(evicted);
            }
            snapshot.events.pop_front();
            snapshot.adapter.mark_history_omitted();
        }
    }
    snapshot.brief = snapshot.reducer.to_brief(binding, "live", &snapshot.brief.service_epoch, now);
}

/// Normally timestamps do not publish a new state. During a first-record
/// wait there is no read observation to refresh a verified badge's 30s lease.
fn brief_changed(old: &LiveSessionBrief, new: &LiveSessionBrief) -> bool {
    old.binding != new.binding
        || old.task != new.task
        || old.latest_instruction != new.latest_instruction
        || old.naming_source_event_ids != new.naming_source_event_ids
        || match (&old.naming_plan, &new.naming_plan) { (Some(a), Some(b)) => !a.same_meaning(b), (None, None) => false, _ => true }
        || old.task_source_event_ids != new.task_source_event_ids
        || old.activity_kind != new.activity_kind
        || old.activity_text != new.activity_text
        || old.activity_source_event_id != new.activity_source_event_id
        || old.checkpoint != new.checkpoint
        || old.checkpoint_evidence_event_ids != new.checkpoint_evidence_event_ids
        || old.pending_input_kind != new.pending_input_kind
        || old.pending_prompt != new.pending_prompt
        || old.pending_options != new.pending_options
        || old.prompt_event_id != new.prompt_event_id
        || old.prompt_hash != new.prompt_hash
        || old.event_seq != new.event_seq
        || old.operational_state != new.operational_state
        || old.autonomy != new.autonomy
        || (new.autonomy.is_some() && waiting_for_claude_record(new)
            && old.updated_at.div_euclid(15_000) != new.updated_at.div_euclid(15_000))
        || old.telemetry_health != new.telemetry_health
        || old.telemetry_detail != new.telemetry_detail
        || old.last_event_at != new.last_event_at
        || old.service_epoch != new.service_epoch
        || old.telemetry != new.telemetry
}

/// Transcript identity excludes source and input revisions. Input changes
/// still reach the brief for intervention guards, without resetting the tail.
fn binding_matches(prior: &LiveBinding, next: &LiveBinding) -> bool {
    same_agent_pty(prior, next) && prior.agent_session_id == next.agent_session_id
}

fn reuses_prior_snapshot(prior: Option<&SessionSnapshot>, path: &Path, metadata: &std::fs::Metadata, binding: &LiveBinding) -> bool {
    let Some(prior) = prior else { return false };
    prior.brief.telemetry_health == "live"
        && !prior.cursor.file_identity.is_empty()
        && prior.cursor.file_identity == file_identity(path, metadata)
        && binding_matches(&prior.brief.binding, binding)
}

fn can_advance_prior(prior: &SessionSnapshot, path: &Path, binding: &LiveBinding) -> bool {
    prior.brief.telemetry_health == "live"
        && prior.cursor.path == path
        && binding_matches(&prior.brief.binding, binding)
}

/// Recursive discovery is reserved for first bind and recovery. A live
/// snapshot whose transcript is still at the bound path must not glob the
/// session tree on every append.
enum TranscriptPathDecision {
    Unchanged,
    Cached(PathBuf),
    NeedsDiscovery,
}

enum AdvanceFailAction {
    Rediscover,
    Bootstrap,
}

enum PathApply {
    Unchanged,
    Ready(SessionSnapshot),
    Rediscover,
    Unavailable,
}

fn transcript_path_decision(prior: Option<&SessionSnapshot>, binding: &LiveBinding) -> TranscriptPathDecision {
    let Some(prior) = prior.filter(|prior| prior.brief.telemetry_health == "live") else {
        return TranscriptPathDecision::NeedsDiscovery;
    };
    if prior.cursor.path.as_os_str().is_empty() || !binding_matches(&prior.brief.binding, binding) {
        return TranscriptPathDecision::NeedsDiscovery;
    }
    match std::fs::metadata(&prior.cursor.path) {
        Ok(metadata) if reuses_prior_snapshot(Some(prior), &prior.cursor.path, &metadata, binding) => {
            TranscriptPathDecision::Unchanged
        }
        Ok(_) => TranscriptPathDecision::Cached(prior.cursor.path.clone()),
        Err(_) => TranscriptPathDecision::NeedsDiscovery,
    }
}

/// A revision-only update must be published, but retains all read/reducer
/// state and the transcript's source revision. An exact reuse still returns None.
fn refresh_input_revision(prior: Option<&SessionSnapshot>, binding: &LiveBinding) -> Option<SessionSnapshot> {
    let prior = prior?;
    if prior.brief.binding.pty_input_revision == binding.pty_input_revision { return None; }
    let mut snapshot = prior.clone();
    snapshot.brief.binding.pty_input_revision = binding.pty_input_revision;
    snapshot.brief.last_successful_read_at = Some(unix_ms());
    snapshot.brief.updated_at = unix_ms();
    Some(snapshot)
}

fn refresh_bound_transcript(
    prior: Option<&SessionSnapshot>,
    binding: &LiveBinding,
    kind: &str,
    session_id: &str,
    service_epoch: &str,
    history: &mut TranscriptHistory<'_>,
    mut locate: impl FnMut(&str, &str) -> Option<PathBuf>,
) -> Option<SessionSnapshot> {
    match transcript_path_decision(prior, binding) {
        TranscriptPathDecision::Unchanged => refresh_input_revision(prior, binding),
        TranscriptPathDecision::Cached(path) => {
            match apply_known_transcript_path(
                prior,
                &path,
                binding,
                kind,
                service_epoch,
                history,
                AdvanceFailAction::Rediscover,
            ) {
                PathApply::Unchanged => refresh_input_revision(prior, binding),
                PathApply::Ready(snapshot) => Some(snapshot),
                PathApply::Unavailable => {
                    Some(unavailable_snapshot(binding.clone(), "unavailable", service_epoch))
                }
                PathApply::Rediscover => refresh_discovered_transcript(
                    prior,
                    binding,
                    kind,
                    session_id,
                    service_epoch,
                    history,
                    &mut locate,
                ),
            }
        }
        TranscriptPathDecision::NeedsDiscovery => refresh_discovered_transcript(
            prior,
            binding,
            kind,
            session_id,
            service_epoch,
            history,
            &mut locate,
        ),
    }
}

fn refresh_discovered_transcript(
    prior: Option<&SessionSnapshot>,
    binding: &LiveBinding,
    kind: &str,
    session_id: &str,
    service_epoch: &str,
    history: &mut TranscriptHistory<'_>,
    locate: &mut impl FnMut(&str, &str) -> Option<PathBuf>,
) -> Option<SessionSnapshot> {
    let Some(path) = locate(kind, session_id) else {
        let mut snapshot = unavailable_snapshot(binding.clone(), "unavailable", service_epoch);
        snapshot.brief.telemetry_detail = Some("recordNotFound".to_string());
        return Some(snapshot);
    };
    match apply_known_transcript_path(
        prior,
        &path,
        binding,
        kind,
        service_epoch,
        history,
        AdvanceFailAction::Bootstrap,
    ) {
        PathApply::Unchanged => refresh_input_revision(prior, binding),
        PathApply::Ready(snapshot) => Some(snapshot),
        PathApply::Unavailable | PathApply::Rediscover => {
            Some(unavailable_snapshot(binding.clone(), "unavailable", service_epoch))
        }
    }
}

fn apply_known_transcript_path(
    prior: Option<&SessionSnapshot>,
    path: &Path,
    binding: &LiveBinding,
    kind: &str,
    service_epoch: &str,
    history: &mut TranscriptHistory<'_>,
    on_advance_fail: AdvanceFailAction,
) -> PathApply {
    let Ok(metadata) = std::fs::metadata(path) else {
        return match on_advance_fail {
            AdvanceFailAction::Rediscover => PathApply::Rediscover,
            AdvanceFailAction::Bootstrap => PathApply::Unavailable,
        };
    };
    if reuses_prior_snapshot(prior, path, &metadata, binding) {
        return PathApply::Unchanged;
    }
    if let Some(prior) = prior.filter(|prior| can_advance_prior(prior, path, binding)) {
        match advance_transcript_with_history(
            prior.clone(),
            &metadata,
            binding,
            service_epoch,
            history,
        ) {
            Ok(snapshot) => return PathApply::Ready(snapshot),
            Err(_) => {
                if matches!(on_advance_fail, AdvanceFailAction::Rediscover) {
                    return PathApply::Rediscover;
                }
            }
        }
    }
    let seed = prior.filter(|old| same_agent_pty(&old.brief.binding, binding));
    match bootstrap_transcript_seeded(path, kind, binding, service_epoch, history, MAX_BOOTSTRAP_BYTES, seed) {
        Ok(snapshot) => PathApply::Ready(snapshot),
        Err(_) => PathApply::Unavailable,
    }
}

fn clamp_event_limit(limit: Option<usize>) -> usize {
    limit.unwrap_or(DEFAULT_EVENT_LIMIT).clamp(MIN_EVENT_LIMIT, RING_CAPACITY)
}

/// How long an agent session with no transcript on disk stays "not found".
const MISSING_TRANSCRIPT_TTL: Duration = Duration::from_secs(30);
/// A directory that changed a moment ago looks the same after one more change. A
/// CLI makes its directories as it starts, so its first record is searched for
/// again as soon as their stamps can be told apart.
const STAMP_SETTLES: Duration = Duration::from_secs(2);
const SETTLING_TRANSCRIPT_TTL: Duration = Duration::from_secs(3);

/// Recent misses retain the directory stamps observed before discovery. A new
/// record invalidates the miss on the next existing read, including nested
/// projects and newly created directories; no extra polling loop is needed.
#[derive(Default)]
struct MissingTranscripts {
    /// When to search again.
    seen: HashMap<(String, String), Instant>,
    directories: HashMap<(String, String), Vec<(PathBuf, Option<SystemTime>)>>,
    paths: HashMap<(String, String), (PathBuf, Instant)>,
}

impl MissingTranscripts {
    fn suppressed(&self, kind: &str, session_id: &str, now: Instant) -> bool {
        self.seen
            .get(&(kind.to_string(), session_id.to_string()))
            .is_some_and(|again| now < *again)
    }

    fn record(&mut self, kind: &str, session_id: &str, found: bool, now: Instant, wait: Duration) {
        let key = (kind.to_string(), session_id.to_string());
        if found {
            self.seen.remove(&key);
            self.directories.remove(&key);
            return;
        }
        self.seen.retain(|_, again| now < *again);
        self.directories.retain(|key, _| self.seen.contains_key(key));
        self.seen.insert(key, now + wait);
    }
}

fn missing_transcripts() -> &'static Mutex<MissingTranscripts> {
    static MISSING: OnceLock<Mutex<MissingTranscripts>> = OnceLock::new();
    MISSING.get_or_init(Mutex::default)
}

const MAX_TRANSCRIPT_STAMP_DIRECTORIES: usize = 4096;
// Claude and claude-codex: <root>/<project>/<id>.jsonl.
const CLAUDE_TRANSCRIPT_STAMP_DEPTH: usize = 1;
// Codex: <root>/YYYY/MM/DD/rollout-*.jsonl.
const CODEX_TRANSCRIPT_STAMP_DEPTH: usize = 3;
// Grok: <root>/<group>/<id>/updates.jsonl.
const GROK_TRANSCRIPT_STAMP_DEPTH: usize = 2;

struct TranscriptStamps {
    entries: Vec<(PathBuf, Option<SystemTime>)>,
    retry_after: Duration,
}

/// Watch the provider's directory layout, including missing files in fresh projects.
/// An unusable snapshot retains the original thirty-second miss suppression.
fn transcript_directory_stamps(kind: &str, session_id: &str, roots: &[PathBuf], max_directories: usize) -> Option<TranscriptStamps> {
    let max_depth = match kind {
        "claude" | "claude-codex" => CLAUDE_TRANSCRIPT_STAMP_DEPTH,
        "codex" => CODEX_TRANSCRIPT_STAMP_DEPTH,
        "grok" => GROK_TRANSCRIPT_STAMP_DEPTH,
        _ => 0,
    };
    let mut pending: Vec<_> = roots.iter().cloned().map(|path| (path, 0)).collect();
    let mut visited = HashSet::new();
    let mut stamps = Vec::new();
    // A session-scoped lookup appends the selected record roots to its cache key.
    let id = session_id.split_once('\0').map_or(session_id, |(id, _)| id);
    let mut retry_after = MISSING_TRANSCRIPT_TTL;
    while let Some((path, depth)) = pending.pop() {
        if stamps.len() >= max_directories { return None; }
        if !crate::agent_home_roots::record_path_allowed(&path) { continue; }
        let metadata = match std::fs::metadata(&path) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // The missing root itself changes from None when it appears.
                stamps.push((path, None)); continue;
            }
            Err(_) => return None,
        };
        if !metadata.is_dir() { return None; }
        if !visited.insert(path.canonicalize().ok()?) { continue; }
        let modified = metadata.modified().ok()?;
        if SystemTime::now().duration_since(modified).ok()? < STAMP_SETTLES {
            // A recent directory can still reveal a change before the fallback retry.
            retry_after = SETTLING_TRANSCRIPT_TTL;
            // The first file may share the project's timestamp on coarse filesystems.
            if depth == max_depth && archive::safe_id(kind, id) {
                let record = match kind {
                    "claude" | "claude-codex" => Some(path.join(format!("{id}.jsonl"))),
                    "grok" if path.file_name().and_then(|s| s.to_str()) == Some(id) => Some(path.join("updates.jsonl")),
                    _ => None,
                };
                if let Some(record) = record {
                    stamps.push((record, None));
                    continue;
                }
            }
        }
        stamps.push((path.clone(), Some(modified)));
        if depth >= max_depth { continue; }
        for entry in std::fs::read_dir(&path).ok()? {
            let entry = entry.ok()?;
            let child = entry.path();
            if crate::agent_home_roots::record_path_allowed(&child) && child.is_dir() {
                if pending.len() + stamps.len() >= max_directories { return None; }
                pending.push((child, depth + 1));
            }
        }
    }
    Some(TranscriptStamps { entries: stamps, retry_after })
}

fn transcript_discovery_roots(kind: &str) -> Vec<PathBuf> {
    if crate::test_profile::has_own_records() {
        return crate::test_profile::agent_projects_dir(kind).into_iter().collect();
    }
    if let Some(provider) = crate::agent_home_roots::provider(kind) {
        return crate::agent_home_roots::all(provider).into_iter().map(|root| root.path).collect();
    }
    match kind {
        "claude" => crate::ailog::claude_root(),
        "claude-codex" => crate::ailog::claude_codex_root(),
        _ => None,
    }.into_iter().collect()
}

/// Remember found paths by (kind, id), as well as recent misses. A removed
/// path is rediscovered; a reused PTY binding can reuse a still-existing path.
pub(crate) fn locate_transcript_cached(kind: &str, session_id: &str) -> Option<PathBuf> {
    if crate::agent_home_roots::is_registered() && crate::agent_home_roots::provider(kind).is_some() { return locate_transcript(kind, session_id); }
    locate_with_miss_cache(kind, session_id, Instant::now(), locate_transcript)
}

fn locate_with_miss_cache(
    kind: &str,
    session_id: &str,
    now: Instant,
    locate: impl FnOnce(&str, &str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    locate_with_miss_cache_in_roots(kind, session_id, &transcript_discovery_roots(kind), now, locate)
}

fn locate_with_miss_cache_in_roots(
    kind: &str,
    session_id: &str,
    roots: &[PathBuf],
    now: Instant,
    locate: impl FnOnce(&str, &str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    locate_with_miss_cache_in_roots_limited(kind, session_id, roots, now, MAX_TRANSCRIPT_STAMP_DIRECTORIES, locate)
}

fn locate_with_miss_cache_in_roots_limited(
    kind: &str,
    session_id: &str,
    roots: &[PathBuf],
    now: Instant,
    max_directories: usize,
    locate: impl FnOnce(&str, &str) -> Option<PathBuf>,
) -> Option<PathBuf> {
    // Filesystem operations stay outside the cache lock.
    let key = (kind.to_string(), session_id.to_string());
    let (suppressed, directories, cached) = {
        let mut cache = missing_transcripts().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        (cache.suppressed(kind, session_id, now), cache.directories.get(&key).cloned(),
            cache.paths.get_mut(&key).map(|(path, used_at)| { *used_at = now; path.clone() }))
    };
    if suppressed && directories.as_ref().is_none_or(|stamps|
        stamps.iter().all(|(path, stamp)| file_mtime(path) == *stamp)) { return None; }
    if let Some(path) = cached {
        if path.is_file() { return Some(path); }
    }
    let directories = transcript_directory_stamps(kind, session_id, roots, max_directories);
    let found = locate(kind, session_id);
    let mut cache = missing_transcripts().lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let wait = directories.as_ref().map_or(MISSING_TRANSCRIPT_TTL, |snapshot| snapshot.retry_after);
    cache.record(kind, session_id, found.is_some(), now, wait);
    if let Some(path) = &found {
        // Bound memory over long pane churn; eviction only costs a future walk.
        if cache.paths.len() >= 512 && !cache.paths.contains_key(&key) {
            let oldest = cache.paths.iter().min_by_key(|(_, (_, at))| *at).map(|(key, _)| key.clone());
            if let Some(oldest) = oldest { cache.paths.remove(&oldest); }
        }
        cache.paths.insert(key, (path.clone(), now));
    } else {
        cache.paths.remove(&key);
        cache.directories.remove(&key);
        if let Some(snapshot) = directories { cache.directories.insert(key, snapshot.entries); }
    }
    found
}

pub(crate) fn locate_transcript_for_session(kind: &str, session_id: &str, pty: &str) -> Result<Option<PathBuf>, String> {
    if let Some(provider) = crate::agent_home_roots::provider(kind) {
        if crate::agent_home_roots::is_registered() && !crate::test_profile::has_own_records() {
            let roots = crate::agent_home_roots::for_session(provider, pty)?;
            let key = format!("{session_id}\0{:?}", roots.iter().map(|root| &root.path).collect::<Vec<_>>());
            let mut error = None;
            let paths = roots.iter().map(|root| root.path.clone()).collect::<Vec<_>>();
            let found = locate_with_miss_cache_in_roots(kind, &key, &paths, Instant::now(), |_,_| {
                match locate_record_in_roots(&roots, provider, session_id) {
                    Ok(found) => found, Err(reason) => { error = Some(reason); None }
                }
            });
            if let Some(error) = error {
                missing_transcripts().lock().unwrap_or_else(|p|p.into_inner()).record(kind, &key, true, Instant::now(), Duration::ZERO);
                return Err(error);
            }
            return Ok(found.filter(|path| roots.iter().any(|root|path.starts_with(&root.path)) && crate::agent_home_roots::record_path_allowed(path)));
        }
    }
    Ok(locate_transcript_cached(kind, session_id))
}

pub(crate) fn locate_record(kind: &str, session_id: &str) -> Result<Option<PathBuf>, String> {
    if let Some(provider) = crate::agent_home_roots::provider(kind) {
        let roots = if crate::test_profile::has_own_records() {
            crate::test_profile::agent_projects_dir(kind).map(|path| vec![crate::agent_home_roots::RecordRoot { origin: crate::agent_home_roots::Origin::Global, path }]).unwrap_or_default()
        } else { crate::agent_home_roots::all(provider) };
        return locate_record_in_roots(&roots, provider, session_id);
    }
    Ok(locate_transcript(kind, session_id))
}

fn locate_record_in_roots(roots: &[crate::agent_home_roots::RecordRoot], provider: crate::cli_accounts::CliProvider, session_id: &str) -> Result<Option<PathBuf>, String> {
    crate::agent_home_roots::find_unique_with_global(roots, provider, session_id, |root| {
        let pattern = if provider == crate::cli_accounts::CliProvider::Codex { format!("{}/**/*{}.jsonl", root.display(), session_id) }
            else { format!("{}/**/{}/updates.jsonl", root.display(), session_id) };
        glob::glob(&pattern).map(|paths| paths.filter_map(Result::ok).filter(|path| path.is_file()).collect()).unwrap_or_default()
    }, |candidate, previous| file_mtime(candidate) >= file_mtime(previous)).map(|found| found.map(|(_,path)|path))
}

fn locate_transcript(kind: &str, session_id: &str) -> Option<PathBuf> {
    if crate::agent_home_roots::provider(kind).is_some() { return locate_record(kind, session_id).ok().flatten(); }
    let root = if crate::test_profile::has_own_records() {
        crate::test_profile::agent_projects_dir(kind)?
    } else { match kind {
        "claude" => crate::ailog::claude_root()?,
        "claude-codex" => crate::ailog::claude_codex_root()?,
        _ => return None,
    }};
    let pattern = match kind {
        "claude" | "claude-codex" => format!("{}/**/{}.jsonl", root.display(), session_id),
        "codex" => format!("{}/**/*{}.jsonl", root.display(), session_id),
        "grok" => format!("{}/**/{}/updates.jsonl", root.display(), session_id),
        _ => unreachable!(),
    };
    newest_path_by_mtime(glob::glob(&pattern).ok()?.filter_map(Result::ok))
}

fn newest_path_by_mtime(paths: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    paths
        .into_iter()
        .filter(|path| path.is_file())
        .max_by(|left, right| file_mtime(left).cmp(&file_mtime(right)))
}

fn file_mtime(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path).and_then(|metadata| metadata.modified()).ok()
}

fn mapping_dir() -> Option<PathBuf> {
    crate::test_profile::runtime_dir()
        .ok()
        .map(|runtime_dir| runtime_dir.join("pane-sessions"))
}

/// Newest pane among duplicates of the same (kind, session_id). Any missing
/// mapping-file mtime fails closed to "all unavailable".
fn newest_pane_by_mapping_mtime(map_dir: &Path, pane_ids: &[&str]) -> Option<String> {
    let mut best: Option<(SystemTime, &str)> = None;
    let mut tied = false;
    for id in pane_ids {
        let mtime = std::fs::metadata(map_dir.join(format!("{id}.txt")))
            .and_then(|metadata| metadata.modified())
            .ok()?;
        match best {
            Some((best_time, _)) if mtime < best_time => {}
            Some((best_time, _)) if mtime == best_time => tied = true,
            _ => { best = Some((mtime, *id)); tied = false; }
        }
    }
    if tied { None } else { best.map(|(_, id)| id.to_string()) }
}

fn bootstrap_transcript(
    path: &Path,
    kind: &str,
    binding: &LiveBinding,
    service_epoch: &str,
) -> Result<SessionSnapshot, String> {
    bootstrap_transcript_seeded(path, kind, binding, service_epoch, &mut TranscriptHistory::default(), MAX_BOOTSTRAP_BYTES, None)
}

fn dormancy_binding(kind: &str, session_id: &str, pty: &str) -> LiveBinding {
    LiveBinding {
        pty_session_id: pty.into(), agent_session_id: session_id.into(), agent_kind: kind.into(),
        pty_instance_id: "dormant-record".into(), pty_generation: 0, source_revision: 0, pty_input_revision: 0,
    }
}

/// Verify exactly the JSONL being installed. Decode the usual bounded tail
/// while streaming the full source to the temp file, without a second open.
pub(crate) fn write_dormancy_record(
    mut reader: impl std::io::BufRead, mut writer: impl std::io::Write, len: u64,
    kind: &str, session_id: &str, pty: &str,
) -> Result<(), String> {
    let mut adapter = AgentAdapter::new(kind)?;
    let mut reducer = LiveBriefReducer::new();
    let mut events = VecDeque::new();
    let mut line = String::new();
    let mut offset = 0;
    let mut revision = 0;
    let window_start = len.saturating_sub(MAX_BOOTSTRAP_BYTES);
    if window_start > 0 { adapter.mark_truncated_history(); }
    loop {
        line.clear();
        let n = reader.read_line(&mut line).map_err(|e| e.to_string())?;
        if n == 0 { break; }
        let start = offset;
        offset += n as u64;
        if offset > len { return Err("Conversation changed while saving".into()); }
        if line.trim().is_empty() { continue; }
        if !line.ends_with('\n') { line.push('\n'); }
        let raw = line.trim_end_matches(['\r', '\n']);
        if start < window_start || raw.len() > MAX_LINE_BYTES {
            serde_json::from_str::<serde_json::Value>(raw)
                .map_err(|_| "Conversation record contains an incomplete JSONL record")?;
        } else {
            revision += 1;
            let range = ByteRange { start, end: start + line.len() as u64 };
            for event in adapter.decode_record(raw, range, revision)? {
                if adapter.grok_continues() && fold_chunk(events.back_mut(), &event) { continue; }
                reducer.apply(&event);
                events.push_back(event);
                if events.len() > RING_CAPACITY { events.pop_front(); }
            }
        }
        writer.write_all(line.as_bytes()).map_err(|e| e.to_string())?;
    }
    if offset != len { return Err("Conversation changed while saving".into()); }
    let binding = dormancy_binding(kind, session_id, pty);
    let brief = reducer.to_brief(binding, "live", "dormant-record", unix_ms());
    let last_message = events.iter().rev().find(|event| matches!(event.kind,
        SemanticEventKind::UserMessage { .. } | SemanticEventKind::AgentMessage { .. }));
    if brief.pending_input_kind.is_some()
        || !last_message.is_some_and(|event| matches!(event.kind, SemanticEventKind::AgentMessage { .. })) {
        return Err("Conversation has no saved reply or is awaiting input".into());
    }
    writer.flush().map_err(|e| e.to_string())
}

/// Bounded read for a saved conversation; never creates a PTY or a live binding.
pub(crate) fn read_dormancy_record_events(path: &Path, kind: &str, session_id: &str, pty: &str) -> Result<LiveSessionEvents, String> {
    let binding = dormancy_binding(kind, session_id, pty);
    let snapshot = bootstrap_transcript(path, kind, &binding, "dormant-record").map_err(|_| {
        if matches!(path.try_exists(), Ok(false)) { "recordMissing" } else { "recordUnreadable" }
    })?;
    Ok(LiveSessionEvents {
        pty_session_id: pty.into(),
        brief_revision: snapshot.brief.brief_revision,
        telemetry_health: "ended".into(),
        read_observation: None,
        older_omitted: snapshot.adapter.history_omitted(),
        events: snapshot.events.into_iter().collect(),
        presend_reply_source: None,
    })
}

#[cfg(test)]
fn bootstrap_transcript_windowed(
    path: &Path,
    kind: &str,
    binding: &LiveBinding,
    service_epoch: &str,
    max_bootstrap_bytes: u64,
) -> Result<SessionSnapshot, String> {
    bootstrap_transcript_seeded(path, kind, binding, service_epoch, &mut TranscriptHistory::default(), max_bootstrap_bytes, None)
}

fn bootstrap_transcript_seeded(
    path: &Path, kind: &str, binding: &LiveBinding, service_epoch: &str,
    history: &mut TranscriptHistory<'_>, max_bootstrap_bytes: u64,
    seed: Option<&SessionSnapshot>,
) -> Result<SessionSnapshot, String> {
    let metadata = std::fs::metadata(path).map_err(|error| format!("stat transcript: {error}"))?;
    crate::perf_timeline::mark("livebrief.bootstrap.enter", Some(&binding.pty_session_id));
    let window = read_conversation_window(path, kind, metadata.len(), max_bootstrap_bytes)?;
    let images = codex_rows(path, kind, &window, Some(max_bootstrap_bytes))?;
    let base_offset = images.first().map_or(window.start, |row| row.range.start.min(window.start));
    crate::perf_timeline::mark_value("livebrief.bootstrap.bytes", Some(&binding.pty_session_id), Some(window.end - base_offset));
    let file_identity = file_identity(path, &metadata);
    // A missing first record carries only ongoing process work across polls.
    let seed = seed.filter(|old| matches!(kind, "claude" | "claude-codex" | "codex")
        && (!old.cursor.path.as_os_str().is_empty() || waiting_for_claude_record(&old.brief)));
    let same_conversation = seed.filter(|old| !old.cursor.path.as_os_str().is_empty()
        && old.brief.binding.agent_session_id == binding.agent_session_id);
    let mut adapter = AgentAdapter::new(kind)?;
    if let Some(old) = seed { adapter.inherit_before_replay(&old.adapter, same_conversation.is_some()); }
    if base_offset > 0 && same_conversation.is_none_or(|old| base_offset > old.cursor.committed_offset) {
        adapter.mark_truncated_history();
    }
    if base_offset > 0 { adapter.mark_history_omitted(); }
    let mut reducer = LiveBriefReducer::new();
    if let Some(old) = same_conversation { reducer.inherit_open_work(&old.reducer); }
    let mut events = VecDeque::new();
    let mut history_events = Vec::new();
    let parsed = parsed_window(&window, &images);
    let observed_end = window.end;
    reducer.naming_source(base_offset, observed_end, base_offset > 0 || parsed.skipped > 0, parsed.committed_end < observed_end);
    let (source_revision, decode_skipped) = apply_decoded_records(
        &mut adapter,
        &mut reducer,
        &mut events,
        &mut history_events,
        parsed.records,
        0,
        parsed.gap_before,
    )?;
    adapter.finish_replay();
    // Retain evidence only for still-open work omitted from the replacement;
    // old user messages and already-resolved questions never enter the new ring.
    if let Some(old) = same_conversation {
        let mut inherited: VecDeque<_> = old.events.iter().filter(|event| reducer.retains_work_event(event)
            && !events.iter().any(|current| current.event_id == event.event_id)).cloned().collect();
        inherited.append(&mut events);
        events = inherited;
        while events.len() > RING_CAPACITY {
            events.pop_front();
            adapter.mark_history_omitted();
        }
    }
    warn_skipped_lines(path, parsed.skipped.saturating_add(decode_skipped));
    // History is best-effort only: a corrupt or locked history.db must never
    // stop livebrief's transcript poll or prevent its snapshot from updating.
    restore_image_hashes(&images, &mut history_events);
    history.record(path, binding, history_events);
    let mut binding = binding.clone();
    binding.source_revision = source_revision;
    let now = unix_ms();
    let mut brief = reducer.to_brief(binding.clone(), "live", service_epoch, now);
    apply_autonomy(&adapter, &mut brief, now, None);
    brief.brief_revision = source_revision;
    let cursor = TailCursor {
        path: path.to_path_buf(),
        file_identity,
        stream_generation: 1,
        // A deferred image restarts at the last LF. Appends after the stat
        // are left for the next tail read.
        read_offset: parsed.committed_end.saturating_add(parsed.pending_bytes.len() as u64),
        committed_offset: parsed.committed_end,
        pending_bytes: parsed.pending_bytes,
        committed_anchor: transcript_anchor(path, parsed.committed_end)?,
    };
    crate::perf_timeline::mark("livebrief.bootstrap.done", Some(&binding.pty_session_id));
    Ok(SessionSnapshot { brief, cursor, adapter, reducer, events, agent_process: seed.and_then(|old| old.agent_process), agent_process_cutoff: seed.and_then(|old| old.agent_process_cutoff) })
}

/// Operator prompts in `path`, oldest first, capped to the newest `max`.
///
/// This deliberately reuses the livebrief decode path (`AgentAdapter` plus
/// `complete_line_records`) rather than reading the JSONL a second way: the
/// adapter already knows which `user` records are something a person typed,
/// dropping meta records, tool results and injected reminders.
fn transcript_user_prompts(
    path: &Path,
    kind: &str,
    max: usize,
) -> Result<Vec<TranscriptPrompt>, String> {
    let metadata = std::fs::metadata(path).map_err(|error| format!("stat transcript: {error}"))?;
    let window = read_conversation_window(path, kind, metadata.len(), MAX_PROMPT_SCAN_BYTES)?;
    let mut adapter = AgentAdapter::new(kind)?;
    let images = codex_rows(path, kind, &window, Some(MAX_PROMPT_SCAN_BYTES))?;
    let parsed = parsed_window(&window, &images);
    let mut prompts: VecDeque<TranscriptPrompt> = VecDeque::new();
    let mut source_revision = 0u64;
    for (raw, range) in parsed.records {
        source_revision = source_revision.saturating_add(1);
        let Some(input) = live_record(raw) else { continue; };
        let Ok(decoded) = adapter.decode_record(&input, range, source_revision) else {
            continue;
        };
        for event in decoded {
            let occurred_at = event.occurred_at;
            let SemanticEventKind::UserMessage { text, .. } = event.kind else {
                continue;
            };
            if adapter.grok_continues() {
                if let Some(prompt) = prompts.back_mut() {
                    append_chunk(&mut prompt.text, &text);
                    continue;
                }
            }
            if text.trim().is_empty() {
                continue;
            }
            prompts.push_back(TranscriptPrompt { text, occurred_at });
            if prompts.len() > max {
                prompts.pop_front();
            }
        }
    }
    Ok(prompts.into())
}

/// Prompts for whichever agent session the pane is mapped to right now.
///
/// Every failure — no mapping, an unsupported kind, no transcript on disk —
/// returns an empty list on purpose. Restoring nothing is always better than
/// restoring another pane's conversation onto this one's scrollback.
fn pane_transcript_user_prompts(pty_session_id: &str, max: usize) -> Vec<TranscriptPrompt> {
    let mappings = agent_mappings_for_ids([pty_session_id]);
    let Some(mapping) = mappings.get(pty_session_id) else {
        return Vec::new();
    };
    let Some(kind) = mapping.agent_kind.as_deref() else {
        return Vec::new();
    };
    let Ok(Some(path)) = locate_transcript_for_session(kind, &mapping.session_id, pty_session_id) else {
        return Vec::new();
    };
    transcript_user_prompts(&path, kind, max).unwrap_or_default()
}

fn read_conversation_window(path: &Path, kind: &str, len: u64, budget: u64) -> Result<world_state::Window, String> {
    if kind == "codex" {
        return world_state::Window::codex(path, "livebrief", len, budget, true)
            .map_err(|error| format!("read transcript: {error}"));
    }
    let (bytes, start) = read_bootstrap_window_limited(path, len, budget)?;
    Ok(world_state::Window::plain(bytes, start))
}

// A large Codex image may be either a gap marker or the line cut by
// the bootstrap window. Revisit just those spans, never a whole transcript.
fn codex_rows(
    path: &Path, kind: &str, window: &world_state::Window, budget: Option<u64>,
) -> Result<Vec<archive_images::CodexRow>, String> {
    if kind != "codex" { return Ok(Vec::new()); }
    let cut = window.start > 0 && budget.is_some_and(|limit|
        window.end - window.start + (MAX_LINE_BYTES as u64) < limit);
    if !cut && !window.bytes.contains(&0xff) { return Ok(Vec::new()); }
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief", path)
        .map_err(|e| format!("open transcript image: {e}"))?;
    let mut rows = Vec::new();
    if cut {
        let mut scan = archive_scan::Scan::older(window.start);
        let mut scanner = archive_scan::Scanner::new(&mut file, window.start);
        loop {
            match scanner.next(&mut scan, &mut archive_scan::Budget::new())? {
                archive_scan::Next::Pending => continue,
                archive_scan::Next::End => break,
                archive_scan::Next::Record(span) => {
                    if span.end - span.start > MAX_LINE_BYTES as u64 {
                        let range = ByteRange { start: span.start, end: span.end };
                        if let Some(row) = archive_images::read_codex_row(&mut file, range)
                            .map_err(|e| format!("read transcript image: {e}"))? { rows.push(row); }
                    }
                    break;
                }
            }
        }
    }
    for (range, line) in window.lines() {
        if line == b"\xff\n" && range.end - range.start > MAX_LINE_BYTES as u64 {
            if let Some(row) = archive_images::read_codex_row(&mut file, range)
                .map_err(|e| format!("read transcript image: {e}"))? { rows.push(row); }
        }
    }
    Ok(rows)
}

fn parsed_window<'a>(window: &'a world_state::Window, rows: &'a [archive_images::CodexRow]) -> ParsedRecords<'a> {
    let mut parsed = window.parsed();
    if rows.is_empty() { return parsed; }
    // Recompute the last gap: earlier malformed lines still break coverage.
    let mut ordinary = std::mem::take(&mut parsed.records).into_iter().peekable();
    let mut images = rows.iter().peekable();
    parsed.skipped = 0;
    parsed.gap_before = None;
    if let Some(row) = images.next_if(|r| r.range.start < window.start) {
        if row.text.is_empty() { parsed.committed_end = row.range.start; }
        else { parsed.records.push((row.text.as_str(), row.range)); }
    }
    for (range, line) in window.lines() {
        if range.end > parsed.committed_end { break; }
        if let Some(record) = ordinary.next_if(|(_, r)| *r == range) {
            parsed.records.push(record);
        } else if let Some(row) = images.next_if(|r| r.range == range) {
            if row.text.is_empty() { parsed.committed_end = range.start; break; }
            parsed.records.push((row.text.as_str(), range));
        } else if line != b"\n" && line != b"\r\n" {
            parsed.skipped += 1;
            parsed.gap_before = Some(parsed.records.len());
        }
    }
    parsed
}

fn restore_image_hashes(rows: &[archive_images::CodexRow], events: &mut [JournalEvent]) {
    if rows.is_empty() { return; }
    for event in events {
        if let Ok(i) = rows.binary_search_by_key(&event.envelope.source_byte_start, |row| row.range.start) {
            rows[i].restore_hashes(event);
        }
    }
}

/// Read at most `max_bytes` from the end of the file. If the window starts
/// mid-line, decoding begins after the first newline so byte offsets stay
/// aligned with the real file for later incremental tail reads.
fn read_bootstrap_window_limited(
    path: &Path,
    file_len: u64,
    max_bytes: u64,
) -> Result<(Vec<u8>, u64), String> {
    if file_len <= max_bytes {
        let file = crate::transcript_io::TranscriptFile::open("livebrief", path).map_err(|error| format!("open transcript: {error}"))?;
        let mut bytes = Vec::new();
        file.take(file_len)
            .read_to_end(&mut bytes)
            .map_err(|error| format!("read transcript: {error}"))?;
        return Ok((bytes, 0));
    }
    let window_start = file_len.saturating_sub(max_bytes);
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief", path).map_err(|error| format!("open transcript: {error}"))?;
    file.seek(SeekFrom::Start(window_start))
        .map_err(|error| format!("seek transcript: {error}"))?;
    let mut bytes = Vec::new();
    file.take(max_bytes)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("read transcript: {error}"))?;
    match bytes.iter().position(|byte| *byte == b'\n') {
        Some(newline) => {
            let skip = newline + 1;
            let decode_start = window_start.saturating_add(skip as u64);
            bytes.drain(..skip);
            Ok((bytes, decode_start))
        }
        None => Ok((bytes, window_start)),
    }
}

/// Grok writes one message as many chunk records. Keeping each as an event of
/// its own would push the start of a long message out of the ring.
fn fold_chunk(last: Option<&mut SemanticEventEnvelope>, chunk: &SemanticEventEnvelope) -> bool {
    let Some(last) = last else { return false };
    match (&mut last.kind, &chunk.kind) {
        (SemanticEventKind::UserMessage { kind, text, digest }, SemanticEventKind::UserMessage { text: more, .. }) => {
            append_chunk(text, more);
            // The first chunk alone can read as an acknowledgement.
            if *kind == UserMessageKind::Ack { *kind = adapter::classify_user_message(text, false, true); }
            *digest = sha256_hex(adapter::normalize(text).as_bytes());
        }
        (SemanticEventKind::AgentMessage { text }, SemanticEventKind::AgentMessage { text: more }) => {
            append_chunk(text, more);
            last.occurred_at = chunk.occurred_at;
        }
        _ => return false,
    }
    last.source_revision = chunk.source_revision;
    last.source_byte_end = chunk.source_byte_end;
    true
}

fn append_chunk(text: &mut String, more: &str) {
    if text.ends_with(FOLD_OMITTED) { return; }
    let room = MAX_FOLDED_BYTES.saturating_sub(text.len());
    if more.len() <= room {
        text.push_str(more);
        return;
    }
    let mut end = room;
    while !more.is_char_boundary(end) { end -= 1; }
    text.push_str(&more[..end]);
    text.push_str(FOLD_OMITTED);
}

fn apply_decoded_records(
    adapter: &mut AgentAdapter,
    reducer: &mut LiveBriefReducer,
    events: &mut VecDeque<SemanticEventEnvelope>,
    history_events: &mut Vec<JournalEvent>,
    records: Vec<(&str, ByteRange)>,
    mut source_revision: u64,
    gap_before: Option<usize>,
) -> Result<(u64, usize), String> {
    let mut skipped = 0;
    // Capture once before decoding, including context-only records (e.g.
    // turn_context) preceding the first event in this batch.
    let start = history_events.len();
    let seed = records.first().map(|(_, range)| {
        (range.start, source_revision, adapter.history_state())
    });
    let trailing_gap = gap_before == Some(records.len());
    // The reducer takes a folded message once, when its run of chunks ends.
    let mut folded = false;
    for (index, (raw, range)) in records.into_iter().enumerate() {
        if gap_before == Some(index) {
            adapter.mark_background_gap();
        }
        source_revision = source_revision.saturating_add(1);
        // Keep the naming reader's existing 1 MiB whole-line bound, including its newline.
        if range.end.saturating_sub(range.start) > MAX_LINE_BYTES as u64 { reducer.naming_unknown(); }
        let decoded = match live_record(raw) {
            Some(input) => adapter.decode_for_refresh(&input, range, source_revision)?,
            None => None,
        };
        // Journal hashes still refer to the exact original bytes on disk.
        match decoded {
            Some(decoded) => {
                if let Some(delta) = adapter.take_telemetry_delta() {
                    reducer.apply_telemetry(delta);
                }
                for event in decoded {
                    history_events.push(JournalEvent::from_raw_line(event.clone(), raw));
                    if adapter.grok_continues() && fold_chunk(events.back_mut(), &event) {
                        folded = true;
                        continue;
                    }
                    if std::mem::take(&mut folded) {
                        if let Some(last) = events.back() { reducer.amend(last); }
                    }
                    reducer.apply(&event);
                    events.push_back(event);
                    if events.len() > RING_CAPACITY {
                        if let Some(event) = events.front() { reducer.naming_evicted(event); }
                        events.pop_front();
                        adapter.mark_history_omitted();
                    }
                }
            }
            None => {
                adapter.mark_background_gap();
                reducer.naming_unknown();
                skipped += 1;
            }
        }
    }
    if folded {
        if let Some(last) = events.back() { reducer.amend(last); }
    }
    if trailing_gap {
        adapter.mark_background_gap();
    }
    if let Some(first) = history_events.get_mut(start) {
        first.seed = seed.map(Box::new);
    }
    Ok((source_revision, skipped))
}

fn skipped_line_warning(_path: &Path, skipped: usize) -> Option<String> {
    (skipped > 0).then(|| format!("skipped {skipped} malformed transcript line(s)"))
}

fn warn_skipped_lines(path: &Path, skipped: usize) {
    if let Some(message) = skipped_line_warning(path, skipped) {
        crate::diag_warn!("livebrief", "{message}");
    }
}

fn advance_transcript_with_history(
    mut snapshot: SessionSnapshot,
    metadata: &std::fs::Metadata,
    binding: &LiveBinding,
    service_epoch: &str,
    history: &mut TranscriptHistory<'_>,
) -> Result<SessionSnapshot, String> {
    if metadata.len() < snapshot.cursor.read_offset
        || transcript_anchor(&snapshot.cursor.path, snapshot.cursor.committed_offset)? != snapshot.cursor.committed_anchor
    {
        return Err("transcript tail cursor no longer matches source".to_string());
    }
    crate::perf_timeline::mark("livebrief.tail.enter", Some(&binding.pty_session_id));
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief", &snapshot.cursor.path).map_err(|error| format!("open transcript tail: {error}"))?;
    file.seek(SeekFrom::Start(snapshot.cursor.read_offset)).map_err(|error| format!("seek transcript tail: {error}"))?;
    let mut input = file.take(MAX_BOOTSTRAP_BYTES + 1);
    let base = snapshot.cursor.committed_offset;
    let pending = std::mem::take(&mut snapshot.cursor.pending_bytes);
    let window = if binding.agent_kind == "codex" {
        world_state::Window::append(input, pending, base)
            .map_err(|error| format!("read transcript tail: {error}"))?
    } else {
        let mut bytes = pending;
        input.read_to_end(&mut bytes)
            .map_err(|error| format!("read transcript tail: {error}"))?;
        world_state::Window::plain(bytes, base)
    };
    // This is the physical end actually read, even if the file grew since
    // the stat or a metadata row was elided from the decoding buffer.
    let overflow = window.end.saturating_sub(snapshot.cursor.read_offset) > MAX_BOOTSTRAP_BYTES;
    let mut prefix = None;
    let (window, images) = if overflow {
        // Preserve the send fence and the current turn when a single image
        // spans the tail limit. Other oversized appends still need a bootstrap.
        let error = "transcript tail exceeds bootstrap window";
        if binding.agent_kind != "codex" || !window.bytes.ends_with(b"\xff\n") {
            return Err(error.into());
        }
        let path = &snapshot.cursor.path;
        let tail = read_conversation_window(path, "codex", metadata.len(), MAX_BOOTSTRAP_BYTES)?;
        let rows = codex_rows(path, "codex", &tail, Some(MAX_BOOTSTRAP_BYTES))?;
        let image = rows.first().filter(|r| r.range.end == tail.start && r.range.start >= base)
            .ok_or(error)?;
        let before = image.range.start - base;
        if before + (tail.end - tail.start) > MAX_BOOTSTRAP_BYTES { return Err(error.into()); }
        if before > 0 {
            let mut file = crate::transcript_io::TranscriptFile::open("livebrief", path).map_err(archive_scan::io_error)?;
            file.seek(SeekFrom::Start(base)).map_err(archive_scan::io_error)?;
            let head = world_state::Window::append(file.take(before), Vec::new(), base).map_err(archive_scan::io_error)?;
            if head.end != image.range.start { return Err(error.into()); }
            prefix = Some(head);
        }
        (tail, rows)
    } else {
        let rows = codex_rows(&snapshot.cursor.path, &binding.agent_kind, &window, None)?;
        (window, rows)
    };
    let read_end = window.end;
    let appended = read_end.saturating_sub(snapshot.cursor.read_offset);
    crate::perf_timeline::mark_value("livebrief.tail.bytes", Some(&binding.pty_session_id), Some(appended));
    let mut parsed = parsed_window(&window, &images);
    if let Some(head) = &prefix {
        let mut prior = head.parsed();
        if prior.committed_end != head.end || prior.skipped > 0 { return Err("incomplete image prefix".into()); }
        parsed.gap_before = parsed.gap_before.map(|i| prior.records.len() + i);
        prior.records.append(&mut parsed.records);
        parsed.records = prior.records;
    }
    snapshot.reducer.naming_source(0, read_end, parsed.skipped > 0, parsed.committed_end < read_end);
    let mut history_events = Vec::new();
    let committed_offset = parsed.committed_end;
    let (source_revision, decode_skipped) = apply_decoded_records(
        &mut snapshot.adapter,
        &mut snapshot.reducer,
        &mut snapshot.events,
        &mut history_events,
        parsed.records,
        snapshot.brief.binding.source_revision,
        parsed.gap_before,
    )?;
    warn_skipped_lines(&snapshot.cursor.path, parsed.skipped.saturating_add(decode_skipped));
    let pending_bytes = parsed.pending_bytes;
    restore_image_hashes(&images, &mut history_events);
    history.record(&snapshot.cursor.path, binding, history_events);
    let mut binding = binding.clone();
    binding.source_revision = source_revision;
    let now = unix_ms();
    snapshot.brief = snapshot.reducer.to_brief(binding, "live", service_epoch, now);
    apply_autonomy(&snapshot.adapter, &mut snapshot.brief, now, None);
    snapshot.cursor.file_identity = file_identity(&snapshot.cursor.path, metadata);
    snapshot.cursor.read_offset = committed_offset.saturating_add(pending_bytes.len() as u64);
    snapshot.cursor.committed_offset = committed_offset;
    snapshot.cursor.pending_bytes = pending_bytes;
    snapshot.cursor.committed_anchor = transcript_anchor(&snapshot.cursor.path, committed_offset)?;
    crate::perf_timeline::mark("livebrief.tail.done", Some(&snapshot.brief.binding.pty_session_id));
    Ok(snapshot)
}

struct HistoryRecord {
    source_log: PathBuf,
    agent_session_id: String,
    agent_kind: String,
    pty_session_id: String,
    cwd: Option<String>,
    branch: Option<String>,
    events: Vec<JournalEvent>,
}

impl HistoryRecord {
    fn input(&self) -> IngestInput<'_> {
        IngestInput {
            logical_session_id: &self.agent_session_id,
            agent_session_id: &self.agent_session_id,
            agent_kind: &self.agent_kind,
            pty_session_id: &self.pty_session_id,
            repo_id: None,
            cwd: self.cwd.as_deref(),
            branch: self.branch.as_deref(),
            source_log: &self.source_log,
            events: &self.events,
        }
    }
}

#[derive(Default)]
struct HistoryRound {
    records: Vec<HistoryRecord>,
    pending_events: usize,
    ingested_events: usize,
}

impl HistoryRound {
    fn push(&mut self, record: HistoryRecord) {
        let count = record.events.len();
        if self.pending_events + count > HISTORY_FLUSH_EVENTS {
            self.flush();
        }
        self.pending_events += count;
        self.records.push(record);
        // Keep a source delta together: its events can share byte offsets and
        // ingest uses the last committed offset as its high-water mark.
        if self.pending_events >= HISTORY_FLUSH_EVENTS {
            self.flush();
        }
    }

    fn flush(&mut self) {
        if self.records.is_empty() {
            return;
        }
        let inputs: Vec<_> = self.records.iter().map(HistoryRecord::input).collect();
        self.ingested_events += crate::history::try_ingest(&inputs);
        self.records.clear();
        self.pending_events = 0;
    }

    fn finish(mut self) -> usize {
        self.flush();
        self.ingested_events
    }
}

#[derive(Default)]
enum HistorySink<'a> {
    Disabled,
    Round(&'a mut HistoryRound),
    #[default]
    Immediate,
}

#[derive(Default)]
struct TranscriptHistory<'a> {
    sink: HistorySink<'a>,
    cwd: Option<&'a str>,
    branch: Option<&'a str>,
}

impl TranscriptHistory<'_> {
    fn record(&mut self, path: &Path, binding: &LiveBinding, events: Vec<JournalEvent>) {
        if matches!(self.sink, HistorySink::Disabled) || events.is_empty() {
            return;
        }
        let record = HistoryRecord {
            source_log: path.to_path_buf(),
            agent_session_id: binding.agent_session_id.clone(),
            agent_kind: binding.agent_kind.clone(),
            pty_session_id: binding.pty_session_id.clone(),
            cwd: self.cwd.map(str::to_owned),
            branch: self.branch.map(str::to_owned),
            events,
        };
        match &mut self.sink {
            HistorySink::Round(round) => round.push(record),
            HistorySink::Immediate => {
                crate::history::try_ingest(&[record.input()]);
            }
            HistorySink::Disabled => {}
        }
    }
}

/// Complete JSONL lines carved out of `bytes`, which start at absolute file
/// offset `base_offset`.
struct ParsedRecords<'a> {
    records: Vec<(&'a str, ByteRange)>,
    /// Trailing bytes after the last newline; not yet a complete line.
    pending_bytes: Vec<u8>,
    /// Absolute offset just past the last complete line (including bad ones).
    committed_end: u64,
    /// Lines dropped because they were oversized or not valid UTF-8.
    skipped: usize,
    /// Index of the first retained record after the last drop (len if trailing).
    /// Only starts after this boundary still prove a job is running.
    gap_before: Option<usize>,
}

/// Keep source hashes and offsets over the original borrowed slice. Only the
/// compact, structurally verified image envelope may bypass MAX_LINE_BYTES.
fn live_record(raw: &str) -> Option<std::borrow::Cow<'_, str>> {
    if raw.len() > MAX_LINE_BYTES && (raw.contains(r#""image_url""#) || raw.contains(r#""images""#)) {
        let mut line = archive_images::Line::codex();
        if line.feed(raw.as_bytes()) {
            if let Some(record) = line.finish() {
                return Some(std::borrow::Cow::Owned(record.value.to_string()));
            }
        }
    }
    if raw.contains(r#""image""#) && raw.contains(r#""data""#) {
        if let Some(record) = archive_images::compact(raw.as_bytes()) {
            return serde_json::to_string(&record.value).ok()
                .filter(|text| text.len() <= MAX_LINE_BYTES).map(std::borrow::Cow::Owned);
        }
    }
    (raw.len() <= MAX_LINE_BYTES).then_some(std::borrow::Cow::Borrowed(raw))
}

/// Never fails: an oversized or non-UTF-8 line is dropped and counted instead
/// of poisoning the whole read. One bad line must not blank a whole session.
fn complete_line_records(bytes: &[u8], base_offset: u64) -> ParsedRecords<'_> {
    let mut records = Vec::new();
    let mut skipped = 0usize;
    let mut gap_before = None;
    let mut start = 0usize;
    let mut committed_end = base_offset;
    while let Some(relative_end) = bytes[start..].iter().position(|byte| *byte == b'\n') {
        let end = start + relative_end + 1;
        committed_end = base_offset.saturating_add(end as u64);
        let line = bytes[start..end - 1].strip_suffix(b"\r").unwrap_or(&bytes[start..end - 1]);
        let range = ByteRange {
            start: base_offset.saturating_add(start as u64),
            end: base_offset.saturating_add(end as u64),
        };
        start = end;
        if line.is_empty() {
            continue;
        }
        match std::str::from_utf8(line) {
            Ok(text) if line.len() <= MAX_LINE_BYTES
                || (text.contains(r#""input_image""#) && text.contains(r#""image_url""#))
                || (text.contains(r#""user_message""#) && text.contains(r#""images""#))
                || (line.len() as u64 <= archive_images::MAX_IMAGE_LINE
                && text.contains(r#""image""#) && text.contains(r#""data""#)) => records.push((text, range)),
            _ => {
                skipped += 1;
                gap_before = Some(records.len());
            }
        }
    }
    // A write may pause inside data, before the block's type or even the end
    // of a UTF-8 character. Remember the last LF, not a copy of the payload.
    let tail = &bytes[start..];
    let pending_bytes = if tail.len() <= MAX_LINE_BYTES {
        tail.to_vec()
    } else {
        let deferred = (tail.len() as u64) < MAX_BOOTSTRAP_BYTES
            && (tail[..MAX_LINE_BYTES].windows(6).any(|w| w == br#""data""#)
                || tail[..MAX_LINE_BYTES].windows(11).any(|w| w == br#""image_url""#)
                || tail[..MAX_LINE_BYTES].windows(8).any(|w| w == br#""images""#));
        if !deferred {
            committed_end = committed_end.saturating_add(tail.len() as u64);
            skipped += 1;
            gap_before = Some(records.len());
        }
        Vec::new()
    };
    ParsedRecords { records, pending_bytes, committed_end, skipped, gap_before }
}

fn transcript_anchor(path: &Path, committed_offset: u64) -> Result<String, String> {
    let start = committed_offset.saturating_sub(256);
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief", path).map_err(|error| format!("open transcript anchor: {error}"))?;
    file.seek(SeekFrom::Start(start)).map_err(|error| format!("seek transcript anchor: {error}"))?;
    let mut bytes = Vec::new();
    file.take(committed_offset.saturating_sub(start)).read_to_end(&mut bytes).map_err(|error| format!("read transcript anchor: {error}"))?;
    Ok(sha256_hex(&bytes))
}

fn unavailable_snapshot(binding: LiveBinding, health: &str, service_epoch: &str) -> SessionSnapshot {
    let now = unix_ms();
    let brief = LiveSessionBrief {
        binding, task: None, latest_instruction: None, task_source_event_ids: Vec::new(), naming_source_event_ids: Vec::new(), naming_plan: None, activity_kind: None, activity_text: None,
        activity_source_event_id: None, checkpoint: None, checkpoint_evidence_event_ids: Vec::new(),
        pending_input_kind: None, pending_prompt: None, pending_options: Vec::new(), prompt_event_id: None,
        prompt_hash: None, event_seq: 0, operational_state: "running".to_string(), telemetry_health: health.to_string(),
        last_event_at: None, last_successful_read_at: None, updated_at: now, service_epoch: service_epoch.to_string(), brief_revision: 0,
        autonomy: None, telemetry: None, telemetry_detail: None,
    };
    SessionSnapshot { brief, cursor: TailCursor { path: PathBuf::new(), file_identity: String::new(), stream_generation: 0, read_offset: 0, committed_offset: 0, pending_bytes: Vec::new(), committed_anchor: String::new() }, adapter: AgentAdapter::new("codex").expect("supported adapter"), reducer: LiveBriefReducer::new(), events: VecDeque::new(), agent_process: None, agent_process_cutoff: None }
}

fn file_identity(path: &Path, metadata: &std::fs::Metadata) -> String {
    let changed = metadata.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok()).map(|duration| duration.as_nanos()).unwrap_or_default();
    format!("{}:{}:{}", path.display(), metadata.len(), changed)
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String { hex::encode(Sha256::digest(bytes)) }
pub(crate) fn unix_ms() -> i64 { SystemTime::now().duration_since(UNIX_EPOCH).map(|duration| duration.as_millis() as i64).unwrap_or_default() }

#[tauri::command(async)]
pub async fn get_live_briefs(state: State<'_, AppState>) -> Result<Vec<LiveSessionBrief>, String> {
    snapshots_on_blocking_pool(state.livebrief_service.clone()).await
}

#[tauri::command(async)]
pub async fn get_live_read_observations(state:State<'_,AppState>,pty_session_ids:Vec<String>)->Result<Vec<LiveReadObservation>,String> {
    let service=state.livebrief_service.clone();
    crate::util::task::run_blocking("get_live_read_observations",move||Ok(service.read_observations(&pty_session_ids))).await
}

async fn snapshots_on_blocking_pool(service: LiveBriefService) -> Result<Vec<LiveSessionBrief>, String> {
    crate::util::task::run_blocking("get_live_briefs", move || Ok(service.snapshots())).await
}

#[tauri::command(async)]
pub async fn subscribe_live_briefs(window: tauri::Window, state: State<'_, AppState>) -> Result<(), String> {
    state.livebrief_service.subscribe(window.label());
    Ok(())
}

#[tauri::command(async)]
pub async fn unsubscribe_live_briefs(window: tauri::Window, state: State<'_, AppState>) -> Result<(), String> {
    state.livebrief_service.unsubscribe(window.label());
    Ok(())
}

#[tauri::command(async)]
pub async fn get_live_events(
    state: State<'_, AppState>,
    pty_session_ids: Vec<String>,
    limit: Option<usize>,
    include_presend_source: Option<bool>,
) -> Result<Vec<LiveSessionEvents>, String> {
    events_on_blocking_pool(state.livebrief_service.clone(), pty_session_ids, limit, include_presend_source == Some(true)).await
}

async fn events_on_blocking_pool(
    service: LiveBriefService, pty_session_ids: Vec<String>, limit: Option<usize>, include_source: bool,
) -> Result<Vec<LiveSessionEvents>, String> {
    crate::util::task::run_blocking("get_live_events", move || {
        let limit = clamp_event_limit(limit);
        Ok(if include_source {
            service.events_with_presend_source(&pty_session_ids, limit, true)
        } else {
            service.events(&pty_session_ids, limit)
        })
    }).await
}

/// Prompts a pane's agent recorded before mycmux was watching it type.
///
/// Used only by turn-mark restore after a replayed pane finishes redrawing.
#[tauri::command(async)]
pub async fn get_transcript_user_prompts(
    pty_session_id: String,
    limit: Option<usize>,
) -> Result<Vec<TranscriptPrompt>, String> {
    let max = limit
        .unwrap_or(MAX_RESTORED_PROMPTS)
        .clamp(1, MAX_RESTORED_PROMPTS);
    crate::util::task::run_blocking("get_transcript_user_prompts", move || {
        Ok(pane_transcript_user_prompts(&pty_session_id, max))
    })
    .await
}

#[tauri::command(async)]
pub async fn send_intervention(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>,
    expectation: InterventionExpectation,
    action: InterventionAction,
) -> Result<InterventionResult, String> {
    let service = state.livebrief_service.clone();
    crate::util::task::run_blocking("send_intervention", move || intervene::send(&service, expectation, action)).await
}

#[cfg(test)]
mod tests {

    #[test]
    fn bootstrap_small_window_stops_at_statted_length_after_append() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("bootstrap.jsonl");
        let initial = b"first fixture line\n";
        std::fs::write(&path, initial).unwrap();
        let file_len = std::fs::metadata(&path).unwrap().len();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(b"appended fixture line\n").unwrap();
        assert!(std::fs::metadata(&path).unwrap().len() > file_len);
        let (bytes, base_offset) = read_bootstrap_window_limited(&path, file_len, 1024).unwrap();
        assert!(bytes.len() as u64 <= file_len);
        assert_eq!(bytes, initial);
        assert_eq!(base_offset, 0);
        let (bytes, base_offset) = read_bootstrap_window_limited(&path, 0, 1024).unwrap();
        assert!(bytes.is_empty());
        assert_eq!(base_offset, 0);
    }
    #[test]
    fn refresh_panic_releases_the_flag_and_a_subsequent_refresh_finishes() {
        use super::*;
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        assert!(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| service.refresh_all_with(|| {
            let _state = service.state.lock().unwrap();
            panic!("intentional refresh panic while state is locked");
        }))).is_err());
        assert!(!service.state.lock().unwrap_or_else(|p| p.into_inner()).refresh_in_progress);
        service.refresh_all();
        let state = service.state.lock().unwrap_or_else(|p| p.into_inner());
        assert!(!state.refresh_in_progress);
        assert!(state.last_refresh_finished_at.is_some());
    }

    #[test]
    fn refresh_guard_excludes_concurrent_refreshes_and_releases_on_early_return() {
        use super::*;
        let state = Arc::new(Mutex::new(ServiceState::default()));
        let first = RefreshInProgress::acquire(&state).unwrap();
        std::thread::scope(|scope| {
            assert!(scope.spawn(|| RefreshInProgress::acquire(&state).is_none()).join().unwrap());
        });
        drop(first);
        assert!(RefreshInProgress::acquire(&state).is_some());
        assert!(!state.lock().unwrap().refresh_in_progress);
    }
    use super::*;
    use std::cell::Cell;
    use std::io::Write;

    #[test]
    fn a_multibyte_character_split_by_the_read_boundary_stays_pending() {
        // The tail is a truncated UTF-8 sequence, not a complete line: it must
        // wait for the rest of the character instead of being decoded or dropped.
        let parsed = complete_line_records(b"{\"x\":1}\n{\"x\":\"\xe3\x81", 0);
        assert_eq!(parsed.records.len(), 1);
        assert_eq!(parsed.records[0].0, "{\"x\":1}");
        assert_eq!(parsed.skipped, 0);
        assert_eq!(parsed.pending_bytes, b"{\"x\":\"\xe3\x81".to_vec());
    }

    fn test_binding() -> LiveBinding {
        LiveBinding {
            pty_session_id: "pane-1".to_string(),
            agent_session_id: "agent-1".to_string(),
            agent_kind: "codex".to_string(),
            pty_instance_id: "pty-3".to_string(),
            pty_generation: 3,
            source_revision: 0,
            pty_input_revision: 9,
        }
    }

    #[test]
    fn subscribed_unchanged_sweeps_do_not_clone_parser_or_its_ids() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let manager = Arc::new(SessionManager::new());
        let store = crate::pty::monitor::new_metadata_store();
        let service = LiveBriefService::new(manager.clone(), store.clone());
        let pane = "fixture-pane";
        manager.install_fixture_owner(pane, 11, Duration::from_secs(60), store);
        let id = Uuid::new_v4().to_string();
        let mappings = mapping_dir().unwrap();
        std::fs::create_dir_all(&mappings).unwrap();
        std::fs::write(mappings.join(format!("{pane}.txt")), format!("codex:{id}")).unwrap();
        let path = dir.path().join(format!("rollout-{id}.jsonl"));
        let body: String = (0..1000).map(|n| format!("{{\"id\":\"{n}\"}}\n")).collect();
        std::fs::write(&path, body + &codex_user_line("seed")).unwrap();
        missing_transcripts().lock().unwrap().paths.insert(
            ("codex".into(), id), (path, Instant::now()),
        );
        service.subscribe("fixture");
        let first = service.snapshots().pop().unwrap();
        assert_eq!(first.telemetry_health, "live");
        assert_eq!(first.binding.source_revision, 1001);
        adapter::ADAPTER_CLONES.set(0);
        for _ in 0..10 {
            service.state.lock().unwrap().last_refresh_finished_at = None;
            let again = service.snapshots().pop().unwrap();
            assert_eq!(again.brief_revision, first.brief_revision);
            assert_eq!(again.binding, first.binding);
            assert!(service.state.lock().unwrap().last_refresh_finished_at.is_some());
        }
        eprintln!("1001 records, ten sweeps: {} parser clones", adapter::ADAPTER_CLONES.get());
        assert_eq!(adapter::ADAPTER_CLONES.get(), 0);
    }

    #[test]
    fn event_history_never_outgrows_the_ring_capacity() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let body: String = (0..(RING_CAPACITY * 2))
            .map(|index| format!("{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"m{index}\"}}}}\n"))
            .collect();
        std::fs::write(&path, body).expect("write transcript");
        let snapshot = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").expect("bootstrap");
        let fixture_db = dir.path().join(".mycmux/history.db");
        assert!(fixture_db.is_file(), "history output escaped its explicit fixture root");
        let history = rusqlite::Connection::open_with_flags(&fixture_db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
        assert_eq!(history.query_row("SELECT COUNT(*) FROM events", [], |row| row.get::<_, usize>(0)).unwrap(), RING_CAPACITY * 2);
        assert_eq!(snapshot.events.len(), RING_CAPACITY);
        assert_eq!(snapshot.brief.event_seq, (RING_CAPACITY * 2) as u64);
    }
    fn fix5_world_line() -> String {
        let mut line = String::from(r#"{"timestamp":"2026-12-22T01:00:00Z","type":"world_state","payload":{"state":""#);
        line.push_str(&"x".repeat(1_300_000));
        line.push_str("\"}}\n");
        line
    }

    #[test]
    fn fix5_world_state_keeps_naming_offsets_and_background_coverage() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("known.jsonl");
        let first = codex_user_line("first");
        let prefix = first.clone() + &fix5_world_line() + &fix5_world_line();
        let last = codex_user_line("second");
        let input = prefix.clone() + &last;
        std::fs::write(&path, &input).unwrap();
        // The window covers every conversation byte but not the two non-message rows.
        for budget in [MAX_BOOTSTRAP_BYTES, (first.len() + last.len()) as u64] {
            let s = bootstrap_transcript_windowed(&path, "codex", &test_binding(), "epoch", budget).unwrap();
            assert_eq!(user_message_texts(&s), ["first", "second"]);
            assert_eq!(s.events.back().unwrap().source_byte_start, prefix.len() as u64);
            assert_eq!(s.cursor.committed_offset, input.len() as u64);
            assert!(!s.brief.autonomy.as_ref().unwrap().running_background.partial);
            let plan = s.brief.naming_plan.unwrap();
            assert!(plan.history_complete());
            assert_eq!(plan.coverage.read_end, input.len() as u64);
        }
        let short = bootstrap_transcript_windowed(&path, "codex", &test_binding(), "epoch", last.len() as u64).unwrap();
        assert!(short.brief.naming_plan.unwrap().coverage.source_unknown);
    }

    #[test]
    fn fix5_world_state_split_append_waits_for_the_newline_without_a_gap() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("split.jsonl");
        let line = fix5_world_line();
        let start = codex_user_line("first");
        for split in [16, MAX_LINE_BYTES + 8] {
            std::fs::write(&path, start.clone() + &line[..split]).unwrap();
            let s = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap();
            assert!(s.brief.naming_plan.as_ref().unwrap().coverage.source_unknown);
            assert_eq!(s.cursor.committed_offset, start.len() as u64);
            let tail = line[split..].to_owned() + &codex_user_line("second");
            std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(tail.as_bytes()).unwrap();
            let next = advance_transcript_with_history(s, &path.metadata().unwrap(), &test_binding(), "epoch",
                &mut TranscriptHistory::default()).unwrap();
            assert!(next.brief.naming_plan.unwrap().history_complete());
            assert!(!next.brief.autonomy.unwrap().running_background.partial);
            assert_eq!(next.events.back().unwrap().source_byte_start, (start.len() + line.len()) as u64);
            assert_eq!(next.cursor.read_offset, path.metadata().unwrap().len());
        }
    }

    #[test]
    fn fix5_world_state_only_allows_the_known_codex_header() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("unknown.jsonl");
        let large = "z".repeat(1_300_000);
        for bad in [
            format!("junk{}", fix5_world_line()),
            format!("{{\"payload\":{{\"type\":\"world_state\",\"s\":\"{large}\"}}}}\n"),
            format!("{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"world_state\",\"s\":\"{large}\"}}}}\n"),
            format!("{{\"other\":\"{large}\",\"type\":\"world_state\"}}\n"),
            codex_user_line(&large),
            "not json\n".to_string(),
            fix5_world_line().replace("\"}}\n", "\"}\n"),
        ] {
            std::fs::write(&path, bad + &codex_user_line("second")).unwrap();
            let s = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap();
            assert!(s.brief.naming_plan.unwrap().coverage.source_unknown);
            assert!(s.brief.autonomy.unwrap().running_background.partial);
        }
        let mut binding = test_binding();
        binding.agent_kind = "claude".into();
        std::fs::write(&path, fix5_world_line()).unwrap();
        let s = bootstrap_transcript(&path, "claude", &binding, "epoch").unwrap();
        assert!(s.brief.naming_plan.unwrap().coverage.source_unknown);
    }

    #[test]
    fn core_naming_ring_source_holes_and_legacy_wire_are_conservative() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir); let path = dir.path().join("naming.jsonl");
        let body: String = (0..(RING_CAPACITY + 1)).map(|i| codex_user_line(&format!("task-{i}"))).collect();
        std::fs::write(&path, &body).unwrap();
        let full = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap();
        let plan = full.brief.naming_plan.as_ref().unwrap(); assert!(plan.coverage.count_loss.is_some()); assert!(plan.entries.len() <= 24);
        let mut changed = full.brief.clone(); changed.naming_plan.as_mut().unwrap().coverage.read_end += 1;
        assert!(!brief_changed(&full.brief, &changed));
        let windowed = bootstrap_transcript_windowed(&path, "codex", &test_binding(), "epoch", 512).unwrap();
        assert!(windowed.brief.naming_plan.unwrap().coverage.source_unknown);
        std::fs::write(&path, format!("{}bad json\n", codex_user_line("direct"))).unwrap();
        let bad = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap(); assert!(bad.brief.naming_plan.unwrap().coverage.source_unknown);
        std::fs::write(&path, format!("{}{{\"partial\":", codex_user_line("direct"))).unwrap();
        let pending = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap(); assert!(pending.brief.naming_plan.unwrap().coverage.source_unknown);
        let mut wire = serde_json::to_value(full.brief).unwrap(); wire.as_object_mut().unwrap().remove("namingPlan");
        assert!(serde_json::from_value::<LiveSessionBrief>(wire).unwrap().naming_plan.is_none());
    }

    #[test]
    fn transcript_append_advances_only_the_tail() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let first = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"first\"}}\n";
        let second = "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"second\"}}\n";
        std::fs::write(&path, first).expect("write first record");
        let snapshot = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").expect("bootstrap");
        std::fs::OpenOptions::new().append(true).open(&path).expect("open append").write_all(second.as_bytes()).expect("append record");
        let metadata = std::fs::metadata(&path).expect("stat appended transcript");
        let advanced = advance_transcript_with_history(snapshot, &metadata, &test_binding(), "epoch", &mut TranscriptHistory::default()).expect("advance tail");
        assert_eq!(advanced.cursor.read_offset, metadata.len());
        assert_eq!(advanced.cursor.committed_offset, metadata.len());
        assert_eq!(advanced.brief.binding.source_revision, 2);
        assert_eq!(advanced.brief.event_seq, 2);
    }

    /// The sweep stats the transcript, then reads it. An agent that appends in
    /// between makes the stat'd length shorter than what the read returned;
    /// the cursor must follow the read, or the next tick replays that line.
    #[test]
    fn a_transcript_that_grows_between_stat_and_read_is_not_replayed() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        std::fs::write(&path, codex_user_line("first")).expect("write first record");
        let snapshot = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").expect("bootstrap");

        let mut file = std::fs::OpenOptions::new().append(true).open(&path).expect("open append");
        file.write_all(codex_user_line("second").as_bytes()).expect("append second");
        let stale = std::fs::metadata(&path).expect("stat before the late append");
        file.write_all(codex_user_line("third").as_bytes()).expect("append third after the stat");
        drop(file);

        let advanced = advance_transcript_with_history(snapshot, &stale, &test_binding(), "epoch", &mut TranscriptHistory::default())
            .expect("advance with a stale stat");
        let fresh = std::fs::metadata(&path).expect("stat after both appends");
        assert!(stale.len() < fresh.len(), "the test must stat before the late append");
        assert_eq!(advanced.cursor.read_offset, fresh.len());
        assert_eq!(advanced.cursor.committed_offset, fresh.len());
        assert_eq!(user_message_texts(&advanced), vec!["first", "second", "third"]);

        // Next tick, same file: nothing new, nothing replayed, and the anchor
        // still matches so no fallback bootstrap is needed.
        let settled = advance_transcript_with_history(advanced, &fresh, &test_binding(), "epoch", &mut TranscriptHistory::default())
            .expect("advance again on the settled file");
        assert_eq!(user_message_texts(&settled), vec!["first", "second", "third"]);
        assert_eq!(settled.brief.event_seq, 3);
        assert_eq!(settled.cursor.read_offset, fresh.len());
    }

    #[test]
    fn a_pending_record_survives_growth_after_stat_and_the_next_cached_poll() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout-agent-1.jsonl");
        std::fs::write(&path, codex_user_line("first")).unwrap();
        let snapshot = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap();
        let stale = std::fs::metadata(&path).unwrap();
        let next = codex_user_line("second");
        let split = next.len() / 2;
        let mut writer = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writer.write_all(&next.as_bytes()[..split]).unwrap();
        let partial = advance_transcript_with_history(snapshot, &stale, &test_binding(), "epoch", &mut TranscriptHistory::default()).unwrap();
        assert_eq!(partial.cursor.pending_bytes, next.as_bytes()[..split]);
        assert_eq!(partial.cursor.read_offset, stale.len() + split as u64);
        writer.write_all(&next.as_bytes()[split..]).unwrap();
        drop(writer);
        let calls = Cell::new(0);
        let visits = Cell::new(0);
        let full = poll_transcript(Some(&partial), &test_binding(), "codex", "agent-1", dir.path(), &calls, &visits).unwrap();
        assert_eq!(calls.get(), 0);
        assert_eq!(user_message_texts(&full), vec!["first", "second"]);
        assert!(full.cursor.pending_bytes.is_empty());
        assert!(poll_transcript(Some(&full), &test_binding(), "codex", "agent-1", dir.path(), &calls, &visits).is_none());
    }

    #[test]
    fn events_refresh_only_when_the_sweep_is_idle_and_never_during_another_refresh() {
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        assert!(service.sweep_is_idle(SWEEP_IDLE_GRACE));
        assert!(service.events(&[], 200).is_empty());
        let finished = service.state.lock().unwrap().last_refresh_finished_at;
        service.subscribe("test-window");
        for _ in 0..10 { service.events(&[], 200); }
        service.refresh_for_attention(None);
        assert_eq!(service.state.lock().unwrap().last_refresh_finished_at, finished);
        {
            let mut state = service.state.lock().unwrap();
            state.last_refresh_finished_at = Some(std::time::Instant::now() - Duration::from_secs(6));
            state.refresh_in_progress = true;
        }
        assert!(!service.sweep_is_idle(SWEEP_IDLE_GRACE));
        service.events(&[], 200);
        assert!(service.state.lock().unwrap().refresh_in_progress);
        service.state.lock().unwrap().refresh_in_progress = false;
        assert!(service.sweep_is_idle(SWEEP_IDLE_GRACE));
        service.events(&[], 200);
        assert!(!service.sweep_is_idle(SWEEP_IDLE_GRACE));
        service.unsubscribe("test-window");
    }

    #[test]
    fn subscribed_attention_compares_the_sweep_start_even_if_it_finished_after_the_change() {
        let service = LiveBriefService::new(
            Arc::new(SessionManager::new()),
            crate::pty::monitor::new_metadata_store(),
        );
        service.subscribe("fixture");
        let start = Instant::now();
        let change = start + Duration::from_micros(1);
        {
            let mut state = service.state.lock().unwrap();
            state.last_refresh_started_at = Some(start);
            state.last_refresh_finished_at = Some(change + Duration::from_micros(1));
        }
        std::thread::sleep(REFRESH_MIN_INTERVAL + Duration::from_millis(50));
        let (_, counts) = crate::diag::cpu::capture(|| service.refresh_for_attention(Some(change)));
        assert_eq!(counts.livebrief_rounds, 1);
        // The rate limit has expired again. The published sweep covers this change.
        std::thread::sleep(REFRESH_MIN_INTERVAL + Duration::from_millis(50));
        let (_, counts) = crate::diag::cpu::capture(|| service.refresh_for_attention(Some(change)));
        assert_eq!(counts.livebrief_rounds, 0);
    }

    #[test]
    fn subscriptions_are_idempotent_per_window_and_destroy_removes_only_its_owner() {
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        service.subscribe("main");
        service.subscribe("child");
        service.subscribe("child");
        assert_eq!(service.subscribers.lock().unwrap().len(), 2);
        service.unsubscribe("child");
        service.unsubscribe("child");
        assert!(service.has_subscribers());
        assert_eq!(service.subscribers.lock().unwrap().len(), 1);
        service.unsubscribe("main");
        assert!(!service.has_subscribers());
        service.subscribe("child");
        assert_eq!(service.subscribers.lock().unwrap().len(), 1);
    }

    #[test]
    fn idle_ipc_refreshes_use_the_blocking_pool_without_blocking_the_async_worker() {
        let runtime = tokio::runtime::Builder::new_current_thread().enable_time().build().unwrap();
        for snapshots in [false, true] {
            let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
            let state = service.state.clone();
            let (locked_tx, locked_rx) = std::sync::mpsc::channel();
            let (release_tx, release_rx) = std::sync::mpsc::channel();
            let owner = std::thread::spawn(move || {
                let _guard = state.lock().unwrap();
                locked_tx.send(()).unwrap();
                // Bound a broken implementation's deadlock so the regression fails.
                release_rx.recv_timeout(Duration::from_secs(3)).is_ok()
            });
            locked_rx.recv().unwrap();
            runtime.block_on(async {
                let job = tokio::spawn(async move {
                    if snapshots { snapshots_on_blocking_pool(service).await.map(|_| ()) }
                    else { events_on_blocking_pool(service, vec![], Some(200), false).await.map(|_| ()) }
                });
                tokio::task::yield_now().await;
                assert!(release_tx.send(()).is_ok(), "IPC blocked the only async worker");
                job.await.unwrap().unwrap();
            });
            assert!(owner.join().unwrap());
        }
    }

    #[test]
    fn duplicate_mapping_mtime_ties_do_not_choose_a_random_owner() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        for pane in ["a", "b", "c"] {
            let path = dir.path().join(format!("{pane}.txt"));
            std::fs::write(&path, b"claude:session").unwrap();
            set_mtime(&path, 1_700_000_000);
        }
        assert_eq!(newest_pane_by_mapping_mtime(dir.path(), &["a", "b"]), None);
        assert_eq!(newest_pane_by_mapping_mtime(dir.path(), &["b", "a"]), None);
        set_mtime(&dir.path().join("c.txt"), 1_700_000_001);
        assert_eq!(newest_pane_by_mapping_mtime(dir.path(), &["a", "b", "c"]), Some("c".into()));
    }

    #[test]
    fn an_ended_snapshot_recovers_when_its_transcript_grows_again() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout-agent-1.jsonl");
        std::fs::write(&path, codex_user_line("before")).unwrap();
        let prior = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").unwrap();
        let ended = keep_last_picture(Some(&prior), unavailable_snapshot(test_binding(), "unavailable", "epoch"));
        assert_eq!(ended.brief.telemetry_health, "ended");
        assert_eq!(ended.brief.telemetry_detail.as_deref(), Some("readFailed"));
        append_codex_line(&path, "after");
        let recovered = poll_transcript(Some(&ended), &test_binding(), "codex", "agent-1", dir.path(), &Cell::new(0), &Cell::new(0)).unwrap();
        assert_eq!(recovered.brief.telemetry_health, "live");
        assert_eq!(user_message_texts(&recovered), vec!["before", "after"]);
    }

    fn codex_user_line(message: &str) -> String {
        format!("{{\"type\":\"event_msg\",\"payload\":{{\"type\":\"user_message\",\"message\":\"{message}\"}}}}\n")
    }

    fn user_message_texts(snapshot: &SessionSnapshot) -> Vec<String> {
        snapshot
            .events
            .iter()
            .filter_map(|event| match &event.kind {
                adapter::SemanticEventKind::UserMessage { text, .. } => Some(text.clone()),
                _ => None,
            })
            .collect()
    }

    fn claude_user_line(text: &str) -> String {
        format!(
            "{{\"type\":\"user\",\"timestamp\":\"2026-08-20T12:00:00.000Z\",\"message\":{{\"role\":\"user\",\"content\":[{{\"type\":\"text\",\"text\":{}}}]}}}}\n",
            serde_json::to_string(text).expect("encode text")
        )
    }

    #[test]
    fn transcript_prompts_keep_transcript_order() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("session.jsonl");
        let body: String = ["first prompt", "Go", "second prompt", "Go"]
            .iter()
            .map(|text| claude_user_line(text))
            .collect();
        std::fs::write(&path, body).expect("write transcript");

        let prompts = transcript_user_prompts(&path, "claude", MAX_RESTORED_PROMPTS)
            .expect("read prompts");

        let texts: Vec<&str> = prompts.iter().map(|prompt| prompt.text.as_str()).collect();
        assert_eq!(texts, vec!["first prompt", "Go", "second prompt", "Go"]);
    }

    /// Injected scaffolding reaches the transcript as `user` records but was
    /// never typed, so it must not become a turn mark.
    #[test]
    fn transcript_prompts_drop_injected_and_meta_records() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("session.jsonl");
        let mut body = claude_user_line("real prompt");
        body.push_str(&claude_user_line("<system-reminder>not typed</system-reminder>"));
        body.push_str(&claude_user_line("<command-name>/clear</command-name>"));
        body.push_str("{\"type\":\"user\",\"isMeta\":true,\"message\":{\"role\":\"user\",\"content\":\"meta\"}}\n");
        body.push_str("{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"reply\"}]}}\n");
        std::fs::write(&path, body).expect("write transcript");

        let prompts = transcript_user_prompts(&path, "claude", MAX_RESTORED_PROMPTS)
            .expect("read prompts");

        let texts: Vec<&str> = prompts.iter().map(|prompt| prompt.text.as_str()).collect();
        assert_eq!(texts, vec!["real prompt"]);
    }

    #[test]
    fn transcript_prompts_keep_only_the_newest_when_capped() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("session.jsonl");
        let body: String = (0..10).map(|index| claude_user_line(&format!("p{index}"))).collect();
        std::fs::write(&path, body).expect("write transcript");

        let prompts = transcript_user_prompts(&path, "claude", 3).expect("read prompts");

        let texts: Vec<&str> = prompts.iter().map(|prompt| prompt.text.as_str()).collect();
        assert_eq!(texts, vec!["p7", "p8", "p9"]);
    }

    /// An unmapped pane must yield nothing rather than guessing a transcript.
    #[test]
    fn pane_prompts_are_empty_without_a_mapping() {
        assert!(pane_transcript_user_prompts("pane-that-has-no-mapping-file", 10).is_empty());
    }

    fn set_mtime(path: &Path, seconds_since_epoch: u64) {
        let file = std::fs::OpenOptions::new().write(true).open(path).expect("open for set_modified");
        file.set_modified(UNIX_EPOCH + Duration::from_secs(seconds_since_epoch))
            .expect("set_modified");
    }

    /// A-1: a transcript over the bootstrap limit must still produce a live
    /// brief built from its tail instead of failing the whole session.
    #[test]
    fn an_oversized_transcript_bootstraps_from_its_tail_window() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let body: String = (0..200).map(|index| codex_user_line(&format!("m{index}"))).collect();
        std::fs::write(&path, &body).expect("write transcript");
        let file_len = std::fs::metadata(&path).expect("stat").len();

        let snapshot =
            bootstrap_transcript_windowed(&path, "codex", &test_binding(), "epoch", 512)
                .expect("windowed bootstrap");

        let texts = user_message_texts(&snapshot);
        assert!(!texts.is_empty(), "tail window must still yield events");
        assert!(texts.len() < 200, "only the tail window is decoded");
        assert_eq!(texts.last().map(String::as_str), Some("m199"));
        // Offsets stay absolute so the incremental tail read keeps working.
        assert_eq!(snapshot.cursor.read_offset, file_len);
        assert_eq!(snapshot.cursor.committed_offset, file_len);
        assert!(snapshot.cursor.pending_bytes.is_empty());
        assert_eq!(snapshot.brief.telemetry_health, "live");
    }

    /// A-1 follow-up: the tail cursor of a windowed bootstrap must advance.
    #[test]
    fn a_windowed_bootstrap_still_advances_on_append() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let body: String = (0..200).map(|index| codex_user_line(&format!("m{index}"))).collect();
        std::fs::write(&path, &body).expect("write transcript");
        let snapshot =
            bootstrap_transcript_windowed(&path, "codex", &test_binding(), "epoch", 512)
                .expect("windowed bootstrap");

        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("open append")
            .write_all(codex_user_line("tail").as_bytes())
            .expect("append record");
        let metadata = std::fs::metadata(&path).expect("stat appended transcript");
        let advanced =
            advance_transcript_with_history(snapshot, &metadata, &test_binding(), "epoch", &mut TranscriptHistory::default())
                .expect("advance tail");

        assert_eq!(advanced.cursor.read_offset, metadata.len());
        assert_eq!(advanced.cursor.committed_offset, metadata.len());
        assert_eq!(user_message_texts(&advanced).last().map(String::as_str), Some("tail"));
    }

    /// A-2: one giant, non-UTF-8 or unparsable line must not blank the session.
    #[test]
    fn malformed_lines_are_skipped_without_losing_the_good_ones() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let mut body: Vec<u8> = Vec::new();
        body.extend_from_slice(codex_user_line("first").as_bytes());
        // Oversized single line (base64 attachment shaped).
        body.extend_from_slice(b"{\"blob\":\"");
        body.extend(std::iter::repeat(b'A').take(MAX_LINE_BYTES + 16));
        body.extend_from_slice(b"\"}\n");
        // Invalid UTF-8 line.
        body.extend_from_slice(&[0xff, 0xfe, b'\n']);
        // Complete but unparsable JSON line.
        body.extend_from_slice(b"this is not json\n");
        body.extend_from_slice(codex_user_line("second").as_bytes());
        std::fs::write(&path, &body).expect("write transcript");
        let file_len = std::fs::metadata(&path).expect("stat").len();

        let snapshot = bootstrap_transcript(&path, "codex", &test_binding(), "epoch").expect("bootstrap");

        assert_eq!(user_message_texts(&snapshot), vec!["first".to_string(), "second".to_string()]);
        assert_eq!(snapshot.brief.telemetry_health, "live");
        assert_eq!(snapshot.cursor.committed_offset, file_len);
    }

    fn check_badge_gap(first: &[u8], tail: Option<&[u8]>, later_jobs: usize) {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("gap.jsonl");
        let mut binding = test_binding();
        binding.agent_kind = "claude-codex".into();
        let initial = concat!(
            r#"{"type":"user","timestamp":"2026-10-08T05:00:00Z","message":{"content":"old"}}"#, "\n",
            r#"{"type":"tool_result","timestamp":"2026-10-08T05:00:02Z","tool_use_id":"call","toolUseResult":{"backgroundTaskId":"job"}}"#, "\n",
            r#"{"type":"assistant","timestamp":"2026-10-08T05:00:03Z","message":{"stop_reason":"end_turn"}}"#, "\n",
        );
        std::fs::write(&path, [initial.as_bytes(), first].concat()).unwrap();
        let mut snapshot = bootstrap_transcript(&path, "claude-codex", &binding, "epoch").unwrap();
        if let Some(tail) = tail {
            // Pending bytes are not a gap until they are actually discarded.
            let work = snapshot.brief.autonomy.as_ref().unwrap().running_background;
            assert_eq!((work.command, work.partial), (1, false));
            std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(tail).unwrap();
            snapshot = advance_transcript_with_history(
                snapshot, &path.metadata().unwrap(), &binding, "epoch", &mut TranscriptHistory::default(),
            ).unwrap();
        }
        // A gap inside the current process cannot be revoked merely because
        // the oldest retained record predates that process.
        let start = adapter::parse_timestamp("2026-10-08T05:00:01Z").unwrap();
        let current = snapshot.adapter.autonomy_at(unix_ms(), Some(start));
        for state in [snapshot.brief.autonomy.as_ref().unwrap(), &current] {
            assert_eq!(state.turn_state, autonomy::TurnState::Complete);
            assert_eq!(state.armed_background_count, 1 + later_jobs);
            let shown = state.running_background;
            assert_eq!((shown.command, shown.agent, shown.partial), (0, later_jobs, true));
        }
    }

    fn oversized_completion() -> String {
        let content = format!(
            "<task-notification><task-id>job</task-id><status>completed</status><output>{}</output></task-notification>",
            "x".repeat(MAX_LINE_BYTES),
        );
        serde_json::json!({"type":"queue-operation","operation":"enqueue","content":content}).to_string() + "\n"
    }

    const LATER_JOB: &str = concat!(
        r#"{"type":"tool_result","timestamp":"2026-10-08T05:00:06Z","tool_use_id":"next","toolUseResult":{"agentId":"child","isAsync":true}}"#, "\n",
    );

    #[test]
    fn badge_gap_oversized_completion_during_bootstrap() {
        check_badge_gap(oversized_completion().as_bytes(), None, 0);
    }

    #[test]
    fn badge_gap_split_oversized_completion_on_append() {
        let record = oversized_completion() + LATER_JOB;
        let (first, tail) = record.as_bytes().split_at(MAX_LINE_BYTES - 1);
        check_badge_gap(first, Some(tail), 1);
    }

    #[test]
    fn badge_gap_invalid_utf8_before_a_known_start() {
        let bytes = [b"\xff\n".as_slice(), LATER_JOB.as_bytes()].concat();
        check_badge_gap(&bytes, None, 1);
    }

    #[test]
    fn badge_gap_malformed_json_on_append() {
        let tail = format!("{{bad json}}\n{LATER_JOB}");
        check_badge_gap(b"", Some(tail.as_bytes()), 1);
    }

    fn grok_chunk(n: usize, update: &str, prompt: usize, text: &str) -> String {
        serde_json::json!({"timestamp":1786900000,"method":"session/update","params":{"sessionId":"G1",
            "update":{"sessionUpdate":update,"content":{"type":"text","text":text},"_meta":{"promptIndex":prompt}},
            "_meta":{"eventId":format!("G1-{n}"),"promptId":format!("P{prompt}")}}}).to_string() + "\n"
    }

    fn grok_messages(path: &Path, snapshot: &SessionSnapshot) -> Vec<String> {
        snapshot.events.iter().filter_map(|event| match &event.kind {
            SemanticEventKind::UserMessage { text, .. } | SemanticEventKind::AgentMessage { text } => Some(text.clone()),
            _ => None,
        }).chain(transcript_user_prompts(path, "grok", 8).unwrap().into_iter().map(|prompt| prompt.text)).collect()
    }

    #[test]
    fn grok_chunks_fold_into_one_message_that_keeps_its_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("updates.jsonl");
        let mut records = grok_chunk(0, "user_message_chunk", 0, "hello ") + &grok_chunk(1, "user_message_chunk", 0, "\n")
            + &grok_chunk(2, "user_message_chunk", 0, " big world");
        for n in 0..400 { records += &grok_chunk(10 + n, "agent_message_chunk", 0, &format!("{n},")); }
        std::fs::write(&path, &records).unwrap();
        let binding = dormancy_binding("grok", "G1", "pane");
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        let reply = (0..400).map(|n| format!("{n},")).collect::<String>();
        let prompt = "hello \n big world".to_string();
        assert_eq!(grok_messages(&path, &snapshot), vec![prompt.clone(), reply.clone(), prompt.clone()]);
        assert_eq!(snapshot.brief.latest_instruction.as_deref(), Some(prompt.as_str()));
        assert_eq!(snapshot.brief.task.as_deref(), Some(prompt.as_str()));
        assert_eq!(snapshot.events[0].event_id, "G1-0:0");
        assert_eq!(snapshot.events[1].event_id, "G1-10:0");
        assert_eq!(snapshot.events[1].source_byte_end, records.len() as u64);
        // The naming proof follows the grown body.
        let plan = snapshot.reducer.naming_plan();
        assert_eq!(naming::project(&plan, snapshot.events.iter()).len(), 2);

        // A later prompt and a tool in the middle of a reply each start anew.
        let tool = serde_json::json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":"c","title":"read_file"},
            "_meta":{"eventId":"tool"}}}).to_string() + "\n";
        records += &(grok_chunk(500, "user_message_chunk", 1, "again") + &grok_chunk(501, "agent_message_chunk", 1, "a")
            + &tool + &grok_chunk(502, "agent_message_chunk", 1, "b") + &grok_chunk(503, "user_message_chunk", 2, "third")
            + &grok_chunk(504, "user_message_chunk", 3, "fourth"));
        std::fs::write(&path, &records).unwrap();
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        let shown: Vec<_> = grok_messages(&path, &snapshot);
        assert_eq!(&shown[2..7], ["again", "a", "b", "third", "fourth"]);
    }

    #[test]
    fn events_that_left_the_ring_or_the_read_window_are_reported() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("updates.jsonl");
        let tool = |n: usize| serde_json::json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":format!("c{n}"),
            "title":"read_file"},"_meta":{"eventId":format!("e{n}")}}}).to_string() + "\n";
        for (count, omitted) in [(RING_CAPACITY, false), (RING_CAPACITY + 1, true)] {
            std::fs::write(&path, (0..count).map(tool).collect::<String>()).unwrap();
            let read = read_dormancy_record_events(&path, "grok", "G1", "pane").unwrap();
            assert_eq!((read.events.len(), read.older_omitted), (RING_CAPACITY, omitted));
        }
        std::fs::write(&path, (0..8).map(tool).collect::<String>()).unwrap();
        let binding = dormancy_binding("grok", "G1", "pane");
        let windowed = bootstrap_transcript_windowed(&path, "grok", &binding, "epoch", tool(0).len() as u64 * 3).unwrap();
        assert!(windowed.events.len() < 8 && windowed.adapter.history_omitted());
    }

    #[test]
    fn grok_prompt_that_grows_replaces_its_instruction_and_reply_keeps_its_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("updates.jsonl");
        let binding = dormancy_binding("grok", "G1", "pane");
        let reply_time = |snapshot: &SessionSnapshot| snapshot.adapter.presend_reply_time(snapshot.events.back().unwrap());
        let mut records = grok_chunk(0, "user_message_chunk", 0, "first task") + &grok_chunk(1, "agent_message_chunk", 0, "do")
            + &grok_chunk(2, "agent_message_chunk", 0, "ne");
        std::fs::write(&path, &records).unwrap();
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        assert_eq!(reply_time(&snapshot), Some(1_786_900_000_000));
        // After a tool the reply is a message of its own.
        let tool = serde_json::json!({"params":{"update":{"sessionUpdate":"tool_call","toolCallId":"c","title":"read_file"},
            "_meta":{"eventId":"tool"}}}).to_string() + "\n";
        records += &(tool + &grok_chunk(3, "agent_message_chunk", 0, "after"));
        std::fs::write(&path, &records).unwrap();
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        assert_eq!(reply_time(&snapshot), Some(1_786_900_000_000));

        records += &(grok_chunk(4, "user_message_chunk", 1, "second ") + &grok_chunk(5, "user_message_chunk", 1, "task"));
        std::fs::write(&path, &records).unwrap();
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        assert_eq!(snapshot.brief.task.as_deref(), Some("first task / second task"));
        assert_eq!(snapshot.brief.latest_instruction.as_deref(), Some("second task"));

        records += &(grok_chunk(6, "user_message_chunk", 2, "ok") + &grok_chunk(7, "user_message_chunk", 2, ", now test it"));
        std::fs::write(&path, &records).unwrap();
        let snapshot = bootstrap_transcript(&path, "grok", &binding, "epoch").unwrap();
        assert_eq!(snapshot.brief.latest_instruction.as_deref(), Some("ok, now test it"));
        assert_eq!(snapshot.brief.task.as_deref(), Some("first task / second task / ok, now test it"));
        let named = naming::project(&snapshot.reducer.naming_plan(), snapshot.events.iter());
        assert!(named.iter().any(|event| matches!(&event.kind,
            SemanticEventKind::UserMessage { text, .. } if text == "ok, now test it")));
    }

    #[test]
    fn folded_grok_message_stops_at_its_bound() {
        let mut text = "a".repeat(MAX_FOLDED_BYTES - 1);
        append_chunk(&mut text, "あい");
        append_chunk(&mut text, "tail");
        assert_eq!(text, "a".repeat(MAX_FOLDED_BYTES - 1) + FOLD_OMITTED);
    }

    #[test]
    fn image_message_over_one_mib_keeps_text_and_original_byte_range() {
        let image = "A".repeat(MAX_LINE_BYTES + 32);
        let line = format!(r#"{{"type":"user","message":{{"content":[{{"type":"text","text":"[Image #1] test"}},{{"type":"image","source":{{"type":"base64","media_type":"image/png","data":"{image}"}}}}]}}}}"#);
        let bytes = format!("{line}\n");
        let parsed = complete_line_records(bytes.as_bytes(), 101);
        assert_eq!(parsed.skipped, 0);
        let (text, range) = &parsed.records[0];
        assert_eq!((range.start, range.end), (101, 101 + bytes.len() as u64));
        assert!(text.contains("[Image #1] test"));
        assert!(live_record(text).unwrap().len() < 1024);
    }

    #[test]
    fn codex_large_user_event_keeps_its_caption_and_waits_for_lf() {
        let event = serde_json::json!({"type":"event_msg","payload":{"type":"user_message",
            "images":[format!("data:image/png;base64,{}", "A".repeat(MAX_LINE_BYTES + 32))],
            "message":"[Image #1] look"}});
        let bytes = format!("{event}\n");
        let pending = complete_line_records(&bytes.as_bytes()[..bytes.len()-1], 101);
        assert_eq!((pending.skipped, pending.committed_end), (0, 101));
        assert!(pending.pending_bytes.is_empty());
        let parsed = complete_line_records(bytes.as_bytes(), 101);
        assert_eq!(parsed.skipped, 0);
        let (text, range) = parsed.records[0];
        let compact = live_record(text).unwrap();
        assert!(compact.len() < 1024);
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let events = adapter.decode_record(&compact, range, 1).unwrap();
        assert!(matches!(&events[0].kind, SemanticEventKind::UserMessage { text, .. } if text == "look"));
        assert_eq!(events[0].source_byte_end, 101 + bytes.len() as u64);
    }

    #[test]
    fn codex_image_live_tail_replays_once_with_original_offsets() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let header = "{\"type\":\"turn_context\",\"payload\":{\"turn_id\":\"turn\"}}\n";
        let line = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<image name=[Image #1] path=/tmp/example.png>"},
            {"type":"input_image","image_url":format!("data:image/png;base64,{}", "A".repeat(MAX_LINE_BYTES*4))},
            {"type":"input_text","text":"</image>"},{"type":"input_text","text":"[Image #1] look"}]}}).to_string();
        let split = MAX_LINE_BYTES + 64;
        std::fs::write(&path, format!("{header}{}", &line[..split])).unwrap();
        let binding = test_binding();
        let prior = bootstrap_transcript(&path, "codex", &binding, "epoch").unwrap();
        assert!(prior.cursor.pending_bytes.is_empty());
        assert_eq!(prior.cursor.committed_offset, header.len() as u64);
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}\r", &line[split..]).unwrap();
        let full = advance_transcript_with_history(prior, &path.metadata().unwrap(), &binding, "epoch", &mut TranscriptHistory::default()).unwrap();
        assert_eq!(user_message_texts(&full), ["look"]);
        assert_eq!(full.events[0].source_byte_start, header.len() as u64);
        assert_eq!(full.events[0].source_byte_end, path.metadata().unwrap().len());
        let range = ByteRange { start: header.len() as u64, end: full.cursor.committed_offset };
        let mut input = std::fs::File::open(&path).unwrap();
        let row = archive_images::read_codex_row(&mut input, range).unwrap().unwrap();
        let expected = JournalEvent::from_raw_line(full.events[0].clone(), &line);
        let mut journal = JournalEvent::from_raw_line(full.events[0].clone(), &row.text);
        row.restore_hashes(&mut journal);
        assert_eq!(journal.raw_hash, expected.raw_hash);
        assert_eq!(journal.source_hash, expected.source_hash);
        // The initial tail can begin inside an image.
        let cut = bootstrap_transcript_windowed(&path, "codex", &binding, "epoch", 2 * MAX_LINE_BYTES as u64).unwrap();
        assert_eq!(user_message_texts(&cut), ["look"]);
        write!(file, "{}", codex_user_line("look")).unwrap();
        let restored = bootstrap_transcript(&path, "codex", &binding, "epoch").unwrap();
        assert_eq!(user_message_texts(&restored), ["look"]);
        assert_eq!(restored.cursor.committed_offset, path.metadata().unwrap().len());
    }

    #[test]
    fn codex_image_beyond_viewer_limit_preserves_the_live_turn() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        let binding = test_binding();
        std::fs::write(&path, codex_user_line("before")).unwrap();
        let prior = bootstrap_transcript(&path, "codex", &binding, "epoch").unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", serde_json::json!({"type":"turn_context","payload":{"turn_id":"turn"}})).unwrap();
        file.write_all(br#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,"#).unwrap();
        let block = vec![b'A'; archive_scan::BLOCK];
        for _ in 0..=archive_images::MAX_IMAGE_LINE / block.len() as u64 { file.write_all(&block).unwrap(); }
        file.write_all(br#""},{"type":"input_text","text":"look"}]}}"#).unwrap();
        writeln!(file, "\n{}", codex_user_line("look").trim_end()).unwrap();
        let next = advance_transcript_with_history(prior, &path.metadata().unwrap(), &binding, "epoch", &mut TranscriptHistory::default()).unwrap();
        assert_eq!(user_message_texts(&next), ["before", "look"]);
        assert_eq!(next.cursor.committed_offset, path.metadata().unwrap().len());
    }

    #[test]
    fn image_live_tail_resumes_a_large_unterminated_record_without_carrying_data() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("session.jsonl");
        let record = serde_json::json!({"type":"user","message":{"content":[
            {"type":"text","text":"[Image #1] hello"},
            {"type":"image","source":{"type":"base64","media_type":"image/png","data":"A".repeat(MAX_LINE_BYTES+128)}}
        ]}}).to_string();
        let split = MAX_LINE_BYTES + 32;
        std::fs::write(&path, &record.as_bytes()[..split]).unwrap();
        let mut binding = test_binding();
        binding.agent_kind = "claude".into();
        let snapshot = bootstrap_transcript(&path, "claude", &binding, "epoch").unwrap();
        assert!(snapshot.cursor.pending_bytes.is_empty());
        assert_eq!(snapshot.cursor.read_offset, 0);
        assert!(reuses_prior_snapshot(Some(&snapshot), &path, &path.metadata().unwrap(), &binding));
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        writeln!(file, "{}", &record[split..]).unwrap();
        let full = advance_transcript_with_history(snapshot, &path.metadata().unwrap(), &binding, "epoch", &mut TranscriptHistory::default()).unwrap();
        assert_eq!(user_message_texts(&full), vec!["[Image #1] hello"]);
        assert_eq!(full.cursor.committed_offset, record.len() as u64 + 1);
    }

    #[test]
    fn complete_line_records_counts_skips_and_keeps_offsets_absolute() {
        let mut bytes: Vec<u8> = Vec::new();
        bytes.extend_from_slice(b"{\"a\":1}\n");
        bytes.extend_from_slice(&[0xff, b'\n']);
        bytes.extend_from_slice(b"{\"b\":2}\n");
        bytes.extend_from_slice(b"partial");
        let parsed = complete_line_records(&bytes, 1_000);
        assert_eq!(parsed.skipped, 1);
        assert_eq!(parsed.records.len(), 2);
        assert_eq!(parsed.records[0].1.start, 1_000);
        assert_eq!(parsed.records[1].1.start, 1_010);
        assert_eq!(parsed.committed_end, 1_018);
        assert_eq!(parsed.pending_bytes, b"partial".to_vec());
    }

    #[test]
    fn an_overlong_unterminated_fragment_is_not_carried_in_the_cursor() {
        let mut bytes: Vec<u8> = Vec::new();
        bytes.extend_from_slice(b"{\"a\":1}\n");
        bytes.extend(std::iter::repeat(b'A').take(MAX_LINE_BYTES + 1));
        let parsed = complete_line_records(&bytes, 0);
        assert_eq!(parsed.records.len(), 1);
        assert!(parsed.pending_bytes.is_empty());
        assert_eq!(parsed.skipped, 1);
        assert_eq!(parsed.committed_end, bytes.len() as u64);
    }

    /// A-3: duplicated transcripts for one session id resolve to the newest.
    #[test]
    fn newest_path_by_mtime_prefers_the_most_recent_file() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let stale = dir.path().join("stale.jsonl");
        let fresh = dir.path().join("fresh.jsonl");
        let missing = dir.path().join("missing.jsonl");
        std::fs::write(&stale, b"{}\n").expect("write stale");
        std::fs::write(&fresh, b"{}\n").expect("write fresh");
        set_mtime(&stale, 1_700_000_000);
        set_mtime(&fresh, 1_700_000_600);

        let picked = newest_path_by_mtime(vec![missing, stale.clone(), fresh.clone()]);
        assert_eq!(picked, Some(fresh));

        let only_stale = newest_path_by_mtime(vec![stale.clone()]);
        assert_eq!(only_stale, Some(stale));
        assert_eq!(newest_path_by_mtime(Vec::new()), None);
    }

    /// A-4: duplicated (kind, session id) mappings keep the newest pane live.
    fn fix1_set_directory_mtime(path: &Path, modified: SystemTime) {
        let mut options = std::fs::OpenOptions::new(); options.read(true);
        #[cfg(windows)] {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x02000000).access_mode(0x0100);
        }
        options.open(path).unwrap().set_times(std::fs::FileTimes::new().set_modified(modified)).unwrap();
    }

    fn fix1_age_transcript_tree(root: &Path) {
        let mut pending = vec![root.to_path_buf()];
        let mut directories = Vec::new();
        while let Some(path) = pending.pop() {
            for entry in std::fs::read_dir(&path).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() { pending.push(path); }
            }
            directories.push(path);
        }
        let modified = SystemTime::now() - Duration::from_secs(5);
        for path in directories { fix1_set_directory_mtime(&path, modified); }
    }

    #[test]
    fn fix1_b01_deep_claude_auxiliary_directories_keep_miss_caching_and_fast_creation() {
        for kind in ["claude", "claude-codex"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("projects");
            let project = root.join("synthetic-project");
            for index in 0..8 {
                std::fs::create_dir_all(project.join(format!("session-{index}")).join("tool-results").join("details")).unwrap();
            }
            fix1_age_transcript_tree(&root);
            let roots = [root.clone()];
            let limit = 3;
            let stamps = transcript_directory_stamps(kind, "test", &roots, limit)
                .expect("auxiliary directories below project depth must not consume the limit").entries;
            assert_eq!(stamps.len(), 2);
            assert!(stamps.iter().all(|(path, _)| path == &root || path == &project));
            let id = Uuid::new_v4().to_string();
            let path = project.join(format!("{id}.jsonl"));
            let walks = Cell::new(0);
            let locate = |_: &str, _: &str| {
                walks.set(walks.get() + 1);
                path.is_file().then(|| path.clone())
            };
            let now = Instant::now();
            assert_eq!(locate_with_miss_cache_in_roots_limited(kind, &id, &roots, now, limit, &locate), None);
            assert_eq!(locate_with_miss_cache_in_roots_limited(kind, &id, &roots, now, limit, &locate), None);
            assert_eq!(walks.get(), 1);
            std::fs::write(&path, b"{}\n").unwrap();
            assert_eq!(locate_with_miss_cache_in_roots_limited(kind, &id, &roots,
                now + Duration::from_secs(1), limit, &locate), Some(path));
            assert_eq!(walks.get(), 2, "creation in a watched project invalidates the miss before the TTL");
        }
    }

    #[test]
    fn fix1_b01_provider_stamp_depths_apply_to_global_and_account_roots() {
        for (kind, components) in [
            ("claude", vec!["project"]),
            ("claude-codex", vec!["project"]),
            ("codex", vec!["2026", "11", "12"]),
            ("grok", vec!["group", "session"]),
        ] {
            for account in [false, true] {
                if account && !matches!(kind, "codex" | "grok") { continue; }
                let dir = tempfile::tempdir().unwrap();
                let root = if account {
                    dir.path().join("cli_account_homes").join(kind).join("synthetic-profile").join("sessions")
                } else { dir.path().join("global").join(kind) };
                let mut deepest = root.clone();
                for component in &components { deepest.push(component); }
                std::fs::create_dir_all(deepest.join("auxiliary").join("ignored")).unwrap();
                fix1_age_transcript_tree(&root);
                let stamps = transcript_directory_stamps(kind, "test", &[root.clone()], components.len() + 1)
                    .expect("only record-layout directories count toward the limit").entries;
                assert_eq!(stamps.len(), components.len() + 1);
                assert!(stamps.iter().any(|(path, _)| path == &deepest));
                assert!(stamps.iter().all(|(path, _)| path.strip_prefix(&root).unwrap().components().count() <= components.len()));
            }
        }
    }

    #[test]
    fn fix1_b01_unavailable_stamps_keep_the_thirty_second_miss_suppression() {
        for case in ["over-limit", "ahead-of-the-clock", "not-a-directory"] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("projects");
            let limit = 2;
            match case {
                "over-limit" => {
                    std::fs::create_dir_all(root.join("project-a")).unwrap();
                    std::fs::create_dir_all(root.join("project-b")).unwrap();
                    fix1_age_transcript_tree(&root);
                }
                "ahead-of-the-clock" => {
                    std::fs::create_dir_all(&root).unwrap();
                    fix1_set_directory_mtime(&root, SystemTime::now() + Duration::from_secs(3_600));
                }
                _ => std::fs::write(&root, b"synthetic non-directory").unwrap(),
            }
            let roots = [root];
            assert!(transcript_directory_stamps("claude", "test", &roots, limit).is_none(), "{case}");
            let id = Uuid::new_v4().to_string();
            let walks = Cell::new(0);
            let locate = |_: &str, _: &str| -> Option<PathBuf> {
                walks.set(walks.get() + 1);
                None
            };
            let now = Instant::now();
            assert_eq!(locate_with_miss_cache_in_roots_limited("claude", &id, &roots, now, limit, &locate), None);
            assert_eq!(locate_with_miss_cache_in_roots_limited("claude", &id, &roots,
                now + Duration::from_secs(1), limit, &locate), None);
            assert_eq!(walks.get(), 1, "{case}: unavailable stamps must fall back to the TTL");
            assert_eq!(locate_with_miss_cache_in_roots_limited("claude", &id, &roots,
                now + Duration::from_secs(29), limit, &locate), None);
            assert_eq!(walks.get(), 1, "{case}");
            assert_eq!(locate_with_miss_cache_in_roots_limited("claude", &id, &roots,
                now + MISSING_TRANSCRIPT_TTL, limit, &locate), None);
            assert_eq!(walks.get(), 2, "{case}: discovery resumes when the TTL expires");
        }
    }

    #[test]
    fn c1b_miss_stamps_keep_stable_walk_suppression_and_avoid_recent_mtime_collisions() {
        for stable in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path().join("records");
            std::fs::create_dir(&root).unwrap();
            let modified = SystemTime::now() - Duration::from_secs(if stable { 5 } else { 0 });
            let stamp = |time| {
                let mut options = std::fs::OpenOptions::new(); options.read(true);
                #[cfg(windows)] {
                    use std::os::windows::fs::OpenOptionsExt;
                    options.custom_flags(0x02000000).access_mode(0x0100); // BACKUP_SEMANTICS + WRITE_ATTRIBUTES
                }
                options.open(&root).unwrap().set_times(std::fs::FileTimes::new().set_modified(time)).unwrap();
            };
            stamp(modified);
            let snapshot = transcript_directory_stamps("claude", "test", &[root.clone()], MAX_TRANSCRIPT_STAMP_DIRECTORIES).unwrap();
            assert_eq!(snapshot.retry_after, if stable { MISSING_TRANSCRIPT_TTL } else { SETTLING_TRANSCRIPT_TTL });
            let id = Uuid::new_v4().to_string();
            let path = root.join(format!("{id}.jsonl"));
            let walks = Cell::new(0);
            let locate = |_: &str, _: &str| {
                walks.set(walks.get() + 1);
                path.is_file().then(|| path.clone())
            };
            let now = Instant::now();
            assert_eq!(locate_with_miss_cache_in_roots("claude", &id, &[root.clone()], now, &locate), None);
            assert_eq!(locate_with_miss_cache_in_roots("claude", &id, &[root.clone()], now, &locate), None);
            assert_eq!(walks.get(), 1);
            std::fs::write(&path, b"{}\n").unwrap();
            if !stable { stamp(modified); } // Simulate a coarse filesystem mtime tick.
            assert_eq!(locate_with_miss_cache_in_roots("claude", &id, &[root.clone()], now, &locate),
                if stable { Some(path.clone()) } else { None });
            assert_eq!(walks.get(), if stable { 2 } else { 1 });
            if !stable {
                assert_eq!(locate_with_miss_cache_in_roots("claude", &id, &[root.clone()],
                    now + Duration::from_secs(1), &locate), None);
                assert_eq!(walks.get(), 1);
                assert_eq!(locate_with_miss_cache_in_roots("claude", &id, &[root],
                    now + SETTLING_TRANSCRIPT_TTL, &locate), Some(path));
                assert_eq!(walks.get(), 2, "a directory made a moment ago is searched again once it settles");
            }
        }
    }

    #[test]
    fn fresh_projects_reveal_the_first_record_on_the_next_lookup() {
        for kind in ["claude", "claude-codex", "grok"] {
            let dir = tempfile::tempdir().unwrap();
            let _home = crate::unit_test_dirs::fixture_home(&dir);
            let id = Uuid::new_v4().to_string();
            let project = match kind {
                "claude" => crate::ailog::claude_root().unwrap().join("project"),
                "claude-codex" => crate::ailog::claude_codex_root().unwrap().join("project"),
                _ => crate::ailog::grok_root().unwrap().join("group").join(&id),
            };
            std::fs::create_dir_all(&project).unwrap();
            let recent = SystemTime::now() - Duration::from_millis(500);
            fix1_set_directory_mtime(&project, recent);
            let lookup = || locate_transcript_for_session(kind, &id, "target").unwrap();
            assert_eq!(lookup(), None);
            let path = if kind == "grok" { project.join("updates.jsonl") }
                else { project.join(format!("{id}.jsonl")) };
            std::fs::write(&path, b"{}\n").unwrap();
            // Creating the first record may not advance a new project's coarse stamp.
            fix1_set_directory_mtime(&project, recent);
            assert_eq!(lookup(), Some(path), "{kind}");
        }
    }

    #[test]
    fn c1b_first_transcript_creation_invalidates_shared_reader_misses_before_the_ttl() {
        for kind in ["claude", "claude-codex", "codex", "grok"] {
            let dir = tempfile::tempdir().unwrap();
            let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
            let root = match kind {
                "claude" => crate::ailog::claude_root().unwrap(),
                "claude-codex" => crate::ailog::claude_codex_root().unwrap(),
                "codex" => crate::ailog::codex_root().unwrap(),
                _ => crate::ailog::grok_root().unwrap(),
            };
            let id = Uuid::new_v4().to_string();
            let parent = root.join("nested");
            std::fs::create_dir_all(&parent).unwrap();
            fix1_age_transcript_tree(&root);
            assert_eq!(locate_transcript_cached(kind, &id), None);
            // Creation in an existing nested directory does not touch the root.
            let path = if kind == "grok" {
                std::fs::create_dir_all(parent.join(&id)).unwrap();
                parent.join(&id).join("updates.jsonl")
            } else { parent.join(format!("{id}.jsonl")) };
            std::fs::write(&path, b"{}\n").unwrap();
            assert_eq!(locate_transcript_for_session(kind, &id, "synthetic-pty").unwrap(),
                Some(path.clone()), "{kind} must recover without waiting thirty seconds");
            assert_eq!(locate_transcript_cached(kind, &id), Some(path));
        }
    }

    #[test]
    fn c1b_shared_dashboard_control_api_and_livebrief_readers_keep_the_recovered_picture() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let id = Uuid::new_v4().to_string();
        let root = crate::ailog::claude_root().unwrap().join("project");
        std::fs::create_dir_all(&root).unwrap();
        fix1_age_transcript_tree(root.parent().unwrap());
        let mut binding = test_binding();
        binding.agent_kind = "claude".into(); binding.agent_session_id = id.clone();
        let locate = |kind: &str, id: &str| locate_transcript_for_session(kind, id, "synthetic-pty").unwrap();
        let missing = refresh_bound_transcript(None, &binding, "claude", &id, "epoch", &mut TranscriptHistory::default(), &locate).unwrap();
        assert_eq!(missing.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
        let path = root.join(format!("{id}.jsonl"));
        std::fs::write(&path, format!("{}\n", serde_json::json!({"type":"user","sessionId":id,
            "message":{"content":"synthetic operator request"}}))).unwrap();
        let recovered = refresh_bound_transcript(Some(&missing), &binding, "claude", &id, "epoch", &mut TranscriptHistory::default(), &locate).unwrap();
        assert_eq!(recovered.brief.telemetry_health, "live");
        assert_eq!(recovered.brief.binding.agent_session_id, id);
        assert_eq!(user_message_texts(&recovered), ["synthetic operator request"]);
        assert_eq!(recovered.brief.latest_instruction.as_deref(), Some("synthetic operator request"));
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        {
            let mut state = service.state.lock().unwrap();
            state.sessions_mut().insert(binding.pty_session_id.clone(), recovered.clone());
            state.last_refresh_finished_at = Some(Instant::now());
        }
        service.subscribe("synthetic-view");
        let events = service.events(&[binding.pty_session_id.clone()], 50);
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].events.len(), 1);
        assert_eq!(events[0].telemetry_health, "live");
        let excerpt = excerpt::build_context_excerpt(&recovered.brief, &events[0].events, 4096).unwrap();
        assert!(excerpt.text.contains("synthetic operator request"));
        assert_eq!(transcript_user_prompts(&path, "claude", 10).unwrap().len(), 1);
    }

    #[test]
    fn c1b_oversized_append_stops_incremental_reading_and_uses_the_existing_tail_window() {
        let dir = tempfile::tempdir().unwrap();
        let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("rollout.jsonl");
        std::fs::write(&path, codex_user_line("old")).unwrap();
        let binding = test_binding();
        let snapshot = bootstrap_transcript(&path, "codex", &binding, "epoch").unwrap();
        let mut file = std::fs::OpenOptions::new().write(true).open(&path).unwrap();
        file.set_len(snapshot.cursor.read_offset + MAX_BOOTSTRAP_BYTES + 4096).unwrap();
        file.seek(SeekFrom::End(0)).unwrap();
        file.write_all(b"\n").unwrap();
        file.write_all(codex_user_line("latest").as_bytes()).unwrap();
        let metadata = std::fs::metadata(&path).unwrap();
        assert!(advance_transcript_with_history(snapshot.clone(), &metadata, &binding, "epoch", &mut TranscriptHistory::default()).is_err(),
            "an incremental read must not allocate the complete oversized append");
        let recovered = refresh_bound_transcript(Some(&snapshot), &binding, "codex", "agent-1",
            "epoch", &mut TranscriptHistory::default(), |_, _| Some(path.clone())).unwrap();
        assert_eq!(user_message_texts(&recovered), ["latest"]);
        assert!(recovered.brief.naming_plan.as_ref().unwrap().coverage.source_unknown);
        assert_eq!(recovered.cursor.read_offset, metadata.len());
    }

    #[test]
    fn a_missing_transcript_is_not_searched_for_again_for_thirty_seconds() {
        // One walk of ~/.claude/projects/** per miss, for a dashboard that
        // refreshes once a second and re-asks on every status change. Panes
        // that have not been spoken to yet, and agents that have exited, miss
        // every time.
        let start = Instant::now();
        let mut missing = MissingTranscripts::default();
        missing.record("claude", "s1", false, start, MISSING_TRANSCRIPT_TTL);
        assert!(missing.suppressed("claude", "s1", start + Duration::from_secs(29)));
        assert!(!missing.suppressed("claude", "s1", start + MISSING_TRANSCRIPT_TTL), "the walk comes back");
        // Neither another session nor the same id under another agent is covered.
        assert!(!missing.suppressed("claude", "s2", start));
        assert!(!missing.suppressed("codex", "s1", start));
        // Finding it forgets the miss at once.
        missing.record("claude", "s1", true, start, MISSING_TRANSCRIPT_TTL);
        assert!(!missing.suppressed("claude", "s1", start));
        // Aged-out rows do not pile up, one per session id ever seen.
        missing.record("claude", "gone", false, start, MISSING_TRANSCRIPT_TTL);
        missing.record("claude", "s3", false, start + MISSING_TRANSCRIPT_TTL, MISSING_TRANSCRIPT_TTL);
        assert_eq!(missing.seen.len(), 1);
    }

    #[test]
    fn found_transcript_paths_are_cached_by_kind_and_id_and_rediscovered_if_moved() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let old = dir.path().join("old.jsonl");
        let new = dir.path().join("new.jsonl");
        std::fs::write(&old, b"transcript").unwrap();
        let id = Uuid::new_v4().to_string();
        let walks = Cell::new(0);
        let moved = Cell::new(false);
        let locate = |_: &str, _: &str| {
            walks.set(walks.get() + 1);
            Some(if moved.get() { new.clone() } else { old.clone() })
        };
        let start = Instant::now();
        assert_eq!(locate_with_miss_cache("codex", &id, start, &locate), Some(old.clone()));
        assert_eq!(locate_with_miss_cache("codex", &id, start + Duration::from_secs(1), &locate), Some(old.clone()));
        assert_eq!(walks.get(), 1);
        assert_eq!(locate_with_miss_cache("claude", &id, start, &locate), Some(old.clone()));
        assert_eq!(walks.get(), 2, "the kind is part of the key");
        std::fs::rename(&old, &new).unwrap();
        moved.set(true);
        assert_eq!(locate_with_miss_cache("codex", &id, start + Duration::from_secs(2), &locate), Some(new));
        assert_eq!(walks.get(), 3, "a missing path is rediscovered");
    }

    #[test]
    fn a_suppressed_transcript_lookup_never_reaches_the_walk() {
        let start = Instant::now();
        let walks = std::cell::Cell::new(0u32);
        let locate = |_: &str, _: &str| -> Option<PathBuf> {
            walks.set(walks.get() + 1);
            None
        };
        let id = "miss-cache-suppression";
        assert_eq!(locate_with_miss_cache("claude", id, start, &locate), None);
        assert_eq!(walks.get(), 1);
        for second in [1, 10, 29] {
            assert_eq!(
                locate_with_miss_cache("claude", id, start + Duration::from_secs(second), &locate),
                None
            );
        }
        assert_eq!(walks.get(), 1, "the tree is not walked again inside the window");

        assert_eq!(
            locate_with_miss_cache("claude", id, start + MISSING_TRANSCRIPT_TTL, &locate),
            None
        );
        assert_eq!(walks.get(), 2, "and it is walked again once the window is over");
    }

    #[test]
    fn newest_pane_by_mapping_mtime_picks_the_latest_and_fails_closed() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        std::fs::write(dir.path().join("pane-a.txt"), b"codex:s1").expect("write pane-a");
        std::fs::write(dir.path().join("pane-b.txt"), b"codex:s1").expect("write pane-b");
        set_mtime(&dir.path().join("pane-a.txt"), 1_700_000_000);
        set_mtime(&dir.path().join("pane-b.txt"), 1_700_000_600);

        assert_eq!(
            newest_pane_by_mapping_mtime(dir.path(), &["pane-a", "pane-b"]),
            Some("pane-b".to_string())
        );
        // A missing mapping file falls back to the old "all unavailable" rule.
        assert_eq!(newest_pane_by_mapping_mtime(dir.path(), &["pane-a", "pane-gone"]), None);
        assert_eq!(newest_pane_by_mapping_mtime(dir.path(), &[]), None);
    }

    #[test]
    fn brief_changed_ignores_the_per_tick_timestamps() {
        let old = unavailable_snapshot(test_binding(), "live", "epoch").brief;
        let mut next = old.clone();
        next.updated_at += 5_000;
        next.last_successful_read_at = Some(old.updated_at + 5_000);
        next.brief_revision += 7;
        assert!(!brief_changed(&old, &next));
        next.task = Some("build the thing".to_string());
        assert!(brief_changed(&old, &next));
    }

    #[test]
    fn brief_changed_still_sees_a_new_source_revision() {
        let old = unavailable_snapshot(test_binding(), "live", "epoch").brief;
        let mut next = old.clone();
        next.binding.source_revision += 1;
        assert!(brief_changed(&old, &next));
    }

    #[test]
    fn the_brief_exposes_latest_instruction_as_camel_case() {
        let mut brief = unavailable_snapshot(test_binding(), "live", "epoch").brief;
        brief.latest_instruction = Some("run the tests".to_string());
        let json: serde_json::Value = serde_json::from_str(&serde_json::to_string(&brief).unwrap()).unwrap();
        assert_eq!(json.get("latestInstruction").and_then(serde_json::Value::as_str), Some("run the tests"));
    }

    #[test]
    fn brief_changed_sees_a_new_latest_instruction() {
        let old = unavailable_snapshot(test_binding(), "live", "epoch").brief;
        let mut next = old.clone();
        next.latest_instruction = Some("run the tests".to_string());
        assert!(brief_changed(&old, &next));
    }

    #[test]
    fn an_ended_agent_keeps_its_history_but_loses_its_pending_question() {
        let mut previous = unavailable_snapshot(test_binding(), "live", "epoch");
        previous.brief.task = Some("ship it".to_string());
        previous.brief.latest_instruction = Some("ship it".to_string());
        previous.brief.activity_kind = Some("Read".to_string());
        previous.brief.activity_text = Some("Inspecting a.rs".to_string());
        previous.brief.checkpoint = Some("Tests: 3 passed, 0 failed".to_string());
        previous.brief.last_event_at = Some(1_700_000_000_000);
        previous.brief.event_seq = 12;
        previous.brief.pending_input_kind = Some(PendingInputKind::Choice);
        previous.brief.pending_prompt = Some("Continue?".to_string());
        previous.brief.pending_options = vec![PendingOption::new("option-0".to_string(), "Yes".to_string(), "y".to_string())];
        previous.brief.prompt_event_id = Some("p1".to_string());
        previous.brief.prompt_hash = Some("hash".to_string());
        previous.events.push_back(SemanticEventEnvelope {
            event_id: "e1".to_string(), source_revision: 1, occurred_at: 1, source_byte_start: 0, source_byte_end: 1,
            kind: adapter::SemanticEventKind::AgentMessage { text: "done".to_string() },
        });

        let mut gone_binding = test_binding();
        gone_binding.pty_input_revision += 1;
        let merged = keep_last_picture(Some(&previous), unavailable_snapshot(gone_binding.clone(), "unlinked", "epoch"));

        assert_eq!(merged.brief.telemetry_health, "ended");
        assert_eq!(merged.brief.operational_state, "ended");
        assert_eq!(merged.brief.task.as_deref(), Some("ship it"));
        assert_eq!(merged.brief.latest_instruction.as_deref(), Some("ship it"));
        assert_eq!(merged.brief.activity_kind.as_deref(), Some("Read"));
        assert_eq!(merged.brief.activity_text.as_deref(), Some("Inspecting a.rs"));
        assert_eq!(merged.brief.checkpoint.as_deref(), Some("Tests: 3 passed, 0 failed"));
        assert_eq!(merged.brief.last_event_at, Some(1_700_000_000_000));
        assert_eq!(merged.brief.event_seq, 12);
        assert_eq!(merged.events.len(), 1);
        assert_eq!(merged.brief.binding, gone_binding);
        assert!(merged.brief.pending_input_kind.is_none());
        assert!(merged.brief.pending_prompt.is_none());
        assert!(merged.brief.pending_options.is_empty());
        assert!(merged.brief.prompt_event_id.is_none());
        assert!(merged.brief.prompt_hash.is_none());

        // Already ended: kept as-is rather than rebuilt on every tick.
        let again = keep_last_picture(Some(&merged), unavailable_snapshot(gone_binding.clone(), "unlinked", "epoch"));
        assert_eq!(again.brief.telemetry_health, "ended");
        assert_eq!(again.events.len(), 1);
        assert!(!brief_changed(&merged.brief, &again.brief));

        // A live rebuild always wins over the retained picture.
        let live = keep_last_picture(Some(&merged), unavailable_snapshot(test_binding(), "live", "epoch"));
        assert_eq!(live.brief.telemetry_health, "live");
        assert!(live.brief.task.is_none());
    }

    #[test]
    fn keep_last_picture_drops_telemetry_when_agent_session_changes() {
        use super::telemetry::{TelemetryContext, TelemetryModel};
        let mut previous = unavailable_snapshot(test_binding(), "live", "epoch");
        previous.brief.telemetry = Some(AgentTelemetry {
            model: Some(TelemetryModel { name: "sonnet-4.6".to_string(), effort: Some("high".to_string()) }),
            context: Some(TelemetryContext { pct: Some(34), tokens: Some(68_000) }),
            cost: None,
            turns: None,
        });
        let mut next_binding = test_binding();
        next_binding.agent_session_id = "agent-2".to_string();
        let merged = keep_last_picture(Some(&previous), unavailable_snapshot(next_binding.clone(), "unlinked", "epoch"));
        assert_eq!(merged.brief.binding.agent_session_id, "agent-2");
        assert!(merged.brief.telemetry.is_none());

        let mut revision_only = test_binding();
        revision_only.pty_input_revision += 1;
        let kept = keep_last_picture(Some(&previous), unavailable_snapshot(revision_only, "unlinked", "epoch"));
        assert!(kept.brief.telemetry.is_some());
        assert_eq!(kept.brief.telemetry.as_ref().unwrap().model.as_ref().unwrap().name, "sonnet-4.6");
    }

    #[test]
    fn keep_last_picture_drops_telemetry_after_ended_then_session_change() {
        use super::telemetry::{TelemetryContext, TelemetryModel};
        let sample = AgentTelemetry {
            model: Some(TelemetryModel { name: "sonnet-4.6".to_string(), effort: Some("high".to_string()) }),
            context: Some(TelemetryContext { pct: Some(34), tokens: Some(68_000) }),
            cost: None,
            turns: None,
        };
        let mut live_a = unavailable_snapshot(test_binding(), "live", "epoch");
        live_a.brief.telemetry = Some(sample.clone());

        let ended_a = keep_last_picture(Some(&live_a), unavailable_snapshot(test_binding(), "unlinked", "epoch"));
        assert_eq!(ended_a.brief.telemetry_health, "ended");
        assert!(ended_a.brief.telemetry.is_some());

        let mut sid_b = test_binding();
        sid_b.agent_session_id = "agent-2".to_string();
        let after_sid = keep_last_picture(Some(&ended_a), unavailable_snapshot(sid_b, "unlinked", "epoch"));
        assert_eq!(after_sid.brief.binding.agent_session_id, "agent-2");
        assert!(after_sid.brief.telemetry.is_none());

        let mut revision_only = test_binding();
        revision_only.pty_input_revision += 1;
        let kept = keep_last_picture(Some(&ended_a), unavailable_snapshot(revision_only, "unlinked", "epoch"));
        assert!(kept.brief.telemetry.is_some());
        assert_eq!(kept.brief.binding.agent_session_id, "agent-1");
        assert_eq!(kept.brief.binding.pty_input_revision, test_binding().pty_input_revision + 1);

        let mut generation_changed = test_binding();
        generation_changed.pty_generation += 1;
        generation_changed.pty_instance_id = "pty-4".to_string();
        let after_pty = keep_last_picture(Some(&ended_a), unavailable_snapshot(generation_changed, "unlinked", "epoch"));
        assert!(after_pty.brief.telemetry.is_none());
        assert_eq!(after_pty.brief.binding.pty_generation, 4);
    }

    #[test]
    fn event_limit_is_clamped_to_the_supported_window() {
        assert_eq!(clamp_event_limit(None), DEFAULT_EVENT_LIMIT);
        assert_eq!(clamp_event_limit(Some(0)), MIN_EVENT_LIMIT);
        assert_eq!(clamp_event_limit(Some(7)), MIN_EVENT_LIMIT);
        assert_eq!(clamp_event_limit(Some(8)), 8);
        assert_eq!(clamp_event_limit(Some(120)), 120);
        assert_eq!(clamp_event_limit(Some(10_000)), RING_CAPACITY);
    }

    #[test]
    fn semantic_event_json_matches_the_typescript_contract() {
        use super::adapter::{SemanticEventKind, UserMessageKind};
        let envelope = SemanticEventEnvelope {
            event_id: "e1".to_string(),
            source_revision: 4,
            occurred_at: 1_700_000_000_000,
            source_byte_start: 0,
            source_byte_end: 12,
            kind: SemanticEventKind::ToolStart { call_id: "c1".to_string(), tool: "Read".to_string(), target: Some("a.rs".to_string()) },
        };
        assert_eq!(
            serde_json::to_string(&envelope).unwrap(),
            r#"{"eventId":"e1","sourceRevision":4,"occurredAt":1700000000000,"sourceByteStart":0,"sourceByteEnd":12,"kind":{"type":"toolStart","call_id":"c1","tool":"Read","target":"a.rs"}}"#
        );
        let user = SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: "go".to_string(), digest: "d".to_string() };
        assert_eq!(serde_json::to_string(&user).unwrap(), r#"{"type":"userMessage","kind":"taskStart","text":"go","digest":"d"}"#);
        let question = SemanticEventKind::Question {
            prompt_event_id: "p1".to_string(),
            provider_call_id: "c2".to_string(),
            prompt: "ok?".to_string(),
            kind: PendingInputKind::Choice,
            options: vec![PendingOption::new("option-0".to_string(), "Yes".to_string(), "y".to_string())],
        };
        assert_eq!(
            serde_json::to_string(&question).unwrap(),
            r#"{"type":"question","prompt_event_id":"p1","provider_call_id":"c2","prompt":"ok?","kind":"choice","options":[{"id":"option-0","label":"Yes"}]}"#
        );
        assert_eq!(serde_json::to_string(&SemanticEventKind::FileChange { path: "src/live.rs".to_string(), change: "modified".to_string() }).unwrap(), r#"{"type":"fileChange","path":"src/live.rs","change":"modified"}"#);
        assert_eq!(serde_json::to_string(&SemanticEventKind::TestResult { pass: 12, fail: 1 }).unwrap(), r#"{"type":"testResult","pass":12,"fail":1}"#);
        assert_eq!(serde_json::to_string(&SemanticEventKind::Error { fingerprint: "f".to_string(), text: "Bash: failed".to_string() }).unwrap(), r#"{"type":"error","fingerprint":"f","text":"Bash: failed"}"#);
    }

    fn collect_jsonl(root: &Path, out: &mut Vec<PathBuf>, files_visited: &Cell<usize>) {
        let Ok(entries) = std::fs::read_dir(root) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                collect_jsonl(&path, out, files_visited);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("jsonl") {
                files_visited.set(files_visited.get() + 1);
                out.push(path);
            }
        }
    }

    fn glob_locate(
        root: &Path,
        kind: &str,
        session_id: &str,
        calls: &Cell<usize>,
        files_visited: &Cell<usize>,
    ) -> Option<PathBuf> {
        calls.set(calls.get() + 1);
        let mut all = Vec::new();
        collect_jsonl(root, &mut all, files_visited);
        let matches = all.into_iter().filter(|path| match kind {
            "claude" | "claude-codex" => {
                path.file_name().and_then(|name| name.to_str()) == Some(&format!("{session_id}.jsonl"))
            }
            "codex" => path
                .file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.contains(session_id) && name.ends_with(".jsonl")),
            _ => false,
        });
        newest_path_by_mtime(matches)
    }

    fn poll_transcript(
        prior: Option<&SessionSnapshot>,
        binding: &LiveBinding,
        kind: &str,
        session_id: &str,
        root: &Path,
        calls: &Cell<usize>,
        files_visited: &Cell<usize>,
    ) -> Option<SessionSnapshot> {
        refresh_bound_transcript(
            prior,
            binding,
            kind,
            session_id,
            "epoch",
            &mut TranscriptHistory::default(),
            |kind, session_id| glob_locate(root, kind, session_id, calls, files_visited),
        )
    }

    fn append_codex_line(path: &Path, message: &str) {
        std::fs::OpenOptions::new()
            .append(true)
            .open(path)
            .expect("open append")
            .write_all(codex_user_line(message).as_bytes())
            .expect("append record");
    }

    /// Growth of a bound Codex transcript must not walk the session tree again.
    #[test]
    fn cached_codex_growth_discovers_only_on_initial_bind() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "agent-1";
        let path = root.join(format!("rollout-{session_id}.jsonl"));
        std::fs::write(&path, codex_user_line("seed")).expect("write seed");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let binding = test_binding();

        let mut snapshot = poll_transcript(None, &binding, "codex", session_id, root, &calls, &visited)
            .expect("initial bind");
        assert_eq!(calls.get(), 1);
        assert_eq!(user_message_texts(&snapshot), vec!["seed".to_string()]);
        assert_eq!(snapshot.brief.binding.source_revision, 1);
        assert_eq!(snapshot.cursor.path, path);

        for index in 0..10 {
            append_codex_line(&path, &format!("m{index}"));
            snapshot = poll_transcript(Some(&snapshot), &binding, "codex", session_id, root, &calls, &visited)
                .expect("growth should advance the cached path");
        }
        assert_eq!(calls.get(), 1, "append must not re-run discovery");
        assert_eq!(snapshot.brief.binding.source_revision, 11);
        assert_eq!(snapshot.brief.event_seq, 11);
        assert_eq!(snapshot.cursor.read_offset, std::fs::metadata(&path).expect("stat").len());
        assert_eq!(user_message_texts(&snapshot).last().map(String::as_str), Some("m9"));
    }

    #[test]
    fn unchanged_cached_transcript_is_a_metadata_fast_path() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "agent-1";
        let path = root.join(format!("rollout-{session_id}.jsonl"));
        std::fs::write(&path, codex_user_line("only")).expect("write");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let binding = test_binding();
        let snapshot = poll_transcript(None, &binding, "codex", session_id, root, &calls, &visited)
            .expect("initial bind");
        assert_eq!(calls.get(), 1);

        let again = poll_transcript(Some(&snapshot), &binding, "codex", session_id, root, &calls, &visited);
        assert!(again.is_none(), "unchanged file must reuse the snapshot");
        assert_eq!(calls.get(), 1);
        assert_eq!(snapshot.brief.telemetry_health, "live");
        assert_eq!(user_message_texts(&snapshot), vec!["only".to_string()]);
    }

    #[test]
    fn truncated_cached_transcript_recovers_via_discovery() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "agent-1";
        let path = root.join(format!("rollout-{session_id}.jsonl"));
        let mut body = codex_user_line("first");
        body.push_str(&codex_user_line("second"));
        std::fs::write(&path, &body).expect("write");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let binding = test_binding();
        let snapshot = poll_transcript(None, &binding, "codex", session_id, root, &calls, &visited)
            .expect("initial bind");
        assert_eq!(user_message_texts(&snapshot), vec!["first".to_string(), "second".to_string()]);

        std::fs::write(&path, codex_user_line("rewritten")).expect("truncate");
        let recovered = poll_transcript(Some(&snapshot), &binding, "codex", session_id, root, &calls, &visited)
            .expect("truncate recovers");
        assert_eq!(calls.get(), 2, "truncate must rediscover rather than keep a stale cursor");
        assert_eq!(user_message_texts(&recovered), vec!["rewritten".to_string()]);
        assert_eq!(recovered.brief.binding.source_revision, 1);
        assert_eq!(recovered.cursor.path, path);
        assert_eq!(recovered.brief.telemetry_health, "live");
    }

    #[test]
    fn replaced_transcript_at_a_new_path_recovers_via_discovery() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "agent-1";
        let original = root.join(format!("old-{session_id}.jsonl"));
        std::fs::write(&original, codex_user_line("old")).expect("write original");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let binding = test_binding();
        let snapshot = poll_transcript(None, &binding, "codex", session_id, root, &calls, &visited)
            .expect("initial bind");
        assert_eq!(snapshot.cursor.path, original);

        std::fs::remove_file(&original).expect("remove original");
        let replacement = root.join(format!("new-{session_id}.jsonl"));
        std::fs::write(&replacement, codex_user_line("fresh")).expect("write replacement");

        let recovered = poll_transcript(Some(&snapshot), &binding, "codex", session_id, root, &calls, &visited)
            .expect("missing cached path falls back to discovery");
        assert_eq!(calls.get(), 2);
        assert_eq!(recovered.cursor.path, replacement);
        assert_eq!(user_message_texts(&recovered), vec!["fresh".to_string()]);
        assert_eq!(recovered.brief.event_seq, 1);
    }

    #[test]
    fn missing_cached_path_without_a_replacement_is_unavailable() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "agent-1";
        let path = root.join(format!("rollout-{session_id}.jsonl"));
        std::fs::write(&path, codex_user_line("gone")).expect("write");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let binding = test_binding();
        let snapshot = poll_transcript(None, &binding, "codex", session_id, root, &calls, &visited)
            .expect("initial bind");
        std::fs::remove_file(&path).expect("remove");

        let missing = poll_transcript(Some(&snapshot), &binding, "codex", session_id, root, &calls, &visited)
            .expect("missing path yields a snapshot");
        assert_eq!(calls.get(), 2);
        assert_eq!(missing.brief.telemetry_health, "unavailable");
        assert_eq!(missing.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
        assert!(user_message_texts(&missing).is_empty());
    }

    fn clear_badge_snapshots(same_process: bool, completed: bool) -> (SessionSnapshot, SessionSnapshot) {
        clear_badge_with_prefix(same_process, completed, "")
    }

    fn monitor_records(completed: bool) -> String {
        let mut records = include_str!("../../../tests/fixtures/livebrief_autonomy/claude-monitor.jsonl").trim_end().to_owned();
        if completed {
            let notice = serde_json::json!({
                "type": "queue-operation", "operation": "enqueue", "uuid": "queued",
                "timestamp": "2026-10-08T05:21:00Z",
                "content": "<task-notification><task-id>id-00592</task-id><status>completed</status></task-notification>"
            });
            records.push_str(&format!("\n{notice}"));
        }
        records
    }

    fn clear_badge_with_prefix(same_process: bool, completed: bool, prefix: &str) -> (SessionSnapshot, SessionSnapshot) {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("monitor.jsonl");
        let records = monitor_records(completed);
        std::fs::write(&path, format!("{prefix}{records}\n")).unwrap();
        let old = LiveBinding { agent_kind: "claude".into(), ..test_binding() };
        let now = adapter::parse_timestamp("2026-10-08T05:22:00Z").unwrap();
        let start = adapter::parse_timestamp("2026-10-08T04:50:00Z").unwrap();
        let process = AgentProcessIdentity { pid: 41, started_at_seconds: (start / 1000) as u64 };
        let prior = bootstrap_transcript(&path, "claude", &old, "epoch").unwrap();
        let prior = refresh_autonomy_for_process(Some(prior), None, now, Some(start), Some(process)).unwrap();
        assert_eq!(prior.brief.autonomy.as_ref().unwrap().running_background.monitor, usize::from(!completed));
        assert_eq!(prior.brief.autonomy.as_ref().unwrap().running_background.partial, !prefix.is_empty());

        let new = LiveBinding { agent_session_id: "agent-2".into(), ..old };
        let owner = if same_process { process } else { AgentProcessIdentity { pid: 42, ..process } };
        let step = |previous: &SessionSnapshot, path: Option<PathBuf>, at| {
            let read = refresh_bound_transcript(Some(previous), &new, "claude", "agent-2", "epoch",
                &mut TranscriptHistory::default(), |_, _| path.clone());
            let next = refresh_autonomy_for_process(read, Some(previous), at, Some(start), Some(owner)).unwrap();
            keep_last_picture(Some(previous), next)
        };
        let waiting = step(&prior, None, now + 1000);
        let waiting = step(&waiting, None, now + 2000);
        let after = dir.path().join("new.jsonl");
        std::fs::write(&after, claude_user_line("new prompt").replace("2026-08-20T12:00:00.000Z", "2026-10-08T05:22:03Z")).unwrap();
        let live = step(&waiting, Some(after), now + 3000);
        (waiting, live)
    }

    #[test]
    fn clear_badge_keeps_the_verified_monitor_while_waiting_for_a_record() {
        let (waiting, _) = clear_badge_snapshots(true, false);
        assert_eq!(waiting.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
        assert!(waiting.brief.last_successful_read_at.is_none());
        assert!(waiting.brief.latest_instruction.is_none());
        assert!(waiting.events.is_empty());
        let work = waiting.brief.autonomy.as_ref().unwrap().running_background;
        assert_eq!((work.command, work.agent, work.monitor, work.partial), (0, 0, 1, false));
        let mut refreshed = waiting.brief.clone();
        refreshed.updated_at += 15_000;
        assert!(brief_changed(&waiting.brief, &refreshed));
        let expired = adapter::parse_timestamp("2026-10-08T06:22:00Z").unwrap();
        assert_eq!(waiting.adapter.autonomy_at(expired, None).running_background.monitor, 0);
    }

    #[test]
    fn clear_badge_keeps_the_verified_monitor_after_the_first_prompt() {
        let (_, live) = clear_badge_snapshots(true, false);
        assert_eq!(user_message_texts(&live), vec!["new prompt"]);
        let work = live.brief.autonomy.as_ref().unwrap().running_background;
        assert_eq!((work.command, work.agent, work.monitor, work.partial), (0, 0, 1, false));
    }

    #[test]
    fn clear_badge_keeps_post_gap_work_partial_during_the_wait_and_after_replay() {
        let (waiting, live) = clear_badge_with_prefix(true, false, "{bad json}\n");
        for snapshot in [waiting, live] {
            let work = snapshot.brief.autonomy.as_ref().unwrap().running_background;
            assert_eq!((work.monitor, work.partial), (1, true), "{}", snapshot.brief.telemetry_health);
        }
    }

    fn clear_gap_replay(wait_polls: usize, same_process: bool) -> SessionSnapshot {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let old = LiveBinding { agent_kind: "claude".into(), ..test_binding() };
        let path = dir.path().join("old.jsonl");
        // The monitor finished and left one undelivered notice. The final
        // unreadable record could have started another job.
        std::fs::write(&path, format!("{}\n{{bad json}}\n", monitor_records(true))).unwrap();
        let now = adapter::parse_timestamp("2026-10-08T05:22:00Z").unwrap();
        let start = adapter::parse_timestamp("2026-10-08T04:50:00Z").unwrap();
        let process = AgentProcessIdentity { pid: 41, started_at_seconds: (start / 1000) as u64 };
        let prior = bootstrap_transcript(&path, "claude", &old, "epoch").unwrap();
        let mut previous = refresh_autonomy_for_process(Some(prior), None, now, Some(start), Some(process)).unwrap();
        let state = previous.brief.autonomy.as_ref().unwrap();
        let work = state.running_background;
        assert_eq!((work.command, work.agent, work.monitor, work.partial), (0, 0, 0, true));
        assert_eq!(state.pending_notification_count, 1);

        let new = LiveBinding { agent_session_id: "agent-2".into(), ..old };
        let owner = if same_process { process } else { AgentProcessIdentity { pid: 42, ..process } };
        let step = |prior: &SessionSnapshot, path: Option<PathBuf>, at| {
            let read = refresh_bound_transcript(Some(prior), &new, "claude", "agent-2", "epoch",
                &mut TranscriptHistory::default(), |_, _| path.clone());
            let next = refresh_autonomy_for_process(read, Some(prior), at, Some(start), Some(owner)).unwrap();
            keep_last_picture(Some(prior), next)
        };
        for poll in 1..=wait_polls {
            previous = step(&previous, None, now + poll as i64 * 1000);
            assert!(waiting_for_claude_record(&previous.brief));
            assert!(previous.brief.autonomy.is_none());
            assert_eq!(previous.adapter.autonomy_at(now, None).pending_notification_count, 1);
        }
        let after = dir.path().join("new.jsonl");
        std::fs::write(&after, concat!(
            r#"{"type":"user","timestamp":"2026-10-08T05:22:03Z","message":{"content":"new"}}"#, "\n",
            r#"{"type":"tool_result","timestamp":"2026-10-08T05:22:04Z","tool_use_id":"new-call","toolUseResult":{"backgroundTaskId":"new-job"}}"#, "\n",
        )).unwrap();
        let live = step(&previous, Some(after), now + 5000);
        assert_eq!(live.brief.telemetry_health, "live");
        let state = live.brief.autonomy.as_ref().unwrap();
        let work = state.running_background;
        assert_eq!((work.command, work.agent, work.monitor), (1, 0, 0));
        assert_eq!(state.pending_notification_count, 1);
        live
    }

    #[test]
    fn clear_badge_keeps_a_gap_with_no_known_jobs_across_empty_polls() {
        let live = clear_gap_replay(2, true);
        assert!(live.brief.autonomy.as_ref().unwrap().running_background.partial);
    }

    #[test]
    fn clear_badge_keeps_a_gap_when_the_first_poll_is_already_live() {
        let live = clear_gap_replay(0, true);
        assert!(live.brief.autonomy.as_ref().unwrap().running_background.partial);
    }

    #[test]
    fn clear_badge_does_not_carry_a_trailing_gap_to_another_pid_on_the_same_pty() {
        for polls in [0, 2] {
            let live = clear_gap_replay(polls, false);
            assert!(!live.brief.autonomy.as_ref().unwrap().running_background.partial);
        }
    }

    #[test]
    fn clear_badge_expires_a_trailing_gap_when_the_new_record_predates_a_restart() {
        let restart = adapter::parse_timestamp("2026-10-08T05:22:03.500Z").unwrap();
        for polls in [0, 2] {
            let live = clear_gap_replay(polls, true);
            let work = live.adapter.autonomy_at(restart + 2000, Some(restart)).running_background;
            assert_eq!((work.command, work.partial), (1, false));
        }
    }

    #[test]
    fn clear_badge_does_not_rearm_completed_work_or_duplicate_its_notification() {
        let (waiting, live) = clear_badge_snapshots(true, true);
        let now = adapter::parse_timestamp("2026-10-08T05:22:03Z").unwrap();
        assert!(waiting.brief.autonomy.is_none());
        assert_eq!(waiting.adapter.autonomy_at(now, None).pending_notification_count, 1);
        assert_eq!(live.brief.autonomy.as_ref().unwrap().running_background.monitor, 0);
    }

    #[test]
    fn clear_badge_does_not_count_work_from_a_different_process_on_the_same_pty() {
        let (waiting, live) = clear_badge_snapshots(false, false);
        for snapshot in [waiting, live] {
            assert_eq!(snapshot.brief.autonomy.as_ref().map_or(0, |a| a.running_background.monitor), 0);
        }
    }

    #[test]
    fn clear_waits_for_the_new_claude_record_without_retaining_the_previous_turn() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        for kind in ["claude", "claude-codex"] {
            let old = LiveBinding { agent_kind: kind.into(), ..test_binding() };
            let path = dir.path().join(format!("{kind}-old.jsonl"));
            std::fs::write(&path, claude_user_line("previous turn")).unwrap();
            let prior = refresh_bound_transcript(None, &old, kind, "agent-1", "epoch",
                &mut TranscriptHistory::default(), |_, _| Some(path.clone())).unwrap();
            assert_eq!(user_message_texts(&prior), vec!["previous turn"]);

            let missing = |prior: &SessionSnapshot, binding: &LiveBinding| {
                let next = refresh_bound_transcript(Some(prior), binding, kind, &binding.agent_session_id,
                    "epoch", &mut TranscriptHistory::default(), |_, _| None).unwrap();
                keep_last_picture(Some(prior), next)
            };
            // The SessionStart hook can replace the mapping before the first user turn.
            let new = LiveBinding { agent_session_id: "agent-2".into(), ..old.clone() };
            let waiting = missing(&prior, &new);
            let again = missing(&waiting, &new);
            for snapshot in [&waiting, &again] {
                assert_eq!(snapshot.brief.binding.agent_session_id, "agent-2");
                assert_eq!(snapshot.brief.telemetry_health, "unavailable");
                assert_eq!(snapshot.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
                assert!(snapshot.events.is_empty());
                assert!(snapshot.brief.latest_instruction.is_none());
            }

            let path = dir.path().join(format!("{kind}-new.jsonl"));
            std::fs::write(&path, claude_user_line("new turn")).unwrap();
            let next = refresh_bound_transcript(Some(&again), &new, kind, "agent-2", "epoch",
                &mut TranscriptHistory::default(), |_, _| Some(path.clone())).unwrap();
            let recovered = keep_last_picture(Some(&again), next);
            assert_eq!(recovered.brief.telemetry_health, "live");
            assert_eq!(user_message_texts(&recovered), vec!["new turn"]);
        }
    }

    #[test]
    fn clear_waits_for_the_new_claude_record_but_preserves_process_background_work() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let path = dir.path().join("monitor.jsonl");
        std::fs::write(&path, include_str!("../../../tests/fixtures/livebrief_autonomy/claude-monitor.jsonl")).unwrap();
        let old = LiveBinding { agent_kind: "claude".into(), ..test_binding() };
        let now = adapter::parse_timestamp("2026-10-08T05:22:00Z").unwrap();
        let prior = bootstrap_transcript(&path, "claude", &old, "epoch").unwrap();
        assert_eq!(prior.adapter.autonomy_at(now, None).armed_background_count, 1);
        let missing = |binding: &LiveBinding| {
            let mut snapshot = unavailable_snapshot(binding.clone(), "unavailable", "epoch");
            snapshot.brief.telemetry_detail = Some("recordNotFound".into());
            snapshot
        };
        // Losing an existing record still means a failed read.
        let lost = keep_last_picture(Some(&prior), missing(&old));
        assert_eq!(lost.brief.telemetry_detail.as_deref(), Some("readFailed"));
        assert_eq!(lost.brief.telemetry_health, "ended");

        let new = LiveBinding { agent_session_id: "agent-2".into(), ..old };
        let waiting = keep_last_picture(Some(&lost), missing(&new));
        let again = keep_last_picture(Some(&waiting), missing(&new));
        assert_eq!(again.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
        let next_path = dir.path().join("after.jsonl");
        std::fs::write(&next_path, claude_user_line("first request")).unwrap();
        let next = refresh_bound_transcript(Some(&again), &new, "claude", "agent-2", "epoch",
            &mut TranscriptHistory::default(), |_, _| Some(next_path.clone())).unwrap();
        assert_eq!(next.adapter.autonomy_at(now + 2000, None).armed_background_count, 1);
        assert_eq!(user_message_texts(&next), vec!["first request"]);
    }

    #[test]
    fn a_bound_conversation_without_a_record_recovers_when_its_first_record_arrives() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        for kind in ["claude", "claude-codex", "codex"] {
            let binding = LiveBinding { agent_kind: kind.to_string(), ..test_binding() };
            let missing = refresh_bound_transcript(None, &binding, kind, "agent-1", "epoch", &mut TranscriptHistory::default(), |_, _| None).unwrap();
            assert_eq!(missing.brief.telemetry_health, "unavailable");
            assert_eq!(missing.brief.telemetry_detail.as_deref(), Some("recordNotFound"));
            let missing_json = serde_json::to_value(&missing.brief).unwrap();
            assert_eq!(missing_json["telemetryHealth"], "unavailable");
            assert_eq!(missing_json["telemetryDetail"], "recordNotFound");
            assert!(missing_json.get("telemetry_detail").is_none());

            let path = dir.path().join(format!("{kind}.jsonl"));
            let line = if kind == "codex" { codex_user_line("first request") } else { claude_user_line("first request") };
            std::fs::write(&path, line).unwrap();
            let found = refresh_bound_transcript(Some(&missing), &binding, kind, "agent-1", "epoch", &mut TranscriptHistory::default(), |_, _| Some(path.clone())).unwrap();
            let recovered = keep_last_picture(Some(&missing), found);
            assert_eq!(recovered.brief.telemetry_health, "live");
            assert_eq!(recovered.brief.telemetry_detail, None);
            assert_eq!(user_message_texts(&recovered), vec!["first request"]);
            assert!(brief_changed(&missing.brief, &recovered.brief));
            assert!(serde_json::to_value(&recovered.brief).unwrap().get("telemetryDetail").is_none());
        }
    }

    #[test]
    fn an_unreadable_record_has_no_missing_record_detail_and_publishes_the_reason_change() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let binding = test_binding();
        let missing = refresh_bound_transcript(None, &binding, "codex", "agent-1", "epoch", &mut TranscriptHistory::default(), |_, _| None).unwrap();
        // A directory is discoverable but cannot be read as a transcript.
        let unreadable = refresh_bound_transcript(Some(&missing), &binding, "codex", "agent-1", "epoch", &mut TranscriptHistory::default(), |_, _| Some(dir.path().to_path_buf())).unwrap();
        assert_eq!(unreadable.brief.telemetry_health, "unavailable");
        assert_eq!(unreadable.brief.telemetry_detail, None);
        assert!(brief_changed(&missing.brief, &unreadable.brief));
        let mut reason_only = missing.brief.clone();
        reason_only.telemetry_detail = None;
        assert!(brief_changed(&missing.brief, &reason_only));
        assert!(!brief_changed(&missing.brief, &missing.brief));
    }

    #[test]
    fn unlinked_and_older_duplicate_bindings_do_not_claim_a_missing_record() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let map_dir = mapping_dir().unwrap();
        std::fs::create_dir_all(&map_dir).unwrap();
        for (pane, mtime) in [("older", 1_700_000_000), ("newer", 1_700_000_001)] {
            let path = map_dir.join(format!("{pane}.txt"));
            std::fs::write(&path, b"claude:agent-1").unwrap();
            set_mtime(&path, mtime);
        }
        let mapping = AgentSessionMapping { agent_kind: Some("claude".to_string()), session_id: "agent-1".to_string(), hook_confirmed: false };
        let mappings = HashMap::from([("older".to_string(), mapping.clone()), ("newer".to_string(), mapping)]);
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        let duplicate = service.refresh_one("older", mappings.get("older"), &mappings, None, &mut HistoryRound::default()).unwrap();
        assert_eq!(duplicate.brief.telemetry_health, "unavailable");
        assert_eq!(duplicate.brief.telemetry_detail, None);
        let unlinked = service.refresh_one("unlinked", None, &mappings, None, &mut HistoryRound::default()).unwrap();
        assert_eq!(unlinked.brief.telemetry_health, "unlinked");
        assert_eq!(unlinked.brief.telemetry_detail, None);
    }

    #[test]
    fn briefs_without_detail_keep_the_existing_json_shape_and_deserialize_old_payloads() {
        for health in ["unavailable", "unlinked", "live", "ended"] {
            let brief = unavailable_snapshot(test_binding(), health, "epoch").brief;
            let json = serde_json::to_value(&brief).unwrap();
            assert_eq!(json["telemetryHealth"], health);
            assert!(json.get("telemetryDetail").is_none());
            let restored: LiveSessionBrief = serde_json::from_value(json).unwrap();
            assert_eq!(restored, brief);
            assert_eq!(restored.telemetry_detail, None);
        }
    }

    #[test]
    fn input_revision_changes_advance_the_existing_tail_without_a_glob_or_rebootstrap() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let session_id = "agent-1";
        let path = dir.path().join(format!("rollout-{session_id}.jsonl"));
        std::fs::write(&path, codex_user_line("first")).unwrap();
        let calls = Cell::new(0);
        let visited = Cell::new(0);
        let mut binding = test_binding();
        let first = poll_transcript(None, &binding, "codex", session_id, dir.path(), &calls, &visited).unwrap();
        let offset = first.cursor.read_offset;
        let source_revision = first.brief.binding.source_revision;
        binding.pty_input_revision += 1;
        let revision_only = poll_transcript(Some(&first), &binding, "codex", session_id, dir.path(), &calls, &visited).unwrap();
        assert_eq!(calls.get(), 1, "no discovery for input alone");
        assert_eq!(revision_only.cursor.read_offset, offset);
        assert_eq!(revision_only.brief.binding.source_revision, source_revision);
        assert_eq!(revision_only.brief.binding.pty_input_revision, binding.pty_input_revision);
        assert_eq!(user_message_texts(&revision_only), vec!["first".to_string()]);
        append_codex_line(&path, "second");
        binding.pty_input_revision += 1;
        let advanced = poll_transcript(Some(&revision_only), &binding, "codex", session_id, dir.path(), &calls, &visited).unwrap();
        assert_eq!(calls.get(), 1, "append with a new input revision still tails");
        assert_eq!(visited.get(), 1);
        assert!(advanced.cursor.read_offset > offset);
        assert!(advanced.brief.binding.source_revision > source_revision);
        assert_eq!(advanced.brief.binding.pty_input_revision, binding.pty_input_revision);
        assert_eq!(user_message_texts(&advanced), vec!["first".to_string(), "second".to_string()]);
        assert_eq!(advanced.brief.event_seq, revision_only.brief.event_seq + 1);
        assert!(poll_transcript(Some(&advanced), &binding, "codex", session_id, dir.path(), &calls, &visited).is_none());
    }

    #[test]
    fn binding_change_does_not_reuse_the_old_path() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let first_id = "agent-1";
        let second_id = "agent-2";
        let first_path = root.join(format!("rollout-{first_id}.jsonl"));
        let second_path = root.join(format!("rollout-{second_id}.jsonl"));
        std::fs::write(&first_path, codex_user_line("one")).expect("write first");
        std::fs::write(&second_path, codex_user_line("two")).expect("write second");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let first_binding = test_binding();
        let snapshot = poll_transcript(None, &first_binding, "codex", first_id, root, &calls, &visited)
            .expect("bind first session");
        assert_eq!(snapshot.cursor.path, first_path);
        append_codex_line(&first_path, "one-more");

        let mut second_binding = test_binding();
        second_binding.agent_session_id = second_id.to_string();
        let switched = poll_transcript(Some(&snapshot), &second_binding, "codex", second_id, root, &calls, &visited)
            .expect("session change rediscovers");
        assert_eq!(calls.get(), 2);
        assert_eq!(switched.cursor.path, second_path);
        assert_eq!(user_message_texts(&switched), vec!["two".to_string()]);
        assert_eq!(switched.brief.binding.agent_session_id, second_id);
        assert_ne!(switched.cursor.path, first_path);
    }

    #[test]
    fn claude_cached_append_keeps_events_and_cursor() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path();
        let session_id = "claude-sess";
        let path = root.join(format!("{session_id}.jsonl"));
        std::fs::write(&path, claude_user_line("ask")).expect("write");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let mut binding = test_binding();
        binding.agent_session_id = session_id.to_string();
        binding.agent_kind = "claude".to_string();

        let snapshot = poll_transcript(None, &binding, "claude", session_id, root, &calls, &visited)
            .expect("claude bind");
        std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .expect("open append")
            .write_all(claude_user_line("follow-up").as_bytes())
            .expect("append");
        let advanced = poll_transcript(Some(&snapshot), &binding, "claude", session_id, root, &calls, &visited)
            .expect("claude append uses cache");
        assert_eq!(calls.get(), 1);
        assert_eq!(user_message_texts(&advanced), vec!["ask".to_string(), "follow-up".to_string()]);
        assert_eq!(advanced.cursor.committed_offset, std::fs::metadata(&path).expect("stat").len());
        assert_eq!(advanced.brief.service_epoch, "epoch");
    }

    /// Synthetic Codex tree: after the first glob, ten appends must not walk again.
    #[test]
    fn growing_codex_tree_is_not_reenumerated_after_bind() {
        let dir = tempfile::tempdir().expect("tempdir"); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let root = dir.path().join("sessions");
        const NOISE_FILES: usize = 400;
        for index in 0..NOISE_FILES {
            let sub = root.join(format!("2026/{:02}/{:02}", (index % 12) + 1, (index % 28) + 1));
            std::fs::create_dir_all(&sub).expect("mkdir noise");
            std::fs::write(sub.join(format!("noise-{index:04}.jsonl")), b"{}\n").expect("write noise");
        }
        let session_id = "targetSESSIONid";
        let target_dir = root.join("2026").join("08").join("24");
        std::fs::create_dir_all(&target_dir).expect("mkdir target");
        let target = target_dir.join(format!("rollout-{session_id}.jsonl"));
        std::fs::write(&target, codex_user_line("seed")).expect("write target");

        let calls = Cell::new(0usize);
        let visited = Cell::new(0usize);
        let mut binding = test_binding();
        binding.agent_session_id = session_id.to_string();

        let discover_started = std::time::Instant::now();
        let mut snapshot = poll_transcript(None, &binding, "codex", session_id, &root, &calls, &visited)
            .expect("initial discover");
        let discover_ms = discover_started.elapsed().as_secs_f64() * 1000.0;
        let visited_on_bind = visited.get();
        assert_eq!(calls.get(), 1);
        assert!(
            visited_on_bind > NOISE_FILES,
            "initial bind must glob the synthetic tree, visited={visited_on_bind}"
        );
        assert_eq!(snapshot.cursor.path, target);

        visited.set(0);
        let grow_started = std::time::Instant::now();
        for index in 0..10 {
            append_codex_line(&target, &format!("g{index}"));
            snapshot = poll_transcript(Some(&snapshot), &binding, "codex", session_id, &root, &calls, &visited)
                .expect("cached growth");
        }
        let grow_ms = grow_started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(calls.get(), 1, "ten appends must not re-enumerate");
        assert_eq!(visited.get(), 0, "cached growth must visit zero glob matches");
        assert_eq!(snapshot.brief.binding.source_revision, 11);
        assert_eq!(user_message_texts(&snapshot).last().map(String::as_str), Some("g9"));
        eprintln!(
            "codex cached-path perf: discover={discover_ms:.2}ms visited={visited_on_bind} grow10={grow_ms:.2}ms locate_calls={}",
            calls.get()
        );
    }
    #[test]
    fn archive_read_observations_are_bounded_text_free_and_never_refresh_success() {
        let service=LiveBriefService::new(Arc::new(SessionManager::new()),crate::pty::monitor::new_metadata_store());
        let mut snapshot=unavailable_snapshot(test_binding(),"live",&service.service_epoch);
        snapshot.brief.last_successful_read_at=Some(123);snapshot.brief.task=Some("must not serialize".into());snapshot.brief.brief_revision=7;
        let id=snapshot.brief.binding.pty_session_id.clone();service.state.lock().unwrap().sessions_mut().insert(id.clone(),snapshot);
        let proof=service.read_observations(&vec![id.clone();100]);assert_eq!(proof.len(),60);
        assert!(proof.iter().all(|p|p.last_successful_read_at==123));let encoded=serde_json::to_string(&proof).unwrap();assert!(!encoded.contains("must not serialize"));assert!(!encoded.contains("briefRevision"));
        assert!(service.read_observations(&["foreign".into()]).is_empty());
        let state=service.state.lock().unwrap();assert!(state.last_refresh_finished_at.is_none());assert_eq!(state.sessions[&id].brief.brief_revision,7);assert_eq!(proof[0].binding,state.sessions[&id].brief.binding);
    }

    #[test]
    fn event_poll_reports_an_unchanged_read_without_updating_the_clock() {
        let service = LiveBriefService::new(
            Arc::new(SessionManager::new()),
            crate::pty::monitor::new_metadata_store(),
        );
        let mut snapshot = unavailable_snapshot(test_binding(), "live", &service.service_epoch);
        snapshot.brief.last_successful_read_at = Some(123);
        let id = snapshot.brief.binding.pty_session_id.clone();
        {
            let mut state = service.state.lock().unwrap();
            state.sessions_mut().insert(id.clone(), snapshot);
            state.last_refresh_finished_at = Some(std::time::Instant::now());
        }
        for _ in 0..2 {
            let page = service.events(std::slice::from_ref(&id), 5);
            let proof = page[0].read_observation.as_ref().unwrap();
            assert_eq!(proof.last_successful_read_at, 123);
            assert_eq!(proof.binding.pty_session_id, id);
            assert!(page[0].events.is_empty());
        }
    }

    #[test]
    fn attention_reads_question_and_file_evidence_from_cache_without_a_sweep() {
        let service = LiveBriefService::new(Arc::new(SessionManager::new()), crate::pty::monitor::new_metadata_store());
        let mut snapshot = unavailable_snapshot(test_binding(), "live", &service.service_epoch);
        snapshot.brief.pending_prompt = Some("fallback".into());
        snapshot.brief.prompt_event_id = Some("prompt".into());
        let event = |id: &str, kind| SemanticEventEnvelope {
            event_id: id.into(), source_revision: 1, occurred_at: 10,
            source_byte_start: 0, source_byte_end: 10, kind,
        };
        snapshot.events.push_back(event("question:0", SemanticEventKind::Question {
            prompt_event_id: "prompt".into(), provider_call_id: "call".into(),
            prompt: "What should run?".into(), kind: PendingInputKind::FreeText, options: vec![],
        }));
        snapshot.events.push_back(event("change:0", SemanticEventKind::FileChange {
            path: "src/test.rs".into(), change: "modified".into(),
        }));
        let id = snapshot.brief.binding.pty_session_id.clone();
        service.state.lock().unwrap().sessions_mut().insert(id, snapshot);

        let cached = service.cached_attention_sessions();
        assert_eq!(cached.len(), 1);
        assert_eq!(cached[0].question_excerpt.as_deref(), Some("What should run?"));
        assert_eq!(cached[0].file_changes, vec![("change:0".into(), "src/test.rs".into())]);
        assert!(service.state.lock().unwrap().last_refresh_finished_at.is_none());
    }

    #[test]
    fn preview_transcript_never_opens_history_for_bootstrap_or_delta() {
        let home = tempfile::tempdir().unwrap();
        let _owned_home = crate::unit_test_dirs::fixture_home(&home);
        crate::history::with_fixture_store(|| {
            let binding = test_binding();
            let path = home.path().join("fixture.jsonl");
            let events = || {
                vec![JournalEvent::from_raw_line(
                    SemanticEventEnvelope {
                        event_id: "fixture-1:0".into(),
                        source_revision: 1,
                        occurred_at: 1,
                        source_byte_start: 0,
                        source_byte_end: 1,
                        kind: SemanticEventKind::UserMessage {
                            kind: UserMessageKind::TaskStart,
                            text: "fixture".into(),
                            digest: "fixture".into(),
                        },
                    },
                    "fixture",
                )]
            };
            let mut display = TranscriptHistory {
                sink: HistorySink::Disabled,
                ..Default::default()
            };
            display.record(&path, &binding, events());
            display.record(&path, &binding, events());
            assert_eq!(crate::history::fixture_open_turn_count(), None);
            TranscriptHistory::default().record(&path, &binding, events());
            assert_eq!(crate::history::fixture_open_turn_count(), Some(1));
        });
    }

    #[test]
    fn large_history_round_flushes_before_the_next_source_and_counts_all_commits() {
        let home = tempfile::tempdir().unwrap();
        let _owned_home = crate::unit_test_dirs::fixture_home(&home);
        crate::history::with_fixture_store(|| {
            let record = |id: &str, size: usize| HistoryRecord {
                source_log: home.path().join(format!("{id}.jsonl")),
                agent_session_id: id.into(), agent_kind: "codex".into(), pty_session_id: id.into(),
                cwd: None, branch: None,
                events: (0..size).map(|offset| JournalEvent::from_raw_line(SemanticEventEnvelope {
                    event_id: format!("{id}-{offset}:0"), source_revision: offset as u64 + 1,
                    occurred_at: offset as i64, source_byte_start: offset as u64,
                    source_byte_end: offset as u64 + 1,
                    kind: if offset == 0 {
                        SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: id.into(), digest: "fixture".into() }
                    } else {
                        SemanticEventKind::AgentMessage { text: "progress".into() }
                    },
                }, "fixture record")).collect(),
            };
            let mut round = HistoryRound::default();
            round.push(record("first", HISTORY_FLUSH_EVENTS - 1));
            assert_eq!(round.ingested_events, 0);
            assert_eq!(crate::history::fixture_open_turn_count(), None);
            round.push(record("second", 2));
            assert_eq!(round.ingested_events, HISTORY_FLUSH_EVENTS - 1);
            assert_eq!(crate::history::fixture_open_turn_count(), Some(1));
            assert_eq!(round.finish(), HISTORY_FLUSH_EVENTS + 1);
            assert_eq!(crate::history::fixture_open_turn_count(), Some(2));
        });
    }

}

#[cfg(test)]
mod epoch_race_tests;

#[cfg(all(test, unix))]
mod fix2b1_link_tests {
    use super::*;
    use crate::agent_home_roots::link_tests::{Fixture,LinkMode,MODES,ID};
    #[test]
    fn fix2b1_livebrief_global_material_matches_the_pre_2b_glob_for_all_link_locations() {
        for mode in MODES {
            let f=Fixture::new(mode);
            // Exact cf0fe5edf locator after injecting this fixture's global root.
            let pattern=format!("{}/**/*{}.jsonl",f.root.path.display(),ID);
            let previous=newest_path_by_mtime(glob::glob(&pattern).unwrap().filter_map(Result::ok));
            if mode!=LinkMode::Nested {assert!(previous.is_some());}
            let actual=locate_record_in_roots(&[f.root],crate::cli_accounts::CliProvider::Codex,ID).unwrap();
            assert_eq!(actual,previous,"{mode:?}");
        }
    }
}

#[cfg(test)]
mod fixr_r05_material_tests {
    use super::*;
    use crate::{agent_home_roots::{Origin, RecordRoot}, cli_accounts::CliProvider};
    const ID: &str = "11111111-1111-4111-8111-111111111111";
    fn put(path: &Path, seconds: u64) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, b"fixture\n").unwrap();
        std::fs::File::options().write(true).open(path).unwrap()
            .set_modified(SystemTime::UNIX_EPOCH + Duration::from_secs(seconds)).unwrap();
    }
    #[test]
    fn fixr_r05_global_livebrief_keeps_base_newest_mtime_and_last_on_tie() {
        for scenario in ["sessions-and-archive", "two-sessions", "mirrored-then-archived", "mtime-tie"] {
            let dir = tempfile::tempdir().unwrap();
            let roots: Vec<_> = ["sessions", "archived_sessions"].iter().map(|name| RecordRoot {
                origin: Origin::Global, path: dir.path().join(".codex").join(name),
            }).collect();
            let old = roots[0].path.join(format!("2026/11/12/rollout-z-{ID}.jsonl"));
            let fresh = roots[0].path.join(format!("2026/11/12/rollout-a-{ID}.jsonl"));
            put(&old, 10); put(&fresh, 20);
            let expected = match scenario {
                "sessions-and-archive" => {
                    put(&roots[1].path.join(format!("rollout-archive-{ID}.jsonl")), 5); fresh.clone()
                }
                "mirrored-then-archived" => {
                    let archived = roots[1].path.join(format!("2026/11/12/rollout-a-{ID}.jsonl"));
                    std::fs::create_dir_all(archived.parent().unwrap()).unwrap();
                    put(&dir.path().join(format!("mirror/codex/rollout-a-{ID}.jsonl")), 99);
                    std::fs::rename(&fresh, &archived).unwrap(); archived
                }
                "mtime-tie" => {
                    put(&old, 20);
                    let pattern = format!("{}/**/*{ID}.jsonl", roots[0].path.display());
                    // Unchanged 3217341bd selector, over the same legacy glob.
                    newest_path_by_mtime(glob::glob(&pattern).unwrap().filter_map(Result::ok)).unwrap()
                }
                _ => fresh.clone(),
            };
            assert_eq!(locate_record_in_roots(&roots, CliProvider::Codex, ID).unwrap(), Some(expected), "{scenario}");
        }
    }
    #[test]
    fn fixr_r05_grok_livebrief_duplicate_updates_choose_newest_in_one_origin() {
        let dir = tempfile::tempdir().unwrap();
        let root = RecordRoot { origin: Origin::Global, path: dir.path().join("sessions") };
        let old = root.path.join(format!("z-cwd/{ID}/updates.jsonl"));
        let fresh = root.path.join(format!("a-cwd/{ID}/updates.jsonl"));
        put(&old, 10); put(&fresh, 20);
        assert_eq!(locate_record_in_roots(&[root], CliProvider::Grok, ID).unwrap(), Some(fresh));
    }
}

#[cfg(test)]
pub(crate) fn history_fixture_batch(
    adapter: &mut AgentAdapter, lines: &[&str], start: u64,
) -> Vec<JournalEvent> {
    let mut offset = start;
    let records = lines.iter().map(|raw| {
        let start = offset;
        offset += raw.len() as u64 + 1;
        (*raw, ByteRange { start, end: offset })
    }).collect();
    let mut journal = Vec::new();
    apply_decoded_records(adapter, &mut LiveBriefReducer::new(), &mut VecDeque::new(),
        &mut journal, records, 0, None).unwrap();
    journal
}
