//! Check the sign-in reported by the shared Codex app-server. The only persisted
//! result is whether this generation can start conversations.
use super::Coordinator;
use serde_json::Value;
use uuid::Uuid;

const UNVERIFIED: &str = "trial_account_unverified";

/// Read only the authentication requirement and the account type. An account
/// can be signed in without reporting an email address.
pub(super) fn check(reply: &Value) -> Result<(), &'static str> {
    let requires = reply.get("requiresOpenaiAuth").and_then(Value::as_bool).ok_or(UNVERIFIED)?;
    let account = reply.get("account").ok_or(UNVERIFIED)?;
    if account.is_null() {
        return if requires { Err("trial_login_required") } else { Ok(()) };
    }
    match account.get("type").and_then(Value::as_str) {
        Some(kind) if !kind.is_empty() => Ok(()),
        _ => Err(UNVERIFIED),
    }
}

/// The ledger's generation and hold when the request began.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct Checked { account: Uuid, uncertain: bool, verified: bool }

impl Checked {
    pub(super) fn of(data: &super::store::Data) -> Self {
        Self { account: data.accounts.codex.account, uncertain: data.accounts.codex.switch_uncertain, verified: data.accounts.codex.verified }
    }

    /// A confirmed child can serve another conversation without another request.
    pub(super) fn confirmed(&self) -> bool { self.verified && !self.uncertain }
}

impl Coordinator {
    pub(super) fn account_snapshot(&self) -> Result<Checked, &'static str> {
        let state = self.lock();
        Ok(Checked::of(state.store.as_ref().ok_or("trial_store_unavailable")?.view()?))
    }

    /// Record one account/read result in the trial ledger.
    #[cfg(test)]
    pub(super) fn apply_account_check(&self, outcome: Result<(), &'static str>) -> Result<(), String> {
        let before = self.account_snapshot()?;
        self.record_account_check_since(before, outcome.is_ok())?;
        outcome.map_err(str::to_owned)
    }

    /// Confirmation after an uncertain switch advances the writer generation.
    /// A negative result revokes confirmation and preserves an outstanding hold.
    /// Ignore an old reply if the account changed while the request was in flight.
    pub(super) fn record_account_check_since(
        &self, before: Checked, confirmed: bool,
    ) -> Result<(), String> {
        let mut state = self.lock();
        if state.lifecycle.is_some() || state.close.is_some() { return Err(state.busy().into()); }
        let store = state.store.as_mut().ok_or("trial_store_unavailable")?;
        store.edit(|data| {
            if Checked::of(data) != before {
                return Err("trial_account_switch_unconfirmed");
            }
            if confirmed {
                data.confirm_account();
            } else {
                data.accounts.codex.verified = false;
            }
            Ok(())
        })?;
        state.direct.invalidate_history();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::placement::Place;
    use super::super::slots::{AgentKind, SessionId};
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
                data.accounts.codex.verified = true;
                data.conversations.insert(tab, Conversation {
                    tab, allocation: Uuid::new_v4(), codex_home: None,
                    place: Place { workspace_id: "sample-workspace".into(), pane_id: "sample-pane".into() },
                    cwd: "/fixture".into(), preferences: Default::default(), agent: AgentKind::Codex, session: Some(SessionId::Codex(Uuid::new_v4())),
                    draft: "kept draft".into(), account: data.accounts.codex.account, archived: false,
                });
                data.accounts.codex.switch_uncertain = true;
                Ok(data.accounts.codex.account)
            }).unwrap();
            account
        };
        let coordinator = Coordinator::from_boot(&Trial::read_at_startup(Ok(runtime.path().to_owned()))).unwrap();
        assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().active_account(AgentKind::Codex).is_none());
        (runtime, coordinator, tab, old_account)
    }

    #[test]
    fn a_confirmed_child_releases_the_hold_without_rebinding_saved_conversations() {
        let (_runtime, coordinator, tab, old_account) = restarted_after_unknown_switch();
        let reply = json!({"account":{"type":"chatgpt","email":null,"planType":"plus"},"requiresOpenaiAuth":true});
        coordinator.apply_account_check(check(&reply)).unwrap();
        let state = coordinator.lock();
        let data = state.store.as_ref().unwrap().view().unwrap();
        assert!(data.accounts.codex.verified && !data.accounts.codex.switch_uncertain);
        assert_eq!(data.active_account(AgentKind::Codex), Some(data.accounts.codex.account));
        assert_ne!(data.accounts.codex.account, old_account);
        assert_eq!(data.conversations[&tab].account, old_account);
        assert_eq!(data.conversations[&tab].draft, "kept draft");
        assert!(data.codex_child().is_none());
    }

    // Unknown: the reply does not say who is signed in. A new account type does say it (recovery5 below).
    #[test]
    fn a_missing_or_unknown_sign_in_preserves_the_switch_hold() {
        let (_runtime, coordinator, tab, old_account) = restarted_after_unknown_switch();
        for (reply, code) in [
            (json!({"account":null,"requiresOpenaiAuth":true}), "trial_login_required"),
            (json!({"account":{"type":""},"requiresOpenaiAuth":true}), UNVERIFIED),
            (json!({"unexpected":true}), UNVERIFIED),
        ] {
            assert_eq!(coordinator.apply_account_check(check(&reply)).err().as_deref(), Some(code));
            let state = coordinator.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            assert!(data.accounts.codex.switch_uncertain && data.active_account(AgentKind::Codex).is_none());
            assert!(!data.accounts.codex.verified);
            assert_eq!(data.accounts.codex.account, old_account);
            assert_eq!(data.conversations[&tab].draft, "kept draft");
        }
    }

    #[test]
    fn recovery5_login_accepts_new_nonempty_types_but_not_an_unreadable_shape() {
        for requires in [true, false] {
            assert_eq!(check(&json!({"requiresOpenaiAuth":requires,"account":{"type":"futureLogin"}})), Ok(()));
            for account in [json!([]), json!("type"), json!({}), json!({"type":false}), json!({"type":""})] {
                assert_eq!(check(&json!({"requiresOpenaiAuth":requires,"account":account})), Err(UNVERIFIED));
            }
        }
    }

    #[test]
    fn samehome_login_accepts_the_official_account_types_without_comparing_addresses() {
        for account in [
            json!({"type":"chatgpt","email":null,"planType":"plus"}),
            json!({"type":"chatgpt","email":"someone@example.test","planType":"free"}),
            json!({"type":"apiKey"}),
            json!({"type":"amazonBedrock"}),
            json!({"type":"gcp"}),
        ] {
            let reply = json!({"account":account, "requiresOpenaiAuth":true});
            assert_eq!(check(&reply), Ok(()), "{}", account["type"]);
        }
    }

    #[test]
    fn samehome_login_distinguishes_anonymous_signed_out_and_malformed() {
        let local = json!({"account":null,"requiresOpenaiAuth":false});
        let missing = json!({"account":null,"requiresOpenaiAuth":true});
        assert_eq!(check(&local), Ok(()));
        assert_eq!(check(&missing), Err("trial_login_required"));
        for invalid in [
            Value::Null, json!({}), json!({"requiresOpenaiAuth":true}),
            json!({"account":null,"requiresOpenaiAuth":"false"}),
            json!({"account":{"type":"apiKey"}}),
            json!({"account":false,"requiresOpenaiAuth":false}),
            json!({"account":{"type":""},"requiresOpenaiAuth":false}),
            json!({"account":{"type":3},"requiresOpenaiAuth":true}),
        ] {
            assert_eq!(check(&invalid), Err("trial_account_unverified"), "{invalid}");
        }
    }

    #[test]
    fn c2i_r3_001_a_home_without_an_openai_sign_in_is_not_an_account_mismatch() {
        // A home configured for a provider that needs no OpenAI sign-in (the local fixed-response
        // check) uses no Codex account.
        let reply = json!({"account":null,"requiresOpenaiAuth":false});
        assert_eq!(check(&reply), Ok(()));
    }

    #[test]
    fn samehome_login_non_chatgpt_account_releases_a_switch_hold_and_keeps_the_draft() {
        let (_runtime, coordinator, tab, old_account) = restarted_after_unknown_switch();
        let reply = json!({"account":{"type":"apiKey"},"requiresOpenaiAuth":true});
        coordinator.apply_account_check(check(&reply)).unwrap();
        let state = coordinator.lock();
        let data = state.store.as_ref().unwrap().view().unwrap();
        assert!(data.accounts.codex.verified && !data.accounts.codex.switch_uncertain);
        assert_ne!(data.accounts.codex.account, old_account);
        assert_eq!(data.conversations[&tab].draft, "kept draft");
        assert_eq!(data.start_refusal(AgentKind::Codex), None);
    }
}
