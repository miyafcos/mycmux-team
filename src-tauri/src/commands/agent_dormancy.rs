//! A durable conversation receipt before stopping a completed agent process.
use std::fs;
use std::io::{BufReader, BufWriter};
use crate::util::{atomic_write::AtomicWrite, disk_space};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::livebrief::LiveSessionEvents;
use crate::AppState;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DormancyRecordReceipt {
    pub pty_session_id: String,
    pub agent_kind: String,
    pub agent_session_id: String,
    pub pty_generation: u64,
    pub saved_at: u64,
    pub bytes: u64,
}

fn record_path(root: &Path, kind: &str, session_id: &str) -> Result<PathBuf, String> {
    if !matches!(kind, "claude" | "codex") {
        return Err("Unsupported dormant agent kind".into());
    }
    uuid::Uuid::parse_str(session_id).map_err(|_| "Invalid dormant conversation id".to_string())?;
    Ok(root.join("dormancy-records").join(kind).join(format!("{session_id}.jsonl")))
}

fn require_record_space(target: &Path, additional: u64) -> Result<(), String> {
    match disk_space::available(target) {
        Some(bytes) if bytes >= disk_space::FLOOR.saturating_add(additional) => Ok(()),
        Some(_) => Err("控えの保存先に十分な空き容量がないため、休止を見送りました。保存後に 3 GiB 以上の空きが必要です。".into()),
        None => Err("控えの保存先の空き容量を確認できないため、休止を見送りました。".into()),
    }
}

fn save_record(source: &Path, target: &Path, kind: &str, session_id: &str, pty: &str, generation: u64) -> Result<DormancyRecordReceipt, String> {
    let before = fs::metadata(source).map_err(|error| format!("Cannot inspect conversation record: {error}"))?;
    if before.len() == 0 { return Err("Conversation record is empty".into()); }
    // The temp file and the unread receipt must coexist until replacement.
    require_record_space(target, before.len().saturating_add(1))?;
    let input = crate::transcript_io::TranscriptFile::open("agent_dormancy", source).map_err(|e| e.to_string())?;
    AtomicWrite::new("dormancy record", "Failed to install dormancy record")
        .create_parents()
        .write_before_install(target, |file| {
            crate::livebrief::write_dormancy_record(
                BufReader::new(input), BufWriter::new(file), before.len(), kind, session_id, pty,
            )
        }, || {
            let after = fs::metadata(source).map_err(|error| error.to_string())?;
            if before.len() != after.len() || before.modified().ok() != after.modified().ok() {
                return Err("Conversation changed while its record was being saved".into());
            }
            require_record_space(target, 0)
        })?;
    let bytes = fs::metadata(target).map_err(|error| error.to_string())?.len();
    if bytes == 0 { return Err("Saved conversation record is empty".into()); }
    Ok(DormancyRecordReceipt {
        pty_session_id: pty.into(), agent_kind: kind.into(), agent_session_id: session_id.into(),
        pty_generation: generation, saved_at: crate::session_state::unix_epoch_millis(), bytes,
    })
}

#[tauri::command(async)]
pub async fn save_agent_dormancy_record(app: AppHandle, state: State<'_, AppState>, pty_session_id: String, agent_kind: String, agent_session_id: String) -> Result<DormancyRecordReceipt, String> {
    let root = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let target = record_path(&root, &agent_kind, &agent_session_id)?;
    let manager = state.session_manager.clone();
    let statuses = state.session_state_store.clone();
    crate::util::task::run_blocking("save_agent_dormancy_record", move || {
        let identity = manager.trusted_agent_identity(&pty_session_id).ok_or("Conversation identity is unconfirmed")?;
        if identity.kind != agent_kind || identity.session_id != agent_session_id {
            return Err("Conversation identity changed".into());
        }
        let (generation, _) = manager.session_observation(&pty_session_id).ok_or("Agent process is unavailable")?;
        if statuses.current_view(&pty_session_id).is_some_and(|view| {
            !matches!(view.attention.kind, crate::session_state::AttentionKind::None | crate::session_state::AttentionKind::Done)
        }) { return Err("Conversation needs attention".into()); }
        let source = crate::livebrief::locate_transcript_for_session(&agent_kind, &agent_session_id, &pty_session_id)?.ok_or("Conversation record was not found")?;
        let receipt = save_record(&source, &target, &agent_kind, &agent_session_id, &pty_session_id, generation)?;
        if manager.session_observation(&pty_session_id).map(|value| value.0) != Some(generation)
            || manager.trusted_agent_identity(&pty_session_id).is_none_or(|value| value.kind != agent_kind || value.session_id != agent_session_id) {
            return Err("Agent process changed while saving its record".into());
        }
        Ok(receipt)
    }).await
}

#[tauri::command(async)]
pub async fn get_agent_dormancy_record(app: AppHandle, pty_session_id: String, agent_kind: String, agent_session_id: String) -> Result<LiveSessionEvents, String> {
    let root = app.path().app_data_dir().map_err(|error| error.to_string())?;
    let path = record_path(&root, &agent_kind, &agent_session_id)?;
    crate::util::task::run_blocking("get_agent_dormancy_record", move || {
        crate::livebrief::read_dormancy_record_events(&path, &agent_kind, &agent_session_id, &pty_session_id)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    const SID: &str = "11111111-1111-4111-8111-111111111111";
    const COMPLETE: &str = "{\"type\":\"user\",\"message\":{\"content\":\"Inspect the example\"}}\n{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":[{\"type\":\"text\",\"text\":\"The example is complete\"}]}}\n";

    #[test]
    fn completed_conversation_is_saved_and_readable_without_the_source() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, COMPLETE).unwrap();
        let target = record_path(dir.path(), "claude", SID).unwrap();
        let receipt = save_record(&source, &target, "claude", SID, "pty", 7).unwrap();
        assert!(receipt.bytes > 0);
        assert_eq!(receipt.pty_generation, 7);
        fs::rename(&source, dir.path().join("moved-source.jsonl")).unwrap();
        let events = crate::livebrief::read_dormancy_record_events(&target, "claude", SID, "pty").unwrap();
        assert_eq!(events.telemetry_health, "ended");
        assert_eq!(events.events.len(), 2);
    }

    #[test]
    fn incomplete_or_empty_transcripts_never_produce_a_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        for body in [String::new(), format!("{COMPLETE}{{\"type\":\"assistant\""), format!("{COMPLETE}{{\"type\":\"user\",\"message\":{{\"content\":\"Next task\"}}}}\n")] {
            fs::write(&source, body).unwrap();
            assert!(save_record(&source, &target, "claude", SID, "pty", 1).is_err());
            assert!(!target.exists());
        }
    }

    #[test]
    fn an_unwritable_record_destination_never_produces_a_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, COMPLETE).unwrap();
        let parent = dir.path().join("file-as-parent");
        fs::write(&parent, "occupied").unwrap();
        assert!(save_record(&source, &parent.join("record.jsonl"), "claude", SID, "pty", 1).is_err());
    }

    #[test]
    fn codex_completed_reply_is_readable_from_the_saved_record() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, concat!(
            "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"Inspect the example\"}}\n",
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"The example is complete\"}]}}\n"
        )).unwrap();
        let target = record_path(dir.path(), "codex", SID).unwrap();
        let receipt = save_record(&source, &target, "codex", SID, "pty", 8).unwrap();
        assert_eq!(receipt.agent_kind, "codex");
        let events = crate::livebrief::read_dormancy_record_events(&target, "codex", SID, "pty").unwrap();
        assert_eq!(events.events.len(), 2);
    }

    #[test]
    fn a_pending_question_never_produces_a_completion_receipt() {
        let dir = tempfile::tempdir().unwrap(); let _unit_home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        fs::write(&source, format!("{COMPLETE}{{\"type\":\"assistant\",\"message\":{{\"content\":[{{\"type\":\"tool_use\",\"id\":\"question-1\",\"name\":\"AskUserQuestion\",\"input\":{{\"questions\":[{{\"question\":\"Proceed?\",\"options\":[{{\"label\":\"Yes\"}},{{\"label\":\"No\"}}]}}]}}}}]}}}}\n")).unwrap();
        let target = record_path(dir.path(), "claude", SID).unwrap();
        assert!(save_record(&source, &target, "claude", SID, "pty", 1).is_err());
        assert!(!target.exists());
    }

    #[test]
    fn storage_dormancy_reads_the_original_once_and_validates_the_copied_reply() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        fs::write(&source, COMPLETE).unwrap();
        save_record(&source, &target, "claude", SID, "pty", 7).unwrap();
        assert_eq!(crate::transcript_io::bytes_read(&source), COMPLETE.len() as u64);
        assert_eq!(fs::read_to_string(&target).unwrap(), COMPLETE);
        // A complete JSON object without its LF is copied with a newline.
        // The verification must see the same last instruction as the copy.
        fs::write(&source, format!(r#"{COMPLETE}{{"type":"user","message":{{"content":"Next"}}}}"#)).unwrap();
        assert!(save_record(&source, &target, "claude", SID, "pty", 7).is_err());
        assert_eq!(fs::read_to_string(&target).unwrap(), COMPLETE);
    }

    #[test]
    fn storage_dormancy_low_space_preserves_the_previous_receipt_and_process() {
        let dir = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&dir);
        let source = dir.path().join("source.jsonl");
        let target = record_path(dir.path(), "claude", SID).unwrap();
        fs::write(&source, COMPLETE).unwrap();
        fs::create_dir_all(target.parent().unwrap()).unwrap();
        fs::write(&target, "unread").unwrap();
        for available in [Some((3 << 30) - 1), None] {
            crate::util::disk_space::simulate(&target, available);
            let reason = save_record(&source, &target, "claude", SID, "pty", 7).unwrap_err();
            assert!(reason.contains("空き容量") && reason.contains("休止"), "{reason}");
            assert_eq!(fs::read_to_string(&target).unwrap(), "unread");
            assert_eq!(crate::transcript_io::bytes_read(&source), 0);
        }
    }

    #[test]
    fn record_paths_reject_unsupported_agents_and_path_components() {
        assert!(record_path(Path::new("example"), "shell", SID).is_err());
        assert!(record_path(Path::new("example"), "claude", "../../other").is_err());
    }
}
