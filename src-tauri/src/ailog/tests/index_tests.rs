//! Database-level tests: incremental behaviour, derived columns and the
//! aggregation APIs.

use super::fixtures::*;
use crate::ailog::{query, Filters, Range, KIND_CLAUDE, KIND_CODEX, KIND_GROK};
use rusqlite::params;

const NOW: i64 = 1_800_000_000_000;

fn all_time() -> Range {
    Range::default()
}

// ---------------------------------------------------------------------------
// Incremental behaviour
// ---------------------------------------------------------------------------

#[test]
fn indexing_the_same_file_twice_does_not_duplicate_rows() {
    let fixture = Fixture::new();
    fixture.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);

    let first = fixture.index(KIND_CLAUDE, false);
    assert_eq!(first.files_done, 1);
    let turns = fixture.count("turn");
    let tools = fixture.count("tool_event");
    let sessions = fixture.count("session");
    assert_eq!(turns, 1);

    // Nothing changed on disk, so the second pass must skip the file entirely.
    let second = fixture.index(KIND_CLAUDE, false);
    assert_eq!(second.files_skipped, 1);
    assert_eq!(second.files_done, 0);
    assert_eq!(fixture.count("turn"), turns);
    assert_eq!(fixture.count("tool_event"), tools);
    assert_eq!(fixture.count("session"), sessions);
}

#[test]
fn lane_d_old_projects_are_rederived_from_saved_cwd_and_touches() {
    let fixture = Fixture::new();
    // Logical transcript paths keep the fixture independent of the runner's
    // temp folder, which can itself be a numbered folder or attribution noise.
    let project = "/sample-projects/ProjectX/19_inputs";
    let conn = fixture.conn();
    for (id, cwd) in [("old-cwd", project), ("old-touch", "/sample-projects")] {
        conn.execute(
            "INSERT INTO session (kind, session_id, cwd, project_key, project_label)
             VALUES (?1, ?2, ?3, 'other', 'other')",
            params![KIND_CLAUDE, id, cwd],
        ).unwrap();
    }
    conn.execute(
        "INSERT INTO file_touch (kind, session_id, path, edit_count)
         VALUES (?1, 'old-touch', ?2, 1)",
        params![KIND_CLAUDE, format!("{project}/fixture.rs")],
    ).unwrap();
    conn.execute(
        "INSERT INTO index_state (key, value) VALUES ('derivation_version', 'project-work-v2')",
        [],
    ).unwrap();
    drop(conn);

    let line = serde_json::json!({
        "type": "assistant", "sessionId": "new-session", "requestId": "new-request",
        "timestamp": "2026-08-01T01:00:00Z", "cwd": project, "entrypoint": "cli",
        "uuid": "new-line", "message": { "id": "new-message", "model": "claude-opus-5",
            "role": "assistant", "content": [], "usage": { "input_tokens": 100, "output_tokens": 200 } },
    }).to_string();
    fixture.write("new-session.jsonl", &[&line]);
    let report = fixture.index(KIND_CLAUDE, false);
    assert_eq!(report.files_done, 1);
    let conn = fixture.conn();
    let projects = conn.prepare("SELECT session_id, project_key, project_label FROM session ORDER BY session_id")
        .unwrap().query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        }).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(projects, ["new-session", "old-cwd", "old-touch"].map(|id| (
        id.to_owned(), "projectx".to_owned(), "ProjectX".to_owned(),
    )));
}

#[test]
fn lane_f_rederivation_and_ingest_use_the_same_home_repository() {
    let fixture = Fixture::new();
    let home = "/sample-home";
    let project = "/sample-home/FixtureRepository";
    let conn = fixture.conn();
    conn.execute(
        "INSERT INTO session (kind, session_id, cwd, project_key, project_label)
         VALUES (?1, 'old-home', ?2, 'other', 'other')",
        params![KIND_CLAUDE, project],
    ).unwrap();
    conn.execute(
        "INSERT INTO index_state (key, value) VALUES ('derivation_version', 'project-work-v2')",
        [],
    ).unwrap();
    drop(conn);

    let line = serde_json::json!({
        "type": "assistant", "sessionId": "new-home", "requestId": "home-request",
        "timestamp": "2026-08-01T01:00:00Z", "cwd": project, "entrypoint": "cli",
        "uuid": "home-line", "message": { "id": "home-message", "model": "claude-opus-5",
            "role": "assistant", "content": [], "usage": { "input_tokens": 100, "output_tokens": 200 } },
    }).to_string();
    fixture.write("new-home.jsonl", &[&line]);
    let report = crate::ailog::project_rules::with_fixture_home(project, home, || fixture.index(KIND_CLAUDE, false));
    assert_eq!(report.files_done, 1);

    let conn = fixture.conn();
    let projects = conn.prepare("SELECT session_id, project_key, project_label FROM session ORDER BY session_id")
        .unwrap().query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?))
        }).unwrap().collect::<Result<Vec<_>, _>>().unwrap();
    assert_eq!(projects, ["new-home", "old-home"].map(|id| (
        id.to_owned(), "fixturerepository".to_owned(), "FixtureRepository".to_owned(),
    )));
}

#[test]
fn gzip_archive_has_plain_fixture_parity() {
    let plain = Fixture::new();
    plain.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    plain.index(KIND_CLAUDE, true);

    let archived = Fixture::new();
    archived.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST);
    let report = archived.index_with_archive(KIND_CLAUDE, true);

    assert_eq!(report.files_done, 1);
    assert_eq!(archived.count("session"), plain.count("session"));
    assert_eq!(archived.count("turn"), plain.count("turn"));
    assert_eq!(archived.count("tool_event"), plain.count("tool_event"));
}

#[test]
fn gzip_archive_is_skipped_when_live_file_exists() {
    let fixture = Fixture::new();
    let live = fixture.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    let archive = fixture.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST);

    let report = fixture.index_with_archive(KIND_CLAUDE, true);
    assert_eq!(report.files_done, 1);
    assert_eq!(fixture.count("source_file"), 1);
    let indexed_path: String = fixture
        .conn()
        .query_row("SELECT path FROM source_file", [], |row| row.get(0))
        .expect("read source path");
    assert_eq!(indexed_path, live.to_string_lossy());
    assert_ne!(indexed_path, archive.to_string_lossy());
}

#[test]
fn gzip_archive_is_skipped_when_live_path_is_already_indexed() {
    let fixture = Fixture::new();
    let live_path = fixture.logs.join("S1.jsonl");
    let archive = fixture.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST);
    fixture
        .conn()
        .execute(
            "INSERT INTO source_file (path, kind, size_bytes, mtime_ns, parsed_bytes, parsed_lines, last_indexed) VALUES (?1, ?2, 0, 0, 0, 0, 0)",
            params![live_path.to_string_lossy(), KIND_CLAUDE],
        )
        .expect("seed live source_file row");

    let report = fixture.index_with_archive(KIND_CLAUDE, false);
    assert_eq!(report.files_done, 0);
    assert_eq!(report.files_skipped, 1);
    let archive_rows: i64 = fixture
        .conn()
        .query_row(
            "SELECT COUNT(*) FROM source_file WHERE path = ?1",
            params![archive.to_string_lossy()],
            |row| row.get(0),
        )
        .expect("count archive source rows");
    assert_eq!(archive_rows, 0);
}

#[test]
fn full_rebuild_indexes_archive_only_once() {
    let fixture = Fixture::new();
    let archive = fixture.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST);

    let first = fixture.index_with_archive(KIND_CLAUDE, true);
    assert_eq!(first.files_done, 1);
    assert_eq!(fixture.count("session"), 1);
    assert_eq!(fixture.count("turn"), 1);
    let indexed_path: String = fixture
        .conn()
        .query_row("SELECT path FROM source_file", [], |row| row.get(0))
        .expect("read archive source path");
    assert_eq!(indexed_path, archive.to_string_lossy());

    let second = fixture.index_with_archive(KIND_CLAUDE, false);
    assert_eq!(second.files_done, 0);
    assert_eq!(second.files_skipped, 1);
    assert_eq!(fixture.count("session"), 1);
    assert_eq!(fixture.count("turn"), 1);
}

#[test]
fn a_forced_full_reindex_replaces_rather_than_appends() {
    let fixture = Fixture::new();
    fixture.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    fixture.index(KIND_CLAUDE, false);
    let turns = fixture.count("turn");
    let tools = fixture.count("tool_event");

    fixture.index(KIND_CLAUDE, true);
    assert_eq!(fixture.count("turn"), turns);
    assert_eq!(fixture.count("tool_event"), tools);

    fixture.index(KIND_CLAUDE, true);
    assert_eq!(fixture.count("turn"), turns);
    assert_eq!(fixture.count("tool_event"), tools);
}

fn saved_costs(f: &Fixture) -> (f64, f64, i64, i64) {
    f.conn().query_row(
        "SELECT session.cost_usd, sum(r.cost_usd), sum(r.turns), sum(r.output_tokens)
         FROM session JOIN rollup_turn_session_day_v2 r USING(kind,session_id)
         WHERE session.kind='claude' AND session.session_id='S1' GROUP BY session.session_id",
        [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
    ).unwrap()
}

#[test]
fn full_reingest_replaces_readable_sources_and_preserves_missing_history() {
    let f = Fixture::new();
    let missing = f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    f.write("S2.jsonl", CLAUDE_IO_SESSION);
    f.index(KIND_CLAUDE, false);
    let before = ["source_file", "session", "turn", "tool_event", "usage_occurrence",
        "rollup_turn_session_day_v2"].map(|table| (table, f.count(table)));
    let costs = saved_costs(&f);
    std::fs::rename(missing, f.archive.join("unavailable")).unwrap();
    let changed = CLAUDE_IO_SESSION.join("\n").replace("最初の指示です", "次の指示です");
    f.write("S2.jsonl", &[&changed]);

    for _ in 0..2 {
        let report = f.index(KIND_CLAUDE, true);
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        assert_eq!(report.files_done, 1);
        for (table, count) in before {
            assert_eq!(f.count(table), count, "{table}");
        }
        let prompt: String = f.conn().query_row(
            "SELECT first_prompt FROM session WHERE session_id='S2'", [], |r| r.get(0),
        ).unwrap();
        assert_eq!(prompt, "次の指示です");
        assert_eq!(saved_costs(&f), costs);
    }
}

#[test]
fn records_r2_full_reingest_skips_only_the_malformed_record() {
    let f = Fixture::new();
    f.write("S1.jsonl", &[CLAUDE_SPLIT_REQUEST[0], "{"]);
    f.index(KIND_CLAUDE, false);
    assert_eq!(f.count("tool_event"), 0);
    f.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);

    for _ in 0..2 {
        let report = f.index(KIND_CLAUDE, true);
        assert!(!report.cancelled && report.errors.is_empty(), "{report:?}");
        assert_eq!(f.count("turn"), 1);
        assert_eq!(f.count("tool_event"), 1);
        let (lines, error): (i64, String) = f.conn().query_row(
            "SELECT parsed_lines, parse_error FROM source_file WHERE session_id='S1'",
            [], |r| Ok((r.get(0)?, r.get(1)?)),
        ).unwrap();
        assert_eq!(lines, 3);
        assert_eq!(error, "complete invalid JSON/UTF-8 records skipped (1)");
    }
}

#[tokio::test]
async fn records_r2_writer_failure_stops_dispatching_reads() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, OnceLock, atomic::{AtomicBool, AtomicUsize, Ordering}};
    use std::time::{Duration, Instant};

    let f = Fixture::new();
    for i in 0..48 {
        f.write(&format!("{i}.jsonl"), CLAUDE_SPLIT_REQUEST);
    }
    f.conn().execute_batch("CREATE TRIGGER fail_write BEFORE INSERT ON source_file
        BEGIN SELECT RAISE(ABORT,'injected source write failure'); END;").unwrap();
    let mut options = IndexOptions::new(f.db.clone());
    options.full = true;
    options.roots = vec![(KIND_CLAUDE, f.logs.clone())];
    let cancel = Arc::new(AtomicBool::new(false));
    let reads = Arc::new(AtomicUsize::new(0));
    let (flag, count) = (cancel.clone(), reads.clone());
    let first = OnceLock::new();
    let _hook = index::observe_reader(&f.db, Arc::new(move || {
        // Let the first file reach the writer. Hold the subsequent readers
        // briefly so the failing writer gets a turn even on a fast machine.
        let start = first.get_or_init(Instant::now);
        if count.fetch_add(1, Ordering::SeqCst) > 0 {
            while !flag.load(Ordering::SeqCst) && start.elapsed() < Duration::from_secs(2) {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
    }));
    let err = index::run_index(options, cancel.clone(), None).await.unwrap_err();
    assert!(err.contains("injected source write failure"), "{err}");
    assert!(cancel.load(Ordering::SeqCst));
    assert!(reads.load(Ordering::SeqCst) < 48);
    assert_eq!(f.count("session"), 0);
}

#[test]
fn records_r2_one_failed_source_keeps_its_rows_and_warns_while_others_refresh() {
    for scene in ["archive", "truncated", "different_id", "unindexed"] {
        let f = Fixture::new();
        let archive = scene == "archive";
        let first = if archive {
            f.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST)
        } else {
            f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST)
        };
        f.index_with_archive(KIND_CLAUDE, false);
        let costs = saved_costs(&f);
        let cursor = || f.conn().query_row(
            "SELECT path, parsed_bytes, parsed_lines, last_indexed, parse_error FROM source_file
             WHERE session_id='S1'", [], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?, r.get::<_, i64>(3)?, r.get::<_, Option<String>>(4)?)),
        ).unwrap();
        let old = cursor();
        let failed = match scene {
            "archive" => {
                std::fs::write(&first, b"not gzip").unwrap();
                first
            }
            "truncated" => f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]),
            "different_id" => f.write("S1.jsonl", &[&CLAUDE_SPLIT_REQUEST.join("\n").replace("S1", "foreign")]),
            _ => {
                let path = f.write_gzip(KIND_CLAUDE, "new.jsonl.gz", CLAUDE_SPLIT_REQUEST);
                std::fs::write(&path, b"not gzip").unwrap();
                path
            }
        };
        f.write("S2.jsonl", CLAUDE_IO_SESSION);
        let report = f.index_with_archive(KIND_CLAUDE, true);
        assert!(!report.cancelled);
        assert_eq!(report.errors.len(), 1, "{scene}: {report:?}");
        assert!(report.errors[0].contains(failed.to_str().unwrap()));
        assert_eq!(f.count("session"), 2, "{scene}");
        assert_eq!(f.count("source_file"), 2, "{scene}");
        assert_eq!(saved_costs(&f), costs, "{scene}");
        if scene != "unindexed" {
            assert_eq!(cursor(), old, "{scene}");
        }
        assert_eq!(f.conn().query_row("SELECT count(*) FROM session WHERE session_id='S2'",
            [], |r| r.get::<_, i64>(0)).unwrap(), 1);
    }
}

fn shared_snapshot(f: &Fixture) -> (Vec<(String, i64, i64, i64)>, f64, i64, i64) {
    let db = f.conn();
    let cursors = db.prepare("SELECT path, parsed_bytes, parsed_lines, last_indexed FROM source_file
        WHERE session_id='S2' ORDER BY path").unwrap().query_map([], |r|
        Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap()
        .collect::<Result<Vec<_>, _>>().unwrap();
    let (cost, tools, turns) = db.query_row("SELECT cost_usd,
        (SELECT count(*) FROM tool_event WHERE session_id='S2'),
        (SELECT count(*) FROM turn WHERE session_id='S2')
        FROM session WHERE session_id='S2'", [],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
    (cursors, cost, tools, turns)
}

fn assert_s3_replacement_rejected(middle: &[u8], appended: &[&str]) {
    let f = Fixture::new();
    let path = f.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    f.index(KIND_CLAUDE, false);
    let snapshot = || {
        f.conn()
            .query_row(
                "SELECT parsed_bytes, parsed_lines, last_indexed, parse_error,
                    (SELECT count(*) FROM turn WHERE session_id='S3'),
                    (SELECT sum(output_tokens) FROM turn WHERE session_id='S3'),
                    (SELECT count(*) FROM usage_occurrence WHERE source_session_id='S3'),
                    (SELECT sum(output_tokens) FROM rollup_turn_session_day_v2 WHERE session_id='S3')
                 FROM source_file WHERE session_id='S3'",
                [],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, i64>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, Option<String>>(3)?,
                        r.get::<_, i64>(4)?,
                        r.get::<_, i64>(5)?,
                        r.get::<_, i64>(6)?,
                        r.get::<_, i64>(7)?,
                    ))
                },
            )
            .unwrap()
    };
    let before = snapshot();
    assert_eq!((before.1, before.4, before.6), (3, 3, 3));
    assert_eq!((before.5, before.7), (100_000_020, 100_000_020));

    let mut bytes = std::fs::read(&path).unwrap();
    let start = CLAUDE_MIXED_MODELS[0].len() + 1;
    bytes.splice(
        start..start + CLAUDE_MIXED_MODELS[1].len(),
        middle.iter().copied(),
    );
    std::fs::write(&path, bytes).unwrap();
    f.append("S3.jsonl", appended);
    f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    for _ in 0..2 {
        let report = f.index(KIND_CLAUDE, true);
        assert_eq!(snapshot(), before);
        assert_eq!(report.reimport.unreadable, 1);
        assert_eq!(report.reimport.details, ["S3.jsonl（壊れている）"]);
        assert_eq!(report.errors, [path.to_string_lossy().into_owned()]);
        assert_eq!(f.count("session"), 2);
        assert_eq!(f.count("tool_event"), 1);
    }
    f.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 0);
    assert_eq!(snapshot().4, 3);
}

#[test]
fn full_reingest_keeps_a_previously_readable_turn_when_one_line_breaks() {
    for byte in [b'!', 0xff] {
        let mut middle = CLAUDE_MIXED_MODELS[1].as_bytes().to_vec();
        middle[0] = byte;
        assert_s3_replacement_rejected(&middle, &[]);
    }
}

#[test]
fn full_reingest_keeps_a_turn_replaced_with_an_empty_line() {
    assert_s3_replacement_rejected(b"", &[]);
}

#[test]
fn full_reingest_keeps_a_turn_replaced_with_equal_length_spaces() {
    let spaces = vec![b' '; CLAUDE_MIXED_MODELS[1].len()];
    assert_s3_replacement_rejected(&spaces, &[]);
}

#[test]
fn full_reingest_keeps_a_turn_when_one_type_character_changes() {
    let unknown = CLAUDE_MIXED_MODELS[1].replacen("assistant", "xssistant", 1);
    assert_s3_replacement_rejected(unknown.as_bytes(), &[]);
}

#[test]
fn full_reingest_an_appended_turn_cannot_mask_a_missing_turn() {
    let extra = CLAUDE_UNKNOWN_MODEL[0].replace("S4", "S3");
    assert_s3_replacement_rejected(b"\t", &[&extra]);
}

#[test]
fn full_reingest_does_not_substitute_a_different_execution_on_the_same_line() {
    let other = CLAUDE_MIXED_MODELS[1].replace("m2", "m4");
    assert_s3_replacement_rejected(other.as_bytes(), &[]);
}

#[test]
fn full_reingest_keeps_each_streamed_record_even_if_the_turn_still_exists() {
    let f = Fixture::new();
    f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    f.index(KIND_CLAUDE, false);
    // The two snapshots share an execution key, but only the second has a tool call.
    f.write(
        "S1.jsonl",
        &[CLAUDE_SPLIT_REQUEST[0], CLAUDE_SPLIT_REQUEST[0]],
    );
    let report = f.index(KIND_CLAUDE, true);
    assert_eq!(f.count("tool_event"), 1);
    assert_eq!(report.reimport.unreadable, 1);
}

#[test]
fn full_reingest_accepts_old_and_appended_ignored_lines() {
    let f = Fixture::new();
    let unknown = CLAUDE_MIXED_MODELS[1].replacen("assistant", "xssistant", 1);
    let path = f.write("S3.jsonl", &["", CLAUDE_MIXED_MODELS[0], &unknown, " \t"]);
    f.index(KIND_CLAUDE, false);
    assert_eq!(f.count("turn"), 1);
    f.append("S3.jsonl", &["", CLAUDE_MIXED_MODELS[1], "  ", &unknown]);
    f.index(KIND_CLAUDE, false);
    assert_eq!(f.count("turn"), 2);
    f.append("S3.jsonl", &["", &unknown, CLAUDE_MIXED_MODELS[2], " \t"]);
    for _ in 0..2 {
        let report = f.index(KIND_CLAUDE, true);
        assert!(report.errors.is_empty(), "{report:?}");
        assert_eq!(report.reimport.unreadable, 0);
        assert_eq!(f.count("turn"), 3);
        assert_eq!(f.count("usage_occurrence"), 3);
        let cursor: (u64, u64, Option<String>) = f
            .conn()
            .query_row(
                "SELECT parsed_bytes, parsed_lines, parse_error FROM source_file",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(cursor, (path.metadata().unwrap().len(), 12, None));
    }
}

#[test]
fn full_reingest_preserves_legacy_turns_without_occurrence_positions() {
    let f = Fixture::new();
    f.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    f.conn()
        .execute_batch(
            "CREATE TRIGGER legacy BEFORE INSERT ON usage_occurrence
             BEGIN SELECT RAISE(IGNORE); END;",
        )
        .unwrap();
    f.index(KIND_CLAUDE, false);
    assert_eq!(f.count("usage_occurrence"), 0);
    f.conn()
        .execute(
            "UPDATE turn SET usage_state='legacy', execution_key=NULL",
            [],
        )
        .unwrap();
    let extra = CLAUDE_UNKNOWN_MODEL[0].replace("S4", "S3");
    f.write(
        "S3.jsonl",
        &[CLAUDE_MIXED_MODELS[0], "", CLAUDE_MIXED_MODELS[2], &extra],
    );
    let report = f.index(KIND_CLAUDE, true);
    let total: i64 = f
        .conn()
        .query_row("SELECT sum(output_tokens) FROM turn", [], |r| r.get(0))
        .unwrap();
    assert_eq!(total, 100_000_020);
    assert_eq!(report.reimport.unreadable, 1);

    f.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 0);
}

#[test]
fn full_reingest_checks_legacy_codex_turns_alongside_newer_occurrences() {
    let f = Fixture::new();
    let mut lines = CODEX_TOKEN_COUNTS.to_vec();
    lines[2] = "";
    f.write("CX1.jsonl", &lines);
    f.index(KIND_CODEX, false);
    assert_eq!(f.count("usage_occurrence"), 1);
    // A pre-v3 turn has a native key, but no usage_occurrence or execution key.
    let ts = crate::ailog::parse_ts(Some("2026-08-04T00:00:02Z")).unwrap();
    f.conn()
        .execute(
            "INSERT INTO turn(kind,session_id,seq,request_id,ts,output_tokens)
             VALUES ('codex','CX1',1,?1,?2,100)",
            params![format!("tc:1:{ts}:1100"), ts],
        )
        .unwrap();
    let report = f.index(KIND_CODEX, true);
    assert_eq!(f.count("turn"), 2);
    assert_eq!(report.reimport.unreadable, 1);

    f.write("CX1.jsonl", CODEX_TOKEN_COUNTS);
    assert_eq!(f.index(KIND_CODEX, true).reimport.unreadable, 0);
    assert_eq!(f.count("usage_occurrence"), 2);
    assert_eq!(f.count("turn"), 2);
}

#[test]
fn full_reingest_accepts_codex_fork_records_reassigned_to_the_parent() {
    let f = Fixture::new();
    f.write("CX1.jsonl", &CODEX_TOKEN_COUNTS[..3]);
    let fork = r#"{"type":"session_meta","payload":{"id":"child","forked_from_id":"CX1"}}"#;
    f.write(
        "child.jsonl",
        &[fork, CODEX_TOKEN_COUNTS[1], CODEX_TOKEN_COUNTS[2]],
    );
    f.index(KIND_CODEX, false);
    assert_eq!(f.count("turn"), 1);
    assert_eq!(f.count("usage_occurrence"), 2);

    f.append("child.jsonl", &["", CODEX_TOKEN_COUNTS[3]]);
    let report = f.index(KIND_CODEX, true);
    assert!(report.errors.is_empty(), "{report:?}");
    assert_eq!(f.count("turn"), 2);
    assert_eq!(f.count("usage_occurrence"), 3);
}

#[test]
fn full_reingest_keeps_grok_turns_when_the_completion_becomes_unknown() {
    let f = Fixture::new();
    f.write("G1/updates.jsonl", GROK_UPDATES);
    f.index(KIND_GROK, false);
    assert_eq!(f.count("turn"), 1);
    let changed = GROK_UPDATES
        .join("\n")
        .replace("turn_completed", "turn_xompleted");
    f.write("G1/updates.jsonl", &[&changed]);
    let report = f.index(KIND_GROK, true);
    assert_eq!(f.count("turn"), 1);
    assert_eq!(report.reimport.unreadable, 1);
    f.write("G1/updates.jsonl", GROK_UPDATES);
    assert_eq!(f.index(KIND_GROK, true).reimport.unreadable, 0);
}

#[test]
fn full_reingest_matches_grok_turns_across_both_sources_of_a_session() {
    let f = Fixture::new();
    f.write("a/updates.jsonl", GROK_UPDATES);
    let other = GROK_UPDATES
        .last()
        .unwrap()
        .replace("P1", "P2")
        .replace("G1-6", "G1-7");
    f.write("b/updates.jsonl", &[&other]);
    f.index(KIND_GROK, false);
    assert_eq!(f.count("session"), 1);
    assert_eq!(f.count("turn"), 2);

    let report = f.index(KIND_GROK, true);
    assert!(report.errors.is_empty(), "{report:?}");
    assert_eq!(f.count("source_file"), 2);
    assert_eq!(f.count("turn"), 2);
}

#[test]
fn full_reingest_distinguishes_an_old_skip_from_a_new_error_at_another_line() {
    let f = Fixture::new();
    f.write("S2.jsonl", &["{", CLAUDE_IO_SESSION[1], CLAUDE_IO_SESSION[2]]);
    let initial = f.index(KIND_CLAUDE, true);
    assert_eq!(initial.reimport.unreadable, 0);
    let before = shared_snapshot(&f);
    assert!(before.2 > 0);
    f.write("S2.jsonl", &[CLAUDE_IO_SESSION[0], "{", CLAUDE_IO_SESSION[2]]);
    let report = f.index(KIND_CLAUDE, true);
    assert_eq!(shared_snapshot(&f), before);
    assert_eq!(report.reimport.unreadable, 1);
}

#[test]
fn full_reingest_keeps_codex_checkpoints_when_the_replacement_archive_has_a_bad_line() {
    let f = Fixture::new();
    let original = f.write("CX1.jsonl", CODEX_TOKEN_COUNTS);
    f.index_with_archive(KIND_CODEX, false);
    let snapshot = || f.conn().query_row(
        "SELECT sf.path, sf.parsed_bytes, sf.parsed_lines, cp.source_fingerprint, cp.state_json,
                (SELECT count(*) FROM usage_occurrence), (SELECT count(*) FROM turn)
         FROM source_file sf JOIN usage_checkpoint cp ON cp.source_path=sf.path",
        [], |r| Ok((
            r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?,
            r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?, r.get::<_, i64>(6)?,
        )),
    ).unwrap();
    let before = snapshot();
    assert!(before.5 > 0 && before.6 > 0);
    std::fs::rename(original, f.archive.join("unavailable")).unwrap();
    let mut corrupt = CODEX_TOKEN_COUNTS.to_vec();
    for replacement in ["{", "   "] {
        corrupt[2] = replacement;
        f.write_gzip(KIND_CODEX, "CX1.jsonl.gz", &corrupt);
        let report = f.index_with_archive(KIND_CODEX, true);
        assert_eq!(report.reimport.details, ["CX1.jsonl.gz（壊れている）"]);
        assert_eq!(snapshot(), before);
    }
}

#[test]
fn full_reingest_remembers_skips_across_appends_until_a_line_is_repaired() {
    use std::io::Write;

    let f = Fixture::new();
    let file = f.write("S2.jsonl", &[CLAUDE_IO_SESSION[0], "{"]);
    f.index(KIND_CLAUDE, false);
    std::fs::OpenOptions::new().append(true).open(&file).unwrap()
        .write_all(b"\n\xff\n").unwrap();
    f.append("S2.jsonl", &[CLAUDE_IO_SESSION[2]]);
    f.index(KIND_CLAUDE, false);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 0);

    // Line 2 is now readable. Keeping line 4 invalid must not hide a later regression at 2.
    let mut lines = vec![CLAUDE_IO_SESSION[0], CLAUDE_IO_SESSION[1], "", "{", CLAUDE_IO_SESSION[2]];
    f.write("S2.jsonl", &lines);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 0);
    let repaired = shared_snapshot(&f);
    assert!(repaired.2 > 0);
    lines[1] = "{";
    f.write("S2.jsonl", &lines);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 1);
    assert_eq!(shared_snapshot(&f), repaired);
}

#[test]
fn full_reingest_preserves_rows_if_an_older_database_only_recorded_a_skip_count() {
    let f = Fixture::new();
    f.write("S2.jsonl", &[CLAUDE_IO_SESSION[0], CLAUDE_IO_SESSION[1], "{"]);
    f.index(KIND_CLAUDE, false);
    // Simulate a pre-upgrade database with parse_error but no recorded positions.
    assert_eq!(f.conn().execute(
        "UPDATE index_state SET key='legacy-unrelated' WHERE key GLOB 'skipped_lines:*'", [],
    ).unwrap(), 1);
    let before = shared_snapshot(&f);
    f.write("S2.jsonl", &[CLAUDE_IO_SESSION[0], "{", CLAUDE_IO_SESSION[2]]);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 1);
    assert_eq!(shared_snapshot(&f), before);

    f.write("S2.jsonl", CLAUDE_IO_SESSION);
    assert_eq!(f.index(KIND_CLAUDE, true).reimport.unreadable, 0);
}

#[test]
fn records_r2_shared_source_mismatch_never_commits_half_a_session() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, atomic::AtomicBool};

    for (reverse, corrupt) in [false, true].into_iter().flat_map(|reverse| {
        [None, Some("{"), Some(" ")].map(|corrupt| (reverse, corrupt))
    }) {
        let f = Fixture::new();
        f.write("a.jsonl", &CLAUDE_IO_SESSION[..2]);
        f.write("b.jsonl", &CLAUDE_IO_SESSION[2..]);
        f.write("c.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
        f.index(KIND_CLAUDE, false);
        let before = shared_snapshot(&f);
        assert_eq!(before.0.len(), 2);
        assert!(before.2 > 0);
        let detail = if let Some(line) = corrupt {
            f.write("a.jsonl", &[CLAUDE_IO_SESSION[0], line]);
            "a.jsonl（壊れている）"
        } else {
            f.write("a.jsonl", &CLAUDE_IO_SESSION[..1]);
            "a.jsonl（途中で短くなった）"
        };
        f.append("c.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
        let mut opts = IndexOptions::new(f.db.clone());
        opts.roots = vec![(KIND_CLAUDE, f.logs.clone())];
        opts.full = true;
        opts.reingest_test_order = Some(reverse);
        let report = tokio::runtime::Runtime::new().unwrap().block_on(index::run_index(
            opts, Arc::new(AtomicBool::new(false)), None,
        )).unwrap();
        assert!(!report.cancelled);
        assert_eq!(report.reimport.unreadable, 1);
        assert_eq!(report.reimport.details, [detail]);
        assert_eq!(shared_snapshot(&f), before);
        assert_eq!(f.count("session"), 2);
        assert_eq!(f.count("source_file"), 3);
        assert_eq!(f.count("tool_event"), before.2 + 1);
    }
}

#[test]
fn records_r3_shared_limit_counts_inflated_bytes_and_keeps_other_sessions() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, atomic::AtomicBool};

    let f = Fixture::new();
    let a = f.write("a.jsonl", &CLAUDE_IO_SESSION[..2]);
    let tail = &CLAUDE_IO_SESSION[2..];
    f.write_gzip(KIND_CLAUDE, "b.jsonl.gz", tail);
    f.index_with_archive(KIND_CLAUDE, false);
    let before = shared_snapshot(&f);
    assert_eq!(before.0.len(), 2);
    f.append("a.jsonl", &[CLAUDE_IO_SESSION[0]]);
    f.write("other.jsonl", CLAUDE_SPLIT_REQUEST);
    let total = a.metadata().unwrap().len() + tail.join("\n").len() as u64 + 1;
    let run = |limit| {
        let mut opts = IndexOptions::new(f.db.clone());
        opts.roots = vec![(KIND_CLAUDE, f.logs.clone())];
        opts.archive_root = Some(f.archive.clone());
        opts.full = true;
        opts.reingest_test_limit = Some(limit);
        tokio::runtime::Runtime::new().unwrap().block_on(index::run_index(
            opts, Arc::new(AtomicBool::new(false)), None,
        )).unwrap()
    };
    let skipped = run(total - 1);
    assert!(!skipped.cancelled);
    assert_eq!(skipped.reimport.unreadable, 1);
    assert_eq!(shared_snapshot(&f), before);
    assert_eq!(f.count("session"), 2);
    let refreshed = run(total);
    assert_eq!(refreshed.reimport.unreadable, 0);
    let updated = shared_snapshot(&f);
    let refreshed_a = updated.0.iter().find(|row| row.0 == a.to_string_lossy()).unwrap();
    assert_eq!(refreshed_a.1 as u64, a.metadata().unwrap().len());
    assert_eq!(shared_snapshot(&f).2, before.2);
}

#[test]
fn records_r3_distinguishes_missing_sessions_and_hides_archive_paths_and_errors() {
    let f = Fixture::new();
    let missing = f.write("a.jsonl", &CLAUDE_IO_SESSION[..2]);
    f.write("b.jsonl", &CLAUDE_IO_SESSION[2..]);
    let archive = f.write_gzip(KIND_CLAUDE, "c.jsonl.gz", CLAUDE_SPLIT_REQUEST);
    f.index_with_archive(KIND_CLAUDE, false);
    let before = shared_snapshot(&f);
    let costs = saved_costs(&f);
    std::fs::rename(&missing, f.archive.join("unavailable")).unwrap();
    std::fs::write(archive, b"bad gzip").unwrap();
    for _ in 0..2 {
        let report = f.index_with_archive(KIND_CLAUDE, true);
        assert_eq!(report.reimport.missing, 1);
        assert_eq!(report.reimport.unreadable, 1);
        assert_eq!(report.reimport.details, ["c.jsonl.gz（壊れている）"]);
        assert_eq!(shared_snapshot(&f), before);
        assert_eq!(saved_costs(&f), costs);
    }
    std::fs::rename(f.logs.join("b.jsonl"), f.archive.join("gone-too")).unwrap();
    let report = f.index(KIND_CLAUDE, true);
    assert_eq!(report.reimport.missing, 2);
    assert_eq!(report.reimport.unreadable, 0);
    assert!(report.reimport.details.is_empty());
}

#[tokio::test]
async fn records_r3_space_failure_leads_with_the_missing_decimal_gb() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, atomic::AtomicBool};

    let f = Fixture::new();
    let mut opts = IndexOptions::new(f.db.clone());
    opts.full = true;
    opts.roots = vec![(KIND_CLAUDE, f.logs.clone())];
    let db = f.db.metadata().map(|m| m.len()).unwrap_or(0);
    let wal = f.db.with_extension("db-wal").metadata().map(|m| m.len()).unwrap_or(0);
    opts.reingest_free_bytes = Some(db + wal + 3 * 1024 * 1024 * 1024 - 1_200_000_000);
    let err = index::run_index(opts, Arc::new(AtomicBool::new(false)), None).await.unwrap_err();
    assert_eq!(err.lines().next(), Some("空きが足りないため、取り込み直しを始めませんでした。あと 1.2 GB の空きが要ります。"));
}

#[tokio::test]
async fn records_r2_full_checks_db_and_wal_plus_three_gib_before_reading() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

    let f = Fixture::new();
    f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    let conn = f.conn();
    conn.execute("INSERT INTO index_state(key,value) VALUES ('space-fixture', '1')", []).unwrap();
    let wal = f.db.with_extension("db-wal").metadata().unwrap().len();
    assert!(wal > 0);
    let needed = f.db.metadata().unwrap().len() + wal + 3 * 1024 * 1024 * 1024;
    let read = Arc::new(AtomicBool::new(false));
    let seen = read.clone();
    let _hook = index::observe_reader(&f.db, Arc::new(move || seen.store(true, Ordering::SeqCst)));
    let mut options = IndexOptions::new(f.db.clone());
    options.roots = vec![(KIND_CLAUDE, f.logs.clone())];
    options.full = true;
    options.reingest_free_bytes = Some(needed - 1);
    let run = |options| index::run_index(options, Arc::new(AtomicBool::new(false)), None);
    let error = run(options.clone()).await.unwrap_err();
    assert!(error.contains(&needed.to_string()) && error.contains(&(needed - 1).to_string()), "{error}");
    assert!(!read.load(Ordering::SeqCst));
    assert_eq!(f.count("source_file"), 0);
    options.reingest_free_bytes = Some(needed);
    assert_eq!(run(options.clone()).await.unwrap().files_done, 1);
    assert!(read.load(Ordering::SeqCst));
    options.full = false;
    options.reingest_free_bytes = Some(0);
    assert!(run(options).await.is_ok());
}

#[test]
fn full_reingest_rolls_back_on_late_cancel() {
    use crate::ailog::index::{self, IndexOptions};
    use std::sync::{Arc, atomic::{AtomicBool, Ordering}};

    let f = Fixture::new();
    f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    f.index(KIND_CLAUDE, false);
    let before = ["source_file", "session", "turn", "tool_event", "usage_occurrence",
        "rollup_turn_session_day_v2"].map(|table| (table, f.count(table)));
    f.write("S2.jsonl", CLAUDE_IO_SESSION);
    let mut options = IndexOptions::new(f.db.clone());
    options.roots = vec![(KIND_CLAUDE, f.logs.clone())];
    options.full = true;
    let costs = saved_costs(&f);
    let cancel = Arc::new(AtomicBool::new(false));
    let flag = cancel.clone();
    let sink: index::ProgressSink = Arc::new(move |progress| {
        if progress.phase == "rollup" {
            flag.store(true, Ordering::SeqCst);
        }
    });
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let report = runtime.block_on(index::run_index(options, cancel, Some(sink))).unwrap();
    assert!(report.cancelled);
    for (table, count) in before {
        assert_eq!(f.count(table), count, "{table}");
    }
    assert_eq!(saved_costs(&f), costs);
    assert_eq!(f.conn().query_row("SELECT session_id FROM session", [],
        |r| r.get::<_, String>(0)).unwrap(), "S1");
}

#[test]
fn full_reingest_preserves_an_incomplete_shared_session_and_refreshes_its_neighbors() {
    let f = Fixture::new();
    let missing = f.write("a.jsonl", &CLAUDE_IO_SESSION[..1]);
    f.write("b.jsonl", &CLAUDE_IO_SESSION[1..]);
    f.index(KIND_CLAUDE, false);
    let before = f.count("tool_event");
    assert!(before > 0);
    f.index(KIND_CLAUDE, true);
    assert_eq!(f.count("tool_event"), before);
    std::fs::rename(missing, f.archive.join("unavailable")).unwrap();
    f.write("c.jsonl", CLAUDE_SPLIT_REQUEST);
    f.index(KIND_CLAUDE, true);
    assert_eq!(f.count("session"), 2);
    assert_eq!(f.count("source_file"), 3);
    assert_eq!(f.count("tool_event"), before + 1);
    let prompt: String = f.conn().query_row(
        "SELECT first_prompt FROM session WHERE session_id='S2'", [], |r| r.get(0),
    ).unwrap();
    assert_eq!(prompt, "最初の指示です");
}

#[test]
fn full_reingest_tracks_a_live_source_moved_to_gzip_once() {
    let f = Fixture::new();
    let path = f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    f.index(KIND_CLAUDE, false);
    std::fs::rename(&path, f.archive.join("unavailable")).unwrap();
    f.write_gzip(KIND_CLAUDE, "S1.jsonl.gz", CLAUDE_SPLIT_REQUEST);
    for _ in 0..2 {
        f.index_with_archive(KIND_CLAUDE, true);
        assert_eq!(f.count("source_file"), 1);
        assert_eq!(f.count("turn"), 1);
        assert_eq!(f.count("tool_event"), 1);
    }
}

#[test]
fn appended_lines_resume_from_the_previous_offset() {
    let fixture = Fixture::new();
    fixture.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    fixture.index(KIND_CLAUDE, false);
    assert_eq!(fixture.count("turn"), 1);
    assert_eq!(fixture.count("tool_event"), 0);

    // The second half of the same request arrives later. It must merge into
    // the existing turn — same requestId — and contribute its tool call.
    fixture.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
    fixture.index(KIND_CLAUDE, false);

    assert_eq!(
        fixture.count("turn"),
        1,
        "the split request stayed one turn"
    );
    assert_eq!(fixture.count("tool_event"), 1);
    let tool_calls: i64 = fixture
        .conn()
        .query_row("SELECT tool_calls FROM turn", [], |row| row.get(0))
        .unwrap();
    assert_eq!(tool_calls, 1);
}

#[test]
fn a_truncated_file_is_reparsed_from_the_start() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);
    assert_eq!(fixture.count("turn"), 3);

    // Rotation: the file shrinks. Resuming from the old offset would read
    // garbage, so the whole file is re-read and the old rows are dropped.
    fixture.write("S3.jsonl", &CLAUDE_MIXED_MODELS[..1]);
    fixture.index(KIND_CLAUDE, false);
    assert_eq!(fixture.count("turn"), 1);

    let parsed: (i64, i64) = fixture
        .conn()
        .query_row(
            "SELECT parsed_bytes, size_bytes FROM source_file",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(parsed.0, parsed.1, "parsed offset tracks the new size");
}

#[test]
fn synthetic_index_benchmark_reports_phase_timings_and_skips_unchanged_files() {
    const FILES: usize = 96;
    const TURNS_PER_FILE: usize = 32;

    let fixture = Fixture::new();
    for file_index in 0..FILES {
        let path = fixture.logs.join(format!("benchmark-{file_index}.jsonl"));
        let mut body = String::new();
        for turn_index in 0..TURNS_PER_FILE {
            body.push_str(&format!(
                r#"{{"type":"assistant","sessionId":"BENCH-{file_index}","requestId":"request-{file_index}-{turn_index}","timestamp":"2026-08-01T00:{:02}:{:02}.000Z","cwd":"C:\\bench","entrypoint":"cli","uuid":"bench-{file_index}-{turn_index}","message":{{"id":"message-{file_index}-{turn_index}","model":"claude-opus-5","role":"assistant","content":[],"usage":{{"input_tokens":100,"output_tokens":200,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}}}"#,
                turn_index / 60,
                turn_index % 60,
            ));
            body.push('\n');
        }
        std::fs::write(path, body).expect("write benchmark transcript");
    }

    let full = fixture.index(KIND_CLAUDE, true);
    assert_eq!(full.files_done, FILES);
    assert_eq!(fixture.count("turn"), (FILES * TURNS_PER_FILE) as i64);

    let unchanged = fixture.index(KIND_CLAUDE, false);
    assert_eq!(unchanged.files_done, 0, "unchanged inputs must not reparse");
    assert_eq!(unchanged.files_skipped, FILES);
    assert_eq!(unchanged.bytes_done, 0);
    assert_eq!(unchanged.sessions, 0, "unchanged inputs must not recompute");

    fixture.append(
        "benchmark-0.jsonl",
        &[r#"{"type":"assistant","sessionId":"BENCH-0","requestId":"request-appended","timestamp":"2026-08-01T01:00:00.000Z","cwd":"C:\\bench","entrypoint":"cli","uuid":"bench-appended","message":{"id":"message-appended","model":"claude-opus-5","role":"assistant","content":[],"usage":{"input_tokens":100,"output_tokens":200,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}"#],
    );
    let appended = fixture.index(KIND_CLAUDE, false);
    assert_eq!(appended.files_done, 1);
    assert_eq!(appended.files_skipped, FILES - 1);
    assert_eq!(appended.sessions, 1, "only the changed session recomputes");

    println!(
        "AILOG_INDEX_BENCH files={FILES} turns={} full_ms={} full_scan_ms={} full_parse_ms={} full_db_write_ms={} full_post_process_ms={} unchanged_ms={} unchanged_scan_ms={} unchanged_parse_ms={} unchanged_db_write_ms={} unchanged_post_process_ms={} append_ms={} append_scan_ms={} append_parse_ms={} append_db_write_ms={} append_post_process_ms={}",
        FILES * TURNS_PER_FILE,
        full.elapsed_ms,
        full.timings.scan_ms,
        full.timings.parse_ms,
        full.timings.db_write_ms,
        full.timings.post_process_ms,
        unchanged.elapsed_ms,
        unchanged.timings.scan_ms,
        unchanged.timings.parse_ms,
        unchanged.timings.db_write_ms,
        unchanged.timings.post_process_ms,
        appended.elapsed_ms,
        appended.timings.scan_ms,
        appended.timings.parse_ms,
        appended.timings.db_write_ms,
        appended.timings.post_process_ms,
    );
}

#[test]
fn a_partial_trailing_line_is_left_for_the_next_pass() {
    let fixture = Fixture::new();
    let path = fixture.logs.join("S1.jsonl");
    // A complete line followed by a half-written one (no trailing newline).
    let body = format!("{}\n{{\"type\":\"assis", CLAUDE_SPLIT_REQUEST[0]);
    std::fs::write(&path, body).unwrap();

    fixture.index(KIND_CLAUDE, false);
    assert_eq!(fixture.count("turn"), 1);
    let (parsed, size): (i64, i64) = fixture
        .conn()
        .query_row(
            "SELECT parsed_bytes, size_bytes FROM source_file",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert!(
        parsed < size,
        "the incomplete tail must not be marked as consumed"
    );
}

// ---------------------------------------------------------------------------
// Derived columns
// ---------------------------------------------------------------------------

#[test]
fn a_mixed_model_session_is_split_per_turn() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);

    let conn = fixture.conn();
    let (model_count, primary): (i64, String) = conn
        .query_row(
            "SELECT model_count, primary_model FROM session WHERE session_id = 'S3'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(model_count, 2);
    // The haiku turn is far more expensive, so it owns the label even though
    // opus ran first and ran twice.
    assert_eq!(primary, "haiku-4.5");

    let report = query::models(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();

    assert_eq!(report.total_sessions, 1);
    assert_eq!(report.mixed_sessions, 1);
    assert_eq!(report.rows.len(), 2);

    let opus = report
        .rows
        .iter()
        .find(|row| row.family == "opus-5")
        .unwrap();
    let haiku = report
        .rows
        .iter()
        .find(|row| row.family == "haiku-4.5")
        .unwrap();
    assert_eq!(opus.turns, 2);
    assert_eq!(haiku.turns, 1);

    // Per-model session counts sum above the session total, because the one
    // session used both. This is model overlap, not work-tag overlap.
    let summed: i64 = report.rows.iter().map(|row| row.sessions).sum();
    assert_eq!(summed, 2);
    assert!(summed > report.total_sessions);
    assert!(!report.overlapping);

    // Share percentages are computed against the true total, so they still
    // add up to 100 even though the session counts overlap.
    let share: f64 = report.rows.iter().map(|row| row.share_pct).sum();
    assert!((share - 100.0).abs() < 1e-6, "share was {share}");
}

#[test]
fn work_tag_session_count_unions_sessions_across_models() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);

    let report = query::models(
        &fixture.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    let row = report
        .by_work_tag
        .iter()
        .find(|row| row.work_tag == "explore")
        .expect("mixed-model fixture should have the explore tag");
    assert_eq!(
        row.per_model
            .iter()
            .map(|entry| entry.sessions)
            .sum::<i64>(),
        2,
        "R1 fixture must exercise the old per-model overcount"
    );
    assert_eq!(
        row.session_count, 1,
        "R1 work-tag sessions must be a union across model buckets"
    );
}

#[test]
fn work_tag_overlapping_reflects_actual_multi_tag_sessions() {
    let single_tag = Fixture::new();
    single_tag.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    single_tag.index(KIND_CLAUDE, false);
    let single_report = query::models(
        &single_tag.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    assert!(
        !single_report.overlapping,
        "R4 a population whose sessions each have one tag must not overlap"
    );

    let multi_tag = Fixture::new();
    multi_tag.write("S2.jsonl", CLAUDE_IO_SESSION);
    multi_tag.index(KIND_CLAUDE, false);
    let multi_report = query::models(
        &multi_tag.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    assert!(
        multi_report.overlapping,
        "R4 a session with multiple tags must report overlap"
    );
}

#[test]
fn handoffs_count_each_model_switch() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);

    let models = query::models(
        &fixture.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "family".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();
    assert!(models.handoffs.is_empty());

    let report = query::model_handoffs(
        &fixture.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "family".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();

    // A -> B -> A yields exactly one hand-off in each direction.
    assert_eq!(report.handoffs.len(), 2);
    let forward = report
        .handoffs
        .iter()
        .find(|h| h.from == "opus-5" && h.to == "haiku-4.5")
        .expect("opus -> haiku");
    let back = report
        .handoffs
        .iter()
        .find(|h| h.from == "haiku-4.5" && h.to == "opus-5")
        .expect("haiku -> opus");
    assert_eq!(forward.count, 1);
    assert_eq!(back.count, 1);
}

#[test]
fn raw_granularity_exposes_switches_inside_one_family() {
    let fixture = Fixture::new();
    fixture.write("rollout-CX2.jsonl", CODEX_HANDOFF);
    fixture.index(KIND_CODEX, false);
    let conn = fixture.conn();

    // terra and sol share the `gpt-5.6` family, so nothing shows at family
    // granularity...
    let family = query::models(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "family".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();
    assert!(family.handoffs.is_empty());
    assert_eq!(family.rows.len(), 1);
    let family_handoffs = query::model_handoffs(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "family".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();
    assert!(family_handoffs.handoffs.is_empty());

    // ...but the tier change is exactly what the operator cares about.
    let raw = query::models(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "raw".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();
    assert_eq!(raw.rows.len(), 2);
    assert!(raw.handoffs.is_empty());
    let raw_handoffs = query::model_handoffs(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions {
            granularity: "raw".to_string(),
            bucket: "day".to_string(),
        },
        NOW,
    )
    .unwrap();
    assert_eq!(raw_handoffs.handoffs.len(), 2);
    assert!(raw_handoffs
        .handoffs
        .iter()
        .any(|h| h.from == "gpt-5.6-terra" && h.to == "gpt-5.6-sol" && h.count == 1));
}

#[test]
fn an_unknown_model_is_reported_rather_than_guessed() {
    let fixture = Fixture::new();
    fixture.write("S4.jsonl", CLAUDE_UNKNOWN_MODEL);
    fixture.index(KIND_CLAUDE, false);
    let conn = fixture.conn();

    let cost: f64 = conn
        .query_row("SELECT cost_usd FROM turn", [], |row| row.get(0))
        .unwrap();
    assert_eq!(cost, 0.0, "no nearby model's rate may be substituted");

    let overview = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();
    assert_eq!(overview.totals.cost_usd, 0.0);
    assert_eq!(
        overview.price_coverage.unknown.models,
        vec!["totally-unknown-model-x".to_string()]
    );
    assert_eq!(overview.price_coverage.covered_token_ratio, 0.0);
    assert_eq!(overview.price_source, "default");

    let row = overview
        .top_models
        .iter()
        .find(|row| row.family == "totally-unknown-model-x")
        .expect("unknown model still appears");
    assert_eq!(row.model_class, crate::ailog::price::ModelClass::Unknown);
    assert_eq!(row.turns, 1);
}

#[test]
fn read_write_and_exec_characters_land_in_their_own_buckets() {
    let fixture = Fixture::new();
    fixture.write("S2.jsonl", CLAUDE_IO_SESSION);
    fixture.index(KIND_CLAUDE, false);

    let detail = query::session_detail(&fixture.conn(), KIND_CLAUDE, "S2").unwrap();
    let io = &detail.cost_breakdown.io_chars;

    assert_eq!(io.read, 10, "Read tool_result");
    assert_eq!(io.exec, 3, "Bash tool_result");
    assert_eq!(io.write, 5, "Edit new_string, measured on the request side");
    assert_eq!(io.fetch, 0);
    // The Edit confirmation (2) plus the unidentifiable tool's output (4).
    assert_eq!(io.other, 6);
    assert_eq!(io.prompt, "最初の指示です".chars().count() as i64);
    assert_eq!(io.estimation, "char_count_only");

    assert_eq!(detail.cost_breakdown.io_files.read_files, 1);
    assert_eq!(detail.cost_breakdown.io_files.written_files, 1);
}

#[test]
fn ingest_and_generate_costs_reconcile_with_the_total() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);

    let detail = query::session_detail(&fixture.conn(), KIND_CLAUDE, "S3").unwrap();
    let ingest = detail.cost_breakdown.ingest.cost_usd;
    let generate = detail.cost_breakdown.generate.cost_usd;
    let total: f64 = detail.turns.iter().map(|turn| turn.cost_usd).sum();

    assert!(total > 0.0);
    assert!(
        (ingest + generate - total).abs() < 1e-9,
        "ingest {ingest} + generate {generate} != total {total}"
    );
    assert!((detail.cost_breakdown.ingest_ratio - ingest / total).abs() < 1e-9);
}

#[test]
fn a_failed_tool_result_marks_the_call_and_feeds_rework() {
    let fixture = Fixture::new();
    fixture.write("S2.jsonl", CLAUDE_IO_SESSION);
    fixture.index(KIND_CLAUDE, false);

    let detail = query::session_detail(&fixture.conn(), KIND_CLAUDE, "S2").unwrap();
    assert_eq!(detail.rework.tool_call_count, 4);
    assert_eq!(detail.rework.tool_error_count, 1);
    assert!((detail.rework.tool_error_rate - 0.25).abs() < 1e-9);
    assert!(detail.rework.score > 0.0);
    assert!(detail.rework.score_note.contains("relative comparison"));
}

#[test]
fn tool_failures_are_attributed_back_to_the_issuing_turn() {
    // Regression guard: a tool result arrives on a later line than the turn
    // that issued the call, so `turn.tool_errors` has to be derived after the
    // fact. It silently stayed zero until a smoke run over real transcripts
    // showed every model at a 0% error rate.
    let fixture = Fixture::new();
    fixture.write("S2.jsonl", CLAUDE_IO_SESSION);
    fixture.index(KIND_CLAUDE, false);

    let detail = query::session_detail(&fixture.conn(), KIND_CLAUDE, "S2").unwrap();
    assert_eq!(detail.turns.len(), 1);
    assert_eq!(detail.turns[0].tool_calls, 4);
    assert_eq!(detail.turns[0].tool_errors, 1);

    let report = query::models(
        &fixture.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    let row = &report.rows[0];
    assert!((row.tool_error_rate - 0.25).abs() < 1e-9);
    // This transcript's last assistant message is a tool call with no closing
    // reply, so the session is abandoned. The rate comes from that stored
    // flag, not from a rework-score proxy.
    assert!(detail.rework.abandoned);
    assert_eq!(row.abandoned_rate, 1.0);
}

#[test]
fn a_session_that_ends_on_a_reply_is_not_abandoned() {
    // Counterpart to the test above: without it, an `abandoned_rate` hard-wired
    // to 1.0 would pass just as happily.
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);

    let detail = query::session_detail(&fixture.conn(), KIND_CLAUDE, "S3").unwrap();
    assert!(!detail.rework.abandoned);

    let report = query::models(
        &fixture.conn(),
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    assert!(report.rows.iter().all(|row| row.abandoned_rate == 0.0));
}

#[test]
fn work_tags_and_goal_keys_reach_the_database() {
    let fixture = Fixture::new();
    fixture.write("S2.jsonl", CLAUDE_IO_SESSION);
    fixture.index(KIND_CLAUDE, false);

    let conn = fixture.conn();
    let (tags, goal): (String, String) = conn
        .query_row(
            "SELECT work_tags, goal_key FROM session WHERE session_id = 'S2'",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    let tags: Vec<String> = serde_json::from_str(&tags).unwrap();
    // 1 of 4 calls is an Edit -> 25% >= 20%.
    assert!(
        tags.contains(&"implement".to_string()),
        "tags were {tags:?}"
    );
    assert_eq!(goal, "i o buckets test");

    let breakdown =
        query::breakdown(&conn, &all_time(), &Filters::default(), "title", NOW).unwrap();
    assert_eq!(breakdown.rows.len(), 1);
    assert_eq!(breakdown.rows[0].key, "i o buckets test");
}

#[test]
fn tag_costs_may_exceed_the_total_without_being_pro_rated() {
    let fixture = Fixture::new();
    fixture.write("S2.jsonl", CLAUDE_IO_SESSION);
    fixture.index(KIND_CLAUDE, false);
    let conn = fixture.conn();

    let report = query::models(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        NOW,
    )
    .unwrap();
    let overview = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();

    let tags: Vec<&str> = report
        .by_work_tag
        .iter()
        .map(|row| row.work_tag.as_str())
        .collect();
    assert!(tags.len() >= 2, "expected several tags, got {tags:?}");

    let tagged_cost: f64 = report
        .by_work_tag
        .iter()
        .flat_map(|row| row.per_model.iter())
        .map(|entry| entry.cost_usd)
        .sum();
    assert!(
        tagged_cost > overview.totals.cost_usd,
        "tag costs {tagged_cost} should exceed the total {} because tags overlap",
        overview.totals.cost_usd
    );
    assert!(report.overlapping);
}

// ---------------------------------------------------------------------------
// Codex end to end
// ---------------------------------------------------------------------------

#[test]
fn codex_sessions_index_and_aggregate() {
    let fixture = Fixture::new();
    fixture.write("rollout-2026-08-04T00-00-00-CX1.jsonl", CODEX_TOKEN_COUNTS);
    fixture.index(KIND_CODEX, false);
    let conn = fixture.conn();

    let overview = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();
    assert_eq!(overview.totals.sessions, 1);
    assert_eq!(overview.totals.turns, 2);
    // Deltas only: 100 + 200, never the cumulative 300.
    assert_eq!(overview.totals.output, 300);
    assert_eq!(overview.totals.input, 1_600);
    assert_eq!(overview.totals.cache_read, 1_400);
    assert_eq!(overview.totals.reasoning, 90);

    // gpt-5.6-terra: input 2.0, output 12, cache read 0.20 per MTok.
    let expected = (1_600.0 * 2.0 + 1_400.0 * 0.20 + 300.0 * 12.0) / 1_000_000.0;
    assert!(
        (overview.totals.cost_usd - expected).abs() < 1e-12,
        "cost was {} expected {expected}",
        overview.totals.cost_usd
    );
    assert_eq!(overview.price_coverage.covered_token_ratio, 1.0);

    let detail = query::session_detail(&conn, KIND_CODEX, "CX1").unwrap();
    assert_eq!(detail.plan_type.as_deref(), Some("pro"));
    assert_eq!(detail.session.origin.as_deref(), Some("unknown"));
}

#[test]
fn samehome_ailog_counts_mycmux_vscode_once_as_other() {
    let fixture = Fixture::new();
    let name = "rollout-2026-08-04T00-00-00-CX1.jsonl";
    let meta = r#"{"timestamp":"2026-08-04T00:00:00.000Z","type":"session_meta","payload":{"id":"CX1","originator":"mycmux","source":"vscode"}}"#;
    let context = r#"{"timestamp":"2026-08-04T00:00:01.000Z","type":"turn_context","payload":{"turn_id":"t1","model":"gpt-5.6-terra","effort":"high"}}"#;
    fixture.write(
        name,
        &[meta, context, CODEX_TOKEN_COUNTS[2], CODEX_TOKEN_COUNTS[3]],
    );

    assert_eq!(fixture.index(KIND_CODEX, false).files_done, 1);
    let again = fixture.index(KIND_CODEX, false);
    assert_eq!(again.files_done, 0);
    assert_eq!(again.files_skipped, 1);
    assert_eq!(fixture.count("session"), 1);
    assert_eq!(fixture.count("turn"), 2);

    let conn = fixture.conn();
    let (entrypoint, origin): (String, String) = conn
        .query_row(
            "SELECT entrypoint, origin FROM session WHERE kind = ?1 AND session_id = ?2",
            params![KIND_CODEX, "CX1"],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(entrypoint, "mycmux");
    assert_eq!(origin, crate::ailog::ORIGIN_OTHER);

    let overview = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();
    assert_eq!(overview.totals.sessions, 1);
    assert_eq!(overview.totals.turns, 2);
    assert_eq!(overview.totals.input, 1_600);
    assert_eq!(overview.totals.output, 300);
    assert_eq!(overview.totals.cache_read, 1_400);
    assert_eq!(overview.totals.reasoning, 90);
}

#[test]
fn catalog_v3_prices_new_and_appended_sessions_and_repairs_untouched_history_in_background() {
    let fixture = Fixture::new();
    let conn = fixture.conn();
    conn.execute("DELETE FROM price WHERE model IN ('gpt-6.2-astra', 'gpt-6.2-sol')", []).unwrap();

    let write_session = |id: &str, model: &str| {
        let filename = format!("rollout-2026-08-04T00-00-00-{id}.jsonl");
        let meta = CODEX_TOKEN_COUNTS[0].replace("CX1", id).replace("\"root\"", &format!("\"{id}\""));
        let context = CODEX_TOKEN_COUNTS[1].replace("gpt-5.6-terra", model)
            .replace("\"t1\"", &format!("\"{id}-t1\""));
        fixture.write(&filename, &[&meta, &context, CODEX_TOKEN_COUNTS[2]]);
        filename
    };
    write_session("N42-untouched", "gpt-6.2-astra");
    let active_file = write_session("N42-active", "gpt-6.2-sol");
    assert_eq!(fixture.index(KIND_CODEX, false).files_done, 2);

    // Reproduce the v3 rows written before the new stems and prices existed.
    conn.execute("UPDATE turn SET model_family=model, model_variant=NULL WHERE kind='codex'", [])
        .unwrap();
    crate::ailog::rollup::mark_all_dirty(&conn).unwrap();
    crate::ailog::rollup::rebuild_dirty(&conn).unwrap();

    let state = |key: &str| -> String {
        conn.query_row("SELECT value FROM index_state WHERE key=?1", [key], |r| r.get(0))
            .unwrap()
    };
    let generation = state("price_generation").parse::<u64>().unwrap();
    crate::ailog::schema::init(&conn).unwrap();
    crate::ailog::migrate::apply(&conn).unwrap();
    assert_eq!(state("price_catalog_version"), "3");
    assert_eq!(state("price_generation"), (generation + 1).to_string());

    let turns = |id: &str| -> Vec<(String, String, f64)> {
        let mut stmt = conn.prepare(
            "SELECT model, model_family, cost_usd FROM turn
             WHERE kind='codex' AND session_id=?1 ORDER BY seq",
        ).unwrap();
        let rows = stmt.query_map([id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?))).unwrap();
        rows.collect::<Result<Vec<_>, _>>().unwrap()
    };
    let untouched = vec![("gpt-6.2-astra".to_owned(), "gpt-6.2-astra".to_owned(), 0.0)];
    assert_eq!(turns("N42-untouched"), untouched);
    assert_eq!(turns("N42-active"), vec![("gpt-6.2-sol".to_owned(), "gpt-6.2-sol".to_owned(), 0.0)]);

    write_session("N42-new", "gpt-6.2-astra");
    assert_eq!(fixture.index(KIND_CODEX, false).files_done, 1);
    let new = turns("N42-new");
    assert_eq!(new.len(), 1);
    assert_eq!((&*new[0].0, &*new[0].1), ("gpt-6.2-astra", "gpt-6.2"));
    assert!((new[0].2 - 0.00896).abs() < 1e-12);

    fixture.append(&active_file, &CODEX_TOKEN_COUNTS[3..]);
    assert_eq!(fixture.index(KIND_CODEX, false).files_done, 1);
    let active = turns("N42-active");
    assert_eq!(active.len(), 2);
    for ((model, family, cost), expected) in active.iter().zip([0.00224, 0.0041]) {
        assert_eq!((model.as_str(), family.as_str()), ("gpt-6.2-sol", "gpt-6.2"));
        assert!((cost - expected).abs() < 1e-12);
    }
    assert_eq!(turns("N42-untouched"), untouched);
    assert!(crate::ailog::migrate::reprice_batch(&conn).unwrap());
    assert_eq!(turns("N42-untouched"), new);
    assert_eq!(turns("N42-active"), active);

    // The series query groups by the persisted family; raw groups use model IDs.
    for (group_by, expected) in [
        ("model", "gpt-6.2"),
        ("model_raw", "gpt-6.2-sol"),
    ] {
        let options = query::SeriesOptions { group_by: group_by.into(), ..Default::default() };
        let series = query::series(&conn, &all_time(), &Filters::default(), &options, NOW).unwrap();
        let groups = series.buckets.iter().flat_map(|bucket| &bucket.groups).collect::<Vec<_>>();
        assert_eq!(groups.iter().any(|group| group.group == "gpt-6.2-astra"), group_by == "model_raw");
        assert!(groups.iter().any(|group| group.group == expected));
    }
}

#[test]
fn grok_indexes_updates_only_and_uses_provider_cost() {
    let fixture = Fixture::new();
    fixture.write("G1/updates.jsonl", GROK_UPDATES);
    fixture.write("G1/events.jsonl", GROK_EVENTS);
    fixture.write(
        "G1/summary.json",
        &[r#"{"info":{"id":"G1","cwd":"C:\\proj\\grok"},"current_model_id":"grok-4.6"}"#],
    );

    let report = fixture.index(KIND_GROK, false);
    assert_eq!(report.files_total, 1, "events.jsonl must be excluded");
    assert_eq!(report.files_done, 1);
    let conn = fixture.conn();

    let session: (String, String, String, i64, String, i64, String, f64) = conn
        .query_row(
            "SELECT kind, session_id, cwd, user_msg_count, first_prompt, turn_count, primary_model, cost_usd FROM session",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                ))
            },
        )
        .unwrap();
    assert_eq!(session.0, KIND_GROK);
    assert_eq!(session.1, "G1");
    assert_eq!(session.2, r"C:\proj\grok");
    assert_eq!(session.3, 1);
    assert_eq!(session.4, "hello world");
    assert_eq!(session.5, 1);
    assert_eq!(session.6, "grok-4.6");
    assert!((session.7 - 0.12345).abs() < 1e-12);

    let turn: (i64, i64, i64, i64, i64, f64) = conn
        .query_row(
            "SELECT input_tokens, output_tokens, cache_read_tokens, cache_write_5m_tokens, reasoning_tokens, cost_usd FROM turn",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?)),
        )
        .unwrap();
    assert_eq!(turn.0, 600);
    assert_eq!(turn.1, 100);
    assert_eq!(turn.2, 400);
    assert_eq!(turn.3, 25);
    assert_eq!(turn.4, 40);
    assert!((turn.5 - 0.12345).abs() < 1e-12);

    let tool: (String, String, String, String) = conn
        .query_row(
            "SELECT name, call_id, target, turn_key FROM tool_event",
            [],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
        )
        .unwrap();
    assert_eq!(tool, ("read_file".to_string(), "call-1".to_string(), r"C:\proj\a.rs".to_string(), "P1".to_string()));
    assert_eq!(fixture.count("source_file"), 1);
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM source_file WHERE path LIKE '%events.jsonl'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
}

#[test]
fn grok_decodes_cwd_from_the_encoded_session_parent() {
    let fixture = Fixture::new();
    fixture.write("C%3A%5Cproj/G1/updates.jsonl", GROK_UPDATES);

    fixture.index(KIND_GROK, false);
    let conn = fixture.conn();
    let cwd: String = conn
        .query_row(
            "SELECT cwd FROM session WHERE kind=?1 AND session_id=?2",
            [KIND_GROK, "G1"],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(cwd, r"C:\proj");
}

#[test]
fn grok_reparses_an_appended_file_without_duplicate_session_metrics() {
    let fixture = Fixture::new();
    fixture.write("G1/updates.jsonl", &GROK_UPDATES[..2]);
    fixture.index(KIND_GROK, false);
    fixture.append("G1/updates.jsonl", &GROK_UPDATES[2..]);
    fixture.index(KIND_GROK, false);

    let conn = fixture.conn();
    let counts: (i64, i64, i64) = conn
        .query_row(
            "SELECT user_msg_count, turn_count, (SELECT COUNT(*) FROM tool_event) FROM session WHERE kind=?1 AND session_id=?2",
            [KIND_GROK, "G1"],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .unwrap();
    assert_eq!(counts, (1, 1, 1));
}

#[test]
fn origin_is_never_claimed_as_mycmux() {
    let fixture = Fixture::new();
    fixture.write("rollout-CX1.jsonl", CODEX_TOKEN_COUNTS);
    fixture.index(KIND_CODEX, false);

    let origins: Vec<String> = {
        let conn = fixture.conn();
        let mut stmt = conn.prepare("SELECT DISTINCT origin FROM session").unwrap();
        let rows = stmt
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .map(|row| row.unwrap())
            .collect();
        rows
    };
    // The launcher is not recorded in either transcript, so `mycmux` can never
    // be proven and is therefore never written.
    assert!(!origins.iter().any(|origin| origin == "mycmux"));
    assert_eq!(origins, vec!["unknown".to_string()]);
}

// ---------------------------------------------------------------------------
// Range plumbing through a real query
// ---------------------------------------------------------------------------

#[test]
fn explicit_range_bounds_filter_the_result_set() {
    let fixture = Fixture::new();
    fixture.write("S3.jsonl", CLAUDE_MIXED_MODELS);
    fixture.index(KIND_CLAUDE, false);
    let conn = fixture.conn();

    // The three turns sit at 00:00:00, 00:00:10 and 00:00:20 on 2026-08-02.
    let base = chrono::DateTime::parse_from_rfc3339("2026-08-02T00:00:00.000Z")
        .unwrap()
        .timestamp_millis();

    let all = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();
    assert_eq!(all.totals.turns, 3);

    let narrow = query::overview(
        &conn,
        &Range {
            from: Some(base + 5_000),
            to: Some(base + 15_000),
            // A preset alongside explicit bounds must be ignored.
            preset: Some("7d".to_string()),
            anchor: None,
        },
        &Filters::default(),
        NOW,
    )
    .unwrap();
    assert_eq!(narrow.totals.turns, 1);
    assert_eq!(narrow.range.label, "custom");
    assert_eq!(narrow.range.from, base + 5_000);
}

/// Smoke test against the operator's real transcripts.
///
/// Ignored by default: it depends on machine-local data and would fail on any
/// other checkout. Run it deliberately with
/// `--ignored --nocapture --exact ailog::tests::index_tests::smoke_real_claude_project`,
/// optionally pointing `AILOG_SMOKE_DIR` at a different transcript directory.
#[test]
#[ignore]
fn smoke_real_claude_project() {
    let dir = std::env::var("AILOG_SMOKE_DIR").unwrap_or_else(|_| {
        crate::ailog::claude_root()
            .expect("claude root")
            .join("C--Users-example-cmux-for-linux-dev-master")
            .to_string_lossy()
            .to_string()
    });
    let dir = std::path::PathBuf::from(dir);
    assert!(dir.is_dir(), "smoke directory not found: {dir:?}");

    let scratch = tempfile::tempdir().expect("tempdir");
    let db = scratch.path().join("smoke.db");

    let report = index_dir(KIND_CLAUDE, &dir, &db, false);
    println!("--- index report ---");
    println!("{}", serde_json::to_string_pretty(&report).unwrap());

    let conn = crate::ailog::open_db(&db).expect("open smoke db");
    let overview = query::overview(
        &conn,
        &all_time(),
        &Filters::default(),
        chrono::Utc::now().timestamp_millis(),
    )
    .expect("overview");
    println!("--- ailog_overview ---");
    println!("{}", serde_json::to_string_pretty(&overview).unwrap());

    let models = query::models(
        &conn,
        &all_time(),
        &Filters::default(),
        &query::ModelsOptions::default(),
        chrono::Utc::now().timestamp_millis(),
    )
    .expect("models");
    println!("--- ailog_models (handoffs / work tags) ---");
    println!(
        "{}",
        serde_json::to_string_pretty(&serde_json::json!({
            "granularity": models.granularity,
            "mixedSessions": models.mixed_sessions,
            "totalSessions": models.total_sessions,
            "handoffs": models.handoffs,
            "byWorkTag": models.by_work_tag,
            "overlapping": models.overlapping,
            "priceCoverage": models.price_coverage,
        }))
        .unwrap()
    );

    // A second pass over unchanged files must add nothing.
    let again = index_dir(KIND_CLAUDE, &dir, &db, false);
    let turns_before: i64 = conn
        .query_row("SELECT COUNT(*) FROM turn", [], |row| row.get(0))
        .unwrap();
    let conn2 = crate::ailog::open_db(&db).expect("reopen");
    let turns_after: i64 = conn2
        .query_row("SELECT COUNT(*) FROM turn", [], |row| row.get(0))
        .unwrap();
    println!(
        "--- idempotency: {} files skipped on rerun, turns {} -> {} ---",
        again.files_skipped, turns_before, turns_after
    );
    assert_eq!(turns_before, turns_after);
    assert_eq!(again.files_done, 0);
}

#[test]
fn price_edits_reprice_the_stored_costs() {
    let fixture = Fixture::new();
    fixture.write("S4.jsonl", CLAUDE_UNKNOWN_MODEL);
    fixture.index(KIND_CLAUDE, false);
    let mut conn = fixture.conn();

    assert_eq!(
        query::overview(&conn, &all_time(), &Filters::default(), NOW)
            .unwrap()
            .totals
            .cost_usd,
        0.0
    );

    query::set_price(
        &mut conn,
        &query::PriceEntry {
            model: "totally-unknown-model-x".to_string(),
            input_per_mtok: 1_000_000.0,
            output_per_mtok: 2_000_000.0,
            cache_read_per_mtok: 0.0,
            cache_write_5m_per_mtok: 0.0,
            cache_write_1h_per_mtok: 0.0,
            source: "user".to_string(),
            updated_at: 0,
        },
    )
    .unwrap();

    let overview = query::overview(&conn, &all_time(), &Filters::default(), NOW).unwrap();
    // 1000 input * $1e6/MTok + 2000 output * $2e6/MTok = 1000 + 4000.
    assert!((overview.totals.cost_usd - 5_000.0).abs() < 1e-6);
    assert_eq!(overview.price_coverage.covered_token_ratio, 1.0);
    assert_eq!(overview.price_source, "mixed");
}

#[test]
fn storage_ailog_low_space_keeps_the_committed_cursor_until_recovery() {
    use crate::util::disk_space::simulate;
    let f = Fixture::new();
    let path = f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    let cursor = || f.conn().query_row("SELECT parsed_bytes FROM source_file", [], |r| r.get::<_, i64>(0)).unwrap();
    f.index(KIND_CLAUDE, false);
    let before = cursor();
    f.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
    let input = std::fs::read(&path).unwrap();
    for free in [Some((3 << 30) - 1), Some((4 << 30) - 1), None] {
        simulate(&f.db, free);
        assert_eq!(f.index(KIND_CLAUDE, false).files_done, 0);
        assert_eq!(cursor(), before);
        assert_eq!(f.count("turn"), 1);
        assert_eq!(f.count("tool_event"), 0);
    }
    simulate(&f.db, Some(4 << 30));
    assert_eq!(f.index(KIND_CLAUDE, false).files_done, 1);
    assert_eq!(cursor(), input.len() as i64);
    assert_eq!(f.count("tool_event"), 1);
    assert_eq!(f.index(KIND_CLAUDE, false).files_done, 0);
    assert_eq!(std::fs::read(&path).unwrap(), input);
}

#[test]
fn storage_ailog_space_lost_during_parse_keeps_the_previous_pass() {
    use crate::util::disk_space::simulate;
    let f = Fixture::new();
    f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    f.index(KIND_CLAUDE, false);
    let snapshot = || f.conn().query_row(
        "SELECT parsed_bytes, (SELECT value FROM index_state WHERE key='last_finished_at') FROM source_file",
        [], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
    ).unwrap();
    let before = snapshot();
    f.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
    let db = f.db.clone();
    let _hook = crate::ailog::index::observe_reader(&f.db, std::sync::Arc::new(move || {
        simulate(&db, Some(1 << 30));
    }));
    f.index(KIND_CLAUDE, false);
    assert_eq!(snapshot(), before);
    assert_eq!(f.count("tool_event"), 0);
}

#[test]
fn storage_r2_held_writer_truncates_wal_with_another_connection_open() {
    let f = Fixture::new();
    f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    f.index(KIND_CLAUDE, false);
    let other = f.conn();
    other.execute("UPDATE index_state SET value='100' WHERE key='last_finished_at'", []).unwrap();
    let wal = f.db.with_file_name("ailog.db-wal");
    assert!(wal.metadata().unwrap().len() > 0);
    let db = f.db.clone();
    let _hook = crate::ailog::db::observe_write(&f.db, std::sync::Arc::new(move |conn, stage| {
        if stage == "index-before-storage-commit" {
            assert!(!conn.is_autocommit());
            crate::util::disk_space::simulate(&db, Some(0));
        }
    }));
    f.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
    assert!(f.index(KIND_CLAUDE, false).storage_hold.is_some());
    assert_eq!(wal.metadata().unwrap().len(), 0);
    assert_eq!(other.query_row("SELECT COUNT(*) FROM tool_event", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
}

#[test]
fn storage_r2_index_unknown_space_does_not_latch_the_low_space_threshold() {
    let f = Fixture::new();
    f.write("S1.jsonl", CLAUDE_SPLIT_REQUEST);
    crate::util::disk_space::simulate(&f.db, None);
    assert!(f.index(KIND_CLAUDE, false).storage_hold.is_some());
    crate::util::disk_space::simulate(&f.db, Some(3 << 30));
    assert_eq!(f.index(KIND_CLAUDE, false).files_done, 1);
}

#[test]
fn storage_r2_requested_rebuild_survives_a_storage_pause() {
    let f = Fixture::new();
    crate::util::disk_space::simulate(&f.db, Some(0));
    for full in [false, true] {
        let hold = f.index(KIND_CLAUDE, full).storage_hold;
        assert!(hold.is_some());
        assert_eq!(crate::ailog::mirror::retry_args(hold).full, full);
    }
}

#[test]
fn held_reimport_reports_the_resume_threshold_without_initializing_the_database() {
    use crate::util::disk_space::{simulate, GIB, RESUME};

    let f = Fixture::new();
    simulate(&f.db, Some(GIB));
    let ordinary = f.index(KIND_CLAUDE, false).storage_hold.unwrap();
    assert!(serde_json::to_value(ordinary).unwrap()["reimportResumeBytes"].is_null());
    let full = f.index(KIND_CLAUDE, true).storage_hold.unwrap();
    let status = serde_json::to_value(full).unwrap();
    assert_eq!(status["full"], true);
    assert_eq!(status["freeBytes"], GIB);
    assert_eq!(status["reimportResumeBytes"], RESUME);
    assert!(!full.can_resume(Some(RESUME - 1)));
    assert!(full.can_resume(Some(RESUME)));
    assert!(!f.db.exists());

    let unknown = Fixture::new();
    simulate(&unknown.db, None);
    let hold = unknown.index(KIND_CLAUDE, true).storage_hold.unwrap();
    let status = serde_json::to_value(hold).unwrap();
    assert_eq!(status["reason"], "unknown");
    assert!(status["freeBytes"].is_null() && status["reimportResumeBytes"].is_null());
    assert!(hold.can_resume(Some(3 * GIB)));
}

#[test]
fn storage_merge_reimport_held_during_rollup_retries_as_a_full_pass() {
    use crate::ailog::{index, mirror};
    use crate::util::disk_space::{simulate, GIB};
    use std::sync::{Arc, atomic::AtomicBool};

    let f = Fixture::new();
    f.write("S1.jsonl", &CLAUDE_SPLIT_REQUEST[..1]);
    f.index(KIND_CLAUDE, false);
    let snapshot = || f.conn().query_row(
        "SELECT parsed_bytes, (SELECT value FROM index_state WHERE key='last_finished_at') FROM source_file",
        [], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
    ).unwrap();
    let before = snapshot();
    f.append("S1.jsonl", &CLAUDE_SPLIT_REQUEST[1..]);
    let mut options = index::IndexOptions::new(f.db.clone());
    options.roots = vec![(KIND_CLAUDE, f.logs.clone())];
    options.full = true;
    let db = f.db.clone();
    let sink: index::ProgressSink = Arc::new(move |progress| {
        if progress.phase == "rollup" {
            simulate(&db, Some(2 * GIB));
        }
    });
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let report = runtime.block_on(index::run_index(options, Arc::new(AtomicBool::new(false)), Some(sink))).unwrap();
    let hold = report.storage_hold.expect("reimport must pause even during rollup");
    assert!(!report.cancelled);
    assert_eq!(snapshot(), before);
    assert_eq!(f.count("tool_event"), 0);
    assert!(!hold.can_resume(Some(4 * GIB - 1)));
    assert!(hold.can_resume(Some(4 * GIB)));
    simulate(&f.db, Some(4 * GIB));
    let retry = mirror::retry_args(Some(hold));
    assert!(retry.full);
    let done = f.index(KIND_CLAUDE, retry.full);
    assert!(done.storage_hold.is_none() && !done.cancelled);
    assert_eq!(done.files_done, 1);
    assert!(snapshot().0 > before.0);
    assert_eq!(f.count("tool_event"), 1);
}
