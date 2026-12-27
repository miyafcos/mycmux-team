use super::quit::{prepare_restart, prepare_update, UpdatePreparation};
use crate::{ipc_caller::TrustedAppCaller, AppState};
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_updater::UpdaterExt;
use tokio::sync::Mutex;
#[cfg(feature = "e2e")]
use crate::agent_wire::{e2e_fixture, reserve_trial_update};

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingRestart {
    version: String,
    current_version: String,
}

#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum UpdateRequest {
    CheckDrafts,
    Install { version: String, approved_attempt: u32 },
    PrepareRestart { approved_attempt: u32 },
    PrepareRecoveryRestart,
    ReleaseRestart { attempt: u32 },
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum UpdateReply {
    Pending(PendingRestart),
    Drafts {
        attempt: u32,
        dirty: bool,
        #[serde(rename = "heldAt", skip_serializing_if = "Option::is_none")]
        held_at: Option<i64>,
    },
}

// Each restart hold is consumed only by its owner or by the orphan
// timeout. Handing a restart to the process plugin keeps its trial checks.
static RESTART_HOLD: std::sync::Mutex<Option<(String, UpdatePreparation)>> =
    std::sync::Mutex::new(None);

fn release_restart(owner: &str, attempt: u32) {
    let hold = RESTART_HOLD.lock().unwrap_or_else(|error| error.into_inner())
        .take_if(|(label, guard)| label.as_str() == owner && guard.attempt == attempt);
    drop(hold);
}

fn hold_restart(label: &str, guard: UpdatePreparation) -> UpdateReply {
    let attempt = guard.attempt;
    let owner = label.to_owned();
    let held_at = chrono::Utc::now().timestamp_millis();
    *RESTART_HOLD.lock().unwrap_or_else(|error| error.into_inner()) =
        Some((owner.clone(), guard));
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
        release_restart(&owner, attempt);
    });
    UpdateReply::Drafts { attempt, dirty: false, held_at: Some(held_at) }
}

// Native ownership spans installation and recording its result. A WebView
// disappearing after this task starts cannot strand a reservation.
static PENDING_RESTART: Mutex<Option<PendingRestart>> = Mutex::const_new(None);

async fn install_update(
    app: AppHandle, trial_owner: Option<String>, version: String, approved_attempt: u32,
) -> Result<PendingRestart, String> {
    let mut pending = PENDING_RESTART.lock().await;
    if let Some(installed) = pending.as_ref() {
        return Ok(installed.clone());
    }
    let updater = app.updater().map_err(|_| "update_unavailable")?;
    let update = updater.check().await.map_err(|_| "update_check_failed")?
        .filter(|update| update.version.to_string() == version)
        .ok_or("update_version_changed")?;
    if let Some(label) = trial_owner {
        crate::agent_wire::install_update(&app, &label, &updater, update, &version, approved_attempt).await?;
    } else {
        let bytes = update.download(|_, _| {}, || {}).await.map_err(|_| "update_install_failed")?;
        // On Windows the installer can exit the process before relaunch() runs.
        let _drafts = prepare_update(&app, Some(approved_attempt)).await?;
        // The phone server steps aside for the install (and is brought back where
        // this process lives on); see `around_update_install`.
        let installed = crate::pocket_server::around_update_install(&app, || update.install(bytes).is_ok()).await;
        if !installed {
            return Err("update_install_failed".into());
        }
    }
    let installed = PendingRestart { version, current_version: app.package_info().version.to_string() };
    *pending = Some(installed.clone());
    Ok(installed)
}

#[cfg(feature = "e2e")]
async fn install_fixture_update(
    app: &AppHandle, label: &str, version: String, fixture: &e2e_fixture::Fixture, approved_attempt: u32,
) -> Result<PendingRestart, String> {
    let mut pending = PENDING_RESTART.lock().await;
    if let Some(installed) = pending.as_ref() { return Ok(installed.clone()); }
    fixture.download(&version)?;
    let _lease = reserve_trial_update(app, label)?.ok_or("update unavailable in a test profile")?;
    eprintln!("C2C_E2E update_reserved");
    let _drafts = prepare_update(app, Some(approved_attempt)).await?;
    fixture.apply(&version)?;
    let installed = PendingRestart { version, current_version: app.package_info().version.to_string() };
    *pending = Some(installed.clone());
    Ok(installed)
}

// Recovery only saves the layout. Either kind of hold must remain releasable by its owner.
fn requires_update_access(request: Option<&UpdateRequest>) -> bool {
    !matches!(request, Some(UpdateRequest::PrepareRecoveryRestart | UpdateRequest::ReleaseRestart { .. }))
}

#[tauri::command]
pub async fn update_restart_pending(
    _trusted: TrustedAppCaller,
    app: AppHandle,
    window: tauri::Window,
    state: State<'_, AppState>,
    request: Option<UpdateRequest>,
) -> Result<Option<UpdateReply>, String> {
    let label = window.label();
    let leader = state.window_registry.leader().as_deref() == Some(label);
    let test_profile_update = crate::test_profile::is_active() && requires_update_access(request.as_ref());
    #[cfg(feature = "e2e")]
    let fixture = if test_profile_update {
        if state.window_registry.agent_wire().is_none() || (!leader && request.is_none()) {
            return Err("update unavailable in a test profile".into());
        }
        Some(e2e_fixture::active().ok_or("update unavailable in a test profile")?)
    } else {
        None
    };
    #[cfg(not(feature = "e2e"))]
    if test_profile_update {
        return Err("update unavailable in a test profile".into());
    }
    let (version, approved_attempt) = match request {
        None => return Ok(PENDING_RESTART.lock().await.clone().map(UpdateReply::Pending)),
        Some(UpdateRequest::ReleaseRestart { attempt }) => {
            // Role loss must not prevent the original caller from releasing input.
            release_restart(label, attempt);
            return Ok(None);
        }
        Some(UpdateRequest::PrepareRecoveryRestart) => {
            // Grouping can fail in a peer. The leader still writes the final snapshot.
            let guard = prepare_restart(&app, None).await?;
            return Ok(Some(hold_restart(label, guard)));
        }
        _ if !leader => return Err("update_unavailable".into()),
        Some(UpdateRequest::CheckDrafts) => {
            let check = prepare_update(&app, None).await?;
            return Ok(Some(UpdateReply::Drafts { attempt: check.attempt, dirty: check.dirty, held_at: None }));
        }
        Some(UpdateRequest::PrepareRestart { approved_attempt }) => {
            if PENDING_RESTART.lock().await.is_none() {
                return Err("update_unavailable".into());
            }
            let guard = prepare_restart(&app, Some(approved_attempt)).await?;
            return Ok(Some(hold_restart(label, guard)));
        }
        Some(UpdateRequest::Install { version, approved_attempt }) => (version, approved_attempt),
    };
    #[cfg(feature = "e2e")]
    if let Some(fixture) = fixture {
        return install_fixture_update(&app, label, version, &fixture, approved_attempt).await
            .map(|installed| Some(UpdateReply::Pending(installed)));
    }
    let trial_owner = state.window_registry.agent_wire().is_some().then(|| label.to_owned());
    let installed = tauri::async_runtime::spawn(install_update(app, trial_owner, version, approved_attempt))
        .await.map_err(|_| "update_install_failed")??;
    Ok(Some(UpdateReply::Pending(installed)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{from_value, json, to_value};

    #[test]
    fn fixture_and_both_windows_installers_hold_the_same_preparation_until_install_returns() {
        let source = include_str!("update.rs").split_once("#[cfg(test)]").unwrap().0;
        let trial = include_str!("../agent_wire/lifecycle.rs").split_once("pub(crate) async fn install_update(").unwrap().1;
        let (real, fixture) = source.split_once("async fn install_fixture_update(").unwrap();
        for (path, install) in [(real, "update.install(bytes)"), (trial, "current.install(bytes)"),
            (fixture, "fixture.apply(&version)")]
        {
            let (before, after) = path.split_once(install).unwrap();
            let preparation = before.rsplit_once("let _drafts = ").unwrap().1;
            assert!(preparation.contains("prepare_update("));
            assert!(preparation.contains("Some(approved_attempt)).await?"));
            assert!(!preparation.contains("drop(_drafts)"));
            assert!(!after.is_empty());
        }
        let restart = source.split_once("Some(UpdateRequest::PrepareRestart").unwrap().1;
        assert!(restart.contains("prepare_restart("));
    }

    #[test]
    fn test_profiles_allow_recovery_and_release_without_enabling_updates() {
        use UpdateRequest::*;
        assert!(!requires_update_access(Some(&PrepareRecoveryRestart)));
        assert!(!requires_update_access(Some(&ReleaseRestart { attempt: 7 })));
        assert!(requires_update_access(None));
        assert!(requires_update_access(Some(&CheckDrafts)));
        assert!(requires_update_access(Some(&PrepareRestart { approved_attempt: 7 })));
        assert!(requires_update_access(Some(&Install { version: "1.0.1".into(), approved_attempt: 7 })));
    }

    #[test]
    fn update_commands_require_the_reviewed_attempt_and_preserve_pending_restart_shape() {
        for kind in ["install", "prepareRestart"] {
            let args = json!({ "kind": kind, "version": "1.0.1" });
            assert!(from_value::<UpdateRequest>(args).is_err());
        }
        assert!(matches!(
            from_value(json!({ "kind": "install", "version": "1.0.1", "approvedAttempt": 7 })),
            Ok(UpdateRequest::Install { approved_attempt: 7, .. })
        ));
        assert!(matches!(
            from_value(json!({ "kind": "prepareRestart", "approvedAttempt": 7 })),
            Ok(UpdateRequest::PrepareRestart { approved_attempt: 7 })
        ));
        assert!(matches!(
            from_value(json!({ "kind": "releaseRestart", "attempt": 9 })),
            Ok(UpdateRequest::ReleaseRestart { attempt: 9 })
        ));
        assert!(matches!(
            from_value(json!({ "kind": "prepareRecoveryRestart" })),
            Ok(UpdateRequest::PrepareRecoveryRestart)
        ));
        let hold = UpdateReply::Drafts { attempt: 8, dirty: false, held_at: Some(42) };
        assert_eq!(to_value(hold).unwrap(), json!({ "attempt": 8, "dirty": false, "heldAt": 42 }));
        let reply = UpdateReply::Drafts { attempt: 7, dirty: true, held_at: None };
        assert_eq!(to_value(reply).unwrap(), json!({ "attempt": 7, "dirty": true }));
        let pending = PendingRestart { version: "1.0.1".into(), current_version: "1.0.0".into() };
        assert_eq!(to_value(UpdateReply::Pending(pending)).unwrap(),
            json!({ "version": "1.0.1", "currentVersion": "1.0.0" }));
    }
}
