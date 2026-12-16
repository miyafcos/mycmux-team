use super::{reserve_lifecycle, Coordinator, Lifecycle, STOP_UNCONFIRMED};
use crate::AppState;
use serde_json::Value;
use tauri::ipc::{Invoke, InvokeBody};
use tauri::plugin::{Plugin, TauriPlugin};
use tauri::{AppHandle, ExitRequestApi, Manager, RunEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, Updater};

pub(crate) fn register_process_plugin(
    builder: tauri::Builder<tauri::Wry>, trial: super::Trial,
) -> tauri::Builder<tauri::Wry> {
    let running = trial.generation().is_some();
    let builder = builder.manage(trial);
    if running { builder.plugin(GuardedProcess::new()) }
    else { builder.plugin(tauri_plugin_process::init()) }
}

#[cfg(feature = "e2e")]
pub(crate) fn probe_wrong_process_plugin(
    builder: tauri::Builder<tauri::Wry>, trial: super::Trial,
) -> tauri::Builder<tauri::Wry> {
    builder.manage(trial).plugin(GuardedProcess::new())
}

struct GuardedProcess {
    inner: TauriPlugin<tauri::Wry>,
    reservation: Option<Lifecycle>,
}

impl GuardedProcess {
    pub(crate) fn new() -> Self {
        Self { inner: tauri_plugin_process::init(), reservation: None }
    }
}

impl Plugin<tauri::Wry> for GuardedProcess {
    fn name(&self) -> &'static str { self.inner.name() }

    fn initialize(&mut self, app: &AppHandle, config: Value) -> Result<(), Box<dyn std::error::Error>> {
        self.inner.initialize(app, config)
    }

    fn initialization_script(&self) -> Option<String> { self.inner.initialization_script() }

    fn on_event(&mut self, app: &AppHandle, event: &RunEvent) {
        self.inner.on_event(app, event);
        if matches!(event, RunEvent::Exit) { self.reservation = None; }
    }

    fn extend_api(&mut self, invoke: Invoke) -> bool {
        let command = invoke.message.command();
        if !matches!(command, "exit" | "restart") || command == "exit" && !valid_exit(&invoke) {
            return self.inner.extend_api(invoke);
        }
        let view = invoke.message.webview_ref();
        let app = view.app_handle().clone();
        let state = app.try_state::<AppState>();
        let registry = state.as_ref().map(|state| &state.window_registry);
        let primary = view.label() == view.window().label();
        let ready = primary && registry.is_some_and(|registry| registry.wire_document_is_ready(view.label()));
        let coordinator = registry.and_then(|registry| registry.agent_wire()).filter(|_| primary);
        let quit = command == "exit";
        #[cfg(feature = "e2e")]
        let fixture_restart = command == "restart" && super::e2e_fixture::restart_held();
        match delegate_process(
            invoke,
            || if quit { reserve_process_exit(coordinator, ready) } else { reserve_process_command(coordinator, ready) },
            |invoke, reservation| {
                #[cfg(feature = "e2e")]
                if fixture_restart {
                    eprintln!("C2C_E2E restart_held");
                    invoke.resolver.reject("trial_fixture_restart_held");
                    return true;
                }
                self.reservation = reservation;
                self.inner.extend_api(invoke)
            },
        ) {
            Ok(handled) => handled,
            Err((invoke, error)) => {
                if ready || error == STOP_UNCONFIRMED {
                    report_blocked(&app, &error);
                }
                invoke.resolver.reject(error);
                true
            }
        }
    }
}

pub(super) fn reserve_process_command(
    coordinator: Option<&Coordinator>, ready: bool,
) -> Result<Option<Lifecycle>, String> {
    reserve_process(coordinator, ready, Lifecycle::acquire)
}

/// The process plugin's `exit` quits the app like the menu and the last window.
pub(super) fn reserve_process_exit(
    coordinator: Option<&Coordinator>, ready: bool,
) -> Result<Option<Lifecycle>, String> {
    reserve_process(coordinator, ready, super::reserve_quit)
}

fn reserve_process(
    coordinator: Option<&Coordinator>, ready: bool, acquire: fn(&Coordinator) -> Result<Lifecycle, String>,
) -> Result<Option<Lifecycle>, String> {
    if !ready {
        if coordinator.is_some_and(Coordinator::has_recorded_child) {
            return Err(STOP_UNCONFIRMED.into());
        }
        return Err("trial_document_unconfirmed".into());
    }
    coordinator.map(acquire).transpose()
}

pub(super) fn delegate_process<Call, T>(
    call: Call,
    reserve: impl FnOnce() -> Result<Option<Lifecycle>, String>,
    original: impl FnOnce(Call, Option<Lifecycle>) -> T,
) -> Result<T, (Call, String)> {
    match reserve() {
        Ok(lease) => Ok(original(call, lease)),
        Err(error) => Err((call, error)),
    }
}

fn valid_exit(invoke: &Invoke) -> bool {
    let InvokeBody::Json(args) = invoke.message.payload() else { return false; };
    args.get("code").and_then(Value::as_i64).is_some_and(|code| i32::try_from(code).is_ok())
}

pub(super) fn reserve_for_implicit_exit<T>(
    code: Option<i32>, reserve: impl FnOnce() -> Result<Option<T>, String>,
) -> Result<Option<T>, String> {
    if code.is_none() { reserve() } else { Ok(None) }
}

pub(crate) fn reserve_native_implicit_exit(
    app: &AppHandle, code: Option<i32>, api: &ExitRequestApi,
) -> Result<Option<Lifecycle>, String> {
    let reservation = reserve_for_implicit_exit(code, || super::reserve_native_quit(app));
    if let Err(error) = &reservation {
        api.prevent_exit();
        report_blocked(app, error);
    }
    reservation
}

pub(super) fn blocked_message(error: &str) -> &str {
    if error == STOP_UNCONFIRMED {
        "試用中の Codex の停止を確認できないため、操作を保留しました。"
    } else {
        error
    }
}

pub(crate) fn report_blocked(app: &AppHandle, error: &str) {
    app.dialog().message(blocked_message(error).to_owned()).title("mycmux").show(|_| {});
}

pub(crate) fn reserve_trial_update(app: &AppHandle, label: &str) -> Result<Option<Lifecycle>, String> {
    let lease = reserve_lifecycle(app)?;
    let state = app.state::<AppState>();
    if state.window_registry.leader().as_deref() != Some(label) {
        return Err("update_unavailable".into());
    }
    Ok(lease)
}

pub(crate) async fn install_update(
    app: &AppHandle, label: &str, updater: &Updater, candidate: Update, version: &str,
    approved_attempt: u32,
) -> Result<(), String> {
    let bytes = candidate.download(|_, _| {}, || {}).await.map_err(|_| "update_install_failed")?;
    let _lease = reserve_trial_update(app, label)?;
    let state = app.state::<AppState>();
    let current = updater.check().await.map_err(|_| "update_check_failed")?.filter(|current| {
        current.version.to_string() == version && current.signature == candidate.signature
            && current.download_url == candidate.download_url
    }).ok_or("update_version_changed")?;
    if state.window_registry.leader().as_deref() != Some(label) {
        return Err("update_unavailable".into());
    }
    let _drafts = crate::commands::quit::prepare_update(app, Some(approved_attempt)).await?;
    if state.window_registry.leader().as_deref() != Some(label) {
        return Err("update_unavailable".into());
    }
    current.install(bytes).map_err(|_| "update_install_failed".into())
}
