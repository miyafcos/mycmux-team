//! Ordinary messages use the intervention input lock, never answer a prompt,
//! and require a new target-bound user event for confirmation.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs::File;
use tauri::State;

use super::{adapter::SemanticEventKind, *};
use crate::session_state::{AttentionKind, SessionView};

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

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSendGuard {
    session_id: String,
    session_epoch: u64,
    session_revision: u64,
    strict_revision: bool,
    attention_id: Option<String>,
    input_revision: u64,
    agent_kind: Option<String>,
    agent_session_id: Option<String>,
    agent_pid: Option<u32>,
    agent_started_at: Option<u64>,
    agent_message: bool,
    source: Option<MessageSourceFence>,
    // Send time of a conversation that had no record yet, so nothing to fence.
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
pub struct MessageVerification { confirmed: bool, matched_event_id: Option<String>, queued: bool }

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
fn observe(service: &LiveBriefService, id: &str) -> Result<Option<SessionSnapshot>, String> {
    let prior = service.state.lock().map_err(|_| "message observation unavailable")?.sessions.get(id).cloned();
    let Some(mut snapshot) = prior else { return Ok(None); };
    if snapshot.brief.telemetry_health != "live" { return Ok(Some(snapshot)); }
    let metadata = std::fs::metadata(&snapshot.cursor.path).map_err(|_| "message observation unavailable")?;
    if metadata.len() < snapshot.cursor.read_offset
        || metadata.len().saturating_sub(snapshot.cursor.read_offset) > MAX_SEND_TAIL_BYTES
        || transcript_anchor(&snapshot.cursor.path, snapshot.cursor.committed_offset)? != snapshot.cursor.committed_anchor {
        return Err("message observation unavailable".into());
    }
    let mut file = crate::transcript_io::TranscriptFile::open("livebrief.message_send", &snapshot.cursor.path).map_err(|_| "message observation unavailable")?;
    file.seek(SeekFrom::Start(snapshot.cursor.read_offset)).map_err(|_| "message observation unavailable")?;
    let mut appended = Vec::new();
    file.take(MAX_SEND_TAIL_BYTES + 1).read_to_end(&mut appended).map_err(|_| "message observation unavailable")?;
    if appended.len() as u64 > MAX_SEND_TAIL_BYTES { return Err("message observation unavailable".into()); }
    let read_end = snapshot.cursor.read_offset + appended.len() as u64;
    let mut bytes = std::mem::take(&mut snapshot.cursor.pending_bytes);
    bytes.extend_from_slice(&appended);
    let parsed = complete_line_records(&bytes, snapshot.cursor.committed_offset);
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

fn matching_input(snapshot: &SessionSnapshot, fence: &MessageSourceFence, text: &str) -> Option<String> {
    if snapshot.brief.telemetry_health != "live" || !same_source(snapshot, fence) { return None; }
    let expected_text = message_text(text);
    let expected = expected_text.trim();
    let claude = matches!(fence.binding.agent_kind.as_str(), "claude" | "claude-codex");
    snapshot.events.iter().find_map(|event| {
        if event.source_revision <= fence.binding.source_revision || event.source_byte_start < fence.read_offset { return None; }
        match &event.kind {
            SemanticEventKind::UserMessage { text: accepted, .. } => accepts(accepted, expected, claude).then(|| event.event_id.clone()),
            _ => None,
        }
    })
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

fn current_owner(service: &LiveBriefService, id: &str) -> (Option<String>, Option<String>) {
    service.metadata.get(id).map(|meta| (meta.agent_kind.clone(), meta.agent_session_id.clone())).unwrap_or_default()
}

fn source_file_identity(service: &LiveBriefService, id: &str) -> Option<String> {
    let path = service.state.lock().ok()?.sessions.get(id)?.cursor.path.clone();
    super::archive::file_identity(&File::open(path).ok()?).ok()
}

fn ownership_conflict(service: &LiveBriefService, guard: &MessageSendGuard) -> bool {
    let identity = service.manager.trusted_agent_identity(&guard.session_id);
    current_owner(service, &guard.session_id) != (guard.agent_kind.clone(), guard.agent_session_id.clone())
        || identity.as_ref().map(|identity| identity.agent_pid) != guard.agent_pid
        || identity.as_ref().map(|identity| identity.agent_started_at) != guard.agent_started_at
}

fn unique_conversation(service: &LiveBriefService, kind: &str, conversation: &str) -> bool {
    let ids: Vec<String> = service.manager.iter_pids().into_iter().map(|(id, _)| id).collect();
    agent_mappings_for_ids(ids).values().filter(|mapping|
        mapping.agent_kind.as_deref() == Some(kind) && mapping.session_id == conversation
    ).count() == 1
}

#[tauri::command(async)]
pub async fn prepare_pane_message(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, session_id: String, agent_message: bool, strict_revision: bool,
) -> Result<MessagePreparation, String> {
    let service = state.livebrief_service.clone();
    let store = state.session_state_store.clone();
    crate::util::task::run_blocking("prepare_pane_message", move || {
        let reject = |reason: &str| Ok(MessagePreparation { guard: None, reason: Some(reason.into()) });
        let Some((epoch, input_revision, _)) = service.manager.intervention_observation(&session_id) else { return reject("unknown_session"); };
        let file_identity = source_file_identity(&service, &session_id);
        let snapshot = match observe(&service, &session_id) { Ok(value) => value, Err(_) => return reject("observation_unavailable") };
        if source_file_identity(&service, &session_id) != file_identity { return reject("observation_unavailable"); }
        if snapshot.as_ref().is_some_and(has_pending_prompt) { return reject("pending_prompt"); }
        let (agent_kind, agent_session_id) = current_owner(&service, &session_id);
        let identity = service.manager.trusted_agent_identity(&session_id);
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
        let first_record_after = if source.is_some() { None } else {
            first_record_after(&service, epoch, agent_kind.as_deref(), agent_session_id.as_deref(), identity.as_ref())
        };
        let supported = |kind: &str| matches!(kind, "claude" | "codex" | "claude-codex");
        let agent_message = agent_message || agent_kind.as_deref().is_some_and(supported)
            || identity.as_ref().is_some_and(|identity| supported(&identity.kind))
            || snapshot.as_ref().is_some_and(|snapshot| supported(&snapshot.brief.binding.agent_kind));
        let prepared = store.with_current_view(&session_id, |view| {
            if let Some(reason) = view_conflict(view, None) { return MessagePreparation { guard: None, reason: Some(reason.into()) }; }
            if view.session_epoch != Some(epoch) { return MessagePreparation { guard: None, reason: Some("session_epoch".into()) }; }
            MessagePreparation { guard: Some(MessageSendGuard {
                session_id: session_id.clone(), session_epoch: epoch, session_revision: view.session_revision, strict_revision,
                attention_id: view.attention.attention_id.clone(), input_revision, agent_kind, agent_session_id,
                agent_pid: identity.as_ref().map(|identity| identity.agent_pid),
                agent_started_at: identity.as_ref().map(|identity| identity.agent_started_at), agent_message, source,
                first_record_after,
            }), reason: None }
        });
        Ok(prepared.unwrap_or(MessagePreparation { guard: None, reason: Some("unknown_session".into()) }))
    }).await
}

#[tauri::command(async)]
pub async fn write_pane_message(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    state: State<'_, AppState>, guard: MessageSendGuard, data: String, submit: bool,
) -> Result<MessageWriteResult, String> {
    let service = state.livebrief_service.clone();
    let store = state.session_state_store.clone();
    crate::util::task::run_blocking("write_pane_message", move || {
        let reject = |reason: &str| Ok(MessageWriteResult { sent: false, reason: Some(reason.into()) });
        if submit && data != "\r" { return reject("invalid_submit"); }
        if ownership_conflict(&service, &guard) { return reject("target_changed"); }
        if guard.source.as_ref().is_some_and(|fence| source_file_identity(&service, &guard.session_id).as_deref() != Some(fence.file_identity.as_str())) { return reject("target_changed"); }
        let observed = match observe(&service, &guard.session_id) { Ok(value) => value, Err(_) => return reject("observation_unavailable") };
        if observed.as_ref().is_some_and(has_pending_prompt) { return reject("pending_prompt"); }
        if guard.source.as_ref().is_some_and(|fence| observed.as_ref().is_none_or(|snapshot| !same_source(snapshot, fence))) { return reject("target_changed"); }
        if guard.source.as_ref().is_some_and(|fence| source_file_identity(&service, &guard.session_id).as_deref() != Some(fence.file_identity.as_str())) { return reject("target_changed"); }
        let Some(revision) = guard.input_revision.checked_add(u64::from(submit)) else { return reject("input_revision"); };
        let result = store.with_current_view(&guard.session_id, |view| {
            if let Some(reason) = view_conflict(view, Some(&guard)) { return Err(reason.to_string()); }
            // Hold canonical/cached prompt observations through queue insertion.
            // Epoch/input revision remain checked by the existing PTY input gate.
            let cache = service.state.lock().map_err(|_| "observation_unavailable".to_string())?;
            if cache.sessions.get(&guard.session_id).is_some_and(has_pending_prompt) { return Err("pending_prompt".into()); }
            let metadata = service.metadata.get(&guard.session_id);
            if metadata.as_ref().map(|meta| (meta.agent_kind.clone(), meta.agent_session_id.clone())).unwrap_or_default()
                != (guard.agent_kind.clone(), guard.agent_session_id.clone()) { return Err("target_changed".into()); }
            // The monitor publishes metadata while holding its identity lock.
            // Release this read before taking that lock in the manager.
            drop(metadata);
            let expected_agent = guard.agent_kind.as_deref().zip(guard.agent_session_id.as_deref())
                .zip(guard.agent_pid.zip(guard.agent_started_at)).map(|((kind, id), (pid, at))| (kind, id, pid, at));
            service.manager.write_message_if_revision(&guard.session_id, guard.session_epoch, revision, expected_agent, data.as_bytes())
        });
        let receiver = match result {
            Some(Ok(receiver)) => receiver,
            Some(Err(reason)) => return reject(&reason),
            None => return reject("unknown_session"),
        };
        match receiver.recv_timeout(Duration::from_secs(10)) {
            Ok(Ok(())) => Ok(MessageWriteResult { sent: true, reason: None }),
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
        let unchanged_input = service.manager.intervention_observation(&guard.session_id)
            .is_some_and(|(epoch, revision, _)| epoch == guard.session_epoch && guard.input_revision.checked_add(2) == Some(revision));
        Ok(delivery(&service, &guard, &text, unchanged_input))
    }).await
}

fn delivery(service: &LiveBriefService, guard: &MessageSendGuard, text: &str, unchanged_input: bool) -> MessageVerification {
    let mut queued = false;
    let matched = if ownership_conflict(service, guard) {
        None
    } else if let Some(fence) = &guard.source {
        let same_file = || source_file_identity(service, &guard.session_id).as_deref() == Some(fence.file_identity.as_str());
        let bound = unique_conversation(service, &fence.binding.agent_kind, &fence.binding.agent_session_id) && same_file();
        let mut matched = (bound && unchanged_input).then(|| observe(service, &guard.session_id).ok().flatten()
            .filter(|_| same_file())
            .and_then(|snapshot| matching_input(&snapshot, fence, text))).flatten();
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
    MessageVerification { confirmed: matched.is_some(), matched_event_id: matched, queued }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::adapter::UserMessageKind;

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
    fn pending_questions_and_approvals_block_without_caller_expectations() {
        for kind in [AttentionKind::Input, AttentionKind::Approval] {
            let mut view = SessionView::new("target"); view.attention.kind = kind;
            assert_eq!(view_conflict(&view, None), Some("pending_prompt"));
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
        let guard = MessageSendGuard { session_id: "target".into(), session_epoch: epoch, session_revision: 0,
            strict_revision: false, attention_id: None, input_revision: 0, agent_kind: Some(provider.into()),
            agent_session_id: Some(conversation.clone()), agent_pid: Some(77), agent_started_at: Some(1),
            agent_message: true, source: None, first_record_after };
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
