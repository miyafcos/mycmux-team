use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection, OpenFlags, OptionalExtension, TransactionBehavior};
use serde::Serialize;

use super::capsule;
use super::model::{
    event_index, event_type, payload_json, searchable_text, HistoryError, IngestInput, IngestStats,
    MachineTurnCapsule, StoredEvent,
};
use super::schema;
use super::search;
use super::{Hit, SearchFilters};

pub(crate) fn db_path() -> Result<PathBuf, HistoryError> {
    Ok(crate::test_profile::runtime_dir()
        .map_err(HistoryError::Runtime)?
        .join("history.db"))
}

const IDENTITY_INTERVAL: Duration = Duration::from_secs(60);
type FileIdentity = (u64, u64);

#[cfg(windows)]
pub(super) fn file_identity(path: &Path) -> std::io::Result<FileIdentity> {
    use crate::util::windows_file_information::{FileInformation, GetFileInformationByHandle};
    use std::os::windows::io::AsRawHandle;

    let file = std::fs::File::open(path)?;
    let mut info = FileInformation::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok((
        u64::from(info.volume),
        u64::from(info.index_high) << 32 | u64::from(info.index_low),
    ))
}

#[cfg(unix)]
pub(super) fn file_identity(path: &Path) -> std::io::Result<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::metadata(path)?;
    Ok((metadata.dev(), metadata.ino()))
}

#[derive(Default)]
struct WriterSlot {
    writer: Option<Writer>,
    identity: Option<FileIdentity>,
    last_identity_check: Option<Instant>,
}

pub(super) struct HistoryStore {
    path: PathBuf,
    writer: Mutex<WriterSlot>,
    pub(super) pending: super::pending::Pending,
    schema_ready: AtomicBool,
    #[cfg(test)]
    opens: std::sync::atomic::AtomicUsize,
}

impl HistoryStore {
    pub(super) fn new(path: PathBuf) -> Self {
        Self {
            path,
            writer: Mutex::new(WriterSlot::default()),
            pending: Default::default(),
            schema_ready: AtomicBool::new(false),
            #[cfg(test)]
            opens: Default::default(),
        }
    }

    fn lock_writer(&self) -> MutexGuard<'_, WriterSlot> {
        self.writer.lock().unwrap_or_else(|poisoned| {
            let mut slot = poisoned.into_inner();
            slot.writer = None;
            self.writer.clear_poison();
            slot
        })
    }

    fn open_writer<'a>(
        &self,
        slot: &'a mut WriterSlot,
        path: &Path,
        now: Instant,
        identify: impl Fn(&Path) -> std::io::Result<FileIdentity>,
    ) -> Result<&'a mut Writer, HistoryError> {
        // Keep the deadline across connection errors too. Probe before opening:
        // replacing the path during open must not stamp an old handle with a new ID.
        if slot
            .last_identity_check
            .is_none_or(|at| now.saturating_duration_since(at) >= IDENTITY_INTERVAL)
        {
            let identity = identify(path).ok();
            slot.last_identity_check = Some(now);
            if identity.is_none() || identity != slot.identity {
                slot.writer = None;
                self.schema_ready.store(false, Ordering::Release);
            }
            slot.identity = identity;
        }
        if slot.writer.is_none() {
            slot.writer = Some(Writer::open(path)?);
            self.schema_ready.store(true, Ordering::Release);
            #[cfg(test)]
            self.opens.fetch_add(1, Ordering::Relaxed);
        }
        Ok(slot.writer.as_mut().expect("history writer initialized"))
    }

    pub(super) fn ingest(&self, inputs: &[IngestInput<'_>]) -> Result<IngestStats, HistoryError> {
        self.pending.ingest(&self.path, inputs, |batch| {
            self.ingest_with(batch, &self.path, Instant::now, file_identity)
        })
    }

    pub(super) fn ingest_with(
        &self,
        inputs: &[IngestInput<'_>],
        path: &Path,
        now: impl FnOnce() -> Instant,
        identify: impl Fn(&Path) -> std::io::Result<FileIdentity>,
    ) -> Result<IngestStats, HistoryError> {
        if !inputs.iter().any(valid_input) {
            return Ok(IngestStats::default());
        }
        let mut slot = self.lock_writer();
        let writer = self.open_writer(&mut slot, path, now(), identify)?;
        let mut invalid_writer = false;
        let result = writer.ingest(inputs, &mut invalid_writer);
        if !writer.connection.is_autocommit() {
            slot.writer = None;
            return result.and_then(|_| {
                Err(HistoryError::Database(
                    "history writer remained in a transaction".into(),
                ))
            });
        }
        if invalid_writer
            || result
                .as_ref()
                .is_err_and(|error| error.invalidates_writer())
        {
            slot.writer = None;
        } else if result.is_err() {
            // The entire transaction rolled back, including any cached reductions.
            for input in inputs.iter().filter(|input| valid_input(input)) {
                forget_source(&mut writer.open_turns, input);
            }
        }
        result
    }

    #[cfg(test)]
    pub(super) fn writer_opens(&self) -> usize {
        self.opens.load(Ordering::Relaxed)
    }

    pub(super) fn search(
        &self,
        query: &str,
        filters: &SearchFilters,
        limit: usize,
    ) -> Result<Vec<Hit>, HistoryError> {
        search::run(&self.reader()?, query, filters, limit)
    }

    pub(super) fn reader(&self) -> Result<Connection, HistoryError> {
        // Initialize an empty DB on first use, but never wait for the writer's
        // mutex once WAL and the schema exist. Each search gets a WAL snapshot.
        if !self.schema_ready.load(Ordering::Acquire) {
            self.open_writer(
                &mut self.lock_writer(),
                &self.path,
                Instant::now(),
                file_identity,
            )?;
        }
        let connection = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure(&connection)?;
        Ok(connection)
    }

    #[cfg(test)]
    pub(super) fn inspect_writer<T>(
        &self,
        inspect: impl FnOnce(&Connection, usize) -> T,
    ) -> Option<T> {
        let slot = self.lock_writer();
        let writer = slot.writer.as_ref()?;
        Some(inspect(&writer.connection, writer.open_turns.len()))
    }
}

type OpenTurns = HashMap<(String, String), capsule::CapsuleBuilder>;

struct Writer {
    connection: Connection,
    open_turns: OpenTurns,
    data_version: i64,
}

impl Writer {
    fn open(path: &Path) -> Result<Self, HistoryError> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|error| HistoryError::Runtime(format!("create {parent:?}: {error}")))?;
        }
        let connection = Connection::open(path)
            .map_err(|error| HistoryError::Database(format!("open {path:?}: {error}")))?;
        configure(&connection)?;
        schema::init(&connection)?;
        // SQLite's negative cache_size is in KiB. This budget belongs to the
        // sole long-lived writer; readers keep their default per-query budget.
        connection.pragma_update(None, "cache_size", -32_768)?;
        connection.pragma_update(None, "journal_size_limit", 64_i64 * 1024 * 1024)?;
        Ok(Self {
            connection,
            open_turns: HashMap::new(),
            data_version: 0,
        })
    }

    fn ingest(
        &mut self,
        inputs: &[IngestInput<'_>],
        invalid_writer: &mut bool,
    ) -> Result<IngestStats, HistoryError> {
        let mut transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        // Another process may also have a writer. The write transaction pins
        // the version while both the persistent and cached capsules are updated.
        let data_version =
            transaction.pragma_query_value(None, "data_version", |row| row.get(0))?;
        if self.data_version != data_version {
            self.open_turns.clear();
            self.data_version = data_version;
        }
        let mut stats = IngestStats::default();
        if let [input] = inputs {
            stats = ingest_input(&transaction, input, &mut self.open_turns)?;
        } else {
            for input in inputs.iter().filter(|input| valid_input(input)) {
                // Preserve per-source best effort while committing only once.
                let mut savepoint = transaction.savepoint()?;
                match ingest_input(&savepoint, input, &mut self.open_turns) {
                    Ok(delta) => stats += delta,
                    Err(error) => {
                        *invalid_writer |= error.invalidates_writer();
                        savepoint.rollback()?;
                        forget_source(&mut self.open_turns, input);
                        stats.source_errors += 1;
                    }
                }
                savepoint.commit()?;
            }
        }
        transaction.commit()?;
        Ok(stats)
    }
}

fn forget_source(open_turns: &mut OpenTurns, input: &IngestInput<'_>) {
    open_turns.remove(&(
        input.logical_session_id.to_owned(),
        input.source_log.to_string_lossy().into_owned(),
    ));
}

pub(super) fn valid_input(input: &IngestInput<'_>) -> bool {
    !input.logical_session_id.trim().is_empty()
        && !input.agent_session_id.trim().is_empty()
        && !input.agent_kind.trim().is_empty()
        && !input.events.is_empty()
}

fn ingest_input(
    connection: &Connection,
    input: &IngestInput<'_>,
    open_turns: &mut OpenTurns,
) -> Result<IngestStats, HistoryError> {
    let source_log = input.source_log.to_string_lossy().into_owned();
    let mut new_events = new_events_after(
        input.events,
        high_water_mark(connection, input.logical_session_id, &source_log)?,
    );
    if new_events.first().is_some_and(|e| e.replay) {
        // One lookup per batch inside the writer transaction. A native ID
        // names a whole input row; keep every sibling of a newly seen row.
        // Byte-offset fallback IDs are local to a file, not the conversation.
        let native = |e: &super::model::JournalEvent| {
            let event = &e.envelope;
            let (id, _) = event.event_id.rsplit_once(':')?;
            (id != format!("{}:{}", event.source_byte_start, event.source_byte_end))
                .then(|| format!("{id}:0"))
        };
        let ids: Vec<_> = new_events.iter().filter_map(|e| native(e)).collect();
        if !ids.is_empty() {
            let mut statement = connection.prepare_cached(
                "SELECT event_id FROM events WHERE logical_session_id=?1 \
                 AND event_id IN (SELECT value FROM json_each(?2))",
            )?;
            let ids = serde_json::to_string(&ids).map_err(|e| HistoryError::Serialization(e.to_string()))?;
            let seen = statement.query_map(params![input.logical_session_id, ids], |row| row.get::<_, String>(0))?
                .collect::<Result<std::collections::HashSet<_>, _>>()?;
            new_events.retain(|e| !native(e).is_some_and(|id| seen.contains(&id)));
        }
    }
    if new_events.is_empty() {
        return Ok(IngestStats::default());
    }
    append_events(connection, input, source_log, &new_events, open_turns)
}

#[cfg(test)]
pub(crate) fn ingest_at(path: &Path, input: &IngestInput<'_>) -> Result<IngestStats, HistoryError> {
    HistoryStore::new(path.to_path_buf()).ingest(std::slice::from_ref(input))
}

#[cfg(test)]
pub(crate) fn search_at(
    path: &Path,
    query: &str,
    filters: &SearchFilters,
    limit: usize,
) -> Result<Vec<Hit>, HistoryError> {
    HistoryStore::new(path.to_path_buf()).search(query, filters, limit)
}

#[cfg(test)]
pub(crate) fn event_count_at(path: &Path) -> Result<i64, HistoryError> {
    let connection = HistoryStore::new(path.to_path_buf()).reader()?;
    Ok(connection.query_row("SELECT COUNT(*) FROM events", [], |row| row.get(0))?)
}

#[cfg(test)]
pub(crate) fn logical_session_count_at(path: &Path) -> Result<i64, HistoryError> {
    let connection = HistoryStore::new(path.to_path_buf()).reader()?;
    Ok(
        connection.query_row("SELECT COUNT(*) FROM logical_sessions", [], |row| {
            row.get(0)
        })?,
    )
}

const CAPSULE_COLUMNS: &str = "turn_id, logical_session_id, source_log, opened_by_event_id, \
    closed_by_event_id, state, started_at, ended_at, read_files_json, written_files_json, \
    commands_json, test_results_json, errors_json, evidence_event_ids_json";

#[cfg(test)]
pub(crate) fn capsules_at(path: &Path) -> Result<Vec<MachineTurnCapsule>, HistoryError> {
    let connection = HistoryStore::new(path.to_path_buf()).reader()?;
    let mut statement = connection.prepare(&format!(
        "SELECT {CAPSULE_COLUMNS} FROM turn_capsules ORDER BY started_at, turn_id"
    ))?;
    let rows = statement.query_map([], read_capsule)?;
    rows.collect::<Result<Vec<_>, _>>()
        .map_err(HistoryError::from)
}

fn read_capsule(row: &rusqlite::Row<'_>) -> rusqlite::Result<MachineTurnCapsule> {
    let state = match row.get::<_, String>(5)?.as_str() {
        "open" => super::model::CapsuleState::Open,
        "closed" => super::model::CapsuleState::Closed,
        _other => {
            return Err(rusqlite::Error::InvalidColumnType(
                5,
                "state".to_string(),
                rusqlite::types::Type::Text,
            ))
        }
    };
    Ok(MachineTurnCapsule {
        turn_id: row.get(0)?,
        logical_session_id: row.get(1)?,
        source_log: row.get(2)?,
        opened_by_event_id: row.get(3)?,
        closed_by_event_id: row.get(4)?,
        state,
        started_at: row.get(6)?,
        ended_at: row.get(7)?,
        read_files: parse_json(row.get(8)?)?,
        written_files: parse_json(row.get(9)?)?,
        commands: parse_json(row.get(10)?)?,
        test_results: parse_json(row.get(11)?)?,
        errors: parse_json(row.get(12)?)?,
        evidence_event_ids: parse_json(row.get(13)?)?,
        semantic: super::model::SemanticFields::default(),
    })
}

fn append_events(
    connection: &Connection,
    input: &IngestInput<'_>,
    source_log: String,
    new_events: &[&super::model::JournalEvent],
    open_turns: &mut OpenTurns,
) -> Result<IngestStats, HistoryError> {
    let first_seen_at = input
        .events
        .iter()
        .map(|event| event.envelope.occurred_at)
        .min()
        .unwrap_or_default();
    let last_seen_at = input
        .events
        .iter()
        .map(|event| event.envelope.occurred_at)
        .max()
        .unwrap_or_default();
    connection.prepare_cached(
        "INSERT INTO logical_sessions(logical_session_id, agent_session_id, agent_kind, first_seen_at, last_seen_at) \
         VALUES (?1, ?2, ?3, ?4, ?5) \
         ON CONFLICT(logical_session_id) DO UPDATE SET \
           agent_session_id=excluded.agent_session_id, \
           agent_kind=excluded.agent_kind, \
           last_seen_at=MAX(logical_sessions.last_seen_at, excluded.last_seen_at)",
    )?.execute(params![
            input.logical_session_id,
            input.agent_session_id,
            input.agent_kind,
            first_seen_at,
            last_seen_at
    ])?;

    let key = (input.logical_session_id.to_owned(), source_log);
    let source_log = &key.1;
    let mut active = match open_turns.remove(&key) {
        Some(builder) => Some(builder),
        // The durable capsule already contains the reduction of all committed
        // payloads. It can seed the reducer after a restart or cache eviction.
        None => load_open_capsule(connection, input.logical_session_id, source_log)?
            .map(capsule::CapsuleBuilder::resume),
    };
    let existing_turn_id = active
        .as_ref()
        .map(|builder| builder.open_capsule().turn_id.clone());
    let input_events = new_events
        .iter()
        .map(|event| {
            Ok(StoredEvent {
                event_id: event.envelope.event_id.clone(),
                timestamp: event.envelope.occurred_at,
                payload_json: payload_json(&event.envelope)?,
            })
        })
        .collect::<Result<Vec<_>, HistoryError>>()?;
    let input_turn_ids = capsule::turn_ids(
        input.logical_session_id,
        &input_events,
        existing_turn_id.as_deref(),
    );
    let mut stats = IngestStats {
        new_event_count: new_events.len(),
        event_insert_attempts: new_events.len(),
        ..IngestStats::default()
    };
    let mut inserted = Vec::new();
    let mut insert_event = connection.prepare_cached(
        "INSERT OR IGNORE INTO events( \
           event_id, logical_session_id, turn_id, event_type, timestamp, repo_id, cwd, branch, \
           pty_session_id, source_log, source_offset, source_event_index, source_hash, searchable_text, payload_json \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
    )?;
    let mut insert_fts = connection
        .prepare_cached("INSERT INTO events_fts(event_rowid, searchable_text) VALUES (?1, ?2)")?;
    for ((event, turn_id), stored) in new_events.iter().zip(input_turn_ids).zip(input_events) {
        let envelope = &event.envelope;
        let source_offset = i64::try_from(envelope.source_byte_start).map_err(|_| {
            HistoryError::Runtime("source offset exceeds SQLite INTEGER".to_string())
        })?;
        let source_event_index = event_index(&envelope.event_id);
        let text = searchable_text(envelope)?;
        let changed = insert_event.execute(params![
            envelope.event_id,
            input.logical_session_id,
            turn_id,
            event_type(envelope)?,
            envelope.occurred_at,
            input.repo_id,
            input.cwd,
            input.branch,
            input.pty_session_id,
            source_log,
            source_offset,
            source_event_index,
            event.source_hash,
            text,
            stored.payload_json,
        ])?;
        if changed == 1 {
            stats.event_inserts += 1;
            let row_id = connection.last_insert_rowid();
            insert_fts.execute(params![row_id, text])?;
            inserted.push((source_offset, source_event_index, stored));
        }
    }

    // The previous rebuild consumed persisted rows in source order. Preserve
    // that order even when the caller supplies a reordered batch or emits
    // several events from one JSONL line.
    inserted.sort_by(
        |(offset_a, index_a, event_a), (offset_b, index_b, event_b)| {
            (offset_a, index_a, &event_a.event_id).cmp(&(offset_b, index_b, &event_b.event_id))
        },
    );
    for (_, _, event) in inserted {
        if capsule::is_user_message(&event) {
            if let Some(builder) = active.take() {
                let closed = builder.finish_closed(&event.event_id, event.timestamp);
                persist_capsule(connection, &closed, existing_turn_id.as_deref())?;
                stats.capsule_rebuild_count += 1;
            }
            active = Some(capsule::CapsuleBuilder::new(
                input.logical_session_id,
                source_log,
                &event,
            ));
        } else if let Some(builder) = active.as_mut() {
            builder.apply(&event);
        }
    }
    if let Some(builder) = active {
        if stats.event_inserts > 0 {
            persist_capsule(
                connection,
                builder.open_capsule(),
                existing_turn_id.as_deref(),
            )?;
            stats.capsule_rebuild_count += 1;
        }
        // A cache miss is cheap and old seats need not retain their buffers
        // indefinitely. The database remains authoritative for every source.
        if open_turns.len() >= 64 {
            open_turns.clear();
        }
        open_turns.insert(key, builder);
    }
    Ok(stats)
}

fn high_water_mark(
    connection: &Connection,
    logical_session_id: &str,
    source_log: &str,
) -> Result<Option<u64>, HistoryError> {
    let offset = connection
        .prepare_cached(
            "SELECT MAX(source_offset) FROM events WHERE logical_session_id=?1 AND source_log=?2",
        )?
        .query_row(params![logical_session_id, source_log], |row| {
            row.get::<_, Option<i64>>(0)
        })?;
    offset
        .map(|value| {
            u64::try_from(value).map_err(|_| {
                HistoryError::Runtime("negative source offset in history database".to_string())
            })
        })
        .transpose()
}

fn new_events_after<'a>(
    events: &'a [super::model::JournalEvent],
    high_water: Option<u64>,
) -> Vec<&'a super::model::JournalEvent> {
    events
        .iter()
        .filter(|event| {
            high_water
                .map(|offset| event.envelope.source_byte_start > offset)
                .unwrap_or(true)
        })
        .collect()
}

fn load_open_capsule(
    connection: &Connection,
    logical_session_id: &str,
    source_log: &str,
) -> Result<Option<MachineTurnCapsule>, HistoryError> {
    connection
        .prepare_cached(&format!(
            "SELECT {CAPSULE_COLUMNS} FROM turn_capsules \
             WHERE logical_session_id=?1 AND source_log=?2 AND state='open' \
             ORDER BY started_at DESC LIMIT 1",
        ))?
        .query_row(params![logical_session_id, source_log], read_capsule)
        .optional()
        .map_err(HistoryError::from)
}

fn persist_capsule(
    connection: &Connection,
    capsule: &MachineTurnCapsule,
    existing_turn_id: Option<&str>,
) -> Result<(), HistoryError> {
    let changed = connection.prepare_cached(
        "INSERT INTO turn_capsules( \
           turn_id, logical_session_id, source_log, opened_by_event_id, closed_by_event_id, state, \
           started_at, ended_at, read_files_json, written_files_json, commands_json, test_results_json, \
           errors_json, evidence_event_ids_json, request_text, conclusion_text, decisions_json, \
           assumptions_json, open_questions_json, next_actions_json, semantic_derived_by, semantic_evidence_ids_json \
         ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, \
                   NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL) \
         ON CONFLICT(turn_id) DO UPDATE SET \
           closed_by_event_id=excluded.closed_by_event_id, state=excluded.state, ended_at=excluded.ended_at, \
           read_files_json=excluded.read_files_json, written_files_json=excluded.written_files_json, \
           commands_json=excluded.commands_json, test_results_json=excluded.test_results_json, \
           errors_json=excluded.errors_json, evidence_event_ids_json=excluded.evidence_event_ids_json, \
           request_text=NULL, conclusion_text=NULL, decisions_json=NULL, assumptions_json=NULL, \
           open_questions_json=NULL, next_actions_json=NULL, semantic_derived_by=NULL, semantic_evidence_ids_json=NULL \
         WHERE ?15 AND turn_capsules.state='open' \
           AND turn_capsules.logical_session_id=excluded.logical_session_id \
           AND turn_capsules.source_log=excluded.source_log",
    )?.execute(params![
            capsule.turn_id,
            capsule.logical_session_id,
            capsule.source_log,
            capsule.opened_by_event_id,
            capsule.closed_by_event_id,
            capsule.state.as_str(),
            capsule.started_at,
            capsule.ended_at,
            to_json(&capsule.read_files)?,
            to_json(&capsule.written_files)?,
            to_json(&capsule.commands)?,
            to_json(&capsule.test_results)?,
            to_json(&capsule.errors)?,
            to_json(&capsule.evidence_event_ids)?,
            existing_turn_id == Some(capsule.turn_id.as_str()),
    ])?;
    if changed == 0 {
        return Err(HistoryError::Database("duplicate history turn id".into()));
    }
    Ok(())
}

fn configure(connection: &Connection) -> Result<(), HistoryError> {
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    Ok(())
}

fn to_json(value: &impl Serialize) -> Result<Vec<u8>, HistoryError> {
    serde_json::to_vec(value).map_err(|error| HistoryError::Serialization(error.to_string()))
}

fn parse_json<T: serde::de::DeserializeOwned>(value: Vec<u8>) -> rusqlite::Result<T> {
    serde_json::from_slice(&value).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            value.len(),
            rusqlite::types::Type::Blob,
            Box::new(error),
        )
    })
}
