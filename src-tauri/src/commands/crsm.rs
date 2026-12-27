//! The session index behind 続きから (launcher) and Ctrl+P.
//!
//! Built in-process from the vendored `crsm-core` crate (see
//! `crates/crsm-core/VENDOR.md`) rather than by running the `crsm` CLI. A macOS
//! GUI app inherits launchd's minimal PATH, so the binary was never found no
//! matter where it was installed, and both lists were permanently empty there.

use crate::session_list::cache::{self, SessionSnapshot};
use crate::session_list::{self, codex_state, grok, is_task_bootstrap, SessionRow};
use crsm_core::path_norm::home_dir;
use crsm_core::preview::trim_preview;
use crsm_core::sessions::{load_cached_sessions, CACHE_FRESH_TTL_SECS};
use crsm_core::{
    create_handoff_file, rank_sessions, AgentKind, HandoffRequest, HandoffResult, SessionEntry,
};
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Arc, Condvar, Mutex, OnceLock, Weak};
use std::time::SystemTime;

/// What the palette asks for when it does not say; kept here so a caller that
/// omits `limit` gets the same page as before.
const DEFAULT_LIST_LIMIT: usize = 200;
const DEFAULT_RECENT_TURNS: usize = 20;

const CACHE_FRESH_TTL_MS: i64 = CACHE_FRESH_TTL_SECS * 1000;

type RefreshResult = Result<Arc<SessionSnapshot>, String>;
type CacheRead = OnceLock<Result<Option<Arc<SessionSnapshot>>, String>>;

#[derive(Default)]
struct RefreshFlight {
    result: Mutex<Option<RefreshResult>>,
    ready: Condvar,
}

impl RefreshFlight {
    fn wait(&self) -> RefreshResult {
        let mut result = self.result.lock().unwrap_or_else(|e| e.into_inner());
        while result.is_none() {
            result = self.ready.wait(result).unwrap_or_else(|e| e.into_inner());
        }
        result.as_ref().unwrap().clone()
    }
}

#[derive(Default)]
struct RefreshState {
    read: Weak<CacheRead>,
    flight: Option<Arc<RefreshFlight>>,
    generation: u64,
}

#[derive(Default)]
struct RefreshCoordinator(Mutex<RefreshState>);

impl RefreshCoordinator {
    fn status(&self) -> (u64, bool) {
        let state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        (state.generation, state.flight.is_some())
    }

    fn refreshing_since(&self, observed: Option<u64>) -> bool {
        let (generation, active) = self.status();
        active || observed.is_some_and(|before| before != generation)
    }

    // Coalesce overlapping disk reads without keeping any rows after the
    // last reader leaves. A provider scan runs independently of these readers.
    fn begin_read(&self) -> (u64, Option<Arc<RefreshFlight>>, Arc<CacheRead>) {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let read = state.read.upgrade().unwrap_or_else(|| {
            let read = Arc::new(CacheRead::new());
            state.read = Arc::downgrade(&read);
            read
        });
        (state.generation, state.flight.clone(), read)
    }

    /// A cache reader whose generation changed must reread the snapshot instead
    /// of starting a redundant scan after the preceding one has just finished.
    fn claim(&self, observed: Option<u64>) -> Option<(Arc<RefreshFlight>, bool)> {
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flight) = &state.flight {
            return Some((flight.clone(), false));
        }
        if observed.is_some_and(|value| value != state.generation) {
            return None;
        }
        let flight = Arc::new(RefreshFlight::default());
        state.flight = Some(flight.clone());
        Some((flight, true))
    }

    fn run(&self, flight: &Arc<RefreshFlight>, scan: impl FnOnce() -> RefreshResult) -> RefreshResult {
        // Wake every waiter on failure, including an unexpected provider panic.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(scan))
            .unwrap_or_else(|_| Err("crsm session refresh panicked".to_string()));
        let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
        *flight.result.lock().unwrap_or_else(|e| e.into_inner()) = Some(result.clone());
        state.read = Weak::new();
        state.flight = None;
        state.generation += 1;
        flight.ready.notify_all();
        result
    }
}

static REFRESHES: RefreshCoordinator = RefreshCoordinator(Mutex::new(RefreshState {
    read: Weak::new(),
    flight: None,
    generation: 0,
}));

fn cache_is_fresh(generated_at_ms: i64, now_ms: i64) -> bool {
    now_ms.saturating_sub(generated_at_ms).max(0) < CACHE_FRESH_TTL_MS
}

fn scan_sessions(background: bool) -> RefreshResult {
    let (enter, done, id) = if background {
        ("crsm.background-refresh.enter", "crsm.background-refresh.done", None)
    } else {
        ("crsm.list.enter", "crsm.list.done", Some("refresh"))
    };
    // These existing audit marks describe actual provider scans, not joiners.
    crate::perf_timeline::mark(enter, id);
    let result = (|| {
        let home = home_dir().ok_or_else(|| "failed to resolve home directory".to_string())?;
        let rows = session_list::read_sessions()?;
        let source = cache::source_stamp(&home);
        let mut snapshot = snapshot_from_rows(rows, chrono::Utc::now().timestamp_millis());
        snapshot.grok = Some(grok::read(&home));
        let _ = cache::write(&home, source, &snapshot);
        Ok(Arc::new(snapshot))
    })();
    crate::perf_timeline::mark(done, id);
    result
}

fn read_cached_snapshot() -> Result<Option<Arc<SessionSnapshot>>, String> {
    let home = home_dir().ok_or_else(|| "failed to resolve home directory".to_string())?;
    Ok(cache::load(&home, read_cached_snapshot_at).map(Arc::new))
}

fn read_cached_snapshot_at(home: &Path) -> Option<SessionSnapshot> {
    let mut cache = load_cached_sessions(home)?;
    cache.entries.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
    Some(snapshot_from_entries(cache.entries, cache.generated_at.timestamp_millis()))
}

/// Explicit updates always scan or join. Automatic updates recheck freshness,
/// so a background refresh that finished just before the IPC cannot run twice.
fn load_sessions(refresh: bool, automatic: bool) -> RefreshResult {
    load_sessions_with(refresh, automatic, &REFRESHES, read_cached_snapshot, scan_sessions)
}

fn load_sessions_with(
    refresh: bool,
    automatic: bool,
    coordinator: &'static RefreshCoordinator,
    read_cache: impl Fn() -> Result<Option<Arc<SessionSnapshot>>, String>,
    scan: impl Fn(bool) -> RefreshResult + Send + 'static,
) -> RefreshResult {
    if refresh {
        let (flight, leader) = coordinator.claim(None).unwrap();
        return if leader { coordinator.run(&flight, || scan(false)) } else { flight.wait() };
    }
    loop {
        let (generation, active, read) = coordinator.begin_read();
        if automatic {
            if let Some(flight) = active {
                drop(read);
                return flight.wait();
            }
        }
        let cached = read.get_or_init(&read_cache).clone()?;
        drop(read);
        if let Some(snapshot) = &cached {
            if !snapshot.source_changed
                && cache_is_fresh(snapshot.generated_at_ms, chrono::Utc::now().timestamp_millis())
            {
                if automatic && coordinator.refreshing_since(Some(generation)) {
                    continue;
                }
                return Ok(snapshot.clone());
            }
        }
        let Some((flight, leader)) = coordinator.claim(Some(generation)) else { continue };
        if !automatic {
            if let Some(snapshot) = cached {
                if leader {
                    tauri::async_runtime::spawn_blocking(move || {
                        if coordinator.run(&flight, || scan(true)).is_err() {
                            eprintln!("[crsm] background session refresh failed");
                        }
                    });
                }
                return Ok(snapshot);
            }
        }
        return if leader { coordinator.run(&flight, || scan(false)) } else { flight.wait() };
    }
}

/// crsm-core's own floor for "somebody typed into this".
const MIN_TYPED_CHARS: usize = 10;
/// Well past the lines crsm-core reads, so a follow-up typed after a long first
/// task still keeps the conversation listed.
const TYPED_SCAN_LINES: usize = 2000;

/// The verdict for a transcript, with the size and time it was read at.
static TYPED_VERDICTS: Mutex<BTreeMap<PathBuf, (u64, Option<SystemTime>, bool)>> =
    Mutex::new(BTreeMap::new());

/// Injected records that crsm-core skips too, plus the launchers' own prompts.
fn is_typed_text(text: &str) -> bool {
    let text = text.trim_start();
    !(is_task_bootstrap(text)
        || text.starts_with('<')
        || text.starts_with("# AGENTS.md")
        || text.starts_with("[Request interrupted")
        || text.starts_with("Handoff from previous session."))
}

fn typed_chars(record: &Value) -> usize {
    // Claude keeps {type: "user", message}, Codex {type: "response_item", payload}.
    let message = match record["type"].as_str() {
        Some("user") => &record["message"],
        Some("response_item") => &record["payload"],
        _ => return 0,
    };
    let injected = ["isMeta", "isCompactSummary", "isSidechain"]
        .iter()
        .any(|flag| record[*flag] == true);
    if injected || message["role"] != "user" {
        return 0;
    }
    let texts: Vec<&str> = match &message["content"] {
        Value::String(text) => vec![text],
        Value::Array(parts) => parts
            .iter()
            .filter(|part| matches!(part["type"].as_str(), Some("text" | "input_text")))
            .filter_map(|part| part["text"].as_str())
            .collect(),
        _ => Vec::new(),
    };
    texts
        .into_iter()
        .filter(|text| is_typed_text(text))
        .map(|text| text.chars().count())
        .sum()
}

/// None when the transcript cannot be read, which leaves crsm-core's verdict.
fn has_typed_prompt(path: &Path, count: impl Fn(&Value) -> usize) -> Option<bool> {
    let metadata = std::fs::metadata(path).ok()?;
    let stamp = (metadata.len(), metadata.modified().ok());
    let cached = TYPED_VERDICTS.lock().unwrap_or_else(|e| e.into_inner()).get(path).copied();
    if let Some((len, modified, typed)) = cached {
        if (len, modified) == stamp {
            return Some(typed);
        }
    }
    let file = crate::transcript_io::TranscriptFile::open("crsm", path).ok()?;
    let mut chars = 0;
    let typed = BufReader::new(file)
        .lines()
        .map_while(Result::ok)
        .take(TYPED_SCAN_LINES)
        .filter(|line| line.contains("\"user\""))
        .filter_map(|line| serde_json::from_str::<Value>(&line).ok())
        .any(|record| {
            chars += count(&record);
            chars >= MIN_TYPED_CHARS
        });
    TYPED_VERDICTS.lock().unwrap_or_else(|e| e.into_inner())
        .insert(path.to_path_buf(), (stamp.0, stamp.1, typed));
    Some(typed)
}

/// crsm-core only knows the handoff wording, so it counts the prompt of a new
/// task as typed by the user. Take that verdict again here.
fn discount_task_bootstrap(entry: &mut SessionEntry) {
    let bootstrap =
        |line: &str| is_task_bootstrap(line.strip_prefix("user: ").unwrap_or(line));
    if !entry.preview.lines().any(bootstrap) {
        return;
    }
    if entry.has_user_messages {
        if let Some(typed) = entry.transcript_path.as_deref()
            .and_then(|path| has_typed_prompt(path, typed_chars))
        {
            entry.has_user_messages = typed;
        }
    }
    // Codex titles leave injected prompts out, as they do for a handoff.
    if entry.kind == AgentKind::Codex {
        let kept: Vec<&str> = entry.preview.lines().filter(|line| !bootstrap(line)).collect();
        entry.label = kept
            .first()
            .map(|line| trim_preview(line, 100))
            .unwrap_or_else(|| entry.id.clone());
        entry.preview = kept.join("\n");
    }
}

// A cached row has already passed both visibility checks. Never reopen
// transcripts while serving a page, even when its preview mentions a task.
fn snapshot_from_entries(entries: Vec<SessionEntry>, generated_at_ms: i64) -> SessionSnapshot {
    snapshot_from_rows(session_list::from_crsm(entries), generated_at_ms)
}

fn snapshot_from_rows(mut rows: Vec<SessionRow>, generated_at_ms: i64) -> SessionSnapshot {
    rows.retain_mut(|row| {
        discount_task_bootstrap(&mut row.entry);
        row.entry.has_user_messages
    });
    SessionSnapshot::new(rows, generated_at_ms)
}

fn select_rows<'a>(
    sessions: &'a [SessionRow],
    query: Option<&str>,
    limit: usize,
) -> Vec<&'a SessionRow> {
    let Some(query) = query else {
        return sessions.iter().take(limit).collect();
    };
    // A copy can still mention the original ID in its title or preview.
    // Reserve places for every matching service before ranking text matches.
    let query = query.trim();
    let mut selected: Vec<_> = sessions.iter()
        .filter(|row| row.entry.id == query)
        .take(limit)
        .collect();
    let remaining = limit - selected.len();
    if remaining == 0 {
        return selected;
    }
    let entries: Vec<_> = sessions.iter()
        .filter(|row| row.entry.id != query)
        .map(|row| row.entry.clone())
        .collect();
    let by_id: std::collections::HashMap<_, _> = sessions.iter()
        .map(|row| ((row.entry.kind.as_str(), row.entry.id.as_str()), row))
        .collect();
    selected.extend(rank_sessions(&entries, query, remaining).iter()
        .filter_map(|entry| by_id.get(&(entry.kind.as_str(), entry.id.as_str())).copied()));
    selected
}

fn serialize_session_rows(
    selected: &[&SessionRow],
    runtime_dir: Option<&Path>,
) -> Result<Value, String> {
    let mut rows = serde_json::to_value(selected).map_err(|error| error.to_string())?;
    if !selected.iter().any(|row| row.entry.kind == AgentKind::Claude) {
        return Ok(rows);
    }
    if let (Some(runtime_dir), Some(rows)) = (runtime_dir, rows.as_array_mut()) {
        // A missing profile would otherwise take two filesystem probes per Claude row.
        let marked = match std::fs::read_dir(runtime_dir.join(crate::claude_launch::SESSIONS)) {
            Ok(files) => files
                .map(|file| file.map(|file| file.file_name().to_ascii_lowercase()))
                .collect::<std::io::Result<std::collections::HashSet<_>>>()
                .ok(),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Default::default()),
            Err(_) => None,
        };
        for (session, row) in selected.iter().zip(rows) {
            let entry = &session.entry;
            if entry.kind != AgentKind::Claude {
                continue;
            }
            if marked.as_ref().is_some_and(|ids| {
                !ids.contains(std::ffi::OsStr::new(&entry.id.to_ascii_lowercase()))
            }) {
                continue;
            }
            if let Some(profile) = crate::claude_launch::for_session(runtime_dir, &entry.id) {
                row["launch_profile"] = serde_json::to_value(profile).expect("serializable launch profile");
            }
        }
    }
    Ok(rows)
}

// Each provider is already in activity order. Merge before the page cutoff
// and leave the standalone CLI's ranked search results in their original order.
fn session_page(
    snapshot: &SessionSnapshot,
    query: Option<&str>,
    limit: usize,
    runtime_dir: Option<&Path>,
) -> Result<Value, String> {
    let selected = select_rows(&snapshot.sessions, query, limit);
    merge_page(snapshot, &selected, query, limit, runtime_dir)
}

fn merge_page(
    snapshot: &SessionSnapshot,
    selected: &[&SessionRow],
    query: Option<&str>,
    limit: usize,
    runtime_dir: Option<&Path>,
) -> Result<Value, String> {
    let mut page = serialize_session_rows(selected, runtime_dir)?;
    let Some(grok) = snapshot.grok.as_deref().filter(|rows| !rows.is_empty()) else {
        return Ok(page);
    };
    let query = query.map(str::trim);
    let needle = query.map(str::to_lowercase);
    let exact = query.and_then(|id| grok.iter().find(|row| row.id == id));
    let other = grok.iter().filter(|row| {
        query != Some(row.id.as_str()) && needle.as_ref().is_none_or(|q| row.matches(q))
    });
    let mut extra = exact.into_iter().chain(other).peekable();
    let rows = page.as_array_mut().expect("serialized session list");
    let mut original = selected.iter().zip(std::mem::take(rows)).peekable();
    while rows.len() < limit {
        match (original.peek(), extra.peek()) {
            (None, None) => break,
            (Some((first, _)), Some(next)) if query == Some(first.entry.id.as_str())
                || (query != Some(next.id.as_str()) && first.entry.last_activity >= next.last_activity) =>
            {
                rows.push(original.next().unwrap().1);
            }
            (_, Some(_)) => rows.push(extra.next().unwrap().row()),
            (_, None) => rows.push(original.next().unwrap().1),
        }
    }
    Ok(page)
}

fn page_for_request(
    mut snapshot: Arc<SessionSnapshot>,
    query: Option<&str>,
    limit: usize,
    scope: Option<&str>,
    launcher_kinds: Option<&[String]>,
    runtime_dir: Option<&Path>,
    read_deep: impl FnOnce(Vec<SessionRow>) -> codex_state::CodexList,
) -> Result<(Value, Option<String>), String> {
    match (scope, query) {
        (Some("deep"), None) => {
            // Keep these rows out of the shared snapshot and the startup cache.
            let rows = match Arc::get_mut(&mut snapshot) {
                Some(owned) => std::mem::take(&mut owned.sessions),
                None => snapshot.sessions.clone(),
            };
            let history = read_deep(rows);
            let limit = limit.min(10_000);
            let selected = select_rows(&history.rows, None, limit);
            let page = merge_page(&snapshot, &selected, None, limit, runtime_dir)?;
            Ok((page, history.notice))
        }
        (Some("launcher"), None) => {
            let cutoff = chrono::Utc::now() - chrono::Duration::weeks(1);
            let visible = |kind: &str| launcher_kinds.is_none_or(|kinds| kinds.iter().any(|k| k == kind));
            let selected: Vec<_> = snapshot.sessions.iter()
                .filter(|row| row.account_id.is_none() && visible(row.entry.kind.as_str()))
                .filter(|row| row.entry.kind != AgentKind::Codex || row.entry.last_activity >= cutoff)
                .take(limit)
                .collect();
            let page = if visible("grok") {
                merge_page(&snapshot, &selected, None, limit, runtime_dir)
            } else {
                serialize_session_rows(&selected, runtime_dir)
            }?;
            Ok((page, None))
        }
        _ => session_page(&snapshot, query, limit, runtime_dir).map(|page| (page, None)),
    }
}

fn list_sessions_blocking(
    query: Option<String>,
    limit: usize,
    refresh: bool,
    automatic: bool,
    scope: Option<String>,
    launcher_kinds: Option<Vec<String>>,
) -> Result<Value, String> {
    let observed = (!refresh && !automatic).then(|| REFRESHES.status().0);
    if observed.is_some() {
        crate::perf_timeline::mark("crsm.list.enter", Some("cached"));
    }
    let deep = scope.as_deref() == Some("deep") && query.is_none();
    let snapshot = load_sessions(refresh, automatic || deep)?;
    if observed.is_some() {
        crate::perf_timeline::mark("crsm.list.done", Some("cached"));
    }
    let runtime_dir = crate::test_profile::runtime_dir().ok();
    let generated_at_ms = snapshot.generated_at_ms;
    let source_changed = snapshot.source_changed;
    let (sessions, notice) = page_for_request(
        snapshot, query.as_deref(), limit, scope.as_deref(), launcher_kinds.as_deref(),
        runtime_dir.as_deref(), codex_state::deep_list,
    )?;
    let mut reply = serde_json::json!({
        "cacheGeneratedAtMs": generated_at_ms,
        "cacheAgeMs": chrono::Utc::now().timestamp_millis().saturating_sub(generated_at_ms).max(0),
        "cacheTtlMs": CACHE_FRESH_TTL_MS,
        "refreshing": source_changed || REFRESHES.refreshing_since(observed),
    });
    if let Some(notice) = notice {
        reply["codexNotice"] = Value::String(notice);
    }
    reply["sessions"] = sessions;
    Ok(reply)
}

/// crsm's own spelling, the one the CLI accepts for `--from` / `--target`.
/// "grok" reaches here from the palette's kind union and has no transcript
/// format, so it comes back named in the error rather than silently ignored.
fn parse_agent_kind(value: &str) -> Result<AgentKind, String> {
    AgentKind::from_str(value.trim())
}

/// CLIs that can read a handoff note but keep no transcript crsm can read.
fn note_only_cli(value: &str) -> Option<&'static str> {
    match value.trim() {
        "grok" => Some("grok"),
        "agy" => Some("agy"),
        _ => None,
    }
}

fn parse_handoff_source(value: &str) -> Result<AgentKind, String> {
    match note_only_cli(value) {
        Some(name) => Err(format!("{name} の会話は読み取れないため、引き継ぎ元にできません")),
        None => parse_agent_kind(value),
    }
}

/// The kind crsm-core writes the note for, and the name to put on it instead.
fn parse_handoff_target(value: &str) -> Result<(AgentKind, Option<&'static str>), String> {
    match note_only_cli(value) {
        Some(name) => Ok((AgentKind::Claude, Some(name))),
        None => Ok((parse_agent_kind(value)?, None)),
    }
}

/// crsm-core names a note by the second and overwrites one of the same name, so
/// notes are written one at a time and each moves to a name of its own.
static HANDOFF_NOTES: Mutex<()> = Mutex::new(());

fn create_own_handoff_note(
    relabel: Option<&str>,
    create: impl FnOnce() -> Result<HandoffResult, String>,
) -> Result<HandoffResult, String> {
    let _writing = HANDOFF_NOTES.lock().unwrap_or_else(|e| e.into_inner());
    let mut result = create()?;
    claim_handoff_note(&mut result, relabel)?;
    Ok(result)
}

/// crsm-core only uses the target in the note's header and file name, so a note
/// written for Claude is relabelled for a CLI it does not know.
fn claim_handoff_note(result: &mut HandoffResult, relabel: Option<&str>) -> Result<(), String> {
    let written = result.path.clone();
    let target = result.target_kind.as_str();
    let stem = written
        .file_name()
        .and_then(|file| file.to_str())
        .and_then(|file| file.strip_suffix(&format!("-to-{target}.md")))
        .ok_or_else(|| "unexpected handoff file name".to_string())?;
    let name = relabel.unwrap_or(target);
    let unique = uuid::Uuid::new_v4().simple().to_string();
    let path = written.with_file_name(format!("{stem}-to-{name}-{}.md", &unique[..8]));
    std::fs::rename(&written, &path).map_err(|error| format!("rename handoff: {error}"))?;
    if let Some(name) = relabel {
        let note = std::fs::read_to_string(&path)
            .map_err(|error| format!("read handoff: {error}"))?;
        let note = note.replacen(
            "- Target agent: claude\n",
            &format!("- Target agent: {name}\n"),
            1,
        );
        std::fs::write(&path, note).map_err(|error| format!("write handoff: {error}"))?;
    }
    result.bootstrap_prompt = result.bootstrap_prompt.replace(
        written.to_string_lossy().as_ref(),
        path.to_string_lossy().as_ref(),
    );
    result.path = path;
    Ok(())
}

#[tauri::command]
pub async fn crsm_list_sessions(
    query: Option<String>,
    limit: Option<usize>,
    refresh: Option<bool>,
    auto_refresh: Option<bool>,
    scope: Option<String>,
    launcher_kinds: Option<Vec<String>>,
) -> Result<Value, String> {
    let refresh = refresh.unwrap_or(false);
    let limit = limit.unwrap_or(DEFAULT_LIST_LIMIT);
    let query = query.filter(|value| !value.trim().is_empty());
    crate::util::task::run_blocking("crsm list", move || {
        list_sessions_blocking(query, limit, refresh, auto_refresh.unwrap_or(false), scope, launcher_kinds)
    })
    .await
}

#[tauri::command]
pub(crate) async fn crsm_check_grok_resume(id: String) -> Result<session_list::OpenCheck, String> {
    crate::util::task::run_blocking("check Grok resume", move || {
        let home = home_dir().ok_or_else(|| "failed to resolve home directory".to_string())?;
        Ok(grok::check(&home, &id))
    }).await
}

#[tauri::command(async)]
pub async fn claude_launch_profile(session_id: String) -> Result<Option<crate::claude_launch::Profile>, String> {
    crate::util::task::run_blocking("claude launch profile", move || {
        crate::claude_launch::read_session(&crate::test_profile::runtime_dir()?, &session_id)
    }).await
}

#[tauri::command]
pub async fn crsm_create_handoff(
    session_id: String,
    from_kind: Option<String>,
    target_kind: String,
    recent_turns: Option<usize>,
) -> Result<Value, String> {
    let from_kind = match from_kind.filter(|value| !value.trim().is_empty()) {
        Some(value) => Some(parse_handoff_source(&value)?),
        None => None,
    };
    let (target_kind, relabel) = parse_handoff_target(&target_kind)?;
    let recent_turns = recent_turns.unwrap_or(DEFAULT_RECENT_TURNS);
    crate::util::task::run_blocking("crsm handoff", move || {
        let result = create_own_handoff_note(relabel, || {
            create_handoff_file(&HandoffRequest {
                session_id,
                from_kind,
                target_kind,
                recent_turns,
            })
            .map_err(|error| error.to_string())
        })?;
        let mut value = serde_json::to_value(result)
            .map_err(|error| format!("serialize crsm handoff: {error}"))?;
        if let Some(name) = relabel {
            value["target_kind"] = serde_json::json!(name);
        }
        Ok(value)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{Duration as ChronoDuration, Utc};

    fn entry(id: &str, cwd: &str, minutes_ago: i64, has_user_messages: bool) -> SessionEntry {
        SessionEntry {
            kind: AgentKind::Claude,
            id: id.to_string(),
            cwd: cwd.to_string(),
            label: format!("{id} opening prompt"),
            preview: String::new(),
            last_activity: Utc::now() - ChronoDuration::minutes(minutes_ago),
            started_at: None,
            source: "test".to_string(),
            source_path: PathBuf::from("test.jsonl"),
            transcript_path: None,
            summary_file: None,
            files_modified: Vec::new(),
            incomplete_tasks: Vec::new(),
            has_user_messages,
        }
    }

    fn select_sessions(entries: Vec<SessionEntry>, query: Option<&str>, limit: usize) -> Vec<SessionRow> {
        let snapshot = snapshot_from_entries(entries, 0);
        select_rows(&snapshot.sessions, query, limit).into_iter().cloned().collect()
    }

    fn ids(entries: &[SessionRow]) -> Vec<String> {
        entries.iter().map(|row| row.entry.id.clone()).collect()
    }

    #[test]
    fn history_rows_expose_collaboration_for_marked_plain_claude_only() {
        let runtime = tempfile::tempdir().unwrap();
        let id = "e0a4018a-280a-4c99-a41c-d88b43fbf1c3";
        let profile = serde_json::from_value(serde_json::json!({"collab":{"codex":{}}})).unwrap();
        crate::claude_launch::record(runtime.path(), id, &profile).unwrap();
        let mut hybrid = entry(id, "/project", 0, true);
        hybrid.kind = AgentKind::ClaudeCodex;
        let sessions = [entry(id, "/project", 0, true), hybrid, entry("unmarked", "/project", 0, true)]
            .map(SessionRow::from);
        let rows = serialize_session_rows(
            &select_rows(&sessions, None, 3),
            Some(runtime.path()),
        ).unwrap();
        assert_eq!(rows[0]["launch_profile"], serde_json::json!({"collab":{"codex":{}}}));
        assert!(rows[1].get("launch_profile").is_none());
        assert!(rows[2].get("launch_profile").is_none());
    }

    #[test]
    fn sessions_nobody_typed_into_stay_out_of_the_list() {
        let sessions = vec![
            entry("typed", "C:/work/alpha", 1, true),
            entry("headless", "C:/work/bravo", 2, false),
        ];
        assert_eq!(ids(&select_sessions(sessions, None, 10)), ["typed"]);
    }

    #[test]
    fn a_query_ranks_instead_of_taking_the_most_recent() {
        let sessions = vec![
            entry("alpha", "C:/work/alpha", 1, true),
            entry("bravo", "C:/work/bravo", 2, true),
            entry("charlie", "C:/work/charlie", 3, true),
        ];
        // Without ranking this would answer alpha (the newest); the query has to
        // reach rank_sessions for bravo to win and the rest to drop out.
        assert_eq!(ids(&select_sessions(sessions, Some("bravo"), 10)), ["bravo"]);
    }

    #[test]
    fn id_lookup_keeps_each_exact_service_ahead_of_newer_title_matches() {
        let id = "aa000000-0000-4000-8000-000000000001";
        let mut copy = entry("bb000000-0000-4000-8000-000000000001", "/copy", 0, true);
        copy.label = id.into();
        let original = entry(id, "/original", 1, true);
        let mut hybrid = entry(id, "/hybrid", 2, true);
        hybrid.kind = AgentKind::ClaudeCodex;
        let snapshot = snapshot_from_entries(vec![copy, original, hybrid], 0);

        let one = session_page(&snapshot, Some(id), 1, None).unwrap();
        assert_eq!(one[0]["cwd"], "/original");
        let all = session_page(&snapshot, Some(id), 3, None).unwrap();
        assert_eq!(all[0]["cwd"], "/original");
        assert_eq!(all[1]["cwd"], "/hybrid");
        assert_eq!(all[2]["cwd"], "/copy");
    }

    #[test]
    fn a_newer_grok_preview_cannot_displace_the_selected_id() {
        let id = "aa000000-0000-4000-8000-000000000002";
        let mut snapshot = snapshot_from_entries(vec![], 0);
        snapshot.grok = Some(serde_json::from_value(serde_json::json!([
            {
                "id": "bb000000-0000-4000-8000-000000000002",
                "cwd": "/other", "label": "other", "preview": id,
                "last_activity": "2026-01-02T00:00:00Z", "source_path": "other/summary.json"
            },
            {
                "id": id, "cwd": "/original", "label": "original", "preview": "question",
                "last_activity": "2026-01-01T00:00:00Z", "source_path": "original/summary.json"
            }
        ])).unwrap());
        let one = session_page(&snapshot, Some(id), 1, None).unwrap();
        assert_eq!(one[0]["id"], id);
        let both = session_page(&snapshot, Some(id), 2, None).unwrap();
        assert_eq!(both[0]["cwd"], "/original");
        assert_eq!(both[1]["cwd"], "/other");
    }

    #[test]
    fn an_empty_list_takes_the_newest_up_to_the_limit() {
        let sessions = vec![
            entry("alpha", "C:/work/alpha", 1, true),
            entry("bravo", "C:/work/bravo", 2, true),
            entry("charlie", "C:/work/charlie", 3, true),
        ];
        assert_eq!(
            ids(&select_sessions(sessions, None, 2)),
            ["alpha", "bravo"]
        );
    }

    /// The frontend reads these field names straight off the command's reply
    /// (`CrsmSessionEntry` in src/lib/ipc.ts), and they are what `crsm list
    /// --json` prints.
    #[test]
    fn entries_serialise_with_the_cli_field_names() {
        let value = serde_json::to_value(vec![entry("alpha", "C:/work/alpha", 1, true)])
            .expect("serialize entries");
        let first = value[0].as_object().expect("entry object");
        let mut keys = first.keys().map(String::as_str).collect::<Vec<_>>();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "cwd",
                "files_modified",
                "has_user_messages",
                "id",
                "incomplete_tasks",
                "kind",
                "label",
                "last_activity",
                "preview",
                "source",
                "source_path",
                "started_at",
                "summary_file",
                "transcript_path",
            ]
        );
        assert_eq!(first["kind"], serde_json::json!("claude"));
        assert!(first["last_activity"].is_string());
    }

    /// Same contract on the handoff side: `CrsmHandoffResult` in src/lib/ipc.ts
    /// reads these names, and they are what `crsm handoff --json` prints.
    /// crsm-core's own smoke test covers the file this result points at.
    #[test]
    fn handoff_results_serialise_with_the_cli_field_names() {
        let value = serde_json::to_value(crsm_core::HandoffResult {
            path: PathBuf::from("C:/Users/test/.crsm/handoff/20260917T000000Z-claude-to-codex.md"),
            bootstrap_prompt: "Handoff from previous session.".to_string(),
            from_kind: AgentKind::Claude,
            target_kind: AgentKind::Codex,
            from_session_id: "session-a".to_string(),
            cwd: "C:/work/alpha".to_string(),
        })
        .expect("serialize handoff result");
        let result = value.as_object().expect("handoff object");
        let mut keys = result.keys().map(String::as_str).collect::<Vec<_>>();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "bootstrap_prompt",
                "cwd",
                "from_kind",
                "from_session_id",
                "path",
                "target_kind",
            ]
        );
        assert_eq!(result["from_kind"], serde_json::json!("claude"));
        assert_eq!(result["target_kind"], serde_json::json!("codex"));
    }

    #[test]
    fn only_explicit_history_search_reads_old_codex_rows_and_keeps_the_snapshot_private() {
        let mut old = entry("old", "/codex", 9 * 24 * 60, true);
        old.kind = AgentKind::Codex;
        let mut recent = entry("recent", "/codex", 1, true);
        recent.kind = AgentKind::Codex;
        let mut entries = vec![recent, old, entry("older-claude", "/project", 15 * 24 * 60, true)];
        entries.extend((0..1_000).map(|i| entry(&format!("entry-{i}"), "/project", 30_000 + i, true)));
        let snapshot = Arc::new(snapshot_from_entries(entries, 1));
        let ordinary = |query, limit, scope| {
            let (rows, notice) = page_for_request(snapshot.clone(), query, limit, scope, None, None,
                |_| panic!("unexpected Codex database read")).unwrap();
            assert!(notice.is_none());
            rows
        };
        let initial = ordinary(None, 1_000, None);
        assert_eq!(initial.as_array().unwrap().len(), 1_000);
        let launcher = ordinary(None, 40, Some("launcher"));
        assert_eq!(launcher.as_array().unwrap().len(), 40);
        assert_eq!(launcher[0]["id"], "recent");
        assert_eq!(launcher[1]["id"], "older-claude");
        assert_eq!(ordinary(Some("old"), 50, Some("deep"))[0]["id"], "old");

        let (page, notice) = page_for_request(snapshot.clone(), None, 10_000, Some("deep"), None, None, |mut rows| {
            assert_eq!(rows.len(), 1_003);
            let mut compressed = entry("compressed", "/codex", 0, true);
            compressed.kind = AgentKind::Codex;
            compressed.transcript_path = Some("rollout.jsonl.zst".into());
            rows.insert(0, compressed.into());
            codex_state::CodexList {
                rows, excluded: Default::default(),
                notice: Some("引き継ぎで始めた古い会話は 3 件出ていません".into()),
            }
        }).unwrap();
        assert_eq!(page[0]["id"], "compressed");
        assert_eq!(page[0]["compressed"], true);
        assert_eq!(page.as_array().unwrap().len(), 1_004);
        assert_eq!(notice.as_deref(), Some("引き継ぎで始めた古い会話は 3 件出ていません"));
        assert_eq!(ordinary(None, 1_000, None), initial);
        assert_eq!(ordinary(None, 40, Some("launcher")), launcher);
        assert_eq!(Arc::strong_count(&snapshot), 1);
    }

    #[test]
    fn launcher_filters_both_providers_before_the_page_limit() {
        let mut snapshot = snapshot_from_entries(
            (0..40).map(|n| entry(&format!("claude-{n}"), "/work", n, true)).collect(), 0,
        );
        snapshot.grok = Some(serde_json::from_value(serde_json::json!([{
            "id": "grok-41", "cwd": "/work", "label": "Grok", "preview": "hello",
            "last_activity": Utc::now() - ChronoDuration::minutes(40), "source_path": "summary.json"
        }])).unwrap());
        for n in 0..40 {
            let mut row = entry(&format!("codex-{n}"), "/work", n + 41, true);
            row.kind = AgentKind::Codex;
            snapshot.sessions.push(row.into());
        }
        let snapshot = Arc::new(snapshot);
        let page = |kinds: &[String]| {
            page_for_request(snapshot.clone(), None, 40, Some("launcher"), Some(kinds), None,
                |_| panic!("launcher must not read deep history")).unwrap().0
        };

        let visible = page(&["grok".into(), "codex".into()]);
        assert_eq!(visible.as_array().unwrap().len(), 40);
        assert_eq!(visible[0]["id"], "grok-41");
        assert_eq!(visible[39]["id"], "codex-38");
        let codex = page(&["codex".into()]);
        assert_eq!(codex[0]["id"], "codex-0");
        assert_eq!(codex[39]["id"], "codex-39");
        assert!(page(&[]).as_array().unwrap().is_empty());
    }

    #[test]
    fn deep_page_caps_the_combined_result_and_keeps_the_database_warning() {
        let mut snapshot = snapshot_from_entries(
            (0..10_000).map(|n| entry(&format!("row-{n}"), "/work", n + 10, true)).collect(), 0,
        );
        snapshot.grok = Some(serde_json::from_value(serde_json::json!([{
            "id": "first", "cwd": "/work", "label": "Grok", "preview": "test",
            "last_activity": Utc::now(), "source_path": "summary.json"
        }])).unwrap());
        let snapshot = Arc::new(snapshot);
        let released = Arc::downgrade(&snapshot);
        let (page, notice) = page_for_request(snapshot, None, 20_000, Some("deep"), None, None,
            |rows| codex_state::CodexList {
                rows, excluded: Default::default(),
                notice: Some("1 週間より前の Codex の会話は出せませんでした".into()),
            }).unwrap();
        assert_eq!(page.as_array().unwrap().len(), 10_000);
        assert_eq!(page[0]["kind"], "grok");
        assert_eq!(page[1]["id"], "row-0");
        assert_eq!(page[9_999]["id"], "row-9998");
        assert_eq!(notice.as_deref(), Some("1 週間より前の Codex の会話は出せませんでした"));
        assert!(released.upgrade().is_none());
    }

    #[test]
    fn grok_joins_the_visible_cache_and_both_pages_before_the_limit() {
        use crsm_core::cache::{save_cache, CacheFile};
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let id = "11111111-2222-4333-8444-555555555555";
        let dir = root.join(".grok/sessions/project").join(id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("summary.json"), serde_json::json!({
            "info": { "id": id, "cwd": root },
            "num_messages": 1, "updated_at": Utc::now() - ChronoDuration::seconds(30),
            "generated_title": "Grok title"
        }).to_string()).unwrap();
        let transcript = dir.join("updates.jsonl");
        std::fs::write(&transcript, r#"{"sessionUpdate":"user_message_chunk","content":{"text":"findme"}}"#).unwrap();
        let mut index = CacheFile::empty();
        index.entries = (0..42).map(|n| entry(&format!("other-{n}"), "/project", n, true)).collect();
        save_cache(root, &index).unwrap();
        let mut snapshot = cache::load(root, read_cached_snapshot_at).unwrap();
        assert!(snapshot.source_changed);
        assert_eq!(crate::transcript_io::bytes_read(&transcript), 0);
        snapshot.grok = Some(grok::read(root));
        cache::write(root, cache::source_stamp(root), &snapshot).unwrap();
        let bytes = crate::transcript_io::bytes_read(&transcript);
        assert!(bytes > 0);
        let loaded = cache::load(root, |_| panic!("reread v7")).unwrap();
        assert!(!loaded.source_changed);
        for (limit, len) in [(40, 40), (1000, 43)] {
            let rows = session_page(&loaded, None, limit, None).unwrap();
            assert_eq!(rows.as_array().unwrap().len(), len);
            assert_eq!(rows[0]["id"], "other-0");
            assert_eq!(rows[1]["kind"], "grok");
            assert_eq!(rows[1]["id"], id);
            assert_eq!(rows[1]["label"], "Grok title");
            assert_eq!(rows[1]["account_id"], Value::Null);
            assert_eq!(rows[1]["compressed"], false);
            // As paths: Windows lists the folder with its own separators.
            assert_eq!(std::path::Path::new(rows[1]["transcript_path"].as_str().unwrap()), transcript);
            assert_eq!(rows[2]["id"], "other-1");
        }
        for query in [id, "findme", "Grok title"] {
            let rows = session_page(&loaded, Some(query), 1, None).unwrap();
            assert_eq!(rows[0]["id"], id);
        }
        assert_eq!(crate::transcript_io::bytes_read(&transcript), bytes);
        assert_eq!(crsm_core::cache::load_cache(root).unwrap().entries.len(), 42);
    }

    #[test]
    fn fresh_copies_use_the_filename_while_legacy_names_keep_the_embedded_id() {
        use crsm_core::sessions::list_all_sessions_in;
        let home = tempfile::tempdir().unwrap();
        let original = "22222222-0000-4000-8000-000000000001";
        let copy = "22222222-0000-4000-8000-000000000002";
        for prefix in [".claude", ".claude-codex/config"] {
            let dir = home.path().join(prefix).join("projects/work");
            std::fs::create_dir_all(&dir).unwrap();
            for name in ["legacy-name", copy] {
                let body = serde_json::json!({
                    "type": "user", "sessionId": original, "cwd": "/project",
                    "message": {"role": "user", "content": "sample conversation"}
                });
                std::fs::write(dir.join(format!("{name}.jsonl")), body.to_string()).unwrap();
            }
        }
        let rows = list_all_sessions_in(home.path(), &crsm_core::ListOptions { refresh: true, use_cache: false });
        let visible = session_list::from_crsm(rows);
        assert_eq!(visible.len(), 4);
        for kind in [AgentKind::Claude, AgentKind::ClaudeCodex] {
            for (id, name) in [(original, "legacy-name"), (copy, copy)] {
                let row = visible.iter().find(|row| row.entry.kind == kind && row.entry.id == id).unwrap();
                assert_eq!(row.entry.source_path.file_stem().unwrap(), name);
            }
        }
    }

    #[test]
    fn one_refresh_separates_eight_copies_in_an_existing_v7_cache() {
        use crsm_core::cache::{file_stamp, load_cache, save_cache, stamp_key, CacheFile};
        use crsm_core::sessions::list_all_sessions_in;
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let mut cache = CacheFile::empty();
        assert_eq!(cache.schema_version, 7);
        let mut expected = Vec::new();
        for n in 0..8 {
            let hybrid = n == 7;
            let dir = root.join(if hybrid { ".claude-codex/config" } else { ".claude" })
                .join("projects/test");
            std::fs::create_dir_all(&dir).unwrap();
            let original = format!("aa000000-0000-4000-8000-{n:012}");
            let copy = format!("bb000000-0000-4000-8000-{n:012}");
            for id in [&original, &copy] {
                let path = dir.join(format!("{id}.jsonl"));
                let mut row = entry(&original, "/project", 0, true);
                row.kind = if hybrid { AgentKind::ClaudeCodex } else { AgentKind::Claude };
                row.source = (if hybrid { "claude-codex-jsonl" } else { "claude-live" }).into();
                row.source_path = path.clone();
                row.transcript_path = Some(path.clone());
                row.preview = "cached opening prompt".into();
                expected.push((id.clone(), path.clone()));
                if hybrid && id == &original {
                    // Dedupe dropped the older sibling entirely.
                    std::fs::write(&path, serde_json::json!({
                        "type": "user", "sessionId": original, "cwd": "/project",
                        "message": { "role": "user", "content": "previously hidden conversation" }
                    }).to_string()).unwrap();
                    continue;
                }
                // A rescan cannot recover these rows. The matching stamps must be used.
                std::fs::write(&path, b"{}\n").unwrap();
                cache.file_stamps.insert(stamp_key(&path), file_stamp(&path).unwrap());
                if !hybrid && id == &copy {
                    cache.claude_hidden_live_entries.push(row);
                } else {
                    cache.entries.push(row);
                }
            }
        }
        save_cache(root, &cache).unwrap();
        let imported = read_cached_snapshot_at(root).unwrap();
        assert!(imported.sessions.iter().all(|row|
            row.entry.source_path.file_stem().unwrap() == row.entry.id.as_str()));
        let rows = list_all_sessions_in(root, &crsm_core::ListOptions { refresh: true, use_cache: true });
        let snapshot = snapshot_from_entries(rows, 0);
        assert_eq!(snapshot.sessions.len(), 16);
        for (id, path) in expected {
            let exact = select_rows(&snapshot.sessions, Some(&id), 1);
            assert_eq!(exact[0].entry.id, id);
            assert_eq!(exact[0].entry.transcript_path.as_ref(), Some(&path));
        }
        let saved = load_cache(root).unwrap();
        assert_eq!(saved.schema_version, 7);
        assert_eq!(saved.entries.len(), 16);
    }

    #[test]
    fn upgrade_reuses_v7_and_keeps_full_previews_across_restarts_and_repairs() {
        use crsm_core::cache::{cache_path, save_cache, CacheFile, CACHE_SCHEMA_VERSION};
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let mut cache = CacheFile::empty();
        assert_eq!(CACHE_SCHEMA_VERSION, 7);
        let mut visible = entry("visible", "/project", 0, true);
        let path = root.join("visible.jsonl");
        std::fs::write(&path, b"the transcript must not be scanned").unwrap();
        visible.transcript_path = Some(path.clone());
        visible.preview = format!("{}middleword {}", "text ".repeat(200), "after ".repeat(50));
        cache.entries = vec![entry("headless", "/project", 2, false), visible.clone()];
        save_cache(root, &cache).unwrap();
        let original = std::fs::read(cache_path(root)).unwrap();
        for step in ["upgrade", "restart", "repair"] {
            if step == "repair" {
                std::fs::write(cache::path(root), b"{truncated").unwrap();
            }
            let snapshot = cache::load(root, read_cached_snapshot_at).unwrap();
            assert_eq!(snapshot.sessions.len(), 1);
            let selected = select_rows(&snapshot.sessions, Some("middleword"), 10);
            assert_eq!(selected.len(), 1, "{step}");
            assert_eq!(selected[0].entry.preview, visible.preview);
            assert_eq!(snapshot.generated_at_ms, cache.generated_at.timestamp_millis());
            assert_eq!(crate::transcript_io::bytes_read(&path), 0);
            assert_eq!(std::fs::read(cache_path(root)).unwrap(), original);
            let saved = std::fs::read_to_string(cache::path(root)).unwrap();
            assert!(!saved.contains("headless"));
            assert!(saved.contains("middleword"));
        }
    }

    #[test]
    fn a_warm_page_does_not_read_a_bootstrap_transcript_again() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let prompt = launched(root, AgentKind::Claude, "later", &["check this again"]);
        let path = prompt.transcript_path.clone().unwrap();
        let snapshot = snapshot_from_entries(vec![prompt], 1);
        let read = crate::transcript_io::bytes_read(&path);
        assert!(read > 0);
        cache::write(root, None, &snapshot).unwrap();
        drop(snapshot);
        TYPED_VERDICTS.lock().unwrap().remove(&path);
        let loaded = cache::load(root, |_| panic!("unexpected import")).unwrap();
        let page = select_rows(&loaded.sessions, None, 40);
        assert_eq!(page[0].entry.id, "later");
        assert_eq!(crate::transcript_io::bytes_read(&path), read);
    }

    #[test]
    fn concurrent_tabs_share_disk_reads_without_pinning_the_list_in_memory() {
        let coordinator: &'static RefreshCoordinator = Box::leak(Box::new(RefreshCoordinator::default()));
        let (_, _, batch) = coordinator.begin_read();
        let list = Arc::new(SessionSnapshot::new(vec![], Utc::now().timestamp_millis()));
        let weak = Arc::downgrade(&list);
        batch.set(Ok(Some(list))).unwrap();
        for _ in 0..45 {
            let page = load_sessions_with(false, false, coordinator,
                || panic!("reread the same cache"), |_| panic!("unexpected scan"),
            ).unwrap();
            assert!(Arc::ptr_eq(&page, &weak.upgrade().unwrap()));
        }
        drop(batch);
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn a_cached_empty_reply_cannot_miss_a_refresh_that_finished_during_serialization() {
        let coordinator = RefreshCoordinator::default();
        let before = coordinator.status().0;
        let (flight, _) = coordinator.claim(None).unwrap();
        assert!(coordinator.refreshing_since(Some(before)));
        coordinator.run(&flight, || Ok(Arc::new(snapshot_from_entries(
            vec![entry("new", "/work", 1, true)], 1,
        )))).unwrap();
        assert!(coordinator.refreshing_since(Some(before)));
        assert!(!coordinator.refreshing_since(None));
        assert!(!coordinator.refreshing_since(Some(coordinator.status().0)));
    }

    #[test]
    fn completing_a_scan_invalidates_a_concurrent_disk_read() {
        let coordinator = RefreshCoordinator::default();
        let (_, _, before) = coordinator.begin_read();
        let (flight, _) = coordinator.claim(None).unwrap();
        let (_, active, during) = coordinator.begin_read();
        assert!(Arc::ptr_eq(&active.unwrap(), &flight));
        assert!(Arc::ptr_eq(&before, &during));
        coordinator.run(&flight, || Ok(Arc::new(SessionSnapshot::new(vec![], 1)))).unwrap();
        let (_, _, after) = coordinator.begin_read();
        assert!(!Arc::ptr_eq(&before, &after));
    }

    #[test]
    fn another_window_gets_a_page_while_the_first_window_is_scanning() {
        use std::sync::mpsc;
        use std::time::Duration;
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let snapshot = snapshot_from_entries(
            (0..5900).map(|i| entry(&format!("row-{i}"), "/work", i, true)).collect(), 0,
        );
        cache::write(root, None, &snapshot).unwrap();
        drop(snapshot);
        let coordinator: &'static RefreshCoordinator = Box::leak(Box::new(RefreshCoordinator::default()));
        let (flight, leader) = coordinator.claim(None).unwrap();
        assert!(leader);
        let (started_tx, started_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            let first = scope.spawn(move || coordinator.run(&flight, || {
                started_tx.send(()).unwrap();
                release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                Ok(Arc::new(SessionSnapshot::new(vec![], 10)))
            }));
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            let start = std::time::Instant::now();
            let previous = load_sessions_with(false, false, coordinator,
                || Ok(cache::load(root, |_| panic!("must not read the full index")).map(Arc::new)),
                |_| panic!("second scanner"),
            ).unwrap();
            for limit in [40, 1000] {
                let page = select_rows(&previous.sessions, None, limit);
                let reply = serialize_session_rows(&page, Some(root)).unwrap();
                assert_eq!(reply.as_array().unwrap().len(), limit);
                assert_eq!(reply[0]["id"], "row-0");
            }
            let elapsed = start.elapsed();
            release_tx.send(()).unwrap();
            first.join().unwrap().unwrap();
            assert!(elapsed < Duration::from_secs(1), "cached pages took {elapsed:?}");
        });
    }

    #[test]
    fn a_fresh_cache_is_not_rescanned() {
        assert!(cache_is_fresh(1000, 1000));
        assert!(cache_is_fresh(1000, 999));
        assert!(cache_is_fresh(1000, 1000 + CACHE_FRESH_TTL_MS - 1));
        assert!(!cache_is_fresh(1000, 1000 + CACHE_FRESH_TTL_MS));
    }

    #[test]
    fn missing_invalid_fresh_and_stale_cache_reads_never_scan_providers() {
        use crsm_core::cache::{cache_path, save_cache, CacheFile};
        let home = tempfile::tempdir().unwrap();
        assert!(read_cached_snapshot_at(home.path()).is_none());
        assert!(!cache_path(home.path()).exists(), "a read must not generate a cache");
        let mut cache = CacheFile::empty();
        cache.entries = vec![entry("restored", "C:/work", 1, true)];
        save_cache(home.path(), &cache).unwrap();
        let fresh = read_cached_snapshot_at(home.path()).unwrap();
        assert!(cache_is_fresh(fresh.generated_at_ms, Utc::now().timestamp_millis()));
        cache.generated_at = Utc::now() - ChronoDuration::seconds(120);
        save_cache(home.path(), &cache).unwrap();
        let stale = read_cached_snapshot_at(home.path()).unwrap();
        assert!(!cache_is_fresh(stale.generated_at_ms, Utc::now().timestamp_millis()));
        assert_eq!(stale.generated_at_ms, cache.generated_at.timestamp_millis(), "use embedded age, not fresh file mtime");
        cache.entries.clear();
        cache.generated_at = Utc::now();
        save_cache(home.path(), &cache).unwrap();
        assert!(read_cached_snapshot_at(home.path()).unwrap().sessions.is_empty(), "a refreshed deletion is not hidden by memory caching");
        cache.entries = vec![entry("restored", "C:/work", 1, true)];
        save_cache(home.path(), &cache).unwrap();
        assert_eq!(ids(&read_cached_snapshot_at(home.path()).unwrap().sessions), ["restored"]);
        std::fs::write(cache_path(home.path()), b"invalid cache").unwrap();
        assert!(read_cached_snapshot_at(home.path()).is_none());
    }

    #[test]
    fn missing_cache_scans_once_fresh_cache_does_not_and_failure_can_retry() {
        let coordinator = Box::leak(Box::new(RefreshCoordinator::default()));
        let fresh = load_sessions_with(false, false, coordinator, || Ok(None), |_| {
            Ok(Arc::new(SessionSnapshot::new(vec![], Utc::now().timestamp_millis())))
        }).unwrap();
        assert_eq!(coordinator.status(), (1, false));
        let cached = load_sessions_with(false, true, coordinator, || Ok(Some(fresh.clone())), |_| {
            panic!("automatic update of a fresh snapshot must not scan")
        }).unwrap();
        assert!(Arc::ptr_eq(&fresh, &cached));
        assert_eq!(coordinator.status(), (1, false));
        assert!(load_sessions_with(true, false, coordinator, || panic!("explicit refresh must not read cached data"), |_| {
            Err("failed provider".to_string())
        }).is_err());
        assert_eq!(coordinator.status(), (2, false));
        assert!(load_sessions_with(true, false, coordinator, || panic!("explicit refresh must not read cached data"), |_| {
            Ok(Arc::new(SessionSnapshot::new(vec![], Utc::now().timestamp_millis())))
        }).is_ok());
        assert_eq!(coordinator.status(), (3, false));
    }

    #[test]
    fn stale_cache_returns_immediately_and_an_automatic_update_joins_the_scan() {
        let coordinator = Box::leak(Box::new(RefreshCoordinator::default()));
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (finish_tx, finish_rx) = std::sync::mpsc::channel();
        let finish_rx = Mutex::new(finish_rx);
        let stale = Arc::new(SessionSnapshot::new(vec![], 0));
        let returned = load_sessions_with(false, false, coordinator, || Ok(Some(stale.clone())), move |_| {
            started_tx.send(()).unwrap();
            finish_rx.lock().unwrap().recv().unwrap();
            Ok(Arc::new(SessionSnapshot::new(vec![entry("new", "C:/new", 0, true).into()], Utc::now().timestamp_millis())))
        }).unwrap();
        assert!(Arc::ptr_eq(&stale, &returned));
        started_rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap();
        let (joined, leader) = coordinator.claim(None).unwrap();
        assert!(!leader);
        finish_tx.send(()).unwrap();
        let refreshed = joined.wait().unwrap();
        assert_eq!(ids(&refreshed.sessions), ["new"]);
        assert_eq!(coordinator.status(), (1, false));
    }

    #[test]
    fn background_explicit_and_concurrent_queries_share_one_result() {
        let coordinator = RefreshCoordinator::default();
        let (flight, leader) = coordinator.claim(Some(0)).unwrap();
        assert!(leader);
        std::thread::scope(|scope| {
            let waiters: Vec<_> = (0..20).map(|_| {
                let (joined, leader) = coordinator.claim(None).unwrap();
                assert!(!leader);
                assert!(Arc::ptr_eq(&flight, &joined));
                scope.spawn(move || joined.wait().unwrap())
            }).collect();
            let expected = coordinator.run(&flight, || Ok(Arc::new(snapshot_from_entries(
                vec![entry("alpha", "C:/alpha", 1, true), entry("bravo", "C:/bravo", 2, true)],
                1234,
            )))).unwrap();
            for waiter in waiters {
                let received = waiter.join().unwrap();
                assert!(Arc::ptr_eq(&expected, &received));
                let selected = select_rows(&received.sessions, Some("bravo"), 1);
                assert_eq!(selected.len(), 1);
                assert_eq!(selected[0].entry.id, "bravo");
            }
        });
        assert_eq!(coordinator.status(), (1, false));
        assert!(coordinator.claim(Some(0)).is_none(), "stale cache reader must reread after completion");
        assert!(coordinator.claim(None).unwrap().1, "a later explicit click still refreshes");
    }

    #[test]
    fn failed_or_panicked_refresh_wakes_waiters_and_allows_retry() {
        for panic in [false, true] {
            let coordinator = RefreshCoordinator::default();
            let (flight, _) = coordinator.claim(None).unwrap();
            let (joined, leader) = coordinator.claim(None).unwrap();
            assert!(!leader);
            assert!(coordinator.run(&flight, || {
                if panic { panic!("synthetic provider failure"); }
                Err("synthetic scan error".to_string())
            }).is_err());
            assert!(joined.wait().is_err());
            assert_eq!(coordinator.status(), (1, false));
            assert!(coordinator.claim(None).unwrap().1);
        }
    }

    #[test]
    fn note_only_clis_receive_handoffs_but_cannot_send_them() {
        for name in ["grok", "agy"] {
            assert_eq!(parse_handoff_target(name), Ok((AgentKind::Claude, Some(name))));
            assert_eq!(
                parse_handoff_source(name),
                Err(format!("{name} の会話は読み取れないため、引き継ぎ元にできません"))
            );
        }
        assert_eq!(parse_handoff_target("codex"), Ok((AgentKind::Codex, None)));
        assert_eq!(parse_handoff_source("claude"), Ok(AgentKind::Claude));
        assert!(parse_handoff_target("shell").is_err());
    }

    /// What crsm-core does: the same name for every note of one second.
    fn write_core_note(dir: &Path, session: &str) -> Result<HandoffResult, String> {
        let path = dir.join("20261223T000000Z-codex-to-claude.md");
        std::fs::write(&path, format!("# {session}\n\n- Target agent: claude\n- Original cwd: x\n"))
            .map_err(|error| error.to_string())?;
        Ok(HandoffResult {
            bootstrap_prompt: format!("Read \"{}\".", path.to_string_lossy()),
            path,
            from_kind: AgentKind::Codex,
            target_kind: AgentKind::Claude,
            from_session_id: session.to_string(),
            cwd: "x".to_string(),
        })
    }

    #[test]
    fn handoffs_of_one_second_keep_their_own_notes() {
        let dir = tempfile::tempdir().expect("temp dir");
        let targets = [None, Some("grok"), Some("agy"), None, Some("grok"), Some("agy")];
        let results: Vec<_> = std::thread::scope(|scope| {
            let writers: Vec<_> = targets
                .iter()
                .enumerate()
                .map(|(index, relabel)| {
                    let dir = dir.path();
                    scope.spawn(move || {
                        create_own_handoff_note(*relabel, || {
                            let result = write_core_note(dir, &format!("session-{index}"));
                            std::thread::sleep(std::time::Duration::from_millis(5));
                            result
                        })
                        .expect("handoff note")
                    })
                })
                .collect();
            writers.into_iter().map(|writer| writer.join().unwrap()).collect()
        });

        for (index, (relabel, result)) in targets.iter().zip(&results).enumerate() {
            let name = relabel.unwrap_or("claude");
            let file = result.path.file_name().unwrap().to_string_lossy().into_owned();
            assert!(file.starts_with(&format!("20261223T000000Z-codex-to-{name}-")), "{file}");
            assert!(result.bootstrap_prompt.contains(&file), "{}", result.bootstrap_prompt);
            let note = std::fs::read_to_string(&result.path).expect("read note");
            assert!(note.starts_with(&format!("# session-{index}\n")), "{note}");
            assert!(note.contains(&format!("- Target agent: {name}\n- Original cwd: x")), "{note}");
        }
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), targets.len());
    }

    const BOOTSTRAP: &str =
        "Read 'C:/Users/a b/.mycmux/agent-prompts/task.md' and follow the instructions in it.";

    /// A conversation as crsm-core reports it: the launch prompt counted as typed.
    fn launched(dir: &Path, kind: AgentKind, id: &str, later: &[&str]) -> SessionEntry {
        let codex = kind == AgentKind::Codex;
        let record = |role: &str, text: &str| {
            if codex {
                serde_json::json!({"type": "response_item", "payload": {"type": "message",
                    "role": role, "content": [{"type": "input_text", "text": text}]}})
            } else {
                serde_json::json!({"type": role, "message": {"role": role, "content": text}})
            }
        };
        let mut records = vec![
            record("user", "<environment_context>cwd</environment_context>"),
            record("user", BOOTSTRAP),
        ];
        records.extend((0..200).map(|_| record("assistant", "working")));
        records.extend(later.iter().map(|text| record("user", text)));
        let path = dir.join(format!("{id}.jsonl"));
        let body: Vec<String> = records.iter().map(Value::to_string).collect();
        std::fs::write(&path, body.join("\n")).expect("write transcript");
        let mut session = entry(id, "C:/work", 1, true);
        session.kind = kind;
        session.transcript_path = Some(path);
        session.preview = if codex {
            format!("{BOOTSTRAP}\nworking on it")
        } else {
            format!("user: {BOOTSTRAP}\nassistant: working on it")
        };
        session.label = trim_preview(session.preview.lines().next().unwrap(), 100);
        session
    }

    #[test]
    fn a_slow_transcript_does_not_block_another_prompt_verdict() {
        use std::sync::mpsc;
        use std::time::Duration;

        let dir = tempfile::tempdir().unwrap();
        let slow = launched(dir.path(), AgentKind::Claude, "slow", &["please continue this task"]);
        let mut other = launched(dir.path(), AgentKind::Claude, "other", &[]);
        let (reading_tx, reading_rx) = mpsc::channel();
        let (resume_tx, resume_rx) = mpsc::channel();
        let (verdict_tx, verdict_rx) = mpsc::channel();
        std::thread::scope(|scope| {
            let first = scope.spawn(move || {
                has_typed_prompt(slow.transcript_path.as_deref().unwrap(), |record| {
                    if record["message"]["content"] == BOOTSTRAP {
                        reading_tx.send(()).unwrap();
                        resume_rx.recv_timeout(Duration::from_secs(10)).unwrap();
                    }
                    typed_chars(record)
                })
            });
            reading_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            scope.spawn(move || {
                discount_task_bootstrap(&mut other);
                verdict_tx.send(other.has_user_messages).unwrap();
            });
            // Release the reader even if a regression blocked the second verdict.
            let verdict = verdict_rx.recv_timeout(Duration::from_secs(5));
            resume_tx.send(()).unwrap();
            assert_eq!(first.join().unwrap(), Some(true));
            assert_eq!(verdict, Ok(false));
        });
    }

    #[test]
    fn a_launch_prompt_alone_does_not_list_a_conversation() {
        let dir = tempfile::tempdir().expect("temp dir");
        let sessions = vec![
            launched(dir.path(), AgentKind::Claude, "claude-untouched", &[]),
            launched(dir.path(), AgentKind::ClaudeCodex, "bridge-untouched", &[]),
            launched(dir.path(), AgentKind::Codex, "codex-untouched", &[]),
            launched(dir.path(), AgentKind::Claude, "claude-typed", &["please also check the tests"]),
            launched(dir.path(), AgentKind::Codex, "codex-typed", &["please also check the tests"]),
            entry("ordinary", "C:/work", 1, true),
        ];

        let selected = select_sessions(sessions, None, 10);

        assert_eq!(ids(&selected), ["claude-typed", "codex-typed", "ordinary"]);
        assert_eq!(selected[1].entry.label, "working on it");
        assert_eq!(selected[1].entry.preview, "working on it");
    }

    #[test]
    fn a_prompt_typed_after_the_list_was_read_brings_the_conversation_back() {
        let dir = tempfile::tempdir().expect("temp dir");
        let before = launched(dir.path(), AgentKind::Claude, "later", &[]);
        assert!(select_sessions(vec![before], None, 10).is_empty());
        let after = launched(dir.path(), AgentKind::Claude, "later", &["one more thing please"]);
        assert_eq!(ids(&select_sessions(vec![after], None, 10)), ["later"]);
    }

    #[test]
    fn agent_kinds_use_the_cli_spelling() {
        assert_eq!(parse_agent_kind("claude"), Ok(AgentKind::Claude));
        assert_eq!(parse_agent_kind("codex"), Ok(AgentKind::Codex));
        assert_eq!(parse_agent_kind(" claude-codex "), Ok(AgentKind::ClaudeCodex));
        assert_eq!(
            parse_agent_kind("grok"),
            Err("unknown agent kind: grok".to_string())
        );
    }
}
