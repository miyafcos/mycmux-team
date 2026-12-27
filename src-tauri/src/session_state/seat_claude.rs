//! Claude Code and claude-codex: what each report changes.
//!
//! No single source is enough. Hooks can be lost or minutes late, the status file
//! can stay at an old value, and the record says nothing while a tool runs. So the
//! values are kept apart here, and `seat_claude_rules.rs` weighs them.

use crate::livebrief::record_failure::claude_reset_at;
use crate::livebrief::waiting_work::{WaitingWork, WAKEUP};
use super::seat::{SeatAskKind, SeatKind};
use super::seat_event::{CliProcess, SeatEvent, SeatHook, Waited};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};

/// Before anything that can happen.
pub(super) const LONG_AGO: i64 = i64::MIN / 4;
/// Text after which more of the same reply may follow, if no hook arrived in it.
pub(super) const CONTINUE_WAIT: i64 = 2_000;
/// The status `waiting` has turned into another one for this long: what was still
/// open has been answered.
pub(super) const LEFT_WAITING: i64 = 3_000;
/// A late permission notice about a request that was just answered.
const SAME_ASK: i64 = 10_000;
/// A `Monitor` with a deadline counts until this long after it.
const MONITOR_SLACK: i64 = 60_000;
/// Rows of a reply kept coming this long while the status file said `idle`.
const FILE_WRONG: i64 = 5_000;
/// Ids worth remembering for hooks that arrive late.
const RECENT: usize = 512;

/// In a notice's `<note>`: the subagent ended for now and will report again.
const OWN_WORK: &str = "background work of its own still running";
/// The result of `SendMessage` to a subagent that is running.
const QUEUED_TO: &str = "Message queued for delivery to ";
/// A scheduled start and a text the user queued, among the waiting task ids.
pub(super) const FIRE: &str = "fire";
const TEXT: &str = "text";
pub(super) const MAIN: &str = "main";

pub(super) fn since(at: Option<i64>) -> i64 {
    at.unwrap_or(LONG_AGO)
}

/// Kinds of work that are never cut off by time. Unknown kinds are treated like
/// commands left running.
pub(super) fn is_timeless(kind: &str) -> bool {
    matches!(kind, "subagent" | "workflow" | "teammate" | "cloud session")
}

/// Those whose end may never be written. A teammate and a cloud session go on
/// without this conversation.
pub(super) fn can_lose_its_end(kind: &str) -> bool {
    matches!(kind, "subagent" | "workflow")
}

/// The CLI ended in the middle of something.
pub(super) fn is_midway(kind: SeatKind) -> bool {
    matches!(
        kind,
        SeatKind::Working | SeatKind::NeedsAnswer | SeatKind::Background | SeatKind::Cut
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(super) enum Turn {
    #[default]
    None,
    Active,
    Ended,
    Error,
    Limit,
    Interrupted,
    /// The CLI went away in the middle of a reply or of its remaining work.
    Cut,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum CliStatus {
    Busy,
    Shell,
    Waiting,
    Idle,
    /// A value this app does not know. It says nothing.
    Other,
}

impl CliStatus {
    fn read(status: &str) -> Self {
        match status {
            "busy" => Self::Busy,
            "shell" => Self::Shell,
            "waiting" => Self::Waiting,
            "idle" => Self::Idle,
            _ => Self::Other,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Via {
    Hook,
    Record,
    Notification,
    Screen,
}

#[derive(Debug, Clone)]
pub(super) struct Ask {
    /// Stays the same when more becomes known about the question.
    pub id: String,
    /// `MAIN` or the id of the subagent that asked.
    pub side: String,
    pub kind: SeatAskKind,
    pub since: i64,
    /// The tool calls this approval is about. Empty when that is not known.
    pub tools: BTreeSet<String>,
    pub via: Via,
    pub name: Option<String>,
}

/// The number that stands for a `waiting` of the status file.
#[derive(Debug, Clone)]
pub(super) struct Wait {
    pub id: String,
    /// The calls that could be the one asking when the number was made.
    calls: BTreeSet<String>,
    /// A question has the number, or it is used up.
    taken: bool,
}

/// The values from before the reply, for a start that turns out not to be one.
#[derive(Debug, Clone, Default)]
pub(super) struct Before {
    pub turn: Turn,
    pub began: Option<i64>,
    pub waited: Waited,
    pub ended_at: Option<i64>,
    pub start_row: Option<String>,
    closed_row: Option<i64>,
    pub reported: Option<Vec<String>>,
    reported_ids: HashSet<String>,
    done: bool,
}

/// The newest entries of a list that would otherwise grow with the conversation.
#[derive(Debug, Clone)]
struct Recent<T>(VecDeque<T>);

impl<T> Default for Recent<T> {
    fn default() -> Self {
        Self(VecDeque::new())
    }
}

impl<T> Recent<T> {
    fn push(&mut self, value: T) {
        if self.0.len() == RECENT {
            self.0.pop_front();
        }
        self.0.push_back(value);
    }
}

#[derive(Debug, Clone)]
pub struct ClaudeFacts {
    pub(super) turn: Turn,
    /// When the newest reply was thought to begin. Kept even if it turns out not to
    /// be one: hooks from before it are still late.
    pub(super) started_at: Option<i64>,
    /// When the reply that `turn` is about began.
    pub(super) began: Option<i64>,
    pub(super) waited: Waited,
    pub(super) ended_at: Option<i64>,
    /// The `uuid` of the row that began the reply.
    pub(super) start_row: Option<String>,
    /// The `uuid` of the row being read.
    row_id: Option<String>,
    /// How many questions and approvals were opened in this reply.
    asked: u32,
    /// When the end of some work was last handed to the conversation.
    pub(super) heard_at: Option<i64>,
    /// When the closing row of the reply (`turn_duration`) arrived.
    pub(super) closed_row: Option<i64>,
    /// The start was confirmed by a row or by the status file, not by a hook alone.
    start_seen: bool,
    /// Enter followed by busy can also mean a local command such as /compact.
    input_only: bool,
    /// When a text that may be the last one of the reply arrived.
    pub(super) end_row: Option<i64>,
    message: Option<String>,
    /// Tool calls without a result yet, with their names.
    open_tools: HashMap<String, String>,
    /// Those of them that have started to run.
    started: HashSet<String>,
    results: Recent<String>,
    /// (side, `tool_key`) and the tool id.
    keys: Recent<((String, String), String)>,
    pub(super) asks: Vec<Ask>,
    /// `None` unless the status file says `waiting`, or said so when it was last readable.
    pub(super) wait: Option<Wait>,
    closed_at: HashMap<String, i64>,
    /// Work left running: id and kind, in the order it began.
    pub(super) work: Vec<(String, String)>,
    /// When work with a deadline stops counting.
    until: HashMap<String, i64>,
    /// What waits to be taken up by the conversation, and since when.
    pub(super) queue: HashMap<String, i64>,
    /// The part of `queue` whose work has ended.
    pub(super) over: HashSet<String>,
    /// Children that returned directly before their completion notice reached the record.
    pub(super) handed_back: HashSet<String>,
    taken_at: Option<i64>,
    /// A notice was taken from the queue and put back without a reply.
    pub(super) returned_at: Option<i64>,
    /// Work killed with nothing written after it yet: maybe the CLI is closing.
    lost: HashMap<String, String>,
    /// Work the conversation itself began, ended or not.
    mine: HashSet<String>,
    /// The state the CLI ended in.
    pub(super) gone: Option<SeatKind>,
    /// The kinds of work left, as the end of the reply reported them.
    pub(super) reported: Option<Vec<String>>,
    pub(super) reported_ids: HashSet<String>,
    pub(super) hook_at: i64,
    pub(super) own: Option<CliStatus>,
    pub(super) own_at: i64,
    pub(super) own_wait: Option<String>,
    pub(super) left_waiting: Option<i64>,
    /// The last status was `waiting`, also when the file is gone since.
    pub(super) was_waiting: bool,
    /// Since when it says so, whether or not the file could be read all the time.
    pub(super) waiting_since: i64,
    on_screen: Option<i64>,
    pub(super) last_row: i64,
    process_id: Option<String>,
    process_at: Option<i64>,
    /// A row or a hook has arrived, so there is a conversation.
    pub(super) opened: bool,
    now: i64,
    pub(super) running: bool,
    /// When a `Stop` without its list of work arrived.
    pub(super) stop_at: Option<i64>,
    pub(super) before: Before,
    /// The start of this reply was confirmed by a row, so the queue is moving.
    flowing: bool,
    pub(super) conversation: Option<String>,
    /// Subagents that ended for now, waiting for work of their own.
    pub(super) resting: HashSet<String>,
    /// The user closed the CLI.
    pub(super) leaving: bool,
    /// The record has been read from its beginning.
    pub(super) whole: bool,
    /// A new reply began in the live stream after the initial partial read.
    pub(super) following_replies: bool,
    /// How far the PC's clock is ahead of the times here (`seat_clock.rs`). Only
    /// `reset_at` and scheduled times are on the PC's clock.
    pub(super) wall_ahead: i64,
    pub(super) pending: Option<Vec<(u64, SeatEvent)>>,
    file_wrong: bool,
    idle_rows_at: Option<i64>,
    pub(super) reset_at: Option<i64>,
    /// How long after the reply stopped that was.
    pub(super) resets_in: Option<i64>,
    pub(super) usage_available: Option<bool>,
    pub(super) plans: WaitingWork,
    pub(super) seen_at: Option<i64>,
    pub(super) done: bool,
    pub(super) child: bool,
    pub(super) child_tabs: u32,
    /// The conversation had stopped without taking a notice up, and no row of a
    /// new reply has come yet. A choice of accounts may be on the screen.
    pub(super) was_stuck: bool,
}

impl Default for ClaudeFacts {
    fn default() -> Self {
        Self {
            turn: Turn::None,
            started_at: None,
            began: None,
            waited: Waited::default(),
            ended_at: None,
            start_row: None,
            row_id: None,
            asked: 0,
            heard_at: None,
            closed_row: None,
            start_seen: true,
            input_only: false,
            end_row: None,
            message: None,
            open_tools: HashMap::new(),
            started: HashSet::new(),
            results: Recent::default(),
            keys: Recent::default(),
            asks: Vec::new(),
            wait: None,
            closed_at: HashMap::new(),
            work: Vec::new(),
            until: HashMap::new(),
            queue: HashMap::new(),
            over: HashSet::new(),
            handed_back: HashSet::new(),
            taken_at: None,
            returned_at: None,
            lost: HashMap::new(),
            mine: HashSet::new(),
            gone: None,
            reported: None,
            reported_ids: HashSet::new(),
            hook_at: LONG_AGO,
            own: None,
            own_at: LONG_AGO,
            own_wait: None,
            left_waiting: None,
            was_waiting: false,
            waiting_since: LONG_AGO,
            on_screen: None,
            last_row: LONG_AGO,
            process_id: None,
            process_at: None,
            opened: false,
            now: LONG_AGO,
            running: true,
            stop_at: None,
            before: Before::default(),
            flowing: false,
            conversation: None,
            resting: HashSet::new(),
            leaving: false,
            whole: true,
            following_replies: false,
            wall_ahead: 0,
            pending: None,
            file_wrong: false,
            idle_rows_at: None,
            reset_at: None,
            resets_in: None,
            usage_available: None,
            plans: WaitingWork::default(),
            seen_at: None,
            done: false,
            child: false,
            child_tabs: 0,
            was_stuck: false,
        }
    }
}

impl ClaudeFacts {
    pub(super) fn apply(&mut self, t: i64, event: SeatEvent) {
        if let SeatEvent::Conversation(id) = event {
            return self.set_conversation(id);
        }
        if self.is_stale(t) {
            self.undo_start();
        }
        self.settle_asks(t);
        self.now = t;
        match event {
            SeatEvent::Record(row) => {
                self.opened = true;
                self.start_seen = true;
                // A row after killed work: the CLI is not closing.
                if !self.lost.is_empty()
                    && row["type"] != "queue-operation"
                    && !row["message"].to_string().contains("session ended")
                {
                    self.lost.clear();
                }
                self.row_id = row["uuid"].as_str().map(str::to_string);
                self.plans.feed_at(&row, t + self.wall_ahead);
                self.record(&row, t);
                self.row_id = None;
            }
            SeatEvent::Hook(hook) => {
                self.opened = true;
                self.hook(hook, t);
            }
            SeatEvent::StatusFile { status, waiting_for, process } => {
                self.status_file(&status, waiting_for, process, t);
            }
            SeatEvent::Process { process, last_seen } => self.set_process(process, last_seen, t),
            SeatEvent::Screen { approval } => self.screen(approval.then_some(SeatAskKind::Approval), t),
            SeatEvent::ScreenInput => self.screen(Some(SeatAskKind::Input), t),
            SeatEvent::Opened => self.seen_at = Some(t),
            SeatEvent::Done(done) => self.done = done,
            SeatEvent::AskedByAnother(child) => self.child = child,
            SeatEvent::RunningChildTabs(count) => self.child_tabs = count,
            SeatEvent::ResumeAt(at) => self.plans.set_due(WAKEUP.into(), at, t + self.wall_ahead, true),
            SeatEvent::OnceAt(at) => self.plans.set_due("/once".into(), at, t + self.wall_ahead, false),
            SeatEvent::UsageAccountChanged { switched } => self.usage_available = switched.then_some(false),
            SeatEvent::UsageDecreased if self.goes_on_by_itself() => {}
            SeatEvent::UsageAvailable | SeatEvent::UsageDecreased => self.usage_available = Some(true),
            SeatEvent::Child { .. } | SeatEvent::ChildAnswered { .. } | SeatEvent::Conversation(_) => {}
        }
        self.follow_wait();
        self.waited.follow(t, self.waits_since());
    }

    /// Since when the reply waits for the user, if it does.
    fn waits_since(&self) -> Option<i64> {
        let asked = self.asks.iter().map(|ask| ask.since).min().or(self.wait.as_ref().map(|_| self.waiting_since));
        asked.filter(|_| self.turn == Turn::Active).map(|at| at.max(since(self.began)))
    }

    pub(super) fn keep_process(&mut self, before: &Self) {
        self.process_id = before.process_id.clone();
        self.process_at = before.process_at;
        self.running = before.running;
    }

    /// While the status file says `waiting`, one number stands for it: that of the
    /// question known then, or else a new one that the question takes when it comes.
    fn follow_wait(&mut self) {
        // A matching call can start before we learn that the file is unreadable.
        if self.asks.is_empty() && self.wait.as_ref().is_some_and(|wait| wait.taken) {
            self.went_on();
        }
        if !self.was_waiting {
            self.wait = None;
        } else if let Some(first) = self.asks.iter().min_by_key(|ask| ask.since) {
            self.wait = Some(Wait { id: first.id.clone(), calls: BTreeSet::new(), taken: true });
        } else if self.wait.is_none() && self.waits_unasked() {
            let calls = self.askable();
            let id = self.new_number(calls.first().filter(|_| calls.len() == 1));
            self.wait = Some(Wait { id, calls, taken: false });
        }
    }

    /// The calls a prompt can be about, as far as the record tells. A subagent's
    /// call stays open while it runs and asks nothing itself.
    fn askable(&self) -> BTreeSet<String> {
        let mut calls = self.waiting_tools(None);
        calls.retain(|id| !matches!(self.open_tools[id].as_str(), "Agent" | "Task"));
        calls
    }

    /// The call's id, or else the reply and how many questions it has had.
    fn new_number(&mut self, call: Option<&String>) -> String {
        self.asked += 1;
        match call {
            Some(call) => call.clone(),
            None => format!("{}/{}", self.start_row.as_deref().unwrap_or_default(), self.asked),
        }
    }

    /// `/clear`, `--resume` or another start: nothing open or left over goes along.
    fn set_conversation(&mut self, id: String) {
        if self.conversation.as_ref() == Some(&id) {
            return;
        }
        if self.conversation.is_some() {
            *self = Self {
                process_id: self.process_id.take(),
                process_at: self.process_at,
                running: self.running,
                wall_ahead: self.wall_ahead,
                ..Self::default()
            };
        }
        self.conversation = Some(id);
        self.opened = true;
    }

    /// A late hook or a local command did not start a reply.
    fn undo_start(&mut self) {
        self.input_only = false;
        let before = self.before.clone();
        self.turn = before.turn;
        self.began = before.began;
        self.waited = before.waited;
        self.ended_at = before.ended_at;
        self.start_row = before.start_row;
        self.closed_row = before.closed_row;
        self.reported = before.reported;
        self.reported_ids = before.reported_ids;
        self.done = before.done;
        self.start_seen = true;
    }

    /// Removes what counts as answered. Hiding it would let it come back later.
    fn settle_asks(&mut self, t: i64) {
        let before = match self.left_waiting {
            Some(left) if t - left >= LEFT_WAITING => left,
            _ if self.is_idle(t) => self.own_at,
            _ => return,
        };
        self.close_asks(before, |ask| ask.since < before);
    }

    fn close_asks(&mut self, t: i64, answered: impl Fn(&Ask) -> bool) {
        let closed_at = &mut self.closed_at;
        self.asks.retain(|ask| {
            let keep = !answered(ask);
            if !keep {
                closed_at.insert(ask.side.clone(), t);
            }
            keep
        });
    }

    fn close_side(&mut self, t: i64, side: &str) {
        self.close_asks(t, |ask| ask.side == side);
    }

    /// An approval of several calls closes with the last of them.
    fn close_tool(&mut self, t: i64, tool: &str) {
        if let Some(wait) = self.wait.as_mut().filter(|wait| wait.calls.contains(tool)) {
            wait.taken = true;
        }
        for ask in &mut self.asks {
            if ask.tools.len() > 1 {
                ask.tools.remove(tool);
            }
        }
        self.close_asks(t, |ask| ask.tools.len() == 1 && ask.tools.contains(tool));
    }

    fn open_ask(
        &mut self,
        t: i64,
        side: &str,
        kind: SeatAskKind,
        tools: BTreeSet<String>,
        via: Via,
        name: Option<String>,
    ) {
        for ask in self.asks.iter_mut().filter(|ask| ask.side == side) {
            let common: BTreeSet<String> = ask.tools.intersection(&tools).cloned().collect();
            if !common.is_empty() {
                ask.tools = common;
                return;
            }
            if tools.is_empty() || ask.tools.is_empty() {
                if ask.tools.is_empty() {
                    ask.tools = tools;
                }
                return;
            }
        }
        let id = match self.wait.as_mut().filter(|wait| !wait.taken) {
            Some(wait) => {
                wait.taken = true;
                wait.id.clone()
            }
            None => {
                // With several calls open the record does not say which one asks,
                // and the number must come out the same without hooks.
                let told = tools.len() == 1
                    && (kind == SeatAskKind::Input || side != MAIN || self.askable().len() < 2);
                self.new_number(tools.first().filter(|_| told))
            }
        };
        self.asks.push(Ask { id, side: side.to_string(), kind, since: t, tools, via, name });
    }

    /// The record shows it even while the status file cannot be read.
    fn went_on(&mut self) {
        if self.own == Some(CliStatus::Other) {
            self.was_waiting = false;
        }
    }

    /// A row of the reply or the result of a tool arrived in the record.
    fn row(&mut self, t: i64) {
        self.input_only = false;
        self.last_row = t;
        self.was_stuck = false;
        if self.own == Some(CliStatus::Idle) && t > self.own_at {
            let first = *self.idle_rows_at.get_or_insert(t);
            if t - first >= FILE_WRONG {
                self.file_wrong = true;
                self.own = None;
            }
        }
    }

    pub(super) fn starts_by_hook_alone(&self) -> bool {
        self.turn == Turn::Active && !self.start_seen
    }

    fn begin(&mut self, t: i64, seen: bool) {
        self.input_only = false;
        if self.turn != Turn::Active {
            self.before = Before {
                turn: self.turn,
                began: self.began,
                waited: std::mem::take(&mut self.waited),
                ended_at: self.ended_at,
                start_row: self.start_row.take(),
                closed_row: self.closed_row,
                reported: self.reported.take(),
                reported_ids: std::mem::take(&mut self.reported_ids),
                done: self.done,
            };
            self.started_at = Some(t);
            self.began = Some(t);
            self.asked = 0;
            self.stop_at = None;
            self.start_seen = seen;
            self.flowing = false;
            self.done = false;
            self.leaving = false;
        }
        self.start_seen |= seen;
        self.turn = Turn::Active;
        self.end_row = None;
        self.closed_row = None;
        if self.start_row.is_none() {
            self.start_row = self.row_id.clone();
        }
        if seen && !self.flowing {
            // The queue is moving. A notice that arrives during the reply is kept:
            // the reply can end without taking it up.
            self.was_stuck = self.stuck(t).is_some();
            self.flowing = true;
            self.handed_back.clear();
            self.drop_over();
            self.queue.clear();
            self.over.clear();
            self.taken_at = None;
            self.returned_at = None;
        }
    }

    /// Work whose end was queued stops counting. The row that hands it over is
    /// sometimes never written.
    fn drop_over(&mut self) {
        let over = &self.over;
        self.work.retain(|(id, _)| !over.contains(id));
        self.until.retain(|id, _| !over.contains(id));
    }

    /// A tool result or a request after an error row: the reply goes on.
    fn go_on(&mut self, t: i64) {
        if matches!(self.turn, Turn::Error | Turn::Limit) {
            let (started, waited) = (self.started_at, self.waited);
            self.begin(t, true);
            self.started_at = started;
            self.began = started;
            self.waited = waited;
            self.start_row = self.before.start_row.clone();
        }
    }

    fn end(&mut self, t: i64, how: Turn) {
        if matches!(self.turn, Turn::Active | Turn::None) || how != Turn::Ended {
            self.ended_at = Some(t);
        }
        if how != Turn::Ended || !matches!(self.turn, Turn::Error | Turn::Limit | Turn::Interrupted) {
            self.turn = how;
        }
        self.end_row = None;
        self.open_tools.clear();
        self.close_side(t, MAIN);
    }

    /// A reply that went quiet without its `Stop` or its closing row is over once
    /// the next one begins.
    fn end_quiet(&mut self, t: i64) {
        if self.turn == Turn::Active && (self.end_row.is_some() || self.turn_now(t) == Turn::Ended) {
            self.end(self.end_row.unwrap_or(self.own_at), Turn::Ended);
        }
    }

    /// The state the CLI ended in. Work killed on the way out was still running, and
    /// a notice that was never taken up means the conversation was not finished.
    fn state_at_exit(&self, t: i64) -> SeatKind {
        if self.leaving {
            return SeatKind::Ended;
        }
        let kind = self.kind_at_exit(t);
        let lost_work = self.lost.values().any(|kind| is_timeless(kind))
            || !self.lost.is_empty() && !self.is_over_an_hour(t, self.ended_at);
        if !self.queue.is_empty() || kind == SeatKind::Ended && (lost_work || self.resumes_soon(t)) {
            return SeatKind::Background;
        }
        kind
    }

    /// The CLI started again: replies, questions and work of the earlier one are
    /// gone. Known by the process, by the row it writes on `--resume`, or by the
    /// notice that work ended with the session. Not by `SessionStart`, which also
    /// comes with compaction in the middle of a reply.
    fn restart(&mut self, state: SeatKind) {
        self.running = true;
        self.gone = None;
        if is_midway(state) {
            if self.turn != Turn::Ended {
                self.ended_at = Some(self.last_row.max(since(self.started_at)));
            }
            self.turn = Turn::Cut;
        } else if self.turn == Turn::Active {
            self.turn = Turn::Ended;
            self.ended_at = Some(self.end_row.unwrap_or(self.last_row));
        }
        self.end_row = None;
        self.start_seen = true;
        self.left_waiting = None;
        self.stop_at = None;
        self.leaving = false;
        self.file_wrong = false;
        self.idle_rows_at = None;
        self.plans.restart();
        self.asks.clear();
        self.wait = None;
        self.work.clear();
        self.until.clear();
        self.open_tools.clear();
        self.started.clear();
        self.keys = Recent::default();
        self.reported_ids.clear();
        self.queue.clear();
        self.over.clear();
        self.handed_back.clear();
        self.lost.clear();
        self.resting.clear();
        self.taken_at = None;
        self.returned_at = None;
        self.reported = Some(Vec::new());
    }

    /// Still known after the watcher has reported the exit.
    pub(super) fn last_process(&self) -> CliProcess {
        CliProcess { id: self.process_id.clone().unwrap_or_default(), started_at: self.process_at.unwrap_or(0) }
    }

    fn set_process(&mut self, process: Option<CliProcess>, last_seen: Option<i64>, t: i64) {
        let Some(CliProcess { id, started_at }) = process else {
            if self.running {
                self.gone = Some(self.state_at_exit(t));
            }
            self.running = false;
            self.own = None;
            self.was_waiting = false;
            return;
        };
        let restarted = self.process_id.as_ref().is_some_and(|known| *known != id);
        // A reply that began after this process started is its own.
        if restarted && since(self.started_at) < started_at {
            // A status the new process already wrote is not about the earlier reply.
            let new = if self.own_at >= started_at {
                (self.own.take(), self.own_at, self.own_wait.take())
            } else {
                (None, LONG_AGO, None)
            };
            // It can ask, such as whether to trust the folder, before anyone finds its process.
            let (asked, before) = self.asks.drain(..).partition(|ask| ask.via == Via::Screen && ask.since >= started_at);
            self.asks = before;
            let state = self.gone.unwrap_or_else(|| self.state_at_exit(last_seen.unwrap_or(t)));
            self.restart(state);
            self.asks = asked;
            (self.own, self.own_at, self.own_wait) = new;
            self.was_waiting = self.own == Some(CliStatus::Waiting);
        } else if restarted {
            self.plans.drop_wakeups_before(started_at + self.wall_ahead);
        }
        self.process_id = Some(id);
        self.process_at = Some(started_at);
        self.running = true;
        self.gone = None;
        // The hooks of the earlier process had kept this one's prompt from being taken up.
        if let Some(at) = self.on_screen.filter(|at| restarted && *at >= started_at) {
            self.screen(Some(SeatAskKind::Approval), at);
        }
    }

    /// What the terminal asks as far as only its screen told. The hooks of a CLI that
    /// ended or was `replaced` say nothing about the prompts of the next one.
    pub(super) fn prompt_on_screen(&self, replaced: bool) -> Option<(i64, SeatAskKind)> {
        let asked = self.asks.iter().find(|ask| ask.via == Via::Screen).map(|ask| (ask.since, ask.kind));
        let shown = self.on_screen.filter(|_| replaced || !self.running);
        asked.or(shown.map(|at| (at, SeatAskKind::Approval)))
    }

    /// No hook has come from the running CLI yet.
    fn no_hook(&self) -> bool {
        self.hook_at == LONG_AGO || self.process_at.is_some_and(|start| self.hook_at < start)
    }

    /// Without the status file a hook tells of an approval, but nothing tells of its answer
    /// before the tool is done.
    pub(super) fn relies_on_screen(&self) -> bool {
        let asks = || self.asks.iter().any(|ask| ask.kind == SeatAskKind::Approval);
        self.asks.iter().any(|ask| ask.via == Via::Screen) || !self.has_status() && (self.no_hook() || asks())
    }

    /// Before applying a change to busy, the previous status distinguishes a new
    /// submission from an approval answer. The actual prompt row may arrive much later.
    pub(super) fn busy_after_input(&mut self, entered: i64) {
        if !matches!(self.own, Some(CliStatus::Idle | CliStatus::Shell))
            || entered < self.own_at || entered <= since(self.started_at).max(since(self.ended_at))
        {
            return;
        }
        self.end_quiet(entered);
        if !matches!(self.turn, Turn::Active | Turn::None) {
            // Keep queued work until a row actually takes it up.
            self.begin(entered, false);
            self.input_only = true;
        }
    }

    fn status_file(&mut self, status: &str, waiting_for: Option<String>, process: Option<CliProcess>, t: i64) {
        if let Some(process) = process {
            if self.process_id.as_ref() != Some(&process.id)
                && (self.process_id.is_none() || process.started_at > since(self.process_at))
            {
                self.set_process(Some(process), None, t);
            }
        }
        if self.file_wrong {
            return;
        }
        let before = self.own;
        let own = CliStatus::read(status);
        if self.input_only && self.turn == Turn::Active && matches!(own, CliStatus::Shell | CliStatus::Idle) {
            self.undo_start();
        }
        if before != Some(own) {
            self.idle_rows_at = None;
        }
        self.own = Some(own);
        self.own_at = t;
        if !self.was_waiting || !status.is_empty() {
            self.own_wait = waiting_for;
        }
        if matches!(own, CliStatus::Busy | CliStatus::Shell) {
            self.start_seen = true;
        }
        if own == CliStatus::Waiting {
            if !self.was_waiting || before != Some(CliStatus::Other) {
                self.waiting_since = t;
            }
            self.left_waiting = None;
            self.was_waiting = true;
        } else if self.was_waiting && !status.is_empty() {
            self.was_waiting = false;
            self.left_waiting = Some(t);
            if self.asks.len() == 1 {
                self.asks.clear();
            }
        }
    }

    /// The text of a conversation can look like a prompt, so the screen opens one
    /// only where neither hooks nor the status file work.
    fn screen(&mut self, prompt: Option<SeatAskKind>, t: i64) {
        // A missing screen question cannot answer one known from the record.
        if let [ask] = self.asks.as_slice() {
            let replaced = match ask.kind {
                SeatAskKind::Input => prompt != Some(SeatAskKind::Input) && ask.tools.is_empty(),
                SeatAskKind::Approval => prompt == Some(SeatAskKind::Input),
            };
            if ask.via == Via::Screen && replaced {
                self.asks.clear();
            }
        }
        if let Some(kind) = prompt {
            self.on_screen = (kind == SeatAskKind::Approval).then_some(t);
            if self.no_hook() && !self.has_status() {
                let tools = self.waiting_tools((kind == SeatAskKind::Input).then_some("AskUserQuestion"));
                self.open_ask(t, MAIN, kind, tools, Via::Screen, None);
            }
        } else {
            if let Some(shown) = self.on_screen.take() {
                if self.asks.len() == 1
                    && self.asks[0].kind == SeatAskKind::Approval
                    && self.asks[0].since <= shown + 1_000
                {
                    self.asks.clear();
                }
            }
            self.asks.retain(|ask| ask.via != Via::Screen || ask.kind != SeatAskKind::Approval);
        }
    }

    fn start_work(&mut self, id: &str, kind: &str) {
        self.handed_back.remove(id);
        match self.work.iter_mut().find(|(known, _)| known == id) {
            Some(entry) => entry.1 = kind.to_string(),
            None => self.work.push((id.to_string(), kind.to_string())),
        }
        self.mine.insert(id.to_string());
    }

    fn kind_of_work(&self, id: &str) -> Option<&str> {
        self.work.iter().find(|(known, _)| known == id).map(|(_, kind)| kind.as_str())
    }

    /// `told`: the notice is in the conversation's own record. Then it counts even
    /// for an id that was never seen, such as a subagent that was told to go on.
    /// `rests`: it ended for now, waiting for work of its own.
    fn finish_work(&mut self, id: &str, told: bool, rests: bool) {
        self.until.remove(id);
        self.queue.remove(id);
        self.over.remove(id);
        self.handed_back.remove(id);
        self.close_side(self.now, id);
        self.resting.remove(id);
        let at = self.work.iter().position(|(known, _)| known == id);
        let known = at.map(|at| self.work.remove(at).1);
        if rests && (told || self.mine.contains(id)) {
            self.resting.insert(id.to_string());
            return;
        }
        let Some(reported) = &self.reported else {
            return;
        };
        let was_reported = match &known {
            Some(_) => self.reported_ids.contains(id),
            None => told && reported.iter().filter(|kind| is_timeless(kind)).count() > self.named_agents(self.now).len(),
        };
        if !was_reported {
            return;
        }
        let timeless = known.as_deref().is_none_or(is_timeless);
        let at = known
            .as_ref()
            .and_then(|known| reported.iter().position(|kind| kind == known))
            .or_else(|| reported.iter().position(|kind| is_timeless(kind) == timeless));
        if let (Some(at), Some(reported)) = (at, self.reported.as_mut()) {
            reported.remove(at);
        }
    }

    /// The task notifications in a text. `queued`: not handed to the conversation yet.
    /// `told`: written in the conversation's own record. Queue rows also carry those
    /// of work a subagent began itself.
    fn notices(&mut self, text: &str, t: i64, queued: bool, told: bool) {
        if !queued && text.contains("<task-id>") {
            self.heard_at = Some(t);
        }
        for part in text.split("<task-id>").skip(1) {
            let Some((id, rest)) = part.split_once("</task-id>") else {
                continue;
            };
            let rests = between(rest, "<note>", "</note>").contains(OWN_WORK);
            let state = between(rest, "<status>", "</status>");
            let ended = matches!(state, "completed" | "failed");
            // The notice of a `Monitor` that ran out of time has no status.
            let timed_out = self.kind_of_work(id) == Some("monitor")
                && self.until.get(id).is_some_and(|until| t >= until - MONITOR_SLACK - 5_000);
            let running = self.kind_of_work(id).map(str::to_string);
            if let (true, "killed", Some(kind)) = (queued, state, running) {
                // It may never be handed over, so it stops counting right away.
                self.lost.insert(id.to_string(), kind);
                self.finish_work(id, false, false);
            } else if queued {
                if self.mine.contains(id) && state != "stopped" {
                    let taken = self.taken_at.unwrap_or(LONG_AGO);
                    if ended && self.queue.get(id).is_some_and(|waits| taken >= *waits) {
                        self.returned_at = Some(t);
                    }
                    self.queue.entry(id.to_string()).or_insert(t);
                    if ended || timed_out {
                        self.over.insert(id.to_string());
                    }
                }
            } else if ended || matches!(state, "killed" | "stopped") || timed_out {
                self.finish_work(id, told, rests);
            } else {
                self.queue.remove(id);
            }
        }
    }

    /// Work that still counts.
    pub(super) fn alive(&self, now: i64) -> impl Iterator<Item = &(String, String)> {
        let too_old = self.is_too_old(now);
        self.work.iter().filter(move |(id, kind)| {
            self.until.get(id).is_none_or(|until| now < *until) && !(too_old && can_lose_its_end(kind))
        })
    }

    /// Subagents and workflows left whose ids are known, the resting ones included.
    pub(super) fn named_agents(&self, now: i64) -> HashSet<&str> {
        self.alive(now)
            .filter(|(_, kind)| is_timeless(kind))
            .map(|(id, _)| id.as_str())
            .chain(self.resting.iter().map(String::as_str))
            .collect()
    }

    fn report_work(&mut self, kinds: Vec<String>) {
        self.reported = Some(kinds);
        self.reported_ids = self.alive(self.now).map(|(id, _)| id.clone()).collect();
    }

    fn hook(&mut self, hook: SeatHook, t: i64) {
        let event = hook.event.as_str();
        let side = hook.agent_id.as_deref().filter(|id| !id.is_empty()).unwrap_or(MAIN).to_string();
        let main = side == MAIN;
        let fired = hook.fired_at.unwrap_or(t);
        // Hooks of the reply before, delivered late.
        if event == "Stop" && self.start_seen && self.turn != Turn::None && fired < since(self.started_at) {
            return;
        }
        let over = !matches!(self.turn, Turn::None | Turn::Active) && fired < since(self.ended_at);
        if main && over && matches!(event, "UserPromptSubmit" | "PreToolUse") {
            return;
        }
        self.hook_at = t;
        match event {
            "UserPromptSubmit" => {
                self.end_quiet(fired);
                self.begin(fired, false);
                self.close_asks(t, |ask| ask.side == MAIN && ask.since <= fired);
            }
            "PreToolUse" => self.before_tool(&hook, side, fired),
            "PermissionRequest" => {
                let tools = self.tools_of(&side, &hook);
                let settled = tools.iter().any(|tool| self.results.0.contains(tool) || self.started.contains(tool));
                if settled || main && self.turn != Turn::Active && fired < since(self.ended_at) {
                    return;
                }
                // A question asks for permission too, a moment after its own hook.
                let question = hook.tool_name.as_deref() == Some("AskUserQuestion");
                let kind = if question { SeatAskKind::Input } else { SeatAskKind::Approval };
                self.open_ask(fired, &side, kind, tools, Via::Hook, hook.tool_name);
            }
            "Notification" => {
                let tools = match hook.notification_type.as_deref() {
                    Some("permission_prompt") => {
                        if fired - self.closed_at.get(&side).copied().unwrap_or(LONG_AGO) < SAME_ASK {
                            return;
                        }
                        self.tools_of(&side, &hook)
                    }
                    // Asked by a tool of an MCP server that is already running.
                    Some("elicitation_dialog" | "elicitation_url_dialog") if main => self
                        .open_tools
                        .iter()
                        .filter(|(_, name)| name.starts_with("mcp__"))
                        .map(|(id, _)| id.clone())
                        .collect(),
                    Some("elicitation_dialog" | "elicitation_url_dialog") => BTreeSet::new(),
                    _ => return,
                };
                self.open_ask(t, &side, SeatAskKind::Approval, tools, Via::Notification, None);
            }
            // Also comes with `/clear`, so it only tells that the user closed the CLI.
            "SessionEnd" => {
                self.leaving = hook.reason.as_deref() == Some("prompt_input_exit");
                // The watcher may have seen the process disappear before its last hook arrived.
                if self.leaving && !self.running {
                    self.gone = Some(SeatKind::Ended);
                }
            }
            "Stop" => {
                match hook.background_tasks {
                    Some(kinds) => {
                        // The numbers of a closing row are newer than a list that came late.
                        if fired > since(self.closed_row) {
                            self.report_work(kinds);
                        }
                        self.end(fired, Turn::Ended);
                    }
                    None if self.whole || self.alive(t).next().is_some() => self.end(fired, Turn::Ended),
                    None => {
                        // Work may be missing from the count: wait for the closing row.
                        self.begin(t, true);
                        self.end_row = Some(t);
                        self.stop_at = Some(t);
                    }
                }
                if let Some(runs) = hook.cron_runs {
                    self.plans.list_crons(runs, fired + self.wall_ahead);
                } else if let Some(at) = hook.resume_at {
                    let runs = at.into_iter().map(|due| (String::new(), due)).collect();
                    self.plans.list_crons(runs, fired + self.wall_ahead);
                }
            }
            _ => {}
        }
    }

    fn before_tool(&mut self, hook: &SeatHook, side: String, fired: i64) {
        let tool = hook.tool_use_id.clone().unwrap_or_default();
        if hook.tool_name.as_deref() == Some("AskUserQuestion") {
            if !self.results.0.contains(&tool) {
                self.begin(fired, true);
                self.open_ask(fired, &side, SeatAskKind::Input, BTreeSet::from([tool]), Via::Hook, None);
            }
            return;
        }
        if let Some(key) = hook.tool_key.clone().filter(|key| !key.is_empty()) {
            self.keys.push(((side.clone(), key), tool.clone()));
        }
        if side != MAIN {
            // Its next tool began, so what it asked before has been answered.
            self.asks.retain(|ask| ask.side != side || fired <= ask.since + 3_000);
            return;
        }
        if self.results.0.contains(&tool) {
            return;
        }
        if self.turn != Turn::Active {
            self.begin(fired, false);
        }
        if fired >= since(self.end_row) {
            self.end_row = None;
        }
    }

    /// The tool calls a permission request is about: the one with the same key, or
    /// else those of the conversation that have neither started nor ended.
    fn tools_of(&self, side: &str, hook: &SeatHook) -> BTreeSet<String> {
        if let Some(key) = hook.tool_key.as_deref() {
            let known = self.keys.0.iter().rev().find(|((known, named), _)| known == side && named == key);
            if let Some((_, tool)) = known {
                return BTreeSet::from([tool.clone()]);
            }
        }
        if side == MAIN {
            self.waiting_tools(hook.tool_name.as_deref())
        } else {
            BTreeSet::new()
        }
    }

    fn waiting_tools(&self, name: Option<&str>) -> BTreeSet<String> {
        self.open_tools
            .iter()
            .filter(|(id, known)| !self.started.contains(*id) && name.is_none_or(|name| name == known.as_str()))
            .map(|(id, _)| id.clone())
            .collect()
    }

    fn record(&mut self, row: &Value, t: i64) {
        match row["type"].as_str().unwrap_or_default() {
            "assistant" => self.assistant_row(row, t),
            "user" => self.user_row(row, t),
            "system" => self.system_row(row, t),
            "queue-operation" => self.queue_row(row, t),
            "attachment" => self.attachment_row(&row["attachment"], t),
            "api-request" => {
                if row["querySource"].as_str().is_some_and(|source| source.starts_with("repl_main_thread")) {
                    self.went_on();
                    self.go_on(t);
                    self.begin(t, true);
                }
            }
            "call-started" => {
                if let Some(tool) = row["toolUseId"].as_str() {
                    self.started.insert(tool.to_string());
                    self.close_tool(t, tool);
                }
            }
            _ => {}
        }
    }

    fn assistant_row(&mut self, row: &Value, t: i64) {
        self.went_on();
        let message = &row["message"];
        let stop = message["stop_reason"].as_str().unwrap_or_default();
        if row["isApiErrorMessage"] == true {
            self.row(t);
            // With `tool_use` it is a broken connection or a failed check, and the
            // reply goes on.
            if stop != "tool_use" {
                // A 429 without `apiError` means a busy server.
                let limited = row["apiError"] == "usage_limit_reached";
                self.end(t, if limited { Turn::Limit } else { Turn::Error });
                self.reset_at = claude_reset_at(row).filter(|_| limited);
                self.resets_in = self.reset_at.map(|at| at - self.wall_ahead - t);
                self.usage_available = None;
            }
            return;
        }
        let texts = texts(&message["content"]);
        if message["model"] == "<synthetic>" && texts == ["No response requested."] {
            // Written on `--resume` to close a reply that was cut off.
            let state = if self.turn == Turn::Active { SeatKind::Working } else { SeatKind::Ended };
            return self.restart(state);
        }
        let id = message["id"].as_str().map(str::to_string);
        if id != self.message {
            self.message = id;
            // The next message is there, so every tool of the one before is done. The
            // hook of a request can come before its row: that one stays.
            let last = self.last_row;
            self.close_asks(t, |ask| ask.side == MAIN && ask.since <= last);
        }
        self.row(t);
        let mut has_tools = false;
        for tool in parts(&message["content"], "tool_use") {
            let (Some(id), name) = (tool["id"].as_str(), tool["name"].as_str().unwrap_or_default()) else {
                continue;
            };
            has_tools = true;
            self.open_tools.insert(id.to_string(), name.to_string());
            if name == "AskUserQuestion" {
                self.begin(t, true);
                self.open_ask(t, MAIN, SeatAskKind::Input, BTreeSet::from([id.to_string()]), Via::Record, None);
            }
        }
        for at in 0..self.asks.len() {
            let ask = &self.asks[at];
            if ask.side == MAIN && ask.kind == SeatAskKind::Approval && ask.tools.is_empty() {
                self.asks[at].tools = self.waiting_tools(ask.name.as_deref());
            }
        }
        if stop == "end_turn" {
            // Rows of thinking carry `end_turn` too. Only text can end the reply.
            let more = matches!(self.turn, Turn::Active | Turn::None) || t > since(self.ended_at) + CONTINUE_WAIT;
            if !texts.is_empty() && more {
                self.begin(t, true);
                self.end_row = Some(t);
            }
        } else if has_tools || t > since(self.ended_at) {
            self.begin(t, true);
        }
    }

    fn user_row(&mut self, row: &Value, t: i64) {
        let content = &row["message"]["content"];
        let results: Vec<&Value> = parts(content, "tool_result").collect();
        if !results.is_empty() {
            // For known calls only their own result or start answers the prompt.
            if self.wait.as_ref().is_none_or(|wait| wait.calls.is_empty()) {
                self.went_on();
            }
            self.row(t);
            self.go_on(t);
        }
        for result in results {
            let Some(tool) = result["tool_use_id"].as_str() else {
                continue;
            };
            let name = self.open_tools.remove(tool).unwrap_or_default();
            self.started.remove(tool);
            self.results.push(tool.to_string());
            self.close_tool(t, tool);
            self.tool_result(&name, &row["toolUseResult"], t);
        }
        let text = texts(content).concat();
        if text.is_empty() || row["isCompactSummary"] == true {
            return;
        }
        if text.contains("<command-name>/exit<") || text.contains("<command-name>/quit<") {
            self.leaving = true;
            return;
        }
        if text.starts_with("[Request interrupted") {
            self.went_on();
            self.end(t, Turn::Interrupted);
            self.asks.clear();
            return;
        }
        if text.contains("<task-notification>") {
            if text.contains("<status>stopped") && text.contains("session ended") {
                // Work of the earlier CLI is gone, so this one started again.
                let state = self.state_at_exit(t);
                return self.restart(state);
            }
            self.notices(&text, t, false, true);
            if self.turn == Turn::Limit {
                // After a limit a notice alone does not start a reply.
                return;
            }
        }
        if row["queueTranscriptOnly"] == true {
            return;
        }
        let next = matches!(row["origin"]["kind"].as_str(), Some("human" | "peer" | "task-notification"))
            || row["turnOrigin"] == "scheduled";
        if next {
            self.end_quiet(t);
        }
        if next || text.starts_with("Stop hook feedback") {
            let origin = &row["origin"];
            let returned = origin["senderTaskId"].as_str().filter(|id| {
                origin["kind"] == "peer" && origin["handback"] == true
                    && self.over.contains(*id) && self.kind_of_work(id) == Some("subagent")
            });
            self.went_on();
            self.begin(t, true);
            if let Some(id) = returned {
                self.handed_back.insert(id.to_string());
            }
            // The record is read about once a second, so a question asked at once by
            // the reply can be known before the row of its prompt.
            let written = super::seat_worker::time_of(row).map_or(t, |at| (at as i64 - self.wall_ahead).min(t));
            self.close_asks(t, |ask| ask.side == MAIN && ask.since <= written);
        }
    }

    /// Work that begins or stops with a tool.
    fn tool_result(&mut self, name: &str, result: &Value, t: i64) {
        if !result.is_object() {
            return;
        }
        let said = result["message"].as_str().unwrap_or_default();
        let id = |field: &str| result[field].as_str().filter(|id| !id.is_empty());
        if said.starts_with("Successfully stopped") {
            for id in [id("task_id"), id("taskId")].into_iter().flatten() {
                if self.kind_of_work(id).is_some() || self.resting.contains(id) {
                    self.finish_work(id, true, false);
                }
            }
        } else if name == "SendMessage" && result["success"] == true {
            // A subagent that had ended runs again. Another conversation has no id here.
            let queued = said.strip_prefix(QUEUED_TO).and_then(|rest| rest.split(' ').next());
            if let Some(agent) = id("resumedAgentId").or(queued).filter(|id| !id.is_empty()) {
                self.resting.remove(agent);
                self.start_work(agent, "subagent");
            }
        } else if let Some(id) = id("backgroundTaskId") {
            self.start_work(id, "shell");
        } else if let (true, Some(id)) = (result["isAsync"] == true, id("agentId")) {
            self.start_work(id, "subagent");
        } else if let (Some(id), "Workflow" | "Monitor", true) = (id("taskId"), name, is_empty(&result["error"])) {
            self.start_work(id, if name == "Workflow" { "workflow" } else { "monitor" });
            let limit = result["timeoutMs"].as_i64().filter(|_| name == "Monitor" && result["persistent"] != true);
            if let Some(limit) = limit {
                self.until.insert(id.to_string(), t + limit + MONITOR_SLACK);
            }
        }
    }

    fn system_row(&mut self, row: &Value, t: i64) {
        match row["subtype"].as_str().unwrap_or_default() {
            "turn_duration" => {
                let late = self.turn == Turn::Active && self.last_row > t;
                self.closed_row = Some(t);
                if late {
                    return;
                }
                if self.reported.is_none() || self.turn == Turn::Active {
                    self.drop_over();
                    let count = |name: &str| row[name].as_u64().unwrap_or(0).min(1_000) as usize;
                    let mut kinds = vec!["subagent".to_string(); count("pendingBackgroundAgentCount")];
                    kinds.extend(vec!["workflow".to_string(); count("pendingWorkflowCount")]);
                    kinds.extend(self.alive(t).filter(|(_, kind)| !is_timeless(kind)).map(|(_, kind)| kind.clone()));
                    self.report_work(kinds);
                }
                let known = self.ended_at.filter(|_| self.turn != Turn::Active);
                self.end(self.end_row.or(known).unwrap_or(t), Turn::Ended);
                self.closed_row = Some(t);
            }
            // The row that begins the reply usually follows within a second.
            "scheduled_task_fire" => {
                self.queue.entry(FIRE.to_string()).or_insert(t);
            }
            _ => {}
        }
    }

    fn queue_row(&mut self, row: &Value, t: i64) {
        let text = row["content"].as_str().unwrap_or_default();
        let notice = text.contains("<task-notification>");
        match (row["operation"].as_str().unwrap_or_default(), notice) {
            ("enqueue", true) => self.notices(text, t, true, true),
            ("enqueue", false) => {
                self.queue.entry(TEXT.to_string()).or_insert(t);
            }
            // Taken in during the reply, or handed to a subagent.
            (_, true) => self.notices(text, t, false, false),
            (operation, false) => {
                self.queue.remove(TEXT);
                if operation == "dequeue" {
                    self.taken_at = Some(t);
                }
            }
        }
    }

    fn attachment_row(&mut self, attachment: &Value, t: i64) {
        match attachment["type"].as_str().unwrap_or_default() {
            "queued_command" => {
                if let Some(prompt) = attachment["prompt"].as_str() {
                    self.notices(prompt, t, false, true);
                }
            }
            // The list after a compaction also has work that ended long before, and
            // calls a resting subagent completed.
            "task_status" => {
                let ended = matches!(
                    attachment["status"].as_str(),
                    Some("completed" | "failed" | "killed" | "stopped")
                );
                let id = attachment["taskId"].as_str().unwrap_or_default();
                if ended && !self.resting.contains(id) {
                    self.finish_work(id, false, false);
                }
            }
            _ => {}
        }
    }
}

fn is_empty(value: &Value) -> bool {
    match value {
        Value::Null | Value::Bool(false) => true,
        Value::String(text) => text.is_empty(),
        _ => false,
    }
}

fn between<'a>(text: &'a str, open: &str, close: &str) -> &'a str {
    let Some((_, rest)) = text.split_once(open) else {
        return "";
    };
    rest.split_once(close).map_or(rest, |(inner, _)| inner)
}

fn parts<'a>(content: &'a Value, kind: &'a str) -> impl Iterator<Item = &'a Value> {
    content.as_array().into_iter().flatten().filter(move |part| part["type"] == kind)
}

fn texts(content: &Value) -> Vec<&str> {
    match content.as_str() {
        Some(text) => vec![text],
        None => parts(content, "text").map(|part| part["text"].as_str().unwrap_or_default()).collect(),
    }
}
