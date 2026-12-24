//! Turn acceptance, execution and reconciliation for one thread on a child.
use std::collections::{BTreeMap, HashSet, VecDeque};
use uuid::Uuid;

use super::protocol::{Activity, Configuration, FinishedTurn, Preferences, SendState};

const MAX_OPERATIONS: usize = 4096;
/// What may wait for a turn to be named; the order of what waits in `direct.rs` is counted the same way.
pub(crate) const MAX_EARLY_NOTICES: usize = 128;
const MAX_EARLY_BYTES: usize = 512 * 1024;
const MAX_ID_BYTES: usize = 128;

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Progress {
    Started,
    Completed(String),
    Delta(String),
    Question(String),
}

impl Progress {
    fn payload_bytes(&self) -> usize {
        match self {
            Self::Started => 0,
            Self::Completed(text) | Self::Delta(text) | Self::Question(text) => text.len(),
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) enum Refusal {
    Busy,
    Stale,
    Duplicate,
    Unknown,
    Capacity,
}

#[derive(Default)]
pub(crate) struct Turns {
    active: Option<Attempt>,
    sent: HashSet<Uuid>,
    finished: BTreeMap<Uuid, String>,
    retired: HashSet<String>,
    disconnected: bool,
    pub configuration: Configuration,
    pub last_turn: Option<FinishedTurn>,
}

#[derive(Clone, Copy, Eq, PartialEq)]
enum WritePhase {
    Prepared,
    Writing,
    Committed(u64),
}

struct Attempt {
    operation: Uuid,
    phase: WritePhase,
    ack: Option<String>,
    turn: Option<String>,
    early: EarlyNotices<Progress>,
    pending: HashSet<String>,
    uncertain: bool,
}

impl Turns {
    pub(crate) fn begin(&mut self, operation: Uuid, preferences: Preferences) -> Result<(), Refusal> {
        if self.disconnected { return Err(Refusal::Unknown); }
        if self.active.is_some() { return Err(Refusal::Busy); }
        if operation.is_nil() { return Err(Refusal::Stale); }
        if self.sent.contains(&operation) { return Err(Refusal::Duplicate); }
        if self.sent.len() >= MAX_OPERATIONS { return Err(Refusal::Capacity); }
        self.sent.insert(operation);
        self.active = Some(Attempt {
            operation, phase: WritePhase::Prepared, ack: None, turn: None,
            early: EarlyNotices::default(), pending: HashSet::new(), uncertain: false,
        });
        self.configuration.requested = preferences;
        self.configuration.request_state = Some(SendState::Sending);
        Ok(())
    }

    /// Entered when the outgoing request may have started to reach the child.
    pub(crate) fn writing(&mut self, operation: Uuid) -> Result<(), Refusal> {
        let active = self.find(operation)?;
        match active.phase {
            WritePhase::Prepared | WritePhase::Writing => active.phase = WritePhase::Writing,
            WritePhase::Committed(_) => return Err(Refusal::Stale),
        }
        Ok(())
    }

    /// Called at the successful flush boundary. Observations made before this
    /// sequence cannot establish the outcome of the current operation.
    pub(crate) fn committed(&mut self, operation: Uuid, boundary: u64) -> Result<Vec<Progress>, Refusal> {
        let active = self.find(operation)?;
        if active.phase != WritePhase::Writing { return Err(Refusal::Stale); }
        active.phase = WritePhase::Committed(boundary);
        let agreed = active.ack.take().or_else(|| active.early.only_matching(|notice| *notice == Progress::Started));
        match agreed {
            Some(turn) => self.confirm(&turn),
            None => Ok(vec![]),
        }
    }

    pub(crate) fn timeout(&mut self, operation: Uuid) -> Result<(), Refusal> {
        if self.finished.contains_key(&operation) { return Ok(()); }
        let active = self.find(operation)?;
        if active.turn.is_none() {
            active.uncertain = true;
            self.configuration.request_state = Some(SendState::Unknown);
        }
        Ok(())
    }

    pub(crate) fn acknowledge(&mut self, operation: Uuid, turn: &str) -> Result<Vec<Progress>, Refusal> {
        if let Some(finished) = self.finished.get(&operation) {
            return if finished == turn { Ok(vec![]) } else { Err(Refusal::Stale) };
        }
        if !valid_id(turn) || self.retired.contains(turn) { return Err(Refusal::Stale); }
        let active = self.find(operation)?;
        match active.phase {
            WritePhase::Prepared => Err(Refusal::Stale),
            WritePhase::Writing => {
                if active.ack.as_deref().is_some_and(|previous| previous != turn) {
                    return Err(Refusal::Stale);
                }
                active.ack = Some(turn.into());
                Ok(vec![])
            }
            WritePhase::Committed(_) => self.confirm(turn),
        }
    }

    /// The caller has proof of rejection or that no frame was written.
    pub(crate) fn reject(&mut self, operation: Uuid) -> Result<(), Refusal> {
        let active = self.find(operation)?;
        if active.turn.is_some() || active.ack.is_some() || !active.early.entries.is_empty() {
            return Err(Refusal::Unknown);
        }
        self.active = None;
        self.configuration.request_state = Some(SendState::Rejected);
        Ok(())
    }

    /// A post-write authoritative read must identify the settled turn. A
    /// thread-level idle bit alone does not prove that the operation ended.
    pub(crate) fn observe_idle(&mut self, observed_after: u64, settled_turn: Option<&str>) -> bool {
        let Some(active) = &self.active else { return false; };
        let WritePhase::Committed(boundary) = active.phase else { return false; };
        if observed_after <= boundary || active.turn.is_none() || active.turn.as_deref() != settled_turn {
            return false;
        }
        self.finish("reconciled".into());
        true
    }

    pub(crate) fn notice(&mut self, turn: &str, value: Progress) -> Result<Vec<Progress>, Refusal> {
        if self.retired.contains(turn) { return Ok(vec![]); }
        if !valid_id(turn) { return Err(Refusal::Stale); }
        let Some(active) = self.active.as_mut() else { return Ok(vec![]); };
        if active.phase == WritePhase::Prepared { return Ok(vec![]); }
        match active.turn.as_deref() {
            Some(expected) if expected == turn => {
                self.apply(&value)?;
                Ok(vec![value])
            }
            Some(_) => Ok(vec![]),
            None => {
                let bytes = value.payload_bytes();
                let started = value == Progress::Started;
                // The start that names the turn needs no place of its own: with the list full it still ends
                // the wait, and what is in the list goes out (C3f1 review F1A3-05).
                if started && matches!(active.phase, WritePhase::Committed(_)) && active.early.is_full(turn, bytes)
                    && active.early.only_matching(|notice| *notice == Progress::Started).as_deref().is_none_or(|scope| scope == turn)
                {
                    return self.confirm(turn);
                }
                if let Err(error) = active.early.push(turn.into(), value, bytes) {
                    active.uncertain = true;
                    return Err(error);
                }
                if started && matches!(active.phase, WritePhase::Committed(_))
                    && active.early.only_matching(|notice| *notice == Progress::Started).as_deref() == Some(turn)
                {
                    return self.confirm(turn);
                }
                Ok(vec![])
            }
        }
    }

    pub(crate) fn steer(&self, turn: &str) -> Result<(), Refusal> {
        let active = self.authorize_turn(turn)?;
        if !active.pending.is_empty() { return Err(Refusal::Busy); }
        Ok(())
    }

    pub(crate) fn interrupt(&self, turn: &str) -> Result<(), Refusal> {
        self.authorize_turn(turn).map(|_| ())
    }

    fn authorize_turn(&self, turn: &str) -> Result<&Attempt, Refusal> {
        let active = self.active.as_ref().ok_or(Refusal::Stale)?;
        if self.disconnected || active.uncertain { return Err(Refusal::Unknown); }
        if active.turn.as_deref() != Some(turn) { return Err(Refusal::Stale); }
        Ok(active)
    }

    /// A cancelled turn has not ended in time (ACP, C3a step 5d, D27): this conversation is unknown until the
    /// turn's own end comes. Codex's turns never come here.
    pub(crate) fn lost_after_cancel(&mut self, turn: &str) -> bool {
        let Some(active) = self.active.as_mut().filter(|active| active.turn.as_deref() == Some(turn)) else { return false; };
        active.uncertain = true;
        true
    }

    pub(crate) fn lost(&mut self) {
        self.disconnected = true;
        if self.active.is_some() {
            self.configuration.request_state = Some(SendState::Unknown);
        }
    }

    pub(crate) fn awaiting_acceptance(&self) -> bool {
        self.active.as_ref().is_some_and(|turn| turn.phase != WritePhase::Prepared && turn.turn.is_none())
    }

    pub(crate) fn active_turn_id(&self) -> Option<&str> {
        self.active.as_ref()?.turn.as_deref()
    }

    /// The send that is not over: what waits for its turn waits under this (C3f1 review F1A3-04).
    pub(crate) fn active_operation(&self) -> Option<Uuid> {
        self.active.as_ref().map(|active| active.operation)
    }

    /// The turn a send got, while it runs or after it ended; none while it is not named.
    pub(crate) fn turn_named(&self, operation: Uuid) -> Option<String> {
        match &self.active {
            Some(active) if active.operation == operation => active.turn.clone(),
            _ => self.finished.get(&operation).cloned(),
        }
    }

    /// A request is over: its key leaves the questions the turn waits for, whichever turn the end names (F1A3-08).
    pub(crate) fn release(&mut self, key: &str) {
        if let Some(active) = self.active.as_mut() {
            active.pending.remove(key);
        }
    }

    pub(crate) fn activity(&self) -> Activity {
        if self.disconnected { return Activity::Unknown; }
        let Some(active) = &self.active else { return Activity::Ready; };
        if active.uncertain { return Activity::Unknown; }
        if !active.pending.is_empty() { return Activity::AwaitingAnswer; }
        if active.turn.is_some() { Activity::Turning } else { Activity::Sending }
    }

    pub(crate) fn clear_subscription(&mut self) -> Result<(), Refusal> {
        if self.active.is_some() || self.disconnected { return Err(Refusal::Busy); }
        // Tombstones remain for this thread while the same child is alive.
        self.last_turn = None;
        Ok(())
    }

    fn find(&mut self, operation: Uuid) -> Result<&mut Attempt, Refusal> {
        self.active.as_mut().filter(|active| active.operation == operation).ok_or(Refusal::Stale)
    }

    fn confirm(&mut self, turn: &str) -> Result<Vec<Progress>, Refusal> {
        let active = self.active.as_mut().ok_or(Refusal::Stale)?;
        if let Some(expected) = &active.turn {
            if expected == turn { return Ok(vec![]); }
            active.uncertain = true;
            return Err(Refusal::Unknown);
        }
        active.turn = Some(turn.into());
        let items = active.early.confirmed(turn)?;
        active.uncertain = false;
        self.configuration.request_state = Some(SendState::Accepted);
        let mut emitted = Vec::with_capacity(items.len());
        for item in items {
            self.apply(&item)?;
            emitted.push(item);
            if self.active.is_none() { break; }
        }
        Ok(emitted)
    }

    fn apply(&mut self, notice: &Progress) -> Result<(), Refusal> {
        let active = self.active.as_mut().ok_or(Refusal::Stale)?;
        match notice {
            Progress::Question(key) => {
                if active.pending.len() >= 16 && !active.pending.contains(key) {
                    active.uncertain = true;
                    return Err(Refusal::Capacity);
                }
                active.pending.insert(key.clone());
            }
            Progress::Completed(status) => match status.as_str() {
                "completed" | "failed" | "interrupted" => self.finish(status.clone()),
                _ => {
                    active.uncertain = true;
                    return Err(Refusal::Unknown);
                }
            },
            Progress::Started | Progress::Delta(_) => {}
        }
        Ok(())
    }

    fn finish(&mut self, status: String) {
        if let Some(active) = self.active.take() {
            if let Some(turn) = active.turn {
                self.retired.insert(turn.clone());
                self.finished.insert(active.operation, turn.clone());
                self.last_turn = Some(FinishedTurn { turn_id: turn, status });
            }
        }
    }
}

pub(crate) struct EarlyNotices<T> {
    entries: VecDeque<(String, T)>,
    bytes: usize,
    invalid: bool,
}

impl<T> Default for EarlyNotices<T> {
    fn default() -> Self { Self { entries: VecDeque::new(), bytes: 0, invalid: false } }
}

impl<T> EarlyNotices<T> {
    pub(crate) fn push(&mut self, scope: String, notice: T, bytes: usize) -> Result<(), Refusal> {
        if self.invalid || !valid_id(&scope) || self.entries.len() >= MAX_EARLY_NOTICES
            || bytes.saturating_add(scope.len()) > MAX_EARLY_BYTES - self.bytes
        {
            self.invalid = true;
            return Err(Refusal::Capacity);
        }
        self.bytes += bytes + scope.len();
        self.entries.push_back((scope, notice));
        Ok(())
    }

    /// Whether one more entry of this scope and size would find no place (the list is not already unusable).
    pub(crate) fn is_full(&self, scope: &str, bytes: usize) -> bool {
        !self.invalid
            && (self.entries.len() >= MAX_EARLY_NOTICES || bytes.saturating_add(scope.len()) > MAX_EARLY_BYTES - self.bytes)
    }

    fn only_matching(&self, matches: impl Fn(&T) -> bool) -> Option<String> {
        let mut scopes = self.entries.iter().filter(|(_, notice)| matches(notice)).map(|(scope, _)| scope);
        let first = scopes.next()?;
        scopes.all(|scope| scope == first).then(|| first.clone())
    }

    pub(crate) fn confirmed(&mut self, scope: &str) -> Result<Vec<T>, Refusal> {
        if self.invalid { return Err(Refusal::Unknown); }
        self.bytes = 0;
        Ok(self.entries.drain(..).filter_map(|(key, notice)| (key == scope).then_some(notice)).collect())
    }
}

fn valid_id(value: &str) -> bool { !value.is_empty() && value.len() <= MAX_ID_BYTES }
