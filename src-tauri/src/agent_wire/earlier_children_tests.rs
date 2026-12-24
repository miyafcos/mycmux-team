//! C3g: the children of Gemini, Grok and Claude an earlier boot left (DESIGN-C3 §3.2, R2-003,
//! R3-003). They are stopped by their record after the start, and again by that agent's switch,
//! the update and the restart; quitting leaves them. A child of those agents that this boot
//! recorded has no stop until its port (C3a, C3c) and holds with the agent's name.
use super::slots::{AgentKind, ChildSlot, SlotKey};
use super::store::{ChildIntent, Phase};
use super::tree_stop::fake::{Ends, FakeProcesses};
use super::{close, Coordinator, Lifecycle, PlacementRef, Trial, STOP_UNCONFIRMED};
use crate::window_registry::WindowFragment;
use serde_json::json;
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};
use uuid::Uuid;

const GEMINI: &str = "trial_conversation_stop_unconfirmed_gemini";
const GROK: &str = "trial_conversation_stop_unconfirmed_grok";
const CLAUDE: &str = "trial_conversation_stop_unconfirmed_claude";

fn fresh_runtime() -> tempfile::TempDir {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    runtime
}

/// A boot that sees `processes`. Nothing is stopped after the start: a test that wants the
/// start's cleanup calls `settle_earlier_children` itself.
fn boot_with(runtime: &tempfile::TempDir, processes: &Arc<FakeProcesses>) -> Coordinator {
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    Coordinator::build(&trial, processes.clone()).unwrap()
}

/// A boot that only writes records, as the boot before a kill.
fn first_boot(runtime: &tempfile::TempDir) -> Coordinator {
    boot_with(runtime, &Arc::new(FakeProcesses::default()))
}

fn record(coordinator: &Coordinator, slot: ChildSlot, phase: Phase, boot_session: Option<Uuid>) {
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.children.insert(slot, ChildIntent {
            operation: Uuid::new_v4(), generation: Uuid::new_v4(), phase, targets: Vec::new(), boot_session,
        });
        Ok(())
    }).unwrap();
}

fn conversation_slot(agent: AgentKind) -> ChildSlot {
    ChildSlot { agent, key: SlotKey::Conversation(Uuid::new_v4()) }
}

fn shared_slot(agent: AgentKind) -> ChildSlot {
    ChildSlot { agent, key: SlotKey::Shared }
}

fn slots(coordinator: &Coordinator) -> Vec<ChildSlot> {
    coordinator.lock().store.as_ref().unwrap().view().unwrap().children.keys().copied().collect()
}

fn sorted(mut slots: Vec<ChildSlot>) -> Vec<ChildSlot> {
    slots.sort();
    slots
}

/// An OS boot other than this one; none where the OS gives no boot identity.
fn another_os_boot() -> Option<Uuid> {
    let (high, low) = super::connection::os_boot()?.as_u64_pair();
    Some(Uuid::from_u64_pair(high, low.wrapping_sub(86_400)))
}

/// One save fails, so the ledger refuses further use in this boot (review F-06).
fn fail_a_save(coordinator: &Coordinator) {
    let ledger = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
    std::fs::rename(&ledger, ledger.with_extension("json.aside")).unwrap();
    std::fs::create_dir(&ledger).unwrap();
    let failed = coordinator.lock().store.as_mut().unwrap().edit(|data| { data.close_order += 1; Ok(()) });
    assert_eq!(failed.err(), Some("trial_store_unconfirmed"));
}

/// Waits up to 30 seconds for the settling thread to end.
fn settled(coordinator: &Coordinator) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while coordinator.settling() && Instant::now() < deadline { std::thread::sleep(Duration::from_millis(20)); }
    assert!(!coordinator.settling(), "the settling thread ended");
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

#[test]
fn recovery5_boot_rechecks_an_earlier_codex_that_exited_after_startup() {
    use super::tree_stop::Processes;
    let runtime = fresh_runtime();
    record(&first_boot(&runtime), ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 12 }, None);
    let processes = Arc::new(FakeProcesses::with(&[(4242, 12, Ends::WhenAsked)]));
    let second = boot_with(&runtime, &processes);
    second.settle_earlier_children();
    assert_eq!(slots(&second), [ChildSlot::CODEX]);
    assert!(processes.calls().is_empty(), "starting up never stops Codex");
    processes.ask_to_end(4242, 12);
    drop(super::reserve_quit(&second).unwrap());
    assert!(slots(&second).is_empty(), "release the record in the same boot");
    assert_eq!(processes.calls(), ["ask 4242"]);
}

#[test]
fn recovery5_boot_only_an_explicit_quit_stops_the_identical_earlier_codex() {
    let runtime = fresh_runtime();
    record(&first_boot(&runtime), ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 12 }, None);
    let processes = Arc::new(FakeProcesses::with(&[(4242, 12, Ends::WhenForced)]));
    let second = boot_with(&runtime, &processes);
    second.settle_earlier_children();
    assert!(processes.calls().is_empty());
    drop(super::reserve_quit(&second).unwrap());
    assert_eq!(processes.calls(), ["ask 4242", "force 4242"]);
    assert!(slots(&second).is_empty());
}

#[test]
fn recovery5_boot_a_switch_update_restart_or_quit_waits_for_one_earlier_codex_stop() {
    for action in ["switch", "update", "restart", "quit", "open", "close"] {
        let runtime = fresh_runtime();
        record(&first_boot(&runtime), ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 12 }, None);
        let processes = Arc::new(FakeProcesses::with(&[(4242, 12, Ends::WhenAsked)]));
        let (entered, asked) = mpsc::channel();
        let (release, released) = mpsc::channel();
        *processes.hold.lock().unwrap() = Some((entered, released));
        let second = boot_with(&runtime, &processes);
        let first = second.clone();
        let stopping = std::thread::spawn(move || first.recheck_earlier_codex());
        asked.recv_timeout(Duration::from_secs(10)).expect("the explicit operation starts the stop");
        let next = second.clone();
        let (enter, started) = mpsc::channel();
        let operation = std::thread::spawn(move || {
            enter.send(()).unwrap();
            match action {
                "switch" => Lifecycle::acquire_for(&next, Some(AgentKind::Codex)).map(drop),
                "update" => Lifecycle::acquire(&next).map(drop),
                "restart" => super::lifecycle::reserve_process_command(Some(&next), true).map(drop),
                "quit" => super::reserve_quit(&next).map(drop),
                _ => next.recheck_earlier_codex().map_err(String::from),
            }
        });
        started.recv_timeout(Duration::from_secs(10)).unwrap();
        std::thread::sleep(Duration::from_millis(100));
        let premature = operation.is_finished();
        release.send(()).unwrap();
        stopping.join().unwrap().unwrap();
        let result = operation.join().unwrap();
        assert!(!premature, "{action} did not wait: {result:?}");
        result.unwrap();
        assert_eq!(processes.calls(), ["ask 4242"], "{action} sent a second stop");
        assert!(slots(&second).is_empty());
    }
}

#[test]
fn c3g_an_earlier_boot_s_record_stays_only_while_its_process_may_run() {
    // R3-003's three cases: the process is gone, still runs, or its pid is now another process.
    // A child only prepared never started; one being started has no pid and stays, like Codex's;
    // after the OS restarted none of them runs.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let here = super::connection::os_boot();
    let (gone, running, replaced) =
        (conversation_slot(AgentKind::Gemini), conversation_slot(AgentKind::Gemini), conversation_slot(AgentKind::Gemini));
    let (prepared, spawning, before_reboot) =
        (shared_slot(AgentKind::Grok), shared_slot(AgentKind::Claude), conversation_slot(AgentKind::Grok));
    record(&first, gone, Phase::Observed { pid: 5001, birth: 11 }, here);
    record(&first, running, Phase::Observed { pid: 5002, birth: 12 }, here);
    record(&first, replaced, Phase::Observed { pid: 5003, birth: 13 }, here);
    record(&first, prepared, Phase::Prepared, here);
    record(&first, spawning, Phase::Spawning, here);
    record(&first, before_reboot, Phase::Observed { pid: 5006, birth: 16 }, another_os_boot());
    drop(first);

    let processes = Arc::new(FakeProcesses::with(&[
        (5002, 12, Ends::WhenAsked), (5003, 99, Ends::WhenAsked), (5006, 16, Ends::WhenAsked),
    ]));
    let second = boot_with(&runtime, &processes);
    let mut kept = vec![running, spawning];
    if another_os_boot().is_none() {
        // No boot identity to compare: the process with that start time may be the child.
        kept.push(before_reboot);
    }
    let kept = sorted(kept);
    assert_eq!(slots(&second), kept);
    {
        let state = second.lock();
        let store = state.store.as_ref().unwrap();
        assert!(kept.iter().all(|slot| store.slot_from_earlier_boot(*slot)));
        assert_eq!(sorted(store.earlier_children().into_iter().map(|(slot, _)| slot).collect()), kept);
    }
    assert!(processes.calls().is_empty(), "opening the ledger stops nothing: {:?}", processes.calls());
    // The records it dropped are dropped from the file too.
    drop(second);
    assert_eq!(slots(&boot_with(&runtime, &processes)), kept);
}

#[test]
fn c3g_after_the_start_an_earlier_boot_s_children_are_stopped_by_their_record() {
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let here = super::connection::os_boot();
    let (gemini, grok, claude, starting) = (
        conversation_slot(AgentKind::Gemini), shared_slot(AgentKind::Grok), shared_slot(AgentKind::Claude),
        conversation_slot(AgentKind::Gemini),
    );
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, here);
    record(&first, grok, Phase::Observed { pid: 5005, birth: 15 }, here);
    record(&first, claude, Phase::Observed { pid: 5004, birth: 14 }, here);
    record(&first, starting, Phase::Spawning, here);
    drop(first);

    let processes = Arc::new(FakeProcesses::with(&[
        (5002, 12, Ends::WhenAsked), (5005, 15, Ends::WhenForced), (5004, 14, Ends::Never),
    ]));
    let second = boot_with(&runtime, &processes);
    second.settle_earlier_children();
    // In the agents' order. Asked or forced to end: the record goes. Still running, or started
    // without a pid to check: it stays.
    assert_eq!(processes.calls(), ["ask 5002", "ask 5005", "force 5005", "ask 5004", "force 5004"]);
    let left = sorted(vec![claude, starting]);
    assert_eq!(slots(&second), left);

    // Claude's switch tries again and holds with Claude's name; Gemini's holds for the child
    // being started. Grok's and Codex's switches go ahead.
    assert_eq!(Lifecycle::acquire_for(&second, Some(AgentKind::Claude)).err().as_deref(), Some(CLAUDE));
    assert_eq!(processes.calls()[5..], ["ask 5004", "force 5004"]);
    assert_eq!(Lifecycle::acquire_for(&second, Some(AgentKind::Gemini)).err().as_deref(), Some(GEMINI));
    drop(Lifecycle::acquire_for(&second, Some(AgentKind::Grok)).expect("Grok has nothing left to stop"));
    drop(Lifecycle::acquire_for(&second, Some(AgentKind::Codex)).expect("Codex's switch does not wait for the others"));
    // The update and the restart hold with the first agent that did not stop.
    assert_eq!(Lifecycle::acquire(&second).err().as_deref(), Some(GEMINI));
    assert!(second.lock().lifecycle.is_none(), "a refused reservation is released");
    // Quitting leaves both, records and all (R2-003).
    drop(super::reserve_quit(&second).expect("quitting leaves an earlier boot's children"));
    assert_eq!(slots(&second), left);
    assert_eq!(processes.calls().len(), 7, "quitting stops nothing: {:?}", processes.calls());
}

#[test]
fn c3g_a_switch_stops_only_its_own_agent_s_earlier_child() {
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let here = super::connection::os_boot();
    let (gemini, grok, claude) =
        (conversation_slot(AgentKind::Gemini), shared_slot(AgentKind::Grok), shared_slot(AgentKind::Claude));
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, here);
    record(&first, grok, Phase::Observed { pid: 5005, birth: 15 }, here);
    record(&first, claude, Phase::Observed { pid: 5004, birth: 14 }, here);
    drop(first);

    let processes = Arc::new(FakeProcesses::with(&[
        (5002, 12, Ends::WhenAsked), (5005, 15, Ends::WhenAsked), (5004, 14, Ends::WhenForced),
    ]));
    let second = boot_with(&runtime, &processes);
    drop(Lifecycle::acquire_for(&second, Some(AgentKind::Gemini)).expect("Gemini's earlier child stops"));
    assert_eq!(processes.calls(), ["ask 5002"]);
    assert_eq!(slots(&second), sorted(vec![grok, claude]));
    // Grok's child ended by itself before the switch: nothing is asked, and the record goes.
    processes.living.lock().unwrap().remove(&5005);
    drop(Lifecycle::acquire_for(&second, Some(AgentKind::Grok)).unwrap());
    assert_eq!(processes.calls(), ["ask 5002"]);
    assert_eq!(slots(&second), [claude]);
    // The update stops the rest.
    drop(Lifecycle::acquire(&second).expect("the update stops Claude's earlier child"));
    assert_eq!(processes.calls(), ["ask 5002", "ask 5004", "force 5004"]);
    assert!(slots(&second).is_empty());
}

#[test]
fn c3g_this_boot_s_child_of_another_agent_holds_with_that_agent_s_name() {
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    record(&first, conversation_slot(AgentKind::Gemini), Phase::Spawning, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::default());
    let second = boot_with(&runtime, &processes);
    let placement = show_window(&second);
    let last_window_exits = |coordinator: &Coordinator| {
        let state = coordinator.lock();
        let ledger = state.store.as_ref().unwrap();
        let plan = close::Close::prepare(
            |_| None, |_| false, &state.placements, ledger, "main", placement, close::Scope::Window, Vec::new(), false,
        ).unwrap();
        (plan.check_implicit_exit(true, ledger), plan.check_implicit_exit(false, ledger))
    };
    // Only an earlier boot's child: quitting and the last window go ahead.
    assert_eq!(last_window_exits(&second), (Ok(()), Ok(())));
    drop(super::reserve_quit(&second).expect("only an earlier boot's child"));

    // A Grok child of this boot: quitting, the last window and Grok's switch hold with Grok's name.
    record(&second, shared_slot(AgentKind::Grok), Phase::Observed { pid: 5005, birth: 15 }, super::connection::os_boot());
    assert_eq!(super::reserve_quit(&second).err().as_deref(), Some(GROK));
    assert_eq!(last_window_exits(&second), (Err(GROK), Ok(())));
    assert_eq!(Lifecycle::acquire_for(&second, Some(AgentKind::Grok)).err().as_deref(), Some(GROK));
    assert!(processes.calls().is_empty(), "this boot's child is not stopped by its record");
    assert!(second.lock().lifecycle.is_none());
    // Without the window's document the restart names the first recorded agent.
    let restart = super::lifecycle::delegate_process(
        "restart",
        || super::lifecycle::reserve_process_command(Some(&second), false),
        |_, _| panic!("a recorded child holds the restart"),
    );
    assert_eq!(restart.unwrap_err(), ("restart", GEMINI.into()));
}

#[test]
fn c3g_the_stop_refusal_names_each_agent_and_is_matched_whole() {
    for (agent, code, name) in [
        (AgentKind::Codex, STOP_UNCONFIRMED, "Codex"), (AgentKind::Gemini, GEMINI, "Gemini"),
        (AgentKind::Grok, GROK, "Grok"), (AgentKind::Claude, CLAUDE, "Claude"),
    ] {
        assert_eq!(super::stop_unconfirmed(agent), code);
        assert_eq!(super::stop_unconfirmed_agent(code), Some(agent));
        assert_eq!(super::lifecycle::blocked_message(code),
            format!("{name} の会話が止まったことを確認できないため、先に進めません。少し待ってから、もう一度お試しください。直らない時は、PC を再起動してください。"));
    }
    // The others extend Codex's code: only a whole code is one.
    assert_eq!(super::stop_unconfirmed_agent("trial_conversation_stop_unconfirmed_other"), None);
    // Review F-04: the other holds have words too; a code that is not a hold passes as it is.
    assert_eq!(super::lifecycle::blocked_message("trial_account_switching_grok"),
        "Grok のアカウントを切り替えています。終わるまで待ってください。");
    assert!(super::lifecycle::blocked_message("trial_lifecycle_busy").starts_with("会話の表示で、更新・終了・再起動"));
    assert_eq!(super::lifecycle::blocked_message("update_unavailable"), "update_unavailable");
}

#[test]
fn c3g_quitting_leaves_an_earlier_boot_s_children_beside_codex_s() {
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let here = super::connection::os_boot();
    let gemini = conversation_slot(AgentKind::Gemini);
    record(&first, ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 4343 }, here);
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, here);
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[
        (5002, 12, Ends::WhenAsked), (4242, 0, Ends::PanicsWhenAsked),
    ]));
    let second = boot_with(&runtime, &processes);
    // The Codex start time cannot be verified. Quitting now needs confirmation, and
    // updating still waits for a confirmed Codex stop before it tries Gemini.
    assert_eq!(super::reserve_quit(&second).err().as_deref(), Some("trial_connection_stop_failed"));
    assert_eq!(Lifecycle::acquire(&second).err().as_deref(), Some(STOP_UNCONFIRMED));
    assert!(processes.calls().is_empty());
    assert_eq!(slots(&second), sorted(vec![ChildSlot::CODEX, gemini]));
    // A reservation that leaves them stops nothing; one that stops them asks Gemini's to end.
    let window = super::shared_stop::CONFIRMATION_WINDOW;
    drop(Lifecycle::acquire_scoped(&second, Some(AgentKind::Gemini), super::shared_stop::EarlierChildren::Leave, None, window).unwrap());
    assert!(processes.calls().is_empty());
    assert_eq!(slots(&second), sorted(vec![ChildSlot::CODEX, gemini]));
    drop(Lifecycle::acquire_scoped(&second, Some(AgentKind::Gemini), super::shared_stop::EarlierChildren::Stop, None, window).unwrap());
    assert_eq!(processes.calls(), ["ask 5002"]);
    assert_eq!(slots(&second), [ChildSlot::CODEX]);
}

/// Review F-08: a save that failed in this boot does not take away quitting beside an earlier boot's
/// children (no child of this boot started after it). A child this boot recorded still holds it.
#[test]
fn c3g_quitting_beside_an_earlier_boot_s_children_survives_a_failed_save() {
    let break_saves = |coordinator: &Coordinator| {
        let ledger = coordinator.lock().store.as_ref().unwrap().directory().join("ledger.json");
        std::fs::rename(&ledger, ledger.with_extension("json.aside")).unwrap();
        std::fs::create_dir(&ledger).unwrap();
        let failed = coordinator.lock().store.as_mut().unwrap().edit(|data| { data.close_order += 1; Ok(()) });
        assert_eq!(failed.err(), Some("trial_store_unconfirmed"));
    };
    let here = super::connection::os_boot();
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    record(&first, ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 4343 }, here);
    record(&first, conversation_slot(AgentKind::Claude), Phase::Observed { pid: 5002, birth: 12 }, here);
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[
        (5002, 12, Ends::WhenAsked), (4242, 0, Ends::PanicsWhenAsked),
    ]));
    let second = boot_with(&runtime, &processes);
    assert!(second.lock().store.as_ref().unwrap().child_from_earlier_boot());
    break_saves(&second);
    drop(super::reserve_quit(&second).expect("an earlier boot's children alone still let quitting through"));
    assert!(processes.calls().is_empty());

    let runtime = fresh_runtime();
    let only = first_boot(&runtime);
    record(&only, ChildSlot::CODEX, Phase::Observed { pid: 4242, birth: 4343 }, here);
    break_saves(&only);
    assert_eq!(super::reserve_quit(&only).err().as_deref(), Some("trial_store_unconfirmed"));
}

#[test]
fn c3g_review_an_earlier_boot_s_child_whose_start_time_cannot_be_read_keeps_its_record() {
    // Review SA-03 (R3-003): a process with the pid whose start time cannot be read is not taken for
    // another one. The boot keeps the record, nothing is sent, and Gemini's switch holds.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let gemini = conversation_slot(AgentKind::Gemini);
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5002, 0, Ends::WhenAsked)]));
    let second = boot_with(&runtime, &processes);
    assert_eq!(slots(&second), [gemini]);
    second.settle_earlier_children();
    assert_eq!(slots(&second), [gemini]);
    assert_eq!(Lifecycle::acquire_for(&second, Some(AgentKind::Gemini)).err().as_deref(), Some(GEMINI));
    assert!(processes.calls().is_empty(), "{:?}", processes.calls());
}

#[test]
fn c3g_review_the_restart_holds_at_once_and_the_settling_thread_stops_the_earlier_child() {
    // Review SA-04: the restart is asked on the window's thread, which does not wait for a stop. It
    // holds with the agent's name, the settling thread stops the child by its record, and a later
    // press goes ahead. The update and the switches still stop it themselves (tests above).
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let claude = shared_slot(AgentKind::Claude);
    record(&first, claude, Phase::Observed { pid: 5004, birth: 14 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5004, 14, Ends::WhenForced)]));
    let second = boot_with(&runtime, &processes);
    let restart = || super::lifecycle::reserve_process_command(Some(&second), true);
    assert_eq!(restart().err().as_deref(), Some(CLAUDE));
    assert!(second.lock().lifecycle.is_none());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
    while (second.settling() || !slots(&second).is_empty()) && std::time::Instant::now() < deadline {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert!(slots(&second).is_empty(), "{:?}", processes.calls());
    assert_eq!(processes.calls(), ["ask 5004", "force 5004"]);
    drop(restart().expect("nothing is left to wait for").expect("an ON boot reserves"));
    assert_eq!(processes.calls().len(), 2);
}

#[test]
fn c3g_review_r2_one_party_stops_an_earlier_child_and_the_switch_takes_its_result() {
    // Review SA2-04: the settling thread stops Gemini's child. A restart meanwhile holds with the agent's
    // name, and Gemini's switch waits for that stop and takes its result: one TERM, no second stop.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let gemini = conversation_slot(AgentKind::Gemini);
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5002, 12, Ends::WhenAsked)]));
    let (entered, asked) = mpsc::channel();
    let (release, released) = mpsc::channel();
    *processes.hold.lock().unwrap() = Some((entered, released));
    let second = boot_with(&runtime, &processes);
    second.settle_in_background();
    asked.recv_timeout(Duration::from_secs(10)).expect("the settling thread asks the child to end");
    let restart = || super::lifecycle::reserve_process_command(Some(&second), true);
    assert_eq!(restart().err().as_deref(), Some(GEMINI), "a slot being stopped holds the restart");
    let switching = {
        let coordinator = second.clone();
        std::thread::spawn(move || Lifecycle::acquire_for(&coordinator, Some(AgentKind::Gemini)).map(drop))
    };
    std::thread::sleep(Duration::from_millis(200));
    assert!(!switching.is_finished(), "the switch waits for the stop in progress");
    release.send(()).unwrap();
    switching.join().unwrap().expect("the switch takes the settling thread's result");
    settled(&second);
    assert_eq!(processes.calls(), ["ask 5002"], "one stop");
    assert!(slots(&second).is_empty());
    assert!(second.lock().stopping.is_empty());
    drop(restart().expect("nothing is left to wait for").expect("an ON boot reserves"));
    assert_eq!(processes.calls().len(), 1);
}

#[test]
fn c3g_review_r2_a_party_that_waited_for_a_stop_that_failed_sends_nothing_itself() {
    // Review SA2-04: the settling thread's stop is not confirmed (the child stays after KILL). The switch
    // that waited for it holds with the agent's name and sends nothing of its own.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let grok = conversation_slot(AgentKind::Grok);
    record(&first, grok, Phase::Observed { pid: 5003, birth: 13 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5003, 13, Ends::Never)]));
    let (entered, asked) = mpsc::channel();
    let (release, released) = mpsc::channel();
    *processes.hold.lock().unwrap() = Some((entered, released));
    let second = boot_with(&runtime, &processes);
    second.settle_in_background();
    asked.recv_timeout(Duration::from_secs(10)).expect("the settling thread asks the child to end");
    let switching = {
        let coordinator = second.clone();
        std::thread::spawn(move || Lifecycle::acquire_for(&coordinator, Some(AgentKind::Grok)).map(drop))
    };
    std::thread::sleep(Duration::from_millis(200));
    release.send(()).unwrap();
    assert_eq!(switching.join().unwrap().err().as_deref(), Some(GROK));
    settled(&second);
    assert_eq!(processes.calls(), ["ask 5003", "force 5003"], "only the settling thread's stop");
    assert_eq!(slots(&second), [grok]);
    assert!(second.lock().lifecycle.is_none());
}

#[test]
fn c3g_review_r2_a_settling_thread_that_panics_lets_go_of_its_marks() {
    // Review SA2-05: the settling mark and the slot's stop are let go when the thread unwinds, so a later
    // restart starts another settling thread instead of holding on a mark nothing clears.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let claude = shared_slot(AgentKind::Claude);
    record(&first, claude, Phase::Observed { pid: 5004, birth: 14 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5004, 14, Ends::PanicsWhenAsked)]));
    let second = boot_with(&runtime, &processes);
    second.settle_in_background();
    settled(&second);
    assert!(second.lock().stopping.is_empty(), "the slot's stop was let go");
    assert_eq!(processes.calls(), ["ask 5004"]);
    assert_eq!(slots(&second), [claude], "the record stays");
}

#[test]
fn c3g_review_r2_a_switch_task_that_cannot_be_joined_is_a_failure_not_a_wait() {
    // Review SA2-05: a task that could not be joined is told apart from another operation under way.
    assert_eq!(super::joined::<(), ()>(Err(())).err().as_deref(), Some("trial_lifecycle_failed"));
    assert_eq!(super::joined::<(), ()>(Ok(Err("trial_lifecycle_busy".into()))).err().as_deref(), Some("trial_lifecycle_busy"));
    assert_eq!(super::joined::<u8, ()>(Ok(Ok(7))), Ok(7));
    assert_eq!(super::lifecycle::blocked_message("trial_lifecycle_failed"),
        "会話の表示の処理を始められなかったため、中止しました。もう一度お試しください。");
}

#[test]
fn c3g_review_r2_a_restart_after_a_failed_save_says_the_save_failed() {
    // Review SA2-06: the save failed, so the record cannot be dropped in this boot. The restart says so,
    // and starts no settling thread that would stop the child again on every press.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    let gemini = conversation_slot(AgentKind::Gemini);
    record(&first, gemini, Phase::Observed { pid: 5002, birth: 12 }, super::connection::os_boot());
    drop(first);
    let processes = Arc::new(FakeProcesses::with(&[(5002, 12, Ends::WhenAsked)]));
    let second = boot_with(&runtime, &processes);
    fail_a_save(&second);
    let restart = || super::lifecycle::reserve_process_command(Some(&second), true);
    assert_eq!(restart().err().as_deref(), Some("trial_store_unconfirmed"));
    assert_eq!(restart().err().as_deref(), Some("trial_store_unconfirmed"));
    assert!(!second.settling(), "no settling thread was started");
    assert!(processes.calls().is_empty(), "{:?}", processes.calls());
}

#[test]
fn c3g_review_r2_a_ledger_read_whose_save_at_the_boot_is_unconfirmed_boots_on_and_holds() {
    // Review SB2-07: the boot drops the record of an earlier boot's Gemini child that is gone and saves the
    // ledger; the save fails. The boot is ON with the ledger held: the switch, the update and the restart
    // hold, and quitting (the menu and the last window's close take the same reservation) goes ahead.
    let runtime = fresh_runtime();
    let first = first_boot(&runtime);
    record(&first, conversation_slot(AgentKind::Gemini), Phase::Observed { pid: u32::MAX - 7, birth: 12 },
        super::connection::os_boot());
    drop(first);
    let mut trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let second = super::store::fail_saves_for_test(|| Coordinator::boot(&mut trial)).expect("an ON boot");
    assert!(trial.status().running_enabled, "not run as an OFF boot");
    assert_eq!(second.lock().store.as_ref().unwrap().view().err(), Some("trial_store_unconfirmed"));
    assert!(!second.settling());
    assert_eq!(Lifecycle::acquire_for(&second, Some(AgentKind::Gemini)).err().as_deref(), Some("trial_store_unconfirmed"));
    assert_eq!(Lifecycle::acquire(&second).err().as_deref(), Some("trial_store_unconfirmed"));
    assert_eq!(super::lifecycle::reserve_process_command(Some(&second), true).err().as_deref(), Some("trial_store_unconfirmed"));
    drop(super::reserve_quit(&second).expect("quitting goes ahead"));
    // A ledger that cannot be read still runs the boot as OFF (F-07).
    let broken = fresh_runtime();
    drop(first_boot(&broken));
    std::fs::write(broken.path().join("agent-wire").join("v1").join("ledger.json"), "{").unwrap();
    let mut trial = Trial::read_at_startup(Ok(broken.path().to_owned()));
    assert!(Coordinator::boot(&mut trial).is_none());
    assert!(!trial.status().running_enabled);
}

#[test]
fn c3g_review_r2_a_held_ledger_with_a_child_of_this_boot_still_holds_quitting() {
    // Review SB2-07: quitting through a held ledger is only for a boot that left no child of its own.
    let runtime = fresh_runtime();
    let only = first_boot(&runtime);
    record(&only, conversation_slot(AgentKind::Claude), Phase::Observed { pid: 5002, birth: 12 }, super::connection::os_boot());
    fail_a_save(&only);
    assert_eq!(super::reserve_quit(&only).err().as_deref(), Some("trial_store_unconfirmed"));
    // With nothing recorded, a later save failure lets quitting through.
    let runtime = fresh_runtime();
    let empty = first_boot(&runtime);
    fail_a_save(&empty);
    drop(super::reserve_quit(&empty).expect("no child of this boot is recorded"));
}
