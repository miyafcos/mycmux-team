//! A live tail keeps advancing even when indexing is paused. Remember byte
//! ranges here, not transcript bodies. Only a successful history transaction
//! can move the front of a range. Replaying a stale checkpoint is idempotent.
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

use super::model::{HistoryError, IngestInput, IngestStats, JournalEvent};
use super::store::{file_identity, valid_input};
use crate::livebrief::{AgentAdapter, ByteRange, HistoryState};
use sha2::{Digest, Sha256};
use crate::util::{atomic_write::AtomicWrite, disk_space};

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryHold {
    reason: &'static str,
    sources: usize,
    first_pending_at: i64,
    #[serde(flatten)]
    volume: disk_space::Volume,
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    path: PathBuf,
    logical: String,
    session: String,
    kind: String,
    pty: String,
    repo: Option<String>,
    cwd: Option<String>,
    branch: Option<String>,
    identity: Option<(u64, u64)>,
    first_hash: Option<String>,
    // The seed can precede the first event (e.g. a context-only row or
    // a repeated native ID suppressed by the live adapter).
    #[serde(default)]
    emit_from: u64,
    #[serde(default)]
    last_raw: Option<[u8; 32]>,
    // Only pre-upgrade checkpoints name the last semantic event.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_hash: Option<String>,
    #[serde(default)]
    context: HistoryState,
    #[serde(default)]
    retry: Retry,
    #[serde(default)]
    low: bool,
    first_pending_at: i64,
    next: u64,
    end: u64,
    revision: u64,
}

#[derive(Default, Serialize, Deserialize)]
struct Retry {
    not_before: i64,
    delay: i64,
    missing_since: Option<i64>,
    consecutive: u32,
}

impl Retry {
    fn failed(&mut self, now: i64, missing: bool) -> bool {
        self.delay = (self.delay.saturating_mul(2)).clamp(60, 900);
        self.not_before = now.saturating_add(self.delay);
        if !missing {
            self.missing_since = None;
            self.consecutive = 0;
            return false;
        }
        self.consecutive = self.consecutive.saturating_add(1);
        let since = *self.missing_since.get_or_insert(now);
        self.consecutive >= 3 && now.saturating_sub(since) >= 600
    }
}

fn now_seconds() -> i64 {
    #[cfg(test)]
    if let Some(now) = NOW.get() { return now; }
    chrono::Utc::now().timestamp()
}

impl Cursor {
    fn matches(&self, input: &IngestInput<'_>) -> bool {
        self.path == input.source_log && self.logical == input.logical_session_id
    }

    fn input<'a>(&'a self, events: &'a [JournalEvent]) -> IngestInput<'a> {
        IngestInput {
            logical_session_id: &self.logical,
            agent_session_id: &self.session,
            agent_kind: &self.kind,
            pty_session_id: &self.pty,
            repo_id: self.repo.as_deref(),
            cwd: self.cwd.as_deref(),
            branch: self.branch.as_deref(),
            source_log: &self.path,
            events,
        }
    }

    // Only a missing file or a proven replacement can expire a cursor.
    // In particular, access errors and decoder/DB failures are retryable.
    fn original_missing(&self) -> bool {
        if !crate::agent_home_roots::record_path_allowed(&self.path) { return false; }
        match file_identity(&self.path) {
            Ok(id) => self.identity.is_some_and(|saved| saved != id),
            Err(error) => error.kind() == std::io::ErrorKind::NotFound,
        }
    }

    fn read_batch(&self) -> Option<(Vec<JournalEvent>, u64, u64, HistoryState)> {
        if !crate::agent_home_roots::record_path_allowed(&self.path)
            || self.path.extension()? != "jsonl"
        {
            return None;
        }
        let mut file = crate::transcript_io::TranscriptFile::open("history", &self.path).ok()?;
        if file.metadata().ok()?.len() < self.end {
            return None;
        }
        file.seek(SeekFrom::Start(self.next)).ok()?;
        let mut reader = BufReader::new(file.take(self.end.checked_sub(self.next)?));
        let mut adapter = AgentAdapter::new(&self.kind).ok()?;
        if self.next > 0 {
            adapter.mark_truncated_history();
        }
        adapter.restore_history_state(&self.context);
        let mut events = Vec::new();
        let mut revision = self.revision;
        let mut pos = self.next;
        let mut line = Vec::new();
        // Match livebrief's whole-line bound, including records producing
        // several events at the same offset. Yield between bounded batches.
        const MAX_LINE: u64 = 1024 * 1024;
        while pos < self.end && pos - self.next < 4 * MAX_LINE && events.len() < 2048 {
            line.clear();
            let mut size = (&mut reader)
                .take(MAX_LINE + 2)
                .read_until(b'\n', &mut line)
                .ok()? as u64;
            if line.last() != Some(&b'\n') {
                if size != MAX_LINE + 2 {
                    return None;
                }
                size += reader.skip_until(b'\n').ok()? as u64;
                pos += size;
                continue;
            }
            let range = ByteRange {
                start: pos,
                end: pos + size,
            };
            pos += size;
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            if pos == self.end && self.last_raw.is_some_and(|expected| {
                let actual: [u8; 32] = Sha256::digest(&line).into();
                actual != expected
            }) {
                return None;
            }
            if line.is_empty() || line.len() > MAX_LINE as usize {
                continue;
            }
            let Ok(raw) = std::str::from_utf8(&line) else {
                continue;
            };
            revision = revision.saturating_add(1);
            #[cfg(test)]
            let restore = (FAIL_AT.get() == Some(range.start)).then(|| adapter.interrupt_native_lookup());
            let decoded = adapter.decode_for_refresh(raw, range, revision);
            #[cfg(test)]
            if let Some(restore) = restore { restore(); }
            // Malformed JSON is skippable. An undecided ID aborts the whole
            // batch so neither the events nor their cursor are committed.
            let Some(decoded) = decoded.ok()? else { continue };
            if range.start < self.emit_from {
                continue;
            }
            events.extend(decoded.into_iter().map(|event| {
                let mut entry = JournalEvent::from_raw_line(event, raw);
                entry.replay = true;
                entry
            }));
        }
        // A provider may truncate and rewrite the same file in place.
        // Don't move the watermark across a changed or undecodable boundary.
        if (pos > self.emit_from && self.first_hash.as_ref()
            .is_some_and(|hash| events.first().map(|e| &e.source_hash) != Some(hash)))
            || (pos == self.end && self.last_hash.as_ref()
                .is_some_and(|hash| events.last().map(|e| &e.source_hash) != Some(hash)))
        {
            return None;
        }
        Some((events, pos, revision, adapter.history_state()))
    }
}

#[derive(Default)]
struct State {
    loaded: bool,
    dirty: bool,
    paused: bool,
    cursors: Vec<Cursor>,
}

impl State {
    fn remember(&mut self, input: &IngestInput<'_>) {
        let first = &input.events[0].envelope;
        let last = input.events.last().unwrap();
        let end = last.envelope.source_byte_end;
        if let Some(cursor) = self.cursors.iter_mut().find(|c| c.matches(input)) {
            if end > cursor.end {
                cursor.end = end;
                cursor.last_raw = Some(last.raw_hash);
                cursor.last_hash = None;
                self.dirty = true;
            }
            return;
        }
        let (next, revision, context) = input.events[0].seed.as_deref().cloned().unwrap_or_else(|| {
            (first.source_byte_start, first.source_revision.saturating_sub(1), HistoryState::default())
        });
        self.cursors.push(Cursor {
            path: input.source_log.to_owned(),
            logical: input.logical_session_id.into(),
            session: input.agent_session_id.into(),
            kind: input.agent_kind.into(),
            pty: input.pty_session_id.into(),
            repo: input.repo_id.map(str::to_owned),
            cwd: input.cwd.map(str::to_owned),
            branch: input.branch.map(str::to_owned),
            identity: file_identity(input.source_log).ok(),
            first_hash: Some(input.events[0].source_hash.clone()),
            emit_from: first.source_byte_start,
            last_raw: Some(last.raw_hash),
            last_hash: None,
            context,
            retry: Retry::default(),
            low: self.paused,
            first_pending_at: first.occurred_at,
            next,
            end,
            revision,
        });
        self.dirty = true;
    }

    fn load(&mut self, path: &Path) -> Result<(), HistoryError> {
        if self.loaded {
            return Ok(());
        }
        let loaded = match std::fs::read(path) {
            Ok(data) => serde_json::from_slice::<Vec<Cursor>>(&data).ok(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Some(Vec::new()),
            Err(_) => None,
        };
        if let Some(cursors) = loaded {
            self.paused = cursors.iter().any(|c| c.low);
            self.cursors = cursors;
        } else {
            // Never replace unreadable evidence with a fresh checkpoint.
            let mut name = path.as_os_str().to_os_string();
            name.push(format!(".unreadable-{}", chrono::Utc::now().format("%Y%m%dT%H%M%S%fZ")));
            if Path::new(&name).exists() {
                return Err(HistoryError::Runtime("history checkpoint backup exists".into()));
            }
            std::fs::rename(path, name).map_err(|e| HistoryError::Runtime(e.to_string()))?;
            crate::diag_warn!("history", "Preserved unreadable history offsets; starting with an empty queue");
        }
        self.loaded = true;
        Ok(())
    }

    fn save(&mut self, path: &Path) -> Result<(), HistoryError> {
        if !self.dirty {
            return Ok(());
        }
        let data = serde_json::to_vec(&self.cursors)
            .map_err(|e| HistoryError::Serialization(e.to_string()))?;
        AtomicWrite::new("history offsets", "Failed to save history offsets")
            .create_parents()
            .write_bytes(path, &data)
            .map_err(HistoryError::Runtime)?;
        self.dirty = false;
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Pending {
    state: Mutex<State>,
    pub status: Mutex<Option<HistoryHold>>,
}

impl Pending {
    pub fn ingest(
        &self,
        path: &Path,
        inputs: &[IngestInput<'_>],
        commit: impl Fn(&[IngestInput<'_>]) -> Result<IngestStats, HistoryError>,
    ) -> Result<IngestStats, HistoryError> {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let checkpoint = path.with_extension("pending.json");
        state.load(&checkpoint)?;
        if inputs.is_empty() && state.cursors.is_empty() {
            state.save(&checkpoint)?;
            return Ok(IngestStats::default());
        }
        let bytes = disk_space::available(path);
        let hold = disk_space::hold(
            bytes,
            state.paused,
            disk_space::FLOOR,
            disk_space::RESUME,
        );
        let low = hold == Some(disk_space::Reason::Low);
        if low != state.paused {
            state.paused = low;
            for cursor in &mut state.cursors { cursor.low = low; }
            state.dirty |= !state.cursors.is_empty();
        }
        if hold.is_none() && state.cursors.is_empty() {
            return commit(inputs);
        }
        let mut reason = match hold {
            Some(disk_space::Reason::Low) => "low",
            Some(disk_space::Reason::Unknown) => "unknown",
            None => "recovering",
        };
        let mut stats = IngestStats::default();
        if hold.is_none() {
            let now = now_seconds();
            // A cursor in backoff must not delay other conversations.
            if let Some(index) = state.cursors.iter().position(|c| c.retry.not_before <= now) {
                let mut cursor = state.cursors.remove(index);
                let missing = cursor.original_missing();
                let replay = if missing { None } else { cursor.read_batch() }.and_then(|(events, next, revision, context)| {
                    let delta = commit(&[cursor.input(&events)]).ok()?;
                    if delta.source_errors != 0 { return None; }
                    stats += delta;
                    Some((next, revision, context))
                });
                let mut expired = false;
                if let Some((next, revision, context)) = replay {
                    cursor.next = next;
                    if next > cursor.emit_from { cursor.first_hash = None; }
                    cursor.revision = revision;
                    cursor.context = context;
                    cursor.retry = Retry::default();
                } else {
                    reason = "unavailable";
                    stats.source_errors += 1;
                    expired = cursor.retry.failed(now, missing);
                    if expired {
                        crate::diag_warn!("history", "Expired pending history range {}..{} after repeated missing or replaced source", cursor.next, cursor.end);
                    }
                }
                state.dirty = true;
                if !expired && cursor.next < cursor.end {
                    state.cursors.push(cursor);
                }
            } else {
                reason = "unavailable";
            }
        }
        let mut current = Vec::new();
        for input in inputs.iter().filter(|input| valid_input(input)) {
            if hold.is_some() || state.cursors.iter().any(|c| c.matches(input)) {
                state.remember(input);
            } else {
                current.push(IngestInput { ..*input });
            }
        }
        *self.status.lock().unwrap_or_else(|e| e.into_inner()) = state
            .cursors
            .iter()
            .map(|c| c.first_pending_at)
            .min()
            .map(|first_pending_at| HistoryHold {
                reason,
                sources: state.cursors.len(),
                first_pending_at,
                volume: disk_space::volume(path, bytes),
            });
        // Failed checkpoint I/O leaves this process's range in memory for
        // another attempt. It must not block unrelated, live sources.
        let saved = state.save(&checkpoint);
        if !current.is_empty() {
            stats += commit(&current)?;
        }
        saved?;
        Ok(stats)
    }
}

#[cfg(test)]
thread_local! {
    pub(super) static NOW: std::cell::Cell<Option<i64>> = const { std::cell::Cell::new(None) };
    pub(super) static FAIL_AT: std::cell::Cell<Option<u64>> = const { std::cell::Cell::new(None) };
}
