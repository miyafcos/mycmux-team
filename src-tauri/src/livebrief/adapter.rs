use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::autonomy::{AutonomyTracker, SessionAutonomy};
use super::native_ids::NativeIds;
use super::reducer::{PendingInputKind, PendingOption};
use super::telemetry::{
    claude_codex_window, extract_claude, extract_codex, extract_grok, load_claude_codex_windows,
    BillableTokens, CodexTotals, TelemetryDelta,
};
use super::{sha256_hex, unix_ms};
use crate::ai::presend::scrub_for_reading;

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SemanticEventEnvelope {
    pub event_id: String,
    pub source_revision: u64,
    pub occurred_at: i64,
    pub source_byte_start: u64,
    pub source_byte_end: u64,
    pub kind: SemanticEventKind,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SemanticEventKind {
    UserMessage {
        kind: UserMessageKind,
        text: String,
        digest: String,
    },
    AgentMessage {
        text: String,
    },
    ToolStart {
        call_id: String,
        tool: String,
        target: Option<String>,
    },
    ToolEnd {
        call_id: String,
        tool: String,
        target: Option<String>,
        ok: bool,
        /// The call ran and is known to have failed: never a refused, interrupted or unknown one.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        failed: bool,
        // Retain the decision across cache reloads, never the unsafe output.
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        unmaskable_output: bool,
        summary: Option<String>,
    },
    Question {
        prompt_event_id: String,
        provider_call_id: String,
        prompt: String,
        kind: PendingInputKind,
        options: Vec<PendingOption>,
    },
    QuestionResolved {
        prompt_event_id: String,
        provider_call_id: String,
    },
    TestResult {
        pass: u32,
        fail: u32,
    },
    FileChange {
        path: String,
        change: String,
    },
    Error {
        fingerprint: String,
        text: String,
    },
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum UserMessageKind {
    TaskStart,
    TaskChange,
    Correction,
    Answer,
    Ack,
}

// Only carry the open calls and current turn needed to decode a held
// range. IDs already committed are checked against the history database.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub(crate) struct HistoryState {
    open_questions: HashMap<String, String>,
    open_tools: HashMap<String, (String, Option<String>)>,
    codex_turn_id: Option<String>,
    // A pair can straddle the start of a range or a replay batch.
    codex_unpaired_users: Vec<(bool, String)>,
}

#[cfg(test)]
thread_local! {
    pub(super) static ADAPTER_CLONES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
#[derive(Debug)]
struct CloneProbe;

#[cfg(test)]
impl Clone for CloneProbe {
    fn clone(&self) -> Self {
        ADAPTER_CLONES.set(ADAPTER_CLONES.get() + 1);
        Self
    }
}

#[derive(Clone, Debug)]
pub struct AgentAdapter {
    kind: String,
    provider_kind: String,
    autonomy: AutonomyTracker,
    open_questions: HashMap<String, String>,
    open_tools: HashMap<String, (String, Option<String>)>,
    open_started_at: HashMap<String, i64>,
    #[cfg(test)]
    _clone_probe: CloneProbe,
    seen_native_ids: NativeIds,
    replay_window_ids: Option<NativeIds>,
    seen_operator_message: bool,
    claude_billed: HashMap<String, BillableTokens>,
    codex_turn_id: Option<String>,
    codex_unpaired_users: Vec<(bool, String, Option<u64>)>,
    // Only live send verification needs the image count at a user event's offset.
    codex_image_inputs: std::collections::VecDeque<(u64, usize)>,
    // The message the last Grok chunk belonged to, and whether the record just
    // decoded continued it.
    grok_chunk: Option<(bool, Option<String>)>,
    grok_continues: bool,
    grok_trailing_space: String,
    // Events older than the retained ring exist only in the transcript.
    history_omitted: bool,
    codex_model: Option<String>,
    codex_effort: Option<String>,
    last_codex_total: Option<CodexTotals>,
    grok_model: Option<String>,
    // Read on the first claude-codex reply.
    claude_codex_windows: Option<HashMap<String, u64>>,
    last_telemetry_delta: Option<TelemetryDelta>,
    presend_reply_time: Option<(u64, i64)>,
}

impl AgentAdapter {
    /// `claude-codex` writes the very same transcript shape as `claude`, so it
    /// is normalised here instead of being threaded through every decoder.
    pub fn new(kind: &str) -> Result<Self, String> {
        let provider_kind = kind.to_owned();
        let kind = match kind {
            "claude" | "claude-codex" => "claude",
            "codex" => "codex",
            "grok" => "grok",
            _ => return Err("unsupported agent adapter".to_string()),
        };
        Ok(Self {
            kind: kind.to_string(),
            provider_kind,
            autonomy: AutonomyTracker::default(),
            open_questions: HashMap::new(),
            open_tools: HashMap::new(),
            open_started_at: HashMap::new(),
            #[cfg(test)]
            _clone_probe: CloneProbe,
            seen_native_ids: NativeIds::default(),
            replay_window_ids: None,
            seen_operator_message: false,
            claude_billed: HashMap::new(),
            codex_turn_id: None,
            codex_unpaired_users: Vec::new(),
            codex_image_inputs: Default::default(),
            grok_chunk: None,
            grok_continues: false,
            grok_trailing_space: String::new(),
            history_omitted: false,
            codex_model: None,
            codex_effort: None,
            last_codex_total: None,
            grok_model: None,
            claude_codex_windows: None,
            last_telemetry_delta: None,
            presend_reply_time: None,
        })
    }

    /// The transcript format may be normalized; the product capability identity stays distinct.
    pub fn capabilities(&self) -> crate::agent_adapters::AdapterCapabilities {
        crate::agent_adapters::legacy_capabilities(&self.provider_kind).expect("registered transcript adapter")
    }

    // The display clock can be synthesized on replay. Only the original
    // transcript time can prove a reply followed the current process's start.
    pub(super) fn presend_reply_time(&self, event: &SemanticEventEnvelope) -> Option<u64> {
        let (offset, at) = self.presend_reply_time?;
        (offset == event.source_byte_start && at == event.occurred_at && at > 0)
            .then_some(at as u64)
    }

    pub(crate) fn history_state(&self) -> HistoryState {
        HistoryState {
            open_questions: self.open_questions.clone(),
            open_tools: self.open_tools.clone(),
            codex_turn_id: self.codex_turn_id.clone(),
            codex_unpaired_users: self.codex_unpaired_users.iter()
                .map(|(form, digest, _)| (*form, digest.clone())).collect(),
        }
    }

    pub(crate) fn restore_history_state(&mut self, state: &HistoryState) {
        self.open_questions.clone_from(&state.open_questions);
        self.open_tools.clone_from(&state.open_tools);
        self.codex_turn_id.clone_from(&state.codex_turn_id);
        self.codex_unpaired_users = state.codex_unpaired_users.iter()
            .map(|(form, digest)| (*form, digest.clone(), None)).collect();
        self.codex_image_inputs.clear();
    }

    pub fn take_telemetry_delta(&mut self) -> Option<TelemetryDelta> {
        self.last_telemetry_delta.take()
    }

    /// Decode one complete JSONL record. Callers must never pass a partial
    /// line; this primitive owns state across record and poll boundaries.
    pub fn decode_record(
        &mut self,
        raw_line: &str,
        byte_range: ByteRange,
        source_revision: u64,
    ) -> Result<Vec<SemanticEventEnvelope>, String> {
        self.decode_for_refresh(raw_line, byte_range, source_revision)?
            .ok_or_else(|| "invalid complete JSONL record".to_string())
    }

    // A malformed line can be skipped. An unavailable ID index must instead
    // abort the read so we never commit a cursor past an undecided record.
    pub(crate) fn decode_for_refresh(
        &mut self,
        raw_line: &str,
        byte_range: ByteRange,
        source_revision: u64,
    ) -> Result<Option<Vec<SemanticEventEnvelope>>, String> {
        self.grok_continues = false;
        let Ok(value) = serde_json::from_str::<Value>(raw_line) else {
            return Ok(None);
        };
        let native_id = if self.kind == "grok" {
            grok_native_id(&value, byte_range)
        } else {
            native_id(&value, byte_range)
        };
        let dedupe_id = if self.kind != "grok" && value.get("uuid").or_else(|| value.get("id")).or_else(|| value.pointer("/payload/id")).is_none() {
            format!("{native_id}:{}", sha256_hex(raw_line.as_bytes()))
        } else { native_id.clone() };
        let index_error = |_| "transcript ID index unavailable".to_string();
        let already_observed = !self.seen_native_ids.insert(&dedupe_id).map_err(index_error)?;
        // Rebuild display state once per ID in this window, but charge work
        // only for IDs not already observed in this conversation.
        let emit = match &mut self.replay_window_ids {
            Some(window) => window.insert(&dedupe_id).map_err(index_error)?,
            None => !already_observed,
        };
        if !emit {
            self.last_telemetry_delta = None;
            return Ok(Some(Vec::new()));
        }
        self.last_telemetry_delta = self.extract_telemetry(&value);
        let recorded_at = if self.kind == "grok" {
            grok_timestamp(&value)
        } else {
            value.get("timestamp").and_then(Value::as_str).and_then(parse_timestamp)
        };
        let occurred_at = recorded_at.unwrap_or_else(unix_ms);
        if !already_observed { self.autonomy.observe(&self.kind, &value, occurred_at, recorded_at.is_some()); }
        let mut kinds = match self.kind.as_str() {
            "codex" => self.decode_codex(&value, byte_range.start),
            "grok" => self.decode_grok(&value),
            _ => self.decode_claude(&value),
        };
        if kinds.iter().any(|kind| matches!(kind, SemanticEventKind::AgentMessage { .. })) {
            // A further Grok chunk is folded into the message that began earlier.
            let start = self.presend_reply_time.filter(|_| self.grok_continues).map_or(byte_range.start, |(start, _)| start);
            self.presend_reply_time = recorded_at.map(|at| (start, at));
        }
        if !already_observed && !kinds.is_empty() { self.autonomy.record_activity(occurred_at); }
        for kind in &kinds {
            match kind {
                SemanticEventKind::ToolStart { call_id, .. } | SemanticEventKind::Question { provider_call_id: call_id, .. } => {
                    if already_observed { self.open_started_at.entry(call_id.clone()).or_insert(occurred_at); }
                    else { self.open_started_at.insert(call_id.clone(), occurred_at); }
                }
                SemanticEventKind::ToolEnd { call_id, .. } | SemanticEventKind::QuestionResolved { provider_call_id: call_id, .. } => {
                    self.open_started_at.remove(call_id);
                }
                _ => {}
            }
        }
        Ok(Some(kinds
            .drain(..)
            .enumerate()
            .map(|(index, kind)| SemanticEventEnvelope {
                event_id: format!("{native_id}:{index}"),
                source_revision,
                occurred_at,
                source_byte_start: byte_range.start,
                source_byte_end: byte_range.end,
                kind,
            })
            .collect()))
    }

    pub fn autonomy_at(&self, now: i64, process_started_at: Option<i64>) -> SessionAutonomy {
        self.autonomy.snapshot(now, process_started_at)
    }

    pub fn autonomy_last_event_at(&self) -> Option<i64> {
        self.autonomy.last_event_at()
    }

    pub fn event_clock_needs_rebase(&self, now: i64) -> bool {
        self.autonomy.event_clock_needs_rebase(now)
    }

    pub fn mark_truncated_history(&mut self) {
        self.autonomy.mark_truncated_history(self.kind == "claude");
    }

    pub(super) fn mark_background_gap(&mut self) {
        self.autonomy.mark_background_gap();
    }

    pub fn inherit_autonomy(&mut self, previous: &Self, now: i64, process_started_at: Option<i64>) {
        self.autonomy.inherit_current_work(&previous.autonomy, now, process_started_at);
    }

    pub(super) fn preserve_background_gap(&mut self, previous: &Self, start: Option<i64>) {
        self.autonomy.preserve_background_gap(&previous.autonomy, start);
    }

    pub(super) fn confirm_continuing_background(&mut self) {
        self.autonomy.confirm_continuing_background();
    }

    /// Seed only current work before replay; display/history parser state starts fresh.
    pub fn inherit_before_replay(&mut self, previous: &Self, same_conversation: bool) {
        if same_conversation {
            self.autonomy = previous.autonomy.clone();
            self.open_questions = previous.open_questions.clone();
            self.open_tools = previous.open_tools.clone();
            self.open_started_at = previous.open_started_at.clone();
            self.seen_native_ids = previous.seen_native_ids.clone();
            self.replay_window_ids = Some(NativeIds::default());
        } else {
            self.inherit_autonomy(previous, i64::MIN, None);
        }
    }

    pub fn finish_replay(&mut self) {
        self.replay_window_ids = None;
    }

    pub fn has_prior_process_work(&self, start: Option<i64>) -> bool {
        start.is_some_and(|start| self.open_started_at.values().any(|at| *at < start))
    }

    pub fn retire_prior_process(&mut self, start: Option<i64>) -> Vec<SemanticEventKind> {
        let Some(start) = start else { return Vec::new() };
        let mut ids: Vec<_> = self.open_started_at.iter().filter(|(_, at)| **at < start)
            .map(|(id, _)| id.clone()).collect();
        ids.sort();
        let mut out = Vec::new();
        for id in ids {
            self.open_started_at.remove(&id);
            if let Some(prompt_event_id) = self.open_questions.remove(&id) {
                out.push(SemanticEventKind::QuestionResolved { prompt_event_id, provider_call_id: id.clone() });
            }
            if let Some((tool, target)) = self.open_tools.remove(&id) {
                out.push(SemanticEventKind::ToolEnd { call_id: id, tool, target, ok: false, failed: false,
                    unmaskable_output: false, summary: Some("Previous agent process ended".to_string()) });
            }
        }
        out
    }

    pub fn prune_autonomy(&mut self, now: i64, process_started_at: Option<i64>) {
        self.autonomy.prune(now, process_started_at);
    }

    pub(super) fn pending_id_spill(&self) -> Option<NativeIds> {
        self.seen_native_ids.spill_due().then(|| self.seen_native_ids.clone())
    }

    pub(super) fn finish_id_spill(&mut self, ids: NativeIds) {
        self.seen_native_ids = ids;
    }

    #[cfg(test)]
    pub(crate) fn interrupt_native_lookup(&mut self) -> Box<dyn FnOnce()> {
        self.seen_native_ids.interrupt_lookup()
    }

    #[cfg(test)]
    pub(super) fn native_ids_for_test(&self) -> &NativeIds {
        &self.seen_native_ids
    }

    #[cfg(test)]
    pub(super) fn buffered_native_ids(&self) -> (usize, usize) {
        self.seen_native_ids.buffered()
    }

    #[cfg(test)]
    pub fn retained_background_count(&self) -> usize {
        self.autonomy.retained_background_count()
    }

    fn interrupt_current_turn(&mut self) -> Vec<SemanticEventKind> {
        self.open_started_at.clear();
        let mut questions: Vec<_> = self.open_questions.drain().collect();
        questions.sort_by(|a, b| a.0.cmp(&b.0));
        let mut out = Vec::new();
        for (provider_call_id, prompt_event_id) in questions {
            self.open_tools.remove(&provider_call_id);
            out.push(SemanticEventKind::QuestionResolved { prompt_event_id, provider_call_id });
        }
        let mut tools: Vec<_> = self.open_tools.drain().collect();
        tools.sort_by(|a, b| a.0.cmp(&b.0));
        out.extend(tools.into_iter().map(|(call_id, (tool, target))| SemanticEventKind::ToolEnd {
            call_id, tool, target, ok: false, failed: false,
            unmaskable_output: false, summary: Some("Turn interrupted".to_string()),
        }));
        out
    }

    fn extract_telemetry(&mut self, value: &Value) -> Option<TelemetryDelta> {
        match self.kind.as_str() {
            "claude" => {
                let mut delta = extract_claude(value, &mut self.claude_billed)?;
                if self.provider_kind == "claude-codex" {
                    if let Some(model) = delta.model.as_deref() {
                        let windows = self
                            .claude_codex_windows
                            .get_or_insert_with(load_claude_codex_windows);
                        delta.context_window = claude_codex_window(windows, model);
                    }
                }
                Some(delta)
            }
            "codex" => extract_codex(
                value,
                &mut self.codex_model,
                &mut self.codex_effort,
                &mut self.last_codex_total,
            ),
            "grok" => extract_grok(value, &mut self.grok_model),
            _ => None,
        }
    }

    pub(super) fn codex_image_count(&self, start: u64) -> Option<usize> {
        self.codex_image_inputs.iter().rev().find(|(at, _)| *at == start).map(|(_, count)| *count)
    }

    fn decode_codex(&mut self, value: &Value, start: u64) -> Vec<SemanticEventKind> {
        let payload = value.get("payload").unwrap_or(value);
        let outer = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let inner = payload
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let turn_id = payload.get("turn_id").or_else(|| value.get("turn_id"))
            .and_then(Value::as_str).filter(|id| !id.is_empty());
        if outer == "turn_context" || (outer == "event_msg" && inner == "task_started") {
            self.set_codex_turn(turn_id);
        }
        let is_user = (outer == "event_msg" && inner == "user_message")
            || (outer == "response_item" && inner == "message"
                && payload.get("role").and_then(Value::as_str) == Some("user"));
        if is_user {
            if turn_id.is_some() { self.set_codex_turn(turn_id); }
        } else if (outer == "response_item" && matches!(inner, "message" | "function_call" | "custom_tool_call"))
            || (outer == "event_msg" && inner == "agent_message") {
            // A new input after assistant/tool work is a new occurrence, even
            // when a provider retains the same turn id for steering.
            self.codex_unpaired_users.clear();
        }
        if outer == "event_msg" && matches!(inner, "task_complete" | "turn_aborted") {
            self.set_codex_turn(None);
        }
        if outer == "event_msg" && inner == "turn_aborted" {
            return self.interrupt_current_turn();
        }
        match (outer, inner) {
            ("event_msg", "user_message") => codex_event_user_text(payload)
                .and_then(|text| self.codex_user_message(text, true, start, codex_input_images(payload)))
                .into_iter()
                .collect(),
            ("response_item", "message")
                if payload.get("role").and_then(Value::as_str) == Some("user") =>
            {
                collect_codex_user_text(payload.get("content"))
                    .and_then(|text| self.codex_user_message(&text, false, start, codex_input_images(payload)))
                    .into_iter()
                    .collect()
            }
            ("response_item", "message")
                if payload.get("role").and_then(Value::as_str) == Some("assistant") =>
            {
                collect_text(payload.get("content"))
                    .map(|text| SemanticEventKind::AgentMessage { text })
                    .into_iter()
                    .collect()
            }
            ("response_item", "function_call") | ("response_item", "custom_tool_call") => {
                self.codex_tool_start(payload, inner)
            }
            ("response_item", "function_call_output")
            | ("response_item", "custom_tool_call_output") => self.codex_tool_end(payload),
            _ => Vec::new(),
        }
    }

    fn set_codex_turn(&mut self, turn_id: Option<&str>) {
        if self.codex_turn_id.as_deref() != turn_id || turn_id.is_none() {
            self.codex_turn_id = turn_id.map(str::to_string);
            self.codex_unpaired_users.clear();
        }
    }

    fn codex_user_message(&mut self, text: &str, event_form: bool, start: u64, images: usize) -> Option<SemanticEventKind> {
        // Pair two representations once, only inside a proven provider turn.
        // Same-form repeats and all inputs without a turn id remain visible.
        let mut offset = Some(start);
        let mut paired = false;
        if self.codex_turn_id.is_some() {
            let digest = sha256_hex(text.as_bytes());
            if let Some(index) = self.codex_unpaired_users.iter()
                .position(|(form, seen, _)| *form != event_form && seen == &digest) {
                paired = true;
                offset = self.codex_unpaired_users.remove(index).2;
            } else {
                self.codex_unpaired_users.push((event_form, digest, offset));
            }
        }
        // In an event-first pair the later message can supply the only image evidence.
        if let Some(at) = offset.filter(|_| images > 0 && (!paired || !event_form)) {
            self.codex_image_inputs.push_back((at, images));
            if self.codex_image_inputs.len() > super::RING_CAPACITY { self.codex_image_inputs.pop_front(); }
        }
        (!paired).then(|| self.user_message(text))
    }

    fn decode_claude(&mut self, value: &Value) -> Vec<SemanticEventKind> {
        // Sub-agent transcripts share the file with the parent conversation.
        // Folding them in would attribute a sub-agent's prompts and tools to
        // the operator, so the whole record is dropped.
        if value
            .get("isSidechain")
            .and_then(Value::as_bool)
            .unwrap_or(false)
        {
            return Vec::new();
        }
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let message = value.get("message").unwrap_or(value);
        match kind {
            "user" => self.claude_user(value, message),
            "attachment" => claude_human_queued_command(value).map(|text| self.user_message(text)).into_iter().collect(),
            "assistant" => self.claude_assistant(message),
            "tool_result" => self.claude_tool_result(value, value),
            _ => Vec::new(),
        }
    }

    pub(super) fn mark_history_omitted(&mut self) {
        self.history_omitted = true;
    }

    pub(super) fn history_omitted(&self) -> bool {
        self.history_omitted
    }

    /// The last record was a further chunk of the Grok message before it.
    pub(crate) fn grok_continues(&self) -> bool {
        self.grok_continues
    }

    fn grok_chunk_of(&mut self, user: bool, update: &Value, record: &Value) -> bool {
        let id = update.pointer("/_meta/promptIndex")
            .filter(|_| user)
            .or_else(|| update.pointer("/_meta/promptId"))
            .or_else(|| record.pointer("/params/_meta/promptId"))
            .map(Value::to_string);
        // Two instructions with no prompt identity are not proven to be one.
        let continues = self.grok_chunk.as_ref().is_some_and(|(by_user, seen)| *by_user == user && *seen == id)
            && (id.is_some() || !user);
        self.grok_chunk = Some((user, id));
        continues
    }

    fn grok_user_chunk(&mut self, text: &str, update: &Value, record: &Value) -> Option<SemanticEventKind> {
        let previous = self.grok_chunk.clone();
        let continues = self.grok_chunk_of(true, update, record);
        if text.trim().is_empty() {
            if continues { self.grok_trailing_space.push_str(text); }
            else { self.grok_chunk = previous; }
            return None;
        }
        let shown = text.trim_end();
        let spacing = std::mem::replace(&mut self.grok_trailing_space, text[shown.len()..].to_string());
        let mut event = self.user_message(text);
        if continues {
            // Appending this to the earlier chunk restores the typed text.
            if let SemanticEventKind::UserMessage { text, .. } = &mut event {
                *text = format!("{spacing}{shown}");
            }
        }
        self.grok_continues = continues;
        Some(event)
    }

    fn decode_grok(&mut self, value: &Value) -> Vec<SemanticEventKind> {
        let update = value.pointer("/params/update").unwrap_or(value);
        match update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or_default()
        {
            "user_message_chunk" => update
                .get("content")
                .and_then(|content| content.get("text"))
                .and_then(Value::as_str)
                .and_then(|text| self.grok_user_chunk(text, update, value))
                .into_iter()
                .collect(),
            "agent_message_chunk" => update
                .get("content")
                .and_then(|content| content.get("text"))
                .and_then(Value::as_str)
                .map(|text| {
                    self.grok_continues = self.grok_chunk_of(false, update, value);
                    SemanticEventKind::AgentMessage {
                        text: text.to_string(),
                    }
                })
                .into_iter()
                .collect(),
            kind @ ("tool_call" | "tool_call_update") => {
                let events = if kind == "tool_call" { self.grok_tool_start(update) } else { self.grok_tool_end(update) };
                // A tool between two chunks ends the message they would fold into.
                if !events.is_empty() { self.grok_chunk = None; }
                events
            }
            // Thoughts, hooks, turn completion, and provider-specific records
            // are intentionally not livebrief chat events.
            _ => Vec::new(),
        }
    }

    fn grok_tool_start(&mut self, update: &Value) -> Vec<SemanticEventKind> {
        let call_id = update
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id")
            .to_string();
        let tool = grok_tool_name(update);
        let target = grok_target(update.get("rawInput"));
        self.open_tools
            .insert(call_id.clone(), (tool.clone(), target.clone()));
        vec![SemanticEventKind::ToolStart {
            call_id,
            tool,
            target,
        }]
    }

    fn grok_tool_end(&mut self, update: &Value) -> Vec<SemanticEventKind> {
        let status = update
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_ascii_lowercase();
        let ok = match status.as_str() {
            "completed" => true,
            "failed" | "error" | "errored" | "cancelled" | "canceled" | "aborted" | "rejected" => {
                false
            }
            // Grok emits status-less progress updates before the terminal
            // update. They are not tool completions.
            _ => return Vec::new(),
        };
        let call_id = update
            .get("toolCallId")
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id")
            .to_string();
        let (tool, target) = self
            .open_tools
            .remove(&call_id)
            .unwrap_or_else(|| ("unknown".to_string(), None));
        let output = grok_summary(update);
        let failed = matches!(status.as_str(), "failed" | "error" | "errored")
            && !output.as_deref().is_some_and(codex_not_run);
        let safe = scrub_for_reading(output.as_deref().unwrap_or_default());
        vec![SemanticEventKind::ToolEnd {
            call_id,
            tool,
            target,
            ok,
            failed,
            unmaskable_output: safe.is_none(),
            summary: safe.as_deref().and_then(short),
        }]
    }

    /// Claude records tool results as `tool_result` blocks inside a `user`
    /// record, not as a top-level record, so one record can carry both an
    /// operator message and several tool completions.
    fn claude_user(&mut self, record: &Value, message: &Value) -> Vec<SemanticEventKind> {
        if collect_text(message.get("content")).is_some_and(|text| text.trim_start().starts_with("[Request interrupted by user")) {
            return self.interrupt_current_turn();
        }
        let is_meta = record.get("isMeta").and_then(Value::as_bool) == Some(true);
        let not_typed = |text: &str| is_meta || is_machine_user_record(record, text);
        let mut out = Vec::new();
        match message.get("content") {
            Some(Value::Array(blocks)) => {
                let text = blocks
                    .iter()
                    .filter(|block| block.get("type").and_then(Value::as_str) == Some("text"))
                    .filter_map(|block| block.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n");
                if let Some(event) = self.operator_message(&text, not_typed(&text)) {
                    out.push(event);
                }
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result") {
                        out.extend(self.claude_tool_result(record, block));
                    }
                }
            }
            Some(Value::String(text)) => {
                if let Some(event) = self.operator_message(text, not_typed(text)) {
                    out.push(event);
                }
            }
            _ => {}
        }
        out
    }

    /// `None` when the text is not something the operator typed: meta records,
    /// slash-command scaffolding, injected reminders and the CLI's own
    /// notices all reach the transcript as `user` content.
    fn operator_message(&mut self, text: &str, is_meta: bool) -> Option<SemanticEventKind> {
        if is_meta || text.trim().is_empty() || is_injected_user_text(text) {
            return None;
        }
        Some(self.user_message(text))
    }

    fn codex_tool_start(&mut self, payload: &Value, inner: &str) -> Vec<SemanticEventKind> {
        let call_id = payload
            .get("call_id")
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id")
            .to_string();
        let tool = payload
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("unknown")
            .to_string();
        let raw = if inner == "custom_tool_call" {
            payload.get("input").and_then(Value::as_str).unwrap_or("")
        } else {
            payload
                .get("arguments")
                .and_then(Value::as_str)
                .unwrap_or("")
        };
        let target = extract_target(raw);
        self.open_tools
            .insert(call_id.clone(), (tool.clone(), target.clone()));
        if matches!(tool.as_str(), "request_user_input" | "request_permissions") {
            let (prompt, mut kind, options) = parse_question(raw);
            if tool == "request_permissions" { kind = PendingInputKind::Permission; }
            let prompt_event_id = format!("question:{call_id}");
            self.open_questions
                .insert(call_id.clone(), prompt_event_id.clone());
            vec![SemanticEventKind::Question {
                prompt_event_id,
                provider_call_id: call_id,
                prompt,
                kind,
                options,
            }]
        } else {
            vec![SemanticEventKind::ToolStart {
                call_id,
                tool,
                target,
            }]
        }
    }

    fn codex_tool_end(&mut self, payload: &Value) -> Vec<SemanticEventKind> {
        let call_id = payload
            .get("call_id")
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id")
            .to_string();
        if let Some(prompt_event_id) = self.open_questions.remove(&call_id) {
            self.open_tools.remove(&call_id);
            return vec![SemanticEventKind::QuestionResolved {
                prompt_event_id,
                provider_call_id: call_id,
            }];
        }
        let (tool, target) = self
            .open_tools
            .remove(&call_id)
            .unwrap_or_else(|| ("unknown".to_string(), None));
        let output = collect_text(payload.get("output")).unwrap_or_default();
        terminal_events(
            call_id,
            tool,
            target,
            !has_nonzero_exit_code(&output),
            codex_output_failed(&output),
            &output,
        )
    }

    fn claude_assistant(&mut self, message: &Value) -> Vec<SemanticEventKind> {
        let mut out = Vec::new();
        let contents = message
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for part in contents {
            match part.get("type").and_then(Value::as_str) {
                Some("text") => {
                    if let Some(text) = part.get("text").and_then(Value::as_str) {
                        out.push(SemanticEventKind::AgentMessage {
                            text: text.to_string(),
                        });
                    }
                }
                Some("tool_use") => {
                    let call_id = part
                        .get("id")
                        .and_then(Value::as_str)
                        .unwrap_or("missing-call-id")
                        .to_string();
                    let tool = part
                        .get("name")
                        .and_then(Value::as_str)
                        .unwrap_or("unknown")
                        .to_string();
                    let raw = part.get("input").map(Value::to_string).unwrap_or_default();
                    let target = extract_target(&raw);
                    self.open_tools
                        .insert(call_id.clone(), (tool.clone(), target.clone()));
                    if matches!(tool.as_str(), "AskUserQuestion" | "ask_user_question") {
                        let (prompt, kind, options) = parse_question(&raw);
                        let prompt_event_id = format!("question:{call_id}");
                        self.open_questions
                            .insert(call_id.clone(), prompt_event_id.clone());
                        out.push(SemanticEventKind::Question {
                            prompt_event_id,
                            provider_call_id: call_id,
                            prompt,
                            kind,
                            options,
                        });
                    } else {
                        out.push(SemanticEventKind::ToolStart {
                            call_id,
                            tool,
                            target,
                        });
                    }
                }
                _ => {}
            }
        }
        out
    }

    fn claude_tool_result(&mut self, record: &Value, value: &Value) -> Vec<SemanticEventKind> {
        let call_id = value
            .get("tool_use_id")
            .or_else(|| value.get("toolUseId"))
            .and_then(Value::as_str)
            .unwrap_or("missing-call-id")
            .to_string();
        if let Some(prompt_event_id) = self.open_questions.remove(&call_id) {
            self.open_tools.remove(&call_id);
            return vec![SemanticEventKind::QuestionResolved {
                prompt_event_id,
                provider_call_id: call_id,
            }];
        }
        let (tool, target) = self
            .open_tools
            .remove(&call_id)
            .unwrap_or_else(|| ("unknown".to_string(), None));
        let output = collect_text(value.get("content")).unwrap_or_default();
        terminal_events(
            call_id,
            tool,
            target,
            !value
                .get("is_error")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            claude_result_failed(record, value),
            &output,
        )
    }

    fn user_message(&mut self, text: &str) -> SemanticEventKind {
        let kind = classify_user_message(
            text,
            !self.open_questions.is_empty(),
            self.seen_operator_message,
        );
        if !text.trim().is_empty() { self.seen_operator_message = true; }
        SemanticEventKind::UserMessage {
            kind,
            text: text.trim().to_string(),
            digest: sha256_hex(normalize(text).as_bytes()),
        }
    }
}

/// Only an explicitly human, non-meta prompt becomes a conversation turn.
pub(super) fn claude_human_queued_command(value: &Value) -> Option<&str> {
    let attachment = value.get("attachment")?;
    if value["type"] != "attachment" || value["isSidechain"] == true || value["isMeta"] == true
        || attachment["type"] != "queued_command" || attachment["commandMode"] != "prompt"
        || attachment["isMeta"] == true || attachment["origin"]["kind"] != "human" { return None; }
    attachment["prompt"].as_str().filter(|text| !text.trim().is_empty() && !is_injected_user_text(text))
}

/// Human enqueues omit mode/origin in Claude's transcript. Explicit machine
/// modes, origins, meta flags and notification envelopes are never receipts.
pub fn classify_user_message(
    text: &str,
    has_unresolved_question: bool,
    seen_operator_message: bool,
) -> UserMessageKind {
    let normalized = normalize(text);
    if ["違う", "戻して", "やり直し", "違います"]
        .iter()
        .any(|word| normalized.contains(word))
    {
        return UserMessageKind::Correction;
    }
    if has_unresolved_question {
        return UserMessageKind::Answer;
    }
    if normalized.chars().count() < 20
        && matches!(
            normalized.as_str(),
            "はい" | "ok" | "okay" | "続けて" | "y" | "yes"
        )
    {
        return UserMessageKind::Ack;
    }
    if seen_operator_message {
        UserMessageKind::TaskChange
    } else {
        UserMessageKind::TaskStart
    }
}

pub fn normalize(text: &str) -> String {
    text.trim().to_lowercase()
}

fn native_id(value: &Value, range: ByteRange) -> String {
    value
        .get("uuid")
        .or_else(|| value.get("id"))
        .or_else(|| value.pointer("/payload/id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .unwrap_or_else(|| format!("{}:{}", range.start, range.end))
}

fn grok_native_id(value: &Value, range: ByteRange) -> String {
    value
        .pointer("/params/_meta/eventId")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| native_id(value, range))
}

fn grok_timestamp(value: &Value) -> Option<i64> {
    value
        .pointer("/params/_meta/agentTimestampMs")
        .and_then(Value::as_i64)
        .or_else(|| {
            value
                .get("timestamp")
                .and_then(Value::as_i64)
                .and_then(|seconds| seconds.checked_mul(1000))
        })
}

fn grok_tool_name(update: &Value) -> String {
    update
        .get("_meta")
        .and_then(|meta| meta.get("x.ai/tool"))
        .and_then(|tool| tool.get("name"))
        .and_then(Value::as_str)
        .filter(|name| !name.trim().is_empty())
        .or_else(|| {
            update
                .get("title")
                .and_then(Value::as_str)
                .filter(|title| !title.trim().is_empty())
        })
        .or_else(|| {
            update
                .get("kind")
                .and_then(Value::as_str)
                .filter(|kind| !kind.trim().is_empty())
        })
        .unwrap_or("unknown")
        .to_string()
}

fn grok_target(raw_input: Option<&Value>) -> Option<String> {
    let raw_input = raw_input?;
    if let Value::String(raw) = raw_input {
        return extract_target(raw);
    }
    [
        "file_path",
        "target_file",
        "path",
        "notebook_path",
        "target_directory",
        "command",
        "query",
        "url",
    ]
    .iter()
    .find_map(|key| raw_input.get(*key).and_then(Value::as_str))
    .map(str::to_string)
}

fn grok_summary(update: &Value) -> Option<String> {
    update
        .get("rawOutput")
        .and_then(grok_text)
        .or_else(|| update.get("content").and_then(grok_text))
}

fn grok_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.trim().is_empty() => Some(text.to_string()),
        Value::Array(items) => {
            let text = items
                .iter()
                .filter_map(grok_text)
                .collect::<Vec<_>>()
                .join("\n");
            (!text.trim().is_empty()).then_some(text)
        }
        Value::Object(map) => [
            "text",
            "content_concise",
            "content",
            "output",
            "message",
            "FileContent",
            "raw_output",
        ]
        .iter()
        .find_map(|key| map.get(*key).and_then(grok_text)),
        _ => None,
    }
}

pub(super) fn collect_text(value: Option<&Value>) -> Option<String> {
    match value? {
        Value::String(text) if !text.trim().is_empty() => Some(text.to_string()),
        Value::Array(items) => {
            let text = items
                .iter()
                .filter_map(|item| item.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("\n");
            (!text.trim().is_empty()).then_some(text)
        }
        Value::Object(map) => map.get("text").and_then(Value::as_str).map(str::to_string),
        _ => None,
    }
}

/// A marker must be followed by its complete context envelope. Keep this
/// streaming so oversized archive records use exactly the same classification.
#[derive(Clone, Default)]
pub(super) struct CodexInjectionProbe {
    prefix: String,
    closing: Option<&'static str>,
    tail: String,
    header_seen: bool,
    complete: bool,
    invalid: bool,
}

const CODEX_CONTEXT_TAGS: [(&str, &str); 8] = [
    ("<INSTRUCTIONS>", "</INSTRUCTIONS>"),
    ("<user_instructions>", "</user_instructions>"),
    ("<environment_context>", "</environment_context>"),
    ("<recommended_plugins>", "</recommended_plugins>"),
    ("<plan_mode>", "</plan_mode>"),
    ("<system_reminder>", "</system_reminder>"),
    ("<skill>", "</skill>"),
    ("<turn_aborted>", "</turn_aborted>"),
];

impl CodexInjectionProbe {
    pub(super) fn push(&mut self, c: char) {
        if self.invalid { return; }
        if let Some(closing) = self.closing {
            self.tail.push(c);
            while self.tail.len() > closing.len() {
                let first = self.tail.chars().next().unwrap().len_utf8();
                self.tail.drain(..first);
            }
            if self.tail == closing {
                self.closing = None; self.tail.clear(); self.complete = true;
            }
            return;
        }
        if self.prefix.is_empty() && c.is_whitespace() { return; }
        self.prefix.push(c);
        for (opening, closing) in CODEX_CONTEXT_TAGS {
            if self.prefix == opening {
                self.prefix.clear(); self.closing = Some(closing); self.complete = false;
                return;
            }
        }
        if CODEX_CONTEXT_TAGS.iter().any(|(opening, _)| opening.starts_with(&self.prefix)) { return; }
        if !self.header_seen && !self.complete
            && ["# AGENTS.md instructions", "# Codex CLI"].iter()
                .any(|heading| heading.starts_with(&self.prefix) || self.prefix.starts_with(heading))
        {
            if c == '\n' {
                let heading = self.prefix.trim_end();
                let valid = matches!(heading, "# Codex CLI" | "# AGENTS.md instructions")
                    || heading.strip_prefix("# AGENTS.md instructions for ")
                    .is_some_and(|path| !path.trim().is_empty());
                self.invalid = !valid; self.header_seen = true; self.prefix.clear();
            } else if self.prefix.len() > 4096 { self.invalid = true; }
            return;
        }
        self.invalid = true;
    }

    pub(super) fn is_injected(&self) -> bool {
        !self.invalid && self.complete && self.closing.is_none() && self.prefix.is_empty()
    }
}

pub(super) fn is_codex_injected_block(text: &str) -> bool {
    let mut probe = CodexInjectionProbe::default();
    for c in text.chars() { probe.push(c); if probe.invalid { return false; } }
    probe.is_injected()
}

fn image_number_suffix(text: &str) -> Option<&str> {
    let number = text.strip_prefix("[Image #")?;
    let tail = number.trim_start_matches(|c: char| c.is_ascii_digit());
    if tail.len() == number.len() { return None; }
    tail.strip_prefix(']')
}

fn codex_image_envelope(parts: &[Value]) -> bool {
    let [open, image, close] = parts else { return false; };
    if open["type"] != "input_text" || image["type"] != "input_image"
        || close["type"] != "input_text" || close["text"] != "</image>" {
        return false;
    }
    open["text"].as_str().and_then(|s| s.strip_prefix("<image name="))
        .and_then(image_number_suffix).is_some_and(|rest| rest == ">"
            || (rest.starts_with(" path=") && rest.ends_with('>') && !rest[..rest.len()-1].contains(['<', '>', '\n'])))
}

fn codex_image_caption(mut text: &str, count: usize) -> Option<&str> {
    // Markers can run together on image-only sends. Keep a separator before actual prose.
    let mut rest = text;
    for _ in 0..count {
        let Some(tail) = image_number_suffix(rest.trim_start()) else { break; };
        rest = tail;
    }
    if rest.trim().is_empty() { return (count > 0).then_some(""); }

    for _ in 0..count {
        let Some(tail) = image_number_suffix(text) else { break; };
        let Some(rest) = tail.strip_prefix(' ').or_else(|| tail.strip_prefix("\r\n"))
            .or_else(|| tail.strip_prefix('\n')) else { break; };
        text = rest;
    }
    (!is_codex_injected_block(text)).then_some(text)
}

// The CLI writes the spans on the UserMessage immediately after its rollout
// message. They refer to UTF-8 offsets in the original text, before prefix cleanup.
pub(super) fn codex_completed_caption(completed: &Value, shown: &str, source: &Value) -> Option<String> {
    let count = codex_input_images(source);
    let p = &completed["payload"];
    let item = &p["item"];
    if count == 0 || completed["type"] != "event_msg" || p["type"] != "item_completed"
        || item["type"] != "UserMessage" { return None; }
    let mut blocks = item["content"].as_array()?.iter().filter(|part| part["type"] == "text");
    let block = blocks.next()?;
    let text = block["text"].as_str()?;
    let same_text = source["message"].as_str() == Some(text) || source["content"].as_array()
        .is_some_and(|parts| parts.iter().any(|part| part["text"].as_str() == Some(text)));
    if !same_text || blocks.next().is_some() || codex_image_caption(text, count)? != shown { return None; }
    if let Some(turn) = source["turn_id"].as_str() {
        if p["turn_id"].as_str().is_some_and(|other| turn != other) { return None; }
    }

    let mut caption = String::new();
    let mut end = 0;
    let mut removed = 0;
    for element in block["text_elements"].as_array()? {
        let range = &element["byte_range"];
        let start = usize::try_from(range["start"].as_u64()?).ok()?;
        let stop = usize::try_from(range["end"].as_u64()?).ok()?;
        let label = text.get(start..stop)?;
        if image_number_suffix(label) != Some("") { continue; }
        if removed >= count || element["placeholder"].as_str().is_some_and(|s| s != label) { return None; }
        let gap = text.get(end..start)?;
        if removed == 0 || gap != " " { caption.push_str(gap); }
        end = stop;
        removed += 1;
    }
    let tail = &text[end..];
    if removed > 0 && caption.is_empty() {
        caption.push_str(tail.strip_prefix(' ').or_else(|| tail.strip_prefix("\r\n"))
            .or_else(|| tail.strip_prefix('\n')).unwrap_or(tail));
    } else {
        caption.push_str(tail);
    }
    Some(caption)
}

pub(super) fn codex_input_images(payload: &Value) -> usize {
    if payload["type"] == "user_message" {
        return ["images", "local_images"].iter()
            .filter_map(|key| payload[*key].as_array()).flatten()
            .filter(|v| v.as_str().is_some_and(|s| !s.is_empty())).count();
    }
    payload["content"].as_array().map_or(0, |items| codex_content_images(items))
}

fn codex_content_images(items: &[Value]) -> usize {
    items.iter()
        .filter(|part| part["type"] == "input_image" && part["image_url"].as_str().is_some_and(|url|
            url.starts_with("data:image/") && url.split_once(";base64,").is_some_and(|(_, data)| !data.is_empty())))
        .count()
}

// Older rollouts can also mirror the caption in a user_message event.
// Without attachment metadata the same leading characters are operator text.
pub(super) fn codex_event_user_text(payload: &Value) -> Option<&str> {
    codex_image_caption(payload["message"].as_str()?, codex_input_images(payload))
}

/// Filter each user block before joining, so mixed records keep operator text.
pub(super) fn collect_codex_user_text(value: Option<&Value>) -> Option<String> {
    if let Some(Value::Array(items)) = value {
        let mut parts = items.as_slice();
        let mut injected = false;
        let mut blocks = Vec::new();
        while let Some((item, rest)) = parts.split_first() {
            // A typed tag outside a complete three-part envelope is ordinary text.
            if parts.get(..3).is_some_and(codex_image_envelope) {
                parts = &parts[3..];
                continue;
            }
            if let Some(text) = item.get("text").and_then(Value::as_str) {
                if is_codex_injected_block(text) { injected = true; }
                else { blocks.push(text); }
            }
            parts = rest;
        }
        let text = blocks.join("\n");
        let body = codex_image_caption(&text, codex_content_images(items))?;
        if injected && body.is_empty() { return None; }
        if body.len() == text.len() { Some(text) } else { Some(body.to_owned()) }
    } else {
        collect_text(value).filter(|text| !text.trim().is_empty() && !is_codex_injected_block(text))
    }
}

pub(super) fn extract_target(raw: &str) -> Option<String> {
    serde_json::from_str::<Value>(raw).ok().and_then(|value| {
        value
            .get("file_path")
            .or_else(|| value.get("path"))
            .or_else(|| value.get("notebook_path"))
            .or_else(|| value.get("command"))
            .or_else(|| value.get("query"))
            .and_then(Value::as_str)
            .map(str::to_string)
    })
}

fn terminal_events(
    call_id: String,
    tool: String,
    target: Option<String>,
    ok: bool,
    failed: bool,
    output: &str,
) -> Vec<SemanticEventKind> {
    let safe = scrub_for_reading(output);
    let summary = safe.as_deref().and_then(short);
    let mut events = vec![SemanticEventKind::ToolEnd {
        call_id,
        tool: tool.clone(),
        target: target.clone(),
        ok,
        failed,
        unmaskable_output: safe.is_none(),
        summary: summary.clone(),
    }];
    if ok {
        if let Some((path, change)) = file_change(&tool, target.as_deref()) {
            events.push(SemanticEventKind::FileChange { path, change });
        }
    }
    if is_test_command_tool(&tool) {
        for (pass, fail) in explicit_test_results(output) {
            events.push(SemanticEventKind::TestResult { pass, fail });
        }
    }
    if !ok {
        let detail = safe.as_deref().and_then(clear_error_line)
            .map(str::to_string)
            .or(summary)
            .unwrap_or_else(|| "failed".to_string());
        let text = format!("{tool}: {detail}");
        events.push(SemanticEventKind::Error {
            fingerprint: sha256_hex(normalize(&text).as_bytes()),
            text,
        });
    }
    events
}

/// Only tool names observed in the pre-change real-log measurement are
/// admitted. A success does not imply a write for any other tool name.
fn file_change(tool: &str, target: Option<&str>) -> Option<(String, String)> {
    let path = target?.trim();
    if path.is_empty() {
        return None;
    }
    match tool {
        "Edit" => Some((path.to_string(), "modified".to_string())),
        "Write" => Some((path.to_string(), "written".to_string())),
        _ => None,
    }
}

/// Only command runner names observed in the pre-change real-log measurement
/// are considered. TestResult never follows a tool name alone; a recognised
/// explicit result line is also required.
fn is_test_command_tool(tool: &str) -> bool {
    matches!(tool, "Bash" | "PowerShell" | "exec")
}

fn explicit_test_results(output: &str) -> Vec<(u32, u32)> {
    output
        .lines()
        .filter_map(parse_explicit_test_result)
        .collect()
}

/// Accept only complete summary forms seen in real logs: cargo's `test
/// result`, Vitest's `Tests N passed (N)`, and pytest's `= N passed in ... =`.
fn parse_explicit_test_result(line: &str) -> Option<(u32, u32)> {
    let line = line.trim();
    if let Some(rest) = line.strip_prefix("test result: ") {
        let pass = count_before_marker(rest, " passed;")?;
        let fail = count_before_marker(rest, " failed;").unwrap_or(0);
        return Some((pass, fail));
    }
    if let Some(rest) = line.strip_prefix("Tests") {
        let pass = first_number(rest)?;
        if rest.contains(" passed (") {
            return Some((pass, 0));
        }
    }
    if line.starts_with('=') && line.ends_with('=') && line.contains(" passed in ") {
        let pass = count_before_marker(line, " passed in")?;
        let fail = count_before_marker(line, " failed,").unwrap_or(0);
        return Some((pass, fail));
    }
    None
}

fn count_before_marker(text: &str, marker: &str) -> Option<u32> {
    let prefix = text.split_once(marker)?.0;
    prefix.split_whitespace().last()?.parse::<u32>().ok()
}

fn first_number(text: &str) -> Option<u32> {
    text.split_whitespace()
        .find_map(|word| word.parse::<u32>().ok())
}

fn has_nonzero_exit_code(output: &str) -> bool {
    output.lines().any(|line| {
        line.trim()
            .strip_prefix("Exit code:")
            .and_then(|code| code.trim().parse::<i32>().ok())
            .is_some_and(|code| code != 0)
    })
}

/// Whether a Claude tool result says that the call ran and failed. A refused, interrupted or
/// cancelled call carries `is_error` too.
pub(super) fn claude_result_failed(record: &Value, block: &Value) -> bool {
    if block.get("is_error").and_then(Value::as_bool) != Some(true)
        || record.get("toolDenialKind").is_some_and(|kind| !kind.is_null())
    {
        return false;
    }
    let text = collect_text(block.get("content")).unwrap_or_default();
    let text = text.trim_start();
    let text = text.strip_prefix("<tool_use_error>").unwrap_or(text);
    let text = text.strip_prefix("Error: ").unwrap_or(text);
    ![
        "The user doesn't want to proceed with this tool use",
        "The user doesn't want to take this action right now",
        "[Request interrupted by user",
        "Request was aborted",
        "Permission for this action ",
        "Permission to use ",
        "PreToolUse:",
        "Cancelled: ",
        "Sibling tool call errored",
    ]
    .iter()
    .any(|start| text.starts_with(start))
}

fn codex_not_run(text: &str) -> bool {
    ["rejected by user", "aborted by user", "blocked by policy", "declined by user"]
        .iter()
        .any(|mark| text.contains(mark))
}

/// Whether a Codex tool output says that the call ran and failed. Only the lines before
/// "Output:" are Codex's own; the rest is what the command printed.
pub(super) fn codex_output_failed(output: &str) -> bool {
    // The shell tool of older versions writes one JSON object.
    if let Ok(value) = serde_json::from_str::<Value>(output) {
        if let Some(code) = value["metadata"]["exit_code"].as_i64() {
            return code != 0 && !codex_not_run(value["output"].as_str().unwrap_or_default());
        }
    }
    let head: Vec<&str> = output.lines().map(str::trim).take(8).collect();
    let Some(first) = head.first() else { return false };
    if head.iter().any(|line| codex_not_run(line)) {
        return false;
    }
    if *first == "Script failed" {
        return !codex_not_run(output);
    }
    first.starts_with("apply_patch verification failed")
        || first.starts_with("exec_command failed")
        || head.iter().take_while(|line| **line != "Output:").any(|line| {
            line.strip_prefix("Exit code:")
                .or_else(|| line.strip_prefix("Process exited with code"))
                .and_then(|code| code.trim().parse::<i64>().ok())
                .is_some_and(|code| code != 0)
        })
}

/// A finished Codex item that ran and failed. In code mode the commands a script ran are
/// recorded only here: the script's own output says that the script completed.
pub(super) fn codex_item_failed(item: &Value) -> bool {
    let status = item["status"].as_str().unwrap_or_default();
    let failed = status == "failed" || item["exit_code"].as_i64().is_some_and(|code| code != 0);
    failed
        && status != "declined"
        && !item["aggregated_output"]
            .as_str()
            .is_some_and(|text| text.lines().take(2).any(codex_not_run))
}

fn clear_error_line(output: &str) -> Option<&str> {
    output.lines().map(str::trim).find(|line| {
        line.starts_with("error:")
            || line.starts_with("error[")
            || line.starts_with("FAILED")
            || line.starts_with("Traceback")
    })
}

pub(super) fn parse_question(raw: &str) -> (String, PendingInputKind, Vec<PendingOption>) {
    let value = serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
    // AskUserQuestion and request_user_input carry a list. Its choices are picked
    // on the screen, so they are not returned as something to type.
    let listed = value.get("questions").and_then(|questions| questions.get(0));
    let prompt = value
        .get("question")
        .or_else(|| listed.and_then(|first| first.get("question")))
        .or_else(|| value.get("prompt"))
        .or_else(|| value.get("message"))
        // request_permissions states why it asks instead of asking a question.
        .or_else(|| value.get("reason"))
        .and_then(Value::as_str)
        .unwrap_or("Input required")
        .to_string();
    let options: Vec<PendingOption> = value
        .get("options")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .enumerate()
                .filter_map(|(index, item)| {
                    let label = item
                        .get("label")
                        .or_else(|| item.get("text"))
                        .and_then(Value::as_str)
                        .or_else(|| item.as_str())?;
                    let payload = item
                        .get("value")
                        .or_else(|| item.get("payload"))
                        .and_then(Value::as_str)
                        .unwrap_or(label);
                    Some(PendingOption::new(
                        format!("option-{index}"),
                        label.to_string(),
                        payload.to_string(),
                    ))
                })
                .collect()
        })
        .unwrap_or_default();
    let offers_choices = !options.is_empty() || value["questions"].as_array().into_iter().flatten()
        .any(|question| question["options"].as_array().is_some_and(|items| !items.is_empty()));
    let kind = if !offers_choices {
        PendingInputKind::FreeText
    } else {
        PendingInputKind::Choice
    };
    (prompt, kind, options)
}

/// Text the CLI injects into the `user` role on the operator's behalf.
const INJECTED_USER_PREFIXES: [&str; 4] = [
    "<command-name>",
    "<command-message>",
    "<local-command-stdout>",
    "<system-reminder>",
];

/// Model inputs differ from local CLI display records. Explicit notification,
/// peer and continuation-hook inputs may be meta records but do start a turn.
pub(super) fn claude_user_starts_turn(record: &Value, text: &str) -> bool {
    if record.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
        return false;
    }
    let text = text.trim_start();
    if text.is_empty() || ["<command-name>", "<command-message>", "<local-command-stdout>"]
        .iter().any(|prefix| text.starts_with(prefix)) {
        return false;
    }
    if record.pointer("/origin/kind").and_then(Value::as_str) == Some("human")
        || is_machine_user_record(record, text) {
        return true;
    }
    record.get("isMeta").and_then(Value::as_bool) != Some(true) && !is_injected_user_text(text)
}

/// Envelopes of model input that the CLI, another session or a hook wrote.
const MACHINE_USER_PREFIXES: [&str; 5] = [
    "<task-notification>",
    "<peer-message>",
    "<teammate-message>",
    "<stop-hook-feedback>",
    "Stop hook feedback:",
];

pub(super) fn is_machine_user_text(text: &str) -> bool {
    let text = text.trim_start();
    MACHINE_USER_PREFIXES.iter().any(|prefix| text.starts_with(prefix))
}

/// A `user` record the CLI wrote itself: a notice that may start a turn, or
/// the summary left by compaction. Neither is shown as the operator's words.
pub(super) fn is_machine_user_record(record: &Value, text: &str) -> bool {
    if record.get("isCompactSummary").and_then(Value::as_bool) == Some(true) {
        return true;
    }
    match record.pointer("/origin/kind").and_then(Value::as_str) {
        // A person may paste a notice to ask about it.
        Some("human") => false,
        Some("peer" | "task-notification" | "hook" | "stop-hook") => true,
        _ => record.get("turnOrigin").and_then(Value::as_str) == Some("task_notification")
            || is_machine_user_text(text),
    }
}

pub(super) fn is_injected_user_text(text: &str) -> bool {
    let text = text.trim_start();
    INJECTED_USER_PREFIXES
        .iter()
        .any(|prefix| text.starts_with(prefix))
}

fn short(text: &str) -> Option<String> {
    let text = text.trim();
    (!text.is_empty()).then(|| text.chars().take(160).collect())
}

pub(super) fn parse_timestamp(value: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(value)
        .ok()
        .map(|time| time.timestamp_millis())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn human_queued(prompt: &str) -> Value {
        serde_json::json!({"type":"attachment","uuid":"queued-human","timestamp":"2026-11-08T16:03:20Z",
            "attachment":{"type":"queued_command","prompt":prompt,"commandMode":"prompt","origin":{"kind":"human"}}})
    }

    #[test]
    fn human_queued_commands_become_source_bound_user_events() {
        for provider in ["claude", "claude-codex"] {
            let mut adapter = AgentAdapter::new(provider).unwrap();
            let raw = human_queued("Add a closing word.").to_string();
            let range = ByteRange { start: 300, end: 450 };
            let events = adapter.decode_record(&raw, range, 4).unwrap();
            assert_eq!(events.len(), 1);
            assert_eq!(events[0].event_id, "queued-human:0");
            assert_eq!(events[0].source_revision, 4);
            assert_eq!(events[0].source_byte_start, 300);
            assert_eq!(events[0].occurred_at, parse_timestamp("2026-11-08T16:03:20Z").unwrap());
            assert!(matches!(&events[0].kind, SemanticEventKind::UserMessage {
                kind: UserMessageKind::TaskStart, text, ..
            } if text == "Add a closing word."));
            assert!(adapter.decode_record(&raw, range, 5).unwrap().is_empty());
        }
    }

    #[test]
    fn machine_queued_commands_do_not_become_operator_messages() {
        for provider in ["claude", "claude-codex"] {
            for excluded in 0..6 {
                let mut value = human_queued("synthetic notice");
                match excluded {
                    0 => value["attachment"]["commandMode"] = serde_json::json!("task-notification"),
                    1 => value["attachment"]["isMeta"] = serde_json::json!(true),
                    2 => value["attachment"]["origin"]["kind"] = serde_json::json!("peer"),
                    3 => value["isMeta"] = serde_json::json!(true),
                    4 => value["attachment"].as_object_mut().unwrap().remove("origin").map(|_| ()).unwrap(),
                    _ => value["isSidechain"] = serde_json::json!(true),
                }
                let mut adapter = AgentAdapter::new(provider).unwrap();
                assert!(adapter.decode_record(&value.to_string(), ByteRange { start: 0, end: 100 }, 1).unwrap().is_empty(),
                    "{provider}: {excluded}");
            }
        }
    }

    #[test]
    fn queued_prompts_keep_the_existing_instruction_question_and_naming_classification() {
        let mut queued = AgentAdapter::new("claude").unwrap();
        let mut ordinary = AgentAdapter::new("claude").unwrap();
        for (text, expected, question) in [
            ("First instruction", UserMessageKind::TaskStart, false),
            ("Additional instruction", UserMessageKind::TaskChange, false),
            ("yes", UserMessageKind::Answer, true),
            ("違うので戻して", UserMessageKind::Correction, true),
            ("ok", UserMessageKind::Ack, false),
        ] {
            for adapter in [&mut queued, &mut ordinary] {
                adapter.open_questions.clear();
                if question { adapter.open_questions.insert("call".into(), "question".into()); }
            }
            let actual = queued.decode_claude(&human_queued(text));
            let normal = ordinary.decode_claude(&serde_json::json!({"type":"user","message":{"content":text}}));
            assert_eq!(actual, normal);
            assert!(matches!(&actual[0], SemanticEventKind::UserMessage { kind, .. } if *kind == expected));
        }
    }

    #[test]
    fn answer_beats_short_ack_when_a_question_is_open() {
        assert_eq!(
            classify_user_message("y", true, true),
            UserMessageKind::Answer
        );
    }
    #[test]
    fn correction_beats_answer() {
        assert_eq!(
            classify_user_message("違う", true, true),
            UserMessageKind::Correction
        );
    }
    fn decode(adapter: &mut AgentAdapter, line: &str) -> Vec<SemanticEventKind> {
        adapter
            .decode_record(line, ByteRange { start: 0, end: 1 }, 1)
            .unwrap()
            .into_iter()
            .map(|envelope| envelope.kind)
            .collect()
    }

    fn codex_records(records: Vec<Value>) -> Vec<SemanticEventEnvelope> {
        let mut adapter = AgentAdapter::new("codex").unwrap();
        records.into_iter().enumerate().flat_map(|(i, record)| {
            adapter.decode_record(&record.to_string(), ByteRange { start: i as u64, end: i as u64 + 1 }, 1).unwrap()
        }).collect()
    }

    fn codex_input(event_form: bool, turn: Option<&str>, timestamp: &str) -> Value {
        let mut value = if event_form {
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":"repeat this task"}})
        } else {
            serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"repeat this task"}]}})
        };
        value["timestamp"] = serde_json::json!(timestamp);
        if let Some(turn) = turn { value["payload"]["turn_id"] = serde_json::json!(turn); }
        value
    }

    #[test]
    fn codex_pairs_both_user_formats_once_per_provider_turn_in_either_order() {
        for reverse in [false, true] {
            let first = codex_input(reverse, None, "2026-09-08T15:42:18.547Z");
            let second = codex_input(!reverse, None, "2026-09-08T15:42:18.548Z");
            let events = codex_records(vec![
                serde_json::json!({"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}),
                first.clone(),
                serde_json::json!({"type":"turn_context","payload":{"turn_id":"turn-1"}}),
                second.clone(),
                first, second,
            ]);
            assert_eq!(events.len(), 2, "two genuine submissions, each represented twice");
            assert!(events.iter().all(|event| matches!(event.kind, SemanticEventKind::UserMessage { .. })));
        }
    }

    #[test]
    fn codex_preserves_reinputs_across_turns_missing_turns_and_same_format() {
        assert_eq!(codex_records(vec![
            codex_input(false, Some("one"), "2026-09-08T00:00:00Z"),
            codex_input(true, Some("two"), "2026-09-08T00:00:00Z"),
        ]).len(), 2);
        assert_eq!(codex_records(vec![
            codex_input(false, None, "2026-09-08T00:00:00Z"),
            codex_input(true, None, "2026-09-08T00:00:00Z"),
        ]).len(), 2);
        assert_eq!(codex_records(vec![
            codex_input(false, Some("one"), "2026-09-08T00:00:00Z"),
            codex_input(false, Some("one"), "2026-09-08T00:00:01Z"),
        ]).len(), 2);
        for boundary in [
            serde_json::json!({"type":"event_msg","payload":{"type":"task_complete","turn_id":"one"}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":[]}}),
        ] {
            assert_eq!(codex_records(vec![
                codex_input(false, Some("one"), "2026-09-08T00:00:00Z"), boundary,
                codex_input(true, None, "2026-09-08T00:00:01Z"),
            ]).len(), 2);
        }
    }

    #[test]
    fn fix1_b03_pathless_agents_header_is_injected_in_live_and_archive_readers() {
        let text = "# AGENTS.md instructions\n\n<INSTRUCTIONS>\nsynthetic\n</INSTRUCTIONS>";
        assert!(is_codex_injected_block(text));
        for value in [
            serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":text}}),
            serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}}),
        ] {
            let mut adapter = AgentAdapter::new("codex").unwrap();
            assert!(decode(&mut adapter, &value.to_string()).is_empty());
            assert!(super::super::archive_projection::project("codex", &value).is_empty());
        }
    }

    #[test]
    fn c1b_codex_marker_only_user_messages_remain_in_live_and_archive_views() {
        for text in ["# Codex CLI\nExplain this heading", "# AGENTS.md instructions\nExplain this heading",
            "# AGENTS.md instructions", "# AGENTS.md instructions for documentation\nExplain the format",
            "# AGENTS.md instructions for \n\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>",
            "# AGENTS.md instructions for \t\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>", "<INSTRUCTIONS> explain this tag",
            "<user_instructions> explain this tag", "<environment_context> explain this tag",
            "<recommended_plugins> explain this tag", "<plan_mode> explain this tag",
            "<system_reminder> explain this tag"] {
            assert!(!is_codex_injected_block(text), "{text}");
            for value in [
                serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":text}}),
                serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}}),
            ] {
                let mut adapter = AgentAdapter::new("codex").unwrap();
                let events = decode(&mut adapter, &value.to_string());
                assert_eq!(events.len(), 1, "{text}");
                assert!(matches!(&events[0], SemanticEventKind::UserMessage { text: actual, .. } if actual == text));
                let rows = super::super::archive_projection::project("codex", &value);
                assert_eq!(rows.len(), 1, "{text}");
                assert_eq!(rows[0].text, text);
            }
        }
    }

    #[test]
    fn c1b_claude_queued_commands_apply_the_shared_injection_filter() {
        for kind in ["claude", "claude-codex"] {
            for text in ["<system-reminder>synthetic</system-reminder>", "<command-name>/synthetic</command-name>",
                "<local-command-stdout>synthetic</local-command-stdout>"] {
                let value = serde_json::json!({"type":"attachment","attachment":{"type":"queued_command",
                    "commandMode":"prompt","origin":{"kind":"human"},"prompt":text}});
                assert_eq!(claude_human_queued_command(&value), None);
                let mut adapter = AgentAdapter::new(kind).unwrap();
                assert!(decode(&mut adapter, &value.to_string()).is_empty());
                assert!(super::super::archive_projection::project(kind, &value).is_empty());
            }
        }
    }

    #[test]
    fn codex_injected_blocks_require_a_known_leading_marker() {
        for prefix in ["# AGENTS.md instructions", "<INSTRUCTIONS>", "<user_instructions>",
            "<environment_context>", "<recommended_plugins>", "<plan_mode>", "<system_reminder>", "<skill>", "# Codex CLI"] {
            let injected = match prefix {
                "# AGENTS.md instructions" => " \n# AGENTS.md instructions for C:\\synthetic\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>".to_string(),
                "# Codex CLI" => "# Codex CLI\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>".to_string(),
                _ => format!(" \n\t{prefix}synthetic{}", prefix.replacen('<', "</", 1)),
            };
            assert!(is_codex_injected_block(&injected));
            assert!(!is_codex_injected_block(&format!("Explain {prefix} in this text")));
            let record = serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":injected}});
            assert!(codex_records(vec![record]).is_empty());
            for content in [serde_json::json!(injected), serde_json::json!({"text":injected}),
                serde_json::json!([{"type":"input_text","text":injected}])] {
                assert_eq!(collect_codex_user_text(Some(&content)), None);
            }
        }
        for text in ["#AGENTS please keep", "<environment>please keep", "<environment_context_extra>keep",
            "<instructions>keep", "<send_user_message_question_reply>answer",
            "explain <skill> here", "<skill>sample</skill> is a tag", "<skill>unfinished"] {
            assert!(!is_codex_injected_block(text));
        }
    }

    #[test]
    fn codex_user_blocks_hide_startup_context_and_keep_the_first_real_task() {
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let startup = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"# AGENTS.md instructions for C:\\x\n\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>"},
            {"type":"input_text","text":"<environment_context>synthetic</environment_context>"}]}});
        assert!(decode(&mut adapter, &startup.to_string()).is_empty());
        assert!(!adapter.seen_operator_message);
        let request = "次の作業をして";
        let mixed = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<environment_context>synthetic</environment_context>"},
            {"type":"input_text","text":request}]}});
        let events = decode(&mut adapter, &mixed.to_string());
        assert_eq!(events.len(), 1);
        assert!(matches!(&events[0], SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text, .. } if text == request));
        let blocks = serde_json::json!([{"text":" first "},{"text":"<plan_mode>synthetic</plan_mode>"},{"text":"second"}]);
        assert_eq!(collect_codex_user_text(Some(&blocks)).as_deref(), Some(" first \nsecond"));
        for content in [serde_json::json!(""), serde_json::json!({"text":" \n"}), serde_json::json!([])] {
            assert_eq!(collect_codex_user_text(Some(&content)), None);
        }
    }

    #[test]
    fn codex_keeps_operator_markers_inside_text_and_similar_openings() {
        for text in ["Explain <environment_context> in this text", "#AGENTS please keep", "<environment>please keep",
            "<send_user_message_question_reply>answer"] {
            for event_form in [false, true] {
                let mut record = codex_input(event_form, None, "2026-11-08T00:00:00Z");
                if event_form { record["payload"]["message"] = serde_json::json!(text); }
                else { record["payload"]["content"][0]["text"] = serde_json::json!(text); }
                let events = codex_records(vec![record]);
                assert_eq!(events.len(), 1);
                assert!(matches!(&events[0].kind, SemanticEventKind::UserMessage { text: actual, .. } if actual == text));
            }
        }
    }

    #[test]
    fn codex_completed_caption_only_removes_exact_recorded_utf8_ranges() {
        use serde_json::json;
        let text = "[Image #1] 日本語 [Image #1]です。[Image #1]";
        let start = text.rfind("[Image #1]").unwrap();
        let completion = |from: usize, to: usize| json!({"type":"event_msg","payload":{
            "type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":text,
                "text_elements":[{"byte_range":{"start":from,"end":to},"placeholder":"[Image #1]"}]}]}}});
        let shown = codex_image_caption(text, 1).unwrap();
        let valid = completion(start, text.len());
        let source = json!({"type":"user_message","message":text,"local_images":["/tmp/example.png"]});
        assert_eq!(codex_completed_caption(&valid, shown, &source).as_deref(), Some(&text[..start]));
        assert_eq!(codex_completed_caption(&valid, "a different prompt", &source), None);
        let mut different = source.clone();
        different["message"] = json!(shown);
        assert_eq!(codex_completed_caption(&valid, shown, &different), None);
        assert_eq!(codex_completed_caption(&valid, shown, &json!({"type":"user_message","message":text})), None);
        for invalid in [completion(start + 1, start), completion(12, text.len()), completion(start, text.len() + 1)] {
            assert_eq!(codex_completed_caption(&invalid, shown, &source), None);
        }
    }

    #[test]
    fn codex_image_only_inputs_need_attachments_and_do_not_replace_the_first_task() {
        use serde_json::json;
        let photo = json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"});
        let injected = "<environment_context>synthetic</environment_context>";
        let event = |message: &str| json!({"type":"user_message","message":message,"images":["data:image/png;base64,AAAA"]});
        for message in ["", " ", "[Image #1]"] {
            assert_eq!(codex_event_user_text(&event(message)), Some(""));
        }
        assert_eq!(codex_event_user_text(&event(injected)), None);
        let markers = json!([photo, photo, photo, {"text":"[Image #2] \n [Image #3][Image #4]"}]);
        assert_eq!(collect_codex_user_text(Some(&markers)).as_deref(), Some(""));
        assert_eq!(codex_event_user_text(&event("[Image #1]look")), Some("[Image #1]look"));
        assert_eq!(codex_event_user_text(&event("[Image #1] [Image #2]")), Some("[Image #2]"));
        assert_eq!(collect_codex_user_text(Some(&json!([photo, {"text":injected}]))), None);
        assert_eq!(collect_codex_user_text(Some(&json!([{"type":"input_image","image_url":"data:image/png;base64,"}]))), None);
        assert_eq!(collect_codex_user_text(Some(&json!([{"text":"[Image #1]"}]))).as_deref(), Some("[Image #1]"));

        let records = codex_records(vec![
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":[photo]}}),
            codex_input(true, None, "2026-11-08T00:00:00Z"),
        ]);
        assert_eq!(records.len(), 2);
        assert!(matches!(&records[0].kind, SemanticEventKind::UserMessage { text, .. } if text.is_empty()));
        assert!(matches!(&records[1].kind, SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, .. }));
    }

    #[test]
    fn codex_image_mirrors_pair_in_both_orders_without_stripping_typed_tags() {
        use serde_json::json;
        let typed = "<image name=[Image #1] path=/tmp/sample.png>\n</image>";
        for count in [1, 3] {
            let mut content = Vec::new();
            let mut prefix = String::new();
            for n in 1..=count {
                content.extend([
                    json!({"type":"input_text","text":format!("<image name=[Image #{n}] path=/tmp/sample.png>")}),
                    json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"}),
                    json!({"type":"input_text","text":"</image>"}),
                ]);
                prefix.push_str(&format!("[Image #{n}] "));
            }
            content.push(json!({"type":"input_text","text":typed}));
            let response = json!({"type":"response_item","payload":{"role":"user","type":"message","content":content}});
            let event = json!({"type":"event_msg","payload":{"type":"user_message",
                "message":format!("{prefix}{typed}"),"local_images":vec!["/tmp/sample.png"; count]}});
            for (first, second) in [(&event, &response), (&response, &event)] {
                let events = codex_records(vec![json!({"type":"turn_context","payload":{"turn_id":"one"}}),
                    first.clone(), second.clone()]);
                assert_eq!(events.len(), 1);
                assert!(matches!(&events[0].kind, SemanticEventKind::UserMessage { text, .. } if text == typed));
            }
        }
        let literal = json!({"message":"[Image #1] typed","images":[]});
        assert_eq!(codex_event_user_text(&literal), Some("[Image #1] typed"));
    }

    #[test]
    fn codex_filtered_mirrors_pair_across_injection_without_changing_turn_boundaries() {
        for reverse in [false, true] {
            for event_form in [false, true] {
                for (turn, expected) in [(None, 1), (Some("one"), 1), (Some("two"), 2)] {
                    let event = codex_input(true, None, "2026-11-08T00:00:00Z");
                    let mut response = codex_input(false, None, "2026-11-08T00:00:01Z");
                    response["payload"]["content"].as_array_mut().unwrap().insert(0,
                        serde_json::json!({"type":"input_text","text":"<environment_context>synthetic</environment_context>"}));
                    let mut injected = codex_input(event_form, turn, "2026-11-08T00:00:02Z");
                    if event_form { injected["payload"]["message"] = serde_json::json!("<environment_context>synthetic</environment_context>"); }
                    else { injected["payload"]["content"][0]["text"] = serde_json::json!("<environment_context>synthetic</environment_context>"); }
                    let (first, second) = if reverse { (response, event) } else { (event, response) };
                    let events = codex_records(vec![
                        serde_json::json!({"type":"turn_context","payload":{"turn_id":"one"}}), first, injected, second]);
                    assert_eq!(events.len(), expected, "reverse={reverse}, event_form={event_form}, turn={turn:?}");
                    assert!(events.iter().all(|event| matches!(&event.kind, SemanticEventKind::UserMessage { text, .. } if text == "repeat this task")));
                }
            }
        }
    }

    fn grok_line(event_id: &str, timestamp_ms: i64, update: serde_json::Value) -> String {
        serde_json::json!({
            "timestamp": timestamp_ms / 1000,
            "method": "session/update",
            "params": {
                "sessionId": "grok-session",
                "update": update,
                "_meta": {
                    "eventId": event_id,
                    "agentTimestampMs": timestamp_ms
                }
            }
        })
        .to_string()
    }

    #[test]
    fn grok_turn_usage_is_exposed_as_telemetry_without_a_chat_event() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        let line = grok_line(
            "grok-turn-1",
            1_700_000_000_123,
            serde_json::json!({
                "sessionUpdate": "turn_completed",
                "usage": {"inputTokens": 900, "modelCalls": 1, "modelUsage": {"grok-4.6": {}}}
            }),
        );
        assert!(decode(&mut adapter, &line).is_empty());
        let delta = adapter.take_telemetry_delta().expect("telemetry");
        assert_eq!(delta.model.as_deref(), Some("grok-4.6"));
        assert_eq!(delta.occupancy_tokens, Some(900));
    }

    #[test]
    fn only_a_claude_codex_reply_takes_its_window_from_the_model_table() {
        let line = serde_json::json!({
            "type": "assistant",
            "uuid": "ccx-1",
            "message": {"id": "m1", "model": "glm-5.3", "usage": {"input_tokens": 50_000}}
        })
        .to_string();
        for (kind, expected) in [("claude-codex", Some(128_000)), ("claude", None)] {
            let mut adapter = AgentAdapter::new(kind).unwrap();
            adapter.claude_codex_windows = Some(HashMap::from([("glm-5.3".to_string(), 128_000)]));
            decode(&mut adapter, &line);
            let delta = adapter.take_telemetry_delta().expect("telemetry");
            assert_eq!(delta.context_window, expected, "{kind}");
        }
    }

    #[test]
    fn claude_notices_and_compaction_summaries_are_not_operator_messages() {
        for kind in ["claude", "claude-codex"] {
            let mut adapter = AgentAdapter::new(kind).unwrap();
            let notices = [
                serde_json::json!({"type":"user","message":{"content":"<task-notification><task-id>job</task-id></task-notification>"}}),
                serde_json::json!({"type":"user","message":{"content":[{"type":"text","text":"<teammate-message>done</teammate-message>"}]}}),
                serde_json::json!({"type":"user","message":{"content":"Stop hook feedback:\nrun the checks"}}),
                serde_json::json!({"type":"user","origin":{"kind":"peer"},"message":{"content":"from another session"}}),
                serde_json::json!({"type":"user","turnOrigin":"task_notification","message":{"content":"finished"}}),
                serde_json::json!({"type":"user","isCompactSummary":true,"message":{"content":"the earlier work in short"}}),
            ];
            for record in notices {
                assert!(decode(&mut adapter, &record.to_string()).is_empty(), "{kind}: {record}");
            }
            for text in ["Explain <task-notification> in this log", "please continue"] {
                let typed = serde_json::json!({"type":"user","message":{"content":text}});
                assert!(matches!(&decode(&mut adapter, &typed.to_string())[0],
                    SemanticEventKind::UserMessage { text: shown, .. } if shown == text), "{kind}: {text}");
            }
            let pasted = serde_json::json!({"type":"user","origin":{"kind":"human"},
                "message":{"content":"<task-notification> what is this?"}});
            assert_eq!(decode(&mut adapter, &pasted.to_string()).len(), 1);
        }
    }

    #[test]
    fn grok_accepts_user_and_agent_messages_without_concatenating_chunks() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        let user = decode(
            &mut adapter,
            &grok_line(
                "grok-user-1",
                1_700_000_000_123,
                serde_json::json!({
                    "sessionUpdate": "user_message_chunk",
                    "content": {"type": "text", "text": "start this task"}
                }),
            ),
        );
        assert!(matches!(
            &user[0],
            SemanticEventKind::UserMessage {
                kind: UserMessageKind::TaskStart,
                text,
                ..
            } if text == "start this task"
        ));

        let agent = decode(
            &mut adapter,
            &grok_line(
                "grok-agent-1",
                1_700_000_000_456,
                serde_json::json!({
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "first chunk"}
                }),
            ),
        );
        assert!(matches!(
            &agent[0],
            SemanticEventKind::AgentMessage { text } if text == "first chunk"
        ));
    }

    #[test]
    fn grok_tool_end_inherits_tool_and_target_from_tool_call() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        let started = decode(
            &mut adapter,
            &grok_line(
                "grok-tool-start",
                1_700_000_001_000,
                serde_json::json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "grok-call-1",
                    "title": "Read",
                    "kind": "read",
                    "status": "in_progress",
                    "rawInput": {"target_file": "src/lib.rs"}
                }),
            ),
        );
        assert!(matches!(
            &started[0],
            SemanticEventKind::ToolStart { tool, target, .. }
                if tool == "Read" && target.as_deref() == Some("src/lib.rs")
        ));

        let ended = decode(
            &mut adapter,
            &grok_line(
                "grok-tool-end",
                1_700_000_001_500,
                serde_json::json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "grok-call-1",
                    "status": "completed",
                    "rawOutput": "file body"
                }),
            ),
        );
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd {
                call_id,
                tool,
                target,
                ok: true,
                failed: false,
                unmaskable_output: false,
                summary,
            } if call_id == "grok-call-1"
                && tool == "Read"
                && target.as_deref() == Some("src/lib.rs")
                && summary.as_deref() == Some("file body")
        ));
    }

    #[test]
    fn grok_failed_tool_update_is_not_ok() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        decode(
            &mut adapter,
            &grok_line(
                "grok-failed-start",
                1_700_000_002_000,
                serde_json::json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "grok-call-failed",
                    "title": "Execute",
                    "rawInput": {"command": "cargo test"}
                }),
            ),
        );
        let ended = decode(
            &mut adapter,
            &grok_line(
                "grok-failed-end",
                1_700_000_002_500,
                serde_json::json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "grok-call-failed",
                    "status": "failed",
                    "rawOutput": "permission denied"
                }),
            ),
        );
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd { ok: false, .. }
        ));
    }

    #[test]
    fn grok_ignores_thought_hook_and_nonterminal_tool_updates() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        for (event_id, update) in [
            (
                "grok-thought",
                serde_json::json!({
                    "sessionUpdate": "agent_thought_chunk",
                    "content": {"type": "text", "text": "hidden"}
                }),
            ),
            (
                "grok-hook",
                serde_json::json!({
                    "sessionUpdate": "hook_execution",
                    "event_name": "session_start"
                }),
            ),
            (
                "grok-turn",
                serde_json::json!({
                    "sessionUpdate": "turn_completed",
                    "stop_reason": "end_turn"
                }),
            ),
        ] {
            assert!(decode(
                &mut adapter,
                &grok_line(event_id, 1_700_000_003_000, update)
            )
            .is_empty());
        }

        decode(
            &mut adapter,
            &grok_line(
                "grok-progress-start",
                1_700_000_003_500,
                serde_json::json!({
                    "sessionUpdate": "tool_call",
                    "toolCallId": "grok-progress",
                    "title": "Read",
                    "rawInput": {"target_file": "src/lib.rs"}
                }),
            ),
        );
        let progress = decode(
            &mut adapter,
            &grok_line(
                "grok-progress-update",
                1_700_000_003_600,
                serde_json::json!({
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "grok-progress",
                    "title": "Read",
                    "kind": "read"
                }),
            ),
        );
        assert!(progress.is_empty());
    }

    #[test]
    fn grok_uses_event_id_for_deduplication_and_agent_timestamp_for_occurrence() {
        let mut adapter = AgentAdapter::new("grok").unwrap();
        let line = grok_line(
            "grok-duplicate",
            1_700_000_004_123,
            serde_json::json!({
                "sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "one"}
            }),
        );
        let first = adapter
            .decode_record(&line, ByteRange { start: 0, end: 10 }, 7)
            .unwrap();
        let duplicate = adapter
            .decode_record(&line, ByteRange { start: 10, end: 20 }, 8)
            .unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].event_id, "grok-duplicate:0");
        assert_eq!(first[0].occurred_at, 1_700_000_004_123);
        assert!(duplicate.is_empty());
    }

    #[test]
    fn claude_tool_result_block_inside_a_user_record_ends_the_call() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let events = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"u1","message":{"role":"user","content":[{"tool_use_id":"toolu_x","type":"tool_result","content":"ok"}]}}"#,
        );
        assert_eq!(events.len(), 1);
        match &events[0] {
            SemanticEventKind::ToolEnd {
                call_id,
                ok,
                summary,
                ..
            } => {
                assert_eq!(call_id, "toolu_x");
                assert!(ok);
                assert_eq!(summary.as_deref(), Some("ok"));
            }
            other => panic!("expected a toolEnd, got {other:?}"),
        }
    }

    #[test]
    fn claude_tool_end_inherits_the_tool_and_target_of_its_tool_use() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let started = decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_x","name":"Read","input":{"path":"src/lib.rs"}}]}}"#,
        );
        assert!(matches!(&started[0], SemanticEventKind::ToolStart { tool, .. } if tool == "Read"));
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"u2","message":{"role":"user","content":[{"tool_use_id":"toolu_x","type":"tool_result","content":[{"type":"text","text":"file body"}]}]}}"#,
        );
        match &ended[0] {
            SemanticEventKind::ToolEnd {
                tool,
                target,
                summary,
                ..
            } => {
                assert_eq!(tool, "Read");
                assert_eq!(target.as_deref(), Some("src/lib.rs"));
                assert_eq!(summary.as_deref(), Some("file body"));
            }
            other => panic!("expected a toolEnd, got {other:?}"),
        }
    }

    #[test]
    fn claude_tool_result_error_flag_marks_the_call_failed() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let events = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"u3","message":{"role":"user","content":[{"tool_use_id":"toolu_y","type":"tool_result","is_error":true,"content":"boom"}]}}"#,
        );
        assert!(matches!(
            &events[0],
            SemanticEventKind::ToolEnd { ok: false, .. }
        ));
    }

    #[test]
    fn successful_edit_with_file_path_emits_file_change_after_tool_end() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let started = decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"e1","message":{"role":"assistant","content":[{"type":"tool_use","id":"edit-1","name":"Edit","input":{"file_path":"src/live.rs","old_string":"old","new_string":"new"}}]}}"#,
        );
        assert!(
            matches!(&started[0], SemanticEventKind::ToolStart { target, .. } if target.as_deref() == Some("src/live.rs"))
        );
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"e2","message":{"role":"user","content":[{"tool_use_id":"edit-1","type":"tool_result","content":"Done"}]}}"#,
        );
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd { ok: true, .. }
        ));
        assert!(
            matches!(&ended[1], SemanticEventKind::FileChange { path, change } if path == "src/live.rs" && change == "modified")
        );
    }

    #[test]
    fn failed_edit_emits_error_but_not_file_change() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"f1","message":{"role":"assistant","content":[{"type":"tool_use","id":"edit-2","name":"Edit","input":{"file_path":"src/live.rs"}}]}}"#,
        );
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"f2","message":{"role":"user","content":[{"tool_use_id":"edit-2","type":"tool_result","is_error":true,"content":"permission denied"}]}}"#,
        );
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd { ok: false, .. }
        ));
        assert!(
            matches!(&ended[1], SemanticEventKind::Error { text, .. } if text == "Edit: permission denied")
        );
        assert!(!ended
            .iter()
            .any(|event| matches!(event, SemanticEventKind::FileChange { .. })));
    }

    #[test]
    fn explicit_cargo_result_emits_test_result_after_tool_end() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"t1","message":{"role":"assistant","content":[{"type":"tool_use","id":"bash-1","name":"Bash","input":{"command":"cargo test"}}]}}"#,
        );
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"t2","message":{"role":"user","content":[{"tool_use_id":"bash-1","type":"tool_result","content":"test result: ok. 12 passed; 0 failed; 0 ignored;"}]}}"#,
        );
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd { ok: true, .. }
        ));
        assert!(matches!(
            &ended[1],
            SemanticEventKind::TestResult { pass: 12, fail: 0 }
        ));
    }

    #[test]
    fn test_named_command_without_explicit_counts_emits_no_test_result() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"nt1","message":{"role":"assistant","content":[{"type":"tool_use","id":"bash-2","name":"Bash","input":{"command":"cargo test"}}]}}"#,
        );
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"nt2","message":{"role":"user","content":[{"tool_use_id":"bash-2","type":"tool_result","content":"tests are running"}]}}"#,
        );
        assert_eq!(ended.len(), 1);
        assert!(matches!(&ended[0], SemanticEventKind::ToolEnd { .. }));
    }

    #[test]
    fn successful_error_lookalike_emits_no_error() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"se1","message":{"role":"assistant","content":[{"type":"tool_use","id":"bash-3","name":"Bash","input":{"command":"printf error"}}]}}"#,
        );
        let ended = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"se2","message":{"role":"user","content":[{"tool_use_id":"bash-3","type":"tool_result","content":"error: this string is expected output"}]}}"#,
        );
        assert_eq!(ended.len(), 1);
        assert!(matches!(
            &ended[0],
            SemanticEventKind::ToolEnd { ok: true, .. }
        ));
    }

    #[test]
    fn codex_nonzero_exit_code_emits_error() {
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let started = adapter.decode_record(r#"{"type":"response_item","payload":{"type":"function_call","call_id":"exec-1","name":"exec","arguments":"{\"command\":\"cargo test\"}"}}"#, ByteRange { start: 0, end: 1 }, 1).unwrap();
        assert!(matches!(
            started[0].kind,
            SemanticEventKind::ToolStart { .. }
        ));
        let ended = adapter.decode_record(r#"{"type":"response_item","payload":{"type":"function_call_output","call_id":"exec-1","output":"Exit code: 2\nerror: failed"}}"#, ByteRange { start: 1, end: 2 }, 2).unwrap();
        assert!(matches!(
            &ended[0].kind,
            SemanticEventKind::ToolEnd { ok: false, .. }
        ));
        assert!(
            matches!(&ended[1].kind, SemanticEventKind::Error { text, .. } if text == "exec: error: failed")
        );
    }

    #[test]
    fn injected_user_records_never_become_operator_messages() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let meta = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"n1","isMeta":true,"message":{"role":"user","content":"Caveat: the messages below were generated"}}"#,
        );
        assert!(meta.is_empty(), "isMeta record produced {meta:?}");
        let command = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"n2","message":{"role":"user","content":[{"type":"text","text":"<command-name>junbi</command-name>"}]}}"#,
        );
        assert!(
            command.is_empty(),
            "slash-command scaffolding produced {command:?}"
        );
        let reminder = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"n3","message":{"role":"user","content":"<system-reminder>do not mention this</system-reminder>"}}"#,
        );
        assert!(reminder.is_empty(), "system reminder produced {reminder:?}");
        let stdout = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"n4","message":{"role":"user","content":"<local-command-stdout>done</local-command-stdout>"}}"#,
        );
        assert!(
            stdout.is_empty(),
            "local command output produced {stdout:?}"
        );
    }

    #[test]
    fn sidechain_records_contribute_neither_messages_nor_tool_events() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let prompt = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"s1","isSidechain":true,"message":{"role":"user","content":[{"type":"text","text":"sub-agent task"}]}}"#,
        );
        assert!(prompt.is_empty(), "sidechain prompt produced {prompt:?}");
        let tool_use = decode(
            &mut adapter,
            r#"{"type":"assistant","uuid":"s2","isSidechain":true,"message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_s","name":"Grep","input":{"path":"x"}}]}}"#,
        );
        assert!(
            tool_use.is_empty(),
            "sidechain tool_use produced {tool_use:?}"
        );
        let tool_result = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"s3","isSidechain":true,"message":{"role":"user","content":[{"tool_use_id":"toolu_s","type":"tool_result","content":"ok"}]}}"#,
        );
        assert!(
            tool_result.is_empty(),
            "sidechain tool_result produced {tool_result:?}"
        );
    }

    #[test]
    fn a_user_record_carrying_both_text_and_a_tool_result_emits_both() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let events = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"u5","message":{"role":"user","content":[{"type":"text","text":"keep going"},{"tool_use_id":"toolu_z","type":"tool_result","content":"ok"}]}}"#,
        );
        assert_eq!(events.len(), 2);
        assert!(
            matches!(&events[0], SemanticEventKind::UserMessage { text, .. } if text == "keep going")
        );
        assert!(
            matches!(&events[1], SemanticEventKind::ToolEnd { call_id, .. } if call_id == "toolu_z")
        );
    }

    #[test]
    fn claude_codex_decodes_with_the_claude_transcript_shape() {
        let mut adapter = AgentAdapter::new("claude-codex").unwrap();
        let events = decode(
            &mut adapter,
            r#"{"type":"user","uuid":"cc1","message":{"role":"user","content":[{"type":"text","text":"build it"},{"tool_use_id":"toolu_c","type":"tool_result","content":"ok"}]}}"#,
        );
        assert_eq!(events.len(), 2);
        assert!(matches!(
            &events[0],
            SemanticEventKind::UserMessage {
                kind: UserMessageKind::TaskStart,
                ..
            }
        ));
        assert!(
            matches!(&events[1], SemanticEventKind::ToolEnd { call_id, .. } if call_id == "toolu_c")
        );
    }

    #[test]
    fn codex_question_tracks_call_id_across_records() {
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let start = adapter.decode_record(r#"{"type":"response_item","timestamp":"2026-01-01T00:00:00Z","payload":{"type":"function_call","call_id":"c1","name":"request_user_input","arguments":"{\"question\":\"go?\",\"options\":[\"yes\"]}"}}"#, ByteRange { start: 0, end: 1 }, 1).unwrap();
        assert!(matches!(start[0].kind, SemanticEventKind::Question { .. }));
        let end = adapter.decode_record(r#"{"type":"response_item","timestamp":"2026-01-01T00:00:01Z","payload":{"type":"function_call_output","call_id":"c1","output":"ok"}}"#, ByteRange { start: 1, end: 2 }, 2).unwrap();
        assert!(matches!(
            end[0].kind,
            SemanticEventKind::QuestionResolved { .. }
        ));
    }

    #[test]
    fn a_listed_question_shows_its_own_words_and_offers_nothing_to_type() {
        use serde_json::json;
        let listed = |options: Value, later: Value| json!({"questions":[
            {"header":"Order","question":"Which order?","multiSelect":false,"options":options},
            {"header":"Size","question":"Which size?","options":later}]});
        let choices = json!([{"label":"By date","description":"oldest first"},{"label":"By name"}]);
        for (input, kind) in [
            (listed(choices.clone(), json!([])), PendingInputKind::Choice),
            (listed(json!([]), choices), PendingInputKind::Choice),
            (listed(json!([]), json!([])), PendingInputKind::FreeText),
        ] {
            let (prompt, asked, options) = parse_question(&input.to_string());
            assert_eq!((prompt.as_str(), asked, options.len()), ("Which order?", kind, 0));
        }
        let (prompt, asked, options) = parse_question(r#"{"question":"Proceed?","options":["Yes","No"]}"#);
        assert_eq!((prompt.as_str(), asked, options.len()), ("Proceed?", PendingInputKind::Choice, 2));
        assert_eq!(parse_question(r#"{"questions":[]}"#).0, "Input required");
    }

    #[test]
    fn claude_assistant_usage_is_exposed_as_telemetry() {
        let mut adapter = AgentAdapter::new("claude").unwrap();
        let _ = decode(
            &mut adapter,
            r#"{"type":"assistant","requestId":"req_1","effort":"high","uuid":"u1","message":{"id":"m1","model":"claude-sonnet-4-6","role":"assistant","content":[{"type":"text","text":"hi"}],"usage":{"input_tokens":2,"output_tokens":10,"cache_read_input_tokens":1000,"cache_creation_input_tokens":500}}}"#,
        );
        let delta = adapter.take_telemetry_delta().expect("telemetry");
        assert_eq!(delta.model.as_deref(), Some("claude-sonnet-4-6"));
        assert_eq!(delta.effort.as_deref(), Some("high"));
        assert_eq!(delta.occupancy_tokens, Some(1502));
        assert_eq!(delta.turn_inc, 1);
    }

    #[test]
    fn codex_token_count_is_exposed_as_telemetry_without_a_chat_event() {
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let _ = adapter
            .decode_record(
                r#"{"type":"turn_context","payload":{"model":"gpt-5.5","effort":"high"}}"#,
                ByteRange { start: 0, end: 80 },
                1,
            )
            .unwrap();
        let _ = adapter.take_telemetry_delta();
        let events = adapter
            .decode_record(
                r#"{"timestamp":"2026-08-04T00:00:02.000Z","ordinal":1,"type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"output_tokens":100,"total_tokens":1100},"last_token_usage":{"input_tokens":1000,"cached_input_tokens":400,"cache_write_input_tokens":0,"output_tokens":100,"total_tokens":1100}}}}"#,
                ByteRange { start: 81, end: 400 },
                2,
            )
            .unwrap();
        assert!(events.is_empty());
        let delta = adapter.take_telemetry_delta().expect("telemetry");
        assert_eq!(delta.occupancy_tokens, Some(1100));
        assert_eq!(delta.turn_inc, 1);
        assert_eq!(delta.model.as_deref(), Some("gpt-5.5"));
    }
}
