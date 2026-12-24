//! C2I2: what the person can still do after mycmux was killed while a trial child
//! ran, closing several trial conversations at once, and the boot script.
use super::placement::Place;
use super::slots::{AgentKind, SessionId};
use super::{close, store, Coordinator, Lifecycle, PlacementRef, Trial, STOP_UNCONFIRMED};
use crate::window_registry::WindowFragment;
use serde_json::{json, Value};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use uuid::Uuid;

fn place() -> Place {
    Place { workspace_id: "fixture-workspace".into(), pane_id: "fixture-pane".into() }
}

fn conversation(tab: Uuid, thread: Uuid, account: Uuid) -> store::Conversation {
    store::Conversation {
        codex_home: None,
        tab, agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)), allocation: Uuid::new_v4(), account, place: place(),
        cwd: "fixture-cwd".into(), preferences: Default::default(), draft: String::new(), archived: false,
    }
}

/// The prior Codex pid still exists but its start time cannot be read. Neither opening
/// the ledger nor a subsequent user action may signal that process.
pub(super) fn boot_after_kill() -> (tempfile::TempDir, Coordinator, Uuid) {
    use super::tree_stop::fake::{Ends, FakeProcesses};
    let processes = Arc::new(FakeProcesses::with(&[(4242, 0, Ends::PanicsWhenAsked)]));
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let tab = Uuid::new_v4();
    {
        let mut ledger = store::Store::open_with(runtime.path(), processes.as_ref()).unwrap();
        let account = ledger.view().unwrap().accounts.codex.account;
        ledger.edit(|data| {
            data.conversations.insert(tab, conversation(tab, Uuid::new_v4(), account));
            data.set_codex_child(Some(store::ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: store::Phase::Observed { pid: 4242, birth: 4343 }, targets: vec![tab],
                boot_session: super::connection::os_boot(),
            }));
            Ok(())
        }).unwrap();
    }
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let coordinator = Coordinator::build(&trial, processes).unwrap();
    (runtime, coordinator, tab)
}

pub(super) fn show_window(coordinator: &Coordinator) -> PlacementRef {
    let mut state = coordinator.lock();
    state.placements.accept(&WindowFragment {
        window_label: "main".into(),
        workspaces: vec![json!({
            "id": "fixture-workspace", "name": "Sample project",
            "panes": [{"pane_id": "fixture-pane", "tabs": []}],
        })],
        ..Default::default()
    }, "fixture-instance", 1);
    state.placements.reference("main", "fixture-instance", 1, coordinator.generation()).unwrap()
}

fn ledger_bytes(runtime: &tempfile::TempDir) -> Vec<u8> {
    std::fs::read(runtime.path().join("agent-wire").join("v1").join("ledger.json")).unwrap()
}

#[test]
fn recovery5_boot_a_held_codex_cannot_be_stopped_for_a_forged_or_replaced_target() {
    let (_runtime, coordinator, tab) = boot_after_kill();
    let placement = show_window(&coordinator);
    let mut state = coordinator.lock();
    let allocation = state.store.as_ref().unwrap().view().unwrap().conversations[&tab].allocation;
    let check = |state: &super::Inner, allocation| close::Close::prepare(
        |_| None, |_| false, &state.placements, state.store.as_ref().unwrap(), "main", placement,
        close::Scope::TrialTab { tab_id: tab, allocation }, Vec::new(), false,
    ).err();
    let recovery = |state: &super::Inner, allocation| close::Close::recovery_target(
        &state.placements, state.store.as_ref().unwrap(), "main", placement,
        &close::Scope::TrialTab { tab_id: tab, allocation }, &[], false,
    );
    assert_eq!(recovery(&state, allocation), Ok(true));
    assert_eq!(recovery(&state, Uuid::new_v4()), Err("trial_close_targets_changed"));
    assert_eq!(check(&state, Uuid::new_v4()), Some("trial_close_targets_changed"));
    assert!(state.stopping.is_empty());
    assert!(state.store.as_ref().unwrap().child_from_earlier_boot());
    // Even if the original request was checked, it cannot use the old document after a wait.
    state.placements.invalidate("main");
    assert_eq!(recovery(&state, allocation), Err("trial_placement_unconfirmed"));
    assert_eq!(check(&state, allocation), Some("trial_placement_unconfirmed"));
    assert!(state.stopping.is_empty());
    assert!(state.store.as_ref().unwrap().child_from_earlier_boot());
}

#[test]
fn recovery5_boot_keeps_reboot_guidance_for_an_unidentified_child_only() {
    let (_runtime, coordinator, tab) = boot_after_kill();
    let placement = show_window(&coordinator);
    {
        let mut state = coordinator.lock();
        state.store.as_mut().unwrap().edit(|data| {
            data.codex_child_mut().unwrap().phase = store::Phase::Spawning;
            data.conversations.get_mut(&tab).unwrap().codex_home = Some(store::CodexHome::Terminal);
            Ok(())
        }).unwrap();
    }
    let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
    assert_eq!(status["activity"], "unknown");
    assert_eq!(status["reason"], "trial_recovery_held_start");
}

#[test]
fn c2i2_quit_needs_confirmation_after_a_kill_and_the_earlier_childs_record_stays() {
    let (runtime, coordinator, _tab) = boot_after_kill();
    let before = ledger_bytes(&runtime);
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some("trial_connection_stop_failed"));
    assert_eq!(ledger_bytes(&runtime), before, "the record stays for the next start's check");
    // Update, restart and the Codex switch still wait for a proven stop.
    assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
}

#[test]
fn c2i2_a_child_this_boot_recorded_still_holds_the_quit() {
    let (_runtime, coordinator) = super::lifecycle_tests::boot();
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.set_codex_child(Some(store::ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase: store::Phase::Observed { pid: 4242, birth: 4343 }, targets: Vec::new(), boot_session: None,
        }));
        Ok(())
    }).unwrap();
    assert_eq!(super::reserve_quit(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
}

#[test]
fn c2i2_the_last_window_closes_and_keeps_a_conversation_held_by_an_earlier_boot() {
    let (_runtime, coordinator, tab) = boot_after_kill();
    let placement = show_window(&coordinator);
    let state = coordinator.lock();
    let ledger = state.store.as_ref().unwrap();
    let plan = close::Close::prepare(
        |_| None, |_| false, &state.placements, ledger, "main", placement, close::Scope::Window, Vec::new(), false,
    ).expect("the window close is prepared without the held conversation");
    assert_eq!(plan.pending_trial_tabs().count(), 0, "the held conversation is neither stopped nor archived");
    assert_eq!(plan.check_implicit_exit(true, ledger), Ok(()));
    assert_eq!(plan.check_implicit_exit(false, ledger), Ok(()));
    assert_eq!(plan.check_held(false), Ok(()));
    // Another visible window stays open: the held conversation cannot leave with this one.
    assert_eq!(plan.check_held(true), Err("trial_recovery_held"));
    assert!(!ledger.view().unwrap().conversations[&tab].archived);
}

#[test]
fn c2i2_closing_a_held_conversation_by_itself_says_why() {
    let (_runtime, coordinator, tab) = boot_after_kill();
    let placement = show_window(&coordinator);
    let state = coordinator.lock();
    let ledger = state.store.as_ref().unwrap();
    let allocation = ledger.view().unwrap().conversations[&tab].allocation;
    let refused = close::Close::prepare(
        |_| None, |_| false, &state.placements, ledger, "main", placement,
        close::Scope::TrialTab { tab_id: tab, allocation }, Vec::new(), false,
    ).err();
    assert_eq!(refused, Some("trial_recovery_held"));
}

#[tokio::test]
async fn review7_quit_after_a_failed_tab_stop_waits_for_its_worker_and_keeps_the_record() {
    let (runtime, wire) = super::lifecycle_tests::boot();
    let placement = show_window(&wire);
    let tab = Uuid::new_v4();
    let (_, _, generation, _transport) = super::native_stop::tests::attach(&wire, vec![tab]);
    wire.bind_fixture_live(tab, generation);
    let operation = {
        let mut state = wire.lock();
        let super::Inner { store, direct, placements, close, worker, .. } = &mut *state;
        let ledger = store.as_mut().unwrap();
        let mut row = conversation(tab, tab, ledger.view().unwrap().accounts.codex.account);
        row.codex_home = Some(store::CodexHome::Terminal);
        let scope = close::Scope::TrialTab { tab_id: tab, allocation: row.allocation };
        ledger.edit(|data| { data.conversations.insert(tab, row); Ok(()) }).unwrap();
        let mut plan = close::Close::prepare(
            |_| None, |id| direct.can_unload(id), placements, ledger, "main", placement, scope, vec![], false,
        ).unwrap();
        plan.confirm(|_| None, placements, ledger, vec![]).unwrap();
        let id = plan.operation();
        *close = Some(plan);
        *worker = Some(id);
        id
    };
    // The close owns recovery. Only the write releasing this fixture child's record fails.
    wire.lose_fixture_connection();
    let recovery = wire.clone();
    let failed = tokio::task::spawn_blocking(move ||
        store::fail_saves_for_test(|| recovery.finish_failed_connection(Some(operation), false))
    ).await.unwrap();
    wire.hold_close_unconfirmed(operation);
    let busy = wire.reserve_failed_codex_quit(Some(generation)).err();
    wire.end_worker(operation);
    assert_eq!(failed, Err(super::CODEX_STOP_FAILED));
    assert_eq!(busy.as_deref(), Some("trial_lifecycle_busy"), "a worker still owns the close");
    let receipt = serde_json::to_value(wire.lock().close.as_ref().unwrap().receipt()).unwrap();
    assert_eq!(receipt["phase"], "waiting");
    assert_eq!(super::reserve_quit(&wire).err().as_deref(), Some(super::CODEX_STOP_FAILED));
    let before = ledger_bytes(&runtime);
    let lease = wire.reserve_failed_codex_quit(None).expect("an idle waiting close must allow the quit confirmation");
    assert_eq!(ledger_bytes(&runtime), before, "neither the close nor the child can be forgotten");
    assert_eq!(wire.save_draft("main", placement, tab, "not requested".into()), Err("trial_lifecycle_busy"));
    let (_, ready) = lease.begin_draft_flush(&std::collections::BTreeSet::from(["main".into()])).unwrap();
    wire.save_draft("main", placement, tab, "before quit".into()).unwrap();
    wire.acknowledge_account_drafts("main", placement, lease.id, true).unwrap();
    assert!(ready.unwrap().await.unwrap());
    drop(lease);
    let state = wire.lock();
    assert!(state.close.as_ref().is_some_and(|plan| plan.operation() == operation && plan.is_waiting()));
    let data = state.store.as_ref().unwrap().view().unwrap();
    assert_eq!(data.codex_child().unwrap().generation, generation);
    assert_eq!(data.closes[&operation].trial_tabs, [tab]);
    assert_eq!(data.conversations[&tab].draft, "before quit");
    assert!(!data.conversations[&tab].archived);
}

#[tokio::test]
async fn c2i2_several_closed_conversations_share_one_wait_for_codex_to_unload_them() {
    let (_runtime, coordinator) = super::lifecycle_tests::boot();
    let placement = show_window(&coordinator);
    let generation = Uuid::new_v4();
    let pairs: Vec<(Uuid, Uuid)> = (0..2).map(|_| (Uuid::new_v4(), Uuid::new_v4())).collect();
    {
        let mut state = coordinator.lock();
        let ledger = state.store.as_mut().unwrap();
        let account = ledger.view().unwrap().accounts.codex.account;
        ledger.edit(|data| {
            for (tab, thread) in &pairs { data.conversations.insert(*tab, conversation(*tab, *thread, account)); }
            data.set_codex_child(Some(store::ChildIntent {
                operation: Uuid::new_v4(), generation, phase: store::Phase::Observed { pid: 4242, birth: 4343 },
                targets: pairs.iter().map(|(tab, _)| *tab).collect(), boot_session: None,
            }));
            Ok(())
        }).unwrap();
    }
    let bindings: Vec<_> = pairs.iter().map(|(tab, thread)| (*tab, *thread, "main".to_owned(), placement)).collect();
    let transport = coordinator.attach_waiting_fixture(generation, &bindings);
    let operation = {
        let mut state = coordinator.lock();
        let super::Inner { placements, store, direct, close: slot, .. } = &mut *state;
        let plan = close::Close::prepare(
            |_| None, |tab| direct.can_unload(tab), placements, store.as_ref().unwrap(), "main", placement,
            close::Scope::Window, Vec::new(), false,
        ).unwrap();
        assert_eq!(plan.pending_trial_tabs().count(), 2);
        let operation = plan.operation();
        *slot = Some(plan);
        operation
    };
    // Codex answers `unsubscribed` and keeps each thread loaded for its next two
    // readings of the list (the real CLI keeps it for 30-60 s).
    let lists = Arc::new(Mutex::new(0usize));
    let counted = lists.clone();
    let threads: Vec<String> = pairs.iter().map(|(_, thread)| thread.to_string()).collect();
    let _server = tokio::spawn(async move {
        let (reader, mut writer) = tokio::io::split(transport);
        let mut lines = BufReader::new(reader).lines();
        let mut readings_since: std::collections::BTreeMap<String, usize> = Default::default();
        while let Ok(Some(line)) = lines.next_line().await {
            let frame: Value = serde_json::from_str(&line).unwrap();
            let result = match frame["method"].as_str() {
                Some("thread/unsubscribe") => {
                    readings_since.insert(frame["params"]["threadId"].as_str().unwrap().to_owned(), 0);
                    json!({"status": "unsubscribed"})
                }
                Some("thread/loaded/list") => {
                    *counted.lock().unwrap() += 1;
                    let data: Vec<&String> = threads.iter()
                        .filter(|thread| readings_since.get(*thread).is_none_or(|seen| *seen < 2)).collect();
                    let reply = json!({"data": data, "nextCursor": null});
                    for seen in readings_since.values_mut() { *seen += 1; }
                    reply
                }
                other => panic!("unexpected request {other:?}"),
            };
            writer.write_all(format!("{}\n", json!({"id": frame["id"], "result": result})).as_bytes()).await.unwrap();
        }
    });
    coordinator.unload_close_targets(operation).await.expect("both conversations unload");
    let state = coordinator.lock();
    assert!(state.direct.is_idle());
    assert!(state.store.as_ref().unwrap().view().unwrap().codex_child().unwrap().targets.is_empty());
    // One shared wait: three readings cover both threads (one at a time needs six).
    assert_eq!(*lists.lock().unwrap(), 3);
}

#[test]
fn samehome3_only_an_owned_old_tab_can_expose_its_previous_home() {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let script = super::trial_boot_script(&trial).unwrap();
    assert!(!script.contains("codexHome") && !script.contains("codex-home"));
    assert!(!runtime.path().join("agent-wire/v1/codex-home").exists());
}

/// Every ON boot warms a hidden tear-out spare (`mycmux-w1`), and the spare is
/// destroyed with the last window (`tearout::release_idle_after_destroy`). Only
/// the windows the person can see decide whether closing one quits the app.
#[test]
fn c2i2_the_hidden_tearout_spare_does_not_keep_the_last_window_from_quitting() {
    let labels = vec!["main".to_owned(), "mycmux-w1".to_owned()];
    assert!(close::last_window_among(&labels, "main", Some("mycmux-w1")));
    // A window the person opened still keeps the app alive.
    assert!(!close::last_window_among(&labels, "main", None));
    assert!(!close::last_window_among(&labels, "main", Some("mycmux-w2")));
    // The X of the window that holds a killed boot's conversation quits the app:
    // with only the spare left, no visible peer remains, whichever exit the screen reports.
    let (_runtime, coordinator, _tab) = boot_after_kill();
    let placement = show_window(&coordinator);
    let state = coordinator.lock();
    let ledger = state.store.as_ref().unwrap();
    let plan = close::Close::prepare(
        |_| None, |_| false, &state.placements, ledger, "main", placement, close::Scope::Window, Vec::new(), false,
    ).unwrap();
    let visible_peer = !close::last_window_among(&labels, "main", Some("mycmux-w1"));
    assert_eq!(plan.check_held(visible_peer), Ok(()));
    for exits in [true, false] { assert_eq!(plan.check_implicit_exit(exits, ledger), Ok(())); }
}

#[test]
fn c2i2_a_new_start_after_a_kill_says_the_earlier_child_is_held() {
    let (_runtime, coordinator, _tab) = boot_after_kill();
    let state = coordinator.lock();
    assert_eq!(super::direct::recorded_child_refusal(state.store.as_ref().unwrap()), "trial_recovery_held_start");
    drop(state);
    // A child this boot recorded without a connection keeps the old answer.
    let (_runtime, coordinator) = super::lifecycle_tests::boot();
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.set_codex_child(Some(store::ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase: store::Phase::Spawning,
            targets: Vec::new(), boot_session: None,
        }));
        Ok(())
    }).unwrap();
    assert_eq!(super::direct::recorded_child_refusal(coordinator.lock().store.as_ref().unwrap()), "trial_recovery_required");
}
