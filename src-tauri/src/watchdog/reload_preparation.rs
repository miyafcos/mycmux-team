//! A fresh challenge for one shell document. The watchdog polls it without
//! blocking its sampling thread. Web tabs do not own drafts or window layouts.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, EventTarget, Listener, Manager};

const WAIT: Duration = Duration::from_secs(4);
pub(super) const NO_RECEIPT: &str = "最新の書きかけとタブの配置を確認できませんでした。";
pub(super) const NO_LAYOUT: &str = "最新のタブの配置を保存できませんでした。";
pub(super) const NO_DRAFT: &str = "このウィンドウには保存できていない書きかけがあります。再読み込みすると失われます。";

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Refusal {
    pub(super) message: &'static str,
    pub(super) layout: &'static str,
    pub(super) drafts: &'static str,
}

impl Refusal {
    fn unavailable(reason: &'static str) -> Self {
        Self { message: NO_RECEIPT, layout: reason, drafts: reason }
    }

    pub(super) fn expired(answered: bool) -> Self {
        Self::unavailable(if answered { "expired" } else { "no_response" })
    }
}

// Only retain fixed labels, even if a malformed reason accompanies a valid refusal.
#[derive(Clone, Copy)]
struct RefusalReason(&'static str);

impl<'de> Deserialize<'de> for RefusalReason {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = serde_json::Value::deserialize(deserializer)?;
        let known = ["restoring", "quitting", "preparing", "publish_failed",
            "persistence_blocked", "layout_changed", "drafts_changed", "failed"];
        Ok(Self(known.into_iter().find(|&key| value.as_str() == Some(key)).unwrap_or("unknown")))
    }
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    pub(super) layout: bool,
    pub(super) drafts: bool,
    layout_reason: Option<RefusalReason>,
    drafts_reason: Option<RefusalReason>,
}

impl Receipt {
    fn reasons(self) -> (&'static str, &'static str) {
        let reason = |ok, cause: Option<RefusalReason>| {
            if ok { "ok" } else { cause.map_or("unknown", |r| r.0) }
        };
        (reason(self.layout, self.layout_reason), reason(self.drafts, self.drafts_reason))
    }

    fn record(self, last: &mut Option<Self>) -> Option<Self> {
        // A revoked receipt stays revoked even if an older IPC arrives late.
        if last.is_some() && self.layout { return None; }
        last.replace(self)
    }

    fn check(mut self, page: &crate::window_registry::ReloadStatus, allow_draft_loss: bool) -> Result<bool, Refusal> {
        let reply = self;
        self.layout &= page.ready && page.has_layout && !page.moving;
        self.drafts &= page.losses.is_empty();
        self.permit(allow_draft_loss).map_err(|message| {
            // Keep the reason from the exact reply that failed the native checks.
            let (mut layout, mut drafts) = reply.reasons();
            if reply.layout && !self.layout {
                layout = if !page.ready { "not_ready" } else if !page.has_layout { "missing_layout" } else { "moving" };
            }
            if reply.drafts && !self.drafts { drafts = "pending_losses"; }
            Refusal { message, layout, drafts }
        })
    }

    /// Returns whether the operator explicitly accepted losing unsaved text.
    pub(super) fn permit(self, allow_draft_loss: bool) -> Result<bool, &'static str> {
        if !self.layout { return Err(NO_LAYOUT); }
        if !self.drafts && !allow_draft_loss { return Err(NO_DRAFT); }
        Ok(!self.drafts)
    }
}

pub(super) struct Preparation {
    app: AppHandle,
    listener: tauri::EventId,
    label: String,
    reply_event: String,
    navigating: bool,
    deadline: Instant,
    receipt: Arc<Mutex<Option<Receipt>>>,
    pub(super) document: (String, u64),
}

impl Preparation {
    pub(super) fn start(app: &AppHandle, label: &str, allow_draft_loss: bool) -> Result<Self, Refusal> {
        let document = app.try_state::<crate::AppState>()
            .and_then(|state| state.window_registry.reload_document(label)).ok_or_else(|| Refusal::unavailable("no_document"))?;
        let receipt = Arc::new(Mutex::new(None));
        let received = Arc::clone(&receipt);
        let reply = format!("mycmux://reload-reply-{}", uuid::Uuid::new_v4());
        let view_label = label.to_owned();
        let listener = app.listen_any(reply.clone(), move |event| {
            let Ok(next) = serde_json::from_str::<Receipt>(event.payload()) else { return };
            let previous = next.record(&mut received.lock().unwrap_or_else(|e| e.into_inner()));
            if !next.layout {
                let prior_success = previous.is_some_and(|r| r.layout && (r.drafts || allow_draft_loss));
                let (layout_reason, drafts_reason) = next.reasons();
                let revoked = layout_reason == "layout_changed" || drafts_reason == "drafts_changed";
                super::log_with_memory(format!(
                    "[watchdog] reload layout refused webview={view_label} prior_success={prior_success} revoked={revoked} layout_reason={layout_reason} drafts_reason={drafts_reason}"
                ));
            }
        });
        let preparation = Self {
            app: app.clone(), listener, receipt, document, deadline: Instant::now() + WAIT,
            label: label.to_owned(), reply_event: reply.clone(), navigating: false,
        };
        app.emit_to(EventTarget::Webview { label: label.to_owned() }, "mycmux://prepare-reload", serde_json::json!({
            "replyEvent": reply, "allowDraftLoss": allow_draft_loss
        })).map_err(|_| Refusal::unavailable("request_failed"))?;
        Ok(preparation)
    }

    // A late reply proves liveness even if the page could not save its layout.
    pub(super) fn response(&self) -> Option<bool> {
        if self.receipt.lock().unwrap_or_else(|e| e.into_inner()).is_some() { return Some(true); }
        (Instant::now() >= self.deadline).then_some(false)
    }

    pub(super) fn navigating(&mut self) { self.navigating = true; }

    pub(super) fn poll(&self, label: &str, allow_draft_loss: bool) -> Option<Result<bool, Refusal>> {
        let refuse = |reason| Some(Err(Refusal::unavailable(reason)));
        let Some(state) = self.app.try_state::<crate::AppState>() else { return refuse("state_unavailable"); };
        let registry = &state.window_registry;
        if Instant::now() >= self.deadline {
            return Some(Err(Refusal::expired(self.response() == Some(true))));
        }
        if registry.is_closing(label) || crate::commands::quit::is_quitting(&self.app) {
            return refuse("quitting");
        }
        let receipt = (*self.receipt.lock().unwrap_or_else(|e| e.into_inner()))?;
        let Some(page) = registry.reload_status(label).filter(|page| page.document == self.document)
            else { return refuse("document_changed") };
        Some(receipt.check(&page, allow_draft_loss))
    }
}

impl Drop for Preparation {
    fn drop(&mut self) {
        self.app.unlisten(self.listener);
        if !self.navigating {
            let _ = self.app.emit_to(EventTarget::Webview { label: self.label.clone() },
                "mycmux://cancel-reload", &self.reply_event);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_live_reply_cannot_override_a_missing_layout_or_new_unsaved_input() {
        let mut page = crate::window_registry::ReloadStatus {
            document: ("test".into(), 1), started_ms: 0, ready: true,
            has_layout: true, moving: false, losses: vec![],
        };
        let saved = Receipt { layout: true, drafts: true, ..Receipt::default() };
        assert_eq!(saved.check(&page, false), Ok(false));
        page.losses.push(crate::window_registry::ReloadLoss::Trial);
        assert_eq!(saved.check(&page, false), Err(Refusal {
            message: NO_DRAFT, layout: "ok", drafts: "pending_losses",
        }));
        assert_eq!(saved.check(&page, true), Ok(true));
        page.moving = true;
        assert_eq!(saved.check(&page, true), Err(Refusal {
            message: NO_LAYOUT, layout: "moving", drafts: "pending_losses",
        }));
        page.moving = false;
        page.has_layout = false;
        assert_eq!(saved.check(&page, true), Err(Refusal {
            message: NO_LAYOUT, layout: "missing_layout", drafts: "pending_losses",
        }));
        page.losses.clear();
        page.ready = false;
        assert_eq!(saved.check(&page, false), Err(Refusal {
            message: NO_LAYOUT, layout: "not_ready", drafts: "ok",
        }));
    }

    #[test]
    fn a_layout_refusal_records_only_a_known_reason() {
        for reason in ["restoring", "quitting", "preparing", "publish_failed",
            "persistence_blocked", "layout_changed", "drafts_changed", "failed"] {
            let reply: Receipt = serde_json::from_value(serde_json::json!({
                "layout":false, "drafts":false, "layoutReason":reason, "draftsReason":"failed"
            })).unwrap();
            assert_eq!(reply.reasons(), (reason, "failed"));
            assert_eq!(reply.permit(true), Err(NO_LAYOUT));
        }
        assert_eq!(Refusal::expired(true).layout, "expired");
        let layout_only: Receipt = serde_json::from_value(serde_json::json!({
            "layout":false, "drafts":true, "layoutReason":"publish_failed"
        })).unwrap();
        assert_eq!(layout_only.reasons(), ("publish_failed", "ok"));
        let drafts_only: Receipt = serde_json::from_value(serde_json::json!({
            "layout":true, "drafts":false, "draftsReason":"failed"
        })).unwrap();
        assert_eq!(drafts_only.reasons(), ("ok", "failed"));
        let unknown: Receipt = serde_json::from_value(serde_json::json!({
            "layout":false, "drafts":false, "layoutReason":"some untrusted text", "draftsReason":{"body":"private"}
        })).unwrap();
        assert_eq!(unknown.reasons(), ("unknown", "unknown"));
        assert_eq!(unknown.permit(true), Err(NO_LAYOUT));
    }

    #[test]
    fn late_success_cannot_replace_a_revocation_or_its_cause() {
        let saved = Receipt { layout: true, drafts: true, ..Receipt::default() };
        for mut last in [None, Some(saved)] {
            let revoke: Receipt = serde_json::from_value(serde_json::json!({
                "layout":false, "drafts":false, "draftsReason":"drafts_changed"
            })).unwrap();
            let had_success = last.is_some();
            assert_eq!(revoke.record(&mut last).is_some(), had_success);
            assert!(saved.record(&mut last).is_none());
            let final_reply = last.unwrap();
            assert_eq!(final_reply.permit(false), Err(NO_LAYOUT));
            assert_eq!(final_reply.permit(true), Err(NO_LAYOUT));
            assert_eq!(final_reply.reasons(), ("unknown", "drafts_changed"));
        }
    }

    #[test]
    fn only_an_explicit_manual_choice_can_discard_an_unacknowledged_draft() {
        let old_copy = Receipt { drafts: false, layout: true, ..Receipt::default() };
        assert_eq!(old_copy.permit(false), Err(NO_DRAFT));
        assert_eq!(old_copy.permit(true), Ok(true));
        for allow_loss in [false, true] {
            assert_eq!(Receipt { drafts: true, layout: false, ..Receipt::default() }.permit(allow_loss), Err(NO_LAYOUT));
            assert_eq!(Receipt { drafts: true, layout: true, ..Receipt::default() }.permit(allow_loss), Ok(false));
        }
    }
}
