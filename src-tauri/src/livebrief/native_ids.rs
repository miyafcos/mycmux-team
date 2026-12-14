//! Reader-owned, exact membership for long conversations. Older keys normally
//! spill to a private temporary SQLite index. If a write fails, keep those
//! keys in memory so a live transcript can still advance without losing IDs.
use rusqlite::{params, Connection};
use std::collections::HashSet;
use std::sync::{Arc, Mutex};

const MAX_PENDING_IDS: usize = 1024;
const MAX_PENDING_BYTES: usize = 128 * 1024;

#[derive(Debug, Default)]
pub(super) struct NativeIds {
    pending: Arc<HashSet<Arc<str>>>,
    pending_bytes: usize,
    retry_at: usize,
    stored: Option<StoredIds>,
    defer_spills: bool,
}

// A clone can be a send observation, a failed tail read or a discarded
// refresh. Never advance the shared index until the service accepts it.
impl Clone for NativeIds {
    fn clone(&self) -> Self {
        Self {
            pending: Arc::clone(&self.pending),
            pending_bytes: self.pending_bytes,
            retry_at: self.retry_at,
            stored: self.stored.clone(),
            defer_spills: true,
        }
    }
}

impl NativeIds {
    #[cfg(test)]
    pub(super) fn buffered(&self) -> (usize, usize) {
        (self.pending.len(), self.pending_bytes)
    }

    #[cfg(test)]
    pub(super) fn index_stamp(&self) -> (usize, i64) {
        let db = &self.stored.as_ref().unwrap().database;
        (Arc::as_ptr(db) as usize, db.lock().unwrap().latest)
    }

    #[cfg(test)]
    pub(super) fn interrupt_lookup(&mut self) -> Box<dyn FnOnce()> {
        self.spill();
        let db = self.stored.as_ref().unwrap().database.clone();
        db.lock().unwrap().connection.execute_batch("ALTER TABLE seen RENAME TO offline").unwrap();
        Box::new(move || {
            db.lock().unwrap().connection.execute_batch("ALTER TABLE offline RENAME TO seen").unwrap();
        })
    }

    #[cfg(test)]
    pub(super) fn set_query_only(&self, mode: bool) {
        let db = &self.stored.as_ref().unwrap().database;
        db.lock().unwrap().connection.pragma_update(None, "query_only", mode).unwrap();
    }

    pub(super) fn insert(&mut self, key: &str) -> rusqlite::Result<bool> {
        if self.pending.contains(key) {
            return Ok(false);
        }
        if let Some(stored) = &self.stored {
            if stored.contains(key)? {
                return Ok(false);
            }
        }
        Arc::make_mut(&mut self.pending).insert(Arc::from(key));
        self.pending_bytes += key.len();
        if !self.defer_spills && self.spill_due() {
            self.spill();
        }
        Ok(true)
    }

    pub(super) fn spill_due(&self) -> bool {
        self.pending.len() >= self.retry_at
            && (self.pending.len() >= MAX_PENDING_IDS || self.pending_bytes >= MAX_PENDING_BYTES)
    }

    pub(super) fn spill(&mut self) {
        // Membership was decided before the write. Keep the entire batch
        // until commit and back off by ID count even at the byte limit.
        if self.flush().is_err() {
            self.retry_at = self.pending.len().saturating_mul(2);
            static WARN: std::sync::Once = std::sync::Once::new();
            WARN.call_once(|| {
                crate::diag_warn!("livebrief", "cannot write temporary transcript ID index, keeping IDs in memory");
            });
        }
    }

    fn flush(&mut self) -> rusqlite::Result<()> {
        let stored = match &mut self.stored {
            Some(stored) => stored,
            None => self.stored.insert(StoredIds::new()?),
        };
        stored.append(&self.pending)?;
        self.pending = Arc::default();
        self.pending_bytes = 0;
        self.retry_at = 0;
        Ok(())
    }
}

// A tail read, replay or send observation can be discarded. Sharing an
// unversioned set would make that speculative read suppress a later event.
#[derive(Clone, Debug)]
struct StoredIds {
    database: Arc<Mutex<Database>>,
    through: i64,
}

#[derive(Debug)]
struct Database {
    connection: Connection,
    latest: i64,
}

impl StoredIds {
    fn new() -> rusqlite::Result<Self> {
        // An empty filename is a temporary database, destroyed on close.
        let connection = Connection::open("")?;
        connection.execute_batch(
            "PRAGMA cache_size = -256;
             CREATE TABLE seen (id TEXT PRIMARY KEY, batch INTEGER NOT NULL) WITHOUT ROWID;",
        )?;
        Ok(Self {
            database: Arc::new(Mutex::new(Database {
                connection,
                latest: 0,
            })),
            through: 0,
        })
    }

    fn contains(&self, key: &str) -> rusqlite::Result<bool> {
        let db = self.database.lock().unwrap_or_else(|p| p.into_inner());
        let mut query = db
            .connection
            .prepare_cached("SELECT EXISTS(SELECT 1 FROM seen WHERE id = ?1 AND batch <= ?2)")?;
        query.query_row(params![key, self.through], |row| row.get(0))
    }

    fn append(&mut self, keys: &HashSet<Arc<str>>) -> rusqlite::Result<()> {
        let mut db = self.database.lock().unwrap_or_else(|p| p.into_inner());
        if db.latest != self.through {
            // Only a writer branching from an older snapshot needs a fork.
            // Stream the prefix so even a fork has bounded memory.
            let fork = self.fork(&db.connection)?;
            drop(db);
            *self = fork;
            return self.append(keys);
        }

        let batch = self.through + 1;
        let tx = db.connection.transaction()?;
        {
            let mut insert = tx.prepare("INSERT INTO seen VALUES (?1, ?2)")?;
            for key in keys {
                insert.execute(params![key.as_ref(), batch])?;
            }
        }
        tx.commit()?;
        db.latest = batch;
        self.through = batch;
        Ok(())
    }

    fn fork(&self, source: &Connection) -> rusqlite::Result<Self> {
        let fork = Self::new()?;
        {
            let mut db = fork.database.lock().unwrap_or_else(|p| p.into_inner());
            let tx = db.connection.transaction()?;
            {
                let mut insert = tx.prepare("INSERT INTO seen VALUES (?1, 0)")?;
                let mut select = source.prepare("SELECT id FROM seen WHERE batch <= ?1")?;
                let mut rows = select.query([self.through])?;
                while let Some(row) = rows.next()? {
                    insert.execute([rusqlite::types::ToSqlOutput::Borrowed(row.get_ref(0)?)])?;
                }
            }
            tx.commit()?;
        }
        Ok(fork)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::livebrief::{AgentAdapter, ByteRange};

    fn decode(reader: &mut AgentAdapter, id: &str) -> usize {
        let raw = format!(r#"{{"type":"user","uuid":"{id}","message":{{"content":"hello"}}}}"#);
        reader
            .decode_record(
                &raw,
                ByteRange {
                    start: 0,
                    end: raw.len() as u64,
                },
                1,
            )
            .unwrap()
            .len()
    }

    #[test]
    fn older_ids_survive_spills_without_leaking_between_readers() {
        let mut ids = AgentAdapter::new("claude").unwrap();
        for n in 0..MAX_PENDING_IDS {
            assert_eq!(decode(&mut ids, &format!("original-{n}")), 1);
        }
        eprintln!(
            "after 1024 records: {:?} buffered (IDs, bytes)",
            ids.buffered_native_ids()
        );
        assert_eq!(ids.buffered_native_ids(), (0, 0));
        let mut discarded = ids.clone();
        for n in 0..MAX_PENDING_IDS {
            assert_eq!(decode(&mut discarded, &format!("discarded-{n}")), 1);
        }
        for n in 0..MAX_PENDING_IDS {
            assert_eq!(decode(&mut ids, &format!("accepted-{n}")), 1);
        }
        for view in [&mut ids, &mut discarded] {
            assert_eq!(decode(view, "original-0"), 0);
            assert_eq!(decode(view, "original-999"), 0);
        }
        assert_eq!(decode(&mut ids, "discarded-0"), 1);
        assert_eq!(decode(&mut discarded, "accepted-0"), 1);
        assert_eq!(decode(&mut ids, "accepted-0"), 0);
        assert_eq!(decode(&mut discarded, "discarded-0"), 0);

        let large = "x".repeat(MAX_PENDING_BYTES);
        assert_eq!(decode(&mut ids, &large), 1);
        assert_eq!(ids.buffered_native_ids(), (0, 0));
        assert_eq!(decode(&mut ids, &large), 0);
    }

    #[test]
    fn failed_spill_does_not_mark_an_undecided_id_as_seen() {
        let mut ids = NativeIds::default();
        let first = "a".repeat(MAX_PENDING_BYTES);
        let next = "b".repeat(MAX_PENDING_BYTES);
        let mut reader = AgentAdapter::new("claude").unwrap();
        assert_eq!(decode(&mut reader, &first), 1);
        eprintln!(
            "oversized ID: {:?} buffered (IDs, bytes)",
            reader.buffered_native_ids()
        );
        assert_eq!(reader.buffered_native_ids(), (0, 0));

        assert!(ids.insert(&first).unwrap());
        ids.set_query_only(true);
        assert!(ids.insert(&next).unwrap());
        assert_eq!(ids.buffered(), (1, MAX_PENDING_BYTES));
        ids.set_query_only(false);
        assert!(!ids.insert(&first).unwrap());
        assert!(!ids.insert(&next).unwrap());

        // A failed lookup still leaves membership undecided. Retry that key
        // only once we can consult the existing index again.
        let db = ids.stored.as_ref().unwrap().database.clone();
        let rename = |sql: &str| db.lock().unwrap().connection.execute_batch(sql).unwrap();
        rename("ALTER TABLE seen RENAME TO offline");
        assert!(ids.insert("undecided").is_err());
        assert!(!ids.pending.contains("undecided"));
        rename("ALTER TABLE offline RENAME TO seen");
        assert!(ids.insert("undecided").unwrap());
        assert_eq!(ids.buffered(), (0, 0));
        assert!(!ids.insert(&next).unwrap());
    }

    #[test]
    fn failed_spills_retry_only_when_pending_doubles_and_recover() {
        let mut ids = NativeIds::default();
        let first = "a".repeat(MAX_PENDING_BYTES);
        assert!(ids.insert(&first).unwrap());
        ids.set_query_only(true);
        for n in 0..2 * MAX_PENDING_IDS {
            assert!(ids.insert(&format!("id-{n}")).unwrap());
        }
        let pending = ids.buffered().0;
        assert_eq!(pending, 2 * MAX_PENDING_IDS);
        assert_eq!(ids.index_stamp().1, 1);
        ids.set_query_only(false);
        for n in 0..pending {
            assert!(!ids.insert(&format!("id-{n}")).unwrap());
        }
        for n in pending..2 * pending - 1 {
            assert!(ids.insert(&format!("id-{n}")).unwrap());
        }
        let before = ids.buffered().0;
        assert_eq!(before, 2 * pending - 1);
        assert!(ids.insert(&format!("id-{before}")).unwrap());
        eprintln!("read-only: {pending}, writable: {before} -> {:?}, latest: {}",
            ids.buffered(), ids.index_stamp().1);
        assert_eq!(ids.buffered(), (0, 0));
        assert_eq!(ids.index_stamp().1, 2);
        assert!(!ids.insert(&first).unwrap());
        for n in 0..2 * pending {
            assert!(!ids.insert(&format!("id-{n}")).unwrap());
        }
    }

    #[test]
    fn replay_rebuilds_the_window_once_and_keeps_omitted_ids_seen() {
        let message = |adapter: &mut AgentAdapter, id: usize| decode(adapter, &format!("msg-{id}"));
        let mut reader = AgentAdapter::new("claude").unwrap();
        for id in 0..3 * MAX_PENDING_IDS {
            assert_eq!(message(&mut reader, id), 1);
        }
        assert_eq!(message(&mut reader, 0), 0);
        let mut replacement = AgentAdapter::new("claude").unwrap();
        replacement.inherit_before_replay(&reader, true);
        assert_eq!(message(&mut replacement, 1), 1);
        assert_eq!(message(&mut replacement, 1), 0);
        assert_eq!(message(&mut replacement, 5000), 1);
        replacement.finish_replay();
        eprintln!(
            "after replay: {:?} buffered (IDs, bytes)",
            replacement.buffered_native_ids()
        );
        assert_eq!(replacement.buffered_native_ids(), (1, "msg-5000".len()));
        assert_eq!(message(&mut replacement, 0), 0);
        assert_eq!(message(&mut replacement, 5000), 0);
        assert_eq!(message(&mut replacement, 5001), 1);
        assert_eq!(message(&mut reader, 5000), 1);
    }
}
