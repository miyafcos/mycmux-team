//! Claude CLI asks for one decision at a time. Keep the native correlation keys and the input
//! in Rust. The screen gets a fresh card id and only the material that it can display in full.
//! The connection owns the card's lifetime, cancellation and the final check before each write.
use super::protocol::{Answer, FileEdit, Interaction, Prompt, Question, QuestionOption};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

const INVALID: &str = "trial_claude_invalid_request";
const REFUSED: &str = "trial_claude_invalid_answer";
const MAX_INPUT: usize = 128 * 1024;
const MAX_TEXT: usize = 16 * 1024;
const UNKNOWN_SCOPE: &str = "操作の範囲を確認できないため、許可できません。";
const TOO_LONG: &str = "確認の理由や説明が長すぎて全文を表示できないため、許可できません。";
const UNREAD: &str = "確認できない項目があるため、許可できません。";
const UNCHECKED_TOOL: &str = "この道具は入力の意味を確かめていないため、この版では許可できません。";
const EMPTY_CHANGE: &str = "変更内容が空のため、許可できません。";
const UNSHOWN_CHANGE: &str = "変更内容を読み取れないため、許可できません。";

#[derive(Clone, Debug)]
pub(super) struct Request {
    pub(super) card: Interaction,
    pub(super) id: String,
    pub(super) tool_id: String,
    pub(super) name: String,
    pub(super) input: Value,
    // Keep explanatory text separate so a changed card cannot validate itself.
    notes: String,
}

impl Request {
    /// A request of the checked version.
    #[cfg(test)]
    pub(super) fn parse(frame: &Value) -> Result<Self, &'static str> {
        Self::read(frame, true)
    }

    /// `checked`: the child's version is the one these shapes were checked with. A request of another
    /// version can be accepted only when everything in it is known and shown.
    pub(super) fn read(frame: &Value, checked: bool) -> Result<Self, &'static str> {
        let request = &frame["request"];
        if frame["type"] != "control_request" || request["subtype"] != "can_use_tool" {
            return Err(INVALID);
        }
        let id = identifier(&frame["request_id"]).ok_or(INVALID)?;
        let tool_id = identifier(&request["tool_use_id"]).ok_or(INVALID)?;
        let name = identifier(&request["tool_name"]).ok_or(INVALID)?;
        let input = &request["input"];
        if !input.is_object() {
            return Err(INVALID);
        }
        let oversized = !serde_json::to_vec(input).is_ok_and(|v| v.len() <= MAX_INPUT);
        let (mut notes, mut refusal) = request_notes(request);
        if oversized {
            refusal = Some("依頼が大きすぎて全文を表示できないため、許可できません。");
        } else if request.get("matched_ask_rule").is_some_and(|rule| rule["tool_name"] != name)
            || request.get("requires_user_interaction").is_some_and(|v| {
                !(v == false || (v == true && matches!(name.as_str(), "AskUserQuestion" | "ExitPlanMode")))
            })
        {
            refusal.get_or_insert(UNKNOWN_SCOPE);
        }
        // A question is answered, not allowed: it stays as it was on every version.
        if !checked && refusal.is_none() && name != "AskUserQuestion" {
            match unchecked(frame, &name, input) {
                Ok(Some(line)) if notes.is_empty() => notes = line,
                Ok(Some(line)) => notes = format!("{notes}\n{line}"),
                Ok(None) => {}
                Err(why) => refusal = Some(why),
            }
        }

        let prompt = if refusal.is_none() { with_notes(&name, input, &notes) } else { None };
        let (prompt, input, notes) = match prompt {
            Some(prompt) if fits_card(&prompt) => (prompt, input.clone(), notes),
            other => {
                let reason = refusal.unwrap_or_else(|| {
                    if other.is_some() {
                        TOO_LONG
                    } else if name == "ExitPlanMode" && field(&input["plan"], true).is_none() {
                        "計画の全文を確認できないため、許可できません。"
                    } else {
                        UNKNOWN_SCOPE
                    }
                });
                let prompt = decline_card(&name, (!oversized).then_some(input), &notes, reason);
                // A decline-only card has no approvable material, even if the display is changed later.
                (prompt, Value::Null, String::new())
            }
        };
        let card = Interaction {
            request_id: Uuid::new_v4(),
            item_id: Uuid::new_v4().to_string(),
            needs_confirmation: false,
            prompt,
        };
        Ok(Self { id, tool_id, name, input, notes, card })
    }

    pub(super) fn unmatched(&mut self) {
        if self.input.is_null() {
            return;
        }
        self.card.prompt = decline_card(
            &self.name,
            Some(&self.input),
            &self.notes,
            "依頼に対応する操作を確認できないため、許可できません。",
        );
        self.input = Value::Null;
        self.notes.clear();
    }

    // The data being sent must still project to the exact scope displayed. Do not trust a button
    // supplied by the webview or a later tool update to decide what may be granted.
    fn unchanged(&self) -> bool {
        with_notes(&self.name, &self.input, &self.notes).is_some_and(|current| {
            serde_json::to_vec(&current).is_ok_and(|a| serde_json::to_vec(&self.card.prompt).is_ok_and(|b| a == b))
        })
    }

    fn can_accept(&self) -> bool {
        matches!(
            self.card.prompt,
            Prompt::CommandApproval { can_accept: true, .. } | Prompt::FileApproval { can_accept: true, .. }
        ) && self.unchanged()
    }

    pub(super) fn reply(&self, answer: &Answer) -> Result<Value, &'static str> {
        if self.card.needs_confirmation {
            return Err(REFUSED);
        }
        let response = match answer {
            Answer::Decline => json!({"behavior":"deny","message":"Declined by the user."}),
            Answer::Accept if self.can_accept() => json!({"behavior":"allow","updatedInput":self.input}),
            Answer::Respond { answers } if self.unchanged() => {
                let Prompt::Question { questions } = &self.card.prompt else { return Err(REFUSED) };
                let mut updated = self.input.clone();
                updated["answers"] = Value::Object(resolve_questions(questions, &self.input, answers).ok_or(REFUSED)?);
                json!({"behavior":"allow","updatedInput":updated})
            }
            _ => return Err(REFUSED),
        };
        Ok(json!({"type":"control_response","response":{
            "subtype":"success","request_id":self.id,"response":response
        }}))
    }
}

fn mcp_description(request: &Value) -> Option<String> {
    let server = &request["mcp_server"];
    if !only(server, &["name", "source"]) {
        return None;
    }
    let name = identifier(&server["name"])?;
    let source = field(&server["source"], false).filter(|s| s.len() <= MAX_TEXT)?;
    let (owner, tool) = request["tool_name"].as_str()?.strip_prefix("mcp__")?.split_once("__")?;
    if owner != name || tool.is_empty() {
        return None;
    }
    Some(format!("MCP サーバー: {name}\nMCP の設定元: {source}"))
}

/// What a request of an unchecked version must hold besides what every request must: known items of known
/// types, from a tool whose input is known. Returns what else to show. An MCP tool, or one not listed
/// here, has an input whose meaning was not checked: an item that widens what it does cannot be told apart.
fn unchecked(frame: &Value, name: &str, input: &Value) -> Result<Option<String>, &'static str> {
    let request = &frame["request"];
    if !only(frame, &["type", "request_id", "request"])
        || request.get("auto_mode_offered").is_some_and(|value| !value.is_boolean())
        // Why it asked is a kind of its own: only the recorded ones are known.
        || request.get("decision_reason_type").is_some_and(|kind| {
            !matches!(kind.as_str(), Some("rule" | "workingDir" | "hook" | "other" | "subcommandResults"))
        })
    {
        return Err(UNREAD);
    }
    if let Some(proposed) = request.get("permission_suggestions") {
        if proposals(proposed).ok_or(UNREAD)?.len() > MAX_TEXT {
            return Err(TOO_LONG);
        }
    }
    let rule = match request.get("matched_ask_rule") {
        Some(rule) => {
            let source = field(&rule["source"], false).filter(|_| only(rule, &["source", "tool_name"]));
            Some(format!("尋ねる規則の設定元: {}", source.ok_or(UNREAD)?))
        }
        None => None,
    };
    let line = |key: &str| field(&input[key], false).is_some();
    let optional_line = |key: &str| input.get(key).is_none_or(|value| field(value, false).is_some());
    match name {
        // Their own cards take only known items of the right types.
        "Bash" | "PowerShell" | "Read" | "ExitPlanMode" => {}
        "Write" => {
            if input["content"] == "" {
                return Err(EMPTY_CHANGE);
            }
        }
        "Edit" => {
            if input["old_string"] == input["new_string"] {
                return Err(EMPTY_CHANGE);
            }
        }
        "NotebookEdit" => {
            if !only(input, &["notebook_path", "cell_id", "cell_type", "edit_mode", "new_source"])
                || !optional_line("cell_id")
                || input.get("cell_type").is_some_and(|value| value != "code" && value != "markdown")
            {
                return Err(UNREAD);
            }
            match input.get("edit_mode").map(Value::as_str) {
                None | Some(Some("replace" | "insert")) => {}
                // What a removed cell held is not in the request.
                Some(Some("delete")) => return Err(UNSHOWN_CHANGE),
                _ => return Err(UNREAD),
            }
            if input["new_source"].as_str().ok_or(UNSHOWN_CHANGE)?.is_empty() {
                return Err(EMPTY_CHANGE);
            }
        }
        "Glob" | "Grep" => {
            if !only(input, &["pattern", "path"]) || !line("pattern") || !optional_line("path") {
                return Err(UNREAD);
            }
        }
        "WebFetch" => {
            if !only(input, &["url", "prompt"]) || !line("url") || field(&input["prompt"], true).is_none() {
                return Err(UNREAD);
            }
        }
        "WebSearch" => {
            if !only(input, &["query"]) || !line("query") {
                return Err(UNREAD);
            }
        }
        _ => return Err(UNCHECKED_TOOL),
    }
    Ok(rule)
}

/// The CLI's proposals in words; `None` when one of them has a shape that is not known.
fn proposals(value: &Value) -> Option<String> {
    Some(value.as_array()?.iter().map(suggestion).collect::<Option<Vec<_>>>()?.join(" / "))
}

/// One of the CLI's proposals to change what is allowed from now on, in words; `None` for a shape that is
/// not known. A proposal is shown and never sent back.
fn suggestion(value: &Value) -> Option<String> {
    let kept = match value.get("destination") {
        None => None,
        Some(destination) => Some(match destination.as_str()? {
            "userSettings" => "利用者の設定に保存",
            "projectSettings" => "プロジェクトの設定に保存",
            "localSettings" => "このフォルダの手元の設定に保存",
            "session" => "この会話の間",
            "cliArg" => "起動の指定",
            _ => return None,
        }),
    };
    let what = match value["type"].as_str()? {
        kind @ ("addRules" | "replaceRules" | "removeRules") => {
            if !only(value, &["type", "rules", "behavior", "destination"]) {
                return None;
            }
            let behavior = match value["behavior"].as_str()? {
                "allow" => "許可",
                "deny" => "拒否",
                "ask" => "確認",
                _ => return None,
            };
            let rules = value["rules"].as_array().filter(|rules| !rules.is_empty())?.iter().map(|rule| {
                let tool = field(&rule["toolName"], false).filter(|_| only(rule, &["toolName", "ruleContent"]))?;
                Some(match rule.get("ruleContent") {
                    None => tool.to_owned(),
                    // Quoted when it has lines of its own, so it stays one entry.
                    Some(content) if field(content, false).is_none() => format!("{tool}({})", json!(content.as_str()?)),
                    Some(content) => format!("{tool}({})", content.as_str()?),
                })
            }).collect::<Option<Vec<_>>>()?;
            let change = match kind {
                "addRules" => "追加",
                "replaceRules" => "置き換え",
                _ => "削除",
            };
            format!("{behavior}の規則を{change}: {}", rules.join(", "))
        }
        "setMode" => {
            if !only(value, &["type", "mode", "destination"]) {
                return None;
            }
            format!("許可の方式を変更: {}", field(&value["mode"], false)?)
        }
        kind @ ("addDirectories" | "removeDirectories") => {
            if !only(value, &["type", "directories", "destination"]) {
                return None;
            }
            let folders = value["directories"].as_array().filter(|folders| !folders.is_empty())?.iter()
                .map(|folder| field(folder, false)).collect::<Option<Vec<_>>>()?;
            let change = if kind == "addDirectories" { "追加" } else { "削除" };
            format!("作業フォルダを{change}: {}", folders.join(", "))
        }
        _ => return None,
    };
    Some(match kept {
        Some(kept) => format!("{what} ({kept})"),
        None => what,
    })
}

// Display only the named explanatory fields and the permission suggestions, never the values of unknown
// fields. The CLI may suggest a persistent rule; a one-time answer never sends that rule.
fn request_notes(request: &Value) -> (String, Option<&'static str>) {
    let hook = request["decision_reason_type"] == "hook"
        || request.get("decision_reason_hook_event").is_some()
        || request.get("decision_reason_hook_source").is_some();
    let labels = [
        ("decision_reason", if hook { "確認の理由 (hook)" } else { "確認の理由" }),
        ("decision_reason_type", "理由の種類"),
        ("decision_reason_rule_source", "規則の設定元"),
        ("decision_reason_hook_event", "hook の種類"),
        ("decision_reason_hook_source", "hook の設定元"),
        ("blocked_path", "フォルダの外"),
        ("agent_id", "サブエージェントからの依頼"),
        ("title", "件名"),
        ("display_name", "表示名"),
        ("description", "依頼の説明"),
    ];
    let mut lines = Vec::new();
    let mut refusal = None;
    let Some(fields) = request.as_object() else { return (String::new(), Some(UNKNOWN_SCOPE)) };
    let mut bytes = 0;
    for (key, value) in fields {
        match key.as_str() {
            "subtype"
            | "tool_name"
            | "tool_use_id"
            | "input"
            | "matched_ask_rule"
            | "permission_suggestions"
            | "requires_user_interaction"
            | "auto_mode_offered" => continue,
            // The observed false flag prescribes no new action. A true or malformed flag blocks approval.
            "server_policy_ask_only" if value == false => continue,
            "mcp_server" => {
                if let Some(server) = mcp_description(request) {
                    lines.push(server);
                    continue;
                }
            }
            _ if labels.iter().any(|(field, _)| *field == key.as_str()) => continue,
            _ => {}
        }
        refusal = Some(UNKNOWN_SCOPE);
        if key.len() > MAX_TEXT {
            return (String::new(), Some(TOO_LONG));
        }
        let key = if key == "server_policy_ask_only" && value == true {
            format!("{key}: true")
        } else if key.is_empty() || key.chars().any(char::is_control) {
            json!(key).to_string()
        } else {
            key.clone()
        };
        let line = format!("確認できない項目: {key}");
        bytes += line.len() + 1;
        if bytes > MAX_INPUT {
            return (String::new(), Some(TOO_LONG));
        }
        lines.push(line);
    }
    for (key, label) in labels {
        let value = fields.get(key).or_else(|| {
            // workingDir sometimes lacks blocked_path. Use only a path present in the operation.
            if key != "blocked_path" || request["decision_reason_type"] != "workingDir" {
                return None;
            }
            ["file_path", "notebook_path", "path"]
                .into_iter()
                .find_map(|path| request["input"].get(path).filter(|value| field(value, false).is_some()))
        });
        let Some(value) = value else { continue };
        let Some(text) = value.as_str() else {
            refusal.get_or_insert(UNKNOWN_SCOPE);
            lines.push(format!("確認できない項目: {key}"));
            continue;
        };
        if text.len() > MAX_TEXT {
            refusal = Some(TOO_LONG);
            continue;
        }
        if matches!(key, "blocked_path" | "agent_id") && field(value, false).is_none() {
            refusal.get_or_insert(UNKNOWN_SCOPE);
            lines.push(format!("確認できない項目: {key}"));
        } else if key == "agent_id" {
            // The agent id identifies the sender to the CLI, not an extra grant or a local account.
            lines.push(label.to_owned());
        } else if !text.is_empty() {
            lines.push(format!("{label}: {text}"));
        }
    }
    if let Some(proposed) = fields.get("permission_suggestions").filter(|value| !value.is_null()) {
        let shown = proposals(proposed).unwrap_or_else(|| proposed.to_string());
        if !shown.is_empty() {
            let shown = if shown.len() > MAX_TEXT { "長いため表示を省きました" } else { shown.as_str() };
            lines.push(format!("次からの許可の提案（ここでは使いません）: {shown}"));
        }
    }
    let notes = lines.join("\n");
    if !serde_json::to_vec(&notes).is_ok_and(|encoded| encoded.len() <= MAX_INPUT) {
        return (String::new(), Some(TOO_LONG));
    }
    (notes, refusal)
}

// The common pending-card limit is 256 KiB, including JSON escapes and all of the labels.
fn fits_card(prompt: &Prompt) -> bool {
    serde_json::to_vec(prompt).is_ok_and(|encoded| encoded.len() <= 256 * 1024)
}

fn decline_card(name: &str, input: Option<&Value>, notes: &str, reason: &str) -> Prompt {
    let why = if notes.is_empty() { reason.to_owned() } else { format!("{reason}\n{notes}") };
    if let Some(operation) = input.and_then(|value| full_operation(name, value)) {
        let prompt = command(operation, Some(why.clone()), false);
        if fits_card(&prompt) {
            return prompt;
        }
    }
    command(name.to_owned(), Some(why), false)
}

fn with_notes(name: &str, input: &Value, notes: &str) -> Option<Prompt> {
    if !input.is_object() {
        return None;
    }
    let mut prompt = project(name, input)?;
    if !notes.is_empty() {
        let reason = match &mut prompt {
            Prompt::CommandApproval { reason, .. } | Prompt::FileApproval { reason, .. } => reason,
            // All pages share one explanation. The original question text remains the key in the CLI answer.
            Prompt::Question { questions } => &mut questions.first_mut()?.reason,
        };
        *reason = Some(match reason.take() {
            Some(local) => format!("{notes}\n{local}"),
            None => notes.to_owned(),
        });
    }
    Some(prompt)
}

fn identifier(value: &Value) -> Option<String> {
    let s = value.as_str()?;
    (!s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b)))
        .then(|| s.to_owned())
}

fn only(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| fields.keys().all(|name| keys.contains(&name.as_str())))
}

// Preserve the original Unicode. A path, heading or choice still has to fit on one line.
fn field(value: &Value, multiline: bool) -> Option<&str> {
    value.as_str().filter(|s| !s.trim().is_empty() && (multiline || !s.contains(['\r', '\n'])))
}

fn command(text: String, reason: Option<String>, can_accept: bool) -> Prompt {
    Prompt::CommandApproval {
        command: Some(text),
        cwd: None,
        reason,
        network_context: None,
        additional_permissions: None,
        approval_details: None,
        can_accept,
    }
}

fn shell_prompt(name: &str, input: &Value) -> Option<Prompt> {
    if !only(input, &["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"]) {
        return None;
    }
    let cmd = field(&input["command"], true).filter(|s| s.len() <= MAX_TEXT)?;
    let mut details = Vec::new();
    // A model behind claude-codex spells out the default. Only `false`, which takes nothing off, is known.
    if let Some(unboxed) = input.get("dangerouslyDisableSandbox") {
        if unboxed != false {
            return None;
        }
        details.push("サンドボックスを外す: いいえ".to_owned());
    }
    if let Some(timeout) = input.get("timeout") {
        let ms = timeout.as_u64()?;
        let seconds = format!("{}.{:03}", ms / 1000, ms % 1000);
        let seconds = seconds.trim_end_matches('0').trim_end_matches('.');
        details.push(format!("時間の上限 (秒): {seconds}"));
    }
    if let Some(background) = input.get("run_in_background") {
        let answer = if background.as_bool()? { "はい" } else { "いいえ" };
        details.push(format!("終わりを待たずに動かす: {answer}"));
    }
    // Put the free-form text last so it cannot replace the preceding timeout or background setting.
    if let Some(description) = input.get("description") {
        details.push(format!("説明: {}", field(description, true)?));
    }
    let reason = (!details.is_empty()).then(|| details.join("\n"));
    Some(command(format!("{name}\n{cmd}"), reason, true))
}

// Stop writing at the display limit, even for deeply nested input. A short write cannot yield a card.
fn full_operation(name: &str, input: &Value) -> Option<String> {
    use std::io::{Cursor, Write};
    let mut bytes = vec![0; MAX_INPUT];
    let mut output = Cursor::new(bytes.as_mut_slice());
    writeln!(output, "{name}").ok()?;
    serde_json::to_writer_pretty(&mut output, input).ok()?;
    let length = output.position() as usize;
    bytes.truncate(length);
    bytes.shrink_to_fit();
    String::from_utf8(bytes).ok()
}

fn project(name: &str, input: &Value) -> Option<Prompt> {
    // A malformed specialized request must never fall back to the generic approval.
    match name {
        "Write" | "Edit" | "NotebookEdit" => file_prompt(name, input),
        "Bash" | "PowerShell" => shell_prompt(name, input),
        "Read" => {
            field(&input["file_path"], false)?;
            if !only(input, &["file_path", "offset", "limit", "pages"])
                || ["offset", "limit"].iter().any(|key| input.get(*key).is_some_and(|v| v.as_u64().is_none()))
                || input.get("pages").is_some_and(|v| field(v, false).is_none())
            {
                return None;
            }
            Some(command(format!("Read\n{input}"), None, true))
        }
        "ExitPlanMode" => {
            if !only(input, &["plan", "planFilePath"]) {
                return None;
            }
            let plan = field(&input["plan"], true)?;
            let path = match input.get("planFilePath") {
                Some(v) => Some(field(v, false)?.to_owned()),
                None => None,
            };
            Some(command(format!("計画の確認\n{plan}"), path, true))
        }
        "AskUserQuestion" => {
            if !only(input, &["questions"]) {
                return None;
            }
            Some(Prompt::Question { questions: questions(&input["questions"])? })
        }
        _ => Some(command(full_operation(name, input)?, None, true)),
    }
}

pub(super) fn file_edit(name: &str, input: &Value) -> Option<FileEdit> {
    let path_key = if name == "NotebookEdit" { "notebook_path" } else { "file_path" };
    let path = field(&input[path_key], false)?.to_string();
    let diff = match name {
        "Write" if only(input, &["file_path", "content"]) => {
            let content = input["content"].as_str()?;
            format!("Write ({} bytes)\n{content}", content.len())
        }
        "Edit" if only(input, &["file_path", "old_string", "new_string", "replace_all"]) => {
            let old = input["old_string"].as_str()?;
            let new = input["new_string"].as_str()?;
            let replace_all = match input.get("replace_all") {
                Some(v) => v.as_bool()?,
                None => false,
            };
            // Quote each string so embedded newlines and fake diff markers cannot shift the boundary.
            format!("Edit (replace_all={replace_all})\n- {}\n+ {}", json!(old), json!(new))
        }
        "NotebookEdit" => full_operation(name, input)?,
        _ => return None,
    };
    // Write can replace an existing file. The card must not claim that the file is new.
    let edit = FileEdit { path, kind: json!({"type":"update"}), diff };
    super::codex_schema::displayable_edits(std::slice::from_ref(&edit)).then_some(edit)
}

fn file_prompt(name: &str, input: &Value) -> Option<Prompt> {
    Some(Prompt::FileApproval {
        changes: vec![file_edit(name, input)?],
        reason: None,
        grant_root: None,
        request_valid: true,
        patch_emitted_at_ms: None,
        can_accept: true,
    })
}

fn questions(value: &Value) -> Option<Vec<Question>> {
    let rows = value.as_array().filter(|rows| (1..=16).contains(&rows.len()))?;
    let mut seen = BTreeSet::new();
    let mut result = Vec::new();
    for (i, row) in rows.iter().enumerate() {
        if !only(row, &["header", "question", "multiSelect", "options"]) {
            return None;
        }
        let question = field(&row["question"], true)?;
        if !seen.insert(question.trim()) {
            return None;
        }
        let header = field(&row["header"], false)?;
        let multi = row["multiSelect"].as_bool()?;
        let options = row["options"].as_array().filter(|opts| (2..=32).contains(&opts.len()))?;
        let mut labels = BTreeSet::new();
        let mut choices = Vec::new();
        for option in options {
            if !only(option, &["label", "description", "preview"]) {
                return None;
            }
            let label = field(&option["label"], false)?;
            if !labels.insert(label.trim()) || (multi && label.contains(", ")) {
                return None;
            }
            let mut description = option["description"].as_str()?.to_owned();
            // The question component renders a text node, never HTML or a resource reference.
            if let Some(preview) = option.get("preview") {
                description.push('\n');
                description.push_str(field(preview, true)?);
            }
            choices.push(QuestionOption { label: label.to_owned(), description });
        }
        result.push(Question {
            id: format!("q{}", i + 1),
            header: header.to_owned(),
            question: question.to_owned(),
            is_other: true,
            is_secret: false,
            multi_select: Some(multi),
            reason: None,
            options: Some(choices),
        });
    }
    Some(result)
}

fn resolve_questions(
    shown: &[Question],
    input: &Value,
    answers: &BTreeMap<String, Vec<String>>,
) -> Option<Map<String, Value>> {
    if answers.len() != shown.len() {
        return None;
    }
    let mut out = Map::new();
    for (idx, question) in shown.iter().enumerate() {
        let selected = answers.get(&question.id)?;
        let multi = input["questions"][idx]["multiSelect"].as_bool()?;
        let options = question.options.as_ref()?;
        if selected.is_empty() || selected.len() > options.len() || (!multi && selected.len() != 1) {
            return None;
        }
        let mut unique = BTreeSet::new();
        for answer in selected {
            let choice = options.iter().any(|option| option.label == *answer);
            // The existing screen sends one string for "Other", without a separate discriminator.
            let free_text = question.is_other && selected.len() == 1;
            if (!choice && !free_text) || answer.trim().is_empty() || answer.len() > MAX_TEXT || !unique.insert(answer)
            {
                return None;
            }
        }
        if out.insert(question.question.clone(), Value::String(selected.join(", "))).is_some() {
            return None;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::{BTreeMap, BTreeSet};

    // Reduced allow, question, fullplan and plan frames from the isolated 2.1.354 recordings.
    fn frame(n: usize) -> Value {
        serde_json::from_str(include_str!("claude_cases/ask.jsonl").lines().nth(n).unwrap()).unwrap()
    }

    fn respond(items: &[(&str, &[&str])]) -> Answer {
        Answer::Respond {
            answers: items
                .iter()
                .map(|(id, values)| (id.to_string(), values.iter().map(|s| s.to_string()).collect()))
                .collect(),
        }
    }

    fn decline_only(frame: &Value) {
        let request = Request::parse(frame).unwrap();
        assert!(matches!(request.card.prompt, Prompt::CommandApproval { can_accept: false, .. }));
        assert!(request.reply(&Answer::Accept).is_err());
        assert!(request.reply(&respond(&[("q1", &["Green"])])).is_err());
        let deny = request.reply(&Answer::Decline).unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert!(deny["response"]["response"].get("updatedInput").is_none());
    }

    fn tool_request(name: &str, input: Value) -> Value {
        let mut ask = frame(0);
        ask["request"]["tool_name"] = json!(name);
        ask["request"]["matched_ask_rule"]["tool_name"] = json!(name);
        ask["request"]["input"] = input;
        ask
    }

    fn shown_reason(request: &Request) -> &str {
        match &request.card.prompt {
            Prompt::CommandApproval { reason, .. } | Prompt::FileApproval { reason, .. } => reason.as_deref(),
            Prompt::Question { questions } => questions[0].reason.as_deref(),
        }
        .unwrap()
    }

    #[test]
    fn c3c_permission_shows_external_path_and_origin_without_changing_the_grant() {
        let mut ask = frame(0);
        let data = &mut ask["request"];
        data["input"]["file_path"] = json!(r"X:\sample\test.txt");
        data["blocked_path"] = json!(r"X:\sample");
        data["agent_id"] = json!("internal-agent-id");
        data["title"] = json!("Write the sample");
        data["display_name"] = json!("Sample writer");
        data["description"] = json!("Replace a sample document.");
        data["decision_reason"] = json!("Check the selected location.\nCheck the text too.");
        data["decision_reason_type"] = json!("rule");
        data["permission_suggestions"] = json!([{"type":"addDirectories","destination":"session"}]);
        let mut request = Request::parse(&ask).unwrap();
        let Prompt::FileApproval { changes, grant_root, .. } = &request.card.prompt else { panic!() };
        assert!(grant_root.is_none());
        assert_eq!(changes[0].path, r"X:\sample\test.txt");
        assert!(changes[0].diff.contains("line one\nline two\n"));
        let notes = shown_reason(&request);
        for text in [
            r"フォルダの外: X:\sample",
            "サブエージェントからの依頼",
            "Write the sample",
            "Sample writer",
            "Replace a sample document.",
            "確認の理由: Check the selected location.\nCheck the text too.",
            "rule",
        ] {
            assert!(notes.contains(text), "missing {text}");
        }
        assert!(!notes.contains("internal-agent-id"));
        assert_eq!(
            request.reply(&Answer::Accept).unwrap()["response"]["response"],
            json!({"behavior":"allow", "updatedInput":ask["request"]["input"]})
        );
        let Prompt::FileApproval { reason, .. } = &mut request.card.prompt else { panic!() };
        *reason = None;
        assert!(request.reply(&Answer::Accept).is_err());
    }

    #[test]
    fn c3c_permission_hook_reason_keeps_all_lines_and_command_details() {
        let mut ask = tool_request(
            "Bash",
            json!({
                "command":"echo one\necho two", "timeout":750, "run_in_background":false, "description":"Print two lines."
            }),
        );
        let message = "Check the destination.\nOnly send the sample.\n";
        let data = &mut ask["request"];
        data["decision_reason"] = json!(message);
        data["decision_reason_type"] = json!("hook");
        data["decision_reason_hook_event"] = json!("PreToolUse");
        data["decision_reason_hook_source"] = json!("settings");
        let mut request = Request::parse(&ask).unwrap();
        let Prompt::CommandApproval { command, .. } = &request.card.prompt else { panic!() };
        assert_eq!(command.as_deref(), Some("Bash\necho one\necho two"));
        let notes = shown_reason(&request);
        assert!(notes.contains(&format!("確認の理由 (hook): {message}")));
        for text in [
            "PreToolUse",
            "settings",
            "時間の上限 (秒): 0.75",
            "終わりを待たずに動かす: いいえ",
            "説明: Print two lines.",
        ] {
            assert!(notes.contains(text));
        }
        assert!(request.reply(&Answer::Accept).is_ok());
        let Prompt::CommandApproval { reason, .. } = &mut request.card.prompt else { panic!() };
        *reason = Some("another reason".into());
        assert!(request.reply(&Answer::Accept).is_err());
        ask["request"].as_object_mut().unwrap().remove("decision_reason_type");
        let from_event = Request::parse(&ask).unwrap();
        assert!(shown_reason(&from_event).contains("確認の理由 (hook): "));
    }

    #[test]
    fn c3c_permission_question_reason_is_shown_once_and_never_changes_the_answer_key() {
        let mut ask = frame(1);
        ask["request"]["decision_reason"] = json!("Confirm both choices.");
        let rows = ask["request"]["input"]["questions"].as_array_mut().unwrap();
        let mut next = rows[0].clone();
        next["question"] = json!("Pick the second colour.");
        rows.push(next);
        let mut request = Request::parse(&ask).unwrap();
        let Prompt::Question { questions } = &request.card.prompt else { panic!() };
        assert!(questions[0].reason.as_deref().unwrap().contains("確認の理由: Confirm both choices."));
        assert!(questions[1].reason.is_none());
        let answer = respond(&[("q1", &["Green"]), ("q2", &["Blue"])]);
        let reply = request.reply(&answer).unwrap();
        let mut expected = ask["request"]["input"].clone();
        expected["answers"] = json!({"Pick one colour.":"Green", "Pick the second colour.":"Blue"});
        assert_eq!(reply["response"]["response"], json!({"behavior":"allow", "updatedInput":expected}));
        let Prompt::Question { questions } = &mut request.card.prompt else { panic!() };
        questions[0].reason = None;
        assert!(request.reply(&answer).is_err());
    }

    #[test]
    fn c3c_permission_preserves_the_observed_shell_rule_without_granting_policy_changes() {
        // Reduced 2.1.355 / default sample: the rule fields and the false flag arrived together.
        let mut ask = tool_request("Bash", json!({"command":"echo one\necho two","description":"Two lines"}));
        let data = ask["request"].as_object_mut().unwrap();
        data.remove("matched_ask_rule");
        data.insert("display_name".into(), json!("Bash"));
        data.insert("description".into(), json!("Two lines"));
        data.insert("decision_reason_type".into(), json!("rule"));
        data.insert("decision_reason_rule_source".into(), json!("flagSettings"));
        data.insert("server_policy_ask_only".into(), json!(false));
        let request = Request::parse(&ask).unwrap();
        assert!(shown_reason(&request).contains("flagSettings"));
        assert_eq!(
            request.reply(&Answer::Accept).unwrap()["response"]["response"],
            json!({"behavior":"allow", "updatedInput":ask["request"]["input"]})
        );
        ask["request"]["server_policy_ask_only"] = json!(true);
        decline_only(&ask);
        assert!(shown_reason(&Request::parse(&ask).unwrap()).contains("server_policy_ask_only: true"));
        for value in [Value::Null, json!("false"), json!(0)] {
            ask["request"]["server_policy_ask_only"] = value;
            decline_only(&ask);
        }
        ask["request"]["server_policy_ask_only"] = json!(false);
        ask["request"]["decision_reason_rule_source"] = json!(false);
        decline_only(&ask);
    }

    #[test]
    fn a_shell_request_may_spell_out_that_it_keeps_the_sandbox() {
        // What a GPT model behind claude-codex sent on 2.1.357: every optional item, at its default.
        let input = json!({"command":"rmdir sample", "dangerouslyDisableSandbox":false, "description":"Remove an empty folder",
            "run_in_background":false, "timeout":10000});
        for name in ["Bash", "PowerShell"] {
            for checked in [true, false] {
                let mut ask = tool_request(name, input.clone());
                let data = ask["request"].as_object_mut().unwrap();
                data.remove("matched_ask_rule");
                data.insert("display_name".into(), json!(name));
                data.insert("decision_reason_type".into(), json!("rule"));
                data.insert("decision_reason_rule_source".into(), json!("userSettings"));
                let request = Request::read(&ask, checked).unwrap();
                assert!(shown_reason(&request).contains("サンドボックスを外す: いいえ"));
                assert_eq!(request.reply(&Answer::Accept).unwrap()["response"]["response"],
                    json!({"behavior":"allow", "updatedInput":input}));
                for value in [json!(true), Value::Null, json!("false"), json!(0)] {
                    ask["request"]["input"]["dangerouslyDisableSandbox"] = value;
                    let refused = Request::read(&ask, checked).unwrap();
                    assert!(refused.reply(&Answer::Accept).is_err());
                    assert!(refused.reply(&Answer::Decline).is_ok());
                }
            }
        }
    }

    #[test]
    fn c3c_permission_working_dir_uses_the_requested_path_and_never_the_suggested_grant() {
        let path = r"G:\sample\outside";
        for (name, input) in [
            ("Read", json!({"file_path":path})),
            ("Glob", json!({"pattern":"*.md","path":path})),
            ("Grep", json!({"pattern":"text","path":path})),
            ("NotebookEdit", json!({"notebook_path":path, "new_source":"sample"})),
        ] {
            let mut ask = tool_request(name, input.clone());
            ask["request"].as_object_mut().unwrap().remove("matched_ask_rule");
            ask["request"]["decision_reason_type"] = json!("workingDir");
            ask["request"]["decision_reason"] = json!("Path is outside allowed working directories");
            ask["request"]["permission_suggestions"] = json!([{"type":"addDirectories", "directories":["suggestion"]}]);
            let request = Request::parse(&ask).unwrap();
            let notes = shown_reason(&request);
            assert!(notes.contains(&format!("フォルダの外: {path}")));
            assert!(notes.contains("確認の理由: Path is outside allowed working directories"));
            assert!(!notes.contains("フォルダの外: suggestion"));
            assert!(notes.contains("次からの許可の提案（ここでは使いません）: 作業フォルダを追加: suggestion"));
            assert_eq!(
                request.reply(&Answer::Accept).unwrap()["response"]["response"],
                json!({"behavior":"allow", "updatedInput":input})
            );
            ask["request"]["blocked_path"] = json!("explicit");
            let explicit = Request::parse(&ask).unwrap();
            let notes = shown_reason(&explicit);
            assert!(notes.contains("フォルダの外: explicit"));
            assert_eq!(notes.matches("フォルダの外: ").count(), 1);
        }
        let mut ask = tool_request("Bash", json!({"command":"cd example"}));
        ask["request"]["decision_reason_type"] = json!("workingDir");
        assert!(!shown_reason(&Request::parse(&ask).unwrap()).contains("フォルダの外: "));
    }

    #[test]
    fn c3c_permission_mcp_requires_the_complete_matching_server_description() {
        let mut ask = tool_request("mcp__local__echo", json!({"label":"sample"}));
        ask["request"].as_object_mut().unwrap().remove("matched_ask_rule");
        ask["request"]["decision_reason_type"] = json!("rule");
        ask["request"]["decision_reason_rule_source"] = json!("flagSettings");
        ask["request"]["server_policy_ask_only"] = json!(false);
        ask["request"]["mcp_server"] = json!({"name":"local","source":"dynamic"});
        let request = Request::parse(&ask).unwrap();
        let notes = shown_reason(&request);
        assert!(notes.contains("MCP サーバー: local"));
        assert!(notes.contains("MCP の設定元: dynamic"));
        assert_eq!(
            request.reply(&Answer::Accept).unwrap()["response"]["response"],
            json!({"behavior":"allow", "updatedInput":{"label":"sample"}})
        );
        for tool in ["Bash", "mcp__another__echo", "mcp__local2__echo", "mcp__local__"] {
            let mut mismatch = ask.clone();
            mismatch["request"]["tool_name"] = json!(tool);
            decline_only(&mismatch);
            assert!(shown_reason(&Request::parse(&mismatch).unwrap()).contains("確認できない項目: mcp_server"));
        }
        for server in [
            Value::Null,
            json!({"name":"local"}),
            json!({"name":"","source":"dynamic"}),
            json!({"name":"local","source":{}}),
            json!({"name":"local","source":"dynamic","extra":true}),
            json!({"name":"local","source":"x".repeat(MAX_TEXT + 1)}),
        ] {
            let mut malformed = ask.clone();
            malformed["request"]["mcp_server"] = server;
            decline_only(&malformed);
            assert!(shown_reason(&Request::parse(&malformed).unwrap()).contains("確認できない項目: mcp_server"));
        }
    }

    #[test]
    fn c3c_permission_unknown_keys_are_named_without_exposing_values() {
        let mut ask = tool_request("WebFetch", json!({"url":"https://example.test/a", "prompt":"Sample."}));
        ask["request"]["new_policy"] = json!({"rule":"never display unknown values"});
        ask["request"]["expanded_scope"] = json!(true);
        ask["request"]["decision_reason"] = json!("Check this URL.");
        decline_only(&ask);
        let mut request = Request::parse(&ask).unwrap();
        for _ in 0..2 {
            let notes = shown_reason(&request);
            assert!(notes.contains("確認できない項目: "));
            assert!(notes.contains("new_policy") && notes.contains("expanded_scope"));
            assert!(notes.contains("確認の理由: Check this URL."));
            let shown = serde_json::to_string(&request.card).unwrap();
            assert!(shown.contains("https://example.test/a"));
            assert!(!shown.contains("never display unknown values"));
            assert!(request.reply(&Answer::Accept).is_err());
            request.unmatched();
        }
    }

    #[test]
    fn c3c_permission_unmatched_keeps_the_subagent_explanation_but_cannot_accept() {
        let mut ask = tool_request("PowerShell", json!({"command":"Write-Output sample"}));
        ask["request"]["agent_id"] = json!("local-agent");
        ask["request"]["decision_reason"] = json!("Check before using the command.");
        let mut request = Request::parse(&ask).unwrap();
        assert!(request.reply(&Answer::Accept).is_ok());
        request.unmatched();
        let notes = shown_reason(&request);
        assert!(notes.contains("サブエージェントからの依頼"));
        assert!(notes.contains("確認の理由: Check before using the command."));
        assert!(notes.contains("対応する操作"));
        assert!(request.reply(&Answer::Accept).is_err());
        assert_eq!(request.reply(&Answer::Decline).unwrap()["response"]["response"]["behavior"], "deny");
    }

    #[test]
    fn c3c_permission_oversized_or_ill_typed_metadata_never_becomes_a_partial_approval() {
        let mut ask = frame(0);
        let message = "x".repeat(MAX_TEXT);
        ask["request"]["decision_reason"] = json!(message);
        let request = Request::parse(&ask).unwrap();
        assert!(shown_reason(&request).contains(message.as_str()));
        assert!(request.reply(&Answer::Accept).is_ok());
        ask["request"]["decision_reason"] = json!(format!("{message}!"));
        decline_only(&ask);
        let blocked = Request::parse(&ask).unwrap();
        assert!(shown_reason(&blocked).contains("全文"));
        assert!(!shown_reason(&blocked).contains("xxxxxxxx"));
        for key in ["blocked_path", "agent_id", "title", "decision_reason", "decision_reason_hook_event"] {
            let mut malformed = frame(0);
            malformed["request"][key] = json!({"unreadable":true});
            decline_only(&malformed);
        }
    }

    #[test]
    fn c3c_permission_shows_the_entire_operation_and_returns_its_input_unchanged() {
        for (name, input) in [
            ("WebFetch", json!({"url":"https://example.test/sample", "prompt":"Check the page."})),
            ("WebSearch", json!({"query":"sample", "allowed_domains":["example.test"]})),
            ("mcp__sample__inspect", json!({"target":{"path":"report.txt"}, "lines":[1,2], "quiet":false})),
            ("Skill", json!({"skill":"demo", "args":"sample.txt"})),
            ("Agent", json!({"description":"Inspect sample", "prompt":"Read sample.txt", "subagent_type":"Explore"})),
            ("FutureTool", json!({"nested":{"a":[null,true,3,"line one\nline two"]}})),
        ] {
            let mut ask = tool_request(name, input.clone());
            let mut request = Request::parse(&ask).unwrap();
            let Prompt::CommandApproval { command, can_accept, .. } = &request.card.prompt else { panic!() };
            assert!(*can_accept);
            let expected = format!("{name}\n{}", serde_json::to_string_pretty(&input).unwrap());
            assert_eq!(command.as_deref(), Some(expected.as_str()));
            assert_eq!(
                request.reply(&Answer::Accept).unwrap()["response"]["response"],
                json!({"behavior":"allow","updatedInput":input})
            );
            request.input["extra"] = json!("changed");
            assert!(request.reply(&Answer::Accept).is_err());
            ask["request"]["extra"] = json!("not part of the displayed input");
            decline_only(&ask);
        }
    }

    #[test]
    fn c3c_permission_pretty_printing_never_truncates_an_approval() {
        let input = json!({"ids":vec![0; MAX_INPUT / 3]});
        assert!(serde_json::to_vec(&input).unwrap().len() < MAX_INPUT);
        assert!(serde_json::to_string_pretty(&input).unwrap().len() > MAX_INPUT);
        decline_only(&tool_request("mcp__sample__inspect", input));
        // Known tools still need the complete, valid shape of their own card.
        decline_only(&tool_request("Read", json!({"file_path":"sample.txt","extra":true})));
        decline_only(&tool_request("ExitPlanMode", json!({"allowedPrompts":[]})));
        decline_only(&tool_request("AskUserQuestion", json!({"questions":[], "extra":true})));
    }

    #[test]
    fn c3c_permission_notebook_displays_the_path_and_every_cell_argument() {
        let input = json!({
            "notebook_path":"sample.ipynb", "cell_id":"cell-a", "cell_type":"code", "edit_mode":"insert",
            "new_source":"print('first')\nprint('second')", "extra":{"position":2}
        });
        let ask = tool_request("NotebookEdit", input.clone());
        let request = Request::parse(&ask).unwrap();
        let Prompt::FileApproval { changes, can_accept, .. } = &request.card.prompt else { panic!() };
        assert!(*can_accept);
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0].path, "sample.ipynb");
        assert_eq!(changes[0].diff, format!("NotebookEdit\n{}", serde_json::to_string_pretty(&input).unwrap()));
        let edit = file_edit("NotebookEdit", &input).unwrap();
        assert_eq!(changes[0].path, edit.path);
        assert_eq!(changes[0].diff, edit.diff);
        assert_eq!(request.reply(&Answer::Accept).unwrap()["response"]["response"]["updatedInput"], input);
        decline_only(&tool_request("NotebookEdit", json!({"new_source":"print(1)"})));
    }

    #[test]
    fn c3c_permission_returns_original_unicode_in_files_commands_and_answers() {
        let text = "\u{feff}sample\u{200b}\u{1f469}\u{200d}\u{1f4bb}\u{202e}end";
        for (name, input) in [
            ("Write", json!({"file_path":text, "content":text})),
            ("Edit", json!({"file_path":"sample.txt", "old_string":text, "new_string":text})),
            ("Bash", json!({"command":text, "description":text})),
            ("ExitPlanMode", json!({"plan":text})),
        ] {
            let request = Request::parse(&tool_request(name, input.clone())).unwrap();
            assert!(serde_json::to_string(&request.card.prompt).unwrap().contains(text));
            assert_eq!(request.reply(&Answer::Accept).unwrap()["response"]["response"]["updatedInput"], input);
        }
        let mut ask = frame(1);
        let row = &mut ask["request"]["input"]["questions"][0];
        row["header"] = json!(text);
        row["question"] = json!(text);
        row["options"][0]["label"] = json!(text);
        row["options"][0]["description"] = json!(text);
        let request = Request::parse(&ask).unwrap();
        let reply = request.reply(&respond(&[("q1", &[text])])).unwrap();
        let updated = &reply["response"]["response"]["updatedInput"];
        assert_eq!(updated["questions"], ask["request"]["input"]["questions"]);
        assert_eq!(updated["answers"][text], text);
    }

    #[test]
    fn c3c_permission_command_details_use_seconds_and_keep_the_original_milliseconds() {
        for (name, ms, seconds, background, answer) in
            [("Bash", 1000, "1", true, "はい"), ("PowerShell", 1005, "1.005", false, "いいえ")]
        {
            let input =
                json!({"command":"echo one","description":"確認用","timeout":ms,"run_in_background":background});
            let request = Request::parse(&tool_request(name, input.clone())).unwrap();
            let Prompt::CommandApproval { reason, .. } = &request.card.prompt else { panic!() };
            let note = reason.as_deref().unwrap();
            assert!(note.contains("説明: 確認用"));
            assert!(note.lines().any(|line| line == format!("時間の上限 (秒): {seconds}")));
            assert!(note.lines().any(|line| line == format!("終わりを待たずに動かす: {answer}")));
            assert!(!note.contains("run_in_background"));
            assert_eq!(request.reply(&Answer::Accept).unwrap()["response"]["response"]["updatedInput"], input);
        }
        for bad in [
            json!({"command":"echo one","timeout":"1000"}),
            json!({"command":"echo one","description":42}),
            json!({"command":"echo one","run_in_background":"true"}),
        ] {
            decline_only(&tool_request("Bash", bad));
        }
    }

    #[test]
    fn c3c_permission_only_returns_the_displayed_write_once() {
        let mut ask = frame(0);
        ask["request"]["permission_suggestions"] = json!([{"type":"addRules","destination":"session"}]);
        let request = Request::parse(&ask).unwrap();
        let Prompt::FileApproval { changes, can_accept, grant_root, .. } = &request.card.prompt else { panic!() };
        assert!(*can_accept && grant_root.is_none());
        assert_eq!(changes[0].path, "sample.txt");
        assert!(changes[0].diff.contains("line one\nline two\n"));
        assert_eq!(
            request.reply(&Answer::Accept).unwrap(),
            json!({
                "type":"control_response","response":{"subtype":"success","request_id":"one",
                    "response":{"behavior":"allow","updatedInput":ask["request"]["input"]}}
            })
        );
        let deny = request.reply(&Answer::Decline).unwrap();
        assert_eq!(deny["response"]["request_id"], "one");
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert!(!deny.to_string().contains("updated"));
        assert!(request.reply(&Answer::Respond { answers: BTreeMap::new() }).is_err());
        assert_ne!(request.card.request_id, Request::parse(&ask).unwrap().card.request_id);
    }

    #[test]
    fn c3c_permission_rejects_unseen_or_changed_scope() {
        let mut changed = Request::parse(&frame(0)).unwrap();
        changed.input["file_path"] = json!("another.txt");
        assert!(changed.reply(&Answer::Accept).is_err());
        let mut ask = frame(0);
        ask["request"]["input"]["grant"] = json!("permanent");
        decline_only(&ask);
        let mut ask = frame(0);
        // The matched rule still names Write.
        ask["request"]["tool_name"] = json!("UnknownTool");
        decline_only(&ask);
        let mut ask = frame(0);
        ask["request"]["additional_permissions"] = json!({"network":true});
        decline_only(&ask);
        for bad in ["", "sample\nother"] {
            let mut ask = frame(0);
            ask["request"]["input"]["file_path"] = json!(bad);
            decline_only(&ask);
        }
        let mut big = frame(0);
        big["request"]["input"]["content"] = json!("z".repeat(130 * 1024));
        decline_only(&big);
    }

    #[test]
    fn c3c_permission_checks_control_identity() {
        for key in ["request_id", "type"] {
            let mut ask = frame(0);
            ask[key] = Value::Null;
            assert!(Request::parse(&ask).is_err());
        }
        for key in ["tool_name", "tool_use_id", "subtype", "input"] {
            let mut ask = frame(0);
            ask["request"][key] = json!("");
            assert!(Request::parse(&ask).is_err());
        }
    }

    #[test]
    fn c3c_permission_displays_command_and_all_edit_inputs() {
        let mut ask = frame(0);
        ask["request"]["tool_name"] = json!("Bash");
        ask["request"]["input"] = json!({"command":"echo one\necho two","timeout":500});
        ask["request"].as_object_mut().unwrap().remove("matched_ask_rule");
        let request = Request::parse(&ask).unwrap();
        let shown = serde_json::to_string(&request.card).unwrap();
        assert!(shown.contains("echo one") && shown.contains("echo two") && shown.contains("時間の上限 (秒): 0.5"));
        assert!(request.reply(&Answer::Accept).is_ok());
        ask["request"]["input"]["dangerouslyDisableSandbox"] = json!(true);
        decline_only(&ask);
        ask["request"]["tool_name"] = json!("Edit");
        ask["request"]["input"] =
            json!({"file_path":"sample.txt","old_string":"red","new_string":"blue","replace_all":true});
        let request = Request::parse(&ask).unwrap();
        let shown = serde_json::to_string(&request.card).unwrap();
        assert!(["sample.txt", "red", "blue", "replace_all", "true"].iter().all(|s| shown.contains(*s)));
        assert!(request.reply(&Answer::Accept).is_ok());
    }

    #[test]
    fn c3c_permission_plan_requires_full_text() {
        let request = Request::parse(&frame(2)).unwrap();
        let Prompt::CommandApproval { command, .. } = &request.card.prompt else { panic!() };
        assert!(command.as_deref().unwrap().contains(request.input["plan"].as_str().unwrap()));
        let value = request.reply(&Answer::Accept).unwrap();
        assert_eq!(value["response"]["response"], json!({"behavior":"allow","updatedInput":request.input}));
        let mut changed = request.clone();
        changed.input["plan"] = json!("A different plan.");
        assert!(changed.reply(&Answer::Accept).is_err());
        decline_only(&frame(3));
        let blocked = Request::parse(&frame(3)).unwrap();
        let Prompt::CommandApproval { reason, .. } = &blocked.card.prompt else { panic!() };
        assert!(reason.as_deref().unwrap().contains("計画の全文"));
        let mut ask = frame(2);
        ask["request"]["input"]["allowedPrompts"] = json!([{"tool":"Bash"}]);
        decline_only(&ask);
        ask["request"]["input"] = json!({"plan":"  \n","planFilePath":"plan.md"});
        decline_only(&ask);
    }

    #[test]
    fn c3c_permission_answer_preserves_the_question_and_plain_preview() {
        let mut ask = frame(1);
        ask["request"]["input"]["questions"][0]["options"][0]["preview"] = json!("<b>sample</b>");
        let request = Request::parse(&ask).unwrap();
        assert!(request.reply(&Answer::Accept).is_err());
        let Prompt::Question { questions } = &request.card.prompt else { panic!() };
        assert!(questions[0].is_other);
        assert!(questions[0].options.as_ref().unwrap()[0].description.contains("<b>sample</b>"));
        for text in ["Green", "a free answer"] {
            let reply = request.reply(&respond(&[("q1", &[text])])).unwrap();
            let mut expected = request.input.clone();
            expected["answers"] = json!({"Pick one colour.":text});
            assert_eq!(reply["response"]["response"], json!({"behavior":"allow","updatedInput":expected}));
        }
        assert!(request.reply(&respond(&[("q1", &[" "])])).is_err());
        assert!(request.reply(&respond(&[("q1", &["Green", "Blue"])])).is_err());
        assert!(request.reply(&respond(&[("wrong", &["Green"])])).is_err());
        assert!(request.reply(&respond(&[("q1", &["Green"]), ("q2", &["Green"])])).is_err());
    }

    #[test]
    fn c3c_permission_multi_checks_every_key_and_each_distinct_label() {
        let mut ask = frame(1);
        ask["request"]["input"]["questions"].as_array_mut().unwrap().push(json!({
            "question":"Pick letters.","header":"Letters","multiSelect":true,
            "options":[{"label":"A","description":"First"},{"label":"B","description":"Second"}]
        }));
        let request = Request::parse(&ask).unwrap();
        let reply = |labels: &[&str]| request.reply(&respond(&[("q1", &["Blue"]), ("q2", labels)]));
        assert_eq!(
            reply(&["A", "B"]).unwrap()["response"]["response"]["updatedInput"]["answers"],
            json!({"Pick one colour.":"Blue","Pick letters.":"A, B"})
        );
        assert!(reply(&["A", "A"]).is_err());
        assert!(reply(&["A", "C"]).is_err());
        assert!(reply(&[]).is_err());
        assert!(request.reply(&respond(&[("q2", &["A"])])).is_err());
    }

    #[test]
    fn c3c_permission_ambiguous_questions_cannot_be_answered() {
        let mut ask = frame(1);
        let first = ask["request"]["input"]["questions"][0].clone();
        ask["request"]["input"]["questions"] = json!([first, first]);
        decline_only(&ask);
        let mut ask = frame(1);
        ask["request"]["input"]["questions"][0]["options"][1]["label"] = json!("Green");
        decline_only(&ask);
        let mut ask = frame(1);
        ask["request"]["input"]["answers"] = json!({"Pick one colour.":"Green"});
        decline_only(&ask);
    }

    #[test]
    fn an_unchecked_version_allows_the_recorded_requests_of_known_tools_as_they_came() {
        let mut refused = BTreeSet::new();
        for line in include_str!("claude_cases/requests.jsonl").lines() {
            let row: Value = serde_json::from_str(line).unwrap();
            let ask = json!({"type":"control_request", "request_id":"r", "request":row["request"]});
            let request = Request::read(&ask, false).unwrap();
            let name = row["request"]["tool_name"].as_str().unwrap();
            match request.reply(&Answer::Accept) {
                Ok(reply) => assert_eq!(
                    reply["response"]["response"],
                    json!({"behavior":"allow", "updatedInput":row["request"]["input"]}), "{}", row["label"]
                ),
                Err(_) => {
                    assert!(shown_reason(&request).contains(UNCHECKED_TOOL), "{}: {}", row["label"], shown_reason(&request));
                    refused.insert(name.to_owned());
                }
            }
        }
        assert_eq!(refused, ["Agent", "EnterPlanMode", "Skill", "TaskStop", "mcp__local__echo"].map(str::to_owned).into());
    }

    #[test]
    fn an_unchecked_version_allows_nothing_with_an_unread_part() {
        let refused = |ask: &Value, why: &str| {
            let request = Request::read(ask, false).unwrap();
            assert!(request.reply(&Answer::Accept).is_err(), "{ask}");
            assert!(shown_reason(&request).starts_with(why), "{ask}: {}", shown_reason(&request));
            assert!(request.reply(&Answer::Decline).is_ok());
        };
        // Held back for the version alone: the checked one takes each of these.
        let only_unchecked = |ask: &Value, why: &str| {
            refused(ask, why);
            assert!(Request::parse(ask).unwrap().reply(&Answer::Accept).is_ok(), "{ask}");
        };
        assert!(Request::read(&frame(0), false).unwrap().reply(&Answer::Accept).is_ok());
        for (key, value) in [("session_scope", json!(true))] {
            let mut ask = frame(0);
            ask[key] = value;
            only_unchecked(&ask, UNREAD);
        }
        for (key, value) in [
            ("auto_mode_offered", json!("yes")),
            ("decision_reason_type", json!("grantSession")),
            ("decision_reason_type", json!("sandboxOverride")),
            ("matched_ask_rule", json!({"tool_name":"Write","source":"flagSettings","grants":"all"})),
            ("matched_ask_rule", json!({"tool_name":"Write","source":7})),
            ("permission_suggestions", json!([{"type":"grantEverything"}])),
            ("permission_suggestions", json!([{"type":"setMode","mode":"acceptEdits","destination":"everywhere"}])),
            ("permission_suggestions", json!([{"type":"setMode","mode":"acceptEdits","also":"x"}])),
            ("permission_suggestions", json!({"type":"setMode"})),
        ] {
            let mut ask = frame(0);
            ask["request"][key] = value;
            only_unchecked(&ask, UNREAD);
        }
        let mut long = frame(0);
        long["request"]["permission_suggestions"] = json!([{"type":"setMode","mode":"x".repeat(MAX_TEXT)}]);
        only_unchecked(&long, TOO_LONG);
        let mut extra = frame(0);
        extra["request"]["additional_permissions"] = json!({"network":true});
        refused(&extra, UNKNOWN_SCOPE);
        for (name, input, why) in [
            ("Write", json!({"file_path":"a.txt", "content":""}), EMPTY_CHANGE),
            ("Edit", json!({"file_path":"a.txt", "old_string":"same", "new_string":"same"}), EMPTY_CHANGE),
            ("NotebookEdit", json!({"notebook_path":"a.ipynb", "cell_id":"c", "edit_mode":"delete", "new_source":""}), UNSHOWN_CHANGE),
            ("NotebookEdit", json!({"notebook_path":"a.ipynb", "new_source":""}), EMPTY_CHANGE),
            ("NotebookEdit", json!({"notebook_path":"a.ipynb", "new_source":"1", "extra":{}}), UNREAD),
            ("NotebookEdit", json!({"notebook_path":"a.ipynb", "new_source":"1", "edit_mode":"move"}), UNREAD),
            ("Glob", json!({"pattern":"*", "follow":true}), UNREAD),
            ("Grep", json!({"pattern":7}), UNREAD),
            ("WebFetch", json!({"url":"https://example.test", "prompt":"p", "headers":{}}), UNREAD),
            ("WebSearch", json!({"query":"q", "allowed_domains":["example.test"]}), UNREAD),
            ("mcp__sample__inspect", json!({"path":"a.txt"}), UNCHECKED_TOOL),
            ("FutureTool", json!({}), UNCHECKED_TOOL),
        ] {
            only_unchecked(&tool_request(name, input), why);
        }
        for (name, input) in [
            ("Write", json!({"file_path":"a.txt", "content":7})),
            ("Edit", json!({"file_path":"a.txt", "old_string":"a", "new_string":"b", "force":true})),
            ("Bash", json!({"command":"ls", "dangerouslyDisableSandbox":true})),
        ] {
            refused(&tool_request(name, input), UNKNOWN_SCOPE);
        }
    }

    #[test]
    fn a_proposal_to_allow_from_now_on_is_shown_and_never_sent() {
        let mut ask = frame(0);
        ask["request"]["permission_suggestions"] = json!([
            {"type":"addRules","behavior":"allow","destination":"localSettings","rules":[{"toolName":"Bash","ruleContent":"npm test"}]},
            {"type":"setMode","mode":"acceptEdits","destination":"session"},
            {"type":"addDirectories","directories":["C:/other"],"destination":"session"}
        ]);
        for checked in [true, false] {
            let request = Request::read(&ask, checked).unwrap();
            let notes = shown_reason(&request);
            for text in [
                "次からの許可の提案（ここでは使いません）: ",
                "許可の規則を追加: Bash(npm test) (このフォルダの手元の設定に保存)",
                "許可の方式を変更: acceptEdits (この会話の間)",
                "作業フォルダを追加: C:/other (この会話の間)",
            ] {
                assert!(notes.contains(text), "missing {text}: {notes}");
            }
            assert_eq!(
                request.reply(&Answer::Accept).unwrap()["response"]["response"],
                json!({"behavior":"allow", "updatedInput":ask["request"]["input"]})
            );
        }
    }

    #[test]
    fn an_unchecked_version_still_answers_a_question() {
        let mut ask = frame(1);
        ask["request"]["permission_suggestions"] = json!([{"type":"grantEverything"}]);
        let request = Request::read(&ask, false).unwrap();
        assert!(matches!(request.card.prompt, Prompt::Question { .. }));
        assert!(request.reply(&respond(&[("q1", &["Green"])])).is_ok());
    }
}
