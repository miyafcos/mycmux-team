use crate::util::atomic_write::DiskStamp;
use crate::session_state::{
    codex_abort_id, AttentionKind, Evidence, EvidenceSignal, EvidenceSource, MonitorStatus,
    ProcessIdentity,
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
use std::time::{Duration, Instant};

const BIND_WINDOW_MS: u64 = 30_000;
const SLOW_SEARCH: Duration = Duration::from_millis(100);
const MAX_SEARCH_PAUSE: Duration = Duration::from_secs(30);
const EVENT_START_SKEW_MS: u64 = 5_000;
const INITIAL_TAIL_BYTES: u64 = 1_048_576;
const MAX_PENDING_LINE_BYTES: usize = 1_048_576;
const CODEX_ATTENTION_STALE_AFTER_MS: u64 = 30_000;
/// Each search for a rollout file that is not there walks every record.
const ROLLOUT_RESEARCH_INTERVAL: Duration = Duration::from_secs(60);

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
    from_mycmux: bool,
    cli: bool,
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
    Aborted {
        observed_at: u64,
        turn_id: Option<String>,
    },
    /// The record could not be read or understood. It says nothing about turns.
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
    /// When a search found nothing: what it looked for, and when to look again.
    missed: HashMap<String, (CodexProcessIdentity, Option<String>, Instant)>,
    /// Pane to the file of a conversation it shows but has not bound, or to
    /// when the last search for that file found none.
    located: HashMap<String, (String, Result<PathBuf, Instant>)>,
}

impl CodexRolloutDetector {
    pub(super) fn new() -> Self {
        Self {
            sessions_root: None,
            bindings: HashMap::new(),
            known_identities: HashMap::new(),
            claimed_paths: HashMap::new(),
            headers: HeaderCache::default(),
            missed: HashMap::new(),
            located: HashMap::new(),
        }
    }

    #[cfg(test)]
    pub(super) fn with_sessions_root(sessions_root: PathBuf) -> Self {
        Self {
            sessions_root: Some(sessions_root),
            ..Self::new()
        }
    }

    // During an overlap, never let the unfiltered time search pick a neighbour's record.
    pub(super) fn launch_conversation(
        &mut self,
        session_id: &str,
        identity: CodexProcessIdentity,
        cwd: &str,
        excluded: &HashSet<String>,
        submitted: Option<crate::pty::session::CodexSubmission>,
        args: &[std::ffi::OsString],
    ) -> Option<String> {
        let submitted = submitted.filter(|sent| {
            (identity.started_at..=identity.started_at.saturating_add(BIND_WINDOW_MS)).contains(&sent.at)
        });
        if submitted.is_none() && args.len() <= 1 {
            return None;
        }
        let key = super::normalize_cwd_key(cwd);
        let claimed = &self.claimed_paths;
        let (path, meta) = find_unique_rollout(
            &self.roots(session_id), identity, None, &mut self.headers,
            |path, meta| {
                meta.timestamp_ms >= identity.started_at
                    && !excluded.contains(&meta.id)
                    && !claimed.get(path).is_some_and(|owner| owner != session_id)
                    && super::codex_session_id_for_cwd(path, &key, true).as_ref() == Some(&meta.id)
            },
        )?;
        // An idle pane must not claim the only record while the other pane is still unnumbered.
        super::codex_input_matches(&path, submitted, args).then_some(meta.id)
    }

    #[cfg(test)]
    pub(super) fn poll(
        &mut self,
        session_id: &str,
        identity: CodexProcessIdentity,
        exact_rollout_id: Option<&str>,
    ) -> Vec<Evidence> {
        self.poll_observed(session_id, identity, exact_rollout_id, None)
    }

    pub(super) fn poll_observed(
        &mut self,
        session_id: &str,
        identity: CodexProcessIdentity,
        exact_rollout_id: Option<&str>,
        observed: Option<&super::codex_owners::Ownership>,
    ) -> Vec<Evidence> {
        let roots = self.roots(session_id);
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
        // /new and /resume change the conversation inside the same process.
        if self.bindings.get(session_id).is_some_and(|binding| match exact_rollout_id {
            Some(exact) => binding.rollout_id != exact,
            None => observed.is_some_and(|files| files.blocked.contains(&binding.rollout_id)),
        }) {
            self.drop_binding(session_id);
        }

        if !self.bindings.contains_key(session_id) {
            if self.known_identities.get(session_id).is_some_and(|known| {
                // fg can bring back an older PID. Require a live monitor
                // observation and a specific record in the same PTY.
                let resumed_job = cfg!(target_os = "macos")
                    && observed.is_some() && exact_rollout_id.is_some()
                    && known.session_epoch == identity.session_epoch && known.pid != identity.pid;
                (known.pid == identity.pid
                    && known.started_at == identity.started_at
                    && known.session_epoch != identity.session_epoch)
                    || (known.started_at > identity.started_at && !resumed_job)
            }) {
                return Vec::new();
            }
            let owned = observed.and_then(|files| files.owned_path())
                .filter(|path| roots.iter().any(|root| path.starts_with(root))
                    && crate::agent_home_roots::record_path_allowed(path));
            if owned.is_none() && self.missed.get(session_id).is_some_and(|(process, exact, retry_at)| {
                *process == identity && exact.as_deref() == exact_rollout_id && Instant::now() < *retry_at
            }) {
                return Vec::new();
            }
            let started = Instant::now();
            let found = super::runner::measure_folder_listing(|| {
                if let Some(path) = owned {
                    // The owner lookup already found this path. Check its header
                    // again in case the file changed while the query was running.
                    let meta = self.headers.read(path, None)?;
                    return (meta.cli && Some(meta.id.as_str()) == exact_rollout_id)
                        .then(|| (path.to_owned(), meta));
                }
                find_unique_rollout(&roots, identity, exact_rollout_id, &mut self.headers, |_, meta| {
                    exact_rollout_id.is_some() || observed.is_none_or(|files| {
                        if meta.cli { files.allows(&meta.id) } else { !files.blocked.contains(&meta.id) }
                    })
                })
            });
            let Some((path, meta)) = found else {
                self.missed.insert(session_id.to_string(),
                    (identity, exact_rollout_id.map(str::to_owned), Instant::now() + search_pause(started.elapsed())));
                return Vec::new();
            };
            self.missed.remove(session_id);
            if let Some(other) = self.claimed_paths.get(&path).filter(|owner| owner.as_str() != session_id) {
                // A provisional time match cannot keep the reader from the live owner.
                if owned.is_none() { return Vec::new(); }
                let other = other.clone();
                self.drop_binding(&other);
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

    fn roots(&self, session_id: &str) -> Vec<PathBuf> {
        match &self.sessions_root {
            Some(root) => vec![root.clone()],
            None => crate::agent_home_roots::for_session(crate::cli_accounts::CliProvider::Codex, session_id)
                .unwrap_or_default().into_iter().map(|root| root.path).collect(),
        }
    }

    /// The rollout file of the conversation a pane shows, bound or not.
    pub(super) fn rollout_path(&mut self, session_id: &str, rollout_id: &str) -> Option<PathBuf> {
        if let Some(binding) = self.bindings.get(session_id).filter(|binding| binding.rollout_id == rollout_id) {
            return Some(binding.path.clone());
        }
        match self.located.get(session_id).filter(|(id, _)| id == rollout_id) {
            Some((_, Ok(path))) if path.is_file() => return Some(path.clone()),
            Some((_, Err(missed))) if missed.elapsed() < ROLLOUT_RESEARCH_INTERVAL => return None,
            _ => {}
        }
        let mut found = None;
        for root in self.roots(session_id) {
            let _ = visit_rollout_files(&root, Some(rollout_id), &mut |path, _| {
                found = Some(path.to_owned());
                ControlFlow::Break(())
            });
            if found.is_some() {
                break;
            }
        }
        self.located.insert(
            session_id.to_string(),
            (rollout_id.to_string(), found.clone().ok_or_else(Instant::now)),
        );
        found
    }

    /// The conversation whose record the pane is bound to.
    #[cfg(test)]
    pub(super) fn conversation(&self, session_id: &str) -> Option<&str> {
        self.bindings.get(session_id).map(|binding| binding.rollout_id.as_str())
    }

    pub(super) fn remove(&mut self, session_id: &str) {
        self.missed.remove(session_id);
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
        self.missed.retain(|session_id, _| active.contains(session_id));
        self.located.retain(|session_id, _| active.contains(session_id));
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
        // A parseable JSON prefix is not a completed JSONL header yet. Retry it on the next poll.
        let meta = parse_rollout_meta(line.strip_suffix('\n')?)?;
        if let Some(stamp) = stamp {
            if meta.id.len() <= MAX_CACHED_ID_BYTES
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
    eligible: impl Fn(&Path, &RolloutMeta) -> bool,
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
                // Only an explicit resume may attach a terminal to a conversation from the view.
                None => !meta.from_mycmux && meta.timestamp_ms.abs_diff(identity.started_at) <= BIND_WINDOW_MS,
            };
            if matches_identity && eligible(path, &meta) {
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
        // Opening thousands of old rollouts to read their attributes takes seconds on a busy disk.
        // The listing already rules a plain file out by name. Links are resolved below.
        if entry.file_type().is_ok_and(|kind| kind.is_file()) && !rollout_name_matches(&path, exact_rollout_id) {
            continue;
        }
        if !crate::agent_home_roots::record_path_allowed(&path) { continue; }
        #[cfg(test)]
        ATTRIBUTE_READS.set(ATTRIBUTE_READS.get() + 1);
        let Ok(metadata) = path.metadata() else { continue };
        if metadata.is_dir() {
            visit_rollout_files(&path, exact_rollout_id, visit)?;
            continue;
        }
        if !rollout_name_matches(&path, exact_rollout_id) {
            continue;
        }
        visit(&path, &metadata)?;
    }
    ControlFlow::Continue(())
}

fn rollout_name_matches(path: &Path, exact_rollout_id: Option<&str>) -> bool {
    let Some(stem) = path.file_name().and_then(|name| name.to_str()).and_then(|name| name.strip_suffix(".jsonl")) else {
        return false;
    };
    exact_rollout_id.map_or(true, |exact| stem.ends_with(exact))
}

/// The monitor serves every tab, so a slow search may take only a small share of its time.
fn search_pause(took: Duration) -> Duration {
    if took < SLOW_SEARCH { Duration::ZERO } else { took.saturating_mul(20).min(MAX_SEARCH_PAUSE) }
}

#[cfg(test)]
thread_local! {
    static HEADER_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static ATTRIBUTE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn parse_rollout_meta(line: &str) -> Option<RolloutMeta> {
    let value: Value = serde_json::from_str(line.trim_end()).ok()?;
    validate_envelope(&value).ok()?;
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let timestamp_ms = parse_timestamp(value.get("timestamp")?.as_str()?).ok()?;
    let payload = value.get("payload")?;
    if super::codex_child_or_exec(payload) {
        return None;
    }
    let id = payload.get("id")?.as_str()?.trim().to_string();
    if id.is_empty() {
        return None;
    }
    let from_mycmux = payload.get("originator").and_then(Value::as_str) == Some("mycmux");
    let cli = payload.get("source").and_then(Value::as_str) == Some("cli");
    Some(RolloutMeta { id, timestamp_ms, from_mycmux, cli })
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
        ParsedRolloutEvent::Aborted {
            observed_at,
            turn_id,
        } => {
            binding.pending_call = None;
            // The store ends a hook's request only when this ID matches it.
            let abort_id = turn_id.map(|turn_id| codex_abort_id(&binding.rollout_id, &turn_id));
            evidence.push(attention_evidence(
                observed_at,
                binding.identity,
                AttentionKind::None,
                abort_id,
                None,
            ));
            evidence.push(status_evidence(
                observed_at,
                binding.identity,
                MonitorStatus::Idle,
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
        | "token_usage_record"
        | "inter_agent_communication_metadata" => Ok(ParsedRolloutEvent::Ignore),
        "event_msg" => parse_event_message(payload, observed_at),
        "response_item" => parse_response_item(payload, observed_at),
        _ => Err(()),
    }
}

fn validate_envelope(value: &Value) -> Result<(), ()> {
    let object = value.as_object().ok_or(())?;
    let required = ["timestamp", "type", "payload"];
    // Codex 0.177 numbers every record and annotates response items.
    let known = |key: &String| required.contains(&key.as_str()) || matches!(key.as_str(), "ordinal" | "metadata");
    if required.iter().all(|key| object.contains_key(*key)) && object.keys().all(known) {
        return Ok(());
    }
    Err(())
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
        "turn_aborted" => Ok(ParsedRolloutEvent::Aborted {
            observed_at,
            turn_id: optional_string(payload, "turn_id"),
        }),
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
        "additional_tools"
        | "agent_message"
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

    fn origin_header(id: &str, now: u64, originator: &str, source: &str) -> Value {
        serde_json::json!({
            "timestamp": timestamp(now),
            "type": "session_meta",
            "payload": {"id": id, "cwd": "/same/work", "originator": originator, "source": source}
        })
    }

    fn write_started(root: &Path, id: &str, now: u64, originator: &str, source: &str) {
        let header = origin_header(id, now, originator, source);
        let start = serde_json::json!({
            "timestamp": timestamp(now + 1),
            "type": "event_msg",
            "payload": {"type": "task_started", "turn_id": "turn"}
        });
        std::fs::write(root.join(format!("rollout-{id}.jsonl")), format!("{header}\n{start}\n")).unwrap();
    }

    #[test]
    fn samehome_time_match_alone_never_claims_a_mycmux_rollout() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        write_started(dir.path(), "wire", now, "mycmux", "vscode");
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        for pane in ["pty-1", "pty-2"] {
            assert!(detector.poll(pane, identity(now), None).is_empty());
            assert!(detector.bindings.is_empty());
            assert!(detector.claimed_paths.is_empty());
        }
    }

    #[test]
    fn samehome_nearby_mycmux_rollout_does_not_hide_the_terminal_candidate() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        // Codex 0.177.4 wrote these two headers 177 ms apart in the same working directory.
        write_started(dir.path(), "terminal", now, "codex-tui", "cli");
        write_started(dir.path(), "wire", now + 177, "mycmux", "vscode");
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        let events = detector.poll("pty-1", identity(now), None);
        assert_eq!(replay(&events).activity, Activity::RunningSilent);
        assert_eq!(detector.bindings["pty-1"].rollout_id, "terminal");
    }

    #[test]
    fn samehome_an_explicit_resume_can_claim_mycmux_but_does_not_make_it_automatic() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        write_started(dir.path(), id, now, "mycmux", "vscode");
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        let events = detector.poll("pty-1", identity(now), Some(id));
        assert_eq!(replay(&events).activity, Activity::RunningSilent);
        assert_eq!(detector.bindings["pty-1"].rollout_id, id);
        detector.remove("pty-1");
        // Reusing a cached header must still reapply the originator check.
        assert!(detector.poll("pty-2", identity(now), None).is_empty());
        assert!(detector.bindings.is_empty());
    }

    #[test]
    fn samehome_other_vscode_originators_are_still_eligible_by_time() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        write_started(dir.path(), "editor", now, "another-client", "vscode");
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        detector.poll("pty-1", identity(now), None);
        assert_eq!(detector.bindings["pty-1"].rollout_id, "editor");
    }

    #[test]
    fn samehome_no_binding_until_the_header_line_is_complete_even_for_a_named_resume() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let path = dir.path().join("rollout-pending.jsonl");
        let header = origin_header("pending", now, "codex-tui", "cli").to_string();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        for partial in [&header[..header.len() - 1], header.as_str()] {
            std::fs::write(&path, partial).unwrap();
            for exact in [None, Some("pending")] {
                detector.poll("pty-1", identity(now), exact);
                assert!(detector.bindings.is_empty(), "partial header, exact: {exact:?}");
                assert!(detector.claimed_paths.is_empty());
            }
        }
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(b"\n").unwrap();
        detector.poll("pty-1", identity(now), None);
        assert_eq!(detector.bindings["pty-1"].rollout_id, "pending");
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
    fn empty_enter_cannot_claim_another_codex_first_message() {
        use crate::pty::session::CodexSubmission;

        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let header = origin_header("neighbour", now, "codex-tui", "cli");
        let input = serde_json::json!({"timestamp": timestamp(now), "type": "event_msg",
            "payload": {"type": "user_message", "message": "other pane"}});
        std::fs::write(dir.path().join("rollout-neighbour.jsonl"), format!("{header}\n{input}\n")).unwrap();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        let args = ["codex".into(), "--no-alt-screen".into()];
        let mut lookup = |pane: &str, frame: &[u8]| {
            let sent = CodexSubmission::from_input(now - 500, frame);
            detector.launch_conversation(pane, identity(now - 2_000), "/same/work", &HashSet::new(), Some(sent), &args)
        };
        assert_eq!(lookup("idle", b"\r"), None);
        assert_eq!(lookup("idle", b"another request\r"), None);
        assert_eq!(lookup("other", b"other pane\r").as_deref(), Some("neighbour"));
    }

    #[test]
    fn edited_codex_input_matches_a_single_timed_request_but_plain_input_still_needs_text() {
        use super::super::find_codex_record;
        use crate::pty::session::CodexSubmission;

        let dir = tempfile::tempdir().unwrap();
        let roots = [crate::agent_home_roots::RecordRoot {
            origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
        }];
        let now = crate::session_state::unix_epoch_millis();
        let started = now - 20_000;
        let entered = now - 10_000;
        let write = |id: &str, start: u64, message: &str, written: u64| {
            let header = origin_header(id, started, "codex-tui", "cli");
            let begin = serde_json::json!({"timestamp": timestamp(start), "type": "event_msg",
                "payload": {"type": "task_started"}});
            let input = serde_json::json!({"timestamp": timestamp(written), "type": "event_msg",
                "payload": {"type": "user_message", "message": message}});
            std::fs::write(dir.path().join(format!("rollout-{id}.jsonl")),
                format!("{header}\n{begin}\n{input}\n")).unwrap();
        };
        let lookup = |frame: &[u8]| find_codex_record(&roots, "/same/work", None, true, &HashSet::new(),
            Some(CodexSubmission::from_input(entered, frame)));
        write("mine", entered, "corrected", now);
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        for frame in [
            &b"corected\x1b[Dr\r"[..], b"old\x15corrected\r", b"old\x17corrected\r",
            b"corrected\x1b[H\x1b[F\r", b"corrected\x1b[C\r", b"corrected\x1b[3~\r",
            b"corrected\x0b\r", b"corrected\x1bb\r", b"\x1b[A\r", b"\x1b[B\r",
            b"corrected\x1bOD\r", b"corrected\x1b[1;3D\r", b"corrected\x1b[98;3u\r",
        ] {
            let sent = CodexSubmission::from_input(entered, frame);
            assert_eq!(lookup(frame).as_deref(), Some("mine"), "{frame:?}");
            assert_eq!(detector.launch_conversation("pty", identity(started), "/same/work",
                &HashSet::new(), Some(sent), &[]).as_deref(), Some("mine"));
        }
        let edited = b"wrong\x15right\r";
        write("mine", entered - 5_001, "corrected", entered + 5_001);
        assert_eq!(lookup(edited), None);
        write("mine", entered - 5_001, "corrected", entered + 5_000);
        assert_eq!(lookup(edited).as_deref(), Some("mine"));
        write("mine", entered, "   ", entered);
        assert_eq!(lookup(edited), None);
        write("mine", entered, "corrected", entered);
        for frame in [&b"\r"[..], b"\x1b[D\r", b"erased\x15\r", b"\x1b[A\x15\r", b"different\r",
            b"word\x1b[13;2uline\r", b"wordx\x7f\r", b"\x1b[200~x\x15y\x1b[201~\r"] {
            assert_eq!(lookup(frame), None, "{frame:?}");
        }
        write("other", entered - 5_000, "elsewhere", now);
        assert_eq!(lookup(edited), None, "two matching records");
        write("mine", entered - 5_001, "earlier", entered - 5_001);
        assert_eq!(lookup(edited).as_deref(), Some("other"));
        let header = origin_header("other", started, "codex-tui", "cli");
        let begin = serde_json::json!({"timestamp": timestamp(now), "type": "event_msg",
            "payload":{"type":"task_started","started_at":entered / 1_000}});
        let item = serde_json::json!({"timestamp":timestamp(now), "type":"event_msg",
            "payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"text":"corrected"}]}}});
        std::fs::write(dir.path().join("rollout-other.jsonl"), format!("{header}\n{begin}\n{item}\n")).unwrap();
        assert_eq!(lookup(edited).as_deref(), Some("other"), "late hook");
    }

    #[test]
    fn a_hookless_codex_can_identify_its_own_launch_beside_another_one() {
        use super::super::{find_codex_record, late_codex_search, ConversationOwnershipHistory, SuccessorWatch};
        use crate::pty::session::CodexSubmission;

        let dir = tempfile::tempdir().unwrap();
        let roots = [crate::agent_home_roots::RecordRoot {
            origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
        }];
        let now = crate::session_state::unix_epoch_millis();
        let started = now - 2_000;
        let at = |ms| std::time::UNIX_EPOCH + Duration::from_millis(ms);
        let mut owners = ConversationOwnershipHistory::default();
        owners.remember("other", "other-pane");
        let excluded = owners.exclusions("pty");
        write_started(dir.path(), "other", now, "codex-tui", "cli");
        write_started(dir.path(), "editor", now, "editor", "vscode");
        let write = |id: &str| {
            let header = origin_header(id, now, "codex-tui", "cli");
            let input = serde_json::json!({"timestamp":timestamp(now), "type":"event_msg",
                "payload":{"type":"user_message","message":"first\nline"}});
            let done = serde_json::json!({"timestamp":timestamp(now+1), "type":"event_msg",
                "payload":{"type":"task_complete","turn_id":"t"}});
            std::fs::write(dir.path().join(format!("rollout-{id}.jsonl")),
                format!("{header}\n{input}\n{done}\n")).unwrap();
        };
        write("mine");
        let multiline = CodexSubmission::from_input(now - 100, b"first\x1b[13;2uline\r");
        let edited = CodexSubmission::from_input(now - 100, b"first\x1b[13;2ulinx\x7fe\r");
        let mut watch = SuccessorWatch::default();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        let args = [std::ffi::OsString::from("codex"), "first\nline".into()];
        let mut lookup = |rival, input, submitted, argv: &[std::ffi::OsString]| {
            late_codex_search(&mut watch, at(started), at(now + 500), rival, input)
                .and_then(|(floor, sent)| find_codex_record(&roots, "/same/work", Some(floor), true, &excluded, sent))
                .or_else(|| detector.launch_conversation("pty", identity(started), "/same/work", &excluded, submitted, argv))
        };
        assert!(multiline.matches("first\nline", now));
        assert_eq!(lookup(true, None, None, &args[..1]), None, "idle neighbour");
        assert_eq!(lookup(true, None, None, &["codex".into(), "--no-alt-screen".into()]), None);
        let later = CodexSubmission::from_input(now + 1, b"first\nline\r");
        assert_eq!(lookup(true, None, Some(later), &[]), None, "record predates Enter");
        assert_eq!(lookup(true, None, None, &args).as_deref(), Some("mine"));
        assert_eq!(lookup(true, None, Some(edited), &[]).as_deref(), Some("mine"));
        assert_eq!(lookup(true, Some(edited), Some(edited), &[]).as_deref(), Some("mine"));
        let found = lookup(false, None, None, &args).unwrap();
        write("ambiguous");
        assert_eq!(lookup(true, None, None, &args), None);
        assert_eq!(lookup(true, Some(multiline), Some(multiline), &[]), None);
        let events = detector.poll("pty", identity(started), Some(&found));
        assert_eq!(replay(&events).attention.kind, AttentionKind::Done);
    }

    #[test]
    fn the_first_submission_matches_its_rollout_even_after_a_codex_in_the_same_folder_exits() {
        use super::super::{bind_record_conversation, find_codex_record, late_codex_search,
            ConversationOwnershipHistory, SuccessorWatch};
        use crate::session_state::{seat::SeatKind, seat_event::SeatEvent, seat_hub::SeatHub};

        let dir = tempfile::tempdir().unwrap();
        let roots = [crate::agent_home_roots::RecordRoot {
            origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
        }];
        let now = crate::session_state::unix_epoch_millis();
        let started = now - 60_000;
        let at = |ms| std::time::UNIX_EPOCH + Duration::from_millis(ms);
        let submitted = crate::pty::session::CodexSubmission::from_input(now - 1_000, b"which one\r");
        let write = |id: &str, message: &str, when| {
            let header = origin_header(id, now, "codex-tui", "cli");
            let event = |payload: Value| serde_json::json!({
                "timestamp": timestamp(when), "type": "event_msg", "payload": payload,
            });
            let begin = event(serde_json::json!({"type":"task_started","turn_id":"t"}));
            let input = event(serde_json::json!({"type":"user_message","message":message}));
            let end = event(serde_json::json!({"type":"task_complete","turn_id":"t","last_agent_message":"done"}));
            std::fs::write(dir.path().join(format!("rollout-{id}.jsonl")),
                format!("{header}\n{begin}\n{input}\n{end}\n")).unwrap();
        };
        let mut owners = ConversationOwnershipHistory::default();
        owners.remember("known", "other-pane");
        let excluded = owners.exclusions("pty");
        let mut watch = SuccessorWatch::default();
        let mut lookup = |time, rival, input| late_codex_search(&mut watch, at(started), at(time), rival, input)
            .and_then(|(floor, sent)| find_codex_record(&roots, "/same/work", Some(floor), true, &excluded, sent));
        write("known", "which one", now);
        write("unrelated", "other input", now);
        write("old", "which one", now - 2_000);
        assert_eq!(lookup(now, true, None), None);
        assert_eq!(lookup(now, true, Some(submitted)), None);
        write("mine", "which one", now);
        assert_eq!(lookup(now + 100, true, Some(submitted)).as_deref(), Some("mine"));
        let found = lookup(now + 500, false, Some(submitted)).unwrap();
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        let events = detector.poll("pty", identity(started), Some(&found));
        assert_eq!(replay(&events).attention.kind, AttentionKind::Done);
        let hub = SeatHub::default();
        bind_record_conversation(&hub, "pty", None, &found);
        let rows = std::fs::read_to_string(dir.path().join(format!("rollout-{found}.jsonl"))).unwrap();
        for line in rows.lines() {
            hub.send("pty", None, SeatEvent::Record(serde_json::from_str(line).unwrap()));
        }
        assert_eq!(hub.seat("pty").unwrap().kind, SeatKind::Ended);
        write("twin", "which one", now);
        assert_eq!(lookup(now + 900, false, Some(submitted)), None);
    }

    #[test]
    fn a_long_record_whose_message_waited_for_the_hooks_is_found_by_its_first_message() {
        use super::super::{find_codex_record, late_codex_search, ConversationOwnershipHistory, SuccessorWatch};

        let dir = tempfile::tempdir().unwrap();
        let roots = [crate::agent_home_roots::RecordRoot {
            origin: crate::agent_home_roots::Origin::Global, path: dir.path().to_owned(),
        }];
        let now = crate::session_state::unix_epoch_millis();
        let entered = now - 15_000;
        let started = now - 60_000;
        let at = |ms| std::time::UNIX_EPOCH + Duration::from_millis(ms);
        let submitted = crate::pty::session::CodexSubmission::from_input(entered, b"which one\r");
        let write = |id: &str, message: &str, begun: u64| {
            let row = |kind: &str, payload: Value| {
                // Codex writes the type before the contents.
                format!("{{\"timestamp\":\"{}\",\"type\":\"{kind}\",\"payload\":{payload}}}\n", timestamp(now))
            };
            let rows = [
                format!("{}\n", origin_header(id, now, "codex-tui", "cli")),
                row("event_msg", serde_json::json!({"type":"task_started","turn_id":"t","started_at":begun / 1_000})),
                row("world_state", serde_json::json!({"files":"x".repeat(1_300_000)})),
                row("response_item", serde_json::json!({"type":"message","role":"user","content":[{"type":"input_text","text":"which one"}]})),
                row("event_msg", serde_json::json!({"type":"item_completed","turn_id":"t",
                    "item":{"type":"UserMessage","content":[{"type":"text","text":message}]}})),
            ];
            std::fs::write(dir.path().join(format!("rollout-{id}.jsonl")), rows.concat()).unwrap();
        };
        let excluded = ConversationOwnershipHistory::default().exclusions("pty");
        let mut watch = SuccessorWatch::default();
        let mut lookup = || late_codex_search(&mut watch, at(started), at(now), true, Some(submitted))
            .and_then(|(floor, sent)| find_codex_record(&roots, "/same/work", Some(floor), true, &excluded, sent));
        write("other-words", "another one", entered);
        write("much-later", "which one", now);
        write("much-earlier", "which one", entered - 20_000);
        assert_eq!(lookup(), None);
        write("mine", "which one", entered);
        assert_eq!(lookup().as_deref(), Some("mine"));
        write("twin", "which one", entered + 1_000);
        assert_eq!(lookup(), None, "two of them were asked the same at once");
    }

    #[test]
    fn a_first_message_long_after_the_start_binds_the_folders_own_record() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let started = now - 2 * BIND_WINDOW_MS;
        for (name, cwd) in [("mine", "/work"), ("elsewhere", "/other")] {
            let mut header = origin_header(name, now, "codex-tui", "cli");
            header["payload"]["cwd"] = cwd.into();
            let done = serde_json::json!({"timestamp": timestamp(now), "type": "event_msg",
                "payload": {"type": "task_complete", "turn_id": "turn"}});
            std::fs::write(dir.path().join(format!("rollout-{name}.jsonl")), format!("{header}\n{done}\n")).unwrap();
        }
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        assert!(detector.poll("pty", identity(started), None).is_empty());
        assert_eq!(detector.conversation("pty"), None, "the record came too late for the start time");

        let at = |ms| std::time::UNIX_EPOCH + Duration::from_millis(ms);
        let key = super::super::transcripts::normalize_cwd_key("/work");
        let found = super::super::detection::late_codex_search(
            &mut Default::default(), at(started), at(now), false, None,
        ).and_then(|(floor, submitted)| {
            let mut found = HashSet::new();
            super::super::transcripts::visit_codex_sessions_dir(
                dir.path(), &key, Some(floor), true, &HashSet::new(), submitted, &mut found);
            assert_eq!(found.len(), 1);
            found.into_iter().next()
        });
        let events = detector.poll("pty", identity(started), found.as_deref());
        assert_eq!(detector.conversation("pty"), Some("mine"));
        assert_eq!(replay(&events).attention.kind, AttentionKind::Done);
        // The binding stays when the next tick names no conversation.
        detector.poll("pty", identity(started), None);
        assert_eq!(detector.conversation("pty"), Some("mine"));
    }

    #[test]
    fn records_as_codex_0_177_writes_them_are_followed_without_a_gap() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let id = "11111111-2222-4333-8444-555555555555";
        let path = dir.path().join(format!("rollout-2026-12-23T13-20-49-{id}.jsonl"));
        let numbered = |ordinal: u64, kind: &str, payload: Value| serde_json::json!({
            "timestamp": timestamp(now + ordinal), "ordinal": ordinal, "type": kind, "payload": payload
        });
        let mut tools = numbered(2, "response_item", serde_json::json!({"type": "additional_tools", "tools": []}));
        tools["metadata"] = serde_json::json!({"turn_id": "turn-1"});
        let mut lines = vec![
            numbered(0, "session_meta", serde_json::json!({"id": id, "cwd": "/work", "originator": "codex-tui"})),
            numbered(1, "event_msg", serde_json::json!({"type": "task_started", "turn_id": "turn-1"})),
            tools,
            numbered(3, "token_usage_record", serde_json::json!({})),
        ];
        let write = |lines: &[Value]| {
            let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
            std::fs::write(&path, text).unwrap();
        };
        write(&lines);
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let working = detector.poll("pty", identity(now), Some(id));
        assert_eq!(detector.bindings["pty"].rollout_id, id);
        let view = replay(&working);
        assert_eq!((view.activity, view.health), (Activity::RunningSilent, Health::Fresh));

        lines.push(numbered(4, "event_msg", serde_json::json!({"type": "task_complete", "turn_id": "turn-1"})));
        write(&lines);
        assert_eq!(replay(&detector.poll("pty", identity(now), Some(id))).attention.kind, AttentionKind::Done);
    }

    #[test]
    fn a_named_search_reads_the_attributes_of_that_file_only() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        for n in 0..40 {
            write_rollout(&dir.path().join(format!("rollout-old-{n}.jsonl")), &format!("old-{n}"), now, &[]);
        }
        write_rollout(&dir.path().join("rollout-wanted.jsonl"), "wanted", now, &[]);
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        ATTRIBUTE_READS.set(0);
        detector.poll("pty", identity(now), Some("wanted"));
        assert_eq!(detector.bindings["pty"].rollout_id, "wanted");
        assert_eq!(ATTRIBUTE_READS.get(), 1);
    }

    #[test]
    fn a_slow_search_that_found_nothing_waits_but_a_new_name_does_not() {
        assert_eq!(search_pause(Duration::from_millis(5)), Duration::ZERO);
        assert_eq!(search_pause(Duration::from_millis(500)), Duration::from_secs(10));
        assert_eq!(search_pause(Duration::from_secs(20)), MAX_SEARCH_PAUSE);

        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        for id in ["first", "second"] {
            write_rollout(&dir.path().join(format!("rollout-{id}.jsonl")), id, now, &[]);
        }
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_path_buf());
        let later = Instant::now() + MAX_SEARCH_PAUSE;
        detector.missed.insert("pty".into(), (identity(now), Some("first".into()), later));
        detector.poll("pty", identity(now), Some("first"));
        assert!(detector.bindings.is_empty());
        detector.poll("pty", identity(now), Some("second"));
        assert_eq!(detector.bindings["pty"].rollout_id, "second");
        assert!(detector.missed.is_empty());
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

    #[cfg(target_os = "macos")]
    #[test]
    fn fg_can_read_an_older_live_job_in_the_same_pty() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let a = identity(now - 60_000);
        let b = CodexProcessIdentity { pid: 43, ..identity(now) };
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        for (id, job) in [("first", a), ("second", b)] {
            write_rollout(&dir.path().join(format!("rollout-{id}.jsonl")), id, job.started_at, &[]);
        }
        detector.poll("pty", b, Some("second"));
        assert_eq!(detector.conversation("pty"), Some("second"));
        detector.poll("pty", a, Some("first"));
        detector.poll("pty", a, Some("first"));
        assert_eq!(detector.conversation("pty"), None);
        let observed = super::super::codex_owners::Ownership::default();
        detector.poll_observed("pty", a, Some("first"), Some(&observed));
        assert_eq!(detector.conversation("pty"), Some("first"));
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
    fn a_new_conversation_in_the_same_process_is_the_only_one_read() {
        let dir = tempfile::tempdir().unwrap();
        let now = crate::session_state::unix_epoch_millis();
        let started = |turn: &str, at: u64| {
            serde_json::json!({"timestamp": timestamp(at), "type": "event_msg",
                "payload": {"type": "task_started", "turn_id": turn}})
        };
        let first = dir.path().join("rollout-first.jsonl");
        write_rollout(&first, "first", now, &[started("turn-1", now + 1)]);
        let mut detector = CodexRolloutDetector::with_sessions_root(dir.path().to_owned());
        assert!(!detector.poll("pty", identity(now), Some("first")).is_empty());

        write_rollout(&dir.path().join("rollout-second.jsonl"), "second", now + 2,
            &[started("turn-2", now + 3)]);
        let read = detector.poll("pty", identity(now), Some("second"));
        assert_eq!(detector.bindings["pty"].rollout_id, "second");
        assert!(!read.is_empty() && read.iter().all(|item| item.observed_at == now + 3));
        // A shown conversation is found whether or not it is the bound one.
        assert_eq!(detector.rollout_path("pty", "first"), Some(first));
        assert_eq!(detector.rollout_path("pty", "absent"), None);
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

/// Declining an approval: a hook raises the request, but Codex only records
/// `turn_aborted`. The real hook worker and rollout reader share one store here.
#[cfg(test)]
mod declined_approval_tests {
    use super::*;
    use crate::agent_state::{HookService, Provider};
    use crate::session_state::{
        derive_ui_state, derive_ui_state_at, unix_epoch_millis, Health, Lifecycle, OutputOrigin,
        SessionStateStore, SessionView, UiSessionState, QUIET_AFTER_MS,
    };
    use serde_json::json;
    use std::io::Write;

    const PTY: &str = "pty-1";
    const EPOCH: u64 = 7;
    const ROOT: &str = "aaaaaaaa-0000-7000-8000-000000000001";
    const CHILD: &str = "aaaaaaaa-0000-7000-8000-000000000002";
    const NEXT: &str = "aaaaaaaa-0000-7000-8000-000000000003";

    struct Tab {
        detector: CodexRolloutDetector,
        dir: tempfile::TempDir,
        started_at: u64,
        store: SessionStateStore,
        hooks: HookService,
        cap: String,
        hook_count: u64,
        /// The conversation the hooks report.
        conversation: &'static str,
    }

    impl Tab {
        async fn open(provider: Provider) -> Self {
            Self::open_over(provider, tempfile::tempdir().unwrap()).await
        }

        async fn open_over(provider: Provider, dir: tempfile::TempDir) -> Self {
            let started_at = unix_epoch_millis() - 1_000;
            let store = SessionStateStore::new();
            store.ingest(
                PTY,
                Evidence::socket_lifecycle(started_at, EPOCH, Lifecycle::Alive),
            );
            let hooks = HookService::for_state_test(None, Some(store.clone()));
            let grant = hooks
                .issue_capability(PTY.to_string(), provider, None)
                .await
                .unwrap();
            Self {
                detector: CodexRolloutDetector::with_sessions_root(dir.path().to_owned()),
                dir,
                started_at,
                store,
                hooks,
                cap: grant.hook_cap,
                hook_count: 0,
                conversation: ROOT,
            }
        }

        fn view(&self) -> SessionView {
            self.store.current_view(PTY).unwrap()
        }

        async fn hook(&mut self, event: &str, turn: &str, child: Option<&str>) -> SessionView {
            self.hook_count += 1;
            let mut body = json!({
                "event_kind": event,
                "provider_session_id": self.conversation,
                "provider_turn_id": turn,
                "source_event_id": format!("event-{}", self.hook_count),
                "sender_pid": 1,
            });
            if let Some(child) = child {
                body["agent_id"] = json!(child);
            }
            // Hooks are stamped with the wall clock. Keep them apart from the
            // events that the tests place one millisecond after a request.
            std::thread::sleep(std::time::Duration::from_millis(5));
            let reply = self
                .hooks
                .handle_hook(
                    self.hook_count,
                    self.cap.clone(),
                    "hook.observe".to_string(),
                    body,
                )
                .await;
            assert!(reply.ok, "{:?}", reply.reason);
            self.view()
        }

        async fn ask(&mut self, turn: &str, child: Option<&str>) -> SessionView {
            let asked = self.hook("attention_required", turn, child).await;
            assert_eq!(asked.attention.kind, AttentionKind::Input);
            assert_eq!(derive_ui_state(&asked), UiSessionState::Waiting);
            asked
        }

        fn path(&self, conversation: &str) -> PathBuf {
            self.dir
                .path()
                .join(format!("rollout-{conversation}.jsonl"))
        }

        fn append(&self, conversation: &str, text: &str) {
            let path = self.path(conversation);
            let header = if path.exists() {
                String::new()
            } else {
                line(
                    self.started_at,
                    "session_meta",
                    json!({"id": conversation, "cwd": "/work"}),
                )
            };
            let mut file = File::options()
                .create(true)
                .append(true)
                .open(path)
                .unwrap();
            file.write_all(format!("{header}{text}").as_bytes())
                .unwrap();
        }

        fn record(&self, conversation: &str, at: u64, payload: Value) {
            self.append(conversation, &line(at, "event_msg", payload));
        }

        fn poll(&mut self, conversation: Option<&str>) -> SessionView {
            let identity = CodexProcessIdentity {
                pid: 42,
                started_at: self.started_at,
                session_epoch: EPOCH,
            };
            for evidence in self.detector.poll(PTY, identity, conversation) {
                self.store.ingest(PTY, evidence);
            }
            self.view()
        }
    }

    fn line(at: u64, kind: &str, payload: Value) -> String {
        let timestamp = Utc
            .timestamp_millis_opt(i64::try_from(at).unwrap())
            .single()
            .unwrap()
            .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
        format!(
            "{}\n",
            json!({"timestamp": timestamp, "type": kind, "payload": payload})
        )
    }

    fn aborted(turn: &str) -> Value {
        json!({"type": "turn_aborted", "turn_id": turn, "reason": "interrupted"})
    }

    /// The lists show a request only while the session is also healthy.
    fn assert_still_asking(view: &SessionView, asked: &SessionView) {
        assert_eq!(view.attention, asked.attention);
        assert_eq!(derive_ui_state(view), UiSessionState::Waiting);
        assert_eq!(view.health, Health::Fresh);
    }

    #[tokio::test]
    async fn declining_an_approval_ends_the_request_and_returns_to_idle() {
        let mut tab = Tab::open(Provider::Codex).await;
        let working = tab.hook("turn_active", "turn-1", None).await;
        tab.record(
            ROOT,
            working.attention.observed_at,
            json!({"type": "task_started", "turn_id": "turn-1"}),
        );
        assert_eq!(
            derive_ui_state(&tab.poll(Some(ROOT))),
            UiSessionState::Working
        );
        let asked = tab.ask("turn-1", None).await;
        let aborted_at = asked.attention.observed_at + 1;
        tab.record(ROOT, aborted_at, aborted("turn-1"));

        let ended = tab.poll(Some(ROOT));
        assert_eq!(ended.attention.kind, AttentionKind::None);
        assert_eq!(ended.attention.attention_id, None);
        assert!(ended.attention.sources.is_empty());
        assert_eq!(ended.hook_turn_active_at, None);
        assert_eq!(ended.health, Health::Fresh);
        assert_eq!(derive_ui_state(&ended), UiSessionState::Idle);

        // Codex redraws its prompt after the abort. That is not a new request.
        let redrawn = tab.store.ingest(
            PTY,
            Evidence::last_output(aborted_at + 200, EPOCH, OutputOrigin::Pty),
        );
        assert_eq!(redrawn.attention.kind, AttentionKind::None);
        assert_eq!(
            derive_ui_state_at(&redrawn, redrawn.last_output_at + QUIET_AFTER_MS),
            UiSessionState::Idle
        );
    }

    #[tokio::test]
    async fn declining_an_approval_after_a_new_conversation_ends_the_request() {
        let mut tab = Tab::open(Provider::Codex).await;
        let working = tab.hook("turn_active", "turn-1", None).await;
        tab.record(
            ROOT,
            working.attention.observed_at,
            json!({"type": "task_started", "turn_id": "turn-1"}),
        );
        tab.poll(Some(ROOT));

        // /new: the same process, and the hook names another conversation.
        tab.conversation = NEXT;
        let working = tab.hook("turn_active", "turn-2", None).await;
        tab.record(
            NEXT,
            working.attention.observed_at,
            json!({"type": "task_started", "turn_id": "turn-2"}),
        );
        tab.poll(Some(NEXT));
        let asked = tab.ask("turn-2", None).await;
        tab.record(NEXT, asked.attention.observed_at + 1, aborted("turn-2"));
        let view = tab.poll(Some(NEXT));
        assert_eq!(view.attention.kind, AttentionKind::None);
        assert_eq!(derive_ui_state(&view), UiSessionState::Idle);
    }

    #[tokio::test]
    async fn a_first_message_long_after_launch_still_leads_to_its_abort() {
        let mut tab = Tab::open(Provider::Codex).await;
        // Codex creates the file at the first message, not at the launch.
        tab.started_at -= 2 * BIND_WINDOW_MS;
        let working = tab.hook("turn_active", "turn-1", None).await;
        tab.record(
            ROOT,
            working.attention.observed_at,
            json!({"type": "task_started", "turn_id": "turn-1"}),
        );
        tab.poll(None);
        assert!(tab.detector.bindings.is_empty(), "outside the start window");
        // The monitor passes the conversation that the verified hook reported.
        tab.poll(Some(ROOT));
        assert_eq!(tab.detector.bindings[PTY].rollout_id, ROOT);
        let asked = tab.ask("turn-1", None).await;
        tab.record(ROOT, asked.attention.observed_at + 1, aborted("turn-1"));
        let ended = tab.poll(Some(ROOT));
        assert_eq!(ended.attention.kind, AttentionKind::None);
        assert_eq!(derive_ui_state(&ended), UiSessionState::Idle);
    }

    #[tokio::test]
    async fn an_aborted_turn_keeps_a_newer_approval_in_either_arrival_order() {
        for abort_read_first in [true, false] {
            let mut tab = Tab::open(Provider::Codex).await;
            let first = tab.ask("turn-1", None).await;
            tab.record(ROOT, first.attention.observed_at + 1, aborted("turn-1"));
            if abort_read_first {
                let ended = tab.poll(Some(ROOT));
                assert_eq!(ended.attention.kind, AttentionKind::None);
            }
            let second = tab.ask("turn-2", None).await;
            assert_still_asking(&tab.poll(Some(ROOT)), &second);
            // Not even a clock step lets one turn's abort answer for another.
            tab.record(
                ROOT,
                second.attention.observed_at + 60_000,
                aborted("turn-1"),
            );
            assert_still_asking(&tab.poll(Some(ROOT)), &second);
        }
    }

    #[tokio::test]
    async fn an_abort_no_newer_than_the_request_keeps_it() {
        let mut tab = Tab::open(Provider::Codex).await;
        let asked = tab.ask("turn-1", None).await;
        for earlier in [1, 0] {
            tab.record(
                ROOT,
                asked.attention.observed_at - earlier,
                aborted("turn-1"),
            );
            assert_still_asking(&tab.poll(Some(ROOT)), &asked);
        }
    }

    #[tokio::test]
    async fn a_child_conversations_abort_keeps_the_parents_request() {
        let mut tab = Tab::open(Provider::Codex).await;
        let asked = tab.ask("turn-1", None).await;
        for turn in ["child-turn", "turn-1"] {
            tab.record(CHILD, asked.attention.observed_at + 1, aborted(turn));
            assert_still_asking(&tab.poll(Some(CHILD)), &asked);
        }
    }

    #[tokio::test]
    async fn a_parents_abort_keeps_a_childs_request() {
        // Codex reports the parent's conversation in a child's hook.
        for turn in ["child-turn", "turn-1"] {
            let mut tab = Tab::open(Provider::Codex).await;
            tab.ask("turn-1", None).await;
            let asked = tab.ask(turn, Some("child-1")).await;
            tab.record(ROOT, asked.attention.observed_at + 1, aborted("turn-1"));
            assert_still_asking(&tab.poll(Some(ROOT)), &asked);
        }
    }

    #[tokio::test]
    async fn rereading_old_aborts_after_a_rebind_or_restart_keeps_the_new_request() {
        let mut tab = Tab::open(Provider::Codex).await;
        let first = tab.ask("turn-1", None).await;
        tab.record(ROOT, first.attention.observed_at + 1, aborted("turn-1"));
        assert_eq!(tab.poll(Some(ROOT)).attention.kind, AttentionKind::None);

        let second = tab.ask("turn-2", None).await;
        tab.detector.remove(PTY);
        assert_still_asking(&tab.poll(Some(ROOT)), &second);
        assert_eq!(tab.detector.bindings[PTY].rollout_id, ROOT);

        let mut restarted = Tab::open_over(Provider::Codex, tab.dir).await;
        let third = restarted.ask("turn-3", None).await;
        assert_still_asking(&restarted.poll(Some(ROOT)), &third);
        assert_eq!(restarted.detector.bindings[PTY].rollout_id, ROOT);
    }

    #[tokio::test]
    async fn records_that_cannot_be_read_keep_the_request() {
        let mut tab = Tab::open(Provider::Codex).await;
        let asked = tab.ask("turn-1", None).await;
        let late = asked.attention.observed_at + 1;
        let unnamed = json!({"type": "turn_aborted", "reason": "interrupted"});
        let unknown = json!({"type": "turn_aborted_v2", "turn_id": "turn-1"});
        for text in [
            "{broken\n".to_string(),
            line(late, "event_msg", unnamed),
            line(late, "event_msg", unknown),
            line(late, "event_msg", aborted("turn-1")).replacen('{', "{\"extra\":1,", 1),
        ] {
            tab.append(ROOT, &text);
            let view = tab.poll(Some(ROOT));
            assert_eq!(view.attention, asked.attention, "{text}");
            assert_eq!(derive_ui_state(&view), UiSessionState::Waiting, "{text}");
        }
        std::fs::write(tab.path(ROOT), "").unwrap();
        assert_eq!(tab.poll(Some(ROOT)).attention, asked.attention);
        assert_eq!(tab.detector.bindings[PTY].offset, 0, "truncation was seen");
        std::fs::remove_file(tab.path(ROOT)).unwrap();
        assert_eq!(tab.poll(Some(ROOT)).attention, asked.attention);
    }

    #[tokio::test]
    async fn approving_and_completing_a_turn_is_unchanged() {
        let mut tab = Tab::open(Provider::Codex).await;
        let asked = tab.ask("turn-1", None).await;
        let at = asked.attention.observed_at;
        let output = json!({"type": "custom_tool_call_output", "call_id": "call-1"});
        tab.append(ROOT, &line(at + 1, "response_item", output));
        assert_eq!(tab.poll(Some(ROOT)).attention, asked.attention);

        let complete = json!({"type": "task_complete", "turn_id": "turn-1"});
        tab.record(ROOT, at + 2, complete);
        let recorded = tab.poll(Some(ROOT));
        assert_eq!(recorded.attention.kind, AttentionKind::Done);
        assert_eq!(derive_ui_state(&recorded), UiSessionState::Done);
        let done = tab.hook("turn_ended", "turn-1", None).await;
        assert_eq!(done.attention.kind, AttentionKind::Done);
        assert_eq!(
            done.attention.sources,
            vec![EvidenceSource::Hook, EvidenceSource::CodexRollout]
        );
    }

    #[tokio::test]
    async fn a_stray_abort_keeps_a_completed_turn() {
        // The request and the completion of one turn share their attention ID.
        let mut tab = Tab::open(Provider::Codex).await;
        let asked = tab.ask("turn-1", None).await;
        let done = tab.hook("turn_ended", "turn-1", None).await;
        assert_eq!(done.attention.attention_id, asked.attention.attention_id);
        tab.record(ROOT, done.attention.observed_at + 1, aborted("turn-1"));
        let view = tab.poll(Some(ROOT));
        assert_eq!(view.attention, done.attention);
        assert_eq!(derive_ui_state(&view), UiSessionState::Done);
    }

    #[tokio::test]
    async fn other_agents_requests_are_never_ended_by_a_codex_abort() {
        for provider in [Provider::Claude, Provider::Grok] {
            let mut tab = Tab::open(provider).await;
            let asked = tab.ask("turn-1", None).await;
            tab.record(ROOT, asked.attention.observed_at + 1, aborted("turn-1"));
            let view = tab.poll(Some(ROOT));
            assert_eq!(view.attention, asked.attention, "{provider:?}");
        }
    }

    #[tokio::test]
    async fn interrupting_a_reply_without_a_request_is_idle_too() {
        let mut tab = Tab::open(Provider::Codex).await;
        let working = tab.hook("turn_active", "turn-1", None).await;
        assert!(working.hook_turn_active_at.is_some());
        tab.record(ROOT, working.attention.observed_at + 1, aborted("turn-1"));
        let view = tab.poll(Some(ROOT));
        assert_eq!(view.attention.kind, AttentionKind::None);
        assert_eq!(view.hook_turn_active_at, None);
        assert_eq!(view.health, Health::Fresh);
        assert_eq!(derive_ui_state(&view), UiSessionState::Idle);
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
            let found=find_unique_rollout(&[f.root.path],identity,Some(ID), &mut HeaderCache::default(), |_, _| true);assert_eq!(found.unwrap().1.id,ID,"{mode:?}");
        }
    }
}
