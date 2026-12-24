//! What mycmux sends to Codex's app-server and how it sorts what comes back, by name (DESIGN-C3
//! §3.3; C3g step 5). The method names and params are those C2 wrote in `direct.rs`, `rpc.rs` and
//! `default_account.rs`: moved here, not changed. The bodies' shapes are `codex_schema`'s (OpenAI's
//! generated schema, kept apart from mycmux's own rules).

use super::codex_schema as schema;
use super::protocol::Preferences;
use serde_json::{json, Value};
use std::path::Path;
use uuid::Uuid;

/// The app-server version verified with mycmux. Other versions show a warning on the approval
/// card. All versions require the same full validation of the request and any associated edits.
pub(super) const VERIFIED_VERSION: &str = "0.177.4";

/// A request: its method and its params.
pub(super) type Call = (&'static str, Value);

/// The requests whose reply is still taken after their caller stopped waiting: the thread or turn
/// they change may have changed.
pub(super) const RETAINED_AFTER_TIMEOUT: [&str; 6] =
    ["thread/start", "thread/resume", "thread/unsubscribe", "turn/start", "turn/steer", "turn/interrupt"];

/// The most threads one `thread/loaded/list` page holds.
pub(super) const LOADED_PAGE: usize = 100;

pub(super) fn verified_version(version: Option<&str>) -> bool {
    version == Some(VERIFIED_VERSION)
}

/// Check the exact envelope on approvals, file starts and previews.
/// The transport has already checked the method, ID, jsonrpc version and params type.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ApprovalEnvelope {
    Plain,
    EmittedAt(i64),
    Invalid,
}

pub(crate) fn approval_envelope(frame: &Value) -> ApprovalEnvelope {
    use ApprovalEnvelope::*;
    let notification = match frame["method"].as_str() {
        Some("item/commandExecution/requestApproval" | "item/fileChange/requestApproval") => false,
        Some("item/fileChange/patchUpdated") => true,
        Some("item/started") if frame["params"]["item"]["type"] == "fileChange" => true,
        _ => return Plain,
    };
    let Some(fields) = frame.as_object() else { return Invalid; };
    for (key, value) in fields {
        match key.as_str() {
            "method" | "params" | "jsonrpc" => {}
            "id" if !notification => {}
            "trace" if !notification && value.is_null() => {}
            "emittedAtMs" if notification => {}
            _ => return Invalid,
        }
    }
    match fields.get("emittedAtMs") {
        Some(ms) => ms.as_i64().map(EmittedAt).unwrap_or(Invalid),
        None => Plain,
    }
}

/// The handshake's request; the `initialized` notification follows its reply.
pub(super) fn initialize() -> Call {
    ("initialize", schema::initialize_params())
}

pub(super) fn initialized() -> Value {
    json!({"method":"initialized"})
}

/// The version in the handshake's reply: the first word of `userAgent`, after its last `/`.
pub(super) fn version(initialize_reply: &Value) -> Option<String> {
    initialize_reply["userAgent"].as_str().and_then(|agent| agent.split_ascii_whitespace().next())
        .and_then(|entry| entry.rsplit_once('/')).map(|(_, version)| version.to_owned())
}

/// The signed-in account, without refreshing its token.
pub(super) fn account_read() -> Call {
    ("account/read", json!({"refreshToken": false}))
}

/// Opens a new thread, or resumes the one given.
pub(super) fn open(thread: Option<Uuid>, cwd: &Path, model: Option<&str>) -> Call {
    let method = if thread.is_some() { "thread/resume" } else { "thread/start" };
    let mut params = json!({ "cwd": cwd, "model": model });
    if let Some(thread) = thread {
        params["threadId"] = json!(thread);
        // History is read from the rollout. Returning it here can exceed the
        // 16 MiB frame limit and disconnect every tab sharing this child.
        params["excludeTurns"] = json!(true);
    }
    (method, params)
}

pub(super) fn start_turn(thread: &str, text: &str, choices: &Preferences, model: Option<&str>) -> Call {
    ("turn/start", schema::turn_params(thread, text, choices, model))
}

pub(super) fn steer(thread: &str, turn: &str, text: &str) -> Call {
    ("turn/steer", json!({"threadId":thread, "expectedTurnId":turn, "input":schema::text_input(text)}))
}

pub(super) fn interrupt(thread: &str, turn: &str) -> Call {
    ("turn/interrupt", json!({"threadId":thread, "turnId":turn}))
}

pub(super) fn unsubscribe(thread: &str) -> Call {
    ("thread/unsubscribe", json!({"threadId":thread}))
}

pub(super) fn loaded_list(cursor: Option<&str>) -> Call {
    ("thread/loaded/list", json!({"cursor":cursor,"limit":LOADED_PAGE}))
}

/// The notifications the conversation code treats apart; everything else is a stream notice
/// (`codex_schema::stream_notice`).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Inbound {
    RateLimits,
    Resolved,
    TurnStarted,
    TurnCompleted,
    Item { completed: bool },
    Stream,
}

pub(super) fn inbound(method: &str) -> Inbound {
    match method {
        "account/rateLimits/updated" => Inbound::RateLimits,
        "serverRequest/resolved" => Inbound::Resolved,
        "turn/started" => Inbound::TurnStarted,
        "turn/completed" => Inbound::TurnCompleted,
        "item/started" => Inbound::Item { completed: false },
        "item/completed" => Inbound::Item { completed: true },
        _ => Inbound::Stream,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resume_skips_historical_turns_in_the_reply_only() {
        let cwd = std::env::temp_dir();
        let thread = Uuid::new_v4();
        for model in [None, Some("fixture-model")] {
            let (method, params) = open(Some(thread), &cwd, model);
            assert_eq!(method, "thread/resume");
            assert_eq!(params["threadId"], json!(thread));
            assert_eq!(params["excludeTurns"], true);
            assert!(open(None, &cwd, model).1.get("excludeTurns").is_none());
        }
    }

    #[test]
    fn c3g_the_requests_are_as_c2_wrote_them_except_for_resume_history() {
        // Copied from 72f08a0c6 (direct.rs, default_account.rs), where they were written inline.
        let cwd = std::env::temp_dir();
        let thread = Uuid::parse_str("6f1c2c43-6d1b-4d58-9a8e-0b3a2a1d9c11").unwrap();
        assert_eq!(initialize(), ("initialize", schema::initialize_params()));
        assert_eq!(initialized(), json!({"method":"initialized"}));
        assert_eq!(account_read(), ("account/read", json!({"refreshToken": false})));
        assert_eq!(open(None, &cwd, Some("fixture-model")), ("thread/start", json!({ "cwd": cwd, "model": "fixture-model" })));
        assert_eq!(open(None, &cwd, None), ("thread/start", json!({ "cwd": cwd, "model": null })));
        let mut resumed = json!({ "cwd": cwd, "model": "fixture-model" });
        resumed["threadId"] = json!(thread);
        resumed["excludeTurns"] = json!(true);
        assert_eq!(open(Some(thread), &cwd, Some("fixture-model")), ("thread/resume", resumed));
        assert_eq!(open(Some(thread), &cwd, None).1["threadId"], "6f1c2c43-6d1b-4d58-9a8e-0b3a2a1d9c11");
        let choices = Preferences { model: Some("fixture-model".into()), effort: Some("high".into()), mode: None };
        assert_eq!(start_turn("sample-thread", "hello", &choices, Some("other-model")),
            ("turn/start", schema::turn_params("sample-thread", "hello", &choices, Some("other-model"))));
        assert_eq!(steer("sample-thread", "sample-turn", "more"), ("turn/steer", json!({
            "threadId":"sample-thread", "expectedTurnId":"sample-turn", "input":schema::text_input("more"),
        })));
        assert_eq!(interrupt("sample-thread", "sample-turn"),
            ("turn/interrupt", json!({"threadId":"sample-thread", "turnId":"sample-turn"})));
        assert_eq!(unsubscribe("sample-thread"), ("thread/unsubscribe", json!({"threadId":"sample-thread"})));
        assert_eq!(loaded_list(None), ("thread/loaded/list", json!({"cursor":null,"limit":100})));
        assert_eq!(loaded_list(Some("next")), ("thread/loaded/list", json!({"cursor":"next","limit":100})));
    }

    #[test]
    fn c3g_the_version_is_read_from_the_user_agent_and_only_0_177_4_is_verified() {
        assert_eq!(version(&json!({"userAgent":"codex_cli_rs/0.171.0 (Windows 10.0.26300; x86_64) mycmux/0.90"})).as_deref(), Some("0.171.0"));
        assert_eq!(version(&json!({"userAgent":"codex_cli_rs/0.172.0"})).as_deref(), Some("0.172.0"));
        // The last `/` of the first word, as C2 read it.
        assert_eq!(version(&json!({"userAgent":"vendor/codex_cli_rs/0.171.0 (sample)"})).as_deref(), Some("0.171.0"));
        assert_eq!(version(&json!({"userAgent":"codex_cli_rs"})), None);
        assert_eq!(version(&json!({})), None);
        assert!(verified_version(Some("0.177.4")));
        assert!(!verified_version(Some("0.171.0")));
        assert!(!verified_version(Some("0.172.0")));
        assert!(!verified_version(Some("0.177")));
        assert!(!verified_version(None));
    }

    #[test]
    fn c3g_the_notifications_are_sorted_as_c2_sorted_them() {
        assert_eq!(inbound("account/rateLimits/updated"), Inbound::RateLimits);
        assert_eq!(inbound("serverRequest/resolved"), Inbound::Resolved);
        assert_eq!(inbound("turn/started"), Inbound::TurnStarted);
        assert_eq!(inbound("turn/completed"), Inbound::TurnCompleted);
        assert_eq!(inbound("item/started"), Inbound::Item { completed: false });
        assert_eq!(inbound("item/completed"), Inbound::Item { completed: true });
        for other in ["item/agentMessage/delta", "thread/tokenUsage/updated", "turn/plan/updated", "thread/compacted", ""] {
            assert_eq!(inbound(other), Inbound::Stream, "{other}");
        }
    }

    #[test]
    fn c3g_the_six_requests_that_change_a_thread_or_turn_are_kept_after_a_timeout() {
        let mut kept = RETAINED_AFTER_TIMEOUT.to_vec();
        kept.sort_unstable();
        assert_eq!(kept, ["thread/resume", "thread/start", "thread/unsubscribe", "turn/interrupt", "turn/start", "turn/steer"]);
        for asked in [initialize().0, account_read().0, loaded_list(None).0] {
            assert!(!RETAINED_AFTER_TIMEOUT.contains(&asked), "{asked}");
        }
    }
}
