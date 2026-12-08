// SPDX-License-Identifier: Apache-2.0
// The wire projections in this file use fields from OpenAI Codex app-server
// 0.171.0's generated JSON Schema (Copyright OpenAI, Apache-2.0).
use super::protocol::*;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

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
                    let text = self
                        .text
                        .clone()
                        .unwrap_or_else(|| self.text_parts().join("\n"));
                    Notice::MessageCompleted {
                        item_id,
                        role,
                        text,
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
            let command = string(params, "command");
            let network_context = params
                .get("networkApprovalContext")
                .filter(|value| value.is_object())
                .cloned();
            let additional_permissions = params
                .get("additionalPermissions")
                .filter(|value| value.is_object())
                .cloned();
            let allowed_kind = params["kind"].is_null() || params["kind"] == "command";
            let valid_command = command.as_ref().is_some_and(|command| !command.trim().is_empty());
            let valid_network = network_context.as_ref().and_then(Value::as_object).is_some_and(|context| {
                context.len() == 2
                    && context.get("host").and_then(Value::as_str).is_some_and(|host| !host.trim().is_empty())
                    && matches!(context.get("protocol").and_then(Value::as_str), Some("http" | "https" | "socks5Tcp" | "socks5Udp"))
            });
            let decisions = &params["availableDecisions"];
            let allows_once = decisions.is_null() || decisions.as_array().is_some_and(|choices| {
                choices.iter().all(|choice| matches!(choice.as_str(),
                    Some("accept" | "acceptForSession" | "decline" | "cancel")))
                    && choices.iter().any(|choice| choice == "accept")
            });
            let permissions = &params["additionalPermissions"];
            let can_accept = allowed_kind && allows_once
                && (valid_command || valid_network)
                && (params["command"].is_null() || valid_command)
                && (params["networkApprovalContext"].is_null() || valid_network)
                && (permissions.is_null() || permissions.as_object().is_some_and(|scope| scope.is_empty()))
                && ["cwd", "reason"].into_iter().all(|field| params[field].is_null() || params[field].is_string());
            Prompt::CommandApproval {
                command,
                cwd: string(params, "cwd"),
                reason: string(params, "reason"),
                network_context,
                additional_permissions,
                can_accept,
            }
        }
        "item/fileChange/requestApproval" => {
            if !["grantRoot", "reason"].into_iter().all(|field| params[field].is_null() || params[field].is_string()) {
                return None;
            }
            Prompt::FileApproval {
                can_accept: displayable_edits(&edits),
                changes: edits,
                reason: string(params, "reason"),
                grant_root: string(params, "grantRoot"),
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
        (
            Prompt::CommandApproval {
                can_accept: true, ..
            }
            | Prompt::FileApproval {
                can_accept: true, ..
            },
            Answer::Accept,
        ) => Ok(json!({"decision": "accept"})),
        (Prompt::CommandApproval { .. } | Prompt::FileApproval { .. }, Answer::Decline) => {
            Ok(json!({"decision": "decline"}))
        }
        _ => Err("This decision is unavailable for the displayed request".into()),
    }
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
        "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => Notice::Reasoning {
            item_id: item_id()?, text: delta()?, summary: method == "item/reasoning/summaryTextDelta",
            completed: false,
        },
        "turn/plan/updated" => Notice::Plan {
            item_id: None, text: string(params, "explanation"),
            steps: serde_json::from_value(params["plan"].clone()).ok()?, completed: false,
        },
        "item/fileChange/patchUpdated" => {
            let item_id = item_id();
            let mut changes: Vec<FileEdit> = serde_json::from_value(params["changes"].clone()).unwrap_or_default();
            if item_id.is_none() || !displayable_edits(&changes) {
                changes.clear();
            }
            Notice::FileChange { item_id, changes, output: None }
        }
        "turn/diff/updated" => Notice::FileChange {
            item_id: None, changes: vec![], output: Some(string(params, "diff")?),
        },
        "thread/compacted" => Notice::ContextCompaction { item_id: None, completed: true },
        "thread/tokenUsage/updated" => Notice::TokenUsage {
            usage: serde_json::from_value(params["tokenUsage"].clone()).ok()?,
        },
        "account/rateLimits/updated" => Notice::RateLimit {
            limits: serde_json::from_value(params["rateLimits"].clone()).ok()?,
        },
        _ => return None,
    })
}
