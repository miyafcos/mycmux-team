//! Spec-backed F3 session summarisation.
//!
//! Raw transcripts are reopened only while preparing one bounded prompt.  The
//! index stays compact, while summaries retain the evidence needed to explain
//! an outcome and any rework.

use std::collections::{HashMap, HashSet};
use std::env;
#[cfg(test)]
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ailog::ResolvedRange;

pub const DEFAULT_BATCH_SIZE: u32 = 50;
pub const MIN_BATCH_SIZE: u32 = 1;
pub const MAX_BATCH_SIZE: u32 = 100;
pub const SESSION_TIMEOUT: Duration = Duration::from_secs(120);
// Every CLI shares this version, so raising it reruns all of their summaries.
// It stayed at 2 when Grok's records became material: older Grok summaries are
// kept rather than paid for again.
pub const PROMPT_VERSION: i64 = 2;
pub const DEFAULT_SCOPE_DAYS: u32 = 7;
const RETRY_DELAY_MS: i64 = 15 * 60 * 1000;
const MAX_ATTEMPTS: i64 = 3;
const INPUT_LIMIT: usize = 12_000;
const PROMPT: &str = include_str!("prompts/summarize_v2_ja.txt");
const MARKER: &str = "[mycmux-ailog-summarizer]";

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeProgress {
    pub phase: String,
    pub sessions_done: usize,
    pub sessions_total: usize,
    pub sessions_remaining: usize,
    pub sessions_skipped: usize,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarizeReport {
    pub sessions_total: usize,
    pub sessions_done: usize,
    pub sessions_remaining: usize,
    pub sessions_skipped: usize,
    pub stop_reason: Option<String>,
    pub cancelled: bool,
    pub errors: Vec<String>,
    pub input_tokens: i64,
    pub output_tokens: i64,
}

pub type ProgressSink = Arc<dyn Fn(SummarizeProgress) + Send + Sync>;
pub type ChildRegistry = Arc<Mutex<HashMap<u32, Child>>>;
pub type SessionSummaryRegistry = Arc<Mutex<HashSet<String>>>;

/// Holds a per-session summary claim until the associated CLI work finishes.
/// The lock is only used to claim/release the key; it is never held while a
/// subprocess or SQLite work is in progress.
pub struct SessionSummaryLease {
    registry: SessionSummaryRegistry,
    key: String,
}

impl Drop for SessionSummaryLease {
    fn drop(&mut self) {
        self.registry
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .remove(&self.key);
    }
}

pub fn try_claim_session(
    registry: &SessionSummaryRegistry,
    kind: &str,
    session_id: &str,
) -> Option<SessionSummaryLease> {
    let key = format!("{kind}\0{session_id}");
    let mut active = registry.lock().unwrap_or_else(|err| err.into_inner());
    if !active.insert(key.clone()) {
        return None;
    }
    // The guard must be released before a lease can exist: a lease's Drop
    // re-locks this registry, so constructing one under the guard deadlocks.
    drop(active);
    Some(SessionSummaryLease {
        registry: registry.clone(),
        key,
    })
}

#[derive(Debug, Clone)]
struct PendingSession {
    kind: String,
    session_id: String,
    source_path: Option<String>,
    ai_title: Option<String>,
    turn_count: i64,
    compact_count: i64,
    wall_ms: Option<i64>,
    cost_usd: f64,
}

#[derive(Debug, Clone, Serialize)]
struct InputSession {
    id: String,
    material: String,
    truncated: bool,
}

#[derive(Debug, Deserialize)]
struct OutputResult {
    id: String,
    goal: String,
    goal_cluster: String,
    outcome: String,
    #[serde(default)]
    findings: Vec<OutputFinding>,
    #[serde(default)]
    rework: OutputRework,
    #[serde(default)]
    cost_note: String,
    confidence: String,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct OutputFinding {
    text: String,
    kind: String,
}

#[derive(Debug, Default, Deserialize)]
struct OutputRework {
    #[serde(default)]
    happened: bool,
    #[serde(default)]
    cause: String,
    #[serde(default)]
    category: String,
}

#[derive(Debug, Clone)]
struct ValidResult {
    id_mismatch: bool,
    goal: String,
    cluster: String,
    outcome: String,
    findings: Vec<OutputFinding>,
    rework_happened: bool,
    rework_cause: String,
    rework_category: String,
    cost_note: String,
    confidence: String,
}

#[derive(Default)]
struct TranscriptMaterial {
    user: Vec<String>,
    errors: Vec<String>,
    assistant_last: Option<String>,
    bash: Vec<String>,
}

pub fn clamp_batch_size(value: Option<u32>) -> u32 {
    value
        .unwrap_or(DEFAULT_BATCH_SIZE)
        .clamp(MIN_BATCH_SIZE, MAX_BATCH_SIZE)
}

pub fn estimate_pending(
    conn: &Connection,
    batch_size: u32,
    force: bool,
    range: ResolvedRange,
) -> Result<(usize, usize), String> {
    let total = pending_count(conn, force, range)?;
    // Never reopen every transcript just to produce an estimate.  The caller
    // needs a prompt count before it starts, not a multi-gigabyte preview.
    let _ = batch_size;
    Ok((total, 0))
}

const MIB: u64 = 1024 * 1024;
const DAILY_LIMIT: i64 = 40;
const DAILY_LIMIT_MESSAGE: &str = "今日の要約は40件に達しました。続きは明日以降に作成できます。";
const RECORD_MISSING: &str = "元の記録を読み取れません。記録を確認してから、もう一度お試しください。";
const MASK_FAILED: &str = "伏せられない情報があるため、この会話は要約できません。";
const STORAGE_ERROR: &str = "要約の記録を読み書きできません。時間をおいてもう一度お試しください。";
const BUSY: &str = "この会話は要約中です。終わってから開き直してください。";

// One process at a time, including independent requests from other windows.
// A single request claims its session before waiting, ahead of queued batches.
static CLI_SLOT: Mutex<()> = Mutex::new(());

fn cli_bytes(provider: crate::ai::AiProvider) -> u64 {
    // Observed peak working set, rounded up to a whole MiB.
    match provider {
        crate::ai::AiProvider::Codex => 745 * MIB,
        crate::ai::AiProvider::ClaudeCode => 504 * MIB,
    }
}

pub(crate) fn check_memory(
    provider: crate::ai::AiProvider,
    automatic: bool,
    available: u64,
) -> Result<(), &'static str> {
    let reserve = if automatic { 512 * MIB } else { 0 };
    if available < cli_bytes(provider) + reserve {
        Err("空きメモリが足りません。ほかのアプリを閉じてから、もう一度お試しください。")
    } else {
        Ok(())
    }
}

fn limit_reached(conn: &Connection, day: chrono::NaiveDate) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM index_state WHERE key=?1 AND CAST(value AS INTEGER)>=?2)",
        params![format!("summary_count:{day}"), DAILY_LIMIT],
        |row| row.get(0),
    ).map_err(|_| STORAGE_ERROR.into())
}

// Charge attempts before starting the CLI. A crash must not buy another send.
fn reserve_summary(conn: &Connection, day: chrono::NaiveDate) -> Result<bool, String> {
    let tx = super::db::write_transaction(conn).map_err(|_| STORAGE_ERROR)?;
    let changed = tx.execute(
        "INSERT INTO index_state(key, value) VALUES (?1, '1')
         ON CONFLICT(key) DO UPDATE SET value=CAST(value AS INTEGER)+1
         WHERE CAST(value AS INTEGER) < ?2",
        params![format!("summary_count:{day}"), DAILY_LIMIT],
    ).map_err(|_| STORAGE_ERROR)?;
    tx.commit().map_err(|_| STORAGE_ERROR)?;
    Ok(changed == 1)
}

fn already_summarized(conn: &Connection, session: &PendingSession) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM summary WHERE kind=?1 AND session_id=?2
         AND prompt_version>=?3 AND parse_error IS NULL)",
        params![session.kind, session.session_id, PROMPT_VERSION],
        |row| row.get(0),
    ).map_err(|_| STORAGE_ERROR.into())
}

type Ready = Result<crate::ai::AiConfig, &'static str>;
type Response = Result<CliReply, Failure>;

pub async fn run_summarize(
    db_path: PathBuf,
    batch_size: u32,
    force: bool,
    range: ResolvedRange,
    ai_now: impl Fn() -> Ready + Send + 'static,
    cancel: Arc<AtomicBool>,
    children: ChildRegistry,
    active_sessions: SessionSummaryRegistry,
    progress: Option<ProgressSink>,
) -> Result<SummarizeReport, String> {
    tokio::task::spawn_blocking(move || {
        run_summarize_blocking(
            db_path, batch_size, force, range, ai_now, cancel, children, active_sessions, progress,
            execute_session,
        )
    })
    .await
    .map_err(|_| STORAGE_ERROR.to_string())?
}

pub async fn run_summarize_one(
    db_path: PathBuf,
    kind: String,
    session_id: String,
    ai_now: impl Fn() -> Ready + Send + 'static,
    active_sessions: SessionSummaryRegistry,
) -> Result<(), String> {
    let lease = try_claim_session(&active_sessions, &kind, &session_id).ok_or(BUSY)?;
    tokio::task::spawn_blocking(move || {
        let _lease = lease;
        let mut conn = crate::ailog::open_db(&db_path).map_err(|_| STORAGE_ERROR)?;
        summarize_one_blocking(&mut conn, &kind, &session_id, ai_now, execute_session)
    }).await.map_err(|_| STORAGE_ERROR.to_string())?
}

fn summarize_one_blocking(
    conn: &mut Connection,
    kind: &str,
    session_id: &str,
    ai_now: impl Fn() -> Ready,
    execute: impl FnOnce(&InputSession, &crate::ai::AiConfig, &AtomicBool, &ChildRegistry) -> Response,
) -> Result<(), String> {
    let session = conn.query_row(
        "SELECT s.kind, s.session_id, sf.path, s.ai_title, s.turn_count, s.compact_count, s.wall_ms, s.cost_usd
         FROM session s LEFT JOIN source_file sf ON sf.kind=s.kind AND sf.session_id=s.session_id
         WHERE s.kind=?1 AND s.session_id=?2 ORDER BY sf.last_indexed DESC, sf.path LIMIT 1",
        params![kind, session_id], pending_row,
    ).map_err(|_| RECORD_MISSING)?;
    if already_summarized(conn, &session)? {
        return Ok(());
    }
    let input = build_input(conn, &session).map_err(|error| {
        if error == RECORD_MISSING || error == MASK_FAILED { error } else { STORAGE_ERROR.into() }
    })?;
    let _slot = CLI_SLOT.lock().unwrap_or_else(|e| e.into_inner());
    let ai = ai_now()?;
    if already_summarized(conn, &session)? {
        return Ok(());
    }
    let reply = execute(&input, &ai, &AtomicBool::new(false), &ChildRegistry::default());
    let (_, failure) = persist_reply(conn, &session, &ai, reply).map_err(|_| STORAGE_ERROR)?;
    match failure {
        None => Ok(()),
        Some(failure) => Err(failure.message()),
    }
}

fn persist_reply(
    conn: &mut Connection,
    session: &PendingSession,
    ai: &crate::ai::AiConfig,
    reply: Response,
) -> Result<(TokenUsage, Option<Failure>), String> {
    let usage = reply.as_ref().map(|r| r.usage).unwrap_or_default();
    match reply.and_then(|r| validate_output(&r.text, &session.session_id)) {
        Ok(result) => {
            upsert_result(conn, session, &result, ai, usage)?;
            Ok((usage, None))
        }
        Err(failure) => {
            if !matches!(failure, Failure::Model | Failure::Cancelled) {
                save_parse_error(conn, session, &failure, usage)?;
            }
            Ok((usage, Some(failure)))
        }
    }
}

fn run_summarize_blocking(
    db_path: PathBuf,
    batch_size: u32,
    force: bool,
    range: ResolvedRange,
    ai_now: impl Fn() -> Ready,
    cancel: Arc<AtomicBool>,
    children: ChildRegistry,
    active_sessions: SessionSummaryRegistry,
    progress: Option<ProgressSink>,
    execute: impl Fn(&InputSession, &crate::ai::AiConfig, &AtomicBool, &ChildRegistry) -> Response,
) -> Result<SummarizeReport, String> {
    let started = Instant::now();
    let mut conn = crate::ailog::open_db(&db_path)?;
    let total = pending_count(&conn, force, range)?;
    let mut report = SummarizeReport {
        sessions_total: total,
        sessions_remaining: total,
        ..Default::default()
    };
    let mut excluded = HashSet::new();
    emit(&progress, "running", &report, started);

    'batch: while !cancel.load(Ordering::SeqCst) {
        let batch = fetch_pending(&conn, batch_size as usize, force, range, &excluded)?;
        if batch.is_empty() {
            break;
        }
        for session in batch {
            if cancel.load(Ordering::SeqCst) {
                break 'batch;
            }
            if limit_reached(&conn, chrono::Local::now().date_naive())? {
                report.stop_reason = Some(DAILY_LIMIT_MESSAGE.into());
                break 'batch;
            }
            excluded.insert(key(&session));
            let Some(_lease) = try_claim_session(&active_sessions, &session.kind, &session.session_id) else {
                continue;
            };
            if !force && already_summarized(&conn, &session)? {
                continue;
            }
            let input = match build_input(&conn, &session) {
                Ok(input) => input,
                Err(reason) if reason == RECORD_MISSING || reason == MASK_FAILED => {
                    report.sessions_skipped += 1;
                    emit(&progress, "running", &report, started);
                    continue;
                }
                Err(_) => return Err(STORAGE_ERROR.into()),
            };
            let _slot = loop {
                match CLI_SLOT.try_lock() {
                    Ok(slot) => break slot,
                    Err(std::sync::TryLockError::Poisoned(e)) => break e.into_inner(),
                    Err(std::sync::TryLockError::WouldBlock) => {
                        if cancel.load(Ordering::SeqCst) {
                            break 'batch;
                        }
                        std::thread::sleep(Duration::from_millis(25));
                    }
                }
            };
            let ai = match ai_now() {
                Ok(ai) => ai,
                Err(reason) => {
                    report.stop_reason = Some(reason.into());
                    break 'batch;
                }
            };
            if cancel.load(Ordering::SeqCst) {
                break 'batch;
            }
            if !force && already_summarized(&conn, &session)? {
                continue;
            }
            if !reserve_summary(&conn, chrono::Local::now().date_naive())? {
                report.stop_reason = Some(DAILY_LIMIT_MESSAGE.into());
                break 'batch;
            }
            let worker_children = children.clone();
            let reply = execute(&input, &ai, &cancel, &worker_children);
            let (usage, failure) = persist_reply(&mut conn, &session, &ai, reply)?;
            report.input_tokens = report.input_tokens.saturating_add(usage.input);
            report.output_tokens = report.output_tokens.saturating_add(usage.output);
            match failure {
                None => report.sessions_done += 1,
                Some(Failure::Cancelled) => break 'batch,
                Some(Failure::Spawn) => {
                    report.stop_reason = Some(Failure::Spawn.message());
                    break 'batch;
                }
                Some(Failure::Model) => {
                    // The panel receives only the first error. Show why the batch stopped.
                    report.errors.insert(0, crate::ai::MODEL_UNAVAILABLE.into());
                    break 'batch;
                }
                Some(failure) => {
                    let reason = failure.message();
                    if !report.errors.contains(&reason) {
                        report.errors.push(reason);
                    }
                }
            }
            report.sessions_remaining = total.saturating_sub(excluded.len());
            emit(&progress, "running", &report, started);
        }
    }
    report.cancelled = cancel.load(Ordering::SeqCst);
    report.sessions_remaining = if force {
        total.saturating_sub(report.sessions_done)
    } else {
        pending_count(&conn, force, range)?
    };
    Ok(report)
}

fn key(entry: &PendingSession) -> String {
    format!("{}\0{}", entry.kind, entry.session_id)
}

fn emit(progress: &Option<ProgressSink>, phase: &str, report: &SummarizeReport, started: Instant) {
    if let Some(sink) = progress {
        sink(SummarizeProgress {
            phase: phase.to_string(),
            sessions_done: report.sessions_done,
            sessions_total: report.sessions_total,
            sessions_remaining: report.sessions_remaining,
            sessions_skipped: report.sessions_skipped,
            elapsed_ms: started.elapsed().as_millis() as u64,
        });
    }
}

fn pending_where(force: bool) -> &'static str {
    if force {
        "COALESCE(s.origin, 'unknown') <> 'ailog-internal'"
    } else {
        "COALESCE(s.origin, 'unknown') <> 'ailog-internal' AND s.is_sidechain=0 AND s.user_msg_count>=3 AND (x.prompt_version IS NULL OR x.prompt_version < ?3 OR (x.parse_error IS NOT NULL AND COALESCE(x.attempt_count, 0) < ?4 AND COALESCE(x.last_error_at, x.created_at, 0) <= ?5))"
    }
}

pub fn pending_count(
    conn: &Connection,
    force: bool,
    range: ResolvedRange,
) -> Result<usize, String> {
    let sql = format!("SELECT COUNT(*) FROM session s LEFT JOIN summary x ON x.kind=s.kind AND x.session_id=s.session_id WHERE s.started_at >= ?1 AND s.started_at <= ?2 AND {}", pending_where(force));
    let count = if force {
        conn.query_row(&sql, params![range.from, range.to], |row| {
            row.get::<_, i64>(0)
        })
    } else {
        conn.query_row(
            &sql,
            params![
                range.from,
                range.to,
                PROMPT_VERSION,
                MAX_ATTEMPTS,
                chrono::Utc::now().timestamp_millis() - RETRY_DELAY_MS
            ],
            |row| row.get::<_, i64>(0),
        )
    };
    count
        .map(|value| value.max(0) as usize)
        .map_err(|err| format!("count pending summaries: {err}"))
}

fn fetch_pending(
    conn: &Connection,
    limit: usize,
    force: bool,
    range: ResolvedRange,
    excluded: &HashSet<String>,
) -> Result<Vec<PendingSession>, String> {
    let sql = format!(
        "SELECT s.kind, s.session_id, sf.path, s.ai_title, s.turn_count, s.compact_count, s.wall_ms, s.cost_usd \
         FROM session s LEFT JOIN summary x ON x.kind=s.kind AND x.session_id=s.session_id \
         LEFT JOIN source_file sf ON sf.kind=s.kind AND sf.session_id=s.session_id \
           AND sf.path=(SELECT latest.path FROM source_file latest WHERE latest.kind=s.kind AND latest.session_id=s.session_id ORDER BY latest.last_indexed DESC, latest.path ASC LIMIT 1) \
         WHERE s.started_at >= ?1 AND s.started_at <= ?2 AND {} ORDER BY s.started_at DESC, s.session_id DESC LIMIT ?{}", pending_where(force), if force { "3" } else { "6" });
    let mut stmt = conn
        .prepare(&sql)
        .map_err(|err| format!("prepare pending summaries: {err}"))?;
    // Rows excluded in this run can still be at the head of the SQL result.
    // Fetch enough rows to fill a fresh batch after filtering them, otherwise a
    // forced run with batch_size=1 would stop after its first success.
    let query_limit = limit.saturating_add(excluded.len()) as i64;
    let rows = if force {
        stmt.query_map(params![range.from, range.to, query_limit], pending_row)
    } else {
        stmt.query_map(
            params![
                range.from,
                range.to,
                PROMPT_VERSION,
                MAX_ATTEMPTS,
                chrono::Utc::now().timestamp_millis() - RETRY_DELAY_MS,
                query_limit
            ],
            pending_row,
        )
    }
    .map_err(|err| format!("query pending summaries: {err}"))?;
    let mut out = Vec::new();
    for row in rows {
        let entry = row.map_err(|err| format!("read pending summary: {err}"))?;
        if !excluded.contains(&key(&entry)) {
            out.push(entry);
            if out.len() >= limit {
                break;
            }
        }
    }
    Ok(out)
}

fn pending_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<PendingSession> {
    Ok(PendingSession {
        kind: row.get(0)?,
        session_id: row.get(1)?,
        source_path: row.get(2)?,
        ai_title: row.get(3)?,
        turn_count: row.get(4)?,
        compact_count: row.get(5)?,
        wall_ms: row.get(6)?,
        cost_usd: row.get(7)?,
    })
}

fn masked(text: &str) -> Result<String, String> {
    crate::ai::presend::scrub_for_reading(text).ok_or_else(|| MASK_FAILED.to_string())
}

fn build_input(conn: &Connection, session: &PendingSession) -> Result<InputSession, String> {
    let path = session.source_path.as_deref().ok_or(RECORD_MISSING)?;
    let raw = read_transcript_material(&session.kind, &session.session_id, path)?;
    if raw.user.is_empty() && raw.assistant_last.is_none() && raw.errors.is_empty() {
        return Err(RECORD_MISSING.into());
    }
    let mut parts = Vec::new();
    for value in raw.user {
        parts.push(("ユーザー発話", crate::ailog::truncate_chars(&masked(&value)?, 500)));
    }
    for (index, value) in raw.errors.into_iter().enumerate() {
        let safe = masked(&value)?;
        if index < 10 {
            parts.push(("エラー tool_result", crate::ailog::truncate_chars(&safe, 300)));
        }
    }
    let churn = churn_files(conn, session)?;
    if !churn.is_empty() {
        parts.push(("3回以上編集したファイル", churn));
    }
    if !raw.bash.is_empty() {
        parts.push(("失敗後に再実行された Bash", raw.bash.join(", ")));
    }
    if let Some(last) = raw.assistant_last {
        parts.push(("最終アシスタントメッセージ", crate::ailog::truncate_chars(&masked(&last)?, 1500)));
    }
    let tools = tool_stats(conn, session)?;
    if !tools.is_empty() {
        parts.push(("ツール統計", tools));
    }
    parts.push(("定量値", quantitative(conn, session)?));
    // first_prompt was clipped at ingestion. The complete first message
    // already appears in the masked user material above.
    if let Some(title) = session.ai_title.as_deref() {
        parts.push(("補足タイトル", crate::ailog::truncate_chars(&masked(title)?, 300)));
    }
    let mut material = String::new();
    let mut truncated = false;
    for (heading, body) in parts {
        let section = format!("\n## {heading}\n{body}\n");
        let remaining = INPUT_LIMIT.saturating_sub(material.chars().count());
        if remaining == 0 {
            truncated = true;
            break;
        }
        if section.chars().count() > remaining {
            material.push_str(&crate::ailog::truncate_chars(&section, remaining));
            truncated = true;
            break;
        }
        material.push_str(&section);
    }
    Ok(InputSession {
        id: masked(&session.session_id)?,
        material,
        truncated,
    })
}

fn churn_files(conn: &Connection, s: &PendingSession) -> Result<String, String> {
    let mut stmt = conn.prepare("SELECT path, edit_count FROM file_touch WHERE kind=?1 AND session_id=?2 AND edit_count>=3 ORDER BY edit_count DESC, path").map_err(|err| format!("prepare churn files: {err}"))?;
    let rows = stmt
        .query_map(params![s.kind, s.session_id], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|err| format!("read churn files: {err}"))?;
    let mut files = Vec::new();
    for row in rows {
        let (path, count) = row.map_err(|_| STORAGE_ERROR)?;
        files.push(format!("{} ({count}回)", masked(&path)?));
    }
    Ok(files.join("\n"))
}

fn tool_stats(conn: &Connection, s: &PendingSession) -> Result<String, String> {
    let mut stmt = conn.prepare("SELECT name, COUNT(*), COALESCE(SUM(is_error),0) FROM tool_event WHERE kind=?1 AND session_id=?2 GROUP BY name ORDER BY COUNT(*) DESC").map_err(|err| format!("prepare tool stats: {err}"))?;
    let rows = stmt
        .query_map(params![s.kind, s.session_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, i64>(2)?,
            ))
        })
        .map_err(|err| format!("read tool stats: {err}"))?;
    let mut tools = Vec::new();
    for row in rows {
        let (name, calls, errors) = row.map_err(|_| STORAGE_ERROR)?;
        tools.push(format!("{}: {calls}回 / エラー {errors}回", masked(&name)?));
    }
    Ok(tools.join("\n"))
}

fn quantitative(conn: &Connection, s: &PendingSession) -> Result<String, String> {
    let (input, output, duration): (i64, i64, i64) = conn.query_row("SELECT COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(duration_ms),0) FROM turn WHERE kind=?1 AND session_id=?2", params![s.kind, s.session_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(|err| format!("read quantitative values: {err}"))?;
    Ok(format!("入力 {input} tokens / 出力 {output} tokens / コスト ${:.4} / ターン {} / compact {} / 所要 {}ms", s.cost_usd, s.turn_count, s.compact_count, s.wall_ms.unwrap_or(duration)))
}

fn read_transcript_material(
    kind: &str,
    session_id: &str,
    path: &str,
) -> Result<TranscriptMaterial, String> {
    // Material is evidence for a prompt, not an unbounded transcript cache.
    // Read JSONL lossily under the same hard budget on every platform so a
    // malformed or very large source cannot make a summarisation worker spike.
    const MATERIAL_BYTES: u64 = 8 * 1024 * 1024;
    const MATERIAL_LINES: u64 = 200_000;
    let mut text = String::new();
    crate::ailog::jsonl::for_each_line(
        std::path::Path::new(path),
        crate::ailog::jsonl::Budget { max_bytes: MATERIAL_BYTES, max_lines: MATERIAL_LINES },
        |line| {
            text.push_str(line);
            std::ops::ControlFlow::Continue(())
        },
    ).map_err(|_| RECORD_MISSING)?;
    if kind == crate::ailog::KIND_GROK {
        let material = crate::ailog::parse_grok::extract_material(&text, session_id);
        return Ok(TranscriptMaterial {
            user: material.user,
            errors: material.errors,
            assistant_last: material.assistant_last,
            bash: Vec::new(),
        });
    }
    if text
        .lines()
        .find_map(|line| serde_json::from_str::<Value>(line).ok())
        .and_then(|value| {
            value
                .get("type")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .as_deref()
        == Some("session_meta")
    {
        let material = crate::ailog::parse_codex::extract_material(&text);
        return Ok(TranscriptMaterial {
            user: material.user,
            errors: material.errors,
            assistant_last: material.assistant_last,
            bash: Vec::new(),
        });
    }
    let mut out = TranscriptMaterial::default();
    let mut errors = HashSet::new();
    let mut bash_calls: HashMap<String, String> = HashMap::new();
    let mut failed_bash = HashSet::new();
    let mut retry_seen = HashSet::new();
    for line in text.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let ty = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let message = value.get("message").unwrap_or(&Value::Null);
        if ty == "user" {
            for block in text_blocks(message.get("content")) {
                if !block.starts_with(MARKER) {
                    out.user.push(block);
                }
            }
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_result")
                        && block
                            .get("is_error")
                            .and_then(Value::as_bool)
                            .unwrap_or(false)
                    {
                        for excerpt in text_blocks(block.get("content")) {
                            if errors.insert(excerpt.clone()) {
                                out.errors.push(excerpt);
                            }
                        }
                        if let Some(call_id) = block.get("tool_use_id").and_then(Value::as_str) {
                            if let Some(word) = bash_calls.get(call_id) {
                                failed_bash.insert(word.clone());
                            }
                        }
                    }
                }
            }
        } else if ty == "assistant" {
            let text = text_blocks(message.get("content")).join("\n");
            if !text.trim().is_empty() {
                out.assistant_last = Some(text);
            }
            if let Some(blocks) = message.get("content").and_then(Value::as_array) {
                for block in blocks {
                    if block.get("type").and_then(Value::as_str) == Some("tool_use")
                        && block
                            .get("name")
                            .and_then(Value::as_str)
                            .map(|name| name.eq_ignore_ascii_case("bash"))
                            .unwrap_or(false)
                    {
                        if let Some(command) = block
                            .get("input")
                            .and_then(|v| v.get("command"))
                            .and_then(Value::as_str)
                        {
                            let word = masked(command)?
                                .split_whitespace()
                                .next()
                                .unwrap_or_default()
                                .to_string();
                            if let Some(call_id) = block.get("id").and_then(Value::as_str) {
                                bash_calls.insert(call_id.to_string(), word.clone());
                            }
                            if !word.is_empty()
                                && failed_bash.contains(&word)
                                && retry_seen.insert(word.clone())
                            {
                                out.bash.push(word);
                            }
                        }
                    }
                }
            }
        }
    }
    Ok(out)
}

fn text_blocks(value: Option<&Value>) -> Vec<String> {
    match value {
        Some(Value::String(text)) => vec![text.trim().to_string()]
            .into_iter()
            .filter(|text| !text.is_empty())
            .collect(),
        Some(Value::Array(blocks)) => blocks
            .iter()
            .filter_map(|block| {
                block
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|text| !text.is_empty())
                    .map(str::to_string)
            })
            .collect(),
        _ => Vec::new(),
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct TokenUsage {
    input: i64,
    output: i64,
}

#[derive(Debug)]
struct CliReply {
    text: String,
    usage: TokenUsage,
}

#[derive(Debug, PartialEq, Eq)]
enum Failure {
    Spawn,
    Timeout,
    Cancelled,
    Exit(Option<i32>),
    Parse,
    Model,
}

impl Failure {
    fn kind(&self) -> &'static str {
        match self {
            Self::Spawn => "spawn",
            Self::Timeout => "timeout",
            Self::Cancelled => "cancelled",
            Self::Exit(_) | Self::Model => "exit",
            Self::Parse => "parse",
        }
    }

    fn message(&self) -> String {
        match self {
            Self::Spawn => "要約のAIを起動できません。設定でAIを確認してから、もう一度お試しください。".into(),
            Self::Timeout => "要約が120秒で終わりませんでした。時間をおいてもう一度お試しください。".into(),
            Self::Cancelled => "要約を中断しました。".into(),
            Self::Exit(Some(code)) => format!("要約のAIが終了しました（終了コード {code}）。設定でAIを確認してください。"),
            Self::Exit(None) => "要約のAIが終了しました。設定でAIを確認してください。".into(),
            Self::Parse => "要約を読み取れませんでした。もう一度お試しください。".into(),
            Self::Model => crate::ai::MODEL_UNAVAILABLE.into(),
        }
    }
}

fn summary_directory(runtime: &std::path::Path) -> Result<PathBuf, Failure> {
    let dir = runtime.join("ai-cwd");
    std::fs::create_dir_all(&dir).map_err(|_| Failure::Spawn)?;
    if !std::fs::symlink_metadata(&dir).is_ok_and(|meta| meta.is_dir())
        || std::fs::read_dir(&dir).map_err(|_| Failure::Spawn)?.next().is_some()
    {
        return Err(Failure::Spawn);
    }
    Ok(dir)
}

fn summary_args(ai: &crate::ai::AiConfig) -> Vec<String> {
    let mut args = crate::ai::naming_args(ai);
    match ai.provider {
        crate::ai::AiProvider::ClaudeCode => {
            if let Some(i) = args.iter().position(|arg| arg == "--output-format") {
                args[i + 1] = "json".into();
            }
        }
        crate::ai::AiProvider::Codex => args.insert(args.len() - 1, "--json".into()),
    }
    args
}

fn parse_cli(provider: crate::ai::AiProvider, stdout: &str) -> Result<CliReply, Failure> {
    let count = |usage: &Value, name: &str| {
        usage[name].as_i64().filter(|n| *n >= 0).ok_or(Failure::Parse)
    };
    match provider {
        crate::ai::AiProvider::ClaudeCode => {
            let result: Value = serde_json::from_str(stdout).map_err(|_| Failure::Parse)?;
            if result["is_error"].as_bool() == Some(true) {
                return Err(Failure::Exit(None));
            }
            let usage = &result["usage"];
            let mut input = count(usage, "input_tokens")?;
            for key in ["cache_read_input_tokens", "cache_creation_input_tokens"] {
                if !usage[key].is_null() {
                    input = input.saturating_add(count(usage, key)?);
                }
            }
            Ok(CliReply {
                text: result["result"].as_str().ok_or(Failure::Parse)?.to_owned(),
                usage: TokenUsage { input, output: count(usage, "output_tokens")? },
            })
        }
        crate::ai::AiProvider::Codex => {
            let mut text = None;
            let mut usage = TokenUsage::default();
            let mut completed = false;
            let mut incomplete = Failure::Parse;
            for line in stdout.lines().filter(|line| !line.trim().is_empty()) {
                let event: Value = serde_json::from_str(line).map_err(|_| Failure::Parse)?;
                match event["type"].as_str() {
                    Some("item.completed") if event["item"]["type"] == "agent_message" => {
                        text = event["item"]["text"].as_str().map(str::to_owned);
                    }
                    Some("turn.completed") => {
                        // Codex input already includes the cached portion.
                        let turn = &event["usage"];
                        usage.input = usage.input.saturating_add(count(turn, "input_tokens")?);
                        usage.output = usage.output.saturating_add(count(turn, "output_tokens")?);
                        completed = true;
                    }
                    Some("turn.failed") => return Err(Failure::Exit(None)),
                    // A reconnect notice can precede a successful turn.
                    Some("error") => incomplete = Failure::Exit(None),
                    _ => {}
                }
            }
            if !completed {
                return Err(incomplete);
            }
            Ok(CliReply { text: text.ok_or(incomplete)?, usage })
        }
    }
}

// The quota check covered the local CLI login. Do not inherit a shell's
// alternative service, billing key or login directory for this child.
fn summary_env_key(key: &str) -> bool {
    let key = key.to_ascii_uppercase();
    !key.starts_with("ANTHROPIC_")
        && !key.starts_with("OPENAI_")
        && !key.starts_with("CLAUDE_CODE_USE_")
        && !matches!(key.as_str(), "CLAUDE_CONFIG_DIR" | "CLAUDECODE" | "CLAUDE_CODE_ENTRYPOINT"
            | "CODEX_API_KEY" | "OPENROUTER_API_KEY")
}

fn execute_session(
    input: &InputSession,
    ai: &crate::ai::AiConfig,
    cancel: &AtomicBool,
    children: &ChildRegistry,
) -> Result<CliReply, Failure> {
    let payload = serde_json::to_string(input).map_err(|_| Failure::Parse)?;
    let prompt = format!("{MARKER}\n{PROMPT}\n{payload}");
    let runtime = crate::test_profile::runtime_dir().map_err(|_| Failure::Spawn)?;
    let env = env::vars().filter(|(key, _)| summary_env_key(key));
    let mut command = crate::ai::build_command_with(ai, summary_args(ai), env);
    command.current_dir(summary_directory(&runtime)?);
    let stdout = run_cli(command, prompt, cancel, children, SESSION_TIMEOUT)?;
    match parse_cli(ai.provider, &stdout) {
        Err(Failure::Exit(_)) if crate::ai::model_rejected(&stdout, "", "") => Err(Failure::Model),
        result => result,
    }
}

// Keep draining after the cap so a noisy CLI cannot block on its own output.
fn drain(mut pipe: impl std::io::Read) -> std::io::Result<String> {
    const CAP: usize = 1024 * 1024;
    let mut bytes = Vec::new();
    let mut buf = [0; 8192];
    let mut truncated = false;
    loop {
        let n = pipe.read(&mut buf)?;
        if n == 0 {
            if truncated {
                return Err(std::io::ErrorKind::InvalidData.into());
            }
            return Ok(String::from_utf8_lossy(&bytes).into_owned());
        }
        let keep = n.min(CAP - bytes.len());
        truncated |= keep < n;
        bytes.extend_from_slice(&buf[..keep]);
    }
}

fn run_cli(
    mut command: Command,
    prompt: String,
    cancel: &AtomicBool,
    children: &ChildRegistry,
    timeout: Duration,
) -> Result<String, Failure> {
    configure_process_group(&mut command);
    if cancel.load(Ordering::SeqCst) {
        return Err(Failure::Cancelled);
    }
    let started = Instant::now();
    let mut child = command.spawn().map_err(|_| Failure::Spawn)?;
    let (Some(mut stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        stop_child_tree(child);
        return Err(Failure::Spawn);
    };
    let pid = child.id();
    {
        let mut guard = children.lock().unwrap_or_else(|err| err.into_inner());
        if cancel.load(Ordering::SeqCst) {
            drop(guard);
            stop_child_tree(child);
            return Err(Failure::Cancelled);
        }
        guard.insert(pid, child);
    }
    // Register first. The deadline must also cover a full stdin pipe and a
    // descendant that keeps one of the output handles open after the CLI exits.
    let sent = Arc::new(prompt);
    let bytes = sent.clone();
    let writer = std::thread::spawn(move || stdin.write_all(bytes.as_bytes()));
    let out = std::thread::spawn(move || drain(stdout));
    let err = std::thread::spawn(move || drain(stderr));
    let result = loop {
        if cancel.load(Ordering::SeqCst) {
            break Err(Failure::Cancelled);
        }
        if started.elapsed() >= timeout {
            break Err(Failure::Timeout);
        }
        let status = children.lock().unwrap_or_else(|e| e.into_inner())
            .get_mut(&pid).map(Child::try_wait);
        match status {
            None => break Err(Failure::Cancelled),
            Some(Err(_)) => break Err(Failure::Exit(None)),
            Some(Ok(Some(status))) if writer.is_finished() && out.is_finished() && err.is_finished() => {
                break Ok(status);
            }
            _ => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    let child = children.lock().unwrap_or_else(|e| e.into_inner()).remove(&pid);
    let status = result.inspect_err(|_| {
        if let Some(child) = child {
            stop_child_tree(child);
        }
    })?;
    let stdout = out.join().ok().and_then(Result::ok).ok_or(Failure::Parse)?;
    let stderr = err.join().ok().and_then(Result::ok).ok_or(Failure::Parse)?;
    let written = matches!(writer.join(), Ok(Ok(())));
    if !status.success() || !written {
        if crate::ai::model_rejected(&stdout, &stderr, &sent) {
            return Err(Failure::Model);
        }
        return Err(Failure::Exit(status.code()));
    }
    Ok(stdout)
}

pub fn stop_child_tree(mut child: Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut taskkill = Command::new("taskkill");
        taskkill.args(["/PID", &child.id().to_string(), "/T", "/F"]);
        taskkill.creation_flags(crate::util::process::CREATE_NO_WINDOW);
        let _ = taskkill.status();
    }
    #[cfg(unix)]
    {
        // The child starts a dedicated process group, so a negative PID cannot
        // target mycmux's own group and terminates descendants as well.
        if let Ok(pid) = i32::try_from(child.id()) {
            // SAFETY: `pid` names the isolated child process group configured
            // before spawn; no pointer or shared memory is involved.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn configure_process_group(command: &mut Command) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(not(unix))]
    let _ = command;
}

fn validate_output(raw: &str, expected_id: &str) -> Result<ValidResult, Failure> {
    let value = extract_json(raw).ok_or(Failure::Parse)?;
    let parsed: OutputResult = serde_json::from_str(value).map_err(|_| Failure::Parse)?;
    let id_mismatch = parsed.id != expected_id;
    let findings = parsed
        .findings
        .into_iter()
        .filter_map(|finding| {
            let text = crate::ailog::truncate_chars(finding.text.trim(), 80);
            (!text.is_empty()).then(|| OutputFinding {
                text,
                kind: normalize_kind(&finding.kind),
            })
        })
        .take(5)
        .collect();
    let happened = parsed.rework.happened;
    Ok(ValidResult {
        id_mismatch,
        goal: crate::ailog::truncate_chars(parsed.goal.trim(), 60),
        cluster: normalize_cluster(&parsed.goal_cluster),
        outcome: normalize_outcome(&parsed.outcome),
        findings,
        rework_happened: happened,
        rework_cause: if happened {
            crate::ailog::truncate_chars(parsed.rework.cause.trim(), 80)
        } else {
            String::new()
        },
        rework_category: if happened {
            normalize_category(&parsed.rework.category)
        } else {
            "none".to_string()
        },
        cost_note: crate::ailog::truncate_chars(parsed.cost_note.trim(), 80),
        confidence: normalize_confidence(&parsed.confidence),
    })
}

fn extract_json(raw: &str) -> Option<&str> {
    let trimmed = raw
        .trim()
        .trim_start_matches("```json")
        .trim_start_matches("```")
        .trim();
    let start = trimmed.find('{')?;
    let end = trimmed.rfind('}')?;
    (end >= start).then(|| &trimmed[start..=end])
}

pub fn normalize_cluster(value: &str) -> String {
    enum_value(
        value,
        &[
            "feature",
            "bugfix",
            "refactor",
            "investigation",
            "review",
            "test",
            "build-release",
            "ops-config",
            "docs",
            "data-analysis",
            "content-production",
            "planning",
            "other",
        ],
        "other",
    )
}
fn normalize_outcome(value: &str) -> String {
    enum_value(
        value,
        &["done", "partial", "abandoned", "unclear"],
        "unclear",
    )
}
fn normalize_kind(value: &str) -> String {
    enum_value(
        value,
        &["cause", "constraint", "gotcha", "decision", "verified"],
        "constraint",
    )
}
fn normalize_category(value: &str) -> String {
    enum_value(
        value,
        &[
            "spec-ambiguity",
            "wrong-assumption",
            "env-issue",
            "tool-failure",
            "scope-creep",
            "none",
        ],
        "none",
    )
}
fn normalize_confidence(value: &str) -> String {
    enum_value(value, &["high", "medium", "low"], "low")
}
fn enum_value(value: &str, allowed: &[&str], fallback: &str) -> String {
    let normalized = value.trim().to_ascii_lowercase();
    if allowed.contains(&normalized.as_str()) {
        normalized
    } else {
        fallback.to_string()
    }
}

fn upsert_result(
    conn: &mut Connection,
    session: &PendingSession,
    result: &ValidResult,
    ai: &crate::ai::AiConfig,
    usage: TokenUsage,
) -> Result<(), String> {
    let tx = super::db::write_transaction(conn)
        .map_err(|err| format!("begin summary transaction: {err}"))?;
    #[cfg(test)]
    super::db::write_checkpoint(&tx, "summary");
    let revision_matched = super::migrate::priced_revision_matches(&tx)?;
    let now = chrono::Utc::now().timestamp_millis();
    tx.execute(
        "UPDATE session SET goal_summary=?3, goal_cluster=?4 WHERE kind=?1 AND session_id=?2",
        params![
            session.kind,
            session.session_id,
            result.goal,
            result.cluster
        ],
    )
    .map_err(|err| format!("update session summary: {err}"))?;
    let findings =
        serde_json::to_string(&result.findings).map_err(|err| format!("encode findings: {err}"))?;
    let rework = serde_json::json!({"happened": result.rework_happened, "cause": result.rework_cause, "category": result.rework_category}).to_string();
    tx.execute(
        "INSERT INTO summary (kind,session_id,created_at,model_used,findings,rework_note,cost_note,goal_summary,goal_cluster,summary,cluster,model,outcome,confidence,rework_category,prompt_version,parse_error,error_kind,input_tokens,output_tokens,attempt_count,last_error_at,last_ok_at) \
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?8,?9,?4,?10,?11,?12,?13,NULL,CASE WHEN ?14 THEN 'id-mismatch' ELSE NULL END,?15,?16,0,NULL,?3) \
         ON CONFLICT(kind,session_id) DO UPDATE SET created_at=excluded.created_at, model_used=excluded.model_used, findings=excluded.findings, rework_note=excluded.rework_note, cost_note=excluded.cost_note, goal_summary=excluded.goal_summary, goal_cluster=excluded.goal_cluster, summary=excluded.summary, cluster=excluded.cluster, model=excluded.model, outcome=excluded.outcome, confidence=excluded.confidence, rework_category=excluded.rework_category, prompt_version=excluded.prompt_version, parse_error=NULL, error_kind=excluded.error_kind, input_tokens=excluded.input_tokens, output_tokens=excluded.output_tokens, attempt_count=0, last_ok_at=excluded.created_at, last_error_at=NULL",
         params![session.kind, session.session_id, now, ai.sanitized_model(), findings, rework, result.cost_note, result.goal, result.cluster, result.outcome, result.confidence, result.rework_category, PROMPT_VERSION, result.id_mismatch, usage.input, usage.output],
    ).map_err(|err| format!("upsert summary row: {err}"))?;
    if revision_matched {
        super::migrate::record_priced_revision(&tx)?;
    }
    tx.commit()
        .map_err(|err| format!("commit summary transaction: {err}"))
}

fn save_parse_error(
    conn: &mut Connection,
    session: &PendingSession,
    failure: &Failure,
    usage: TokenUsage,
) -> Result<(), String> {
    let tx = super::db::write_transaction(conn).map_err(|_| STORAGE_ERROR)?;
    #[cfg(test)]
    super::db::write_checkpoint(&tx, "summary");
    let revision_matched = super::migrate::priced_revision_matches(&tx).map_err(|_| STORAGE_ERROR)?;
    let now = chrono::Utc::now().timestamp_millis();
    let kind = failure.kind();
    let detail = match failure {
        Failure::Exit(Some(code)) => format!("exit {code}"),
        _ => kind.to_string(),
    };
    tx.execute(
        "INSERT INTO summary (kind,session_id,created_at,parse_error,error_kind,prompt_version,
         attempt_count,last_error_at,input_tokens,output_tokens) VALUES (?1,?2,?3,?4,?5,?6,1,?3,?7,?8)
         ON CONFLICT(kind,session_id) DO UPDATE SET created_at=COALESCE(summary.last_ok_at,excluded.created_at),
         parse_error=excluded.parse_error,error_kind=excluded.error_kind,prompt_version=excluded.prompt_version,
         attempt_count=COALESCE(summary.attempt_count,0)+1,last_error_at=excluded.last_error_at,
         input_tokens=excluded.input_tokens,output_tokens=excluded.output_tokens",
        params![session.kind, session.session_id, now, detail, kind, PROMPT_VERSION, usage.input, usage.output],
    ).map_err(|_| STORAGE_ERROR)?;
    if revision_matched {
        super::migrate::record_priced_revision(&tx).map_err(|_| STORAGE_ERROR)?;
    }
    tx.commit().map_err(|_| STORAGE_ERROR.into())
}

/// Exercise the real success/error persistence without running an AI process.
#[cfg(test)]
pub(crate) fn save_summary_for_heavy_test(conn: &mut Connection, success: bool) {
    save_summary_for_writer_test(conn, "codex", "session-00", success).unwrap();
}

#[cfg(test)]
pub(crate) fn save_summary_for_writer_test(
    conn: &mut Connection, kind: &str, session_id: &str, success: bool,
) -> Result<(), String> {
    let session = PendingSession {
        kind:kind.into(), session_id:session_id.into(), source_path:None,
        ai_title:None, turn_count:10, compact_count:0,
        wall_ms:None, cost_usd:1.0,
    };
    if success {
        let result = ValidResult {
            id_mismatch:false, goal:"saved summary".into(), cluster:"test".into(),
            outcome:"done".into(), findings:Vec::new(), rework_happened:false,
            rework_cause:String::new(), rework_category:"none".into(),
            cost_note:String::new(), confidence:"high".into(),
        };
        upsert_result(conn, &session, &result, &crate::ai::AiConfig::default(), TokenUsage::default())
    } else {
        save_parse_error(conn, &session, &Failure::Parse, TokenUsage::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!("tests/summary_automation_tests.rs");

    const ALL_RANGE: ResolvedRange = ResolvedRange {
        from: i64::MIN / 4,
        to: i64::MAX / 4,
    };

    fn insert_eligible_session(conn: &Connection, id: &str, started_at: i64) {
        conn.execute(
            "INSERT INTO session(kind, session_id, origin, started_at, is_sidechain, turn_count, user_msg_count) VALUES ('codex', ?1, 'unknown', ?2, 0, 3, 3)",
            params![id, started_at],
        )
        .expect("eligible session");
        conn.execute(
            "INSERT INTO source_file(path, kind, size_bytes, mtime_ns, parsed_bytes, parsed_lines, session_id, last_indexed) VALUES (?1, 'codex', 0, 0, 0, 0, ?2, 0)",
            params![format!("C:/test/{id}.jsonl"), id],
        )
        .expect("eligible source file");
    }

    /// A log database on disk holding `count` sessions waiting for a summary.
    fn waiting_sessions(count: usize) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().expect("temp dir");
        let db = dir.path().join("ailog.db");
        let conn = crate::ailog::open_db(&db).expect("open db");
        for index in 0..count {
            let id = format!("s{index}");
            let source = dir.path().join(format!("{id}.jsonl"));
            fs::write(&source, r#"{"type":"user","message":{"content":"task"}}"#).expect("source");
            conn.execute(
                "INSERT INTO session(kind, session_id, origin, started_at, is_sidechain, turn_count, user_msg_count) VALUES ('codex', ?1, 'unknown', ?2, 0, 3, 3)",
                params![id, index as i64],
            )
            .expect("session");
            conn.execute(
                "INSERT INTO source_file(path, kind, size_bytes, mtime_ns, parsed_bytes, parsed_lines, session_id, last_indexed) VALUES (?1, 'codex', 0, 0, 0, 0, ?2, 0)",
                params![source.to_string_lossy().into_owned(), id],
            )
            .expect("source file");
        }
        (dir, db)
    }

    /// A batch run in which `execute` stands in for the CLI.
    fn run_over(
        db: &std::path::Path,
        ai_now: impl Fn() -> Ready,
        execute: impl Fn(&InputSession, &crate::ai::AiConfig, &AtomicBool, &ChildRegistry) -> Response,
    ) -> SummarizeReport {
        run_summarize_blocking(
            db.to_path_buf(), 50, false, ALL_RANGE, ai_now, Arc::new(AtomicBool::new(false)),
            ChildRegistry::default(), SessionSummaryRegistry::default(), None, execute,
        )
        .expect("summary run")
    }

    fn answer(input: &InputSession) -> Response {
        Ok(CliReply {
            text: format!(
                r#"{{"id":"{}","goal":"goal","goal_cluster":"other","outcome":"done","confidence":"high"}}"#,
                input.id
            ),
            usage: TokenUsage { input: 8, output: 2 },
        })
    }

    fn summary_rows(db: &std::path::Path) -> i64 {
        crate::ailog::open_db(db)
            .expect("open db")
            .query_row("SELECT COUNT(*) FROM summary", [], |row| row.get(0))
            .expect("summary rows")
    }

    fn pending_in(db: &std::path::Path) -> usize {
        pending_count(&crate::ailog::open_db(db).expect("open db"), false, ALL_RANGE).expect("pending")
    }

    #[test]
    fn model_refusal_is_reported_first_even_after_a_parse_error() {
        let (_dir, db) = waiting_sessions(3);
        let calls = std::cell::Cell::new(0);
        let report = run_over(&db, ready, |_, _, _, _| {
            calls.set(calls.get() + 1);
            match calls.get() {
                1 => Err(Failure::Parse),
                2 => Err(Failure::Model),
                _ => panic!("continued after model refusal"),
            }
        });
        assert_eq!(calls.get(), 2);
        assert_eq!(report.errors.first().map(String::as_str), Some(crate::ai::MODEL_UNAVAILABLE));
        assert_eq!(summary_rows(&db), 1);
    }

    #[test]
    fn a_refused_model_stops_the_batch_and_leaves_every_session_pending() {
        let (_dir, db) = waiting_sessions(5);
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let ai = ready;

        let report = run_over(&db, ai, |_, _, _, _| {
            calls.fetch_add(1, Ordering::SeqCst);
            Err(Failure::Model)
        });

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(report.errors, vec![crate::ai::MODEL_UNAVAILABLE.to_string()]);
        assert_eq!((report.sessions_done, report.sessions_remaining), (0, 5));
        assert_eq!(summary_rows(&db), 0);
        assert_eq!(pending_in(&db), 5);

        // Another model was picked: the very next run takes the same sessions.
        let report = run_over(&db, ai, |input, _, _, _| answer(input));
        assert_eq!((report.sessions_done, report.sessions_remaining), (5, 0));
        assert!(report.errors.is_empty(), "{:?}", report.errors);
    }

    #[test]
    fn scheduled_sends_recheck_live_switches_and_model_while_layout_saves_fail() {
        use crate::ai::shared_settings::ChangeForTest;
        use crate::db::storage;
        let _serial = storage::persistence_test_lock();
        storage::reset_quarantined_schema_for_test();
        let (dir, db) = waiting_sessions(3);
        let path = dir.path().join("data.json");
        let mut saved = storage::PersistentData::default();
        saved.settings.ai_link_enabled = Some(true);
        saved.settings.ailog_auto_summary_enabled = Some(true);
        fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();

        let change = |patch| {
            let live = ChangeForTest::new(patch);
            storage::FAIL_MIRROR_REPLACE.with(|fault| fault.set(true));
            let result = storage::update(path.as_path(), |data| {
                crate::ai::shared_settings::apply(&mut data.settings);
            });
            storage::FAIL_MIRROR_REPLACE.with(|fault| fault.set(false));
            assert!(result.is_err());
            assert_eq!(fs::read(&path).unwrap(), serde_json::to_vec(&saved).unwrap());
            live
        };
        let current = || crate::commands::ailog::load_auto_summary_config(path.as_path()).ok_or("disabled");
        let _model = change(serde_json::json!({
            "ai_feature_sets": { "session_summary": {
                "provider": "claude-code", "model": "opus", "family": null, "effort": "high"
            }}
        }));
        let off = std::cell::OnceCell::new();
        let report = run_over(&db, current, |input, ai, _, _| {
            assert_eq!(ai.provider, AiProvider::ClaudeCode);
            assert_eq!((ai.model.as_str(), ai.effort.as_str()), ("opus", "high"));
            let args = summary_args(ai);
            assert!(args.windows(2).any(|pair| pair == ["--model", "opus"]));
            assert!(args.windows(2).any(|pair| pair == ["--effort", "high"]));
            assert!(off.set(change(serde_json::json!({ "ai_link_enabled": false }))).is_ok());
            answer(input)
        });
        assert_eq!((report.sessions_done, report.sessions_remaining), (1, 2));
        let stopped = run_over(&db, current, |_, _, _, _| panic!("sent after AI was disabled"));
        assert_eq!(stopped.sessions_done, 0);

        let _manual_only = change(serde_json::json!({
            "ai_link_enabled": true, "ailog_auto_summary_enabled": false
        }));
        let manual = crate::ai::resolve_loaded(
            storage::load_for_ai(path.as_path()), crate::ai::AiFeature::SessionSummary,
        ).unwrap();
        assert_eq!(manual.model, "opus");
        let stopped = run_over(&db, current, |_, _, _, _| panic!("automatic summary was disabled"));
        assert_eq!((stopped.sessions_done, stopped.sessions_remaining), (0, 2));
    }

    #[test]
    fn nothing_waiting_is_sent_once_ai_is_off() {
        let (_dir, db) = waiting_sessions(5);

        // Off before the first send: no CLI, nothing recorded.
        let report = run_over(&db, || Err("disabled"), |_, _, _, _| panic!("sent while AI is off"));
        assert_eq!((report.sessions_done, report.sessions_remaining), (0, 5));
        assert!(report.errors.is_empty(), "{:?}", report.errors);
        assert_eq!(summary_rows(&db), 0);

        // Turned off while the first session ran: only that session was sent.
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let calls = std::sync::atomic::AtomicUsize::new(0);
        let report = run_over(
            &db,
            || (asked.fetch_add(1, Ordering::SeqCst) == 0).then(crate::ai::AiConfig::default).ok_or("disabled"),
            |input, _, _, _| {
                calls.fetch_add(1, Ordering::SeqCst);
                answer(input)
            },
        );
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!((report.sessions_done, report.sessions_remaining), (1, 4));
        assert_eq!(summary_rows(&db), 1);
    }

    #[test]
    fn same_session_claim_is_exclusive_and_released() {
        let registry: SessionSummaryRegistry = Arc::new(Mutex::new(HashSet::new()));
        let first = try_claim_session(&registry, "codex", "same").expect("first claim");
        assert!(try_claim_session(&registry, "codex", "same").is_none());
        assert!(try_claim_session(&registry, "claude", "same").is_some());
        drop(first);
        assert!(try_claim_session(&registry, "codex", "same").is_some());
    }

    #[test]
    fn fetch_pending_uses_only_the_latest_source_for_each_session() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        insert_eligible_session(&conn, "same", 1);
        conn.execute(
            "INSERT INTO source_file(path, kind, size_bytes, mtime_ns, parsed_bytes, parsed_lines, session_id, last_indexed) VALUES ('C:/test/same-new.jsonl', 'codex', 0, 0, 0, 0, 'same', 10)",
            [],
        )
        .expect("newer source");
        let rows = fetch_pending(&conn, 10, false, ALL_RANGE, &HashSet::new()).expect("pending rows");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].source_path.as_deref(), Some("C:/test/same-new.jsonl"));
    }

    #[test]
    fn force_fetch_skips_completed_sessions_and_advances_to_the_next_one() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        insert_eligible_session(&conn, "first", 1);
        insert_eligible_session(&conn, "second", 2);

        let first = fetch_pending(&conn, 1, true, ALL_RANGE, &HashSet::new())
            .expect("first forced batch");
        assert_eq!(first[0].session_id, "second");

        let mut completed = HashSet::new();
        completed.insert(key(&first[0]));
        let second = fetch_pending(&conn, 1, true, ALL_RANGE, &completed)
            .expect("second forced batch");
        assert_eq!(second[0].session_id, "first");

        completed.insert(key(&second[0]));
        assert!(fetch_pending(&conn, 1, true, ALL_RANGE, &completed)
            .expect("forced run stop condition")
            .is_empty());
    }

    #[test]
    fn enums_round_to_fixed_values() {
        assert_eq!(normalize_cluster("教材"), "other");
        assert_eq!(normalize_outcome("x"), "unclear");
        assert_eq!(normalize_kind("x"), "constraint");
        assert_eq!(normalize_category("x"), "none");
        assert_eq!(normalize_confidence("x"), "low");
    }
    #[test]
    fn json_extraction_accepts_prose_and_fences() {
        assert_eq!(
            extract_json("text ```json\n{\"a\":1}\n```"),
            Some("{\"a\":1}")
        );
    }

    #[test]
    fn output_with_one_character_id_mismatch_is_accepted() {
        let raw = r#"{"id":"session-abd","goal":"goal","goal_cluster":"other","outcome":"done","findings":[],"rework":{"happened":false},"cost_note":"","confidence":"high"}"#;
        let result = validate_output(raw, "session-abc").expect("accepted output");
        assert!(result.id_mismatch);
        assert_eq!(result.goal, "goal");
    }
    #[test]
    fn input_limit_keeps_higher_priority_material() {
        let mut text = String::new();
        for _ in 0..30 {
            text.push_str("x".repeat(500).as_str());
        }
        let mut material = String::new();
        for part in [text, "lower".to_string()] {
            let left = INPUT_LIMIT.saturating_sub(material.chars().count());
            material.push_str(&crate::ailog::truncate_chars(&part, left));
        }
        assert_eq!(material.chars().count(), INPUT_LIMIT);
        assert!(!material.contains("lower"));
    }

    #[test]
    fn prompt_version_selects_old_rows_unless_forced() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        insert_eligible_session(&conn, "s", 1);
        conn.execute("INSERT INTO summary(kind, session_id, created_at, prompt_version) VALUES ('codex', 's', 1, 1)", []).expect("old summary");
        assert_eq!(
            pending_count(&conn, false, ALL_RANGE).expect("old pending"),
            1
        );
        conn.execute("UPDATE summary SET prompt_version=?1", [PROMPT_VERSION])
            .expect("current summary");
        assert_eq!(
            pending_count(&conn, false, ALL_RANGE).expect("current skipped"),
            0
        );
        assert_eq!(
            pending_count(&conn, true, ALL_RANGE).expect("force includes current"),
            1
        );
    }

    #[test]
    fn current_parse_errors_become_pending_after_the_retry_window() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        insert_eligible_session(&conn, "retry", 1);
        conn.execute("INSERT INTO summary(kind, session_id, created_at, prompt_version, parse_error, attempt_count, last_error_at) VALUES ('codex', 'retry', 1, ?1, 'failed', 1, 1)", [PROMPT_VERSION]).expect("failed summary");
        assert_eq!(
            pending_count(&conn, false, ALL_RANGE).expect("retry pending"),
            1
        );
    }

    #[test]
    fn pending_scope_applies_to_count_and_fetch() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        let now = 2_000_000_000_000_i64;
        for (id, age_days) in [("six", 6), ("eight", 8), ("thirty_one", 31)] {
            insert_eligible_session(&conn, id, now - age_days * 86_400_000);
        }
        let seven_days = ResolvedRange {
            from: now - 7 * 86_400_000,
            to: now,
        };
        let thirty_days = ResolvedRange {
            from: now - 30 * 86_400_000,
            to: now,
        };
        assert_eq!(
            pending_count(&conn, false, seven_days).expect("7 day count"),
            1
        );
        assert_eq!(
            pending_count(&conn, false, thirty_days).expect("30 day count"),
            2
        );
        assert_eq!(
            pending_count(&conn, false, ALL_RANGE).expect("all count"),
            3
        );
        let seven =
            fetch_pending(&conn, 10, false, seven_days, &HashSet::new()).expect("7 day fetch");
        assert_eq!(
            seven
                .iter()
                .map(|entry| entry.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["six"]
        );
    }

    #[test]
    fn default_scope_excludes_sidechains_but_force_includes_them() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        insert_eligible_session(&conn, "main", 1);
        conn.execute(
            "INSERT INTO session(kind, session_id, origin, started_at, is_sidechain, turn_count, user_msg_count) VALUES ('codex', 'sidechain', 'unknown', 1, 1, 3, 3)",
            [],
        )
        .expect("sidechain session");
        conn.execute(
            "INSERT INTO source_file(path, kind, size_bytes, mtime_ns, parsed_bytes, parsed_lines, session_id, last_indexed) VALUES ('C:/test/sidechain.jsonl', 'codex', 0, 0, 0, 0, 'sidechain', 0)",
            [],
        )
        .expect("sidechain source file");

        assert_eq!(pending_count(&conn, false, ALL_RANGE).expect("default scope"), 1);
        assert_eq!(pending_count(&conn, true, ALL_RANGE).expect("force scope"), 2);
    }

    #[test]
    fn retry_pending_excludes_recent_exhausted_and_successful_rows() {
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        let now = chrono::Utc::now().timestamp_millis();
        for id in ["old_error", "recent_error", "exhausted_error", "successful"] {
            insert_eligible_session(&conn, id, now);
        }
        for (id, error, attempts, error_at) in [
            ("old_error", Some("failed"), 1, now - RETRY_DELAY_MS - 1),
            ("recent_error", Some("failed"), 1, now),
            (
                "exhausted_error",
                Some("failed"),
                MAX_ATTEMPTS,
                now - RETRY_DELAY_MS - 1,
            ),
            ("successful", None, 1, now - RETRY_DELAY_MS - 1),
        ] {
            conn.execute("INSERT INTO summary(kind, session_id, created_at, prompt_version, parse_error, attempt_count, last_error_at) VALUES ('codex', ?1, ?2, ?3, ?4, ?5, ?6)", params![id, now, PROMPT_VERSION, error, attempts, error_at]).expect("summary");
        }
        let range = ResolvedRange {
            from: now - 1,
            to: now + 1,
        };
        assert_eq!(
            pending_count(&conn, false, range).expect("only old error retries"),
            1
        );
    }

    #[test]
    fn old_prompt_parse_error_obeys_retry_window_and_attempt_limit_after_save() {
        let mut conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        let now = chrono::Utc::now().timestamp_millis();
        insert_eligible_session(&conn, "old-retry", now);
        conn.execute(
            "INSERT INTO summary(kind, session_id, created_at, prompt_version, parse_error, attempt_count, last_error_at) VALUES ('codex', 'old-retry', ?1, ?2, 'old failure', 1, ?1)",
            params![now, PROMPT_VERSION - 1],
        )
        .expect("old failed summary");
        let range = ResolvedRange {
            from: now - 1,
            to: now + 1,
        };
        assert_eq!(
            pending_count(&conn, false, range).expect("old prompt is pending"),
            1
        );

        let session = PendingSession {
            kind: "codex".to_string(),
            session_id: "old-retry".to_string(),
            source_path: None,
            ai_title: None,
            turn_count: 0,
            compact_count: 0,
            wall_ms: None,
            cost_usd: 0.0,
        };
        save_parse_error(&mut conn, &session, &Failure::Parse, TokenUsage::default()).expect("save failure");
        let (version, attempts, last_error_at): (i64, i64, i64) = conn
            .query_row(
                "SELECT prompt_version, attempt_count, last_error_at FROM summary WHERE kind='codex' AND session_id='old-retry'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("saved retry state");
        assert_eq!(version, PROMPT_VERSION);
        assert_eq!(attempts, 2);
        assert!(last_error_at >= now);
        assert_eq!(
            pending_count(&conn, false, range).expect("recent failure waits"),
            0
        );

        conn.execute(
            "UPDATE summary SET last_error_at=?1 WHERE kind='codex' AND session_id='old-retry'",
            [chrono::Utc::now().timestamp_millis() - RETRY_DELAY_MS - 1],
        )
        .expect("expire retry window");
        assert_eq!(
            pending_count(&conn, false, range).expect("expired failure retries"),
            1
        );
        conn.execute(
            "UPDATE summary SET attempt_count=?1 WHERE kind='codex' AND session_id='old-retry'",
            [MAX_ATTEMPTS],
        )
        .expect("exhaust attempts");
        assert_eq!(
            pending_count(&conn, false, range).expect("exhausted failure stops"),
            0
        );
    }

    #[test]
    fn upsert_result_records_configured_model() {
        let mut conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        let session = PendingSession { kind: "codex".into(), session_id: "model-test".into(), source_path: None, ai_title: None, turn_count: 0, compact_count: 0, wall_ms: None, cost_usd: 0.0 };
        let result = ValidResult { id_mismatch: false, goal: "goal".into(), cluster: "other".into(), outcome: "done".into(), findings: vec![], rework_happened: false, rework_cause: String::new(), rework_category: "none".into(), cost_note: String::new(), confidence: "high".into() };
        let ai = crate::ai::AiConfig { provider: crate::ai::AiProvider::Codex, model: "configured-test-model".into(), effort: "low".into() };
        upsert_result(&mut conn, &session, &result, &ai, TokenUsage::default()).expect("upsert");
        let model: String = conn.query_row("SELECT model_used FROM summary WHERE kind=?1 AND session_id=?2", params![session.kind, session.session_id], |row| row.get(0)).expect("model");
        assert_eq!(model, "configured-test-model");
    }

    #[test]
    fn grok_material_holds_each_instruction_the_failed_tool_and_the_last_reply() {
        fn record(session: &str, update: Value) -> String {
            serde_json::json!({"timestamp":1786900000,"method":"session/update","params":{"sessionId":session,"update":update}})
                .to_string()
                + "\n"
        }
        fn chunk(session: &str, kind: &str, meta: Value, text: &str) -> String {
            record(session, serde_json::json!({"sessionUpdate":kind,"content":{"type":"text","text":text},"_meta":meta}))
        }
        let user = |prompt: i64, text: &str| chunk("G1", "user_message_chunk", serde_json::json!({"promptIndex":prompt}), text);
        let agent = |prompt: &str, text: &str| chunk("G1", "agent_message_chunk", serde_json::json!({"promptId":prompt}), text);
        let thought = |text: &str| chunk("G1", "agent_thought_chunk", Value::Null, text);
        let tool = |id: &str, name: &str| record("G1", serde_json::json!({"sessionUpdate":"tool_call","toolCallId":id,"title":name,"status":"in_progress"}));
        let done = |id: &str, status: &str, output: Value| record("G1", serde_json::json!({"sessionUpdate":"tool_call_update","toolCallId":id,"status":status,"rawOutput":output}));
        let long = "x".repeat(600);
        let records = [
            user(0, "fix the "),
            user(0, "parser"),
            agent("P0", "I will look."),
            tool("c1", "run_terminal_cmd"),
            done("c1", "failed", serde_json::json!("permission denied")),
            tool("c2", "read_file"),
            done("c2", "completed", serde_json::json!({"output":"file body"})),
            user(1, &long),
            user(2, "[mycmux-next-action] machine input"),
            agent("P2", "Fixed "),
            thought("private reasoning"),
            agent("P2", "the parser."),
            chunk("G2", "user_message_chunk", serde_json::json!({"promptIndex":3}), "another session"),
            // A record the CLI is still writing.
            r#"{"params":{"sessionId":"G1","update":{"sessionUpdate":"agent_message_chunk","content":{"text":"half wri"#.to_string(),
        ]
        .concat();
        let dir = tempfile::tempdir().expect("temp dir");
        let path = dir.path().join("updates.jsonl");
        fs::write(&path, records).expect("fixture");
        let conn = Connection::open_in_memory().expect("memory database");
        crate::ailog::schema::init(&conn).expect("schema");
        let session = PendingSession {
            kind: crate::ailog::KIND_GROK.into(),
            session_id: "G1".into(),
            source_path: Some(path.to_string_lossy().into_owned()),
            ai_title: None,
            turn_count: 3,
            compact_count: 0,
            wall_ms: None,
            cost_usd: 0.0,
        };

        let material = build_input(&conn, &session).expect("input").material;

        let capped = "x".repeat(500);
        assert!(material.starts_with(&format!(
            "\n## ユーザー発話\nfix the parser\n\n## ユーザー発話\n{capped}\n\n## エラー tool_result\nrun_terminal_cmd: permission denied\n\n## 最終アシスタントメッセージ\nFixed the parser.\n\n## 定量値\n"
        )), "{material}");
        for absent in ["I will look.", "file body", "machine input", "private reasoning", "another session", "half wri"] {
            assert!(!material.contains(absent), "{absent}");
        }
    }

    #[test]
    fn codex_rollout_material_keeps_user_answer_and_error() {
        let path =
            std::env::temp_dir().join(format!("ailog-material-{}.jsonl", std::process::id()));
        fs::write(&path, concat!(
            r#"{"type":"session_meta","payload":{"id":"s"}}"#, "\n",
            r#"{"type":"event_msg","payload":{"type":"user_message","message":"fix the parser"}}"#, "\n",
            r#"{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"text":"implemented the fix"}]}}"#, "\n",
            r#"{"type":"response_item","payload":{"type":"function_call_output","is_error":true,"output":"Error: denied"}}"#,
        )).expect("fixture");
        let material = read_transcript_material("codex", "s", &path.to_string_lossy()).expect("material");
        let _ = fs::remove_file(path);
        assert_eq!(material.user, vec!["fix the parser"]);
        assert_eq!(
            material.assistant_last.as_deref(),
            Some("implemented the fix")
        );
        assert_eq!(material.errors, vec!["Error: denied"]);
    }
}
