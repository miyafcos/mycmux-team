use crate::core::rpc::{self, Peer, Rpc};
use serde_json::{json, Value};
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{duplex, split, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader, DuplexStream, ReadHalf, WriteHalf};
use tokio::sync::Notify;
use uuid::Uuid;

pub struct Child {
    read: BufReader<ReadHalf<DuplexStream>>,
    pub write: WriteHalf<DuplexStream>,
}

pub struct FlushGate {
    waiting: Notify,
    allowed: Notify,
}

struct GatedWriter {
    io: WriteHalf<DuplexStream>,
    gate: Arc<FlushGate>,
    ready: Pin<Box<dyn std::future::Future<Output = ()> + Send>>,
}

struct Ignore;
impl Peer for Ignore {
    fn notification(&self, _: &str, _: &Value) -> Result<(), String> { Ok(()) }
    fn request(&self, _: &str, _: &Value, _: &Value) -> Option<Value> { None }
    fn lost(&self, _: &str) {}
}

impl Child {
    pub fn spawn() -> (Self, Arc<Rpc>) {
        Self::with_capacity(8192)
    }

    pub fn with_capacity(capacity: usize) -> (Self, Arc<Rpc>) {
        let (local, remote) = duplex(capacity);
        let (read, write) = split(local);
        let transport = Rpc::spawn(Uuid::new_v4(), rpc::Dialect::Codex, read, write, Arc::new(Ignore));
        let (read, write) = split(remote);
        (Self { read: BufReader::new(read), write }, transport)
    }

    pub async fn prefix(&mut self, bytes: &mut [u8]) {
        tokio::time::timeout(Duration::from_secs(5), self.read.read_exact(bytes))
            .await.expect("fake child did not receive the prefix").unwrap();
    }

    pub async fn send(&mut self, frame: Value) {
        let mut bytes = serde_json::to_vec(&frame).unwrap();
        bytes.push(b'\n');
        self.write.write_all(&bytes).await.unwrap();
    }

    pub async fn receives_another_frame(&mut self) -> bool {
        tokio::time::timeout(Duration::from_millis(25), rpc::read_frame(&mut self.read))
            .await.is_ok_and(|result| !matches!(result, Ok(None)))
    }

    pub fn with_flush_gate() -> (Self, Arc<Rpc>, Arc<FlushGate>) {
        let (local, remote) = duplex(8192);
        let (read, write) = split(local);
        let gate = Arc::new(FlushGate { waiting: Notify::new(), allowed: Notify::new() });
        let ready = gate.clone();
        let writer = GatedWriter {
            io: write,
            gate: gate.clone(),
            ready: Box::pin(async move { ready.allowed.notified().await }),
        };
        let transport = Rpc::spawn(Uuid::new_v4(), rpc::Dialect::Codex, read, writer, Arc::new(Ignore));
        let (read, write) = split(remote);
        (Self { read: BufReader::new(read), write }, transport, gate)
    }

    pub async fn read(&mut self) -> Value {
        tokio::time::timeout(Duration::from_secs(5), rpc::read_frame(&mut self.read))
            .await.expect("fake child did not receive a frame").unwrap().unwrap()
    }
}

impl FlushGate {
    pub async fn wait_for_flush(&self) {
        tokio::time::timeout(Duration::from_secs(5), self.waiting.notified())
            .await.expect("writer never reached flush");
    }

    pub fn allow_flush(&self) { self.allowed.notify_one(); }
}

impl AsyncWrite for GatedWriter {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.io).poll_write(cx, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.gate.waiting.notify_one();
        self.ready.as_mut().poll(cx).map(Ok)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.io).poll_shutdown(cx)
    }
}

pub fn fixture_frames() -> Vec<Value> {
    vec![
        json!({"method":"turn/started","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"inProgress"}}}),
        json!({"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-body","delta":"Sample project"}}),
        json!({"id":514,"method":"item/commandExecution/requestApproval","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-network","reason":"Sample preview","networkApprovalContext":{"host":"preview.example.test","protocol":"https"},"availableDecisions":["accept","decline"]}}),
        json!({"method":"serverRequest/resolved","params":{"threadId":"fixture-thread","requestId":514}}),
        json!({"id":514,"method":"item/fileChange/requestApproval","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-edit","reason":"Update sample notes"}}),
        json!({"method":"item/started","params":{"threadId":"fixture-thread","turnId":"fixture-turn","item":{"id":"fixture-edit","type":"fileChange","changes":[{"path":"notes/sample.txt","kind":{"type":"update","movePath":"notes/preview.txt"},"diff":"-old sample\n+new sample\n"}]}}}),
        json!({"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"completed"}}}),
    ]
}

pub const FIXTURE_BYTES: &str = r#"{"method":"turn/started","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"inProgress"}}}
{"method":"item/agentMessage/delta","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-body","delta":"Sample project"}}
{"id":514,"method":"item/commandExecution/requestApproval","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-network","reason":"Sample preview","networkApprovalContext":{"host":"preview.example.test","protocol":"https"},"availableDecisions":["accept","decline"]}}
{"method":"serverRequest/resolved","params":{"threadId":"fixture-thread","requestId":514}}
{"id":514,"method":"item/fileChange/requestApproval","params":{"threadId":"fixture-thread","turnId":"fixture-turn","itemId":"fixture-edit","reason":"Update sample notes"}}
{"method":"item/started","params":{"threadId":"fixture-thread","turnId":"fixture-turn","item":{"id":"fixture-edit","type":"fileChange","changes":[{"path":"notes/sample.txt","kind":{"type":"update","movePath":"notes/preview.txt"},"diff":"-old sample\n+new sample\n"}]}}}
{"method":"turn/completed","params":{"threadId":"fixture-thread","turn":{"id":"fixture-turn","status":"completed"}}}
"#;
