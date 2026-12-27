//! Allow once on Gemini and Grok, whatever the version: only a request that is read whole and shown
//! whole. The raw objects are checked, before the card drops what it does not show. The shapes taken
//! are the recorded ones (`tests/fixtures/agent-wire/acp-gemini-*.jsonl`) and the diff entry of the ACP
//! schema; anything else counts as unread. Nothing was recorded of Grok's approvals, so only the command
//! or the diff entries are taken from it.
use super::{Agent, ALLOW_ALWAYS, ALLOW_ONCE, MAX_COMMAND, MAX_EDITS, REJECT_ALWAYS, REJECT_ONCE};
use serde_json::{Map, Value};
use std::collections::{BTreeSet, VecDeque};

pub(super) const CHOICE: &str = "今回だけの許可を選べない依頼なので、許可できません。";
pub(super) const COMMAND: &str = "コマンドの内容を読み取れないため、許可できません。";
pub(super) const DIFF: &str = "変更内容を読み取れないため、許可できません。";
pub(super) const EMPTY: &str = "変更内容が空のため、許可できません。";
pub(super) const LONG: &str = "長すぎて画面に全部出せないため、許可できません。";
pub(super) const MOVED: &str = "依頼の内容が途中で変わったため、許可できません。";
const UNKNOWN: &str = "確認できない項目があるため、許可できません。";
const KIND: &str = "確認できない種類の操作なので、許可できません。";
const ENDINGS: &str = "改行だけの変更は画面に出せないため、許可できません。";

/// The most the added lines of one card hold.
const MAX_LINES: usize = 16 * 1024;
/// The latest tool calls kept for the approval that follows, and the most one of them holds.
const MAX_CALLS: usize = 64;
// Only operation IDs that could be mistaken for a question need to outlive the details.
const MAX_OPERATION_IDS: usize = 4096;
const MAX_CALL_BYTES: usize = 256 * 1024;

fn only(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|fields| fields.keys().all(|key| keys.contains(&key.as_str())))
}

/// Absent, `null` or an empty object: nothing is said that could go unread.
fn vacant(value: &Value) -> bool {
    value.is_null() || value.as_object().is_some_and(Map::is_empty)
}

fn optional_text(value: &Value) -> bool {
    value.is_null() || value.is_string()
}

fn filled(value: &Value) -> Option<&str> {
    value.as_str().filter(|text| !text.trim().is_empty())
}

fn diffs(call: &Value) -> Vec<&Value> {
    call["content"].as_array().into_iter().flatten().filter(|entry| entry["type"] == "diff").collect()
}

fn empty_field(call: &Value, key: &str) -> bool {
    vacant(&call[key]) || (key == "locations" && call[key].as_array().is_some_and(Vec::is_empty))
}

fn plain_text(entry: &Value) -> Option<&str> {
    let block = &entry["content"];
    if entry["type"] != "content" || !only(entry, &["type", "content", "_meta"]) || !vacant(&entry["_meta"])
        || !only(block, &["type", "text", "_meta"]) || !vacant(&block["_meta"]) || block["type"] != "text"
    {
        return None;
    }
    block["text"].as_str()
}

pub(super) fn question_body(call: &Value) -> Option<String> {
    let lines: Vec<_> = call["content"].as_array()?.iter().filter_map(plain_text).collect();
    let body = lines.join("\n");
    (!body.trim().is_empty()).then_some(body)
}

/// An unknown tool or unreadable content cannot be approved by answering a question.
/// A notification can name the question before its text arrives, or omit the text on a status update.
pub(super) fn operates(call: &Value) -> bool {
    if !call.is_object() || !(call["kind"].is_null() || call["kind"] == "other")
        || ["rawInput", "args", "locations"].iter().any(|key| !empty_field(call, key))
    {
        return true;
    }
    let content = &call["content"];
    if !content.is_null() && !content.as_array().is_some_and(|entries| entries.iter().all(|entry| plain_text(entry).is_some())) {
        return true;
    }
    !vacant(&call["name"]) && !(call["name"] == super::QUESTION_TOOL
        && only(call, &["toolCallId", "kind", "name", "status", "sessionUpdate", "title", "content", "locations", "rawInput", "args"]))
}

/// Whether what the agent says of a call is no longer what `shown` showed. A field it leaves out says
/// nothing. `after`: said after the approval was asked, when dropping a diff is a change too.
pub(super) fn moved(shown: &Value, said: &Value, after: bool) -> bool {
    let other = |key: &str| !empty_field(said, key) && said[key] != shown[key];
    // A card with neither an input nor a diff was made from the title.
    let titled = vacant(&shown["rawInput"]) && diffs(shown).is_empty();
    other("kind") || other("rawInput") || other("args") || other("locations") || (titled && other("title"))
        || (said["content"].is_array() && (after || !diffs(said).is_empty()) && diffs(said) != diffs(shown))
}

/// What the agent announced of its latest tool calls, to compare with the approval that follows.
#[derive(Default)]
pub(crate) struct Announced {
    recent: VecDeque<(String, Value)>,
    operations: BTreeSet<String>,
}

impl Announced {
    pub(crate) fn note(&mut self, update: &Value) {
        let Some(id) = update["toolCallId"].as_str().filter(|id| id.len() <= super::MAX_ID) else { return; };
        let at = self.recent.iter().position(|(known, _)| known == id);
        let mut call = at.and_then(|at| self.recent.remove(at)).map_or_else(|| Value::Object(Map::new()), |(_, call)| call);
        // `true` stands for a call that was too large to keep: nothing can be compared with it.
        if call.is_object() {
            for key in ["kind", "name", "title", "rawInput", "args", "locations"] {
                if !empty_field(update, key) {
                    call[key] = update[key].clone();
                }
            }
            if !update["content"].is_null() && update["content"].as_array().is_none_or(|entries| {
                entries.iter().any(|entry| plain_text(entry).is_none())
                    || (id.starts_with(super::QUESTION_PREFIX) && !entries.is_empty())
            }) {
                call["content"] = update["content"].clone();
            }
            if serde_json::to_vec(&call).map_or(true, |body| body.len() > MAX_CALL_BYTES) {
                call = Value::Bool(true);
            }
        }
        if id.starts_with(super::QUESTION_PREFIX) && self.operations.len() < MAX_OPERATION_IDS
            && (operates(update) || operates(&call))
        {
            self.operations.insert(id.to_owned());
        }
        if self.recent.len() >= MAX_CALLS {
            self.recent.pop_front();
        }
        self.recent.push_back((id.to_owned(), call));
    }

    pub(crate) fn of(&self, id: &str) -> Option<&Value> {
        let details = self.recent.iter().find(|(known, _)| known == id).map(|(_, call)| call);
        // A later "other" or eviction cannot undo an operation. At the limit fail closed for ambiguous IDs.
        if id.starts_with(super::QUESTION_PREFIX) && !details.is_some_and(operates)
            && (self.operations.contains(id) || self.operations.len() >= MAX_OPERATION_IDS)
        {
            static UNREAD: Value = Value::Bool(true);
            return Some(&UNREAD);
        }
        details
    }
}

/// The lines to add to the card when the whole request is read; otherwise why it cannot be allowed.
pub(super) fn check(agent: Agent, params: &Value, announced: Option<&Value>) -> Result<Vec<String>, &'static str> {
    if !only(params, &["sessionId", "toolCall", "options", "_meta"]) || !vacant(&params["_meta"]) {
        return Err(UNKNOWN);
    }
    let mut lines = Vec::new();
    let call = &params["toolCall"];
    let gemini = agent == Agent::Gemini;
    let mut keys = vec!["toolCallId", "kind", "status", "title", "rawInput", "rawOutput", "content", "locations", "_meta"];
    // Gemini asks with the update it announced the call with.
    if gemini {
        keys.extend(["sessionUpdate", "name", "args"]);
    }
    if !only(call, &keys)
        || !call["rawOutput"].is_null()
        || !vacant(&call["_meta"])
        || !(call["status"].is_null() || call["status"] == "pending")
        || !(call["sessionUpdate"].is_null() || call["sessionUpdate"] == "tool_call" || call["sessionUpdate"] == "tool_call_update")
        || !optional_text(&call["title"])
        || !optional_text(&call["name"])
    {
        return Err(UNKNOWN);
    }
    if let Some(said) = announced {
        let fields = said.as_object().ok_or(MOVED)?;
        if moved(call, said, false) {
            // What the request leaves out is not on the card, but nothing says it changed.
            let mut asked = fields.clone();
            asked.retain(|key, _| !matches!(key.as_str(), "rawInput" | "args" | "locations") || !empty_field(call, key));
            return Err(if moved(call, &Value::Object(asked), false) { MOVED } else { UNKNOWN });
        }
    }
    match call["kind"].as_str() {
        Some("execute") => command(gemini, call, &mut lines)?,
        Some("edit") => edit(call, &mut lines)?,
        _ => return Err(KIND),
    }
    lines.extend(choices(&params["options"])?);
    if lines.iter().map(String::len).sum::<usize>() > MAX_LINES {
        return Err(LONG);
    }
    Ok(lines)
}

fn command(gemini: bool, call: &Value, lines: &mut Vec<String>) -> Result<(), &'static str> {
    let input = &call["rawInput"];
    if input.is_null() {
        return Err(COMMAND);
    }
    let keys: &[&str] =
        if gemini { &["CommandLine", "command", "WaitMsBeforeAsync", "toolSummary"] } else { &["command"] };
    if !only(input, keys) {
        return Err(UNKNOWN);
    }
    let command = match (input.get("CommandLine"), input.get("command")) {
        (Some(command), None) | (None, Some(command)) => filled(command),
        _ => None,
    }
    .ok_or(COMMAND)?;
    if command.len() > MAX_COMMAND {
        return Err(LONG);
    }
    if !(call["name"].is_null() || call["name"] == "run_command") || !(call["args"].is_null() || &call["args"] == input) {
        return Err(UNKNOWN);
    }
    if let Some(summary) = input.get("toolSummary") {
        lines.push(format!("説明: {}", summary.as_str().ok_or(UNKNOWN)?));
    }
    if let Some(wait) = input.get("WaitMsBeforeAsync") {
        let wait = wait.as_u64().ok_or(UNKNOWN)?;
        lines.push(format!("裏で動かすまで待つ時間 (ミリ秒): {wait}"));
    }
    content(&call["content"], false, lines)?;
    lines.extend(locations(&call["locations"])?.into_iter().map(|path| format!("場所: {path}")));
    if let Some(title) = filled(&call["title"]).filter(|title| *title != command) {
        lines.push(format!("件名: {title}"));
    }
    Ok(())
}

fn edit(call: &Value, lines: &mut Vec<String>) -> Result<(), &'static str> {
    // No recorded request shows what an edit's input holds: only the diff entries are read. (An input that
    // was only announced is refused in `check`.)
    if !vacant(&call["rawInput"]) || !vacant(&call["args"]) {
        return Err(UNKNOWN);
    }
    let paths = content(&call["content"], true, lines)?;
    if paths.is_empty() {
        return Err(DIFF);
    }
    if paths.len() > MAX_EDITS {
        return Err(LONG);
    }
    if locations(&call["locations"])?.iter().any(|path| !paths.contains(path)) {
        return Err(UNKNOWN);
    }
    if let Some(title) = filled(&call["title"]) {
        lines.push(format!("件名: {title}"));
    }
    if let Some(name) = filled(&call["name"]) {
        lines.push(format!("道具: {name}"));
    }
    Ok(())
}

/// Plain text, and diffs where the call is an edit. Returns the diffs' paths.
fn content<'a>(value: &'a Value, with_diffs: bool, lines: &mut Vec<String>) -> Result<Vec<&'a str>, &'static str> {
    let mut paths = Vec::new();
    if value.is_null() {
        return Ok(paths);
    }
    for entry in value.as_array().ok_or(UNKNOWN)? {
        if !vacant(&entry["_meta"]) {
            return Err(UNKNOWN);
        }
        match entry["type"].as_str() {
            Some("diff") if with_diffs => {
                if !only(entry, &["type", "path", "oldText", "newText", "_meta"]) {
                    return Err(UNKNOWN);
                }
                let path = filled(&entry["path"]).ok_or(DIFF)?;
                let old = &entry["oldText"];
                if !optional_text(old) {
                    return Err(DIFF);
                }
                let new = entry["newText"].as_str().ok_or(DIFF)?;
                match old.as_str() {
                    None if new.is_empty() => return Err(EMPTY),
                    None => {}
                    // The card shows lines, so a change of line endings alone would not be seen on it.
                    Some(old) if old.lines().eq(new.lines()) => {
                        return Err(if old == new { EMPTY } else { ENDINGS });
                    }
                    Some(old) => {
                        if old.contains("\r\n") != new.contains("\r\n") {
                            lines.push(format!("改行の種類 (CRLF / LF) も変わります: {path}"));
                        }
                        if old.ends_with('\n') != new.ends_with('\n') {
                            lines.push(format!("末尾の改行の有無も変わります: {path}"));
                        }
                    }
                }
                paths.push(path);
            }
            Some("content") => {
                lines.push(format!("エージェントの説明: {}", plain_text(entry).ok_or(UNKNOWN)?));
            }
            _ => return Err(UNKNOWN),
        }
    }
    Ok(paths)
}

fn locations(value: &Value) -> Result<Vec<&str>, &'static str> {
    if value.is_null() {
        return Ok(Vec::new());
    }
    value.as_array().ok_or(UNKNOWN)?.iter().map(|place| {
        if !only(place, &["path", "line", "_meta"])
            || !vacant(&place["_meta"])
            || !(place["line"].is_null() || place["line"].is_u64())
        {
            return Err(UNKNOWN);
        }
        filled(&place["path"]).ok_or(UNKNOWN)
    }).collect()
}

/// Exactly one choice allows this call once. The standing choices are shown and never picked.
fn choices(value: &Value) -> Result<Vec<String>, &'static str> {
    let mut ids = BTreeSet::new();
    let mut names = Vec::new();
    let (mut once, mut standing) = (0, false);
    for option in value.as_array().ok_or(CHOICE)? {
        if !only(option, &["optionId", "name", "kind", "_meta"]) || !vacant(&option["_meta"]) {
            return Err(UNKNOWN);
        }
        if !ids.insert(filled(&option["optionId"]).ok_or(CHOICE)?) {
            return Err(CHOICE);
        }
        match option["kind"].as_str() {
            Some(ALLOW_ONCE) => once += 1,
            Some(REJECT_ONCE) => {}
            Some(ALLOW_ALWAYS | REJECT_ALWAYS) => standing = true,
            _ => return Err(UNKNOWN),
        }
        names.push(option["name"].as_str().ok_or(UNKNOWN)?);
    }
    if once != 1 {
        return Err(CHOICE);
    }
    Ok(if standing {
        vec![format!(
            "エージェントが出した選択肢（ここで使うのは「今回だけ許可」と「拒否」だけです）: {}",
            names.join("、")
        )]
    } else {
        Vec::new()
    })
}

#[cfg(test)]
mod tests {
    use super::super::{answer, hold_unread, permission, selected, withdraw_if_moved, PermissionRequest};
    use super::*;
    use super::super::super::protocol::{Answer, Prompt};
    use serde_json::json;

    const RECORDED: &str = include_str!("../../../../tests/fixtures/agent-wire/acp-gemini-stage0-permissions.jsonl");

    /// The first approval Gemini 1.5.24 asked in the recording.
    fn recorded() -> Value {
        RECORDED.lines().filter_map(|line| serde_json::from_str::<Value>(line.trim_end_matches('\r')).ok())
            .find(|row| row["message"]["method"] == "session/request_permission")
            .expect("the recording has an approval")["message"]["params"].clone()
    }

    fn edit() -> Value {
        json!({
            "sessionId": "s",
            "toolCall": {"toolCallId": "t", "kind": "edit", "status": "pending", "title": "a.ts を直す",
                "content": [{"type": "diff", "path": "a.ts", "oldText": "one\n", "newText": "two\n"}],
                "locations": [{"path": "a.ts"}]},
            "options": [{"optionId": "y", "name": "Yes", "kind": "allow_once"},
                {"optionId": "n", "name": "No", "kind": "reject_once"}],
        })
    }

    fn held(agent: Agent, params: &Value, announced: Option<&Value>) -> (PermissionRequest, bool, Option<String>) {
        let mut request = permission(agent, params).expect("the request is shown");
        hold_unread(agent, params, announced, &mut request);
        let (Prompt::CommandApproval { can_accept, reason, .. } | Prompt::FileApproval { can_accept, reason, .. }) =
            &request.prompt else { panic!("not an approval") };
        let (can_accept, reason) = (*can_accept, reason.clone());
        (request, can_accept, reason)
    }

    fn refused(agent: Agent, params: &Value, announced: Option<&Value>, why: &str) {
        let (request, can_accept, reason) = held(agent, params, announced);
        assert_eq!((can_accept, reason.as_deref()), (false, Some(why)), "{params}");
        assert_eq!(answer(&request, &Answer::Accept), None, "{params}");
        assert!(answer(&request, &Answer::Decline).is_some(), "{params}");
    }

    #[test]
    fn a_recorded_gemini_command_read_whole_is_allowed_once_and_everything_in_it_is_shown() {
        let params = recorded();
        let (request, can_accept, reason) = held(Agent::Gemini, &params, Some(&params["toolCall"]));
        assert!(can_accept);
        let reason = reason.expect("the description and the wait are shown");
        assert!(reason.contains("説明: Run echo probe command"), "{reason}");
        assert!(reason.contains("裏で動かすまで待つ時間 (ミリ秒): 5000"), "{reason}");
        assert_eq!(answer(&request, &Answer::Accept), Some(selected("allow")));

        let grok = json!({"sessionId": "s", "toolCall": {"toolCallId": "t", "kind": "execute", "rawInput": {"command": "ls"}},
            "options": [{"optionId": "a", "name": "Allow", "kind": "allow_once"},
                {"optionId": "w", "name": "Always", "kind": "allow_always"}]});
        let (request, can_accept, reason) = held(Agent::Grok, &grok, None);
        assert!(can_accept);
        assert!(reason.is_some_and(|reason| reason.contains("Always")), "the standing choice is shown");
        assert_eq!(answer(&request, &Answer::Accept), Some(selected("a")), "and never picked");
    }

    #[test]
    fn a_command_with_anything_unread_cannot_be_allowed() {
        let base = recorded();
        let changed = |path: &str, value: Value| {
            let mut params = base.clone();
            let mut at = &mut params;
            for part in path.split('.') {
                at = if at.is_array() { &mut at[part.parse::<usize>().unwrap()] } else { &mut at[part] };
            }
            *at = value;
            params
        };
        for (path, value, why) in [
            ("scope", json!("all"), UNKNOWN),
            ("_meta", json!({"sandbox": false}), UNKNOWN),
            ("toolCall.permissions", json!({"network": true}), UNKNOWN),
            ("toolCall.rawOutput", json!("done"), UNKNOWN),
            ("toolCall.status", json!("in_progress"), UNKNOWN),
            ("toolCall.kind", json!("delete"), KIND),
            ("toolCall.kind", json!(7), KIND),
            ("toolCall.title", json!(7), UNKNOWN),
            ("toolCall.name", json!("write_file"), UNKNOWN),
            ("toolCall.args", json!({"CommandLine": "other"}), UNKNOWN),
            ("toolCall.rawInput.Cwd", json!("C:/elsewhere"), UNKNOWN),
            ("toolCall.rawInput.CommandLine", json!(["rm"]), COMMAND),
            ("toolCall.rawInput.command", json!("second"), COMMAND),
            ("toolCall.rawInput.toolSummary", json!({"a": 1}), UNKNOWN),
            ("toolCall.rawInput.WaitMsBeforeAsync", json!(-1), UNKNOWN),
            ("toolCall.content", json!([{"type": "terminal", "terminalId": "t"}]), UNKNOWN),
            ("toolCall.locations", json!([{"path": "a", "range": 1}]), UNKNOWN),
            ("options.0.kind", json!("allow_folder"), UNKNOWN),
            ("options.0.scope", json!("folder"), UNKNOWN),
            ("options.0.name", json!(null), UNKNOWN),
            ("options.1.kind", json!("allow_once"), CHOICE),
            ("options.0.kind", json!("allow_always"), CHOICE),
            ("options.0.optionId", json!("deny"), CHOICE),
        ] {
            let params = changed(path, value);
            refused(Agent::Gemini, &params, None, why);
        }
        let mut long = changed("toolCall.rawInput.CommandLine", json!("x".repeat(MAX_COMMAND + 1)));
        long["toolCall"]["args"] = long["toolCall"]["rawInput"].clone();
        refused(Agent::Gemini, &long, None, LONG);
        let mut untyped = base.clone();
        untyped["toolCall"].as_object_mut().unwrap().remove("rawInput");
        refused(Agent::Gemini, &untyped, None, COMMAND);
        // Gemini's own input keys are not taken from Grok.
        let mut grok = base.clone();
        for key in ["sessionUpdate", "name", "args"] {
            grok["toolCall"].as_object_mut().unwrap().remove(key);
        }
        refused(Agent::Grok, &grok, None, UNKNOWN);
    }

    #[test]
    fn an_edit_is_allowed_only_with_a_diff_that_is_shown_whole() {
        let (_, can_accept, reason) = held(Agent::Grok, &edit(), None);
        assert!(can_accept, "{reason:?}");
        let with = |content: Value| {
            let mut params = edit();
            params["toolCall"]["content"] = content;
            params
        };
        let entry = |old: Value, new: &str| with(json!([{"type": "diff", "path": "a.ts", "oldText": old, "newText": new}]));
        refused(Agent::Grok, &with(json!([])), None, DIFF);
        refused(Agent::Grok, &with(json!(null)), None, DIFF);
        refused(Agent::Grok, &entry(json!(7), "two"), None, DIFF);
        refused(Agent::Grok, &entry(json!(null), ""), None, EMPTY);
        refused(Agent::Grok, &entry(json!("same"), "same"), None, EMPTY);
        refused(Agent::Grok, &entry(json!("one\r\ntwo\r\n"), "one\ntwo"), None, ENDINGS);
        refused(Agent::Grok, &with(json!([{"type": "diff", "path": "a.ts", "oldText": "a", "newText": "b", "mode": "755"}])), None, UNKNOWN);
        let many: Vec<Value> = (0..=MAX_EDITS).map(|at| json!({"type": "diff", "path": "a.ts", "newText": format!("{at}")})).collect();
        refused(Agent::Grok, &with(json!(many)), None, LONG);
        refused(Agent::Grok, &entry(json!(null), &"x".repeat(200 * 1024)), None, LONG);
        let mut elsewhere = edit();
        elsewhere["toolCall"]["locations"] = json!([{"path": "b.ts"}]);
        refused(Agent::Grok, &elsewhere, None, UNKNOWN);
        let mut input = edit();
        input["toolCall"]["rawInput"] = json!({"file_path": "a.ts", "recursive": true});
        refused(Agent::Grok, &input, None, UNKNOWN);
        // The input the call was announced with is not shown on the card either, which is not a change.
        refused(Agent::Grok, &edit(), Some(&json!({"rawInput": {"file_path": "a.ts"}})), UNKNOWN);
        let mut bare = edit();
        bare["toolCall"]["rawInput"] = json!({});
        refused(Agent::Grok, &bare, Some(&json!({"rawInput": {"file_path": "a.ts"}})), UNKNOWN);
        // With a change beside it, the change is what is said.
        let other = json!({"rawInput": {"file_path": "a.ts"},
            "content": [{"type": "diff", "path": "a.ts", "oldText": "one\n", "newText": "three\n"}]});
        refused(Agent::Grok, &edit(), Some(&other), MOVED);
    }

    #[test]
    fn a_line_ending_that_changes_with_the_text_is_said() {
        let mut params = edit();
        params["toolCall"]["content"][0]["oldText"] = json!("one\r\n");
        params["toolCall"]["content"][0]["newText"] = json!("two");
        let (_, can_accept, reason) = held(Agent::Grok, &params, None);
        let reason = reason.unwrap();
        assert!(can_accept);
        assert!(reason.contains("改行の種類 (CRLF / LF) も変わります: a.ts"), "{reason}");
        assert!(reason.contains("末尾の改行の有無も変わります: a.ts"), "{reason}");
    }

    #[test]
    fn a_full_operation_history_cannot_expose_an_unchecked_question() {
        let mut notes = Announced::default();
        for n in 0..=MAX_OPERATION_IDS {
            notes.note(&json!({"toolCallId": format!("interaction_{n}"), "kind": "execute"}));
        }
        assert_eq!(notes.operations.len(), MAX_OPERATION_IDS);
        let last = format!("interaction_{MAX_OPERATION_IDS}");
        notes.note(&json!({"toolCallId": last, "kind": "other"}));
        assert!(notes.of(&last).is_some_and(operates));
        assert!(notes.of("interaction_0").is_some_and(operates));
        assert!(notes.of("call_0").is_none());
    }

    #[test]
    fn empty_locations_do_not_withdraw_a_command_or_hide_a_location() {
        let params = recorded();
        let id = params["toolCall"]["toolCallId"].as_str().unwrap();
        let empty = json!({"toolCallId": id, "locations": []});
        let mut announced = Announced::default();
        announced.note(&empty);
        let (mut request, allowed, _) = held(Agent::Gemini, &params, announced.of(id));
        assert!(allowed);
        assert!(!withdraw_if_moved(&mut request, &empty));
        let place = json!({"toolCallId": id, "locations": [{"path": "file"}]});
        assert!(withdraw_if_moved(&mut request, &place));
        announced.note(&place);
        announced.note(&empty);
        assert!(!held(Agent::Gemini, &params, announced.of(id)).1);
    }

    #[test]
    fn a_call_that_is_not_what_was_announced_or_asked_is_not_allowed() {
        let params = recorded();
        let mut announced = Announced::default();
        let mut said = params["toolCall"].clone();
        said["status"] = json!("in_progress");
        said["rawInput"]["CommandLine"] = json!("cmd.exe /d /c echo OTHER");
        announced.note(&said);
        let id = params["toolCall"]["toolCallId"].as_str().unwrap();
        refused(Agent::Gemini, &params, announced.of(id), MOVED);
        // The latest word wins, as Gemini announces a call before it asks.
        announced.note(&params["toolCall"]);
        assert!(held(Agent::Gemini, &params, announced.of(id)).1);
        // Too large to keep is not compared, so it is not allowed.
        said["rawInput"]["CommandLine"] = json!("x".repeat(MAX_CALL_BYTES));
        announced.note(&said);
        refused(Agent::Gemini, &params, announced.of(id), MOVED);

        // After it asked.
        let mut request = permission(Agent::Gemini, &params).unwrap();
        let mut update = params["toolCall"].clone();
        update["sessionUpdate"] = json!("tool_call_update");
        update["status"] = json!("in_progress");
        assert!(!withdraw_if_moved(&mut request, &update), "the same call with a new status is the same");
        assert!(!withdraw_if_moved(&mut request, &json!({"toolCallId": "other", "rawInput": {"command": "x"}})));
        update["rawInput"]["CommandLine"] = json!("cmd.exe /d /c echo OTHER");
        assert!(withdraw_if_moved(&mut request, &update));
        assert_eq!(answer(&request, &Answer::Accept), None);
        assert!(matches!(&request.prompt, Prompt::CommandApproval { can_accept: false, reason: Some(why), .. } if why == MOVED));
        // A diff that is taken away or changed is a change.
        for content in [json!([]), json!([{"type": "diff", "path": "a.ts", "oldText": "one\n", "newText": "three\n"}])] {
            let mut request = permission(Agent::Grok, &edit()).unwrap();
            assert!(withdraw_if_moved(&mut request, &json!({"toolCallId": "t", "content": content})), "{content}");
        }
    }
}
