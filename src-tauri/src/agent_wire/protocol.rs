use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Display;
use uuid::Uuid;

pub(super) fn decimal<T: Display, S: Serializer>(value: &T, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(value)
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
    pub turn_id: String,
    #[serde(serialize_with = "decimal")]
    pub position: u64,
    #[serde(serialize_with = "decimal")]
    pub sequence: u64,
    pub role: Role,
    pub text: String,
    pub completed: bool,
    pub truncated: bool,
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
    // Reserved by the common contract. Codex 0.171.0 does not advertise this list.
    #[allow(dead_code)]
    SlashCommands {
        commands: Vec<String>,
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
    },
    TurnStarted,
    TurnCompleted {
        status: String,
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

#[derive(Clone, Debug, Deserialize, Serialize)]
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
    pub last: TokenBreakdown,
    #[serde(serialize_with = "optional_decimal")]
    pub model_context_window: Option<u64>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TokenBreakdown {
    #[serde(serialize_with = "decimal")]
    pub total_tokens: u64,
    #[serde(serialize_with = "decimal")]
    pub input_tokens: u64,
    #[serde(serialize_with = "decimal")]
    pub cached_input_tokens: u64,
    #[serde(serialize_with = "decimal")]
    pub output_tokens: u64,
    #[serde(serialize_with = "decimal")]
    pub reasoning_output_tokens: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RateLimits {
    pub limit_id: Option<String>,
    pub limit_name: Option<String>,
    pub primary: Option<RateLimitWindow>,
    pub secondary: Option<RateLimitWindow>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RateLimitWindow {
    pub used_percent: f64,
    #[serde(serialize_with = "optional_decimal")]
    pub window_duration_mins: Option<u64>,
    #[serde(serialize_with = "optional_decimal")]
    pub resets_at: Option<i64>,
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
        can_accept: bool,
    },
    FileApproval {
        changes: Vec<FileEdit>,
        reason: Option<String>,
        grant_root: Option<String>,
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
