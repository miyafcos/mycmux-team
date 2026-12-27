use super::slots::{AgentKind, SessionId};
use super::{store, Coordinator, Lifecycle, Trial};

const STOP_UNCONFIRMED: &str = "trial_conversation_stop_unconfirmed";

pub(super) fn boot() -> (tempfile::TempDir, Coordinator) {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let coordinator = Coordinator::from_boot(&trial).unwrap();
    (runtime, coordinator)
}

#[test]
fn c2bf_close_account_switch_preserves_generation_on_pre_apply_refusal() {
    let (_runtime, coordinator) = boot();
    let account = || coordinator.lock().store.as_ref().unwrap().view().unwrap().accounts.codex.account;
    let original = account();
    let changes = std::cell::Cell::new(0);
    let run = |result| {
        let mut lease = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap();
        lease.record_switch_intent().unwrap();
        lease.finish_switch(result, |_| changes.set(changes.get() + 1))
    };
    for code in [
        crate::cli_accounts::ERR_PROFILE_NOT_FOUND,
        crate::cli_accounts::ERR_LIVE_LOGIN_UNAVAILABLE,
        crate::cli_accounts::ERR_CODEX_IDENTITY_UNREADABLE,
        crate::cli_accounts::ERR_CODEX_IDENTITY_INVALID,
        crate::cli_accounts::ERR_REGISTRY_SAVE_FAILED,
    ] {
        for error in [code.to_owned(), format!("cli_account.api.core_error:{code}")] {
            assert_eq!(run(Err(error.clone())), Err(error.clone()));
            assert_eq!(account(), original, "switch failed before applying with {error}");
            assert_eq!(changes.get(), 0);
        }
    }
    assert_eq!(run(Ok("synthetic success")), Ok("synthetic success"));
    assert_ne!(account(), original);
    assert!(!coordinator.lock().store.as_ref().unwrap().view().unwrap().accounts.codex.switch_uncertain);
    let switched = account();
    let uncertain = crate::cli_accounts::ERR_RESTORE_FAILED;
    assert_eq!(run(Err(uncertain.into())), Err(uncertain.into()));
    assert_ne!(account(), switched);
    assert_eq!(changes.get(), 2);
    assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().accounts.codex.switch_uncertain);
}

#[test]
fn a_switch_can_retry_when_the_previous_ledger_is_readable_again() {
    let (_runtime, coordinator) = boot();
    let ledger = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
    let held = ledger.with_extension("held");
    let switch = || Lifecycle::acquire_for(&coordinator, Some(AgentKind::Gemini));
    let mut lease = switch().unwrap();
    std::fs::rename(&ledger, &held).unwrap();
    let error = store::fail_saves_for_test(|| lease.record_switch_intent()).unwrap_err();
    drop(lease);
    assert_eq!(error, "trial_store_unconfirmed");
    assert_eq!(super::lifecycle::blocked_message(error), "会話の表示の記録を保存できたか確認できません。少し待ってから、もう一度お試しください。直らないときは、書きかけの文をほかの場所に写してから、mycmux を終了して起動し直してください。");
    assert_eq!(switch().err().as_deref(), Some(error));
    std::fs::rename(&held, &ledger).unwrap();
    switch().unwrap().record_switch_intent().unwrap();
}

#[test]
fn c2b_acceptance_recorded_child_blocks_without_changing_its_ledger() {
    for (phase, targets) in [
        (store::Phase::Spawning, Vec::new()),
        (store::Phase::Observed { pid: 123, birth: 456 }, vec![uuid::Uuid::new_v4()]),
    ] {
        let (_runtime, coordinator) = boot();
        let path = {
            let mut state = coordinator.lock();
            let ledger = state.store.as_mut().unwrap();
            ledger.edit(|data| {
                data.set_codex_child(Some(store::ChildIntent {
                    operation: uuid::Uuid::new_v4(),
                    generation: uuid::Uuid::new_v4(),
                    phase,
                    targets,
                    boot_session: None,
                }));
                Ok(())
            }).unwrap();
            ledger.directory().join("ledger.json")
        };
        let before = std::fs::read(&path).unwrap();
        let error = Lifecycle::acquire(&coordinator).err().unwrap();
        assert_eq!(std::fs::read(path).unwrap(), before);
        assert!(coordinator.lock().lifecycle.is_none());
        assert_eq!(error, STOP_UNCONFIRMED);
    }
}

#[test]
fn c2b_acceptance_last_window_exit_and_explicit_quit_have_the_shared_gate() {
    let source = include_str!("../commands/window.rs");
    let explicit = source.split_once("pub fn quit_app(").unwrap().1;
    let explicit = explicit.split_once("pub const WINDOW_DRAG_EVENT").unwrap().0;
    assert!(explicit.contains("agent_wire::reserve_native_quit"));
    let event = source.split_once("pub fn handle_app_run_event(").unwrap().1;
    let event = event.split_once("pub fn quit_app(").unwrap().0;
    assert!(event.contains("agent_wire::reserve_native_implicit_exit(app, code, &api)"));
    let trial = include_str!("lifecycle.rs");
    assert!(trial.contains("reserve_for_implicit_exit(code, || super::reserve_native_quit(app))"));
}

#[test]
fn c2b_acceptance_update_restart_keeps_the_original_exit_order() {
    let (_runtime, on) = boot();
    for coordinator in [None, Some(&on)] {
        let mut calls = vec!["existing_window_check"];
        let lease = super::lifecycle::reserve_for_implicit_exit(Some(i32::MAX), || {
            calls.push("reserve");
            coordinator.map(Lifecycle::acquire).transpose()
        }).unwrap();
        assert!(lease.is_none());
        calls.push("existing_shutdown");
        assert_eq!(calls, ["existing_window_check", "existing_shutdown"]);
    }

    let source = include_str!("../commands/window.rs");
    let runtime = source.split_once("pub fn handle_app_run_event(").unwrap().1;
    let old_guard = runtime.find("if code.is_none() && live_windows != 0").unwrap();
    let new_reservation = runtime.find("reserve_native_implicit_exit(").unwrap();
    let old_shutdown = runtime.find("window_registry.begin_shutdown(live_windows, code)").unwrap();
    assert!(old_guard < new_reservation && new_reservation < old_shutdown);
}

#[test]
fn c2b_acceptance_implicit_exit_obeys_the_child_hold() {
    let (_runtime, on) = boot();
    let lease = super::lifecycle::reserve_for_implicit_exit(None, || Lifecycle::acquire(&on).map(Some)).unwrap();
    assert!(lease.is_some());
    drop(lease);
    {
        let mut state = on.lock();
        state.store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(store::ChildIntent {
                operation: uuid::Uuid::new_v4(),
                generation: uuid::Uuid::new_v4(),
                phase: store::Phase::Spawning,
                targets: Vec::new(),
                boot_session: None,
            }));
            Ok(())
        }).unwrap();
    }
    for ready in [false, true] {
        let result = super::lifecycle::delegate_process(
            "restart",
            || super::lifecycle::reserve_process_command(Some(&on), ready),
            |_, _| panic!("recorded child must hold restart"),
        );
        assert_eq!(result.unwrap_err(), ("restart", STOP_UNCONFIRMED.into()));
    }
    let rejected = super::lifecycle::reserve_for_implicit_exit(None, || Lifecycle::acquire(&on).map(Some));
    assert_eq!(rejected.err().as_deref(), Some(STOP_UNCONFIRMED));
    assert_eq!(super::lifecycle::blocked_message(STOP_UNCONFIRMED),
        "Codex の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。");
}

#[path = "durable.rs"]
mod durable;
#[path = "ownership.rs"]
mod ownership;
#[path = "recovery.rs"]
mod recovery;

use self::ownership::Ticket;
use self::recovery::{Observation, ProcessIdentity, ProcessKey, Recovery};
use super::{placement::Place, shared_stop::{Scope, Source, StoppedGroup}, PlacementRef, WindowFragment};
use serde_json::json;
use std::{
    io::{Read, Write},
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use uuid::Uuid;

const FIXTURE_CHILD: &str = "MYCMUX_C2B_ISOLATED_STOP_CHILD";
const FIXTURE_STOP: &[u8] = b"stop\n";
const CONFIRM_WINDOW: Duration = Duration::from_secs(5);

#[test]
fn isolated_stop_fixture_process() {
    if std::env::var(FIXTURE_CHILD).ok().as_deref() != Some("fixture") {
        return;
    }
    let mut input = Vec::new();
    std::io::stdin().read_to_end(&mut input).unwrap();
    // Closing the input when a fixture aborts also releases its waiting child.
    assert!(input.is_empty() || input == FIXTURE_STOP);
}

fn launch_child() -> Child {
    Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "agent_wire::lifecycle_tests::isolated_stop_fixture_process"])
        .env_clear().env(FIXTURE_CHILD, "fixture")
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null())
        .spawn().unwrap()
}

fn seed_waiting(coordinator: &Coordinator, identity: ProcessIdentity) -> (Uuid, tokio::io::DuplexStream) {
    let generation = Uuid::new_v4();
    let mut bindings = Vec::new();
    let mut conversations = Vec::new();
    {
        let mut state = coordinator.lock();
        let account = state.store.as_ref().unwrap().view().unwrap().accounts.codex.account;
        for (window, workspace) in [("main", "fixture-a"), ("mycmux-w1", "fixture-b")] {
            let place = Place { workspace_id: workspace.into(), pane_id: "fixture-pane".into() };
            let layout = WindowFragment {
                window_label: window.into(),
                workspaces: vec![json!({
                    "id": workspace, "name": "Sample project",
                    "panes": [{"pane_id": place.pane_id, "tabs": []}],
                })],
                ..Default::default()
            };
            state.placements.accept(&layout, "fixture-instance", 1);
            let revision = state.placements.reference(window, "fixture-instance", 1, coordinator.generation()).unwrap();
            let (tab, thread) = (Uuid::new_v4(), Uuid::new_v4());
            bindings.push((tab, thread, window.into(), revision));
            conversations.push(store::Conversation {
                codex_home: None,
                tab, agent: AgentKind::Codex, session: Some(SessionId::Codex(thread)), allocation: Uuid::new_v4(), account, place,
                cwd: "fixture-cwd".into(), preferences: Default::default(), draft: String::new(), archived: false,
            });
        }
        state.store.as_mut().unwrap().edit(|data| {
            data.set_codex_child(Some(store::ChildIntent {
                operation: Uuid::new_v4(), generation, boot_session: None,
                phase: store::Phase::Observed { pid: identity.pid, birth: identity.birth },
                targets: bindings.iter().map(|(tab, _, _, _)| *tab).collect(),
            }));
            data.conversations.extend(conversations.into_iter().map(|record| (record.tab, record)));
            Ok(())
        }).unwrap();
    }
    (bindings[0].0, coordinator.attach_waiting_fixture(generation, &bindings))
}

#[derive(Clone, Copy)]
enum GroupReply { Sealed, RootOnly, WrongGeneration, MissingTarget }

struct IsolatedSource<F> {
    confirm: F,
    child: Option<Child>,
    observer: Recovery,
    reply: GroupReply,
    calls: Vec<&'static str>,
}

fn key(scope: &Scope) -> ProcessKey {
    ProcessKey { generation: scope.child.generation, group: scope.child.operation }
}

fn tickets(scope: &Scope) -> Vec<Ticket> {
    scope.targets.iter().map(|target| Ticket {
        tab: target.tab, operation: target.allocation, revision: target.placement,
    }).collect()
}

impl<F: FnMut(&Scope) -> bool> Source for IsolatedSource<F> {
    fn confirm(&mut self, scope: &Scope) -> bool {
        self.calls.push("confirm");
        assert_eq!(scope.windows.len(), 2);
        assert_eq!(scope.targets.len(), 2);
        (self.confirm)(scope)
    }

    fn request_stop(&mut self, scope: &Scope) -> Result<(), &'static str> {
        self.calls.push("stop");
        let group = key(scope);
        let store::Phase::Observed { pid, birth } = scope.child.phase else { return Err(STOP_UNCONFIRMED); };
        self.observer.prepare(group, tickets(scope)).map_err(|_| STOP_UNCONFIRMED)?;
        self.observer.spawning(group).map_err(|_| STOP_UNCONFIRMED)?;
        self.observer.observe(group, Observation::Members(group, vec![ProcessIdentity { pid, birth }]))
            .map_err(|_| STOP_UNCONFIRMED)?;
        if let Some(child) = self.child.as_mut() {
            assert_eq!(child.id(), pid);
            child.stdin.take().unwrap().write_all(FIXTURE_STOP).unwrap();
        }
        Ok(())
    }

    fn wait_for_stop(&mut self, scope: &Scope) -> Result<StoppedGroup, &'static str> {
        self.calls.push("observe");
        if let Some(child) = self.child.as_mut() {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                if let Some(exit) = child.try_wait().unwrap() {
                    assert!(exit.success());
                    break;
                }
                assert!(Instant::now() < deadline, "isolated child did not exit");
                std::thread::sleep(Duration::from_millis(10));
            }
        }
        let expected = key(scope);
        let observation = match self.reply {
            GroupReply::RootOnly => Observation::Unverified,
            GroupReply::WrongGeneration => Observation::EmptySealed(ProcessKey { generation: Uuid::new_v4(), ..expected }),
            _ => Observation::EmptySealed(expected),
        };
        self.observer.observe(expected, observation).map_err(|_| STOP_UNCONFIRMED)?;
        self.observer.retire_test_group(expected, &tickets(scope)).map_err(|_| STOP_UNCONFIRMED)?;
        let mut proven = scope.clone();
        if let GroupReply::MissingTarget = self.reply { proven.targets.pop(); }
        Ok(StoppedGroup(proven))
    }
}

#[tokio::test]
async fn c2b_acceptance_shared_stop_releases_only_after_confirmation_and_group_proof() {
    let (runtime, coordinator) = boot();
    let child = launch_child();
    let pid = child.id();
    let birth = super::connection::birth(pid).expect("isolated child birth");
    let (_, _transport) = seed_waiting(&coordinator, ProcessIdentity { pid, birth });
    assert_eq!(Lifecycle::acquire(&coordinator).err().as_deref(), Some(STOP_UNCONFIRMED));
    let mut source = IsolatedSource {
        confirm: |_: &Scope| {
            assert!(coordinator.lock().lifecycle.is_some());
            true
        },
        child: Some(child), observer: Recovery::open(&runtime.path().join("observed-group.json")).unwrap(),
        reply: GroupReply::Sealed, calls: Vec::new(),
    };
    let mut calls = Vec::new();
    let original = |call, lease: Option<Lifecycle>| {
        let state = coordinator.lock();
        assert!(state.lifecycle.is_some());
        let data = state.store.as_ref().unwrap().view().unwrap();
        assert!(data.codex_child().is_none());
        assert_eq!(data.conversations.len(), 2);
        calls.push(call);
        lease
    };
    let lease = super::lifecycle::delegate_process(
        ("exit", 7),
        || Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW).map(Some),
        original,
    ).unwrap();
    assert_eq!(source.calls, ["confirm", "stop", "observe"]);
    assert_eq!(calls, [("exit", 7)]);
    drop(lease);
    drop(Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW).unwrap());
    assert_eq!(source.calls, ["confirm", "stop", "observe"]);
}

#[tokio::test]
async fn c2b_acceptance_shared_stop_checks_cancel_move_activity_and_deadline_before_request() {
    for what in ["cancel", "layout", "active", "expired"] {
        let (runtime, coordinator) = boot();
        let (tab, _transport) = seed_waiting(&coordinator, ProcessIdentity { pid: 123, birth: 456 });
        let mut source = IsolatedSource {
            confirm: |_: &Scope| {
                match what {
                    "layout" => coordinator.lock().placements.invalidate("mycmux-w1"),
                    "active" => coordinator.start_fixture_turn(tab),
                    _ => {}
                }
                what != "cancel"
            },
            child: None, observer: Recovery::open(&runtime.path().join("observed-group.json")).unwrap(),
            reply: GroupReply::Sealed, calls: Vec::new(),
        };
        let duration = if what == "expired" { Duration::ZERO } else { CONFIRM_WINDOW };
        let result = super::lifecycle::delegate_process(
            "restart",
            || Lifecycle::acquire_with(&coordinator, Some(&mut source), duration).map(Some),
            |_, _| panic!("a refused process command cannot reach the original"),
        ).map_err(|(_, error)| error);
        let expected = match what {
            "cancel" => "trial_lifecycle_cancelled",
            "expired" => "trial_lifecycle_confirmation_expired",
            _ => "trial_lifecycle_changed",
        };
        assert_eq!(source.calls, ["confirm"], "{what}");
        assert_eq!(result.err().as_deref(), Some(expected), "{what}");
        assert!(coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().is_some());
    }
}

#[tokio::test]
async fn c2b_acceptance_shared_stop_keeps_the_record_for_incomplete_or_foreign_proof() {
    for reply in [GroupReply::RootOnly, GroupReply::WrongGeneration, GroupReply::MissingTarget] {
        let (runtime, coordinator) = boot();
        let child = matches!(reply, GroupReply::RootOnly).then(launch_child);
        let identity = child.as_ref().map_or(ProcessIdentity { pid: 123, birth: 456 }, |child| {
            let pid = child.id();
            ProcessIdentity { pid, birth: super::connection::birth(pid).expect("isolated child birth") }
        });
        let (_, _transport) = seed_waiting(&coordinator, identity);
        let mut source = IsolatedSource {
            confirm: |_: &Scope| true,
            child, observer: Recovery::open(&runtime.path().join("observed-group.json")).unwrap(),
            reply, calls: Vec::new(),
        };
        let path = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
        let before = std::fs::read(&path).unwrap();
        let result = Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW);
        assert_eq!(source.calls, ["confirm", "stop", "observe"]);
        assert_eq!(result.err().as_deref(), Some(STOP_UNCONFIRMED));
        assert_eq!(std::fs::read(path).unwrap(), before);
        assert!(coordinator.lock().lifecycle.is_none());
    }
}

#[tokio::test]
async fn c3g_review_r2_a_turn_under_way_holds_with_a_code_that_waiting_ends() {
    // Review SA2-07: this boot's own Codex child with a turn under way holds with a code the automatic
    // switch waits on. Back to Ready, the same reservation goes on to the confirmation. A connection that
    // lost its frames is not waited for.
    const WAITING: &str = "trial_conversation_stop_waiting_codex";
    let (runtime, coordinator) = boot();
    let (tab, _transport) = seed_waiting(&coordinator, ProcessIdentity { pid: 123, birth: 456 });
    let operation = coordinator.begin_fixture_turn(tab);
    let mut source = IsolatedSource {
        confirm: |_: &Scope| false,
        child: None, observer: Recovery::open(&runtime.path().join("observed-group.json")).unwrap(),
        reply: GroupReply::Sealed, calls: Vec::new(),
    };
    let held = Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW);
    assert_eq!(held.err().as_deref(), Some(WAITING));
    assert!(source.calls.is_empty(), "{:?}", source.calls);
    assert!(coordinator.lock().lifecycle.is_none());
    assert_eq!(super::lifecycle::blocked_message(WAITING),
        "Codex の会話が応答中・返答待ち・準備中のどれかのため、中止しました。終わってから、もう一度お試しください。");
    coordinator.end_fixture_turn(tab, operation);
    let result = Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW);
    assert_eq!(source.calls, ["confirm"], "past the hold, to the confirmation");
    assert_eq!(result.err().as_deref(), Some("trial_lifecycle_cancelled"));

    coordinator.begin_fixture_turn(tab);
    coordinator.mark_fixture_uncertain();
    let held = Lifecycle::acquire_with(&coordinator, Some(&mut source), CONFIRM_WINDOW);
    assert_eq!(held.err().as_deref(), Some(STOP_UNCONFIRMED));
}
