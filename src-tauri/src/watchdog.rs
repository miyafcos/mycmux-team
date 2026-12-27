//! Freeze diagnostics. The UI callbacks only stamp atomics or enqueue a line;
//! the dedicated thread owns RAM sampling and disk I/O. Each layer has at most
//! one outstanding probe, including while that layer is stalled.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

mod reconnect;
mod recovery_heap;
mod reload_preparation;
mod unresponsive;
use reload_preparation::{Preparation, Refusal};
use recovery_heap::RecoveryHeapSample;
use reconnect::{RecentStaleAcks, ReconnectDecision, ReloadRequest, TerminalReconnects};

static CLOCK: OnceLock<Instant> = OnceLock::new();
static LOG_QUEUE: OnceLock<SyncSender<(String, u64)>> = OnceLock::new();
static DROPPED_LOG_LINES: AtomicU64 = AtomicU64::new(0);
static FAILURES: OnceLock<SyncSender<RendererFailure>> = OnceLock::new();
static MAIN_CREATION: OnceLock<Instant> = OnceLock::new();
static RENDERERS: OnceLock<Mutex<RendererWatches>> = OnceLock::new();
static TERMINAL_RECONNECTS: OnceLock<Mutex<HashMap<String, TerminalReconnects>>> = OnceLock::new();
static STALE_ACK_DROPS: OnceLock<Mutex<RecentStaleAcks>> = OnceLock::new();
static MANUAL_RELOADS: OnceLock<SyncSender<ManualReload>> = OnceLock::new();

fn clock_ms() -> u64 {
    CLOCK.get_or_init(Instant::now).elapsed().as_millis() as u64
}

// Renderer silence measures awake time. Sleep does not consume a heartbeat deadline.
#[cfg(windows)]
fn renderer_clock_ms() -> u64 {
    #[link(name = "kernel32")]
    extern "system" {
        fn QueryUnbiasedInterruptTime(unbiased_time: *mut u64) -> i32;
    }
    let mut ticks = 0;
    // SAFETY: Windows writes one u64 to this valid out parameter.
    if unsafe { QueryUnbiasedInterruptTime(&mut ticks) } != 0 {
        ticks / 10_000
    } else {
        clock_ms()
    }
}

#[cfg(target_os = "macos")]
fn renderer_clock_ms() -> u64 {
    let mut now = libc::timespec { tv_sec: 0, tv_nsec: 0 };
    // SAFETY: this writes to the supplied timespec for a supported clock.
    if unsafe { libc::clock_gettime(libc::CLOCK_UPTIME_RAW, &mut now) } == 0 {
        now.tv_sec as u64 * 1_000 + now.tv_nsec as u64 / 1_000_000
    } else {
        clock_ms()
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
fn renderer_clock_ms() -> u64 {
    clock_ms()
}

/// Milliseconds the PC has been awake. Does not move when its clock is set.
#[allow(dead_code)] // For the thread that decides the seats.
pub(crate) fn awake_ms() -> u64 {
    renderer_clock_ms()
}

/// The same clock for what the screen times itself, such as how long a tab has been quiet.
#[tauri::command]
pub async fn get_awake_ms() -> u64 {
    awake_ms()
}

fn renderers() -> &'static Mutex<RendererWatches> {
    RENDERERS.get_or_init(|| Mutex::new(RendererWatches::default()))
}

/// Nonblocking even on a WebView2 callback. The queue is bounded so diagnostic
/// failures cannot create an unbounded backlog during a freeze.
fn format_with_memory(line: &str, ram: &str) -> String {
    if let Some((prefix, metadata)) = line.split_once(" |diag-meta| ") {
        format!("{prefix} free_ram_mib={ram} {metadata}")
    } else { format!("{line} free_ram_mib={ram}") }
}

fn enqueue_log_with_drop_count(queue: &SyncSender<(String, u64)>, dropped: &AtomicU64, line: String) {
    let count = dropped.swap(0, Ordering::Relaxed);
    let line = (line, count);
    if queue.try_send(line).is_err() {
        dropped.fetch_add(count.saturating_add(1), Ordering::Relaxed);
    }
}

pub(crate) fn log_with_memory(line: String) {
    if let Some(queue) = LOG_QUEUE.get() {
        enqueue_log_with_drop_count(queue, &DROPPED_LOG_LINES, line);
    }
}

const RELOAD_WINDOW_MS: u64 = 600_000;
const RELOAD_SPACING_MS: u64 = 60_000;
const MANUAL_RELOAD_SPACING_MS: u64 = 10_000;
const MAX_RELOADS: usize = 3;
const RECONNECT_CLUSTER: i32 = -100;
const RENDERER_SILENT: i32 = -101;

struct RendererFailure {
    webview: String,
    kind: i32,
    at_ms: u64,
}

fn enqueue_failure(webview: String, kind: i32) -> bool {
    FAILURES.get().is_some_and(|queue| queue.try_send(RendererFailure { webview, kind, at_ms: renderer_clock_ms() }).is_ok())
}

fn terminal_reconnects() -> std::sync::MutexGuard<'static, HashMap<String, TerminalReconnects>> {
    TERMINAL_RECONNECTS.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner())
}

fn stale_ack_drops() -> std::sync::MutexGuard<'static, RecentStaleAcks> {
    STALE_ACK_DROPS.get_or_init(Mutex::default).lock().unwrap_or_else(|p| p.into_inner())
}

pub(crate) fn note_stale_ack_drop(session: &str) {
    stale_ack_drops().record(renderer_clock_ms(), session);
}

pub(crate) fn admit_terminal_reconnect(webview: &str, session: &str) -> Result<(), String> {
    let (now_ms, stale_acks) = {
        let drops = stale_ack_drops();
        let now_ms = renderer_clock_ms();
        (now_ms, drops.affect_multiple_terminals(now_ms))
    };
    let mut views = terminal_reconnects();
    let reconnect = views.entry(webview.to_owned()).or_insert_with(|| TerminalReconnects::new(now_ms));
    match reconnect.request(now_ms, session, stale_acks) {
        ReconnectDecision::Attach => Ok(()),
        ReconnectDecision::Reload if !enqueue_failure(webview.to_owned(), RECONNECT_CLUSTER) => {
            // If the watchdog is unavailable, keep the individual recovery usable.
            reconnect.reload_pending = None;
            Ok(())
        }
        ReconnectDecision::Reload | ReconnectDecision::Suppress => Err(reconnect.suppression(now_ms)),
    }
}

pub(crate) fn take_reconnect_notice(label: &str) -> Option<u64> {
    terminal_reconnects().get_mut(label)?.take_pause_notice(renderer_clock_ms())
}

#[tauri::command]
pub async fn resume_terminal_reconnects(window: tauri::Window, until: u64) -> bool {
    terminal_reconnects().get_mut(window.label()).is_some_and(|view| view.resume(until))
}

fn auto_failure_active(label: &str, kind: i32, _now_ms: u64) -> bool {
    match kind {
        RECONNECT_CLUSTER => terminal_reconnects().get(label).is_some_and(|view| view.reload_pending.is_some()),
        // Delayed IPC can hide a responsive page for minutes.
        RENDERER_SILENT => false,
        _ => true,
    }
}

fn recovery_started(label: &str, now_ms: u64, pause_reconnects: bool, lines: &mut Vec<String>) {
    let mut views = terminal_reconnects();
    let reconnect = views.entry(label.to_owned()).or_insert_with(|| TerminalReconnects::new(now_ms));
    reconnect.recovery_started(now_ms);
    if pause_reconnects && reconnect.pause(now_ms) {
        lines.push(format!("[watchdog] terminal reconnects paused webview={label} duration_ms={RELOAD_WINDOW_MS} reason=reload_budget"));
    }
}

fn recovery_gave_up(label: &str) {
    if let Some(view) = terminal_reconnects().get_mut(label) {
        view.reload_pending = None;
    }
}

fn recovery_source(kind: i32) -> &'static str {
    match kind {
        RECONNECT_CLUSTER => "terminal_reconnect_cluster",
        RENDERER_SILENT => "renderer_silent",
        _ => "process_failed",
    }
}

/// Only enqueue from the COM callback: rebuilding a view there can deadlock
/// the window event loop. The watchdog thread dispatches the actual reload.
#[cfg(windows)]
fn queue_renderer_failure(webview: String, kind: i32) {
    if FAILURES.get().is_some() && !enqueue_failure(webview, kind) {
        log_with_memory("[webview2] recovery queue full; reload not scheduled".to_string());
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum RecoveryDecision {
    Reload { attempt: usize, kind: i32 },
    GiveUp { kind: i32 },
}

#[derive(Default)]
pub(crate) struct ReloadBudget {
    attempts: VecDeque<u64>,
    pending: Option<i32>,
    gave_up: bool,
    preparation: Option<(Preparation, Option<ReloadRequest>)>,
}

fn should_replace_failure(pending: Option<i32>, kind: i32) -> bool {
    // A heartbeat can cancel silence, but cannot release a pending terminal cluster.
    kind >= 0 || pending.is_none() || (kind == RECONNECT_CLUSTER && pending == Some(RENDERER_SILENT))
}

impl ReloadBudget {
    pub(crate) fn failed(&mut self, kind: i32) {
        if should_replace_failure(self.pending, kind) {
            self.pending = Some(kind);
        }
    }

    fn expire_attempts(&mut self, now_ms: u64) {
        while self.attempts.front().is_some_and(|at| now_ms.saturating_sub(*at) >= RELOAD_WINDOW_MS) {
            self.attempts.pop_front();
        }
    }

    fn too_soon(&self, now_ms: u64) -> bool {
        self.attempts.back().is_some_and(|at| now_ms.saturating_sub(*at) < RELOAD_SPACING_MS)
    }

    fn take_attempt(&mut self, now_ms: u64) -> usize {
        self.pending = None;
        self.gave_up = false;
        self.attempts.push_back(now_ms);
        self.attempts.len()
    }

    /// A manual reload already rebuilt the view, so a failure waiting for its
    /// delayed retry would only rebuild it a second time. Attempts are untouched.
    fn manual_reload_done(&mut self) {
        self.pending = None;
        self.preparation = None;
    }

    fn discard_inactive(&mut self, active: impl FnOnce(i32) -> bool) {
        if self.pending.is_some_and(|kind| !active(kind)) {
            self.manual_reload_done();
        }
    }

    pub(crate) fn poll(&mut self, now_ms: u64) -> Option<RecoveryDecision> {
        let kind = self.pending?;
        self.expire_attempts(now_ms);
        if self.attempts.len() >= MAX_RELOADS {
            self.pending = None;
            return if std::mem::replace(&mut self.gave_up, true) {
                None
            } else {
                Some(RecoveryDecision::GiveUp { kind })
            };
        }
        if self.too_soon(now_ms) {
            // Keep one pending failure so an early crash gets a delayed retry.
            return None;
        }
        Some(RecoveryDecision::Reload { attempt: self.take_attempt(now_ms), kind })
    }
}

fn reload_renderer<T>(
    registry: Option<&crate::window_registry::WindowRegistry>,
    webview_label: &str,
    window_label: &str,
    reload: impl FnOnce() -> T,
) -> T {
    if webview_label == window_label {
        if let Some(registry) = registry {
            registry.invalidate_account_management_document(window_label);
        }
    }
    reload()
}

/// Do not spend a recovery attempt while the page is flushing or if no fresh
/// confirmation arrives. Embedded Web tabs have no composer or layout publisher.
fn automatic_preparation(
    app: &AppHandle, label: &str, kind: i32, budget: &mut ReloadBudget, now_ms: u64, lines: &mut Vec<String>,
) -> Option<bool> {
    let state = app.try_state::<crate::AppState>();
    let drafts = state.as_ref().map(|s| &s.window_registry.reload_drafts);
    automatic_preparation_with(label, kind, budget, now_ms, lines, drafts, |budget, request| {
        let view = app.get_webview(label)?;
        if renderer_window_label(&view) != label { return Some(Ok(false)); }
        match budget.preparation.as_ref() {
            Some((ticket, _)) => ticket.poll(label, false),
            None => match Preparation::start(app, label, false) {
                Ok(ticket) => { budget.preparation = Some((ticket, request)); None }
                Err(error) => Some(Err(error)),
            },
        }
    }, |payload| { let _ = app.emit("mycmux://reload-held", payload); })
}

fn automatic_preparation_with(
    label: &str, kind: i32, budget: &mut ReloadBudget, now_ms: u64, lines: &mut Vec<String>,
    drafts: Option<&crate::reload_drafts::ReloadDraftStore>,
    prepare: impl FnOnce(&mut ReloadBudget, Option<ReloadRequest>) -> Option<Result<bool, Refusal>>,
    emit: impl FnOnce(serde_json::Value),
) -> Option<bool> {
    let request = terminal_reconnects().get(label).and_then(|view| view.reload_pending);
    if kind == RECONNECT_CLUSTER && request.is_none() { return Some(false); }
    // A previous document's preparation must never decide a newer request.
    if budget.preparation.as_ref().is_some_and(|(_, id)| *id != request) {
        budget.preparation = None;
    }
    if let Some(warn) = drafts.and_then(|store| store.note_deferral(label)) {
        budget.preparation = None;
        lines.push(format!(
            "[watchdog] automatic renderer reload held webview={label} reason=unsaved_drafts layout_reason=not_checked drafts_reason=unsaved_drafts"
        ));
        notify_reload_held(label, warn.then_some(reload_preparation::NO_DRAFT), request, now_ms, emit);
        return if kind == RECONNECT_CLUSTER { Some(false) } else { None };
    }
    budget.expire_attempts(now_ms);
    if budget.attempts.len() >= MAX_RELOADS {
        // poll() reports exhaustion only once, but every waiting document needs its own release.
        if request.is_some() {
            lines.push(format!(
                "[watchdog] automatic renderer reload held webview={label} reason=reload_budget layout_reason=not_checked drafts_reason=not_checked"
            ));
            notify_reload_held(label, None, request, now_ms, emit);
        }
        return Some(true);
    }
    if budget.too_soon(now_ms) { return Some(true); }
    let outcome = prepare(budget, request)?;
    let ticket = budget.preparation.take();
    if let Err(Refusal { message, layout, drafts }) = outcome {
        drop(ticket);
        notify_reload_held(label, Some(message), request, now_ms, emit);
        lines.push(format!("[watchdog] automatic renderer reload held webview={label} reason={message} layout_reason={layout} drafts_reason={drafts}"));
        return Some(false);
    }
    if let Some((mut ticket, _)) = ticket { ticket.navigating(); }
    Some(true)
}

fn notify_reload_held(
    label: &str, reason: Option<&str>, request: Option<ReloadRequest>, now_ms: u64,
    emit: impl FnOnce(serde_json::Value),
) {
    let held = request.filter(|&id| terminal_reconnects().get_mut(label)
        .is_some_and(|view| view.reload_held(id, now_ms)));
    if reason.is_none() && held.is_none() { return; }
    let message = reason.map(|reason| format!("自動再読み込みを見送りました。{reason}")).unwrap_or_default();
    emit(serde_json::json!({
        "label": label, "message": message,
        "documentId": held.map(|id| id.document.to_string()),
        "requestId": held.map(|id| id.request.to_string()),
    }));
}

// The owning window is relevant only to readiness at reload time.
// Recovery budgets use the WebView label.
fn renderer_window_label(view: &tauri::Webview) -> String {
    view.window().label().to_owned()
}

#[derive(Default, Serialize)]
pub(crate) struct ReloadUiResult {
    reloaded: Vec<String>,
    failed: std::collections::BTreeMap<String, String>,
    /// Windows for which the operator explicitly accepted losing unsaved input.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unsaved_drafts: Vec<String>,
}

struct ManualReload {
    window: Option<String>,
    allow_draft_loss: bool,
    allow_silent: bool,
    /// Filled in by the main thread when `window` is omitted: the windows that are
    /// visible and not minimized. Until then the watchdog does not touch the request.
    visible: Option<Vec<String>>,
    reply: tokio::sync::oneshot::Sender<Result<ReloadUiResult, String>>,
}

const NO_VISIBLE_WINDOW: &str = "表示中の窓がありません。--window で指定してください";

fn menu_result(result: &ReloadUiResult, label: &str) -> &'static str {
    if result.reloaded.iter().any(|name| name == label) { return "reloaded"; }
    match result.failed.get(label).map(String::as_str) {
        Some(reason) if reason.starts_with(reload_preparation::NO_DRAFT) => "unsaved",
        Some(reload_preparation::NO_LAYOUT) => "layout",
        Some(reason) if reason.starts_with("renderer reload cooldown:") => "cooldown",
        _ => "failed",
    }
}

#[tauri::command]
pub async fn reload_current_window(window: tauri::Window, allow_draft_loss: bool) -> &'static str {
    // A menu click proves liveness. Never substitute an older in-memory layout.
    let label = window.label();
    match request_reload(Some(label.into()), allow_draft_loss, false).await {
        Ok(result) => menu_result(&result, label),
        Err(_) => "failed",
    }
}

pub(crate) async fn reload_ui(window: Option<String>, allow_draft_loss: bool) -> Result<ReloadUiResult, String> {
    request_reload(window, allow_draft_loss, true).await
}

async fn request_reload(window: Option<String>, allow_draft_loss: bool, allow_silent: bool) -> Result<ReloadUiResult, String> {
    if allow_draft_loss && window.is_none() {
        return Err("書きかけを破棄する場合は --window で対象を指定してください。".into());
    }
    let (reply, response) = tokio::sync::oneshot::channel();
    MANUAL_RELOADS.get().ok_or("renderer watchdog unavailable")?
        .try_send(ManualReload { window, allow_draft_loss, allow_silent, visible: None, reply }).map_err(|_| "renderer reload queue unavailable")?;
    tokio::time::timeout(Duration::from_secs(20), response).await
        .map_err(|_| "renderer reload timed out")?
        .map_err(|_| "renderer watchdog unavailable")?
}

#[derive(Default)]
struct ManualReloadCooldown {
    last_by_window: HashMap<String, u64>,
}

impl ManualReloadCooldown {
    fn admit(&mut self, label: &str, now_ms: u64) -> Result<(), String> {
        self.last_by_window.retain(|_, last| now_ms.saturating_sub(*last) < MANUAL_RELOAD_SPACING_MS);
        if let Some(last) = self.last_by_window.get(label) {
            let remaining = (MANUAL_RELOAD_SPACING_MS - now_ms.saturating_sub(*last)).div_ceil(1000);
            let unit = if remaining == 1 { "second" } else { "seconds" };
            return Err(format!("renderer reload cooldown: try again in {remaining} {unit}"));
        }
        self.last_by_window.insert(label.to_owned(), now_ms);
        Ok(())
    }
}

fn requested_main_webviews<T>(
    requested: Option<String>,
    visible_window_labels: impl FnOnce() -> Vec<String>,
    lookup: impl Fn(&str) -> Option<(T, String)>,
) -> Vec<(String, Option<T>)> {
    let explicit = requested.is_some();
    let mut labels = requested.map_or_else(visible_window_labels, |label| vec![label]);
    labels.sort_unstable();
    labels.into_iter().filter_map(|label| {
        let view = lookup(&label).filter(|(_, owner)| owner == &label).map(|(view, _)| view);
        (explicit || view.is_some()).then_some((label, view))
    }).collect()
}

/// The native visibility getters wait for the main thread, with no deadline. The
/// watchdog thread must never wait on it, so the main thread picks the windows
/// and queues the request again. `reload_ui` gives up waiting for the answer after
/// 20 seconds, which covers a stall.
fn choose_visible_windows_on_main_thread(app: &AppHandle, request: ManualReload) {
    let handle = app.clone();
    // If the event loop is gone the request is dropped with its reply, which the
    // caller reports as an unavailable watchdog.
    let _ = app.run_on_main_thread(move || {
        let visible = handle.windows().into_iter().filter_map(|(label, window)| {
            (window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false))
                .then_some(label)
        }).collect();
        let request = ManualReload { visible: Some(visible), ..request };
        let queued = match MANUAL_RELOADS.get() {
            Some(queue) => queue.try_send(request),
            None => Err(TrySendError::Disconnected(request)),
        };
        if let Err(TrySendError::Full(request) | TrySendError::Disconnected(request)) = queued {
            let _ = request.reply.send(Err("renderer reload queue unavailable".into()));
        }
    });
}

fn note_no_target(result: &mut ReloadUiResult) {
    result.failed.insert("window".into(), NO_VISIBLE_WINDOW.into());
}

enum ManualCheck {
    Challenge(Preparation),
    Backup((String, u64)),
}

struct ManualJob {
    reply: tokio::sync::oneshot::Sender<Result<ReloadUiResult, String>>,
    result: ReloadUiResult,
    allow_draft_loss: bool,
    allow_silent: bool,
    pending: Vec<(String, ManualCheck)>,
}

fn reload_requested_windows(
    app: &AppHandle,
    requests: impl Iterator<Item = ManualReload>,
    jobs: &mut Vec<ManualJob>,
    cooldown: &mut ManualReloadCooldown,
    now_ms: u64,
    lines: &mut Vec<String>,
    frozen: &mut unresponsive::Recovery,
    main_late: bool,
    mut reloaded: impl FnMut(&str),
) {
    for request in requests {
        if request.reply.is_closed() { continue; }
        if request.window.is_none() && request.visible.is_none() {
            choose_visible_windows_on_main_thread(app, request);
            continue;
        }
        let ManualReload { window, visible, allow_draft_loss, allow_silent, reply } = request;
        let mut job = ManualJob { reply, allow_draft_loss, allow_silent, result: ReloadUiResult::default(), pending: Vec::new() };
        let targets = requested_main_webviews(window, || visible.unwrap_or_default(), |label| {
            app.get_webview(label).map(|view| ((), renderer_window_label(&view)))
        });
        if targets.is_empty() { note_no_target(&mut job.result); }
        for (label, view) in targets {
            let ticket = view.ok_or("unknown window label").and_then(|()| {
                if allow_silent {
                    if let Some(document) = frozen.backup_document(&label) {
                        return Ok(ManualCheck::Backup(document));
                    }
                }
                Preparation::start(app, &label, allow_draft_loss).map(ManualCheck::Challenge).map_err(|error| error.message)
            });
            match ticket {
                Ok(ticket) => job.pending.push((label, ticket)),
                Err(reason) => { job.result.failed.insert(label, reason.into()); }
            }
        }
        jobs.push(job);
    }
    // A slow window does not stall sampling or the other windows in the request.
    for mut job in std::mem::take(jobs) {
        if job.reply.is_closed() { continue; }
        job.pending.retain_mut(|(label, ticket)| {
            let state = app.try_state::<crate::AppState>();
            let registry = state.as_ref().map(|state| &state.window_registry);
            let backup = |document: &(String, u64)| {
                let registry = registry.ok_or(reload_preparation::NO_RECEIPT)?;
                frozen.manual_backup(app, registry, label, document, main_late, job.allow_draft_loss)
                    .map(|(page, kind)| (!page.losses.is_empty(), Some((page, kind))))
            };
            let receipt = match ticket {
                ManualCheck::Backup(document) => backup(document),
                ManualCheck::Challenge(probe) => {
                    let Some(result) = probe.poll(label, job.allow_draft_loss) else { return true };
                    let result = result.map_err(|error| error.message);
                    match probe.response() {
                        Some(false) if job.allow_silent && result == Err(reload_preparation::NO_RECEIPT) =>
                            backup(&probe.document),
                        _ => {
                            if probe.response() == Some(true) { frozen.answered(label, &probe.document, now_ms); }
                            result.map(|lost| (lost, None))
                        }
                    }
                }
            };
            let reload = (|| -> Result<(), String> {
                let (lost_draft, fallback) = receipt.map_err(|reason| {
                    if reason == reload_preparation::NO_DRAFT {
                        format!("{reason} 破棄して続けるには reload-ui --window {label} --discard-unsaved-drafts を指定してください。")
                    } else { reason.to_owned() }
                })?;
                let view = app.get_webview(label).ok_or("unknown window label")?;
                if let Some((page, kind)) = &fallback {
                    if matches!(ticket, ManualCheck::Challenge(probe) if probe.response() != Some(false)) {
                        return Err(reload_preparation::NO_RECEIPT.into());
                    }
                    cooldown.admit(label, now_ms)?;
                    let message = unresponsive::notice(*kind, &page.losses);
                    if !registry.is_some_and(|registry| registry.mark_reloading(label, page, message)) {
                        return Err(reload_preparation::NO_LAYOUT.into());
                    }
                } else {
                    cooldown.admit(label, now_ms)?;
                    if let (true, ManualCheck::Challenge(probe)) = (lost_draft, &*ticket) {
                        if !registry.is_some_and(|r| unresponsive::mark_pending_send(r, label, &probe.document)) {
                            return Err(reload_preparation::NO_LAYOUT.into());
                        }
                    }
                }
                recovery_started(label, now_ms, false, lines);
                let result = frozen.reload(registry, label, label, now_ms, fallback, || view.reload());
                lines.push(format!("[watchdog] renderer reload webview={label} source=manual success={}", result.is_ok()));
                result.map_err(|error| error.to_string())?;
                if let ManualCheck::Challenge(probe) = ticket { probe.navigating(); }
                reloaded(label);
                if lost_draft { job.result.unsaved_drafts.push(label.clone()); }
                job.result.reloaded.push(label.clone());
                Ok(())
            })();
            if let Err(error) = reload { job.result.failed.insert(label.clone(), error); }
            false
        });
        if job.pending.is_empty() { let _ = job.reply.send(Ok(job.result)); }
        else { jobs.push(job); }
    }
}

#[cfg(not(target_os = "macos"))]
fn forget_pending_auto_failure(budgets: &mut HashMap<String, ReloadBudget>, label: &str) {
    if let Some(budget) = budgets.get_mut(label) {
        budget.manual_reload_done();
    }
}

#[cfg(not(target_os = "macos"))]
fn recover_renderers(
    app: &AppHandle,
    budgets: &mut HashMap<String, ReloadBudget>,
    frozen: &mut unresponsive::Recovery,
    failures: impl Iterator<Item = RendererFailure>,
    now_ms: u64,
    lines: &mut Vec<String>,
) {
    for failure in failures {
        if !auto_failure_active(&failure.webview, failure.kind, now_ms) { continue; }
        if frozen.capture(app, &failure) {
            forget_pending_auto_failure(budgets, &failure.webview);
            recovery_gave_up(&failure.webview);
            continue;
        }
        if app.get_webview(&failure.webview).is_some() {
            budgets.entry(failure.webview).or_default().failed(failure.kind);
        }
    }
    budgets.retain(|label, _| app.get_webview(label).is_some());
    for (label, budget) in budgets.iter_mut() {
        budget.discard_inactive(|kind| auto_failure_active(label, kind, now_ms));
        let Some(kind) = budget.pending else { continue; };
        match automatic_preparation(app, label, kind, budget, now_ms, lines) {
            None => continue,
            Some(false) => { budget.manual_reload_done(); continue; }
            Some(true) => {}
        }
        match budget.poll(now_ms) {
            Some(RecoveryDecision::Reload { attempt, kind }) => {
                if let Some(webview) = app.get_webview(label) {
                    recovery_started(label, now_ms, attempt >= MAX_RELOADS, lines);
                    // No PTY operation: the reloaded frontend reattaches by ID.
                    let state = app.try_state::<crate::AppState>();
                    let registry = state.as_ref().map(|state| &state.window_registry);
                    let window_label = renderer_window_label(&webview);
                    let result = frozen.reload(registry, webview.label(), &window_label, now_ms, None, || webview.reload());
                    lines.push(format!(
                        "[webview2] renderer reload webview={label} kind={kind} attempt={attempt}/{MAX_RELOADS} success={} error={:?} source={}",
                        result.is_ok(), result.err().map(|error| error.to_string()), recovery_source(kind)
                    ));
                }
            }
            Some(RecoveryDecision::GiveUp { kind }) => {
                lines.push(format!(
                    "[webview2] renderer recovery give up webview={label} kind={kind} limit={MAX_RELOADS}/10min"
                ));
            }
            None => {}
        }
    }
}

pub(crate) fn begin_main_webview_creation() {
    let _ = MAIN_CREATION.set(Instant::now());
}

pub(crate) fn main_webview_created() {
    if let Some(start) = MAIN_CREATION.get() {
        record_webview_creation("main", "main", start.elapsed(), true);
    }
}

fn creation_line(window: &str, webview: &str, elapsed: Duration, success: bool) -> String {
    let warning = if elapsed > Duration::from_secs(10) { " WARN slow creation" } else { "" };
    format!("[webview2] creation window={window} webview={webview} elapsed_ms={} success={success}{warning}", elapsed.as_millis())
}

pub(crate) fn record_webview_creation(window: &str, webview: &str, elapsed: Duration, success: bool) {
    log_with_memory(creation_line(window, webview, elapsed, success));
}

#[derive(Default)]
pub(crate) struct RateLimit {
    last: Option<Instant>,
}

impl RateLimit {
    pub(crate) fn allow_at(&mut self, now: Instant) -> bool {
        if self
            .last
            .is_some_and(|last| now.saturating_duration_since(last) < Duration::from_secs(60))
        {
            return false;
        }
        self.last = Some(now);
        true
    }
}

#[derive(Default)]
pub(crate) struct OutputDropLog {
    since: Option<Instant>,
    reported: bool,
    limit: RateLimit,
}

impl OutputDropLog {
    pub(crate) fn transition(&mut self, dropping: bool, now: Instant) -> Option<String> {
        if dropping {
            if self.since.is_none() {
                self.since = Some(now);
                self.reported = self.limit.allow_at(now);
                if self.reported {
                    return Some("frontend drop enter".to_string());
                }
            }
        } else if let Some(since) = self.since.take() {
            if std::mem::take(&mut self.reported) {
                return Some(format!(
                    "frontend drop exit after_ms={}",
                    now.saturating_duration_since(since).as_millis()
                ));
            }
        }
        None
    }
}

struct DelayWatch {
    threshold_ms: u64,
    announced: bool,
}

impl DelayWatch {
    fn new(threshold_ms: u64) -> Self {
        Self {
            threshold_ms,
            announced: false,
        }
    }

    fn pending(&mut self, layer: &str, delay_ms: u64) -> Option<String> {
        if delay_ms >= self.threshold_ms && !self.announced {
            self.announced = true;
            return Some(format!("[watchdog] {layer} late {delay_ms}ms"));
        }
        None
    }

    fn completed(&mut self, layer: &str, delay_ms: u64) -> Vec<String> {
        let mut lines: Vec<_> = self.pending(layer, delay_ms).into_iter().collect();
        if std::mem::take(&mut self.announced) {
            lines.push(format!("[watchdog] {layer} back after {delay_ms}ms"));
        }
        lines
    }
}

#[derive(Default)]
struct ProbeStamp {
    finished: AtomicBool,
    completed_ms: AtomicU64,
}

impl ProbeStamp {
    fn complete_at(&self, now_ms: u64) {
        self.completed_ms.store(now_ms, Ordering::Release);
        self.finished.store(true, Ordering::Release);
    }

    fn complete(&self) {
        self.complete_at(clock_ms());
    }
}

struct Probe {
    stamp: Arc<ProbeStamp>,
    since_ms: Option<u64>,
    outstanding: bool,
    delay: DelayWatch,
}

impl Probe {
    fn new(threshold_ms: u64) -> Self {
        Self {
            stamp: Arc::new(ProbeStamp::default()),
            since_ms: None,
            outstanding: false,
            delay: DelayWatch::new(threshold_ms),
        }
    }

    fn prepare(&mut self, now_ms: u64) -> Option<Arc<ProbeStamp>> {
        if self.outstanding {
            return None;
        }
        self.outstanding = true;
        self.since_ms.get_or_insert(now_ms);
        Some(self.stamp.clone())
    }

    fn poll(&mut self, layer: &str, now_ms: u64, lines: &mut Vec<String>) {
        let Some(since_ms) = self.since_ms else {
            return;
        };
        if self.stamp.finished.swap(false, Ordering::AcqRel) {
            let delay_ms = self
                .stamp
                .completed_ms
                .load(Ordering::Acquire)
                .saturating_sub(since_ms);
            lines.extend(self.delay.completed(layer, delay_ms));
            self.since_ms = None;
            self.outstanding = false;
        } else if let Some(line) = self.delay.pending(layer, now_ms.saturating_sub(since_ms)) {
            lines.push(line);
        }
    }
}

/// A fixed-schema diagnostic envelope; no terminal strings are accepted as log fields.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TerminalDiagnostic {
    kind: String,
    event: String,
    session: String,
    #[serde(default)]
    numbers: std::collections::BTreeMap<String, u64>,
    requested: Option<String>,
    actual: Option<String>,
    reason: Option<String>,
    stall: Option<String>,
    exception: Option<String>,
    freeze: Option<TerminalFreezeSample>,
    recovery_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TerminalFreezeSample {
    session_id: String,
    heap_used_mib: Option<f64>,
    xterm_count: u32,
    pending_invokes: u32,
    last_long_task_ms: Option<f64>,
    queues: Vec<TerminalQueueSample>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct TerminalQueueSample {
    term: u32,
    bytes: u64,
    batches: u32,
}

impl TerminalFreezeSample {
    fn fields(&self, state: &crate::AppState) -> String {
        let measurement = |value: Option<f64>| value.filter(|value| value.is_finite() && *value >= 0.0)
            .map_or_else(|| "unknown".to_owned(), |value| format!("{value:.1}"));
        const MAX_QUEUE_SAMPLES: usize = 128;
        let mut fields = format!(
            "heap_used_mib={} xterm={} pending_invokes={} last_longtask_ms={} xterm_queues=",
            measurement(self.heap_used_mib), self.xterm_count, self.pending_invokes,
            measurement(self.last_long_task_ms),
        );
        if self.queues.is_empty() { fields.push_str("none"); }
        for (index, queue) in self.queues.iter().take(MAX_QUEUE_SAMPLES).enumerate() {
            use std::fmt::Write;
            if index != 0 { fields.push(','); }
            let _ = write!(fields, "{}:{}/{}", queue.term, queue.bytes, queue.batches);
        }
        if self.queues.len() > MAX_QUEUE_SAMPLES {
            fields.push_str(&format!(" xterm_queues_omitted={}", self.queues.len() - MAX_QUEUE_SAMPLES));
        }
        let native = (self.session_id.len() <= 256).then(|| {
            state.session_manager.frontend_recovery_diagnostic(&self.session_id)
        }).flatten();
        fields.push(' ');
        fields.push_str(native.as_deref().unwrap_or(
            "awaiting_ack_bytes=unknown awaiting_ack_batches=unknown last_ack_age_ms=unknown send_queue_bytes=unknown",
        ));
        fields
    }
}

impl TerminalDiagnostic {
    fn session_label(&self) -> &str {
        if self.session.len() == 8 && self.session.bytes().all(|b| b.is_ascii_hexdigit()) {
            &self.session
        } else { "unknown" }
    }

    fn line(&self, webview: &str) -> Option<String> {
        if !["renderer", "progress", "recovery"].contains(&self.kind.as_str())
            || !["context-loss", "budget-evict", "budget-denied", "dispose-result", "retry", "exhausted",
                "fallback-ready", "stall", "start", "end", "failed", "aborted", "coalesced"].contains(&self.event.as_str()) {
            return None;
        }
        let session = self.session_label();
        let view: String = webview.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(16).collect();
        if self.event == "coalesced" {
            let mut line = format!("[terminal-diagnostic] event=coalesced webview={view} session={session}");
            for (key, value) in &self.numbers {
                if matches!(key.as_str(), "coalesced" | "count_context_loss" | "count_budget_evict"
                    | "count_budget_protected" | "count_budget_dispose_failed"
                    | "count_dispose_result" | "count_dispose_failed" | "count_retry" | "count_exhausted"
                    | "count_fallback_ready" | "count_stall" | "count_start" | "count_end" | "count_failed"
                    | "count_aborted" | "count_window_evicted" | "count_tool_disclosure_evicted"
                    | "count_headless_prompt_mismatch"
                    | "count_exception_error" | "count_exception_type_error"
                    | "count_exception_range_error" | "count_exception_unknown") || ["paint", "manual", "channel"].iter().any(|reason|
                        ["start", "end", "failed", "aborted", "stall"].iter().any(|event|
                            key == &format!("count_{reason}_{event}")))
                {
                    line.push_str(&format!(" {key}={value}"));
                }
            }
            return Some(line);
        }
        let renderer = |value: Option<&str>| match value {
            Some("auto") => "auto", Some("webgl") => "webgl", Some("dom") => "dom", _ => "unknown",
        };
        let reason = match self.reason.as_deref() {
            Some("paint") => "paint", Some("channel") => "channel",
            Some("manual") => "manual", _ => "unknown",
        };
        let exception = match self.exception.as_deref() {
            Some("error") => "error", Some("type-error") => "type-error",
            Some("range-error") => "range-error", Some("none") | None => "none", _ => "unknown",
        };
        let mut line = format!("[terminal-{}] event={} webview={view} session={session} requested={} actual={} reason={reason} exception={exception}",
            self.kind, self.event, renderer(self.requested.as_deref()), renderer(self.actual.as_deref()));
        for (key, value) in &self.numbers {
            if ["term", "visible", "focused", "budget", "victim", "requester", "attempt", "dom_ready",
                "dispose_ok", "budget_protected", "generation", "received_end", "parsed_end", "reused",
                "resync_failures", "resync_pending", "suppressed_ms", "no_new_output",
                "observed_at_ms", "coalesced"].contains(&key.as_str()) {
                line.push_str(&format!(" {key}={value}"));
            }
        }
        if self.kind == "progress" && self.event == "stall" {
            if reason == "channel" {
                let stall = match self.stall.as_deref() {
                    Some("channel") => "channel", Some("write") => "write", _ => "unknown",
                };
                line.push_str(&format!(" stall={stall}"));
            }
            for key in ["generation", "received_end", "parsed_end"] {
                if !self.numbers.contains_key(key) {
                    line.push_str(&format!(" {key}=unknown"));
                }
            }
        }
        Some(line)
    }
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RendererHeartbeat {
    pub heap_used_mib: Option<f64>,
    pub long_tasks: u32,
    pub max_long_task_ms: f64,
    pub xterm_count: u32,
    pub pending_invokes: u32,
    pub visibility: String,
    pub focus: bool,
    #[serde(default)]
    pub heap_alert: bool,
    #[serde(default)]
    pub live_count: u32,
    #[serde(default)]
    pub cache_count: u32,
    #[serde(default)]
    pub pending_tickets: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    progress: Option<RendererProgress>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input: Option<RendererInput>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ready_document: Option<(String, u64)>,
}

// One atomic snapshot keeps the sequence, kind and owner together without
// locking in GotFocus. Only canonical window indices may enter diagnostics.
const FOCUS_KINDS: [&str; 4] = ["main", "main-child", "other", "other-child"];
pub(crate) static NATIVE_FOCUS: NativeFocus = NativeFocus::new();

pub(crate) struct NativeFocus {
    last: AtomicU64,
    registration_failures: AtomicU64,
    spare_created: AtomicU64,
    spare_adopted: AtomicU64,
}

impl NativeFocus {
    const fn new() -> Self {
        Self {
            last: AtomicU64::new(0),
            registration_failures: AtomicU64::new(0),
            spare_created: AtomicU64::new(0),
            spare_adopted: AtomicU64::new(0),
        }
    }

    #[cfg(any(windows, test))]
    fn observer(&self, window: &str, label: &str) -> impl Fn() + '_ {
        let kind: u64 = match (window, label.starts_with("web-pane-")) {
            ("main", false) => 0,
            ("main", true) => 1,
            (_, false) => 2,
            (_, true) => 3,
        };
        let index = if crate::commands::window::is_valid_child_window_label(window) {
            window[crate::commands::window::CHILD_WINDOW_LABEL_PREFIX.len()..].parse::<u32>().unwrap_or(0)
        } else {
            0
        };
        let owner = (kind << 32) | u64::from(index);
        move || {
            let _ = self.last.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |previous| {
                Some((((previous >> 34) + 1) << 34) | owner)
            });
        }
    }

    #[cfg(any(windows, test))]
    fn registration_failed(&self) {
        self.registration_failures.fetch_add(1, Ordering::Relaxed);
    }

    #[cfg(any(windows, target_os = "macos", test))]
    pub(crate) fn spare_created(&self) {
        self.spare_created.fetch_add(1, Ordering::Relaxed);
    }

    pub(crate) fn spare_adopted(&self) {
        self.spare_adopted.fetch_add(1, Ordering::Relaxed);
    }

    fn latest(&self) -> (&'static str, u64, String) {
        let last = self.last.load(Ordering::Relaxed);
        if last == 0 {
            return ("unknown", 0, "unknown".into());
        }
        let kind = ((last >> 32) & 3) as usize;
        let index = last as u32;
        let window = match (kind, index) {
            (0 | 1, _) => "main".into(),
            (_, 0) => "unknown".into(),
            _ => format!("{}{index}", crate::commands::window::CHILD_WINDOW_LABEL_PREFIX),
        };
        (FOCUS_KINDS[kind], last >> 34, window)
    }
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct RendererInput {
    active: String,
    keydown: u32,
    prevented: u32,
    synthetic: u32,
    doc_keydown: u32,
    pointerdown: u32,
    field_clicks: u32,
    unfocused_field_clicks: u32,
    beforeinput: u32,
    composing: bool,
    grouping: bool,
    body_inert: bool,
    modal: bool,
}

impl RendererInput {
    fn fields(&self, native: &NativeFocus) -> String {
        // Also enforce the closed vocabulary at the log boundary.
        let active = match self.active.as_str() {
            "none" | "xterm" | "composer" | "searchbox" | "textbox" | "body" | "input"
            | "textarea" | "button" | "select" | "iframe" | "embed" | "editable" => self.active.as_str(),
            _ => "other",
        };
        let (last, seq, window) = native.latest();
        format!(
            " active={active} keydown={} prevented={} synthetic={} doc_keydown={} pointerdown={} \
             beforeinput={} composing={} grouping={} body_inert={} modal={} \
             field_clicks={} unfocused_field_clicks={} \
             wv2_window={window} last_wv2={last} wv2_seq={seq} wv2_reg_fail={} spare_created={} spare_adopted={}",
            self.keydown, self.prevented, self.synthetic, self.doc_keydown, self.pointerdown,
            self.beforeinput, self.composing, self.grouping, self.body_inert, self.modal,
            self.field_clicks, self.unfocused_field_clicks,
            native.registration_failures.load(Ordering::Relaxed),
            native.spare_created.load(Ordering::Relaxed),
            native.spare_adopted.load(Ordering::Relaxed),
        )
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct RendererProgress {
    timer_delay_ms: u64,
    longest_frame_ms: u64,
    work_kind: RendererWork,
    work_ms: u64,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
enum RendererWork {
    LongTask,
    StyleLayout,
    RenderCallbacks,
    EventListener,
    UserCallback,
    Promise,
    Script,
    #[serde(other)]
    Unknown,
}

impl RendererWork {
    fn label(self) -> &'static str {
        match self {
            Self::LongTask => "long-task",
            Self::StyleLayout => "style-layout",
            Self::RenderCallbacks => "render-callbacks",
            Self::EventListener => "event-listener",
            Self::UserCallback => "user-callback",
            Self::Promise => "promise",
            Self::Script => "script",
            Self::Unknown => "unknown",
        }
    }
}

const VISIBLE_RENDERER_GAP_MS: u64 = 45_000;
const RENDERER_STALL_SAMPLE_MS: u64 = 1000;
const RENDERER_HEARTBEAT_INTERVAL_MS: u64 = 30_000;

struct RendererWatch {
    last_seen_ms: u64,
    silent: bool,
    hidden: bool,
    last_sample_ms: Option<u64>,
    last_long_sample_ms: Option<u64>,
    last_visible_progress: Option<RendererProgress>,
}

impl RendererWatch {
    fn new(now_ms: u64) -> Self {
        Self {
            last_seen_ms: now_ms,
            silent: false,
            hidden: false,
            last_sample_ms: None,
            last_long_sample_ms: None,
            last_visible_progress: None,
        }
    }

    fn long_visible_gap(&self, now_ms: u64) -> bool {
        self.silent && !self.hidden && now_ms.saturating_sub(self.last_seen_ms) >= unresponsive::WARN_MS
    }

    fn poll(&mut self, now_ms: u64) -> Option<String> {
        let gap = now_ms.saturating_sub(self.last_seen_ms);
        let threshold = if self.last_visible_progress.is_some() { VISIBLE_RENDERER_GAP_MS } else { 120_000 };
        if self.silent || gap < threshold {
            return None;
        }
        self.silent = true;
        Some(match self.last_visible_progress {
            Some(progress) => format!(
                "[watchdog] renderer silent heartbeat_gap_ms={gap} since_last_heartbeat_threshold_ms={threshold} last_work={} last_work_ms={} last_frame_ms={}",
                progress.work_kind.label(), progress.work_ms, progress.longest_frame_ms
            ),
            None => "[watchdog] renderer silent".to_string(),
        })
    }

    fn heartbeat(&mut self, heartbeat: &RendererHeartbeat, now_ms: u64) -> Vec<String> {
        let mut lines = Vec::new();
        let returning = std::mem::take(&mut self.silent);
        if returning {
            lines.push(format!(
                "[watchdog] renderer back after {}s",
                now_ms.saturating_sub(self.last_seen_ms) / 1000
            ));
        }
        let mut progress = heartbeat.progress;
        if let Some(progress) = progress.as_mut() {
            let awake_delay = self.last_sample_ms.map_or(0, |_| {
                now_ms.saturating_sub(self.last_seen_ms).saturating_sub(RENDERER_HEARTBEAT_INTERVAL_MS)
            });
            progress.timer_delay_ms = progress.timer_delay_ms.min(awake_delay);
            if returning {
                lines.push(format!("[watchdog] renderer resumed timer_delay_ms={} pending_invokes={}",
                    progress.timer_delay_ms, heartbeat.pending_invokes));
            }
        }
        self.last_seen_ms = now_ms;
        self.hidden = heartbeat.visibility != "visible";
        self.last_visible_progress = progress.filter(|_| !self.hidden);
        if let Some(progress) = progress {
            if progress.timer_delay_ms >= RENDERER_STALL_SAMPLE_MS
                || progress.longest_frame_ms >= RENDERER_STALL_SAMPLE_MS
                || heartbeat.max_long_task_ms >= RENDERER_STALL_SAMPLE_MS as f64
            {
                lines.push(format!(
                    "[renderer-stall] timer_delay_ms={} max_longtask_ms={:.1} longest_frame_ms={} work={} work_ms={}",
                    progress.timer_delay_ms, heartbeat.max_long_task_ms, progress.longest_frame_ms,
                    progress.work_kind.label(), progress.work_ms
                ));
            }
        }
        let periodic = self
            .last_sample_ms
            .map_or(true, |at| now_ms.saturating_sub(at) >= 600_000);
        let long_task = heartbeat.max_long_task_ms >= 1000.0
            && self
                .last_long_sample_ms
                .map_or(true, |at| now_ms.saturating_sub(at) >= 30_000);
        if periodic || long_task || heartbeat.heap_alert {
            let heap = heartbeat
                .heap_used_mib
                .map_or_else(|| "unknown".to_string(), |mib| format!("{mib:.1}"));
            let visibility = match heartbeat.visibility.as_str() {
                "visible" | "hidden" | "prerender" => heartbeat.visibility.as_str(),
                _ => "unknown",
            };
            lines.push(format!(
                "[renderer] heap_used_mib={heap} longtasks={} max_longtask_ms={:.1} xterm={} pending_invokes={} visibility={visibility} focus={}",
                heartbeat.long_tasks, heartbeat.max_long_task_ms, heartbeat.xterm_count,
                heartbeat.pending_invokes, heartbeat.focus
            ));
            self.last_sample_ms = Some(now_ms);
            if long_task {
                self.last_long_sample_ms = Some(now_ms);
            }
        }
        lines
    }
}

/// A hidden tear-out spare has a live renderer of its own. Its heartbeat
/// must not conceal a hung main UI (or a hung, visible child window).
#[derive(Default)]
struct RendererWatches {
    views: HashMap<String, RendererWatch>,
    silence_failures: Vec<RendererFailure>,
}

impl RendererWatches {
    fn heartbeat(&mut self, label: &str, heartbeat: &RendererHeartbeat, now_ms: u64) -> Vec<String> {
        let mut lines = self.views.entry(label.to_string()).or_insert_with(|| RendererWatch::new(now_ms))
            .heartbeat(heartbeat, now_ms).into_iter()
            .map(|line| {
                let line = format!("{line} webview={label}");
                if !line.starts_with("[renderer] ") { return line; }
                format!("{line} |diag-meta| live={} cache={} pending_tickets={}",
                    heartbeat.live_count, heartbeat.cache_count, heartbeat.pending_tickets)
            }).collect::<Vec<_>>();
        // Input counts reset every 30 s. Keep active intervals between the
        // ten-minute samples without changing their cadence or logging idle ticks.
        if let Some(input) = &heartbeat.input {
            if let Some(line) = lines.iter_mut().find(|line| line.starts_with("[renderer] ")) {
                line.push_str(&input.fields(&NATIVE_FOCUS));
            } else if input.keydown != 0 || input.pointerdown != 0 || input.beforeinput != 0 || input.field_clicks != 0 {
                lines.push(format!(
                    "[renderer-input] webview={label} focus={}{}",
                    heartbeat.focus, input.fields(&NATIVE_FOCUS)
                ));
            }
        }
        lines
    }

    fn poll(&mut self, now_ms: u64, exists: impl Fn(&str) -> bool) -> Vec<String> {
        self.views.retain(|label, _| exists(label));
        self.silence_failures.clear();
        let mut lines = Vec::new();
        for (label, watch) in &mut self.views {
            if let Some(line) = watch.poll(now_ms) {
                lines.push(format!("{line} webview={label}"));
                // A legacy/hidden 120s heartbeat log can be normal daemon throttling.
                if watch.last_visible_progress.is_some() {
                    self.silence_failures.push(RendererFailure { webview: label.clone(), kind: RENDERER_SILENT, at_ms: now_ms });
                }
            }
        }
        lines
    }
}

#[tauri::command]
pub async fn report_renderer_heartbeat(
    caller: tauri::Webview,
    heartbeat: Option<RendererHeartbeat>,
    diagnostic: Option<TerminalDiagnostic>,
    heap_sample: Option<RecoveryHeapSample>,
) -> Result<(), String> {
    if heartbeat.is_none() && diagnostic.is_none() && heap_sample.is_none() {
        return Err("missing renderer heartbeat or diagnostic".to_string());
    }
    if let Some(diagnostic) = diagnostic {
        let mut line = diagnostic.line(caller.label())
            .ok_or_else(|| "invalid terminal diagnostic".to_string())?;
        if let Some(sample) = &diagnostic.freeze {
            if let Some(state) = caller.try_state::<crate::AppState>() {
                line.push(' ');
                line.push_str(&sample.fields(&state));
            }
            if diagnostic.kind == "recovery" && diagnostic.event == "start" {
                if let Some(id) = diagnostic.recovery_id.as_deref().and_then(|id| uuid::Uuid::parse_str(id).ok()) {
                    recovery_heap::started(id, caller.label(), diagnostic.session_label(), renderer_clock_ms());
                    line.push_str(&format!(" recovery_id={id}"));
                }
            }
        }
        log_with_memory(line);
    }
    if let Some(heartbeat) = heartbeat {
        if heartbeat.heap_used_mib.is_some_and(|value| !value.is_finite() || value < 0.0)
            || !heartbeat.max_long_task_ms.is_finite() || heartbeat.max_long_task_ms < 0.0 {
            return Err("invalid renderer heartbeat measurements".to_string());
        }
        if let Some(document) = &heartbeat.ready_document {
            if let Some(state) = caller.try_state::<crate::AppState>() {
                // A delayed heartbeat must not count as a reply from a replacement page.
                if !state.window_registry.report_renderer_ready(caller.label(), document) { return Ok(()); }
            }
        }
        let lines = renderers().lock().unwrap_or_else(|p| p.into_inner())
            .heartbeat(caller.label(), &heartbeat, renderer_clock_ms());
        for mut line in lines {
            // A fresh spare can receive initial focus before GotFocus is
            // wired up. Check ownership only on output, outside the watch lock.
            if caller.label() != "main" && heartbeat.input.is_some()
                && (line.starts_with("[renderer] ") || line.starts_with("[renderer-input] "))
                && crate::tearout::idle_spare_label(caller.app_handle()).as_deref() == Some(caller.label())
            {
                line.push_str(" idle_spare=true");
            }
            log_with_memory(line);
        }
    }
    if let Some(sample) = heap_sample {
        if let Some(line) = recovery_heap::received(caller.label(), sample)? { log_with_memory(line); }
    }
    Ok(())
}

// Register this instead of terminal::kill_session solely to time the entire
// command, including the queued hook drain, ConPTY teardown and file cleanup.
// The command itself moves blocking work to the blocking pool.
#[tauri::command]
pub async fn measured_kill_session(
    app_handle: AppHandle,
    state: State<'_, crate::AppState>,
    session_id: String,
) -> Result<(), String> {
    static LIMITS: OnceLock<Mutex<(RateLimit, RateLimit)>> = OnceLock::new();
    let start = Instant::now();
    let result = crate::commands::terminal::kill_session(app_handle, state, session_id.clone()).await;
    let elapsed_ms = start.elapsed().as_millis();
    let should_log = {
        let mut limits = LIMITS
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        let limit = if elapsed_ms >= 1000 || result.is_err() {
            &mut limits.1
        } else {
            &mut limits.0
        };
        limit.allow_at(Instant::now())
    };
    if should_log {
        log_with_memory(format!(
            "[pty] kill_session session={session_id} elapsed_ms={elapsed_ms} success={}",
            result.is_ok()
        ));
    }
    result
}

// Tauri exports command macros at crate scope, so the measuring wrapper
// needs a unique Rust name. The handler aliases preserve the public IPC name.
// Since Tauri 2.11 the handler also reads the name from a separate macro.
// Take it from the original command so dispatch still matches kill_session.
pub(crate) use crate::commands::terminal::__tauri_command_name_kill_session;
pub(crate) use __cmd__measured_kill_session as __cmd__kill_session;
pub(crate) use measured_kill_session as kill_session;

pub(crate) fn start(app: AppHandle) {
    let (queue, receiver) = mpsc::sync_channel(128);
    if LOG_QUEUE.set(queue).is_err() {
        return;
    }
    // All shell navigations advance the close generation, including a reload
    // outside watchdog recovery. Child Web tabs do not own a window publisher.
    let close_documents = tauri::plugin::Builder::<tauri::Wry, ()>::new("window-close-documents")
        .on_page_load(|view, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started)
                && view.label() == view.window().label()
            {
                if let Some(state) = view.try_state::<crate::AppState>() {
                    state.window_registry.begin_close_intent_document(view.label());
                }
                let now = renderer_clock_ms();
                terminal_reconnects().entry(view.label().into()).or_default().document_started(now);
                // A child can stall before its first heartbeat or publication.
                renderers().lock().unwrap_or_else(|p| p.into_inner()).views
                    .entry(view.label().into()).or_insert_with(|| RendererWatch::new(now));
            }
        })
        .build();
    if let Err(error) = app.plugin(close_documents) {
        crate::diag::warn("watchdog", &format!("Could not observe window documents: {error}"));
    }
    let (failure_queue, failure_receiver) = mpsc::sync_channel(128);
    let _ = FAILURES.set(failure_queue);
    let (manual_queue, manual_receiver) = mpsc::sync_channel(8);
    let _ = MANUAL_RELOADS.set(manual_queue);
    terminal_reconnects().entry("main".into())
        .or_insert_with(|| TerminalReconnects::new(renderer_clock_ms()));
    renderers().lock().unwrap_or_else(|p| p.into_inner()).views
        .entry("main".to_string()).or_insert_with(|| RendererWatch::new(renderer_clock_ms()));
    if let Err(error) = std::thread::Builder::new()
        .name("mycmux-watchdog".to_string())
        .spawn(move || {
            let mut recoveries = HashMap::new();
            let mut frozen = unresponsive::Recovery::default();
            let mut manual_cooldown = ManualReloadCooldown::default();
            let mut manual_jobs = Vec::new();
            let mut main = Probe::new(3000);
            let mut runtime = Probe::new(2000);
            let mut blocking = Probe::new(2000);
            let mut post_error_log = RateLimit::default();
            let mut transcript_reads = crate::transcript_io::ReadLog::default();
            loop {
                let now_ms = clock_ms();
                let mut lines = Vec::new();
                main.poll("main thread", now_ms, &mut lines);
                runtime.poll("tokio", now_ms, &mut lines);
                blocking.poll("blocking pool", now_ms, &mut lines);
                let recovery_now_ms = renderer_clock_ms();
                let silent = {
                    let mut watches = renderers().lock().unwrap_or_else(|p| p.into_inner());
                    lines.extend(watches.poll(recovery_now_ms, |label| app.get_webview(label).is_some()));
                    std::mem::take(&mut watches.silence_failures)
                };
                recover_renderers(&app, &mut recoveries, &mut frozen,
                    failure_receiver.try_iter().chain(silent), recovery_now_ms, &mut lines);
                frozen.poll(&app, &mut recoveries, &mut manual_cooldown, recovery_now_ms,
                    main.delay.announced, &mut lines);
                reload_requested_windows(&app, manual_receiver.try_iter(), &mut manual_jobs, &mut manual_cooldown,
                    recovery_now_ms, &mut lines, &mut frozen, main.delay.announced,
                    |label| forget_pending_auto_failure(&mut recoveries, label));
                terminal_reconnects().retain(|label, _| app.get_webview(label).is_some());
                recovery_heap::expire(renderer_clock_ms(), &mut lines);
                transcript_reads.poll(now_ms, &mut lines);
                for (line, dropped) in receiver.try_iter() {
                    lines.push(line);
                    if dropped > 0 {
                        lines.push(format!("[diag-queue] dropped={dropped}"));
                    }
                }
                if !lines.is_empty() {
                    let ram =
                        free_ram_mib().map_or_else(|| "unknown".to_string(), |mib| mib.to_string());
                    for line in lines {
                        crate::diag::log(&format_with_memory(&line, &ram));
                    }
                }
                if let Some(stamp) = main.prepare(clock_ms()) {
                    let callback_stamp = stamp.clone();
                    if let Err(error) = app.run_on_main_thread(move || callback_stamp.complete()) {
                        // Retry a failed post next tick without forgetting how long
                        // it has been since the first unanswered probe.
                        main.outstanding = false;
                        if post_error_log.allow_at(Instant::now()) {
                            log_with_memory(format!(
                                "[watchdog] main thread probe post failed: {error}"
                            ));
                        }
                    }
                }
                if let Some(stamp) = runtime.prepare(clock_ms()) {
                    tauri::async_runtime::spawn(async move {
                        stamp.complete();
                    });
                }
                if let Some(stamp) = blocking.prepare(clock_ms()) {
                    tauri::async_runtime::spawn_blocking(move || stamp.complete());
                }
                std::thread::sleep(Duration::from_secs(1));
            }
        })
    {
        tauri::async_runtime::spawn_blocking(move || {
            crate::diag::warn("watchdog", &format!("failed to start: {error}"));
        });
    }
}

#[cfg(windows)]
pub(crate) fn free_ram_mib() -> Option<u64> {
    // The existing windows feature set does not include SystemInformation.
    // This stable kernel32 ABI avoids adding a dependency or feature.
    #[repr(C)]
    #[derive(Default)]
    struct MemoryStatusEx {
        length: u32,
        memory_load: u32,
        total_phys: u64,
        avail_phys: u64,
        total_page_file: u64,
        avail_page_file: u64,
        total_virtual: u64,
        avail_virtual: u64,
        avail_extended_virtual: u64,
    }
    #[link(name = "kernel32")]
    extern "system" {
        fn GlobalMemoryStatusEx(status: *mut MemoryStatusEx) -> i32;
    }
    let mut status = MemoryStatusEx {
        length: std::mem::size_of::<MemoryStatusEx>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut status) } == 0 {
        None
    } else {
        Some(status.avail_phys / (1024 * 1024))
    }
}

/// Reuse the watchdog's OS probe on the blocking pool, without a new sampler.
#[tauri::command(async)]
pub async fn get_available_memory_mib() -> Result<Option<u64>, String> {
    crate::util::task::run_blocking("get_available_memory_mib", || Ok(free_ram_mib())).await
}

#[cfg(not(windows))]
fn free_ram_mib() -> Option<u64> {
    let mut system = sysinfo::System::new();
    system.refresh_memory();
    (system.total_memory() > 0).then(|| system.available_memory() / (1024 * 1024))
}

#[cfg(windows)]
pub(crate) fn register_process_failed(webview: &tauri::Webview) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2ProcessFailedEventArgs2, COREWEBVIEW2_PROCESS_FAILED_KIND,
        COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
        COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE,
        COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED,
    };
    use webview2_com::ProcessFailedEventHandler;
    use windows_webview2::core::Interface;

    let label = format!(
        "window={} webview={}",
        webview.window().label(),
        webview.label()
    );
    let is_shell = webview.label() == webview.window().label();
    let got_focus = NATIVE_FOCUS.observer(webview.window().label(), webview.label());
    let webview_label = webview.label().to_string();
    let posted_label = label.clone();
    if let Err(error) = webview.with_webview(move |platform| {
        let event_label = posted_label.clone();
        let handler = ProcessFailedEventHandler::create(Box::new(move |_, args| {
            let mut kind = None;
            let mut exit_code = None;
            if let Some(args) = args {
                let mut raw_kind = COREWEBVIEW2_PROCESS_FAILED_KIND(-1);
                if unsafe { args.ProcessFailedKind(&mut raw_kind) }.is_ok() {
                    kind = Some(raw_kind.0);
                }
                if let Ok(args) = args.cast::<ICoreWebView2ProcessFailedEventArgs2>() {
                    let mut code = 0;
                    if unsafe { args.ExitCode(&mut code) }.is_ok() {
                        exit_code = Some(code);
                    }
                }
            }
            log_with_memory(format!(
                "[webview2] ProcessFailed kind={kind:?} exit_code={exit_code:?} {event_label}"
            ));
            if let Some(kind) = kind.filter(|kind| {
                (is_shell && *kind == COREWEBVIEW2_PROCESS_FAILED_KIND_BROWSER_PROCESS_EXITED.0)
                    || *kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED.0
                    || *kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_UNRESPONSIVE.0
                    || *kind == COREWEBVIEW2_PROCESS_FAILED_KIND_FRAME_RENDER_PROCESS_EXITED.0
            }) {
                if kind == COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED.0 {
                    crate::commands::webpane_native::native_input_renderer_failed(&webview_label);
                }
                queue_renderer_failure(webview_label.clone(), kind);
            }
            Ok(())
        }));
        let mut token = 0;
        let registered = unsafe {
            platform
                .controller()
                .CoreWebView2()
                .and_then(|core| core.add_ProcessFailed(&handler, &mut token))
        };
        if let Err(error) = registered {
            log_with_memory(format!(
                "[webview2] ProcessFailed registration failed {posted_label}: {error}"
            ));
        }
        // CoreWebView2 owns the handler until the view is destroyed.
        // The controller owns this optional observer. No UI work or lock
        // acquisition on the focus path, even if the watchdog is stalled.
        let focus = webview2_com::FocusChangedEventHandler::create(Box::new(move |_, _| {
            got_focus();
            Ok(())
        }));
        let mut focus_token = 0;
        if unsafe { platform.controller().add_GotFocus(&focus, &mut focus_token) }.is_err() {
            NATIVE_FOCUS.registration_failed();
        }
    }) {
        // The shared registration closure never reached the controller.
        NATIVE_FOCUS.registration_failed();
        log_with_memory(format!(
            "[webview2] ProcessFailed registration post failed {label}: {error}"
        ));
    }
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) fn register_process_failed(_webview: &tauri::Webview) {}

/// Mac recovery gives each webview its own retry budget, matching Windows.
/// The callback itself performs no reload, native getter, disk I/O or PTY work.
#[cfg(target_os = "macos")]
fn queue_renderer_failure(webview: String, kind: i32) {
    if FAILURES.get().is_some() && !enqueue_failure(webview, kind) {
        log_with_memory("[webkit] recovery queue full; reload not scheduled".into());
    }
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MacReloadBudget {
    budget: ReloadBudget,
    pending: VecDeque<RendererFailure>,
}

#[cfg(target_os = "macos")]
impl MacReloadBudget {
    fn failed(&mut self, failure: RendererFailure) {
        if let Some(existing) = self.pending.iter_mut().find(|item| item.webview == failure.webview) {
            if should_replace_failure(Some(existing.kind), failure.kind) { existing.kind = failure.kind; }
        } else if failure.webview.starts_with("web-pane-") {
            self.pending.push_back(failure);
        } else {
            // A shared process can take down both the app and a web pane.
            // Restore the control UI first without multiplying the budget.
            self.pending.push_front(failure);
        }
    }

    fn poll(&mut self, now_ms: u64) -> Option<(String, RecoveryDecision)> {
        let failure = self.pending.front()?;
        self.budget.failed(failure.kind);
        let decision = match self.budget.poll(now_ms) {
            Some(decision) => decision,
            None => {
                // An exhausted budget consumes even later repeated failures.
                // Do not carry those across the ten-minute window as a retry.
                if self.budget.pending.is_none() { self.pending.clear(); }
                return None;
            }
        };
        let label = self.pending.pop_front()?.webview;
        if matches!(decision, RecoveryDecision::GiveUp { .. }) {
            self.pending.clear();
        }
        Some((label, decision))
    }
}

#[cfg(target_os = "macos")]
fn forget_pending_auto_failure(budgets: &mut HashMap<String, MacReloadBudget>, label: &str) {
    if let Some(recovery) = budgets.get_mut(label) {
        recovery.pending.clear();
        recovery.budget.manual_reload_done();
    }
}

#[cfg(target_os = "macos")]
fn recover_renderers(
    app: &AppHandle,
    budgets: &mut HashMap<String, MacReloadBudget>,
    frozen: &mut unresponsive::Recovery,
    failures: impl Iterator<Item = RendererFailure>,
    now_ms: u64,
    lines: &mut Vec<String>,
) {
    for failure in failures {
        if !auto_failure_active(&failure.webview, failure.kind, now_ms) { continue; }
        if frozen.capture(app, &failure) {
            forget_pending_auto_failure(budgets, &failure.webview);
            recovery_gave_up(&failure.webview);
            continue;
        }
        if app.get_webview(&failure.webview).is_some() {
            budgets.entry(failure.webview.clone()).or_default().failed(failure);
        }
    }
    budgets.retain(|label, _| app.get_webview(label).is_some());
    for recovery in budgets.values_mut() {
        recovery.pending.retain(|failure| app.get_webview(&failure.webview).is_some()
            && auto_failure_active(&failure.webview, failure.kind, now_ms));
        let Some(failure) = recovery.pending.front() else { recovery.budget.manual_reload_done(); continue; };
        match automatic_preparation(app, &failure.webview, failure.kind, &mut recovery.budget, now_ms, lines) {
            None => continue,
            Some(false) => { recovery.pending.pop_front(); recovery.budget.manual_reload_done(); continue; }
            Some(true) => {}
        }
        match recovery.poll(now_ms) {
            Some((label, RecoveryDecision::Reload { attempt, kind })) => {
                if let Some(view) = app.get_webview(&label) {
                    recovery_started(&label, now_ms, attempt >= MAX_RELOADS, lines);
                    // The dedicated watchdog worker dispatches this reload.
                    // Existing PTYs are reattached by ID, never recreated here.
                    let state = app.try_state::<crate::AppState>();
                    let registry = state.as_ref().map(|state| &state.window_registry);
                    let window_label = renderer_window_label(&view);
                    let result = frozen.reload(registry, view.label(), &window_label, now_ms, None, || view.reload());
                    lines.push(format!(
                        "[webkit] renderer reload webview={label} kind={kind} attempt={attempt}/{MAX_RELOADS} success={} error={:?} source={}",
                        result.is_ok(), result.err().map(|error| error.to_string()), recovery_source(kind)
                    ));
                }
            }
            Some((label, RecoveryDecision::GiveUp { kind })) => {
                lines.push(format!(
                    "[webkit] renderer recovery give up webview={label} kind={kind} limit={MAX_RELOADS}/10min"
                ));
            }
            None => {}
        }
    }
}

/// Tauri does not expose wry's on_web_content_process_terminate builder hook.
/// Chain the existing delegate method instead of replacing its navigation,
/// permission or download delegate. Associated strings belong to the native
/// webview and are released by objc on deallocation; no pointer registry leaks.
#[cfg(target_os = "macos")]
mod mac_process_failed {
    use super::{log_with_memory, queue_renderer_failure};
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2_foundation::NSString;
    use std::ffi::c_void;
    use std::sync::OnceLock;

    type Terminated = unsafe extern "C-unwind" fn(&AnyObject, Sel, &AnyObject);
    static ORIGINAL: OnceLock<Terminated> = OnceLock::new();
    static LABEL_KEY: u8 = 0;

    // These public objc runtime functions require no new dependency/feature.
    extern "C" {
        fn objc_setAssociatedObject(object: *const AnyObject, key: *const c_void,
            value: *const AnyObject, policy: usize);
        fn objc_getAssociatedObject(object: *const AnyObject, key: *const c_void) -> *const AnyObject;
    }

    unsafe extern "C-unwind" fn terminated(delegate: &AnyObject, selector: Sel, view: &AnyObject) {
        // Preserve wry's original callback, including a future handler it sets.
        if let Some(original) = ORIGINAL.get() {
            unsafe { original(delegate, selector, view) };
        }
        let value = unsafe { objc_getAssociatedObject(view, (&LABEL_KEY as *const u8).cast()) };
        if value.is_null() { return; }
        // Only this module stores NSString under this private association key.
        let text = unsafe { &*(value as *const NSString) }.to_string();
        let Some((window, label)) = text.split_once('\n') else { return; };
        log_with_memory(format!(
            "[webkit] ProcessFailed kind=Some(1) exit_code=None window={window} webview={label} event=webViewWebContentProcessDidTerminate"
        ));
        crate::commands::webpane_native::native_input_renderer_failed(label);
        queue_renderer_failure(label.to_string(), 1);
    }

    pub(super) unsafe fn register(view: &AnyObject, window: &str, label: &str) -> Result<(), String> {
        let delegate: Option<&AnyObject> = unsafe { objc2::msg_send![view, navigationDelegate] };
        let delegate = delegate.ok_or_else(|| "WKWebView has no navigation delegate".to_string())?;
        let class: &AnyClass = delegate.class();
        // wry names its ObjC classes with module_path and the crate version.
        // This exact registered name matches the pinned Cargo.lock dependency.
        if class.name().to_bytes() != b"wry::wkwebview::class::wry_navigation_delegate::WryNavigationDelegate0.55.1" {
            return Err(format!("unexpected navigation delegate {}", class.name().to_string_lossy()));
        }
        let method = class.instance_method(objc2::sel!(webViewWebContentProcessDidTerminate:))
            .ok_or_else(|| "wry termination callback is missing".to_string())?;
        if method.arguments_count() != 3 {
            return Err("unexpected wry termination callback signature".into());
        }
        if ORIGINAL.get().is_none() {
            // All registrations and WebKit callbacks execute on the main
            // thread. Publish the original before installing our callback.
            let original: Terminated = unsafe { std::mem::transmute(method.implementation()) };
            let _ = ORIGINAL.set(original);
            let hook: Imp = unsafe { std::mem::transmute(terminated as Terminated) };
            unsafe { method.set_implementation(hook) };
        }
        let value = NSString::from_str(&format!("{window}\n{label}"));
        // OBJC_ASSOCIATION_RETAIN_NONATOMIC = 1. Main-thread-only access, and
        // objc owns the retained string until this exact WKWebView is freed.
        unsafe { objc_setAssociatedObject(view, (&LABEL_KEY as *const u8).cast(),
            &*value as *const NSString as *const AnyObject, 1) };
        Ok(())
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn register_process_failed(webview: &tauri::Webview) {
    let window = webview.window().label().to_string();
    let label = webview.label().to_string();
    let posted = label.clone();
    if let Err(error) = crate::mac_webview::with_webview(webview, move |platform| {
        let view = unsafe { &*(platform.inner() as *const objc2::runtime::AnyObject) };
        if let Err(error) = unsafe { mac_process_failed::register(view, &window, &posted) } {
            log_with_memory(format!("[webkit] ProcessFailed registration failed window={window} webview={posted}: {error}"));
        }
    }) {
        log_with_memory(format!("[webkit] ProcessFailed registration post failed webview={label}: {error}"));
    }
}

#[cfg(target_os = "macos")]
pub(crate) use register_process_failed as register_mac_process_failed;

#[cfg(all(test, target_os = "macos"))]
mod mac_tests {
    use super::*;

    fn failure(label: &str) -> RendererFailure {
        RendererFailure { webview: label.into(), kind: 1, at_ms: 0 }
    }

    #[test]
    fn web_pane_failures_never_use_the_main_ui_budget_or_cooldown() {
        let mut budgets = HashMap::<String, MacReloadBudget>::new();
        for at in [0, 60_000, 120_000] {
            let web = budgets.entry("web-pane-a".into()).or_default();
            web.failed(failure("web-pane-a"));
            assert!(matches!(web.poll(at), Some((_, RecoveryDecision::Reload { .. }))));
        }
        let main = budgets.entry("main".into()).or_default();
        main.failed(failure("main"));
        assert_eq!(main.poll(120_001), Some(("main".into(), RecoveryDecision::Reload { attempt: 1, kind: 1 })));
        main.failed(failure("main"));
        assert!(main.poll(120_002).is_none());
        let other = budgets.entry("web-pane-b".into()).or_default();
        other.failed(failure("web-pane-b"));
        assert_eq!(other.poll(120_002), Some(("web-pane-b".into(), RecoveryDecision::Reload { attempt: 1, kind: 1 })));
    }

    #[test]
    fn a_manual_reload_forgets_the_waiting_failure_of_that_webview_only() {
        let mut budgets = HashMap::<String, MacReloadBudget>::new();
        for label in ["main", "mycmux-w1"] {
            let window = budgets.entry(label.into()).or_default();
            window.failed(failure(label));
            assert!(matches!(window.poll(0), Some((_, RecoveryDecision::Reload { attempt: 1, .. }))));
            window.failed(RendererFailure { webview: label.into(), kind: 2, at_ms: 0 });
        }
        forget_pending_auto_failure(&mut budgets, "main");
        assert!(budgets.get_mut("main").unwrap().poll(60_000).is_none());
        assert_eq!(budgets["main"].budget.attempts.len(), 1);
        assert!(matches!(budgets.get_mut("mycmux-w1").unwrap().poll(60_000),
            Some((_, RecoveryDecision::Reload { attempt: 2, kind: 2 }))));
    }

    #[test]
    fn reparenting_keeps_the_webview_failure_and_budget() {
        let mut budgets = HashMap::<String, MacReloadBudget>::new();
        let label = "web-pane-moving";
        budgets.entry(label.into()).or_default().failed(failure(label));
        // A window change does not change the identity used by the worker.
        assert_eq!(budgets.get_mut(label).unwrap().poll(0), Some((label.into(), RecoveryDecision::Reload { attempt: 1, kind: 1 })));
        budgets.get_mut(label).unwrap().failed(failure(label));
        assert_eq!(budgets.get_mut(label).unwrap().poll(60_000), Some((label.into(), RecoveryDecision::Reload { attempt: 2, kind: 1 })));
    }

    #[test]
    fn duplicate_callbacks_coalesce_and_closed_views_do_not_use_a_retry() {
        let mut window = MacReloadBudget::default();
        for _ in 0..1000 { window.failed(failure("main")); }
        window.failed(failure("web-pane-closed"));
        assert_eq!(window.pending.len(), 2);
        window.pending.retain(|event| event.webview != "web-pane-closed");
        assert!(matches!(window.poll(0), Some((_, RecoveryDecision::Reload { attempt: 1, .. }))));
        assert!(window.poll(60_000).is_none());
        assert_eq!(window.budget.attempts.len(), 1);
    }

    #[test]
    fn windows_recover_independently_and_give_up_does_not_retry_by_itself() {
        let mut first = MacReloadBudget::default();
        let mut second = MacReloadBudget::default();
        for at in [0, 60_000, 120_000] {
            first.failed(failure("main"));
            assert!(first.poll(at).is_some());
        }
        first.failed(failure("main"));
        assert!(matches!(first.poll(120_001), Some((_, RecoveryDecision::GiveUp { .. }))));
        second.failed(failure("child"));
        assert!(matches!(second.poll(120_001), Some((_, RecoveryDecision::Reload { attempt: 1, .. }))));
        first.failed(failure("main"));
        assert!(first.poll(180_000).is_none());
        assert!(first.pending.is_empty());
        assert!(first.poll(600_000).is_none());
        first.failed(failure("main"));
        assert!(matches!(first.poll(600_000), Some((_, RecoveryDecision::Reload { attempt: 3, .. }))));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measured_kill_session_keeps_its_public_ipc_name() {
        assert_eq!(super::__tauri_command_name_kill_session!(), "kill_session");
    }

    #[test]
    fn account_management_is_unavailable_during_watchdog_reload_until_the_child_resubscribes() {
        let registry = crate::window_registry::WindowRegistry::new();
        let label = "mycmux-w1";
        let publisher = registry.register_fragment_publisher(label);
        let document = registry.account_management_document(label, Some(&publisher)).unwrap();
        assert!(registry.set_account_management_ready(label, Some(&publisher), document, 4, Some("old-listen".into())));
        let fragment = crate::window_registry::WindowFragment {
            window_label: label.into(),
            workspaces: vec![serde_json::json!({"id": "owned-workspace", "panes": []})],
            ..Default::default()
        };
        assert!(registry.publish_live_fragment(fragment, Some(&publisher)));
        assert!(registry.tab_index("mycmux-w2")[0].account_management_ready);

        reload_renderer(Some(&registry), "web-pane-embedded", label, || {
            assert!(registry.tab_index("mycmux-w2")[0].account_management_ready);
        });
        let mut budget = ReloadBudget::default();
        budget.failed(1);
        assert!(matches!(budget.poll(0), Some(RecoveryDecision::Reload { .. })));
        reload_renderer(Some(&registry), label, label, || {
            // The driver may hold the replacement document before it listens.
            let index = registry.tab_index("mycmux-w2");
            assert!(!index[0].account_management_ready);
            assert!(index[0].account_management_subscription.is_none());
            assert_eq!(index[0].workspaces[0].id, "owned-workspace");
        });

        assert!(!registry.set_account_management_ready(label, Some(&publisher), document, 5, Some("old-listen".into())));
        assert!(!registry.tab_index("mycmux-w2")[0].account_management_ready);
        let replacement = registry.account_management_document(label, Some(&publisher)).unwrap();
        assert_ne!(document, replacement);
        assert!(registry.set_account_management_ready(label, Some(&publisher), replacement, 1, Some("new-listen".into())));
        let index = registry.tab_index("mycmux-w2");
        assert!(index[0].account_management_ready);
        let subscription = index[0].account_management_subscription.as_ref().unwrap();
        assert_eq!(subscription.publication_id, publisher);
        assert_eq!(subscription.subscription_id, "new-listen");
    }

    #[test]
    fn int_fix5_watchdog_reload_withdraws_subscription_before_native_reload() {
        let registry = crate::window_registry::WindowRegistry::new();
        let label = "main";
        let publisher = registry.register_fragment_publisher(label);
        let document = registry.account_management_document(label, Some(&publisher)).unwrap();
        assert!(registry.set_account_management_ready(label, Some(&publisher), document, 1, Some("old-listener".into())));
        let fragment = crate::window_registry::WindowFragment {
            window_label: label.into(),
            workspaces: vec![serde_json::json!({"id": "watchdog-workspace", "panes": []})],
            ..Default::default()
        };
        assert!(registry.publish_live_fragment(fragment, Some(&publisher)));
        let index = || registry.tab_index("mycmux-w2").into_iter().find(|entry| entry.window_label == label).unwrap();
        assert!(index().account_management_ready);
        assert!(index().account_management_subscription.is_some());

        let mut reloads = 0;
        let result = reload_renderer(Some(&registry), label, label, || {
            let at_reload = index();
            assert!(!at_reload.account_management_ready);
            assert!(at_reload.account_management_subscription.is_none());
            assert_eq!(at_reload.workspaces[0].id, "watchdog-workspace");
            reloads += 1;
            Ok::<(), &str>(())
        });
        assert_eq!(result, Ok(()));
        assert_eq!(reloads, 1);
    }

    #[test]
    fn reload_budget_keeps_early_failures_and_stops_after_three_attempts() {
        let mut budget = ReloadBudget::default();
        budget.failed(1);
        assert_eq!(budget.poll(0), Some(RecoveryDecision::Reload { attempt: 1, kind: 1 }));
        assert!(budget.poll(1).is_none());
        budget.failed(2);
        for at in [1, 10_000, 59_999] {
            assert!(budget.poll(at).is_none());
        }
        assert_eq!(budget.poll(60_000), Some(RecoveryDecision::Reload { attempt: 2, kind: 2 }));
        budget.failed(1);
        assert!(budget.poll(119_999).is_none());
        assert_eq!(budget.poll(120_000), Some(RecoveryDecision::Reload { attempt: 3, kind: 1 }));
        budget.failed(2);
        assert_eq!(budget.poll(120_001), Some(RecoveryDecision::GiveUp { kind: 2 }));
        for at in [180_000, 599_999] {
            budget.failed(1);
            assert!(budget.poll(at).is_none());
        }
        assert!(budget.poll(600_000).is_none()); // No unsolicited retry after give-up.
        budget.failed(2);
        assert_eq!(budget.poll(600_000), Some(RecoveryDecision::Reload { attempt: 3, kind: 2 }));
        assert_eq!(budget.attempts.len(), 3);
    }

    #[test]
    fn reload_budgets_are_independent_for_each_webview() {
        let mut budgets = HashMap::<String, ReloadBudget>::new();
        for label in ["main", "child", "web-pane"] {
            let budget = budgets.entry(label.to_string()).or_default();
            budget.failed(1);
            assert_eq!(budget.poll(0), Some(RecoveryDecision::Reload { attempt: 1, kind: 1 }));
        }
        budgets.get_mut("main").unwrap().failed(2);
        assert!(budgets.get_mut("main").unwrap().poll(1).is_none());
        assert!(budgets.get_mut("child").unwrap().poll(60_000).is_none());
    }

    #[test]
    fn manual_cooldown_is_per_window_and_independent_of_auto_budget() {
        let mut budget = ReloadBudget::default();
        let mut manual = ManualReloadCooldown::default();
        budget.failed(1);
        assert_eq!(budget.poll(0), Some(RecoveryDecision::Reload { attempt: 1, kind: 1 }));
        budget.failed(RECONNECT_CLUSTER);
        assert!(budget.poll(59_999).is_none());
        assert_eq!(budget.poll(60_000), Some(RecoveryDecision::Reload { attempt: 2, kind: RECONNECT_CLUSTER }));
        budget.failed(RENDERER_SILENT);
        budget.failed(2);
        assert_eq!(budget.poll(120_000), Some(RecoveryDecision::Reload { attempt: 3, kind: 2 }));
        assert_eq!(manual.admit("main", 120_001), Ok(()));
        assert_eq!(manual.admit("other", 120_001), Ok(()));
        assert_eq!(manual.admit("main", 120_002).unwrap_err(), "renderer reload cooldown: try again in 10 seconds");
        assert_eq!(manual.admit("main", 130_000).unwrap_err(), "renderer reload cooldown: try again in 1 second");
        assert_eq!(manual.admit("main", 130_001), Ok(()));
        assert_eq!(manual.admit("main", 140_001), Ok(()));
        budget.failed(RENDERER_SILENT);
        assert_eq!(budget.poll(120_001), Some(RecoveryDecision::GiveUp { kind: RENDERER_SILENT }));
        assert_eq!(budget.attempts, VecDeque::from([0, 60_000, 120_000]));

        let label = "manual-does-not-pause";
        let mut lines = Vec::new();
        recovery_started(label, 140_001, false, &mut lines);
        assert!(lines.is_empty());
        let mut views = terminal_reconnects();
        let view = views.get_mut(label).unwrap();
        view.document_started(140_002);
        assert_eq!(view.request(140_003, "first", true), ReconnectDecision::Attach);
        views.remove(label);
    }

    #[test]
    fn terminal_cluster_survives_heartbeat_cancelling_a_delayed_silence_reload() {
        let mut budget = ReloadBudget::default();
        budget.failed(2);
        budget.poll(0).unwrap();
        let mut view = TerminalReconnects::new(1);
        budget.failed(RENDERER_SILENT);
        assert_eq!(budget.poll(45_001), None);
        assert_eq!(view.request(46_000, "first", true), ReconnectDecision::Attach);
        assert_eq!(view.request(47_000, "second", true), ReconnectDecision::Reload);
        budget.failed(RECONNECT_CLUSTER);
        // A returning heartbeat makes silence inactive while the cooldown runs.
        budget.discard_inactive(|kind| kind == RECONNECT_CLUSTER && view.reload_pending.is_some());
        assert_eq!(view.request(59_999, "first", true), ReconnectDecision::Suppress);
        assert_eq!(budget.poll(60_000), Some(RecoveryDecision::Reload { attempt: 2, kind: RECONNECT_CLUSTER }));
        view.recovery_started(60_000);
        view.document_started(60_001);
        assert_eq!(view.request(60_002, "first", true), ReconnectDecision::Attach);
    }

    #[test]
    fn the_window_menu_can_only_offer_discard_for_a_draft_refusal() {
        let mut result = ReloadUiResult::default();
        result.reloaded.push("other".into());
        assert_eq!(menu_result(&result, "main"), "failed");
        for (reason, expected) in [
            (reload_preparation::NO_RECEIPT, "failed"), (reload_preparation::NO_LAYOUT, "layout"),
            ("renderer reload cooldown: try again in 1 second", "cooldown"),
            (reload_preparation::NO_DRAFT, "unsaved"),
        ] {
            result.failed.insert("main".into(), reason.into());
            assert_eq!(menu_result(&result, "main"), expected);
        }
        assert_eq!(menu_result(&result, "other"), "reloaded");
    }

    #[test]
    fn manual_reload_finds_the_main_webview_of_a_window_with_a_web_pane() {
        let webviews = HashMap::from([("main", (1, "main")), ("web-pane-preview", (2, "main")), ("spare", (3, "spare"))]);
        let lookup = |label: &str| webviews.get(label).map(|(view, owner)| (*view, (*owner).to_owned()));
        let visible = || vec!["main".to_owned(), "native-only".to_owned()];
        assert_eq!(requested_main_webviews(None, visible, lookup), vec![("main".to_owned(), Some(1))]);
        assert_eq!(requested_main_webviews(Some("main".into()), visible, lookup), vec![("main".to_owned(), Some(1))]);
        assert_eq!(requested_main_webviews(Some("web-pane-preview".into()), visible, lookup), vec![("web-pane-preview".to_owned(), None)]);
    }

    fn request_cluster(label: &str, at: u64) -> ReloadRequest {
        let mut views = terminal_reconnects();
        let view = views.entry(label.into()).or_insert_with(|| TerminalReconnects::new(0));
        assert_eq!(view.request(at - 2_000, "first", true), ReconnectDecision::Attach);
        assert_eq!(view.request(at, "second", true), ReconnectDecision::Reload);
        view.reload_pending.unwrap()
    }

    #[test]
    fn every_exhausted_cluster_releases_the_wait_even_when_poll_is_silent() {
        let label = "exhausted-cluster";
        let mut budget = ReloadBudget::default();
        let mut lines = Vec::new();
        for at in [0, 60_000, 120_000] {
            budget.failed(RECONNECT_CLUSTER);
            let Some(RecoveryDecision::Reload { attempt, .. }) = budget.poll(at) else { panic!() };
            recovery_started(label, at, attempt >= MAX_RELOADS, &mut lines);
        }
        {
            let mut views = terminal_reconnects();
            let view = views.get_mut(label).unwrap();
            view.document_started(120_001);
            let until = view.take_pause_notice(120_002).unwrap();
            assert!(view.resume(until));
        }
        for at in [170_000, 230_000] {
            let id = request_cluster(label, at);
            budget.failed(RECONNECT_CLUSTER);
            let mut events = Vec::new();
            assert_eq!(automatic_preparation_with(label, RECONNECT_CLUSTER, &mut budget, at, &mut lines, None,
                |_, _| panic!("no attempt available"), |payload| events.push(payload)), Some(true));
            assert_eq!(budget.poll(at), (at == 170_000).then_some(RecoveryDecision::GiveUp { kind: RECONNECT_CLUSTER }));
            assert_eq!(events, vec![serde_json::json!({
                "label": label, "message": "",
                "documentId": id.document.to_string(), "requestId": id.request.to_string(),
            })]);
            let mut views = terminal_reconnects();
            let view = views.get_mut(label).unwrap();
            assert_eq!(view.request(at + 2_000, "second", true), ReconnectDecision::Attach);
            assert_eq!(view.request(at + 4_000, "first", true), ReconnectDecision::Attach);
        }
        assert_eq!(budget.attempts.len(), MAX_RELOADS);
        terminal_reconnects().remove(label);
    }

    #[test]
    fn a_cooldown_keeps_the_wait_until_the_preparation_is_actually_held() {
        let label = "waiting-cluster";
        let mut budget = ReloadBudget::default();
        budget.failed(1);
        budget.poll(0).unwrap();
        let id = request_cluster(label, 50_000);
        budget.failed(RECONNECT_CLUSTER);
        let mut lines = Vec::new();
        assert_eq!(automatic_preparation_with(label, RECONNECT_CLUSTER, &mut budget, 50_000, &mut lines, None,
            |_, _| panic!("too early"), |_| panic!("still pending")), Some(true));
        assert_eq!(budget.poll(50_000), None);
        assert_eq!(terminal_reconnects()[label].reload_pending, Some(id));
        let mut events = Vec::new();
        assert_eq!(automatic_preparation_with(label, RECONNECT_CLUSTER, &mut budget, 60_000, &mut lines, None,
            |_, _| Some(Err(Refusal::expired(false))), |payload| events.push(payload)), Some(false));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0]["requestId"], id.request.to_string());
        assert_eq!(lines.len(), 1);
        assert!(lines[0].ends_with("layout_reason=no_response drafts_reason=no_response"));
        assert_eq!(terminal_reconnects().remove(label).unwrap().reload_pending, None);
    }

    #[test]
    fn an_automatic_reload_waits_while_the_newest_draft_could_not_be_kept() {
        use crate::reload_drafts::{PutOutcome, ReloadDraftStore, MAX_ENTRY_BYTES};
        let label = "unsaved-cluster";
        let drafts = ReloadDraftStore::default();
        let ready = |window: &str| {
            let mut lines = Vec::new();
            assert_eq!(automatic_preparation_with(window, 1, &mut ReloadBudget::default(), 0, &mut lines,
                Some(&drafts), |_, _| Some(Ok(false)), |_| panic!("no unsaved draft")), Some(true));
            assert!(lines.is_empty());
        };
        ready(label);
        assert_eq!(drafts.put(label, "tab", 1, Some("fits".into()), 0), PutOutcome::Stored);
        ready(label);
        let huge = "x".repeat(MAX_ENTRY_BYTES + 1);
        assert_eq!(drafts.put(label, "tab", 2, Some(huge), 0), PutOutcome::TooLarge);
        let mut lines = Vec::new();
        let mut events = Vec::new();
        for at in [60_000, 120_000] {
            let id = request_cluster(label, at);
            assert_eq!(automatic_preparation_with(label, RECONNECT_CLUSTER, &mut ReloadBudget::default(), at,
                &mut lines, Some(&drafts), |_, _| panic!("unsaved draft"), |payload| events.push(payload)), Some(false));
            let event = events.last().unwrap();
            assert_eq!(event["documentId"], id.document.to_string());
            assert_eq!(event["requestId"], id.request.to_string());
        }
        assert_eq!(lines, vec![format!(
            "[watchdog] automatic renderer reload held webview={label} reason=unsaved_drafts layout_reason=not_checked drafts_reason=unsaved_drafts"
        ); 2]);
        assert_eq!(events.len(), 2);
        assert!(events[0]["message"].as_str().unwrap().contains(reload_preparation::NO_DRAFT));
        assert_eq!(events[1]["message"], "");
        ready("other-window");
        assert_eq!(drafts.put(label, "tab", 3, Some("short".into()), 0), PutOutcome::Stored);
        ready(label);
        terminal_reconnects().remove(label);
    }

    #[test]
    fn a_manual_reload_without_visible_windows_says_why() {
        let lookup = |_: &str| None::<(i32, String)>;
        assert!(requested_main_webviews(None, Vec::new, lookup).is_empty());
        let mut result = ReloadUiResult { reloaded: Vec::new(), failed: Default::default(), unsaved_drafts: Vec::new() };
        note_no_target(&mut result);
        assert!(result.reloaded.is_empty());
        assert_eq!(result.failed.len(), 1);
        assert_eq!(
            result.failed.get("window").map(String::as_str),
            Some("表示中の窓がありません。--window で指定してください")
        );
    }

    #[test]
    fn a_manual_reload_cancels_the_waiting_process_failure_without_changing_the_attempt_count() {
        let mut budget = ReloadBudget::default();
        budget.failed(1);
        assert_eq!(budget.poll(0), Some(RecoveryDecision::Reload { attempt: 1, kind: 1 }));
        budget.failed(2); // t=20 s: ProcessFailed inside the 60 s spacing stays waiting.
        assert!(budget.poll(20_000).is_none());
        assert_eq!(budget.pending, Some(2));
        budget.manual_reload_done(); // t=30 s: the operator reloaded by hand.
        assert!(budget.poll(30_000).is_none());
        assert!(budget.poll(60_000).is_none());
        assert_eq!(budget.attempts, VecDeque::from([0]));
        // A failure that happens after the manual reload is handled as usual.
        budget.failed(2);
        assert_eq!(budget.poll(60_001), Some(RecoveryDecision::Reload { attempt: 2, kind: 2 }));
        assert_eq!(budget.attempts, VecDeque::from([0, 60_001]));
    }

    #[cfg(not(target_os = "macos"))]
    #[test]
    fn a_manual_reload_forgets_the_waiting_failure_of_that_window_only() {
        let mut budgets = HashMap::<String, ReloadBudget>::new();
        for label in ["main", "mycmux-w1"] {
            let budget = budgets.entry(label.to_string()).or_default();
            budget.failed(1);
            assert!(matches!(budget.poll(0), Some(RecoveryDecision::Reload { attempt: 1, .. })));
            budget.failed(2);
        }
        forget_pending_auto_failure(&mut budgets, "main");
        forget_pending_auto_failure(&mut budgets, "not-a-window");
        assert!(budgets.get_mut("main").unwrap().poll(60_000).is_none());
        assert_eq!(budgets["main"].attempts.len(), 1);
        assert_eq!(budgets.get_mut("mycmux-w1").unwrap().poll(60_000),
            Some(RecoveryDecision::Reload { attempt: 2, kind: 2 }));
    }

    #[test]
    fn webview_creation_records_success_failure_and_warns_only_over_ten_seconds() {
        let normal = creation_line("child", "pane", Duration::from_secs(10), true);
        assert!(normal.contains("elapsed_ms=10000 success=true"));
        assert!(!normal.contains("WARN"));
        let slow = creation_line("child", "pane", Duration::from_millis(10_001), false);
        assert!(slow.contains("elapsed_ms=10001 success=false WARN slow creation"));
    }

    #[test]
    fn terminal_diagnostic_coalesces_only_named_events() {
        let sample: TerminalDiagnostic = serde_json::from_value(serde_json::json!({
            "kind": "renderer", "event": "coalesced", "session": "abcdef12",
            "numbers": {
                "coalesced": 3, "count_context_loss": 2, "count_manual_failed": 1, "count_private": 5,
                "count_exception_error": 1, "count_exception_type_error": 2,
                "count_exception_range_error": 3, "count_exception_unknown": 4,
                "count_headless_prompt_mismatch": 6, "count_exception_unapproved": 5
            }
        })).unwrap();
        let line = sample.line("main").unwrap();
        assert!(line.starts_with("[terminal-diagnostic] event=coalesced webview=main session=abcdef12"));
        for counter in ["coalesced=3", "count_context_loss=2", "count_manual_failed=1",
            "count_exception_error=1", "count_exception_type_error=2", "count_exception_range_error=3",
            "count_exception_unknown=4", "count_headless_prompt_mismatch=6"] {
            assert!(line.split_whitespace().any(|field| field == counter), "{counter}");
        }
        assert!(!line.contains("private"));
        assert!(!line.contains("unapproved"));
    }

    fn heartbeat() -> RendererHeartbeat {
        RendererHeartbeat {
            heap_used_mib: Some(64.0),
            long_tasks: 0,
            max_long_task_ms: 0.0,
            xterm_count: 3,
            pending_invokes: 0,
            heap_alert: false, live_count: 2, cache_count: 1, pending_tickets: 0,
            visibility: "visible".to_string(),
            focus: true,
            progress: None,
            input: None,
            ready_document: None,
        }
    }

    #[test]
    fn delayed_layers_log_once_and_recovery_reports_the_whole_delay() {
        for (layer, threshold) in [
            ("main thread", 3000),
            ("tokio", 2000),
            ("blocking pool", 2000),
        ] {
            let mut watch = DelayWatch::new(threshold);
            assert!(watch.pending(layer, threshold - 1).is_none());
            assert_eq!(
                watch.pending(layer, threshold).unwrap(),
                format!("[watchdog] {layer} late {threshold}ms")
            );
            assert!(watch.pending(layer, threshold + 1000).is_none());
            assert_eq!(
                watch.completed(layer, 5000),
                vec![format!("[watchdog] {layer} back after 5000ms")]
            );
            assert!(watch.completed(layer, 1).is_empty());
        }
    }

    #[test]
    fn a_probe_never_accumulates_callbacks_and_uses_the_completion_time() {
        let mut probe = Probe::new(3000);
        let stamp = probe.prepare(0).unwrap();
        let mut lines = Vec::new();
        for second in 1..=5 {
            probe.poll("main thread", second * 1000, &mut lines);
            assert!(probe.prepare(second * 1000).is_none());
        }
        assert_eq!(lines, vec!["[watchdog] main thread late 3000ms"]);
        stamp.complete_at(5500);
        probe.poll("main thread", 6000, &mut lines);
        assert_eq!(lines[1], "[watchdog] main thread back after 5500ms");
        assert!(probe.prepare(6000).is_some());
    }

    #[test]
    fn a_failed_main_thread_post_is_retried_without_resetting_the_delay() {
        let mut probe = Probe::new(3000);
        probe.prepare(0).unwrap();
        probe.outstanding = false;
        assert!(probe.prepare(1000).is_some());
        let mut lines = Vec::new();
        probe.poll("main thread", 3000, &mut lines);
        assert_eq!(lines, vec!["[watchdog] main thread late 3000ms"]);
    }

    #[test]
    fn healthy_probes_write_nothing_even_after_many_ticks() {
        let mut probe = Probe::new(2000);
        let mut lines = Vec::new();
        for second in 0..1000 {
            probe
                .prepare(second * 1000)
                .unwrap()
                .complete_at(second * 1000 + 1);
            probe.poll("tokio", second * 1000 + 100, &mut lines);
        }
        assert!(lines.is_empty());
    }

    #[test]
    fn shared_legacy_heartbeat_masks_silence_but_per_view_watches_do_not() {
        let mut legacy = RendererWatch::new(0);
        let mut watches = RendererWatches::default();
        watches.heartbeat("main", &heartbeat(), 0);
        for now in (30_000..=120_000).step_by(30_000) {
            legacy.heartbeat(&heartbeat(), now);
            watches.heartbeat("mycmux-w1", &heartbeat(), now);
            assert!(legacy.poll(now).is_none());
        }
        assert!(watches.poll(119_999, |_| true).is_empty());
        assert_eq!(watches.poll(120_000, |_| true), vec!["[watchdog] renderer silent webview=main"]);
    }

    #[test]
    fn per_view_renderer_metrics_keep_the_existing_prefix_and_rate_limits() {
        let mut watches = RendererWatches::default();
        for label in ["main", "mycmux-w1"] {
            let lines = watches.heartbeat(label, &heartbeat(), 0);
            assert_eq!(lines.len(), 1);
            assert!(lines[0].starts_with("[renderer] heap_used_mib=64.0 "));
            let formatted = format_with_memory(&lines[0], "4096");
            assert!(formatted.starts_with(&format!("[renderer] heap_used_mib=64.0 longtasks=0 max_longtask_ms=0.0 xterm=3 pending_invokes=0 visibility=visible focus=true webview={label} free_ram_mib=4096 ")));
            assert!(formatted.ends_with("live=2 cache=1 pending_tickets=0"));
            assert!(watches.heartbeat(label, &heartbeat(), 30_000).is_empty());
            assert_eq!(watches.heartbeat(label, &heartbeat(), 600_000).len(), 1);
        }
    }

    #[test]
    fn native_focus_only_reports_the_owner_and_view_kind() {
        let native = NativeFocus::new();
        let kind = |window, label| {
            native.observer(window, label)();
            native.latest().0
        };
        assert_eq!(kind("main", "main"), "main");
        assert_eq!(kind("main", "web-pane-private"), "main-child");
        assert_eq!(kind("mycmux-w2", "mycmux-w2"), "other");
        assert_eq!(kind("mycmux-w2", "web-pane-private"), "other-child");
    }

    #[test]
    fn focus_diagnostics_bind_the_owner_to_the_event_without_logging_tab_names() {
        let native = NativeFocus::new();
        let input = RendererInput::default();
        let first = native.observer("mycmux-w2", "web-pane-private");
        let second = native.observer("mycmux-w45", "web-pane-private");
        first();
        assert!(input.fields(&native).contains("wv2_window=mycmux-w2 last_wv2=other-child wv2_seq=1 "));
        second();
        assert!(input.fields(&native).contains("wv2_window=mycmux-w45 last_wv2=other-child wv2_seq=2 "));
        native.observer("mycmux-w2-private", "web-pane-private")();
        assert!(input.fields(&native).contains("wv2_window=unknown last_wv2=other-child wv2_seq=3 "));
        assert!(!input.fields(&native).contains("private"));
        native.observer("main", "main")();
        assert!(input.fields(&native).contains("wv2_window=main last_wv2=main wv2_seq=4 "));
    }

    #[test]
    fn focus_diagnostics_sequence_tracks_each_notification_even_for_the_same_kind() {
        let native = NativeFocus::new();
        let main = native.observer("main", "main");
        let child = native.observer("private-window", "web-pane-private-tab");
        let input = RendererInput::default();
        assert_eq!(native.latest(), ("unknown", 0, "unknown".into()));
        main();
        assert_eq!(native.latest(), ("main", 1, "main".into()));
        main();
        assert_eq!(native.latest(), ("main", 2, "main".into()));
        child();
        let fields = input.fields(&native);
        assert!(fields.ends_with("last_wv2=other-child wv2_seq=3 wv2_reg_fail=0 spare_created=0 spare_adopted=0"));
        assert!(!fields.contains("private"));
        assert_eq!(input.fields(&native), fields);
        main();
        assert_eq!(native.latest(), ("main", 4, "main".into()));
    }

    #[test]
    fn focus_diagnostics_count_spares_and_registration_gaps_without_inventing_focus() {
        let native = NativeFocus::new();
        let input = RendererInput::default();
        assert!(input.fields(&native).ends_with(
            "last_wv2=unknown wv2_seq=0 wv2_reg_fail=0 spare_created=0 spare_adopted=0"
        ));
        native.observer("main", "main")();
        // A spare can be created and claimed entirely between two heartbeats.
        native.spare_created();
        native.spare_adopted();
        assert!(input.fields(&native).ends_with(
            "last_wv2=main wv2_seq=1 wv2_reg_fail=0 spare_created=1 spare_adopted=1"
        ));
        native.spare_created();
        native.registration_failed();
        native.registration_failed();
        let fields = input.fields(&native);
        assert!(fields.ends_with("last_wv2=main wv2_seq=1 wv2_reg_fail=2 spare_created=2 spare_adopted=1"));
        assert_eq!(input.fields(&native), fields);
    }

    #[test]
    fn focus_diagnostics_stay_on_existing_input_lines_and_ignore_renderer_supplied_counters() {
        let mut watches = RendererWatches::default();
        let mut sample = heartbeat();
        assert!(!watches.heartbeat("main", &sample, 0)[0].contains("wv2_seq="));
        sample.input = Some(serde_json::from_value(serde_json::json!({
            "active": "composer", "wv2Seq": 999, "wv2RegFail": 999, "spareCreated": 999, "spareAdopted": 999
        })).unwrap());
        assert!(watches.heartbeat("main", &sample, 30_000).is_empty());
        let periodic = watches.heartbeat("main", &sample, 600_000);
        assert_eq!(periodic.len(), 1);
        assert!(periodic[0].starts_with("[renderer] "));
        assert!(periodic[0].contains(" active=composer "));
        sample.input = Some(RendererInput { active: "button".into(), pointerdown: 1, ..Default::default() });
        let click = watches.heartbeat("main", &sample, 630_000);
        assert_eq!(click.len(), 1);
        assert!(click[0].starts_with("[renderer-input] webview=main focus=true active=button "));
        for line in [&periodic[0], &click[0]] {
            assert!(line.ends_with("last_wv2=unknown wv2_seq=0 wv2_reg_fail=0 spare_created=0 spare_adopted=0"));
        }
    }

    #[test]
    fn input_samples_cover_active_intervals_without_changing_the_renderer_schedule() {
        let mut watches = RendererWatches::default();
        let mut sample = heartbeat();
        sample.focus = false;
        sample.input = Some(serde_json::from_value(serde_json::json!({
            "active": "xterm", "keydown": 3, "prevented": 1, "synthetic": 1,
            "docKeydown": 2, "pointerdown": 4, "beforeinput": 1,
            "fieldClicks": 2, "unfocusedFieldClicks": 1,
            "composing": true, "grouping": true, "bodyInert": true, "modal": false
        })).unwrap());
        let first = watches.heartbeat("main", &sample, 0);
        assert_eq!(first.len(), 1);
        assert!(first[0].starts_with("[renderer] "));
        assert!(first[0].contains("focus=false webview=main"));
        assert!(first[0].contains("active=xterm keydown=3 prevented=1 synthetic=1 doc_keydown=2 pointerdown=4 beforeinput=1 composing=true grouping=true body_inert=true modal=false field_clicks=2 unfocused_field_clicks=1 wv2_window="));

        sample.input = Some(RendererInput { active: "private\ntext".into(), pointerdown: 1, ..Default::default() });
        let click = watches.heartbeat("main", &sample, 30_000);
        assert_eq!(click.len(), 1);
        assert!(click[0].starts_with("[renderer-input] webview=main focus=false active=other keydown=0 "));
        assert!(!click[0].contains("private"));
        sample.input = Some(RendererInput { keydown: 1, ..Default::default() });
        assert_eq!(watches.heartbeat("main", &sample, 60_000).len(), 1);
        sample.input = Some(RendererInput::default());
        assert!(watches.heartbeat("main", &sample, 90_000).is_empty());
        assert!(watches.heartbeat("main", &sample, 600_000)[0].starts_with("[renderer] "));
    }

    #[test]
    fn a_spare_heartbeat_cannot_conceal_a_silent_main_renderer() {
        let mut watches = RendererWatches::default();
        watches.heartbeat("main", &heartbeat(), 0);
        for now in (30_000..=120_000).step_by(30_000) {
            watches.heartbeat("mycmux-w1", &heartbeat(), now);
        }
        assert_eq!(watches.poll(120_000, |_| true), vec!["[watchdog] renderer silent webview=main"]);
        assert!(watches.poll(130_000, |_| true).is_empty());
        let back = watches.heartbeat("main", &heartbeat(), 135_000);
        assert_eq!(back[0], "[watchdog] renderer back after 135s webview=main");
        assert!(watches.heartbeat("mycmux-w1", &heartbeat(), 135_000).is_empty());
    }
    #[test]
    fn a_live_main_heartbeat_cannot_conceal_a_silent_child_renderer() {
        let mut watches = RendererWatches::default();
        watches.heartbeat("mycmux-w2", &heartbeat(), 0);
        watches.heartbeat("main", &heartbeat(), 120_000);
        assert_eq!(watches.poll(120_000, |_| true), vec!["[watchdog] renderer silent webview=mycmux-w2"]);
    }
    #[test]
    fn destroyed_renderers_are_pruned_without_false_silence() {
        let mut watches = RendererWatches::default();
        watches.heartbeat("closed", &heartbeat(), 0);
        assert!(watches.poll(120_000, |_| false).is_empty());
        assert!(watches.views.is_empty());
    }
    #[test]
    fn a_hidden_page_cannot_trigger_a_blocked_layout_notice() {
        let mut watch = RendererWatch::new(0);
        let mut sample = heartbeat();
        watch.heartbeat(&sample, 100);
        watch.poll(120_099);
        assert!(!watch.long_visible_gap(120_099));
        watch.poll(120_100);
        assert!(watch.long_visible_gap(120_100));
        sample.visibility = "hidden".into();
        watch.heartbeat(&sample, 120_101);
        watch.poll(500_000);
        assert!(!watch.long_visible_gap(500_000));
        sample.visibility = "visible".into();
        watch.heartbeat(&sample, 500_000);
        assert!(!watch.long_visible_gap(500_001));
    }

    #[test]
    fn heartbeat_only_gaps_log_both_timing_and_backlog_but_never_reload() {
        for gap in [64, 46, 73, 55, 496, 509, 98, 81] {
            let mut watches = RendererWatches::default();
            let mut sample = heartbeat();
            sample.progress = Some(RendererProgress {
                timer_delay_ms: 42, longest_frame_ms: 0,
                work_kind: RendererWork::Unknown, work_ms: 0,
            });
            sample.pending_invokes = 30;
            watches.heartbeat("main", &sample, 0);
            assert_eq!(watches.poll(45_000, |_| true).len(), 1);
            assert_eq!(watches.silence_failures.len(), 1);
            assert!(watches.silence_failures.iter().all(|event|
                !auto_failure_active(&event.webview, event.kind, gap * 1000)));
            let lines = watches.heartbeat("main", &sample, gap * 1000);
            assert!(lines.iter().any(|line| line.contains(&format!("renderer back after {gap}s"))));
            assert!(lines.iter().any(|line| format_with_memory(line, "768")
                .contains("timer_delay_ms=42 pending_invokes=30 webview=main free_ram_mib=768")));
        }
    }

    #[test]
    fn visible_renderer_logs_an_early_gap_and_measured_work_on_return() {
        let mut watches = RendererWatches::default();
        let mut sample = heartbeat();
        sample.progress = Some(RendererProgress {
            timer_delay_ms: 0, longest_frame_ms: 250, work_kind: RendererWork::UserCallback, work_ms: 150,
        });
        watches.heartbeat("main", &sample, 1000);
        assert!(watches.poll(45_999, |_| true).is_empty());
        let gap = watches.poll(46_000, |_| true);
        assert_eq!(gap, vec!["[watchdog] renderer silent heartbeat_gap_ms=45000 since_last_heartbeat_threshold_ms=45000 last_work=user-callback last_work_ms=150 last_frame_ms=250 webview=main"]);
        assert!(watches.poll(60_000, |_| true).is_empty());

        sample.progress = Some(RendererProgress {
            timer_delay_ms: 50_429, longest_frame_ms: 50_000, work_kind: RendererWork::StyleLayout, work_ms: 42_000,
        });
        let lines = watches.heartbeat("main", &sample, 81_429);
        let stall = lines.iter().find(|line| line.starts_with("[renderer-stall]")).unwrap();
        assert_eq!(format_with_memory(stall, "3726"),
            "[renderer-stall] timer_delay_ms=50429 max_longtask_ms=0.0 longest_frame_ms=50000 work=style-layout work_ms=42000 webview=main free_ram_mib=3726");
    }

    #[test]
    fn l3_105_reported_timer_gap_is_bounded_by_host_awake_elapsed_time() {
        let mut watch = RendererWatch::new(0);
        let mut sample = heartbeat();
        sample.visibility = "visible".into();
        assert!(!watch.heartbeat(&sample, 0).is_empty());
        sample.progress = Some(RendererProgress {
            timer_delay_ms: 120_000, longest_frame_ms: 0,
            work_kind: RendererWork::Unknown, work_ms: 0,
        });
        assert!(!watch.heartbeat(&sample, 30_000).iter().any(|line| line.starts_with("[renderer-stall]")));
        assert!(watch.heartbeat(&sample, 180_000).iter().any(|line| line.starts_with("[renderer-stall]")));
    }

    #[test]
    fn l3_fix2_22_initial_renderer_sample_does_not_count_unobserved_sleep_as_a_stall() {
        let mut watches = RendererWatches::default();
        let mut sample = heartbeat();
        sample.visibility = "visible".into();
        sample.progress = Some(RendererProgress {
            timer_delay_ms: 120_000, longest_frame_ms: 0,
            work_kind: RendererWork::Unknown, work_ms: 0,
        });
        assert!(!watches.heartbeat("main", &sample, 30_000).iter()
            .any(|line| line.starts_with("[renderer-stall]")));
        assert!(watches.heartbeat("main", &sample, 180_000).iter()
            .any(|line| line.starts_with("[renderer-stall]")));
    }

    #[test]
    fn a_renderer_is_silent_after_two_minutes_and_logs_its_return_once() {
        let mut watch = RendererWatch::new(0);
        assert!(watch.poll(119_999).is_none());
        assert_eq!(watch.poll(120_000).unwrap(), "[watchdog] renderer silent");
        assert!(watch.poll(130_000).is_none());
        let lines = watch.heartbeat(&heartbeat(), 135_000);
        assert_eq!(lines[0], "[watchdog] renderer back after 135s");
        assert_eq!(lines.len(), 2);
        assert!(watch.heartbeat(&heartbeat(), 165_000).is_empty());
        assert!(watch.poll(284_999).is_none());
        assert!(watch.poll(285_000).is_some());
    }

    #[test]
    fn renderer_metrics_are_periodic_or_long_and_are_rate_limited() {
        let mut watch = RendererWatch::new(0);
        let mut sample = heartbeat();
        assert_eq!(watch.heartbeat(&sample, 0).len(), 1);
        for now in (30_000..600_000).step_by(30_000) {
            assert!(watch.heartbeat(&sample, now).is_empty());
        }
        assert_eq!(watch.heartbeat(&sample, 600_000).len(), 1);
        sample.max_long_task_ms = 1000.0;
        assert_eq!(watch.heartbeat(&sample, 630_000).len(), 1);
        assert!(watch.heartbeat(&sample, 630_001).is_empty());
        assert_eq!(watch.heartbeat(&sample, 660_000).len(), 1);
    }

    #[test]
    fn renderer_heartbeat_uses_the_shared_camel_case_schema() {
        let json = serde_json::to_value(heartbeat()).unwrap();
        assert_eq!(
            json,
            serde_json::json!({ "heapUsedMib": 64.0, "longTasks": 0,
            "maxLongTaskMs": 0.0, "xtermCount": 3, "heapAlert": false,
            "liveCount": 2, "cacheCount": 1, "pendingTickets": 0, "pendingInvokes": 0,
            "visibility": "visible", "focus": true })
        );
        let parsed: RendererHeartbeat = serde_json::from_value(json).unwrap();
        assert_eq!(parsed.xterm_count, 3);
        let legacy: RendererHeartbeat = serde_json::from_value(serde_json::json!({
            "heapUsedMib": 64.0, "longTasks": 0, "maxLongTaskMs": 0.0, "xtermCount": 3,
            "pendingInvokes": 7, "visibility": "visible", "focus": true
        })).unwrap();
        assert_eq!(legacy.pending_invokes, 7);
        assert_eq!(legacy.pending_tickets, 0);
        assert!(legacy.ready_document.is_none());
        let mut ready = serde_json::to_value(heartbeat()).unwrap();
        ready["readyDocument"] = serde_json::json!(["publisher", 7]);
        let parsed: RendererHeartbeat = serde_json::from_value(ready).unwrap();
        assert_eq!(parsed.ready_document, Some(("publisher".into(), 7)));
    }

    #[test]
    fn terminal_diagnostic_queue_reports_dropped_count_on_the_next_writable_enqueue() {
        let (queue, receiver) = mpsc::sync_channel(2);
        let dropped = AtomicU64::new(0);
        enqueue_log_with_drop_count(&queue, &dropped, "first".into());
        enqueue_log_with_drop_count(&queue, &dropped, "second".into());
        enqueue_log_with_drop_count(&queue, &dropped, "private discarded content".into());
        enqueue_log_with_drop_count(&queue, &dropped, "another discarded line".into());
        assert_eq!(dropped.load(Ordering::Relaxed), 2);
        assert_eq!(receiver.try_recv().unwrap(), ("first".to_string(), 0));
        enqueue_log_with_drop_count(&queue, &dropped, "resumed".into());
        assert_eq!(receiver.try_recv().unwrap(), ("second".to_string(), 0));
        assert_eq!(receiver.try_recv().unwrap(), ("resumed".to_string(), 2));
        assert_eq!(dropped.load(Ordering::Relaxed), 0);
    }

    #[test]
    fn terminal_diagnostic_never_serializes_terminal_text_or_exception_values() {
        let sample: TerminalDiagnostic = serde_json::from_value(serde_json::json!({
            "kind": "renderer", "event": "context-loss", "session": "secret/title/path",
            "numbers": {"attempt": 2, "secret_body": 99}, "requested": "secret OSC",
            "actual": "webgl", "exception": "secret/key", "reason": "secret/path"
        })).unwrap();
        let line = sample.line("main").unwrap();
        assert!(line.contains("session=unknown"));
        assert!(line.contains("attempt=2"));
        assert!(!line.contains("secret"));
        assert!(!line.contains("OSC"));
    }

    #[test]
    fn terminal_diagnostic_distinguishes_stalls_and_keeps_only_known_fields() {
        for (value, expected) in [("channel", "channel"), ("write", "write"), ("private input", "unknown")] {
            let sample: TerminalDiagnostic = serde_json::from_value(serde_json::json!({
                "kind": "progress", "event": "stall", "session": "private title",
                "reason": "channel", "stall": value,
                "numbers": {"resync_failures": 6, "resync_pending": 1, "suppressed_ms": 42_000, "private text": 3},
            })).unwrap();
            let line = sample.line("main").unwrap();
            assert!(line.contains("reason=channel"));
            assert!(line.contains(&format!("stall={expected}")));
            assert!(line.contains("resync_failures=6"));
            assert!(line.contains("resync_pending=1"));
            assert!(line.contains("suppressed_ms=42000"));
            assert!(!line.contains("private"));
        }
        let end: TerminalDiagnostic = serde_json::from_value(serde_json::json!({
            "kind": "recovery", "event": "end", "session": "abcdef12",
            "reason": "channel", "numbers": {"no_new_output": 1},
        })).unwrap();
        assert!(end.line("main").unwrap().contains("no_new_output=1"));
    }

    #[test]
    fn terminal_diagnostic_marks_unmatched_frontend_offsets_unknown_and_omits_backend_fields() {
        let sample: TerminalDiagnostic = serde_json::from_value(serde_json::json!({
            "kind": "progress", "event": "stall", "session": "abcdef12", "actual": "webgl",
            "numbers": {"generation": 3, "received_end": 15, "observed_at_ms": 1000,
                        "backend_observed_at_ms": 2000, "backend_end": 99, "bytes": 5}
        })).unwrap();
        let line = sample.line("main").unwrap();
        assert!(line.contains("generation=3"));
        assert!(line.contains("received_end=15"));
        assert!(line.contains("parsed_end=unknown"));
        assert!(!line.contains("backend_"));
        assert!(!line.contains("bytes="));
    }

    #[test]
    fn drop_metadata_preserves_the_existing_scanner_prefixes() {
        let enter = format_with_memory("[pty] session=abcdef12 frontend drop enter |diag-meta| reason=stale_ack", "4096");
        assert!(enter.contains("frontend drop enter free_ram_mib=4096 reason=stale_ack"));
        let exit = format_with_memory("[pty] session=abcdef12 frontend drop exit after_ms=1000 |diag-meta| outcome=closed", "4096");
        assert!(exit.contains("frontend drop exit after_ms=1000 free_ram_mib=4096 outcome=closed"));
    }

    #[test]
    fn heap_alert_is_logged_before_the_periodic_deadline() {
        let mut watches = RendererWatches::default();
        let mut sample = heartbeat();
        watches.heartbeat("main", &sample, 0);
        sample.heap_alert = true;
        assert!(watches.heartbeat("main", &sample, 30_000)[0].contains("pending_tickets=0"));
    }

    #[test]
    fn error_and_drop_logs_are_first_then_once_a_minute_with_paired_recovery() {
        let now = Instant::now();
        let mut limit = RateLimit::default();
        assert!(limit.allow_at(now));
        assert!(!limit.allow_at(now + Duration::from_secs(59)));
        assert!(limit.allow_at(now + Duration::from_secs(60)));
        let mut drop = OutputDropLog::default();
        assert!(drop.transition(false, now).is_none());
        assert_eq!(drop.transition(true, now).unwrap(), "frontend drop enter");
        assert!(drop
            .transition(true, now + Duration::from_secs(2))
            .is_none());
        assert_eq!(
            drop.transition(false, now + Duration::from_secs(5))
                .unwrap(),
            "frontend drop exit after_ms=5000"
        );
        assert!(drop
            .transition(true, now + Duration::from_secs(10))
            .is_none());
        assert!(drop
            .transition(false, now + Duration::from_secs(11))
            .is_none());
        assert!(drop
            .transition(true, now + Duration::from_secs(60))
            .is_some());
    }
}
