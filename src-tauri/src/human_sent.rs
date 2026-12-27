//! When the user last wrote to a conversation or a tab. A finished child that has
//! such a mark is never tidied away. Only ids and times are kept, never the text.
//!
//! The record in memory is what counts while the app runs: if the file cannot be
//! written, the marks still hold until the app is closed.

use crate::session_state::unix_epoch_millis;
use crate::util::atomic_write::AtomicWrite;
use crate::util::task::run_blocking_value;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const CHANGED_EVENT: &str = "human-sent-changed";
/// Typing reports every key, so a time this close to the recorded one changes nothing.
const STEP_MS: u64 = 60_000;
const LIMIT: usize = 5_000;
/// Other software (a virus scanner, a backup) may hold the file for a moment.
const READ_TRIES: u32 = 5;
const READ_WAIT: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HumanSent {
    /// When the record was started. About anything older nothing is known.
    pub since: u64,
    /// Conversation id or tab (terminal) id, and when the user last sent to it.
    pub sent: BTreeMap<String, u64>,
    /// Marked tab, and the conversation it holds.
    #[serde(default)]
    holds: BTreeMap<String, String>,
    /// Conversation, and those its tab held before it (`/clear`): they go together.
    #[serde(default)]
    before: BTreeMap<String, BTreeSet<String>>,
}

impl HumanSent {
    /// An absent mark says nothing about tabs that predate the send record.
    pub(crate) fn sent_to_any(&self, ids: &[Option<&str>], created_at: Option<u64>) -> Option<bool> {
        if ids.iter().flatten().any(|id| self.sent.contains_key(*id)) {
            Some(true)
        } else {
            created_at.filter(|at| *at >= self.since).map(|_| false)
        }
    }
}

#[derive(Debug, Clone, Default, Serialize)]
struct Changed {
    sent: BTreeMap<String, u64>,
    removed: Vec<String>,
}

#[derive(Debug)]
struct Record {
    data: HumanSent,
    path: Option<PathBuf>,
    unsaved: bool,
}

/// The file's bytes, or None when there is no file yet.
fn read_record(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    let mut tries = 1;
    loop {
        match std::fs::read(path) {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) if tries >= READ_TRIES => return Err(error),
            Err(_) => std::thread::sleep(READ_WAIT),
        }
        tries += 1;
    }
}

impl Record {
    /// A missing or broken file starts a new record from `now`, which leaves
    /// everything older counted as unknown. A broken one is kept under another
    /// name. A file that is there but cannot be read is left as it is, and
    /// nothing is written over it until the next start.
    fn open(mut path: Option<PathBuf>, now: u64) -> Self {
        if let Some(file) = path.as_deref() {
            match read_record(file) {
                Ok(None) => {}
                Ok(Some(bytes)) => match serde_json::from_slice(&bytes) {
                    Ok(data) => return Self { data, path, unsaved: false },
                    Err(error) => {
                        crate::diag_warn!("human-sent", "record is broken: {error}");
                        if let Err(error) = std::fs::rename(file, file.with_extension("broken.json")) {
                            crate::diag_warn!("human-sent", "could not set it aside: {error}");
                            path = None;
                        }
                    }
                },
                Err(error) => {
                    crate::diag_warn!("human-sent", "read failed: {error}");
                    path = None;
                }
            }
        }
        let data = HumanSent { since: now, ..HumanSent::default() };
        let record = Self { data, path, unsaved: false };
        record.save();
        record
    }

    /// Marks the ids without writing the file, and returns the entries that
    /// changed. Two ids are a tab and the conversation it holds, in that order.
    fn mark(&mut self, ids: &[&str], at: u64) -> BTreeMap<String, u64> {
        let mut changed = BTreeMap::new();
        for &id in ids.iter().filter(|id| !id.is_empty()) {
            if self.data.sent.get(id).is_some_and(|known| at < known.saturating_add(STEP_MS)) {
                continue;
            }
            self.data.sent.insert(id.to_string(), at);
            changed.insert(id.to_string(), at);
        }
        if let [tab, conversation] = *ids {
            self.hold(tab, conversation);
        }
        if !changed.is_empty() {
            self.unsaved = true;
            while self.data.sent.len() > LIMIT {
                let oldest = self.data.sent.iter().min_by_key(|(_, at)| **at).map(|(id, _)| id.clone());
                let Some(oldest) = oldest else { break };
                // Nothing is known any more about what is as old as a dropped mark.
                if let Some(at) = self.data.sent.remove(&oldest) {
                    self.data.since = self.data.since.max(at.saturating_add(1));
                }
                self.data.holds.remove(&oldest);
                self.data.before.remove(&oldest);
            }
        }
        changed
    }

    fn hold(&mut self, tab: &str, conversation: &str) {
        if tab.is_empty() || conversation.is_empty() {
            return;
        }
        let previous = self.data.holds.insert(tab.to_string(), conversation.to_string());
        if previous.as_deref() == Some(conversation) {
            return;
        }
        self.unsaved = true;
        let Some(previous) = previous else { return };
        let mut earlier = self.data.before.get(&previous).cloned().unwrap_or_default();
        earlier.insert(previous);
        // `/resume` can go back to one of them.
        earlier.remove(conversation);
        self.data.before.entry(conversation.to_string()).or_default().extend(earlier);
    }

    fn flush(&mut self) {
        if std::mem::take(&mut self.unsaved) {
            self.save();
        }
    }

    /// Returns the entries that changed.
    fn note(&mut self, ids: &[&str], at: u64) -> BTreeMap<String, u64> {
        let changed = self.mark(ids, at);
        self.flush();
        changed
    }

    /// A marked tab marks the conversation it holds now (`/clear` changes it), and
    /// a marked conversation marks the tab it was reopened in. Returns for each
    /// tab whether either is marked, and the entries that changed. The file is
    /// written once for all of them.
    fn link(&mut self, tabs: &[(&str, Option<&str>)]) -> (Vec<bool>, BTreeMap<String, u64>) {
        let mut changed = BTreeMap::new();
        let marked = tabs
            .iter()
            .map(|&(tab, conversation)| {
                let ids = [tab, conversation.unwrap_or_default()];
                let at = ids.iter().filter_map(|id| self.data.sent.get(*id)).max().copied();
                if let Some(at) = at {
                    changed.extend(self.mark(&ids, at));
                }
                at.is_some()
            })
            .collect();
        self.flush();
        (marked, changed)
    }

    /// Drops these ids, and the conversations their tabs held before them.
    /// Returns the ids that were there.
    fn forget(&mut self, ids: &[String]) -> Vec<String> {
        let mut gone: BTreeSet<String> = ids.iter().cloned().collect();
        for id in ids {
            for old in self.data.before.remove(id).unwrap_or_default() {
                // Another tab may have it open again.
                if !self.data.holds.iter().any(|(tab, held)| *held == old && !ids.contains(tab)) {
                    gone.insert(old);
                }
            }
        }
        self.data.holds.retain(|tab, _| !gone.contains(tab));
        self.data.before.retain(|conversation, _| !gone.contains(conversation));
        let removed: Vec<String> =
            gone.into_iter().filter(|id| self.data.sent.remove(id).is_some()).collect();
        if !removed.is_empty() {
            self.save();
        }
        removed
    }

    fn save(&self) {
        let Some(path) = &self.path else { return };
        let written = serde_json::to_vec(&self.data).map_err(|error| error.to_string()).and_then(|bytes| {
            AtomicWrite::new("human send record", "Failed to install the human send record")
                .create_parents()
                .write_bytes(path, &bytes)
        });
        if let Err(error) = written {
            crate::diag_warn!("human-sent", "save failed: {error}");
        }
    }
}

static RECORD: OnceLock<Mutex<Record>> = OnceLock::new();
static APP: OnceLock<AppHandle> = OnceLock::new();

fn record() -> MutexGuard<'static, Record> {
    RECORD
        .get_or_init(|| {
            let path = crate::test_profile::runtime_dir().ok().map(|dir| dir.join("human-sent.json"));
            Mutex::new(Record::open(path, unix_epoch_millis()))
        })
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

fn announce(sent: BTreeMap<String, u64>, removed: Vec<String>) {
    if sent.is_empty() && removed.is_empty() {
        return;
    }
    if let Some(app) = APP.get() {
        let _ = app.emit(CHANGED_EVENT, Changed { sent, removed });
    }
}

/// Called once at startup: the first launch fixes the time the record starts.
pub fn start(app: &AppHandle) {
    let _ = APP.set(app.clone());
    drop(record());
}

fn note_ids(ids: &[&str], at: u64) {
    let changed = record().note(ids, at);
    announce(changed, Vec::new());
}

/// The user sent something to this conversation (or tab) at `at`, in Unix milliseconds.
#[allow(dead_code)] // for backend senders; the windows go through `human_sent_note`
pub fn note(agent_session_id: &str, at: u64) {
    note_ids(&[agent_session_id], at);
}

/// When the user last sent to it, to within a minute.
#[allow(dead_code)] // for the readers of the record in other modules
pub fn last(agent_session_id: &str) -> Option<u64> {
    record().data.sent.get(agent_session_id).copied()
}

pub(crate) fn sent_to_any(ids: &[Option<&str>], created_at: Option<u64>) -> Option<bool> {
    record().data.sent_to_any(ids, created_at)
}

/// Keeps each tab and the conversation it holds marked together. Returns, in the
/// same order, whether the user has written to either.
pub fn link(tabs: &[(&str, Option<&str>)]) -> Vec<bool> {
    let (marked, changed) = record().link(tabs);
    announce(changed, Vec::new());
    marked
}

/// Drops the marks of tabs and conversations that can no longer come back.
pub fn forget(ids: &[String]) {
    let removed = record().forget(ids);
    announce(BTreeMap::new(), removed);
}

/// The whole record, for a window that has just started.
#[tauri::command]
pub async fn human_sent_snapshot() -> HumanSent {
    run_blocking_value("human_sent_snapshot", || record().data.clone()).await
}

/// Two ids are a tab and the conversation it holds, in that order.
#[tauri::command]
pub async fn human_sent_note(ids: Vec<String>) {
    run_blocking_value("human_sent_note", move || {
        let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
        note_ids(&ids, unix_epoch_millis());
    })
    .await;
}

#[tauri::command]
pub async fn human_sent_forget(ids: Vec<String>) {
    run_blocking_value("human_sent_forget", move || forget(&ids)).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file() -> (tempfile::TempDir, Option<PathBuf>) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("record").join("human-sent.json");
        (dir, Some(path))
    }

    #[test]
    fn the_start_time_and_the_marks_survive_a_restart() {
        let (_dir, path) = file();
        let mut record = Record::open(path.clone(), 1_000);
        assert_eq!(record.note(&["tab", "talk", ""], 2_000).len(), 2);
        let again = Record::open(path, 9_000);
        assert_eq!(again.data.since, 1_000);
        assert_eq!(again.data.sent, BTreeMap::from([("tab".into(), 2_000), ("talk".into(), 2_000)]));
    }

    #[test]
    fn a_broken_file_starts_again_from_now() {
        let (_dir, path) = file();
        Record::open(path.clone(), 1_000);
        std::fs::write(path.as_ref().unwrap(), b"{broken").unwrap();
        assert_eq!(Record::open(path.clone(), 5_000).data, HumanSent { since: 5_000, ..HumanSent::default() });
        let aside = path.unwrap().with_extension("broken.json");
        assert_eq!(std::fs::read(aside).unwrap(), b"{broken");
    }

    #[test]
    fn an_unreadable_send_record_is_not_written_over() {
        let dir = tempfile::tempdir().unwrap();
        // A directory where the file should be: reading it fails, but not as "no file".
        let mut record = Record::open(Some(dir.path().to_path_buf()), 1_000);
        assert_eq!(record.path, None);
        record.note(&["talk"], 2_000);
        assert_eq!(record.data.sent.get("talk"), Some(&2_000));
    }

    #[cfg(unix)]
    #[test]
    fn a_locked_file_keeps_its_marks_for_the_next_start() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, path) = file();
        Record::open(path.clone(), 1_000).note(&["talk"], 2_000);
        let file = path.clone().unwrap();
        let mode = |mode| std::fs::set_permissions(&file, std::fs::Permissions::from_mode(mode)).unwrap();
        mode(0o000);
        Record::open(path.clone(), 5_000).note(&["other"], 6_000);
        mode(0o600);
        let again = Record::open(path, 9_000);
        assert_eq!(again.data.since, 1_000);
        assert_eq!(again.data.sent, BTreeMap::from([("talk".into(), 2_000)]));
    }

    #[test]
    fn a_mark_holds_in_memory_when_the_file_cannot_be_written() {
        let dir = tempfile::tempdir().unwrap();
        let mut record = Record::open(None, 1_000);
        // A directory where the file should be: every write fails.
        record.path = Some(dir.path().to_path_buf());
        record.note(&["talk"], 2_000);
        assert_eq!(record.data.sent.get("talk"), Some(&2_000));
    }

    #[test]
    fn typing_moves_the_time_in_steps_of_a_minute() {
        let mut record = Record::open(None, 0);
        assert_eq!(record.note(&["talk"], 1_000).len(), 1);
        assert!(record.note(&["talk"], 1_000 + STEP_MS - 1).is_empty());
        assert_eq!(record.note(&["talk"], 1_000 + STEP_MS).len(), 1);
    }

    fn link_one(record: &mut Record, tab: &str, talk: Option<&str>) -> (bool, BTreeMap<String, u64>) {
        let (marked, changed) = record.link(&[(tab, talk)]);
        (marked[0], changed)
    }

    #[test]
    fn a_marked_tab_marks_its_next_conversation_and_the_other_way_round() {
        let mut record = Record::open(None, 0);
        assert_eq!(link_one(&mut record, "tab", Some("first")), (false, BTreeMap::new()));
        record.note(&["tab", "first"], 10);
        // `/clear`: the same tab, a new conversation.
        assert_eq!(link_one(&mut record, "tab", Some("second")), (true, BTreeMap::from([("second".into(), 10)])));
        // A closed child opened again: the same conversation, a new tab.
        assert_eq!(link_one(&mut record, "reopened", Some("first")), (true, BTreeMap::from([("reopened".into(), 10)])));
        assert_eq!(link_one(&mut record, "tab", None), (true, BTreeMap::new()));
        assert_eq!(link_one(&mut record, "child", Some("its-own")), (false, BTreeMap::new()));
    }

    #[test]
    fn one_call_links_every_tab_and_the_file_holds_them_all() {
        let (_dir, path) = file();
        let mut record = Record::open(path.clone(), 0);
        record.note(&["a"], 10);
        record.note(&["b"], 20);
        let (marked, changed) = record.link(&[("a", Some("talk-a")), ("child", None), ("b", Some("talk-b"))]);
        assert_eq!(marked, [true, false, true]);
        assert_eq!(changed, BTreeMap::from([("talk-a".into(), 10), ("talk-b".into(), 20)]));
        assert!(!record.unsaved);
        assert_eq!(Record::open(path, 99).data, record.data);
    }

    #[test]
    fn forgetting_a_tab_also_drops_the_conversations_it_held_before_clear() {
        let (_dir, path) = file();
        let mut record = Record::open(path.clone(), 0);
        record.note(&["tab", "first"], 10);
        link_one(&mut record, "tab", Some("second"));
        link_one(&mut record, "tab", Some("third"));
        // Kept across a restart.
        let mut record = Record::open(path, 99);
        let removed = record.forget(&["tab".into(), "third".into()]);
        assert_eq!(removed, ["first", "second", "tab", "third"]);
        assert_eq!(record.data, HumanSent { since: 0, ..HumanSent::default() });
    }

    #[test]
    fn an_earlier_conversation_open_in_another_tab_stays() {
        let mut record = Record::open(None, 0);
        record.note(&["tab", "first"], 10);
        link_one(&mut record, "tab", Some("second"));
        link_one(&mut record, "reopened", Some("first"));
        record.forget(&["tab".into(), "second".into()]);
        assert_eq!(record.data.sent.keys().collect::<Vec<_>>(), ["first", "reopened"]);
    }

    #[test]
    fn forgetting_removes_the_marks_from_the_file_too() {
        let (_dir, path) = file();
        let mut record = Record::open(path.clone(), 1_000);
        record.note(&["tab", "talk"], 2_000);
        assert_eq!(record.forget(&["talk".into(), "unknown".into()]), vec!["talk".to_string()]);
        assert_eq!(Record::open(path, 9_000).data.sent.keys().collect::<Vec<_>>(), ["tab"]);
    }

    #[test]
    fn the_oldest_marks_give_way_past_the_limit() {
        let mut record = Record::open(None, 0);
        record.data.sent = (0..LIMIT as u64).map(|n| (format!("talk-{n}"), n + 1)).collect();
        record.note(&["newest"], 1_000_000);
        assert_eq!(record.data.sent.len(), LIMIT);
        assert!(!record.data.sent.contains_key("talk-0"));
        assert!(record.data.sent.contains_key("newest"));
        // A child started before the dropped mark is now "unknown", not "not sent".
        assert_eq!(record.data.since, 2);
    }
}
