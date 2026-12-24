use super::*;
use std::future::Future;
use std::task::Context;
use tokio::sync::Notify;

/// Accept the bytes immediately, then let the child act on them before flush completes.
pub(crate) struct FlushGate {
    entered: Arc<Notify>,
    release: oneshot::Sender<std::io::Result<()>>,
}

impl FlushGate {
    pub(crate) async fn waiting(&self) {
        tokio::time::timeout(Duration::from_secs(5), self.entered.notified()).await.expect("flush did not start");
    }

    pub(crate) fn release(self) {
        self.release.send(Ok(())).unwrap();
    }

    pub(super) fn fail(self) {
        self.release.send(Err(std::io::ErrorKind::BrokenPipe.into())).unwrap();
    }
}

pub(crate) async fn hold_next_flush(rpc: &Rpc) -> FlushGate {
    let (release, gate) = oneshot::channel();
    let entered = Arc::new(Notify::new());
    let mut writer = rpc.writer.lock().await;
    let inner = std::mem::replace(&mut *writer, Box::new(tokio::io::sink()));
    *writer = Box::new(HeldWriter { inner, entered: entered.clone(), gate: Some(gate) });
    FlushGate { entered, release }
}

struct HeldWriter {
    inner: Box<dyn AsyncWrite + Unpin + Send>,
    entered: Arc<Notify>,
    gate: Option<oneshot::Receiver<std::io::Result<()>>>,
}

impl AsyncWrite for HeldWriter {
    fn poll_write(mut self: Pin<&mut Self>, cx: &mut Context<'_>, bytes: &[u8]) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut *self.inner).poll_write(cx, bytes)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        if let Some(gate) = &mut self.gate {
            match Pin::new(gate).poll(cx) {
                Poll::Pending => {
                    self.entered.notify_one();
                    return Poll::Pending;
                }
                Poll::Ready(result) => {
                    self.gate = None;
                    result.expect("dropped the flush gate")?;
                }
            }
        }
        Pin::new(&mut *self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut *self.inner).poll_shutdown(cx)
    }
}
