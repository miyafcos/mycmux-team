use crate::session_state::seat_hub::seat_hub;
use crate::session_state::seat_inputs::{seat_inputs, SeatInputs, SeatTab};
use crate::session_state::{unix_epoch_millis, SessionStateStore};
use crate::util::task::run_blocking_value;
use crate::window_registry::WindowRegistry;
use serde::Deserialize;
use tauri::Manager;

/// The tabs of the calling window, sent whenever the list changes.
#[tauri::command]
pub async fn seat_set_tabs(window: tauri::Window, tabs: Vec<SeatTab>, publication_id: Option<String>) {
    let number = {
        let state = window.state::<crate::AppState>();
        begin_list(&mut seat_inputs(), &state.window_registry, window.label(), publication_id.as_deref())
    };
    let Some(number) = number else { return };
    run_blocking_value("seat_set_tabs", move || set_tabs(window.label(), number, tabs)).await;
}

fn begin_list(inputs: &mut SeatInputs, registry: &WindowRegistry, window: &str, publisher: Option<&str>) -> Option<u64> {
    // Labels are reused. Only the window that currently owns this label can publish.
    registry.close_intent_document(window, publisher)?;
    Some(inputs.begin_list(window))
}

fn set_tabs(window: &str, number: u64, mut tabs: Vec<SeatTab>) {
    // The record outlasts what a window remembers: a restart, a reopened tab, `/clear`.
    let ids: Vec<(&str, Option<&str>)> =
        tabs.iter().map(|tab| (tab.session_id.as_str(), tab.agent_session_id.as_deref())).collect();
    let marked = crate::human_sent::link(&ids);
    for (tab, marked) in tabs.iter_mut().zip(marked) {
        tab.human_wrote |= marked;
    }
    if seat_inputs().finish_list(window, number, tabs) {
        seat_hub().wake();
    }
}

/// Changes the marks of a tab's conversation, or of the tab until that is known.
fn mark(session_id: &str, reply: Option<&ShownReply>, change: impl FnOnce(&mut SeatInputs, &str)) {
    let shown = seat_hub().shown(session_id).map(|key| key.id);
    // A binding can change before the next seat arrives. Background work has no notification.
    if let (Some(reply), Some(name)) = (reply, shown.as_deref()) {
        let same = match reply.attention_id.as_deref() {
            Some(id) => id.strip_prefix(name).is_some_and(|rest| rest.starts_with(':')),
            None => reply.agent_session_id.is_some(),
        };
        if !same {
            return;
        }
    }
    let mut inputs = seat_inputs();
    let name = inputs.name_of(session_id, shown);
    if let Some(expected) = reply.and_then(|r| r.agent_session_id.as_deref()) {
        if name.as_deref() != Some(expected) {
            return;
        }
    }
    let name = name.unwrap_or_else(|| {
        inputs.keep_for(session_id);
        session_id.to_string()
    });
    change(&mut inputs, &name);
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ShownReply {
    turn_ended_at: u64,
    attention_id: Option<String>,
    agent_session_id: Option<String>,
}

/// The window reports the replies it actually showed, in the same order as the tabs.
#[tauri::command]
pub fn seat_opened(
    state: tauri::State<'_, crate::AppState>,
    session_ids: Vec<String>,
    replies: Vec<ShownReply>,
) -> Result<(), String> {
    opened(&state.session_state_store, session_ids, Some(replies))
}

fn opened(store: &SessionStateStore, session_ids: Vec<String>, replies: Option<Vec<ShownReply>>) -> Result<(), String> {
    if replies.as_ref().is_some_and(|items| items.len() != session_ids.len()) {
        return Err("invalid session.opened arguments".into());
    }
    let now = unix_epoch_millis();
    for (index, session_id) in session_ids.iter().enumerate() {
        let reply = replies.as_ref().map(|items| &items[index]);
        if let Some(reply) = reply {
            let Some(current) = store.current_projection(session_id) else { continue };
            if current.view.attention.attention_id != reply.attention_id
                || !current.seat.is_some_and(|seat| seat.unread && seat.turn_ended_at == Some(reply.turn_ended_at))
            {
                continue;
            }
        }
        mark(session_id, reply, |inputs, name| inputs.mark_opened(name, now));
    }
    seat_hub().wake();
    Ok(())
}

/// `at` is when the conversation was marked as done; `None` takes the mark away.
/// `brought`: a window hands over what it kept itself up to 0.91.4.
#[tauri::command]
pub fn seat_set_done(session_id: String, at: Option<u64>, brought: Option<bool>, tab_id: Option<String>) {
    mark(&session_id, None, |inputs, name| {
        // A click can precede the window's first list. The phone knows only the terminal.
        let tab = tab_id.or_else(|| {
            inputs.tabs().find(|tab| tab.session_id == session_id).map(|tab| tab.tab_id.clone())
        }).unwrap_or_else(|| session_id.clone());
        match at.filter(|_| brought == Some(true)) {
            Some(at) => inputs.bring_done(&tab, name, at),
            None => inputs.mark_done(&tab, name, at, unix_epoch_millis()),
        }
    });
    seat_hub().wake();
}

/// What the phone tells through the control API. `None` for any other command.
pub(crate) fn from_socket(store: &SessionStateStore, cmd: &str, args: &serde_json::Value) -> Option<Result<(), String>> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Opened {
        session_ids: Vec<String>,
        replies: Option<Vec<ShownReply>>,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Done {
        session_id: String,
        done: bool,
    }
    let invalid = || format!("invalid {cmd} arguments");
    Some(match cmd {
        "session.opened" => match Opened::deserialize(args) {
            Ok(told) if told.replies.is_some() || args.get("replies").is_none() => {
                opened(store, told.session_ids, told.replies)
            }
            _ => Err(invalid()),
        },
        "session.set_done" => Done::deserialize(args)
            .map(|told| seat_set_done(told.session_id, told.done.then(unix_epoch_millis), None, None))
            .map_err(|_| invalid()),
        _ => return None,
    })
}

/// "Do not show again" for conversations that were cut off.
#[tauri::command]
pub fn seat_dismiss(agent_session_ids: Vec<String>) {
    seat_inputs().dismiss(agent_session_ids);
    seat_hub().wake();
}

/// When a new state reached a window, so that the delay from the event to the screen can be
/// read from diag.log. Only ids, the states and times are written, never conversation text.
///
/// `lag_ms` is the time since `since`, which is the moment of the change only for a send,
/// the end of a reply and a question. For the other changes compare `checked_at` (when the
/// backend decided) and `shown_at` with the time of the event itself.
#[tauri::command]
pub async fn seat_shown(
    window: tauri::Window,
    session_id: String,
    state: String,
    previous: Option<String>,
    since: Option<u64>,
    checked_at: Option<u64>,
    hidden: bool,
) {
    let states = (previous.as_deref(), state.as_str());
    let times = [since, checked_at, Some(unix_epoch_millis())];
    let line = shown_line(window.label(), &session_id, states, times, hidden);
    run_blocking_value("seat_shown", move || crate::diag::log(&line)).await;
}

/// `states` is the one before and the new one; `times` is since, checked and shown.
fn shown_line(
    window: &str,
    session_id: &str,
    (previous, state): (Option<&str>, &str),
    [since, checked_at, shown_at]: [Option<u64>; 3],
    hidden: bool,
) -> String {
    let word = |text: &str| -> String {
        text.chars()
            .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
            .take(128) // a session id is 77 characters or more
            .collect()
    };
    let number = |value: Option<u64>| value.map_or_else(|| "-".to_string(), |v| v.to_string());
    let lag = since.zip(shown_at).map(|(since, shown)| shown.saturating_sub(since));
    format!(
        "[seat] shown window={} session={} previous={} state={} since={} checked_at={} shown_at={} lag_ms={} hidden={hidden}",
        word(window),
        word(session_id),
        previous.map_or_else(|| "-".to_string(), word),
        word(state),
        number(since),
        number(checked_at),
        number(shown_at),
        number(lag)
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_late_parent_list_cannot_hide_review_after_its_window_closed_or_was_reused() {
        let mut inputs = SeatInputs::default();
        let registry = WindowRegistry::new();
        let label = "mycmux-w1";
        let first = registry.register_fragment_publisher(label);
        let parent: SeatTab = serde_json::from_value(json!({"tabId":"parent","sessionId":"p",
            "agentSessionId":"asker","dormant":false,"humanWrote":false})).unwrap();
        let child = SeatTab {
            tab_id: "child".into(), session_id: "c".into(), agent_session_id: Some("answer".into()),
            parent_tab_id: Some("parent".into()), ..parent.clone()
        };
        let hidden = |inputs: &SeatInputs| inputs.context("c", "answer", |_| false, |_| None).child;
        inputs.set_tabs("main", vec![child]);
        inputs.set_tabs(label, vec![parent.clone()]);
        assert!(hidden(&inputs));
        let pending = begin_list(&mut inputs, &registry, label, Some(&first)).unwrap();
        registry.unregister_fragment_publisher(label);
        inputs.drop_window(label);
        assert!(!inputs.finish_list(label, pending, vec![parent.clone()]));
        assert!(!hidden(&inputs));

        let second = registry.register_fragment_publisher(label);
        assert!(begin_list(&mut inputs, &registry, label, Some(&first)).is_none());
        let older = begin_list(&mut inputs, &registry, label, Some(&second)).unwrap();
        let latest = begin_list(&mut inputs, &registry, label, Some(&second)).unwrap();
        assert!(inputs.finish_list(label, latest, vec![]));
        assert!(!inputs.finish_list(label, older, vec![parent]));
        assert!(!hidden(&inputs));
    }

    #[test]
    fn the_phone_marks_the_conversation_of_a_tab() {
        let store = SessionStateStore::new();
        let told = |cmd: &str, args: serde_json::Value| from_socket(&store, cmd, &args);
        let kept = || {
            let marks = seat_inputs().marks();
            (marks.opened_at.contains_key("phone-talk"), marks.done_at.contains_key("phone-talk"))
        };
        let tab = json!({"tabId": "t", "sessionId": "phone-pty", "agentKind": "claude", "agentSessionId": "phone-talk",
            "dormant": false, "humanWrote": false});
        seat_inputs().set_tabs("window of the phone", vec![serde_json::from_value(tab).unwrap()]);
        assert_eq!(told("session.opened", json!({"session_ids": ["phone-pty"]})), Some(Ok(())));
        assert_eq!(kept(), (true, false));
        assert_eq!(told("session.set_done", json!({"session_id": "phone-pty", "done": true})), Some(Ok(())));
        assert_eq!(kept(), (true, true));
        assert_eq!(told("session.set_done", json!({"session_id": "phone-pty", "done": false})), Some(Ok(())));
        assert_eq!(kept(), (true, false));
        let refused = [
            ("session.set_done", json!({"session_id": "phone-pty"})),
            ("session.set_done", json!({"session_id": "phone-pty", "done": "yes"})),
            ("session.set_done", json!({"session_id": "phone-pty", "done": true, "at": 5})),
            ("session.opened", json!({"session_ids": "phone-pty"})),
            ("session.opened", json!({"session_ids": ["phone-pty"], "replies": null})),
            ("session.opened", json!({"session_ids": ["phone-pty"], "replies": []})),
            ("session.opened", json!({"session_ids": ["phone-pty"], "replies": [{}]})),
            ("session.opened", json!(null)),
        ];
        for (cmd, args) in refused {
            assert_eq!(told(cmd, args), Some(Err(format!("invalid {cmd} arguments"))));
        }
        assert_eq!(kept(), (true, false));
        assert_eq!(told("session.state_view", json!({})), None);
    }

    #[test]
    fn a_late_opening_cannot_mark_a_different_conversation_or_reply() {
        use crate::session_state::seat::{Seat, SeatKind};
        use crate::session_state::seat_hub::ConversationKey;
        use crate::session_state::DecidedSeat;

        let store = SessionStateStore::new();
        let tab = "delayed-open-pty";
        let bind = |id: &str| seat_hub().bind(tab, ConversationKey {
            kind: "codex".into(), id: id.into(), account_id: None,
        });
        let publish = |id: &str, end: u64| {
            let mut seat = Seat::new(SeatKind::Ended, end);
            seat.unread = true;
            seat.turn_ended_at = Some(end);
            store.set_seat(tab, DecidedSeat { seat, attention_id: Some(id.into()) });
        };
        let opened = |id: &str| seat_inputs().marks().opened_at.contains_key(id);
        let report = |id: &str, end: u64| json!({
            "session_ids": [tab], "replies": [{"attention_id": id, "turn_ended_at": end}]
        });
        let tell = |args| from_socket(&store, "session.opened", &args);
        bind("first-talk");
        publish("first-talk:row", 100);
        let late = report("first-talk:row", 100);
        bind("next-talk");
        // The binding can change even before the next seat is published.
        assert_eq!(tell(late.clone()), Some(Ok(())));
        assert!(!opened("next-talk"));
        publish("next-talk:row", 100);
        assert_eq!(tell(late), Some(Ok(())));
        assert!(!opened("next-talk"));
        publish("next-talk:row", 200);
        assert_eq!(tell(report("next-talk:row", 100)), Some(Ok(())));
        assert_eq!(tell(report("next-talk:older", 200)), Some(Ok(())));
        assert!(!opened("next-talk"));
        assert_eq!(tell(report("next-talk:row", 200)), Some(Ok(())));
        assert!(opened("next-talk"));
        assert!(!opened("first-talk"));

        bind("busy-talk");
        let mut seat = Seat::new(SeatKind::Background, 300);
        seat.unread = true;
        seat.turn_ended_at = Some(300);
        store.set_seat(tab, DecidedSeat { seat, attention_id: Some("busy-talk:row".into()) });
        let background = |id: &str| json!({
            "session_ids": [tab], "replies": [{"agent_session_id": id, "turn_ended_at": 300}]
        });
        assert_eq!(tell(background("next-talk")), Some(Ok(())));
        assert!(!opened("busy-talk"));
        assert_eq!(tell(background("busy-talk")), Some(Ok(())));
        assert!(opened("busy-talk"));
        seat_hub().close_tab(tab);
    }

    #[test]
    fn what_a_window_kept_itself_does_not_undo_what_came_later() {
        let done = || seat_inputs().done_at("brought-talk");
        let tab = json!({"tabId": "t", "sessionId": "brought-pty", "agentKind": "claude", "agentSessionId": "brought-talk",
            "dormant": false, "humanWrote": false});
        seat_inputs().set_tabs("window that kept a mark", vec![serde_json::from_value(tab).unwrap()]);
        seat_set_done("brought-pty".into(), Some(1_000), Some(true), Some("t".into()));
        assert_eq!(done(), Some(1_000));
        let away = json!({"session_id": "brought-pty", "done": false});
        assert_eq!(from_socket(&SessionStateStore::new(), "session.set_done", &away), Some(Ok(())));
        seat_set_done("brought-pty".into(), Some(1_000), Some(true), Some("t".into()));
        assert_eq!(done(), None, "the phone took it away");
        seat_set_done("brought-pty".into(), Some(2_000), None, Some("t".into()));
        assert_eq!(done(), Some(2_000));
    }

    #[test]
    fn a_shown_state_is_one_line_of_ids_and_times() {
        let times = [Some(5), Some(900), Some(1205)];
        assert_eq!(
            shown_line("main", "pty 1\nx", (Some("work ing"), "needs_answer"), times, true),
            "[seat] shown window=main session=pty1x previous=working state=needs_answer since=5 \
             checked_at=900 shown_at=1205 lag_ms=1200 hidden=true"
        );
        assert_eq!(
            shown_line("main", "pty-2", (None, "idle"), [None, None, Some(7)], false),
            "[seat] shown window=main session=pty-2 previous=- state=idle since=- checked_at=- \
             shown_at=7 lag_ms=- hidden=false"
        );
    }
}
