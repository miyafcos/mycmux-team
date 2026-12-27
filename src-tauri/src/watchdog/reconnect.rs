const RECONNECT_WINDOW_MS: u64 = 20_000;
const STALE_ACK_WINDOW_MS: u64 = 30_000;
const DOCUMENT_STARTUP_MS: u64 = 45_000;

/// The second most recent distinct terminal is enough to test the two-PTY threshold.
#[derive(Default)]
pub(super) struct RecentStaleAcks {
    latest: Option<(String, u64)>,
    prior: Option<(String, u64)>,
}

impl RecentStaleAcks {
    pub(super) fn record(&mut self, now_ms: u64, session: &str) {
        if let Some((latest, at)) = &mut self.latest {
            if latest.as_str() == session {
                *at = now_ms;
                return;
            }
        }
        self.prior = self.latest.replace((session.to_owned(), now_ms));
    }

    pub(super) fn affect_multiple_terminals(&self, now_ms: u64) -> bool {
        self.prior.as_ref().is_some_and(|(_, at)| now_ms.saturating_sub(*at) <= STALE_ACK_WINDOW_MS)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct ReloadRequest {
    pub(super) document: u64,
    pub(super) request: u64,
}

// Window labels can be reused after close.
fn next_id() -> u64 {
    use std::sync::atomic::{AtomicU64, Ordering};
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_add(1, Ordering::Relaxed)
}

#[derive(Default)]
pub(super) struct TerminalReconnects {
    document: u64,
    startup_until_ms: u64,
    recent_session: Option<(String, u64)>,
    pub(super) reload_pending: Option<ReloadRequest>,
    reload_after_ms: u64,
    awaiting_navigation_until_ms: u64,
    paused_until_ms: u64,
    pause_notice_pending: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReconnectDecision {
    Attach,
    Suppress,
    Reload,
}

impl TerminalReconnects {
    pub(super) fn new(now_ms: u64) -> Self {
        let mut state = Self::default();
        state.document_started(now_ms);
        state
    }

    pub(super) fn document_started(&mut self, now_ms: u64) {
        self.document = next_id();
        self.startup_until_ms = now_ms.saturating_add(DOCUMENT_STARTUP_MS);
        self.recent_session = None;
        self.reload_pending = None;
        self.awaiting_navigation_until_ms = 0;
    }

    pub(super) fn recovery_started(&mut self, now_ms: u64) {
        self.recent_session = None;
        self.reload_pending = None;
        // The old document may still send IPC before native navigation starts.
        self.awaiting_navigation_until_ms = now_ms.saturating_add(DOCUMENT_STARTUP_MS);
    }

    pub(super) fn is_loading(&self, now_ms: u64) -> bool {
        now_ms < self.startup_until_ms || now_ms < self.awaiting_navigation_until_ms
    }

    pub(super) fn retry_after_ms(&self, now_ms: u64) -> u64 {
        if self.reload_pending.is_some() { return super::RELOAD_SPACING_MS; }
        // A cancelled navigation leaves the old page responsible for the notice.
        if self.pause_notice_pending && now_ms < self.awaiting_navigation_until_ms {
            return self.awaiting_navigation_until_ms - now_ms;
        }
        self.paused_until_ms.max(self.awaiting_navigation_until_ms).saturating_sub(now_ms)
    }

    pub(super) fn suppression(&mut self, now_ms: u64) -> String {
        let delay = self.retry_after_ms(now_ms);
        if let Some(id) = self.reload_pending {
            return format!("terminal_reconnect_suppressed:{delay}:reload:{}:{}", id.document, id.request);
        }
        // If navigation failed, deliver the one pending notice here instead.
        match self.take_pause_notice(now_ms) {
            Some(until) => format!("terminal_reconnect_suppressed:{delay}:{until}"),
            None => format!("terminal_reconnect_suppressed:{delay}"),
        }
    }

    pub(super) fn reload_held(&mut self, id: ReloadRequest, now_ms: u64) -> bool {
        if self.reload_pending != Some(id) { return false; }
        self.reload_pending = None;
        self.reload_after_ms = now_ms.saturating_add(super::RELOAD_SPACING_MS);
        true
    }

    pub(super) fn pause(&mut self, now_ms: u64) -> bool {
        self.reload_pending = None;
        self.recent_session = None;
        if now_ms < self.paused_until_ms { return false; }
        self.paused_until_ms = now_ms.saturating_add(super::RELOAD_WINDOW_MS);
        self.pause_notice_pending = true;
        true
    }

    pub(super) fn take_pause_notice(&mut self, now_ms: u64) -> Option<u64> {
        // The outgoing page can still send requests before navigation.
        if now_ms < self.awaiting_navigation_until_ms || now_ms >= self.paused_until_ms { return None; }
        std::mem::take(&mut self.pause_notice_pending).then_some(self.paused_until_ms)
    }

    pub(super) fn resume(&mut self, until: u64) -> bool {
        if until == 0 || until != self.paused_until_ms { return false; }
        self.paused_until_ms = 0;
        self.pause_notice_pending = false;
        true
    }

    // Only a validated reattach explicitly requested for stream recovery reaches here.
    pub(super) fn request(&mut self, now_ms: u64, session: &str, stale_acks: bool) -> ReconnectDecision {
        if self.reload_pending.is_some() || now_ms < self.paused_until_ms || now_ms < self.awaiting_navigation_until_ms {
            return ReconnectDecision::Suppress;
        }
        if now_ms < self.startup_until_ms { return ReconnectDecision::Attach; }
        if stale_acks && now_ms >= self.reload_after_ms && self.recent_session.as_ref().is_some_and(|(previous, at)| {
            previous != session && now_ms.saturating_sub(*at) <= RECONNECT_WINDOW_MS
        }) {
            self.recent_session = None;
            self.reload_pending = Some(ReloadRequest { document: self.document, request: next_id() });
            return ReconnectDecision::Reload;
        }
        self.recent_session = Some((session.to_owned(), now_ms));
        ReconnectDecision::Attach
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ReconnectDecision::*;

    #[test]
    fn only_distinct_terminals_with_recent_stale_acks_request_a_reload() {
        let mut view = TerminalReconnects::new(0);
        let mut drops = RecentStaleAcks::default();
        drops.record(44_999, "drop-one");
        drops.record(45_000, "drop-one");
        assert!(!drops.affect_multiple_terminals(50_000));
        assert_eq!(view.request(45_000, "one", false), Attach);
        assert_eq!(view.request(50_000, "two", false), Attach);
        drops.record(64_999, "drop-one");
        drops.record(65_000, "drop-two");
        assert!(drops.affect_multiple_terminals(94_999));
        assert!(!drops.affect_multiple_terminals(95_000));
        assert_eq!(view.request(70_001, "one", true), Attach);
        assert_eq!(view.request(74_999, "one", true), Attach);
        assert_eq!(view.request(94_999, "two", drops.affect_multiple_terminals(94_999)), Reload);
        assert_eq!(view.request(95_000, "three", false), Suppress);
        assert_eq!(TerminalReconnects::new(0).request(94_999, "three", true), Attach);
    }

    #[test]
    fn a_held_reload_allows_the_next_poll_but_no_repeat_for_sixty_seconds() {
        let mut drops = RecentStaleAcks::default();
        drops.record(58_000, "one");
        drops.record(59_000, "two");
        let mut view = TerminalReconnects::new(0);
        assert_eq!(view.request(60_000, "one", drops.affect_multiple_terminals(60_000)), Attach);
        assert_eq!(view.request(62_000, "two", drops.affect_multiple_terminals(62_000)), Reload);
        let id = view.reload_pending.unwrap();
        let error = format!("terminal_reconnect_suppressed:60000:reload:{}:{}", id.document, id.request);
        assert_eq!(view.suppression(62_000), error);
        assert_eq!(view.request(62_001, "two", true), Suppress);
        assert_eq!(view.suppression(62_001), error);

        assert!(view.reload_held(id, 63_000));
        assert_eq!(view.request(64_000, "two", drops.affect_multiple_terminals(64_000)), Attach);
        assert_eq!(view.request(66_000, "three", true), Attach);
        drops.record(122_000, "one");
        drops.record(122_500, "two");
        assert_eq!(view.request(122_998, "one", true), Attach);
        assert_eq!(view.request(122_999, "two", true), Attach);
        assert_eq!(view.request(123_000, "one", drops.affect_multiple_terminals(123_000)), Reload);
        let next = view.reload_pending.unwrap();
        assert_eq!(id.document, next.document);
        assert_ne!(id.request, next.request);
        assert!(!view.reload_held(id, 123_001));
        assert_eq!(view.request(123_002, "two", true), Suppress);
    }

    #[test]
    fn a_hold_matches_only_one_window_document_and_request_and_never_a_pause() {
        let mut first = TerminalReconnects::new(0);
        let mut other = TerminalReconnects::new(0);
        for view in [&mut first, &mut other] {
            assert_eq!(view.request(60_000, "one", true), Attach);
            assert_eq!(view.request(62_000, "two", true), Reload);
        }
        let stale = first.reload_pending.unwrap();
        assert!(!other.reload_held(stale, 63_000));
        assert_eq!(other.request(64_000, "two", true), Suppress);
        first.document_started(64_000);
        assert_eq!(first.request(109_000, "one", true), Attach);
        assert_eq!(first.request(111_000, "two", true), Reload);
        let current = first.reload_pending.unwrap();
        assert_ne!(stale.document, current.document);
        assert!(!first.reload_held(ReloadRequest { document: stale.document, ..current }, 112_000));
        assert!(!first.reload_held(ReloadRequest { request: stale.request, ..current }, 112_000));
        assert_eq!(first.request(113_000, "one", true), Suppress);

        assert!(first.pause(114_000));
        assert!(!first.reload_held(current, 115_000));
        assert_eq!(first.request(116_000, "two", true), Suppress);
        assert_eq!(first.suppression(116_000), "terminal_reconnect_suppressed:598000:714000");
        assert_eq!(first.request(713_999, "two", true), Suppress);
        assert_eq!(first.request(714_000, "two", true), Attach);
    }

    #[test]
    fn startup_reconnects_do_not_count_in_the_new_document() {
        let mut view = TerminalReconnects::new(0);
        assert_eq!(view.request(44_999, "one", true), Attach);
        assert_eq!(view.request(45_000, "two", true), Attach);
        assert_eq!(view.request(45_001, "one", true), Reload);
        view.recovery_started(45_001);
        assert_eq!(view.request(45_002, "two", true), Suppress);
        view.document_started(45_003);
        assert_eq!(view.request(45_004, "two", true), Attach);
        assert_eq!(view.request(90_003, "one", true), Attach);
    }

    #[test]
    fn only_a_ten_minute_pause_has_a_notice_and_only_the_new_page_consumes_it() {
        let mut view = TerminalReconnects::new(0);
        assert_eq!(view.request(58_000, "first", true), Attach);
        assert_eq!(view.request(60_000, "second", true), Reload);
        assert_eq!(view.take_pause_notice(60_000), None);
        view.recovery_started(60_000);
        assert!(view.pause(60_000));
        assert_eq!(view.take_pause_notice(60_001), None);
        view.document_started(60_002);
        let pause = view.take_pause_notice(60_003).unwrap();
        assert_eq!(view.take_pause_notice(60_004), None);
        view.document_started(61_000);
        assert_eq!(view.take_pause_notice(61_000), None);
        assert!(!view.resume(pause + 1));
        assert_eq!(view.request(61_000, "one", false), Suppress);
        assert!(view.resume(pause));
        assert_eq!(view.request(61_001, "one", false), Attach);
        assert!(view.pause(65_000));
        assert!(!view.resume(pause));
        assert!(view.take_pause_notice(65_001).is_some());
        assert!(view.pause(700_000));
        assert_eq!(view.take_pause_notice(1_300_000), None);
    }

    #[test]
    fn a_cancelled_navigation_can_still_deliver_the_pause_notice() {
        let mut view = TerminalReconnects::new(0);
        view.recovery_started(60_000);
        assert!(view.pause(60_000));
        assert_eq!(view.retry_after_ms(61_000), 44_000);
        assert_eq!(view.take_pause_notice(61_000), None);
        assert_eq!(view.request(105_000, "one", false), Suppress);
        assert_eq!(view.retry_after_ms(105_000), 555_000);
        assert_eq!(view.take_pause_notice(105_000), Some(660_000));
        assert_eq!(view.take_pause_notice(105_001), None);
    }

    #[test]
    fn pause_survives_navigation_and_expires_after_ten_minutes() {
        let mut view = TerminalReconnects::new(0);
        assert!(view.pause(120_000));
        assert_eq!(view.retry_after_ms(120_000), 600_000);
        assert!(!view.pause(180_000));
        view.document_started(120_001);
        assert_eq!(view.request(719_999, "one", true), Suppress);
        assert_eq!(view.retry_after_ms(719_999), 1);
        assert_eq!(view.request(720_000, "one", true), Attach);
        assert_eq!(view.request(720_001, "two", true), Reload);
    }
}
