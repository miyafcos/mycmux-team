//! Replay the stream-json control frames over a pipe. A reply is a local
//! decision on a particular request, never an authorization for later calls.
use super::{
    claude_child::{Mode, Target},
    claude_tests::{connect, emit, init, target},
    claude_wire as wire,
    protocol::{Answer, AnswerSource, Notice},
};
use serde_json::{json, Value};
use tokio::io::{BufReader, DuplexStream};
use uuid::Uuid;

fn ask(i: usize) -> Value {
    serde_json::from_str(include_str!("claude_cases/ask.jsonl").lines().nth(i).unwrap()).unwrap()
}
fn call(t: &Target, req: &Value) -> Value {
    let tool = &req["request"];
    json!({"type":"assistant","session_id":t.session.to_string(),"message":{"role":"assistant","id":"msg",
        "content":[{"type":"tool_use","id":tool["tool_use_id"],"name":tool["tool_name"],"input":tool["input"]}]}})
}
fn result_of(t: &Target, id: &str, source: &str, accepted: bool) -> Value {
    json!({"type":"user","session_id":t.session.to_string(),"message":{"role":"user","content":[
        {"type":"tool_result","tool_use_id":id,"content":"done","is_error":!accepted}]},
        "tool_result_meta":[{"id":id,"permission_decision":{"source":source,"decision":if accepted{"accept"}else{"reject"}}}]})
}
async fn active(t: &Target) -> (wire::Wire, BufReader<DuplexStream>) {
    let (w, kid, _) = active_with_input(t).await;
    (w, kid)
}
async fn active_with_input(t: &Target) -> (wire::Wire, BufReader<DuplexStream>, Uuid) {
    let (out, mut kid) = connect(t, json!(t.mode.name()), "2.1.354").await;
    let mut w = out.unwrap();
    w.send("first").await.unwrap();
    let first = check_user(&wire::read_frame(&mut kid).await.unwrap(), t, "first");
    emit(&mut kid, init(t)).await;
    w.next().await.unwrap();
    (w, kid, first)
}
async fn offer(w: &mut wire::Wire, kid: &mut BufReader<DuplexStream>, t: &Target, req: Value) -> Uuid {
    emit(kid, call(t, &req)).await;
    w.next().await.unwrap();
    emit(kid, req).await;
    match &w.next().await.unwrap()[..] {
        [Notice::Approval { request }] | [Notice::Question { request }] => request.request_id,
        _ => panic!("expected one card"),
    }
}

#[tokio::test]
async fn a_reply_is_once_local_scoped_and_never_an_updated_permission() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for answer in [Answer::Accept, Answer::Decline] {
        let (mut w, mut kid) = active(&t).await;
        let mut req = ask(0);
        req["request"]["permission_suggestions"] =
            json!([{"type":"setMode","mode":"acceptEdits","destination":"session"}]);
        req["request"]["decision_reason_type"] = json!("hook");
        let id = offer(&mut w, &mut kid, &t, req.clone()).await;
        assert!(w.answer(Uuid::new_v4(), &answer, || true).await.is_err());
        assert!(matches!(w.answer(id,&answer,||true).await.unwrap(),
            Notice::RequestResolved{request_id,source:Some(AnswerSource::LocalUi)} if request_id==id));
        let frame = wire::read_frame(&mut kid).await.unwrap();
        let reply = &frame["response"]["response"];
        let yes = matches!(answer, Answer::Accept);
        assert_eq!(frame["response"]["request_id"], req["request_id"]);
        assert_eq!(reply["behavior"], if yes { "allow" } else { "deny" });
        assert!(reply.get("updatedPermissions").is_none());
        if yes {
            assert_eq!(reply["updatedInput"], req["request"]["input"])
        }
        assert!(w.answer(id, &answer, || true).await.is_err());
        emit(&mut kid, result_of(&t, "write-1", if yes { "user_temporary" } else { "user_reject" }, yes)).await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::ToolCompleted { .. }]));
    }
}

#[tokio::test]
async fn no_inference_from_mode_rule_hook_or_missing_metadata_but_a_fictitious_allow_stops() {
    let dir = tempfile::tempdir().unwrap();
    for mode in [Mode::Default, Mode::Auto] {
        let mut t = target(dir.path());
        t.mode = mode;
        for (source, reason) in [
            ("config", "mode"),
            ("config", "rule"),
            ("hook", "hook"),
            ("unknown", "other"),
            ("", ""),
            ("user_temporary", ""),
        ] {
            let (mut w, mut kid) = active(&t).await;
            emit(&mut kid, call(&t, &ask(0))).await;
            w.next().await.unwrap();
            let mut result = result_of(&t, "write-1", source, true);
            result["tool_result_meta"][0]["permission_decision"]["reason_type"] = json!(reason);
            if source.is_empty() {
                result.as_object_mut().unwrap().remove("tool_result_meta");
            }
            emit(&mut kid, result).await;
            if source == "user_temporary" {
                assert_eq!(w.next().await.err(), Some("trial_claude_unconfirmed_permission"));
                assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
            } else {
                w.next().await.unwrap();
            }
        }
    }
}
#[tokio::test]
async fn hook_rejection_and_host_only_failure_never_create_a_card() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for source in ["hook", "config"] {
        let (mut w, mut kid) = active(&t).await;
        emit(&mut kid, call(&t, &ask(0))).await;
        w.next().await.unwrap();
        let mut frame = result_of(&t, "write-1", source, false);
        frame["tool_result_meta"][0]["non_execution_kind"] = json!("permission-rule");
        emit(&mut kid, frame).await;
        assert!(
            matches!(&w.next().await.unwrap()[..],[Notice::ToolCompleted{tool,..}] if tool.status.as_deref()==Some("failed"))
        );
    }
}
#[tokio::test]
async fn a_denial_followed_by_a_claimed_allow_is_fatal() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    w.answer(id, &Answer::Decline, || true).await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    emit(&mut kid, result_of(&t, "write-1", "config", true)).await;
    assert_eq!(w.next().await.err(), Some("trial_claude_unconfirmed_permission"));
}

#[tokio::test]
async fn plan_status_narrows_default_and_auto_until_one_exit_is_approved() {
    for original in [Mode::Default, Mode::Auto] {
        let dir = tempfile::tempdir().unwrap();
        let mut t = target(dir.path());
        t.mode = original;
        let (mut w, mut kid) = active(&t).await;
        let status = |mode: Mode| {
            json!({"type":"system","subtype":"status","permissionMode":mode.name(),
            "session_id":t.session.to_string()})
        };
        emit(&mut kid, status(Mode::Plan)).await;
        let rows = w.next().await.unwrap();
        let [Notice::ConfigurationChanged { configuration }] = &rows[..] else { panic!("mode did not change") };
        assert_eq!(configuration.effective.mode.as_deref(), Some("plan"));
        assert_eq!(configuration.requested.model, t.model);
        assert_eq!(configuration.effective.model.as_deref(), Some("sonnet"));
        emit(&mut kid, status(Mode::Plan)).await;
        assert!(w.next().await.unwrap().is_empty());
        emit(&mut kid, json!({"type":"result","subtype":"success"})).await;
        w.next().await.unwrap();
        w.send("review").await.unwrap();
        wire::read_frame(&mut kid).await.unwrap();
        let mut next = init(&t);
        next["permissionMode"] = json!("plan");
        emit(&mut kid, next).await;
        w.next().await.unwrap();
        let card = offer(&mut w, &mut kid, &t, ask(2)).await;
        w.answer(card, &Answer::Accept, || true).await.unwrap();
        let allow = wire::read_frame(&mut kid).await.unwrap();
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        emit(&mut kid, status(original)).await;
        let rows = w.next().await.unwrap();
        assert!(
            matches!(&rows[..],[Notice::ConfigurationChanged{configuration}] if configuration.effective.mode.as_deref()==Some(original.name()))
        );
        emit(&mut kid, status(Mode::Plan)).await;
        w.next().await.unwrap();
        emit(&mut kid, status(original)).await;
        assert_eq!(w.next().await.err(), Some("trial_claude_permission_mode"), "cannot reuse the grant");
    }
}

#[tokio::test]
async fn a_plan_does_not_authorize_a_different_mode_or_return_after_decline() {
    for approve in [true, false] {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid) = active(&t).await;
        emit(&mut kid, json!({"type":"system","subtype":"status","permissionMode":"plan"})).await;
        w.next().await.unwrap();
        let card = offer(&mut w, &mut kid, &t, ask(2)).await;
        let answer = if approve { Answer::Accept } else { Answer::Decline };
        w.answer(card, &answer, || true).await.unwrap();
        wire::read_frame(&mut kid).await.unwrap();
        emit(&mut kid, json!({"type":"system","subtype":"status","permissionMode":if approve{"auto"}else{"default"}}))
            .await;
        assert_eq!(w.next().await.err(), Some("trial_claude_permission_mode"));
        assert!(w.send("never").await.is_err());
    }
}

#[tokio::test]
async fn plan_acceptance_may_return_to_default_but_never_grants_the_following_write() {
    let dir = tempfile::tempdir().unwrap();
    let mut t = target(dir.path());
    t.mode = Mode::Plan;
    for allowed in [true, false] {
        let (mut w, mut kid) = active(&t).await;
        let id = offer(&mut w, &mut kid, &t, ask(2)).await;
        if allowed {
            w.answer(id, &Answer::Accept, || true).await.unwrap();
            assert_eq!(
                wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["updatedInput"],
                ask(2)["request"]["input"]
            );
        }
        emit(&mut kid, json!({"type":"system","subtype":"status","permissionMode":"default"})).await;
        if !allowed {
            assert_eq!(w.next().await.err(), Some("trial_claude_permission_mode"));
            continue;
        }
        w.next().await.unwrap();
        emit(&mut kid, result_of(&t, "plan-1", "user_temporary", true)).await;
        w.next().await.unwrap();
        let second = offer(&mut w, &mut kid, &t, ask(0)).await;
        assert_ne!(id, second);
        w.answer(second, &Answer::Decline, || true).await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
        emit(&mut kid, json!({"type":"result","session_id":t.session.to_string(),"subtype":"success"})).await;
        w.next().await.unwrap();
        w.send("second").await.unwrap();
        wire::read_frame(&mut kid).await.unwrap();
        let mut begin = init(&t);
        begin["permissionMode"] = json!("default");
        emit(&mut kid, begin).await;
        w.next().await.unwrap();
    }
}

#[tokio::test]
async fn background_completion_starts_a_fresh_timed_turn_at_verified_init_only() {
    for mode in [Mode::Default, Mode::Auto] {
        let dir = tempfile::tempdir().unwrap();
        let mut t = target(dir.path());
        t.mode = mode;
        let (mut w, mut kid) = active(&t).await;
        let first = w.active_turn_id().unwrap().to_owned();
        emit(&mut kid, json!({"type":"result","subtype":"success","turn_index":0})).await;
        let (done, rows) = w.next_for_view().await.unwrap();
        assert_eq!(done.as_deref(), Some(first.as_str()));
        assert!(matches!(rows.last(),Some(Notice::TurnCompleted{status}) if status=="completed"));
        assert!(w.active_turn_id().is_none());

        for frame in [
            json!({"type":"system","subtype":"task_updated"}),
            json!({"type":"system","subtype":"task_notification","status":"completed"}),
            json!({"type":"system","subtype":"background_tasks_changed","count":0}),
            json!({"type":"user","message":{"content":"do not echo"}}),
            json!({"type":"assistant","message":{"content":[{"type":"text","text":"late"}]}}),
            {
                let mut child = init(&t);
                child["parent_tool_use_id"] = json!("child");
                child
            },
        ] {
            emit(&mut kid, frame).await;
            let (id, rows) = w.next_for_view().await.unwrap();
            assert!(id.is_none() && rows.is_empty());
        }
        emit(&mut kid, init(&t)).await;
        let (second, rows) = w.next_for_view().await.unwrap();
        let second = second.unwrap();
        assert_ne!(first, second);
        assert_eq!(w.active_turn_id(), Some(second.as_str()));
        assert!(matches!(&rows[..], [Notice::TurnStarted]));
        assert_eq!(w.send("would collide").await.err(), Some("trial_turn_busy"));
        emit(&mut kid, init(&t)).await;
        assert!(w.next().await.unwrap().is_empty());
        w.expire_for_test();
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::NoResponse { silent: true }]));
        emit(&mut kid, json!({"type":"system","subtype":"status","status":"requesting"})).await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::NoResponse { silent: false }]));
        let id = offer(&mut w, &mut kid, &t, ask(0)).await;
        w.answer(id, &Answer::Decline, || true).await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
        emit(&mut kid, result_of(&t, "write-1", "user_reject", false)).await;
        w.next().await.unwrap();
        emit(&mut kid, json!({"type":"result","subtype":"success","turn_index":1,"result":"continued"})).await;
        let (ended, rows) = w.next_for_view().await.unwrap();
        assert_eq!(ended, Some(second));
        assert!(rows.iter().any(|row|matches!(row,Notice::MessageCompleted{role:super::protocol::Role::Assistant,text,..} if text=="continued")));
        assert!(matches!(rows.last(),Some(Notice::TurnCompleted{status}) if status=="completed"));
        assert!(w.active_turn_id().is_none());
    }
}

#[tokio::test]
async fn a_spontaneous_turn_can_be_interrupted_and_expires_its_card() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    emit(&mut kid, json!({"type":"result","subtype":"success"})).await;
    w.next().await.unwrap();
    emit(&mut kid, init(&t)).await;
    assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnStarted]));
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    assert!(matches!(&w.interrupt().await.unwrap()[..],[Notice::RequestResolved{request_id,..}] if *request_id==id));
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
    assert!(w.answer(id, &Answer::Accept, || true).await.is_err());
    emit(&mut kid, json!({"type":"result","subtype":"error_during_execution"})).await;
    assert!(matches!(w.next().await.unwrap().last(),Some(Notice::TurnCompleted{status}) if status=="interrupted"));
    assert!(w.active_turn_id().is_none());
}

#[tokio::test]
async fn an_idle_init_must_follow_a_real_turn_and_still_match_the_connection() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    emit(&mut kid, init(&t)).await;
    assert!(w.next().await.unwrap().is_empty());
    assert!(w.active_turn_id().is_none());
    for (key, bad, code) in [
        ("permissionMode", "auto", "trial_claude_permission_mode"),
        ("cwd", "different", "trial_claude_cwd_mismatch"),
        ("session_id", "other", "trial_claude_session_mismatch"),
    ] {
        let (mut w, mut kid) = active(&t).await;
        emit(&mut kid, json!({"type":"result","subtype":"success"})).await;
        w.next().await.unwrap();
        let mut frame = init(&t);
        frame[key] = json!(bad);
        emit(&mut kid, frame).await;
        assert_eq!(w.next().await.err(), Some(code));
        assert!(w.active_turn_id().is_none());
    }
}

#[tokio::test]
async fn multiple_additions_are_each_published_once_and_never_resent_at_the_next_init() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let first = w.active_turn_id().unwrap().to_owned();
    let mut ids = std::collections::BTreeSet::new();
    for text in ["first addition\nsecond line", "  next addition  "] {
        let (turn, rows) = w.steer_checked(&first, text, || true).await.unwrap();
        assert!(turn.is_none(), "the CLI does not identify the future reply");
        assert!(matches!(&rows[..], [Notice::MessageStarted{item_id,role:super::protocol::Role::User},
            Notice::MessageCompleted{item_id:end,role:super::protocol::Role::User,text:body,cleared:false}]
            if item_id==end && body==text && ids.insert(item_id.clone())));
        check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, text);
        assert_eq!(w.active_turn_id(), Some(first.as_str()));
        emit(&mut kid, wire::user(t.session, text, Uuid::new_v4())).await;
        assert!(w.next().await.unwrap().is_empty(), "no duplicate from a replay");
    }
    emit(
        &mut kid,
        json!({"type":"result","subtype":"success","result":"original","turn_index":0,"queued_turn_count":0}),
    )
    .await;
    let (id, rows) = w.next_for_view().await.unwrap();
    assert_eq!(id.as_deref(), Some(first.as_str()));
    assert!(rows.iter().any(|n| matches!(n,Notice::MessageCompleted{text,..} if text=="original")));
    assert!(!rows.iter().any(|n| matches!(n, Notice::MessageCompleted { role: super::protocol::Role::User, .. })));
    assert_eq!(w.send("third").await.err(), Some("trial_turn_busy"));
    assert!(w.steer_checked(&first, "too late", || true).await.is_err());
    emit(&mut kid, init(&t)).await;
    let (id, rows) = w.next_for_view().await.unwrap();
    assert_ne!(id.as_deref(), Some(first.as_str()));
    assert_eq!(id.as_deref(), w.active_turn_id());
    assert!(matches!(&rows[..], [Notice::TurnStarted]));
    emit(&mut kid, init(&t)).await;
    assert!(w.next().await.unwrap().is_empty());
    emit(&mut kid, json!({"type":"result","subtype":"success","turn_index":1})).await;
    w.next().await.unwrap();
    w.send("third").await.unwrap();
    check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "third");
}

#[tokio::test]
async fn a_background_notification_and_an_addition_can_arrive_in_either_order() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for task_first in [true, false] {
        let (mut w, mut kid) = active(&t).await;
        let first = w.active_turn_id().unwrap().to_owned();
        for task in [task_first, !task_first] {
            if task {
                emit(&mut kid, json!({"type":"system","subtype":"task_notification","status":"completed"})).await;
                assert!(w.next().await.unwrap().is_empty());
            } else {
                let (turn, rows) = w.steer_checked(&first, "add", || true).await.unwrap();
                assert!(turn.is_none());
                assert!(
                    matches!(rows.last(),Some(Notice::MessageCompleted{role:super::protocol::Role::User,text,..}) if text=="add")
                );
                check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "add");
            }
        }
        emit(&mut kid, json!({"type":"result","subtype":"success","turn_index":0,"queued_turn_count":0})).await;
        w.next().await.unwrap();
        let mut previous = first;
        let replies = if task_first { ["background", "addition"] } else { ["addition", "background"] };
        for (n, reply) in replies.into_iter().enumerate() {
            emit(&mut kid, init(&t)).await;
            let (id, rows) = w.next_for_view().await.unwrap();
            assert!(matches!(&rows[..], [Notice::TurnStarted]));
            assert_ne!(id.as_ref(), Some(&previous));
            previous = id.unwrap();
            emit(
                &mut kid,
                json!({"type":"result","subtype":"success","result":reply,"turn_index":n+1,"queued_turn_count":0}),
            )
            .await;
            let (end, rows) = w.next_for_view().await.unwrap();
            assert_eq!(end.as_ref(), Some(&previous));
            assert!(rows.iter().any(
                |n| matches!(n,Notice::MessageCompleted{role:super::protocol::Role::Assistant,text,..} if text==reply)
            ));
            assert!(!rows
                .iter()
                .any(|n| matches!(n, Notice::MessageCompleted { role: super::protocol::Role::User, .. })));
        }
    }
}

#[tokio::test]
async fn a_stream_update_cannot_tear_an_addition_in_half() {
    use tokio::io::AsyncBufReadExt;
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let turn = w.active_turn_id().unwrap().to_owned();
    let text = "x".repeat(128 * 1024);
    let reader = async {
        assert!(!kid.fill_buf().await.unwrap().is_empty());
        emit(&mut kid, json!({"type":"system","subtype":"status","status":"requesting"})).await;
        tokio::task::yield_now().await;
        wire::read_frame(&mut kid).await.unwrap()
    };
    let (sent, received) = tokio::join!(w.steer_checked(&turn, &text, || true), reader);
    assert!(sent.is_ok());
    check_user(&received, &t, &text);
    w.next().await.unwrap();
    assert_eq!(w.active_turn_id(), Some(turn.as_str()));
}

#[tokio::test]
async fn stale_empty_oversize_session_changing_or_busy_additions_never_reach_the_pipe() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let turn = w.active_turn_id().unwrap().to_owned();
    assert!(w.steer_checked("stale", "wrong", || true).await.is_err());
    assert_eq!(w.steer_checked(&turn, "account changed", || false).await.err(), Some("trial_claude_stale_request"));
    for text in ["/clear", "/new test", "/reset\nnext"] {
        assert_eq!(w.steer_checked(&turn, text, || true).await.err(), Some("trial_claude_session_command"));
    }
    assert!(w.steer_checked(&turn, "  ", || true).await.is_err());
    assert!(w.steer_checked(&turn, &"x".repeat(256 * 1024 + 1), || true).await.is_err());
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    assert!(w.steer_checked(&turn, "pending", || true).await.is_err());
    w.answer(id, &Answer::Decline, || true).await.unwrap();
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
    w.interrupt().await.unwrap();
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
    assert!(w.steer_checked(&turn, "cancelling", || true).await.is_err());
    emit(&mut kid, json!({"type":"result","subtype":"error_during_execution"})).await;
    w.next().await.unwrap();
    w.send("next").await.unwrap();
    check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "next");
    let second = w.active_turn_id().unwrap().to_owned();
    assert!(w.steer_checked(&second, "unverified", || true).await.is_err());
    emit(&mut kid, init(&t)).await;
    w.next().await.unwrap();
    assert!(w.steer_checked(&turn, "old", || true).await.is_err());
    let (_, sent) = w.steer_checked(&second, "ok", || true).await.unwrap();
    check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "ok");
    drop(kid);
    assert!(w.next().await.is_err());
    assert!(
        matches!(sent.last(),Some(Notice::MessageCompleted{role:super::protocol::Role::User,text,..}) if text=="ok")
    );
}

fn check_user(frame: &Value, t: &Target, text: &str) -> Uuid {
    let id = Uuid::parse_str(frame["uuid"].as_str().unwrap()).unwrap();
    assert_eq!(*frame, wire::user(t.session, text, id));
    id
}

#[tokio::test]
async fn consumed_additions_release_the_turn_without_waiting_for_another_init() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    w.send("initial").await.unwrap();
    let first = check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "initial");
    emit(&mut kid, init(&t)).await;
    w.next().await.unwrap();
    let turn = w.active_turn_id().unwrap().to_owned();
    let mut ids = vec![first];
    for text in ["A", "B"] {
        let (link, rows) = w.steer_checked(&turn, text, || true).await.unwrap();
        assert!(link.is_none());
        let extra = check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, text);
        assert!(!ids.contains(&extra));
        assert!(
            matches!(rows.last(), Some(Notice::MessageCompleted {item_id,role:super::protocol::Role::User,text:body,..}) if *item_id==extra.to_string()&&body==text)
        );
        ids.push(extra);
    }
    ids.insert(1, Uuid::new_v4());
    emit(
        &mut kid,
        json!({"type":"result","subtype":"success","user_message_uuid":first,"user_message_uuids":ids,
            "begun_message_ids":["msg_tool","msg_text"],"queued_turn_count":0,"result_index":0}),
    )
    .await;
    assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
    w.send("one more").await.unwrap();
    check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "one more");
}

#[tokio::test]
async fn a_partial_unknown_or_absent_id_list_waits_at_most_five_seconds_without_false_silence() {
    use tokio::time::{timeout, Duration, Instant};
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let mut sessions = vec![];
    for kind in 0..5 {
        let (mut w, mut kid, first) = active_with_input(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        let mut ids = vec![];
        for text in ["A", "B"] {
            w.steer_checked(&turn, text, || true).await.unwrap();
            ids.push(check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, text));
        }
        let mut result = json!({"type":"result","subtype":"success","queued_turn_count":0,"result_index":0});
        match kind {
            // The initial input was consumed. Only the additions are in doubt.
            0 => result["user_message_uuids"] = json!([first, ids[0], ids[0], Uuid::new_v4()]),
            1 => result["user_message_uuids"] = json!([first]),
            2 => result["user_message_uuids"] = json!({"unexpected":ids}),
            3 => {
                result["begun_message_ids"] = json!(ids);
                result["user_message_uuid"] = json!(ids[0]);
            }
            4 => result["user_message_uuids"] = json!([first, Uuid::new_v4()]),
            _ => {}
        }
        emit(&mut kid, result).await;
        let start = Instant::now();
        w.next().await.unwrap();
        assert_eq!(w.send("too soon").await.err(), Some("trial_turn_busy"));
        sessions.push((w, kid, start));
    }
    let ready_at = Instant::now() + Duration::from_secs(5);
    for (i, (mut w, mut kid, start)) in sessions.into_iter().enumerate() {
        if i != 1 {
            let idle = timeout(Duration::from_secs(7), w.next()).await.expect("not a 120-second wait").unwrap();
            assert!(idle.is_empty(), "an unconfirmed addition is not a silent CLI");
            assert!(start.elapsed() >= Duration::from_secs(5));
        } else {
            // send() must also work if the owner never polled next() during the gap.
            tokio::time::sleep_until(ready_at).await;
        }
        if i == 0 {
            emit(&mut kid, init(&t)).await;
            let (id, rows) = w.next_for_view().await.unwrap();
            assert!(id.is_some() && matches!(&rows[..], [Notice::TurnStarted]));
            emit(&mut kid, json!({"type":"result","subtype":"success"})).await;
            assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
        }
        w.send("available").await.unwrap();
        check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "available");
    }
}

#[tokio::test]
async fn stopping_or_closing_never_sends_a_pending_addition_a_second_time() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for close in [false, true] {
        let (mut w, mut kid) = active(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        let (id, events) = w.steer_checked(&turn, "addition", || true).await.unwrap();
        assert!(id.is_none() && events.len() == 2);
        check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "addition");
        let cancelled = json!({"type":"result","subtype":"error_during_execution","is_error":true,"user_message_uuids":[Uuid::new_v4()]});
        if close {
            let child = async {
                assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
                emit(&mut kid, cancelled).await;
                kid.get_mut().shutdown().await.unwrap();
                let mut remaining = vec![];
                kid.read_to_end(&mut remaining).await.unwrap();
                assert!(remaining.is_empty());
            };
            let (closed, ()) = tokio::join!(w.close(), child);
            closed.unwrap();
            assert!(w.send("never").await.is_err());
        } else {
            w.interrupt().await.unwrap();
            assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
            emit(&mut kid, cancelled).await;
            assert!(matches!(&w.next().await.unwrap()[..],[Notice::TurnCompleted{status}] if status=="interrupted"));
            emit(&mut kid, init(&t)).await;
            let (next, rows) = w.next_for_view().await.unwrap();
            assert_ne!(next.as_ref(), Some(&turn));
            assert!(matches!(&rows[..], [Notice::TurnStarted]));
            // The unsupported child has started the queued addition. The
            // one automatic interrupt must already be the next command.
            assert_eq!(w.interrupt().await.err(), Some("trial_claude_not_interruptible"));
            assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"], json!({"subtype":"interrupt"}));
            emit(&mut kid, json!({"type":"result","subtype":"error_during_execution"})).await;
            w.next().await.unwrap();
            emit(&mut kid, init(&t)).await;
            w.next().await.unwrap();
            let again = w.active_turn_id().unwrap().to_owned();
            w.steer_checked(&again, "not stopped", || true).await.unwrap();
            check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "not stopped");
        }
    }
}

/// The first reply names its model, and says nothing else.
fn names_model(rows: &[Notice], model: &str) -> bool {
    matches!(rows, [Notice::ConfigurationChanged { configuration }]
        if configuration.effective.model.as_deref() == Some(model))
}

#[tokio::test]
async fn child_system_init_with_another_directory_cannot_end_or_start_the_parent_turn() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    w.send("parent").await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    let mut child = init(&t);
    child["parent_tool_use_id"] = json!("agent");
    child["cwd"] = json!(other.path());
    emit(&mut kid, child.clone()).await;
    assert!(w.next().await.unwrap().is_empty());
    emit(&mut kid, init(&t)).await;
    assert!(names_model(&w.next().await.unwrap(), "sonnet"));
    emit(&mut kid, json!({"type":"result","subtype":"success","result":"parent done"})).await;
    assert!(matches!(w.next().await.unwrap().last(),Some(Notice::TurnCompleted{status}) if status=="completed"));
    child["session_id"] = json!("different");
    emit(&mut kid, child).await;
    assert!(w.next().await.unwrap().is_empty());
    assert!(w.active_turn_id().is_none());
    w.send("still connected").await.unwrap();
}

#[tokio::test]
async fn child_system_status_cannot_change_or_invalidate_the_parent_mode() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let turn = w.active_turn_id().unwrap().to_owned();
    for (subtype, mode, session) in
        [("status", "auto", t.session), ("status", "plan", t.session), ("other", "auto", Uuid::new_v4())]
    {
        emit(
            &mut kid,
            json!({"type":"system","subtype":subtype,"parent_tool_use_id":"agent",
            "permissionMode":mode,"session_id":session}),
        )
        .await;
        assert!(w.next().await.unwrap().is_empty());
    }
    emit(&mut kid, init(&t)).await;
    assert!(w.next().await.unwrap().is_empty());
    assert_eq!(w.active_turn_id(), Some(turn.as_str()));
}

#[tokio::test]
async fn parent_system_checks_apply_with_missing_and_null_parent_tool_ids() {
    let dir = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for explicit_null in [false, true] {
        for (kind, field, bad, expected) in [
            ("init", "cwd", json!(other.path()), "trial_claude_cwd_mismatch"),
            ("init", "session_id", json!("different"), "trial_claude_session_mismatch"),
            ("status", "permissionMode", json!("auto"), "trial_claude_permission_mode"),
            ("status", "session_id", json!("different"), "trial_claude_session_mismatch"),
        ] {
            let (mut w, mut kid) = active(&t).await;
            let mut frame = init(&t);
            frame["subtype"] = json!(kind);
            frame[field] = bad;
            if explicit_null {
                frame["parent_tool_use_id"] = Value::Null;
            }
            emit(&mut kid, frame).await;
            assert_eq!(w.next().await.err(), Some(expected));
            assert!(w.send("never").await.is_err());
        }
    }
}

#[tokio::test]
async fn changed_scope_duplicate_ids_and_a_65th_pending_card_affect_only_the_request() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for which in 0..3 {
        let (mut w, mut kid) = active(&t).await;
        if which != 0 {
            offer(&mut w, &mut kid, &t, ask(0)).await;
        }
        if which == 2 {
            for i in 1..64 {
                let mut next = ask(0);
                next["request_id"] = json!(format!("r{i}"));
                next["request"]["tool_use_id"] = json!(format!("t{i}"));
                offer(&mut w, &mut kid, &t, next).await;
            }
        }
        let mut frame = ask(0);
        if which == 2 {
            frame["request_id"] = json!("r64");
            frame["request"]["tool_use_id"] = json!("t64");
        }
        if which != 1 {
            emit(&mut kid, call(&t, &frame)).await;
            w.next().await.unwrap();
        }
        if which == 0 {
            frame["request"]["input"]["content"] = json!("replaced");
        }
        emit(&mut kid, frame).await;
        let notices = w.next().await.unwrap();
        match which {
            0 => {
                let [Notice::Approval { request }] = &notices[..] else { panic!() };
                assert!(w.answer(request.request_id, &Answer::Accept, || true).await.is_err());
                w.answer(request.request_id, &Answer::Decline, || true).await.unwrap();
                assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
            }
            1 => assert!(notices.is_empty()),
            _ => {
                assert!(matches!(&notices[..], [Notice::Information { .. }]));
                assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["subtype"], "error");
            }
        }
        w.interrupt().await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
    }
}

#[tokio::test]
async fn cancellation_invalidates_the_card_and_ack_is_not_completion() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    let notices = w.interrupt().await.unwrap();
    assert!(matches!(&notices[..],[Notice::RequestResolved{request_id,source:None}] if *request_id==id));
    let ack = wire::read_frame(&mut kid).await.unwrap();
    assert_eq!(ack["request"]["subtype"], "interrupt");
    assert!(w.answer(id, &Answer::Accept, || true).await.is_err());
    emit(&mut kid, json!({"type":"control_cancel_request","request_id":"one"})).await;
    w.next().await.unwrap();
    emit(&mut kid, json!({"type":"control_response","response":{"request_id":ack["request_id"],"subtype":"success"}}))
        .await;
    assert!(w.next().await.unwrap().is_empty());
    assert!(w.send("too soon").await.is_err());
    emit(
        &mut kid,
        json!({"type":"result","session_id":t.session.to_string(),"subtype":"error_during_execution","is_error":true}),
    )
    .await;
    assert!(matches!(&w.next().await.unwrap()[..],[Notice::TurnCompleted{status}] if status=="interrupted"));
}

#[tokio::test]
async fn cli_cancel_expires_question_and_a_late_reply_is_ignored() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(1)).await;
    emit(&mut kid, json!({"type":"control_cancel_request","request_id":"two"})).await;
    assert!(
        matches!(&w.next().await.unwrap()[..],[Notice::RequestResolved{request_id,source:None}] if *request_id==id)
    );
    assert!(w.answer(id, &Answer::Decline, || true).await.is_err());
    assert!(w.answer(id, &Answer::Accept, || true).await.is_err());
    w.interrupt().await.unwrap();
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["subtype"], "interrupt");
}

#[tokio::test]
async fn stale_window_or_write_failure_cannot_be_retried_or_record_an_allow() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    assert!(w.answer(id, &Answer::Accept, || false).await.is_err());
    w.answer(id, &Answer::Decline, || true).await.unwrap();
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(0)).await;
    drop(kid);
    assert!(w.answer(id, &Answer::Accept, || true).await.is_err());
    assert!(w.answer(id, &Answer::Accept, || true).await.is_err());
}

#[tokio::test]
async fn no_traffic_and_unanswered_interrupt_have_independent_deadlines() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for cancel in [false, true] {
        let (mut silent, mut kid) = active(&t).await;
        let (mut other, mut live) = active(&t).await;
        if cancel {
            silent.interrupt().await.unwrap();
            let msg = wire::read_frame(&mut kid).await.unwrap();
            emit(
                &mut kid,
                json!({"type":"control_response","response":{"request_id":msg["request_id"],"subtype":"success"}}),
            )
            .await;
            silent.next().await.unwrap();
        }
        silent.expire_for_test();
        if cancel {
            assert_eq!(silent.next().await.err(), Some("trial_cancel_unconfirmed"));
            assert!(silent.send("retry").await.is_err());
        } else {
            assert!(matches!(&silent.next().await.unwrap()[..], [Notice::NoResponse { silent: true }]));
            emit(&mut kid, json!({"type":"system","subtype":"status"})).await;
            assert!(matches!(&silent.next().await.unwrap()[..], [Notice::NoResponse { silent: false }]));
            assert!(silent.interrupt().await.is_ok());
        }
        emit(&mut live, json!({"type":"result","session_id":t.session.to_string(),"subtype":"success"})).await;
        assert!(matches!(&other.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
    }
}

#[tokio::test]
async fn a_generation_change_mid_write_never_finishes_the_permission_line() {
    // First buffer a whole card in the opposite direction, then deliberately
    // stop draining the answer after its first (incomplete) pipe write.
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (parent, mut peer) = tokio::io::duplex(8);
    let (r, w) = tokio::io::split(parent);
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let mut kid = BufReader::new(&mut peer);
    let (wire, ()) = tokio::join!(wire::Wire::open(t.clone(), crate::agent_wire::AgentKind::Claude, r, w, None), async {
        let req = wire::read_frame(&mut kid).await.unwrap();
        let hello = json!({"type":"control_response","response":{"subtype":"success","request_id":req["request_id"],
           "response":{"current_permission_mode":"default","claude_code_version":"2.1.354","models":[]}}});
        kid.get_mut().write_all(format!("{hello}\n").as_bytes()).await.unwrap();
    });
    let mut w = wire.unwrap();
    let (out, received) = tokio::join!(w.send("start"), wire::read_frame(&mut kid));
    out.unwrap();
    assert_eq!(received.unwrap()["type"], "user");
    let req = ask(0);
    let mut card = None;
    for frame in [init(&t), call(&t, &req), req] {
        let send = async { kid.get_mut().write_all(format!("{frame}\n").as_bytes()).await.unwrap() };
        let (out, ()) = tokio::join!(w.next(), send);
        for notice in out.unwrap() {
            if let Notice::Approval { request } = notice {
                card = Some(request.request_id)
            }
        }
    }
    let mut polls = 0;
    let attempt = w.answer(card.unwrap(), &Answer::Accept, || {
        polls += 1;
        polls == 1
    });
    let mut bytes = Vec::new();
    let (status, n) = tokio::join!(attempt, kid.read_to_end(&mut bytes));
    assert!(status.is_err() && polls > 1 && n.unwrap() >= 8);
    assert!(!bytes
        .split(|b| *b == b'\n')
        .any(|line| serde_json::from_slice::<Value>(line).is_ok_and(|value| value["type"] == "control_response")));
}

#[tokio::test]
async fn valid_question_response_returns_each_label_to_its_original_question() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    let id = offer(&mut w, &mut kid, &t, ask(1)).await;
    let answer = Answer::Respond { answers: [("q1".into(), vec!["Green".into()])].into() };
    w.answer(id, &answer, || true).await.unwrap();
    let frame = wire::read_frame(&mut kid).await.unwrap();
    assert_eq!(frame["response"]["response"]["updatedInput"]["answers"], json!({"Pick one colour.":"Green"}));
    assert!(w.answer(id, &answer, || true).await.is_err());
}

#[tokio::test]
async fn an_unknown_request_returns_one_error_without_losing_the_turn() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    emit(&mut kid, json!({"type":"control_request","request_id":"mcp1","request":{"subtype":"elicitation"}})).await;
    assert!(
        matches!(&w.next().await.unwrap()[..],[Notice::Information{message,..}] if message.contains("elicitation") && message.contains("断りました"))
    );
    let reply = wire::read_frame(&mut kid).await.unwrap();
    assert_eq!(reply["response"]["subtype"], "error");
    assert_eq!(reply["response"]["request_id"], "mcp1");
    for malformed in [json!(null), json!(""), json!("untrusted\ntext"), json!("x".repeat(129))] {
        emit(&mut kid, json!({"type":"control_request","request_id":"bad","request":{"subtype":malformed}})).await;
        assert!(matches!(&w.next().await.unwrap()[..],[Notice::Information{message,..}]
            if message == "この表示では答えられない依頼を断りました。"));
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["subtype"], "error");
    }
    for odd in [
        json!({"unexpected":true}),
        json!([]),
        json!({"type":"control_response","response":{"request_id":"old"}}),
        json!({"type":"control_cancel_request","request_id":"missing"}),
        json!({"type":"stream_event","event":{"type":"future"},"session_id":t.session.to_string()}),
    ] {
        emit(&mut kid, odd).await;
        assert!(w.next().await.unwrap().is_empty());
    }
    emit(&mut kid, json!({"type":"result","subtype":"success","session_id":t.session.to_string(),"result":"kept"}))
        .await;
    assert!(w.next().await.unwrap().iter().any(|n| matches!(n,Notice::MessageCompleted{text,..} if text=="kept")));
    w.send("second").await.unwrap();
}

#[tokio::test]
async fn a_large_or_unpaired_request_only_offers_a_decline() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for large in [true, false] {
        let (mut w, mut kid) = active(&t).await;
        let mut req = ask(0);
        if large {
            req["request"]["input"]["content"] = json!("x".repeat(129 * 1024));
        }
        let (rows, ()) = tokio::join!(w.next(), emit(&mut kid, req));
        let rows = rows.unwrap();
        let [Notice::Approval { request }] = &rows[..] else { panic!("expected a decline-only card") };
        let super::protocol::Prompt::CommandApproval { can_accept: false, reason: Some(reason), .. } = &request.prompt
        else {
            panic!()
        };
        if large {
            assert!(reason.contains("大きすぎ"))
        }
        assert!(w.answer(request.request_id, &Answer::Accept, || true).await.is_err());
        w.answer(request.request_id, &Answer::Decline, || true).await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
        emit(&mut kid, json!({"type":"result","subtype":"success","session_id":t.session.to_string()})).await;
        w.next().await.unwrap();
    }
}
#[tokio::test]
async fn local_session_reset_aliases_are_refused_before_writing_and_leave_the_turn_free() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
    let mut w = out.unwrap();
    for cmd in [
        "/clear",
        "/clear now",
        "/new",
        "/reset",
        "/reset\nhello",
        "/clear\tnow",
        "/new\u{feff}now",
        "/clear\u{3000}later",
    ] {
        assert_eq!(w.send(cmd).await.err(), Some("trial_claude_session_command"));
    }
    for text in ["/CLEAR", " /clear", "\n/new", "/clearance", "/reset:later", "/clear\u{200b}"] {
        assert!(!wire::changes_session(text))
    }
    w.send("/clearance").await.unwrap();
    assert_eq!(wire::read_frame(&mut kid).await.unwrap()["message"]["content"], "/clearance");
}

#[tokio::test]
async fn corrupt_json_still_ends_the_connection() {
    use tokio::io::AsyncWriteExt;
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    kid.get_mut().write_all(b"not json\n").await.unwrap();
    assert_eq!(w.next().await.err(), Some("trial_claude_invalid_frame"));
    assert!(w.send("never").await.is_err());
}

#[tokio::test]
async fn agent_errors_are_separate_from_the_reply_and_repetitions_collapse() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for (kind, body, expected) in [
        ("rate_limit", "Usage limit reached. Resets at 10:45 pm.", "Resets at 10:45 pm."),
        ("authentication_failed", "Not logged in", "端末で claude を開いてログイン"),
        ("api_error", "Connection failed", "Connection failed"),
    ] {
        let (mut w, mut kid) = active(&t).await;
        emit(
            &mut kid,
            json!({"type":"assistant","session_id":t.session.to_string(),"isApiErrorMessage":true,
            "error":kind,"message":{"id":"failed","content":[{"type":"text","text":body}]}}),
        )
        .await;
        let err = w.next().await.unwrap();
        assert!(matches!(&err[..],[Notice::AgentError{message,..}] if message.contains(expected)));
        emit(
            &mut kid,
            json!({"type":"result","session_id":t.session.to_string(),"subtype":"error_during_execution",
            "is_error":true,"errors":[body]}),
        )
        .await;
        let events = w.next().await.unwrap();
        assert!(matches!(&events[..],[Notice::TurnCompleted{status}] if status=="failed"));
        w.send("second").await.unwrap();
    }
}

#[tokio::test]
async fn a_result_can_explain_an_error_without_any_assistant_text() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    let (mut w, mut kid) = active(&t).await;
    emit(
        &mut kid,
        json!({"type":"result","session_id":t.session.to_string(),"subtype":"success",
        "is_error":true,"result":"Try again at 17:00","errors":[{"message":"Connection closed"}]}),
    )
    .await;
    let rows = w.next().await.unwrap();
    assert!(matches!(&rows[..],[Notice::AgentError{message,..},Notice::TurnCompleted{status}]
        if message.contains("17:00") && message.contains("Connection closed") && status=="failed"));
}

mod queued_interrupt {
    use super::*;
    use tokio::time::{timeout, Duration};

    async fn with_support(t: &Target) -> (wire::Wire, BufReader<DuplexStream>, Uuid) {
        let (out, mut kid) = connect(t, json!(t.mode.name()), "2.1.354").await;
        let mut wire = out.unwrap();
        wire.send("first").await.unwrap();
        let first = check_user(&wire::read_frame(&mut kid).await.unwrap(), t, "first");
        let mut greeting = init(t);
        greeting["capabilities"] = json!(["other", "interrupt_cancel_queued_v1"]);
        emit(&mut kid, greeting).await;
        wire.next().await.unwrap();
        (wire, kid, first)
    }

    async fn add(w: &mut wire::Wire, kid: &mut BufReader<DuplexStream>, t: &Target, text: &str) -> Uuid {
        let turn = w.active_turn_id().unwrap().to_owned();
        let (scope, shown) = w.steer_checked(&turn, text, || true).await.unwrap();
        let id = check_user(&wire::read_frame(kid).await.unwrap(), t, text);
        assert!(scope.is_none());
        assert!(matches!(shown.last(), Some(Notice::MessageCompleted { item_id, .. }) if *item_id == id.to_string()));
        id
    }

    fn ack(request: &Value, ids: Value) -> Value {
        json!({"type":"control_response","response":{"request_id":request["request_id"],
            "subtype":"success","response":{"cancelled":ids}}})
    }

    fn result(ids: &[Uuid]) -> Value {
        json!({"type":"result","subtype":"error_during_execution","is_error":true,"user_message_uuids":ids})
    }

    #[tokio::test]
    async fn stop_marks_only_our_queued_addition_and_an_immediate_new_send_is_not_held() {
        for mode in [Mode::Default, Mode::Auto] {
            for late in [false, true] {
                let dir = tempfile::tempdir().unwrap();
                let mut t = target(dir.path());
                t.mode = mode;
                let (mut w, mut kid, first) = with_support(&t).await;
                let taken = add(&mut w, &mut kid, &t, "same text").await;
                let queued = add(&mut w, &mut kid, &t, "same text").await;
                w.interrupt_checked(|| true).await.unwrap();
                let request = wire::read_frame(&mut kid).await.unwrap();
                assert_eq!(request["request"], json!({"subtype":"interrupt","cancel_queued":true}));
                let response = ack(&request, json!([queued, queued, first, taken, Uuid::new_v4(), "bad", null]));
                let mut unrelated = response.clone();
                unrelated["response"]["request_id"] = json!(Uuid::new_v4());
                emit(&mut kid, unrelated).await;
                assert!(w.next().await.unwrap().is_empty());
                if !late {
                    emit(&mut kid, response.clone()).await;
                    assert!(w.next().await.unwrap().is_empty());
                    assert!(w.take_cancelled().is_empty());
                    assert_eq!(w.send("early").await, Err("trial_turn_busy"));
                }
                emit(&mut kid, result(&[first, taken])).await;
                assert!(matches!(w.next().await.unwrap().last(), Some(Notice::TurnCompleted { status }) if status == "interrupted"));
                w.send("again").await.unwrap();
                check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "again");
                if late {
                    assert!(w.take_cancelled().is_empty());
                    emit(&mut kid, response.clone()).await;
                    w.next().await.unwrap();
                }
                assert_eq!(w.take_cancelled(), [queued].into_iter().collect());
                emit(&mut kid, response).await;
                w.next().await.unwrap();
                assert!(w.take_cancelled().is_empty());
            }
        }
    }

    #[tokio::test]
    async fn capability_is_a_parent_init_fact_and_applies_even_with_no_additions() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for enabled in [true, false] {
            let (mut w, mut kid) = if enabled {
                let (w, kid, _) = with_support(&t).await;
                (w, kid)
            } else {
                active(&t).await
            };
            let mut child = init(&t);
            child["parent_tool_use_id"] = json!("nested");
            if !enabled {
                child["capabilities"] = json!(["interrupt_cancel_queued_v1"]);
            }
            emit(&mut kid, child).await;
            assert!(w.next().await.unwrap().is_empty());
            w.interrupt().await.unwrap();
            let request = wire::read_frame(&mut kid).await.unwrap();
            assert_eq!(request["request"]["subtype"], "interrupt");
            assert_eq!(request["request"].get("cancel_queued"), enabled.then_some(&Value::Bool(true)));
            emit(&mut kid, ack(&request, json!([Uuid::new_v4()]))).await;
            w.next().await.unwrap();
            emit(&mut kid, result(&[])).await;
            w.next().await.unwrap();
            assert!(w.take_cancelled().is_empty());
        }
    }

    #[tokio::test]
    async fn an_error_or_an_unrelated_success_never_marks_a_cancelled_row() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for malformed in [false, true] {
            let (mut w, mut kid, first) = with_support(&t).await;
            let id = add(&mut w, &mut kid, &t, "addition").await;
            w.interrupt().await.unwrap();
            let req = wire::read_frame(&mut kid).await.unwrap();
            let mut wrong = ack(&req, json!([id]));
            wrong["response"]["request_id"] = json!("other");
            emit(&mut kid, wrong).await;
            w.next().await.unwrap();
            let mut invalid = ack(&req, json!([id]));
            if malformed {
                invalid["response"]["response"]["cancelled"] = json!({"id":id});
            } else {
                invalid["response"]["subtype"] = json!("error");
            }
            emit(&mut kid, invalid).await;
            w.next().await.unwrap();
            emit(&mut kid, result(&[first])).await;
            w.next().await.unwrap();
            assert!(w.take_cancelled().is_empty());
        }
    }

    #[tokio::test]
    async fn closing_cancels_queued_input_before_eof_including_the_gap_after_a_result() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let dir = tempfile::tempdir().unwrap();
        for mode in [Mode::Default, Mode::Auto] {
            for gap in [false, true] {
                let mut t = target(dir.path());
                t.mode = mode;
                let (mut w, mut kid, first) = with_support(&t).await;
                let queued = add(&mut w, &mut kid, &t, "extra").await;
                if gap {
                    emit(&mut kid, json!({"type":"result","subtype":"success","user_message_uuids":[first]})).await;
                    w.next().await.unwrap();
                    assert_eq!(w.send("early").await, Err("trial_turn_busy"));
                }
                let peer = async {
                    let request = wire::read_frame(&mut kid).await.unwrap();
                    assert_eq!(request["request"], json!({"subtype":"interrupt","cancel_queued":true}));
                    emit(&mut kid, ack(&request, json!([queued]))).await;
                    if !gap {
                        emit(&mut kid, result(&[first])).await;
                    }
                    kid.get_mut().shutdown().await.unwrap();
                    let mut rest = Vec::new();
                    kid.read_to_end(&mut rest).await.unwrap();
                    assert!(rest.is_empty());
                };
                let (closed, ()) = tokio::join!(w.close(), peer);
                closed.unwrap();
                assert_eq!(w.take_cancelled(), [queued].into_iter().collect());
                assert!(w.active_turn_id().is_none());
            }
        }
    }

    #[tokio::test]
    async fn closing_publishes_resolved_cards_remaining_output_and_cancelled_items_once_in_order() {
        use tokio::io::AsyncWriteExt;
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for late in [false, true] {
            let (mut w, mut kid, first) = with_support(&t).await;
            let turn = w.active_turn_id().unwrap().to_owned();
            let queued = add(&mut w, &mut kid, &t, "extra").await;
            let card = offer(&mut w, &mut kid, &t, ask(0)).await;
            let peer = async {
                let req = wire::read_frame(&mut kid).await.unwrap();
                assert_eq!(req["request"]["cancel_queued"], true);
                let reply = ack(&req, json!([queued]));
                if !late {
                    emit(&mut kid, reply.clone()).await;
                }
                emit(&mut kid, json!({"type":"assistant","session_id":t.session,
                    "message":{"role":"assistant","id":"final","content":[{"type":"text","text":"last line"}]}})).await;
                emit(&mut kid, result(&[first])).await;
                if late {
                    emit(&mut kid, reply).await;
                }
                kid.get_mut().shutdown().await.unwrap();
            };
            let mut events = Vec::new();
            let close = w.close_for_view(|turn, rows, ids| events.push((turn, rows, ids)));
            let (stopped, ()) = tokio::join!(close, peer);
            stopped.unwrap();
            let ended = events.iter().position(|(_, rows, _)| matches!(
                rows.last(), Some(Notice::TurnCompleted { status }) if status == "interrupted"
            )).unwrap();
            assert!(matches!(&events[0].1[..], [Notice::RequestResolved { request_id, .. }] if *request_id == card));
            assert!(events[1..=ended].iter().any(|(_, rows, _)| rows.iter().any(|row| matches!(
                row, Notice::MessageCompleted { text, .. } if text == "last line"
            ))));
            assert!(events[..=ended].iter().all(|(id, _, _)| id.as_ref() == Some(&turn)));
            assert_eq!(events.iter().flat_map(|(_, _, ids)| ids).copied().collect::<Vec<_>>(), vec![queued]);
            if late {
                assert_eq!(events.get(ended + 1).unwrap().0, None);
            } else {
                assert!(events[ended].2.contains(&queued));
            }
            assert!(w.take_cancelled().is_empty());
        }
    }

    #[tokio::test]
    async fn a_legacy_close_never_waits_five_seconds_for_another_result_or_eof() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid) = active(&t).await;
        add(&mut w, &mut kid, &t, "extra").await;
        let peer = async {
            let req = wire::read_frame(&mut kid).await.unwrap();
            assert_eq!(req["request"], json!({"subtype":"interrupt"}));
            emit(&mut kid, result(&[])).await;
            // Deliberately keep the stream open.
        };
        let (closed, ()) = tokio::join!(timeout(Duration::from_secs(2), w.close()), peer);
        closed.unwrap().unwrap();
        assert!(w.take_cancelled().is_empty());
    }

    #[tokio::test]
    async fn a_legacy_retry_never_follows_fresh_input_a_consumed_addition_or_a_background_wake() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for case in ["sent", "consumed", "task_before_result", "task_after_result"] {
            let (mut w, mut kid) = active(&t).await;
            let id = add(&mut w, &mut kid, &t, "extra").await;
            let wake = json!({"type":"system","subtype":"task_notification","status":"completed"});
            if case == "task_before_result" {
                emit(&mut kid, wake.clone()).await;
                w.next().await.unwrap();
            }
            w.interrupt().await.unwrap();
            assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"], json!({"subtype":"interrupt"}));
            emit(&mut kid, if case == "consumed" { result(&[id]) } else { result(&[]) }).await;
            w.next().await.unwrap();
            if case == "task_after_result" {
                emit(&mut kid, wake).await;
                w.next().await.unwrap();
            }
            if case == "sent" {
                w.send("fresh").await.unwrap();
                check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "fresh");
            }
            emit(&mut kid, init(&t)).await;
            w.next().await.unwrap();
            // If an automatic interrupt slipped through, this would be stale.
            add(&mut w, &mut kid, &t, "still running").await;
            assert!(w.take_cancelled().is_empty());
        }
    }

    #[tokio::test]
    async fn a_stale_owner_cannot_cancel_or_retire_the_current_owners_question() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, _) = with_support(&t).await;
        let card = offer(&mut w, &mut kid, &t, ask(0)).await;
        assert_eq!(w.interrupt_checked(|| false).await.err(), Some("trial_claude_stale_request"));
        assert_eq!(w.answer_checked(card, &Answer::Decline, || false).await.err(), Some("trial_claude_stale_request"));
        w.answer_checked(card, &Answer::Decline, || true).await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["response"]["response"]["behavior"], "deny");
        w.interrupt_checked(|| true).await.unwrap();
        assert_eq!(wire::read_frame(&mut kid).await.unwrap()["request"]["cancel_queued"], true);
    }

    #[tokio::test]
    async fn cancelling_an_idle_select_does_not_consume_the_next_frame_or_change_the_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid) = active(&t).await;
        let id = w.active_turn_id().unwrap().to_owned();
        tokio::select! {
            biased;
            _ = w.wait_input() => panic!("no input yet"),
            _ = std::future::ready(()) => {}
        }
        emit(&mut kid, json!({"type":"result","subtype":"success"})).await;
        let incoming = w.wait_input().await;
        let (turn, notices) = w.finish_for_view(incoming).await.unwrap();
        assert_eq!(turn, Some(id));
        assert!(matches!(notices.last(), Some(Notice::TurnCompleted { .. })));
        emit(&mut kid, init(&t)).await;
        let incoming = w.wait_input().await;
        let (turn, notices) = w.finish_for_view(incoming).await.unwrap();
        assert!(turn.is_some() && matches!(&notices[..], [Notice::TurnStarted]));
        w.expire_for_test();
        let incoming = w.wait_input().await;
        let (_, notices) = w.finish_for_view(incoming).await.unwrap();
        assert!(matches!(&notices[..], [Notice::NoResponse { silent: true }]));
    }
}

mod overlapping_input {
    use super::*;

    async fn in_turn(w: &mut wire::Wire, kid: &mut BufReader<DuplexStream>, turn: &str, frame: Value) -> Vec<Notice> {
        emit(kid, frame).await;
        let (scope, rows) = w.next_for_view().await.unwrap();
        assert_eq!(scope.as_deref(), Some(turn));
        assert!(!rows.iter().any(|row| matches!(row, Notice::TurnStarted)));
        rows
    }

    #[tokio::test]
    async fn a_task_only_reply_without_any_ids_does_not_finish_the_queued_input() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, first) = active_with_input(&t).await;
        emit(&mut kid, json!({"type":"result","subtype":"success","user_message_uuids":[first],
            "user_message_uuid":first})).await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
        emit(&mut kid, json!({"type":"system","subtype":"task_notification","status":"completed"})).await;
        assert!(w.next().await.unwrap().is_empty());

        // Reproduce the observed order, without relying on the 61 ms gap.
        w.send("C").await.unwrap();
        let input = check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "C");
        let turn = w.active_turn_id().unwrap().to_owned();
        let lifecycle = |event: &str| json!({"type":"command_lifecycle","state":event,"command_uuid":input});
        assert!(in_turn(&mut w, &mut kid, &turn, lifecycle("queued")).await.is_empty());
        assert!(in_turn(&mut w, &mut kid, &turn, init(&t)).await.is_empty());
        let task = json!({"type":"result","subtype":"success","result":"background","queued_turn_count":0});
        let rows = in_turn(&mut w, &mut kid, &turn, task).await;
        assert!(matches!(&rows[..], [Notice::MessageStarted { .. },
            Notice::MessageCompleted { item_id, text, .. }] if item_id == "claude-text-0" && text == "background"));
        assert_eq!(w.active_turn_id(), Some(turn.as_str()));
        assert_eq!(w.send("would collide").await.err(), Some("trial_turn_busy"));

        assert!(in_turn(&mut w, &mut kid, &turn, lifecycle("started")).await.is_empty());
        let mut start = init(&t);
        start["user_message_uuids"] = json!([input]);
        assert!(in_turn(&mut w, &mut kid, &turn, start).await.is_empty());
        let answer = json!({"type":"result","subtype":"success","result":"answer","queued_turn_count":0,
            "user_message_uuids":[input],"user_message_uuid":input});
        let rows = in_turn(&mut w, &mut kid, &turn, answer).await;
        assert!(matches!(&rows[..], [Notice::MessageStarted { .. },
            Notice::MessageCompleted { item_id, text, .. }, Notice::TurnCompleted { status }]
            if item_id == "claude-text-1" && text == "answer" && status == "completed"));
        assert!(w.active_turn_id().is_none());
        w.send("next").await.unwrap();
        check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "next");
    }

    #[tokio::test]
    async fn an_empty_or_unrelated_list_keeps_one_turn_and_distinct_text_and_tool_rows() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for with_extra in [false, true] {
            let (mut w, mut kid, first) = active_with_input(&t).await;
            let turn = w.active_turn_id().unwrap().to_owned();
            let mut task_ids = Vec::new();
            if with_extra {
                w.steer_checked(&turn, "extra", || true).await.unwrap();
                task_ids.push(check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "extra"));
                task_ids.push(Uuid::new_v4());
            }
            for (i, body) in ["background", "answer"].into_iter().enumerate() {
                if i == 1 {
                    assert!(in_turn(&mut w, &mut kid, &turn, init(&t)).await.is_empty());
                }
                let message = json!({"type":"assistant","message":{"id":"same","content":[
                    {"type":"text","text":body},{"type":"tool_use","id":"same","name":"Read","input":{}}]}});
                let rows = in_turn(&mut w, &mut kid, &turn, message).await;
                assert!(matches!(&rows[..], [Notice::MessageStarted { item_id, .. },
                    Notice::MessageCompleted { item_id: ended, text, .. }, Notice::ToolStarted { item_id: tool, .. }]
                    if item_id == &format!("claude-text-{i}") && ended == item_id && text == body
                    && tool == &format!("claude-tool-{i}")));
                let consumed = if i == 0 { task_ids.clone() } else { vec![first] };
                let result = json!({"type":"result","subtype":"success","result":body,
                    "user_message_uuid":first,"user_message_uuids":consumed});
                let rows = in_turn(&mut w, &mut kid, &turn, result).await;
                if i == 0 {
                    assert!(rows.is_empty());
                    assert_eq!(w.active_turn_id(), Some(turn.as_str()));
                } else {
                    assert!(matches!(&rows[..], [Notice::TurnCompleted { .. }]));
                    assert!(w.active_turn_id().is_none());
                }
            }
            // An addition consumed by the earlier result must not impose a send delay.
            w.send("next").await.unwrap();
            check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "next");
        }
    }

    #[tokio::test]
    async fn a_child_result_cannot_confirm_the_parent_or_upgrade_a_legacy_connection() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, first) = active_with_input(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        let child = json!({"type":"result","parent_tool_use_id":"child","subtype":"success",
            "user_message_uuids":[first],"result":"child"});
        assert!(in_turn(&mut w, &mut kid, &turn, child).await.is_empty());
        assert_eq!(w.active_turn_id(), Some(turn.as_str()));
        let old = json!({"type":"result","subtype":"success"});
        assert!(matches!(&in_turn(&mut w, &mut kid, &turn, old).await[..], [Notice::TurnCompleted { .. }]));
        assert!(w.active_turn_id().is_none());
    }

    #[tokio::test]
    async fn a_list_on_init_alone_is_evidence_and_the_continuation_still_checks_identity() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (out, mut kid) = connect(&t, json!("default"), "2.1.354").await;
        let mut w = out.unwrap();
        w.send("first").await.unwrap();
        let first = check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "first");
        let turn = w.active_turn_id().unwrap().to_owned();
        let mut start = init(&t);
        start["user_message_uuids"] = json!([Uuid::new_v4()]);
        assert!(names_model(&in_turn(&mut w, &mut kid, &turn, start).await, "sonnet"));
        let task = json!({"type":"result","subtype":"success"});
        assert!(in_turn(&mut w, &mut kid, &turn, task).await.is_empty());
        assert_eq!(w.active_turn_id(), Some(turn.as_str()));
        let mut wrong = init(&t);
        wrong["user_message_uuids"] = json!([first]);
        wrong["session_id"] = json!(Uuid::new_v4());
        emit(&mut kid, wrong).await;
        assert_eq!(w.next().await.err(), Some("trial_claude_session_mismatch"));
        assert!(w.active_turn_id().is_none());
    }
}

#[tokio::test]
async fn a_top_level_error_before_init_must_end_only_its_own_turn() {
    let d = tempfile::tempdir().unwrap();
    let t = target(d.path());
    let (w, mut kid) = connect(&t, json!("default"), wire::VERIFIED_VERSION).await;
    let mut w = w.unwrap();
    w.send("prompt").await.unwrap();
    let sent = wire::read_frame(&mut kid).await.unwrap();
    emit(
        &mut kid,
        json!({"type":"result","subtype":"error_during_execution","session_id":t.session,
            "is_error":true,"errors":["synthetic hook refused"],"user_message_uuids":[sent["uuid"]]}),
    )
    .await;
    let rows = w.next().await.unwrap();
    assert!(
        rows.iter().any(|r| matches!(r,Notice::TurnCompleted{status} if status=="failed")),
        "the hook result left this turn active"
    );
    assert!(rows
        .iter()
        .any(|r| matches!(r,Notice::AgentError{message,..} if message.contains("synthetic hook refused"))));
    assert!(w.send("second").await.is_ok());
}

#[cfg(test)]
mod early_result {
    use super::*;

    async fn sent(t: &Target) -> (wire::Wire, BufReader<DuplexStream>, Uuid) {
        let (out, mut kid) = connect(t, json!(t.mode.name()), wire::VERIFIED_VERSION).await;
        let mut w = out.unwrap();
        w.send("first").await.unwrap();
        let id = check_user(&wire::read_frame(&mut kid).await.unwrap(), t, "first");
        (w, kid, id)
    }

    #[tokio::test]
    async fn a_blocking_hook_can_succeed_and_show_its_exact_reason_once_with_or_without_init() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for with_init in [true, false] {
            let (mut w, mut kid, input) = sent(&t).await;
            let turn = w.active_turn_id().unwrap().to_owned();
            // The observed hook sent init first. Also cover the early-result path.
            if with_init {
                let mut start = init(&t);
                start["claude_code_version"] = json!(wire::VERIFIED_VERSION);
                start["user_message_uuids"] = json!([input]);
                emit(&mut kid, start).await;
                assert!(names_model(&w.next().await.unwrap(), "sonnet"));
            }
            let reason = "  UserPromptSubmit hook\n  送信を中止しました。\n";
            emit(
                &mut kid,
                json!({"type":"system","subtype":"informational","session_id":t.session,
                "content":reason,"prompt_submit_outcome":{"reason":reason}}),
            )
            .await;
            assert!(w.next().await.unwrap().is_empty());
            let result = json!({"type":"result","subtype":"success","is_error":false,"result":reason,
                "session_id":t.session,"user_message_uuid":input,"user_message_uuids":[input]});
            emit(&mut kid, result.clone()).await;
            let (scope, rows) = w.next_for_view().await.unwrap();
            assert_eq!(scope.as_deref(), Some(turn.as_str()));
            assert!(matches!(&rows[..], [Notice::MessageStarted { item_id, .. },
                Notice::MessageCompleted { item_id: done, text, .. }, Notice::TurnCompleted { status }]
                if item_id == done && text == reason && status == "completed"));
            assert!(w.active_turn_id().is_none());
            emit(&mut kid, result).await;
            assert!(w.next().await.unwrap().is_empty());
            w.send("next").await.unwrap();
            check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "next");
        }
    }

    #[tokio::test]
    async fn an_early_result_requires_an_explicit_matching_parent_session() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, input) = sent(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        for frame in [
            json!({"type":"result","subtype":"success","user_message_uuids":[input]}),
            json!({"type":"result","subtype":"success","session_id":null,"user_message_uuids":[input]}),
            json!({"type":"result","subtype":"success","session_id":t.session,
                "parent_tool_use_id":"child","user_message_uuids":[input]}),
            json!({"type":"result","subtype":"success","session_id":Uuid::new_v4(),
                "parent_tool_use_id":"child","user_message_uuids":[input]}),
            json!({"type":"assistant","session_id":t.session,"message":{"id":"before-init",
                "content":[{"type":"text","text":"ignore"}]}}),
        ] {
            emit(&mut kid, frame).await;
            assert!(w.next().await.unwrap().is_empty());
            assert_eq!(w.active_turn_id(), Some(turn.as_str()));
        }
        assert_eq!(w.send("not yet").await.err(), Some("trial_turn_busy"));
        emit(&mut kid, json!({"type":"result","subtype":"success","session_id":t.session})).await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
        // A result alone does not establish a verified init for unsolicited turns.
        emit(&mut kid, init(&t)).await;
        assert!(w.next().await.unwrap().is_empty());
        assert!(w.active_turn_id().is_none());

        let (mut w, mut kid, input) = sent(&t).await;
        emit(
            &mut kid,
            json!({"type":"result","subtype":"success","session_id":Uuid::new_v4(),
            "user_message_uuids":[input]}),
        )
        .await;
        assert_eq!(w.next().await.err(), Some("trial_claude_session_mismatch"));
        assert!(w.send("never").await.is_err());
    }

    #[tokio::test]
    async fn an_interrupt_before_init_still_needs_the_parent_result_not_just_the_ack() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        let (mut w, mut kid, _) = sent(&t).await;
        let turn = w.active_turn_id().unwrap().to_owned();
        w.interrupt().await.unwrap();
        let request = wire::read_frame(&mut kid).await.unwrap();
        assert_eq!(request["request"]["subtype"], "interrupt");
        emit(
            &mut kid,
            json!({"type":"control_response","response":{"subtype":"success",
            "request_id":request["request_id"]}}),
        )
        .await;
        assert!(w.next().await.unwrap().is_empty());
        assert_eq!(w.active_turn_id(), Some(turn.as_str()));
        emit(
            &mut kid,
            json!({"type":"result","subtype":"error_during_execution","is_error":true,
            "session_id":t.session,"user_message_uuids":[]}),
        )
        .await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted {status}] if status=="interrupted"));
        assert!(w.active_turn_id().is_none());
        w.send("next").await.unwrap();
    }
}

#[tokio::test]
async fn after_an_approved_plan_interrupt_only_the_original_mode_may_return_via_init() {
    let d = tempfile::tempdir().unwrap();
    let t = target(d.path());
    let (mut w, mut kid) = active(&t).await;
    emit(&mut kid, json!({"type":"system","subtype":"status","permissionMode":"plan","session_id":t.session})).await;
    w.next().await.unwrap();
    let id = offer(&mut w, &mut kid, &t, ask(2)).await;
    w.answer(id, &Answer::Accept, || true).await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    w.interrupt().await.unwrap();
    let frame = wire::read_frame(&mut kid).await.unwrap();
    emit(
        &mut kid,
        json!({"type":"control_response","response":{"request_id":frame["request_id"],"subtype":"success"}}),
    )
    .await;
    w.next().await.unwrap();
    emit(&mut kid, json!({"type":"result","subtype":"error_during_execution","session_id":t.session})).await;
    w.next().await.unwrap();
    w.send("next").await.unwrap();
    wire::read_frame(&mut kid).await.unwrap();
    emit(&mut kid, init(&t)).await;
    let notes = w.next().await.expect("approved return to original mode at next init");
    assert!(notes.iter().any(|r| matches!(r, Notice::ConfigurationChanged{configuration}
            if configuration.effective.mode.as_deref()==Some("default"))));
}

#[cfg(test)]
mod plan_return_init {
    use super::*;

    fn status(t: &Target, mode: Mode) -> Value {
        json!({"type":"system","subtype":"status","session_id":t.session,"permissionMode":mode.name()})
    }

    async fn interrupted(t: &Target, answer: Answer, via_status: bool) -> (wire::Wire, BufReader<DuplexStream>, Uuid) {
        let (mut w, mut kid, first) = active_with_input(t).await;
        emit(&mut kid, status(t, Mode::Plan)).await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::ConfigurationChanged { configuration }]
            if configuration.effective.mode.as_deref() == Some("plan")));
        let card = offer(&mut w, &mut kid, t, ask(2)).await;
        w.answer(card, &answer, || true).await.unwrap();
        wire::read_frame(&mut kid).await.unwrap();
        w.interrupt().await.unwrap();
        let request = wire::read_frame(&mut kid).await.unwrap();
        assert_eq!(request["request"]["subtype"], "interrupt");
        emit(
            &mut kid,
            json!({"type":"control_response","response":{"subtype":"success",
            "request_id":request["request_id"]}}),
        )
        .await;
        assert!(w.next().await.unwrap().is_empty());
        if via_status {
            // The observed CLI returned to the original mode before its result.
            emit(&mut kid, status(t, t.mode)).await;
            assert!(matches!(&w.next().await.unwrap()[..], [Notice::ConfigurationChanged { configuration }]
                if configuration.effective.mode.as_deref() == Some(t.mode.name())));
        }
        emit(
            &mut kid,
            json!({"type":"result","subtype":"error_during_execution",
            "session_id":t.session,"is_error":true,"user_message_uuids":[first]}),
        )
        .await;
        assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted {status}] if status=="interrupted"));
        w.send("next").await.unwrap();
        let next = check_user(&wire::read_frame(&mut kid).await.unwrap(), t, "next");
        (w, kid, next)
    }

    #[tokio::test]
    async fn an_approved_status_can_arrive_after_the_next_send_but_before_its_init() {
        let dir = tempfile::tempdir().unwrap();
        for original in [Mode::Default, Mode::Auto] {
            let mut t = target(dir.path());
            t.mode = original;
            let (mut w, mut kid, input) = interrupted(&t, Answer::Accept, false).await;
            emit(&mut kid, status(&t, original)).await;
            assert!(matches!(&w.next().await.unwrap()[..], [Notice::ConfigurationChanged { configuration }]
                if configuration.effective.mode.as_deref() == Some(original.name())));
            emit(&mut kid, init(&t)).await;
            assert!(w.next().await.unwrap().is_empty());
            emit(&mut kid, json!({"type":"result","subtype":"success","session_id":t.session,
                "user_message_uuids":[input]})).await;
            assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted {status}] if status=="completed"));

            let (mut w, mut kid, _) = interrupted(&t, Answer::Decline, false).await;
            emit(&mut kid, status(&t, original)).await;
            assert_eq!(w.next().await.err(), Some("trial_claude_permission_mode"));
            let (mut w, mut kid, _) = interrupted(&t, Answer::Accept, false).await;
            let mut wrong = status(&t, original);
            wrong["session_id"] = json!(Uuid::new_v4());
            emit(&mut kid, wrong).await;
            assert_eq!(w.next().await.err(), Some("trial_claude_session_mismatch"));
        }
    }

    #[tokio::test]
    async fn an_approved_return_via_status_or_init_is_consumed_once_for_default_and_auto() {
        let dir = tempfile::tempdir().unwrap();
        for original in [Mode::Default, Mode::Auto] {
            let mut t = target(dir.path());
            t.mode = original;
            for via_status in [false, true] {
                let (mut w, mut kid, next) = interrupted(&t, Answer::Accept, via_status).await;
                let turn = w.active_turn_id().unwrap().to_owned();
                let mut child = init(&t);
                child["parent_tool_use_id"] = json!("child");
                emit(&mut kid, child).await;
                assert!(w.next().await.unwrap().is_empty());
                let mut start = init(&t);
                start["model"] = json!("sonnet-updated");
                emit(&mut kid, start.clone()).await;
                let (scope, rows) = w.next_for_view().await.unwrap();
                assert_eq!(scope.as_deref(), Some(turn.as_str()));
                // Through a status the mode is back already, and init only names the model.
                assert!(names_model(&rows, "sonnet-updated"));
                assert!(matches!(&rows[..], [Notice::ConfigurationChanged { configuration }]
                    if configuration.effective.mode.as_deref() == Some(original.name())));
                emit(&mut kid, start).await;
                assert!(w.next().await.unwrap().is_empty());
                assert_eq!(w.active_turn_id(), Some(turn.as_str()));

                emit(&mut kid, status(&t, Mode::Plan)).await;
                assert!(matches!(&w.next().await.unwrap()[..], [Notice::ConfigurationChanged { .. }]));
                emit(&mut kid, json!({"type":"result","subtype":"success","session_id":t.session,"user_message_uuids":[next]})).await;
                assert!(matches!(&w.next().await.unwrap()[..], [Notice::TurnCompleted { .. }]));
                w.send("third").await.unwrap();
                check_user(&wire::read_frame(&mut kid).await.unwrap(), &t, "third");
                emit(&mut kid, init(&t)).await;
                assert_eq!(w.next().await.err(), Some("trial_claude_permission_mode"), "cannot reuse an exit");
            }
        }
    }

    #[tokio::test]
    async fn an_init_cannot_use_a_decline_or_override_the_original_mode_session_or_directory() {
        let dir = tempfile::tempdir().unwrap();
        let t = target(dir.path());
        for (key, answer, expected) in [
            ("declined", Answer::Decline, "trial_claude_permission_mode"),
            ("permissionMode", Answer::Accept, "trial_claude_permission_mode"),
            ("session_id", Answer::Accept, "trial_claude_session_mismatch"),
            ("cwd", Answer::Accept, "trial_claude_cwd_mismatch"),
        ] {
            let (mut w, mut kid, _) = interrupted(&t, answer, false).await;
            let mut start = init(&t);
            match key {
                "declined" => {}
                "permissionMode" => start[key] = json!("auto"),
                "session_id" => start[key] = json!(Uuid::new_v4()),
                "cwd" => start[key] = json!("different"),
                _ => unreachable!(),
            }
            emit(&mut kid, start).await;
            assert_eq!(w.next().await.err(), Some(expected));
            assert!(w.active_turn_id().is_none());
            assert!(w.send("never").await.is_err());
        }
    }
}

#[tokio::test]
async fn an_unchecked_version_offers_only_a_decline_for_a_tool_it_does_not_know() {
    let dir = tempfile::tempdir().unwrap();
    let t = target(dir.path());
    for (version, allowed) in [("2.1.354", false), (wire::VERIFIED_VERSION, true)] {
        let (out, mut kid) = connect(&t, json!("default"), version).await;
        let mut w = out.unwrap();
        w.send("first").await.unwrap();
        wire::read_frame(&mut kid).await.unwrap();
        let mut first = init(&t);
        first["claude_code_version"] = json!(version);
        emit(&mut kid, first).await;
        w.next().await.unwrap();
        let mut req = ask(0);
        req["request"]["tool_name"] = json!("FutureTool");
        req["request"].as_object_mut().unwrap().remove("matched_ask_rule");
        let id = offer(&mut w, &mut kid, &t, req).await;
        assert_eq!(w.answer(id, &Answer::Accept, || true).await.is_ok(), allowed, "{version}");
    }
}
