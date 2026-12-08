//! Product boundary for new, directly owned Codex conversations.
mod account_check;
mod account_switch;
mod child_env;
mod close;
mod connection;
mod direct;
#[cfg(feature = "e2e")]
pub(crate) mod e2e_fixture;
mod codex_schema;
mod interactions;
pub(crate) mod ipc;
mod journal;
mod lifecycle;
#[cfg(test)]
mod lifecycle_tests;
#[cfg(test)]
mod c2i2_tests;
mod native_close;
mod native_stop;
mod placement;
mod protocol;
mod rollouts;
mod rpc;
mod shared_stop;
mod store;
mod trial;
mod turn;

pub(crate) use lifecycle::{install_update, register_process_plugin, report_blocked, reserve_native_implicit_exit};
#[cfg(feature = "e2e")]
pub(crate) use lifecycle::probe_wrong_process_plugin;
#[cfg(feature = "e2e")]
pub(crate) use lifecycle::reserve_trial_update;
pub(crate) use placement::PlacementRef;
pub(crate) use trial::Trial;

use crate::window_registry::WindowFragment;
use crate::AppState;
use close::{Close, Phase};
use placement::Placements;
use serde::{Serialize, Serializer};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager};
use uuid::Uuid;

#[derive(Clone)]
pub(crate) struct Coordinator(Arc<Runtime>);

struct Runtime {
    generation: Uuid,
    state: Mutex<Inner>,
}

struct Inner {
    placements: Placements,
    store: Option<store::Store>,
    close: Option<Close>,
    worker: Option<Uuid>,
    lifecycle: Option<Uuid>,
    draft_flush: Option<account_switch::DraftFlush>,
    direct: direct::Direct,
}

impl Inner {
    fn prune_history(&mut self) {
        self.direct.prune_history(&self.placements, self.store.as_ref());
    }
}

impl Coordinator {
    pub(crate) fn from_boot(trial: &Trial) -> Option<Self> {
        let generation = trial.generation()?;
        let store = trial.runtime().and_then(|path| store::Store::open(path).ok());
        Some(Self(Arc::new(Runtime {
            generation,
            state: Mutex::new(Inner {
                placements: Placements::default(),
                store,
                close: None,
                worker: None,
                lifecycle: None,
                draft_flush: None,
                direct: direct::Direct::default(),
            }),
        })))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    pub(crate) fn serialize_placement(&self) -> PlacementGuard<'_> {
        PlacementGuard(self.lock())
    }

    fn has_recorded_child(&self) -> bool {
        self.lock().store.as_ref().and_then(|store| store.view().ok())
            .is_some_and(|data| data.child.is_some())
    }

    pub(crate) fn generation(&self) -> Uuid { self.0.generation }

    pub(crate) fn recipient_is_current(&self, label: &str, placement: PlacementRef) -> bool {
        placement.generation == self.0.generation && self.lock().placements.current(label, placement)
    }

    fn closing(&self) -> bool {
        let state = self.lock();
        state.close.is_some() || state.lifecycle.is_some()
    }

    fn advance(&self, app: &AppHandle, id: Uuid) -> Result<Phase, &'static str> {
        let mut state = self.lock();
        if state.worker != Some(id) {
            return Err("trial_close_changed");
        }
        let Inner { placements, store, close, worker, .. } = &mut *state;
        let close = close.as_mut().ok_or("trial_close_changed")?;
        let store = store.as_mut().ok_or("trial_store_unavailable")?;
        close.check_implicit_exit(self::close::window_would_exit(app, close.window()), store)?;
        let phase = close.advance(
            |row| native_close::stop_terminal(app, &row.tab.session_id, row.epoch, row.result),
            placements, store,
        );
        if !matches!(&phase, Ok(Phase::Running | Phase::Waiting)) {
            *worker = None;
            state.prune_history();
        }
        phase
    }

    fn hold_close_unconfirmed(&self, id: Uuid) {
        let mut state = self.lock();
        if let Some(close) = state.close.as_mut().filter(|close| close.operation() == id) {
            close.hold_unconfirmed();
        }
    }

    fn end_worker(&self, id: Uuid) {
        let mut state = self.lock();
        if state.worker == Some(id) { state.worker = None; }
    }

    pub(crate) fn verify_destroy<T>(
        &self,
        label: &str,
        app: &AppHandle,
        app_state: &AppState,
        commit: impl FnOnce() -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let state = self.lock();
        let close = state.close.as_ref().filter(|close| close.may_destroy(label, &state.placements, app_state))
            .ok_or("trial_window_close_unconfirmed")?;
        close.check_held(self::close::visible_peer_remains(app, label))?;
        close.check_implicit_exit(self::close::window_would_exit(app, label),
            state.store.as_ref().ok_or("trial_store_unavailable")?)?;
        // Publish, adoption and closure all use the same order before touching
        // the old registry. Drop this lock before the native destroy callback.
        commit()
    }

    pub(crate) fn finish_window_destroy(&self, label: &str) {
        let mut state = self.lock();
        if !state.close.as_ref().is_some_and(|close| close.window() == label && close.destroyed()) {
            return;
        }
        if let Inner { store: Some(store), close: Some(close), .. } = &mut *state {
            let _ = close.remove_record(store, false);
        }
        state.close = None;
    }
}

pub(crate) enum WireMovePhase { Committed, Received, RolledBack }

pub(crate) struct PlacementGuard<'a>(std::sync::MutexGuard<'a, Inner>);

impl PlacementGuard<'_> {
    pub(crate) fn begin_move(
        &mut self, id: &str, source: &str, destination: &str, workspaces: Vec<String>,
    ) -> Result<(), &'static str> {
        if self.0.lifecycle.is_some() || self.0.close.is_some() {
            return Err("trial_lifecycle_busy");
        }
        self.0.placements.begin_move(id, source, destination, workspaces);
        self.0.prune_history();
        Ok(())
    }

    pub(crate) fn advance_move(&mut self, id: &str, phase: WireMovePhase) {
        self.0.placements.advance_move(id, phase);
        self.0.prune_history();
    }

    pub(crate) fn destroyed(&mut self, label: &str) {
        self.invalidate(label);
        self.0.placements.destroyed(label);
    }

    pub(crate) fn reference(
        &self, label: &str, publisher: &str, document: u64, generation: Uuid,
    ) -> Option<PlacementRef> {
        self.0.placements.reference(label, publisher, document, generation)
    }

    pub(crate) fn can_accept(&self, fragment: &WindowFragment, layout: &WindowFragment) -> bool {
        self.0.placements.can_accept(fragment, layout)
    }

    pub(crate) fn accept(&mut self, fragment: &WindowFragment, publisher: &str, document: u64) {
        self.0.placements.accept(fragment, publisher, document);
        self.0.prune_history();
    }

    pub(crate) fn invalidate(&mut self, label: &str) {
        self.0.placements.invalidate(label);
        self.0.prune_history();
        if self.0.close.as_ref().is_some_and(|close| close.window() == label && close.may_cancel()) {
            let Inner { store, close, .. } = &mut *self.0;
            if let (Some(store), Some(plan)) = (store, close.as_ref()) {
                let _ = plan.remove_record(store, true);
            }
            *close = None;
        }
    }

    pub(crate) fn transfer(&mut self, source: &str, destination: &str, ids: Vec<String>) {
        self.0.placements.transfer(source, destination, &ids);
        self.0.prune_history();
    }
}

pub(super) const STOP_UNCONFIRMED: &str = "trial_conversation_stop_unconfirmed";

pub(crate) struct Lifecycle {
    coordinator: Coordinator,
    id: Uuid,
    previous_switch_uncertainty: Option<bool>,
}

impl Lifecycle {
    fn acquire(coordinator: &Coordinator) -> Result<Self, String> {
        // The shared app-server this boot started is stopped through its own
        // handle. A child recorded by an earlier boot keeps the hold.
        native_stop::reap_broken(coordinator, false);
        match native_stop::NativeStop::owned(coordinator) {
            Some(mut source) => Self::acquire_with(coordinator, Some(&mut source), shared_stop::CONFIRMATION_WINDOW),
            None => Self::acquire_with(coordinator, None, shared_stop::CONFIRMATION_WINDOW),
        }
    }

    /// Quitting after a kill: the child an earlier boot left cannot be stopped from
    /// here and quitting does not change it, so the app may quit. Its record stays
    /// for the next start's check; update, restart and the Codex switch still wait.
    fn acquire_for_quit(coordinator: &Coordinator) -> Result<Self, String> {
        {
            let mut state = coordinator.lock();
            if state.store.as_ref().is_some_and(store::Store::child_from_earlier_boot) {
                if state.lifecycle.is_some() || state.close.is_some() {
                    return Err("trial_lifecycle_busy".into());
                }
                let id = Uuid::new_v4();
                state.lifecycle = Some(id);
                return Ok(Self { coordinator: coordinator.clone(), id, previous_switch_uncertainty: None });
            }
        }
        Self::acquire(coordinator)
    }

    fn record_switch_intent(&mut self) -> Result<(), &'static str> {
        let mut state = self.coordinator.lock();
        if state.lifecycle != Some(self.id) { return Err("trial_lifecycle_busy"); }
        let previous = state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            let previous = data.account_switch_uncertain;
            data.account_switch_uncertain = true;
            Ok(previous)
        })?;
        self.previous_switch_uncertainty = Some(previous);
        state.direct.invalidate_history();
        Ok(())
    }

    pub(crate) fn finish_switch<T>(
        &self, result: Result<T, String>, account_changed: impl FnOnce(),
    ) -> Result<T, String> {
        use crate::cli_accounts::{
            ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_CODEX_CONFIG_UNREADABLE,
            ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED, ERR_CODEX_IDENTITY_INVALID,
            ERR_CODEX_IDENTITY_UNREADABLE, ERR_LIVE_LOGIN_UNAVAILABLE, ERR_NEEDS_RELOGIN,
            ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED, ERR_SNAPSHOT_INVALID,
            ERR_SNAPSHOT_PROVIDER_MISMATCH, ERR_SNAPSHOT_UNAVAILABLE,
        };
        if result.as_ref().err().is_some_and(|error| matches!(
            error.strip_prefix("cli_account.api.core_error:").unwrap_or(error),
            ERR_ACCOUNTS_UNAVAILABLE | ERR_BACKUP_FAILED | ERR_CODEX_CONFIG_UNREADABLE
                | ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED | ERR_CODEX_IDENTITY_INVALID
                | ERR_CODEX_IDENTITY_UNREADABLE | ERR_LIVE_LOGIN_UNAVAILABLE | ERR_NEEDS_RELOGIN
                | ERR_PROFILE_NOT_FOUND | ERR_REGISTRY_SAVE_FAILED | ERR_SNAPSHOT_INVALID
                | ERR_SNAPSHOT_PROVIDER_MISMATCH | ERR_SNAPSHOT_UNAVAILABLE
                | crate::cli_accounts::api::ALREADY_ACTIVE
        )) {
            if let Some(previous) = self.previous_switch_uncertainty {
                if let Some(store) = self.coordinator.lock().store.as_mut() {
                    let _ = store.edit(|data| { data.account_switch_uncertain = previous; Ok(()) });
                }
            }
            return result;
        }

        let recorded = self.record_switch(result.is_err());
        account_changed();
        // Preserve the switcher's original failure even if recording the
        // uncertainty also failed. The store then refuses further use.
        result.and_then(|value| { recorded?; Ok(value) })
    }

    fn record_switch(&self, uncertain: bool) -> Result<(), &'static str> {
        let mut state = self.coordinator.lock();
        state.direct.invalidate_history();
        state.store.as_mut().ok_or("trial_store_unavailable")?.edit(|data| {
            data.account = Uuid::new_v4();
            data.verified_account = false;
            data.account_switch_uncertain = uncertain;
            Ok(())
        })
    }
}

impl Drop for Lifecycle {
    fn drop(&mut self) {
        let mut state = self.coordinator.lock();
        if state.lifecycle == Some(self.id) {
            state.draft_flush = None;
            state.lifecycle = None;
        }
    }
}

fn reserve_lifecycle(app: &AppHandle) -> Result<Option<Lifecycle>, String> {
    let Some(state) = app.try_state::<AppState>() else { return Ok(None); };
    state.window_registry.agent_wire().map(Lifecycle::acquire).transpose()
}

pub(crate) async fn reserve_codex_switch(
    app: &AppHandle, provider: crate::cli_accounts::CliProvider,
) -> Result<Option<account_switch::AccountSwitch>, String> {
    if provider != crate::cli_accounts::CliProvider::Codex { return Ok(None); }
    let Some(lease) = reserve_lifecycle(app)? else { return Ok(None); };
    account_switch::AccountSwitch::reserve(app, lease).await.map(Some)
}

pub(crate) fn reserve_native_quit(app: &AppHandle) -> Result<Option<Lifecycle>, String> {
    let Some(state) = app.try_state::<AppState>() else { return Ok(None); };
    state.window_registry.agent_wire().map(reserve_quit).transpose()
}

/// The reservation for quitting the app: the menu, the last window and the exit command.
pub(super) fn reserve_quit(coordinator: &Coordinator) -> Result<Lifecycle, String> {
    Lifecycle::acquire_for_quit(coordinator)
}

struct TrialDocumentScript(String);

impl tauri::plugin::Plugin<tauri::Wry> for TrialDocumentScript {
    fn name(&self) -> &'static str { "agent-wire-document" }
    fn initialization_script(&self) -> Option<String> { Some(self.0.clone()) }
}

/// The initialization script that tells the ON boot's own windows about the trial.
pub(super) fn trial_boot_script(trial: &Trial) -> Option<String> {
    let generation = trial.generation()?;
    // Where the not-logged-in guidance asks the person to run `codex login` (§ login).
    let home = trial.runtime()?.join("agent-wire").join("v1").join("codex-home");
    let codex_home = serde_json::to_string(&home.display().to_string()).ok()?;
    #[cfg(feature = "e2e")]
    let fixture = e2e_fixture::active().map(|fixture| {
        format!(", fixtureUpdateVersion: {:?}", fixture.available_version())
    }).unwrap_or_default();
    #[cfg(not(feature = "e2e"))]
    let fixture = "";
    Some(format!(r#"
        (() => {{
            const boot = Object.freeze({{ runningEnabled: true, generation: "{generation}", codexHome: {codex_home}{fixture} }});
            // Tauri can publish its window metadata after this initialization script.
            // Read it synchronously with the first consumer, before choosing the UI.
            Object.defineProperty(window, "__MYCMUX_AGENT_WIRE_BOOT__", {{
                get() {{
                    const metadata = window.__TAURI_INTERNALS__?.metadata;
                    const label = metadata?.currentWindow?.label;
                    if (window !== window.top || label !== metadata?.currentWebview?.label) return;
                    if (label !== "main" && !/^mycmux-w[0-9]+$/.test(label ?? "")) return;
                    const local = window.location.hostname === "tauri.localhost"
                        || window.location.protocol === "tauri:" && window.location.hostname === "localhost"
                        || {debug} && window.location.origin === "http://localhost:1420";
                    return local ? boot : undefined;
                }}
            }});
        }})();
    "#, debug = cfg!(debug_assertions)))
}

pub(crate) fn advertise_trial(
    builder: tauri::Builder<tauri::Wry>, trial: &Trial,
) -> tauri::Builder<tauri::Wry> {
    let Some(script) = trial_boot_script(trial) else { return builder; };
    builder.plugin(TrialDocumentScript(script))
    .on_page_load(|view, payload| {
        use tauri::webview::PageLoadEvent;
        if !matches!(payload.event(), PageLoadEvent::Finished) || view.label() != view.window().label() {
            return;
        }
        let url = payload.url();
        let local = match (url.scheme(), url.host_str()) {
            ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost")) => true,
            ("http", Some("localhost")) => cfg!(debug_assertions) && url.port() == Some(1420),
            _ => false,
        };
        if !local { return; }
        let Some(state) = view.try_state::<AppState>() else { return; };
        let Some(proof) = state.window_registry.issue_wire_document(view.label()) else { return; };
        let _ = view.eval(format!(r#"
            if (window.__MYCMUX_AGENT_WIRE_BOOT__ && !window.__MYCMUX_AGENT_WIRE_DOCUMENT__) {{
                Object.defineProperty(window, "__MYCMUX_AGENT_WIRE_DOCUMENT__", {{ value: "{proof}" }});
                window.dispatchEvent(new Event("mycmux-agent-wire-document"));
            }}
        "#));
    })
}

fn wire_decimal<S: Serializer>(value: &Option<u64>, serializer: S) -> Result<S::Ok, S::Error> {
    value.map(|number| number.to_string()).serialize(serializer)
}
