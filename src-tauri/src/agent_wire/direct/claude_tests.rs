//! The conversation entry, child and close plan share the real ledger in a temporary runtime.
//! The launch boundary supplies two one-way pipes and a synthetic process, never a CLI.
use super::*;
use super::super::{
    acp_child::{Launch, Started},
    agents, claude_child as child, claude_tests as fixture, claude_wire as wire, close,
    conversation_declaration, transcript::Entry,
    tree_stop::fake::{Ends, FakeProcesses},
    trial_boot_script_with, Trial,
};
use crate::window_registry::WindowFragment;
use std::time::Duration;
use tokio::io::{AsyncReadExt, BufReader, DuplexStream};

const ASK: &str = "短く答えて";
const REPLY: &str = "はい。";
const PID: u32 = 7401;
const BIRTH: u64 = 401;

struct Room {
    owner: Coordinator,
    placement: PlacementRef,
    processes: Arc<FakeProcesses>,
    runtime: tempfile::TempDir,
    folder: tempfile::TempDir,
    trial: Trial,
}

fn room(switches: Option<&str>) -> Room {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join("agent-wire-trial.v1"), "1\n").unwrap();
    if let Some(settings) = switches {
        std::fs::write(runtime.path().join(agents::FILE), settings).unwrap();
    }
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    let processes = Arc::new(FakeProcesses::default());
    let owner = Coordinator::build(&trial, processes.clone()).unwrap();
    let folder = tempfile::tempdir().unwrap();
    let placement = {
        let mut state = owner.lock();
        state.screen = screen_sink::recorder();
        state.placements.accept(&WindowFragment {
            window_label: "main".into(),
            workspaces: vec![json!({
                "id":"workspace", "name":"Sample",
                "panes":[{"pane_id":"pane", "cwd":dunce::canonicalize(folder.path()).unwrap(), "tabs":[]}]
            })],
            ..Default::default()
        }, "document", 1);
        state.placements.reference("main", "document", 1, owner.generation()).unwrap()
    };
    Room { owner, placement, processes, runtime, folder, trial }
}

fn request() -> StartRequest {
    serde_json::from_value(json!({
        "actor":{"document":{"proof":Uuid::new_v4()}},
        "agent":"claude", "place":{"workspaceId":"workspace","paneId":"pane"},
        "operation":Uuid::new_v4(), "existingTab":null
    })).unwrap()
}

fn request_for(agent: AgentKind) -> StartRequest {
    StartRequest { agent, ..request() }
}

fn nothing_started(r: &Room) {
    let state = r.owner.lock();
    let data = state.store.as_ref().unwrap().view().unwrap();
    assert!(data.children.is_empty() && data.conversations.is_empty());
    assert!(state.direct.live.is_empty());
    assert!(!r.runtime.path().join("pane-sessions").exists());
    assert!(r.processes.calls().is_empty());
}

#[test]
fn trial_off_with_a_saved_claude_switch_does_not_probe_or_publish() {
    let runtime = tempfile::tempdir().unwrap();
    std::fs::write(runtime.path().join(agents::FILE), r#"{"claude":true}"#).unwrap();
    let trial = Trial::read_at_startup(Ok(runtime.path().to_owned()));
    assert!(trial.agent_switches().is_none());
    assert!(Coordinator::build(&trial, Arc::new(FakeProcesses::default())).is_none());
    assert!(trial_boot_script_with(&trial, || panic!("probed on an OFF boot")).is_none());
    assert!(conversation_declaration(&trial).is_empty());
    assert!(!runtime.path().join("agent-wire").exists());
    assert!(!runtime.path().join("pane-sessions").exists());
}

#[tokio::test]
async fn claude_off_by_default_or_by_itself_never_reaches_lookup_or_launch() {
    for settings in [None, Some(r#"{"gemini":true,"grok":true,"claude":false}"#)] {
        let r = room(settings);
        assert!(agents::AVAILABLE.contains(&AgentKind::Claude));
        assert!(!r.trial.agent_switches().unwrap().claude);
        assert!(!conversation_declaration(&r.trial).iter().any(|row| row.agent == "claude" && row.enabled));
        let opened = r.owner.open_claude("main", r.placement, request(), |_| panic!("looked up a disabled agent")).await;
        assert_eq!(opened.unwrap_err(), "trial_agent_off_claude");
        nothing_started(&r);
    }
}

#[tokio::test]
async fn an_old_layout_cannot_probe_or_open_the_child() {
    let r = room(Some(r#"{"claude":true}"#));
    let old = PlacementRef { revision: Uuid::new_v4(), ..r.placement };
    let opened = r.owner.open_claude("main", old, request(), |_| panic!("looked up before checking the pane")).await;
    assert!(opened.is_err());
    nothing_started(&r);
}

// Independent endpoints let the child see EOF on its input while its output is still open.
struct Side {
    input: BufReader<DuplexStream>,
    output: BufReader<DuplexStream>,
}

async fn open(r: &Room) -> (ConversationRef, child::Target, Side) {
    open_as(r, AgentKind::Claude, PID).await
}

async fn open_as(r: &Room, agent: AgentKind, pid: u32) -> (ConversationRef, child::Target, Side) {
    let (reader, output) = tokio::io::duplex(65536);
    let (writer, input) = tokio::io::duplex(65536);
    let mut side = Side { input: BufReader::new(input), output: BufReader::new(output) };
    let processes = r.processes.clone();
    let (send_target, target) = tokio::sync::oneshot::channel();
    let opened = r.owner.open_claude("main", r.placement, request_for(agent), move |target| {
        assert!(send_target.send(target.clone()).is_ok());
        Ok(Launch {
            available_mib: Some(4096),
            start: Box::new(move || {
                assert!(processes.living.lock().unwrap().insert(pid, (BIRTH, Ends::WhenAsked)).is_none());
                Ok(Started { child: None, pid, birth: BIRTH, reader: Box::new(reader), writer: Box::new(writer) })
            }),
            enclose: Box::new(|_| Ok(Box::new(()))),
        })
    });
    let handshake = async {
        let frame = wire::read_frame(&mut side.input).await.unwrap();
        assert_eq!(frame["type"], "control_request");
        assert_eq!(frame["request"]["subtype"], "initialize");
        fixture::emit(&mut side.output, json!({
            "type":"control_response", "response":{
                "request_id":frame["request_id"].as_str().unwrap(), "subtype":"success",
                "pending_permission_requests":[], "response":{
                    "current_permission_mode":"default", "claude_code_version":wire::VERIFIED_VERSION,
                    "models":[{"value":"sonnet","displayName":"Sonnet"}]
                }
            }
        })).await;
    };
    let (status, ()) = tokio::join!(opened, handshake);
    let status = status.unwrap();
    let target = target.await.unwrap();
    assert_eq!(target.cwd, dunce::canonicalize(r.folder.path()).unwrap());
    assert_eq!(target.mode, child::Mode::Default);
    assert!(!target.resume && !target.session.is_nil());
    assert_eq!(status["activity"], "ready");
    let reference: ConversationRef = serde_json::from_value(status["conversation"].clone()).unwrap();
    assert_eq!(reference.thread_id, target.session.to_string());
    let state = r.owner.lock();
    let data = state.store.as_ref().unwrap().view().unwrap();
    assert_eq!(data.children[&child::slot_of(agent, reference.tab_id)].phase, Phase::Observed { pid, birth: BIRTH });
    let record = &data.conversations[&reference.tab_id];
    assert_eq!(record.agent, agent);
    assert_eq!(record.session, Some(SessionId::Claude(reference.thread_id.clone())));
    (reference, target, side)
}

async fn send(r: &Room, label: &str, reference: ConversationRef, text: &str) -> Result<Value, String> {
    r.owner.send_claude(
        Binding::new(label, r.placement), reference, text.to_owned(), Preferences::default(), Uuid::new_v4(),
    ).await
}

fn verified_init(target: &child::Target) -> Value {
    let mut init = fixture::init(target);
    init["claude_code_version"] = json!(wire::VERIFIED_VERSION);
    init
}

async fn turn(r: &Room, reference: &ConversationRef, target: &child::Target, side: &mut Side) {
    let mut old = reference.clone();
    old.generation = Uuid::new_v4();
    assert!(send(r, "main", old, "old child").await.is_err());
    let mut old = reference.clone();
    old.subscription_id = Uuid::new_v4();
    assert!(send(r, "main", old, "old subscription").await.is_err());
    assert!(send(r, "another", reference.clone(), "wrong window").await.is_err());

    // The first line after initialize must be the current owner's only message.
    let peer = async {
        let frame = wire::read_frame(&mut side.input).await.unwrap();
        assert_eq!(frame["type"], "user");
        assert_eq!(frame["session_id"], target.session.to_string());
        assert_eq!(frame["message"], json!({"role":"user","content":ASK}));
        fixture::emit(&mut side.output, verified_init(target)).await;
        fixture::emit(&mut side.output, json!({
            "type":"assistant", "session_id":target.session,
            "message":{"role":"assistant","id":"msg_sample","content":[{"type":"text","text":REPLY}]}
        })).await;
        fixture::emit(&mut side.output, json!({
            "type":"result","session_id":target.session,"subtype":"success","result":REPLY,"is_error":false,
            "user_message_uuids":[frame["uuid"]]
        })).await;
    };
    let (receipt, ()) = tokio::join!(send(r, "main", reference.clone(), ASK), peer);
    let receipt = receipt.unwrap();
    let events = loop {
        let events = screen_sink::of(reference.subscription_id);
        if events.iter().any(|event| event["kind"] == "turnCompleted") { break events; }
        tokio::time::sleep(Duration::from_millis(10)).await;
    };
    assert!(receipt["turnId"].as_str().is_some_and(|s| !s.is_empty()));
    let messages: Vec<_> = events.iter().filter(|event| event["kind"] == "messageCompleted").map(|event| {
        assert_eq!(event["turnId"], receipt["turnId"]);
        (event["role"].as_str().unwrap(), event["text"].as_str().unwrap())
    }).collect();
    assert_eq!(messages, [("user", ASK), ("assistant", REPLY)]);
    let ends: Vec<_> = events.iter().filter(|event| event["kind"] == "turnCompleted").collect();
    assert_eq!(ends.len(), 1);
    assert_eq!(ends[0]["turnId"], receipt["turnId"]);
    assert_eq!(ends[0]["status"], "completed");
    let status = r.owner.conversation_status("main", r.placement, reference.tab_id, None).unwrap();
    assert_eq!(status["activity"], "ready");
    let writer = r.owner.lock().store.as_ref().unwrap().transcripts().clone();
    writer.flush();
    let turn = receipt["turnId"].as_str().unwrap();
    assert_eq!(transcript::read_claude(writer.directory(), reference.tab_id, 0).unwrap(), [
        Entry::User { text: ASK.into(), cut: false, turn_id: Some(turn.into()), item_id: Some(format!("claude-user-{turn}")), cancelled: false },
        Entry::Agent { text: REPLY.into(), cut: false, turn_id: Some(turn.into()), item_id: Some("claude-text-0".into()) },
        Entry::TurnEnd { status: "completed".into() },
    ]);
}

async fn close_window(r: &Room, tab: Uuid, mut side: Side) {
    let operation = {
        let mut state = r.owner.lock();
        let direct = &state.direct;
        let plan = close::Close::prepare_with(
            |_| None, |id| direct.can_unload(id), |id| direct.uses_child_stop(id),
            &state.placements, state.store.as_ref().unwrap(), "main", r.placement, close::Scope::Window, Vec::new(), false,
        ).unwrap();
        assert_eq!(plan.pending_trial_tabs().collect::<Vec<_>>(), [tab]);
        let id = plan.operation();
        state.close = Some(plan);
        id
    };
    let child = async move {
        let mut byte = [0; 1];
        assert_eq!(side.input.read(&mut byte).await.unwrap(), 0, "unexpected message after the completed turn");
        drop(side);
    };
    let (closed, ()) = tokio::join!(r.owner.unload_close_targets(operation), child);
    closed.unwrap();
    assert_eq!(r.processes.calls(), [format!("ask {PID}")]);
    assert!(r.processes.living.lock().unwrap().is_empty());
    let state = r.owner.lock();
    assert_eq!(state.close.as_ref().unwrap().pending_trial_tabs().count(), 0);
    assert!(!state.direct.live.contains_key(&tab));
    assert!(state.store.as_ref().unwrap().view().unwrap().children.is_empty());
}

#[tokio::test]
async fn trial_save_claude_accepts_once_when_clearing_the_draft_fails() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, mut side) = open(&r).await;
        r.owner.lock().store.as_mut().unwrap().fail_next_draft_clear = true;
        turn(&r, &reference, &target, &mut side).await;
        super::tests::assert_accepted_draft_cleared(&r.owner, r.placement, reference.tab_id);
        close_window(&r, reference.tab_id, side).await;
    }).await.expect("the accepted message must not be sent a second time");
}

#[tokio::test]
async fn one_owned_turn_reaches_the_screen_and_the_close_plan_stops_the_only_child() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, mut side) = open(&r).await;
        turn(&r, &reference, &target, &mut side).await;
        close_window(&r, reference.tab_id, side).await;
    }).await.expect("opening, sending and closing must all finish");
}

// Dropping the reply channel must leave the child with one complete line.
// A small duplex forces the owner's write to span several polls.
#[tokio::test]
async fn a_closed_window_wait_does_not_truncate_the_pending_user_line() {
    use tokio::io::AsyncBufReadExt;
    tokio::time::timeout(Duration::from_secs(15), async {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, mut side) = open(&r).await;
        let msg = "z".repeat(200 * 1024);
        let mut bytes = vec![0; 32];
        tokio::select! {
            receipt = send(&r, "main", reference.clone(), &msg) => panic!("writer finished early: {receipt:?}"),
            prefix = side.input.read_exact(&mut bytes) => { prefix.unwrap(); }
        }
        side.input.read_until(b'\n', &mut bytes).await.unwrap();
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(frame["type"], "user");
        assert_eq!(frame["session_id"], target.session.to_string());
        assert!(frame["message"]["content"] == msg);
        fixture::emit(&mut side.output, verified_init(&target)).await;
        fixture::emit(
            &mut side.output,
            json!({"type":"result","subtype":"success","result":REPLY,
            "session_id":target.session,"user_message_uuids":[frame["uuid"]]}),
        )
        .await;
        loop {
            let notices = screen_sink::of(reference.subscription_id);
            if notices.iter().any(|n| n["kind"] == "turnCompleted") {
                assert_eq!(notices.iter().filter(|n| n["kind"] == "turnStarted").count(), 1);
                assert_eq!(
                    notices.iter().filter(|n| n["kind"] == "messageCompleted" && n["role"] == "user").count(),
                    1
                );
                break;
            }
            tokio::task::yield_now().await;
        }
        close_window(&r, reference.tab_id, side).await;
    })
    .await
    .expect("the caller's cancellation must not cancel the writer");
}

// Exercise the screen-facing methods with the same control requests as the wire tests.
mod controls {
    use super::*;

    struct Chat {
        room: Room,
        reference: ConversationRef,
        target: child::Target,
        side: Side,
        turn: String,
        first: Uuid,
    }

    async fn active() -> Chat {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, side) = open(&r).await;
        let mut chat = Chat { room: r, reference, target, side, turn: String::new(), first: Uuid::nil() };
        chat.begin(ASK).await;
        chat
    }

    impl Chat {
        fn binding(&self) -> Binding { Binding::new("main", self.room.placement) }

        fn stale(&self) -> ConversationRef {
            ConversationRef { subscription_id: Uuid::new_v4(), ..self.reference.clone() }
        }

        fn status(&self) -> Value {
            self.room.owner.conversation_status("main", self.room.placement, self.reference.tab_id, None).unwrap()
        }

        async fn event(&self, kind: &str, matches: impl Fn(&Value) -> bool) -> Value {
            loop {
                if let Some(event) = screen_sink::of(self.reference.subscription_id)
                    .into_iter().find(|e| e["kind"] == kind && matches(e))
                {
                    return event;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }

        async fn emit(&mut self, frame: Value) { fixture::emit(&mut self.side.output, frame).await; }
        async fn read(&mut self) -> Value { wire::read_frame(&mut self.side.input).await.unwrap() }

        async fn user_id(&mut self, text: &str) -> Uuid {
            let user = self.read().await;
            assert_eq!(user["type"], "user");
            assert_eq!(user["session_id"], json!(self.target.session));
            assert_eq!(user["message"]["content"], text);
            serde_json::from_value(user["uuid"].clone()).unwrap()
        }

        async fn init(&mut self) {
            let mut init = verified_init(&self.target);
            init["capabilities"] = json!(["interrupt_cancel_queued_v1"]);
            self.emit(init).await;
        }

        async fn begin(&mut self, text: &str) {
            let receipt = send(&self.room, "main", self.reference.clone(), text).await.unwrap();
            self.turn = receipt["turnId"].as_str().unwrap().to_owned();
            self.first = self.user_id(text).await;
            self.init().await;
        }

        async fn complete(&mut self) {
            self.emit(json!({"type":"result","subtype":"success","session_id":self.target.session,"user_message_uuids":[self.first]})).await;
            let end = self.event("turnCompleted", |e| e["turnId"] == self.turn).await;
            assert_eq!(end["status"], "completed");
        }

        async fn close(self) { close_window(&self.room, self.reference.tab_id, self.side).await; }

        async fn offer(&mut self, index: usize) -> (Value, Uuid) {
            let req: Value = serde_json::from_str(include_str!("../claude_cases/ask.jsonl").lines().nth(index).unwrap()).unwrap();
            let tool = &req["request"];
            self.emit(json!({"type":"assistant","session_id":self.target.session,
                "message":{"role":"assistant","id":format!("msg_{index}"),"content":[
                    {"type":"tool_use","id":tool["tool_use_id"],"name":tool["tool_name"],"input":tool["input"]}
                ]}})).await;
            self.emit(req.clone()).await;
            let kind = if index == 1 { "question" } else { "approval" };
            let prompt = ["fileApproval", "question", "commandApproval"][index];
            let shown = self.event(kind, |e| e["turnId"] == self.turn && e["request"]["type"] == prompt).await;
            let card = &shown["request"];
            assert_eq!(self.status()["pending"], json!([card]));
            let input = &tool["input"];
            match index {
                0 => {
                    assert_eq!(card["canAccept"], true);
                    assert_eq!(card["changes"][0]["path"], input["file_path"]);
                    assert!(card["changes"][0]["diff"].as_str().unwrap().contains(input["content"].as_str().unwrap()));
                }
                1 => assert_eq!(card["questions"][0]["options"][0]["label"], "Green"),
                _ => {
                    assert_eq!(card["canAccept"], true);
                    assert!(card["command"].as_str().unwrap().contains(input["plan"].as_str().unwrap()));
                }
            }
            (req, serde_json::from_value(card["requestId"].clone()).unwrap())
        }

        async fn answer(&self, conversation: ConversationRef, request_id: Uuid, answer: Answer) -> Result<Value, String> {
            self.room.owner.answer_claude(self.binding(), Respond {
                actor: request().actor, conversation, request_id, answer,
            }).await
        }

        async fn approve(&mut self, index: usize) {
            let (req, id) = self.offer(index).await;
            assert!(self.answer(self.stale(), id, Answer::Decline).await.is_err());
            assert_eq!(self.status()["pending"][0]["requestId"], json!(id));
            let mut updated = req["request"]["input"].clone();
            let answer = if index == 1 {
                updated["answers"] = json!({"Pick one colour.":"Green"});
                Answer::Respond { answers: [("q1".into(), vec!["Green".into()])].into() }
            } else { Answer::Accept };
            self.answer(self.reference.clone(), id, answer.clone()).await.unwrap();
            let response = self.read().await;
            assert_eq!(response["type"], "control_response");
            assert_eq!(response["response"]["request_id"], req["request_id"]);
            assert_eq!(response["response"]["response"], json!({"behavior":"allow","updatedInput":updated}));
            let resolved = self.event("requestResolved", |e| e["requestId"] == json!(id)).await;
            assert_eq!(resolved["source"], "localUi");
            assert_eq!(self.status()["pending"], json!([]));
            assert!(self.answer(self.reference.clone(), id, answer).await.is_err());
            let tool = &req["request"]["tool_use_id"];
            self.emit(json!({"type":"user","session_id":self.target.session,
                "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":tool,"content":"done"}]},
                "tool_result_meta":[{"id":tool,"permission_decision":{"source":"user_temporary","decision":"accept"}}]
            })).await;
        }

        async fn mode(&mut self, mode: &str) {
            let before = screen_sink::of(self.reference.subscription_id);
            self.emit(json!({"type":"system","subtype":"status","permissionMode":mode,"session_id":self.target.session})).await;
            self.event("configurationChanged", |e| !before.contains(e) && e["configuration"]["effective"]["mode"] == mode).await;
            assert_eq!(self.status()["configuration"]["effective"]["mode"], mode);
        }

        async fn add(&self, conversation: ConversationRef, text: &str) -> Result<Value, String> {
            self.room.owner.steer_claude(self.binding(), Steer {
                actor: request().actor, conversation, turn: self.turn.clone(), text: text.to_owned(),
            }).await
        }

        async fn interrupt(&self, conversation: ConversationRef) -> Result<Value, String> {
            self.room.owner.interrupt_claude(self.binding(), Interrupt {
                actor: request().actor, conversation, turn: self.turn.clone(),
            }).await
        }

        async fn stop(&mut self, cancelled: &[Uuid], consumed: &[Uuid]) {
            assert!(self.interrupt(self.stale()).await.is_err());
            self.interrupt(self.reference.clone()).await.unwrap();
            let interrupt = self.read().await;
            assert_eq!(interrupt["request"], json!({"subtype":"interrupt","cancel_queued":true}));
            self.emit(json!({"type":"control_response","response":{"request_id":interrupt["request_id"],
                "subtype":"success","response":{"cancelled":cancelled}}})).await;
            self.emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,
                "session_id":self.target.session,"user_message_uuids":consumed})).await;
            let end = self.event("turnCompleted", |e| e["turnId"] == self.turn).await;
            assert_eq!(end["status"], "interrupted");
        }
    }

    #[tokio::test]
    async fn the_first_reply_names_the_model_once_and_a_reader_sees_it() {
        let mut chat = active().await;
        chat.event("configurationChanged", |e| e["configuration"]["effective"]["model"] == "sonnet").await;
        assert_eq!(chat.status()["configuration"]["effective"]["model"], "sonnet");
        chat.complete().await;
        chat.begin("again").await;
        chat.complete().await;
        let named = screen_sink::of(chat.reference.subscription_id)
            .into_iter().filter(|e| e["kind"] == "configurationChanged").count();
        assert_eq!(named, 1);
        chat.close().await;
    }

    // Captured 2.1.355 permission requests, replayed through the screen-facing owner and its fake child.
    // "source" records the capture modes. Each occurrence is a separate exchange on the default trial port.
    mod cards64 {
        use super::*;
        use std::collections::BTreeSet;

        const SHELL: &[&str] = &["shell", "ps"];
        const FILES: &[&str] = &["files", "web"];
        const OTHER: &[&str] = &["mcp", "subwrite", "subbash", "skill", "plan", "active", "hook"];

        fn captures() -> Vec<Value> {
            let rows: Vec<Value> = include_str!("../claude_cases/requests.jsonl")
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            let mut distinct = BTreeSet::new();
            let mut counts = [0_usize; 2];
            let mut subagents = 0;
            for row in &rows {
                let label = row["label"].as_str().unwrap();
                let expected = if label.ends_with("_natural") { json!(["default"]) } else { json!(["default", "auto"]) };
                assert_eq!(row["source"], expected, "{label}");
                let (call, request) = (&row["call"], &row["request"]);
                assert_eq!(call["tool"], request["tool_use_id"], "{label}");
                assert_eq!(call["name"], request["tool_name"], "{label}");
                assert_eq!(call["input"], request["input"], "{label}");
                assert_eq!(call["sub"], request.get("agent_id").is_some(), "{label}");
                for mode in row["source"].as_array().unwrap() {
                    let mode = mode.as_str().unwrap();
                    assert!(distinct.insert(format!("{mode}/{label}")));
                    counts[(mode == "auto") as usize] += 1;
                    subagents += (call["sub"] == true) as usize;
                }
            }
            assert_eq!((rows.len(), counts, subagents), (37, [37, 27], 4));
            rows
        }

        fn check_card(card: &Value, call: &Value, label: &str) {
            assert_eq!(card["canAccept"], true, "{label}");
            assert_eq!(card["needsConfirmation"], false, "{label}");
            let input = &call["input"];
            let name = call["name"].as_str().unwrap();
            if call["sub"] == true {
                assert!(card["reason"].as_str().unwrap().contains("サブエージェントからの依頼"), "{label}");
            }
            if matches!(name, "Write" | "Edit" | "NotebookEdit") {
                assert_eq!(card["type"], "fileApproval", "{label}");
                assert_eq!(card["changes"].as_array().unwrap().len(), 1);
                let change = &card["changes"][0];
                let path = if name == "NotebookEdit" { "notebook_path" } else { "file_path" };
                assert_eq!(change["path"], input[path], "{label}");
                let (_, body) = change["diff"].as_str().unwrap().split_once('\n').unwrap();
                match name {
                    "Write" => assert_eq!(input["content"], body, "{label}"),
                    "Edit" => assert_eq!(body, format!("- {}\n+ {}", input["old_string"], input["new_string"]), "{label}"),
                    _ => assert_eq!(&serde_json::from_str::<Value>(body).unwrap(), input, "{label}"),
                }
            } else {
                assert_eq!(card["type"], "commandApproval", "{label}");
                let (heading, body) = card["command"].as_str().unwrap().split_once('\n').unwrap();
                assert_eq!(heading, name, "{label}");
                if matches!(name, "Bash" | "PowerShell") {
                    assert_eq!(input["command"], body, "{label}");
                } else {
                    assert_eq!(&serde_json::from_str::<Value>(body).unwrap(), input, "{label}");
                }
            }
        }

        async fn reply_once(chat: &mut Chat, row: &Value, native: &str, parent: Option<&str>, seen: &mut BTreeSet<String>) {
            let call = &row["call"];
            assert_eq!(call["sub"], parent.is_some(), "{native}");
            chat.emit(json!({
                "type":"assistant", "session_id":chat.target.session, "parent_tool_use_id":parent,
                "message":{"id":format!("msg_{native}"), "role":"assistant", "content":[
                    {"type":"tool_use", "id":call["tool"], "name":call["name"], "input":call["input"]}
                ]}
            }))
            .await;
            chat.emit(json!({"type":"control_request", "request_id":native, "request":row["request"]})).await;
            let event = chat
                .event("approval", |e| {
                    e["turnId"] == chat.turn && e["request"]["requestId"].as_str().is_some_and(|id| !seen.contains(id))
                })
                .await;
            let card = &event["request"];
            check_card(card, call, native);
            assert_eq!(chat.status()["pending"], json!([card]), "{native}");
            let id = card["requestId"].as_str().unwrap();
            assert!(seen.insert(id.to_owned()), "{native}");
            let id = Uuid::parse_str(id).unwrap();
            chat.answer(chat.reference.clone(), id, Answer::Accept).await.unwrap();
            // Whole-envelope equality catches persistent rules, extra grants, wrong ids and changed arguments.
            assert_eq!(
                chat.read().await,
                json!({
                    "type":"control_response", "response":{"subtype":"success", "request_id":native,
                    "response":{"behavior":"allow", "updatedInput":call["input"]}}
                }),
                "{native}"
            );
            let resolved = chat.event("requestResolved", |e| e["requestId"] == json!(id)).await;
            assert_eq!(resolved["source"], "localUi", "{native}");
            assert_eq!(resolved["turnId"], chat.turn, "{native}");
            assert_eq!(chat.status()["pending"], json!([]), "{native}");
            assert!(chat.answer(chat.reference.clone(), id, Answer::Accept).await.is_err(), "{native}");
        }

        async fn result(chat: &mut Chat, tool: &str, parent: Option<&str>) {
            chat.emit(json!({
                "type":"user", "session_id":chat.target.session, "parent_tool_use_id":parent,
                "message":{"role":"user","content":[{"type":"tool_result","tool_use_id":tool,"content":"fixture done"}]},
                "tool_result_meta":[{"id":tool,"permission_decision":{"source":"user_temporary","decision":"accept"}}]
            }))
            .await;
        }

        // Each capture group starts a new turn because local tool ids repeat across recordings.
        // Keep one card pending at a time and at most seven calls in any turn.
        async fn replay(source: &str, groups: &[&str], natural: bool, expected: usize) {
            tokio::time::timeout(Duration::from_secs(20), async {
                let rows = captures();
                let mut chat = active().await;
                let mut seen = BTreeSet::new();
                for (index, &group) in groups.iter().enumerate() {
                    if index != 0 {
                        chat.begin(ASK).await;
                    }
                    let mut parent = None;
                    let mut tools = BTreeSet::new();
                    for row in rows.iter().filter(|row| {
                        row["group"] == group
                            && row["label"].as_str().unwrap().ends_with("_natural") == natural
                            && row["source"].as_array().unwrap().iter().any(|mode| mode.as_str() == Some(source))
                    }) {
                        let label = row["label"].as_str().unwrap();
                        let tool = row["call"]["tool"].as_str().unwrap();
                        assert!(tools.insert(tool), "{source}/{label}");
                        let native = format!("recorded_{source}_{label}");
                        reply_once(&mut chat, row, &native, parent, &mut seen).await;
                        if row["call"]["name"] == "Agent" {
                            // Its child shares the parent's turn. The parent stays open until the child finishes.
                            assert!(parent.replace(tool).is_none());
                        } else {
                            result(&mut chat, tool, parent).await;
                            if let Some(outer) = parent.take() {
                                result(&mut chat, outer, None).await;
                            }
                        }
                    }
                    assert!((1..=7).contains(&tools.len()) && parent.is_none(), "{source}/{group}");
                    chat.emit(json!({"type":"result", "subtype":"success", "session_id":chat.target.session,
                            "user_message_uuids":[chat.first]}))
                        .await;
                    let end = chat.event("turnCompleted", |e| e["turnId"] == chat.turn).await;
                    assert_eq!(end["status"], "completed", "{source}/{group}");
                }
                assert_eq!(seen.len(), expected);
                let events = screen_sink::of(chat.reference.subscription_id);
                for kind in ["approval", "requestResolved"] {
                    assert_eq!(events.iter().filter(|e| e["kind"] == kind).count(), expected, "{source}/{kind}");
                }
                // The next read (including EOF on close) also detects a second response left in the pipe.
                chat.close().await;
            })
            .await
            .unwrap_or_else(|_| panic!("recorded approvals timed out for {source}/{groups:?}"));
        }

        #[tokio::test]
        async fn default_shell() {
            replay("default", SHELL, false, 9).await;
        }

        #[tokio::test]
        async fn auto_shell() {
            replay("auto", SHELL, false, 9).await;
        }

        #[tokio::test]
        async fn default_files_and_web() {
            replay("default", FILES, false, 9).await;
        }

        #[tokio::test]
        async fn auto_files_and_web() {
            replay("auto", FILES, false, 9).await;
        }

        #[tokio::test]
        async fn default_agents_mcp_and_other_tools() {
            replay("default", OTHER, false, 9).await;
        }

        #[tokio::test]
        async fn auto_agents_mcp_and_other_tools() {
            replay("auto", OTHER, false, 9).await;
        }

        #[tokio::test]
        async fn default_without_extra_rules() {
            replay("default", &["files", "shell"], true, 10).await;
        }
    }

    #[tokio::test]
    async fn a_late_result_recovers_the_same_subscription_but_a_closed_pipe_stays_stopped() {
        tokio::time::timeout(Duration::from_secs(15), async {
            for connected in [true, false] {
                let mut chat = active().await;
                chat.room.owner.lock().cancel_wait = Duration::from_millis(50);
                chat.interrupt(chat.reference.clone()).await.unwrap();
                assert_eq!(chat.read().await["request"]["subtype"], "interrupt");
                while chat.status()["reason"] != "trial_cancel_unconfirmed" {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
                let old = chat.reference.clone();
                if connected {
                    chat.emit(json!({"type":"result","session_id":chat.target.session,
                        "subtype":"error_during_execution","is_error":true,"user_message_uuids":[chat.first]})).await;
                    while chat.status()["activity"] != "ready" { tokio::task::yield_now().await; }
                    assert_eq!(chat.status()["conversation"], json!(old));
                    send(&chat.room, "main", old, "after delay").await.unwrap();
                    chat.user_id("after delay").await;
                }
                let r = &chat.room;
                let tab = chat.reference.tab_id;
                drop(chat.side);
                loop {
                    let status = r.owner.conversation_status("main", r.placement, tab, None).unwrap();
                    if status["activity"] == "stopped" {
                        assert!(status["conversation"].is_null());
                        assert_ne!(status["reason"], "trial_cancel_unconfirmed");
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            }
        }).await.expect("a timed out interrupt can end late or lose its connection");
    }

    #[tokio::test]
    async fn the_receiving_window_can_identify_a_timed_out_interrupt_without_getting_send_rights() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut chat = active().await;
            chat.room.owner.lock().cancel_wait = Duration::from_millis(50);
            chat.interrupt(chat.reference.clone()).await.unwrap();
            assert_eq!(chat.read().await["request"]["subtype"], "interrupt");
            while chat.status()["reason"] != "trial_cancel_unconfirmed" {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let r = &chat.room;
            let second = super::recovery::move_opening(r);
            let tab = chat.reference.tab_id;
            assert!(r.owner.conversation_status("main", r.placement, tab, None).is_err());
            let status = r.owner.conversation_status("second", second, tab, None).unwrap();
            assert_eq!(status["reason"], "trial_cancel_unconfirmed");
            assert!(status["conversation"].is_null());
            let owner: ConversationRef = serde_json::from_value(status["cancelOwner"].clone()).unwrap();
            assert_eq!(owner.generation, chat.reference.generation);
            assert_eq!(owner.thread_id, chat.reference.thread_id);
            assert_ne!(owner.subscription_id, chat.reference.subscription_id);
            assert!(r.owner.send_claude(Binding::new("second", second), owner, "too early".into(),
                Preferences::default(), Uuid::new_v4()).await.is_err());
            drop(chat.side);
        }).await.expect("interrupt ownership follows the authorized tab");
    }

    #[tokio::test]
    async fn retry_requires_the_current_window_and_a_confirmed_stop_of_the_original_writer() {
        tokio::time::timeout(Duration::from_secs(12), async {
            let mut chat = active().await;
            chat.room.owner.lock().cancel_wait = Duration::from_millis(75);
            chat.offer(1).await;
            chat.interrupt(chat.reference.clone()).await.unwrap();
            let interrupt = chat.read().await;
            assert_eq!(interrupt["request"]["cancel_queued"], true);
            chat.emit(json!({"type":"control_response","response":{"request_id":interrupt["request_id"],
                "subtype":"success","response":{"cancelled":[]}}})).await;
            // Acknowledged, but no result follows: an explicit retry is now necessary.
            let old = chat.reference.clone();
            loop {
                let state = chat.status();
                if state["activity"] == "unknown" {
                    assert_eq!(state["reason"], "trial_cancel_unconfirmed");
                    assert_eq!(state["cancelOwner"], json!(old));
                    assert_eq!(state["recoveryGeneration"], json!(old.generation));
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            let r = &chat.room;
            r.owner.save_draft("main", r.placement, old.tab_id, "held".into()).unwrap();
            assert!(send(r, "main", old.clone(), "not yet").await.is_err());
            let resume = || {
                let mut req = request();
                req.existing_tab = Some(old.tab_id);
                req
            };
            assert!(r.owner.open_claude("other",r.placement,resume(), |_| panic!("foreign retry")).await.is_err());
            assert!(r.processes.calls().is_empty());
            let (reader, output) = tokio::io::duplex(65536);
            let (writer, input) = tokio::io::duplex(65536);
            let mut side = Side { input: BufReader::new(input), output: BufReader::new(output) };
            let processes = r.processes.clone();
            let pid = PID + 12;
            let session = chat.target.session;
            let retry = r.owner.open_claude("main", r.placement, resume(), move |target| {
                assert!(target.resume && target.session == session);
                assert_eq!(processes.calls(), [format!("ask {PID}")]);
                assert!(processes.living.lock().unwrap().is_empty());
                Ok(Launch {
                    available_mib: Some(4096),
                    start: Box::new(move || {
                        processes.living.lock().unwrap().insert(pid, (BIRTH+1, Ends::WhenAsked));
                        Ok(Started { child: None, pid, birth:BIRTH+1, reader:Box::new(reader), writer:Box::new(writer) })
                    }), enclose: Box::new(|_| Ok(Box::new(()))),
                })
            });
            let mut old_side = chat.side;
            let peer = async {
                assert_eq!(old_side.input.read(&mut [0;1]).await.unwrap(), 0);
                drop(old_side);
                let frame = wire::read_frame(&mut side.input).await.unwrap();
                assert_eq!(frame["request"]["subtype"], "initialize");
                fixture::emit(&mut side.output, json!({"type":"control_response","response":{
                    "request_id":frame["request_id"],"subtype":"success",
                    "response":{"current_permission_mode":"default","claude_code_version":wire::VERIFIED_VERSION,"models":[]}}})).await;
            };
            let (resumed,()) = tokio::join!(retry,peer);
            let status = resumed.unwrap();
            assert_eq!(status["activity"], "ready");
            assert_eq!(status["draft"], "held");
            assert_eq!(status["conversation"]["threadId"], old.thread_id);
            assert_ne!(status["conversation"]["generation"], json!(old.generation));
            assert!(send(r,"main",old.clone(),"stale").await.is_err());
            // No retry of the interrupted input or the draft, even after resume.
            drop(side.output);
            assert_eq!(side.input.read(&mut [0;1]).await.unwrap(),0);
            while r.processes.living.lock().unwrap().contains_key(&pid) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }).await.expect("retry must not start a second thirty-second interruption deadline");
    }

    #[tokio::test]
    async fn quitting_interrupts_the_reply_and_cancels_its_queued_addition_before_releasing_the_writer() {
        tokio::time::timeout(Duration::from_secs(20), async {
            let mut chat = active().await;
            chat.mode("plan").await;
            chat.add(chat.reference.clone(), "queued during plan").await.unwrap();
            let extra = chat.user_id("queued during plan").await;
            let tab = chat.reference.tab_id;
            let owner = chat.room.owner.clone();
            owner.save_draft("main", chat.room.placement, tab, "kept draft".into()).unwrap();
            let quit = tokio::task::spawn_blocking(move || {
                let _lease = crate::agent_wire::Lifecycle::acquire_for_quit(&owner).unwrap();
                let state = owner.lock();
                let store = state.store.as_ref().unwrap();
                assert!(!state.direct.live.contains_key(&tab));
                assert!(store.view().unwrap().children.is_empty());
                let row = &store.view().unwrap().conversations[&tab];
                assert_eq!(row.draft, "kept draft");
                let resume = crate::agent_wire::claude_resume::checked(store.view().unwrap(), tab, &row.cwd).unwrap();
                assert_eq!(resume.target().mode, child::Mode::Plan);
                resume.read_saved(&store.transcript_dir()).unwrap()
            });
            let peer = async {
                let frame = chat.read().await;
                assert_eq!(frame["request"], json!({"subtype":"interrupt","cancel_queued":true}));
                chat.emit(json!({"type":"control_response","response":{"subtype":"success",
                    "request_id":frame["request_id"],"response":{"cancelled":[extra]}}})).await;
                chat.emit(json!({"type":"result","subtype":"error_during_execution","is_error":true,
                    "session_id":chat.target.session,"user_message_uuids":[chat.first]})).await;
                assert_eq!(chat.side.input.read(&mut [0; 1]).await.unwrap(), 0);
                // Signal EOF without moving the whole Chat into this future.
                // Its temporary ledger must outlive the final stop and save.
                tokio::io::AsyncWriteExt::shutdown(chat.side.output.get_mut()).await.unwrap();
            };
            let (rows, ()) = tokio::join!(quit,peer);
            assert!(chat.room.runtime.path().is_dir());
            let rows = rows.unwrap();
            assert_eq!(rows.iter().filter(|row| matches!(row, Entry::User { cancelled: true, text, .. }
                if text=="queued during plan")).count(), 1);
            assert!(matches!(rows.last(), Some(Entry::TurnEnd { status }) if status == "interrupted"));
        }).await.expect("quit must not detach an active Claude writer");
    }

    #[tokio::test]
    async fn the_current_screen_can_answer_the_write_question_and_plan_once_each() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut chat = active().await;
            chat.approve(0).await;
            chat.approve(1).await;
            chat.mode("plan").await;
            chat.approve(2).await;
            chat.mode("default").await;
            chat.complete().await;
            chat.close().await;
        }).await.expect("the cards must be delivered, answered and retired");
    }

    #[tokio::test]
    async fn only_the_queued_copy_is_cancelled_and_the_next_message_can_start_immediately() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut chat = active().await;
            // Wait for a visible frame after the init before sending the additions.
            chat.emit(json!({"type":"assistant","session_id":chat.target.session,"message":{
                "role":"assistant","id":"msg_begin","content":[{"type":"text","text":"working"}]
            }})).await;
            chat.event("messageCompleted", |e| e["text"] == "working").await;
            assert!(chat.add(chat.stale(), "old screen").await.is_err());
            let mut ids = Vec::new();
            for _ in 0..2 {
                chat.add(chat.reference.clone(), "same text").await.unwrap();
                ids.push(chat.user_id("same text").await);
            }
            assert_ne!(ids[0], ids[1]);
            chat.stop(&[ids[1]], &[chat.first, ids[0]]).await;
            let mark = chat.event("messageCancelled", |_| true).await;
            assert_eq!(mark.get("turnId"), Some(&Value::Null));
            assert_eq!(mark["itemId"], format!("claude-add-{}", ids[1]));
            assert_eq!(chat.status()["draft"], "");
            tokio::time::timeout(Duration::from_secs(3), chat.begin("next")).await.expect("no five-second wait");
            chat.complete().await;
            let events = screen_sink::of(chat.reference.subscription_id);
            let shown: Vec<_> = events.iter().filter(|e| e["kind"] == "messageCompleted" && e["text"] == "same text")
                .map(|e| e["itemId"].as_str().unwrap().to_owned()).collect();
            assert_eq!(shown, ids.iter().map(|id| format!("claude-add-{id}")).collect::<Vec<_>>());
            assert_eq!(events.iter().filter(|e| e["kind"] == "messageCancelled").count(), 1);
            chat.close().await;
        }).await.expect("stop must identify the queued message without replaying it");
    }

    #[tokio::test]
    async fn a_background_turn_has_a_new_id_and_interrupt_retires_its_question() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut chat = active().await;
            chat.complete().await;
            chat.emit(json!({"type":"system","subtype":"task_notification","status":"completed"})).await;
            chat.init().await;
            let started = chat.event("turnStarted", |e| e["turnId"] != chat.turn).await;
            chat.turn = started["turnId"].as_str().unwrap().to_owned();
            assert_eq!(chat.status()["activeTurnId"], chat.turn);
            let (_, id) = chat.offer(1).await;
            chat.stop(&[], &[]).await;
            let expired = chat.event("requestResolved", |e| e["requestId"] == json!(id)).await;
            assert!(expired["source"].is_null());
            assert!(chat.answer(chat.reference.clone(), id, Answer::Decline).await.is_err());
            assert_eq!(chat.status()["pending"], json!([]));
            chat.close().await;
        }).await.expect("the background turn must be interruptible");
    }
}

// The IPC future may be dropped when a window stops waiting. Once the worker
// starts a line it alone owns the write, including the card transition.
#[tokio::test]
async fn abandoning_the_call_during_a_split_answer_keeps_one_intact_decision() {
    use tokio::io::AsyncBufReadExt;
    tokio::time::timeout(Duration::from_secs(18), async {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, mut side) = open(&r).await;
        let (out, first) = tokio::join!(send(&r, "main", reference.clone(), ASK), wire::read_frame(&mut side.input));
        let turn = out.unwrap()["turnId"].as_str().unwrap().to_owned();
        let first = first.unwrap();
        fixture::emit(&mut side.output, verified_init(&target)).await;
        let payload = json!({"file_path":"sample.txt","content":"x".repeat(96 * 1024)});
        fixture::emit(&mut side.output, json!({"type":"assistant","session_id":target.session,
            "message":{"id":"msg1","role":"assistant","content":[{"type":"tool_use","id":"file1","name":"Write","input":payload}]}})).await;
        fixture::emit(&mut side.output, json!({"type":"control_request","request_id":"write-1","request":{
            "subtype":"can_use_tool","tool_use_id":"file1","tool_name":"Write","input":payload}})).await;
        let card = loop {
            let status = r.owner.conversation_status("main", r.placement, reference.tab_id, None).unwrap();
            if let Some(id) = status["pending"][0]["requestId"].as_str() {
                break Uuid::parse_str(id).unwrap();
            }
            tokio::task::yield_now().await;
        };
        let approve = || r.owner.answer_claude(Binding::new("main", r.placement), Respond {
            actor: Actor { document: Document { proof: Uuid::new_v4() }, publication_id: None },
            conversation: reference.clone(), request_id: card, answer: Answer::Accept,
        });
        let mut bytes = vec![0; 32];
        tokio::select! {
            decision = approve() => panic!("answer finished before the pipe was drained: {decision:?}"),
            received = side.input.read_exact(&mut bytes) => { received.unwrap(); }
        }
        side.input.read_until(b'\n', &mut bytes).await.unwrap();
        let frame: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(frame["response"]["request_id"], "write-1");
        assert_eq!(frame["response"]["response"]["behavior"], "allow");
        assert!(frame["response"]["response"]["updatedInput"] == payload);
        assert!(approve().await.is_err());
        let resolved = screen_sink::of(reference.subscription_id).into_iter().filter(|event|
            event["kind"] == "requestResolved" && event["turnId"] == turn).count();
        assert_eq!(resolved, 1);
        fixture::emit(&mut side.output, json!({"type":"result","session_id":target.session,
            "subtype":"success","user_message_uuids":[first["uuid"]]})).await;
        while !screen_sink::of(reference.subscription_id).iter().any(|e| e["kind"]=="turnCompleted") {
            tokio::task::yield_now().await;
        }
        close_window(&r, reference.tab_id, side).await;
    }).await.expect("an abandoned waiter left the worker blocked");
}

#[tokio::test]
async fn the_other_terminal_must_match_both_the_claude_session_and_the_agent() {
    tokio::time::timeout(Duration::from_secs(12), async {
        let r = room(Some(r#"{"claude":true}"#));
        let (reference, target, mut side) = open(&r).await;
        for (kind, id, expected) in
            [("claude", Uuid::new_v4(), false), ("codex", target.session, false), ("claude", target.session, true)]
        {
            r.owner.lock().placements.accept(
                &WindowFragment {
                    window_label: "second".into(),
                    workspaces: vec![json!({"id":"other", "panes":[{"pane_id":"other-pane", "tabs":[{
                        "tab_id":"pty","session_id":"shell","agent_kind":kind,"agent_session_id":id
                    }]}]})],
                    ..Default::default()
                },
                "other",
                1,
            );
            let status = r.owner.conversation_status("main", r.placement, reference.tab_id, None).unwrap();
            assert_eq!(status["terminalOpen"] == true, expected);
        }
        // The caution is informational; a turn still reaches the same child.
        turn(&r, &reference, &target, &mut side).await;
        r.owner.lock().placements.destroyed("second");
        let status = r.owner.conversation_status("main", r.placement, reference.tab_id, None).unwrap();
        assert_ne!(status["terminalOpen"], true);
        close_window(&r, reference.tab_id, side).await;
    })
    .await
    .expect("an open terminal must not block the current writer");
}

// claude-codex runs Claude's port under its own switch, rows and claim.
#[tokio::test]
async fn a_claude_codex_conversation_opens_sends_and_closes_under_its_own_rows() {
    tokio::time::timeout(Duration::from_secs(15), async {
        let r = room(Some(r#"{"claude-codex":true}"#));
        let refused = r.owner.open_claude("main", r.placement, request(), |_| panic!("looked up a disabled agent")).await;
        assert_eq!(refused.unwrap_err(), "trial_agent_off_claude");
        nothing_started(&r);
        let (reference, target, mut side) = open_as(&r, AgentKind::ClaudeCodex, PID).await;
        let claim = r.runtime.path().join("pane-sessions").join(format!("wire-{}.txt", reference.tab_id));
        assert_eq!(std::fs::read_to_string(claim).unwrap(), format!("claude-codex:{}\n", target.session));
        // A terminal holds the same session only when it runs claude-codex too.
        for (kind, expected) in [("claude", false), ("claude-codex", true)] {
            r.owner.lock().placements.accept(
                &WindowFragment {
                    window_label: "second".into(),
                    workspaces: vec![json!({"id":"other", "panes":[{"pane_id":"other-pane", "tabs":[{
                        "tab_id":"pty","session_id":"shell","agent_kind":kind,"agent_session_id":target.session
                    }]}]})],
                    ..Default::default()
                },
                "other",
                1,
            );
            let status = r.owner.conversation_status("main", r.placement, reference.tab_id, None).unwrap();
            assert_eq!(status["terminalOpen"] == true, expected, "{kind}");
        }
        r.owner.lock().placements.destroyed("second");
        turn(&r, &reference, &target, &mut side).await;
        close_window(&r, reference.tab_id, side).await;
    }).await.expect("opening, sending and closing must all finish");
}

#[tokio::test]
async fn claude_s_account_switch_leaves_claude_codex_running_and_quit_stops_it() {
    use crate::agent_wire::{Lifecycle, SwitchOutcome};
    tokio::time::timeout(Duration::from_secs(25), async {
        let r = room(Some(r#"{"claude":true,"claude-codex":true}"#));
        let (codex, _, mut codex_side) = open_as(&r, AgentKind::ClaudeCodex, PID).await;
        let (_, _, mut claude_side) = open_as(&r, AgentKind::Claude, PID + 1).await;
        // The two share Claude's limit.
        assert_eq!(child::Opening::reserve(&r.owner, Uuid::new_v4(), None).err().unwrap(), "trial_conversation_limit_claude:2");
        let slot = child::slot_of(AgentKind::ClaudeCodex, codex.tab_id);
        let owner = r.owner.clone();
        let switching = tokio::task::spawn_blocking(move || {
            let mut lease = Lifecycle::acquire_for(&owner, Some(AgentKind::Claude)).unwrap();
            {
                let state = owner.lock();
                let children = &state.store.as_ref().unwrap().view().unwrap().children;
                assert_eq!(children.keys().copied().collect::<Vec<_>>(), [slot]);
            }
            lease.record_switch_intent().unwrap();
            lease.finish_switch_as(Ok(()), SwitchOutcome::Changed, |agent| assert_eq!(agent, "claude")).unwrap();
        });
        let claude_ends = async { assert_eq!(claude_side.input.read(&mut [0; 1]).await.unwrap(), 0); drop(claude_side); };
        let (switched, ()) = tokio::join!(switching, claude_ends);
        switched.unwrap();
        assert_eq!(r.processes.calls(), [format!("ask {}", PID + 1)]);
        let status = r.owner.conversation_status("main", r.placement, codex.tab_id, None).unwrap();
        assert_eq!(status["activity"], "ready");
        let owner = r.owner.clone();
        let quitting = tokio::task::spawn_blocking(move || {
            let _lease = Lifecycle::acquire_for_quit(&owner).unwrap();
            let state = owner.lock();
            assert!(state.store.as_ref().unwrap().view().unwrap().children.is_empty());
        });
        let codex_ends = async { assert_eq!(codex_side.input.read(&mut [0; 1]).await.unwrap(), 0); drop(codex_side); };
        let (quit, ()) = tokio::join!(quitting, codex_ends);
        quit.unwrap();
        assert!(r.processes.living.lock().unwrap().is_empty());
    }).await.expect("each stop must finish and leave the other agent alone");
}

// An error row tells the person which program to sign in to, and claude-codex is not Claude there.
#[tokio::test]
async fn an_error_row_names_the_program_the_conversation_runs() {
    tokio::time::timeout(Duration::from_secs(25), async {
        for (agent, switches, sign_in, failed) in [
            (AgentKind::Claude, r#"{"claude":true}"#,
                "端末で claude を開いてログインしてから、もう一度送ってください。", "Claude が応答を完了できませんでした。"),
            (AgentKind::ClaudeCodex, r#"{"claude-codex":true}"#,
                "端末で claude-codex を開いて返事が返ることを確かめてから、もう一度送ってください。",
                "claude-codex が応答を完了できませんでした。"),
        ] {
            let r = room(Some(switches));
            let (reference, target, mut side) = open_as(&r, agent, PID).await;
            for (turn, login) in [false, true].into_iter().enumerate() {
                let peer = async {
                    let frame = wire::read_frame(&mut side.input).await.unwrap();
                    fixture::emit(&mut side.output, verified_init(&target)).await;
                    if login {
                        fixture::emit(&mut side.output, json!({"type":"assistant","session_id":target.session,
                            "error":"authentication_failed","message":{"content":[]}})).await;
                    }
                    fixture::emit(&mut side.output, json!({"type":"result","session_id":target.session,
                        "subtype":"error_during_execution","is_error":true,"user_message_uuids":[frame["uuid"]]})).await;
                };
                let (receipt, ()) = tokio::join!(send(&r, "main", reference.clone(), ASK), peer);
                receipt.unwrap();
                let events = loop {
                    let events = screen_sink::of(reference.subscription_id);
                    if events.iter().filter(|event| event["kind"] == "turnCompleted").count() > turn { break events; }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                };
                let rows: Vec<_> = events.iter().filter(|event| event["kind"] == "agentError")
                    .map(|event| event["message"].as_str().unwrap()).collect();
                assert_eq!(rows[turn..], [if login { sign_in } else { failed }]);
            }
            close_window(&r, reference.tab_id, side).await;
        }
    }).await.expect("each failed turn must end with its row");
}

// Exercise recovery with the same temporary profile, ledger and fake process table as the open tests.
mod recovery {
    use super::*;
    use crate::agent_wire::{Inner, Lifecycle, SwitchOutcome};

    fn status(r: &Room, tab: Uuid) -> Value {
        r.owner.conversation_status("main", r.placement, tab, None).unwrap()
    }

    fn saved(r: &Room, tab: Uuid) -> Vec<Entry> {
        let writer = r.owner.lock().store.as_ref().unwrap().transcripts().clone();
        writer.flush();
        transcript::read_claude(writer.directory(), tab, 0).unwrap()
    }

    async fn eof(mut input: BufReader<DuplexStream>) {
        assert_eq!(input.read(&mut [0; 1]).await.unwrap(), 0, "an extra line went to the child");
    }

    async fn stopped(side: Side) {
        eof(side.input).await;
        drop(side.output);
    }

    // Each additional launch gets a distinct process identity. A rejected resume cannot silently retry as new.
    async fn start(
        r: &Room,
        old: Option<&ConversationRef>,
        pid: u32,
        refuse: bool,
    ) -> Result<(ConversationRef, child::Target, Side), String> {
        let (reader, output) = tokio::io::duplex(65536);
        let (writer, input) = tokio::io::duplex(65536);
        let mut side = Side { input: BufReader::new(input), output: BufReader::new(output) };
        let processes = r.processes.clone();
        let mut launch = Some(Launch {
            available_mib: Some(4096),
            start: Box::new(move || {
                let birth = u64::from(pid);
                assert!(processes.living.lock().unwrap().insert(pid, (birth, Ends::WhenAsked)).is_none());
                Ok(Started { child: None, pid, birth, reader: Box::new(reader), writer: Box::new(writer) })
            }),
            enclose: Box::new(|_| Ok(Box::new(()))),
        });
        let mut req = request();
        req.existing_tab = old.map(|reference| reference.tab_id);
        let (tx, rx) = tokio::sync::oneshot::channel();
        let mut tx = Some(tx);
        let opened = r.owner.open_claude_with("main", r.placement, req, move |target| {
            assert!(tx.take().expect("one launch").send(target.clone()).is_ok());
            Ok(launch.take().unwrap())
        });
        let handshake = async {
            let frame = wire::read_frame(&mut side.input).await.unwrap();
            assert_eq!(frame["request"]["subtype"], "initialize");
            let target = rx.await.unwrap();
            assert_eq!(target.resume, old.is_some());
            if let Some(prior) = old {
                assert_eq!(target.session.to_string(), prior.thread_id);
            }
            let response = if refuse {
                json!({"type":"result","subtype":"error_during_execution","is_error":true,
                    "session_id":target.session,"errors":["synthetic refusal detail"]})
            } else {
                json!({"type":"control_response","response":{"request_id":frame["request_id"],"subtype":"success",
                    "response":{"current_permission_mode":target.mode.name(),"claude_code_version":wire::VERIFIED_VERSION,
                        "models":[{"value":"sonnet","displayName":"Sonnet"}]}}})
            };
            fixture::emit(&mut side.output, response).await;
            target
        };
        let (result, target) = tokio::join!(opened, handshake);
        if refuse {
            let code = result.unwrap_err();
            stopped(side).await;
            return Err(code);
        }
        let opened = result?;
        let reference: ConversationRef = serde_json::from_value(opened["conversation"].clone()).unwrap();
        assert_eq!(reference.thread_id, target.session.to_string());
        if let Some(prior) = old {
            assert_eq!(reference.tab_id, prior.tab_id);
            assert_ne!(reference.generation, prior.generation);
            assert_ne!(reference.subscription_id, prior.subscription_id);
            assert!(send(r, "main", prior.clone(), "obsolete").await.is_err());
        }
        Ok((reference, target, side))
    }

    async fn next(r: &Room, old: &ConversationRef, pid: u32, text: &str) -> Side {
        let prior = saved(r, old.tab_id);
        let (reference, target, mut side) = start(r, Some(old), pid, false).await.unwrap();
        assert_eq!(status(r, old.tab_id)["transcript"], json!(prior));
        let receipt = send(r, "main", reference.clone(), text).await.unwrap();
        let frame = wire::read_frame(&mut side.input).await.unwrap();
        assert_eq!(frame["message"]["content"], text);
        assert_eq!(frame["session_id"], old.thread_id);
        let mut init = fixture::init(&target);
        init["claude_code_version"] = json!(wire::VERIFIED_VERSION);
        fixture::emit(&mut side.output, init).await;
        fixture::emit(
            &mut side.output,
            json!({"type":"result","session_id":target.session,
            "subtype":"success","result":"continued","user_message_uuids":[frame["uuid"]]}),
        )
        .await;
        while !screen_sink::of(reference.subscription_id)
            .iter()
            .any(|e| e["kind"] == "turnCompleted" && e["turnId"] == receipt["turnId"] && e["status"] == "completed")
        {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let after = saved(r, old.tab_id);
        assert!(after.starts_with(&prior) && after.len() > prior.len());
        side
    }

    // Confirm and finalize a tab close, including the durable closed-tabs history.
    async fn archive(r: &Room, tab: Uuid, side: Side) {
        let operation = {
            let mut state = r.owner.lock();
            let Inner { store, placements, direct, close: slot, .. } = &mut *state;
            let store = store.as_mut().unwrap();
            let allocation = store.view().unwrap().conversations[&tab].allocation;
            let mut plan = close::Close::prepare_with(
                |_| None,
                |id| direct.can_unload(id),
                |id| direct.uses_child_stop(id),
                placements,
                store,
                "main",
                r.placement,
                close::Scope::TrialTab { tab_id: tab, allocation },
                Vec::new(),
                false,
            )
            .unwrap();
            assert_eq!(plan.pending_trial_tabs().collect::<Vec<_>>(), [tab]);
            assert!(direct.can_close(tab));
            plan.confirm(|_| None, placements, store, Vec::new()).unwrap();
            let operation = plan.operation();
            *slot = Some(plan);
            operation
        };
        let (out, ()) = tokio::join!(r.owner.unload_close_targets(operation), stopped(side));
        out.unwrap();
        let mut state = r.owner.lock();
        let mut plan = state.close.take().unwrap();
        let Inner { store, placements, .. } = &mut *state;
        let store = store.as_mut().unwrap();
        plan.advance(|_| panic!("no terminal"), placements, store).unwrap();
        assert!(plan.may_finalize());
        plan.remove_record(store, false).unwrap();
        assert_eq!(store.view().unwrap().closed_head().unwrap().tab, tab);
        assert!(!store.view().unwrap().children.contains_key(&child::slot(tab)));
    }

    #[tokio::test]
    async fn an_account_switch_stops_both_children_before_changing_the_sender_and_resumes_each_session() {
        tokio::time::timeout(Duration::from_secs(25), async {
            let r = room(Some(r#"{"claude":true}"#));
            let (a, ta, mut first) = open(&r).await;
            let (b, tb, mut second) = start(&r, None, PID + 1, false).await.unwrap();
            assert_ne!(ta.session, tb.session);
            turn(&r, &a, &ta, &mut first).await;
            turn(&r, &b, &tb, &mut second).await;
            let account = || r.owner.lock().store.as_ref().unwrap().view().unwrap().accounts.claude.account;
            let before = account();
            let (owner, processes) = (r.owner.clone(), r.processes.clone());
            let switching = tokio::task::spawn_blocking(move || {
                let mut lease = Lifecycle::acquire_for(&owner, Some(AgentKind::Claude)).unwrap();
                assert!(processes.living.lock().unwrap().is_empty());
                assert!(owner.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
                assert!(owner.lock().direct.live.is_empty());
                lease.record_switch_intent().unwrap();
                lease.finish_switch_as(Ok(()), SwitchOutcome::Changed, |agent| assert_eq!(agent, "claude")).unwrap();
            });
            let (switched, (), ()) = tokio::join!(switching, stopped(first), stopped(second));
            switched.unwrap();
            assert_ne!(account(), before);
            for (old, pid) in [(&a, PID + 2), (&b, PID + 3)] {
                assert_eq!(status(&r, old.tab_id)["activity"], "stopped");
                let side = next(&r, old, pid, "after switch").await;
                archive(&r, old.tab_id, side).await;
            }
        })
        .await
        .expect("both children must stop and the two sessions must remain distinct");
    }

    #[tokio::test]
    async fn a_lost_pipe_retires_only_its_own_conversation_without_replaying_the_prompt() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let (lost, _, mut first) = open(&r).await;
            let (other, target, mut second) = start(&r, None, PID + 1, false).await.unwrap();
            send(&r, "main", lost.clone(), "send once").await.unwrap();
            assert_eq!(wire::read_frame(&mut first.input).await.unwrap()["message"]["content"], "send once");
            drop(first.output);
            eof(first.input).await;
            while status(&r, lost.tab_id)["activity"] != "stopped" {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(status(&r, other.tab_id)["conversation"], json!(other));
            assert!(send(&r, "main", lost.clone(), "old subscription").await.is_err());
            turn(&r, &other, &target, &mut second).await;
            assert_eq!(r.processes.calls(), [format!("ask {PID}")]);
            archive(&r, other.tab_id, second).await;
            assert!(r.owner.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
        })
        .await
        .expect("the surviving conversation must finish normally");
    }

    async fn restored(r: &Room) -> (ConversationRef, Vec<Entry>) {
        let (old, target, mut side) = open(r).await;
        let tab = old.tab_id;
        turn(r, &old, &target, &mut side).await;
        let history = saved(r, tab);
        r.owner.save_draft("main", r.placement, tab, "unsent".into()).unwrap();
        archive(r, tab, side).await;
        r.owner
            .lock()
            .store
            .as_mut()
            .unwrap()
            .edit(|data| {
                let order = data.closed_head().unwrap().order;
                data.restore_closed("main", tab, order, request().place)
            })
            .unwrap();
        (old, history)
    }

    #[tokio::test]
    async fn a_broken_claude_copy_is_reported_without_losing_the_draft_or_launching() {
        for agent in [AgentKind::Claude, AgentKind::ClaudeCodex] {
            let r = room(Some(r#"{"claude":true,"claude-codex":true}"#));
            let (old, _, side) = open_as(&r, agent, PID).await;
            let tab = old.tab_id;
            r.owner.save_draft("main", r.placement, tab, "unsent".into()).unwrap();
            archive(&r, tab, side).await;
            let folder = {
                let mut state = r.owner.lock();
                let store = state.store.as_mut().unwrap();
                store.edit(|data| {
                    let order = data.closed_head().unwrap().order;
                    data.restore_closed("main", tab, order, request().place)
                }).unwrap();
                store.transcript_dir()
            };
            transcript::mark_sent(&folder, tab).unwrap();
            let path = folder.join(transcript::file_name(tab, 0));
            std::fs::write(&path, b"broken\n").unwrap();
            let before = status(&r, tab);
            assert_eq!(before["activity"], "stopped");
            assert_eq!(before["reason"], "trial_claude_transcript_unreadable");
            assert_eq!(before["draft"], "unsent");
            let mut req = request_for(agent);
            req.existing_tab = Some(tab);
            let result = r.owner.open_claude("main", r.placement, req, |_| panic!("started with a broken copy")).await;
            assert_eq!(result.unwrap_err(), "trial_claude_transcript_unreadable");
            assert_eq!(status(&r, tab), before);
            assert_eq!(std::fs::read(&path).unwrap(), b"broken\n");
        }
    }

    #[tokio::test]
    async fn a_missing_session_number_cannot_replace_a_tab_with_saved_history() {
        let r = room(Some(r#"{"claude":true}"#));
        let (old, history) = restored(&r).await;
        let tab = old.tab_id;
        r.owner.lock().store.as_mut().unwrap().edit(|data| {
            data.conversations.get_mut(&tab).unwrap().session = None;
            Ok(())
        }).unwrap();
        let mut req = request();
        req.existing_tab = Some(tab);
        let error = r.owner.open_claude("main", r.placement, req, |_| panic!("replaced a used session")).await;
        assert_eq!(error.err().as_deref(), Some("trial_claude_session_mismatch"));
        let status = status(&r, tab);
        assert_eq!(status["hasHistory"], true);
        assert_eq!(status["transcript"], json!(history));
        assert_eq!(status["draft"], "unsent");
    }

    #[tokio::test]
    async fn restoring_a_closed_tab_keeps_the_saved_turn_and_draft_even_if_the_first_resume_is_refused() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let (old, history) = restored(&r).await;
            let tab = old.tab_id;
            assert_eq!(
                start(&r, Some(&old), PID + 1, true).await.err().as_deref(),
                Some("trial_claude_resume_refused")
            );
            let saved_status = status(&r, tab);
            assert_eq!(saved_status["activity"], "stopped");
            assert_eq!(saved_status["reason"], "trial_claude_resume_refused");
            assert_eq!(saved_status["draft"], "unsent");
            assert_eq!(saved_status["transcript"], json!(history));
            assert!(!saved_status.to_string().contains("synthetic refusal detail"));
            assert!(r.owner.lock().store.as_ref().unwrap().view().unwrap().children.is_empty());
            let again = next(&r, &old, PID + 2, "unsent").await;
            archive(&r, tab, again).await;
        })
        .await
        .expect("the restored tab must resume with its original session");
    }

    #[tokio::test]
    async fn resume_rechecks_an_earlier_child_and_never_starts_a_second_writer_until_it_is_gone() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let mut r = room(Some(r#"{"claude":true}"#));
            let (old, _) = restored(&r).await;
            let (slot, pid, birth) = (child::slot(old.tab_id), PID + 1, BIRTH + 1);
            r.processes.living.lock().unwrap().insert(pid, (birth, Ends::Never));
            r.owner
                .lock()
                .store
                .as_mut()
                .unwrap()
                .edit(|data| {
                    data.children.insert(
                        slot,
                        ChildIntent {
                            operation: Uuid::new_v4(),
                            generation: Uuid::new_v4(),
                            boot_session: None,
                            phase: Phase::Observed { pid, birth },
                            targets: Vec::new(),
                        },
                    );
                    Ok(())
                })
                .unwrap();
            // Boot from the saved ledger without starting an automatic settling thread.
            let layout = std::mem::take(&mut r.owner.lock().placements);
            r.trial = Trial::read_at_startup(Ok(r.runtime.path().to_owned()));
            r.owner = Coordinator::build(&r.trial, r.processes.clone()).unwrap();
            r.placement.generation = r.owner.generation();
            {
                let mut state = r.owner.lock();
                state.placements = layout;
                state.screen = screen_sink::recorder();
                assert!(state.store.as_ref().unwrap().slot_from_earlier_boot(slot));
            }
            let mut req = request();
            req.existing_tab = Some(old.tab_id);
            let blocked = r.owner.open_claude_with("main", r.placement, req, |_| panic!("second writer")).await;
            assert_eq!(blocked.unwrap_err(), "trial_conversation_stop_unconfirmed_claude");
            assert!(r.processes.calls().contains(&format!("ask {pid}")));
            assert!(r.owner.lock().store.as_ref().unwrap().slot_from_earlier_boot(slot));
            r.processes.living.lock().unwrap().insert(pid, (birth, Ends::WhenAsked));
            let side = next(&r, &old, PID + 2, "retry").await;
            assert!(!r.processes.living.lock().unwrap().contains_key(&pid));
            archive(&r, old.tab_id, side).await;
        })
        .await
        .expect("a recheck must distinguish an unconfirmed child from a confirmed stop");
    }

    // Pause a real coordinator launch at the initialize frame, with only a fake child.
    struct Opening {
        opened: tokio::task::JoinHandle<Result<Value, String>>,
        side: Side,
        request_id: Value,
        tab: Uuid,
        target: child::Target,
    }

    impl Opening {
        async fn begin(r: &Room, label: &'static str, placement: PlacementRef, existing: Option<Uuid>, pid: u32) -> Self {
            let (reader, output) = tokio::io::duplex(65536);
            let (writer, input) = tokio::io::duplex(65536);
            let mut side = Side { input: BufReader::new(input), output: BufReader::new(output) };
            let processes = r.processes.clone();
            let owner = r.owner.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let mut req = request();
            req.existing_tab = existing;
            req.draft = Some("kept draft".into());
            req.preferences.model = Some("sonnet".into());
            let opened = tokio::spawn(async move {
                owner.open_claude(label, placement, req, move |target| {
                    assert!(tx.send(target.clone()).is_ok());
                    Ok(Launch {
                        available_mib: Some(4096),
                        start: Box::new(move || {
                            let birth = u64::from(pid);
                            let mut living = processes.living.lock().unwrap();
                            assert!(living.is_empty(), "only one child may own this tab");
                            living.insert(pid, (birth, Ends::WhenAsked));
                            Ok(Started { child: None, pid, birth, reader: Box::new(reader), writer: Box::new(writer) })
                        }),
                        enclose: Box::new(|_| Ok(Box::new(()))),
                    })
                }).await
            });
            let Ok(frame) = wire::read_frame(&mut side.input).await else {
                panic!("start did not reach initialize: {:?}", opened.await.unwrap().err());
            };
            assert_eq!(frame["request"]["subtype"], "initialize");
            let target = rx.await.unwrap();
            let state = r.owner.lock();
            let data = state.store.as_ref().unwrap().view().unwrap();
            assert_eq!(data.conversations.len(), 1);
            let tab = *data.conversations.keys().next().unwrap();
            assert!(data.children.contains_key(&child::slot(tab)));
            Self { opened, side, request_id: frame["request_id"].clone(), tab, target }
        }

        async fn reply(&mut self, kind: &str) {
            fixture::emit(&mut self.side.output, json!({"type":"control_response","response":{
                "request_id":self.request_id,"subtype":kind,
                "response":{"current_permission_mode":"default","claude_code_version":wire::VERIFIED_VERSION,"models":[]}
            }})).await;
        }
    }

    pub(super) fn move_opening(r: &Room) -> PlacementRef {
        let mut state = r.owner.lock();
        state.placements.transfer("main", "second", &["workspace".into()]);
        state.placements.accept(&WindowFragment {
            window_label: "second".into(),
            workspaces: vec![json!({"id":"workspace", "name":"Sample",
                "panes":[{"pane_id":"pane","cwd":dunce::canonicalize(r.folder.path()).unwrap(),"tabs":[]}]})],
            ..Default::default()
        }, "other", 1);
        state.placements.reference("second", "other", 1, r.owner.generation()).unwrap()
    }

    async fn retired(r: &Room) {
        loop {
            {
                let state = r.owner.lock();
                if state.store.as_ref().unwrap().view().unwrap().children.is_empty() && state.direct.live.is_empty() {
                    break;
                }
            }
            tokio::task::yield_now().await;
        }
        assert!(r.processes.living.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn opening_close_reports_a_start_in_progress_and_can_close_afterwards() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let mut first = Opening::begin(&r, "main", r.placement, None, PID).await;
            let reasons = {
                let state = r.owner.lock();
                let store = state.store.as_ref().unwrap();
                let allocation = store.view().unwrap().conversations[&first.tab].allocation;
                [close::Scope::TrialTab { tab_id: first.tab, allocation }, close::Scope::Window].map(|scope| {
                    close::Close::prepare_with(
                        |_| None, |id| state.direct.can_unload(id), |id| state.direct.uses_child_stop(id),
                        &state.placements, store, "main", r.placement, scope, Vec::new(), false,
                    ).err()
                })
            };
            assert!(r.processes.calls().is_empty());
            first.reply("success").await;
            first.opened.await.unwrap().unwrap();
            close_window(&r, first.tab, first.side).await;
            assert_eq!(reasons, [Some("trial_claude_starting"); 2]);
        }).await.unwrap();
    }

    #[tokio::test]
    async fn opening_move_waits_for_stop_before_releasing_the_old_start() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let mut first = Opening::begin(&r, "main", r.placement, None, PID).await;
            let second = move_opening(&r);
            let mut req = request();
            req.existing_tab = Some(first.tab);
            let refused = r.owner.open_claude("second", second, req, |_| panic!("overlapping start")).await.unwrap_err();
            let (entered, asked) = std::sync::mpsc::channel();
            let (release, wait) = std::sync::mpsc::channel();
            *r.processes.hold.lock().unwrap() = Some((entered, wait));
            first.reply("success").await;
            drop(first.side);
            tokio::task::spawn_blocking(move || asked.recv_timeout(Duration::from_secs(10))).await.unwrap().unwrap();
            let held = r.owner.lock().direct.claude_opening.contains_key(&first.tab);
            let finished = first.opened.is_finished();
            release.send(()).unwrap();
            assert_eq!(first.opened.await.unwrap().unwrap_err(), "trial_conversation_reference_stale");
            retired(&r).await;
            assert!(held && !finished, "the previous opening returned before the child stopped");
            assert_eq!(refused, "trial_claude_starting");
        }).await.unwrap();
    }

    #[tokio::test]
    async fn opening_move_can_restart_the_same_claim_in_the_receiving_window() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let mut first = Opening::begin(&r, "main", r.placement, None, PID).await;
            let second = move_opening(&r);
            first.reply("success").await;
            drop(first.side);
            assert_eq!(first.opened.await.unwrap().unwrap_err(), "trial_conversation_reference_stale");
            retired(&r).await;
            assert!(r.owner.conversation_status("main", r.placement, first.tab, None).is_err());
            let mut next = Opening::begin(&r, "second", second, Some(first.tab), PID + 1).await;
            assert!(next.target.resume);
            assert_eq!(next.target.session, first.target.session);
            next.reply("success").await;
            let status = next.opened.await.unwrap().unwrap();
            let reference: ConversationRef = serde_json::from_value(status["conversation"].clone()).unwrap();
            assert_eq!(reference.tab_id, first.tab);
            assert_eq!(reference.thread_id, first.target.session.to_string());
            assert_eq!(status["draft"], "kept draft");
            drop(next.side.output);
            eof(next.side.input).await;
            retired(&r).await;
            assert_eq!(r.processes.calls(), [format!("ask {PID}"), format!("ask {}", PID + 1)]);
        }).await.unwrap();
    }

    #[tokio::test]
    async fn opening_failed_handshake_retries_the_same_id_only_after_confirmed_absence() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let mut first = Opening::begin(&r, "main", r.placement, None, PID).await;
            assert!(!first.target.resume);
            first.reply("error").await;
            assert_eq!(first.opened.await.unwrap().unwrap_err(), "trial_claude_initialization_failed");
            stopped(first.side).await;
            assert!(r.processes.living.lock().unwrap().is_empty());
            let id = first.target.session.to_string();
            let (fresh, next) = absent_id(&r, first.tab, &id, true).await.unwrap();
            assert_eq!(fresh.thread_id, id);
            assert_eq!(fresh.tab_id, first.tab);
            archive(&r, fresh.tab_id, next).await;
        }).await.unwrap();
    }

    // A rejected resume, no other errors, and no local attempt at a prompt.
    // The refusal by itself is also what a different, empty profile returns.
    async fn absent(r: &Room, old: &ConversationRef, expect_new: bool) -> Result<(ConversationRef, Side), String> {
        absent_id(r, old.tab_id, &old.thread_id, expect_new).await
    }

    async fn absent_id(r: &Room, tab: Uuid, session: &str, expect_new: bool) -> Result<(ConversationRef, Side), String> {
        let mut req = request();
        req.existing_tab = Some(tab);
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        let mut launches = 0u32;
        let opened = r.owner.open_claude_with("main", r.placement, req, |target| {
            launches += 1;
            assert!(launches == 1 || launches == 2 && expect_new, "unwanted extra launch");
            assert_eq!(target.resume, launches == 1);
            assert_eq!(target.session.to_string(), session);
            assert_eq!(target.cwd, dunce::canonicalize(r.folder.path()).unwrap());
            assert_eq!(target.model.as_deref(), Some("sonnet"));
            assert!(r.processes.living.lock().unwrap().is_empty());
            let (reader, output) = tokio::io::duplex(65536);
            let (writer, input) = tokio::io::duplex(65536);
            let side = Side { input: BufReader::new(input), output: BufReader::new(output) };
            assert!(tx.send(side).is_ok());
            let processes = r.processes.clone();
            let pid = PID + 20 + launches;
            Ok(Launch {
                available_mib: Some(4096),
                start: Box::new(move || {
                    let birth = u64::from(pid);
                    processes.living.lock().unwrap().insert(pid, (birth, Ends::WhenAsked));
                    Ok(Started { child: None, pid, birth, reader: Box::new(reader), writer: Box::new(writer) })
                }),
                enclose: Box::new(|_| Ok(Box::new(()))),
            })
        });
        let peer = async {
            let mut first = rx.recv().await.unwrap();
            let frame = wire::read_frame(&mut first.input).await.unwrap();
            assert_eq!(frame["request"]["subtype"], "initialize");
            fixture::emit(
                &mut first.output,
                json!({"type":"result","session_id":session,
                "is_error":true,"subtype":"error_during_execution",
                "errors":[format!("No conversation found with session ID: {}",session)]}),
            )
            .await;
            stopped(first).await;
            if !expect_new {
                return None;
            }
            let mut second = rx.recv().await.unwrap();
            let frame = wire::read_frame(&mut second.input).await.unwrap();
            assert_eq!(frame["request"]["subtype"], "initialize");
            fixture::emit(&mut second.output, json!({"type":"control_response","response":{
                "request_id":frame["request_id"],"subtype":"success",
                "response":{"current_permission_mode":"default","claude_code_version":wire::VERIFIED_VERSION,"models":[]}}})).await;
            Some(second)
        };
        let (result, side) = tokio::join!(opened, peer);
        assert_eq!(launches, if expect_new { 2 } else { 1 });
        let outcome = result?;
        assert_eq!(outcome["draft"], "kept draft");
        assert_eq!(outcome["resumed"], false);
        Ok((serde_json::from_value(outcome["conversation"].clone()).unwrap(), side.unwrap()))
    }

    #[tokio::test]
    async fn only_a_never_sent_session_can_restart_once_after_the_exact_absence_reply() {
        tokio::time::timeout(Duration::from_secs(30), async {
            for previously_used in [false, true] {
                let r = room(Some(r#"{"claude":true}"#));
                let (old, _, side) = open(&r).await;
                let tab = old.tab_id;
                assert_eq!(
                    send(&r, "main", old.clone(), "/clear").await.err().as_deref(),
                    Some("trial_claude_session_command")
                );
                r.owner.save_draft("main", r.placement, tab, "kept draft".into()).unwrap();
                archive(&r, tab, side).await;
                let dir = {
                    let mut state = r.owner.lock();
                    let store = state.store.as_mut().unwrap();
                    store
                        .edit(|data| {
                            let order = data.closed_head().unwrap().order;
                            data.restore_closed("main", tab, order, request().place)?;
                            data.conversations.get_mut(&tab).unwrap().preferences.model = Some("sonnet".to_string());
                            Ok(())
                        })
                        .unwrap();
                    store.transcript_dir()
                };
                assert!(transcript::no_record(&dir, tab));
                if previously_used {
                    // The process may have been killed before even the first turn ended.
                    transcript::mark_sent(&dir, tab).unwrap();
                    let code = absent(&r, &old, false).await.err().unwrap();
                    assert_eq!(code, "trial_claude_resume_not_found");
                    assert_eq!(status(&r, tab)["reason"], code);
                    assert_eq!(status(&r, tab)["draft"], "kept draft");
                    assert!(r.processes.living.lock().unwrap().is_empty());
                    continue;
                }
                let (fresh, mut next) = absent(&r, &old, true).await.unwrap();
                assert_eq!(fresh.thread_id, old.thread_id);
                assert_ne!(fresh.generation, old.generation);
                send(&r, "main", fresh.clone(), "explicit next").await.unwrap();
                let user = wire::read_frame(&mut next.input).await.unwrap();
                assert_eq!(user["message"]["content"], "explicit next");
                assert!(!transcript::no_record(&dir, tab));
                drop(next.output);
                eof(next.input).await;
                while status(&r, tab)["activity"] != "stopped" {
                    tokio::task::yield_now().await;
                }
                assert_eq!(status(&r, tab)["transcript"][0]["text"], "explicit next");
            }
        })
        .await
        .expect("a verified empty tab has at most one explicit restart");
    }

    #[tokio::test]
    async fn shrinking_after_resume_keeps_this_sessions_rows_out_of_the_saved_prefix() {
        tokio::time::timeout(Duration::from_secs(30), async {
            let r = room(Some(r#"{"claude":true}"#));
            let (old, _) = restored(&r).await;
            let tab = old.tab_id;
            let writer = r.owner.lock().store.as_ref().unwrap().transcripts().clone();
            let folder = writer.directory();
            let path = folder.join(transcript::file_name(tab, 0));
            for _ in 0..8 {
                let turn = Uuid::new_v4().to_string();
                let mut rows = transcript::Turn::default();
                rows.observe_claude_in(&Notice::TurnStarted, Some(&turn));
                rows.observe_claude_in(&Notice::MessageCompleted {
                    item_id: "claude-text-0".into(), role: Role::Assistant,
                    text: "x".repeat(transcript::MAX_TEXT_BYTES - 2048), cleared: false,
                }, Some(&turn));
                let entries = rows.observe_claude_in(
                    &Notice::TurnCompleted { status: "completed".into() }, Some(&turn),
                ).unwrap();
                transcript::append(folder, tab, 0, &entries).unwrap();
            }
            let before_count = transcript::read_claude(folder, tab, 0).unwrap().len();
            let before = std::fs::metadata(&path).unwrap().len();
            assert!((transcript::MAX_FILE_BYTES - 32 * 1024..=transcript::MAX_FILE_BYTES).contains(&before));
            let (reference, target, mut side) = start(&r, Some(&old), PID + 1, false).await.unwrap();
            let prompt = "p".repeat(32 * 1024);
            let receipt = send(&r, "main", reference.clone(), &prompt).await.unwrap();
            let sent = wire::read_frame(&mut side.input).await.unwrap();
            fixture::emit(&mut side.output, verified_init(&target)).await;
            fixture::emit(&mut side.output, json!({
                "type":"result","session_id":target.session,"subtype":"success",
                "result":"new reply","user_message_uuids":[sent["uuid"]]
            })).await;
            while !screen_sink::of(reference.subscription_id).iter().any(|e|
                e["kind"] == "turnCompleted" && e["turnId"] == receipt["turnId"])
            {
                tokio::task::yield_now().await;
            }
            writer.flush();
            assert!(std::fs::metadata(&path).unwrap().len() <= transcript::SHRUNK_BYTES);
            let live = screen_sink::of(reference.subscription_id);
            let current: Vec<_> = live.iter().filter(|e|
                e["kind"] == "messageCompleted" && e["turnId"] == receipt["turnId"]).collect();
            assert_eq!(current.len(), 2);
            let disk = transcript::read_claude(folder, tab, 0).unwrap();
            assert_eq!(disk.first(), Some(&Entry::Omitted));
            // Before the shrink, status used this count even if the first
            // half of the file had since been dropped.
            assert!(disk.len() < before_count);
            let status = status(&r, tab);
            let prefix = status["transcript"].as_array().unwrap();
            for event in current {
                let matches = |row: &&Value| row["turnId"] == event["turnId"] && row["itemId"] == event["itemId"];
                let rows = json!(disk);
                assert_eq!(rows.as_array().unwrap().iter().filter(matches).count(), 1);
                assert_eq!(prefix.iter().filter(matches).count(), 0,
                    "a live message also appeared in the saved prefix after shrink");
            }
            archive(&r, tab, side).await;
        }).await.expect("the shrinking turn must finish and close");
    }

    #[tokio::test]
    async fn a_cut_after_a_partial_answer_keeps_the_two_rows_and_never_replays_them() {
        tokio::time::timeout(Duration::from_secs(15), async {
            let r = room(Some(r#"{"claude":true}"#));
            let (old, target, mut side) = open(&r).await;
            let sent = send(&r, "main", old.clone(), "not twice").await.unwrap();
            let user = wire::read_frame(&mut side.input).await.unwrap();
            assert_eq!(sent["turnId"], user["uuid"]);
            fixture::emit(&mut side.output, verified_init(&target)).await;
            for event in [
                json!({"type":"message_start","message":{"id":"partial"}}),
                json!({"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}),
                json!({"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"part"}}),
            ] {
                fixture::emit(&mut side.output, json!({"type":"stream_event","event":event})).await;
            }
            drop(side.output);
            eof(side.input).await;
            while status(&r, old.tab_id)["activity"] != "stopped" {
                tokio::task::yield_now().await;
            }
            let status = status(&r, old.tab_id);
            let rows = &status["transcript"];
            assert_eq!(rows[0]["text"], "not twice");
            assert_eq!(rows[1]["text"], "part");
            assert_eq!(rows[1]["turnId"], sent["turnId"]);
            assert_eq!(rows[2]["status"], "unknown");
            let resumed = next(&r, &old, PID + 1, "just this").await;
            archive(&r, old.tab_id, resumed).await;
        })
        .await
        .expect("a cut must publish the saved tail before the next start");
    }
}

#[test]
fn an_interrupt_that_timed_out_does_not_read_as_an_unsent_message() {
    let timeout = "trial_claude_write_timeout";
    let unconfirmed = wire::UNCONFIRMED_DELIVERY;
    assert_eq!(claude::reported(true, timeout.into()), "trial_claude_disconnected");
    assert_eq!(claude::reported(false, timeout.into()), timeout);
    assert_eq!(claude::reported(true, unconfirmed.into()), unconfirmed);
}
