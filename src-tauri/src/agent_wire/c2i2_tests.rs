//! C2I2: what the person can still do after mycmux was killed while a trial child
//! ran, closing several trial conversations at once, and the boot script.
use super::placement::Place;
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
        tab, thread: Some(thread), allocation: Uuid::new_v4(), account, place: place(),
        cwd: "fixture-cwd".into(), preferences: Default::default(), draft: String::new(), archived: false,
    }
}

/// The boot after mycmux was killed while the OS kept running: the store already
/// holds the child an earlier boot started, and nothing in this boot holds it.
fn boot_after_kill() -> (tempfile::TempDir, Coordinator, Uuid) {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let tab = Uuid::new_v4();
    {
        let mut ledger = store::Store::open(runtime.path()).unwrap();
        let account = ledger.view().unwrap().account;
        ledger.edit(|data| {
            data.conversations.insert(tab, conversation(tab, Uuid::new_v4(), account));
            data.child = Some(store::ChildIntent {
                operation: Uuid::new_v4(), generation: Uuid::new_v4(),
                phase: store::Phase::Observed { pid: 4242, birth: 4343 }, targets: vec![tab],
                boot_session: super::connection::os_boot(),
            });
            Ok(())
        }).unwrap();
    }
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let coordinator = Coordinator::from_boot(&trial).unwrap();
    (runtime, coordinator, tab)
}

fn show_window(coordinator: &Coordinator) -> PlacementRef {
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
fn c2i2_quit_is_allowed_after_a_kill_and_the_earlier_childs_record_stays() {
    let (runtime, coordinator, _tab) = boot_after_kill();
    let before = ledger_bytes(&runtime);
    let lease = super::reserve_quit(&coordinator).expect("quitting does not need the earlier child stopped");
    drop(lease);
    assert_eq!(ledger_bytes(&runtime), before, "the record stays for the next start's check");
    // Update, restart and the Codex switch still wait for a proven stop.
    assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
}

#[test]
fn c2i2_a_child_this_boot_recorded_still_holds_the_quit() {
    let (_runtime, coordinator) = super::lifecycle_tests::boot();
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.child = Some(store::ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(),
            phase: store::Phase::Observed { pid: 4242, birth: 4343 }, targets: Vec::new(), boot_session: None,
        });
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
async fn c2i2_several_closed_conversations_share_one_wait_for_codex_to_unload_them() {
    let (_runtime, coordinator) = super::lifecycle_tests::boot();
    let placement = show_window(&coordinator);
    let generation = Uuid::new_v4();
    let pairs: Vec<(Uuid, Uuid)> = (0..2).map(|_| (Uuid::new_v4(), Uuid::new_v4())).collect();
    {
        let mut state = coordinator.lock();
        let ledger = state.store.as_mut().unwrap();
        let account = ledger.view().unwrap().account;
        ledger.edit(|data| {
            for (tab, thread) in &pairs { data.conversations.insert(*tab, conversation(*tab, *thread, account)); }
            data.child = Some(store::ChildIntent {
                operation: Uuid::new_v4(), generation, phase: store::Phase::Observed { pid: 4242, birth: 4343 },
                targets: pairs.iter().map(|(tab, _)| *tab).collect(), boot_session: None,
            });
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
    assert!(state.store.as_ref().unwrap().view().unwrap().child.as_ref().unwrap().targets.is_empty());
    // One shared wait: three readings cover both threads (one at a time needs six).
    assert_eq!(*lists.lock().unwrap(), 3);
}

#[test]
fn c2i2_the_boot_script_names_the_dedicated_home_for_the_login_guidance() {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let script = super::trial_boot_script(&trial).unwrap();
    let home = runtime.path().join("agent-wire").join("v1").join("codex-home").display().to_string();
    assert!(script.contains(&format!("codexHome: {}", serde_json::to_string(&home).unwrap())), "{script}");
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
        data.child = Some(store::ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase: store::Phase::Spawning,
            targets: Vec::new(), boot_session: None,
        });
        Ok(())
    }).unwrap();
    assert_eq!(super::direct::recorded_child_refusal(coordinator.lock().store.as_ref().unwrap()), "trial_recovery_required");
}
