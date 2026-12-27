//! Additive schema extensions for the AI log cache.

use std::path::Path;
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use rusqlite::{params, Connection, OptionalExtension};

use crate::ailog::price::{PriceTable, DEFAULT_PRICES};

const VERSION: i64 = 3;
const PRICE_CATALOG_VERSION: &str = "3";

pub fn apply(conn: &Connection) -> Result<(), String> {
    let current = conn
        .query_row(
            "SELECT value FROM index_state WHERE key='schema_ext_version'",
            [],
            |row| row.get::<_, String>(0),
        )
        .ok()
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(0);
    if current < VERSION {
        conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS ix_tool_event_ts ON tool_event(ts);
         CREATE INDEX IF NOT EXISTS ix_file_touch_last_ts ON file_touch(last_ts);
         CREATE INDEX IF NOT EXISTS ix_source_file_session ON source_file(kind, session_id);
         CREATE INDEX IF NOT EXISTS ix_turn_session_ts ON turn(kind, session_id, ts);",
    )
    .map_err(|err| format!("apply ailog indexes: {err}"))?;
        if current < 2 {
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS rollup_turn_session_day (
               day INTEGER NOT NULL,
               kind TEXT NOT NULL,
               session_id TEXT NOT NULL,
               model TEXT NOT NULL DEFAULT '',
               model_family TEXT NOT NULL DEFAULT '',
               effort TEXT NOT NULL DEFAULT '',
               origin TEXT NOT NULL DEFAULT 'unknown',
               is_sidechain INTEGER NOT NULL DEFAULT 0,
               turns INTEGER NOT NULL DEFAULT 0,
               input_tokens INTEGER NOT NULL DEFAULT 0,
               output_tokens INTEGER NOT NULL DEFAULT 0,
               cache_read_tokens INTEGER NOT NULL DEFAULT 0,
               cache_write_tokens INTEGER NOT NULL DEFAULT 0,
               reasoning_tokens INTEGER NOT NULL DEFAULT 0,
               cost_usd REAL NOT NULL DEFAULT 0,
               ingest_cost_usd REAL NOT NULL DEFAULT 0,
               generate_cost_usd REAL NOT NULL DEFAULT 0,
               duration_ms INTEGER NOT NULL DEFAULT 0,
               timed_turns INTEGER NOT NULL DEFAULT 0,
               tool_calls INTEGER NOT NULL DEFAULT 0,
               tool_errors INTEGER NOT NULL DEFAULT 0,
               first_ts INTEGER NOT NULL,
               last_ts INTEGER NOT NULL,
               PRIMARY KEY (day, kind, session_id, model, model_family, effort, origin, is_sidechain)
             ) WITHOUT ROWID;
             CREATE INDEX IF NOT EXISTS ix_rollup_turn_session_day_session
               ON rollup_turn_session_day(kind, session_id);
             CREATE TABLE IF NOT EXISTS rollup_dirty (day INTEGER PRIMARY KEY);",
        )
        .map_err(|err| format!("apply ailog rollup schema: {err}"))?;
        }
        if current < 3 {
            crate::ailog::accounting::migrate(conn)?;
        }
        conn.execute(
        "INSERT INTO index_state(key,value) VALUES ('schema_ext_version',?1) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![VERSION.to_string()],
    )
    .map_err(|err| format!("record ailog schema extension: {err}"))?;
    }
    crate::ailog::accounting::migrate_r2(conn)?;
    apply_price_catalog(conn)?;
    crate::ailog::heavy_aggregate::migrate(conn)?;
    Ok(())
}

fn apply_price_catalog(conn: &Connection) -> Result<(), String> {
    let current: Option<String> = conn
        .query_row(
            "SELECT value FROM index_state WHERE key = 'price_catalog_version'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| format!("read price_catalog_version: {err}"))?;
    let is_v3 = current.as_deref() == Some(PRICE_CATALOG_VERSION);

    let tx = super::db::write_transaction(conn)
        .map_err(|err| format!("begin price catalog: {err}"))?;
    crate::ailog::price::seed_defaults(&tx)?;
    let now = chrono::Utc::now().timestamp_millis();
    let mut changed = tx.execute("DELETE FROM index_state WHERE key='price_defaults_added'", [])
        .map_err(|e| e.to_string())?;
    for (model, price) in DEFAULT_PRICES {
        changed += tx.execute(
            "UPDATE price SET input_per_mtok = ?2, output_per_mtok = ?3, \
             cache_read_per_mtok = ?4, cache_write_5m_per_mtok = ?5, \
             cache_write_1h_per_mtok = ?6, updated_at = ?7 \
             WHERE model = ?1 AND source = 'default' AND (input_per_mtok<>?2 OR \
             output_per_mtok<>?3 OR cache_read_per_mtok<>?4 OR \
             cache_write_5m_per_mtok<>?5 OR cache_write_1h_per_mtok<>?6)",
            params![
                model,
                price.input,
                price.output,
                price.cache_read,
                price.cache_write_5m,
                price.cache_write_1h,
                now,
            ],
        )
        .map_err(|err| format!("update default price {model}: {err}"))?;
    }
    if is_v3 && changed == 0 {
        if !priced_revision_matches(&tx)? {
            save_cursor(&tx, 0)?;
        }
        return tx.commit().map_err(|e| e.to_string());
    }
    tx.execute(
        "INSERT INTO index_state (key, value) VALUES ('price_generation', '1') \
         ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1",
        [],
    )
    .map_err(|err| format!("bump price generation: {err}"))?;
    if is_v3 {
        save_cursor(&tx, 0)?;
        return tx.commit().map_err(|e| e.to_string());
    }
    // Before catalog v3 the Codex parser left cache writes inside ordinary
    // input as well. Correct known legacy caches exactly once, without
    // rereading/removing source logs or touching Claude's disjoint counters.
    if matches!(current.as_deref(), Some("1" | "2")) {
        tx.execute(
            "UPDATE turn SET input_tokens = MAX(0, input_tokens - \
             cache_write_5m_tokens - cache_write_1h_tokens) \
             WHERE kind = ?1 AND (cache_write_5m_tokens > 0 OR cache_write_1h_tokens > 0)",
            params![crate::ailog::KIND_CODEX],
        ).map_err(|err| format!("correct legacy Codex cache writes: {err}"))?;
    }
    let prices = PriceTable::load(&tx)?;
    crate::ailog::index::reprice_all_in_transaction(&tx, &prices)?;
    tx.execute(
        "INSERT INTO index_state(key,value) VALUES ('price_catalog_version', ?1) \
         ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![PRICE_CATALOG_VERSION],
    )
    .map_err(|err| format!("write price_catalog_version: {err}"))?;
    save_cursor(&tx, -1)?;
    tx.commit()
        .map_err(|err| format!("commit price catalog: {err}"))?;
    Ok(())
}

// Keep the v3 marker readable by older versions. Their writes advance the
// report revision but cannot advance this checkpoint.
pub(super) fn priced_revision_matches(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM index_state a JOIN index_state b ON a.value=b.value
         WHERE a.key='report_revision' AND b.key='price_repair_revision')",
        [],
        |row| row.get(0),
    ).map_err(|e| e.to_string())
}

pub(super) fn record_priced_revision(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "INSERT OR REPLACE INTO index_state(key,value)
         SELECT 'price_repair_revision',value FROM index_state WHERE key='report_revision'",
        [],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

fn save_cursor(conn: &Connection, cursor: i64) -> Result<(), String> {
    conn.execute(
        "INSERT OR REPLACE INTO index_state(key,value) VALUES ('price_repair_cursor',?1)",
        [cursor.to_string()],
    ).map_err(|e| e.to_string())?;
    record_priced_revision(conn)
}

fn repair_cursor(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT CAST(value AS INTEGER) FROM index_state WHERE key='price_repair_cursor'",
        [], |r| r.get(0),
    ).map_err(|e| e.to_string())
}

const REPRICE_BATCH: usize = 32;
const MIN_REPRICE_MEMORY: u64 = 1024 * 1024 * 1024;

pub(crate) fn reprice_batch(conn: &Connection) -> Result<bool, String> {
    let Some(tx) = super::db::try_write_transaction(conn).map_err(|e| e.to_string())? else {
        return Ok(false);
    };
    let cursor = repair_cursor(&tx)?;
    if cursor < 0 { return Ok(true); }
    // Session rowids follow ingestion order and require no offset scan.
    let sessions = {
        let mut stmt = tx.prepare_cached(
            "SELECT rowid,kind,session_id FROM session
             WHERE rowid>?1 AND kind<>?2 ORDER BY rowid LIMIT ?3",
        ).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![cursor, super::KIND_GROK, REPRICE_BATCH as i64], |r| {
            Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))
        }).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };

    // Resolve rates under the same lock as the writes. Manual edits between
    // batches must win, even if the worker has waited for memory.
    let prices = PriceTable::load(&tx)?;
    for (_, kind, id) in &sessions {
        super::index::repair_session_price(&tx, kind, id, &prices)?;
    }
    let done = sessions.len() < REPRICE_BATCH;
    save_cursor(&tx, if done { -1 } else { sessions[REPRICE_BATCH - 1].0 })?;
    super::heavy_aggregate::record_source_mark(&tx)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(done)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum RepriceStatus {
    Running,
    Waiting,
    Failed,
    Done,
}

#[derive(Default)]
struct RepriceJob {
    status: Option<RepriceStatus>,
    force: bool,
}

impl RepriceJob {
    fn check_memory(&mut self, available: u64) -> RepriceStatus {
        let status = if !self.force && available < MIN_REPRICE_MEMORY {
            RepriceStatus::Waiting
        } else {
            RepriceStatus::Running
        };
        self.status = Some(status);
        status
    }
}

static JOB: Mutex<RepriceJob> = Mutex::new(RepriceJob { status: None, force: false });
static WAKE: Condvar = Condvar::new();

pub(crate) fn reprice_status() -> Option<RepriceStatus> {
    JOB.lock().unwrap_or_else(|e| e.into_inner()).status
}

pub(crate) fn reprice_now(path: &Path) -> Result<(), String> {
    let mut job = JOB.lock().unwrap_or_else(|e| e.into_inner());
    match job.status {
        Some(RepriceStatus::Waiting) => {
            job.force = true;
            job.status = Some(RepriceStatus::Running);
            WAKE.notify_one();
        }
        Some(RepriceStatus::Failed) => {
            job.status = None;
            job.force = true;
            drop(job);
            schedule_reprice(path);
            if reprice_status() == Some(RepriceStatus::Failed) {
                return Err("費用の計算を始められませんでした。もう一度お試しください。".into());
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn schedule_reprice(path: &Path) {
    let mut job = JOB.lock().unwrap_or_else(|e| e.into_inner());
    if job.status.is_some() { return; }
    job.status = Some(RepriceStatus::Running);
    let path = path.to_path_buf();
    if std::thread::Builder::new().name("ailog-reprice".into()).spawn(move || {
        super::heavy_aggregate::lower_priority();
        let result = run_reprice(&path);
        let status = match result {
            Ok(()) => RepriceStatus::Done,
            Err(_) => {
                crate::diag::log("[ailog] reprice action=paused reason=database");
                RepriceStatus::Failed
            }
        };
        JOB.lock().unwrap_or_else(|e| e.into_inner()).status = Some(status);
        if status == RepriceStatus::Done {
            crate::livebrief::AgentTelemetry::indexed_costs_changed();
            super::heavy_aggregate::schedule(&path);
        }
    }).is_err() {
        job.status = Some(RepriceStatus::Failed);
    }
}

fn run_reprice(path: &Path) -> Result<(), String> {
    let conn = Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        .map_err(|e| e.to_string())?;
    conn.execute_batch("PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA busy_timeout=100;")
        .map_err(|e| e.to_string())?;
    if repair_cursor(&conn)? < 0 { return Ok(()); }
    let mut memory = sysinfo::System::new();
    loop {
        memory.refresh_memory();
        {
            let mut job = JOB.lock().unwrap_or_else(|e| e.into_inner());
            if job.check_memory(memory.available_memory()) == RepriceStatus::Waiting {
                let _guard = WAKE.wait_timeout(job, Duration::from_secs(1))
                    .unwrap_or_else(|e| e.into_inner());
                continue;
            }
        }
        match reprice_batch(&conn) {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(e) if e.contains("locked") || e.contains("busy") => {}
            Err(e) => return Err(e),
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(test)]
#[path = "tests/reprice_tests.rs"]
mod reprice_tests;

#[cfg(test)]
mod tests {
    use rusqlite::Connection;
    #[test]
    fn indexes_are_idempotent_and_preserve_rows() {
        let conn = Connection::open_in_memory().unwrap();
        crate::ailog::schema::init(&conn).unwrap();
        conn.execute(
            "INSERT INTO session(kind,session_id) VALUES ('codex','s')",
            [],
        )
        .unwrap();
        super::apply(&conn).unwrap();
        super::apply(&conn).unwrap();
        let count: i64 = conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name IN ('ix_tool_event_ts','ix_file_touch_last_ts','ix_source_file_session','ix_turn_session_ts')", [], |r| r.get(0)).unwrap();
        assert_eq!(count, 4);
        assert_eq!(
            conn.query_row::<String, _, _>(
                "SELECT value FROM index_state WHERE key='schema_ext_version'",
                [],
                |r| r.get(0)
            )
            .unwrap(),
            "3"
        );
        let tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='table' \
             AND name IN ('rollup_turn_session_day', 'rollup_dirty')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(tables, 2);
        let preserved: String = conn
            .query_row(
                "SELECT session_id FROM session WHERE kind='codex' AND session_id='s'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(preserved, "s");
    }
}
