mod records;
pub(crate) mod usage;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::session_state::{seat::SeatKind, seat_hub::seat_hub, seat_inputs::seat_inputs, unix_epoch_millis};
use crate::util::atomic_write::AtomicWrite;
use records::Record;
use serde::{Deserialize, Serialize};

const THREE_HOURS_MS: i64 = 3 * 60 * 60 * 1_000;
const RUNNING: &str = "もう動いています";
const CHANGED: &str = "会話が替わりました。タブを開いて確かめてください";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Continued,
    NotDelivered,
    Uncertain,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct Mark {
    state: String,
    at: Option<i64>,
    sent_at: Option<i64>,
    outcome: Option<Outcome>,
}

impl Mark {
    fn shown(record: &Record) -> Self {
        Self { state: record.state.into(), at: record.at, sent_at: None, outcome: None }
    }

    fn has_later_request(&self, record: &Record) -> bool {
        // Only an accepted prompt, not subsequent assistant output, starts a new turn.
        self.sent_at.is_some() && (record.deliveries == 1 || (record.later_request && record.at > self.sent_at))
    }

    fn reconcile(&self, record: &Record, started: i64) -> Self {
        let Some(sent_at) = self.sent_at else { return Self::shown(record) };
        if sent_at < started && (self.outcome == Some(Outcome::NotDelivered) || self.has_later_request(record)) {
            // The resumed turn can itself have been interrupted by this restart.
            return Self::shown(record);
        }
        let mut mark = self.clone();
        if record.deliveries > 1 {
            mark.outcome = Some(Outcome::Uncertain);
        } else if mark.outcome == Some(Outcome::Uncertain) && record.deliveries == 1 {
            mark.outcome = Some(Outcome::Continued);
        }
        mark
    }

    fn locked(&self) -> bool {
        matches!(self.outcome, Some(Outcome::Uncertain | Outcome::Continued))
    }
}

fn include(record: &Record, newest: Option<i64>, before: Option<&Mark>) -> bool {
    if record.state == "exited" {
        return false;
    }
    let retained = before.is_some_and(|m| {
        if m.outcome == Some(Outcome::Continued) || m.has_later_request(record) {
            return false;
        }
        m.outcome == Some(Outcome::Uncertain)
            || (matches!(m.state.as_str(), "midway" | "background" | "question")
                && matches!(record.state, "midway" | "background" | "question"))
    });
    retained || !newest.zip(record.at).is_some_and(|(end, at)| end.saturating_sub(at) >= THREE_HOURS_MS)
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Target {
    session_id: String,
    agent_session_id: String,
    kind: String,
    account_id: Option<String>,
}

impl Target {
    fn inspect(&self, last_seen: Option<i64>, since: Option<i64>, limit: bool) -> Record {
        records::inspect(&self.kind, self.account_id.as_deref(), &self.agent_session_id, last_seen, since, limit)
    }
}

#[derive(Deserialize)]
struct Seen {
    last_seen: i64,
    #[serde(default)]
    has_record: Option<bool>,
}

#[derive(Default, Deserialize)]
struct Previous {
    processes: HashMap<String, Seen>,
}

struct Book {
    path: PathBuf,
    started: i64,
    previous: Previous,
    recovering: bool,
    marks: HashMap<String, Mark>,
    // A webview reload must keep the original decision and discard its in-flight reservation.
    cache: HashMap<String, (Target, Record)>,
    active: HashMap<String, i64>,
    verifying: Option<(String, PathBuf)>,
    pending: Vec<String>,
    closed: bool,
}

impl Book {
    fn open(path: PathBuf) -> Result<Self, String> {
        let (marks, recovering) = match std::fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(marks) => (marks, false),
                Err(_) => {
                    crate::util::atomic_write::preserve_in_old(&path).map_err(|e| e.to_string())?;
                    (HashMap::new(), true)
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // A crash between quarantine and the first save must not enable a retry.
                let old = path.with_file_name("_old").join("resume-state.json");
                (HashMap::new(), old.try_exists().map_err(|e| e.to_string())?)
            }
            Err(e) => return Err(e.to_string()),
        };
        let previous = std::fs::read(path.with_file_name("seat-marks.json")).ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
        Ok(Self {
            path, marks, previous, recovering, started: unix_epoch_millis() as i64,
            cache: HashMap::new(), active: HashMap::new(), verifying: None, pending: Vec::new(), closed: false,
        })
    }

    fn mark_for(&self, id: &str, record: &Record) -> Option<Mark> {
        if let Some(mark) = self.marks.get(id) {
            return Some(mark.reconcile(record, self.started));
        }
        let mut mark = Mark::shown(record);
        if self.recovering {
            // Without a send timestamp even an absent receipt cannot prove non-delivery.
            // Keep completed turns quiet and lock interrupted ones until a new request.
            if matches!(record.state, "finished" | "stopped") {
                return None;
            }
            if record.state != "missing" {
                mark.outcome = Some(Outcome::Uncertain);
                mark.sent_at = Some(self.started);
            }
        }
        Some(mark)
    }

    fn save(&self) -> Result<(), String> {
        let bytes = serde_json::to_vec(&self.marks).map_err(|e| e.to_string())?;
        AtomicWrite::new("resume", "Could not save resume decisions")
            .create_parents().write_through().write_bytes(&self.path, &bytes)
    }

    fn begin(&mut self, id: &str, now: i64) -> Result<(), String> {
        let mark = self.marks.get_mut(id).ok_or(CHANGED)?;
        if mark.locked() || self.closed {
            return Err(CHANGED.into());
        }
        // Power loss at any point after this write leaves a non-retryable attempt.
        mark.sent_at = Some(now);
        mark.outcome = Some(Outcome::Uncertain);
        self.save()?;
        // A cached receipt from the previous boot cannot confirm this attempt on webview reload.
        if let Some((_, record)) = self.cache.get_mut(id) {
            record.deliveries = 0;
            record.later_request = false;
        }
        self.active.insert(id.into(), now);
        self.pending.retain(|pending| pending != id);
        Ok(())
    }

    fn finish(&mut self, id: &str, sent_at: i64, outcome: Outcome) -> Result<(), String> {
        if self.active.get(id) != Some(&sent_at) {
            return Err(CHANGED.into());
        }
        self.active.remove(id);
        self.verifying = None;
        self.marks.get_mut(id).ok_or(CHANGED)?.outcome = Some(outcome);
        self.save()
    }

    fn listed(&self, targets: &[Target], newest: Option<i64>) -> HashMap<String, bool> {
        targets.iter().map(|target| {
            let id = &target.agent_session_id;
            (id.clone(), include(&self.cache[id].1, newest, self.marks.get(id)))
        }).collect()
    }

    fn scan(&mut self, targets: &[Target]) {
        let mut jobs = Vec::new();
        for t in targets {
            let id = &t.agent_session_id;
            if !self.active.contains_key(id)
                && self.cache.get(id).is_some_and(|(old, _)| old.kind == t.kind && old.account_id == t.account_id) {
                continue;
            }
            self.cache.remove(id);
            let seen = self.previous.processes.get(id);
            let (last_seen, unused) = (seen.map(|seen| seen.last_seen), seen.is_some_and(|seen| seen.has_record == Some(false)));
            let mark = self.marks.get(id);
            let since = mark.and_then(|m| m.sent_at);
            jobs.push((t.clone(), last_seen, since, mark.is_some_and(|m| m.state == "limit"), unused));
        }
        if jobs.is_empty() {
            return;
        }
        // Bound concurrent tail reads and leave time for the window to paint.
        let count = jobs.len();
        let jobs = std::sync::Arc::new(Mutex::new(jobs));
        let deadline = Instant::now() + Duration::from_secs(7);
        let (tx, rx) = std::sync::mpsc::channel();
        for _ in 0..count.min(4) {
            let (jobs, tx) = (jobs.clone(), tx.clone());
            std::thread::spawn(move || {
                while Instant::now() < deadline {
                    let Some((target, seen, since, limit, unused)) = jobs.lock().unwrap().pop() else { break };
                    let mut record = target.inspect(seen, since, limit);
                    // Nobody had written to it when the app was last open: nothing is lost or left unfinished.
                    if unused && record.state == "missing" {
                        record.state = "exited";
                    }
                    if tx.send((target, record)).is_err() {
                        break;
                    }
                }
            });
        }
        drop(tx);
        while let Ok((target, record)) = rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
            self.cache.insert(target.agent_session_id.clone(), (target, record));
        }
        for target in targets {
            self.cache.entry(target.agent_session_id.clone()).or_insert_with(|| (target.clone(), Record {
                state: "unknown", at: None, reason: None, resumed: false, deliveries: 0, later_request: false,
            }));
        }
    }
}

// The seat worker can consult this without waiting for file reads or taking the journal lock.
static LISTED: OnceLock<HashMap<String, bool>> = OnceLock::new();

pub(crate) fn listed_cut(id: &str) -> Option<bool> {
    LISTED.get()?.get(id).copied()
}

static BOOK: OnceLock<Result<Mutex<Book>, String>> = OnceLock::new();

pub(crate) fn start() {
    BOOK.get_or_init(|| {
        let path = crate::test_profile::runtime_dir()?.join("resume-state.json");
        Book::open(path).map(Mutex::new)
    });
}

fn book() -> Result<std::sync::MutexGuard<'static, Book>, String> {
    BOOK.get().and_then(|r| r.as_ref().ok()).ok_or("resume history unavailable")?
        .lock().map_err(|_| "resume history unavailable".to_owned())
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    rows: Vec<Row>,
    pending: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    agent_session_id: String,
    state: &'static str,
    at: Option<i64>,
    work_count: Option<u32>,
    result: Option<Outcome>,
    reason: Option<&'static str>,
    running: bool,
    dismissed: bool,
}

impl List {
    // Keep the delegation evidence without registering a new sendable conversation.
    fn add_dismissed(&mut self, id: &str, record: &Record) {
        self.rows.push(Row {
            agent_session_id: id.into(), state: record.state, at: record.at, dismissed: true,
            result: None, reason: None, running: false, work_count: None,
        });
    }
}

#[tauri::command]
pub async fn resume_sessions(
    state: tauri::State<'_, crate::AppState>,
    targets: Vec<Target>,
    prepare: bool,
) -> Result<List, String> {
    let store = state.session_state_store.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut book = book()?;
        let mut list = List::default();
        if book.closed {
            return Ok(list);
        }
        let mut ids = HashSet::new();
        let targets: Vec<_> = targets.into_iter().filter(|t| {
            matches!(t.kind.as_str(), "claude" | "claude-codex" | "codex" | "grok")
                && !t.agent_session_id.is_empty() && ids.insert(t.agent_session_id.clone())
        }).collect();
        book.scan(&targets);
        if prepare {
            return Ok(list);
        }
        book.active.clear();
        book.verifying = None;
        let newest = targets.iter().filter_map(|t| book.cache.get(&t.agent_session_id)?.1.at).max();
        LISTED.get_or_init(|| book.listed(&targets, newest));
        let mut changed = false;
        for t in targets {
            let id = &t.agent_session_id;
            let (original, record) = book.cache.get_mut(id).unwrap();
            if original.account_id != t.account_id || original.kind != t.kind {
                continue;
            }
            original.session_id.clone_from(&t.session_id);
            let mut record = record.clone();
            let seat = store.current_projection(&t.session_id).and_then(|s| s.seat);
            let (dismissed, done) = {
                let input = seat_inputs();
                let done = seat.as_ref().map_or_else(
                    || input.done_at(id).is_some_and(|done| Some(done as i64) >= record.at),
                    |s| s.done_marked,
                );
                (input.is_dismissed(id), done)
            };
            if done {
                continue;
            }
            if record.state == "unknown" && t.kind == "grok"
                && seat.as_ref().is_some_and(|s| s.kind == SeatKind::Cut) {
                record.state = "midway";
            }
            let previous = book.marks.get(id);
            if !listed_cut(id).unwrap_or_else(|| include(&record, newest, previous)) {
                continue;
            }
            if dismissed {
                list.add_dismissed(id, &record);
                continue;
            }
            let Some(mark) = book.mark_for(id, &record) else { continue };
            let running = !mark.locked() && ((record.resumed && record.at >= Some(book.started))
                || (record.state != "limit" && seat.as_ref().is_some_and(|s| s.is_running())));
            let work_count = seat.and_then(|s| s.work.count).filter(|&n| n > 0);
            if record.state == "finished" && mark.outcome == Some(Outcome::Continued)
                && previous.is_some_and(|m| m.outcome == Some(Outcome::Continued) && m.sent_at < Some(book.started)) {
                continue;
            }
            list.rows.push(Row {
                agent_session_id: id.clone(), state: record.state, at: record.at,
                result: mark.outcome, reason: record.reason, running, work_count, dismissed: false,
            });
            if previous != Some(&mark) {
                book.marks.insert(id.clone(), mark);
                changed = true;
            }
        }
        if changed || book.recovering {
            book.save()?;
        }
        list.pending.clone_from(&book.pending);
        Ok(list)
    }).await.map_err(|e| e.to_string())?
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Action {
    Pending { ids: Vec<String> },
    Begin { id: String },
    Probe { id: String },
    Check { id: String, sent_at: i64 },
    Verify { id: String, sent_at: i64 },
    Finish { id: String, sent_at: i64, result: Outcome },
    Close,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    sent_at: Option<i64>,
    reason: Option<&'static str>,
    delivered: bool,
    duplicate: bool,
}

impl Book {
    fn blocker(&self, id: &str) -> Option<&'static str> {
        let Some((target, first)) = self.cache.get(id) else { return Some(CHANGED) };
        if first.state == "missing" || first.state == "exited" {
            return first.reason.or(Some(CHANGED));
        }
        if seat_inputs().is_dismissed(id)
            || seat_hub().shown(&target.session_id).is_some_and(|key| key.id != id) {
            return Some(CHANGED);
        }
        let now = target.inspect(None, Some(self.started), first.state == "limit");
        if now.resumed || now.deliveries > 0 {
            return Some(RUNNING);
        }
        if now.state == "missing" || now.state == "exited" {
            return now.reason.or(Some(CHANGED));
        }
        now.reason
    }

    fn act(&mut self, action: Action) -> Result<Reply, String> {
        let mut reply = Reply::default();
        match action {
            Action::Pending { ids } => self.pending = ids,
            Action::Close => {
                self.closed = true;
                self.pending.clear();
            }
            Action::Probe { id } => reply.reason = self.blocker(&id),
            Action::Begin { id } => {
                reply.reason = self.blocker(&id);
                if reply.reason.is_none() {
                    let now = unix_epoch_millis() as i64;
                    self.begin(&id, now)?;
                    reply.sent_at = Some(now);
                }
            }
            Action::Check { id, sent_at } => {
                if self.active.get(&id) != Some(&sent_at) {
                    return Err(CHANGED.into());
                }
                reply.reason = self.blocker(&id);
            }
            Action::Verify { id, sent_at } => {
                if self.active.get(&id) != Some(&sent_at) {
                    return Err(CHANGED.into());
                }
                let (target, record) = self.cache.get(&id).ok_or(CHANGED)?;
                // Resolving an account's transcript can walk a directory tree. Do it once per receipt.
                if self.verifying.as_ref().is_none_or(|(known, _)| known != &id) {
                    let path = crate::livebrief::record_lookup::find_record(
                        &target.kind, target.account_id.as_deref(), &id,
                    ).map_err(|_| CHANGED)?;
                    self.verifying = Some((id, path));
                }
                if let Some((_, path)) = &self.verifying {
                    if let Ok(receipt) = records::read(&target.kind, path, None, Some(sent_at), record.state == "limit") {
                        reply.delivered = receipt.deliveries == 1;
                        reply.duplicate = receipt.deliveries > 1;
                    }
                }
            }
            Action::Finish { id, sent_at, result } => self.finish(&id, sent_at, result)?,
        }
        Ok(reply)
    }
}

#[tauri::command]
pub async fn resume_action(action: Action) -> Result<Reply, String> {
    tauri::async_runtime::spawn_blocking(move || book()?.act(action)).await.map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(state: &'static str, at: i64) -> Record {
        Record { state, at: Some(at), deliveries: 0, resumed: false, reason: None, later_request: false }
    }

    #[test]
    fn time_is_relative_to_the_last_record_and_unfinished_rows_survive_two_restarts() {
        let first = record("midway", 1);
        let later = record("midway", THREE_HOURS_MS + 1);
        assert!(!include(&first, later.at, None));
        assert!(include(&first, Some(THREE_HOURS_MS), None));
        let mut previous = None;
        for newest in [1, THREE_HOURS_MS + 1, 2 * THREE_HOURS_MS + 1] {
            assert!(include(&first, Some(newest), previous.as_ref()));
            previous = Some(Mark::shown(&first));
        }
        assert!(!include(&record("finished", 2), later.at.map(|v| v + 1), previous.as_ref()));
        assert!(!include(&record("exited", 1), None, previous.as_ref()));
    }

    fn target(id: &str) -> Target {
        Target {
            session_id: format!("pty-{id}"), agent_session_id: id.into(),
            kind: "claude".into(), account_id: None,
        }
    }

    #[test]
    fn a_conversation_nobody_wrote_to_is_not_listed_as_a_lost_record() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("seat-marks.json"), serde_json::json!({"processes": {
            "00000000-0000-4000-8000-0000000000a1": {"id": "7@1", "started_at": 1, "last_seen": 2, "has_record": false},
            "00000000-0000-4000-8000-0000000000a2": {"id": "8@1", "started_at": 1, "last_seen": 2, "has_record": true},
            "00000000-0000-4000-8000-0000000000a3": {"id": "9@1", "started_at": 1, "last_seen": 2},
        }}).to_string()).unwrap();
        let mut book = Book::open(dir.path().join("resume-state.json")).unwrap();
        let targets = ["a1", "a2", "a3"].map(|id| target(&format!("00000000-0000-4000-8000-0000000000{id}")));
        book.scan(&targets);
        let listed = book.listed(&targets, None);
        assert_eq!(targets.map(|target| listed[&target.agent_session_id]), [false, true, true]);
    }

    #[test]
    fn the_seat_lookup_carries_over_only_the_unresolved_old_turns() {
        let dir = tempfile::tempdir().unwrap();
        let mut book = Book::open(dir.path().join("resume-state.json")).unwrap();
        let targets = [target("shown"), target("old"), target("uncertain"), target("answered")];
        for target in &targets {
            let id = &target.agent_session_id;
            let mut current = record("midway", 4);
            if id == "shown" {
                book.marks.insert(id.clone(), Mark::shown(&current));
            } else if id == "uncertain" || id == "answered" {
                let mut mark = Mark::shown(&record("midway", 1));
                mark.outcome = Some(Outcome::Uncertain);
                mark.sent_at = Some(2);
                book.marks.insert(id.clone(), mark);
                current.later_request = id == "answered";
            }
            book.cache.insert(id.clone(), (target.clone(), current));
        }
        let listed = book.listed(&targets, Some(THREE_HOURS_MS + 5));
        assert!(listed["shown"] && listed["uncertain"]);
        assert!(!listed["old"] && !listed["answered"]);
    }

    #[test]
    fn a_receipted_turn_cut_off_again_can_resume_once_per_boot() {
        for outcome in [Outcome::Continued, Outcome::Uncertain] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("resume-state.json");
            let mut first = Book::open(path.clone()).unwrap();
            first.marks.insert("c".into(), Mark::shown(&record("midway", 1)));
            first.begin("c", 3).unwrap();
            first.finish("c", 3, outcome).unwrap();
            let mut latest = record("midway", 5);
            latest.deliveries = 1;
            latest.resumed = true;
            assert_eq!(first.marks["c"].reconcile(&latest, 3).outcome, Some(Outcome::Continued));
            assert!(first.begin("c", 6).is_err());

            let mut next = Book::open(path).unwrap();
            next.started = 7;
            let current = next.mark_for("c", &latest).unwrap();
            assert_eq!(current, Mark::shown(&latest));
            next.marks.insert("c".into(), current);
            next.cache.insert("c".into(), (target("c"), latest));
            next.begin("c", 8).unwrap();
            next.finish("c", 8, Outcome::Uncertain).unwrap();
            let reloaded = next.mark_for("c", &next.cache["c"].1).unwrap();
            assert_eq!(reloaded.outcome, Some(Outcome::Uncertain));
            assert!(next.begin("c", 9).is_err());
        }
    }

    #[test]
    fn duplicate_prompts_cannot_confirm_or_unlock_a_send_on_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        let transcript = dir.path().join("c.jsonl");
        let mut book = Book::open(path.clone()).unwrap();
        let first = record("midway", 1);
        book.marks.insert("c".into(), Mark::shown(&first));
        book.cache.insert("c".into(), (target("c"), first));
        book.begin("c", 2).unwrap();
        book.verifying = Some(("c".into(), transcript.clone()));
        let prompt = serde_json::json!({"type":"user","timestamp":"2026-01-01T00:00:01Z","origin":{"kind":"human"},
            "message":{"role":"user","content":"再起動したので、続きをお願いします"}});
        std::fs::write(&transcript, format!("{prompt}\n{prompt}\n")).unwrap();
        let reply = book.act(Action::Verify { id: "c".into(), sent_at: 2 }).unwrap();
        assert!(reply.duplicate && !reply.delivered);
        let latest = records::read("claude", &transcript, None, Some(2), false).unwrap();
        let next = Book::open(path).unwrap();
        let mark = next.mark_for("c", &latest).unwrap();
        assert_eq!(mark.outcome, Some(Outcome::Uncertain));
        assert!(mark.locked());
    }

    #[test]
    fn manual_follow_up_replaces_uncertainty_only_on_the_next_boot() {
        let mut mark = Mark::shown(&record("midway", 1));
        mark.sent_at = Some(3);
        mark.outcome = Some(Outcome::Uncertain);
        for state in ["finished", "midway"] {
            let mut later = record(state, 5);
            later.resumed = true;
            assert!(mark.reconcile(&later, 7).locked());
            later.later_request = true;
            assert!(mark.reconcile(&later, 3).locked());
            assert_eq!(mark.reconcile(&later, 7), Mark::shown(&later));
        }
    }

    #[test]
    fn a_definite_failure_needs_manual_reselection_only_until_restart() {
        let current = record("midway", 1);
        let mut mark = Mark::shown(&current);
        mark.sent_at = Some(3);
        mark.outcome = Some(Outcome::NotDelivered);
        assert_eq!(mark.reconcile(&current, 3), mark);
        assert_eq!(mark.reconcile(&current, 4), Mark::shown(&current));
    }

    #[test]
    fn a_dismissed_child_keeps_its_identity_and_state_for_the_parent_on_reload() {
        let mut list = List::default();
        list.add_dismissed("child", &record("midway", 7));
        let response = serde_json::to_value(list).unwrap();
        assert_eq!(response["rows"][0]["agentSessionId"], "child");
        assert_eq!(response["rows"][0]["state"], "midway");
        assert_eq!(response["rows"][0]["dismissed"], true);
        assert_eq!(response["pending"], serde_json::json!([]));
    }

    #[test]
    fn begin_waits_for_both_the_contents_and_the_replacement_before_allowing_a_send() {
        use crate::util::atomic_write::fixture_io::{self, Event};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        let mut book = Book::open(path.clone()).unwrap();
        book.marks.insert("c".into(), Mark::shown(&record("midway", 4)));
        book.save().unwrap();
        fixture_io::watch(&path);
        book.begin("c", 5).unwrap();
        assert_eq!(fixture_io::take(), [
            Event::ContentsSynced,
            Event::NameInstalled { flags: 0x1 | 0x8, replaced: true },
        ]);
        let saved = Book::open(path).unwrap();
        assert_eq!(saved.marks["c"].sent_at, Some(5));
        assert!(saved.marks["c"].locked());
    }

    #[test]
    fn only_a_definite_failure_can_be_sent_again_even_after_power_loss() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        let mut book = Book::open(path.clone()).unwrap();
        book.marks.insert("c".into(), Mark::shown(&record("midway", 4)));
        book.begin("c", 5).unwrap();
        assert!(book.begin("c", 6).is_err());
        let mut reloaded = Book::open(path).unwrap();
        assert_eq!(reloaded.marks["c"].sent_at, Some(5));
        assert!(reloaded.begin("c", 7).is_err());
        assert_eq!(reloaded.marks["c"].outcome, Some(Outcome::Uncertain));
        book.finish("c", 5, Outcome::NotDelivered).unwrap();
        book.begin("c", 8).unwrap();
        assert!(book.finish("c", 5, Outcome::NotDelivered).is_err());
        book.finish("c", 8, Outcome::Continued).unwrap();
        assert!(book.begin("c", 9).is_err());
        assert!(book.finish("c", 8, Outcome::NotDelivered).is_err());
    }

    #[test]
    fn a_reload_keeps_the_unsent_ids_but_never_persists_a_send_queue_or_terminal_details() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        let mut book = Book::open(path.clone()).unwrap();
        book.marks.insert("a".into(), Mark::shown(&record("midway", 8)));
        book.act(Action::Pending { ids: vec!["a".into(), "b".into()] }).unwrap();
        book.begin("a", 9).unwrap();
        assert_eq!(book.pending, ["b"]);
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert_eq!(saved, serde_json::json!({
            "a": {"state": "midway", "at": 8, "sent_at": 9, "outcome": "uncertain"}
        }));
        book.act(Action::Close).unwrap();
        assert!(book.closed && book.pending.is_empty());
        let next = Book::open(path).unwrap();
        assert!(!next.closed && next.pending.is_empty());
        assert!(next.marks["a"].locked());
    }

    #[test]
    fn a_broken_journal_never_authorizes_a_second_send() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        std::fs::write(&path, b"{").unwrap();
        let mut book = Book::open(path.clone()).unwrap();
        assert_eq!(std::fs::read(dir.path().join("_old/resume-state.json")).unwrap().as_slice(), b"{");
        assert!(Book::open(path.clone()).unwrap().recovering);
        let mut current = record("midway", 1);
        current.deliveries = 1;
        let mark = book.mark_for("c", &current).unwrap();
        assert_eq!(mark.outcome, Some(Outcome::Uncertain));
        book.marks.insert("c".into(), mark);
        assert!(book.begin("c", 2).is_err());
        book.save().unwrap();
        let mut next = Book::open(path).unwrap();
        assert!(!next.recovering);
        assert!(next.begin("c", 3).is_err());
        assert_eq!(next.mark_for("other", &current), Some(Mark::shown(&current)));
    }

    #[test]
    fn an_empty_journal_still_lists_interrupted_turns_without_selecting_them() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("resume-state.json");
        std::fs::write(&path, b"").unwrap();
        let mut book = Book::open(path).unwrap();
        assert!(book.mark_for("done", &record("finished", 1)).is_none());
        let interrupted = record("midway", 2);
        let mark = book.mark_for("c", &interrupted).unwrap();
        assert_eq!(mark.state, "midway");
        assert_eq!(mark.outcome, Some(Outcome::Uncertain));
        book.marks.insert("c".into(), mark);
        assert!(book.begin("c", 3).is_err());
    }

    #[test]
    fn only_a_fixed_message_in_the_record_can_confirm_an_interrupted_send() {
        let mut mark = Mark::shown(&record("midway", 2));
        mark.sent_at = Some(3);
        mark.outcome = Some(Outcome::Uncertain);
        let mut later = record("midway", 4);
        later.resumed = true;
        assert_eq!(mark.reconcile(&later, 5).outcome, Some(Outcome::Uncertain));
        later.deliveries = 1;
        let confirmed = mark.reconcile(&later, 3);
        assert_eq!(confirmed.outcome, Some(Outcome::Continued));
        assert!(confirmed.reconcile(&record("finished", 5), 3).locked());
        later.deliveries = 0;
        later.later_request = true;
        assert!(confirmed.reconcile(&later, 3).locked());
        assert!(!confirmed.reconcile(&later, 5).locked());
    }
}
