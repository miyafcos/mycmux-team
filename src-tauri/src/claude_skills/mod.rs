mod install;
mod pack_rules;
mod prereq;
mod startup;
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::Path};
use tauri::Emitter;
include!(concat!(env!("OUT_DIR"), "/claude_skills_pack.rs"));

#[derive(Deserialize)]
pub(super) struct Manifest {
    pack_version: String,
    skills: Vec<Entry>,
    cli: CliEntry,
}
#[derive(Deserialize)]
pub(super) struct Entry {
    name: String,
    files: BTreeMap<String, String>,
}
#[derive(Deserialize)]
pub(super) struct CliEntry {
    sha256: String,
    known_sha256: Vec<String>,
}
#[derive(Serialize)]
pub struct SkillStatus {
    name: String,
    state: String,
    installed_version: Option<String>,
}
#[derive(Serialize)]
pub struct CliStatus {
    state: String,
    startup_update: Option<startup::StartupUpdate>,
}
#[derive(Serialize)]
pub struct PackStatus {
    pack_version: String,
    skills: Vec<SkillStatus>,
    cli: CliStatus,
    prereq: prereq::Prerequisites,
    home: String,
}
#[derive(Default, Debug, Serialize)]
pub struct InstallResult {
    installed: Vec<String>,
    skipped: Vec<String>,
    backups: Vec<String>,
    errors: Vec<String>,
}
fn manifest() -> Result<Manifest, String> {
    serde_json::from_slice(PACK_MANIFEST).map_err(|e| format!("invalid embedded manifest: {e}"))
}
fn status_at(home: &Path, prereq: prereq::Prerequisites) -> Result<PackStatus, String> {
    let manifest = manifest()?;
    let skills = manifest
        .skills
        .iter()
        .map(|entry| {
            let dest = home.join(".claude/skills").join(&entry.name);
            let marker = std::fs::read(dest.join(install::MARKER))
                .ok()
                .and_then(|data| serde_json::from_slice::<serde_json::Value>(&data).ok());
            SkillStatus {
                name: entry.name.clone(),
                state: install::state(&dest, entry, &manifest.pack_version).into(),
                installed_version: marker
                    .as_ref()
                    .and_then(|v| v.get("pack_version"))
                    .and_then(|v| v.as_str())
                    .map(str::to_owned),
            }
        })
        .collect();
    let cli = CliStatus {
        state: install::cli_state(home, &manifest)?.into(),
        startup_update: startup::last_update(),
    };
    Ok(PackStatus {
        pack_version: manifest.pack_version,
        skills,
        cli,
        prereq,
        home: home.to_string_lossy().into_owned(),
    })
}
pub fn update_cli_at_startup() {
    startup::run();
}
#[tauri::command]
pub async fn claude_skills_status() -> Result<PackStatus, String> {
    let home = dirs::home_dir().ok_or("home directory is not available")?;
    let prereq = prereq::check().await;
    tauri::async_runtime::spawn_blocking(move || status_at(&home, prereq))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn claude_skills_install(
    _trusted: crate::ipc_caller::TrustedAppCaller,
    app: tauri::AppHandle,
    names: Vec<String>,
    force: bool,
    include_cli: bool,
) -> Result<InstallResult, String> {
    let result = install_now(names, force, include_cli).await;
    // Every settings window reads the status again, also after a partial failure.
    let _ = app.emit("claude-skills://changed", ());
    result
}

async fn install_now(names: Vec<String>, force: bool, include_cli: bool) -> Result<InstallResult, String> {
    if crate::test_profile::is_active() {
        return Err("試用版では変えられません".to_string());
    }
    let home = dirs::home_dir().ok_or("home directory is not available")?;
    // Serialize preflight and rename across settings windows.
    static LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = LOCK.lock().await;
    tauri::async_runtime::spawn_blocking(move || install::install_at(&home, &names, force, include_cli))
        .await
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn profile_refuses_skill_and_cli_writes_even_with_force() {
        let home = tempfile::tempdir().unwrap();
        let _home = crate::unit_test_dirs::fixture_home(&home);
        let _profile = crate::test_profile::preview_for_test();
        let skill = manifest().unwrap().skills[0].name.clone();
        for (names, force) in [(vec![skill.clone()], false), (vec![skill], true), (vec![], false)] {
            let error = install_now(names, force, true).await.unwrap_err();
            assert_eq!(error, "試用版では変えられません");
            assert!(!home.path().join(".claude").exists());
            assert!(!home.path().join(".mycmux").exists());
        }
    }
}
