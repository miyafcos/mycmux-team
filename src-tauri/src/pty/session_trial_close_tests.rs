use super::*;
use portable_pty::{ChildKiller, ExitStatus};
use std::io;

#[derive(Debug, Default)]
struct Probe {
    requests: AtomicUsize,
    denied: AtomicBool,
    exited: AtomicBool,
}

#[derive(Debug, Clone)]
struct FakeChild(Arc<Probe>);

impl ChildKiller for FakeChild {
    fn kill(&mut self) -> io::Result<()> {
        self.0.requests.fetch_add(1, Ordering::SeqCst);
        if self.0.denied.load(Ordering::SeqCst) {
            return Err(io::Error::from(io::ErrorKind::PermissionDenied));
        }
        Ok(())
    }

    fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
        Box::new(self.clone())
    }
}

impl Child for FakeChild {
    fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
        Ok(self.0.exited.load(Ordering::SeqCst).then(|| ExitStatus::with_exit_code(0)))
    }

    fn wait(&mut self) -> io::Result<ExitStatus> {
        self.try_wait()?.ok_or_else(|| io::ErrorKind::WouldBlock.into())
    }

    fn process_id(&self) -> Option<u32> {
        None
    }

    #[cfg(windows)]
    fn as_raw_handle(&self) -> Option<std::os::windows::io::RawHandle> {
        None
    }
}

fn fixture() -> (PtySession, Arc<Probe>) {
    let session = PtySession::fixture_owner(
        "synthetic-pty", 0, Duration::ZERO, crate::pty::monitor::new_metadata_store(),
    );
    let probe = Arc::new(Probe::default());
    *session.child.lock().unwrap() = Box::new(FakeChild(probe.clone()));
    (session, probe)
}

#[tokio::test]
async fn refused_stop_leaves_live_output_usable() {
    let (session, probe) = fixture();
    probe.denied.store(true, Ordering::SeqCst);
    assert!(session.fixture_output(b"before stop").await);
    assert!(session.request_trial_stop().is_err());
    assert!(session.fixture_output(b"still running").await);
}

#[test]
fn output_eof_does_not_prove_child_exit() {
    let (session, probe) = fixture();
    session.exit_state.mark_exited();
    assert!(!session.trial_stop_confirmed().unwrap());
    probe.exited.store(true, Ordering::SeqCst);
    assert!(session.trial_stop_confirmed().unwrap());
}

#[test]
fn confirmed_exit_does_not_send_a_second_stop_on_drop() {
    let (session, probe) = fixture();
    session.request_trial_stop().unwrap();
    assert_eq!(probe.requests.load(Ordering::SeqCst), 1);
    probe.exited.store(true, Ordering::SeqCst);
    assert!(session.trial_stop_confirmed().unwrap());
    drop(session);
    assert_eq!(probe.requests.load(Ordering::SeqCst), 1);
}

#[test]
fn unmodified_session_drop_stops_the_legacy_child() {
    let (session, probe) = fixture();
    drop(session);
    assert_eq!(probe.requests.load(Ordering::SeqCst), 1);
}
