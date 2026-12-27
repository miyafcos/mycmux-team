//! A list selection must resolve to one existing conversation before a tab is created.

use super::OpenCheck;
use crate::commands::terminal::{check_list_session, ListSession};
use serde::Serialize;
use std::path::{Path, PathBuf};

impl OpenCheck {
    pub(crate) fn message(&self, kind: &str) -> &'static str {
        match self {
            Self::MissingRecord => "この会話の記録が見つかりません",
            Self::AmbiguousRecord => "同じ番号の記録が複数あるため、この会話を開けません",
            Self::MissingAccount => "このアカウントの登録がありません",
            Self::AccountMismatch => "この一覧からはアカウントを指定した会話を開けません",
            Self::MissingFolder if kind == "claude" => {
                "元のフォルダがありません。ほかの AI に引き継げます"
            }
            Self::MissingFolder => "元のフォルダがありません",
            Self::Ready { .. } | Self::AlreadyOpen { .. } => "",
        }
    }
}

#[derive(Serialize)]
pub(crate) struct CheckedSession {
    #[serde(flatten)]
    result: OpenCheck,
    #[serde(skip_serializing_if = "Option::is_none")]
    codex_source: Option<PathBuf>,
    #[serde(skip_serializing_if = "str::is_empty")]
    message: &'static str,
}

fn check_request(
    kind: &str,
    id: &str,
    account_id: Option<&str>,
    cwd: &str,
    source: Option<&Path>,
    registered: impl FnOnce(&str) -> bool,
    verify: impl FnOnce(&str, &str, &str, Option<&Path>) -> Result<ListSession, OpenCheck>,
) -> CheckedSession {
    let mut codex_source = None;
    let result = if let Some(account) = account_id {
        // Account-specific stores are excluded from the list. Never retry in another home.
        if registered(account) {
            OpenCheck::AccountMismatch
        } else {
            OpenCheck::MissingAccount
        }
    } else {
        match verify(kind, id, cwd, source) {
            Ok(checked) => {
                if checked.codex_home.is_some() {
                    codex_source = source.map(Path::to_owned);
                }
                OpenCheck::Ready {
                    kind: kind.into(),
                    id: id.into(),
                    account_id: None,
                    cwd: checked.cwd,
                }
            }
            Err(issue) => issue,
        }
    };
    CheckedSession {
        codex_source,
        message: result.message(kind),
        result,
    }
}

#[tauri::command]
pub(crate) async fn session_open_check(
    kind: String,
    id: String,
    account_id: Option<String>,
    cwd: String,
    source_path: Option<PathBuf>,
) -> Result<CheckedSession, String> {
    crate::util::task::run_blocking("session open check", move || {
        Ok(check_request(
            &kind,
            &id,
            account_id.as_deref(),
            &cwd,
            source_path.as_deref(),
            |account| {
                crate::agent_home_roots::base().is_some_and(|base| {
                    crate::cli_accounts::registered_profile_provider(base, account).is_ok()
                })
            },
            check_list_session,
        ))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::terminal::check_list_session_in;
    use serde_json::{json, Value};
    use std::fs;

    const ID: &str = "019bc371-82cf-7d82-ad0b-96d026aaca73";

    fn check(root: &Path, kind: &str, cwd: &str) -> Value {
        let answer = check_request(
            kind,
            ID,
            None,
            cwd,
            None,
            |_| panic!("no account lookup for default history"),
            |kind, id, cwd, _| check_list_session_in(kind, id, cwd, root),
        );
        serde_json::to_value(answer).unwrap()
    }

    #[test]
    fn only_one_logical_record_returns_the_selected_launch_identity() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let cwd = root.to_str().unwrap();
        let file = root.join(format!("rollout-2026-01-02T03-04-05-{ID}.jsonl.zst"));
        let missing = check(root, "codex", cwd);
        assert_eq!(missing["status"], "missing_record");
        assert_eq!(missing["message"], "この会話の記録が見つかりません");
        assert!(missing.get("id").is_none());

        fs::write(&file, [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        let ready =
            json!({"status": "ready", "kind": "codex", "id": ID, "account_id": null, "cwd": cwd});
        assert_eq!(check(root, "codex", cwd), ready);
        assert!(!file.with_extension("").exists());
        let transcript = json!({"type":"session_meta","payload":{"id":ID}}).to_string();
        fs::write(file.with_extension(""), &transcript).unwrap();
        assert_eq!(check(root, "codex", cwd), ready);
        fs::write(root.join(format!("rollout-other-{ID}.jsonl")), transcript).unwrap();
        let duplicate = check(root, "codex", cwd);
        assert_eq!(duplicate["status"], "ambiguous_record");
        assert!(duplicate.get("id").is_none());
    }

    #[test]
    fn ready_uses_the_original_claude_folder_even_when_the_later_one_is_gone() {
        let root = tempfile::tempdir().unwrap();
        let first = root.path().join("start");
        let later = root.path().join("later");
        fs::create_dir(&first).unwrap();
        let project = root.path().join(crate::pty::path_norm::claude_project_key(first.to_str().unwrap()));
        fs::create_dir(&project).unwrap();
        let first_line = json!({ "cwd": first, "sessionId": ID });
        let next_line = json!({ "cwd": later, "sessionId": ID });
        fs::write(project.join(format!("{ID}.jsonl")), format!("{first_line}\n{next_line}\n")).unwrap();
        for kind in ["claude", "claude-codex"] {
            let ready = check(root.path(), kind, later.to_str().unwrap());
            assert_eq!(ready["status"], "ready");
            assert_eq!(ready["cwd"], first.to_str().unwrap());
            assert_eq!(ready["id"], ID);
        }
    }

    #[test]
    fn only_configured_codex_records_need_a_source_for_the_launched_tab() {
        let user = tempfile::tempdir().unwrap();
        let normal = user.path().join(".codex/sessions");
        let configured = user.path().join("other");
        let sessions = configured.join("sessions");
        fs::create_dir_all(&normal).unwrap();
        fs::create_dir_all(&sessions).unwrap();
        let check_row = |path: &Path| {
            let answer = check_request(
                "codex", ID, None, user.path().to_str().unwrap(), Some(path),
                |_| unreachable!(),
                |_, id, cwd, source| crate::commands::terminal::check_codex_list_session(
                    id, cwd, source, Some(&normal), Some(&configured),
                ),
            );
            serde_json::to_value(answer).unwrap()
        };
        let recent = normal.join(format!("rollout-time-{ID}.jsonl"));
        let older = sessions.join(format!("rollout-time-{ID}.jsonl.zst"));
        fs::write(&recent, json!({"type":"session_meta", "payload":{"id":ID}}).to_string()).unwrap();
        let ready = check_row(&recent);
        assert_eq!(ready["status"], "ready");
        assert!(ready.get("codex_source").is_none());
        let missing = check_row(&older);
        assert_eq!(missing["status"], "missing_record");
        assert!(missing.get("codex_source").is_none());
        fs::write(&older, [0x28, 0xb5, 0x2f, 0xfd]).unwrap();
        let ready = check_row(&older);
        assert_eq!(ready["status"], "ready");
        assert_eq!(ready["codex_source"], older.to_str().unwrap());
    }

    #[test]
    fn removed_or_mismatched_accounts_never_launch_from_the_default_home() {
        for (exists, status) in [(true, "account_mismatch"), (false, "missing_account")] {
            let reply = check_request(
                "codex",
                ID,
                Some("other"),
                "/work",
                None,
                |key| {
                    assert_eq!(key, "other");
                    exists
                },
                |_, _, _, _| panic!("must not probe the global store"),
            );
            let response = serde_json::to_value(reply).unwrap();
            assert_eq!(response["status"], status);
            assert!(response.get("cwd").is_none());
        }
    }

    #[test]
    fn no_service_launches_in_another_folder_and_only_claude_suggests_handoff() {
        let temp = tempfile::tempdir().unwrap();
        let missing = temp.path().join("absent");
        let project = temp.path().join(crate::pty::path_norm::claude_project_key(missing.to_str().unwrap()));
        fs::create_dir(&project).unwrap();
        fs::write(project.join(format!("{ID}.jsonl")), json!({"cwd":missing}).to_string()).unwrap();
        for kind in ["claude", "claude-codex", "codex", "grok"] {
            let response = check(temp.path(), kind, missing.to_str().unwrap());
            assert_eq!(response["status"], "missing_folder");
            let message = response["message"].as_str().unwrap();
            assert!(message.starts_with("元のフォルダがありません"));
            assert_eq!(message.contains("ほかの AI"), kind == "claude");
            assert!(response.get("cwd").is_none());
        }
    }
}
