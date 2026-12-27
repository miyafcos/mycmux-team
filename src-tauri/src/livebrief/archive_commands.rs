//! Async IPC boundary; authorization uses the existing exact mapping only.
use super::archive::{self, BodyPage, Descriptor, Page, PageRequest};
use super::display_records;
use crate::commands::session_mapping::agent_mappings_for_ids;
use crate::pty::manager::SessionManager;
use tauri::{Manager, Window};

fn authorize_reader(manager: &SessionManager, owner: &str, id: &str) -> Result<(), String> {
    let descriptor = archive::descriptor(owner, id)?;
    authorize(manager, owner, &descriptor).map_err(|_| "bindingChanged".into())
}

fn authorize(manager: &SessionManager, owner: &str, request: &Descriptor) -> Result<(), String> {
    if display_records::enabled() {
        let pty = request.pty_session_id.as_str();
        let mappings = agent_mappings_for_ids([pty]);
        return display_records::authorize(
            manager,
            pty,
            &request.expected_agent_kind,
            &request.expected_agent_session_id,
            mappings.get(pty),
        );
    }
    let mappings = agent_mappings_for_ids([&request.pty_session_id, &request.tab_id]);
    let mapping = mappings
        .get(&request.pty_session_id)
        .or_else(|| mappings.get(&request.tab_id));
    match mapping {
        Some(mapping)
            if mapping.agent_kind.as_deref() == Some(request.expected_agent_kind.as_str())
                && mapping.session_id == request.expected_agent_session_id =>
        {
            Ok(())
        }
        Some(_) => Err("identityMismatch".into()),
        None if archive::accepted(owner, request) => Ok(()),
        None => Err("unlinked".into()),
    }
}
fn root(
    kind: &str,
    id: &str,
    pty: &str,
    working_dir: Option<&str>,
) -> Result<std::path::PathBuf, String> {
    if display_records::enabled() {
        let path = display_records::locate(kind, id, pty, working_dir)?;
        return display_records::display_archive_root(kind, &path);
    }
    if let Some(provider) = crate::agent_home_roots::provider(kind) {
        if !crate::test_profile::is_active() {
            let roots = if pty.is_empty() {
                crate::agent_home_roots::all(provider)
            } else {
                crate::agent_home_roots::for_session(provider, pty)?
            };
            return archive_root_in(&roots, provider, id);
        }
    }
    let root = if crate::test_profile::is_active() {
        crate::test_profile::agent_projects_dir(kind)
    } else {
        match kind {
            "claude" => crate::ailog::claude_root(),
            "claude-codex" => crate::ailog::claude_codex_root(),
            _ => None,
        }
    };
    root.ok_or("recordMissing".into())
}

fn archive_root_in(
    roots: &[crate::agent_home_roots::RecordRoot],
    provider: crate::cli_accounts::CliProvider,
    id: &str,
) -> Result<std::path::PathBuf, String> {
    use crate::agent_home_roots;
    let found = if provider == crate::cli_accounts::CliProvider::Codex {
        let plain = |path: &std::path::Path| {
            crate::commands::terminal::list_record_metadata(path).is_some_and(|m| m.is_file())
        };
        agent_home_roots::try_find_unique_with_global(
            roots,
            provider,
            id,
            |root| archive::codex_history_paths(root, id),
            |next, previous| !plain(previous) && plain(next),
        )?
    } else {
        agent_home_roots::find_unique(roots, provider, id)?
    };
    found.map(|(root, _)| root.path).ok_or("recordMissing".into())
}

#[tauri::command(async)]
pub async fn open_transcript_history(window: Window, request: Descriptor) -> Result<Page, String> {
    let owner = window.label().to_string();
    let app = window.app_handle().clone();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    let metadata = window.state::<crate::AppState>().metadata_store.clone();
    crate::util::task::run_blocking("open_transcript_history", move || {
        if app.get_window(&owner).is_none() {
            return Err("cursorExpired".into());
        }
        authorize(&manager, &owner, &request)?;
        let result = archive::open(
            &owner,
            request.clone(),
            root(
                &request.expected_agent_kind,
                &request.expected_agent_session_id,
                &request.pty_session_id,
                metadata
                    .get(&request.pty_session_id)
                    .as_ref()
                    .map(|v| v.cwd.as_str()),
            )?,
        )?;
        if app.get_window(&owner).is_none() {
            archive::close(&owner, &result.reader_id);
            return Err("cursorExpired".into());
        }
        if let Err(error) = authorize(&manager, &owner, &request) {
            archive::close(&owner, &result.reader_id);
            return Err(error);
        }
        Ok(result)
    })
    .await
}
#[tauri::command(async)]
pub async fn read_transcript_history_page(
    window: Window,
    request: PageRequest,
) -> Result<Page, String> {
    let owner = window.label().to_string();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    crate::util::task::run_blocking("read_transcript_history_page", move || {
        if display_records::enabled() {
            authorize_reader(&manager, &owner, &request.reader_id)?;
        }
        archive::page(&owner, request)
    })
    .await
}
#[tauri::command(async)]
pub async fn refresh_transcript_history_tail(
    window: Window,
    reader_id: String,
    after_cursor: String,
) -> Result<Page, String> {
    let owner = window.label().to_string();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    crate::util::task::run_blocking("refresh_transcript_history_tail", move || {
        authorize_reader(&manager, &owner, &reader_id)?;
        archive::refresh(&owner, &reader_id, &after_cursor)
    })
    .await
}
#[tauri::command(async)]
pub async fn read_transcript_history_image(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    window: Window,
    request: Descriptor,
    item_id: String,
) -> Result<tauri::ipc::Response, String> {
    let owner = window.label().to_string();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    crate::util::task::run_blocking("read_transcript_history_image", move || {
        authorize(&manager, &owner, &request)?;
        let bytes = archive::image(&owner, &request, &item_id)?;
        authorize(&manager, &owner, &request)?;
        Ok(tauri::ipc::Response::new(bytes))
    })
    .await
}

#[tauri::command(async)]
pub async fn read_transcript_history_body(
    window: Window,
    reader_id: String,
    body_ref: String,
    cursor: Option<String>,
) -> Result<BodyPage, String> {
    let owner = window.label().to_string();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    crate::util::task::run_blocking("read_transcript_history_body", move || {
        if display_records::enabled() {
            authorize_reader(&manager, &owner, &reader_id)?;
        }
        archive::body(&owner, &reader_id, &body_ref, cursor.as_deref())
    })
    .await
}
#[tauri::command(async)]
pub async fn close_transcript_history(window: Window, reader_id: String) -> Result<(), String> {
    let owner = window.label().to_string();
    crate::util::task::run_blocking("close_transcript_history", move || {
        archive::close(&owner, &reader_id);
        Ok(())
    })
    .await
}
#[tauri::command(async)]
pub async fn heartbeat_transcript_history(
    window: Window,
    reader_id: String,
) -> Result<archive::Heartbeat, String> {
    let owner = window.label().to_string();
    let manager = window.state::<crate::AppState>().session_manager.clone();
    crate::util::task::run_blocking("heartbeat_transcript_history", move || {
        authorize_reader(&manager, &owner, &reader_id)?;
        archive::heartbeat(&owner, &reader_id)
    })
    .await
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent_home_roots::{self, Origin, RecordRoot, AMBIGUOUS};
    use crate::cli_accounts::CliProvider::Codex;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn codex_history_finds_a_linked_day_without_widening_other_readers() {
        let id = "aaaaaaaa-1111-4222-8333-000000000000";
        let home = tempfile::tempdir().unwrap();
        let storage = tempfile::tempdir().unwrap();
        let global = RecordRoot { origin: Origin::Global, path: home.path().join("sessions") };
        let day = global.path.join("2026/09/12");
        fs::create_dir_all(day.parent().unwrap()).unwrap();
        symlink(storage.path(), &day).unwrap();
        let file = format!("rollout-time-{id}.jsonl");
        let path = day.join(&file);
        let roots = std::slice::from_ref(&global);
        let lookup = || archive_root_in(roots, Codex, id);
        fs::write(path.with_extension("jsonl.zst"), b"compressed").unwrap();
        assert_eq!(lookup().unwrap(), global.path);
        fs::write(&path, format!("{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"{id}\"}}}}\n")).unwrap();
        assert_eq!(lookup().unwrap(), global.path);
        assert!(agent_home_roots::find_unique(roots, Codex, id).unwrap().is_none());
        let account = RecordRoot {
            origin: Origin::AccountHome { provider: Codex, profile_id: "codex-A".into() },
            path: home.path().join("cli_account_homes/codex/codex-A/sessions"),
        };
        let linked = account.path.join("2026/09/12");
        fs::create_dir_all(linked.parent().unwrap()).unwrap();
        symlink(storage.path(), &linked).unwrap();
        assert_eq!(archive_root_in(std::slice::from_ref(&account), Codex, id).unwrap_err(), "recordMissing");
        fs::write(account.path.join(file), b"other").unwrap();
        assert_eq!(archive_root_in(&[global, account], Codex, id).unwrap_err(), AMBIGUOUS);
    }
}
