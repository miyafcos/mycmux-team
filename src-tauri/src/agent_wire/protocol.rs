use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Display;
use uuid::Uuid;

/// Only a locally published addition has this identity and no turn. CLI ids,
/// including user messages of other ports, must not act as an addition.
pub(super) fn claude_addition_id(item: &str) -> Option<Uuid> {
    let raw = item.strip_prefix("claude-add-")?;
    let id = Uuid::parse_str(raw).ok()?;
    (!id.is_nil() && id.to_string() == raw).then_some(id)
}

pub(super) fn decimal<T: Display, S: Serializer>(value: &T, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(value)
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn optional_decimal<T: Display, S: Serializer>(value: &Option<T>, serializer: S) -> Result<S::Ok, S::Error> {
    value.as_ref().map(ToString::to_string).serialize(serializer)
}

fn javascript_value(value: &Value) -> Value {
    const EXACT_INTEGER: u64 = (1 << 53) - 1;
    match value {
        Value::Number(number) if number.as_u64().is_some_and(|value| value > EXACT_INTEGER)
            || number.as_i64().is_some_and(|value| value.unsigned_abs() > EXACT_INTEGER) =>
        {
            Value::String(number.to_string())
        }
        Value::Array(elements) => Value::Array(elements.iter().map(javascript_value).collect()),
        Value::Object(fields) => Value::Object(fields.iter().map(|(key, value)| {
            (key.clone(), javascript_value(value))
        }).collect()),
        _ => value.clone(),
    }
}

fn javascript_json<S: Serializer>(value: &Value, serializer: S) -> Result<S::Ok, S::Error> {
    javascript_value(value).serialize(serializer)
}

fn optional_javascript_json<S: Serializer>(value: &Option<Value>, serializer: S) -> Result<S::Ok, S::Error> {
    value.as_ref().map(javascript_value).serialize(serializer)
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationRef {
    pub generation: Uuid,
    pub subscription_id: Uuid,
    pub tab_id: Uuid,
    pub thread_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StopScope {
    pub generation: Uuid,
    pub conversations: Vec<ConversationRef>,
    pub opening_tabs: Vec<Uuid>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Preferences {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<Mode>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Mode {
    Default,
    Plan,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Configuration {
    pub requested: Preferences,
    pub effective: ModelSettings,
    pub source: Option<&'static str>,
    pub observed_turn_id: Option<String>,
    pub request_state: Option<SendState>,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SendState {
    Sending,
    Accepted,
    Rejected,
    Unknown,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelSettings {
    pub model: Option<String>,
    pub effort: Option<String>,
    pub mode: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct OpenRequest {
    pub tab_id: Uuid,
    pub cwd: String,
    pub thread_id: Option<String>,
    pub model: Option<String>,
    pub account_id: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SendRequest {
    pub conversation: ConversationRef,
    pub operation_id: String,
    pub text: String,
    #[serde(default)]
    pub preferences: Preferences,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TurnReceipt {
    pub turn_id: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationStatus {
    pub conversation: ConversationRef,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub no_approval: Option<bool>,
    pub cwd: String,
    pub configuration: Configuration,
    pub activity: Activity,
    pub active_turn_id: Option<String>,
    pub last_turn: Option<FinishedTurn>,
    pub pending: Vec<Interaction>,
    pub token_usage: Option<TokenUsage>,
    #[serde(serialize_with = "decimal")]
    pub sequence: u64,
    pub snapshot_text: Vec<SnapshotText>,
    pub snapshot_notices: Vec<Event>,
    pub snapshot_omitted: bool,
    pub replay: Option<Vec<Event>>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SnapshotText {
    pub item_id: String,
    pub turn_id: Option<String>,
    #[serde(serialize_with = "decimal")]
    pub position: u64,
    #[serde(serialize_with = "decimal")]
    pub sequence: u64,
    pub role: Role,
    pub text: String,
    pub completed: bool,
    pub truncated: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub cancelled: bool,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Activity {
    Ready,
    Sending,
    Turning,
    AwaitingAnswer,
    Closing,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FinishedTurn {
    pub turn_id: String,
    pub status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Event {
    pub generation: Uuid,
    pub subscription_id: Option<Uuid>,
    #[serde(serialize_with = "decimal")]
    pub sequence: u64,
    pub thread_id: Option<String>,
    pub turn_id: Option<String>,
    /// The notice is part of a replay (`session/load`, DESIGN-C3 §3.3, D26): the screen draws it at once, with no
    /// light or sound of a live notice, and it is not written to the transcript again.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub replay: bool,
    #[serde(flatten)]
    pub notice: Notice,
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Notice {
    MessageStarted {
        item_id: String,
        role: Role,
    },
    MessageDelta {
        item_id: String,
        text: String,
    },
    MessageCompleted {
        item_id: String,
        role: Role,
        text: String,
        // The full text is empty on purpose and replaces what was shown (C3f1 review F1A-03). An empty
        // `text` without this means the completion carried no text: what was shown stays.
        #[serde(skip_serializing_if = "is_false")]
        cleared: bool,
    },
    /// The child confirmed it removed this queued user message.
    MessageCancelled {
        item_id: String,
    },
    Reasoning {
        item_id: String,
        text: String,
        summary: bool,
        completed: bool,
    },
    Plan {
        item_id: Option<String>,
        text: Option<String>,
        steps: Vec<PlanStep>,
        completed: bool,
    },
    ToolStarted {
        item_id: String,
        tool: Tool,
    },
    ToolCompleted {
        item_id: String,
        tool: Tool,
    },
    /// Standalone status text, outside tool details.
    Information {
        item_id: String,
        message: String,
    },
    ToolProgress {
        item_id: String,
        message: String,
    },
    CommandOutput {
        item_id: String,
        text: String,
    },
    FileChange {
        item_id: Option<String>,
        #[serde(skip)]
        emitted_at_ms: Option<i64>,
        changes: Vec<FileEdit>,
        output: Option<String>,
    },
    PlanDelta {
        item_id: String,
        text: String,
    },
    FileOutputDelta {
        item_id: String,
        text: String,
    },
    Subagent {
        item_id: String,
        action: String,
        status: Option<String>,
        agents: Vec<String>,
    },
    Approval {
        request: Interaction,
    },
    Question {
        request: Interaction,
    },
    RequestResolved {
        request_id: Uuid,
        source: Option<AnswerSource>,
    },
    ConversationId,
    ConfigurationChanged {
        configuration: Configuration,
    },
    // Reserved by the common contract (DESIGN-C3 §3.3): the ACP and Claude ports send it (C3a, C3c).
    // Codex 0.171.0 does not advertise this list.
    SlashCommands {
        commands: Vec<SlashCommand>,
    },
    HookStarted {
        hook: Hook,
    },
    HookCompleted {
        hook: Hook,
    },
    ContextCompaction {
        item_id: Option<String>,
        completed: bool,
        // The summary, when the port gives one (Codex 0.171.0 does not).
        summary: Option<String>,
    },
    TurnStarted,
    TurnCompleted {
        status: String,
    },
    /// A private, agent-authored explanation for this turn. Display as plain text.
    AgentError {
        item_id: String,
        message: String,
    },
    Error {
        message: String,
        #[serde(serialize_with = "optional_decimal")]
        code: Option<i64>,
        will_retry: bool,
    },
    RateLimit {
        limits: RateLimits,
    },
    TokenUsage {
        usage: TokenUsage,
    },
    // DESIGN-C3 §3.3: the models the conversation may use, each with its effort choices. Each port
    // sends it from its model list (C3a, C3b, C3c).
    ModelsAvailable {
        models: Vec<ModelChoice>,
    },
    // DESIGN-C3 §3.3 (R2-025): the port's version is outside the range checked; the conversation still
    // runs. Codex keeps its own check (`verifiedVersion`, 0.171.0); the ACP and Claude ports send this.
    VersionUnverified {
        port: &'static str,
        version: String,
    },
    // C3a step 5 (5g, D27): a turn of Gemini or Grok has heard nothing for 120 seconds (`silent: true`; the
    // screen lets the person interrupt), or the child spoke again (`silent: false`). Codex never sends it.
    NoResponse {
        silent: bool,
    },
    // C3a step 6: the replay of a resumed conversation (`session/load`) has ended (the reply, the quiet or the cap), shown
    // once. `items` counts the replayed notices that carry a turn (named `acp-replay-<n>`); 0 leaves the saved
    // transcript shown. It changes the conversation's state only (nothing of it is written to the transcript).
    ReplayEnded {
        items: u64,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Role {
    User,
    Assistant,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlanStep {
    pub step: String,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileEdit {
    pub path: String,
    #[serde(serialize_with = "javascript_json")]
    pub kind: Value,
    pub diff: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Tool {
    pub name: String,
    pub status: Option<String>,
    pub command: Option<String>,
    /// Work row only. The expanded detail and approvals keep the original command.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_label: Option<String>,
    pub cwd: Option<String>,
    pub output: Option<String>,
    #[serde(serialize_with = "optional_decimal")]
    pub exit_code: Option<i64>,
    pub changes: Vec<FileEdit>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Hook {
    pub id: Option<String>,
    pub event_name: Option<String>,
    pub status: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenUsage {
    pub total: TokenBreakdown,
    pub last: Option<TokenBreakdown>,
    #[serde(serialize_with = "optional_decimal")]
    pub model_context_window: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenBreakdown {
    #[serde(serialize_with = "decimal")]
    pub total_tokens: u64,
    // DESIGN-C3 §3.3 (C3D-020): Codex's breakdown; other ports may give only the total.
    #[serde(serialize_with = "optional_decimal")]
    pub input_tokens: Option<u64>,
    #[serde(serialize_with = "optional_decimal")]
    pub cached_input_tokens: Option<u64>,
    #[serde(serialize_with = "optional_decimal")]
    pub output_tokens: Option<u64>,
    #[serde(serialize_with = "optional_decimal")]
    pub reasoning_output_tokens: Option<u64>,
}

/// DESIGN-C3 §3.3 (C3D-020): every port's rate limits in one shape: the limit's name and its windows,
/// each with its name, the share used and when it resets. `codex_schema` converts Codex's primary and
/// secondary windows.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RateLimits {
    pub name: Option<String>,
    pub windows: Vec<RateLimitWindow>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RateLimitWindow {
    pub name: Option<String>,
    pub used_percent: Option<f64>,
    #[serde(serialize_with = "optional_decimal")]
    pub window_minutes: Option<u64>,
    #[serde(serialize_with = "optional_decimal")]
    pub resets_at: Option<i64>,
}

/// One entry of `Notice::SlashCommands` (DESIGN-C3 §3.3, §5.2).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SlashCommand {
    pub name: String,
    pub description: Option<String>,
    pub source: CommandSource,
}

/// Where a command comes from: §5.2 lists the built-in ones, then the port's, then skills.
// `Builtin` and `Skill` are listed by the screen's own commands and by Claude's port (step 6, C3c); the
// ACP ports make `Port` only.
#[allow(dead_code)]
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum CommandSource {
    Builtin,
    Port,
    Skill,
}

/// One entry of `Notice::ModelsAvailable` (DESIGN-C3 §3.3, §5).
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ModelChoice {
    pub id: String,
    pub name: Option<String>,
    pub efforts: Vec<String>,
    pub default_effort: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Interaction {
    pub request_id: Uuid,
    pub item_id: String,
    pub needs_confirmation: bool,
    #[serde(flatten)]
    pub prompt: Prompt,
}

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Prompt {
    CommandApproval {
        command: Option<String>,
        cwd: Option<String>,
        reason: Option<String>,
        #[serde(serialize_with = "optional_javascript_json")]
        network_context: Option<Value>,
        #[serde(serialize_with = "optional_javascript_json")]
        additional_permissions: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none", serialize_with = "optional_javascript_json")]
        approval_details: Option<Value>,
        can_accept: bool,
    },
    FileApproval {
        changes: Vec<FileEdit>,
        reason: Option<String>,
        grant_root: Option<String>,
        // Whether the original Codex request itself was understood, before any patch arrived.
        #[serde(skip)]
        request_valid: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        patch_emitted_at_ms: Option<String>,
        can_accept: bool,
    },
    Question {
        questions: Vec<Question>,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Question {
    pub id: String,
    pub header: String,
    pub question: String,
    #[serde(default)]
    pub is_other: bool,
    #[serde(default)]
    pub is_secret: bool,
    // Only a validated Claude question can opt in. Incoming questions of
    // another port never acquire this capability by deserialization.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub multi_select: Option<bool>,
    // Claude attaches the request-wide reason only to its first question.
    #[serde(skip_deserializing, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub options: Option<Vec<QuestionOption>>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct QuestionOption {
    pub label: String,
    pub description: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Answer {
    Accept,
    Decline,
    Respond {
        answers: BTreeMap<String, Vec<String>>,
    },
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AnswerSource {
    LocalUi,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claude_cancelled_message_names_only_a_canonical_addition() {
        let id = Uuid::new_v4();
        let item_id = format!("claude-add-{id}");
        assert_eq!(claude_addition_id(&item_id), Some(id));
        assert_eq!(claude_addition_id(&id.to_string()), None);
        assert_eq!(claude_addition_id(&format!("claude-add-{}", id.simple())), None);
        assert_eq!(claude_addition_id(&format!("claude-add-{}", Uuid::nil())), None);
        assert_eq!(claude_addition_id("claude-add-no-id"), None);
        assert_eq!(serde_json::to_value(Notice::MessageCancelled { item_id: item_id.clone() }).unwrap(),
            json!({"kind":"messageCancelled", "itemId":item_id}));
    }

    #[test]
    fn c3g_the_widened_notices_serialize_in_the_shape_the_screen_reads() {
        // DESIGN-C3 §3.3 (C3D-020): the shapes `src/lib/agentWireTypes.ts` reads.
        let value = |notice: Notice| serde_json::to_value(notice).unwrap();
        assert_eq!(value(Notice::SlashCommands { commands: vec![
            SlashCommand { name: "review".into(), description: None, source: CommandSource::Skill },
            SlashCommand { name: "compact".into(), description: Some("要約".into()), source: CommandSource::Port },
            SlashCommand { name: "model".into(), description: None, source: CommandSource::Builtin },
        ] }), json!({"kind":"slashCommands","commands":[
            {"name":"review","description":null,"source":"skill"},
            {"name":"compact","description":"要約","source":"port"},
            {"name":"model","description":null,"source":"builtin"}]}));
        assert_eq!(value(Notice::ModelsAvailable { models: vec![ModelChoice {
            id: "sample-model".into(), name: Some("サンプル".into()), efforts: vec!["low".into(), "high".into()],
            default_effort: Some("high".into()),
        }] }), json!({"kind":"modelsAvailable","models":[
            {"id":"sample-model","name":"サンプル","efforts":["low","high"],"defaultEffort":"high"}]}));
        assert_eq!(value(Notice::VersionUnverified { port: "acp", version: "0.99.0".into() }),
            json!({"kind":"versionUnverified","port":"acp","version":"0.99.0"}));
        assert_eq!(value(Notice::ContextCompaction {
            item_id: Some("compact-1".into()), completed: true, summary: Some("ここまでの要約".into()),
        }), json!({"kind":"contextCompaction","itemId":"compact-1","completed":true,"summary":"ここまでの要約"}));
        assert_eq!(value(Notice::RateLimit { limits: RateLimits { name: None, windows: vec![RateLimitWindow {
            name: Some("five_hour".into()), used_percent: None, window_minutes: None, resets_at: Some(1_764_900_000),
        }] } }), json!({"kind":"rateLimit","limits":{"name":null,"windows":[
            {"name":"five_hour","usedPercent":null,"windowMinutes":null,"resetsAt":"1764900000"}]}}));
        assert_eq!(value(Notice::TokenUsage { usage: TokenUsage {
            total: TokenBreakdown { total_tokens: 7, input_tokens: None, cached_input_tokens: None,
                output_tokens: None, reasoning_output_tokens: None },
            last: None, model_context_window: Some(200_000),
        } }), json!({"kind":"tokenUsage","usage":{"total":{"totalTokens":"7","inputTokens":null,
            "cachedInputTokens":null,"outputTokens":null,"reasoningOutputTokens":null},
            "last":null,"modelContextWindow":"200000"}}));
    }
}
