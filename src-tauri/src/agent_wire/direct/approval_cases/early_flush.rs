#[cfg(test)]
mod early_flush {
    use super::*;

    // The child can act on the whole line before Windows finishes flushing stdin.
    type Pipe = BufReader<tokio::io::DuplexStream>;
    const FLUSH_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

    fn pair() -> (Seat, Uuid, Arc<Rpc>, Pipe) {
        let (seat, pipe) = start(Some("0.177.4"));
        let other = Uuid::new_v4();
        let rpc = {
            let mut state = seat.coordinator.lock();
            state.direct.live.insert(other, Live::new(
                Binding::new("main", seat.placement), seat.peer.generation, other, other.to_string(),
            ));
            state.direct.connection.as_ref().unwrap().rpc.clone()
        };
        (seat, other, rpc, BufReader::new(pipe))
    }

    async fn read(pipe: &mut Pipe) -> Value {
        tokio::time::timeout(FLUSH_WAIT, rpc::read_frame(pipe)).await.unwrap().unwrap().unwrap()
    }

    async fn push(pipe: &mut Pipe, frame: Value) {
        pipe.get_mut().write_all((frame.to_string() + "\n").as_bytes()).await.unwrap();
    }

    async fn until(mut ok: impl FnMut() -> bool) {
        tokio::time::timeout(FLUSH_WAIT, async {
            while !ok() { tokio::task::yield_now().await; }
        }).await.expect("the reader must apply the child's frame");
    }

    // Exercise the real RPC, turn state and ownership guards, without a Tauri window or a saved draft.
    async fn both_can_send(seat: &Seat, other: Uuid, pipe: &mut Pipe) {
        let owner = Binding::new("main", seat.placement);
        let rpc = seat.on_live(|_, _, _, rpc| rpc.unwrap().clone());
        for (tab, text) in [(seat.tab, "next here"), (other, "next there")] {
            let operation = Uuid::new_v4();
            let reference = {
                let mut state = seat.coordinator.lock();
                let live = state.direct.live.get_mut(&tab).unwrap();
                assert!(live.requests.cards().next().is_none());
                live.turns.begin(operation, Default::default()).unwrap();
                live.reference.clone()
            };
            let (method, params) = codex_port::start_turn(&reference.thread_id, text, &Default::default(), None);
            let call = rpc.guarded_start(method, params, |remaining, write| {
                let mut state = seat.coordinator.lock();
                exists(&state, &owner, &reference)?;
                let live = state.direct.live.get_mut(&tab).unwrap();
                live.turns.writing(operation).map_err(blocked)?;
                let poll = write();
                if remaining == 0 && matches!(poll, Poll::Ready(Ok(_))) {
                    live.turns.committed(operation, live.journal.sequence).map_err(blocked)?;
                }
                Ok(poll)
            }, std::convert::identity);
            let (reply, ()) = tokio::join!(call, async {
                let frame = read(pipe).await;
                assert_eq!(frame["method"], "turn/start");
                assert_eq!(frame["params"]["threadId"], reference.thread_id);
                assert_eq!(frame["params"]["input"][0]["text"], text);
                push(pipe, json!({"id":frame["id"],"result":{"turn":{"id":"next"}}})).await;
            });
            let reply = reply.unwrap();
            let mut state = seat.coordinator.lock();
            let live = state.direct.live.get_mut(&tab).unwrap();
            live.turns.acknowledge(operation, reply["turn"]["id"].as_str().unwrap()).unwrap();
            assert!(matches!(live.turns.activity(), Activity::Turning));
        }
        assert!(rpc.failure().is_none());
    }

    async fn resolved_while_flushing(method: &str, decision: Answer, expected: Value) {
        let (seat, other, rpc, mut pipe) = pair();
        let fields = match method {
            COMMAND => json!({"command":"pwd"}),
            FILE => {
                let start = file_started(patch(&seat, json!({"type":"add"})));
                push(&mut pipe, json!({"method":"item/started","params":start})).await;
                json!({})
            }
            _ => json!({"questions":[{"id":"q","header":"Scope","question":"Which?",
                "options":null,"isOther":false,"isSecret":false}]}),
        };
        push(&mut pipe, json!({"method":method,"id":42,"params":params(&seat, fields)})).await;
        until(|| seat.shown_requests() == 1).await;
        let card = seat.the_card().request_id;
        let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
        let (result, ()) = tokio::join!(answer(&seat, card, decision), async {
            gate.waiting().await;
            assert_eq!(read(&mut pipe).await, json!({"id":42,"result":expected}));
            push(&mut pipe, json!({"method":"serverRequest/resolved",
                "params":params(&seat, json!({"requestId":42}))})).await;
            until(|| seat.shown_requests() == 0).await;
            gate.release();
        });
        assert_eq!(result, Ok(Value::Null));
        assert!(rpc.failure().is_none());
        assert_eq!(seat.described().iter().filter(|kind| kind.as_str() == "requestResolved").count(), 1);
        assert_eq!(seat.tracked_questions(), Ok(()));
        push(&mut pipe, json!({"method":"turn/completed","params":{
            "threadId":seat.thread,"turn":{"id":"t1","status":"completed"}}})).await;
        until(|| seat.activity() == "ready").await;
        both_can_send(&seat, other, &mut pipe).await;
    }

    #[tokio::test]
    async fn command_accepted_before_flush() {
        resolved_while_flushing(COMMAND, Answer::Accept, json!({"decision":"accept"})).await;
    }

    #[tokio::test]
    async fn command_declined_before_flush() {
        resolved_while_flushing(COMMAND, Answer::Decline, json!({"decision":"decline"})).await;
    }

    #[tokio::test]
    async fn file_accepted_before_flush() {
        resolved_while_flushing(FILE, Answer::Accept, json!({"decision":"accept"})).await;
    }

    #[tokio::test]
    async fn file_declined_before_flush() {
        resolved_while_flushing(FILE, Answer::Decline, json!({"decision":"decline"})).await;
    }

    #[tokio::test]
    async fn question_answered_before_flush() {
        let answer = Answer::Respond { answers: BTreeMap::from([("q".into(), vec!["one".into()])]) };
        resolved_while_flushing("item/tool/requestUserInput", answer, json!({"answers":{"q":{"answers":["one"]}}})).await;
    }

    enum DuringFlush {
        Interrupted,
        Completed,
        NewApproval,
    }

    async fn turn_changed_while_flushing(change: DuringFlush) {
        let (seat, other, rpc, mut pipe) = pair();
        let gate = crate::agent_wire::rpc::flush_tests::hold_next_flush(&rpc).await;
        let interrupt = matches!(change, DuringFlush::Interrupted);
        let owner = Binding::new("main", seat.placement);
        let conversation = seat.on_live(|_, _, live, _| live.reference.clone());
        let call = async {
            if interrupt {
                seat.coordinator.interrupt_owned(owner, rpc.clone(), Interrupt {
                    actor: c3f1_actor(), conversation, turn: "t1".into(),
                }).await
            } else {
                seat.coordinator.steer_owned(owner, rpc.clone(), Steer {
                    actor: c3f1_actor(), conversation, turn: "t1".into(), text: "one more".into(),
                }).await
            }
        };
        let (result, ()) = tokio::join!(call, async {
            gate.waiting().await;
            let sent = read(&mut pipe).await;
            assert_eq!(sent["method"], if interrupt { "turn/interrupt" } else { "turn/steer" });
            assert_eq!(sent["params"]["threadId"], seat.thread);
            if matches!(change, DuringFlush::NewApproval) {
                push(&mut pipe, json!({"id":42,"method":COMMAND,"params":params(&seat, json!({"command":"pwd"}))})).await;
                until(|| seat.shown_requests() == 1).await;
            } else {
                let status = if interrupt { "interrupted" } else { "completed" };
                push(&mut pipe, json!({"method":"turn/completed","params":{
                    "threadId":seat.thread,"turn":{"id":"t1","status":status}}})).await;
                until(|| seat.activity() == "ready").await;
            }
            push(&mut pipe, json!({"id":sent["id"],"result":{}})).await;
            gate.release();
        });
        result.expect("the child received the whole request");
        assert!(rpc.failure().is_none());
        if matches!(change, DuringFlush::NewApproval) {
            assert_eq!(seat.activity(), "awaitingAnswer");
            answer(&seat, seat.the_card().request_id, Answer::Decline).await.unwrap();
            assert_eq!(read(&mut pipe).await, json!({"id":42,"result":{"decision":"decline"}}));
            seat.complete("t1");
        }
        both_can_send(&seat, other, &mut pipe).await;
    }

    #[tokio::test]
    async fn interrupted_before_interrupt_flush() {
        turn_changed_while_flushing(DuringFlush::Interrupted).await;
    }

    #[tokio::test]
    async fn completed_before_steer_flush() {
        turn_changed_while_flushing(DuringFlush::Completed).await;
    }

    #[tokio::test]
    async fn approval_before_steer_flush() {
        turn_changed_while_flushing(DuringFlush::NewApproval).await;
    }

    #[tokio::test]
    async fn real_eof_still_blocks_both_bound_conversations() {
        let (seat, other, rpc, pipe) = pair();
        drop(pipe);
        until(|| seat.coordinator.fixture_codex_uncertain()).await;
        assert!(rpc.failure().is_some());
        let state = seat.coordinator.lock();
        for tab in [seat.tab, other] {
            let live = &state.direct.live[&tab];
            assert!(matches!(live.turns.activity(), Activity::Unknown));
            assert!(!state.direct.can_unload(tab));
            assert!(exists(&state, &live.binding, &live.reference).is_err());
        }
    }
}
