//! A fresh challenge for one shell document. The watchdog polls it without
//! blocking its sampling thread. Web tabs do not own drafts or window layouts.

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Emitter, EventTarget, Listener, Manager};

const WAIT: Duration = Duration::from_secs(4);
pub(super) const NO_RECEIPT: &str = "最新の書きかけとタブの配置を確認できませんでした。";
const NO_LAYOUT: &str = "最新のタブの配置を保存できませんでした。";
pub(super) const NO_DRAFT: &str = "このウィンドウには保存できていない書きかけがあります。再読み込みすると失われます。";

#[derive(Clone, Copy, Deserialize)]
pub(super) struct Receipt {
    pub(super) layout: bool,
    pub(super) drafts: bool,
}

impl Receipt {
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
    document: (String, u64),
}

impl Preparation {
    pub(super) fn start(app: &AppHandle, label: &str, allow_draft_loss: bool) -> Result<Self, &'static str> {
        let document = app.try_state::<crate::AppState>()
            .and_then(|state| state.window_registry.reload_document(label)).ok_or(NO_RECEIPT)?;
        let receipt = Arc::new(Mutex::new(None));
        let received = Arc::clone(&receipt);
        let reply = format!("mycmux://reload-reply-{}", uuid::Uuid::new_v4());
        let listener = app.listen_any(reply.clone(), move |event| {
            let next = serde_json::from_str::<Receipt>(event.payload()).ok();
            let mut last = received.lock().unwrap_or_else(|e| e.into_inner());
            // A revoked receipt stays revoked even if an older IPC arrives late.
            if last.is_none() || next.is_some_and(|ack| !ack.layout) { *last = next; }
        });
        let preparation = Self {
            app: app.clone(), listener, receipt, document, deadline: Instant::now() + WAIT,
            label: label.to_owned(), reply_event: reply.clone(), navigating: false,
        };
        app.emit_to(EventTarget::Webview { label: label.to_owned() }, "mycmux://prepare-reload", serde_json::json!({
            "replyEvent": reply, "allowDraftLoss": allow_draft_loss
        })).map_err(|_| NO_RECEIPT)?;
        Ok(preparation)
    }

    pub(super) fn navigating(&mut self) { self.navigating = true; }

    pub(super) fn poll(&self, label: &str, allow_draft_loss: bool) -> Option<Result<bool, &'static str>> {
        let Some(state) = self.app.try_state::<crate::AppState>() else { return Some(Err(NO_RECEIPT)); };
        let registry = &state.window_registry;
        if Instant::now() >= self.deadline || registry.is_closing(label) || crate::commands::quit::is_quitting(&self.app)
            || registry.reload_document(label).as_ref() != Some(&self.document)
        {
            return Some(Err(NO_RECEIPT));
        }
        let mut receipt = (*self.receipt.lock().unwrap_or_else(|e| e.into_inner()))?;
        receipt.drafts &= !registry.reload_drafts.has_unsaved(label);
        Some(receipt.permit(allow_draft_loss))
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
    fn only_an_explicit_manual_choice_can_discard_an_unacknowledged_draft() {
        let old_copy = Receipt { drafts: false, layout: true };
        assert_eq!(old_copy.permit(false), Err(NO_DRAFT));
        assert_eq!(old_copy.permit(true), Ok(true));
        for allow_loss in [false, true] {
            assert_eq!(Receipt { drafts: true, layout: false }.permit(allow_loss), Err(NO_LAYOUT));
            assert_eq!(Receipt { drafts: true, layout: true }.permit(allow_loss), Ok(false));
        }
    }
}
