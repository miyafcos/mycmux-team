//! The records on disk, read for the seats: what the CLIs added since the last
//! time, and nothing twice.

use super::seat_event::SeatCli;
use super::seat_hub::{cli_of, ConversationKey};
use super::seat_worker::{codex_start_time, ChildNews, NewRows, Records};
use crate::livebrief::record_lookup::{find_record, RecordMiss};
use crate::livebrief::seat_reader::{CodexChildReader, SeatReader};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

/// Looking for a record walks folders. One that is not there is looked for less
/// and less often, unless its conversation is at work.
const LOOK_MS: u64 = 1_000;
const LOOK_AT_MOST_MS: u64 = 30_000;

#[derive(Default)]
pub(super) struct RecordFiles {
    found: HashMap<ConversationKey, SeatReader>,
    candidates: HashMap<ConversationKey, SeatReader>,
    missing: HashMap<ConversationKey, Missing>,
    /// The Codex children by their own key, each with its parent's.
    children: HashMap<ConversationKey, (ConversationKey, CodexChildReader)>,
}

struct Missing {
    /// The conversation on the screen: this one, or its parent.
    shown: ConversationKey,
    looked_at: u64,
    wait: u64,
}

impl RecordFiles {
    fn look_for(&mut self, key: &ConversationKey, shown: &ConversationKey, now: u64, running: bool) -> Option<PathBuf> {
        self.search(key, shown, now, running, || locate(key))
    }

    pub(super) fn search<T>(
        &mut self,
        key: &ConversationKey,
        shown: &ConversationKey,
        now: u64,
        running: bool,
        find: impl FnOnce() -> Option<T>,
    ) -> Option<T> {
        let missing =
            self.missing.entry(key.clone()).or_insert_with(|| Missing { shown: shown.clone(), looked_at: 0, wait: 0 });
        let wait = if running { missing.wait.min(LOOK_MS) } else { missing.wait };
        if now.saturating_sub(missing.looked_at) < wait {
            return None;
        }
        (missing.looked_at, missing.wait) = (now, (wait * 2).clamp(LOOK_MS, LOOK_AT_MOST_MS));
        let found = find()?;
        self.missing.remove(key);
        Some(found)
    }

    fn reader(&mut self, key: &ConversationKey, now: u64, running: bool) -> Option<&mut SeatReader> {
        if !self.found.contains_key(key) {
            let path = self.look_for(key, key, now, running)?;
            let reader = match cli_of(&key.kind)? {
                SeatCli::Grok => SeatReader::grok_events(&path),
                SeatCli::Claude | SeatCli::Codex => SeatReader::new(path),
            };
            self.found.insert(key.clone(), reader);
        }
        self.found.get_mut(key)
    }
}

impl Records for RecordFiles {
    fn look_again(&mut self) {
        self.missing.clear();
        for reader in self.found.values_mut().chain(self.candidates.values_mut()) {
            reader.look_again();
        }
        for (_, reader) in self.children.values_mut() {
            reader.look_again();
        }
    }

    fn read(&mut self, key: &ConversationKey, now: u64, running: bool) -> Option<NewRows> {
        self.candidates.remove(key);
        let read = self.reader(key, now, running)?.read(now);
        match read {
            Ok(read) => {
                self.missing.remove(key);
                Some(NewRows {
                    rows: read.lines.into_iter().map(|line| line.row).collect(),
                    whole: read.whole,
                    restarted: read.restarted,
                })
            }
            // Keep the cursor even across a move. The reader checks the old anchor.
            Err(error) => {
                if error.kind() == std::io::ErrorKind::NotFound {
                    if let Some(path) = self.look_for(key, key, now, running) {
                        let path = if key.kind == "grok" { path.with_file_name("events.jsonl") } else { path };
                        self.found.get_mut(key)?.relocate(path);
                    }
                }
                None
            }
        }
    }

    fn latest_codex_start(&mut self, key: &ConversationKey, now: u64) -> Option<u64> {
        if !self.candidates.contains_key(key) {
            // Continue from the previous CLI's last read. A newly bound tab starts fresh.
            let reader = self.reader(key, now, true)?;
            let fresh = SeatReader::new(reader.path().to_owned());
            let candidate = std::mem::replace(reader, fresh);
            self.candidates.insert(key.clone(), candidate);
        }
        match self.candidates.get_mut(key)?.read_codex_starts(now) {
            Ok(read) => read.lines.iter().rev().find_map(|line| codex_start_time(&line.row)),
            Err(error) => {
                if error.kind() == std::io::ErrorKind::NotFound {
                    self.candidates.remove(key);
                    self.found.remove(key);
                }
                None
            }
        }
    }

    fn child_news(&mut self, parent: &ConversationKey, id: &str, now: u64, asking: bool) -> Result<Option<ChildNews>, ()> {
        let key = ConversationKey { id: id.to_string(), ..parent.clone() };
        if !self.children.contains_key(&key) {
            let path = self.look_for(&key, parent, now, asking).ok_or(())?;
            self.children.insert(key.clone(), (parent.clone(), CodexChildReader::new(id.to_string(), path)));
        }
        let (_, reader) = self.children.get_mut(&key).ok_or(())?;
        let news = reader.read(now).map_err(|_| ())?;
        Ok(news.map(|child| ChildNews { ended: child.ended, answered_at: child.answered_at }))
    }

    fn keep_only(&mut self, shown: &HashSet<ConversationKey>) {
        self.found.retain(|key, _| shown.contains(key));
        self.candidates.retain(|key, _| shown.contains(key));
        self.children.retain(|_, (parent, _)| shown.contains(parent));
        self.missing.retain(|_, missing| shown.contains(&missing.shown));
    }
}

/// An account that is no longer registered can have left the record in the usual
/// place, and of two copies the one written last is the one in use.
fn locate(key: &ConversationKey) -> Option<PathBuf> {
    let path = match find_record(&key.kind, key.account_id.as_deref(), &key.id) {
        Err(RecordMiss::AccountMissing) => find_record(&key.kind, None, &key.id).ok(),
        Err(RecordMiss::Ambiguous) => crate::livebrief::locate_transcript_cached(&key.kind, &key.id),
        found => found.ok(),
    };
    path.filter(|path| path.extension().is_some_and(|extension| extension == "jsonl"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn probing_for_codex_starts_leaves_the_whole_record_for_the_next_tab() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let key = ConversationKey { kind: "codex".into(), id: "picker".into(), account_id: None };
        let mut files = RecordFiles::default();
        let start = r#"{"timestamp":"2026-01-01T00:00:00Z","type":"event_msg","payload":{"type":"task_started"}}"#;
        let end = r#"{"type":"event_msg","payload":{"type":"task_complete"}}"#;
        fs::write(&path, format!("{start}\n{end}\n")).unwrap();
        files.found.insert(key.clone(), SeatReader::new(path.clone()));
        assert_eq!(files.read(&key, 10, true).unwrap().rows.len(), 2);
        assert_eq!(files.latest_codex_start(&key, 20), None);
        fs::write(&path, format!("{start}\n{end}\n{start}\n")).unwrap();
        assert!(files.latest_codex_start(&key, 30).is_some());
        assert_eq!(files.latest_codex_start(&key, 40), None);
        let rows = files.read(&key, 50, true).unwrap().rows;
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1]["payload"]["type"], "task_complete");
        assert!(files.read(&key, 60, true).unwrap().rows.is_empty());
    }

    #[test]
    fn an_unreadable_record_keeps_its_cursor_until_it_can_be_read_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("talk.jsonl");
        let backup = dir.path().join("aside");
        let key = ConversationKey { kind: "codex".into(), id: "test".into(), account_id: None };
        let mut files = RecordFiles::default();
        fs::write(&path, "{\"n\":1}\n").unwrap();
        files.found.insert(key.clone(), SeatReader::new(path.clone()));
        assert_eq!(files.read(&key, 10, true).unwrap().rows.len(), 1);
        fs::rename(&path, &backup).unwrap();
        fs::create_dir(&path).unwrap();
        assert!(files.read(&key, 20, true).is_none());
        fs::rename(&path, dir.path().join("unavailable")).unwrap();
        fs::rename(&backup, &path).unwrap();
        fs::write(&path, "{\"n\":1}\n{\"n\":2}\n").unwrap();
        let new = files.read(&key, 30, true).unwrap();
        assert_eq!(new.rows, [serde_json::json!({"n": 2})]);
        assert!(!new.restarted);
        files.look_again();
        assert!(files.read(&key, 40, true).unwrap().rows.is_empty());
    }
}
