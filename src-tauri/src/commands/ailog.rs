//! Tauri command surface for the AI session log analytics module.
//!
//! Every command here is declared async: each one opens a SQLite connection
//! and reads from disk, which must never happen on the main thread. Keeping
//! them all async is also what keeps `tests/test_command_sync_contract.py`
//! green without extending its allowlist.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

use crate::ailog::digest;
use crate::ailog::report_runtime::{self, Lane, ReportRequest};
use crate::ailog::index::{self, IndexOptions, IndexProgress};
use crate::ailog::summarize::{self, SummarizeProgress};
use crate::ailog::{query, usage, Filters, Range};

pub const INDEX_PROGRESS_EVENT: &str = "ailog://index-progress";
pub const SUMMARIZE_PROGRESS_EVENT: &str = "ailog://summarize-progress";

/// Live indexer state. One indexing pass runs at a time; a second start
/// request is refused rather than queued so two writers can never race.
struct IndexerState {
    hold: Mutex<Option<index::IndexHold>>,
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    files_done: AtomicUsize,
    files_total: AtomicUsize,
    sessions: AtomicUsize,
    reimport: Mutex<Option<index::ReimportSummary>>,
    last_finished_at: Mutex<i64>,
    last_error: Mutex<Option<String>>,
}

/// Summary work owns an external CLI child, so its cancellation state also
/// keeps the handle needed to terminate that child immediately.
struct SummarizerState {
    running: AtomicBool,
    cancel: Arc<AtomicBool>,
    sessions_done: AtomicUsize,
    sessions_total: AtomicUsize,
    sessions_remaining: AtomicUsize,
    sessions_skipped: AtomicUsize,
    stop_reason: Mutex<Option<String>>,
    estimated_input_chars: AtomicUsize,
    input_tokens: AtomicUsize,
    output_tokens: AtomicUsize,
    started_at: Mutex<i64>,
    last_finished_at: Mutex<i64>,
    last_error: Mutex<Option<String>>,
    children: summarize::ChildRegistry,
    active_sessions: summarize::SessionSummaryRegistry,
}

impl SummarizerState {
    fn new() -> Self {
        Self {
            running: AtomicBool::new(false),
            cancel: Arc::new(AtomicBool::new(false)),
            sessions_done: AtomicUsize::new(0),
            sessions_total: AtomicUsize::new(0),
            sessions_remaining: AtomicUsize::new(0),
            sessions_skipped: AtomicUsize::new(0),
            stop_reason: Mutex::new(None),
            estimated_input_chars: AtomicUsize::new(0),
            input_tokens: AtomicUsize::new(0),
            output_tokens: AtomicUsize::new(0),
            started_at: Mutex::new(0),
            last_finished_at: Mutex::new(0),
            last_error: Mutex::new(None),
            children: Arc::new(Mutex::new(HashMap::new())),
            active_sessions: Arc::new(Mutex::new(HashSet::new())),
        }
    }
}

impl IndexerState {
    fn new() -> Self {
        Self {
            hold: Mutex::new(None),
            running: AtomicBool::new(false),
            cancel: Arc::new(AtomicBool::new(false)),
            files_done: AtomicUsize::new(0),
            files_total: AtomicUsize::new(0),
            sessions: AtomicUsize::new(0),
            reimport: Mutex::new(None),
            last_finished_at: Mutex::new(0),
            last_error: Mutex::new(None),
        }
    }

    async fn run_index_job(
        &self,
        mut options: IndexOptions,
        args: IndexStartArgs,
        sink: Option<index::ProgressSink>,
        scheduled: bool,
    ) -> bool {
        // Panel refreshes and regular ticks must not downgrade a pending rebuild.
        options.full = args.full || self.hold.lock().unwrap_or_else(|e| e.into_inner()).is_some_and(|job| job.full);
        let full = options.full;
        *self.reimport.lock().unwrap_or_else(|e| e.into_inner()) =
            full.then(index::ReimportSummary::default);
        let result = index::run_index(options, self.cancel.clone(), sink).await;
        let completed = result.as_ref().is_ok_and(|r| !r.cancelled && r.storage_hold.is_none());
        *self.hold.lock().unwrap_or_else(|e| e.into_inner()) =
            result.as_ref().ok().and_then(|report| report.storage_hold);
        match result {
            Ok(report) if report.storage_hold.is_some() => {}
            Ok(report) => {
                self.sessions.store(report.sessions, Ordering::Relaxed);
                *self
                    .last_finished_at
                    .lock()
                    .unwrap_or_else(|err| err.into_inner()) = now_ms();
                if full {
                    // Never forward source paths or OS errors to the panel.
                    let summary = report.reimport;
                    if !report.cancelled && summary.missing + summary.unreadable > 0 {
                        *self.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                            Some("取り込み直しで前のまま残した会話があります。".into());
                        *self.reimport.lock().unwrap_or_else(|e| e.into_inner()) = Some(summary);
                    }
                } else if !report.errors.is_empty() {
                    *self.last_error.lock().unwrap_or_else(|err| err.into_inner()) =
                        Some(report.errors.join("; "));
                }
            }
            Err(err) => {
                *self
                    .last_error
                    .lock()
                    .unwrap_or_else(|error| error.into_inner()) = Some(err);
            }
        }
        scheduled && completed
    }
}

fn indexer_state() -> &'static IndexerState {
    static STATE: OnceLock<IndexerState> = OnceLock::new();
    STATE.get_or_init(IndexerState::new)
}

pub(crate) fn deferred_index() -> Option<index::IndexHold> {
    *indexer_state().hold.lock().unwrap_or_else(|e| e.into_inner())
}

fn summarizer_state() -> &'static SummarizerState {
    static STATE: OnceLock<SummarizerState> = OnceLock::new();
    STATE.get_or_init(SummarizerState::new)
}

// Only duplicate starts conflict. Database transactions serialize writes
// without holding up ingestion while the summary CLI is running.
fn try_start_job(running: &AtomicBool) -> bool {
    running.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_ok()
}

/// Digest generation can run an external CLI for up to two minutes.  It owns
/// its own gate so it never blocks an index or summary start merely by waiting
/// for a read-only daily report to finish.
fn digest_gate() -> &'static AtomicBool {
    static GATE: AtomicBool = AtomicBool::new(false);
    &GATE
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn open() -> Result<rusqlite::Connection, String> {
    let path = crate::ailog::db_path()?;
    crate::ailog::db::reader(&path)
}

async fn blocking_report<T: Send + 'static>(
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    report_runtime::runtime().run("", "legacy", None, Lane::Light, open, f).await
}

async fn scoped_report<T: Send + 'static>(
    window: tauri::Window, endpoint: &'static str, request: Option<ReportRequest>, lane: Lane,
    f: impl FnOnce(&rusqlite::Connection) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    report_runtime::runtime().run(window.label(), endpoint, request, lane, open, f).await
}

async fn scoped_cached_heavy_report<T: crate::ailog::report_cache::Report + Send + 'static>(
    window: tauri::Window, endpoint: &'static str, request: Option<ReportRequest>,
    range: Range, filters: Filters, name: &'static str, axes: Vec<String>,
    build: impl FnOnce(&rusqlite::Connection,&Range,&Filters,i64) -> Result<T,String> + Send + 'static,
) -> Result<T,String> {
    crate::ailog::report_cache::heavy_report(report_runtime::runtime(),window.label(),endpoint,request,
        open,range,filters,name,axes,now_ms(),build).await
}

fn open_writer() -> Result<rusqlite::Connection, String> {
    let path = crate::ailog::db_path()?;
    crate::ailog::db::writer(&path)
}

// ---------------------------------------------------------------------------
// Indexing
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStartArgs {
    #[serde(default)]
    pub full: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStartResult {
    pub started: bool,
    pub already_running: bool,
}

#[tauri::command(async)]
pub async fn ailog_index_start(
    app: AppHandle,
    args: IndexStartArgs,
) -> Result<IndexStartResult, String> {
    start_index(app, args, false).await
}

pub(crate) async fn start_index(
    app: AppHandle,
    args: IndexStartArgs,
    scheduled: bool,
) -> Result<IndexStartResult, String> {
    let config_app=app.clone();
    let fallback_root=crate::util::task::run_blocking("ailog_fallback_config",move || {
        Ok(crate::db::storage::load(&config_app)?.settings.ailog_claude_fallback_root
            .filter(|s|!s.trim().is_empty()).map(std::path::PathBuf::from))
    }).await?;
    let state = indexer_state();
    if !try_start_job(&state.running) {
        return Ok(IndexStartResult {
            started: false,
            already_running: true,
        });
    }

    state.cancel.store(false, Ordering::SeqCst);
    state.files_done.store(0, Ordering::Relaxed);
    state.files_total.store(0, Ordering::Relaxed);
    state.sessions.store(0, Ordering::Relaxed);
    *state
        .last_error
        .lock()
        .unwrap_or_else(|err| err.into_inner()) = None;

    let db_path = match crate::ailog::db_path() {
        Ok(path) => path,
        Err(err) => {
            state.running.store(false, Ordering::SeqCst);
            return Err(err);
        }
    };

    let mut options = IndexOptions::new(db_path);
    options.claude_fallback_root = fallback_root;

    // The pass owns its own tasks and reports back through the event channel;
    // the command returns as soon as it has been handed off so the UI is never
    // blocked behind a multi-minute first index.
    tauri::async_runtime::spawn(async move {
        let sink: index::ProgressSink = {
            let app = app.clone();
            Arc::new(move |progress: IndexProgress| {
                let state = indexer_state();
                state
                    .files_done
                    .store(progress.files_done, Ordering::Relaxed);
                state
                    .files_total
                    .store(progress.files_total, Ordering::Relaxed);
                if progress.sessions > 0 {
                    state.sessions.store(progress.sessions, Ordering::Relaxed);
                }
                let _ = app.emit(INDEX_PROGRESS_EVENT, progress);
            })
        };

        let summarize = state.run_index_job(options, args, Some(sink), scheduled).await;
        state.running.store(false, Ordering::SeqCst);
        if summarize {
            let _ = start_summary(app, None, None, None, true);
        }
    });

    Ok(IndexStartResult {
        started: true,
        already_running: false,
    })
}

// ---------------------------------------------------------------------------
// LLM summaries (F3)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeStartResult {
    pub started: bool,
    pub already_running: bool,
    pub target_count: usize,
    pub estimated_input_chars: usize,
}

#[tauri::command(async)]
pub async fn ailog_summarize_start(
    app: AppHandle,
    batch_size: Option<u32>,
    force: Option<bool>,
    range: Option<Range>,
) -> Result<SummarizeStartResult, String> {
    start_summary(app, batch_size, force, range, false)
}

const SUMMARY_DISABLED: &str = "要約を停止しました。設定で「AI 連携」と「会話の要約」を確認してください。";
const SUMMARY_READ_ERROR: &str = "要約の記録を読み書きできません。時間をおいてもう一度お試しください。";

pub(crate) fn load_auto_summary_config<T: crate::db::storage::PersistentDataTarget + ?Sized>(
    target: &T,
) -> Option<crate::ai::AiConfig> {
    let mut settings = crate::db::storage::load_for_ai(target).ok()?.settings;
    crate::ai::shared_settings::apply(&mut settings);
    auto_summary_config(&settings)
}

fn auto_summary_config(settings: &crate::db::storage::AppSettings) -> Option<crate::ai::AiConfig> {
    if settings.ailog_auto_summary_enabled != Some(true) {
        return None;
    }
    crate::ai::feature_config(settings, crate::ai::AiFeature::SessionSummary)
}

// Called from the blocking worker after it owns both the session and the CLI slot.
fn summary_before_send(
    app: &AppHandle,
    automatic: bool,
    resolve: impl Fn() -> Option<crate::ai::AiConfig>,
) -> Result<crate::ai::AiConfig, &'static str> {
    let ai = resolve().ok_or(SUMMARY_DISABLED)?;
    let mut memory = sysinfo::System::new();
    memory.refresh_memory();
    summarize::check_memory(ai.provider, automatic, memory.available_memory())?;
    tokio::runtime::Handle::current().block_on(
        crate::commands::usage::check_summary_quota(app, ai.provider),
    )?;
    // The usage request can outlive an account or settings change.
    if resolve().as_ref() != Some(&ai) {
        return Err(SUMMARY_DISABLED);
    }
    memory.refresh_memory();
    summarize::check_memory(ai.provider, automatic, memory.available_memory())?;
    Ok(ai)
}

fn finish_summary(app: &AppHandle, state: &SummarizerState) {
    let now = now_ms();
    *state.last_finished_at.lock().unwrap_or_else(|e| e.into_inner()) = now;
    let status = summarize_status_with(state, now);
    state.running.store(false, Ordering::SeqCst);
    // Both windows read the completed status when they receive this event.
    let _ = app.emit(SUMMARIZE_PROGRESS_EVENT, SummarizeProgress {
        phase: "done".into(),
        sessions_done: status.sessions_done,
        sessions_total: status.sessions_total,
        sessions_remaining: status.sessions_remaining,
        sessions_skipped: status.sessions_skipped,
        elapsed_ms: status.elapsed_ms,
    });
}

fn start_summary(
    app: AppHandle,
    batch_size: Option<u32>,
    force: Option<bool>,
    range: Option<Range>,
    automatic: bool,
) -> Result<SummarizeStartResult, String> {
    let ai_app = app.clone();
    let resolve = move || {
        if automatic {
            load_auto_summary_config(&ai_app)
        } else {
            crate::ai::resolve(&ai_app, crate::ai::AiFeature::SessionSummary)
        }
    };
    let initial = resolve().ok_or("ai_disabled")?;
    let check_app = app.clone();
    let ai_now = move || summary_before_send(&check_app, automatic, &resolve);
    let state = summarizer_state();
    if !try_start_job(&state.running) {
        return Ok(SummarizeStartResult {
            started: false,
            already_running: true,
            target_count: 0,
            estimated_input_chars: 0,
        });
    }
    state.cancel.store(false, Ordering::SeqCst);
    state.sessions_done.store(0, Ordering::Relaxed);
    state.sessions_total.store(0, Ordering::Relaxed);
    state.sessions_remaining.store(0, Ordering::Relaxed);
    state.sessions_skipped.store(0, Ordering::Relaxed);
    *state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()) = None;
    state.estimated_input_chars.store(0, Ordering::Relaxed);
    state.input_tokens.store(0, Ordering::Relaxed);
    state.output_tokens.store(0, Ordering::Relaxed);
    *state
        .started_at
        .lock()
        .unwrap_or_else(|err| err.into_inner()) = now_ms();
    *state
        .last_error
        .lock()
        .unwrap_or_else(|err| err.into_inner()) = None;
    let cancel = state.cancel.clone();
    let children = state.children.clone();
    let size = summarize::clamp_batch_size(batch_size);
    let force = force.unwrap_or(false);
    let summary_range = range
        .unwrap_or(Range {
            preset: Some("7d".to_string()),
            ..Default::default()
        })
        .resolve(now_ms())
        .0;
    let estimate = crate::ailog::db_path().and_then(|path| {
        let conn = crate::ailog::db::reader(&path)?;
        let (count, chars) = summarize::estimate_pending(&conn, size, force, summary_range)?;
        Ok((path, count, chars))
    });
    let (db_path, target_count, estimated_input_chars) = match estimate {
        Ok(value) => value,
        Err(_) => {
            *state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(SUMMARY_READ_ERROR.into());
            finish_summary(&app, state);
            return Err(SUMMARY_READ_ERROR.into());
        }
    };
    state.sessions_total.store(target_count, Ordering::Relaxed);
    state
        .sessions_remaining
        .store(target_count, Ordering::Relaxed);
    state
        .estimated_input_chars
        .store(estimated_input_chars, Ordering::Relaxed);
    // Do not even reopen transcripts on a low-memory scheduled pass.
    if automatic && target_count > 0 {
        let mut memory = sysinfo::System::new();
        memory.refresh_memory();
        if let Err(reason) = summarize::check_memory(initial.provider, true, memory.available_memory()) {
            *state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()) = Some(reason.into());
            finish_summary(&app, state);
            return Err(reason.into());
        }
    }
    tauri::async_runtime::spawn(async move {
        let sink: summarize::ProgressSink = {
            let app = app.clone();
            Arc::new(move |progress: SummarizeProgress| {
                let state = summarizer_state();
                state
                    .sessions_done
                    .store(progress.sessions_done, Ordering::Relaxed);
                state
                    .sessions_total
                    .store(progress.sessions_total, Ordering::Relaxed);
                state
                    .sessions_remaining
                    .store(progress.sessions_remaining, Ordering::Relaxed);
                state.sessions_skipped.store(progress.sessions_skipped, Ordering::Relaxed);
                let _ = app.emit(SUMMARIZE_PROGRESS_EVENT, progress);
            })
        };
        let result = summarize::run_summarize(
            db_path,
            size,
            force,
            summary_range,
            ai_now,
            cancel,
            children,
            summarizer_state().active_sessions.clone(),
            Some(sink),
        )
        .await;
        let state = summarizer_state();
        match result {
            Ok(report) => {
                state
                    .sessions_done
                    .store(report.sessions_done, Ordering::Relaxed);
                state
                    .sessions_total
                    .store(report.sessions_total, Ordering::Relaxed);
                state
                    .sessions_remaining
                    .store(report.sessions_remaining, Ordering::Relaxed);
                state
                    .input_tokens
                    .store(report.input_tokens.max(0) as usize, Ordering::Relaxed);
                state
                    .output_tokens
                    .store(report.output_tokens.max(0) as usize, Ordering::Relaxed);
                state.sessions_skipped.store(report.sessions_skipped, Ordering::Relaxed);
                *state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()) = if report.cancelled {
                    Some("要約を中断しました。続けるには「要約を実行」を押してください。".into())
                } else {
                    report.stop_reason
                };
                *state.last_error.lock().unwrap_or_else(|e| e.into_inner()) =
                    report.errors.into_iter().next();
            }
            Err(_) => {
                *state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()) =
                    Some(SUMMARY_READ_ERROR.into());
            }
        }
        finish_summary(&app, state);
    });
    Ok(SummarizeStartResult {
        started: true,
        already_running: false,
        target_count,
        estimated_input_chars,
    })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeCancelResult {
    pub cancelled: bool,
}

#[tauri::command(async)]
pub async fn ailog_summarize_cancel() -> Result<SummarizeCancelResult, String> {
    let state = summarizer_state();
    let running = state.running.load(Ordering::SeqCst);
    state.cancel.store(true, Ordering::SeqCst);
    let children = std::mem::take(&mut *state
        .children
        .lock()
        .unwrap_or_else(|err| err.into_inner()));
    for (_, child) in children {
        summarize::stop_child_tree(child);
    }
    Ok(SummarizeCancelResult { cancelled: running })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeStatus {
    pub running: bool,
    pub sessions_done: usize,
    pub sessions_total: usize,
    pub sessions_remaining: usize,
    pub sessions_skipped: usize,
    pub stop_reason: Option<String>,
    pub last_finished_at: i64,
    pub last_error: Option<String>,
    pub elapsed_ms: u64,
    pub estimated_input_chars: usize,
    pub input_tokens: usize,
    pub output_tokens: usize,
}

#[tauri::command(async)]
pub async fn ailog_summarize_status(_range: Option<Range>) -> Result<SummarizeStatus, String> {
    Ok(summarize_status_with(summarizer_state(), now_ms()))
}

fn summarize_status_with(state: &SummarizerState, now: i64) -> SummarizeStatus {
    let running = state.running.load(Ordering::SeqCst);
    SummarizeStatus {
        running,
        sessions_done: state.sessions_done.load(Ordering::Relaxed),
        sessions_total: state.sessions_total.load(Ordering::Relaxed),
        sessions_remaining: state.sessions_remaining.load(Ordering::Relaxed),
        sessions_skipped: state.sessions_skipped.load(Ordering::Relaxed),
        stop_reason: state.stop_reason.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        last_finished_at: *state
            .last_finished_at
            .lock()
            .unwrap_or_else(|err| err.into_inner()),
        last_error: state
            .last_error
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone(),
        elapsed_ms: (now
            - *state
                .started_at
                .lock()
                .unwrap_or_else(|err| err.into_inner()))
        .max(0) as u64,
        estimated_input_chars: state.estimated_input_chars.load(Ordering::Relaxed),
        input_tokens: state.input_tokens.load(Ordering::Relaxed),
        output_tokens: state.output_tokens.load(Ordering::Relaxed),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexCancelResult {
    pub cancelled: bool,
}

#[tauri::command(async)]
pub async fn ailog_index_cancel() -> Result<IndexCancelResult, String> {
    let state = indexer_state();
    let running = state.running.load(Ordering::SeqCst);
    state.cancel.store(true, Ordering::SeqCst);
    Ok(IndexCancelResult { cancelled: running })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexStatus {
    pub(crate) reprice: Option<crate::ailog::migrate::RepriceStatus>,
    pub(crate) index_hold: Option<index::IndexHold>,
    pub(crate) history_hold: Option<crate::history::HistoryHold>,
    pub(crate) mirror_volume: Option<crate::util::disk_space::Volume>,
    pub mirror_pending: usize,
    pub mirror_verified: usize,
    pub running: bool,
    pub files_done: usize,
    pub files_total: usize,
    pub sessions: usize,
    pub reimport: Option<index::ReimportSummary>,
    pub last_finished_at: i64,
    pub last_error: Option<String>,
    /// Set when the durable mirror had to skip the full-text tier -- the
    /// destination is nearly full, or its free space could not be read.
    pub mirror_warning_code: Option<String>,
}

#[tauri::command(async)]
pub async fn ailog_reprice_now() -> Result<(), String> {
    crate::ailog::migrate::reprice_now(&crate::ailog::db_path()?)
}

#[tauri::command(async)]
pub async fn ailog_index_status() -> Result<IndexStatus, String> {
    let state = indexer_state();
    let in_memory = *state
        .last_finished_at
        .lock()
        .unwrap_or_else(|err| err.into_inner());

    let (mirror_warning_code, mirror_pending, mirror_verified, mirror_volume) = crate::ailog::mirror::last_warning();
    Ok(IndexStatus {
        reprice: crate::ailog::migrate::reprice_status(),
        index_hold: *state.hold.lock().unwrap_or_else(|e| e.into_inner()),
        history_hold: crate::history::storage_hold(),
        mirror_volume,
        mirror_pending,
        mirror_verified,
        running: state.running.load(Ordering::SeqCst),
        files_done: state.files_done.load(Ordering::Relaxed),
        files_total: state.files_total.load(Ordering::Relaxed),
        sessions: state.sessions.load(Ordering::Relaxed),
        reimport: state.reimport.lock().unwrap_or_else(|e| e.into_inner()).clone(),
        last_finished_at: in_memory,
        mirror_warning_code,
        last_error: state
            .last_error
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone(),
    })
}

// ---------------------------------------------------------------------------
// Daily digest (F3-derived daily entrance)
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub async fn ailog_digest_generate(
    app: AppHandle,
    date: String,
    force: Option<bool>,
) -> Result<digest::DigestReport, String> {
    let Some(ai) = crate::ai::resolve(&app, crate::ai::AiFeature::SessionSummary) else {
        return Err("ai_disabled".to_string());
    };
    if digest_gate()
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("日次ダイジェスト処理が実行中です".to_string());
    }
    let worker = tokio::task::spawn_blocking(move || {
        let mut conn = open_writer()?;
        digest::generate(&mut conn, &date, force.unwrap_or(false), &ai)
    })
    .await;
    digest_gate().store(false, Ordering::SeqCst);
    worker.map_err(|err| format!("digest worker task failed: {err}"))?
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub async fn ailog_overview(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
) -> Result<query::Overview, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    scoped_report(window, "overview", report_request, Lane::Light, move |conn| query::overview(conn, &range, &filters, now_ms())).await
}

#[tauri::command(async)]
pub async fn ailog_series(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<query::SeriesOptions>,
) -> Result<query::SeriesReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let options = options.unwrap_or_default();
    scoped_report(window, "series", report_request, Lane::Light, move |conn| query::series(conn, &range, &filters, &options, now_ms())).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakdownArgs {
    #[serde(default = "default_dimension")]
    pub dimension: String,
}

fn default_dimension() -> String {
    "model".to_string()
}

#[tauri::command(async)]
pub async fn ailog_breakdown(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<BreakdownArgs>,
) -> Result<query::BreakdownReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let dimension = options
        .map(|value| value.dimension)
        .unwrap_or_else(default_dimension);
    scoped_report(window, "breakdown", report_request, Lane::Light, move |conn| query::breakdown(conn, &range, &filters, &dimension, now_ms())).await
}

#[tauri::command(async)]
pub async fn ailog_pivot(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<query::PivotOptions>,
) -> Result<query::PivotReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let options = options.unwrap_or_default();
    scoped_report(window, "pivot", report_request, Lane::Light, move |conn| query::pivot(conn, &range, &filters, &options, now_ms())).await
}

#[tauri::command(async)]
pub async fn ailog_sessions(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<query::SessionsOptions>,
) -> Result<query::SessionsReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let options = options.unwrap_or_default();
    scoped_report(window, "sessions", report_request, Lane::Light, move |conn| query::sessions(conn, &range, &filters, &options, now_ms())).await
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionDetailArgs {
    pub kind: String,
    pub session_id: String,
}

#[tauri::command(async)]
pub async fn ailog_session_detail(args: SessionDetailArgs) -> Result<query::SessionDetail, String> {
    blocking_report(move |conn| query::session_detail(conn, &args.kind, &args.session_id)).await
}

/// Read a bounded transcript on a blocking worker; raw JSONL is never sent to
/// the webview and the UI only receives display-safe conversation entries.
#[tauri::command(async)]
pub async fn ailog_session_transcript(
    app_handle: AppHandle,
    args: SessionDetailArgs,
) -> Result<crate::ailog::transcript::TranscriptReport, crate::ailog::transcript::source::TranscriptError> {
    use crate::ailog::transcript::source::{SourceConfig, TranscriptError, TranscriptReader, READ_TIMEOUT};
    // A timed-out cloud-drive open cannot be interrupted. Hold its slot until
    // the worker ends, and distinguish a busy slot from this request timing out.
    static READER: TranscriptReader = TranscriptReader::new();
    let guard = READER.acquire()?;
    let timed_out = guard.timeout_marker();
    let worker = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let conn = open().map_err(TranscriptError::temporary)?;
        let settings = crate::db::storage::load(&app_handle)
            .map(|data| (data.settings.ailog_mirror_full_text_root, data.settings.ailog_claude_fallback_root));
        crate::ailog::transcript::source::load(&conn, &args.kind, &args.session_id, &SourceConfig::from_settings(settings))
    });
    match tokio::time::timeout(READ_TIMEOUT, worker).await {
        Ok(result) => result.map_err(|error| TranscriptError::temporary(format!("transcript worker: {error}")))?,
        Err(_) => {
            timed_out.store(true, Ordering::Release);
            Err(TranscriptError::timeout())
        }
    }
}

#[tauri::command(async)]
pub async fn ailog_session_summarize(app: AppHandle, args: SessionDetailArgs) -> Result<(), String> {
    let ai_app = app.clone();
    let resolve = move || crate::ai::resolve(&ai_app, crate::ai::AiFeature::SessionSummary);
    if resolve().is_none() {
        return Err("ai_disabled".to_string());
    }
    let db_path = crate::ailog::db_path().map_err(|_| SUMMARY_READ_ERROR)?;
    let check_app = app.clone();
    summarize::run_summarize_one(
        db_path,
        args.kind,
        args.session_id,
        move || summary_before_send(&check_app, false, &resolve),
        summarizer_state().active_sessions.clone(),
    )
    .await
}

#[tauri::command(async)]
pub async fn ailog_models(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<query::ModelsOptions>,
) -> Result<query::ModelsReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let options = options.unwrap_or_default();
    scoped_report(window, "models", report_request, Lane::Light, move |conn| query::models(conn, &range, &filters, &options, now_ms())).await
}

#[tauri::command(async)]
pub async fn ailog_model_handoffs(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
    options: Option<query::ModelsOptions>,
) -> Result<query::HandoffsReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    let options = options.unwrap_or_default();
    scoped_cached_heavy_report(window, "model_handoffs", report_request, range, filters, "model_handoffs", vec![options.granularity.clone()],
        move |conn,range,filters,now| query::model_handoffs(conn,range,filters,&options,now)).await
}

#[tauri::command(async)]
pub async fn ailog_efficiency(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
) -> Result<query::EfficiencyReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    scoped_report(window, "efficiency", report_request, Lane::Heavy, move |conn| query::efficiency(conn, &range, &filters, now_ms())).await
}

/// Absolute-volume view: totals, per-day series, hour-of-day and weekday shape,
/// and streaks. Aggregated entirely in SQL, so it answers over the full history
/// and stays available when the summariser subprocess is not.
#[tauri::command(async)]
pub async fn ailog_usage_rhythm(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
) -> Result<usage::UsageRhythmReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    scoped_cached_heavy_report(window, "usage_rhythm", report_request, range, filters, "rhythm", vec![], usage::rhythm).await
}

#[tauri::command(async)]
pub async fn ailog_rework_rankings(
    window: tauri::Window,
    report_request: Option<ReportRequest>,
    range: Option<Range>,
    filters: Option<Filters>,
) -> Result<query::ReworkRankingsReport, String> {
    let range = range.unwrap_or_default();
    let filters = filters.unwrap_or_default();
    scoped_cached_heavy_report(window, "rework_rankings", report_request, range, filters, "rework_rankings", vec![], query::rework_rankings).await
}

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub async fn ailog_get_prices() -> Result<Vec<query::PriceEntry>, String> {
    blocking_report(query::get_prices).await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetPriceResult {
    pub model: String,
    pub repriced_sessions: usize,
}

#[tauri::command(async)]
pub async fn ailog_set_price(entry: query::PriceEntry) -> Result<SetPriceResult, String> {
    let mut conn = open_writer()?;
    // Changing a rate changes every stored cost derived from it, so the whole
    // database is re-priced rather than left inconsistent until the next index.
    let repriced = query::set_price(&mut conn, &entry)?;
    crate::livebrief::AgentTelemetry::invalidate_prices();
    Ok(SetPriceResult {
        model: entry.model,
        repriced_sessions: repriced,
    })
}

// ---------------------------------------------------------------------------
// Display FX rate (USD -> JPY). Unit prices stay in USD.
// ---------------------------------------------------------------------------

#[tauri::command(async)]
pub async fn ailog_get_usd_jpy_rate(app_handle: AppHandle) -> Result<f64, String> {
    crate::util::task::run_blocking("ailog_get_usd_jpy_rate", move || {
        let data = crate::db::storage::load(&app_handle)?;
        Ok(crate::db::storage::sanitize_ailog_usd_jpy_rate(
            data.settings.ailog_usd_jpy_rate,
        ))
    }).await
}

#[tauri::command(async)]
pub async fn ailog_set_usd_jpy_rate(
    app_handle: AppHandle,
    rate: f64,
) -> Result<f64, crate::db::storage::PersistentStorageError> {
    crate::util::task::run_blocking_result("ailog_set_usd_jpy_rate", move || {
        let sanitized = crate::db::storage::sanitize_ailog_usd_jpy_rate(rate);
        crate::db::storage::update(&app_handle, |data| {
            data.settings.ailog_usd_jpy_rate = sanitized;
        })?;
        Ok(sanitized)
    }).await
}

#[tauri::command(async)]
pub async fn set_ailog_mirror_full_text_root(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app_handle: AppHandle,
    root: Option<String>,
) -> Result<crate::ailog::mirror::FullTextRootSave, String> {
    crate::util::task::run_blocking("set_ailog_mirror_full_text_root", move || {
        let saved = crate::ailog::mirror::set_full_text_root(&app_handle, root)?;
        // The notice orders saves without broadcasting the selected path.
        let _ = app_handle.emit("ailog-mirror-full-text-root-changed", saved.revision);
        Ok(saved)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scheduled_summary_requires_opt_in_and_a_working_ai_link() {
        let mut settings = crate::db::storage::AppSettings::default();
        assert_eq!(settings.ailog_auto_summary_enabled, Some(false));
        settings.ai_link_enabled = Some(true);
        for value in [None, Some(false)] {
            settings.ailog_auto_summary_enabled = value;
            assert!(auto_summary_config(&settings).is_none());
        }
        settings.ailog_auto_summary_enabled = Some(true);
        assert!(auto_summary_config(&settings).is_some());
        settings.ai_link_enabled = Some(false);
        assert!(auto_summary_config(&settings).is_none());
    }

    #[test]
    fn completed_summary_status_includes_skip_count_and_stop_reason_for_both_windows() {
        let state = SummarizerState::new();
        state.sessions_skipped.store(3, Ordering::Relaxed);
        *state.stop_reason.lock().unwrap() = Some("quota".into());
        for _ in 0..2 {
            let status = serde_json::to_value(summarize_status_with(&state, 100)).unwrap();
            assert_eq!(status["sessionsSkipped"], 3);
            assert_eq!(status["stopReason"], "quota");
            assert_eq!(status["running"], false);
        }
    }

    #[tokio::test]
    async fn a_summary_allows_indexing_but_neither_job_can_start_twice() {
        let summary = SummarizerState::new();
        let index = IndexerState::new();
        assert!(try_start_job(&summary.running));
        assert!(try_start_job(&index.running));
        assert!(!try_start_job(&summary.running));
        assert!(!try_start_job(&index.running));

        let dir = tempfile::tempdir().unwrap();
        let mut options = IndexOptions::new(dir.path().join("index.db"));
        let logs = dir.path().join("empty");
        std::fs::create_dir(&logs).unwrap();
        options.roots = vec![(crate::ailog::KIND_CLAUDE, logs)];
        index.run_index_job(options, IndexStartArgs { full: false }, None, false).await;
        assert!(index.last_error.lock().unwrap().is_none());
        assert!(*index.last_finished_at.lock().unwrap() > 0);
        assert!(summarize_status_with(&summary, now_ms()).running);
    }

    #[tokio::test]
    async fn only_a_completed_scheduled_pass_can_request_a_summary() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("index.db");
        let mut options = IndexOptions::new(db.clone());
        options.roots = vec![(crate::ailog::KIND_CLAUDE, dir.path().join("empty"))];
        std::fs::create_dir(&options.roots[0].1).unwrap();
        let state = IndexerState::new();
        let run = |scheduled| state.run_index_job(options.clone(), IndexStartArgs { full: false }, None, scheduled);
        assert!(!run(false).await);
        assert!(run(true).await);
        crate::util::disk_space::simulate(&db, Some(1));
        assert!(!run(true).await);
        assert!(state.hold.lock().unwrap().is_some());
    }

    #[tokio::test]
    async fn storage_merge_automatic_retry_reports_missing_sessions_as_reimports() {
        use crate::util::disk_space::{simulate, GIB};
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("index.db");
        let logs = dir.path().join("logs");
        std::fs::create_dir(&logs).unwrap();
        let path = logs.join("example.jsonl");
        std::fs::write(&path, concat!(
            r#"{"type":"user","sessionId":"example","timestamp":"2026-01-01T01:00:00Z","message":{"role":"user","content":"hello"}}"#,
            "\n",
        )).unwrap();
        let mut options = IndexOptions::new(db.clone());
        options.roots = vec![(crate::ailog::KIND_CLAUDE, logs)];
        let state = IndexerState::new();
        let run = |full| state.run_index_job(options.clone(), IndexStartArgs { full }, None, false);
        run(false).await;
        assert!(state.last_error.lock().unwrap().is_none());
        std::fs::rename(path, dir.path().join("unavailable")).unwrap();
        simulate(&db, Some(GIB));
        run(true).await;
        assert!(state.hold.lock().unwrap().unwrap().full);
        assert!(state.last_error.lock().unwrap().is_none());
        simulate(&db, Some(4 * GIB));
        run(false).await;
        assert!(state.hold.lock().unwrap().is_none());
        let summary = state.reimport.lock().unwrap();
        assert_eq!(summary.as_ref().map(|s| (s.missing, s.unreadable)), Some((1, 0)));
        assert_eq!(state.last_error.lock().unwrap().as_deref(), Some("取り込み直しで前のまま残した会話があります。"));
    }

    #[test]
    fn idle_summarize_status_uses_memory_without_opening_the_database() {
        let now = 2_000_000_000_000_i64;
        let state = SummarizerState::new();
        state.sessions_remaining.store(7, Ordering::Relaxed);

        let status = summarize_status_with(&state, now);

        assert!(!status.running);
        assert_eq!(status.sessions_done, 0);
        assert_eq!(status.sessions_total, 0);
        assert_eq!(state.sessions_remaining.load(Ordering::Relaxed), 7);
        assert_eq!(status.sessions_remaining, 7);
    }
}
