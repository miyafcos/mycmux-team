//! Only the explicit history search needs Codex's older, compressed rollouts.

use super::SessionRow;
use crate::commands::terminal::codex_list_candidates;
use crate::pty::path_norm::strip_extended_length_prefix;
use crsm_core::{preview::trim_preview, AgentKind, SessionEntry};
use rusqlite::{Connection, OpenFlags};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

static CONFIGURED_HOME: OnceLock<Option<PathBuf>> = OnceLock::new();

fn selected_home(value: Option<PathBuf>, account_tab: bool) -> Option<PathBuf> {
    let home = value.filter(|p| !account_tab && !p.as_os_str().is_empty())?;
    let absolute = std::path::absolute(home).ok()?;
    let private = |path: &Path| {
        path.components().any(|c| {
            c.as_os_str()
                .to_str()
                .is_some_and(|name| name.eq_ignore_ascii_case("cli_account_homes"))
        })
    };
    if private(&absolute) || absolute.canonicalize().is_ok_and(|path| private(&path)) {
        return None;
    }
    Some(absolute)
}

// Capture the provider override before inherited launch variables are cleared.
// An account-specific parent terminal must never become the default history.
pub(crate) fn capture_home() {
    let account = std::env::var_os("MYCMUX_ACCOUNT_HOME_KIND").is_some()
        || std::env::var_os("MYCMUX_LAUNCH_ACCOUNT").is_some();
    let _ = CONFIGURED_HOME.set(selected_home(
        std::env::var_os("CODEX_HOME").map(PathBuf::from),
        account,
    ));
}

pub(crate) fn configured_home() -> Option<&'static Path> {
    CONFIGURED_HOME.get().and_then(Option::as_deref)
}

pub(crate) fn codex_home() -> Option<PathBuf> {
    configured_home()
        .map(Path::to_owned)
        .or_else(|| dirs::home_dir().map(|p| p.join(".codex")))
}

#[derive(Debug, Default)]
pub(crate) struct Excluded {
    pub child: usize,
    pub automatic: usize,
    pub archived: usize,
    pub empty: usize,
    pub missing: usize,
    pub bootstrap: usize,
}

pub(crate) struct CodexList {
    pub rows: Vec<SessionRow>,
    pub excluded: Excluded,
    pub notice: Option<String>,
}

impl CodexList {
    fn unavailable(rows: Vec<SessionRow>) -> Self {
        Self {
            rows,
            excluded: Excluded::default(),
            notice: Some("1 週間より前の Codex の会話は出せませんでした".into()),
        }
    }
}

pub(crate) fn deep_list(rows: Vec<SessionRow>) -> CodexList {
    let Some(home) = codex_home() else {
        return CodexList::unavailable(rows);
    };
    let result = merge_at(&home, rows, |id| crate::human_sent::last(id).is_some());
    crate::diag::log(&format!(
        "[session_list] codex excluded {:?}",
        result.excluded
    ));
    result
}

fn merge_at(
    home: &Path,
    mut rows: Vec<SessionRow>,
    human_sent: impl Fn(&str) -> bool,
) -> CodexList {
    // Never publish a partial query or discard another service on a database error.
    let Ok((mut codex, excluded)) = read_threads(home, &rows, human_sent) else {
        return CodexList::unavailable(rows);
    };
    let sessions = home.join("sessions");
    rows.retain(|row| {
        row.entry.kind != AgentKind::Codex || !row.entry.source_path.starts_with(&sessions)
    });
    // Keep the original row if the same ID also occurs in the configured store.
    let retained: std::collections::HashSet<_> = rows.iter()
        .filter(|row| row.entry.kind == AgentKind::Codex)
        .map(|row| row.entry.id.as_str())
        .collect();
    codex.retain(|row| !retained.contains(row.entry.id.as_str()));
    rows.extend(codex);
    sort_and_limit(&mut rows);
    let notice = (excluded.bootstrap != 0).then(|| {
        format!(
            "引き継ぎで始めた古い会話は {} 件出ていません",
            excluded.bootstrap
        )
    });
    CodexList {
        rows,
        excluded,
        notice,
    }
}

fn sort_and_limit(rows: &mut Vec<SessionRow>) {
    rows.sort_by(|a, b| b.entry.last_activity.cmp(&a.entry.last_activity));
    rows.truncate(10_000);
}

fn open_state(home: &Path) -> rusqlite::Result<Connection> {
    let path = fs::read_dir(home)
        .map_err(|_| rusqlite::Error::InvalidPath(home.to_owned()))?
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name();
            let number = name
                .to_str()?
                .strip_prefix("state_")?
                .strip_suffix(".sqlite")?;
            if !number.bytes().all(|b| b.is_ascii_digit()) || !entry.file_type().ok()?.is_file() {
                return None;
            }
            Some((number.parse::<u64>().ok()?, entry.path()))
        })
        .max_by_key(|(version, _)| *version)
        .ok_or_else(|| rusqlite::Error::InvalidPath(home.to_owned()))?
        .1;
    // Immutable readers miss recent commits that are still in the WAL.
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    db.busy_timeout(Duration::from_millis(200))?;
    Ok(db)
}

// Match the predicate of Codex's interactive history index.
const INTERACTIVE: &str =
    r#"source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}')"#;

fn excluded_sources(db: &Connection) -> rusqlite::Result<(Excluded, usize)> {
    let mut excluded = Excluded::default();
    let mut interactive = 0_usize;
    // Counting by source can use the covering index, without fetching the prompts.
    let mut statement = db.prepare(&format!(
        "SELECT source, {INTERACTIVE}, count(*) FROM threads GROUP BY source"
    ))?;
    let mut groups = statement.query([])?;
    while let Some(group) = groups.next()? {
        let source: String = group.get(0)?;
        let count: usize = group.get(2)?;
        if group.get::<_, bool>(1)? {
            interactive += count;
        } else if source == "subagent" || source.contains("\"subagent\"") {
            excluded.child += count;
        } else {
            excluded.automatic += count;
        }
    }
    excluded.archived = db.query_row(
        &format!("SELECT count(*) FROM threads WHERE archived = 1 AND {INTERACTIVE}"),
        [],
        |r| r.get(0),
    )?;
    let attached: usize = db.query_row(
        &format!(
            "SELECT count(*) FROM threads WHERE archived = 0
                  AND attached_thread_parent_id IS NOT NULL AND {INTERACTIVE}"
        ),
        [],
        |r| r.get(0),
    )?;
    excluded.child += attached;
    let remaining = interactive.saturating_sub(excluded.archived + attached);
    Ok((excluded, remaining))
}

fn is_injected(first: &str) -> bool {
    let first = first.trim();
    first.is_empty()
        || crsm_core::sessions::is_auto_injection(first)
        || first.starts_with("<permissions instructions>")
        || first.starts_with("<collaboration_mode>")
        || first.starts_with("<apps_instructions>")
        || first.starts_with("<skills_instructions>")
        || first.starts_with("[Request interrupted")
        || super::is_task_bootstrap(first)
}

fn record(paths: &[PathBuf]) -> Option<PathBuf> {
    let present = |path: &PathBuf| path.symlink_metadata().is_ok_and(|m| m.is_file());
    paths
        .iter()
        .find(|path| present(path))
        .cloned()
        .or_else(|| {
            paths
                .iter()
                .map(|path| path.with_extension("jsonl.zst"))
                .find(present)
        })
}

fn read_threads(
    home: &Path,
    previous: &[SessionRow],
    human_sent: impl Fn(&str) -> bool,
) -> rusqlite::Result<(Vec<SessionRow>, Excluded)> {
    let db = open_state(home)?;
    // Preparing before walking the file tree also checks every column we need.
    let mut query = db.prepare(&format!(
        "SELECT id, cwd, COALESCE(updated_at_ms, updated_at * 1000), title, preview,
                first_user_message, thread_source, originator
         FROM threads
         WHERE archived = 0 AND preview <> '' AND attached_thread_parent_id IS NULL
           AND {INTERACTIVE}
         ORDER BY updated_at_ms DESC, id DESC"
    ))?;
    let sessions = home.join("sessions");
    let candidates = codex_list_candidates(&sessions);
    let known: HashMap<_, _> = previous
        .iter()
        .filter(|row| {
            row.entry.kind == AgentKind::Codex
                && row.account_id.is_none()
                && row.entry.has_user_messages
                && row.entry.source_path.starts_with(&sessions)
        })
        .map(|row| (row.entry.id.as_str(), &row.entry))
        .collect();
    // Keep counters and rows on one WAL snapshot, even if Codex writes mid-scan.
    let _snapshot = db.unchecked_transaction()?;
    let (mut excluded, mut remaining) = excluded_sources(&db)?;
    let mut rows = Vec::new();
    let mut items = query.query([])?;
    while let Some(item) = items.next()? {
        remaining = remaining.saturating_sub(1);
        if item.get::<_, Option<String>>(6)?.as_deref() == Some("subagent") {
            excluded.child += 1;
            continue;
        }
        if item.get::<_, Option<String>>(7)?.as_deref() == Some("codex_exec") {
            excluded.automatic += 1;
            continue;
        }
        let id: String = item.get(0)?;
        let Some(path) = candidates.get(&id).and_then(|paths| record(paths)) else {
            excluded.missing += 1;
            continue;
        };
        let existing = known.get(id.as_str()).copied();
        let preview: String = item.get(4)?;
        let first: String = item.get(5)?;
        let first = if first.trim().is_empty() {
            &preview
        } else {
            &first
        };
        let injected = is_injected(first);
        if injected && existing.is_none() && !human_sent(&id) {
            excluded.bootstrap += 1;
            continue;
        }
        let last_activity = chrono::DateTime::from_timestamp_millis(item.get(2)?)
            .ok_or(rusqlite::Error::InvalidQuery)?;
        let cwd: String = item.get(1)?;
        let entry = if let Some(old) = existing {
            // Keep the original folder, searchable text and human-input verdict across compression.
            SessionEntry {
                last_activity,
                source_path: path.clone(),
                transcript_path: Some(path),
                ..old.clone()
            }
        } else {
            let title: String = item.get(3)?;
            let preview = if injected {
                String::new()
            } else {
                trim_preview(&preview, 500)
            };
            let label = if !title.trim().is_empty() && !is_injected(&title) {
                trim_preview(&title, 100)
            } else if !preview.is_empty() {
                trim_preview(&preview, 100)
            } else {
                id.clone()
            };
            SessionEntry {
                kind: AgentKind::Codex,
                id,
                cwd: strip_extended_length_prefix(&cwd),
                label,
                preview,
                last_activity,
                started_at: None,
                source: "codex-state".into(),
                source_path: path.clone(),
                transcript_path: Some(path),
                summary_file: None,
                files_modified: Vec::new(),
                incomplete_tasks: Vec::new(),
                has_user_messages: true,
            }
        };
        rows.push(SessionRow::from(entry));
    }
    excluded.empty = remaining;
    Ok((rows, excluded))
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;

    fn id(n: usize) -> String {
        format!("00000000-0000-4000-8000-{n:012}")
    }

    fn seed(home: &Path) -> Connection {
        fs::create_dir_all(home.join("sessions")).unwrap();
        let db = Connection::open(home.join("state_10.sqlite")).unwrap();
        db.execute_batch(
            "CREATE TABLE threads(
                 id TEXT PRIMARY KEY, cwd TEXT NOT NULL, updated_at_ms INTEGER, updated_at INTEGER,
                 title TEXT DEFAULT '', preview TEXT DEFAULT 'a question', first_user_message TEXT DEFAULT '',
                 archived INTEGER DEFAULT 0, source TEXT DEFAULT 'cli', thread_source TEXT,
                 attached_thread_parent_id TEXT, originator TEXT
             );"
        ).unwrap();
        db
    }

    fn add(db: &Connection, n: usize, text: &str) {
        db.execute(
            "INSERT INTO threads(id, cwd, updated_at_ms, updated_at, first_user_message)
             VALUES (?1, '/work', ?2, 1, ?3)",
            params![id(n), 1_700_000_000_000_i64 + n as i64, text],
        )
        .unwrap();
    }

    fn rollout(dir: &Path, n: usize, compressed: bool) -> PathBuf {
        let suffix = if compressed { ".jsonl.zst" } else { ".jsonl" };
        let path = dir.join(format!("rollout-2026-01-02T00-00-00-{}{suffix}", id(n)));
        if compressed {
            fs::write(&path, [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        } else {
            fs::write(
                &path,
                format!(
                    r#"{{"type":"session_meta","payload":{{"id":"{}"}}}}"#,
                    id(n)
                ),
            )
            .unwrap();
        }
        path
    }

    fn listed(n: usize, file: &Path) -> SessionRow {
        SessionEntry {
            kind: AgentKind::Codex,
            id: id(n),
            cwd: "/work".into(),
            label: "existing label".into(),
            preview: "1234567890".repeat(90),
            last_activity: chrono::DateTime::from_timestamp(1_800_000_000, 0).unwrap(),
            started_at: None,
            source: "codex-jsonl".into(),
            source_path: file.to_owned(),
            transcript_path: Some(file.to_owned()),
            summary_file: None,
            files_modified: vec![],
            incomplete_tasks: vec![],
            has_user_messages: true,
        }
        .into()
    }

    #[test]
    fn database_cwds_use_shell_paths_but_existing_rows_keep_their_original_folder() {
        let home = tempfile::tempdir().unwrap();
        let db = seed(home.path());
        let dir = home.path().join("sessions");
        let mut known = listed(1, &rollout(&dir, 1, false));
        known.entry.cwd = r"C:\work\first".into();
        for (n, cwd) in [
            (1, r"\\?\C:\work\later"),
            (2, r"\\?\C:\work\first"),
            (3, r"\\?\UNC\server\share"),
        ] {
            add(&db, n, "question");
            db.execute("UPDATE threads SET cwd=?1 WHERE id=?2", params![cwd, id(n)]).unwrap();
            if n != 1 {
                rollout(&dir, n, true);
            }
        }
        let result = merge_at(home.path(), vec![known], |_| false);
        let folders: Vec<_> = result.rows.iter().map(|row| row.entry.cwd.as_str()).collect();
        assert_eq!(folders, [r"\\server\share", r"C:\work\first", r"C:\work\first"]);
        assert_eq!(result.rows[2].entry.id, id(1));
    }

    #[test]
    fn deep_search_uses_the_numeric_latest_db_and_one_real_record_per_id_in_db_order() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let dir = root.join("sessions");
        let db = seed(root);
        for n in 1..=4 {
            add(&db, n, "first question");
        }
        fs::write(root.join("state_9.sqlite"), b"older").unwrap();
        fs::write(root.join("state_x.sqlite"), b"not a version").unwrap();
        fs::write(root.join("state_11.sqlite.bak"), b"backup").unwrap();
        let plain = rollout(&dir, 1, false);
        let both = rollout(&dir, 2, false);
        rollout(&dir, 2, true);
        let compressed = rollout(&dir, 3, true);
        let mut claude = listed(2, &plain);
        claude.entry.kind = AgentKind::Claude;
        let rows = vec![listed(2, &both), claude, listed(4, &dir.join("gone.jsonl"))];
        let result = merge_at(root, rows, |_| false);
        assert_eq!(result.notice, None);
        assert_eq!(result.excluded.missing, 1);
        assert_eq!(result.rows.len(), 4);
        assert_eq!(result.rows[0].entry.kind, AgentKind::Claude);
        let codex = &result.rows[1..];
        assert_eq!(codex[0].entry.id, id(3));
        assert!(codex[0].compressed);
        assert_eq!(codex[0].entry.source_path, compressed);
        assert_eq!(codex[1].entry.transcript_path.as_ref(), Some(&both));
        assert!(!codex[1].compressed);
        assert_eq!(codex[1].entry.preview.len(), 900);
        assert_eq!(
            codex[1].entry.last_activity.timestamp_millis(),
            1_700_000_000_002
        );
        assert_eq!(codex[2].entry.source_path, plain);
    }

    #[test]
    fn deep_search_keeps_pasted_html_without_input_history_but_skips_automatic_context() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = seed(root);
        let html = "<div>Example</div> Why is this hidden?";
        for (n, first) in [
            (1, html),
            (2, "<environment_context>automatic</environment_context>"),
            (3, "  <task>delegated</task>"),
            (4, "<collaboration_mode>default</collaboration_mode>"),
        ] {
            add(&db, n, first);
            rollout(&root.join("sessions"), n, true);
        }
        db.execute("UPDATE threads SET preview = first_user_message", []).unwrap();

        let result = merge_at(root, vec![], |_| false);
        assert_eq!(result.rows.len(), 1);
        assert_eq!(result.rows[0].entry.id, id(1));
        assert_eq!(result.rows[0].entry.preview, html);
        assert_eq!(result.excluded.bootstrap, 3);
        assert_eq!(
            result.notice.as_deref(),
            Some("引き継ぎで始めた古い会話は 3 件出ていません")
        );
    }

    #[test]
    fn excluded_groups_are_counted_and_evidence_of_a_follow_up_survives_compression() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = seed(root);
        let dir = root.join("sessions");
        let handoff = "Handoff from previous session. Read 'a'";
        let task = "Read 'a' and follow the instructions in it.";
        for (n, text) in [
            (1, "child"),
            (2, "auto"),
            (3, "archived"),
            (4, handoff),
            (5, task),
            (6, "(自動実行ジョブ) task"),
            (7, handoff),
            (8, task),
            (9, "nested"),
            (10, "other exec"),
            (11, "empty"),
            (12, "child"),
            (13, "interactive"),
        ] {
            add(&db, n, text);
            rollout(&dir, n, true);
        }
        for (n, set) in [
            (1, r#"source = '{"subagent":{}}'"#),
            (2, "source = 'exec'"),
            (3, "archived = 1"),
            (9, "attached_thread_parent_id = 'parent'"),
            (10, "originator = 'codex_exec'"),
            (11, "preview = ''"),
            (12, "thread_source = 'subagent'"),
            (13, "source = 'vscode'"),
        ] {
            db.execute(&format!("UPDATE threads SET {set} WHERE id=?1"), [id(n)])
                .unwrap();
        }
        let was_visible = listed(
            7,
            &dir.join(format!("rollout-2026-01-02T00-00-00-{}.jsonl", id(7))),
        );
        let result = merge_at(root, vec![was_visible], |key| key == id(8));
        assert_eq!(
            result
                .rows
                .iter()
                .map(|r| r.entry.id.clone())
                .collect::<Vec<_>>(),
            [id(13), id(8), id(7)]
        );
        assert!(result.rows.iter().all(|r| r.compressed));
        assert_eq!(result.rows[2].entry.preview.len(), 900);
        assert_eq!(result.excluded.child, 3);
        assert_eq!(result.excluded.automatic, 2);
        assert_eq!(result.excluded.archived, 1);
        assert_eq!(result.excluded.empty, 1);
        assert_eq!(result.excluded.bootstrap, 3);
        assert_eq!(
            result.notice.as_deref(),
            Some("引き継ぎで始めた古い会話は 3 件出ていません")
        );
    }

    #[test]
    fn new_rows_bound_only_the_preview_and_use_seconds_when_ms_is_null() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = seed(root);
        add(&db, 1, "what happened?");
        let text = "質問".repeat(300);
        db.execute(
            r#"UPDATE threads SET source='{"custom":"chatgpt"}', updated_at_ms=NULL,
               updated_at=1700000001, title='my title', preview=?1"#,
            [&text],
        )
        .unwrap();
        rollout(&root.join("sessions"), 1, true);
        let result = merge_at(root, vec![], |_| false);
        assert_eq!(result.rows.len(), 1);
        let entry = &result.rows[0].entry;
        assert_eq!(entry.last_activity.timestamp(), 1_700_000_001);
        assert_eq!(entry.label, "my title");
        assert_eq!(entry.preview.chars().count(), 500);
        assert!(entry.preview.starts_with("質問"));
    }

    #[test]
    fn an_invalid_later_row_cannot_replace_the_last_good_list_with_a_partial_result() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = seed(root);
        for n in 1..=2 {
            add(&db, n, "question");
            rollout(&root.join("sessions"), n, true);
        }
        db.execute("UPDATE threads SET cwd=x'ff' WHERE id=?1", [id(1)])
            .unwrap();
        let old = listed(4, Path::new("existing.jsonl"));
        let result = merge_at(root, vec![old], |_| false);
        assert!(result.notice.is_some());
        assert_eq!(result.rows.len(), 1);
        assert_eq!(result.rows[0].entry.id, id(4));
    }

    #[test]
    fn a_moved_date_directory_is_listed_without_opening_the_compressed_payload() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let db = seed(root);
        add(&db, 1, "older question");
        let month = root.join("sessions/2026/01");
        fs::create_dir_all(&month).unwrap();
        let day = month.join("02");
        #[cfg(unix)]
        {
            let archive = root.join("archive");
            fs::create_dir(&archive).unwrap();
            std::os::unix::fs::symlink(&archive, &day).unwrap();
        }
        #[cfg(not(unix))]
        fs::create_dir(&day).unwrap();
        let zst = rollout(&day, 1, true);
        let result = merge_at(root, vec![], |_| false);
        assert_eq!(result.rows.len(), 1);
        assert_eq!(result.rows[0].entry.transcript_path.as_ref(), Some(&zst));
        assert!(result.rows[0].compressed);
        assert!(!zst.with_extension("").exists());
    }

    #[test]
    fn absent_broken_busy_and_incompatible_databases_keep_the_original_list() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let check = || {
            let old = listed(42, Path::new("existing.jsonl"));
            let expected = serde_json::to_value(&old).unwrap();
            let result = merge_at(root, vec![old], |_| false);
            assert_eq!(result.rows.len(), 1);
            assert_eq!(serde_json::to_value(&result.rows[0]).unwrap(), expected);
            assert_eq!(
                result.notice.as_deref(),
                Some("1 週間より前の Codex の会話は出せませんでした")
            );
        };
        check();
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        fs::write(root.join("state_1.sqlite"), b"broken").unwrap();
        check();
        let incompatible = Connection::open(root.join("state_2.sqlite")).unwrap();
        incompatible
            .execute_batch("CREATE TABLE threads(id TEXT, updated_at INTEGER)")
            .unwrap();
        check();
        let db = seed(root);
        db.execute_batch("BEGIN EXCLUSIVE").unwrap();
        check();
        db.execute_batch("ROLLBACK").unwrap();
        assert_eq!(merge_at(root, vec![], |_| false).notice, None);
    }

    #[test]
    fn a_read_only_reader_sees_uncheckpointed_rows_without_blocking_a_writer() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let writer = seed(root);
        writer.busy_timeout(Duration::ZERO).unwrap();
        writer
            .execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        add(&writer, 1, "Handoff from previous session.");
        rollout(&root.join("sessions"), 1, true);
        let reader = open_state(root).unwrap();
        assert!(reader
            .execute("UPDATE threads SET title = 'blocked'", [])
            .is_err());
        drop(reader);
        for i in 0..100 {
            let result = merge_at(root, vec![], |_| {
                writer
                    .execute("UPDATE threads SET title=?1", [format!("reply {i}")])
                    .unwrap();
                true
            });
            assert_eq!(result.rows.len(), 1);
            assert_eq!(result.rows[0].entry.id, id(1));
        }
        assert_eq!(
            writer
                .query_row("SELECT title FROM threads", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "reply 99"
        );
    }

    #[test]
    fn deep_search_preserves_recent_codex_rows_from_the_other_home() {
        let user = tempfile::tempdir().unwrap();
        let normal = user.path().join(".codex/sessions");
        let configured = user.path().join("custom");
        fs::create_dir_all(&normal).unwrap();
        let db = seed(&configured);
        let recent = rollout(&normal, 1, false);
        let same_id = rollout(&normal, 2, false);
        for n in [2, 3] {
            add(&db, n, "older question");
            rollout(&configured.join("sessions"), n, true);
        }
        let listed_rows = vec![listed(1, &recent), listed(2, &same_id)];
        let result = merge_at(&configured, listed_rows, |_| false);
        assert_eq!(result.rows.len(), 3);
        assert_eq!(result.rows[0].entry.source_path, recent);
        assert_eq!(result.rows[1].entry.source_path, same_id);
        assert_eq!(result.rows[2].entry.id, id(3));
        assert!(result.rows[2].entry.source_path.starts_with(&configured));
    }

    #[test]
    fn home_selection_keeps_account_tabs_out_and_reads_only_the_chosen_database() {
        let home = tempfile::tempdir().unwrap();
        let other = home.path().join("other home");
        let db = seed(&other);
        add(&db, 2, "typed");
        rollout(&other.join("sessions"), 2, false);
        assert_eq!(
            selected_home(Some(other.clone()), false),
            Some(other.clone())
        );
        assert_eq!(selected_home(Some(other.clone()), true), None);
        let private = home.path().join("cli_account_homes/codex/profile");
        assert_eq!(selected_home(Some(private), false), None);
        let result = merge_at(&other, vec![], |_| false);
        assert_eq!(result.rows[0].entry.id, id(2));
        assert!(merge_at(home.path(), vec![], |_| false).notice.is_some());
    }

    #[test]
    fn combined_limit_is_applied_after_sorting_all_services() {
        let mut rows: Vec<_> = (0..10_000)
            .map(|n| {
                let mut row = listed(n, Path::new("sample.jsonl"));
                row.entry.kind = AgentKind::Claude;
                row.entry.last_activity = chrono::DateTime::from_timestamp(n as i64, 0).unwrap();
                row
            })
            .collect();
        let mut new = listed(42, Path::new("new.jsonl"));
        new.entry.last_activity = chrono::DateTime::from_timestamp(20_000, 0).unwrap();
        rows.push(new);
        sort_and_limit(&mut rows);
        assert_eq!(rows.len(), 10_000);
        assert_eq!(rows[0].entry.kind, AgentKind::Codex);
        assert_eq!(rows.last().unwrap().entry.id, id(1));
    }
}
