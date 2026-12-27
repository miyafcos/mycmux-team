//! Codex and Grok. Both write the beginning and the end of a reply into their own
//! record, so those lines alone decide. Lines of an unknown kind change nothing.

use crate::livebrief::record_failure::codex_full_until;
use super::seat::{Seat, SeatAsk, SeatAskKind, SeatBasis, SeatErrorReason, SeatKind, SeatWork, SeatWorkItem, SeatWorkKind};
use super::seat_event::{SeatCli, SeatEvent, Waited};
use serde_json::Value;
use std::collections::{BTreeSet, HashMap};

/// A question or an approval is shown after this long, so that one settled by a
/// rule before it reaches the screen is never mentioned.
const ASK_HOLD: i64 = 1_000;
/// Grok records every permission check. 4,993 of 4,996 were settled by a setting
/// within a second.
const GROK_HOLD: i64 = 2_000;
/// How long a Codex subagent without an end line counts after its last line.
const CHILD_LIMIT: i64 = 600_000;
const SOON: i64 = 3_600_000;
const RESUME_LATE: i64 = 120_000;
/// An approval was asked for at most this long after its text was seen.
const SCREEN_SLACK: i64 = 1_000;
/// A hook comes before the text it is about. Text without one by then asks something
/// that no hook tells of, such as what an MCP server wants to know.
const HOOK_LATE: i64 = 1_500;
/// How long the text of an approval can take to follow its hook. Codex draws it once every
/// hook has answered, and gives ours five seconds.
const SCREEN_LATE: i64 = 8_000;
/// Keys of the approvals asked for on the screen; a subagent's has its id behind.
const APPROVAL: &str = "approval";
const CHILD_APPROVAL: &str = "approval/";
const SCREEN_APPROVAL: &str = "screen_approval";
const GROK_PERMISSION: &str = "permission_";
/// Codex writes the answer to a question that the reply did not wait for between these.
const ANSWER: (&str, &str) = ("<send_user_message_question_reply>", "</send_user_message_question_reply>");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Turn {
    #[default]
    None,
    Active,
    Ended,
    Interrupted,
    Error,
    Limit,
    Cut,
}

#[derive(Debug, Clone)]
struct Ask {
    id: String,
    since: i64,
    shown_at: i64,
    /// Whether the reply waits for the answer.
    blocking: bool,
    kind: SeatAskKind,
    call_id: Option<String>,
    /// One call can ask several questions. The numbers of those without an answer yet.
    unanswered: Vec<u64>,
}

#[derive(Debug, Clone)]
struct CodexCall {
    started: i64,
    result: Option<i64>,
    /// It can ask something that no hook tells of.
    may_ask: bool,
}

#[derive(Debug, Clone)]
enum ScreenApproval {
    /// Grok writes what it asks into its record, which comes later.
    AwaitingRecord(i64),
    Known { key: String, id: String },
    /// A rule may have answered the check just before the one on screen.
    GrokResolved { at: i64, ask: Ask, waited: Waited },
    Unknown,
}

/// The values from before this reply, for one that only compacted the conversation.
#[derive(Debug, Clone, Default)]
struct Before {
    turn: Turn,
    started_at: Option<i64>,
    ended_at: Option<i64>,
    reply: String,
    done: bool,
}

#[derive(Debug, Clone)]
pub struct TurnFacts {
    cli: SeatCli,
    conversation: Option<String>,
    turn: Turn,
    started_at: Option<i64>,
    waited: Waited,
    ended_at: Option<i64>,
    /// When a reply last began or ended, as its row says. The row is read later, and
    /// everything reported while the record was not read yet comes after it.
    turned_at: Option<i64>,
    last_row: Option<i64>,
    /// What the CLI calls the newest reply.
    reply: String,
    before: Before,
    asks: HashMap<String, Ask>,
    /// Grok can write the answer after the screen already closed this request.
    permissions: Vec<(String, i64)>,
    on_screen: Option<ScreenApproval>,
    /// Keep results through the end of a read so queued prompts can be matched on replay.
    codex_calls: HashMap<String, CodexCall>,
    /// Whether this CLI has run any hook.
    hooked: bool,
    /// Up to when each subagent's approvals are known to be answered. A hook can
    /// come after the record that answers it.
    answered: HashMap<String, i64>,
    /// Subagents without an end line yet, with the time of their last line.
    children: HashMap<String, i64>,
    reset_at: Option<i64>,
    usage_available: Option<bool>,
    seen_at: Option<i64>,
    pub(super) done: bool,
    child: bool,
    child_tabs: u32,
    resume_at: Option<i64>,
    process_id: Option<String>,
    running: bool,
    /// Whether a reply was cut off when the CLI went away.
    gone_in_reply: bool,
    /// The last thing this reply finished was compacting the conversation (Codex).
    compacting: bool,
    /// When the limits Codex last reported as used up are lifted.
    full_until: Option<i64>,
    asked: u32,
    pub(super) wall_ahead: i64,
    pub(super) pending: Option<Vec<(u64, SeatEvent)>>,
}

impl TurnFacts {
    pub(super) fn new(cli: SeatCli) -> Self {
        Self {
            cli,
            conversation: None,
            turn: Turn::None,
            started_at: None,
            waited: Waited::default(),
            ended_at: None,
            turned_at: None,
            last_row: None,
            reply: String::new(),
            before: Before::default(),
            asks: HashMap::new(),
            permissions: Vec::new(),
            on_screen: None,
            codex_calls: HashMap::new(),
            hooked: false,
            answered: HashMap::new(),
            children: HashMap::new(),
            reset_at: None,
            usage_available: None,
            seen_at: None,
            done: false,
            child: false,
            child_tabs: 0,
            resume_at: None,
            process_id: None,
            running: true,
            gone_in_reply: false,
            compacting: false,
            full_until: None,
            asked: 0,
            wall_ahead: 0,
            pending: None,
        }
    }

    pub(super) fn apply(&mut self, t: i64, event: SeatEvent) {
        match event {
            SeatEvent::Conversation(id) => self.set_conversation(id),
            SeatEvent::Record(row) => {
                self.last_row = Some(t);
                match self.cli {
                    SeatCli::Grok => self.grok_row(&row, t),
                    _ => self.codex_row(&row, t),
                }
            }
            SeatEvent::Process { process, .. } => self.set_process(process.map(|p| (p.id, p.started_at))),
            SeatEvent::Hook(hook) if hook.event == "PermissionRequest" => {
                self.hooked = true;
                // Codex subagents ask one by one, and each is answered by itself.
                let child = hook.agent_id.filter(|id| self.cli == SeatCli::Codex && !id.is_empty());
                let fired = hook.fired_at.unwrap_or(t);
                let answered = child.as_ref().map_or(self.turned_at, |id| self.answered.get(id).copied()).is_some_and(|at| at > fired);
                let key = child.map_or_else(|| APPROVAL.to_string(), |id| format!("{CHILD_APPROVAL}{id}"));
                if !answered {
                    self.request_approval(&key, fired, ASK_HOLD);
                    if self.cli == SeatCli::Codex && key == APPROVAL {
                        if let (Some(ask), Some(id)) = (self.asks.get_mut(&key), hook.tool_use_id.filter(|id| !id.is_empty())) {
                            self.codex_calls.entry(id.clone()).or_insert(CodexCall { started: fired, result: None, may_ask: false });
                            ask.call_id = Some(id);
                        }
                    }
                }
            }
            SeatEvent::Screen { approval: true } => {
                if !self.seen_on_screen(true) {
                    self.see_screen(t);
                }
            }
            SeatEvent::Screen { approval: false } => self.leave_screen(t),
            SeatEvent::ScreenInput => {}
            SeatEvent::ChildAnswered { id, at } => self.close_child(id, at),
            SeatEvent::Child { id, ended: true } => {
                self.children.remove(&id);
                self.asks.remove(&format!("{CHILD_APPROVAL}{id}"));
                self.answered.insert(id, t);
            }
            SeatEvent::Child { id, ended: false } => {
                self.children.insert(id, t);
            }
            SeatEvent::Opened => self.seen_at = Some(t),
            SeatEvent::UsageAccountChanged { switched } => self.usage_available = switched.then_some(false),
            SeatEvent::UsageAvailable | SeatEvent::UsageDecreased => self.usage_available = Some(true),
            SeatEvent::Done(done) => self.done = done,
            SeatEvent::AskedByAnother(child) => self.child = child,
            SeatEvent::RunningChildTabs(count) => self.child_tabs = count,
            SeatEvent::ResumeAt(at) => self.resume_at = at,
            SeatEvent::Hook(_) => self.hooked = true,
            SeatEvent::StatusFile { .. } | SeatEvent::OnceAt(_) => {}
        }
        self.follow(t);
    }

    fn follow(&mut self, t: i64) {
        let asked = self.asks.values().filter(|ask| ask.blocking).map(|ask| ask.since).min();
        let asked = asked.filter(|_| self.turn == Turn::Active).map(|at| at.max(self.started_at.unwrap_or(at)));
        self.waited.follow(t, asked);
    }

    /// The record or the first hook can identify an approval the screen already showed.
    fn request_approval(&mut self, key: &str, t: i64, hold: i64) {
        if let Some(mut ask) = self.asks.remove(SCREEN_APPROVAL) {
            ask.shown_at = ask.shown_at.min(t + hold);
            self.bind_screen_approval(key.to_string(), ask);
        } else {
            self.ask(key, t, hold, true, SeatAskKind::Approval);
        }
    }

    fn bind_screen_approval(&mut self, key: String, ask: Ask) {
        self.on_screen = Some(ScreenApproval::Known { key: key.clone(), id: ask.id.clone() });
        self.asks.insert(key, ask);
    }

    /// Identify the request when its text appears. By the time it disappears,
    /// the record may already have answered it and left another one open.
    fn see_screen(&mut self, t: i64) {
        if self.turned_at.is_some_and(|at| is_before(t, at)) {
            return;
        }
        let hold = if self.hooked && self.turn == Turn::Active { HOOK_LATE } else { 0 };
        let mut open = self.asks.iter_mut().filter(|(_, ask)| ask.kind == SeatAskKind::Approval);
        self.on_screen = Some(match (open.next(), open.next()) {
            (None, _) if self.hooked && self.cli == SeatCli::Grok => ScreenApproval::AwaitingRecord(t),
            (None, _) => {
                self.ask(SCREEN_APPROVAL, t, hold, true, SeatAskKind::Approval);
                ScreenApproval::Known { key: SCREEN_APPROVAL.into(), id: self.asks[SCREEN_APPROVAL].id.clone() }
            }
            (Some((key, ask)), None) if ask.since <= t + SCREEN_SLACK => {
                if key.starts_with(GROK_PERMISSION) {
                    ask.shown_at = ask.shown_at.min(t);
                }
                ScreenApproval::Known { key: key.clone(), id: ask.id.clone() }
            }
            _ => ScreenApproval::Unknown,
        });
    }

    /// Whether a prompt the screen showed still counts as open there. `again`: it shows one
    /// now, which may tell which of several that is.
    pub(super) fn seen_on_screen(&self, again: bool) -> bool {
        match &self.on_screen {
            Some(ScreenApproval::Known { key, id }) => self.asks.get(key).is_some_and(|ask| &ask.id == id),
            Some(ScreenApproval::Unknown) => !again,
            Some(_) => true,
            None => false,
        }
    }

    fn shows_own_approval(&self) -> bool {
        matches!(&self.on_screen, Some(ScreenApproval::Known { key, id })
            if key == APPROVAL && self.asks.get(key).is_some_and(|ask| &ask.id == id))
    }

    fn approval_result(&self, key: &str) -> Option<i64> {
        let ask = self.asks.get(key)?;
        if let Some(id) = &ask.call_id {
            return self.codex_calls.get(id)?.result.filter(|at| *at >= ask.since);
        }
        // Without a hook id any call open at the prompt could still be waiting.
        let mut answered = None;
        for call in self.codex_calls.values().filter(|call| call.started <= ask.since) {
            let at = call.result?;
            if at >= ask.since {
                answered = answered.max(Some(at));
            }
        }
        answered
    }

    /// A hidden terminal cannot clear an old scan. A child's record answers its own approval.
    pub(super) fn finish_codex_read(&mut self, visible: bool) {
        let own = match &self.on_screen {
            Some(ScreenApproval::Known { key, .. }) if self.seen_on_screen(false) => {
                Some(key.clone()).filter(|key| !visible && !key.starts_with(CHILD_APPROVAL))
            }
            // A hook without a scan may have been queued until after its result.
            Some(ScreenApproval::Known { .. }) | None => Some(APPROVAL.to_string()),
            _ => None,
        };
        let answered = own.and_then(|key| Some((self.approval_result(&key)?, key)));
        self.codex_calls.retain(|_, call| call.result.is_none());
        if let Some((at, key)) = answered {
            self.asks.remove(&key);
            self.follow(at);
        }
    }

    fn leave_screen(&mut self, t: i64) {
        let seen = self.on_screen.take();
        if seen.is_none() {
            // It can still come: another hook may take longer to answer.
            let call = self.asks.get(APPROVAL).and_then(|ask| ask.call_id.clone());
            if let Some(call) = call.and_then(|id| self.codex_calls.get_mut(&id)) {
                call.may_ask = true;
            }
        }
        match seen {
            Some(ScreenApproval::Known { key, id }) if self.asks.get(&key).is_some_and(|ask| ask.id == id) => {
                self.asks.remove(&key);
            }
            // A clear alone can settle the tab's own prompt, never a child's.
            None if !self.asks.keys().any(|key| key.starts_with(CHILD_APPROVAL)) => {
                self.asks.remove(APPROVAL);
            }
            _ => {}
        }
        // Calls made together ask one right after the other, so this was the last of them.
        if self.asks.get(APPROVAL).is_some_and(|ask| is_before(ask.since, t)) {
            self.asks.remove(APPROVAL);
        }
    }

    /// What the subagent asked before `at` has been answered.
    fn close_child(&mut self, id: String, at: i64) {
        let key = format!("{CHILD_APPROVAL}{id}");
        if self.asks.get(&key).is_some_and(|ask| at > ask.since) {
            self.asks.remove(&key);
        }
        let known = self.answered.entry(id).or_insert(at);
        *known = at.max(*known);
    }

    fn set_conversation(&mut self, id: String) {
        if self.conversation.as_ref().is_some_and(|known| *known != id) {
            *self = Self {
                process_id: self.process_id.take(),
                running: self.running,
                hooked: self.hooked,
                wall_ahead: self.wall_ahead,
                ..Self::new(self.cli)
            };
        }
        self.conversation = Some(id);
    }

    pub(super) fn keep_process(&mut self, before: &Self) {
        self.process_id = before.process_id.clone();
        self.running = before.running;
        self.hooked = before.hooked;
    }

    /// When the terminal began to ask, as far as only its screen told.
    pub(super) fn prompt_on_screen(&self) -> Option<i64> {
        match self.on_screen {
            Some(ScreenApproval::AwaitingRecord(at)) => Some(at),
            _ => self.asks.get(SCREEN_APPROVAL).map(|ask| ask.since),
        }
    }

    /// No hook of Codex tells that an approval was answered, what an MCP server asks, nor
    /// what Codex asks once its reply is over.
    pub(super) fn relies_on_screen(&self) -> bool {
        let asks = || self.asks.values().any(|ask| ask.kind == SeatAskKind::Approval);
        let may_ask = || self.codex_calls.values().any(|call| call.may_ask && call.result.is_none());
        !self.hooked
            || self.prompt_on_screen().is_some()
            || self.cli == SeatCli::Codex && (self.turn != Turn::Active || asks() || may_ask())
    }

    /// A hook told of an approval, so the screen shows it any moment.
    pub(super) fn awaits_screen(&self, now: i64) -> bool {
        self.cli == SeatCli::Codex
            && !self.seen_on_screen(false)
            && self.asks.values().any(|ask| ask.kind == SeatAskKind::Approval && now - ask.since < SCREEN_LATE)
    }

    /// A hook told of an approval that never came: a rule settled it, or it was answered
    /// before anyone read the screen.
    pub(super) fn missed_on_screen(&self, now: i64) -> bool {
        self.cli == SeatCli::Codex
            && !self.seen_on_screen(false)
            && self.asks.get(APPROVAL).is_some_and(|ask| now - ask.since >= SCREEN_LATE)
    }

    /// Restoring an older reply must not rename a prompt already shown to the user.
    pub(super) fn keep_approval_ids(&mut self, before: Self) {
        // On replay the record can precede the screen that originally came first.
        if let (Some(screen), Some(ScreenApproval::Known { key, id })) =
            (before.asks.get(SCREEN_APPROVAL), &mut self.on_screen)
        {
            if let Some(current) = self.asks.get_mut(key.as_str()).filter(|_| key.starts_with(GROK_PERMISSION)) {
                *current = screen.clone();
                *id = screen.id.clone();
                return;
            }
        }
        for (key, ask) in before.asks {
            if ask.kind == SeatAskKind::Approval {
                if let Some(current) = self.asks.get_mut(&key).filter(|current| current.since == ask.since) {
                    current.id = ask.id;
                }
            }
        }
        self.on_screen = before.on_screen;
    }

    fn ask(&mut self, key: &str, t: i64, hold: i64, blocking: bool, kind: SeatAskKind) {
        self.asked += 1;
        let id = match kind {
            SeatAskKind::Input => key.to_string(),
            SeatAskKind::Approval => format!("{}/{}", self.reply, self.asked),
        };
        self.asks.insert(key.to_string(), Ask { id, since: t, shown_at: t + hold, blocking, kind, call_id: None, unanswered: Vec::new() });
    }

    /// When the row was written. A screen or a hook may have told of it before it was read.
    fn written(&self, row: &Value, t: i64) -> i64 {
        super::seat_worker::time_of(row).map_or(t, |at| (at as i64 - self.wall_ahead).min(t))
    }

    /// The reply before is over even if nothing said so.
    fn begin(&mut self, t: i64, written: i64, reply: String) {
        self.turned_at = Some(written);
        self.before = Before {
            turn: self.turn,
            started_at: self.started_at,
            ended_at: self.ended_at,
            reply: std::mem::replace(&mut self.reply, reply),
            done: self.done,
        };
        self.asked = 0;
        self.turn = Turn::Active;
        self.started_at = Some(t);
        self.waited = Waited::default();
        self.done = false;
        (self.reset_at, self.usage_available) = (None, None);
        self.permissions.clear();
        self.codex_calls.clear();
        if matches!(self.on_screen, Some(ScreenApproval::GrokResolved { .. })) {
            self.on_screen = None;
        }
        // The screen or a hook may have reached us before this row. A child can also still be waiting.
        let shown = self.shows_own_approval();
        self.asks.retain(|key, ask| match key.as_str() {
            SCREEN_APPROVAL => !is_before(ask.since, written),
            APPROVAL => ask.since > written || shown && !is_before(ask.since, written),
            _ => key.starts_with(CHILD_APPROVAL),
        });
    }

    /// What a subagent asked stays open: it can still be waiting when its parent is done.
    /// Codex takes the questions the reply did not wait for off the screen.
    fn end(&mut self, t: i64, written: i64, how: Turn) {
        self.turn = how;
        self.ended_at = Some(t);
        self.turned_at = Some(written);
        self.permissions.clear();
        self.codex_calls.clear();
        // Codex asks about its plan as soon as the reply is over, and the next reply can have
        // begun. The screen and the hooks may have told of both before this row was read.
        let codex = self.cli == SeatCli::Codex;
        self.asks.retain(|key, ask| match key.as_str() {
            SCREEN_APPROVAL => codex && !is_before(ask.since, written),
            APPROVAL => codex && ask.since > written,
            _ => key.starts_with(CHILD_APPROVAL),
        });
        if let Some(ask) = self.asks.get_mut(SCREEN_APPROVAL) {
            ask.shown_at = ask.since;
        }
    }

    fn set_process(&mut self, process: Option<(String, i64)>) {
        let Some((id, started_at)) = process else {
            if self.running {
                self.gone_in_reply = matches!(self.turn, Turn::Active | Turn::Cut);
            }
            self.running = false;
            return;
        };
        let restarted = self.process_id.as_ref().is_some_and(|known| *known != id);
        // A reply that began after this process started is its own.
        if restarted && self.started_at.is_none_or(|started| started < started_at) {
            let in_reply = if self.running { matches!(self.turn, Turn::Active | Turn::Cut) } else { self.gone_in_reply };
            if in_reply {
                if self.turn != Turn::Cut {
                    self.ended_at = self.last_row;
                }
                self.turn = Turn::Cut;
            }
            // It can ask, such as whether to trust the folder, before anyone finds its process.
            let asked = self.asks.remove(SCREEN_APPROVAL).filter(|ask| ask.since >= started_at);
            let shown = match self.on_screen.take() {
                Some(ScreenApproval::AwaitingRecord(at)) if at >= started_at => Some(at),
                _ => None,
            };
            self.asks.clear();
            self.permissions.clear();
            self.codex_calls.clear();
            self.hooked = false;
            self.answered.clear();
            self.children.clear();
            self.resume_at = None;
            if let Some(ask) = asked {
                self.bind_screen_approval(SCREEN_APPROVAL.into(), Ask { shown_at: ask.since, ..ask });
            } else if let Some(at) = shown {
                self.see_screen(at);
            }
        }
        self.process_id = Some(id);
        self.running = true;
        self.gone_in_reply = false;
    }

    fn codex_row(&mut self, row: &Value, t: i64) {
        let payload = &row["payload"];
        let kind = payload["type"].as_str().unwrap_or_default();
        match (row["type"].as_str().unwrap_or_default(), kind) {
            ("event_msg", "task_started") => {
                let ids = [&payload["turn_id"], &payload["turn_attribution"]["turn_id"], &row["timestamp"]];
                let id = ids.into_iter().find_map(Value::as_str).unwrap_or_default();
                self.begin(t, self.written(row, t), id.to_string());
                self.compacting = false;
            }
            ("event_msg", "task_complete") => self.codex_complete(payload, t, self.written(row, t)),
            ("event_msg", "turn_aborted") => {
                let interrupted = payload["reason"] == "interrupted";
                self.end(t, self.written(row, t), if interrupted { Turn::Interrupted } else { Turn::Ended });
            }
            ("event_msg", "token_count") => {
                if let Some(until) = codex_full_until(&payload["rate_limits"]) {
                    self.full_until = until;
                }
            }
            ("event_msg", "item_completed") => {
                let item = payload["item"]["type"].as_str().unwrap_or_default();
                self.compacting = item == "ContextCompaction";
                if item == "UserMessage" {
                    self.codex_message(&payload["item"], t);
                }
            }
            ("response_item", "function_call" | "custom_tool_call") => {
                let Some(call) = payload["call_id"].as_str().filter(|id| !id.is_empty()) else { return };
                match payload["name"].as_str() {
                    Some("request_user_input") => self.ask(call, t, ASK_HOLD, true, SeatAskKind::Input),
                    Some("request_user_input_async") => {
                        self.ask(call, t, ASK_HOLD, false, SeatAskKind::Input);
                        if let Some(ask) = self.asks.get_mut(call) {
                            ask.unanswered = (0..questions_in(payload)).collect();
                        }
                    }
                    name => {
                        // An MCP server and the tool for settings ask, also when a script calls them.
                        let asks = |text: &str| text.contains("mcp__") || text.contains("codex_settings");
                        let may_ask = payload["namespace"].as_str().or(name).is_some_and(asks)
                            || payload["input"].as_str().is_some_and(asks);
                        self.codex_calls.insert(call.to_string(), CodexCall { started: self.written(row, t), result: None, may_ask });
                    }
                }
            }
            ("response_item", "function_call_output" | "custom_tool_call_output") => {
                let call = payload["call_id"].as_str().unwrap_or_default();
                // For a question the reply does not wait for, this only says it was received.
                if self.asks.get(call).is_some_and(|ask| ask.blocking && ask.kind == SeatAskKind::Input) {
                    self.asks.remove(call);
                }
                let written = self.written(row, t);
                if let Some(open) = self.codex_calls.get_mut(call) {
                    open.result = Some(written);
                    if !self.shows_own_approval() && self.approval_result(APPROVAL).is_some() {
                        self.asks.remove(APPROVAL);
                    }
                }
            }
            _ => {}
        }
    }

    /// An answer leaves the other questions on the screen. Anything else the user writes
    /// clears them all, and so does an answer to a question not known here.
    fn codex_message(&mut self, item: &Value, t: i64) {
        let mut known = false;
        for (call, number) in answered_questions(item) {
            let Some(ask) = self.asks.get_mut(&call).filter(|ask| !ask.blocking) else { continue };
            known = true;
            ask.unanswered.retain(|open| number.is_some_and(|number| number != *open));
            if ask.unanswered.is_empty() {
                self.asks.remove(&call);
            }
        }
        if !known {
            self.asks.retain(|_, ask| ask.blocking || ask.since > t);
        }
    }

    /// Failures and usage limits are in this line too (Codex 0.177 and later).
    fn codex_complete(&mut self, payload: &Value, t: i64, written: i64) {
        let error = &payload["error"];
        if error.is_object() {
            let limited = error["codex_error_info"] == "usage_limit_exceeded";
            self.end(t, written, if limited { Turn::Limit } else { Turn::Error });
            self.reset_at = self.full_until.filter(|_| limited);
            self.usage_available = None;
        } else if payload["last_agent_message"].is_null() && self.compacting {
            let before = std::mem::take(&mut self.before);
            self.turn = before.turn;
            self.started_at = before.started_at;
            self.ended_at = before.ended_at;
            self.reply = before.reply;
            self.done = before.done;
        } else {
            self.end(t, written, Turn::Ended);
        }
    }

    fn grok_row(&mut self, row: &Value, t: i64) {
        match row["type"].as_str().unwrap_or_default() {
            "turn_started" => self.begin(t, self.written(row, t), row["turn_number"].to_string()),
            "turn_ended" => {
                // `cancelled` is also written when a set number of rounds is reached.
                let by_user = row["cancellation_context"].get("trigger").is_some();
                self.end(
                    t,
                    self.written(row, t),
                    match row["outcome"].as_str() {
                        Some("error") => Turn::Error,
                        Some("cancelled") if by_user => Turn::Interrupted,
                        _ => Turn::Ended,
                    },
                );
            }
            "permission_requested" => {
                // A second check in this read inherits the visible prompt and its single wait.
                if let Some(ScreenApproval::GrokResolved { at, ask, waited }) = &self.on_screen {
                    if *at == t {
                        self.asks.insert(SCREEN_APPROVAL.to_string(), ask.clone());
                        self.waited = *waited;
                    }
                }
                let number = self.asked + u32::from(!self.asks.contains_key(SCREEN_APPROVAL));
                let key = format!("{GROK_PERMISSION}{number}");
                self.request_approval(&key, t, GROK_HOLD);
                self.permissions.push((key, t));
            }
            "permission_resolved" => {
                // Many can be open at once. How long it waited tells which one this is.
                let wait = row["wait_ms"].as_i64().unwrap_or(0);
                let asked_at = t - wait;
                let nearest = self.permissions.iter().enumerate()
                    .min_by_key(|(_, (_, since))| since.abs_diff(asked_at))
                    .map(|(index, _)| index);
                let Some(index) = nearest else { return };
                let (key, since) = self.permissions.remove(index);
                let Some(ask) = self.asks.remove(&key) else { return };
                // A rule can settle the first check before the visible one is read.
                let shown = matches!(&self.on_screen, Some(ScreenApproval::Known { key: shown, id })
                    if shown == &key && *id == ask.id);
                if !shown || ask.since > since || t - since >= GROK_HOLD || wait >= GROK_HOLD {
                    return;
                }
                if let Some((next, _)) = self.permissions.iter()
                    .find(|(other, at)| *at >= since && self.asks.contains_key(other))
                {
                    self.bind_screen_approval(next.clone(), ask);
                } else {
                    self.on_screen = Some(ScreenApproval::GrokResolved { at: t, ask, waited: self.waited });
                }
            }
            _ => {}
        }
    }

    fn resumes_soon(&self, now: i64) -> bool {
        self.resumes_in(now).is_some_and(|wait| -RESUME_LATE < wait && wait <= SOON)
    }

    fn resumes_in(&self, now: i64) -> Option<i64> {
        self.resume_at.map(|at| at - self.wall_ahead - now)
    }

    fn kind(&self, now: i64) -> SeatKind {
        if !self.running {
            return if self.gone_in_reply { SeatKind::Cut } else { SeatKind::Stopped };
        }
        if self.asks.values().any(|ask| ask.shown_at <= now) {
            return SeatKind::NeedsAnswer;
        }
        match self.turn {
            Turn::Active => SeatKind::Working,
            Turn::Error => SeatKind::Error,
            Turn::Limit => SeatKind::Limit,
            Turn::Cut => SeatKind::Cut,
            _ if self.running_children(now) > 0 => SeatKind::Background,
            Turn::None => SeatKind::Idle,
            Turn::Ended | Turn::Interrupted => SeatKind::Ended,
        }
    }

    /// Subagents whose approval is open.
    pub(super) fn asking_children(&self) -> BTreeSet<String> {
        self.asks.keys().filter_map(|key| key.strip_prefix(CHILD_APPROVAL)).map(str::to_string).collect()
    }

    fn running_children(&self, now: i64) -> u32 {
        self.children.values().filter(|last| now - **last < CHILD_LIMIT).count() as u32
    }

    /// The same for the same reply or question, also after this app starts again.
    pub(super) fn attention_id(&self, now: i64) -> Option<String> {
        let conversation = self.conversation.as_ref()?;
        let open = self.asks.values().filter(|ask| ask.shown_at <= now).min_by_key(|ask| ask.since);
        let asked = open.filter(|_| self.kind(now) == SeatKind::NeedsAnswer).map(|ask| &ask.id);
        Some(format!("{conversation}:{}", asked.unwrap_or(&self.reply)))
    }

    pub(super) fn seat(&self, now: i64) -> Seat {
        let kind = self.kind(now);
        let ended = self.ended_at;
        let open: Vec<&Ask> = self.asks.values().filter(|ask| ask.shown_at <= now).collect();
        let first = open.iter().min_by_key(|ask| ask.since);
        let unread = !matches!(kind, SeatKind::Idle | SeatKind::Working | SeatKind::Stopped | SeatKind::Unknown)
            && !matches!(self.turn, Turn::Active | Turn::Interrupted)
            && ended.is_some()
            && self.seen_at < ended;
        let soon = kind == SeatKind::Ended && self.resumes_soon(now);
        let mut seat = Seat::new(kind, now as u64);
        seat.since = match kind {
            SeatKind::Working => self.started_at,
            SeatKind::NeedsAnswer => first.map(|ask| ask.since),
            SeatKind::Cut if self.turn == Turn::Active => self.last_row,
            SeatKind::Cut | SeatKind::Background | SeatKind::Limit | SeatKind::Ended | SeatKind::Error => ended,
            SeatKind::Idle | SeatKind::Stopped | SeatKind::Unknown => None,
        }
        .map(|at| at as u64);
        seat.turn_active = kind == SeatKind::Working || kind == SeatKind::NeedsAnswer && self.turn == Turn::Active;
        seat.turn_started_at = self.started_at.map(|at| at as u64);
        seat.turn_waited_ms = self.waited.millis();
        seat.turn_ended_at = ended.filter(|_| self.turn != Turn::Active).map(|at| at as u64);
        seat.work = match kind {
            // The records do not say how many, only that something is running.
            SeatKind::Working | SeatKind::NeedsAnswer | SeatKind::Background => SeatWork {
                count: None,
                shown: None,
                kinds: match self.running_children(now) {
                    0 => Vec::new(),
                    count => vec![SeatWorkItem { kind: SeatWorkKind::Subagent, count }],
                },
            },
            _ => SeatWork::none(),
        };
        seat.ask = first.filter(|_| kind == SeatKind::NeedsAnswer).map(|ask| SeatAsk {
            kind: ask.kind,
            since: ask.since as u64,
            newest: open.iter().map(|ask| ask.since).max().unwrap_or_default() as u64,
            count: open.len() as u32,
            // Text can be sent only if no open question holds the reply.
            blocking: open.iter().any(|ask| ask.blocking),
        });
        seat.error_reason = (kind == SeatKind::Error).then_some(SeatErrorReason::Api);
        seat.reset_at = self.reset_at.filter(|_| kind == SeatKind::Limit).map(|at| at as u64);
        seat.limit_reset = kind == SeatKind::Limit
            && self.usage_available.unwrap_or_else(|| self.reset_at.is_some_and(|at| now + self.wall_ahead >= at));
        seat.resume_at = self.resume_at.filter(|_| soon).map(|at| at as u64);
        seat.scheduled = kind == SeatKind::Ended && self.resumes_in(now).is_some_and(|wait| wait > -RESUME_LATE);
        seat.unread = unread;
        seat.review = kind == SeatKind::Ended && unread && !(self.done || self.child || self.child_tabs > 0 || soon);
        seat.child = self.child;
        seat.child_tabs = self.child_tabs;
        seat.done_marked = self.done;
        // Neither CLI goes on by itself after a limit, so a lifted one needs the user too.
        seat.needs_you = !self.done
            && matches!(kind, SeatKind::NeedsAnswer | SeatKind::Error | SeatKind::Cut | SeatKind::Limit);
        seat.basis = match kind {
            SeatKind::Stopped => SeatBasis::Process,
            SeatKind::NeedsAnswer if first.is_some_and(|ask| ask.kind == SeatAskKind::Approval) && self.cli == SeatCli::Codex => SeatBasis::Hook,
            _ if self.last_row.is_some() => SeatBasis::Transcript,
            _ => SeatBasis::None,
        };
        seat
    }
}

/// How many questions the call asks. Each is answered by itself.
fn questions_in(call: &Value) -> u64 {
    let asked = call["arguments"].as_str().and_then(|text| serde_json::from_str::<Value>(text).ok());
    asked.and_then(|asked| Some(asked["questions"].as_array()?.len() as u64)).unwrap_or(0).max(1)
}

/// The questions a message of the user answers: the call that asked each, and its number there.
fn answered_questions(item: &Value) -> Vec<(String, Option<u64>)> {
    let text = item["content"].as_array().and_then(|parts| parts.iter().find_map(|part| part["text"].as_str()));
    let text = text.unwrap_or_default().trim();
    // An editor puts what it shows before it.
    let text = if text.starts_with("# Context from my IDE setup:\n") {
        text.rsplit_once("\n## My request for Codex:\n").map_or("", |(_, request)| request.trim())
    } else {
        text
    };
    let answers = text.strip_prefix(ANSWER.0).and_then(|text| text.strip_suffix(ANSWER.1));
    let answers = match answers.and_then(|answers| serde_json::from_str::<Value>(answers).ok()) {
        Some(Value::Array(answers)) => answers,
        one => Vec::from_iter(one),
    };
    let named = answers.iter().filter_map(|answer| answer["questionItemId"].as_str());
    // ["request_user_input_async", call, number], or the call alone.
    named.map(|id| {
        let parts = serde_json::from_str::<Value>(id).unwrap_or_default();
        (parts[1].as_str().unwrap_or(id).to_string(), parts[2].as_u64())
    }).collect()
}

/// Seen well before a reply began or ended, so it was answered by then.
fn is_before(asked: i64, turned: i64) -> bool {
    asked + SCREEN_SLACK < turned
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{seat_compat::ui_state, seat_event::SeatHook, UiSessionState};
    use serde_json::json;

    fn approval(agent_id: Option<&str>, fired_at: i64) -> SeatEvent {
        SeatEvent::Hook(SeatHook {
            event: "PermissionRequest".into(),
            agent_id: agent_id.map(str::to_string),
            fired_at: Some(fired_at),
            ..SeatHook::default()
        })
    }

    #[test]
    fn a_grok_permission_on_screen_and_in_the_record_is_one_request_in_either_order() {
        for screen_first in [true, false] {
            let mut facts = TurnFacts::new(SeatCli::Grok);
            facts.apply(0, SeatEvent::Conversation("talk".into()));
            facts.apply(0, SeatEvent::Record(json!({"type":"turn_started","turn_number":1})));
            let screen = SeatEvent::Screen { approval: true };
            let request = SeatEvent::Record(json!({"type":"permission_requested"}));
            let (first, second) = if screen_first { (screen, request) } else { (request, screen) };
            facts.apply(250, first);
            let id = facts.attention_id(3_000);
            facts.apply(1_000, second);
            assert_eq!(facts.seat(3_000).ask.unwrap().count, 1);
            assert_eq!(facts.attention_id(3_000), id);
            let resolved = SeatEvent::Record(json!({"type":"permission_resolved","wait_ms":4900}));
            let mut two = facts.clone();
            two.apply(3_100, SeatEvent::Record(json!({"type":"permission_requested"})));
            two.apply(4_950, SeatEvent::Screen { approval: false });
            two.apply(5_000, resolved.clone());
            let other = two.seat(6_000).ask.unwrap();
            assert_eq!((other.count, other.since), (1, 3_100));

            facts.apply(5_000, resolved);
            facts.apply(5_100, SeatEvent::Screen { approval: false });
            assert_eq!(facts.seat(10_000).kind, SeatKind::Working);
        }
    }

    #[test]
    fn a_quick_grok_rule_does_not_take_the_number_of_the_permission_on_screen() {
        let request = SeatEvent::Record(json!({"type":"permission_requested"}));
        let automatic = SeatEvent::Record(json!({"type":"permission_resolved","wait_ms":1}));
        for overlap in [false, true] {
            let mut facts = TurnFacts::new(SeatCli::Grok);
            facts.apply(0, SeatEvent::Conversation("talk".into()));
            facts.apply(0, SeatEvent::Record(json!({"type":"turn_started","turn_number":1})));
            facts.apply(250, SeatEvent::Screen { approval: true });
            let id = facts.attention_id(250);
            facts.apply(1_000, request.clone());
            if overlap {
                facts.apply(1_000, request.clone());
            }
            facts.apply(1_000, automatic.clone());
            if !overlap {
                facts.apply(1_000, request.clone());
            }
            for at in [1_000, 3_000] {
                let seat = facts.seat(at);
                assert_eq!(seat.kind, SeatKind::NeedsAnswer);
                assert!(seat.needs_you);
                let ask = seat.ask.unwrap();
                assert_eq!((ask.count, ask.since), (1, 250));
                assert_eq!(facts.attention_id(at), id);
            }
            let mut quick = facts.clone();
            quick.apply(1_500, SeatEvent::Record(json!({"type":"permission_resolved","wait_ms":500})));
            assert_eq!(quick.seat(3_000).kind, SeatKind::Working);
            facts.apply(4_000, SeatEvent::Record(json!({"type":"permission_resolved","wait_ms":3_000})));
            assert_eq!(facts.seat(4_000).kind, SeatKind::Working);
            assert_eq!(facts.seat(4_000).turn_waited_ms, 3_750);
            facts.apply(4_100, SeatEvent::Screen { approval: false });
            assert!(!facts.seat(6_000).needs_you);
        }
    }

    #[test]
    fn a_screen_only_approval_survives_a_late_start_and_unrelated_tool_outputs() {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.apply(250, SeatEvent::Screen { approval: true });
        let mut confirmed = facts.clone();
        confirmed.apply(500, approval(None, 200));
        for pending in [&mut facts, &mut confirmed] {
            pending.apply(1_000, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"task_started"}})));
            assert_eq!(pending.seat(1_000).kind, SeatKind::NeedsAnswer);
            for t in 1_001..=1_020 {
                pending.apply(t, SeatEvent::Record(json!({"type":"response_item","payload":{
                    "type":"function_call_output","call_id":"other"
                }})));
                assert_eq!(pending.seat(t).ask.unwrap().since, 250);
            }
        }
        let mut aborted = facts.clone();
        aborted.apply(2_000, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"turn_aborted"}})));
        assert_eq!(aborted.seat(2_000).kind, SeatKind::Ended);
        facts.apply(2_000, SeatEvent::Screen { approval: false });
        assert_eq!(facts.seat(2_000).kind, SeatKind::Working);
    }

    #[test]
    fn a_hidden_codex_approval_waits_for_its_own_call_to_finish() {
        let tool = |kind: &str, id: &str| SeatEvent::Record(json!({
            "type":"response_item","payload":{"type":kind,"call_id":id,"name":"exec_command"}
        }));
        for (hooked, screen) in [(false, true), (true, true), (true, false)] {
            let mut facts = TurnFacts::new(SeatCli::Codex);
            facts.apply(0, SeatEvent::Conversation("parallel".into()));
            facts.apply(100, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"task_started"}})));
            facts.apply(200, tool("function_call", "running"));
            facts.apply(300, tool("function_call", "waiting"));
            if hooked {
                let mut named = facts.clone();
                named.apply(400, SeatEvent::Hook(SeatHook {
                    event: "PermissionRequest".into(),
                    tool_use_id: Some("waiting".into()),
                    ..SeatHook::default()
                }));
                if screen {
                    named.apply(500, SeatEvent::Screen { approval: true });
                }
                named.apply(2_000, tool("function_call_output", "waiting"));
                named.finish_codex_read(false);
                assert_eq!(named.seat(2_000).kind, SeatKind::Working);
            }
            let mut unknown = facts.clone();
            unknown.apply(350, tool("function_call_output", "running"));
            unknown.apply(360, tool("function_call_output", "waiting"));
            unknown.finish_codex_read(true);
            for state in [&mut facts, &mut unknown] {
                if hooked {
                    state.apply(400, approval(None, 400));
                }
                if screen {
                    state.apply(500, SeatEvent::Screen { approval: true });
                }
                let id = state.attention_id(1_500).unwrap();
                state.apply(2_000, tool("function_call_output", "running"));
                state.finish_codex_read(false);
                assert_eq!(state.seat(2_000).kind, SeatKind::NeedsAnswer);
                assert_eq!(state.attention_id(2_000), Some(id));
            }

            unknown.apply(2_100, tool("custom_tool_call", "new"));
            unknown.apply(2_200, tool("custom_tool_call_output", "new"));
            unknown.finish_codex_read(false);
            assert!(unknown.seat(2_200).needs_you);
            unknown.apply(2_300, SeatEvent::Screen { approval: false });
            assert_eq!(unknown.seat(2_300).kind, SeatKind::Working);

            let mut visible = facts.clone();
            visible.apply(2_500, SeatEvent::Screen { approval: true });
            visible.apply(2_600, SeatEvent::Screen { approval: false });
            assert!(!visible.seat(2_600).needs_you);
            facts.apply(3_000, tool("function_call_output", "waiting"));
            facts.finish_codex_read(false);
            assert_eq!(facts.seat(3_000).kind, SeatKind::Working);
            assert!(!facts.seat(3_000).needs_you);
        }
    }

    #[test]
    fn the_first_hook_can_identify_a_childs_approval_already_on_screen() {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.apply(0, SeatEvent::Conversation("talk".into()));
        facts.apply(1_000, SeatEvent::Screen { approval: true });
        let id = facts.attention_id(1_000);
        facts.apply(2_500, approval(Some("helper"), 900));
        assert_eq!(facts.asking_children(), BTreeSet::from(["helper".to_string()]));
        assert_eq!(facts.seat(3_000).ask.unwrap().count, 1);
        assert_eq!(facts.attention_id(3_000), id);
        facts.apply(4_000, SeatEvent::Screen { approval: false });
        assert!(facts.seat(9_000).ask.is_none());
    }

    /// Codex wrote this at `at`. It can be read much later.
    fn event(kind: &str, at: i64) -> SeatEvent {
        let written = chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339();
        SeatEvent::Record(json!({"timestamp":written,"type":"event_msg","payload":{"type":kind}}))
    }

    fn at_work(started: i64) -> TurnFacts {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.apply(0, SeatEvent::Conversation("talk".into()));
        facts.apply(0, SeatEvent::Hook(SeatHook { event: "UserPromptSubmit".into(), ..SeatHook::default() }));
        facts.apply(started, event("task_started", started));
        facts
    }

    const SHOWN: SeatEvent = SeatEvent::Screen { approval: true };
    const GONE: SeatEvent = SeatEvent::Screen { approval: false };

    #[test]
    fn a_prompt_that_no_hook_tells_of_is_taken_from_the_screen() {
        let mut facts = at_work(1_000);
        facts.apply(5_000, SHOWN);
        assert_eq!(facts.seat(6_000).kind, SeatKind::Working, "its hook may be late");
        let ask = facts.seat(6_500).ask.unwrap();
        assert_eq!((ask.kind, ask.since, ask.count), (SeatAskKind::Approval, 5_000, 1));
        assert!(facts.relies_on_screen());
        let mut hooked = facts.clone();
        hooked.apply(5_300, approval(None, 4_800));
        assert_eq!(hooked.seat(5_800).ask.unwrap().count, 1, "a second after its hook, as always");
        for mut answered in [facts, hooked] {
            answered.apply(8_000, GONE);
            assert_eq!(answered.seat(20_000).kind, SeatKind::Working);
            assert!(!answered.relies_on_screen(), "hooks tell of the next one");
        }
    }

    #[test]
    fn the_question_about_a_plan_stays_open_whichever_is_read_first() {
        for (hooked, screen_first) in [(true, true), (true, false), (false, true), (false, false)] {
            let mut facts = at_work(1_000);
            facts.hooked = hooked;
            let shown = |facts: &mut TurnFacts, at: i64| facts.apply(at, SHOWN);
            if screen_first {
                shown(&mut facts, 9_300);
            }
            facts.apply(9_900, event("task_complete", 9_200));
            assert!(facts.relies_on_screen());
            if !screen_first {
                shown(&mut facts, 10_000);
            }
            let seat = facts.seat(10_000);
            assert_eq!((seat.kind, seat.ask.unwrap().count), (SeatKind::NeedsAnswer, 1), "{hooked} {screen_first}");
            facts.apply(15_000, GONE);
            assert_eq!(facts.seat(15_000).kind, SeatKind::Ended);
        }
    }

    #[test]
    fn a_reply_that_is_over_leaves_none_of_its_own_approvals() {
        for hooked in [true, false] {
            let mut facts = at_work(1_000);
            if hooked {
                facts.apply(3_000, approval(None, 3_000));
            }
            facts.apply(3_100, SHOWN);
            for kind in ["turn_aborted", "task_started"] {
                let mut next = facts.clone();
                next.apply(9_000, event(kind, 8_500));
                assert_eq!(next.seat(20_000).ask, None, "{hooked} {kind}");
                assert!(!next.seen_on_screen(false));
                // The clear of the old prompt says nothing about a new one.
                next.apply(9_100, approval(None, 9_050));
                next.apply(9_200, GONE);
                assert_eq!(next.seat(20_000).ask.unwrap().since, 9_050, "{hooked} {kind}");
            }
        }
    }

    #[test]
    fn a_hook_that_comes_before_the_row_of_its_reply_is_not_lost() {
        let mut facts = at_work(1_000);
        facts.apply(8_000, approval(None, 7_900));
        let mut ended = facts.clone();
        facts.apply(8_600, event("task_started", 7_000));
        assert_eq!(facts.seat(9_000).ask.unwrap().since, 7_900);
        ended.apply(8_600, event("task_complete", 6_000));
        ended.apply(8_600, event("task_started", 7_000));
        assert_eq!(ended.seat(9_000).ask.unwrap().since, 7_900);
    }

    #[test]
    fn the_end_of_the_last_prompt_in_a_row_ends_all_of_them() {
        let mut facts = at_work(1_000);
        facts.apply(2_000, approval(None, 2_000));
        facts.apply(2_100, SHOWN);
        // The next one takes its place at once, so no window tells of the change.
        facts.apply(6_000, approval(None, 6_000));
        let mut early = facts.clone();
        early.apply(6_500, GONE);
        assert_eq!(early.seat(7_000).ask.unwrap().since, 6_000, "it is not on the screen yet");
        facts.apply(9_000, GONE);
        assert_eq!(facts.seat(9_000).ask, None);

        // The same behind the prompt of a subagent.
        let mut facts = at_work(1_000);
        facts.apply(2_000, approval(Some("helper"), 2_000));
        facts.apply(2_100, SHOWN);
        facts.apply(3_000, approval(None, 3_000));
        facts.apply(9_000, GONE);
        assert_eq!(facts.seat(9_000).ask, None);
    }

    #[test]
    fn what_was_answered_before_the_record_was_read_does_not_ask_again() {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.apply(0, SeatEvent::Conversation("talk".into()));
        facts.apply(1_000, event("task_started", 1_000));
        facts.apply(9_000, event("task_complete", 9_000));
        // What came while nobody had read these rows yet.
        for reported in [approval(None, 3_000), SHOWN] {
            facts.apply(3_100, reported);
            assert_eq!(facts.seat(20_000).kind, SeatKind::Ended);
        }
        facts.apply(9_100, SHOWN);
        assert_eq!(facts.seat(9_100).kind, SeatKind::NeedsAnswer);
    }

    #[test]
    fn a_screen_is_awaited_until_it_shows_what_a_hook_told() {
        let mut facts = at_work(1_000);
        assert!(!facts.relies_on_screen() && !facts.awaits_screen(2_000));
        facts.apply(2_000, approval(None, 2_000));
        assert!(facts.relies_on_screen() && facts.awaits_screen(2_500));
        assert!(!facts.awaits_screen(10_000), "it was read often enough");
        facts.apply(2_600, SHOWN);
        assert!(facts.relies_on_screen() && !facts.awaits_screen(2_600));
        facts.apply(4_000, GONE);
        assert!(!facts.relies_on_screen());
    }

    #[test]
    fn a_screen_is_read_while_an_mcp_server_may_ask() {
        for (server, tool, script) in [
            (Some("mcp__browser"), "js", None),
            (None, "mcp__browser__js", None),
            (Some("codex_settings"), "update", None),
            (None, "exec", Some("const page = await tools.mcp__browser__js({ code });")),
            (None, "exec", Some("await tools.codex_settings__update({ settings });")),
            (None, "exec", Some("await tools.exec_command({ cmd: 'dir' });")),
        ] {
            let row = |kind: &str| {
                SeatEvent::Record(json!({"type":"response_item","payload":{"type":kind,"name":tool,"namespace":server,"input":script,"call_id":"call"}}))
            };
            let mut facts = at_work(1_000);
            facts.apply(2_000, row("function_call"));
            assert_eq!(facts.relies_on_screen(), !script.is_some_and(|script| script.contains("dir")), "{tool} {script:?}");
            facts.apply(5_000, SHOWN);
            assert_eq!(facts.seat(6_500).kind, SeatKind::NeedsAnswer);
            facts.apply(8_000, GONE);
            facts.apply(9_000, row("function_call_output"));
            assert!(!facts.relies_on_screen());
            assert_eq!(facts.seat(9_000).kind, SeatKind::Working);
        }
    }

    /// A call that asks two questions without waiting for the answers.
    fn asks_two(call: &str) -> SeatEvent {
        let questions = json!({"questions":[{"title":"first"},{"title":"second"}]}).to_string();
        SeatEvent::Record(json!({"type":"response_item","payload":{
            "type":"function_call","name":"request_user_input_async","call_id":call,"arguments":questions
        }}))
    }

    fn said(text: &str) -> SeatEvent {
        SeatEvent::Record(json!({"type":"event_msg","payload":{
            "type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":text}]}
        }}))
    }

    /// Codex 0.180 records an answer like this.
    fn answers(to: &[(&str, u64)]) -> String {
        let id = |(call, number): &(&str, u64)| json!(["request_user_input_async", call, number]).to_string();
        let list: Vec<_> = to.iter().map(|to| json!({"answer":"x","question":"y","questionItemId":id(to)})).collect();
        format!("<send_user_message_question_reply>\n{}\n</send_user_message_question_reply>", json!(list))
    }

    #[test]
    fn a_question_stays_open_until_all_of_its_call_are_answered() {
        let one = answers(&[("call", 0)]);
        let two = answers(&[("call", 1)]);
        let whole = r#"<send_user_message_question_reply>{"answer":"x","question":"y","questionItemId":"call"}</send_user_message_question_reply>"#;
        for (texts, left) in [
            (vec![one.clone()], 2),
            (vec![one.clone(), one.clone()], 2),
            (vec![one.clone(), two.clone()], 1),
            (vec![answers(&[("call", 0), ("call", 1)])], 1),
            (vec![answers(&[("call", 0), ("other", 0)]), two.clone(), answers(&[("other", 1)])], 0),
            (vec![format!("# Context from my IDE setup:\nopen files\n## My request for Codex:\n{one}\n")], 2),
            (vec![whole.to_string()], 1),
            // Whatever else the user writes, Codex takes its questions off the screen.
            (vec!["go on".to_string()], 0),
            (vec![format!("{one} and go on")], 0),
            (vec![one.replace('[', "(")], 0),
            (vec![answers(&[("unknown", 0)])], 0),
        ] {
            let mut facts = at_work(1_000);
            facts.apply(2_000, asks_two("call"));
            facts.apply(2_500, asks_two("other"));
            assert_eq!(facts.seat(4_000).ask.unwrap().count, 2);
            for text in &texts {
                facts.apply(5_000, said(text));
            }
            let seat = facts.seat(6_000);
            assert_eq!(seat.ask.as_ref().map_or(0, |ask| ask.count), left, "{texts:?}");
            assert_eq!(ui_state(&seat), UiSessionState::Working);
        }
    }

    #[test]
    fn a_reply_that_ends_takes_its_questions_off_the_screen() {
        let failed = |info: &str| json!({"type":"task_complete","error":{"codex_error_info":info}});
        for (payload, kind) in [
            (json!({"type":"task_complete","last_agent_message":"done"}), SeatKind::Ended),
            (json!({"type":"turn_aborted","reason":"interrupted"}), SeatKind::Ended),
            (failed("other"), SeatKind::Error),
            (failed("usage_limit_exceeded"), SeatKind::Limit),
        ] {
            let mut facts = at_work(1_000);
            facts.apply(2_000, asks_two("call"));
            facts.apply(3_000, approval(Some("child"), 3_000));
            facts.apply(9_000, SeatEvent::Record(json!({"type":"event_msg","payload":payload})));
            assert_eq!(facts.seat(9_000).ask.map(|ask| (ask.kind, ask.count)), Some((SeatAskKind::Approval, 1)));
            facts.apply(10_000, SeatEvent::ChildAnswered { id: "child".into(), at: 10_000 });
            let seat = facts.seat(10_000);
            assert_eq!((seat.kind, seat.ask), (kind, None));
        }
    }

    #[test]
    fn an_approval_that_never_came_is_not_waited_for_but_can_still_come() {
        let row = |kind: &str| SeatEvent::Record(json!({"type":"response_item","payload":{"type":kind,"name":"exec","call_id":"call"}}));
        let mut facts = at_work(1_000);
        facts.apply(1_500, row("custom_tool_call"));
        let hook = SeatHook { event: "PermissionRequest".into(), fired_at: Some(2_000), tool_use_id: Some("call".into()), ..SeatHook::default() };
        facts.apply(2_000, SeatEvent::Hook(hook));
        assert!(facts.awaits_screen(9_999) && !facts.missed_on_screen(9_999), "the hooks may still be at work");
        assert!(!facts.awaits_screen(10_000) && facts.missed_on_screen(10_000));
        let mut shown = facts.clone();
        shown.apply(3_000, SHOWN);
        assert!(!shown.missed_on_screen(60_000), "it is on the screen");

        facts.apply(10_000, GONE);
        assert_eq!(facts.seat(10_000).kind, SeatKind::Working);
        assert!(!facts.missed_on_screen(60_000) && facts.relies_on_screen(), "another hook may be slower");
        facts.apply(20_000, SHOWN);
        assert_eq!(facts.seat(21_500).kind, SeatKind::NeedsAnswer);
        facts.apply(30_000, GONE);
        facts.apply(31_000, row("custom_tool_call_output"));
        assert!(!facts.relies_on_screen());
    }

    #[test]
    fn approving_a_long_command_leaves_only_the_async_question_and_allows_text() {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.apply(1_000, SeatEvent::Record(json!({"type":"event_msg","payload":{"type":"task_started"}})));
        facts.apply(2_000, SeatEvent::Record(json!({"type":"response_item","payload":{
            "type":"function_call","name":"request_user_input_async","call_id":"question"
        }})));
        facts.apply(3_000, approval(None, 3_000));
        facts.apply(3_100, SeatEvent::Screen { approval: true });
        let open = facts.seat(4_500);
        let asked = open.ask.as_ref().unwrap();
        assert_eq!((asked.count, asked.since, asked.newest), (2, 2_000, 3_000));
        assert_eq!(ui_state(&open), UiSessionState::Waiting);

        facts.apply(5_000, SeatEvent::Screen { approval: false });
        for now in [5_000, 125_000] {
            let seat = facts.seat(now);
            let ask = seat.ask.as_ref().unwrap();
            assert_eq!((ask.kind, ask.count, ask.blocking), (SeatAskKind::Input, 1, false));
            assert_eq!(ui_state(&seat), UiSessionState::Working);
            assert_eq!(seat.turn_waited_ms, 2_000);
        }
    }

    #[test]
    fn a_late_screen_change_or_hook_cannot_answer_or_reopen_a_childs_approval() {
        let mut facts = TurnFacts::new(SeatCli::Codex);
        facts.wall_ahead = 60_000;
        facts.apply(1_000, approval(Some("first"), 1_000));
        facts.apply(1_100, SeatEvent::Screen { approval: true });
        facts.apply(1_200, approval(Some("other"), 1_200));
        facts.apply(3_000, SeatEvent::ChildAnswered { id: "first".into(), at: 2_500 });
        facts.apply(3_100, SeatEvent::Screen { approval: false });
        facts.apply(3_200, approval(Some("first"), 1_000));
        assert_eq!(facts.asking_children(), BTreeSet::from(["other".to_string()]));

        facts.apply(4_000, approval(Some("first"), 4_000));
        assert_eq!(facts.seat(5_000).ask.unwrap().count, 2);
    }
}
