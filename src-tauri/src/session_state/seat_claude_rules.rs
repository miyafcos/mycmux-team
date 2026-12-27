//! Claude Code and claude-codex: the state that the collected values add up to.
//!
//! The waits below were measured on real conversations; what each one is for is
//! written next to it. Shortening one makes a state flicker.

use super::seat::{
    Seat, SeatAsk, SeatAskKind, SeatBasis, SeatErrorReason, SeatKind, SeatWork, SeatWorkItem, SeatWorkKind,
};
use super::seat_claude::{
    can_lose_its_end, is_midway, is_timeless, since, Ask, ClaudeFacts, CliStatus, Turn, Via, CONTINUE_WAIT, FIRE, LEFT_WAITING,
    LONG_AGO,
};

/// Text that may be the last of the reply, when hooks do arrive: one of `Stop`, the
/// closing row, `idle`, an error or an interruption follows.
const HOOK_WAIT: i64 = 300_000;
/// The same when the record has not been read from its beginning and no work is
/// known: the closing row has the count.
const READ_WAIT: i64 = 30_000;
/// Before `idle` in the status file is believed.
const IDLE_WAIT: i64 = 1_000;
/// The same while work is left.
const IDLE_WAIT_WORK: i64 = 3_000;
/// `busy` for this long with no work known: something is running after all.
const UNKNOWN_BUSY: i64 = 30_000;
/// A start hook with neither a row nor `busy` after it was a late one.
const STALE_START: i64 = 20_000;
/// How long commands left running are mentioned.
const COMMAND_LIMIT: i64 = 3_600_000;
/// Before a finished task that is not taken up means the conversation stopped.
/// 99% are taken up within 7 seconds.
const STUCK_WAIT: i64 = 120_000;
/// The same while the status file says `busy`: compaction takes minutes.
const STUCK_BUSY: i64 = 600_000;
/// The same once the notice was taken from the queue and put back.
const RETURNED_WAIT: i64 = 30_000;
/// How long subagents and workflows count in a conversation without a status file.
const NO_FILE_LIMIT: i64 = 21_600_000;
/// Before a question is shown. Some are settled by a rule and never reach the screen.
const ASK_HOLD: i64 = 1_000;
/// Claude Code goes on by itself after a limit that is lifted within this time.
const SELF_RESUME: i64 = 86_400_000;
/// How long it may take to do so.
const RESET_GRACE: i64 = 600_000;
/// A conversation that continues within this time does not need a review.
const SOON: i64 = 3_600_000;

struct Decision {
    kind: SeatKind,
    /// The number the screen shows. `None` when it is not known.
    shown: Option<u32>,
    work: Option<u32>,
    error: Option<SeatErrorReason>,
}

impl Decision {
    fn new(kind: SeatKind, shown: Option<usize>, work: Option<usize>) -> Self {
        let count = |n: usize| n as u32;
        Self { kind, shown: shown.map(count), work: work.map(count), error: None }
    }
}

impl ClaudeFacts {
    /// Any value this app knows.
    pub(super) fn has_status(&self) -> bool {
        self.own.is_some_and(|own| own != CliStatus::Other)
    }

    pub(super) fn is_idle(&self, now: i64) -> bool {
        self.own == Some(CliStatus::Idle) && now - self.own_at >= IDLE_WAIT && self.last_row <= self.own_at + 5_000
    }

    /// The file went idle before the closing row arrived. One observation after
    /// the end starts the normal wait without resetting it on every poll.
    pub(super) fn needs_idle_confirmation(&self, now: i64) -> bool {
        self.own == Some(CliStatus::Idle)
            && self.own_at >= since(self.started_at)
            && self.turn_now(now) == Turn::Ended
            && self.own_at < since(self.ended(now)) - IDLE_WAIT
            && !self.left(now).is_empty()
    }

    pub(super) fn is_stale(&self, now: i64) -> bool {
        self.starts_by_hook_alone() && now - since(self.started_at) >= STALE_START
    }

    /// Since the reply ended or the end of some work was last handed over.
    pub(super) fn is_over_an_hour(&self, now: i64, ended: Option<i64>) -> bool {
        ended.is_some_and(|ended| now - ended.max(since(self.heard_at)) >= COMMAND_LIMIT)
    }

    /// Without a status file, a subagent whose end was lost would count for ever.
    pub(super) fn is_too_old(&self, now: i64) -> bool {
        let last = self.last_row.max(since(self.closed_row)).max(since(self.ended_at));
        !self.has_status() && now - last >= NO_FILE_LIMIT
    }

    pub(super) fn resumes_soon(&self, now: i64) -> bool {
        self.next_run(now).is_some_and(|at| at - self.wall_ahead - now <= SOON)
    }

    /// When the conversation next goes on by itself. A run that was missed does not
    /// hide a later one.
    fn next_run(&self, now: i64) -> Option<i64> {
        self.plans.next_run(now + self.wall_ahead)
    }

    pub(super) fn kind_at_exit(&self, now: i64) -> SeatKind {
        let kind = self.decide(now).kind;
        // No continuation can follow the final text once the process has ended.
        if kind == SeatKind::Working && self.end_row.is_some() {
            self.decide_ended(Turn::Ended, now).kind
        } else if kind == SeatKind::NeedsAnswer
            && matches!(self.turn, Turn::None | Turn::Ended | Turn::Interrupted)
            && !self.waits_unasked()
            && self.asks.iter().all(|ask| ask.via == Via::Screen)
        {
            // Folder trust alone cuts nothing off, but the record may still show work.
            self.decide_ended(self.turn, now).kind
        } else {
            kind
        }
    }

    /// When the reply ended. A text that may be the last one counts already.
    fn ended(&self, now: i64) -> Option<i64> {
        if self.is_stale(now) {
            self.before.ended_at
        } else if self.turn == Turn::Active {
            self.end_row
        } else {
            self.ended_at
        }
    }

    pub(super) fn result_returned(&self, now: i64) -> bool {
        self.returned_at.is_some_and(|at| now - at >= RETURNED_WAIT)
    }

    /// Why a finished task or a scheduled start is not taken up, if the conversation
    /// has stopped at it. It goes on once something is sent.
    pub(super) fn stuck(&self, now: i64) -> Option<SeatErrorReason> {
        let waits_since = *self.queue.values().min()?;
        let only_schedule = self.queue.keys().all(|id| id == FIRE);
        let why = if only_schedule { SeatErrorReason::ScheduleNotTaken } else { SeatErrorReason::ResultNotTaken };
        // Taken from the queue and put back: the status file says nothing here.
        if self.result_returned(now) {
            return Some(why);
        }
        let wait = match self.own {
            Some(CliStatus::Busy) if self.others(now).is_empty() => STUCK_BUSY,
            Some(CliStatus::Busy) => return None,
            _ => STUCK_WAIT,
        };
        (now - waits_since.max(since(self.ended(now))) >= wait).then_some(why)
    }

    /// The kinds of work left: what the end of the reply reported without what ended
    /// since. Never fewer than those known by id, because the report misses resting
    /// subagents and ones that were just told to go on.
    fn left(&self, now: i64) -> Vec<&str> {
        let reported = if self.is_stale(now) { &self.before.reported } else { &self.reported };
        let Some(reported) = reported else {
            return self.with_named(self.alive(now).map(|(_, kind)| kind.as_str()).collect(), now);
        };
        let too_old = self.is_too_old(now);
        let counts = |kind: &str| !(too_old && can_lose_its_end(kind));
        let mut left: Vec<&str> = reported.iter().map(String::as_str).filter(|kind| counts(kind)).collect();
        // A closing total can still include a child whose queued result began this reply.
        // Its later notice removes it from both the total and this adjustment.
        for _ in &self.handed_back {
            if let Some(at) = left.iter().position(|kind| *kind == "subagent") {
                left.remove(at);
            }
        }
        for (id, gone) in &self.work {
            let ended = self.reported_ids.contains(id) && !self.alive(now).any(|(alive, _)| alive == id);
            if ended && counts(gone) {
                take(&mut left, gone);
            }
        }
        self.with_named(left, now)
    }

    fn with_named<'a>(&self, mut left: Vec<&'a str>, now: i64) -> Vec<&'a str> {
        let known = left.iter().filter(|kind| is_timeless(kind)).count();
        left.extend(vec!["subagent"; self.named_agents(now).len().saturating_sub(known)]);
        left
    }

    /// `left` without the work that has ended but was not taken up yet.
    fn others(&self, now: i64) -> Vec<&str> {
        let mut left = self.left(now);
        for (id, kind) in self.alive(now) {
            if self.over.contains(id) && !take(&mut left, kind) {
                left.pop();
            }
        }
        left
    }

    /// Whether the conversation can go on after a limit.
    fn is_limit_lifted(&self, now: i64) -> bool {
        let grace = if self.goes_on_by_itself() { RESET_GRACE } else { 0 };
        self.usage_available.unwrap_or_else(|| self.reset_at.is_some_and(|at| now + self.wall_ahead >= at + grace))
    }

    pub(super) fn goes_on_by_itself(&self) -> bool {
        self.resets_in.is_some_and(|wait| wait <= SELF_RESUME)
    }

    /// The questions that are on the screen now.
    fn open_asks(&self, now: i64) -> Vec<&Ask> {
        let answered_before = match self.left_waiting {
            Some(left) if now - left >= LEFT_WAITING => left,
            _ if self.is_idle(now) => self.own_at,
            _ => LONG_AGO,
        };
        self.asks.iter().filter(|ask| ask.since >= answered_before).collect()
    }

    fn is_shown(&self, ask: &Ask, now: i64) -> bool {
        self.own == Some(CliStatus::Waiting)
            || !matches!(ask.via, Via::Hook | Via::Record)
            || now - ask.since >= ASK_HOLD
    }

    /// The CLI waits for something no hook told about. A screen the user opened
    /// (`dialog open`) is not a question, except the choice of accounts after the
    /// conversation had stopped.
    pub(super) fn waits_unasked(&self) -> bool {
        self.was_waiting
            && self.asks.is_empty()
            && (self.own_wait.as_deref() != Some("dialog open") || !self.queue.is_empty() || self.was_stuck)
    }

    pub(super) fn turn_now(&self, now: i64) -> Turn {
        if self.is_stale(now) {
            return self.before.turn;
        }
        if self.turn != Turn::Active {
            return self.turn;
        }
        if let Some(end_row) = self.end_row {
            // For when no `Stop` hook arrives.
            let hooked = self.hook_at >= since(self.started_at);
            let wait = if hooked && self.stop_at.is_none() {
                HOOK_WAIT
            } else if self.whole || (!hooked && self.following_replies) || self.alive(now).next().is_some() {
                CONTINUE_WAIT
            } else {
                READ_WAIT
            };
            if now - end_row >= wait {
                return Turn::Ended;
            }
        }
        if self.is_idle(now) && self.own_at >= since(self.started_at).max(self.last_row - 1_000) {
            return Turn::Ended;
        }
        Turn::Active
    }

    fn decide(&self, now: i64) -> Decision {
        if !self.running {
            let cut = self.gone.is_some_and(is_midway);
            return Decision::new(if cut { SeatKind::Cut } else { SeatKind::Stopped }, Some(0), Some(0));
        }
        if self.waits_unasked() || self.open_asks(now).iter().any(|ask| self.is_shown(ask, now)) {
            return Decision::new(SeatKind::NeedsAnswer, None, None);
        }
        let turn = self.turn_now(now);
        match (turn, self.own) {
            (Turn::Active, _) | (Turn::None, Some(CliStatus::Busy)) => {
                return Decision::new(SeatKind::Working, None, None);
            }
            (Turn::None, Some(CliStatus::Shell)) => return Decision::new(SeatKind::Background, None, None),
            (Turn::Limit | Turn::Error, _) => {
                let others = Some(self.others(now).len());
                let limited = turn == Turn::Limit;
                return Decision {
                    error: (!limited).then_some(SeatErrorReason::Api),
                    ..Decision::new(if limited { SeatKind::Limit } else { SeatKind::Error }, others, others)
                };
            }
            (Turn::Cut, _) => return Decision::new(SeatKind::Cut, Some(0), Some(0)),
            _ => {}
        }
        if let Some(reason) = self.stuck(now) {
            let others = Some(self.others(now).len());
            return Decision { error: Some(reason), ..Decision::new(SeatKind::Error, others, others) };
        }
        self.decide_ended(turn, now)
    }

    /// The reply is over, or there was none.
    fn decide_ended(&self, turn: Turn, now: i64) -> Decision {
        let ended = self.ended(now);
        let left = self.left(now);
        let quiet = if turn == Turn::None { SeatKind::Idle } else { SeatKind::Ended };
        let wait = if left.is_empty() { IDLE_WAIT } else { IDLE_WAIT_WORK };
        let settled = self.own == Some(CliStatus::Idle)
            && now - self.own_at >= wait
            && self.own_at >= since(ended) - 1_000;
        if settled && self.resting.is_empty() {
            return Decision::new(quiet, Some(0), Some(0));
        }
        if !left.is_empty() {
            let agents = left.iter().filter(|kind| is_timeless(kind)).count();
            // Only commands and subagents that wait for work of their own.
            let minor = agents <= self.resting.len() && self.child_tabs == 0;
            if minor && self.is_over_an_hour(now, ended) {
                return Decision::new(SeatKind::Ended, Some(0), Some(left.len()));
            }
            return Decision::new(SeatKind::Background, Some(left.len()), Some(left.len()));
        }
        let runs = matches!(self.own, Some(CliStatus::Busy | CliStatus::Shell));
        let quiet_since = self.closed_row.unwrap_or_else(|| since(ended) + UNKNOWN_BUSY).max(self.own_at);
        if let (true, Some(ended)) = (runs && turn != Turn::Interrupted, ended) {
            if now - quiet_since >= UNKNOWN_BUSY && now - ended < COMMAND_LIMIT {
                return Decision::new(SeatKind::Background, None, None);
            }
        }
        if turn == Turn::None && self.own != Some(CliStatus::Idle) && !self.opened {
            return Decision::new(SeatKind::Unknown, None, Some(0));
        }
        Decision::new(quiet, Some(0), Some(0))
    }

    pub(super) fn seat(&self, now: i64) -> Seat {
        let decided = self.decide(now);
        let kind = decided.kind;
        let ended = self.ended(now).or(self.ended_at.filter(|_| self.turn == Turn::Active && self.end_row.is_none()));
        let limited = kind == SeatKind::Limit;
        let lifted = limited && self.is_limit_lifted(now);
        let goes_on = limited && !lifted && self.goes_on_by_itself();
        let next = self.next_run(now).filter(|_| kind == SeatKind::Ended);
        let soon = next.is_some_and(|at| at - self.wall_ahead - now <= SOON);
        let asked_at = self.asks.iter().map(|ask| ask.since).min().unwrap_or(self.waiting_since);
        let has_reply = !matches!(kind, SeatKind::Working | SeatKind::Idle | SeatKind::Stopped | SeatKind::Unknown);
        let unread = has_reply && self.turn != Turn::Interrupted && ended.is_some() && since(self.seen_at) < since(ended);
        let mut seat = Seat::new(kind, now as u64);
        seat.since = stamp(match kind {
            SeatKind::Working if self.turn == Turn::Active => self.started_at,
            SeatKind::Working => Some(self.own_at),
            SeatKind::NeedsAnswer => Some(asked_at),
            SeatKind::Error if decided.error != Some(SeatErrorReason::Api) => self.queue.values().min().copied().or(ended),
            SeatKind::Cut if self.turn == Turn::Active => Some(self.last_row.max(since(self.started_at))),
            SeatKind::Error | SeatKind::Cut | SeatKind::Background | SeatKind::Limit | SeatKind::Ended => ended,
            SeatKind::Idle | SeatKind::Stopped | SeatKind::Unknown => None,
        });
        seat.turn_active = kind == SeatKind::Working || kind == SeatKind::NeedsAnswer && self.turn == Turn::Active;
        let (began, waited) = if self.is_stale(now) { (self.before.began, self.before.waited) } else { (self.began, self.waited) };
        seat.turn_started_at = stamp(began);
        seat.turn_waited_ms = waited.millis();
        seat.turn_ended_at = stamp(ended.filter(|_| !seat.turn_active));
        let kinds = if decided.work == Some(0) { Vec::new() } else { self.work_kinds(kind, now) };
        seat.work = SeatWork { count: decided.work, shown: decided.shown, kinds };
        seat.ask = (kind == SeatKind::NeedsAnswer).then(|| self.ask(asked_at, now));
        seat.error_reason = decided.error;
        seat.reset_at = stamp(self.reset_at.filter(|_| limited));
        seat.limit_reset = lifted;
        seat.resume_at = stamp(next.filter(|_| soon));
        seat.scheduled = next.is_some();
        seat.unread = unread;
        seat.review = kind == SeatKind::Ended && unread && !(self.done || self.child || self.child_tabs > 0 || soon);
        seat.child = self.child;
        seat.child_tabs = self.child_tabs;
        seat.done_marked = self.done;
        seat.needs_you = !self.done
            && (matches!(kind, SeatKind::NeedsAnswer | SeatKind::Error | SeatKind::Cut) || limited && !goes_on);
        seat.basis = self.basis(kind, now);
        seat
    }

    fn ask(&self, since: i64, now: i64) -> SeatAsk {
        let open = self.open_asks(now);
        let kind = match open.iter().min_by_key(|ask| ask.since) {
            Some(first) => first.kind,
            None if self.own_wait.as_deref() == Some("permission prompt") => SeatAskKind::Approval,
            None => SeatAskKind::Input,
        };
        let newest = open.iter().map(|ask| ask.since).fold(since, i64::max).max(0) as u64;
        SeatAsk { kind, since: since.max(0) as u64, newest, count: open.len().max(1) as u32, blocking: true }
    }

    fn work_kinds(&self, kind: SeatKind, now: i64) -> Vec<SeatWorkItem> {
        let left = match kind {
            SeatKind::Background | SeatKind::Ended | SeatKind::Working | SeatKind::NeedsAnswer => self.left(now),
            SeatKind::Limit | SeatKind::Error => self.others(now),
            SeatKind::Idle | SeatKind::Cut | SeatKind::Stopped | SeatKind::Unknown => Vec::new(),
        };
        let mut items: Vec<SeatWorkItem> = Vec::new();
        let mut resting = self.resting.len();
        for name in left {
            let kind = match name {
                "subagent" if resting > 0 => {
                    resting -= 1;
                    SeatWorkKind::Waiting
                }
                "subagent" => SeatWorkKind::Subagent,
                "workflow" => SeatWorkKind::Workflow,
                "teammate" => SeatWorkKind::Teammate,
                "cloud session" => SeatWorkKind::CloudSession,
                "monitor" => SeatWorkKind::Monitor,
                "shell" => SeatWorkKind::Command,
                _ => SeatWorkKind::Other,
            };
            match items.iter_mut().find(|item| item.kind == kind) {
                Some(item) => item.count += 1,
                None => items.push(SeatWorkItem { kind, count: 1 }),
            }
        }
        items.sort_by_key(|item| item.kind);
        items
    }

    fn basis(&self, kind: SeatKind, now: i64) -> SeatBasis {
        match kind {
            SeatKind::Stopped => SeatBasis::Process,
            SeatKind::Cut if !self.running => SeatBasis::Process,
            SeatKind::NeedsAnswer => match self.open_asks(now).iter().min_by_key(|ask| ask.since) {
                Some(ask) if ask.via == Via::Record => SeatBasis::Transcript,
                Some(ask) if ask.via == Via::Screen => SeatBasis::Screen,
                Some(_) => SeatBasis::Hook,
                None => SeatBasis::StatusFile,
            },
            SeatKind::Working if self.turn != Turn::Active => SeatBasis::StatusFile,
            _ if self.last_row > LONG_AGO => SeatBasis::Transcript,
            _ if self.hook_at > LONG_AGO => SeatBasis::Hook,
            _ if self.own.is_some() => SeatBasis::StatusFile,
            _ => SeatBasis::None,
        }
    }

    /// The same for the same reply or question, however it became known and also
    /// after this app starts again. A new one tells the user again.
    pub(super) fn attention_id(&self, now: i64) -> Option<String> {
        let conversation = self.conversation.as_ref()?;
        let row = if self.is_stale(now) { &self.before.start_row } else { &self.start_row };
        let row = row.as_deref().unwrap_or_default();
        let decided = self.decide(now);
        Some(match decided.kind {
            SeatKind::NeedsAnswer => match self.open_asks(now).iter().min_by_key(|ask| ask.since) {
                Some(ask) => format!("{conversation}:{}", ask.id),
                None => format!("{conversation}:{}", self.wait.as_ref().map_or(row, |wait| &wait.id)),
            },
            SeatKind::Error if decided.error != Some(SeatErrorReason::Api) => format!("{conversation}:{row}/stuck"),
            _ => format!("{conversation}:{row}"),
        })
    }
}

/// Removes one entry of this kind, or else of a similar one.
fn take(left: &mut Vec<&str>, kind: &str) -> bool {
    let same = left.iter().position(|known| *known == kind);
    let at = same.or_else(|| left.iter().position(|known| is_timeless(known) == is_timeless(kind)));
    at.map(|at| left.remove(at)).is_some()
}

fn stamp(at: Option<i64>) -> Option<u64> {
    at.and_then(|at| u64::try_from(at).ok())
}
