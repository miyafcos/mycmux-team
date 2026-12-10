//! In-memory hand-over of unsent input-box drafts across a WebView reload.
//!
//! A renderer rebuild (the watchdog's automatic or manual reload) drops the page
//! and everything in it. The frontend therefore keeps the latest draft of each
//! terminal tab here, and the rebuilt page reads it back. The text can contain a
//! secret that was pasted into the box and never sent, so it is held in this
//! process only: nothing here is written to a file or to WebView storage.
//!
//! Rules:
//! - A window can only touch its own entries (the command layer passes the
//!   calling window's label).
//! - Entries are keyed by tab id. Every write carries a sequence number so a late
//!   write cannot replace a newer one (the page-hide write is sent without waiting
//!   for the writes before it).
//! - A write that cannot be stored (a size cap) keeps the previous entry and marks
//!   the window `unsaved`. The watchdog does not rebuild such a window by itself,
//!   because the rebuild would discard the newest text.
//! - An entry that was handed out and not written again, and a deletion marker,
//!   are dropped after `HANDOVER_TTL_MS`.
//! - A closed window drops all of its entries.

use std::collections::HashMap;
use std::sync::Mutex;

/// One tab's payload (the composer text and the queued sends, as JSON text).
pub(crate) const MAX_ENTRY_BYTES: usize = 4 * 1024 * 1024;
/// All payloads of one window.
pub(crate) const MAX_WINDOW_BYTES: usize = 16 * 1024 * 1024;
/// How long a handed-out entry waits for the page to write it again, and how long
/// a deletion marker is kept (only to stop a late older write).
pub(crate) const HANDOVER_TTL_MS: u64 = 5 * 60 * 1000;

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PutOutcome {
    Stored,
    /// A newer write for this tab was already applied; this one was ignored.
    Stale,
    /// The payload does not fit. The previous entry is kept and the window is
    /// `unsaved` until a later write for this tab is stored.
    TooLarge,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Loaded {
    /// Highest sequence number seen for the window; the page continues above it.
    pub(crate) next_seq: u64,
    /// `(tab id, payload)` pairs, sorted by tab id.
    pub(crate) entries: Vec<(String, String)>,
}

struct Entry {
    seq: u64,
    payload: Option<String>,
    /// The newest write for this tab did not fit; `payload` is an older one.
    unsaved: bool,
    /// Set when handed out by `load`; cleared by any later write.
    handed_out_at: Option<u64>,
    touched_at: u64,
}

#[derive(Default)]
struct WindowDrafts {
    entries: HashMap<String, Entry>,
    max_seq: u64,
    deferral_noted: bool,
}

impl WindowDrafts {
    fn bytes_without(&self, tab_id: &str) -> usize {
        self.entries.iter()
            .filter(|(id, _)| id.as_str() != tab_id)
            .map(|(_, entry)| entry.payload.as_ref().map_or(0, String::len))
            .sum()
    }

    fn sweep(&mut self, now_ms: u64) {
        self.entries.retain(|_, entry| {
            if entry.unsaved { return true; }
            if let Some(at) = entry.handed_out_at {
                return now_ms.saturating_sub(at) < HANDOVER_TTL_MS;
            }
            entry.payload.is_some() || now_ms.saturating_sub(entry.touched_at) < HANDOVER_TTL_MS
        });
    }

    fn unsaved(&self) -> bool {
        self.entries.values().any(|entry| entry.unsaved)
    }
}

#[derive(Default)]
pub(crate) struct ReloadDraftStore {
    windows: Mutex<HashMap<String, WindowDrafts>>,
}

impl ReloadDraftStore {
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, WindowDrafts>> {
        self.windows.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// `payload: None` deletes the tab's entry.
    pub(crate) fn put(
        &self,
        window: &str,
        tab_id: &str,
        seq: u64,
        payload: Option<String>,
        now_ms: u64,
    ) -> PutOutcome {
        let mut windows = self.lock();
        let drafts = windows.entry(window.to_owned()).or_default();
        drafts.sweep(now_ms);
        drafts.max_seq = drafts.max_seq.max(seq);
        if let Some(entry) = drafts.entries.get(tab_id) {
            if entry.seq > seq { return PutOutcome::Stale; }
            if entry.seq == seq && !entry.unsaved {
                return if entry.payload == payload { PutOutcome::Stored } else { PutOutcome::Stale };
            }
        }
        let size = payload.as_ref().map_or(0, String::len);
        if size > MAX_ENTRY_BYTES || drafts.bytes_without(tab_id) + size > MAX_WINDOW_BYTES {
            let entry = drafts.entries.entry(tab_id.to_owned()).or_insert(Entry {
                seq,
                payload: None,
                unsaved: true,
                handed_out_at: None,
                touched_at: now_ms,
            });
            entry.seq = seq;
            entry.unsaved = true;
            entry.touched_at = now_ms;
            return PutOutcome::TooLarge;
        }
        drafts.entries.insert(tab_id.to_owned(), Entry {
            seq,
            payload,
            unsaved: false,
            handed_out_at: None,
            touched_at: now_ms,
        });
        if !drafts.unsaved() {
            drafts.deferral_noted = false;
        }
        PutOutcome::Stored
    }

    /// Hand the window's entries to a rebuilt page. They stay here, to survive a
    /// second rebuild before the page has written them again, until the page
    /// writes them or `HANDOVER_TTL_MS` passes. The `unsaved` marks end here: the
    /// newest text they stood for went with the old page, and the new page starts
    /// its own account.
    pub(crate) fn load(&self, window: &str, now_ms: u64) -> Loaded {
        let mut windows = self.lock();
        let Some(drafts) = windows.get_mut(window) else {
            return Loaded { next_seq: 0, entries: Vec::new() };
        };
        drafts.sweep(now_ms);
        let mut entries = Vec::new();
        drafts.deferral_noted = false;
        for (tab_id, entry) in drafts.entries.iter_mut() {
            if entry.unsaved {
                entry.unsaved = false;
                entry.touched_at = now_ms;
            }
            if let Some(payload) = &entry.payload {
                entry.handed_out_at.get_or_insert(now_ms);
                entries.push((tab_id.clone(), payload.clone()));
            }
        }
        entries.sort();
        Loaded { next_seq: drafts.max_seq, entries }
    }

    /// True while the newest text of some tab of this window could not be stored.
    pub(crate) fn has_unsaved(&self, window: &str) -> bool {
        self.lock().get(window).is_some_and(WindowDrafts::unsaved)
    }

    /// True the first time it is asked while the window is `unsaved`, so a
    /// repeated hold on a rebuild is logged once.
    pub(crate) fn note_deferral(&self, window: &str) -> bool {
        let mut windows = self.lock();
        let Some(drafts) = windows.get_mut(window) else { return false };
        drafts.unsaved() && !std::mem::replace(&mut drafts.deferral_noted, true)
    }

    pub(crate) fn forget_window(&self, window: &str) {
        self.lock().remove(window);
    }

    #[cfg(test)]
    fn entry_count(&self, window: &str) -> usize {
        self.lock().get(window).map_or(0, |drafts| drafts.entries.len())
    }
}

/// Milliseconds since this process first asked. Used only for expiry.
pub(crate) fn now_ms() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START.get_or_init(std::time::Instant::now).elapsed().as_millis() as u64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store_with(window: &str, tab: &str, seq: u64, text: &str) -> ReloadDraftStore {
        let store = ReloadDraftStore::default();
        assert_eq!(store.put(window, tab, seq, Some(text.into()), 0), PutOutcome::Stored);
        store
    }

    #[test]
    fn a_window_reads_back_only_its_own_entries() {
        let store = store_with("main", "tab-1", 1, "mine");
        store.put("mycmux-w1", "tab-1", 1, Some("theirs".into()), 0);
        assert_eq!(store.load("main", 1).entries, vec![("tab-1".to_owned(), "mine".to_owned())]);
        assert_eq!(store.load("mycmux-w1", 1).entries, vec![("tab-1".to_owned(), "theirs".to_owned())]);
        assert!(store.load("another", 1).entries.is_empty());
    }

    #[test]
    fn a_late_older_write_cannot_replace_a_newer_one_or_a_deletion() {
        let store = store_with("main", "tab", 5, "newer");
        assert_eq!(store.put("main", "tab", 4, Some("older".into()), 0), PutOutcome::Stale);
        assert_eq!(store.load("main", 1).entries[0].1, "newer");
        assert_eq!(store.put("main", "tab", 6, None, 0), PutOutcome::Stored);
        assert_eq!(store.put("main", "tab", 5, Some("resurrected".into()), 0), PutOutcome::Stale);
        assert!(store.load("main", 1).entries.is_empty());
    }

    #[test]
    fn the_page_continues_above_the_highest_sequence_number() {
        let store = store_with("main", "tab", 40, "x");
        store.put("main", "tab", 41, None, 0);
        assert_eq!(store.load("main", 1).next_seq, 41);
    }

    #[test]
    fn a_handed_out_entry_survives_a_second_rebuild_until_it_expires() {
        let store = store_with("main", "tab", 1, "text");
        assert_eq!(store.load("main", 10).entries.len(), 1);
        assert_eq!(store.load("main", 20).entries.len(), 1);
        assert!(store.load("main", 10 + HANDOVER_TTL_MS).entries.is_empty());
        assert_eq!(store.entry_count("main"), 0);
    }

    #[test]
    fn writing_a_handed_out_entry_again_keeps_it_past_the_handover_time() {
        let store = store_with("main", "tab", 1, "text");
        store.load("main", 10);
        store.put("main", "tab", 2, Some("text".into()), 20);
        assert_eq!(store.load("main", 20 + HANDOVER_TTL_MS * 4).entries.len(), 1);
    }

    #[test]
    fn a_live_entry_is_not_expired_by_age_alone() {
        let store = store_with("main", "tab", 1, "typed an hour ago");
        assert_eq!(store.load("main", 60 * 60 * 1000).entries.len(), 1);
    }

    #[test]
    fn a_deletion_marker_is_dropped_after_the_handover_time() {
        let store = store_with("main", "tab", 1, "x");
        store.put("main", "tab", 2, None, 0);
        assert_eq!(store.entry_count("main"), 1);
        store.load("main", HANDOVER_TTL_MS);
        assert_eq!(store.entry_count("main"), 0);
    }

    #[test]
    fn a_too_large_write_keeps_the_older_entry_and_marks_the_window_unsaved() {
        let store = store_with("main", "tab", 1, "older but usable");
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        assert_eq!(store.put("main", "tab", 2, Some(huge), 0), PutOutcome::TooLarge);
        assert!(store.has_unsaved("main"));
        // Another tab and the passage of time leave the refused tab's last saved text intact.
        let later = HANDOVER_TTL_MS * 10;
        assert_eq!(store.put("main", "other-tab", 3, Some("x".into()), later), PutOutcome::Stored);
        assert!(store.has_unsaved("main"));
        assert_eq!(
            store.lock()["main"].entries["tab"].payload.as_deref(),
            Some("older but usable")
        );
        // A later write that fits clears the mark without changing the other tab.
        assert_eq!(store.put("main", "tab", 4, Some("short".into()), later + 1), PutOutcome::Stored);
        assert!(!store.has_unsaved("main"));
        assert_eq!(
            store.load("main", later + 2).entries,
            vec![("other-tab".to_owned(), "x".to_owned()), ("tab".to_owned(), "short".to_owned())]
        );
    }

    #[test]
    fn the_older_entry_is_what_a_rebuilt_page_gets_and_the_rebuild_ends_the_mark() {
        let store = store_with("main", "tab", 1, "older but usable");
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        store.put("main", "tab", 2, Some(huge.clone()), 0);
        store.put("main", "never-stored", 3, Some(huge), 0);
        assert!(store.has_unsaved("main"));
        let loaded = store.load("main", 1);
        assert_eq!(loaded.entries, vec![("tab".to_owned(), "older but usable".to_owned())]);
        assert_eq!(loaded.next_seq, 3);
        // The new page starts its own account; a tab that never had text leaves no mark.
        assert!(!store.has_unsaved("main"));
    }

    #[test]
    fn a_too_large_first_write_is_also_unsaved_and_a_deletion_clears_it() {
        let store = ReloadDraftStore::default();
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        assert_eq!(store.put("main", "tab", 1, Some(huge), 0), PutOutcome::TooLarge);
        assert!(store.has_unsaved("main"));
        assert!(store.load("main", 1).entries.is_empty());
        assert_eq!(store.put("main", "tab", 2, None, 2), PutOutcome::Stored);
        assert!(!store.has_unsaved("main"));
    }

    #[test]
    fn the_window_total_is_capped_across_tabs() {
        let store = ReloadDraftStore::default();
        let chunk = "y".repeat(MAX_ENTRY_BYTES);
        for index in 0..(MAX_WINDOW_BYTES / MAX_ENTRY_BYTES) {
            assert_eq!(store.put("main", &format!("tab-{index}"), 1, Some(chunk.clone()), 0), PutOutcome::Stored);
        }
        assert_eq!(store.put("main", "one-more", 1, Some("z".into()), 0), PutOutcome::TooLarge);
        assert!(store.has_unsaved("main"));
        // Another window has its own total.
        assert_eq!(store.put("other", "tab", 1, Some("z".into()), 0), PutOutcome::Stored);
        assert!(!store.has_unsaved("other"));
    }

    #[test]
    fn retrying_a_refused_sequence_is_not_an_acknowledgement_of_the_older_payload() {
        let store = store_with("main", "tab", 1, "prior");
        let payload = Some("x".repeat(MAX_ENTRY_BYTES + 1));
        assert_eq!(store.put("main", "tab", 2, payload.clone(), 1), PutOutcome::TooLarge);
        assert_eq!(store.put("main", "tab", 2, payload, 2), PutOutcome::TooLarge);
        assert!(store.has_unsaved("main"));
        assert_eq!(store.put("main", "tab", 3, Some("new".into()), 3), PutOutcome::Stored);
        assert_eq!(store.put("main", "tab", 3, Some("new".into()), 4), PutOutcome::Stored);
    }

    #[test]
    fn rewriting_a_tab_does_not_count_its_old_payload_against_the_cap() {
        let store = ReloadDraftStore::default();
        let chunk = "y".repeat(MAX_ENTRY_BYTES);
        for index in 0..(MAX_WINDOW_BYTES / MAX_ENTRY_BYTES) {
            store.put("main", &format!("tab-{index}"), 1, Some(chunk.clone()), 0);
        }
        assert_eq!(store.put("main", "tab-0", 2, Some(chunk), 0), PutOutcome::Stored);
        assert!(!store.has_unsaved("main"));
    }

    #[test]
    fn the_hold_on_a_rebuild_is_noted_once_per_unsaved_period() {
        let store = ReloadDraftStore::default();
        assert!(!store.note_deferral("main"));
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        store.put("main", "tab", 1, Some(huge.clone()), 0);
        assert!(store.note_deferral("main"));
        assert!(!store.note_deferral("main"));
        store.put("main", "tab", 2, None, 0);
        assert!(!store.note_deferral("main"));
        store.put("main", "tab", 3, Some(huge), 0);
        assert!(store.note_deferral("main"));
    }

    #[test]
    fn a_closed_window_leaves_nothing_behind() {
        let store = store_with("mycmux-w1", "tab", 1, "secret");
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        store.put("mycmux-w1", "other", 2, Some(huge), 0);
        store.forget_window("mycmux-w1");
        assert!(store.load("mycmux-w1", 1).entries.is_empty());
        assert!(!store.has_unsaved("mycmux-w1"));
    }

    #[test]
    fn nothing_is_written_to_disk_by_this_module() {
        // The hand-over is memory only: this file must not touch the file system.
        let source = include_str!("reload_drafts.rs").replace("\r\n", "\n");
        let production = source.split("#[cfg(test)]\nmod tests").next().unwrap();
        for token in ["std::fs", "File::", "write(", "OpenOptions", "persist"] {
            let hits = production.lines()
                .filter(|line| !line.trim_start().starts_with("//") && line.contains(token))
                .count();
            assert_eq!(hits, 0, "production code of reload_drafts.rs uses {token}");
        }
    }
}
