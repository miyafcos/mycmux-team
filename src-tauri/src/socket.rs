use dashmap::DashMap;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    Arc,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::oneshot;

/// How long to wait for the frontend to answer a bridged socket request
/// before treating it as unresponsive. Without this bound, a frontend that
/// never calls `socket_response` (e.g. reloaded mid-request) leaks both the
/// spawned tokio task and its `pending_requests` entry forever.
const FRONTEND_RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
const STATUS_RECONCILE_INTERVAL: Duration = Duration::from_secs(90);

/// Every process on the machine can reach 127.0.0.1, so the loopback peer check
/// is not an authorization boundary — it only keeps the LAN out. Callers must
/// additionally prove they can read this process's token file, which lives next
/// to the port file. Regenerated on every start, so a token captured from an
/// earlier run cannot drive this one.
const SOCKET_TOKEN_FILE: &str = "mycmux.token";
/// Escape hatch for external consumers that have not been migrated yet.
const SOCKET_AUTH_ENV: &str = "MYCMUX_SOCKET_AUTH";
/// Rejected callers usually retry in a loop and diag.log rotates at 1 MiB, so
/// report at most one rejection per window and fold the rest into a count.
const REJECTION_LOG_INTERVAL_MS: u64 = 60_000;
const SOCKET_FRAME_MAX_BYTES: usize = 1024 * 1024;
const SOCKET_API_MAJOR: u64 = 1;
const SOCKET_API_MINOR: u64 = 0;

// Keep the frontend names in sync with SOCKET_COMMAND_NAMES in socketCommands.ts.
const FRONTEND_SOCKET_COMMAND_NAMES: &[&str] = &[
    "account.switch", "account.use_reset_ticket", "account.usage", "usage", "inbox.post", "workspace.list", "list_workspaces",
    "workspace.select", "select_workspace", "workspace.rename", "rename_workspace",
    "workspace.new", "new_workspace", "workspace.close", "close_workspace",
    "pane.list", "list_panes", "pane.list_all",
    "pane.live_tails", "live_tails", "list_all_panes",
    "pane.spawn", "pane.spawn_tab", "pane.declare_tab", "pane.launch_declared",
    "pane.start_tab", "pane.activate_tab", "pane.restore_activation", "pane.close_tab", "pane.close_tabs",
    "pane.rename_tab", "pane.send_text", "pane.read", "pane.screen", "pane.capture", "pane.move",
    "web.open", "web.list", "web.focus", "web.navigate", "web.wait",
    "web.eval", "web.snapshot", "web.find", "web.click", "web.type",
    "web.key", "web.scroll", "web.upload", "web.screenshot", "web.downloads",
    "web.dialogs", "web.read", "web.close", "web.push",
];
const RUST_SOCKET_COMMAND_NAMES: &[&str] = &[
    "system.version", "status.subscribe", "status.snapshot", "launch.issue_hook_cap",
    "app.open_paths", "app.activate", "session.state_view", "agent.hooks.status", "agent.capabilities",
    "agent_design.refresh", "app.reload_ui", "session.opened", "session.set_done",
];
#[cfg(feature = "e2e")]
const E2E_SOCKET_COMMAND_NAMES: &[&str] = &[
    "e2e.eval", "e2e.windows", "e2e.window", "e2e.menu_key", "e2e.terminate",
    "e2e.dialog", "e2e.snapshot",
];

fn system_version_payload() -> Value {
    let mut commands = RUST_SOCKET_COMMAND_NAMES.to_vec();
    commands.extend_from_slice(FRONTEND_SOCKET_COMMAND_NAMES);
    #[cfg(feature = "e2e")]
    commands.extend_from_slice(E2E_SOCKET_COMMAND_NAMES);
    serde_json::json!({
        "app_version": env!("CARGO_PKG_VERSION"),
        "api": {"major": SOCKET_API_MAJOR, "minor": SOCKET_API_MINOR},
        "status_protocol": crate::status_feed::STATUS_PROTOCOL_VERSION,
        "hook_protocol": {
            "major": crate::agent_state::HOOK_PROTOCOL_MAJOR,
            "minor": crate::agent_state::HOOK_PROTOCOL_MINOR,
        },
        "commands": commands,
        "capabilities": [
            "state_view.input_revision_nullable",
            "send.enter.single",
            "pane.screen.v1",
            "pane.capture.v1",
            "spawn.launch_spec.all_modes",
            "spawn.claude_launch_profile.v1",
            "account.usage.brief.v1",
            "launch.kind_env",
            "agent.hooks.status",
            "agent.capabilities.v1",
            "account.switch.v1",
            "account.usage.presentation.v1",
            "account.use_reset_ticket",
        ],
    })
}

/// Only fixed command/provider/outcome literals reach the diagnostic log.
/// Neither request ids/args nor arbitrary frontend errors are formatted.
fn account_api_log_line(request: &SocketRequest, response: &SocketResponse) -> Option<String> {
    let command = match request.cmd.as_str() {
        "account.switch" => "account.switch",
        "account.use_reset_ticket" => "account.use_reset_ticket",
        _ => return None,
    };
    let provider = match request.args.get("provider").and_then(Value::as_str) {
        Some("claude") => "claude",
        Some("codex") => "codex",
        Some("grok") => "grok",
        _ => "invalid",
    };
    let status = response.result.as_ref().and_then(|value| value.get("status")).and_then(Value::as_str);
    let outcome = match (response.error.is_none(), status) {
        (true, Some("switched")) if command == "account.switch" => "switched",
        (true, Some("already_active")) if command == "account.switch" => "already_active",
        (true, Some("used")) if command == "account.use_reset_ticket" => "used",
        (true, Some("unconfirmed")) if command == "account.use_reset_ticket" => "unconfirmed",
        (true, Some("no_ticket")) if command == "account.use_reset_ticket" => "no_ticket",
        (true, Some("not_usable")) if command == "account.use_reset_ticket" => "not_usable",
        (true, Some("rejected")) => "rejected",
        (true, Some("failed")) => "failed",
        _ => "unknown",
    };
    Some(format!("cmd={command} provider={provider} result={outcome}"))
}

pub(crate) fn log_account_api_result(request: &SocketRequest, response: &SocketResponse) {
    if let Some(line) = account_api_log_line(request, response) {
        crate::diag::log(&line);
    }
}

pub struct SocketState {
    pub pending_requests: Arc<DashMap<usize, oneshot::Sender<SocketResponse>>>,
    pub next_id: AtomicUsize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocketRequest {
    pub id: usize,
    pub cmd: String,
    pub args: Value,
}

impl SocketRequest {
    // Capture the caller before window routing or a handoff can outlive its conversation.
    fn capture_delegation_parent(&mut self, manager: &crate::pty::manager::SessionManager) {
        if !matches!(self.cmd.as_str(), "pane.spawn" | "pane.spawn_tab" | "pane.declare_tab") {
            return;
        }
        let Some(args) = self.args.as_object_mut() else { return };
        args.remove("anchorAgentSessionId");
        let Some(pty) = ["anchorSessionId", "anchor_session_id"].into_iter()
            .find_map(|key| args.get(key)?.as_str().filter(|id| !id.trim().is_empty())) else { return };
        let current = manager.trusted_agent_identity(pty).map(|identity| identity.session_id)
            .or_else(|| manager.current_requested_conversation(pty).map(|(_, id)| id));
        if let Some(id) = current {
            args.insert("anchorAgentSessionId".into(), Value::String(id));
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SocketResponse {
    pub id: usize,
    pub result: Option<Value>,
    pub error: Option<String>,
}

/// Keeps a retrying unauthorized caller from filling diag.log.
#[derive(Debug)]
struct RejectionLogThrottle {
    logged_once: AtomicBool,
    last_logged_ms: AtomicU64,
    suppressed: AtomicU64,
}

impl RejectionLogThrottle {
    fn new() -> Self {
        Self {
            logged_once: AtomicBool::new(false),
            last_logged_ms: AtomicU64::new(0),
            suppressed: AtomicU64::new(0),
        }
    }

    /// `Some(suppressed_since_the_last_report)` when this rejection should be
    /// logged, `None` when it falls inside the current quiet window.
    ///
    // ponytail: lock-free read-modify-write, so a burst can emit two lines for
    // one window; a mutex here would serialize the reject path for no
    // diagnostic gain. Swap in a Mutex only if the count must be exact.
    fn take_report(&self, now_ms: u64, interval_ms: u64) -> Option<u64> {
        let due = !self.logged_once.load(Ordering::Acquire)
            || now_ms.saturating_sub(self.last_logged_ms.load(Ordering::Acquire)) >= interval_ms;
        if !due {
            self.suppressed.fetch_add(1, Ordering::Relaxed);
            return None;
        }
        self.logged_once.store(true, Ordering::Release);
        self.last_logged_ms.store(now_ms, Ordering::Release);
        Some(self.suppressed.swap(0, Ordering::Relaxed))
    }
}

/// Access control for the local automation socket.
#[derive(Debug)]
pub struct SocketAuth {
    /// `None` means enforcement is switched off (`MYCMUX_SOCKET_AUTH=off`).
    expected_token: Option<String>,
    rejection_log: RejectionLogThrottle,
}

impl SocketAuth {
    fn enforcing(token: String) -> Self {
        Self {
            expected_token: Some(token),
            rejection_log: RejectionLogThrottle::new(),
        }
    }

    fn disabled() -> Self {
        Self {
            expected_token: None,
            rejection_log: RejectionLogThrottle::new(),
        }
    }

    fn authorize(&self, provided: Option<&str>) -> bool {
        let Some(expected) = self.expected_token.as_deref() else {
            return true;
        };
        provided.is_some_and(|provided| validate_token(provided, expected))
    }

    /// Log a rejection with enough detail to find the caller.
    ///
    /// The peer address alone identifies nothing: these clients connect once
    /// per request, so the ephemeral port differs every time. Tracking a run of
    /// 411 rejections back to its source took a process sweep and a full-text
    /// search of the machine. The command name says what the caller wanted, and
    /// `had_token` separates "never sent one" (a client that predates socket
    /// auth) from "sent a stale one" (a long-lived client holding a token from
    /// before the last mycmux restart, since the token is regenerated on every
    /// start). The token value itself is never logged.
    fn note_rejection(&self, peer: SocketAddr, command: Option<&str>, had_token: bool) {
        let Some(suppressed) = self
            .rejection_log
            .take_report(now_millis(), REJECTION_LOG_INTERVAL_MS)
        else {
            return;
        };
        let reason = if had_token { "stale token" } else { "no token" };
        let command = command.unwrap_or("<unknown>");
        if suppressed == 0 {
            crate::diag_warn!(
                "socket",
                "Rejected request from {} (cmd={}, {})",
                peer,
                command,
                reason
            );
        } else {
            crate::diag_warn!(
                "socket",
                "Rejected request from {} (cmd={}, {}) ({} more suppressed in the last {}s)",
                peer,
                command,
                reason,
                suppressed,
                REJECTION_LOG_INTERVAL_MS / 1000
            );
        }
    }
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

/// Remove the credential from the request so it never reaches the frontend
/// bridge, the emitted `socket-request` payload, or any log line.
fn take_request_token(parsed: &mut Value) -> Option<String> {
    match parsed.as_object_mut()?.remove("token")? {
        Value::String(token) => Some(token),
        _ => None,
    }
}

fn take_hook_cap(parsed: &mut Value) -> Option<String> {
    match parsed.as_object_mut()?.remove("hook_cap")? {
        Value::String(capability) => Some(capability),
        _ => None,
    }
}

#[derive(Debug, PartialEq, Eq)]
enum CredentialRealm {
    Both,
    Hook(Option<String>),
    Broad(Option<String>),
}

fn classify_and_strip_credentials(parsed: &mut Value) -> CredentialRealm {
    let had_token = parsed.get("token").is_some();
    let had_hook_cap = parsed.get("hook_cap").is_some();
    let token = take_request_token(parsed);
    let hook_cap = take_hook_cap(parsed);
    match (had_token, had_hook_cap) {
        (true, true) => CredentialRealm::Both,
        (false, true) => CredentialRealm::Hook(hook_cap),
        _ => CredentialRealm::Broad(token),
    }
}

fn agent_capabilities_payload(mut snapshot: Value) -> Value {
    snapshot["commands"] = serde_json::json!(RUST_SOCKET_COMMAND_NAMES);
    snapshot
}

fn hook_realm_forbids(command: &str) -> bool {
    matches!(command, "agent_design.refresh" | "app.reload_ui")
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
struct ReloadUiArgs {
    window: Option<String>,
    #[serde(default)]
    discard_unsaved_drafts: bool,
}

fn agent_design_refresh_response(id: usize, result: Result<Value, String>) -> SocketResponse {
    match result {
        Ok(value) => SocketResponse { id, result: Some(value), error: None },
        Err(error) => SocketResponse { id, result: None, error: Some(error) },
    }
}

fn broad_realm_forbids(command: &str) -> bool {
    command.starts_with("hook.")
}

/// A struct (not `json!`) so the field order on the wire is the documented one:
/// `serde_json::Map` sorts keys alphabetically unless `preserve_order` is on.
#[derive(Debug, Serialize)]
struct UnauthorizedResponse {
    ok: bool,
    error: &'static str,
}

fn unauthorized_response() -> UnauthorizedResponse {
    UnauthorizedResponse {
        ok: false,
        error: "unauthorized",
    }
}

/// Only the documented `off` value disables enforcement; anything else (empty,
/// typo, `false`) keeps the socket authenticated.
fn auth_disabled_by_setting(raw: Option<&str>) -> bool {
    raw.is_some_and(|value| value.trim().eq_ignore_ascii_case("off"))
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SendTextExpectations {
    session_id: String,
    session_epoch: Option<u64>,
    attention_id: Option<Option<String>>,
    session_revision: Option<u64>,
}

fn aliased_value<'a>(
    object: &'a serde_json::Map<String, Value>,
    snake_case: &str,
    camel_case: &str,
) -> Result<Option<&'a Value>, String> {
    match (object.get(snake_case), object.get(camel_case)) {
        (Some(snake), Some(camel)) if snake != camel => Err(format!(
            "pane.send_text {snake_case} and {camel_case} must match"
        )),
        (Some(value), _) | (_, Some(value)) => Ok(Some(value)),
        (None, None) => Ok(None),
    }
}

fn optional_u64_arg(
    object: &serde_json::Map<String, Value>,
    snake_case: &str,
    camel_case: &str,
) -> Result<Option<u64>, String> {
    aliased_value(object, snake_case, camel_case)?
        .map(|value| {
            value.as_u64().ok_or_else(|| {
                format!("pane.send_text {snake_case} must be a non-negative integer")
            })
        })
        .transpose()
}

fn optional_string_arg(
    object: &serde_json::Map<String, Value>,
    snake_case: &str,
    camel_case: &str,
) -> Result<Option<String>, String> {
    aliased_value(object, snake_case, camel_case)?
        .map(|value| {
            value
                .as_str()
                .map(str::to_string)
                .ok_or_else(|| format!("pane.send_text {snake_case} must be a string"))
        })
        .transpose()
}

fn nullable_string_arg(
    object: &serde_json::Map<String, Value>,
    snake_case: &str,
    camel_case: &str,
) -> Result<Option<Option<String>>, String> {
    aliased_value(object, snake_case, camel_case)?
        .map(|value| {
            if value.is_null() {
                Ok(None)
            } else {
                value
                    .as_str()
                    .map(|text| Some(text.to_string()))
                    .ok_or_else(|| format!("pane.send_text {snake_case} must be a string or null"))
            }
        })
        .transpose()
}

fn send_text_expectations(
    command: &str,
    args: &Value,
) -> Result<Option<SendTextExpectations>, String> {
    if command != "pane.send_text" {
        return Ok(None);
    }
    let Some(object) = args.as_object() else {
        // Keep malformed legacy requests on the existing frontend validation path.
        return Ok(None);
    };
    let expectation_keys = [
        "expected_session_epoch",
        "expectedSessionEpoch",
        "expected_attention_id",
        "expectedAttentionId",
        "expected_session_revision",
        "expectedSessionRevision",
        "expected_input_revision",
        "expectedInputRevision",
    ];
    if !expectation_keys.iter().any(|key| object.contains_key(*key)) {
        return Ok(None);
    }

    let session_id = optional_string_arg(object, "session_id", "sessionId")?
        .filter(|value| !value.trim().is_empty())
        .ok_or_else(|| {
            "pane.send_text requires sessionId when expectations are provided".to_string()
        })?;
    let attention_id = nullable_string_arg(
        object,
        "expected_attention_id",
        "expectedAttentionId",
    )?;
    let session_revision = optional_u64_arg(
        object,
        "expected_session_revision",
        "expectedSessionRevision",
    )?;
    let input_revision = optional_u64_arg(
        object,
        "expected_input_revision",
        "expectedInputRevision",
    )?;
    let atomic_lock_fields = [
        attention_id.is_some(),
        session_revision.is_some(),
        input_revision.is_some(),
    ];
    let atomic_lock_field_count = atomic_lock_fields
        .iter()
        .filter(|provided| **provided)
        .count();
    if atomic_lock_field_count > 0 && atomic_lock_field_count < atomic_lock_fields.len() {
        return Err(
            "pane.send_text requires expected attention, session revision, and input revision together"
                .to_string(),
        );
    }
    Ok(Some(SendTextExpectations {
        session_id,
        session_epoch: optional_u64_arg(object, "expected_session_epoch", "expectedSessionEpoch")?,
        attention_id,
        session_revision,
    }))
}

fn stale_send_text_result(
    store: &crate::session_state::SessionStateStore,
    expectations: &SendTextExpectations,
) -> Option<Value> {
    let Some(current) = store.current_projection(&expectations.session_id) else {
        return Some(serde_json::json!({
            "sent": false,
            "reason": "unknown_session",
            "current": Value::Null,
        }));
    };

    let current_view = &current.view;

    let reason = if expectations
        .session_epoch
        .is_some_and(|expected| current_view.session_epoch != Some(expected))
    {
        Some("session_epoch")
    } else if expectations
        .attention_id
        .as_ref()
        .is_some_and(|expected| current_view.attention.attention_id.as_ref() != expected.as_ref())
    {
        Some("attention_id")
    } else if expectations
        .session_revision
        .is_some_and(|expected| expected > current_view.session_revision)
    {
        // Revision advances for routine output. Old/equal values remain valid;
        // only a future revision, which the caller could not have observed, is rejected.
        Some("session_revision")
    } else {
        None
    }?;

    Some(serde_json::json!({
        "sent": false,
        "reason": reason,
        "current": crate::status_feed::FeedSession::from(&current),
    }))
}

fn guard_send_text_request(
    store: &crate::session_state::SessionStateStore,
    id: usize,
    command: &str,
    args: &Value,
) -> Result<Option<SocketResponse>, String> {
    let Some(expectations) = send_text_expectations(command, args)? else {
        return Ok(None);
    };
    Ok(
        stale_send_text_result(store, &expectations).map(|result| SocketResponse {
            id,
            result: Some(result),
            error: None,
        }),
    )
}

fn state_view_session_id(args: &Value) -> Result<Option<String>, String> {
    if args.is_null() {
        return Ok(None);
    }
    let object = args
        .as_object()
        .ok_or_else(|| "session.state_view args must be an object".to_string())?;
    let value = object.get("session_id").or_else(|| object.get("sessionId"));
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(session_id)) if !session_id.trim().is_empty() => {
            Ok(Some(session_id.clone()))
        }
        Some(Value::String(_)) => Err("session.state_view session_id cannot be empty".to_string()),
        Some(_) => Err("session.state_view session_id must be a string".to_string()),
    }
}

#[tauri::command]
pub fn socket_response(
    state: tauri::State<'_, SocketState>,
    id: usize,
    result: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    if let Some((_, sender)) = state.pending_requests.remove(&id) {
        let _ = sender.send(SocketResponse { id, result, error });
    }
    Ok(())
}

pub(crate) async fn await_frontend_response(
    pending_requests: &DashMap<usize, oneshot::Sender<SocketResponse>>,
    id: usize,
    rx: oneshot::Receiver<SocketResponse>,
    timeout: Duration,
) -> SocketResponse {
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(resp)) => resp,
        Ok(Err(_)) => {
            // Sender dropped without a response.
            pending_requests.remove(&id);
            SocketResponse {
                id,
                result: None,
                error: Some("Frontend dropped the request".to_string()),
            }
        }
        Err(_) => {
            // Timed out waiting for the frontend.
            pending_requests.remove(&id);
            SocketResponse {
                id,
                result: None,
                error: Some("Frontend response timed out".to_string()),
            }
        }
    }
}

async fn write_json_line<W, T>(writer: &mut W, value: &T) -> std::io::Result<()>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let json = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    writer.write_all(&json).await?;
    writer.write_all(b"\n").await?;
    writer.flush().await
}

enum BoundedLine {
    Eof,
    Line(Vec<u8>),
    TooLarge,
}

async fn read_bounded_line<R>(reader: &mut R, limit: usize) -> std::io::Result<BoundedLine>
where
    R: AsyncBufRead + Unpin,
{
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            return if line.is_empty() {
                Ok(BoundedLine::Eof)
            } else {
                Ok(BoundedLine::Line(line))
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map(|position| position + 1).unwrap_or(available.len());
        if line.len().saturating_add(take) > limit {
            reader.consume(take);
            return Ok(BoundedLine::TooLarge);
        }
        line.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            while matches!(line.last(), Some(b'\n' | b'\r')) {
                line.pop();
            }
            return Ok(BoundedLine::Line(line));
        }
    }
}

async fn serve_status_connection(
    reader: BufReader<OwnedReadHalf>,
    mut writer: OwnedWriteHalf,
    feed: crate::status_feed::StatusFeed,
    subscribe_request: crate::status_feed::FeedRequest,
) {
    let (subscription, initial_snapshot) = feed.subscribe();
    let response = crate::status_feed::FeedResponseFrame::success(
        subscribe_request.id,
        serde_json::json!({ "subscribed": true }),
    );
    if write_json_line(&mut writer, &response).await.is_err()
        || write_json_line(&mut writer, &initial_snapshot)
            .await
            .is_err()
    {
        return;
    }

    let mut lines = reader.lines();
    let first_reconcile = tokio::time::Instant::now() + STATUS_RECONCILE_INTERVAL;
    let mut reconcile = tokio::time::interval_at(first_reconcile, STATUS_RECONCILE_INTERVAL);

    loop {
        tokio::select! {
            event = subscription.recv() => {
                let Some(event) = event else { return };
                if write_json_line(&mut writer, &event).await.is_err() {
                    return;
                }
            }
            line = lines.next_line() => {
                let Ok(Some(line)) = line else { return };
                if line.trim().is_empty() {
                    continue;
                }
                let request = serde_json::from_str::<crate::status_feed::FeedRequest>(&line);
                let response = match request {
                    Ok(request) => match request.validate("status.snapshot") {
                        Ok(()) => {
                            let snapshot = feed.resnapshot(&subscription);
                            crate::status_feed::FeedResponseFrame::success(
                                request.id,
                                serde_json::to_value(snapshot).unwrap_or(Value::Null),
                            )
                        }
                        Err(error) => crate::status_feed::FeedResponseFrame::error(request.id, error),
                    },
                    Err(error) => crate::status_feed::FeedResponseFrame::error(
                        0,
                        format!("invalid status feed request: {error}"),
                    ),
                };
                if write_json_line(&mut writer, &response).await.is_err() {
                    return;
                }
            }
            _ = reconcile.tick() => {
                let snapshot = feed.periodic_snapshot(&subscription);
                if write_json_line(&mut writer, &snapshot).await.is_err() {
                    return;
                }
            }
        }
    }
}

async fn handle_connection(
    stream: TcpStream,
    app: impl std::ops::Deref<Target = AppHandle>,
    state: &SocketState,
    store: &crate::session_state::SessionStateStore,
    auth: Arc<SocketAuth>,
    peer: SocketAddr,
) {
    let (reader, mut writer) = stream.into_split();
    let mut reader = BufReader::new(reader);

    loop {
        let line = match read_bounded_line(&mut reader, SOCKET_FRAME_MAX_BYTES).await {
            Ok(BoundedLine::Eof) => break,
            Ok(BoundedLine::TooLarge) => {
                let response = crate::agent_state::HookWireResponse::rejected(
                    0,
                    "too_large",
                    false,
                );
                let _ = write_json_line(&mut writer, &response).await;
                return;
            }
            Ok(BoundedLine::Line(line)) => line,
            Err(_) => break,
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let mut parsed = match serde_json::from_slice::<Value>(&line) {
            Ok(value) => value,
            Err(_) => {
                let response = crate::agent_state::HookWireResponse::rejected(
                    0,
                    "malformed",
                    false,
                );
                let _ = write_json_line(&mut writer, &response).await;
                return;
            }
        };
        let request_id = parsed.get("id").and_then(Value::as_u64).unwrap_or(0);
        let realm = classify_and_strip_credentials(&mut parsed);

        // The credential fields select disjoint realms. Removing both before
        // dispatch also guarantees that neither secret reaches the frontend.
        if realm == CredentialRealm::Both {
            let response = crate::agent_state::HookWireResponse::rejected(
                request_id,
                "malformed",
                false,
            );
            let _ = write_json_line(&mut writer, &response).await;
            return;
        }
        if let CredentialRealm::Hook(hook_cap) = &realm {
            let Some(hook_cap) = hook_cap.clone() else {
                let response = crate::agent_state::HookWireResponse::rejected(
                    request_id,
                    "unauthorized",
                    false,
                );
                let _ = write_json_line(&mut writer, &response).await;
                return;
            };
            let command = parsed
                .get("cmd")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if hook_realm_forbids(&command) {
                let response = crate::agent_state::HookWireResponse::rejected(
                    request_id, "unauthorized", false,
                );
                let _ = write_json_line(&mut writer, &response).await;
                return;
            }
            let body = parsed
                .as_object_mut()
                .and_then(|object| object.remove("body"))
                .unwrap_or_else(|| serde_json::json!({}));
            let service = app.state::<crate::AppState>().hook_service.clone();
            let response = service
                .handle_hook(request_id, hook_cap, command, body)
                .await;
            let _ = write_json_line(&mut writer, &response).await;
            continue;
        }

        let provided_token = match realm {
            CredentialRealm::Broad(token) => token,
            CredentialRealm::Both | CredentialRealm::Hook(_) => None,
        };
        if !auth.authorize(provided_token.as_deref()) {
            auth.note_rejection(
                peer,
                parsed.get("cmd").and_then(Value::as_str),
                provided_token.is_some(),
            );
            let _ = write_json_line(&mut writer, &unauthorized_response()).await;
            return;
        }
        if parsed
            .get("cmd")
            .and_then(Value::as_str)
            .is_some_and(broad_realm_forbids)
        {
            let response = crate::agent_state::HookWireResponse::rejected(
                request_id,
                "unauthorized",
                false,
            );
            let _ = write_json_line(&mut writer, &response).await;
            return;
        }
        if parsed.get("cmd").and_then(Value::as_str) == Some("status.subscribe") {
                        let request_id = parsed.get("id").and_then(Value::as_u64).unwrap_or(0);
                        let request = serde_json::from_value::<crate::status_feed::FeedRequest>(
                            parsed.clone(),
                        );
                        match request {
                            Ok(request) => {
                                if let Err(error) = request.validate("status.subscribe") {
                                    let response = crate::status_feed::FeedResponseFrame::error(
                                        request.id, error,
                                    );
                                    let _ = write_json_line(&mut writer, &response).await;
                                    return;
                                }
                                let feed = app.state::<crate::AppState>().status_feed.clone();
                                serve_status_connection(reader, writer, feed, request).await;
                            }
                            Err(error) => {
                                let response = crate::status_feed::FeedResponseFrame::error(
                                    request_id,
                                    format!("invalid status.subscribe request: {error}"),
                                );
                                let _ = write_json_line(&mut writer, &response).await;
                            }
                        }
                        return;
        }
        if let Some(obj) = parsed.as_object_mut() {
                        let cmd = obj
                            .get("cmd")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let args = obj.remove("args").unwrap_or(Value::Null);

                        let id = state.next_id.fetch_add(1, Ordering::SeqCst);
                        if cmd == "system.version" {
                            let response = SocketResponse {
                                id,
                                result: Some(system_version_payload()),
                                error: None,
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "app.reload_ui" {
                            let result = match serde_json::from_value::<Option<ReloadUiArgs>>(args) {
                                Ok(args) => {
                                    let args = args.unwrap_or_default();
                                    match args.window {
                                        Some(label) if label.is_empty() => Err("invalid app.reload_ui arguments".into()),
                                        window => crate::watchdog::reload_ui(window, args.discard_unsaved_drafts).await,
                                    }
                                }
                                Err(_) => Err("invalid app.reload_ui arguments".into()),
                            };
                            let response = match result {
                                Ok(result) => SocketResponse { id, result: serde_json::to_value(result).ok(), error: None },
                                Err(error) => SocketResponse { id, result: None, error: Some(error) },
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "launch.issue_hook_cap" {
                            let confirm = obj.get("confirm_delivery").and_then(Value::as_bool) == Some(true);
                            let response = issue_hook_capability(&app, id, &args,
                                confirm.then_some((&mut reader, &mut writer))).await;
                            let _ = write_json_line(&mut writer, &response).await;
                            if confirm { return; }
                            continue;
                        }
                        if cmd == "app.open_paths" {
                            let response = match args.get("paths").and_then(Value::as_array) {
                                Some(paths) if paths.iter().all(Value::is_string) => {
                                    let paths: Vec<String> = paths.iter()
                                        .filter_map(Value::as_str)
                                        .map(str::to_string)
                                        .collect();
                                    SocketResponse {
                                        id,
                                        result: serde_json::to_value(crate::open_with::queue_open_paths(&app, &paths)).ok(),
                                        error: None,
                                    }
                                }
                                _ => SocketResponse {
                                    id,
                                    result: None,
                                    error: Some("app.open_paths requires a paths array of strings".into()),
                                },
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "app.activate" {
                            crate::open_with::activate(&app);
                            let response = SocketResponse {
                                id,
                                result: Some(serde_json::json!({})),
                                error: None,
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "agent_design.refresh" {
                            let result = crate::agent_design::socket_refresh(app.clone(), args).await;
                            let response = agent_design_refresh_response(id, result);
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "agent.capabilities" {
                            let adapters = app.state::<crate::codex_app_server::CodexAppServerState>();
                            let dsh = app.state::<crate::dsh_acp::DshAcpState>();
                            let conversation = app.try_state::<crate::agent_wire::Trial>()
                                .map(|trial| crate::agent_wire::conversation_declaration(&trial)).unwrap_or_default();
                            let response = SocketResponse {
                                id, result: Some(agent_capabilities_payload(crate::agent_adapters::snapshot(&adapters, &dsh, conversation).await)), error: None,
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "agent.hooks.status" {
                            let response = match crate::commands::agent_hooks::agent_hooks_status().await {
                                Ok(snapshot) => SocketResponse {
                                    id, result: serde_json::to_value(snapshot).ok(), error: None,
                                },
                                Err(error) => SocketResponse { id, result: None, error: Some(error) },
                            };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if let Some(told) = crate::commands::seat::from_socket(store, &cmd, &args) {
                            let result = told.is_ok().then(|| serde_json::json!({}));
                            let response = SocketResponse { id, result, error: told.err() };
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        if cmd == "session.state_view" {
                            let response = match state_view_session_id(&args) {
                                Ok(session_id) => {
                                    let app_state = app.state::<crate::AppState>();
                                    let snapshot = app_state
                                        .session_state_store
                                        .snapshot_with_input_revisions(
                                            session_id.as_deref(),
                                            |id| app_state.session_manager.input_revision(id).ok(),
                                        );
                                    SocketResponse {
                                        id,
                                        result: serde_json::to_value(snapshot).ok(),
                                        error: None,
                                    }
                                }
                                Err(error) => SocketResponse {
                                    id,
                                    result: None,
                                    error: Some(error),
                                },
                            };
                            let response_json =
                                serde_json::to_string(&response).unwrap_or_default();
                            let _ = writer.write_all(response_json.as_bytes()).await;
                            let _ = writer.write_all(b"\n").await;
                            let _ = writer.flush().await;
                            continue;
                        }
                        #[cfg(feature = "e2e")]
                        if crate::e2e::handles(&cmd) {
                            let response = crate::e2e::dispatch(
                                &app,
                                state.pending_requests.as_ref(),
                                id,
                                &cmd,
                                &args,
                            )
                            .await;
                            let _ = write_json_line(&mut writer, &response).await;
                            continue;
                        }
                        match guard_send_text_request(store, id, &cmd, &args) {
                            Ok(Some(response)) => {
                                let _ = write_json_line(&mut writer, &response).await;
                                continue;
                            }
                            Ok(None) => {}
                            Err(error) => {
                                let response = SocketResponse {
                                    id,
                                    result: None,
                                    error: Some(error),
                                };
                                let _ = write_json_line(&mut writer, &response).await;
                                continue;
                            }
                        }
                        let (tx, rx) = oneshot::channel();

                        state.pending_requests.insert(id, tx);

                        let mut req = SocketRequest { id, cmd, args };
                        req.capture_delegation_parent(&app.state::<crate::AppState>().session_manager);
                        if app.emit("socket-request", &req).is_ok() {
                            // Wait for frontend response, bounded so an
                            // unresponsive frontend cannot leak this task or
                            // its pending_requests entry forever.
                            let resp = await_frontend_response(
                                state.pending_requests.as_ref(),
                                id,
                                rx,
                                FRONTEND_RESPONSE_TIMEOUT,
                            )
                            .await;
                            log_account_api_result(&req, &resp);
                            let resp_json = serde_json::to_string(&resp).unwrap_or_default();
                            let _ = writer.write_all(resp_json.as_bytes()).await;
                            let _ = writer.write_all(b"\n").await;
                            let _ = writer.flush().await;
                        } else {
                            state.pending_requests.remove(&id);
                            let err_resp = SocketResponse {
                                id,
                                result: None,
                                error: Some("Frontend not ready".to_string()),
                            };
                            log_account_api_result(&req, &err_resp);
                            let resp_json = serde_json::to_string(&err_resp).unwrap_or_default();
                            let _ = writer.write_all(resp_json.as_bytes()).await;
                            let _ = writer.write_all(b"\n").await;
                            let _ = writer.flush().await;
                        }
        }
    }
}

// A successful TCP write alone does not mean the launcher was still waiting.
async fn confirm_hook_delivery(
    reader: &mut (impl AsyncBufRead + Unpin),
    writer: &mut (impl AsyncWrite + Unpin),
    id: usize,
    grant: &crate::agent_state::CapabilityGrant,
) -> bool {
    let mut result = serde_json::json!(grant);
    result["confirm_delivery"] = Value::Bool(true);
    let offer = SocketResponse { id, result: Some(result), error: None };
    if write_json_line(writer, &offer).await.is_err() { return false; }
    matches!(
        tokio::time::timeout(Duration::from_millis(900), read_bounded_line(reader, 16)).await,
        Ok(Ok(BoundedLine::Line(line))) if line == b"received"
    )
}

async fn issue_hook_capability(
    app: &AppHandle, id: usize, args: &Value,
    receipt: Option<(&mut BufReader<OwnedReadHalf>, &mut OwnedWriteHalf)>,
) -> SocketResponse {
    let terminal_session_id = args
        .get("terminal_session_id")
        .and_then(Value::as_str)
        .filter(|value| !value.trim().is_empty());
    let provider = args
        .get("provider")
        .and_then(Value::as_str)
        .and_then(crate::agent_state::parse_provider);
    let (Some(terminal_session_id), Some(provider)) = (terminal_session_id, provider) else {
        return SocketResponse {
            id,
            result: None,
            error: Some("malformed launch.issue_hook_cap request".to_string()),
        };
    };
    let state = app.state::<crate::AppState>();
    if !state.session_manager.is_alive(terminal_session_id) {
        return SocketResponse {
            id,
            result: None,
            error: Some("terminal session is not alive".to_string()),
        };
    }
    let pane_id = pane_id_from_terminal_session(terminal_session_id);
    let confirming = receipt.is_some();
    let issued = if let Some((reader, writer)) = receipt {
        let abandoned = || SocketResponse { id, result: None, error: Some("launch abandoned".into()) };
        let epoch = state.session_manager.session_observation(terminal_session_id).map(|v| v.0);
        if epoch.is_none() { return abandoned(); }
        if provider == crate::agent_state::Provider::Grok && args.get("grok_picker") == Some(&Value::Bool(true)) {
            let _ = app.emit("grok-picker-opened", serde_json::json!({ "session_id": terminal_session_id }));
        }
        let grant = crate::agent_state::CapabilityGrant::offer();
        if !confirm_hook_delivery(reader, writer, id, &grant).await
            || state.session_manager.session_observation(terminal_session_id).map(|v| v.0) != epoch
        {
            return abandoned();
        }
        // Closing this connection cancels an issuance still waiting in the queue.
        tokio::select! {
            biased;
            _ = reader.fill_buf() => return abandoned(),
            result = state.hook_service.accept_capability(terminal_session_id.to_string(), provider, pane_id, grant) => result,
        }
    } else {
        state.hook_service.issue_capability(terminal_session_id.to_string(), provider, pane_id).await
    };
    match issued {
        Ok(grant) => SocketResponse {
            id,
            result: if confirming { Some(serde_json::json!({ "ready": true })) } else { serde_json::to_value(grant).ok() },
            error: None,
        },
        Err(response) => SocketResponse {
            id,
            result: None,
            error: response.reason.map(str::to_string),
        },
    }
}

pub(crate) fn pane_id_from_terminal_session(session_id: &str) -> Option<String> {
    let value = session_id.strip_prefix("pty-")?;
    if value.len() != 36 * 3 + 2 {
        return None;
    }
    let workspace = value.get(0..36)?;
    let pane = value.get(37..73)?;
    let tab = value.get(74..110)?;
    if value.as_bytes().get(36) != Some(&b'-')
        || value.as_bytes().get(73) != Some(&b'-')
        || uuid::Uuid::parse_str(workspace).is_err()
        || uuid::Uuid::parse_str(pane).is_err()
        || uuid::Uuid::parse_str(tab).is_err()
    {
        return None;
    }
    Some(pane.to_string())
}

/// Directory that holds the socket discovery files (`~/.mycmux`).
fn get_discovery_dir() -> PathBuf {
    let path = crate::test_profile::runtime_dir().unwrap_or_else(|_| PathBuf::from("/tmp/.mycmux"));
    std::fs::create_dir_all(&path).ok();
    path
}

/// Get the path to the port file for socket discovery
fn get_port_file_path() -> PathBuf {
    let mut path = get_discovery_dir();
    path.push("mycmux.port");
    path
}

/// Get the path to the token file that authorizes socket callers.
fn get_token_file_path() -> PathBuf {
    let mut path = get_discovery_dir();
    path.push(SOCKET_TOKEN_FILE);
    path
}

/// Generate a new 32-byte hex token.
fn generate_socket_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Constant-time-ish comparison of a caller's token against ours.
///
/// Lived in `remote/auth.rs` until that module was removed (2026-09-19);
/// the socket API is the only caller left, so it moved here rather than
/// being deleted with it.
fn validate_token(provided: &str, expected: &str) -> bool {
    if provided.len() != expected.len() {
        return false;
    }
    provided
        .bytes()
        .zip(expected.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Write a fresh per-process token. The file is rewritten on every start, so a
/// token captured from an earlier run cannot drive this one.
fn write_socket_token(path: &Path) -> std::io::Result<String> {
    let token = generate_socket_token();
    std::fs::write(path, &token)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(token)
}

/// Decide this process's socket access control and publish the token file.
fn prepare_socket_auth(token_file: &Path) -> SocketAuth {
    if auth_disabled_by_setting(std::env::var(SOCKET_AUTH_ENV).ok().as_deref()) {
        // Leave no stale secret behind: consumers must not keep sending a token
        // that this process would ignore.
        let _ = std::fs::remove_file(token_file);
        crate::diag_warn!(
            "socket",
            "{}=off — the local socket accepts unauthenticated requests",
            SOCKET_AUTH_ENV
        );
        return SocketAuth::disabled();
    }
    match write_socket_token(token_file) {
        Ok(token) => SocketAuth::enforcing(token),
        Err(error) => {
            // Fail closed. An unwritable token file must not silently restore
            // the old "any local process may drive the app" behaviour; keep the
            // unreadable token so every request is rejected until it is fixed.
            crate::diag_warn!(
                "socket",
                "Failed to write token file {}: {} — the local socket will reject every request until {}=off",
                token_file.display(),
                error,
                SOCKET_AUTH_ENV
            );
            SocketAuth::enforcing(generate_socket_token())
        }
    }
}

/// Clean up old Unix socket file if it exists (for migration from old versions)
fn cleanup_legacy_socket() {
    let mut socket_path = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("/tmp"));
    socket_path.push(".ptrterminal");
    socket_path.push("ptr.sock");
    let _ = std::fs::remove_file(&socket_path);
}

pub fn start_socket_listener(app: AppHandle) {
    // Clean up legacy Unix socket if migrating
    cleanup_legacy_socket();

    let port_file = get_port_file_path();
    // Publish the token before the port: a consumer that can see the port file
    // must already be able to read the token that goes with it.
    let auth = Arc::new(prepare_socket_auth(&get_token_file_path()));

    tauri::async_runtime::spawn(async move {
        // Bind to localhost with port 0 to get a random available port
        match TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => {
                let addr = listener.local_addr().expect("Failed to get local address");
                let port = addr.port();

                // Write port to file for CLI tools to discover
                if let Err(e) = std::fs::write(&port_file, port.to_string()) {
                    crate::diag_warn!("socket", "Failed to write port file: {}", e);
                    return;
                }

                #[cfg(debug_assertions)]
                {
                    println!("Socket listening on 127.0.0.1:{}", port);
                    println!("Port file: {:?}", port_file);
                }

                loop {
                    if let Ok((stream, peer_addr)) = listener.accept().await {
                        // Only accept connections from localhost for security
                        if !peer_addr.ip().is_loopback() {
                            crate::diag_warn!(
                                "socket",
                                "Rejected non-localhost connection from {}",
                                peer_addr
                            );
                            continue;
                        }

                        let app_clone = app.clone();
                        let auth = auth.clone();
                        tauri::async_runtime::spawn(async move {
                            let state = app_clone.state::<SocketState>();
                            let app_state = app_clone.state::<crate::AppState>();
                            handle_connection(
                                stream, &app_clone, &state, &app_state.session_state_store, auth, peer_addr,
                            ).await;
                        });
                    }
                }
            }
            Err(e) => {
                crate::diag_warn!("socket", "Failed to bind TCP socket: {}", e);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_state::{
        AttentionKind, Evidence, EvidenceSignal, EvidenceSource, MonitorStatus, SessionStateStore,
    };

    #[tokio::test]
    async fn a_launcher_must_acknowledge_the_offer_on_its_own_connection() {
        for (ack, expected) in [("", false), ("other\n", false), ("received\r\n", true)] {
            let (server, client) = tokio::io::duplex(1024);
            let (read, mut write) = tokio::io::split(server);
            let mut reader = BufReader::new(read);
            let offer = crate::agent_state::CapabilityGrant::offer();
            let (confirmed, ()) = tokio::join!(
                confirm_hook_delivery(&mut reader, &mut write, 7, &offer),
                async {
                    let mut client = BufReader::new(client);
                    let mut line = String::new();
                    client.read_line(&mut line).await.unwrap();
                    let response: SocketResponse = serde_json::from_str(&line).unwrap();
                    assert_eq!(response.id, 7);
                    let result = response.result.unwrap();
                    assert_eq!(result["confirm_delivery"], true);
                    assert!(result["hook_cap"].as_str() == Some(offer.hook_cap.as_str()));
                    client.get_mut().write_all(ack.as_bytes()).await.unwrap();
                }
            );
            assert_eq!(confirmed, expected);
        }
    }

    #[test]
    fn delegation_captures_the_current_launch_and_never_reuses_a_departed_conversation() {
        let manager = crate::pty::manager::SessionManager::new();
        manager.install_fixture_owner("pty", 0, std::time::Duration::ZERO, crate::pty::monitor::new_metadata_store());
        manager.remember_requested_conversation("pty", "codex", "current");
        for cmd in ["pane.spawn", "pane.spawn_tab", "pane.declare_tab"] {
            let mut req = SocketRequest { id: 1, cmd: cmd.into(), args: serde_json::json!({
                "anchorSessionId": "pty", "anchorAgentSessionId": "unverified"
            }) };
            req.capture_delegation_parent(&manager);
            assert_eq!(req.args["anchorAgentSessionId"], "current");
        }
        manager.leave_requested_conversation("pty", "current");
        let mut req = SocketRequest { id: 2, cmd: "pane.spawn_tab".into(), args: serde_json::json!({
            "anchor_session_id": "pty", "anchorAgentSessionId": "current"
        }) };
        req.capture_delegation_parent(&manager);
        assert!(req.args.get("anchorAgentSessionId").is_none());
    }

    #[test]
    fn system_version_reports_build_protocol_commands_and_capability() {
        let payload = system_version_payload();
        assert_eq!(payload["app_version"], env!("CARGO_PKG_VERSION"));
        assert_eq!(payload["api"], serde_json::json!({"major": 1, "minor": 0}));
        assert_eq!(payload["status_protocol"], crate::status_feed::STATUS_PROTOCOL_VERSION);
        assert_eq!(payload["hook_protocol"], serde_json::json!({"major": 1, "minor": 0}));
        let commands = payload["commands"].as_array().unwrap();
        assert!(commands.contains(&serde_json::json!("system.version")));
        assert!(commands.contains(&serde_json::json!("account.switch")));
        assert!(commands.contains(&serde_json::json!("account.use_reset_ticket")));
        assert!(commands.contains(&serde_json::json!("account.usage")));
        assert!(commands.contains(&serde_json::json!("session.state_view")));
        assert!(commands.contains(&serde_json::json!("session.opened")));
        assert!(commands.contains(&serde_json::json!("session.set_done")));
        assert!(commands.contains(&serde_json::json!("agent.hooks.status")));
        assert!(!commands.contains(&serde_json::json!("agent.hooks.set")));
        assert!(commands.contains(&serde_json::json!("pane.spawn")));
        assert!(commands.contains(&serde_json::json!("pane.start_tab")));
        assert!(commands.contains(&serde_json::json!("pane.screen")));
        assert!(commands.contains(&serde_json::json!("pane.capture")));
        assert!(payload["capabilities"].as_array().unwrap().contains(
            &serde_json::json!("state_view.input_revision_nullable")
        ));
        for capability in [
            "send.enter.single",
            "pane.screen.v1",
            "pane.capture.v1",
            "spawn.launch_spec.all_modes",
            "launch.kind_env",
            "agent.hooks.status",
            "agent.capabilities.v1",
            "account.switch.v1",
            "account.usage.presentation.v1",
            "account.use_reset_ticket",
        ] {
            assert!(payload["capabilities"]
                .as_array()
                .unwrap()
                .contains(&serde_json::json!(capability)));
        }
        #[cfg(not(feature = "e2e"))]
        assert!(!commands.iter().any(|name| name.as_str().unwrap().starts_with("e2e.")));
        #[cfg(feature = "e2e")]
        assert!(commands.contains(&serde_json::json!("e2e.eval")));
    }

    #[test]
    fn account_reset_api_diagnostics_never_format_private_fields() {
        let request = SocketRequest { id: 7, cmd: "account.use_reset_ticket".into(), args: serde_json::json!({
            "provider":"codex", "profile_id":"private@example.test", "expected_email":"private@example.test",
            "request_id":"synthetic-secret", "token":"synthetic-secret",
        }) };
        for status in ["used", "unconfirmed", "no_ticket", "not_usable", "rejected", "failed"] {
            let response = SocketResponse { id: 7, error: None, result: Some(serde_json::json!({
                "status":status, "error_code":"private@example.test synthetic-secret",
            })) };
            assert_eq!(account_api_log_line(&request, &response).unwrap(), format!("cmd=account.use_reset_ticket provider=codex result={status}"));
        }
        let response = SocketResponse { id: 7, error: Some("private@example.test synthetic-secret".into()), result: None };
        assert_eq!(account_api_log_line(&request, &response).unwrap(), "cmd=account.use_reset_ticket provider=codex result=unknown");
    }

    #[test]
    fn account_api_diagnostics_format_only_fixed_literals() {
        let mut request = SocketRequest { id: 42, cmd: "account.switch".into(), args: serde_json::json!({
            "provider": "claude", "profile_id": "private@example.test",
            "token": "synthetic-secret", "path": "/private/auth.json",
        }) };
        for status in ["switched", "already_active", "rejected", "failed"] {
            let response = SocketResponse { id: 42, error: None, result: Some(serde_json::json!({
                "status": status, "email": "private@example.test", "error_code": "synthetic-secret",
            })) };
            assert_eq!(account_api_log_line(&request, &response).as_deref(), Some(format!("cmd=account.switch provider=claude result={status}").as_str()));
        }
        request.args["provider"] = serde_json::json!("private@example.test\nsynthetic-secret");
        let response = SocketResponse { id: 42, error: Some("private@example.test synthetic-secret".into()), result: None };
        assert_eq!(account_api_log_line(&request, &response).as_deref(), Some("cmd=account.switch provider=invalid result=unknown"));
        let response = SocketResponse { id: 42, error: None, result: Some(serde_json::json!({"status": "private@example.test synthetic-secret"})) };
        assert_eq!(account_api_log_line(&request, &response).as_deref(), Some("cmd=account.switch provider=invalid result=unknown"));
        request.cmd = "account.usage".into();
        assert!(account_api_log_line(&request, &response).is_none());
    }

    #[test]
    fn agent_design_refresh_is_discoverable_without_changing_adapter_capabilities() {
        let snapshot = serde_json::json!({"version": 1, "adapters": [{"agent": "codex"}]});
        let payload = agent_capabilities_payload(snapshot.clone());
        assert_eq!(payload["version"], snapshot["version"]);
        assert_eq!(payload["adapters"], snapshot["adapters"]);
        assert!(payload["commands"].as_array().unwrap().contains(&serde_json::json!("agent_design.refresh")));
        assert!(system_version_payload()["commands"].as_array().unwrap().contains(&serde_json::json!("agent_design.refresh")));
    }

    #[test]
    fn agent_design_refresh_refuses_pane_credentials_and_accepts_the_broad_realm() {
        let mut narrow = serde_json::json!({"cmd": "agent_design.refresh", "hook_cap": "pane-only", "args": {"workFolder": null}});
        assert!(matches!(classify_and_strip_credentials(&mut narrow), CredentialRealm::Hook(_)));
        assert!(hook_realm_forbids(narrow["cmd"].as_str().unwrap()));
        assert!(narrow.get("hook_cap").is_none());
        let mut broad = serde_json::json!({"cmd": "agent_design.refresh", "token": "a".repeat(64)});
        let CredentialRealm::Broad(token) = classify_and_strip_credentials(&mut broad) else { panic!("expected broad realm") };
        assert!(enforcing_auth().authorize(token.as_deref()));
        assert!(!broad_realm_forbids("agent_design.refresh"));
        assert!(!enforcing_auth().authorize(Some("pane-only")));
        assert!(!hook_realm_forbids("hook.status"));
    }

    #[test]
    fn agent_design_refresh_socket_response_preserves_the_wire_envelope() {
        let value = serde_json::json!({"accepted": true, "alreadyRunning": true});
        assert_eq!(serde_json::to_value(agent_design_refresh_response(7, Ok(value.clone()))).unwrap(),
            serde_json::json!({"id": 7, "result": value, "error": null}));
        assert_eq!(serde_json::to_value(agent_design_refresh_response(8, Err("workFolderUnknown".into()))).unwrap(),
            serde_json::json!({"id": 8, "result": null, "error": "workFolderUnknown"}));
    }

    fn attention_evidence(
        observed_at: u64,
        session_epoch: u64,
        attention: AttentionKind,
        attention_id: Option<&str>,
    ) -> Evidence {
        Evidence {
            observed_at,
            source: EvidenceSource::Hook,
            session_epoch: Some(session_epoch),
            process: None,
            signal: EvidenceSignal::Hook {
                attention,
                attention_id: attention_id.map(str::to_string),
                detail: None,
                confidence: 1.0,
                stale_after: 60_000,
            },
        }
    }

    fn enforcing_auth() -> SocketAuth {
        SocketAuth::enforcing("a".repeat(64))
    }

    #[test]
    fn valid_token_is_accepted_and_stripped_from_the_request() {
        let auth = enforcing_auth();
        let mut request = serde_json::json!({
            "cmd": "pane.list_all",
            "args": {},
            "token": "a".repeat(64),
        });

        let provided = take_request_token(&mut request);

        assert_eq!(provided.as_deref(), Some("a".repeat(64).as_str()));
        assert!(auth.authorize(provided.as_deref()));
        // The credential must not reach the frontend bridge or any log line.
        assert_eq!(
            request,
            serde_json::json!({ "cmd": "pane.list_all", "args": {} })
        );
    }

    #[test]
    fn missing_wrong_and_non_string_tokens_are_rejected() {
        let auth = enforcing_auth();

        assert!(!auth.authorize(None));
        assert!(!auth.authorize(Some("")));
        assert!(!auth.authorize(Some(&format!("{}b", "a".repeat(63)))));
        assert!(!auth.authorize(Some("a")));

        let mut numeric = serde_json::json!({ "cmd": "pane.list_all", "token": 7 });
        assert_eq!(take_request_token(&mut numeric), None);
        assert_eq!(numeric, serde_json::json!({ "cmd": "pane.list_all" }));
    }

    #[test]
    fn disabled_auth_accepts_requests_with_and_without_a_token() {
        let auth = SocketAuth::disabled();

        assert!(auth.authorize(None));
        assert!(auth.authorize(Some("whatever")));
    }

    #[test]
    fn only_the_documented_off_value_disables_enforcement() {
        // Parameter seam: the env var is read once at startup, never in tests.
        assert!(auth_disabled_by_setting(Some("off")));
        assert!(auth_disabled_by_setting(Some(" OFF ")));
        assert!(!auth_disabled_by_setting(None));
        assert!(!auth_disabled_by_setting(Some("")));
        assert!(!auth_disabled_by_setting(Some("false")));
        assert!(!auth_disabled_by_setting(Some("0")));
        assert!(!auth_disabled_by_setting(Some("offline")));
    }

    #[test]
    fn unauthorized_reply_is_the_documented_wire_shape() {
        assert_eq!(
            serde_json::to_string(&unauthorized_response()).unwrap(),
            r#"{"ok":false,"error":"unauthorized"}"#
        );
    }

    #[test]
    fn rejection_logging_reports_once_per_window_and_counts_the_rest() {
        let throttle = RejectionLogThrottle::new();

        assert_eq!(throttle.take_report(1_000, 60_000), Some(0));
        assert_eq!(throttle.take_report(1_001, 60_000), None);
        assert_eq!(throttle.take_report(60_999, 60_000), None);
        // Window elapsed: report, carrying the retries that were swallowed.
        assert_eq!(throttle.take_report(61_000, 60_000), Some(2));
        assert_eq!(throttle.take_report(61_001, 60_000), None);
        assert_eq!(throttle.take_report(200_000, 60_000), Some(1));
    }

    #[test]
    fn socket_tokens_are_fresh_64_char_hex_written_next_to_the_port_file() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join(SOCKET_TOKEN_FILE);

        let first = write_socket_token(&path).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), first);
        assert_eq!(first.len(), 64);
        assert!(first.chars().all(|ch| ch.is_ascii_hexdigit()));

        // Per-process lifetime: restarting overwrites the previous secret.
        let second = write_socket_token(&path).unwrap();
        assert_ne!(first, second);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), second);
        assert!(!SocketAuth::enforcing(second).authorize(Some(&first)));
    }

    #[tokio::test]
    async fn frontend_response_is_forwarded_without_timeout() {
        let pending_requests = DashMap::new();
        let (tx, rx) = oneshot::channel();
        pending_requests.insert(7, tx);
        let (_, sender) = pending_requests
            .remove(&7)
            .expect("pending response sender should exist");
        sender
            .send(SocketResponse {
                id: 7,
                result: Some(serde_json::json!({ "ok": true })),
                error: None,
            })
            .expect("response receiver should remain open");

        let response =
            await_frontend_response(&pending_requests, 7, rx, Duration::from_secs(1)).await;

        assert_eq!(response.id, 7);
        assert_eq!(response.result, Some(serde_json::json!({ "ok": true })));
        assert_eq!(response.error, None);
        assert!(pending_requests.is_empty());
    }

    #[tokio::test]
    async fn dropped_frontend_sender_returns_error_and_cleans_pending_request() {
        let pending_requests = DashMap::new();
        let (tx, rx) = oneshot::channel();
        pending_requests.insert(8, tx);
        let (_, sender) = pending_requests
            .remove(&8)
            .expect("pending response sender should exist");
        drop(sender);

        let response =
            await_frontend_response(&pending_requests, 8, rx, Duration::from_secs(1)).await;

        assert_eq!(response.id, 8);
        assert_eq!(response.result, None);
        assert_eq!(
            response.error.as_deref(),
            Some("Frontend dropped the request")
        );
        assert!(pending_requests.is_empty());
    }

    #[tokio::test]
    async fn frontend_timeout_removes_pending_request() {
        let pending_requests = DashMap::new();
        let (tx, rx) = oneshot::channel();
        pending_requests.insert(9, tx);

        let response = await_frontend_response(&pending_requests, 9, rx, Duration::ZERO).await;

        assert_eq!(response.id, 9);
        assert_eq!(response.result, None);
        assert_eq!(
            response.error.as_deref(),
            Some("Frontend response timed out")
        );
        assert!(pending_requests.is_empty());
    }

    #[test]
    fn state_view_accepts_optional_snake_or_camel_case_session_id() {
        assert_eq!(state_view_session_id(&Value::Null).unwrap(), None);
        assert_eq!(
            state_view_session_id(&serde_json::json!({ "session_id": "session-a" })).unwrap(),
            Some("session-a".to_string())
        );
        assert_eq!(
            state_view_session_id(&serde_json::json!({ "sessionId": "session-b" })).unwrap(),
            Some("session-b".to_string())
        );
        assert!(state_view_session_id(&serde_json::json!({ "session_id": 3 })).is_err());
    }

    #[test]
    fn send_text_without_expectations_stays_on_legacy_frontend_path() {
        let store = SessionStateStore::new();
        assert!(guard_send_text_request(
            &store,
            41,
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "text": "yes",
                "enter": true,
            }),
        )
        .unwrap()
        .is_none());
        assert!(
            guard_send_text_request(&store, 42, "workspace.list", &serde_json::json!({}))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn send_text_expectations_accept_snake_and_camel_case_aliases() {
        let snake = send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "session_id": "session-a",
                "expected_session_epoch": 7,
                "expected_attention_id": "attention-a",
                "expected_session_revision": 11,
                "expected_input_revision": 5,
            }),
        )
        .unwrap()
        .unwrap();
        let camel = send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "expectedSessionEpoch": 7,
                "expectedAttentionId": "attention-a",
                "expectedSessionRevision": 11,
                "expectedInputRevision": 5,
            }),
        )
        .unwrap()
        .unwrap();

        assert_eq!(snake, camel);
        let none_attention = send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "expectedAttentionId": null,
                "expectedSessionRevision": 11,
                "expectedInputRevision": 5,
            }),
        )
        .unwrap()
        .unwrap();
        assert_eq!(none_attention.attention_id, Some(None));
        assert!(send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "expectedSessionEpoch": null,
            }),
        )
        .is_err());
        assert!(send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "expected_session_epoch": 7,
                "expectedSessionEpoch": 8,
            }),
        )
        .is_err());
        assert!(send_text_expectations(
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "session-a",
                "expectedAttentionId": "attention-a",
                "expectedSessionRevision": 11,
            }),
        )
        .is_err());
    }

    #[test]
    fn guarded_send_rejects_unknown_session_with_structured_result() {
        let response = guard_send_text_request(
            &SessionStateStore::new(),
            43,
            "pane.send_text",
            &serde_json::json!({
                "sessionId": "missing",
                "expectedSessionEpoch": 1,
            }),
        )
        .unwrap()
        .unwrap();

        assert_eq!(response.id, 43);
        assert_eq!(response.error, None);
        assert_eq!(
            response.result.unwrap(),
            serde_json::json!({
                "sent": false,
                "reason": "unknown_session",
                "current": null,
            })
        );
    }

    #[test]
    fn guarded_send_rejects_epoch_mismatch_and_returns_latest_feed_view() {
        let store = SessionStateStore::new();
        store.ingest(
            "session-a",
            Evidence::monitor_status(10, 7, MonitorStatus::Idle, None),
        );
        let result = stale_send_text_result(
            &store,
            &SendTextExpectations {
                session_id: "session-a".to_string(),
                session_epoch: Some(6),
                attention_id: None,
                session_revision: None,
            },
        )
        .unwrap();

        assert_eq!(result["sent"], false);
        assert_eq!(result["reason"], "session_epoch");
        assert_eq!(result["current"]["session_id"], "session-a");
        assert_eq!(result["current"]["session_revision"], 1);
        assert_eq!(result["current"]["status"]["session_epoch"], 7);
    }

    #[test]
    fn guarded_send_rejects_changed_and_resolved_attention() {
        let store = SessionStateStore::new();
        store.ingest(
            "session-a",
            Evidence::monitor_status(10, 7, MonitorStatus::Idle, None),
        );
        store.ingest(
            "session-a",
            attention_evidence(20, 7, AttentionKind::Input, Some("attention-a")),
        );
        let expected_a = SendTextExpectations {
            session_id: "session-a".to_string(),
            session_epoch: None,
            attention_id: Some(Some("attention-a".to_string())),
            session_revision: None,
        };
        assert_eq!(stale_send_text_result(&store, &expected_a), None);

        store.ingest(
            "session-a",
            attention_evidence(30, 7, AttentionKind::Approval, Some("attention-b")),
        );
        let changed = stale_send_text_result(&store, &expected_a).unwrap();
        assert_eq!(changed["reason"], "attention_id");
        assert_eq!(
            changed["current"]["status"]["attention"]["attention_id"],
            "attention-b"
        );

        store.ingest(
            "session-a",
            attention_evidence(40, 7, AttentionKind::None, None),
        );
        let expected_b = SendTextExpectations {
            attention_id: Some(Some("attention-b".to_string())),
            ..expected_a
        };
        let resolved = stale_send_text_result(&store, &expected_b).unwrap();
        assert_eq!(resolved["reason"], "attention_id");
        assert_eq!(
            resolved["current"]["status"]["attention"]["attention_id"],
            Value::Null
        );
    }

    #[test]
    fn guarded_send_allows_old_or_equal_revision_and_rejects_future_revision() {
        let store = SessionStateStore::new();
        let current = store.ingest(
            "session-a",
            Evidence::monitor_status(10, 7, MonitorStatus::Idle, None),
        );
        assert_eq!(current.session_revision, 1);

        for expected_revision in [0, 1] {
            assert_eq!(
                stale_send_text_result(
                    &store,
                    &SendTextExpectations {
                        session_id: "session-a".to_string(),
                        session_epoch: None,
                        attention_id: None,
                        session_revision: Some(expected_revision),
                    },
                ),
                None
            );
        }
        let future = stale_send_text_result(
            &store,
            &SendTextExpectations {
                session_id: "session-a".to_string(),
                session_epoch: None,
                attention_id: None,
                session_revision: Some(2),
            },
        )
        .unwrap();
        assert_eq!(future["reason"], "session_revision");
        assert_eq!(future["current"]["session_revision"], 1);
    }

    #[test]
    fn stale_send_text_current_uses_the_store_projection_without_changing_acceptance_guards() {
        use std::sync::atomic::{AtomicU64, Ordering};
        let output_at = 1_000_100;
        let clock = Arc::new(AtomicU64::new(output_at));
        let read_clock = clock.clone();
        let store = SessionStateStore::with_clock(Arc::new(move || read_clock.load(Ordering::SeqCst)));
        store.ingest("session-a", Evidence::last_output(output_at, 1, crate::session_state::OutputOrigin::Pty));
        let before = store.current_view("session-a").unwrap();
        clock.store(output_at + crate::session_state::QUIET_AFTER_MS, Ordering::SeqCst);
        let mut expectations = SendTextExpectations {
            session_id: "session-a".into(),
            session_epoch: Some(2),
            attention_id: None,
            session_revision: None,
        };
        let stale = stale_send_text_result(&store, &expectations).unwrap();
        assert_eq!(stale["reason"], "session_epoch");
        assert_eq!(stale["current"]["status"]["ui_state"], "idle");
        assert_eq!(stale["current"]["status"]["activity"], "streaming");
        assert_eq!(stale["current"]["session_revision"], before.session_revision + 1);
        expectations.session_epoch = Some(1);
        for revision in [0, before.session_revision, before.session_revision + 1] {
            expectations.session_revision = Some(revision);
            assert!(stale_send_text_result(&store, &expectations).is_none());
        }
        expectations.session_revision = Some(before.session_revision + 2);
        assert_eq!(stale_send_text_result(&store, &expectations).unwrap()["reason"], "session_revision");
    }

    #[tokio::test]
    async fn phone_marks_are_dispatched_on_the_authenticated_socket() {
        use serde_json::json;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = TcpStream::connect(listener.local_addr().unwrap()).await.unwrap();
        let (stream, peer) = listener.accept().await.unwrap();
        let auth = Arc::new(enforcing_auth());
        let tab = "socket-mark-pty";
        let cases = [
            ("session.opened", json!({"session_ids": [tab]}), true),
            ("session.set_done", json!({"session_id": tab, "done": true}), true),
            ("session.opened", json!({}), false),
            ("session.set_done", json!({"session_id": tab}), false),
            ("session.set_done", json!({"done": true}), false),
        ];
        for (cmd, args, _) in &cases {
            let request = json!({"cmd": cmd, "args": args, "token": auth.expected_token.as_ref()});
            write_json_line(&mut client, &request).await.unwrap();
        }
        client.shutdown().await.unwrap();

        // Any fallthrough to the frontend must fail without waiting for the bridge timeout.
        let app: std::sync::LazyLock<AppHandle> =
            std::sync::LazyLock::new(|| panic!("unexpected UI dispatch"));
        let state = SocketState {
            pending_requests: Default::default(),
            next_id: AtomicUsize::new(1),
        };
        handle_connection(stream, app, &state, &SessionStateStore::new(), auth, peer).await;

        let mut lines = BufReader::new(client).lines();
        for (i, (cmd, _, ok)) in cases.into_iter().enumerate() {
            let line = lines.next_line().await.unwrap().unwrap();
            let expected = if ok {
                json!({"id": i + 1, "result": {}, "error": null})
            } else {
                json!({"id": i + 1, "result": null, "error": format!("invalid {cmd} arguments")})
            };
            assert_eq!(serde_json::from_str::<Value>(&line).unwrap(), expected);
        }
        assert!(lines.next_line().await.unwrap().is_none());
        let marks = crate::session_state::seat_inputs::seat_inputs().marks();
        assert!(marks.opened_at.contains_key(tab));
        assert!(marks.done_at.contains_key(tab));
    }

    #[tokio::test]
    async fn status_connection_orders_snapshot_before_delta_and_cleans_up_on_eof() {
        let store = SessionStateStore::new();
        store.ingest(
            "session-a",
            Evidence::monitor_status(1, 1, MonitorStatus::Idle, None),
        );
        let feed = crate::status_feed::StatusFeed::new(store.clone());
        store.set_change_listener(feed.change_listener());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_feed = feed.clone();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, writer) = stream.into_split();
            serve_status_connection(
                BufReader::new(reader),
                writer,
                server_feed,
                crate::status_feed::FeedRequest {
                    v: 2,
                    id: 41,
                    cmd: "status.subscribe".to_string(),
                    args: serde_json::json!({}),
                },
            )
            .await;
        });

        let client = TcpStream::connect(address).await.unwrap();
        let (reader, writer) = client.into_split();
        let mut lines = BufReader::new(reader).lines();
        let response: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        let snapshot: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(response["kind"], "response");
        assert_eq!(response["id"], 41);
        assert_eq!(snapshot["event"], "status.snapshot");
        assert_eq!(snapshot["seq"], 0);

        store.ingest(
            "session-a",
            Evidence::monitor_status(2, 1, MonitorStatus::Working, None),
        );
        let delta: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(delta["event"], "status.changed");
        assert_eq!(delta["seq"], 1);
        assert_eq!(delta["session_revision"], 2);

        drop(lines);
        drop(writer);
        server.await.unwrap();
        assert_eq!(feed.subscriber_count(), 0);
    }

    #[tokio::test]
    async fn status_connection_allows_only_snapshot_requests_after_subscribe() {
        let store = SessionStateStore::new();
        let feed = crate::status_feed::StatusFeed::new(store.clone());
        store.set_change_listener(feed.change_listener());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (reader, writer) = stream.into_split();
            serve_status_connection(
                BufReader::new(reader),
                writer,
                feed,
                crate::status_feed::FeedRequest {
                    v: 2,
                    id: 1,
                    cmd: "status.subscribe".to_string(),
                    args: serde_json::json!({}),
                },
            )
            .await;
        });

        let stream = TcpStream::connect(address).await.unwrap();
        let (reader, mut writer) = stream.into_split();
        let mut lines = BufReader::new(reader).lines();
        let _ = lines.next_line().await.unwrap().unwrap();
        let _ = lines.next_line().await.unwrap().unwrap();

        writer
            .write_all(b"{\"v\":2,\"id\":2,\"cmd\":\"workspace.list\",\"args\":{}}\n")
            .await
            .unwrap();
        let error: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(error["kind"], "response");
        assert!(error["error"]
            .as_str()
            .unwrap()
            .contains("unsupported command"));

        writer
            .write_all(b"{\"v\":2,\"id\":3,\"cmd\":\"status.snapshot\",\"args\":{}}\n")
            .await
            .unwrap();
        let snapshot: Value =
            serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(snapshot["kind"], "response");
        assert_eq!(snapshot["id"], 3);
        assert!(snapshot["result"]["server_epoch"].is_string());
        assert!(snapshot["result"]["sessions"].is_array());

        drop(lines);
        drop(writer);
        server.await.unwrap();
    }

    #[test]
    fn credential_realms_are_exclusive_and_credentials_are_stripped() {
        let mut both = serde_json::json!({
            "token": "broad",
            "hook_cap": "cap",
            "cmd": "hook.health"
        });
        assert_eq!(
            classify_and_strip_credentials(&mut both),
            CredentialRealm::Both
        );
        assert!(both.get("token").is_none());
        assert!(both.get("hook_cap").is_none());

        let mut hook = serde_json::json!({
            "hook_cap": "cap",
            "cmd": "pane.spawn"
        });
        assert_eq!(
            classify_and_strip_credentials(&mut hook),
            CredentialRealm::Hook(Some("cap".to_string()))
        );
        for command in ["pane.spawn", "pane.send_text", "pane.read", "pane.screen", "pane.capture", "pane.close_tab"] {
            assert!(!command.starts_with("hook."));
        }

        let mut broad = serde_json::json!({
            "token": "broad",
            "cmd": "hook.observe"
        });
        assert_eq!(
            classify_and_strip_credentials(&mut broad),
            CredentialRealm::Broad(Some("broad".to_string()))
        );
        assert!(broad_realm_forbids("hook.observe"));
        assert!(broad_realm_forbids("hook.health"));
    }

    #[tokio::test]
    async fn bounded_reader_rejects_two_mib_without_allocating_an_unbounded_line() {
        let data = vec![b'x'; 2 * 1024 * 1024];
        let mut reader = BufReader::new(data.as_slice());
        assert!(matches!(
            read_bounded_line(&mut reader, SOCKET_FRAME_MAX_BYTES)
                .await
                .unwrap(),
            BoundedLine::TooLarge
        ));
    }

    #[tokio::test]
    async fn bounded_reader_preserves_invalid_utf8_for_malformed_json_rejection() {
        let data = [0xff, b'\n'];
        let mut reader = BufReader::new(data.as_slice());
        let BoundedLine::Line(line) = read_bounded_line(&mut reader, SOCKET_FRAME_MAX_BYTES)
            .await
            .unwrap()
        else {
            panic!("expected one bounded line");
        };
        assert!(serde_json::from_slice::<Value>(&line).is_err());
    }
}
