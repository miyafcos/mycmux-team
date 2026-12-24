//! Claude's stream-json connection. The input reader lives for the whole connection;
//! dropping a UI wait must not lose half a frame or make the next line its continuation.
use super::{
    claude_child::{Lease, Mode, Target},
    claude_control::Controls,
    claude_port::Stream,
    protocol::{self, Answer, Configuration, Notice, Role},
    slots::AgentKind,
};
use serde_json::{json, Value};
use std::{collections::BTreeSet, path::Path, time::Duration};
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{mpsc, OwnedSemaphorePermit, Semaphore},
    time::{timeout, timeout_at, Instant},
};
use uuid::Uuid;

pub(super) use super::port::CLAUDE_VERIFIED_VERSION as VERIFIED_VERSION;
const MAX_BYTES: usize = 16 * 1024 * 1024;
const MAX_USER_BYTES: usize = 256 * 1024;
// Permit a reply and a large user frame to cross even on a small pipe.
// A single legal line can exceed this budget and then occupies it alone.
const BUFFERED_BYTES: usize = 4 * 1024 * 1024;
const BUFFERED_FRAMES: usize = 128;
const FOLLOW_UP_WAIT: Duration = Duration::from_secs(5);
const CONTROL_WAIT: Duration = Duration::from_secs(30);
const LOST: &str = "trial_claude_disconnected";
pub(super) const UNCONFIRMED_DELIVERY: &str = "trial_claude_delivery_unconfirmed";
const INVALID: &str = "trial_claude_invalid_frame";
const MODE: &str = "trial_claude_permission_mode";
const SESSION: &str = "trial_claude_session_mismatch";
const CWD: &str = "trial_claude_cwd_mismatch";
type Frame = Result<Value, &'static str>;
type Writer = Box<dyn AsyncWrite + Unpin + Send>;

pub(super) fn initialize(id: &str) -> Value {
    json!({"type":"control_request","request_id":id,
        "request":{"subtype":"initialize","hooks":{},"sdkMcpServers":[]}})
}

pub(super) fn user(session: Uuid, text: &str, id: Uuid) -> Value {
    json!({"type":"user","uuid":id,"session_id":session.to_string(),"parent_tool_use_id":null,
        "message":{"role":"user","content":text}})
}

// The fields and the framing differ from the JSON-RPC dialects. Bound the line before
// allocating it, reject a truncated last object, and never return the CLI's raw diagnostics.
pub(super) async fn read_frame<R: AsyncBufRead + Unpin>(reader: &mut R) -> Frame {
    read_sized(reader).await.map(|(frame, _)| frame)
}

async fn read_sized<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<(Value, usize), &'static str> {
    let line = read_line(reader).await?;
    Ok((serde_json::from_slice(&line).map_err(|_| INVALID)?, line.len()))
}

pub(super) async fn read_line<R: AsyncBufRead + Unpin>(reader: &mut R) -> Result<Vec<u8>, &'static str> {
    let mut line = Vec::new();
    loop {
        let bytes = reader.fill_buf().await.map_err(|_| LOST)?;
        if bytes.is_empty() {
            return Err(if line.is_empty() { LOST } else { INVALID });
        }
        let end = bytes.iter().position(|&b| b == b'\n');
        let n = end.map_or(bytes.len(), |pos| pos + 1);
        if n > MAX_BYTES - line.len() {
            return Err("trial_claude_output_limit");
        }
        line.extend_from_slice(&bytes[..n]);
        reader.consume(n);
        if end.is_some() {
            return Ok(line);
        }
    }
}

async fn write_checked(
    writer: &mut Writer,
    frame: &Value,
    mut current: impl FnMut() -> bool,
) -> Result<(), &'static str> {
    write_line(writer, frame, CONTROL_WAIT, |_| current()).await
}

async fn write_line(
    writer: &mut Writer,
    frame: &Value,
    wait: Duration,
    mut current: impl FnMut(bool) -> bool,
) -> Result<(), &'static str> {
    let mut data = serde_json::to_vec(frame).map_err(|_| INVALID)?;
    if data.len() >= MAX_BYTES {
        return Err("trial_claude_input_limit");
    }
    data.push(b'\n');
    let mut rest = data.as_slice();
    let result = timeout(wait, async {
        while !rest.is_empty() {
            // A blocked pipe can wake up under a different window or account.
            // Recheck on each poll, not just before entering the async write.
            let n = std::future::poll_fn(|cx| {
                if !current(rest.len() == data.len()) {
                    return std::task::Poll::Ready(Err("trial_claude_stale_request"));
                }
                std::pin::Pin::new(&mut **writer).poll_write(cx, rest).map_err(|_| LOST)
            })
            .await?;
            if n == 0 {
                return Err(LOST);
            }
            rest = &rest[n..];
        }
        // The peer can already have read the full line and sent its reply.
        // Finish the handoff even if that reply has invalidated the card.
        writer.flush().await.map_err(|_| LOST)
    })
    .await;
    let result = match result {
        Ok(result) => result,
        Err(_) if rest.is_empty() => return Err(UNCONFIRMED_DELIVERY),
        Err(_) => Err("trial_claude_write_timeout"),
    };
    // An incomplete JSON line cannot be resumed under another owner. Once
    // written, never insert another decision into a damaged stream.
    if result.is_err() && rest.len() != data.len() {
        return Err(LOST);
    }
    result
}

// CLI 2.1.355 splits the very first token using JavaScript whitespace.
// Leading whitespace is message content and aliases are case-sensitive.
pub(super) fn changes_session(text: &str) -> bool {
    let split = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    matches!(text.split(split).next(), Some("/clear" | "/new" | "/reset"))
}

pub(super) fn validate_user(text: &str) -> Result<(), &'static str> {
    if changes_session(text) {
        return Err("trial_claude_session_command");
    }
    if text.trim().is_empty() || text.len() > MAX_USER_BYTES {
        return Err("trial_claude_input_limit");
    }
    Ok(())
}

fn version(value: &Value) -> Result<&str, &'static str> {
    value
        .as_str()
        .filter(|s| {
            !s.is_empty() && s.len() <= 96 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_+".contains(&b))
        })
        .ok_or(INVALID)
}

// A CLI can reject --resume before answering initialize. Do not pass its
// diagnostic text (which can include a session id) into a startup error.
/// Only the exact top-level error for the requested UUID can support a
/// second launch. A generic diagnostic is useful to display but proves nothing.
pub(super) const ABSENT_SESSION: &str = "trial_claude_resume_absent_session";

fn confirms_absence(frame: &Value, session: Uuid) -> bool {
    if frame["type"] != "result" || frame["subtype"] != "error_during_execution" || frame["is_error"] != true
        || !frame["parent_tool_use_id"].is_null() || frame["session_id"] != session.to_string()
    {
        return false;
    }
    let expected = format!("No conversation found with session ID: {session}");
    let mut found = false;
    for entry in [&frame["result"], &frame["error"]].into_iter().chain(frame["errors"].as_array().into_iter().flatten()) {
        if entry.is_null() { continue; }
        let Some(detail) = entry.as_str().or_else(|| entry["message"].as_str()) else { return false };
        if detail.trim().is_empty() { continue; }
        if detail.trim() != expected { return false; }
        found = true;
    }
    found
}

fn resume_refusal(frame: &Value) -> &'static str {
    let details = [&frame["result"], &frame["error"], &frame["response"]["error"]]
        .into_iter()
        .chain(frame["errors"].as_array().into_iter().flatten());
    for detail in details {
        let Some(text) = detail.as_str().or_else(|| detail["message"].as_str()) else { continue };
        let lower = text.to_ascii_lowercase();
        if lower.contains("no conversation found") || lower.contains("session not found") {
            return "trial_claude_resume_not_found";
        }
        if login_needed(text, &lower) {
            return "trial_claude_resume_login";
        }
    }
    "trial_claude_resume_refused"
}

fn login_needed(kind: &str, lower: &str) -> bool {
    matches!(kind, "authentication_failed" | "authentication_error" | "not_logged_in")
        || ["not logged in", "please run /login", "please log in", "please sign in"].iter().any(|s| lower.contains(*s))
}

fn greeting(frame: &Value, id: &str, target: &Target) -> Result<String, &'static str> {
    let response = &frame["response"];
    if target.resume
        && ((frame["type"] == "result"
            && (frame["is_error"] == true || frame["subtype"].as_str().is_some_and(|s| s.starts_with("error_"))))
            || (frame["type"] == "control_response" && response["request_id"] == id && response["subtype"] == "error"))
    {
        if frame.get("session_id").is_some_and(|s| !s.is_null() && s != &target.session.to_string()) {
            return Err(SESSION);
        }
        return Err(if confirms_absence(frame, target.session) { ABSENT_SESSION } else { resume_refusal(frame) });
    }
    if frame["type"] != "control_response" || response["request_id"] != id || response["subtype"] != "success" {
        return Err("trial_claude_initialization_failed");
    }
    for key in ["pending_permission_requests", "pending_user_dialog_requests"] {
        if response.get(key).is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty)) {
            return Err("trial_claude_pending_request");
        }
    }
    let data = &response["response"];
    super::claude_startup::check_mode(data, target.mode.name())?;
    if !data["models"].is_array() {
        return Err(INVALID);
    }
    Ok(version(&data["claude_code_version"]).unwrap_or("unknown").to_owned())
}

/// Only agent-authored explanation text goes to this conversation's plain
/// error row. Never log the frame or forward headers, accounts or tool inputs.
fn error_row(frame: &Value, last: &mut Option<String>, agent: AgentKind) -> Option<Notice> {
    let mut lines = Vec::new();
    let mut add = |s: &str| {
        let s = s.trim();
        if !s.is_empty() && !lines.contains(&s.to_owned()) {
            lines.push(s.to_owned())
        }
    };
    if frame["type"] == "assistant" {
        for block in frame["message"]["content"].as_array().into_iter().flatten().filter(|b| b["type"] == "text") {
            if let Some(text) = block["text"].as_str() {
                add(text)
            }
        }
        if let Some(text) = frame["message"]["content"].as_str() {
            add(text)
        }
    } else if let Some(text) = frame["result"].as_str() {
        add(text)
    }
    for error in frame["errors"].as_array().into_iter().flatten().take(64) {
        if let Some(text) = error.as_str().or_else(|| error["message"].as_str()) {
            add(text)
        }
    }
    if let Some(text) = frame["error"]["message"].as_str() {
        add(text)
    }
    let description = lines.join("\n");
    if last.as_deref() == Some(&description) || (description.is_empty() && last.is_some()) {
        return None;
    }
    let kind = frame["error"].as_str().or_else(|| frame["error"]["type"].as_str()).unwrap_or("");
    let lower = description.to_ascii_lowercase();
    let login = login_needed(kind, &lower);
    // claude-codex signs in to Codex through its proxy, so signing in to Claude would not help it.
    let (sign_in, failed) = if agent == AgentKind::ClaudeCodex {
        ("端末で claude-codex を開いて返事が返ることを確かめてから、もう一度送ってください。",
            "claude-codex が応答を完了できませんでした。")
    } else {
        ("端末で claude を開いてログインしてから、もう一度送ってください。", "Claude が応答を完了できませんでした。")
    };
    let mut message = description.clone();
    if login {
        if !message.is_empty() {
            message.push('\n')
        }
        message.push_str(sign_in);
    } else if message.is_empty() {
        message = failed.into()
    }
    *last = Some(description);
    Some(Notice::AgentError { item_id: Uuid::new_v4().to_string(), message })
}

/// Only wait_input() may be dropped when a competing command wins select!.
/// Process its return value to completion before starting another command.
pub(super) enum Incoming {
    Frame(Frame),
    FollowUpElapsed,
    Deadline,
}

pub(super) enum Work<T> {
    Input(Incoming),
    Command(T),
    Stop,
}

struct ActiveTurn {
    id: String,
    initial_input: Option<Uuid>,
    stream: Stream,
    additions: BTreeSet<Uuid>,
}

fn consumed_inputs(frame: &Value) -> impl Iterator<Item = Uuid> + '_ {
    frame["user_message_uuids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|id| Uuid::try_parse(id.as_str()?).ok())
}

/// At most one unresolved queue cancellation per connection. A late
/// response must name this exact request, never the new turn or its text.
struct QueueCancellation {
    request: String,
    additions: BTreeSet<Uuid>,
    acknowledged: bool,
    finished: bool,
}

#[derive(Default)]
struct Queue {
    supported: bool,
    // A task can run ahead of an addition. Keep the previous unconsumed
    // IDs through the next init, without extending the ordinary idle wait.
    previous: BTreeSet<Uuid>,
    cancellation: Option<QueueCancellation>,
    cancelled: BTreeSet<Uuid>,
    background: bool,
    interrupt_next: bool,
}

impl Queue {
    fn interrupt_written(&mut self, request: &str, active: Option<&ActiveTurn>) {
        if !self.supported {
            return;
        }
        let mut additions = std::mem::take(&mut self.previous);
        if let Some(turn) = active {
            additions.extend(turn.additions.iter().copied());
        }
        if !additions.is_empty() {
            self.cancellation = Some(QueueCancellation {
                request: request.to_owned(), additions, acknowledged: false, finished: active.is_none(),
            });
        }
    }

    fn response(&mut self, frame: &Value) {
        if frame["type"] != "control_response" || !frame["parent_tool_use_id"].is_null() {
            return;
        }
        let Some(cancel) = self.cancellation.as_mut() else { return };
        let body = &frame["response"];
        if cancel.acknowledged || body["request_id"] != cancel.request.as_str() {
            return;
        }
        if body["subtype"] != "success" {
            self.cancellation = None;
            return;
        }
        // Intersect with the IDs we actually sent. Foreign, malformed or
        // duplicated entries never change a different row.
        let mut matched = BTreeSet::new();
        if let Some(cancelled) = body["response"]["cancelled"].as_array() {
            for entry in cancelled {
                if let Some(id) = entry.as_str().and_then(|s| Uuid::try_parse(s).ok()) {
                    if cancel.additions.contains(&id) {
                        matched.insert(id);
                    }
                }
            }
        }
        cancel.additions = matched;
        cancel.acknowledged = true;
        self.publish();
    }

    fn publish(&mut self) {
        if self.cancellation.as_ref().is_some_and(|c| c.acknowledged && c.finished) {
            let confirmed = self.cancellation.take().unwrap();
            self.cancelled.extend(confirmed.additions);
        }
    }

    /// A result's consumed IDs take precedence even if the response came
    /// first. An interrupted turn never retains the five-second send barrier.
    fn finish(&mut self, mut additions: BTreeSet<Uuid>, request: Option<&str>, frame: &Value) -> bool {
        let mut cancel = self.cancellation.as_mut().filter(|c| request == Some(c.request.as_str()));
        if !additions.is_empty() || !self.previous.is_empty() || cancel.is_some() {
            for id in consumed_inputs(frame) {
                self.previous.remove(&id);
                additions.remove(&id);
                if let Some(c) = cancel.as_mut() {
                    c.additions.remove(&id);
                }
            }
        }
        if request.is_some() {
            if let Some(c) = cancel {
                c.finished = true;
                self.publish();
            }
            // Legacy CLIs give no input identity on init. Do not guess a
            // queued user's reply when a background completion also arrived.
            self.interrupt_next = !self.supported && !self.background && !additions.is_empty();
            self.previous.clear();
            return false;
        }
        // A background result need not consume any of the previous
        // additions. Only a newly queued message starts another idle wait.
        let wait = !additions.is_empty();
        self.previous.extend(additions);
        wait
    }
}

pub(super) struct Wire {
    /// Whose conversation this is. Its error rows name that program.
    pub(super) agent: AgentKind,
    target: Target,
    configuration: Configuration,
    before_plan: Mode,
    return_approved: bool,
    version: String,
    frames: mpsc::Receiver<(Frame, OwnedSemaphorePermit)>,
    reader: tokio::task::JoinHandle<()>,
    writer: Option<Writer>,
    pub(super) lease: Option<Lease>,
    turn: Option<ActiveTurn>,
    follow_up_until: Option<Instant>,
    initialized: bool,
    prioritized: usize,
    input_lists_seen: bool,
    interrupted: Option<String>,
    queue: Queue,
    controls: Controls,
    deadline: Option<Instant>,
    silent: bool,
    last_error: Option<String>,
}

impl Drop for Wire {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

impl Wire {
    pub(super) async fn open<R, W>(
        target: Target,
        agent: AgentKind,
        reader: R,
        writer: W,
        mut lease: Option<Lease>,
    ) -> Result<Self, &'static str>
    where
        R: AsyncRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let mut output: Writer = Box::new(writer);
        let mut input = BufReader::new(reader);
        let id = Uuid::new_v4().to_string();
        let handshake = async {
            write_checked(&mut output, &initialize(&id), || true).await?;
            let frame = super::claude_startup::initial_response(&mut input, agent).await?;
            greeting(&frame, &id, &target)
        }
        .await;
        let version = match handshake {
            Ok(version) => version,
            Err(code) => {
                // A refused resume may be retried immediately. Finish this stop
                // before returning the refusal, and surface any unconfirmed stop.
                drop(output);
                drop(input);
                if let Some(lease) = lease.take() {
                    lease.stop_async().await?;
                }
                return Err(code);
            }
        };
        if let Some(lease) = lease.as_mut() {
            lease.ready()
        }
        let (tx, frames) = mpsc::channel(BUFFERED_FRAMES);
        let reader = tokio::spawn(async move {
            let budget = std::sync::Arc::new(Semaphore::new(BUFFERED_BYTES));
            loop {
                let (frame, size) = match read_sized(&mut input).await {
                    Ok((value, size)) => (Ok(value), size),
                    Err(code) => (Err(code), 1),
                };
                let end = frame.is_err();
                let Ok(permit) = budget.clone().acquire_many_owned(size.min(BUFFERED_BYTES) as u32).await else {
                    break;
                };
                if tx.send((frame, permit)).await.is_err() || end {
                    break;
                }
            }
        });
        let mut configuration = Configuration::default();
        configuration.requested.model = target.model.clone();
        configuration.requested.mode = match target.mode {
            Mode::Default => Some(protocol::Mode::Default),
            Mode::Plan => Some(protocol::Mode::Plan),
            Mode::Auto => None,
        };
        configuration.effective.mode = Some(target.mode.name().into());
        Ok(Self {
            agent,
            target,
            configuration,
            before_plan: Mode::Default,
            return_approved: false,
            version,
            frames,
            reader,
            writer: Some(output),
            lease,
            turn: None,
            follow_up_until: None,
            initialized: false,
            prioritized: 0,
            input_lists_seen: false,
            interrupted: None,
            queue: Queue::default(),
            controls: Controls::default(),
            deadline: None,
            silent: false,
            last_error: None,
        })
    }

    pub(super) fn greeting(&self) -> Vec<Notice> {
        if self.version == VERIFIED_VERSION {
            return vec![];
        }
        vec![Notice::VersionUnverified { port: "claude", version: self.version.clone() }]
    }

    pub(super) async fn send(&mut self, text: &str) -> Result<(), &'static str> {
        self.send_checked(text, || true).await
    }

    pub(super) async fn send_checked(&mut self, text: &str, current: impl FnMut() -> bool) -> Result<(), &'static str> {
        if self.turn.is_some() || self.follow_up_until.is_some_and(|until| Instant::now() < until) {
            return Err("trial_turn_busy");
        }
        if (self.follow_up_until.is_some() || self.queue.interrupt_next) && !self.frames.is_empty() {
            return Err("trial_claude_input_pending");
        }
        let input = self.write_user(text, current).await?;
        if !self.input_lists_seen && !self.queue.supported {
            self.queue.previous.clear();
        }
        self.begin_turn(Some(input));
        Ok(())
    }

    // Publish the user's message once, only after the write succeeds. The CLI
    // may combine additions or process a background completion first. No
    // input list is guaranteed on a background or legacy init.
    pub(super) async fn steer_checked(
        &mut self,
        turn: &str,
        text: &str,
        current: impl FnMut() -> bool,
    ) -> Result<(Option<String>, Vec<Notice>), &'static str> {
        if self.active_turn_id() != Some(turn) || !self.initialized || self.interrupted.is_some() {
            return Err("trial_claude_stale_request");
        }
        if self.controls.waiting() {
            return Err("trial_turn_busy");
        }
        // Drain a buffered result or question first. After starting the line
        // ordinary stream updates must not invalidate a partial write. The
        // owner's guard still runs on every poll, just as for a regular send.
        if !self.frames.is_empty() {
            return Err("trial_claude_input_pending");
        }
        let id = self.write_user(text, current).await?;
        self.turn.as_mut().unwrap().additions.insert(id);
        let item_id = id.to_string();
        Ok((
            None,
            vec![
                Notice::MessageStarted { item_id: item_id.clone(), role: Role::User },
                Notice::MessageCompleted { item_id, role: Role::User, text: text.to_owned(), cleared: false },
            ],
        ))
    }

    async fn write_user(&mut self, text: &str, current: impl FnMut() -> bool) -> Result<Uuid, &'static str> {
        validate_user(text)?;
        let writer = self.writer.as_mut().ok_or(LOST)?;
        let id = Uuid::new_v4();
        if let Err(code) = write_checked(writer, &user(self.target.session, text, id), current).await {
            if matches!(code, LOST | UNCONFIRMED_DELIVERY) {
                // The ledger keeps an unconfirmed stop. It must not hide that this may have been delivered.
                let _ = self.stop().await;
            }
            return Err(code);
        }
        Ok(id)
    }

    pub(super) fn active_turn_id(&self) -> Option<&str> {
        self.turn.as_ref().map(|turn| turn.id.as_str())
    }

    fn begin_turn(&mut self, initial_input: Option<Uuid>) {
        self.turn = Some(ActiveTurn {
            // A local send owns the UUID already passed in its user frame.
            // A background task with no input still needs a distinct turn.
            id: initial_input.unwrap_or_else(Uuid::new_v4).to_string(),
            initial_input,
            stream: Stream::default(),
            additions: BTreeSet::new(),
        });
        self.follow_up_until = None;
        self.last_error = None;
        self.initialized = false;
        self.interrupted = None;
        self.queue.background = false;
        self.queue.interrupt_next = false;
        self.controls = Controls::default();
        self.deadline = Some(Instant::now() + super::SILENCE_WAIT);
    }

    fn approved_return(&self, frame: &Value) -> bool {
        self.target.mode == Mode::Plan && self.return_approved && frame["permissionMode"] == self.before_plan.name()
    }

    fn change_mode(&mut self, mode: Mode) -> Notice {
        self.return_approved = false;
        self.target.mode = mode;
        self.configuration.effective.mode = Some(mode.name().into());
        Notice::ConfigurationChanged { configuration: self.configuration.clone() }
    }

    // An approved exit may first appear on init after an interruption.
    // Do not consume the approval until the entire init has been verified.
    fn check_init(&self, frame: &Value) -> Result<bool, &'static str> {
        if frame["session_id"] != self.target.session.to_string() {
            return Err(SESSION);
        }
        let returning = self.approved_return(frame);
        if frame["permissionMode"] != self.target.mode.name() && !returning {
            return Err(MODE);
        }
        let path = Path::new(frame["cwd"].as_str().ok_or(CWD)?);
        if !super::claude_startup::same_cwd(&self.target.cwd, path) {
            return Err(CWD);
        }
        Ok(returning)
    }

    async fn refuse_one(&mut self, frame: &Value) -> Result<Vec<Notice>, &'static str> {
        if let Some(id) = frame["request_id"].as_str().filter(|s| !s.is_empty() && s.len() <= 4096) {
            let reply = json!({"type":"control_response","response":{"request_id":id,"subtype":"error",
                "error":"This request is not supported by this view."}});
            write_checked(self.writer.as_mut().ok_or(LOST)?, &reply, || true).await?;
        }
        let kind = frame["request"]["subtype"].as_str().filter(|s| {
            !s.is_empty() && s.len() <= 128 && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"_.:-/".contains(&b))
        });
        let message = match kind {
            Some(name) => format!("この表示では答えられない依頼（{name}）を断りました。"),
            None => "この表示では答えられない依頼を断りました。".into(),
        };
        Ok(vec![Notice::Information { item_id: Uuid::new_v4().to_string(), message }])
    }

    async fn receive(&mut self, frame: Value) -> Result<Vec<Notice>, &'static str> {
        let Some(kind) = frame["type"].as_str() else { return Ok(vec![]) };
        // A child may use its own directory, session and permission mode.
        // Only the parent describes this connection or confirms its input.
        if matches!(kind, "system" | "result") && !frame["parent_tool_use_id"].is_null() {
            return Ok(vec![]);
        }
        if kind == "system" && frame["subtype"] == "init" {
            let returning = self.check_init(&frame)?;
            let stop_queued = self.turn.is_none() && self.queue.interrupt_next;
            let mut out = Vec::new();
            if self.turn.is_none() && self.initialized {
                // Only a top-level init after a verified turn starts a new one.
                let addition = consumed_inputs(&frame).find(|id| self.queue.previous.contains(id));
                self.begin_turn(addition);
                out.push(Notice::TurnStarted);
            }
            // A duplicate init can confirm a mode change without starting a turn.
            let pending = self.turn.is_some() && !self.initialized;
            let mut named = false;
            if pending || returning {
                if let Some(model) = frame["model"].as_str().filter(|s| !s.is_empty() && s.len() <= 256) {
                    named = self.configuration.effective.model.as_deref() != Some(model);
                    self.configuration.effective.model = Some(model.into());
                }
            }
            if returning {
                out.push(self.change_mode(self.before_plan));
            } else if named {
                // Claude names its model only here, on the first reply.
                out.push(Notice::ConfigurationChanged { configuration: self.configuration.clone() });
            }
            if !pending {
                return Ok(out);
            }
            self.initialized = true;
            self.input_lists_seen |= frame["user_message_uuids"].is_array();
            self.queue.supported = frame["capabilities"].as_array()
                .is_some_and(|flags| flags.iter().any(|flag| flag == "interrupt_cancel_queued_v1"));
            if stop_queued {
                // begin_turn consumed the one attempt. A later background
                // reply, or a user starting again, does not inherit it.
                out.extend(self.interrupt().await?);
            }
            if let Some(found) = frame.get("claude_code_version") {
                let observed = version(found).unwrap_or("unknown");
                if observed != self.version {
                    self.version = observed.to_owned();
                    out.extend(self.greeting());
                }
            }
            return Ok(out);
        }
        if frame.get("session_id").is_some_and(|s| !s.is_null() && s != &self.target.session.to_string()) {
            return Err(SESSION);
        }
        if kind == "system" {
            if frame["subtype"] == "compact_boundary" {
                // One row for each: a turn can be compacted twice. The summary itself is not shown.
                let item_id = frame["uuid"].as_str().filter(|s| !s.is_empty() && s.len() <= 128)
                    .map_or_else(|| Uuid::new_v4().to_string(), str::to_owned);
                return Ok(vec![Notice::ContextCompaction { item_id: Some(item_id), completed: true, summary: None }]);
            }
            if frame["subtype"] == "task_notification" {
                self.queue.background = true;
                self.queue.interrupt_next = false;
            }
            if frame.get("permissionMode").is_some_and(|mode| mode != self.target.mode.name()) {
                // Only a verified session may narrow its own scope. The
                // original mode, including auto, is the sole possible return.
                // Approving a card required a verified init. Its status may
                // trail the next send, which reset the per-turn init flag.
                if frame["subtype"] != "status" || (!self.initialized && !self.approved_return(&frame)) {
                    return Err(MODE);
                }
                let next = if frame["permissionMode"] == "plan" {
                    self.before_plan = self.target.mode;
                    Mode::Plan
                } else if self.approved_return(&frame) {
                    self.before_plan
                } else {
                    return Err(MODE);
                };
                return Ok(vec![self.change_mode(next)]);
            }
            return Ok(vec![]);
        }
        if kind == "control_response" {
            self.queue.response(&frame);
            return Ok(vec![]);
        }
        if kind == "control_cancel_request" {
            return Ok(self.controls.cancel(&frame).unwrap_or_default());
        }
        if kind == "control_request" {
            if self.turn.is_none() || !self.initialized || self.interrupted.is_some() {
                return self.refuse_one(&frame).await;
            }
            return match self.controls.offer(&frame, self.version == VERIFIED_VERSION) {
                Ok(request) => Ok(request.into_iter().collect()),
                Err(_) => self.refuse_one(&frame).await,
            };
        }
        if !matches!(kind, "stream_event" | "assistant" | "user" | "result") {
            return Ok(vec![]);
        }
        // A result may finish an input before init. Require the parent
        // session explicitly in that case. The checks above already reject
        // other sessions and discard child results. This is not an init.
        let early_result = kind == "result" && !frame["session_id"].is_null();
        if self.turn.is_none() || (!self.initialized && !early_result) {
            return Ok(vec![]);
        }
        if kind == "assistant" && (frame["isApiErrorMessage"] == true || !frame["error"].is_null()) {
            return Ok(error_row(&frame, &mut self.last_error, self.agent).into_iter().collect());
        }
        self.controls.observe(&frame)?;
        let mut out = self.turn.as_mut().unwrap().stream.ingest(&frame).unwrap_or_default();
        if kind == "result" {
            let status = match frame["subtype"].as_str() {
                Some("success") if frame["is_error"] != true => "completed",
                Some("error_during_execution") if self.interrupted.is_some() => "interrupted",
                Some(s) if s.starts_with("error_") || s == "success" => "failed",
                _ => "failed",
            };
            if status == "failed" {
                out.extend(error_row(&frame, &mut self.last_error, self.agent))
            }
            self.last_error = None;
            out.extend(self.controls.expire());
            self.controls = Controls::default();

            // A background task can answer before the queued user message.
            // Even a CLI that lists consumed inputs omits the field entirely
            // on a task-only reply. Older CLIs never send these lists.
            self.input_lists_seen |= frame["user_message_uuids"].is_array();
            let turn = self.turn.as_mut().unwrap();
            if self.interrupted.is_none()
                && self.input_lists_seen
                && turn.initial_input.is_some_and(|input| !consumed_inputs(&frame).any(|id| id == input))
            {
                for id in consumed_inputs(&frame) {
                    self.queue.previous.remove(&id);
                    turn.additions.remove(&id);
                }
                turn.stream.continue_turn();
                self.initialized = false;
                return Ok(out);
            }

            // In 2.1.355 a tool result and an addition can share this turn.
            // begun_message_ids describes model responses, and the singular
            // user_message_uuid identifies only the first input. Require every
            // local addition in the result's list of consumed user messages.
            let additions = self.turn.take().unwrap().additions;
            let wait = self.queue.finish(additions, self.interrupted.as_deref(), &frame);
            self.follow_up_until = wait.then(|| Instant::now() + FOLLOW_UP_WAIT);
            self.interrupted = None;
            self.deadline = None;
            out.push(Notice::TurnCompleted { status: status.into() });
        }
        Ok(out)
    }

    // The view needs the same id for the timer, stop action and final rows.
    // A single read may open an unsolicited turn or consume its final result.
    pub(super) async fn next_for_view(&mut self) -> Result<(Option<String>, Vec<Notice>), &'static str> {
        let incoming = self.wait_input().await;
        self.finish_for_view(incoming).await
    }

    pub(super) async fn finish_for_view(
        &mut self,
        incoming: Incoming,
    ) -> Result<(Option<String>, Vec<Notice>), &'static str> {
        let previous = self.active_turn_id().map(str::to_owned);
        let out = self.receive_input(incoming).await?;
        Ok((previous.or_else(|| self.active_turn_id().map(str::to_owned)), out))
    }

    pub(super) async fn next(&mut self) -> Result<Vec<Notice>, &'static str> {
        let incoming = self.wait_input().await;
        self.receive_input(incoming).await
    }

    // A queued result, cancellation or ordinary output precedes a click.
    // Bound the burst so continuous output cannot starve a stop command.
    pub(super) async fn wait_work<T>(
        &mut self,
        inbox: &mut mpsc::Receiver<T>,
        halt: &mut tokio::sync::watch::Receiver<bool>,
    ) -> Work<T> {
        if *halt.borrow() {
            return Work::Stop;
        }
        if inbox.is_empty() {
            self.prioritized = 0;
        }
        tokio::select! {
            biased;
            _ = halt.changed() => Work::Stop,
            input = self.wait_input(), if self.prioritized < BUFFERED_FRAMES => {
                self.prioritized += 1;
                Work::Input(input)
            }
            command = inbox.recv() => {
                self.prioritized = 0;
                command.map_or(Work::Stop, Work::Command)
            }
        }
    }

    /// No state transition or pipe write here. A cancelled recv leaves its
    /// item in the channel and an idle deadline keeps its original time.
    pub(super) async fn wait_input(&mut self) -> Incoming {
        let incoming = async { self.frames.recv().await.map(|(frame, _)| frame).unwrap_or(Err(LOST)) };
        if let Some(until) = self.follow_up_until {
            timeout_at(until, incoming).await.map_or(Incoming::FollowUpElapsed, Incoming::Frame)
        } else if let Some(deadline) = self.deadline {
            timeout_at(deadline, incoming).await.map_or(Incoming::Deadline, Incoming::Frame)
        } else {
            Incoming::Frame(incoming.await)
        }
    }

    async fn receive_input(&mut self, incoming: Incoming) -> Result<Vec<Notice>, &'static str> {
        let frame = match incoming {
            Incoming::Frame(frame) => frame,
            Incoming::FollowUpElapsed => {
                // An idle gap, not a running turn's silence deadline.
                // A later init still starts a fresh, verified follow-up.
                self.follow_up_until = None;
                return Ok(vec![]);
            }
            Incoming::Deadline if self.interrupted.is_some() => Err("trial_cancel_unconfirmed"),
            Incoming::Deadline => {
                self.silent = true;
                self.deadline = None;
                return Ok(vec![Notice::NoResponse { silent: true }]);
            }
        };
        let mut res = match frame {
            Ok(frame) => self.receive(frame).await,
            Err(error) => Err(error),
        };
        if std::mem::take(&mut self.silent) {
            if let Ok(out) = &mut res {
                out.insert(0, Notice::NoResponse { silent: false })
            }
        }
        if self.turn.is_some() && self.interrupted.is_none() {
            // A person considering a question is not a silent or lost process.
            self.deadline = (!self.controls.waiting()).then(|| Instant::now() + super::SILENCE_WAIT);
        }
        if let Err(code) = &res {
            // A new event or request format is never a reason to kill a conversation.
            // INVALID originates only in the JSON framing reader.
            if matches!(*code, LOST | UNCONFIRMED_DELIVERY) {
                // A failed write may have left an incomplete line. No more
                // control frames may be appended to that pipe.
                let _ = self.stop().await;
            } else if matches!(
                *code,
                MODE | SESSION | CWD | super::claude_control::UNSAFE | INVALID | "trial_claude_output_limit"
            ) {
                self.abort().await;
            } else if *code == "trial_cancel_unconfirmed" {
                self.deadline = None;
            }
        }
        res
    }

    #[cfg(test)]
    pub(super) fn expire_for_test(&mut self) {
        self.deadline = Some(Instant::now())
    }

    pub(super) async fn answer(
        &mut self,
        card: Uuid,
        answer: &Answer,
        current: impl FnMut() -> bool,
    ) -> Result<Notice, &'static str> {
        self.answer_checked(card, answer, current).await
    }

    pub(super) async fn answer_checked(
        &mut self,
        card: Uuid,
        answer: &Answer,
        mut current: impl FnMut() -> bool,
    ) -> Result<Notice, &'static str> {
        let response = self.controls.response(card, answer)?;
        // Give an already buffered CLI cancellation priority over the button.
        if !self.frames.is_empty() {
            return Err("trial_claude_input_pending");
        }
        let writer = self.writer.as_mut().ok_or(LOST)?;
        // An incoming cancellation wins up to the first byte. From then
        // on, only an owner change can invalidate an in-flight decision.
        let check = |first: bool| (!first || self.frames.is_empty()) && current();
        if let Err(code) = write_line(writer, &response, CONTROL_WAIT, check).await {
            if matches!(code, LOST | UNCONFIRMED_DELIVERY) {
                // The ledger keeps an unconfirmed stop. It must not hide that this may have been delivered.
                let _ = self.stop().await;
            }
            return Err(code);
        }
        let notice = self.controls.sent(card, answer)?;
        if self.controls.leave_plan() && self.target.mode == Mode::Plan {
            // The status can follow the last result of the turn used to approve the plan.
            self.return_approved = true;
        }
        if !self.controls.waiting() {
            self.deadline = Some(Instant::now() + super::SILENCE_WAIT)
        }
        Ok(notice)
    }

    /// Drain after every received frame (including a late acknowledgement)
    /// and after close. These are the item IDs emitted by steer_checked.
    pub(super) fn take_cancelled(&mut self) -> BTreeSet<Uuid> {
        std::mem::take(&mut self.queue.cancelled)
    }

    pub(super) async fn interrupt(&mut self) -> Result<Vec<Notice>, &'static str> {
        self.interrupt_checked(|| true).await
    }

    pub(super) async fn interrupt_checked(
        &mut self,
        current: impl FnMut() -> bool,
    ) -> Result<Vec<Notice>, &'static str> {
        self.interrupt_wait(current, super::CANCEL_WAIT).await
    }

    pub(super) async fn interrupt_wait(
        &mut self,
        current: impl FnMut() -> bool,
        wait: Duration,
    ) -> Result<Vec<Notice>, &'static str> {
        if self.turn.is_none() || self.interrupted.is_some() {
            return Err("trial_claude_not_interruptible");
        }
        self.write_interrupt(current).await?;
        self.deadline = Some(Instant::now() + wait);
        Ok(self.controls.expire())
    }

    // Close may also cancel additions between the preceding result and
    // the follow-up init. There is no running turn to wait for in that gap.
    async fn write_interrupt(&mut self, current: impl FnMut() -> bool) -> Result<(), &'static str> {
        let id = Uuid::new_v4().to_string();
        let frame = self.interrupt_frame(&id);
        let written = match self.writer.as_mut() {
            Some(writer) => write_checked(writer, &frame, current).await,
            None => Err(LOST),
        };
        if let Err(code) = written {
            // No authorized write began on a stale UI. All actual write
            // failures, including a timeout before byte one, retire the child.
            if code != "trial_claude_stale_request" {
                let _ = self.stop().await;
            }
            return Err(code);
        }
        // A rejected owner check must leave the actual owner's cards and
        // interrupt deadline untouched. No post-write check can undo this.
        self.queue.interrupt_written(&id, self.turn.as_ref());
        self.interrupted = Some(id);
        Ok(())
    }

    fn interrupt_frame(&self, id: &str) -> Value {
        let mut frame = json!({"type":"control_request","request_id":id,"request":{"subtype":"interrupt"}});
        if self.queue.supported {
            frame["request"]["cancel_queued"] = Value::Bool(true);
        }
        frame
    }

    async fn abort(&mut self) {
        // A failed identity check allows only a short best effort before
        // destruction. Never abandon the stop or reuse this pipe.
        if self.turn.is_some() && self.interrupted.is_none() {
            let frame = self.interrupt_frame(&Uuid::new_v4().to_string());
            if let Some(writer) = self.writer.as_mut() {
                let _ = write_line(writer, &frame, Duration::from_millis(100), |_| true).await;
            }
        }
        let _ = self.stop().await;
    }

    async fn stop(&mut self) -> Result<(), &'static str> {
        self.writer.take();
        self.reader.abort();
        self.turn = None;
        self.follow_up_until = None;
        self.controls = Controls::default();
        self.deadline = None;
        if let Some(lease) = self.lease.take() {
            lease.stop_async().await?;
        }
        Ok(())
    }

    pub(super) async fn close(&mut self) -> Result<(), &'static str> {
        let mut cancelled = BTreeSet::new();
        let stopped = self.close_for_view(|_, _, ids| cancelled.extend(ids)).await;
        self.queue.cancelled.append(&mut cancelled);
        stopped
    }

    /// Keep the view's ordinary order through shutdown. The owner applies the
    /// cancelled item IDs before committing TurnCompleted to the transcript.
    pub(super) async fn close_for_view(
        &mut self,
        mut publish: impl FnMut(Option<String>, Vec<Notice>, BTreeSet<Uuid>),
    ) -> Result<(), &'static str> {
        if self.turn.is_some() {
            if self.interrupted.is_none() {
                if let Ok(rows) = self.interrupt().await {
                    if !rows.is_empty() {
                        publish(self.active_turn_id().map(str::to_owned), rows, self.take_cancelled());
                    }
                }
            }
            // An explicit retry after the deadline should proceed directly to stop.
            let until = self.deadline.unwrap_or_else(Instant::now);
            while self.turn.is_some() && Instant::now() < until {
                let Ok(input) = timeout_at(until, self.wait_input()).await else { break };
                let Ok((turn, rows)) = self.finish_for_view(input).await else { break };
                let ids = self.take_cancelled();
                if !rows.is_empty() || !ids.is_empty() {
                    publish(turn, rows, ids);
                }
            }
        } else if self.queue.supported && !self.queue.previous.is_empty() {
            let _ = self.write_interrupt(|| true).await;
        }
        self.writer.take();
        if self.queue.supported {
            // A matching response can follow the result. Do not start more
            // work on close. Legacy children go straight to the usual stop.
            let _ = timeout(Duration::from_secs(5), async {
                while let Some((Ok(frame), _permit)) = self.frames.recv().await {
                    if frame["session_id"].is_null() || frame["session_id"] == self.target.session.to_string() {
                        self.queue.response(&frame);
                    }
                }
            })
            .await;
        }
        let ids = self.take_cancelled();
        if !ids.is_empty() {
            publish(None, Vec::new(), ids);
        }
        self.stop().await
    }
}

// Windows ChildStdin can hand off the complete line, then wait for the
// background write. A peer notification can arrive before that wait ends.
#[cfg(test)]
mod flush_tests {
    use super::{write_checked, Writer, LOST};
    use serde_json::{json, Value};
    use std::{
        io,
        pin::Pin,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
        task::{Context, Poll},
    };
    use tokio::{io::AsyncWrite, sync::mpsc};

    struct DeferredFlush {
        line: Vec<u8>,
        written: bool,
        polls: Arc<AtomicUsize>,
        pending: Option<(mpsc::UnboundedSender<Value>, Value)>,
        broken: bool,
    }

    impl AsyncWrite for DeferredFlush {
        fn poll_write(mut self: Pin<&mut Self>, _: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
            assert!(!self.written, "do not retry a sent line");
            assert_eq!(bytes, self.line.as_slice());
            self.written = true;
            Poll::Ready(Ok(bytes.len()))
        }
        fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
            assert!(self.written);
            self.polls.fetch_add(1, Ordering::SeqCst);
            if let Some((tx, notice)) = self.pending.take() {
                tx.send(notice).unwrap();
                cx.waker().wake_by_ref();
                return Poll::Pending;
            }
            if self.broken {
                return Poll::Ready(Err(io::ErrorKind::BrokenPipe.into()));
            }
            Poll::Ready(Ok(()))
        }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> {
            panic!("the writer must remain open")
        }
    }

    async fn check(frame: Value, notice: Value, broken: bool) {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let polls = Arc::new(AtomicUsize::new(0));
        let mut writer: Writer = Box::new(DeferredFlush {
            line: format!("{frame}\n").into_bytes(),
            written: false,
            polls: polls.clone(),
            pending: Some((tx, notice.clone())),
            broken,
        });
        // As in answer(), any queued input makes the old guard false. No
        // bytes may be written if it was already false at the first poll.
        assert_eq!(write_checked(&mut writer, &frame, || false).await, Err("trial_claude_stale_request"));
        let result = write_checked(&mut writer, &frame, || rx.is_empty()).await;
        assert_eq!(rx.try_recv().unwrap(), notice);
        assert_eq!(result, if broken { Err(LOST) } else { Ok(()) });
        assert_eq!(polls.load(Ordering::SeqCst), 2);
    }

    struct TimeoutWriter(bool);
    impl AsyncWrite for TimeoutWriter {
        fn poll_write(self: Pin<&mut Self>, _: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
            if self.0 { Poll::Ready(Ok(bytes.len())) } else { Poll::Pending }
        }
        fn poll_flush(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> { Poll::Pending }
        fn poll_shutdown(self: Pin<&mut Self>, _: &mut Context<'_>) -> Poll<io::Result<()>> { Poll::Ready(Ok(())) }
    }

    #[tokio::test]
    async fn a_timeout_before_the_first_byte_is_distinct_from_an_unconfirmed_flush() {
        for (written, code) in [(false, "trial_claude_write_timeout"), (true, "trial_claude_delivery_unconfirmed")] {
            let mut writer: Writer = Box::new(TimeoutWriter(written));
            let wait = std::time::Duration::from_millis(10);
            assert_eq!(super::write_line(&mut writer, &json!({"type":"user"}), wait, |_| true).await, Err(code));
        }
    }

    #[tokio::test]
    async fn permission_denial_survives_a_notice_during_flush() {
        check(
            json!({"type":"control_response","response":{"request_id":"p","subtype":"success",
            "response":{"behavior":"deny","message":"Declined by the user."}}}),
            json!({"type":"control_cancel_request","request_id":"p"}),
            false,
        )
        .await;
    }
    #[tokio::test]
    async fn question_answer_survives_a_notice_during_flush() {
        check(
            json!({"type":"control_response","response":{"request_id":"q","subtype":"success",
            "response":{"behavior":"allow","updatedInput":{"answers":{"Colour?":"Green"}}}}}),
            json!({"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q"}]}}),
            false,
        )
        .await;
    }
    #[tokio::test]
    async fn interrupt_survives_its_ack_during_flush() {
        check(
            json!({"type":"control_request","request_id":"i","request":{"subtype":"interrupt"}}),
            json!({"type":"control_response","response":{"request_id":"i","subtype":"success"}}),
            false,
        )
        .await;
    }
    #[tokio::test]
    async fn mode_change_survives_its_status_during_flush() {
        check(json!({"type":"control_request","request_id":"m","request":{"subtype":"set_permission_mode","mode":"default"}}),
            json!({"type":"system","subtype":"status","permissionMode":"default"}),false).await;
    }
    #[tokio::test]
    async fn a_real_flush_error_still_loses_the_pipe() {
        check(
            json!({"type":"user","message":{"role":"user","content":"hello"}}),
            json!({"type":"system","subtype":"status"}),
            true,
        )
        .await;
    }
}

#[cfg(test)]
mod pipe_tests {
    use super::super::claude_tests::{connect, emit, init, target};
    use super::{read_frame, Answer, Frame, Notice, Role, Target, Wire};
    use serde_json::{json, Value};
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader, DuplexStream},
        sync::mpsc,
        time::{timeout, Duration},
    };
    use uuid::Uuid;

    async fn sent(t: &Target) -> (Wire, BufReader<DuplexStream>, Uuid) {
        let (connected, mut kid) = connect(t, json!("default"), "2.1.354").await;
        let mut w = connected.unwrap();
        w.send("first").await.unwrap();
        let user = read_frame(&mut kid).await.unwrap();
        let id = Uuid::parse_str(user["uuid"].as_str().unwrap()).unwrap();
        (w, kid, id)
    }

    async fn started(t: &Target) -> (Wire, BufReader<DuplexStream>, Uuid) {
        let (mut w, mut kid, id) = sent(t).await;
        emit(&mut kid, init(t)).await;
        w.next().await.unwrap();
        (w, kid, id)
    }

    #[tokio::test]
    async fn fifty_additions_and_a_decision_can_cross_already_buffered_output() {
        use super::Work;
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, _) = started(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        let (_halt_tx, mut halt) = tokio::sync::watch::channel(false);
        let (tx, mut inbox) = mpsc::channel(1);
        let mut refused = 0;
        for index in 0..50 {
            let text = format!("add {index}");
            emit(&mut kid, json!({"type":"assistant","session_id":t.session,
                "message":{"id":format!("m-{index}"),"role":"assistant",
                    "content":[{"type":"text","text":format!("reply {index}")}]}})).await;
            while w.frames.is_empty() { tokio::task::yield_now().await; }
            tx.send(text.clone()).await.unwrap();
            let action = loop {
                match w.wait_work(&mut inbox, &mut halt).await {
                    Work::Input(input) => { w.finish_for_view(input).await.unwrap(); }
                    Work::Command(command) => break command,
                    Work::Stop => panic!("unexpected stop"),
                }
            };
            match w.steer_checked(&turn, &action, || true).await {
                Ok(_) => assert_eq!(read_frame(&mut kid).await.unwrap()["message"]["content"], text),
                Err("trial_claude_input_pending") => {
                    refused += 1;
                    w.next().await.unwrap();
                }
                Err(code) => panic!("{code}"),
            }
        }
        println!("output racing with additions: {refused}/50 refused");
        assert_eq!(refused, 0);
        let input = json!({"file_path":"sample.txt","content":"short"});
        w.receive(json!({"type":"assistant","session_id":t.session,"message":{"id":"last","role":"assistant",
            "content":[{"type":"tool_use","id":"write-1","name":"Write","input":input}]}})).await.unwrap();
        let offer = w.receive(json!({"type":"control_request","request_id":"only-once","request":{
            "subtype":"can_use_tool","tool_use_id":"write-1","tool_name":"Write","input":input}})).await.unwrap();
        let [Notice::Approval { request }] = &offer[..] else { panic!("expected a Write card") };
        emit(&mut kid, json!({"type":"system","subtype":"status","session_id":t.session})).await;
        while w.frames.is_empty() { tokio::task::yield_now().await; }
        tx.send("answer".into()).await.unwrap();
        let Work::Input(input) = w.wait_work(&mut inbox, &mut halt).await else { panic!("skipped buffered status") };
        w.finish_for_view(input).await.unwrap();
        assert!(matches!(w.wait_work(&mut inbox, &mut halt).await, Work::Command(_)));
        w.answer_checked(request.request_id, &Answer::Accept, || true).await.unwrap();
        assert_eq!(read_frame(&mut kid).await.unwrap()["response"]["request_id"], "only-once");
    }

    #[test]
    fn a_background_result_preserves_unread_additions_without_restarting_the_idle_wait() {
        let (one, two, later) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let mut queue = super::Queue { supported: true, ..Default::default() };
        assert!(queue.finish([one, two].into(), None, &json!({"user_message_uuids":[Uuid::new_v4()]})));
        assert!(!queue.finish(Default::default(), None, &json!({"result":"task"})));
        assert_eq!(queue.previous, [one, two].into());
        assert!(queue.finish([later].into(), None, &json!({"user_message_uuids":[one]})));
        assert_eq!(queue.previous, [two, later].into());
        queue.interrupt_written("cut", None);
        queue.response(&json!({"type":"control_response","response":{"subtype":"success",
            "request_id":"cut","response":{"cancelled":[one,two,later]}}}));
        assert_eq!(queue.cancelled, [two, later].into());
    }

    #[tokio::test]
    async fn a_status_after_the_first_part_of_an_answer_does_not_break_the_pipe() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, _kid, _) = started(&t).await;
        let input = json!({"file_path":"sample.txt","content":"x".repeat(96 * 1024)});
        w.receive(json!({"type":"assistant","session_id":t.session,"message":{"id":"m","role":"assistant",
            "content":[{"type":"tool_use","id":"write-1","name":"Write","input":input}]}}))
            .await
            .unwrap();
        let request = json!({"type":"control_request","request_id":"only-once","request":{
            "subtype":"can_use_tool","tool_use_id":"write-1","tool_name":"Write","input":input}});
        let offer = w.receive(request).await.unwrap();
        let [Notice::Approval { request }] = &offer[..] else { panic!("one Write card expected") };
        let card = request.request_id;
        // A real response, larger than a pipe. The guard must still reject
        // an owner change. An unrelated frame alone must leave the line intact.
        let answer = w.controls.response(card, &Answer::Accept).unwrap();
        const PIPE: usize = 64 * 1024;
        assert!(serde_json::to_vec(&answer).unwrap().len() > PIPE);
        let (tx, rx) = mpsc::channel::<(Frame, super::OwnedSemaphorePermit)>(1);
        w.frames = rx;
        let (writer, mut peer) = tokio::io::duplex(PIPE);
        w.writer = Some(Box::new(writer));
        let reader = async {
            let mut bytes = vec![0; PIPE];
            peer.read_exact(&mut bytes).await.unwrap();
            // The writer is blocked at a full pipe. Queue the incoming frame
            // synchronously before yielding back to its next write poll.
            let permit = std::sync::Arc::new(super::Semaphore::new(1)).try_acquire_owned().unwrap();
            tx.try_send((Ok(json!({"type":"system","subtype":"status","status":"requesting"})), permit)).unwrap();
            BufReader::new(peer).read_until(b'\n', &mut bytes).await.unwrap();
            bytes
        };
        let (sent, bytes) =
            timeout(Duration::from_secs(5), async { tokio::join!(w.answer(card, &Answer::Accept, || true), reader) })
                .await
                .expect("the permission line did not finish");
        assert!(sent.is_ok(), "an unrelated frame broke a partially written answer: {:?}", sent.err());
        assert_eq!(bytes.last(), Some(&b'\n'));
        let received: Value = serde_json::from_slice(&bytes).unwrap();
        assert!(received == answer, "the complete matching answer must arrive once");
        assert!(w.next().await.unwrap().is_empty());
        assert!(w.answer(card, &Answer::Accept, || true).await.is_err());
    }

    #[tokio::test]
    async fn an_interrupt_that_cannot_write_its_first_byte_stops_the_child() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, _kid, _) = started(&t).await;
        // A broken pipe already takes the LOST branch. Leave a healthy pipe
        // completely full to reach the no-byte timeout instead (CONTROL_WAIT).
        let (mut writer, _blocked_reader) = tokio::io::duplex(1);
        writer.write_all(b"x").await.unwrap();
        w.writer = Some(Box::new(writer));
        let failure = w.interrupt().await.err();
        assert_eq!(failure, Some("trial_claude_write_timeout"));
        assert!(
            w.active_turn_id().is_none() && w.writer.is_none(),
            "zero-byte interrupt timeout left the same turn active with a live writer"
        );
    }

    #[tokio::test]
    async fn an_unrelated_background_result_does_not_finish_our_outstanding_input() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, first) = sent(&t).await;
        let original = w.active_turn_id().unwrap().to_owned();
        emit(
            &mut kid,
            json!({"type":"system","session_id":t.session,
            "subtype":"task_notification","status":"completed"}),
        )
        .await;
        w.next().await.unwrap();
        emit(&mut kid, init(&t)).await;
        w.next().await.unwrap();
        emit(
            &mut kid,
            json!({"type":"result","session_id":t.session,"subtype":"success",
            "result":"background","user_message_uuids":[Uuid::new_v4()]}),
        )
        .await;
        let (turn, events) = w.next_for_view().await.unwrap();
        let finished = events.iter().any(|n| matches!(n, Notice::TurnCompleted { .. }));
        assert!(
            w.active_turn_id().is_some() && !(turn.as_deref() == Some(original.as_str()) && finished),
            "the first result did not consume the user's input, but the turn was marked done"
        );
        assert!(w.send("would collide").await.is_err());
        emit(&mut kid, init(&t)).await;
        w.next().await.unwrap();
        emit(
            &mut kid,
            json!({"type":"result","session_id":t.session,"subtype":"success",
            "result":"answer","user_message_uuids":[first]}),
        )
        .await;
        let rows = w.next().await.unwrap();
        assert!(matches!(rows.last(), Some(Notice::TurnCompleted { status }) if status == "completed"));
        assert!(w.active_turn_id().is_none());
    }

    // Each individual text block fits the port's display limit. Only the
    // simultaneous writes in opposite directions should create pressure.
    const CHUNK: usize = 64 * 1024;
    const BLOCKS: usize = 32;

    fn block(t: &Target, index: usize) -> Value {
        json!({"type":"assistant","session_id":t.session,"message":{
            "role":"assistant","id":format!("message-{index}"),
            "content":[{"type":"text","text":format!("{index:02}{}", "x".repeat(CHUNK-2))}]}})
    }

    fn check_block(rows: &[Notice], index: usize) -> usize {
        let mut texts = rows.iter().filter_map(|row| match row {
            Notice::MessageCompleted { role: Role::Assistant, text, .. } => Some(text),
            _ => None,
        });
        let text = texts.next().expect("the complete assistant block is missing");
        assert!(texts.next().is_none() && text.len() == CHUNK && text.starts_with(&format!("{index:02}")));
        text.len()
    }

    #[tokio::test]
    async fn two_mib_coming_in_and_a_two_hundred_kib_addition_can_cross_on_bounded_pipes() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, first) = started(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        let (first_rows, ()) = tokio::join!(w.next(), emit(&mut kid, block(&t, 0)));
        let mut received = check_block(&first_rows.unwrap(), 0);
        let extra = "y".repeat(200 * 1024);
        let mut written = 1;
        let crossing = timeout(Duration::from_secs(8), async {
            let peer = async {
                // Do not start the burst until a real prefix of the addition
                // is in the pipe. Keep that prefix in the same BufReader.
                assert!(!kid.fill_buf().await.unwrap().is_empty());
                for i in 1..BLOCKS {
                    emit(&mut kid, block(&t, i)).await;
                    written += 1;
                }
                read_frame(&mut kid).await.unwrap()
            };
            tokio::join!(w.steer_checked(&turn, &extra, || true), peer)
        })
        .await;
        let (sent, input) = crossing.unwrap_or_else(|_| {
            panic!("bidirectional stall after {written}/{BLOCKS} blocks while writing the 200 KiB addition")
        });
        sent.unwrap();
        assert!(input["type"] == "user" && input["message"]["content"] == extra.as_str());
        let id = Uuid::parse_str(input["uuid"].as_str().unwrap()).unwrap();
        assert_ne!(first, id);
        timeout(Duration::from_secs(8), async {
            for i in 1..BLOCKS {
                received += check_block(&w.next().await.unwrap(), i);
            }
            emit(
                &mut kid,
                json!({"type":"result","subtype":"success",
                "session_id":t.session,"user_message_uuids":[first,id]}),
            )
            .await;
            assert!(matches!(w.next().await.unwrap().last(), Some(Notice::TurnCompleted { .. })));
        })
        .await
        .expect("the incoming text never drained");
        assert_eq!(received, 2 * 1024 * 1024);
    }
}

#[cfg(test)]
mod missing_session_tests {
    use super::*;

    #[test]
    fn only_the_requested_missing_parent_session_can_allow_an_empty_restart() {
        let id = Uuid::new_v4();
        let text = format!("No conversation found with session ID: {id}");
        let base = json!({"type":"result","session_id":id,"subtype":"error_during_execution",
            "is_error":true,"errors":[text]});
        assert!(confirms_absence(&base, id));
        for (field, value) in [
            ("session_id", json!(Uuid::new_v4())),
            ("session_id", Value::Null),
            ("parent_tool_use_id", json!("nested")),
            ("errors", json!(["No conversation found"])),
            ("errors", json!([format!("No conversation found with session ID: {}", Uuid::new_v4())])),
            ("result", json!("Not logged in")),
            ("is_error", json!(false)),
            ("subtype", json!("success")),
        ] {
            let mut frame = base.clone();
            frame[field] = value;
            assert!(!confirms_absence(&frame, id), "{field}");
        }
    }
}
