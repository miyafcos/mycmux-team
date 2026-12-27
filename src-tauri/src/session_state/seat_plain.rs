//! The seat of a tab whose conversation cannot be read: a shell, or a CLI whose
//! records this app does not know. What the terminal and the CLI's hooks show is
//! all there is, so the reading that existed before seats decides, unchanged.

use super::seat::{Seat, SeatAsk, SeatAskKind, SeatBasis, SeatErrorReason, SeatKind};
use super::seat_inputs::SeatContext;
use super::{AttentionKind, EvidenceSource, Lifecycle, SessionView, UiSessionState};

pub fn plain_seat(view: &SessionView, ui_state: UiSessionState, context: &SeatContext, now: u64) -> Seat {
    let attention = &view.attention;
    let kind = if view.lifecycle == Lifecycle::Exited {
        SeatKind::Stopped
    } else if view.screen_unreadable && attention.sources == [EvidenceSource::ScreenScan] {
        // A stale screen alone cannot confirm that the dialog is still open.
        SeatKind::Unknown
    } else {
        match (attention.kind, ui_state) {
            (AttentionKind::Input | AttentionKind::Approval, _) => SeatKind::NeedsAnswer,
            (AttentionKind::RateLimited, _) => SeatKind::Limit,
            (AttentionKind::Error, _) => SeatKind::Error,
            // The screen could not be read, so nothing older says how it is now.
            _ if view.screen_unreadable => SeatKind::Unknown,
            (_, UiSessionState::Done) => SeatKind::Ended,
            (_, UiSessionState::Working) => SeatKind::Working,
            (_, UiSessionState::Idle) => SeatKind::Idle,
            // It just opened: nothing has looked at it, and nothing was asked of it yet.
            (_, UiSessionState::Unknown) if view.last_monitor_at == 0 && view.lifecycle == Lifecycle::Alive => SeatKind::Idle,
            (_, UiSessionState::Waiting | UiSessionState::Unknown) => SeatKind::Unknown,
        }
    };
    let since = (attention.state_since > 0).then_some(attention.state_since);
    let mut seat = Seat::new(kind, now);
    seat.turn_active = kind == SeatKind::Working;
    seat.child = context.child;
    seat.child_tabs = context.child_tabs;
    seat.done_marked = context.done_at.is_some_and(|at| !seat.turn_active && since.is_none_or(|since| since <= at));
    seat.dormant = context.dormant;
    seat.basis = if attention.sources.contains(&EvidenceSource::Hook) {
        SeatBasis::Hook
    } else if attention.sources.contains(&EvidenceSource::ScreenScan) {
        SeatBasis::Screen
    } else if view.last_output_at > 0 {
        SeatBasis::Output
    } else {
        SeatBasis::Process
    };
    match kind {
        SeatKind::NeedsAnswer => {
            seat.since = since;
            seat.ask = Some(SeatAsk {
                kind: if attention.kind == AttentionKind::Approval { SeatAskKind::Approval } else { SeatAskKind::Input },
                since: attention.state_since,
                newest: attention.state_since,
                count: 1,
                blocking: true,
            });
        }
        SeatKind::Ended => {
            seat.since = since;
            seat.turn_ended_at = since;
            seat.unread = context.listed && since > context.opened_at;
            seat.review = seat.unread && !context.child && context.child_tabs == 0;
        }
        SeatKind::Error => {
            seat.since = since;
            seat.error_reason = Some(SeatErrorReason::Api);
        }
        SeatKind::Limit => seat.since = since,
        _ => {}
    }
    seat.needs_you = !context.dormant
        && !seat.done_marked
        && matches!(kind, SeatKind::NeedsAnswer | SeatKind::Error | SeatKind::Limit);
    seat
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{reduce, Evidence, EvidenceSignal, Health, OutputOrigin};

    fn view(kind: AttentionKind, since: u64) -> SessionView {
        let mut view = SessionView::new("shell");
        view.lifecycle = Lifecycle::Alive;
        view.last_output_at = 1;
        view.attention.kind = kind;
        view.attention.state_since = since;
        view
    }

    fn listed(opened_at: Option<u64>) -> SeatContext {
        SeatContext { listed: true, opened_at, ..SeatContext::default() }
    }

    #[test]
    fn a_shell_reads_as_it_did_before() {
        let read = |ui_state| plain_seat(&view(AttentionKind::None, 0), ui_state, &listed(None), 9);
        assert_eq!(read(UiSessionState::Working).kind, SeatKind::Working);
        assert!(read(UiSessionState::Working).turn_active);
        assert_eq!(read(UiSessionState::Idle).kind, SeatKind::Idle);
        assert_eq!(read(UiSessionState::Unknown).kind, SeatKind::Idle, "a tab that just opened");
        let mut watched = view(AttentionKind::None, 0);
        watched.last_monitor_at = 1;
        assert_eq!(plain_seat(&watched, UiSessionState::Unknown, &listed(None), 9).kind, SeatKind::Unknown);
        assert_eq!(read(UiSessionState::Idle).work.count, Some(0));
        let mut gone = view(AttentionKind::None, 0);
        gone.lifecycle = Lifecycle::Exited;
        assert_eq!(plain_seat(&gone, UiSessionState::Idle, &listed(None), 9).kind, SeatKind::Stopped);
    }

    #[test]
    fn an_unreadable_screen_is_unknown_but_keeps_a_question() {
        let read = |kind| {
            let mut unread = view(kind, 5);
            unread.screen_unreadable = true;
            plain_seat(&unread, UiSessionState::Done, &listed(None), 9).kind
        };
        assert_eq!(read(AttentionKind::None), SeatKind::Unknown);
        assert_eq!(read(AttentionKind::Done), SeatKind::Unknown);
        assert_eq!(read(AttentionKind::Approval), SeatKind::NeedsAnswer);
        let mut degraded = view(AttentionKind::Done, 5);
        degraded.health = Health::Degraded;
        assert_eq!(plain_seat(&degraded, UiSessionState::Done, &listed(None), 9).kind, SeatKind::Ended);
    }

    #[test]
    fn a_lost_screen_hides_its_old_dialog_until_the_next_complete_scan() {
        let scan = |at, attention, complete| Evidence {
            observed_at: at, source: EvidenceSource::ScreenScan, session_epoch: Some(1), process: None,
            signal: EvidenceSignal::ScreenScan {
                attention, attention_id: None, detail: None, confidence: 0.7,
                stale_after: 30_000, complete, resync: false,
            },
        };
        let read = |view: &SessionView| plain_seat(view, UiSessionState::Waiting, &listed(None), 9);
        for dialog in [AttentionKind::Approval, AttentionKind::Input] {
            let asked = reduce(&view(AttentionKind::None, 0), &scan(2, dialog, true));
            assert_eq!(read(&asked).kind, SeatKind::NeedsAnswer);
            let lost = reduce(&asked, &scan(3, AttentionKind::None, false));
            assert_eq!(lost.attention.kind, dialog);
            let unknown = read(&lost);
            assert_eq!((unknown.kind, unknown.ask, unknown.needs_you), (SeatKind::Unknown, None, false));
            let output = reduce(&lost, &Evidence::last_output(4, 1, OutputOrigin::Pty));
            assert_eq!(read(&output).kind, SeatKind::Unknown);
            assert_eq!(read(&reduce(&output, &scan(5, dialog, true))).kind, SeatKind::NeedsAnswer);
            let mut hooked = lost;
            hooked.attention.sources.push(EvidenceSource::Hook);
            assert_eq!(read(&hooked).kind, SeatKind::NeedsAnswer);
        }
    }

    #[test]
    fn output_after_an_unreadable_screen_does_not_make_it_readable() {
        let scan = |at, complete| Evidence {
            observed_at: at,
            source: EvidenceSource::ScreenScan,
            session_epoch: None,
            process: None,
            signal: EvidenceSignal::ScreenScan {
                attention: AttentionKind::None,
                attention_id: None,
                detail: None,
                confidence: 0.7,
                stale_after: 30_000,
                complete,
                resync: false,
            },
        };
        let read = |view: &SessionView| plain_seat(view, UiSessionState::Working, &listed(None), 9).kind;
        let unread = reduce(&view(AttentionKind::None, 0), &scan(2, false));
        let grown = reduce(&unread, &Evidence::last_output(3, 1, OutputOrigin::Pty));
        assert_eq!(grown.health, Health::Fresh);
        assert_eq!(read(&grown), SeatKind::Unknown);
        assert_eq!(read(&reduce(&grown, &scan(4, true))), SeatKind::Working);
    }

    #[test]
    fn a_finished_reply_needs_review_until_it_is_opened() {
        let done = view(AttentionKind::Done, 5);
        let read = |context: &SeatContext| plain_seat(&done, UiSessionState::Done, context, 9);
        let fresh = read(&listed(None));
        assert_eq!((fresh.kind, fresh.turn_ended_at, fresh.unread, fresh.review), (SeatKind::Ended, Some(5), true, true));
        assert!(!fresh.needs_you);
        assert!(!read(&listed(Some(5))).review);
        assert!(!read(&SeatContext::default()).review, "nobody has said yet whose child it is");
        let child = read(&SeatContext { child: true, ..listed(None) });
        assert!(child.unread && !child.review);
    }

    #[test]
    fn questions_limits_and_failures_wait_for_the_user() {
        for kind in [AttentionKind::Input, AttentionKind::Approval, AttentionKind::RateLimited, AttentionKind::Error] {
            let seat = plain_seat(&view(kind, 5), UiSessionState::Waiting, &listed(None), 9);
            assert!(seat.needs_you, "{kind:?}");
            assert_eq!(seat.since, Some(5), "{kind:?}");
        }
        let approval = plain_seat(&view(AttentionKind::Approval, 5), UiSessionState::Waiting, &listed(None), 9);
        assert_eq!(approval.ask.unwrap().kind, SeatAskKind::Approval);
        let asleep = SeatContext { dormant: true, ..listed(None) };
        assert!(!plain_seat(&view(AttentionKind::Error, 5), UiSessionState::Waiting, &asleep, 9).needs_you);
    }
}
