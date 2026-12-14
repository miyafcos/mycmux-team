//! Searchable, evidence-backed event history. This layer is deliberately
//! mechanical: it neither invokes models nor exposes Tauri commands.

mod capsule;
mod model;
mod pending;
pub(crate) use pending::HistoryHold;
mod schema;
mod search;
mod store;

pub(crate) use model::{HistoryError, Hit, IngestInput, JournalEvent, SearchFilters};

#[cfg(not(test))]
static STORE: std::sync::OnceLock<store::HistoryStore> = std::sync::OnceLock::new();

#[cfg(test)]
thread_local! {
    static FIXTURE_STORE: std::cell::RefCell<Option<store::HistoryStore>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
pub(crate) fn with_fixture_store<T>(run: impl FnOnce() -> T) -> T {
    struct Restore(Option<store::HistoryStore>);
    impl Drop for Restore {
        fn drop(&mut self) {
            FIXTURE_STORE.with(|slot| slot.replace(self.0.take()));
        }
    }
    // Keep the writer alive across real ingest calls but release the file
    // before the test's owned fixture directory is dropped on Windows.
    let store = store::HistoryStore::new(store::db_path().expect("fixture history path"));
    let _restore = Restore(FIXTURE_STORE.with(|slot| slot.replace(Some(store))));
    run()
}

#[cfg(test)]
pub(crate) fn fixture_open_turn_count() -> Option<usize> {
    FIXTURE_STORE.with(|slot| slot.borrow().as_ref()?.inspect_writer(|_, count| count))
}

#[cfg(not(test))]
fn store() -> Result<&'static store::HistoryStore, HistoryError> {
    if let Some(store) = STORE.get() {
        return Ok(store);
    }
    let path = store::db_path()?;
    Ok(STORE.get_or_init(|| store::HistoryStore::new(path)))
}

fn with_store<T>(
    action: impl FnOnce(&store::HistoryStore) -> Result<T, HistoryError>,
) -> Result<T, HistoryError> {
    #[cfg(not(test))]
    {
        action(store()?)
    }
    #[cfg(test)]
    {
        FIXTURE_STORE.with(|slot| match slot.borrow().as_ref() {
            Some(store) => action(store),
            None => action(&store::HistoryStore::new(store::db_path()?)),
        })
    }
}

pub(crate) fn storage_hold() -> Option<HistoryHold> {
    with_store(|store| Ok(*store.pending.status.lock().unwrap_or_else(|e| e.into_inner())))
        .ok().flatten()
}

/// The live cursor can become idle (or the tab can close) while space is
/// scarce. Check the saved ranges even if no subsequent event arrives.
pub(crate) fn retry_pending() -> bool {
    match with_store(|store| store.ingest(&[])) {
        Ok(stats) => {
            crate::diag::cpu::record_history(stats.source_errors);
            stats.event_inserts > 0 && storage_hold().is_some()
        }
        Err(_) => {
            crate::diag::cpu::record_history(1);
            false
        }
    }
}

pub(crate) fn try_ingest(inputs: &[IngestInput<'_>]) -> usize {
    if !inputs.iter().any(store::valid_input) {
        return 0;
    }
    let (events, errors) = match with_store(|store| store.ingest(inputs)) {
        Ok(stats) => (stats.event_inserts, stats.source_errors),
        // A batch-level failure rolled back all participating sources.
        Err(_) => (
            0,
            inputs
                .iter()
                .filter(|input| store::valid_input(input))
                .count(),
        ),
    };
    crate::diag::cpu::record_history(errors);
    events
}

#[cfg(test)]
pub(crate) fn try_ingest_at(path: &std::path::Path, input: &IngestInput<'_>) {
    let _ = store::ingest_at(path, input);
}

pub(crate) fn search(
    query: &str,
    filters: &SearchFilters,
    limit: usize,
) -> Result<Vec<Hit>, HistoryError> {
    with_store(|store| store.search(query, filters, limit))
}

#[cfg(test)]
mod eval;
#[cfg(test)]
mod tests;
