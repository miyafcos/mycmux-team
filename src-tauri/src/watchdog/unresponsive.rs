//! Shell failures outlive the preparation timeout. Keep the old Web tab and
//! terminal policies separate: neither proves that a shell stopped responding.

use std::collections::{HashMap, VecDeque};
use std::sync::mpsc::{self, Receiver, TryRecvError};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind, MessageDialogResult};

use super::{ManualReloadCooldown, Preparation, ReloadBudget, RendererFailure, MAX_RELOADS};
use crate::window_registry::{ReloadLoss, ReloadStatus, WindowRegistry};

#[cfg(any(windows, test))]
mod renderer;

const EXITED: i32 = 1;
const HUNG: i32 = 2;
// A responsive shell can also fail to finish reloading. This is not an OS hang signal.
const LIVE_RELOAD: i32 = -102;
const QUIET_MS: u64 = 60_000;
const SIGNAL_MS: u64 = 30_000;
const RELOAD_GRACE_MS: u64 = 4_000;
const READY_MS: u64 = 60_000;
pub(super) const WARN_MS: u64 = 120_000;
const REOPEN: &str = "画面を表示できなくなりました。最後に保存した配置で mycmux を開き直します。";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Block { Closing, Moving, NoLayout }

impl Block {
    fn check(page: &ReloadStatus, closing: bool, moving: bool) -> Option<Self> {
        if closing { Some(Self::Closing) }
        else if moving || page.moving { Some(Self::Moving) }
        else if !page.has_layout { Some(Self::NoLayout) }
        else { None }
    }

    fn message(self) -> &'static str {
        if self == Self::Closing {
            "閉じる途中で画面が止まっています。待つか、「この画面を読み直す」を押してください"
        } else {
            "画面が止まっています。待つか、「この画面を読み直す」を押してください"
        }
    }
}

fn reload_block(app: &AppHandle, registry: &WindowRegistry, label: &str, page: &ReloadStatus) -> Option<Block> {
    Block::check(page, crate::commands::quit::is_quitting(app) || registry.is_closing(label),
        app.try_state::<crate::tearout::TearoutState>().is_some_and(|s| s.blocks_renderer_reload(label)))
}

fn is_shell_failure(kind: i32) -> bool {
    matches!(kind, EXITED | HUNG)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Renderer { Original, Exited, Rebuilt }

#[derive(Clone)]
struct Incident {
    label: String,
    document: (String, u64),
    kind: i32,
    reported: u64,
    turn: Option<u64>,
    approved: Option<Vec<ReloadLoss>>,
    reloading: Option<u64>,
    renderer: Renderer,
    // A replacement can run JavaScript without ever becoming usable.
    restore_failed: bool,
}

#[derive(Debug, PartialEq, Eq)]
enum Action { Wait, Done, Probe, Ask, Reload, Inspect, Rebuild, Failed }

#[derive(PartialEq, Eq)]
enum Reply { None, Pending, Answered, Silent }

impl Incident {
    fn new(label: String, kind: i32, reported: u64, document: (String, u64)) -> Self {
        Self { label, document, kind, reported, turn: None, approved: None, reloading: None,
            renderer: Renderer::Original, restore_failed: false }
    }

    fn same(&self, other: &Self) -> bool {
        self.label == other.label && self.document == other.document
            && self.reported == other.reported && self.kind == other.kind
            && self.restore_failed == other.restore_failed
    }

    fn needs_probe(&self) -> bool {
        matches!(self.kind, HUNG | LIVE_RELOAD) && !self.restore_failed
    }

    fn still_hung(&self, now: u64, last: Option<u64>, page: &ReloadStatus) -> bool {
        let Some(started) = self.reloading else { return false };
        let since = if self.restore_failed { started } else { self.reported };
        self.kind == HUNG && self.renderer == Renderer::Original
            && (RELOAD_GRACE_MS..READY_MS).contains(&now.saturating_sub(started))
            && self.document == page.document && !(self.restore_failed && page.ready)
            && !last.is_some_and(|at| at > since)
            && page.losses.iter().all(|loss| self.approved.as_ref().is_some_and(|shown| shown.contains(loss)))
    }

    fn decide(&self, now: u64, heartbeat: Option<u64>, page: &ReloadStatus, blocked: bool,
        budget: &mut ReloadBudget, reply: Reply) -> Action {
        if page.document.0 != self.document.0 { return Action::Done; }
        if let Some(started) = self.reloading {
            if page.document != self.document && page.ready { return Action::Done; }
            if now.saturating_sub(started) >= READY_MS { return Action::Failed; }
            if !blocked && page.document == self.document {
                if self.renderer == Renderer::Exited { return Action::Rebuild; }
                if self.still_hung(now, heartbeat, page) && reply != Reply::Answered {
                    return Action::Inspect;
                }
            }
            return Action::Wait;
        }
        if page.document != self.document { return Action::Done; }
        if self.restore_failed {
            if page.ready || self.approved.is_none() { return Action::Done; }
        } else if reply == Reply::Answered
            || (self.needs_probe() && heartbeat.is_some_and(|at| at > self.reported))
        {
            return Action::Done;
        }
        if blocked || page.moving || !page.has_layout { return Action::Wait; }

        budget.expire_attempts(now);
        let manual = self.approved.is_some();
        let exhausted = budget.attempts.len() >= MAX_RELOADS;
        if !manual && !exhausted && budget.too_soon(now) { return Action::Wait; }
        if self.needs_probe() {
            let quiet_since = heartbeat.unwrap_or(0).max(page.started_ms).max(self.turn.unwrap_or(0));
            if !manual && (now.saturating_sub(quiet_since) < QUIET_MS
                || now.saturating_sub(self.reported) < SIGNAL_MS)
            {
                return Action::Wait;
            }
            // A refusal to save is a reply too. Only a delivered, unanswered
            // challenge can establish that the page is still stuck.
            match reply {
                Reply::None => return Action::Probe,
                Reply::Pending => return Action::Wait,
                Reply::Answered => return Action::Done,
                Reply::Silent => {}
            }
        }
        if !manual && exhausted { return Action::Failed; }
        if matches!(self.kind, HUNG | LIVE_RELOAD) && !page.losses.is_empty() {
            match &self.approved {
                None => return Action::Ask,
                Some(shown) if !page.losses.iter().all(|loss| shown.contains(loss)) => return Action::Done,
                _ => {}
            }
        }
        Action::Reload
    }
}

const SEND_UNCONFIRMED: &str = "送った文が届いたか確認できませんでした。端末の入力欄を見てください。";

// A live page can explicitly discard drafts, leaving no composer copy to carry the warning.
pub(super) fn mark_pending_send(registry: &WindowRegistry, label: &str, document: &(String, u64)) -> bool {
    let Some(page) = registry.reload_status(label).filter(|page| &page.document == document) else {
        return false;
    };
    !page.losses.contains(&ReloadLoss::Sending)
        || registry.mark_reloading(label, &page, Some(SEND_UNCONFIRMED.to_owned()))
}

fn loss_names(losses: &[ReloadLoss]) -> String {
    use ReloadLoss::*;
    losses.iter().filter_map(|loss| match loss {
        Artifact => Some("編集中の資料の変更"),
        Image => Some("貼った画像"),
        Inbox => Some("受信欄の文"),
        Unsent => Some("送っていない文の一部"),
        Launcher => Some("起動メニューの書きかけ"),
        TooLong => Some("長すぎて控えのない書きかけ"),
        Trial => Some("会話の表示（試し）の保存していない文"),
        Terminal => Some("端末の行から入力欄へ移した文"),
        // The text may be saved even when delivery is unknown.
        Sending => None,
        Unknown => Some("保存を確認できない変更"),
    }).collect::<Vec<_>>().join("、")
}

pub(super) fn notice(kind: i32, losses: &[ReloadLoss]) -> Option<String> {
    let mut text = if kind == HUNG {
        "画面が応答しなくなったため、読み直しました".to_owned()
    } else {
        if losses.is_empty() { return None; }
        "画面が終了したため、読み直しました".to_owned()
    };
    let names = loss_names(losses);
    if !names.is_empty() {
        text.push_str(&format!("。{names}は戻せませんでした"));
    }
    if losses.contains(&ReloadLoss::Sending) {
        text.push_str(&format!("。{SEND_UNCONFIRMED}"));
    }
    Some(text)
}

fn question(failed: bool, losses: &[ReloadLoss]) -> String {
    let mut text = if failed {
        "画面を戻せませんでした。もう一度読み直すか、mycmux を開き直してください。".to_owned()
    } else {
        "画面が応答していません。作業を残すには「待つ」を押してください。".to_owned()
    };
    let names = loss_names(losses);
    if !names.is_empty() {
        text.push_str(&format!("\n読み直すと、{names}が失われます。"));
    }
    if losses.contains(&ReloadLoss::Sending) {
        text.push_str(&format!("\n送信中の文\n{SEND_UNCONFIRMED}"));
    }
    text
}

fn buttons(failed: bool) -> (&'static str, &'static str) {
    if failed { ("閉じる", "もう一度読み直す") } else { ("待つ", "読み直す") }
}

fn accepted(answer: MessageDialogResult, failed: bool) -> bool {
    matches!(answer, MessageDialogResult::Custom(button) if button == buttons(failed).1)
}

struct Dialog {
    target: Incident,
    failed: bool,
    losses: Vec<ReloadLoss>,
    answer: Receiver<bool>,
}

impl Dialog {
    fn show(app: &AppHandle, target: Incident, failed: bool, losses: Vec<ReloadLoss>) -> Self {
        let (safe, reload) = buttons(failed);
        let (tx, answer) = mpsc::sync_channel(1);
        // A parent would disable the recovered window until the user responds.
        app.dialog().message(question(failed, &losses))
            .title("mycmux")
            .kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancelCustom(safe.into(), reload.into()))
            .show_with_result(move |reply| { let _ = tx.try_send(accepted(reply, failed)); });
        Self { target, failed, losses, answer }
    }
}

fn heartbeat(label: &str) -> Option<u64> {
    super::renderers().lock().unwrap_or_else(|p| p.into_inner())
        .views.get(label).map(|watch| watch.last_seen_ms)
}

#[derive(Default)]
pub(super) struct Recovery {
    queue: VecDeque<Incident>,
    muted: HashMap<String, Incident>,
    probe: Option<Preparation>,
    #[cfg(windows)]
    renderer_check: Option<renderer::Check>,
    dialog: Option<Dialog>,
    warned: HashMap<String, ((String, u64), u64)>,
    warning: Option<Receiver<()>>,
    browser_dead: bool,
    browser_notified: bool,
}

#[cfg(target_os = "macos")]
type PlatformBudget = super::MacReloadBudget;
#[cfg(not(target_os = "macos"))]
type PlatformBudget = ReloadBudget;

fn window_budget<'a>(budgets: &'a mut HashMap<String, PlatformBudget>, label: &str) -> &'a mut ReloadBudget {
    let budget = budgets.entry(label.to_owned()).or_default();
    #[cfg(target_os = "macos")]
    let budget = &mut budget.budget;
    budget
}

impl Recovery {
    fn browser_exited(&mut self) {
        self.browser_dead = true;
        self.queue.clear();
        self.probe = None;
        #[cfg(windows)]
        { self.renderer_check = None; }
    }

    fn take_browser_notice(&mut self) -> bool {
        self.browser_dead && !std::mem::replace(&mut self.browser_notified, true)
    }

    fn push(&mut self, incident: Incident, last: Option<u64>) {
        if self.browser_dead { return; }
        if self.muted.get(&incident.label).is_some_and(|held| {
            held.document == incident.document && (held.kind == EXITED || incident.kind == HUNG)
                && !last.is_some_and(|at| at > held.reported)
        }) { return; }
        self.muted.remove(&incident.label);
        if let Some(i) = self.queue.iter().position(|old| old.label == incident.label) {
            let old = &self.queue[i];
            // Repeated ProcessFailed callbacks neither restart the clock nor
            // supersede the user's choice. An actual exit takes priority.
            if old.reloading.is_some() || (old.document == incident.document
                && (old.kind == EXITED || (incident.kind == HUNG && !last.is_some_and(|at| at > old.reported))))
            {
                return;
            }
            if i == 0 { self.probe = None; }
            self.queue[i] = incident;
        } else {
            self.queue.push_back(incident);
        }
    }

    fn finish(&mut self, now: u64, mute: bool) {
        self.probe = None;
        #[cfg(windows)]
        { self.renderer_check = None; }
        if let Some(done) = self.queue.pop_front() {
            if mute { self.muted.insert(done.label.clone(), done); }
        }
        if let Some(next) = self.queue.front_mut() { next.turn = Some(now); }
    }

    fn finish_failed(&mut self, page: &ReloadStatus, now: u64) -> Option<Incident> {
        let current = self.queue.front_mut()?;
        if current.reloading.is_some() && !page.ready {
            current.document = page.document.clone();
            current.kind = HUNG;
            current.restore_failed = true;
        }
        current.reloading = None;
        current.renderer = Renderer::Original;
        current.approved = None;
        let target = current.clone();
        self.finish(now, true);
        Some(target)
    }

    pub(super) fn cancel(&mut self, label: &str, now: u64) {
        self.muted.remove(label);
        if self.queue.front().is_some_and(|item| item.label == label) {
            self.finish(now, false);
        } else {
            self.queue.retain(|item| item.label != label);
        }
    }

    fn stalled(&self, label: &str, last: Option<u64>) -> Option<&Incident> {
        if self.browser_dead { return None; }
        let item = self.queue.iter().find(|item| item.label == label)
            .or_else(|| self.muted.get(label))?;
        if !is_shell_failure(item.kind) || (!item.restore_failed && last.is_some_and(|at| at > item.reported)) {
            return None;
        }
        Some(item)
    }

    pub(super) fn backup_document(&self, label: &str) -> Option<(String, u64)> {
        self.stalled(label, heartbeat(label)).filter(|item| item.kind == EXITED || item.restore_failed)
            .map(|item| item.document.clone())
    }

    pub(super) fn answered(&mut self, label: &str, document: &(String, u64), now: u64) {
        if self.stalled(label, None).is_some_and(|item| &item.document == document
            && item.reloading.is_none() && !item.restore_failed)
        {
            self.cancel(label, now);
        }
    }

    fn permit_silent(&self, label: &str, page: &ReloadStatus, last: Option<u64>, blocked: bool,
        discard: bool) -> Result<i32, &'static str> {
        use super::reload_preparation::{NO_DRAFT, NO_LAYOUT, NO_RECEIPT};
        let item = self.stalled(label, last).ok_or(NO_RECEIPT)?;
        if page.document != item.document || (item.restore_failed && page.ready) {
            return Err(NO_RECEIPT);
        }
        if self.queue.front().is_some_and(|first| {
            first.reloading.is_some() || (!item.restore_failed && first.label == label
                && self.probe.as_ref().and_then(Preparation::response) == Some(true))
        }) {
            return Err(NO_RECEIPT);
        }
        if blocked || page.moving || !page.has_layout { return Err(NO_LAYOUT); }
        if !discard && !page.losses.is_empty() { return Err(NO_DRAFT); }
        Ok(item.kind)
    }

    pub(super) fn manual_backup(&self, app: &AppHandle, registry: &WindowRegistry, label: &str,
        document: &(String, u64), main_late: bool, discard: bool) -> Result<(ReloadStatus, i32), &'static str> {
        let page = registry.reload_status(label).filter(|page| &page.document == document)
            .ok_or(super::reload_preparation::NO_RECEIPT)?;
        let blocked = main_late || reload_block(app, registry, label, &page).is_some();
        let kind = self.permit_silent(label, &page, heartbeat(label), blocked, discard)?;
        Ok((page, kind))
    }

    pub(super) fn reload<E>(&mut self, registry: Option<&WindowRegistry>, label: &str, owner: &str,
        now: u64, fallback: Option<(ReloadStatus, i32)>, reload: impl FnOnce() -> Result<(), E>) -> Result<(), E> {
        // The native call can start a new document before returning.
        let outgoing = fallback.map(|(page, kind)| (page.document, kind, Some(page.losses))).or_else(|| {
            registry.filter(|_| label == owner)?.reload_document(label).map(|doc| (doc, LIVE_RELOAD, None))
        });
        super::reload_renderer(registry, label, owner, reload)?;
        if let Some((document, kind, approved)) = outgoing {
            self.cancel(label, now);
            self.probe = None;
            let mut request = Incident::new(label.into(), kind, now, document);
            request.reloading = Some(now);
            request.approved = approved;
            // A single external request can reload several responsive windows.
            let next = self.queue.partition_point(|item| item.reloading.is_some());
            self.queue.insert(next, request);
        }
        Ok(())
    }

    pub(super) fn capture(&mut self, app: &AppHandle, failure: &RendererFailure) -> bool {
        if self.browser_dead { return true; }
        let label = &failure.webview;
        if failure.kind != 0 && !is_shell_failure(failure.kind) {
            return self.queue.iter().any(|item| item.label == *label);
        }
        let Some(view) = app.get_webview(label) else { return true };
        let Some(state) = app.try_state::<crate::AppState>() else { return true };
        self.capture_view(failure, &super::renderer_window_label(&view),
            crate::tearout::idle_spare_label(app).as_deref(), &state.window_registry)
    }

    fn capture_view(&mut self, failure: &RendererFailure, owner: &str, spare: Option<&str>,
        registry: &WindowRegistry) -> bool {
        let label = failure.webview.as_str();
        if failure.kind == 0 {
            // Web tabs can have a different browser process from the shell.
            if label == owner { self.browser_exited(); }
            return true;
        }
        if label != owner { return false; }
        if Some(label) == spare { return true; }
        if let Some(page) = registry.reload_status(label) {
            self.record(failure, &page, heartbeat(label));
        }
        true
    }

    fn record(&mut self, failure: &RendererFailure, page: &ReloadStatus, last: Option<u64>) {
        let label = &failure.webview;
        // A delayed callback can still describe the outgoing document.
        if failure.at_ms < page.started_ms { return; }
        // Reload may have queued behind the hung script. The exit of that
        // same document completes this attempt, even on the last budget slot.
        if failure.kind == EXITED {
            if let Some(old) = self.queue.iter_mut().find(|old| old.label == *label
                && old.kind == HUNG && old.document == page.document
                && old.reloading.is_some_and(|started| failure.at_ms >= started))
            {
                if old.renderer == Renderer::Original { old.renderer = Renderer::Exited; }
                return;
            }
        }
        // A new document can itself exit before publishing. Its own exit
        // must use the remaining attempts, not the previous load's timeout.
        if self.queue.iter().any(|old| old.label == *label && old.reloading.is_some()
            && old.document != page.document && (page.ready || failure.kind == EXITED))
        {
            self.cancel(label, failure.at_ms);
        }
        if failure.kind == HUNG && !page.ready && self.stalled(label, None)
            .is_some_and(|old| old.restore_failed && old.document == page.document)
        {
            return;
        }
        let item = Incident::new(label.clone(), failure.kind, failure.at_ms, page.document.clone());
        // An OS hang signal can first arrive after a heartbeat-only warning.
        if item.kind == HUNG && self.warned.get(label).is_some_and(|(doc, since)|
            doc == &page.document && !last.is_some_and(|at| at > *since))
            && !self.queue.iter().any(|old| old.label == *label)
        {
            if !self.muted.get(label).is_some_and(|old| old.document == page.document) {
                self.muted.insert(label.clone(), item);
            }
            return;
        }
        self.push(item, last);
    }

    fn warn_once(&mut self, label: &str, page: &ReloadStatus, last: u64, now: u64) -> bool {
        let since = last.max(page.started_ms);
        if now.saturating_sub(since) < WARN_MS { return false; }
        let key = (page.document.clone(), since);
        // Even a queued window must not reload on its own after this warning.
        if let Some(item) = self.queue.iter().find(|item| item.label == label
            && item.document == page.document && item.reloading.is_none()).cloned()
        {
            self.cancel(label, now);
            self.muted.insert(label.to_owned(), item);
        }
        if self.warned.get(label) == Some(&key) { return false; }
        self.warned.insert(label.to_owned(), key);
        true
    }

    fn warn_blocked(&mut self, app: &AppHandle, registry: &WindowRegistry, now: u64, lines: &mut Vec<String>) {
        if let Some(answer) = &self.warning {
            if matches!(answer.try_recv(), Err(TryRecvError::Empty)) { return; }
            self.warning = None;
        }
        if self.dialog.is_some() { return; }
        self.warned.retain(|label, _| app.get_webview(label).is_some());
        // A heartbeat gap alone never enters the recovery queue. In particular,
        // macOS has no unresponsive signal for a still-running page.
        let mut candidates: Vec<_> = super::renderers().lock().unwrap_or_else(|p| p.into_inner())
            .views.iter().filter(|(_, watch)| watch.long_visible_gap(now))
            .map(|(label, watch)| (label.clone(), watch.last_seen_ms)).collect();
        for item in &self.queue {
            if item.reloading.is_some() { continue; }
            let last = heartbeat(&item.label).unwrap_or(item.reported);
            if last <= item.reported && now.saturating_sub(last) >= WARN_MS {
                candidates.push((item.label.clone(), last));
            }
        }
        for (label, last) in candidates {
            if crate::tearout::idle_spare_label(app).as_deref() == Some(label.as_str()) { continue; }
            let Some(page) = registry.reload_status(&label) else { continue };
            let Some(block) = reload_block(app, registry, &label, &page) else { continue };
            if heartbeat(&label).is_some_and(|at| at > last) || !self.warn_once(&label, &page, last, now) {
                continue;
            }
            lines.push(format!("[watchdog] reload blocked webview={label} reason={block:?} gap_ms={}",
                now.saturating_sub(last.max(page.started_ms))));
            let (tx, closed) = mpsc::sync_channel(1);
            app.dialog().message(block.message()).title("mycmux").kind(MessageDialogKind::Warning)
                .show_with_result(move |_| { let _ = tx.try_send(()); });
            self.warning = Some(closed);
            break;
        }
    }

    fn poll_dialog(&mut self, registry: &WindowRegistry, now: u64, lines: &mut Vec<String>) {
        let Some(dialog) = &self.dialog else { return };
        let reload = match dialog.answer.try_recv() {
            Err(TryRecvError::Empty) => return,
            Err(TryRecvError::Disconnected) => false,
            Ok(reload) => reload,
        };
        let Some(dialog) = self.dialog.take() else { return };
        let mut target = dialog.target;
        lines.push(format!("[watchdog] recovery reply webview={} retry={} reload={reload}", target.label, dialog.failed));
        if !dialog.failed {
            // A different window may have exited while this question was open.
            if let Some(item) = self.queue.iter_mut().find(|item| item.same(&target)) {
                if reload { item.approved = Some(dialog.losses); }
                else {
                    self.cancel(&target.label, now);
                    self.muted.insert(target.label.clone(), target);
                }
            }
            return;
        }

        // Failure already released the next window. A late retry belongs only
        // to the original incident, never a live replacement page.
        if !reload || !self.muted.get(&target.label).is_some_and(|held| held.same(&target)) { return; }
        let Some(page) = registry.reload_status(&target.label) else { return };
        if target.document != page.document || (target.restore_failed && page.ready) { return; }
        self.muted.remove(&target.label);
        target.approved = Some(dialog.losses);
        self.queue.push_back(target);
    }

    fn select_next(&mut self, budgets: &mut HashMap<String, PlatformBudget>, now: u64,
        mut blocked: impl FnMut(&Incident) -> bool) {
        // Only an in-flight reload owns the queue. Keep waiting windows in
        // order, but do not make an exited renderer wait for a dialog or probe.
        if self.queue.len() < 2 || self.queue[0].reloading.is_some()
            || self.probe.as_ref().and_then(Preparation::response) == Some(true)
        {
            return;
        }
        let mut next = None;
        for (index, item) in self.queue.iter().enumerate() {
            if blocked(item) { continue; }
            if item.kind == EXITED {
                let budget = window_budget(budgets, &item.label);
                budget.expire_attempts(now);
                if item.approved.is_none() {
                    if budget.attempts.len() >= MAX_RELOADS {
                        if self.dialog.is_some() || self.warning.is_some() { continue; }
                    } else if budget.too_soon(now) { continue; }
                }
                next = Some(index);
                break;
            }
            next.get_or_insert(index);
        }
        if let Some(index) = next.filter(|&index| index != 0) {
            self.probe = None;
            if let Some(item) = self.queue.remove(index) { self.queue.push_front(item); }
        }
    }

    pub(super) fn poll(&mut self, app: &AppHandle, budgets: &mut HashMap<String, PlatformBudget>,
        cooldown: &mut ManualReloadCooldown, now: u64, main_late: bool, lines: &mut Vec<String>) {
        if self.take_browser_notice() {
            crate::commands::quit::offer_browser_restart(app, REOPEN);
        }
        if self.browser_dead { return; }
        let Some(state) = app.try_state::<crate::AppState>() else { return };
        let registry = &state.window_registry;
        self.muted.retain(|label, item| app.get_webview(label).is_some()
            && (!item.restore_failed || registry.reload_status(label)
                .is_some_and(|page| page.document == item.document && !page.ready)));
        self.poll_dialog(registry, now, lines);
        self.warn_blocked(app, registry, now, lines);
        if !main_late {
            self.select_next(budgets, now, |item| registry.reload_status(&item.label)
                .is_some_and(|page| reload_block(app, registry, &item.label, &page).is_some()));
        }

        let Some(current) = self.queue.front() else { return };
        let label = current.label.as_str();
        let Some(page) = registry.reload_status(label) else { self.finish(now, false); return };
        let Some(view) = app.get_webview(label) else { self.finish(now, false); return };
        let blocked = main_late || reload_block(app, registry, label, &page).is_some()
            || (current.reloading.is_none() && current.needs_probe()
                && super::terminal_reconnects().get(label).is_some_and(|view| view.is_loading(now)));
        let budget = window_budget(budgets, label);

        let reply = match self.probe.as_ref().map(Preparation::response) {
            None => Reply::None,
            Some(None) => Reply::Pending,
            Some(Some(true)) => Reply::Answered,
            Some(Some(false)) => Reply::Silent,
        };
        let action = current.decide(now, heartbeat(label), &page, blocked, budget, reply);
        if action != Action::Done && self.dialog.as_ref().is_some_and(|d| !d.failed && current.same(&d.target)) {
            return;
        }
        match action {
            Action::Wait => {
                if blocked { self.probe = None; }
            }
            Action::Done => {
                lines.push(format!("[watchdog] recovery ended webview={label} kind={} reloading={}", current.kind, current.reloading.is_some()));
                self.finish(now, false);
            }
            Action::Probe => {
                match Preparation::start(app, label, false) {
                    Ok(ticket) => self.probe = Some(ticket),
                    Err(_) => {
                        lines.push(format!("[watchdog] recovery probe unavailable webview={label}"));
                        self.finish(now, true);
                    }
                }
            }
            Action::Ask | Action::Failed => {
                if self.dialog.is_some() || self.warning.is_some() { return; }
                self.probe = None;
                let failed = action == Action::Failed;
                if failed {
                    let reason = if current.reloading.is_some() { "timeout" } else { "reload_budget" };
                    lines.push(format!("[watchdog] renderer recovery give up webview={label} kind={} reason={reason}", current.kind));
                } else {
                    lines.push(format!("[watchdog] recovery dialog webview={label} kind={}", current.kind));
                }
                let target = if failed {
                    let Some(target) = self.finish_failed(&page, now) else { return };
                    target
                } else {
                    current.clone()
                };
                self.dialog = Some(Dialog::show(app, target, failed, page.losses));
            }
            Action::Inspect => {
                // Give a late script reply at least one full watchdog tick.
                #[cfg(windows)]
                if let Some(check) = &mut self.renderer_check {
                    check.poll(&view, current, lines);
                } else {
                    self.renderer_check = Some(renderer::Check::start(&view));
                }
            }
            Action::Rebuild => {
                #[cfg(windows)]
                { self.renderer_check = None; }
                // Keep the original notice, deadline and budget. Only the
                // renderer changed, not the user's decision or the incident.
                let result = super::reload_renderer(Some(registry), label, label, || view.reload());
                lines.push(format!("[watchdog] renderer reload webview={label} kind={EXITED} success={} source=hung_exit", result.is_ok()));
                if let Some(first) = self.queue.front_mut() { first.renderer = Renderer::Rebuilt; }
            }
            Action::Reload => {
                let kind = current.kind;
                let manual = current.approved.is_some();
                if manual && cooldown.admit(label, now).is_err() { return; }
                if !registry.mark_reloading(label, &page, notice(kind, &page.losses)) {
                    self.probe = None;
                    return;
                }
                let attempt = if manual { 0 } else { budget.take_attempt(now) };
                self.probe = None;
                super::recovery_started(label, now, attempt >= MAX_RELOADS, lines);
                let result = super::reload_renderer(Some(registry), label, label, || view.reload());
                lines.push(format!(
                    "[watchdog] renderer reload webview={label} kind={kind} attempt={attempt}/{MAX_RELOADS} success={} source={}",
                    result.is_ok(), if manual { "dialog" } else { "process_failed" }
                ));
                if let Some(first) = self.queue.front_mut() { first.reloading = Some(now); }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::window_registry::ReloadLoss::*;

    fn page() -> ReloadStatus {
        ReloadStatus {
            document: ("window".into(), 1), started_ms: 0, has_layout: true,
            ready: true, moving: false, losses: vec![],
        }
    }

    fn incident(label: &str, kind: i32, at: u64) -> Incident {
        Incident::new(label.into(), kind, at, page().document)
    }

    fn publish_main(registry: &WindowRegistry) {
        let fragment = crate::window_registry::WindowFragment {
            window_label: "main".into(), ..Default::default()
        };
        assert!(registry.publish_live_fragment(fragment, None));
    }

    fn ready_main(registry: &WindowRegistry) {
        publish_main(registry);
        let document = registry.reload_document("main").unwrap();
        assert!(registry.report_renderer_ready("main", &document));
    }

    #[test]
    fn an_idle_spare_exit_never_queues_ahead_of_the_main_window() {
        let registry = WindowRegistry::new();
        let spare = "mycmux-w2";
        registry.register_fragment_publisher(spare);
        registry.set_close_intent(spare, true);
        ready_main(&registry);
        let mut recovery = Recovery::default();
        let now = crate::watchdog::awake_ms();
        for label in [spare, "main"] {
            let failure = RendererFailure { webview: label.into(), kind: EXITED, at_ms: now };
            assert!(recovery.capture_view(&failure, label, Some(spare), &registry));
        }
        assert_eq!(recovery.queue.len(), 1);
        let first = &recovery.queue[0];
        assert_eq!(first.label, "main");
        let page = registry.reload_status("main").unwrap();
        assert_eq!(first.decide(now, None, &page, false, &mut ReloadBudget::default(), Reply::None), Action::Reload);
    }

    #[test]
    fn a_web_tab_browser_exit_does_not_disable_shell_recovery() {
        let registry = WindowRegistry::new();
        let mut recovery = Recovery::default();
        recovery.push(incident("main", EXITED, 10), None);
        let mut failure = RendererFailure { webview: "web-pane-1".into(), kind: 0, at_ms: 20 };
        assert!(recovery.capture_view(&failure, "main", None, &registry));
        assert!(!recovery.browser_dead && !recovery.take_browser_notice());
        assert_eq!(recovery.permit_silent("main", &page(), None, false, false), Ok(EXITED));
        failure.kind = EXITED;
        assert!(!recovery.capture_view(&failure, "main", None, &registry));
        failure.kind = 0;
        failure.webview = "main".into();
        assert!(recovery.capture_view(&failure, "main", None, &registry));
        assert!(recovery.browser_dead && recovery.take_browser_notice());
        assert!(!recovery.take_browser_notice());
    }

    #[test]
    fn blocked_windows_keep_their_warning_but_let_another_window_recover() {
        for (closing, moving, has_layout) in [(true, false, true), (false, true, true), (false, false, false)] {
            for kind in [EXITED, HUNG] {
                let mut recovery = Recovery::default();
                let mut budgets = HashMap::new();
                let blocked = ReloadStatus { has_layout, ..page() };
                recovery.push(incident("blocked", EXITED, 1), None);
                recovery.push(incident("main", kind, 2), None);
                recovery.select_next(&mut budgets, 3, |item| item.label == "blocked"
                    && Block::check(&blocked, closing, moving).is_some());
                let first = &recovery.queue[0];
                assert_eq!(first.label, "main");
                let now = if kind == EXITED { 3 } else { 65_000 };
                assert_eq!(first.decide(now, None, &page(), false, window_budget(&mut budgets, "main"),
                    Reply::Silent), Action::Reload);
                assert!(recovery.warn_once("blocked", &blocked, 1, 120_001));
                assert_eq!(recovery.queue.len(), 1);
                assert!(recovery.muted.contains_key("blocked"));
            }
        }
    }

    #[test]
    fn exits_pass_waiting_windows_but_not_an_active_reload() {
        for answer in [None, Some(false), Some(true)] {
            let mut recovery = Recovery::default();
            let mut budgets = HashMap::new();
            let waiting = incident("first", HUNG, 10);
            recovery.push(waiting.clone(), None);
            let (send, receive) = mpsc::sync_channel(1);
            if answer.is_some() {
                recovery.dialog = Some(Dialog { target: waiting, failed: false, losses: vec![Image], answer: receive });
            }
            recovery.push(incident("second", EXITED, 11), None);
            recovery.select_next(&mut budgets, 12, |_| false);
            assert_eq!(recovery.queue[0].label, "second");
            assert_eq!(recovery.queue[0].decide(12, None, &page(), false, window_budget(&mut budgets, "second"),
                Reply::None), Action::Reload);
            recovery.queue[0].reloading = Some(12);
            recovery.push(incident("third", EXITED, 13), None);
            recovery.select_next(&mut budgets, 14, |_| false);
            assert_eq!(recovery.queue[0].label, "second");
            if let Some(reload) = answer {
                send.send(reload).unwrap();
                recovery.poll_dialog(&WindowRegistry::new(), 15, &mut Vec::new());
                assert_eq!(recovery.queue[0].reloading, Some(12));
                assert!(recovery.queue[0].approved.is_none());
                if reload {
                    assert_eq!(recovery.queue[1].approved, Some(vec![Image]));
                } else {
                    assert!(recovery.muted.contains_key("first"));
                    assert_eq!(recovery.queue[1].label, "third");
                }
            }
        }
    }

    #[test]
    fn a_window_on_cooldown_cannot_delay_a_different_exit() {
        let mut recovery = Recovery::default();
        let mut budgets = HashMap::new();
        window_budget(&mut budgets, "first").take_attempt(0);
        recovery.push(incident("first", EXITED, 10), None);
        recovery.push(incident("second", EXITED, 11), None);
        recovery.select_next(&mut budgets, 12, |_| false);
        assert_eq!(recovery.queue[0].label, "second");
        recovery.finish(100, false);
        let first = &recovery.queue[0];
        assert_eq!(first.label, "first");
        let budget = window_budget(&mut budgets, "first");
        assert_eq!(first.decide(59_999, None, &page(), false, budget, Reply::None), Action::Wait);
        assert_eq!(first.decide(60_000, None, &page(), false, budget, Reply::None), Action::Reload);
    }

    fn timed_out_replacement(retry: bool) -> (Recovery, WindowRegistry) {
        let registry = WindowRegistry::new();
        ready_main(&registry);
        let old = registry.reload_status("main").unwrap();
        let mut recovery = Recovery::default();
        let mut budget = ReloadBudget::default();
        let mut first = Incident::new("main".into(), EXITED, 0, old.document.clone());
        assert_eq!(first.decide(1, None, &old, false, &mut budget, Reply::None), Action::Reload);
        assert!(registry.mark_reloading("main", &old, None));
        budget.take_attempt(1);
        first.reloading = Some(1);
        recovery.push(first, None);
        registry.begin_close_intent_document("main");
        let page = registry.reload_status("main").unwrap();
        assert_ne!(old.document, page.document);
        assert!(page.has_layout && !page.ready);
        let current = &recovery.queue[0];
        assert_eq!(current.decide(60_000, Some(30_000), &page, false, &mut budget, Reply::None), Action::Wait);
        assert_eq!(current.decide(60_001, Some(60_000), &page, false, &mut budget, Reply::None), Action::Failed);
        let target = recovery.finish_failed(&page, 60_001).unwrap();
        assert_eq!(target.document, page.document);
        let (send, answer) = mpsc::sync_channel(1);
        recovery.dialog = Some(Dialog { target, failed: true, losses: page.losses, answer });
        let button = if retry { "もう一度読み直す" } else { "閉じる" };
        send.send(accepted(MessageDialogResult::Custom(button.into()), true)).unwrap();
        (recovery, registry)
    }

    #[test]
    fn retry_after_a_timeout_reloads_the_unpublished_document_despite_heartbeats() {
        let (mut recovery, registry) = timed_out_replacement(true);
        recovery.poll_dialog(&registry, 60_002, &mut Vec::new());
        let retry = &recovery.queue[0];
        assert!(!retry.needs_probe());
        let mut page = registry.reload_status("main").unwrap();
        let mut budget = ReloadBudget::default();
        assert_eq!(retry.decide(60_003, Some(60_002), &page, false, &mut budget, Reply::None), Action::Reload);
        assert_eq!(retry.decide(60_003, None, &page, false, &mut budget, Reply::Answered), Action::Reload);
        assert_eq!(retry.decide(60_003, None, &page, true, &mut budget, Reply::None), Action::Wait);
        page.losses.push(Image);
        assert_eq!(retry.decide(60_003, None, &page, false, &mut budget, Reply::None), Action::Done);
        page.losses.pop();
        ready_main(&registry);
        let ready = registry.reload_status("main").unwrap();
        assert_eq!(retry.decide(60_003, None, &ready, false, &mut budget, Reply::None), Action::Done);
        assert!(!registry.mark_reloading("main", &page, None));
    }

    #[test]
    fn closing_the_timeout_dialog_keeps_the_current_document_available_to_reload_ui() {
        use super::super::reload_preparation::{NO_DRAFT, NO_LAYOUT, NO_RECEIPT};
        let (mut recovery, registry) = timed_out_replacement(false);
        recovery.poll_dialog(&registry, 60_002, &mut Vec::new());
        let mut page = registry.reload_status("main").unwrap();
        recovery.answered("main", &page.document, 60_003);
        assert!(recovery.queue.is_empty());
        assert_eq!(recovery.backup_document("main"), Some(page.document.clone()));
        let permit = |page: &ReloadStatus, blocked, discard|
            recovery.permit_silent("main", page, Some(60_003), blocked, discard);
        assert_eq!(permit(&page, false, false), Err(NO_DRAFT));
        assert_eq!(permit(&page, true, true), Err(NO_LAYOUT));
        assert_eq!(permit(&page, false, true), Ok(HUNG));
        page.losses.clear();
        assert_eq!(permit(&page, false, false), Ok(HUNG));
        page.ready = true;
        assert_eq!(permit(&page, false, true), Err(NO_RECEIPT));
        page.ready = false;
        page.document.1 += 1;
        assert_eq!(permit(&page, false, true), Err(NO_RECEIPT));
    }

    #[test]
    fn a_late_retry_cannot_replace_a_published_or_different_document() {
        for published in [false, true] {
            let (mut recovery, registry) = timed_out_replacement(true);
            if published { ready_main(&registry); }
            else { registry.begin_close_intent_document("main"); }
            recovery.poll_dialog(&registry, 60_002, &mut Vec::new());
            assert!(recovery.queue.is_empty());
        }
    }

    #[test]
    fn an_exit_before_publication_keeps_the_new_generation_and_uses_the_remaining_budget() {
        let mut recovery = Recovery::default();
        let mut page = page();
        let mut budget = ReloadBudget::default();
        recovery.push(incident("main", EXITED, 0), None);
        for attempt in 1..=MAX_RELOADS {
            let start = (attempt as u64 - 1) * QUIET_MS;
            let item = &mut recovery.queue[0];
            assert_eq!(item.decide(start, None, &page, false, &mut budget, Reply::None), Action::Reload);
            assert_eq!(budget.take_attempt(start), attempt);
            item.reloading = Some(start);
            page.document.1 += 1;
            page.started_ms = start + 100;
            page.ready = false;
            let mut failure = RendererFailure { webview: "main".into(), kind: EXITED, at_ms: start + 50 };
            recovery.record(&failure, &page, None);
            assert_eq!(recovery.queue[0].reloading, Some(start));
            failure.at_ms = start + 500;
            recovery.record(&failure, &page, None);
            let next = &recovery.queue[0];
            assert_eq!(next.document, page.document);
            assert!(next.reloading.is_none());
            if attempt < MAX_RELOADS {
                assert_eq!(next.decide(start + 59_999, None, &page, false, &mut budget, Reply::None), Action::Wait);
            } else {
                assert_eq!(next.decide(start + 500, None, &page, false, &mut budget, Reply::None), Action::Failed);
            }
        }
    }

    #[test]
    fn exited_pages_bypass_confirmation_but_keep_each_windows_spacing() {
        let mut page = page();
        page.losses = vec![Artifact, TooLong];
        let failure = incident("main", EXITED, 0);
        let mut budget = ReloadBudget::default();
        assert_eq!(failure.decide(0, None, &page, false, &mut budget, Reply::None), Action::Reload);
        budget.take_attempt(0);
        assert_eq!(failure.decide(59_999, None, &page, false, &mut budget, Reply::None), Action::Wait);
        assert_eq!(failure.decide(60_000, None, &page, false, &mut budget, Reply::None), Action::Reload);
        assert_eq!(incident("child", EXITED, 1).decide(1, None, &page, false, &mut ReloadBudget::default(), Reply::None), Action::Reload);
        let message = notice(EXITED, &page.losses).unwrap();
        assert!(message.contains("編集") && message.contains("長すぎ"));
        assert!(notice(EXITED, &[]).is_none());
    }

    #[test]
    fn unresponsive_uses_the_latest_of_three_deadlines_and_a_fresh_probe() {
        for (last, start, signal, due) in [
            (0, 0, 36_000, 66_000), (18_000, 0, 20_000, 78_000),
            (0, 40_000, 45_000, 100_000), (0, 0, 1_000, 60_000),
        ] {
            let mut page = page();
            page.started_ms = start;
            let failure = incident("main", HUNG, signal);
            let decide = |now, reply| failure.decide(now, Some(last), &page, false, &mut ReloadBudget::default(), reply);
            assert_eq!(decide(due - 1, Reply::None), Action::Wait);
            assert_eq!(decide(due, Reply::None), Action::Probe);
            assert_eq!(decide(due + 3_000, Reply::Pending), Action::Wait);
            assert_eq!(decide(due + 4_000, Reply::Silent), Action::Reload);
        }
        assert_eq!(notice(HUNG, &[]).unwrap(), "画面が応答しなくなったため、読み直しました");
    }

    #[test]
    fn a_still_hung_reload_rebuilds_on_exit_without_spending_a_second_attempt() {
        for manual in [false, true] {
            let mut page = page();
            let mut recovery = Recovery::default();
            let mut budget = ReloadBudget::default();
            let mut item = incident("main", HUNG, 17_000);
            if manual {
                page.losses.push(Terminal);
                item.approved = Some(page.losses.clone());
            } else {
                budget.take_attempt(64_000);
            }
            item.reloading = Some(64_000);
            recovery.push(item, None);
            let check = |r: &Recovery, now, last, page: &ReloadStatus, blocked, budget: &mut ReloadBudget| {
                r.queue[0].decide(now, last, page, blocked, budget, Reply::Silent)
            };
            assert_eq!(check(&recovery, 67_999, None, &page, false, &mut budget), Action::Wait);
            assert_eq!(check(&recovery, 68_000, None, &page, false, &mut budget), Action::Inspect);
            assert_eq!(check(&recovery, 68_000, None, &page, true, &mut budget), Action::Wait);
            assert_eq!(check(&recovery, 68_000, Some(67_000), &page, false, &mut budget), Action::Wait);
            page.losses.push(Image);
            assert_eq!(check(&recovery, 68_000, None, &page, false, &mut budget), Action::Wait);
            page.losses.pop();
            page.document.1 += 1;
            page.ready = false;
            assert_eq!(check(&recovery, 68_000, None, &page, false, &mut budget), Action::Wait);
            page.document.1 -= 1;
            page.ready = true;
            let exit = RendererFailure { webview: "main".into(), kind: EXITED, at_ms: 70_000 };
            recovery.record(&exit, &page, None);
            assert_eq!(check(&recovery, 70_001, None, &page, false, &mut budget), Action::Rebuild);
            assert_eq!(recovery.queue[0].kind, HUNG);
            recovery.queue[0].renderer = Renderer::Rebuilt;
            recovery.record(&exit, &page, None);
            assert_eq!(check(&recovery, 71_000, None, &page, false, &mut budget), Action::Wait);
            assert_eq!(budget.attempts.len(), if manual { 0 } else { 1 });
            assert_eq!(check(&recovery, 124_000, None, &page, false, &mut budget), Action::Failed);
            page.document.1 += 1;
            assert_eq!(check(&recovery, 72_000, None, &page, false, &mut budget), Action::Done);
        }
    }

    #[test]
    fn a_dialog_retry_checks_the_unpublished_renderer_again_and_respects_new_replies() {
        let (mut recovery, registry) = timed_out_replacement(true);
        recovery.poll_dialog(&registry, 60_002, &mut Vec::new());
        let retry = &mut recovery.queue[0];
        retry.reloading = Some(60_003);
        let page = registry.reload_status("main").unwrap();
        let decide = |last, reply| retry.decide(64_003, Some(last), &page, false, &mut ReloadBudget::default(), reply);
        assert_eq!(decide(60_000, Reply::None), Action::Inspect);
        assert_eq!(decide(60_004, Reply::None), Action::Wait);
        assert_eq!(decide(60_000, Reply::Answered), Action::Wait);
        ready_main(&registry);
        let ready = registry.reload_status("main").unwrap();
        assert!(!retry.still_hung(64_003, None, &ready));
    }

    #[test]
    fn any_reply_including_refusal_or_a_fresh_heartbeat_cancels_recovery() {
        let mut page = page();
        page.losses.push(Trial);
        let hung = incident("main", HUNG, 30_000);
        let mut budget = ReloadBudget::default();
        for reply in [Reply::None, Reply::Pending, Reply::Silent] {
            assert_eq!(hung.decide(64_000, Some(59_999), &page, false, &mut budget, reply), Action::Done);
        }
        assert_eq!(hung.decide(64_000, None, &page, false, &mut budget, Reply::Answered), Action::Done);
        page.document.1 += 1;
        assert_eq!(hung.decide(64_000, None, &page, false, &mut budget, Reply::Silent), Action::Done);
        assert!(budget.attempts.is_empty());
    }

    #[test]
    fn an_unsafe_layout_or_late_main_loop_prevents_both_kinds_of_reload() {
        for kind in [HUNG, EXITED] {
            let incident = incident("main", kind, 0);
            for i in 0..3 {
                let mut page = page();
                page.has_layout = i != 0;
                page.moving = i == 1;
                assert_eq!(incident.decide(120_000, None, &page, i == 2, &mut ReloadBudget::default(), Reply::Silent), Action::Wait);
            }
        }
    }

    #[test]
    fn a_blocked_window_is_warned_once_after_two_minutes_even_without_a_failure_signal() {
        for (closing, moving, has_layout, reason) in [
            (true, false, true, Block::Closing),
            (false, true, true, Block::Moving),
            (false, false, false, Block::NoLayout),
        ] {
            let mut recovery = Recovery::default();
            let mut page = page();
            page.started_ms = 5_000;
            page.has_layout = has_layout;
            let block = Block::check(&page, closing, moving);
            assert_eq!(block, Some(reason));
            let expected = if closing { "閉じる途中で画面が止まっています。待つか、「この画面を読み直す」を押してください" }
                else { "画面が止まっています。待つか、「この画面を読み直す」を押してください" };
            assert_eq!(reason.message(), expected);
            assert!(!recovery.warn_once("main", &page, 1_000, 124_999));
            assert!(recovery.warn_once("main", &page, 1_000, 125_000));
            assert!(!recovery.warn_once("main", &page, 1_000, 500_000));
            assert!(recovery.warn_once("other", &page, 2_000, 125_000));
            assert!(!recovery.warn_once("main", &page, 510_000, 629_999));
            assert!(recovery.warn_once("main", &page, 510_000, 630_000));
            assert!(recovery.queue.is_empty() && recovery.muted.is_empty());

            recovery.push(incident("first", HUNG, 500_000), None);
            recovery.push(incident("second", EXITED, 500_000), None);
            assert!(recovery.warn_once("second", &page, 500_000, 630_000));
            assert_eq!(recovery.queue.len(), 1);
            assert_eq!(recovery.queue[0].label, "first");
            assert!(recovery.muted.contains_key("second"));
        }
        let mut page = page();
        assert_eq!(Block::check(&page, false, false), None);
        page.moving = true;
        assert_eq!(Block::check(&page, false, false), Some(Block::Moving));
    }

    #[test]
    fn a_late_hung_signal_cannot_restart_automatic_recovery_after_a_layout_warning() {
        let mut recovery = Recovery::default();
        let mut page = page();
        page.moving = true;
        assert!(recovery.warn_once("main", &page, 1_000, 121_000));
        page.moving = false;
        let mut signal = RendererFailure { webview: "main".into(), kind: HUNG, at_ms: 130_000 };
        recovery.record(&signal, &page, Some(1_000));
        assert!(recovery.queue.is_empty());
        assert_eq!(recovery.permit_silent("main", &page, Some(1_000), false, false), Ok(HUNG));
        signal.at_ms = 150_000;
        recovery.record(&signal, &page, Some(140_000));
        assert_eq!(recovery.queue.len(), 1);
    }

    #[test]
    fn an_unconfirmed_send_needs_a_delivery_check_even_when_its_text_was_saved() {
        for losses in [vec![Sending], vec![Image, Sending]] {
            let prompt = question(false, &losses);
            assert!(prompt.contains("送信中の文"));
            assert!(!prompt.contains("送信中の文が失われます"));
            for kind in [HUNG, EXITED] {
                let message = notice(kind, &losses).unwrap();
                assert!(message.contains("送った文が届いたか確認できませんでした。端末の入力欄を見てください。"));
                assert!(!message.contains("送信中の文は戻せませんでした"));
                assert_eq!(message.contains("貼った画像は戻せませんでした"), losses.contains(&Image));
            }
        }
    }

    #[test]
    fn an_explicit_live_reload_leaves_the_delivery_check_for_the_next_document_only() {
        let registry = WindowRegistry::new();
        ready_main(&registry);
        let doc = registry.reload_document("main").unwrap();
        let losses = serde_json::from_value(serde_json::json!({
            "document": doc.1, "kinds": ["sending"]
        })).unwrap();
        assert!(registry.report_reload_losses("main", 1, losses));
        assert!(mark_pending_send(&registry, "main", &doc));
        assert_eq!(registry.reload_handover("main").unwrap().1, None);
        registry.begin_close_intent_document("main");
        assert!(!mark_pending_send(&registry, "main", &doc));
        assert_eq!(registry.reload_handover("main").unwrap().1.as_deref(), Some(SEND_UNCONFIRMED));
        assert_eq!(registry.reload_handover("main").unwrap().1, None);
    }

    #[test]
    fn each_loss_requires_confirmation_and_the_notice_only_names_that_loss() {
        for (loss, name) in [
            (Artifact, "編集中の資料"), (Image, "貼った画像"), (Inbox, "受信欄の文"),
            (TooLong, "長すぎて控えのない書きかけ"), (Trial, "会話の表示（試し）の保存していない文"),
            (Terminal, "端末の行から入力欄へ移した文"), (Sending, "送信中の文"),
            (Launcher, "起動メニューの書きかけ"), (Unknown, "保存を確認できない"),
            (Unsent, "送っていない文の一部"),
        ] {
            let mut page = page();
            page.losses.push(loss);
            let mut failure = incident("main", HUNG, 1);
            let mut budget = ReloadBudget::default();
            assert_eq!(failure.decide(70_000, None, &page, false, &mut budget, Reply::Silent), Action::Ask);
            assert!(question(false, &page.losses).contains(name));
            failure.approved = Some(page.losses.clone());
            assert_eq!(failure.decide(72_000, None, &page, false, &mut budget, Reply::None), Action::Probe);
            assert_eq!(failure.decide(76_000, None, &page, false, &mut budget, Reply::Silent), Action::Reload);
            assert_eq!(failure.decide(76_000, Some(75_000), &page, false, &mut budget, Reply::Silent), Action::Done);
            page.losses.push(if loss == Image { Artifact } else { Image });
            assert_ne!(failure.decide(77_000, None, &page, false, &mut budget, Reply::Silent), Action::Reload);
        }
    }

    #[test]
    fn wait_is_the_default_and_suppresses_duplicates_until_a_heartbeat_or_an_exit() {
        assert_eq!(buttons(false), ("待つ", "読み直す"));
        assert_eq!(buttons(true), ("閉じる", "もう一度読み直す"));
        for reply in [MessageDialogResult::Ok, MessageDialogResult::Cancel, MessageDialogResult::Custom("待つ".into())] {
            assert!(!accepted(reply, false));
        }
        assert!(accepted(MessageDialogResult::Custom("読み直す".into()), false));
        let mut recovery = Recovery::default();
        recovery.push(incident("main", HUNG, 10), None);
        recovery.finish(100_000, true);
        recovery.push(incident("main", HUNG, 120_000), Some(1));
        assert!(recovery.queue.is_empty());
        recovery.push(incident("main", HUNG, 160_000), Some(150_000));
        assert_eq!(recovery.queue.len(), 1);
        recovery.push(incident("main", EXITED, 160_001), Some(150_000));
        assert_eq!(recovery.queue.front().unwrap().kind, EXITED);
    }

    #[test]
    fn manual_fallback_requires_an_unanswered_shell_failure_of_this_document() {
        use super::super::reload_preparation::{NO_DRAFT, NO_LAYOUT, NO_RECEIPT};
        for kind in [EXITED, HUNG] {
            let mut recovery = Recovery::default();
            let mut page = page();
            let permit = |r: &Recovery, page: &ReloadStatus, last, blocked, discard|
                r.permit_silent("main", page, last, blocked, discard);
            assert_eq!(permit(&recovery, &page, Some(1), false, true), Err(NO_RECEIPT));
            recovery.push(incident("other", kind, 1), None);
            assert_eq!(permit(&recovery, &page, None, false, true), Err(NO_RECEIPT));
            recovery.cancel("other", 1);
            recovery.push(incident("main", kind, 10), None);
            assert_eq!(permit(&recovery, &page, Some(9), false, false), Ok(kind));
            assert_eq!(permit(&recovery, &page, Some(11), false, true), Err(NO_RECEIPT));
            assert_eq!(permit(&recovery, &page, None, true, true), Err(NO_LAYOUT));
            page.moving = true;
            assert_eq!(permit(&recovery, &page, None, false, true), Err(NO_LAYOUT));
            page.moving = false;
            page.has_layout = false;
            assert_eq!(permit(&recovery, &page, None, false, true), Err(NO_LAYOUT));
            page.has_layout = true;
            for loss in [Image, Trial, Artifact, Terminal, Sending, Inbox, TooLong, Unknown] {
                page.losses = vec![loss];
                assert_eq!(permit(&recovery, &page, None, false, false), Err(NO_DRAFT));
                assert_eq!(permit(&recovery, &page, None, false, true), Ok(kind));
            }
            recovery.finish(100, true);
            assert_eq!(permit(&recovery, &page, None, false, true), Ok(kind));
            page.document.1 += 1;
            assert_eq!(permit(&recovery, &page, None, false, true), Err(NO_RECEIPT));
            page.document.1 -= 1;
            recovery.answered("main", &page.document, 105);
            assert_eq!(permit(&recovery, &page, None, false, true), Err(NO_RECEIPT));
        }
    }

    #[test]
    fn a_live_reload_waits_for_the_new_publication_and_times_out_only_once() {
        for publish in [false, true] {
            let registry = WindowRegistry::new();
            ready_main(&registry);
            let mut recovery = Recovery::default();
            let mut budget = ReloadBudget::default();
            let old = registry.reload_status("main").unwrap();
            recovery.reload(Some(&registry), "main", "main", 100, None, || {
                // Navigation can begin before the native reload call returns.
                registry.begin_close_intent_document("main");
                Ok::<(), ()>(())
            }).unwrap();
            let current = &recovery.queue[0];
            assert_eq!(current.document, old.document);
            assert!(!is_shell_failure(current.kind));
            assert_eq!(current.decide(101, None, &old, false, &mut budget, Reply::None), Action::Wait);
            let loading = registry.reload_status("main").unwrap();
            assert_eq!(current.decide(60_099, Some(60_000), &loading, false, &mut budget, Reply::None), Action::Wait);
            if publish {
                ready_main(&registry);
                let ready = registry.reload_status("main").unwrap();
                assert_eq!(current.decide(60_100, None, &ready, false, &mut budget, Reply::None), Action::Done);
                recovery.finish(60_100, false);
            } else {
                assert_eq!(current.decide(60_100, Some(60_100), &loading, false, &mut budget, Reply::None), Action::Failed);
                let failed = recovery.finish_failed(&loading, 60_100).unwrap();
                assert!(failed.restore_failed);
                assert_eq!(failed.document, loading.document);
                assert!(recovery.finish_failed(&loading, 61_000).is_none());
            }
            assert!(budget.attempts.is_empty());
        }
    }

    #[test]
    fn concurrent_live_reloads_preserve_deadlines_and_skip_web_tabs_and_refusals() {
        let registry = WindowRegistry::new();
        ready_main(&registry);
        registry.register_fragment_publisher("other");
        registry.register_fragment_publisher("web-pane-test");
        let mut recovery = Recovery::default();
        let reload = || Ok::<(), ()>(());
        recovery.reload(Some(&registry), "web-pane-test", "main", 1, None, reload).unwrap();
        assert!(recovery.reload(Some(&registry), "main", "main", 2, None, || Err(())).is_err());
        assert!(recovery.queue.is_empty());
        recovery.reload(Some(&registry), "main", "main", 3, None, reload).unwrap();
        recovery.reload(Some(&registry), "other", "other", 4, None, reload).unwrap();
        assert_eq!(recovery.queue[0].label, "main");
        assert_eq!(recovery.queue[0].reloading, Some(3));
        assert_eq!(recovery.queue[1].reloading, Some(4));
        registry.begin_close_intent_document("other");
        let page = registry.reload_status("other").unwrap();
        let exit = RendererFailure { webview: "other".into(), kind: EXITED, at_ms: page.started_ms };
        recovery.record(&exit, &page, None);
        assert_eq!(recovery.queue[0].label, "main");
        assert_eq!(recovery.queue[1].document, page.document);
        assert_eq!(recovery.queue[1].kind, EXITED);
    }

    #[test]
    fn manual_recovery_waits_for_publication_before_another_silent_reload() {
        let mut recovery = Recovery::default();
        recovery.push(incident("main", HUNG, 1), None);
        recovery.push(incident("other", EXITED, 2), None);
        recovery.reload(None, "main", "main", 3, Some((page(), HUNG)), || Ok::<(), ()>(())).unwrap();
        let page = page();
        assert!(recovery.permit_silent("main", &page, None, false, true).is_err());
        assert!(recovery.permit_silent("other", &page, None, false, true).is_err());
        recovery.finish(100, false);
        assert_eq!(recovery.permit_silent("other", &page, None, false, true), Ok(EXITED));
        recovery.browser_exited();
        assert!(recovery.permit_silent("other", &page, None, false, true).is_err());
    }

    #[test]
    fn a_new_page_is_not_usable_until_it_has_published_and_a_fourth_failure_is_not_reloaded() {
        let mut budget = ReloadBudget::default();
        let mut page = page();
        let mut failure = incident("main", EXITED, 0);
        failure.reloading = Some(100);
        assert_eq!(failure.decide(59_999, None, &page, false, &mut budget, Reply::None), Action::Wait);
        page.document.1 += 1;
        page.ready = false;
        assert_eq!(failure.decide(60_099, None, &page, false, &mut budget, Reply::None), Action::Wait);
        assert_eq!(failure.decide(60_100, None, &page, false, &mut budget, Reply::None), Action::Failed);
        page.ready = true;
        assert_eq!(failure.decide(60_100, None, &page, false, &mut budget, Reply::None), Action::Done);
        for at in [0, 60_000, 120_000] { budget.take_attempt(at); }
        let mut failure = incident("main", EXITED, 120_001);
        let page = ReloadStatus { document: failure.document.clone(), ..page };
        assert_eq!(failure.decide(120_001, None, &page, false, &mut budget, Reply::None), Action::Failed);
        assert!(question(true, &[]).contains("画面を戻せませんでした"));
        failure.approved = Some(vec![]);
        assert_eq!(failure.decide(120_002, None, &page, false, &mut budget, Reply::None), Action::Reload);
        failure.approved = None;
        assert_eq!(failure.decide(600_000, None, &page, false, &mut budget, Reply::None), Action::Reload);
        assert!(!is_shell_failure(super::super::RECONNECT_CLUSTER));
        assert!(!is_shell_failure(super::super::RENDERER_SILENT));
        assert!(!is_shell_failure(3));
    }

    #[test]
    fn a_published_replacement_holds_the_next_window_until_its_own_ready_heartbeat() {
        let registry = WindowRegistry::new();
        ready_main(&registry);
        let old = registry.reload_status("main").unwrap();
        let mut recovery = Recovery::default();
        let start = crate::watchdog::awake_ms();
        recovery.reload(Some(&registry), "main", "main", start, Some((old, HUNG)), || {
            registry.begin_close_intent_document("main");
            Ok::<(), ()>(())
        }).unwrap();
        recovery.push(incident("second", HUNG, start), None);
        publish_main(&registry);
        assert!(!registry.report_renderer_ready("main", &recovery.queue[0].document));
        let loading = registry.reload_status("main").unwrap();
        let mut budget = ReloadBudget::default();
        let deadline = start + READY_MS;
        let check = |now, page: &ReloadStatus, budget: &mut ReloadBudget|
            recovery.queue[0].decide(now, Some(now), page, false, budget, Reply::None);
        assert_eq!(check(deadline - 1, &loading, &mut budget), Action::Wait);
        assert_eq!(check(deadline, &loading, &mut budget), Action::Failed);

        // A hang callback can also reach the queue before its next poll.
        let mut signal = RendererFailure { webview: "main".into(), kind: HUNG, at_ms: loading.started_ms + 1 };
        recovery.record(&signal, &loading, None);
        assert_eq!(recovery.queue[1].turn, None);
        assert!(registry.report_renderer_ready("main", &loading.document));
        let ready = registry.reload_status("main").unwrap();
        signal.at_ms += 1_000;
        let now = signal.at_ms;
        assert_eq!(recovery.queue[0].decide(now, Some(now), &ready, false, &mut budget, Reply::None), Action::Done);
        recovery.record(&signal, &ready, None);
        let next = &recovery.queue[0];
        assert_eq!(next.label, "second");
        assert_eq!(next.turn, Some(now));
        assert_eq!(next.decide(now + QUIET_MS - 1, None, &page(), false, &mut budget, Reply::None), Action::Wait);
        assert_eq!(next.decide(now + QUIET_MS, None, &page(), false, &mut budget, Reply::None), Action::Probe);
    }

    #[test]
    fn two_windows_take_turns_and_a_recovered_second_window_is_skipped() {
        for waited in [false, true] {
            let mut recovery = Recovery::default();
            recovery.push(incident("first", HUNG, 1), None);
            recovery.push(incident("first", HUNG, 20_000), None);
            recovery.push(incident("second", HUNG, 2), None);
            assert_eq!(recovery.queue.len(), 2);
            assert_eq!(recovery.queue.front().unwrap().reported, 1);
            recovery.finish(90_000, waited);
            let next = recovery.queue.front().unwrap();
            assert_eq!(next.label, "second");
            let mut budget = ReloadBudget::default();
            assert_eq!(next.decide(90_000, Some(80_000), &page(), false, &mut budget, Reply::None), Action::Done);
            assert_eq!(next.decide(149_999, None, &page(), false, &mut budget, Reply::None), Action::Wait);
            assert_eq!(next.decide(150_000, None, &page(), false, &mut budget, Reply::None), Action::Probe);
        }
    }

    #[test]
    fn a_second_crash_after_publication_is_kept_but_a_timeout_is_not_repeated() {
        let mut recovery = Recovery::default();
        let mut first = incident("main", EXITED, 0);
        first.reloading = Some(1);
        recovery.push(first, None);
        let failure = RendererFailure { webview: "main".into(), kind: EXITED, at_ms: 5_000 };
        let mut page = page();
        page.document.1 += 1;
        recovery.record(&failure, &page, None);
        let next = recovery.queue.front_mut().unwrap();
        assert_eq!(next.document, page.document);
        assert_eq!(next.reloading, None);
        next.reloading = Some(60_001);
        page.document.1 += 1;
        page.ready = false;
        recovery.finish_failed(&page, 120_001).unwrap();
        recovery.record(&RendererFailure { kind: HUNG, at_ms: 121_001, ..failure }, &page, Some(120_000));
        assert!(recovery.queue.is_empty());
        let exit = RendererFailure { webview: "main".into(), kind: EXITED, at_ms: 122_001 };
        recovery.record(&exit, &page, Some(120_000));
        assert_eq!(recovery.queue.len(), 1);
        assert_eq!(recovery.queue[0].kind, EXITED);
        assert_eq!(recovery.queue[0].document, page.document);
    }

    #[test]
    fn a_dialog_reply_cannot_discard_a_recovered_page_or_change_the_next_window() {
        let mut recovery = Recovery::default();
        let target = incident("first", HUNG, 1);
        recovery.push(target.clone(), None);
        recovery.push(incident("second", HUNG, 2), None);
        let (send, answer) = mpsc::sync_channel(1);
        recovery.dialog = Some(Dialog { target, failed: false, losses: vec![Artifact], answer });
        recovery.finish(66_000, false);
        send.send(true).unwrap();
        recovery.poll_dialog(&WindowRegistry::new(), 70_000, &mut Vec::new());
        let second = recovery.queue.front().unwrap();
        assert_eq!(second.label, "second");
        assert!(second.approved.is_none());
    }

    #[test]
    fn the_browser_exit_affects_every_window_but_only_needs_one_dialog() {
        let mut recovery = Recovery::default();
        recovery.push(incident("main", EXITED, 10), None);
        recovery.browser_exited();
        recovery.browser_exited();
        assert!(recovery.queue.is_empty());
        assert!(recovery.take_browser_notice());
        recovery.browser_exited();
        assert!(!recovery.take_browser_notice());
        assert_eq!(REOPEN, "画面を表示できなくなりました。最後に保存した配置で mycmux を開き直します。");
    }
}
