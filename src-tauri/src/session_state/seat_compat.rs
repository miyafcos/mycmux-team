//! The fields that existed before seats, answered from the seat.
//!
//! The guard in front of sending text, the control API and a phone server that
//! predates seats still read `ui_state` and `attention`. They must say the same
//! thing as the seat, so both come from here once a conversation has one.
//!
//! `UiSessionState::Waiting` has one meaning: text must not be sent now.

use super::seat::{Seat, SeatAskKind, SeatBasis, SeatKind};
use super::{Attention, AttentionKind, EvidenceSource, UiSessionState};

/// The open question the reply waits for. Codex can ask and keep going; such a
/// question is not one, because text may still be sent.
fn blocked_by(seat: &Seat) -> Option<SeatAskKind> {
    if seat.kind != SeatKind::NeedsAnswer {
        return None;
    }
    match &seat.ask {
        Some(ask) => ask.blocking.then_some(ask.kind),
        None => Some(SeatAskKind::Input),
    }
}

pub(super) fn ui_state(seat: &Seat) -> UiSessionState {
    match seat.kind {
        SeatKind::NeedsAnswer if blocked_by(seat).is_some() => UiSessionState::Waiting,
        SeatKind::NeedsAnswer if seat.turn_active => UiSessionState::Working,
        SeatKind::Working | SeatKind::Background => UiSessionState::Working,
        SeatKind::NeedsAnswer
        | SeatKind::Ended
        | SeatKind::Limit
        | SeatKind::Error
        | SeatKind::Cut => UiSessionState::Done,
        SeatKind::Idle | SeatKind::Stopped => UiSessionState::Idle,
        SeatKind::Unknown => UiSessionState::Unknown,
    }
}

pub(super) fn attention(seat: &Seat, id: Option<&str>) -> Attention {
    let asked = blocked_by(seat);
    let kind = match asked {
        Some(SeatAskKind::Approval) => AttentionKind::Approval,
        Some(SeatAskKind::Input) => AttentionKind::Input,
        None if ui_state(seat) == UiSessionState::Done => AttentionKind::Done,
        None => AttentionKind::None,
    };
    let since = match asked {
        Some(_) => seat.ask.as_ref().map(|ask| ask.since),
        None if kind == AttentionKind::Done => seat.turn_ended_at,
        None => None,
    }
    .or(seat.since)
    .unwrap_or_default();
    Attention {
        attention_id: id.filter(|_| kind != AttentionKind::None).map(str::to_string),
        kind,
        state_since: since,
        observed_at: since,
        sources: vec![source(seat.basis)],
        confidence: 1.0,
        ..Attention::default()
    }
}

/// Older readers know a fixed list of sources. What the CLI itself reports counts
/// as its hook did.
fn source(basis: SeatBasis) -> EvidenceSource {
    match basis {
        SeatBasis::Screen => EvidenceSource::ScreenScan,
        SeatBasis::Output => EvidenceSource::LastOutput,
        SeatBasis::Process => EvidenceSource::MonitorStatus,
        SeatBasis::StatusFile | SeatBasis::Hook | SeatBasis::Transcript | SeatBasis::None => {
            EvidenceSource::Hook
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::seat::SeatAsk;
    use super::*;

    fn asked(kind: SeatAskKind, blocking: bool, turn_active: bool) -> Seat {
        let mut seat = Seat::new(SeatKind::NeedsAnswer, 9);
        seat.turn_active = turn_active;
        seat.turn_ended_at = (!turn_active).then_some(5);
        seat.ask = Some(SeatAsk { kind, since: 7, newest: 7, count: 1, blocking });
        seat
    }

    #[test]
    fn waiting_means_that_text_must_not_be_sent() {
        let table = [
            (Seat::new(SeatKind::Working, 9), UiSessionState::Working, AttentionKind::None),
            (Seat::new(SeatKind::Background, 9), UiSessionState::Working, AttentionKind::None),
            (asked(SeatAskKind::Input, true, true), UiSessionState::Waiting, AttentionKind::Input),
            (asked(SeatAskKind::Approval, true, true), UiSessionState::Waiting, AttentionKind::Approval),
            (asked(SeatAskKind::Input, false, true), UiSessionState::Working, AttentionKind::None),
            (asked(SeatAskKind::Input, false, false), UiSessionState::Done, AttentionKind::Done),
            (Seat::new(SeatKind::NeedsAnswer, 9), UiSessionState::Waiting, AttentionKind::Input),
            (Seat::new(SeatKind::Limit, 9), UiSessionState::Done, AttentionKind::Done),
            (Seat::new(SeatKind::Error, 9), UiSessionState::Done, AttentionKind::Done),
            (Seat::new(SeatKind::Cut, 9), UiSessionState::Done, AttentionKind::Done),
            (Seat::new(SeatKind::Ended, 9), UiSessionState::Done, AttentionKind::Done),
            (Seat::new(SeatKind::Idle, 9), UiSessionState::Idle, AttentionKind::None),
            (Seat::new(SeatKind::Stopped, 9), UiSessionState::Idle, AttentionKind::None),
            (Seat::new(SeatKind::Unknown, 9), UiSessionState::Unknown, AttentionKind::None),
        ];
        for (seat, state, kind) in table {
            assert_eq!(ui_state(&seat), state, "{seat:?}");
            assert_eq!(attention(&seat, Some("id")).kind, kind, "{seat:?}");
        }
    }

    #[test]
    fn a_question_is_dated_by_its_own_start_and_a_reply_by_its_end() {
        let open = attention(&asked(SeatAskKind::Approval, true, true), Some("id"));
        assert_eq!((open.state_since, open.attention_id.as_deref(), open.detail.as_deref()), (7, Some("id"), None));
        let mut seat = Seat::new(SeatKind::Ended, 9);
        seat.since = Some(6);
        seat.turn_ended_at = Some(5);
        let ended = attention(&seat, Some("reply"));
        assert_eq!((ended.state_since, ended.attention_id.as_deref(), ended.detail), (5, Some("reply"), None));
        let working = attention(&Seat::new(SeatKind::Working, 9), Some("id"));
        assert_eq!(working.attention_id, None);
    }
}
