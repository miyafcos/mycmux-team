#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum SendChange { Revision, Rebind, Move, Shutdown, Removed, ReplacedConnection, OtherOperation }

fn s26_sender() -> (Seat, Arc<Rpc>, tokio::io::DuplexStream) {
    let (seat, pipe) = c3f1_seat();
    let (place, _) = c2cf_fixture_place(&seat.coordinator);
    let rpc = seat.on_live(|_, _, _, rpc| rpc.unwrap().clone());
    seat.coordinator.lock().store.as_mut().unwrap().edit(|data| {
        data.conversations.insert(seat.tab, Conversation {
            tab: seat.tab, allocation: Uuid::new_v4(), place, cwd: "/fixture".into(),
            preferences: Default::default(), agent: AgentKind::Codex, draft: String::new(),
            session: Some(SessionId::Codex(Uuid::parse_str(&seat.thread).unwrap())),
            account: data.accounts.codex.account, archived: false, codex_home: Some(CodexHome::Terminal),
        });
        Ok(())
    }).unwrap();
    (seat, rpc, pipe)
}

fn s26_move_sender(seat: &Seat, change: SendChange, other_operation: Uuid) {
    use SendChange::*;
    let mut state = seat.coordinator.lock();
    match change {
        Revision | Rebind | Move => {
            let label = if change == Move { "mycmux-w1" } else { "main" };
            if change == Move {
                state.placements.transfer("main", label, &["sample-workspace".into()]);
            }
            state.placements.accept(&WindowFragment {
                window_label: label.into(),
                workspaces: vec![json!({
                    "id": "sample-workspace", "name": "Sample", "panes": [{
                        "pane_id": "sample-place", "tabs": [{"tab_id":"other", "session_id":"pty-other"}]
                    }]
                })],
                ..Default::default()
            }, "", 0);
            assert!(!state.placements.current("main", seat.placement));
            let next = state.placements.reference(label, "", 0, seat.placement.generation).unwrap();
            drop(state);
            if change != Revision {
                let old = seat.subscription();
                seat.coordinator.conversation_status(label, next, seat.tab, None).unwrap();
                assert_ne!(seat.subscription(), old);
            }
        }
        Shutdown => state.lifecycle = Some(Uuid::new_v4()),
        Removed => { state.direct.live.remove(&seat.tab).unwrap(); }
        ReplacedConnection => state.direct.connection.as_mut().unwrap().generation = Uuid::new_v4(),
        OtherOperation => {
            let turns = &mut state.direct.live.get_mut(&seat.tab).unwrap().turns;
            *turns = Turns::default();
            turns.begin(other_operation, Default::default()).unwrap();
        }
    }
}

async fn s26_send_change(change: SendChange) {
    use SendChange::*;
    let (seat, rpc, pipe) = s26_sender();
    let mut pipe = BufReader::new(pipe);
    let operation = Uuid::new_v4();
    let other = Uuid::new_v4();
    let reference = seat.on_live(|_, _, live, _| live.reference.clone());
    let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
    let send = seat.coordinator.send_codex(Binding::new("main", seat.placement), rpc.clone(), reference,
        operation, "first".into(), Default::default());
    let (receipt, ()) = tokio::join!(send, async {
        gate.waiting().await;
        let sent = rpc::read_frame(&mut pipe).await.unwrap().unwrap();
        let (method, _) = codex_port::start_turn(&seat.thread, "first", &Preferences::default(), None);
        assert_eq!(sent["method"], method);
        s26_move_sender(&seat, change, other);
        if matches!(change, Rebind | Move | Removed | ReplacedConnection | OtherOperation) {
            // A new draft stored by the new owner must not be cleared by a late receipt.
            seat.coordinator.lock().store.as_mut().unwrap().edit(|data| {
                data.conversations.get_mut(&seat.tab).unwrap().draft = "next draft".into();
                Ok(())
            }).unwrap();
        }
        if matches!(change, Revision | Rebind | Move | Shutdown) {
            seat.name_turn("during");
            seat.complete("during");
        }
        let reply = json!({"id":sent["id"], "result":{"turn":{"id":"during"}}});
        pipe.get_mut().write_all((reply.to_string() + "\n").as_bytes()).await.unwrap();
        gate.release();
    });
    if change == Shutdown { seat.coordinator.lock().lifecycle = None; }
    let draft = seat.coordinator.lock().store.as_ref().unwrap().view().unwrap()
        .conversations[&seat.tab].draft.clone();
    if matches!(change, Rebind | Move | Removed | ReplacedConnection | OtherOperation) {
        assert_eq!(draft, "next draft");
    }
    assert!(rpc.failure().is_none());
    if change == Removed {
        assert!(!seat.coordinator.lock().direct.live.contains_key(&seat.tab));
        return;
    }
    if matches!(change, ReplacedConnection | OtherOperation) {
        let expected = if change == OtherOperation { other } else { operation };
        seat.on_live(|_, _, live, _| {
            assert_eq!(live.turns.active_operation(), Some(expected));
            assert!(live.turns.turn_named(expected).is_none());
        });
        return;
    }
    let activity = seat.activity();
    let next = seat.on_live(|_, _, live, _| live.turns.begin(other, Default::default()));
    assert!(activity == "ready" && next.is_ok(), "{change:?}: activity={activity}, next={next:?}, receipt={receipt:?}");
    assert_eq!(receipt.unwrap()["turnId"], "during");
    let events = seat.journal();
    for kind in ["turnStarted", "turnCompleted"] {
        assert_eq!(events.iter().filter(|e| e["kind"] == kind).count(), 1);
    }
    if matches!(change, Revision | Shutdown) { assert!(draft.is_empty()); }
}

#[tokio::test]
async fn s26_send_revision() { s26_send_change(SendChange::Revision).await; }
#[tokio::test]
async fn s26_send_rebound() { s26_send_change(SendChange::Rebind).await; }
#[tokio::test]
async fn s26_send_move() { s26_send_change(SendChange::Move).await; }
#[tokio::test]
async fn s26_send_shutdown() { s26_send_change(SendChange::Shutdown).await; }
#[tokio::test]
async fn s26_send_removed() { s26_send_change(SendChange::Removed).await; }
#[tokio::test]
async fn s26_send_replaced_connection() { s26_send_change(SendChange::ReplacedConnection).await; }
#[tokio::test]
async fn s26_send_other_operation() { s26_send_change(SendChange::OtherOperation).await; }

#[tokio::test]
async fn s26_send_partial_write_keeps_the_placement_check() {
    use tokio::io::AsyncReadExt;
    let (seat, rpc, mut pipe) = s26_sender();
    let reference = seat.on_live(|_, _, live, _| live.reference.clone());
    let send = seat.coordinator.send_codex(Binding::new("main", seat.placement), rpc.clone(), reference,
        Uuid::new_v4(), "x".repeat(4096), Default::default());
    let (receipt, ()) = tokio::join!(biased; send, async {
        let mut start = [0; 1024];
        tokio::time::timeout(std::time::Duration::from_secs(5), pipe.read_exact(&mut start)).await.unwrap().unwrap();
        assert!(!start.contains(&b'\n'));
        s26_move_sender(&seat, SendChange::Revision, Uuid::new_v4());
    });
    assert!(receipt.is_err());
    assert!(rpc.failure().is_some());
    assert!(!seat.journal().iter().any(|e| e["kind"] == "turnStarted"));
}

// The UI may publish a different layout after the answer has left the pipe.
fn s26_respond_revision(seat: &Seat) {
    let mut state = seat.coordinator.lock();
    state.placements.accept(&WindowFragment {
        window_label: "main".into(),
        workspaces: vec![json!({
            "id": "sample-workspace", "name": "Sample", "panes": [{
                "pane_id": "sample-place", "tabs": [{"tab_id":"other", "session_id":"pty-other"}]
            }]
        })],
        ..Default::default()
    }, "", 0);
    assert!(!state.placements.current("main", seat.placement));
}

fn s26_respond_card(seat: &Seat) -> (Arc<Rpc>, Respond) {
    seat.begin_turn();
    seat.name_turn("t1");
    assert!(seat.ask(7, "t1", "c1", "cargo test").is_none());
    let request_id = seat.the_card().request_id;
    seat.on_live(|_, _, live, rpc| (rpc.unwrap().clone(), Respond {
        actor: c3f1_actor(), conversation: live.reference.clone(), request_id, answer: Answer::Decline,
    }))
}

async fn s26_respond_codex_flush(child_first: bool) {
    let (seat, pipe) = c3f1_seat();
    let (rpc, request) = s26_respond_card(&seat);
    let id = request.request_id;
    let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
    let mut reader = BufReader::new(pipe);
    let answer = seat.coordinator.respond_owned(Binding::new("main", seat.placement), rpc.clone(), request);
    let (result, ()) = tokio::join!(answer, async {
        gate.waiting().await;
        assert_eq!(rpc::read_frame(&mut reader).await.unwrap().unwrap(), json!({"id":7,"result":{"decision":"decline"}}));
        s26_respond_revision(&seat);
        if child_first { seat.child_resolves(7, "t1", "c1"); }
        assert!(seat.ask(8, "t1", "c2", "cargo build").is_none());
        gate.release();
    });
    result.unwrap();
    assert!(rpc.failure().is_none());
    // Before a late resolution from Codex, the local answer must already be final.
    assert_eq!(seat.shown_requests(), 1);
    let untouched = seat.the_card().request_id;
    assert_ne!(untouched, id);
    if !child_first { seat.child_resolves(7, "t1", "c1"); }
    assert_eq!(seat.the_card().request_id, untouched);
    let resolved: Vec<_> = seat.journal().into_iter().filter(|e| e["kind"] == "requestResolved").collect();
    assert_eq!(resolved.len(), 1);
    assert_eq!(resolved[0]["requestId"], json!(id));
    assert_eq!(resolved[0]["source"] == "localUi", !child_first);
}

#[tokio::test]
async fn s26_respond_codex_revision_resolves_once_before_a_late_child_notice() {
    s26_respond_codex_flush(false).await;
}

#[tokio::test]
async fn s26_respond_codex_revision_does_not_repeat_the_child_resolution() {
    s26_respond_codex_flush(true).await;
}

#[tokio::test]
async fn s26_respond_codex_does_not_retire_a_replacement_card_thread_or_connection() {
    for replaced in ["card", "thread", "connection"] {
        let (seat, pipe) = c3f1_seat();
        let (rpc, request) = s26_respond_card(&seat);
        let original = seat.the_card();
        let gate = rpc::flush_tests::hold_next_flush(&rpc).await;
        let mut reader = BufReader::new(pipe);
        let answer = seat.coordinator.respond_owned(Binding::new("main", seat.placement), rpc.clone(), request);
        let (result, expected) = tokio::join!(answer, async {
            gate.waiting().await;
            assert_eq!(rpc::read_frame(&mut reader).await.unwrap().unwrap()["id"], 7);
            let mut state = seat.coordinator.lock();
            let kept = match replaced {
                "card" => state.direct.live.get_mut(&seat.tab).unwrap().requests
                    .revise(original.request_id, original.prompt.clone()).unwrap(),
                "thread" => {
                    state.direct.live.get_mut(&seat.tab).unwrap().reference.thread_id = Uuid::new_v4().to_string();
                    original.request_id
                }
                _ => {
                    state.direct.connection.as_mut().unwrap().generation = Uuid::new_v4();
                    original.request_id
                }
            };
            gate.release();
            kept
        });
        result.unwrap();
        assert!(rpc.failure().is_none());
        assert_eq!(seat.the_card().request_id, expected, "{replaced}");
        assert!(!seat.journal().iter().any(|e| e["kind"] == "requestResolved"));
    }
}

#[tokio::test]
async fn s26_respond_codex_partial_write_still_fails_if_the_layout_changes() {
    use tokio::io::AsyncReadExt;
    let (seat, mut pipe) = c3f1_seat();
    let (rpc, request) = s26_respond_card(&seat);
    // attach_waiting_fixture has a 1024-byte pipe. Leave four bytes for the answer.
    let fill = json!({"id":1, "result":"x".repeat(999)});
    assert_eq!(serde_json::to_vec(&fill).unwrap().len() + 1, 1020);
    rpc.write(&fill).await.unwrap();
    let answer = seat.coordinator.respond_owned(Binding::new("main", seat.placement), rpc.clone(), request);
    let (result, ()) = tokio::join!(biased; answer, async {
        let mut full = [0; 1024];
        tokio::time::timeout(std::time::Duration::from_secs(5), pipe.read_exact(&mut full)).await.unwrap().unwrap();
        assert_eq!(&full[1019..1021], b"\n{");
        s26_respond_revision(&seat);
    });
    assert!(result.is_err());
    assert!(rpc.failure().is_some());
    assert!(!seat.journal().iter().any(|e| e["kind"] == "requestResolved"));
}

fn s29_begin_send(
    seat: &Seat, rpc: &Arc<Rpc>, placement: PlacementRef, text: &'static str,
) -> tokio::task::JoinHandle<Result<Value, String>> {
    let coordinator = seat.coordinator.clone();
    let rpc = rpc.clone();
    let reference = seat.on_live(|_, _, live, _| live.reference.clone());
    tokio::spawn(async move {
        coordinator.send_codex(Binding::new("main", placement), rpc, reference,
            Uuid::new_v4(), text.into(), Default::default()).await
    })
}

pub(super) fn assert_accepted_draft_cleared(coordinator: &Coordinator, placement: PlacementRef, tab: Uuid) {
    let status = coordinator.conversation_status("main", placement, tab, None).unwrap();
    assert_eq!(status["draft"], "");
    let mut state = coordinator.lock();
    let store = state.store.as_mut().unwrap();
    assert!(!store.fail_next_draft_clear);
    assert!(store.view().unwrap().conversations[&tab].draft.is_empty());

    // An unrelated save must carry the pending clear to disk.
    let order = store.edit(|data| data.next_close_order()).unwrap();
    let bytes = std::fs::read(store.directory().join("ledger.json")).unwrap();
    let saved: super::super::store::Data = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(saved.close_order, order);
    assert!(saved.conversations[&tab].draft.is_empty());
}

#[tokio::test]
async fn trial_save_codex_accepts_once_when_clearing_the_draft_fails() {
    check_single_codex_send(true).await;
}

#[tokio::test]
async fn trial_save_codex_sends_once_after_a_refused_edit() {
    check_single_codex_send(false).await;
}

async fn check_single_codex_send(fail_clear: bool) {
    use std::time::Duration;
    let (seat, rpc, pipe) = s26_sender();
    let mut pipe = BufReader::new(pipe);
    {
        let mut state = seat.coordinator.lock();
        let store = state.store.as_mut().unwrap();
        if fail_clear {
            store.fail_next_draft_clear = true;
        } else {
            let refused = super::super::store::fail_saves_for_test(|| store.edit(|data| data.next_close_order()));
            assert_eq!(refused, Err("trial_store_save_failed"));
        }
    }
    let request = s29_begin_send(&seat, &rpc, seat.placement, "only once");
    let sent = tokio::time::timeout(Duration::from_secs(5), rpc::read_frame(&mut pipe)).await.unwrap().unwrap().unwrap();
    assert_eq!(sent["method"], "turn/start");
    assert_eq!(sent["params"]["input"][0]["text"], "only once");
    let reply = json!({"id":sent["id"], "result":{"turn":{"id":"accepted"}}});
    pipe.get_mut().write_all(format!("{reply}\n").as_bytes()).await.unwrap();
    assert_eq!(request.await.unwrap().unwrap()["turnId"], "accepted");
    assert_accepted_draft_cleared(&seat.coordinator, seat.placement, seat.tab);
    assert!(tokio::time::timeout(Duration::from_millis(150), rpc::read_frame(&mut pipe)).await.is_err());
}

async fn s29_codex_late_receipt(change: SendChange) {
    let (seat, rpc, pipe) = s26_sender();
    let mut pipe = BufReader::new(pipe);
    let request = s29_begin_send(&seat, &rpc, seat.placement, "first");
    let sent = rpc::read_frame(&mut pipe).await.unwrap().unwrap();
    assert_eq!(rpc.committed_for_test(), 1);
    // Both notifications can overtake the reply to the original request.
    seat.name_turn("first-turn");
    seat.complete("first-turn");
    assert_eq!(seat.activity(), "ready");
    seat.coordinator.save_draft("main", seat.placement, seat.tab, "next draft".into()).unwrap();
    let next = if change == SendChange::OtherOperation {
        Some(seat.begin_operation())
    } else {
        s26_move_sender(&seat, change, Uuid::new_v4());
        None
    };
    let reply = json!({"id":sent["id"], "result":{"turn":{"id":"first-turn"}}});
    pipe.get_mut().write_all((reply.to_string() + "\n").as_bytes()).await.unwrap();
    let receipt = request.await.unwrap();
    assert!(rpc.failure().is_none());
    assert_eq!(seat.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&seat.tab].draft, "next draft");
    if change == SendChange::Rebind {
        assert_eq!(receipt.unwrap()["turnId"], "first-turn");
        return;
    }
    let reason = if let Some(next) = next {
        seat.on_live(|_, _, live, _| {
            assert_eq!(live.turns.active_operation(), Some(next));
            assert!(live.turns.turn_named(next).is_none());
        });
        "trial_operation_changed"
    } else {
        "trial_conversation_reference_stale"
    };
    assert_eq!(receipt.unwrap_err(), Failure::Unknown(reason.into()).message());
}

#[tokio::test]
async fn s29_codex_receipt_after_next_send_is_not_an_unsent_frame() {
    s29_codex_late_receipt(SendChange::OtherOperation).await;
}

#[tokio::test]
async fn s29_codex_receipt_after_connection_change_is_not_an_unsent_frame() {
    s29_codex_late_receipt(SendChange::ReplacedConnection).await;
}

#[tokio::test]
async fn s29_codex_receipt_after_resubscription_still_names_its_turn() {
    s29_codex_late_receipt(SendChange::Rebind).await;
}

async fn s29_codex_before_first_byte(change: SendChange) {
    let (seat, rpc, pipe) = s26_sender();
    let mut pipe = BufReader::new(pipe);
    // Fill the entire fixture pipe so the first poll_write of this send accepts no bytes.
    let fill = json!({"id":1, "result":"x".repeat(1003)});
    assert_eq!(serde_json::to_vec(&fill).unwrap().len() + 1, 1024);
    rpc.write(&fill).await.unwrap();
    let request = s29_begin_send(&seat, &rpc, seat.placement, "first");
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        while rpc.pending_for_test() == 0 { tokio::task::yield_now().await; }
    }).await.unwrap();
    assert_eq!(rpc.pending_for_test(), 1);
    assert_eq!(rpc.committed_for_test(), 0);
    assert_eq!(seat.activity(), "sending");
    s26_move_sender(&seat, change, Uuid::new_v4());
    assert_eq!(rpc::read_frame(&mut pipe).await.unwrap().unwrap(), fill);
    let receipt = request.await.unwrap();
    let error = receipt.unwrap_err();
    assert!(!error.contains("outcome unknown"), "{error}");
    assert!(rpc.failure().is_none());
    assert_eq!(seat.activity(), "ready");
    let placement = seat.coordinator.lock().placements.reference("main", "", 0, seat.placement.generation).unwrap();
    let status = seat.coordinator.conversation_status("main", placement, seat.tab, None).unwrap();
    assert_eq!(status["draft"], "first");
    let request = s29_begin_send(&seat, &rpc, placement, "second");
    let sent = rpc::read_frame(&mut pipe).await.unwrap().unwrap();
    assert_eq!(sent["params"]["input"][0]["text"], "second");
    let reply = json!({"id":sent["id"], "result":{"turn":{"id":"second-turn"}}});
    pipe.get_mut().write_all((reply.to_string() + "\n").as_bytes()).await.unwrap();
    let retry = request.await.unwrap();
    assert_eq!(retry.unwrap()["turnId"], "second-turn");
}

#[tokio::test]
async fn s29_codex_layout_change_before_the_first_byte_allows_a_retry() {
    s29_codex_before_first_byte(SendChange::Revision).await;
}

#[tokio::test]
async fn s29_codex_resubscription_before_the_first_byte_allows_a_retry() {
    s29_codex_before_first_byte(SendChange::Rebind).await;
}

#[tokio::test]
async fn s29_codex_a_full_reply_table_rejects_the_send_without_leaving_it_busy() {
    let (seat, rpc, _pipe) = s26_sender();
    rpc.fill_pending_for_test();
    let reference = seat.on_live(|_, _, live, _| live.reference.clone());
    let result = seat.coordinator.send_codex(Binding::new("main", seat.placement), rpc.clone(), reference,
        Uuid::new_v4(), "keep this".into(), Default::default()).await;
    assert_eq!(result.unwrap_err(), "Too many outstanding Codex RPCs");
    assert!(rpc.failure().is_none());
    assert_eq!(seat.coordinator.lock().store.as_ref().unwrap().view().unwrap().conversations[&seat.tab].draft, "keep this");
    let activity = seat.activity();
    let (request, retry) = seat.on_live(|_, _, live, _| {
        (json!(live.turns.configuration.request_state), live.turns.begin(Uuid::new_v4(), Default::default()))
    });
    assert_eq!((activity, request, retry), (json!("ready"), json!("rejected"), Ok(())));
}
