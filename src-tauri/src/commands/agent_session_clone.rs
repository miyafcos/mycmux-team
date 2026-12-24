use std::path::Path;

use crate::agent_transcript::{
    clone_claude_transcript, import_codex_transcript, locate_claude_transcript_exact,
    locate_codex_transcript,
};
use crate::pty::path_norm::claude_project_key;

#[derive(serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub struct DuplicateAgentSessionResult {
    pub agent_kind: String,
    pub source_session_id: String,
    pub new_session_id: String,
    pub resolved_cwd: String,
}

fn duplicate_agent_session_in_home(kind: &str, session_id: &str, resolved_cwd: &str, home: &Path) -> Result<DuplicateAgentSessionResult, String> {
    let roots = if let Some(provider) = crate::agent_home_roots::provider(kind) {
        let mut roots = crate::agent_home_roots::accounts(provider);
        let folder = if kind == "codex" { ".codex" } else { ".grok" };
        roots.push(crate::agent_home_roots::RecordRoot { origin: crate::agent_home_roots::Origin::Global, path: home.join(folder).join("sessions") });
        if kind == "codex" { roots.push(crate::agent_home_roots::RecordRoot { origin: crate::agent_home_roots::Origin::Global, path: home.join(folder).join("archived_sessions") }); }
        roots
    } else { Vec::new() };
    duplicate_agent_session_in_roots(kind, session_id, resolved_cwd, home, &roots)
}

fn duplicate_agent_session_in_roots(kind: &str, session_id: &str, resolved_cwd: &str, home: &Path, roots: &[crate::agent_home_roots::RecordRoot]) -> Result<DuplicateAgentSessionResult, String> {
    if let Some(provider) = crate::agent_home_roots::provider(kind) { crate::agent_home_roots::reject_home_session(roots, provider, session_id)?; }
    let new_session_id = match kind {
        "claude" | "claude-codex" => {
            let projects = if kind == "claude" {
                home.join(".claude").join("projects")
            } else {
                home.join(".claude-codex").join("config").join("projects")
            };
            let source = locate_claude_transcript_exact(&projects, resolved_cwd, session_id)?;
            let new_session_id = uuid::Uuid::new_v4().to_string();
            let target = projects.join(claude_project_key(resolved_cwd)).join(format!("{new_session_id}.jsonl"));
            if kind == "claude" {
                let runtime = crate::test_profile::runtime_dir_from(home.to_path_buf());
                let profile = crate::claude_launch::read_session(&runtime, session_id)?;
                crate::claude_launch::publish_transcript(&target, &runtime, &new_session_id, profile.as_ref(),
                    |staged| clone_claude_transcript(&source, staged, &new_session_id))?;
            } else { clone_claude_transcript(&source, &target, &new_session_id)?; }
            new_session_id
        }
        "codex" => {
            let sessions = home.join(".codex").join("sessions");
            let root = crate::agent_home_roots::find_unique(roots, crate::cli_accounts::CliProvider::Codex, session_id)?.map(|(root,_)|root.path).unwrap_or_else(||sessions.clone());
            let (source, _) = locate_codex_transcript(&root, resolved_cwd, Some(session_id))?;
            import_codex_transcript(&source, &sessions, session_id, resolved_cwd)?
        }
        _ => return Err(format!("Unsupported agent kind: {kind}")),
    };
    Ok(DuplicateAgentSessionResult {
        agent_kind: kind.to_string(),
        source_session_id: session_id.to_string(),
        new_session_id,
        resolved_cwd: resolved_cwd.to_string(),
    })
}

#[tauri::command(async)]
pub async fn duplicate_agent_session(kind: String, session_id: String, cwd: Option<String>) -> Result<DuplicateAgentSessionResult, String> {
    crate::util::task::run_blocking("duplicate_agent_session", move || {
        let resolved_cwd = crate::commands::terminal::resolve_launch_cwd(cwd.as_deref())
            .ok_or_else(|| "Failed to resolve launch working directory".to_string())?;
        let home = dirs::home_dir().ok_or_else(|| "Failed to resolve home directory".to_string())?;
        duplicate_agent_session_in_home(&kind, &session_id, &resolved_cwd, &home)
    }).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn claude_record() -> &'static str { r#"{"type":"user","message":{"content":"hello"}}"# }
    fn codex_meta(id: &str, cwd: &str) -> String {
        serde_json::json!({"type":"session_meta","payload":{"id":id,"session_id":id,"cwd":cwd}}).to_string()
    }
    fn claude_source(home: &Path, id: &str, contents: &str) -> std::path::PathBuf {
        let source = home.join(".claude/projects/other-key").join(format!("{id}.jsonl"));
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, contents).unwrap();
        source
    }

    #[test]
    fn claude_clone_finds_another_project_and_uses_destination_key() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\destination";
        claude_source(temp.path(), &id, &format!("{}\n", claude_record()));
        let result = duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).unwrap();
        assert!(temp.path().join(".claude/projects").join(claude_project_key(cwd)).join(format!("{}.jsonl", result.new_session_id)).is_file());
    }
    #[test]
    fn real_clone_keeps_its_profile_and_failed_profile_publication_leaves_no_history() {
        let temp = tempfile::tempdir().unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let cwd = "clone-profile";
        let source = claude_source(temp.path(), &id, &format!("{}\n", claude_record()));
        let destination = temp.path().join(".claude/projects").join(claude_project_key(cwd));
        fs::create_dir_all(&destination).unwrap();
        let runtime = crate::test_profile::runtime_dir_from(temp.path().to_path_buf());
        let profile: crate::claude_launch::Profile = serde_json::from_str(r#"{"collab":{"agy":{}}}"#).unwrap();
        crate::claude_launch::record(&runtime,&id,&profile).unwrap();
        // Keep the source readable and make publishing another required marker fail.
        let required = runtime.join(crate::claude_launch::REQUIRED);
        let saved = runtime.join("saved-markers");
        fs::rename(&required,&saved).unwrap(); fs::write(&required,b"blocked").unwrap();
        assert!(duplicate_agent_session_in_home("claude",&id,cwd,temp.path()).is_err());
        assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 1);
        assert!(source.is_file());
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 0);
        fs::remove_file(&required).unwrap(); fs::rename(&saved,&required).unwrap();
        let child = duplicate_agent_session_in_home("claude",&id,cwd,temp.path()).unwrap().new_session_id;
        let copied = crate::claude_launch::read_session(&runtime,&child).unwrap().unwrap();
        assert_eq!(copied,profile);
        assert_eq!(crate::claude_launch::read_session(&runtime,&id).unwrap(),Some(profile));
        let mut args = vec!["--resume".to_string(), child.clone()];
        let mut env = std::collections::HashMap::new();
        super::super::terminal::claude_launch::prepare(&runtime, "claude", &mut args, &mut env, None).unwrap();
        let settings_index = args.iter().position(|arg| arg == "--settings").unwrap() + 1;
        let value: serde_json::Value = serde_json::from_slice(&fs::read(&args[settings_index]).unwrap()).unwrap();
        assert_eq!(value["env"]["MYCMUX_COLLAB"], "agy");
        assert_eq!(fs::read_dir(&destination).unwrap().count(), 1);
        assert!(destination.join(format!("{child}.jsonl")).is_file());
        assert_eq!(fs::read_dir(source.parent().unwrap()).unwrap().count(), 1);
    }
    // The session list takes the id from the records, so a copy that kept the
    // source id would hide one of the two conversations.
    #[test]
    fn claude_clone_records_carry_the_new_session_id() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\identity";
        let record = |id: &str| format!("{{\"type\":\"user\",\"sessionId\":\"{id}\",\"message\":{{\"content\":\"keep me\"}}}}\n");
        for (kind, root) in [("claude", ".claude/projects"), ("claude-codex", ".claude-codex/config/projects")] {
            let source = temp.path().join(root).join(claude_project_key(cwd)).join(format!("{id}.jsonl"));
            fs::create_dir_all(source.parent().unwrap()).unwrap();
            fs::write(&source, record(&id)).unwrap();
            let child = duplicate_agent_session_in_home(kind, &id, cwd, temp.path()).unwrap().new_session_id;
            assert_eq!(fs::read_to_string(source.with_file_name(format!("{child}.jsonl"))).unwrap(), record(&child));
            assert_eq!(fs::read_to_string(&source).unwrap(), record(&id));
        }
    }
    #[test]
    fn claude_clone_leaves_source_unchanged() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\unchanged";
        let source = claude_source(temp.path(), &id, &format!("{}\n", claude_record())); let before = fs::read(&source).unwrap();
        duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).unwrap(); assert_eq!(fs::read(source).unwrap(), before);
    }
    #[test]
    fn clone_drops_incomplete_final_record() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\complete";
        claude_source(temp.path(), &id, &format!("{}\n{{\"partial\":", claude_record()));
        let result = duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).unwrap();
        assert_eq!(fs::read_to_string(temp.path().join(".claude/projects").join(claude_project_key(cwd)).join(format!("{}.jsonl", result.new_session_id))).unwrap(), format!("{}\n", claude_record()));
    }
    // A file that simply ends without its newline is complete, not torn. Savepoint
    // bundles are written that way at rest, so dropping the record here would lose
    // the last conversation turn of every cloned session.
    #[test]
    fn clone_keeps_a_valid_final_record_that_lacks_its_newline() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\unterminated";
        claude_source(temp.path(), &id, &format!("{}\n{}", claude_record(), claude_record()));
        let result = duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).unwrap();
        assert_eq!(fs::read_to_string(temp.path().join(".claude/projects").join(claude_project_key(cwd)).join(format!("{}.jsonl", result.new_session_id))).unwrap(), format!("{}\n{}\n", claude_record(), claude_record()));
    }
    #[test]
    fn codex_clone_rewrites_payload_id_session_and_cwd() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\codex";
        let source = temp.path().join(".codex/sessions/2026/01/01").join(format!("rollout-2026-01-01T00-00-00-{id}.jsonl")); fs::create_dir_all(source.parent().unwrap()).unwrap(); fs::write(&source, format!("{}\n{{\"type\":\"response_item\"}}\n", codex_meta(&id, "old"))).unwrap();
        let result = duplicate_agent_session_in_home("codex", &id, cwd, temp.path()).unwrap();
        let expected = temp.path().join(".codex/sessions"); let mut found = None; let mut dirs = vec![expected]; while let Some(dir) = dirs.pop() { for entry in fs::read_dir(dir).unwrap().flatten() { let path = entry.path(); if path.is_dir() { dirs.push(path) } else if path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(&format!("-{}.jsonl", result.new_session_id))) { found = Some(path) } } }
        let value: serde_json::Value = serde_json::from_str(fs::read_to_string(found.unwrap()).unwrap().lines().next().unwrap()).unwrap(); assert_eq!(value["payload"]["id"], result.new_session_id); assert_eq!(value["payload"]["session_id"], result.new_session_id); assert_eq!(value["payload"]["cwd"], cwd);
    }
    #[test]
    fn clone_is_written_at_the_restore_lookup_path() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\restore";
        claude_source(temp.path(), &id, &format!("{}\n", claude_record())); let result = duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).unwrap();
        assert!(temp.path().join(".claude/projects").join(claude_project_key(cwd)).join(format!("{}.jsonl", result.new_session_id)).is_file());
    }
    #[test]
    fn missing_source_fails_without_latest_fallback() {
        let temp = tempfile::tempdir().unwrap(); let id = uuid::Uuid::new_v4().to_string(); let cwd = r"C:\work\missing";
        claude_source(temp.path(), &uuid::Uuid::new_v4().to_string(), &format!("{}\n", claude_record()));
        assert!(duplicate_agent_session_in_home("claude", &id, cwd, temp.path()).is_err());
    }
}

#[cfg(test)]
mod account_home_clone_tests {
    use super::*;
    use crate::{agent_home_roots::{Origin,RecordRoot,HOME_SESSION_UNSUPPORTED},cli_accounts::CliProvider};
    #[test]
    fn home_clone_is_rejected_before_global_fallback_or_writing() {
        let dir=tempfile::tempdir().unwrap();let home=dir.path().join("global");
        let root=RecordRoot {origin:Origin::AccountHome {provider:CliProvider::Codex,profile_id:"codex-A".into()},path:dir.path().join("base/cli_account_homes/codex/codex-A/sessions")};
        let id="11111111-1111-4111-8111-111111111111";std::fs::create_dir_all(&root.path).unwrap();std::fs::write(root.path.join(format!("rollout-{id}.jsonl")),"{}\n").unwrap();
        let error=duplicate_agent_session_in_roots("codex",id,"/same/cwd",&home,&[root]).err().unwrap();
        assert_eq!(error,HOME_SESSION_UNSUPPORTED);assert!(!home.exists());
    }
}
