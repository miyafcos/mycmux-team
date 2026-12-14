use std::path::Path;

use serde_json::{json, Value};
use tempfile::TempDir;

use super::model::{CapsuleState, IngestInput, JournalEvent, SearchFilters};
use super::store;
use super::try_ingest_at;
use crate::livebrief::SemanticEventEnvelope;

struct Fixture {
    _dir: TempDir,
    db_path: std::path::PathBuf,
    source_log: std::path::PathBuf,
}

impl Fixture {
    fn new() -> Self {
        let dir = tempfile::tempdir().expect("tempdir");
        Self {
            db_path: dir.path().join("history.db"),
            source_log: dir.path().join("transcript.jsonl"),
            _dir: dir,
        }
    }
}

fn envelope(id: &str, offset: u64, timestamp: i64, kind: Value) -> SemanticEventEnvelope {
    serde_json::from_value(json!({
        "eventId": id,
        "sourceRevision": 1,
        "occurredAt": timestamp,
        "sourceByteStart": offset,
        "sourceByteEnd": offset + 1,
        "kind": kind,
    }))
    .expect("semantic event fixture")
}

fn journal(id: &str, offset: u64, timestamp: i64, kind: Value) -> JournalEvent {
    let raw = format!("{{\"fixture\":\"{id}\",\"offset\":{offset}}}");
    JournalEvent::from_raw_line(envelope(id, offset, timestamp, kind), &raw)
}

fn input<'a>(
    source_log: &'a Path,
    events: &'a [JournalEvent],
    agent_session_id: &'a str,
    pty_session_id: &'a str,
    repo_id: Option<&'a str>,
    branch: Option<&'a str>,
) -> IngestInput<'a> {
    IngestInput {
        logical_session_id: agent_session_id,
        agent_session_id,
        agent_kind: "codex",
        pty_session_id,
        repo_id,
        cwd: Some("C:\\repo"),
        branch,
        source_log,
        events,
    }
}

fn user(text: &str) -> Value {
    json!({"type":"userMessage","kind":"taskStart","text":text,"digest":"digest"})
}

fn agent(text: &str) -> Value {
    json!({"type":"agentMessage","text":text})
}

fn tool_start(tool: &str, target: &str) -> Value {
    json!({"type":"toolStart","call_id":"call-1","tool":tool,"target":target})
}

fn tool_end(tool: &str, target: &str, ok: bool, summary: Option<&str>) -> Value {
    json!({"type":"toolEnd","call_id":"call-1","tool":tool,"target":target,"ok":ok,"summary":summary})
}

fn file_change(path: &str) -> Value {
    json!({"type":"fileChange","path":path,"change":"modified"})
}

fn test_result(pass: u64, fail: u64) -> Value {
    json!({"type":"testResult","pass":pass,"fail":fail})
}

fn error(text: &str) -> Value {
    json!({"type":"error","fingerprint":"error-1","text":text})
}

#[test]
fn short_turn_matches_the_previous_capsule_rebuild() {
    assert_matches_previous_capsules(9, 2);
}

#[test]
fn long_turn_matches_the_previous_capsule_rebuild() {
    assert_matches_previous_capsules(4096, 257);
}

fn rebuild_capsules(request: &IngestInput<'_>) -> Vec<super::model::MachineTurnCapsule> {
    let mut ordered: Vec<_> = request.events.iter().map(|event| &event.envelope).collect();
    ordered.sort_by(|a, b| {
        let index = super::model::event_index;
        (a.source_byte_start, index(&a.event_id), &a.event_id).cmp(&(
            b.source_byte_start,
            index(&b.event_id),
            &b.event_id,
        ))
    });
    let stored: Vec<_> = ordered
        .into_iter()
        .map(|event| super::model::StoredEvent {
            event_id: event.event_id.clone(),
            timestamp: event.occurred_at,
            payload_json: super::model::payload_json(event).unwrap(),
        })
        .collect();
    super::capsule::build_capsules(
        request.logical_session_id,
        &request.source_log.to_string_lossy(),
        &stored,
    )
}

#[test]
fn several_user_messages_in_one_round_and_at_one_offset_leave_the_last_turn_open() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let events = [
        journal("record:0", 0, 100, user("first request")),
        journal(
            "record:1",
            0,
            100,
            user("follow-up from the same source line"),
        ),
        journal("edit:0", 10, 110, file_change("follow-up.txt")),
        journal("next:0", 20, 120, user("next request")),
    ];
    for (prefix, inserted) in [(2, 2), (3, 1), (4, 1)] {
        let request = input(
            &fixture.source_log,
            &events[..prefix],
            "test",
            "pane",
            None,
            None,
        );
        let expected = rebuild_capsules(&request);
        assert_eq!(writer.ingest(&[request]).unwrap().event_inserts, inserted);
        assert_eq!(store::capsules_at(&fixture.db_path).unwrap(), expected);
    }
}

#[test]
fn reordered_input_reduces_capsules_in_persisted_source_order() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let events = [
        journal("later:0", 20, 400, file_change("second.txt")),
        journal("edit:10", 10, 300, file_change("tie-ten.txt")),
        journal("user:0", 0, 100, user("in source order")),
        journal("edit:2", 10, 200, file_change("tie-two.txt")),
    ];
    let request = input(&fixture.source_log, &events, "test", "pane", None, None);
    let expected = rebuild_capsules(&request);
    assert_eq!(
        writer.ingest(&[request]).unwrap().event_inserts,
        events.len()
    );
    let capsules = store::capsules_at(&fixture.db_path).unwrap();
    assert_eq!(capsules, expected);
    assert_eq!(
        capsules[0].written_files,
        ["tie-two.txt", "tie-ten.txt", "second.txt"]
    );
}

#[test]
fn one_round_uses_separate_open_turns_for_each_logical_session_and_log() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let logs: Vec<_> = (0..3)
        .map(|index| {
            fixture
                .source_log
                .with_file_name(format!("log-{index}.jsonl"))
        })
        .collect();
    let sessions = ["first", "second", "first"];
    for offset in [0, 10] {
        let events: Vec<_> = (0..3)
            .map(|index| {
                vec![journal(
                    &format!("{index}-{offset}:0"),
                    offset,
                    100 + offset as i64 + index as i64,
                    if offset == 0 {
                        user("open")
                    } else {
                        file_change(&format!("file-{index}.txt"))
                    },
                )]
            })
            .collect();
        let requests: Vec<_> = (0..3)
            .map(|i| input(&logs[i], &events[i], sessions[i], "pane", None, None))
            .collect();
        assert_eq!(writer.ingest(&requests).unwrap().event_inserts, 3);
        assert_eq!(writer.inspect_writer(|_, count| count), Some(3));
    }
    let capsules = store::capsules_at(&fixture.db_path).unwrap();
    assert_eq!(capsules.len(), 3);
    for (index, capsule) in capsules.iter().enumerate() {
        assert_eq!(capsule.logical_session_id, sessions[index]);
        assert_eq!(capsule.source_log, logs[index].to_string_lossy());
        assert_eq!(capsule.written_files, [format!("file-{index}.txt")]);
    }
}

#[test]
fn the_sixty_fifth_open_turn_clears_the_cache_and_an_evicted_turn_resumes() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    for index in 0..65 {
        let log = fixture
            .source_log
            .with_file_name(format!("log-{index}.jsonl"));
        let events = [
            journal("user:0", 0, index, user("open a turn")),
            journal("first:0", 10, index + 1, file_change("first.txt")),
        ];
        let session = format!("seat-{index}");
        let request = input(&log, &events, &session, "pane", None, None);
        assert_eq!(writer.ingest(&[request]).unwrap().event_inserts, 2);
        assert_eq!(
            writer.inspect_writer(|_, count| count),
            Some(if index == 64 { 1 } else { index as usize + 1 })
        );
    }
    let log = fixture.source_log.with_file_name("log-0.jsonl");
    let appended = [journal("next:0", 20, 100, file_change("appended.txt"))];
    assert_eq!(
        writer
            .ingest(&[input(&log, &appended, "seat-0", "pane", None, None)])
            .unwrap()
            .event_inserts,
        1
    );
    let capsules = store::capsules_at(&fixture.db_path).unwrap();
    assert_eq!(capsules.len(), 65);
    assert_eq!(capsules[0].written_files, ["first.txt", "appended.txt"]);
    assert_eq!(
        capsules[0].evidence_event_ids,
        ["user:0", "first:0", "next:0"]
    );
}

#[test]
fn the_next_round_reopens_a_writer_after_an_error_or_an_open_transaction() {
    for leave_transaction_open in [false, true] {
        let fixture = Fixture::new();
        let writer = store::HistoryStore::new(fixture.db_path.clone());
        let first = [
            journal("user:0", 0, 100, user("start")),
            journal("first:0", 10, 101, file_change("first.txt")),
        ];
        let ingest = |events| {
            writer.ingest(&[input(
                &fixture.source_log,
                events,
                "seat",
                "pane",
                None,
                None,
            )])
        };
        ingest(&first).unwrap();
        writer
            .inspect_writer(|connection, count| {
                assert_eq!(count, 1);
                let limit: i64 = connection
                    .pragma_query_value(None, "journal_size_limit", |row| row.get(0))
                    .unwrap();
                assert_eq!(limit, 64 * 1024 * 1024);
                if leave_transaction_open {
                    connection.execute_batch("BEGIN IMMEDIATE").unwrap();
                    assert!(!connection.is_autocommit());
                } else {
                    // A read-only connection cannot serve as the history writer.
                    connection.pragma_update(None, "query_only", true).unwrap();
                }
            })
            .unwrap();

        let retry = [journal("retry:0", 20, 102, file_change("retry.txt"))];
        assert!(ingest(&retry).is_err());
        assert_eq!(writer.inspect_writer(|_, count| count), None);
        assert_eq!(store::event_count_at(&fixture.db_path).unwrap(), 2);
        assert_eq!(ingest(&retry).unwrap().event_inserts, 1);
        assert_eq!(
            writer.inspect_writer(|connection, count| (connection.is_autocommit(), count)),
            Some((true, 1))
        );
        let capsules = store::capsules_at(&fixture.db_path).unwrap();
        assert_eq!(capsules[0].written_files, ["first.txt", "retry.txt"]);
        assert_eq!(
            capsules[0].evidence_event_ids,
            ["user:0", "first:0", "retry:0"]
        );
    }
}

fn assert_matches_previous_capsules(event_count: usize, round_size: usize) {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let second_writer = store::HistoryStore::new(fixture.db_path.clone());
    let mut events = vec![journal("user:0", 0, 100, user("begin work"))];
    for index in 0..event_count {
        let kind = match index % 8 {
            0 => tool_end("READ", "src/one.rs", true, None),
            1 => file_change("src/two.rs"),
            2 => tool_end("shell_command", "cargo test", true, None),
            3 => test_result(8, 1),
            4 => tool_end("bash", "check", false, Some("it failed")),
            5 => error("a repeated error"),
            6 => agent("ordinary text"),
            _ => tool_end("write", "src/two.rs", true, None),
        };
        // Two events per simulated source record, ordered by the event index.
        let offset = (index / 2 + 1) as u64 * 10;
        events.push(journal(
            &format!("record-{offset}:{}", index % 2),
            offset,
            101 + index as i64,
            kind,
        ));
    }
    events.push(journal(
        "next:0",
        (event_count + 1) as u64 * 10,
        5000,
        user("close the turn"),
    ));
    let source_log = fixture.source_log.to_string_lossy();

    let mut prefix_len = 1;
    let mut round = 0;
    while prefix_len <= events.len() {
        let request = input(
            &fixture.source_log,
            &events[..prefix_len],
            "capsules",
            "pty-1",
            None,
            None,
        );
        // One independent connection advances the turn mid-stream. A cached
        // writer must resume from the durable capsule when it comes back.
        let store = if round == 1 { &second_writer } else { &writer };
        let stats = store.ingest(&[request]).unwrap();
        assert_eq!(stats.capsule_events_read, 0);
        assert!(stats.event_inserts > 0);

        let stored: Vec<_> = events[..prefix_len]
            .iter()
            .map(|event| super::model::StoredEvent {
                event_id: event.envelope.event_id.clone(),
                timestamp: event.envelope.occurred_at,
                payload_json: super::model::payload_json(&event.envelope).unwrap(),
            })
            .collect();
        let expected = super::capsule::build_capsules("capsules", &source_log, &stored);
        assert_eq!(
            store::capsules_at(&fixture.db_path).unwrap(),
            expected,
            "round {round}"
        );

        if prefix_len == events.len() {
            break;
        }
        prefix_len = (prefix_len + round_size).min(events.len());
        // A high-water mark is an offset, so keep a source record together.
        while prefix_len < events.len()
            && events[prefix_len - 1].envelope.source_byte_start
                == events[prefix_len].envelope.source_byte_start
        {
            prefix_len += 1;
        }
        round += 1;
    }
}

#[test]
fn wal_reader_keeps_its_snapshot_while_a_round_commits_and_can_checkpoint_afterwards() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let first = [journal("user:0", 0, 100, user("snapshot marker"))];
    writer
        .ingest(&[input(
            &fixture.source_log,
            &first,
            "test",
            "pty-1",
            None,
            None,
        )])
        .unwrap();

    let mut reader = writer.reader().unwrap();
    let snapshot = reader.transaction().unwrap();
    let count = |conn: &rusqlite::Connection| {
        conn.query_row("SELECT COUNT(*) FROM events", [], |row| {
            row.get::<_, i64>(0)
        })
        .unwrap()
    };
    assert_eq!(count(&snapshot), 1);

    let after = [journal("agent:0", 10, 101, agent("committed WAL marker"))];
    let other = [journal("other:0", 0, 101, user("other seat marker"))];
    let other_path = fixture.source_log.with_file_name("other.jsonl");
    let stats = writer
        .ingest(&[
            input(&fixture.source_log, &after, "test", "pty-1", None, None),
            input(&other_path, &other, "other", "pty-2", None, None),
        ])
        .unwrap();
    assert_eq!(stats.event_inserts, 2);
    assert_eq!(count(&snapshot), 1);
    assert_eq!(
        writer
            .search("committed WAL marker", &SearchFilters::default(), 10)
            .unwrap()[0]
            .event_id,
        "agent:0"
    );

    let checkpointer = rusqlite::Connection::open(&fixture.db_path).unwrap();
    let checkpoint = || {
        checkpointer
            .query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| {
                Ok((row.get::<_, i64>(1)?, row.get::<_, i64>(2)?))
            })
            .unwrap()
    };
    let (frames, written) = checkpoint();
    assert!(
        frames > written,
        "the pinned reader should retain newer WAL frames"
    );
    snapshot.commit().unwrap();
    assert_eq!(count(&reader), 3);
    assert!(reader
        .execute("UPDATE logical_sessions SET last_seen_at=0", [])
        .is_err());
    let (frames, written) = checkpoint();
    assert_eq!(frames, written);
}

#[test]
fn a_failed_source_rolls_back_its_partial_writes_and_other_sources_commit() {
    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let first = [journal("user:0", 0, 100, user("start"))];
    writer
        .ingest(&[input(
            &fixture.source_log,
            &first,
            "test",
            "pty-1",
            None,
            None,
        )])
        .unwrap();
    let bad = [
        journal("partial:0", 10, 101, file_change("rolled-back.txt")),
        journal(
            "overflow:0",
            i64::MAX as u64 + 1,
            102,
            agent("unrepresentable offset"),
        ),
    ];
    let good = [journal("good:0", 10, 103, file_change("kept.txt"))];
    let other_path = fixture.source_log.with_file_name("other.jsonl");
    let other = [journal("other:0", 0, 104, user("other seat"))];
    let stats = writer
        .ingest(&[
            input(&fixture.source_log, &bad, "test", "pty-1", None, None),
            input(&fixture.source_log, &good, "test", "pty-1", None, None),
            input(&other_path, &other, "other", "pty-2", None, None),
        ])
        .unwrap();
    assert_eq!(stats.event_inserts, 2);
    assert_eq!(stats.source_errors, 1);
    assert_eq!(writer.inspect_writer(|_, count| count), Some(2));
    let capsules = store::capsules_at(&fixture.db_path).unwrap();
    assert_eq!(capsules[0].written_files, vec!["kept.txt"]);
    assert_eq!(capsules[0].evidence_event_ids, vec!["user:0", "good:0"]);
    assert_eq!(store::event_count_at(&fixture.db_path).unwrap(), 3);
}

#[test]
fn only_connection_level_sqlite_errors_invalidate_the_writer() {
    use rusqlite::ffi;
    let invalidates = |code| {
        super::HistoryError::from(rusqlite::Error::SqliteFailure(ffi::Error::new(code), None))
            .invalidates_writer()
    };
    for code in [
        ffi::SQLITE_IOERR_READ,
        ffi::SQLITE_CORRUPT,
        ffi::SQLITE_NOTADB,
        ffi::SQLITE_CANTOPEN,
        ffi::SQLITE_READONLY,
        ffi::SQLITE_FULL,
    ] {
        assert!(invalidates(code));
    }
    for code in [
        ffi::SQLITE_CONSTRAINT_UNIQUE,
        ffi::SQLITE_BUSY,
        ffi::SQLITE_LOCKED,
    ] {
        assert!(!invalidates(code));
    }
}

#[test]
fn repeated_source_errors_keep_the_writer_and_commit_other_sources() {
    let home = tempfile::tempdir().unwrap();
    let _owned_home = crate::unit_test_dirs::fixture_home(&home);
    let log = home.path().join("fixture.jsonl");
    let bad = [journal(
        "overflow:0",
        i64::MAX as u64 + 1,
        1,
        agent("invalid offset"),
    )];
    super::with_fixture_store(|| {
        let (_, counts) = crate::diag::cpu::capture(|| {
            let quiet = [journal("quiet:0", 0, 1, user("still open"))];
            assert_eq!(
                super::try_ingest(&[input(&log, &quiet, "quiet", "pane-c", None, None)]),
                1
            );
            for round in 0..2 {
                let good = [journal(
                    &format!("good-{round}:0"),
                    round,
                    2,
                    user("new task"),
                )];
                assert_eq!(
                    super::try_ingest(&[
                        input(&log, &bad, "bad", "pane-a", None, None),
                        input(&log, &good, "good", "pane-b", None, None),
                    ]),
                    1
                );
            }
            // A single-source transaction must also preserve the other open turn.
            assert_eq!(
                super::try_ingest(&[input(&log, &bad, "bad", "pane-a", None, None)]),
                0
            );
        });
        let (opens, cached) = super::with_store(|store| {
            Ok((store.writer_opens(), store.inspect_writer(|_, count| count)))
        })
        .unwrap();
        assert_eq!(opens, 1);
        assert_eq!(cached, Some(2));
        assert_eq!(counts.history_errors, 3);
        assert_eq!(
            store::event_count_at(&store::db_path().unwrap()).unwrap(),
            3
        );
    });
}

#[test]
fn history_checks_identity_once_a_minute_and_writes_to_the_replacement() {
    use std::{
        cell::Cell,
        time::{Duration, Instant},
    };

    let fixture = Fixture::new();
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let replacement = fixture.db_path.with_file_name("replacement.db");
    drop(
        store::HistoryStore::new(replacement.clone())
            .reader()
            .unwrap(),
    );
    let start = Instant::now();
    let probes = Cell::new(0);
    let ingest = |offset, path: &Path, seconds, fail_probe| {
        let events = [journal(
            &format!("id-{offset}:0"),
            offset,
            100,
            user("task"),
        )];
        let source = input(&fixture.source_log, &events, "seat", "pane", None, None);
        writer
            .ingest_with(
                &[source],
                path,
                || start + Duration::from_secs(seconds),
                |path| {
                    probes.set(probes.get() + 1);
                    if fail_probe {
                        Err(std::io::ErrorKind::PermissionDenied.into())
                    } else {
                        store::file_identity(path)
                    }
                },
            )
            .unwrap();
    };
    ingest(0, &fixture.db_path, 0, false);
    // Resolve the path to a second real DB without renaming an open Windows file.
    ingest(1, &replacement, 59, false);
    assert_eq!((probes.get(), writer.writer_opens()), (1, 1));
    ingest(2, &replacement, 60, false);
    assert_eq!((probes.get(), writer.writer_opens()), (2, 2));
    assert_eq!(store::event_count_at(&fixture.db_path).unwrap(), 2);
    assert_eq!(store::event_count_at(&replacement).unwrap(), 1);
    ingest(3, &replacement, 120, false);
    assert_eq!((probes.get(), writer.writer_opens()), (3, 2));
    ingest(4, &replacement, 180, true);
    ingest(5, &replacement, 181, true);
    assert_eq!((probes.get(), writer.writer_opens()), (4, 3));
    assert_eq!(store::event_count_at(&replacement).unwrap(), 4);
    let missing = fixture.db_path.with_file_name("new-history.db");
    ingest(6, &missing, 240, false);
    assert_eq!((probes.get(), writer.writer_opens()), (5, 4));
    assert_eq!(store::event_count_at(&missing).unwrap(), 1);
}

#[test]
fn reopening_a_failed_writer_keeps_the_identity_check_interval() {
    use std::{
        cell::Cell,
        time::{Duration, Instant},
    };
    let fixture = Fixture::new();
    drop(
        store::HistoryStore::new(fixture.db_path.clone())
            .reader()
            .unwrap(),
    );
    let writer = store::HistoryStore::new(fixture.db_path.clone());
    let start = Instant::now();
    let probes = Cell::new(0);
    let ingest = |seconds| {
        let events = [journal(
            &format!("event-{seconds}:0"),
            seconds,
            1,
            user("task"),
        )];
        writer.ingest_with(
            &[input(
                &fixture.source_log,
                &events,
                "seat",
                "pane",
                None,
                None,
            )],
            &fixture.db_path,
            || start + Duration::from_secs(seconds),
            |path| {
                probes.set(probes.get() + 1);
                store::file_identity(path)
            },
        )
    };
    ingest(0).unwrap();
    writer
        .inspect_writer(|conn, _| conn.pragma_update(None, "query_only", true).unwrap())
        .unwrap();
    assert!(ingest(1).is_err());
    assert_eq!(ingest(2).unwrap().event_inserts, 1);
    assert_eq!((probes.get(), writer.writer_opens()), (1, 2));
    ingest(60).unwrap();
    assert_eq!((probes.get(), writer.writer_opens()), (2, 2));
}

#[cfg(unix)]
#[test]
fn a_replaced_history_directory_switches_files_at_the_same_path() {
    use std::time::{Duration, Instant};
    let fixture = Fixture::new();
    let active = fixture._dir.path().join("active");
    let db = active.join("history.db");
    let writer = store::HistoryStore::new(db.clone());
    let start = Instant::now();
    let ingest = |offset, at| {
        let events = [journal(&format!("row-{offset}:0"), offset, 1, user("task"))];
        writer
            .ingest_with(
                &[input(
                    &fixture.source_log,
                    &events,
                    "seat",
                    "pane",
                    None,
                    None,
                )],
                &db,
                || at,
                store::file_identity,
            )
            .unwrap();
    };
    ingest(0, start);
    let retired = fixture._dir.path().join("retired");
    std::fs::rename(&active, &retired).unwrap();
    drop(store::HistoryStore::new(db.clone()).reader().unwrap());
    ingest(1, start + Duration::from_secs(60));
    assert_eq!(writer.writer_opens(), 2);
    assert_eq!(store::event_count_at(&db).unwrap(), 1);
    assert_eq!(
        store::event_count_at(&retired.join("history.db")).unwrap(),
        1
    );
}

#[test]
fn indexing_the_same_tail_twice_does_not_duplicate_events() {
    let fixture = Fixture::new();
    let raw = r#"{"fixture":"one raw record"}"#;
    let events = vec![
        JournalEvent::from_raw_line(envelope("event-1:0", 0, 100, agent("same tail")), raw),
        JournalEvent::from_raw_line(envelope("event-1:1", 0, 100, error("same raw record")), raw),
    ];
    let request = input(&fixture.source_log, &events, "agent-1", "pty-1", None, None);
    store::ingest_at(&fixture.db_path, &request).expect("first ingest");
    store::ingest_at(&fixture.db_path, &request).expect("duplicate ingest");
    assert_eq!(store::event_count_at(&fixture.db_path).expect("count"), 2);
}

#[test]
fn repeated_full_transcript_issues_no_event_insert_or_capsule_work() {
    let fixture = Fixture::new();
    let events = vec![
        journal("user:0", 0, 100, user("keep this open")),
        journal("agent:0", 10, 101, agent("first response")),
    ];
    let request = input(&fixture.source_log, &events, "agent-1", "pty-1", None, None);
    let first = store::ingest_at(&fixture.db_path, &request).expect("first ingest");
    let second = store::ingest_at(&fixture.db_path, &request).expect("repeated ingest");
    assert_eq!(first.event_insert_attempts, 2);
    assert_eq!(second.new_event_count, 0);
    assert_eq!(second.event_insert_attempts, 0);
    assert_eq!(second.event_inserts, 0);
    assert_eq!(second.capsule_events_read, 0);
    assert_eq!(second.capsule_rebuild_count, 0);
    assert_eq!(store::event_count_at(&fixture.db_path).expect("count"), 2);
}

#[test]
fn appending_one_event_updates_only_the_open_capsule() {
    let fixture = Fixture::new();
    let mut history = Vec::new();
    for index in 0..40_u64 {
        history.push(journal(
            &format!("user-{index}:0"),
            index * 20,
            100 + index as i64,
            user(&format!("task {index}")),
        ));
        history.push(journal(
            &format!("agent-{index}:0"),
            index * 20 + 10,
            200 + index as i64,
            agent("response"),
        ));
    }
    store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &history,
            "agent-1",
            "pty-1",
            None,
            None,
        ),
    )
    .expect("initial history");
    let mut appended = history.clone();
    appended.push(journal(
        "command:0",
        800,
        300,
        tool_end("shell_command", "cargo test", true, Some("ok")),
    ));
    let stats = store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &appended,
            "agent-1",
            "pty-1",
            None,
            None,
        ),
    )
    .expect("incremental history");
    assert_eq!(stats.new_event_count, 1);
    assert_eq!(stats.event_insert_attempts, 1);
    assert_eq!(stats.event_inserts, 1);
    assert_eq!(stats.capsule_events_read, 0);
    assert_eq!(stats.capsule_rebuild_count, 1);
    let capsules = store::capsules_at(&fixture.db_path).expect("capsules");
    assert_eq!(capsules.len(), 40);
    assert_eq!(
        capsules.last().expect("open capsule").state,
        CapsuleState::Open
    );
    assert_eq!(
        capsules.last().expect("open capsule").commands,
        vec!["cargo test"]
    );
}

#[test]
fn appending_to_an_open_turn_preserves_facts_evidence_and_state() {
    let fixture = Fixture::new();
    let initial = vec![
        journal("user-1:0", 0, 100, user("first task")),
        journal(
            "read:0",
            10,
            101,
            tool_end("Read", "src/first.rs", true, Some("ok")),
        ),
    ];
    store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &initial,
            "agent-1",
            "pty-1",
            None,
            None,
        ),
    )
    .expect("initial open turn");
    let mut with_write = initial.clone();
    with_write.push(journal("write:0", 20, 102, file_change("src/second.rs")));
    let write_stats = store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &with_write,
            "agent-1",
            "pty-1",
            None,
            None,
        ),
    )
    .expect("open turn append");
    assert_eq!(write_stats.new_event_count, 1);
    assert_eq!(write_stats.capsule_events_read, 0);
    let capsules = store::capsules_at(&fixture.db_path).expect("open capsule");
    assert_eq!(capsules.len(), 1);
    assert_eq!(capsules[0].turn_id, "agent-1:user-1:0");
    assert_eq!(capsules[0].state, CapsuleState::Open);
    assert_eq!(capsules[0].read_files, vec!["src/first.rs"]);
    assert_eq!(capsules[0].written_files, vec!["src/second.rs"]);
    assert!(capsules[0]
        .evidence_event_ids
        .contains(&"read:0".to_string()));
    assert!(capsules[0]
        .evidence_event_ids
        .contains(&"write:0".to_string()));

    let mut with_next_user = with_write.clone();
    with_next_user.push(journal("user-2:0", 30, 103, user("second task")));
    store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &with_next_user,
            "agent-1",
            "pty-1",
            None,
            None,
        ),
    )
    .expect("close previous turn");
    let capsules = store::capsules_at(&fixture.db_path).expect("closed and open capsules");
    assert_eq!(capsules.len(), 2);
    assert_eq!(capsules[0].state, CapsuleState::Closed);
    assert_eq!(capsules[0].closed_by_event_id.as_deref(), Some("user-2:0"));
    assert_eq!(capsules[1].state, CapsuleState::Open);
}

#[test]
fn source_identity_not_event_id_controls_idempotency_after_reopen() {
    let fixture = Fixture::new();
    let first = vec![journal("event-1:0", 0, 100, agent("first"))];
    let first_request = input(&fixture.source_log, &first, "agent-1", "pty-1", None, None);
    store::ingest_at(&fixture.db_path, &first_request).expect("first ingest");
    let second = vec![journal("event-1:0", 0, 100, agent("first"))];
    let second_request = input(&fixture.source_log, &second, "agent-1", "pty-2", None, None);
    store::ingest_at(&fixture.db_path, &second_request).expect("reopened ingest");
    assert_eq!(store::event_count_at(&fixture.db_path).expect("count"), 1);
}

#[test]
fn agent_session_id_is_the_current_logical_session_across_pty_restarts() {
    let fixture = Fixture::new();
    let second_source = fixture._dir.path().join("resumed-transcript.jsonl");
    let first = vec![journal("event-1:0", 0, 100, agent("one"))];
    let second = vec![journal("event-2:0", 0, 200, agent("two"))];
    store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &first,
            "agent-42",
            "pty-before",
            None,
            None,
        ),
    )
    .expect("first ingest");
    store::ingest_at(
        &fixture.db_path,
        &input(&second_source, &second, "agent-42", "pty-after", None, None),
    )
    .expect("resumed ingest");
    assert_eq!(
        store::logical_session_count_at(&fixture.db_path).expect("session count"),
        1
    );
    let hits = store::search_at(
        &fixture.db_path,
        "two",
        &SearchFilters {
            logical_session_id: Some("agent-42".to_string()),
            ..SearchFilters::default()
        },
        10,
    )
    .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].logical_session_id, "agent-42");
}

#[test]
fn fts_finds_paths_errors_and_commands_in_bm25_order() {
    let fixture = Fixture::new();
    let events = vec![
        journal("path:0", 0, 100, file_change("src/history/store.rs")),
        journal("error:0", 10, 101, error("database is locked E_BUSY")),
        journal(
            "command:0",
            20,
            102,
            tool_start("shell_command", "cargo test --release"),
        ),
        journal("bm25-low:0", 30, 103, agent("needle")),
        journal("bm25-high:0", 40, 104, agent("needle needle needle needle")),
    ];
    let request = input(&fixture.source_log, &events, "agent-1", "pty-1", None, None);
    store::ingest_at(&fixture.db_path, &request).expect("ingest");
    for query in ["src/history/store.rs", "E_BUSY", "cargo test --release"] {
        assert!(
            !store::search_at(&fixture.db_path, query, &SearchFilters::default(), 10)
                .expect("fts search")
                .is_empty()
        );
    }
    let bm25 = store::search_at(&fixture.db_path, "needle", &SearchFilters::default(), 10)
        .expect("bm25 search");
    assert!(bm25
        .windows(2)
        .all(|pair| { pair[0].bm25_score.expect("score") <= pair[1].bm25_score.expect("score") }));
}

#[test]
fn search_filters_and_hit_evidence_are_preserved() {
    let fixture = Fixture::new();
    let other_source = fixture._dir.path().join("other.jsonl");
    let first = vec![journal("first:0", 0, 123, agent("shared evidence"))];
    let second = vec![journal("second:0", 0, 456, agent("shared evidence"))];
    store::ingest_at(
        &fixture.db_path,
        &input(
            &fixture.source_log,
            &first,
            "agent-a",
            "pty-a",
            Some("repo-a"),
            Some("main"),
        ),
    )
    .expect("first ingest");
    store::ingest_at(
        &fixture.db_path,
        &input(
            &other_source,
            &second,
            "agent-b",
            "pty-b",
            Some("repo-b"),
            Some("feature"),
        ),
    )
    .expect("second ingest");
    let hits = store::search_at(
        &fixture.db_path,
        "shared evidence",
        &SearchFilters {
            repo_id: Some("repo-a".to_string()),
            branch: Some("main".to_string()),
            logical_session_id: Some("agent-a".to_string()),
            near_timestamp: Some(123),
        },
        10,
    )
    .expect("filtered search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].event_id, "first:0");
    assert_eq!(hits[0].timestamp, 123);
    assert_eq!(hits[0].logical_session_id, "agent-a");
}

#[test]
fn machine_capsules_have_only_machine_facts_and_empty_semantics() {
    let fixture = Fixture::new();
    let events = vec![
        journal("user-1:0", 0, 100, user("implement history")),
        journal(
            "read:0",
            10,
            101,
            tool_end("Read", "src/a.rs", true, Some("ok")),
        ),
        journal("write:0", 20, 102, file_change("src/b.rs")),
        journal(
            "command:0",
            30,
            103,
            tool_end("shell_command", "cargo test", true, Some("ok")),
        ),
        journal("test:0", 40, 104, test_result(3, 0)),
        journal("error:0", 50, 105, error("E42")),
        journal("user-2:0", 60, 106, user("next task")),
    ];
    store::ingest_at(
        &fixture.db_path,
        &input(&fixture.source_log, &events, "agent-1", "pty-1", None, None),
    )
    .expect("ingest");
    let capsules = store::capsules_at(&fixture.db_path).expect("capsules");
    assert_eq!(capsules.len(), 2);
    let closed = &capsules[0];
    assert_eq!(closed.state, CapsuleState::Closed);
    assert_eq!(closed.read_files, vec!["src/a.rs"]);
    assert_eq!(closed.written_files, vec!["src/b.rs"]);
    assert_eq!(closed.commands, vec!["cargo test"]);
    assert_eq!(closed.test_results.len(), 1);
    assert_eq!(closed.errors, vec!["E42"]);
    assert!(closed.evidence_event_ids.contains(&"read:0".to_string()));
    assert!(closed.semantic.decisions.is_empty());
    assert!(closed.semantic.assumptions.is_empty());
    assert!(closed.semantic.next_actions.is_empty());
    assert!(closed.semantic.derived_by.is_none());
    assert_eq!(capsules[1].state, CapsuleState::Open);
}

#[test]
fn capsules_close_only_on_the_next_user_message() {
    let fixture = Fixture::new();
    let events = vec![
        journal("user-1:0", 0, 1, user("first")),
        journal("agent:0", 10, 9_999_999, agent("still first")),
        journal("user-2:0", 20, 10_000_000, user("second")),
    ];
    store::ingest_at(
        &fixture.db_path,
        &input(&fixture.source_log, &events, "agent-1", "pty-1", None, None),
    )
    .expect("ingest");
    let capsules = store::capsules_at(&fixture.db_path).expect("capsules");
    assert_eq!(capsules.len(), 2);
    assert_eq!(capsules[0].state, CapsuleState::Closed);
    assert_eq!(capsules[0].closed_by_event_id.as_deref(), Some("user-2:0"));
    assert_eq!(capsules[1].state, CapsuleState::Open);
}

#[test]
fn logs_without_a_user_message_create_no_capsules() {
    let fixture = Fixture::new();
    let events = vec![
        journal("agent:0", 0, 1, agent("only agent")),
        journal("tool:0", 10, 2, tool_start("Read", "src/lib.rs")),
        journal("error:0", 20, 3, error("no user")),
    ];
    store::ingest_at(
        &fixture.db_path,
        &input(&fixture.source_log, &events, "agent-1", "pty-1", None, None),
    )
    .expect("ingest");
    assert!(store::capsules_at(&fixture.db_path)
        .expect("capsules")
        .is_empty());
}

#[test]
fn ingestion_failure_is_a_non_propagating_noop() {
    let fixture = Fixture::new();
    let blocked_parent = fixture._dir.path().join("not-a-directory");
    std::fs::write(&blocked_parent, "file").expect("blocked parent");
    let blocked_db = blocked_parent.join("history.db");
    let events = vec![journal("event:0", 0, 1, agent("safe no-op"))];
    let request = input(&fixture.source_log, &events, "agent-1", "pty-1", None, None);
    try_ingest_at(&blocked_db, &request);
    assert!(!blocked_db.exists());
}

#[test]
fn storage_history_replays_skipped_offsets_before_a_later_append_even_after_restart() {
    use crate::livebrief::{AgentAdapter, ByteRange};
    use crate::util::disk_space::simulate;
    let f = Fixture::new();
    let mut adapter = AgentAdapter::new("claude").unwrap();
    let mut body = String::new();
    let mut messages = Vec::new();
    for word in ["before", "deferred", "waiting", "after"] {
        let raw = json!({"type":"user","uuid":word,"message":{"content":word}}).to_string();
        let start = body.len() as u64;
        body.push_str(&raw);
        body.push('\n');
        let range = ByteRange { start, end: body.len() as u64 };
        let events = adapter.decode_record(&raw, range, messages.len() as u64 + 1).unwrap();
        assert_eq!(events.len(), 1);
        messages.push(vec![JournalEvent::from_raw_line(events[0].clone(), &raw)]);
    }
    std::fs::write(&f.source_log, &body).unwrap();
    let ingest = |store: &store::HistoryStore, n: usize| {
        let mut delta = input(&f.source_log, &messages[n], "sid", "pty", None, Some("main"));
        delta.agent_kind = "claude";
        store.ingest(&[delta]).unwrap()
    };
    let store = store::HistoryStore::new(f.db_path.clone());
    simulate(&f.db_path, Some(3 << 30));
    assert_eq!(ingest(&store, 0).event_inserts, 1);
    simulate(&f.db_path, Some((3 << 30) - 1));
    assert_eq!(ingest(&store, 1).event_inserts, 0);
    drop(store);
    let store = store::HistoryStore::new(f.db_path.clone());
    simulate(&f.db_path, Some((4 << 30) - 1));
    assert_eq!(ingest(&store, 2).event_inserts, 0);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 1);
    simulate(&f.db_path, Some(4 << 30));
    ingest(&store, 3);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 4);
    assert_eq!(store.search("deferred", &SearchFilters::default(), 10).unwrap().len(), 1);
    assert_eq!(ingest(&store, 3).event_inserts, 0);
    assert_eq!(std::fs::read_to_string(&f.source_log).unwrap(), body);
}

#[test]
fn storage_history_idle_retry_waits_for_the_original_and_keeps_one_line_together() {
    use crate::livebrief::{AgentAdapter, ByteRange};
    use crate::util::disk_space::simulate;
    let f = Fixture::new();
    let raw = r#"{"type":"assistant","uuid":"pair","message":{"content":[{"type":"text","text":"saved reply"},{"type":"tool_use","id":"read","name":"Read","input":{"file_path":"demo.rs"}}]}}"#;
    let end = raw.len() as u64 + 1;
    std::fs::write(&f.source_log, format!("{raw}\n")).unwrap();
    let decoded = AgentAdapter::new("claude").unwrap().decode_record(raw, ByteRange { start: 0, end }, 1).unwrap();
    let pair: Vec<_> = decoded.into_iter().map(|event| JournalEvent::from_raw_line(event, raw)).collect();
    assert!(pair.len() >= 2);
    let mut delta = input(&f.source_log, &pair, "sid", "pty", None, Some("main"));
    delta.agent_kind = "claude";
    let store = store::HistoryStore::new(f.db_path.clone());
    simulate(&f.db_path, None);
    store.ingest(&[delta]).unwrap();
    assert!(!f.db_path.exists());
    super::pending::NOW.set(Some(10000));
    let moved = f.source_log.with_extension("parked");
    std::fs::rename(&f.source_log, &moved).unwrap();
    simulate(&f.db_path, Some(4 << 30));
    store.ingest(&[]).unwrap();
    assert!(!f.db_path.exists());
    std::fs::rename(&moved, &f.source_log).unwrap();
    super::pending::NOW.set(Some(10060));
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, pair.len());
    super::pending::NOW.set(None);
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 0);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), pair.len() as i64);
}

#[test]
fn storage_history_probe_resolves_an_uncreated_parent_and_uses_the_callers_volume() {
    use crate::util::disk_space::{measure, simulate};
    let f = Fixture::new();
    let db = f.db_path.with_file_name("missing").join("history.db");
    assert!(measure(&db).is_some());
    let events = [journal("first:0", 0, 1, user("first request"))];
    let delta = input(&f.source_log, &events, "sid", "pty", None, None);
    simulate(&db, Some((3 << 30) - 1));
    assert_eq!(store::ingest_at(&db, &delta).unwrap().event_inserts, 0);
    assert!(!db.exists());
}

const FIRST: &str = r#"{"type":"user","uuid":"one","message":{"content":"first request"}}"#;
const SECOND: &str = r#"{"type":"user","uuid":"two","message":{"content":"second request"}}"#;
const THIRD: &str = r#"{"type":"user","uuid":"three","message":{"content":"third request"}}"#;

fn pause_lines(f: &Fixture, kind: &str, before: &[&str], during: &[&str]) {
    use crate::livebrief::{history_fixture_batch, AgentAdapter};
    use crate::util::disk_space::simulate;
    let mut adapter = AgentAdapter::new(kind).unwrap();
    let store = store::HistoryStore::new(f.db_path.clone());
    let mut body = String::new();
    for (lines, free) in [(before, 5 << 30), (during, 1 << 30)] {
        let offset = body.len() as u64;
        for raw in lines {
            body.push_str(raw);
            body.push('\n');
        }
        std::fs::write(&f.source_log, &body).unwrap();
        let events = history_fixture_batch(&mut adapter, lines, offset);
        if events.is_empty() { continue; }
        simulate(&f.db_path, Some(free));
        let mut batch = input(&f.source_log, &events, "sid", "pty", None, None);
        batch.agent_kind = kind;
        store.ingest(&[batch]).unwrap();
    }
    simulate(&f.db_path, Some(5 << 30));
}

#[test]
fn storage_r2_missing_or_replaced_original_expires_only_after_repeated_checks_and_ten_minutes() {
    for replacement in [false, true] {
        let f = Fixture::new();
        pause_lines(&f, "claude", &[], &[FIRST]);
        std::fs::rename(&f.source_log, f.source_log.with_extension("parked")).unwrap();
        if replacement { std::fs::write(&f.source_log, format!("{SECOND}\n")).unwrap(); }
        let store = store::HistoryStore::new(f.db_path.clone());
        for seconds in [0, 60, 180, 420, 599] {
            super::pending::NOW.set(Some(10000 + seconds));
            store.ingest(&[]).unwrap();
            assert!(store.pending.status.lock().unwrap().is_some());
        }
        super::pending::NOW.set(Some(10900));
        store.ingest(&[]).unwrap();
        assert!(store.pending.status.lock().unwrap().is_none());
        let events = [journal("later:0", 1, 200, user("new input"))];
        assert_eq!(store.ingest(&[input(&f.source_log, &events, "sid", "pty", None, None)]).unwrap().event_inserts, 1);
    }
    super::pending::NOW.set(None);
}

#[test]
fn storage_r2_bad_boundary_retries_at_60_120_240_480_then_900_seconds() {
    let f = Fixture::new();
    pause_lines(&f, "claude", &[], &[FIRST]);
    let original = std::fs::read_to_string(&f.source_log).unwrap();
    std::fs::write(&f.source_log, original.replace("first", "other")).unwrap();
    let store = store::HistoryStore::new(f.db_path.clone());
    let mut at = 10000;
    for delay in [60, 120, 240, 480, 900, 900] {
        let count = || crate::transcript_io::bytes_read(&f.source_log);
        let before = count();
        super::pending::NOW.set(Some(at));
        store.ingest(&[]).unwrap();
        let read = count();
        assert!(read > before);
        at += delay;
        super::pending::NOW.set(Some(at - 1));
        store.ingest(&[]).unwrap();
        assert_eq!(count(), read);
    }
    std::fs::write(&f.source_log, original).unwrap();
    super::pending::NOW.set(Some(at));
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 1);
    super::pending::NOW.set(None);
}

#[test]
fn storage_r2_end_guard_uses_raw_line_even_if_semantic_event_count_changes() {
    let f = Fixture::new();
    let mut adapter = crate::livebrief::AgentAdapter::new("claude").unwrap();
    let lines = [FIRST, SECOND];
    std::fs::write(&f.source_log, format!("{FIRST}\n{SECOND}\n")).unwrap();
    let mut events = crate::livebrief::history_fixture_batch(&mut adapter, &lines, 0);
    let mut extra = events.last().unwrap().envelope.clone();
    extra.event_id = "two:1".into();
    events.push(JournalEvent::from_raw_line(extra, SECOND));
    let mut batch = input(&f.source_log, &events, "sid", "pty", None, None);
    batch.agent_kind = "claude";
    let store = store::HistoryStore::new(f.db_path.clone());
    crate::util::disk_space::simulate(&f.db_path, Some(0));
    store.ingest(&[batch]).unwrap();
    crate::util::disk_space::simulate(&f.db_path, Some(5 << 30));
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 2);
}

#[test]
fn storage_r2_open_edit_before_pause_produces_exactly_one_file_change() {
    let f = Fixture::new();
    pause_lines(&f, "claude",
        &[r#"{"type":"assistant","uuid":"edit","message":{"content":[{"type":"tool_use","id":"edit-1","name":"Edit","input":{"file_path":"src/live.rs"}}]}}"#],
        &[r#"{"type":"user","uuid":"done","message":{"content":[{"tool_use_id":"edit-1","type":"tool_result","content":"Done"}]}}"#]);
    let store = store::HistoryStore::new(f.db_path.clone());
    store.ingest(&[]).unwrap();
    store.ingest(&[]).unwrap();
    let count: i64 = store.reader().unwrap().query_row(
        "SELECT COUNT(*) FROM events WHERE event_type='fileChange'", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 1);
}

#[test]
fn storage_r2_codex_paired_user_in_an_open_turn_is_indexed_once() {
    let f = Fixture::new();
    pause_lines(&f, "codex", &[r#"{"type":"turn_context","payload":{"turn_id":"turn-A"}}"#],
        &[r#"{"type":"event_msg","payload":{"type":"user_message","message":"please edit"}}"#,
          r#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"please edit"}]}}"#,
          r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"done"}]}}"#]);
    let store = store::HistoryStore::new(f.db_path.clone());
    store.ingest(&[]).unwrap();
    let count: i64 = store.reader().unwrap().query_row(
        "SELECT COUNT(*) FROM events WHERE event_type='userMessage'", [], |row| row.get(0)).unwrap();
    assert_eq!(count, 1);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 2);
}

#[test]
fn storage_r2_repeat_native_id_in_the_middle_of_a_range_is_not_reinserted() {
    let f = Fixture::new();
    pause_lines(&f, "claude", &[FIRST], &[FIRST, SECOND, FIRST, THIRD]);
    let store = store::HistoryStore::new(f.db_path.clone());
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 2);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 3);
}

#[test]
fn storage_r2_index_failure_keeps_range_but_malformed_json_is_skipped() {
    let f = Fixture::new();
    pause_lines(&f, "claude", &[], &[FIRST, "{", SECOND, THIRD]);
    let store = store::HistoryStore::new(f.db_path.clone());
    super::pending::NOW.set(Some(10000));
    super::pending::FAIL_AT.set(Some(FIRST.len() as u64 + 3));
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 0);
    assert!(store.pending.status.lock().unwrap().is_some());
    super::pending::FAIL_AT.set(None);
    super::pending::NOW.set(Some(10060));
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 3);
    super::pending::NOW.set(None);
}

#[test]
fn storage_r2_unreadable_offsets_are_retained_and_new_inputs_are_indexed() {
    let f = Fixture::new();
    let checkpoint = f.db_path.with_extension("pending.json");
    std::fs::write(&checkpoint, b"broken offsets").unwrap();
    let events = [journal("user:0", 0, 100, user("first request"))];
    let delta = input(&f.source_log, &events, "sid", "pty", None, None);
    assert_eq!(store::ingest_at(&f.db_path, &delta).unwrap().event_inserts, 1);
    let copies: Vec<_> = std::fs::read_dir(f.db_path.parent().unwrap()).unwrap()
        .flatten().filter(|entry| entry.file_name().to_string_lossy().starts_with("history.pending.json.unreadable-")).collect();
    assert_eq!(copies.len(), 1);
    assert_eq!(std::fs::read(copies[0].path()).unwrap(), b"broken offsets");
}

#[test]
fn storage_r2_unknown_space_recovers_at_three_gib_including_after_restart() {
    let f = Fixture::new();
    let events = [journal("test:0", 0, 100, user("x"))];
    let delta = input(&f.source_log, &events, "sid", "pty", None, None);
    crate::util::disk_space::simulate(&f.db_path, None);
    store::ingest_at(&f.db_path, &delta).unwrap();
    crate::util::disk_space::simulate(&f.db_path, Some(3 << 30));
    let store = store::HistoryStore::new(f.db_path.clone());
    store.ingest(&[]).unwrap();
    let status = serde_json::to_value(*store.pending.status.lock().unwrap()).unwrap();
    assert_eq!(status["reason"], "unavailable");
}

#[test]
fn storage_r2_malformed_complete_line_does_not_strand_a_held_tool_result() {
    let f = Fixture::new();
    pause_lines(&f, "claude",
        &[r#"{"type":"assistant","uuid":"tool","message":{"content":[{"type":"tool_use","id":"a","name":"Edit","input":{"file_path":"demo.rs"}}]}}"#],
        &[SECOND, "{not json", r#"{"type":"user","uuid":"result","message":{"content":[{"tool_use_id":"a","type":"tool_result","content":"ok"}]}}"#]);
    let store = store::HistoryStore::new(f.db_path.clone());
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 3);
    assert!(store.pending.status.lock().unwrap().is_none());
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 0);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 4);
}

#[test]
fn storage_merge_monitor_lookup_error_keeps_the_exact_offset_until_retry() {
    let f = Fixture::new();
    // A valid non-object also visits the ID index. Only the broken line
    // before it should be skipped, even if this lookup fails just once.
    pause_lines(&f, "claude", &[FIRST], &[SECOND, "{", "[]", THIRD]);
    let offset = || {
        let data = std::fs::read(f.db_path.with_extension("pending.json")).unwrap();
        serde_json::from_slice::<serde_json::Value>(&data).unwrap()[0]["next"].as_u64().unwrap()
    };
    let before = offset();
    assert_eq!(before, FIRST.len() as u64 + 1);
    let store = store::HistoryStore::new(f.db_path.clone());
    super::pending::NOW.set(Some(10000));
    super::pending::FAIL_AT.set(Some(before + SECOND.len() as u64 + 3));
    let failed = store.ingest(&[]).unwrap();
    super::pending::FAIL_AT.set(None);
    assert_eq!(failed.event_inserts, 0);
    assert_eq!(offset(), before);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 1);
    super::pending::NOW.set(Some(10060));
    let retry = store.ingest(&[]).unwrap();
    super::pending::NOW.set(None);
    assert_eq!(retry.event_inserts, 2);
    assert!(store.pending.status.lock().unwrap().is_none());
    assert_eq!(store.ingest(&[]).unwrap().event_inserts, 0);
    assert_eq!(store::event_count_at(&f.db_path).unwrap(), 3);
}
