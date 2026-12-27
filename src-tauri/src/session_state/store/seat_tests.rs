use super::*;
use crate::session_state::seat::{SeatAsk, SeatAskKind, SeatKind};
use crate::session_state::{Activity, AttentionKind, Lifecycle, MonitorStatus, OutputOrigin};
use std::sync::atomic::{AtomicU64, Ordering};

struct Fixture {
    store: SessionStateStore,
    clock: Arc<AtomicU64>,
    told: Arc<Mutex<Vec<ProjectedSession>>>,
}

fn fixture() -> Fixture {
    let clock = Arc::new(AtomicU64::new(1_000));
    let source = clock.clone();
    let store = SessionStateStore::with_clock(Arc::new(move || source.load(Ordering::SeqCst)));
    let told = Arc::new(Mutex::new(Vec::new()));
    let sink = told.clone();
    store.set_change_listener(Arc::new(move |projected| sink.lock().unwrap().push(projected)));
    Fixture { store, clock, told }
}

fn decided(kind: SeatKind, attention_id: Option<&str>) -> DecidedSeat {
    DecidedSeat {
        seat: Seat::new(kind, 1),
        attention_id: attention_id.map(str::to_string),
    }
}

fn shell_context() -> SeatContext {
    SeatContext {
        listed: true,
        ..SeatContext::default()
    }
}

#[test]
fn every_reader_gets_the_answer_of_the_seat() {
    let f = fixture();
    f.store.ingest("a", Evidence::monitor_status(10, 1, MonitorStatus::Working, None));
    let mut asks = decided(SeatKind::NeedsAnswer, Some("talk:tool"));
    asks.seat.ask = Some(SeatAsk { kind: SeatAskKind::Approval, since: 30, newest: 30, count: 1, blocking: true });
    f.store.set_seat("a", asks);

    let projection = f.store.current_projection("a").unwrap();
    let view = f.store.current_view("a").unwrap();
    let guarded = f.store.with_current_view("a", |view| view.clone()).unwrap();
    let listed = f.store.snapshot(None).sessions.remove(0);
    assert_eq!(projection.ui_state, UiSessionState::Waiting);
    assert_eq!(listed.ui_state, UiSessionState::Waiting);
    assert_eq!(view.attention.kind, AttentionKind::Approval);
    assert_eq!(view.attention.attention_id.as_deref(), Some("talk:tool"));
    assert_eq!(view, projection.view);
    assert_eq!(view, guarded);
    assert_eq!(view, listed.view);
    assert_eq!(listed.seat, projection.seat);
    // The evidence itself is untouched, and the next report does not undo the seat.
    assert_eq!(f.store.evidence_view("a").unwrap().attention.kind, AttentionKind::None);
    f.store.ingest("a", Evidence::monitor_status(40, 1, MonitorStatus::Idle, None));
    let after = f.store.current_projection("a").unwrap();
    assert_eq!((after.ui_state, after.view.activity), (UiSessionState::Waiting, Activity::Idle));
}

#[test]
fn a_codex_reply_stays_unread_after_exit_until_it_is_opened() {
    use crate::session_state::seat_event::{SeatCli, SeatEvent};
    use crate::session_state::seat_facts::{derive_seat, SeatFacts};
    use crate::session_state::seat_inputs::seat_inputs;
    use serde_json::json;

    let f = fixture();
    let id = "sweep-reply-session";
    let talk = "sweep-reply-talk";
    seat_inputs().set_tabs(id, vec![serde_json::from_value(json!({
        "tabId": "sweep-reply-tab", "sessionId": id, "agentSessionId": talk,
        "agentKind": "codex", "dormant": false, "humanWrote": false,
    })).unwrap()]);
    seat_inputs().mark_opened(talk, 500);
    let mut facts = SeatFacts::new(SeatCli::Codex);
    facts.apply(500, SeatEvent::Conversation(talk.into()));
    facts.apply(1_000, SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_started", "turn_id": "one"}})));
    facts.apply(2_000, SeatEvent::Record(json!({"type": "event_msg", "payload": {"type": "task_complete", "last_agent_message": "x"}})));
    let publish = |facts: &SeatFacts, now| f.store.set_seat(id, DecidedSeat {
        seat: derive_seat(facts, now),
        attention_id: facts.attention_id(now),
    });
    let current = || {
        let seat = f.store.snapshot(Some(id)).sessions.remove(0).seat.unwrap();
        (seat.kind, seat.unread)
    };
    publish(&facts, 2_500);
    assert_eq!(current(), (SeatKind::Ended, true));
    facts.apply(3_000, SeatEvent::Process { process: None, last_seen: None });
    publish(&facts, 3_100);
    publish(&facts, 3_200);
    assert_eq!(current(), (SeatKind::Stopped, true));
    seat_inputs().mark_opened(talk, 3_500);
    assert_eq!(current(), (SeatKind::Stopped, false));
    assert!(!f.told.lock().unwrap().last().unwrap().seat.as_ref().unwrap().unread);
    seat_inputs().drop_window(id);
}

#[test]
fn an_unread_mark_is_not_carried_to_another_reply_or_conversation() {
    let f = fixture();
    for (reply, ended) in [("other:1", 2_000), ("talk:1", 3_000)] {
        let mut first = decided(SeatKind::Ended, Some("talk:1"));
        first.seat.unread = true;
        first.seat.turn_ended_at = Some(2_000);
        f.store.set_seat("changed", first);
        let mut next = decided(SeatKind::Stopped, Some(reply));
        next.seat.turn_ended_at = Some(ended);
        f.store.set_seat("changed", next);
        assert!(!f.store.current_projection("changed").unwrap().seat.unwrap().unread);
    }
}

#[test]
fn only_news_is_told() {
    let f = fixture();
    f.store.set_seat("a", decided(SeatKind::Ended, Some("talk:1")));
    let mut again = decided(SeatKind::Ended, Some("talk:1"));
    again.seat.checked_at = 99;
    f.store.set_seat("a", again);
    assert_eq!(f.told.lock().unwrap().len(), 1);
    f.store.set_seat("a", decided(SeatKind::Ended, Some("talk:2")));
    f.store.set_seat("a", decided(SeatKind::Working, None));
    let revisions: Vec<_> = f.told.lock().unwrap().iter().map(|told| told.view.session_revision).collect();
    assert_eq!(revisions, [1, 2, 3]);
}

#[test]
fn a_tab_without_a_terminal_has_a_seat_until_it_is_closed() {
    let f = fixture();
    f.store.set_seat("asleep", decided(SeatKind::Ended, None));
    let listed = f.store.snapshot(None).sessions.remove(0);
    assert_eq!((listed.view.session_epoch, listed.view.lifecycle), (None, Lifecycle::Unknown));
    f.store.clear_seat("asleep");
    assert!(f.store.snapshot(None).sessions.is_empty());
    // Its terminal starts later: the seat stays, and closing keeps the evidence.
    f.store.set_seat("asleep", decided(SeatKind::Idle, None));
    f.store.ingest("asleep", Evidence::socket_lifecycle(10, 1, Lifecycle::Alive));
    assert_eq!(f.store.current_projection("asleep").unwrap().seat.unwrap().kind, SeatKind::Idle);
    f.store.clear_seat("asleep");
    let left = f.store.current_projection("asleep").unwrap();
    assert_eq!((left.view.lifecycle, left.seat), (Lifecycle::Alive, None));
}

#[test]
fn a_shell_is_judged_by_its_terminal_and_a_readable_cli_waits_for_its_seat() {
    let f = fixture();
    f.store.ingest("shell", Evidence::monitor_status(900, 1, MonitorStatus::Working, None));
    f.store.ingest("shell", Evidence::last_output(1_000, 1, OutputOrigin::Pty));
    let kind = || f.store.current_projection("shell").unwrap().seat.map(|seat| seat.kind);
    assert_eq!(kind(), None, "its window has not listed it yet");
    f.store.set_seat_context("shell", shell_context());
    assert_eq!(kind(), Some(SeatKind::Working));
    assert_eq!(f.told.lock().unwrap().last().unwrap().seat.as_ref().unwrap().kind, SeatKind::Working);
    f.clock.store(1_000 + crate::session_state::QUIET_AFTER_MS, Ordering::SeqCst);
    assert_eq!(kind(), Some(SeatKind::Idle));

    f.store.set_seat_context("shell", SeatContext { readable: true, ..shell_context() });
    assert_eq!(kind(), None);
    f.store.set_seat("shell", decided(SeatKind::Background, None));
    assert_eq!(kind(), Some(SeatKind::Background));
}

#[test]
fn a_cli_judged_by_its_terminal_does_not_keep_the_answer_of_the_one_before_it() {
    let f = fixture();
    let shown = || f.store.current_projection("pane").unwrap();
    // Codex answered and left, and Gemini works in the same terminal.
    f.store.set_seat("pane", decided(SeatKind::Stopped, Some("talk:1")));
    f.store.ingest("pane", Evidence::monitor_status(900, 1, MonitorStatus::Working, None));
    f.store.ingest("pane", Evidence::last_output(1_000, 1, OutputOrigin::Pty));
    assert_eq!(shown().seat.unwrap().kind, SeatKind::Stopped);
    let before = f.told.lock().unwrap().len();
    assert!(f.store.set_seat_context("pane", shell_context()));
    assert_eq!(shown().seat.unwrap().kind, SeatKind::Working);
    assert_eq!(shown().view.attention.kind, AttentionKind::None);
    assert!(f.store.set_seat_context("pane", shell_context()));
    let told = f.told.lock().unwrap();
    assert_eq!(told.len(), before + 1, "the change is told once");
    assert_eq!(told.last().unwrap().seat.as_ref().unwrap().kind, SeatKind::Working);
}

#[test]
fn a_listed_terminal_has_a_seat_before_its_first_observation() {
    let f = fixture();
    let id = "unopened-gemini";
    let listed = SeatContext { dormant: true, ..shell_context() };
    assert!(f.store.set_seat_context(id, listed.clone()));
    assert!(f.store.set_seat_context(id, listed));
    let seat = f.store.snapshot(Some(id)).sessions.remove(0).seat.unwrap();
    assert!(seat.dormant && !seat.needs_you && !seat.unread);
    assert_eq!(seat.kind, SeatKind::Unknown);
    let told = f.told.lock().unwrap();
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].seat.as_ref(), Some(&seat));
    drop(told);
    f.store.set_seat_context(id, shell_context());
    f.store.ingest(id, Evidence::monitor_status(1_000, 1, MonitorStatus::Working, None));
    f.store.ingest(id, Evidence::last_output(1_000, 1, OutputOrigin::Pty));
    assert_eq!(f.store.current_projection(id).unwrap().seat.unwrap().kind, SeatKind::Working);
}

#[test]
fn a_context_of_an_unknown_tab_makes_no_record_and_the_same_one_is_no_news() {
    let f = fixture();
    f.store.set_seat_context("web", SeatContext::default());
    assert!(f.store.snapshot(None).sessions.is_empty());
    f.store.ingest("shell", Evidence::monitor_status(10, 1, MonitorStatus::Idle, None));
    let before = f.told.lock().unwrap().len();
    f.store.set_seat_context("shell", shell_context());
    f.store.set_seat_context("shell", shell_context());
    assert_eq!(f.told.lock().unwrap().len(), before + 1);
}
