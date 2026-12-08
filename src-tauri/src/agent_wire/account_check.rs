//! Compare the dedicated Codex home's sign-in with the default Codex account.
//!
//! The dedicated home is asked through the official app-server (`account/read`).
//! The default account is the name the existing account list already reads from
//! the default Codex home; no token is read, kept or copied here.
use super::Coordinator;
use serde_json::Value;
use uuid::Uuid;

const UNVERIFIED: &str = "trial_account_unverified";

/// Whether `compare` needs the default account's name for this reply. A home
/// that needs no OpenAI sign-in, or is signed out, is decided without it.
pub(super) fn needs_default(reply: &Value) -> bool {
    reply["account"]["type"] == "chatgpt"
}

/// Compare `account/read` from the dedicated home with the default account.
pub(super) fn compare(reply: &Value, default_email: Option<&str>) -> Result<(), &'static str> {
    let requires = reply.get("requiresOpenaiAuth").and_then(Value::as_bool).ok_or(UNVERIFIED)?;
    let account = reply.get("account").ok_or(UNVERIFIED)?;
    if account.is_null() {
        // A provider that needs no OpenAI sign-in uses no Codex account, so it
        // cannot mix two accounts' conversations.
        return if requires { Err("trial_home_login_required") } else { Ok(()) };
    }
    match account.get("type").and_then(Value::as_str) {
        Some("chatgpt") => {
            let normal = |email: &str| email.trim().to_lowercase();
            let home = account.get("email").and_then(Value::as_str).map(normal)
                .filter(|email| !email.is_empty()).ok_or(UNVERIFIED)?;
            let default = default_email.map(normal).filter(|email| !email.is_empty()).ok_or(UNVERIFIED)?;
            if home == default { Ok(()) } else { Err("trial_account_mismatch") }
        }
        Some(_) => Err("trial_account_mismatch"),
        None => Err(UNVERIFIED),
    }
}

/// The default Codex home's signed-in name, as the account list reads it.
pub(super) fn default_codex_email() -> Option<String> {
    use crate::cli_accounts::codex::{read_live_identity, CodexPaths};
    let login = read_live_identity(&CodexPaths::resolve().ok()?);
    if !login.present || login.error.is_some() { return None; }
    login.email
}

/// The ledger's account generation and hold when a comparison began.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Checked { account: Uuid, uncertain: bool, verified: bool }

impl Checked {
    pub(super) fn of(data: &super::store::Data) -> Self {
        Self { account: data.account, uncertain: data.account_switch_uncertain, verified: data.verified_account }
    }

    /// New conversations may start without asking the dedicated home again.
    pub(super) fn confirmed(&self) -> bool { self.verified && !self.uncertain }
}

impl Coordinator {
    pub(super) fn account_snapshot(&self) -> Result<Checked, &'static str> {
        let state = self.lock();
        Ok(Checked::of(state.store.as_ref().ok_or("trial_store_unavailable")?.view()?))
    }

    /// Record the result of one comparison in the trial ledger.
    #[cfg(test)]
    pub(super) fn apply_account_check(&self, outcome: Result<(), &'static str>) -> Result<(), String> {
        let before = self.account_snapshot()?;
        self.apply_account_check_since(before, outcome)
    }

    /// A match confirms the account. After an unknown switch it also starts a
    /// new account generation, so drafts from before stay hidden. A mismatch,
    /// a signed-out home or an unreadable name keeps the hold, and withdraws a
    /// confirmation from an earlier start so the next start asks again. A
    /// switch that finished while the comparison ran makes the result stale.
    pub(super) fn apply_account_check_since(
        &self, before: Checked, outcome: Result<(), &'static str>,
    ) -> Result<(), String> {
        let mut state = self.lock();
        if state.lifecycle.is_some() || state.close.is_some() { return Err("trial_lifecycle_busy".into()); }
        let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
        store.edit(|data| {
            if Checked::of(data) != before {
                return Err("trial_account_switch_unconfirmed");
            }
            match outcome {
                Ok(()) => data.confirm_account(),
                Err(_) => data.verified_account = false,
            }
            Ok(())
        })?;
        state.direct.invalidate_history();
        outcome.map_err(str::to_owned)
    }
}

#[cfg(test)]
mod tests {
    use super::super::placement::Place;
    use super::super::store::Conversation;
    use super::super::Trial;
    use super::*;
    use serde_json::json;
    use uuid::Uuid;

    /// A ledger left by a Codex switch that ended without a known result,
    /// read again by the next start of the app.
    fn restarted_after_unknown_switch() -> (tempfile::TempDir, Coordinator, Uuid, Uuid) {
        let runtime = tempfile::tempdir().unwrap();
        std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
        let tab = Uuid::new_v4();
        let old_account = {
            let coordinator = Coordinator::from_boot(&Trial::read_at_startup(Ok(runtime.path().to_owned()))).unwrap();
            let mut state = coordinator.lock();
            let account = state.store.as_mut().unwrap().edit(|data| {
                data.verified_account = true;
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(),
                    place: Place { workspace_id: "sample-workspace".into(), pane_id: "sample-pane".into() },
                    cwd: "/fixture".into(), preferences: Default::default(), thread: Some(Uuid::new_v4()),
                    draft: "kept draft".into(), account: data.account, archived: false,
                });
                data.account_switch_uncertain = true;
                Ok(data.account)
            }).unwrap();
            account
        };
        let coordinator = Coordinator::from_boot(&Trial::read_at_startup(Ok(runtime.path().to_owned()))).unwrap();
        assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().visible_account().is_none());
        (runtime, coordinator, tab, old_account)
    }

    fn signed_in(email: &str) -> Value {
        json!({"account":{"type":"chatgpt","email":email,"planType":"plus"},"requiresOpenaiAuth":true})
    }

    #[test]
    fn c2i_r3_001_matching_homes_lower_the_unknown_switch_and_allow_a_new_conversation() {
        let (_runtime, coordinator, tab, old_account) = restarted_after_unknown_switch();
        let checked = compare(&signed_in("Sample.User@Example.test"), Some("sample.user@example.test"));
        coordinator.apply_account_check(checked).expect("the same account in both homes is confirmed");
        let state = coordinator.lock();
        let data = state.store.as_ref().unwrap().view().unwrap();
        assert!(data.verified_account);
        assert!(!data.account_switch_uncertain);
        // A new account generation: the conversation from before the unknown
        // switch stays hidden, its draft is kept.
        assert_eq!(data.visible_account(), Some(data.account));
        assert_ne!(data.account, old_account);
        assert_eq!(data.conversations[&tab].account, old_account);
        assert_eq!(data.conversations[&tab].draft, "kept draft");
        assert!(data.child.is_none(), "a new conversation may now spawn the shared child");
    }

    #[test]
    fn c2i_r3_001_a_different_or_missing_sign_in_keeps_the_hold() {
        let (_runtime, coordinator, _tab, old_account) = restarted_after_unknown_switch();
        for (reply, default, code) in [
            (signed_in("other@example.test"), Some("sample.user@example.test"), "trial_account_mismatch"),
            (json!({"account":{"type":"apiKey"},"requiresOpenaiAuth":true}), Some("sample.user@example.test"), "trial_account_mismatch"),
            (json!({"account":null,"requiresOpenaiAuth":true}), Some("sample.user@example.test"), "trial_home_login_required"),
            (signed_in("sample.user@example.test"), None, "trial_account_unverified"),
            (json!({"account":{"type":"chatgpt","email":null,"planType":"plus"},"requiresOpenaiAuth":true}),
                Some("sample.user@example.test"), "trial_account_unverified"),
            (json!({"unexpected":true}), Some("sample.user@example.test"), "trial_account_unverified"),
        ] {
            let checked = compare(&reply, default);
            assert_eq!(coordinator.apply_account_check(checked).err().as_deref(), Some(code), "{reply}");
            let state = coordinator.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            assert!(data.account_switch_uncertain && data.visible_account().is_none());
            assert_eq!(data.account, old_account);
        }
    }

    #[test]
    fn c2i_r3_001_a_home_without_an_openai_sign_in_is_not_an_account_mismatch() {
        // A dedicated home configured for a provider that needs no OpenAI
        // sign-in (the local fixed-response check) uses no Codex account.
        let reply = json!({"account":null,"requiresOpenaiAuth":false});
        assert_eq!(compare(&reply, Some("sample.user@example.test")), Ok(()));
        assert_eq!(compare(&reply, None), Ok(()));
    }
}
