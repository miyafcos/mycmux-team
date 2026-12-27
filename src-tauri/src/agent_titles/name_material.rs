//! Material for the AI tab names: what the user or a parent agent asked for.
//! Wrappers are taken off first, secrets are masked next and only then is the
//! text cut to length. Reply text and other files are never sent, except the
//! head of the one task file the first request asks the agent to read.
use super::{markdown_paths, valid_session, ADAPTERS};
use crate::livebrief::{record_lookup, AgentAdapter, ByteRange, SemanticEventKind, UserMessageKind};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, VecDeque},
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, PoisonError},
    time::{Duration, Instant},
};

const FIRST_CHARS: usize = 400;
const RECENT_CHARS: usize = 200;
const RECENT_COUNT: usize = 3;
const SPEC_CHARS: usize = 300;
const SHORT_CHARS: usize = 200;
/// A first request shorter than this once the wrappers are gone says nothing.
const MEANINGFUL_CHARS: usize = 5;
/// Far beyond every cut above, so masking still sees each secret whole.
const MASK_INPUT_CHARS: usize = 100_000;
const HEAD_BYTES: u64 = 4 * 1024 * 1024;
const TAIL_BYTES: [u64; 3] = [2 * 1024 * 1024, 8 * 1024 * 1024, 32 * 1024 * 1024];
const LINE_BYTES: usize = 16 * 1024 * 1024;
/// How far before a resumed Codex read the other row of one message is looked for.
const PAIR_BYTES: u64 = 64 * 1024;
const SPEC_BYTES: u64 = 4096;
const SPEC_WAIT: Duration = Duration::from_secs(3);
const MAX_SPEC_READS: usize = 8;
const MAX_REQUESTS: usize = 64;
const PASSED_TERMINALS: usize = 64;

/// Texts sent through mycmux to a terminal whose CLI keeps no record mycmux can
/// read. Memory only: the conversation's text is never saved.
#[derive(Default)]
struct Passed {
    run: String,
    conversation: Option<String>,
    account: Option<String>,
    text_at: u64,
    total: u64,
    first: String,
    latest: VecDeque<String>,
}

static PASSED: Mutex<BTreeMap<String, Passed>> = Mutex::new(BTreeMap::new());
type RecordKey = (String, Option<String>, String);
/// The counts are polled every few seconds and Codex records require a folder walk.
static LOCATED: Mutex<BTreeMap<RecordKey, PathBuf>> = Mutex::new(BTreeMap::new());

fn note_passed(session_id: String, text: &str, conversation: Option<String>, account: Option<String>, launch: bool) {
    if session_id.is_empty() {
        return;
    }
    let mut all = PASSED.lock().unwrap_or_else(PoisonError::into_inner);
    // A terminal can be reused before the next poll.
    if launch || all.get(&session_id).is_some_and(|previous| {
        (conversation.is_some() && previous.conversation.is_some() && previous.conversation != conversation)
            || (account.is_some() && previous.account.is_some() && previous.account != account)
    }) {
        all.remove(&session_id);
    }
    if text.trim().is_empty() {
        return;
    }
    let text: String = text.chars().take(MASK_INPUT_CHARS).collect();
    if all.len() >= PASSED_TERMINALS && !all.contains_key(&session_id) {
        all.pop_first();
    }
    let entry = all.entry(session_id).or_insert_with(|| Passed {
        run: uuid::Uuid::new_v4().to_string(),
        ..Passed::default()
    });
    if conversation.is_some() {
        entry.conversation = conversation;
    }
    if account.is_some() {
        entry.account = account;
    }
    entry.text_at = crate::livebrief::unix_ms().max(0) as u64;
    entry.total += 1;
    if entry.total == 1 {
        entry.first = text;
    } else {
        entry.latest.push_back(text);
        if entry.latest.len() > RECENT_COUNT + 1 {
            entry.latest.pop_front();
        }
    }
}

#[tauri::command]
pub async fn tab_name_note_passed(
    session_id: String,
    text: String,
    agent_session_id: Option<String>,
    account_id: Option<String>,
    launch: Option<bool>,
) {
    note_passed(session_id, &text, agent_session_id, account_id, launch.unwrap_or_default());
}

fn add_passed(request: &mut NameRequest) {
    let mut all = PASSED.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(noted) = all.get_mut(&request.session_id) else { return };
    if request.agent_kind != "agy"
        || (noted.conversation.is_some() && noted.conversation != request.agent_session_id)
        || (noted.account.is_some() && noted.account != request.account_id)
    {
        all.remove(&request.session_id);
        return;
    }
    noted.conversation.clone_from(&request.agent_session_id);
    noted.account.clone_from(&request.account_id);
    // Keep the lifetime count but never compare offsets across launches.
    if request.passed_run != noted.run {
        request.counted_to = 0;
        request.passed_run.clone_from(&noted.run);
    }
    request.text_at = noted.text_at;
    request.passed.push(noted.first.clone());
    request.passed.extend(noted.latest.iter().cloned());
    request.passed_more = noted.total - 1 - noted.latest.len() as u64;
}

#[derive(Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct NameRequest {
    /// Conversation number, or the tab number while there is none.
    pub id: String,
    pub tab_id: String,
    /// The terminal, under which texts without a record are noted.
    pub session_id: String,
    pub agent_kind: String,
    pub agent_session_id: Option<String>,
    pub account_id: Option<String>,
    pub cwd: String,
    pub now: String,
    pub project: String,
    pub redo: String,
    pub passed_run: String,
    pub text_at: u64,
    pub label: String,
    pub command_label: String,
    pub title: String,
    /// Texts that went through mycmux, oldest first, for a CLI without a record.
    pub passed: Vec<String>,
    /// How many more went through than are in `passed`.
    #[serde(skip)]
    pub passed_more: u64,
    /// Messages counted so far, and where in the record that count ends.
    pub count: u64,
    pub counted_to: u64,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NameRow {
    pub id: String,
    pub first: String,
    pub recent: Vec<String>,
    pub spec: String,
    pub spec_timed_out: bool,
    #[serde(skip)]
    spec_path: Option<String>,
    pub title: String,
    pub label: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    pub command_label: String,
    pub folder: String,
    pub now: String,
    pub project: String,
    pub redo: String,
    pub passed_run: String,
    /// Last user or parent request, not the last reply.
    pub text_at: u64,
    pub count: u64,
    pub counted_to: u64,
    /// When the record was last written, to name the newest used first.
    pub used_at: u64,
    /// Something could not be masked, so nothing of this conversation is sent.
    pub withheld: bool,
}

#[derive(Debug, Default, Serialize)]
pub struct NameMaterials {
    pub rows: Vec<NameRow>,
    pub projects: Vec<String>,
    pub others: Vec<String>,
}

struct Typed {
    id: String,
    at: u64,
    ack: bool,
    text: String,
}

/// Lines of other kinds cannot be a message, so they are not parsed. Codex needs
/// its turn starts to pair the two rows it writes for one message, and Grok
/// needs every row to tell where one message ends.
fn may_matter(kind: &str, line: &str) -> bool {
    match kind {
        "grok" => true,
        "codex" => ["\"user", "turn_context", "task_started"].iter().any(|mark| line.contains(mark)),
        _ => line.contains("\"user\"") || line.contains("\"queued_command\""),
    }
}

/// Hands every message in the complete lines of `start..start + length` to
/// `each`, until it returns false. Returns where the last complete line ends.
fn read_typed(path: &Path, kind: &str, start: u64, length: u64, mut each: impl FnMut(Typed) -> bool) -> Option<u64> {
    let mut adapter = AgentAdapter::new(kind).ok()?;
    let mut file = crate::transcript_io::TranscriptFile::open("tab_names", path).ok()?;
    // Codex pairs the two rows of one message only inside a turn. A read that
    // starts mid-record stands in for the turn it cannot see and goes over the
    // rows just before the start, without handing them over.
    let mut from = start;
    if kind == "codex" && start > 0 {
        let turn = r#"{"type":"turn_context","payload":{"turn_id":"resumed"}}"#;
        adapter.decode_record(turn, ByteRange { start: 0, end: 0 }, 0).ok()?;
        from = start.saturating_sub(PAIR_BYTES);
    }
    // A start inside a line drops that line; a start on a boundary drops nothing.
    file.seek(SeekFrom::Start(from.saturating_sub(1))).ok()?;
    let mut reader = BufReader::new(file.take(length.saturating_add(start - from + u64::from(from > 0))));
    let mut line = Vec::new();
    let mut offset = from;
    if from > 0 {
        reader.read_until(b'\n', &mut line).ok()?;
        offset = from - 1 + line.len() as u64;
    }
    // Grok writes one message in several chunks, so a message is handed over
    // only when the next one begins.
    let mut held: Option<Typed> = None;
    let mut revision = 0;
    loop {
        line.clear();
        if reader.read_until(b'\n', &mut line).ok()? == 0 || !line.ends_with(b"\n") {
            break;
        }
        let range = ByteRange { start: offset, end: offset + line.len() as u64 };
        offset = range.end;
        revision += 1;
        if line.len() > LINE_BYTES {
            continue;
        }
        let Ok(raw) = std::str::from_utf8(&line) else { continue };
        if !may_matter(kind, raw) {
            continue;
        }
        let Ok(events) = adapter.decode_record(raw.trim_end(), range, revision) else { continue };
        if range.start < start {
            continue;
        }
        for event in events {
            let SemanticEventKind::UserMessage { kind: said, text, .. } = event.kind else { continue };
            if adapter.grok_continues() {
                if let Some(message) = held.as_mut() {
                    message.text.push_str(&text);
                    continue;
                }
            }
            // The adapter supplies its own clock if there is no timestamp in the record.
            let at = if raw.contains("\"timestamp\"") || raw.contains("\"agentTimestampMs\"") {
                event.occurred_at.max(0) as u64
            } else {
                0
            };
            let next = Typed { id: event.event_id, at, ack: said == UserMessageKind::Ack, text };
            if let Some(done) = held.replace(next) {
                if !each(done) {
                    return Some(offset);
                }
            }
        }
    }
    if let Some(done) = held {
        each(done);
    }
    Some(offset)
}

/// Removes paste wrappers (keeping what was pasted), image marks and the
/// launchers' own sentences.
fn strip_wrappers(text: &str) -> String {
    let mut out = text.to_string();
    for (lead, tail) in [
        // Whatever quotes the path: older launchers wrote double quotes, which a shell may drop.
        ("Handoff from previous session. Read ", " and continue from where it left off."),
        ("Read '", "' and follow the instructions in it."),
    ] {
        let Some(at) = out.find(lead) else { continue };
        if let Some(end) = out[at + lead.len()..].find(tail) {
            out.replace_range(at..at + lead.len() + end + tail.len(), " ");
        }
    }
    out = out.replace("Handoff from previous session.", " ");
    for (open, close) in [("<pasted_content", '>'), ("</pasted_content", '>'), ("[Image #", ']')] {
        while let Some(at) = out.find(open) {
            let end = out[at..].find(close).map_or(at + open.len(), |end| at + end + 1);
            out.replace_range(at..end, " ");
        }
    }
    out.trim().to_string()
}

/// The first task file a first request names, however it is worded, if it may be opened.
fn spec_path(first: &str) -> Option<&str> {
    let path = *markdown_paths(first).first()?;
    // A match that starts inside a word is the tail of `docs/a.md`, a URL or `\\?\C:\a.md`.
    // The absolute-path scanner skips bare filenames and some relative or network paths.
    let end = first.as_bytes().windows(3).position(|part| part.eq_ignore_ascii_case(b".md"))? + 3;
    let before = first[..end].strip_suffix(path)?.chars().next_back();
    let lower = path.to_ascii_lowercase();
    let refused = before.is_some_and(|c| c.is_ascii_alphanumeric() || "._-~\\".contains(c))
        || lower.starts_with("//")
        || [".env", "credentials", "token"].iter().any(|part| lower.contains(part));
    (!refused).then_some(path)
}

fn read_head(path: &Path) -> Option<String> {
    if !std::fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path).ok()?.take(SPEC_BYTES).read_to_end(&mut bytes).ok()?;
    Some(String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').trim().to_string())
}

/// Keep the rest of each request even if its file misses the shared deadline.
async fn fill_specs(rows: &mut [NameRow], deadline: Instant, read: fn(&Path) -> Option<String>) {
    static LIMIT: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
    let paths: Vec<_> = rows.iter_mut().enumerate()
        .filter_map(|(i, row)| {
            let path = row.spec_path.take()?;
            row.spec_timed_out = true;
            Some((i, path))
        })
        .collect();
    if paths.is_empty() {
        return;
    }
    let limit = LIMIT.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(MAX_SPEC_READS)));
    let heads = super::material_batch::read_batch(paths, limit.clone(), deadline, move |(i, path), until| {
        if Instant::now() >= until {
            return None;
        }
        let text = read(Path::new(&path)).unwrap_or_default();
        let spec = masked(&text, SPEC_CHARS);
        (Instant::now() <= until).then_some((i, spec))
    }).await;
    for (i, spec) in heads.into_iter().flatten() {
        rows[i].spec_timed_out = false;
        match spec {
            Some(text) => rows[i].spec = text,
            None => rows[i].withhold(),
        }
    }
}

#[derive(Default)]
struct Texts {
    first: String,
    recent: Vec<String>,
    spec_path: Option<String>,
}

/// The first request worth naming from, and the file the very first one names.
struct Head {
    first: Option<(String, String)>,
    spec: Option<String>,
    seen: usize,
}

impl Head {
    /// Returns whether a later message is still needed.
    fn take(&mut self, message: &Typed) -> bool {
        if self.seen == 0 {
            self.spec = spec_path(&message.text).map(str::to_string);
        }
        self.seen += 1;
        let text = strip_wrappers(&message.text);
        if text.chars().count() >= MEANINGFUL_CHARS {
            self.first = Some((message.id.clone(), text));
        }
        self.first.is_none()
    }

    fn texts(self, latest: VecDeque<Typed>) -> Texts {
        let (first_id, first) = self.first.unwrap_or_default();
        let mut recent: Vec<String> = latest
            .into_iter()
            .filter(|message| message.id != first_id)
            .map(|message| strip_wrappers(&message.text))
            .filter(|text| !text.is_empty())
            .collect();
        recent.drain(..recent.len().saturating_sub(RECENT_COUNT));
        Texts { first, recent, spec_path: self.spec }
    }
}

fn keep_latest(latest: &mut VecDeque<Typed>, message: Typed) {
    // An "ok" or "go on" says nothing about the work.
    if message.ack {
        return;
    }
    // One more than sent, because one of them may be the first request.
    if latest.len() > RECENT_COUNT {
        latest.pop_front();
    }
    latest.push_back(message);
}

fn record_texts(path: &Path, kind: &str) -> Texts {
    let mut head = Head { first: None, spec: None, seen: 0 };
    read_typed(path, kind, 0, HEAD_BYTES, |message| head.take(&message));
    let length = std::fs::metadata(path).map(|meta| meta.len()).unwrap_or(0);
    let mut latest = VecDeque::new();
    // An agent working on its own can push the last requests far up the record.
    for window in TAIL_BYTES {
        latest.clear();
        let start = length.saturating_sub(window);
        read_typed(path, kind, start, u64::MAX, |message| {
            keep_latest(&mut latest, message);
            true
        });
        if start == 0 || latest.len() > RECENT_COUNT {
            break;
        }
    }
    head.texts(latest)
}

/// The same choice over texts that went through mycmux.
fn passed_texts(passed: &[String]) -> Texts {
    let mut head = Head { first: None, spec: None, seen: 0 };
    let mut latest = VecDeque::new();
    for (index, text) in passed.iter().enumerate() {
        let message = Typed { id: index.to_string(), at: 0, ack: false, text: text.clone() };
        if head.first.is_none() {
            head.take(&message);
        }
        keep_latest(&mut latest, message);
    }
    head.texts(latest)
}

fn masked(text: &str, limit: usize) -> Option<String> {
    let input: String = text.chars().take(MASK_INPUT_CHARS).collect();
    crate::ai::presend::mask_for_ai(&input).map(|safe| safe.chars().take(limit).collect())
}

fn row(request: NameRequest, path: Option<&Path>, count_only: bool) -> NameRow {
    let mut row = NameRow {
        id: request.id,
        count: request.count,
        counted_to: request.counted_to,
        text_at: request.text_at,
        passed_run: request.passed_run,
        ..NameRow::default()
    };
    let path = path.filter(|path| !path.extension().is_some_and(|ext| ext == "zst"));
    if let Some(path) = path {
        let meta = std::fs::metadata(path).ok();
        row.used_at = meta
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
            .map_or(0, |at| at.as_millis() as u64);
        let length = meta.map_or(0, |meta| meta.len());
        // Older saved counts have no message time. Recover it in the same pass as the count.
        if length < row.counted_to || (row.count > 0 && row.text_at == 0) {
            (row.count, row.counted_to, row.text_at) = (0, 0, 0);
        }
        if length > row.counted_to {
            let mut added = 0;
            let mut text_at = row.text_at;
            let end = read_typed(path, &request.agent_kind, row.counted_to, u64::MAX, |message| {
                added += 1;
                text_at = if message.at > 0 { message.at } else { row.used_at };
                true
            });
            if let Some(end) = end {
                (row.count, row.counted_to, row.text_at) = (row.count + added, end, text_at);
            }
        }
    }
    let total = request.passed.len() as u64 + request.passed_more;
    if request.agent_kind == "agy" && total > 0 {
        row.used_at = row.text_at;
        // A caller supplying texts directly has no run ID until the first poll.
        if row.passed_run.is_empty() {
            row.passed_run = uuid::Uuid::new_v4().to_string();
            row.counted_to = 0;
        }
        row.count += total.saturating_sub(row.counted_to);
        row.counted_to = total;
    }
    if count_only {
        return row;
    }
    let mut texts = path.map(|path| record_texts(path, &request.agent_kind)).unwrap_or_default();
    if request.agent_kind == "agy" && texts.first.is_empty() && texts.recent.is_empty() && texts.spec_path.is_none() {
        texts = passed_texts(&request.passed);
    }
    let folder = request.cwd.trim_end_matches(['/', '\\']).rsplit(['/', '\\']).next().unwrap_or_default();
    let mut withheld = false;
    let mut safe = |text: &str, limit: usize| {
        masked(text, limit).unwrap_or_else(|| {
            withheld = true;
            String::new()
        })
    };
    row.first = safe(&texts.first, FIRST_CHARS);
    row.recent = texts.recent.iter().map(|text| safe(text, RECENT_CHARS)).collect();
    row.spec_path = texts.spec_path;
    row.title = safe(&request.title, SHORT_CHARS);
    row.label = safe(&request.label, SHORT_CHARS);
    row.command_label = safe(&request.command_label, SHORT_CHARS);
    row.folder = safe(folder, SHORT_CHARS);
    row.now = safe(&request.now, SHORT_CHARS);
    row.project = safe(&request.project, SHORT_CHARS);
    row.redo = safe(&request.redo, SHORT_CHARS);
    if withheld {
        row.withhold();
    }
    row
}

impl NameRow {
    fn withhold(&mut self) {
        let row = std::mem::take(self);
        *self = NameRow {
            id: row.id,
            count: row.count,
            counted_to: row.counted_to,
            passed_run: row.passed_run,
            text_at: row.text_at,
            used_at: row.used_at,
            withheld: true,
            ..NameRow::default()
        };
    }
}

fn locate(
    request: &NameRequest,
    find: impl FnOnce(&str, Option<&str>, &str) -> Result<PathBuf, record_lookup::RecordMiss>,
) -> Option<PathBuf> {
    let session = request.agent_session_id.as_deref().filter(|id| valid_session(id))?;
    let key = (request.agent_kind.clone(), request.account_id.clone(), session.to_string());
    let known = LOCATED.lock().unwrap_or_else(PoisonError::into_inner).get(&key).cloned();
    // Codex can create a readable copy later; never pin a compressed one.
    let plain = |path: &PathBuf| !path.extension().is_some_and(|ext| ext == "zst");
    if let Some(path) = known.filter(plain).filter(|path| path.is_file()) {
        return Some(path);
    }
    // An unscoped title lookup could find the same conversation number in another account.
    let found = find(&request.agent_kind, request.account_id.as_deref(), session).ok().filter(plain)?;
    LOCATED.lock().unwrap_or_else(PoisonError::into_inner).insert(key, found.clone());
    Some(found)
}

fn materials(requests: Vec<NameRequest>, projects: Vec<String>, others: Vec<String>, count_only: bool) -> NameMaterials {
    let safe_list = |list: Vec<String>| -> Vec<String> { list.iter().filter_map(|text| masked(text, SHORT_CHARS)).collect() };
    NameMaterials {
        rows: requests
            .into_iter()
            .map(|mut request| {
                add_passed(&mut request);
                let path = locate(&request, record_lookup::find_record);
                if !count_only && request.title.is_empty() {
                    let adapter = ADAPTERS.iter().find(|adapter| {
                        adapter.kind == request.agent_kind && adapter.capabilities.session_title
                    });
                    if let (Some(adapter), Some(path)) = (adapter, path.as_deref()) {
                        request.title = (adapter.read)(path).title.unwrap_or_default();
                    }
                }
                row(request, path.as_deref(), count_only)
            })
            .collect(),
        projects: safe_list(projects),
        others: safe_list(others),
    }
}

/// `count_only` answers how many messages each conversation has had, without text.
#[tauri::command]
pub async fn tab_name_materials(
    requests: Vec<NameRequest>,
    projects: Vec<String>,
    others: Vec<String>,
    count_only: bool,
) -> Result<NameMaterials, String> {
    if requests.len() > MAX_REQUESTS {
        return Err("At most 64 naming requests are allowed".into());
    }
    let mut batch = tauri::async_runtime::spawn_blocking(move || materials(requests, projects, others, count_only))
        .await
        .map_err(|_| "Naming material could not be read".to_string())?;
    fill_specs(&mut batch.rows, Instant::now() + SPEC_WAIT, read_head).await;
    Ok(batch)
}

#[cfg(test)]
#[path = "name_material_tests.rs"]
mod tests;
