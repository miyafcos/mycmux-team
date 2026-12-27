//! Keep the visible rows separate from crsm's much larger scan index.

use super::{grok, SessionRow};
use crate::util::atomic_write::AtomicWrite;
use crsm_core::cache::{cache_path, file_stamp, FileStamp};
use serde::{Deserialize, Serialize};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};

const VERSION: u8 = 1;

#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct SessionSnapshot {
    pub sessions: Vec<SessionRow>,
    pub grok: Option<Vec<grok::Session>>,
    pub generated_at_ms: i64,
    #[serde(skip)]
    pub source_changed: bool,
}

impl SessionSnapshot {
    pub(crate) fn new(sessions: Vec<SessionRow>, generated_at_ms: i64) -> Self {
        Self { sessions, grok: None, generated_at_ms, source_changed: false }
    }
}

#[derive(Serialize, Deserialize)]
struct Stored<T> {
    version: u8,
    source: Option<FileStamp>,
    snapshot: T,
}

pub(crate) fn path(home: &Path) -> PathBuf {
    crate::test_profile::runtime_dir_from(home.to_owned()).join("session-list/list-v1.json")
}

pub(crate) fn source_stamp(home: &Path) -> Option<FileStamp> {
    file_stamp(&cache_path(home))
}

fn read(home: &Path) -> Option<SessionSnapshot> {
    let bytes = std::fs::read(path(home)).ok()?;
    let stored: Stored<SessionSnapshot> = serde_json::from_slice(&bytes).ok()?;
    let mut snapshot = stored.snapshot;
    if stored.version != VERSION || snapshot.sessions.iter().any(|row| !row.entry.has_user_messages) {
        return None;
    }
    // A standalone crsm can replace its index while this app is closed.
    snapshot.source_changed = stored.source != source_stamp(home);
    Some(snapshot)
}

pub(crate) fn load(
    home: &Path,
    import: impl FnOnce(&Path) -> Option<SessionSnapshot>,
) -> Option<SessionSnapshot> {
    let mut snapshot = if let Some(snapshot) = read(home) {
        snapshot
    } else {
        let stamp = source_stamp(home);
        let mut snapshot = import(home)?;
        // A cache write failure must not hide a usable list.
        if write(home, stamp.clone(), &snapshot).is_err() {
            snapshot.source_changed = stamp != source_stamp(home);
        }
        snapshot
    };
    // The store may have become a link since the last scan.
    if grok::sessions_root(home).is_none() {
        snapshot.grok = None;
    } else if snapshot.grok.is_none() {
        // A recent schema 7 import still needs its first Grok scan.
        snapshot.source_changed = true;
    }
    Some(snapshot)
}

pub(crate) fn write(
    home: &Path,
    source: Option<FileStamp>,
    snapshot: &SessionSnapshot,
) -> Result<(), String> {
    let stored = Stored { version: VERSION, source, snapshot };
    AtomicWrite::new("session list", "replace session list")
        .create_parents()
        .write_before_install(
            &path(home),
            |file| {
                let mut writer = BufWriter::new(file);
                serde_json::to_writer(&mut writer, &stored).map_err(|error| error.to_string())?;
                writer.flush().map_err(|error| error.to_string())
            },
            || {
                if stored.source != source_stamp(home) {
                    return Err("session index changed during update".into());
                }
                Ok(())
            },
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crsm_core::cache::{cache_path, save_cache, CacheFile};
    use crsm_core::{AgentKind, SessionEntry};
    use std::fs;

    fn sample(index: usize) -> SessionRow {
        SessionEntry {
            kind: AgentKind::Codex,
            id: format!("sample-{index}"),
            cwd: "/project".into(),
            label: "example".into(),
            preview: format!("{}needle-{index} {}", "begin ".repeat(80), "more ".repeat(20)),
            last_activity: chrono::Utc::now(),
            started_at: None,
            source: "codex-jsonl".into(),
            source_path: "example.jsonl".into(),
            transcript_path: Some("example.jsonl".into()),
            summary_file: None,
            files_modified: vec![],
            incomplete_tasks: vec![],
            has_user_messages: true,
        }.into()
    }

    #[test]
    fn restart_reads_the_visible_rows_without_the_provider_cache_or_a_rescan() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        fs::create_dir_all(cache_path(root).parent().unwrap()).unwrap();
        fs::write(cache_path(root), b"not a provider snapshot").unwrap();
        let snapshot = SessionSnapshot::new((0..5900).map(sample).collect(), 1234);
        write(root, source_stamp(root), &snapshot).unwrap();
        drop(snapshot);

        let start = std::time::Instant::now();
        let loaded = load(root, |_| panic!("a warm list must not read the provider cache")).unwrap();
        eprintln!("5900 cached session rows read in {:?}", start.elapsed());
        assert_eq!(loaded.sessions.len(), 5900);
        assert_eq!(loaded.generated_at_ms, 1234);
        assert!(!loaded.source_changed);
        assert!(loaded.sessions[5899].entry.preview.contains("needle-5899"));
        assert_eq!(fs::read(cache_path(root)).unwrap(), b"not a provider snapshot");
    }

    #[test]
    fn an_external_refresh_marks_the_last_good_rows_for_revalidation() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let mut source = CacheFile::empty();
        source.entries.push(sample(1).entry);
        save_cache(root, &source).unwrap();
        let snapshot = SessionSnapshot::new(vec![sample(1)], 123);
        let stamp = source_stamp(root);
        write(root, stamp.clone(), &snapshot).unwrap();
        source.entries.clear();
        save_cache(root, &source).unwrap();
        let previous = load(root, |_| panic!("do not block on the external writer")).unwrap();
        assert!(previous.source_changed);
        assert_eq!(previous.sessions[0].entry.id, "sample-1");
        assert!(write(root, stamp, &snapshot).is_err());
        assert!(crsm_core::cache::load_cache(root).unwrap().entries.is_empty());
    }

    #[test]
    fn malformed_or_incompatible_lists_are_rebuilt_and_an_empty_result_is_valid() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let file = path(root);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        for invalid in [b"{".as_slice(), br#"{"version":0,"source":null,"snapshot":{"sessions":[],"generated_at_ms":1}}"#] {
            fs::write(&file, invalid).unwrap();
            let rebuilt = load(root, |_| Some(SessionSnapshot::new(vec![], 4321))).unwrap();
            assert_eq!(rebuilt.generated_at_ms, 4321);
            let loaded = load(root, |_| panic!("valid empty snapshots are reusable")).unwrap();
            assert!(loaded.sessions.is_empty());
            assert_eq!(loaded.generated_at_ms, 4321);
        }
    }
}
