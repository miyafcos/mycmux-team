// The pipe accepts a complete session/prompt, then holds only its flush. The
// sending RPC, the receiver and the draft all use their production paths.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PromptChange { Revision, Moved, Closing, Closed }

fn s26_prompt_layout(room: &Room, label: &str) -> PlacementRef {
    let mut state = room.coordinator.lock();
    state.placements.accept(&WindowFragment {
        window_label: label.into(),
        workspaces: vec![json!({
            "id": room.place.workspace_id, "name": "Sample",
            "panes": [{"pane_id": room.place.pane_id, "cwd": room.folder.to_string_lossy(),
                "tabs": [{"tab_id": "other-tab", "session_id": "other-session"}]}],
        })],
        ..Default::default()
    }, "fixture-instance", 1);
    assert!(!state.placements.current("main", room.placement));
    state.placements.reference(label, "fixture-instance", 1, room.coordinator.generation()).unwrap()
}

fn s26_prompt_start(room: &Room, opened: &Opened, text: String) -> tokio::task::JoinHandle<Result<Value, String>> {
    let (coordinator, binding, reference) = (room.coordinator.clone(), owner(room), opened.reference.clone());
    tokio::spawn(async move {
        coordinator.send_acp(binding, reference, text, Default::default(), Uuid::new_v4()).await
    })
}

async fn s26_prompt_change(agent: AgentKind, change: PromptChange) {
    use super::super::transcript::Entry;
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, agent, 7001, "sess-1", version_of(agent), json!({})).await;
    let rpc = rpc_of(&room, &opened);
    let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
    let task = s26_prompt_start(&room, &opened, "first".into());
    gate.waiting().await;
    let prompt = prompt_of(&mut side).await;
    assert_eq!(prompt["params"]["prompt"][0]["text"], "first");
    assert_eq!(activity(&room, &opened), "sending");
    side.update("sess-1", chunk("reply")).await;
    until("the reply waits for the prompt", || {
        room.coordinator.lock().direct.live[&opened.tab].early.len() > 0
    }).await;

    let (label, placement) = match change {
        // No status read has bound the conversation to this revision yet.
        PromptChange::Revision => ("main", s26_prompt_layout(&room, "main")),
        PromptChange::Moved => {
            let destination = s26_prompt_layout(&room, "destination");
            room.coordinator.conversation_status("destination", destination, opened.tab, None).unwrap();
            let mut state = room.coordinator.lock();
            let current = &state.direct.live[&opened.tab].reference;
            assert_ne!(current.subscription_id, opened.reference.subscription_id);
            assert_eq!(current.generation, opened.reference.generation);
            assert_eq!(current.thread_id, opened.reference.thread_id);
            // Seed a replacement draft independently of the old view. A public
            // save_draft by that view is itself blocked while the send is pending.
            state.store.as_mut().unwrap().edit(|data| {
                data.conversations.get_mut(&opened.tab).unwrap().draft = "new draft".into();
                Ok(())
            }).unwrap();
            ("destination", destination)
        }
        PromptChange::Closing => {
            closing_plan(&room, super::super::close::Scope::Window);
            ("main", room.placement)
        }
        PromptChange::Closed => {
            // The tab disappeared, but the child's pipe still belongs to the RPC.
            assert!(room.coordinator.lock().direct.live.remove(&opened.tab).is_some());
            ("main", room.placement)
        }
    };
    if agent == AgentKind::Grok && change == PromptChange::Revision {
        let queued = room.coordinator.lock().direct.live[&opened.tab].early.len();
        side.send(json!({"jsonrpc":"2.0","method":"_x.ai/session/update","params":{
            "sessionId":"sess-1", "update":{"sessionUpdate":"turn_completed","promptId":"early","stopReason":"end_turn"}
        }})).await;
        until("Grok completed before the write flushed", || {
            room.coordinator.lock().direct.live[&opened.tab].early.len() > queued
        }).await;
    }
    side.reply_to(&prompt, json!({"stopReason":"end_turn"})).await;
    assert!(!task.is_finished());
    gate.release();
    let receipt = tokio::time::timeout(Duration::from_secs(5), task).await
        .expect("the writer finished").unwrap().expect("the child received the whole prompt");
    assert!(rpc.failure().is_none());
    if change == PromptChange::Closed {
        until("the closed tab's reply was consumed", || rpc.pending_for_test() == 0).await;
        assert!(!room.coordinator.lock().direct.live.contains_key(&opened.tab));
        assert_eq!(count(&opened, "turnStarted"), 0);
        assert!(transcript_of(&room, opened.tab).is_empty());
        let state = room.coordinator.lock();
        assert_eq!(state.store.as_ref().unwrap().view().unwrap().conversations[&opened.tab].draft, "first");
        return;
    }

    assert_eq!(receipt["turnId"], "acp-turn-1");
    until("completion followed the original operation", || activity(&room, &opened) == "ready").await;
    assert_eq!(transcript_of(&room, opened.tab), [
        Entry::User { text: "first".into(), cut: false, turn_id: None, item_id: None, cancelled: false },
        Entry::Agent { text: "reply".into(), cut: false, turn_id: None, item_id: None },
        Entry::TurnEnd { status: "completed".into() },
    ], "the send is committed once and early text follows the user");
    if change == PromptChange::Closing {
        // Drop only the fixture's pending close so we can send a second prompt.
        assert!(room.coordinator.lock().close.take().is_some());
    }
    let status = room.coordinator.conversation_status(label, placement, opened.tab, None).unwrap();
    let current = opened_of(&room, status, "sess-1");
    if change == PromptChange::Moved {
        assert_eq!(current.status["draft"], "new draft");
        assert_eq!(count(&opened, "turnStarted"), 0, "the old subscription was not revived");
        assert_eq!(count(&current, "turnStarted"), 1);
        assert_eq!(count(&current, "turnCompleted"), 1);
        assert!(screen_sink::routes(current.reference.subscription_id).iter().all(|(window, _)| window == label));
    }
    let receipt = room.coordinator.send_acp(Binding::new(label, placement), current.reference.clone(),
        "next".into(), Default::default(), Uuid::new_v4()).await.expect("the turn is no longer busy");
    assert_eq!(receipt["turnId"], "acp-turn-2");
    let next = prompt_of(&mut side).await;
    assert_eq!(next["params"]["prompt"][0]["text"], "next");
    side.reply_to(&next, json!({"stopReason":"end_turn"})).await;
    until("the next prompt ends", || activity(&room, &current) == "ready").await;
}

#[tokio::test]
async fn s26_prompt_gemini_revision() { s26_prompt_change(AgentKind::Gemini, PromptChange::Revision).await; }
#[tokio::test]
async fn s26_prompt_grok_revision() { s26_prompt_change(AgentKind::Grok, PromptChange::Revision).await; }
#[tokio::test]
async fn s26_prompt_gemini_move() { s26_prompt_change(AgentKind::Gemini, PromptChange::Moved).await; }
#[tokio::test]
async fn s26_prompt_grok_move() { s26_prompt_change(AgentKind::Grok, PromptChange::Moved).await; }
#[tokio::test]
async fn s26_prompt_gemini_closing() { s26_prompt_change(AgentKind::Gemini, PromptChange::Closing).await; }
#[tokio::test]
async fn s26_prompt_grok_closing() { s26_prompt_change(AgentKind::Grok, PromptChange::Closing).await; }
#[tokio::test]
async fn s26_prompt_gemini_closed() { s26_prompt_change(AgentKind::Gemini, PromptChange::Closed).await; }
#[tokio::test]
async fn s26_prompt_grok_closed() { s26_prompt_change(AgentKind::Grok, PromptChange::Closed).await; }

#[tokio::test]
async fn s26_prompt_partial_frame_still_checks_the_placement() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-1", "1.5.24", json!({})).await;
    let rpc = rpc_of(&room, &opened);
    // fake() has a 64 KiB duplex. Even after filling Side's reader, the child
    // cannot have the terminating LF of this request.
    let task = s26_prompt_start(&room, &opened, "a".repeat(160 * 1024));
    let prefix = tokio::time::timeout(Duration::from_secs(5), side.reader.fill_buf()).await.unwrap().unwrap();
    assert!(!prefix.is_empty() && !prefix.contains(&b'\n'));
    s26_prompt_layout(&room, "main");
    let mut first = vec![0; 64 * 1024];
    tokio::time::timeout(Duration::from_secs(5),
        tokio::io::AsyncReadExt::read_exact(&mut side.reader, &mut first)).await.unwrap().unwrap();
    assert!(!first.contains(&b'\n'));
    let outcome = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap();
    assert!(outcome.is_err());
    assert!(rpc.failure().is_some(), "the partial frame cannot be continued under another placement");
    assert_eq!(count(&opened, "turnStarted"), 0);
}

// The child has received the complete line; only the flush is still pending.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum S26AcpChange { Layout, Move, Lifecycle, Closed, LayoutWithoutRead }

fn s26_acp_change(room: &Room, tab: Uuid, change: S26AcpChange) -> (&'static str, PlacementRef) {
    use S26AcpChange::*;
    let label = if change == Move { "mycmux-w1" } else { "main" };
    let mut placement = room.placement;
    if matches!(change, Layout | Move | LayoutWithoutRead) {
        let old = {
            let mut state = room.coordinator.lock();
            let layouts = &mut state.placements;
            if change == Move { layouts.transfer("main", label, &[room.place.workspace_id.clone()]); }
            layouts.accept(&WindowFragment {
                window_label: label.into(),
                workspaces: vec![json!({
                    "id": room.place.workspace_id, "name": "Sample",
                    "panes": [{"pane_id": room.place.pane_id, "cwd": room.folder.to_string_lossy(),
                        "tabs": [{"tab_id":"extra", "session_id":"extra-pty"}]}],
                })],
                ..Default::default()
            }, "fixture-instance", 1);
            assert!(!layouts.current("main", room.placement));
            placement = layouts.reference(label, "fixture-instance", 1, room.placement.generation).unwrap();
            state.direct.live[&tab].reference.subscription_id
        };
        if change != LayoutWithoutRead {
            room.coordinator.conversation_status(label, placement, tab, None).unwrap();
            assert_ne!(room.coordinator.lock().direct.live[&tab].reference.subscription_id, old);
        }
    }
    room.coordinator.save_draft(label, placement, tab, "new draft".into()).unwrap();
    match change {
        Lifecycle => room.coordinator.lock().lifecycle = Some(Uuid::new_v4()),
        Closed => { room.coordinator.lock().direct.live.remove(&tab).unwrap(); }
        _ => {}
    }
    (label, placement)
}

async fn s26_acp_cancel(change: S26AcpChange) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "sess-a", "1.5.24", json!({})).await;
    let prompt = running_turn(&room, &opened, &mut side).await;
    side.send(json!({"jsonrpc":"2.0", "id":41, "method":"session/request_permission",
        "params":permission("sess-a", "tc-1")})).await;
    until("the approval is shown", || pending(&room, &opened).len() == 1).await;
    let rpc = rpc_of(&room, &opened);
    let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
    let cancel = room.coordinator.interrupt_acp(owner(&room), opened.reference.clone(), "acp-turn-1".into());
    let (result, (label, placement)) = tokio::join!(cancel, async {
        gate.waiting().await;
        assert_eq!(side.frame().await["method"], "session/cancel");
        let current = s26_acp_change(&room, opened.tab, change);
        gate.release();
        current
    });
    result.unwrap();
    if change == S26AcpChange::Lifecycle { room.coordinator.lock().lifecycle = None; }
    assert!(rpc.failure().is_none());
    if change == S26AcpChange::Closed {
        assert!(!room.coordinator.lock().direct.live.contains_key(&opened.tab));
        assert_eq!(count(&opened, "requestResolved"), 0);
        side.quiet().await;
        return;
    }
    let now = room.coordinator.conversation_status(label, placement, opened.tab, None).unwrap();
    assert_eq!(now["draft"], "new draft");
    assert_eq!(now["pending"], json!([]), "cancel left an answerable card after {change:?}");
    let current = opened_of(&room, now, "sess-a");
    assert_eq!(count(&current, "requestResolved"), 1);
    let answer = side.frame().await;
    assert_eq!(answer["id"], 41);
    assert_eq!(answer["result"], json!({"outcome":{"outcome":"cancelled"}}));
    side.reply_to(&prompt, json!({"stopReason":"cancelled"})).await;
    until("the interrupted turn ends", || activity(&room, &current) == "ready").await;
    side.quiet().await;
}

#[tokio::test]
async fn s26_cancel_layout_change() { s26_acp_cancel(S26AcpChange::Layout).await; }
#[tokio::test]
async fn s26_cancel_window_move() { s26_acp_cancel(S26AcpChange::Move).await; }
#[tokio::test]
async fn s26_cancel_lifecycle() { s26_acp_cancel(S26AcpChange::Lifecycle).await; }
#[tokio::test]
async fn s26_cancel_closed_tab() { s26_acp_cancel(S26AcpChange::Closed).await; }

async fn s26_acp_load(change: S26AcpChange, delayed_reply: bool) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    if delayed_reply { room.coordinator.lock().replay_quiet = Duration::from_millis(50); }
    // Use the existing Gemini connection so the gate catches session/load, not initialize.
    let (other, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "other", "1.5.24", json!({})).await;
    let tab = plant(&room, AgentKind::Gemini, Some("saved"));
    let rpc = rpc_of(&room, &other);
    let open = |label: &'static str, placement| {
        let mut request = request_of(&room, AgentKind::Gemini);
        request.existing_tab = Some(tab);
        let coordinator = room.coordinator.clone();
        tokio::spawn(async move {
            coordinator.open_acp(label, placement, request, || Err("unexpected new child".into())).await
        })
    };
    let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
    let first = open("main", room.placement);
    gate.waiting().await;
    let load = side.frame().await;
    assert_eq!(load["method"], "session/load");
    assert_eq!(load["params"]["sessionId"], "saved");
    let (label, placement) = s26_acp_change(&room, tab, change);
    gate.release();
    if !delayed_reply { side.reply_to(&load, json!({})).await; }
    let initial = tokio::time::timeout(Duration::from_secs(5), first).await
        .expect("the completed load must not wait indefinitely for its child").unwrap();
    if change == S26AcpChange::Lifecycle { room.coordinator.lock().lifecycle = None; }
    assert!(rpc.failure().is_none());
    if change == S26AcpChange::Closed {
        assert!(!room.coordinator.lock().direct.live.contains_key(&tab));
        return;
    }
    let status = || room.coordinator.conversation_status(label, placement, tab, None).unwrap();
    if delayed_reply {
        initial.as_ref().expect("the write itself opens the conversation");
        until("quiet ends the replay on the new subscription", || status()["replaying"] == false).await;
        side.reply_to(&load, json!({})).await;
    }
    until("the load reply was read", || rpc.pending_for_test() == 0).await;
    // Try the ordinary open again. An available status alone is not enough: the send must work.
    assert_eq!(status()["draft"], "new draft");
    let needs_load = !room.coordinator.lock().direct.live.contains_key(&tab);
    let retry = open(label, placement);
    if needs_load {
        let second = side.frame().await;
        assert_eq!(second["method"], "session/load");
        side.reply_to(&second, json!({})).await;
    }
    let opened = opened_of(&room, retry.await.unwrap().unwrap(), "saved");
    until("the retry reply was read", || rpc.pending_for_test() == 0).await;
    let state = status();
    assert_eq!(state["draft"], "new draft");
    let sent = room.coordinator.send_acp(Binding::new(label, placement), opened.reference.clone(),
        "next".into(), Default::default(), Uuid::new_v4()).await;
    assert!(sent.is_ok(), "after {change:?}, initial={:?}, retried load={needs_load}, replaying={}, send={sent:?}",
        initial.as_ref().err(), state["replaying"]);
    assert_eq!(state["replaying"], false);
    if change != S26AcpChange::LayoutWithoutRead { assert_eq!(count(&opened, "replayEnded"), 1); }
    let next = prompt_of(&mut side).await;
    assert_eq!(next["params"]["sessionId"], "saved");
    side.reply_to(&next, json!({"stopReason":"end_turn"})).await;
    until("the next turn ends", || activity(&room, &opened) == "ready").await;
}

#[tokio::test]
async fn s26_load_layout_change() { s26_acp_load(S26AcpChange::Layout, false).await; }
#[tokio::test]
async fn s26_load_window_move() { s26_acp_load(S26AcpChange::Move, false).await; }
#[tokio::test]
async fn s26_load_lifecycle() { s26_acp_load(S26AcpChange::Lifecycle, false).await; }
#[tokio::test]
async fn s26_load_closed_tab() { s26_acp_load(S26AcpChange::Closed, false).await; }
#[tokio::test]
async fn s26_load_layout_without_read_reopens() { s26_acp_load(S26AcpChange::LayoutWithoutRead, false).await; }
#[tokio::test]
async fn s26_load_rebound_quiet_then_late_reply() { s26_acp_load(S26AcpChange::Move, true).await; }

#[derive(Clone, Copy)]
enum S26AnswerChange { Revision, Move, Quit, Removed }

// Accept a real placement and let the new screen read the conversation. This also changes
// subscription_id, although the same child is still handling the same turn and request.
fn s26_respond_rebind(room: &Room, opened: &Opened, label: &str) -> PlacementRef {
    let placement = {
        let mut state = room.coordinator.lock();
        if label != "main" {
            state.placements.transfer("main", label, std::slice::from_ref(&room.place.workspace_id));
        }
        state.placements.accept(&WindowFragment {
            window_label: label.into(),
            workspaces: vec![json!({
                "id": room.place.workspace_id, "name": "Sample", "panes": [{
                    "pane_id": room.place.pane_id, "cwd": room.folder.to_string_lossy(),
                    "tabs": [{"tab_id":"other","session_id":"pty-other"}]
                }]
            })],
            ..Default::default()
        }, "fixture-instance", 1);
        assert!(!state.placements.current("main", room.placement));
        state.placements.reference(label, "fixture-instance", 1, room.coordinator.generation()).unwrap()
    };
    let status = room.coordinator.conversation_status(label, placement, opened.tab, None).unwrap();
    assert_ne!(status["conversation"]["subscriptionId"], json!(opened.reference.subscription_id));
    assert_eq!(status["pending"].as_array().unwrap().len(), 1);
    room.coordinator.save_draft(label, placement, opened.tab, "new screen draft".into()).unwrap();
    placement
}

async fn s26_respond_acp_flush(agent: AgentKind, change: S26AnswerChange) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, agent, 7001, "sess-1", version_of(agent), json!({})).await;
    let _prompt = running_turn(&room, &opened, &mut side).await;
    let (method, params, answer, expected) = if agent == AgentKind::Grok {
        let params = question("sess-1", "q");
        let text = params["questions"][0]["question"].as_str().unwrap().to_owned();
        let answers = BTreeMap::from([("q1".to_owned(), vec!["B".to_owned()])]);
        ("x.ai/ask_user_question", params, Answer::Respond { answers },
            json!({"outcome":"accepted","answers":{(text):["B"]}}))
    } else {
        ("session/request_permission", permission("sess-1", "tc-1"), Answer::Accept,
            json!({"outcome":{"outcome":"selected","optionId":"allow"}}))
    };
    side.send(json!({"jsonrpc":"2.0","id":7,"method":method,"params":params})).await;
    until("one card", || pending(&room, &opened).len() == 1).await;
    let card = pending(&room, &opened)[0].clone();
    let rpc = rpc_of(&room, &opened);
    let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
    let sent = respond(&room, &opened, &card["requestId"], answer.clone());
    let (result, (label, placement)) = tokio::join!(sent, async {
        gate.waiting().await;
        assert_eq!(side.frame().await, json!({"jsonrpc":"2.0","id":7,"result":expected}));
        let target = match change {
            S26AnswerChange::Revision => ("main", s26_respond_rebind(&room, &opened, "main")),
            S26AnswerChange::Move => ("mycmux-w1", s26_respond_rebind(&room, &opened, "mycmux-w1")),
            S26AnswerChange::Quit => {
                room.coordinator.lock().lifecycle = Some(Uuid::new_v4());
                ("main", room.placement)
            }
            S26AnswerChange::Removed => {
                assert!(room.coordinator.lock().direct.live.remove(&opened.tab).is_some());
                ("main", room.placement)
            }
        };
        gate.release();
        target
    });
    result.unwrap();
    assert!(rpc.failure().is_none());
    if matches!(change, S26AnswerChange::Removed) {
        assert!(!room.coordinator.lock().direct.live.contains_key(&opened.tab));
        assert_eq!(count(&opened, "requestResolved"), 0);
        return;
    }
    if matches!(change, S26AnswerChange::Quit) { room.coordinator.lock().lifecycle = None; }
    let after = room.coordinator.conversation_status(label, placement, opened.tab, None).unwrap();
    assert_eq!(after["pending"], json!([]), "the child will not send a separate resolution");
    assert_eq!(after["activity"], "turning");
    let current: ConversationRef = serde_json::from_value(after["conversation"].clone()).unwrap();
    if matches!(change, S26AnswerChange::Revision | S26AnswerChange::Move) {
        assert_eq!(after["draft"], "new screen draft");
        assert_eq!(count(&opened, "requestResolved"), 0, "no event goes to the old subscription");
        assert_ne!(current.subscription_id, opened.reference.subscription_id);
        let routes = screen_sink::routes(current.subscription_id);
        assert_eq!(routes.len(), 1);
        assert_eq!(routes[0].0, label);
    }
    let resolved: Vec<_> = screen_sink::of(current.subscription_id).into_iter()
        .filter(|event| event["kind"] == "requestResolved").collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0]["requestId"], card["requestId"]);
    assert_eq!(resolved[0]["source"], "localUi");
    // Use the current owner's reference so an outdated placement cannot mask a still-clickable card.
    let request_id = Uuid::parse_str(card["requestId"].as_str().unwrap()).unwrap();
    assert!(room.coordinator.respond_owned(Binding::new(label, placement), rpc, Respond {
        actor: actor(), conversation: current, request_id, answer,
    }).await.is_err());
    side.quiet().await;
}

#[tokio::test]
async fn s26_respond_gemini_after_an_unrelated_tab_is_added() {
    s26_respond_acp_flush(AgentKind::Gemini, S26AnswerChange::Revision).await;
}

#[tokio::test]
async fn s26_respond_gemini_after_a_window_move() {
    s26_respond_acp_flush(AgentKind::Gemini, S26AnswerChange::Move).await;
}

#[tokio::test]
async fn s26_respond_grok_question_after_a_window_move() {
    s26_respond_acp_flush(AgentKind::Grok, S26AnswerChange::Move).await;
}

#[tokio::test]
async fn s26_respond_gemini_while_quit_is_reserved() {
    s26_respond_acp_flush(AgentKind::Gemini, S26AnswerChange::Quit).await;
}

#[tokio::test]
async fn s26_respond_gemini_after_the_live_row_is_removed() {
    s26_respond_acp_flush(AgentKind::Gemini, S26AnswerChange::Removed).await;
}

#[tokio::test]
async fn s26_load_rejected_after_move_notifies_only_the_new_subscription() {
    let room = room(&[(7001, 71, Ends::WhenAsked), (7002, 72, Ends::WhenAsked)]);
    let agent = AgentKind::Gemini;
    let tab = stopped_conversation(&room, agent, 7001, "saved").await;
    let (task, mut side, load) = resume(&room, agent, tab, 7002, handshake(agent, version_of(agent))).await;
    let first = opened_of(&room, task.await.unwrap().unwrap(), "saved");
    let (label, placement) = s26_acp_change(&room, tab, S26AcpChange::Move);
    let status = || room.coordinator.conversation_status(label, placement, tab, None).unwrap();
    let current = opened_of(&room, status(), "saved");
    assert_eq!(current.status["replaying"], true);
    side.send(json!({"jsonrpc":"2.0", "id":load["id"], "error":{"code":-32002,"message":"no session"}})).await;
    until("the rejected load releases the moved conversation", || held(&room).is_empty()).await;
    let stopped = status();
    assert_eq!(stopped["reason"], "trial_resume_refused");
    assert_eq!(stopped["draft"], "new draft");
    assert_eq!(count(&first, "error"), 0);
    assert_eq!(count(&current, "error"), 1);
}

// Delivery to the child and the child's final reply are separate for ACP.
// A later change of subscription cannot reject the prompt already delivered.
async fn s29_acp_reply_after_rebind(agent: AgentKind) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (first, mut side, _) = open_new(&room, agent, 7001, "s", version_of(agent), json!({})).await;
    let receipt = send(&room, &first, "sent").await.unwrap();
    let prompt = prompt_of(&mut side).await;
    let (label, placement) = s26_acp_change(&room, first.tab, S26AcpChange::Move);
    side.reply_to(&prompt, json!({"stopReason":"end_turn"})).await;
    until("the reply settles on the new subscription", || activity(&room, &first) == "ready").await;
    let status = room.coordinator.conversation_status(label, placement, first.tab, None).unwrap();
    assert_eq!(status["lastTurn"]["turnId"], receipt["turnId"]);
    assert_eq!(status["configuration"]["requestState"], "accepted");
    assert_eq!(status["draft"], "new draft");
    assert_eq!(count(&first, "turnCompleted"), 0);
    assert_eq!(count(&opened_of(&room, status, "s"), "turnCompleted"), 1);
}

#[tokio::test]
async fn s29_acp_gemini_accepted_prompt_survives_a_new_subscription() {
    s29_acp_reply_after_rebind(AgentKind::Gemini).await;
}

#[tokio::test]
async fn s29_acp_grok_accepted_prompt_survives_a_new_subscription() {
    s29_acp_reply_after_rebind(AgentKind::Grok).await;
}

#[tokio::test]
async fn s29_acp_old_grok_reply_cannot_reject_or_finish_the_new_operation() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g", "1.0.100", json!({})).await;
    let rpc = rpc_of(&room, &opened);
    let first = running_turn(&room, &opened, &mut side).await;
    side.send(json!({"jsonrpc":"2.0","method":"_x.ai/session/update","params":{
        "sessionId":"g","update":{"sessionUpdate":"turn_completed","promptId":"a","stopReason":"end_turn"}
    }})).await;
    until("first turn ends before its reply", || activity(&room, &opened) == "ready").await;
    let second = running_turn(&room, &opened, &mut side).await;
    assert_eq!(rpc.pending_for_test(), 2);
    side.reply_to(&first, json!({"promptId":"a","stopReason":"end_turn"})).await;
    until("only the second reply remains", || rpc.pending_for_test() == 1).await;
    let current = status(&room, &opened);
    assert_eq!(current["activeTurnId"], "acp-turn-2");
    assert_eq!(current["configuration"]["requestState"], "accepted");
    assert_eq!(current["lastTurn"]["turnId"], "acp-turn-1");
    assert_eq!(count(&opened, "turnCompleted"), 1);
    side.reply_to(&second, json!({"promptId":"b","stopReason":"end_turn"})).await;
    until("the new turn ends with its own reply", || activity(&room, &opened) == "ready").await;
    assert_eq!(count(&opened, "turnCompleted"), 2);
}

#[tokio::test]
async fn s29_acp_grok_completion_before_flush_needs_no_prompt_reply_to_release_the_turn() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Grok, 7001, "g", "1.0.100", json!({})).await;
    let rpc = rpc_of(&room, &opened);
    let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
    let task = s26_prompt_start(&room, &opened, "first".into());
    gate.waiting().await;
    let first = prompt_of(&mut side).await;
    side.send(json!({"jsonrpc":"2.0","method":"_x.ai/session/update","params":{
        "sessionId":"g","update":{"sessionUpdate":"turn_completed","promptId":"early","stopReason":"end_turn"}
    }})).await;
    until("the completion is waiting for flush", || {
        room.coordinator.lock().direct.live[&opened.tab].early.len() > 0
    }).await;
    assert_eq!(activity(&room, &opened), "sending");
    gate.release();
    let receipt = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap().unwrap();
    assert_eq!(receipt["turnId"], "acp-turn-1");
    assert_eq!(activity(&room, &opened), "ready");
    assert_eq!(count(&opened, "turnCompleted"), 1);
    let second = running_turn(&room, &opened, &mut side).await;
    side.reply_to(&first, json!({"promptId":"early","stopReason":"end_turn"})).await;
    until("the old reply has been consumed", || rpc.pending_for_test() == 1).await;
    assert_eq!(status(&room, &opened)["activeTurnId"], "acp-turn-2");
    side.reply_to(&second, json!({"promptId":"second","stopReason":"end_turn"})).await;
    until("the next turn ends", || activity(&room, &opened) == "ready").await;
    assert_eq!(count(&opened, "turnCompleted"), 2);
}

async fn s29_acp_not_written(agent: AgentKind, rebind: bool) {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, agent, 7001, "s", version_of(agent), json!({})).await;
    let rpc = rpc_of(&room, &opened);
    // An earlier reply owns the pipe, so the prompt has registered but its
    // first write cannot be attempted until after the placement changes.
    let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
    let earlier = rpc.clone();
    let writer = tokio::spawn(async move { earlier.write(&json!({"id":71,"result":{}})).await });
    gate.waiting().await;
    assert_eq!(side.frame().await["id"], 71);
    let task = s26_prompt_start(&room, &opened, "keep me".into());
    until("a prompt waits for the writer", || rpc.pending_for_test() == 1).await;
    assert_eq!(activity(&room, &opened), "sending");
    let placement = s26_prompt_layout(&room, "main");
    if rebind {
        room.coordinator.conversation_status("main", placement, opened.tab, None).unwrap();
        assert_ne!(room.coordinator.lock().direct.live[&opened.tab].reference.subscription_id, opened.reference.subscription_id);
    }
    gate.release();
    writer.await.unwrap().unwrap();
    let reason = tokio::time::timeout(Duration::from_secs(5), task).await.unwrap().unwrap().unwrap_err();
    assert!(!reason.contains("outcome unknown"), "{reason}");
    assert!(rpc.failure().is_none());
    assert_eq!(rpc.pending_for_test(), 0);
    side.quiet().await;
    let status = room.coordinator.conversation_status("main", placement, opened.tab, None).unwrap();
    assert_eq!(status["activity"], "ready");
    assert_eq!(status["configuration"]["requestState"], "rejected");
    assert_eq!(status["draft"], "keep me");
    let now = opened_of(&room, status, "s");
    let again = room.coordinator.send_acp(Binding::new("main", placement), now.reference.clone(),
        "keep me".into(), Default::default(), Uuid::new_v4()).await.unwrap();
    assert_eq!(again["turnId"], "acp-turn-1");
    let first = prompt_of(&mut side).await;
    assert_eq!(first["params"]["prompt"][0]["text"], "keep me");
    side.reply_to(&first, json!({"stopReason":"end_turn"})).await;
    until("a new prompt works", || activity(&room, &now) == "ready").await;
}

#[tokio::test]
async fn s29_acp_gemini_no_byte_layout() { s29_acp_not_written(AgentKind::Gemini, false).await; }
#[tokio::test]
async fn s29_acp_grok_no_byte_layout() { s29_acp_not_written(AgentKind::Grok, false).await; }
#[tokio::test]
async fn s29_acp_gemini_no_byte_rebound() { s29_acp_not_written(AgentKind::Gemini, true).await; }
#[tokio::test]
async fn s29_acp_grok_no_byte_rebound() { s29_acp_not_written(AgentKind::Grok, true).await; }

// A refusal before registration is also definite: the RPC has no callback
// on file yet, so the send itself must release its reservation.
#[tokio::test]
async fn s29_acp_unregistered_prompt_is_not_left_as_an_unknown_send() {
    let room = room(&[(7001, 71, Ends::WhenAsked)]);
    let (opened, mut side, _) = open_new(&room, AgentKind::Gemini, 7001, "s", "1.5.24", json!({})).await;
    let rpc = rpc_of(&room, &opened);
    rpc.fill_pending_for_test();
    let reason = send(&room, &opened, "keep this").await.unwrap_err();
    assert!(reason.starts_with("Too many outstanding"), "{reason}");
    side.quiet().await;
    let current = status(&room, &opened);
    assert_eq!(current["activity"], "ready");
    assert_eq!(current["configuration"]["requestState"], "rejected");
    assert_eq!(current["draft"], "keep this");
    assert!(room.coordinator.lock().direct.live[&opened.tab].turns.active_operation().is_none());
}
