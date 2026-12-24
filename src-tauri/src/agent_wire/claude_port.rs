//! One Claude turn, reduced to the common text and tool notices. Permission requests are
//! separate control frames: neither a streamed JSON fragment nor a tool result is a prompt.

use super::claude_permission::file_edit;
use super::protocol::{Notice, Role, Tool};
use crate::ailog::metrics::{classify_tool, command_stem, ToolClass};
use serde_json::Value;
use std::collections::BTreeMap;

const MAX_ID: usize = 128;
const MAX_ITEMS: usize = 1024;
const MAX_INPUT: usize = 128 * 1024; // same input limit as the permission card
const MAX_OUTPUT: usize = 256 * 1024; // same output tail as acp_port
const MAX_PENDING_DETAILS: usize = 4 * 1024 * 1024;
/// All still-open text blocks together. The completed bodies leave the stream immediately.
const MAX_TEXT: usize = 4 * 1024 * 1024;

type Block = (String, String, u64); // parent tool, message, block index

struct Position {
    message: String,
    index: Option<u64>,
    text: bool,
}

struct Call {
    item: String,
    pending: Option<(Tool, usize)>,
}

#[derive(Default)]
pub(super) struct Stream {
    positions: BTreeMap<String, Position>,
    blocks: BTreeMap<Block, usize>,
    // Row numbers in first-seen order. A closed row stays None so neither a repeated
    // assistant frame nor a trailing content_block_stop adds a second copy to the transcript.
    rows: Vec<Option<String>>,
    open_bytes: usize,
    calls: BTreeMap<(String, String), Call>,
    tools_started: usize,
    pending_bytes: usize,
    omitted: bool,
    ended: bool,
}

fn id(value: &Value) -> Option<&str> {
    value.as_str().filter(|s| !s.is_empty() && s.len() <= MAX_ID && !s.chars().any(char::is_control))
}

fn completed(row: usize, text: String) -> Notice {
    Notice::MessageCompleted {
        item_id: format!("claude-text-{row}"),
        role: Role::Assistant,
        cleared: text.is_empty(),
        text,
    }
}

// Keep the selection order of ailog::parse_claude::tool_target. Agent's prompt and
// Skill's arguments are not targets. No fallback to dumping an unfamiliar input object.
fn target(name: &str, input: &Value) -> Option<String> {
    let get = |field: &str| input.get(field).and_then(Value::as_str);
    match name {
        "Agent" => get("description").map(str::to_owned),
        "Skill" => get("skill").or_else(|| get("name")).map(str::to_owned),
        _ => match classify_tool(name) {
            ToolClass::Exec => get("command").and_then(command_stem),
            ToolClass::Read | ToolClass::Edit => get("file_path")
                .or_else(|| get("path"))
                .or_else(|| get("pattern"))
                .map(str::to_owned),
            ToolClass::Fetch => get("url").or_else(|| get("query")).map(|s| crate::ailog::truncate_chars(s, 200)),
            _ => None,
        },
    }
}

// Only confirmed assistant blocks reach here. Keep details while a call is pending so
// ToolCompleted can carry the same command or diff even when the view has just reopened.
fn pending_tool(name: &str, input: &Value, remaining: usize) -> (Tool, usize) {
    let mut tool = Tool {
        name: name.into(),
        status: Some("in_progress".into()),
        command: None,
        command_label: None,
        cwd: None,
        output: None,
        exit_code: None,
        changes: Vec::new(),
    };
    if !input.is_object() || !serde_json::to_vec(input).is_ok_and(|v| v.len() <= MAX_INPUT) {
        return (tool, 0);
    }
    let bytes = match name {
        "Bash" | "PowerShell" => {
            let Some(command) = input["command"].as_str() else { return (tool, 0) };
            if command.len() > remaining {
                return (tool, 0);
            }
            tool.command = Some(command.to_owned());
            command.len()
        }
        "Write" | "Edit" | "NotebookEdit" => {
            let Some(edit) = file_edit(name, input) else { return (tool, 0) };
            let size = edit.path.len() + edit.diff.len();
            if size > remaining {
                return (tool, 0);
            }
            tool.changes.push(edit);
            size
        }
        _ => {
            let Some(target) = target(name, input).filter(|s| !s.is_empty()) else { return (tool, 0) };
            if target.len() + 1 > remaining {
                return (tool, 0);
            }
            tool.name.push(' ');
            tool.name.push_str(&target);
            target.len() + 1
        }
    };
    (tool, bytes)
}

fn tool_output(content: &Value) -> Option<String> {
    let text = match content {
        Value::String(s) => s.clone(),
        Value::Array(parts) => {
            let mut output = String::new();
            for part in parts.iter().filter(|p| p["type"] == "text") {
                if let Some(text) = part["text"].as_str() {
                    output.push_str(text);
                }
            }
            output
        }
        _ => return None,
    };
    if text.len() <= MAX_OUTPUT {
        return (!text.is_empty()).then_some(text);
    }
    let mut start = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    Some(format!("…(長いため、前の部分を省きました)\n{}", &text[start..]))
}

impl Stream {
    // A display bound affects this turn's extra rows only. Keep processing known rows, tool
    // results and the final reply, and don't turn a presentation limit into a session error.
    fn omit(&mut self, out: &mut Vec<Notice>) {
        if !self.omitted {
            self.omitted = true;
            out.push(Notice::Information {
                item_id: "claude-omitted".into(),
                message: "表示の上限を超えたため、一部の表示を省きました。".into(),
            });
        }
    }

    /// The next CLI reply belongs to the same visible turn. Discard the
    /// previous reply's lookup keys, keeping row numbers and display limits.
    pub(super) fn continue_turn(&mut self) {
        debug_assert!(self.ended);
        self.positions.clear();
        self.blocks.clear();
        self.calls.clear();
        self.pending_bytes = 0;
        self.ended = false;
    }

    pub(super) fn ingest(&mut self, frame: &Value) -> Result<Vec<Notice>, &'static str> {
        let mut out = Vec::new();
        if self.ended {
            return Ok(out);
        }
        let parent = match &frame["parent_tool_use_id"] {
            Value::Null => "",
            value => match id(value) {
                Some(parent) => parent,
                None => return Ok(out),
            },
        };
        match frame["type"].as_str() {
            Some("stream_event") => self.event(parent, &frame["event"], &mut out),
            Some("assistant") if frame["error"].is_null() && frame["isApiErrorMessage"] != true => {
                self.assistant(parent, &frame["message"], &mut out);
            }
            Some("user") => {
                if let Some(content) = frame["message"]["content"].as_array() {
                    for block in content.iter().filter(|b| b["type"] == "tool_result") {
                        self.tool_result(parent, block, &mut out);
                    }
                }
            }
            Some("result") => {
                if self.blocks.is_empty()
                    && frame["subtype"] == "success"
                    && matches!(frame.get("is_error"), None | Some(Value::Bool(false)))
                {
                    if let Some(body) = frame["result"].as_str() {
                        self.text((String::new(), String::new(), 0), body, true, &mut out);
                    }
                }
                for (row, open) in self.rows.iter_mut().enumerate() {
                    if let Some(text) = open.take() {
                        out.push(completed(row, text));
                    }
                }
                self.open_bytes = 0;
                self.ended = true;
            }
            _ => {}
        }
        Ok(out)
    }

    fn event(&mut self, parent: &str, event: &Value, out: &mut Vec<Notice>) {
        match event["type"].as_str() {
            Some("message_start") => {
                self.positions.remove(parent);
                let Some(message) = id(&event["message"]["id"]) else { return };
                if self.positions.len() >= MAX_ITEMS {
                    return self.omit(out);
                }
                self.positions.insert(parent.into(), Position { message: message.into(), index: None, text: false });
            }
            Some("content_block_start") => {
                let Some(pos) = self.positions.get_mut(parent) else { return };
                let block = &event["content_block"];
                pos.index = event["index"].as_u64();
                pos.text = block["type"] == "text" && block["text"].is_string();
                let Some(index) = pos.index else { return };
                if pos.text {
                    let key = (parent.into(), pos.message.clone(), index);
                    self.text(key, block["text"].as_str().unwrap_or_default(), false, out);
                }
            }
            Some("content_block_delta") if event["delta"]["type"] == "text_delta" => {
                let Some(pos) = self.positions.get(parent) else { return };
                let (Some(index), Some(text)) = (event["index"].as_u64(), event["delta"]["text"].as_str()) else { return };
                if pos.text && pos.index == Some(index) {
                    self.text((parent.into(), pos.message.clone(), index), text, false, out);
                }
            }
            // The final assistant frame can come before the stop frames. Wait for the
            // authoritative text (or the turn result), not the stream's stop marker.
            _ => {}
        }
    }

    fn assistant(&mut self, parent: &str, message: &Value, out: &mut Vec<Notice>) {
        let Some(blocks) = message["content"].as_array() else { return };
        let message_id = id(&message["id"]);
        // The CLI may complete just the current block, or give the message's full array.
        let first = self.positions.get(parent)
            .filter(|pos| blocks.len() == 1 && Some(pos.message.as_str()) == message_id)
            .and_then(|pos| pos.index).unwrap_or(0);
        for (offset, block) in blocks.iter().enumerate() {
            match block["type"].as_str() {
                Some("text") => {
                    let (Some(message_id), Some(text)) = (message_id, block["text"].as_str()) else { continue };
                    let key = (parent.into(), message_id.into(), first + offset as u64);
                    self.text(key, text, true, out);
                }
                Some("tool_use") => self.tool_start(parent, block, out),
                _ => {}
            }
        }
    }

    fn text(&mut self, key: Block, chunk: &str, final_block: bool, out: &mut Vec<Notice>) {
        if chunk.len() > MAX_TEXT || (!final_block && self.open_bytes + chunk.len() > MAX_TEXT) {
            // No suffix after a dropped chunk. A complete, bounded body can still replace the prefix.
            if !final_block {
                if let Some(pos) = self.positions.get_mut(&key.0) {
                    pos.text = false;
                }
            }
            return self.omit(out);
        }
        let row = match self.blocks.get(&key) {
            Some(&row) => row,
            None if chunk.is_empty() => return,
            None => {
                let row = self.rows.len();
                if row >= MAX_ITEMS {
                    return self.omit(out);
                }
                self.blocks.insert(key, row);
                self.rows.push(Some(String::new()));
                out.push(Notice::MessageStarted { item_id: format!("claude-text-{row}"), role: Role::Assistant });
                row
            }
        };
        let Some(open) = self.rows[row].as_mut() else { return };
        if final_block {
            self.open_bytes -= open.len();
            self.rows[row] = None;
            out.push(completed(row, chunk.to_owned()));
        } else if !chunk.is_empty() {
            self.open_bytes += chunk.len();
            open.push_str(chunk);
            out.push(Notice::MessageDelta { item_id: format!("claude-text-{row}"), text: chunk.into() });
        }
    }

    fn tool_start(&mut self, parent: &str, block: &Value, out: &mut Vec<Notice>) {
        let (Some(tool_id), Some(name)) = (id(&block["id"]), id(&block["name"])) else { return };
        let key = (parent.to_owned(), tool_id.to_owned());
        if self.calls.contains_key(&key) {
            return;
        }
        if self.tools_started >= MAX_ITEMS {
            return self.omit(out);
        }
        let item = format!("claude-tool-{}", self.tools_started);
        self.tools_started += 1;
        let (tool, bytes) = pending_tool(name, &block["input"], MAX_PENDING_DETAILS - self.pending_bytes);
        self.pending_bytes += bytes;
        out.push(Notice::ToolStarted { item_id: item.clone(), tool: tool.clone() });
        self.calls.insert(key, Call { item, pending: Some((tool, bytes)) });
    }

    fn tool_result(&mut self, parent: &str, block: &Value, out: &mut Vec<Notice>) {
        let Some(tool_id) = id(&block["tool_use_id"]) else { return };
        let key = (parent.to_owned(), tool_id.to_owned());
        let Some(call) = self.calls.get_mut(&key) else { return };
        let status = match block.get("is_error") {
            Some(Value::Bool(true)) => "failed",
            None | Some(Value::Bool(false)) => "completed",
            _ => return,
        };
        let Some((mut tool, bytes)) = call.pending.take() else { return };
        self.pending_bytes -= bytes;
        tool.status = Some(status.into());
        tool.output = tool_output(&block["content"]);
        out.push(Notice::ToolCompleted { item_id: call.item.clone(), tool });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    // The four cases keep the relative ordering of the 2.1.354 recordings. The test data contains
    // no machine paths or real ids. The cancelled and rejected variants change only their outcomes.
    fn frames(source: &str) -> Vec<Value> {
        source.lines().map(|line| serde_json::from_str(line).unwrap()).collect()
    }

    fn replay(frames: &[Value]) -> Vec<Notice> {
        let mut stream = Stream::default();
        frames.iter().flat_map(|frame| stream.ingest(frame).unwrap()).collect()
    }

    const TEXT: &str = include_str!("claude_cases/text.jsonl");
    const TOOL: &str = include_str!("claude_cases/tool.jsonl");

    #[test]
    fn three_deltas_and_two_copies_of_the_final_text_make_one_message() {
        let notices = replay(&frames(TEXT));
        let [Notice::MessageStarted { item_id, role: Role::Assistant }, parts @ .., Notice::MessageCompleted { item_id: last, role: Role::Assistant, text, cleared: false }] =
            notices.as_slice()
        else {
            panic!("{notices:?}")
        };
        assert_eq!(parts.len(), 3);
        let mut joined = String::new();
        for part in parts {
            let Notice::MessageDelta { item_id: id, text } = part else { panic!() };
            assert_eq!(id, item_id);
            joined.push_str(text);
        }
        assert_eq!(joined, "One two \u{4e09}\u{3002}");
        assert_eq!(last, item_id);
        assert_eq!(text, &joined);
    }

    fn tool_notices(name: &str, input: Value, output: Value) -> Vec<Notice> {
        let mut frames = frames(TOOL);
        frames[3]["message"]["content"][0]["name"] = json!(name);
        frames[3]["message"]["content"][0]["input"] = input;
        frames.last_mut().unwrap()["message"]["content"][0]["content"] = output;
        replay(&frames)
    }

    #[test]
    fn both_shells_keep_the_complete_command_only_from_the_final_assistant_frame() {
        assert!(replay(&frames(TOOL)[..3]).is_empty());
        let command = "echo \"one two\"\necho three";
        for name in ["Bash", "PowerShell"] {
            let notices = tool_notices(name, json!({"command":command,"other":"hidden"}), json!([
                {"type":"text","text":"one two\n"},
                {"type":"image","text":"hidden","source":{"data":"hidden"}},
                {"type":"text","text":"three"},
                {"type":"other","text":"hidden"}
            ]));
            let [Notice::ToolStarted { tool, .. }, Notice::ToolCompleted { tool: done, .. }] =
                notices.as_slice() else { panic!() };
            assert_eq!(tool.name, name);
            assert_eq!(tool.command.as_deref(), Some(command));
            assert_eq!(done.command, tool.command);
            assert!(tool.output.is_none());
            assert_eq!(done.output.as_deref(), Some("one two\nthree"));
            assert!(!serde_json::to_string(&notices).unwrap().contains("hidden"));
        }
    }

    #[test]
    fn file_rows_keep_the_same_path_and_diff_as_the_permission_card() {
        for (name, input, path, expected) in [
            ("Write", json!({"file_path":"a.md","content":"first"}), "a.md", "first"),
            ("Edit", json!({"file_path":"a.rs","old_string":"old","new_string":"new"}), "a.rs", "new"),
            ("NotebookEdit", json!({"notebook_path":"a.ipynb","new_source":"cell"}), "a.ipynb", "cell"),
        ] {
            let notices = tool_notices(name, input.clone(), json!("ok"));
            let [Notice::ToolStarted { tool, .. }, Notice::ToolCompleted { tool: done, .. }] =
                notices.as_slice() else { panic!() };
            let edit = super::super::claude_permission::file_edit(name, &input).unwrap();
            for row in [tool, done] {
                let [change] = row.changes.as_slice() else { panic!() };
                assert_eq!(change.path, path);
                assert_eq!(change.diff, edit.diff);
                assert!(change.diff.contains(expected));
            }
        }
    }

    #[test]
    fn only_the_first_known_target_is_shown_and_non_text_results_stay_hidden() {
        for (name, input, expected) in [
            ("Read", json!({"file_path":"a","path":"hidden","pattern":"hidden"}), "Read a"),
            ("Grep", json!({"path":"dir","pattern":"hidden"}), "Grep dir"),
            ("Glob", json!({"pattern":"*.rs"}), "Glob *.rs"),
            ("WebFetch", json!({"url":"page","query":"hidden"}), "WebFetch page"),
            ("WebSearch", json!({"query":"topic"}), "WebSearch topic"),
            ("mcp__one__two", json!({"query":"q","other":"hidden"}), "mcp__one__two q"),
            ("Agent", json!({"description":"review","prompt":"hidden"}), "Agent review"),
            ("Skill", json!({"skill":"sample","args":"hidden"}), "Skill sample"),
            ("Unknown", json!({"prompt":"hidden","path":"hidden"}), "Unknown"),
        ] {
            let notices = tool_notices(name, input, json!([{"type":"image","source":{"data":"hidden"}}]));
            let [Notice::ToolStarted { tool, .. }, Notice::ToolCompleted { tool: done, .. }] =
                notices.as_slice() else { panic!() };
            assert_eq!(tool.name, expected);
            assert_eq!(done.name, expected);
            assert!(done.output.is_none());
            assert!(!serde_json::to_string(&notices).unwrap().contains("hidden"));
        }
    }

    #[test]
    fn oversized_input_keeps_a_row_and_output_keeps_a_utf8_tail_like_acp() {
        let large = "x".repeat(128 * 1024 + 1);
        let result = format!("hiddenあ{}", "z".repeat(256 * 1024 - 2));
        for (name, input) in [
            ("Bash", json!({"command":large})),
            ("Write", json!({"file_path":"a","content":large})),
            ("Read", json!({"file_path":large})),
        ] {
            let notices = tool_notices(name, input, json!(result));
            let [Notice::ToolStarted { tool, .. }, Notice::ToolCompleted { tool: done, .. }] =
                notices.as_slice() else { panic!() };
            for row in [tool, done] {
                assert_eq!(row.name, name);
                assert!(row.command.is_none() && row.changes.is_empty());
            }
            let output = done.output.as_deref().unwrap();
            assert!(output.starts_with("…(長いため、前の部分を省きました)\n"));
            assert!(output.ends_with(&"z".repeat(256 * 1024 - 2)));
            assert!(!output.contains("hidden") && !output.contains('あ'));
        }
    }

    #[test]
    fn duplicate_results_do_not_repeat_output_or_leak_incomplete_inputs() {
        for (rejected, status) in [(false, "completed"), (true, "failed")] {
            let mut input = frames(TOOL);
            let mut result = input.pop().unwrap();
            result["message"]["content"][0]["is_error"] = json!(rejected);
            result["message"]["content"][0]["content"] = json!("done");
            input.extend([result.clone(), result, json!({"type":"result","subtype":"success"})]);
            let notices = replay(&input);
            let [Notice::ToolStarted { item_id, tool }, Notice::ToolCompleted { item_id: last, tool: done }] =
                notices.as_slice()
            else {
                panic!("{notices:?}")
            };
            assert_eq!((item_id, &tool.name), (last, &done.name));
            assert_eq!(tool.name, "Write");
            assert_eq!(done.status.as_deref(), Some(status));
            assert_eq!(done.output.as_deref(), Some("done"));
            assert!(!serde_json::to_string(&notices).unwrap().contains("hidden"));
        }
    }

    #[test]
    fn completed_text_corrects_deltas_and_an_interrupt_does_not_echo_a_user_or_error_message() {
        let mut input = frames(TEXT);
        input.truncate(3);
        input.extend([
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"edited"}]}}),
            json!({"type":"user","message":{"role":"user","content":[{"type":"text","text":"hidden"}]}}),
            json!({"type":"result","subtype":"error_during_execution","is_error":true,"result":"hidden"}),
        ]);
        let notices = replay(&input);
        assert!(matches!(notices.as_slice(), [Notice::MessageStarted { .. }, Notice::MessageDelta { .. },
            Notice::MessageCompleted { text, .. }] if text == "edited"));
        input.remove(3);
        assert!(matches!(replay(&input).last(), Some(Notice::MessageCompleted { text, .. }) if text == "One "));
    }

    #[test]
    fn only_success_can_supply_a_missing_response() {
        assert!(matches!(replay(&[json!({"type":"result","subtype":"success","result":"sole"})]).as_slice(),
            [Notice::MessageStarted { .. }, Notice::MessageCompleted { text, .. }] if text == "sole"));
        for frame in [
            json!({"type":"result","subtype":"error_during_execution","result":"hidden"}),
            json!({"type":"result","subtype":"success","is_error":true,"result":"hidden"}),
            json!({"type":"assistant","error":"authentication_failed","message":{"id":"m","content":[{"type":"text","text":"hidden"}]}}),
        ] {
            assert!(replay(&[frame]).is_empty());
        }
    }

    #[test]
    fn block_index_message_and_parent_all_participate_in_text_identity() {
        let mut input = frames(TEXT);
        input.truncate(3);
        let nested: Vec<_> = input
            .iter()
            .cloned()
            .map(|mut event| {
                event["parent_tool_use_id"] = json!("sub");
                event
            })
            .collect();
        input.extend(nested);
        input.extend([
            json!({"type":"assistant","parent_tool_use_id":"sub","message":{"id":"m","content":[{"type":"text","text":"nested"}]}}),
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"root"}]}}),
            json!({"type":"stream_event","event":{"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}}),
            json!({"type":"stream_event","event":{"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"tail"}}}),
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"second"}]}}),
            json!({"type":"assistant","message":{"id":"m","content":[{"type":"text","text":"root"},{"type":"text","text":"second"}]}}),
            json!({"type":"assistant","message":{"id":"other","content":[{"type":"text","text":"new"}]}}),
        ]);
        let notices = replay(&input);
        let done: Vec<_> = notices
            .iter()
            .filter_map(|n| match n {
                Notice::MessageCompleted { item_id, text, .. } => Some((item_id, text.as_str())),
                _ => None,
            })
            .collect();
        assert_eq!(done.iter().map(|d| d.1).collect::<Vec<_>>(), ["nested", "root", "second", "new"]);
        assert_eq!(done.iter().map(|d| d.0).collect::<std::collections::BTreeSet<_>>().len(), 4);
    }

    #[test]
    fn an_identical_tool_id_in_another_parent_cannot_complete_this_one() {
        let mut input = frames(TOOL);
        let mut other = input.pop().unwrap();
        other["parent_tool_use_id"] = json!("sub");
        input.push(other);
        assert!(matches!(replay(&input).as_slice(), [Notice::ToolStarted { .. }]));
    }

    #[test]
    fn unfamiliar_blocks_and_partial_frames_do_not_hide_later_complete_text() {
        let mut stream = Stream::default();
        let text = frames(TEXT);
        for frame in [
            text[2].clone(), // no position
            text[0].clone(),
            json!({"type":"stream_event","event":{"type":"content_block_start","index":0,"content_block":{"type":"new_blob"}}}),
            text[2].clone(), // a text delta for the wrong type of block
            json!({"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}),
            json!({"type":"stream_event","event":{"type":"another_event"}}),
            json!({"type":"assistant","message":{"id":"m".repeat(MAX_ID+1),"content":[{"type":"text","text":"hidden"}]}}),
        ] {
            assert!(stream.ingest(&frame).unwrap().is_empty());
        }
        let final_frame = json!({"type":"assistant","message":{"id":"m","content":[
            {"type":"text","body":"hidden"},{"type":"tool_use","name":"x"},{"type":"text","text":"intact"}
        ]}});
        assert!(matches!(&stream.ingest(&final_frame).unwrap()[..],
            [Notice::MessageStarted { .. }, Notice::MessageCompleted { text, .. }] if text == "intact"));
    }

    #[test]
    fn excess_tools_and_messages_share_one_warning_but_keep_known_rows_and_results() {
        let mut stream = Stream::default();
        let calls: Vec<_> = (0..MAX_ITEMS + 2).map(|n| json!({"type":"tool_use","id":n.to_string(),"name":"Read","input":{}})).collect();
        let tools = stream.ingest(&json!({"type":"assistant","message":{"id":"m","content":calls}})).unwrap();
        assert_eq!(tools.iter().filter(|n| matches!(n, Notice::ToolStarted { .. })).count(), MAX_ITEMS);
        assert!(matches!(&tools[MAX_ITEMS..], [Notice::Information { message, .. }] if message.contains("省きました")));
        let blocks = vec![json!({"type":"text","text":"part"}); MAX_ITEMS + 2];
        let texts = stream.ingest(&json!({"type":"assistant","message":{"id":"n","content":blocks}})).unwrap();
        assert_eq!(texts.len(), MAX_ITEMS * 2);
        let result = json!({"type":"user","message":{"content":[
            {"type":"tool_result","tool_use_id":"0","is_error":"unknown"},
            {"type":"tool_result","tool_use_id":"0","is_error":true}
        ]}});
        assert!(matches!(&stream.ingest(&result).unwrap()[..],
            [Notice::ToolCompleted { tool, .. }] if tool.status.as_deref() == Some("failed")));
        assert_eq!((stream.calls.len(), stream.rows.len()), (MAX_ITEMS, MAX_ITEMS));
        assert!(stream.ingest(&json!({"type":"result","subtype":"success"})).unwrap().is_empty());
    }

    #[test]
    fn text_limit_alone_announces_omission_once_and_allows_the_next_tool() {
        let mut stream = Stream::default();
        let blocks = vec![json!({"type":"text","text":"part"}); MAX_ITEMS + 1];
        let message = json!({"type":"assistant","message":{"id":"m","content":blocks}});
        let items = stream.ingest(&message).unwrap();
        assert!(matches!(&items[MAX_ITEMS * 2..], [Notice::Information { .. }]));
        assert!(stream.ingest(&message).unwrap().is_empty());
        let large = json!({"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"x".repeat(MAX_TEXT + 1)}]}});
        assert!(stream.ingest(&large).unwrap().is_empty());
        assert!(matches!(&stream.ingest(&frames(TOOL)[3]).unwrap()[..], [Notice::ToolStarted { .. }]));
    }
}

// Captured stream-json output and the corresponding anonymized on-disk history.
// The direct conversation tests cover outbound user messages and their display.
#[cfg(test)]
mod real_history {
    use super::*;
    use std::collections::BTreeSet;

    fn samples() -> Value {
        serde_json::from_str(include_str!("../../../tests/fixtures/claudeHistory.json")).unwrap()
    }

    fn visible(row: &Value) -> bool {
        row["type"] == "assistant"
            || (row["type"] == "user"
                && row["message"]["content"]
                    .as_array()
                    .is_some_and(|blocks| blocks.iter().any(|b| b["type"] == "tool_result")))
    }

    fn replay(sample: &Value, previous: &[Value], replies: usize, tools: usize) {
        let history = sample["history"].as_array().unwrap();
        assert!(history.starts_with(previous), "resume must preserve the saved prefix");
        let mut expected = history[previous.len()..].iter().filter(|row| visible(row));
        let mut stream = Stream::default();
        let mut text = BTreeMap::<String, String>::new();
        let mut pending = BTreeMap::new();
        let mut items = BTreeSet::new();
        let mut messages = BTreeSet::new();
        let (mut started, mut finished) = (Vec::new(), Vec::new());
        let (mut results, mut answers) = (0, 0);
        for record in sample["stream"].as_array().unwrap().iter().filter(|r| r["direction"] == "out") {
            let frame = &record["frame"];
            let rows = stream.ingest(frame).unwrap();
            if frame["type"] == "stream_event" {
                for notice in rows {
                    match notice {
                        Notice::MessageStarted { item_id, role: Role::Assistant } => {
                            assert!(items.insert(item_id.clone()));
                            assert!(text.insert(item_id, String::new()).is_none());
                        }
                        Notice::MessageDelta { item_id, text: chunk } => {
                            text.get_mut(&item_id).expect("delta without a start").push_str(&chunk);
                        }
                        _ => panic!("an unconfirmed block produced a final row"),
                    }
                }
                continue;
            }
            if frame["type"] == "result" {
                assert!(rows.is_empty(), "the result must not repeat an assistant message");
                assert!(text.is_empty() && pending.is_empty());
                results += 1;
                stream = Stream::default();
                items.clear();
                continue;
            }
            if !visible(frame) {
                assert!(rows.is_empty(), "a system, synthetic or control frame produced a row");
                continue;
            }

            // These captures have exactly one confirmed block per history record.
            // A message id can cover many records, so also match the record UUID.
            let saved = expected.next().expect("extra output or replayed history");
            assert_eq!(frame["uuid"], saved["uuid"]);
            assert_eq!(frame["type"], saved["type"]);
            assert_eq!(frame["message"]["id"], saved["message"]["id"]);
            assert_eq!(frame["message"]["content"], saved["message"]["content"]);
            let [block] = saved["message"]["content"].as_array().unwrap().as_slice() else {
                panic!("expected one block")
            };
            let [notice] = rows.as_slice() else { panic!("expected one notice per confirmed block") };
            match (block["type"].as_str().unwrap(), notice) {
                ("text", Notice::MessageCompleted { item_id, role: Role::Assistant, text: body, cleared: false }) => {
                    assert_eq!(Some(body.as_str()), block["text"].as_str());
                    assert_eq!(
                        text.remove(item_id).as_ref(),
                        Some(body),
                        "the streamed text must match the saved body"
                    );
                    answers += 1;
                }
                ("tool_use", Notice::ToolStarted { item_id, tool }) => {
                    let id = block["id"].as_str().unwrap();
                    let name = match block["name"].as_str().unwrap() {
                        "Read" => format!("Read {}", block["input"]["file_path"].as_str().unwrap()),
                        other => other.to_owned(),
                    };
                    assert_eq!(tool.name, name);
                    assert_eq!(tool.status.as_deref(), Some("in_progress"));
                    assert!(items.insert(item_id.clone()));
                    assert!(pending.insert(id, (item_id.clone(), name)).is_none());
                    messages.insert(saved["message"]["id"].as_str().unwrap());
                    started.push(id);
                }
                ("tool_result", Notice::ToolCompleted { item_id, tool }) => {
                    let id = block["tool_use_id"].as_str().unwrap();
                    let (item, name) = pending.remove(id).expect("unknown or repeated tool result");
                    assert_eq!(item_id, &item);
                    assert_eq!(tool.name, name);
                    assert_eq!(tool.output.as_deref(), block["content"].as_str());
                    assert_eq!(
                        tool.status.as_deref(),
                        Some(if block["is_error"] == true { "failed" } else { "completed" })
                    );
                    finished.push(id);
                }
                _ => panic!("notice does not match the saved block"),
            }
        }
        assert!(expected.next().is_none(), "missing saved output");
        assert_eq!((results, answers, started.len(), finished.len()), (replies, replies, tools, tools));
        if tools == 30 {
            assert_eq!(messages.len(), 1, "all thirty calls share a message id");
            assert_ne!(started, finished, "results are in completion order");
        }
    }

    #[test]
    fn one_and_forty_replies_and_thirty_interleaved_tool_results_match_history_across_resume() {
        let data = samples();
        for (name, replies, tools) in [("one", 1, 1), ("forty", 40, 1), ("tools30", 1, 30)] {
            let initial = &data[name]["initial"];
            replay(initial, &[], replies, tools);
            replay(&data[name]["resumed"], initial["history"].as_array().unwrap(), 1, 0);
        }
    }

    #[test]
    fn two_identical_inputs_queued_before_the_first_result_have_two_distinct_saved_replies() {
        let data = samples();
        let sample = &data["extra"]["initial"];
        let records = sample["stream"].as_array().unwrap();
        let mut queued = records
            .iter()
            .take_while(|r| r["frame"]["type"] != "result")
            .filter(|r| r["direction"] == "in" && r["frame"]["type"] == "user")
            .map(|r| &r["frame"]);
        let (first, extra) = (queued.next().unwrap(), queued.next().unwrap());
        assert!(queued.next().is_none());
        assert_eq!(first["message"]["content"], extra["message"]["content"]);
        assert_ne!(first["uuid"], extra["uuid"]);
        let consumed: Vec<_> = records
            .iter()
            .filter(|r| r["frame"]["type"] == "result")
            .map(|r| {
                let ids = r["frame"]["user_message_uuids"].as_array().unwrap();
                assert_eq!(ids.len(), 1);
                &ids[0]
            })
            .collect();
        assert_eq!(consumed, [&first["uuid"], &extra["uuid"]]);
        replay(sample, &[], 2, 0);
    }

    #[test]
    fn compact_summaries_and_automatic_input_never_become_speech_or_duplicate_a_plan() {
        let data = samples();
        let compact = &data["compact"]["initial"];
        replay(compact, &[], 3, 0);
        replay(&data["plan"]["initial"], &[], 2, 2);
        let mut stream = Stream::default();
        let automatic = data["exclusions"]["automatic"].as_array().unwrap();
        assert_eq!(automatic.len(), 3);
        for row in automatic {
            assert!(stream.ingest(row).unwrap().is_empty());
        }
        let summary =
            compact["history"].as_array().unwrap().iter().find(|row| row["isCompactSummary"] == true).unwrap();
        let synthetic = compact["stream"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| &r["frame"])
            .find(|row| row["isSynthetic"] == true)
            .unwrap();
        assert!(stream.ingest(summary).unwrap().is_empty());
        assert!(stream.ingest(synthetic).unwrap().is_empty());
        assert!(stream.ingest(&serde_json::json!({"type":"result","subtype":"success"})).unwrap().is_empty());
    }
}
