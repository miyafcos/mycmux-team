pub mod ailog;

pub(crate) const EPHEMERAL_LAUNCH_ENV_KEYS: &[&str] = &[
    "MYCMUX_RESUME",
    "MYCMUX_SESSION_ID",
    "MYCMUX_AGENT_KIND",
    "MYCMUX_RESUME_FORK",
    "MYCMUX_LAUNCH_TARGET",
    "MYCMUX_LAUNCH_ACCOUNT",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CODEX_HOME",
    "GROK_HOME",
    "CODEX_SQLITE_HOME",
    "GROK_AUTH_PATH",
    "MYCMUX_GROK_KEEPALIVE",
    "GROK_LEADER_SOCKET",
    "MYCMUX_ACCOUNT_HOME_KIND",
    "MYCMUX_CLI_LOGIN_ID",
    "MYCMUX_LAUNCH_COMMAND",
    "MYCMUX_LAUNCH_MODEL",
    "MYCMUX_LAUNCH_EFFORT",
    "MYCMUX_LAUNCH_SKILL",
    "MYCMUX_LAUNCH_CODEX_COLLAB",
    "MYCMUX_LAUNCH_COLLAB",
    "MYCMUX_LAUNCH_SUBAGENT_MODELS",
    "MYCMUX_LAUNCH_COLLAB_CODEX_MODELS",
    "MYCMUX_LAUNCH_COLLAB_CODEX_EFFORT",
    "MYCMUX_LAUNCH_COLLAB_AGY_MODELS",
    "MYCMUX_LAUNCH_COLLAB_AGY_EFFORT",
    "MYCMUX_LAUNCH_COLLAB_GROK_MODELS",
    "MYCMUX_LAUNCH_COLLAB_GROK_EFFORT",
    "MYCMUX_LAUNCH_PROFILE",
    "MYCMUX_LAUNCH_PROFILE_RECORD",
    "MYCMUX_LAUNCH_CLAUDE_FRESH",
    "CODEX_COLLAB",
    "AGY_COLLAB",
    "GROK_COLLAB",
    "MYCMUX_COLLAB",
    "MYCMUX_COLLAB_CODEX_MODELS",
    "MYCMUX_COLLAB_CODEX_EFFORT",
    "MYCMUX_COLLAB_AGY_MODELS",
    "MYCMUX_COLLAB_AGY_EFFORT",
    "MYCMUX_COLLAB_GROK_MODELS",
    "MYCMUX_COLLAB_GROK_EFFORT",
    "MYCMUX_SUBAGENT_MODELS",
    // Retired single-model keys are still stripped from inherited or persisted env.
    "MYCMUX_LAUNCH_SUBAGENT_MODEL",
    "MYCMUX_LAUNCH_COLLAB_CODEX_MODEL",
    "MYCMUX_LAUNCH_COLLAB_AGY_MODEL",
    "MYCMUX_LAUNCH_PROFILE_SUBAGENT_MODEL",
    "MYCMUX_COLLAB_CODEX_MODEL",
    "MYCMUX_COLLAB_AGY_MODEL",
    "MYCMUX_HANDOFF",
    "MYCMUX_HANDOFF_FROM",
    "MYCMUX_HANDOFF_PROMPT_FILE",
    "MYCMUX_HANDOFF_FROM_SESSION",
    "MYCMUX_HANDOFF_LAUNCH_KIND",
    "MYCMUX_HANDOFF_PROMPT_TEXT",
    "MYCMUX_LAUNCH_KIND",
    "MYCMUX_CODEX_RESTORE_REASON",
    "MYCMUX_CODEX_RESTORE_GENERATION",
    "MYCMUX_PANE_SESSION_ID",
    "MYCMUX_TAB_ID",
    "MYCMUX_HTML_OUT",
    "MYCMUX_MARKDOWN_OUT",
    "MYCMUX_ARTIFACTS_DIR",
    "MYCMUX_RUNTIME_DIR",
    "MYCMUX_TEST_PROFILE",
    "MYCMUX_TEST_LIVE_RECORDS",
    "MYCMUX_HOOK_CAP",
    "__CMUX_LAUNCHER_DONE",
];

// e2e uses its marked fixture home; unit tests use owned temporary roots.
// Default builds keep the platform dirs implementation.
#[cfg(any(test, feature = "e2e"))]
extern crate dirs as platform_dirs;
#[cfg(any(test, feature = "e2e"))]
extern crate self as dirs;
#[cfg(any(test, feature = "e2e"))]
pub use platform_dirs::*;
#[cfg(any(test, feature = "e2e"))]
pub fn home_dir() -> Option<std::path::PathBuf> {
    #[cfg(feature = "e2e")]
    if let Some(value) = std::env::var_os("MYCMUX_E2E_HOME") {
        let home = std::path::PathBuf::from(value);
        return (home.is_absolute() && home.join("restore-fixture-home").is_file()).then_some(home);
    }
    #[cfg(test)]
    { Some(unit_test_dirs::home_dir()) }
    #[cfg(not(test))]
    { platform_dirs::home_dir() }
}
mod agent_home_roots;
mod agent_titles;
mod agent_transcript;
mod agent_state;
mod agent_adapters;
mod agent_wire;
#[cfg(feature = "e2e")]
#[doc(hidden)]
pub mod agent_wire_probe;
mod codex_app_server;
mod dsh_acp;
mod attention;
mod ai;
mod cli_accounts;
mod claude_launch;
mod claude_skills;
mod skills;
mod agent_design;
mod agent_services;
mod commands;
mod db;
mod diag;
mod transcript_io;
mod ipc_caller;
#[cfg(test)]
extern crate self as mycmux_lib;
mod shutdown;
mod settings_flush;
#[cfg(target_os = "macos")]
mod mac_webview;
mod watchdog;
mod reload_drafts;
mod dispatch;
#[cfg(feature = "e2e")]
mod e2e;
mod events;
mod feedback;
mod history;
mod human_sent;
mod closed_tabs;
mod livebrief;
mod launcher_dirs;
mod open_with;
#[cfg(target_os = "windows")]
mod open_with_windows;
mod pocket;
mod pocket_server;
mod perf_timeline;
mod pty;
mod session_list;
mod session_retention;
mod resume_state;
mod session_state;
mod socket;
mod status_feed;
mod test_profile;
#[cfg(all(test, feature = "e2e"))]
#[path = "../../tests/helpers/codex_restore_e2e_home.rs"]
mod codex_restore_e2e_home_tests;
mod tearout;
mod snap_layouts;
pub mod terminal_config;
pub mod usage;
mod util;
mod workorder;
pub mod window_registry;

use pty::manager::SessionManager;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, OnceLock};

#[cfg(target_os = "windows")]
mod single_instance {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
    use windows::Win32::System::Threading::CreateMutexW;

    pub struct InstanceGuard(HANDLE);

    impl Drop for InstanceGuard {
        fn drop(&mut self) {
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }

    pub fn acquire(profile: Option<&str>) -> Result<Option<InstanceGuard>, String> {
        let suffix = profile
            .map(|name| format!("-profile-{}", crate::db::storage::normalize_windows_profile_name(name)))
            .unwrap_or_default();
        let name = format!("Local\\miyazaki-{}-single-instance{suffix}", env!("CARGO_PKG_NAME"));
        let wide_name: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        let handle = unsafe { CreateMutexW(None, true, PCWSTR(wide_name.as_ptr())) }
            .map_err(|error| format!("Failed to create single-instance mutex: {error}"))?;
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return Ok(None);
        }
        Ok(Some(InstanceGuard(handle)))
    }
}

#[cfg(unix)]
mod single_instance {
    use std::fs::{self, File, OpenOptions};
    use std::os::fd::AsRawFd;
    use std::path::{Path, PathBuf};

    pub struct InstanceGuard(File);

    impl Drop for InstanceGuard {
        fn drop(&mut self) {
            unsafe {
                libc::flock(self.0.as_raw_fd(), libc::LOCK_UN);
            }
        }
    }

    fn lock_path(runtime_dir: &Path) -> PathBuf {
        runtime_dir.join("single-instance.lock")
    }

    fn acquire_at(runtime_dir: &Path) -> Result<Option<InstanceGuard>, String> {
        fs::create_dir_all(runtime_dir)
            .map_err(|error| format!("Failed to create single-instance lock directory: {error}"))?;
        // Nothing is ever written into this file — it exists only to carry
        // the flock — so truncation is irrelevant. Say so, rather than leave
        // the behaviour to the default.
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(lock_path(runtime_dir))
            .map_err(|error| format!("Failed to open single-instance lock: {error}"))?;
        let result = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if result == 0 {
            return Ok(Some(InstanceGuard(file)));
        }
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EWOULDBLOCK)
            || error.raw_os_error() == Some(libc::EAGAIN)
        {
            Ok(None)
        } else {
            Err(format!("Failed to acquire single-instance lock: {error}"))
        }
    }

    pub fn acquire(_profile: Option<&str>) -> Result<Option<InstanceGuard>, String> {
        let runtime_dir = crate::test_profile::runtime_dir()?;
        acquire_at(&runtime_dir)
    }

    #[cfg(test)]
    pub fn acquire_for_runtime_dir(runtime_dir: &Path) -> Result<Option<InstanceGuard>, String> {
        acquire_at(runtime_dir)
    }
}

#[cfg(all(test, unix))]
mod single_instance_tests {
    use super::single_instance;

    #[test]
    fn second_acquire_for_the_same_lock_file_returns_none() {
        let runtime_dir = tempfile::tempdir().unwrap();
        let _first = single_instance::acquire_for_runtime_dir(runtime_dir.path())
            .unwrap()
            .expect("the first acquire must own the lock");

        assert!(single_instance::acquire_for_runtime_dir(runtime_dir.path())
            .unwrap()
            .is_none());
    }
}

pub struct AppState {
    pub session_manager: Arc<SessionManager>,
    pub scrollback_dir: OnceLock<PathBuf>,
    pub session_state_store: session_state::SessionStateStore,
    pub status_feed: status_feed::StatusFeed,
    pub frontend_visible: Arc<AtomicBool>,
    pub metadata_store: pty::monitor::MetadataStore,
    pub livebrief_service: livebrief::LiveBriefService,
    pub hook_service: agent_state::HookService,
    /// Multi-window (Phase 3b): who owns which workspace, plus each window's
    /// last published workspace list. In-memory only — on restart every
    /// workspace collapses back into main via `data.json` (window layout
    /// persistence is Phase 3d).
    pub window_registry: window_registry::WindowRegistry,
}

#[cfg(feature = "e2e")]
pub fn run_codex_restore_orchestration(app: tauri::AppHandle, home: &std::path::Path, fixture: &str) -> usize {
    commands::terminal::codex_restore_harness::run(app, home, fixture)
}

fn install_launcher_script() -> Result<(), String> {
    let bin_dir = test_profile::runtime_dir()?.join("bin");
    std::fs::create_dir_all(&bin_dir)
        .map_err(|e| format!("Failed to create launcher directory: {e}"))?;

    let target = bin_dir.join("launcher.sh");
    let contents = include_str!("launcher.sh").replace("\r\n", "\n");
    let needs_write = std::fs::read_to_string(&target)
        .map(|current| current.replace("\r\n", "\n") != contents)
        .unwrap_or(true);

    if needs_write {
        if !bin_dir.join("launcher.local.sh").exists() {
            eprintln!(
                "mycmux launcher.sh is managed by the app and manual edits will be overwritten. Put customizations in ~/.mycmux/bin/launcher.local.sh instead."
            );
        }
        std::fs::write(&target, contents)
            .map_err(|e| format!("Failed to write launcher script: {e}"))?;
    }

    let target = bin_dir.join("launcher.ps1");
    let contents = include_str!("launcher.ps1").replace("\r\n", "\n");
    let needs_write = std::fs::read_to_string(&target)
        .map(|current| current.replace("\r\n", "\n") != contents)
        .unwrap_or(true);

    if needs_write {
        std::fs::write(&target, contents)
            .map_err(|e| format!("Failed to write PowerShell launcher script: {e}"))?;
    }

    Ok(())
}

/// R-2: runtime safety net for the v0.9.1 dual-install incident, where an
/// NSIS build got absorbed into an MSI install and landed per-machine in
/// `%ProgramFiles%`, silently orphaning the running per-user
/// (`%LOCALAPPDATA%`) copy from auto-updates. The feed/build side was fixed
/// separately; this only detects the symptom at startup and warns without
/// blocking launch. Uses only `std::env::var` and the already-vendored
/// `dirs` crate (no new dependency).
fn warn_if_dual_install(app_handle: &tauri::AppHandle) {
    #[cfg(target_os = "windows")]
    {
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

        let Ok(program_files) = std::env::var("ProgramFiles") else {
            return;
        };
        let Some(local_app_data) = dirs::data_local_dir() else {
            return;
        };

        let per_machine = std::path::PathBuf::from(program_files)
            .join("mycmux")
            .join("mycmux.exe");
        let per_user = local_app_data.join("mycmux").join("mycmux.exe");

        if !per_machine.is_file() || !per_user.is_file() {
            return;
        }

        crate::diag_warn!(
            "dual-install",
            "detected per-machine ({}) and per-user ({}) installs",
            per_machine.display(),
            per_user.display()
        );

        // Non-blocking: `show` returns immediately and invokes the callback
        // asynchronously once the user dismisses the dialog, so startup is
        // never held up waiting for it.
        app_handle
            .dialog()
            .message(
                "Two installations of mycmux were detected: one per-machine \
                 (in Program Files) and one per-user (in AppData). The \
                 per-machine copy can prevent auto-updates from reaching the \
                 running app. Uninstall the Program Files copy via Windows \
                 Settings > Apps.",
            )
            .title("mycmux: duplicate installation detected")
            .kind(MessageDialogKind::Warning)
            .show(|_| {});
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = app_handle;
    }
}


include!("app_commands.rs");
app_commands![
            snap_layouts::snap_layouts_update,
            perf_timeline::perf_timeline_read,
            claude_skills::claude_skills_status,
            skills::skills_cached,
            skills::skills_refresh,
            skills::skills_document,
            skills::skills_folder,
            skills::skills_preview,
            skills::skills_locations,
            skills::skills_diff,
            skills::skills_export,
            agent_design::agent_design_cached,
            agent_design::agent_design_refresh,
            agent_design::agent_design_document,
            agent_design::agent_design_history,
            agent_design::agent_design_history_pair,
            agent_design::agent_design_history_git,
            agent_design::agent_design_history_diff,
            agent_design::agent_design_reveal,
            agent_design::agent_design_close,
            agent_design::agent_design_scene,
            agent_design::agent_design_set_hermes_home,
            agent_design::agent_design_skills,
            agent_design::agent_design_skill_read,
            agent_design::export::agent_design_export_documents,
            agent_design::export::agent_design_export_recheck,
            agent_design::export::agent_design_export_preview,
            agent_design::export::agent_design_export_save,
            agent_design::export::agent_design_export_names,
            agent_design::export::agent_design_export_save_names,
            claude_skills::claude_skills_install,
            commands::agent_hooks::agent_hooks_status,
            commands::agent_hooks::agent_hooks_set,
            agent_adapters::agent_adapter_capabilities,
            codex_app_server::codex_app_server_set_enabled,
            codex_app_server::codex_app_server_start,
            codex_app_server::codex_app_server_command,
            codex_app_server::codex_app_server_status,
            codex_app_server::codex_app_server_close,
            dsh_acp::dsh_acp_set_enabled,
            dsh_acp::dsh_acp_start,
            dsh_acp::dsh_acp_status,
            dsh_acp::dsh_acp_read,
            dsh_acp::dsh_acp_prompt,
            dsh_acp::dsh_acp_cancel,
            dsh_acp::dsh_acp_permission,
            dsh_acp::dsh_acp_close_session,
            dsh_acp::dsh_acp_stop_owned,
            commands::terminal::create_session,
            commands::terminal::get_codex_restore_epoch,
            commands::terminal::write_to_session,
            commands::terminal::get_session_input_revision,
            commands::terminal::write_to_session_guarded,
            commands::terminal::is_session_alive,
            commands::terminal::is_session_cmd,
            commands::terminal::resize_session,
            commands::terminal::ack_frontend_data,
            commands::terminal::set_frontend_visible,
            commands::terminal::set_app_frontend_visible,
            commands::terminal::get_session_scrollback,
            commands::terminal_diagnostics::record_terminal_progress,
            commands::terminal::has_persisted_scrollback,
            commands::terminal::remove_workspace_scrollback,
            commands::terminal::discard_session_scrollback,
            watchdog::kill_session,
            commands::agent_prompts::agent_prompt_try_answer,
            commands::agent_prompts::agent_prompt_is_current_launch,
            commands::artifact::clicked_file_exists,
            commands::artifact::preview_artifact_uri_for_session_v2,
            commands::inbox::inbox_post,
            commands::inbox::inbox_recent,
            commands::inbox::inbox_preview,
            open_with::take_pending_open_paths,
            commands::artifact::read_editable_artifact,
            commands::artifact::save_editable_artifact,
            commands::terminal::get_terminal_config,
            commands::terminal::get_pty_metadata_snapshot,
            commands::terminal::list_running_session_ids,
            commands::terminal::get_agent_conversation_owner,
            commands::terminal::get_session_output_snapshot,
            commands::terminal::is_directory,
            commands::terminal::get_launch_cwd,
            livebrief::get_live_briefs,
            livebrief::get_live_read_observations,
            livebrief::subscribe_live_briefs,
            livebrief::unsubscribe_live_briefs,
            livebrief::get_live_events,
            livebrief::archive_commands::open_transcript_history,
            livebrief::archive_commands::read_transcript_history_page,
            livebrief::archive_commands::refresh_transcript_history_tail,
            livebrief::archive_commands::read_transcript_history_body,
            livebrief::archive_commands::read_transcript_history_image,
            livebrief::archive_commands::close_transcript_history,
            livebrief::archive_commands::heartbeat_transcript_history,
            livebrief::get_transcript_user_prompts,
            livebrief::send_intervention,
            livebrief::message_send::prepare_pane_message,
            livebrief::message_send::write_pane_message,
            livebrief::message_send::verify_pane_message,
            commands::online::list_online_savepoints,
            commands::online::list_trashed_online_savepoints,
            commands::online::get_savepoint_storage_settings,
            commands::online::inspect_savepoint_launch_profile,
            commands::online::join_savepoint_summary,
            commands::online::join_savepoint_full,
            commands::agent_session_clone::duplicate_agent_session,
            commands::online::toggle_savepoint_pin,
            commands::online::delete_online_savepoint,
            commands::online::restore_online_savepoint,
            commands::online::purge_online_savepoint,
            commands::online::cleanup_online_savepoints,
            commands::online::transfer::export_savepoint_transfer,
            commands::online::transfer::import_savepoint_transfer,
            commands::online_publish::publish_savepoint,
            commands::online_publish::finalize_savepoint,
            commands::shell::get_default_shell,
            commands::shell::ensure_agent_service_path,
            commands::jev::get_jev_settings,
            commands::jev::save_jev_settings,
            commands::jev::test_jev_connection,
            commands::jev::run_jev_grouping_judge,
            agent_titles::agent_session_titles,
            agent_titles::material::auto_name_materials,
            agent_titles::material::auto_name_diagnostics,
            agent_titles::name_material::tab_name_materials,
            agent_titles::name_material::tab_name_note_passed,
            agent_titles::name_store::tab_names_load,
            agent_titles::name_store::tab_names_save,
            commands::tab_sweep::run_tab_sweep_judge,
            commands::tab_sweep::abort_tab_sweep_judge,
            commands::pane_leftovers::list_pane_leftover_processes,
            commands::pane_leftovers::stop_pane_leftover_process,
            commands::next_action::run_next_action_judge,
            ai::presend::configure_presend_reading,
            ai::presend::cancel_presend_reading,
            ai::presend::run_presend_reading,
            commands::next_action::abort_next_action_judge,
            commands::dispatch::dispatch_scan,
            commands::dispatch::dispatch_claim_watchdog,
            commands::session_mapping::read_agent_session_mappings,
            commands::crsm::crsm_list_sessions,
            commands::crsm::crsm_check_grok_resume,
            commands::crsm::claude_launch_profile,
            commands::crsm::crsm_create_handoff,
            commands::autonomy::autonomy_get_settings,
            commands::autonomy::autonomy_set_settings,
            commands::workorder::workorder_create_draft,
            commands::workorder::workorder_refresh_sources,
            commands::workorder::workorder_preview,
            commands::workorder::workorder_go,
            commands::workorder::workorder_spawn_result,
            commands::workorder::workorder_retry_spawn,
            commands::workorder::workorder_cancel,
            commands::workorder::workorder_activate_version,
            commands::attention::attention_list_cards,
            commands::attention::attention_resolve_card,
            commands::attention::attention_set_tracked,
            resume_state::resume_sessions,
            resume_state::resume_action,
            commands::seat::seat_set_tabs,
            commands::seat::seat_opened,
            commands::seat::seat_set_done,
            commands::seat::seat_dismiss,
            commands::seat::seat_shown,
            commands::workspace::load_persistent_data,
            commands::workspace::save_persistent_data,
            db::storage::note_layout_close,
            db::storage::list_layout_backups,
            db::storage::read_layout_backup,
            db::storage::answer_layout_offer,
            db::storage::layout_restore_turn,
            commands::workspace::check_layout_conversation,
            ai::shared_settings::set_shared_settings,
            commands::claude_codex_models::claude_codex_model_choices,
            commands::codex_models::codex_model_choices,
            commands::agy_models::agy_model_choices,
            agent_services::detect_agent_services,
            commands::launcher::launcher_dirs_get,
            commands::launcher::launcher_dirs_set_section_label,
            commands::launcher::launcher_dirs_add_entry,
            commands::launcher::launcher_dirs_update_entry,
            commands::launcher::launcher_dirs_remove_entry,
            commands::launcher::launcher_dirs_move_entry,
            commands::launcher::launcher_dirs_pin_entry,
            commands::launcher::launcher_dirs_ignore_path,
            commands::launcher::launcher_dirs_unignore_path,
            commands::launcher::launcher_dirs_export_roots,
            commands::launcher::launcher_dirs_scan_now,
            commands::launcher::launcher_dirs_upsert_rule,
            commands::launcher::launcher_dirs_delete_rule,
            commands::launcher::launcher_dirs_set_rule_enabled,
            commands::launcher::launcher_dirs_set_rule_mode,
            commands::launcher::launcher_dirs_register_candidate,
            commands::launcher::launcher_record_dir_mru,
            commands::webpane::webpane_list_presets,
            commands::webpane::webpane_create,
            commands::webpane::webpane_update,
            commands::webpane::webpane_destroy,
            commands::webpane::webpane_signin,
            commands::webpane::webpane_push,
            commands::webpane::webpane_push_result,
            commands::webpane::webpane_read,
            commands::webpane::webpane_read_result,
            commands::webpane::webpane_navigate,
            commands::webpane::webpane_reload_preview,
            commands::webpane::webpane_eval,
            commands::webpane::webpane_eval_result,
            commands::webpane::webpane_forward_shortcut,
            commands::webpane::webpane_snapshot,
            commands::webpane::webpane_find,
            commands::webpane::webpane_click,
            commands::webpane::webpane_type,
            commands::webpane::webpane_key,
            commands::webpane::webpane_scroll,
            commands::webpane::webpane_upload,
            commands::webpane::webpane_downloads,
            commands::webpane::webpane_dialogs,
            commands::webpane_native::webpane_screenshot,
            feedback::commands::feedback_status,
            feedback::commands::feedback_save_destination,
            feedback::commands::feedback_remove_destination,
            feedback::commands::feedback_capture_main,
            feedback::commands::feedback_send,
            commands::webpane_native::webpane_input_trusted,
            commands::webpane_native::webpane_set_file_input,
            commands::wallpapers::get_wallpaper_cache_state,
            commands::wallpapers::download_wallpaper,
            commands::wallpapers::clear_wallpaper_cache,
            commands::pets::list_pets,
            commands::pet_gallery::fetch_pet_gallery,
            commands::pet_gallery::install_pet_from_gallery,
            commands::pet_gallery::quarantine_pet,
            commands::pet_gallery::restore_pet,
            commands::pet_gallery::list_quarantined_pets,
            commands::fs::is_local_document_path,
            commands::fs::local_file_times,
            commands::fs::local_link_drives,
            commands::fs::resolve_local_path_links,
            commands::fs::reveal_in_explorer,
            commands::fs::reveal_path_in_explorer,
            commands::fs::open_with_default,
            commands::fs::open_path_with_default_app,
            commands::window::claim_leader,
            commands::window::settings_writer_window,
            commands::window::live_window_labels,
            commands::window::window_input_composition,
            commands::window::release_leader,
            commands::window::reveal_main_window,
            commands::window::focus_window,
            commands::window::open_main_dashboard,
            commands::window::open_child_window,
            commands::window::quit_app,
            commands::quit::quit_last_trial_window,
            commands::quit::quit_prepared,
            commands::quit::quit_saved,
            settings_flush::note_preference_write,
            commands::window::watch_window_drag,
            tearout::tearout_warm,
            tearout::tearout_child_ready,
            tearout::tearout_take_spare,
            tearout::tearout_release_spare,
            tearout::tearout_show,
            tearout::tearout_start_move,
            tearout::tearout_synthetic_sample,
            watchdog::report_renderer_heartbeat,
            watchdog::get_available_memory_mib,
            watchdog::get_awake_ms,
            commands::dashboard_attachment::save_dashboard_attachment,
            commands::agent_dormancy::get_agent_dormancy_work,
            commands::agent_dormancy::save_agent_dormancy_record,
            commands::agent_dormancy::get_agent_dormancy_record,
            commands::grouping_diagnostics::log_grouping_operation,
            commands::grouping_parents::read_grouping_spawn_parents,
            tearout::tearout_settle,
            tearout::tearout_resolve_release,
            tearout::tearout_release_begin,
            tearout::tearout_release_decision,
            tearout::tearout_release_consume,
            tearout::tearout_release_cancel,
            tearout::tearout_preview,
            tearout::tearout_alpha,
            tearout::tearout_retire,
            tearout::tearout_prepare,
            tearout::tearout_transfer_refusal,
            tearout::tearout_finalize,
            tearout::tearout_phase,
            tearout::tearout_forget,
            tearout::tearout_cancel_move,
            tearout::tearout_attach,
            tearout::get_session_attachment_contexts,
            tearout::tearout_revoke_attachments,
            tearout::log::tearout_input_evidence_enabled,
            tearout::log::tearout_log_record,
            tearout::tearout_restore_geometry,
            commands::window_registry::open_workspace_window,
            commands::window_registry::publish_window_fragment,
            commands::window_registry::take_pending_adoption,
            commands::window_registry::release_workspaces,
            commands::window_registry::get_window_fragments,
            commands::window_registry::reload_drafts_put,
            commands::window_registry::reload_drafts_load,
            watchdog::reload_current_window,
            watchdog::resume_terminal_reconnects,
            commands::window_registry::get_window_tab_index,
            commands::window_registry::get_app_settings,
            commands::window_registry::set_window_close_intent,
            test_profile::get_test_profile,
            commands::update::update_restart_pending,
            commands::usage::get_account_usage,
            commands::usage::use_reset_ticket,
            commands::ailog::ailog_index_start,
            commands::ailog::ailog_index_cancel,
            commands::ailog::ailog_index_status,
            commands::ailog::ailog_reprice_now,
            commands::ailog::ailog_summarize_start,
            commands::ailog::ailog_summarize_cancel,
            commands::ailog::ailog_summarize_status,
            commands::ailog::ailog_digest_generate,
            commands::ailog::ailog_overview,
            commands::ailog::ailog_series,
            commands::ailog::ailog_breakdown,
            commands::ailog::ailog_pivot,
            commands::ailog::ailog_sessions,
            commands::ailog::ailog_session_detail,
            commands::ailog::ailog_session_transcript,
            commands::ailog::ailog_session_summarize,
            commands::ailog::ailog_models,
            commands::ailog::ailog_model_handoffs,
            commands::ailog::ailog_efficiency,
            commands::ailog::ailog_rework_rankings,
            commands::ailog::ailog_usage_rhythm,
            commands::ailog::ailog_get_prices,
            commands::ailog::ailog_set_price,
            commands::ailog::ailog_get_usd_jpy_rate,
            commands::ailog::ailog_set_usd_jpy_rate,
            commands::ailog::set_ailog_mirror_full_text_root,
            commands::cli_accounts::list_cli_accounts,
            commands::cli_accounts::start_claude_setup_token,
            commands::cli_accounts::submit_claude_setup_code,
            commands::cli_accounts::cancel_claude_setup_token,
            commands::cli_accounts::get_claude_setup_token_state,
            commands::cli_accounts::get_cli_launch_tokens,
            commands::cli_accounts::set_cli_launch_token,
            commands::cli_accounts::recheck_cli_launch_token,
            commands::cli_accounts::get_tab_account_evidence,
            commands::cli_accounts::recheck_tab_account,
            commands::cli_accounts::remove_cli_launch_token,
            commands::cli_accounts::capture_cli_account,
            commands::cli_accounts::switch_cli_account,
            commands::cli_accounts::remove_cli_account,
            commands::cli_accounts::rename_cli_account,
            commands::cli_accounts::check_gemini_login,
            commands::cli_accounts::list_gemini_accounts,
            commands::cli_accounts::switch_gemini_account,
            commands::cli_accounts::rename_gemini_account,
            commands::cli_accounts::remove_gemini_account,
            commands::cli_accounts::list_cli_account_homes,
            commands::cli_accounts::get_cli_account_home_login,
            commands::cli_accounts::unregister_cli_account_home,
            commands::cli_accounts::begin_cli_login,
            commands::cli_accounts::cancel_cli_login,
            cli_accounts::resolve_cli_account_orphan,
            pocket::get_pocket_entry,
            status_feed::get_session_status_snapshot,
            socket::socket_response,
            session_list::open_check::session_open_check,
            human_sent::human_sent_snapshot,
            human_sent::human_sent_note,
            human_sent::human_sent_forget,
            closed_tabs::closed_tabs_list,
            closed_tabs::closed_tabs_add,
            closed_tabs::closed_tabs_take,
            // Keep these two before the agent_wire block: tests/test_agent_wire_product.py
            // pins that block as the last ten entries.
            pocket_server::get_pocket_setup,
            pocket_server::set_pocket_enabled,
            agent_wire::ipc::agent_wire_status,
            agent_wire::ipc::agent_wire_set_enabled,
            agent_wire::ipc::agent_wire_start,
            agent_wire::ipc::agent_wire_send,
            agent_wire::ipc::agent_wire_steer,
            agent_wire::ipc::agent_wire_interrupt,
            agent_wire::ipc::agent_wire_answer,
            agent_wire::ipc::agent_wire_close,
            agent_wire::ipc::agent_wire_history,
            agent_wire::ipc::agent_wire_set_agent_enabled,
];

fn startup_with_cutoff<T>(
    clock: impl FnOnce() -> std::time::SystemTime,
    prepare_trial: impl FnOnce() -> T,
) -> (std::time::SystemTime, T) {
    // Match the legacy startup sweep: publications after the instance lock
    // are newer than the cutoff, even when trial settings take time to read.
    let cutoff = clock();
    (cutoff, prepare_trial())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(error) = test_profile::init_from_args() {
        eprintln!("[mycmux] {error}");
        return;
    }
    livebrief::init_display_records();
    std::panic::set_hook(Box::new(|info| {
        eprintln!("[mycmux][panic] {info}");
        // Release builds have no console, so the stderr line above goes nowhere.
        // Mirror payload + location into ~/.mycmux/diag.log. Everything below is
        // infallible by construction: a panic inside the hook would abort.
        let location = info.location().map(|location| {
            format!(
                "{}:{}:{}",
                location.file(),
                location.line(),
                location.column()
            )
        });
        let report = diag::format_panic_report(
            &diag::panic_payload_text(info.payload()),
            location.as_deref(),
        );
        diag::log_panic(&report);
    }));

    let _single_instance_guard = match single_instance::acquire(test_profile::name()) {
        Ok(Some(guard)) => Some(guard),
        Ok(None) => {
            let paths = open_with::paths_from_args(
                std::env::args(),
                &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            );
            if let Err(error) = open_with::forward_to_running_instance(&paths) {
                crate::diag_warn!("open-with", "Failed to forward launch request: {error}");
            }
            return;
        }
        Err(error) => {
            crate::diag_warn!("mycmux", "{error}");
            return;
        }
    };

    #[cfg(windows)]
    if let Some(profile) = test_profile::name() {
        if let Err(error) = test_profile::prepare_direct_trial(profile) {
            crate::diag_warn!("profile", "failed to prepare the trial directories: {:?}", error.kind());
            return;
        }
    }

    let (scrollback_startup_cutoff, (agent_wire_trial, agent_wire_runtime)) =
        startup_with_cutoff(std::time::SystemTime::now, || {
            let mut trial = agent_wire::Trial::read_at_startup(test_profile::runtime_dir());
            let runtime = agent_wire::Coordinator::boot(&mut trial);
            (trial, runtime)
        });
    let initial_open_paths = open_with::paths_from_args(
        std::env::args(),
        &std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
    );
    #[cfg(target_os = "windows")]
    open_with_windows::register_in_background(test_profile::name());

    #[cfg(all(windows, not(test)))]
    let grok_keepalive_enabled = usage::grok_keepalive::enabled_for_environment(
        &std::env::vars_os().collect::<Vec<_>>(),
    );

    session_list::codex_state::capture_home();

    // Strip ephemeral env vars inherited from the parent shell so they do not
    // leak into spawned PTY child processes (would auto-resume sessions).
    for &key in EPHEMERAL_LAUNCH_ENV_KEYS {
        std::env::remove_var(key);
        // Unix can carry differently-cased aliases; Windows registry values
        // are separately scrubbed in the PTY CommandBuilder.
        for alias in std::env::vars_os().map(|(name, _)| name).filter(|name| name.to_string_lossy().eq_ignore_ascii_case(key)).collect::<Vec<_>>() {
            std::env::remove_var(alias);
        }
    }

    crsm_core::set_transcript_reader(|path| {
        Ok(Box::new(transcript_io::TranscriptFile::open("crsm", path)?))
    });
    let metadata_store = pty::monitor::new_metadata_store();

    let session_state_store = session_state::SessionStateStore::new();
    let status_feed = status_feed::StatusFeed::new(session_state_store.clone());
    session_state_store.set_change_listener(status_feed.change_listener());
    let session_manager = Arc::new(SessionManager::new());
    let mut state = AppState {
        session_manager: session_manager.clone(),
        scrollback_dir: OnceLock::new(),
        session_state_store: session_state_store.clone(),
        status_feed,
        frontend_visible: Arc::new(AtomicBool::new(true)),
        metadata_store: metadata_store.clone(),
        livebrief_service: livebrief::LiveBriefService::new(
            session_manager.clone(),
            metadata_store.clone(),
        ),
        hook_service: agent_state::HookService::with_session_manager(session_state_store, session_manager),
        window_registry: window_registry::WindowRegistry::new(),
    };
    if let Some(runtime) = agent_wire_runtime {
        state.window_registry = state.window_registry.with_agent_wire(Some(runtime));
    }

    let application = agent_wire::advertise_trial(tauri::Builder::default(), &agent_wire_trial)
        .register_asynchronous_uri_scheme_protocol("asset", commands::artifact::asset::serve)
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build());
    let application = agent_wire::register_process_plugin(application, agent_wire_trial);
    let application = application
        .plugin(
            tauri_plugin_window_state::Builder::default()
                // A `--profile` run keeps its geometry under profiles/<name>/;
                // the plugin resolves the app config dir itself and would
                // otherwise share (and overwrite) the live window's file.
                .with_filename(test_profile::window_state_filename())
                .with_state_flags(
                    tauri_plugin_window_state::StateFlags::all()
                        & !tauri_plugin_window_state::StateFlags::VISIBLE,
                )
                // Only the main window has a geometry worth remembering. Child
                // labels (`mycmux-w<n>`) are recycled slots, not identities, so
                // restoring by label opened a freshly detached pane at the size
                // and place of whatever used that slot before — never at the
                // drop point the tear-out asked for (2026-09-12).
                .with_filter(|label| label == crate::window_registry::MAIN_WINDOW_LABEL)
                .build(),
        )
        .manage(state)
        .manage(ai::presend::PresendService::default())
        .plugin(ai::presend::lifecycle_plugin())
        .manage(codex_app_server::CodexAppServerState::default())
        .manage(dsh_acp::DshAcpState::default())
        .manage(tearout::TearoutState::default())
        .manage(open_with::PendingOpenPaths::with_paths(initial_open_paths))
        .manage(socket::SocketState {
            pending_requests: Arc::new(dashmap::DashMap::new()),
            next_id: std::sync::atomic::AtomicUsize::new(1),
        })
        .manage(commands::quit::QuitCoordinator::new())
        .manage(pocket_server::PocketRuntime::real())
        .manage(settings_flush::PreferenceWrites::default())
        .manage(usage::UsageState::new())
        .manage(std::sync::Arc::new(cli_accounts::setup_token::SetupTokenRegistry::default()))
        .manage(cli_accounts::login_watch::LoginRegistry::default())
        .invoke_handler(app_handler())
        .setup(move |#[allow(unused)] app| {
            use tauri::Manager;

            let app_handle = app.handle().clone();
            db::storage::record_run_start(&app_handle);
            // Brings the phone server back when the user had turned it on.
            pocket_server::autostart(&app_handle);
            commands::webpane::listen_for_operator_focus_acceptance(&app_handle);
            watchdog::start(app_handle.clone());
            watchdog::main_webview_created();
            if let Some(profile) = test_profile::name() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.set_title(&format!("mycmux — TEST ({profile})"));
                }
                // The window-state plugin writes profiles/<name>/.window-state.json
                // on exit but only creates the app config dir itself.
                if let Some(dir) = app_handle.path().app_config_dir().ok().and_then(|dir| test_profile::window_state_dir(&dir)) {
                    if let Err(error) = std::fs::create_dir_all(&dir) {
                        crate::diag_warn!("profile", "failed to create the window-state directory: {:?}", error.kind());
                    }
                }
                #[cfg(target_os = "macos")]
                if let Some(policy) = test_profile::activation_policy_override() {
                    app.set_activation_policy(policy);
                }
            }
            let state = app.state::<AppState>();
            if let Ok(base) = app_handle.path().app_data_dir().map(test_profile::app_data_dir_from) {
                agent_home_roots::register(base, &state.session_manager);
            }
            let (scrollback_dir, startup_publications) = match db::storage::scrollback_dir(&app_handle) {
                Ok(dir) => {
                    let publications = pty::scrollback_store::protect_startup_publications(&dir);
                    if state.scrollback_dir.set(dir.clone()).is_err() {
                        crate::diag_warn!("scrollback", "scrollback directory was already initialized");
                    }
                    (Some(dir), Some(publications))
                }
                Err(error) => {
                    crate::diag_warn!("scrollback", "failed to resolve scrollback directory: {error}");
                    (None, None)
                }
            };
            if let Some(dir) = scrollback_dir.clone() {
                let manager = state.session_manager.clone();
                tauri::async_runtime::spawn(async move {
                    let mut interval = tokio::time::interval(std::time::Duration::from_secs(10));
                    interval.tick().await;
                    loop {
                        interval.tick().await;
                        let manager = manager.clone();
                        let dir = dir.clone();
                        match tokio::task::spawn_blocking(move || manager.flush_dirty_scrollbacks(&dir)).await {
                            Ok(Ok(())) => {}
                            Ok(Err(error)) => crate::diag_warn!("scrollback", "periodic flush failed: {error}"),
                            Err(error) => crate::diag_warn!("scrollback", "periodic flush task failed: {error}"),
                        }
                    }
                });
            }
            state.status_feed.set_app_handle(app_handle.clone());
            let manager = Arc::downgrade(&state.session_manager);
            state.session_state_store.set_observation_provider(Arc::new(move |id| {
                manager.upgrade().and_then(|manager| manager.session_observation(id))
            }));
            state.session_state_store.start_quiet_worker();
            resume_state::start();
            session_state::seat_worker::start(
                state.session_state_store.clone(),
                state.session_manager.clone(),
                state.metadata_store.clone(),
                {
                    use tauri::Emitter;
                    let app = app_handle.clone();
                    move |screens| {
                        let _ = app.emit("mycmux://read-screens", screens);
                    }
                },
            );
            human_sent::start(&app_handle);
            diag::cpu::start();
            state.livebrief_service.start(app_handle.clone());
            attention::start(app_handle.clone(), state.status_feed.clone(), state.livebrief_service.clone());
            if let Err(err) = install_launcher_script() {
                crate::diag_warn!("launcher", "failed to install launcher scripts: {err}");
            }
            if !test_profile::is_active() {
                claude_skills::update_cli_at_startup();
                commands::agent_hooks::install_at_startup(&state.hook_service);
            }
            warn_if_dual_install(&app_handle);
            if !test_profile::is_active() {
            if let Ok(app_data) = app_handle.path().app_data_dir() {
                usage::legacy::retire_legacy_usage_oauth(&app_handle, &app_data);
            }
            }
            let profile_dir = app_handle.path().app_data_dir()
                .map(test_profile::app_data_dir_from).ok();
            let mycmux_dir = test_profile::runtime_dir().ok();
            session_retention::run_startup_retention(
                profile_dir, mycmux_dir, scrollback_startup_cutoff, startup_publications,
            );
            if !test_profile::is_active() {
                ailog::mirror::start_scheduler(app_handle.clone());
                launcher_dirs::scheduler::start(app_handle.clone());
            }
            let ms = state.metadata_store.clone();
            pty::monitor::start_monitor(
                app_handle.clone(),
                state.session_manager.clone(),
                ms.clone(),
                state.session_state_store.clone(),
                state.frontend_visible.clone(),
            );
            session_state::register_frontend_listener(
                &app_handle,
                state.session_state_store.clone(),
            );

            // Token rotation invalidates a stored CLI snapshot the moment the
            // provider hands the live CLI a new refresh token, so the snapshot
            // of whichever account is logged in has to follow the live file.
            if !test_profile::is_active() {
            if let Ok(accounts_base) = app_handle.path().app_data_dir() {
                match cli_accounts::rescue_rejected_snapshots(&accounts_base) {
                    Ok(restored) if !restored.is_empty() => crate::diag::log(&format!(
                        "[cli_accounts] restored {} previously rejected account snapshot(s)",
                        restored.len()
                    )),
                    Ok(_) => {}
                    Err(error) => crate::diag_warn!(
                        "cli_accounts",
                        "failed to rescue rejected account snapshots at startup: {error}"
                    ),
                }
                // An abandoned isolated login leaves its staging directory
                // behind (the CLI can still hold a handle when we try to clean
                // up), so the next launch is the reliable place to reclaim it.
                cli_accounts::staging::sweep_stale_staging(
                    &accounts_base,
                    std::time::Duration::from_secs(86_400),
                );
                let accounts_app = app_handle.clone();
                #[cfg(all(windows, not(test)))]
                if grok_keepalive_enabled {
                    usage::grok_keepalive::start(accounts_base.clone());
                }
                cli_accounts::live_sync::start_live_sync(accounts_base, move |profile_id| {
                    use tauri::Emitter;
                    let _ = accounts_app.emit("tab-account-evidence-updated", serde_json::json!({ "profile_id": profile_id }));
                });
            }
            }

            socket::start_socket_listener(app_handle.clone());
            // Configure startup window appearance; shutdown belongs to the runtime hook.
            if let Some(main_window) = app.get_webview_window("main") {
                commands::window::prepare_main_window_frame(&main_window);
                #[cfg(windows)]
                watchdog::register_process_failed(main_window.as_ref());
                #[cfg(target_os = "macos")]
                watchdog::register_mac_process_failed(main_window.as_ref());
                if let Some(icon) = app.default_window_icon().cloned() {
                    let _ = main_window.set_icon(icon);
                }

                // macOS: the window is created decorated with `titleBarStyle: Overlay`
                // + `hiddenTitle` (tauri.macos.conf.json), so the native traffic lights
                // float over the in-app title bar instead of adding a second bar.
                // Keeping decorations on also avoids the tao 0.34.x idle-CPU pathology
                // where is_zoomed() on an undecorated window triggers NSWindow
                // setStyleMask: → full NSThemeFrame relayout (100% main-thread CPU).
                // Do NOT call set_decorations here — re-applying the style mask would
                // clobber the overlay/full-size-content flags set at creation.
                // Force-show the window because the frontend reveal flow does not
                // currently fire on macOS (under investigation separately).
                #[cfg(target_os = "macos")]
                {
                    let _ = main_window.show();
                    // The reveal command carries the off-screen rescue, and it
                    // is exactly the path that does not fire here, so a window
                    // that comes back parked outside every display has nothing
                    // to bring it in. Reaching a display it no longer has is
                    // the case: unplugging a second monitor leaves the window
                    // at that monitor's old origin.
                    crate::commands::window::recenter_if_offscreen(&main_window);
                }
            }

            // macOS: replace the default menu so Quit writes every window's
            // work down before the app exits (commands::quit).
            #[cfg(target_os = "macos")]
            if let Err(error) = commands::menu::install(&app_handle) {
                crate::diag_warn!("menu", "failed to install the macOS menu: {error}");
            }

            #[cfg(debug_assertions)]
            if !test_profile::is_active() {
                if let Some(webview) = app.get_webview_window("main") {
                    webview.open_devtools();
                }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            use tauri::Manager;
            if matches!(event, tauri::WindowEvent::Destroyed) {
                #[cfg(target_os = "windows")]
                snap_layouts::window_destroyed(window.label());
                #[cfg(any(windows, target_os = "macos"))]
                commands::webpane_native::native_input_window_destroyed(window.label());
                livebrief::archive::close_window(window.label());
                if let Some(state) = window.try_state::<AppState>() {
                    state.livebrief_service.unsubscribe(window.label());
                    commands::window_registry::handle_window_destroyed(window.app_handle(), window.label());
                    tearout::release_idle_after_destroy(window.app_handle(), window.label());
                }
                session_state::seat_inputs::seat_inputs().drop_window(window.label());
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");
    // Tauri creates configured windows on Ready, immediately before setup.
    // Measure run-to-setup so main construction is covered without replacing it.
    watchdog::begin_main_webview_creation();
    application.run(commands::window::handle_app_run_event);
}

#[cfg(test)]
extern crate dirs as raw_test_platform_dirs;

#[cfg(test)]
#[path = "../../tests/helpers/unit_test_dirs.rs"]
pub(crate) mod unit_test_dirs;
#[cfg(test)]
macro_rules! unit_directory {
    ($($name:ident => $suffix:literal),*) => { $(pub fn $name() -> Option<std::path::PathBuf> { home_dir().map(|home| home.join($suffix)) })* };
}
#[cfg(test)]
unit_directory!(config_dir => "config", data_dir => "data", data_local_dir => "local-data", cache_dir => "cache", runtime_dir => "runtime", preference_dir => "preferences", state_dir => "state");
