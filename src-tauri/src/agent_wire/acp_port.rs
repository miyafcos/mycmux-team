//! What mycmux sends to an ACP agent (Gemini's `agy acp --stdio`, Grok's `grok agent stdio`) and how it
//! sorts what comes back, by name (DESIGN-C3 §3.3 and §4.2; C3a step 2). Pure functions and two small
//! types that keep state (`TurnStream`, `Session`): no child, no input or output, no conversation. The
//! recorded exchanges in `tests/fixtures/agent-wire/acp-*.jsonl` are what they are tried against.
//!
//! The wire projections here use method and field names of the Agent Client Protocol's schema
//! (github.com/agentclientprotocol/agent-client-protocol; Copyright 2025 Zed Industries, Inc. and
//! contributors; Apache-2.0). No schema file or type definition is copied.

use super::codex_schema::displayable_edits;
use super::protocol::{
    Answer, CommandSource, Configuration, FileEdit, ModelChoice, ModelSettings, Notice, PlanStep, Prompt,
    Question, QuestionOption, Role, SlashCommand, TokenBreakdown, TokenUsage, Tool,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};

#[path = "acp_port/approval.rs"]
mod approval;
pub(super) use approval::Announced;

/// The ACP version these shapes were checked with; a reply with another `protocolVersion` is shown as an
/// unverified version (DESIGN-C3 §3.3, R2-025).
pub(super) const PROTOCOL_VERSION: u64 = 1;

/// The `agy` version the Gemini port was checked with (C3a first checks; step 0 saw 1.5.13).
pub(super) const VERIFIED_GEMINI: &str = "1.5.24";

/// The `grok` version (`grok --version`, C3a first checks). The account was signed out, so nothing past
/// `session/new` was seen with it.
pub(super) const VERIFIED_GROK: &str = "1.0.100";

/// A request: its method and its params. The transport adds `"jsonrpc":"2.0"` and the id.
pub(super) type Call = (&'static str, Value);

/// The requests whose reply is still taken after their caller stopped waiting: the conversation they
/// open or load may have been opened (`port.rs` joins them to Codex's list in step 3).
pub(super) const RETAINED_AFTER_TIMEOUT: [&str; 2] = ["session/new", "session/load"];

/// The most text one open block (one message or one thought) collects, in bytes. Text past it is not
/// kept or passed on; the block ends with `CUT_MARK` once.
pub(super) const MAX_TEXT: usize = 1 << 20;

/// What a block that hit `MAX_TEXT` ends with.
const CUT_MARK: &str = "\n…(長いため、ここから先は表示を省きました)";

/// What a tool's output that is longer than `MAX_OUTPUT` starts with (its tail is kept).
const TAIL_MARK: &str = "…(長いため、前の部分を省きました)\n";

/// The most bytes of one tool's output one notice carries.
const MAX_OUTPUT: usize = 256 * 1024;

/// An item or conversation id longer than this, or empty, is not taken (as for Codex).
const MAX_ID: usize = 128;

/// The most tools one turn remembers (so a later update can use the name and command its start gave).
const MAX_TOOLS: usize = 1024;

/// The most steps one plan notice carries.
const MAX_PLAN: usize = 100;

/// The most bytes the diffs of one work row carry together, so the journal can still keep the row.
const MAX_ROW_DIFF: usize = 64 * 1024;

/// What a diff past `MAX_ROW_DIFF` is replaced with (the row keeps its path).
const OMITTED_DIFF: &str = "…(長いため、変更内容の表示を省きました)";

/// A command longer than this is not approved (it could not be shown whole).
const MAX_COMMAND: usize = 16 * 1024;

/// An approval for more file edits than this is not accepted (they could not be read through).
const MAX_EDITS: usize = 64;

/// The most questions (and choices to one question) a question card holds.
const MAX_QUESTIONS: usize = 16;
const MAX_CHOICES: usize = 32;

const MAX_COMMANDS: usize = 1000;

const ALLOW_ONCE: &str = "allow_once";
const REJECT_ONCE: &str = "reject_once";
const ALLOW_ALWAYS: &str = "allow_always";
const REJECT_ALWAYS: &str = "reject_always";

/// A Gemini question comes as a permission request whose tool call id starts like this.
const QUESTION_PREFIX: &str = "interaction_";
const QUESTION_TOOL: &str = "ask_user_question";
const DEFAULT_QUESTION: &str = "Choose an option.";

/// Grok's background command wakes use prompt ids that start like this; they are not a turn's end.
const TASK_COMPLETED_PREFIX: &str = "task-completed-";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Agent {
    Gemini,
    Grok,
}

/// The agent's version in the handshake's reply (`result`): Gemini's `agentInfo.version`; Grok's is
/// there too when it gives one, and otherwise `_meta.agentVersion` (what 1.0.77 gave).
pub(super) fn version(agent: Agent, initialize_reply: &Value) -> Option<String> {
    let named = text(&initialize_reply["agentInfo"]["version"]);
    match agent {
        Agent::Gemini => named,
        Agent::Grok => named.or_else(|| text(&initialize_reply["_meta"]["agentVersion"])),
    }
}

pub(super) fn verified_version(agent: Agent, version: Option<&str>) -> bool {
    version == Some(match agent {
        Agent::Gemini => VERIFIED_GEMINI,
        Agent::Grok => VERIFIED_GROK,
    })
}

/// Whether the handshake's reply speaks the ACP version these shapes were checked with.
pub(super) fn protocol_matches(initialize_reply: &Value) -> bool {
    initialize_reply["protocolVersion"].as_u64() == Some(PROTOCOL_VERSION)
}

/// The handshake. mycmux gives the agent no file or terminal of its own (all false).
pub(super) fn initialize(agent: Agent, mycmux_version: &str) -> Call {
    let mut params = json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientInfo": {"name": "mycmux", "title": "mycmux", "version": mycmux_version},
        "clientCapabilities": {"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false},
    });
    if agent == Agent::Grok {
        params["_meta"] = json!({"clientType": "extension"});
    }
    ("initialize", params)
}

pub(super) fn new_session(cwd: &str) -> Call {
    ("session/new", json!({"cwd": cwd, "mcpServers": []}))
}

/// `session/load`: the agent replays the session as `session/update`s, then answers (5h).
pub(super) fn load_session(session_id: &str, cwd: &str) -> Call {
    ("session/load", json!({"sessionId": session_id, "cwd": cwd, "mcpServers": []}))
}

pub(super) fn prompt(session_id: &str, text: &str) -> Call {
    ("session/prompt", json!({"sessionId": session_id, "prompt": [{"type": "text", "text": text}]}))
}

// Changing a model or a setting of a running session is C3b (the screen's model controls).
#[allow(dead_code)]
pub(super) fn set_config_option(session_id: &str, config_id: &str, value: &str) -> Call {
    ("session/set_config_option", json!({"sessionId": session_id, "configId": config_id, "value": value}))
}

/// `session/close` (a call, not a notification): the agent forgets the session. Only an agent that said so in its
/// handshake is sent it (D16).
pub(super) fn close_session(session_id: &str) -> Call {
    ("session/close", json!({"sessionId": session_id}))
}

/// A notification (it has no reply): stops the turn the conversation is in.
pub(super) fn cancel(session_id: &str) -> Value {
    json!({"method": "session/cancel", "params": {"sessionId": session_id}})
}

// ---- approvals and questions ------------------------------------------------------------------

/// What an answer to a `session/request_permission` may pick.
#[derive(Clone, Debug)]
pub(super) enum Choices {
    /// An approval: only `allow_once` and `reject_once` are ever picked, never an "always".
    Approval { allow_once: Option<String>, reject_once: Option<String> },
    /// A Gemini question: each choice's shown name and its option id.
    Choose { options: Vec<(String, String)> },
}

/// A `session/request_permission` the conversation can show.
#[derive(Clone, Debug)]
pub(super) struct PermissionRequest {
    // Kept with the request for the checks of the back half (5g: an answer for a session that is gone).
    #[allow(dead_code)]
    pub(super) session_id: String,
    /// The tool call's id (`toolCall.toolCallId`).
    pub(super) item_id: String,
    pub(super) prompt: Prompt,
    pub(super) choices: Choices,
    /// The tool call as it was asked about, to tell whether a later update changed it.
    call: Value,
}

struct Opt {
    id: String,
    name: Option<String>,
    kind: String,
}

fn opts(options: &Value) -> Vec<Opt> {
    options.as_array().into_iter().flatten().map(|option| Opt {
        id: option["optionId"].as_str().unwrap_or_default().to_owned(),
        name: text(&option["name"]),
        kind: option["kind"].as_str().unwrap_or_default().to_owned(),
    }).collect()
}

/// The first option of this kind that can be answered with: it has an id, and no option of another kind
/// shares that id (a shared id could be read by the agent as the other kind).
fn usable(options: &[Opt], kind: &str) -> Option<String> {
    options.iter()
        .find(|option| option.kind == kind && !option.id.trim().is_empty()
            && options.iter().all(|other| other.id != option.id || other.kind == kind))
        .map(|option| option.id.clone())
}

pub(super) fn selected(option_id: &str) -> Value {
    json!({"outcome": {"outcome": "selected", "optionId": option_id}})
}

pub(super) fn cancelled() -> Value {
    json!({"outcome": {"outcome": "cancelled"}})
}

/// A permission request's card, or `None` when it cannot be shown (the caller then answers `cancelled()`).
pub(super) fn permission(agent: Agent, params: &Value) -> Option<PermissionRequest> {
    let session_id = id(&params["sessionId"])?;
    let call = &params["toolCall"];
    let item_id = id(&call["toolCallId"])?;
    let options = opts(&params["options"]);
    if agent == Agent::Gemini && item_id.starts_with(QUESTION_PREFIX) && !approval::operates(call) {
        if let Some((prompt, choices)) = gemini_question(&item_id, call, &options) {
            return Some(PermissionRequest { session_id, item_id, prompt, choices, call: call.clone() });
        }
    }
    let allow_once = usable(&options, ALLOW_ONCE);
    let reject_once = usable(&options, REJECT_ONCE);
    let prompt = match call["kind"].as_str() {
        Some("edit") => {
            let (changes, whole) = edits(call);
            Prompt::FileApproval {
                can_accept: allow_once.is_some() && whole && displayable_edits(&changes),
                changes, reason: None, grant_root: None, request_valid: false, patch_emitted_at_ms: None,
            }
        }
        kind => {
            let command = if kind == Some("execute") {
                first_text(&[&call["rawInput"]["CommandLine"], &call["rawInput"]["command"], &call["title"]])
            } else {
                first_text(&[&call["title"]])
            };
            Prompt::CommandApproval {
                can_accept: allow_once.is_some() && command.as_ref().is_some_and(|command| command.len() <= MAX_COMMAND),
                command, cwd: None, reason: None, network_context: None, additional_permissions: None, approval_details: None,
            }
        }
    };
    let choices = Choices::Approval { allow_once, reject_once };
    Some(PermissionRequest { session_id, item_id, prompt, choices, call: call.clone() })
}

/// An approval can be accepted only when the request is read whole, whatever the version; otherwise the
/// card says why. `announced` is what was said of the call before it asked.
pub(super) fn hold_unread(agent: Agent, params: &Value, announced: Option<&Value>, request: &mut PermissionRequest) {
    // What was announced as an operation is not a question, whatever the request says.
    if let Prompt::Question { questions } = &mut request.prompt {
        let mut unread = announced.is_some_and(approval::operates);
        if let Some(question) = questions.first_mut().filter(|question| !unread && question.reason.is_none()) {
            question.reason = announced.and_then(approval::question_body);
            unread = question.reason.is_none() && announced.is_some_and(|call| call["name"] == QUESTION_TOOL);
        }
        // The notice kind is chosen before the card reaches Interactions.
        if !super::interactions::fits(&request.prompt) {
            decline_only(request, approval::LONG);
        } else if unread {
            decline_only(request, approval::MOVED);
        }
        return;
    }
    let (Prompt::CommandApproval { can_accept, reason, .. } | Prompt::FileApproval { can_accept, reason, .. }) =
        &mut request.prompt else { return; };
    match approval::check(agent, params, announced) {
        // What the card's own limits refused is left: more than it can show.
        Ok(lines) if *can_accept => *reason = (!lines.is_empty()).then(|| lines.join("\n")),
        Ok(_) => *reason = Some(approval::LONG.to_owned()),
        Err(why) => {
            *can_accept = false;
            *reason = Some(why.to_owned());
        }
    }
}

/// A reply could authorize an unseen operation. Remove the choices from the answer as well as the card.
fn decline_only(request: &mut PermissionRequest, reason: &str) {
    request.choices = Choices::Approval { allow_once: None, reject_once: None };
    request.prompt = Prompt::CommandApproval {
        command: first_text(&[&request.call["title"]]), cwd: None, reason: Some(reason.to_owned()),
        network_context: None, additional_permissions: None, approval_details: None, can_accept: false,
    };
}

/// An approval whose card is too large to be sent to the screen: nothing of the command or the change is
/// kept, so the card can still be shown and the request declined.
pub(super) fn hold_oversized(request: &mut PermissionRequest) {
    match &mut request.prompt {
        Prompt::CommandApproval { command, can_accept, reason, .. } => {
            *command = None;
            *can_accept = false;
            *reason = Some(approval::LONG.to_owned());
        }
        Prompt::FileApproval { changes, can_accept, reason, .. } => {
            changes.clear();
            *can_accept = false;
            *reason = Some(approval::LONG.to_owned());
        }
        Prompt::Question { .. } => {}
    }
}

/// An update of the call a card asks about, after it asked: when it changed what would run, the card is
/// left to be declined. True when the card was taken back from being accepted.
pub(super) fn withdraw_if_moved(request: &mut PermissionRequest, update: &Value) -> bool {
    if update["toolCallId"].as_str() != Some(request.item_id.as_str()) {
        return false;
    }
    if matches!(request.prompt, Prompt::Question { .. }) && approval::operates(update) {
        decline_only(request, approval::MOVED);
        return true;
    }
    if !approval::moved(&request.call, update, true) {
        return false;
    }
    match &mut request.prompt {
        Prompt::CommandApproval { can_accept, reason, .. } | Prompt::FileApproval { can_accept, reason, .. }
            if *can_accept =>
        {
            *can_accept = false;
            *reason = Some(approval::MOVED.to_owned());
            true
        }
        _ => false,
    }
}

/// A Gemini question: one question, one choice among the options, no free text. Not a question (so an
/// approval) when an option id is empty or repeats, or when only "always" options are left.
fn gemini_question(item_id: &str, call: &Value, options: &[Opt]) -> Option<(Prompt, Choices)> {
    let mut seen = BTreeSet::new();
    if options.is_empty() || options.iter().any(|option| option.id.trim().is_empty() || !seen.insert(option.id.as_str())) {
        return None;
    }
    let options: Vec<(String, String)> = options.iter()
        .filter(|option| option.kind != ALLOW_ALWAYS && option.kind != REJECT_ALWAYS)
        .map(|option| (bounded(option.name.as_deref().unwrap_or(&option.id), 200), option.id.clone()))
        .collect();
    if options.is_empty() {
        return None;
    }
    let reason = approval::question_body(call);
    if call["name"] == QUESTION_TOOL && reason.is_none() {
        return None;
    }
    let question = text(&call["title"]).map_or_else(|| DEFAULT_QUESTION.to_owned(), |title| bounded(&title, 2000));
    let prompt = Prompt::Question { questions: vec![Question {
        id: item_id.to_owned(), header: "Question".to_owned(), question, is_other: false, is_secret: false, multi_select: None,
        reason,
        options: Some(options.iter().map(|(name, _)| QuestionOption { label: name.clone(), description: name.clone() }).collect()),
    }] };
    Some((prompt, Choices::Choose { options }))
}

/// The `diff` entries of a tool call's content as file edits, and whether every one of them was read
/// (an approval for edits that are not all shown is not accepted).
fn edits(call: &Value) -> (Vec<FileEdit>, bool) {
    let diffs: Vec<&Value> = call["content"].as_array().into_iter().flatten().filter(|entry| entry["type"] == "diff").collect();
    let changes: Vec<FileEdit> = diffs.iter().filter_map(|entry| {
        let new = entry["newText"].as_str()?;
        let old = entry["oldText"].as_str();
        Some(FileEdit {
            path: entry["path"].as_str()?.to_owned(),
            kind: if old.is_some() { json!({"type": "update"}) } else { json!({"type": "add"}) },
            diff: simple_diff(old, new),
        })
    }).collect();
    let whole = changes.len() == diffs.len() && changes.len() <= MAX_EDITS;
    (changes, whole)
}

/// The old text's lines with `-` and the new text's lines with `+`, old first (no context lines).
fn simple_diff(old: Option<&str>, new: &str) -> String {
    old.into_iter().flat_map(|old| old.lines()).map(|line| format!("-{line}"))
        .chain(new.lines().map(|line| format!("+{line}")))
        .collect::<Vec<_>>().join("\n")
}

/// The result of a `session/request_permission`, or `None` when this answer cannot be given (the card
/// should not offer it). Only `allow_once` and `reject_once` option ids are ever used, and an
/// approval that was not shown whole (`can_accept: false`) cannot be accepted.
pub(super) fn answer(request: &PermissionRequest, answer: &Answer) -> Option<Value> {
    match (&request.choices, answer) {
        (Choices::Approval { allow_once: Some(option), .. }, Answer::Accept) if accepts(&request.prompt) => Some(selected(option)),
        (Choices::Approval { reject_once, .. }, Answer::Decline) => Some(reject_once.as_deref().map_or_else(cancelled, selected)),
        (Choices::Choose { .. }, Answer::Decline) => Some(cancelled()),
        (Choices::Choose { options }, Answer::Respond { answers }) => {
            if answers.len() != 1 {
                return None;
            }
            let (key, names) = answers.iter().next()?;
            let [name] = &names[..] else { return None };
            if *key != request.item_id {
                return None;
            }
            let mut named = options.iter().filter(|(shown, _)| shown == name);
            match (named.next(), named.next()) {
                (Some((_, option)), None) => Some(selected(option)),
                _ => None,
            }
        }
        _ => None,
    }
}

fn accepts(prompt: &Prompt) -> bool {
    matches!(prompt, Prompt::CommandApproval { can_accept: true, .. } | Prompt::FileApproval { can_accept: true, .. })
}

/// One of Grok's questions to the user.
#[derive(Clone, Debug)]
struct Asked {
    id: String,
    text: String,
    labels: Vec<String>,
    multiple: bool,
}

/// Grok's `x.ai/ask_user_question`: its card and what an answer may say.
#[derive(Clone, Debug)]
pub(super) struct AskRequest {
    // As for `PermissionRequest::session_id`.
    #[allow(dead_code)]
    pub(super) session_id: String,
    pub(super) item_id: String,
    pub(super) prompt: Prompt,
    asked: Vec<Asked>,
}

pub(super) fn is_ask_user_question(method: &str) -> bool {
    matches!(method, "x.ai/ask_user_question" | "_x.ai/ask_user_question")
}

/// The question card of a Grok `x.ai/ask_user_question` (or `_x.ai/…`) request, whose params may be
/// wrapped as `{"method": …, "params": {…}}`.
pub(super) fn ask_user_question(method: &str, params: &Value) -> Option<AskRequest> {
    let wrapped = params["method"].as_str().filter(|inner| is_ask_user_question(inner)).map(|_| &params["params"]);
    let params = match wrapped {
        Some(inner) => inner,
        None if is_ask_user_question(method) => params,
        None => return None,
    };
    let list = params["questions"].as_array().filter(|list| !list.is_empty() && list.len() <= MAX_QUESTIONS)?;
    let mut asked = Vec::new();
    for entry in list {
        let question = text(&entry["question"])?;
        let mut labels = Vec::new();
        let mut shown = Vec::new();
        for option in entry["options"].as_array().into_iter().flatten() {
            let label = text(&option["label"])?;
            shown.push(QuestionOption { description: text(&option["description"]).unwrap_or_else(|| label.clone()), label: label.clone() });
            labels.push(label);
        }
        if shown.len() > MAX_CHOICES {
            return None;
        }
        if shown.is_empty() {
            shown.push(QuestionOption { label: "OK".to_owned(), description: "OK".to_owned() });
            labels.push("OK".to_owned());
        }
        asked.push((Asked {
            id: text(&entry["id"]).unwrap_or_else(|| question.clone()), text: question.clone(), labels,
            multiple: entry["multiSelect"] == true,
        }, shown));
    }
    let ids: BTreeSet<&str> = asked.iter().map(|(asked, _)| asked.id.as_str()).collect();
    let texts: BTreeSet<&str> = asked.iter().map(|(asked, _)| asked.text.as_str()).collect();
    if ids.len() != asked.len() || texts.len() != asked.len() {
        return None;
    }
    let questions = asked.iter().map(|(asked, shown)| Question {
        id: asked.id.clone(), header: "Question".to_owned(), question: asked.text.clone(), is_other: false, is_secret: false, multi_select: None, reason: None,
        options: Some(shown.clone()),
    }).collect();
    Some(AskRequest {
        session_id: id(&params["sessionId"])?, item_id: id(&params["toolCallId"])?,
        prompt: Prompt::Question { questions }, asked: asked.into_iter().map(|(asked, _)| asked).collect(),
    })
}

/// The result of a Grok question: the chosen labels by question text, or `None` when the answer names
/// something that was not asked or a label that was not offered. A question may be left unanswered.
pub(super) fn ask_answer(request: &AskRequest, answer: &Answer) -> Option<Value> {
    match answer {
        Answer::Decline => Some(json!({"outcome": "cancelled"})),
        Answer::Respond { answers } if !answers.is_empty() => {
            let mut chosen = Map::new();
            for (key, labels) in answers {
                let asked = request.asked.iter().find(|asked| asked.id == *key)?;
                let distinct: BTreeSet<&String> = labels.iter().collect();
                if labels.is_empty() || distinct.len() != labels.len() || (labels.len() > 1 && !asked.multiple)
                    || labels.iter().any(|label| !asked.labels.contains(label))
                {
                    return None;
                }
                chosen.insert(asked.text.clone(), json!(labels));
            }
            Some(json!({"outcome": "accepted", "answers": chosen}))
        }
        _ => None,
    }
}

// ---- a turn -----------------------------------------------------------------------------------

/// How a `stopReason` ends a turn: `end_turn` completes it, `cancelled` interrupts it, and anything else
/// (`max_tokens`, `max_turn_requests`, `refusal`, none) fails it.
pub(super) fn stop_status(stop_reason: Option<&str>) -> &'static str {
    match stop_reason {
        Some("end_turn") => "completed",
        Some("cancelled") => "interrupted",
        _ => "failed",
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Block {
    Message(Role),
    Thought,
}

#[derive(Debug)]
struct Open {
    id: String,
    block: Block,
    text: String,
    cut: bool,
}

impl Open {
    /// What of this chunk the block takes (and keeps): all of it up to `MAX_TEXT`, then the cut mark once.
    fn take(&mut self, chunk: &str) -> String {
        if self.cut {
            return String::new();
        }
        let room = MAX_TEXT.saturating_sub(self.text.len());
        let piece = if chunk.len() <= room {
            chunk.to_owned()
        } else {
            let mut end = room;
            while !chunk.is_char_boundary(end) {
                end -= 1;
            }
            self.cut = true;
            format!("{}{CUT_MARK}", &chunk[..end])
        };
        self.text.push_str(&piece);
        piece
    }
}

#[derive(Clone, Debug)]
struct Known {
    name: String,
    command: Option<String>,
    execute: bool,
    /// The diffs last told: a later update that only changes the state does not repeat them.
    changes: Vec<FileEdit>,
}

/// One turn's `session/update`s, as notices. ACP has no id for a message, so the turn numbers them
/// (`acp-1`, `acp-2`, …); a tool keeps the id the agent gave it. Feed it every update of the turn in
/// order, then `finish` it with the reply of `session/prompt`. `Session` takes the same updates for
/// what outlives the turn. A replay (`session/load`) is read the same way, without `finish`.
#[derive(Debug, Default)]
pub(super) struct TurnStream {
    counter: u64,
    open: Option<Open>,
    tools: BTreeMap<String, Known>,
    used: Option<u64>,
    size: Option<u64>,
}

impl TurnStream {
    pub(super) fn new() -> Self {
        Self::default()
    }

    fn fresh(&mut self) -> String {
        self.counter += 1;
        format!("acp-{}", self.counter)
    }

    /// The open block ends, as its completed notice. Everything that is not text calls this before its own
    /// notice, so held text always comes out first; the caller calls it before it shows an approval.
    pub(super) fn flush(&mut self) -> Vec<Notice> {
        let mut out = Vec::new();
        self.close(&mut out);
        out
    }

    fn close(&mut self, out: &mut Vec<Notice>) {
        let Some(open) = self.open.take() else { return };
        out.push(match open.block {
            Block::Message(role) => Notice::MessageCompleted { item_id: open.id, role, text: open.text, cleared: false },
            Block::Thought => Notice::Reasoning { item_id: open.id, text: open.text, summary: false, completed: true },
        });
    }

    pub(super) fn update(&mut self, update: &Value) -> Vec<Notice> {
        let mut out = Vec::new();
        match update["sessionUpdate"].as_str() {
            Some("agent_message_chunk") => self.chunk(Block::Message(Role::Assistant), update, &mut out),
            Some("user_message_chunk") => self.chunk(Block::Message(Role::User), update, &mut out),
            Some("agent_thought_chunk") => self.chunk(Block::Thought, update, &mut out),
            Some("tool_call") => self.tool_call(update, &mut out),
            Some("tool_call_update") => self.tool_update(update, &mut out),
            Some("plan") => self.plan(update, &mut out),
            Some("usage_update") => {
                self.used = number(&update["used"]).or(self.used);
                self.size = number(&update["size"]).or(self.size);
            }
            _ => {}
        }
        out
    }

    fn chunk(&mut self, block: Block, update: &Value, out: &mut Vec<Notice>) {
        let content = &update["content"];
        let Some(chunk) = content["text"].as_str().filter(|chunk| content["type"] == "text" && !chunk.is_empty()) else { return };
        if self.open.as_ref().map(|open| open.block) != Some(block) {
            self.close(out);
            let id = self.fresh();
            if let Block::Message(role) = block {
                out.push(Notice::MessageStarted { item_id: id.clone(), role });
            }
            self.open = Some(Open { id, block, text: String::new(), cut: false });
        }
        let open = self.open.as_mut().expect("opened above");
        let piece = open.take(chunk);
        if !piece.is_empty() {
            out.push(match open.block {
                Block::Message(_) => Notice::MessageDelta { item_id: open.id.clone(), text: piece },
                Block::Thought => Notice::Reasoning { item_id: open.id.clone(), text: piece, summary: false, completed: false },
            });
        }
    }

    fn tool_call(&mut self, update: &Value, out: &mut Vec<Notice>) {
        let Some(item_id) = id(&update["toolCallId"]) else { return };
        let (name, command, execute) = describe(update, None);
        let changes = row_changes(update);
        self.close(out);
        if self.tools.len() < MAX_TOOLS || self.tools.contains_key(&item_id) {
            self.tools.insert(item_id.clone(), Known {
                name: name.clone(), command: command.clone(), execute, changes: changes.clone(),
            });
        }
        let mut tool = work_row(name, command, execute, update, changes);
        out.push(Notice::ToolStarted { item_id: item_id.clone(), tool: tool.clone() });
        if finished(update) {
            tool.output = joined_text(&update["content"]).filter(|output| !output.is_empty()).map(tail);
            tool.exit_code = update["rawOutput"]["exit_code"].as_i64();
            out.push(Notice::ToolCompleted { item_id, tool });
        }
    }

    fn tool_update(&mut self, update: &Value, out: &mut Vec<Notice>) {
        let Some(item_id) = id(&update["toolCallId"]) else { return };
        let known = self.tools.get(&item_id).cloned();
        let (name, command, execute) = describe(update, known.as_ref());
        let output = joined_text(&update["content"]).filter(|output| !output.is_empty()).map(tail);
        let mut changes = row_changes(update);
        if changes.is_empty() {
            changes = known.map(|known| known.changes).unwrap_or_default();
        } else if let Some(known) = self.tools.get_mut(&item_id) {
            known.changes = changes.clone();
        }
        if finished(update) {
            self.close(out);
            let mut tool = work_row(name, command, execute, update, changes);
            tool.output = output;
            tool.exit_code = update["rawOutput"]["exit_code"].as_i64();
            out.push(Notice::ToolCompleted { item_id, tool });
        } else if let Some(output) = output {
            self.close(out);
            out.push(if execute {
                Notice::CommandOutput { item_id, text: output }
            } else {
                Notice::ToolProgress { item_id, message: output }
            });
        }
    }

    fn plan(&mut self, update: &Value, out: &mut Vec<Notice>) {
        let Some(entries) = update["entries"].as_array() else { return };
        let steps = entries.iter().take(MAX_PLAN).filter_map(|entry| Some(PlanStep {
            step: bounded(entry["content"].as_str()?, 2000),
            status: match entry["status"].as_str() {
                Some("in_progress") => "inProgress".to_owned(),
                Some(status) => bounded(status, 60),
                None => "pending".to_owned(),
            },
        })).collect();
        self.close(out);
        out.push(Notice::Plan { item_id: None, text: None, steps, completed: false });
    }

    /// The turn's end, from the reply of `session/prompt`: the open block ends, then the token usage
    /// (when the reply has it) and `TurnCompleted`.
    pub(super) fn finish(&mut self, stop_reason: Option<&str>, usage: Option<&Value>) -> Vec<Notice> {
        let mut out = Vec::new();
        self.close(&mut out);
        if let Some(usage) = usage.and_then(|usage| self.token_usage(usage)) {
            out.push(Notice::TokenUsage { usage });
        }
        out.push(Notice::TurnCompleted { status: stop_status(stop_reason).to_owned() });
        out
    }

    /// `total` is the last `usage_update`'s `used` (the reply's `totalTokens` when none came); `last` is the
    /// reply's own breakdown; the window is the last `usage_update`'s `size`.
    fn token_usage(&self, usage: &Value) -> Option<TokenUsage> {
        if !usage.is_object() {
            return None;
        }
        let (input, output) = (number(&usage["inputTokens"]), number(&usage["outputTokens"]));
        let reported = number(&usage["totalTokens"]);
        let last_total = reported.or_else(|| match (input, output) {
            (None, None) => None,
            (input, output) => Some(input.unwrap_or(0).saturating_add(output.unwrap_or(0))),
        });
        Some(TokenUsage {
            total: breakdown(self.used.or(reported)?),
            last: last_total.map(|total_tokens| TokenBreakdown {
                total_tokens, input_tokens: input, cached_input_tokens: number(&usage["cachedReadTokens"]),
                output_tokens: output, reasoning_output_tokens: number(&usage["thoughtTokens"]),
            }),
            model_context_window: self.size,
        })
    }
}

fn breakdown(total_tokens: u64) -> TokenBreakdown {
    TokenBreakdown { total_tokens, input_tokens: None, cached_input_tokens: None, output_tokens: None, reasoning_output_tokens: None }
}

fn finished(update: &Value) -> bool {
    matches!(update["status"].as_str(), Some("completed" | "failed"))
}

/// A tool's name (its title, then its name, then its kind), its command (`rawInput.CommandLine`,
/// `rawInput.command`, then the title) and whether it is a command, from an update and what the tool's
/// start said.
fn describe(update: &Value, known: Option<&Known>) -> (String, Option<String>, bool) {
    let name = first_text(&[&update["title"], &update["name"]])
        .or_else(|| known.map(|known| known.name.clone()))
        .or_else(|| text(&update["kind"]))
        .unwrap_or_else(|| "tool".to_owned());
    let command = first_text(&[&update["rawInput"]["CommandLine"], &update["rawInput"]["command"], &update["title"]])
        .or_else(|| known.and_then(|known| known.command.clone()));
    (bounded(&name, 256), command.map(|command| bounded(&command, 4096)), update["kind"] == "execute" || known.is_some_and(|known| known.execute))
}

/// The diffs of a tool's content for its work row, within the limits.
fn row_changes(update: &Value) -> Vec<FileEdit> {
    let (mut changes, _) = edits(update);
    changes.truncate(MAX_EDITS);
    let mut room = MAX_ROW_DIFF;
    for change in &mut changes {
        change.path = bounded(&change.path, 1024);
        match room.checked_sub(change.diff.len()) {
            Some(left) => room = left,
            None => change.diff = OMITTED_DIFF.to_owned(),
        }
    }
    changes
}

/// The work row of a tool, under the names the screen heads Codex's rows with: an edit that shows what
/// it wrote, then a command. Anything else keeps its title.
fn work_row(name: String, command: Option<String>, execute: bool, update: &Value, changes: Vec<FileEdit>) -> Tool {
    let mut tool = Tool {
        name, status: text(&update["status"]).map(|status| bounded(&status, 240)), command,
        command_label: None, cwd: None, output: None, exit_code: None, changes,
    };
    if !tool.changes.is_empty() {
        tool.name = "fileChange".into();
    } else if execute && tool.command.is_some() {
        let title = std::mem::replace(&mut tool.name, "commandExecution".into());
        tool.command_label = (tool.command.as_ref() != Some(&title)).then_some(title);
    }
    tool
}

/// The text of a tool's content: the `{"type":"content","content":{"type":"text","text":…}}` entries, joined.
fn joined_text(content: &Value) -> Option<String> {
    let parts: Vec<&str> = content.as_array().into_iter().flatten()
        .filter(|entry| entry["type"] == "content" && entry["content"]["type"] == "text")
        .filter_map(|entry| entry["content"]["text"].as_str()).collect();
    (!parts.is_empty()).then(|| parts.concat())
}

// ---- the conversation outside a turn --------------------------------------------------------

/// What the conversation keeps beyond a turn: the model, effort and mode the agent last said are in
/// effect (a notice carries the whole of them, so a partial change keeps the rest). Take every
/// `session/update` (alongside `TurnStream`) and the results of `session/new`, `session/load` and
/// `session/set_config_option`.
#[derive(Debug, Default)]
pub(super) struct Session {
    effective: ModelSettings,
}

impl Session {
    pub(super) fn update(&mut self, update: &Value) -> Vec<Notice> {
        match update["sessionUpdate"].as_str() {
            Some("available_commands_update") => commands(&update["availableCommands"]).into_iter().collect(),
            Some("config_option_update") => self.observe(&update["configOptions"], &Value::Null, &Value::Null),
            Some("current_mode_update") => self.settle(None, None, text(&update["currentModeId"])).into_iter().collect(),
            Some("usage_update") => number(&update["used"]).map(|used| Notice::TokenUsage { usage: TokenUsage {
                total: breakdown(used), last: None, model_context_window: number(&update["size"]),
            } }).into_iter().collect(),
            // `session_info_update` (the agent's title for the conversation) is not shown.
            _ => Vec::new(),
        }
    }

    /// The `result` of `session/new`, `session/load` or `session/set_config_option`.
    pub(super) fn reply(&mut self, result: &Value) -> Vec<Notice> {
        self.observe(&result["configOptions"], &result["models"], &result["modes"])
    }

    /// The models to offer and the settings in effect: from the config options when they list a model, and
    /// otherwise from the reply's `models` and `modes`.
    fn observe(&mut self, options: &Value, models: &Value, modes: &Value) -> Vec<Notice> {
        let mut out = Vec::new();
        let list = options.as_array().map(Vec::as_slice).unwrap_or_default();
        let option = |category: &str| list.iter().find(|option| option["category"] == category);
        let current = |category: &str| option(category).and_then(|option| text(&option["currentValue"]));
        let (efforts, effort) = option("thought_level").map_or_else(Default::default, |level| (
            level["options"].as_array().into_iter().flatten().filter_map(|entry| text(&entry["value"])).collect::<Vec<_>>(),
            text(&level["currentValue"]),
        ));
        let from_options: Vec<ModelChoice> = option("model").map(|model| model["options"].as_array().into_iter().flatten()
            .filter_map(|entry| Some(ModelChoice {
                id: text(&entry["value"])?, name: text(&entry["name"]), efforts: efforts.clone(), default_effort: effort.clone(),
            })).collect()).unwrap_or_default();
        let (choices, model) = if from_options.is_empty() { model_state(models) } else { (from_options, current("model")) };
        if !choices.is_empty() {
            out.push(Notice::ModelsAvailable { models: choices });
        }
        let mode = current("mode").or_else(|| text(&modes["currentModeId"]));
        out.extend(self.settle(model, effort, mode));
        out
    }

    fn settle(&mut self, model: Option<String>, effort: Option<String>, mode: Option<String>) -> Option<Notice> {
        let mut changed = false;
        for (slot, value) in [
            (&mut self.effective.model, model), (&mut self.effective.effort, effort), (&mut self.effective.mode, mode),
        ] {
            if let Some(value) = value.filter(|value| slot.as_deref() != Some(value.as_str())) {
                *slot = Some(value);
                changed = true;
            }
        }
        changed.then(|| Notice::ConfigurationChanged {
            configuration: Configuration { effective: self.effective.clone(), ..Configuration::default() },
        })
    }
}

/// A reply's `models` (`availableModels`, `currentModelId`), the form an agent without config options gives.
/// Efforts are Grok's `_meta.reasoningEfforts`, the default the one it marks.
fn model_state(models: &Value) -> (Vec<ModelChoice>, Option<String>) {
    let choices = models["availableModels"].as_array().into_iter().flatten().filter_map(|entry| {
        let efforts = entry["_meta"]["reasoningEfforts"].as_array().map(Vec::as_slice).unwrap_or_default();
        Some(ModelChoice {
            id: text(&entry["modelId"])?, name: text(&entry["name"]),
            efforts: efforts.iter().filter_map(|effort| text(&effort["value"])).collect(),
            default_effort: efforts.iter().find(|effort| effort["default"] == true).and_then(|effort| text(&effort["value"])),
        })
    }).collect();
    (choices, text(&models["currentModelId"]))
}

fn commands(list: &Value) -> Option<Notice> {
    let list = list.as_array()?;
    Some(Notice::SlashCommands { commands: list.iter().take(MAX_COMMANDS).filter_map(|entry| Some(SlashCommand {
        name: text(&entry["name"])?, description: text(&entry["description"]), source: CommandSource::Port,
    })).collect() })
}

// ---- Grok's own notices -----------------------------------------------------------------------

/// Grok's `_x.ai/session/setup`: where `session/new` (or `session/load`) is in its preparation.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct Setup {
    pub(super) method: String,
    pub(super) phase: String,
    pub(super) session_id: Option<String>,
}

pub(super) fn grok_setup(method: &str, params: &Value) -> Option<Setup> {
    if method != "_x.ai/session/setup" {
        return None;
    }
    Some(Setup { method: text(&params["method"])?, phase: text(&params["phase"])?, session_id: id(&params["sessionId"]) })
}

/// The end of a Grok turn, as its own notification says it.
#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct GrokTurnEnd {
    pub(super) session_id: String,
    pub(super) prompt_id: String,
    pub(super) stop_reason: Option<String>,
}

/// A `turn_completed` in `_x.ai/session/update` (or `x.ai/session_notification`, `_x.ai/session_notification`).
/// One without a prompt id, or whose id is a background command's wake (`task-completed-…`), is not a
/// turn's end.
pub(super) fn grok_turn_end(method: &str, params: &Value) -> Option<GrokTurnEnd> {
    if !matches!(method, "x.ai/session_notification" | "_x.ai/session_notification" | "_x.ai/session/update") {
        return None;
    }
    let update = &params["update"];
    if update["sessionUpdate"] != "turn_completed" {
        return None;
    }
    let prompt_id = text(&update["prompt_id"]).or_else(|| text(&update["promptId"]))?;
    if prompt_id.starts_with(TASK_COMPLETED_PREFIX) {
        return None;
    }
    Some(GrokTurnEnd {
        session_id: id(&params["sessionId"])?, prompt_id,
        stop_reason: text(&update["stop_reason"]).or_else(|| text(&update["stopReason"])),
    })
}

// ---- errors -----------------------------------------------------------------------------------

/// What an agent that is not signed in answers `session/new` with (code `-32000`, "Authentication required").
pub(super) const AUTH_REQUIRED_CODE: i64 = -32000;

/// Whether a JSON-RPC `error` is the agent saying it is not signed in (its words for the screen are `trialError`'s, step 6).
pub(super) fn auth_required(error: &Value) -> bool {
    error["code"].as_i64() == Some(AUTH_REQUIRED_CODE)
        && error["message"].as_str().is_some_and(|message| message.to_ascii_lowercase().contains("authentication required"))
}

/// Any other JSON-RPC `error`, as the conversation's error notice.
pub(super) fn error_notice(error: &Value) -> Notice {
    Notice::Error {
        message: bounded(error["message"].as_str().unwrap_or("ACP error"), 1000),
        code: error["code"].as_i64(),
        will_retry: false,
    }
}

// ---- small helpers ----------------------------------------------------------------------------

/// A non-empty id of at most `MAX_ID` bytes.
fn id(value: &Value) -> Option<String> {
    value.as_str().filter(|id| !id.is_empty() && id.len() <= MAX_ID).map(str::to_owned)
}

/// A string with something in it.
fn text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.trim().is_empty()).map(str::to_owned)
}

fn first_text(values: &[&Value]) -> Option<String> {
    values.iter().find_map(|value| text(value))
}

fn number(value: &Value) -> Option<u64> {
    value.as_u64()
}

/// At most `max` characters, the last of them `…` when something was cut.
fn bounded(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    text.chars().take(max.saturating_sub(1)).chain(std::iter::once('…')).collect()
}

/// At most `MAX_OUTPUT` bytes of a tool's output, the end of it when it is longer.
fn tail(text: String) -> String {
    if text.len() <= MAX_OUTPUT {
        return text;
    }
    let mut start = text.len() - MAX_OUTPUT;
    while !text.is_char_boundary(start) {
        start += 1;
    }
    format!("{TAIL_MARK}{}", &text[start..])
}

#[cfg(test)]
mod tests {
    use super::*;

    const GEMINI_REJECT: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-1.5.24-reject-once.jsonl");
    const GEMINI_TWO: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-1.5.24-two-sessions.jsonl");
    const GEMINI_ADDENDUM: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-stage0-addendum.jsonl");
    const GEMINI_BASIC: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-stage0-basic.jsonl");
    const GEMINI_BOOT_FAILED: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-stage0-boot-failed.jsonl");
    const GEMINI_PERMISSIONS: &str = include_str!("../../../tests/fixtures/agent-wire/acp-gemini-stage0-permissions.jsonl");
    const GROK_ADDENDUM: &str = include_str!("../../../tests/fixtures/agent-wire/acp-grok-stage0-addendum.jsonl");
    const GROK_BASIC: &str = include_str!("../../../tests/fixtures/agent-wire/acp-grok-stage0-basic.jsonl");

    const FILES: [(&str, &str, Agent); 8] = [
        ("gemini reject-once", GEMINI_REJECT, Agent::Gemini),
        ("gemini two-sessions", GEMINI_TWO, Agent::Gemini),
        ("gemini addendum", GEMINI_ADDENDUM, Agent::Gemini),
        ("gemini basic", GEMINI_BASIC, Agent::Gemini),
        ("gemini boot-failed", GEMINI_BOOT_FAILED, Agent::Gemini),
        ("gemini permissions", GEMINI_PERMISSIONS, Agent::Gemini),
        ("grok addendum", GROK_ADDENDUM, Agent::Grok),
        ("grok basic", GROK_BASIC, Agent::Grok),
    ];

    /// One line of a recorded exchange: whether mycmux sent it, the case it belongs to, the JSON-RPC message.
    struct Row {
        send: bool,
        case: String,
        message: Value,
    }

    /// The copies may be checked out with CRLF line ends: the `\r` is dropped before each line is read.
    fn rows(text: &str) -> Vec<Row> {
        text.lines().map(|line| line.trim_end_matches('\r')).filter(|line| !line.is_empty()).map(|line| {
            let row: Value = serde_json::from_str(line).expect("a recorded line is JSON");
            Row { send: row["direction"] == "send", case: row["case"].as_str().unwrap().to_owned(), message: row["message"].clone() }
        }).collect()
    }

    fn json_of(notices: &[Notice]) -> Vec<Value> {
        notices.iter().map(|notice| serde_json::to_value(notice).unwrap()).collect()
    }

    fn kinds(notices: &[Notice]) -> Vec<String> {
        json_of(notices).iter().map(|value| value["kind"].as_str().unwrap().to_owned()).collect()
    }

    /// One prompt of a recording, with the updates of its own conversation that came before its reply.
    struct Turn {
        updates: Vec<Value>,
        reply: Value,
    }

    fn turns(text: &str) -> Vec<Turn> {
        let rows = rows(text);
        let mut turns = Vec::new();
        for (at, row) in rows.iter().enumerate() {
            if !row.send || row.message["method"] != "session/prompt" {
                continue;
            }
            let id = &row.message["id"];
            let session = row.message["params"]["sessionId"].as_str().unwrap();
            let end = rows.iter().enumerate().skip(at + 1)
                .find(|(_, other)| !other.send && other.message["id"] == *id && other.message.get("result").is_some())
                .map(|(end, _)| end).expect("the prompt's reply is recorded");
            let updates = rows[at + 1..end].iter()
                .filter(|other| !other.send && other.message["method"] == "session/update" && other.message["params"]["sessionId"] == session)
                .map(|other| other.message["params"]["update"].clone()).collect();
            turns.push(Turn { updates, reply: rows[end].message["result"].clone() });
        }
        turns
    }

    fn run(turn: &Turn) -> Vec<Notice> {
        let mut stream = TurnStream::new();
        let mut out = Vec::new();
        for update in &turn.updates {
            out.extend(stream.update(update));
        }
        out.extend(stream.finish(turn.reply["stopReason"].as_str(), turn.reply.get("usage")));
        out
    }

    fn update_of(rows: &[Row], kind: &str) -> Value {
        rows.iter().find(|row| row.message["params"]["update"]["sessionUpdate"] == kind)
            .unwrap_or_else(|| panic!("no {kind} recorded")).message["params"]["update"].clone()
    }

    fn result_of(rows: &[Row], id: u64) -> Value {
        rows.iter().find(|row| !row.send && row.message["id"] == id && row.message.get("result").is_some())
            .unwrap_or_else(|| panic!("no reply {id} recorded")).message["result"].clone()
    }

    // ---- what is sent ----

    /// Each request the recordings hold has the method and the whole params of ours. Where the values are
    /// the recording's own (folder, conversation, text) they are given to ours and must come back as they
    /// were; the two that are mycmux's own (`clientInfo.title` and `.version`, which the probe called
    /// "mycmux seat probe" and "0.0.1") are taken from ours, so every name and every other value is compared.
    #[test]
    fn c3a_s2_the_requests_are_those_the_recordings_hold() {
        let mut seen = BTreeMap::<String, usize>::new();
        for (name, text, agent) in FILES {
            for row in rows(text).iter().filter(|row| row.send) {
                let message = &row.message;
                let Some(method) = message["method"].as_str() else { continue };
                let params = &message["params"];
                let session = params["sessionId"].as_str().unwrap_or_default();
                let cwd = params["cwd"].as_str().unwrap_or_default();
                let mut expected = params.clone();
                let ours = match method {
                    "initialize" => initialize(agent, "9.9.9"),
                    "session/new" => new_session(cwd),
                    "session/load" => load_session(session, cwd),
                    "session/prompt" => prompt(session, params["prompt"][0]["text"].as_str().unwrap()),
                    "session/set_config_option" => set_config_option(session, params["configId"].as_str().unwrap(), params["value"].as_str().unwrap()),
                    "session/cancel" => {
                        let notification = cancel(session);
                        assert_eq!(notification["method"], method, "{name}");
                        assert_eq!(notification["params"], *params, "{name}");
                        assert!(notification.get("id").is_none(), "{name}");
                        *seen.entry(method.to_owned()).or_default() += 1;
                        continue;
                    }
                    other => panic!("{name}: a request this test does not know: {other}"),
                };
                if method == "initialize" {
                    expected["clientInfo"]["title"] = ours.1["clientInfo"]["title"].clone();
                    expected["clientInfo"]["version"] = ours.1["clientInfo"]["version"].clone();
                    assert_eq!(ours.1["clientInfo"], json!({"name": "mycmux", "title": "mycmux", "version": "9.9.9"}), "{name}");
                }
                assert_eq!(ours.0, method, "{name}");
                assert_eq!(ours.1, expected, "{name} {method}");
                *seen.entry(method.to_owned()).or_default() += 1;
            }
        }
        for method in ["initialize", "session/new", "session/load", "session/prompt", "session/set_config_option", "session/cancel"] {
            assert!(seen.get(method).copied().unwrap_or(0) >= 1, "no recorded {method}");
        }
        // Only Grok says what kind of client it talks to.
        assert_eq!(initialize(Agent::Grok, "1").1["_meta"], json!({"clientType": "extension"}));
        assert!(initialize(Agent::Gemini, "1").1.get("_meta").is_none());
        assert_eq!(initialize(Agent::Gemini, "1").1["clientCapabilities"],
            json!({"fs": {"readTextFile": false, "writeTextFile": false}, "terminal": false}));
        assert_eq!(initialize(Agent::Gemini, "1").1["protocolVersion"], 1);
        assert_eq!(new_session("/work").1, json!({"cwd": "/work", "mcpServers": []}));
        assert_eq!(RETAINED_AFTER_TIMEOUT, ["session/new", "session/load"]);
    }

    // ---- versions ----

    #[test]
    fn c3a_s2_only_the_versions_that_were_checked_are_verified() {
        let gemini_new = result_of(&rows(GEMINI_REJECT), 1);
        let gemini_old = result_of(&rows(GEMINI_BASIC), 1);
        let grok_old = result_of(&rows(GROK_BASIC), 1);
        assert_eq!(version(Agent::Gemini, &gemini_new).as_deref(), Some("1.5.24"));
        assert!(verified_version(Agent::Gemini, version(Agent::Gemini, &gemini_new).as_deref()));
        assert_eq!(version(Agent::Gemini, &gemini_old).as_deref(), Some("1.5.13"));
        assert!(!verified_version(Agent::Gemini, version(Agent::Gemini, &gemini_old).as_deref()));
        // Grok 1.0.77 gave its version in `_meta.agentVersion`; it is not the checked 1.0.100.
        assert_eq!(version(Agent::Grok, &grok_old).as_deref(), Some("1.0.77"));
        assert!(!verified_version(Agent::Grok, version(Agent::Grok, &grok_old).as_deref()));
        assert!(verified_version(Agent::Grok, Some("1.0.100")));
        assert!(!verified_version(Agent::Gemini, Some("1.0.100")));
        assert!(!verified_version(Agent::Grok, Some("1.5.24")));
        assert!(!verified_version(Agent::Gemini, None));
        assert!(!verified_version(Agent::Grok, None));
        // Where the version is: Grok's `agentInfo` wins over its `_meta`; Gemini reads only `agentInfo`.
        let both = json!({"agentInfo": {"version": "1.0.100"}, "_meta": {"agentVersion": "1.0.77"}});
        assert_eq!(version(Agent::Grok, &both).as_deref(), Some("1.0.100"));
        assert_eq!(version(Agent::Gemini, &both).as_deref(), Some("1.0.100"));
        assert_eq!(version(Agent::Gemini, &json!({"_meta": {"agentVersion": "1.5.24"}})), None);
        assert_eq!(version(Agent::Grok, &json!({"agentInfo": {"version": ""}})), None);
        assert_eq!(version(Agent::Gemini, &json!({})), None);
    }

    #[test]
    fn c3a_s2_a_reply_that_speaks_another_protocol_version_is_told_apart() {
        for (name, text, _) in FILES {
            if let Some(reply) = rows(text).iter().find(|row| !row.send && row.message["id"] == 1 && row.message.get("result").is_some()) {
                assert!(protocol_matches(&reply.message["result"]), "{name}");
            }
        }
        assert!(!protocol_matches(&json!({"protocolVersion": 2})));
        assert!(!protocol_matches(&json!({"protocolVersion": 0})));
        assert!(!protocol_matches(&json!({"protocolVersion": "1"})));
        assert!(!protocol_matches(&json!({})));
    }

    // ---- approvals ----

    fn request_params(call: Value, options: Value) -> Value {
        json!({"sessionId": "session-1", "toolCall": call, "options": options})
    }

    fn once_and_deny() -> Value {
        json!([{"optionId": "allow", "name": "Allow", "kind": "allow_once"}, {"optionId": "deny", "name": "Deny", "kind": "reject_once"}])
    }

    /// The first permission request of a recording and the answer that was sent to it.
    fn request_and_answer(text: &str) -> (Value, Value) {
        let rows = rows(text);
        let request = rows.iter().find(|row| !row.send && row.message["method"] == "session/request_permission").expect("a request");
        let answer = rows.iter().find(|row| row.send && row.message["id"] == request.message["id"] && row.message.get("result").is_some())
            .expect("its answer");
        (request.message["params"].clone(), answer.message["result"].clone())
    }

    #[test]
    fn c3a_s2_the_recorded_command_approval_is_shown_and_answered_as_it_was() {
        // A refusal: the recorded answer picked "deny".
        let (params, refused) = request_and_answer(GEMINI_REJECT);
        let request = permission(Agent::Gemini, &params).expect("a command approval");
        let Prompt::CommandApproval { command, can_accept, .. } = &request.prompt else { panic!("not a command approval") };
        assert_eq!(command.as_deref(), params["toolCall"]["rawInput"]["CommandLine"].as_str());
        assert_eq!(command.as_deref(), Some("cmd.exe /d /c echo C3A_PROBE_REJECT_81FA25"));
        assert!(*can_accept);
        assert_eq!(request.item_id, params["toolCall"]["toolCallId"].as_str().unwrap());
        assert_eq!(request.session_id, params["sessionId"].as_str().unwrap());
        assert_eq!(answer(&request, &Answer::Decline), Some(refused));
        // An allowance: the recorded answer picked "allow".
        let (params, allowed) = request_and_answer(GEMINI_PERMISSIONS);
        let request = permission(Agent::Gemini, &params).expect("a command approval");
        assert!(matches!(request.prompt, Prompt::CommandApproval { can_accept: true, .. }));
        assert_eq!(answer(&request, &Answer::Accept), Some(allowed.clone()));
        assert_eq!(allowed, json!({"outcome": {"outcome": "selected", "optionId": "allow"}}));
        // An answer that is a free text is not one to an approval.
        assert_eq!(answer(&request, &Answer::Respond { answers: BTreeMap::new() }), None);
    }

    #[test]
    fn c3a_s2_a_command_comes_from_the_raw_input_then_the_title_and_other_tools_show_their_title() {
        let shown = |call: Value| -> (Option<String>, bool) {
            let request = permission(Agent::Gemini, &request_params(call, once_and_deny())).expect("a request");
            let Prompt::CommandApproval { command, can_accept, .. } = request.prompt else { panic!("not a command approval") };
            (command, can_accept)
        };
        let call = |kind: Option<&str>, raw: Value, title: Option<&str>| {
            let mut call = json!({"toolCallId": "call-1", "rawInput": raw});
            if let Some(kind) = kind { call["kind"] = json!(kind); }
            if let Some(title) = title { call["title"] = json!(title); }
            call
        };
        assert_eq!(shown(call(Some("execute"), json!({"CommandLine": "a", "command": "b"}), Some("t"))), (Some("a".into()), true));
        assert_eq!(shown(call(Some("execute"), json!({"command": "b"}), Some("t"))), (Some("b".into()), true));
        assert_eq!(shown(call(Some("execute"), json!({}), Some("t"))), (Some("t".into()), true));
        assert_eq!(shown(call(Some("execute"), json!({"CommandLine": "", "command": "b"}), Some("t"))), (Some("b".into()), true));
        // Another kind of tool (or none): the title, whatever the raw input holds.
        assert_eq!(shown(call(Some("read"), json!({"CommandLine": "a"}), Some("Read a.txt"))), (Some("Read a.txt".into()), true));
        assert_eq!(shown(call(None, json!({"command": "b"}), Some("Do it"))), (Some("Do it".into()), true));
        // Nothing to show: the request is shown, but it cannot be accepted.
        assert_eq!(shown(call(Some("execute"), json!({}), None)), (None, false));
        assert_eq!(shown(call(Some("read"), json!({"CommandLine": "a"}), None)), (None, false));
        // A command too long to be shown whole cannot be accepted.
        assert!(!shown(call(Some("execute"), json!({"CommandLine": "x".repeat(MAX_COMMAND + 1)}), None)).1);
        // And an "accept" is not answered for a card that cannot be accepted, even with allow_once on offer.
        let accepted = |call: Value| answer(&permission(Agent::Gemini, &request_params(call, once_and_deny())).expect("a request"), &Answer::Accept);
        assert_eq!(accepted(call(Some("execute"), json!({}), None)), None);
        assert_eq!(accepted(call(Some("read"), json!({"CommandLine": "a"}), None)), None);
        assert_eq!(accepted(call(Some("execute"), json!({"CommandLine": "x".repeat(MAX_COMMAND + 1)}), None)), None);
        assert_eq!(accepted(call(Some("execute"), json!({"CommandLine": "x"}), None)), Some(selected("allow")));
        assert!(shown(call(Some("execute"), json!({"CommandLine": "x".repeat(MAX_COMMAND)}), None)).1);
    }

    #[test]
    fn c3a_s2_a_file_edit_is_shown_with_a_simple_diff() {
        let edit = |content: Value| -> Prompt {
            permission(Agent::Gemini, &request_params(json!({"toolCallId": "call-1", "kind": "edit", "title": "Edit", "content": content}), once_and_deny()))
                .expect("a request").prompt
        };
        let Prompt::FileApproval { changes, can_accept, .. } = edit(json!([
            {"type": "diff", "path": "src/a.rs", "oldText": "a\nb", "newText": "a\nc\n"},
            {"type": "diff", "path": "src/new.rs", "oldText": null, "newText": "x"},
            {"type": "content", "content": {"type": "text", "text": "ignored"}}])) else { panic!("not a file approval") };
        assert!(can_accept);
        let shown: Vec<Value> = changes.iter().map(|change| serde_json::to_value(change).unwrap()).collect();
        assert_eq!(shown, [
            json!({"path": "src/a.rs", "kind": {"type": "update"}, "diff": "-a\n-b\n+a\n+c"}),
            json!({"path": "src/new.rs", "kind": {"type": "add"}, "diff": "+x"}),
        ]);
        // What cannot be shown whole cannot be accepted: no diff, an unreadable one, an empty one, too many.
        for content in [
            json!([]),
            json!([{"type": "diff", "path": "a"}]),
            json!([{"type": "diff", "path": "a", "newText": "x"}, {"type": "diff", "newText": "y"}]),
            json!([{"type": "diff", "path": "a", "newText": ""}]),
            Value::Array((0..=MAX_EDITS).map(|n| json!({"type": "diff", "path": format!("f{n}"), "newText": "x"})).collect()),
        ] {
            let Prompt::FileApproval { can_accept, .. } = edit(content.clone()) else { panic!("not a file approval") };
            assert!(!can_accept, "{content}");
            let request = permission(Agent::Gemini, &request_params(json!({"toolCallId": "call-1", "kind": "edit", "title": "Edit", "content": content}), once_and_deny())).expect("a request");
            assert_eq!(answer(&request, &Answer::Accept), None, "{content}");
        }
        let Prompt::FileApproval { can_accept, .. } = edit(Value::Array((0..MAX_EDITS).map(|n| json!({"type": "diff", "path": format!("f{n}"), "newText": "x"})).collect())) else { panic!() };
        assert!(can_accept);
    }

    #[test]
    fn c3a_s2_without_allow_once_nothing_can_be_accepted() {
        let command = || json!({"toolCallId": "call-1", "kind": "execute", "title": "run it"});
        let options_with = |kinds: &[(&str, &str)]| Value::Array(kinds.iter().map(|(id, kind)| json!({"optionId": id, "name": id, "kind": kind})).collect());
        for options in [
            options_with(&[("always", "allow_always")]),
            options_with(&[("always", "allow_always"), ("no", "reject_once")]),
            options_with(&[("never", "reject_always")]),
            options_with(&[]),
            options_with(&[("", "allow_once")]),
            options_with(&[("same", "allow_always"), ("same", "allow_once")]),
        ] {
            let request = permission(Agent::Gemini, &request_params(command(), options.clone())).expect("a request");
            assert!(matches!(request.prompt, Prompt::CommandApproval { can_accept: false, .. }), "{options}");
            assert_eq!(answer(&request, &Answer::Accept), None, "{options}");
        }
        // A refusal that has no reject_once to pick is `cancelled`.
        for options in [options_with(&[("always", "allow_always")]), options_with(&[("never", "reject_always")]), options_with(&[])] {
            let request = permission(Agent::Gemini, &request_params(command(), options)).expect("a request");
            assert_eq!(answer(&request, &Answer::Decline), Some(json!({"outcome": {"outcome": "cancelled"}})));
        }
        // With all four, the once options are the ones picked.
        let all = options_with(&[("aa", "allow_always"), ("ao", "allow_once"), ("ra", "reject_always"), ("ro", "reject_once")]);
        let request = permission(Agent::Grok, &request_params(command(), all)).expect("a request");
        assert_eq!(answer(&request, &Answer::Accept), Some(selected("ao")));
        assert_eq!(answer(&request, &Answer::Decline), Some(selected("ro")));
        assert_eq!(cancelled(), json!({"outcome": {"outcome": "cancelled"}}));
        // A request that has no session or no tool call id (or one too long) is not shown.
        for params in [
            json!({"toolCall": {"toolCallId": "c"}, "options": once_and_deny()}),
            json!({"sessionId": "s", "options": once_and_deny()}),
            json!({"sessionId": "s", "toolCall": {"toolCallId": ""}, "options": once_and_deny()}),
            json!({"sessionId": "s", "toolCall": {"toolCallId": "c".repeat(129)}, "options": once_and_deny()}),
            json!({"sessionId": "", "toolCall": {"toolCallId": "c"}, "options": once_and_deny()}),
        ] {
            assert!(permission(Agent::Gemini, &params).is_none(), "{params}");
        }
    }

    /// Whatever the request and whatever the answer, an option of kind `allow_always` or `reject_always`
    /// is never the one picked (DESIGN-C3 §4.2).
    #[test]
    fn c3a_s2_an_always_option_is_never_picked_by_any_answer() {
        let mut sets: Vec<Value> = Vec::new();
        for (_, text, _) in FILES {
            for row in rows(text).iter().filter(|row| !row.send && row.message["method"] == "session/request_permission") {
                sets.push(row.message["params"]["options"].clone());
            }
        }
        assert!(sets.len() >= 2);
        let entry = |id: &str, kind: &str| json!({"optionId": id, "name": format!("name {id}"), "kind": kind});
        sets.extend([
            json!([entry("a", "allow_always")]),
            json!([entry("r", "reject_always")]),
            json!([]),
            json!([entry("x", "allow_always"), entry("x", "allow_once")]),
            json!([entry("x", "allow_once"), entry("x", "allow_always")]),
            json!([entry("x", "reject_always"), entry("x", "reject_once")]),
            json!([entry("x", "allow_once"), entry("x", "allow_once")]),
            json!([entry("", "allow_once"), entry("", "reject_once")]),
            json!([entry("a", "allow_always"), entry("o", "allow_once"), entry("r", "reject_always"), entry("n", "reject_once")]),
            json!([entry("a", "allow_always"), entry("r", "reject_always"), entry("n", "reject_once")]),
            json!([entry("o", "allow_once"), entry("a", "allow_always"), entry("r", "reject_always")]),
        ]);
        let mut answered = 0;
        for options in &sets {
            for agent in [Agent::Gemini, Agent::Grok] {
                for (kind, id) in [("execute", "call-1"), ("edit", "call-1"), ("read", "call-1"), ("execute", "interaction_1"), ("edit", "interaction_1")] {
                    let call = json!({"toolCallId": id, "kind": kind, "title": "t", "rawInput": {"CommandLine": "c"},
                        "content": [{"type": "diff", "path": "p", "oldText": "o", "newText": "n"}]});
                    let Some(request) = permission(agent, &request_params(call, options.clone())) else { continue };
                    let is_question = matches!(request.prompt, Prompt::Question { .. });
                    let mut names: Vec<String> = options.as_array().unwrap().iter().filter_map(|option| option["name"].as_str().map(str::to_owned)).collect();
                    names.push("no such name".to_owned());
                    let mut asks = vec![Answer::Accept, Answer::Decline];
                    asks.extend(names.iter().map(|name| Answer::Respond { answers: BTreeMap::from([(request.item_id.clone(), vec![name.clone()])]) }));
                    for ask in &asks {
                        let Some(result) = answer(&request, ask) else { continue };
                        answered += 1;
                        if result["outcome"]["outcome"] == "cancelled" {
                            continue;
                        }
                        let picked = result["outcome"]["optionId"].as_str().expect("a picked option id");
                        let found: Vec<&str> = options.as_array().unwrap().iter().filter(|option| option["optionId"] == picked)
                            .map(|option| option["kind"].as_str().unwrap()).collect();
                        assert!(!found.is_empty(), "{picked} is not among {options}");
                        for kind in found {
                            assert!(kind != "allow_always" && kind != "reject_always", "{picked} of {kind} was picked from {options}");
                            if !is_question {
                                assert!(kind == "allow_once" || kind == "reject_once", "{picked} of {kind} was picked from {options}");
                            }
                        }
                    }
                }
            }
        }
        assert!(answered > 100, "{answered}");
    }

    #[test]
    fn a_gemini_question_about_an_operation_is_never_answered_as_one() {
        let options = json!([{"optionId": "yes", "name": "Yes", "kind": "allow_once"}, {"optionId": "no", "name": "No", "kind": "reject_once"}]);
        let plain = json!({"toolCallId": "interaction_1", "kind": "other", "title": "Which?"});
        let with = |key: &str, value: Value| { let mut call = plain.clone(); call[key] = value; call };
        let yes = Answer::Respond { answers: BTreeMap::from([("interaction_1".to_owned(), vec!["Yes".to_owned()])]) };
        let asked = |call: &Value, announced: Option<&Value>| {
            let params = request_params(call.clone(), options.clone());
            let mut request = permission(Agent::Gemini, &params).unwrap();
            hold_unread(Agent::Gemini, &params, announced, &mut request);
            request
        };
        let operations = [
            with("kind", json!("execute")), with("kind", json!("edit")), with("kind", json!("delete")), with("kind", json!(7)),
            with("rawInput", json!({"CommandLine": "c"})), with("args", json!({"CommandLine": "c"})),
            with("locations", json!([{"path": "p"}])), with("name", json!("run_command")),
            with("content", json!([{"type": "diff", "path": "p", "oldText": "o", "newText": "n"}])),
            with("content", json!([{"type": "terminal", "terminalId": "t"}])),
        ];
        for operation in &operations {
            // Said in the request, before it, or after it.
            for request in [asked(operation, None), asked(&plain, Some(operation))] {
                assert!(!matches!(request.prompt, Prompt::Question { .. }), "{operation}");
                assert_eq!(answer(&request, &yes), None, "{operation}");
                assert_eq!(answer(&request, &Answer::Accept), None, "{operation}");
                assert!(answer(&request, &Answer::Decline).is_some());
            }
            let mut request = asked(&plain, None);
            assert_eq!(answer(&request, &yes), Some(selected("yes")));
            assert!(withdraw_if_moved(&mut request, operation), "{operation}");
            assert_eq!((answer(&request, &yes), answer(&request, &Answer::Accept)), (None, None), "{operation}");
            assert_eq!(answer(&request, &Answer::Decline), Some(cancelled()));
        }
        // An announcement too large to keep cannot be compared; one of the question itself changes nothing.
        assert_eq!(answer(&asked(&plain, Some(&json!(true))), &yes), None);
        assert_eq!(answer(&asked(&plain, Some(&plain)), &yes), Some(selected("yes")));
        let explained = with("content", json!([{"type": "content", "content": {"type": "text", "text": "why"}}]));
        assert_eq!(answer(&asked(&explained, None), &yes), Some(selected("yes")));
        // What was announced is kept as it was said, so a tool name or a terminal is still known.
        for operation in [with("name", json!("run_command")), with("content", json!([{"type": "terminal", "terminalId": "t"}]))] {
            let mut said = approval::Announced::default();
            said.note(&operation);
            assert_eq!(answer(&asked(&plain, said.of("interaction_1")), &yes), None, "{operation}");
        }
    }

    #[test]
    fn gemini_shows_the_question_body_and_empty_locations_do_not_prevent_a_reply() {
        let options = json!([{"optionId": "a", "name": "Alpha", "kind": "allow_once"}]);
        let id = "interaction_pick";
        let yes = Answer::Respond { answers: BTreeMap::from([(id.to_owned(), vec!["Alpha".to_owned()])]) };
        let plain = json!({"toolCallId": id, "kind": "other", "title": "Pick one", "locations": []});
        let mut named = plain.clone();
        named["name"] = json!("ask_user_question");
        named["content"] = json!([
            {"type":"content", "content":{"type":"text","text":"First line"}},
            {"type":"content", "content":{"type":"text","text":"Second line"}},
        ]);
        for (call, earlier, body) in [
            (&plain, &plain, None),
            (&named, &named, Some("First line\nSecond line")),
            (&plain, &named, Some("First line\nSecond line")),
        ] {
            let mut notes = Announced::default();
            notes.note(earlier);
            let params = request_params(call.clone(), options.clone());
            let mut request = permission(Agent::Gemini, &params).unwrap();
            hold_unread(Agent::Gemini, &params, notes.of(id), &mut request);
            let Prompt::Question { questions } = &request.prompt else { panic!("missing question") };
            assert_eq!(questions[0].question, "Pick one");
            assert_eq!(questions[0].reason.as_deref(), body);
            assert!(!withdraw_if_moved(&mut request, &json!({"toolCallId":id, "locations":[]})));
            assert_eq!(answer(&request, &yes), Some(selected("a")));
        }
        for (key, value) in [
            ("content", json!([])), ("name", json!("run_command")), ("locations", json!([{"path": "f"}])), ("locations", json!(false)),
            ("args", json!([])), ("rawInput", json!({"command":"x"})), ("content", json!([{"type":"terminal"}])),
        ] {
            let mut call = named.clone();
            call[key] = value;
            let params = request_params(call, options.clone());
            let mut request = permission(Agent::Gemini, &params).unwrap();
            hold_unread(Agent::Gemini, &params, None, &mut request);
            assert!(!matches!(request.prompt, Prompt::Question { .. }));
            assert_eq!(answer(&request, &yes), None);
            assert_eq!(answer(&request, &Answer::Accept), None);
        }
    }

    #[test]
    fn gemini_question_notifications_can_repeat_the_name_without_the_body() {
        let id = "interaction_pick";
        let name = json!({"toolCallId": id, "name": "ask_user_question", "title": "Pick one"});
        let mut full = name.clone();
        full["content"] = json!([{"type":"content", "content":{"type":"text", "text":"Which color?"}}]);
        let update = json!({"toolCallId": id, "name": "ask_user_question", "status": "pending"});
        let options = json!([{"optionId": "a", "name": "Blue", "kind": "allow_once"}]);
        let reply = Answer::Respond { answers: BTreeMap::from([(id.to_owned(), vec!["Blue".to_owned()])]) };
        let ask = |notes: &Announced, call: &Value| {
            let params = request_params(call.clone(), options.clone());
            let mut request = permission(Agent::Gemini, &params).unwrap();
            hold_unread(Agent::Gemini, &params, notes.of(id), &mut request);
            request
        };

        let plain = json!({"toolCallId": id, "title": "Pick one"});
        let mut notes = Announced::default();
        notes.note(&name);
        assert_eq!(answer(&ask(&notes, &name), &reply), None);
        assert_eq!(answer(&ask(&notes, &plain), &reply), None);
        let mut request = ask(&notes, &full);
        assert_eq!(answer(&request, &reply), Some(selected("a")));
        assert!(!withdraw_if_moved(&mut request, &update));
        assert_eq!(answer(&request, &reply), Some(selected("a")));

        let mut notes = Announced::default();
        notes.note(&full);
        notes.note(&update);
        for call in [&full, &plain] {
            let request = ask(&notes, call);
            let Prompt::Question { questions } = &request.prompt else { panic!("missing question") };
            assert_eq!(questions[0].reason.as_deref(), Some("Which color?"));
            assert_eq!(answer(&request, &reply), Some(selected("a")));
        }
    }

    #[test]
    fn a_gemini_operation_survives_kind_changes_and_eviction_of_its_details() {
        let id = "interaction_op";
        let plain = json!({"toolCallId": id, "kind": "other", "title": "Continue?"});
        let params = request_params(plain.clone(), json!([{"optionId": "yes", "name": "Yes", "kind": "allow_once"}]));
        let yes = Answer::Respond { answers: BTreeMap::from([(id.to_owned(), vec!["Yes".to_owned()])]) };
        for count in [0, 64, 4097] {
            let mut notes = Announced::default();
            notes.note(&json!({"toolCallId": id, "kind":"execute"}));
            for index in 0..count {
                notes.note(&json!({"toolCallId":format!("call_{index}"), "kind":"edit"}));
            }
            for refresh in [false, true] {
                if refresh { notes.note(&plain); }
                let mut request = permission(Agent::Gemini, &params).unwrap();
                hold_unread(Agent::Gemini, &params, notes.of(id), &mut request);
                assert!(matches!(request.prompt, Prompt::CommandApproval { can_accept: false, .. }));
                assert_eq!(answer(&request, &yes), None);
                assert_eq!(answer(&request, &Answer::Accept), None);
                assert_eq!(answer(&request, &Answer::Decline), Some(cancelled()));
            }
            assert!(notes.of("interaction_unrelated").is_none());
        }
    }

    #[test]
    fn c3a_s2_a_gemini_question_is_a_choice_by_name_and_otherwise_an_approval() {
        let question = |id: &str, title: Option<&str>, options: Value| {
            let mut call = json!({"toolCallId": id, "kind": "other"});
            if let Some(title) = title { call["title"] = json!(title); }
            request_params(call, options)
        };
        let plain = json!([
            {"optionId": "opt-a", "name": "Alpha", "kind": "allow_once"},
            {"optionId": "opt-b", "name": "Beta", "kind": "allow_once"},
            {"optionId": "opt-c", "kind": "allow_once"}]);
        let request = permission(Agent::Gemini, &question("interaction_7", Some("Which one?"), plain.clone())).expect("a question");
        assert_eq!(serde_json::to_value(&request.prompt).unwrap(), json!({"type": "question", "questions": [{
            "id": "interaction_7", "header": "Question", "question": "Which one?", "isOther": false, "isSecret": false,
            "options": [{"label": "Alpha", "description": "Alpha"}, {"label": "Beta", "description": "Beta"}, {"label": "opt-c", "description": "opt-c"}],
        }]}));
        assert_eq!(request.item_id, "interaction_7");
        let respond = |name: &str| Answer::Respond { answers: BTreeMap::from([("interaction_7".to_owned(), vec![name.to_owned()])]) };
        assert_eq!(answer(&request, &respond("Beta")), Some(selected("opt-b")));
        assert_eq!(answer(&request, &respond("opt-c")), Some(selected("opt-c")));
        assert_eq!(answer(&request, &respond("Gamma")), None);
        assert_eq!(answer(&request, &respond("opt-b")), None);
        assert_eq!(answer(&request, &Answer::Accept), None);
        assert_eq!(answer(&request, &Answer::Decline), Some(cancelled()));
        // Two answers, an answer to another question, or two names for one question are not an answer.
        assert_eq!(answer(&request, &Answer::Respond { answers: BTreeMap::from([("other".to_owned(), vec!["Alpha".to_owned()])]) }), None);
        assert_eq!(answer(&request, &Answer::Respond { answers: BTreeMap::from([("interaction_7".to_owned(), vec!["Alpha".to_owned(), "Beta".to_owned()])]) }), None);
        assert_eq!(answer(&request, &Answer::Respond { answers: BTreeMap::from([("interaction_7".to_owned(), vec![]), ]) }), None);
        // No title: the default words.
        let untitled = permission(Agent::Gemini, &question("interaction_1", None, plain.clone())).unwrap();
        let Prompt::Question { questions } = &untitled.prompt else { panic!("not a question") };
        assert_eq!(questions[0].question, "Choose an option.");
        // An empty option id, or one that repeats, makes it an approval, not a question.
        for options in [
            json!([{"optionId": "", "name": "Empty", "kind": "allow_once"}, {"optionId": "no", "name": "No", "kind": "reject_once"}]),
            json!([{"optionId": "same", "name": "One", "kind": "allow_once"}, {"optionId": "same", "name": "Two", "kind": "reject_once"}]),
        ] {
            let request = permission(Agent::Gemini, &question("interaction_9", Some("Q"), options.clone())).expect("a request");
            assert!(matches!(request.prompt, Prompt::CommandApproval { .. }), "{options}");
        }
        // The id has to start with `interaction_`, and only Gemini has questions this way.
        let request = permission(Agent::Gemini, &question("call_interaction_1", Some("Q"), plain.clone())).unwrap();
        assert!(matches!(request.prompt, Prompt::CommandApproval { .. }));
        let request = permission(Agent::Grok, &question("interaction_1", Some("Q"), plain.clone())).unwrap();
        assert!(matches!(request.prompt, Prompt::CommandApproval { .. }));
        // The "always" options are not offered as choices.
        let mixed = json!([{"optionId": "x", "name": "Once", "kind": "allow_once"}, {"optionId": "y", "name": "Always", "kind": "allow_always"}]);
        let request = permission(Agent::Gemini, &question("interaction_2", Some("Q"), mixed)).unwrap();
        let Prompt::Question { questions } = &request.prompt else { panic!("not a question") };
        assert_eq!(questions[0].options.as_ref().unwrap().len(), 1);
        let always = Answer::Respond { answers: BTreeMap::from([("interaction_2".to_owned(), vec!["Always".to_owned()])]) };
        assert_eq!(answer(&request, &always), None);
    }

    // ---- Grok's questions ----

    fn grok_question() -> Value {
        json!({"sessionId": "grok-session", "toolCallId": "tool-1", "mode": "default", "questions": [
            {"id": "q-1", "question": "Which library?", "options": [
                {"label": "serde", "description": "Serialization"}, {"label": "toml"}], "multiSelect": false},
            {"question": "Anything else?", "options": []},
        ]})
    }

    #[test]
    fn c3a_s2_a_grok_question_is_shown_as_asked_and_answered_by_label() {
        let request = ask_user_question("x.ai/ask_user_question", &grok_question()).expect("a question");
        assert_eq!(request.session_id, "grok-session");
        assert_eq!(request.item_id, "tool-1");
        assert_eq!(serde_json::to_value(&request.prompt).unwrap(), json!({"type": "question", "questions": [
            {"id": "q-1", "header": "Question", "question": "Which library?", "isOther": false, "isSecret": false,
             "options": [{"label": "serde", "description": "Serialization"}, {"label": "toml", "description": "toml"}]},
            {"id": "Anything else?", "header": "Question", "question": "Anything else?", "isOther": false, "isSecret": false,
             "options": [{"label": "OK", "description": "OK"}]},
        ]}));
        let say = |pairs: &[(&str, &[&str])]| Answer::Respond { answers: pairs.iter()
            .map(|(id, labels)| ((*id).to_owned(), labels.iter().map(|label| (*label).to_owned()).collect())).collect() };
        assert_eq!(ask_answer(&request, &say(&[("q-1", &["toml"]), ("Anything else?", &["OK"])])),
            Some(json!({"outcome": "accepted", "answers": {"Which library?": ["toml"], "Anything else?": ["OK"]}})));
        // A question may be left unanswered; nothing at all is not an answer.
        assert_eq!(ask_answer(&request, &say(&[("q-1", &["serde"])])), Some(json!({"outcome": "accepted", "answers": {"Which library?": ["serde"]}})));
        assert_eq!(ask_answer(&request, &say(&[])), None);
        // A label that was not offered, one that is not a label, two for one question, a question not asked.
        assert_eq!(ask_answer(&request, &say(&[("q-1", &["Serialization"])])), None);
        assert_eq!(ask_answer(&request, &say(&[("q-1", &["tom"])])), None);
        assert_eq!(ask_answer(&request, &say(&[("q-1", &[])])), None);
        assert_eq!(ask_answer(&request, &say(&[("q-1", &["serde", "toml"])])), None);
        assert_eq!(ask_answer(&request, &say(&[("Which library?", &["serde"])])), None);
        assert_eq!(ask_answer(&request, &say(&[("q-9", &["serde"])])), None);
        assert_eq!(ask_answer(&request, &Answer::Accept), None);
        assert_eq!(ask_answer(&request, &Answer::Decline), Some(json!({"outcome": "cancelled"})));
    }

    #[test]
    fn c3a_s2_a_grok_question_may_come_wrapped_and_under_either_name() {
        let direct = ask_user_question("_x.ai/ask_user_question", &grok_question()).expect("a question");
        assert_eq!(serde_json::to_value(&direct.prompt).unwrap(), serde_json::to_value(&ask_user_question("x.ai/ask_user_question", &grok_question()).unwrap().prompt).unwrap());
        for outer in ["x.ai/ask_user_question", "_x.ai/ask_user_question", "something/else"] {
            for inner in ["x.ai/ask_user_question", "_x.ai/ask_user_question"] {
                let wrapped = json!({"method": inner, "params": grok_question()});
                let request = ask_user_question(outer, &wrapped).unwrap_or_else(|| panic!("wrapped {inner} under {outer}"));
                assert_eq!(request.item_id, "tool-1");
                assert_eq!(serde_json::to_value(&request.prompt).unwrap(), serde_json::to_value(&direct.prompt).unwrap());
            }
        }
        assert!(ask_user_question("something/else", &grok_question()).is_none());
        assert!(ask_user_question("x.ai/ask_user_question", &json!({"method": "other", "params": grok_question()})).is_none());
        assert!(is_ask_user_question("x.ai/ask_user_question") && is_ask_user_question("_x.ai/ask_user_question"));
        assert!(!is_ask_user_question("x.ai/exit_plan_mode"));
    }

    #[test]
    fn c3a_s2_a_grok_question_that_cannot_be_shown_whole_is_refused() {
        let with = |change: &dyn Fn(&mut Value)| {
            let mut params = grok_question();
            change(&mut params);
            ask_user_question("x.ai/ask_user_question", &params)
        };
        assert!(with(&|_| {}).is_some());
        assert!(with(&|params| params["questions"] = json!([])).is_none());
        assert!(with(&|params| params["sessionId"] = json!("")).is_none());
        assert!(with(&|params| { params.as_object_mut().unwrap().remove("toolCallId"); }).is_none());
        assert!(with(&|params| params["questions"][0]["question"] = json!("")).is_none());
        assert!(with(&|params| params["questions"][0]["options"][0]["label"] = json!(7)).is_none());
        // The same id twice, or the same question twice.
        assert!(with(&|params| params["questions"][1]["id"] = json!("q-1")).is_none());
        assert!(with(&|params| params["questions"][1]["question"] = json!("Which library?")).is_none());
        // Too many questions, or choices.
        assert!(with(&|params| params["questions"] = Value::Array((0..=MAX_QUESTIONS).map(|n| json!({"question": format!("q{n}"), "options": []})).collect())).is_none());
        assert!(with(&|params| params["questions"][0]["options"] = Value::Array((0..=MAX_CHOICES).map(|n| json!({"label": format!("l{n}")})).collect())).is_none());
    }

    // ---- a turn ----

    #[test]
    fn c3a_s2_a_stop_reason_is_written_as_the_turn_s_end() {
        assert_eq!(stop_status(Some("end_turn")), "completed");
        assert_eq!(stop_status(Some("cancelled")), "interrupted");
        for other in [Some("max_tokens"), Some("max_turn_requests"), Some("refusal"), Some(""), Some("surprise"), None] {
            assert_eq!(stop_status(other), "failed", "{other:?}");
        }
    }

    #[test]
    fn c3a_s2_every_recorded_turn_keeps_its_text_and_ends_as_it_was_told() {
        let mut counted = 0;
        for (name, text, agent) in FILES {
            if agent == Agent::Grok {
                continue;
            }
            for turn in turns(text) {
                counted += 1;
                let notices = run(&turn);
                let values = json_of(&notices);
                let chunks: String = turn.updates.iter().filter(|update| update["sessionUpdate"] == "agent_message_chunk")
                    .map(|update| update["content"]["text"].as_str().unwrap()).collect();
                let completed: String = values.iter().filter(|value| value["kind"] == "messageCompleted" && value["role"] == "assistant")
                    .map(|value| value["text"].as_str().unwrap()).collect();
                let streamed: String = values.iter().filter(|value| value["kind"] == "messageDelta").map(|value| value["text"].as_str().unwrap()).collect();
                assert_eq!(completed, chunks, "{name}");
                assert_eq!(streamed, chunks, "{name}");
                // Each message that started completes once, in order.
                let started: Vec<&Value> = values.iter().filter(|value| value["kind"] == "messageStarted").map(|value| &value["itemId"]).collect();
                let completed_ids: Vec<&Value> = values.iter().filter(|value| value["kind"] == "messageCompleted").map(|value| &value["itemId"]).collect();
                assert_eq!(started, completed_ids, "{name}");
                // And the turn ends last, with the word its stop reason gives.
                let expected = match turn.reply["stopReason"].as_str().unwrap() {
                    "end_turn" => "completed",
                    "cancelled" => "interrupted",
                    other => panic!("{name}: {other}"),
                };
                let last = values.last().unwrap();
                assert_eq!(last["kind"], "turnCompleted", "{name}");
                assert_eq!(last["status"], expected, "{name}");
            }
        }
        assert_eq!(counted, 10);
    }

    #[test]
    fn c3a_s2_a_refused_command_ends_as_a_failed_tool_in_a_completed_turn() {
        let turn = turns(GEMINI_REJECT).remove(0);
        let notices = run(&turn);
        assert_eq!(kinds(&notices), ["reasoning", "reasoning", "toolStarted", "toolCompleted", "tokenUsage", "turnCompleted"]);
        let values = json_of(&notices);
        let thought = turn.updates.iter().find(|update| update["sessionUpdate"] == "agent_thought_chunk").unwrap()["content"]["text"].as_str().unwrap();
        assert_eq!(values[0], json!({"kind": "reasoning", "itemId": "acp-1", "text": thought, "summary": false, "completed": false}));
        // The tool call closes the thought before it starts, as Codex's reasoning item completes.
        assert_eq!(values[1], json!({"kind": "reasoning", "itemId": "acp-1", "text": thought, "summary": false, "completed": true}));
        let title = "cmd.exe /d /c echo C3A_PROBE_REJECT_81FA25";
        assert_eq!(values[2], json!({"kind": "toolStarted", "itemId": "call_4738816068340406295", "tool": {
            "name": "commandExecution", "status": "in_progress", "command": title, "cwd": null, "output": null, "exitCode": null, "changes": []}}));
        assert_eq!(values[3]["itemId"], "call_4738816068340406295");
        assert_eq!(values[3]["tool"]["status"], "failed");
        assert_eq!(values[3]["tool"]["command"], title);
        assert!(values[3]["tool"]["output"].as_str().unwrap().starts_with("permission check failed for unsandboxed"));
        assert_eq!(values[4], json!({"kind": "tokenUsage", "usage": {
            "total": {"totalTokens": "14300", "inputTokens": null, "cachedInputTokens": null, "outputTokens": null, "reasoningOutputTokens": null},
            "last": {"totalTokens": "14300", "inputTokens": "14094", "cachedInputTokens": "0", "outputTokens": "206", "reasoningOutputTokens": "147"},
            "modelContextWindow": "1048576"}}));
        assert_eq!(values[5], json!({"kind": "turnCompleted", "status": "completed"}));
    }

    #[test]
    fn c3a_s2_a_cancelled_turn_is_interrupted_and_the_other_conversation_goes_on() {
        let all = turns(GEMINI_TWO);
        assert_eq!(all.len(), 3);
        let cancelled_turn = &all[0];
        assert_eq!(cancelled_turn.reply["stopReason"], "cancelled");
        let notices = run(cancelled_turn);
        assert_eq!(kinds(&notices), ["reasoning", "reasoning", "tokenUsage", "turnCompleted"]);
        assert_eq!(json_of(&notices).last().unwrap(), &json!({"kind": "turnCompleted", "status": "interrupted"}));
        for turn in &all[1..] {
            assert_eq!(json_of(&run(turn)).last().unwrap(), &json!({"kind": "turnCompleted", "status": "completed"}));
        }
        // The other conversation's text is whole: the chunks, joined, in one message.
        let values = json_of(&run(&all[1]));
        assert_eq!(values.iter().filter(|value| value["kind"] == "messageCompleted").count(), 1);
    }

    #[test]
    fn c3a_s2_a_replayed_conversation_gives_the_user_s_messages_too() {
        let rows = rows(GEMINI_BASIC);
        let load = rows.iter().position(|row| row.send && row.message["method"] == "session/load").unwrap();
        let end = rows.iter().position(|row| !row.send && row.case == "reopen" && row.message.get("result").is_some() && row.message["id"] == 2).unwrap();
        let mut stream = TurnStream::new();
        let mut notices = Vec::new();
        for row in &rows[load + 1..end] {
            notices.extend(stream.update(&row.message["params"]["update"]));
        }
        notices.extend(stream.flush());
        let tags: Vec<String> = json_of(&notices).iter().map(|value| {
            let mut tag = value["kind"].as_str().unwrap().to_owned();
            if let Some(role) = value["role"].as_str() { tag += &format!(":{role}"); }
            if value["kind"] == "reasoning" { tag += &format!(":{}", value["completed"]); }
            tag
        }).collect();
        assert_eq!(tags, [
            "messageStarted:user", "messageDelta", "messageCompleted:user",
            "messageStarted:assistant", "messageDelta", "messageCompleted:assistant",
            "messageStarted:user", "messageDelta", "messageCompleted:user",
            "reasoning:false", "reasoning:true", "toolStarted", "toolCompleted",
            "messageStarted:assistant", "messageDelta", "messageCompleted:assistant",
            "messageStarted:user", "messageDelta", "messageCompleted:user",
            "messageStarted:assistant", "messageDelta", "messageCompleted:assistant",
        ]);
        let values = json_of(&notices);
        assert_eq!(values[2]["text"], "What is 1+1? Reply with only the answer. Do not use any tools.");
        assert_eq!(values[5]["text"], "2");
        // The tool call of the replay is already done: it starts and completes together, with its output and exit code.
        assert_eq!(values[11]["tool"]["status"], "completed");
        assert_eq!(values[12]["tool"]["status"], "completed");
        assert_eq!(values[12]["tool"]["exitCode"], "0");
        assert!(values[12]["tool"]["output"].as_str().unwrap().contains("Command exited with code 0."));
        // Ids are numbered in order as the blocks open.
        let opened: Vec<&str> = values.iter().filter(|value| value["kind"] == "messageStarted" || (value["kind"] == "reasoning" && value["completed"] == false))
            .map(|value| value["itemId"].as_str().unwrap()).collect();
        assert_eq!(opened, ["acp-1", "acp-2", "acp-3", "acp-4", "acp-5", "acp-6", "acp-7"]);
    }

    #[test]
    fn c3a_s2_text_is_held_until_something_that_is_not_text_comes() {
        let chunk = |kind: &str, text: &str| json!({"sessionUpdate": kind, "content": {"type": "text", "text": text}});
        let mut stream = TurnStream::new();
        let mut out = Vec::new();
        out.extend(stream.update(&chunk("agent_message_chunk", "Hel")));
        // Updates that are about something else (usage, titles, commands, an unknown kind) do not end it.
        out.extend(stream.update(&json!({"sessionUpdate": "usage_update", "used": 5, "size": 10})));
        out.extend(stream.update(&json!({"sessionUpdate": "session_info_update", "title": "t"})));
        out.extend(stream.update(&json!({"sessionUpdate": "something_new"})));
        out.extend(stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "pending"})));
        out.extend(stream.update(&json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "image", "data": "x"}})));
        out.extend(stream.update(&chunk("agent_message_chunk", "")));
        out.extend(stream.update(&chunk("agent_message_chunk", "lo")));
        assert_eq!(kinds(&out), ["messageStarted", "messageDelta", "messageDelta"]);
        // A tool starts: the held text comes out first. Then a plan does the same for the next text.
        out.extend(stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Run", "status": "in_progress"})));
        assert_eq!(kinds(&out[3..]), ["messageCompleted", "toolStarted"]);
        assert_eq!(json_of(&out[3..4])[0]["text"], "Hello");
        out.clear();
        out.extend(stream.update(&chunk("agent_message_chunk", "Next")));
        out.extend(stream.update(&json!({"sessionUpdate": "plan", "entries": [
            {"content": "Read", "priority": "high", "status": "completed"},
            {"content": "Write", "priority": "high", "status": "in_progress"},
            {"content": "Test", "priority": "low", "status": "pending"},
            {"content": "Odd"}, {"status": "pending"}]})));
        assert_eq!(kinds(&out), ["messageStarted", "messageDelta", "messageCompleted", "plan"]);
        assert_eq!(json_of(&out)[3], json!({"kind": "plan", "itemId": null, "text": null, "completed": false, "steps": [
            {"step": "Read", "status": "completed"}, {"step": "Write", "status": "inProgress"},
            {"step": "Test", "status": "pending"}, {"step": "Odd", "status": "pending"}]}));
        // A thought, then the answer, then the user's words: each change of kind closes the one before.
        out.clear();
        out.extend(stream.update(&chunk("agent_thought_chunk", "think")));
        out.extend(stream.update(&chunk("agent_message_chunk", "say")));
        out.extend(stream.update(&chunk("user_message_chunk", "ask")));
        out.extend(stream.flush());
        assert_eq!(kinds(&out), ["reasoning", "reasoning", "messageStarted", "messageDelta", "messageCompleted", "messageStarted", "messageDelta", "messageCompleted"]);
        assert_eq!(stream.flush().len(), 0);
        // The turn's end closes what is open and says nothing of usage it was not told.
        let mut other = TurnStream::new();
        other.update(&chunk("agent_message_chunk", "x"));
        assert_eq!(kinds(&other.finish(Some("max_tokens"), None)), ["messageCompleted", "turnCompleted"]);
    }

    #[test]
    fn c3a_s2_a_block_takes_text_only_up_to_its_limit() {
        assert!(MAX_TEXT <= 1 << 24, "the limit is small enough to try: {MAX_TEXT}");
        let chunk = |text: &str| json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}});
        let piece = "あ".repeat(MAX_TEXT / 3 / 2 + 7);
        let mut stream = TurnStream::new();
        let mut out = Vec::new();
        for _ in 0..5 {
            out.extend(stream.update(&chunk(&piece)));
        }
        out.extend(stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "t", "title": "x"})));
        let values = json_of(&out);
        let completed = values.iter().find(|value| value["kind"] == "messageCompleted").expect("the block ended")["text"].as_str().unwrap().to_owned();
        let streamed: String = values.iter().filter(|value| value["kind"] == "messageDelta").map(|value| value["text"].as_str().unwrap()).collect();
        // Everything that passed on is what is kept, it stops at the limit, and ends with the mark once.
        assert_eq!(streamed, completed);
        let kept = completed.len() - CUT_MARK.len();
        assert!(kept <= MAX_TEXT && kept + 3 >= MAX_TEXT, "{kept}");
        assert!(completed.ends_with(CUT_MARK));
        assert_eq!(completed.matches(CUT_MARK).count(), 1);
        assert!(completed.starts_with('あ'));
        // The next block is a fresh one.
        let next = stream.update(&chunk("fresh"));
        assert_eq!(kinds(&next), ["messageStarted", "messageDelta"]);
        assert_eq!(json_of(&next)[1]["text"], "fresh");
        // A block just under the limit is whole.
        let mut whole = TurnStream::new();
        let all = "x".repeat(MAX_TEXT);
        let mut notices = whole.update(&chunk(&all));
        notices.extend(whole.flush());
        assert_eq!(json_of(&notices)[2]["text"].as_str().unwrap().len(), MAX_TEXT);
    }

    #[test]
    fn c3a_s2_a_tool_is_told_by_its_id_and_its_text_goes_where_its_kind_says() {
        let mut stream = TurnStream::new();
        // The start says what the tool is; a later update that only changes its state still has the name and command.
        let started = stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "run-1", "kind": "execute", "name": "run_command",
            "title": "build", "rawInput": {"CommandLine": "make all"}, "status": "pending"}));
        assert_eq!(kinds(&started), ["toolStarted"]);
        assert_eq!(json_of(&started)[0]["tool"]["name"], "commandExecution");
        assert_eq!(json_of(&started)[0]["tool"]["command"], "make all");
        assert_eq!(json_of(&started)[0]["tool"]["commandLabel"], "build");
        let text = |text: &str| json!([{"type": "content", "content": {"type": "text", "text": text}}, {"type": "diff", "path": "a", "newText": "b"}]);
        let output = stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "run-1", "status": "in_progress", "content": text("compiling\n")}));
        assert_eq!(json_of(&output), [json!({"kind": "commandOutput", "itemId": "run-1", "text": "compiling\n"})]);
        // No text, no notice.
        assert!(stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "run-1", "status": "in_progress"})).is_empty());
        assert!(stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "run-1", "status": "pending", "content": []})).is_empty());
        // The diff that update carried makes the row a file change, which the completion does not repeat.
        let done = stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "run-1", "status": "completed",
            "rawOutput": {"exit_code": 2}, "content": json!([
                {"type": "content", "content": {"type": "text", "text": "a"}}, {"type": "content", "content": {"type": "text", "text": "b"}}])}));
        assert_eq!(json_of(&done), [json!({"kind": "toolCompleted", "itemId": "run-1", "tool": {
            "name": "fileChange", "status": "completed", "command": "make all", "cwd": null, "output": "ab", "exitCode": "2",
            "changes": [{"path": "a", "kind": {"type": "add"}, "diff": "+b"}]}})]);
        // Another kind of tool: its text is progress; a tool that was never started still completes.
        stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "read-1", "kind": "read", "title": "Read a.txt"}));
        let progress = stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "read-1", "content": text("half")}));
        assert_eq!(json_of(&progress), [json!({"kind": "toolProgress", "itemId": "read-1", "message": "half"})]);
        let lone = stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "lone-1", "status": "failed"}));
        assert_eq!(json_of(&lone), [json!({"kind": "toolCompleted", "itemId": "lone-1", "tool": {
            "name": "tool", "status": "failed", "command": null, "cwd": null, "output": null, "exitCode": null, "changes": []}})]);
        // No usable id, no notice.
        for id in [json!(""), json!("x".repeat(129)), json!(7), Value::Null] {
            assert!(stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": id, "title": "x"})).is_empty());
            assert!(stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"})).is_empty());
        }
        // A tool that is already done when it is first told of (a replay) starts and completes.
        let replayed = stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "old-1", "title": "Old", "status": "failed",
            "content": text("denied")}));
        assert_eq!(kinds(&replayed), ["toolStarted", "toolCompleted"]);
        assert_eq!(json_of(&replayed)[0]["tool"]["output"], Value::Null);
        assert_eq!(json_of(&replayed)[1]["tool"]["output"], "denied");
        // A very long output keeps its end.
        let long = format!("{}END", "x".repeat(MAX_OUTPUT));
        let capped = json_of(&stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "run-1", "status": "completed", "content": text(&long)})));
        let kept = capped[0]["tool"]["output"].as_str().unwrap();
        assert!(kept.ends_with("xxxEND") && kept.len() <= MAX_OUTPUT + TAIL_MARK.len());
        assert!(kept.starts_with(TAIL_MARK.trim_end_matches('\n')));
    }

    #[test]
    fn c3a_s2_an_edit_s_work_row_shows_what_it_wrote() {
        let diff = |path: &str, new: &str| json!({"type": "diff", "path": path, "oldText": "a", "newText": new});
        let mut stream = TurnStream::new();
        stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "edit-1", "kind": "edit", "title": "Edit a.txt"}));
        let done = json_of(&stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "edit-1",
            "status": "completed", "content": [diff("a.txt", "b")]})));
        assert_eq!(done[0]["tool"]["name"], "fileChange");
        assert_eq!(done[0]["tool"]["command"], "Edit a.txt");
        assert_eq!(done[0]["tool"]["changes"], json!([{"path": "a.txt", "kind": {"type": "update"}, "diff": "-a\n+b"}]));
        // Told with the start (a replay), both rows have it.
        let replayed = json_of(&stream.update(&json!({"sessionUpdate": "tool_call", "toolCallId": "edit-2",
            "kind": "edit", "title": "Edit b.txt", "status": "completed", "content": [diff("b.txt", "c")]})));
        assert!(replayed.iter().all(|row| row["tool"]["name"] == "fileChange" && row["tool"]["changes"][0]["path"] == "b.txt"));
        // Past the limits a path stays and its diff is left out, and no more files than an approval takes.
        let many: Vec<Value> = std::iter::once(diff("big", &"x".repeat(MAX_ROW_DIFF)))
            .chain((0..MAX_EDITS).map(|n| diff(&format!("f{n}"), "y"))).collect();
        let capped = json_of(&stream.update(&json!({"sessionUpdate": "tool_call_update", "toolCallId": "edit-3",
            "status": "completed", "content": many})));
        let changes = capped[0]["tool"]["changes"].as_array().unwrap();
        assert_eq!(changes.len(), MAX_EDITS);
        assert_eq!(changes[0], json!({"path": "big", "kind": {"type": "update"}, "diff": OMITTED_DIFF}));
        assert_eq!(changes[1]["diff"], "-a\n+y");
    }

    #[test]
    fn c3a_s2_the_turn_s_usage_is_told_from_the_updates_and_the_reply() {
        let usage = json!({"inputTokens": 100, "outputTokens": 20, "cachedReadTokens": 40, "thoughtTokens": 5, "totalTokens": 125});
        let mut stream = TurnStream::new();
        stream.update(&json!({"sessionUpdate": "usage_update", "used": 900, "size": 5000}));
        stream.update(&json!({"sessionUpdate": "usage_update", "used": 1000, "size": 6000}));
        let done = json_of(&stream.finish(Some("end_turn"), Some(&usage)));
        assert_eq!(done[0], json!({"kind": "tokenUsage", "usage": {
            "total": {"totalTokens": "1000", "inputTokens": null, "cachedInputTokens": null, "outputTokens": null, "reasoningOutputTokens": null},
            "last": {"totalTokens": "125", "inputTokens": "100", "cachedInputTokens": "40", "outputTokens": "20", "reasoningOutputTokens": "5"},
            "modelContextWindow": "6000"}}));
        assert_eq!(done[1], json!({"kind": "turnCompleted", "status": "completed"}));
        // No update came: the reply's total stands in, and there is no window.
        let bare = json_of(&TurnStream::new().finish(Some("end_turn"), Some(&usage)));
        assert_eq!(bare[0]["usage"]["total"]["totalTokens"], "125");
        assert_eq!(bare[0]["usage"]["modelContextWindow"], Value::Null);
        // No total anywhere, or a reply that is not an object: no usage notice.
        assert_eq!(kinds(&TurnStream::new().finish(Some("end_turn"), Some(&json!({"inputTokens": 1})))), ["turnCompleted"]);
        assert_eq!(kinds(&TurnStream::new().finish(Some("end_turn"), Some(&json!("x")))), ["turnCompleted"]);
        assert_eq!(kinds(&TurnStream::new().finish(Some("end_turn"), None)), ["turnCompleted"]);
        // Without a total of its own, the reply's breakdown adds up input and output.
        let mut sums = TurnStream::new();
        sums.update(&json!({"sessionUpdate": "usage_update", "used": 7, "size": 9}));
        let summed = json_of(&sums.finish(None, Some(&json!({"inputTokens": 3, "outputTokens": 4}))));
        assert_eq!(summed[0]["usage"]["last"]["totalTokens"], "7");
        assert_eq!(summed[1], json!({"kind": "turnCompleted", "status": "failed"}));
    }

    // ---- the conversation outside a turn ----

    #[test]
    fn c3a_s2_the_commands_the_agent_lists_are_the_port_s_own() {
        let rows = rows(GEMINI_REJECT);
        let update = update_of(&rows, "available_commands_update");
        let listed = update["availableCommands"].as_array().unwrap().len();
        assert!(listed > 3);
        let notices = Session::default().update(&update);
        assert_eq!(kinds(&notices), ["slashCommands"]);
        let values = json_of(&notices);
        let commands = values[0]["commands"].as_array().unwrap();
        assert_eq!(commands.len(), listed);
        assert_eq!(commands[0], json!({"name": update["availableCommands"][0]["name"], "description": update["availableCommands"][0]["description"], "source": "port"}));
        assert!(commands.iter().all(|command| command["source"] == "port"));
        // An empty list is a list; a nameless entry is left out.
        let mut session = Session::default();
        assert_eq!(json_of(&session.update(&json!({"sessionUpdate": "available_commands_update", "availableCommands": []})))[0]["commands"], json!([]));
        assert_eq!(json_of(&session.update(&json!({"sessionUpdate": "available_commands_update", "availableCommands": [{"name": ""}, {"name": "a"}]})))[0]["commands"],
            json!([{"name": "a", "description": null, "source": "port"}]));
    }

    #[test]
    fn c3a_s2_the_model_and_effort_choices_come_from_the_config_options() {
        let rows = rows(GEMINI_BASIC);
        let update = update_of(&rows, "config_option_update");
        let options = update["configOptions"].as_array().unwrap();
        let model = options.iter().find(|option| option["category"] == "model").unwrap();
        let level = options.iter().find(|option| option["category"] == "thought_level").unwrap();
        let ids: Vec<&str> = model["options"].as_array().unwrap().iter().map(|option| option["value"].as_str().unwrap()).collect();
        assert_eq!(ids.len(), 11);
        let notices = Session::default().update(&update);
        assert_eq!(kinds(&notices), ["modelsAvailable", "configurationChanged"]);
        let values = json_of(&notices);
        let models = values[0]["models"].as_array().unwrap();
        assert_eq!(models.iter().map(|entry| entry["id"].as_str().unwrap()).collect::<Vec<_>>(), ids);
        assert_eq!(models[0], json!({"id": "gemini-4-neon", "name": "Gemini 4 Neon", "efforts": ["low", "medium", "high", "xhigh"], "defaultEffort": "high"}));
        assert_eq!(level["currentValue"], "high");
        assert_eq!(values[1]["configuration"]["effective"], json!({"model": "gemini-4-neon", "effort": "high", "mode": "default"}));
        assert_eq!(values[1]["configuration"]["requested"], json!({"model": null, "effort": null, "mode": null}));
        // The reply to `session/set_config_option` has the same options; nothing changed, so only the list again.
        let mut session = Session::default();
        session.update(&update);
        let set = session.reply(&result_of(&rows, 4));
        assert_eq!(kinds(&set), ["modelsAvailable"]);
    }

    #[test]
    fn c3a_s2_a_new_conversation_s_reply_lists_the_models_and_what_is_in_effect() {
        let reply = result_of(&rows(GEMINI_REJECT), 2);
        let mut session = Session::default();
        let notices = session.reply(&reply);
        assert_eq!(kinds(&notices), ["modelsAvailable", "configurationChanged"]);
        let values = json_of(&notices);
        let raw: Vec<&str> = reply["configOptions"][0]["options"].as_array().unwrap().iter().map(|option| option["value"].as_str().unwrap()).collect();
        assert_eq!(raw.len(), 8);
        assert_eq!(values[0]["models"].as_array().unwrap().iter().map(|entry| entry["id"].as_str().unwrap()).collect::<Vec<_>>(), raw);
        assert_eq!(values[1]["configuration"]["effective"], json!({"model": "gemini-4-neon", "effort": "high", "mode": "default"}));
        // The same reply again changes nothing in effect.
        assert_eq!(kinds(&session.reply(&reply)), ["modelsAvailable"]);
        // Without config options, the reply's own `models` and `modes` are what there is.
        let mut plain = reply.clone();
        plain.as_object_mut().unwrap().remove("configOptions");
        let listed = plain["models"]["availableModels"].as_array().unwrap().len();
        assert!(listed >= 10, "{listed}");
        let notices = Session::default().reply(&plain);
        assert_eq!(kinds(&notices), ["modelsAvailable", "configurationChanged"]);
        let values = json_of(&notices);
        assert_eq!(values[0]["models"].as_array().unwrap().len(), listed);
        assert_eq!(values[0]["models"][0], json!({"id": "gemini-4-neon-high", "name": "Gemini 4 Neon (High)", "efforts": [], "defaultEffort": null}));
        assert_eq!(values[1]["configuration"]["effective"], json!({"model": "gemini-4-neon-high", "effort": null, "mode": "default"}));
        // Grok's models carry their efforts in `_meta`; the one marked default is the default.
        let grok = result_of(&rows(GROK_BASIC), 1);
        let notices = json_of(&Session::default().reply(&json!({"models": grok["_meta"]["modelState"]})));
        assert_eq!(notices[0]["models"], json!([
            {"id": "grok-4.6", "name": "Grok 4.6", "efforts": ["xhigh", "high", "medium", "low"], "defaultEffort": "high"},
            {"id": "grok-4.5", "name": "Grok 4.5", "efforts": ["high", "medium", "low"], "defaultEffort": "high"}]));
        assert_eq!(notices[1]["configuration"]["effective"]["model"], "grok-4.6");
        // Nothing to tell: no notice.
        assert!(Session::default().reply(&json!({"sessionId": "s"})).is_empty());
    }

    #[test]
    fn c3a_s2_a_change_of_mode_keeps_the_model_and_effort_and_a_repeat_says_nothing() {
        let mut session = Session::default();
        session.reply(&result_of(&rows(GEMINI_REJECT), 2));
        let plan = json!({"sessionUpdate": "current_mode_update", "currentModeId": "plan"});
        let notices = json_of(&session.update(&plan));
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0]["kind"], "configurationChanged");
        assert_eq!(notices[0]["configuration"]["effective"], json!({"model": "gemini-4-neon", "effort": "high", "mode": "plan"}));
        assert!(session.update(&plan).is_empty());
        assert!(session.update(&json!({"sessionUpdate": "current_mode_update"})).is_empty());
    }

    #[test]
    fn c3a_s2_the_usage_update_is_the_context_used_and_its_size() {
        let rows = rows(GEMINI_REJECT);
        let update = rows.iter().filter(|row| row.message["params"]["update"]["sessionUpdate"] == "usage_update")
            .map(|row| row.message["params"]["update"].clone()).last().unwrap();
        assert_eq!(update["used"], 14300);
        let notices = json_of(&Session::default().update(&update));
        assert_eq!(notices, [json!({"kind": "tokenUsage", "usage": {
            "total": {"totalTokens": "14300", "inputTokens": null, "cachedInputTokens": null, "outputTokens": null, "reasoningOutputTokens": null},
            "last": null, "modelContextWindow": "1048576"}})]);
        assert!(Session::default().update(&json!({"sessionUpdate": "usage_update"})).is_empty());
        // The agent's own title for the conversation, and anything not known, say nothing.
        assert!(Session::default().update(&update_of(&rows, "session_info_update")).is_empty());
        assert!(Session::default().update(&json!({"sessionUpdate": "something_new"})).is_empty());
        assert!(Session::default().update(&json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "x"}})).is_empty());
    }

    // ---- Grok and errors ----

    #[test]
    fn c3a_s2_grok_s_setup_phases_are_read_in_order() {
        let rows = rows(GROK_BASIC);
        let phases: Vec<Setup> = rows.iter().filter(|row| row.message["method"] == "_x.ai/session/setup")
            .map(|row| grok_setup("_x.ai/session/setup", &row.message["params"]).expect("a setup notice")).collect();
        assert_eq!(phases.iter().map(|setup| setup.phase.as_str()).collect::<Vec<_>>(),
            ["auth", "resolve_workspace", "folder_trust", "plugin_registry", "mcp_merge", "persistence_init", "spawn_session_actor"]);
        assert!(phases.iter().all(|setup| setup.method == "session/new"));
        assert!(phases[..5].iter().all(|setup| setup.session_id.is_none()));
        assert!(phases[5..].iter().all(|setup| setup.session_id.is_some()));
        assert!(grok_setup("_x.ai/session/update", &rows[3].message["params"]).is_none());
        assert!(grok_setup("_x.ai/session/setup", &json!({"method": "session/new"})).is_none());
        // The other recorded Grok exchange has the same seven.
        assert_eq!(GROK_ADDENDUM.matches("_x.ai/session/setup").count(), 7);
    }

    #[test]
    fn c3a_s2_not_signed_in_is_told_from_the_other_errors() {
        for text in [GROK_BASIC, GROK_ADDENDUM] {
            let rows = rows(text);
            let error = &rows.iter().find(|row| row.message.get("error").is_some()).unwrap().message["error"];
            assert!(auth_required(error));
            assert_eq!(error["code"], -32000);
        }
        let boot = rows(GEMINI_BOOT_FAILED);
        let failed = &boot.iter().find(|row| row.message.get("error").is_some()).unwrap().message["error"];
        assert!(!auth_required(failed));
        assert!(!auth_required(&json!({"code": -32000, "message": "something else"})));
        assert!(!auth_required(&json!({"code": -32603, "message": "Authentication required"})));
        assert!(!auth_required(&json!({"message": "Authentication required"})));
        assert!(auth_required(&json!({"code": -32000, "message": "authentication required: sign in"})));
        // Any error is a notice with its words and code.
        assert_eq!(serde_json::to_value(error_notice(failed)).unwrap(), json!({"kind": "error", "message": failed["message"], "code": "-32603", "willRetry": false}));
        assert_eq!(serde_json::to_value(error_notice(&json!({"message": "x"}))).unwrap(), json!({"kind": "error", "message": "x", "code": null, "willRetry": false}));
        assert_eq!(serde_json::to_value(error_notice(&json!({"code": 5}))).unwrap()["message"], "ACP error");
        assert_eq!(AUTH_REQUIRED_CODE, -32000);
    }

    #[test]
    fn c3a_s2_grok_s_turn_end_is_read_and_a_background_wake_is_not_one() {
        let end = |method: &str, update: Value| grok_turn_end(method, &json!({"sessionId": "grok-session", "update": update}));
        for method in ["_x.ai/session/update", "x.ai/session_notification", "_x.ai/session_notification"] {
            let found = end(method, json!({"sessionUpdate": "turn_completed", "prompt_id": "p-1", "stop_reason": "end_turn"})).expect(method);
            assert_eq!(found, GrokTurnEnd { session_id: "grok-session".into(), prompt_id: "p-1".into(), stop_reason: Some("end_turn".into()) });
        }
        let camel = end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed", "promptId": "p-2", "stopReason": "cancelled"})).unwrap();
        assert_eq!((camel.prompt_id.as_str(), camel.stop_reason.as_deref()), ("p-2", Some("cancelled")));
        assert_eq!(end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed", "prompt_id": "p-3"})).unwrap().stop_reason, None);
        // A wake of a background command, a turn end that names no prompt, another kind of update, another method.
        assert!(end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed", "prompt_id": "task-completed-9"})).is_none());
        assert!(end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed", "promptId": "task-completed-"})).is_none());
        assert!(end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed"})).is_none());
        assert!(end("_x.ai/session/update", json!({"sessionUpdate": "turn_completed", "prompt_id": ""})).is_none());
        assert!(end("_x.ai/session/update", json!({"sessionUpdate": "agent_message_chunk", "prompt_id": "p-1"})).is_none());
        assert!(end("session/update", json!({"sessionUpdate": "turn_completed", "prompt_id": "p-1"})).is_none());
        assert!(grok_turn_end("_x.ai/session/update", &json!({"update": {"sessionUpdate": "turn_completed", "prompt_id": "p-1"}})).is_none());
        // What a prompt that ends like this finishes as.
        assert_eq!(stop_status(camel.stop_reason.as_deref()), "interrupted");
    }
}
