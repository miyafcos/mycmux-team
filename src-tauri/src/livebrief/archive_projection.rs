//! Record-local archive presentation. No reducer, clock, telemetry, PTY or DB.
use std::collections::HashMap;
use serde_json::Value;
use super::adapter::{claude_human_queued_command, claude_result_failed, codex_item_failed, codex_output_failed, collect_codex_user_text, collect_text, extract_target, codex_event_user_text, is_injected_user_text, is_machine_user_record, parse_question, parse_timestamp};
use super::archive_scan::STRUCTURED_BYTES;
use super::sha256_hex;

#[derive(Clone, Debug)]
pub struct Draft {
    pub slot: u32,
    pub kind: &'static str,
    pub text: String,
    pub timestamp: Option<i64>,
    pub call_id: Option<String>,
    pub tool: Option<String>,
    pub target: Option<String>,
    pub aliases: Vec<String>,
    pub user_form: Option<bool>,
    pub legacy_index: Option<u32>,
    pub failed: bool,
    pub turn_end: Option<bool>,
}

/// A lexical admission pass runs BEFORE serde allocates a Value. Conservative
/// limits also bound object/array metadata, not just the raw input or depth.
pub fn bounded_value(raw: &[u8]) -> Result<Value, &'static str> {
    if raw.len() > STRUCTURED_BYTES { return Err("oversizedRecord"); }
    let mut depth = 0usize; let mut tokens = 0usize;
    let mut quoted = false; let mut escape = false;
    let mut elements = [0usize; 64];
    for byte in raw {
        if quoted {
            if escape { escape = false; } else if *byte == b'\\' { escape = true; } else if *byte == b'"' { quoted = false; }
            continue;
        }
        match byte {
            b'"' => { quoted = true; tokens += 1; }
            b'{' | b'[' => {
                if depth == 64 { return Err("complexRecord"); }
                elements[depth] = 0; depth += 1; tokens += 1;
            }
            b'}' | b']' => { depth = depth.saturating_sub(1); }
            b',' => {
                tokens += 1;
                if depth > 0 { elements[depth - 1] += 1; if elements[depth - 1] >= 4096 { return Err("complexRecord"); } }
            }
            _ => {}
        }
        if tokens > 32768 { return Err("complexRecord"); }
    }
    serde_json::from_slice(raw).map_err(|_| "invalidRecord")
}

pub fn check_identity(kind: &str, id: &str, value: &Value) -> Result<(), String> {
    if kind == "codex" {
        if value["type"] == "session_meta" && value["payload"]["id"].as_str() != Some(id) { return Err("identityMismatch".into()); }
    } else if value["isSidechain"] != true {
        for key in ["sessionId", "session_id"] {
            if value.get(key).is_some_and(|v| v.as_str() != Some(id)) { return Err("identityMismatch".into()); }
        }
    }
    Ok(())
}

pub fn project(kind: &str, value: &Value) -> Vec<Draft> {
    let mut out = project_rows(kind, value);
    for draft in out.iter_mut().filter(|draft| draft.kind == "assistant") {
        draft.turn_end = turn_end(kind, value);
    }
    for draft in out.iter_mut().filter(|draft| draft.kind == "toolResult") {
        let payload = value.get("payload").unwrap_or(value);
        draft.failed = if kind != "codex" {
            // A result's slot is its block's place in the message; a top-level result has none.
            let block = draft.slot.checked_sub(1)
                .and_then(|index| value.get("message").unwrap_or(value)["content"].get(index as usize));
            claude_result_failed(value, block.unwrap_or(value))
        } else if payload["type"] == "item_completed" {
            codex_item_failed(&payload["item"])
        } else {
            codex_output_failed(&collect_text(payload.get("output")).unwrap_or_default())
        };
    }
    out
}

/// Whether the AI handed back to the person with this text. A record that does not say stays unknown.
fn turn_end(kind: &str, value: &Value) -> Option<bool> {
    if kind == "codex" {
        return match value.get("payload").unwrap_or(value)["phase"].as_str()? {
            "commentary" => Some(false),
            "final_answer" => Some(true),
            _ => None,
        };
    }
    match value.get("message").unwrap_or(value)["stop_reason"].as_str()? {
        "tool_use" | "pause_turn" => Some(false),
        "end_turn" | "stop_sequence" | "max_tokens" | "refusal" | "model_context_window_exceeded" => Some(true),
        _ => None,
    }
}

fn project_rows(kind: &str, value: &Value) -> Vec<Draft> {
    let mut out = Vec::new();
    let mut legacy_index = Some(0u32);
    if kind != "codex" && value["isSidechain"] == true { return out; }
    let timestamp = value["timestamp"].as_str().and_then(parse_timestamp);
    let native = value["uuid"].as_str().or(value["id"].as_str()).or(value["payload"]["id"].as_str());
    let message = value.get("message").unwrap_or(value);
    let mut push = |slot: u32, kind: &'static str, text: String, call: Option<String>, tool: Option<String>, target: Option<String>, form: Option<bool>| {
        let operational = matches!(kind, "user" | "assistant" | "toolCall" | "toolResult" | "question")
            && !(value["type"] == "assistant" && message["content"].is_string());
        let index = if operational { legacy_index } else { None };
        let mut aliases = native.filter(|id| id.len() <= 256).map(|id| vec![id.to_string()]).unwrap_or_default();
        if let (Some(id), Some(index)) = (native.filter(|id| id.len() <= 240), index) { aliases.push(format!("{id}:{index}")); }
        if operational { legacy_index = if kind == "toolResult" { None } else { legacy_index.map(|n| n+1) }; }
        out.push(Draft { slot, kind, text, timestamp, call_id: call, tool, target, aliases, user_form: form, legacy_index: if native.is_none() { index } else { None }, failed: false, turn_end: None });
    };
    let outer = value["type"].as_str().unwrap_or_default();
    let payload = value.get("payload").unwrap_or(value);
    if kind == "codex" {
        let inner = payload["type"].as_str().unwrap_or_default();
        match (outer, inner) {
            ("event_msg", "user_message") => {
                if let Some(text) = codex_event_user_text(payload) {
                    push(0, "user", text.to_string(), None, None, None, Some(true));
                }
            }
            ("response_item", "message") => {
                let text = if payload["role"] == "user" { collect_codex_user_text(payload.get("content")) }
                    else { collect_text(payload.get("content")) };
                if let Some(text) = text {
                    match payload["role"].as_str() {
                        Some("user") => push(0, "user", text, None, None, None, Some(false)),
                        Some("assistant") => push(0, "assistant", text, None, None, None, None),
                        _ => {}
                    }
                }
                if payload["role"] == "user" {
                    for (index, part) in payload["content"].as_array().into_iter().flatten().enumerate() {
                        if part["type"] == "input_image" {
                            push(index as u32 + 1, "attachment", RECORDED_IMAGE.into(), None, None, None, None);
                        }
                    }
                }
            }
            ("response_item", "function_call" | "custom_tool_call") => {
                let tool = payload["name"].as_str().unwrap_or("unknown");
                let raw = payload[if inner == "custom_tool_call" { "input" } else { "arguments" }].as_str().unwrap_or_default();
                let question = matches!(tool, "request_user_input" | "request_permissions");
                let text = if question { question_text(raw) } else { raw.to_string() };
                let target = if question { question_ids(raw) } else { bounded_target(raw) };
                push(0, if question { "question" } else { "toolCall" }, text, string(payload, "call_id"), Some(tool.into()), target, None);
            }
            ("response_item", "function_call_output" | "custom_tool_call_output") => {
                push(0, "toolResult", collect_text(payload.get("output")).unwrap_or_default(), string(payload, "call_id"), None, None, None);
            }
            // Codex's own tools have no common argument field: show what was recorded.
            ("response_item", "web_search_call" | "tool_search_call" | "image_generation_call") => {
                let detail = payload.get("action").or_else(|| payload.get("arguments"));
                let target = detail.and_then(|v| v.as_str().map_or_else(|| bounded_target(&v.to_string()), bounded_target));
                push(0, "toolCall", recorded_fields(payload), string(payload, "call_id"), inner.strip_suffix("_call").map(str::to_string), target, None);
            }
            ("response_item", "tool_search_output") => {
                push(0, "toolResult", recorded_fields(payload), string(payload, "call_id"), None, None, None);
            }
            ("compacted", _) => push(0, "boundary", COMPACTED.into(), None, None, None, None),
            ("event_msg", "thread_rolled_back") => push(0, "boundary", "直前のやり取りは取り消されました".into(), None, None, None, None),
            // A command inside a script fails only here; the other finished items repeat rows above.
            ("event_msg", "item_completed") if codex_item_failed(&payload["item"]) => {
                let item = &payload["item"];
                let command = item["command"].as_str().map(str::to_string).unwrap_or_else(|| item["command"].as_array()
                    .into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" "));
                let text = item["aggregated_output"].as_str().filter(|text| !text.trim().is_empty())
                    .map_or_else(|| command.clone(), str::to_string);
                let target = (!command.is_empty()).then(|| command.chars().take(512).collect());
                push(0, "toolResult", text, string(item, "id"), string(item, "type"), target, None);
            }
            ("event_msg", "turn_aborted") if payload["reason"] == "interrupted" => {
                push(0, "boundary", "中断しました".into(), None, None, None, None);
            }
            ("session_meta" | "turn_context" | "world_state", _) | ("response_item", "reasoning") | ("event_msg", "task_started" | "task_complete" | "turn_aborted" | "token_count" | "agent_message" | "agent_reasoning") => {}
            // Each repeats a record shown above.
            ("event_msg", "context_compacted" | "exec_command_end" | "mcp_tool_call_end" | "patch_apply_end" | "web_search_end" | "image_generation_end") => {}
            _ => push(0, "diagnostic", "未対応の記録（元の記録を表示できます）".into(), None, None, None, None),
        }
        return out;
    }
    match outer {
        "attachment" if matches!(kind, "claude" | "claude-codex") => {
            if let Some(text) = claude_human_queued_command(value) {
                push(0, "user", text.into(), None, None, None, None);
            }
        }
        "user" => {
            let text = if let Some(blocks) = message["content"].as_array() {
                let text = blocks.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).collect::<Vec<_>>().join("\n");
                (!text.trim().is_empty()).then_some(text)
            } else { collect_text(message.get("content")) };
            if text.as_deref().is_some_and(|s| s.trim_start().starts_with("[Request interrupted by user")) {
                push(0, "boundary", "中断しました".into(), None, None, None, None);
            } else if let Some(text) = text.filter(|s| value["isMeta"] != true && !is_injected_user_text(s) && !is_machine_user_record(value, s)) {
                push(0, "user", text, None, None, None, None);
            }
            if let Some(blocks) = message["content"].as_array() {
                for (index, block) in blocks.iter().enumerate() {
                    if block["type"] == "tool_result" {
                        push(index as u32 + 1, "toolResult", collect_text(block.get("content")).unwrap_or_default(), string(block, "tool_use_id").or_else(|| string(block, "toolUseId")), None, None, None);
                    } else if matches!(block["type"].as_str(), Some("image" | "document")) {
                        push(index as u32 + 1, "attachment", "添付資料（会話記録）".into(), None, None, None, None);
                    }
                }
            }
        }
        "assistant" => {
            if let Some(text) = message["content"].as_str() { push(0, "assistant", text.into(), None, None, None, None); }
            if let Some(blocks) = message["content"].as_array() {
                for (index, block) in blocks.iter().enumerate() {
                    let slot = index as u32 + 1;
                    match block["type"].as_str() {
                        Some("text") => push(slot, "assistant", block["text"].as_str().unwrap_or_default().into(), None, None, None, None),
                        Some("tool_use") => {
                            let tool = block["name"].as_str().unwrap_or("unknown");
                            let raw = block.get("input").map(Value::to_string).unwrap_or_default();
                            let question = matches!(tool, "AskUserQuestion" | "ask_user_question");
                            let text = if question { question_text(&raw) } else { raw.clone() };
                            push(slot, if question { "question" } else { "toolCall" }, text, string(block, "id"), Some(tool.into()), bounded_target(&raw), None);
                        }
                        Some("image" | "document") => push(slot, "attachment", "添付資料（会話記録）".into(), None, None, None, None),
                        Some("thinking" | "redacted_thinking") => {}
                        _ => push(slot, "diagnostic", "未対応の内容（元の記録を表示できます）".into(), None, None, None, None),
                    }
                }
            }
        }
        "tool_result" => push(0, "toolResult", collect_text(value.get("content")).unwrap_or_default(), string(value, "tool_use_id").or_else(|| string(value, "toolUseId")), None, None, None),
        "system" if value["subtype"] == "compact_boundary" => push(0, "boundary", COMPACTED.into(), None, None, None, None),
        "system" | "progress" | "file-history-snapshot" | "queue-operation" | "summary"
        | "custom-title" | "ai-title" | "agent-name" | "last-prompt" => {}
        "api-request" | "api-request-blob" | "api-request-shape" | "atis-latch" | "mode"
        | "permission-mode" | "session-owner" | "file-history-delta" | "tools-used" | "cost-state"
            if matches!(kind, "claude" | "claude-codex") => {}
        _ => push(0, "diagnostic", "未対応の記録（元の記録を表示できます）".into(), None, None, None, None),
    }
    out
}
pub const COMPACTED: &str = "会話の要約・圧縮";
pub const RECORDED_IMAGE: &str = "画像 (端末で確認してください)";
/// A Codex item without the fields that only identify it, or hold image bytes.
fn recorded_fields(payload: &Value) -> String {
    let mut fields = payload.clone();
    if let Some(map) = fields.as_object_mut() {
        for key in ["type", "id", "call_id", "result"] { map.remove(key); }
    }
    fields.to_string()
}
fn string(v: &Value, key: &str) -> Option<String> { v[key].as_str().filter(|s| !s.is_empty()).map(str::to_string) }
fn bounded_target(raw: &str) -> Option<String> {
    if bounded_value(raw.as_bytes()).is_err() { return None; }
    extract_target(raw)
}
fn question_text(raw: &str) -> String {
    // JSON embedded in a string needs its own structural admission before
    // the existing pure helper can allocate a second Value.
    let Ok(value) = bounded_value(raw.as_bytes()) else { return raw.to_string(); };
    if let Some(text) = listed_questions(&value) { return text; }
    let (prompt, _, options) = parse_question(raw);
    std::iter::once(prompt.as_str()).chain(options.iter().map(|o| o.label.as_str()))
        .map(on_one_line).collect::<Vec<_>>().join("\n")
}
/// What Codex files the answers under, one line for each question: they come back in no particular order.
fn question_ids(raw: &str) -> Option<String> {
    let value = bounded_value(raw.as_bytes()).ok()?;
    let ids = value["questions"].as_array()?.iter().map(|question| question["id"].as_str()).collect::<Option<Vec<_>>>()?;
    (ids.len() > 1).then(|| ids.join("\n"))
}
/// A question and its choices are each a line of the text, so a line break inside one has to look different.
fn on_one_line(part: &str) -> String { part.replace('\n', "\u{2028}") }
/// AskUserQuestion and request_user_input carry a list of questions.
fn listed_questions(value: &Value) -> Option<String> {
    let blocks = value["questions"].as_array()?.iter().filter_map(|question| {
        let mut lines = vec![question["question"].as_str()?];
        lines.extend(question["options"].as_array().into_iter().flatten()
            .filter_map(|option| option["label"].as_str().or(option.as_str())));
        Some(lines.into_iter().map(on_one_line).collect::<Vec<_>>().join("\n"))
    }).collect::<Vec<_>>();
    (!blocks.is_empty()).then(|| blocks.join("\n\n"))
}

pub fn turn_key(turn: &str) -> String { sha256_hex(turn.as_bytes()) }

/// Replay only the SELECTED digests. Each digest needs a signed counter,
/// rather than an unbounded vector of every earlier prompt. Opposite forms
/// consume one unmatched occurrence; resets preserve/clear turns exactly as
/// the operational adapter does. This state can resume at any LF boundary.
#[derive(Default, Clone)]
pub struct PairContext {
    pub turn: Option<String>,
    pub counts: HashMap<String, i64>,
}
impl PairContext {
    pub fn selected(digests: impl Iterator<Item = String>) -> Self {
        Self { turn: None, counts: digests.map(|d| (d, 0)).collect() }
    }
    pub fn apply(&mut self, value: &Value, users: &[Draft]) -> bool {
        let p = value.get("payload").unwrap_or(value);
        let outer = value["type"].as_str().unwrap_or_default(); let inner = p["type"].as_str().unwrap_or_default();
        let user = (outer == "event_msg" && inner == "user_message") || (outer == "response_item" && inner == "message" && p["role"] == "user");
        let turn = p["turn_id"].as_str().or(value["turn_id"].as_str()).filter(|s| !s.is_empty()).map(turn_key);
        if outer == "turn_context" || (outer == "event_msg" && inner == "task_started") || (user && turn.is_some()) {
            if self.turn != turn || turn.is_none() { self.reset(); self.turn = turn; }
        } else if !user && ((outer == "response_item" && matches!(inner, "message" | "function_call" | "custom_tool_call")) || (outer == "event_msg" && inner == "agent_message")) {
            self.reset();
        }
        if outer == "event_msg" && matches!(inner, "task_complete" | "turn_aborted") { self.reset(); self.turn = None; }
        let Some(draft) = users.iter().find(|d| d.user_form.is_some()) else { return false; };
        if self.turn.is_none() { return false; }
        let Some(count) = self.counts.get_mut(&sha256_hex(draft.text.as_bytes())) else { return false; };
        let sign = if draft.user_form == Some(true) { 1 } else { -1 };
        let paired = *count != 0 && count.signum() != sign;
        *count = count.saturating_add(sign);
        paired
    }
    fn reset(&mut self) { for count in self.counts.values_mut() { *count = 0; } }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn queued_command() -> Value {
        json!({"type":"attachment","uuid":"queued","timestamp":"2026-11-08T16:03:20Z",
            "attachment":{"type":"queued_command","prompt":"Add a closing word.",
                "commandMode":"prompt","origin":{"kind":"human"}}})
    }

    #[test]
    fn human_queued_command_is_a_user_at_its_file_position_not_its_earlier_timestamp() {
        for provider in ["claude", "claude-codex"] {
            let rows = [
                json!({"type":"tool_result","timestamp":"2026-11-08T16:03:35Z","content":"done"}),
                queued_command(),
                json!({"type":"assistant","message":{"content":"Final reply."}}),
            ].iter().flat_map(|record| project(provider, record)).collect::<Vec<_>>();
            assert_eq!(rows.iter().map(|row| row.kind).collect::<Vec<_>>(), vec!["toolResult", "user", "assistant"]);
            assert_eq!(rows[1].text, "Add a closing word.");
            assert_eq!(rows[1].slot, 0);
            assert!(rows[1].timestamp < rows[0].timestamp);
            assert_eq!(rows[1].aliases, vec!["queued", "queued:0"]);
            for excluded in 0..5 {
                let mut record = queued_command();
                match excluded {
                    0 => record["attachment"]["commandMode"] = json!("task-notification"),
                    1 => record["attachment"]["isMeta"] = json!(true),
                    2 => record["attachment"]["origin"]["kind"] = json!("peer"),
                    3 => record["isMeta"] = json!(true),
                    _ => record["attachment"].as_object_mut().unwrap().remove("origin").map(|_| ()).unwrap(),
                }
                assert!(project(provider, &record).is_empty(), "{provider}: {excluded}");
            }
            assert!(project(provider, &json!({"type":"queue-operation","operation":"enqueue","content":"Add a closing word."})).is_empty());
        }
    }

    #[test]
    fn claude_notices_and_summaries_are_not_shown_as_the_operator() {
        for provider in ["claude", "claude-codex"] {
            let notice = json!({"type":"user","message":{"content":"<task-notification><task-id>job</task-id></task-notification>"}});
            assert!(project(provider, &notice).is_empty(), "{provider}");
            let peer = json!({"type":"user","origin":{"kind":"peer"},"message":{"content":"from another session"}});
            assert!(project(provider, &peer).is_empty(), "{provider}");

            // The boundary and summary records written by a real compaction.
            let boundary = json!({"type":"system","subtype":"compact_boundary","content":"Conversation compacted"});
            let summary = json!({"type":"user","isVisibleInTranscriptOnly":true,"isCompactSummary":true,
                "message":{"role":"user","content":"H11_SUMMARY <system-reminder>fixture</system-reminder>"}});
            let rows = [boundary, summary].iter().flat_map(|record| project(provider, record)).collect::<Vec<_>>();
            assert_eq!(rows.iter().map(|row| row.kind).collect::<Vec<_>>(), vec!["boundary"], "{provider}");

            for content in [json!("[Request interrupted by user]"),
                json!([{"type":"text","text":"[Request interrupted by user for tool use]"}])] {
                let rows = project(provider, &json!({"type":"user","message":{"content":content}}));
                assert_eq!((rows.len(), rows[0].kind, rows[0].text.as_str()), (1, "boundary", "中断しました"), "{provider}");
            }
            let quoted = "Please inspect this log: [Request interrupted by user] <task-notification>";
            let rows = project(provider, &json!({"type":"user","message":{"content":quoted}}));
            assert_eq!((rows[0].kind, rows[0].text.as_str()), ("user", quoted), "{provider}");
        }
    }

    #[test]
    fn slash_only_claude_records_and_known_bookkeeping_have_no_items_or_diagnostics() {
        for provider in ["claude", "claude-codex"] {
            let mut records = vec![
                json!({"type":"last-prompt","lastPrompt":"/usage"}),
                json!({"type":"mode"}), json!({"type":"permission-mode"}), json!({"type":"session-owner"}),
                json!({"type":"attachment","attachment":{"type":"hook_success"}}),
                json!({"type":"attachment","attachment":{"type":"hook_success"}}),
                json!({"type":"atis-latch"}),
            ];
            records.extend((0..6).map(|_| json!({"type":"system","subtype":"local_command"})));
            let rows = records.iter().flat_map(|record| project(provider, record)).collect::<Vec<_>>();
            assert!(rows.is_empty(), "{provider}: slash-only items include diagnostics");
            for kind in ["api-request", "api-request-blob", "api-request-shape", "atis-latch", "mode",
                "permission-mode", "session-owner", "file-history-delta", "tools-used", "cost-state"] {
                assert!(project(provider, &json!({"type":kind})).is_empty(), "{provider}: {kind}");
            }
            for kind in ["environment", "deferred_tools_record", "silent_turn_reminder", "hook_additional_context",
                "file", "hook_cancelled", "prompt_snapshot", "nested_memory", "skill_listing", "date", "task_status", "model", "future-attachment"] {
                assert!(project(provider, &json!({"type":"attachment","attachment":{"type":kind}})).is_empty(), "{provider}: {kind}");
            }
            assert_eq!(project(provider, &json!({"type":"future-record"}))[0].kind, "diagnostic");
        }
    }

    #[test]
    fn claude_queued_and_bookkeeping_rules_do_not_change_other_provider_projection() {
        for provider in ["codex", "grok"] {
            assert_eq!(project(provider, &queued_command())[0].kind, "diagnostic");
            assert_eq!(project(provider, &json!({"type":"mode"}))[0].kind, "diagnostic");
        }
    }

    #[test]
    fn structural_slots_repeat_native_ids_and_standalone_results_are_preserved() {
        let v = json!({"type":"assistant","uuid":"same","message":{"content":[{"type":"thinking"},{"type":"text","text":"hello"},{"type":"tool_use","name":"Read","input":{}}]}});
        let rows = project("claude", &v); assert_eq!(rows.iter().map(|r| r.slot).collect::<Vec<_>>(), vec![2,3]);
        assert_eq!(project("claude", &v).len(), 2); assert!(rows[0].timestamp.is_none());
        let result = project("claude", &json!({"type":"tool_result","content":"FULL output"}));
        assert_eq!(result[0].kind, "toolResult"); assert_eq!(result[0].call_id, None);
    }
    #[test]
    fn foreign_identity_is_never_a_fallback_and_sidechains_are_excluded() {
        assert!(check_identity("claude", "a", &json!({"sessionId":"b"})).is_err());
        assert!(check_identity("codex", "a", &json!({"type":"session_meta","payload":{"id":"b","session_id":"a"}})).is_err());
        assert!(project("claude", &json!({"type":"assistant","isSidechain":true,"message":{"content":"hidden"}})).is_empty());
        assert!(project("claude", &json!({"type":"user","message":{"content":"<system-reminder> hidden"}})).is_empty());
    }
    #[test]
    fn mirror_pairs_are_once_per_proven_turn_and_work_resets_only_pairs() {
        let digest = sha256_hex(b"repeat"); let mut context = PairContext::selected([digest].into_iter());
        let event = json!({"type":"event_msg","payload":{"type":"user_message","message":"repeat"}});
        let response = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"repeat"}]}});
        assert!(!context.apply(&event, &project("codex", &event)));
        assert!(!context.apply(&response, &project("codex", &response)));
        context.apply(&json!({"type":"turn_context","payload":{"turn_id":"t"}}), &[]);
        assert!(!context.apply(&event, &project("codex", &event))); assert!(!context.apply(&event, &project("codex", &event)));
        assert!(context.apply(&response, &project("codex", &response))); assert!(context.apply(&response, &project("codex", &response)));
        context.apply(&json!({"type":"event_msg","payload":{"type":"agent_message"}}), &[]);
        assert_eq!(context.turn, Some(turn_key("t")));
        assert!(!context.apply(&response, &project("codex", &response)));
        assert!(context.apply(&event, &project("codex", &event)));
    }
    #[test]
    fn parser_limits_precede_value_allocation() {
        assert_eq!(bounded_value(&vec![b'x'; STRUCTURED_BYTES+1]).unwrap_err(), "oversizedRecord");
        assert_eq!(bounded_value(format!("{}0{}", "[".repeat(65), "]".repeat(65)).as_bytes()).unwrap_err(), "complexRecord");
        assert_eq!(bounded_value(format!("[{}]", vec!["0"; 4097].join(",")).as_bytes()).unwrap_err(), "complexRecord");
    }
    #[test]
    fn attachment_slots_do_not_shift_proven_legacy_event_aliases() {
        let rows=project("claude",&json!({"type":"assistant","uuid":"native","message":{"content":[{"type":"image"},{"type":"text","text":"answer"},{"type":"tool_use","name":"Read","input":{}}]}}));
        assert_eq!(rows[1].aliases,vec!["native","native:0"]);assert_eq!(rows[2].aliases,vec!["native","native:1"]);
        assert_eq!(rows[0].aliases,vec!["native"]);
        let rows=project("claude",&json!({"type":"user","uuid":"native","message":{"content":[{"type":"tool_result","content":"first"},{"type":"tool_result","content":"second"}]}}));
        assert_eq!(rows[0].aliases,vec!["native","native:0"]);assert_eq!(rows[1].aliases,vec!["native"]);
    }

    #[test]
    fn metadata_does_not_become_empty_conversation_messages() {
        for kind in ["claude", "claude-codex"] {
            for record_type in ["custom-title", "ai-title", "agent-name", "last-prompt", "progress", "file-history-snapshot", "queue-operation"] {
                assert!(project(kind, &json!({"type": record_type, "sessionId": "synthetic", "lastPrompt": "index text"})).is_empty(), "{kind}: {record_type}");
            }
            let rows = project(kind, &json!({"type": "assistant", "message": {"content": [{"type": "text", "text": "本文を表示します"}]}}));
            assert_eq!(rows[0].kind, "assistant");
            assert_eq!(rows[0].text, "本文を表示します");
            let unknown = project(kind, &json!({"type": "future-record", "text": "unclassified"}));
            assert_eq!(unknown[0].kind, "diagnostic");
        }
        assert!(project("codex", &json!({"type": "response_item", "payload": {"type": "reasoning", "encrypted_content": "opaque"}})).is_empty());
        assert_eq!(project("codex", &json!({"type": "future-record"}))[0].kind, "diagnostic");
    }

    #[test]
    fn json_arguments_inside_strings_cannot_bypass_structural_admission() {
        let raw=format!("[{}]",vec!["0";4097].join(","));
        assert!(bounded_target(&raw).is_none());assert_eq!(question_text(&raw),raw);
        let v=json!({"type":"response_item","payload":{"type":"function_call","name":"request_user_input","arguments":raw}});
        assert!(bounded_value(v.to_string().as_bytes()).is_ok());
        let rows=project("codex",&v);assert_eq!(rows[0].text,raw);assert_eq!(rows[0].kind,"question");
        assert_eq!(bounded_target(r#"{"file_path":"/synthetic"}"#),Some("/synthetic".into()));
    }

    #[test]
    fn recorded_questions_show_every_question_and_choice() {
        let one = json!({"questions":[{"header":"Color","question":"Which color?","multiSelect":false,
            "options":[{"label":"Red","description":"warm"},{"label":"Blue"}]}]});
        let two = json!({"questions":[{"id":"a","question":"First?","options":[{"label":"Yes"}]},
            {"id":"b","question":"Second?"}]});
        let old = json!({"question":"Proceed?","options":[{"label":"Yes"},{"label":"No"}]});
        let lines = json!({"questions":[{"question":"Which order?\n\nIt is by name now.","options":[{"label":"By\ndate"}]},
            {"question":"When?"}]});
        let old_lines = json!({"question":"Proceed?\nIt takes an hour.","options":[{"label":"Yes"}]});
        for (input, expected) in [(one, "Which color?\nRed\nBlue"), (two, "First?\nYes\n\nSecond?"), (old, "Proceed?\nYes\nNo"),
            (lines, "Which order?\u{2028}\u{2028}It is by name now.\nBy\u{2028}date\n\nWhen?"),
            (old_lines, "Proceed?\u{2028}It takes an hour.\nYes")] {
            for provider in ["claude", "claude-codex"] {
                let rows = project(provider, &json!({"type":"assistant","message":{"content":[
                    {"type":"tool_use","id":"ask","name":"AskUserQuestion","input":input}]}}));
                assert_eq!((rows[0].kind, rows[0].text.as_str()), ("question", expected), "{provider}");
            }
            let rows = project("codex", &json!({"type":"response_item","payload":{"type":"function_call",
                "name":"request_user_input","call_id":"ask","arguments":input.to_string()}}));
            assert_eq!((rows[0].kind, rows[0].text.as_str()), ("question", expected));
        }
        let rows = project("codex", &json!({"type":"response_item","payload":{"type":"function_call",
            "name":"request_permissions","arguments":r#"{"reason":"Write outside the folder"}"#}}));
        assert_eq!(rows[0].text, "Write outside the folder");
    }

    #[test]
    fn several_codex_questions_carry_the_names_their_answers_come_under() {
        let target = |questions: Value| project("codex", &json!({"type":"response_item","payload":{"type":"function_call",
            "name":"request_user_input","call_id":"ask","arguments":json!({"questions":questions}).to_string()}}))[0].target.clone();
        assert_eq!(target(json!([{"id":"order","question":"First?"},{"id":"digits","question":"Second?"}])).as_deref(), Some("order\ndigits"));
        // One needs no order, and names that are not all there would give an answer to the wrong question.
        assert_eq!(target(json!([{"id":"order","question":"First?"}])), None);
        assert_eq!(target(json!([{"id":"order","question":"First?"},{"question":"Second?"}])), None);
    }

    #[test]
    fn codex_tools_compaction_rollback_and_images_are_readable() {
        let response = |payload: Value| project("codex", &json!({"type":"response_item","payload":payload}));
        let event = |kind: &str| project("codex", &json!({"type":"event_msg","payload":{"type":kind}}));
        for (kind, tool) in [("web_search_call", "web_search"), ("tool_search_call", "tool_search"), ("image_generation_call", "image_generation")] {
            let rows = response(json!({"type":kind,"call_id":"c","action":{"query":"orchard"},"result":"AAAA"}));
            assert_eq!((rows.len(), rows[0].kind, rows[0].tool.as_deref()), (1, "toolCall", Some(tool)), "{kind}");
            assert_eq!(rows[0].target.as_deref(), Some("orchard"));
            assert!(rows[0].text.contains("orchard") && !rows[0].text.contains("AAAA"));
        }
        let rows = response(json!({"type":"tool_search_output","call_id":"c","tools":[]}));
        assert_eq!((rows[0].kind, rows[0].call_id.as_deref()), ("toolResult", Some("c")));

        // One compaction is written as both records: it is one separator.
        let rows = [project("codex", &json!({"type":"compacted","payload":{"message":"summary"}})), event("context_compacted")].concat();
        assert_eq!(rows.iter().map(|row| (row.kind, row.text.as_str())).collect::<Vec<_>>(), vec![("boundary", COMPACTED)]);
        let rows = event("thread_rolled_back");
        assert_eq!((rows[0].kind, rows[0].text.as_str()), ("boundary", "直前のやり取りは取り消されました"));
        for kind in ["exec_command_end", "mcp_tool_call_end", "patch_apply_end", "web_search_end", "image_generation_end"] {
            assert!(event(kind).is_empty(), "{kind}");
        }
        assert_eq!(event("future_event")[0].kind, "diagnostic");
        assert_eq!(response(json!({"type":"future_item"}))[0].kind, "diagnostic");

        let image = json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"});
        let rows = response(json!({"type":"message","role":"user","content":[{"type":"input_text","text":"look"}, image, image]}));
        assert_eq!(rows.iter().map(|row| (row.kind, row.slot)).collect::<Vec<_>>(), vec![("user", 0), ("attachment", 2), ("attachment", 3)]);
        let rows = response(json!({"type":"message","role":"user","content":[image]}));
        assert_eq!(rows.iter().map(|row| (row.kind, row.slot, row.text.as_str())).collect::<Vec<_>>(),
            [("user", 0, ""), ("attachment", 1, RECORDED_IMAGE)]);
    }

    #[test]
    fn codex_image_envelopes_hide_only_generated_labels() {
        let open = json!({"type":"input_text","text":"<image name=[Image #1] path=/tmp/sample.png>"});
        let close = json!({"type":"input_text","text":"</image>"});
        let image = json!({"type":"input_image","image_url":"data:image/png;base64,AAAA"});
        let record = |content: Value| json!({"type":"response_item","payload":{"type":"message","role":"user","content":content}});
        let literal = r#"show <image name="x"> and </image> [Image #2]"#;
        for prefix in ["", "[Image #1] "] {
            let rows = project("codex", &record(json!([open, image, close, {"type":"input_text","text":format!("{prefix}{literal}")}])));
            assert_eq!(rows.len(), 2);
            assert_eq!((rows[0].kind, rows[0].text.as_str()), ("user", literal));
            assert_eq!((rows[1].kind, rows[1].text.as_str()), ("attachment", RECORDED_IMAGE));
        }
        let rows = project("codex", &record(json!([open, close, {"type":"input_text","text":"[Image #1] typed"}])));
        assert_eq!(rows[0].text, "<image name=[Image #1] path=/tmp/sample.png>\n</image>\n[Image #1] typed");
        let rows = project("codex", &record(json!([open, image, close, open, image, close, open, image, close,
            {"type":"input_text","text":"[Image #1] [Image #2] [Image #3]\nlook"}])));
        assert_eq!(rows[0].text, "look");
        assert_eq!(rows.len(), 4);
    }

    #[test]
    fn codex_projection_filters_injected_blocks_and_keeps_mixed_operator_blocks() {
        let startup = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"# AGENTS.md instructions for C:\\x\n\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>"},
            {"type":"input_text","text":"<environment_context>synthetic</environment_context>"}]}});
        assert!(project("codex", &startup).is_empty());
        let request = "次の作業をして";
        let mixed = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<environment_context>synthetic</environment_context>"},
            {"type":"input_text","text":request}]}});
        let rows = project("codex", &mixed);
        assert_eq!(rows.len(), 1); assert_eq!(rows[0].kind, "user"); assert_eq!(rows[0].text, request);
        let mut multi = mixed.clone();
        multi["payload"]["content"].as_array_mut().unwrap().push(json!({"text":"second"}));
        assert_eq!(project("codex", &multi)[0].text, format!("{request}\nsecond"));
        for prefix in ["# AGENTS.md instructions", "<INSTRUCTIONS>", "<user_instructions>",
            "<environment_context>", "<recommended_plugins>", "<plan_mode>", "<system_reminder>", "# Codex CLI"] {
            let text = match prefix {
                "# AGENTS.md instructions" => " \n# AGENTS.md instructions for C:\\synthetic\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>".to_string(),
                "# Codex CLI" => "# Codex CLI\n<INSTRUCTIONS>synthetic</INSTRUCTIONS>".to_string(),
                _ => format!(" \n\t{prefix}synthetic{}", prefix.replacen('<', "</", 1)),
            };
            let event = json!({"type":"event_msg","payload":{"type":"user_message","message":text}});
            assert!(project("codex", &event).is_empty());
            for role in ["user", "developer", "assistant"] {
                let record = json!({"type":"response_item","payload":{"type":"message","role":role,"content":[{"text":text}]}});
                let rows = project("codex", &record);
                if role == "assistant" { assert_eq!(rows.len(), 1); assert_eq!(rows[0].text, text); }
                else { assert!(rows.is_empty()); }
            }
        }
    }

    #[test]
    fn codex_projection_preserves_nonleading_markers_and_similar_openings() {
        for text in ["Explain <environment_context> in this text", "#AGENTS please keep", "<environment>please keep",
            "<send_user_message_question_reply>answer"] {
            for record in [json!({"type":"event_msg","payload":{"type":"user_message","message":text}}),
                json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":text}]}})] {
                let rows = project("codex", &record);
                assert_eq!(rows.len(), 1); assert_eq!(rows[0].kind, "user"); assert_eq!(rows[0].text, text);
            }
        }
    }

    #[test]
    fn codex_filtered_projection_pairs_mirrors_and_preserves_injected_turn_boundaries() {
        for reverse in [false, true] {
            for event_form in [false, true] {
                for (turn, expected) in [(None, 1), (Some("one"), 1), (Some("two"), 2)] {
                    let event = json!({"type":"event_msg","payload":{"type":"user_message","message":"repeat"}});
                    let response = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
                        {"text":"<environment_context>synthetic</environment_context>"},{"text":"repeat"}]}});
                    let mut injected = if event_form {
                        json!({"type":"event_msg","payload":{"type":"user_message","message":"<environment_context>synthetic</environment_context>"}})
                    } else {
                        json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"text":"<environment_context>synthetic</environment_context>"}]}})
                    };
                    if let Some(turn) = turn { injected["payload"]["turn_id"] = json!(turn); }
                    let (first, second) = if reverse { (response, event) } else { (event, response) };
                    let mut context = PairContext::selected([sha256_hex(b"repeat")].into_iter());
                    let mut visible = 0;
                    for record in [json!({"type":"turn_context","payload":{"turn_id":"one"}}), first, injected, second] {
                        let rows = project("codex", &record);
                        let paired = context.apply(&record, &rows);
                        if !paired { visible += rows.len(); }
                        assert!(rows.iter().all(|row| row.kind == "user" && row.text == "repeat"));
                    }
                    assert_eq!(visible, expected, "reverse={reverse}, event_form={event_form}, turn={turn:?}");
                    assert_eq!(context.turn, Some(turn_key(turn.unwrap_or("one"))));
                }
            }
        }
    }


    #[test]
    fn only_a_call_known_to_have_run_and_failed_is_marked_failed() {
        let failed = |kind: &str, value: Value| project(kind, &value).iter().filter(|d| d.failed).count();
        let claude = |content: &str, denial: Option<&str>| {
            let mut record = json!({"type":"user","message":{"content":[
                {"type":"tool_result","tool_use_id":"t1","is_error":true,"content":content}]}});
            if let Some(kind) = denial { record["toolDenialKind"] = json!(kind); }
            record
        };
        assert_eq!(failed("claude", claude("Exit code 1", None)), 1);
        assert_eq!(failed("claude-codex", claude("<tool_use_error>File has not been read yet</tool_use_error>", None)), 1);
        assert_eq!(failed("claude", claude("Exit code 1", Some("permission-rule"))), 0);
        for refused in ["The user doesn't want to proceed with this tool use. The tool use was rejected",
            "[Request interrupted by user for tool use]", "Permission for this action has been denied.",
            "PreToolUse:Bash hook error: not allowed", "<tool_use_error>Sibling tool call errored</tool_use_error>"] {
            assert_eq!(failed("claude", claude(refused, None)), 0, "{refused}");
        }
        assert_eq!(failed("claude", json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"t1","content":"ok"}]}})), 0);

        let output = |text: &str| json!({"type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":text}});
        for ran in ["Exit code: 1\nWall time: 0.2 seconds\nOutput:\nboom",
            "Chunk ID: a1\nWall time: 1.0 seconds\nProcess exited with code 2\nOutput:\nboom",
            "apply_patch verification failed: no match", "Script failed\nWall time 0.1 seconds\nOutput:\nboom",
            r#"{"output":"boom","metadata":{"exit_code":1}}"#] {
            assert_eq!(failed("codex", output(ran)), 1, "{ran}");
        }
        for other in ["Exit code: 0\nOutput:\nExit code: 1", "Script completed\nOutput:\nok", "exec command rejected by user",
            "aborted by user after 3.0s", "exec_command failed: rejected by user", "Script failed\nOutput:\nrejected by user", ""] {
            assert_eq!(failed("codex", output(other)), 0, "{other}");
        }

        let item = |status: &str, code: i64| json!({"type":"event_msg","payload":{"type":"item_completed","item":{
            "type":"CommandExecution","id":"exec-1","status":status,"exit_code":code,"command":["cargo","test"],"aggregated_output":""}}});
        let rows = project("codex", &item("failed", 1));
        assert_eq!((rows.len(), rows[0].kind, rows[0].failed, rows[0].call_id.as_deref(), rows[0].text.as_str()),
            (1, "toolResult", true, Some("exec-1"), "cargo test"));
        assert_eq!(failed("codex", item("declined", 1)), 0);
        assert_eq!(failed("codex", item("completed", 0)), 0);
    }

    #[test]
    fn a_codex_interruption_is_one_row_and_its_injected_note_is_no_message() {
        let aborted = |reason: &str| json!({"type":"event_msg","payload":{"type":"turn_aborted","turn_id":"t","reason":reason}});
        let rows = project("codex", &aborted("interrupted"));
        assert_eq!((rows.len(), rows[0].kind, rows[0].text.as_str()), (1, "boundary", "中断しました"));
        assert!(project("codex", &aborted("replaced")).is_empty());
        let note = json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<turn_aborted>\nThe previous turn was interrupted on purpose.\n</turn_aborted>"}]}});
        assert!(project("codex", &note).is_empty());
    }

    #[test]
    fn claude_stop_reason_marks_only_the_ai_text() {
        let record = |stop: Value| json!({"type":"assistant","message":{"stop_reason":stop,"content":[
            {"type":"text","text":"Checking."},{"type":"tool_use","id":"t1","name":"Read","input":{}}]}});
        for provider in ["claude", "claude-codex"] {
            let marks = |stop: Value| project(provider, &record(stop)).iter()
                .map(|row| (row.kind, row.turn_end)).collect::<Vec<_>>();
            for stop in ["tool_use", "pause_turn"] {
                assert_eq!(marks(json!(stop)), vec![("assistant", Some(false)), ("toolCall", None)], "{stop}");
            }
            for stop in ["end_turn", "stop_sequence", "max_tokens", "refusal", "model_context_window_exceeded"] {
                assert_eq!(marks(json!(stop)), vec![("assistant", Some(true)), ("toolCall", None)], "{stop}");
            }
            for stop in [Value::Null, json!("something_new")] {
                assert_eq!(marks(stop), vec![("assistant", None), ("toolCall", None)]);
            }
            let bare = project(provider, &json!({"type":"assistant","message":{"content":"Done."}}));
            assert_eq!((bare[0].kind, bare[0].turn_end), ("assistant", None));
            let person = project(provider, &json!({"type":"user","message":{"stop_reason":"end_turn","content":"Go on."}}));
            assert_eq!((person[0].kind, person[0].turn_end), ("user", None));
        }
    }

    #[test]
    fn codex_phase_marks_only_the_ai_text() {
        let message = |role: &str, phase: Option<&str>| {
            let mut value = json!({"type":"response_item","payload":{"type":"message","role":role,
                "content":[{"type":"output_text","text":"Checking."}]}});
            if let Some(phase) = phase { value["payload"]["phase"] = json!(phase); }
            let rows = project("codex", &value);
            (rows[0].kind, rows[0].turn_end)
        };
        assert_eq!(message("assistant", Some("commentary")), ("assistant", Some(false)));
        assert_eq!(message("assistant", Some("final_answer")), ("assistant", Some(true)));
        assert_eq!(message("assistant", Some("something_new")), ("assistant", None));
        assert_eq!(message("assistant", None), ("assistant", None));
        assert_eq!(message("user", Some("final_answer")), ("user", None));
    }
}
