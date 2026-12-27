use std::collections::{BTreeSet, HashSet};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use windows::Win32::Foundation::POINT;
#[cfg(target_os = "windows")]
use windows::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
#[cfg(target_os = "windows")]
use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;

use crate::db::storage::WindowFrameConfig;
use crate::AppState;

/// Whether a window rectangle overlaps any monitor at all.
///
/// A window that overlaps nothing is unreachable: it cannot be clicked, dragged
/// or closed, and on macOS nothing brings it back on its own. That gap is real
/// even though the case that prompted this was not one -- a window found at
/// x=-1920 on 2026-09-10 turned out to be sitting on a second display at that
/// origin, not stranded. What remains true is that the rescue existed only for
/// Windows, so a Mac that loses the display a window is on has no way back.
///
/// Rectangles are half-open: touching edges do not count as overlapping, which
/// is what puts a window flush against the left edge of a monitor on-screen
/// rather than one pixel outside it.
pub(crate) fn rect_overlaps_any_monitor(
    rect: (i32, i32, i32, i32),
    monitors: &[(i32, i32, i32, i32)],
) -> bool {
    let (left, top, right, bottom) = rect;
    monitors.iter().any(|&(m_left, m_top, m_right, m_bottom)| {
        left < m_right && right > m_left && top < m_bottom && bottom > m_top
    })
}

/// Brings the window back onto a display if it is stranded off every monitor.
///
/// Tauri's own geometry rather than Win32: this is the path macOS takes, where
/// the frontend reveal flow does not fire and the Windows-only rescue below
/// never runs. Centring is the recovery — a window overlapping no monitor is by
/// definition somewhere the operator cannot reach. A window on a second display
/// overlaps that display and is left alone.
pub(crate) fn recenter_if_offscreen(window: &tauri::WebviewWindow) {
    recenter_window_if_offscreen(&window.as_ref().window());
}

fn recenter_window_if_offscreen(window: &tauri::Window) {
    let (Ok(position), Ok(size), Ok(monitors)) = (
        window.outer_position(),
        window.outer_size(),
        window.available_monitors(),
    ) else {
        return;
    };
    if monitors.is_empty() {
        return;
    }

    let width = i32::try_from(size.width).unwrap_or(i32::MAX);
    let height = i32::try_from(size.height).unwrap_or(i32::MAX);
    let rect = (
        position.x,
        position.y,
        position.x.saturating_add(width),
        position.y.saturating_add(height),
    );
    let bounds: Vec<(i32, i32, i32, i32)> = monitors
        .iter()
        .map(|monitor| {
            let origin = monitor.position();
            let extent = monitor.size();
            (
                origin.x,
                origin.y,
                origin
                    .x
                    .saturating_add(i32::try_from(extent.width).unwrap_or(i32::MAX)),
                origin
                    .y
                    .saturating_add(i32::try_from(extent.height).unwrap_or(i32::MAX)),
            )
        })
        .collect();

    if !rect_overlaps_any_monitor(rect, &bounds) {
        let _ = window.center();
    }
}

// The window-state plugin discards the position when the old display is
// gone. Keep enough information to distinguish it from a minimized record.
fn saved_main_frame(app: &AppHandle, scale: f64) -> Option<WindowFrameConfig> {
    let path = app.path().app_config_dir().ok()?.join(crate::test_profile::window_state_filename());
    let states: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    main_frame_from_state(&states[crate::window_registry::MAIN_WINDOW_LABEL], scale)
}

fn main_frame_from_state(main: &serde_json::Value, scale: f64) -> Option<WindowFrameConfig> {
    if main["maximized"].as_bool()? || main["fullscreen"].as_bool()? { return None; }
    Some(WindowFrameConfig {
        x: main["x"].as_f64()? / scale, y: main["y"].as_f64()? / scale,
        width: main["width"].as_f64()? / scale, height: main["height"].as_f64()? / scale,
    })
}

pub(crate) fn prepare_main_window_frame(webview: &tauri::WebviewWindow) {
    let window = webview.as_ref().window();
    #[cfg(target_os = "windows")]
    let _ = crate::tearout::watch_normal_insets(&window);
    ensure_window_bounds(&window);
}

fn ensure_window_bounds(window: &tauri::Window) {
    if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false)
        || window.is_minimized().unwrap_or(false) { return; }
    let (Ok(position), Ok(size), Ok(scale)) =
        (window.outer_position(), window.inner_size(), window.scale_factor()) else { return; };
    let position = position.to_logical::<f64>(scale);
    let size = size.to_logical::<f64>(scale);
    let current = WindowFrameConfig { x: position.x, y: position.y, width: size.width, height: size.height };
    let app = window.app_handle();
    let saved = saved_main_frame(app, scale).unwrap_or(current);
    let (frame, work) = fit_window(window, saved, SavedWindowKind::Main, &work_areas(app));
    if (frame.width, frame.height) != (size.width, size.height) {
        let _ = window.set_size(tauri::LogicalSize::new(frame.width, frame.height));
    }
    let (x, y) = clamp_saved_window_origin(&frame, work);
    if (x, y) != (position.x, position.y) {
        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    }
}

// Both take `tauri::Window`: a window that hosts a web pane carries a second
// webview and stops being a `WebviewWindow`, and that argument type then
// rejects the call ("current webview is not a WebviewWindow"). The label is
// all these need.
#[tauri::command]
pub fn claim_leader(window: tauri::Window, state: State<'_, AppState>) -> bool {
    let spare = crate::tearout::idle_spare_label(window.app_handle());
    may_lead(window.label(), spare.as_deref()) && state.window_registry.claim_leader(window.label())
}

/// The idle spare takes no part in a quit, and the leader is the one that saves the layout then.
fn may_lead(label: &str, idle_spare: Option<&str>) -> bool {
    idle_spare != Some(label)
}

/// Address settings edits to the same single window that owns persistence.
#[tauri::command(async)]
pub async fn settings_writer_window(
    _caller: crate::ipc_caller::TrustedAppCaller, window: tauri::Window, state: State<'_, AppState>,
    receipt: Option<crate::window_registry::settings_edits::Operation>,
) -> Result<serde_json::Value, String> {
    let registry = &state.window_registry;
    let mut edits = registry.settings_edits.lock().unwrap_or_else(|e| e.into_inner());
    let writer = registry.leader().unwrap_or_else(|| crate::window_registry::MAIN_WINDOW_LABEL.to_owned());
    match receipt {
        None => Ok(serde_json::Value::String(writer)),
        Some(op) => serde_json::to_value(edits.exchange(window.label(), &writer, op, std::time::Instant::now()))
            .map_err(|e| e.to_string()),
    }
}

#[tauri::command(async)]
pub async fn release_leader(window: tauri::Window) {
    release_window_role(window.app_handle(), window.label());
}

pub fn release_window_role(app: &AppHandle, label: &str) {
    if let Some(state) = app.try_state::<AppState>() {
        if state.window_registry.release_leader(label) {
            let _ = app.emit(crate::window_registry::WINDOW_REGISTRY_CHANGED_EVENT,
                state.window_registry.revision());
        }
    }
}

/// Reveal and focus the main window for native file-open and activation requests.
/// On macOS this also brings back a window hidden by its close button or Cmd+W.
pub fn show_main_window(app: &AppHandle) {
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = app_handle.get_window("main") {
            restore_main_window_for_activation(
                || window.is_minimized(),
                || { let _ = window.unminimize(); },
                || { let _ = window.show(); },
                || {
                    recenter_window_if_offscreen(&window);
                    let _ = window.set_focus();
                },
            );
        }
    });
}

fn restore_main_window_for_activation<E>(
    is_minimized: impl FnOnce() -> Result<bool, E>,
    unminimize: impl FnOnce(),
    show: impl FnOnce(),
    focus: impl FnOnce(),
) {
    if matches!(is_minimized(), Ok(true)) {
        unminimize();
    }
    show();
    focus();
}

enum WindowFocusFailure<E> {
    Restore(E),
    Focus(E),
}

fn restore_then_focus<E>(
    restore: impl FnOnce() -> Result<(), E>,
    focus: impl FnOnce() -> Result<(), E>,
) -> Result<(), WindowFocusFailure<E>> {
    restore().map_err(WindowFocusFailure::Restore)?;
    focus().map_err(WindowFocusFailure::Focus)
}

fn focus_error_message(error: WindowFocusFailure<impl std::fmt::Display>, account_management: bool) -> String {
    match (error, account_management) {
        (WindowFocusFailure::Restore(_), true) => "window_restore_failed".into(),
        (WindowFocusFailure::Focus(_), true) => "window_focus_refused".into(),
        (WindowFocusFailure::Restore(error) | WindowFocusFailure::Focus(error), false) => error.to_string(),
    }
}

fn restore_and_focus(window: &tauri::Window) -> Result<(), WindowFocusFailure<tauri::Error>> {
    restore_then_focus(|| {
        if window.is_minimized()? {
            window.unminimize()?;
        }
        window.show()
    }, || {
        recenter_window_if_offscreen(window);
        window.set_focus()
    })
}

fn management_focus_destination<T>(
    registry: &crate::window_registry::WindowRegistry,
    label: &str,
    expected: &crate::window_registry::WindowAccountManagementSubscription,
    get_window: impl FnOnce() -> Option<T>,
) -> Result<T, &'static str> {
    registry.account_management_window(label, expected, get_window).ok_or("window_generation_mismatch")
}

#[cfg(test)]
#[test]
fn account_management_focus_separates_failed_show_from_focus_refusal() {
    let management_error = |failure| focus_error_message(failure, true);
    assert_eq!(
        restore_then_focus(|| Err("native restore failed"), || panic!("must show the window before taking focus"))
            .map_err(management_error),
        Err("window_restore_failed".into()),
    );
    assert_eq!(
        restore_then_focus(|| Ok(()), || Err("native focus refused")).map_err(management_error),
        Err("window_focus_refused".into()),
    );
    assert_eq!(restore_then_focus::<&str>(|| Ok(()), || Ok(())).map_err(management_error), Ok(()));
    assert_eq!(focus_error_message(WindowFocusFailure::Focus("native focus refused"), false), "native focus refused");
}

fn valid_focus_window_label(label: &str) -> bool {
    label == "main" || is_valid_child_window_label(label)
}

fn may_focus_primary(caller_label: &str, caller_window_label: &str, label: &str) -> bool {
    caller_label == label && caller_window_label == label
}

#[tauri::command]
pub async fn focus_window(
    app: AppHandle,
    caller: tauri::Webview,
    label: String,
    focus_primary: Option<bool>,
    expires_at: Option<u64>,
    account_management_subscription: Option<crate::window_registry::WindowAccountManagementSubscription>,
) -> Result<(), String> {
    if !valid_focus_window_label(&label) {
        return Err("Invalid application window label".into());
    }
    let primary = if focus_primary == Some(true) {
        if !may_focus_primary(caller.label(), caller.window().label(), &label) {
            return Err("The primary webview must request its own input focus".into());
        }
        Some(caller)
    } else {
        None
    };
    let window = if account_management_subscription.is_none() {
        Some(app.get_window(&label).ok_or("Application window is unavailable")?)
    } else {
        None
    };
    let app_handle = app.clone();
    let (send, receive) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        if expires_at.is_some_and(|deadline| crate::tearout::unix_ms() >= deadline) {
            let _ = send.send(Err("focus_request_expired".into()));
            return;
        }
        let result = (|| -> Result<(), String> {
            let window = if let Some(expected) = &account_management_subscription {
                let state = app_handle.try_state::<AppState>().ok_or("window_generation_mismatch")?;
                management_focus_destination(&state.window_registry, &label, expected, || {
                    app_handle.get_window(&label)
                })?
            } else {
                window.ok_or("Application window is unavailable")?
            };
            restore_and_focus(&window)
                .map_err(|error| focus_error_message(error, account_management_subscription.is_some()))?;
            if let Some(primary) = primary {
                primary.set_focus().map_err(|error| error.to_string())?;
            }
            Ok(())
        })();
        let _ = send.send(result);
    }).map_err(|error| error.to_string())?;
    receive.await.map_err(|error| error.to_string())?
}

const OPEN_DASHBOARD_EVENT: &str = "mycmux://open-dashboard";

#[derive(Clone, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct DashboardTarget {
    tab_id: Option<String>,
    session_id: Option<String>,
    turn: Option<String>,
}

fn sanitize_dashboard_target(tab_id: Option<String>, session_id: Option<String>, turn: Option<String>) -> DashboardTarget {
    if tab_id.as_ref().is_some_and(|id| id.encode_utf16().count() > 256)
        || session_id.as_ref().is_some_and(|id| id.encode_utf16().count() > 256)
        || turn.as_ref().is_some_and(|value| value != "latest") {
        return DashboardTarget::default();
    }
    DashboardTarget { tab_id, session_id, turn }
}

#[tauri::command]
pub async fn open_main_dashboard(app: AppHandle, tab_id: Option<String>, session_id: Option<String>, turn: Option<String>) -> Result<bool, String> {
    if app.get_window("main").is_none() {
        return Ok(false);
    }
    let target = sanitize_dashboard_target(tab_id, session_id, turn);
    app.emit_to("main", OPEN_DASHBOARD_EVENT, target).map_err(|error| error.to_string())?;
    show_main_window(&app);
    Ok(true)
}

#[tauri::command]
pub fn reveal_main_window(app: AppHandle) -> Result<(), String> {
    let app_handle = app.clone();
    app.run_on_main_thread(move || {
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            recenter_if_offscreen(&window);
        }
    })
    .map_err(|e| e.to_string())
}

/// Label prefix for every non-main window. It has to stay in sync with the
/// capability glob in `capabilities/default.json` (`"mycmux-w*"`): a window
/// whose label falls outside that glob gets zero permissions, so every
/// `invoke` from it fails silently-ish (see the child boot probe in App.tsx).
pub const CHILD_WINDOW_LABEL_PREFIX: &str = "mycmux-w";

const CHILD_WINDOW_DEFAULT_WIDTH: f64 = 1200.0;
const CHILD_WINDOW_DEFAULT_HEIGHT: f64 = 800.0;
const CHILD_WINDOW_MIN_WIDTH: f64 = 600.0;
const CHILD_WINDOW_MIN_HEIGHT: f64 = 400.0;

/// Deterministic, reused child-window labels: `mycmux-w1`, `mycmux-w2`, … and
/// always the *lowest free* index. Reuse (rather than a monotonic counter)
/// keeps `WindowConfig.id` stable across restarts once Phase 3d persists window
/// layout, and keeps the label set small enough to reason about.
///
/// Pure so it can be unit-tested without a Tauri app handle.
pub fn next_child_window_label(existing: &[String]) -> String {
    next_child_window_label_avoiding_reserved(existing, &HashSet::new())
}

fn next_child_window_label_avoiding_reserved(
    existing: &[String],
    reserved: &HashSet<String>,
) -> String {
    let used: HashSet<u32> = existing
        .iter()
        .chain(reserved.iter())
        .filter_map(|label| child_window_index(label))
        .collect();

    let mut candidate = 1u32;
    while used.contains(&candidate) {
        candidate += 1;
    }
    format!("{CHILD_WINDOW_LABEL_PREFIX}{candidate}")
}

/// `mycmux-w7` → `Some(7)`; anything else (including `main`, `mycmux-w`,
/// `mycmux-w0`, `mycmux-w07`, `mycmux-w1x`) → `None`. Only canonical decimal
/// indices count as taken, so a hand-crafted label can never wedge the
/// allocator.
fn child_window_index(label: &str) -> Option<u32> {
    let rest = label.strip_prefix(CHILD_WINDOW_LABEL_PREFIX)?;
    if rest.is_empty() || rest.starts_with('0') || !rest.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    rest.parse::<u32>().ok().filter(|index| *index >= 1)
}

/// A caller-supplied label must stay inside the capability glob, otherwise the
/// new window would come up permission-less.
pub fn is_valid_child_window_label(label: &str) -> bool {
    child_window_index(label).is_some()
}

/// Grace period before Rust force-reveals a child window the frontend never
/// revealed itself. Long enough for a normal boot (frontend shows itself after
/// first paint), short enough that a broken window is not invisible for long.
const CHILD_WINDOW_REVEAL_FALLBACK_MS: u64 = 6000;

fn schedule_child_window_reveal_fallback(
    app: AppHandle, label: String, restored: bool, native_restore: bool,
) {
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(
            CHILD_WINDOW_REVEAL_FALLBACK_MS,
        ));
        let Some(window) = app.get_window(&label) else {
            return; // closed in the meantime
        };
        if window.is_visible().unwrap_or(true) {
            return; // frontend revealed it normally
        }
        crate::diag_warn!(
            "window",
            "child window {label} never revealed itself — forcing show (capability issue?)"
        );
        #[cfg(target_os = "windows")]
        if native_restore {
            let posted = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Some(window) = posted.get_window(&label) {
                    let _ = crate::tearout::reveal_restored_fallback(&window);
                }
            });
            return;
        }
        #[cfg(not(target_os = "windows"))]
        let _ = native_restore;
        tauri::async_runtime::spawn(crate::tearout::reveal_ordinary_child(window, !restored));
    });
}

/// Keep a torn-out window fully on the monitor it was dropped on. Dropping near
/// the right or bottom edge is the normal way to detach, and without this the
/// window opens half off-screen with its title band out of reach.
///
/// Pure geometry so the clamp itself is unit-tested (`clamp_window_origin`).
pub fn clamp_window_origin(
    monitor: (f64, f64, f64, f64),
    origin: (f64, f64),
    size: (f64, f64),
) -> (f64, f64) {
    let (mx, my, mw, mh) = monitor;
    let max_x = (mx + mw - size.0).max(mx);
    let max_y = (my + mh - size.1).max(my);
    (origin.0.clamp(mx, max_x), origin.1.clamp(my, max_y))
}

fn clamp_to_monitor<R: tauri::Runtime>(
    window: &tauri::Window<R>,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> (f64, f64) {
    // The drop point decides the monitor; falling back to the window's current
    // one keeps a multi-monitor drop on the screen the user dropped it on.
    let monitor = window
        .app_handle()
        .monitor_from_point(x, y)
        .ok()
        .flatten()
        .or_else(|| window.current_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return (x, y);
    };
    let scale = monitor.scale_factor();
    let position = monitor.position().to_logical::<f64>(scale);
    let size = monitor.size().to_logical::<f64>(scale);
    clamp_window_origin(
        (position.x, position.y, size.width, size.height),
        (x, y),
        (width, height),
    )
}

/// Outcome of label allocation: either the label is free and the caller must
/// build the window, or a window already carries it and was revealed instead.
#[derive(Debug)]
pub enum ResolvedChildWindow {
    New(ChildWindowLabelReservation),
    Existing(String),
}

/// Per-app reservations, shared with the asynchronous construction task.
#[derive(Default)]
pub(crate) struct ChildWindowLabelReservations {
    reserved: Arc<Mutex<HashSet<String>>>,
    quit_started: std::sync::atomic::AtomicBool,
}

impl ChildWindowLabelReservations {
    pub(crate) fn stop_for_quit(&self) {
        let _reservation = self.reserved.lock().unwrap_or_else(|error| error.into_inner());
        self.quit_started.store(true, std::sync::atomic::Ordering::Relaxed);
    }

    pub(crate) fn resume_after_quit_cancel(&self) {
        let _reservation = self.reserved.lock().unwrap_or_else(|error| error.into_inner());
        self.quit_started.store(false, std::sync::atomic::Ordering::Relaxed);
    }

    pub(crate) fn quit_targets(&self, live: impl FnOnce() -> Vec<String>) -> (HashSet<String>, bool) {
        let reserved = self.reserved.lock().unwrap_or_else(|error| error.into_inner());
        // Quit accumulates participants across polls, including any failed build we let through.
        let windows = live().into_iter()
            .filter(|label| !reserved.contains(label))
            .filter(|label| label == "main" || is_valid_child_window_label(label))
            .collect();
        (windows, !reserved.is_empty())
    }

    pub(crate) fn resolve(
        &self,
        live_labels: impl FnOnce() -> Vec<String>,
        requested: Option<String>,
    ) -> Result<ResolvedChildWindow, String> {
        if let Some(label) = requested.as_deref() {
            if !is_valid_child_window_label(label) {
                return Err(format!(
                    "invalid child window label {label:?} (must be {CHILD_WINDOW_LABEL_PREFIX}<n>)"
                ));
            }
        }
        let mut reserved = self.reserved.lock()
            .map_err(|_| "Child window label reservations are poisoned".to_string())?;
        if self.quit_started.load(std::sync::atomic::Ordering::Relaxed) {
            return Err("Application is preparing to quit".into());
        }
        // Snapshot the in-memory window map under the same lock as allocation.
        // A build cannot release its reservation between this snapshot and insert.
        let existing = live_labels();
        let label = match requested {
            Some(label) if existing.contains(&label) => {
                return Ok(ResolvedChildWindow::Existing(label));
            }
            Some(label) if reserved.contains(&label) => {
                return Err(format!("Child window {label} is still being created"));
            }
            Some(label) => label,
            None => next_child_window_label_avoiding_reserved(&existing, &reserved),
        };
        reserved.insert(label.clone());
        Ok(ResolvedChildWindow::New(ChildWindowLabelReservation {
            label,
            reserved: Arc::clone(&self.reserved),
            restored_decoration: None,
            restored_native: None,
            restored_maximized: None,
            creation_failed: None,
            workspace_creation: None,
        }))
    }
}

/// Dropping a build task releases its label, including scheduling/build failures.
pub struct ChildWindowLabelReservation {
    label: String,
    reserved: Arc<Mutex<HashSet<String>>>,
    restored_decoration: Option<bool>,
    restored_native: Option<bool>,
    restored_maximized: Option<bool>,
    creation_failed: Option<Box<dyn FnOnce() + Send>>,
    workspace_creation: Option<(String, Arc<std::sync::atomic::AtomicBool>)>,
}

impl std::fmt::Debug for ChildWindowLabelReservation {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.debug_struct("ChildWindowLabelReservation").field("label", &self.label).finish_non_exhaustive()
    }
}

impl ChildWindowLabelReservation {
    pub(crate) fn track_workspace_creation(
        &mut self, id: String, active: Arc<std::sync::atomic::AtomicBool>,
    ) {
        self.workspace_creation = Some((id, active));
    }

    pub(crate) fn on_creation_failed(&mut self, callback: impl FnOnce() + Send + 'static) {
        self.creation_failed = Some(Box::new(callback));
    }

    pub(crate) fn label(&self) -> &str {
        &self.label
    }
}

impl Drop for ChildWindowLabelReservation {
    fn drop(&mut self) {
        if let Some(notify) = self.creation_failed.take() {
            notify();
        }
        self.reserved.lock().unwrap_or_else(|error| error.into_inner())
            .remove(&self.label);
    }
}

/// Labels whose window failed to be created. The runtime only logs that failure: `build` still
/// succeeds, Tauri keeps the label for the rest of the run and no Destroyed event ever follows.
static UNBUILT_WINDOWS: Mutex<BTreeSet<String>> = Mutex::new(BTreeSet::new());

fn unbuilt_windows() -> std::sync::MutexGuard<'static, BTreeSet<String>> {
    UNBUILT_WINDOWS.lock().unwrap_or_else(|error| error.into_inner())
}

/// Main thread only: elsewhere this waits for the event loop.
fn has_native_window(window: &tauri::Window) -> bool {
    window.scale_factor().is_ok()
}

/// Call on the main thread right after `build`, which has run the creation by then.
pub(crate) fn require_native_window(window: &tauri::Window) -> Result<(), String> {
    if has_native_window(window) {
        return Ok(());
    }
    unbuilt_windows().insert(window.label().to_owned());
    Err(format!("the native window {} was not created", window.label()))
}

fn without_unbuilt(labels: impl Iterator<Item = String>, unbuilt: &BTreeSet<String>) -> Vec<String> {
    labels.filter(|label| !unbuilt.contains(label)).collect()
}

/// Every OS window counts, including windows with web panes or previews.
pub(crate) fn all_window_labels(app: &AppHandle) -> Vec<String> {
    without_unbuilt(app.windows().into_keys(), &unbuilt_windows())
}

#[tauri::command]
pub fn live_window_labels(window: tauri::Window) -> Vec<String> {
    all_window_labels(window.app_handle())
}

#[tauri::command]
pub fn window_input_composition(window: tauri::Window, active: bool) {
    #[cfg(windows)]
    window.state::<crate::tearout::TearoutState>().set_composing(window.label(), active);
    #[cfg(not(windows))]
    let _ = (window, active);
}

pub(crate) fn window_exists(app: &AppHandle, label: &str) -> bool {
    app.get_window(label).is_some() && !unbuilt_windows().contains(label)
}

/// Tauri refuses a label it still lists, so a failed one is skipped, also when it was asked for by name.
fn resolve_window_label(app: &AppHandle, label: Option<String>) -> Result<ResolvedChildWindow, String> {
    let label = label.filter(|label| !unbuilt_windows().contains(label));
    app.state::<AppState>().window_registry.child_window_labels
        .resolve(|| app.windows().into_keys().collect(), label)
}

/// Resolve the label a new child window should take: the caller's request
/// (validated against the capability glob) or the lowest free index.
pub fn resolve_child_window_label(
    app: &AppHandle,
    label: Option<String>,
) -> Result<ResolvedChildWindow, String> {
    let resolved = resolve_window_label(app, label)?;
    // Only explicit labels can resolve to an existing window. UI calls happen
    // after the reservation lock is released to avoid event-loop reentrancy.
    if let ResolvedChildWindow::Existing(label) = &resolved {
        if let Some(window) = app.get_window(label) {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
    Ok(resolved)
}

/// Restoration reserves a label without revealing or focusing a ready spare.
pub(crate) fn reserve_child_window_label(
    app: &AppHandle,
    label: Option<String>,
) -> Result<ResolvedChildWindow, String> {
    resolve_window_label(app, label)
}

type WorkArea = (f64, f64, f64, f64);

#[derive(Clone, Copy)]
enum SavedWindowKind {
    Main,
    Child,
    Native,
}

impl SavedWindowKind {
    fn child(native: bool) -> Self {
        if native { Self::Native } else { Self::Child }
    }

    fn minimum(self) -> (f64, f64) {
        match self {
            Self::Main => (400.0, 300.0),
            Self::Child => (CHILD_WINDOW_MIN_WIDTH, CHILD_WINDOW_MIN_HEIGHT),
            Self::Native => (240.0, 160.0),
        }
    }
}

// Keep the primary first for a monitor that has been disconnected.
fn work_areas(app: &AppHandle) -> Vec<WorkArea> {
    let mut monitors = app.available_monitors().unwrap_or_default();
    if let Ok(Some(primary)) = app.primary_monitor() {
        monitors.retain(|m| m.position() != primary.position());
        monitors.insert(0, primary);
    }
    monitors.into_iter().filter_map(|monitor| {
        let work = monitor.work_area();
        let scale = monitor.scale_factor();
        let pos = work.position.to_logical::<f64>(scale);
        let size = work.size.to_logical::<f64>(scale);
        (size.width > 0.0 && size.height > 0.0).then_some((pos.x, pos.y, size.width, size.height))
    }).collect()
}

// Win32 parks iconic windows at (-32000, -32000) in physical pixels.
// The saved coordinates have already been divided by the old display scale.
pub(super) fn minimized_origin(x: f64, y: f64) -> bool {
    (-32001.0..=-8000.0).contains(&x) && (x - y).abs() <= 1.0
}

#[derive(Clone, Copy, Default)]
struct FrameInsets {
    outer: (f64, f64),
    shadow_origin: Option<(f64, f64)>,
}

impl FrameInsets {
    fn measured(width: u32, height: u32, scale: f64, windows_shadow: bool) -> Self {
        // In tao's borderless Windows frame the sides and bottom are equal.
        // Compute the remaining top inset in physical pixels before scaling.
        let side = width / 2;
        Self {
            outer: (width as f64 / scale, height as f64 / scale),
            shadow_origin: windows_shadow.then_some((
                side as f64 / scale, height.saturating_sub(side) as f64 / scale,
            )),
        }
    }
}

fn frame_insets(window: &tauri::Window) -> FrameInsets {
    let (Ok(outer), Ok(inner), Ok(scale)) = (window.outer_size(), window.inner_size(), window.scale_factor())
        else { return FrameInsets::default(); };
    FrameInsets::measured(
        outer.width.saturating_sub(inner.width), outer.height.saturating_sub(inner.height), scale,
        cfg!(target_os = "windows") && !window.is_decorated().unwrap_or(true),
    )
}

// The saved origin is outer, but the saved size is the client's.
fn fit_saved_size(
    mut frame: WindowFrameConfig, kind: SavedWindowKind, areas: &[WorkArea], insets: FrameInsets,
) -> (WindowFrameConfig, Option<WorkArea>) {
    let minimum = kind.minimum();
    let (left, top) = insets.shadow_origin.unwrap_or_default();
    let (visible_x, visible_y) = (frame.x + left, frame.y + top);
    let screen = areas.iter().copied().find(|&(x, y, w, h)|
        visible_x >= x && visible_y >= y && visible_x < x + w && visible_y < y + h);
    let invalid = !frame.width.is_finite() || !frame.height.is_finite()
        || frame.width < minimum.0 || frame.height < minimum.1
        || !frame.x.is_finite() || !frame.y.is_finite()
        || (screen.is_none() && minimized_origin(frame.x, frame.y));
    if invalid {
        (frame.width, frame.height) = match kind {
            SavedWindowKind::Native => (720.0, 520.0),
            _ => (CHILD_WINDOW_DEFAULT_WIDTH, CHILD_WINDOW_DEFAULT_HEIGHT),
        };
        let (x, y, ..) = areas.first().copied().unwrap_or_default();
        frame.x = x + 120.0;
        frame.y = y + 80.0;
    }
    // The invisible top-left resize border can land on another monitor.
    if !invalid && areas.iter().any(|&(x, y, w, h)| {
        frame.x < x && frame.y < y && frame.x >= x - 8.0 && frame.y >= y - 8.0
            && (frame.x + frame.width + insets.outer.0 - (x + w)).abs() <= 8.0
            && (frame.y + frame.height + insets.outer.1 - (y + h)).abs() <= 8.0
    }) {
        return (frame, None);
    }
    let overlap = |&(x, y, w, h): &WorkArea| {
        let width = (visible_x + frame.width).min(x + w) - visible_x.max(x);
        let height = (visible_y + frame.height).min(y + h) - visible_y.max(y);
        width.max(0.0) * height.max(0.0)
    };
    let target = if invalid {
        areas.first().copied()
    } else {
        screen.or_else(|| areas.iter().filter(|a| overlap(a) > 0.0)
            .max_by(|a, b| overlap(a).total_cmp(&overlap(b))).copied())
            .or_else(|| areas.first().copied())
    };
    let Some((x, y, w, h)) = target else { return (frame, None); };
    let available = if insets.shadow_origin.is_some() { (w, h) }
        else { ((w - insets.outer.0).max(1.0), (h - insets.outer.1).max(1.0)) };
    frame.width = frame.width.min(available.0);
    frame.height = frame.height.min(available.1);
    // Keep set_position in outer coordinates, including at the right and bottom edges.
    (frame, Some((x - left, y - top, available.0, available.1)))
}

fn clamp_saved_window_origin(frame: &WindowFrameConfig, work: Option<WorkArea>) -> (f64, f64) {
    let origin = (frame.x, frame.y);
    work.map_or(origin, |area| clamp_window_origin(area, origin, (frame.width, frame.height)))
}

fn fit_window(
    window: &tauri::Window, frame: WindowFrameConfig, kind: SavedWindowKind, areas: &[WorkArea],
) -> (WindowFrameConfig, Option<WorkArea>) {
    let (frame, work) = fit_saved_size(frame, kind, areas, frame_insets(window));
    let (w, h) = kind.minimum();
    if frame.width < w || frame.height < h {
        let _ = window.set_min_size(Some(tauri::LogicalSize::new(frame.width.min(w), frame.height.min(h))));
    }
    (frame, work)
}

fn child_frame(x: Option<f64>, y: Option<f64>, width: Option<f64>, height: Option<f64>) -> WindowFrameConfig {
    WindowFrameConfig {
        x: x.unwrap_or(120.0), y: y.unwrap_or(80.0),
        width: width.unwrap_or(CHILD_WINDOW_DEFAULT_WIDTH),
        height: height.unwrap_or(CHILD_WINDOW_DEFAULT_HEIGHT),
    }
}

/// Reused native spares need the saved inner size as well as the outer origin.
pub(crate) fn restore_child_window_frame(
    app: &AppHandle, label: &str, x: Option<f64>, y: Option<f64>,
    width: Option<f64>, height: Option<f64>, decorated: Option<bool>, native: bool, maximized: Option<bool>,
) {
    let Some(window) = app.get_window(label) else { return; };
    if maximized.is_none() {
        if let Some(decorated) = decorated {
            let _ = window.set_decorations(decorated);
        }
    }
    let (frame, work) = fit_window(&window, child_frame(x, y, width, height),
        SavedWindowKind::child(native), &work_areas(app));
    if maximized.is_none() {
        let _ = window.set_size(tauri::LogicalSize::new(frame.width, frame.height));
    }
    let (x, y) = clamp_saved_window_origin(&frame, work);
    #[cfg(target_os = "windows")]
    if let Some(maximized) = maximized {
        let _ = crate::tearout::restore_native_frame(&window, x, y, frame.width, frame.height, maximized);
        return;
    }
    let _ = window.set_position(tauri::LogicalPosition::new(x, y));
    let _ = window.show();
}

/// Post the actual window construction to the main thread (tao forbids
/// building windows off it on Windows/macOS). Fire-and-forget by design: like
/// `reveal_main_window`, blocking on the result from a sync command would
/// deadlock the very event loop that has to run the closure.
///
/// The hop through a worker thread is what makes that posting real. Both
/// callers are sync commands (the allowlist in
/// `tests/test_command_sync_contract.py` names them), so they already run on
/// the main thread, and wry's `run_on_main_thread` executes inline when it is
/// called from there. Building a webview inline means creating it inside the WebView2
/// IPC callback: `build()` then waits for the controller while the message
/// loop it needs is still inside our call stack, so the app freezes with an
/// empty, invisible window on screen (reproduced twice on a test machine,
/// 2026-09-11). Handing the closure to a thread makes `run_on_main_thread`
/// post a user event that the event loop runs after the command returns.
///
/// Shared by `open_child_window` (Phase 3a dev hook) and
/// `open_workspace_window` (Phase 3b tear-out) so both windows get identical
/// chrome, the reveal fallback and the merge-back-on-destroy hook.
pub fn spawn_child_window(
    app: &AppHandle,
    reservation: ChildWindowLabelReservation,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    let mut reservation = reservation;
    let restored_decoration = reservation.restored_decoration;
    let restored_native = reservation.restored_native.unwrap_or(false);
    let restored_maximized = reservation.restored_maximized.unwrap_or(false);
    crate::perf_timeline::mark("window.spawn.request", Some(reservation.label()));
    let app_handle = app.clone();
    let build_label = reservation.label().to_string();
    let post_handle = app.clone();
    std::thread::Builder::new().spawn(move || {
        let posted = post_handle.run_on_main_thread(move || {
            if reservation.workspace_creation.as_ref().is_some_and(|(_, active)|
                !active.load(std::sync::atomic::Ordering::Acquire)
            ) {
                return;
            }
            let areas = restored_decoration.map(|_| work_areas(&app_handle));
            let initial = areas.as_ref().map(|areas| {
                let (mut frame, work) = fit_saved_size(child_frame(x, y, width, height),
                    SavedWindowKind::child(restored_native), areas, FrameInsets::default());
                (frame.x, frame.y) = clamp_saved_window_origin(&frame, work);
                frame
            });
            let mut builder = tauri::WebviewWindowBuilder::new(
                &app_handle,
                &build_label,
                tauri::WebviewUrl::default(),
            )
            .title("mycmux")
            // macOS: a decorated window, so the Accessibility API reports a
            // standard window that window managers (Magnet and the like) can
            // move and resize. Elsewhere the in-app TitleBar keeps drawing the
            // controls on an undecorated window, as the main window does.
            .decorations(cfg!(target_os = "macos"))
            .resizable(true)
            // Revealed by the frontend after first paint (App.tsx), mirroring the
            // main window's hidden-until-ready startup.
            .visible(false)
            .min_inner_size(CHILD_WINDOW_MIN_WIDTH, CHILD_WINDOW_MIN_HEIGHT)
            .inner_size(
                initial.as_ref().map(|frame| frame.width).or(width).unwrap_or(CHILD_WINDOW_DEFAULT_WIDTH),
                initial.as_ref().map(|frame| frame.height).or(height).unwrap_or(CHILD_WINDOW_DEFAULT_HEIGHT),
            );

            // Saved ownership only: live/new child construction keeps its defaults.
            if let Some(decorated) = restored_decoration {
                builder = builder.decorations(decorated);
                // Only restored Windows native windows use the marker-free path.
                #[cfg(target_os = "windows")]
                { builder = builder.focused(restored_native); }
                #[cfg(not(target_os = "windows"))]
                { builder = builder.focused(false); }
                if restored_native { builder = builder.min_inner_size(240.0, 160.0); }
                builder = builder.initialization_script(if !restored_native {
                    "window.__MYCMUX_RESTORED_WINDOW__ = true;"
                } else {
                    "window.__MYCMUX_RESTORED_WINDOW__ = true; window.__MYCMUX_TEAROUT_WINDOW__ = true;"
                });
            }

            // The same Overlay title bar as the main window
            // (tauri.macos.conf.json), so the native bar never doubles the
            // in-app one.
            #[cfg(target_os = "macos")]
            {
                builder = builder
                    .focused(false)
                    .title_bar_style(tauri::TitleBarStyle::Overlay)
                    .hidden_title(true);
            }

            if let Some(frame) = &initial {
                builder = builder.position(frame.x, frame.y);
            } else if let (Some(x), Some(y)) = (x, y) {
                builder = builder.position(x, y);
            }

            if let Some((id, _)) = reservation.workspace_creation.as_ref() {
                app_handle.state::<crate::tearout::TearoutState>().wait_for_receiver(&build_label, id);
                let js_id = serde_json::Value::String(id.clone()).to_string();
                builder = builder.initialization_script(format!(
                    "window.__MYCMUX_WORKSPACE_CREATION_ID__ = {js_id};"
                ));
            }
            let state = app_handle.state::<AppState>();
            let publication_id = state.window_registry.register_fragment_publisher(&build_label);
            let builder = builder.initialization_script(format!(
                "window.__MYCMUX_LAYOUT_PUBLICATION_ID__ = {publication_id:?};"
            ));
            let creation_start = std::time::Instant::now();
            let built = crate::tearout::build_hidden_window(&app_handle, builder);
            crate::watchdog::record_webview_creation(
                &build_label, &build_label, creation_start.elapsed(), built.is_ok(),
            );
            match built {
                Ok(window) => {
                    reservation.creation_failed = None;
                    #[cfg(windows)]
                    crate::watchdog::register_process_failed(window.as_ref());
                    #[cfg(target_os = "macos")]
                    crate::watchdog::register_mac_process_failed(window.as_ref());
                    crate::perf_timeline::mark("window.child.built", Some(&build_label));
                    // Restate size and position in explicit logical units now that
                    // the window knows which monitor (and scale factor) it is on.
                    // The builder applies them before that is settled, which on a
                    // 150% display produced a window of the wrong size in the wrong
                    // place: 720x520 asked, 585x696 measured (2026-09-12).
                    let raw = child_frame(x, y, width, height);
                    if let Some(areas) = areas {
                        let (frame, work) = fit_window(&window.as_ref().window(), raw,
                            SavedWindowKind::child(restored_native), &areas);
                        let _ = window.set_size(tauri::LogicalSize::new(frame.width, frame.height));
                        let (x, y) = clamp_saved_window_origin(&frame, work);
                        let _ = window.set_position(tauri::LogicalPosition::new(x, y));
                    } else {
                        let _ = window.set_size(tauri::LogicalSize::new(raw.width, raw.height));
                        if let (Some(x), Some(y)) = (x, y) {
                            let (x, y) = clamp_to_monitor(&window.as_ref().window(), x, y, raw.width, raw.height);
                            let _ = window.set_position(tauri::LogicalPosition::new(x, y));
                        }
                    }
                    #[cfg(target_os = "windows")]
                    if !restored_native {
                        let _ = crate::tearout::watch_normal_insets(&window.as_ref().window());
                    }
                    #[cfg(target_os = "windows")]
                    if restored_decoration.is_some() && restored_native {
                        // First paint will reveal directly in the saved state.
                        let _ = crate::tearout::prepare_restored_window(&window.as_ref().window(), restored_maximized);
                    }
                    #[cfg(not(target_os = "windows"))]
                    let _ = restored_maximized;
                    // Per-window taskbar button needs its own icon (mirrors lib.rs
                    // doing this for "main").
                    if let Some(icon) = app_handle.default_window_icon().cloned() {
                        let _ = window.set_icon(icon);
                    }
                    // Safety net for the failure mode the JS boot probe exists to
                    // report: if the capability glob ever stops covering this
                    // label, the frontend cannot show its own window either (that
                    // is an IPC call too), and the hard error UI would render into
                    // a window nobody can see. Reveal it from Rust if the frontend
                    // has not done so itself.
                    schedule_child_window_reveal_fallback(
                        app_handle.clone(), build_label.clone(), restored_decoration.is_some(),
                        restored_decoration.is_some() && restored_native,
                    );


                }
                Err(err) => {
                    app_handle.state::<crate::tearout::TearoutState>().forget_receiver(&build_label);
                    state.window_registry.unregister_fragment_publisher(&build_label);
                    crate::diag_warn!("window", "failed to open child window {build_label}: {err}");
                }
            }
            // Failure returns this label's pending adoption before reusing its slot.
            drop(reservation);
        });
        if let Err(err) = posted {
            crate::diag_warn!("window", "failed to schedule child window creation: {err}");
        }
    }).map_err(|error| error.to_string())?;
    Ok(())
}

/// Saved native windows keep their original chrome and skip startup focus.
pub(crate) fn spawn_child_window_with_restore(
    app: &AppHandle, mut reservation: ChildWindowLabelReservation,
    x: Option<f64>, y: Option<f64>, width: Option<f64>, height: Option<f64>,
    restored_decoration: Option<bool>, restored_native: Option<bool>, restored_maximized: Option<bool>,
) -> Result<(), String> {
    reservation.restored_decoration = restored_decoration;
    reservation.restored_native = restored_native;
    reservation.restored_maximized = restored_maximized;
    spawn_child_window(app, reservation, x, y, width, height)
}

/// Phase 3a: open an additional app window. It boots the same frontend bundle;
/// every main-window-only singleton (persistence, socket handling, quit path,
/// updater) is gated behind `isMainWindow()` on the JS side.
///
/// Sync + `run_on_main_thread` mirrors `reveal_main_window`: the command body
/// itself only allocates a label (cheap, no blocking work — see
/// `tests/test_command_sync_contract.py`), and the actual window construction
/// is posted to the main thread.
#[tauri::command]
pub fn open_child_window(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app: AppHandle,
    label: Option<String>,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    match resolve_child_window_label(&app, label)? {
        ResolvedChildWindow::Existing(label) => Ok(label),
        ResolvedChildWindow::New(reservation) => {
            let label = reservation.label().to_string();
            spawn_child_window(&app, reservation, x, y, width, height)?;
            Ok(label)
        }
    }
}

/// Window closure, explicit exit/restart and native loop termination share cleanup.
pub fn handle_app_run_event(app: &AppHandle, event: tauri::RunEvent) {
    // WM_ENDSESSION destroys tao's loop and arrives here as RunEvent::Exit.
    // No disk I/O, hook reply wait or ConPTY destruction runs in this callback.
    static CLEANUP: std::sync::OnceLock<crate::shutdown::Cleanup> = std::sync::OnceLock::new();
    let exiting = matches!(&event, tauri::RunEvent::Exit);
    let _trial_exit;
    let (live_windows, code) = match event {
        tauri::RunEvent::WindowEvent { event: tauri::WindowEvent::CloseRequested { api, .. }, .. } => {
            if super::quit::close_after_browser_exit(app) {
                api.prevent_close();
            }
            return;
        }
        tauri::RunEvent::ExitRequested { code, api, .. } => {
            #[cfg(feature = "e2e")]
            if app.try_state::<crate::agent_wire_probe::RunLoopTrace>()
                .is_some_and(|trace| trace.hold_restart(code, &api))
            {
                return;
            }
            // A label without a window must not keep the process alive with nothing on the screen.
            let live_windows = app.windows().values().filter(|window| has_native_window(window)).count();
            if code.is_none() && live_windows != 0 {
                api.prevent_exit();
                return;
            }
            let Ok(lease) = crate::agent_wire::reserve_native_implicit_exit(app, code, &api) else {
                return;
            };
            _trial_exit = lease;
            (live_windows, code)
        }
        // Native termination (including macOS Cmd+Q) may skip ExitRequested.
        // The shared latch also makes Exit after ExitRequested harmless.
        tauri::RunEvent::Exit => (0, Some(0)),
        // Finder Open With and files delivered during app launch.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Opened { urls } => {
            crate::open_with::queue_opened_urls(app, &urls);
            return;
        }
        // Clicking the Dock icon with every window closed: on macOS the app
        // keeps running with no window (closing the main window hides it), so
        // this is how the user asks for it back.
        #[cfg(target_os = "macos")]
        tauri::RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            if !has_visible_windows {
                show_main_window(app);
            }
            return;
        }
        _ => return,
    };
    let state = app.state::<AppState>();
    if state.window_registry.begin_shutdown(live_windows, code) {
        #[cfg(feature = "e2e")]
        if let Some(trace) = app.try_state::<crate::agent_wire_probe::RunLoopTrace>() {
            trace.cleanup_started();
        }
        state.session_state_store.stop_quiet_worker();
        let worker_app = app.clone();
        match crate::shutdown::Cleanup::start(crate::shutdown::SHUTDOWN_BUDGET, move |deadline| {
            let state = worker_app.state::<AppState>();
            let setup_tokens = worker_app.state::<Arc<crate::cli_accounts::setup_token::SetupTokenRegistry>>();
            setup_tokens.close_for_exit();
            // The phone server: only its pipe is closed here (it starts finishing by
            // itself); it is waited for at the very end, within what is left of the budget.
            worker_app.state::<Arc<crate::pocket_server::PocketRuntime>>().close_pipe_for_exit();
            let wait_for_marks = crate::session_state::seat_worker::save_at_exit(deadline);
            #[cfg(target_os = "macos")]
            crate::settings_flush::flush_at_exit(&worker_app, deadline);
            crate::commands::quit::fill_in_unsaved_workspaces(&worker_app, deadline);
            wait_for_marks();
            worker_app.state::<Arc<crate::pocket_server::PocketRuntime>>().unpublish_for_exit(deadline);
            crate::db::storage::record_run_closed(&worker_app);
            if std::time::Instant::now() < deadline {
                if let Some(dir) = state.scrollback_dir.get() {
                    if let Err(error) = state.session_manager.flush_all_scrollbacks(dir) {
                        crate::diag_warn!("scrollback", "shutdown flush failed: {error}");
                    }
                }
            }
            if std::time::Instant::now() < deadline { state.session_manager.kill_all(); }
            if std::time::Instant::now() < deadline { state.hook_service.revoke_all(); }
            if std::time::Instant::now() < deadline {
                if setup_tokens.wait_idle(deadline) == crate::cli_accounts::setup_token::SetupShutdown::TimedOut {
                    crate::diag_warn!("shutdown", "setup-token shutdown timed out");
                }
            }
            // Last: see the phone server out, but only for as long as the budget allows
            // (Windows: its job object ends it even if the budget is already spent).
            worker_app.state::<Arc<crate::pocket_server::PocketRuntime>>().see_out_for_exit(deadline);
        }) {
            Ok(cleanup) => { let _ = CLEANUP.set(cleanup); }
            Err(error) => crate::watchdog::log_with_memory(format!("[shutdown] {error}")),
        }
    }
    // Explicit exit/updater restart is never vetoed. Keep the process alive
    // only until this single deadline so the already-started worker can finish.
    if exiting {
        if let Some(cleanup) = CLEANUP.get() {
            if !cleanup.wait() {
                crate::watchdog::log_with_memory("[shutdown] cleanup budget exhausted".into());
            }
        }
    }
}

#[tauri::command]
pub fn quit_app(app: AppHandle) -> Result<(), String> {
    if !all_window_labels(&app).is_empty() {
        return Err("Cannot quit while a window is still alive".to_string());
    }
    let _trial_exit = crate::agent_wire::reserve_native_quit(&app)?;
    // Cleanup is centralized in the runtime exit hook, including this path.
    app.exit(0);
    Ok(())
}

pub const WINDOW_DRAG_EVENT: &str = "mycmux://window-drag";

/// A cursor position sampled while the window manager is moving a window.
#[derive(Clone, serde::Serialize)]
pub struct WindowDragSample {
    /// Screen position in logical pixels, the space PointerEvent.screenX uses.
    pub x: f64,
    pub y: f64,
    /// The button came up: the move is over and any drop can be committed.
    pub done: bool,
}

/// Follows the cursor while the window manager moves a window.
///
/// Handing the move to the OS is the only way the edge snap is the real one —
/// an app cannot reproduce Windows' own, and a hand-rolled imitation reads as
/// wrong however closely it is tuned. But once the OS owns the drag no pointer
/// events reach the page, so the app goes blind and cannot tell that a
/// detached window is being dropped back into the main one.
///
/// Chromium settles this the same way: it runs the OS move loop for the tab
/// tear-out window and polls the cursor alongside it to drive its own merge
/// preview. This is that poll.
///
/// Returns whether the poll is running. Where it is not, the caller keeps
/// moving the window from pointer events as it always did: that loses the OS
/// snap, but keeps the drop-back-into-the-main-window gesture, which is the
/// worse of the two to lose.
#[tauri::command]
pub async fn watch_window_drag(window: tauri::Window) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    {
        let scale = window.scale_factor().map_err(|error| error.to_string())?;
        // ponytail: a 16ms poll, which is what the preview needs to keep up.
        // A WM_MOVING hook would be event-driven but needs a subclassed window
        // proc, and tao owns that.
        std::thread::spawn(move || loop {
            let mut point = POINT::default();
            let read = unsafe { GetCursorPos(&mut point) }.is_ok();
            let held = unsafe { GetAsyncKeyState(i32::from(VK_LBUTTON.0)) } as u16 & 0x8000 != 0;
            if read {
                let _ = window.emit(
                    WINDOW_DRAG_EVENT,
                    WindowDragSample {
                        x: f64::from(point.x) / scale,
                        y: f64::from(point.y) / scale,
                        done: !held,
                    },
                );
            }
            if !held {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(16));
        });
        return Ok(true);
    }
    #[cfg(not(target_os = "windows"))]
    {
        // ponytail: no cursor poll on macOS - it needs Core Graphics, which is
        // not a dependency here yet. Until it is, the page keeps moving the
        // window itself there.
        let _ = window;
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_window_that_was_never_created_is_left_out_of_every_list() {
        let labels = || ["main", "mycmux-w1", "mycmux-w2"].into_iter().map(str::to_owned);
        let none = BTreeSet::new();
        assert_eq!(without_unbuilt(labels(), &none).len(), 3);
        let unbuilt = BTreeSet::from(["mycmux-w1".to_owned()]);
        assert_eq!(without_unbuilt(labels(), &unbuilt), ["main", "mycmux-w2"]);
        // Tauri still lists the failed label, so it is never handed out again.
        let used = ["main", "mycmux-w1"].map(str::to_owned);
        assert_eq!(next_child_window_label(&used), "mycmux-w2");
    }

    #[test]
    fn quit_waits_for_construction_without_ever_adding_a_failed_window() {
        let reservations = ChildWindowLabelReservations::default();
        let label = "mycmux-w1".to_owned();
        let main = HashSet::from(["main".to_owned()]);
        let registered = || vec!["main".to_owned(), label.clone()];
        for succeeds in [false, true] {
            let reservation = reserve(&reservations, &[], Some(&label));
            let (mut waiting, pending) = reservations.quit_targets(registered);
            assert!(pending);
            assert_eq!(waiting, main);
            drop(reservation);
            let (ready, pending) = reservations.quit_targets(|| {
                if succeeds { registered() } else { vec!["main".to_owned()] }
            });
            waiting.extend(ready);
            assert!(!pending);
            assert_eq!(waiting.contains(&label), succeeds);
        }
    }

    #[test]
    fn primary_focus_requires_the_calling_windows_primary_webview() {
        assert!(!may_focus_primary("mycmux-w2", "mycmux-w2", "main"));
        assert!(!may_focus_primary("web-pane-browser", "main", "main"));
        assert!(!may_focus_primary("main", "mycmux-w2", "main"));
        assert!(may_focus_primary("main", "main", "main"));
    }

    #[test]
    fn the_idle_spare_never_becomes_the_window_that_saves_the_layout() {
        assert!(!may_lead("mycmux-w3", Some("mycmux-w3")));
        assert!(may_lead("mycmux-w2", Some("mycmux-w3")));
        // Taken by a tear-out, it is a window like any other.
        assert!(may_lead("mycmux-w3", None));
    }

    #[test]
    fn dashboard_focus_accepts_only_application_window_labels() {
        for label in ["main", "mycmux-w1", "mycmux-w42"] {
            assert!(valid_focus_window_label(label));
        }
        for label in ["mycmux-w0", "mycmux-w01", "mycmux-w1x", "web-1", ""] {
            assert!(!valid_focus_window_label(label));
        }
    }

    #[test]
    fn dashboard_target_validation_discards_invalid_requests() {
        let target = sanitize_dashboard_target(Some("t".repeat(256)), Some("s".into()), Some("latest".into()));
        assert_eq!(target.tab_id.as_ref().unwrap().len(), 256);
        assert_eq!(target.session_id.as_deref(), Some("s"));
        assert_eq!(target.turn.as_deref(), Some("latest"));
        assert_eq!(sanitize_dashboard_target(Some("t".repeat(257)), None, None), DashboardTarget::default());
        assert_eq!(sanitize_dashboard_target(None, Some("s".repeat(257)), None), DashboardTarget::default());
        assert_eq!(sanitize_dashboard_target(Some("t".into()), None, Some("oldest".into())), DashboardTarget::default());
    }

    fn labels(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    fn reserve(
        allocator: &ChildWindowLabelReservations,
        live: &[String],
        requested: Option<&str>,
    ) -> ChildWindowLabelReservation {
        match allocator.resolve(|| live.to_vec(), requested.map(str::to_string)).unwrap() {
            ResolvedChildWindow::New(reservation) => reservation,
            ResolvedChildWindow::Existing(label) => panic!("unexpected existing window {label}"),
        }
    }

    #[test]
    fn allocation_avoids_both_live_and_reserved_labels() {
        let live = labels(&["main", "mycmux-w1", "mycmux-w3"]);
        let reserved = labels(&["mycmux-w2", "mycmux-w5"]).into_iter().collect();
        assert_eq!(next_child_window_label_avoiding_reserved(&live, &reserved), "mycmux-w4");
    }

    #[test]
    fn allocation_counts_a_web_pane_window_missing_from_the_webview_list() {
        let webview_labels = labels(&["main"]);
        let all_os_labels = labels(&["main", "mycmux-w1"]);
        assert_eq!(next_child_window_label(&webview_labels), "mycmux-w1");
        let allocator = ChildWindowLabelReservations::default();
        let reservation = reserve(&allocator, &all_os_labels, None);
        assert_eq!(reservation.label(), "mycmux-w2");
    }

    #[test]
    fn l3_85_native_creation_reports_failure_before_releasing_the_label() {
        let source = include_str!("window.rs");
        let body = source.split_once("pub fn spawn_child_window(").unwrap().1
            .split_once("pub(crate) fn spawn_child_window_with_restore(").unwrap().0;
        let outcome = body.find("match built").unwrap();
        let release = body.find("drop(reservation)").unwrap();
        assert!(outcome < release, "a replacement could already own the failed window's adoption queue");
    }

    #[test]
    fn l3_85_a_failed_reservation_notifies_while_it_still_owns_the_label() {
        let labels = ChildWindowLabelReservations::default();
        let ResolvedChildWindow::New(mut failed) =
            labels.resolve(Vec::new, Some("mycmux-w1".to_string())).unwrap()
        else {
            panic!("expected a reservation for a new window");
        };
        let still_reserved = Arc::clone(&failed.reserved);
        let notified = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let callback = Arc::clone(&notified);
        failed.on_creation_failed(move || {
            assert!(still_reserved.lock().unwrap().contains("mycmux-w1"));
            callback.store(true, std::sync::atomic::Ordering::SeqCst);
        });
        drop(failed);
        assert!(notified.load(std::sync::atomic::Ordering::SeqCst));
        assert!(!labels.reserved.lock().unwrap().contains("mycmux-w1"));
    }

    #[test]
    fn dropping_a_failed_build_reservation_makes_its_label_reusable() {
        let allocator = ChildWindowLabelReservations::default();
        let failed_build = reserve(&allocator, &[], None);
        let other_build = reserve(&allocator, &[], None);
        assert_eq!(failed_build.label(), "mycmux-w1");
        assert_eq!(other_build.label(), "mycmux-w2");
        drop(failed_build);
        assert_eq!(reserve(&allocator, &[], None).label(), "mycmux-w1");
    }

    #[test]
    fn a_successful_build_stays_taken_after_its_reservation_is_released() {
        let allocator = ChildWindowLabelReservations::default();
        let built = reserve(&allocator, &[], None);
        let live = vec![built.label().to_string()];
        drop(built);
        assert_eq!(reserve(&allocator, &live, None).label(), "mycmux-w2");
    }

    #[test]
    fn a_dropped_main_thread_task_releases_its_reservation() {
        let allocator = ChildWindowLabelReservations::default();
        let reservation = reserve(&allocator, &[], None);
        let task = move || drop(reservation);
        // A failed main-thread post drops the closure without executing it.
        drop(task);
        assert_eq!(reserve(&allocator, &[], None).label(), "mycmux-w1");
    }

    #[test]
    fn concurrent_requests_reserve_distinct_labels_before_either_window_exists() {
        let allocator = Arc::new(ChildWindowLabelReservations::default());
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads: Vec<_> = (0..2).map(|_| {
            let allocator = Arc::clone(&allocator);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                reserve(&allocator, &[], None)
            })
        }).collect();
        // Retain both guards until after joining, so neither slot is freed early.
        let reservations: Vec<_> = threads.into_iter().map(|thread| thread.join().unwrap()).collect();
        let mut selected: Vec<_> = reservations.iter().map(|guard| guard.label()).collect();
        selected.sort();
        assert_eq!(selected, ["mycmux-w1", "mycmux-w2"]);
    }

    #[test]
    fn only_an_explicit_label_can_resolve_to_an_existing_window() {
        let allocator = ChildWindowLabelReservations::default();
        let live = labels(&["main", "mycmux-w1"]);
        assert!(matches!(
            allocator.resolve(|| live.clone(), Some("mycmux-w1".to_string())).unwrap(),
            ResolvedChildWindow::Existing(label) if label == "mycmux-w1"
        ));
        assert_eq!(reserve(&allocator, &live, None).label(), "mycmux-w2");
    }

    #[test]
    fn an_explicit_in_flight_label_cannot_start_a_second_build() {
        let allocator = ChildWindowLabelReservations::default();
        let first = reserve(&allocator, &[], Some("mycmux-w1"));
        assert!(allocator.resolve(|| vec![], Some("mycmux-w1".to_string())).is_err());
        assert_eq!(reserve(&allocator, &[], None).label(), "mycmux-w2");
        drop(first);
        assert_eq!(reserve(&allocator, &[], Some("mycmux-w1")).label(), "mycmux-w1");
    }

    #[test]
    fn a_drop_near_the_edge_still_opens_on_screen() {
        let monitor = (0.0, 0.0, 1707.0, 1067.0);
        let size = (720.0, 520.0);
        // Inside the monitor the drop point is used as-is.
        assert_eq!(clamp_window_origin(monitor, (300.0, 200.0), size), (300.0, 200.0));
        // Past the right/bottom edge the window slides back into view.
        assert_eq!(clamp_window_origin(monitor, (1576.0, 900.0), size), (987.0, 547.0));
        // Negative coordinates land back at the monitor origin.
        assert_eq!(clamp_window_origin(monitor, (-200.0, -50.0), size), (0.0, 0.0));
        // A second monitor to the right keeps its own origin.
        assert_eq!(
            clamp_window_origin((1707.0, 0.0, 1707.0, 1067.0), (3500.0, 10.0), size),
            (2694.0, 10.0),
        );
    }

    fn frame(x: f64, y: f64, width: f64, height: f64) -> WindowFrameConfig {
        WindowFrameConfig { x, y, width, height }
    }

    fn fitted(
        saved: WindowFrameConfig, kind: SavedWindowKind, areas: &[WorkArea], border: (f64, f64),
    ) -> WindowFrameConfig {
        fitted_with_insets(saved, kind, areas, FrameInsets { outer: border, shadow_origin: None })
    }

    fn fitted_with_insets(
        saved: WindowFrameConfig, kind: SavedWindowKind, areas: &[WorkArea], insets: FrameInsets,
    ) -> WindowFrameConfig {
        let (mut restored, work) = fit_saved_size(saved, kind, areas, insets);
        (restored.x, restored.y) = clamp_saved_window_origin(&restored, work);
        restored
    }

    #[test]
    fn every_saved_window_keeps_its_exact_frame_inside_either_work_area() {
        let displays = [(0.0, 30.0, 1440.0, 840.0), (-1920.0, 0.0, 1920.0, 1032.0)];
        for kind in [SavedWindowKind::Main, SavedWindowKind::Child, SavedWindowKind::Native] {
            for saved in [frame(80.0, 40.0, 920.0, 610.0), frame(-1420.5, 30.5, 820.5, 400.5),
                          frame(0.0, 30.0, 1424.0, 808.0)] {
                assert_eq!(fitted(saved.clone(), kind, &displays, (16.0, 32.0)), saved);
            }
        }
        let small = frame(70.0, 80.0, 300.0, 200.0);
        assert_eq!(fitted(small.clone(), SavedWindowKind::Native, &displays, (0.0, 0.0)), small);
    }

    #[test]
    fn work_area_excludes_the_taskbar_and_the_outer_window_frame() {
        let displays = [(40.0, 24.0, 1200.0, 720.0)];
        for kind in [SavedWindowKind::Main, SavedWindowKind::Child, SavedWindowKind::Native] {
            let large = frame(120.0, 80.0, 1900.0, 1024.0);
            assert_eq!(fitted(large, kind, &displays, (16.0, 32.0)), frame(40.0, 24.0, 1184.0, 688.0));
            let partial = frame(600.0, 500.0, 720.0, 520.0);
            assert_eq!(fitted(partial, kind, &displays, (0.0, 0.0)), frame(520.0, 224.0, 720.0, 520.0));
            let tiny_screen = [(0.0, 20.0, 520.0, 300.0)];
            assert_eq!(fitted(frame(0.0, 20.0, 850.0, 600.0), kind, &tiny_screen, (16.0, 32.0)),
                frame(0.0, 20.0, 504.0, 268.0));
            assert_eq!(fitted(frame(0.0, 0.0, 850.0, 600.0), kind, &tiny_screen, (0.0, 0.0)),
                frame(0.0, 20.0, 520.0, 300.0));
        }
    }

    #[test]
    fn an_invisible_maximized_border_does_not_move_or_resize_the_window() {
        let displays = [(0.0, 0.0, 1920.0, 1032.0)];
        for (saved, border) in [
            (frame(-8.0, -8.0, 1920.0, 1032.0), (16.0, 16.0)),
            (frame(-8.0, -8.0, 1920.0, 1032.0), (0.0, 0.0)),
            (frame(-8.0, -8.0, 1936.0, 1048.0), (0.0, 0.0)),
        ] {
            assert_eq!(fitted(saved.clone(), SavedWindowKind::Child, &displays, border), saved);
        }
        let adjacent = [(-1440.0, -40.0, 1440.0, 920.0), displays[0]];
        let saved = frame(-8.0, -8.0, 1920.0, 1032.0);
        assert_eq!(fitted(saved.clone(), SavedWindowKind::Child, &adjacent, (16.0, 16.0)), saved);
        assert_eq!(fitted_with_insets(saved.clone(), SavedWindowKind::Child, &adjacent,
            FrameInsets::measured(16, 9, 1.0, true)), saved);
    }

    #[test]
    fn windows_snap_and_bottom_edges_keep_their_exact_outer_origin_and_inner_size() {
        // Only the invisible border is on the monitor to the left.
        let areas = [(-1440.0, -40.0, 1440.0, 920.0), (0.0, 0.0, 1920.0, 1032.0)];
        for kind in [SavedWindowKind::Main, SavedWindowKind::Child, SavedWindowKind::Native] {
            for (height, y) in [(9, -1.0), (8, 0.0)] {
                let shadow = FrameInsets::measured(16, height, 1.0, true);
                for saved in [
                    frame(-8.0, y, 960.0, 1032.0),
                    frame(952.0, y, 960.0, 1032.0),
                    frame(400.0, 432.0 + y, 900.0, 600.0),
                ] {
                    assert_eq!(fitted_with_insets(saved.clone(), kind, &areas, shadow), saved);
                }
            }
        }
    }

    #[test]
    fn only_the_measured_shadow_can_extend_beyond_the_work_area() {
        let areas = [(0.0, 0.0, 1920.0, 1032.0)];
        let shadow = FrameInsets::measured(16, 9, 1.0, true);
        let child = SavedWindowKind::Child;
        let saved = frame(-8.0, -8.0, 900.0, 600.0);
        assert_eq!(fitted_with_insets(saved.clone(), child, &areas, shadow), frame(-8.0, -1.0, 900.0, 600.0));
        assert_eq!(fitted(saved, child, &areas, (0.0, 0.0)), frame(0.0, 0.0, 900.0, 600.0));
        assert_eq!(fitted_with_insets(frame(1020.0, 432.0, 900.0, 600.0), child, &areas, shadow),
            frame(1012.0, 431.0, 900.0, 600.0));
        assert_eq!(fitted_with_insets(frame(60.0, 50.0, 2500.0, 1300.0), child, &areas, shadow),
            frame(-8.0, -1.0, 1920.0, 1032.0));
        let scaled = FrameInsets::measured(26, 15, 1.5, true);
        let saved = frame(-13.0 / 1.5, -2.0 / 1.5, 960.0, 1032.0);
        assert_eq!(fitted_with_insets(saved.clone(), child, &areas, scaled), saved);
    }

    #[test]
    fn old_icon_positions_and_tiny_frames_use_defaults_on_the_primary() {
        let areas = [(40.0, 20.0, 1600.0, 1000.0), (-1920.0, 0.0, 1920.0, 1032.0)];
        for kind in [SavedWindowKind::Main, SavedWindowKind::Child, SavedWindowKind::Native] {
            for bad in [
                frame(-32000.0, -32000.0, 960.0, 600.0),
                frame(-32000.0 / 1.5, -32000.0 / 1.5, 960.0, 600.0),
                frame(-900.0, 40.0, 160.0, 28.0),
                frame(-900.0, 40.0, 860.0, kind.minimum().1 - 1.0),
                frame(-900.0, 40.0, kind.minimum().0 - 1.0, 590.0),
            ] {
                let expected = match kind {
                    SavedWindowKind::Native => frame(160.0, 100.0, 720.0, 520.0),
                    _ => frame(160.0, 100.0, 1200.0, 800.0),
                };
                assert_eq!(fitted(bad, kind, &areas, (0.0, 0.0)), expected);
            }
        }
    }

    #[test]
    fn unplugged_monitor_reuses_the_size_on_the_primary_unless_too_large() {
        let areas = [(0.0, 32.0, 1366.0, 700.0), (-1920.0, 0.0, 1920.0, 1032.0)];
        for kind in [SavedWindowKind::Main, SavedWindowKind::Child, SavedWindowKind::Native] {
            assert_eq!(fitted(frame(2020.0, 90.0, 816.0, 600.0), kind, &areas, (0.0, 0.0)),
                frame(550.0, 90.0, 816.0, 600.0));
            assert_eq!(fitted(frame(2020.0, 90.0, 1800.0, 960.0), kind, &areas, (0.0, 0.0)),
                frame(0.0, 32.0, 1366.0, 700.0));
        }
    }

    #[test]
    fn main_state_uses_physical_coordinates_and_leaves_maximization_to_the_plugin() {
        let mut state = serde_json::json!({
            "x": 220, "y": 160, "width": 1620, "height": 1300, "maximized": false, "fullscreen": false,
        });
        assert_eq!(main_frame_from_state(&state, 2.0), Some(frame(110.0, 80.0, 810.0, 650.0)));
        state["x"] = (-32000).into();
        state["y"] = (-32000).into();
        let saved = main_frame_from_state(&state, 2.0).unwrap();
        assert_eq!(fitted(saved, SavedWindowKind::Main, &[(0.0, 20.0, 1440.0, 850.0)], (0.0, 0.0)),
            frame(120.0, 70.0, 1200.0, 800.0));
        state["maximized"] = true.into();
        assert_eq!(main_frame_from_state(&state, 2.0), None);
        state["maximized"] = false.into();
        state["fullscreen"] = true.into();
        assert_eq!(main_frame_from_state(&state, 2.0), None);
    }

    #[test]
    fn a_window_larger_than_the_monitor_pins_to_its_origin() {
        let monitor = (0.0, 0.0, 600.0, 400.0);
        assert_eq!(clamp_window_origin(monitor, (200.0, 200.0), (1200.0, 800.0)), (0.0, 0.0));
    }

    #[test]
    fn first_child_window_label_is_w1() {
        assert_eq!(next_child_window_label(&[]), "mycmux-w1");
        assert_eq!(next_child_window_label(&labels(&["main"])), "mycmux-w1");
    }

    #[test]
    fn allocation_walks_up_from_one() {
        assert_eq!(
            next_child_window_label(&labels(&["main", "mycmux-w1"])),
            "mycmux-w2"
        );
        assert_eq!(
            next_child_window_label(&labels(&["main", "mycmux-w1", "mycmux-w2"])),
            "mycmux-w3"
        );
    }

    #[test]
    fn labels_are_reused_at_the_lowest_free_index() {
        // w1 was closed — the next window takes its slot back instead of
        // growing the counter forever.
        assert_eq!(
            next_child_window_label(&labels(&["main", "mycmux-w2", "mycmux-w3"])),
            "mycmux-w1"
        );
        assert_eq!(
            next_child_window_label(&labels(&["main", "mycmux-w1", "mycmux-w3"])),
            "mycmux-w2"
        );
    }

    #[test]
    fn ordering_does_not_matter() {
        assert_eq!(
            next_child_window_label(&labels(&["mycmux-w3", "mycmux-w1", "main", "mycmux-w2"])),
            "mycmux-w4"
        );
    }

    #[test]
    fn malformed_labels_never_wedge_the_allocator() {
        assert_eq!(
            next_child_window_label(&labels(&[
                "mycmux-w",
                "mycmux-w0",
                "mycmux-w01",
                "mycmux-w1x",
                "mycmux-wa",
                "devtools",
            ])),
            "mycmux-w1"
        );
    }

    #[test]
    fn only_canonical_child_labels_are_accepted_from_callers() {
        assert!(is_valid_child_window_label("mycmux-w1"));
        assert!(is_valid_child_window_label("mycmux-w42"));
        assert!(!is_valid_child_window_label("main"));
        assert!(!is_valid_child_window_label("mycmux-w"));
        assert!(!is_valid_child_window_label("mycmux-w0"));
        assert!(!is_valid_child_window_label("mycmux-w01"));
        assert!(!is_valid_child_window_label("mycmux-w1x"));
        assert!(!is_valid_child_window_label("other-w1"));
    }

    #[test]
    fn child_labels_stay_inside_the_capability_glob() {
        // capabilities/default.json: "windows": ["main", "mycmux-w*"]
        for existing in [
            vec![],
            labels(&["mycmux-w1"]),
            labels(&["mycmux-w1", "mycmux-w2"]),
        ] {
            let label = next_child_window_label(&existing);
            assert!(label.starts_with(CHILD_WINDOW_LABEL_PREFIX), "{label}");
            assert!(is_valid_child_window_label(&label), "{label}");
        }
    }
    #[test]
    fn a_window_inside_the_only_monitor_is_left_alone() {
        let monitors = [(0, 0, 1920, 1080)];
        assert!(rect_overlaps_any_monitor((100, 80, 1500, 980), &monitors));
    }

    #[test]
    fn a_window_one_screen_to_the_left_overlaps_nothing() {
        // What unplugging a second display leaves behind: the window keeps the
        // old monitor's origin, which no remaining monitor covers.
        let monitors = [(0, 0, 1920, 1080)];
        assert!(!rect_overlaps_any_monitor((-1920, 0, 0, 1080), &monitors));
    }

    #[test]
    fn the_same_rect_is_reachable_while_that_display_is_still_attached() {
        // The distinction the check has to make, and the one that caught out a
        // reading of the Mac on 2026-09-10: those coordinates look stranded
        // until the second monitor at the same origin is counted.
        let monitors = [(0, 0, 1920, 1080), (-1920, 0, 0, 1080)];
        assert!(rect_overlaps_any_monitor((-1920, 0, 0, 1080), &monitors));
    }

    #[test]
    fn a_window_half_off_an_edge_still_counts_as_reachable() {
        // Partly visible is still draggable, so it must not be recentred: doing
        // so would yank windows the operator deliberately parked at an edge.
        let monitors = [(0, 0, 1920, 1080)];
        assert!(rect_overlaps_any_monitor((-200, 0, 1000, 900), &monitors));
    }

    #[test]
    fn a_window_on_a_second_monitor_is_reachable() {
        let monitors = [(0, 0, 1920, 1080), (1920, 0, 3840, 1080)];
        assert!(rect_overlaps_any_monitor((2000, 100, 3000, 900), &monitors));
    }

    #[test]
    fn touching_edges_do_not_count_as_overlap() {
        // Half-open rectangles: a window whose right edge is the monitor's left
        // edge shows nothing at all.
        let monitors = [(0, 0, 1920, 1080)];
        assert!(!rect_overlaps_any_monitor((-800, 0, 0, 600), &monitors));
    }

    #[test]
    fn no_monitors_means_no_claim_either_way() {
        assert!(!rect_overlaps_any_monitor((0, 0, 100, 100), &[]));
    }
}

#[cfg(test)]
#[test]
fn int_fix4_management_focus_checks_the_generation_before_native_restore() {
    let registry = crate::window_registry::WindowRegistry::new();
    let label = "mycmux-w1";
    let old = registry.register_fragment_publisher(label);
    assert!(registry.set_account_management_ready(label, Some(&old), 0, 1, Some("opened".into())));
    let target = registry.tab_index("main").into_iter().next().unwrap().account_management_subscription.unwrap();
    registry.unregister_fragment_publisher(label);
    let successor = registry.register_fragment_publisher(label);
    assert!(registry.set_account_management_ready(label, Some(&successor), 0, 1, Some("successor".into())));
    let replacement = registry.tab_index("main").into_iter().next().unwrap().account_management_subscription.unwrap();
    assert_ne!(target, replacement);
    assert_eq!(
        management_focus_destination(&registry, label, &target, || -> Option<()> {
            panic!("must not obtain the successor's native handle")
        }),
        Err("window_generation_mismatch")
    );
    assert_eq!(
        management_focus_destination(&registry, label, &replacement, || Some("successor-handle")),
        Ok("successor-handle")
    );
    let replaced_mark = crate::window_registry::WindowAccountManagementSubscription {
        publication_id: successor, subscription_id: target.subscription_id,
    };
    assert_eq!(
        management_focus_destination(&registry, label, &replaced_mark, || -> Option<()> {
            panic!("must not obtain a handle for a replaced subscription")
        }),
        Err("window_generation_mismatch")
    );
}

#[cfg(test)]
#[test]
fn int_fix4_native_main_reveal_is_independent_of_management_restore_errors() {
    use std::cell::RefCell;
    for (minimized, expected) in [
        (Err(()), &["show", "focus"][..]),
        (Ok(false), &["show", "focus"][..]),
        (Ok(true), &["unminimize", "show", "focus"][..]),
    ] {
        let calls = RefCell::new(Vec::new());
        restore_main_window_for_activation(
            || minimized,
            || calls.borrow_mut().push("unminimize"),
            || calls.borrow_mut().push("show"),
            || calls.borrow_mut().push("focus"),
        );
        assert_eq!(calls.into_inner(), expected);
    }
}
