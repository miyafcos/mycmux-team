use std::collections::HashSet;

use super::adapter::{SemanticEventEnvelope, SemanticEventKind};
use super::{excerpt_ja, LiveSessionBrief};
use crate::ai::presend::scrub_for_reading;

const HEADING_VALUE_CHAR_LIMIT: usize = 400;
/// Reading a transcript keeps previews of this many characters.
const PREVIEW_CHARS: usize = 160;

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct ContextExcerpt {
    pub text: String,
    pub chars: usize,
    pub events_included: usize,
    pub events_dropped: usize,
}

pub(crate) fn build_context_excerpt(
    brief: &LiveSessionBrief,
    events: &[SemanticEventEnvelope],
    max_chars: usize,
) -> Option<ContextExcerpt> {
    // Credentials are masked in whole fields, before anything below cuts a line.
    let headings = heading_lines(&masked_brief(brief)?);
    let lines = event_lines(&masked_events(events, max_chars)?);
    if headings.is_empty() && lines.is_empty() {
        return None;
    }

    let mut text = headings
        .into_iter()
        .chain(std::iter::once(excerpt_ja::CONVERSATION_DIVIDER.to_string()))
        .collect::<Vec<_>>()
        .join("\n");
    let fixed_chars = text.chars().count();
    if fixed_chars >= max_chars {
        text = text.chars().take(max_chars).collect();
        return Some(ContextExcerpt {
            chars: text.chars().count(),
            text,
            events_included: 0,
            events_dropped: lines.len(),
        });
    }

    let mut start = 0;
    while start < lines.len() {
        let mut candidate = lines[start..].to_vec();
        if start > 0 {
            candidate.insert(0, excerpt_ja::TRUNCATED_NOTE.to_string());
        }
        if chars_with_lines(&text, &candidate) <= max_chars || lines.len().saturating_sub(start) <= 1 {
            break;
        }
        start += 1;
    }
    let dropped = start;
    let mut kept = lines[start..].to_vec();
    if dropped > 0 {
        kept.insert(0, excerpt_ja::TRUNCATED_NOTE.to_string());
    }
    if chars_with_lines(&text, &kept) > max_chars {
        let note_chars = usize::from(dropped > 0)
            * (excerpt_ja::TRUNCATED_NOTE.chars().count() + 1);
        let available = max_chars.saturating_sub(fixed_chars + 1 + note_chars);
        if let Some(last) = kept.last_mut() {
            let count = last.chars().count();
            *last = last.chars().skip(count.saturating_sub(available)).collect();
        }
    }
    if !kept.is_empty() {
        text.push('\n');
        text.push_str(&kept.join("\n"));
    }
    let chars = text.chars().count();
    Some(ContextExcerpt {
        text,
        chars,
        events_included: lines.len().saturating_sub(dropped),
        events_dropped: dropped,
    })
}

fn mask(value: &mut String) -> Option<()> {
    *value = scrub_for_reading(value)?;
    Some(())
}

fn mask_optional(value: &mut Option<String>) -> Option<()> {
    value.as_mut().map_or(Some(()), mask)
}

/// The adapter and reducer keep previews of tool output, sometimes prefixed by
/// a tool name. One that was cut may end in half a credential that no longer
/// looks like one, so it is left out instead of masked.
fn may_be_clipped(value: &str) -> bool {
    value.char_indices().rev().nth(PREVIEW_CHARS - 1)
        .is_some_and(|(index, _)| index == 0 || value[..index].ends_with(": "))
}

fn drop_clipped(value: &mut Option<String>) {
    if value.as_deref().is_some_and(may_be_clipped) {
        *value = None;
    }
}

fn masked_brief(brief: &LiveSessionBrief) -> Option<LiveSessionBrief> {
    let mut brief = brief.clone();
    drop_clipped(&mut brief.activity_text);
    drop_clipped(&mut brief.checkpoint);
    mask_optional(&mut brief.task)?;
    mask_optional(&mut brief.latest_instruction)?;
    mask_optional(&mut brief.activity_text)?;
    mask_optional(&mut brief.checkpoint)?;
    mask_optional(&mut brief.pending_prompt)?;
    Some(brief)
}

/// Newest first and only as far back as the excerpt can reach, so that an old
/// event it would drop anyway cannot withhold the suggestion.
fn masked_events(events: &[SemanticEventEnvelope], max_chars: usize) -> Option<Vec<SemanticEventEnvelope>> {
    let mut kept = Vec::new();
    let mut chars = 0;
    for event in events.iter().rev() {
        if chars > max_chars {
            break;
        }
        if matches!(&event.kind, SemanticEventKind::Error { text, .. } if may_be_clipped(text)) {
            continue;
        }
        let mut event = event.clone();
        match &mut event.kind {
            SemanticEventKind::UserMessage { text, .. }
            | SemanticEventKind::AgentMessage { text }
            | SemanticEventKind::Error { text, .. } => mask(text)?,
            SemanticEventKind::ToolStart { tool, target, .. } => {
                mask(tool)?;
                mask_optional(target)?;
            }
            SemanticEventKind::ToolEnd { unmaskable_output: true, .. } => return None,
            SemanticEventKind::ToolEnd { tool, target, summary, .. } => {
                mask(tool)?;
                mask_optional(target)?;
                drop_clipped(summary);
                mask_optional(summary)?;
            }
            SemanticEventKind::Question { prompt, .. } => mask(prompt)?,
            SemanticEventKind::FileChange { path, change } => {
                mask(path)?;
                mask(change)?;
            }
            SemanticEventKind::QuestionResolved { .. } | SemanticEventKind::TestResult { .. } => {}
        }
        // A finished call's start prints nothing, so starts are not counted.
        if !matches!(event.kind, SemanticEventKind::ToolStart { .. }) {
            chars += event_line(&event.kind, &HashSet::new()).map_or(0, |line| line.chars().count() + 1);
        }
        kept.push(event);
    }
    kept.reverse();
    Some(kept)
}

fn heading_lines(brief: &LiveSessionBrief) -> Vec<String> {
    [
        (excerpt_ja::HEADING_STATE, Some(brief.operational_state.as_str())),
        (excerpt_ja::HEADING_AGENT, Some(brief.binding.agent_kind.as_str())),
        (excerpt_ja::HEADING_TASK, brief.task.as_deref()),
        (
            excerpt_ja::HEADING_LATEST_INSTRUCTION,
            brief.latest_instruction.as_deref(),
        ),
        (excerpt_ja::HEADING_CURRENT_POSITION, brief.activity_text.as_deref()),
        (excerpt_ja::HEADING_CHECKPOINT, brief.checkpoint.as_deref()),
        (excerpt_ja::HEADING_OPEN_QUESTION, brief.pending_prompt.as_deref()),
    ]
    .into_iter()
    .filter_map(|(heading, value)| {
        let value = value.map(collapse_line).map(cap_heading_value)?;
        (!value.is_empty()).then(|| format!("{heading} {value}"))
    })
    .collect()
}

fn event_lines(events: &[SemanticEventEnvelope]) -> Vec<String> {
    let completed: HashSet<&str> = events
        .iter()
        .filter_map(|event| match &event.kind {
            SemanticEventKind::ToolEnd { call_id, .. } => Some(call_id.as_str()),
            _ => None,
        })
        .collect();
    events
        .iter()
        .filter_map(|event| event_line(&event.kind, &completed))
        .collect()
}

fn event_line(kind: &SemanticEventKind, completed: &HashSet<&str>) -> Option<String> {
    let line = match kind {
        SemanticEventKind::UserMessage { text, .. } => format!("{} {text}", excerpt_ja::TAG_USER),
        SemanticEventKind::AgentMessage { text } => format!("{} {text}", excerpt_ja::TAG_AGENT),
        SemanticEventKind::ToolStart { call_id, tool, target } => {
            if completed.contains(call_id.as_str()) {
                return None;
            }
            tool_line(excerpt_ja::TAG_TOOL, tool, target.as_deref(), None)
        }
        SemanticEventKind::ToolEnd { tool, target, ok, summary, .. } => tool_line(
            excerpt_ja::TAG_TOOL,
            tool,
            target.as_deref(),
            Some((summary.as_deref(), *ok)),
        ),
        SemanticEventKind::Question { prompt, .. } => format!("{} {prompt}", excerpt_ja::TAG_QUESTION),
        SemanticEventKind::QuestionResolved { .. } => return None,
        SemanticEventKind::TestResult { pass, fail } => {
            format!("{} pass {pass} / fail {fail}", excerpt_ja::TAG_TEST)
        }
        SemanticEventKind::FileChange { path, change } => {
            format!("{} {path} {change}", excerpt_ja::TAG_FILE_CHANGE)
        }
        SemanticEventKind::Error { text, .. } => format!("{} {text}", excerpt_ja::TAG_ERROR),
    };
    Some(collapse_line(&line))
}

fn tool_line(
    tag: &str,
    tool: &str,
    target: Option<&str>,
    completion: Option<(Option<&str>, bool)>,
) -> String {
    let mut line = format!("{tag} {tool}");
    if let Some(target) = target.filter(|value| !value.trim().is_empty()) {
        line.push(' ');
        line.push_str(target);
    }
    if let Some((summary, ok)) = completion {
        if let Some(summary) = summary.filter(|value| !value.trim().is_empty()) {
            line.push_str(" -> ");
            line.push_str(summary);
        }
        line.push_str(&format!(
            " ({})",
            if ok { excerpt_ja::TOOL_OK } else { excerpt_ja::TOOL_FAILED }
        ));
    }
    line
}

fn collapse_line(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn cap_heading_value(value: String) -> String {
    if value.chars().count() <= HEADING_VALUE_CHAR_LIMIT {
        return value;
    }
    let prefix = value
        .chars()
        .take(HEADING_VALUE_CHAR_LIMIT.saturating_sub(3))
        .collect::<String>();
    format!("{prefix}...")
}

fn chars_with_lines(prefix: &str, lines: &[String]) -> usize {
    if lines.is_empty() {
        prefix.chars().count()
    } else {
        prefix.chars().count() + 1 + lines.join("\n").chars().count()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::livebrief::adapter::UserMessageKind;
    use crate::livebrief::{LiveBinding, PendingInputKind};

    fn brief() -> LiveSessionBrief {
        LiveSessionBrief {
            binding: LiveBinding { pty_session_id: "pty".to_string(), agent_session_id: "agent".to_string(), agent_kind: "codex".to_string(), pty_instance_id: "instance".to_string(), pty_generation: 1, source_revision: 1, pty_input_revision: 1 },
            task: Some("task".to_string()), latest_instruction: None, task_source_event_ids: Vec::new(), naming_source_event_ids: Vec::new(), naming_plan: None, activity_kind: None, activity_text: None, activity_source_event_id: None,
            checkpoint: None, checkpoint_evidence_event_ids: Vec::new(), pending_input_kind: None, pending_prompt: None, pending_options: Vec::new(), prompt_event_id: None,
            autonomy: None, prompt_hash: None, event_seq: 0, operational_state: "running".to_string(), telemetry_health: "ok".to_string(), last_event_at: None, last_successful_read_at: None,
            updated_at: 0, service_epoch: "epoch".to_string(), brief_revision: 0, telemetry: None, telemetry_detail: None,
        }
    }

    fn event(id: &str, kind: SemanticEventKind) -> SemanticEventEnvelope {
        SemanticEventEnvelope { event_id: id.to_string(), source_revision: 1, occurred_at: 1, source_byte_start: 0, source_byte_end: 1, kind }
    }

    #[test]
    fn draft_masks_headings_messages_commands_and_errors_before_shortening() {
        let mut context = brief();
        let token = ["sk-ant-", "fake-reply-token"].concat();
        context.task = Some(format!("{} {token}", "x".repeat(384)));
        let events = vec![
            event("1", SemanticEventKind::UserMessage {
                kind: UserMessageKind::TaskStart, text: "password=fake-user".into(), digest: String::new(),
            }),
            event("2", SemanticEventKind::AgentMessage { text: format!("reply {token}") }),
            event("3", SemanticEventKind::ToolEnd {
                call_id: "call".into(), tool: "run".into(), target: Some("env api_key=fake-command".into()),
                ok: false, failed: true, unmaskable_output: false, summary: Some("password=fake-output".into()),
            }),
            event("4", SemanticEventKind::Error {
                fingerprint: "error".into(), text: "password=fake-error".into(),
            }),
        ];
        let text = build_context_excerpt(&context, &events, 12_000).unwrap().text;
        assert!(text.contains("reply") && text.contains("env") && text.contains(excerpt_ja::TAG_ERROR));
        assert!(!text.contains("fake-") && !text.contains("sk-ant-"));

        let long = format!("password={}tail-value", "a".repeat(800));
        let events = vec![event("5", SemanticEventKind::AgentMessage { text: long })];
        let short = build_context_excerpt(&brief(), &events, 200).unwrap();
        assert!(!short.text.contains("tail-value"));
    }

    #[test]
    fn unmaskable_tool_output_after_the_preview_blocks_drafts_from_raw_records() {
        use crate::livebrief::{AgentAdapter, ByteRange};

        let output = format!("Exit code: 2\n{}\ncreds: {{password: *toy}}", "x".repeat(200));
        for (kind, record) in [
            ("codex", serde_json::json!({"type": "response_item", "payload": {
                "type": "function_call_output", "call_id": "call", "output": output
            }})),
            ("claude", serde_json::json!({"type": "user", "uuid": "answer", "message": {
                "role": "user", "content": [{"type": "tool_result", "tool_use_id": "call",
                    "is_error": true, "content": output}]
            }})),
            ("grok", serde_json::json!({"method": "session/update", "params": {
                "sessionId": "child", "_meta": {"eventId": "answer"}, "update": {
                    "sessionUpdate": "tool_call_update", "toolCallId": "call", "status": "failed", "rawOutput": output
                }
            }})),
        ] {
            let mut adapter = AgentAdapter::new(kind).unwrap();
            let raw = record.to_string();
            let range = ByteRange { start: 0, end: raw.len() as u64 };
            let events = adapter.decode_record(&raw, range, 1).unwrap();
            assert!(matches!(&events[0].kind, SemanticEventKind::ToolEnd { ok: false, .. }), "{kind}");
            assert!(build_context_excerpt(&brief(), &events, 12_000).is_none(), "{kind}");
            let json = serde_json::to_string(&events).unwrap();
            assert!(!json.contains("toy"));
            let saved: Vec<SemanticEventEnvelope> = serde_json::from_str(&json).unwrap();
            assert!(build_context_excerpt(&brief(), &saved, 12_000).is_none());
        }
    }

    #[test]
    fn maskable_tool_output_is_cleaned_before_previewing_a_raw_error() {
        use crate::livebrief::{AgentAdapter, ByteRange};

        let output = format!("Exit code: 2\nerror: {} password=fake-output", "x".repeat(124));
        let raw = serde_json::json!({"type": "response_item", "payload": {
            "type": "function_call_output", "call_id": "call", "output": output
        }}).to_string();
        let mut adapter = AgentAdapter::new("codex").unwrap();
        let events = adapter.decode_record(&raw, ByteRange { start: 0, end: raw.len() as u64 }, 1).unwrap();
        assert!(!serde_json::to_string(&events).unwrap().contains("fake"));
        let text = build_context_excerpt(&brief(), &events, 12_000).unwrap().text;
        assert!(text.contains(excerpt_ja::TOOL_FAILED));
        assert!(!text.contains("fake"));
    }

    #[test]
    fn draft_omits_clipped_previews_but_keeps_the_original_messages_and_tool_status() {
        let mut context = brief();
        let preview = format!("{} clipped", "x".repeat(152));
        assert_eq!(preview.chars().count(), 160);
        context.activity_text = Some(format!("run: {preview}"));
        context.checkpoint = Some(preview.clone());
        let events = vec![
            event("1", SemanticEventKind::ToolEnd {
                call_id: "call".into(), tool: "run".into(), target: Some("safe-command".into()),
                ok: false, failed: true, unmaskable_output: false, summary: Some(preview.clone()),
            }),
            event("2", SemanticEventKind::Error {
                fingerprint: "error".into(), text: format!("run: {preview}"),
            }),
            event("3", SemanticEventKind::AgentMessage { text: "a".repeat(160) }),
        ];
        let text = build_context_excerpt(&context, &events, 12_000).unwrap().text;
        assert!(!text.contains("clipped"));
        assert!(text.contains("safe-command") && text.contains(excerpt_ja::TOOL_FAILED));
        assert!(text.contains(&"a".repeat(160)));
    }

    #[test]
    fn an_unmaskable_field_blocks_the_draft_unless_it_is_too_old_to_be_sent() {
        let blocked = "creds: {password: *toy}";
        let mut context = brief();
        context.checkpoint = Some(blocked.into());
        assert!(build_context_excerpt(&context, &[], 12_000).is_none());
        let events = vec![
            event("1", SemanticEventKind::ToolStart {
                call_id: "call".into(), tool: "run".into(), target: Some(blocked.into()),
            }),
            event("2", SemanticEventKind::AgentMessage { text: "answer".repeat(200) }),
        ];
        assert!(build_context_excerpt(&brief(), &events, 12_000).is_none());
        // The newer answer alone fills this one, so the older command is never part of it.
        let short = build_context_excerpt(&brief(), &events, 200).unwrap();
        assert!(short.text.contains("answer") && !short.text.contains("toy") && !short.text.contains("creds"));
    }

    #[test]
    fn role_tags_and_chronological_order_are_preserved() {
        let events = vec![
            event("1", SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: "user".to_string(), digest: String::new() }),
            event("2", SemanticEventKind::AgentMessage { text: "agent".to_string() }),
            event("3", SemanticEventKind::ToolEnd { call_id: "call".to_string(), tool: "read".to_string(), target: Some("file".to_string()), ok: true, failed: false, unmaskable_output: false, summary: Some("done".to_string()) }),
            event("4", SemanticEventKind::Question { prompt_event_id: "question".to_string(), provider_call_id: "provider".to_string(), prompt: "question".to_string(), kind: PendingInputKind::FreeText, options: Vec::new() }),
            event("5", SemanticEventKind::TestResult { pass: 2, fail: 1 }),
            event("6", SemanticEventKind::FileChange { path: "file".to_string(), change: "updated".to_string() }),
            event("7", SemanticEventKind::Error { fingerprint: "error".to_string(), text: "failed".to_string() }),
        ];
        let text = build_context_excerpt(&brief(), &events, 12000).unwrap().text;
        let positions = [excerpt_ja::TAG_USER, excerpt_ja::TAG_AGENT, excerpt_ja::TAG_TOOL, excerpt_ja::TAG_QUESTION, excerpt_ja::TAG_TEST, excerpt_ja::TAG_FILE_CHANGE, excerpt_ja::TAG_ERROR]
            .map(|tag| text.find(tag).unwrap());
        assert!(positions.windows(2).all(|pair| pair[0] < pair[1]));
    }

    #[test]
    fn paired_tool_start_is_omitted_and_orphan_is_kept() {
        let events = vec![
            event("1", SemanticEventKind::ToolStart { call_id: "paired".to_string(), tool: "paired-tool".to_string(), target: None }),
            event("2", SemanticEventKind::ToolEnd { call_id: "paired".to_string(), tool: "paired-tool".to_string(), target: None, ok: true, failed: false, unmaskable_output: false, summary: None }),
            event("3", SemanticEventKind::ToolStart { call_id: "orphan".to_string(), tool: "orphan-tool".to_string(), target: None }),
        ];
        let text = build_context_excerpt(&brief(), &events, 12000).unwrap().text;
        assert_eq!(text.matches("paired-tool").count(), 1);
        assert!(text.contains("orphan-tool"));
    }

    #[test]
    fn truncation_drops_oldest_lines_and_keeps_headings() {
        let events = vec![
            event("1", SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: "old-old-old-old-old".to_string(), digest: String::new() }),
            event("2", SemanticEventKind::AgentMessage { text: "new-new-new-new-new".to_string() }),
        ];
        let full = build_context_excerpt(&brief(), &events, 12000).unwrap();
        let divider = full.text.find(excerpt_ja::CONVERSATION_DIVIDER).unwrap();
        let prefix_chars = full.text[..divider].chars().count();
        let limit = prefix_chars + excerpt_ja::CONVERSATION_DIVIDER.chars().count() + excerpt_ja::TRUNCATED_NOTE.chars().count() + 12;
        let result = build_context_excerpt(&brief(), &events, limit).unwrap();
        assert!(result.text.contains(excerpt_ja::HEADING_TASK));
        assert!(result.text.contains(excerpt_ja::TRUNCATED_NOTE));
        assert!(result.events_dropped > 0);
        assert!(result.chars <= limit);
    }

    #[test]
    fn multiline_agent_text_becomes_one_line() {
        let events = vec![event("1", SemanticEventKind::AgentMessage { text: "one\ntwo\tthree".to_string() })];
        let text = build_context_excerpt(&brief(), &events, 12000).unwrap().text;
        assert!(text.contains("one two three"));
        assert!(!text.contains("one\ntwo"));
    }

    #[test]
    fn empty_input_is_none_but_task_only_is_some() {
        let mut empty = brief();
        empty.binding.agent_kind.clear();
        empty.operational_state.clear();
        empty.task = None;
        assert!(build_context_excerpt(&empty, &[], 12000).is_none());
        empty.task = Some("task".to_string());
        assert!(build_context_excerpt(&empty, &[], 12000).is_some());
    }

    // Built in pieces so no scanner mistakes the fixtures for real credentials.
    fn made_up_token() -> String {
        ["sk-ant-", "fixture-key_", "0123456789abcdefghijklmnop"].concat()
    }

    fn secret_in_each_field() -> (LiveSessionBrief, Vec<SemanticEventEnvelope>) {
        let token = made_up_token();
        let mut brief = brief();
        brief.task = Some(format!("task {token}"));
        brief.latest_instruction = Some("password: dummy-value".to_string());
        brief.activity_text = Some(format!("running {token}"));
        brief.checkpoint = Some(format!("checkpoint {token}"));
        brief.pending_prompt = Some(format!("use {token}?"));
        let events = vec![
            event("1", SemanticEventKind::UserMessage { kind: UserMessageKind::TaskStart, text: format!("user {token}"), digest: String::new() }),
            event("2", SemanticEventKind::AgentMessage { text: format!("agent {token}") }),
            event("3", SemanticEventKind::ToolStart { call_id: "open".to_string(), tool: "shell".to_string(), target: Some(format!("curl -H {token}")) }),
            event("4", SemanticEventKind::ToolEnd { call_id: "call".to_string(), tool: "shell".to_string(), target: Some(format!("export KEY={token}")), ok: true, failed: false, unmaskable_output: false, summary: Some(format!("printed {token}")) }),
            event("5", SemanticEventKind::Question { prompt_event_id: "question".to_string(), provider_call_id: "provider".to_string(), prompt: format!("send {token}?"), kind: PendingInputKind::FreeText, options: Vec::new() }),
            event("6", SemanticEventKind::FileChange { path: format!("notes/{token}"), change: "updated".to_string() }),
            event("7", SemanticEventKind::Error { fingerprint: "error".to_string(), text: format!("denied for {token}") }),
        ];
        (brief, events)
    }

    #[test]
    fn credentials_are_masked_in_every_field() {
        let (brief, events) = secret_in_each_field();
        let text = build_context_excerpt(&brief, &events, 12000).unwrap().text;
        assert!(!text.contains("fixture-key_"), "{text}");
        assert!(!text.contains("dummy-value"), "{text}");
        for kept in ["running", "checkpoint", "curl -H", "export KEY", "printed", "denied for"] {
            assert!(text.contains(kept), "{kept}: {text}");
        }
    }

    #[test]
    fn a_credential_is_masked_before_the_line_is_cut() {
        let events = vec![event("1", SemanticEventKind::AgentMessage { text: format!("{} {}", made_up_token(), "tail ".repeat(8)) })];
        let limit = build_context_excerpt(&brief(), &[], 12000).unwrap().chars + excerpt_ja::TRUNCATED_NOTE.chars().count() + 60;
        let text = build_context_excerpt(&brief(), &events, limit).unwrap().text;
        assert!(!text.contains("klmnop"), "{text}");
    }

    #[test]
    fn output_that_was_already_cut_is_left_out() {
        let cut: String = format!("{} {}", "x".repeat(140), made_up_token()).chars().take(PREVIEW_CHARS).collect();
        let mut brief = brief();
        brief.checkpoint = Some(cut.clone());
        let events = vec![event("1", SemanticEventKind::ToolEnd { call_id: "call".to_string(), tool: "shell".to_string(), target: None, ok: true, failed: false, unmaskable_output: false, summary: Some(cut) })];
        let text = build_context_excerpt(&brief, &events, 12000).unwrap().text;
        assert!(text.contains("shell"));
        assert!(!text.contains("sk-ant-"), "{text}");
    }

    #[test]
    fn a_field_that_cannot_be_masked_gives_no_excerpt() {
        let unmaskable = "creds: {password: *toy}".to_string();
        let events = vec![event("1", SemanticEventKind::Error { fingerprint: "error".to_string(), text: unmaskable.clone() })];
        assert!(build_context_excerpt(&brief(), &events, 12000).is_none());
        let mut held = brief();
        held.pending_prompt = Some(unmaskable);
        assert!(build_context_excerpt(&held, &[], 12000).is_none());
    }
}
