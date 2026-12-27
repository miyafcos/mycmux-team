//! The app's list is separate from the shared crsm cache format.

pub(crate) mod cache;
pub(crate) mod codex_state;
pub(crate) mod grok;
pub(crate) mod open_check;

use crsm_core::{list_all_sessions, ListOptions, SessionEntry};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct SessionRow {
    #[serde(flatten)]
    pub entry: SessionEntry,
    pub account_id: Option<String>,
    pub compressed: bool,
}

impl From<SessionEntry> for SessionRow {
    fn from(entry: SessionEntry) -> Self {
        let compressed = entry.transcript_path.as_deref()
            .is_some_and(|path| path.extension().is_some_and(|ext| ext == "zst"));
        Self { entry, account_id: None, compressed }
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub(crate) enum OpenCheck {
    Ready { kind: String, id: String, account_id: Option<String>, cwd: String },
    AlreadyOpen { window_label: String, tab_id: String },
    MissingRecord,
    AmbiguousRecord,
    AccountMismatch,
    MissingAccount,
    MissingFolder,
}

/// The first prompt launcher.ps1 and launcher.sh give a new task.
pub(crate) fn is_task_bootstrap(text: &str) -> bool {
    let text = text.trim();
    text.starts_with("Read '") && text.ends_with("' and follow the instructions in it.")
}

pub(crate) fn from_crsm(entries: Vec<SessionEntry>) -> Vec<SessionRow> {
    entries.into_iter()
        .filter(|entry| entry.has_user_messages)
        .map(SessionRow::from)
        .collect()
}

pub(crate) fn read_sessions() -> Result<Vec<SessionRow>, String> {
    let entries = list_all_sessions(&ListOptions { refresh: true, use_cache: true })
        .map_err(|error| error.to_string())?;
    Ok(from_crsm(entries))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn list_rows_preserve_the_flat_wire_fields_and_identify_the_record() {
        let entry: SessionEntry = serde_json::from_value(json!({
            "kind": "codex", "id": "abc", "cwd": "/work", "label": "title",
            "last_activity": "2026-01-02T00:00:00Z", "preview": "full preview",
            "source": "codex-jsonl", "source_path": "a.jsonl.zst",
            "transcript_path": "a.jsonl.zst", "files_modified": [], "incomplete_tasks": []
        })).unwrap();
        let mut row = SessionRow::from(entry);
        assert!(row.account_id.is_none());
        row.account_id = Some("other".into());
        let value = serde_json::to_value(&row).unwrap();
        assert_eq!(value["kind"], "codex");
        assert_eq!(value["id"], "abc");
        assert_eq!(value["account_id"], "other");
        assert_eq!(value["cwd"], "/work");
        assert_eq!(value["label"], "title");
        assert_eq!(value["last_activity"], "2026-01-02T00:00:00Z");
        assert_eq!(value["compressed"], true);
        let restored: SessionRow = serde_json::from_value(value).unwrap();
        assert_eq!(restored.entry.preview, "full preview");
        assert_eq!(restored.account_id, row.account_id);
    }

    #[test]
    fn only_a_verified_record_can_supply_launch_arguments() {
        let ready = OpenCheck::Ready {
            kind: "codex".into(), id: "abc".into(), account_id: None, cwd: "/work".into(),
        };
        assert_eq!(serde_json::to_value(ready).unwrap()["status"], "ready");
        let open = OpenCheck::AlreadyOpen { window_label: "second".into(), tab_id: "tab".into() };
        assert_eq!(serde_json::to_value(open).unwrap(),
            json!({"status": "already_open", "window_label": "second", "tab_id": "tab"}));
        for (answer, status) in [
            (OpenCheck::MissingRecord, "missing_record"),
            (OpenCheck::AmbiguousRecord, "ambiguous_record"),
            (OpenCheck::AccountMismatch, "account_mismatch"),
            (OpenCheck::MissingAccount, "missing_account"),
            (OpenCheck::MissingFolder, "missing_folder"),
        ] {
            assert_eq!(serde_json::to_value(answer).unwrap(), json!({"status": status}));
        }
    }
}
