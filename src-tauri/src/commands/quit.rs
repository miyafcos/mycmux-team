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
    running: AtomicBool,
    attempt: Mutex<u32>,
    prepared: Mutex<HashMap<String, bool>>,
    sealed: Mutex<HashMap<String, bool>>,
    saved: AtomicBool,
    preparation_timed_out: AtomicBool,
    // Persists across canceled attempts. No document content leaves the window.
    dirty_artifacts: Mutex<HashSet<String>>,
}

impl QuitCoordinator {
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(any(target_os = "macos", test))]
    pub(super) fn note_artifact_dirty(&self, label: String, dirty: bool) {
        let mut labels = self.dirty_artifacts.lock().unwrap_or_else(|error| error.into_inner());
        if dirty {
            labels.insert(label);
        } else {
            labels.remove(&label);
        }
    }

    fn has_artifact_drafts(&self, participants: &HashSet<String>) -> bool {
        let labels = self.dirty_artifacts.lock().unwrap_or_else(|error| error.into_inner());
        !labels.is_disjoint(participants)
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
    sealed: bool, attempt: u32, timed_out: bool,
) -> Result<(), String> {
    state.acknowledge(attempt, || {
        if timed_out {
            state.preparation_timed_out.store(true, Ordering::SeqCst);
        }
        if sealed {
            state.note_sealed(window.label(), fragment_published);
        } else {
            state.note_prepared(window.label(), fragment_published);
        }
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

fn confirm_artifact_quit(drafts: bool, confirm_unsaved: impl FnOnce(&'static str) -> bool) -> bool {
    !drafts || confirm_unsaved("保存していない資料の変更があります。保存せずに終了しますか？")
}

fn allow_quit(
    trial: bool, prepared: bool, saved: bool,
    confirm_unsaved: impl FnOnce(&'static str) -> bool,
) -> bool {
    if trial || (prepared && saved) {
        return true;
    }
    confirm_unsaved(if prepared {
        "ワークスペースの保存を確認できませんでした。保存せずに終了しますか？"
    } else {
        "応答しないウィンドウがあり、保存を確認できませんでした。保存せずに終了しますか？"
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
    tauri_plugin_dialog::MessageDialogButtons::OkCancelCustom("戻る".into(), "保存せずに終了".into())
}

fn unsaved_quit_confirmed(reply: Option<tauri_plugin_dialog::MessageDialogResult>) -> bool {
    matches!(reply, Some(tauri_plugin_dialog::MessageDialogResult::Custom(label)) if label == "保存せずに終了")
}

fn confirm_unsaved_quit(app: &AppHandle, message: &'static str) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let Some(main) = app.get_window("main") else { return false; };
    super::window::show_main_window(app);
    if !matches!(main.is_visible(), Ok(true)) || !matches!(main.is_minimized(), Ok(false)) {
        return false;
    }

    // Only the quit worker waits. A dropped dialog callback cancels the quit.
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    app.dialog()
        .message(message)
        .title("mycmux を終了")
        .kind(MessageDialogKind::Warning)
        .buttons(unsaved_quit_buttons())
        .parent(&main)
        .show_with_result(move |reply| { let _ = send.send(reply); });
    unsaved_quit_confirmed(receive.recv().ok())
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

/// Start a bounded quit attempt. The worker either exits or releases every window.
pub fn begin_quit(app: &AppHandle) {
    let trial_lease = match crate::agent_wire::reserve_native_quit(app) {
        Ok(lease) => lease,
        Err(error) => {
            crate::agent_wire::report_blocked(app, &error);
            return;
        }
    };
    let Some(state) = app.try_state::<QuitCoordinator>() else {
        if trial_lease.is_some() { app.exit(0); }
        return;
    };
    let Some(app_state) = app.try_state::<crate::AppState>() else { return; };
    if !state.start() {
        return; // A quit is already under way.
    }
    app_state.window_registry.child_window_labels.stop_for_quit();
    let app = app.clone();
    std::thread::spawn(move || {
        let trial = trial_lease.is_some();
        let _trial_lease = trial_lease;
        let state = app.state::<QuitCoordinator>();
        let app_state = app.state::<crate::AppState>();
        let attempt = state.attempt();
        let reservations = &app_state.window_registry.child_window_labels;
        let cancel = || {
            // Also release windows that did not answer and the excluded spare.
            for label in super::window::all_window_labels(&app) {
                let _ = app.emit_to(label.as_str(), QUIT_PREPARE_EVENT, QuitEvent { attempt, phase: "cancel" });
            }
            state.cancel(reservations);
        };
        let participants = || quit_participants(
            reservations.quit_targets(|| super::window::all_window_labels(&app)),
            crate::tearout::idle_spare_label(&app),
        );
        let drafts = state.has_artifact_drafts(&participants().0);
        if !confirm_artifact_quit(drafts, |message| confirm_unsaved_quit(&app, message)) {
            cancel();
            return;
        }
        let (labels, prepared) = prepare_windows(&state, Instant::now() + PREPARE_TIMEOUT,
            participants,
            |label| { let _ = app.emit_to(label, QUIT_PREPARE_EVENT, QuitEvent { attempt, phase: "prepare" }); },
        );
        let finish = |ready: bool, saved: bool| {
            if allow_quit(trial, ready, saved, |message| confirm_unsaved_quit(&app, message)) {
                if saved && !labels.is_empty() {
                    crate::db::storage::record_coordinated_quit(&app);
                }
                app.exit(0);
            } else {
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
        assert_eq!(second, "保存せずに終了");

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
    fn editor_r2_draft_question_precedes_prepare_and_cancel_allows_retry() {
        use super::super::window::ChildWindowLabelReservations;
        let state = QuitCoordinator::new();
        let reservations = ChildWindowLabelReservations::default();
        let labels = HashSet::from(["main".to_owned()]);
        assert!(state.start());
        reservations.stop_for_quit();
        assert!(confirm_artifact_quit(state.has_artifact_drafts(&labels), |_| panic!("clean window")));
        state.note_artifact_dirty("main".into(), true);
        let mut prompts = Vec::new();
        let accepted = confirm_artifact_quit(state.has_artifact_drafts(&labels), |message| {
            assert!(!state.start(), "second quit must not open another dialog");
            prompts.push(message);
            false
        });
        assert!(!accepted);
        state.cancel(&reservations);
        assert!(state.start());
        assert!(reservations.resolve(Vec::new, None).is_ok());
        assert_eq!(prompts, ["保存していない資料の変更があります。保存せずに終了しますか？"]);
        let worker = include_str!("quit.rs").split_once("pub fn begin_quit(").unwrap().1;
        let before_prepare = worker.split_once("prepare_windows(").unwrap().0;
        assert!(before_prepare.contains("has_artifact_drafts"));
        assert!(before_prepare.contains("confirm_unsaved_quit"));
        assert!(before_prepare.contains("cancel();"));
    }

    #[test]
    fn editor_r3_quit_asks_separately_for_drafts_and_unconfirmed_layouts() {
        let state = QuitCoordinator::new();
        let labels = HashSet::from(["main".to_string(), "child".to_string()]);
        state.note_artifact_dirty("retired".into(), true);
        assert!(!state.has_artifact_drafts(&labels));
        let draft = "保存していない資料の変更があります。保存せずに終了しますか？";
        let failed = "ワークスペースの保存を確認できませんでした。保存せずに終了しますか？";
        let unresponsive = "応答しないウィンドウがあり、保存を確認できませんでした。保存せずに終了しますか？";
        for (dirty, ready, saved, expected) in [
            (true, true, true, vec![draft]),
            (true, true, false, vec![draft, failed]),
            (true, false, false, vec![draft, unresponsive]),
            (false, true, true, vec![]),
        ] {
            state.note_artifact_dirty("child".into(), dirty);
            let drafts = state.has_artifact_drafts(&labels);
            assert_eq!(drafts, dirty);
            for accepted in [false, true] {
                let mut prompts = Vec::new();
                let mut ask = |message: &'static str| {
                    prompts.push(message);
                    accepted
                };
                let exit = confirm_artifact_quit(drafts, &mut ask)
                    && allow_quit(false, ready, saved, &mut ask);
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
        state.note_artifact_dirty("main".into(), true);
        assert!(state.start());
        reservations.stop_for_quit();
        let drafts = state.has_artifact_drafts(&labels);
        let mut prompts = 0;
        let mut ask = |_: &'static str| {
            prompts += 1;
            let reply = if prompts == 1 { "保存せずに終了" } else { "戻る" };
            unsaved_quit_confirmed(Some(MessageDialogResult::Custom(reply.into())))
        };
        let exit = confirm_artifact_quit(drafts, &mut ask)
            && allow_quit(false, true, false, &mut ask);
        if !exit {
            state.cancel(&reservations);
        }
        assert_eq!(prompts, 2);
        assert!(!exit);
        assert!(state.has_artifact_drafts(&labels));
        assert!(reservations.resolve(Vec::new, None).is_ok());
        assert!(state.start(), "return must allow the next quit attempt");
    }

    #[test]
    fn cor_003_quit_requires_publication_and_a_save_or_explicit_consent() {
        for saved in [true, false] {
            for consent in [false, true] {
                let mut prompted = false;
                let exit = allow_quit(false, false, saved, |message| {
                    assert_eq!(message, "応答しないウィンドウがあり、保存を確認できませんでした。保存せずに終了しますか？");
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
        assert!(allow_quit(true, false, false, |_| panic!("trial lease owns this exit")));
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
