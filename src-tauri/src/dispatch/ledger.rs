use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};

use super::DispatchEntry;

const STALL_MINUTES: f64 = 5.0;

/// Statuses after which a dispatch no longer has a pane to watch. Mirrors
/// `INACTIVE_STATUSES` in session-dispatch's dispatch_ledger.py and
/// `INACTIVE_DISPATCH_STATUSES` in dispatchWatchdogStore.ts. Checking only
/// closed/abandoned let 96 finished rows (mostly `lost`) raise watch toasts.
pub const INACTIVE_STATUSES: [&str; 5] = ["closed", "done-verified-closed", "abandoned", "fallback-inline", "lost"];

pub fn is_inactive_status(status: Option<&str>) -> bool {
    status.is_some_and(|status| INACTIVE_STATUSES.contains(&status))
}

pub fn slugify_cwd(cwd: &str) -> String {
    cwd.chars()
        .map(|character| if character.is_ascii_alphanumeric() { character } else { '-' })
        .collect()
}

pub fn ledger_path() -> Option<PathBuf> {
    std::env::var_os("DISPATCH_LEDGER")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude").join("dispatch").join("ledger.jsonl")))
}

/// Conversation folders of the children this scan can read. Codex, Grok and
/// agy keep theirs in other layouts, so their activity stays unknown.
pub struct ProjectRoots {
    pub claude: Option<PathBuf>,
    pub claude_codex: Option<PathBuf>,
}

impl ProjectRoots {
    fn for_target(&self, target: Option<&str>) -> Option<&Path> {
        // The ledger writer may follow the CLI name with a model and effort.
        let kind = target.unwrap_or("").split_whitespace().next().unwrap_or("").to_ascii_lowercase();
        match kind.as_str() {
            // Rows written before the target was recorded are Claude children.
            "" | "claude" | "claude-resume" => self.claude.as_deref(),
            "claude-codex" | "claude-codex-resume" | "claude-codex-open" | "fcc" | "fcc-claude" => self.claude_codex.as_deref(),
            _ => None,
        }
    }
}

fn optional_string(record: &Map<String, Value>, key: &str) -> Option<String> {
    record.get(key).and_then(Value::as_str).map(ToOwned::to_owned)
}

fn mtime_ms(path: &Path) -> Option<u64> {
    path.metadata().ok()?.modified().ok()?.duration_since(UNIX_EPOCH).ok().map(|value| value.as_millis() as u64)
}

fn has_file(dir: Option<&str>, name: &str) -> (bool, Option<u64>) {
    let Some(dir) = dir else { return (false, None); };
    let path = Path::new(dir).join(name);
    (path.is_file(), mtime_ms(&path))
}

pub fn load_entries(path: &Path) -> io::Result<BTreeMap<String, Map<String, Value>>> {
    if !path.exists() {
        return Ok(BTreeMap::new());
    }
    let bytes = fs::read(path)?;
    let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(&bytes);
    let mut entries: BTreeMap<String, Map<String, Value>> = BTreeMap::new();
    for raw_line in bytes.split(|byte| *byte == b'\n') {
        let Ok(line) = std::str::from_utf8(raw_line) else { continue; };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(Value::Object(record)) = serde_json::from_str::<Value>(trimmed) else { continue; };
        let Some(slug) = optional_string(&record, "slug").filter(|value| !value.is_empty()) else { continue; };
        entries.entry(slug).and_modify(|current| current.extend(record.clone())).or_insert(record);
    }
    Ok(entries)
}

pub fn session_activity(projects: &Path, cwd: Option<&str>, now: SystemTime) -> (Option<String>, f64, Option<u64>) {
    let Some(cwd) = cwd.filter(|value| !value.is_empty()) else { return (None, -1.0, None); };
    let project_dir = projects.join(slugify_cwd(cwd));
    let Ok(read_dir) = fs::read_dir(project_dir) else { return (None, -1.0, None); };
    let mut newest: Option<(String, SystemTime)> = None;
    for entry in read_dir.flatten() {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("jsonl") {
            continue;
        }
        let Ok(modified) = entry.metadata().and_then(|metadata| metadata.modified()) else { continue; };
        if newest.as_ref().is_none_or(|(_, current)| modified > *current) {
            newest = Some((entry.file_name().to_string_lossy().into_owned(), modified));
        }
    }
    let Some((name, modified)) = newest else { return (None, -1.0, None); };
    let age = now.duration_since(modified).unwrap_or_default().as_secs_f64() / 60.0;
    // Age clamps to zero if the clock moves back. Keep the file identity across that jump.
    let mtime = modified.duration_since(UNIX_EPOCH).ok().map(|value| value.as_millis() as u64);
    (Some(name), age, mtime)
}

fn live_state(status: Option<&str>, has_done: bool, has_ask: bool, rate_limited: bool, log_unknown: bool, log_age: f64) -> String {
    if status == Some("closed") {
        "CLOSED".to_owned()
    } else if has_done {
        if status == Some("open") { "DONE_NEEDS_REVIEW".to_owned() } else { "DONE".to_owned() }
    } else if has_ask {
        "ASK".to_owned()
    } else if rate_limited {
        "RATE_LIMITED".to_owned()
    } else if log_unknown {
        "UNKNOWN".to_owned()
    } else if log_age < 0.0 {
        "NO_LOG".to_owned()
    } else if log_age <= STALL_MINUTES {
        "RUNNING".to_owned()
    } else {
        "STALL".to_owned()
    }
}

fn entry_from_record(record: Map<String, Value>, roots: &ProjectRoots, rate_limited_sessions: &HashSet<String>, now: SystemTime) -> DispatchEntry {
    let slug = optional_string(&record, "slug").unwrap_or_default();
    let dir = optional_string(&record, "dir");
    let cwd = optional_string(&record, "cwd");
    let status = optional_string(&record, "status");
    let (has_done, done_mtime_ms) = has_file(dir.as_deref(), "DONE.md");
    let (has_ask, ask_mtime_ms) = has_file(dir.as_deref(), "ASK.md");
    let (has_verdict, verdict_mtime_ms) = has_file(dir.as_deref(), "VERDICT.md");
    let target = optional_string(&record, "target");
    let projects = roots.for_target(target.as_deref());
    let session_log_unknown = projects.is_none();
    let (session_log_name, session_log_age_minutes, session_log_mtime_ms) = match projects {
        Some(projects) => session_activity(projects, cwd.as_deref(), now),
        None => (None, -1.0, None),
    };
    let tab_session_id = optional_string(&record, "tab_session_id");
    let rate_limited = tab_session_id.as_ref().is_some_and(|session_id| rate_limited_sessions.contains(session_id));
    DispatchEntry {
        slug,
        label: optional_string(&record, "label"), dir: dir.clone(), cwd,
        tab_session_id, tab_id: optional_string(&record, "tab_id"),
        target, status: status.clone(), verify: optional_string(&record, "verify"),
        workstream: optional_string(&record, "workstream"), stage: optional_string(&record, "stage"), ts: optional_string(&record, "ts"),
        has_done, has_ask, has_verdict, done_mtime_ms, ask_mtime_ms, verdict_mtime_ms,
        dir_mtime_ms: dir.as_deref().and_then(|value| mtime_ms(Path::new(value))),
        session_log_name, session_log_age_minutes, session_log_mtime_ms, session_log_unknown,
        live_state: live_state(status.as_deref(), has_done, has_ask, rate_limited, session_log_unknown, session_log_age_minutes),
    }
}

pub fn scan_with_rate_limited_sessions(path: &Path, roots: &ProjectRoots, rate_limited_sessions: &HashSet<String>) -> io::Result<Vec<DispatchEntry>> {
    let now = SystemTime::now();
    let mut entries: Vec<_> = load_entries(path)?.into_values().map(|record| entry_from_record(record, roots, rate_limited_sessions, now)).collect();
    entries.sort_by(|left, right| left.ts.cmp(&right.ts));
    Ok(entries)
}

pub fn scan(path: &Path, roots: &ProjectRoots) -> io::Result<Vec<DispatchEntry>> {
    scan_with_rate_limited_sessions(path, roots, &HashSet::new())
}

pub fn scan_default_with_rate_limited_sessions(rate_limited_sessions: &HashSet<String>) -> io::Result<Vec<DispatchEntry>> {
    let Some(path) = ledger_path() else { return Ok(Vec::new()); };
    let roots = ProjectRoots {
        claude: crate::test_profile::agent_projects_dir("claude"),
        claude_codex: crate::test_profile::agent_projects_dir("claude-codex"),
    };
    scan_with_rate_limited_sessions(&path, &roots, rate_limited_sessions)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn write(path: &Path, bytes: &[u8]) { fs::write(path, bytes).unwrap(); }

    #[test]
    fn slugify_matches_python_regex() {
        assert_eq!(slugify_cwd(r"C:\Users\example\work"), "C--Users-example-work");
        // python: re.sub(r"[^A-Za-z0-9]", "-", cwd) replaces each non-ASCII-alphanumeric
        // code point with one hyphen, so the 8 code points collapse to "C" + 7 hyphens.
        assert_eq!(slugify_cwd(r"C:\仕事\算数"), "C-------");
        assert_eq!(slugify_cwd("a/b.c_1"), "a-b-c-1");
    }

    #[test]
    fn load_merges_last_record_and_skips_bad_lines_bom_and_invalid_utf8() {
        let temp = tempdir().unwrap(); let ledger = temp.path().join("ledger.jsonl");
        write(&ledger, b"\xef\xbb\xbf{\"slug\":\"one\",\"status\":\"open\",\"label\":\"first\"}\nnot json\n\xff\xfe\n{\"slug\":\"one\",\"stage\":\"build\"}\n{\"slug\":\"one\",\"label\":\"last\"}\n");
        let entries = load_entries(&ledger).unwrap(); let one = entries.get("one").unwrap();
        assert_eq!(optional_string(one, "status").as_deref(), Some("open"));
        assert_eq!(optional_string(one, "stage").as_deref(), Some("build"));
        assert_eq!(optional_string(one, "label").as_deref(), Some("last"));
    }

    #[test]
    fn live_state_covers_all_branches() {
        assert_eq!(live_state(Some("closed"), false, false, true, false, 0.0), "CLOSED");
        assert_eq!(live_state(Some("open"), true, false, true, false, 0.0), "DONE_NEEDS_REVIEW");
        assert_eq!(live_state(Some("done"), true, false, true, false, 0.0), "DONE");
        assert_eq!(live_state(Some("open"), false, true, true, false, 0.0), "ASK");
        assert_eq!(live_state(Some("open"), false, false, false, false, -1.0), "NO_LOG");
        assert_eq!(live_state(Some("open"), false, false, false, false, 5.0), "RUNNING");
        assert_eq!(live_state(Some("open"), false, false, true, false, 5.1), "RATE_LIMITED");
        assert_eq!(live_state(Some("open"), false, false, false, false, 5.1), "STALL");
        assert_eq!(live_state(Some("open"), false, false, false, true, -1.0), "UNKNOWN");
        assert_eq!(live_state(Some("open"), false, true, false, true, -1.0), "ASK");
    }

    #[test]
    fn inactive_statuses_cover_every_finished_ledger_state() {
        for status in ["closed", "done-verified-closed", "abandoned", "fallback-inline", "lost"] {
            assert!(is_inactive_status(Some(status)), "{status}");
        }
        for status in ["open", "running", "blocked", "done", "close_failed"] {
            assert!(!is_inactive_status(Some(status)), "{status}");
        }
        assert!(!is_inactive_status(None));
    }

    #[test]
    fn scan_missing_ledger_is_empty_and_file_flags_are_read() {
        let temp = tempdir().unwrap(); let projects = temp.path().join("projects"); let ledger = temp.path().join("missing.jsonl");
        let roots = ProjectRoots { claude: Some(projects), claude_codex: None };
        assert!(scan(&ledger, &roots).unwrap().is_empty());
        let dispatch = temp.path().join("dispatch"); fs::create_dir(&dispatch).unwrap(); write(&dispatch.join("DONE.md"), b"done"); write(&dispatch.join("ASK.md"), b"ask");
        write(&ledger, format!("{{\"slug\":\"one\",\"status\":\"open\",\"dir\":{}}}", serde_json::to_string(&dispatch.to_string_lossy()).unwrap()).as_bytes());
        let entry = scan(&ledger, &roots).unwrap().pop().unwrap();
        assert!(entry.has_done && entry.has_ask && !entry.has_verdict && entry.done_mtime_ms.is_some());
    }

    #[test]
    fn session_log_timestamp_survives_a_clock_rollback() {
        let temp = tempdir().unwrap();
        let project = temp.path().join(slugify_cwd("/work"));
        fs::create_dir_all(&project).unwrap();
        let path = project.join("example.jsonl");
        write(&path, b"{}");
        let roots = ProjectRoots { claude: Some(temp.path().to_path_buf()), claude_codex: None };
        let record = serde_json::json!({"slug": "child", "cwd": "/work"});
        let scan = |now| entry_from_record(record.as_object().unwrap().clone(), &roots, &HashSet::new(), now);
        let before = scan(SystemTime::now());
        let rolled_back = scan(UNIX_EPOCH);
        assert_eq!(rolled_back.session_log_age_minutes, 0.0);
        assert_eq!(before.session_log_mtime_ms, mtime_ms(&path));
        assert!(before.session_log_mtime_ms.is_some());
        assert_eq!(serde_json::to_value(&rolled_back).unwrap()["sessionLogMtimeMs"].as_u64(), before.session_log_mtime_ms);
    }

    #[test]
    fn activity_is_read_from_the_childs_own_conversation_folder() {
        let temp = tempdir().unwrap();
        let claude = temp.path().join("claude");
        let claude_codex = temp.path().join("claude-codex");
        for (root, name) in [(&claude, "claude.jsonl"), (&claude_codex, "hybrid.jsonl")] {
            let project = root.join(slugify_cwd("/work"));
            fs::create_dir_all(&project).unwrap();
            write(&project.join(name), b"{}");
        }
        let ledger = temp.path().join("ledger.jsonl");
        let rows: String = [("a", Some("claude")), ("b", Some("claude-codex")), ("c", Some("codex")), ("d", Some("grok")), ("e", None),
            ("f", Some("Claude opus max")), ("g", Some("claude-codex model-a max")), ("h", Some("Codex model-b max"))]
            .into_iter()
            .map(|(slug, target)| format!("{}\n", serde_json::json!({"slug": slug, "cwd": "/work", "status": "open", "target": target, "ts": slug})))
            .collect();
        write(&ledger, rows.as_bytes());
        let roots = ProjectRoots { claude: Some(claude), claude_codex: Some(claude_codex) };
        let seen: BTreeMap<_, _> = scan(&ledger, &roots).unwrap().into_iter()
            .map(|entry| (entry.slug, (entry.session_log_name, entry.session_log_unknown, entry.live_state)))
            .collect();
        let read = |name: &str| (Some(name.to_owned()), false, "RUNNING".to_owned());
        let unknown = (None, true, "UNKNOWN".to_owned());
        assert_eq!(seen["a"], read("claude.jsonl"));
        assert_eq!(seen["b"], read("hybrid.jsonl"));
        assert_eq!(seen["c"], unknown);
        assert_eq!(seen["d"], unknown);
        assert_eq!(seen["e"], read("claude.jsonl"));
        assert_eq!(seen["f"], read("claude.jsonl"));
        assert_eq!(seen["g"], read("hybrid.jsonl"));
        assert_eq!(seen["h"], unknown);
    }
}
