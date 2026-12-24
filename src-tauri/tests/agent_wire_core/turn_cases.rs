use crate::core::{codex_schema, interactions::*, protocol::*, turn::*};
use serde_json::json;
use uuid::Uuid;

fn id(n: u128) -> Uuid { Uuid::from_u128(n) }

#[test]
fn c1fr_005_c1r_017_prewrite_idle_and_unrecognized_status_do_not_release_the_writer() {
    let mut state = Turns::default();
    let operation = id(1);
    state.begin(operation, Preferences::default()).unwrap();
    state.writing(operation).unwrap();
    state.committed(operation, 10).unwrap();
    assert!(!state.observe_idle(9, None));
    assert!(!state.observe_idle(11, None));
    state.acknowledge(operation, "fixture-turn").unwrap();
    assert!(state.notice("fixture-turn", Progress::Completed("from-future-schema".into())).is_err());
    assert!(matches!(state.activity(), Activity::Unknown));
    assert!(state.begin(id(2), Preferences::default()).is_err());
    assert!(state.observe_idle(12, Some("fixture-turn")));
}

#[test]
fn c1r_003_c1fr_006_retired_turns_cannot_attach_to_a_new_subscription() {
    let mut state = Turns::default();
    state.begin(id(1), Preferences::default()).unwrap();
    state.writing(id(1)).unwrap();
    state.committed(id(1), 10).unwrap();
    state.acknowledge(id(1), "old-turn").unwrap();
    state.notice("old-turn", Progress::Completed("completed".into())).unwrap();
    state.clear_subscription().unwrap();

    state.begin(id(2), Preferences::default()).unwrap();
    state.writing(id(2)).unwrap();
    state.committed(id(2), 20).unwrap();
    assert!(state.notice("old-turn", Progress::Started).unwrap().is_empty());
    assert!(state.notice("old-turn", Progress::Completed("completed".into())).unwrap().is_empty());
    assert!(matches!(state.activity(), Activity::Sending));
    state.acknowledge(id(2), "new-turn").unwrap();
    assert!(matches!(state.activity(), Activity::Turning));
}

#[test]
fn c1r_018_c1fr_012_late_receipt_replays_early_notices_in_order_and_turn_stays_answerable() {
    let mut state = Turns::default();
    state.begin(id(1), Preferences::default()).unwrap();
    state.writing(id(1)).unwrap();
    state.committed(id(1), 10).unwrap();
    state.timeout(id(1)).unwrap();
    let first = Progress::Delta("first".into());
    let second = Progress::Question("question".into());
    assert!(state.notice("fixture-turn", first.clone()).unwrap().is_empty());
    assert!(state.notice("fixture-turn", second.clone()).unwrap().is_empty());
    assert_eq!(state.acknowledge(id(1), "fixture-turn").unwrap(), [first, second]);
    assert!(matches!(state.activity(), Activity::AwaitingAnswer));
    assert!(state.steer("fixture-turn").is_err());
    state.release("another-question");
    assert!(matches!(state.activity(), Activity::AwaitingAnswer));
    state.release("question");
    assert!(state.steer("fixture-turn").is_ok());
    state.notice("fixture-turn", Progress::Completed("completed".into())).unwrap();
    assert_eq!(state.begin(id(1), Preferences::default()), Err(Refusal::Duplicate));
}

#[test]
fn c1b_r012_open_early_notice_queue_replays_only_the_confirmed_thread() {
    let mut early = EarlyNotices::default();
    early.push("other".into(), "stray", 5).unwrap();
    early.push("known".into(), "delta", 5).unwrap();
    early.push("known".into(), "ask", 3).unwrap();
    early.push("known".into(), "resolve", 7).unwrap();
    assert_eq!(early.confirmed("known").unwrap(), ["delta", "ask", "resolve"]);
    assert!(early.confirmed("other").unwrap().is_empty());
}

#[test]
fn c1r_026_rejected_send_keeps_last_observed_configuration() {
    let mut state = Turns::default();
    state.configuration.effective.model = Some("observed-model".into());
    state.configuration.observed_turn_id = Some("older-turn".into());
    state.begin(id(1), Preferences { model: Some("request-model".into()), ..Preferences::default() }).unwrap();
    state.reject(id(1)).unwrap();
    assert_eq!(state.configuration.effective.model.as_deref(), Some("observed-model"));
    assert_eq!(state.configuration.requested.model.as_deref(), Some("request-model"));
    assert!(matches!(state.configuration.request_state, Some(SendState::Rejected)));
}

fn origin(turn: &str, item: &str) -> Origin {
    Origin { turn: turn.into(), item: item.into() }
}

fn command(command: &str) -> Prompt {
    codex_schema::prompt("item/commandExecution/requestApproval", &json!({"threadId":"thread","turnId":"turn","itemId":"item","command":command}), vec![]).unwrap()
}

#[test]
fn c1r_019_c1fr_013_c1b_r013_c1f2r_012_request_number_reuse_needs_current_evidence() {
    let mut requests = Interactions::default();
    for n in 0..65 {
        let id = NativeId::Number(n);
        let first = requests.add(id.clone(), origin("first", "item"), command("sample")).unwrap();
        assert_eq!(requests.resolve(&id, None), Resolution::Resolved(first));
    }
    let id = NativeId::Number(514);
    let first_origin = origin("first", "item");
    let first = requests.add(id.clone(), first_origin.clone(), command("sample")).unwrap();
    assert_eq!(requests.resolve(&id, None), Resolution::Resolved(first));
    let next = requests.add(id.clone(), origin("next", "item"), command("next sample")).unwrap();
    assert_eq!(requests.resolve(&id, Some(&first_origin)), Resolution::Ignored);
    let Resolution::Query(ticket) = requests.resolve(&id, None) else { panic!("missing ambiguity proof"); };
    assert!(requests.card(next).unwrap().needs_confirmation);
    assert!(requests.answer(next, Answer::Accept).is_err());
    assert_eq!(requests.reconcile(ticket, true), Resolution::Ignored);
    assert!(!requests.card(next).unwrap().needs_confirmation);
    let Resolution::Query(ticket) = requests.resolve(&id, None) else { panic!("missing current request proof"); };
    assert_eq!(requests.reconcile(ticket, false), Resolution::Resolved(next));
    assert!(requests.card(next).is_none());
}

#[test]
fn c1r_005_revised_approval_requires_its_exact_displayed_version() {
    let mut requests = Interactions::default();
    let id = NativeId::Number(1);
    let first = requests.add(id, origin("fixture-turn", "edit"), command("first sample")).unwrap();
    let next = requests.revise(first, command("changed sample")).unwrap();
    assert_ne!(first, next);
    assert!(requests.answer(first, Answer::Accept).is_err());
    assert_eq!(requests.answer(next, Answer::Accept).unwrap(), json!({"decision":"accept"}));
}
