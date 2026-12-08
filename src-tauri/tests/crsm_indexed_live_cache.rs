use crsm_core::cache::{cache_path, file_stamp, load_cache, stamp_key};
use crsm_core::path_norm::claude_session_path;
use crsm_core::{list_all_sessions, AgentKind, ListOptions, SessionEntry};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

#[derive(Default, Debug, PartialEq, Eq)]
struct Reads {
    opens: usize,
    calls: usize,
    bytes: usize,
}

#[derive(Default)]
struct Meter {
    files: HashMap<PathBuf, Reads>,
    append_at_eof: Option<(PathBuf, String)>,
}

static METER: LazyLock<Mutex<Meter>> = LazyLock::new(|| Mutex::new(Meter::default()));

struct MeteredFile {
    path: PathBuf,
    file: File,
}

fn append(path: &Path, row: &str) {
    OpenOptions::new().append(true).open(path).unwrap().write_all(row.as_bytes()).unwrap();
}

impl Read for MeteredFile {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let count = self.file.read(buffer)?;
        let mut meter = METER.lock().unwrap();
        let reads = meter.files.entry(self.path.clone()).or_default();
        reads.calls += 1;
        reads.bytes += count;
        if count == 0 && meter.append_at_eof.as_ref().is_some_and(|(path, _)| path == &self.path) {
            let (path, row) = meter.append_at_eof.take().unwrap();
            append(&path, &row);
        }
        Ok(count)
    }
}

fn metered_open(path: &Path) -> io::Result<Box<dyn Read + Send>> {
    let path = path.to_owned();
    let file = File::open(&path)?;
    METER.lock().unwrap().files.entry(path.clone()).or_default().opens += 1;
    Ok(Box::new(MeteredFile { path, file }))
}

fn take_reads(path: &Path) -> Reads {
    METER.lock().unwrap().files.remove(path).unwrap_or_default()
}

fn assert_scanned_once(path: &Path) {
    let reads = take_reads(path);
    assert_eq!(reads.opens, 1, "{path:?}: {reads:?}");
    assert!(reads.calls > 0 && reads.bytes > 0, "{path:?}: {reads:?}");
}

fn write(path: &Path, content: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, content).unwrap();
}

fn index_row(cwd: &str, label: &str) -> String {
    format!("{}\n", json!({
        "session_id": "indexed", "cwd": cwd, "first_message": label,
        "timestamp": "2026-12-02T00:00:00Z",
    }))
}

fn claude_row(id: &str, role: &str, text: &str) -> String {
    format!("{}\n", json!({
        "sessionId": id, "type": role, "timestamp": "2026-12-02T00:00:01Z",
        "message": {"role": role, "content": [{"type": "text", "text": text}]},
    }))
}

// Rewrites the cache the way v0.90.17 stored it: stamps without the sub-second
// time and the file identity.
fn strip_new_stamp_fields(home: &Path) {
    let path = cache_path(home);
    let mut cache: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    for stamp in cache["file_stamps"].as_object_mut().unwrap().values_mut() {
        let stamp = stamp.as_object_mut().unwrap();
        stamp.remove("identity");
        stamp.remove("mtime_subsec_ns");
    }
    fs::write(&path, cache.to_string()).unwrap();
}

fn rescan() -> Vec<SessionEntry> {
    list_all_sessions(&ListOptions { refresh: true, use_cache: true }).unwrap()
}

fn indexed(entries: &[SessionEntry]) -> &SessionEntry {
    let rows: Vec<_> = entries.iter().filter(|entry| entry.kind == AgentKind::Claude).collect();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].id, "indexed");
    assert_eq!(rows[0].source, "claude-index");
    rows[0]
}

fn other_providers(entries: &[SessionEntry]) -> Vec<Value> {
    let mut rows: Vec<_> = entries.iter().filter(|entry| entry.kind != AgentKind::Claude).collect();
    rows.sort_by_key(|entry| entry.kind.as_str());
    rows.into_iter().map(|entry| serde_json::to_value(entry).unwrap()).collect()
}

// Cargo runs this integration test in its own process; the fixture home and
// the installed reader are never shared with other test binaries.
#[test]
fn indexed_claude_transcripts_are_reused_and_concurrent_appends_do_not_certify_old_results() {
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path();
    std::env::set_var("CRSM_HOME", home);
    crsm_core::set_transcript_reader(metered_open);

    let repo = home.join("repo");
    let cwd = repo.to_str().unwrap();
    let live = claude_session_path(home, cwd, "indexed");
    let alias = claude_session_path(home, home.join("other-repo").to_str().unwrap(), "indexed");
    let index = home.join(".claude/session-archive/index.jsonl");
    let hybrid = home.join(".claude-codex/config/projects/repo/hybrid.jsonl");
    let codex = home.join(".codex/sessions/2026/12/02/rollout.jsonl");
    let initial_live = claude_row("indexed", "assistant", "A long preview from the indexed live transcript.");
    write(&live, &initial_live);
    write(&alias, &claude_row("indexed", "user", "A different path with the same conversation ID."));
    write(&index, &index_row(cwd, "Archive title"));
    write(&hybrid, &claude_row("hybrid", "user", "Claude Codex fixture user message."));
    write(&codex, &format!("{}\n{}\n",
        json!({"type": "session_meta", "payload": {"id": "codex", "cwd": cwd}}),
        json!({"type": "response_item", "payload": {
            "type": "message", "role": "user", "content": [{"type": "input_text", "text": "Codex fixture user message."}],
        }}),
    ));
    let files = [&live, &alias, &index, &hybrid, &codex];
    let cold = rescan();
    assert!(!indexed(&cold).has_user_messages);
    assert!(indexed(&cold).preview.contains("indexed live transcript"));
    assert_eq!(indexed(&cold).transcript_path.as_deref(), Some(live.as_path()));
    let expected_other = other_providers(&cold);
    assert_eq!(expected_other.len(), 2);
    assert!(expected_other.iter().all(|entry| entry["has_user_messages"] == json!(true)));
    for path in files { assert_scanned_once(path); }

    let warm = rescan();
    assert_eq!(serde_json::to_value(indexed(&warm)).unwrap(), serde_json::to_value(indexed(&cold)).unwrap());
    assert_eq!(other_providers(&warm), expected_other);
    for path in files { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }

    write(&index, &index_row(cwd, "New index title"));
    let rewritten = rescan();
    assert_eq!(indexed(&rewritten).label, "New index title");
    assert_eq!(indexed(&rewritten).preview, indexed(&cold).preview);
    assert_eq!(indexed(&rewritten).has_user_messages, indexed(&cold).has_user_messages);
    assert_eq!(other_providers(&rewritten), expected_other);
    assert_scanned_once(&index);
    for path in [&live, &alias, &hybrid, &codex] { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }

    append(&live, &claude_row("indexed", "user", "A real user message appended after the first scan."));
    let appended = rescan();
    assert!(indexed(&appended).has_user_messages);
    assert!(indexed(&appended).preview.contains("appended after the first scan"));
    assert_scanned_once(&live);
    assert_eq!(take_reads(&index), Reads::default());

    let replacement = live.with_extension("replacement");
    write(&replacement, &claude_row("indexed", "assistant", "S"));
    fs::rename(&replacement, &live).unwrap();
    let replaced = rescan();
    assert!(!indexed(&replaced).has_user_messages);
    assert_eq!(indexed(&replaced).preview, "New index title");
    assert_scanned_once(&live);
    assert_eq!(take_reads(&index), Reads::default());

    let old_cache_path = cache_path(home);
    let mut old: Value = serde_json::from_slice(&fs::read(&old_cache_path).unwrap()).unwrap();
    let object = old.as_object_mut().unwrap();
    object.remove("claude_index_previews");
    object.remove("claude_hidden_live_entries");
    for stamp in object["file_stamps"].as_object_mut().unwrap().values_mut() {
        let stamp = stamp.as_object_mut().unwrap();
        stamp.remove("identity");
        stamp.remove("mtime_subsec_ns");
    }
    fs::write(&old_cache_path, old.to_string()).unwrap();
    assert_eq!(load_cache(home).unwrap().entries.len(), 3);
    let migrated = rescan();
    assert_eq!(other_providers(&migrated), expected_other);
    assert_eq!(serde_json::to_value(indexed(&migrated)).unwrap(), serde_json::to_value(indexed(&replaced)).unwrap());
    // The index and the two live transcripts that it absorbed had nothing cached.
    // The files that did have a cached result are matched by length and
    // millisecond time alone and are not read again.
    for path in [&index, &live, &alias] { assert_scanned_once(path); }
    for path in [&hybrid, &codex] { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }
    // The scan stored complete stamps, so the next scan compares every field.
    let upgraded = load_cache(home).unwrap();
    for path in files {
        assert_eq!(upgraded.file_stamps[&stamp_key(path)], file_stamp(path).unwrap(), "{path:?}");
    }
    let settled = rescan();
    assert_eq!(other_providers(&settled), expected_other);
    for path in files { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }

    write(&live, &initial_live);
    let before = file_stamp(&live).unwrap();
    METER.lock().unwrap().append_at_eof = Some((live.clone(), claude_row("indexed", "user", "Appended while the old bytes were being scanned.")));
    let racing = rescan();
    assert!(!indexed(&racing).has_user_messages);
    assert!(!indexed(&racing).preview.contains("Appended while"));
    assert_scanned_once(&live);
    let cached = load_cache(home).unwrap();
    assert_eq!(cached.file_stamps[&stamp_key(&live)], before);
    assert_ne!(file_stamp(&live).unwrap(), before);
    let next = rescan();
    assert!(indexed(&next).has_user_messages);
    assert!(indexed(&next).preview.contains("Appended while"));
    assert_scanned_once(&live);
    assert_eq!(other_providers(&next), expected_other);
    for path in [&index, &alias, &hybrid, &codex] { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }

    // A v0.90.17 stamp still notices a change in length ...
    strip_new_stamp_fields(home);
    append(&hybrid, &claude_row("hybrid", "user", "Appended after the old stamp was written."));
    rescan();
    assert_scanned_once(&hybrid);
    for path in [&index, &live, &alias, &codex] { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }
    assert_eq!(load_cache(home).unwrap().file_stamps[&stamp_key(&hybrid)], file_stamp(&hybrid).unwrap());

    // ... and in the modification time when the length is the same.
    strip_new_stamp_fields(home);
    let text = fs::read_to_string(&codex).unwrap();
    let edited = text.replace("user message.", "user messagX.");
    assert_eq!(edited.len(), text.len());
    fs::write(&codex, edited).unwrap();
    let later = SystemTime::now() + Duration::from_secs(5);
    OpenOptions::new().write(true).open(&codex).unwrap().set_modified(later).unwrap();
    rescan();
    assert_scanned_once(&codex);
    for path in [&index, &live, &alias, &hybrid] { assert_eq!(take_reads(path), Reads::default(), "{path:?}"); }
    assert_eq!(load_cache(home).unwrap().file_stamps[&stamp_key(&codex)], file_stamp(&codex).unwrap());
}
