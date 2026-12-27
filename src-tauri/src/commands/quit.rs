//! Quitting with every window's work written down first.
//!
//! macOS never asked the app before: ⌘Q goes straight to
//! `applicationWillTerminate`, so the only state that survived was whatever the
//! debounced autosave had already written, and anything changed in the last
//! half second was lost (measured on a Mac mini, 2026-09-17: a workspace
//! renamed just before ⌘Q came back under its old name).
//!
//! Each participating window publishes what it holds and the window that
//! owns `data.json` writes the union. Renderer waits are bounded. If preparation
//! or saving cannot be confirmed, ask before exiting without a confirmed save.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use tauri::{AppHandle, Emitter, Manager, State};

/// Sent to every window: publish your workspaces now and stop autosaving.
pub const QUIT_PREPARE_EVENT: &str = "mycmux://prepare-quit";
/// Sent after the preparation phase: write the layout the leader has now.
pub const QUIT_SAVE_EVENT: &str = "mycmux://save-and-quit";

const PREPARE_TIMEOUT: Duration = Duration::from_millis(1_200);
const SAVE_TIMEOUT: Duration = Duration::from_millis(2_500);
const POLL: Duration = Duration::from_millis(20);
const PREPARE_RETRY: Duration = Duration::from_millis(100);

#[derive(Default)]
pub struct QuitCoordinator {
    browser_notice: AtomicBool,
    running: AtomicBool,
    attempt: Mutex<u32>,
    prepared: Mutex<HashMap<String, bool>>,
    sealed: Mutex<HashMap<String, bool>>,
    saved: AtomicBool,
    preparation_timed_out: AtomicBool,
    // Only this attempt's answers count. No document content leaves a window.
    reported_drafts: Mutex<HashSet<String>>,
    // Running tabs and unsent reply-box input, by window.
    reported_impact: Mutex<HashMap<String, (u32, bool)>>,
}

impl QuitCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    fn browser_choice(&self, reply: tauri_plugin_dialog::MessageDialogResult) -> Option<bool> {
        // A native close and a dialog reply may arrive together.
        if !self.browser_notice.swap(false, Ordering::SeqCst) { return None; }
        Some(matches!(reply, tauri_plugin_dialog::MessageDialogResult::Custom(label) if label == BROWSER_REOPEN))
    }

    fn start(&self) -> bool {
        if self.running.compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst).is_err() {
            return false;
        }
        // Serialize reset and acknowledgements. A reply can still arrive from
        // a timed-out renderer after a new quit has begun.
        let mut attempt = self.attempt.lock().unwrap_or_else(|error| error.into_inner());
        *attempt += 1;
        self.prepared.lock().unwrap_or_else(|error| error.into_inner()).clear();
        self.sealed.lock().unwrap_or_else(|error| error.into_inner()).clear();
        self.saved.store(false, Ordering::SeqCst);
        self.reported_drafts.lock().unwrap_or_else(|error| error.into_inner()).clear();
        self.reported_impact.lock().unwrap_or_else(|error| error.into_inner()).clear();
        self.preparation_timed_out.store(false, Ordering::SeqCst);
        true
    }

    fn attempt(&self) -> u32 {
        *self.attempt.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn acknowledge(&self, attempt: u32, record: impl FnOnce()) {
        let current = self.attempt.lock().unwrap_or_else(|error| error.into_inner());
        if *current == attempt && self.running.load(Ordering::SeqCst) {
            record();
        }
    }

    fn cancel(&self, reservations: &super::window::ChildWindowLabelReservations) {
        reservations.resume_after_quit_cancel();
        self.running.store(false, Ordering::SeqCst);
    }

    fn record_preparation(
        &self, label: &str, published: bool, sealed: bool, timed_out: bool, dirty_artifacts: bool,
    ) {
        // Publish the draft bit before marking the reply complete. A late
        // clean reply cannot revoke a dirty answer in the same attempt.
        if dirty_artifacts {
            self.reported_drafts.lock().unwrap_or_else(|error| error.into_inner())
                .insert(label.to_owned());
        }
        if timed_out {
            self.preparation_timed_out.store(true, Ordering::SeqCst);
        }
        if sealed {
            self.note_sealed(label, published);
        } else {
            self.note_prepared(label, published);
        }
    }

    fn record_impact(&self, label: &str, running_tabs: u32, unsent_drafts: bool) {
        self.reported_impact.lock().unwrap_or_else(|error| error.into_inner())
            .insert(label.to_owned(), (running_tabs, unsent_drafts));
    }

    /// What quitting would end or lose, in the words of the question. With Codex unstopped the
    /// same question says conversation view text survives, so the lost drafts are named apart.
    fn quit_notice(&self, participants: &HashSet<String>, codex_unstopped: bool) -> Option<String> {
        let reported = self.reported_impact.lock().unwrap_or_else(|error| error.into_inner());
        let (mut tabs, mut drafts) = (0u32, false);
        for (running, unsent) in participants.iter().filter_map(|label| reported.get(label)) {
            tabs += running;
            drafts |= unsent;
        }
        let mut lines = Vec::new();
        if tabs > 0 {
            lines.push(format!("稼働中のタブが {tabs} 個あります。"));
        }
        if drafts {
            lines.push(if codex_unstopped {
                "端末のタブの未送信の下書きは、終了すると消えます。".to_owned()
            } else {
                "未送信の下書きがあります。終了すると消えます。".to_owned()
            });
        }
        (!lines.is_empty()).then(|| lines.join("\n"))
    }

    /// The first question includes the notice. A trial can save its drafts but lose the layout.
    /// Only a boot without the trial has no draft result. An unconfirmed stop has its own
    /// question, which also reports the draft result.
    fn confirm_exit_once(
        &self, participants: &HashSet<String>, trial_drafts: Option<bool>, ready: bool, saved: bool,
        mut notice: Option<String>, failed_stop: bool,
        mut ask: impl FnMut(String, QuitAsk) -> bool,
    ) -> bool {
        if trial_drafts == Some(false) && !failed_stop
            && !ask(with_notice(notice.take(), TRIAL_UNSAVED), QuitAsk::Trial)
        {
            return false;
        }
        if !self.confirm_exit(participants, trial_drafts.is_some(), ready, saved, |message| {
            ask(with_notice(notice.take(), message), QuitAsk::Unsaved)
        }) {
            return false;
        }
        if failed_stop {
            return ask(with_notice(notice, &codex_quit_message(trial_drafts == Some(true))), QuitAsk::Codex);
        }
        notice.is_none_or(|notice| ask(with_notice(Some(notice), "終了しますか？"), QuitAsk::Running))
    }

    fn reported_dirty(&self, participants: &HashSet<String>) -> bool {
        let labels = self.reported_drafts.lock().unwrap_or_else(|error| error.into_inner());
        !labels.is_disjoint(participants)
    }

    fn confirm_exit(
        &self, participants: &HashSet<String>, trial: bool, ready: bool, saved: bool,
        mut ask: impl FnMut(&'static str) -> bool,
    ) -> bool {
        if self.reported_dirty(participants) && !ask("保存していない資料の変更があります。保存せずに終了しますか？") {
            return false;
        }
        allow_quit(trial, ready, saved, ask)
    }

    fn update_drafts(
        &self, participants: &HashSet<String>, prepared: bool, verifying: bool,
    ) -> Result<bool, String> {
        if !prepared || participants.is_empty() || !self.all_prepared(participants)
            || self.preparation_timed_out.load(Ordering::SeqCst)
        {
            return Err("update_drafts_unconfirmed".into());
        }
        let dirty = self.reported_dirty(participants);
        if verifying && dirty {
            return Err("update_drafts_changed".into());
        }
        Ok(dirty)
    }

    fn note_prepared(&self, label: &str, fragment_published: bool) {
        self.prepared
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .entry(label.to_string()).or_insert(fragment_published);
    }

    fn waiting_for(&self, label: &str, sealing: bool) -> bool {
        let responses = if sealing { &self.sealed } else { &self.prepared };
        !responses.lock().unwrap_or_else(|error| error.into_inner()).contains_key(label)
    }

    fn note_sealed(&self, label: &str, fragment_published: bool) {
        self.sealed.lock().unwrap_or_else(|error| error.into_inner())
            .entry(label.to_string()).or_insert(fragment_published);
    }

    fn all_sealed(&self, expected: &HashSet<String>) -> bool {
        let sealed = self.sealed.lock().unwrap_or_else(|error| error.into_inner());
        expected.iter().all(|label| sealed.get(label) == Some(&true))
    }

    fn all_prepared(&self, expected: &HashSet<String>) -> bool {
        let prepared = self
            .prepared
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        expected.iter().all(|label| prepared.contains_key(label))
    }

    fn all_fragments_published(&self, expected: &HashSet<String>) -> bool {
        let prepared = self
            .prepared
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        expected.iter().all(|label| prepared.get(label) == Some(&true))
    }

    fn note_saved(&self) {
        self.saved.store(true, Ordering::SeqCst);
    }

    fn has_saved(&self) -> bool {
        self.saved.load(Ordering::SeqCst)
    }
}

/// Answered by every window after its attempt to publish a fresh fragment.
#[tauri::command(async)]
pub async fn quit_prepared(
    window: tauri::Window, state: State<'_, QuitCoordinator>, fragment_published: bool,
    sealed: bool, attempt: u32, timed_out: bool, dirty_artifacts: bool,
    running_tabs: Option<u32>, unsent_drafts: Option<bool>,
) -> Result<(), String> {
    state.acknowledge(attempt, || {
        state.record_impact(window.label(), running_tabs.unwrap_or(0), unsent_drafts.unwrap_or(false));
        state.record_preparation(window.label(), fragment_published, sealed, timed_out, dirty_artifacts);
    });
    Ok(())
}

/// Answered by the window that owns `data.json` once the file is written.
#[tauri::command(async)]
pub async fn quit_saved(state: State<'_, QuitCoordinator>, attempt: u32) -> Result<(), String> {
    state.acknowledge(attempt, || {
        state.note_saved();
        crate::perf_timeline::mark("quit.saved.ack", None);
    });
    Ok(())
}

fn wait_until(deadline: Instant, mut done: impl FnMut() -> bool) -> bool {
    loop {
        if done() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(POLL);
    }
}

fn save_published_fragments(
    state: &QuitCoordinator,
    deadline: Instant,
    revision: impl Fn() -> u64,
    mut request_save: impl FnMut(),
) -> bool {
    let mut requested_revision = revision();
    request_save();
    wait_until(deadline, || {
        if !state.has_saved() {
            return false;
        }
        let current = revision();
        if current == requested_revision {
            return true;
        }
        if Instant::now() < deadline {
            // A window published while the leader was saving. Acknowledge
            // only after the leader has saved a snapshot of that revision.
            requested_revision = current;
            state.saved.store(false, Ordering::SeqCst);
            request_save();
        }
        false
    })
}

fn finish_quit(fragments_published: bool, save: impl FnOnce() -> bool, record: impl FnOnce()) -> bool {
    let saved = save();
    if fragments_published && saved {
        record();
    }
    saved
}

fn allow_quit(
    trial: bool, prepared: bool, saved: bool,
    confirm_unsaved: impl FnOnce(&'static str) -> bool,
) -> bool {
    if prepared && saved {
        return true;
    }
    confirm_unsaved(if prepared && trial {
        "配置を保存できませんでした。保存せずに終了しますか？"
    } else if prepared {
        "ワークスペースの保存を確認できませんでした。保存せずに終了しますか？"
    } else {
        "一部のウィンドウで、ワークスペースを保存できたか、資料に未保存の変更があるかを確認できませんでした。保存せずに終了しますか？"
    })
}

fn quit_participants(
    (mut labels, pending): (HashSet<String>, bool),
    idle_spare: Option<String>,
) -> (HashSet<String>, bool) {
    // Until taken, the spare owns no work and cannot publish a fragment.
    if let Some(spare) = idle_spare {
        labels.remove(&spare);
    }
    (labels, pending)
}

fn unsaved_quit_buttons() -> tauri_plugin_dialog::MessageDialogButtons {
    tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("戻る".into(), "このまま終了".into())
}

fn unsaved_quit_confirmed(reply: Option<tauri_plugin_dialog::MessageDialogResult>) -> bool {
    matches!(reply, Some(tauri_plugin_dialog::MessageDialogResult::Custom(label)) if label == "このまま終了")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum QuitAsk {
    Unsaved,
    Trial,
    Running,
    Codex,
}

const TRIAL_UNSAVED: &str = "会話の記録を保存できたか確認できませんでした。書きかけの文や最後の変更が失われることがあります。このまま終了しますか？";

fn trial_quit_buttons() -> tauri_plugin_dialog::MessageDialogButtons {
    unsaved_quit_buttons()
}

fn trial_quit_confirmed(reply: Option<tauri_plugin_dialog::MessageDialogResult>) -> bool {
    unsaved_quit_confirmed(reply)
}

pub(crate) fn confirm_trial_loss(app: &AppHandle) -> bool {
    confirm_unsaved_quit(app, TRIAL_UNSAVED.into(), QuitAsk::Trial)
}

fn running_quit_buttons() -> tauri_plugin_dialog::MessageDialogButtons {
    tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("戻る".into(), "終了する".into())
}

fn running_quit_confirmed(reply: Option<tauri_plugin_dialog::MessageDialogResult>) -> bool {
    matches!(reply, Some(tauri_plugin_dialog::MessageDialogResult::Custom(label)) if label == "終了する")
}

fn with_notice(notice: Option<String>, message: &str) -> String {
    match notice {
        Some(notice) => format!("{notice}\n{message}"),
        None => message.to_owned(),
    }
}

fn codex_quit_message(drafts_saved: bool) -> String {
    let rest = if drafts_saved {
        "会話の表示で始めた会話の、書きかけの文と保存済みのやり取りは残りますが、途中の返事は残らないことがあります。"
    } else {
        "会話の表示で始めた会話の、書きかけの文は、保存できたか確認できないため、失われることがあります。途中の返事も残らないことがあります。"
    };
    format!("Codex が止まったことを確認できませんでした。このまま終了すると、Codex が動き続けることがあります。{rest}")
}

fn codex_quit_buttons(has_main: bool) -> tauri_plugin_dialog::MessageDialogButtons {
    use tauri_plugin_dialog::MessageDialogButtons;
    let exit = "このまま終了する".into();
    if has_main {
        MessageDialogButtons::OkCancelCustom("戻る".into(), exit)
    } else {
        MessageDialogButtons::OkCustom(exit)
    }
}

fn codex_quit_confirmed(reply: Option<tauri_plugin_dialog::MessageDialogResult>) -> bool {
    matches!(reply, Some(tauri_plugin_dialog::MessageDialogResult::Custom(label)) if label == "このまま終了する")
}

fn confirm_unsaved_quit(app: &AppHandle, message: String, ask: QuitAsk) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    // Only the quit worker waits. A dropped dialog callback cancels the quit.
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let main = app.get_window("main");
    let dialog = app.dialog()
        .message(message)
        .title("mycmux を終了")
        .kind(MessageDialogKind::Warning)
        .buttons(match ask {
            QuitAsk::Unsaved => unsaved_quit_buttons(),
            QuitAsk::Trial => trial_quit_buttons(),
            QuitAsk::Running => running_quit_buttons(),
            QuitAsk::Codex => codex_quit_buttons(main.is_some()),
        });
    let dialog = if let Some(main) = main {
        super::window::show_main_window(app);
        // A minimized window comes back over a moment; asking before it did would only cancel the quit.
        for _ in 0..20 {
            if matches!(main.is_visible(), Ok(true)) && matches!(main.is_minimized(), Ok(false)) { break; }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        if !matches!(main.is_visible(), Ok(true)) || !matches!(main.is_minimized(), Ok(false)) {
            return false;
        }
        dialog.parent(&main)
    } else if ask == QuitAsk::Unsaved {
        // The original window may have closed before the remaining windows quit.
        let Some(child) = app.windows().into_values().find(|window|
            super::window::is_valid_child_window_label(window.label()) && window.is_visible().unwrap_or(false)
        ) else { return false; };
        let _ = child.unminimize();
        dialog.parent(&child)
    } else {
        // A detached window can be the last one left.
        dialog
    };
    dialog.show_with_result(move |reply| { let _ = send.send(reply); });
    let answer = receive.recv().ok();
    match ask {
        QuitAsk::Unsaved => unsaved_quit_confirmed(answer),
        QuitAsk::Trial => trial_quit_confirmed(answer),
        QuitAsk::Running => running_quit_confirmed(answer),
        QuitAsk::Codex => codex_quit_confirmed(answer),
    }
}

#[derive(Clone, serde::Serialize)]
struct QuitEvent {
    attempt: u32,
    phase: &'static str,
}

pub(crate) fn is_quitting(app: &AppHandle) -> bool {
    app.try_state::<QuitCoordinator>()
        .is_some_and(|state| state.running.load(Ordering::SeqCst))
}

fn prepare_windows(
    state: &QuitCoordinator,
    deadline: Instant,
    mut targets: impl FnMut() -> (HashSet<String>, bool),
    mut notify: impl FnMut(&str),
) -> (HashSet<String>, bool) {
    let mut labels = HashSet::new();
    let mut next_notify = Instant::now();
    let prepared = wait_until(deadline, || {
        let (live, pending) = targets();
        let previous = labels.len();
        labels.extend(live.iter().cloned());
        if !pending && state.all_prepared(&labels) {
            return true;
        }
        let now = Instant::now();
        if now >= next_notify || labels.len() != previous {
            for label in live.iter().filter(|label| state.waiting_for(label, false)) {
                notify(label);
            }
            next_notify = now + PREPARE_RETRY;
        }
        false
    });
    (labels, prepared)
}

fn seal_fragments(app: &AppHandle, state: &QuitCoordinator, labels: &HashSet<String>, deadline: Instant) -> bool {
    let attempt = state.attempt();
    let mut next_notify = Instant::now();
    wait_until(deadline, || {
        if labels.iter().all(|label| !state.waiting_for(label, true)) {
            return true;
        }
        let now = Instant::now();
        if now >= next_notify {
            for label in labels.iter().filter(|label| state.waiting_for(label, true)) {
                let _ = app.emit_to(label.as_str(), QUIT_PREPARE_EVENT, QuitEvent { attempt, phase: "seal" });
            }
            next_notify = now + PREPARE_RETRY;
        }
        false
    })
}

fn cancel_windows(app: &AppHandle, attempt: u32) {
    // Release even windows that did not answer and the excluded spare.
    for label in super::window::all_window_labels(app) {
        let _ = app.emit_to(label.as_str(), QUIT_PREPARE_EVENT, QuitEvent { attempt, phase: "cancel" });
    }
    let state = app.state::<crate::AppState>();
    app.state::<QuitCoordinator>().cancel(&state.window_registry.child_window_labels);
}

#[cfg(any(windows, test))]
fn finish_update_writes(
    state: &QuitCoordinator, labels: &HashSet<String>,
    save_layout: impl FnOnce() -> bool,
    flush_scrollback: impl FnOnce() -> bool,
    save_position: impl FnOnce() -> bool,
    ask: impl FnOnce(String) -> bool,
) -> Result<bool, String> {
    if state.reported_dirty(labels) { return Err("update_drafts_changed".into()); }
    // The draft check did not publish. Only seal replies attest to fresh fragments.
    let published = !labels.is_empty() && state.all_sealed(labels)
        && !state.preparation_timed_out.load(Ordering::SeqCst);
    let mut missing = Vec::new();
    if !save_layout() || !published { missing.push("配置"); }
    if !flush_scrollback() { missing.push("端末の画面の記録"); }
    if !save_position() { missing.push("ウィンドウの位置"); }
    if missing.is_empty() { return Ok(true); }
    let message = format!("{}の保存を確認できませんでした。保存せずに更新して終了しますか？", missing.join("・"));
    if !ask(message) { return Err("update_save_cancelled".into()); }
    Ok(false)
}

#[cfg(windows)]
fn save_update_window_state(app: &AppHandle) -> bool {
    use tauri_plugin_window_state::{AppHandleExt, StateFlags};
    // The plugin holds its cache lock while querying the window. Move events
    // take the same lock, so run this on the window thread.
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let handle = app.clone();
    app.run_on_main_thread(move || {
        let result = handle.save_window_state(StateFlags::all() & !StateFlags::VISIBLE);
        let _ = send.send(result.is_ok());
    }).is_ok() && receive.recv_timeout(SAVE_TIMEOUT).unwrap_or(false)
}

#[cfg(windows)]
fn stage_windows_update(
    app: &AppHandle, state: &QuitCoordinator, labels: HashSet<String>,
) -> Result<crate::db::storage::UpdateExit, String> {
    use crate::db::storage::{PersistentDataTarget, UpdateExit};
    let app_state = app.state::<crate::AppState>();
    let (labels, _) = quit_participants((labels, false), crate::tearout::idle_spare_label(app));
    let attempt = state.attempt();
    let deadline = Instant::now() + SAVE_TIMEOUT;
    seal_fragments(app, state, &labels, Instant::now() + PREPARE_TIMEOUT);
    let saved = finish_update_writes(state, &labels, || {
        let saved = save_published_fragments(state, deadline,
            || app_state.window_registry.revision(),
            || { let _ = app.emit(QUIT_SAVE_EVENT, attempt); },
        );
        fill_in_unsaved_workspaces(app, Instant::now() + crate::shutdown::SHUTDOWN_BUDGET);
        saved
    }, || app_state.scrollback_dir.get()
        .is_some_and(|dir| app_state.session_manager.flush_all_scrollbacks(dir).is_ok()),
        || save_update_window_state(app),
        |message| confirm_unsaved_quit(app, message, QuitAsk::Unsaved),
    )?;
    let path = app.persistent_data_path()?;
    UpdateExit::stage(&path, Instant::now(), saved)
}

/// Owns the short interval between verifying the drafts and handing control
/// to the installer or process plugin. A failed check also releases the input.
pub(crate) struct UpdatePreparation {
    app: AppHandle,
    pub(super) attempt: u32,
    pub(super) dirty: bool,
    #[cfg(windows)]
    exit: Option<crate::db::storage::UpdateExit>,
}

impl Drop for UpdatePreparation {
    fn drop(&mut self) {
        #[cfg(windows)]
        drop(self.exit.take());
        cancel_windows(&self.app, self.attempt);
    }
}

fn finish_restart(
    state: &QuitCoordinator, labels: &HashSet<String>, answered: bool, update: bool,
    save_layout: impl FnOnce() -> bool, ask: impl FnMut(&'static str) -> bool,
) -> Result<(), String> {
    if update && state.reported_dirty(labels) {
        return Err("update_drafts_changed".into());
    }
    // The draft check holds input, but only the seal publishes the current layout.
    let ready = answered && !state.preparation_timed_out.load(Ordering::SeqCst);
    let saved = save_layout() && !labels.is_empty() && state.all_sealed(labels);
    if !state.confirm_exit(labels, false, ready, saved, ask) {
        return Err("update_save_cancelled".into());
    }
    Ok(())
}

fn save_restart_layout(
    app: &AppHandle, state: &QuitCoordinator, labels: &HashSet<String>, ready: bool, update: bool,
) -> Result<(), String> {
    let app_state = app.state::<crate::AppState>();
    let attempt = state.attempt();
    let deadline = Instant::now() + SAVE_TIMEOUT;
    let answered = ready && seal_fragments(app, state, labels, Instant::now() + PREPARE_TIMEOUT);
    finish_restart(state, labels, answered, update,
        || save_published_fragments(state, deadline,
            || app_state.window_registry.revision(),
            || { let _ = app.emit(QUIT_SAVE_EVENT, attempt); },
        ),
        |message| confirm_unsaved_quit(app, message.into(), QuitAsk::Unsaved),
    )
}

pub(super) async fn prepare_restart(
    app: &AppHandle, approved_attempt: Option<u32>,
) -> Result<UpdatePreparation, String> {
    prepare_update_inner(app, approved_attempt, true).await
}

pub(crate) async fn prepare_update(
    app: &AppHandle, approved_attempt: Option<u32>,
) -> Result<UpdatePreparation, String> {
    prepare_update_inner(app, approved_attempt, false).await
}

async fn prepare_update_inner(
    app: &AppHandle, approved_attempt: Option<u32>, restart: bool,
) -> Result<UpdatePreparation, String> {
    let app = app.clone();
    crate::util::task::run_blocking("prepare update", move || {
        let state = app.state::<QuitCoordinator>();
        let app_state = app.state::<crate::AppState>();
        if !state.start() {
            return Err("update_drafts_unconfirmed".into());
        }
        let attempt = state.attempt();
        let mut guard = UpdatePreparation {
            app: app.clone(), attempt, dirty: false,
            #[cfg(windows)]
            exit: None,
        };
        let reservations = &app_state.window_registry.child_window_labels;
        reservations.stop_for_quit();
        let phase = if restart || approved_attempt.is_some() { "apply-update" } else { "check-update" };
        let event = serde_json::json!({ "attempt": attempt, "phase": phase, "approvedAttempt": approved_attempt });
        let (labels, ready) = prepare_windows(
            &state, Instant::now() + PREPARE_TIMEOUT,
            || {
                let targets = reservations.quit_targets(|| super::window::all_window_labels(&app));
                // A spare can be taken during a download, but owns no layout at restart.
                if restart { quit_participants(targets, crate::tearout::idle_spare_label(&app)) }
                else { targets }
            },
            |label| { let _ = app.emit_to(label, QUIT_PREPARE_EVENT, &event); },
        );
        if !restart || approved_attempt.is_some() {
            guard.dirty = state.update_drafts(&labels, ready, approved_attempt.is_some())?;
        }
        if restart {
            save_restart_layout(&app, &state, &labels, ready, approved_attempt.is_some())?;
        }
        #[cfg(windows)]
        if !restart && approved_attempt.is_some() {
            guard.exit = Some(stage_windows_update(&app, &state, labels)?);
        }
        Ok(guard)
    }).await
}

const BROWSER_REOPEN: &str = "開き直す";

pub(crate) fn offer_browser_restart(app: &AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    app.state::<QuitCoordinator>().browser_notice.store(true, Ordering::SeqCst);
    let handle = app.clone();
    app.dialog().message(message).title("mycmux").kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(BROWSER_REOPEN.into(), "終了する".into()))
        .show_with_result(move |reply| { finish_browser_exit(&handle, reply); });
}

// A dead WebView2 cannot answer a close event or publish a fresh layout.
pub(super) fn close_after_browser_exit(app: &AppHandle) -> bool {
    finish_browser_exit(app, tauri_plugin_dialog::MessageDialogResult::Cancel)
}

fn finish_browser_exit(app: &AppHandle, reply: tauri_plugin_dialog::MessageDialogResult) -> bool {
    let Some(reopen) = app.try_state::<QuitCoordinator>().and_then(|state| state.browser_choice(reply))
        else { return false; };
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if reopen {
            #[cfg(windows)]
            if let Err(error) = schedule_browser_restart() {
                use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

                crate::diag_warn!("quit", "could not schedule restart: {:?}", error.kind());
                app.state::<QuitCoordinator>().browser_notice.store(true, Ordering::SeqCst);
                let handle = app.clone();
                app.dialog().message("mycmux を開き直せませんでした。終了後にもう一度起動してください。")
                    .title("mycmux").kind(MessageDialogKind::Warning)
                    .buttons(MessageDialogButtons::OkCustom("終了する".into()))
                    .show_with_result(move |_| { close_after_browser_exit(&handle); });
                return;
            }
        }
        // A previous stop can still be waiting on a lost connection. Leave
        // unconfirmed records for the next boot rather than blocking exit.
        let (send, stopped) = std::sync::mpsc::sync_channel(1);
        let worker = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = send.send(crate::agent_wire::reserve_native_quit(&worker));
        });
        let lease = stopped.recv_timeout(crate::shutdown::SHUTDOWN_BUDGET);
        if !matches!(&lease, Ok(Ok(_))) {
            crate::diag_warn!("quit", "agent shutdown unconfirmed after browser exit");
        }
        #[cfg(not(windows))]
        if reopen {
            app.request_restart();
            return;
        }
        app.exit(0);
    });
    true
}

// Tauri launches the replacement before dropping our single-instance mutex.
// Pin the old process handle while it is alive and arm the helper only after
// its acknowledgement. A timeout closes stdin without authorizing a launch.
#[cfg(any(windows, test))]
const BROWSER_RESTART_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
$old = Get-Process -Id $env:MYCMUX_REOPEN_PID
$null = $old.Handle
$launch = @{FilePath = $env:MYCMUX_REOPEN_EXE}
if ($env:MYCMUX_REOPEN_PROFILE) { $launch.ArgumentList = '--profile', $env:MYCMUX_REOPEN_PROFILE }
$env:MYCMUX_REOPEN_PID = $env:MYCMUX_REOPEN_EXE = $env:MYCMUX_REOPEN_PROFILE = $null
[Console]::WriteLine('1')
if ([Console]::ReadLine() -ne '1') { exit 1 }
try {
    $old.WaitForExit()
    Start-Process @launch
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show('mycmux を開き直せませんでした。もう一度起動してください。', 'mycmux')
}
"#;

#[cfg(windows)]
fn schedule_browser_restart() -> std::io::Result<()> {
    use std::io::{Error, ErrorKind, Read, Write};
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    let root = std::env::var_os("SystemRoot").map(std::path::PathBuf::from)
        .filter(|path| path.is_absolute()).ok_or(ErrorKind::NotFound)?;
    let mut child = Command::new(root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", BROWSER_RESTART_SCRIPT])
        .env("MYCMUX_REOPEN_PID", std::process::id().to_string())
        .env("MYCMUX_REOPEN_EXE", std::env::current_exe()?)
        .env("MYCMUX_REOPEN_PROFILE", crate::test_profile::name().unwrap_or_default())
        .creation_flags(crate::util::process::CREATE_NO_WINDOW)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn()?;
    let mut output = child.stdout.take().ok_or(ErrorKind::BrokenPipe)?;
    let (send, ready) = std::sync::mpsc::sync_channel(1);
    std::thread::Builder::new().spawn(move || {
        let mut byte = [0];
        let _ = send.send(output.read_exact(&mut byte).is_ok() && byte == [b'1']);
    })?;
    if !ready.recv_timeout(Duration::from_secs(10)).map_err(|_| Error::from(ErrorKind::TimedOut))? {
        return Err(ErrorKind::BrokenPipe.into());
    }
    child.stdin.take().ok_or(ErrorKind::BrokenPipe)?.write_all(b"1\n")
}

/// Start a bounded quit attempt. The worker either exits or releases every window.
pub fn begin_quit(app: &AppHandle) {
    begin_quit_with(app, None, None);
}

/// A failed window close has already tried to stop this exact generation. Repeating
/// the stop would delay the confirmation and could target a replacement connection.
pub(crate) fn begin_codex_quit(app: &AppHandle, generation: uuid::Uuid) {
    begin_quit_with(app, Some(generation), None);
}

fn last_quit_window(label: &str, (windows, pending): (HashSet<String>, bool)) -> bool {
    !pending && windows.len() == 1 && windows.contains(label)
}

/// Decide before the ordinary close would need a working ledger or a layout save.
#[tauri::command(async)]
pub(crate) async fn quit_last_trial_window(
    _trusted: crate::ipc_caller::TrustedAppCaller, window: tauri::Window, state: State<'_, crate::AppState>,
    document: crate::agent_wire::ipc::Document, publication_id: Option<String>,
) -> Result<bool, String> {
    let registry = &state.window_registry;
    if cfg!(target_os = "macos") || registry.agent_wire().is_none() { return Ok(false); }
    if !registry.owns_wire_document(window.label(), publication_id.as_deref(), document.proof) {
        return Err("trial_document_changed".into());
    }
    if registry.pending_adoption_len(window.label()) != 0 {
        return Err("trial_window_adoption_pending".into());
    }
    Ok(begin_quit_with(window.app_handle(), None, Some(window.label())))
}

fn begin_quit_with(app: &AppHandle, failed: Option<uuid::Uuid>, last: Option<&str>) -> bool {
    let Some(state) = app.try_state::<QuitCoordinator>() else { return false; };
    let Some(app_state) = app.try_state::<crate::AppState>() else { return false; };
    if !state.start() {
        return true; // A quit is already under way, including a stop in progress.
    }
    let reservations = &app_state.window_registry.child_window_labels;
    reservations.stop_for_quit();
    if let Some(label) = last {
        let targets = quit_participants(reservations.quit_targets(|| super::window::all_window_labels(app)),
            crate::tearout::idle_spare_label(app));
        if !last_quit_window(label, targets) {
            state.cancel(reservations);
            return false;
        }
    }
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<QuitCoordinator>();
        let app_state = app.state::<crate::AppState>();
        let attempt = state.attempt();
        let reservations = &app_state.window_registry.child_window_labels;
        let cancel = || cancel_windows(&app, attempt);
        let reserve_for_confirmation = || {
            app_state.window_registry.agent_wire().ok_or_else(|| "trial_lifecycle_changed".to_owned())
                .and_then(|wire| wire.reserve_failed_codex_quit(failed)).map(Some)
        };
        let (reservation, failed_stop) = if failed.is_some() {
            (reserve_for_confirmation(), true)
        } else {
            match crate::agent_wire::reserve_native_quit(&app) {
                Err(error) if error == crate::agent_wire::CODEX_STOP_FAILED => (reserve_for_confirmation(), true),
                result => (result, false),
            }
        };
        let trial_lease = match reservation {
            Ok(lease) => lease,
            Err(error) => {
                cancel();
                crate::agent_wire::report_blocked(&app, &error);
                return;
            }
        };
        let trial_drafts = trial_lease.as_ref().map(|lease| lease.flush_quit_drafts(&app));
        let participants = || quit_participants(
            reservations.quit_targets(|| super::window::all_window_labels(&app)),
            crate::tearout::idle_spare_label(&app),
        );
        let (labels, prepared) = prepare_windows(&state, Instant::now() + PREPARE_TIMEOUT,
            participants,
            |label| { let _ = app.emit_to(label, QUIT_PREPARE_EVENT, QuitEvent { attempt, phase: "prepare" }); },
        );
        let finish = |ready: bool, saved: bool| {
            // Ask after preparation and sealing, with input still blocked.
            // The window close behind a failed Codex stop has already asked about the tabs.
            let notice = if failed.is_none() { state.quit_notice(&labels, failed_stop || trial_drafts == Some(false)) } else { None };
            if state.confirm_exit_once(&labels, trial_drafts, ready, saved, notice, failed_stop,
                |message, ask| confirm_unsaved_quit(&app, message, ask))
            {
                if saved && !labels.is_empty() {
                    crate::db::storage::record_coordinated_quit(&app);
                }
                app.exit(0);
            } else {
                // The lifecycle hold must be gone when the windows regain input.
                if let Some(lease) = trial_lease {
                    lease.release_quit_drafts(&app);
                }
                cancel();
            }
        };
        if labels.is_empty() {
            finish(prepared, true);
            return;
        }
        let save_deadline = Instant::now() + SAVE_TIMEOUT;
        let answered = prepared && seal_fragments(&app, &state, &labels, Instant::now() + PREPARE_TIMEOUT);
        let ready = answered && !state.preparation_timed_out.load(Ordering::SeqCst);
        let published = ready && state.all_fragments_published(&labels) && state.all_sealed(&labels);
        // Only record a coordinated exit once the save and quit decision are final.
        let mut coordinated = false;
        let saved = finish_quit(
            published,
            || save_published_fragments(&state, save_deadline,
                || app_state.window_registry.revision(),
                || { let _ = app.emit(QUIT_SAVE_EVENT, attempt); },
            ),
            || coordinated = true,
        );
        crate::diag::log(&format!(
            "[quit] windows={} prepared={prepared} published={published} saved={saved}",
            labels.len()
        ));
        finish(ready, coordinated);
    });
    true
}

/// Last-chance save for the exits that never reach a window: the Dock's Quit,
/// a logout, or a coordinated quit whose windows ran out of time.
///
/// Additive on purpose. It fills in workspaces the file is missing but some
/// window still holds, and leaves everything else alone: a save that is
/// seconds old is a far better outcome than replacing it with a snapshot
/// assembled from fragments that may themselves be a moment behind.
pub fn fill_in_unsaved_workspaces(app: &AppHandle, deadline: Instant) {
    let Some(state) = app.try_state::<crate::AppState>() else {
        return;
    };
    let mut seen: HashSet<String> = HashSet::new();
    let mut held: Vec<crate::db::storage::WorkspaceConfig> = Vec::new();
    for fragment in state.window_registry.fragments() {
        for workspace in fragment.workspaces {
            let Some(id) = crate::window_registry::workspace_config_id(&workspace) else {
                continue;
            };
            if !seen.insert(id) {
                continue;
            }
            match serde_json::from_value(workspace) {
                Ok(config) => held.push(config),
                Err(error) => {
                    crate::diag_warn!("quit", "could not read a published workspace: {error}")
                }
            }
        }
    }
    if held.is_empty() {
        return;
    }
    let result = crate::db::storage::update_for_shutdown(app, deadline, move |disk| {
        let known: HashSet<String> = disk
            .workspaces
            .iter()
            .map(|workspace| workspace.id.clone())
            .collect();
        let missing: Vec<_> = held
            .into_iter()
            .filter(|workspace| !known.contains(&workspace.id))
            .collect();
        if missing.is_empty() {
            return false;
        }
        crate::diag::log(&format!(
            "[quit] wrote {} workspace(s) the last save had not reached",
            missing.len()
        ));
        disk.workspaces.extend(missing);
        true
    });
    if let Err(error) = result {
        crate::diag_warn!("quit", "last-chance save failed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_exit_reopens_once_after_the_old_process_or_closes_without_a_renderer() {
        use tauri_plugin_dialog::MessageDialogResult::{Cancel, Custom};

        for (reply, reopen) in [(Custom("開き直す".into()), true), (Custom("終了する".into()), false), (Cancel, false)] {
            let state = QuitCoordinator::new();
            assert_eq!(state.browser_choice(Cancel), None, "ordinary closes stay with the window");
            state.browser_notice.store(true, Ordering::SeqCst);
            assert_eq!(state.browser_choice(reply), Some(reopen));
            assert_eq!(state.browser_choice(Custom("開き直す".into())), None);
            assert_eq!(state.browser_choice(Cancel), None);
        }
        let event = include_str!("window.rs").split_once("pub fn handle_app_run_event(").unwrap().1;
        let close = event.split_once("WindowEvent::CloseRequested").unwrap().1.split_once("return;").unwrap().0;
        assert!(close.contains("close_after_browser_exit(app)"));
        let finish = include_str!("quit.rs").split_once("fn finish_browser_exit(").unwrap().1;
        let finish = finish.split_once("\n}").unwrap().0;
        assert!(!finish.contains("prepare_windows(") && !finish.contains("save_published_fragments("));
        assert!(finish.find("schedule_browser_restart()").unwrap() < finish.find("app.exit(0)").unwrap());
        assert!(finish.contains("stopped.recv_timeout(crate::shutdown::SHUTDOWN_BUDGET)"));
        let (prepare, launch) = BROWSER_RESTART_SCRIPT.split_once("$old.WaitForExit()").unwrap();
        assert!(prepare.find("$old.Handle").unwrap() < prepare.find("[Console]::WriteLine").unwrap());
        assert!(prepare.contains("[Console]::ReadLine() -ne '1'"));
        assert!(prepare.contains("'--profile', $env:MYCMUX_REOPEN_PROFILE"));
        assert!(!prepare.contains("Start-Process") && launch.contains("Start-Process @launch"));
    }

    #[test]
    fn recovery5_quit_reserves_once_before_waiting_for_codex_off_the_window_thread() {
        let begin = include_str!("quit.rs").split_once("pub fn begin_quit(").unwrap().1;
        let begin = begin.split_once("pub fn fill_in_unsaved_workspaces").unwrap().0;
        let start = begin.find("state.start()").unwrap();
        let dispatch = begin.find("std::thread::spawn").unwrap();
        let wait = begin.find("agent_wire::reserve_native_quit").unwrap();
        assert!(start < dispatch && dispatch < wait, "a second quit must not start a second stop");
        let state = QuitCoordinator::new();
        assert!(state.start());
        let attempt = state.attempt();
        assert!(!state.start());
        assert_eq!(state.attempt(), attempt);
        state.cancel(&super::super::window::ChildWindowLabelReservations::default());
        assert!(state.start(), "Return releases the next attempt");
    }

    #[test]
    fn recovery5_quit_checks_the_drafts_before_the_failed_stop_and_defaults_to_return() {
        let source = include_str!("quit.rs").split_once("\nmod tests {").unwrap().0;
        assert_eq!(codex_quit_message(true), "Codex が止まったことを確認できませんでした。このまま終了すると、Codex が動き続けることがあります。会話の表示で始めた会話の、書きかけの文と保存済みのやり取りは残りますが、途中の返事は残らないことがあります。");
        assert_eq!(codex_quit_message(false), "Codex が止まったことを確認できませんでした。このまま終了すると、Codex が動き続けることがあります。会話の表示で始めた会話の、書きかけの文は、保存できたか確認できないため、失われることがあります。途中の返事も残らないことがあります。");
        let (prepare, finish) = source.split_once("let finish = |ready: bool, saved: bool|").unwrap();
        assert!(prepare.contains("lease.flush_quit_drafts(&app)"));
        assert!(finish.contains("state.confirm_exit_once(&labels, trial_drafts, ready, saved, notice, failed_stop,"));
        assert!(finish.find("state.confirm_exit_once(").unwrap() < finish.find("app.exit(").unwrap());
    }

    #[test]
    fn review7_codex_quit_without_main_has_no_return_target() {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult};
        let MessageDialogButtons::OkCustom(exit) = codex_quit_buttons(false) else {
            panic!("no window to return to");
        };
        assert_eq!(exit, "このまま終了する");
        assert!(codex_quit_confirmed(Some(MessageDialogResult::Custom(exit))));
        assert!(!codex_quit_confirmed(None));
        assert!(!codex_quit_confirmed(Some(MessageDialogResult::Cancel)));
    }

    #[test]
    fn recovery5_quit_only_the_explicit_choice_can_leave_codex_running() {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult};
        let MessageDialogButtons::OkCancelCustom(first, second) = codex_quit_buttons(true) else { panic!() };
        assert_eq!(first, "戻る");
        assert_eq!(second, "このまま終了する");
        for reply in [
            None, Some(MessageDialogResult::Custom(first)), Some(MessageDialogResult::Custom("保存せずに終了".into())),
            Some(MessageDialogResult::Cancel), Some(MessageDialogResult::Ok), Some(MessageDialogResult::Yes),
        ] {
            assert!(!codex_quit_confirmed(reply));
        }
        assert!(codex_quit_confirmed(Some(MessageDialogResult::Custom(second))));
        // The two messages must not promise the drafts and also say that they may be lost.
        assert!(!codex_quit_message(true).contains("失われる"));
        assert!(!codex_quit_message(false).contains("は残ります"));
    }

    #[test]
    fn l3_83_quit_does_not_rely_on_one_broadcast_before_listeners_are_ready() {
        let begin = include_str!("quit.rs").split_once("pub fn begin_quit(").unwrap().1;
        let begin = begin.split_once("pub fn fill_in_unsaved_workspaces").unwrap().0;
        assert!(!begin.contains("app.emit(QUIT_PREPARE_EVENT"),
            "windows that initialize after this one broadcast cannot acknowledge");
    }

    #[test]
    fn l3_fix2_17_native_quit_preparation_cannot_finish_from_a_single_window_snapshot() {
        let begin = include_str!("quit.rs").split_once("pub fn begin_quit(").unwrap().1;
        let begin = begin.split_once("pub fn fill_in_unsaved_workspaces").unwrap().0;
        assert!(!begin.contains("let labels: HashSet<String> = app.windows().keys().cloned().collect();"),
            "a window registering just after this snapshot will never receive a preparation request");
    }

    #[test]
    fn l3_fix3_02_reissues_the_last_save_for_a_fragment_that_arrives_during_it() {
        let state = QuitCoordinator::new();
        let revision = std::cell::Cell::new(1);
        let mut attempts = 0;
        let saved = save_published_fragments(&state, Instant::now() + Duration::from_secs(1),
            || revision.get(),
            || {
                attempts += 1;
                if attempts == 1 {
                    revision.set(2);
                }
                state.note_saved();
            },
        );
        assert!(saved);
        assert_eq!(attempts, 2);
    }

    #[test]
    fn close_r2_unsaved_idle_spare_does_not_prompt_on_a_saved_quit() {
        use super::super::window::ChildWindowLabelReservations;
        use crate::window_registry::{WindowFragment, WindowRegistry};
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        let registry = WindowRegistry::new();
        let spare = "mycmux-w1";
        let publisher = registry.register_fragment_publisher(spare);
        registry.set_close_intent(spare, true);
        let accepted = registry.publish_live_fragment(
            WindowFragment { window_label: spare.into(), ..Default::default() }, Some(&publisher),
        );
        assert!(!accepted);
        state.note_prepared(spare, accepted);
        state.note_sealed(spare, accepted);
        state.note_prepared("main", true);
        state.note_sealed("main", true);
        let targets = || reservations.quit_targets(|| vec!["main".into(), spare.into()]);
        let (labels, ready) = prepare_windows(&state, Instant::now(),
            || quit_participants(targets(), Some(spare.into())), |_| panic!("already answered"));
        let published = state.all_fragments_published(&labels) && state.all_sealed(&labels);
        let saved = finish_quit(published, || true, || {});
        assert!(allow_quit(false, ready, published && saved, |_| panic!("idle spare prompted")));
        assert_eq!(labels, HashSet::from(["main".to_owned()]));
        // Once taken, the same label has real work and must answer.
        let (taken, _) = quit_participants(targets(), None);
        assert!(taken.contains(spare));
        assert!(!state.all_fragments_published(&taken));
    }

    #[test]
    fn close_r2_unsaved_quit_defaults_to_return() {
        let tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom(first, second) =
            unsaved_quit_buttons() else { panic!("expected custom buttons"); };
        assert_eq!(first, "戻る");
        assert_eq!(second, "このまま終了");

        let confirm = include_str!("quit.rs").split_once("fn confirm_unsaved_quit(").unwrap().1;
        let confirm = confirm.split_once("\n}").unwrap().0;
        assert!(confirm.contains(".parent(&main)"), "the quit sheet must belong to main");

        use tauri_plugin_dialog::MessageDialogResult;
        assert!(unsaved_quit_confirmed(Some(MessageDialogResult::Custom(second))));
        for reply in [
            None,
            Some(MessageDialogResult::Custom(first)),
            Some(MessageDialogResult::Custom("unknown".into())),
            Some(MessageDialogResult::Cancel),
            Some(MessageDialogResult::Ok),
            Some(MessageDialogResult::Yes),
            Some(MessageDialogResult::No),
        ] {
            assert!(!unsaved_quit_confirmed(reply));
        }
    }

    #[test]
    fn update_drafts_include_peers_and_reject_new_edits_after_the_download() {
        use super::super::window::ChildWindowLabelReservations;
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        assert!(state.start());
        let scan = state.attempt();
        state.record_preparation("main", false, false, false, false);
        assert_eq!(state.update_drafts(&labels, false, false).unwrap_err(), "update_drafts_unconfirmed");
        state.record_preparation("mycmux-w1", false, false, false, true);
        assert_eq!(state.update_drafts(&labels, true, false), Ok(true));
        state.cancel(&reservations);

        // The second round checks the approved identities, even for a
        // window which was clean at the time of the initial question.
        assert!(state.start());
        state.acknowledge(scan, || panic!("a late reply cannot approve the install"));
        state.record_preparation("mycmux-w1", false, false, false, false);
        state.record_preparation("main", false, false, false, true);
        state.record_preparation("main", false, false, false, false);
        assert_eq!(state.update_drafts(&labels, true, true).unwrap_err(), "update_drafts_changed");
        state.cancel(&reservations);

        assert!(state.start());
        for label in &labels {
            state.record_preparation(label, false, false, false, false);
        }
        assert_eq!(state.update_drafts(&labels, true, true), Ok(false));
        // A timeout stays a refusal even if the last reply just arrived.
        assert_eq!(state.update_drafts(&labels, false, true).unwrap_err(), "update_drafts_unconfirmed");
    }

    #[test]
    fn update_drafts_wait_for_a_new_window_and_refuse_missing_replies() {
        let state = QuitCoordinator::new();
        assert!(state.start());
        let mut polls = 0;
        let (participants, ready) = prepare_windows(
            &state, Instant::now() + Duration::from_secs(1),
            || {
                polls += 1;
                let mut labels = HashSet::from(["main".to_owned()]);
                if polls > 1 {
                    labels.insert("mycmux-w2".to_owned());
                }
                (labels, polls == 1)
            },
            |label| state.record_preparation(label, false, false, false, label != "main"),
        );
        assert!(ready && participants.len() == 2);
        assert_eq!(state.update_drafts(&participants, ready, true).unwrap_err(), "update_drafts_changed");
        let (labels, ready) = prepare_windows(&state, Instant::now(),
            || (HashSet::from(["unresponsive".to_owned()]), false), |_| {});
        assert!(!ready);
        assert_eq!(state.update_drafts(&labels, ready, true).unwrap_err(), "update_drafts_unconfirmed");
        assert!(state.update_drafts(&HashSet::new(), true, true).is_err());
    }

    #[test]
    fn editor_r2_quit_uses_this_attempts_replies_even_when_dirty_has_not_been_announced() {
        use super::super::window::ChildWindowLabelReservations;
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        assert!(state.start());
        reservations.stop_for_quit();
        let attempt = state.attempt();
        assert!(!state.reported_dirty(&labels));
        let (participants, ready) = prepare_windows(
            &state, Instant::now() + Duration::from_secs(1), || (labels.clone(), false),
            |label| state.acknowledge(attempt, || {
                state.record_preparation(label, true, false, false, label == "mycmux-w1");
            }),
        );
        assert!(ready && state.all_fragments_published(&participants));
        // Even a later clean answer must not erase the report from the child.
        state.acknowledge(attempt, || {
            state.record_preparation("mycmux-w1", true, true, false, false);
        });
        let mut prompts = Vec::new();
        assert!(!state.confirm_exit(&participants, false, ready, true, |message| {
            assert!(!state.start(), "second quit must not open another dialog");
            prompts.push(message);
            false
        }));
        assert_eq!(prompts, ["保存していない資料の変更があります。保存せずに終了しますか？"]);
        state.cancel(&reservations);
        assert!(reservations.resolve(Vec::new, None).is_ok());

        assert!(state.start());
        state.acknowledge(attempt, || panic!("stale draft report accepted"));
        for label in &labels {
            state.record_preparation(label, true, false, false, false);
        }
        assert!(state.confirm_exit(&labels, false, true, true, |_| panic!("already saved")));
        state.record_preparation("mycmux-w1", true, true, false, true);
        assert!(!state.confirm_exit(&labels, false, true, true, |_| false));
    }

    #[test]
    fn unanswered_window_needs_explicit_consent_for_unknown_artifacts_even_in_trial_mode() {
        let state = QuitCoordinator::new();
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        assert!(state.start());
        state.record_preparation("main", true, false, false, false);
        let ready = state.all_prepared(&labels);
        assert!(!ready);
        // A reply arriving just after timeout cannot turn that attempt into
        // an unattended exit, even if the leader has saved the layout.
        state.record_preparation("mycmux-w1", true, false, false, false);
        for trial in [false, true] {
            for consent in [false, true] {
                let mut prompts = 0;
                assert_eq!(state.confirm_exit(&labels, trial, ready, true, |message| {
                    prompts += 1;
                    assert!(message.contains("資料に未保存の変更"));
                    consent
                }), consent);
                assert_eq!(prompts, 1);
            }
        }
    }

    #[test]
    fn editor_r3_quit_asks_separately_for_drafts_and_unconfirmed_layouts() {
        let labels = HashSet::from(["main".to_string(), "child".to_string()]);
        let draft = "保存していない資料の変更があります。保存せずに終了しますか？";
        let failed = "ワークスペースの保存を確認できませんでした。保存せずに終了しますか？";
        let unresponsive = "一部のウィンドウで、ワークスペースを保存できたか、資料に未保存の変更があるかを確認できませんでした。保存せずに終了しますか？";
        for (dirty, ready, saved, expected) in [
            (true, true, true, vec![draft]),
            (true, true, false, vec![draft, failed]),
            (true, false, false, vec![draft, unresponsive]),
            (false, true, true, vec![]),
        ] {
            let state = QuitCoordinator::new();
            assert!(state.start());
            state.record_preparation("retired", true, false, false, true);
            state.record_preparation("main", true, false, false, false);
            state.record_preparation("child", true, false, false, dirty);
            assert_eq!(state.reported_dirty(&labels), dirty);
            for accepted in [false, true] {
                let mut prompts = Vec::new();
                let mut ask = |message: &'static str| {
                    prompts.push(message);
                    accepted
                };
                let exit = state.confirm_exit(&labels, false, ready, saved, &mut ask);
                if dirty && !accepted {
                    assert_eq!(prompts, [draft]);
                    assert!(!exit);
                } else {
                    assert_eq!(prompts, expected);
                    assert!(exit);
                }
            }
        }
        assert!(!include_str!("menu.rs").contains(".dialog()"), "no earlier menu dialog");
    }

    #[test]
    fn editor_r3_return_at_second_question_cancels_quit_and_keeps_drafts() {
        use super::super::window::ChildWindowLabelReservations;
        use tauri_plugin_dialog::MessageDialogResult;
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        let labels = HashSet::from(["main".to_owned()]);
        assert!(state.start());
        reservations.stop_for_quit();
        state.record_preparation("main", true, false, false, true);
        let mut prompts = 0;
        let mut ask = |_: &'static str| {
            prompts += 1;
            let reply = if prompts == 1 { "このまま終了" } else { "戻る" };
            unsaved_quit_confirmed(Some(MessageDialogResult::Custom(reply.into())))
        };
        let exit = state.confirm_exit(&labels, false, true, false, &mut ask);
        if !exit {
            state.cancel(&reservations);
        }
        assert_eq!(prompts, 2);
        assert!(!exit);
        assert!(state.reported_dirty(&labels));
        assert!(reservations.resolve(Vec::new, None).is_ok());
        assert!(state.start(), "return must allow the next quit attempt");
    }

    #[test]
    fn quit_asks_once_and_names_running_tabs_and_unsent_drafts() {
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        let state = QuitCoordinator::new();
        assert!(state.start());
        state.record_impact("main", 2, false);
        state.record_impact("mycmux-w1", 1, true);
        state.record_impact("retired", 5, false);
        for label in &labels {
            state.record_preparation(label, true, false, false, false);
        }
        let notice = state.quit_notice(&labels, false).unwrap();
        assert_eq!(notice, "稼働中のタブが 3 個あります。\n未送信の下書きがあります。終了すると消えます。");
        for consent in [false, true] {
            let mut prompts = Vec::new();
            let exit = state.confirm_exit_once(&labels, None, true, true, Some(notice.clone()), false, |message, ask| {
                prompts.push((message, ask));
                consent
            });
            assert_eq!(exit, consent);
            assert_eq!(prompts, [(format!("{notice}\n終了しますか？"), QuitAsk::Running)]);
        }
        // An unsaved document already asks, so the same question carries the notice.
        state.record_preparation("main", true, false, false, true);
        let mut prompts = Vec::new();
        assert!(state.confirm_exit_once(&labels, None, true, true, Some(notice.clone()), false, |message, ask| {
            prompts.push((message, ask));
            true
        }));
        assert_eq!(prompts, [(
            format!("{notice}\n保存していない資料の変更があります。保存せずに終了しますか？"), QuitAsk::Unsaved,
        )]);
        state.cancel(&super::super::window::ChildWindowLabelReservations::default());
        assert!(state.start());
        assert_eq!(state.quit_notice(&labels, false), None, "an earlier attempt's tabs are not counted");
        state.record_impact("main", 0, false);
        assert_eq!(state.quit_notice(&labels, false), None);
        assert!(state.confirm_exit_once(&labels, None, true, true, None, false, |_, _| panic!("nothing to ask")));
    }

    #[test]
    fn an_unstopped_codex_and_running_tabs_make_one_question() {
        let labels = HashSet::from(["main".to_owned()]);
        let state = QuitCoordinator::new();
        assert!(state.start());
        state.record_impact("main", 2, true);
        state.record_preparation("main", true, false, false, false);
        let notice = state.quit_notice(&labels, true).unwrap();
        assert_eq!(notice, "稼働中のタブが 2 個あります。\n端末のタブの未送信の下書きは、終了すると消えます。");
        for drafts_saved in [true, false] {
            for consent in [false, true] {
                let mut prompts = Vec::new();
                let exit = state.confirm_exit_once(&labels, Some(drafts_saved), true, true, Some(notice.clone()), true,
                    |message, ask| {
                        prompts.push((message, ask));
                        consent
                    });
                assert_eq!(exit, consent);
                assert_eq!(prompts, [(format!("{notice}\n{}", codex_quit_message(drafts_saved)), QuitAsk::Codex)]);
            }
        }
        // An unsaved document is asked first and uses the notice up.
        state.record_preparation("main", true, false, false, true);
        let mut prompts = Vec::new();
        assert!(state.confirm_exit_once(&labels, Some(true), true, true, Some(notice.clone()), true, |message, ask| {
            prompts.push((message, ask));
            true
        }));
        assert_eq!(prompts, [
            (format!("{notice}\n保存していない資料の変更があります。保存せずに終了しますか？"), QuitAsk::Unsaved),
            (codex_quit_message(true), QuitAsk::Codex),
        ]);
    }

    #[test]
    fn running_tab_question_needs_the_explicit_choice() {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult};
        let MessageDialogButtons::OkCancelCustom(first, second) = running_quit_buttons() else { panic!() };
        assert_eq!((first.as_str(), second.as_str()), ("戻る", "終了する"));
        assert!(running_quit_confirmed(Some(MessageDialogResult::Custom(second))));
        for reply in [None, Some(MessageDialogResult::Custom(first)), Some(MessageDialogResult::Cancel)] {
            assert!(!running_quit_confirmed(reply));
        }
    }

    #[test]
    fn update_seals_both_windows_and_finishes_all_writes_before_installation() {
        let state = QuitCoordinator::new();
        assert!(state.start());
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        for label in &labels {
            state.record_preparation(label, false, false, false, false);
            state.record_impact(label, 3, true);
            state.record_preparation(label, true, true, false, false);
        }
        let steps = std::cell::RefCell::new(Vec::new());
        let revision = std::cell::Cell::new(1);
        let saved = finish_update_writes(&state, &labels,
            || save_published_fragments(&state, Instant::now() + SAVE_TIMEOUT, || revision.get(), || {
                steps.borrow_mut().push("layout");
                revision.set(2);
                state.note_saved();
            }),
            || { steps.borrow_mut().push("scrollback"); true },
            || { steps.borrow_mut().push("position"); true },
            |_| panic!("an update with saved work needs no extra question"),
        ).unwrap();
        assert!(saved);
        assert_eq!(steps.into_inner(), ["layout", "layout", "scrollback", "position"]);
    }

    #[test]
    fn update_returns_on_each_unconfirmed_write_unless_the_user_accepts_the_loss() {
        for (publish, layout, history, frame, missing) in [
            (false, true, true, true, "配置"), (true, false, true, true, "配置"),
            (true, true, false, true, "端末の画面"), (true, true, true, false, "ウィンドウの位置"),
        ] {
            for accept in [false, true] {
                let state = QuitCoordinator::new();
                assert!(state.start());
                state.record_preparation("main", publish, true, false, false);
                let mut writes = Vec::new();
                let mut asked = 0;
                let result = finish_update_writes(&state, &HashSet::from(["main".into()]),
                    || layout, || { writes.push("history"); history }, || frame,
                    |message| { asked += 1; assert!(message.contains(missing)); accept });
                assert_eq!(writes, ["history"]);
                assert_eq!(asked, 1);
                assert_eq!(result, if accept { Ok(false) } else { Err("update_save_cancelled".into()) });
            }
        }
    }

    #[test]
    fn update_rejects_a_new_edit_at_the_seal_even_after_the_draft_check() {
        let state = QuitCoordinator::new();
        assert!(state.start());
        let labels = HashSet::from(["main".to_owned()]);
        state.record_preparation("main", false, false, false, false);
        assert_eq!(state.update_drafts(&labels, true, true), Ok(false));
        state.record_preparation("main", true, true, false, true);
        assert_eq!(finish_update_writes(&state, &labels, || panic!(), || panic!(), || panic!(), |_| panic!()),
            Err("update_drafts_changed".into()));
    }

    #[test]
    fn recovery_and_update_restarts_require_a_final_save_or_explicit_consent() {
        let labels = HashSet::from(["main".to_owned(), "mycmux-w1".to_owned()]);
        for update in [false, true] {
            for (published, saved, consent) in [
                (true, true, false), (true, false, false), (true, false, true), (false, true, false),
            ] {
                let state = QuitCoordinator::new();
                assert!(state.start());
                for label in &labels {
                    // The draft check happens before either window publishes its latest layout.
                    state.record_preparation(label, false, false, false, false);
                    state.record_preparation(label, label == "main" || published, true, false, false);
                }
                let mut writes = 0;
                let mut questions = 0;
                let result = finish_restart(&state, &labels, true, update, || {
                    writes += 1;
                    saved
                }, |_| {
                    questions += 1;
                    consent
                });
                assert_eq!(writes, 1);
                assert_eq!(questions, if published && saved { 0 } else { 1 });
                assert_eq!(result, if published && saved || consent {
                    Ok(())
                } else {
                    Err("update_save_cancelled".into())
                });
            }
        }
    }

    #[test]
    fn the_update_restart_never_asks_the_quit_question() {
        let update = include_str!("quit.rs").split_once("pub(crate) async fn prepare_update(").unwrap().1;
        let update = update.split_once("/// Start a bounded quit attempt.").unwrap().0;
        assert!(!update.contains("confirm_") && !update.contains("quit_notice"));
    }

    #[test]
    fn cor_003_quit_requires_publication_and_a_save_or_explicit_consent() {
        for saved in [true, false] {
            for consent in [false, true] {
                let mut prompted = false;
                let exit = allow_quit(false, false, saved, |message| {
                    assert_eq!(message, "一部のウィンドウで、ワークスペースを保存できたか、資料に未保存の変更があるかを確認できませんでした。保存せずに終了しますか？");
                    prompted = true;
                    consent
                });
                assert!(prompted, "an incomplete preparation must explain the missing save");
                assert_eq!(exit, consent);
            }
        }
        assert!(allow_quit(false, true, true, |_| panic!("already saved")));
        assert!(!allow_quit(false, true, false, |message| {
            assert_eq!(message, "ワークスペースの保存を確認できませんでした。保存せずに終了しますか？");
            false
        }));
        assert!(allow_quit(false, true, false, |_| true));
        for consent in [true, false] {
            assert_eq!(allow_quit(true, true, false, |message| {
                assert!(message.contains("配置を保存できませんでした"));
                consent
            }), consent);
        }
    }

    #[test]
    fn a_saved_trial_draft_does_not_hide_a_failed_layout_save() {
        let state = QuitCoordinator::new();
        for consent in [false, true] {
            let mut count = 0;
            let exit = state.confirm_exit_once(&HashSet::new(), Some(true), true, false, None, false,
                |message, ask| {
                    count += 1;
                    assert_eq!(ask, QuitAsk::Unsaved);
                    assert!(message.contains("配置を保存できませんでした"));
                    consent
                });
            assert_eq!((count, exit), (1, consent));
        }
    }

    #[test]
    fn only_the_last_trial_window_can_hand_its_close_to_quit() {
        let main = "main".to_owned();
        let peer = "mycmux-w1".to_owned();
        for (pending, spare, last) in [(false, None, false), (true, Some(peer.clone()), false),
            (false, Some(peer.clone()), true)]
        {
            let targets = quit_participants((HashSet::from([main.clone(), peer.clone()]), pending), spare);
            assert_eq!(last_quit_window(&main, targets), last);
        }
        assert!(!last_quit_window(&peer, (HashSet::from([main]), false)));
    }

    #[test]
    fn trial_drafts_need_explicit_consent_even_when_the_layout_was_saved() {
        use tauri_plugin_dialog::{MessageDialogButtons, MessageDialogResult};
        let MessageDialogButtons::OkCancelCustom(back, leave) = trial_quit_buttons() else { panic!() };
        assert_eq!((&*back, &*leave), ("戻る", "このまま終了"));
        assert!(!trial_quit_confirmed(None));
        assert!(!trial_quit_confirmed(Some(MessageDialogResult::Custom(back))));
        assert!(trial_quit_confirmed(Some(MessageDialogResult::Custom(leave))));
        let state = QuitCoordinator::new();
        for consent in [true, false] {
            let mut count = 0;
            let exit = state.confirm_exit_once(&HashSet::new(), Some(false), true, true, Some("notice".into()), false,
                |message, ask| {
                    count += 1;
                    assert_eq!(ask, QuitAsk::Trial);
                    assert!(message.contains("書きかけ") && message.contains("notice"));
                    consent
                });
            assert_eq!((count, exit), (1, consent));
        }
    }

    #[test]
    fn cor_003_cancel_resumes_reservations_and_ignores_stale_quit_replies() {
        use super::super::window::ChildWindowLabelReservations;
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        assert!(state.start());
        reservations.stop_for_quit();
        let first = state.attempt();
        state.acknowledge(first, || {
            state.note_prepared("main", true);
            state.note_sealed("main", true);
            state.note_saved();
        });
        assert!(state.has_saved());
        state.cancel(&reservations);
        assert!(reservations.resolve(Vec::new, None).is_ok());
        assert!(state.start());
        let second = state.attempt();
        assert_ne!(first, second);
        state.acknowledge(first, || panic!("a delayed ack cannot approve the next quit"));
        assert!(state.waiting_for("main", false));
        assert!(state.waiting_for("main", true));
        assert!(!state.has_saved());
        state.acknowledge(second, || state.note_saved());
        assert!(state.has_saved());
    }

    #[test]
    fn only_the_first_quit_request_runs() {
        let coordinator = QuitCoordinator::new();
        assert!(coordinator.start());
        assert!(!coordinator.start());
    }

    #[test]
    fn l3_fix2_17_reserved_window_is_prepared_after_registration_and_listener_retry() {
        use super::super::window::{ChildWindowLabelReservations, ResolvedChildWindow};

        let reservations = ChildWindowLabelReservations::default();
        let ResolvedChildWindow::New(reservation) = reservations.resolve(Vec::new, None).unwrap() else {
            panic!("a new child window is required");
        };
        let label = reservation.label().to_owned();
        let mut pending = Some(reservation);
        reservations.stop_for_quit();
        assert!(reservations.resolve(Vec::new, None).is_err());
        let coordinator = QuitCoordinator::new();
        coordinator.note_prepared("main", true);
        let mut polls = 0;
        let mut notices = 0;
        let (labels, all_prepared) = prepare_windows(
            &coordinator,
            Instant::now() + Duration::from_millis(1000),
            || {
                polls += 1;
                let mut live = vec!["main".to_owned()];
                if polls > 1 {
                    live.push(label.clone());
                    pending.take();
                }
                reservations.quit_targets(|| live)
            },
            |target| {
                assert_eq!(target, label);
                notices += 1;
                if notices == 2 {
                    coordinator.note_prepared(target, true);
                    coordinator.note_prepared(target, false);
                }
            },
        );
        assert!(all_prepared && coordinator.all_fragments_published(&labels));
        assert_eq!(labels, HashSet::from(["main".into(), label]));
        assert_eq!(notices, 2);
    }

    #[test]
    fn every_open_window_has_to_answer() {
        let coordinator = QuitCoordinator::new();
        let expected = HashSet::from(["main".to_string(), "mycmux-w1".to_string()]);
        assert!(!coordinator.all_prepared(&expected));
        coordinator.note_prepared("main", true);
        assert!(!coordinator.all_prepared(&expected));
        coordinator.note_prepared("mycmux-w1", true);
        assert!(coordinator.all_prepared(&expected));
        let mut recorded = false;
        assert!(!finish_quit(coordinator.all_fragments_published(&expected), || false, || recorded = true));
        assert!(!recorded);
        assert!(finish_quit(coordinator.all_fragments_published(&expected), || true, || recorded = true));
        assert!(recorded);
    }

    #[test]
    fn a_child_that_did_not_publish_prevents_a_coordinated_quit_marker() {
        let coordinator = QuitCoordinator::new();
        let expected = HashSet::from(["main".to_string(), "mycmux-w1".to_string()]);
        coordinator.note_prepared("main", true);
        coordinator.note_prepared("mycmux-w1", false);
        assert!(coordinator.all_prepared(&expected));

        let mut saved_count = 0;
        let mut recorded = false;
        let fragment_published = coordinator.all_fragments_published(&expected);
        let saved = finish_quit(fragment_published, || {
            saved_count += 1;
            true
        }, || recorded = true);

        assert!(!recorded, "a reply without a fresh fragment cannot mark coordinated-quit");
        assert_eq!(saved_count, 1, "the leader must still save the layout it has");
        assert!(saved);
    }

    #[test]
    fn a_prepare_timeout_still_asks_the_leader_to_save() {
        let coordinator = QuitCoordinator::new();
        let expected = HashSet::from(["main".to_string(), "mycmux-w1".to_string()]);
        coordinator.note_prepared("main", true);
        let prepared = wait_until(Instant::now(), || coordinator.all_prepared(&expected));
        assert!(!prepared);
        coordinator.note_prepared("mycmux-w1", true); // A reply just after the deadline.

        let mut saved_count = 0;
        let mut recorded = false;
        let published = prepared && coordinator.all_fragments_published(&expected);
        let saved = finish_quit(published, || {
            saved_count += 1;
            true
        }, || recorded = true);

        assert!(!recorded);
        assert_eq!(saved_count, 1, "the leader must save after a preparation timeout");
        assert!(saved);
    }

    #[test]
    fn waiting_gives_up_at_the_deadline() {
        let started = Instant::now();
        assert!(!wait_until(started + Duration::from_millis(60), || false));
        assert!(started.elapsed() >= Duration::from_millis(60));
        assert!(wait_until(Instant::now() + Duration::from_secs(5), || true));
    }
}

#[cfg(test)]
#[test]
fn int_fix4_window_index_distinguishes_quit_start_before_notifications() {
    let state = QuitCoordinator::new();
    use super::window_registry::window_tab_index_result;
    let registry = crate::window_registry::WindowRegistry::new();
    assert!(registry.set_account_management_ready("main", None, 0, 1, Some("ready".into())));
    let response = || window_tab_index_result(
        registry.tab_index("mycmux-w1"), state.running.load(Ordering::SeqCst), true,
    );
    let active = serde_json::to_value(response()).unwrap();
    assert_eq!(active["quitting"], false);
    assert_eq!(active["windows"][0]["account_management_ready"], true);
    assert!(state.start());
    assert!(state.waiting_for("mycmux-w1", false));
    let quitting = serde_json::to_value(response()).unwrap();
    assert_eq!(quitting["quitting"], true);
    assert_eq!(quitting["windows"][0]["account_management_ready"], false);
    assert!(quitting["windows"][0]["account_management_subscription"].is_null());
    let empty = serde_json::to_value(window_tab_index_result(vec![], true, false)).unwrap();
    assert_eq!(empty, serde_json::json!({"quitting": true, "windows": []}));
}
