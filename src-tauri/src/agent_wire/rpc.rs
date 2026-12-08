use serde_json::{json, Value};
use std::collections::HashMap;
use std::future::poll_fn;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::Poll;
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, BufReader};
use tokio::sync::{oneshot, Mutex as AsyncMutex};
use uuid::Uuid;

pub(crate) const SHORT_CALL: Duration = Duration::from_secs(30);
const MAX_FRAME_BYTES: usize = 16 * 1024 * 1024;
const MAX_PENDING_REPLIES: usize = 64;

#[derive(Clone, Debug)]
pub(crate) enum Failure {
    Rejected { code: i64, login_required: bool },
    NotSent(String),
    TimedOut,
    Unknown(String),
}

impl Failure {
    pub(crate) fn message(&self) -> String {
        match self {
            Self::NotSent(reason) => reason.clone(),
            Self::TimedOut => "Codex RPC acknowledgement timed out; outcome unknown".into(),
            Self::Unknown(reason) => {
                format!("{reason}; outcome unknown. Use Close before reopening.")
            }
            Self::Rejected {
                login_required: true,
                ..
            } => "trial_login_required".into(),
            Self::Rejected { code: -32601, .. } => "Codex does not support this operation".into(),
            Self::Rejected { code, .. } => format!("Codex rejected the operation (RPC {code})"),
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
    fn notification(&self, method: &str, params: &Value) -> Result<(), String>;
    fn request(&self, method: &str, params: &Value, id: &Value) -> Option<Value>;
    fn lost(&self, reason: &str);
}

pub(crate) struct Rpc {
    generation: Uuid,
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
            self.rpc.lose("A partial Codex frame could not be completed");
        }
    }
}

impl Rpc {
    pub(crate) fn spawn(
        generation: Uuid,
        reader: impl AsyncRead + Unpin + Send + 'static,
        writer: impl AsyncWrite + Unpin + Send + 'static,
        peer: Arc<dyn Peer>,
    ) -> Arc<Self> {
        let rpc = Arc::new(Self {
            generation,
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
                    Ok(None) => Err("Codex stdout reached EOF".into()),
                    Err(reason) => Err(reason.into()),
                };
                if let Err(reason) = received {
                    rpc.lose(&reason);
                    return;
                }
            }
        });
        rpc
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
        self.peer.lost(reason);
        for (_, request) in pending {
            let _ = request.sender.send(Err(Failure::Unknown(reason.into())));
        }
    }

    async fn receive(&self, frame: Value) -> Result<(), String> {
        if let Some(method) = frame["method"].as_str() {
            let params = &frame["params"];
            if let Some(id) = frame.get("id") {
                if let Some(response) = self.peer.request(method, params, id) {
                    self.write(&response)
                        .await
                        .map_err(|error| error.message())?;
                }
            } else {
                self.peer.notification(method, params)?;
            }
            return Ok(());
        }

        let id = frame["id"]
            .as_str()
            .ok_or("unexpected Codex reply ID type")?;
        let result = match frame.get("error") {
            Some(error) => Err(Failure::Rejected {
                code: error["code"].as_i64().expect("validated error code"),
                login_required: login_required(&error["message"]),
            }),
            None => Ok(frame["result"].clone()),
        };
        let pending = {
            let mut requests = self.requests.lock().unwrap();
            let Some(pending) = requests.pending.get_mut(id) else {
                let issued = id.split_once(':').is_some_and(|(generation, sequence)| {
                    generation == self.generation.to_string()
                        && sequence
                            .parse::<u64>()
                            .is_ok_and(|n| n < requests.next && n.to_string() == sequence)
                });
                return if issued {
                    Ok(())
                } else {
                    Err("unrecognized Codex reply ID".into())
                };
            };
            if !pending.committed {
                if pending.early.is_some() {
                    return Err("duplicate Codex reply before frame commit".into());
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

    /// The caller checks authority for each attempted write and for flush.
    /// A remaining count of zero denotes the flush poll.
    pub(crate) async fn write_checked(
        &self,
        frame: &Value,
        mut check: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
    ) -> Result<(), Failure> {
        validate_frame(frame).map_err(|reason| Failure::NotSent(reason.into()))?;
        let mut bytes = serde_json::to_vec(frame).expect("serialize JSON value");
        if bytes.len() >= MAX_FRAME_BYTES {
            return Err(Failure::Rejected {
                code: -32602,
                login_required: false,
            });
        }
        bytes.push(b'\n');
        let mut writer = tokio::time::timeout(SHORT_CALL, self.writer.lock()).await
            .map_err(|_| Failure::NotSent("Codex did not accept the operation before it was sent".into()))?;
        let mut outgoing = OutgoingFrame { rpc: self, started: false, complete: false };
        let written = tokio::time::timeout(SHORT_CALL, async {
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
                        Ok(Poll::Ready(_)) => Poll::Ready(Err(Failure::Unknown("Codex stdin write failed".into()))),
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
                match check(0, &mut flush) {
                    Ok(Poll::Ready(Ok(0))) => Poll::Ready(Ok(())),
                    Ok(Poll::Pending) => Poll::Pending,
                    Ok(Poll::Ready(_)) => Poll::Ready(Err(Failure::Unknown("Codex stdin flush failed".into()))),
                    Err(error) => Poll::Ready(Err(error)),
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
            Err(_) if !outgoing.started => return Err(Failure::NotSent("Codex stdin did not accept the operation".into())),
            _ => "A partial Codex frame could not be completed".into(),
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
        self.request_checked(method, params, Some(SHORT_CALL), true, guard, std::convert::identity).await
    }

    pub(crate) async fn guarded_start(
        &self,
        method: &str,
        params: Value,
        guard: impl FnMut(usize, &mut WriteAttempt<'_>) -> Result<Poll<std::io::Result<usize>>, Failure>,
        apply: impl FnOnce(Reply) -> Reply + Send + 'static,
    ) -> Reply {
        self.request_checked(method, params, Some(SHORT_CALL), true, guard, apply).await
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
        let (sender, receiver) = oneshot::channel();
        let id = {
            let mut requests = self.requests.lock().unwrap();
            if let Some(reason) = &requests.failure {
                return Err(Failure::Unknown(reason.clone()));
            }
            if requests.pending.len() >= MAX_PENDING_REPLIES {
                return Err(Failure::NotSent("Too many outstanding Codex RPCs".into()));
            }
            let id = format!("{}:{}", self.generation, requests.next);
            requests.next = requests.next.checked_add(1)
                .ok_or_else(|| Failure::NotSent("Codex RPC ID space exhausted".into()))?;
            requests.pending.insert(
                id.clone(),
                Pending {
                    apply: Box::new(apply),
                    sender,
                    isolated,
                    committed: false,
                    early: None,
                },
            );
            id
        };
        let _registration = Registration {
            rpc: self,
            id: &id,
            retain_after_commit: isolated && matches!(method,
                "thread/start" | "thread/resume" | "thread/unsubscribe" |
                "turn/start" | "turn/steer" | "turn/interrupt"),
        };
        if let Err(error) = self
            .write_checked(&json!({"id": id, "method": method, "params": params}), guard)
            .await
        {
            let pending = self.requests.lock().unwrap().pending.remove(&id);
            return match pending {
                Some(pending) => (pending.apply)(Err(error)),
                None => Err(error),
            };
        }
        self.frame_committed(&id);
        let receive = async {
            receiver.await.unwrap_or_else(|_| Err(Failure::Unknown("Codex reply was lost".into())))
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
                    self.lose("short Codex RPC timed out");
                    Err(Failure::Unknown("short Codex RPC timed out".into()))
                }
            }
        } else {
            receive.await
        }
    }

    pub(crate) async fn short(&self, method: &str, params: Value) -> Reply {
        self.request(method, params, Some(SHORT_CALL), std::convert::identity)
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
