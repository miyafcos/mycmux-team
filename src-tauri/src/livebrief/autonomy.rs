//! Turn boundaries, current-process tools and work that can resume Claude.
//! Unknown records and incomplete history never invent a completed session.
use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::adapter::{claude_user_starts_turn, parse_timestamp};

const EXPIRY_GRACE_MS: i64 = 60_000;
// The same one-minute wall-clock correction rule used by delegation observations.
const EVENT_CLOCK_ROLLBACK_MS: i64 = 60_000;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum TurnState {
    #[default]
    Unknown,
    Idle,
    Active,
    Complete,
    Error,
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum BackgroundState {
    #[default]
    Known,
    Unknown,
}

/// Display only. No command text, identifiers or scheduled wakeups cross this boundary.
#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct RunningBackground {
    pub command: usize,
    pub agent: usize,
    pub monitor: usize,
    #[serde(default)]
    pub partial: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionAutonomy {
    pub turn_state: TurnState,
    pub open_tool_count: usize,
    pub armed_background_count: usize,
    #[serde(default)]
    pub running_background: RunningBackground,
    #[serde(default)]
    pub background_state: BackgroundState,
    #[serde(default)]
    pub pending_notification_count: usize,
    #[serde(default)]
    pub turn_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notification_turn_started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_work_started_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BackgroundKind {
    Command,
    Agent,
    Monitor,
    Wakeup,
}

// Only a local start can establish notification delivery in this conversation.
// Inherited work can count for the badge after the process is verified.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum BackgroundStart {
    Local,
    Inherited,
    Continued,
    Unverified,
}

#[derive(Clone, Debug)]
struct BackgroundWork {
    started_at: i64,
    expires_at: Option<i64>,
    kind: BackgroundKind,
    origin: BackgroundStart,
}

impl BackgroundWork {
    fn alive(&self, now: i64, start: Option<i64>) -> bool {
        current(self.started_at, start) && self.expires_at.is_none_or(|expiry| now <= expiry)
    }
}

#[derive(Clone, Debug)]
struct PendingNotification {
    task_id: String,
    // Saved before the terminal enqueue removes its task. Only the first
    // matching delivery may use this evidence.
    source_started_at: Option<i64>,
    delivery_id: Option<String>,
    // An anonymous duplicate remove cannot establish a definite delivery ID.
    provisional_remove_id: Option<String>,
    content: String,
    at: i64,
    ordinal: u64,
    user_delivered: bool,
    absorbed_delivered: bool,
    // A dequeue is queue handoff to a user record, not proof of model delivery.
    dequeued: bool,
    // Enqueues after the first receipt cannot be that receipt's second route.
    delivery_boundary: Option<u64>,
}

impl PendingNotification {
    fn delivered(&self) -> bool {
        self.user_delivered || self.absorbed_delivered
    }
}

#[derive(Clone, Debug)]
pub struct AutonomyTracker {
    turn: TurnState,
    turn_at: Option<i64>,
    turn_started_at: Option<i64>,
    notification_source_at: Option<i64>,
    open_tools: HashMap<String, i64>,
    tool_inputs: HashMap<String, (String, Value)>,
    background: HashMap<String, BackgroundWork>,
    // Codex reports individual children, not a complete inventory of jobs.
    codex_children: HashMap<String, i64>,
    background_known: bool,
    first_record_at: Option<i64>,
    // Unlike a missing head, a skipped line can be inside the current process.
    skipped_background_records: bool,
    first_record_after_gap: Option<i64>,
    pending_notifications: Vec<PendingNotification>,
    // Keep delivery proof with each enqueue, including IDs first seen on remove.
    next_notification_ordinal: u64,
    last_event_at: Option<i64>,
    // Raw time of a meaningful record decoded since the last poll, including
    // a smaller time after rollback. last_event_at alone holds the anchor.
    pending_source_event_at: Option<i64>,
}

impl Default for AutonomyTracker {
    fn default() -> Self {
        Self {
            turn: TurnState::Idle,
            turn_at: None,
            turn_started_at: None,
            notification_source_at: None,
            open_tools: HashMap::new(),
            tool_inputs: HashMap::new(),
            background: HashMap::new(),
            codex_children: HashMap::new(),
            background_known: true,
            first_record_at: None,
            skipped_background_records: false,
            first_record_after_gap: None,
            pending_notifications: Vec::new(),
            next_notification_ordinal: 0,
            last_event_at: None,
            pending_source_event_at: None,
        }
    }
}

impl AutonomyTracker {
    pub fn mark_truncated_history(&mut self, has_background: bool) {
        self.turn = TurnState::Unknown;
        self.forget_unverified_jobs();
        if has_background {
            self.background_known = false;
        }
    }

    pub fn mark_background_gap(&mut self) {
        self.skipped_background_records = true;
        self.first_record_after_gap = None;
        self.forget_unverified_jobs();
    }

    fn forget_unverified_jobs(&mut self) {
        // A gap may have hidden a terminal record. Keep the existing fallback,
        // but require a new observation before displaying any pre-gap job.
        self.codex_children.clear();
        for work in self.background.values_mut() {
            work.origin = BackgroundStart::Unverified;
        }
        for notice in &mut self.pending_notifications {
            notice.source_started_at = None;
        }
    }

    pub fn snapshot(&self, now: i64, process_started_at: Option<i64>) -> SessionAutonomy {
        let turn_is_current = self
            .turn_at
            .is_none_or(|at| current(at, process_started_at));
        // If the available window predates process birth, it includes the whole
        // current process. Otherwise end_turn proves nothing about omitted work.
        let background_known = self.background_known
            || process_started_at
                .zip(self.first_record_at)
                .is_some_and(|(start, first)| start > first);
        // Old unpaired tool calls can outlive their turn. Queued wakeups
        // are not running tasks. Neither can supersede a completion notice.
        let tools = self.open_tools.values().copied().filter(|at| {
            self.turn == TurnState::Active
                && turn_is_current
                && current(*at, process_started_at)
                && self.turn_started_at.is_some_and(|start| *at >= start)
        });
        let mut latest_work_started_at = tools.max();
        let mut armed_background_count = 0;
        let gap_in_process = self.skipped_background_records
            && self.first_record_after_gap.is_none_or(|at| current(at, process_started_at));
        let mut running_background = RunningBackground {
            partial: !background_known || gap_in_process || !self.codex_children.is_empty(),
            ..Default::default()
        };
        for work in self
            .background
            .values()
            .filter(|work| work.alive(now, process_started_at))
        {
            armed_background_count += 1;
            if work.kind != BackgroundKind::Wakeup {
                latest_work_started_at = latest_work_started_at.max(Some(work.started_at));
            }
            if matches!(work.origin, BackgroundStart::Local | BackgroundStart::Continued) {
                match work.kind {
                    BackgroundKind::Command => running_background.command += 1,
                    BackgroundKind::Agent => running_background.agent += 1,
                    BackgroundKind::Monitor => running_background.monitor += 1,
                    BackgroundKind::Wakeup => {}
                }
            } else if work.kind != BackgroundKind::Wakeup {
                running_background.partial = true;
            }
        }
        running_background.agent += self
            .codex_children
            .values()
            .filter(|at| current(**at, process_started_at))
            .count();
        SessionAutonomy {
            latest_work_started_at,
            turn_state: if turn_is_current {
                self.turn
            } else {
                TurnState::Idle
            },
            open_tool_count: self
                .open_tools
                .values()
                .filter(|at| current(**at, process_started_at))
                .count(),
            armed_background_count,
            running_background,
            background_state: if background_known {
                BackgroundState::Known
            } else {
                BackgroundState::Unknown
            },
            pending_notification_count: self
                .pending_notifications
                .iter()
                .filter(|notice| current(notice.at, process_started_at) && !notice.delivered())
                .count(),
            turn_started_at: self
                .turn_started_at
                .filter(|at| current(*at, process_started_at)),
            notification_turn_started_at: self.turn_started_at.filter(|_| {
                self.turn == TurnState::Active
                    && turn_is_current
                    && self
                        .notification_source_at
                        .is_some_and(|at| current(at, process_started_at))
            }),
        }
    }

    pub fn last_event_at(&self) -> Option<i64> {
        self.last_event_at
    }

    pub fn record_activity(&mut self, at: i64) {
        self.pending_source_event_at = Some(at);
        self.last_event_at = Some(self.last_event_at.map_or(at, |prior| prior.max(at)));
    }

    pub fn event_clock_needs_rebase(&self, now: i64) -> bool {
        self.last_event_at.is_some_and(|at| at.saturating_sub(now) >= EVENT_CLOCK_ROLLBACK_MS)
    }

    fn rebase_event_clock(&mut self, now: i64) {
        if self.event_clock_needs_rebase(now) {
            // If a new record was decoded on the corrected clock before this
            // poll, retain its actual event time; otherwise start at this poll.
            self.last_event_at = Some(self.pending_source_event_at.filter(|at| *at <= now).unwrap_or(now));
        }
        self.pending_source_event_at = None;
    }

    pub(super) fn preserve_background_gap(&mut self, previous: &Self, start: Option<i64>) {
        // A gap found during replay is newer. For a gap at the old tail, the
        // first record in the new conversation can bound it for a later restart.
        if previous.skipped_background_records && !self.skipped_background_records {
            self.skipped_background_records = true;
            self.first_record_after_gap = previous.first_record_after_gap
                .or_else(|| self.first_record_at.filter(|at| current(*at, start)));
        }
    }

    pub(super) fn confirm_continuing_background(&mut self) {
        for work in self.background.values_mut() {
            if work.origin == BackgroundStart::Inherited {
                work.origin = BackgroundStart::Continued;
            }
        }
    }

    // Called before decoding the replacement window, never after it.
    pub fn inherit_current_work(&mut self, previous: &Self, now: i64, start: Option<i64>) {
        for (id, work) in &previous.background {
            if work.alive(now, start) {
                self.background.insert(
                    id.clone(),
                    BackgroundWork {
                        origin: match work.origin {
                            BackgroundStart::Local | BackgroundStart::Continued => BackgroundStart::Inherited,
                            _ => BackgroundStart::Unverified,
                        },
                        ..work.clone()
                    },
                );
            }
        }
        for (id, at) in &previous.open_tools {
            if current(*at, start) {
                self.open_tools.insert(id.clone(), *at);
                if let Some(input) = previous.tool_inputs.get(id) {
                    self.tool_inputs.insert(id.clone(), input.clone());
                }
            }
        }
        self.pending_notifications.extend(
            previous
                .pending_notifications
                .iter()
                .filter(|notice| current(notice.at, start))
                .cloned()
                .map(|mut notice| {
                    notice.source_started_at = None;
                    notice
                }),
        );
        self.next_notification_ordinal = previous.next_notification_ordinal;
        if !previous.background_known
            && previous
                .first_record_at
                .is_none_or(|first| start.is_none_or(|s| s <= first))
        {
            self.background_known = false;
        }
    }

    pub fn prune(&mut self, now: i64, start: Option<i64>) {
        self.rebase_event_clock(now);
        self.background.retain(|_, work| work.alive(now, start));
        self.codex_children.retain(|_, at| current(*at, start));
        self.open_tools.retain(|_, at| current(*at, start));
        self.tool_inputs
            .retain(|id, _| self.open_tools.contains_key(id));
        self.pending_notifications
            .retain(|notice| current(notice.at, start));
        if self.turn_at.is_some_and(|at| !current(at, start)) {
            self.turn = TurnState::Idle;
            self.turn_at = None;
            self.turn_started_at = None;
        }
        if start
            .zip(self.first_record_at)
            .is_some_and(|(start, first)| start > first)
        {
            self.background_known = true;
        }
    }

    #[cfg(test)]
    pub fn retained_background_count(&self) -> usize {
        self.background.len()
    }

    pub fn observe(&mut self, provider: &str, value: &Value, at: i64, recorded: bool) {
        if value.get("isSidechain").and_then(Value::as_bool) == Some(true) {
            return;
        }
        if self.skipped_background_records && recorded {
            self.first_record_after_gap.get_or_insert(at);
        }
        self.first_record_at = Some(self.first_record_at.map_or(at, |first| first.min(at)));
        let changed = match provider {
            "claude" => self.claude(value, at, recorded),
            "codex" => self.codex(value, at, recorded),
            "grok" => self.grok(value, at),
            _ => false,
        };
        if changed {
            self.record_activity(at);
        }
    }

    fn begin(&mut self, at: i64, explicit: bool) {
        if explicit || self.turn != TurnState::Active {
            self.turn_started_at = Some(at);
            self.notification_source_at = None;
        }
        self.turn = TurnState::Active;
        self.turn_at = Some(at);
    }

    fn begin_notification(&mut self, at: i64, explicit: bool, source: Option<i64>) {
        let newer = self.turn_at.is_some_and(|prior| at > prior);
        let continuing = self.turn == TurnState::Active && self.notification_source_at.is_some();
        // A fresh user delivery can follow a Done hook before the preceding
        // turn's end reaches the transcript. Duplicate routes have no source.
        let next_delivery = continuing && explicit && newer && source.is_some();
        let resumed = self.turn == TurnState::Complete && newer;
        self.begin(at, explicit && (!continuing || next_delivery));
        if resumed || next_delivery {
            self.notification_source_at = source;
        }
    }

    fn finish(&mut self, at: i64) -> bool {
        if self.turn == TurnState::Complete {
            return false; // A late turn_duration is the same completion.
        }
        self.turn = TurnState::Complete;
        self.turn_at = Some(at);
        true
    }

    fn abort(&mut self, at: i64) {
        self.finish(at);
        self.open_tools.clear();
        self.tool_inputs.clear();
        self.pending_notifications.clear();
    }

    fn close_tool(&mut self, id: &str, at: i64) -> bool {
        let _ = at;
        self.open_tools.remove(id).is_some()
    }

    // Only the end of a Grok turn is read. Nothing here marks one as running,
    // so an end that was never recorded cannot leave a tab working.
    fn grok(&mut self, value: &Value, at: i64) -> bool {
        let update = value.pointer("/params/update").unwrap_or(value);
        match string(update, "sessionUpdate") {
            Some("turn_completed") => {
                // A background command's wake is not the end of a turn.
                let wake = string(update, "prompt_id")
                    .or_else(|| string(update, "promptId"))
                    .is_some_and(|id| id.starts_with("task-completed-"));
                !wake && self.finish(at)
            }
            Some("user_message_chunk" | "agent_message_chunk" | "tool_call")
                if self.turn == TurnState::Complete =>
            {
                self.turn = TurnState::Idle;
                self.turn_at = Some(at);
                true
            }
            _ => false,
        }
    }

    fn codex(&mut self, value: &Value, at: i64, recorded: bool) -> bool {
        let payload = value.get("payload").unwrap_or(value);
        match (string(value, "type"), string(payload, "type")) {
            (Some("event_msg"), Some("item_completed"))
                if payload.pointer("/item/type").and_then(Value::as_str)
                    == Some("SubAgentActivity") =>
            {
                let item = &payload["item"];
                if let Some(id) = string(item, "agent_thread_id")
                    .filter(|id| Some(*id) != string(payload, "thread_id"))
                {
                    match string(item, "kind") {
                        Some("started") if recorded => {
                            self.codex_children.insert(id.to_owned(), at);
                        }
                        Some("completed" | "failed" | "stopped" | "interrupted" | "cancelled") => {
                            self.codex_children.remove(id);
                        }
                        _ => {}
                    }
                }
                false // Do not advance the parent's turn or its activity clock.
            }
            (Some("event_msg"), Some("task_started")) => {
                self.begin(at, true);
                true
            }
            (Some("event_msg"), Some("task_complete")) => self.finish(at),
            (Some("event_msg"), Some("turn_aborted")) => {
                self.abort(at);
                true
            }
            (Some("response_item"), Some("function_call" | "custom_tool_call")) => {
                if let Some(id) = string(payload, "call_id") {
                    self.open_tools.insert(id.to_owned(), at);
                    self.begin(at, false);
                    true
                } else {
                    false
                }
            }
            (Some("response_item"), Some("function_call_output" | "custom_tool_call_output")) => {
                string(payload, "call_id").is_some_and(|id| self.close_tool(id, at))
            }
            _ => false,
        }
    }

    fn claude(&mut self, value: &Value, at: i64, recorded: bool) -> bool {
        let message = value.get("message").unwrap_or(value);
        match string(value, "type") {
            Some("system") if string(value, "subtype") == Some("turn_duration") => {
                // A duration after a failed turn or a resume marker is not a reply.
                match self.turn {
                    TurnState::Error => false,
                    TurnState::Idle if self.turn_at.is_some() => false,
                    _ => self.finish(at),
                }
            }
            Some("queue-operation") => {
                if string(value, "operation") == Some("dequeue") {
                    self.dequeue_notification(string(value, "content"), notification_delivery_id(value));
                    return false; // Handoff alone is neither delivery nor model activity.
                }
                if let Some(text) = string(value, "content") {
                    let enqueue = string(value, "operation") == Some("enqueue");
                    let absorbed = string(value, "operation") == Some("remove")
                        && string(value, "reason") == Some("absorbed_mid_turn");
                    let (changed, source) = self.notifications(
                        text,
                        at,
                        enqueue,
                        absorbed,
                        notification_delivery_id(value),
                        true,
                    );
                    if absorbed && text.contains("<task-notification>") {
                        let source =
                            source.filter(|_| recorded && is_task_notification(value, text));
                        self.begin_notification(at, false, source);
                        return true;
                    }
                    changed
                } else {
                    // dequeue hands off the message; it does not prove that the
                    // model has processed it. Keep it until user/absorption.
                    false
                }
            }
            Some("assistant") => {
                let api_error =
                    value.get("isApiErrorMessage").and_then(Value::as_bool) == Some(true);
                if api_error || claude_resume_placeholder(message) {
                    self.turn = if api_error {
                        TurnState::Error
                    } else {
                        self.turn_started_at = None;
                        TurnState::Idle
                    };
                    self.turn_at = Some(at);
                    self.open_tools.clear();
                    self.tool_inputs.clear();
                    return true;
                }
                let mut recognized = false;
                if let Some(parts) = message.get("content").and_then(Value::as_array) {
                    for part in parts {
                        if string(part, "type") == Some("tool_use") {
                            if let Some(id) = string(part, "id") {
                                self.open_tools.insert(id.to_owned(), at);
                                if let Some(tool) = string(part, "name") {
                                    self.tool_inputs.insert(
                                        id.to_owned(),
                                        (
                                            tool.to_owned(),
                                            part.get("input").cloned().unwrap_or(Value::Null),
                                        ),
                                    );
                                }
                                recognized = true;
                            }
                        } else if matches!(string(part, "type"), Some("text" | "thinking")) {
                            recognized = true;
                        }
                    }
                }
                let stop = string(message, "stop_reason");
                if stop == Some("end_turn")
                    || (self.turn == TurnState::Active
                        && self.notification_source_at.is_some()
                        && matches!(stop, Some("stop_sequence" | "max_tokens")))
                {
                    return self.finish(at);
                }
                if recognized {
                    self.begin(at, false);
                }
                recognized
            }
            Some("user") => {
                let mut recognized = false;
                let mut text = Vec::new();
                if let Some(content) = message.get("content").and_then(Value::as_str) {
                    text.push(content);
                } else if let Some(parts) = message.get("content").and_then(Value::as_array) {
                    for part in parts {
                        match string(part, "type") {
                            Some("text") => {
                                if let Some(content) = string(part, "text") {
                                    text.push(content);
                                }
                            }
                            Some("tool_result") => {
                                if let Some(id) = string(part, "tool_use_id") {
                                    self.close_tool(id, at);
                                    self.arm_result(
                                        id,
                                        value.get("toolUseResult"),
                                        part.get("is_error").and_then(Value::as_bool) == Some(true),
                                        at,
                                        recorded,
                                    );
                                    recognized = true;
                                }
                            }
                            _ => {}
                        }
                    }
                }
                if text.join("\n").trim_start().starts_with("[Request interrupted by user") {
                    self.abort(at);
                    return true;
                }
                let mut inputs = text
                    .into_iter()
                    .filter(|content| claude_user_starts_turn(value, content));
                if let Some(first) = inputs.next() {
                    // One model input may contain a notification and further text
                    // parts. All parts belong to the same parent turn.
                    let mut notification_input = false;
                    let mut delivered_source = None;
                    for content in std::iter::once(first).chain(inputs) {
                        let (_, source) = self.notifications(
                            content,
                            at,
                            false,
                            true,
                            notification_delivery_id(value),
                            false,
                        );
                        if is_task_notification(value, content) {
                            notification_input = true;
                            delivered_source = delivered_source.max(source);
                        }
                    }
                    if notification_input {
                        self.begin_notification(at, true, delivered_source.filter(|_| recorded));
                    } else {
                        self.begin(at, true);
                    }
                    recognized = true;
                }
                recognized
            }
            Some("tool_result") => {
                if let Some(id) =
                    string(value, "tool_use_id").or_else(|| string(value, "toolUseId"))
                {
                    self.close_tool(id, at);
                    self.arm_result(
                        id,
                        value.get("toolUseResult"),
                        value.get("is_error").and_then(Value::as_bool) == Some(true),
                        at,
                        recorded,
                    );
                    true
                } else {
                    false
                }
            }
            _ => false,
        }
    }

    fn arm_result(
        &mut self,
        call_id: &str,
        result: Option<&Value>,
        failed: bool,
        at: i64,
        recorded: bool,
    ) {
        let tool = self.tool_inputs.remove(call_id);
        let Some(result) = result else { return };
        if failed
            || result.get("success").and_then(Value::as_bool) == Some(false)
            || result.get("error").is_some()
        {
            return;
        }
        let mut arm = |id: String, kind, expires_at| {
            self.background.insert(
                id,
                BackgroundWork {
                    started_at: at,
                    expires_at,
                    kind,
                    origin: if recorded { BackgroundStart::Local } else { BackgroundStart::Unverified },
                },
            );
        };
        if let Some(id) = string(result, "backgroundTaskId") {
            arm(id.to_owned(), BackgroundKind::Command, None);
        }
        if let Some(id) = string(result, "taskId") {
            if result.get("persistent").and_then(Value::as_bool).is_some() {
                let expiry = result
                    .get("timeoutMs")
                    .and_then(Value::as_i64)
                    .filter(|ms| *ms >= 0)
                    .map(|ms| at.saturating_add(ms).saturating_add(EXPIRY_GRACE_MS));
                arm(id.to_owned(), BackgroundKind::Monitor, expiry);
            }
        }
        if result.get("isAsync").and_then(Value::as_bool) == Some(true) {
            if let Some(id) = string(result, "agentId") {
                arm(id.to_owned(), BackgroundKind::Agent, None);
            }
        }
        if let Some(scheduled) = string(result, "scheduledFor").and_then(parse_timestamp) {
            arm(
                format!("wakeup:{call_id}"),
                BackgroundKind::Wakeup,
                Some(scheduled.saturating_add(EXPIRY_GRACE_MS)),
            );
        }
        if let Some((name, input)) = tool {
            if name == "TaskStop" {
                if let Some(id) =
                    string(result, "task_id").filter(|id| string(&input, "task_id") == Some(*id))
                {
                    let message = string(result, "message")
                        .unwrap_or_default()
                        .to_ascii_lowercase();
                    let stopped = result.get("stopped").and_then(Value::as_bool) == Some(true)
                        || result.get("success").and_then(Value::as_bool) == Some(true)
                        || (string(result, "task_type").is_some()
                            && (message.starts_with("successfully stopped")
                                || message.starts_with("successfully killed")));
                    if stopped {
                        self.background.remove(id);
                    }
                }
            }
            if name == "ScheduleWakeup"
                && result.get("stopped").and_then(Value::as_bool) == Some(true)
            {
                self.background
                    .retain(|_, work| work.kind != BackgroundKind::Wakeup);
            }
        }
    }

    fn dequeue_notification(&mut self, text: Option<&str>, delivery_id: Option<&str>) {
        let content = text.and_then(|text| text.split_once("<task-notification>"))
            .map(|(_, block)| super::sha256_hex(block.split("</task-notification>").next().unwrap_or(block).as_bytes()));
        let eligible = |notice: &PendingNotification| !notice.delivered() && !notice.dequeued
            && content.as_ref().is_none_or(|content| notice.content == *content)
            && (delivery_id.is_none() || notice.delivery_id.is_none() || notice.delivery_id.as_deref() == delivery_id);
        let identified = delivery_id.and_then(|id| self.pending_notifications.iter()
            .position(|notice| eligible(notice) && notice.delivery_id.as_deref() == Some(id)));
        if let Some(index) = identified.or_else(|| self.pending_notifications.iter().position(eligible)) {
            let notice = &mut self.pending_notifications[index];
            notice.dequeued = true;
            if notice.delivery_id.is_none() { notice.delivery_id = delivery_id.map(str::to_owned); }
            if let Some(delivery) = delivery_id {
                self.revoke_provisional_remove(index, delivery);
            }
        }
    }

    fn revoke_provisional_remove(&mut self, handoff: usize, delivery: &str) {
        let task = self.pending_notifications[handoff].task_id.clone();
        let content = self.pending_notifications[handoff].content.clone();
        for (index, notice) in self.pending_notifications.iter_mut().enumerate() {
            if index != handoff && notice.task_id == task && notice.content == content
                && notice.provisional_remove_id.as_deref() == Some(delivery)
            {
                notice.provisional_remove_id = None;
                // The old anonymous user receipt stays delivered. Only its
                // guessed second route is revoked by the definite handoff.
                notice.absorbed_delivered = false;
            }
        }
    }

    fn notifications(
        &mut self,
        text: &str,
        at: i64,
        enqueue: bool,
        delivered: bool,
        delivery_id: Option<&str>,
        absorbed: bool,
    ) -> (bool, Option<i64>) {
        let mut changed = false;
        let mut delivered_source = None;
        for rest in text.split("<task-notification>").skip(1) {
            let block = rest.split("</task-notification>").next().unwrap_or(rest);
            let Some(id) = tag(block, "task-id") else {
                continue;
            };
            let known = self.background.contains_key(id)
                || self
                    .pending_notifications
                    .iter()
                    .any(|notice| notice.task_id == id);
            let content = super::sha256_hex(block.as_bytes());
            let terminal = matches!(
                tag(block, "status"),
                Some("completed" | "killed" | "failed" | "stopped")
            );
            let source = self
                .background
                .get(id)
                .filter(|work| {
                    terminal
                        && rest.contains("</task-notification>")
                        && work.origin == BackgroundStart::Local
                        && work.kind != BackgroundKind::Wakeup
                        && work.started_at <= at
                        && work.alive(at, None)
                })
                .map(|work| work.started_at);
            if enqueue
                && known
                && !self.pending_notifications.iter().any(|notice| {
                    notice.task_id == id
                        && notice.content == content
                        && delivery_id.is_some()
                        && notice.delivery_id.as_deref() == delivery_id
                })
            {
                self.pending_notifications.push(PendingNotification {
                    task_id: id.to_owned(),
                    source_started_at: source,
                    delivery_id: delivery_id.map(str::to_owned),
                    provisional_remove_id: None,
                    content: content.clone(),
                    at,
                    ordinal: self.next_notification_ordinal,
                    user_delivered: false,
                    absorbed_delivered: false,
                    dequeued: false,
                    delivery_boundary: None,
                });
                self.next_notification_ordinal += 1;
                changed = true;
            }
            if terminal {
                changed |= self.background.remove(id).is_some();
            }
            if delivered {
                delivered_source = delivered_source.max(source);
                let same_content = |notice: &PendingNotification| {
                    notice.task_id == id && notice.content == content
                };
                let identified = delivery_id.and_then(|delivery| {
                    self.pending_notifications.iter().position(|notice| {
                        same_content(notice) && notice.delivery_id.as_deref() == Some(delivery)
                    })
                });
                let pending = self.pending_notifications.iter().position(|notice| {
                    same_content(notice)
                        && !notice.delivered()
                        && (delivery_id.is_none()
                            || notice.delivery_id.is_none()
                            || notice.delivery_id.as_deref() == delivery_id)
                });
                // A pending dequeue supplies evidence for a later user handoff.
                // It does not identify an anonymous remove after that receipt.
                let handed_off = (!absorbed).then(|| self.pending_notifications.iter().position(|notice| {
                    same_content(notice) && !notice.delivered() && notice.dequeued
                        && (delivery_id.is_none() || notice.delivery_id.is_none() || notice.delivery_id.as_deref() == delivery_id)
                })).flatten();
                let provisional = delivery_id.and_then(|delivery| {
                    self.pending_notifications.iter().position(|notice| {
                        same_content(notice) && notice.provisional_remove_id.as_deref() == Some(delivery)
                    })
                });
                // K1: without a linking delivery ID, a later same-content remove
                // can be A's duplicate or B's first receipt. Keep possible B
                // pending rather than infer its delivery from A's dequeue alone.
                // Identified receipts and pending user handoffs still win. A
                // completed turn's existing 30-minute display safety net bounds
                // this uncertainty if B never gets a distinguishable receipt.
                let other_route = self.pending_notifications.iter().position(|notice| {
                    same_content(notice)
                        && notice.delivered()
                        && if absorbed {
                            !notice.absorbed_delivered
                        } else {
                            !notice.user_delivered
                        }
                        && (delivery_id.is_none()
                            || notice.delivery_id.is_none()
                            || notice.delivery_id.as_deref() == delivery_id)
                        && pending.is_none_or(|index| {
                            let pending = &self.pending_notifications[index];
                            pending.ordinal < notice.delivery_boundary.unwrap()
                        })
                });
                // L1: definite IDs still win over every handoff. A provisional
                // remove ID cannot shadow a later pending handoff with that ID.
                if let Some(index) = identified.or(handed_off).or(provisional).or(other_route).or(pending) {
                    let notice = &mut self.pending_notifications[index];
                    let was_delivered = notice.delivered();
                    if !was_delivered && notice.at <= at && rest.contains("</task-notification>") {
                        delivered_source = delivered_source.max(notice.source_started_at.take());
                    }
                    if notice.delivery_id.is_none() {
                        if (absorbed && other_route == Some(index)) || provisional == Some(index) {
                            notice.provisional_remove_id = delivery_id.map(str::to_owned);
                        } else {
                            notice.delivery_id = delivery_id.map(str::to_owned);
                        }
                    }
                    if absorbed {
                        notice.absorbed_delivered = true;
                    } else {
                        notice.user_delivered = true;
                    }
                    notice
                        .delivery_boundary
                        .get_or_insert(self.next_notification_ordinal);
                    changed |= !was_delivered;
                }
            }
        }
        (changed, delivered_source)
    }
}

fn is_task_notification(value: &Value, text: &str) -> bool {
    let origin = value.pointer("/origin/kind").and_then(Value::as_str);
    let turn_origin = string(value, "turnOrigin");
    if !matches!(origin, None | Some("task-notification"))
        || !matches!(turn_origin, None | Some("task_notification"))
    {
        return false;
    }
    let mut text = text.trim_start();
    // Only an explicitly tagged delivery can have injected text in front of
    // its XML. Ordinary prose quoting a task notification is not a receipt.
    if origin.is_some() || turn_origin.is_some() {
        while let Some(rest) = text.strip_prefix("<system-reminder>") {
            let Some((_, next)) = rest.split_once("</system-reminder>") else {
                return false;
            };
            text = next.trim_start();
        }
    }
    text.starts_with("<task-notification>")
}

fn notification_delivery_id(value: &Value) -> Option<&str> {
    string(value, "commandUuid")
        .or_else(|| string(value, "deliveryId"))
        .or_else(|| {
            value
                .get("message")
                .and_then(|message| string(message, "commandUuid"))
        })
}

fn claude_resume_placeholder(message: &Value) -> bool {
    if string(message, "model") != Some("<synthetic>")
        || string(message, "stop_reason") != Some("stop_sequence")
    {
        return false;
    }
    let text = match message.get("content") {
        Some(Value::Array(parts)) => match parts.as_slice() {
            [part] if string(part, "type") == Some("text") => string(part, "text"),
            _ => None,
        },
        content => content.and_then(Value::as_str),
    };
    text == Some("No response requested.")
}

fn current(at: i64, start: Option<i64>) -> bool {
    start.is_none_or(|start| at >= start)
}

fn string<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

fn tag<'a>(text: &'a str, name: &str) -> Option<&'a str> {
    text.split_once(&format!("<{name}>"))?
        .1
        .split_once(&format!("</{name}>"))
        .map(|(value, _)| value.trim())
}
