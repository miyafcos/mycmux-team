//! AI tab names kept per conversation, so that a restart or a reopened
//! conversation starts with the same name without asking the AI again. Only
//! names, times and counts are kept, never the conversation's text.
use crate::util::atomic_write::AtomicWrite;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, PoisonError};
use tauri::{AppHandle, Emitter};

const CHANGED_EVENT: &str = "tab-names-changed";
const LIMIT: usize = 2_000;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TabName {
    pub name: String,
    /// The number added to tell two equal names apart; 0 is none.
    pub number: u32,
    pub project: String,
    pub attribute: String,
    /// The label shown before this one. Filled in here.
    pub previous: String,
    pub named_at: u64,
    pub asked_at: u64,
    /// Pending automatic review in milliseconds. Older files default to none.
    #[serde(skip_serializing_if = "is_zero")]
    pub review_at: u64,
    pub text_at: u64,
    pub count: u64,
    pub counted_to: u64,
    pub passed_run: String,
    pub revision: u64,
}

fn is_zero(value: &u64) -> bool {
    *value == 0
}

impl TabName {
    /// The same form as `formatTabName` on screen.
    fn label(&self) -> String {
        if self.name.is_empty() {
            return String::new();
        }
        let mut label = self.name.clone();
        if self.number > 0 {
            label = format!("{label} {}", self.number);
        }
        if !self.project.is_empty() {
            label = format!("{label} · {}", self.project);
        }
        label
    }

    fn used_at(&self) -> u64 {
        self.named_at.max(self.asked_at).max(self.text_at)
    }
}

pub type TabNames = BTreeMap<String, TabName>;

/// Omitted fields belong to the latest version on disk, possibly from another window.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NameChange {
    name: Option<String>,
    number: Option<u32>,
    project: Option<String>,
    attribute: Option<String>,
    previous: Option<String>,
    named_at: Option<u64>,
    asked_at: Option<u64>,
    review_at: Option<u64>,
    text_at: Option<u64>,
    count: Option<u64>,
    counted_to: Option<u64>,
    passed_run: Option<String>,
    expected_named_at: Option<u64>,
}

impl NameChange {
    fn apply(self, entry: &mut TabName) {
        // A command accepted while the AI was answering wins, even before its event arrives.
        if self.expected_named_at.is_some_and(|stamp| stamp != entry.named_at) {
            return;
        }
        let before = entry.label();
        macro_rules! update {
            ($($field:ident),+) => {
                $(if let Some(value) = self.$field { entry.$field = value; })+
            };
        }
        update!(name, number, project, attribute, named_at, asked_at, review_at, text_at, count, counted_to, passed_run);
        if let Some(previous) = self.previous {
            entry.previous = previous;
        } else if !before.is_empty() && before != entry.label() {
            entry.previous = before;
        }
        entry.revision += 1;
    }
}

struct Store {
    names: TabNames,
    /// None when a file is there but cannot be read: it is not written over.
    path: Option<PathBuf>,
}

impl Store {
    /// A missing or unreadable file starts empty. A broken one is set aside.
    fn open(mut path: Option<PathBuf>) -> Self {
        let mut names = TabNames::new();
        if let Some(file) = path.as_deref() {
            match std::fs::read(file) {
                Ok(bytes) => match serde_json::from_slice(&bytes) {
                    Ok(read) => names = read,
                    Err(error) => {
                        crate::diag_warn!("tab-names", "file is broken: {error}");
                        if std::fs::rename(file, file.with_extension("broken.json")).is_err() {
                            path = None;
                        }
                    }
                },
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    crate::diag_warn!("tab-names", "read failed: {error}");
                    path = None;
                }
            }
        }
        Self { names, path }
    }

    fn put(&mut self, changes: BTreeMap<String, NameChange>) -> Result<TabNames, String> {
        let path = self.path.as_deref().ok_or("Tab name storage unavailable")?;
        let mut names = self.names.clone();
        let mut stored = TabNames::new();
        for (id, change) in changes {
            let entry = names.entry(id.clone()).or_default();
            change.apply(entry);
            stored.insert(id, entry.clone());
        }
        if names.len() > LIMIT {
            let mut oldest: Vec<_> = names.iter().map(|(id, entry)| (entry.used_at(), id.clone())).collect();
            oldest.sort();
            for (_, id) in oldest.into_iter().take(names.len() - LIMIT) {
                names.remove(&id);
            }
        }
        // A failed write must not publish a name or change the next load.
        write(path, &names)?;
        self.names = names;
        Ok(stored)
    }
}

fn write(path: &Path, names: &TabNames) -> Result<(), String> {
    let bytes = serde_json::to_vec(names).map_err(|error| error.to_string())?;
    AtomicWrite::new("tab names", "Failed to install the tab names")
        .create_parents()
        .write_bytes(path, &bytes)
        .map_err(|error| error.to_string())
}

static STORE: Mutex<Option<Store>> = Mutex::new(None);

fn with_store<T>(run: impl FnOnce(&mut Store) -> T) -> T {
    let mut guard = STORE.lock().unwrap_or_else(PoisonError::into_inner);
    run(guard.get_or_insert_with(|| {
        Store::open(crate::test_profile::runtime_dir().ok().map(|dir| dir.join("tab-names.json")))
    }))
}

#[tauri::command]
pub async fn tab_names_load() -> TabNames {
    with_store(|store| store.names.clone())
}

/// Every window hears of the change and applies it to its own tabs.
#[tauri::command]
pub async fn tab_names_save(app: AppHandle, entries: BTreeMap<String, NameChange>) -> Result<TabNames, String> {
    let stored = with_store(|store| store.put(entries))?;
    if !stored.is_empty() {
        let _ = app.emit(CHANGED_EVENT, &stored);
    }
    Ok(stored)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn named(name: &str, at: u64) -> NameChange {
        NameChange {
            name: Some(name.into()), project: Some("ひかりスタ".into()), named_at: Some(at), ..Default::default()
        }
    }

    fn one(id: &str, entry: NameChange) -> BTreeMap<String, NameChange> {
        BTreeMap::from([(id.to_string(), entry)])
    }

    #[test]
    fn another_windows_count_and_late_ai_answer_cannot_revert_a_rename() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab-names.json");
        let mut store = Store::open(Some(path.clone()));
        store.put(one("same", named("古い題", 1))).unwrap();
        let renamed = store.put(one("same", named("動画の編集", 2))).unwrap();
        let count = serde_json::from_str(r#"{"count":3,"countedTo":50,"textAt":4,"passedRun":"run"}"#).unwrap();
        let counted = store.put(one("same", count)).unwrap();
        assert!(counted["same"].revision > renamed["same"].revision);
        let stale = NameChange { expected_named_at: Some(1), ..named("遅れた答え", 3) };
        store.put(one("same", stale)).unwrap();
        let back = Store::open(Some(path)).names;
        assert_eq!(back["same"].name, "動画の編集");
        assert_eq!(back["same"].previous, "古い題 · ひかりスタ");
        assert_eq!((back["same"].count, back["same"].counted_to, back["same"].text_at), (3, 50, 4));
        assert_eq!(back["same"].passed_run, "run");
    }

    #[test]
    fn failure_keeps_the_previous_name_in_memory() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(Some(dir.path().join("tab-names.json")));
        store.put(one("talk", named("前の題", 1))).unwrap();
        store.path = Some(dir.path().join("tab-names.json").join("cannot-write"));
        assert!(store.put(one("talk", named("新しい題", 2))).is_err());
        assert_eq!(store.names["talk"].name, "前の題");
    }

    #[test]
    fn a_name_survives_a_restart_and_keeps_the_one_before() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab-names.json");
        let mut store = Store::open(Some(path.clone()));
        store.put(one("talk", named("国語の動画直し", 1))).unwrap();
        store.put(one("talk", NameChange { number: Some(2), ..named("国語の動画直し", 2) })).unwrap();
        store.put(one("talk", NameChange { count: Some(5), ..Default::default() })).unwrap();
        let back = Store::open(Some(path)).names;
        assert_eq!(back["talk"].label(), "国語の動画直し 2 · ひかりスタ");
        assert_eq!(back["talk"].previous, "国語の動画直し · ひかりスタ");
        assert_eq!(back["talk"].count, 5);
    }

    #[test]
    fn review_time_is_optional_and_changes_with_the_count_and_answer() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab-names.json");
        std::fs::write(&path, r#"{"talk":{"name":"字幕直し","count":2,"askedAt":1000}}"#).unwrap();
        let mut store = Store::open(Some(path.clone()));
        assert_eq!(store.names["talk"].review_at, 0);
        let count = serde_json::from_str(r#"{"count":3,"textAt":3000,"reviewAt":601000}"#).unwrap();
        store.put(one("talk", count)).unwrap();
        let mut back = Store::open(Some(path.clone()));
        let entry = &back.names["talk"];
        assert_eq!((entry.count, entry.text_at, entry.review_at), (3, 3000, 601000));
        let answer = serde_json::from_str(r#"{"askedAt":601000,"reviewAt":0}"#).unwrap();
        back.put(one("talk", answer)).unwrap();
        let saved = Store::open(Some(path)).names;
        assert_eq!(saved["talk"].name, "字幕直し");
        assert_eq!((saved["talk"].asked_at, saved["talk"].review_at), (601000, 0));
    }

    #[test]
    fn the_oldest_entries_go_beyond_the_limit() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = Store::open(Some(dir.path().join("tab-names.json")));
        store.put((0..LIMIT + 3).map(|i| (format!("talk-{i}"), named("直し", i as u64 + 1))).collect()).unwrap();
        assert_eq!(store.names.len(), LIMIT);
        assert!(!store.names.contains_key("talk-2"));
        assert!(store.names.contains_key("talk-3"));
    }

    #[test]
    fn a_broken_file_starts_empty_and_is_set_aside() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tab-names.json");
        std::fs::write(&path, "{ broken").unwrap();
        let mut store = Store::open(Some(path.clone()));
        assert!(store.names.is_empty());
        assert!(dir.path().join("tab-names.broken.json").exists());
        store.put(one("talk", named("請求書の直し", 1))).unwrap();
        assert_eq!(Store::open(Some(path)).names.len(), 1);
    }

    #[test]
    fn a_file_that_cannot_be_read_is_not_written_over() {
        let dir = tempfile::tempdir().unwrap();
        // A folder in the file's place: reading it fails with something else than "not found".
        let path = dir.path().join("tab-names.json");
        std::fs::create_dir(&path).unwrap();
        let store = Store::open(Some(path));
        assert!(store.names.is_empty() && store.path.is_none());
    }
}
