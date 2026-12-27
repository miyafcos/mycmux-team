//! Only the default Grok home participates in the shared history.
use super::{is_task_bootstrap, OpenCheck};
use crate::commands::terminal::{check_list_session_in, list_record_metadata};
use crate::transcript_io::TranscriptFile;
use crate::util::ids::is_uuid_like;
use chrono::{DateTime, Utc};
use crsm_core::{preview::trim_preview, sessions::is_auto_injection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};

#[derive(Deserialize)]
struct Info {
    id: String,
    cwd: String,
}

#[derive(Deserialize)]
struct Summary {
    info: Info,
    session_kind: Option<String>,
    num_messages: u64,
    generated_title: Option<String>,
    created_at: Option<DateTime<Utc>>,
    updated_at: DateTime<Utc>,
    last_active_at: Option<DateTime<Utc>>,
}

// Grok has no AgentKind in the standalone CLI's schema 7.
#[derive(Debug, Serialize, Deserialize)]
pub(crate) struct Session {
    pub id: String,
    cwd: String,
    label: String,
    preview: String,
    pub last_activity: DateTime<Utc>,
    started_at: Option<DateTime<Utc>>,
    source_path: PathBuf,
}

impl Session {
    pub(crate) fn matches(&self, query: &str) -> bool {
        ["grok", &self.id, &self.cwd, &self.label, &self.preview].iter()
            .any(|field| field.to_lowercase().contains(query))
    }

    pub(crate) fn row(&self) -> Value {
        json!({
            "kind": "grok", "id": self.id, "cwd": self.cwd,
            "account_id": null, "compressed": false,
            "label": self.label, "preview": self.preview,
            "last_activity": self.last_activity, "started_at": self.started_at,
            "source": "grok-summary", "source_path": self.source_path,
            "transcript_path": self.source_path.with_file_name("updates.jsonl"),
            "files_modified": [], "incomplete_tasks": [], "has_user_messages": true
        })
    }
}

fn folders(path: &Path) -> impl Iterator<Item = PathBuf> {
    fs::read_dir(path).into_iter().flatten().flatten()
        .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
        .map(|entry| entry.path())
}

fn regular_file(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file())
}

// The generated title can conceal an automated prompt. Only the opening
// message is needed, even when a human joined an automated session later.
fn opening_prompt(path: &Path, id: &str) -> Option<String> {
    if !regular_file(path) {
        return None;
    }
    let file = TranscriptFile::open("crsm", path).ok()?;
    let mut prompt = String::new();
    let mut prompt_id = None;
    for line in BufReader::new(file).lines().map_while(Result::ok) {
        let Ok(event) = serde_json::from_str::<Value>(&line) else { continue };
        if event.pointer("/params/sessionId").and_then(Value::as_str).is_some_and(|s| s != id) {
            return None;
        }
        let update = event.pointer("/params/update").unwrap_or(&event);
        let kind = update["sessionUpdate"].as_str();
        if kind != Some("user_message_chunk") {
            if !prompt.is_empty() || kind == Some("agent_message_chunk") {
                break;
            }
            continue;
        }
        let Some(text) = update.pointer("/content/text").and_then(Value::as_str) else { continue };
        let key = update.pointer("/_meta/promptIndex")
            .or_else(|| update.pointer("/_meta/promptId"))
            .or_else(|| event.pointer("/params/_meta/promptId"));
        if prompt.is_empty() {
            if text.trim().is_empty() {
                continue;
            }
            prompt_id = key.cloned();
        } else if key != prompt_id.as_ref() {
            break;
        }
        prompt.push_str(text);
        if key.is_none() {
            break;
        }
    }
    let text = prompt.trim();
    if text.is_empty() || text.lines().next().is_some_and(is_task_bootstrap) || is_auto_injection(text) {
        return None;
    }
    Some(trim_preview(text, 500))
}

fn session(dir: &Path) -> Option<Session> {
    let id = dir.file_name()?.to_str()?;
    let source_path = dir.join("summary.json");
    if !is_uuid_like(id) || !regular_file(&source_path) {
        return None;
    }
    let summary: Summary = serde_json::from_slice(&fs::read(&source_path).ok()?).ok()?;
    if summary.info.id != id
        || !matches!(summary.session_kind.as_deref(), None | Some("interactive" | "tui"))
        || summary.num_messages == 0
    {
        return None;
    }
    let preview = opening_prompt(&dir.join("updates.jsonl"), id)?;
    let label = summary.generated_title.as_deref().map(str::trim)
        .filter(|title| !title.is_empty()).map(str::to_owned)
        .unwrap_or_else(|| trim_preview(&preview, 100));
    Some(Session {
        id: summary.info.id, cwd: summary.info.cwd, label, preview,
        last_activity: summary.last_active_at.unwrap_or(summary.updated_at),
        started_at: summary.created_at, source_path,
    })
}

pub(super) fn sessions_root(home: &Path) -> Option<PathBuf> {
    let root = home.join(".grok/sessions");
    list_record_metadata(&root)?.is_dir().then_some(root)
}

pub(crate) fn read(home: &Path) -> Vec<Session> {
    let Some(root) = sessions_root(home) else { return Vec::new() };
    let mut rows: Vec<_> = folders(&root)
        .flat_map(|bucket| folders(&bucket))
        .filter_map(|dir| session(&dir))
        .collect();
    rows.sort_by_key(|row| std::cmp::Reverse(row.last_activity));
    let mut seen = std::collections::HashSet::new();
    rows.retain(|row| seen.insert(row.id.clone()));
    rows
}

pub(crate) fn check(home: &Path, id: &str) -> OpenCheck {
    if !is_uuid_like(id) {
        return OpenCheck::MissingRecord;
    }
    let Some(root) = sessions_root(home) else { return OpenCheck::MissingRecord };
    let mut candidates = folders(&root)
        .map(|bucket| bucket.join(id))
        .filter(|dir| fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir()));
    let Some(dir) = candidates.next() else { return OpenCheck::MissingRecord };
    if candidates.next().is_some() {
        return OpenCheck::AmbiguousRecord;
    }
    let Some(found) = session(&dir) else { return OpenCheck::MissingRecord };
    // Saved tabs may follow links in the default store. Check this list's own store instead.
    if let Err(reason) = check_list_session_in("grok", id, &found.cwd, &root) {
        return reason;
    }
    OpenCheck::Ready { kind: "grok".into(), id: found.id, account_id: None, cwd: found.cwd }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(home: &Path, n: u32, prompt: &str, extra: Value) -> PathBuf {
        let id = format!("00000000-0000-4000-8000-{n:012}");
        let dir = home.join(".grok/sessions/work").join(&id);
        fs::create_dir_all(&dir).unwrap();
        let mut summary = json!({
            "info": { "id": id, "cwd": home },
            "session_summary": "summary",
            "generated_title": "A recent project",
            "num_messages": 4, "num_chat_messages": 5,
            "created_at": "2026-01-01T00:00:00.000000001Z",
            "updated_at": "2026-01-03T12:00:00Z"
        });
        summary.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        fs::write(dir.join("summary.json"), summary.to_string()).unwrap();
        fs::write(dir.join("chat_history.jsonl"), "{}\n").unwrap();
        let update = |text: &str| json!({
            "method": "session/update",
            "params": {"sessionId": id, "update": {"sessionUpdate": "user_message_chunk",
                "content": {"type": "text", "text": text}}}
        });
        fs::write(dir.join("updates.jsonl"), format!("{}\n{}\n", update(prompt), update("later input"))).unwrap();
        dir
    }

    #[test]
    fn keeps_interactive_summaries_in_activity_order_and_skips_each_bad_file() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let good = record(home, 1, "first short question", json!({}));
        record(home, 2, "a", json!({"generated_title": " ", "last_active_at": "2026-01-04T00:00:00Z"}));
        record(home, 3, "question", json!({"session_kind":"headless"}));
        record(home, 4, "question", json!({"num_messages":0}));
        record(home, 5, "Read 'job.md' and follow the instructions in it.", json!({}));
        record(home, 6, "Handoff from previous session. Read 'task.md'", json!({}));
        record(home, 7, "  <task>delegated</task>", json!({}));
        let broken = record(home, 8, "question", json!({}));
        fs::write(broken.join("summary.json"), "{").unwrap();
        let empty = record(home, 9, "", json!({"generated_title": null, "session_summary": ""}));
        fs::write(empty.join("updates.jsonl"), "").unwrap();
        record(home, 10, "question", json!({"info": {"id": "different", "cwd": home}}));
        let rows = read(home);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].label, "a");
        assert_eq!(rows[0].preview, "a");
        assert_eq!(rows[1].label, "A recent project");
        assert_eq!(rows[1].preview, "first short question");
        assert_eq!(rows[1].id, good.file_name().unwrap().to_str().unwrap());
        assert_eq!(rows[1].cwd, home.to_str().unwrap());
        assert_eq!(crate::transcript_io::bytes_read(&broken.join("updates.jsonl")), 0);
    }

    #[test]
    fn keeps_interactive_copies_but_skips_workers_and_unknown_kinds() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let parent = record(home, 1, "original", json!({}));
        let parent_id = parent.file_name().unwrap().to_str().unwrap();
        for (n, kind) in [(2, "interactive"), (3, "tui"), (4, "subagent"), (5, "unknown")] {
            record(home, n, kind, json!({"session_kind": kind, "parent_session_id": parent_id}));
        }
        let rows = read(home);
        let mut previews: Vec<_> = rows.iter().map(|row| row.preview.as_str()).collect();
        previews.sort_unstable();
        assert_eq!(previews, ["interactive", "original", "tui"]);
    }

    #[test]
    fn limits_the_stored_preview_only_after_checking_the_full_prompt() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let long = "文".repeat(600);
        record(home, 1, &format!("{long} hidden-tail"), json!({"generated_title": null}));
        record(home, 2, &format!("Read '{long}' and follow the instructions in it."), json!({}));

        let rows = read(home);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].preview, format!("{}...", "文".repeat(497)));
        assert_eq!(rows[0].label.chars().count(), 100);
        assert!(!rows[0].matches("hidden-tail"));
        assert!(!serde_json::to_string(&rows).unwrap().contains("hidden-tail"));
    }

    #[test]
    fn uses_the_whole_first_prompt_for_the_title_and_bootstrap_filter() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let dir = record(home, 1, "", json!({"generated_title": null}));
        let chunks = |first: &str, second: &str| {
            let events = [(1, first), (1, second), (2, "another message")].map(|(index, text)| {
                json!({"sessionUpdate":"user_message_chunk", "_meta":{"promptIndex":index},
                    "content":{"text":text}}).to_string()
            });
            fs::write(dir.join("updates.jsonl"), events.join("\n")).unwrap();
        };
        chunks("Read 'job.md'", " and follow the instructions in it.");
        assert!(read(home).is_empty());
        chunks("first ", "message");
        assert_eq!(read(home)[0].label, "first message");
    }

    #[test]
    fn missing_or_empty_chat_history_cannot_resume_a_listed_conversation() {
        let root = tempfile::tempdir().unwrap();
        let _fixture = crate::unit_test_dirs::fixture_home(&root);
        let home = root.path();
        let dir = record(home, 1, "hello", json!({}));
        let id = dir.file_name().unwrap().to_str().unwrap();
        let history = dir.join("chat_history.jsonl");
        assert!(matches!(check(home, id), OpenCheck::Ready { .. }));
        fs::rename(&history, dir.join("moved")).unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
        fs::write(&history, "").unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_sessions_root_is_hidden_on_scan_and_cache_hits() {
        use crate::session_list::cache::{self, SessionSnapshot};
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        let dir = record(home, 1, "hello", json!({}));
        let mut snapshot = SessionSnapshot::new(vec![], 1);
        let rows = read(home);
        assert_eq!(rows.len(), 1);
        snapshot.grok = Some(rows);
        cache::write(home, cache::source_stamp(home), &snapshot).unwrap();

        let sessions = home.join(".grok/sessions");
        let target = home.join("elsewhere");
        fs::rename(&sessions, &target).unwrap();
        std::os::unix::fs::symlink(target, sessions).unwrap();
        assert!(read(home).is_empty());
        let cached = cache::load(home, |_| panic!("expected a cache hit")).unwrap();
        assert!(cached.grok.unwrap_or_default().is_empty());
        let id = dir.file_name().unwrap().to_str().unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_sessions_root_is_not_restorable() {
        let root = tempfile::tempdir().unwrap();
        let _fixture = crate::unit_test_dirs::fixture_home(&root);
        let home = root.path();
        let dir = record(home, 1, "hello", json!({}));
        let id = dir.file_name().unwrap().to_str().unwrap();
        let sessions = home.join(".grok/sessions");
        let target = home.join("elsewhere");
        fs::rename(&sessions, &target).unwrap();
        std::os::unix::fs::symlink(target, sessions).unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
    }

    #[cfg(unix)]
    #[test]
    fn a_linked_history_file_cannot_resume_a_listed_conversation() {
        let root = tempfile::tempdir().unwrap();
        let _fixture = crate::unit_test_dirs::fixture_home(&root);
        let home = root.path();
        let dir = record(home, 1, "hello", json!({}));
        let id = dir.file_name().unwrap().to_str().unwrap();
        let history = dir.join("chat_history.jsonl");
        let target = home.join("elsewhere.jsonl");
        assert!(matches!(check(home, id), OpenCheck::Ready { .. }));
        fs::rename(&history, &target).unwrap();
        std::os::unix::fs::symlink(target, history).unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
    }

    #[test]
    fn a_matching_id_in_another_home_cannot_supply_the_listed_history() {
        let root = tempfile::tempdir().unwrap();
        let _fixture = crate::unit_test_dirs::fixture_home(&root);
        record(root.path(), 1, "default", json!({}));
        let listed = root.path().join("listed");
        let dir = record(&listed, 1, "listed", json!({}));
        let id = dir.file_name().unwrap().to_str().unwrap();
        fs::write(dir.join("chat_history.jsonl"), "").unwrap();
        assert!(matches!(check(&listed, id), OpenCheck::MissingRecord));
    }

    #[test]
    fn checks_the_current_id_folder_and_record_before_launch() {
        let root = tempfile::tempdir().unwrap();
        let _fixture = crate::unit_test_dirs::fixture_home(&root);
        let home = root.path();
        let dir = record(home, 1, "hello", json!({}));
        let id = dir.file_name().unwrap().to_str().unwrap();
        assert!(matches!(check(home, id), OpenCheck::Ready { kind, id: found, account_id: None, cwd }
            if kind == "grok" && found == id && Path::new(&cwd) == home));
        assert!(matches!(check(home, "../work"), OpenCheck::MissingRecord));
        record(home, 1, "hello", json!({"info": {"id": id, "cwd": home.join("gone")}}));
        assert!(matches!(check(home, id), OpenCheck::MissingFolder));
        record(home, 1, "hello", json!({}));
        fs::rename(dir.join("updates.jsonl"), dir.join("moved")).unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
        record(home, 1, "hello", json!({}));
        let other = home.join(".grok/sessions/other").join(id);
        fs::create_dir_all(&other).unwrap();
        for name in ["summary.json", "updates.jsonl"] {
            fs::copy(dir.join(name), other.join(name)).unwrap();
        }
        assert!(matches!(check(home, id), OpenCheck::AmbiguousRecord));
    }

    #[test]
    fn skips_private_roots_and_rejects_wrong_or_missing_identifiers() {
        let root = tempfile::tempdir().unwrap();
        let home = root.path();
        record(&home.join("private"), 1, "not global", json!({}));
        assert!(read(home).is_empty());
        let dir = record(home, 2, "hello", json!({"info": {"id": "not-an-id", "cwd": home}}));
        assert!(read(home).is_empty());
        let id = dir.file_name().unwrap().to_str().unwrap();
        assert!(matches!(check(home, id), OpenCheck::MissingRecord));
    }
}
