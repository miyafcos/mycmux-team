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
//!   the window `unsaved`. A live page can still save that text, so losing it
//!   requires confirmation. After a crash, identify any older copy on load.
//! - Reading never retires a draft. Only deletion markers expire.
//! - A closed window drops all of its entries.

use std::collections::HashMap;
use std::sync::Mutex;

/// One tab's payload (the composer text and the queued sends, as JSON text).
pub(crate) const MAX_ENTRY_BYTES: usize = 4 * 1024 * 1024;
/// All payloads of one window.
pub(crate) const MAX_WINDOW_BYTES: usize = 16 * 1024 * 1024;
/// A deletion marker prevents a late older write from reviving cleared text.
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
    pub(crate) stale_tabs: Vec<String>,
}

#[derive(Default)]
struct Entry {
    seq: u64,
    payload: Option<String>,
    /// A pending edit does not reject in-flight saves or require consent to reload.
    pending_seq: Option<u64>,
    /// The newest write for this tab did not fit; `payload` is an older one.
    unsaved: bool,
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
            if entry.unsaved || entry.pending_seq.is_some() { return true; }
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

    pub(crate) fn mark_pending(&self, window: &str, tab_id: &str, seq: u64, now_ms: u64) -> PutOutcome {
        let mut windows = self.lock();
        let drafts = windows.entry(window.to_owned()).or_default();
        drafts.max_seq = drafts.max_seq.max(seq);
        let entry = drafts.entries.entry(tab_id.to_owned()).or_default();
        if seq <= entry.seq || entry.pending_seq.is_some_and(|old| seq <= old) {
            return PutOutcome::Stale;
        }
        entry.pending_seq = Some(seq);
        entry.touched_at = now_ms;
        PutOutcome::Stored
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
        let mut pending_seq = None;
        if let Some(entry) = drafts.entries.get(tab_id) {
            if entry.seq > seq { return PutOutcome::Stale; }
            if entry.seq == seq && !entry.unsaved {
                return if entry.payload == payload { PutOutcome::Stored } else { PutOutcome::Stale };
            }
            pending_seq = entry.pending_seq.filter(|&pending| pending >= seq);
        }
        let size = payload.as_ref().map_or(0, String::len);
        if size > MAX_ENTRY_BYTES || drafts.bytes_without(tab_id) + size > MAX_WINDOW_BYTES {
            let entry = drafts.entries.entry(tab_id.to_owned()).or_default();
            entry.seq = seq;
            entry.unsaved = true;
            entry.touched_at = now_ms;
            return PutOutcome::TooLarge;
        }
        drafts.entries.insert(tab_id.to_owned(), Entry {
            seq,
            payload,
            pending_seq,
            unsaved: false,
            touched_at: now_ms,
        });
        if !drafts.unsaved() {
            drafts.deferral_noted = false;
        }
        PutOutcome::Stored
    }

    /// A second crash can precede the new page's first successful write. Keep
    /// the copy until a replacement or deletion arrives, even after a slow boot.
    /// Only the outgoing page's pending and unsaved marks are consumed by this read.
    pub(crate) fn load(&self, window: &str, now_ms: u64) -> Loaded {
        let mut windows = self.lock();
        let Some(drafts) = windows.get_mut(window) else {
            return Loaded { next_seq: 0, entries: Vec::new(), stale_tabs: Vec::new() };
        };
        drafts.sweep(now_ms);
        let mut entries = Vec::new();
        let mut stale_tabs = Vec::new();
        drafts.deferral_noted = false;
        for (tab_id, entry) in drafts.entries.iter_mut() {
            if entry.unsaved || entry.pending_seq.is_some() {
                if entry.payload.is_some() || entry.pending_seq.is_some() { stale_tabs.push(tab_id.clone()); }
                if let Some(seq) = entry.pending_seq.take() { entry.seq = entry.seq.max(seq); }
                entry.unsaved = false;
                entry.touched_at = now_ms;
            }
            if let Some(payload) = &entry.payload {
                entries.push((tab_id.clone(), payload.clone()));
            }
        }
        entries.sort();
        Loaded { next_seq: drafts.max_seq, entries, stale_tabs }
    }

    /// True while the newest text of some tab of this window could not be stored.
    pub(crate) fn has_unsaved(&self, window: &str) -> bool {
        self.lock().get(window).is_some_and(WindowDrafts::unsaved)
    }

    /// Every hold needs a log entry, but only the first needs a visible warning.
    pub(crate) fn note_deferral(&self, window: &str) -> Option<bool> {
        let mut windows = self.lock();
        let drafts = windows.get_mut(window)?;
        drafts.unsaved().then(|| !std::mem::replace(&mut drafts.deferral_noted, true))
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
    fn pending_edits_warn_once_with_or_without_a_saved_copy_and_never_block_reload() {
        let store = store_with("main", "old", 1, "saved");
        store.mark_pending("main", "old", 2, 1);
        store.mark_pending("main", "first", 3, 2);
        assert!(!store.has_unsaved("main"));
        assert_eq!(store.note_deferral("main"), None);
        assert!(store.load("other", 3).stale_tabs.is_empty());
        let mut loaded = store.load("main", HANDOVER_TTL_MS * 2);
        assert_eq!(loaded.next_seq, 3);
        assert_eq!(loaded.entries, [("old".to_owned(), "saved".to_owned())]);
        loaded.stale_tabs.sort();
        assert_eq!(loaded.stale_tabs, ["first", "old"]);
        assert!(store.load("main", HANDOVER_TTL_MS * 2 + 1).stale_tabs.is_empty());
    }

    #[test]
    fn only_a_newer_save_or_clear_resolves_a_pending_edit() {
        let store = store_with("main", "tab", 1, "old");
        store.mark_pending("main", "tab", 4, 1);
        assert_eq!(store.put("main", "tab", 3, Some("intermediate".into()), 2), PutOutcome::Stored);
        assert_eq!(store.mark_pending("main", "tab", 2, 3), PutOutcome::Stale);
        let loaded = store.load("main", 4);
        assert_eq!(loaded.entries[0].1, "intermediate");
        assert_eq!(loaded.stale_tabs, ["tab"]);

        store.mark_pending("main", "tab", 5, 5);
        store.put("main", "tab", 6, Some("new".into()), 6);
        assert_eq!(store.mark_pending("main", "tab", 5, 7), PutOutcome::Stale);
        assert!(store.load("main", 8).stale_tabs.is_empty());
        store.mark_pending("main", "tab", 7, 9);
        store.put("main", "tab", 8, None, 10);
        assert_eq!(store.mark_pending("main", "tab", 7, 11), PutOutcome::Stale);
        let cleared = store.load("main", 12);
        assert!(cleared.entries.is_empty() && cleared.stale_tabs.is_empty());
    }

    #[test]
    fn only_a_restored_older_copy_is_marked_stale_on_the_first_load() {
        let store = store_with("main", "older", 1, "saved");
        store.put("main", "current", 2, Some("latest".into()), 1);
        for tab in ["older", "absent"] {
            assert_eq!(store.put("main", tab, 3, Some("x".repeat(MAX_ENTRY_BYTES + 1)), 2), PutOutcome::TooLarge);
        }
        let loaded = store.load("main", 3);
        assert_eq!(loaded.stale_tabs, vec!["older"]);
        assert_eq!(loaded.entries.len(), 2);
        assert!(store.load("main", 4).stale_tabs.is_empty());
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
    fn handed_out_drafts_survive_six_minutes_without_a_write_back() {
        let store = store_with("main", "tab", 1, "text");
        let first = store.load("main", 10);
        let later = 10 + 6 * 60_000;
        assert_eq!(store.put("main", "other", 2, None, later), PutOutcome::Stored);
        assert_eq!(store.load("main", later).entries, first.entries);
        assert_eq!(store.put("main", "tab", 3, Some("edited".into()), later), PutOutcome::Stored);
        assert_eq!(store.load("main", later * 2).entries[0].1, "edited");
        assert_eq!(store.put("main", "tab", 4, None, later * 2), PutOutcome::Stored);
        assert!(store.load("main", later * 3).entries.is_empty());
        assert_eq!(store.entry_count("main"), 0);
    }

    #[test]
    fn a_rejected_write_back_keeps_the_last_copy_for_another_reload() {
        let store = store_with("main", "tab", 1, "saved");
        let first = store.load("main", 0);
        let too_long = Some("x".repeat(MAX_ENTRY_BYTES + 1));
        assert_eq!(store.put("main", "tab", 2, too_long, 360_000), PutOutcome::TooLarge);
        let second = store.load("main", 720_000);
        assert_eq!(second.stale_tabs, ["tab"]);
        assert_eq!(second.entries, first.entries);
        assert_eq!(store.load("main", 1_080_000).entries, first.entries);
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
        assert_eq!(store.note_deferral("main"), None);
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        store.put("main", "tab", 1, Some(huge.clone()), 0);
        assert_eq!(store.note_deferral("main"), Some(true));
        assert_eq!(store.note_deferral("main"), Some(false));
        store.put("main", "tab", 2, None, 0);
        assert_eq!(store.note_deferral("main"), None);
        store.put("main", "tab", 3, Some(huge), 0);
        assert_eq!(store.note_deferral("main"), Some(true));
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
