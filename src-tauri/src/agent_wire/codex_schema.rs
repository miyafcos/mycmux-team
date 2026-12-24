// SPDX-License-Identifier: Apache-2.0
// The wire projections in this file use fields from OpenAI Codex app-server
// 0.171.0's generated JSON Schema (Copyright OpenAI, Apache-2.0).
use super::protocol::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

#[path = "codex_schema/approval.rs"]
mod approval;

pub(crate) fn initialize_params() -> Value {
    json!({
        "clientInfo": {"name": "mycmux", "title": "mycmux", "version": env!("CARGO_PKG_VERSION")},
        "capabilities": {"experimentalApi": true}
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadReply {
    pub thread: Thread,
    pub model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub collaboration_mode: Option<CollaborationMode>,
}

#[derive(Deserialize)]
pub(crate) struct Thread {
    pub id: String,
    pub cwd: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    pub id: String,
    pub status: String,
}

#[derive(Deserialize)]
pub(crate) struct CollaborationMode {
    pub mode: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThreadSettings {
    pub model: String,
    pub effort: Option<String>,
    pub collaboration_mode: Option<CollaborationMode>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Item {
    pub id: String,
    #[serde(rename = "type")]
    kind: String,
    text: Option<String>,
    content: Option<Value>,
    #[serde(default)]
    summary: Vec<String>,
    status: Option<String>,
    tool: Option<String>,
    server: Option<String>,
    command: Option<String>,
    command_actions: Option<Value>,
    cwd: Option<String>,
    aggregated_output: Option<String>,
    exit_code: Option<i64>,
    #[serde(default)]
    pub changes: Vec<FileEdit>,
    #[serde(default)]
    receiver_thread_ids: Vec<String>,
    agent_thread_id: Option<String>,
}

impl Item {
    pub(crate) fn is_file_change(&self) -> bool {
        self.kind == "fileChange"
    }

    fn command_label(&self) -> Option<String> {
        if self.kind != "commandExecution" { return None; }
        let [action] = self.command_actions.as_ref()?.as_array()?.as_slice() else { return None; };
        action.get("command")?.as_str().filter(|command| !command.trim().is_empty()).map(str::to_owned)
    }

    fn text_parts(&self) -> Vec<String> {
        self.content
            .as_ref()
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|value| value.as_str().or_else(|| value["text"].as_str()))
            .map(str::to_owned)
            .collect()
    }

    pub(crate) fn notice(&self, completed: bool) -> Option<Notice> {
        let item_id = self.id.clone();
        Some(match self.kind.as_str() {
            "agentMessage" | "userMessage" => {
                let role = if self.kind == "agentMessage" {
                    Role::Assistant
                } else {
                    Role::User
                };
                if completed {
                    // `text` or its parts are the full text, even when empty; with neither, the completion
                    // carries no text and what was shown stays (F1A-03).
                    let parts = self.text_parts();
                    let carries_text = self.text.is_some() || !parts.is_empty();
                    let text = self.text.clone().unwrap_or_else(|| parts.join("\n"));
                    let cleared = carries_text && text.is_empty();
                    Notice::MessageCompleted {
                        item_id,
                        role,
                        text,
                        cleared,
                    }
                } else {
                    Notice::MessageStarted { item_id, role }
                }
            }
            "reasoning" => Notice::Reasoning {
                item_id,
                text: self
                    .summary
                    .iter()
                    .cloned()
                    .chain(self.text_parts())
                    .collect::<Vec<_>>()
                    .join("\n"),
                summary: !self.summary.is_empty(),
                completed,
            },
            "plan" => Notice::Plan {
                item_id: Some(item_id),
                text: self.text.clone(),
                steps: vec![],
                completed,
            },
            "contextCompaction" => Notice::ContextCompaction {
                item_id: Some(item_id),
                completed,
                summary: None,
            },
            "collabAgentToolCall" | "subAgentActivity" => Notice::Subagent {
                item_id,
                action: self.tool.clone().unwrap_or_else(|| self.kind.clone()),
                status: self.status.clone(),
                agents: self
                    .receiver_thread_ids
                    .iter()
                    .cloned()
                    .chain(self.agent_thread_id.clone())
                    .collect(),
            },
            "commandExecution" | "fileChange" | "mcpToolCall" | "dynamicToolCall" | "webSearch"
            | "imageView" | "imageGeneration" | "sleep" => {
                let name = match (&self.server, &self.tool) {
                    (Some(server), Some(tool)) => format!("{server}/{tool}"),
                    (_, Some(tool)) => tool.clone(),
                    _ => self.kind.clone(),
                };
                let tool = Tool {
                    name,
                    status: self.status.clone(),
                    command: self.command.clone(),
                    command_label: self.command_label(),
                    cwd: self.cwd.clone(),
                    output: self.aggregated_output.clone(),
                    exit_code: self.exit_code,
                    changes: self.changes.clone(),
                };
                if completed {
                    Notice::ToolCompleted { item_id, tool }
                } else {
                    Notice::ToolStarted { item_id, tool }
                }
            }
            _ => return None,
        })
    }
}

pub(crate) fn string(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_owned)
}

pub(crate) fn turn_params(
    thread_id: &str,
    text: &str,
    choices: &Preferences,
    model: Option<&str>,
) -> Value {
    let mut params = json!({"threadId": thread_id, "input": text_input(text)});
    if let Some(model) = &choices.model {
        params["model"] = json!(model);
    }
    if let Some(effort) = &choices.effort {
        params["effort"] = json!(effort);
    }
    if let (Some(mode), Some(model)) = (choices.mode, model) {
        params["collaborationMode"] = json!({
            "mode": mode, "settings": {"model": model, "reasoning_effort": choices.effort}
        });
    }
    params
}

pub(crate) fn text_input(text: &str) -> Value {
    json!([{"type": "text", "text": text, "text_elements": []}])
}

pub(crate) fn prompt(method: &str, params: &Value, edits: Vec<FileEdit>) -> Option<Prompt> {
    Some(match method {
        "item/commandExecution/requestApproval" => {
            let (can_accept, approval_details) = approval::command(params);
            Prompt::CommandApproval {
                command: string(params, "command"),
                cwd: string(params, "cwd"),
                reason: string(params, "reason"),
                network_context: params.get("networkApprovalContext").filter(|value| value.is_object()).cloned(),
                additional_permissions: params.get("additionalPermissions").filter(|value| value.is_object()).cloned(),
                approval_details,
                can_accept,
            }
        }
        "item/fileChange/requestApproval" => {
            let request_valid = approval::file_request(params);
            Prompt::FileApproval {
                request_valid,
                can_accept: request_valid && displayable_edits(&edits),
                changes: edits,
                reason: string(params, "reason"),
                grant_root: string(params, "grantRoot"),
                patch_emitted_at_ms: None,
            }
        }
        "item/tool/requestUserInput" => {
            let questions: Vec<Question> =
                serde_json::from_value(params["questions"].clone()).ok()?;
            if questions.is_empty() || questions.iter().any(|question| question.is_secret) {
                return None;
            }
            Prompt::Question { questions }
        }
        _ => return None,
    })
}

pub(crate) fn displayable_edits(edits: &[FileEdit]) -> bool {
    !edits.is_empty()
        && edits.iter().all(|edit| {
            let Some(kind) = edit.kind.as_object() else { return false; };
            let operation_is_displayable = match kind.get("type").and_then(Value::as_str) {
                Some("add" | "delete") => kind.len() == 1,
                Some("update") => kind.keys().all(|key| matches!(key.as_str(), "type" | "movePath"))
                    && kind.get("movePath").map_or(true, |path| path.is_null()
                        || path.as_str().is_some_and(|path| !path.trim().is_empty())),
                _ => false,
            };
            operation_is_displayable && !edit.path.trim().is_empty() && !edit.diff.trim().is_empty()
        })
        && serde_json::to_vec(edits).is_ok_and(|encoded| encoded.len() <= 128 * 1024)
}

pub(crate) fn answer(prompt: &Prompt, answer: Answer) -> Result<Value, String> {
    match (prompt, answer) {
        (Prompt::Question { .. }, Answer::Decline) => Ok(json!({"answers": {}})),
        (Prompt::Question { questions }, Answer::Respond { answers }) => {
            let input_bytes: usize = answers.values().flatten().map(String::len).sum();
            if answers.is_empty()
                || input_bytes > 1024 * 1024
                || answers.iter().any(|(key, values)| {
                    !questions
                        .iter()
                        .any(|question| question.id == *key && !question.is_secret)
                        || values.is_empty()
                        || values.iter().any(|value| value.is_empty())
                })
            {
                return Err("Provide answers only for the displayed question IDs".into());
            }
            let answers: BTreeMap<_, _> = answers
                .into_iter()
                .map(|(id, values)| (id, json!({"answers": values})))
                .collect();
            Ok(json!({"answers": answers}))
        }
        (Prompt::CommandApproval { can_accept: true, .. }, Answer::Accept) => Ok(json!({"decision": "accept"})),
        (Prompt::FileApproval { can_accept: true, request_valid: true, changes, .. }, Answer::Accept)
            if displayable_edits(changes) => Ok(json!({"decision": "accept"})),
        (Prompt::CommandApproval { .. } | Prompt::FileApproval { .. }, Answer::Decline) => {
            Ok(json!({"decision": "decline"}))
        }
        _ => Err("This decision is unavailable for the displayed request".into()),
    }
}


/// Codex 0.171.0's `account/rateLimits/updated` payload. `rate_limits` converts it to the neutral
/// `RateLimits` (DESIGN-C3 §3.3, C3D-020).
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexRateLimits {
    limit_id: Option<String>,
    limit_name: Option<String>,
    primary: Option<CodexRateLimitWindow>,
    secondary: Option<CodexRateLimitWindow>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CodexRateLimitWindow {
    used_percent: f64,
    window_duration_mins: Option<u64>,
    resets_at: Option<i64>,
}

/// The limit's name (its id when it has no name), then the primary and secondary windows present.
fn rate_limits(value: &Value) -> Option<RateLimits> {
    let codex: CodexRateLimits = serde_json::from_value(value.clone()).ok()?;
    let windows = [("primary", codex.primary), ("secondary", codex.secondary)].into_iter()
        .filter_map(|(name, window)| window.map(|window| RateLimitWindow {
            name: Some(name.to_owned()),
            used_percent: Some(window.used_percent),
            window_minutes: window.window_duration_mins,
            resets_at: window.resets_at,
        }))
        .collect();
    Some(RateLimits { name: codex.limit_name.or(codex.limit_id), windows })
}

/// The work log can show a known path even when a future field invalidates approval.
/// Never reconstruct approval content from the permissive display parser.
pub(crate) fn file_start(params: &Value, known_envelope: bool) -> (Notice, Vec<FileEdit>) {
    let checked = if known_envelope { approval::started_edits(params).unwrap_or_default() } else { Vec::new() };
    let item = &params["item"];
    let notice = serde_json::from_value::<Item>(item.clone()).ok()
        .and_then(|parsed| parsed.notice(false)).unwrap_or_else(|| Notice::ToolStarted {
            item_id: string(item, "id").filter(|id| id.len() <= 128).unwrap_or_default(),
            tool: Tool {
                name: "fileChange".into(), status: string(item, "status"), changes: vec![],
                command: None, command_label: None, cwd: None, output: None, exit_code: None,
            },
        });
    (notice, checked)
}

pub(crate) fn stream_notice(method: &str, params: &Value) -> Option<Notice> {
    let item_id = || string(params, "itemId").filter(|id| !id.is_empty() && id.len() <= 128);
    let delta = || string(params, "delta");
    Some(match method {
        "item/started" | "item/completed" => {
            let item: Item = serde_json::from_value(params["item"].clone()).ok()?;
            return item.notice(method == "item/completed");
        }
        "item/agentMessage/delta" => Notice::MessageDelta { item_id: item_id()?, text: delta()? },
        "item/commandExecution/outputDelta" => Notice::CommandOutput { item_id: item_id()?, text: delta()? },
        "item/fileChange/outputDelta" => Notice::FileOutputDelta { item_id: item_id()?, text: delta()? },
        "item/plan/delta" => Notice::PlanDelta { item_id: item_id()?, text: delta()? },
        "item/mcpToolCall/progress" => Notice::ToolProgress { item_id: item_id()?, message: string(params, "message")? },
        // An empty delta is nothing; the start of the item is `item/started`, which `Item::notice` makes
        // (F1A-06).
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => Notice::Reasoning {
            item_id: item_id()?, text: delta().filter(|text| !text.is_empty())?, summary: method == "item/reasoning/summaryTextDelta",
            completed: false,
        },
        "turn/plan/updated" => Notice::Plan {
            item_id: None, text: string(params, "explanation"),
            steps: serde_json::from_value(params["plan"].clone()).ok()?, completed: false,
        },
        "item/fileChange/patchUpdated" => {
            let item_id = item_id();
            let changes = item_id.as_ref().and_then(|_| approval::patch(params)).unwrap_or_default();
            Notice::FileChange { item_id, changes, output: None, emitted_at_ms: None }
        }
        "turn/diff/updated" => Notice::FileChange {
            item_id: None, changes: vec![], output: Some(string(params, "diff")?), emitted_at_ms: None,
        },
        "thread/compacted" => Notice::ContextCompaction { item_id: None, completed: true, summary: None },
        "thread/tokenUsage/updated" => Notice::TokenUsage {
            usage: serde_json::from_value(params["tokenUsage"].clone()).ok()?,
        },
        "account/rateLimits/updated" => Notice::RateLimit {
            limits: rate_limits(&params["rateLimits"])?,
        },
        _ => return None,
    })
}

#[cfg(test)]
#[path = "codex_schema/approval_tests.rs"]
mod approval_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_command_action_labels_work_without_changing_the_command_or_approval() {
        let outer = r#""C:\fixture\pwsh.exe" -Command "Get-Location""#;
        let mut item = json!({"type":"commandExecution","id":"c1","command":outer,
            "commandActions":[{"type":"unknown","command":"Get-Location"}]});
        for completed in [false, true] {
            let notice = serde_json::from_value::<Item>(item.clone()).unwrap().notice(completed).unwrap();
            assert_eq!(json!(notice)["tool"]["command"], outer);
            assert_eq!(json!(notice)["tool"]["commandLabel"], "Get-Location");
        }
        let approval = prompt("item/commandExecution/requestApproval", &json!({
            "threadId":"thread", "turnId":"turn", "itemId":"c1", "command":outer,
            "commandActions":item["commandActions"],
        }), vec![]).unwrap();
        let Prompt::CommandApproval { command, .. } = approval else { panic!("a command approval") };
        assert_eq!(command.as_deref(), Some(outer));
        for actions in [Value::Null, json!([]), json!([{}]), json!([{"command":"  "}]),
            json!([{"command":7}]), json!([{"command":"one"},{"command":"two"}]), json!("other")] {
            item["commandActions"] = actions;
            let notice = serde_json::from_value::<Item>(item.clone()).unwrap().notice(true).unwrap();
            assert_eq!(json!(notice)["tool"]["command"], outer);
            assert!(json!(notice)["tool"].get("commandLabel").is_none());
        }
    }

    #[test]
    fn c3g_codex_s_rate_limits_become_the_neutral_windows() {
        let notice = stream_notice("account/rateLimits/updated", &json!({"rateLimits":{
            "limitId":"codex", "limitName":null,
            "primary":{"usedPercent":21.5, "windowDurationMins":300, "resetsAt":1_764_900_000},
            "secondary":{"usedPercent":64.0, "windowDurationMins":10080, "resetsAt":null}}})).unwrap();
        assert_eq!(serde_json::to_value(notice).unwrap(), json!({"kind":"rateLimit","limits":{"name":"codex","windows":[
            {"name":"primary","usedPercent":21.5,"windowMinutes":"300","resetsAt":"1764900000"},
            {"name":"secondary","usedPercent":64.0,"windowMinutes":"10080","resetsAt":null}]}}));
        // A name wins over the id, and a window that is not there is left out.
        let named = stream_notice("account/rateLimits/updated", &json!({"rateLimits":{
            "limitId":"fixture-id", "limitName":"表示名", "secondary":{"usedPercent":1.0}}})).unwrap();
        let Notice::RateLimit { limits } = named else { panic!("not a rate limit") };
        assert_eq!(limits.name.as_deref(), Some("表示名"));
        assert_eq!(limits.windows.iter().map(|window| window.name.as_deref()).collect::<Vec<_>>(), [Some("secondary")]);
        // A window without its share is refused, as before.
        assert!(stream_notice("account/rateLimits/updated", &json!({"rateLimits":{"primary":{}}})).is_none());
    }

    #[test]
    fn c3g_codex_s_token_usage_keeps_its_breakdown_and_a_bare_total_is_accepted() {
        let full = stream_notice("thread/tokenUsage/updated", &json!({"tokenUsage":{
            "total":{"totalTokens":120,"inputTokens":100,"cachedInputTokens":40,"outputTokens":20,"reasoningOutputTokens":5},
            "last":{"totalTokens":12,"inputTokens":10,"cachedInputTokens":4,"outputTokens":2,"reasoningOutputTokens":0},
            "modelContextWindow":272_000}})).unwrap();
        assert_eq!(serde_json::to_value(full).unwrap()["usage"], json!({
            "total":{"totalTokens":"120","inputTokens":"100","cachedInputTokens":"40","outputTokens":"20","reasoningOutputTokens":"5"},
            "last":{"totalTokens":"12","inputTokens":"10","cachedInputTokens":"4","outputTokens":"2","reasoningOutputTokens":"0"},
            "modelContextWindow":"272000"}));
        let bare = stream_notice("thread/tokenUsage/updated", &json!({"tokenUsage":{"total":{"totalTokens":7}}})).unwrap();
        assert_eq!(serde_json::to_value(bare).unwrap()["usage"], json!({
            "total":{"totalTokens":"7","inputTokens":null,"cachedInputTokens":null,"outputTokens":null,"reasoningOutputTokens":null},
            "last":null, "modelContextWindow":null}));
    }

    #[test]
    fn c3g_codex_s_compaction_carries_no_summary() {
        assert_eq!(serde_json::to_value(stream_notice("thread/compacted", &json!({"threadId":"fixture-thread"})).unwrap()).unwrap(),
            json!({"kind":"contextCompaction","itemId":null,"completed":true,"summary":null}));
    }

    #[test]
    fn c3f1_r1_06_an_empty_reasoning_start_is_a_start_and_an_empty_reasoning_delta_is_nothing() {
        // F1A-06: both used to become the same empty `Reasoning`, and the shaper dropped it.
        let started: Item = serde_json::from_value(json!({"type": "reasoning", "id": "r1"})).unwrap();
        assert!(matches!(started.notice(false), Some(Notice::Reasoning { text, completed: false, .. }) if text.is_empty()),
            "the start of a reasoning item is a notice");
        for method in ["item/reasoning/textDelta", "item/reasoning/summaryTextDelta"] {
            assert!(stream_notice(method, &json!({"itemId": "r1", "delta": ""})).is_none(), "{method}: an empty delta is nothing");
            assert!(matches!(stream_notice(method, &json!({"itemId": "r1", "delta": "考え"})),
                Some(Notice::Reasoning { completed: false, .. })), "{method}");
        }
    }

    #[test]
    fn c3f1_r1_03_a_finished_message_says_whether_its_full_text_came() {
        // F1A-03: `text` or its parts are the full text, even when empty (then it is "cleared"); neither is
        // "no full text".
        let notice = |item: Value| serde_json::from_value::<Item>(item).unwrap().notice(true).unwrap();
        let shown = |item: Value| serde_json::to_value(notice(item)).unwrap();
        let left_out = shown(json!({"type": "agentMessage", "id": "a"}));
        assert_eq!((left_out["text"].as_str(), left_out.get("cleared")), (Some(""), None));
        let no_parts = shown(json!({"type": "agentMessage", "id": "a", "content": []}));
        assert_eq!((no_parts["text"].as_str(), no_parts.get("cleared")), (Some(""), None));
        let empty = shown(json!({"type": "agentMessage", "id": "a", "text": ""}));
        assert_eq!((empty["text"].as_str(), empty["cleared"].as_bool()), (Some(""), Some(true)));
        let blank_part = shown(json!({"type": "agentMessage", "id": "a", "content": [{"type": "text", "text": ""}]}));
        assert_eq!(blank_part["cleared"].as_bool(), Some(true));
        let full = shown(json!({"type": "agentMessage", "id": "a", "text": "全文"}));
        assert_eq!((full["text"].as_str(), full.get("cleared")), (Some("全文"), None));
        let parts = shown(json!({"type": "userMessage", "id": "u", "content": [{"type": "text", "text": "一"}, {"type": "text", "text": "二"}]}));
        assert_eq!((parts["text"].as_str(), parts.get("cleared")), (Some("一\n二"), None));
    }
}
