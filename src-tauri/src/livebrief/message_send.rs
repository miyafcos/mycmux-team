//! Ordinary messages use the intervention input lock, never answer a prompt,
//! and require a new target-bound user event for confirmation.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::File;
use tauri::State;

use super::{adapter::SemanticEventKind, *};
use crate::session_state::{AttentionKind, SessionView, seat::{Seat, SeatErrorReason, SeatKind}};

const MAX_SEND_TAIL_BYTES: u64 = 256 * 1024;
const MAX_QUEUE_SCAN_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSourceFence {
    binding: LiveBinding,
    service_epoch: String,
    path_hash: String,
    stream_generation: u64,
    read_offset: u64,
    file_identity: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum PromptCheck { Limit, Menu, Stalled }

fn prompt_check(kind: Option<&str>, seat: Option<&Seat>) -> Option<PromptCheck> {
    let seat = seat?;
    match (kind?, seat.kind) {
        ("claude", SeatKind::Limit) => Some(PromptCheck::Limit),
        ("claude", SeatKind::Error) if matches!(seat.error_reason,
            Some(SeatErrorReason::ResultNotTaken | SeatErrorReason::ScheduleNotTaken)) => Some(PromptCheck::Stalled),
        _ => None,
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendGuard {
    #[serde(default)]
    send_in_progress: bool,
    #[serde(default)]
    prompt_check: Option<PromptCheck>,
    // Freeze the attachment decision even if a file appears or is removed after Enter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    codex_image_count: Option<usize>,
    session_id: String,
    session_epoch: u64,
    session_revision: u64,
    strict_revision: bool,
    attention_id: Option<String>,
    input_revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    last_enter_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cleared_input_revision: Option<u64>,
    agent_kind: Option<String>,
    agent_session_id: Option<String>,
    agent_pid: Option<u32>,
    agent_started_at: Option<u64>,
    agent_message: bool,
    #[serde(default)]
    require_foreground: bool,
    #[serde(default)]
    foreground: Option<(String, u32)>,
    #[serde(default)]
    foreground_started_at: Option<u64>,
    source: Option<MessageSourceFence>,
    // Send time when there was no conversation or record to fence yet.
    #[serde(default)]
    first_record_after: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessagePreparation { guard: Option<MessageSendGuard>, reason: Option<String> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageWriteResult { sent: bool, reason: Option<String> }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageVerification {
    confirmed: bool,
    matched_event_id: Option<String>,
    queued: bool,
    foreground_observed: bool,
}

fn has_pending_prompt(snapshot: &SessionSnapshot) -> bool {
    snapshot.brief.operational_state == "needsHuman"
        || (snapshot.brief.prompt_event_id.is_some() && snapshot.brief.pending_input_kind.is_some())
}

fn view_conflict(view: &SessionView, guard: Option<&MessageSendGuard>) -> Option<&'static str> {
    if matches!(view.attention.kind, AttentionKind::Input | AttentionKind::Approval) { return Some("pending_prompt"); }
    let Some(guard) = guard else { return None; };
    if view.session_epoch != Some(guard.session_epoch) { return Some("session_epoch"); }
    if view.attention.attention_id != guard.attention_id { return Some("attention_id"); }
    if guard.strict_revision && view.session_revision != guard.session_revision { return Some("session_revision"); }
    None
}

/// Use only the target's cached cursor. No discovery, bootstrap, history DB,
/// all-session refresh, or unbounded transcript read is allowed for a send.
pub(super) fn observe(service: &LiveBriefService, id: &str) -> Result<Option<SessionSnapshot>, String> {
    let prior = service.state.lock().map_err(|_| "message observation unavailable")?.sessions.get(id).cloned();
    let Some(mut snapshot) = prior else { return Ok(None); };
    if snapshot.brief.telemetry_health != "live" { return Ok(Some(snapshot)); }
    let metadata = std::fs::metadata(&snapshot.cursor.path).map_err(|_| "message observation unavailable")?;
    let appended = metadata.len().checked_sub(snapshot.cursor.read_offset).ok_or("message observation unavailable")?;
    let large = appended > MAX_SEND_TAIL_BYTES;
    if (large && (snapshot.brief.binding.agent_kind != "codex"
        || appended > archive_images::MAX_IMAGE_LINE + MAX_SEND_TAIL_BYTES))
        || transcript_anchor(&snapshot.cursor.path, snapshot.cursor.committed_offset)? != snapshot.cursor.committed_anchor {
        return Err("message observation unavailable".into());
    }
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief.message_send", &snapshot.cursor.path).map_err(|_| "message observation unavailable")?;
    file.seek(SeekFrom::Start(snapshot.cursor.read_offset)).map_err(|_| "message observation unavailable")?;
    let base = snapshot.cursor.committed_offset;
    let mut bytes = std::mem::take(&mut snapshot.cursor.pending_bytes);
    let rows;
    let read_end;
    let parsed = if large {
        read_end = metadata.len();
        let range = ByteRange { start: base, end: metadata.len() };
        let (records, pending_bytes) = archive_images::codex_send_tail(file, &bytes, range,
            MAX_SEND_TAIL_BYTES as usize).ok_or("message observation unavailable")?;
        rows = records;
        ParsedRecords {
            records: rows.iter().map(|(text, range)| (text.as_str(), *range)).collect(),
            committed_end: metadata.len() - pending_bytes.len() as u64,
            pending_bytes, skipped: 0, gap_before: None,
        }
    } else {
        let n = file.take(MAX_SEND_TAIL_BYTES + 1).read_to_end(&mut bytes).map_err(|_| "message observation unavailable")?;
        if n as u64 > MAX_SEND_TAIL_BYTES { return Err("message observation unavailable".into()); }
        read_end = snapshot.cursor.read_offset + n as u64;
        complete_line_records(&bytes, base)
    };
    let mut ignored_history = Vec::new();
    let (revision, skipped) = apply_decoded_records(&mut snapshot.adapter, &mut snapshot.reducer,
        &mut snapshot.events, &mut ignored_history, parsed.records, snapshot.brief.binding.source_revision, parsed.gap_before)?;
    if skipped > 0 || parsed.skipped > 0 { return Err("message observation unavailable".into()); }
    let mut binding = snapshot.brief.binding.clone();
    binding.source_revision = revision;
    snapshot.brief = snapshot.reducer.to_brief(binding, "live", &service.service_epoch, unix_ms());
    snapshot.cursor.read_offset = read_end;
    snapshot.cursor.committed_offset = parsed.committed_end;
    snapshot.cursor.pending_bytes = parsed.pending_bytes;
    Ok(Some(snapshot))
}

fn same_source(snapshot: &SessionSnapshot, fence: &MessageSourceFence) -> bool {
    let current = &snapshot.brief.binding;
    let expected = &fence.binding;
    current.pty_session_id == expected.pty_session_id && current.agent_kind == expected.agent_kind
        && current.agent_session_id == expected.agent_session_id && current.pty_instance_id == expected.pty_instance_id
        && current.pty_generation == expected.pty_generation && snapshot.brief.service_epoch == fence.service_epoch
        && snapshot.cursor.stream_generation == fence.stream_generation
        && sha256_hex(snapshot.cursor.path.to_string_lossy().as_bytes()) == fence.path_hash
}

fn matching_input(snapshot: &SessionSnapshot, fence: &MessageSourceFence, text: &str, image_count: Option<usize>) -> Option<String> {
    if snapshot.brief.telemetry_health != "live" || !same_source(snapshot, fence) { return None; }
    let expected_text = message_text(text);
    let expected = expected_text.trim();
    snapshot.events.iter().find_map(|event| {
        if event.source_revision <= fence.binding.source_revision || event.source_byte_start < fence.read_offset { return None; }
        accepted_input(snapshot, event, expected, image_count).then(|| event.event_id.clone())
    })
}

fn accepted_input(snapshot: &SessionSnapshot, event: &SemanticEventEnvelope, expected: &str, image_count: Option<usize>) -> bool {
    let SemanticEventKind::UserMessage { text: recorded, .. } = &event.kind else { return false; };
    accepts_recorded(recorded, expected, &snapshot.brief.binding.agent_kind, image_count,
        snapshot.adapter.codex_image_count(event.source_byte_start))
}

/// `sent_images` is the number the composer attached. `recorded_images` is the number the record holds.
fn accepts_recorded(recorded: &str, expected: &str, kind: &str, sent_images: Option<usize>, recorded_images: Option<usize>) -> bool {
    if kind == "codex" {
        let (caption, count) = codex_image_caption(expected, sent_images.unwrap_or(usize::MAX));
        if sent_images.is_some_and(|n| n != count) { return false; }
        if count > 0 {
            if let Some(actual) = recorded_images {
                if actual != count { return false; }
                if recorded.trim().replace("\r\n", "\n") == caption { return true; }
            }
            return codex_images_match(recorded, caption, count);
        }
    }
    accepts(recorded, expected, matches!(kind, "claude" | "claude-codex"))
}

/// Whether a recorded input is the whole text that was sent. A preview prefix
/// or an image count alone is never enough.
fn accepts(recorded: &str, expected: &str, claude: bool) -> bool {
    let recorded = recorded.trim();
    recorded == expected || (claude && !expected.is_empty()
        && (pasted_matches(recorded, expected) || images_match(recorded, expected)))
}

// Only the full body inside a matching Claude envelope is evidence.
fn pasted_matches(recorded: &str, expected: &str) -> bool {
    super::archive::pasted_body(recorded).is_some_and(|body| {
        let body = body.trim();
        body == expected || (body.contains("\r\n") && body.replace("\r\n", "\n") == expected)
    })
}

fn codex_image_caption(expected: &str, limit: usize) -> (&str, usize) {
    let mut body = expected;
    let mut count = 0;
    while count < limit && !body.is_empty() {
        let (rest, tail) = body.rsplit_once('\n').unwrap_or(("", body));
        if !is_image_path(tail) { break; }
        count += 1;
        body = rest.trim_end_matches('\r');
    }
    (body.trim(), count)
}

// Codex puts markers after the caption. A literal echo of the paths isn't a receipt.
fn codex_images_match(recorded: &str, caption: &str, count: usize) -> bool {
    let mut body = recorded.trim();
    let mut seen = std::collections::HashSet::new();
    for _ in 0..count {
        let Some((rest, marker)) = body.rsplit_once("[Image #") else { return false; };
        let Some(number) = marker.strip_suffix(']') else { return false; };
        if number.is_empty() || !number.bytes().all(|b| b.is_ascii_digit()) || !seen.insert(number) { return false; }
        body = rest.trim_end();
    }
    body == caption || body.replace("\r\n", "\n") == caption
}

// The composer appends the saved image paths below its text. Claude Code records
// one [Image #n] per path ahead of that text (see composerMessageMatch.ts).
fn images_match(recorded: &str, expected: &str) -> bool {
    let lines: Vec<&str> = expected.split('\n').map(|line| line.strip_suffix('\r').unwrap_or(line)).collect();
    let end = lines.iter().rposition(|line| !is_image_path(line)).map_or(0, |index| index + 1);
    let (mut body, mut markers) = (recorded, 0);
    while let Some(rest) = after_image_marker(body) { body = rest; markers += 1; }
    // Compare counts, not image numbers: numbering spans several messages.
    if markers == 0 || markers != lines.len() - end { return false; }
    let text = lines[..end].join("\n");
    let text = text.trim();
    body.replace("\r\n", "\n").trim() == text || (!text.is_empty() && pasted_matches(body, text))
}

fn after_image_marker(text: &str) -> Option<&str> {
    let number = text.strip_prefix("[Image #")?;
    let rest = number.trim_start_matches(|c: char| c.is_ascii_digit());
    if rest.len() == number.len() { return None; }
    let rest = rest.strip_prefix(']')?;
    rest.strip_prefix(' ').or_else(|| (rest.is_empty() || rest.starts_with('\n') || rest.starts_with("\r\n")).then_some(rest))
}

// The same absolute image paths as IMAGE_PATH_LINE in composerMessageMatch.ts.
fn is_image_path(line: &str) -> bool {
    let separator = |c: char| c == '\\' || c == '/';
    let bytes = line.as_bytes();
    let rest = if bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && separator(bytes[2] as char) {
        &line[3..]
    } else if let Some(share) = line.strip_prefix(r"\\") {
        let mut parts = share.splitn(3, separator);
        match (parts.next(), parts.next(), parts.next()) {
            (Some(host), Some(name), Some(rest)) if !host.is_empty() && !name.is_empty() => rest,
            _ => return false,
        }
    } else if let Some(rest) = line.strip_prefix('/') { rest } else { return false; };
    rest.rsplit_once('.').is_some_and(|(_, extension)| ["png", "jpg", "jpeg", "gif", "webp"].iter()
        .any(|known| extension.eq_ignore_ascii_case(known)))
}

fn human_enqueue(value: &Value) -> bool {
    value["isSidechain"] != true && value["isMeta"] != true && value["reminderId"].is_null()
        && value.get("commandMode").is_none_or(|mode| mode == "prompt")
        && value.get("origin").is_none_or(|origin| origin["kind"] == "human")
        && value["content"].as_str().is_some_and(|content| !super::adapter::is_injected_user_text(content))
}

#[derive(Debug, PartialEq)]
enum Queue {
    Absent,
    Waiting,
    /// The queue handed this send to the model. Carries the proving record.
    Delivered(String),
}

/// A busy Claude Code keeps a message in its queue, which is not delivery.
/// Follow an enqueue of this text, written after the send, until it is
/// withdrawn or handed to the model.
fn queued_input(path: &Path, fence: &MessageSourceFence, text: &str) -> Queue {
    let kind = fence.binding.agent_kind.as_str();
    if !matches!(kind, "claude" | "claude-codex") { return Queue::Absent; }
    let expected_text = message_text(text);
    let expected = expected_text.trim();
    // Look back too: the same text may already have been waiting at send time.
    let from = fence.read_offset.saturating_sub(MAX_SEND_TAIL_BYTES);
    let Some(bytes) = read_bounded(path, from, MAX_SEND_TAIL_BYTES + MAX_QUEUE_SCAN_BYTES) else { return Queue::Absent; };
    let skip = if from == 0 { 0 } else {
        let Some(newline) = bytes.iter().position(|byte| *byte == b'\n') else { return Queue::Absent; };
        newline + 1
    };
    let Ok(mut adapter) = AgentAdapter::new(kind) else { return Queue::Absent; };
    let (mut earlier, mut waiting) = (0usize, 0usize);
    // An equal text queued before the send makes a later receipt either one's.
    let mut ambiguous = false;
    for (index, (raw, range)) in complete_line_records(&bytes[skip..], from + skip as u64).records.into_iter().enumerate() {
        let after_send = range.start >= fence.read_offset;
        ambiguous |= after_send && earlier > 0;
        let Some(line) = live_record(raw) else { continue; };
        let Ok(mut value) = serde_json::from_str::<Value>(&line) else { continue; };
        if value["type"] == "queue-operation" {
            let content = value["content"].as_str();
            let same = content.is_some_and(|content| accepts(content, expected, true));
            let absorbed = value["reason"] == "absorbed_mid_turn";
            match value["operation"].as_str() {
                Some("enqueue") if same && human_enqueue(&value) => {
                    if after_send { waiting += 1; } else { earlier += 1; }
                }
                // An absorbed removal without content cannot say which message left.
                Some("remove") if same || (content.is_none() && !absorbed) => {
                    if earlier > 0 {
                        earlier -= 1;
                    } else if waiting > 0 {
                        if absorbed && !ambiguous { return Queue::Delivered(format!("{}:{}", range.start, range.end)); }
                        waiting -= 1;
                    }
                }
                // The operator took the whole queue back into the editor.
                Some("popAll") => (earlier, waiting) = (0, 0),
                _ => {}
            }
            continue;
        }
        if earlier == 0 && waiting == 0 { continue; }
        // A queued prompt with images is recorded as blocks; keep its words.
        if let Some(parts) = value["attachment"]["prompt"].as_array() {
            let words = parts.iter().filter(|part| part["type"] == "text")
                .filter_map(|part| part["text"].as_str()).collect::<Vec<_>>().join("\n");
            value["attachment"]["prompt"] = words.into();
        }
        let Ok(events) = adapter.decode_record(&value.to_string(), range, index as u64 + 1) else { continue; };
        let Some(receipt) = events.into_iter().find(|event| matches!(&event.kind,
            SemanticEventKind::UserMessage { text, .. } if accepts(text, expected, true))) else { continue; };
        if earlier > 0 {
            // A dequeued message leaves through its user record alone.
            if value["type"] == "user" { earlier -= 1; }
        } else if !ambiguous {
            return Queue::Delivered(receipt.event_id);
        }
    }
    if waiting > 0 { Queue::Waiting } else { Queue::Absent }
}

// Closing a menu can release a queued notification. Only another main
// request or reply means the conversation has already resumed.
fn check_limit_record(path: &Path) -> Result<(), &'static str> {
    use super::record_failure::{FailureKind, Failures};
    use crate::session_state::seat_event::SeatCli;

    const UNKNOWN: &str = "limit_record_unavailable";
    let len = std::fs::metadata(path).map_err(|_| UNKNOWN)?.len();
    let from = len.saturating_sub(MAX_QUEUE_SCAN_BYTES);
    let bytes = read_bounded(path, from, MAX_QUEUE_SCAN_BYTES).ok_or(UNKNOWN)?;
    if !bytes.ends_with(b"\n") { return Err(UNKNOWN); }
    let mut lines = bytes.split(|byte| *byte == b'\n');
    if from > 0 { lines.next(); }
    let mut failures = Failures::new(SeatCli::Claude);
    let mut saw_limit = false;
    for raw in lines.filter(|line| !line.is_empty()) {
        let row: Value = serde_json::from_slice(raw).map_err(|_| UNKNOWN)?;
        if !matches!(row["type"].as_str(), Some("assistant" | "api-request")) { continue; }
        failures.feed(&row);
        saw_limit |= failures.current().is_some_and(|failure| failure.kind == FailureKind::Limit);
    }
    if !saw_limit { return Err(UNKNOWN); }
    match failures.current() {
        Some(failure) if failure.kind == FailureKind::Limit => Ok(()),
        _ => Err("already_running"),
    }
}

// A manual menu has no limit row. Only activity after the refusal can be a resumption.
fn check_manual_menu(path: &Path, offset: u64) -> Result<(), &'static str> {
    const UNKNOWN: &str = "limit_record_unavailable";
    let bytes = read_bounded(path, offset, MAX_QUEUE_SCAN_BYTES).ok_or(UNKNOWN)?;
    if !bytes.is_empty() && !bytes.ends_with(b"\n") { return Err(UNKNOWN); }
    for raw in bytes.split(|byte| *byte == b'\n').filter(|line| !line.is_empty()) {
        let row: Value = serde_json::from_slice(raw).map_err(|_| UNKNOWN)?;
        if super::record_failure::claude_main_activity(&row) { return Err("already_running"); }
    }
    Ok(())
}

/// The file from `from`, or nothing when it holds more than `limit` past that.
fn read_bounded(path: &Path, from: u64, limit: u64) -> Option<Vec<u8>> {
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief.message_send", path).ok()?;
    file.seek(SeekFrom::Start(from)).ok()?;
    let mut bytes = Vec::new();
    file.take(limit + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 <= limit).then_some(bytes)
}

// The sweep's miss cache can answer "not found" for 30 seconds, longer than a
// send waits. Look directly where each project keeps the record.
fn record_path(kind: &str, conversation: &str) -> Option<PathBuf> {
    let name = format!("{conversation}.jsonl");
    std::fs::read_dir(crate::test_profile::agent_projects_dir(kind)?).ok()?
        .filter_map(Result::ok)
        .map(|project| project.path().join(&name))
        .find(|path| path.is_file())
}

// A Claude process can receive its first prompt before the hook reports its ID.
// Keep the existing file fence for any conversation already identified.
fn first_process_receipt(kind: &str, conversation: Option<&str>) -> bool {
    matches!(kind, "codex" | "grok") || (conversation.is_none() && matches!(kind, "claude" | "claude-codex"))
}

/// The send time, when this agent's conversation has no record at all yet.
fn first_record_after(
    service: &LiveBriefService, epoch: u64, kind: Option<&str>, conversation: Option<&str>,
    identity: Option<&crate::pty::manager::TrustedAgentIdentity>,
) -> Option<i64> {
    let sent_at = unix_ms();
    let kind = kind.filter(|kind| matches!(*kind, "claude" | "claude-codex"))?;
    let conversation = conversation?;
    identity.filter(|identity| identity.session_epoch == epoch && identity.kind == kind && identity.session_id == conversation)?;
    (unique_conversation(service, kind, conversation) && record_path(kind, conversation).is_none()).then_some(sent_at)
}

/// Read a record that did not exist at send time from its start. Only an input
/// stamped after the send counts: a resumed conversation copies older ones.
fn first_record_input(path: &Path, kind: &str, sent_at: i64, text: &str) -> Option<String> {
    let expected_text = message_text(text);
    let expected = expected_text.trim();
    let bytes = read_bounded(path, 0, MAX_BOOTSTRAP_BYTES)?;
    let mut adapter = AgentAdapter::new(kind).ok()?;
    for (index, (raw, range)) in complete_line_records(&bytes, 0).records.into_iter().enumerate() {
        let Some(input) = live_record(raw) else { continue; };
        let stamped = serde_json::from_str::<Value>(&input).ok()
            .and_then(|value| value["timestamp"].as_str().and_then(super::adapter::parse_timestamp));
        let Ok(events) = adapter.decode_record(&input, range, index as u64 + 1) else { continue; };
        if stamped.is_none_or(|at| at < sent_at) { continue; }
        for event in events {
            if matches!(&event.kind, SemanticEventKind::UserMessage { text, .. } if accepts(text, expected, true)) {
                return Some(event.event_id);
            }
        }
    }
    None
}

/// Decode only the input shapes emitted by the existing composer. Do not
/// strip arbitrary escapes or normalize case, which could match another input.
fn message_text(text: &str) -> String {
    let text = text.strip_prefix("\u{1b}[200~").and_then(|text| text.strip_suffix("\u{1b}[201~")).unwrap_or(text);
    text.replace("\u{1b}[13;2u", "\n")
}

// The display name survives one missed observation. Only the foreground PID
// proves the monitor saw a CLI, even before it has a conversation ID.
fn foreground_agent(meta: &crate::pty::monitor::PtyMetadata, epoch: u64) -> Option<(String, u32)> {
    if meta.session_epoch != epoch { return None; }
    let kind = meta.live_agent_kind.as_deref()?;
    if !matches!(kind, "codex" | "claude" | "claude-codex" | "grok") { return None; }
    Some((kind.to_string(), meta.agent_pid?))
}

fn same_foreground(meta: &crate::pty::monitor::PtyMetadata, guard: &MessageSendGuard) -> bool {
    foreground_agent(meta, guard.session_epoch) == guard.foreground
        && guard.foreground_started_at.is_none_or(|at| meta.agent_started_at == Some(at))
}

type ForegroundProcess = ((String, u32), u64);

// The monitor may sleep longer than a peer's send deadline. Read command
// lines only for this PTY, using the monitor's wrapper and PID reuse rules.
fn probe_pty_agent(root: u32) -> Option<ForegroundProcess> {
    use crate::pty::monitor::{build_child_index, find_agent_descendant};
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let root = Pid::from_u32(root);
    let entries = ProcessRefreshKind::nothing().without_tasks();
    let mut table = System::new();
    table.refresh_processes_specifics(ProcessesToUpdate::All, true, entries);
    let root_birth = table.process(root)?.start_time();
    let children = build_child_index(&table);
    let mut pending = vec![root];
    let mut seen = HashSet::new();
    while let Some(pid) = pending.pop() {
        if seen.insert(pid) {
            if let Some(branch) = children.get(&pid) { pending.extend_from_slice(branch); }
        }
    }
    let pids: Vec<_> = seen.into_iter().collect();
    let mut tree = System::new();
    tree.refresh_processes_specifics(ProcessesToUpdate::Some(&pids), true, entries.with_cmd(UpdateKind::OnlyIfNotSet));
    if tree.process(root)?.start_time() != root_birth { return None; }
    let (kind, pid) = find_agent_descendant(&tree, &build_child_index(&tree), root)?;
    if !kind.is_restorable() { return None; }
    let process = tree.process(pid)?;
    let args: Vec<_> = process.cmd().iter().map(|arg| arg.to_string_lossy().into_owned()).collect();
    if crate::agent_state::is_noninteractive_agent(kind.display_kind(), &args) { return None; }
    Some(((kind.display_kind().into(), pid.as_u32()), process.start_time().checked_mul(1_000)?))
}

fn live_process(
    cached: Option<ForegroundProcess>, epoch: u64, hook: Option<&crate::pty::manager::TrustedAgentIdentity>,
    probe: impl FnOnce() -> Option<ForegroundProcess>, started_at: impl FnOnce(u32) -> Option<u64>,
) -> Option<ForegroundProcess> {
    // A hook can prove ownership when the launcher broke the parent chain.
    let process = cached.or_else(|| {
        let owner = hook.filter(|owner| owner.from_hook && owner.session_epoch == epoch)?;
        Some(((owner.kind.clone(), owner.agent_pid), owner.agent_started_at.checked_mul(1_000)?))
    }).or_else(probe)?;
    let ((_, pid), birth) = &process;
    (*pid != 0 && *birth != 0 && started_at(*pid)?.checked_mul(1_000)? == *birth).then_some(process)
}

fn send_process(
    service: &LiveBriefService, id: &str, epoch: u64, discover: bool,
    identity: Option<&crate::pty::manager::TrustedAgentIdentity>,
) -> Option<ForegroundProcess> {
    use crate::session_state::cli_status::{OsProcesses, Processes};
    if !service.manager.is_running(id) { return None; }
    let cached = service.metadata.get(id).and_then(|meta| foreground_agent(&meta, epoch).zip(meta.agent_started_at));
    live_process(cached, epoch, identity.filter(|_| discover), || {
        if !discover { return None; }
        let (current, _, root) = service.manager.intervention_observation(id)?;
        if current != epoch { return None; }
        probe_pty_agent(root?)
    }, |pid| OsProcesses::default().started_at(pid))
}

fn process_matches_guard(guard: &MessageSendGuard, read: impl FnOnce() -> Option<ForegroundProcess>) -> bool {
    let Some(expected) = &guard.foreground else { return !guard.require_foreground; };
    read().is_some_and(|(process, birth)| process == *expected && guard.foreground_started_at == Some(birth))
}

fn current_owner(
    meta: Option<&crate::pty::monitor::PtyMetadata>, identity: Option<&crate::pty::manager::TrustedAgentIdentity>,
) -> (Option<String>, Option<String>) {
    let (kind, conversation) = meta.map(|m| (m.agent_kind.clone(), m.agent_session_id.clone())).unwrap_or_default();
    // Keep a hook's already known conversation in the guard until the first monitor pass.
    if let Some(owner) = identity.filter(|owner| owner.from_hook && conversation.is_none()
        && kind.as_ref().is_none_or(|kind| kind == &owner.kind)) {
        return (Some(owner.kind.clone()), Some(owner.session_id.clone()));
    }
    (kind, conversation)
}

fn source_file_identity(service: &LiveBriefService, id: &str) -> Option<String> {
    let path = service.state.lock().ok()?.sessions.get(id)?.cursor.path.clone();
    super::archive::file_identity(&File::open(path).ok()?).ok()
}

fn owner_changed(
    service: &LiveBriefService, guard: &MessageSendGuard, identity: Option<&crate::pty::manager::TrustedAgentIdentity>,
) -> bool {
    current_owner(service.metadata.get(&guard.session_id).as_deref(), identity)
        != (guard.agent_kind.clone(), guard.agent_session_id.clone())
        || identity.map(|identity| identity.agent_pid) != guard.agent_pid
        || identity.map(|identity| identity.agent_started_at) != guard.agent_started_at
}

fn ownership_conflict(service: &LiveBriefService, guard: &MessageSendGuard) -> bool {
    let identity = service.manager.trusted_agent_identity(&guard.session_id);
    (guard.foreground.is_some() && service.metadata.get(&guard.session_id).is_none_or(|meta| !same_foreground(&meta, guard)))
        || owner_changed(service, guard, identity.as_ref())
}

fn sole_owner(service: &LiveBriefService, kind: &str, conversation: &str) -> Option<String> {
    let ids: Vec<String> = service.manager.iter_pids().into_iter().map(|(id, _)| id).collect();
    let mut owners = agent_mappings_for_ids(ids).into_iter().filter(|(_, mapping)|
        mapping.agent_kind.as_deref() == Some(kind) && mapping.session_id == conversation);
    let (id, _) = owners.next()?;
    owners.next().is_none().then_some(id)
}

fn unique_conversation(service: &LiveBriefService, kind: &str, conversation: &str) -> bool {
    sole_owner(service, kind, conversation).is_some()
}

#[tauri::command(async)]
pub async fn prepare_pane_message(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, session_id: String, agent_message: bool, strict_revision: bool,
    require_foreground: Option<bool>,
) -> Result<MessagePreparation, String> {
    let service = state.livebrief_service.clone();
    let store = state.session_state_store.clone();
    crate::util::task::run_blocking("prepare_pane_message", move || {
        let reject = |reason: &str| Ok(MessagePreparation { guard: None, reason: Some(reason.into()) });
        let require_foreground = require_foreground.unwrap_or(false);
        let Some((epoch, input_revision, _)) = service.manager.intervention_observation(&session_id) else { return reject("unknown_session"); };
        let file_identity = source_file_identity(&service, &session_id);
        let snapshot = match observe(&service, &session_id) { Ok(value) => value, Err(_) => return reject("observation_unavailable") };
        if source_file_identity(&service, &session_id) != file_identity { return reject("observation_unavailable"); }
        if snapshot.as_ref().is_some_and(has_pending_prompt) { return reject("pending_prompt"); }
        let identity = service.manager.trusted_agent_identity(&session_id);
        let (agent_kind, agent_session_id) = current_owner(service.metadata.get(&session_id).as_deref(), identity.as_ref());
        let (foreground, foreground_started_at) = send_process(&service, &session_id, epoch, require_foreground, identity.as_ref()).unzip();
        let source = snapshot.as_ref().filter(|snapshot| snapshot.brief.telemetry_health == "live"
            && snapshot.brief.binding.pty_generation == epoch
            && agent_kind.as_deref() == Some(snapshot.brief.binding.agent_kind.as_str())
            && agent_session_id.as_deref() == Some(snapshot.brief.binding.agent_session_id.as_str())
            && identity.as_ref().is_some_and(|identity| identity.session_epoch == epoch
                && identity.kind == snapshot.brief.binding.agent_kind && identity.session_id == snapshot.brief.binding.agent_session_id))
            .and_then(|snapshot| {
                let file_identity = file_identity.clone()?;
                // Shared conversation files cannot prove which tab accepted an input.
                let binding = &snapshot.brief.binding;
                unique_conversation(&service, &binding.agent_kind, &binding.agent_session_id).then(|| MessageSourceFence {
                    binding: snapshot.brief.binding.clone(), service_epoch: snapshot.brief.service_epoch.clone(),
                    path_hash: sha256_hex(snapshot.cursor.path.to_string_lossy().as_bytes()),
                    stream_generation: snapshot.cursor.stream_generation, read_offset: snapshot.cursor.read_offset,
                    file_identity,
                })
            });
        let first_record_after = if source.is_some() { None }
        else if foreground.as_ref().is_some_and(|(kind, _)| first_process_receipt(kind, agent_session_id.as_deref())) {
            // A live record omitted for lack of trust or exclusive ownership is not a first record.
            snapshot.as_ref().is_none_or(|s| s.brief.telemetry_health != "live"
                || s.brief.binding.pty_generation != epoch || agent_kind.as_ref() != Some(&s.brief.binding.agent_kind)
                || agent_session_id.as_ref() != Some(&s.brief.binding.agent_session_id)).then(unix_ms)
        } else {
            first_record_after(&service, epoch, agent_kind.as_deref(), agent_session_id.as_deref(), identity.as_ref())
        };
        let supported = |kind: &str| matches!(kind, "claude" | "codex" | "claude-codex" | "grok");
        let agent_message = agent_message || agent_kind.as_deref().is_some_and(supported)
            || identity.as_ref().is_some_and(|identity| supported(&identity.kind))
            || snapshot.as_ref().is_some_and(|snapshot| supported(&snapshot.brief.binding.agent_kind));
        let kind = agent_kind.as_deref().or_else(|| foreground.as_ref().map(|f| f.0.as_str()));
        let prompt_check = if kind == Some("claude") {
            let seat = store.current_projection(&session_id).and_then(|state| state.seat);
            prompt_check(kind, seat.as_ref())
        } else { None };
        let send_in_progress = service.manager.message_in_progress(&session_id, epoch, input_revision);
        let (last_enter_revision, cleared_input_revision) = if matches!(kind, Some("codex" | "claude" | "claude-codex")) {
            (service.manager.last_enter_revision(&session_id, epoch),
             service.manager.cleared_input_revision(&session_id, epoch))
        } else { (None, None) };
        let prepared = store.with_current_view(&session_id, |view| {
            if let Some(reason) = view_conflict(view, None) { return MessagePreparation { guard: None, reason: Some(reason.into()) }; }
            if view.session_epoch != Some(epoch) { return MessagePreparation { guard: None, reason: Some("session_epoch".into()) }; }
            MessagePreparation { guard: Some(MessageSendGuard {
                send_in_progress, last_enter_revision, cleared_input_revision, codex_image_count: None,
                session_id: session_id.clone(), session_epoch: epoch, session_revision: view.session_revision, strict_revision,
                attention_id: view.attention.attention_id.clone(), input_revision, agent_kind, agent_session_id,
                agent_pid: identity.as_ref().map(|identity| identity.agent_pid),
                agent_started_at: identity.as_ref().map(|identity| identity.agent_started_at), agent_message, require_foreground, foreground, source,
                foreground_started_at, first_record_after, prompt_check,
            }), reason: None }
        });
        Ok(prepared.unwrap_or(MessagePreparation { guard: None, reason: Some("unknown_session".into()) }))
    }).await
}

#[tauri::command(async)]
pub async fn write_pane_message(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, guard: MessageSendGuard, data: String, submit: bool,
    hold_body: Option<bool>, guard_deadline_ms: Option<u64>,
) -> Result<MessageWriteResult, String> {
    let service = state.livebrief_service.clone();
    let store = state.session_state_store.clone();
    crate::util::task::run_blocking("write_pane_message", move || {
        let reject = |reason: &str| Ok(MessageWriteResult { sent: false, reason: Some(reason.into()) });
        if submit && data != "\r" { return reject("invalid_submit"); }
        let identity = service.manager.trusted_agent_identity(&guard.session_id);
        if owner_changed(&service, &guard, identity.as_ref()) { return reject("target_changed"); }
        if guard.source.as_ref().is_some_and(|fence| source_file_identity(&service, &guard.session_id).as_deref() != Some(fence.file_identity.as_str())) { return reject("target_changed"); }
        let observed = match observe(&service, &guard.session_id) { Ok(value) => value, Err(_) => return reject("observation_unavailable") };
        if observed.as_ref().is_some_and(has_pending_prompt) { return reject("pending_prompt"); }
        if guard.source.as_ref().is_some_and(|fence| observed.as_ref().is_none_or(|snapshot| !same_source(snapshot, fence))) { return reject("target_changed"); }
        if guard.source.as_ref().is_some_and(|fence| source_file_identity(&service, &guard.session_id).as_deref() != Some(fence.file_identity.as_str())) { return reject("target_changed"); }
        let kind = guard.agent_kind.as_deref().or_else(|| guard.foreground.as_ref().map(|f| f.0.as_str()));
        if kind == Some("claude") || guard.prompt_check == Some(PromptCheck::Limit) {
            let seat = store.current_projection(&guard.session_id).and_then(|state| state.seat);
            if matches!(guard.prompt_check, Some(PromptCheck::Limit | PromptCheck::Menu))
                && seat.as_ref().is_some_and(|s| s.turn_active || s.kind == SeatKind::Working) {
                return reject("already_running");
            }
            if guard.prompt_check == Some(PromptCheck::Limit) {
                let (Some("claude"), Some(conversation)) = (guard.agent_kind.as_deref(), guard.agent_session_id.as_deref())
                    else { return reject("limit_record_unavailable"); };
                let path = observed.as_ref().filter(|snapshot| {
                    let binding = &snapshot.brief.binding;
                    binding.pty_generation == guard.session_epoch && binding.pty_session_id == guard.session_id
                        && binding.agent_kind == "claude" && binding.agent_session_id == conversation
                }).map(|snapshot| snapshot.cursor.path.clone())
                    .or_else(|| super::record_lookup::find_record("claude", None, conversation).ok());
                let Some(path) = path else { return reject("limit_record_unavailable"); };
                if let Err(reason) = check_limit_record(&path) { return reject(reason); }
            } else if prompt_check(kind, seat.as_ref()) == Some(PromptCheck::Limit) {
                // The menu may have opened after the frontend read the screen.
                return reject("limit_menu");
            } else if guard.prompt_check == Some(PromptCheck::Menu) {
                let (Some(source), Some(snapshot)) = (&guard.source, &observed) else { return reject("limit_record_unavailable"); };
                if snapshot.cursor.read_offset < source.read_offset { return reject("target_changed"); }
                if let Err(reason) = check_manual_menu(&snapshot.cursor.path, source.read_offset) { return reject(reason); }
            }
        }
        let Some(revision) = guard.input_revision.checked_add(u64::from(submit)) else { return reject("input_revision"); };
        // Probe after disk reads and before taking the queue locks. Both body
        // and Enter must target the very same still-running process.
        if !process_matches_guard(&guard, || send_process(&service, &guard.session_id,
            guard.session_epoch, true, identity.as_ref())) {
            return reject("agent_not_running");
        }
        let result = store.with_current_view(&guard.session_id, |view| {
            if let Some(reason) = view_conflict(view, Some(&guard)) { return Err(reason.to_string()); }
            // Hold canonical/cached prompt observations through queue insertion.
            // Epoch/input revision remain checked by the existing PTY input gate.
            let cache = service.state.lock().map_err(|_| "observation_unavailable".to_string())?;
            if cache.sessions.get(&guard.session_id).is_some_and(has_pending_prompt) { return Err("pending_prompt".into()); }
            let metadata = service.metadata.get(&guard.session_id);
            if current_owner(metadata.as_deref(), identity.as_ref())
                != (guard.agent_kind.clone(), guard.agent_session_id.clone()) { return Err("target_changed".into()); }
            if guard.foreground.is_some() && metadata.as_ref().is_some_and(|meta|
                meta.agent_pid.is_some() && !same_foreground(meta, &guard)) {
                return Err("agent_not_running".into());
            }
            // The monitor publishes metadata while holding its identity lock.
            // Release this read before taking that lock in the manager.
            drop(metadata);
            let expected_agent = guard.agent_kind.as_deref().zip(guard.agent_session_id.as_deref())
                .zip(guard.agent_pid.zip(guard.agent_started_at)).map(|((kind, id), (pid, at))| (kind, id, pid, at));
            service.manager.write_message_if_revision(&guard.session_id, guard.session_epoch, revision,
                expected_agent, data.as_bytes(), !submit && hold_body == Some(true), guard_deadline_ms)
        });
        let receiver = match result {
            Some(Ok(receiver)) => receiver,
            Some(Err(reason)) => return reject(&reason),
            None => return reject("unknown_session"),
        };
        match receiver.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(())) => Ok(MessageWriteResult { sent: true, reason: None }),
            Ok(Err(reason)) if matches!(reason.as_str(), "send_deadline" | "input_revision") => reject(&reason),
            // Queue admission happened: never imply a retry is safe.
            _ => Err("入力を書き込んだ可能性があります。再送せず、対象の状態を確認してください。".into()),
        }
    }).await
}

#[tauri::command(async)]
pub async fn verify_pane_message(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, guard: MessageSendGuard, text: String,
) -> Result<MessageVerification, String> {
    let service = state.livebrief_service.clone();
    crate::util::task::run_blocking("verify_pane_message", move || {
        let unchanged_input = || service.manager.intervention_observation(&guard.session_id)
            .is_some_and(|(epoch, revision, _)| epoch == guard.session_epoch && guard.input_revision.checked_add(2) == Some(revision));
        let result = delivery(&service, &guard, &text, unchanged_input());
        // A first record can appear while another input is already changing the tab.
        if guard.source.is_none() && result.confirmed && !unchanged_input() {
            return Ok(MessageVerification { confirmed: false, matched_event_id: None, queued: false, ..result });
        }
        Ok(result)
    }).await
}

// Without a prior byte offset, the adapter's fallback to the read time is not evidence.
fn input_stamp(path: &Path, event: &SemanticEventEnvelope, kind: &str) -> Option<i64> {
    let len = event.source_byte_end.checked_sub(event.source_byte_start)?;
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief.message_send", path).ok()?;
    if kind == "codex" && len > MAX_LINE_BYTES as u64 {
        // The viewer limit does not apply to the bounded metadata of a known event.
        let range = ByteRange { start: event.source_byte_start, end: event.source_byte_end };
        let row = archive_images::read_codex_row(&mut file, range).ok()??;
        let value: Value = serde_json::from_str(&row.text).ok()?;
        return super::adapter::parse_timestamp(value["timestamp"].as_str()?);
    }
    if len > MAX_BOOTSTRAP_BYTES { return None; }
    file.seek(SeekFrom::Start(event.source_byte_start)).ok()?;
    let mut raw = String::new();
    if file.take(len).read_to_string(&mut raw).ok()? as u64 != len { return None; }
    let value: Value = serde_json::from_str(&live_record(raw.lines().next()?)?).ok()?;
    if kind == "grok" {
        value.pointer("/params/_meta/agentTimestampMs").and_then(Value::as_i64)
            .or_else(|| value["timestamp"].as_i64()?.checked_mul(1000))
    } else {
        super::adapter::parse_timestamp(value["timestamp"].as_str()?)
    }
}

// Only verification may acquire an ID. Writing, including Enter, retains strict ownership checks.
fn first_process_input(service: &LiveBriefService, guard: &MessageSendGuard, text: &str) -> Option<String> {
    let (kind, pid) = guard.foreground.as_ref()?;
    let birth = guard.foreground_started_at.filter(|at| *at > 0)?;
    let sent_at = guard.first_record_after?;
    let id = &guard.session_id;
    let file = source_file_identity(service, id)?;
    let snapshot = observe(service, id).ok()??;
    let binding = &snapshot.brief.binding;
    let conversation = &binding.agent_session_id;
    if snapshot.brief.telemetry_health != "live" || snapshot.brief.service_epoch != service.service_epoch
        || binding.pty_generation != guard.session_epoch || binding.pty_session_id != *id
        || binding.agent_kind != *kind || conversation.is_empty()
        || guard.agent_kind.as_ref().is_some_and(|old| old != kind)
        || guard.agent_session_id.as_ref().is_some_and(|old| old != conversation) { return None; }
    let expected = message_text(text);
    let input = snapshot.events.iter().find(|event| event.occurred_at >= sent_at
        && accepted_input(&snapshot, event, expected.trim(), guard.codex_image_count))?;
    if input_stamp(&snapshot.cursor.path, input, kind)? != input.occurred_at
        || source_file_identity(service, id)? != file
        || sole_owner(service, kind, conversation).as_ref() != Some(id) { return None; }

    let identity = service.manager.trusted_agent_identity(id);
    if identity.as_ref().is_some_and(|owner| owner.session_epoch != guard.session_epoch
        || owner.kind != *kind || owner.session_id != *conversation || owner.agent_pid != *pid
        || owner.agent_started_at.checked_mul(1000) != Some(birth))
        || guard.agent_pid.is_some_and(|old| identity.as_ref().map(|owner| owner.agent_pid) != Some(old))
        || guard.agent_started_at.is_some_and(|old| identity.as_ref().map(|owner| owner.agent_started_at) != Some(old)) {
        return None;
    }
    let meta = service.metadata.get(id)?;
    (same_foreground(&meta, guard) && meta.agent_kind.as_ref() == Some(kind)
        && meta.agent_session_id.as_ref() == Some(conversation)).then(|| input.event_id.clone())
}

fn delivery(service: &LiveBriefService, guard: &MessageSendGuard, text: &str, unchanged_input: bool) -> MessageVerification {
    let mut queued = false;
    let matched = if guard.source.is_none() && guard.first_record_after.is_some()
        && guard.foreground.as_ref().is_some_and(|(kind, _)| first_process_receipt(kind, guard.agent_session_id.as_deref())) {
        unchanged_input.then(|| first_process_input(service, guard, text)).flatten()
    } else if ownership_conflict(service, guard) {
        None
    } else if let Some(fence) = &guard.source {
        let same_file = || source_file_identity(service, &guard.session_id).as_deref() == Some(fence.file_identity.as_str());
        let bound = unique_conversation(service, &fence.binding.agent_kind, &fence.binding.agent_session_id) && same_file();
        let mut matched = (bound && unchanged_input).then(|| observe(service, &guard.session_id).ok().flatten()
            .filter(|_| same_file())
            .and_then(|snapshot| matching_input(&snapshot, fence, text, guard.codex_image_count))).flatten();
        // The queue records name the text itself, so later typing does not retire them.
        if bound && matched.is_none() {
            let path = service.state.lock().ok()
                .and_then(|state| state.sessions.get(&guard.session_id).map(|snapshot| snapshot.cursor.path.clone()));
            match path.filter(|path| sha256_hex(path.to_string_lossy().as_bytes()) == fence.path_hash)
                .map_or(Queue::Absent, |path| queued_input(&path, fence, text)) {
                Queue::Delivered(id) => matched = Some(id),
                Queue::Waiting => queued = true,
                Queue::Absent => {}
            }
        }
        matched
    } else if unchanged_input {
        guard.first_record_after.zip(guard.agent_kind.as_deref()).zip(guard.agent_session_id.as_deref())
            .filter(|((_, kind), conversation)| unique_conversation(service, kind, conversation))
            .and_then(|((sent_at, kind), conversation)| first_record_input(&record_path(kind, conversation)?, kind, sent_at, text))
    } else {
        None
    };
    // A write can use the PTY probe before the monitor has seen the same CLI.
    let foreground_observed = guard.foreground.is_some()
        && service.metadata.get(&guard.session_id).is_some_and(|meta| same_foreground(&meta, guard));
    MessageVerification { confirmed: matched.is_some(), matched_event_id: matched, queued, foreground_observed }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::adapter::UserMessageKind;

    fn matching_input(snapshot: &SessionSnapshot, fence: &MessageSourceFence, text: &str) -> Option<String> {
        super::matching_input(snapshot, fence, text, None)
    }

    #[test]
    fn a_limit_older_than_the_record_window_cannot_authorize_a_resume() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("conversation.jsonl");
        let limit = "{\"type\":\"assistant\",\"isApiErrorMessage\":true,\"apiError\":\"usage_limit_reached\"}\n";
        let padding = "x".repeat(MAX_QUEUE_SCAN_BYTES as usize);
        let reply = "{\"type\":\"assistant\",\"message\":{\"model\":\"main\"}}\n";
        std::fs::write(&path, format!("{limit}{{\"type\":\"user\",\"text\":\"{padding}\"}}\n{reply}")).unwrap();
        assert_eq!(check_limit_record(&path), Err("limit_record_unavailable"));
        append(&path, limit);
        assert_eq!(check_limit_record(&path), Ok(()));
    }

    #[test]
    fn closing_a_usage_menu_rechecks_the_latest_limit_before_each_write() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("conversation.jsonl");
        let limit = "{\"type\":\"assistant\",\"isApiErrorMessage\":true,\"apiError\":\"usage_limit_reached\"}\n";
        let reply = "{\"type\":\"assistant\",\"message\":{\"model\":\"main\"}}\n";
        let request = "{\"type\":\"api-request\",\"querySource\":\"repl_main_thread\"}\n";
        let notices = concat!(
            "{\"type\":\"queue-operation\",\"operation\":\"enqueue\"}\n",
            "{\"type\":\"user\",\"isMeta\":true,\"origin\":{\"kind\":\"task-notification\"}}\n",
            "{\"type\":\"user\",\"message\":{\"content\":[{\"type\":\"tool_result\"}]}}\n",
            "{\"type\":\"assistant\",\"isSidechain\":true}\n",
            "{\"type\":\"assistant\",\"message\":{\"model\":\"<synthetic>\"}}\n",
            "{\"type\":\"api-request\",\"querySource\":\"subagent\"}\n"
        );
        assert_eq!(check_limit_record(&path), Err("limit_record_unavailable"));
        std::fs::write(&path, notices).unwrap();
        assert_eq!(check_limit_record(&path), Err("limit_record_unavailable"));
        for started in [reply, request] {
            // A manual menu on an ordinary conversation has no preceding limit.
            let offset = reply.len() as u64;
            std::fs::write(&path, reply).unwrap();
            assert_eq!(check_manual_menu(&path, offset), Ok(()));
            append(&path, notices);
            assert_eq!(check_manual_menu(&path, offset), Ok(()));
            append(&path, started);
            assert_eq!(check_manual_menu(&path, offset), Err("already_running"));

            std::fs::write(&path, format!("{reply}{limit}{notices}")).unwrap();
            assert_eq!(check_limit_record(&path), Ok(()));
            append(&path, started);
            assert_eq!(check_limit_record(&path), Err("already_running"));
            append(&path, limit);
            assert_eq!(check_limit_record(&path), Ok(()));
            append(&path, "{\"type\":\"api-request\"");
            assert_eq!(check_limit_record(&path), Err("limit_record_unavailable"));
        }
    }

    #[test]
    fn only_the_relevant_claude_stops_request_an_editor_check() {
        let mut seat = Seat::new(SeatKind::Limit, 10);
        for reset in [false, true] {
            seat.limit_reset = reset;
            assert_eq!(prompt_check(Some("claude"), Some(&seat)), Some(PromptCheck::Limit));
            assert_eq!(prompt_check(Some("codex"), Some(&seat)), None);
            assert_eq!(prompt_check(Some("claude-codex"), Some(&seat)), None);
        }
        seat.kind = SeatKind::Error;
        seat.error_reason = Some(SeatErrorReason::Api);
        assert_eq!(prompt_check(Some("claude"), Some(&seat)), None);
        for reason in [SeatErrorReason::ResultNotTaken, SeatErrorReason::ScheduleNotTaken] {
            seat.error_reason = Some(reason);
            assert_eq!(prompt_check(Some("claude"), Some(&seat)), Some(PromptCheck::Stalled));
        }
    }

    fn indexed_send_fixture(root: &Path) -> (LiveBriefService, PathBuf, SessionSnapshot) {
        let manager = Arc::new(SessionManager::new());
        let store = crate::pty::monitor::new_metadata_store();
        let service = LiveBriefService::new(manager.clone(), store.clone());
        manager.install_fixture_owner("target", 11, Duration::from_secs(60), store);
        let id = Uuid::new_v4().to_string();
        let mappings = mapping_dir().unwrap();
        std::fs::create_dir_all(&mappings).unwrap();
        std::fs::write(mappings.join("target.txt"), format!("codex:{id}")).unwrap();
        let path = root.join(format!("rollout-{id}.jsonl"));
        let body: String = (0..1024).map(|n| format!("{{\"id\":\"{n}\"}}\n")).collect();
        std::fs::write(&path, body).unwrap();
        missing_transcripts().lock().unwrap().paths.insert(
            ("codex".into(), id), (path.clone(), Instant::now()),
        );
        service.refresh_all();
        let prior = service.state.lock().unwrap().sessions["target"].clone();
        assert_eq!(prior.brief.telemetry_health, "live");
        assert_eq!(prior.adapter.native_ids_for_test().index_stamp().1, 1);
        let tail: String = (1024..2049).map(|n| format!("{{\"id\":\"{n}\"}}\n")).collect();
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(&path).unwrap().write_all(tail.as_bytes()).unwrap();
        (service, path, prior)
    }

    fn refresh_indexed(service: &LiveBriefService) -> SessionSnapshot {
        service.state.lock().unwrap().last_refresh_finished_at = None;
        service.refresh_all();
        service.state.lock().unwrap().sessions["target"].clone()
    }

    #[test]
    fn read_only_spill_keeps_livebrief_live_and_ids_exact() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, path, prior) = indexed_send_fixture(dir.path());
        prior.adapter.native_ids_for_test().set_query_only(true);
        let accepted = refresh_indexed(&service);
        eprintln!("after failed write: health={}, revision={}, pending={}",
            accepted.brief.telemetry_health, accepted.brief.binding.source_revision,
            accepted.adapter.buffered_native_ids().0);
        assert_eq!(accepted.brief.telemetry_health, "live");
        assert_eq!(accepted.brief.binding.source_revision, 2049);
        assert_eq!(accepted.adapter.buffered_native_ids().0, 1025);
        assert_eq!(accepted.adapter.native_ids_for_test().index_stamp().1, 1);

        // One ID in SQLite, two in memory (including the boundary), one new.
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new().append(true).open(path).unwrap();
        for id in [0, 1024, 2047, 2049, 2049] {
            writeln!(file, r#"{{"id":"{id}","timestamp":"2026-12-01T12:00:00Z","type":"event_msg","payload":{{"type":"user_message","message":"input-{id}"}}}}"#).unwrap();
        }
        let observed = observe(&service, "target").unwrap().unwrap();
        assert_eq!(observed.events.len(), 1);
        assert!(matches!(&observed.events[0].kind,
            SemanticEventKind::UserMessage { text, .. } if text == "input-2049"));
        let next = refresh_indexed(&service);
        assert_eq!(next.brief.telemetry_health, "live");
        assert_eq!(next.events, observed.events);
        assert_eq!(next.adapter.buffered_native_ids().0, 1026);
    }

    #[test]
    fn discarded_observation_and_refresh_do_not_advance_or_fork_the_index() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, path, prior) = indexed_send_fixture(dir.path());
        let ids = prior.adapter.native_ids_for_test();
        let (database, initial) = ids.index_stamp();
        let observation = observe(&service, "target").unwrap().unwrap();
        let after_observe = ids.index_stamp().1;
        let binding = &prior.brief.binding;
        let update = refresh_bound_transcript(
            Some(&prior), binding, "codex", &binding.agent_session_id, &service.service_epoch,
            &mut TranscriptHistory::default(), |_, _| Some(path.clone()),
        ).unwrap();
        let after_refresh = ids.index_stamp().1;
        let accepted = refresh_indexed(&service);
        let (current, latest) = accepted.adapter.native_ids_for_test().index_stamp();
        eprintln!("latest: {initial} -> {after_observe} -> {after_refresh} -> {latest}, same DB: {}",
            current == database);
        assert_eq!((after_observe, after_refresh), (initial, initial));
        for discarded in [observation, update] {
            assert_eq!(discarded.brief.binding.source_revision, 2049);
            assert_eq!(discarded.adapter.buffered_native_ids().0, 1025);
        }
        assert_eq!(current, database);
        assert_eq!(latest, initial + 1);
        assert_eq!(accepted.brief.binding.source_revision, 2049);
        assert!(accepted.adapter.buffered_native_ids().0 < 1024);
    }

    fn picture() -> (SessionSnapshot, MessageSourceFence) {
        let binding = LiveBinding { pty_session_id: "target".into(), agent_session_id: "conversation".into(),
            agent_kind: "codex".into(), pty_instance_id: "pty-3".into(), pty_generation: 3,
            source_revision: 1, pty_input_revision: 7 };
        let mut snapshot = unavailable_snapshot(binding.clone(), "live", "service");
        snapshot.cursor.path = PathBuf::from("fixture.jsonl");
        let fence = MessageSourceFence { binding, service_epoch: "service".into(),
            path_hash: sha256_hex(b"fixture.jsonl"), stream_generation: 0, read_offset: 100, file_identity: "fixture".into() };
        (snapshot, fence)
    }

    fn user(id: &str, revision: u64, start: u64, text: &str) -> SemanticEventEnvelope {
        SemanticEventEnvelope { event_id: id.into(), source_revision: revision, occurred_at: 1,
            source_byte_start: start, source_byte_end: start + 10,
            kind: SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: text.into(), digest: sha256_hex(text.as_bytes()) } }
    }

    fn claude_picture() -> (SessionSnapshot, MessageSourceFence) {
        let (mut snapshot, mut fence) = picture();
        snapshot.brief.binding.agent_kind = "claude".into();
        fence.binding.agent_kind = "claude".into();
        snapshot.adapter = AgentAdapter::new("claude").unwrap();
        (snapshot, fence)
    }

    fn queue_record(snapshot: &mut SessionSnapshot, id: &str, revision: u64, start: u64, mut value: serde_json::Value) {
        value["uuid"] = serde_json::json!(id);
        let events = snapshot.adapter.decode_record(&value.to_string(),
            ByteRange { start, end: start + 10 }, revision).unwrap();
        assert!(events.is_empty(), "enqueue must not become a conversation event");
    }

    fn enqueue(text: &str) -> serde_json::Value {
        serde_json::json!({"type":"queue-operation","operation":"enqueue","content":text})
    }

    #[test]
    fn l6_enqueue_alone_does_not_confirm_delivery() {
        let (mut snapshot, fence) = claude_picture();
        queue_record(&mut snapshot, "queued", 2, 100, enqueue("operator text"));
        assert_eq!(matching_input(&snapshot, &fence, "operator text"), None);
        snapshot.events.push_back(user("delivered", 3, 110, "operator text"));
        assert_eq!(matching_input(&snapshot, &fence, "operator text").as_deref(), Some("delivered"));
    }


    #[test]
    fn human_enqueue_requires_a_later_user_event_to_confirm() {
        for provider in ["claude", "claude-codex"] {
            let (mut snapshot, mut fence) = claude_picture();
            snapshot.brief.binding.agent_kind = provider.into();
            fence.binding.agent_kind = provider.into();
            snapshot.adapter = AgentAdapter::new(provider).unwrap();
            queue_record(&mut snapshot, "new", 2, 100, enqueue("日本語の依頼\n二行目"));
            assert!(snapshot.events.is_empty());
            assert_eq!(matching_input(&snapshot, &fence, "日本語の依頼\n二行目"), None);
            snapshot.events.push_back(user("delivered", 3, 110, "日本語の依頼\n二行目"));
            assert_eq!(matching_input(&snapshot, &fence, "\u{1b}[200~日本語の依頼\n二行目\u{1b}[201~"), Some("delivered".into()));
            assert_eq!(matching_input(&snapshot, &fence, "日本語の依頼\u{1b}[13;2u二行目"), Some("delivered".into()));
        }
    }

    #[test]
    fn claude_long_paste_confirms_the_complete_user_event() {
        for provider in ["claude", "claude-codex"] {
            for body in ["一行目\n二行目\n\n四行目".to_string(), "文".repeat(900), "a\r\nb\r\nc\r\nd".into()] {
                let (mut snapshot, mut fence) = claude_picture();
                snapshot.brief.binding.agent_kind = provider.into();
                fence.binding.agent_kind = provider.into();
                snapshot.adapter = AgentAdapter::new(provider).unwrap();
                let recorded = format!("\n\n<pasted_content id=\"a1\">\n{body}\n</pasted_content id=\"a1\">\n");
                let record = serde_json::json!({"type":"user","uuid":"pasted",
                    "message":{"role":"user","content":recorded}});
                snapshot.events.extend(snapshot.adapter.decode_record(&record.to_string(),
                    ByteRange { start: 100, end: 4000 }, 2).unwrap());
                let delivered = snapshot.events.back().unwrap();
                assert!(matches!(&delivered.kind, SemanticEventKind::UserMessage { text, .. } if text == recorded.trim()));
                let input = format!("\u{1b}[200~{body}\u{1b}[201~").replace("\r\n", "\n");
                assert_eq!(matching_input(&snapshot, &fence, &input).as_ref(), Some(&delivered.event_id));
                assert_eq!(matching_input(&snapshot, &fence, &format!("{body}!")), None);
            }
        }
    }

    #[test]
    fn paste_receipts_require_an_intact_claude_wrapper_after_the_fence() {
        let (mut snapshot, fence) = claude_picture();
        let wrapped = "<pasted_content id=\"a\">\nOne\n\ntwo  three\n</pasted_content id=\"a\">";
        let body = "One\n\ntwo  three";
        snapshot.events.push_back(user("old", 1, 100, wrapped));
        snapshot.events.push_back(user("partial", 2, 90, wrapped));
        for invalid in [wrapped.replace("</pasted_content id=\"a", "</pasted_content id=\"b"),
            wrapped.replace("\"a\"", "\"\""), format!("prefix {wrapped}"), format!("{wrapped} suffix"),
            format!("[Image #1] {wrapped}"), wrapped.replace("One", "one"),
            wrapped.replace("\n\n", "\n"), wrapped.replace("  ", " ")] {
            snapshot.events.push_back(user("other", 3, 110, &invalid));
        }
        assert_eq!(matching_input(&snapshot, &fence, body), None);
        let (mut other, other_fence) = picture();
        other.events.push_back(user("literal", 2, 100, wrapped));
        assert_eq!(matching_input(&other, &other_fence, body), None);
        assert_eq!(matching_input(&other, &other_fence, wrapped).as_deref(), Some("literal"));
    }

    #[test]
    fn repeated_delivery_needs_both_a_new_revision_and_a_record_after_the_fence() {
        let (mut snapshot, fence) = claude_picture();
        snapshot.events.push_back(user("old", 1, 10, "repeat"));
        snapshot.events.push_back(user("old-revision", 1, 100, "repeat"));
        snapshot.events.push_back(user("partial-before-send", 2, 90, "repeat"));
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
        snapshot.events.push_back(user("new", 3, 110, "repeat"));
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), Some("new".into()));
    }

    #[test]
    fn native_enqueues_without_ids_are_not_delivery_across_send_fences() {
        let (mut snapshot, mut fence) = claude_picture();
        let raw = enqueue("repeat").to_string();
        assert!(snapshot.adapter.decode_record(&raw, ByteRange { start: 100, end: 150 }, 2).unwrap().is_empty());
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
        fence.binding.source_revision = 2; fence.read_offset = 150;
        assert!(snapshot.adapter.decode_record(&raw, ByteRange { start: 150, end: 200 }, 3).unwrap().is_empty());
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
    }

    #[test]
    fn missing_different_or_removed_enqueue_does_not_confirm() {
        let (mut snapshot, fence) = claude_picture();
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
        queue_record(&mut snapshot, "other", 2, 100, enqueue("REPEAT"));
        queue_record(&mut snapshot, "space", 3, 110, enqueue("re peat"));
        let mut removal = enqueue("repeat"); removal["operation"] = serde_json::json!("remove");
        queue_record(&mut snapshot, "removed", 4, 120, removal);
        let mut dequeue = enqueue("repeat"); dequeue["operation"] = serde_json::json!("dequeue");
        queue_record(&mut snapshot, "dequeue", 5, 130, dequeue);
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
    }

    #[test]
    fn notification_meta_peer_and_sidechain_enqueues_cannot_confirm_input() {
        for excluded in 0..9 {
            let (mut snapshot, fence) = claude_picture();
            let mut value = enqueue("repeat");
            match excluded {
                0 => value["commandMode"] = serde_json::json!("task-notification"),
                1 => value["isMeta"] = serde_json::json!(true),
                2 => value["origin"] = serde_json::json!({"kind":"peer"}),
                3 => value["isSidechain"] = serde_json::json!(true),
                4 => value["reminderId"] = serde_json::json!("reminder"),
                5 => value["content"] = serde_json::json!("<task-notification>repeat</task-notification>"),
                6 => value["content"] = serde_json::json!("<agent-message>repeat</agent-message>"),
                7 => value["content"] = serde_json::json!("<peer-message>repeat</peer-message>"),
                _ => value["content"] = serde_json::json!("<system-reminder>repeat</system-reminder>"),
            }
            let text = value["content"].as_str().unwrap().to_string();
            queue_record(&mut snapshot, "machine", 2, 100, value);
            assert_eq!(matching_input(&snapshot, &fence, &text), None, "excluded {excluded}");
        }
    }

    #[test]
    fn delivery_keeps_source_identity_and_other_provider_enqueues_do_not_confirm() {
        let (mut snapshot, fence) = claude_picture();
        snapshot.events.push_back(user("delivered", 2, 100, "repeat"));
        for change in 0..9 {
            let mut other = snapshot.clone();
            match change {
                0 => other.brief.binding.pty_session_id = "other-tab".into(),
                1 => other.brief.binding.agent_session_id = "other-conversation".into(),
                2 => other.brief.binding.pty_generation += 1,
                3 => other.brief.service_epoch = "new-service".into(),
                4 => other.cursor.stream_generation += 1,
                5 => other.cursor.path = PathBuf::from("replacement.jsonl"),
                6 => other.brief.binding.pty_instance_id = "other-instance".into(),
                7 => other.brief.binding.agent_kind = "codex".into(),
                _ => other.brief.telemetry_health = "unavailable".into(),
            }
            assert_eq!(matching_input(&other, &fence, "repeat"), None, "changed {change}");
        }
        for provider in ["codex", "grok"] {
            let mut other = snapshot.clone();
            other.events.clear();
            other.adapter = AgentAdapter::new(provider).unwrap();
            queue_record(&mut other, "other-provider", 2, 100, enqueue("repeat"));
            assert_eq!(matching_input(&other, &fence, "repeat"), None);
        }
    }

    #[test]
    fn codex_image_receipt_matches_the_full_prompt_after_refresh() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, path, _) = indexed_send_fixture(dir.path());
        let before = refresh_indexed(&service);
        let fence = MessageSourceFence {
            binding: before.brief.binding.clone(), service_epoch: before.brief.service_epoch.clone(),
            stream_generation: before.cursor.stream_generation, read_offset: before.cursor.read_offset,
            path_hash: sha256_hex(path.to_string_lossy().as_bytes()),
            file_identity: source_file_identity(&service, "target").unwrap(),
        };
        let value = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[
            {"type":"input_text","text":"<image name=[Image #1] path=/tmp/example.png>"},
            {"type":"input_image","image_url":format!("data:image/png;base64,{}", "A".repeat(MAX_LINE_BYTES+128))},
            {"type":"input_text","text":"</image>"}, {"type":"input_text","text":"look here"}]}});
        writeln!(std::fs::OpenOptions::new().append(true).open(path).unwrap(), "{value}").unwrap();
        refresh_indexed(&service);
        let observed = observe(&service, "target").unwrap().unwrap();
        assert!(matching_input(&observed, &fence, "look here").is_some());
        assert!(matching_input(&observed, &fence, "look").is_none());
    }

    #[test]
    fn first_codex_image_over_viewer_limit_confirms_from_the_recorded_time() {
        use std::io::Write;
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, path, prior) = indexed_send_fixture(dir.path());
        let binding = &prior.brief.binding;
        let sent_at = unix_ms();
        let mut guard: MessageSendGuard = serde_json::from_value(serde_json::json!({
            "sessionId":"target","sessionEpoch":binding.pty_generation,"sessionRevision":0,
            "strictRevision":false,"inputRevision":0,"agentMessage":true,"codexImageCount":1,
            "foreground":["codex",77],"foregroundStartedAt":1000,"firstRecordAfter":sent_at,
        })).unwrap();
        let mut file = std::fs::OpenOptions::new().append(true).open(&path).unwrap();
        file.write_all(br#"{"type":"event_msg","payload":{"type":"user_message","message":"look","images":["data:image/png;base64,"#).unwrap();
        let block = vec![b'A'; archive_scan::BLOCK];
        for _ in 0..=archive_images::MAX_IMAGE_LINE / block.len() as u64 { file.write_all(&block).unwrap(); }
        let timestamp = chrono::DateTime::from_timestamp_millis(sent_at + 1).unwrap().to_rfc3339();
        writeln!(file, r#""]}},"timestamp":"{timestamp}"}}"#).unwrap();
        let snapshot = refresh_indexed(&service);
        assert_eq!(snapshot.events.len(), 1);
        let event = &snapshot.events[0];
        assert!(event.source_byte_end - event.source_byte_start > archive_images::MAX_IMAGE_LINE);
        let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
        meta.session_epoch = binding.pty_generation;
        meta.live_agent_kind = Some("codex".into());
        meta.agent_pid = Some(77);
        meta.agent_started_at = Some(1000);
        meta.agent_kind = Some("codex".into());
        meta.agent_session_id = Some(binding.agent_session_id.clone());
        service.metadata.insert("target".into(), meta);
        let sent = "look\n/tmp/picture.png";
        assert_eq!(delivery(&service, &guard, sent, true).matched_event_id.as_ref(), Some(&event.event_id));
        guard.codex_image_count = Some(2);
        assert!(!delivery(&service, &guard, "look\n/tmp/a.png\n/tmp/b.png", true).confirmed);
        guard.codex_image_count = Some(1);
        guard.first_record_after = Some(sent_at + 2);
        assert!(!delivery(&service, &guard, sent, true).confirmed);
    }

    #[test]
    fn codex_large_images_confirm_before_refresh_with_exact_caption_and_count() {
        use serde_json::json;
        for (count, caption, recorded) in [
            (1, "look here", "look here"), (3, "look here", "look here"),
            (1, "", "[Image #1]"), (3, "", "[Image #2] [Image #3][Image #4]"),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let _home = crate::unit_test_dirs::fixture_home(&dir);
            let (service, path, _) = indexed_send_fixture(dir.path());
            let before = refresh_indexed(&service);
            let binding = &before.brief.binding;
            let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
            meta.agent_kind = Some("codex".into());
            meta.agent_session_id = Some(binding.agent_session_id.clone());
            service.metadata.insert("target".into(), meta);
            let guard: MessageSendGuard = serde_json::from_value(json!({
                "sessionId":"target","sessionEpoch":binding.pty_generation,"sessionRevision":0,
                "strictRevision":false,"inputRevision":0,"agentMessage":true,
                "agentKind":"codex","agentSessionId":binding.agent_session_id,
                "source":MessageSourceFence {
                    binding: binding.clone(), service_epoch: before.brief.service_epoch.clone(),
                    stream_generation: before.cursor.stream_generation, read_offset: before.cursor.read_offset,
                    path_hash: sha256_hex(path.to_string_lossy().as_bytes()),
                    file_identity: source_file_identity(&service, "target").unwrap(),
                }
            })).unwrap();
            let mut sent = String::from(caption);
            let mut content = Vec::new();
            for i in 1..=count {
                if !sent.is_empty() { sent.push('\n'); }
                sent.push_str(&format!("/tmp/sample{i}.png"));
                content.extend([
                    json!({"type":"input_text","text":format!("<image name=[Image #{i}] path=/tmp/sample{i}.png>")}),
                    json!({"type":"input_image","image_url":format!("data:image/png;base64,{}", "A".repeat(MAX_LINE_BYTES/count+128))}),
                    json!({"type":"input_text","text":"</image>"}),
                ]);
            }
            content.push(json!({"type":"input_text","text":recorded}));
            append(&path, &format!("{}\n", json!({"type":"turn_context","payload":{"turn_id":"turn"}})));
            if count == 3 && !caption.is_empty() {
                append(&path, &format!("{}\n", json!({"type":"event_msg","payload":{"type":"user_message","message":"look here"}})));
            }
            let value = json!({"type":"response_item","timestamp":"2026-12-01T00:00:00Z",
                "payload":{"type":"message","role":"user","content":content}});
            append(&path, &value.to_string());
            assert!(!delivery(&service, &guard, &sent, true).confirmed, "missing LF");
            append(&path, "\r\n");
            let result = delivery(&service, &guard, &sent, true);
            assert!(result.confirmed && !result.queued, "{count} images");
            assert!(!delivery(&service, &guard, &sent, false).confirmed, "more input");
            let observed = observe(&service, "target").unwrap().unwrap();
            let fence = guard.source.as_ref().unwrap();
            assert_eq!(observed.cursor.committed_offset, path.metadata().unwrap().len());
            assert_eq!(observed.events.len(), 1);
            assert_eq!(matching_input(&observed, fence, &sent), result.matched_event_id);
            let other = if caption.is_empty() { format!("look\n{sent}") } else { sent.replace("here", "there") };
            assert_eq!(matching_input(&observed, fence, &other), None);
            assert_eq!(matching_input(&observed, fence, &format!("{sent}\n/tmp/extra.png")), None);
            let mut late = fence.clone();
            late.read_offset = observed.events[0].source_byte_start + 1;
            assert_eq!(matching_input(&observed, &late, &sent), None);
            assert_eq!(service.state.lock().unwrap().sessions["target"].cursor.read_offset, before.cursor.read_offset);
            let refreshed = refresh_indexed(&service);
            assert_eq!(matching_input(&refreshed, fence, &sent), result.matched_event_id);
            if count == 1 {
                let event = &refreshed.events[0];
                assert_eq!(input_stamp(&path, event, "codex"), Some(event.occurred_at));
            }
        }
    }

    #[test]
    fn codex_image_only_events_confirm_the_matching_number_of_paths() {
        for (count, message) in [(1, "[Image #1]"), (3, "[Image #2] [Image #3][Image #4]")] {
            let (mut snapshot, fence) = picture();
            let paths: Vec<_> = (0..count).map(|i| format!("/tmp/picture{i}.png")).collect();
            let record = serde_json::json!({"type":"event_msg","payload":{
                "type":"user_message","message":message,"local_images":paths}});
            snapshot.events.extend(snapshot.adapter.decode_record(&record.to_string(),
                ByteRange { start: 100, end: 200 }, 2).unwrap());
            let sent = paths.join("\n");
            assert_eq!(snapshot.events.len(), 1);
            assert!(matches!(&snapshot.events[0].kind, SemanticEventKind::UserMessage { text, .. } if text.is_empty()));
            assert!(matching_input(&snapshot, &fence, &sent).is_some());
            assert_eq!(matching_input(&snapshot, &fence, &format!("{sent}\n/tmp/extra.png")), None);
        }
    }

    #[test]
    fn codex_large_observation_still_rejects_oversized_text_and_malformed_rows() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, path, _) = indexed_send_fixture(dir.path());
        refresh_indexed(&service);
        let text = "x".repeat(MAX_SEND_TAIL_BYTES as usize);
        append(&path, &format!("{}\n", serde_json::json!({"type":"event_msg",
            "payload":{"type":"user_message","message":text}})));
        assert!(observe(&service, "target").is_err());

        let row = serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user",
            "content":[{"type":"input_image","image_url":format!("data:image/png;base64,{text}")},
            {"type":"input_text","text":"look"}]}});
        refresh_indexed(&service);
        append(&path, &format!("bad record\n{row}\n"));
        assert!(observe(&service, "target").is_err());
    }

    #[test]
    fn c1b_codex_marker_only_user_messages_can_confirm_a_send() {
        for text in ["# Codex CLI\nExplain this heading", "# AGENTS.md instructions\nExplain the format",
            "<plan_mode> explain this tag"] {
            for event_form in [false, true] {
                let (mut snapshot, fence) = picture();
                let record = if event_form {
                    serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":text}})
                } else {
                    serde_json::json!({"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":text}]}})
                };
                snapshot.events.extend(snapshot.adapter.decode_record(&record.to_string(),
                    ByteRange { start: 100, end: 200 }, 2).unwrap());
                assert!(matching_input(&snapshot, &fence, text).is_some(), "{text}");
            }
        }
    }

    #[test]
    fn repeated_text_needs_a_new_user_occurrence_after_the_fence() {
        let (mut snapshot, fence) = picture();
        snapshot.events.push_back(user("old", 1, 10, "repeat"));
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
        snapshot.events.push_back(user("new", 2, 100, "repeat"));
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), Some("new".into()));
    }

    #[test]
    fn unrelated_output_partial_old_lines_and_case_changes_are_not_acceptance() {
        let (mut snapshot, fence) = picture();
        snapshot.events.push_back(user("partial-before-send", 2, 90, "repeat"));
        snapshot.events.push_back(user("different-case", 3, 110, "REPEAT"));
        snapshot.events.push_back(SemanticEventEnvelope { event_id: "output".into(), source_revision: 4,
            occurred_at: 2, source_byte_start: 120, source_byte_end: 130,
            kind: SemanticEventKind::AgentMessage { text: "repeat".into() } });
        assert_eq!(matching_input(&snapshot, &fence, "repeat"), None);
    }

    #[test]
    fn confirmation_does_not_cross_tabs_conversations_process_or_source_epochs() {
        let (mut snapshot, fence) = picture();
        snapshot.events.push_back(user("new", 2, 100, "repeat"));
        for change in 0..6 {
            let mut other = snapshot.clone();
            match change {
                0 => other.brief.binding.pty_session_id = "other-tab".into(),
                1 => other.brief.binding.agent_session_id = "other-conversation".into(),
                2 => other.brief.binding.pty_generation += 1,
                3 => other.brief.service_epoch = "new-service".into(),
                4 => other.cursor.stream_generation += 1,
                _ => other.cursor.path = PathBuf::from("replacement.jsonl"),
            }
            assert_eq!(matching_input(&other, &fence, "repeat"), None);
        }
    }

    #[test]
    fn existing_composer_input_shapes_match_the_actual_user_text() {
        let (mut snapshot, fence) = picture();
        snapshot.events.push_back(user("new", 2, 100, "日本語の依頼\n二行目"));
        assert!(matching_input(&snapshot, &fence, "\u{1b}[200~日本語の依頼\n二行目\u{1b}[201~").is_some());
        assert!(matching_input(&snapshot, &fence, "日本語の依頼\u{1b}[13;2u二行目").is_some());
    }

    #[test]
    fn foreground_requires_a_process_in_this_pty_even_before_the_first_conversation() {
        let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
        meta.session_epoch = 5;
        for kind in ["codex", "claude", "claude-codex", "grok"] {
            meta.agent_kind = Some(kind.into());
            meta.live_agent_kind = None;
            meta.agent_pid = None;
            assert_eq!(foreground_agent(&meta, 5), None);
            meta.live_agent_kind = Some(kind.into());
            assert_eq!(foreground_agent(&meta, 5), None);
            meta.agent_pid = Some(42);
            assert_eq!(foreground_agent(&meta, 5), Some((kind.to_string(), 42)));
            assert_eq!(foreground_agent(&meta, 6), None);
        }
    }

    #[test]
    fn a_send_probe_is_not_a_monitor_observation_of_the_target_process() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, mut guard, path) = unsent_conversation("claude", &dir);
        let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
        meta.session_epoch = guard.session_epoch;
        meta.agent_kind = guard.agent_kind.take();
        meta.agent_session_id = guard.agent_session_id.take();
        meta.live_agent_kind = meta.agent_kind.clone();
        meta.agent_pid = guard.agent_pid.take();
        meta.agent_started_at = guard.agent_started_at.take().map(|at| at * 1000);
        guard.foreground = foreground_agent(&meta, guard.session_epoch);
        guard.foreground_started_at = meta.agent_started_at;
        let verify = |guard: &MessageSendGuard| delivery(&service, guard, "first", true);
        assert_eq!(serde_json::to_value(verify(&guard)).unwrap()["foregroundObserved"], false);
        service.metadata.insert("target".into(), meta);
        assert_eq!(refresh_indexed(&service).brief.telemetry_detail.as_deref(), Some("recordNotFound"));
        let waiting = verify(&guard);
        assert!(!waiting.confirmed);
        assert_eq!(serde_json::to_value(waiting).unwrap()["foregroundObserved"], true);
        std::fs::write(path, typed(guard.first_record_after.unwrap() + 1, "first")).unwrap();
        refresh_indexed(&service);
        assert!(verify(&guard).confirmed, "the first refresh after creation must suffice");
        guard.foreground_started_at = Some(2000);
        assert!(!verify(&guard).foreground_observed, "reused PID");
    }

    #[test]
    fn each_write_rechecks_the_monitored_pid_and_birth_even_before_a_conversation() {
        for kind in ["codex", "claude", "claude-codex", "grok"] {
            let mut guard: MessageSendGuard = serde_json::from_value(serde_json::json!({
                "sessionId":"target", "sessionEpoch":5, "sessionRevision":0, "strictRevision":false,
                "inputRevision":0, "agentMessage":true, "requireForeground":true,
                "foreground":[kind,42], "foregroundStartedAt":7000,
            })).unwrap();
            let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
            meta.session_epoch = 5;
            meta.live_agent_kind = Some(kind.into());
            meta.agent_pid = Some(42);
            meta.agent_started_at = Some(7000);
            let read = |birth| live_process(foreground_agent(&meta, 5).zip(meta.agent_started_at),
                5, None, || panic!("the cached PID needs only a liveness check"), |pid| {
                    assert_eq!(pid, 42);
                    birth
                });
            assert!(same_foreground(&meta, &guard));
            assert!(process_matches_guard(&guard, || read(Some(7))), "body");
            assert!(!process_matches_guard(&guard, || read(None)), "exited before Enter");
            assert!(!process_matches_guard(&guard, || read(Some(8))), "PID reused");
            assert!(!process_matches_guard(&guard, || Some(((kind.into(), 43), 7000))), "different child");
            guard.foreground = None;
            guard.foreground_started_at = None;
            assert!(!process_matches_guard(&guard, || None), "the launcher left a shell");
            guard.require_foreground = false;
            assert!(process_matches_guard(&guard, || None), "explicit shell after exit");
        }
    }

    #[test]
    fn the_pty_probe_can_precede_the_first_monitor_pass() {
        let process = (("codex".to_string(), 42), 7000);
        let read = |birth| live_process(None, 5, None, || Some(process.clone()), |pid| {
            assert_eq!(pid, 42);
            birth
        });
        assert_eq!(read(Some(7)), Some(process.clone()));
        assert_eq!(read(None), None, "exited during discovery");
        assert_eq!(read(Some(8)), None, "replaced during discovery");
        assert_eq!(live_process(None, 5, None, || None, |_| panic!("no PID")), None);
    }

    #[test]
    fn only_a_live_hook_from_this_pty_can_cover_a_missing_parent_chain() {
        let mut hook = crate::pty::manager::TrustedAgentIdentity {
            session_epoch: 5, kind: "claude".into(), session_id: "current".into(),
            agent_pid: 42, agent_started_at: 7, from_hook: true,
        };
        let read = |identity: &crate::pty::manager::TrustedAgentIdentity, birth| {
            live_process(None, 5, Some(identity), || None, |_| birth)
        };
        assert_eq!(read(&hook, Some(7)), Some((("claude".into(), 42), 7000)));
        assert_eq!(current_owner(None, Some(&hook)), (Some("claude".into()), Some("current".into())));
        assert_eq!(read(&hook, None), None);
        assert_eq!(read(&hook, Some(8)), None);
        hook.session_epoch = 4;
        assert_eq!(read(&hook, Some(7)), None);
        hook.session_epoch = 5;
        hook.from_hook = false;
        assert_eq!(read(&hook, Some(7)), None);
        assert_eq!(current_owner(None, Some(&hook)), (None, None));
    }

    #[test]
    fn pending_questions_and_approvals_block_without_caller_expectations() {
        for kind in [AttentionKind::Input, AttentionKind::Approval] {
            let mut view = SessionView::new("target"); view.attention.kind = kind;
            assert_eq!(view_conflict(&view, None), Some("pending_prompt"));
        }
    }

    #[test]
    fn codex_output_paths_stay_in_the_caption_even_next_to_an_attachment() {
        let (mut snapshot, fence) = picture();
        let text = "export to\nD:/out/chart.png";
        snapshot.events.push_back(user("literal", 2, 100, text));
        assert_eq!(super::matching_input(&snapshot, &fence, text, Some(0)).as_deref(), Some("literal"));
        assert_eq!(super::matching_input(&snapshot, &fence, text, Some(1)), None);
        let mixed = format!("{text}\n/tmp/input.png");
        snapshot.events.clear();
        snapshot.events.push_back(user("mixed", 2, 100, &format!("{text} [Image #4]")));
        assert_eq!(super::matching_input(&snapshot, &fence, &mixed, Some(1)).as_deref(), Some("mixed"));
        assert_eq!(super::matching_input(&snapshot, &fence, &mixed, Some(2)), None);
        assert!(!accepts_recorded("[Image #4]", text, "codex", Some(0), None));
        assert!(!accepts_recorded(text, text, "codex", Some(2), None));
    }

    #[test]
    fn codex_requires_the_original_caption_and_one_distinct_trailing_marker_per_path() {
        let (mut snapshot, fence) = picture();
        let one = "look\u{1b}[13;2uD:\\shots\\one.png";
        let three = "look\nagain\nD:\\one.png\n/tmp/b.jpg\n/tmp/c.webp";
        for (sent, recorded, expected) in [
            (one, "look[Image #9]", true),
            (one, "look [Image #9]", true),
            (three, "look\nagain\n[Image #2] [Image #3][Image #4]", true),
            ("/tmp/a.png", "[Image #1]", true),
            (one, "look\nD:\\shots\\one.png", false),
            (one, "look", false),
            (one, "look [Image #2] [Image #3]", false),
            (one, "look [Image #2] more", false),
            (one, "other [Image #2]", false),
            (three, "look\nagain [Image #2] [Image #3]", false),
            (three, "look\nagain [Image #2] [Image #2] [Image #3]", false),
        ] {
            snapshot.events.clear();
            snapshot.events.push_back(user("image", 2, 100, recorded));
            assert_eq!(matching_input(&snapshot, &fence, sent).is_some(), expected, "{recorded:?}");
        }
    }

    #[test]
    fn image_paths_match_the_same_number_of_image_markers() {
        for provider in ["claude", "claude-codex"] {
            let (mut snapshot, mut fence) = claude_picture();
            snapshot.brief.binding.agent_kind = provider.into();
            fence.binding.agent_kind = provider.into();
            let one = "D:\\shots\\one.png";
            let two = r"\\host\share\two.JPG";
            let cases = [
                (format!("look\n{one}"), "[Image #3] look", true),
                (format!("look\n{one}\n{two}"), "[Image #1] [Image #2] look", true),
                (format!("\u{1b}[200~look\nagain\n/tmp/a.webp\u{1b}[201~"), "[Image #1] look\nagain", true),
                (one.to_string(), "[Image #1]", true),
                (format!("a\nb\n{one}"), "[Image #1] <pasted_content id=\"a\">\na\nb\n</pasted_content id=\"a\">", true),
                (format!("look\n{one}\n{two}"), "[Image #1] look", false),
                (format!("look\n{one}"), "[Image #1] [Image #2] look", false),
                (format!("look\n{one}"), "[Image #1] look!", false),
                (format!("look\n{one}"), "look", false),
                (format!("look\n{one}"), "[Image #] look", false),
                ("look\nshots/one.png".to_string(), "[Image #1] look", false),
                ("look".to_string(), "[Image #1] look", false),
            ];
            for (sent, recorded, expected) in cases {
                snapshot.events.clear();
                snapshot.events.push_back(user("image", 2, 100, recorded));
                assert_eq!(matching_input(&snapshot, &fence, &sent).is_some(), expected, "{provider} {sent:?} {recorded:?}");
            }
        }
        let (mut other, other_fence) = picture();
        other.events.push_back(user("image", 2, 100, "[Image #1] look"));
        assert_eq!(matching_input(&other, &other_fence, "look\n/tmp/a.png"), None);
    }

    #[test]
    fn a_queued_message_is_reported_as_queued_until_it_is_withdrawn() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.jsonl");
        let line = |operation: &str, content: &str| serde_json::json!(
            {"type":"queue-operation","operation":operation,"content":content}).to_string() + "\n";
        let before = line("enqueue", "repeat") + &line("remove", "repeat");
        for provider in ["claude", "claude-codex"] {
            let (_, mut fence) = claude_picture();
            fence.binding.agent_kind = provider.into();
            fence.read_offset = before.len() as u64;
            let queued = |after: &str| {
                std::fs::write(&path, format!("{before}{after}")).unwrap();
                queued_input(&path, &fence, "repeat") == Queue::Waiting
            };
            assert!(!queued(""), "an enqueue from before the send");
            assert!(queued(&line("enqueue", "repeat")));
            assert!(queued(&(line("enqueue", "repeat") + &line("dequeue", "other"))));
            assert!(!queued(&line("enqueue", "REPEAT")));
            assert!(!queued(&(line("enqueue", "repeat") + &line("remove", "repeat"))));
            assert!(!queued(&(line("enqueue", "repeat") + &line("popAll", "repeat"))));
            assert!(!queued(line("enqueue", "repeat").trim_end()), "a partial line");
            let mut meta: Value = serde_json::from_str(line("enqueue", "repeat").trim_end()).unwrap();
            meta["isMeta"] = serde_json::json!(true);
            assert!(!queued(&format!("{meta}\n")));
        }
        let (_, fence) = picture();
        std::fs::write(&path, format!("{}{}", " ".repeat(99) + "\n", line("enqueue", "repeat"))).unwrap();
        assert_eq!(queued_input(&path, &fence, "repeat"), Queue::Absent, "codex has no such queue record");
    }

    fn operation(operation: &str, content: Option<&str>, reason: Option<&str>) -> String {
        let mut value = serde_json::json!({"type":"queue-operation","operation":operation});
        if let Some(content) = content { value["content"] = content.into(); }
        if let Some(reason) = reason { value["reason"] = reason.into(); }
        value.to_string() + "\n"
    }

    fn queued_command(prompt: serde_json::Value) -> String {
        serde_json::json!({"type":"attachment","uuid":"queued-command","attachment":{"type":"queued_command",
            "prompt":prompt,"commandMode":"prompt","origin":{"kind":"human"}}}).to_string() + "\n"
    }

    #[test]
    fn a_queued_message_is_delivered_once_the_model_takes_it() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("busy.jsonl");
        let enqueued = operation("enqueue", Some("repeat"), None);
        let absorbed = operation("remove", Some("repeat"), Some("absorbed_mid_turn"));
        let unnamed = operation("remove", None, Some("absorbed_mid_turn"));
        let dequeued = operation("dequeue", None, None);
        let receipt = queued_command("repeat".into());
        for provider in ["claude", "claude-codex"] {
            let (_, mut fence) = claude_picture();
            fence.binding.agent_kind = provider.into();
            let state = |before: &str, after: &str, sent: &str| {
                let mut fence = fence.clone();
                fence.read_offset = before.len() as u64;
                std::fs::write(&path, format!("{before}{after}")).unwrap();
                queued_input(&path, &fence, sent)
            };
            let delivered = |after: String| matches!(state("", &after, "repeat"), Queue::Delivered(_));
            assert!(delivered(enqueued.clone() + &absorbed));
            assert!(delivered(enqueued.clone() + &dequeued + &typed(1, "repeat")));
            assert!(delivered(enqueued.clone() + &unnamed + &receipt));
            assert!(!delivered(receipt.clone()), "no enqueue of this send");
            assert!(!delivered(enqueued.clone() + &dequeued + &typed(1, "other")));
            assert_eq!(state("", &(enqueued.clone() + &unnamed), "repeat"), Queue::Waiting);
            for withdrawal in [operation("remove", Some("repeat"), None), operation("popAll", Some("repeat"), None)] {
                assert_eq!(state("", &(enqueued.clone() + &withdrawal + &typed(1, "repeat")), "repeat"), Queue::Absent);
            }
            // The one taken first is the equal text that was already waiting.
            assert_eq!(state(&enqueued, &(enqueued.clone() + &absorbed + &receipt), "repeat"), Queue::Waiting);
            let finished = enqueued.clone() + &absorbed + &receipt;
            assert!(matches!(state(&finished, &(enqueued.clone() + &absorbed), "repeat"), Queue::Delivered(_)));

            let image = "look\n/tmp/a.png";
            let blocks = serde_json::json!([{"type":"text","text":"[Image #1] look"},
                {"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}}]);
            let queued = operation("enqueue", Some("[Image #1] look"), None) + &unnamed;
            assert!(matches!(state("", &(queued.clone() + &queued_command(blocks.clone())), image), Queue::Delivered(_)));
            assert_eq!(state("", &(queued + &queued_command(blocks)), "other\n/tmp/a.png"), Queue::Absent);
        }
    }

    fn unsent_conversation(provider: &str, dir: &tempfile::TempDir) -> (LiveBriefService, MessageSendGuard, PathBuf) {
        let manager = Arc::new(SessionManager::new());
        let store = crate::pty::monitor::new_metadata_store();
        let service = LiveBriefService::new(manager.clone(), store.clone());
        manager.install_fixture_owner("target", 11, Duration::from_secs(60), store.clone());
        let epoch = manager.intervention_observation("target").unwrap().0;
        let conversation = Uuid::new_v4().to_string();
        let mappings = mapping_dir().unwrap();
        std::fs::create_dir_all(&mappings).unwrap();
        std::fs::write(mappings.join("target.txt"), format!("{provider}:{conversation}")).unwrap();
        let mut metadata = crate::pty::monitor::PtyMetadata::unobserved("target".into());
        metadata.agent_kind = Some(provider.into());
        metadata.agent_session_id = Some(conversation.clone());
        store.insert("target".into(), metadata);
        let identity = crate::pty::manager::TrustedAgentIdentity { session_epoch: epoch, kind: provider.into(),
            session_id: conversation.clone(), agent_pid: 77, agent_started_at: 1, from_hook: false };
        manager.remember_agent_identity("target", identity.clone());
        let root = if provider == "claude" { dir.path().join(".claude") } else { dir.path().join(".claude-codex/config") };
        let project = root.join("projects").join("work");
        std::fs::create_dir_all(&project).unwrap();
        let first_record_after = first_record_after(&service, epoch, Some(provider), Some(&conversation), Some(&identity));
        assert!(first_record_after.is_some(), "{provider} has no record yet");
        let guard = MessageSendGuard { send_in_progress: false, codex_image_count: None, session_id: "target".into(), session_epoch: epoch, session_revision: 0,
            strict_revision: false, attention_id: None, input_revision: 0, last_enter_revision: None, cleared_input_revision: None,
            agent_kind: Some(provider.into()),
            agent_session_id: Some(conversation.clone()), agent_pid: Some(77), agent_started_at: Some(1),
            agent_message: true, require_foreground: false, foreground: None, foreground_started_at: None, source: None, first_record_after, prompt_check: None };
        (service, guard, project.join(format!("{conversation}.jsonl")))
    }

    fn typed(at: i64, text: &str) -> String {
        serde_json::json!({"type":"user","uuid":Uuid::new_v4().to_string(),
            "timestamp":chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
            "message":{"role":"user","content":text}}).to_string() + "\n"
    }

    #[test]
    fn the_first_message_is_confirmed_by_the_record_it_creates() {
        for provider in ["claude", "claude-codex"] {
            let dir = tempfile::tempdir().unwrap();
            let _home = crate::unit_test_dirs::fixture_home(&dir);
            let (service, guard, path) = unsent_conversation(provider, &dir);
            let sent_at = guard.first_record_after.unwrap();
            let confirmed = |guard: &MessageSendGuard, unchanged| delivery(&service, guard, "first words", unchanged).confirmed;
            assert!(!confirmed(&guard, true), "no record");
            std::fs::write(path.with_file_name(format!("{}.jsonl", Uuid::new_v4())), typed(sent_at + 1, "first words")).unwrap();
            assert!(!confirmed(&guard, true), "another conversation's record");
            // A resumed conversation starts its new record with copies of old inputs.
            std::fs::write(&path, typed(sent_at - 60_000, "first words")).unwrap();
            assert!(!confirmed(&guard, true), "an input older than the send");
            std::fs::write(&path, typed(sent_at - 60_000, "first words") + &typed(sent_at + 1, "other words")).unwrap();
            assert!(!confirmed(&guard, true), "another text");
            std::fs::write(&path, typed(sent_at + 1, "first words")).unwrap();
            assert!(!confirmed(&guard, false), "other input since the send");
            let mut replaced = guard.clone();
            replaced.agent_pid = Some(78);
            assert!(!confirmed(&replaced, true), "another process");
            assert!(confirmed(&guard, true), "{provider}");
            let epoch = guard.session_epoch;
            let identity = service.manager.trusted_agent_identity("target");
            assert_eq!(first_record_after(&service, epoch, Some(provider), guard.agent_session_id.as_deref(),
                identity.as_ref()), None, "an existing record is never read from its start");
        }
    }

    #[test]
    fn first_claude_receipt_can_acquire_the_id_only_on_the_original_process() {
        for kind in ["claude", "claude-codex"] {
            let dir = tempfile::tempdir().unwrap();
            let _home = crate::unit_test_dirs::fixture_home(&dir);
            let (service, mut guard, path) = unsent_conversation(kind, &dir);
            let sent_at = guard.first_record_after.unwrap();
            let conversation = guard.agent_session_id.take().unwrap();
            guard.foreground = Some((kind.into(), guard.agent_pid.take().unwrap()));
            guard.foreground_started_at = guard.agent_started_at.take().map(|at| at * 1000);
            let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
            meta.session_epoch = guard.session_epoch;
            meta.live_agent_kind = Some(kind.into());
            meta.agent_pid = Some(77);
            meta.agent_started_at = Some(1000);
            meta.agent_kind = guard.agent_kind.take();
            meta.agent_session_id = Some(conversation.clone());
            service.metadata.insert("target".into(), meta);
            let binding = service.base_binding("target", kind, &conversation, guard.session_epoch, 2);
            std::fs::write(&path, typed(sent_at - 1, "earlier") + &typed(sent_at + 1, "first words")).unwrap();
            let snapshot = bootstrap_transcript(&path, kind, &binding, &service.service_epoch).unwrap();
            service.state.lock().unwrap().sessions_mut().insert("target".to_string(), snapshot);

            assert!(!delivery(&service, &guard, "earlier", true).confirmed);
            assert!(!delivery(&service, &guard, "first", true).confirmed);
            assert!(!delivery(&service, &guard, "first words", false).confirmed);
            assert!(delivery(&service, &guard, "first words", true).confirmed);
            guard.foreground_started_at = Some(2000);
            assert!(!delivery(&service, &guard, "first words", true).confirmed);
        }
    }

    #[test]
    fn first_input_can_acquire_a_conversation_but_cannot_change_process() {
        for kind in ["codex", "grok"] {
            let dir = tempfile::tempdir().unwrap();
            let _home = crate::unit_test_dirs::fixture_home(&dir);
            let manager = Arc::new(SessionManager::new());
            let store = crate::pty::monitor::new_metadata_store();
            let service = LiveBriefService::new(manager.clone(), store.clone());
            manager.install_fixture_owner("target", 11, Duration::from_secs(60), store.clone());
            let epoch = manager.intervention_observation("target").unwrap().0;
            let conversation = Uuid::new_v4().to_string();
            let mappings = mapping_dir().unwrap();
            std::fs::create_dir_all(&mappings).unwrap();
            std::fs::write(mappings.join("target.txt"), format!("{kind}:{conversation}")).unwrap();
            let sent_at = unix_ms();
            let guard: MessageSendGuard = serde_json::from_value(serde_json::json!({
                "sessionId":"target","sessionEpoch":epoch,"sessionRevision":0,
                "strictRevision":false,"inputRevision":0,"agentMessage":true,
                "foreground":[kind,77],"foregroundStartedAt":1000,"firstRecordAfter":sent_at,
            })).unwrap();
            let mut meta = crate::pty::monitor::PtyMetadata::unobserved("target".into());
            meta.session_epoch = epoch;
            meta.live_agent_kind = Some(kind.into());
            meta.agent_pid = Some(77);
            meta.agent_started_at = Some(1000);
            meta.agent_kind = Some(kind.into());
            meta.agent_session_id = Some(conversation.clone());
            store.insert("target".into(), meta.clone());
            let binding = service.base_binding("target", kind, &conversation, epoch, 2);
            let path = dir.path().join("first.jsonl");
            let load = |timestamp: Option<i64>, text: &str| {
                let input = if kind == "codex" {
                    serde_json::json!({"type":"event_msg","payload":{"type":"user_message","message":text},
                        "timestamp":timestamp.map(|at| chrono::DateTime::from_timestamp_millis(at).unwrap().to_rfc3339())})
                } else {
                    serde_json::json!({"method":"session/update","params":{"sessionId":conversation,
                        "_meta":{"agentTimestampMs":timestamp,"eventId":"input"},
                        "update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":text}}}})
                };
                std::fs::write(&path, format!("{input}\n")).unwrap();
                let snapshot = bootstrap_transcript(&path, kind, &binding, &service.service_epoch).unwrap();
                service.state.lock().unwrap().sessions_mut().insert("target".to_string(), snapshot);
            };
            let confirmed = |guard: &MessageSendGuard| delivery(&service, guard, "first words", true).confirmed;
            assert!(!confirmed(&guard), "no record");
            load(None, "first words");
            assert!(!confirmed(&guard), "the reader's own time is not a receipt");
            load(Some(sent_at - 1), "first words");
            assert!(!confirmed(&guard), "earlier occurrence");
            load(Some(sent_at + 1), "other words");
            assert!(!confirmed(&guard), "different input");
            load(Some(sent_at + 1), "first words");
            assert!(confirmed(&guard), "{kind} acquired its ID");
            assert!(!delivery(&service, &guard, "first words", false).confirmed);
            let mut known = guard.clone();
            known.agent_kind = Some(kind.into());
            known.agent_session_id = Some(conversation.clone());
            assert!(confirmed(&known), "{kind} had an ID but no transcript");
            known.agent_session_id = Some("different".into());
            assert!(!confirmed(&known), "a known conversation cannot change");
            for change in 0..5 {
                let mut changed = meta.clone();
                match change {
                    0 => changed.agent_pid = Some(78),
                    1 => changed.agent_started_at = Some(2000),
                    2 => changed.live_agent_kind = Some("claude".into()),
                    3 => changed.session_epoch += 1,
                    _ => changed.agent_session_id = Some("other".into()),
                }
                store.insert("target".into(), changed);
                assert!(!confirmed(&guard), "{kind} changed {change}");
            }
            store.insert("target".into(), meta);
            let identity = crate::pty::manager::TrustedAgentIdentity { session_epoch: epoch,
                kind: kind.into(), session_id: conversation, agent_pid: 77, agent_started_at: 1, from_hook: false };
            manager.remember_agent_identity("target", identity.clone());
            assert!(confirmed(&guard), "the same process acquired a trusted ID");
            manager.remember_agent_identity("target", crate::pty::manager::TrustedAgentIdentity {
                agent_pid: 78, ..identity.clone()
            });
            assert!(!confirmed(&guard), "identity and foreground disagree");
            manager.remember_agent_identity("target", identity);
            manager.install_fixture_owner("other", 12, Duration::from_secs(60), store.clone());
            std::fs::write(mappings.join("other.txt"), format!("{kind}:{}", binding.agent_session_id)).unwrap();
            assert!(!confirmed(&guard), "two tabs share the record");
        }
    }

    /// A conversation with a live record, fenced as a send would fence it.
    fn busy_conversation(dir: &tempfile::TempDir) -> (LiveBriefService, MessageSendGuard, PathBuf) {
        let (service, mut guard, path) = unsent_conversation("claude", dir);
        std::fs::write(&path, typed(unix_ms(), "earlier")).unwrap();
        service.refresh_all();
        let snapshot = service.state.lock().unwrap().sessions["target"].clone();
        assert_eq!(snapshot.brief.telemetry_health, "live");
        guard.source = Some(MessageSourceFence { binding: snapshot.brief.binding.clone(),
            service_epoch: snapshot.brief.service_epoch.clone(),
            path_hash: sha256_hex(snapshot.cursor.path.to_string_lossy().as_bytes()),
            stream_generation: snapshot.cursor.stream_generation, read_offset: snapshot.cursor.read_offset,
            file_identity: source_file_identity(&service, "target").unwrap() });
        (service, guard, path)
    }

    fn append(path: &Path, records: &str) {
        use std::io::Write;
        std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(records.as_bytes()).unwrap();
    }

    #[test]
    fn a_busy_turn_reports_the_sent_text_as_queued_until_it_is_recorded() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let (service, guard, path) = busy_conversation(&dir);
        assert!(!delivery(&service, &guard, "next", true).queued);
        append(&path, &(enqueue("next").to_string() + "\n"));
        for unchanged_input in [true, false] {
            let result = delivery(&service, &guard, "next", unchanged_input);
            assert!(result.queued && !result.confirmed, "{unchanged_input}");
        }
        append(&path, &typed(unix_ms(), "next"));
        let result = delivery(&service, &guard, "next", true);
        assert!(result.confirmed && !result.queued);
    }

    #[test]
    fn a_message_taken_from_the_queue_is_confirmed_even_after_more_typing() {
        let absorbed = operation("remove", Some("next"), Some("absorbed_mid_turn"));
        let dequeued = operation("dequeue", None, None) + &typed(unix_ms(), "next");
        for taken in [absorbed, dequeued] {
            for unchanged_input in [true, false] {
                let dir = tempfile::tempdir().unwrap();
                let _home = crate::unit_test_dirs::fixture_home(&dir);
                let (service, guard, path) = busy_conversation(&dir);
                append(&path, &(operation("enqueue", Some("next"), None) + &taken));
                let result = delivery(&service, &guard, "next", unchanged_input);
                assert!(result.confirmed && !result.queued, "{unchanged_input} {taken}");
            }
        }
    }

    #[test]
    fn replacement_at_the_same_path_retires_the_native_file_identity() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("conversation.jsonl");
        let next = dir.path().join("replacement.jsonl");
        std::fs::write(&path, "same prefix\n").unwrap();
        let original = super::super::archive::file_identity(&File::open(&path).unwrap()).unwrap();
        std::fs::write(&next, "same prefix\nnew input\n").unwrap();
        std::fs::rename(&next, &path).unwrap();
        let replacement = super::super::archive::file_identity(&File::open(&path).unwrap()).unwrap();
        assert_ne!(original, replacement);
    }
}
