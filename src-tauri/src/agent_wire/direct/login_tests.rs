//! A child remembers its startup sign-in. Its process handle is real and
//! its account/read replies come from a local fixture.
use super::*;
use super::super::{lifecycle_tests::boot, native_stop::tests::attach, Lifecycle};
use tokio::io::{AsyncWriteExt, BufReader, DuplexStream};

fn signed_in(email: &str) -> Value {
    json!({"account":{"type":"chatgpt","email":email,"planType":"plus"},"requiresOpenaiAuth":true})
}

async fn server(stream: DuplexStream, at_start: Value) {
    let mut peer = BufReader::new(stream);
    while let Some(frame) = rpc::read_frame(&mut peer).await.unwrap() {
        let result = match frame["method"].as_str().unwrap() {
            "initialize" => json!({"userAgent":"codex_cli_rs/0.177.4"}),
            "initialized" => continue,
            "account/read" => {
                assert_eq!(frame["params"], json!({"refreshToken":false}));
                at_start.clone()
            }
            other => panic!("unexpected request: {other}"),
        };
        let reply = json!({"id":frame["id"],"result":result}).to_string() + "\n";
        peer.get_mut().write_all(reply.as_bytes()).await.unwrap();
    }
}

// Stand in for the window and process launch. A second press can only see a
// changed login if the first child and its durable record were both released.
async fn press(coordinator: &Coordinator, login: Value) -> (ChildIntent, Result<(), String>) {
    let spawned = coordinator.lock().direct.connection.is_none();
    if spawned {
        assert!(record(coordinator).is_none(), "an orphaned record would refuse a new start");
        let (_, _, _, transport) = attach(coordinator, Vec::new());
        tokio::spawn(server(transport, login));
    }
    let preparation = Uuid::new_v4();
    let before = coordinator.account_snapshot().unwrap();
    let rpc = {
        let mut state = coordinator.lock();
        assert!(state.lifecycle.is_none() && !state.direct.uncertain);
        assert!(state.direct.preparing.replace(preparation).is_none());
        let connection = state.direct.connection.as_mut().unwrap();
        if spawned { connection.ready = false; }
        else { assert!(connection.ready && connection.rpc.failure().is_none()); }
        connection.rpc.clone()
    };
    let child = record(coordinator).unwrap();
    let result = coordinator.run_preparation(preparation, rpc, spawned, before).await;
    (child, result)
}

fn record(coordinator: &Coordinator) -> Option<ChildIntent> {
    coordinator.lock().store.as_ref().unwrap().view().unwrap().codex_child().cloned()
}

#[tokio::test]
async fn recovery5_login_a_new_child_is_not_ready_until_the_check_is_durable() {
    let (_dir, coordinator) = boot();
    coordinator.apply_account_check(Ok(())).unwrap();
    let before = coordinator.account_snapshot().unwrap();
    assert!(before.confirmed(), "only the previous child was verified");
    let (_, _, _, transport) = attach(&coordinator, Vec::new());
    let id = Uuid::new_v4();
    let rpc = {
        let mut state = coordinator.lock();
        state.direct.preparing = Some(id);
        let connection = state.direct.connection.as_mut().unwrap();
        connection.ready = false;
        connection.rpc.clone()
    };
    let server = async {
        let mut peer = BufReader::new(transport);
        let init = rpc::read_frame(&mut peer).await.unwrap().unwrap();
        let answer = json!({"id":init["id"],"result":{"userAgent":"codex_cli_rs/0.177.4"}});
        peer.get_mut().write_all(format!("{answer}\n").as_bytes()).await.unwrap();
        assert_eq!(rpc::read_frame(&mut peer).await.unwrap().unwrap()["method"], "initialized");
        let check = rpc::read_frame(&mut peer).await.unwrap().unwrap();
        assert_eq!(check["method"], "account/read");
        let ready = coordinator.lock().direct.connection.as_ref().unwrap().ready;
        // A simultaneous close prevents the check from being recorded.
        coordinator.lock().lifecycle = Some(Uuid::new_v4());
        let answer = json!({"id":check["id"],"result":signed_in("fixture@example.test")});
        peer.get_mut().write_all(format!("{answer}\n").as_bytes()).await.unwrap();
        (ready, peer)
    };
    let (result, (during, _peer)) = tokio::join!(coordinator.run_preparation(id, rpc, true, before), server);
    coordinator.lock().lifecycle = None;
    assert!(result.is_err());
    let after = coordinator.lock().direct.connection.as_ref().unwrap().ready;
    let lost = coordinator.lock().direct.recovering.is_some();
    super::super::native_stop::reap_broken(&coordinator, true);
    let released = record(&coordinator).is_none();
    if !released { coordinator.stop_idle_child().unwrap(); }
    assert!(!during && !after && !lost && released, "during={during}, after={after}, lost={lost}, released={released}");
    let (_, next) = press(&coordinator, signed_in("next@example.test")).await;
    assert!(next.is_ok() && coordinator.lock().direct.connection.as_ref().unwrap().ready);
    coordinator.stop_idle_child().unwrap();
}

#[tokio::test]
async fn a_malformed_account_stops_the_idle_child_and_allows_a_fresh_check() {
    let (_runtime, coordinator) = boot();
    let invalid = json!({"account":{"type":"","email":"sample@example.test"},"requiresOpenaiAuth":true});
    let (previous, failed) = press(&coordinator, invalid).await;
    let Phase::Observed { pid, birth } = previous.phase else { panic!() };
    assert_eq!(failed.err().as_deref(), Some("trial_account_unverified"));
    assert!(!coordinator.account_snapshot().unwrap().confirmed());
    assert_ne!(connection::birth(pid), Some(birth));
    assert!(record(&coordinator).is_none());
    let (next, retry) = press(&coordinator, json!({"account":null,"requiresOpenaiAuth":false})).await;
    coordinator.stop_idle_child().unwrap();
    assert_eq!(retry, Ok(()));
    assert_ne!(next.generation, previous.generation);
    assert!(coordinator.account_snapshot().unwrap().confirmed());
    assert!(record(&coordinator).is_none());
    drop(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap());
}

#[tokio::test]
async fn a_failed_check_preserves_a_bound_opening_or_recorded_conversation() {
    for usage in ["live", "opening", "recorded"] {
        let (_runtime, coordinator) = boot();
        let tab = Uuid::new_v4();
        let targets = if usage == "recorded" { vec![tab] } else { Vec::new() };
        let (pid, birth, generation, transport) = attach(&coordinator, targets);
        tokio::spawn(server(transport, json!({"account":null,"requiresOpenaiAuth":true})));
        match usage {
            "live" => coordinator.bind_fixture_live(tab, generation),
            "opening" => { coordinator.lock().direct.opening.insert(tab, Uuid::new_v4()); }
            _ => {}
        }
        let (old, result) = press(&coordinator, Value::Null).await;
        assert_eq!(result, Err("trial_login_required".to_owned()));
        assert_eq!(record(&coordinator), Some(old), "{usage}");
        assert_eq!(connection::birth(pid), Some(birth), "{usage}");
        assert!(coordinator.lock().direct.holds_child(generation, pid));
        coordinator.unbind_fixture_live();
        coordinator.lock().direct.opening.clear();
        coordinator.lock().store.as_mut().unwrap().edit(|data| {
            data.codex_child_mut().unwrap().targets.clear();
            Ok(())
        }).unwrap();
        coordinator.stop_idle_child().unwrap();
    }
}

#[tokio::test]
async fn an_old_check_cannot_stop_a_new_preparation_or_replace_its_account() {
    let (_runtime, coordinator) = boot();
    let (pid, birth, _, transport) = attach(&coordinator, Vec::new());
    tokio::spawn(server(transport, json!({"account":null,"requiresOpenaiAuth":true})));
    let before = coordinator.account_snapshot().unwrap();
    let old = Uuid::new_v4();
    let new = Uuid::new_v4();
    let rpc = {
        let mut state = coordinator.lock();
        state.direct.preparing = Some(new);
        state.direct.connection.as_ref().unwrap().rpc.clone()
    };
    coordinator.stop_after_account_failure(old, &rpc).unwrap();
    coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.accounts.codex.account = Uuid::new_v4();
        data.accounts.codex.verified = true;
        Ok(())
    }).unwrap();
    let result = coordinator.run_preparation(old, rpc, false, before).await;
    assert_eq!(result, Err("trial_account_switch_unconfirmed".into()));
    assert!(coordinator.account_snapshot().unwrap().confirmed());
    assert_eq!(coordinator.lock().direct.preparing, Some(new));
    assert_eq!(connection::birth(pid), Some(birth));
    coordinator.lock().direct.preparing = None;
    coordinator.stop_idle_child().unwrap();
}

#[tokio::test]
async fn samehome_login_does_not_query_a_second_server_while_a_switch_waits() {
    check_during_switch(signed_in("someone@example.test"), Ok(())).await;
}

#[tokio::test]
async fn a_codex_switch_waits_for_the_failed_check_then_finds_no_old_process() {
    check_during_switch(json!({"account":null,"requiresOpenaiAuth":true}), Err("trial_login_required".into())).await;
}

async fn check_during_switch(login: Value, expected: Result<(), String>) {
    let (_runtime, coordinator) = boot();
    let (pid, birth, _, transport) = attach(&coordinator, Vec::new());
    let preparation = Uuid::new_v4();
    let before = coordinator.account_snapshot().unwrap();
    let rpc = {
        let mut state = coordinator.lock();
        state.direct.preparing = Some(preparation);
        state.direct.connection.as_ref().unwrap().rpc.clone()
    };
    let start = coordinator.run_preparation(preparation, rpc, false, before);
    let mut peer = BufReader::new(transport);
    let reply = async {
        let frame = rpc::read_frame(&mut peer).await.unwrap().unwrap();
        assert_eq!(frame["method"], "account/read");
        assert_eq!(frame["params"], json!({"refreshToken":false}));
        let switching = Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex));
        assert_eq!(switching.err().as_deref(), Some("trial_conversation_stop_waiting_codex"));
        assert_eq!(connection::birth(pid), Some(birth));
        let body = json!({"id":frame["id"],"result":login});
        peer.get_mut().write_all((body.to_string() + "\n").as_bytes()).await.unwrap();
    };
    let (result, ()) = tokio::join!(start, reply);
    assert_eq!(result, expected);
    assert_eq!(coordinator.account_snapshot().unwrap().confirmed(), expected.is_ok());
    if expected.is_ok() {
        // The same child is already confirmed. No second frame should be written.
        let (child, again) = press(&coordinator, Value::Null).await;
        assert_eq!(again, Ok(()));
        assert!(matches!(child.phase, Phase::Observed { pid: same, .. } if same == pid));
        assert!(tokio::time::timeout(std::time::Duration::from_millis(100), rpc::read_frame(&mut peer)).await.is_err());
        coordinator.stop_idle_child().unwrap();
    }
    drop(Lifecycle::acquire_for(&coordinator, Some(AgentKind::Codex)).unwrap());
    assert!(record(&coordinator).is_none());
    assert_ne!(connection::birth(pid), Some(birth));
}

#[tokio::test]
async fn samehome_login_signed_out_returns_a_fixed_code_then_retries_on_a_new_child() {
    let (_runtime, coordinator) = boot();
    let (first, result) = press(&coordinator, json!({"account":null,"requiresOpenaiAuth":true})).await;
    let Phase::Observed { pid, birth } = first.phase else { panic!() };
    assert!(record(&coordinator).is_none());
    assert_ne!(connection::birth(pid), Some(birth));
    assert!(!coordinator.account_snapshot().unwrap().confirmed());
    let (second, retry) = press(&coordinator, signed_in("someone@example.test")).await;
    coordinator.stop_idle_child().unwrap();
    assert_eq!(result, Err("trial_login_required".to_owned()));
    assert_ne!(first.generation, second.generation);
    assert_eq!(retry, Ok(()));
    assert!(coordinator.account_snapshot().unwrap().confirmed());
    let state = coordinator.lock();
    let ledger = serde_json::to_string(state.store.as_ref().unwrap().view().unwrap()).unwrap();
    assert!(!ledger.contains("@example.test"));
}
