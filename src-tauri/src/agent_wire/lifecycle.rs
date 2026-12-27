use super::{reserve_lifecycle, shared_stop::ClaudeStops, slots::ChildSlot, Coordinator, Lifecycle};
use crate::AppState;
use serde_json::Value;
use tauri::ipc::{Invoke, InvokeBody};
use tauri::plugin::{Plugin, TauriPlugin};
use tauri::{AppHandle, Emitter, ExitRequestApi, Manager, RunEvent};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_updater::{Update, Updater};
use uuid::Uuid;

/// Only an interactive quit may reserve a failed Codex connection without releasing its record.
/// The same check as a normal quit still applies to all other children of this boot.
impl Coordinator {
    pub(crate) fn reserve_failed_codex_quit(&self, generation: Option<Uuid>) -> Result<Lifecycle, String> {
        if !self.codex_stop_failed(generation) { return Err("trial_lifecycle_changed".into()); }
        let (lease, generation, others, claude) = {
            let mut state = self.lock_after_claude_stop()?;
            // Keep a parked close and its ledger entry intact, including if the user cancels quit.
            if state.lifecycle.is_some() || state.worker.is_some() || state.stopping.contains(&ChildSlot::CODEX)
                || state.close.as_ref().is_some_and(|plan| !plan.is_waiting())
            {
                return Err(state.busy().into());
            }
            let store = state.store.as_ref().ok_or("trial_store_unavailable")?;
            let generation = match store.view() {
                Ok(data) => {
                    for slot in data.children.keys().filter(|slot| **slot != ChildSlot::CODEX) {
                        if !slot.agent.claude_port() && !store.slot_from_earlier_boot(*slot)
                            && !state.direct.acp.contains_key(slot)
                        {
                            return Err(super::stop_unconfirmed(slot.agent).into());
                        }
                    }
                    let recorded = data.codex_child().ok_or("trial_lifecycle_changed")?.generation;
                    if generation.is_some_and(|id| id != recorded) {
                        return Err("trial_lifecycle_changed".into());
                    }
                    Some(recorded)
                }
                Err(error) if store.has_current_non_codex_child() => return Err(error.into()),
                Err(_) => generation, // An unreadable ledger cannot attest to saving a draft.
            };
            let mut others = Vec::new();
            for (slot, child) in &state.direct.acp {
                if child.preparing.is_some() { return Err(super::stop_waiting(slot.agent).into()); }
                others.push(*slot);
            }
            let claude = ClaudeStops::capture(&state)?;
            let id = Uuid::new_v4();
            state.lifecycle = Some(id);
            state.switching = None;
            (Lifecycle { coordinator: self.clone(), id, agent: None, previous_switch_uncertainty: None }, generation, others, claude)
        };
        // An operation could have replaced the connection before we acquired the reservation.
        if !self.codex_stop_failed(generation) { return Err("trial_lifecycle_changed".into()); }
        for slot in others { self.stop_acp_slot(slot)?; }
        claude.stop(self)?;
        Ok(lease)
    }
}

const DRAFT_NOTICE: &str = "mycmux://agent-wire-notice";

use super::account_switch::application_windows as draft_windows;

/// The installer can return or be cancelled, so it cannot leave the editors locked.
struct ExitDrafts {
    app: AppHandle,
    lease: Option<Lifecycle>,
}

impl ExitDrafts {
    fn hold(app: &AppHandle, lease: Option<Lifecycle>) -> Result<Self, String> {
        let held = Self { app: app.clone(), lease };
        if let Some(lease) = held.lease.as_ref() {
            if !lease.flush_quit_drafts(app) && !crate::commands::quit::confirm_trial_loss(app) {
                return Err("trial_quit_cancelled".into());
            }
        }
        Ok(held)
    }
}

impl Drop for ExitDrafts {
    fn drop(&mut self) {
        if let Some(lease) = self.lease.take() { lease.release_quit_drafts(&self.app); }
    }
}

impl Lifecycle {
    /// Reuse the switch's per-document draft acknowledgements without recording an account switch.
    /// Only a blocking worker waits here. Keep editing held through the final confirmation.
    pub(crate) fn flush_quit_drafts(&self, app: &AppHandle) -> bool {
        let labels = draft_windows(app);
        let Ok((windows, ready)) = self.begin_draft_flush(&labels) else { return false; };
        let Some(ready) = ready else { return self.finish_draft_flush(); };
        let mut notified = true;
        for label in windows.keys() {
            if app.emit_to(label.as_str(), DRAFT_NOTICE, serde_json::json!({
                "accountDrafts": { "action":"flush", "operation":self.id, "quit":true }
            })).is_err() {
                notified = false;
            }
        }
        if !notified { return false; }
        let saved = tauri::async_runtime::block_on(async {
            tokio::time::timeout(std::time::Duration::from_secs(8), ready).await
        });
        let recorded = self.finish_draft_flush();
        recorded && matches!(saved, Ok(Ok(true))) && draft_windows(app) == labels
            && self.coordinator.lock().placements.stop_window_revisions().as_ref() == Some(&windows)
    }

    fn finish_draft_flush(&self) -> bool {
        let mut state = self.coordinator.lock();
        state.lifecycle == Some(self.id) && state.store.as_mut().is_some_and(|store| store.flush_pending().is_ok())
    }

    pub(crate) fn release_quit_drafts(self, app: &AppHandle) {
        let operation = self.id;
        drop(self);
        for label in draft_windows(app) {
            let _ = app.emit_to(label.as_str(), DRAFT_NOTICE, serde_json::json!({
                "accountDrafts": { "action":"release", "operation":operation, "quit":true }
            }));
        }
    }
}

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
    target: std::sync::Arc<std::sync::Mutex<ProcessTarget>>,
}

/// The same registered plugin must receive the original invoke after a blocking reservation.
/// The mutex covers plugin dispatch only. No process wait happens with it held.
struct ProcessTarget {
    inner: TauriPlugin<tauri::Wry>,
    reservation: Option<Lifecycle>,
}

impl GuardedProcess {
    pub(crate) fn new() -> Self {
        let inner: TauriPlugin<tauri::Wry> = tauri_plugin_process::init();
        let target = ProcessTarget { inner, reservation: None };
        Self { target: std::sync::Arc::new(std::sync::Mutex::new(target)) }
    }

    fn target(&self) -> std::sync::MutexGuard<'_, ProcessTarget> {
        self.target.lock().unwrap_or_else(|error| error.into_inner())
    }
}

impl Plugin<tauri::Wry> for GuardedProcess {
    fn name(&self) -> &'static str { self.target().inner.name() }

    fn initialize(&mut self, app: &AppHandle, config: Value) -> Result<(), Box<dyn std::error::Error>> {
        self.target().inner.initialize(app, config)
    }

    fn initialization_script(&self) -> Option<String> { self.target().inner.initialization_script() }

    fn on_event(&mut self, app: &AppHandle, event: &RunEvent) {
        let mut target = self.target();
        target.inner.on_event(app, event);
        if matches!(event, RunEvent::Exit) { target.reservation = None; }
    }

    fn extend_api(&mut self, invoke: Invoke) -> bool {
        let command = invoke.message.command();
        if !matches!(command, "exit" | "restart") || command == "exit" && !valid_exit(&invoke) {
            return self.target().inner.extend_api(invoke);
        }
        let view = invoke.message.webview_ref();
        let app = view.app_handle().clone();
        let state = app.try_state::<AppState>();
        let registry = state.as_ref().map(|state| &state.window_registry);
        let primary = view.label() == view.window().label();
        let ready = primary && registry.is_some_and(|registry| registry.wire_document_is_ready(view.label()));
        let coordinator = registry.and_then(|registry| registry.agent_wire()).filter(|_| primary).cloned();
        let quit = command == "exit";
        let off_thread = ready && coordinator.is_some();
        drop(state);
        let target = self.target.clone();
        #[cfg(feature = "e2e")]
        let fixture_restart = command == "restart" && super::e2e_fixture::restart_held();
        let reserve = move || {
            let coordinator = coordinator.as_ref();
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
                    let mut drafts = match ExitDrafts::hold(&app, reservation) {
                        Ok(drafts) => drafts,
                        Err(error) => {
                            invoke.resolver.reject(error);
                            return true;
                        }
                    };
                    let view = invoke.message.webview_ref();
                    if !app.try_state::<AppState>().is_some_and(|state| state.window_registry.wire_document_is_ready(view.label())) {
                        invoke.resolver.reject("trial_document_unconfirmed");
                        return true;
                    }
                    let mut target = target.lock().unwrap_or_else(|error| error.into_inner());
                    target.reservation = drafts.lease.take();
                    let handled = target.inner.extend_api(invoke);
                    if !handled { drafts.lease = target.reservation.take(); }
                    handled
                },
            ) {
                Ok(handled) => handled,
                Err((invoke, error)) => {
                    if ready || super::stop_unconfirmed_agent(&error).is_some() {
                        report_blocked(&app, &error);
                    }
                    invoke.resolver.reject(error);
                    true
                }
            }
        };
        if off_thread {
            tauri::async_runtime::spawn_blocking(reserve);
            true
        } else {
            reserve()
        }
    }
}

pub(super) fn reserve_process_command(
    coordinator: Option<&Coordinator>, ready: bool,
) -> Result<Option<Lifecycle>, String> {
    reserve_process(coordinator, ready, Lifecycle::acquire_for_restart)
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
        if let Some(refusal) = coordinator.and_then(Coordinator::recorded_child_refusal) {
            return Err(refusal.into());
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
    // Explicit exit (including restart) and OS shutdown keep their existing path. An implicit
    // exit that still needs Codex recovery or a Claude stop must not wait on the run-loop thread.
    if code.is_none() && app.try_state::<AppState>()
        .and_then(|state| state.window_registry.agent_wire().map(Coordinator::implicit_exit_needs_worker))
        .unwrap_or(false)
    {
        api.prevent_exit();
        crate::commands::quit::begin_quit(app);
        return Err("trial_lifecycle_busy".into());
    }
    let reservation = reserve_for_implicit_exit(code, || super::reserve_native_quit(app));
    if let Err(error) = &reservation {
        api.prevent_exit();
        report_blocked(app, error);
    }
    reservation
}

/// The words of quitting's dialog. They are the screen's words for the same codes
/// (`src/lib/agentWireLifecycle.ts`, `tests/test_agent_wire_product.py` compares them). Review F-04.
pub(super) fn blocked_message(error: &str) -> &str {
    use super::slots::AgentKind;
    let error = if error == super::CODEX_STOP_FAILED { super::STOP_UNCONFIRMED } else { error };
    match super::stop_unconfirmed_agent(error) {
        Some(AgentKind::Codex) => return "Codex の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。",
        Some(AgentKind::Gemini) => return "Gemini の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。",
        Some(AgentKind::Grok) => return "Grok の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。",
        Some(AgentKind::Claude) => return "Claude の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。",
        Some(AgentKind::ClaudeCodex) => return "claude-codex の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。",
        None => {}
    }
    match super::stop_waiting_agent(error) {
        Some(AgentKind::Codex) =>
            return "Codex の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。",
        Some(AgentKind::Gemini) =>
            return "Gemini の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。",
        Some(AgentKind::Grok) =>
            return "Grok の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。",
        Some(AgentKind::Claude) =>
            return "Claude の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。",
        Some(AgentKind::ClaudeCodex) =>
            return "claude-codex の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。",
        None => {}
    }
    match error {
        "trial_account_switching_codex" => "Codex のアカウントを切り替えています。終わるまで待ってください。",
        "trial_account_switching_gemini" => "Gemini のアカウントを切り替えています。終わるまで待ってください。",
        "trial_account_switching_grok" => "Grok のアカウントを切り替えています。終わるまで待ってください。",
        "trial_account_switching_claude" => "Claude のアカウントを切り替えています。終わるまで待ってください。",
        "trial_lifecycle_busy" =>
            "会話の表示で、更新・終了・再起動・タブやウィンドウを閉じる処理のどれかが進んでいます。終わってから、もう一度お試しください。",
        "trial_lifecycle_failed" => "会話の表示の処理を始められなかったため、中止しました。もう一度お試しください。",
        "trial_store_unavailable" => "会話の表示の記録を読み取れないため、中止しました。mycmux を起動し直すまで、この状態が続きます。",
        "trial_store_save_failed" => "保存できませんでした。もう一度お試しください。",
        "trial_store_unconfirmed" => "会話の表示の記録を保存できたか確認できません。少し待ってから、もう一度お試しください。直らないときは、書きかけの文をほかの場所に写してから、mycmux を終了して起動し直してください。",
        "trial_lifecycle_cancelled" => "Codex を止めなかったため、中止しました。",
        "trial_lifecycle_confirmation_expired" =>
            "確認の画面を開いてから時間がたったため、中止しました。もう一度お試しください。",
        "trial_lifecycle_changed" => "確認の間に会話の表示が変わったため、中止しました。もう一度お試しください。",
        _ => error,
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
    // Stopping an earlier boot's child can take seconds: not on an async thread (review SA-04).
    let _lease = {
        let (app, label) = (app.clone(), label.to_owned());
        tauri::async_runtime::spawn_blocking(move || {
            let lease = reserve_trial_update(&app, &label)?;
            ExitDrafts::hold(&app, lease)
        }).await
            .map_err(|_| "update_install_failed")??
    };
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
    // The phone server steps aside for the install, as on the ordinary path.
    if crate::pocket_server::around_update_install(app, || current.install(bytes).is_ok()).await {
        Ok(())
    } else {
        Err("update_install_failed".into())
    }
}

#[cfg(test)]
mod recovery_exit_tests {
    use super::*;
    use crate::agent_wire::store::{ChildIntent, Phase};

    #[tokio::test]
    async fn recovery5_quit_return_preserves_the_failed_record_then_allows_retry_and_a_turn() {
        use crate::agent_wire::{placement::Place, slots::{AgentKind, SessionId}, store::{CodexHome, Conversation},
            tree_stop::fake::{Ends, FakeProcesses}, Trial};
        use crate::window_registry::WindowFragment;
        use std::sync::Arc;

        let (runtime, first) = super::super::lifecycle_tests::boot();
        let (generation, tab, thread) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let place = Place { workspace_id: "fixture".into(), pane_id: "pane".into() };
        first.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, Conversation {
                tab, allocation: Uuid::new_v4(), place: place.clone(), cwd: runtime.path().to_owned(),
                preferences: Default::default(), agent: AgentKind::Codex, codex_home: Some(CodexHome::Terminal),
                session: Some(SessionId::Codex(thread)), draft: "previous".into(),
                account: data.accounts.codex.account, archived: false,
            });
            data.set_codex_child(Some(ChildIntent { operation: Uuid::new_v4(), generation,
                phase: Phase::Observed { pid: 4242, birth: 12 }, targets: vec![tab], boot_session: None }));
            Ok(())
        }).unwrap();
        drop(first);
        let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let processes = Arc::new(FakeProcesses::with(&[(4242, 12, Ends::Never)]));
        let wire = Coordinator::build(&trial, processes.clone()).unwrap();
        let placement = {
            let mut state = wire.lock();
            state.placements.accept(&WindowFragment {
                window_label: "main".into(),
                workspaces: vec![serde_json::json!({"id": "fixture", "panes":[{"pane_id":"pane", "tabs":[]}]})],
                ..Default::default()
            }, "fixture", 1);
            state.placements.reference("main", "fixture", 1, wire.generation()).unwrap()
        };
        assert_eq!(super::super::reserve_quit(&wire).err().as_deref(), Some("trial_connection_stop_failed"));
        assert!(wire.reserve_failed_codex_quit(Some(Uuid::new_v4())).is_err(), "not a previous generation");
        let lease = wire.reserve_failed_codex_quit(Some(generation)).unwrap();
        assert!(wire.reserve_failed_codex_quit(Some(generation)).is_err(), "no second quit");
        assert_eq!(processes.calls(), ["ask 4242", "force 4242"], "the confirmation does not repeat the stop");
        let (_, ready) = lease.begin_draft_flush(&std::collections::BTreeSet::from(["main".to_owned()])).unwrap();
        wire.save_draft("main", placement, tab, "saved before quit".into()).unwrap();
        wire.acknowledge_account_drafts("main", placement, lease.id, true).unwrap();
        assert!(ready.unwrap().await.unwrap());
        assert!(wire.save_draft("main", placement, tab, "while held".into()).is_err());
        drop(lease); // Return
        {
            let mut state = wire.lock();
            assert!(state.lifecycle.is_none() && state.draft_flush.is_none());
            let stored = state.store.as_ref().unwrap().view().unwrap();
            assert_eq!(stored.codex_child().unwrap().generation, generation);
            assert_eq!(stored.conversations[&tab].draft, "saved before quit");
            state.processes = Arc::new(FakeProcesses::default());
        }
        wire.recheck_earlier_codex().unwrap();
        assert!(!wire.codex_stop_failed(Some(generation)));
        wire.save_draft("main", placement, tab, "after return".into()).unwrap();
        wire.lock().store.as_mut().unwrap().edit(|data| {
            assert!(data.codex_child().is_none());
            data.confirm_account();
            assert!(data.start_refusal(AgentKind::Codex).is_none());
            Ok(())
        }).unwrap();
        let _fixture = wire.attach_waiting_fixture(Uuid::new_v4(), &[(tab, thread, "main".into(), placement)]);
        let operation = wire.begin_fixture_turn(tab);
        wire.end_fixture_turn(tab, operation);
    }

    #[test]
    fn update_and_process_exit_hold_drafts_before_handing_off() {
        let source = include_str!("lifecycle.rs").split_once("mod recovery_exit_tests").unwrap().0;
        let install = source.split_once("pub(crate) async fn install_update(").unwrap().1;
        assert!(install.find("reserve_trial_update(").unwrap() < install.find("ExitDrafts::hold(").unwrap());
        assert!(install.find("ExitDrafts::hold(").unwrap() < install.find("updater.check()").unwrap());
        let process = source.split_once("fn extend_api(").unwrap().1;
        assert!(process.find("ExitDrafts::hold(").unwrap() < process.find("target.inner.extend_api(").unwrap());
    }

    #[test]
    fn recovery5_quit_a_failed_stop_cannot_authorize_update_or_restart() {
        let (_runtime, wire) = super::super::lifecycle_tests::boot();
        let generation = Uuid::new_v4();
        wire.lock().store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(ChildIntent {
                operation: Uuid::new_v4(), generation, phase: Phase::Spawning,
                targets: Vec::new(), boot_session: None,
            }));
            Ok(())
        }).unwrap();
        // The update and the process plugin keep the strict reservation.
        assert!(Lifecycle::acquire(&wire).is_err());
        for ready in [true, false] {
            assert!(reserve_process_command(Some(&wire), ready).is_err());
            assert!(reserve_process_exit(Some(&wire), ready).is_err());
        }
        assert!(wire.lock().lifecycle.is_none());
        assert_eq!(wire.lock().store.as_ref().unwrap().view().unwrap().codex_child().unwrap().generation, generation);
    }
}
