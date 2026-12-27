//! A renderer may host frames from several windows in the same WebView2 environment.

// Each pair is a frame and its top-level owner. A child alone cannot identify
// the main renderer, and an unknown owner is not proof of isolation.
type RendererFrames = (u32, Vec<(u32, u32)>);

fn exclusive_pid(main: u32, renderers: &[RendererFrames]) -> Option<u32> {
    if main == 0 { return None; }
    let mut owners = renderers.iter().filter(|(_, frames)| frames.contains(&(main, main)));
    let (pid, frames) = owners.next()?;
    (*pid != 0 && owners.next().is_none()
        && frames.iter().all(|&(id, root)| id != 0 && root == main)).then_some(*pid)
}

#[cfg(windows)]
pub(super) use native::Check;

#[cfg(windows)]
mod native {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc};

    use tauri::{Manager, Webview};
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Environment13, ICoreWebView2FrameInfo2,
        ICoreWebView2ProcessExtendedInfoCollection, ICoreWebView2_20,
        COREWEBVIEW2_FRAME_KIND_MAIN_FRAME, COREWEBVIEW2_FRAME_KIND_UNKNOWN,
        COREWEBVIEW2_PROCESS_KIND, COREWEBVIEW2_PROCESS_KIND_RENDERER,
    };
    use webview2_com::{ExecuteScriptCompletedHandler, GetProcessExtendedInfosCompletedHandler};
    use windows::Win32::Foundation::HANDLE;
    use windows::Win32::System::Threading::{OpenProcess, TerminateProcess, PROCESS_TERMINATE};
    use windows_webview2::core::{w, Interface, BOOL};

    use super::super::{heartbeat, reload_block, Incident};
    use crate::watchdog::{awake_ms, log_with_memory};

    #[derive(Clone, Copy, PartialEq, Eq)]
    struct Target {
        browser: u32,
        frame: u32,
        pid: u32,
    }

    fn root_frame(mut frame: ICoreWebView2FrameInfo2) -> Option<u32> {
        // Fail closed on unknown or malformed parent chains.
        for _ in 0..=32 {
            let mut kind = COREWEBVIEW2_FRAME_KIND_UNKNOWN;
            unsafe { frame.FrameKind(&mut kind) }.ok()?;
            if kind == COREWEBVIEW2_FRAME_KIND_UNKNOWN { break; }
            if kind == COREWEBVIEW2_FRAME_KIND_MAIN_FRAME {
                let mut id = 0;
                unsafe { frame.FrameId(&mut id) }.ok()?;
                return Some(id);
            }
            frame = unsafe { frame.ParentFrameInfo() }.ok()?.cast().ok()?;
        }
        None
    }

    fn resolve(list: ICoreWebView2ProcessExtendedInfoCollection, browser: u32, frame: u32) -> Option<Target> {
        let mut count = 0;
        unsafe { list.Count(&mut count) }.ok()?;
        let mut renderers = Vec::new();
        for i in 0..count {
            let entry = unsafe { list.GetValueAtIndex(i) }.ok()?;
            let info = unsafe { entry.ProcessInfo() }.ok()?;
            let mut kind = COREWEBVIEW2_PROCESS_KIND(-1);
            unsafe { info.Kind(&mut kind) }.ok()?;
            if kind != COREWEBVIEW2_PROCESS_KIND_RENDERER { continue; }
            let mut pid = 0;
            unsafe { info.ProcessId(&mut pid) }.ok()?;
            let mut frames = Vec::new();
            let iter = unsafe { entry.AssociatedFrameInfos().and_then(|frames| frames.GetIterator()) }.ok()?;
            let mut more = BOOL::default();
            unsafe { iter.HasCurrent(&mut more) }.ok()?;
            while more.as_bool() {
                let current: ICoreWebView2FrameInfo2 = unsafe { iter.GetCurrent() }.ok()?.cast().ok()?;
                let mut id = 0;
                unsafe { current.FrameId(&mut id) }.ok()?;
                frames.push((id, root_frame(current).unwrap_or(0)));
                unsafe { iter.MoveNext(&mut more) }.ok()?;
            }
            renderers.push((u32::try_from(pid).ok()?, frames));
        }
        let pid = super::exclusive_pid(frame, &renderers)?;
        (pid != browser && pid != std::process::id()).then_some(Target { browser, frame, pid })
    }

    // WebView2 must run on its owning thread. Never wait for a COM callback
    // there or block the watchdog while the browser takes the snapshot.
    fn snapshot(view: &Webview, ping: Option<Arc<AtomicBool>>,
        done: impl FnOnce(Option<Target>) + Send + 'static) {
        let _ = view.with_webview(move |platform| {
            let Ok(core) = (unsafe { platform.controller().CoreWebView2() })
                .and_then(|core| core.cast::<ICoreWebView2_20>()) else { return };
            let Ok(env) = platform.environment().cast::<ICoreWebView2Environment13>() else { return };
            let (mut browser, mut frame) = (0, 0);
            if unsafe { core.BrowserProcessId(&mut browser).and_then(|_| core.FrameId(&mut frame)) }.is_err()
                || browser == 0 || frame == 0 { return; }
            if let Some(alive) = ping {
                let handler = ExecuteScriptCompletedHandler::create(Box::new(move |status, result| {
                    if status.is_ok() && result == "1" { alive.store(true, Ordering::Release); }
                    Ok(())
                }));
                let _ = unsafe { core.ExecuteScript(w!("1"), &handler) };
            }
            let handler = GetProcessExtendedInfosCompletedHandler::create(Box::new(move |status, list| {
                done(status.ok().and(list).and_then(|list| resolve(list, browser, frame)));
                Ok(())
            }));
            let _ = unsafe { env.GetProcessExtendedInfos(&handler) };
        });
    }

    pub(in crate::watchdog::unresponsive) struct Check {
        cancelled: Arc<AtomicBool>,
        first: Option<mpsc::Receiver<Option<Target>>>,
    }

    impl Drop for Check {
        fn drop(&mut self) {
            self.cancelled.store(true, Ordering::Release);
        }
    }

    impl Check {
        pub(in crate::watchdog::unresponsive) fn start(view: &Webview) -> Self {
            let (send, receive) = mpsc::sync_channel(1);
            let cancelled = Arc::new(AtomicBool::new(false));
            snapshot(view, Some(cancelled.clone()), move |target| { let _ = send.try_send(target); });
            Self { cancelled, first: Some(receive) }
        }

        pub(in crate::watchdog::unresponsive) fn poll(
            &mut self, view: &Webview, incident: &Incident, lines: &mut Vec<String>,
        ) {
            let Some(first) = &self.first else { return };
            let result = first.try_recv();
            if matches!(result, Err(mpsc::TryRecvError::Empty)) { return; }
            self.first = None;
            if self.cancelled.load(Ordering::Acquire) { return; }
            let label = view.label();
            let Ok(Some(target)) = result else {
                lines.push(format!("[watchdog] renderer retained webview={label} reason=shared_or_unknown"));
                return;
            };

            // Pin the process before querying ownership again. A recycled PID
            // can never redirect termination to a different process.
            let Ok(raw) = (unsafe { OpenProcess(PROCESS_TERMINATE, false, target.pid) }) else {
                lines.push(format!("[watchdog] renderer retained webview={label} reason=open_failed"));
                return;
            };
            let process = unsafe { OwnedHandle::from_raw_handle(raw.0) };
            let app = view.app_handle().clone();
            let request = incident.clone();
            let cancelled = self.cancelled.clone();
            let sent = awake_ms();
            snapshot(view, None, move |confirmed| {
                let label = &request.label;
                let Some(state) = app.try_state::<crate::AppState>() else { return };
                let registry = &state.window_registry;
                let Some(page) = registry.reload_status(label) else { return };
                if confirmed != Some(target) || awake_ms().saturating_sub(sent) >= 2_000
                    || reload_block(&app, registry, label, &page).is_some()
                    || !request.still_hung(awake_ms(), heartbeat(label), &page)
                    || cancelled.load(Ordering::Acquire)
                {
                    log_with_memory(format!("[watchdog] renderer retained webview={label} reason=recheck"));
                    return;
                }
                let success = unsafe { TerminateProcess(HANDLE(process.as_raw_handle()), 1) }.is_ok();
                log_with_memory(format!("[watchdog] hung renderer termination webview={label} success={success}"));
            });
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_renderer_exclusive_to_the_hung_main_frame_is_a_target() {
        let single = (71, vec![(12, 12), (13, 12)]);
        let other = (72, vec![(15, 15)]);
        assert_eq!(exclusive_pid(12, &[other.clone(), single.clone()]), Some(71));
        assert_eq!(exclusive_pid(13, &[single.clone()]), None);
        assert_eq!(exclusive_pid(12, &[other]), None);
        for shared in [(15, 15), (16, 15), (17, 0)] {
            assert_eq!(exclusive_pid(12, &[(71, vec![(12, 12), shared])]), None);
        }
        assert_eq!(exclusive_pid(12, &[single, (72, vec![(12, 12)])]), None);
        assert_eq!(exclusive_pid(0, &[(71, vec![(0, 0)])]), None);
        assert_eq!(exclusive_pid(12, &[(0, vec![(12, 12)])]), None);
    }
}
