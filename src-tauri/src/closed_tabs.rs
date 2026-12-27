//! Records of closed tabs. One list for every window, in its own file so that it
//! survives a restart or a forced quit, and so that two windows cannot reopen the
//! same record. The windows decide the fields of an entry (`closedPaneStore.ts`);
//! an entry never holds conversation text.

use crate::util::atomic_write::AtomicWrite;
use crate::util::task::{run_blocking, run_blocking_value};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const CHANGED_EVENT: &str = "closed-tabs-changed";
const LIMIT: usize = 60;

#[derive(Debug, Clone, Default, Serialize)]
pub struct ClosedTabs {
    /// Grows with every change, so that a window can ignore an older list.
    revision: u64,
    /// Oldest first.
    entries: Vec<Value>,
}

#[derive(Debug)]
struct Record {
    list: ClosedTabs,
    path: Option<PathBuf>,
}

fn id_of(entry: &Value) -> Option<&str> {
    entry.get("id").and_then(Value::as_str).filter(|id| !id.is_empty())
}

fn closed_at(entry: &Value) -> u64 {
    entry.get("closedAt").and_then(Value::as_u64).unwrap_or(0)
}

fn conversation(entry: &Value) -> Option<(&str, Option<&str>, &str)> {
    let text = |key| entry.get(key).and_then(Value::as_str).filter(|value| !value.is_empty());
    Some((text("agentKind")?, text("agentAccountId"), text("agentSessionId")?))
}

// A malformed launch must neither hide a good entry nor supply an arbitrary environment.
fn valid_entry(entry: &Value) -> bool {
    if id_of(entry).is_none()
        || entry.get("agentAccountId").is_some_and(|account| !account.as_str().is_some_and(|id| !id.trim().is_empty()))
    {
        return false;
    }
    if entry.get("agentSessionId").and_then(Value::as_str).is_some_and(|id| !id.is_empty())
        && !matches!(entry.get("agentKind").and_then(Value::as_str), Some("claude" | "codex" | "claude-codex" | "grok"))
    {
        return false;
    }
    let Some(env) = entry.get("restartEnv") else { return true };
    env.as_object().is_some_and(|fields| {
        fields.contains_key("MYCMUX_LAUNCH_TARGET") && fields.iter().all(|(key, value)| {
            matches!(key.as_str(), "MYCMUX_LAUNCH_TARGET" | "MYCMUX_LAUNCH_MODEL" | "MYCMUX_LAUNCH_EFFORT" | "MYCMUX_LAUNCH_ACCOUNT")
                && value.is_string()
        })
    })
}

/// A missing file is an empty list. The reason for a failure never quotes the
/// file, because it goes to the log.
fn read_list(path: &Path) -> Result<Vec<Value>, String> {
    let mut tries = 0;
    let bytes = loop {
        match std::fs::read(path) {
            Ok(bytes) => break bytes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) if tries == 4 => return Err(error.to_string()),
            // Another program may be holding it for a moment.
            Err(_) => {
                tries += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
        }
    };
    serde_json::from_slice(&bytes).map_err(|_| "not a list".to_string())
}

/// Keeps a file that could not be read, so that the next save does not erase it.
fn set_aside(path: &Path) -> std::io::Result<()> {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%fZ");
    std::fs::rename(path, path.with_file_name(format!("closed-tabs.json.unreadable-{stamp}")))
}

impl Record {
    /// A broken record is skipped. A file that cannot be read at all is set aside.
    fn open(mut path: Option<PathBuf>) -> Self {
        let mut entries = Vec::new();
        if let Some(file) = &path {
            match read_list(file) {
                Ok(read) => entries = read,
                Err(error) => match set_aside(file) {
                    Ok(()) => crate::diag_warn!("closed-tabs", "unreadable list set aside: {error}"),
                    // Not even a rename works: leave the file alone for this run.
                    Err(rename) => {
                        crate::diag_warn!("closed-tabs", "unreadable list left as it is, nothing is saved: {error}; {rename}");
                        path = None;
                    }
                },
            }
        }
        entries.retain(valid_entry);
        Self { list: ClosedTabs { revision: 0, entries }, path }
    }

    /// Only the newest record of a conversation is kept. Returns what was dropped.
    fn add(&mut self, entries: Vec<Value>) -> Result<Vec<Value>, String> {
        let mut held = self.list.entries.clone();
        let mut dropped = Vec::new();
        for entry in entries {
            if !valid_entry(&entry) {
                continue;
            }
            held.retain(|known| id_of(known) != id_of(&entry));
            let talk = conversation(&entry);
            if talk.is_some() {
                if held.iter().any(|known| conversation(known) == talk && closed_at(known) > closed_at(&entry)) {
                    dropped.push(entry);
                    continue;
                }
                let (older, rest): (Vec<Value>, Vec<Value>) =
                    held.into_iter().partition(|known| conversation(known) == talk);
                dropped.extend(older);
                held = rest;
            }
            held.push(entry);
        }
        held.sort_by_key(closed_at);
        let excess = held.len().saturating_sub(LIMIT);
        dropped.extend(held.drain(..excess));
        self.install(held)?;
        Ok(dropped)
    }

    /// Removes and returns the records that are still there.
    fn take(&mut self, ids: &[String]) -> Result<Vec<Value>, String> {
        let (taken, rest): (Vec<Value>, Vec<Value>) = self.list.entries.iter().cloned()
            .partition(|entry| id_of(entry).is_some_and(|id| ids.iter().any(|wanted| wanted == id)));
        if !taken.is_empty() {
            self.install(rest)?;
        }
        Ok(taken)
    }

    // A failed save must leave the last acknowledged list available to every window.
    fn install(&mut self, entries: Vec<Value>) -> Result<(), String> {
        let path = self.path.as_ref().ok_or("closed_tabs_unavailable")?;
        let bytes = serde_json::to_vec(&entries).map_err(|error| error.to_string())?;
        AtomicWrite::new("closed tab list", "Failed to install the closed tab list")
            .create_parents()
            .write_bytes(path, &bytes)?;
        self.list.entries = entries;
        self.list.revision += 1;
        Ok(())
    }
}

static RECORD: OnceLock<Mutex<Record>> = OnceLock::new();

fn record() -> MutexGuard<'static, Record> {
    let mut record = RECORD.get_or_init(|| Mutex::new(Record::open(None)))
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if record.path.is_none() {
        if let Ok(dir) = crate::test_profile::runtime_dir() {
            *record = Record::open(Some(dir.join("closed-tabs.json")));
        }
    }
    record
}

#[tauri::command]
pub async fn closed_tabs_list() -> ClosedTabs {
    run_blocking_value("closed_tabs_list", || record().list.clone()).await
}

#[tauri::command]
pub async fn closed_tabs_add(app: AppHandle, entries: Vec<Value>) -> Result<Vec<Value>, String> {
    run_blocking("closed_tabs_add", move || try_publish(&app, entries)).await
}

// A destroyed window has no renderer left to retry its last write.
pub(crate) fn publish_closed_tabs(app: &AppHandle, entries: Vec<Value>) {
    if try_publish(app, entries.clone()).is_err() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(2)).await;
                if closed_tabs_add(app.clone(), entries.clone()).await.is_ok() {
                    break;
                }
            }
        });
    }
}

fn try_publish(app: &AppHandle, entries: Vec<Value>) -> Result<Vec<Value>, String> {
    // Emitted under the lock, so that the windows see the lists in order.
    let mut record = record();
    let dropped = record.add(entries)?;
    let _ = app.emit(CHANGED_EVENT, record.list.clone());
    Ok(dropped)
}

#[tauri::command]
pub async fn closed_tabs_take(app: AppHandle, ids: Vec<String>) -> Result<Vec<Value>, String> {
    run_blocking("closed_tabs_take", move || {
        let mut record = record();
        let taken = record.take(&ids)?;
        if !taken.is_empty() {
            let _ = app.emit(CHANGED_EVENT, record.list.clone());
        }
        Ok(taken)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn file() -> (tempfile::TempDir, Option<PathBuf>) {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("record").join("closed-tabs.json");
        (dir, Some(path))
    }

    fn entry(id: &str, at: u64, talk: Option<&str>) -> Value {
        json!({ "id": id, "closedAt": at, "agentKind": talk.map(|_| "codex"), "agentSessionId": talk })
    }

    fn ids(entries: &[Value]) -> Vec<&str> {
        entries.iter().filter_map(id_of).collect()
    }

    #[test]
    fn the_list_survives_a_restart_in_time_order() {
        let (_dir, path) = file();
        let mut record = Record::open(path.clone());
        record.add(vec![entry("b", 20, None), entry("a", 10, None)]).unwrap();
        let reopened = Record::open(path);
        assert_eq!(ids(&reopened.list.entries), ["a", "b"]);
    }

    #[test]
    fn failed_disk_writes_do_not_publish_a_close_or_consume_a_claim() {
        let (dir, path) = file();
        let mut record = Record::open(path.clone());
        record.add(vec![entry("first", 1, Some("a"))]).unwrap();
        let revision = record.list.revision;
        // A regular file in place of a directory makes the real atomic write fail.
        let blocked = dir.path().join("blocked");
        std::fs::write(&blocked, b"x").unwrap();
        record.path = Some(blocked.join("closed-tabs.json"));
        let second = entry("second", 2, Some("b"));
        assert!(record.add(vec![second.clone()]).is_err());
        assert!(record.take(&["first".into()]).is_err());
        assert_eq!(record.list.revision, revision);
        assert_eq!(ids(&record.list.entries), ["first"]);
        record.path = path.clone();
        record.add(vec![second]).unwrap();
        let mut restarted = Record::open(path.clone());
        assert_eq!(ids(&restarted.list.entries), ["first", "second"]);
        assert_eq!(ids(&restarted.take(&["first".into()]).unwrap()), ["first"]);
        assert_eq!(ids(&Record::open(path).list.entries), ["second"]);
    }

    #[test]
    fn skips_only_the_conversation_with_an_unknown_kind() {
        let (dir, _) = file();
        let path = dir.path().join("closed-tabs.json");
        let mut broken = entry("newest", 3, Some("b"));
        broken["agentKind"] = json!("unknown-cli");
        let rows = vec![entry("terminal", 1, None), entry("good", 2, Some("a")), broken];
        std::fs::write(&path, serde_json::to_vec(&rows).unwrap()).unwrap();
        assert_eq!(ids(&Record::open(Some(path)).list.entries), ["terminal", "good"]);
    }

    #[test]
    fn a_broken_record_does_not_take_the_others_with_it() {
        let (dir, _) = file();
        let path = dir.path().join("closed-tabs.json");
        std::fs::write(&path, br#"[7, {"closedAt": 1}, {"id": "kept", "closedAt": 2}]"#).unwrap();
        assert_eq!(ids(&Record::open(Some(path.clone())).list.entries), ["kept"]);
        std::fs::write(&path, b"not json").unwrap();
        assert!(Record::open(Some(path)).list.entries.is_empty());
    }

    fn set_aside_files(dir: &std::path::Path) -> Vec<PathBuf> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|item| item.unwrap().path())
            .filter(|path| path.file_name().unwrap().to_string_lossy().starts_with("closed-tabs.json.unreadable-"))
            .collect()
    }

    #[test]
    fn a_damaged_list_is_kept_when_the_next_close_is_saved() {
        let (dir, _) = file();
        let path = dir.path().join("closed-tabs.json");
        std::fs::write(&path, br#"[{"id": "old""#).unwrap();
        let mut record = Record::open(Some(path.clone()));
        record.add(vec![entry("new", 1, None)]).unwrap();
        assert_eq!(ids(&Record::open(Some(path)).list.entries), ["new"]);
        let kept = set_aside_files(dir.path());
        assert_eq!(kept.len(), 1);
        assert_eq!(std::fs::read(&kept[0]).unwrap(), br#"[{"id": "old""#);
    }

    #[test]
    fn a_list_that_cannot_be_read_is_set_aside_and_a_missing_one_is_not() {
        let (dir, _) = file();
        let path = dir.path().join("closed-tabs.json");
        assert!(Record::open(Some(path.clone())).list.entries.is_empty());
        assert!(set_aside_files(dir.path()).is_empty());
        // Reading a folder fails with something other than "not found".
        std::fs::create_dir(&path).unwrap();
        assert!(Record::open(Some(path.clone())).list.entries.is_empty());
        assert_eq!(set_aside_files(dir.path()).len(), 1);
        assert!(!path.exists());
    }

    #[test]
    fn a_record_is_taken_once() {
        let (_dir, path) = file();
        let mut record = Record::open(path);
        record.add(vec![entry("a", 1, None), entry("b", 2, None)]).unwrap();
        assert_eq!(ids(&record.take(&["b".to_string()]).unwrap()), ["b"]);
        assert!(record.take(&["b".to_string()]).unwrap().is_empty());
        assert_eq!(ids(&record.list.entries), ["a"]);
    }

    #[test]
    fn account_is_part_of_the_conversation_and_invalid_launches_cannot_evict_it() {
        let (_dir, path) = file();
        let with_account = |id: &str, at, account: &str| {
            let mut tab = entry(id, at, Some("same"));
            tab["agentAccountId"] = json!(account);
            tab
        };
        let mut record = Record::open(path.clone());
        record.add(vec![with_account("one", 1, "A"), with_account("two", 2, "B"),
            entry("default", 3, Some("same")), with_account("again", 4, "A")]).unwrap();
        assert_eq!(ids(&record.list.entries), ["two", "default", "again"]);
        for env in [json!({"MYCMUX_LAUNCH_TARGET": 5}), json!({"MYCMUX_LAUNCH_TARGET": "codex", "EXTRA": "x"})] {
            let mut broken = with_account("bad", 5, "A");
            broken["restartEnv"] = env;
            record.list.entries.push(broken);
        }
        record.install(record.list.entries.clone()).unwrap();
        let mut reopened = Record::open(path);
        assert_eq!(ids(&reopened.list.entries), ["two", "default", "again"]);
        assert_eq!(ids(&reopened.take(&["two".into()]).unwrap()), ["two"]);
    }

    #[test]
    fn one_record_per_conversation_and_sixty_in_all() {
        let (_dir, path) = file();
        let mut record = Record::open(path);
        record.add(vec![entry("old", 1, Some("talk"))]).unwrap();
        assert_eq!(ids(&record.add(vec![entry("new", 2, Some("talk"))]).unwrap()), ["old"]);
        assert_eq!(ids(&record.add(vec![entry("stale", 1, Some("talk"))]).unwrap()), ["stale"]);
        assert_eq!(ids(&record.list.entries), ["new"]);
        let many = (0..LIMIT).map(|index| entry(&format!("t{index}"), 10 + index as u64, None)).collect();
        assert_eq!(ids(&record.add(many).unwrap()), ["new"]);
        assert_eq!(record.list.entries.len(), LIMIT);
    }
}
