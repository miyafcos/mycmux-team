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

#[derive(Default)]
pub(super) struct TerminalReconnects {
    startup_until_ms: u64,
    recent_session: Option<(String, u64)>,
    pub(super) reload_pending: bool,
    awaiting_navigation_until_ms: u64,
    paused_until_ms: u64,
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
        self.startup_until_ms = now_ms.saturating_add(DOCUMENT_STARTUP_MS);
        self.recent_session = None;
        self.reload_pending = false;
        self.awaiting_navigation_until_ms = 0;
    }

    pub(super) fn recovery_started(&mut self, now_ms: u64) {
        self.recent_session = None;
        self.reload_pending = false;
        // The old document may still send IPC before native navigation starts.
        self.awaiting_navigation_until_ms = now_ms.saturating_add(DOCUMENT_STARTUP_MS);
    }

    pub(super) fn is_loading(&self, now_ms: u64) -> bool {
        now_ms < self.startup_until_ms || now_ms < self.awaiting_navigation_until_ms
    }

    pub(super) fn retry_after_ms(&self, now_ms: u64) -> u64 {
        if self.reload_pending { return super::RELOAD_SPACING_MS; }
        self.paused_until_ms.max(self.awaiting_navigation_until_ms).saturating_sub(now_ms)
    }

    pub(super) fn pause(&mut self, now_ms: u64) -> bool {
        self.reload_pending = false;
        self.recent_session = None;
        if now_ms < self.paused_until_ms { return false; }
        self.paused_until_ms = now_ms.saturating_add(super::RELOAD_WINDOW_MS);
        true
    }

    // Only a validated reattach explicitly requested for stream recovery reaches here.
    pub(super) fn request(&mut self, now_ms: u64, session: &str, stale_acks: bool) -> ReconnectDecision {
        if self.reload_pending || now_ms < self.paused_until_ms || now_ms < self.awaiting_navigation_until_ms {
            return ReconnectDecision::Suppress;
        }
        if now_ms < self.startup_until_ms { return ReconnectDecision::Attach; }
        if stale_acks && self.recent_session.as_ref().is_some_and(|(previous, at)| {
            previous != session && now_ms.saturating_sub(*at) <= RECONNECT_WINDOW_MS
        }) {
            self.recent_session = None;
            self.reload_pending = true;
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
