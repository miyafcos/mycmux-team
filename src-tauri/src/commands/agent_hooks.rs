use crate::agent_state::settings::AgentHooksStatus;
use crate::agent_state::{self, HookMode, Provider};
use tauri::Manager;

#[tauri::command]
pub async fn agent_hooks_status() -> Result<AgentHooksStatus, String> {
    tauri::async_runtime::spawn_blocking(agent_state::settings::status_default)
        .await
        .map_err(|error| error.to_string())?
}

fn allow_hook_change(profile: bool) -> Result<(), String> {
    if profile {
        return Err("試用版では変えられません".to_string());
    }
    Ok(())
}

#[tauri::command]
pub async fn agent_hooks_set(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app: tauri::AppHandle,
    provider: Provider,
    enabled: bool,
) -> Result<AgentHooksStatus, String> {
    allow_hook_change(crate::test_profile::is_active())?;
    // Serialize the filesystem update and the runtime-mode update together.
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    let result = tauri::async_runtime::spawn_blocking(move || {
        agent_state::settings::set_default(provider, enabled)
    })
    .await
    .map_err(|error| error.to_string())?;
    // Also refresh modes after partial filesystem failures; never keep a stale Installed mode.
    let snapshot = match &result {
        Ok(snapshot) => Some(snapshot.clone()),
        Err(_) => agent_hooks_status().await.ok(),
    };
    if let Some(snapshot) = snapshot {
        let state = app.state::<crate::AppState>();
        for (provider, mode) in snapshot.modes() {
            state.hook_service.set_hook_mode(provider, mode);
        }
    } else {
        app.state::<crate::AppState>()
            .hook_service
            .set_hook_mode(provider, HookMode::Unavailable);
    }
    result
}

fn apply_modes(
    service: &agent_state::HookService,
    outcome: &agent_state::settings::HookInstallOutcome,
) {
    for provider in [Provider::Claude, Provider::Codex, Provider::Grok] {
        let mode = outcome
            .modes
            .get(&provider)
            .copied()
            .unwrap_or(HookMode::Unavailable);
        service.set_hook_mode(provider, mode);
    }
}

pub fn install_at_startup(service: &agent_state::HookService) {
    match agent_state::settings::reconcile_default(None) {
        Ok(outcome) => {
            apply_modes(service, &outcome);
            for warning in outcome.warnings {
                crate::diag_warn!("agent_hooks", "{warning}");
            }
        }
        Err(error) => {
            for provider in [Provider::Claude, Provider::Codex, Provider::Grok] {
                service.set_hook_mode(provider, HookMode::Unavailable);
            }
            crate::diag_warn!("agent_hooks", "startup reconciliation failed: {error}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agent_state::settings::{set_provider, HookInstallPaths};
    use sha2::{Digest, Sha256};
    use std::fs;

    #[test]
    fn profile_switches_leave_all_shared_hook_files_unchanged() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path();
        let paths = HookInstallPaths {
            claude_settings: root.join(".claude/settings.json"),
            claude_codex_settings: root.join(".claude-codex/config/settings.json"),
            codex_hooks: root.join(".codex/hooks.json"),
            codex_config: root.join(".codex/config.toml"),
            grok_config: root.join(".grok/config.toml"),
            helper: root.join(".mycmux-dev-preview/hooks/v1/mycmux_hook.py"),
            state: root.join(".mycmux-dev-preview/agent-hooks-state.json"),
        };
        let files = [
            &paths.claude_settings, &paths.claude_codex_settings, &paths.codex_hooks,
            &paths.codex_config, &paths.grok_config,
        ];
        for file in files {
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, if file.ends_with("config.toml") { "# test\n" } else { "{}\n" }).unwrap();
        }
        let hashes = || files.map(|file| Sha256::digest(fs::read(file).unwrap()));
        let before = hashes();
        for provider in [Provider::Claude, Provider::Codex, Provider::Grok] {
            for enabled in [true, false] {
                let result = allow_hook_change(true).and_then(|_| set_provider(&paths, provider, enabled));
                assert_eq!(result.unwrap_err(), "試用版では変えられません");
                assert_eq!(hashes(), before);
                assert!(!paths.state.exists() && !paths.helper.exists());
            }
        }
        allow_hook_change(false).and_then(|_| set_provider(&paths, Provider::Claude, true)).unwrap();
        assert_ne!(hashes(), before);
    }
}
