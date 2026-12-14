use crate::util::atomic_write::DiskStamp;
use crate::session_state::{
    AttentionKind, Evidence, EvidenceSignal, EvidenceSource, MonitorStatus, ProcessIdentity,
};
#[cfg(test)]
use chrono::TimeZone;
use chrono::{DateTime, Local, Utc};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};

const BIND_WINDOW_MS: u64 = 30_000;
const EVENT_START_SKEW_MS: u64 = 5_000;
const INITIAL_TAIL_BYTES: u64 = 1_048_576;
const MAX_PENDING_LINE_BYTES: usize = 1_048_576;
const CODEX_ATTENTION_STALE_AFTER_MS: u64 = 30_000;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct CodexProcessIdentity {
    pub(super) pid: u32,
    pub(super) started_at: u64,
    pub(super) session_epoch: u64,
}

impl CodexProcessIdentity {
    fn process(self) -> ProcessIdentity {
        ProcessIdentity {
            pid: self.pid,
            started_at: self.started_at,
        }
    }
}

#[derive(Debug)]
struct BoundRollout {
    identity: CodexProcessIdentity,
    rollout_id: String,
    path: PathBuf,
    offset: u64,
    skip_initial_partial_line: bool,
    pending_line: Vec<u8>,
    pending_call: Option<PendingCall>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct PendingCall {
    call_id: String,
    attention: AttentionKind,
    detail: String,
    turn_id: Option<String>,
}

#[derive(Clone, Debug)]
struct RolloutMeta {
    id: String,
    timestamp_ms: u64,
}

#[derive(Debug)]
enum ParsedRolloutEvent {
    Ignore,
    Working {
        observed_at: u64,
    },
    Waiting {
        observed_at: u64,
        call: PendingCall,
    },
    CallCompleted {
        observed_at: u64,
        call_id: String,
    },
    Done {
        observed_at: u64,
        turn_id: Option<String>,
    },
    Degraded {
        observed_at: u64,
    },
}

pub(super) struct CodexRolloutDetector {
    sessions_root: Option<PathBuf>,
    bindings: HashMap<String, BoundRollout>,
    known_identities: HashMap<String, CodexProcessIdentity>,
    claimed_paths: HashMap<PathBuf, String>,
    headers: HeaderCache,
}

impl CodexRolloutDetector {
    pub(super) fn new() -> Self {
        Self {
            sessions_root: None,
            bindings: HashMap::new(),
            known_identities: HashMap::new(),
            claimed_paths: HashMap::new(),
            headers: HeaderCache::default(),
        }
    }

    #[cfg(test)]
    fn with_sessions_root(sessions_root: PathBuf) -> Self {
        Self {
            sessions_root: Some(sessions_root),
            ..Self::new()
        }
    }

    pub(super) fn poll(
        &mut self,
        session_id: &str,
        identity: CodexProcessIdentity,
        exact_rollout_id: Option<&str>,
    ) -> Vec<Evidence> {
        let roots = match &self.sessions_root {
            Some(root) => vec![root.clone()],
            None => crate::agent_home_roots::for_session(crate::cli_accounts::CliProvider::Codex, session_id)
                .unwrap_or_default().into_iter().map(|root| root.path).collect(),
        };
        if self.bindings.get(session_id).is_some_and(|binding| !roots.iter().any(|root| binding.path.starts_with(root))
            || !crate::agent_home_roots::record_path_allowed(&binding.path)) { self.drop_binding(session_id); }
        if self
            .bindings
            .get(session_id)
            .is_some_and(|binding| binding.identity != identity)
        {
            self.drop_binding(session_id);
            return Vec::new();
        }

        if !self.bindings.contains_key(session_id) {
            if self.known_identities.get(session_id).is_some_and(|known| {
                (known.pid == identity.pid
                    && known.started_at == identity.started_at
                    && known.session_epoch != identity.session_epoch)
                    || known.started_at > identity.started_at
            }) {
                return Vec::new();
            }
            let Some((path, meta)) = super::runner::measure_folder_listing(|| {
                find_unique_rollout(&roots, identity, exact_rollout_id, &mut self.headers)
            }) else { return Vec::new(); };
            if self
                .claimed_paths
                .get(&path)
                .is_some_and(|owner| owner != session_id)
            {
                return Vec::new();
            }
            let offset = initial_tail_offset(&path).unwrap_or_default();
            self.claimed_paths
                .insert(path.clone(), session_id.to_string());
            self.bindings.insert(
                session_id.to_string(),
                BoundRollout {
                    identity,
                    rollout_id: meta.id,
                    path,
                    offset,
                    skip_initial_partial_line: offset > 0,
                    pending_line: Vec::new(),
                    pending_call: None,
                },
            );
            self.known_identities
                .insert(session_id.to_string(), identity);
        }

        let Some(binding) = self.bindings.get_mut(session_id) else {
            return Vec::new();
        };
        tail_binding(binding)
    }

    pub(super) fn remove(&mut self, session_id: &str) {
        self.drop_binding(session_id);
    }

    pub(super) fn retain_active(&mut self, active: &HashSet<String>) {
        let removed: Vec<_> = self
            .bindings
            .keys()
            .filter(|session_id| !active.contains(*session_id))
            .cloned()
            .collect();
        for session_id in removed {
            self.drop_binding(&session_id);
        }
        self.known_identities
            .retain(|session_id, _| active.contains(session_id));
        if active.is_empty() {
            self.headers.entries.clear();
        }
    }

    fn drop_binding(&mut self, session_id: &str) {
        if let Some(binding) = self.bindings.remove(session_id) {
            if self
                .claimed_paths
                .get(&binding.path)
                .is_some_and(|owner| owner == session_id)
            {
                self.claimed_paths.remove(&binding.path);
            }
        }
    }
}

// Shared across tabs on the monitor thread. Only the parsed header is reusable:
// roots, read access, time window, uniqueness and ownership are checked anew.
const MAX_CACHED_HEADERS: usize = 128;
const MAX_CACHED_ID_BYTES: usize = 256;

#[derive(Default)]
struct HeaderCache {
    entries: VecDeque<(PathBuf, DiskStamp, RolloutMeta)>,
}

impl HeaderCache {
    fn read(&mut self, path: &Path, started_at: Option<u64>) -> Option<RolloutMeta> {
        // Open even on a hit: a successful stat does not prove read permission.
        // DiskStamp includes the volume and file ID, not just size and mtime.
        let file = File::open(path).ok()?;
        if let Some(start) = started_at {
            // A replacement between enumeration and open must pass as well.
            if !file_created_near(&file.metadata().ok()?, start) {
                return None;
            }
        }
        let stamp = DiskStamp::read(&file).ok();
        if let Some(index) = self.entries.iter().position(|(key, _, _)| key == path) {
            let (_, saved, meta) = &self.entries[index];
            if Some(*saved) == stamp {
                return Some(meta.clone());
            }
            self.entries.remove(index);
        }

        let mut file = crate::transcript_io::TranscriptFile::from_file("pty.monitor.codex_rollout", path, file);
        let mut line = String::new();
        #[cfg(test)]
        HEADER_READS.set(HEADER_READS.get() + 1);
        BufReader::new(&mut file).read_line(&mut line).ok()?;
        let meta = parse_rollout_meta(&line)?;
        if let Some(stamp) = stamp {
            if line.ends_with('\n') && meta.id.len() <= MAX_CACHED_ID_BYTES
                && DiskStamp::read(file.as_file()).ok() == Some(stamp)
            {
                if self.entries.len() == MAX_CACHED_HEADERS {
                    self.entries.pop_front();
                }
                self.entries.push_back((path.to_owned(), stamp, meta.clone()));
            }
        }
        Some(meta)
    }
}

fn find_unique_rollout(
    sessions_roots: &[PathBuf],
    identity: CodexProcessIdentity,
    exact_rollout_id: Option<&str>,
    headers: &mut HeaderCache,
) -> Option<(PathBuf, RolloutMeta)> {
    let search_roots = sessions_roots.iter().flat_map(|root| rollout_search_roots(root, identity.started_at, exact_rollout_id));
    let mut found = None;
    for root in search_roots {
        let result = visit_rollout_files(&root, exact_rollout_id, &mut |path, metadata| {
            // Creation time was already mandatory for an implicit bind. A
            // filename timestamp need not agree and cannot disqualify a match.
            if exact_rollout_id.is_none() && !file_created_near(metadata, identity.started_at) {
                return ControlFlow::Continue(());
            }
            let start = exact_rollout_id.is_none().then_some(identity.started_at);
            let Some(meta) = headers.read(path, start) else {
                return ControlFlow::Continue(());
            };
            let matches_identity = match exact_rollout_id {
                Some(exact) => meta.id == exact,
                None => meta.timestamp_ms.abs_diff(identity.started_at) <= BIND_WINDOW_MS,
            };
            if matches_identity {
                if found.is_some() {
                    return ControlFlow::Break(());
                }
                found = Some((path.to_owned(), meta));
            }
            ControlFlow::Continue(())
        });
        if result.is_break() {
            return None;
        }
    }
    found
}

fn rollout_search_roots(
    sessions_root: &Path,
    started_at: u64,
    exact_rollout_id: Option<&str>,
) -> Vec<PathBuf> {
    if exact_rollout_id.is_some() {
        return vec![sessions_root.to_path_buf()];
    }
    let Some(started_at) = i64::try_from(started_at)
        .ok()
        .and_then(DateTime::<Utc>::from_timestamp_millis)
    else {
        return vec![sessions_root.to_path_buf()];
    };
    let local = started_at.with_timezone(&Local);
    let mut roots = Vec::new();
    for day_delta in -1..=1 {
        let date = local.date_naive() + chrono::Duration::days(day_delta);
        let candidate = sessions_root
            .join(date.format("%Y").to_string())
            .join(date.format("%m").to_string())
            .join(date.format("%d").to_string());
        if candidate.is_dir() {
            roots.push(candidate);
        }
    }
    if roots.is_empty() {
        roots.push(sessions_root.to_path_buf());
    }
    roots
}

fn visit_rollout_files(
    dir: &Path,
    exact_rollout_id: Option<&str>,
    visit: &mut impl FnMut(&Path, &std::fs::Metadata) -> ControlFlow<()>,
) -> ControlFlow<()> {
    if !crate::agent_home_roots::record_path_allowed(dir) { return ControlFlow::Continue(()); }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return ControlFlow::Continue(());
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !crate::agent_home_roots::record_path_allowed(&path) { continue; }
        let Ok(metadata) = path.metadata() else { continue };
        if metadata.is_dir() {
            visit_rollout_files(&path, exact_rollout_id, visit)?;
            continue;
        }
        if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
            continue;
        }
        if let Some(exact) = exact_rollout_id {
            let matches_name = path
                .file_name()
                .and_then(|value| value.to_str())
                .is_some_and(|name| name.ends_with(&format!("{exact}.jsonl")));
            if !matches_name {
                continue;
            }
        }
        visit(&path, &metadata)?;
    }
    ControlFlow::Continue(())
}

#[cfg(test)]
thread_local! {
    static HEADER_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn parse_rollout_meta(line: &str) -> Option<RolloutMeta> {
    let value: Value = serde_json::from_str(line.trim_end()).ok()?;
    validate_envelope(&value).ok()?;
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let timestamp_ms = parse_timestamp(value.get("timestamp")?.as_str()?).ok()?;
    let id = value
        .get("payload")?
        .get("id")?
        .as_str()?
        .trim()
        .to_string();
    if id.is_empty() {
        return None;
    }
    Some(RolloutMeta { id, timestamp_ms })
}

fn file_created_near(metadata: &std::fs::Metadata, started_at: u64) -> bool {
    let Ok(created) = metadata.created() else {
        return false;
    };
    let Ok(created) = created.duration_since(std::time::UNIX_EPOCH) else {
        return false;
    };
    let created_ms = u64::try_from(created.as_millis()).unwrap_or(u64::MAX);
    created_ms.abs_diff(started_at) <= BIND_WINDOW_MS
}

fn initial_tail_offset(path: &Path) -> Option<u64> {
    let len = path.metadata().ok()?.len();
    Some(len.saturating_sub(INITIAL_TAIL_BYTES))
}

fn tail_binding(binding: &mut BoundRollout) -> Vec<Evidence> {
    let Ok(mut file) = crate::transcript_io::TranscriptFile::open("pty.monitor.codex_rollout", &binding.path) else {
        return vec![degraded_evidence(
            crate::session_state::unix_epoch_millis(),
            binding.identity,
        )];
    };
    let Ok(len) = file.metadata().map(|metadata| metadata.len()) else {
        return vec![degraded_evidence(
            crate::session_state::unix_epoch_millis(),
            binding.identity,
        )];
    };
    if len < binding.offset {
        binding.offset = len;
        binding.pending_line.clear();
        return vec![degraded_evidence(
            crate::session_state::unix_epoch_millis(),
            binding.identity,
        )];
    }
    if file.seek(SeekFrom::Start(binding.offset)).is_err() {
        return vec![degraded_evidence(
            crate::session_state::unix_epoch_millis(),
            binding.identity,
        )];
    }
    let mut bytes = Vec::new();
    if file.read_to_end(&mut bytes).is_err() {
        return vec![degraded_evidence(
            crate::session_state::unix_epoch_millis(),
            binding.identity,
        )];
    }
    binding.offset = binding
        .offset
        .saturating_add(u64::try_from(bytes.len()).unwrap_or(u64::MAX));
    if bytes.is_empty() {
        return Vec::new();
    }

    let started_mid_line = binding.skip_initial_partial_line;
    binding.skip_initial_partial_line = false;
    binding.pending_line.extend_from_slice(&bytes);
    let mut complete_end = binding.pending_line.len();
    if !binding.pending_line.ends_with(b"\n") {
        complete_end = binding
            .pending_line
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map(|index| index + 1)
            .unwrap_or(0);
    }
    if complete_end == 0 {
        if binding.pending_line.len() > MAX_PENDING_LINE_BYTES {
            binding.pending_line.clear();
            return vec![degraded_evidence(
                crate::session_state::unix_epoch_millis(),
                binding.identity,
            )];
        }
        return Vec::new();
    }

    let complete = binding.pending_line[..complete_end].to_vec();
    binding.pending_line.drain(..complete_end);
    let mut evidence = Vec::new();
    for (index, raw_line) in complete.split(|byte| *byte == b'\n').enumerate() {
        let raw_line = raw_line.strip_suffix(b"\r").unwrap_or(raw_line);
        if raw_line.is_empty() || (started_mid_line && index == 0) {
            continue;
        }
        let event = match std::str::from_utf8(raw_line)
            .ok()
            .and_then(|line| parse_rollout_event(line, binding.identity.started_at).ok())
        {
            Some(event) => event,
            None => ParsedRolloutEvent::Degraded {
                observed_at: crate::session_state::unix_epoch_millis(),
            },
        };
        apply_event(binding, event, &mut evidence);
    }
    evidence
}

fn apply_event(
    binding: &mut BoundRollout,
    event: ParsedRolloutEvent,
    evidence: &mut Vec<Evidence>,
) {
    match event {
        ParsedRolloutEvent::Ignore => {}
        ParsedRolloutEvent::Working { observed_at } => {
            binding.pending_call = None;
            evidence.push(attention_evidence(
                observed_at,
                binding.identity,
                AttentionKind::None,
                None,
                None,
            ));
            evidence.push(status_evidence(
                observed_at,
                binding.identity,
                MonitorStatus::Working,
            ));
        }
        ParsedRolloutEvent::Waiting { observed_at, call } => {
            let attention_id = format!("codex:{}:{}", binding.rollout_id, call.call_id);
            evidence.push(status_evidence(
                observed_at,
                binding.identity,
                MonitorStatus::Idle,
            ));
            evidence.push(attention_evidence(
                observed_at,
                binding.identity,
                call.attention,
                Some(attention_id),
                Some(call.detail.clone()),
            ));
            binding.pending_call = Some(call);
        }
        ParsedRolloutEvent::CallCompleted {
            observed_at,
            call_id,
        } => {
            if binding
                .pending_call
                .as_ref()
                .is_some_and(|pending| pending.call_id == call_id)
            {
                binding.pending_call = None;
                evidence.push(attention_evidence(
                    observed_at,
                    binding.identity,
                    AttentionKind::None,
                    None,
                    None,
                ));
                evidence.push(status_evidence(
                    observed_at,
                    binding.identity,
                    MonitorStatus::Working,
                ));
            }
        }
        ParsedRolloutEvent::Done {
            observed_at,
            turn_id,
        } => {
            if binding.pending_call.as_ref().is_some_and(|pending| {
                pending.turn_id.is_none() || turn_id.is_none() || pending.turn_id == turn_id
            }) {
                return;
            }
            binding.pending_call = None;
            evidence.push(status_evidence(
                observed_at,
                binding.identity,
                MonitorStatus::Idle,
            ));
            let attention_id =
                turn_id.map(|turn_id| format!("codex:{}:{turn_id}:done", binding.rollout_id));
            evidence.push(attention_evidence(
                observed_at,
                binding.identity,
                AttentionKind::Done,
                attention_id,
                None,
            ));
        }
        ParsedRolloutEvent::Degraded { observed_at } => {
            binding.pending_call = None;
            evidence.push(attention_evidence(
                observed_at,
                binding.identity,
                AttentionKind::None,
                None,
                None,
            ));
            evidence.push(degraded_evidence(observed_at, binding.identity));
        }
    }
}

fn parse_rollout_event(line: &str, process_started_at: u64) -> Result<ParsedRolloutEvent, ()> {
    let value: Value = serde_json::from_str(line).map_err(|_| ())?;
    validate_envelope(&value)?;
    let observed_at = parse_timestamp(value.get("timestamp").and_then(Value::as_str).ok_or(())?)?;
    if observed_at.saturating_add(EVENT_START_SKEW_MS) < process_started_at {
        return Ok(ParsedRolloutEvent::Ignore);
    }
    let record_type = value.get("type").and_then(Value::as_str).ok_or(())?;
    let payload = value.get("payload").and_then(Value::as_object).ok_or(())?;
    match record_type {
        "session_meta"
        | "turn_context"
        | "world_state"
        | "compacted"
        | "inter_agent_communication_metadata" => Ok(ParsedRolloutEvent::Ignore),
        "event_msg" => parse_event_message(payload, observed_at),
        "response_item" => parse_response_item(payload, observed_at),
        _ => Err(()),
    }
}

fn validate_envelope(value: &Value) -> Result<(), ()> {
    let object = value.as_object().ok_or(())?;
    if object.len() != 3
        || !object.contains_key("timestamp")
        || !object.contains_key("type")
        || !object.contains_key("payload")
    {
        return Err(());
    }
    Ok(())
}

fn parse_event_message(
    payload: &serde_json::Map<String, Value>,
    observed_at: u64,
) -> Result<ParsedRolloutEvent, ()> {
    let event_type = payload.get("type").and_then(Value::as_str).ok_or(())?;
    match event_type {
        "task_started" => Ok(ParsedRolloutEvent::Working { observed_at }),
        "task_complete" => Ok(ParsedRolloutEvent::Done {
            observed_at,
            turn_id: optional_string(payload, "turn_id"),
        }),
        "turn_aborted" => Ok(ParsedRolloutEvent::Degraded { observed_at }),
        "agent_message"
        | "agent_reasoning"
        | "collab_agent_interaction_end"
        | "collab_agent_spawn_end"
        | "collab_close_end"
        | "collab_waiting_end"
        | "context_compacted"
        | "error"
        | "exec_command_end"
        | "image_generation_end"
        | "item_completed"
        | "mcp_tool_call_end"
        | "patch_apply_end"
        | "sub_agent_activity"
        | "thread_goal_updated"
        | "thread_name_updated"
        | "thread_rolled_back"
        | "thread_settings_applied"
        | "token_count"
        | "user_message"
        | "view_image_tool_call"
        | "web_search_end" => Ok(ParsedRolloutEvent::Ignore),
        _ => Err(()),
    }
}

fn parse_response_item(
    payload: &serde_json::Map<String, Value>,
    observed_at: u64,
) -> Result<ParsedRolloutEvent, ()> {
    let item_type = payload.get("type").and_then(Value::as_str).ok_or(())?;
    match item_type {
        "function_call" => {
            let name = payload.get("name").and_then(Value::as_str).ok_or(())?;
            if name != "request_user_input" && name != "request_permissions" {
                return Ok(ParsedRolloutEvent::Ignore);
            }
            let call_id = payload
                .get("call_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(())?
                .to_string();
            let arguments = payload.get("arguments").and_then(Value::as_str).ok_or(())?;
            let arguments: Value = serde_json::from_str(arguments).map_err(|_| ())?;
            let (attention, detail) = if name == "request_permissions" {
                (
                    AttentionKind::Approval,
                    arguments
                        .get("reason")
                        .and_then(Value::as_str)
                        .map(one_line)
                        .filter(|value| !value.is_empty())
                        .ok_or(())?,
                )
            } else {
                (AttentionKind::Input, first_question(&arguments).ok_or(())?)
            };
            Ok(ParsedRolloutEvent::Waiting {
                observed_at,
                call: PendingCall {
                    call_id,
                    attention,
                    detail,
                    turn_id: optional_string(payload, "turn_id"),
                },
            })
        }
        "function_call_output" => Ok(ParsedRolloutEvent::CallCompleted {
            observed_at,
            call_id: payload
                .get("call_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or(())?
                .to_string(),
        }),
        "agent_message"
        | "custom_tool_call"
        | "custom_tool_call_output"
        | "image_generation_call"
        | "message"
        | "reasoning"
        | "tool_search_call"
        | "tool_search_output"
        | "web_search_call" => Ok(ParsedRolloutEvent::Ignore),
        _ => Err(()),
    }
}

fn optional_string(payload: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    payload
        .get(key)
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn first_question(arguments: &Value) -> Option<String> {
    arguments
        .get("questions")?
        .as_array()?
        .iter()
        .find_map(|question| question.get("question").and_then(Value::as_str))
        .map(one_line)
        .filter(|value| !value.is_empty())
}

fn one_line(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    compact.chars().take(240).collect()
}

fn parse_timestamp(value: &str) -> Result<u64, ()> {
    let parsed = DateTime::parse_from_rfc3339(value).map_err(|_| ())?;
    u64::try_from(parsed.timestamp_millis()).map_err(|_| ())
}

fn status_evidence(
    observed_at: u64,
    identity: CodexProcessIdentity,
    status: MonitorStatus,
) -> Evidence {
    Evidence {
        observed_at,
        source: EvidenceSource::CodexRollout,
        session_epoch: Some(identity.session_epoch),
        process: Some(identity.process()),
        signal: EvidenceSignal::MonitorStatus { status },
    }
}

fn degraded_evidence(observed_at: u64, identity: CodexProcessIdentity) -> Evidence {
    status_evidence(observed_at, identity, MonitorStatus::Unknown)
}

fn attention_evidence(
    observed_at: u64,
    identity: CodexProcessIdentity,
    attention: AttentionKind,
    attention_id: Option<String>,
    detail: Option<String>,
) -> Evidence {
    Evidence {
        observed_at,
        source: EvidenceSource::CodexRollout,
        session_epoch: Some(identity.session_epoch),
        process: Some(identity.process()),
        signal: EvidenceSignal::Hook {
            attention,
            attention_id,
            detail,
            confidence: 0.95,
            stale_after: CODEX_ATTENTION_STALE_AFTER_MS,
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{
        derive_ui_state, reduce, Activity, Health, SessionView, UiSessionState,
    };
    use std::io::Write;

    fn timestamp(ms: u64) -> String {
        Utc.timestamp_millis_opt(i64::try_from(ms).unwrap())
            .single()
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
    }

    fn write_rollout(path: &Path, id: &str, started_at: u64, lines: &[Value]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let mut file = File::create(path).unwrap();
        let meta = serde_json::json!({
            "timestamp": timestamp(started_at),
            "type": "session_meta",
            "payload": { "id": id, "timestamp": timestamp(started_at), "cwd": "C:\\ignored" }
        });
        writeln!(file, "{}", meta).unwrap();
        for line in lines {
            writeln!(file, "{}", line).unwrap();
        }
    }

    fn identity(started_at: u64) -> CodexProcessIdentity {
        CodexProcessIdentity {
            pid: 42,
            started_at,
            session_epoch: 7,
        }
    }

    fn replay(evidence: &[Evidence]) -> SessionView {
        evidence
            .iter()
            .fold(SessionView::new("pty-1"), |view, item| reduce(&view, item))
    }

    #[test]
    fn unique_process_time_candidate_binds_without_cwd() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let path = dir.path().join("2026/07/30/rollout-a.jsonl");
        write_rollout(
            &path,
            "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
            now,
            &[serde_json::json!({
                "timestamp": timestamp(now + 1),
                "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": "turn-1" }
            })],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let evidence = detector.poll("pty-1", identity(now), None);
        let view = replay(&evidence);
        assert_eq!(view.activity, Activity::RunningSilent);
        assert_eq!(view.health, Health::Fresh);
        assert_eq!(view.process.unwrap().pid, 42);
    }

    #[test]
    fn unresolved_polls_read_each_stable_header_once() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        for id in ["one", "two"] {
            write_rollout(&dir.path().join(format!("rollout-{id}.jsonl")), id, now, &[]);
        }
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        HEADER_READS.set(0);
        for _ in 0..10 {
            assert!(detector.poll("pty", identity(now), None).is_empty());
            assert!(detector.bindings.is_empty());
        }
        eprintln!("two candidates, ten polls: {} header reads", HEADER_READS.get());
        assert_eq!(HEADER_READS.get(), 2, "ten scans of two ambiguous candidates");
    }

    #[test]
    fn out_of_window_creation_skips_headers_but_not_explicit_ids() {
        let dir = tempfile::tempdir().unwrap();
        let start = crate::session_state::unix_epoch_millis() - 2 * BIND_WINDOW_MS;
        let path = dir.path().join("rollout-explicit.jsonl");
        write_rollout(&path, "explicit", start, &[]);
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        HEADER_READS.set(0);
        detector.poll("pty", identity(start), None);
        assert!(detector.bindings.is_empty());
        eprintln!("outside creation window: {} header reads", HEADER_READS.get());
        assert_eq!(HEADER_READS.get(), 0);
        detector.poll("pty", identity(start), Some("explicit"));
        assert_eq!(detector.bindings["pty"].path, path);
        assert_eq!(HEADER_READS.get(), 1);
    }

    #[test]
    fn completed_and_replaced_headers_are_reconsidered_across_tabs() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let outside = now - 2 * BIND_WINDOW_MS;
        let a = dir.path().join("rollout-a.jsonl");
        let b = dir.path().join("rollout-b.jsonl");
        write_rollout(&a, "old", outside, &[]);
        std::fs::write(&b, "{\"type\":").unwrap();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        HEADER_READS.set(0);
        for pane in ["one", "two"] {
            detector.poll(pane, identity(now), None);
            assert!(detector.bindings.is_empty());
        }
        assert_eq!(HEADER_READS.get(), 3, "only the partial line is retried");
        write_rollout(&b, "two", now, &[]);
        let original = a.metadata().unwrap();
        let replacement = dir.path().join("new.tmp");
        write_rollout(&replacement, "new", now, &[]);
        assert_eq!(original.len(), replacement.metadata().unwrap().len());
        File::options().write(true).open(&replacement).unwrap()
            .set_modified(original.modified().unwrap()).unwrap();
        std::fs::rename(&replacement, &a).unwrap();
        detector.poll("one", identity(now), None);
        assert!(detector.bindings.is_empty(), "two candidates after replacement");
        assert_eq!(HEADER_READS.get(), 5);

        write_rollout(&b, "different", outside, &[]);
        detector.poll("two", identity(now), None);
        assert_eq!(detector.bindings["two"].rollout_id, "new");
        assert_eq!(HEADER_READS.get(), 6);
    }

    #[test]
    fn header_scan_stops_on_second_match_and_bounds_validated_entries() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        for n in 0..=MAX_CACHED_HEADERS {
            let path = dir.path().join(format!("rollout-probe-{n}.jsonl"));
            write_rollout(&path, &format!("actual-{n}"), now, &[]);
        }
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        HEADER_READS.set(0);
        detector.poll("pty", identity(now), None);
        assert!(detector.bindings.is_empty());
        eprintln!("{} candidates: {} header reads", MAX_CACHED_HEADERS + 1, HEADER_READS.get());
        assert_eq!(HEADER_READS.get(), 2);
        detector.retain_active(&HashSet::new());

        // Select one filename per poll in a known order, independent of
        // read_dir ordering. The ID inside never matches that filename.
        HEADER_READS.set(0);
        let mut probe = |n: usize| {
            detector.poll("pty", identity(now), Some(&format!("probe-{n}")));
            assert!(detector.bindings.is_empty());
        };
        for n in 0..=MAX_CACHED_HEADERS {
            probe(n);
        }
        assert_eq!(HEADER_READS.get(), MAX_CACHED_HEADERS + 1);
        probe(1);
        assert_eq!(HEADER_READS.get(), MAX_CACHED_HEADERS + 1, "second entry retained");
        probe(0);
        assert_eq!(HEADER_READS.get(), MAX_CACHED_HEADERS + 2, "oldest entry evicted");
        detector.retain_active(&HashSet::new());
        detector.poll("pty", identity(now), Some("probe-0"));
        assert_eq!(HEADER_READS.get(), MAX_CACHED_HEADERS + 3, "no active tabs");
    }

    #[cfg(windows)]
    #[test]
    fn cached_header_still_requires_read_access() {
        use std::os::windows::fs::OpenOptionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("locked.jsonl");
        write_rollout(&path, "id", crate::session_state::unix_epoch_millis(), &[]);
        let mut cache = HeaderCache::default();
        assert!(cache.read(&path, None).is_some());
        let lock = File::options().read(true).share_mode(0).open(&path).unwrap();
        assert!(cache.read(&path, None).is_none());
        drop(lock);
        assert!(cache.read(&path, None).is_some());
    }

    #[test]
    fn ambiguous_or_wrong_creation_time_does_not_bind() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        for suffix in ["a", "b"] {
            write_rollout(
                &dir.path().join(format!("rollout-{suffix}.jsonl")),
                &format!("{suffix}{suffix}{suffix}{suffix}{suffix}{suffix}{suffix}{suffix}-aaaa-aaaa-aaaa-aaaaaaaaaaaa"),
                now,
                &[],
            );
        }
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        assert!(detector.poll("pty-1", identity(now), None).is_empty());

        let other = tempfile::tempdir().unwrap();
        write_rollout(
            &other.path().join("rollout-old.jsonl"),
            "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
            now.saturating_sub(BIND_WINDOW_MS + 1),
            &[],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(other.path().to_path_buf());
        assert!(detector.poll("pty-1", identity(now), None).is_empty());
    }

    #[test]
    fn pending_permission_and_completion_become_approval_then_done() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "cccccccc-cccc-cccc-cccc-cccccccccccc";
        let path = dir.path().join(format!("rollout-{id}.jsonl"));
        write_rollout(
            &path,
            id,
            now,
            &[
                serde_json::json!({
                    "timestamp": timestamp(now + 1),
                    "type": "event_msg",
                    "payload": { "type": "task_started", "turn_id": "turn-1" }
                }),
                serde_json::json!({
                    "timestamp": timestamp(now + 2),
                    "type": "response_item",
                    "payload": {
                        "type": "function_call",
                        "name": "request_permissions",
                        "call_id": "call-1",
                        "turn_id": "turn-1",
                        "arguments": "{\"permissions\":{\"file_system\":{}},\"reason\":\"Allow the workspace write?\"}"
                    }
                }),
            ],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let waiting = replay(&detector.poll("pty-1", identity(now), Some(id)));
        assert_eq!(derive_ui_state(&waiting), UiSessionState::Waiting);
        assert_eq!(waiting.attention.kind, AttentionKind::Approval);
        assert_eq!(
            waiting.attention.detail.as_deref(),
            Some("Allow the workspace write?")
        );
        assert_eq!(
            waiting.attention.sources,
            vec![EvidenceSource::CodexRollout]
        );

        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "timestamp": timestamp(now + 3),
                "type": "response_item",
                "payload": { "type": "function_call_output", "call_id": "call-1", "output": "{}" }
            })
        )
        .unwrap();
        writeln!(file, "{}", serde_json::json!({
            "timestamp": timestamp(now + 4),
            "type": "event_msg",
            "payload": { "type": "task_complete", "turn_id": "turn-1", "last_agent_message": "Done" }
        })).unwrap();
        let done = detector
            .poll("pty-1", identity(now), Some(id))
            .into_iter()
            .fold(waiting, |view, item| reduce(&view, &item));
        assert_eq!(done.activity, Activity::Idle);
        assert_eq!(done.attention.kind, AttentionKind::Done);
        assert_eq!(derive_ui_state(&done), UiSessionState::Done);
    }

    #[test]
    fn pending_user_input_uses_the_actual_question_line() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "dddddddd-dddd-dddd-dddd-dddddddddddd";
        let path = dir.path().join(format!("rollout-{id}.jsonl"));
        write_rollout(
            &path,
            id,
            now,
            &[serde_json::json!({
                "timestamp": timestamp(now + 1),
                "type": "response_item",
                "payload": {
                    "type": "function_call",
                    "name": "request_user_input",
                    "call_id": "call-question",
                    "arguments": "{\"questions\":[{\"question\":\"Which target should I use?\",\"options\":[]}]}"
                }
            })],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let view = replay(&detector.poll("pty-1", identity(now), Some(id)));
        assert_eq!(view.attention.kind, AttentionKind::Input);
        assert_eq!(
            view.attention.detail.as_deref(),
            Some("Which target should I use?")
        );
    }

    #[test]
    fn malformed_or_unknown_format_is_degraded_unknown() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee";
        let path = dir.path().join(format!("rollout-{id}.jsonl"));
        write_rollout(&path, id, now, &[]);
        let mut file = std::fs::OpenOptions::new()
            .append(true)
            .open(&path)
            .unwrap();
        writeln!(file, "{{broken-json").unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "timestamp": timestamp(now + 1),
                "type": "unknown_record",
                "payload": {}
            })
        )
        .unwrap();
        writeln!(
            file,
            "{}",
            serde_json::json!({
                "timestamp": timestamp(now + 2),
                "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": "turn-1" },
                "unexpected": true
            })
        )
        .unwrap();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let view = replay(&detector.poll("pty-1", identity(now), Some(id)));
        assert_eq!(view.activity, Activity::Unknown);
        assert_eq!(view.health, Health::Degraded);
        assert_ne!(derive_ui_state(&view), UiSessionState::Idle);
    }

    #[test]
    fn pid_reuse_or_epoch_change_never_tails_the_old_binding() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "ffffffff-ffff-ffff-ffff-ffffffffffff";
        let path = dir.path().join(format!("rollout-{id}.jsonl"));
        write_rollout(
            &path,
            id,
            now,
            &[serde_json::json!({
                "timestamp": timestamp(now + 1),
                "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": "turn-1" }
            })],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        assert!(!detector.poll("pty-1", identity(now), Some(id)).is_empty());

        let reused_pid = CodexProcessIdentity {
            started_at: now + 60_000,
            ..identity(now)
        };
        assert!(detector.poll("pty-1", reused_pid, Some(id)).is_empty());

        let new_epoch = CodexProcessIdentity {
            session_epoch: 8,
            ..identity(now)
        };
        assert!(detector.poll("pty-1", new_epoch, Some(id)).is_empty());
    }

    #[test]
    fn one_rollout_path_cannot_bind_to_two_pty_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "11111111-1111-1111-1111-111111111111";
        write_rollout(
            &dir.path().join(format!("rollout-{id}.jsonl")),
            id,
            now,
            &[serde_json::json!({
                "timestamp": timestamp(now + 1),
                "type": "event_msg",
                "payload": { "type": "task_started", "turn_id": "turn-1" }
            })],
        );
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        assert!(!detector
            .poll("pty-owner", identity(now), Some(id))
            .is_empty());
        assert!(detector
            .poll("pty-other", identity(now), Some(id))
            .is_empty());
    }
}

#[cfg(test)]
mod account_home_rollout_monitor_tests {
    use super::*;
    use crate::{agent_home_roots::{self,Origin,RecordRoot},cli_accounts::{account_homes,CliProvider}};
    #[test]
    fn tail_binding_is_scoped_to_the_selected_home_with_identical_cwd_and_birth() {
        let dir=tempfile::tempdir().unwrap();let now=crate::session_state::unix_epoch_millis();
        let identity=CodexProcessIdentity {pid:42,started_at:now,session_epoch:7};
        for (name,id) in [("global","global-id"),("A","home-A-id"),("B","home-B-id")] {
            let root=dir.path().join(name).join("sessions");std::fs::create_dir_all(&root).unwrap();
            let stamp=DateTime::<Utc>::from_timestamp_millis(now as i64).unwrap().to_rfc3339();
            std::fs::write(root.join(format!("rollout-{id}.jsonl")),format!("{}\n{}\n",serde_json::json!({"type":"session_meta","timestamp":stamp,"payload":{"id":id,"cwd":"/same/cwd"}}),serde_json::json!({"type":"event_msg","timestamp":stamp,"payload":{"type":"task_started","turn_id":"turn"}}))).unwrap();
        }
        let global=vec![RecordRoot {origin:Origin::Global,path:dir.path().join("global/sessions")}];
        for (alive,has_context,expected) in [(true,true,"home-A-id"),(true,false,"global-id"),(false,true,"global-id")] {
            let selected=agent_home_roots::select_session_roots(CliProvider::Codex,global.clone(),alive,||Ok(has_context.then(||account_homes::test_context(CliProvider::Codex,dir.path().join("A"))))).unwrap();
            let mut detector=CodexRolloutDetector::with_sessions_root(selected[0].path.clone());
            assert!(!detector.poll("fixture-pty",identity,None).is_empty());
            assert_eq!(detector.bindings["fixture-pty"].rollout_id,expected);
        }
    }
}

#[cfg(all(test, unix))]
mod fix2b1_link_tests {
    use super::*;
    use crate::agent_home_roots::link_tests::{Fixture,MODES,ID};
    #[test]
    fn fix2b1_monitor_tail_follows_global_root_ancestor_and_nested_directory_links() {
        for mode in MODES {
            let f=Fixture::new(mode);let identity=CodexProcessIdentity {pid:42,started_at:f.started_at,session_epoch:7};
            let found=find_unique_rollout(&[f.root.path],identity,Some(ID), &mut HeaderCache::default());assert_eq!(found.unwrap().1.id,ID,"{mode:?}");
        }
    }
}
