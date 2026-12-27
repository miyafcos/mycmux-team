//! What one hook says, and how it reaches the conversation's seat.
//!
//! Names, numbers and times only: a prompt, a command, a description of work or
//! a reply never gets this far.

use serde_json::{Map, Value};

use crate::session_state::seat_event::{SeatEvent, SeatHook};
use crate::session_state::seat_hub::{ConversationKey, SeatHub};

/// The hook helper's limits are tighter; this only keeps a bad sender small.
const NAME_MAX_BYTES: usize = 128;

/// What the receiver tells the seat hub.
#[derive(Debug, Clone, PartialEq)]
pub(super) enum ForSeat {
    /// The conversation the tab's mapping has just accepted.
    Conversation(ConversationKey),
    /// One hook of a checked sender, the refused ones included.
    /// `conversation_id` is `None` for a subagent's: the id it sends can be its
    /// own, and what it says concerns the tab's conversation.
    Hook { conversation_id: Option<String>, hook: SeatHook },
}

pub(super) fn deliver(hub: &SeatHub, terminal_session_id: &str, message: ForSeat) {
    match message {
        ForSeat::Conversation(conversation) => hub.bind(terminal_session_id, conversation),
        ForSeat::Hook { conversation_id, hook } => {
            hub.send(terminal_session_id, conversation_id.as_deref(), SeatEvent::Hook(hook));
        }
    }
}

/// Absent unless the helper could tell; `null` when nothing is scheduled.
fn read_resume_at(object: &Map<String, Value>) -> Option<Option<i64>> {
    match object.get("resume_at")? {
        Value::Null => Some(None),
        value => value.as_i64().map(Some),
    }
}

/// The extra fields of a hook body. They are all optional, and a value of the
/// wrong shape is left out. `event` is empty when the helper named no hook.
pub(super) fn read_hook(object: &Map<String, Value>, agent_id: Option<String>) -> SeatHook {
    let name = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.is_empty() && text.len() <= NAME_MAX_BYTES)
            .map(str::to_string)
    };
    let text = |key: &str| object.get(key).and_then(name);
    SeatHook {
        event: text("hook").unwrap_or_default(),
        fired_at: object.get("fired_at").and_then(Value::as_i64),
        agent_id,
        tool_name: text("tool_name"),
        tool_use_id: text("tool_use_id"),
        tool_key: text("tool_key"),
        notification_type: text("notification_type"),
        reason: text("reason"),
        // Only work not yet over counts. A missing list stays `None`.
        background_tasks: object.get("background_tasks").and_then(Value::as_array).map(|tasks| {
            tasks
                .iter()
                .filter(|task| task.get("running").and_then(Value::as_bool) == Some(true))
                .filter_map(|task| task.get("type").and_then(name))
                .collect()
        }),
        resume_at: read_resume_at(object),
        cron_runs: object.get("cron_runs").and_then(Value::as_array).and_then(|runs| {
            runs.iter().map(|pair| {
                let id = pair.get(0)?.as_str().filter(|id| id.len() <= NAME_MAX_BYTES)?;
                Some((id.to_string(), pair.get(1)?.as_i64()?))
            }).collect()
        }),
    }
}
