use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::future::poll_fn;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

use super::acp_port;
use super::codex_port::ApprovalEnvelope;

pub(crate) const SHORT_CALL: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_REPLIES: usize = 64;
/// The most bytes of the child's own sentence of refusal that a `Failure::Rejected` keeps.
const MAX_MESSAGE_BYTES: usize = 512;

#[derive(Clone, Debug)]
pub(crate) enum Failure {
    /// The child refused the request. `message` is the child's own sentence (at most
    /// `MAX_MESSAGE_BYTES`, cut at a character); C3a step 5 reads it for ACP's own notices.
    Rejected {
        code: i64,
        login_required: bool,
        message: String,
    },
    NotSent(String),
    TimedOut,
    Unknown(String),
}

impl Failure {
    pub(crate) fn message(&self) -> String {
        self.message_for("Codex")
    }

    /// The sentence for the screen and the log, with the name of the agent that was spoken to.
    pub(crate) fn message_for(&self, name: &str) -> String {
        match self {
            Self::NotSent(reason) => reason.clone(),
            Self::TimedOut => format!("{name} RPC acknowledgement timed out; outcome unknown"),
            Self::Unknown(reason) => {
                format!("{reason}; outcome unknown. Use Close before reopening.")
            }
            Self::Rejected {
                login_required: true,
                ..
            } => "trial_login_required".into(),
            Self::Rejected { code: -32601, .. } => format!("{name} does not support this operation"),
            Self::Rejected { code, .. } => format!("{name} rejected the operation (RPC {code})"),
        }
    }
}

/// The child's sentence, kept to `MAX_MESSAGE_BYTES` and never cut inside a character.
fn bounded_message(sentence: &str) -> String {
    let mut end = sentence.len().min(MAX_MESSAGE_BYTES);
    while !sentence.is_char_boundary(end) {
        end -= 1;
    }
    sentence[..end].to_owned()
}

/// What a connection speaks. Codex's app-server leaves out the JSON-RPC mark and counts its requests
/// as `"<generation>:<n>"` strings; ACP (Gemini and Grok) marks every frame `"jsonrpc":"2.0"` and
/// counts its requests as numbers from 0 (a connection is one child's, so no generation is needed).
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Dialect {
    Codex,
    Acp(acp_port::Agent),
}

impl Dialect {
    /// The name the errors and the reasons of a lost connection give.
    pub(crate) fn name(self) -> &'static str {
        match self {
            Dialect::Codex => "Codex",
            Dialect::Acp(acp_port::Agent::Gemini) => "Gemini",
            Dialect::Acp(acp_port::Agent::Grok) => "Grok",
        }
    }

    /// A reason written for Codex (the shared frame reader's), with this dialect's own name.
    fn rename(self, reason: &str) -> String {
        match self {
            Dialect::Codex => reason.to_owned(),
            Dialect::Acp(_) => reason.replace("Codex", self.name()),
        }
    }
}

pub(crate) type Reply = Result<Value, Failure>;
type ApplyReply = Box<dyn FnOnce(Reply) -> Reply + Send>;
pub(crate) type WriteAttempt<'a> = dyn FnMut() -> Poll<std::io::Result<usize>> + 'a;

struct Pending {
    apply: ApplyReply,
    sender: oneshot::Sender<Reply>,
    isolated: bool,
    committed: bool,
    early: Option<Reply>,
}

#[derive(Default)]
struct Requests {
    next: u64,
    pending: HashMap<String, Pending>,
    failure: Option<String>,
}

pub(crate) trait Peer: Send + Sync {
    fn notification_in(&self, method: &str, params: &Value, _: ApprovalEnvelope) -> Result<(), String> {
        self.notification(method, params)
    }
    fn request_in(&self, method: &str, params: &Value, id: &Value, _: ApprovalEnvelope) -> Option<Value> {
        self.request(method, params, id)
    }
    fn notification(&self, method: &str, params: &Value) -> Result<(), String>;
    fn request(&self, method: &str, params: &Value, id: &Value) -> Option<Value>;
    fn lost(&self, reason: &str);
}

pub(crate) struct Rpc {
    generation: Uuid,
    dialect: Dialect,
    /// The limit of a short call, in tests only (tokio has no `test-util` here to move the clock).
    #[cfg(test)]
    short_call: Duration,
    requests: Mutex<Requests>,
    writer: AsyncMutex<Box<dyn AsyncWrite + Unpin + Send>>,
    peer: Arc<dyn Peer>,
}

struct Registration<'a> {
    rpc: &'a Rpc,
    id: &'a str,
    retain_after_commit: bool,
}

impl Drop for Registration<'_> {
    fn drop(&mut self) {
        let mut requests = self.rpc.requests.lock().unwrap();
        if !self.retain_after_commit || requests.pending.get(self.id).is_some_and(|row| !row.committed) {
            requests.pending.remove(self.id);
        }
    }
}

struct OutgoingFrame<'a> {
    rpc: &'a Rpc,
    started: bool,
    complete: bool,
}

impl Drop for OutgoingFrame<'_> {
    fn drop(&mut self) {
        if self.started && !self.complete {
            self.rpc.lose(&format!("A partial {} frame could not be completed", self.rpc.dialect.name()));
        }
    }
}

impl Rpc {
    pub(crate) fn spawn(
        generation: Uuid,
        dialect: Dialect,
        reader: impl AsyncRead + Unpin + Send + 'static,
        writer: impl AsyncWrite + Unpin + Send + 'static,
        peer: Arc<dyn Peer>,
    ) -> Arc<Self> {
        Self::spawn_with(generation, dialect, reader, writer, peer, SHORT_CALL)
    }

    /// As `spawn`, with a shorter limit for short calls: a test waits for the limit to pass.
    #[cfg(test)]
    pub(crate) fn spawn_for_test(
        generation: Uuid,
        dialect: Dialect,
        reader: impl AsyncRead + Unpin + Send + 'static,
        writer: impl AsyncWrite + Unpin + Send + 'static,
        peer: Arc<dyn Peer>,
        short_call: Duration,
    ) -> Arc<Self> {
        Self::spawn_with(generation, dialect, reader, writer, peer, short_call)
    }

    fn spawn_with(
        generation: Uuid,
        dialect: Dialect,
        reader: impl AsyncRead + Unpin + Send + 'static,
        writer: impl AsyncWrite + Unpin + Send + 'static,
        peer: Arc<dyn Peer>,
        #[cfg_attr(not(test), allow(unused_variables))] short_call: Duration,
    ) -> Arc<Self> {
        let rpc = Arc::new(Self {
            generation,
            dialect,
            #[cfg(test)]
            short_call,
            requests: Mutex::default(),
            writer: AsyncMutex::new(Box::new(writer)),
            peer,
        });
        let weak = Arc::downgrade(&rpc);
        tokio::spawn(async move {
            let mut reader = BufReader::new(reader);
            loop {
                let frame = read_frame(&mut reader).await;
                let Some(rpc) = weak.upgrade() else { return };
                if rpc.failure().is_some() {
                    return;
                }
                let received = match frame {
                    Ok(Some(frame)) => rpc.receive(frame).await,
                    Ok(None) => Err(format!("{} stdout reached EOF", dialect.name())),
                    Err(reason) => Err(dialect.rename(reason)),
                };
                if let Err(reason) = received {
                    rpc.lose(&reason);
                    return;
                }
            }
        });
        rpc
    }

    /// The limit of a short call: 30 seconds (`SHORT_CALL`), and in tests what `spawn_for_test` gave.
    fn short_call(&self) -> Duration {
        #[cfg(test)]
        {
            self.short_call
        }
        #[cfg(not(test))]
        {
            SHORT_CALL
        }
    }

    /// The first call of a child, which waits for the program to start too: on a busy PC agy has taken over a minute.
    pub(crate) async fn handshake(&self, method: &str, params: Value) -> Reply {
        self.request(method, params, Some(self.short_call() * 4), std::convert::identity).await
    }

    #[cfg(test)]
    pub(crate) fn pending_for_test(&self) -> usize {
        self.requests.lock().unwrap().pending.len()
    }

    #[cfg(test)]
    pub(crate) fn committed_for_test(&self) -> usize {
        self.requests.lock().unwrap().pending.values().filter(|row| row.committed).count()
    }

    /// Release the OS pipe, not just the async write half. A blocked writer
    /// shares the child's grace period. Its owner may still hold the pipe
    /// when the deadline expires, in which case the stop goes ahead.
    pub(super) fn close_failed_codex_input(&self, deadline: std::time::Instant) {
        if !matches!(self.dialect, Dialect::Codex) || self.failure().is_none() { return; }
        struct Closed;
        impl AsyncWrite for Closed {
            fn poll_write(self: Pin<&mut Self>, _: &mut std::task::Context<'_>, _: &[u8])
                -> Poll<std::io::Result<usize>>
            {
                Poll::Ready(Err(std::io::ErrorKind::BrokenPipe.into()))
            }
            fn poll_flush(self: Pin<&mut Self>, _: &mut std::task::Context<'_>) -> Poll<std::io::Result<()>> {
                Poll::Ready(Err(std::io::ErrorKind::BrokenPipe.into()))
            }
            fn poll_shutdown(self: Pin<&mut Self>, _: &mut std::task::Context<'_>) -> Poll<std::io::Result<()>> {
                Poll::Ready(Ok(()))
            }
        }
        loop {
            if let Ok(mut writer) = self.writer.try_lock() {
                *writer = Box::new(Closed);
                return;
            }
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            if left.is_zero() { return; }
            std::thread::sleep(left.min(Duration::from_millis(10)));
        }
    }

    pub(crate) fn failure(&self) -> Option<String> {
        self.requests.lock().unwrap().failure.clone()
    }

    pub(crate) fn lose(&self, reason: &str) {
        let mut requests = self.requests.lock().unwrap();
        if requests.failure.is_some() {
            return;
        }
        requests.failure = Some(reason.into());
        let pending = std::mem::take(&mut requests.pending);
        drop(requests);
        crate::diag::log(&format!("[agent_wire] {} connection lost: {}", self.dialect.name(), bounded_message(reason)));
        self.peer.lost(reason);
        for (_, request) in pending {
            let _ = request.sender.send(Err(Failure::Unknown(reason.into())));
        }
    }

    async fn receive(&self, frame: Value) -> Result<(), String> {
        let name = self.dialect.name();
        if let Some(method) = frame["method"].as_str() {
            let envelope = match self.dialect {
                Dialect::Codex => super::codex_port::approval_envelope(&frame),
                Dialect::Acp(_) => ApprovalEnvelope::Plain,
            };
            let params = &frame["params"];
            if let Some(id) = frame.get("id") {
                if let Some(response) = self.peer.request_in(method, params, id, envelope) {
                    self.write(&response)
                        .await
                        .map_err(|error| error.message_for(name))?;
                }
            } else {
                self.peer.notification_in(method, params, envelope)?;
            }
            return Ok(());
        }

        // Codex's reply IDs are strings, ACP's are the numbers counted by `request_checked`.
        let id: Cow<str> = match (self.dialect, &frame["id"]) {
            (Dialect::Codex, Value::String(id)) => Cow::Borrowed(id.as_str()),
            (Dialect::Acp(_), Value::Number(number)) => match number.as_u64() {
                Some(number) => Cow::Owned(number.to_string()),
                None => return Err(format!("unrecognized {name} reply ID")),
            },
            // An agent may write replies to calls of its own making (Grok 1.0.116 sends `skills-reload` ten seconds
            // into a session). mycmux's IDs are numbers, so nothing waits for one. A number it does wait for, sent back
            // as a string, is not one of those: its caller would wait for good.
            (Dialect::Acp(_), Value::String(id)) if !self.requests.lock().unwrap().pending.contains_key(id) => {
                crate::diag::log(&format!("[agent_wire] {name} sent a reply to no call of mycmux id={}", bounded_message(id)));
                return Ok(());
            }
            _ => return Err(format!("unexpected {name} reply ID type")),
        };
        let id: &str = &id;
        let result = match frame.get("error") {
            Some(error) => Err(Failure::Rejected {
                code: error["code"].as_i64().expect("validated error code"),
                login_required: login_required(&error["message"]),
                message: bounded_message(error["message"].as_str().unwrap_or_default()),
            }),
            None => Ok(frame["result"].clone()),
        };
        let pending = {
            let mut requests = self.requests.lock().unwrap();
            let Some(pending) = requests.pending.get_mut(id) else {
                let issued = match self.dialect {
                    Dialect::Codex => id.split_once(':').is_some_and(|(generation, sequence)| {
                        generation == self.generation.to_string()
                            && sequence
                                .parse::<u64>()
                                .is_ok_and(|n| n < requests.next && n.to_string() == sequence)
                    }),
                    Dialect::Acp(_) => id.parse::<u64>().is_ok_and(|n| n < requests.next),
                };
                return if issued {
                    Ok(())
                } else {
                    Err(format!("unrecognized {name} reply ID"))
                };
            };
            if !pending.committed {
                if pending.early.is_some() {
                    return Err(format!("duplicate {name} reply before frame commit"));
                }
                pending.early = Some(result);
                return Ok(());
            }
            requests.pending.remove(id).expect("listed pending reply")
        };
        self.deliver(pending, result);
        Ok(())
    }

    fn deliver(&self, pending: Pending, result: Reply) {
        let result = (pending.apply)(result);
        if let Err(Failure::Unknown(reason)) = &result {
            if !pending.isolated {
                self.lose(reason);
            }
        }
        let _ = pending.sender.send(result);
    }

    fn frame_committed(&self, id: &str) {
        let early = {
            let mut requests = self.requests.lock().unwrap();
            let Some(pending) = requests.pending.get_mut(id) else { return; };
            pending.committed = true;
            pending.early.take().map(|reply| {
                (requests.pending.remove(id).expect("listed early reply"), reply)
            })
        };
        if let Some((pending, reply)) = early {
            self.deliver(pending, reply);
        }
    }

    pub(crate) async fn write(&self, frame: &Value) -> Result<(), Failure> {
        self.write_checked(frame, |_, write| Ok(write())).await
    }

    /// Authorize every write, including retries and partial writes. Zero remaining lets
    /// the caller commit local state at flush, when the line can no longer be withdrawn.
    pub(crate) async fn write_checked(
        &self,
        frame: &Value,
        mut check: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
    ) -> Result<(), Failure> {
        let name = self.dialect.name();
        validate_frame(frame).map_err(|reason| Failure::NotSent(self.dialect.rename(reason)))?;
        // ACP marks every frame it sends (a frame that carries the mark already keeps it).
        let marked: Cow<Value> = match self.dialect {
            Dialect::Acp(_) if frame.get("jsonrpc").is_none() => {
                let mut marked = frame.clone();
                marked["jsonrpc"] = json!("2.0");
                Cow::Owned(marked)
            }
            _ => Cow::Borrowed(frame),
        };
        let mut bytes = serde_json::to_vec(&*marked).expect("serialize JSON value");
        if bytes.len() >= MAX_FRAME_BYTES {
            return Err(Failure::Rejected {
                code: -32602,
                login_required: false,
                message: "frame too large".into(),
            });
        }
        bytes.push(b'\n');
        let mut writer = tokio::time::timeout(self.short_call(), self.writer.lock()).await
            .map_err(|_| Failure::NotSent(format!("{name} did not accept the operation before it was sent")))?;
        let mut outgoing = OutgoingFrame { rpc: self, started: false, complete: false };
        let written = tokio::time::timeout(self.short_call(), async {
            let mut offset = 0;
            while offset < bytes.len() {
                let remaining = bytes.len() - offset;
                let length = poll_fn(|cx| {
                    if let Some(reason) = self.failure() {
                        return Poll::Ready(Err(Failure::Unknown(reason)));
                    }
                    let mut write = || Pin::new(&mut **writer).poll_write(cx, &bytes[offset..]);
                    match check(remaining, &mut write) {
                        Ok(Poll::Ready(Ok(n))) if n > 0 => Poll::Ready(Ok(n)),
                        Ok(Poll::Pending) => Poll::Pending,
                        Ok(Poll::Ready(_)) => Poll::Ready(Err(Failure::Unknown(format!("{name} stdin write failed")))),
                        Err(error) => Poll::Ready(Err(error)),
                    }
                }).await?;
                outgoing.started = true;
                offset += length;
            }
            poll_fn(|cx| {
                if let Some(reason) = self.failure() {
                    return Poll::Ready(Err(Failure::Unknown(reason)));
                }
                let mut flush = || Pin::new(&mut **writer).poll_flush(cx).map(|result| result.map(|()| 0));
                // The child can already have resolved the card or ended the turn. A stale
                // guard cannot retract a complete line. Still wait for the real flush, and
                // never mask an I/O error or a failure from the caller's commit callback.
                let mut polled = false;
                let checked = check(0, &mut || { polled = true; flush() });
                let result = match checked {
                    Err(Failure::NotSent(_)) if !polled => flush(),
                    Err(error) => return Poll::Ready(Err(error)),
                    Ok(result) => result,
                };
                match result {
                    Poll::Ready(Ok(0)) => Poll::Ready(Ok(())),
                    Poll::Pending => Poll::Pending,
                    Poll::Ready(_) => Poll::Ready(Err(Failure::Unknown(format!("{name} stdin flush failed")))),
                }
            }).await
        }).await;
        let reason = match written {
            Ok(Ok(())) => {
                outgoing.complete = true;
                return Ok(());
            }
            Ok(Err(Failure::Unknown(reason))) => reason,
            Ok(Err(error)) if !outgoing.started => return Err(error),
            Err(_) if !outgoing.started => return Err(Failure::NotSent(format!("{name} stdin did not accept the operation"))),
            _ => format!("A partial {name} frame could not be completed"),
        };
        self.lose(&reason);
        Err(Failure::Unknown(reason))
    }

    pub(crate) async fn request(
        &self,
        method: &str,
        params: Value,
        deadline: Option<Duration>,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        self.request_checked(method, params, deadline, false, |_, write| Ok(write()), apply).await
    }

    pub(crate) async fn scoped_request(
        &self,
        method: &str,
        params: Value,
        deadline: Duration,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        self.request_checked(method, params, Some(deadline), true, |_, write| Ok(write()), apply).await
    }

    pub(crate) async fn guarded_short(
        &self,
        method: &str,
        params: Value,
        guard: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
    ) -> Reply {
        self.request_checked(method, params, Some(self.short_call()), true, guard, std::convert::identity).await
    }

    /// Fills the table of replies awaited, so the next request is refused before it is registered (review SA2-14).
    #[cfg(test)]
    pub(crate) fn fill_pending_for_test(&self) {
        let mut requests = self.requests.lock().unwrap();
        while requests.pending.len() < MAX_PENDING_REPLIES {
            let id = format!("fixture-pending-{}", requests.pending.len());
            let (sender, _receiver) = oneshot::channel();
            requests.pending.insert(id, Pending { apply: Box::new(|reply| reply), sender, isolated: false, committed: false, early: None });
        }
    }

    pub(crate) async fn guarded_start(
        &self,
        method: &str,
        params: Value,
        guard: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        self.request_checked(method, params, Some(self.short_call()), true, guard, apply).await
    }

    /// A call that ends only with its reply (ACP's `session/prompt`: a turn ends when it ends, DESIGN-C3
    /// §3.3, C3D-005). It is isolated, has no limit, and keeps its row after its caller stops waiting
    /// (whatever its method), so the late reply still runs `apply`, and an unknown outcome of `apply`
    /// does not lose the connection. `direct::acp` sends the prompt of a turn with it.
    pub(crate) async fn guarded_unbounded(
        &self,
        method: &str,
        params: Value,
        guard: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        self.request_checked(method, params, None, true, guard, apply).await
    }

    async fn request_checked(
        &self,
        method: &str,
        params: Value,
        deadline: Option<Duration>,
        isolated: bool,
        guard: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        let name = self.dialect.name();
        let (sender, receiver) = oneshot::channel();
        let (key, wire_id) = {
            let mut requests = self.requests.lock().unwrap();
            if let Some(reason) = &requests.failure {
                return Err(Failure::Unknown(reason.clone()));
            }
            if requests.pending.len() >= MAX_PENDING_REPLIES {
                return Err(Failure::NotSent(format!("Too many outstanding {name} RPCs")));
            }
            let sequence = requests.next;
            // Codex's ID names its connection's generation; ACP's is the bare number.
            let (key, wire_id) = match self.dialect {
                Dialect::Codex => {
                    let id = format!("{}:{}", self.generation, sequence);
                    (id.clone(), Value::String(id))
                }
                Dialect::Acp(_) => (sequence.to_string(), json!(sequence)),
            };
            requests.next = sequence.checked_add(1)
                .ok_or_else(|| Failure::NotSent(format!("{name} RPC ID space exhausted")))?;
            requests.pending.insert(
                key.clone(),
                Pending {
                    apply: Box::new(apply),
                    sender,
                    isolated,
                    committed: false,
                    early: None,
                },
            );
            (key, wire_id)
        };
        let _registration = Registration {
            rpc: self,
            id: &key,
            // A call with no limit keeps its row whatever its method (its reply ends it); the others
            // keep it for their dialect's requests that change a conversation (`port.rs`).
            retain_after_commit: isolated && (deadline.is_none() || super::port::retained_after_timeout(self.dialect, method)),
        };
        if let Err(error) = self
            .write_checked(&json!({"id": wire_id, "method": method, "params": params}), guard)
            .await
        {
            let pending = self.requests.lock().unwrap().pending.remove(&key);
            return match pending {
                Some(pending) => (pending.apply)(Err(error)),
                None => Err(error),
            };
        }
        self.frame_committed(&key);
        let receive = async {
            receiver.await.unwrap_or_else(|_| Err(Failure::Unknown(format!("{name} reply was lost"))))
        };
        if let Some(deadline) = deadline {
            match tokio::time::timeout(deadline, receive).await {
                Ok(result) => result,
                Err(_) => {
                    if isolated {
                        // The owned operation keeps its reply slot, so a late
                        // receipt can still establish its outcome.
                        return Err(Failure::TimedOut);
                    }
                    let reason = format!("short {name} RPC timed out");
                    self.lose(&reason);
                    Err(Failure::Unknown(reason))
                }
            }
        } else {
            receive.await
        }
    }

    pub(crate) async fn short(&self, method: &str, params: Value) -> Reply {
        self.request(method, params, Some(self.short_call()), std::convert::identity)
            .await
    }
}

pub(crate) fn rpc_error(id: &Value, code: i64, message: &str) -> Value {
    json!({"id": id, "error": {"code": code, "message": message}})
}

pub(crate) fn login_required(value: &Value) -> bool {
    value.as_str().is_some_and(|message| {
        let message = message.to_ascii_lowercase();
        message.contains("not logged in")
            || message.contains("authentication required")
            || message.contains("login required")
            || message.contains("unauthorized")
    })
}

// ponytail: dsh_acp/codex_app_server frame reader and validator. Consolidate when
// the two experiments are retired in stage 5. App-server omits the JSON-RPC marker.
// The reasons name Codex; a connection of another dialect renames them (`Dialect::rename`).
pub(crate) async fn read_frame<R: AsyncBufRead + Unpin>(
    reader: &mut R,
) -> Result<Option<Value>, &'static str> {
    let mut bytes = Vec::new();
    loop {
        let available = reader
            .fill_buf()
            .await
            .map_err(|_| "Codex stdout read failed")?;
        if available.is_empty() {
            return if bytes.is_empty() {
                Ok(None)
            } else {
                Err("incomplete Codex frame")
            };
        }
        let newline = available.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(available.len(), |i| i + 1);
        if bytes.len() + take > MAX_FRAME_BYTES {
            return Err("Codex frame exceeds 16 MiB");
        }
        bytes.extend_from_slice(&available[..take]);
        reader.consume(take);
        if newline.is_some() {
            let value = serde_json::from_slice(&bytes)
                .map_err(|_| "invalid Codex JSON; stdout must contain only RPC frames")?;
            validate_frame(&value)?;
            return Ok(Some(value));
        }
    }
}

fn validate_frame(frame: &Value) -> Result<(), &'static str> {
    if !frame.is_object() || frame.get("jsonrpc").is_some_and(|value| value != "2.0") {
        return Err("invalid Codex RPC envelope");
    }
    if let Some(id) = frame.get("id") {
        if !(id
            .as_str()
            .is_some_and(|id| !id.is_empty() && id.len() <= 128)
            || id.as_i64().is_some())
        {
            return Err("invalid Codex RPC ID");
        }
    }
    if let Some(method) = frame.get("method") {
        if !method
            .as_str()
            .is_some_and(|name| !name.is_empty() && name.len() <= 128)
            || frame.get("result").is_some()
            || frame.get("error").is_some()
            || frame
                .get("params")
                .is_some_and(|value| !value.is_object() && !value.is_null())
        {
            return Err("invalid Codex request or notification");
        }
    } else if frame.get("id").is_none()
        || (frame.get("result").is_some() == frame.get("error").is_some())
    {
        return Err("invalid Codex reply");
    } else if let Some(error) = frame.get("error") {
        if error["code"].as_i64().is_none() || error["message"].as_str().is_none() {
            return Err("invalid Codex error reply");
        }
    }
    Ok(())
}

#[cfg(test)]
#[path = "rpc/flush_tests.rs"]
pub(crate) mod flush_tests;

#[cfg(test)]
mod tests {
    use super::super::acp_port::Agent;
    use super::*;
    use std::future::Future;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{duplex, AsyncWriteExt, DuplexStream, ReadHalf, WriteHalf};
    use tokio::task::JoinHandle;

    const GENERATION: &str = "00000000-0000-0000-0000-000000000042";
    const GEMINI: Dialect = Dialect::Acp(Agent::Gemini);
    const GROK: Dialect = Dialect::Acp(Agent::Grok);
    /// The limit of a short call where a test does not expect one to pass.
    const LONG: Duration = Duration::from_secs(30);
    /// The limit of a short call where a test waits for it to pass.
    const TINY: Duration = Duration::from_millis(50);
    const LATE: Duration = Duration::from_millis(200);

    #[derive(Default)]
    struct FakePeer {
        lost: Mutex<Vec<String>>,
    }

    impl Peer for FakePeer {
        fn notification(&self, _method: &str, _params: &Value) -> Result<(), String> {
            Ok(())
        }

        fn request(&self, _method: &str, _params: &Value, id: &Value) -> Option<Value> {
            Some(json!({"id": id, "result": {}}))
        }

        fn lost(&self, reason: &str) {
            self.lost.lock().unwrap().push(reason.into());
        }
    }

    /// The agent's side of the pipe.
    struct Child {
        reader: BufReader<ReadHalf<DuplexStream>>,
        writer: WriteHalf<DuplexStream>,
    }

    impl Child {
        /// The raw bytes of the next line, its newline included.
        async fn line(&mut self) -> Vec<u8> {
            let mut bytes = Vec::new();
            self.reader.read_until(b'\n', &mut bytes).await.unwrap();
            bytes
        }

        async fn frame(&mut self) -> Value {
            serde_json::from_slice(&self.line().await).unwrap()
        }

        async fn send(&mut self, frame: Value) {
            let mut bytes = serde_json::to_vec(&frame).unwrap();
            bytes.push(b'\n');
            self.send_raw(&bytes).await;
        }

        async fn send_raw(&mut self, bytes: &[u8]) {
            self.writer.write_all(bytes).await.unwrap();
        }
    }

    struct Fixture {
        rpc: Arc<Rpc>,
        child: Child,
        peer: Arc<FakePeer>,
    }

    fn fixture(dialect: Dialect) -> Fixture {
        fixture_with(dialect, LONG, 1 << 16)
    }

    /// A connection whose short calls end after 50 ms.
    fn quick(dialect: Dialect) -> Fixture {
        fixture_with(dialect, TINY, 1 << 16)
    }

    fn fixture_with(dialect: Dialect, short_call: Duration, size: usize) -> Fixture {
        let (near, far) = duplex(size);
        let (reader, writer) = tokio::io::split(near);
        let (child_reader, child_writer) = tokio::io::split(far);
        let peer = Arc::new(FakePeer::default());
        let rpc = Rpc::spawn_for_test(Uuid::parse_str(GENERATION).unwrap(), dialect, reader, writer, peer.clone(), short_call);
        Fixture { rpc, child: Child { reader: BufReader::new(child_reader), writer: child_writer }, peer }
    }

    async fn within<T>(future: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(5), future).await.expect("did not finish in 5 s")
    }

    async fn until(mut done: impl FnMut() -> bool) {
        within(async {
            while !done() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
    }

    /// The reply to a request frame the child read, in the form of the request's ID.
    fn reply_to(request: &Value, result: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": request["id"].clone(), "result": result})
    }

    fn short_call(rpc: &Arc<Rpc>, method: &'static str) -> JoinHandle<Reply> {
        let rpc = rpc.clone();
        tokio::spawn(async move { rpc.short(method, json!({})).await })
    }

    fn unbounded_with(rpc: &Arc<Rpc>, apply: impl FnOnce(Reply) -> Reply + Send + 'static) -> JoinHandle<Reply> {
        let rpc = rpc.clone();
        tokio::spawn(async move { rpc.guarded_unbounded("session/prompt", json!({}), |_, write| Ok(write()), apply).await })
    }

    fn start_with(rpc: &Arc<Rpc>, method: &'static str, apply: impl FnOnce(Reply) -> Reply + Send + 'static) -> JoinHandle<Reply> {
        let rpc = rpc.clone();
        tokio::spawn(async move { rpc.guarded_start(method, json!({}), |_, write| Ok(write()), apply).await })
    }

    fn counted(applied: &Arc<AtomicUsize>) -> impl FnOnce(Reply) -> Reply + Send + 'static {
        let applied = applied.clone();
        move |reply| {
            applied.fetch_add(1, Ordering::SeqCst);
            reply
        }
    }

    fn unknown_text(reply: Reply) -> String {
        match reply {
            Err(Failure::Unknown(reason)) => reason,
            other => panic!("expected an unknown outcome, got {other:?}"),
        }
    }

    // ---- the frame's form per dialect

    #[tokio::test]
    async fn flush_does_not_weaken_preflight_or_partial_write_checks() {
        let frame = json!({"id":42, "result":{"decision":"decline"}});
        let mut ready = fixture(Dialect::Codex);
        let refusal = ready.rpc.write_checked(&frame, |_, _| Err(Failure::NotSent("stale".into()))).await;
        assert!(matches!(refusal, Err(Failure::NotSent(_))));
        assert!(ready.rpc.failure().is_none());
        let next = json!({"method":"next"});
        ready.rpc.write(&next).await.unwrap();
        assert_eq!(within(ready.child.frame()).await, next);

        let partial = fixture_with(Dialect::Codex, LONG, 3);
        let full = serde_json::to_vec(&frame).unwrap().len() + 1;
        let result = partial.rpc.write_checked(&frame, |remaining, write| {
            assert!(remaining > 0);
            if remaining < full { return Err(Failure::NotSent("stale".into())); }
            Ok(write())
        }).await;
        assert!(matches!(result, Err(Failure::Unknown(_))));
        assert_eq!(partial.peer.lost.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn flush_failure_still_loses_the_connection_after_an_early_resolution() {
        let f = fixture(Dialect::Codex);
        let gate = flush_tests::hold_next_flush(&f.rpc).await;
        let resolved = std::cell::Cell::new(false);
        let frame = json!({"id":42, "result":{"decision":"accept"}});
        let write = f.rpc.write_checked(&frame, |_, attempt| {
            if resolved.get() { return Err(Failure::NotSent("already resolved".into())); }
            Ok(attempt())
        });
        let (result, ()) = tokio::join!(write, async {
            gate.waiting().await;
            resolved.set(true);
            gate.fail();
        });
        assert!(matches!(result, Err(Failure::Unknown(reason)) if reason.contains("stdin flush failed")));
        assert_eq!(f.peer.lost.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn c3a_s3_the_codex_dialect_writes_its_frames_as_the_same_bytes_as_before() {
        let Fixture { rpc, mut child, .. } = fixture(Dialect::Codex);
        let call = short_call(&rpc, "x");
        let expected = format!("{{\"id\":\"{GENERATION}:0\",\"method\":\"x\",\"params\":{{}}}}\n");
        assert_eq!(within(child.line()).await, expected.into_bytes());
        child.send(json!({"id": format!("{GENERATION}:0"), "result": {}})).await;
        within(call).await.unwrap().unwrap();

        rpc.write(&json!({"method": "initialized"})).await.unwrap();
        assert_eq!(within(child.line()).await, b"{\"method\":\"initialized\"}\n");
        rpc.write(&json!({"id": "7", "result": {"a": 1}})).await.unwrap();
        assert_eq!(within(child.line()).await, b"{\"id\":\"7\",\"result\":{\"a\":1}}\n");
        rpc.write(&rpc_error(&json!(3), -32601, "no")).await.unwrap();
        assert_eq!(within(child.line()).await, b"{\"error\":{\"code\":-32601,\"message\":\"no\"},\"id\":3}\n");
        // the answer to a request of the child (the peer's reply is written as it is)
        child.send(json!({"id": "1", "method": "item/x", "params": {}})).await;
        assert_eq!(within(child.line()).await, b"{\"id\":\"1\",\"result\":{}}\n");
    }

    #[tokio::test]
    async fn c3a_s3_an_acp_dialect_marks_every_frame_it_writes_and_changes_nothing_else() {
        for dialect in [GEMINI, GROK] {
            let Fixture { rpc, mut child, .. } = fixture(dialect);
            let call = short_call(&rpc, "x");
            assert_eq!(within(child.line()).await, b"{\"id\":0,\"jsonrpc\":\"2.0\",\"method\":\"x\",\"params\":{}}\n", "{dialect:?}");
            child.send(json!({"jsonrpc": "2.0", "id": 0, "result": {}})).await;
            within(call).await.unwrap().unwrap();

            let frames = [
                (json!({"method": "initialized"}), &b"{\"jsonrpc\":\"2.0\",\"method\":\"initialized\"}\n"[..]),
                (json!({"id": "7", "result": {"a": 1}}), &b"{\"id\":\"7\",\"jsonrpc\":\"2.0\",\"result\":{\"a\":1}}\n"[..]),
                (rpc_error(&json!(3), -32601, "no"), &b"{\"error\":{\"code\":-32601,\"message\":\"no\"},\"id\":3,\"jsonrpc\":\"2.0\"}\n"[..]),
                (json!({"jsonrpc": "2.0", "method": "n"}), &b"{\"jsonrpc\":\"2.0\",\"method\":\"n\"}\n"[..]),
            ];
            for (frame, bytes) in frames {
                rpc.write(&frame).await.unwrap();
                let line = within(child.line()).await;
                assert_eq!(line, bytes, "{dialect:?}");
                let mut parsed: Value = serde_json::from_slice(&line).unwrap();
                assert_eq!(parsed["jsonrpc"], "2.0");
                parsed.as_object_mut().unwrap().remove("jsonrpc");
                let mut kept = frame.clone();
                kept.as_object_mut().unwrap().remove("jsonrpc");
                assert_eq!(parsed, kept, "only the mark is added");
            }
            // another mark is not a frame of this protocol
            let refused = rpc.write(&json!({"jsonrpc": "1.0", "method": "n"})).await;
            match refused {
                Err(Failure::NotSent(reason)) => assert_eq!(reason, format!("invalid {} RPC envelope", dialect.name())),
                other => panic!("{other:?}"),
            }
        }
    }

    #[tokio::test]
    async fn c3a_s3_a_request_of_the_child_is_answered_with_its_id_in_its_own_type() {
        for dialect in [Dialect::Codex, GEMINI, GROK] {
            let Fixture { rpc: _rpc, mut child, .. } = fixture(dialect);
            let (text, number): (&[u8], &[u8]) = if dialect == Dialect::Codex {
                (&b"{\"id\":\"1\",\"result\":{}}\n"[..], &b"{\"id\":7,\"result\":{}}\n"[..])
            } else {
                (&b"{\"id\":\"1\",\"jsonrpc\":\"2.0\",\"result\":{}}\n"[..], &b"{\"id\":7,\"jsonrpc\":\"2.0\",\"result\":{}}\n"[..])
            };
            child.send(json!({"jsonrpc": "2.0", "id": "1", "method": "session/request_permission", "params": {}})).await;
            assert_eq!(within(child.line()).await, text, "{dialect:?}");
            child.send(json!({"jsonrpc": "2.0", "id": 7, "method": "session/request_permission", "params": {}})).await;
            assert_eq!(within(child.line()).await, number, "{dialect:?}");
        }
    }

    // ---- the request IDs per dialect

    #[tokio::test]
    async fn c3a_s3_an_acp_request_id_is_a_number_from_zero_and_a_numbered_reply_reaches_its_caller() {
        for dialect in [GEMINI, GROK] {
            let Fixture { rpc, mut child, .. } = fixture(dialect);
            let first = short_call(&rpc, "x");
            let a = within(child.frame()).await;
            let second = short_call(&rpc, "y");
            let b = within(child.frame()).await;
            assert!(a["id"].is_u64() && b["id"].is_u64(), "{a} {b}");
            assert_eq!((&a["id"], &b["id"]), (&json!(0), &json!(1)));
            child.send(reply_to(&b, json!({"n": 1}))).await;
            child.send(reply_to(&a, json!({"n": 0}))).await;
            assert_eq!(within(first).await.unwrap().unwrap(), json!({"n": 0}));
            assert_eq!(within(second).await.unwrap().unwrap(), json!({"n": 1}));
            assert!(rpc.failure().is_none());
        }
    }

    #[tokio::test]
    async fn c3a_s3_an_awaited_acp_number_sent_back_as_a_string_loses_the_connection_and_names_the_agent() {
        for (dialect, name) in [(GEMINI, "Gemini"), (GROK, "Grok")] {
            let Fixture { rpc, mut child, peer } = fixture(dialect);
            let call = short_call(&rpc, "x");
            within(child.frame()).await;
            child.send(json!({"jsonrpc": "2.0", "id": "0", "result": {}})).await;
            let reason = unknown_text(within(call).await.unwrap());
            assert_eq!(reason, format!("unexpected {name} reply ID type"));
            assert_eq!(rpc.failure().as_deref(), Some(reason.as_str()));
            assert_eq!(*peer.lost.lock().unwrap(), vec![reason]);
        }
    }

    #[tokio::test]
    async fn an_acp_reply_to_a_call_mycmux_never_made_leaves_the_connection_alone() {
        for dialect in [GEMINI, GROK] {
            let Fixture { rpc, mut child, peer } = fixture(dialect);
            let call = short_call(&rpc, "x");
            let a = within(child.frame()).await;
            child.send(json!({"jsonrpc": "2.0", "id": "skills-reload", "result": {"ok": true}})).await;
            child.send(json!({"jsonrpc": "2.0", "id": "1", "error": {"code": -32601, "message": "no"}})).await;
            child.send(reply_to(&a, json!({"n": 0}))).await;
            assert_eq!(within(call).await.unwrap().unwrap(), json!({"n": 0}));
            assert!(rpc.failure().is_none());
            assert!(peer.lost.lock().unwrap().is_empty());
        }
    }

    #[tokio::test]
    async fn c3a_s3_an_acp_reply_to_a_number_no_longer_awaited_is_ignored_and_one_never_issued_is_not() {
        let Fixture { rpc, mut child, peer } = fixture(GEMINI);
        let call = short_call(&rpc, "x");
        let a = within(child.frame()).await;
        child.send(reply_to(&a, json!({}))).await;
        within(call).await.unwrap().unwrap();
        // the same number again: it was issued, nobody waits for it now
        child.send(reply_to(&a, json!({"again": true}))).await;
        // a call after it shows that the line was read through
        let call = short_call(&rpc, "y");
        let b = within(child.frame()).await;
        assert_eq!(b["id"], json!(1));
        child.send(reply_to(&b, json!({}))).await;
        within(call).await.unwrap().unwrap();
        assert!(rpc.failure().is_none());
        assert!(peer.lost.lock().unwrap().is_empty());
        // a number that was never issued
        child.send(json!({"jsonrpc": "2.0", "id": 5, "result": {}})).await;
        until(|| rpc.failure().is_some()).await;
        assert_eq!(rpc.failure().as_deref(), Some("unrecognized Gemini reply ID"));

        // and one that is not a counting number
        let Fixture { rpc, mut child, .. } = fixture(GROK);
        child.send(json!({"jsonrpc": "2.0", "id": -1, "result": {}})).await;
        until(|| rpc.failure().is_some()).await;
        assert_eq!(rpc.failure().as_deref(), Some("unrecognized Grok reply ID"));
    }

    #[tokio::test]
    async fn c3a_s3_codex_ids_stay_strings_with_its_generation_and_its_sentences() {
        let Fixture { rpc, mut child, .. } = fixture(Dialect::Codex);
        let call = short_call(&rpc, "x");
        let a = within(child.frame()).await;
        assert_eq!(a["id"], format!("{GENERATION}:0"));
        child.send(reply_to(&a, json!({}))).await;
        within(call).await.unwrap().unwrap();
        child.send(reply_to(&a, json!({}))).await;
        let call = short_call(&rpc, "y");
        let b = within(child.frame()).await;
        assert_eq!(b["id"], format!("{GENERATION}:1"));
        child.send(reply_to(&b, json!({}))).await;
        within(call).await.unwrap().unwrap();
        assert!(rpc.failure().is_none());

        let Fixture { rpc, mut child, .. } = fixture(Dialect::Codex);
        child.send(json!({"id": 0, "result": {}})).await;
        until(|| rpc.failure().is_some()).await;
        assert_eq!(rpc.failure().as_deref(), Some("unexpected Codex reply ID type"));

        let Fixture { rpc, mut child, .. } = fixture(Dialect::Codex);
        child.send(json!({"id": "other:0", "result": {}})).await;
        until(|| rpc.failure().is_some()).await;
        assert_eq!(rpc.failure().as_deref(), Some("unrecognized Codex reply ID"));
    }

    #[tokio::test]
    async fn c3a_s3_the_reasons_of_a_lost_connection_use_the_name_of_the_dialect() {
        for dialect in [Dialect::Codex, GEMINI, GROK] {
            let name = dialect.name();
            let Fixture { rpc, mut child, .. } = fixture(dialect);
            child.send_raw(b"not json\n").await;
            until(|| rpc.failure().is_some()).await;
            assert_eq!(rpc.failure().unwrap(), format!("invalid {name} JSON; stdout must contain only RPC frames"));

            let Fixture { rpc, child, .. } = fixture(dialect);
            drop(child);
            until(|| rpc.failure().is_some()).await;
            assert_eq!(rpc.failure().unwrap(), format!("{name} stdout reached EOF"));

            // a frame the child leaves half written
            let Fixture { rpc, child: _child, .. } = fixture_with(dialect, TINY, 8);
            let reason = unknown_text(within(rpc.write(&json!({"method": "initialized", "params": {}}))).await.map(|()| Value::Null));
            assert_eq!(reason, format!("A partial {name} frame could not be completed"));
            assert_eq!(rpc.failure().unwrap(), reason);
        }
    }

    // ---- the call that does not end by a time

    #[tokio::test]
    async fn c3a_s3_an_unbounded_call_takes_a_reply_after_the_short_limit_and_a_short_call_does_not() {
        let Fixture { rpc, mut child, .. } = quick(GEMINI);
        let call = unbounded_with(&rpc, std::convert::identity);
        let frame = within(child.frame()).await;
        tokio::time::sleep(LATE).await;
        assert!(!call.is_finished(), "the call has no limit of its own");
        child.send(reply_to(&frame, json!({"stopReason": "end_turn"}))).await;
        assert_eq!(within(call).await.unwrap().unwrap()["stopReason"], "end_turn");

        let call = {
            let rpc = rpc.clone();
            tokio::spawn(async move { rpc.guarded_short("x", json!({}), |_, write| Ok(write())).await })
        };
        let frame = within(child.frame()).await;
        assert!(matches!(within(call).await.unwrap(), Err(Failure::TimedOut)));
        child.send(reply_to(&frame, json!({}))).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert!(rpc.failure().is_none(), "a short call of the isolated kind keeps the connection");
    }

    #[tokio::test]
    async fn c3a_s3_a_caller_dropped_after_the_frame_left_the_row_and_the_late_reply_runs_apply_once() {
        let Fixture { rpc, mut child, peer } = quick(GEMINI);
        let applied = Arc::new(AtomicUsize::new(0));
        let call = unbounded_with(&rpc, counted(&applied));
        let frame = within(child.frame()).await;
        until(|| rpc.committed_for_test() == 1).await;
        call.abort();
        assert!(within(call).await.unwrap_err().is_cancelled());
        assert_eq!(rpc.pending_for_test(), 1, "the row stays");
        tokio::time::sleep(LATE).await;
        assert_eq!(rpc.pending_for_test(), 1, "and does not run out with a time");
        child.send(reply_to(&frame, json!({"stopReason": "end_turn"}))).await;
        until(|| applied.load(Ordering::SeqCst) == 1).await;
        until(|| rpc.pending_for_test() == 0).await;
        child.send(reply_to(&frame, json!({"stopReason": "end_turn"}))).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(applied.load(Ordering::SeqCst), 1, "a second reply of the same ID does nothing");
        assert!(rpc.failure().is_none());
        assert!(peer.lost.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn c3a_s3_an_apply_that_does_not_know_the_outcome_does_not_lose_an_unbounded_connection() {
        // the caller still waits
        let Fixture { rpc, mut child, peer } = fixture(GEMINI);
        let call = unbounded_with(&rpc, |_| Err(Failure::Unknown("fixture outcome".into())));
        let frame = within(child.frame()).await;
        child.send(reply_to(&frame, json!({}))).await;
        assert_eq!(unknown_text(within(call).await.unwrap()), "fixture outcome");
        assert!(rpc.failure().is_none());
        assert!(peer.lost.lock().unwrap().is_empty());

        // the caller has gone
        let applied = Arc::new(AtomicUsize::new(0));
        let counting = applied.clone();
        let call = unbounded_with(&rpc, move |_| {
            counting.fetch_add(1, Ordering::SeqCst);
            Err(Failure::Unknown("fixture outcome".into()))
        });
        let frame = within(child.frame()).await;
        until(|| rpc.committed_for_test() == 1).await;
        call.abort();
        let _ = call.await;
        child.send(reply_to(&frame, json!({}))).await;
        until(|| applied.load(Ordering::SeqCst) == 1).await;
        until(|| rpc.pending_for_test() == 0).await;
        assert!(rpc.failure().is_none());
        assert!(peer.lost.lock().unwrap().is_empty());
        // the connection still takes a call
        let call = short_call(&rpc, "x");
        let frame = within(child.frame()).await;
        child.send(reply_to(&frame, json!({}))).await;
        within(call).await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn c3a_s3_an_unbounded_caller_dropped_before_the_frame_was_written_leaves_no_row() {
        let Fixture { rpc, child: _child, .. } = fixture(GEMINI);
        let call = {
            let rpc = rpc.clone();
            tokio::spawn(async move {
                rpc.guarded_unbounded("session/prompt", json!({}), |_, _| Ok(Poll::Pending), std::convert::identity).await
            })
        };
        until(|| rpc.pending_for_test() == 1).await;
        assert_eq!(rpc.committed_for_test(), 0);
        call.abort();
        let _ = call.await;
        assert_eq!(rpc.pending_for_test(), 0);
    }

    // ---- the replies kept after a time-out, per dialect

    /// A start call that ends by its time: the frame it wrote and its caller's ending.
    async fn timed_out_start(fixture: &mut Fixture, method: &'static str, applied: &Arc<AtomicUsize>) -> Value {
        let call = start_with(&fixture.rpc, method, counted(applied));
        let frame = within(fixture.child.frame()).await;
        assert!(matches!(within(call).await.unwrap(), Err(Failure::TimedOut)));
        assert!(fixture.rpc.failure().is_none(), "a time-out of the isolated kind keeps the connection");
        frame
    }

    #[tokio::test]
    async fn c3a_s3_an_acp_session_new_and_load_keep_their_row_after_the_time_and_take_a_late_reply() {
        for dialect in [GEMINI, GROK] {
            for method in ["session/new", "session/load"] {
                let mut fixture = quick(dialect);
                let applied = Arc::new(AtomicUsize::new(0));
                let frame = timed_out_start(&mut fixture, method, &applied).await;
                assert_eq!(fixture.rpc.pending_for_test(), 1, "{dialect:?} {method}");
                fixture.child.send(reply_to(&frame, json!({"sessionId": "s1"}))).await;
                until(|| applied.load(Ordering::SeqCst) == 1).await;
                until(|| fixture.rpc.pending_for_test() == 0).await;
                assert!(fixture.rpc.failure().is_none());
            }
        }
    }

    #[tokio::test]
    async fn c3a_s3_the_other_dialects_list_does_not_keep_a_row() {
        // Codex's connection does not keep ACP's session/new
        let mut fixture = quick(Dialect::Codex);
        let applied = Arc::new(AtomicUsize::new(0));
        let frame = timed_out_start(&mut fixture, "session/new", &applied).await;
        assert_eq!(fixture.rpc.pending_for_test(), 0);
        fixture.child.send(reply_to(&frame, json!({}))).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(applied.load(Ordering::SeqCst), 0);
        assert!(fixture.rpc.failure().is_none(), "a reply of an ID it issued is let go");

        // ACP's connection does not keep Codex's thread/start
        let mut fixture = quick(GEMINI);
        let applied = Arc::new(AtomicUsize::new(0));
        let frame = timed_out_start(&mut fixture, "thread/start", &applied).await;
        assert_eq!(fixture.rpc.pending_for_test(), 0);
        fixture.child.send(reply_to(&frame, json!({}))).await;
        tokio::time::sleep(Duration::from_millis(60)).await;
        assert_eq!(applied.load(Ordering::SeqCst), 0);
        assert!(fixture.rpc.failure().is_none());

        // and Codex still keeps its own
        let mut fixture = quick(Dialect::Codex);
        let applied = Arc::new(AtomicUsize::new(0));
        let frame = timed_out_start(&mut fixture, "thread/start", &applied).await;
        assert_eq!(fixture.rpc.pending_for_test(), 1);
        fixture.child.send(reply_to(&frame, json!({}))).await;
        until(|| applied.load(Ordering::SeqCst) == 1).await;
    }

    // ---- 64 for each connection

    #[tokio::test]
    async fn c3a_s3_each_connection_takes_its_own_sixty_four_awaited_replies() {
        let both = [fixture(Dialect::Codex), fixture(GEMINI)];
        both[0].rpc.fill_pending_for_test();
        assert_eq!((both[0].rpc.pending_for_test(), both[1].rpc.pending_for_test()), (64, 0));
        both[1].rpc.fill_pending_for_test();
        assert_eq!((both[0].rpc.pending_for_test(), both[1].rpc.pending_for_test()), (64, 64));
        for one in &both {
            match one.rpc.short("x", json!({})).await {
                Err(Failure::NotSent(reason)) => assert!(reason.starts_with("Too many outstanding "), "{reason}"),
                other => panic!("{other:?}"),
            }
        }
    }

    // ---- the child's sentence of refusal

    async fn refused(dialect: Dialect, error: Value) -> Failure {
        let Fixture { rpc, mut child, .. } = fixture(dialect);
        let call = short_call(&rpc, "x");
        let frame = within(child.frame()).await;
        child.send(json!({"jsonrpc": "2.0", "id": frame["id"].clone(), "error": error})).await;
        match within(call).await.unwrap() {
            Err(failure) => failure,
            Ok(value) => panic!("{value}"),
        }
    }

    #[tokio::test]
    async fn c3a_s3_a_refusal_keeps_the_childs_sentence_and_is_still_a_login_one() {
        match refused(GEMINI, json!({"code": -32000, "message": "Authentication required"})).await {
            Failure::Rejected { code, login_required, message } => {
                assert_eq!((code, login_required), (-32000, true));
                assert_eq!(message, "Authentication required");
            }
            other => panic!("{other:?}"),
        }
        match refused(Dialect::Codex, json!({"code": -32603, "message": "boom"})).await {
            Failure::Rejected { code, login_required, message } => {
                assert_eq!((code, login_required, message.as_str()), (-32603, false, "boom"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[tokio::test]
    async fn c3a_s3_a_sentence_is_kept_to_five_hundred_twelve_bytes_and_never_cut_inside_a_character() {
        let long = "あ".repeat(600);
        let ascii = "a".repeat(513);
        let emoji = format!("{}😀", "a".repeat(510));
        for (sent, kept) in [
            (long.clone(), 510),
            (ascii.clone(), 512),
            ("a".repeat(512), 512),
            (emoji.clone(), 510),
            ("短い文".to_string(), "短い文".len()),
        ] {
            let message = match refused(GROK, json!({"code": -32603, "message": sent.clone()})).await {
                Failure::Rejected { message, .. } => message,
                other => panic!("{other:?}"),
            };
            assert_eq!(message.len(), kept, "{sent}");
            assert!(sent.starts_with(&message));
        }
    }

    #[tokio::test]
    async fn c3a_s3_a_frame_that_is_too_large_is_refused_with_its_own_sentence() {
        let Fixture { rpc, child: _child, .. } = fixture(GEMINI);
        let frame = json!({"method": "x", "params": {"pad": "a".repeat(MAX_FRAME_BYTES)}});
        match rpc.write(&frame).await {
            Err(Failure::Rejected { code, login_required, message }) => {
                assert_eq!((code, login_required, message.as_str()), (-32602, false, "frame too large"));
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn c3a_s3_the_codex_sentences_are_the_ones_the_screen_and_the_log_always_had() {
        let rejected = |code: i64, login_required: bool| Failure::Rejected { code, login_required, message: "from the child".into() };
        let every = [
            (rejected(-32000, true), "trial_login_required", "trial_login_required"),
            (rejected(-32601, false), "Codex does not support this operation", "Gemini does not support this operation"),
            (rejected(-32603, false), "Codex rejected the operation (RPC -32603)", "Gemini rejected the operation (RPC -32603)"),
            (Failure::TimedOut, "Codex RPC acknowledgement timed out; outcome unknown", "Gemini RPC acknowledgement timed out; outcome unknown"),
            (Failure::Unknown("lost".into()), "lost; outcome unknown. Use Close before reopening.", "lost; outcome unknown. Use Close before reopening."),
            (Failure::NotSent("not sent".into()), "not sent", "not sent"),
        ];
        for (failure, codex, gemini) in every {
            assert_eq!(failure.message(), codex);
            assert_eq!(failure.message_for("Codex"), codex);
            assert_eq!(failure.message_for("Gemini"), gemini);
        }
    }
}
