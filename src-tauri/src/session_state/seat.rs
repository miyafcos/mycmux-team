//! What the app says about one conversation.
//!
//! `Seat` is the single answer to "what is this conversation doing". The backend
//! decides it once; the window, the control API and the phone only turn it into
//! words (`src/lib/seatPresentation.ts` has the table). None of them may work out
//! a state of their own from the older `ui_state` and `attention` fields.
//!
//! Times are Unix milliseconds.

use serde::{Deserialize, Serialize};

pub const SEAT_VERSION: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatKind {
    /// The reply is being written, retries of a dropped connection included.
    Working,
    /// The reply is written; work it started is still running.
    Background,
    /// A question or an approval is open.
    NeedsAnswer,
    /// The reply failed, or a finished task was never taken up (`error_reason`).
    Error,
    /// The CLI went away in the middle of a reply or of its remaining work.
    Cut,
    /// Stopped at a usage limit.
    Limit,
    /// The reply is finished and nothing is left to wait for.
    Ended,
    /// Nothing has been asked yet.
    Idle,
    /// The CLI or the terminal ended, and nothing was cut off.
    Stopped,
    /// Nothing can be read about this conversation.
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatErrorReason {
    /// The reply itself failed.
    Api,
    /// The result of a finished task was never taken up.
    ResultNotTaken,
    /// A scheduled start was never taken up.
    ScheduleNotTaken,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatAskKind {
    Input,
    Approval,
}

/// The question or approval that has been open the longest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeatAsk {
    pub kind: SeatAskKind,
    pub since: u64,
    /// When the newest of them was asked. Only this app needs it.
    #[serde(skip)]
    pub newest: u64,
    /// How many are open.
    pub count: u32,
    /// Whether the reply waits for the answer. When false the reply keeps
    /// running behind the question (Codex), so text may still be sent.
    pub blocking: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatWorkKind {
    Subagent,
    Workflow,
    Teammate,
    CloudSession,
    Monitor,
    Command,
    /// A subagent that ended while work of its own was still running.
    Waiting,
    Other,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeatWorkItem {
    pub kind: SeatWorkKind,
    pub count: u32,
}

/// Work that outlives the reply. `None` means the number is not known.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SeatWork {
    /// Everything that is left, even after the screen stopped mentioning it.
    /// Dormancy, the tab sweep and finished children look at this one.
    pub count: Option<u32>,
    /// The number the screen shows.
    pub shown: Option<u32>,
    pub kinds: Vec<SeatWorkItem>,
}

impl SeatWork {
    pub fn none() -> Self {
        Self {
            count: Some(0),
            shown: Some(0),
            kinds: Vec::new(),
        }
    }
}

/// What the decision was based on. For `diag.log` and for tests.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SeatBasis {
    StatusFile,
    Hook,
    Transcript,
    Screen,
    Output,
    Process,
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Seat {
    pub v: u8,
    pub kind: SeatKind,
    /// When the conversation entered this state. A change in the number of
    /// remaining tasks does not move it.
    pub since: Option<u64>,
    /// Whether a reply is running. Interrupting is only offered while it is.
    pub turn_active: bool,
    pub turn_started_at: Option<u64>,
    /// How long that reply has waited for answers, without the wait that is still on.
    #[serde(default)]
    pub turn_waited_ms: u64,
    pub turn_ended_at: Option<u64>,
    pub work: SeatWork,
    pub ask: Option<SeatAsk>,
    pub error_reason: Option<SeatErrorReason>,
    /// When the conversation is going to continue by itself, within an hour.
    pub resume_at: Option<u64>,
    /// It is going to continue by itself, however far away that is.
    pub scheduled: bool,
    /// When the usage limit is lifted, if that is known.
    pub reset_at: Option<u64>,
    /// The limit is lifted and the conversation can go on.
    pub limit_reset: bool,
    /// A finished reply that has not been opened. Also true for child tabs.
    pub unread: bool,
    /// Shown as "needs review". Child tabs never get it.
    pub review: bool,
    /// Another conversation asked for this one.
    pub child: bool,
    /// How many tabs this conversation asked for are still running.
    pub child_tabs: u32,
    /// The user marked it as done. The next reply clears it.
    pub done_marked: bool,
    pub dormant: bool,
    /// Counted in "waiting for you".
    pub needs_you: bool,
    pub basis: SeatBasis,
    pub checked_at: u64,
}

impl Seat {
    pub fn new(kind: SeatKind, checked_at: u64) -> Self {
        Self {
            v: SEAT_VERSION,
            kind,
            since: None,
            turn_active: false,
            turn_started_at: None,
            turn_waited_ms: 0,
            turn_ended_at: None,
            work: SeatWork::none(),
            ask: None,
            error_reason: None,
            resume_at: None,
            scheduled: false,
            reset_at: None,
            limit_reset: false,
            unread: false,
            review: false,
            child: false,
            child_tabs: 0,
            done_marked: false,
            dormant: false,
            needs_you: false,
            basis: SeatBasis::None,
            checked_at,
        }
    }

    /// Equal but for the moment it was checked, so there is nothing to tell anyone.
    pub fn says_the_same(&self, other: &Self) -> bool {
        Self { checked_at: other.checked_at, ..self.clone() } == *other
    }

    /// The reply or work it started is running.
    pub fn is_running(&self) -> bool {
        matches!(self.kind, SeatKind::Working | SeatKind::Background)
    }

    /// Must not be put to sleep, swept or folded away as finished: it is running,
    /// waits for an answer, stopped on the way, or may still have work left.
    pub fn is_held(&self) -> bool {
        matches!(
            self.kind,
            SeatKind::Working
                | SeatKind::Background
                | SeatKind::NeedsAnswer
                | SeatKind::Limit
                | SeatKind::Error
                | SeatKind::Cut
                | SeatKind::Unknown
        ) || self.work.count != Some(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seat_survives_a_round_trip_with_the_documented_names() {
        let mut seat = Seat::new(SeatKind::Background, 2_000);
        seat.since = Some(1_000);
        seat.work = SeatWork {
            count: Some(2),
            shown: Some(2),
            kinds: vec![SeatWorkItem {
                kind: SeatWorkKind::CloudSession,
                count: 2,
            }],
        };
        let json = serde_json::to_value(&seat).unwrap();
        assert_eq!(json["kind"], "background");
        assert_eq!(json["work"]["kinds"][0]["kind"], "cloud_session");
        assert_eq!(json["ask"], serde_json::Value::Null);
        assert_eq!(serde_json::from_value::<Seat>(json).unwrap(), seat);
    }

    #[test]
    fn checking_again_is_not_news() {
        let seat = Seat::new(SeatKind::Ended, 1);
        assert!(seat.says_the_same(&Seat::new(SeatKind::Ended, 9)));
        assert!(!seat.says_the_same(&Seat::new(SeatKind::Idle, 1)));
    }

    #[test]
    fn work_left_or_not_known_holds_a_finished_conversation() {
        let mut seat = Seat::new(SeatKind::Ended, 1);
        assert!(!seat.is_held());
        seat.work.count = Some(1);
        assert!(seat.is_held());
        seat.work.count = None;
        assert!(seat.is_held());
        assert!(Seat::new(SeatKind::Unknown, 1).is_held());
        assert!(!Seat::new(SeatKind::Idle, 1).is_held());
        assert!(!Seat::new(SeatKind::Stopped, 1).is_held());
    }
}
