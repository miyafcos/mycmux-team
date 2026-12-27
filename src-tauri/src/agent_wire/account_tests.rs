//! C3g: accounts by agent (DESIGN-C3 §3.1). A switch of one agent leaves the others' conversations,
//! children and starts alone.
use super::placement::Place;
use super::slots::{AgentKind, ChildSlot, SessionId, SlotKey};
use super::store::{self, AccountState, ChildIntent, Conversation, Phase};
use super::{Coordinator, Lifecycle, SwitchOutcome, Trial, STOP_UNCONFIRMED};
use uuid::Uuid;

fn fresh_runtime() -> tempfile::TempDir {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    runtime
}

fn boot_at(runtime: &tempfile::TempDir) -> Coordinator {
    Coordinator::from_boot(&Trial::read_at_startup(Ok(runtime.path().to_owned()))).unwrap()
}

fn conversation(agent: AgentKind, account: Uuid, archived: bool) -> Conversation {
    let session = match agent {
        AgentKind::Codex => SessionId::Codex(Uuid::new_v4()),
        AgentKind::Gemini | AgentKind::Grok => SessionId::Acp(format!("session-{}", Uuid::new_v4())),
        AgentKind::Claude | AgentKind::ClaudeCodex => SessionId::Claude(format!("session-{}", Uuid::new_v4())),
    };
    Conversation {
        codex_home: None,
        tab: Uuid::new_v4(), allocation: Uuid::new_v4(),
        place: Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-pane".into() },
        cwd: "fixture-cwd".into(), preferences: Default::default(), agent, session: Some(session),
        draft: String::new(), account, archived,
    }
}

/// One conversation of each agent, closed in the main window in this order.
fn closed_conversations(coordinator: &Coordinator) -> Vec<(AgentKind, Uuid)> {
    let mut state = coordinator.lock();
    state.store.as_mut().unwrap().edit(|data| {
        let mut rows = Vec::new();
        for agent in AgentKind::ALL {
            let row = conversation(agent, data.accounts.get(agent).account, true);
            let order = data.next_close_order()?;
            data.closed_tabs.insert(row.tab, store::ClosedTab { display: None, window: "main".into(), tab: row.tab, order });
            rows.push((agent, row.tab));
            data.conversations.insert(row.tab, row);
        }
        Ok(rows)
    }).unwrap()
}

fn accounts(coordinator: &Coordinator) -> store::Accounts {
    coordinator.lock().store.as_ref().unwrap().view().unwrap().accounts.clone()
}

fn switch(coordinator: &Coordinator, agent: AgentKind, result: Result<&'static str, String>) -> Result<&'static str, String> {
    let mut lease = Lifecycle::acquire_for(coordinator, Some(agent)).unwrap();
    lease.record_switch_intent().unwrap();
    lease.finish_switch(result, |_| {})
}

// The child's login may change. The user's tabs and session ids belong to the
// profile, including records written before accounts stopped hiding tabs.
fn check_switch_back(agent: AgentKind) {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    let mut row = conversation(agent, accounts(&coordinator).get(agent).account, false);
    row.draft = "not submitted".into();
    let tab = row.tab;
    let placement = {
        let mut state = coordinator.lock();
        state.placements.accept(&crate::window_registry::WindowFragment {
            window_label: "main".into(),
            workspaces: vec![serde_json::json!({"id":row.place.workspace_id,
                "panes":[{"pane_id":row.place.pane_id,"tabs":[]}]} )],
            ..Default::default()
        }, "", 0);
        state.store.as_mut().unwrap().edit(|data| {
            data.conversations.insert(tab, row.clone());
            Ok(())
        }).unwrap();
        state.placements.reference("main", "", 0, coordinator.generation()).unwrap()
    };
    let tabs = || coordinator.project_tabs("main", placement).unwrap();
    let original = tabs();
    assert_eq!(original.len(), 1);
    for (login, draft) in [("B", "saved in B"), ("A", "saved in A")] {
        switch(&coordinator, agent, Ok(login)).unwrap();
        assert_eq!(tabs(), original, "{agent:?} at {login}");
        let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
        assert_eq!(status["draft"], row.draft);
        assert_eq!(status["hasHistory"], true);
        assert_eq!(status["activity"], "stopped");
        coordinator.save_draft("main", placement, tab, draft.into()).unwrap();
        row.draft = draft.into();
        let state = coordinator.lock();
        let stored = &state.store.as_ref().unwrap().view().unwrap().conversations[&tab];
        assert_eq!((&stored.session, stored.allocation, &stored.draft), (&row.session, row.allocation, &row.draft));
    }
}

#[test]
fn samehome_codex_switch_back_keeps_tab_session_and_draft() { check_switch_back(AgentKind::Codex); }
#[test]
fn samehome_claude_switch_back_keeps_tab_session_and_draft() { check_switch_back(AgentKind::Claude); }
#[test]
fn samehome_gemini_switch_back_keeps_tab_session_and_draft() { check_switch_back(AgentKind::Gemini); }
#[test]
fn samehome_grok_switch_back_keeps_tab_session_and_draft() { check_switch_back(AgentKind::Grok); }

#[test]
fn samehome_closed_history_survives_uncertainty_crashes_and_old_generations() {
    for agent in AgentKind::ALL {
        let runtime = fresh_runtime();
        let coordinator = boot_at(&runtime);
        let mut row = conversation(agent, Uuid::new_v4(), true);
        row.draft = "before switch".into();
        let tab = row.tab;
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            let order = data.next_close_order()?;
            data.closed_tabs.insert(tab, store::ClosedTab { display: None, window: "main".into(), tab, order });
            data.conversations.insert(tab, row.clone());
            Ok(())
        }).unwrap();
        let check = |c: &Coordinator| {
            let state = c.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            assert_eq!(data.closed_head().map(|h| h.tab), Some(tab), "{agent:?}");
            assert_eq!(data.conversations[&tab].session, row.session);
            assert_eq!(data.conversations[&tab].draft, row.draft);
        };
        check(&coordinator);
        let failure = crate::cli_accounts::ERR_RESTORE_FAILED.to_owned();
        assert_eq!(switch(&coordinator, agent, Err(failure.clone())), Err(failure));
        check(&coordinator);
        let mut lease = Lifecycle::acquire_for(&coordinator, Some(agent)).unwrap();
        lease.record_switch_intent().unwrap();
        drop(lease);
        drop(coordinator);
        check(&boot_at(&runtime));
    }
}

#[test]
fn c3g_a_switch_retires_only_the_affected_writer_and_preserves_closed_order() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    let rows = closed_conversations(&coordinator);
    let before = accounts(&coordinator);
    let head = || coordinator.lock().store.as_ref().unwrap().view().unwrap().closed_head().map(|row| row.tab);
    // The newest closed tab stays the newest across both switches.
    let newest = rows.last().unwrap().1;
    assert_eq!(head(), Some(newest));
    switch(&coordinator, AgentKind::Codex, Ok("switched")).unwrap();
    let after = accounts(&coordinator);
    assert_ne!(after.codex.account, before.codex.account);
    assert_eq!((&after.gemini, &after.grok, &after.claude), (&before.gemini, &before.grok, &before.claude));
    let data = coordinator.lock().store.as_ref().unwrap().view().unwrap().clone();
    for (agent, tab) in &rows {
        let row = &data.conversations[tab];
        assert_eq!(Some(row.account) == data.active_account(*agent), *agent != AgentKind::Codex, "{agent:?}");
    }
    switch(&coordinator, AgentKind::Claude, Ok("switched")).unwrap();
    assert_eq!(head(), Some(newest));
    assert_eq!(accounts(&coordinator).codex, after.codex);
}

#[test]
fn c3g_an_unknown_switch_result_starts_a_new_generation_only_codex_keeps_the_mark() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    for agent in [AgentKind::Claude, AgentKind::Grok, AgentKind::Codex] {
        let before = accounts(&coordinator);
        let mut lease = Lifecycle::acquire_for(&coordinator, Some(agent)).unwrap();
        lease.record_switch_intent().unwrap();
        // During a switch the old writer is retired and a new one cannot start yet.
        {
            let state = coordinator.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            assert_eq!(data.active_account(agent), None);
            assert_eq!(data.start_refusal(agent), Some("trial_account_switch_unconfirmed"));
        }
        let failure = crate::cli_accounts::ERR_RESTORE_FAILED.to_owned();
        assert_eq!(lease.finish_switch(Err::<(), _>(failure.clone()), |_| {}), Err(failure));
        drop(lease);
        let after = accounts(&coordinator);
        let state = after.get(agent);
        assert_ne!(state.account, before.get(agent).account);
        assert_eq!(state.switch_uncertain, agent == AgentKind::Codex, "{agent:?}");
        let data = coordinator.lock().store.as_ref().unwrap().view().unwrap().clone();
        if agent != AgentKind::Codex {
            assert_eq!(data.active_account(agent), Some(state.account));
            assert_eq!(data.start_refusal(agent), None, "{agent:?} starts with its new generation");
        }
        for other in AgentKind::ALL.into_iter().filter(|other| *other != agent) {
            assert_eq!(after.get(other), before.get(other));
        }
    }
}

#[test]
fn c3g_a_switch_that_changed_nothing_keeps_the_generation_for_every_agent() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    for agent in [AgentKind::Codex, AgentKind::Claude, AgentKind::Grok] {
        let before = accounts(&coordinator);
        let refused = crate::cli_accounts::ERR_PROFILE_NOT_FOUND.to_owned();
        assert_eq!(switch(&coordinator, agent, Err(refused.clone())), Err(refused));
        assert_eq!(accounts(&coordinator), before, "{agent:?}");
    }
    let before = accounts(&coordinator);
    let mut lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Gemini)).unwrap();
    lease.record_switch_intent().unwrap();
    let rolled_back = crate::cli_accounts::gemini::ERR_GEMINI_SWITCH_ROLLED_BACK.to_owned();
    assert_eq!(lease.finish_switch_as(Err::<(), _>(rolled_back.clone()), SwitchOutcome::Unchanged, |_| {}), Err(rolled_back));
    drop(lease);
    assert_eq!(accounts(&coordinator), before);
}

#[test]
fn c3g_gemini_switch_results_are_sorted_by_whether_agy_s_sign_in_may_have_changed() {
    use crate::cli_accounts::gemini::{GeminiProfile, GeminiSwitchResult};
    let result = |backup: &str| -> Result<GeminiSwitchResult, String> {
        Ok(GeminiSwitchResult {
            profile: GeminiProfile {
                id: "sample-profile".into(), label: "Sample".into(), email: "sample@example.test".into(),
                identity_key: "sample@example.test".into(), captured_at: "2026-12-05T00:00:00Z".into(),
                last_switched_at: None,
            },
            backup_dir: backup.into(),
        })
    };
    assert_eq!(SwitchOutcome::of_gemini(&result("")), SwitchOutcome::Unchanged);
    assert_eq!(SwitchOutcome::of_gemini(&result("C:\\fixture\\backup")), SwitchOutcome::Changed);
    for unchanged in [
        crate::cli_accounts::ERR_ACCOUNTS_UNAVAILABLE, crate::cli_accounts::ERR_PROFILE_NOT_FOUND,
        crate::cli_accounts::ERR_SNAPSHOT_INVALID, crate::cli_accounts::ERR_SNAPSHOT_UNAVAILABLE,
        crate::cli_accounts::ERR_REGISTRY_SAVE_FAILED, crate::cli_accounts::ERR_BACKUP_FAILED,
        crate::cli_accounts::gemini::ERR_GEMINI_IDENTITY_INVALID, crate::cli_accounts::gemini::ERR_GEMINI_CREDENTIAL_UNREADABLE,
        crate::cli_accounts::gemini::ERR_GEMINI_UNSUPPORTED, crate::cli_accounts::gemini::ERR_GEMINI_SWITCH_ROLLED_BACK,
    ] {
        assert_eq!(SwitchOutcome::of_gemini(&Err(unchanged.into())), SwitchOutcome::Unchanged, "{unchanged}");
    }
    for unknown in [crate::cli_accounts::ERR_RESTORE_FAILED, "something new"] {
        assert_eq!(SwitchOutcome::of_gemini(&Err(unknown.into())), SwitchOutcome::Unknown, "{unknown}");
    }
}

#[test]
fn c3g_a_switch_mycmux_did_not_see_finish_counts_as_done_at_the_next_start_except_codex_s() {
    let runtime = fresh_runtime();
    let before = {
        let coordinator = boot_at(&runtime);
        for agent in [AgentKind::Grok, AgentKind::Codex] {
            let mut lease = Lifecycle::acquire_for(&coordinator, Some(agent)).unwrap();
            lease.record_switch_intent().unwrap();
            // mycmux ends here: the reservation is gone and the switch never finished.
            drop(lease);
        }
        accounts(&coordinator)
    };
    assert!(before.grok.switch_uncertain && before.codex.switch_uncertain);
    let coordinator = boot_at(&runtime);
    let after = accounts(&coordinator);
    assert_ne!(after.grok.account, before.grok.account);
    assert_eq!(after.grok, AccountState { account: after.grok.account, verified: false, switch_uncertain: false });
    assert_eq!(after.codex, before.codex, "Codex waits for its account check");
    assert_eq!((&after.gemini, &after.claude), (&before.gemini, &before.claude));
    let data = coordinator.lock().store.as_ref().unwrap().view().unwrap().clone();
    assert_eq!(data.start_refusal(AgentKind::Grok), None);
}

#[test]
fn c3g_codex_s_account_check_holds_only_codex_starts() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    let data = coordinator.lock().store.as_ref().unwrap().view().unwrap().clone();
    assert!(!data.accounts.codex.verified);
    assert_eq!(data.start_refusal(AgentKind::Codex), Some("trial_account_switch_unconfirmed"));
    for agent in [AgentKind::Gemini, AgentKind::Grok, AgentKind::Claude] {
        assert_eq!(data.start_refusal(agent), None, "{agent:?}");
    }
}

fn record(coordinator: &Coordinator, slot: ChildSlot) {
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.children.insert(slot, ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase: Phase::Observed { pid: 4242, birth: 4343 }, targets: Vec::new(),
            boot_session: super::connection::os_boot(),
        });
        Ok(())
    }).unwrap();
}

#[test]
fn c3g_a_switch_waits_only_for_its_own_agent_s_children() {
    use super::tree_stop::fake::{Ends, FakeProcesses};
    let boot_with_unverified_pid = |runtime: &tempfile::TempDir| {
        let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
        let processes = FakeProcesses::with(&[(4242, 0, Ends::PanicsWhenAsked)]);
        Coordinator::build(&trial, std::sync::Arc::new(processes)).unwrap()
    };
    // The Codex child an earlier boot left: Claude's and Gemini's switches go ahead.
    let runtime = fresh_runtime();
    record(&boot_with_unverified_pid(&runtime), ChildSlot::CODEX);
    let coordinator = boot_with_unverified_pid(&runtime);
    assert!(coordinator.lock().store.as_ref().unwrap().child_from_earlier_boot());
    for agent in [AgentKind::Claude, AgentKind::Gemini, AgentKind::Grok] {
        drop(Lifecycle::acquire_for(&coordinator, Some(agent)).expect("another agent's switch does not wait for Codex"));
    }
    assert_eq!(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).err().as_deref(), Some(STOP_UNCONFIRMED));
    assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some("trial_connection_stop_failed"));
    assert!(coordinator.lock().store.as_ref().unwrap().child_from_earlier_boot());

    // A Claude record without the matching owner cannot authorize a switch or an exit.
    // Other agents' account switches do not touch this conversation.
    const CLAUDE_HOLD: &str = "trial_conversation_stop_unconfirmed_claude";
    let runtime = fresh_runtime();
    let coordinator = boot_with_unverified_pid(&runtime);
    let slot = super::claude_child::slot(Uuid::new_v4());
    record(&coordinator, slot);
    let before = accounts(&coordinator).claude;
    assert_eq!(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Claude)).err().as_deref(), Some(CLAUDE_HOLD));
    drop(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).expect("Codex's switch does not wait for Claude"));
    drop(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Gemini)).unwrap());
    assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(CLAUDE_HOLD));
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some(CLAUDE_HOLD));
    assert_eq!(Lifecycle::acquire_for_restart(&coordinator).err().as_deref(), Some(CLAUDE_HOLD));
    assert_eq!(coordinator.stop_idle_for_exit(), Err(CLAUDE_HOLD));
    assert_eq!(accounts(&coordinator).claude, before);
    assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().children.contains_key(&slot));
    assert!(coordinator.lock().lifecycle.is_none());

    // Consent to quit with a failed Codex stop covers only that Codex child.
    record(&coordinator, ChildSlot::CODEX);
    let generation = {
        let mut state = coordinator.lock();
        let generation = state.store.as_ref().unwrap().view().unwrap().codex_child().unwrap().generation;
        state.failed_codex = Some(generation);
        generation
    };
    assert_eq!(coordinator.reserve_failed_codex_quit(Some(generation)).err().as_deref(), Some(CLAUDE_HOLD));
    assert!(coordinator.lock().lifecycle.is_none());

    // An earlier boot's Codex child together with a Gemini child of one conversation this boot
    // recorded: quitting does not take the short way, and the hold names Gemini.
    let runtime = fresh_runtime();
    record(&boot_with_unverified_pid(&runtime), ChildSlot::CODEX);
    let coordinator = boot_with_unverified_pid(&runtime);
    record(&coordinator, ChildSlot { agent: AgentKind::Gemini, key: SlotKey::Conversation(Uuid::new_v4()) });
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some("trial_conversation_stop_unconfirmed_gemini"));
    assert!(coordinator.lock().lifecycle.is_none());
}

#[test]
fn claude_switch_waits_for_the_stop_in_progress_and_never_resends_it() {
    use super::tree_stop::fake::{Ends, FakeProcesses};
    use std::{sync::{mpsc, Arc}, thread, time::Duration};

    for ends in [Ends::WhenAsked, Ends::Never] {
        let root = tempfile::tempdir().unwrap();
        let processes = Arc::new(FakeProcesses::with(&[(4242, 4343, ends)]));
        let owner = super::claude_tests::boot(root.path(), &processes);
        let tab = Uuid::new_v4();
        let lease = super::claude_child::Opening::reserve(&owner, tab, None).unwrap()
            .observe(4242, 4343, None, None).unwrap();
        let (entered, asked) = mpsc::channel();
        let (release, released) = mpsc::channel();
        *processes.hold.lock().unwrap() = Some((entered, released));
        let running = thread::spawn(move || lease.stop());
        asked.recv_timeout(Duration::from_secs(5)).unwrap();

        // Another agent need not join this stop.
        drop(Lifecycle::acquire_for(&owner, Some(AgentKind::Gemini)).unwrap());
        let switching = owner.clone();
        let (enter, ready) = mpsc::channel();
        let (done, finished) = mpsc::channel();
        let switcher = thread::spawn(move || {
            enter.send(()).unwrap();
            let result = Lifecycle::acquire_for(&switching, Some(AgentKind::Claude)).map(drop);
            let _ = done.send(());
            result
        });
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        let waiting = matches!(finished.recv_timeout(Duration::from_millis(120)), Err(mpsc::RecvTimeoutError::Timeout));
        release.send(()).unwrap();
        let stop = running.join().unwrap();
        let result = switcher.join().unwrap();
        assert!(waiting);
        if ends == Ends::WhenAsked {
            assert_eq!(stop, Ok(()));
            assert_eq!(result, Ok(()));
            assert_eq!(processes.calls(), ["ask 4242"]);
        } else {
            let blocked = super::stop_unconfirmed(AgentKind::Claude);
            assert_eq!(stop, Err(blocked));
            assert_eq!(result.err().as_deref(), Some(blocked));
            assert_eq!(processes.calls(), ["ask 4242", "force 4242"]);
        }
        assert!(owner.lock().lifecycle.is_none());
    }
}

#[test]
fn claude_boot_leaves_both_previous_writers_until_a_scoped_switch() {
    use super::tree_stop::fake::{Ends, FakeProcesses};
    use std::sync::Arc;

    let runtime = fresh_runtime();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let processes = Arc::new(FakeProcesses::with(&[
        (4242, 4343, Ends::WhenAsked), (4243, 4344, Ends::WhenAsked), (4244, 4345, Ends::WhenAsked),
    ]));
    let first = Coordinator::build(&trial, processes.clone()).unwrap();
    let slots = [super::claude_child::slot(Uuid::from_u128(1)), super::claude_child::slot(Uuid::from_u128(2))];
    for slot in slots { record(&first, slot); }
    let gemini = ChildSlot { agent: AgentKind::Gemini, key: SlotKey::Shared };
    record(&first, gemini);
    first.lock().store.as_mut().unwrap().edit(|data| {
        data.child_mut(gemini).unwrap().phase = Phase::Observed { pid: 4244, birth: 4345 };
        data.child_mut(slots[1]).unwrap().phase = Phase::Observed { pid: 4243, birth: 4344 };
        Ok(())
    }).unwrap();
    drop(first);

    let owner = Coordinator::build(&trial, processes.clone()).unwrap().settled();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    while owner.settling() && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(5));
    }
    assert!(!owner.settling());
    assert_eq!(processes.calls(), ["ask 4244"]);
    assert!(slots.iter().all(|slot| owner.lock().store.as_ref().unwrap().slot_from_earlier_boot(*slot)));
    drop(Lifecycle::acquire_for(&owner, Some(AgentKind::Grok)).unwrap());
    assert_eq!(processes.calls(), ["ask 4244"]);
    let before = accounts(&owner).claude.account;
    let mut lease = Lifecycle::acquire_for(&owner, Some(AgentKind::Claude)).unwrap();
    assert_eq!(processes.calls(), ["ask 4244", "ask 4242", "ask 4243"]);
    assert!(owner.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
    assert_eq!(accounts(&owner).claude.account, before);
    lease.record_switch_intent().unwrap();
    lease.finish_switch(Ok(()), |_| {}).unwrap();
    assert_ne!(accounts(&owner).claude.account, before);
}

#[test]
fn c3g_a_switch_asks_for_drafts_only_when_its_agent_has_conversations() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        let row = conversation(AgentKind::Codex, data.accounts.codex.account, false);
        data.conversations.insert(row.tab, row);
        Ok(())
    }).unwrap();
    let labels = std::collections::BTreeSet::from(["main".to_owned()]);
    let lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Claude)).unwrap();
    let (windows, ready) = lease.begin_draft_flush(&labels).unwrap();
    assert!(windows.is_empty() && ready.is_none(), "no Claude conversation: nothing to save");
    drop(lease);
    // Codex has one: its switch asks the windows (none is shown here, so it cannot confirm).
    let lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap();
    assert!(lease.begin_draft_flush(&labels).is_err());
}

#[test]
fn c3g_while_one_agent_switches_every_conversation_is_told_which_agent() {
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    assert_eq!(coordinator.closing(), None);
    let lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Claude)).unwrap();
    assert_eq!(coordinator.lock().busy(), "trial_account_switching_claude");
    // Closing a terminal is told the same (review F-04).
    assert_eq!(coordinator.closing(), Some("trial_account_switching_claude"));
    assert_eq!(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).err().as_deref(),
        Some("trial_account_switching_claude"));
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some("trial_account_switching_claude"));
    drop(lease);
    assert_eq!(coordinator.lock().busy(), "trial_lifecycle_busy");
    // An update or quitting holds every agent without a name.
    let lease = Lifecycle::acquire(&coordinator).unwrap();
    assert_eq!(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Grok)).err().as_deref(), Some("trial_lifecycle_busy"));
    assert_eq!(coordinator.closing(), Some("trial_lifecycle_busy"));
    drop(lease);
    assert_eq!(coordinator.closing(), None);
    drop(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Grok)).unwrap());
}

/// Review F-02: each agent keeps its own table of the codes returned before its sign-in is written.
/// Another agent's code, a failed restore and anything new may have changed it.
#[test]
fn c3g_each_agent_s_refusals_before_the_write_keep_its_generation() {
    use crate::cli_accounts::{
        api::ALREADY_ACTIVE, ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_CLAUDE_IDENTITY_INVALID,
        ERR_CLAUDE_IDENTITY_UNREADABLE, ERR_CODEX_CONFIG_UNREADABLE, ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED,
        ERR_CODEX_IDENTITY_INVALID, ERR_CODEX_IDENTITY_UNREADABLE, ERR_GROK_AUTH_LOCK_TIMEOUT,
        ERR_GROK_AUTH_LOCK_UNAVAILABLE, ERR_GROK_IDENTITY_INVALID, ERR_GROK_IDENTITY_UNREADABLE,
        ERR_LIVE_LOGIN_UNAVAILABLE, ERR_NEEDS_RELOGIN, ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED,
        ERR_RESTORE_FAILED, ERR_SNAPSHOT_FOREIGN, ERR_SNAPSHOT_INVALID, ERR_SNAPSHOT_PROVIDER_MISMATCH,
        ERR_SNAPSHOT_UNAVAILABLE,
    };
    let outcome = |agent, code: &str| {
        let plain = SwitchOutcome::of_cli_account(agent, &Err::<(), _>(code.to_owned()));
        let wrapped = SwitchOutcome::of_cli_account(agent, &Err::<(), _>(format!("cli_account.api.core_error:{code}")));
        assert_eq!(plain, wrapped, "{agent:?} {code}");
        plain
    };
    let shared = [
        ERR_ACCOUNTS_UNAVAILABLE, ERR_BACKUP_FAILED, ERR_LIVE_LOGIN_UNAVAILABLE, ERR_NEEDS_RELOGIN,
        ERR_PROFILE_NOT_FOUND, ERR_REGISTRY_SAVE_FAILED, ERR_SNAPSHOT_FOREIGN, ERR_SNAPSHOT_INVALID,
        ERR_SNAPSHOT_PROVIDER_MISMATCH, ERR_SNAPSHOT_UNAVAILABLE, ALREADY_ACTIVE,
    ];
    let own = |agent| -> Vec<&str> {
        match agent {
            AgentKind::Codex => vec![ERR_CODEX_CONFIG_UNREADABLE, ERR_CODEX_CREDENTIALS_STORE_UNSUPPORTED,
                ERR_CODEX_IDENTITY_INVALID, ERR_CODEX_IDENTITY_UNREADABLE],
            AgentKind::Claude => vec![ERR_CLAUDE_IDENTITY_INVALID, ERR_CLAUDE_IDENTITY_UNREADABLE],
            AgentKind::Grok => vec![ERR_GROK_AUTH_LOCK_TIMEOUT, ERR_GROK_AUTH_LOCK_UNAVAILABLE,
                ERR_GROK_IDENTITY_INVALID, ERR_GROK_IDENTITY_UNREADABLE],
            AgentKind::Gemini | AgentKind::ClaudeCodex => vec![],
        }
    };
    let agents = [AgentKind::Codex, AgentKind::Claude, AgentKind::Grok];
    for agent in agents {
        for code in shared.iter().copied().chain(own(agent)) {
            assert_eq!(outcome(agent, code), SwitchOutcome::Unchanged, "{agent:?} {code}");
        }
        for other in agents.into_iter().filter(|other| *other != agent) {
            for code in own(other) {
                assert_eq!(outcome(agent, code), SwitchOutcome::Unknown, "{agent:?} with {other:?}'s {code}");
            }
        }
        for code in [ERR_RESTORE_FAILED, "join grok account switch: panicked", "cli_account.error.not_yet_named"] {
            assert_eq!(outcome(agent, code), SwitchOutcome::Unknown, "{agent:?} {code}");
        }
        assert_eq!(SwitchOutcome::of_cli_account(agent, &Ok(())), SwitchOutcome::Changed);
    }
    // Through the reservation: Grok's lock and Claude's foreign target change no generation.
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    let before = accounts(&coordinator);
    for (agent, code) in [(AgentKind::Grok, ERR_GROK_AUTH_LOCK_TIMEOUT.to_owned()),
        (AgentKind::Claude, format!("cli_account.api.core_error:{ERR_SNAPSHOT_FOREIGN}"))] {
        assert_eq!(switch(&coordinator, agent, Err(code.clone())), Err(code));
        assert_eq!(accounts(&coordinator), before, "{agent:?}");
    }
}

/// Review F-06: a switch that happened is reported as it happened, even when its record could not be
/// saved. The store then refuses further use, and the screen is told which agent changed.
#[test]
fn c3g_a_switch_that_happened_is_reported_even_if_its_record_is_not_saved() {
    for agent in [AgentKind::Claude, AgentKind::Codex] {
        let runtime = fresh_runtime();
        let coordinator = boot_at(&runtime);
        let mut lease = Lifecycle::acquire_for(&coordinator, Some(agent)).unwrap();
        lease.record_switch_intent().unwrap();
        // The next save cannot replace the ledger: a folder stands where it goes.
        let ledger = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
        std::fs::rename(&ledger, ledger.with_extension("json.aside")).unwrap();
        std::fs::create_dir(&ledger).unwrap();
        let mut told = Vec::new();
        assert_eq!(lease.finish_switch(Ok("switched"), |name| told.push(name)), Ok("switched"), "{agent:?}");
        drop(lease);
        assert_eq!(told, [agent.name()]);
        assert_eq!(coordinator.lock().store.as_ref().unwrap().view().err(), Some("trial_store_unconfirmed"));
    }
    // A switch that failed keeps its own failure, and an unchanged one tells the screen nothing.
    let runtime = fresh_runtime();
    let coordinator = boot_at(&runtime);
    let mut told = Vec::new();
    let mut lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Grok)).unwrap();
    lease.record_switch_intent().unwrap();
    let refused = crate::cli_accounts::ERR_PROFILE_NOT_FOUND.to_owned();
    assert_eq!(lease.finish_switch(Err::<(), _>(refused.clone()), |name| told.push(name)), Err(refused));
    drop(lease);
    let mut lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Grok)).unwrap();
    lease.record_switch_intent().unwrap();
    let failed = crate::cli_accounts::ERR_RESTORE_FAILED.to_owned();
    assert_eq!(lease.finish_switch(Err::<(), _>(failed.clone()), |name| told.push(name)), Err(failed));
    drop(lease);
    assert_eq!(told, ["grok"]);
}
